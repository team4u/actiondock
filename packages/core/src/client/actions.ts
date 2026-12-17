import type { ExecutionResult, JsonValue, RunStatus } from "@actiondock/sdk";
import { ACTION_CANCELLED, INVALID_ARGUMENT, NETWORK_ERROR, REMOTE_REQUEST_FAILED, SERVICE_RESULT_UNKNOWN, UNAUTHORIZED } from "../errors";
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
  let response: Response | undefined;
  try {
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
