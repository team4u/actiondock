import type { EffectiveServerPolicy } from "./types";
import { ACCESS_DENIED, REQUEST_TOO_LARGE, UNAUTHORIZED } from "../errors";
import { jsonResponse } from "./routes/common";
import { DEFAULT_MAX_BODY_BYTES, readBodyWithLimit, RequestTooLargeError } from "./body";
import { resolveCorsHeaders, validateLoopbackRequest, verifyBearerToken } from "./security";

/**
 * 由 MCP 端点子路径显式指定的工具暴露模式。
 */
export type McpRouteExposure = "flat" | "gateway";

/**
 * 传递给 MCP 委托处理器的请求上下文。
 */
export interface McpDelegateContext {
  /** 当前请求通过鉴权后的策略快照。 */
  policy?: EffectiveServerPolicy;
  /** 复核受管身份及版本，在请求体读取与执行准备后调用。 */
  isAccessCurrent?: () => boolean;
  /** 当前请求所属视图名称（多视图服务端传入） */
  viewName?: string;
  /** 由路由路径（/mcp/flat 或 /mcp/gateway）显式指定的工具暴露模式；/mcp 根端点时省略 */
  exposure?: McpRouteExposure;
  /** 有界读取阶段单次解析得到的 JSON 请求体（无体或非合法 JSON 时为 undefined） */
  parsedBody?: unknown;
}

/**
 * 解析规范化后的 MCP 端点子路径（已剥离 /views/:name 前缀）：
 * - `/mcp`（或 `/mcp/`）匹配默认暴露模式（exposure 为 undefined）
 * - `/mcp/flat`（或 `/mcp/flat/`）匹配 flat 暴露模式
 * - `/mcp/gateway`（或 `/mcp/gateway/`）匹配 gateway 暴露模式
 * - 其余路径返回未匹配，由外层路由统一回落 404
 */
export function resolveMcpEndpointPath(
  pathname: string
): { matched: true; exposure?: McpRouteExposure } | { matched: false } {
  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  if (normalized === "/mcp") {
    return { matched: true };
  }
  if (normalized === "/mcp/flat") {
    return { matched: true, exposure: "flat" };
  }
  if (normalized === "/mcp/gateway") {
    return { matched: true, exposure: "gateway" };
  }
  return { matched: false };
}

/**
 * 共享 MCP 端点处理器工厂配置选项。
 *
 * 覆盖 core 网关与 mcp 独立 HTTP 服务双方共同消费的配置面：
 * - token 与 allowQueryToken 决定 Bearer 鉴权（含查询参数放行开关）；
 * - corsOrigins 决定跨域响应头解析；
 * - maxBodyBytes 决定请求体有界读取上限（防 DoS）；
 * - corsApplyMode 决定 MCP 响应的 CORS 头部应用方式；
 * - enforceLoopbackProtection 决定是否启用回环 Host/Origin 防 DNS Rebinding 校验；
 * - viewName 绑定当前端点的视图标识，供有状态会话隔离使用。
 */
export interface McpEndpointHandlerOptions {
  /** 服务端预期的 Bearer Token（未配置时默认放行） */
  token?: string;
  /** 是否允许通过 URL 查询参数携带 Token（默认 false） */
  allowQueryToken?: boolean;
  /** 允许跨域请求的 CORS Origin 白名单列表 */
  corsOrigins?: string[];
  /** 最大允许的请求体字节限制（默认 1 MiB，防 DoS） */
  maxBodyBytes?: number;
  /** MCP 响应的 CORS 头部应用模式（默认 inherit 透传响应原头部） */
  corsApplyMode?: McpCorsApplyMode;
  /** 是否启用回环 Host/Origin 防 DNS Rebinding 校验（默认 false，回环监听时应开启） */
  enforceLoopbackProtection?: boolean;
  /** 当前 MCP 端点绑定的视图名称 */
  viewName?: string;
  /** 回环校验失败响应构造（默认产出 core 网关标准 403 JSON） */
  forbiddenResponse?: (
    reason: { code: string; message: string },
    corsHeaders: Record<string, string>
  ) => Response;
}

/**
 * MCP 委托处理器契约。
 * 接收经限流重建后的标准 Request 及可选上下文（viewName、单次解析后的 parsedBody），
 * 返回 MCP 协议响应；返回 null / undefined 表示委托方未处理，交回调用方继续后续路由。
 */
