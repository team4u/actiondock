import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  ActionDockError,
  createNodePlatform,
  findProjectRoot,
  loadProjectConfig,
} from "@actiondock/core";
import {
  assertValidServerName,
  discoverReusableServer,
  formatHostForUrl,
  LOCAL_SHARED_SERVER_NAME,
  resolveDirectoryPackagesAsync,
  resolveServerLogPath,
  type ServerRegistryRecord,
} from "@actiondock/core/server";
import { UPSTREAM_UNAVAILABLE } from "@actiondock/core/upstream";
import { Command } from "commander";
import { ArgumentError, ExecutionError } from "../errors";
import { writeStdout } from "../renderer";
import type { CliContext } from "../types";
import {
  getEffectiveOptions,
  normalizeCorsOrigins,
  parseListOption,
  printServerBanner,
  registerStopSignalHandler,
  resolveMaxBodyBytes,
  resolveServerHost,
  resolveServerPort,
  resolveServerToken,
  resolveTimeoutMs,
} from "../utils";

type McpExposureMode = "flat" | "gateway";

const SHARED_STARTUP_TIMEOUT_MS = 30_000;
const SHARED_STARTUP_POLL_MS = 100;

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
 * 构造 `ad mcp --connect <name>` 使用的后台 `ad serve --shared --auto-idle` 启动器。
 * 严格使用当前 `process.execPath` 与本地 CLI 入口脚本数组参数启动，绝不经过 shell 或 PATH。
 */
