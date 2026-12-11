import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { ActionDockError } from "@actiondock/core";
import {
  discoverReusableServer,
  LOCAL_SHARED_SERVER_NAME,
  resolveDirectoryPackagesAsync,
  resolveServerLogPath,
  type ServerRegistryRecord,
} from "@actiondock/core/server";
import { UPSTREAM_UNAVAILABLE } from "@actiondock/core/upstream";
import type { McpConnectBridgeOptions } from "@actiondock/mcp";
import { Command } from "commander";
import { ArgumentError, ExecutionError, wrapAsExecutionError } from "../errors";
import type { CliContext } from "../types";
import {
  applyTargetOptions,
  getEffectiveOptions,
  parseListOption,
  resolveTargetFromOptions,
  resolveTimeoutMs,
} from "../utils";

type McpExposureMode = "flat" | "gateway";

const SHARED_STARTUP_TIMEOUT_MS = 30_000;
const SHARED_STARTUP_POLL_MS = 100;

function parseOptionalExposureMode(raw: unknown): McpExposureMode | undefined {
  if (raw === undefined || raw === null || raw === "") {
    return undefined;
  }
  const value = String(raw).trim().toLowerCase();
  if (value === "flat" || value === "gateway") {
    return value;
  }
  throw new ArgumentError(
    `Invalid --exposure mode '${String(raw)}': expected 'flat' or 'gateway'`
  );
}

/**
 * 解析当前 ActionDock CLI 入口脚本物理绝对路径（禁止经 PATH 查找或 shell 字符串拼接）。
 */
function resolveCliEntrypoint(): string {
  const binEntry = resolve(import.meta.dirname, "../../bin/ad.js");
  if (existsSync(binEntry)) {
    return binEntry;
  }
  const distEntry = resolve(import.meta.dirname, "../index.js");
  if (existsSync(distEntry)) {
    return distEntry;
  }
  const srcEntry = resolve(import.meta.dirname, "../index.ts");
  if (existsSync(srcEntry)) {
    return srcEntry;
  }
  if (process.argv[1]) {
    return resolve(process.argv[1]);
  }
  throw new ExecutionError("Unable to resolve ActionDock CLI entrypoint for background shared server");
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    // 启动轮询期间必须保持事件循环存活，禁止 unref 导致顶层 await 提前退出（exit code 13）
    setTimeout(resolvePromise, ms);
  });
}

/**
 * 构造默认本地共享桥接使用的后台 `ad serve --shared --auto-idle` 启动器。
 * 严格使用当前 `process.execPath` 与本地 CLI 入口脚本数组参数启动，绝不经过 shell 或 PATH。
 * `local-shared` 同时暴露 `/mcp`、`/mcp/flat` 与 `/mcp/gateway`，多 IDE 按需选择暴露模式互不覆盖。
 */
function createBackgroundSharedServerLauncher(args: {
  serverName: string;
  customHome?: string;
  dataDir?: string;
}): () => Promise<ServerRegistryRecord> {
  const { serverName, customHome, dataDir } = args;

  return async () => {
    const cliEntry = resolveCliEntrypoint();
    const logPath = resolveServerLogPath(serverName, customHome);

    const serveArgs: string[] = [
      cliEntry,
      "serve",
      "--shared",
      "--auto-idle",
      "--log-file",
      logPath,
    ];
    if (serverName !== LOCAL_SHARED_SERVER_NAME) {
      serveArgs.push("--name", serverName);
    }
    if (dataDir) {
      serveArgs.push("--data-dir", dataDir);
    }

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ACTIONDOCK_SHARED_AUTO_STARTED: "1",
    };
    if (customHome) {
      env.ACTIONDOCK_HOME = customHome;
    }

    let spawnError: Error | undefined;
    let exitedCode: number | null | undefined;

    const child = spawn(process.execPath, serveArgs, {
      detached: true,
      stdio: "ignore",
      env,
    });
    child.on("error", (err) => {
      spawnError = err;
    });
    child.on("exit", (code) => {
      exitedCode = code;
    });
    child.unref();

    const deadline = Date.now() + SHARED_STARTUP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (spawnError) {
        throw new ActionDockError(
          UPSTREAM_UNAVAILABLE,
          `Failed to spawn shared server '${serverName}': ${spawnError.message}`
        );
      }
      const discovered = await discoverReusableServer(serverName, { customHome });
      if (discovered.alive) {
        return discovered.record;
      }
      if (exitedCode !== undefined && exitedCode !== null && exitedCode !== 0) {
        throw new ActionDockError(
          UPSTREAM_UNAVAILABLE,
          `Shared server '${serverName}' exited prematurely with code ${exitedCode}`
        );
      }
      await waitMs(SHARED_STARTUP_POLL_MS);
    }

    throw new ActionDockError(
      UPSTREAM_UNAVAILABLE,
      `Timed out waiting for shared server '${serverName}' to become healthy`
    );
  };
}

/**
 * 运行瘦 STDIO -> HTTP/HTTPS MCP 桥接器直至客户端关闭或收到中止信号。
 */
