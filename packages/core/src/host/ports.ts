import type {
  ActionRef,
  ExecutionEvent,
  ExecutionResult,
  JsonValue,
  RunRecord,
} from "@actiondock/sdk";
import { parseActionRef } from "../catalog/resolve-action";
import { ActionDockError, CAPABILITY_UNAVAILABLE, INVALID_ARGUMENT } from "../errors";
import { snapshotRunOrigin } from "../runtime/run-origin";
import type { CancelResult, ExecutionTicket } from "../execution/types";
import type { RunOptions } from "../invocation/types";
import { parseSessionId } from "../service/session-lease";
import type { RunsRetentionPolicy, StateEntry } from "../storage/types";
import type {
  ConfigPort,
  DiscoveryPort,
  ExecutionPort,
  ListRunsOptions,
  RunEventSubscriptionOptions,
  RunReadOptions,
  RunsPort,
  StatePort,
  StateScopeOptions,
} from "../service/types";
import { createAbortError } from "../utils/abort-error";
import type { ActionDockHost, HostEventsPort } from "./types";
import { bindScopedRunsQuery, cleanupScopedRuns, pageScopedRuns, type HostRunQueryTarget } from "./run-query";

/** 包装端口委托方法：统一在调用可被子类覆写的宿主方法前完成就绪闸门。 */
function withReady<Args extends unknown[], R>(
  ensureReady: () => Promise<void>,
  fn: (...args: Args) => Promise<R>
): (...args: Args) => Promise<R> {
  return async (...args: Args): Promise<R> => {
    await ensureReady();
    return fn(...args);
  };
}

/** 构造发现端口（包、动作与规程的调阅路由）。 */
export function createDiscoveryPort(
  host: ActionDockHost,
  ensureReady: () => Promise<void>
): DiscoveryPort {
  const ready = <A extends unknown[], R>(fn: (...args: A) => Promise<R>) => withReady(ensureReady, fn);
  return {
    listPackages: ready(() => host.info()),
    listActions: ready((opts) => host.listActions(opts)),
    describeAction: ready((ref) => host.describeAction(ref)),
    listPlaybooks: ready((opts) => host.listPlaybooks(opts)),
    describePlaybook: ready((id) => host.describePlaybook(id)),
  };
}

/**
 * 构造受信任的执行参数：在首个 await 前快照来源与会话引用、等待就绪、解析引用并按白名单清洗 RunOptions。
 * 共享执行目标只能由回环共享服务的 REST 入口校验，本地宿主无法核对来源，显式拒绝而非静默忽略。
 * 会话引用在此完成严格校验并快照，后续宿主按自身保存的租约校验，不采用调用方后续修改的对象。
 */
async function prepareExecution(
  ensureReady: () => Promise<void>,
  ref: ActionRef | string,
  input: unknown,
  opts?: RunOptions
): Promise<[ActionRef, JsonValue, RunOptions]> {
  if (opts?.sharedTarget !== undefined) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      "sharedTarget is only accepted by the remote shared service execution port; local host execution cannot validate a shared target",
      { option: "sharedTarget" }
    );
  }
  const origin = snapshotRunOrigin(opts?.origin);
  const sessionId = opts?.sessionId === undefined ? undefined : parseSessionId(opts.sessionId);
  await ensureReady();
  const actionRef: ActionRef = typeof ref === "string" ? parseActionRef(ref) : ref;
  const cleanOpts: RunOptions = {
    signal: opts?.signal,
    timeoutMs: opts?.timeoutMs,
    config: opts?.config,
    requestId: opts?.requestId,
    sessionId,
    origin,
    isAccessCurrent: opts?.isAccessCurrent,
  };
  return [actionRef, (input ?? {}) as JsonValue, cleanOpts];
}

/** 构造执行端口（同步执行与异步票据启动，统一做来源快照、就绪等待、引用解析与白名单清洗）。 */
export function createExecutionPort(
  host: ActionDockHost,
  ensureReady: () => Promise<void>
): ExecutionPort {
  return {
    async run(
      ref: ActionRef | string,
      input?: unknown,
      opts?: RunOptions
    ): Promise<ExecutionResult> {
      return host.runAction(...(await prepareExecution(ensureReady, ref, input, opts)));
    },

    async start(
      ref: ActionRef | string,
      input?: unknown,
      opts?: RunOptions
    ): Promise<ExecutionTicket> {
      return host.startAction(...(await prepareExecution(ensureReady, ref, input, opts)));
    },
  };
}

