import type {
  ActionRef,
  ExecutionEvent,
  ExecutionResult,
  JsonValue,
  RunRecord,
} from "@actiondock/sdk";
import { parseActionRef } from "../catalog/resolve-action";
import { snapshotRunOrigin } from "../runtime/run-origin";
import type {
  ActionInvoker,
  CancelResult,
  ExecutionTicket,
} from "../execution/types";
import type { RunOptions } from "../invocation/types";
import type { RuntimeStorage, StateEntry } from "../storage/types";
import type { PackageInfo, ActionSpec, ActionSummary, ListActionsOptions, PlaybookSpec, PlaybookSummary } from "../package/types";
import type {
  ConfigPort,
  ConfigValueView,
  DiscoveryPort,
  ExecutionPort,
  ListRunsOptions,
  RunEventSubscriptionOptions,
  RunsPort,
  StatePort,
  StateScopeOptions,
} from "../service/types";
import { createAbortError } from "../utils/abort-error";
import type { HostEventsPort } from "./types";

/**
 * 宿主端口视图：工厂生成的端口闭包统一委托到宿主实例的对应方法。
 * 仅暴露端口装配所需的最小方法面，避免端口工厂直接依赖具体宿主类。
 */
export interface HostPortTarget {
  portReady(): Promise<void>;
  portEvents(
    runId: string,
    options?: { after?: number | string; signal?: AbortSignal; maxQueueSize?: number }
  ): AsyncIterable<ExecutionEvent>;
  info(): Promise<PackageInfo[]>;
  listActions(options?: ListActionsOptions): Promise<ActionSummary[]>;
  describeAction(ref: ActionRef | string): Promise<ActionSpec>;
  listPlaybooks(options?: { intent?: string; package?: string }): Promise<PlaybookSummary[]>;
  describePlaybook(id: string): Promise<PlaybookSpec>;
  runAction(ref: ActionRef | string, input: JsonValue, options?: RunOptions): Promise<ExecutionResult>;
  startAction(ref: ActionRef | string, input: JsonValue, options?: RunOptions): Promise<ExecutionTicket>;
  listRuns(query?: ListRunsOptions, signal?: AbortSignal): Promise<RunRecord[]>;
  countRuns(query?: ListRunsOptions, signal?: AbortSignal): Promise<number>;
  getRun(runId: string, signal?: AbortSignal): Promise<RunRecord | undefined>;
  cancelRun(runId: string, reason?: string): Promise<CancelResult>;
  clearRuns(options?: {
    packageId?: string;
    actionId?: string;
    status?: string;
    olderThanMs?: number;
    keep?: number;
  }): Promise<number>;
  cleanExpiredRuns(policy?: import("../storage/types").RunsRetentionPolicy): Promise<number>;
  getConfig(packageId: string, key: string): Promise<ConfigValueView>;
  setConfig(packageId: string, key: string, value: JsonValue): Promise<void>;
  deleteConfig(packageId: string, key: string): Promise<boolean>;
  listConfig(packageId: string): Promise<ConfigValueView[]>;
  getState<T extends JsonValue = JsonValue>(
    packageId: string,
    actionId: string,
    key: string,
    opts?: StateScopeOptions
  ): Promise<T | undefined>;
  setState<T extends JsonValue = JsonValue>(
    packageId: string,
    actionId: string,
    key: string,
    value: T,
    opts?: StateScopeOptions
  ): Promise<void>;
  deleteState(packageId: string, actionId: string, key: string, opts?: StateScopeOptions): Promise<boolean>;
  listStateKeys(packageId: string, actionId?: string, opts?: StateScopeOptions): Promise<string[]>;
  clearState(packageId: string, actionId?: string, opts?: StateScopeOptions): Promise<number>;
  listStateEntries(packageId: string, options?: any): Promise<StateEntry[]>;
}

/** 构造发现端口（包、动作与规程的调阅路由）。 */
export function createDiscoveryPort(self: HostPortTarget): DiscoveryPort {
  return {
    async listPackages(): Promise<PackageInfo[]> {
      await self.portReady();
      return self.info();
    },

    async listActions(opts?: ListActionsOptions): Promise<ActionSummary[]> {
      await self.portReady();
      return self.listActions(opts);
    },

    async describeAction(ref: ActionRef | string): Promise<ActionSpec> {
      await self.portReady();
      return self.describeAction(ref);
    },

    async listPlaybooks(opts?: { intent?: string; package?: string }): Promise<PlaybookSummary[]> {
      await self.portReady();
      return self.listPlaybooks(opts);
    },

    async describePlaybook(id: string): Promise<PlaybookSpec> {
      await self.portReady();
      return self.describePlaybook(id);
    },
  };
}

/** 构造执行端口（同步执行与异步票据启动，统一做来源快照与引用解析）。 */
export function createExecutionPort(self: HostPortTarget): ExecutionPort {
  return {
    async run(
      ref: ActionRef | string,
      input?: unknown,
      opts?: RunOptions
    ): Promise<ExecutionResult> {
      const origin = snapshotRunOrigin(opts?.origin);
      await self.portReady();
      const actionRef: ActionRef = typeof ref === "string" ? parseActionRef(ref) : ref;
      const cleanOpts: RunOptions = {
        signal: opts?.signal,
        timeoutMs: opts?.timeoutMs,
        config: opts?.config,
        requestId: opts?.requestId,
        origin,
      };
      return self.runAction(actionRef, (input ?? {}) as JsonValue, cleanOpts);
    },

    async start(
      ref: ActionRef | string,
      input?: unknown,
      opts?: RunOptions
    ): Promise<ExecutionTicket> {
      const origin = snapshotRunOrigin(opts?.origin);
      await self.portReady();
      const actionRef: ActionRef = typeof ref === "string" ? parseActionRef(ref) : ref;
      const cleanOpts: RunOptions = {
        signal: opts?.signal,
        timeoutMs: opts?.timeoutMs,
        config: opts?.config,
        requestId: opts?.requestId,
        origin,
      };
      return self.startAction(actionRef, (input ?? {}) as JsonValue, cleanOpts);
    },
  };
}