async function runMcpConnectBridge(
  bridgeOptions: McpConnectBridgeOptions,
  context?: CliContext
): Promise<void> {
  const { startMcpConnectBridge } = await import("@actiondock/mcp");
  let resolveClosed: (() => void) | undefined;
  const closedPromise = new Promise<void>((resolvePromise) => {
    resolveClosed = resolvePromise;
  });

  const handle = await startMcpConnectBridge({
    ...bridgeOptions,
    onEvent: (event) => {
      bridgeOptions.onEvent?.(event);
      if (event.type === "closed") {
        resolveClosed?.();
      }
    },
  });

  const abortSignal = context?.control?.signal;
  const onAbort = () => {
    void handle.close().finally(() => resolveClosed?.());
  };
  if (abortSignal) {
    if (abortSignal.aborted) {
      onAbort();
    } else {
      abortSignal.addEventListener("abort", onAbort, { once: true });
    }
  }

  try {
    await closedPromise;
  } finally {
    abortSignal?.removeEventListener("abort", onAbort);
  }
}

interface StandaloneMcpOptions {
  /** 显式指定的工程根目录列表（经 resolveDirectoryPackagesAsync 展开，支持单包与工作区） */
  projectRoots: string[] | undefined;
  /** 显式指定的链接包标识列表（-P/--package；缺省 undefined） */
  packageIds: string[] | undefined;
  /** 是否服务全局注册表中的全部链接包 */
  all: boolean;
  /** 执行超时毫秒数 */
  timeoutMs: number | undefined;
}

/**
 * 解析本地隔离 STDIO 模式的目录展开、包列表与执行超时。
 */
async function resolveStandaloneMcpOptions(options: any): Promise<StandaloneMcpOptions> {
  let projectRoots: string[] | undefined;
  if (options.dir && options.dir.length > 0) {
    const resolvedDirs = await resolveDirectoryPackagesAsync(options.dir, {
      onConflict: "throw",
    });
    if (resolvedDirs.packages.length === 0 && resolvedDirs.diagnostics.length > 0) {
      const first = resolvedDirs.diagnostics[0];
      throw new ExecutionError(
        `Failed to load package in '${first.path}': ${first.message}`,
        first,
        first.code
      );
    }
    projectRoots = resolvedDirs.packages.map((p) => p.packageRoot);
  }

  return {
    projectRoots,
    packageIds:
      options.package && options.package.length > 0 ? options.package : undefined,
    all: Boolean(options.all),
    timeoutMs: resolveTimeoutMs(options.timeout),
  };
}

/**
 * 注册统一的 `ad mcp` 命令（严格三路分发，零猜测）：
 * - 远端桥接模式（`-p/--profile` 或 `-s/--server`）：静态直连远端 HTTP/HTTPS MCP 端点（含 `/views/<view>`）
 * - 本地独立 STDIO 模式（`-d/--dir`、`-P/--package`、`--all` 或 `--standalone`）：启动独立隔离进程，不触碰 `local-shared`
 * - 默认本地共享桥接模式（上述参数均未传入）：无视 `process.cwd()`，始终桥接并按需拉起 `local-shared`
 */
