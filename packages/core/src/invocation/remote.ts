import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ActionContract, ActionRef, Logger, RunRecord } from "@actiondock/sdk";
import {
  ActionDockError,
  ACTION_CANCELLED,
  EXECUTION_FAILED,
  INVALID_ARGUMENT,
  NETWORK_ERROR,
  SERVICE_CLOSED,
  SERVICE_RESULT_UNKNOWN,
  TIMEOUT,
  type ErrorCode,
} from "../errors";
import { formatActionRef, parseActionRefLoose } from "../catalog/resolve-action";
import { RemoteActionDockService } from "../service/remote";
import type { ActionSpec } from "../package/types";
import type { RemoteServiceOptions, RunOptions } from "../service/types";
import type { ExecutionTicket } from "../execution/types";
import type { ExecutionResult } from "@actiondock/sdk";
import type { InvocationContext } from "./types";

/**
 * 远端调用绑定与 Profile 元信息。
 */
export interface RemoteInvocationMetadata {
  /** 宿主绑定的逻辑标识 */
  binding: string;
  /** 目标 Profile 标识 */
  profile: string;
}

/**
 * 清理、反查与发现默认有界等待时限（毫秒）。
 */
const DEFAULT_CLEANUP_TIMEOUT_MS = 5000;
const DEFAULT_LOOKUP_TIMEOUT_MS = 3000;
const DEFAULT_DISCOVERY_TIMEOUT_MS = 10000;

/**
 * 按调用方超时配置推导各阶段有界等待时限：上限为阶段默认值，下限 1000ms。
 */
function resolveInvocationTimeouts(timeoutMs?: number): {
  cleanupTimeoutMs: number;
  lookupTimeoutMs: number;
  discoveryTimeoutMs: number;
} {
  const clamp = (fallback: number) => Math.min(fallback, Math.max(1000, timeoutMs ?? fallback));
  return {
    cleanupTimeoutMs: clamp(DEFAULT_CLEANUP_TIMEOUT_MS),
    lookupTimeoutMs: clamp(DEFAULT_LOOKUP_TIMEOUT_MS),
    discoveryTimeoutMs: clamp(DEFAULT_DISCOVERY_TIMEOUT_MS),
  };
}

/**
 * 过滤 URL 中携带的用户、密码凭据与敏感查询参数，防止泄漏至日志或异常元数据。
 */
function sanitizeServerUrl(urlStr: string): string {
  try {
    const parsed = new URL(urlStr);
    parsed.username = "";
    parsed.password = "";
    if (parsed.searchParams.has("token")) {
      parsed.searchParams.set("token", "[REDACTED]");
    }
    return parsed.origin;
  } catch {
    return "[invalid-url]";
  }
}

/**
 * 脱敏字符串中的敏感 Token 与 URL 凭据。
 */
function sanitizeString(str: string, token?: string): string {
  let result = str;
  if (token && token.length > 0) {
    result = result.replaceAll(token, "[REDACTED]");
  }
  // 脱敏 URL 用户密码凭据 (http://user:pass@host)
  result = result.replace(/(https?:\/\/)([^/@\s]+)@/g, "$1[REDACTED]@");
  // 脱敏查询参数中的 token / key / secret / password
  result = result.replace(/([?&](?:token|key|secret|password)=)[^&\s]+/gi, "$1[REDACTED]");
  return result;
}

/**
 * 格式化脱敏错误信息。
 */
function sanitizeErrorMessage(msg?: unknown, token?: string): string {
  if (typeof msg !== "string") {
    return "";
  }
  return sanitizeString(msg, token);
}

/**
 * 深度脱敏错误元数据与原始对象，防止 Token 与 URL 凭据泄漏。
 */
