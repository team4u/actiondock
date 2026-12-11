import { ACCESS_DENIED, ACTIONDOCK_VERSION, ActionDockError, UNAUTHORIZED } from "@actiondock/core";
import {
  createMcpEndpointHandler,
  formatHostForUrl,
  isLoopbackHost,
  launchHttpServer,
  resolveCorsHeaders,
  validateLoopbackRequest,
  verifyBearerToken,
  type McpDelegateContext,
} from "@actiondock/core/server";
import {
  createMcpHandler,
  InMemoryServerEventBus,
  isJsonContentType,
  isLegacyRequest,
  type AuthInfo,
  type McpHttpHandler,
  type PerRequestResponseMode,
  type ServerEventBus,
  type ServerNotifier,
} from "@modelcontextprotocol/server";
import {
  createActionDockMcpServer,
  resolveService,
  type ActionDockMcpServer,
} from "./adapter";
import {
  DEFAULT_LEGACY_KEEP_ALIVE_MS,
  LegacyMcpSessionPool,
} from "./session-pool";
import type { ActionDockMcpHttpOptions, ActionDockMcpHttpServerInstance } from "./types";

/**
 * 双代次 HTTP MCP 处理器配置选项。
 */
export interface DualEraMcpHttpHandlerOptions {
  /** 按视图名称与协议时代创建独立 ActionDockMcpServer 的工厂函数 */
  serverFactory: (context: {
    viewName: string;
    era: "modern" | "legacy";
    authInfo?: AuthInfo;
  }) => Promise<ActionDockMcpServer>;
  /** 可选共享事件总线（缺省自动创建单个 InMemoryServerEventBus 供双代次共享） */
  bus?: ServerEventBus;
  /** 2026 现代协议响应形态（默认 "auto"） */
  responseMode?: PerRequestResponseMode;
  /** SSE 保活心跳间隔（默认 15000ms） */
  keepAliveMs?: number;
  /** 2025 有状态会话空闲超时（默认 30 分钟） */
  idleTimeoutMs?: number;
  /** 2025 有状态会话最大并发上限（默认 256） */
  maxSessions?: number;
  /** 2026 subscriptions/listen 最大订阅流上限 */
  maxSubscriptions?: number;
  /** 可注入时钟（测试用） */
  now?: () => number;
  /** 错误上报回调 */
  onerror?: (error: Error) => void;
}

/**
 * 双代次 HTTP MCP 处理器实例。
 */
export interface DualEraMcpHttpHandler {
  /** 统一入口：复用单次解析后的 parsedBody 与 viewName 分流至 2026 modern 或 2025 legacy */
  fetch: (
    req: Request,
    context?: McpDelegateContext & { authInfo?: AuthInfo }
  ) => Promise<Response>;
  /** 两条协议分支共享的唯一事件总线 */
  bus: ServerEventBus;
  /** 统一目录变更广播门面（同时推送 2026 订阅流并触发 2025 活跃会话全量句柄对账） */
  notify: ServerNotifier;
  /** 2025 有状态会话池实例 */
  sessionPool: LegacyMcpSessionPool;
  /** 关闭全部 2026 在途交换与 2025 活跃会话 */
  close: () => Promise<void>;
}

function jsonRpcErrorResponse(
  status: number,
  code: number,
  message: string,
  corsHeaders?: Record<string, string>
): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code, message },
      id: null,
    }),
    {
      status,
      headers: {
        "Content-Type": "application/json",
        ...(corsHeaders ?? {}),
      },
    }
  );
}

/**
 * 创建双代次 HTTP MCP 路由器。
 *
 * - 共享同一 InMemoryServerEventBus 实例；
 * - 使用 SDK 原生 isLegacyRequest(req, parsedBody) 执行协议时代分流，消除重复解析与 clone；
 * - modern 分支委托 createMcpHandler(..., { legacy: "reject", bus, responseMode: "auto", keepAliveMs: 15000 })；
 * - legacy 分支委托强绑定 viewName 的 WebStandardStreamableHTTPServerTransport 有状态会话池。
 */