export function registerMcpCommands(program: Command, context?: CliContext): void {
  applyTargetOptions(
    program
      .command("mcp")
      .description(
        "Model Context Protocol (MCP) STDIO server/bridge (defaults to local-shared; use -p/-s for remote, -d/-P/--all/--standalone for isolated STDIO)"
      )
      .allowExcessArguments(false)
  )
    .option(
      "-P, --package <package-id>",
      "Specific linked package ID(s) to serve in isolated STDIO mode (can be specified multiple times or comma-separated)",
      parseListOption,
      []
    )
    .option(
      "-d, --dir <path>",
      "Project root or workspace directory to serve in isolated STDIO mode (can be specified multiple times or comma-separated)",
      parseListOption,
      []
    )
    .option("--all", "Serve all linked packages from global registry in isolated STDIO mode")
    .option(
      "--standalone",
      "Run as an isolated STDIO process owned by this client lifecycle (bypassing local-shared)"
    )
    .option(
      "--exposure <mode>",
      "MCP tool exposure mode: flat or gateway (default: server default on bridge, flat on standalone)"
    )
    .option("--timeout <duration>", "Execution timeout for standalone STDIO mode (e.g. 30s, 5m, 500ms)")
    .option("--data-dir <path>", "Custom database storage directory")
    .action(async (rawOptions: any, cmd: any) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      const exposure = parseOptionalExposureMode(options.exposure);

      const explicitDirs: string[] = Array.isArray(options.dir) ? options.dir : [];
      const explicitPackages: string[] = Array.isArray(options.package) ? options.package : [];
      const hasAll = Boolean(options.all);
      const hasStandalone = Boolean(options.standalone);
      const hasLocalStandaloneFlag =
        explicitDirs.length > 0 || explicitPackages.length > 0 || hasAll || hasStandalone;

      const hasExplicitProfile =
        typeof options.profile === "string" && options.profile.trim().length > 0;
      const hasExplicitServer =
        typeof options.server === "string" && options.server.trim().length > 0;
      const hasExplicitToken =
        typeof options.token === "string" && options.token.trim().length > 0;
      const hasExplicitInsecure = Boolean(options.insecure);
      const hasExplicitAllowInsecureHttp = Boolean(options.allowInsecureHttp);
      const hasRemoteTargetFlag = hasExplicitProfile || hasExplicitServer;
      const hasRemoteTransportFlag =
        hasExplicitToken || hasExplicitInsecure || hasExplicitAllowInsecureHttp;
      const hasAnyRemoteFlag = hasRemoteTargetFlag || hasRemoteTransportFlag;

      const hasExplicitDataDir =
        typeof options.dataDir === "string" && options.dataDir.trim().length > 0;
      const hasExplicitTimeout =
        typeof options.timeout === "string" && options.timeout.trim().length > 0;

      // 严格互斥：本地独立 STDIO 参数不得与任何远端目标或远端传输参数混用
      if (hasLocalStandaloneFlag && hasAnyRemoteFlag) {
        throw new ArgumentError(
          "Conflicting options: local standalone MCP options (-d/--dir, -P/--package, --all, --standalone) cannot be combined with remote target options (-p/--profile, -s/--server, -t/--token, -k/--insecure, --allow-insecure-http)"
        );
      }

      // 分支一：远端桥接模式（显式传入 -p/--profile 或 -s/--server）
      if (hasRemoteTargetFlag) {
        if (hasExplicitDataDir) {
          throw new ArgumentError(
            "Conflicting options: remote MCP bridge options (-p/--profile, -s/--server) cannot be combined with --data-dir"
          );
        }
        if (hasExplicitTimeout) {
          throw new ArgumentError(
            "Conflicting options: --timeout is only supported in local standalone STDIO mode (-d/--dir, -P/--package, --all, or --standalone)"
          );
        }

        const resolved = resolveTargetFromOptions(options, context);
        if (resolved.type === "remote") {
          if (!resolved.serverUrl) {
            throw new ArgumentError("Resolved remote target is missing serverUrl");
          }
          try {
            await runMcpConnectBridge(
              {
                serverUrl: resolved.serverUrl,
                token: resolved.token,
                insecure: resolved.insecure,
                allowInsecureHttp: resolved.allowInsecureHttp ?? hasExplicitAllowInsecureHttp,
                exposure,
              },
              context
            );
          } catch (err: unknown) {
            throw wrapAsExecutionError(
              err,
              `Failed to start remote MCP connect bridge for '${resolved.serverUrl}': `
            );
          }
          return;
        }

        // -p local 显式指向本机：拒绝搭配远端传输参数，走默认本地共享桥接
        if (hasRemoteTransportFlag) {
          throw new ArgumentError(
            "Conflicting options: remote transport options (-t/--token, -k/--insecure, --allow-insecure-http) cannot be combined with local profile"
          );
        }
      }

      // 分支二：本地独立 STDIO 模式（-d/--dir, -P/--package, --all, --standalone）
      if (hasLocalStandaloneFlag) {
        const { projectRoots, packageIds, all, timeoutMs } =
          await resolveStandaloneMcpOptions(options);

        try {
          const { startMcpStdio } = await import("@actiondock/mcp");
          await startMcpStdio({
            projectRoots,
            packageIds,
            all,
            timeoutMs,
            exposure: exposure ?? "flat",
            // 命令入口显式授权选定包；未指定包时开放该次选定运行环境的全部能力。
            packageAllowlist: packageIds?.length ? packageIds : ["*"],
            customHome: context?.customHome,
            dataDir: options.dataDir || context?.dataDir,
          });
        } catch (err: unknown) {
          throw wrapAsExecutionError(err, "Failed to start MCP STDIO server: ");
        }
        return;
      }

      // 分支三：默认本地共享桥接模式（无 -p/-s/-d/-P/--all/--standalone，无视 process.cwd() 始终连接 local-shared）
      if (hasRemoteTransportFlag) {
        throw new ArgumentError(
          "Remote transport options (-t/--token, -k/--insecure, --allow-insecure-http) require -p/--profile or -s/--server"
        );
      }
      if (hasExplicitTimeout) {
        throw new ArgumentError(
          "Conflicting options: --timeout is only supported in local standalone STDIO mode (-d/--dir, -P/--package, --all, or --standalone)"
        );
      }

      const effectiveDataDir = options.dataDir || context?.dataDir;
      try {
        await runMcpConnectBridge(
          {
            serverName: LOCAL_SHARED_SERVER_NAME,
            customHome: context?.customHome,
            exposure,
            startServer: createBackgroundSharedServerLauncher({
              serverName: LOCAL_SHARED_SERVER_NAME,
              customHome: context?.customHome,
              dataDir: effectiveDataDir,
            }),
          },
          context
        );
      } catch (err: unknown) {
        throw wrapAsExecutionError(
          err,
          `Failed to start MCP connect bridge for '${LOCAL_SHARED_SERVER_NAME}': `
        );
      }
    });
}
