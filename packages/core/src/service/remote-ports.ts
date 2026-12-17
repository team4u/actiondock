/**
 * 远端服务端口实现工厂（单一事实源）。
 *
 * 从 RemoteActionDockService 构造器迁出的端口装配逻辑：
 * - 每个端口（discovery、execution、runs、events、management）由独立工厂函数构建，
 *   构造器只保留字段装配与协议校验等身份职责；
 * - 工厂函数只依赖 RemoteServiceCore 视图（传输参数、状态断言与等待能力），
 *   不触及构造过程，保持端口实现与生命周期装配解耦。
 */
import type {
  ActionRef,
  ExecutionEvent,
  ExecutionResult,
  JsonValue,
  RunRecord,
} from "@actiondock/sdk";
import type {
  ActionSpec,
  ActionSummary,
  ListActionsOptions,
  PackageInfo,
  PlaybookSpec,
  PlaybookSummary,
} from "../package/types";
import { formatActionRef, parseActionRefLoose } from "../catalog/resolve-action";
import { assertConcreteConfigKey } from "../project/config-declarations";
import { ActionDockError, CAPABILITY_UNAVAILABLE, INVALID_ARGUMENT } from "../errors";
import { createAbortError } from "../utils/abort-error";
import type { CancelResult, ExecutionTicket } from "../execution/types";
import type { RunOptions } from "../invocation/types";
import {
  cancelRemoteRun,
  clearRemoteRuns,
  cleanExpiredRemoteRuns,
  clearRemoteState,
  deleteRemoteConfig,
  deleteRemoteStateKey,
  executeRemoteAction,
  type RemoteExecutionResult,
  fetchRemoteActionShow,
  fetchRemoteActions,
  fetchRemoteConfig,
  fetchRemoteConfigItem,
  fetchRemoteInfo,
  fetchRemotePlaybookShow,
  fetchRemotePlaybooks,
  fetchRemoteRun,
  fetchRemoteRuns,
  fetchRemoteStateList,
  getRemoteStateKey,
  setRemoteConfig,
  setRemoteStateKey,
} from "../client";
import { isRemoteStateKeyNotFound, wrapRemoteError } from "./remote-errors";
import { streamRemoteEvents } from "./sse-stream";
import { readRemoteActionMetadata } from "../package/static-index";
import { isTerminalRunStatus, type RunsRetentionPolicy, type StateEntry, type TerminalRunStatus } from "../storage/types";
import {
  ACTIONDOCK_PROTOCOL_VERSION,
  PROTOCOL_UNSUPPORTED,
  type ConfigPort,
  type ConfigValueView,
  type DiscoveryPort,
  type EventsPort,
  type ExecutionPort,
  type ListRunsOptions,
  type RunEventSubscriptionOptions,
  type RunReadOptions,
  type RunsPort,
  type StatePort,
  type StateScopeOptions,
} from "./types";

const SERVER_MAX_PAGE_SIZE = 500;
const SERVER_MAX_OFFSET = 100_000;

/**
 * 端口工厂依赖的宿主服务视图：传输参数、关闭状态断言与完成等待能力。
 */
export interface RemoteServiceCore {
  readonly serverUrl: string;
  readonly token?: string;
  readonly timeoutMs?: number;
  /** 统一传输选项单一事实源：全部远端调用共享同一组传输参数展开 */
  readonly transportOptions: () => {
    allowInsecureHttp?: boolean;
    insecure?: boolean;
    dispatcher?: unknown;
  };
  assertNotClosed(): void;
  /** 由宿主服务提供的完成等待实现（SSE 优先、轮询兜底）。 */
  waitForRunCompletion(
    runId: string,
    signal?: AbortSignal,
    timeoutMs?: number,
    requestId?: string
  ): Promise<ExecutionResult>;
  /** 运行记录读取桥接（构造器回填）：取消终态反查复用。 */
  getRun?(runId: string): Promise<RunRecord | undefined>;
  /** 运行记录列表桥接（构造器回填）：计数兜底全量拉取复用。 */
  listRuns?(query?: ListRunsOptions, options?: RunReadOptions): Promise<RunRecord[]>;
}

