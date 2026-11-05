import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  createActionDock,
  createNodePlatform,
  findProjectRoot,
  loadProjectConfig,
  startActionDockServer,
  type ActionDockService,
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
 * 解析 serve 命令的 TLS 传输配置（证书读取与自签降级的单一事实源）。
 *
 * 显式提供证书与私钥路径时读取证书文件；仅提供其一则报错；
 * 均未提供但启用 HTTPS 时自动生成自签证书降级。
 *
 * @param options 命令行生效选项
 * @param host 监听主机（自签证书生成使用）
 * @returns TLS 配置；未启用 HTTPS 时为 undefined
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

  const certPath =
    options.tlsCert ||
    (typeof process !== "undefined" ? process.env?.ACTIONDOCK_TLS_CERT : undefined);
  const keyPath =
    options.tlsKey ||
    (typeof process !== "undefined" ? process.env?.ACTIONDOCK_TLS_KEY : undefined);
  const caPath =
    options.tlsCa ||
    (typeof process !== "undefined" ? process.env?.ACTIONDOCK_TLS_CA : undefined);
  const passphrase =
    options.tlsPassphrase ||
    (typeof process !== "undefined" ? process.env?.ACTIONDOCK_TLS_PASSPHRASE : undefined);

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
 * 解析 serve 命令的目标工程（配置加载失败时降级为全局注册表模式）。
 *
 * @param options 命令行生效选项
 * @param context 命令行上下文（降级告警输出通道）
 * @returns 工程根目录、工程配置与展示名（无工程时配置为 undefined、展示名为全局模式）
 */
function resolveServeProject(
  options: any,
  context?: CliContext
): {
  projectRoot: string | undefined;
  projectConfig: ActionDockManifest | undefined;
  projectName: string;
} {
  const projectRoot = options.dir
    ? resolve(options.dir)
    : findProjectRoot(process.cwd());
  if (!projectRoot) {
    return { projectRoot: undefined, projectConfig: undefined, projectName: "Global Registry Mode" };
  }
  try {
    const projectConfig = loadProjectConfig(projectRoot);
    return {
      projectRoot,
      projectConfig,
      projectName: `${projectConfig.name} (${projectConfig.id})`,
    };
  } catch (err: unknown) {
    // 降级保留但必须可见：清单解析失败会导致清单内 server.views 视图配置一并失效
    const reason = err instanceof Error ? err.message : String(err);
    writeStderr(
      `Warning: Failed to load project manifest at '${projectRoot}' (${reason}); falling back to Global Registry Mode and ignoring manifest server.views config.`,
      context
    );
    return { projectRoot, projectConfig: undefined, projectName: "Global Registry Mode" };
  }
}

/**
 * 解析 serve 命令的虚拟视图配置（工程配置、--views-file、--views 三源合并）。
 *
 * 优先级：命令行 --views 覆盖 --views-file 覆盖工程配置 server.views；
 * 任一来源格式非法时抛 ArgumentError。
 *
 * @param options 命令行生效选项
 * @param projectConfig 当前工程配置（提供基准 views）
 * @returns 合并后的视图配置；三源均未提供时为 undefined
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
          ? (parsed as Record<string, unknown>).views as
              Record<string, ServerViewOptions> | ServerViewOptions[]
          : (parsed as Record<string, ServerViewOptions> | ServerViewOptions[]);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ArgumentError(`Failed to parse --views option: ${msg}`);
    }
  }

  const configViews = projectConfig?.server?.views;
  return mergeServerViews(mergeServerViews(configViews, fileViews), cliViews);
}

/**
 * serve 命令白名单与显式包装配结果。
 */
interface ServeAllowlistSetup {
  /** 整包授权白名单（未指定 -P 时为 undefined，表示不限制） */
  packageAllowlist: string[] | undefined;
  /** 动作授权白名单（未指定 -A 时为 undefined） */
  actionAllowlist: string[] | undefined;
  /** 需显式装载的外部包根目录列表（按路径去重） */
  explicitPackages: Array<{ packageRoot: string }>;
  /** 解析出实际包标识后的 -P 展示列表 */
  resolvedPackageIds: string[];
  /** 是否通过 -P/-A 显式指定了选择范围 */
  hasSelection: boolean;
}

/**
 * 装配 serve 命令的三路授权白名单与显式包装载列表。
 *
 * 依次扫描 -P 整包参数（含 * 全授权标记）、-A 动作引用参数
 * 与虚拟视图配置中的两份白名单，将解析到的外部包根目录统一
 * 登记进 explicitPackages（按路径去重，当前工程根不进显式装载）。
 *
 * @param options 命令行生效选项
 * @param projectRoot 当前工程根目录
 * @param viewsConfig 合并后的虚拟视图配置
 * @param context 命令行上下文
 * @returns 白名单与显式包装配结果
 */