function createBackgroundSharedServerLauncher(args: {
  serverName: string;
  exposure: McpExposureMode;
  customHome?: string;
  dataDir?: string;
}): () => Promise<ServerRegistryRecord> {
  const { serverName, exposure, customHome, dataDir } = args;

  return async () => {
    const cliEntry = resolveCliEntrypoint();
    const logPath = resolveServerLogPath(serverName, customHome);

    const serveArgs: string[] = [
      cliEntry,
      "serve",
      "--shared",
      "--auto-idle",
      "--exposure",
      exposure,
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
 * mcp 命令双分支（STDIO 与 HTTP serve）共享的目标选项解析视图。
 */
interface McpServeOptions {
  /** 显式指定的工程根目录列表（经 resolveDirectoryPackagesAsync 展开，支持单包与工作区） */
  projectRoots: string[] | undefined;
  /** 显式指定的链接包标识列表（--package；缺省 undefined） */
  packageIds: string[] | undefined;
  /** 是否服务全局注册表中的全部链接包 */
  all: boolean;
  /** 执行超时毫秒数 */
  timeoutMs: number | undefined;
  /** MCP 工具暴露模式（flat 或 gateway） */
  exposure: McpExposureMode;
}

/**
 * 解析 mcp 命令双分支共享的目标选项（目录展开、包、超时与暴露模式）。
 */
async function resolveMcpServeOptions(options: any): Promise<McpServeOptions> {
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
    exposure: parseExposureMode(options.exposure),
  };
}

/**
 * 注册 mcp 命令（STDIO、瘦共享桥接 `--connect` 与 HTTP 传输服务模式）。
 */
export function registerMcpCommands(program: Command, context?: CliContext): void {
  const mcpCommand = program
    .command("mcp")
    .description("Model Context Protocol (MCP) server for ActionDock Actions (STDIO default)")
    .option(
      "--connect <name>",
      "Connect as a thin STDIO bridge to a reusable local shared server (e.g. local-shared)"
    )
    .option(
      "--exposure <mode>",
      "MCP tool exposure mode: flat or gateway (default: flat)",
      "flat"
    )
    .option(
      "-d, --dir <path>",
      "Project root or workspace directory (can be specified multiple times or comma-separated)",
      parseListOption,
      []
    )
    .option(
      "--package <package-id>",
      "Specific linked package ID(s) to serve (can be specified multiple times or comma-separated)",
      parseListOption,
      []
    )
    .option("--all", "Serve all linked packages from global registry")
    .option("--timeout <duration>", "Execution timeout (e.g. 30s, 5m, 500ms)")
    .option("--data-dir <path>", "Custom database storage directory")
    .action(async (rawOptions: any, cmd: any) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      const exposure = parseExposureMode(options.exposure);

      if (options.connect) {
        const serverName = assertValidServerName(String(options.connect).trim());
        const effectiveDataDir = options.dataDir || context?.dataDir;

        try {
          const { startMcpConnectBridge } = await import("@actiondock/mcp");
          let resolveClosed: (() => void) | undefined;
          const closedPromise = new Promise<void>((resolvePromise) => {
            resolveClosed = resolvePromise;
          });

          const handle = await startMcpConnectBridge({
            serverName,
            customHome: context?.customHome,
            exposure,
            startServer: createBackgroundSharedServerLauncher({
              serverName,
              exposure,
              customHome: context?.customHome,
              dataDir: effectiveDataDir,
            }),
            onEvent: (event) => {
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
        } catch (err: any) {
          throw new ExecutionError(
            `Failed to start MCP connect bridge for '${serverName}': ${err.message}`,
            err
          );
        }
        return;
      }

      const { projectRoots, packageIds, all, timeoutMs } =
        await resolveMcpServeOptions(options);

      try {
        const { startMcpStdio } = await import("@actiondock/mcp");
        await startMcpStdio({
          projectRoots,
          packageIds,
          all,
          timeoutMs,
          exposure,
          // 命令入口显式授权选定包；未指定包时开放该次选定运行环境的全部能力。
          packageAllowlist: packageIds?.length ? packageIds : ["*"],
          customHome: context?.customHome,
          dataDir: options.dataDir || context?.dataDir,
        });
      } catch (err: any) {
        throw new ExecutionError(`Failed to start MCP STDIO server: ${err.message}`, err);
      }
    });

  mcpCommand
    .command("serve")
    .description("Start the ActionDock MCP server over HTTP transport")
    .option("-p, --port <port>", "Port to listen on (default: 5178)", "5178")
    .option("-H, --host <host>", "Host address to bind to (default: 127.0.0.1)", "127.0.0.1")
    .option("-t, --token <token>", "Authentication token for securing the endpoint (or set ACTIONDOCK_TOKEN)")
    .option("--token-env <env>", "Environment variable name containing the authentication token")
    .option("--allow-insecure-no-auth", "Allow non-loopback host binding without authentication token (INSECURE)")
    .option("--allow-insecure-http", "Allow insecure HTTP connections with auth token (INSECURE)")
    .option("--allow-query-token", "Allow passing authentication token via URL query parameter (INSECURE)")
    .option(
      "--cors-origin <origin>",
      "Allowed CORS origin (can be specified multiple times)",
      (val: string, prev: string[] = []) => [...prev, val],
      []
    )
    .option("--max-body <size>", "Maximum allowed JSON request body size (e.g. 1mb, 500kb)", "1mb")
    .option(
      "--exposure <mode>",
      "MCP tool exposure mode: flat or gateway (default: flat)",
      "flat"
    )
    .option(
      "-d, --dir <path>",
      "Project root or workspace directory (can be specified multiple times or comma-separated)",
      parseListOption,
      []
    )
    .option(
      "--package <package-id>",
      "Specific linked package ID(s) to serve (can be specified multiple times or comma-separated)",
      parseListOption,
      []
    )
    .option("--all", "Serve all linked packages from global registry")
    .option("--timeout <duration>", "Execution timeout (e.g. 30s, 5m, 500ms)")
    .option("--data-dir <path>", "Custom database storage directory")
    .action(async (rawOptions: any, cmd: any) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      const port = resolveServerPort(options.port, 5178, true);
      const host = resolveServerHost(options.host);
      const token = resolveServerToken(options.token, options.tokenEnv);

      const allowInsecureNoAuth = Boolean(options.allowInsecureNoAuth);
      const allowInsecureHttp = Boolean(options.allowInsecureHttp);
      const allowQueryToken = Boolean(options.allowQueryToken);
      const corsOrigins = normalizeCorsOrigins(options.corsOrigin);
      const maxBodyBytes = resolveMaxBodyBytes(options.maxBody);

      const { projectRoots, packageIds, all, timeoutMs, exposure } =
        await resolveMcpServeOptions(options);

      let targetDescription = "ActionDock MCP Server";
      if (all) {
        targetDescription = "All Linked Packages (Global Registry Mode)";
      } else if (packageIds && packageIds.length > 1) {
        targetDescription = `Packages: ${packageIds.join(", ")}`;
      } else if (projectRoots && projectRoots.length > 1) {
        targetDescription = `Directories: ${projectRoots.join(", ")}`;
      } else if (projectRoots && projectRoots.length === 1) {
        try {
          const config = loadProjectConfig(projectRoots[0]);
          targetDescription = `${config.name} (${config.id})`;
        } catch {
          targetDescription = projectRoots[0];
        }
      } else if (packageIds && packageIds.length === 1) {
        targetDescription = `Package: ${packageIds[0]}`;
      } else {
        const currentRoot = findProjectRoot(process.cwd());
        if (currentRoot) {
          try {
            const config = loadProjectConfig(currentRoot);
            targetDescription = `${config.name} (${config.id})`;
          } catch {
            targetDescription = currentRoot;
          }
        }
      }

      try {
        const platform = createNodePlatform({
          customHome: context?.customHome,
          dataDir: options.dataDir || context?.dataDir,
        });
        const { startMcpHttpServer } = await import("@actiondock/mcp");
        const server = await startMcpHttpServer({
          port,
          host,
          token,
          allowInsecureNoAuth,
          allowInsecureHttp,
          allowQueryToken,
          corsOrigins,
          maxBodyBytes,
          projectRoots,
          packageIds,
          all,
          timeoutMs,
          exposure,
          // 显式包选择仍限定授权，不因附带装载依赖而开放其他包。
          packageAllowlist: packageIds?.length ? packageIds : ["*"],
          customHome: context?.customHome,
          dataDir: options.dataDir || context?.dataDir,
          platform,
        });

        const displayHost = formatHostForUrl(host);
        const actualMcpHost = formatHostForUrl(host === "0.0.0.0" ? "127.0.0.1" : host);

        printServerBanner(`ActionDock 2.0 MCP HTTP Server`, "http", displayHost, server.port, context);
        writeStdout(`  * MCP Endpoint:    http://${actualMcpHost}:${server.port}/mcp`, context);
        writeStdout(`  * MCP Exposure:    ${exposure}`, context);
        writeStdout(`  * Target:          ${targetDescription}`, context);
        writeStdout(`  * Authentication:  ${token ? "Bearer Token Enabled" : "Disabled (Local)"}`, context);
        writeStdout(`  * CORS Origins:    ${corsOrigins ? corsOrigins.join(", ") : "Disabled (Default)"}`, context);
        writeStdout(`======================================================\n`, context);
        writeStdout(`Press Ctrl+C to terminate.\n`, context);

        registerStopSignalHandler(server, `MCP HTTP server`, context);
      } catch (err: any) {
        throw new ExecutionError(`Failed to start ActionDock MCP HTTP server: ${err.message}`, err);
      }
    });
}