export type McpDelegateHandler = (
  req: Request,
  context?: McpDelegateContext
) => Promise<Response | null | undefined> | Response | null | undefined;

/**
 * 构造 MCP 响应的 CORS 头部回写规则。
 * - inherit：透传 MCP 响应自身头部（core 网关行为）；
 * - merge：将解析出的 CORS 头部合并覆盖到 MCP 响应（mcp 独立服务行为）。
 */
export type McpCorsApplyMode = "inherit" | "merge";

/**
 * 构造 413 Payload Too Large JSON 响应。
 */
function requestTooLargeResponse(corsHeaders: Record<string, string>): Response {
  return jsonResponse(
    {
      ok: false,
      error: {
        code: REQUEST_TOO_LARGE,
        message: "Request body exceeds maximum allowed size",
      },
    },
    413,
    corsHeaders
  );
}

/**
 * 判断 Content-Type 是否为 JSON 媒体类型（application/json 或 *+json）。
 */
function isJsonMediaType(contentType: string | null): boolean {
  if (!contentType) return false;
  const mediaType = contentType.split(";")[0]?.trim().toLowerCase();
  return mediaType === "application/json" || Boolean(mediaType?.endsWith("+json"));
}

/**
 * 判断 DELETE 请求是否携带显式请求体（无 Content-Length 或 Content-Length 为 0 且无 Transfer-Encoding 时视为无请求体）。
 */
function isBodylessDeleteRequest(req: Request): boolean {
  if (req.method !== "DELETE") return false;
  if (!req.body) return true;
  if (req.headers.has("transfer-encoding")) return false;
  const contentLength = req.headers.get("content-length")?.trim();
  return !contentLength || contentLength === "0";
}

/**
 * 有界读取请求体，单次解析 JSON 请求体，并重建兼容的 Request。
 *
 * 读取与超限判定统一复用 body 域的 readBodyWithLimit 单一事实源；
 * 超限时返回 null 表示应回退 413 响应，由调用方构造错误响应。
 * 空请求体保持 body 为 undefined，与 core 网关历史行为逐字节一致。
 */
async function rebuildRequestWithLimitAndParse(
  req: Request,
  maxBytes: number
): Promise<{ request: Request; parsedBody?: unknown } | null> {
  let merged: Uint8Array;
  try {
    merged = await readBodyWithLimit(req, { maxBytes });
  } catch (err) {
    if (err instanceof RequestTooLargeError) {
      return null;
    }
    throw err;
  }

  let parsedBody: unknown;
  if (merged.byteLength > 0 && isJsonMediaType(req.headers.get("content-type"))) {
    try {
      const text = new TextDecoder().decode(merged);
      parsedBody = JSON.parse(text);
    } catch {
      // 非法 JSON 留给下游 MCP 处理器输出标准 JSON-RPC -32700 Parse Error
      parsedBody = undefined;
    }
  }

  const bodyInit =
    merged.byteLength > 0 ? new Blob([merged as unknown as BlobPart]) : undefined;
  const request = new Request(req.url, {
    method: req.method,
    headers: req.headers,
    body: bodyInit,
    signal: req.signal,
  });

  return { request, parsedBody };
}

/**
 * 按指定模式为 MCP 响应附加 CORS 头部。
 *
 * @param response MCP 委托处理器返回的原始响应
 * @param corsHeaders 本次请求解析出的 CORS 响应头
 * @param mode CORS 头部应用模式（默认 inherit 透传）
 */
function applyCorsToResponse(
  response: Response,
  corsHeaders: Record<string, string>,
  mode: McpCorsApplyMode
): Response {
  if (mode !== "merge" || Object.keys(corsHeaders).length === 0) {
    return response;
  }
  const newHeaders = new Headers(response.headers);
  for (const [k, v] of Object.entries(corsHeaders)) {
    newHeaders.set(k, String(v));
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: newHeaders,
  });
}

/**
 * 共享 MCP 端点处理器契约。
 *
 * 返回 Response 表示已完整处理；返回 null / undefined 表示委托方未处理，
 * 交回调用方继续后续路由分发。
 */
export type McpEndpointHandler = (
  req: Request,
  routeContext?: Omit<McpDelegateContext, "parsedBody">
) => Promise<Response | null | undefined>;

