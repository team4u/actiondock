import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import {
  ActionDockError,
  CAPABILITY_UNAVAILABLE,
  NOT_FOUND,
  SERVER_ERROR,
} from "@actiondock/core";
import {
  assertValidServerName,
  checkServerLiveness,
  listServerRecords,
  LOCAL_SHARED_SERVER_NAME,
  readRotatingServerLogs,
  readServerRecord,
  removeServerRecord,
  resolveServerLogPath,
  type ServerLivenessResult,
  type ServerRegistryRecord,
} from "@actiondock/core/server";
import { SERVICE_RESULT_UNKNOWN, UPSTREAM_SNAPSHOT_MISSING } from "@actiondock/core/upstream";
import type { Command } from "commander";
import { ArgumentError, ExecutionError } from "../errors";
import { renderResult } from "../renderer";
import type { CliContext } from "../types";
import { CLI_VERSION } from "./index";
import { requestRestart, waitForReplacement } from "../services/server-restart";
import { parsePositiveDuration } from "./runs/shared";
import { isObject, requestServerControl } from "../services/server-control";
import { getEffectiveOptions } from "../utils";

type ReloadFailure = { packageId?: string; message: string };

interface ServerStatus {
  ok: true;
  name?: string;
  instanceId: string;
  state: "running" | "draining";
  uptime: number;
  version?: string;
  packages: number;
  actions: number;
  activeRuns: number;
  activeRequests: number;
  activeStreams: number;
  mcpSessions: number;
  reloadMode: string;
  lastReloadAt?: string;
  reloadFailures: ReloadFailure[];
  idleGraceMs?: number;
  idleSince?: number | null;
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isReloadFailure(value: unknown): value is ReloadFailure {
  return isObject(value) && typeof value.message === "string" &&
    (value.packageId === undefined || typeof value.packageId === "string");
}

function isServerStatus(value: Record<string, unknown>): value is Record<string, unknown> & ServerStatus {
  return value.ok === true && typeof value.instanceId === "string" &&
    (value.name === undefined || typeof value.name === "string") &&
    (value.state === "running" || value.state === "draining") &&
    isNonNegativeNumber(value.uptime) &&
    (value.version === undefined || typeof value.version === "string") &&
    [value.packages, value.actions, value.activeRuns, value.activeRequests, value.activeStreams, value.mcpSessions]
      .every((count) => isNonNegativeNumber(count) && Number.isInteger(count)) &&
    typeof value.reloadMode === "string" &&
    (value.lastReloadAt === undefined || typeof value.lastReloadAt === "string") &&
    Array.isArray(value.reloadFailures) && value.reloadFailures.every(isReloadFailure) &&
    (value.idleGraceMs === undefined || isNonNegativeNumber(value.idleGraceMs)) &&
    (value.idleSince == null || isNonNegativeNumber(value.idleSince));
}

function formatServerStatus(status: ServerStatus, name: string): string {
  const lines = [
    `Server '${status.name ?? name}' [${status.state}] (${status.instanceId})`,
    `  Server version: ${status.version ?? "unknown"}, local CLI: ${CLI_VERSION}${status.version && status.version !== CLI_VERSION ? " (versions differ)" : ""}`,
    `  Uptime: ${status.uptime}s`,
    `  Packages: ${status.packages}, actions: ${status.actions}`,
    `  Active runs: ${status.activeRuns}, requests: ${status.activeRequests}, streams: ${status.activeStreams}, MCP sessions: ${status.mcpSessions}`,
    `  Reload mode: ${status.reloadMode}, last reload: ${status.lastReloadAt ?? "never"}`,
  ];
  lines.push(`  Reload failures: ${status.reloadFailures.length}`);
  for (const failure of status.reloadFailures) {
    lines.push(`    - ${formatReloadFailure(failure)}`);
  }
  if (status.idleGraceMs === undefined) {
    lines.push("  Auto-idle: disabled");
  } else if (status.idleSince == null) {
    lines.push(`  Auto-idle: ${status.idleGraceMs}ms grace, timer inactive`);
  } else {
    const elapsedMs = Math.max(0, Date.now() - status.idleSince);
    const remainingMs = Math.max(0, status.idleGraceMs - elapsedMs);
    lines.push(`  Auto-idle: ${status.idleGraceMs}ms grace, ${remainingMs}ms remaining`);
  }
  return lines.join("\n");
}

function formatReloadFailure(failure: ReloadFailure): string {
  return failure.packageId ? `${failure.packageId}: ${failure.message}` : failure.message;
}

async function requireServerRecord(name: string | undefined, context?: CliContext): Promise<ServerRegistryRecord> {
  const serverName = assertValidServerName(name || LOCAL_SHARED_SERVER_NAME);
  const record = await readServerRecord(serverName, { customHome: context?.customHome });
  if (!record) {
    throw new ActionDockError(NOT_FOUND, `Server '${serverName}' is not registered in servers directory`);
  }
  if (record.name !== serverName) {
    throw new ExecutionError(`Registry entry for '${serverName}' belongs to '${record.name}'`, undefined, SERVER_ERROR);
  }
  return record;
}

function healthCheckError(record: ServerRegistryRecord, live: Extract<ServerLivenessResult, { alive: false }>): ExecutionError {
  return new ExecutionError(
    `Cannot verify server '${record.name}' (${live.reason}: ${live.detail || "unreachable"})`,
    { reason: live.reason, pid: record.pid },
    SERVER_ERROR,
    `Run 'ad serve status ${record.name}' or check the server logs.`
  );
}

interface ReloadChanges extends Record<string, unknown> {
  added: string[];
  reloaded: string[];
  removed: string[];
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isReloadChanges(value: unknown): value is ReloadChanges {
  return isObject(value) && isStringArray(value.added) && isStringArray(value.reloaded) && isStringArray(value.removed);
}

function summarizeReloadChanges(label: string, changes: ReloadChanges): string {
  return `  ${label}: +${changes.added.length} added, ~${changes.reloaded.length} reloaded, -${changes.removed.length} removed`;
}

async function waitForServerExit(record: ServerRegistryRecord, signal?: AbortSignal): Promise<boolean> {
  const deadline = performance.now() + 5_000;
  while (true) {
    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0) return false;
    signal?.throwIfAborted();
    const live = await checkServerLiveness(record, { timeoutMs: Math.min(400, remainingMs) });
    if (!live.alive && live.reason === "pid_dead") {
      return true;
    }
    const delayMs = Math.min(80, deadline - performance.now());
    if (delayMs > 0) await delay(delayMs, undefined, { signal });
  }
}

async function clearStoppedRecord(record: ServerRegistryRecord, context?: CliContext): Promise<void> {
  const registryOptions = { customHome: context?.customHome };
  const removed = await removeServerRecord(record.name, { ...registryOptions, expectedInstanceId: record.instanceId });
  if (!removed && (await readServerRecord(record.name, registryOptions))?.instanceId === record.instanceId) {
    throw new ExecutionError(`Server '${record.name}' has exited, but its registry entry could not be removed`,
      { name: record.name, pid: record.pid, stopped: true }, SERVER_ERROR);
  }
}

export function registerServeManagementCommands(serveCommand: Command, context?: CliContext): void {
  serveCommand
    .command("ps")
    .description("List registered local ActionDock servers and their live status")
    .option("--json", "Output as JSON")
    .action(async (rawOptions: any, cmd: Command) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      const records = await listServerRecords({ customHome: context?.customHome });

      const items = await Promise.all(
        records.map(async (record) => {
          const live = await checkServerLiveness(record);
          return {
            name: record.name,
            status: live.alive ? "alive" : "stale",
            pid: record.pid,
            url: record.url,
            instanceId: record.instanceId,
            reusable: record.reusable,
            startedAt: record.startedAt,
            ...(live.alive && typeof live.health.version === "string" ? { version: live.health.version } : {}),
            ...(live.alive && typeof live.health?.uptime === "number"
              ? { uptimeSeconds: Math.round(live.health.uptime) }
              : {}),
            ...(!live.alive ? { reason: live.reason } : {}),
          };
        })
      );

      renderResult(
        { servers: items },
        {
          json: options.json,
          humanFormatter: () => {
            if (items.length === 0) {
              return "No registered ActionDock servers found.";
            }
            const lines: string[] = [`Registered ActionDock Servers (${items.length}):`];
            for (const item of items) {
              const extra = item.status === "alive"
                ? `reusable=${item.reusable}`
                : `reusable=${item.reusable}, reason=${item.reason}`;
              lines.push(
                `  - ${item.name} [${item.status}] pid=${item.pid} ${item.url}${item.version ? ` version=${item.version}` : ""} (${extra})`
              );
            }
            return lines.join("\n");
          },
          context,
        }
      );
    });