/** 统一关闭守卫与远端错误翻译包装。 */
async function runWrapped<T>(self: RemoteServiceCore, fn: () => Promise<T>): Promise<T> {
  self.assertNotClosed();
  try {
    return await fn();
  } catch (err: any) {
    wrapRemoteError(err);
  }
}

function assertValidRunOffset(offset: number): void {
  if (offset < 0 || offset > SERVER_MAX_OFFSET || !Number.isSafeInteger(offset)) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      `Invalid offset '${offset}': must be a non-negative safe integer <= ${SERVER_MAX_OFFSET}`
    );
  }
}

function isRemoteRunNotFound(err: any): boolean {
  const code = String(err?.code || "");
  return code === "RUN_NOT_FOUND" || code === "NOT_FOUND" || err?.status === 404;
}

/** 远端列表条目的动作引用：短名配合所属包拼成完全限定名，供远端投影错误定位。 */
function remoteSummaryRef(item: { id: string; packageId?: string }): string {
  return item.packageId && !item.id.includes("/") ? `${item.packageId}/${item.id}` : item.id;
}

/** 构造远端发现端口（协议版本校验、列表拉取与过滤）。 */
export function createRemoteDiscovery(self: RemoteServiceCore): DiscoveryPort {
  return {
    async listPackages(): Promise<PackageInfo[]> {
      const raw = await runWrapped(self, () =>
        fetchRemoteInfo(self.serverUrl, self.token, self.transportOptions())
      );

      const protocolVersion = (raw && typeof raw === "object" && raw.protocolVersion) || ACTIONDOCK_PROTOCOL_VERSION;
      if (protocolVersion && typeof protocolVersion === "string") {
        const [remoteMajor] = protocolVersion.split(".");
        const [currentMajor] = ACTIONDOCK_PROTOCOL_VERSION.split(".");
        if (remoteMajor !== currentMajor) {
          throw new ActionDockError(
            PROTOCOL_UNSUPPORTED,
            `PROTOCOL_UNSUPPORTED: Remote server protocol version '${protocolVersion}' is incompatible with expected '${ACTIONDOCK_PROTOCOL_VERSION}'`
          );
        }
      }

      if (Array.isArray(raw)) {
        return raw;
      }
      if (raw && typeof raw === "object") {
        if (Array.isArray(raw.packages)) {
          return raw.packages;
        }
        if (raw.packages && typeof raw.packages === "object") {
          return Object.values(raw.packages);
        }
      }
      return [];
    },

    async listActions(opts?: ListActionsOptions): Promise<ActionSummary[]> {
      self.assertNotClosed();
      const rawList = await fetchRemoteActions(self.serverUrl, self.token, opts?.query, self.transportOptions());
      let summaries: ActionSummary[] = rawList.map((item: any) => ({
        id: item.id,
        description: item.description,
        tags: item.tags,
        inputSchema: item.inputSchema,
        outputSchema: item.outputSchema,
        packageId: item.packageId,
        // 远端执行策略与会话角色经边界校验入口转发：旧服务缺字段为 undefined，残缺或非法值抛 PROTOCOL_UNSUPPORTED
        ...readRemoteActionMetadata(item, remoteSummaryRef(item)),
      }));

      if (opts?.prefix) {
        summaries = summaries.filter((s) => s.id.startsWith(opts.prefix!));
      }
      if (opts?.tags && opts.tags.length > 0) {
        summaries = summaries.filter((s) => opts.tags!.every((t) => s.tags?.includes(t)));
      }
      return summaries;
    },

    async describeAction(ref: ActionRef | string): Promise<ActionSpec> {
      self.assertNotClosed();
      const parsed = parseActionRefLoose(ref);
      const actionRef = formatActionRef(parsed);
      const raw = await fetchRemoteActionShow(self.serverUrl, actionRef, self.token, self.transportOptions());

      return {
        id: raw.id,
        description: raw.description,
        inputSchema: raw.inputSchema,
        outputSchema: raw.outputSchema,
        tags: raw.tags,
        annotations: raw.annotations,
        uses: raw.uses,
        entry: raw.entry,
        filePath: raw.filePath,
        packageId: raw.packageId ?? parsed.packageId,
        // 远端执行策略与会话角色经边界校验入口转发：旧服务缺字段为 undefined，残缺或非法值抛 PROTOCOL_UNSUPPORTED
        ...readRemoteActionMetadata(raw, actionRef),
      };
    },

    async listPlaybooks(opts?: { intent?: string; package?: string }): Promise<PlaybookSummary[]> {
      self.assertNotClosed();
      const rawList = await fetchRemotePlaybooks(self.serverUrl, self.token, {
        ...opts,
        ...self.transportOptions(),
      });
      return rawList.map((item: any) => ({
        id: item.id,
        description: item.description,
        actions: item.actions,
        packageId: item.packageId,
        filePath: item.filePath,
      }));
    },

    async describePlaybook(id: string): Promise<PlaybookSpec> {
      self.assertNotClosed();
      const raw = await fetchRemotePlaybookShow(self.serverUrl, id, self.token, self.transportOptions());
      const parsedPkgId = id.includes("/") ? id.slice(0, id.lastIndexOf("/")) : undefined;
      return {
        id: raw.id,
        description: raw.description,
        actions: raw.actions,
        filePath: raw.filePath,
        content: raw.content,
        packageId: raw.packageId ?? parsedPkgId,
      };
    },
  };
}