/** 构造运行记录端口（查询与统计先等待就绪再统一响应 AbortSignal）。 */
export function createRunsPort(
  host: ActionDockHost,
  ensureReady: () => Promise<void>,
  getScopedTarget: () => HostRunQueryTarget | undefined
): RunsPort {
  const ready = <A extends unknown[], R>(fn: (...args: A) => Promise<R>) => withReady(ensureReady, fn);
  const port: RunsPort = {
    async list(query?: ListRunsOptions, options?: RunReadOptions): Promise<RunRecord[]> {
      await ensureReady();
      const effectiveSignal = options?.signal ?? query?.signal;
      return withAbortSignal(() => host.listRuns(query, effectiveSignal), effectiveSignal);
    },

    async count(query?: ListRunsOptions, options?: RunReadOptions): Promise<number> {
      await ensureReady();
      const effectiveSignal = options?.signal ?? query?.signal;
      return withAbortSignal(() => host.countRuns(query, effectiveSignal), effectiveSignal);
    },

    async get(runId: string, options?: RunReadOptions): Promise<RunRecord | undefined> {
      await ensureReady();
      const effectiveSignal = options?.signal;
      return withAbortSignal(() => host.getRun(runId, effectiveSignal), effectiveSignal);
    },

    cancel: ready((runId: string, reason?: string): Promise<CancelResult> => host.cancelRun(runId, reason)),
    clear: ready((opts) => host.clearRuns(opts)),
    cleanExpired: ready((policy?: RunsRetentionPolicy): Promise<number> => host.cleanExpiredRuns(policy)),
  };
  port.clearScoped = (options, scope) => {
    const target = getScopedTarget();
    if (!target) throw new ActionDockError(CAPABILITY_UNAVAILABLE, "Host cannot clear runs by owner");
    return cleanupScopedRuns(target, scope, { kind: "clear", options });
  };
  port.cleanExpiredScoped = (policy, scope) => {
    const target = getScopedTarget();
    if (!target) throw new ActionDockError(CAPABILITY_UNAVAILABLE, "Host cannot clean expired runs by owner");
    return cleanupScopedRuns(target, scope, { kind: "expired", policy });
  };
  bindScopedRunsQuery(port, async (query, allows) => {
    const target = getScopedTarget();
    if (!target) return undefined;
    return withAbortSignal(() => pageScopedRuns(target, query, allows), query.signal);
  });
  return port;
}

/** 构造事件端口（可调用函数与 .events 方法双形式，共享同一初始化等待与订阅实现）。 */
export function createEventsPort(
  ensureReady: () => Promise<void>,
  subscribe: (runId: string, opts?: RunEventSubscriptionOptions) => AsyncIterable<ExecutionEvent>
): HostEventsPort {
  const eventsFn = (async function* (
    runId: string,
    opts?: RunEventSubscriptionOptions
  ): AsyncIterable<ExecutionEvent> {
    await ensureReady();
    yield* subscribe(runId, opts);
  }) as HostEventsPort;

  eventsFn.events = eventsFn;
  return eventsFn;
}

/** 构造管理端口（配置 CRUD 与状态 CRUD 的包级路由）。 */
export function createManagementPort(
  host: ActionDockHost,
  ensureReady: () => Promise<void>
): { config: ConfigPort; state: StatePort } {
  const ready = <A extends unknown[], R>(fn: (...args: A) => Promise<R>) => withReady(ensureReady, fn);
  return {
    config: {
      get: ready((packageId, key) => host.getConfig(packageId, key)),
      set: ready((packageId, key, value) => host.setConfig(packageId, key, value)),
      setMany: ready((packageId, entries) => host.setConfigs(packageId, entries)),
      delete: ready((packageId, key) => host.deleteConfig(packageId, key)),
      list: ready((packageId) => host.listConfig(packageId)),
    },

    state: {
      async get<T extends JsonValue = JsonValue>(
        packageId: string,
        actionId: string,
        key: string,
        opts?: StateScopeOptions
      ): Promise<T | undefined> {
        await ensureReady();
        return host.getState<T>(packageId, actionId, key, opts);
      },
      async set<T extends JsonValue = JsonValue>(
        packageId: string,
        actionId: string,
        key: string,
        value: T,
        opts?: StateScopeOptions
      ): Promise<void> {
        await ensureReady();
        return host.setState<T>(packageId, actionId, key, value, opts);
      },
      delete: ready((packageId, actionId, key, opts) => host.deleteState(packageId, actionId, key, opts)),
      list: ready((packageId, actionId, opts) => host.listStateKeys(packageId, actionId, opts)),
      clear: ready((packageId, actionId, opts) => host.clearState(packageId, actionId, opts)),
      listEntries: ready((packageId: string, opts?: any): Promise<StateEntry[]> =>
        host.listStateEntries(packageId, opts)),
    },
  };
}

/** 包装异步操作以响应 AbortSignal 取消信号（与宿主内实现保持一致的语义）。 */
function withAbortSignal<T>(op: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal.reason));
  }
  if (!signal) {
    return op();
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(createAbortError(signal.reason));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    op().then(
      (res) => {
        signal.removeEventListener("abort", onAbort);
        resolve(res);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}
