import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  ActionDockError,
  CAPABILITY_UNAVAILABLE,
  createNodePlatform,
  findProjectRoot,
  loadProjectConfig,
  openManagedAccess,
  parseDuration,
  startActionDockServer,
  type RunOrigin,
  type ManagedAccessChange,
  type LocalPackagePreparer,
} from "@actiondock/core";
import { parseActionRef } from "@actiondock/core/graph";
import { DefaultPackageRuntime, InMemoryEventSink } from "@actiondock/core/package";
import type { ActionDockManifest } from "@actiondock/core/project";
import { resolvePackageRoot } from "@actiondock/core/registry";
import {
  assertValidServerName,
  createActionDockHost,
  createServerRegistryRecord,
  createServerRunOrigin,
  DEFAULT_SERVER_IDLE_GRACE_MS,
  SHARED_EXECUTION_CAPABILITY,
  createNodeProcessManager,
  SessionLeaseRegistry,
  DefaultActionDockHost,
  filterActionsByPolicy,
  formatHostForUrl,
  isLoopbackHost,
  LOCAL_SHARED_SERVER_NAME,
  normalizeServerViews,
  PackagesReloader,
  removeServerRecord,
  resolveDirectoryPackagesAsync,
  resolveServerLogPath,
  RotatingFileLogWriter,
  ServerIdleTracker,
  WorkerPackageExecutor,
  writeServerRecord,
  type ActionDockHost,
  type ActionDockServerInstance,
  type CatalogChangeFlags,
  type EffectiveServerPolicy,
  type McpDelegateContext,
  type ReloadMode,
  type SharedExecutionAcceptance,
  type SharedExecutionGate,
  type SharedExecutionRequest,
  type ServerOptions,
  type ServerTlsOptions,
  type ServerViewOptions,
} from "@actiondock/core/server";
import {
  getUpstreamEntry,
  isUpstreamPackageId,
  parseUpstreamNameFromPackageId,
} from "@actiondock/core/upstream";
import { Command } from "commander";
import { ArgumentError, ExecutionError, packageNotFoundError } from "../errors";
import { writeStderr, writeStdout } from "../renderer";
import type { CliContext } from "../types";
import { createServerRestarter, takeRestartHandoff } from "../services/server-restart";
import { createConsoleAuth, type ConsoleAuth } from "../services/console-auth";
import { createConsoleWeb } from "../services/console-web";
import { createManagedProtocol } from "../services/managed-protocol";
import { assertManagedServeOptions, createManagedAccessResolver, resolveConsoleDeployment } from "../services/serve-console";
import { CLI_VERSION } from "./index";
import {
  ensureSelfSignedCertificate,
  getEffectiveOptions,
  loadViewsFromFile,
  mergeServerViews,
  normalizeCorsOrigins,
  parseListOption,
  printServerBanner,
  resolveMaxBodyBytes,
  resolveServerHost,
  resolveServerPort,
  resolveServerToken,
} from "../utils";
import { collectRepeatableOption } from "./runs/shared";
import { registerServeManagementCommands } from "./serve-management";

type McpExposureMode = "flat" | "gateway";