/** 构造远端执行端口（同步 run 与异步 start 双语义）。 */
export function createRemoteExecution(self: RemoteServiceCore): ExecutionPort {
  const execute = async (
    ref: ActionRef,
    input: unknown,
    opts: RunOptions | undefined,
    asyncMode: boolean
  ): Promise<RemoteExecutionResult<JsonValue>> => {
    self.assertNotClosed();
    return executeRemoteAction(
      self.serverUrl,
      formatActionRef(parseActionRefLoose(ref)),
      (input ?? {}) as JsonValue,
      {
        configOverrides: opts?.config,
        token: self.token,
        timeoutMs: opts?.timeoutMs ?? self.timeoutMs,
        signal: opts?.signal,
        requestId: opts?.requestId,
        async: asyncMode,
        // 共享执行目标与会话引用原样随请求发送，普通调用不带这些字段；
        // 会话引用的能力前置校验由 executeRemoteAction 在派发前完成
        sharedTarget: opts?.sharedTarget,
        sessionId: opts?.sessionId,
        ...self.transportOptions(),
      }
    );
  };

  return {
    run(ref: ActionRef, input?: unknown, opts?: RunOptions): Promise<ExecutionResult> {
      return execute(ref, input, opts, false);
    },

    async start(ref: ActionRef, input?: unknown, opts?: RunOptions): Promise<ExecutionTicket> {
      const res = await execute(ref, input, opts, true);
      if (!res.ok) {
        return { runId: res.runId, status: "failed", result: Promise.resolve(res) };
      }

      const { runId } = res;
      const { signal, timeoutMs, requestId } = opts ?? {};
      let result: Promise<ExecutionResult> | undefined;
      return {
        runId,
        status: res.status ?? "running",
        get result() {
          return result ??= self.waitForRunCompletion(runId, signal, timeoutMs, requestId);
        },
      };
    },
  };
}

