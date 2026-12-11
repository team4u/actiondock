import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  ActionDockError,
  INVALID_ARGUMENT,
  parseDuration,
  resolveEnvValue,
} from "@actiondock/core";
import { createStorage, resolveDatabasePath } from "@actiondock/core/package";
import {
  discoverReusableServer,
  LOCAL_SHARED_SERVER_NAME,
} from "@actiondock/core/server";
import {
  applyMcpServersImport,
  assertUpstreamTransportSecurity,
  assertValidUpstreamName,
  buildUpstreamSecretConfigDeclarations,
  deleteUpstreamSnapshot,
  formatUpstreamPackageId,
  isHttpUpstreamConfig,
  isSensitiveEnvVar,
  isSensitiveHeader,
  listUpstreamEntriesAsync,
  loadUpstreamSnapshotAsync,
  parseMcpServersImport,
  removeUpstreamServer,
  requireUpstreamEntry,
  resolveDefaultUpstreamAuth,
  UPSTREAM_NOT_FOUND,
  upsertUpstreamServer,
  type HttpUpstreamServerConfig,
  type ResolvedUpstreamEntry,
  type StdioUpstreamServerConfig,
  type UpstreamBridgeCapability,
  type UpstreamResolvedAuth,
  type UpstreamServerConfig,
  type UpstreamSnapshot,
  type UpstreamSnapshotDiff,
} from "@actiondock/core/upstream";
import { Command } from "commander";
import { ArgumentError, ExecutionError } from "../errors";
import { renderResult, writeStderr, writeStdout } from "../renderer";
import type { CliContext } from "../types";
import { getEffectiveOptions, parseListOption } from "../utils";

const RELOAD_NOTIFY_TIMEOUT_MS = 3_000;

function collectRepeatableOption(val: string, prev: string[] = []): string[] {
  return [...prev, val];
}

function parseKeyValueAssignment(
  raw: string,
  flagName: string,
  allowColon = false
): { key: string; value: string } {
  const eqIdx = raw.indexOf("=");
  const colonIdx = allowColon ? raw.indexOf(":") : -1;

  let splitIdx = -1;
  if (eqIdx !== -1 && colonIdx !== -1) {
    splitIdx = Math.min(eqIdx, colonIdx);
  } else if (eqIdx !== -1) {
    splitIdx = eqIdx;
  } else if (colonIdx !== -1) {
    splitIdx = colonIdx;
  }

  if (splitIdx <= 0) {
    const expected = allowColon ? "Key=Value or Key:Value" : "Key=Value";
    throw new ArgumentError(`Invalid ${flagName} format '${raw}': expected ${expected}`);
  }

  const key = raw.slice(0, splitIdx).trim();
  const value = raw.slice(splitIdx + 1).trim();
  if (!key) {
    throw new ArgumentError(`Invalid ${flagName} format '${raw}': key cannot be empty`);
  }
  return { key, value };
}

function parseOptionalDurationMs(raw: string | undefined, flagName: string): number | undefined {
  if (raw === undefined || raw === "") {
    return undefined;
  }
  const trimmed = String(raw).trim();
  if (/^\d+$/.test(trimmed)) {
    const ms = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(ms) || ms <= 0) {
      throw new ArgumentError(`Invalid ${flagName} value '${raw}': must be a positive duration`);
    }
    return ms;
  }
  try {
    const ms = parseDuration(trimmed);
    if (ms === undefined || !Number.isFinite(ms) || ms <= 0) {
      throw new ArgumentError(`Invalid ${flagName} value '${raw}': must be a positive duration`);
    }
    return ms;
  } catch (err: any) {
    throw new ArgumentError(`Invalid ${flagName} value '${raw}': ${err?.message || String(err)}`);
  }
}

/**
 * 同步前按需从包级加密库与环境变量解析 `secretHeaders` / `secretEnv` 凭据，
 * 确保已通过 `ad config set -P mcp.<name>` 或 `ad upstream import` 落盘的密文在 `ad upstream sync` 阶段生效。
 */
