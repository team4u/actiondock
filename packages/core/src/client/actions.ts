import type { ExecutionResult, JsonValue, RunStatus } from "@actiondock/sdk";
import {
  ACTION_CANCELLED,
  ACTION_TIMEOUT,
  INVALID_ARGUMENT,
  NETWORK_ERROR,
  PROTOCOL_UNSUPPORTED,
  REMOTE_REQUEST_FAILED,
  SERVICE_RESULT_UNKNOWN,
  UNAUTHORIZED,
} from "../errors";
import { parseSessionId, readSessionLeaseCapability } from "../service/session-lease";
import type { SharedExecutionTarget } from "../service/types";
import { sanitizeStringWithToken, sanitizeUrlForLog } from "../security/sanitize";
import { isTerminalRunStatus } from "../storage/types";
import { scheduleDeadline } from "../utils/deadline-timer";
import {
  applyTransportOptions,
  assertSecureTransport,
  buildHeaders,
  buildQueryString,
  fetchRemoteJson,
  normalizeServerUrl,
  type RemoteClientRequestOptions,
} from "./transport";

/**
 * 远端 Action 执行与查询域端点。
 */

/**
 * 调用远端 ActionDock 服务端执行 Action 时的选项参数。
 */
export interface RemoteExecuteOptions extends RemoteClientRequestOptions {
  /** 动态配置覆盖 */
  configOverrides?: Record<string, unknown>;
  /** 鉴权 Bearer Token */
  token?: string;
  /** 超时毫秒数 */
  timeoutMs?: number;
  /** 中断信号 */
  signal?: AbortSignal;
  /** 幂等请求去重标识 */
  requestId?: string;
  /** 是否异步触发（202 Accepted 立即返回 runId） */
  async?: boolean;
  /** 共享执行目标校验结构；仅回环共享服务消费，原样放入请求体顶层 */
  sharedTarget?: SharedExecutionTarget;
  /**
   * 会话引用；原样放入请求体顶层。发送前先核对目标发布的会话租约能力，
   * 旧服务会静默忽略该字段，必须在派发前以 PROTOCOL_UNSUPPORTED 拒绝。
   * 只在选项形态识别：旧的位置形态配置对象里同名键仍按业务配置覆盖发送，不被解释为控制参数。
   */
  sessionId?: string;
}

/**
 * 远端 Action 执行结果信封对象。
 */
export type RemoteExecutionResult<T = unknown> = ExecutionResult<T> & {
  status?: RunStatus;
};

type RemoteExecutionFailure = Extract<RemoteExecutionResult, { ok: false }>;

function isRunId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isExecutionError(error: any): error is RemoteExecutionFailure["error"] {
  return typeof error?.code === "string" && error.code.length > 0 && typeof error.message === "string";
}

// SSE 终态与同步响应共用校验，避免把残缺事件或其它运行的事件当作结果。
export function isRemoteTerminalResult<T = JsonValue>(data: any, runId?: string): data is ExecutionResult<T> {
  return isRunId(data?.runId) && (runId === undefined || data.runId === runId) && (
    (data.ok === true && Object.hasOwn(data, "data")) ||
    (data.ok === false && isExecutionError(data.error))
  );
}