/** 构造远端运行记录端口（分页拉取、计数兜底与取消终态诚实化）。 */
export function createRemoteRuns(self: RemoteServiceCore): RunsPort {
  const fetchRunsPage = (
    query: ListRunsOptions | undefined,
    page: { limit: number; offset: number; withTotal?: boolean },
    signal: AbortSignal | undefined
  ) =>
    fetchRemoteRuns(self.serverUrl, self.token, {
      packageId: query?.packageId,
      actionId: query?.actionId,
      status: query?.status,
      channel: query?.channel,
      view: query?.view,
      since: query?.since,
      until: query?.until,
      rootRunId: query?.rootRunId,
      parentRunId: query?.parentRunId,
      withTotal: page.withTotal ?? query?.withTotal,
      intent: query?.intent,
      limit: page.limit,
      offset: page.offset,
      requestIds: query?.requestIds,
      ...self.transportOptions(),
      signal,
    });

  const runRunsQuery = async <T>(
    query: ListRunsOptions | undefined,
    options: RunReadOptions | undefined,
    fn: (signal: AbortSignal | undefined) => Promise<T>
  ): Promise<T> => {
    self.assertNotClosed();
    const effectiveSignal = options?.signal ?? query?.signal;
    try {
      return await fn(effectiveSignal);
    } catch (err: any) {
      if (effectiveSignal?.aborted || err?.name === "AbortError") {
        throw createAbortError(effectiveSignal?.reason ?? err);
      }
      wrapRemoteError(err);
    }
  };

  return {
    list(query?: ListRunsOptions, options?: RunReadOptions): Promise<RunRecord[]> {
      return runRunsQuery(query, options, async (effectiveSignal) => {
        if (query?.offset !== undefined) {
          assertValidRunOffset(query.offset);
        }

        const requestedLimit = query?.limit;
        let offset = query?.offset ?? 0;
        const allItems: RunRecord[] = [];

        while (true) {
          if (effectiveSignal?.aborted) {
            throw createAbortError(effectiveSignal.reason);
          }

          let batchLimit = SERVER_MAX_PAGE_SIZE;
          if (requestedLimit !== undefined) {
            const remaining = requestedLimit - allItems.length;
            if (remaining <= 0) break;
            batchLimit = Math.min(remaining, SERVER_MAX_PAGE_SIZE);
          }

          const res = await fetchRunsPage(query, { limit: batchLimit, offset }, effectiveSignal);

          if (effectiveSignal?.aborted) {
            throw createAbortError(effectiveSignal.reason);
          }

          const items = res.items || [];
          if (items.length === 0) break;

          allItems.push(...items);
          offset += items.length;

          if (requestedLimit !== undefined && allItems.length >= requestedLimit) break;
          if (typeof res.total === "number" && offset >= res.total) break;
          if (items.length < batchLimit) break;

          assertValidRunOffset(offset);
        }

        return allItems;
      });
    },

    count(query?: ListRunsOptions, options?: RunReadOptions): Promise<number> {
      return runRunsQuery(query, options, async (effectiveSignal) => {
        const res = await fetchRunsPage(query, { limit: 1, offset: 0, withTotal: true }, effectiveSignal);
        if (typeof res.total === "number") {
          return res.total;
        }
        const all = await self.listRuns!({ ...query, limit: undefined, offset: undefined }, options);
        return all.length;
      });
    },

    async get(runId: string, options?: RunReadOptions): Promise<RunRecord | undefined> {
      self.assertNotClosed();
      try {
        return await fetchRemoteRun(self.serverUrl, runId, self.token, {
          ...self.transportOptions(),
          signal: options?.signal,
        });
      } catch (err: any) {
        if (options?.signal?.aborted || err?.name === "AbortError") {
          throw createAbortError(options?.signal?.reason ?? err);
        }
        if (isRemoteRunNotFound(err)) {
          return undefined;
        }
        throw err;
      }
    },

    async cancel(runId: string, reason?: string): Promise<CancelResult> {
      self.assertNotClosed();
      try {
        const res = await cancelRemoteRun(self.serverUrl, runId, self.token, reason, self.transportOptions());
        return { outcome: "requested", runId: res.runId };
      } catch (err: any) {
        const code = String(err?.code || "");
        if (code === "RUN_ALREADY_FINISHED") {
          const status = resolveTerminalStatusFromError(err);
          if (status) {
            return { outcome: "already_terminal", runId, status };
          }
          // 无真实终态可提取（响应体缺 status 且反查失败）：严禁仍报 failed 终态。
          // 反查真实状态失败时透传携带真实消息的 RUN_ALREADY_FINISHED 错误，
          // 上游（如 cancelRunWithBoundedTimeout）会将其归类为 resultUnknown，
          // 与「requested 仅表示已请求，resultUnknown 要诚实」原则对齐。
          try {
            const run = await self.getRun!(runId);
            if (run?.status && isTerminalRunStatus(run.status)) {
              return { outcome: "already_terminal", runId, status: run.status };
            }
          } catch {}
          throw err;
        }
        if (isRemoteRunNotFound(err)) {
          return { outcome: "not_found", runId };
        }
        throw err;
      }
    },

    clear(opts?: { packageId?: string; actionId?: string; status?: string; olderThanMs?: number; keep?: number }): Promise<number> {
      return runWrapped(self, async () =>
        (await clearRemoteRuns(self.serverUrl, self.token, { ...opts, ...self.transportOptions() })).clearedCount ?? 0
      );
    },

    cleanExpired(policy?: RunsRetentionPolicy): Promise<number> {
      return runWrapped(self, async () =>
        (await cleanExpiredRemoteRuns(self.serverUrl, self.token, { ...policy, ...self.transportOptions() })).cleanedCount ?? 0
      );
    },
  };
}

