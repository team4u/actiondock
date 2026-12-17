import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import {
  ActionDockError,
  CAPABILITY_UNAVAILABLE,
  NETWORK_ERROR,
  NOT_FOUND,
  SERVER_ERROR,
} from "@actiondock/core";
import {
  assertValidServerName,
  checkServerLiveness,
  DEFAULT_HEALTH_CHECK_TIMEOUT_MS,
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
import { getEffectiveOptions } from "../utils";

type ReloadFailure = { packageId?: string; message: string };

interface ServerStatus {
  ok: true;
  name?: string;
  instanceId: string;
  state: "running" | "draining";
  uptime: number;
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

const CONTROL_MUTATION_TIMEOUT_MS = 30_000;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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

async function requestControl(
  record: ServerRegistryRecord,
  operation: "status" | "reload" | "stop",
  body?: { packageId?: string },
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  signal?.throwIfAborted();
  const readOnly = operation === "status";
  const timeout = AbortSignal.timeout(readOnly ? DEFAULT_HEALTH_CHECK_TIMEOUT_MS : CONTROL_MUTATION_TIMEOUT_MS);
  const headers = new Headers({ Accept: "application/json" });
  if (record.token) {
    headers.set("Authorization", `Bearer ${record.token}`);
  }
  if (body) {
    headers.set("Content-Type", "application/json");
  }

  const baseUrl = record.url.replace(/\/+$/, "");
  const description = `${operation} for server '${record.name}'`;
  let response: Response;
  let result: unknown;
  try {
    response = await fetch(`${baseUrl}/_control/${operation}`, {
      method: readOnly ? "GET" : "POST",
      headers,
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: "manual",
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    try {
      result = await response.json();
    } catch (err) {
      if (!(err instanceof SyntaxError)) {
        throw err;
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new ExecutionError(
      readOnly ? `Failed to read ${description}: ${message}` : `Could not confirm ${description}: ${message}`,
      undefined,
      readOnly ? NETWORK_ERROR : SERVICE_RESULT_UNKNOWN,
      readOnly ? undefined : `Check 'ad serve status ${record.name}' before issuing another control request.`
    );
  }

  if (!response.ok || (isObject(result) && result.ok === false)) {
    const error = isObject(result) && isObject(result.error) ? result.error : undefined;
    const message = typeof error?.message === "string" ? error.message : `HTTP ${response.status}`;
    const code = typeof error?.code === "string" ? error.code : SERVER_ERROR;
    throw new ExecutionError(`Failed to complete ${description}: ${message}`, result, code);
  }
  if (!isObject(result) || result.ok !== true) {
    throw new ExecutionError(`Invalid control response to ${description}`, undefined,
      readOnly ? SERVER_ERROR : SERVICE_RESULT_UNKNOWN);
  }
  return result;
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
                `  - ${item.name} [${item.status}] pid=${item.pid} ${item.url} (${extra})`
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
      const status = await requestControl(record, "status", undefined, context?.control?.signal);
      if (!isServerStatus(status)) {
        throw new ExecutionError(`Invalid status response from server '${record.name}'`, undefined, SERVER_ERROR);
      }
      if (status.instanceId !== record.instanceId) {
        throw new ExecutionError(`Status response for '${record.name}' belongs to a different server instance`,
          { expectedInstanceId: record.instanceId, observedInstanceId: status.instanceId }, SERVER_ERROR);
      }
      renderResult(status, {
        json: options.json,
        humanFormatter: () => formatServerStatus(status, record.name),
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
      const response = await requestControl(record, "reload", packageId ? { packageId } : {}, context?.control?.signal);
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
      await requestControl(record, "stop", undefined, signal);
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
