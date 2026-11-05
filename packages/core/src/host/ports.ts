import type {
  ActionRef,
  ExecutionEvent,
  ExecutionResult,
  JsonValue,
  RunRecord,
} from "@actiondock/sdk";
import type { DefaultActionDockHost } from "./host";
import type { HostEventsPort } from "./types";
import type {
  CancelResult,
  ExecutionTicket,
} from "../execution/types";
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
import type { StateEntry } from "../storage/types";
import type { ListActionsOptions } from "../package/types";
import type { RunOptions } from "../invocation/types";
import type { RunsRetentionPolicy } from "../storage/types";
import { parseActionRef } from "../catalog/resolve-action";
import { snapshotRunOrigin } from "../runtime/run-origin";
import { withAbortSignal } from "./runs-aggregator";

/**
 * 装配 Host 的服务端口适配器：每个端口方法统一完成
 * 「生命周期就绪断言 → 委托 Host 同名领域方法」的薄转发。
 */
export interface HostPortAdapters {
  discovery: DiscoveryPort;
  execution: ExecutionPort;
  runs: RunsPort;
  events: HostEventsPort;
}

/** 构造 discovery 端口适配器（元信息与动作规范查询的薄转发） */
function createDiscoveryPort(self: DefaultActionDockHost): DiscoveryPort {
  return {
    async listPackages() {
      await self.ensureInitialized();
      return self.info();
    },
    async listActions(opts?: ListActionsOptions) {
      await self.ensureInitialized();
      return self.listActions(opts);
    },
    async describeAction(ref: ActionRef | string) {
      await self.ensureInitialized();
      return self.describeAction(ref);
    },
    async listPlaybooks(opts?: { intent?: string; package?: string }) {
      await self.ensureInitialized();
      return self.listPlaybooks(opts);
    },
    async describePlaybook(id: string) {
      await self.ensureInitialized();
      return self.describePlaybook(id);
    },
  };
}

/** 构造 execution 端口适配器（run/start 统一组装 origin 快照与干净选项） */
function createExecutionPort(self: DefaultActionDockHost): ExecutionPort {
  return {
    async run(
      ref: ActionRef | string,
      input?: unknown,
      opts?: RunOptions
    ): Promise<ExecutionResult> {
      const origin = snapshotRunOrigin(opts?.origin);
      await self.ensureInitialized();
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
      await self.ensureInitialized();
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

/** 构造 runs 端口适配器（运行记录查询统一挂接 AbortSignal 包装） */
function createRunsPort(self: DefaultActionDockHost): RunsPort {
  return {
    async list(query?: ListRunsOptions, options?: import("../service/types").RunReadOptions): Promise<RunRecord[]> {
      await self.ensureInitialized();
      const effectiveSignal = options?.signal ?? query?.signal;
      return withAbortSignal(() => self.listRuns(query, effectiveSignal), effectiveSignal);
    },

    async count(query?: ListRunsOptions, options?: import("../service/types").RunReadOptions): Promise<number> {
      await self.ensureInitialized();
      const effectiveSignal = options?.signal ?? query?.signal;
      return withAbortSignal(() => self.countRuns(query, effectiveSignal), effectiveSignal);
    },

    async get(runId: string, options?: import("../service/types").RunReadOptions): Promise<RunRecord | undefined> {
      await self.ensureInitialized();
      const effectiveSignal = options?.signal;
      return withAbortSignal(() => self.getRun(runId, effectiveSignal), effectiveSignal);
    },

    async cancel(runId: string, reason?: string): Promise<CancelResult> {
      await self.ensureInitialized();
      return self.cancelRun(runId, reason);
    },

    async clear(opts?: { packageId?: string; actionId?: string; status?: string; olderThanMs?: number; keep?: number }): Promise<number> {
      await self.ensureInitialized();
      return self.clearRuns(opts);
    },

    async cleanExpired(policy?: RunsRetentionPolicy): Promise<number> {
      await self.ensureInitialized();
      return self.cleanExpiredRuns(policy);
    },
  };
}

/** 构造 events 端口适配器（原生函数与 events 方法共享同一订阅实现） */
function createEventsPort(self: DefaultActionDockHost): HostEventsPort {
  const eventsFn = ((
    runId: string,
    opts?: { after?: number | string; signal?: AbortSignal; maxQueueSize?: number }
  ): AsyncIterable<ExecutionEvent> => {
    return (async function* () {
      await self.ensureInitialized();
      yield* self.subscribeEvents(runId, opts);
    })();
  }) as HostEventsPort;

  eventsFn.events = (
    runId: string,
    opts?: RunEventSubscriptionOptions
  ): AsyncIterable<ExecutionEvent> => {
    return (async function* () {
      await self.ensureInitialized();
      yield* self.subscribeEvents(runId, opts);
    })();
  };

  return eventsFn;
}

/** 构造 config 管理端口适配器 */
function createConfigPort(self: DefaultActionDockHost): ConfigPort {
  return {
    async get(packageId: string, key: string): Promise<ConfigValueView> {
      await self.ensureInitialized();
      return self.getConfig(packageId, key);
    },

    async set(packageId: string, key: string, value: JsonValue): Promise<void> {
      await self.ensureInitialized();
      return self.setConfig(packageId, key, value);
    },

    async delete(packageId: string, key: string): Promise<boolean> {
      await self.ensureInitialized();
      return self.deleteConfig(packageId, key);
    },

    async list(packageId: string): Promise<ConfigValueView[]> {
      await self.ensureInitialized();
      return self.listConfig(packageId);
    },
  };
}

/** 构造 state 管理端口适配器 */
function createStatePort(self: DefaultActionDockHost): StatePort {
  return {
    async get<T extends JsonValue = JsonValue>(
      packageId: string,
      actionId: string,
      key: string,
      opts?: StateScopeOptions
    ): Promise<T | undefined> {
      await self.ensureInitialized();
      return self.getState<T>(packageId, actionId, key, opts);
    },

    async set<T extends JsonValue = JsonValue>(
      packageId: string,
      actionId: string,
      key: string,
      value: T,
      opts?: StateScopeOptions
    ): Promise<void> {
      await self.ensureInitialized();
      return self.setState<T>(packageId, actionId, key, value, opts);
    },

    async delete(
      packageId: string,
      actionId: string,
      key: string,
      opts?: StateScopeOptions
    ): Promise<boolean> {
      await self.ensureInitialized();
      return self.deleteState(packageId, actionId, key, opts);
    },

    async list(
      packageId: string,
      actionId?: string,
      opts?: StateScopeOptions
    ): Promise<string[]> {
      await self.ensureInitialized();
      return self.listStateKeys(packageId, actionId, opts);
    },

    async clear(
      packageId: string,
      actionId?: string,
      opts?: StateScopeOptions
    ): Promise<number> {
      await self.ensureInitialized();
      return self.clearState(packageId, actionId, opts);
    },

    async listEntries(
      packageId: string,
      opts?: any
    ): Promise<StateEntry[]> {
      await self.ensureInitialized();
      return self.listStateEntries(packageId, opts);
    },
  };
}

/**
 * 统一装配 Host 全部端口适配器。
 * management 端口（config/state）按 enableManagement 选项条件构造。
 */
export function createHostPortAdapters(self: DefaultActionDockHost): HostPortAdapters & {
  management?: { config: ConfigPort; state: StatePort };
} {
  return {
    discovery: createDiscoveryPort(self),
    execution: createExecutionPort(self),
    runs: createRunsPort(self),
    events: createEventsPort(self),
    management: {
      config: createConfigPort(self),
      state: createStatePort(self),
    },
  };
}
