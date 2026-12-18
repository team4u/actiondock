import { posix, resolve } from "node:path";
import { sameManagedAccess } from "../runtime/managed-identity";
import { ManagedAccessStreams } from "./managed-streams";
import { afterHttpResponse, getRequestPeerAddress, NodeHttpServer } from "./http-server";
import { ACTIONDOCK_VERSION } from "../version";
import { createActionDock } from "../service/factory";
import { ActionDockError, ACCESS_DENIED, CAPABILITY_UNAVAILABLE, INVALID_ARGUMENT, INSECURE_TRANSPORT, NOT_FOUND, SERVICE_CLOSED, SERVICE_ERROR, STORAGE_BUSY, UNAUTHORIZED } from "../errors";
import { readOptionalJsonBody, RequestTooLargeError } from "./body";
import { parseActionRef } from "../catalog/resolve-action";
import { findProjectRoot, loadProjectConfig } from "../project/loader";
import { resolvePackageRoot } from "../registry/registry";
import type { ActionDockService } from "../service/types";
import {
  handleActionsRoutes,
  handleConfigRoutes,
  handleDoctorRoute,
  handleHealthRoute,
  handleInfoRoute,
  handlePlaybooksRoutes,
  handleRunsRoutes,
  handleStateRoutes,
  jsonResponse,
  type RouteContext,
} from "./routes";
import {
  isLoopbackHost,
  resolveCorsHeaders,
  validateLoopbackRequest,
  verifyBearerToken,
} from "./security";
import {
  createMcpEndpointHandler,
  resolveMcpEndpointPath,
  type McpDelegateContext,
  type McpDelegateHandler,
  type McpEndpointHandler,
} from "./mcp-endpoint";
import {
  extractBearerToken,
  matchViewByToken,
  normalizeServerViews,
  type NormalizedServerView,
} from "./policy";
import type {
  ActionDockServerInstance,
  CoreHttpServerInstance,
  EffectiveServerPolicy,
  ServerOptions,
  ServerTlsOptions,
} from "./types";

/**
 * 规范化主机地址用于拼接 URL。
 * 若 host 包含冒号 : 且不以 [ 开头，则添加中括号包裹（IPv6 标准格式）。
 */
export function formatHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

/**
 * 根据当前运行时环境启动标准 Web Request/Response 兼容的 HTTP 服务。
 */
export async function launchHttpServer(
  port: number,
  host: string,
  fetchHandler: (req: Request) => Promise<Response>,
  tls?: ServerTlsOptions
): Promise<CoreHttpServerInstance> {
  const server = new NodeHttpServer({
    port,
    host,
    fetch: fetchHandler,
    tls,
  });
  await server.listen(port, host);
  const instance: CoreHttpServerInstance = {
    port: server.port,
    stop: async (_closeActiveConnections, graceMs) => {
      await server.close(graceMs);
    },
    ready: Promise.resolve(),
  };
  return instance;
}

/**
 * MCP 视图钩子类型：请求处理函数或接收视图策略的工厂函数。
 */
type McpViewHook = NonNullable<ServerOptions["mcpHandler"]>;

/**
 * 重载参数归一：服务实例优先识别，否则视为纯选项对象。
 */
function resolveServerArgs(
  arg1?: ServerOptions | ActionDockService,
  arg2?: ServerOptions
): ServerOptions {
  if (arg1 && typeof arg1 === "object" && ("discovery" in arg1 || "execution" in arg1 || "runs" in arg1)) {
    return { ...(arg2 || {}), service: arg1 as ActionDockService };
  }
  return (arg1 as ServerOptions) || {};
}

/**
 * 将双重形态的 MCP 钩子协商为统一的委托处理器：
 * arity >= 2 视为请求处理函数直接绑定视图策略；否则视为工厂函数，
 * 工厂返回函数则直接采用，工厂抛错或返回非函数时回退为请求处理函数形态。
 * 同时返回工厂调用结果供调用方附加未处理 Promise Rejection 防护。
 */
function negotiateMcpDelegate(
  handler: McpViewHook,
  policy: EffectiveServerPolicy
): { delegate: McpDelegateHandler; factoryResult?: unknown } {
  const invoke = handler as (
    req: Request,
    view?: EffectiveServerPolicy,
    context?: McpDelegateContext
  ) => Promise<Response | null | undefined> | Response | null | undefined;
  if (handler.length >= 2) {
    return {
      delegate: (req: Request, context?: McpDelegateContext) =>
        invoke(req, policy, { ...context, viewName: context?.viewName ?? policy.viewName }),
    };
  }
  const factory = handler as unknown as (view: EffectiveServerPolicy) => unknown;
  let factoryResult: unknown;
  try {
    factoryResult = factory(policy);
  } catch {
    factoryResult = null;
  }
  if (typeof factoryResult === "function") {
    const fn = factoryResult as McpDelegateHandler;
    return {
      delegate: (req: Request, context?: McpDelegateContext) =>
        fn(req, { ...context, viewName: context?.viewName ?? policy.viewName }),
      factoryResult,
    };
  }
  return {
    delegate: (req: Request, context?: McpDelegateContext) =>
      invoke(req, policy, { ...context, viewName: context?.viewName ?? policy.viewName }),
    factoryResult,
  };
}