async function resolveUpstreamAuthForSync(
  entry: ResolvedUpstreamEntry,
  options: { customHome?: string; dataDir?: string }
): Promise<UpstreamResolvedAuth> {
  const secretDeclarations = buildUpstreamSecretConfigDeclarations(entry.config);
  const declaredKeys = Object.keys(secretDeclarations);
  const resolvedValues = new Map<string, unknown>();

  if (declaredKeys.length > 0) {
    const dbPath = resolveDatabasePath(entry.packageId, {
      customHome: options.customHome,
      dataDir: options.dataDir,
    });
    if (existsSync(dbPath)) {
      const storage = createStorage(entry.packageId, {
        customHome: options.customHome,
        dataDir: options.dataDir,
        recoverOrphans: false,
        configDeclarations: [secretDeclarations],
      });
      try {
        if (typeof (storage as any).ensureInitialized === "function") {
          await (storage as any).ensureInitialized();
        }
        for (const configKey of declaredKeys) {
          const val = storage.getConfig(configKey);
          if (val !== undefined) {
            resolvedValues.set(configKey, val);
          }
        }
      } finally {
        await storage.close();
      }
    }

    for (const configKey of declaredKeys) {
      if (!resolvedValues.has(configKey)) {
        const envHit = resolveEnvValue(configKey, secretDeclarations[configKey], entry.packageId);
        if (envHit !== undefined) {
          resolvedValues.set(configKey, envHit.value);
        }
      }
    }
  }

  return await resolveDefaultUpstreamAuth({
    upstreamName: entry.name,
    packageId: entry.packageId,
    config: entry.config,
    getConfigValue: (key) => resolvedValues.get(key),
  });
}

/**
 * 若本机共享服务 `local-shared` 已在线，主动发起 `POST /_control/reload` 刷新上游虚拟包与目录缓存。
 * 通知失败不阻断上游配置写盘主路径。
 */
export async function notifyLocalSharedUpstreamReload(customHome?: string): Promise<boolean> {
  try {
    const live = await discoverReusableServer(LOCAL_SHARED_SERVER_NAME, { customHome });
    if (!live.alive) {
      return false;
    }
    const baseUrl = live.record.url.replace(/\/+$/, "");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RELOAD_NOTIFY_TIMEOUT_MS);
    timer.unref?.();
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json",
      };
      if (live.record.token) {
        headers.Authorization = `Bearer ${live.record.token}`;
      }
      const res = await fetch(`${baseUrl}/_control/reload`, {
        method: "POST",
        headers,
        body: JSON.stringify({ source: "upstream" }),
        signal: controller.signal,
      });
      await res.body?.cancel().catch(() => {});
      return res.ok;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}

/**
 * 脱敏展示上游配置对象（保护静态字段中意外混入的敏感值，保留 secretHeaders/secretEnv 键名映射）。
 */
function redactUpstreamConfigForDisplay(config: UpstreamServerConfig): Record<string, unknown> {
  if (isHttpUpstreamConfig(config)) {
    const redactedHeaders = config.headers
      ? Object.fromEntries(
          Object.entries(config.headers).map(([k, v]) => [
            k,
            isSensitiveHeader(k, v) ? "[REDACTED]" : v,
          ])
        )
      : undefined;
    return {
      url: config.url,
      ...(redactedHeaders ? { headers: redactedHeaders } : {}),
      ...(config.secretHeaders ? { secretHeaders: { ...config.secretHeaders } } : {}),
      ...(config.allowInsecureHttp !== undefined
        ? { allowInsecureHttp: config.allowInsecureHttp }
        : {}),
      ...(config.enabled !== undefined ? { enabled: config.enabled } : {}),
      ...(config.allowBridge !== undefined ? { allowBridge: [...config.allowBridge] } : {}),
      ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
      ...(config.idleTimeoutMs !== undefined ? { idleTimeoutMs: config.idleTimeoutMs } : {}),
      ...(config.toolFilter !== undefined ? { toolFilter: config.toolFilter } : {}),
      ...(config.description !== undefined ? { description: config.description } : {}),
    };
  }

  const stdioCfg = config as StdioUpstreamServerConfig;
  const redactedEnv = stdioCfg.env
    ? Object.fromEntries(
        Object.entries(stdioCfg.env).map(([k, v]) => [
          k,
          isSensitiveEnvVar(k, v) ? "[REDACTED]" : v,
        ])
      )
    : undefined;
  return {
    command: stdioCfg.command,
    ...(stdioCfg.args !== undefined ? { args: [...stdioCfg.args] } : {}),
    ...(stdioCfg.cwd !== undefined ? { cwd: stdioCfg.cwd } : {}),
    ...(redactedEnv ? { env: redactedEnv } : {}),
    ...(stdioCfg.secretEnv ? { secretEnv: { ...stdioCfg.secretEnv } } : {}),
    ...(stdioCfg.enabled !== undefined ? { enabled: stdioCfg.enabled } : {}),
    ...(stdioCfg.allowBridge !== undefined ? { allowBridge: [...stdioCfg.allowBridge] } : {}),
    ...(stdioCfg.timeoutMs !== undefined ? { timeoutMs: stdioCfg.timeoutMs } : {}),
    ...(stdioCfg.idleTimeoutMs !== undefined ? { idleTimeoutMs: stdioCfg.idleTimeoutMs } : {}),
    ...(stdioCfg.toolFilter !== undefined ? { toolFilter: stdioCfg.toolFilter } : {}),
    ...(stdioCfg.description !== undefined ? { description: stdioCfg.description } : {}),
  };
}