const PRE_DISPATCH_CONNECTION_CODES = new Set([
  "UND_ERR_CONNECT_TIMEOUT",
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

function isConnectionFailure(cause: any): boolean {
  if (cause instanceof AggregateError) {
    return cause.errors.length > 0 && cause.errors.every(isConnectionFailure);
  }
  return cause?.syscall === "connect" || cause?.syscall === "getaddrinfo" ||
    PRE_DISPATCH_CONNECTION_CODES.has(cause?.code);
}

/**
 * 执行远端 Action：支持幂等标识、异步触发、外部取消信号与本地超时守卫组合。
 */
export async function executeRemoteAction<T = unknown>(
  serverUrl: string,
  actionId: string,
  input: unknown = {},
  configOverridesOrOptions?: Record<string, unknown> | RemoteExecuteOptions,
  tokenArg?: string
): Promise<RemoteExecutionResult<T>> {
  let configOverrides: Record<string, unknown> | undefined;
  let token: string | undefined = tokenArg;
  let timeoutMs: number | undefined;
  let signal: AbortSignal | undefined;
  let isAsync = false;
  let requestId: string | undefined;
  let allowInsecureHttp: boolean | undefined;
  let insecure: boolean | undefined;
  let dispatcher: unknown;
  let sharedTarget: SharedExecutionTarget | undefined;
  let sessionId: string | undefined;

  if (configOverridesOrOptions && typeof configOverridesOrOptions === "object") {
    if (
      "token" in configOverridesOrOptions ||
      "timeoutMs" in configOverridesOrOptions ||
      "signal" in configOverridesOrOptions ||
      "async" in configOverridesOrOptions ||
      "requestId" in configOverridesOrOptions ||
      "configOverrides" in configOverridesOrOptions ||
      "allowInsecureHttp" in configOverridesOrOptions ||
      "insecure" in configOverridesOrOptions ||
      "dispatcher" in configOverridesOrOptions ||
      "sharedTarget" in configOverridesOrOptions
    ) {
      const opts = configOverridesOrOptions as RemoteExecuteOptions;
      configOverrides = opts.configOverrides;
      token = opts.token ?? tokenArg;
      timeoutMs = opts.timeoutMs;
      signal = opts.signal;
      isAsync = Boolean(opts.async);
      requestId = opts.requestId;
      allowInsecureHttp = opts.allowInsecureHttp;
      insecure = opts.insecure;
      dispatcher = opts.dispatcher;
      sharedTarget = opts.sharedTarget;
      sessionId = opts.sessionId;
    } else {
      configOverrides = configOverridesOrOptions as Record<string, unknown>;
    }
  }

  assertSecureTransport(serverUrl, token, { allowInsecureHttp, insecure });

  const executionPayload: Record<string, unknown> = {};
  if (isAsync) {
    executionPayload.mode = "async";
  }
  if (typeof timeoutMs === "number" && timeoutMs > 0) {
    executionPayload.timeoutMs = timeoutMs;
  }
  if (requestId) {
    executionPayload.requestId = requestId;
  }
  if (sessionId !== undefined) {
    try {
      sessionId = parseSessionId(sessionId);
    } catch (err: any) {
      // 校验错误只含字段与原因，不回显会话标识
      return {
        ok: false,
        runId: "",
        error: { code: INVALID_ARGUMENT, message: err?.message || String(err), details: err?.details },
      };
    }
  }

  const failed = (code: string, message: string, details?: unknown): RemoteExecutionFailure => ({
    ok: false,
    runId: "",
    error: { code, message, ...(details === undefined ? {} : { details }) },
  });
  const unknown = (message: string, details?: Record<string, unknown>) => failed(
    SERVICE_RESULT_UNKNOWN,
    message,
    { requestId, resultUnknown: true, ...details }
  );
  const cancelled = () => failed(ACTION_CANCELLED, "Action execution was cancelled before dispatch");
  if (signal?.aborted) {
    return cancelled();
  }

  let request: Request;
  const controller = new AbortController();
  const transport: RequestInit & { dispatcher?: unknown } = {};
  const describeError = (err: unknown) => sanitizeStringWithToken(
    err instanceof Error ? err.message : String(err), token
  );
  try {
    const headers = buildHeaders(token);
    headers["Content-Type"] = "application/json";
    if (requestId) {
      headers["Idempotency-Key"] = requestId;
      headers["x-request-id"] = requestId;
    }
    request = new Request(
      `${normalizeServerUrl(serverUrl)}/api/v2/actions/${encodeURIComponent(actionId)}/run`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          input,
          config: configOverrides,
          execution: Object.keys(executionPayload).length > 0 ? executionPayload : undefined,
          ...(sharedTarget ? { sharedTarget } : {}),
          ...(sessionId !== undefined ? { sessionId } : {}),
        }),
        signal: controller.signal,
        // 自动跟随 307/308 会再次提交 POST。
        redirect: "manual",
      }
    );
    applyTransportOptions(transport, { dispatcher, insecure });
  } catch (err) {
    return failed(INVALID_ARGUMENT, `Unable to prepare remote execution request: ${describeError(err)}`);
  }
  if (signal?.aborted) {
    return cancelled();
  }

  const onExternalAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", onExternalAbort, { once: true });
  let localTimedOut = false;
  const cancelTimeout = typeof timeoutMs === "number" && timeoutMs > 0 && Number.isFinite(timeoutMs)
    ? scheduleDeadline(Date.now() + timeoutMs, () => {
        localTimedOut = true;
        controller.abort();
      })
    : undefined;
  /** 读取目标健康端点：手动重定向、复用同一凭据与传输选项、受同一取消与超时预算约束。 */
  const fetchHealthProbe = async (path: string): Promise<{ status: number; data: unknown }> => {
    const init: RequestInit & { dispatcher?: unknown } = {
      method: "GET",
      headers: buildHeaders(token),
      redirect: "manual",
      signal: controller.signal,
    };
    applyTransportOptions(init, { dispatcher, insecure });
    const probe = await fetch(`${normalizeServerUrl(serverUrl)}${path}`, init);
    const data = await probe.json().catch(() => undefined);
    return { status: probe.status, data };
  };

  /**
   * 会话租约能力前置校验：读取目标 /health（兼容仅暴露版本化端点的旧代理），
   * 能力缺失按协议不支持拒绝，健康检查失败按控制阶段错误拒绝；两者都不派发业务请求。
   * 与业务请求一样不跟随重定向：重定向到其他目标不能替代对配置目标的核对。
   */
  const verifySessionLeaseSupport = async (): Promise<RemoteExecutionFailure | undefined> => {
    try {
      let probe = await fetchHealthProbe("/health");
      if (probe.status === 404) probe = await fetchHealthProbe("/api/v2/health");
      if (probe.status < 200 || probe.status >= 300) {
        return failed(
          probe.status === 401 ? UNAUTHORIZED : NETWORK_ERROR,
          `Remote server HTTP ${probe.status} while verifying session lease capability; the action was not dispatched`,
          { phase: "control", reason: "capability_check_failed" }
        );
      }
      if (readSessionLeaseCapability(probe.data) === undefined) {
        return failed(
          PROTOCOL_UNSUPPORTED,
          "Remote service does not support session leases; upgrade the service or run the action without a session reference",
          { phase: "control", reason: "session_leases_unsupported" }
        );
      }
      return undefined;
    } catch (err) {
      if (signal?.aborted) return cancelled();
      if (localTimedOut) {
        return failed(ACTION_TIMEOUT, `Timed out verifying session lease capability after ${timeoutMs}ms before dispatch`, {
          phase: "control",
          reason: "capability_check_timeout",
        });
      }
      return failed(NETWORK_ERROR, `Failed to verify session lease capability before dispatch: ${describeError(err)}`, {
        phase: "control",
        reason: "capability_check_failed",
      });
    }
  };

  let response: Response | undefined;
  try {
    // 会话业务请求派发前核对目标能力：旧服务会静默忽略 sessionId，不能让带副作用的会话动作落在不支持的服务上
    if (sessionId !== undefined) {
      const rejection = await verifySessionLeaseSupport();
      if (rejection) return rejection;
    }
    response = await fetch(request, transport);
    const data = await response.json();
    if (data?.ok === false && isExecutionError(data.error)) {
      const error = typeof data.hint === "string" && data.error.hint === undefined
        ? { ...data.error, hint: data.hint }
        : data.error;
      return { ...data, error, runId: isRunId(data.runId) ? data.runId : "" };
    }
    if (response.ok && data?.ok === true) {
      if (isAsync) {
        const runId = data.runId ?? data.data?.runId;
        const status = data.status ?? data.data?.status ?? (response.status === 202 ? "running" : undefined);
        if (isRunId(runId) && typeof status === "string" && status !== "failed" &&
            (status === "running" || isTerminalRunStatus(status))) {
          return { ...data, runId, status };
        }
      } else if (response.status !== 202 && isRemoteTerminalResult<T>(data)) {
        return data;
      }
    }
    if (isHttpRejection(response)) {
      return failed(httpRejectionCode(response), `Remote server HTTP ${response.status}: ${response.statusText}`, data);
    }
    return unknown(`Remote execution response did not confirm the result (HTTP ${response.status})`);
  } catch (err) {
    const cause = err instanceof Error ? err.cause : undefined;
    if (!response && !controller.signal.aborted && isConnectionFailure(cause)) {
      const target = sanitizeUrlForLog(normalizeServerUrl(serverUrl), { queryStrategy: "drop-search" });
      const reason = cause instanceof AggregateError ? cause.errors.map(describeError).join(", ") : describeError(cause);
      return failed(NETWORK_ERROR, `Failed to connect to remote ActionDock server at ${target}: ${reason}`);
    }
    if (response && isHttpRejection(response)) {
      return failed(httpRejectionCode(response), `Remote server HTTP ${response.status}: ${response.statusText}`);
    }
    const message = localTimedOut
      ? `Timed out waiting for the remote execution response after ${timeoutMs}ms`
      : signal?.aborted
        ? "Stopped waiting for the remote execution response after dispatch"
        : "Failed to receive a valid remote execution response";
    const reason = err instanceof SyntaxError ? "Response body is not valid JSON" : describeError(err);
    return unknown(message, { reason });
  } finally {
    cancelTimeout?.();
    signal?.removeEventListener("abort", onExternalAbort);
  }
}