/**
 * 解析视图集合中引用但未在工程清单声明的包，供服务自举时补充装载。
 */
function collectReferencedPackageIds(views: Map<string, NormalizedServerView>): Set<string> {
  const referencedPackages = new Set<string>();
  for (const view of views.values()) {
    for (const pkgId of view.policy.packageAllowlist || []) {
      if (pkgId !== "*") referencedPackages.add(pkgId);
    }
    for (const action of view.policy.actionAllowlist || []) {
      referencedPackages.add(parseActionRef(action).packageId!);
    }
  }
  return referencedPackages;
}

/**
 * 解析主机地址：优先 hostname，其次 host，缺省回环地址。
 */
function resolveHostAddress(options: ServerOptions): string {
  if (typeof options.hostname === "string") return options.hostname;
  if (typeof options.host === "string") return options.host;
  return "127.0.0.1";
}

/**
 * 非回环地址强制 Token 鉴权（防裸奔）。
 */
function ensureLoopbackAuthPolicy(
  host: string,
  options: ServerOptions,
  views: Map<string, NormalizedServerView>
): void {
  if (options.managedAccess) {
    if (!isLoopbackHost(host) && !options.tls) {
      throw new ActionDockError(INSECURE_TRANSPORT, "Managed access requires native HTTPS on a non-loopback listener");
    }
    return;
  }
  if (isLoopbackHost(host) || options.allowInsecureNoAuth) return;
  if (!Array.from(views.values()).some(({ policy }) => Boolean(policy.token))) {
    throw new ActionDockError(
      ACCESS_DENIED,
      "Authentication token is required when binding to a non-loopback address. Use --allow-insecure-no-auth to override."
    );
  }
  for (const { name, policy } of views.values()) {
    if (!policy.token && (policy.packageAllowlist?.length || policy.actionAllowlist?.length || policy.enableManagement)) {
      throw new ActionDockError(ACCESS_DENIED, `View '${name}' requires a token to grant access on a non-loopback listener`);
    }
  }
}

/**
 * 启动 ActionDock 原生轻量级 HTTP 服务端。
 * 面向 ActionDockService 服务端口，负责中间件流转、认证拦截与路由分发。
 */
export async function startActionDockServer(
  arg1?: ServerOptions | ActionDockService,
  arg2?: ServerOptions
): Promise<ActionDockServerInstance> {
  const options = resolveServerArgs(arg1, arg2);
  const host = resolveHostAddress(options);
  const port = options.port ?? 5177;
  const customHome = options.customHome;
  const projectRoot = options.projectRoot
    ? resolve(options.projectRoot)
    : findProjectRoot(process.cwd());

  // 1. 归一化解析视图配置集合（含默认视图与自定义视图）
  const { defaultView, views } = normalizeServerViews(options);
  ensureLoopbackAuthPolicy(host, options, views);

  // 2. 服务自举：包授权与单动作引用都参与自建服务的装载；外部注入服务自行负责能力装配。
  const serviceInstance = options.service ??
    (await bootstrapServerService(options, views, {
      projectRoot: projectRoot ?? undefined,
      customHome,
    }));
  if (!serviceInstance) {
    throw new ActionDockError(SERVICE_ERROR, "Failed to initialize ActionDockService for server");
  }

  const enforceLoopbackProtection =
    options.enforceLoopbackProtection ?? isLoopbackHost(host);

  const lifecycle = { draining: false, stopScheduled: false, drained: undefined as Promise<void> | undefined };
  // 3. 为每个启用 MCP 的视图独立装配 MCP 处理器（统一启用 merge CORS 与视图/单次解析上下文）
  let managedMcp: McpEndpointHandler | undefined;
  if (options.managedAccess && options.enableMcp !== false) {
    if (options.mcpHandlerFactory || options.mcpHandler) {
      managedMcp = createMcpEndpointHandler(async (req, context) => {
        if (!lifecycle.draining && context?.isAccessCurrent?.()) await options.beforeDispatch?.();
        if (!context?.policy || !context.isAccessCurrent?.()) {
          return unauthorizedResponse(resolveCorsHeaders(req.headers.get("origin"), options.corsOrigins));
        }
        const view = { ...defaultView, name: context.viewName ?? "default", policy: context.policy, rawOptions: {} };
        return resolveViewMcpDelegate(options, view)?.(req, context);
      }, {
        corsOrigins: options.corsOrigins,
        maxBodyBytes: options.maxBodyBytes,
        corsApplyMode: "merge",
      });
    }
  } else if (options.enableMcp !== false) {
    for (const v of views.values()) {
      if (v.enableMcp !== false) {
        const delegate = resolveViewMcpDelegate(options, v);
        if (delegate) {
          v.mcpEndpointHandler = createMcpEndpointHandler(async (req, context) => {
            if (!lifecycle.draining) await options.beforeDispatch?.();
            return delegate(req, context);
          }, {
            token: v.policy.token,
            allowQueryToken: options.allowQueryToken === true,
            corsOrigins: options.corsOrigins,
            maxBodyBytes: options.maxBodyBytes,
            corsApplyMode: "merge",
            enforceLoopbackProtection,
            viewName: v.name,
          });
        }
      }
    }
  }

  const drainableService = serviceInstance as ActionDockService & { beginDrain?: () => Promise<void> };
  const beginDrain = (): Promise<void> => {
    lifecycle.draining = true;
    return lifecycle.drained ??= drainableService.beginDrain?.() ?? Promise.resolve();
  };
  const managedStreams = new ManagedAccessStreams();
  const fetchHandler = createServerFetchHandler({
    options,
    host,
    views,
    defaultView,
    projectRoot,
    customHome,
    service: serviceInstance,
    enforceLoopbackProtection,
    lifecycle,
    managedMcp,
    managedStreams,
  });

  return assembleServerInstance({
    options,
    host,
    port,
    service: serviceInstance,
    beginDrain,
    managedStreams,
    httpServer: await launchHttpServer(port, host, fetchHandler, options.tls),
  });
}