export function createDualEraMcpHttpHandler(
  options: DualEraMcpHttpHandlerOptions
): DualEraMcpHttpHandler {
  const bus: ServerEventBus =
    options.bus ?? new InMemoryServerEventBus(options.onerror);
  const keepAliveMs = options.keepAliveMs ?? DEFAULT_LEGACY_KEEP_ALIVE_MS;
  const responseMode = options.responseMode ?? "auto";

  const modernHandlers = new Map<string, McpHttpHandler>();

  const getModernHandler = (viewName: string): McpHttpHandler => {
    let existing = modernHandlers.get(viewName);
    if (!existing) {
      existing = createMcpHandler(
        (mcpCtx) =>
          options.serverFactory({
            viewName,
            era: "modern",
            authInfo: mcpCtx.authInfo,
          }),
        {
          legacy: "reject",
          bus,
          responseMode,
          keepAliveMs,
          maxSubscriptions: options.maxSubscriptions,
          onerror: options.onerror,
        }
      );
      modernHandlers.set(viewName, existing);
    }
    return existing;
  };

  const sessionPool = new LegacyMcpSessionPool({
    serverFactory: (viewName) =>
      options.serverFactory({
        viewName,
        era: "legacy",
      }),
    bus,
    idleTimeoutMs: options.idleTimeoutMs,
    maxSessions: options.maxSessions,
    keepAliveMs,
    now: options.now,
    onerror: options.onerror,
  });

  const notify: ServerNotifier = {
    toolsChanged: () => bus.publish({ kind: "tools_list_changed" }),
    promptsChanged: () => bus.publish({ kind: "prompts_list_changed" }),
    resourcesChanged: () => bus.publish({ kind: "resources_list_changed" }),
    resourceUpdated: (uri: string) =>
      bus.publish({ kind: "resource_updated", uri }),
  };

  const fetch = async (
    req: Request,
    context?: McpDelegateContext & { authInfo?: AuthInfo }
  ): Promise<Response> => {
    const viewName = context?.viewName ?? "default";
    const parsedBody = context?.parsedBody;
    const authInfo = context?.authInfo;

    // 遵循 SDK isLegacyRequest 契约：在分流前统一校验 POST 的 Content-Type（415）
    if (req.method === "POST" && !isJsonContentType(req.headers.get("content-type"))) {
      return jsonRpcErrorResponse(
        415,
        -32000,
        "Unsupported Media Type: Content-Type must be application/json"
      );
    }

    const legacy = await isLegacyRequest(req, parsedBody);
    if (legacy) {
      return sessionPool.handleRequest(req, {
        viewName,
        parsedBody,
        authInfo,
      });
    }

    const modern = getModernHandler(viewName);
    return modern.fetch(req, {
      parsedBody,
      authInfo,
    });
  };

  const close = async (): Promise<void> => {
    const errors: unknown[] = [];
    try {
      await sessionPool.close();
    } catch (err) {
      errors.push(err);
    }
    for (const handler of modernHandlers.values()) {
      try {
        await handler.close();
      } catch (err) {
        errors.push(err);
      }
    }
    modernHandlers.clear();
    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, "Failed to close dual-era MCP HTTP handler");
    }
  };

  return {
    fetch,
    bus,
    notify,
    sessionPool,
    close,
  };
}

/**
 * Starts an ActionDock MCP server over dual-era bidirectional HTTP transport.
 */