// 408 可能来自代理的等待超时，缺少执行信封时无法确认结果。
function isHttpRejection(response: Response): boolean {
  return response.status >= 400 && response.status < 500 && response.status !== 408;
}

function httpRejectionCode(response: Response): string {
  return response.status === 401 ? UNAUTHORIZED : REMOTE_REQUEST_FAILED;
}

/**
 * 拉取远端 Action 列表（可按意图过滤）。
 */
export async function fetchRemoteActions(
  serverUrl: string,
  token?: string,
  intent?: string,
  options?: RemoteClientRequestOptions
): Promise<Array<{ id: string; description: string; packageId?: string }>> {
  return fetchRemoteJson(
    serverUrl,
    `/api/v2/actions${buildQueryString({ intent })}`,
    token,
    {
      errorPrefix: "Failed to fetch remote actions",
      allowInsecureHttp: options?.allowInsecureHttp,
      insecure: options?.insecure,
      dispatcher: options?.dispatcher,
    }
  );
}

/**
 * 拉取单个远端 Action 的详细契约描述。
 */
export async function fetchRemoteActionShow(
  serverUrl: string,
  actionId: string,
  token?: string,
  options?: RemoteClientRequestOptions
): Promise<any> {
  return fetchRemoteJson(
    serverUrl,
    `/api/v2/actions/${encodeURIComponent(actionId)}`,
    token,
    {
      errorPrefix: `Failed to fetch remote action '${actionId}'`,
      allowInsecureHttp: options?.allowInsecureHttp,
      insecure: options?.insecure,
      dispatcher: options?.dispatcher,
    }
  );
}