/**
 * 服务自举：解析视图引用的外部包并自建 ActionDockService。
 */
async function bootstrapServerService(
  options: ServerOptions,
  views: Map<string, NormalizedServerView>,
  context: { projectRoot?: string; customHome?: string }
): Promise<ActionDockService> {
  const { projectRoot, customHome } = context;
  const declaredId = projectRoot ? loadProjectConfig(projectRoot).id : undefined;
  const referencedPackages = collectReferencedPackageIds(views);
  const extraPackages = await resolveExtraPackages(referencedPackages, declaredId, projectRoot, customHome);
  return createActionDock({
    projectRoot: projectRoot || undefined,
    packages: extraPackages.length > 0 ? extraPackages : undefined,
    customHome,
    platform: options.platform,
    dataDir: options.dataDir,
    inMemory: options.inMemory,
    scanLinkedPackages: options.scanLinkedPackages ?? !projectRoot,
    enableManagement: options.enableManagement,
  });
}

/**
 * 解析引用包对应的根目录并去重。
 */
async function resolveExtraPackages(
  referencedPackages: Set<string>,
  declaredId: string | undefined,
  projectRoot: string | undefined,
  customHome?: string
): Promise<Array<{ packageRoot: string }>> {
  const extraPackages: Array<{ packageRoot: string }> = [];
  for (const pkgId of referencedPackages) {
    if (pkgId === declaredId) continue;
    const root = resolvePackageRoot(pkgId, projectRoot, customHome) ?? undefined;
    if (root && !extraPackages.some((pkg) => pkg.packageRoot === root)) {
      extraPackages.push({ packageRoot: root });
    }
  }
  return extraPackages;
}

/**
 * 解析单个视图的 MCP 委托：视图级钩子优先，其次全局工厂，最后全局钩子。
 */
function resolveViewMcpDelegate(
  options: ServerOptions,
  view: NormalizedServerView
): McpDelegateHandler | undefined {
  if (view.rawOptions.mcpHandler) {
    return negotiateMcpDelegate(view.rawOptions.mcpHandler, view.policy).delegate;
  }
  if (options.mcpHandlerFactory) {
    const viewHandler = options.mcpHandlerFactory(view.policy);
    return (req: Request, context?: McpDelegateContext) =>
      viewHandler(req, { ...context, viewName: context?.viewName ?? view.name });
  }
  if (options.mcpHandler) {
    const { delegate, factoryResult } = negotiateMcpDelegate(options.mcpHandler, view.policy);
    // 工厂调用可能返回 Promise：附加 catch 防止未处理 Promise Rejection
    if (factoryResult && typeof (factoryResult as Promise<unknown>).catch === "function") {
      (factoryResult as Promise<unknown>).catch(() => {});
    }
    return delegate;
  }
  return undefined;
}

/**
 * 判定响应是否为 SSE 长连接流（用于移交 idleTracker 长流计数）。
 */
function isStreamingResponse(response: Response): boolean {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  return Boolean(response.body) && contentType.includes("text/event-stream");
}

/**
 * 包装 SSE 响应流，确保流结束、出错、取消或客户端断开连接时幂等释放 idleTracker 长流计数。
 */