function sanitizeDetails<T>(val: T, token?: string): T {
  if (val === null || val === undefined) {
    return val;
  }
  if (typeof val === "string") {
    return sanitizeString(val, token) as unknown as T;
  }
  if (val instanceof Error) {
    return sanitizeString(val.message, token) as unknown as T;
  }
  if (Array.isArray(val)) {
    return val.map((item) => sanitizeDetails(item, token)) as unknown as T;
  }
  if (typeof val === "object") {
    const sanitizedObj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (
        k.toLowerCase().includes("token") ||
        k.toLowerCase().includes("secret") ||
        k.toLowerCase().includes("password")
      ) {
        sanitizedObj[k] = "[REDACTED]";
      } else {
        sanitizedObj[k] = sanitizeDetails(v, token);
      }
    }
    return sanitizedObj as T;
  }
  return val;
}

/**
 * 构造统一且剔除敏感凭据的错误详情信封。
 */
function buildErrorDetails(
  action: string,
  metadata: RemoteInvocationMetadata,
  requestId: string,
  resultUnknown: boolean,
  remoteRunId?: string,
  extra?: Record<string, unknown>
): Record<string, unknown> {
  return {
    action,
    binding: metadata.binding,
    profile: metadata.profile,
    requestId,
    remoteRunId,
    resultUnknown,
    ...extra,
  };
}

/**
 * 反查运行记录返回结果结构。
 */
interface QueryRunResult {
  record?: RunRecord;
  error?: any;
}

/**
 * 针对指定唯一 requestId 执行有界反查。
 */