/**
 * 拉取远端服务信息总览（可按意图、包名过滤并附目录树）。
 */
export async function fetchRemoteInfo(
  serverUrl: string,
  token?: string,
  options?: { intent?: string; package?: string; tree?: boolean } & RemoteClientRequestOptions
): Promise<any> {
  return fetchRemoteJson(
    serverUrl,
    `/api/v2/info${buildQueryString({
      intent: options?.intent,
      package: options?.package,
      tree: options?.tree ? "true" : undefined,
    })}`,
    token,
    {
      errorPrefix: "Failed to fetch remote info",
      allowInsecureHttp: options?.allowInsecureHttp,
      insecure: options?.insecure,
      dispatcher: options?.dispatcher,
    }
  );
}

/**
 * 拉取远端环境体检报告（可定向指定包）。
 */
export async function fetchRemoteDoctor(
  serverUrl: string,
  token?: string,
  targetPackage?: string,
  options?: RemoteClientRequestOptions
): Promise<any> {
  return fetchRemoteJson(
    serverUrl,
    `/api/v2/doctor${buildQueryString({ package: targetPackage })}`,
    token,
    {
      errorPrefix: "Failed to fetch remote doctor report",
      allowInsecureHttp: options?.allowInsecureHttp,
      insecure: options?.insecure,
      dispatcher: options?.dispatcher,
    }
  );
}