function trackStreamingResponse(
  response: Response,
  req: Request,
  releaseStream: () => void
): Response {
  const sourceBody = response.body;
  if (!sourceBody) {
    releaseStream();
    return response;
  }

  const reader = sourceBody.getReader();
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    req.signal?.removeEventListener("abort", onAbort);
    releaseStream();
  };
  const onAbort = () => {
    void reader.cancel().catch(() => {});
    finish();
  };
  if (req.signal?.aborted) {
    onAbort();
  } else {
    req.signal?.addEventListener("abort", onAbort, { once: true });
  }

  const trackedStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          finish();
          controller.close();
          return;
        }
        if (value !== undefined) {
          controller.enqueue(value);
        }
      } catch (err) {
        finish();
        controller.error(err);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        finish();
      }
    },
  });

  return new Response(trackedStream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * 处理受保护的本机运维控制路由（POST /_control/reload 与 POST /_control/stop）。
 * 强制校验回环请求来源与服务端根令牌（禁用 query token，拒绝非回环或未鉴权控制调用）。
 */
async function handleControlRoutes(args: {
  req: Request;
  rawPathname: string;
  host: string;
  corsHeaders: Record<string, string>;
  options: ServerOptions;
  defaultView: NormalizedServerView;
  views: Map<string, NormalizedServerView>;
  lifecycle: { draining: boolean; stopScheduled: boolean };
}): Promise<Response | null> {
  const { req, rawPathname, host, corsHeaders, options, defaultView, views, lifecycle } = args;
  const isStatus = rawPathname === "/_control/status";
  const isRestart = rawPathname === "/_control/restart";
  if (!isStatus && !isRestart && rawPathname !== "/_control/reload" && rawPathname !== "/_control/stop") {
    return null;
  }

  const allowedMethod = isStatus ? "GET" : "POST";
  if (req.method !== allowedMethod) {
    return jsonResponse(
      {
        ok: false,
        error: {
          code: NOT_FOUND,
          message: `Method ${req.method} not allowed for control route ${rawPathname}`,
        },
      },
      405,
      { ...corsHeaders, Allow: allowedMethod }
    );
  }

  // Host 校验约束浏览器请求，连接地址约束实际到达控制面的对端。
  const peer = getRequestPeerAddress(req);
  if (!peer || !isLoopbackHost(peer.replace(/^::ffff:/i, ""))) {
    return jsonResponse(
      { ok: false, error: { code: ACCESS_DENIED, message: "Control endpoints require a loopback connection" } },
      403,
      corsHeaders
    );
  }
  const loopbackCheck = validateLoopbackRequest(req, {
    corsOrigins: options.corsOrigins,
  });
  if (!loopbackCheck.ok) {
    return jsonResponse(
      {
        ok: false,
        error: {
          code: ACCESS_DENIED,
          message: loopbackCheck.message,
        },
      },
      403,
      corsHeaders
    );
  }

  const controlToken = options.managedAccess ? options.token?.trim() : defaultView.policy.token || options.token;
  if (controlToken) {
    if (!verifyBearerToken(req, controlToken, { allowQueryToken: false })) {
      return jsonResponse(
        {
          ok: false,
          error: {
            code: UNAUTHORIZED,
            message: "Invalid or missing Bearer token",
          },
        },
        401,
        corsHeaders
      );
    }
  } else {
    const hasScopedViewToken = Array.from(views.values()).some((v) => Boolean(v.policy.token));
    if (options.managedAccess || !isLoopbackHost(host) || hasScopedViewToken) {
      return jsonResponse(
        {
          ok: false,
          error: {
            code: ACCESS_DENIED,
            message: "Unauthenticated control requests are disallowed for this server configuration",
          },
        },
        403,
        corsHeaders
      );
    }
  }

  if (isStatus) {
    try {
      const status = await options.onStatus?.();
      return jsonResponse({
        ...status,
        ok: true,
        instanceId: options.instanceId,
        state: lifecycle.draining ? "draining" : "running",
        uptime: process.uptime(),
        version: options.serverVersion ?? ACTIONDOCK_VERSION,
      }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ ok: false, error: {
        code: SERVICE_ERROR, message: err instanceof Error ? err.message : String(err),
      } }, 500, corsHeaders);
    }
  }

  if (isRestart) {
    if (!options.onRestart) {
      return jsonResponse({ ok: false, error: {
        code: CAPABILITY_UNAVAILABLE, message: "Restart is unavailable. Stop the service and start it with the installed CLI.",
      } }, 501, corsHeaders);
    }
    if (lifecycle.draining || lifecycle.stopScheduled) {
      return jsonResponse({ ok: false, error: { code: SERVICE_CLOSED, message: "Server is stopping" } }, 503, corsHeaders);
    }
    const parsed = await readOptionalJsonBody(req, { maxBytes: options.maxBodyBytes });
    if (!parsed.ok) {
      const status = parsed.error instanceof RequestTooLargeError ? 413 : 400;
      return jsonResponse({ ok: false, error: { code: parsed.error.code, message: parsed.error.message } }, status, corsHeaders);
    }
    const { instanceId, expectedVersion, automatic = false } = parsed.body ?? {};
    if (instanceId !== options.instanceId || typeof instanceId !== "string" ||
        typeof expectedVersion !== "string" || !expectedVersion.trim() || typeof automatic !== "boolean") {
      return jsonResponse({ ok: false, error: {
        code: INVALID_ARGUMENT, message: "Restart requires the current instance ID, target CLI version and a valid mode",
      } }, 400, corsHeaders);
    }
    try {
      const plan = await options.onRestart({ instanceId, expectedVersion, automatic });
      afterHttpResponse(req, plan.activate);
      return jsonResponse({ ok: true, instanceId: plan.instanceId, deferred: plan.deferred }, 202, corsHeaders);
    } catch (err) {
      const code = err instanceof ActionDockError ? err.code : SERVICE_ERROR;
      const status = code === CAPABILITY_UNAVAILABLE ? 501 : code === STORAGE_BUSY ? 409
        : code === SERVICE_CLOSED ? 503 : 500;
      return jsonResponse({ ok: false, error: {
        code, message: err instanceof Error ? err.message : String(err),
      } }, status, corsHeaders);
    }
  }

  if (rawPathname === "/_control/reload") {
    if (lifecycle.draining) {
      return jsonResponse(
        { ok: false, error: { code: SERVICE_CLOSED, message: "Server is draining" } }, 503, corsHeaders
      );
    }
    if (!options.onReload) {
      return jsonResponse(
        {
          ok: false,
          error: {
            code: NOT_FOUND,
            message: "Reload control endpoint is not enabled on this server",
          },
        },
        404,
        corsHeaders
      );
    }

    const parsedBody = await readOptionalJsonBody(req, { maxBytes: options.maxBodyBytes });
    if (!parsedBody.ok) {
      const status = parsedBody.error instanceof RequestTooLargeError ? 413 : 400;
      return jsonResponse(
        {
          ok: false,
          error: {
            code: parsedBody.error.code,
            message: parsedBody.error.message,
          },
        },
        status,
        corsHeaders
      );
    }

    try {
      const payload =
        parsedBody.body && typeof parsedBody.body === "object" && !Array.isArray(parsedBody.body)
          ? (parsedBody.body as Record<string, unknown>)
          : undefined;
      const result = await options.onReload(payload);
      if (result && typeof result === "object" && !Array.isArray(result)) {
        return jsonResponse({ ok: true, ...result }, 200, corsHeaders);
      }
      return jsonResponse({ ok: true }, 200, corsHeaders);
    } catch (err: any) {
      return jsonResponse(
        {
          ok: false,
          error: {
            code: err?.code || SERVICE_ERROR,
            message: err?.message || String(err),
            ...(err?.details !== undefined ? { details: err.details } : {}),
          },
        },
        err?.code === CAPABILITY_UNAVAILABLE ? 501 : err?.code === INVALID_ARGUMENT ? 400 : 500,
        corsHeaders
      );
    }
  }

  // POST /_control/stop
  if (!options.onStop) {
    return jsonResponse(
      {
        ok: false,
        error: {
          code: NOT_FOUND,
          message: "Stop control endpoint is not enabled on this server",
        },
      },
      404,
      corsHeaders
    );
  }

  if (!lifecycle.stopScheduled) {
    lifecycle.stopScheduled = true;
    afterHttpResponse(req, () => {
      void Promise.resolve(options.onStop!()).catch((err) => {
        console.warn(
          `[ActionDockServer] Control stop callback failed: ${err instanceof Error ? err.message : String(err)}`
        );
      });
    });
  }

  return jsonResponse({ ok: true, stopping: true }, 200, corsHeaders);
}