async function queryRunByRequestId(
  service: RemoteActionDockService,
  requestId: string,
  timeoutMs: number
): Promise<QueryRunResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const runs = await service.runs.list(
      { requestIds: [requestId], limit: 1 },
      { signal: controller.signal }
    );
    return { record: runs && runs.length > 0 ? runs[0] : undefined };
  } catch (err: any) {
    return { error: err };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 远端任务有界取消调用结果结构。
 */
interface CancelExecutionResult {
  ok: boolean;
  outcome?: "requested" | "already_terminal" | "not_found" | "not_owner";
  resultUnknown: boolean;
  error?: any;
}

/**
 * 针对远端任务执行有界取消调用，避免无限阻塞与定时器泄漏。
 */
async function cancelRunWithBoundedTimeout(
  service: RemoteActionDockService,
  runId: string,
  timeoutMs: number
): Promise<CancelExecutionResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const res = await Promise.race([
      service.runs.cancel(runId, "Parent invocation cancelled"),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Cancellation timed out after ${timeoutMs}ms`)),
          timeoutMs
        );
      }),
    ]);

    if (res.outcome === "not_found" || res.outcome === "not_owner") {
      return {
        ok: false,
        outcome: res.outcome,
        resultUnknown: true,
        error: new Error(`Cancellation failed with outcome: ${res.outcome}`),
      };
    }

    if (res.outcome === "already_terminal") {
      return {
        ok: true,
        outcome: "already_terminal",
        resultUnknown: false,
      };
    }

    // res.outcome === "requested"
    // requested 仅表示已请求，不可宣称终态已停止，resultUnknown 要诚实
    return {
      ok: true,
      outcome: "requested",
      resultUnknown: true,
    };
  } catch (err: any) {
    return {
      ok: false,
      resultUnknown: true,
      error: err,
    };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * 有界等待辅助：让 operation 同时响应取消信号与超时，统一装配定时器与 abort 监听的注册与清理。
 */
function raceAbortable<T>(
  operation: Promise<T>,
  options: {
    signal: AbortSignal;
    timeoutMs: number;
    onAbort: () => Error;
    onTimeout: () => Error;
  }
): Promise<T> {
  if (options.signal.aborted) {
    return Promise.reject(options.onAbort());
  }
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;
    const onAbort = () => {
      clearTimeout(timer);
      reject(options.onAbort());
    };
    timer = setTimeout(() => {
      options.signal.removeEventListener("abort", onAbort);
      reject(options.onTimeout());
    }, options.timeoutMs);
    options.signal.addEventListener("abort", onAbort, { once: true });
    const settle = (fn: () => void) => {
      clearTimeout(timer);
      options.signal.removeEventListener("abort", onAbort);
      fn();
    };
    operation.then(
      (value) => settle(() => resolve(value)),
      (error) => settle(() => reject(error))
    );
  });
}

/** 等待必须响应调用方取消，不能依赖服务实现主动结束结果 Promise。 */
function waitWithSignal<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Invocation cancelled"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("Invocation cancelled"));
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error) => { signal.removeEventListener("abort", onAbort); reject(error); }
    );
  });
}

/**
 * 单次远端调用的会话上下文：统一错误详情构造、脱敏与日志前缀的单一事实源。
 */
interface RemoteInvocationSessionInfo {
  /** 子调用请求唯一标识 */
  requestId: string;
  /** 规范化动作引用字符串 */
  actionStr: string;
  /** 脱敏后的目标服务地址 */
  sanitizedTarget: string;
  /** 目标服务凭据（仅用于错误脱敏，不外泄） */
  token?: string;
  /** 绑定元信息 */
  metadata: RemoteInvocationMetadata;
  /** 本次调用的日志器 */
  logger?: Logger;
  /** 生成统一日志前缀：action、binding、profile、requestId */
  describe(): string;
  /** 构造统一且剔除敏感凭据的错误详情信封 */
  makeDetails(
    resultUnknown: boolean,
    remoteRunId?: string,
    extra?: Record<string, unknown>
  ): Record<string, unknown>;
}

/**
 * 安全的远端嵌套调用适配执行器。
 *
 * 遵循原则：
 * - 目标 target 由 Host 预先根据 profile 解析并冻结传入，不自作路由决断。
 * - 连接缓存按 target 对象身份隔离复用，并在 close() 时全量释放。
 * - 严格防范凭证与本地私有上下文泄漏，仅透传必要控制字段。
 * - 取消与清理全链路有界且透传远端 runs.cancel，严禁静默吞没未确认终态。
 */
export class RemoteInvocationExecutor {
  private readonly logger?: Logger;
  private readonly services = new Map<RemoteServiceOptions, RemoteActionDockService>();
  private isClosed = false;
  private readonly closeController = new AbortController();
  private readonly pending = new Set<Promise<unknown>>();

  constructor(options?: { logger?: Logger }) {
    this.logger = options?.logger;
  }

  /**
   * 触发执行远端 Action 动作。
   */
  public invoke(
    target: RemoteServiceOptions,
    ref: ActionRef | string,
    input: unknown,
    context: InvocationContext,
    metadata: RemoteInvocationMetadata,
    expectedContract?: ActionContract
  ): Promise<unknown> {
    const operation = this.execute(target, ref, input, {
      ...context,
      signal: AbortSignal.any([context.signal, this.closeController.signal]),
    }, metadata, expectedContract);
    this.pending.add(operation);
    const settled = () => { this.pending.delete(operation); };
    operation.then(settled, settled);
    return operation;
  }

  private async execute(
    target: RemoteServiceOptions,
    ref: ActionRef | string,
    input: unknown,
    context: InvocationContext,
    metadata: RemoteInvocationMetadata,
    expectedContract?: ActionContract
  ): Promise<unknown> {
    const info = this.createSessionInfo(target, ref, context, metadata);

    // 阶段一：生命周期与前置取消校验，阻止任何网络通信
    this.ensureOpen(info);
    this.ensureNotPreCancelled(info, context);

    // 阶段二：复用或建立 target 对应的远端服务连接
    const service = this.acquireService(target, info);

    // 阶段三：远端契约发现有界等待与契约比对
    const timeouts = resolveInvocationTimeouts(context.timeoutMs);
    const remoteSpec = await this.discoverWithBoundedTimeout(service, ref, context, info, timeouts.discoveryTimeoutMs);
    this.verifyContract(remoteSpec, expectedContract, info);
    this.ensureNotPreCancelled(info, context);

    // 阶段四：发起远端执行并读取确定性拒绝
    const { ticket, startError } = await this.startRemoteRun(service, ref, input, context, info);

    // 阶段五：接受前中断的有界反查与取消补偿（该路径必然抛出）
    if (!ticket || !ticket.runId) {
      await this.compensateUnacceptedInvocation(service, info, context, startError, timeouts);
    }

    // 阶段六：等待已受理远端运行的结果并翻译错误
    return await this.awaitAcceptedRun(service, info, context, ticket!, timeouts.cleanupTimeoutMs);
  }

  /**
   * 构造单次远端调用的会话上下文，收敛 requestId、动作引用与错误详情的单一事实源。
   */
  private createSessionInfo(
    target: RemoteServiceOptions,
    ref: ActionRef | string,
    context: InvocationContext,
    metadata: RemoteInvocationMetadata
  ): RemoteInvocationSessionInfo {
    const requestId = randomUUID();
    const actionStr = formatActionRef(parseActionRefLoose(ref));
    const { binding, profile } = metadata;
    return {
      requestId,
      actionStr,
      sanitizedTarget: sanitizeServerUrl(target.serverUrl),
      token: target.token,
      metadata,
      logger: context.logger ?? this.logger,
      describe: () => `action=${actionStr}, binding=${binding}, profile=${profile}, requestId=${requestId}`,
      makeDetails: (resultUnknown, remoteRunId, extra) =>
        buildErrorDetails(actionStr, metadata, requestId, resultUnknown, remoteRunId, extra),
    };
  }

  /** 生命周期校验：执行器已关闭时拒绝一切调用。 */
  private ensureOpen(info: RemoteInvocationSessionInfo): void {
    if (this.isClosed) {
      this.logError(info, "Executor closed");
      throw new ActionDockError(
        SERVICE_CLOSED,
        "RemoteInvocationExecutor is closed",
        info.makeDetails(false, undefined)
      );
    }
  }

  /** 前置取消校验：信号已中止时阻止任何网络通信。 */
  private ensureNotPreCancelled(info: RemoteInvocationSessionInfo, context: InvocationContext): void {
    if (context.signal.aborted) {
      this.logWarn(info, "Pre-cancelled");
      throw new ActionDockError(
        ACTION_CANCELLED,
        "Action execution was cancelled before start",
        info.makeDetails(false, undefined)
      );
    }
  }

  /** 连接复用：按 target 对象身份复用远端服务连接，首次使用时自举。 */
  private acquireService(target: RemoteServiceOptions, info: RemoteInvocationSessionInfo): RemoteActionDockService {
    let service = this.services.get(target);
    if (!service) {
      if (this.isClosed) {
        throw new ActionDockError(
          SERVICE_CLOSED,
          "RemoteInvocationExecutor is closed",
          info.makeDetails(false, undefined)
        );
      }
      service = new RemoteActionDockService(target);
      this.services.set(target, service);
    }
    return service;
  }

  /**
   * 契约发现有界等待：同时响应父级取消与超时，失败时统一脱敏包装。
   */
  private async discoverWithBoundedTimeout(
    service: RemoteActionDockService,
    ref: ActionRef | string,
    context: InvocationContext,
    info: RemoteInvocationSessionInfo,
    discoveryTimeoutMs: number
  ): Promise<ActionSpec> {
    try {
      return await raceAbortable(service.discovery.describeAction(ref), {
        signal: context.signal,
        timeoutMs: discoveryTimeoutMs,
        onAbort: () =>
          new ActionDockError(
            ACTION_CANCELLED,
            "Action execution was cancelled during discovery",
            info.makeDetails(false, undefined)
          ),
        onTimeout: () =>
          new ActionDockError(
            NETWORK_ERROR,
            `Discovery timed out after ${discoveryTimeoutMs}ms for action '${info.actionStr}'`,
            info.makeDetails(false, undefined)
          ),
      });
    } catch (err: any) {
      if (context.signal.aborted) {
        throw new ActionDockError(
          ACTION_CANCELLED,
          "Action execution was cancelled during discovery",
          info.makeDetails(false, undefined)
        );
      }
      const code = err?.code || NETWORK_ERROR;
      const sanitizedMsg = sanitizeErrorMessage(err?.message, info.token);
      this.logError(info, "Discovery failed", `, error=${sanitizedMsg}`);
      throw new ActionDockError(
        code,
        `Failed to describe remote action '${info.actionStr}': ${sanitizedMsg}`,
        info.makeDetails(false, undefined, {
          originalError: sanitizeDetails(err?.details ?? err?.message, info.token),
        })
      );
    }
  }

  /** 契约比对：远端实际契约与预期契约不一致时拒绝调用。 */
  private verifyContract(
    remoteSpec: ActionSpec,
    expectedContract: ActionContract | undefined,
    info: RemoteInvocationSessionInfo
  ): void {
    if (!expectedContract) {
      return;
    }
    const expectedInput = expectedContract.inputSchema ?? {};
    const actualInput = remoteSpec.inputSchema ?? {};
    const expectedOutput = expectedContract.outputSchema ?? {};
    const actualOutput = remoteSpec.outputSchema ?? {};

    if (!isDeepStrictEqual(expectedInput, actualInput) || !isDeepStrictEqual(expectedOutput, actualOutput)) {
      this.logError(info, "Contract schema mismatch");
      throw new ActionDockError(
        INVALID_ARGUMENT,
        `Remote action contract schema mismatch for action '${info.actionStr}'`,
        info.makeDetails(false, undefined, {
          expectedInput,
          actualInput,
          expectedOutput,
          actualOutput,
        })
      );
    }
  }

  /**
   * 发起远端执行：读取 failed ticket 的确定性拒绝保留原错误码，
   * 不能误判为 SERVICE_RESULT_UNKNOWN。
   */
  private async startRemoteRun(
    service: RemoteActionDockService,
    ref: ActionRef | string,
    input: unknown,
    context: InvocationContext,
    info: RemoteInvocationSessionInfo
  ): Promise<{ ticket?: ExecutionTicket; startError?: any }> {
    const startOptions: RunOptions = {
      timeoutMs: context.timeoutMs,
      requestId: info.requestId,
      signal: context.signal,
    };

    let ticket: ExecutionTicket | undefined;
    let startError: any;

    try {
      ticket = await service.execution.start(ref, input, startOptions);
    } catch (err: any) {
      startError = err;
    }

    // 检查 ticket 是否代表确定性拒绝（如鉴权失败、入参校验失败等）：
    // execution.start 可能返回 { status: 'failed', runId: '', result: Promise.resolve({ ok: false, error: ... }) }
    if (ticket && (ticket.status === "failed" || !ticket.runId)) {
      if (ticket.result) {
        try {
          const res = await ticket.result;
          if (res && !res.ok && res.error) {
            const errCode = res.error.code;
            const isTransportUnknown =
              errCode === NETWORK_ERROR ||
              errCode === "ACTION_TIMEOUT" ||
              errCode === TIMEOUT ||
              errCode === ACTION_CANCELLED;

            if (!isTransportUnknown) {
              const sanitizedErrMsg =
                sanitizeErrorMessage(res.error.message, info.token) || "Remote execution rejected";
              this.logWarn(
                info,
                "Remote start rejected deterministically",
                `, code=${errCode}, error=${sanitizedErrMsg}`
              );
              throw new ActionDockError(
                (errCode as ErrorCode) || EXECUTION_FAILED,
                sanitizedErrMsg,
                info.makeDetails(false, undefined, {
                  remoteError: sanitizeDetails(res.error.details ?? res.error, info.token),
                })
              );
            }
          }
        } catch (readErr: any) {
          if (readErr instanceof ActionDockError) {
            throw readErr;
          }
          startError = readErr;
        }
      }
      if (!ticket.runId) {
        ticket = undefined;
      }
    }

    return { ticket, startError };
  }

  /**
   * 接受前中断补偿：有界反查 requestId 对应运行并补发取消，
   * 未能确认终态时诚实上报 SERVICE_RESULT_UNKNOWN，必然抛出。
   */
  private async compensateUnacceptedInvocation(
    service: RemoteActionDockService,
    info: RemoteInvocationSessionInfo,
    context: InvocationContext,
    startError: any,
    timeouts: { cleanupTimeoutMs: number; lookupTimeoutMs: number }
  ): Promise<never> {
    const lookupRes = await queryRunByRequestId(service, info.requestId, timeouts.lookupTimeoutMs);
    const foundRun = lookupRes.record;

    if (foundRun) {
      // 使用 RunRecord 的唯一标识 id（不可使用 runId）
      const cancelRes = await cancelRunWithBoundedTimeout(service, foundRun.id, timeouts.cleanupTimeoutMs);
      if (!cancelRes.ok) {
        const sanitizedCancelMsg = sanitizeErrorMessage(cancelRes.error?.message, info.token);
        info.logger?.error?.(
          `[RemoteInvocation] Cancel cleanup failed for accepted run '${foundRun.id}': ${sanitizedCancelMsg}`
        );
        throw new ActionDockError(
          SERVICE_RESULT_UNKNOWN,
          `Interrupted before acceptance, and cancel cleanup failed for run '${foundRun.id}': ${sanitizedCancelMsg}`,
          info.makeDetails(true, foundRun.id, {
            cancelOutcome: cancelRes.outcome,
            originalError: sanitizedCancelMsg,
          })
        );
      }

      if (context.signal.aborted) {
        throw new ActionDockError(
          ACTION_CANCELLED,
          "Action execution was cancelled",
          info.makeDetails(cancelRes.resultUnknown, foundRun.id, {
            cancelOutcome: cancelRes.outcome,
          })
        );
      }

      const sanitizedStartMsg = sanitizeErrorMessage(startError?.message, info.token);
      throw new ActionDockError(
        SERVICE_RESULT_UNKNOWN,
        `Action execution was interrupted before acceptance and cancelled on remote: ${sanitizedStartMsg}`,
        info.makeDetails(cancelRes.resultUnknown, foundRun.id, {
          cancelOutcome: cancelRes.outcome,
          originalError: sanitizedStartMsg,
        })
      );
    }

    // 反查若发生错误，必须提供可观测错误元信息，不可宣称无记录
    if (lookupRes.error) {
      const sanitizedLookupMsg = sanitizeErrorMessage(lookupRes.error?.message, info.token);
      const sanitizedStartMsg = sanitizeErrorMessage(startError?.message, info.token);
      this.logWarn(
        info,
        "Interrupted before acceptance and run lookup failed",
        `, lookupError=${sanitizedLookupMsg}`
      );
      throw new ActionDockError(
        SERVICE_RESULT_UNKNOWN,
        `Action execution interrupted before acceptance; query run by requestId failed: ${sanitizedLookupMsg}`,
        info.makeDetails(true, undefined, {
          lookupError: sanitizedLookupMsg,
          originalError: sanitizedStartMsg,
        })
      );
    }

    // 反查成功但无记录：未能确认终态应使用 SERVICE_RESULT_UNKNOWN
    const sanitizedStartMsg = sanitizeErrorMessage(startError?.message, info.token);
    this.logWarn(info, "Interrupted before acceptance with unknown remote status");
    throw new ActionDockError(
      SERVICE_RESULT_UNKNOWN,
      `Action execution interrupted before acceptance; remote execution status is unknown: ${sanitizedStartMsg}`,
      info.makeDetails(true, undefined, {
        lookupRecordFound: false,
        originalError: sanitizedStartMsg,
      })
    );
  }

  /**
   * 等待已受理远端运行的终态：父级取消触发有界取消补偿，
   * 结果失败时经 translateExecResult 统一分类翻译。
   */
  private async awaitAcceptedRun(
    service: RemoteActionDockService,
    info: RemoteInvocationSessionInfo,
    context: InvocationContext,
    ticket: ExecutionTicket,
    cleanupTimeoutMs: number
  ): Promise<unknown> {
    const remoteRunId = ticket.runId;
    this.logInfo(info, "Accepted", `, remoteRunId=${remoteRunId}`);

    // 显式检查 ticket.result 是否存在，缺失应抛出 EXECUTION_FAILED 且不可触发 TypeError
    if (!ticket.result) {
      this.logError(info, "Missing ticket.result", `, remoteRunId=${remoteRunId}`);
      throw new ActionDockError(
        EXECUTION_FAILED,
        `Execution ticket missing result Promise for remote run '${remoteRunId}'`,
        info.makeDetails(true, remoteRunId)
      );
    }

    // 防止未处理的 Promise Rejection
    ticket.result.catch(() => {});

    let cancelPromise: Promise<CancelExecutionResult> | undefined;
    const abortHandler = () => {
      cancelPromise = cancelRunWithBoundedTimeout(service, remoteRunId, cleanupTimeoutMs);
    };

    if (context.signal.aborted) {
      abortHandler();
    } else {
      context.signal.addEventListener("abort", abortHandler, { once: true });
    }

    try {
      let execResult: ExecutionResult;
      try {
        execResult = await waitWithSignal(ticket.result, context.signal);
      } catch (waitErr: any) {
        if (context.signal.aborted) {
          const cancelRes = await this.cancelAcceptedRun(service, info, remoteRunId, cancelPromise, cleanupTimeoutMs);
          throw new ActionDockError(
            ACTION_CANCELLED,
            "Action execution was cancelled",
            info.makeDetails(cancelRes.resultUnknown, remoteRunId, { cancelOutcome: cancelRes.outcome })
          );
        }

        const sanitizedWaitMsg = sanitizeErrorMessage(waitErr?.message, info.token);
        this.logError(info, "Network failure while waiting", `, remoteRunId=${remoteRunId}, error=${sanitizedWaitMsg}`);
        throw new ActionDockError(
          SERVICE_RESULT_UNKNOWN,
          `Communication lost while waiting for remote run '${remoteRunId}': ${sanitizedWaitMsg}`,
          info.makeDetails(true, remoteRunId, { originalError: sanitizedWaitMsg })
        );
      }

      // 若在此期间已被信号取消，必须等待远端 runs.cancel 发送完成
      if (context.signal.aborted) {
        const cancelRes = await this.cancelAcceptedRun(service, info, remoteRunId, cancelPromise, cleanupTimeoutMs);
        this.logInfo(info, "Cancellation requested", `, remoteRunId=${remoteRunId}`);
        throw new ActionDockError(
          ACTION_CANCELLED,
          "Action execution was cancelled",
          info.makeDetails(cancelRes.resultUnknown, remoteRunId, { cancelOutcome: cancelRes.outcome })
        );
      }

      if (execResult.ok) {
        this.logInfo(info, "Succeeded", `, remoteRunId=${remoteRunId}, target=${info.sanitizedTarget}`);
        return execResult.data;
      }

      this.translateExecResult(execResult, info, remoteRunId);
    } finally {
      context.signal.removeEventListener("abort", abortHandler);
    }
  }

  /**
   * 取消结算单一路径：等待补发取消完成，清理失败时诚实上报
   * SERVICE_RESULT_UNKNOWN，严禁静默吞没未确认终态。
   */
  private async cancelAcceptedRun(
    service: RemoteActionDockService,
    info: RemoteInvocationSessionInfo,
    remoteRunId: string,
    cancelPromise: Promise<CancelExecutionResult> | undefined,
    cleanupTimeoutMs: number
  ): Promise<CancelExecutionResult> {
    const cancelRes = await (cancelPromise ?? cancelRunWithBoundedTimeout(service, remoteRunId, cleanupTimeoutMs));
    if (!cancelRes.ok) {
      const sanitizedCancelMsg = sanitizeErrorMessage(cancelRes.error?.message, info.token);
      this.logError(
        info,
        "Cancellation cleanup failed",
        `, remoteRunId=${remoteRunId}, error=${sanitizedCancelMsg}`
      );
      throw new ActionDockError(
        SERVICE_RESULT_UNKNOWN,
        `Cancellation cleanup failed: ${sanitizedCancelMsg}`,
        info.makeDetails(true, remoteRunId, { cancelOutcome: cancelRes.outcome })
      );
    }
    return cancelRes;
  }

  /**
   * 结果失败分类翻译：网络类归 SERVICE_RESULT_UNKNOWN，服务关闭归
   * SERVICE_CLOSED，确定业务失败保留原错误码，必然抛出。
   */
  private translateExecResult(
    execResult: Extract<ExecutionResult, { ok: false }>,
    info: RemoteInvocationSessionInfo,
    remoteRunId: string
  ): never {
    const errCode = execResult.error?.code;
    const rawErrMsg = execResult.error?.message || "Remote action execution failed";
    const sanitizedErrMsg = sanitizeErrorMessage(rawErrMsg, info.token);

    if (errCode === NETWORK_ERROR || errCode === TIMEOUT || errCode === SERVICE_RESULT_UNKNOWN) {
      this.logError(info, "Network error during execution wait");
      throw new ActionDockError(
        SERVICE_RESULT_UNKNOWN,
        `Network error while waiting for remote run '${remoteRunId}': ${sanitizedErrMsg}`,
        info.makeDetails(true, remoteRunId, {
          remoteError: sanitizeDetails(execResult.error, info.token),
        })
      );
    }

    if (errCode === SERVICE_CLOSED) {
      throw new ActionDockError(
        SERVICE_CLOSED,
        `Remote service closed: ${sanitizedErrMsg}`,
        info.makeDetails(true, remoteRunId)
      );
    }

    // 确定业务失败：保留原错误码
    this.logWarn(info, "Business error", `, remoteRunId=${remoteRunId}, code=${errCode}`);
    throw new ActionDockError(
      (errCode as ErrorCode) || "ACTION_FAILED",
      sanitizedErrMsg,
      info.makeDetails(false, remoteRunId, {
        remoteError: sanitizeDetails(execResult.error?.details ?? execResult.error, info.token),
      })
    );
  }

  /** 统一日志前缀：[RemoteInvocation] 事件 + 会话描述 + 可选后缀。 */
  private logInfo(info: RemoteInvocationSessionInfo, event: string, suffix = ""): void {
    info.logger?.info(`[RemoteInvocation] ${event}: ${info.describe()}${suffix}`);
  }

  private logWarn(info: RemoteInvocationSessionInfo, event: string, suffix = ""): void {
    info.logger?.warn?.(`[RemoteInvocation] ${event}: ${info.describe()}${suffix}`);
  }

  private logError(info: RemoteInvocationSessionInfo, event: string, suffix = ""): void {
    info.logger?.error?.(`[RemoteInvocation] ${event}: ${info.describe()}${suffix}`);
  }

  /**
   * 关闭所有持有的远端服务连接并释放关联资源，对外拒绝后续调用。
   */
  public async close(): Promise<void> {
    if (this.isClosed) {
      return;
    }
    this.isClosed = true;
    this.closeController.abort(new ActionDockError(SERVICE_CLOSED, "Remote invocation executor is closing"));
    // 先让在途调用完成有界反查与协作取消，再关闭其依赖的服务连接。
    await Promise.allSettled(Array.from(this.pending));
    const servicesToClose = Array.from(this.services.values());
    this.services.clear();
    await Promise.all(servicesToClose.map((s) => s.close()));
  }
}