function resolveServeAllowlists(
  options: any,
  projectRoot: string | undefined,
  viewsConfig: Record<string, ServerViewOptions> | ServerViewOptions[] | undefined,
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
    // * 是全授权标记而非真实包：不解析路径、不进 registry，直接透传至 packageAllowlist
    if (pkgId === "*") {
      if (!packageAllowlist!.includes("*")) {
        packageAllowlist!.push("*");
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
      // 降级使用原始标识符但必须可见：清单损坏时无法解析出规范包 ID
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
                const root = resolvePackageRoot(parsed.packageId, projectRoot || undefined, context?.customHome);
                if (root) {
                  registerExplicitPackage(root);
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

  return {
    packageAllowlist,
    actionAllowlist,
    explicitPackages,
    resolvedPackageIds,
    hasSelection: rawPackages.length > 0 || rawActions.length > 0,
  };
}

/**
 * MCP 请求处理器工厂类型（按生效视图创建 /mcp 端点处理器）。
 */
type ServeMcpHandlerFactory = (
  view: EffectiveServerPolicy
) => (req: Request) => Promise<Response | null | undefined>;

/**
 * 装配 MCP 端点处理器工厂（动态导入 MCP 适配器）。
 *
 * 适配器初始化失败时先关闭服务再抛出 ExecutionError，
 * 避免横幅宣称不存在的端点；--no-mcp 时返回 undefined。
 *
 * @param service 已创建的 ActionDock 服务实例
 * @param options 命令行生效选项
 * @param context 命令行上下文
 * @returns MCP 处理器工厂；禁用 MCP 时为 undefined
 */
async function wireMcpHandlerFactory(
  service: ActionDockService,
  options: any,
  context?: CliContext
): Promise<ServeMcpHandlerFactory | undefined> {
  const enableMcp = options.mcp !== false;
  if (!enableMcp) {
    return undefined;
  }
  try {
    const [{ createActionDockMcpServer }, { createMcpHandler }] = await Promise.all([
      import("@actiondock/mcp"),
      import("@modelcontextprotocol/server"),
    ]);
    return (view: EffectiveServerPolicy) => {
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

/**
 * 打印 serve 服务就绪横幅（逐行渲染服务能力与端点信息）。
 *
 * @param args 横幅渲染所需的服务配置与运行参数
 */
function printServeReadyBanner(args: {
  server: { port: number };
  host: string;
  tls?: ServerTlsOptions;
  token?: string;
  allowQueryToken: boolean;
  enableManagement: boolean;
  enableMcp: boolean;
  corsOrigins?: string[];
  exposeDebugInfo: boolean;
  projectRoot?: string;
  projectName: string;
  resolvedPackageIds: string[];
  actionAllowlist?: string[];
  viewsConfig?: Record<string, ServerViewOptions> | ServerViewOptions[];
  maxBodyOption?: string;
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
    corsOrigins,
    exposeDebugInfo,
    projectRoot,
    projectName,
    resolvedPackageIds,
    actionAllowlist,
    viewsConfig,
    maxBodyOption,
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
    ? (allowQueryToken
        ? "Bearer Token / Query Token Enabled"
        : "Bearer Token Enabled (Query Token Disabled)")
    : "Disabled (Public/Local)";
  writeStdout(`  * Authentication:  ${authDesc}`, context);
  writeStdout(`  * Management APIs: ${enableManagement ? "Enabled" : "Disabled (Default)"}`, context);
  writeStdout(`  * CORS Origins:    ${corsOrigins ? corsOrigins.join(", ") : "Disabled (Default)"}`, context);
  writeStdout(`  * Max Body Size:   ${maxBodyOption || "1mb"}`, context);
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
 * action 回调仅保留编排顺序与错误传播：
 * 选项解析 → TLS/工程/视图/白名单装配 → 服务创建 → MCP 装配 →
 * 启动监听 → 横幅渲染 → 停止信号注册。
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
      const enableMcp = options.mcp !== false;

      const tls = await resolveServeTls(options, host);
      const maxBodyBytes = resolveMaxBodyBytes(options.maxBody);

      const { projectRoot, projectConfig, projectName } = resolveServeProject(options, context);
      const viewsConfig = resolveServeViews(options, projectConfig);
      const allowlists = resolveServeAllowlists(options, projectRoot, viewsConfig, context);

      const platform = createNodePlatform({
        customHome: context?.customHome,
        dataDir: options.dataDir || context?.dataDir,
      });

      const service = await createActionDock({
        type: "local",
        projectRoot: projectRoot || undefined,
        packages:
          allowlists.explicitPackages.length > 0 ? allowlists.explicitPackages : undefined,
        customHome: context?.customHome,
        dataDir: options.dataDir || context?.dataDir,
        platform,
        scanLinkedPackages:
          !projectRoot || allowlists.hasSelection || Boolean(viewsConfig),
      });

      const mcpHandlerFactory = await wireMcpHandlerFactory(service, options, context);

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
          packageAllowlist: allowlists.packageAllowlist,
          actionAllowlist: allowlists.actionAllowlist,
          views: viewsConfig,
        });

        printServeReadyBanner({
          server,
          host,
          tls,
          token,
          allowQueryToken,
          enableManagement,
          enableMcp,
          corsOrigins,
          exposeDebugInfo,
          projectRoot,
          projectName,
          resolvedPackageIds: allowlists.resolvedPackageIds,
          actionAllowlist: allowlists.actionAllowlist,
          viewsConfig,
          maxBodyOption: options.maxBody,
          context,
        });

        registerStopSignalHandler(server, `ActionDock server`, context);
      } catch (err: any) {
        await service.close().catch(() => {});
        throw new ExecutionError(`Failed to start ActionDock server: ${err.message}`, err);
      }
    });
}