/**
 * 组装服务端请求处理器：视图路由匹配、MCP 网关委托、鉴权拦截与业务路由分发。
 */
function createServerFetchHandler(deps: {
  options: ServerOptions;
  host: string;
  views: Map<string, NormalizedServerView>;
  defaultView: NormalizedServerView;
  projectRoot: string | null;
  customHome?: string;
  service: ActionDockService;
  enforceLoopbackProtection: boolean;
  managedMcp?: McpEndpointHandler;
  managedStreams: ManagedAccessStreams;
  lifecycle: { draining: boolean; stopScheduled: boolean };
}): (req: Request) => Promise<Response> {
  const {
    options,
    host,
    views,
    defaultView,
    projectRoot,
    customHome,
    service: serviceInstance,
    enforceLoopbackProtection,
    lifecycle,
    managedMcp,
    managedStreams,
  } = deps;

  const handleInnerRequest = async (req: Request): Promise<Response> => {
    const rawPathname = new URL(req.url).pathname;
    if (options.webHandler && (rawPathname === "/console" || rawPathname.startsWith("/console/"))) {
      return await options.webHandler(req) ?? jsonResponse({ ok: false, error: { code: NOT_FOUND, message: "Console route not found" } }, 404);
    }
    const origin = req.headers.get("origin");
    const corsHeaders = resolveCorsHeaders(origin, options.corsOrigins);

    // 回环防 DNS Rebinding 保护：监听回环地址时统一保护 REST 路由与 /mcp 端点
    if (enforceLoopbackProtection) {
      const loopbackCheck = validateLoopbackRequest(req, {
        corsOrigins: options.corsOrigins,
      });
      if (!loopbackCheck.ok) {
        return jsonResponse(
          {
            ok: false,
            error: {
              code: ACCESS_DENIED,
              message: loopbackCheck.message,
            },
          },
          loopbackCheck.status,
          corsHeaders
        );
      }
    }

    if (req.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders,
      });
    }

    // 0. 本机常驻服务运维控制路由（仅限根路径，不向 /views/:name 暴露）
    const controlResponse = await handleControlRoutes({
      req,
      rawPathname,
      host,
      corsHeaders,
      options,
      defaultView,
      views,
      lifecycle,
    });
    if (controlResponse) {
      return controlResponse;
    }

    let activeView = defaultView;
    let namedView: string | undefined;
    let effectivePathname: string;
    // 1. 检查是否为 /views/:viewName/... 命名空间路由
    const viewMatch = rawPathname.match(/^\/views\/([^/]+)(\/.*)?$/);
    if (viewMatch) {
      let viewName: string;
      try {
        viewName = decodeURIComponent(viewMatch[1]);
      } catch {
        return jsonResponse(
          {
            ok: false,
            error: {
              code: NOT_FOUND,
              message: `Invalid view name encoding: '${viewMatch[1]}'`,
            },
          },
          400,
          corsHeaders
        );
      }

      namedView = viewName;
      const matched = views.get(viewName);
      if (!options.managedAccess && !matched) {
        return jsonResponse(
          {
            ok: false,
            error: {
              code: NOT_FOUND,
              message: `View '${viewName}' not found`,
            },
          },
          404,
          corsHeaders
        );
      }
      if (matched) activeView = matched;

      // 规范化子路径，防范路径穿透与多斜杠混淆
      let rawEffective = viewMatch[2] || "/";
      if (!rawEffective.startsWith("/")) {
        rawEffective = "/" + rawEffective;
      }
      const normalizedPath = posix.normalize(rawEffective);
      effectivePathname = normalizedPath.startsWith("/") ? normalizedPath : "/" + normalizedPath;
    } else {
      // 根路径请求：智能根据 Bearer Token 匹配视图或回退默认视图（遍历全量视图以防范时序差异）
      effectivePathname = rawPathname;
      const clientToken = options.managedAccess ? null : extractBearerToken(req, options.allowQueryToken);
      if (clientToken) {
        const matchedByToken = matchViewByToken(clientToken, views.values());
        activeView = matchedByToken ?? defaultView;
      }
    }

    const access = options.managedAccess;
    let effectivePolicy = activeView.policy;
    let mcpEndpoint = activeView.mcpEndpointHandler;
    let enableMcp = activeView.enableMcp;
    let isAccessCurrent: (() => boolean) | undefined;
    if (access) {
      const rootHealth = rawPathname === "/health" && req.method === "GET";
      const controlToken = options.token?.trim();
      const isControl = Boolean(controlToken && verifyBearerToken(req, controlToken));
      const peer = getRequestPeerAddress(req);
      const isLocalControl = isControl && peer && isLoopbackHost(peer.replace(/^::ffff:/i, "")) && validateLoopbackRequest(req).ok;
      if (rootHealth && (!req.headers.has("authorization") || (isControl && !isLocalControl))) {
        return jsonResponse({ ok: true, status: "healthy", instanceId: options.instanceId }, 200, corsHeaders);
      }
      if (isControl) {
        if (!rootHealth || !isLocalControl) {
          return unauthorizedResponse(corsHeaders);
        }
        effectivePolicy = { token: controlToken };
        mcpEndpoint = managedMcp;
      } else {
        const resolved = extractBearerToken(req) ? access.resolve(req, namedView) : null;
        if (!resolved?.policy.identity || (namedView !== undefined && namedView !== resolved.policy.viewName)) {
          return unauthorizedResponse(corsHeaders);
        }
        const identity = Object.freeze({ ...resolved.policy.identity });
        effectivePolicy = {
          viewName: resolved.policy.viewName,
          tokenName: resolved.policy.tokenName,
          packageAllowlist: resolved.policy.packageAllowlist?.slice(),
          actionAllowlist: resolved.policy.actionAllowlist?.slice(),
          enableManagement: resolved.policy.enableManagement,
          identity,
        };
        enableMcp = resolved.enableMcp;
        mcpEndpoint = enableMcp ? managedMcp : undefined;
        isAccessCurrent = () => {
          const current = access.resolve(req, namedView);
          return current?.policy.viewName === effectivePolicy.viewName &&
            current?.enableMcp === enableMcp && sameManagedAccess(identity, current?.policy.identity);
        };
      }
    }

    let effectiveReq = req;
    if (viewMatch) {
      // 剥离 /views/:viewName 前缀后重构 URL 与 Request
      const rewrittenUrl = new URL(req.url);
      rewrittenUrl.pathname = effectivePathname;
      try {
        const init: RequestInit & { duplex?: "half" } = {
          method: req.method,
          headers: req.headers,
          signal: req.signal,
        };
        const hasExplicitBody =
          req.method !== "DELETE" ||
          req.headers.has("transfer-encoding") ||
          (req.headers.has("content-length") && req.headers.get("content-length")?.trim() !== "0");
        if (req.body && req.method !== "GET" && req.method !== "HEAD" && hasExplicitBody) {
          init.body = req.body;
          init.duplex = "half";
        }
        effectiveReq = new Request(rewrittenUrl.toString(), init);
      } catch {
        effectiveReq = req;
      }
    }

    const effectiveUrl = new URL(effectiveReq.url);
    effectiveUrl.pathname = effectivePathname;

    const ctx: RouteContext = {
      req: effectiveReq,
      url: effectiveUrl,
      pathname: effectivePathname,
      corsHeaders,
      projectRoot,
      customHome,
      service: serviceInstance!,
      options,
      activePolicy: effectivePolicy,
      viewPrefix: namedView !== undefined ? `/views/${encodeURIComponent(namedView)}` : undefined,
      draining: () => lifecycle.draining,
      mcpAvailable: Boolean(mcpEndpoint),
      isAccessCurrent,
      peerAddress: getRequestPeerAddress(req),
    };

    // 2. 健康检查路由（内部处理独立鉴权逻辑，使用 activePolicy.token）
    // mcpOnly 模式仅保留 /health，禁用 /api/v2/health
    if (!(options.mcpOnly && effectivePathname === "/api/v2/health")) {
      const healthResponse = await handleHealthRoute(ctx);
      if (healthResponse) {
        return healthResponse;
      }
    }

    // 3. MCP 统一网关端点（精确支持 /mcp、/mcp/flat、/mcp/gateway；其余 /mcp/* 路径交由 404 兜底）
    const mcpRoute = resolveMcpEndpointPath(effectivePathname);
    if (mcpRoute.matched) {
      if (enableMcp === false || options.enableMcp === false) {
        return jsonResponse(
          {
            ok: false,
            error: {
              code: NOT_FOUND,
              message: `MCP endpoint is disabled for view '${effectivePolicy.viewName ?? "default"}'`,
            },
          },
          404,
          corsHeaders
        );
      }
      if (mcpEndpoint) {
        const routeContext = mcpRoute.exposure ? { exposure: mcpRoute.exposure } : undefined;
        const mcpRes = await mcpEndpoint(effectiveReq, isAccessCurrent ? {
          ...routeContext,
          viewName: effectivePolicy.viewName,
          policy: effectivePolicy,
          isAccessCurrent,
        } : routeContext);
        if (mcpRes) return mcpRes;
      }
    }

    // 4. API 认证鉴权拦截（基于当前生效策略中的 Token）
    if (!access && !verifyBearerToken(effectiveReq, effectivePolicy.token, options)) {
      return unauthorizedResponse(corsHeaders);
    }

    // 5. 业务领域路由分发（mcpOnly 模式下关闭全部 /api/v2/* REST 路由，直接落入 404）
    if (!options.mcpOnly) {
      if (!lifecycle.draining && isCatalogRequest(effectivePathname)) await options.beforeDispatch?.();
      if (isAccessCurrent && !isAccessCurrent()) return unauthorizedResponse(corsHeaders);
      const routeResponse =
        (await handleInfoRoute(ctx)) ||
        (await handleDoctorRoute(ctx)) ||
        (await handleActionsRoutes(ctx)) ||
        (await handlePlaybooksRoutes(ctx)) ||
        (await handleRunsRoutes(ctx)) ||
        (await handleStateRoutes(ctx)) ||
        (await handleConfigRoutes(ctx));

      if (routeResponse) {
        return effectivePolicy.identity && isAccessCurrent
          ? managedStreams.track(routeResponse, effectivePolicy.identity, isAccessCurrent, req.signal)
          : routeResponse;
      }
    }

    // 6. 404 路由兜底
    return jsonResponse(
      {
        ok: false,
        error: {
          code: NOT_FOUND,
          message: `Route not found: ${req.method} ${rawPathname}`,
        },
      },
      404,
      corsHeaders
    );
  };

  return async (req: Request): Promise<Response> => {
    const pathname = new URL(req.url).pathname.replace(/^\/views\/[^/]+(?=\/)/, "");
    const isProbe = req.method === "GET" &&
      ["/health", "/api/v2/health", "/ready", "/_control/status"].includes(pathname);
    const idleTracker = isProbe ? undefined : options.idleTracker;
    const releaseRequest = idleTracker?.acquireRequest();
    const startedAt = performance.now();
    let status = 500;
    let handedOffToStream = false;
    try {
      const response = await handleInnerRequest(req);
      status = response.status;
      if (idleTracker && isStreamingResponse(response)) {
        const releaseStream = idleTracker.acquireStream();
        handedOffToStream = true;
        releaseRequest?.();
        return trackStreamingResponse(response, req, releaseStream);
      }
      return response;
    } finally {
      if (!handedOffToStream) releaseRequest?.();
      if (options.onRequestComplete) {
        try {
          options.onRequestComplete({ method: req.method, status, durationMs: performance.now() - startedAt });
        } catch (err) {
          console.warn(`[ActionDockServer] Request logging failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  };
}

function unauthorizedResponse(corsHeaders: Record<string, string>): Response {
  return jsonResponse({ ok: false, error: { code: UNAUTHORIZED, message: "Invalid or missing Bearer token" } }, 401, corsHeaders);
}

function isCatalogRequest(pathname: string): boolean {
  const subpath = pathname.replace(/^\/api\/v2(?=\/)/, "");
  return /^\/(?:actions|info|packages|playbooks)(?:\/|$)/.test(subpath);
}

/**
 * 组装最终服务端实例句柄：端口、URL、后台清理定时器与停机流程。
 */
async function assembleServerInstance(deps: {
  options: ServerOptions;
  host: string;
  port: number;
  service: ActionDockService;
  httpServer: CoreHttpServerInstance;
  beginDrain: () => Promise<void>;
  managedStreams: ManagedAccessStreams;
}): Promise<ActionDockServerInstance> {
  const { options, host, port, service: serviceInstance } = deps;
  const server = deps.httpServer;
  if (server.ready) {
    await server.ready;
  }

  const actualHost = host === "0.0.0.0" ? "127.0.0.1" : host;
  const protocol = options.tls ? "https" : "http";

  // 启动后台运行记录定期自动清理巡检定时器（默认 1 小时巡检一次）
  const runsCleanupIntervalMs = 3600_000;
  let runsCleanupTimer: ReturnType<typeof setInterval> | undefined;
  if (serviceInstance.runs?.cleanExpired) {
    runsCleanupTimer = setInterval(() => {
      serviceInstance?.runs?.cleanExpired?.().catch((err) => {
        console.warn(
          `[ActionDockServer] Periodic runs cleanup failed: ${err instanceof Error ? err.message : String(err)}`
        );
      });
    }, runsCleanupIntervalMs);
    runsCleanupTimer.unref();
  }

  let stopPromise: Promise<void> | undefined;
  const instance: ActionDockServerInstance = {
    revokeManagedAccess: (filter) => deps.managedStreams.revoke(filter),
    get port() {
      return server.port ?? port;
    },
    set port(val: number) {
      server.port = val;
    },
    service: serviceInstance,
    get url() {
      return `${protocol}://${formatHostForUrl(actualHost)}:${this.port}`;
    },
    ready: Promise.resolve(),
    stop: async (stopOptions?: { graceMs?: number }) => {
      if (stopPromise) return stopPromise;
      const graceMs = stopOptions?.graceMs ?? 5_000;
      if (!Number.isSafeInteger(graceMs) || graceMs < 0 || graceMs > 2_147_483_647) {
        throw new ActionDockError(INVALID_ARGUMENT, "Shutdown grace must be an integer from 0 through 2147483647 ms");
      }
      stopPromise = (async () => {
        clearInterval(runsCleanupTimer);
        options.idleTracker?.dispose();
        const deadline = performance.now() + graceMs;
        const errors: unknown[] = [];
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const drained = deps.beginDrain();
          if (graceMs > 0) {
            await Promise.race([
              drained,
              new Promise<void>((resolve) => { timer = setTimeout(resolve, graceMs); timer.unref(); }),
            ]);
          } else {
            void drained.catch((err) => console.warn("[ActionDockServer] Drain failed", err));
          }
        } catch (err) {
          errors.push(err);
        } finally {
          clearTimeout(timer);
        }
        const remaining = Math.max(0, Math.ceil(deadline - performance.now()));
        for (const close of [
          () => server.stop(true, remaining),
          () => options.onClose?.(),
          () => serviceInstance.close?.(stopOptions),
        ]) {
          try {
            await close();
          } catch (err) {
            errors.push(err);
          }
        }
        if (errors.length) throw new AggregateError(errors, "Failed to close ActionDock server");
      })();
      return stopPromise;
    },
  };

  return instance;
}
