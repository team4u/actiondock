import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  createActionDock,
  createNodePlatform,
  findProjectRoot,
  loadProjectConfig,
  startActionDockServer,
} from "@actiondock/core";
import { resolvePackageRoot } from "@actiondock/core/registry";
import { parseActionRef } from "@actiondock/core/graph";
import type { ActionDockManifest } from "@actiondock/core/project";
import {
  formatHostForUrl,
  createServerRunOrigin,
  type EffectiveServerPolicy,
  type ServerTlsOptions,
  type ServerViewOptions,
} from "@actiondock/core/server";
import { Command } from "commander";
import { ArgumentError, ExecutionError, packageNotFoundError } from "../errors";
import { writeStderr, writeStdout } from "../renderer";
import type { CliContext } from "../types";
import {
  ensureSelfSignedCertificate,
  getEffectiveOptions,
  loadViewsFromFile,
  mergeServerViews,
  normalizeCorsOrigins,
  registerStopSignalHandler,
  printServerBanner,
  resolveMaxBodyBytes,
  resolveServerHost,
  resolveServerPort,
  resolveServerToken,
  parseListOption,
} from "../utils";

/**
 * 解析 HTTPS/TLS 传输配置：显式证书装载、成对校验与自签回退。
 */
async function resolveServeTls(options: any, host: string): Promise<ServerTlsOptions | undefined> {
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

  const certPath = options.tlsCert || (typeof process !== "undefined" ? process.env?.ACTIONDOCK_TLS_CERT : undefined);
  const keyPath = options.tlsKey || (typeof process !== "undefined" ? process.env?.ACTIONDOCK_TLS_KEY : undefined);
  const caPath = options.tlsCa || (typeof process !== "undefined" ? process.env?.ACTIONDOCK_TLS_CA : undefined);
  const passphrase = options.tlsPassphrase || (typeof process !== "undefined" ? process.env?.ACTIONDOCK_TLS_PASSPHRASE : undefined);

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
 * 解析 --views 选项为视图配置对象，解析失败抛出 ArgumentError。
 */
function resolveCliViews(
  rawViews: unknown
): Record<string, ServerViewOptions> | ServerViewOptions[] | undefined {
  if (!rawViews) {
    return undefined;
  }
  try {
    const parsed = typeof rawViews === "string" ? JSON.parse(rawViews) : rawViews;
    return (
      parsed &&
      typeof parsed === "object" &&
      "views" in parsed &&
      (typeof (parsed as Record<string, unknown>).views === "object" || Array.isArray((parsed as Record<string, unknown>).views))
        ? (parsed as Record<string, unknown>).views as Record<string, ServerViewOptions> | ServerViewOptions[]
        : (parsed as Record<string, ServerViewOptions> | ServerViewOptions[])
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ArgumentError(`Failed to parse --views option: ${msg}`);
  }
}

/**
 * 汇总三层视图配置：清单内嵌、文件、命令行，命令行优先级最高。
 */
function resolveServeViews(
  options: any,
  projectConfig: ActionDockManifest | undefined
): Record<string, ServerViewOptions> | ServerViewOptions[] | undefined {
  const fileViews = options.viewsFile ? loadViewsFromFile(options.viewsFile) : undefined;
  const cliViews = resolveCliViews(options.views);
  return mergeServerViews(
    mergeServerViews(projectConfig?.server?.views, fileViews),
    cliViews
  );
}

/**
 * 解析显式包集合：将 --package/--action 与视图白名单中的全部目标解析为
 * 去重后的显式包目录列表、包白名单与已解析包标识列表。
 * 当前工程根目录本身不进入显式包列表。
 */
function collectExplicitPackages(args: {
  rawPackages: string[];
  rawActions: string[];
  viewsConfig?: Record<string, ServerViewOptions> | ServerViewOptions[];
  projectRoot: string | null;
  customHome?: string;
  context?: CliContext;
}): {
  explicitPackages: Array<{ packageRoot: string }>;
  packageAllowlist: string[] | undefined;
  resolvedPackageIds: string[];
} {
  const { rawPackages, rawActions, viewsConfig, projectRoot, customHome, context } = args;
  const packageAllowlist: string[] | undefined = rawPackages.length > 0 ? [] : undefined;
  const resolvedPackageIds: string[] = [];
  const explicitPackages: Array<{ packageRoot: string }> = [];

  const appendExplicitPackage = (root: string): void => {
    if (!projectRoot || root !== projectRoot) {
      if (!explicitPackages.some((p) => p.packageRoot === root)) {
        explicitPackages.push({ packageRoot: root });
      }
    }
  };

  if (rawPackages.length > 0) {
    for (const pkgId of rawPackages) {
      // * 是全授权标记而非真实包：不解析路径、不进 registry，直接透传至 packageAllowlist
      if (pkgId === "*") {
        if (!packageAllowlist!.includes("*")) {
          packageAllowlist!.push("*");
        }
        continue;
      }
      const root = resolvePackageRoot(pkgId, projectRoot || undefined, customHome);
      if (!root) {
        throw packageNotFoundError(pkgId);
      }
      appendExplicitPackage(root);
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
        // 防御与透明：清单解析失败时降级使用原始标识符，但输出告警保留诊断线索
        const reason = err instanceof Error ? err.message : String(err);
        writeStderr(
          `Warning: Failed to load manifest for package '${pkgId}' at '${root}', using raw identifier: ${reason}`,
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
  }

  if (rawActions.length > 0) {
    for (const actRef of rawActions) {
      try {
        const parsed = parseActionRef(actRef);
        if (parsed.packageId) {
          const root = resolvePackageRoot(parsed.packageId, projectRoot || undefined, customHome);
          if (root) {
            appendExplicitPackage(root);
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
  }

  if (viewsConfig) {
    const viewItems = Array.isArray(viewsConfig) ? viewsConfig : Object.values(viewsConfig);
    for (const item of viewItems) {
      if (!item || typeof item !== "object") continue;
      if (Array.isArray(item.packageAllowlist)) {
        for (const pkgId of item.packageAllowlist) {
          if (typeof pkgId === "string" && pkgId !== "*") {
            const root = resolvePackageRoot(pkgId, projectRoot || undefined, customHome);
            if (root) {
              appendExplicitPackage(root);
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
                const root = resolvePackageRoot(parsed.packageId, projectRoot || undefined, customHome);
                if (root) {
                  appendExplicitPackage(root);
                }
              }
            } catch (err: unknown) {
              // 防御与透明：解析动作白名单引用失败时输出警告，不中断服务启动但确保配置异常可观测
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

  return { explicitPackages, packageAllowlist, resolvedPackageIds };
}

/**
 * 打印服务启动横幅与全部运行参数摘要。
 */
function printServeBannerDetails(args: {
  server: { port: number };
  scheme: string;
  tls?: ServerTlsOptions;
  host: string;
  token?: string;
  allowQueryToken: boolean;
  enableManagement: boolean;
  enableMcp: boolean;
  corsOrigins: string[] | undefined;
  maxBodyLabel: string;
  viewsConfig?: Record<string, ServerViewOptions> | ServerViewOptions[];
  projectName: string;
  resolvedPackageIds: string[];
  actionAllowlist: string[] | undefined;
  projectRoot: string | null;
  exposeDebugInfo: boolean;
  context?: CliContext;
}): void {
  const {
    server,
    scheme,
    tls,
    host,
    token,
    allowQueryToken,
    enableManagement,
    enableMcp,
    corsOrigins,
    maxBodyLabel,
    viewsConfig,
    projectName,
    resolvedPackageIds,
    actionAllowlist,
    projectRoot,
    exposeDebugInfo,
    context,
  } = args;

  const displayHost = formatHostForUrl(host);
  const actualEndpointHost = formatHostForUrl(host === "0.0.0.0" ? "127.0.0.1" : host);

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
  if (tls) {
    const tlsDesc = tls.certPath ? `Enabled (${tls.certPath})` : "Enabled (Self-Signed)";
    writeStdout(`  * TLS / HTTPS:     ${tlsDesc}`, context);
  }
  const authDesc = token
    ? (allowQueryToken ? "Bearer Token / Query Token Enabled" : "Bearer Token Enabled (Query Token Disabled)")
    : "Disabled (Public/Local)";
  writeStdout(`  * Authentication:  ${authDesc}`, context);
  writeStdout(`  * Management APIs: ${enableManagement ? "Enabled" : "Disabled (Default)"}`, context);
  writeStdout(`  * CORS Origins:    ${corsOrigins ? corsOrigins.join(", ") : "Disabled (Default)"}`, context);
  writeStdout(`  * Max Body Size:   ${maxBodyLabel}`, context);
  writeStdout(
    `  * Health Endpoint: ${scheme}://${actualEndpointHost}:${server.port}/api/v2/health`,
    context
  );
  if (enableMcp) {
    writeStdout(
      `  * MCP Endpoint:    ${scheme}://${actualEndpointHost}:${server.port}/mcp`,
      context
    );
  }
  writeStdout(`======================================================\n`, context);
  writeStdout(`Server is ready to accept remote requests.`, context);
  writeStdout(`Press Ctrl+C to terminate.\n`, context);
}

/**
 * 注册 serve HTTP 服务启动命令。
 * 
 * @param program Commander 实例
 * @param context 命令行上下文
 */
export function registerServeCommand(program: Command, context?: CliContext): void {
  program
    .command("serve")
    .description("Start the ActionDock lightweight HTTP Runner server for remote execution")
    .option("-p, --port <port>", "Port to listen on (default: 5177)", "5177")
    .option("-H, --host <host>", "Host address to bind to (default: 127.0.0.1)", "127.0.0.1")
    .option("-t, --token <token>", "Authentication token for securing the endpoint (or set ACTIONDOCK_TOKEN)")
    .option("--allow-insecure-no-auth", "Allow non-loopback host binding without authentication token (INSECURE)")
    .option(
      "--cors-origin <origin>",
      "Allowed CORS origin (can be specified multiple times)",
      (val: string, prev: string[] = []) => [...prev, val],
      []
    )
    .option("--max-body <size>", "Maximum allowed JSON request body size (e.g. 1mb, 500kb)", "1mb")
    .option("--expose-debug-info", "Expose project root path in health and info responses")
    .option("--no-mcp", "Disable unified MCP protocol endpoint at /mcp")
    .option("--allow-query-token", "Allow passing authentication token via URL query parameter (?token=xxx)")
    .option("--management", "Enable config and state management API endpoints (disabled by default for security)")
    .option("--https", "Enable native HTTPS transport (auto-generates self-signed certificate if none provided)")
    .option("--tls-cert <path>", "Path to TLS certificate file (or set ACTIONDOCK_TLS_CERT)")
    .option("--tls-key <path>", "Path to TLS private key file (or set ACTIONDOCK_TLS_KEY)")
    .option("--tls-ca <path>", "Path to TLS CA certificate file (or set ACTIONDOCK_TLS_CA)")
    .option("--tls-passphrase <passphrase>", "Passphrase for TLS private key (or set ACTIONDOCK_TLS_PASSPHRASE)")
    .option("-d, --dir <path>", "Project root directory (default: current working directory)")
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
    .option("--data-dir <path>", "Custom database storage directory")
    .action(async (rawOptions: any, cmd: any) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      const port = resolveServerPort(options.port, 5177);
      const host = resolveServerHost(options.host);
      const token = resolveServerToken(options.token);
      const allowInsecureNoAuth = Boolean(options.allowInsecureNoAuth);
      const allowQueryToken = Boolean(options.allowQueryToken);
      const enableManagement = Boolean(options.management);
      const corsOrigins = normalizeCorsOrigins(options.corsOrigin);
      const exposeDebugInfo = Boolean(options.exposeDebugInfo);

      const tls = await resolveServeTls(options, host);

      const maxBodyBytes = resolveMaxBodyBytes(options.maxBody);

      const projectRoot = options.dir
        ? resolve(options.dir)
        : findProjectRoot(process.cwd());

      let projectConfig: ActionDockManifest | undefined;
      let projectName = "Global Registry Mode";
      if (projectRoot) {
        try {
          projectConfig = loadProjectConfig(projectRoot);
          projectName = `${projectConfig.name} (${projectConfig.id})`;
        } catch (err: unknown) {
          // 防御与透明：清单损坏时降级为全局注册模式启动，但输出告警与 core 宿主自动加载口径对齐
          const reason = err instanceof Error ? err.message : String(err);
          writeStderr(
            `Warning: Failed to load project at '${projectRoot}', falling back to Global Registry Mode: ${reason}`,
            context
          );
        }
      }

      const viewsConfig = resolveServeViews(options, projectConfig);

      const rawPackages: string[] = options.package || [];
      const rawActions: string[] = options.action || [];
      const { explicitPackages, packageAllowlist, resolvedPackageIds } = collectExplicitPackages({
        rawPackages,
        rawActions,
        viewsConfig,
        projectRoot,
        customHome: context?.customHome,
        context,
      });
      const actionAllowlist: string[] | undefined =
        rawActions.length > 0 ? [...rawActions] : undefined;

      const platform = createNodePlatform({
        customHome: context?.customHome,
        dataDir: options.dataDir || context?.dataDir,
      });

      const service = await createActionDock({
        type: "local",
        projectRoot: projectRoot || undefined,
        packages: explicitPackages.length > 0 ? explicitPackages : undefined,
        customHome: context?.customHome,
        dataDir: options.dataDir || context?.dataDir,
        platform,
        scanLinkedPackages: !projectRoot || rawPackages.length > 0 || rawActions.length > 0 || Boolean(viewsConfig),
      });

      let mcpHandlerFactory:
        | ((view: EffectiveServerPolicy) => (req: Request) => Promise<Response | null | undefined>)
        | undefined;
      const enableMcp = options.mcp !== false;
      if (enableMcp) {
        // MCP 处理器创建失败时直接终止启动，避免横幅宣称不存在的端点
        try {
          const [{ createActionDockMcpServer }, { createMcpHandler }] = await Promise.all([
            import("@actiondock/mcp"),
            import("@modelcontextprotocol/server"),
          ]);
          mcpHandlerFactory = (view: EffectiveServerPolicy) => {
            const handler = createMcpHandler(
              () => {
                // MCP 适配器必须复用实际视图的两份白名单，不默认授全量：
                // packageAllowlist 同时作为装载选择与整包授权，动作授权仅按全限定并集收敛
                return createActionDockMcpServer({
                  service,
                  packageAllowlist: view.packageAllowlist,
                  actionAllowlist: view.actionAllowlist,
                  origin: createServerRunOrigin(view, "mcp"),
                });
              },
              {
                onerror: (err) => {
                  writeStderr(`[MCP HTTP Error] ${err?.message || String(err)}`, context);
                },
              }
            );
            return async (req: Request) => {
              return handler.fetch(req);
            };
          };
        } catch (err: any) {
          await service.close().catch(() => {});
          throw new ExecutionError(
            `Failed to initialize MCP endpoint: ${err?.message || String(err)}`,
            err
          );
        }
      }

      try {
        const server = await startActionDockServer({
          port,
          host,
          token,
          allowInsecureNoAuth,
          allowQueryToken,
          corsOrigins,
          maxBodyBytes,
          exposeDebugInfo,
          enableMcp,
          enableManagement,
          mcpHandlerFactory,
          tls,
          projectRoot: projectRoot || undefined,
          service,
          packageAllowlist,
          actionAllowlist,
          views: viewsConfig,
        });

        printServeBannerDetails({
          server,
          scheme: tls ? "https" : "http",
          tls,
          host,
          token,
          allowQueryToken,
          enableManagement,
          enableMcp,
          corsOrigins,
          maxBodyLabel: options.maxBody || "1mb",
          viewsConfig,
          projectName,
          resolvedPackageIds,
          actionAllowlist,
          projectRoot,
          exposeDebugInfo,
          context,
        });

        registerStopSignalHandler(server, `ActionDock server`, context);
      } catch (err: any) {
        await service.close().catch(() => {});
        throw new ExecutionError(`Failed to start ActionDock server: ${err.message}`, err);
      }
    });
}