/** 构造运行记录端口（查询与统计统一响应 AbortSignal）。 */
export function createRunsPort(self: HostPortTarget): RunsPort {
  return {
    async list(query?: ListRunsOptions, options?: import("../service/types").RunReadOptions): Promise<RunRecord[]> {
      await self.portReady();
      const effectiveSignal = options?.signal ?? query?.signal;
      return withAbortSignal(() => self.listRuns(query, effectiveSignal), effectiveSignal);
    },

    async count(query?: ListRunsOptions, options?: import("../service/types").RunReadOptions): Promise<number> {
      await self.portReady();
      const effectiveSignal = options?.signal ?? query?.signal;
      return withAbortSignal(() => self.countRuns(query, effectiveSignal), effectiveSignal);
    },

    async get(runId: string, options?: import("../service/types").RunReadOptions): Promise<RunRecord | undefined> {
      await self.portReady();
      const effectiveSignal = options?.signal;
      return withAbortSignal(() => self.getRun(runId, effectiveSignal), effectiveSignal);
    },

    async cancel(runId: string, reason?: string): Promise<CancelResult> {
      await self.portReady();
      return self.cancelRun(runId, reason);
    },

    async clear(opts?: { packageId?: string; actionId?: string; status?: string; olderThanMs?: number; keep?: number }): Promise<number> {
      await self.portReady();
      return self.clearRuns(opts);
    },

    async cleanExpired(policy?: import("../storage/types").RunsRetentionPolicy): Promise<number> {
      await self.portReady();
      return self.cleanExpiredRuns(policy);
    },
  };
}

/** 构造事件端口（可调用函数与 .events 方法双形式，共享同一订阅实现）。 */
export function createEventsPort(self: HostPortTarget): HostEventsPort {
  const eventsFn = ((
    runId: string,
    opts?: { after?: number | string; signal?: AbortSignal; maxQueueSize?: number }
  ): AsyncIterable<ExecutionEvent> => {
    return (async function* () {
      await self.portReady();
      yield* self.portEvents(runId, opts);
    })();
  }) as HostEventsPort;

  eventsFn.events = (
    runId: string,
    opts?: RunEventSubscriptionOptions
  ): AsyncIterable<ExecutionEvent> => {
    return (async function* () {
      await self.portReady();
      yield* self.portEvents(runId, opts);
    })();
  };

  return eventsFn;
}

/** 构造管理端口（配置 CRUD 与状态 CRUD 的包级路由）。 */
export function createManagementPort(self: HostPortTarget): { config: ConfigPort; state: StatePort } {
  return {
    config: {
      async get(packageId: string, key: string): Promise<ConfigValueView> {
        await self.portReady();
        return self.getConfig(packageId, key);
      },

      async set(packageId: string, key: string, value: JsonValue): Promise<void> {
        await self.portReady();
        return self.setConfig(packageId, key, value);
      },

      async delete(packageId: string, key: string): Promise<boolean> {
        await self.portReady();
        return self.deleteConfig(packageId, key);
      },

      async list(packageId: string): Promise<ConfigValueView[]> {
        await self.portReady();
        return self.listConfig(packageId);
      },
    },

    state: {
      async get<T extends JsonValue = JsonValue>(
        packageId: string,
        actionId: string,
        key: string,
        opts?: StateScopeOptions
      ): Promise<T | undefined> {
        await self.portReady();
        return self.getState<T>(packageId, actionId, key, opts);
      },

      async set<T extends JsonValue = JsonValue>(
        packageId: string,
        actionId: string,
        key: string,
        value: T,
        opts?: StateScopeOptions
      ): Promise<void> {
        await self.portReady();
        return self.setState<T>(packageId, actionId, key, value, opts);
      },

      async delete(
        packageId: string,
        actionId: string,
        key: string,
        opts?: StateScopeOptions
      ): Promise<boolean> {
        await self.portReady();
        return self.deleteState(packageId, actionId, key, opts);
      },

      async list(
        packageId: string,
        actionId?: string,
        opts?: StateScopeOptions
      ): Promise<string[]> {
        await self.portReady();
        return self.listStateKeys(packageId, actionId, opts);
      },

      async clear(
        packageId: string,
        actionId?: string,
        opts?: StateScopeOptions
      ): Promise<number> {
        await self.portReady();
        return self.clearState(packageId, actionId, opts);
      },

      async listEntries(
        packageId: string,
        opts?: any
      ): Promise<StateEntry[]> {
        await self.portReady();
        return self.listStateEntries(packageId, opts);
      },
    },
  };
}

/** 包装异步操作以响应 AbortSignal 取消信号（与宿主内实现保持一致的语义）。 */
function withAbortSignal<T>(op: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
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

export type { ActionInvoker };