export function startMcpHttpServer(
  options: ActionDockMcpHttpOptions = {}
): Promise<ActionDockMcpHttpServerInstance> {
  const hostInstance =
    typeof options.host === "object" && options.host !== null
      ? options.host
      : undefined;
  const hostString =
    typeof options.host === "string" ? options.host : "127.0.0.1";
  const port = options.port ?? 5178;
  const host = hostString;
  const token = options.token;

  if (options.allowInsecureHttp === true) {
    process.stderr.write(
      "[MCP HTTP Warning] allowInsecureHttp has no effect on the server side and is deprecated; it only applies to remote ActionDock clients.\n"
    );
  }

  // Non-loopback address requires token authentication by default
  if (!isLoopbackHost(host) && !token && !options.allowInsecureNoAuth) {
    throw new ActionDockError(
      ACCESS_DENIED,
      "Authentication token is required when binding to a non-loopback address. Use --allow-insecure-no-auth to override."
    );
  }

  const enforceLoopbackProtection =
    options.enforceLoopbackProtection ?? isLoopbackHost(host);

  return (async () => {
    const resolvedHost =
      hostInstance ?? (typeof options.host === "object" ? options.host : undefined);
    const { service } = await resolveService({
      ...options,
      host: resolvedHost,
    });

    const dualEra = createDualEraMcpHttpHandler({
      serverFactory: ({ era }) =>
        createActionDockMcpServer({
          ...options,
          host: resolvedHost,
          service,
          protocolEra: era,
        }),
      bus: options.bus,
      responseMode: options.responseMode,
      keepAliveMs: options.keepAliveMs,
      idleTimeoutMs: options.idleTimeoutMs,
      maxSessions: options.maxSessions,
      maxSubscriptions: options.maxSubscriptions,
      onerror: (err) => {
        process.stderr.write(`[MCP HTTP Error] ${err?.message || String(err)}\n`);
      },
    });

    const unauthorizedJsonRpcResponse = (
      corsHeaders: Record<string, string>
    ): Response =>
      jsonRpcErrorResponse(
        401,
        -32000,
        "Unauthorized: Invalid or missing Bearer token",
        corsHeaders
      );

    const forbiddenJsonRpcResponse = (
      reason: { code: string; message: string },
      corsHeaders: Record<string, string>
    ): Response =>
      jsonRpcErrorResponse(403, -32003, `Forbidden: ${reason.message}`, corsHeaders);

    const mcpEndpoint = createMcpEndpointHandler(
      (req, context) => dualEra.fetch(req, context),
      {
        token,
        allowQueryToken: options.allowQueryToken === true,
        corsOrigins: options.corsOrigins,
        maxBodyBytes: options.maxBodyBytes,
        corsApplyMode: "merge",
        enforceLoopbackProtection,
        viewName: "default",
        unauthorizedResponse: unauthorizedJsonRpcResponse,
        forbiddenResponse: forbiddenJsonRpcResponse,
      }
    );

    const server = await launchHttpServer(
      port,
      host,
      async (req) => {
        const origin = req.headers.get("origin");
        const corsHeaders = resolveCorsHeaders(origin, options.corsOrigins);

        // 回环防 DNS Rebinding 保护（复用 @actiondock/core/server 零依赖校验单一事实源）
        if (enforceLoopbackProtection) {
          const loopbackCheck = validateLoopbackRequest(req, {
            corsOrigins: options.corsOrigins,
          });
          if (!loopbackCheck.ok) {
            return forbiddenJsonRpcResponse(loopbackCheck, corsHeaders);
          }
        }

        if (req.method === "OPTIONS") {
          return new Response(null, {
            status: 204,
            headers: corsHeaders,
          });
        }

        const url = new URL(req.url);
        const pathname = url.pathname;
        const verifyOptions = { allowQueryToken: options.allowQueryToken === true };

        // 健康检查路由
        if (pathname === "/health") {
          if (!verifyBearerToken(req, token, verifyOptions)) {
            return new Response(
              JSON.stringify({
                ok: false,
                error: {
                  code: UNAUTHORIZED,
                  message: "Invalid or missing Bearer token",
                },
              }),
              {
                status: 401,
                headers: {
                  "Content-Type": "application/json",
                  ...corsHeaders,
                },
              }
            );
          }
          return new Response(
            JSON.stringify({
              status: "ok",
              protocol: "mcp",
              version: ACTIONDOCK_VERSION,
              timestamp: new Date().toISOString(),
            }),
            {
              status: 200,
              headers: {
                "Content-Type": "application/json",
                ...corsHeaders,
              },
            }
          );
        }

        // 委托双代次 MCP 端点（/mcp 与 / 双路径）
        if (pathname === "/mcp" || pathname === "/") {
          return (await mcpEndpoint(req))!;
        }

        // 其余路径统一鉴权拦截：未认证访问任意未知路径返回 401 而非 404
        if (!verifyBearerToken(req, token, verifyOptions)) {
          return unauthorizedJsonRpcResponse(corsHeaders);
        }

        return new Response(
          JSON.stringify({
            error: "Not Found",
          }),
          {
            status: 404,
            headers: {
              "Content-Type": "application/json",
              ...corsHeaders,
            },
          }
        );
      },
      options.tls
    );

    if (server.ready) {
      await server.ready;
    }

    const actualHost = host === "0.0.0.0" ? "127.0.0.1" : host;
    const protocol = options.tls ? "https" : "http";
    const url = `${protocol}://${formatHostForUrl(actualHost)}:${server.port}`;

    return {
      port: server.port ?? port,
      host,
      url,
      service,
      bus: dualEra.bus,
      notify: dualEra.notify,
      stop: async () => {
        const errors: unknown[] = [];
        try {
          await dualEra.close();
        } catch (err) {
          errors.push(err);
        }
        try {
          await server.stop(true);
        } catch (err) {
          errors.push(err);
        }
        try {
          await service.close();
        } catch (err) {
          errors.push(err);
        }
        if (errors.length === 1) {
          throw errors[0];
        }
        if (errors.length > 1) {
          throw new AggregateError(
            errors,
            "Failed to stop MCP HTTP server and service"
          );
        }
      },
    };
  })();
}