/** 构造远端事件端口（SSE 流订阅）。 */
export function createRemoteEvents(self: RemoteServiceCore): EventsPort {
  return {
    events(runId: string, opts?: RunEventSubscriptionOptions): AsyncIterable<ExecutionEvent> {
      self.assertNotClosed();
      async function* stream(): AsyncIterable<ExecutionEvent> {
        self.assertNotClosed();
        for await (const event of streamRemoteEvents(self.serverUrl, runId, self.token, {
          ...opts,
          ...self.transportOptions(),
        })) {
          self.assertNotClosed();
          yield event;
        }
      }
      return stream();
    },
  };
}

/** 构造远端管理端口（配置与状态）。 */
export function createRemoteManagement(
  self: RemoteServiceCore
): {
  config: ConfigPort;
  state: StatePort;
} {
  const stateOpts = (
    packageId: string,
    actionId: string | undefined,
    opts?: StateScopeOptions,
    extra?: { ttl?: number; prefix?: string; all?: boolean }
  ) => ({
    package: packageId || undefined,
    action: actionId ?? undefined,
    namespace: opts?.namespace,
    ...extra,
    ...self.transportOptions(),
  });

  return {
    config: {
      get(packageId: string, key: string): Promise<ConfigValueView> {
        return runWrapped(self, async () => {
          assertConcreteConfigKey(key);
          // 严格单项读取已保证恰一项且键匹配，直接消费，不伪造未命中视图掩盖契约错误。
          const response = await fetchRemoteConfigItem(
            self.serverUrl,
            key,
            self.token,
            packageId || undefined,
            self.transportOptions()
          );
          return response.items[0];
        });
      },

      set(packageId: string, key: string, value: JsonValue): Promise<void> {
        return runWrapped(self, async () => {
          assertConcreteConfigKey(key);
          await setRemoteConfig(self.serverUrl, key, value, self.token, packageId || undefined, self.transportOptions());
        });
      },

      delete(packageId: string, key: string): Promise<boolean> {
        return runWrapped(self, async () => {
          assertConcreteConfigKey(key);
          const res = await deleteRemoteConfig(
            self.serverUrl,
            key,
            self.token,
            packageId || undefined,
            self.transportOptions()
          );
          return Boolean(res?.deleted ?? true);
        });
      },

      list(packageId: string): Promise<ConfigValueView[]> {
        return runWrapped(self, async () =>
          // 归一化边界已强校验完整视图，直接消费，不再叠加兜底。
          (await fetchRemoteConfig(self.serverUrl, self.token, packageId || undefined, self.transportOptions())).items
        );
      },
    },

    state: {
      get<T extends JsonValue = JsonValue>(
        packageId: string,
        actionId: string,
        key: string,
        opts?: StateScopeOptions
      ): Promise<T | undefined> {
        return runWrapped(self, async () => {
          try {
            const res = await getRemoteStateKey(self.serverUrl, key, self.token, stateOpts(packageId, actionId, opts));
            if (res === undefined) return undefined;
            return (opts?.detail ? res : res?.value !== undefined ? res.value : res) as T;
          } catch (err: any) {
            if (isRemoteStateKeyNotFound(err)) return undefined;
            throw err;
          }
        });
      },

      set<T extends JsonValue = JsonValue>(
        packageId: string,
        actionId: string,
        key: string,
        value: T,
        opts?: StateScopeOptions
      ): Promise<void> {
        return runWrapped(self, async () => {
          await setRemoteStateKey(self.serverUrl, key, value, self.token, stateOpts(packageId, actionId, opts, { ttl: opts?.ttl }));
        });
      },

      delete(packageId: string, actionId: string, key: string, opts?: StateScopeOptions): Promise<boolean> {
        return runWrapped(self, async () => {
          try {
            const res = await deleteRemoteStateKey(self.serverUrl, key, self.token, stateOpts(packageId, actionId, opts));
            return Boolean(res?.deleted ?? true);
          } catch (err: any) {
            if (isRemoteStateKeyNotFound(err)) return false;
            throw err;
          }
        });
      },

      list(packageId: string, actionId?: string, opts?: StateScopeOptions): Promise<string[]> {
        return runWrapped(self, async () =>
          (await fetchRemoteStateList(self.serverUrl, self.token, stateOpts(packageId, actionId, opts, { prefix: opts?.prefix }))).keys || []
        );
      },

      clear(packageId: string, actionId?: string, opts?: StateScopeOptions): Promise<number> {
        return runWrapped(self, async () =>
          (await clearRemoteState(self.serverUrl, self.token, stateOpts(packageId, actionId, opts, { prefix: opts?.prefix, all: opts?.all }))).clearedCount ?? 0
        );
      },

      async listEntries(_packageId: string, _opts?: any): Promise<StateEntry[]> {
        self.assertNotClosed();
        throw new ActionDockError(
          CAPABILITY_UNAVAILABLE,
          "CAPABILITY_UNAVAILABLE: listStateEntries is not supported on remote service"
        );
      },
    },
  };
}

/**
 * 从远端 RUN_ALREADY_FINISHED 错误中提取真实终态状态。
 *
 * 提取链：响应体 errorData.status → details.status → 错误消息内
 * "with status '...'" 字面量。仅接受真实存在于响应中的终态字面量
 * （isTerminalRunStatus 收敛判定），严禁在状态不可知时仍报任何终态。
 */
function resolveTerminalStatusFromError(err: any): TerminalRunStatus | undefined {
  const candidates = [
    (err as any)?.errorData?.status,
    (err as any)?.details?.status,
  ];
  const message = typeof err?.message === "string" ? err.message : "";
  const messageMatch = message.match(/with status '([^']+)'/);
  if (messageMatch) {
    candidates.push(messageMatch[1]);
  }
  for (const candidate of candidates) {
    if (typeof candidate === "string" && isTerminalRunStatus(candidate)) {
      return candidate;
    }
  }
  return undefined;
}