  serveCommand
    .command("status [name]")
    .description("Show current status and in-flight work for a local server (default: local-shared)")
    .option("--json", "Output as JSON")
    .action(async (name: string | undefined, rawOptions: { json?: boolean }, cmd: Command) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      const record = await requireServerRecord(name, context);
      const status = await requestServerControl(record, "status", undefined, context?.control?.signal);
      if (!isServerStatus(status)) {
        throw new ExecutionError(`Invalid status response from server '${record.name}'`, undefined, SERVER_ERROR);
      }
      if (status.instanceId !== record.instanceId) {
        throw new ExecutionError(`Status response for '${record.name}' belongs to a different server instance`,
          { expectedInstanceId: record.instanceId, observedInstanceId: status.instanceId }, SERVER_ERROR);
      }
      const live = status.version === undefined ? await checkServerLiveness(record) : undefined;
      const version = status.version ?? (live?.alive && typeof live.health.version === "string" ? live.health.version : undefined);
      const result = { ...status, version, cliVersion: CLI_VERSION, versionMismatch: version === undefined ? null : version !== CLI_VERSION };
      renderResult(result, {
        json: options.json,
        humanFormatter: () => formatServerStatus(result, record.name),
        context,
      });
    });

  serveCommand
    .command("reload [name]")
    .description("Trigger hot reload on a running ActionDock server (default: local-shared)")
    .option("-P, --package <package-id>", "Reload a specific package ID")
    .option("--json", "Output as JSON")
    .action(async (name: string | undefined, rawOptions: { json?: boolean; package?: string }, cmd: Command) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      const record = await requireServerRecord(name, context);
      const live = await checkServerLiveness(record);
      if (!live.alive) {
        throw healthCheckError(record, live);
      }

      const packageId = options.package ? String(options.package) : undefined;
      const response = await requestServerControl(record, "reload", packageId ? { packageId } : {}, context?.control?.signal);
      const packages = response.packages;
      const upstreams = response.upstreams;
      if (packages === undefined) {
        throw new ExecutionError(`Package hot reload is unavailable on server '${record.name}'`, response,
          CAPABILITY_UNAVAILABLE, "Start the server with '--reload dev' or '--reload version' to enable package hot reload.");
      }
      if (!isReloadChanges(packages) || !Array.isArray(packages.failed) || !packages.failed.every(isReloadFailure) ||
        (upstreams !== undefined && !isReloadChanges(upstreams))) {
        throw new ExecutionError(`Invalid reload summary from server '${record.name}'`, undefined, SERVICE_RESULT_UNKNOWN);
      }

      const upstreamMissing = upstreams?.missingSnapshots;
      if (upstreamMissing !== undefined && !isStringArray(upstreamMissing)) {
        throw new ExecutionError(`Invalid upstream reload summary from server '${record.name}'`, undefined, SERVICE_RESULT_UNKNOWN);
      }
      const failures = packages.failed.map(formatReloadFailure);
      if (upstreamMissing?.length) {
        failures.push(`Missing tool snapshots: ${upstreamMissing.join(", ")}`);
      }
      if (failures.length > 0) {
        throw new ExecutionError(`Reload failed on server '${record.name}': ${failures.join("\n  ")}`, response,
          packages.failed.length > 0 ? SERVER_ERROR : UPSTREAM_SNAPSHOT_MISSING);
      }
      if (packageId && ![packages.added, packages.reloaded, packages.removed, packages.unchanged]
        .some((ids) => isStringArray(ids) && ids.includes(packageId))) {
        throw new ExecutionError(`Package '${packageId}' was not handled by hot reload on server '${record.name}'`,
          response, CAPABILITY_UNAVAILABLE);
      }

      renderResult({ ok: true, name: record.name, url: record.url, ...response }, {
        json: options.json,
        humanFormatter: () => [
          `[OK] Reloaded server '${record.name}' (${record.url})`,
          summarizeReloadChanges("Packages", packages),
          ...(upstreams ? [summarizeReloadChanges("Upstreams", upstreams)] : []),
        ].join("\n"),
        context,
      });
    });

  serveCommand
    .command("stop [name]")
    .description("Gracefully drain and stop a running ActionDock server (default: local-shared)")
    .option("--json", "Output as JSON")
    .action(async (name: string | undefined, rawOptions: { json?: boolean }, cmd: Command) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      const record = await requireServerRecord(name, context);
      const live = await checkServerLiveness(record);
      if (!live.alive) {
        if (live.reason !== "pid_dead") {
          throw healthCheckError(record, live);
        }
        await clearStoppedRecord(record, context);
        renderResult({ ok: true, name: record.name, stopped: true, wasStale: true, reason: live.reason }, {
          json: options.json,
          humanFormatter: () => `[OK] Cleaned up stale registry entry for '${record.name}' (reason: ${live.reason}).`,
          context,
        });
        return;
      }

      const signal = context?.control?.signal;
      await requestServerControl(record, "stop", undefined, signal);
      const exited = await waitForServerExit(record, signal);
      if (exited) {
        await clearStoppedRecord(record, context);
      }
      renderResult({ ok: true, name: record.name, pid: record.pid, stopped: exited, stopping: !exited }, {
        json: options.json,
        humanFormatter: () => exited
          ? `[OK] Stopped server '${record.name}' (pid=${record.pid}).`
          : `[OK] Stop signal acknowledged by server '${record.name}' (pid=${record.pid}, draining).`,
        context,
      });
    });

  serveCommand
    .command("restart [name]")
    .description("Drain and restart a named local server with the installed CLI")
    .option("--timeout <duration>", "Maximum time to wait for the replacement to become ready", "60s")
    .option("--json", "Output as JSON")
    .action(async (name: string | undefined, rawOptions: { json?: boolean; timeout?: string }, cmd: Command) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      const waitMs = parsePositiveDuration(options.timeout, "--timeout");
      if (waitMs > 2_147_483_647) throw new ArgumentError("Restart timeout exceeds the maximum supported duration");
      const record = await requireServerRecord(name, context);
      const live = await checkServerLiveness(record);
      if (!live.alive) throw healthCheckError(record, live);
      if (!isObject(live.health.restart)) {
        throw new ExecutionError("Server does not support restart. Stop it and start it with the installed CLI.", undefined, CAPABILITY_UNAVAILABLE);
      }
      const signal = context?.control?.signal;
      const plan = await requestRestart(record, false, signal);
      const deadline = AbortSignal.timeout(waitMs);
      let replacement: ServerRegistryRecord;
      try {
        replacement = await waitForReplacement(record.name, plan.instanceId, context?.customHome,
          signal ? AbortSignal.any([signal, deadline]) : deadline);
      } catch {
        signal?.throwIfAborted();
        throw new ExecutionError(`Could not confirm restart of server '${record.name}'`, { instanceId: plan.instanceId },
          SERVICE_RESULT_UNKNOWN, `Check 'ad serve ps' and 'ad serve logs ${record.name}' for the startup result.`);
      }
      renderResult({ ok: true, name: replacement.name, url: replacement.url, pid: replacement.pid,
        instanceId: replacement.instanceId, version: CLI_VERSION }, {
        json: options.json,
        humanFormatter: () => `Restarted '${replacement.name}' with ActionDock ${CLI_VERSION} at ${replacement.url}`,
        context,
      });
    });

  serveCommand
    .command("logs [name]")
    .description("View bounded rotating logs for a detached ActionDock server (default: local-shared)")
    .option("-n, --lines <count>", "Number of trailing log lines to display")
    .option("--json", "Output as JSON")
    .action(async (name: string | undefined, rawOptions: any, cmd: Command) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      const serverName = assertValidServerName(name || LOCAL_SHARED_SERVER_NAME);

      let maxLines: number | undefined;
      if (options.lines !== undefined) {
        const parsed = Number.parseInt(String(options.lines), 10);
        if (!Number.isFinite(parsed) || parsed < 0 || !/^\d+$/.test(String(options.lines).trim())) {
          throw new ArgumentError(`Invalid --lines value '${options.lines}': expected a non-negative integer`);
        }
        maxLines = parsed;
      }

      const logPath = resolveServerLogPath(serverName, context?.customHome);
      const backupPath = `${logPath}.1`;
      const hasLogFile = existsSync(logPath) || existsSync(backupPath);
      const content = hasLogFile
        ? await readRotatingServerLogs(logPath, { maxLines })
        : "";

      const lines = content
        ? (content.endsWith("\n") ? content.slice(0, -1) : content).split("\n")
        : [];

      const payload = {
        name: serverName,
        logPath,
        exists: hasLogFile,
        lineCount: lines.length,
        content,
      };

      renderResult(payload, {
        json: options.json,
        humanFormatter: () => {
          if (!hasLogFile) {
            return `No rotating log file found for server '${serverName}' at ${logPath}.\nForeground 'ad serve' writes logs strictly to stdout/stderr.`;
          }
          if (!content) {
            return `(Log file '${logPath}' is empty)`;
          }
          return content.endsWith("\n") ? content.slice(0, -1) : content;
        },
        context,
      });
    });
}
