import { ActionDockError, INSECURE_TRANSPORT } from "../errors";
import { sanitizeStringWithToken } from "../security/sanitize";
import { type Clock, SystemClock } from "../storage/clock";
import {
  applyTransportOptions,
  assertSecureTransport,
  buildHeaders,
  fetchRemoteRoute,
  normalizeServerUrl,
  type RemoteClientRequestOptions,
} from "./transport";

const defaultClock: Clock = new SystemClock();

export interface RemoteHealthResult {
  /** 健康检查及请求的动作清单检查是否通过 */
  ok: boolean;
  /** 已收到有效且通过鉴权的健康响应 */
  alive?: boolean;
  status?: string;
  version?: string;
  uptime?: number;
  /** 当前视图发布的协议能力，旧版服务可省略 */
  capabilities?: { rest: boolean; mcp: boolean };
  /** 当前视图可见动作数量，纯 MCP 返回 null，未检查时省略 */
  actionCount?: number | null;
  /** 健康端点往返延迟（毫秒） */
  latencyMs: number;
  error?: string;
}

export interface CheckRemoteHealthOptions extends RemoteClientRequestOptions {
  clock?: Clock;
  /** 同时确认当前视图的动作清单或已声明的纯 MCP 能力 */
  checkActionAccess?: boolean;
}

/** 在同一超时预算内探测服务存活，并按需校验当前视图的只读清单。 */
export async function checkRemoteHealth(
  serverUrl: string,
  token?: string,
  timeoutMs: number = 5000,
  options?: CheckRemoteHealthOptions
): Promise<RemoteHealthResult> {
  const clock = options?.clock ?? defaultClock;
  const startTime = clock.monotonic();
  const elapsed = () => Math.round(clock.monotonic() - startTime);
  let health: RemoteHealthResult | undefined;
  let stage = "Health check";
  const failure = (error: string): RemoteHealthResult => ({
    ...health,
    latencyMs: health?.latencyMs ?? elapsed(),
    ok: false,
    error,
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const signal = options?.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;

  try {
    const url = URL.parse(normalizeServerUrl(serverUrl));
    if (!url || url.username || url.password || url.search || url.hash) {
      return failure("Use a valid server URL without embedded credentials, query parameters or fragments");
    }
    const base = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
    assertSecureTransport(base, token, options);

    const fetchInit: RequestInit & { dispatcher?: unknown } = {
      method: "GET",
      headers: buildHeaders(token),
      redirect: "manual",
      signal,
    };
    applyTransportOptions(fetchInit, options);
    let res = await fetchRemoteRoute(base, "/health", fetchInit);
    if (res.status === 404) {
      // 旧的代理配置可能只暴露版本化健康端点。
      await res.body?.cancel();
      res = await fetchRemoteRoute(base, "/api/v2/health", fetchInit);
    }
    const latencyMs = elapsed();
    if (!res.ok) {
      await res.body?.cancel();
      return failure(`Health check failed (HTTP ${res.status}). Verify the profile URL, view and authentication.`);
    }

    const data = await res.json();
    if (data?.ok !== true || (data.status !== "healthy" && data.status !== "ok")) {
      return failure("Health check did not return a healthy ActionDock response. Verify the profile target.");
    }
    health = {
      ok: true,
      alive: true,
      status: data.status,
      version: typeof data.version === "string" ? sanitizeStringWithToken(data.version, token?.trim()) : undefined,
      uptime: typeof data.uptime === "number" && Number.isFinite(data.uptime) ? data.uptime : undefined,
      latencyMs,
    };
    if (data.capabilities !== undefined) {
      const { rest, mcp } = data.capabilities ?? {};
      if (typeof rest !== "boolean" || typeof mcp !== "boolean") {
        return failure("Health check returned invalid capability metadata. Verify the ActionDock server version.");
      }
      health.capabilities = { rest, mcp };
    }
    const capabilities = health.capabilities;
    if (!options?.checkActionAccess) return health;
    if (capabilities?.rest === false) {
      return capabilities.mcp
        ? { ...health, actionCount: null }
        : failure("This view exposes neither REST nor MCP. Verify the view configuration.");
    }

    stage = "Action discovery";
    // 清单端点使用同一 URL 前缀及凭据，由服务端执行视图授权过滤。
    const list = await fetchRemoteRoute(base, "/api/v2/actions", fetchInit);
    if (!list.ok) {
      await list.body?.cancel();
      return failure(`Action discovery failed (HTTP ${list.status}). Verify REST access for this view.`);
    }
    const actions: unknown = await list.json();
    if (!Array.isArray(actions) || !actions.every((item) => typeof item?.id === "string" && item.id.trim())) {
      return failure("Action discovery returned an invalid action list. Verify the ActionDock server version.");
    }
    return { ...health, actionCount: actions.length };
  } catch (err) {
    if (controller.signal.aborted) return failure(`${stage} timed out`);
    if (signal.aborted) return failure(`${stage} was cancelled`);
    if (err instanceof ActionDockError && err.code === INSECURE_TRANSPORT) return failure(err.message);
    if (err instanceof SyntaxError) return failure(`${stage} returned invalid JSON. Verify the ActionDock server response.`);
    return failure(`${stage} request failed. Verify the profile URL, network and TLS settings.`);
  } finally {
    clearTimeout(timer);
  }
}