function formatDiffSummary(diff: UpstreamSnapshotDiff): string {
  const parts: string[] = [];
  parts.push(`+${diff.added.length} added`);
  parts.push(`~${diff.changed.length} updated`);
  parts.push(`-${diff.removed.length} removed`);
  return parts.join(", ");
}

/**
 * 清理已移除上游在包级 SQLite 数据库中的加密配置项。
 */
async function cleanupUpstreamPackageConfigDb(
  packageId: string,
  options: { customHome?: string; dataDir?: string }
): Promise<number> {
  const dbPath = resolveDatabasePath(packageId, {
    customHome: options.customHome,
    dataDir: options.dataDir,
  });
  if (!existsSync(dbPath)) {
    return 0;
  }

  const storage = createStorage(packageId, {
    customHome: options.customHome,
    dataDir: options.dataDir,
    recoverOrphans: false,
  });
  let deletedCount = 0;
  try {
    if (typeof (storage as any).ensureInitialized === "function") {
      await (storage as any).ensureInitialized();
    }
    const existing = storage.listConfig();
    for (const key of Object.keys(existing)) {
      const removed = await storage.deleteConfig(key);
      if (removed) {
        deletedCount++;
      }
    }
  } finally {
    await storage.close();
  }
  return deletedCount;
}

/**
 * 注册 `ad upstream` 命令组（add / import / sync / list / remove）。
 */