/**
 * 构造可复用的 MCP 端点处理器。
 *
 * 统一承载 core 网关端点与 mcp 独立 HTTP 服务共同遵循的请求处理子序列：
 * verifyBearerToken 鉴权（401 标准 JSON）→ readBodyWithLimit 有界读取
 * （413 处理）→ 委托 MCP 处理器 → 按 corsApplyMode 应用 CORS 头部。
 *
 * CORS 头部解析与 OPTIONS 预检由外层路由分发统一承担（两端点在健康检查、
 * 全局鉴权等前置路由上存在形态差异，不宜在此收敛）；本处理器聚焦 MCP
 * 端点自身的鉴权与请求体防护序列。
 *
 * 鉴权失败响应默认产出 core 网关标准错误形态；需要 JSON-RPC 错误形态的
 * 调用方（如 mcp 独立服务）可通过 unauthorizedResponse 定制。
 *
 * @param delegate MCP 委托处理器（接收限流重建后的 Request）
 * @param options 端点配置选项
 */
export function createMcpEndpointHandler(
  delegate: McpDelegateHandler,
  options: McpEndpointHandlerOptions & {
    /** 鉴权失败响应构造（默认产出 core 网关标准 401 JSON） */
    unauthorizedResponse?: (corsHeaders: Record<string, string>) => Response;
  } = {}
): McpEndpointHandler {
  const {
    token,
    allowQueryToken = false,
    corsOrigins,
    maxBodyBytes,
    enforceLoopbackProtection = false,
    viewName,
    unauthorizedResponse,
    forbiddenResponse,
  } = options;
  const maxBytes = maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const verifyOptions = { allowQueryToken: allowQueryToken === true };

  return async (
    req: Request,
    routeContext?: Omit<McpDelegateContext, "parsedBody">
  ): Promise<Response | null | undefined> => {
    const origin = req.headers.get("origin");
    const corsHeaders = resolveCorsHeaders(origin, corsOrigins);

    // 回环 Host/Origin 防 DNS Rebinding 校验（回环监听时启用）
    if (enforceLoopbackProtection) {
      const loopbackCheck = validateLoopbackRequest(req, { corsOrigins });
      if (!loopbackCheck.ok) {
        return (
          forbiddenResponse?.(
            { code: loopbackCheck.code, message: loopbackCheck.message },
            corsHeaders
          ) ??
          jsonResponse(
            {
              ok: false,
              error: {
                code: ACCESS_DENIED,
                message: loopbackCheck.message,
              },
            },
            loopbackCheck.status,
            corsHeaders
          )
        );
      }
    }

    // Bearer Token 鉴权拦截（强制校验 allowQueryToken === true 才允许查询参数令牌）
    if (!verifyBearerToken(req, token, verifyOptions)) {
      return (
        unauthorizedResponse?.(corsHeaders) ??
        jsonResponse(
          {
            ok: false,
            error: {
              code: UNAUTHORIZED,
              message: "Invalid or missing Bearer token",
            },
          },
          401,
          corsHeaders
        )
      );
    }

    // 请求体体积限制保护与 JSON 单次解析（放行无请求体的 GET、HEAD 与 DELETE）
    let mcpReq = req;
    let parsedBody: unknown;
    const isBodylessMethod =
      req.method === "GET" || req.method === "HEAD" || isBodylessDeleteRequest(req);
    if (!isBodylessMethod && req.body) {
      const rebuilt = await rebuildRequestWithLimitAndParse(req, maxBytes);
      if (!rebuilt) {
        return requestTooLargeResponse(corsHeaders);
      }
      mcpReq = rebuilt.request;
      parsedBody = rebuilt.parsedBody;
    }

    let exposure = routeContext?.exposure;
    if (exposure === undefined) {
      try {
        const parsedRoute = resolveMcpEndpointPath(new URL(req.url).pathname);
        if (parsedRoute.matched) {
          exposure = parsedRoute.exposure;
        }
      } catch {
        // 忽略非标准 URL 解析失败，保持 exposure 为 undefined
      }
    }

    const delegateContext: McpDelegateContext = {
      ...(viewName !== undefined ? { viewName } : {}),
      ...routeContext,
      ...(exposure !== undefined ? { exposure } : {}),
      ...(parsedBody !== undefined ? { parsedBody } : {}),
    };
    const mcpRes = await delegate(mcpReq, delegateContext);
    if (mcpRes) {
      return applyCorsToResponse(mcpRes, corsHeaders, options.corsApplyMode ?? "inherit");
    }
    return mcpRes;
  };
}