function parseServeLimit(option: string, raw: string | undefined, duration = false): number | undefined {
  if (raw === undefined) return undefined;
  let value: number | undefined;
  try {
    value = duration ? parseDuration(raw) : /^\d+$/.test(raw) ? Number(raw) : undefined;
  } catch (err) {
    throw new ArgumentError(`Invalid ${option}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const minimum = option === "--shutdown-grace" ? 0 : 1;
  const maximum = duration ? 2_147_483_647 : Number.MAX_SAFE_INTEGER;
  if (value === undefined || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new ArgumentError(`Invalid ${option}: expected an integer from ${minimum} through ${maximum}${duration ? " ms" : ""}`);
  }
  return value;
}

function parseReloadMode(raw: unknown, isShared: boolean): ReloadMode {
  if (raw === undefined || raw === null || raw === "") {
    return isShared ? "version" : "off";
  }
  const value = String(raw).trim().toLowerCase();
  if (value === "dev" || value === "version" || value === "off") {
    return value;
  }
  throw new ArgumentError(
    `Invalid --reload mode '${String(raw)}': expected one of 'dev', 'version', or 'off'`
  );
}

function parseExposureMode(raw: unknown): McpExposureMode {
  if (raw === undefined || raw === null || raw === "") {
    return "flat";
  }
  const value = String(raw).trim().toLowerCase();
  if (value === "flat" || value === "gateway") {
    return value;
  }
  throw new ArgumentError(
    `Invalid --exposure mode '${String(raw)}': expected 'flat' or 'gateway'`
  );
}

function parseAutoIdleGraceMs(raw: unknown): { enabled: boolean; graceMs: number } {
  const autoStartedEnv = process.env.ACTIONDOCK_SHARED_AUTO_STARTED === "1";
  if (raw === undefined || raw === false) {
    return {
      enabled: autoStartedEnv,
      graceMs: DEFAULT_SERVER_IDLE_GRACE_MS,
    };
  }
  if (raw === true || raw === "") {
    return {
      enabled: true,
      graceMs: DEFAULT_SERVER_IDLE_GRACE_MS,
    };
  }
  const trimmed = String(raw).trim();
  if (/^\d+$/.test(trimmed)) {
    const ms = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(ms) || ms < 0 || ms > 2_147_483_647) {
      throw new ArgumentError(`Invalid --auto-idle value '${trimmed}': must be a duration from 0 through 2147483647 ms`);
    }
    return { enabled: true, graceMs: ms };
  }
  try {
    const ms = parseDuration(trimmed);
    if (ms === undefined || !Number.isSafeInteger(ms) || ms < 0 || ms > 2_147_483_647) {
      throw new ArgumentError(`Invalid --auto-idle value '${trimmed}': must be a duration from 0 through 2147483647 ms`);
    }
    return { enabled: true, graceMs: ms };
  } catch (err: any) {
    throw new ArgumentError(`Invalid --auto-idle value '${trimmed}': ${err?.message || String(err)}`);
  }
}

/**
 * 解析 serve 命令的 TLS 传输配置（证书读取与自签降级的单一事实源）。
 */
async function resolveServeTls(
  options: any,
  host: string
): Promise<ServerTlsOptions | undefined> {
  const httpsEnabled = Boolean(
    options.https ||
      options.tlsCert ||
      options.tlsKey ||
      process.env?.ACTIONDOCK_HTTPS === "true" ||
      process.env?.ACTIONDOCK_HTTPS === "1" ||
      process.env?.ACTIONDOCK_TLS_CERT ||
      process.env?.ACTIONDOCK_TLS_KEY
  );
  if (!httpsEnabled) {
    return undefined;
  }

  const certPath = options.tlsCert || process.env?.ACTIONDOCK_TLS_CERT;
  const keyPath = options.tlsKey || process.env?.ACTIONDOCK_TLS_KEY;
  const caPath = options.tlsCa || process.env?.ACTIONDOCK_TLS_CA;
  const passphrase = options.tlsPassphrase || process.env?.ACTIONDOCK_TLS_PASSPHRASE;

  if (certPath && keyPath) {
    try {
      return {
        certPath: resolve(certPath),
        keyPath: resolve(keyPath),
        ca: caPath ? readFileSync(resolve(caPath), "utf-8") : undefined,
        passphrase,
      };
    } catch (err: any) {
      throw new ArgumentError(`Failed to read TLS certificate/key files: ${err.message}`);
    }
  }
  if (certPath || keyPath) {
    throw new ArgumentError("Both --tls-cert and --tls-key must be provided together");
  }
  const selfSigned = await ensureSelfSignedCertificate({ host });
  return {
    cert: selfSigned.cert,
    key: selfSigned.key,
    certPath: selfSigned.certPath,
    keyPath: selfSigned.keyPath,
  };
}

/**
 * 解析 serve 命令的目标目录与工程上下文：
 * - 显式传入一个或多个 `-d, --dir <path>` 时经 `resolveDirectoryPackagesAsync` 展开单包或工作区，
 *   目录不存在或无任何包时立即报错退出，严禁向上回退；
 * - 未传 `-d` 且开启 `--shared` 时进入共享注册表聚合模式（消费已链接工作区与外部上游）；
 * - 未传 `-d` 且为普通隔离模式时保持原有当前目录工程探测行为。
 */
async function resolveServeDirectoriesAndProject(
  options: any,
  isShared: boolean,
  context?: CliContext
): Promise<{
  explicitDirs: string[];
  projectRoot: string | undefined;
  projectConfig: ActionDockManifest | undefined;
  projectName: string;
}> {
  const rawDirs: string[] = Array.isArray(options.dir)
    ? options.dir.filter((d: unknown): d is string => typeof d === "string" && d.trim().length > 0)
    : typeof options.dir === "string" && options.dir.trim().length > 0
      ? [options.dir]
      : [];

  if (rawDirs.length > 0) {
    const explicitDirs = rawDirs.map((d) => resolve(d));
    const resolved = await resolveDirectoryPackagesAsync(explicitDirs, {
      onConflict: "throw",
    });

    if (resolved.packages.length === 0 && resolved.diagnostics.length > 0) {
      const first = resolved.diagnostics[0];
      throw new ExecutionError(
        `Failed to load package in '${first.path}': ${first.message}`,
        first,
        first.code
      );
    }

    if (
      explicitDirs.length === 1 &&
      resolved.packages.length === 1 &&
      resolve(resolved.packages[0].packageRoot) === explicitDirs[0]
    ) {
      const single = resolved.packages[0];
      return {
        explicitDirs,
        projectRoot: single.packageRoot,
        projectConfig: single.projectConfig as ActionDockManifest,
        projectName: `${single.projectConfig.name} (${single.projectConfig.id})`,
      };
    }

    return {
      explicitDirs,
      projectRoot: undefined,
      projectConfig: undefined,
      projectName: `${resolved.packages.length} package(s) from ${explicitDirs.length} dir(s)`,
    };
  }

  if (isShared) {
    return {
      explicitDirs: [],
      projectRoot: undefined,
      projectConfig: undefined,
      projectName: "Shared Local Aggregator (local-shared)",
    };
  }

  const projectRoot = findProjectRoot(process.cwd());
  if (!projectRoot) {
    return {
      explicitDirs: [],
      projectRoot: undefined,
      projectConfig: undefined,
      projectName: "Global Registry Mode",
    };
  }
  try {
    const projectConfig = loadProjectConfig(projectRoot);
    return {
      explicitDirs: [],
      projectRoot,
      projectConfig,
      projectName: `${projectConfig.name} (${projectConfig.id})`,
    };
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    writeStderr(
      `Warning: Failed to load project manifest at '${projectRoot}' (${reason}); falling back to Global Registry Mode and ignoring manifest server.views config.`,
      context
    );
    return {
      explicitDirs: [],
      projectRoot,
      projectConfig: undefined,
      projectName: "Global Registry Mode",
    };
  }
}

/**
 * 解析 serve 命令的虚拟视图配置（工程配置、--views-file、--views 三源合并）。
 */
function resolveServeViews(
  options: any,
  projectConfig: ActionDockManifest | undefined
): Record<string, ServerViewOptions> | ServerViewOptions[] | undefined {
  const fileViews = options.viewsFile
    ? loadViewsFromFile(options.viewsFile)
    : undefined;

  let cliViews: Record<string, ServerViewOptions> | ServerViewOptions[] | undefined;
  if (options.views) {
    try {
      const parsed =
        typeof options.views === "string" ? JSON.parse(options.views) : options.views;
      cliViews =
        parsed &&
        typeof parsed === "object" &&
        "views" in parsed &&
        (typeof (parsed as Record<string, unknown>).views === "object" ||
          Array.isArray((parsed as Record<string, unknown>).views))
          ? ((parsed as Record<string, unknown>).views as
              | Record<string, ServerViewOptions>
              | ServerViewOptions[])
          : (parsed as Record<string, ServerViewOptions> | ServerViewOptions[]);
    } catch {
      throw new ArgumentError("Invalid --views JSON. Check the view configuration syntax.");
    }
  }

  const configViews = projectConfig?.server?.views;
  return mergeServerViews(mergeServerViews(configViews, fileViews), cliViews);
}

interface ServeAllowlistSetup {
  packageAllowlist: string[] | undefined;
  actionAllowlist: string[] | undefined;
  explicitPackages: Array<{ packageRoot: string }>;
  resolvedPackageIds: string[];
  hasSelection: boolean;
}

function isRegisteredUpstreamPackage(pkgId: string, customHome?: string): boolean {
  if (!isUpstreamPackageId(pkgId)) {
    return false;
  }
  const upstreamName = parseUpstreamNameFromPackageId(pkgId);
  if (!upstreamName) {
    return false;
  }
  const entry = getUpstreamEntry(upstreamName, customHome);
  return Boolean(entry && entry.enabled);
}

/**
 * 装配 serve 命令的三路授权白名单与显式包装载列表（支持磁盘包与 `mcp.<name>` 外部上游虚拟包）。
 */
function resolveServeAllowlists(
  options: any,
  projectRoot: string | undefined,
  viewsConfig: Record<string, ServerViewOptions> | ServerViewOptions[] | undefined,
  isShared: boolean,
  context?: CliContext
): ServeAllowlistSetup {
  const rawPackages: string[] = options.package || [];
  const rawActions: string[] = options.action || [];

  const packageAllowlist: string[] | undefined =
    rawPackages.length > 0 ? [] : undefined;
  const actionAllowlist: string[] | undefined =
    rawActions.length > 0 ? [...rawActions] : undefined;
  const resolvedPackageIds: string[] = [];
  const explicitPackages: Array<{ packageRoot: string }> = [];

  const registerExplicitPackage = (root: string): void => {
    if (!projectRoot || root !== projectRoot) {
      if (!explicitPackages.some((p) => p.packageRoot === root)) {
        explicitPackages.push({ packageRoot: root });
      }
    }
  };

  for (const pkgId of rawPackages) {
    if (pkgId === "*") {
      if (!packageAllowlist!.includes("*")) {
        packageAllowlist!.push("*");
      }
      continue;
    }
    if (isRegisteredUpstreamPackage(pkgId, context?.customHome)) {
      if (!packageAllowlist!.includes(pkgId)) {
        packageAllowlist!.push(pkgId);
      }
      if (!resolvedPackageIds.includes(pkgId)) {
        resolvedPackageIds.push(pkgId);
      }
      continue;
    }
    const root = resolvePackageRoot(pkgId, projectRoot || undefined, context?.customHome);
    if (!root) {
      throw packageNotFoundError(pkgId);
    }
    registerExplicitPackage(root);
    let resolvedId = pkgId;
    try {
      const config = loadProjectConfig(root);
      if (config.id) {
        resolvedId = config.id;
        if (!packageAllowlist!.includes(config.id)) {
          packageAllowlist!.push(config.id);
        }
      }
    } catch (err: unknown) {
      const reason = err instanceof Error ? err.message : String(err);
      writeStderr(
        `Warning: Failed to load manifest for package '${pkgId}' (${reason}); using the raw identifier for allowlist resolution.`,
        context
      );
    }
    if (!packageAllowlist!.includes(pkgId)) {
      packageAllowlist!.push(pkgId);
    }
    if (!resolvedPackageIds.includes(resolvedId)) {
      resolvedPackageIds.push(resolvedId);
    }
  }

  for (const actRef of rawActions) {
    try {
      const parsed = parseActionRef(actRef);
      if (parsed.packageId) {
        if (isRegisteredUpstreamPackage(parsed.packageId, context?.customHome)) {
          continue;
        }
        const root = resolvePackageRoot(parsed.packageId, projectRoot || undefined, context?.customHome);
        if (root) {
          registerExplicitPackage(root);
        } else {
          writeStderr(
            `Warning: Package '${parsed.packageId}' specified in action '${actRef}' was not found.`,
            context
          );
        }
      }
    } catch {
      // 忽略非标准或短引用形态
    }
  }

  if (viewsConfig) {
    const viewItems = Array.isArray(viewsConfig) ? viewsConfig : Object.values(viewsConfig);
    for (const item of viewItems) {
      if (!item || typeof item !== "object") continue;
      if (Array.isArray(item.packageAllowlist)) {
        for (const pkgId of item.packageAllowlist) {
          if (typeof pkgId === "string" && pkgId !== "*") {
            if (isRegisteredUpstreamPackage(pkgId, context?.customHome)) {
              continue;
            }
            const root = resolvePackageRoot(pkgId, projectRoot || undefined, context?.customHome);
            if (root) {
              registerExplicitPackage(root);
            }
          }
        }
      }
      if (Array.isArray(item.actionAllowlist)) {
        for (const actRef of item.actionAllowlist) {
          if (typeof actRef === "string") {
            try {
              const parsed = parseActionRef(actRef);
              if (parsed.packageId) {
                if (isRegisteredUpstreamPackage(parsed.packageId, context?.customHome)) {
                  continue;
                }
                const root = resolvePackageRoot(parsed.packageId, projectRoot || undefined, context?.customHome);
                if (root) {
                  registerExplicitPackage(root);
                }
              }
            } catch (err: unknown) {
              const reason = err instanceof Error ? err.message : String(err);
              writeStderr(
                `Warning: Invalid action reference '${actRef}' in action allowlist: ${reason}`,
                context
              );
            }
          }
        }
      }
    }
  }

  const hasSelection = rawPackages.length > 0 || rawActions.length > 0;
  // 本机共享聚合服务（--shared）未显式缩窄白名单时默认授权全部已加载包与上游虚拟包；
  // 普通隔离服务保持 fail-closed 默认拒绝语义，与公网安全基线完全一致。
  const effectivePackageAllowlist =
    packageAllowlist ?? (isShared && !hasSelection && !viewsConfig ? ["*"] : undefined);

  return {
    packageAllowlist: effectivePackageAllowlist,
    actionAllowlist,
    explicitPackages,
    resolvedPackageIds,
    hasSelection,
  };
}

function printServeReadyBanner(args: {
  server: { port: number };
  host: string;
  tls?: ServerTlsOptions;
  token?: string;
  allowQueryToken: boolean;
  enableManagement: boolean;
  enableMcp: boolean;
  mcpOnly: boolean;
  corsOrigins?: string[];
  exposeDebugInfo: boolean;
  projectRoot?: string;
  projectName: string;
  resolvedPackageIds: string[];
  actionAllowlist?: string[];
  pendingPackageCount?: number;
  viewsConfig?: Record<string, ServerViewOptions> | ServerViewOptions[];
  defaultMcpEnabled: boolean;
  catalog: { packages: number; actions: number; allowed: [name: string, count: number][] };
  maxBodyOption?: string;
  reloadMode: ReloadMode;
  exposure: McpExposureMode;
  isShared: boolean;
  managedName?: string;
  serverName?: string;
  context?: CliContext;
}): void {
  const {
    server,
    host,
    tls,
    token,
    allowQueryToken,
    enableManagement,
    enableMcp,
    mcpOnly,
    corsOrigins,
    exposeDebugInfo,
    projectRoot,
    projectName,
    resolvedPackageIds,
    actionAllowlist,
    pendingPackageCount,
    viewsConfig,
    catalog,
    defaultMcpEnabled,
    maxBodyOption,
    reloadMode,
    exposure,
    isShared,
    managedName,
    serverName,
    context,
  } = args;

  const displayHost = formatHostForUrl(host);
  const actualEndpointHost = formatHostForUrl(host === "0.0.0.0" ? "127.0.0.1" : host);
  const scheme = tls ? "https" : "http";

  printServerBanner(
    `ActionDock 2.0 HTTP Runner Server`,
    scheme,
    displayHost,
    server.port,
    context,
    {
      views: viewsConfig,
      endpointHost: actualEndpointHost,
      enableMcp,
    }
  );
  if (isShared) {
    writeStdout(`  * Mode:            Shared Local Aggregator (${serverName || LOCAL_SHARED_SERVER_NAME}, reusable=true)`, context);
  } else if (managedName) {
    writeStdout(`  * Mode:            Managed (${managedName}${mcpOnly ? ", MCP only" : ""})`, context);
  } else if (mcpOnly) {
    writeStdout(`  * Mode:            MCP Only (/api/v2/* REST disabled)`, context);
  }
  if (resolvedPackageIds.length > 0) {
    writeStdout(`  * Packages:        ${resolvedPackageIds.join(", ")}`, context);
  } else {
    writeStdout(`  * Project:         ${projectName}`, context);
  }
  if (actionAllowlist && actionAllowlist.length > 0) {
    writeStdout(`  * Actions:         ${actionAllowlist.join(", ")}`, context);
  }
  if (projectRoot && exposeDebugInfo) {
    writeStdout(`  * Root Path:       ${projectRoot}`, context);
  }
  // 按需加载的共享服务只登记目录，未用包在首次授权执行前不装载
  if (pendingPackageCount) {
    writeStdout(
      `  * Registered:      ${catalog.packages} package(s), ${catalog.actions} action(s) (${pendingPackageCount} pending first execution)`,
      context
    );
  } else {
    writeStdout(`  * Loaded:          ${catalog.packages} package(s), ${catalog.actions} action(s)`, context);
  }
  for (const [name, count] of catalog.allowed) {
    writeStdout(`  * Allowed Actions: ${name} (${count})`, context);
  }
  if (managedName) {
    writeStdout("  * Access:          Manage roles and tokens in the console.", context);
  } else if (catalog.allowed[0]?.[1] === 0) {
    writeStderr("The default view allows zero actions. Select an authorized named view, or set --action <packageId/actionId> or --package <packageId> for the default view.", context);
  } else if (!mcpOnly) {
    const connectionHint = token || tls
      ? "Set up a remote profile, then run 'ad list -p <profile>'."
      : `Try: ad list --server ${scheme}://${actualEndpointHost}:${server.port}`;
    writeStdout(`  * Discovery:       ${connectionHint}`, context);
  }
  writeStdout(`  * Reload Mode:     ${reloadMode}`, context);
  if (defaultMcpEnabled) {
    writeStdout(`  * MCP Exposure:    ${exposure} (default for /mcp)`, context);
  }
  if (tls) {
    const tlsDesc = tls.certPath ? `Enabled (${tls.certPath})` : "Enabled (Self-Signed)";
    writeStdout(`  * TLS / HTTPS:     ${tlsDesc}`, context);
  }
  const authDesc = token
    ? allowQueryToken
      ? "Bearer Token / Query Token Enabled"
      : "Bearer Token Enabled (Query Token Disabled)"
    : "Disabled (Public/Local)";
  writeStdout(`  * Authentication:  ${authDesc}`, context);
  writeStdout(`  * Default View Management APIs: ${enableManagement ? "Enabled" : "Disabled (Default)"}`, context);
  writeStdout(`  * CORS Origins:    ${corsOrigins ? corsOrigins.join(", ") : "Disabled (Default)"}`, context);
  writeStdout(`  * Max Body Size:   ${maxBodyOption || "1mb"}`, context);
  writeStdout(
    `  * Health Endpoint: ${scheme}://${actualEndpointHost}:${server.port}${mcpOnly ? "/health" : "/api/v2/health"}`,
    context
  );
  if (defaultMcpEnabled) {
    writeStdout(
      `  * MCP Endpoint:    ${scheme}://${actualEndpointHost}:${server.port}/mcp`,
      context
    );
    writeStdout(
      `  * MCP Variants:    ${scheme}://${actualEndpointHost}:${server.port}/mcp/flat, ${scheme}://${actualEndpointHost}:${server.port}/mcp/gateway`,
      context
    );
  }
  writeStdout(`======================================================\n`, context);
  writeStdout(`Server is ready to accept remote requests.`, context);
  writeStdout(`Press Ctrl+C to terminate.\n`, context);
}

export function registerServeCommand(program: Command, context?: CliContext): void {
  const serveCommand = program
    .command("serve")
    .description("Start the ActionDock lightweight HTTP Runner server for remote execution")
    .option("-p, --port <port>", "Port to listen on (default: 5177, or 0 when --shared)")
    .option("-H, --host <host>", "Host address to bind to (default: 127.0.0.1)", "127.0.0.1")
    .option("-t, --token <token>", "Authentication token for securing the endpoint (or set ACTIONDOCK_TOKEN)")
    .option("--allow-insecure-no-auth", "Allow non-loopback host binding without authentication token (INSECURE)")
    .option(
      "--cors-origin <origin>",
      "Allowed CORS origin (can be specified multiple times)",
      collectRepeatableOption,
      []
    )
    .option("--max-body <size>", "Maximum allowed JSON request body size (e.g. 1mb, 500kb)", "1mb")
    .option("--expose-debug-info", "Expose project root path in health and info responses")
    .option("--no-mcp", "Disable unified MCP protocol endpoint at /mcp")
    .option(
      "--mcp-only",
      "Serve only /health, /ready, loopback /_control/*, and MCP endpoints (/mcp, /mcp/flat, /mcp/gateway); return 404 on /api/v2/*"
    )
    .option("--allow-query-token", "Allow passing authentication token via URL query parameter (?token=xxx)")
    .option("--management", "Enable config and state management API endpoints (disabled by default for security)")
    .option("--https", "Enable native HTTPS transport (auto-generates self-signed certificate if none provided)")
    .option("--tls-cert <path>", "Path to TLS certificate file (or set ACTIONDOCK_TLS_CERT)")
    .option("--tls-key <path>", "Path to TLS private key file (or set ACTIONDOCK_TLS_KEY)")
    .option("--tls-ca <path>", "Path to TLS CA certificate file (or set ACTIONDOCK_TLS_CA)")
    .option("--tls-passphrase <passphrase>", "Passphrase for TLS private key (or set ACTIONDOCK_TLS_PASSPHRASE)")
    .option(
      "-d, --dir <path>",
      "Project root or workspace directory to serve (repeatable or comma-separated)",
      parseListOption,
      []
    )
    .option(
      "-P, --package <package-id>",
      "Specific package ID(s) to serve (can be specified multiple times or comma-separated)",
      parseListOption,
      []
    )
    .option(
      "-A, --action <action-ref>",
      "Specific action ref(s) to serve (can be specified multiple times or comma-separated)",
      parseListOption,
      []
    )
    .option("--views-file <path>", "Path to JSON file configuring virtual projection views")
    .option("--views <json>", "JSON string configuring virtual projection views")
    .option("--managed <name>", "Use persistent role and token management for a named service")
    .option("--no-console", "Disable the built-in console and its management API")
    .option("--console-remote", "Allow administrator sign-in at the configured HTTPS origin")
    .option("--public-url <url>", "Client-facing ActionDock address used for connection setup")
    .option("--reload <mode>", "Hot reload mode: dev, version, or off (default: version when --shared, else off)")
    .option("--shared", "Run as local reusable shared aggregator server (127.0.0.1, ephemeral port, high-entropy token, reusable=true)")
    .option("--name <name>", "Server registry instance name (default: local-shared when --shared)")
    .option("--exposure <mode>", "MCP tool exposure mode: flat or gateway (default: flat)", "flat")
    .option("--auto-idle [ms]", "Gracefully exit after idle grace period when zero clients are connected (default 60000ms)")
    .option("--log-file <path>", "Write bounded rotating logs (5 MiB dual-file cap) to the specified path")
    .option("--data-dir <path>", "Custom database storage directory")
    .option("--shutdown-grace <duration>", "Time to let accepted tasks finish on shutdown (default: 5s)")
    .option("--max-execution-time <duration>", "Maximum execution time for a root call")
    .option("--max-concurrent-runs <count>", "Maximum concurrent root calls on this server")
    .option("--max-concurrent-runs-per-package <count>", "Maximum concurrent runs per package (default: 32)")
    .option("--access-log", "Log HTTP method, status, and duration without URLs or payloads")
    .action(async (rawOptions: any, cmd: any) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      const isShared = Boolean(options.shared);
      const managedName = options.managed === undefined ? undefined : assertValidServerName(String(options.managed));
      const serverName = options.name
        ? assertValidServerName(String(options.name).trim())
        : isShared
          ? LOCAL_SHARED_SERVER_NAME
          : managedName;
      if (managedName && serverName !== managedName) {
        throw new ArgumentError("--name must match the managed service name");
      }

      const host = resolveServerHost(options.host);
      if (isShared && !isLoopbackHost(host)) {
        throw new ArgumentError(
          `--shared mode requires a loopback host (127.0.0.1, localhost, or ::1); received '${host}'`
        );
      }

      if (isShared && options.allowQueryToken) {
        throw new ArgumentError("--allow-query-token is disallowed in --shared mode");
      }

      const handoff = context?.processArgs ? takeRestartHandoff() : undefined;
      const instanceId = handoff?.instanceId ?? randomUUID();
      const defaultPort = isShared ? 0 : 5177;
      const port = handoff?.port ?? (options.port !== undefined
        ? resolveServerPort(String(options.port), defaultPort)
        : defaultPort);

      const resolvedToken = resolveServerToken(options.token);
      const token = managedName || (isShared && !resolvedToken) ? randomBytes(32).toString("hex") : resolvedToken;

      const allowInsecureNoAuth = Boolean(options.allowInsecureNoAuth);
      const allowQueryToken = isShared ? false : Boolean(options.allowQueryToken);
      const enableManagement = Boolean(options.management);
      const corsOrigins = normalizeCorsOrigins(options.corsOrigin);
      const exposeDebugInfo = Boolean(options.exposeDebugInfo);
      const enableMcp = options.mcp !== false;
      const mcpOnly = Boolean(options.mcpOnly);
      if (mcpOnly && isShared) {
        throw new ArgumentError(
          "--mcp-only cannot be combined with --shared: local-shared serves both CLI REST delegation ('ad run mcp.*') and MCP bridges"
        );
      }
      if (mcpOnly && !enableMcp) {
        throw new ArgumentError("--mcp-only cannot be combined with --no-mcp");
      }
      const reloadMode = parseReloadMode(options.reload, isShared);
      const exposure = parseExposureMode(options.exposure);
      const autoIdle = parseAutoIdleGraceMs(options.autoIdle);
      const shutdownGraceMs = parseServeLimit("--shutdown-grace", options.shutdownGrace, true);
      const maxExecutionTimeMs = parseServeLimit("--max-execution-time", options.maxExecutionTime, true);
      const maxConcurrentRuns = parseServeLimit("--max-concurrent-runs", options.maxConcurrentRuns);
      const maxActiveRunsPerPackage = parseServeLimit("--max-concurrent-runs-per-package", options.maxConcurrentRunsPerPackage);

      const isDetachedAutoStart = process.env.ACTIONDOCK_SHARED_AUTO_STARTED === "1";
      const logFilePath =
        typeof options.logFile === "string" && options.logFile.trim()
          ? resolve(options.logFile.trim())
          : (isShared && isDetachedAutoStart) || handoff
            ? resolveServerLogPath(serverName || LOCAL_SHARED_SERVER_NAME, context?.customHome)
            : undefined;

      // 仅后台脱离终端或显式指定 --log-file 时启用 5 MiB 有界双文件轮转日志；
      // 前台 ad serve 严守 UNIX 惯例仅写 stdout / stderr，绝不生成日志文件。
      const rotatingLogWriter = logFilePath
        ? new RotatingFileLogWriter({ filePath: logFilePath })
        : undefined;

      const logInfo = (msg: string): void => {
        if (rotatingLogWriter) {
          void rotatingLogWriter.writeLine(`[${new Date().toISOString()}] [INFO] ${msg}`).catch(() => {});
        } else {
          writeStdout(msg, context);
        }
      };

      const logErr = (msg: string): void => {
        if (rotatingLogWriter) {
          void rotatingLogWriter.writeLine(`[${new Date().toISOString()}] [ERROR] ${msg}`).catch(() => {});
        } else {
          writeStderr(msg, context);
        }
      };

      const tls = await resolveServeTls(options, host);
      const consoleDeployment = resolveConsoleDeployment(options, Boolean(tls));
      if (managedName && !isLoopbackHost(host) && !tls) {
        throw new ArgumentError("Managed services require HTTPS when binding to a non-loopback address");
      }
      const maxBodyBytes = resolveMaxBodyBytes(options.maxBody);

      const { explicitDirs, projectRoot, projectConfig, projectName } =
        await resolveServeDirectoriesAndProject(options, isShared, context);
      assertManagedServeOptions(options, projectConfig?.server?.views);
      const viewsConfig = managedName ? undefined : resolveServeViews(options, projectConfig);
      const allowlists = resolveServeAllowlists(
        options,
        projectRoot,
        viewsConfig,
        isShared,
        context
      );

      const effectiveDataDir = options.dataDir || context?.dataDir;
      const sharedEventSink = new InMemoryEventSink();
      // 实例共享一个受管进程管理器：平台进程接口、租约表与停机清理都指向同一实例
      const processManager = createNodeProcessManager();
      const platform = createNodePlatform({
        customHome: context?.customHome,
        dataDir: effectiveDataDir,
        eventSink: sharedEventSink,
        processManager,
      });

      const { DefaultUpstreamMcpConnector, createActionDockMcpServer, createDualEraMcpHttpHandler } =
        await import("@actiondock/mcp");
      const { InMemoryServerEventBus } = await import("@modelcontextprotocol/server");

      const upstreamConnector = new DefaultUpstreamMcpConnector({
        customHome: context?.customHome,
        onStdioStderr: (upstreamName, chunk) => {
          const trimmed = chunk.trim();
          if (trimmed) {
            logErr(`[Upstream:${upstreamName}] ${trimmed}`);
          }
        },
      });

      // Worker 崩溃时按包的当前运行时身份撤销租约：受管进程由主线程持有，会话代码已随 Worker 消失
      const workerExecutor = reloadMode !== "off"
        ? new WorkerPackageExecutor({
            onWorkerCrash: (info) => {
              void reloader?.revokeLeasesForWorkerCrash(info).catch((err) => {
                logErr(`[Leases] Failed to revoke leases after worker crash for '${info.packageId}': ${err instanceof Error ? err.message : String(err)}`);
              });
            },
          })
        : undefined;
      const hasExplicitDirs = explicitDirs.length > 0;
      const shouldScanLinked =
        isShared || (!hasExplicitDirs && !projectRoot) || allowlists.hasSelection || Boolean(viewsConfig);

      let hostInstance: ActionDockHost | undefined;
      let reloader: PackagesReloader | undefined;
      let dualEra: ReturnType<typeof createDualEraMcpHttpHandler> | undefined;
      let managedProtocol: ReturnType<typeof createManagedProtocol> | undefined;
      let managedAccess: Awaited<ReturnType<typeof openManagedAccess>> | undefined;
      let managedResolver: ReturnType<typeof createManagedAccessResolver> | undefined;
      let consoleAuth: ConsoleAuth | undefined;
      let serverInstance: ActionDockServerInstance | undefined;
      let lastReloadAt: string | undefined;
      let versionCheckError: string | undefined;

      const notifyCatalogChange = (event: CatalogChangeFlags): void => {
        if (event.tools || event.resources || event.prompts) lastReloadAt = new Date().toISOString();
        const notify = (managedProtocol ?? dualEra)?.notify;
        if (event.tools) notify?.toolsChanged();
        if (event.resources) notify?.resourcesChanged();
        if (event.prompts) notify?.promptsChanged();
      };

      const retireManagedAccess = (change: ManagedAccessChange): void => {
        managedResolver?.forget(change);
        serverInstance?.revokeManagedAccess?.(change);
        void managedProtocol?.revoke(change).catch(() => logErr("Failed to clean up retired access leases"));
      };

      const closeAdapters = async (): Promise<void> => {
        managedResolver?.close();
        const results = await Promise.allSettled([
          reloader?.close(), dualEra?.close(), managedProtocol?.close(),
          consoleAuth?.close(), Promise.resolve().then(() => managedAccess?.close()),
        ]);
        const errors = results.flatMap((res) => res.status === "rejected" ? [res.reason] : []);
        if (errors.length) throw new AggregateError(errors, "Failed to close server adapters");
      };

      let registryWritten = false;
      let shutdownPromise: Promise<boolean> | undefined;

      const shutdown = async (reason: string, exitProcess = false): Promise<boolean> => {
        if (shutdownPromise) {
          return shutdownPromise;
        }
        shutdownPromise = (async () => {
          logInfo(`Stopping ActionDock server (${reason})...`);
          let hadError = false;

          try {
            if (serverInstance) {
              await serverInstance.stop({ graceMs: shutdownGraceMs });
            } else {
              try {
                await closeAdapters();
              } finally {
                await hostInstance?.close();
              }
            }
          } catch (err) {
            hadError = true;
            const messages = err instanceof AggregateError ? err.errors.map((error) => String(error)).join(", ") : String(err);
            logErr(`[ERROR] Failed to stop ActionDock server: ${messages}`);
          }

          if (registryWritten && serverName) {
            registryWritten = false;
            try {
              await removeServerRecord(serverName, {
                customHome: context?.customHome,
                expectedInstanceId: instanceId,
              });
            } catch (err) {
              hadError = true;
              logErr(`[ERROR] Failed to remove server registry record: ${String(err)}`);
            }
          }

          // 先封闸并撤销全部租约（停止其持有的受管进程），再关闭 Worker 与上游，最后关闭进程管理器
          try {
            await leaseRegistry.close();
          } catch (err: any) {
            hadError = true;
            logErr(`[ERROR] Failed to close session leases: ${err?.message || String(err)}`);
          }

          if (workerExecutor) {
            try {
              await workerExecutor.close();
            } catch (err: any) {
              hadError = true;
              logErr(`[ERROR] Failed to close worker executor: ${err?.message || String(err)}`);
            }
          }

          try {
            await upstreamConnector.close();
          } catch (err: any) {
            hadError = true;
            logErr(`[ERROR] Failed to close upstream connector: ${err?.message || String(err)}`);
          }

          try {
            await processManager.shutdown();
          } catch (err: any) {
            hadError = true;
            logErr(`[ERROR] Failed to shut down the process manager: ${err?.message || String(err)}`);
          }

          if (reason !== "restart") await rotatingLogWriter?.close().catch(() => {});

          if (exitProcess) {
            process.exit(hadError ? 1 : 0);
          }
          return !hadError;
        })();
        return shutdownPromise;
      };

      // 共享执行首次准备（依赖检查与按包预检）发生在根任务计数之前：
      // 纳入活跃计数，避免准备期间被空闲回收或自动升级打断。
      let sharedPreparations = 0;
      const sharedPreparationsActive = () => sharedPreparations > 0;

      const autoRestart = isShared && isDetachedAutoStart;
      const restarter = serverName && context?.processArgs ? createServerRestarter({
        name: serverName,
        customHome: context.customHome,
        auto: autoRestart,
        activeRuns: () => (hostInstance?.activeRunsCount ?? 0) + sharedPreparations,
        // 仍被租约持有的包：显式重启拒绝并列出计数，自动升级等待其归零
        leaseBlocks: () => leaseRegistry.summary().packages
          .filter((pkg) => pkg.active + pkg.closing > 0)
          .map((pkg) => ({
            packageId: hostInstance?.listRuntimes().find((rt) => rt.identity.instanceId === pkg.packageInstanceId)?.packageId ?? pkg.packageInstanceId,
            active: pkg.active,
            closing: pkg.closing,
          })),
        isStopping: () => Boolean(shutdownPromise),
        shutdown: () => shutdown("restart"),
        launchArgs: () => [...context.processArgs!],
        port: () => serverInstance!.port,
        launchEnv: {
          ...process.env,
          ...(context.customHome && { ACTIONDOCK_HOME: context.customHome }),
          ...(isShared && !resolvedToken && { ACTIONDOCK_TOKEN: token }),
        },
        async log(message) {
          logErr(message);
          if (!rotatingLogWriter) {
            const writer = RotatingFileLogWriter.forServer(serverName, { customHome: context.customHome });
            try {
              await writer.writeLine(message);
            } finally {
              await writer.close();
            }
          }
        },
        async complete(ok) {
          await rotatingLogWriter?.close().catch(() => {});
          process.exit(ok ? 0 : 1);
        },
      }) : undefined;

      const idleTracker = new ServerIdleTracker({
        enabled: autoIdle.enabled,
        graceMs: autoIdle.graceMs,
        onIdleTimeout: async () => { await shutdown("idle", true); },
      });
      // 租约表：有效与清理中的租约都阻止空闲退出，并驱动延期换代与延期升级的复核
      const leaseRegistry = new SessionLeaseRegistry({
        processManager,
        onChange: (summary) => {
          idleTracker.setActiveLeases(summary.active + summary.closing);
          reloader?.onLeasesSettled(summary);
          if (summary.active + summary.closing === 0) restarter?.onRunsSettled();
        },
      });
      // 视图策略在宿主装配前归一化。会话主体按已鉴权视图映射为本次启动随机生成的不透明标识：
      // 同视图的 HTTP 与 MCP 调用共用同一主体，不同视图隔离；标识不来自令牌（弱令牌不可离线猜测），
      // 不记录凭据，实例重启后自然更换；没有有效令牌的匿名视图没有可区分身份
      const policyOptions = {
        token, enableManagement, enableMcp, views: viewsConfig,
        packageAllowlist: allowlists.packageAllowlist, actionAllowlist: allowlists.actionAllowlist,
      };
      const effectiveViews = normalizeServerViews(policyOptions);
      if (consoleDeployment.remoteToken && [...effectiveViews.views.values()].some(
        ({ policy }) => policy.token?.trim() === consoleDeployment.remoteToken,
      )) {
        throw new ArgumentError("The console and service must use independent credentials");
      }
      const viewPrincipals = new Map<string, string>();
      for (const [viewName, view] of effectiveViews.views) {
        if (view.policy.token) viewPrincipals.set(viewName, randomUUID());
      }
      const resolvePrincipal = (origin: RunOrigin): string | undefined =>
        origin.authenticated ? viewPrincipals.get(origin.viewName) : undefined;

      const workerIdle = isShared && autoIdle.enabled ? {
        graceMs: autoIdle.graceMs,
        hasActiveRuns: () => Boolean(hostInstance?.activeRunsCount || sharedPreparationsActive() || shutdownPromise),
      } : undefined;
      const prepareLocalPackage: LocalPackagePreparer = async ({ identity }, { signal }) => {
        await reloader?.prepareIdleWorker(identity, signal);
      };

      const executionLimits = {
        maxExecutionTimeMs,
        maxConcurrentRuns,
        maxActiveRunsPerPackage,
        onActiveRunsChange: (active: number) => {
          idleTracker.setActiveRuns(active + sharedPreparations);
          if (active === 0 && !sharedPreparationsActive()) restarter?.onRunsSettled();
        },
      };

      try {
        if (reloadMode !== "off") {
          const reloaderDirs = hasExplicitDirs
            ? explicitDirs
            : !isShared && projectRoot
              ? [projectRoot]
              : [];

          // 先创建宿主承载全局存储、DataDirLock、EventSink 与外部上游；
          // 本地源码包统一交由 PackagesReloader 按代次 Worker 沙箱装载与热换代。
          const extraDirSet = new Set(reloaderDirs.map((d) => resolve(d)));
          const extraExplicitPackages = shouldScanLinked
            ? []
            : allowlists.explicitPackages.filter((p) => !extraDirSet.has(resolve(p.packageRoot)));

          hostInstance = await createActionDockHost({
            ...executionLimits,
            ...(workerIdle ? { prepareLocalPackage } : {}),
            // 常驻服务在当前调用结束后继续承载后续请求，按真实生命周期声明持久宿主能力
            persistentHost: true,
            sessionLeases: leaseRegistry,
            resolvePrincipal,
            autoLoadCurrentProject: false,
            scanLinkedPackages: false,
            packages: extraExplicitPackages.length > 0 ? extraExplicitPackages : undefined,
            customHome: context?.customHome,
            dataDir: effectiveDataDir,
            platform,
            eventSink: sharedEventSink,
            workerExecutor,
            upstreamConnector,
            loadUpstreams: true,
          });
        } else {
          hostInstance = await createActionDockHost({
            ...executionLimits,
            persistentHost: true,
            sessionLeases: leaseRegistry,
            resolvePrincipal,
            projectRoot: hasExplicitDirs ? undefined : projectRoot || undefined,
            projectDirs: hasExplicitDirs ? explicitDirs : undefined,
            autoLoadCurrentProject: !isShared && !hasExplicitDirs,
            scanLinkedPackages: shouldScanLinked,
            packages:
              allowlists.explicitPackages.length > 0 ? allowlists.explicitPackages : undefined,
            customHome: context?.customHome,
            dataDir: effectiveDataDir,
            platform,
            eventSink: sharedEventSink,
            upstreamConnector,
            loadUpstreams: true,
          });
        }

        const viewPolicies = new Map<string, EffectiveServerPolicy>();

        if (managedName) {
          managedProtocol = createManagedProtocol({ service: hostInstance, defaultExposure: exposure, leaseRegistry,
            onerror: (err) => logErr(`[MCP HTTP Error] ${err?.message || String(err)}`) });
          managedAccess = await openManagedAccess({ name: managedName, customHome: context?.customHome, dataDir: effectiveDataDir,
            onChange: retireManagedAccess,
          });
          managedResolver = createManagedAccessResolver(managedAccess, retireManagedAccess);
        } else if (enableMcp) {
          const eventBus = new InMemoryServerEventBus((err) => {
            logErr(`[MCP Bus Error] ${err?.message || String(err)}`);
          });

          dualEra = createDualEraMcpHttpHandler({
            bus: eventBus,
            defaultExposure: exposure,
            serverFactory: async ({ viewName, era, exposure: requestExposure }) => {
              const view = viewPolicies.get(viewName) ?? { viewName };
              return createActionDockMcpServer({
                service: hostInstance!,
                packageAllowlist: view.packageAllowlist,
                actionAllowlist: view.actionAllowlist,
                exposure: requestExposure,
                protocolEra: era,
                origin: createServerRunOrigin(view, "mcp"),
              });
            },
            onerror: (err) => {
              logErr(`[MCP HTTP Error] ${err?.message || String(err)}`);
            },
          });
        }

        if (reloadMode !== "off" && workerExecutor) {
          const reloaderDirs = hasExplicitDirs
            ? explicitDirs
            : !isShared && projectRoot
              ? [projectRoot]
              : [];

          reloader = new PackagesReloader({
            dirs: reloaderDirs,
            scanLinkedPackages: shouldScanLinked,
            customHome: context?.customHome,
            dataDir: effectiveDataDir,
            registry: hostInstance as any,
            workerExecutor,
            reloadMode,
            // 本机共享服务：完整声明包启动与查询不导入模块，首次授权执行才按包加载
            lazyLoad: isShared,
            workerIdle,
            // 有租约的活跃代次延期换代，换代替换与包移除撤销对应租约
            leases: leaseRegistry,
            watchUpstreams: true,
            onUpstreamsChanged: async () => {
              const res = await hostInstance!.reloadUpstreamsAsync();
              return {
                tools: res.tools,
                resources: res.resources,
                prompts: res.prompts,
                packageIds: res.packageIds,
              };
            },
            onCatalogChange: notifyCatalogChange,
            onError: (err, ctxInfo) => {
              const scope = ctxInfo?.packageId || ctxInfo?.path || "reloader";
              logErr(`[Reloader:${scope}] ${err.message}`);
            },
            createRuntime: ({ packageRoot, projectConfig: pkgCfg, generationId, actionResolver }) =>
              new DefaultPackageRuntime({
                packageRoot,
                projectConfig: pkgCfg,
                generationId,
                hostSessionId: (hostInstance as DefaultActionDockHost).hostSessionId,
                actionResolver,
                platform,
                customHome: context?.customHome,
                dataDir: effectiveDataDir,
                eventSink: sharedEventSink,
                recoverOrphans: true,
                maxActiveRuns: maxActiveRunsPerPackage,
              } as any),
          });

          await reloader.start();
        }

        const mcpHandlerFactory =
          enableMcp && managedProtocol ? managedProtocol.mcpHandlerFactory : enableMcp && dualEra
            ? (view: EffectiveServerPolicy) => {
                const viewName = view.viewName ?? "default";
                viewPolicies.set(viewName, view);
                return (req: Request, delegateCtx?: McpDelegateContext) => dualEra!.fetch(req, {
                  ...delegateCtx,
                  viewName: delegateCtx?.viewName ?? viewName,
                });
              }
            : undefined;

        const beforeDispatch = reloader && reloadMode === "version" ? async () => {
          try {
            const summary = await reloader!.checkForUpdates();
            if (!summary.skippedByThrottle) versionCheckError = undefined;
          } catch (err) {
            versionCheckError = err instanceof Error ? err.message : String(err);
            logErr(`[Reloader] Version check failed: ${versionCheckError}`);
          }
        } : undefined;

        // 共享执行校验入口：仅回环本机共享服务、默认数据目录且具备换代器时装配；
        // 自定义数据目录无法证明与调用方同源，不发布 sharedExecution 能力。
        const sharedExecutionEnabled = Boolean(isShared && reloader && !effectiveDataDir);
        let sharedExecution: SharedExecutionGate | undefined;
        if (sharedExecutionEnabled && reloader) {
          // 待换代期间的续用例外由宿主按真实主体与角色做前置校验，gate 不因 sessionId 自述放行
          const gate = reloader.createSharedExecutionGate(instanceId, {
            validateSessionBeforeLoad: (args) => (hostInstance as DefaultActionDockHost).validateSessionBeforeLoad(args),
            validateSessionContinuation: (args) => hostInstance!.validateSessionContinuation(args),
          });
          sharedExecution = {
            async accept<T>(request: SharedExecutionRequest, dispatch: (acceptance: SharedExecutionAcceptance) => Promise<T>): Promise<T> {
              sharedPreparations += 1;
              idleTracker.setActiveRuns((hostInstance?.activeRunsCount ?? 0) + sharedPreparations);
              try {
                return await gate.accept(request, dispatch);
              } finally {
                sharedPreparations -= 1;
                idleTracker.setActiveRuns((hostInstance?.activeRunsCount ?? 0) + sharedPreparations);
                if (sharedPreparations === 0 && (hostInstance?.activeRunsCount ?? 0) === 0) {
                  restarter?.onRunsSettled();
                }
              }
            },
          };
        }

        const defaultPolicy = effectiveViews.defaultView.policy;
        const countCatalog = async () => {
          const [packages, actions] = await Promise.all([
            hostInstance!.discovery.listPackages(), hostInstance!.discovery.listActions(),
          ]);
          return { packages: packages.length, actions };
        };
        const bootCatalog = await countCatalog();
        const catalog = {
          packages: bootCatalog.packages,
          actions: bootCatalog.actions.length,
          allowed: Array.from(effectiveViews.views, ([name, view]): [string, number] =>
            [name, filterActionsByPolicy(bootCatalog.actions, view.policy).length]),
        };

        if (consoleDeployment.enabled) {
          consoleAuth = createConsoleAuth(instanceId, context?.customHome, consoleDeployment.remoteToken);
        }
        const webHandler = consoleAuth ? createConsoleWeb({
          auth: consoleAuth, instanceId, store: managedAccess, service: hostInstance, views: effectiveViews.views,
          name: serverName, mode: managedName ? "managed" : isShared ? "shared" : "declarative", version: CLI_VERSION,
          publicUrl: consoleDeployment.publicUrl, localEndpoint: isLoopbackHost(host), remote: consoleDeployment.remote,
          rest: !mcpOnly, mcp: enableMcp, maxBodyBytes, draining: () => Boolean(shutdownPromise), reportError: logErr,
          runtime: () => {
            const { activeRuns, activeRequests, activeStreams } = idleTracker.getSnapshot();
            return { activeRuns, activeRequests, activeStreams,
              mcpSessions: managedProtocol?.sessionCount ?? dualEra?.sessionPool.size ?? 0 };
          },
        }) : undefined;

        const serverOptions: ServerOptions = {
          ...policyOptions,
          port,
          host,
          allowInsecureNoAuth,
          allowQueryToken,
          corsOrigins,
          maxBodyBytes,
          exposeDebugInfo,
          mcpOnly,
          mcpHandlerFactory,
          webHandler,
          managedAccess: managedResolver?.access,
          tls,
          projectRoot: projectRoot || undefined,
          customHome: context?.customHome,
          service: hostInstance,
          instanceId,
          serverVersion: CLI_VERSION,
          onRestart: restarter?.prepare,
          autoRestart,
          idleTracker,
          beforeDispatch,
          sharedExecution,
          // 租约表与持久宿主已装配：发布会话租约能力，REST 受理顶层 sessionId
          sessionLeases: true,
          onClose: closeAdapters,
          onRequestComplete: options.accessLog ? (entry) => logInfo(JSON.stringify({
            ...entry, durationMs: Math.round(entry.durationMs),
          })) : undefined,
          onStatus: async () => {
            const { packages, actions } = await countCatalog();
            const { activeRuns, activeRequests, activeStreams, idleSince } = idleTracker.getSnapshot();
            const diagnostics = reloader?.getDiagnostics() ?? [];
            return {
              name: serverName, packages, actions: actions.length, activeRuns, activeRequests, activeStreams,
              mcpSessions: managedProtocol?.sessionCount ?? dualEra?.sessionPool.size ?? 0, reloadMode, lastReloadAt,
              pendingPackages: reloader?.listPendingPackageIds() ?? [],
              ...(workerIdle && reloader ? { idleReleasedPackages: reloader.listIdleReleasedPackageIds() } : {}),
              // 因租约延期换代的包与待生效版本；不含租约标识与凭据
              pendingUpdates: reloader?.listPendingUpdates() ?? [],
              // 租约按包实例与代次聚合的计数与最近清理失败；不含租约标识与凭据
              leases: (() => {
                const summary = leaseRegistry.summary();
                return {
                  active: summary.active,
                  closing: summary.closing,
                  packages: summary.packages
                    .filter((pkg) => pkg.active + pkg.closing > 0 || pkg.suspension)
                    .map((pkg) => ({
                      packageId: hostInstance?.listRuntimes().find((rt) => rt.identity.instanceId === pkg.packageInstanceId)?.packageId ?? pkg.packageInstanceId,
                      generationId: pkg.generationId,
                      active: pkg.active,
                      closing: pkg.closing,
                      ...(pkg.suspension ? { suspension: pkg.suspension.reason } : {}),
                    })),
                  ...(summary.lastCleanupFailure ? { lastCleanupFailure: summary.lastCleanupFailure.message } : {}),
                };
              })(),
              sharedExecution: sharedExecution ? SHARED_EXECUTION_CAPABILITY : undefined,
              reloadFailures: [
                ...diagnostics.map(({ packageId, message }) => ({ packageId, message })),
                ...(versionCheckError ? [{ message: versionCheckError }] : []),
              ],
              ...(autoIdle.enabled ? { idleGraceMs: autoIdle.graceMs, idleSince } : {}),
            };
          },
          onReload: async (payload) => {
            const source = typeof payload?.source === "string" ? payload.source : undefined;
            const packageId = typeof payload?.packageId === "string" ? payload.packageId : undefined;
            if (source === "upstream") {
              const upstreamResult = await hostInstance!.reloadUpstreamsAsync();
              notifyCatalogChange(upstreamResult);
              lastReloadAt = new Date().toISOString();
              logInfo(
                `Reloaded upstreams: +${upstreamResult.added.length} ~${upstreamResult.reloaded.length} -${upstreamResult.removed.length}`
              );
              return { upstreams: upstreamResult };
            }

            if (!reloader) {
              throw new ActionDockError(CAPABILITY_UNAVAILABLE, "Package reload is unavailable with --reload off. Restart this server to update local packages.");
            }
            const pkgSummary = await reloader.reload(packageId);
            const upstreamResult = await hostInstance!.reloadUpstreamsAsync();
            notifyCatalogChange(upstreamResult);
            lastReloadAt = new Date().toISOString();
            logInfo(
              `Reload finished (packages: +${pkgSummary.added.length} ~${pkgSummary.reloaded.length} -${pkgSummary.removed.length}; ${pkgSummary.failed.length} failed, upstreams: +${upstreamResult.added.length} ~${upstreamResult.reloaded.length} -${upstreamResult.removed.length})`
            );
            return {
              packages: pkgSummary,
              upstreams: upstreamResult,
            };
          },
          onStop: async () => {
            logInfo(`Received /_control/stop request; initiating graceful shutdown.`);
            await shutdown("control-stop", true);
          },
        };
        serverInstance = await startActionDockServer(serverOptions);
        const localConsoleUrl = new URL(serverInstance.url);
        if (localConsoleUrl.hostname === "[::]") localConsoleUrl.hostname = "[::1]";
        const consoleAddress = isLoopbackHost(localConsoleUrl.hostname) ? localConsoleUrl.origin : undefined;
        if (consoleAuth && consoleAddress) await consoleAuth.publish(consoleAddress);

        if (serverName) {
          const record = createServerRegistryRecord({
            name: serverName,
            instanceId,
            pid: process.pid,
            url: serverInstance.url,
            token: defaultPolicy.token ?? "",
            reusable: isShared,
          });
          await writeServerRecord(record, { customHome: context?.customHome });
          registryWritten = true;
        }

        idleTracker.arm();

        if (rotatingLogWriter) {
          logInfo(
            `Started ActionDock server '${serverName || "default"}' (${instanceId}) at ${serverInstance.url} [shared=${isShared}, mcpOnly=${mcpOnly}, reload=${reloadMode}, exposure=${exposure}]`
          );
        } else {
          printServeReadyBanner({
            server: serverInstance,
            host,
            tls,
            token: defaultPolicy.token,
            allowQueryToken,
            enableManagement: defaultPolicy.enableManagement === true,
            enableMcp,
            mcpOnly,
            corsOrigins,
            exposeDebugInfo,
            projectRoot,
            projectName,
            resolvedPackageIds: allowlists.resolvedPackageIds,
            actionAllowlist: allowlists.actionAllowlist,
            pendingPackageCount: reloader?.listPendingPackageIds().length ?? 0,
            viewsConfig,
            catalog,
            defaultMcpEnabled: enableMcp && effectiveViews.defaultView.enableMcp,
            maxBodyOption: options.maxBody,
            reloadMode,
            exposure,
            isShared,
            managedName,
            serverName,
            context,
          });
        }

        if (consoleAuth && !rotatingLogWriter) {
          if (consoleAddress) {
            writeStdout(`Console: ${consoleAddress}/console/ (sign in with 'ad console --server ${consoleAddress}')`, context);
          }
          if (consoleDeployment.remote) {
            writeStdout(`Remote console: ${consoleDeployment.publicUrl!.origin}/console/`, context);
          }
        }

        process.once("SIGINT", () => {
          void shutdown("SIGINT", true);
        });
        process.once("SIGTERM", () => {
          void shutdown("SIGTERM", true);
        });
      } catch (err: any) {
        await shutdown("startup-error", false).catch(() => {});
        throw new ExecutionError(`Failed to start ActionDock server: ${err.message}`, err);
      }
    });

  registerServeManagementCommands(serveCommand, context);
}