export function registerUpstreamCommands(program: Command, context?: CliContext): void {
  const upstreamCmd = program
    .command("upstream")
    .description("Manage external MCP upstreams (add, import, sync, list, remove)");

  // -------------------------------------------------------------------------
  // ad upstream add <name>
  // -------------------------------------------------------------------------
  upstreamCmd
    .command("add <name>")
    .description("Register an HTTP or STDIO external MCP upstream in upstreams.json")
    .option("--url <url>", "Streamable HTTP MCP endpoint URL")
    .option(
      "--header <key=value>",
      "Static HTTP header (repeatable; Key=Value or Key:Value)",
      collectRepeatableOption,
      []
    )
    .option(
      "--secret-header <header=CONFIG_KEY>",
      "Map HTTP header to encrypted package config key (repeatable)",
      collectRepeatableOption,
      []
    )
    .option("--allow-insecure-http", "Allow plaintext HTTP to non-loopback upstream URL")
    .option("--command <cmd>", "STDIO MCP server command")
    .option(
      "--args <arg>",
      "STDIO command argument (repeatable)",
      collectRepeatableOption,
      []
    )
    .option("--cwd <dir>", "Working directory for STDIO MCP server")
    .option(
      "--env <KEY=VALUE>",
      "Static environment variable for STDIO MCP server (repeatable)",
      collectRepeatableOption,
      []
    )
    .option(
      "--secret-env <ENV_VAR=CONFIG_KEY>",
      "Map STDIO env var to encrypted package config key (repeatable)",
      collectRepeatableOption,
      []
    )
    .option(
      "--allow-bridge <capability>",
      "Allowed reverse bridge capabilities: progress, elicitation, sampling, roots (repeatable or comma-separated)",
      parseListOption,
      []
    )
    .option("--timeout <duration>", "Tool call timeout (e.g. 30s, 5000ms, 30000)")
    .option("--idle-timeout <duration>", "Idle connection timeout (e.g. 10m, 600000)")
    .option(
      "--allow-tool <pattern>",
      "Allowed tool name or glob pattern (repeatable or comma-separated)",
      parseListOption,
      []
    )
    .option(
      "--deny-tool <pattern>",
      "Denied tool name or glob pattern (repeatable or comma-separated)",
      parseListOption,
      []
    )
    .option("--description <text>", "Human-readable description of this upstream")
    .option("--disabled", "Register upstream in disabled state (enabled: false)")
    .option("--no-sync", "Skip syncing tool metadata snapshot after registration")
    .option("--data-dir <path>", "Custom database storage directory")
    .option("--json", "Output as JSON")
    .action(async (name: string, rawOptions: any, cmd: Command) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      assertValidUpstreamName(name);

      const hasUrl = typeof options.url === "string" && options.url.trim().length > 0;
      const hasCommand = typeof options.command === "string" && options.command.trim().length > 0;
      if (hasUrl && hasCommand) {
        throw new ArgumentError("Cannot specify both --url (HTTP) and --command (STDIO)");
      }
      if (!hasUrl && !hasCommand) {
        throw new ArgumentError("Must specify either --url (HTTP) or --command (STDIO)");
      }

      const timeoutMs = parseOptionalDurationMs(options.timeout, "--timeout");
      const idleTimeoutMs = parseOptionalDurationMs(options.idleTimeout, "--idle-timeout");
      const allowBridge: UpstreamBridgeCapability[] | undefined =
        options.allowBridge && options.allowBridge.length > 0
          ? (options.allowBridge as UpstreamBridgeCapability[])
          : undefined;

      const allowTools: string[] = options.allowTool || [];
      const denyTools: string[] = options.denyTool || [];
      const toolFilter =
        allowTools.length > 0 || denyTools.length > 0
          ? {
              ...(allowTools.length > 0 ? { allow: allowTools } : {}),
              ...(denyTools.length > 0 ? { deny: denyTools } : {}),
            }
          : undefined;

      let config: UpstreamServerConfig;
      if (hasUrl) {
        if ((options.args && options.args.length > 0) || options.cwd || (options.env && options.env.length > 0) || (options.secretEnv && options.secretEnv.length > 0)) {
          throw new ArgumentError("--args, --cwd, --env, and --secret-env are only valid for STDIO upstreams (--command)");
        }
        const headers: Record<string, string> = {};
        for (const rawHeader of (options.header as string[]) || []) {
          const { key, value } = parseKeyValueAssignment(rawHeader, "--header", true);
          headers[key] = value;
        }
        const secretHeaders: Record<string, string> = {};
        for (const rawSecret of (options.secretHeader as string[]) || []) {
          const { key, value } = parseKeyValueAssignment(rawSecret, "--secret-header", true);
          if (!value) {
            throw new ArgumentError(`Invalid --secret-header '${rawSecret}': config key cannot be empty`);
          }
          secretHeaders[key] = value;
        }
        const httpCfg: HttpUpstreamServerConfig = {
          url: options.url.trim(),
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
          ...(Object.keys(secretHeaders).length > 0 ? { secretHeaders } : {}),
          ...(options.allowInsecureHttp ? { allowInsecureHttp: true } : {}),
          ...(options.disabled ? { enabled: false } : {}),
          ...(allowBridge ? { allowBridge } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
          ...(toolFilter ? { toolFilter } : {}),
          ...(options.description ? { description: String(options.description) } : {}),
        };
        assertUpstreamTransportSecurity(name, httpCfg);
        config = httpCfg;
      } else {
        if ((options.header && options.header.length > 0) || (options.secretHeader && options.secretHeader.length > 0) || options.allowInsecureHttp) {
          throw new ArgumentError("--header, --secret-header, and --allow-insecure-http are only valid for HTTP upstreams (--url)");
        }
        const env: Record<string, string> = {};
        for (const rawEnv of (options.env as string[]) || []) {
          const { key, value } = parseKeyValueAssignment(rawEnv, "--env", false);
          env[key] = value;
        }
        const secretEnv: Record<string, string> = {};
        for (const rawSecretEnv of (options.secretEnv as string[]) || []) {
          const { key, value } = parseKeyValueAssignment(rawSecretEnv, "--secret-env", false);
          if (!value) {
            throw new ArgumentError(`Invalid --secret-env '${rawSecretEnv}': config key cannot be empty`);
          }
          secretEnv[key] = value;
        }
        const stdioCfg: StdioUpstreamServerConfig = {
          command: options.command.trim(),
          ...(options.args && options.args.length > 0 ? { args: [...options.args] } : {}),
          ...(options.cwd ? { cwd: String(options.cwd) } : {}),
          ...(Object.keys(env).length > 0 ? { env } : {}),
          ...(Object.keys(secretEnv).length > 0 ? { secretEnv } : {}),
          ...(options.disabled ? { enabled: false } : {}),
          ...(allowBridge ? { allowBridge } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
          ...(toolFilter ? { toolFilter } : {}),
          ...(options.description ? { description: String(options.description) } : {}),
        };
        config = stdioCfg;
      }

      const entry = await upsertUpstreamServer(name, config, context?.customHome);
      const effectiveDataDir = options.dataDir || context?.dataDir;

      let syncInfo:
        | {
            synced: boolean;
            toolCount?: number;
            snapshotDigest?: string;
            syncedAt?: string;
            diff?: UpstreamSnapshotDiff;
          }
        | undefined;

      const shouldSync = options.sync !== false && entry.enabled;
      if (shouldSync) {
        const { DefaultUpstreamMcpConnector } = await import("@actiondock/mcp");
        const connector = new DefaultUpstreamMcpConnector({
          customHome: context?.customHome,
        });
        try {
          const auth = await resolveUpstreamAuthForSync(entry, {
            customHome: context?.customHome,
            dataDir: effectiveDataDir,
          });
          const synced = await connector.syncUpstream({
            upstreamName: entry.name,
            config: entry.config,
            auth,
            customHome: context?.customHome,
          });
          syncInfo = {
            synced: true,
            toolCount: synced.snapshot.tools.length,
            snapshotDigest: synced.snapshot.snapshotDigest,
            syncedAt: synced.snapshot.syncedAt,
            diff: synced.diff,
          };
        } finally {
          await connector.close().catch(() => {});
        }
      } else {
        syncInfo = { synced: false };
      }

      const reloadedSharedServer = await notifyLocalSharedUpstreamReload(context?.customHome);

      const secretKeys = Object.keys(buildUpstreamSecretConfigDeclarations(entry.config));
      const payload = {
        ok: true,
        name: entry.name,
        packageId: entry.packageId,
        transport: entry.transport,
        enabled: entry.enabled,
        allowBridge: entry.allowBridge,
        config: redactUpstreamConfigForDisplay(entry.config),
        sync: syncInfo,
        reloadedSharedServer,
      };

      renderResult(payload, {
        json: options.json,
        humanFormatter: () => {
          const lines: string[] = [
            `[OK] Registered upstream '${entry.name}' (${entry.transport}) as package '${entry.packageId}'`,
          ];
          if (syncInfo?.synced) {
            lines.push(
              `  Synced ${syncInfo.toolCount ?? 0} tool(s) (${formatDiffSummary(syncInfo.diff!)})`
            );
          } else {
            lines.push(
              `  Snapshot sync skipped. Run 'ad upstream sync ${entry.name}' when ready.`
            );
          }
          if (secretKeys.length > 0 && !syncInfo?.synced) {
            for (const key of secretKeys) {
              lines.push(
                `  Configure secret: ad config set ${key} -P ${entry.packageId} --stdin`
              );
            }
          }
          if (reloadedSharedServer) {
            lines.push(`  Notified running '${LOCAL_SHARED_SERVER_NAME}' server to reload.`);
          }
          return lines.join("\n");
        },
        context,
      });
    });

  // -------------------------------------------------------------------------
  // ad upstream import <file>
  // -------------------------------------------------------------------------
  upstreamCmd
    .command("import <file>")
    .description("Import external MCP servers from an mcpServers JSON file with automatic secret migration")
    .option("--dry-run", "Preview import plan and detected secrets without modifying disk or databases")
    .option("--no-sync", "Skip syncing tool snapshots after import")
    .option("--overwrite", "Overwrite existing upstream entries with the same name")
    .option("--data-dir <path>", "Custom database storage directory")
    .option("--json", "Output as JSON")
    .action(async (file: string, rawOptions: any, cmd: Command) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      const resolvedPath = resolve(file);
      if (!existsSync(resolvedPath)) {
        throw new ArgumentError(`Import file not found: '${resolvedPath}'`);
      }

      let rawContent: string;
      try {
        rawContent = readFileSync(resolvedPath, "utf-8");
      } catch (err: any) {
        throw new ArgumentError(`Failed to read import file '${resolvedPath}': ${err?.message || String(err)}`);
      }

      const existingEntries = await listUpstreamEntriesAsync(context?.customHome, {
        includeDisabled: true,
      });
      const existingNames = existingEntries.map((e) => e.name);

      const plan = parseMcpServersImport(rawContent, {
        existingUpstreams: existingNames,
        overwrite: Boolean(options.overwrite),
        dryRun: Boolean(options.dryRun),
      });

      const effectiveDataDir = options.dataDir || context?.dataDir;
      const applyResult = await applyMcpServersImport(plan, {
        customHome: context?.customHome,
        dataDir: effectiveDataDir,
      });

      const syncResults: Array<{
        name: string;
        ok: boolean;
        toolCount?: number;
        diff?: UpstreamSnapshotDiff;
        error?: string;
      }> = [];

      if (!plan.dryRun && options.sync !== false && applyResult.appliedUpstreams.length > 0) {
        const { DefaultUpstreamMcpConnector } = await import("@actiondock/mcp");
        const connector = new DefaultUpstreamMcpConnector({
          customHome: context?.customHome,
        });
        try {
          for (const upstreamName of applyResult.appliedUpstreams) {
            const entry = requireUpstreamEntry(upstreamName, context?.customHome);
            if (!entry.enabled) {
              continue;
            }
            try {
              const auth = await resolveUpstreamAuthForSync(entry, {
                customHome: context?.customHome,
                dataDir: effectiveDataDir,
              });
              const synced = await connector.syncUpstream({
                upstreamName: entry.name,
                config: entry.config,
                auth,
                customHome: context?.customHome,
              });
              syncResults.push({
                name: entry.name,
                ok: true,
                toolCount: synced.snapshot.tools.length,
                diff: synced.diff,
              });
            } catch (err: any) {
              syncResults.push({
                name: entry.name,
                ok: false,
                error: err?.message || String(err),
              });
            }
          }
        } finally {
          await connector.close().catch(() => {});
        }
      }

      const reloadedSharedServer = !plan.dryRun
        ? await notifyLocalSharedUpstreamReload(context?.customHome)
        : false;

      // 严格脱敏：任何输出路径均不得暴露导入计划中的明文密钥值
      const sanitizedItems = plan.items.map((item) => ({
        originalName: item.originalName,
        upstreamName: item.upstreamName,
        packageId: item.packageId,
        transport: item.transport,
        action: item.action,
        config: redactUpstreamConfigForDisplay(item.config),
        secrets: item.secrets.map((s) => ({
          packageId: s.packageId,
          configKey: s.configKey,
          sourceKind: s.sourceKind,
          sourceName: s.sourceName,
          isPlaceholder: s.isPlaceholder,
        })),
        warnings: item.warnings,
      }));

      const payload = {
        ok: true,
        dryRun: plan.dryRun,
        appliedUpstreams: applyResult.appliedUpstreams,
        skippedUpstreams: applyResult.skippedUpstreams,
        migratedSecretsCount: applyResult.migratedSecretsCount,
        skippedPlaceholderSecretsCount: applyResult.skippedPlaceholderSecretsCount,
        items: sanitizedItems,
        skipped: plan.skipped,
        warnings: plan.warnings,
        syncResults,
        reloadedSharedServer,
      };

      renderResult(payload, {
        json: options.json,
        humanFormatter: () => {
          const lines: string[] = [];
          if (plan.dryRun) {
            lines.push(`[DRY RUN] Planned import from '${resolvedPath}':`);
          } else {
            lines.push(
              `[OK] Imported ${applyResult.appliedUpstreams.length} upstream(s) from '${resolvedPath}' (migrated ${applyResult.migratedSecretsCount} secret(s) to encrypted storage)`
            );
          }
          for (const item of sanitizedItems) {
            const secretSummary =
              item.secrets.length > 0
                ? `, secrets: ${item.secrets.map((s) => `${s.sourceName}->${s.configKey}${s.isPlaceholder ? " (placeholder)" : ""}`).join(", ")}`
                : "";
            lines.push(
              `  - [${item.action}] ${item.upstreamName} (${item.transport}, package: ${item.packageId}${secretSummary})`
            );
            for (const warn of item.warnings) {
              lines.push(`      warning: ${warn}`);
            }
          }
          for (const skip of plan.skipped) {
            lines.push(`  - [skipped] ${skip.originalName}: ${skip.reason}`);
          }
          for (const sr of syncResults) {
            if (sr.ok) {
              lines.push(
                `  - [synced] ${sr.name}: ${sr.toolCount ?? 0} tool(s) (${formatDiffSummary(sr.diff!)})`
              );
            } else {
              lines.push(`  - [sync failed] ${sr.name}: ${sr.error}`);
            }
          }
          if (reloadedSharedServer) {
            lines.push(`  Notified running '${LOCAL_SHARED_SERVER_NAME}' server to reload.`);
          }
          return lines.join("\n");
        },
        context,
      });
    });

  // -------------------------------------------------------------------------
  // ad upstream sync [name]
  // -------------------------------------------------------------------------
  upstreamCmd
    .command("sync [name]")
    .description("Connect to one or all enabled external MCP upstreams and refresh tool metadata snapshots")
    .option("--data-dir <path>", "Custom database storage directory")
    .option("--json", "Output as JSON")
    .action(async (name: string | undefined, rawOptions: any, cmd: Command) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      const effectiveDataDir = options.dataDir || context?.dataDir;

      const targets: ResolvedUpstreamEntry[] = name
        ? [requireUpstreamEntry(name, context?.customHome)]
        : await listUpstreamEntriesAsync(context?.customHome, { includeDisabled: false });

      if (targets.length === 0) {
        const emptyPayload = {
          ok: true,
          results: [],
          reloadedSharedServer: false,
        };
        renderResult(emptyPayload, {
          json: options.json,
          humanFormatter: () =>
            "No enabled MCP upstreams registered. Run 'ad upstream add <name> ...' to register one.",
          context,
        });
        return;
      }

      const { DefaultUpstreamMcpConnector } = await import("@actiondock/mcp");
      const connector = new DefaultUpstreamMcpConnector({
        customHome: context?.customHome,
      });

      const results: Array<{
        name: string;
        packageId: string;
        ok: boolean;
        toolCount?: number;
        syncedAt?: string;
        snapshotDigest?: string;
        diff?: UpstreamSnapshotDiff;
        error?: { code: string; message: string };
      }> = [];

      try {
        for (const entry of targets) {
          try {
            const auth = await resolveUpstreamAuthForSync(entry, {
              customHome: context?.customHome,
              dataDir: effectiveDataDir,
            });
            const synced = await connector.syncUpstream({
              upstreamName: entry.name,
              config: entry.config,
              auth,
              customHome: context?.customHome,
            });
            results.push({
              name: entry.name,
              packageId: entry.packageId,
              ok: true,
              toolCount: synced.snapshot.tools.length,
              syncedAt: synced.snapshot.syncedAt,
              snapshotDigest: synced.snapshot.snapshotDigest,
              diff: synced.diff,
            });
          } catch (err: any) {
            if (name) {
              throw err;
            }
            results.push({
              name: entry.name,
              packageId: entry.packageId,
              ok: false,
              error: {
                code: err?.code || "UPSTREAM_UNAVAILABLE",
                message: err?.message || String(err),
              },
            });
          }
        }
      } finally {
        await connector.close().catch(() => {});
      }

      const anySuccess = results.some((r) => r.ok);
      const anyFailed = results.some((r) => !r.ok);
      const reloadedSharedServer = anySuccess
        ? await notifyLocalSharedUpstreamReload(context?.customHome)
        : false;

      const payload = {
        ok: !anyFailed,
        results,
        reloadedSharedServer,
      };

      renderResult(payload, {
        json: options.json,
        humanFormatter: () => {
          const lines: string[] = [];
          for (const r of results) {
            if (r.ok && r.diff) {
              lines.push(
                `[OK] Synced '${r.name}' (${r.packageId}): ${r.toolCount ?? 0} tool(s) — ${formatDiffSummary(r.diff)}`
              );
              if (r.diff.added.length > 0) {
                lines.push(`  added:   ${r.diff.added.join(", ")}`);
              }
              if (r.diff.changed.length > 0) {
                lines.push(`  updated: ${r.diff.changed.join(", ")}`);
              }
              if (r.diff.removed.length > 0) {
                lines.push(`  removed: ${r.diff.removed.join(", ")}`);
              }
            } else {
              lines.push(
                `[ERROR] Failed to sync '${r.name}' (${r.packageId}): ${r.error?.message || "Unknown error"}`
              );
            }
          }
          if (reloadedSharedServer) {
            lines.push(`Notified running '${LOCAL_SHARED_SERVER_NAME}' server to reload.`);
          }
          return lines.join("\n");
        },
        context,
      });

      if (anyFailed) {
        if (context) {
          context.exitCode = 1;
        } else {
          process.exitCode = 1;
        }
      }
    });

  // -------------------------------------------------------------------------
  // ad upstream list [name]
  // -------------------------------------------------------------------------
  upstreamCmd
    .command("list [name]")
    .description("List registered external MCP upstreams or inspect one upstream offline")
    .option("--json", "Output as JSON")
    .action(async (name: string | undefined, rawOptions: any, cmd: Command) => {
      const options = getEffectiveOptions(rawOptions, cmd);

      const loadSnapshotSafe = async (
        upstreamName: string
      ): Promise<{
        status: "synced" | "missing" | "corrupted";
        snapshot?: UpstreamSnapshot;
        error?: string;
      }> => {
        try {
          const snap = await loadUpstreamSnapshotAsync(upstreamName, context?.customHome);
          if (!snap) {
            return { status: "missing" };
          }
          return { status: "synced", snapshot: snap };
        } catch (err: any) {
          return {
            status: "corrupted",
            error: err?.message || String(err),
          };
        }
      };

      if (name) {
        const entry = requireUpstreamEntry(name, context?.customHome);
        const snapState = await loadSnapshotSafe(entry.name);
        const detail = {
          name: entry.name,
          packageId: entry.packageId,
          transport: entry.transport,
          enabled: entry.enabled,
          allowBridge: entry.allowBridge,
          config: redactUpstreamConfigForDisplay(entry.config),
          snapshot: {
            status: snapState.status,
            syncedAt: snapState.snapshot?.syncedAt ?? null,
            snapshotDigest: snapState.snapshot?.snapshotDigest ?? null,
            serverInfo: snapState.snapshot?.serverInfo ?? null,
            toolCount: snapState.snapshot?.tools.length ?? 0,
            tools: (snapState.snapshot?.tools ?? []).map((t) => ({
              actionId: t.actionId,
              originalToolName: t.originalToolName,
              ...(t.description ? { description: t.description } : {}),
            })),
            ...(snapState.error ? { error: snapState.error } : {}),
          },
        };

        renderResult(detail, {
          json: options.json,
          humanFormatter: () => {
            const target = isHttpUpstreamConfig(entry.config)
              ? entry.config.url
              : `${entry.config.command}${entry.config.args?.length ? ` ${entry.config.args.join(" ")}` : ""}`;
            const lines: string[] = [
              `Upstream: ${entry.name} (${entry.packageId})`,
              `  Transport:   ${entry.transport}`,
              `  Target:      ${target}`,
              `  Enabled:     ${entry.enabled ? "yes" : "no"}`,
              `  AllowBridge: ${entry.allowBridge.join(", ") || "(none)"}`,
              `  Snapshot:    ${snapState.status}${snapState.snapshot?.syncedAt ? ` (synced at ${snapState.snapshot.syncedAt})` : ""}`,
              `  Tools:       ${detail.snapshot.toolCount}`,
            ];
            if (snapState.snapshot?.snapshotDigest) {
              lines.push(`  Digest:      ${snapState.snapshot.snapshotDigest}`);
            }
            if (snapState.error) {
              lines.push(`  Error:       ${snapState.error}`);
            }
            if (detail.snapshot.tools.length > 0) {
              lines.push("  Tool List:");
              for (const t of detail.snapshot.tools) {
                const desc = t.description ? ` - ${t.description}` : "";
                lines.push(`    - ${entry.packageId}/${t.actionId} (upstream: ${t.originalToolName})${desc}`);
              }
            }
            return lines.join("\n");
          },
          context,
        });
        return;
      }

      const entries = await listUpstreamEntriesAsync(context?.customHome, {
        includeDisabled: true,
      });

      const items = await Promise.all(
        entries.map(async (entry) => {
          const snapState = await loadSnapshotSafe(entry.name);
          const target = isHttpUpstreamConfig(entry.config)
            ? entry.config.url
            : entry.config.command;
          return {
            name: entry.name,
            packageId: entry.packageId,
            transport: entry.transport,
            target,
            enabled: entry.enabled,
            allowBridge: entry.allowBridge,
            snapshotStatus: snapState.status,
            toolCount: snapState.snapshot?.tools.length ?? 0,
            syncedAt: snapState.snapshot?.syncedAt ?? null,
            config: redactUpstreamConfigForDisplay(entry.config),
          };
        })
      );

      renderResult(
        { upstreams: items },
        {
          json: options.json,
          humanFormatter: () => {
            if (items.length === 0) {
              return "No external MCP upstreams registered.\nRun 'ad upstream add <name> --url <url>' or 'ad upstream import <file>' to register one.";
            }
            const lines: string[] = [`Registered External MCP Upstreams (${items.length}):`];
            for (const item of items) {
              const stateLabel = item.enabled ? "enabled" : "disabled";
              lines.push(
                `  - ${item.name} (${item.packageId}) [${item.transport}, ${stateLabel}] ${item.target} | snapshot: ${item.snapshotStatus}, tools: ${item.toolCount}`
              );
            }
            return lines.join("\n");
          },
          context,
        }
      );
    });

  // -------------------------------------------------------------------------
  // ad upstream remove <name>
  // -------------------------------------------------------------------------
  upstreamCmd
    .command("remove <name>")
    .alias("rm")
    .description("Remove an external MCP upstream, its cached snapshot, and encrypted package config entries")
    .option("--data-dir <path>", "Custom database storage directory")
    .option("--json", "Output as JSON")
    .action(async (name: string, rawOptions: any, cmd: Command) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      assertValidUpstreamName(name);

      const { removed, entry } = await removeUpstreamServer(name, context?.customHome);
      if (!removed) {
        throw new ActionDockError(
          UPSTREAM_NOT_FOUND,
          `Upstream MCP server '${name}' is not registered`,
          { upstreamName: name, packageId: formatUpstreamPackageId(name) }
        );
      }

      const packageId = entry?.packageId ?? formatUpstreamPackageId(name);
      const snapshotDeleted = await deleteUpstreamSnapshot(name, context?.customHome);
      const deletedConfigCount = await cleanupUpstreamPackageConfigDb(packageId, {
        customHome: context?.customHome,
        dataDir: options.dataDir || context?.dataDir,
      });
      const reloadedSharedServer = await notifyLocalSharedUpstreamReload(context?.customHome);

      const payload = {
        ok: true,
        name,
        packageId,
        removed: true,
        snapshotDeleted,
        deletedConfigCount,
        reloadedSharedServer,
      };

      renderResult(payload, {
        json: options.json,
        humanFormatter: () => {
          const lines: string[] = [
            `[OK] Removed upstream '${name}' (${packageId})`,
            `  Snapshot cache: ${snapshotDeleted ? "deleted" : "not present"}`,
            `  Encrypted config entries deleted: ${deletedConfigCount}`,
          ];
          if (reloadedSharedServer) {
            lines.push(`  Notified running '${LOCAL_SHARED_SERVER_NAME}' server to reload.`);
          }
          return lines.join("\n");
        },
        context,
      });
    });
}
