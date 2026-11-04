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
import {
  ActionDockError,
  ACTION_CANCELLED,
  CAPABILITY_UNAVAILABLE,
  INVALID_ARGUMENT,
  TIMEOUT,
} from "../errors";
import { createAbortError } from "../utils/abort-error";
import type {
  CancelResult,
  ExecutionTicket,
} from "../execution/types";
import type { RunOptions } from "../invocation/types";
import {
  cancelRemoteRun,
  clearRemoteRuns,
  cleanExpiredRemoteRuns,
  clearRemoteState,
  deleteRemoteConfig,
  deleteRemoteStateKey,
  executeRemoteAction,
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
import { formatTerminalRunResult, pollRunCompletion } from "./remote-polling";
import { streamRemoteEvents } from "./sse-stream";
import { type Clock, SystemClock } from "../storage/clock";
import { isTerminalRunStatus, type StateEntry, type TerminalRunStatus } from "../storage/types";
import {
  ACTIONDOCK_PROTOCOL_VERSION,
  PROTOCOL_UNSUPPORTED,
  SERVICE_CLOSED,
  type ConfigValueView,
  type ListRunsOptions,
  type RemoteServiceOptions,
  type StateScopeOptions,
} from "./types";
import type {
  ActionDockService,
  ConfigPort,
  ConnectActionDockOptions,
  DiscoveryPort,
  EventsPort,
  ExecutionPort,
  RunEventSubscriptionOptions,
  RunsPort,
  StatePort,
} from "./types";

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

/**
 * 远程 ActionDockService 端口实现。
 * 封装与远端 ActionDock 服务的 HTTP / SSE 协议交互，
 * 遵循统一的 Service Ports 契约。
 */
export class RemoteActionDockService implements ActionDockService {
  public readonly serverUrl: string;
  public readonly token?: string;
  public readonly timeoutMs?: number;
  public readonly baseTimeoutMs: number;
  public readonly allowInsecureHttp?: boolean;
  public readonly insecure?: boolean;
  public readonly dispatcher?: unknown;
  public readonly clock: Clock;
  /** 统一传输选项单一事实源：全部远端调用共享同一组传输参数展开 */
  public transportOptions!: () => {
    allowInsecureHttp?: boolean;
    insecure?: boolean;
    dispatcher?: unknown;
  };
  private isClosed = false;

  public readonly discovery: DiscoveryPort;
  public readonly execution: ExecutionPort;
  public readonly runs: RunsPort;
  public readonly events: EventsPort;
  public readonly management?: {
    config: ConfigPort;
    state: StatePort;
  };

  constructor(options: (ConnectActionDockOptions | RemoteServiceOptions) & { clock?: Clock }) {
    if (!options.serverUrl) {
      throw new ActionDockError(INVALID_ARGUMENT, "serverUrl is required for RemoteActionDockService");
    }
    this.serverUrl = options.serverUrl;
    this.token = options.token;
    this.timeoutMs = options.timeoutMs;
    this.baseTimeoutMs = options.baseTimeoutMs ?? 60000;
    this.allowInsecureHttp = options.allowInsecureHttp;
    this.insecure = options.insecure;
    this.dispatcher = options.dispatcher;
    this.clock = options.clock ?? new SystemClock();

    const self = this;

    // 统一传输选项单一事实源：全部远端调用共享同一组传输参数展开
    self.transportOptions = () => ({
      allowInsecureHttp: this.allowInsecureHttp,
      insecure: this.insecure,
      dispatcher: this.dispatcher,
    });

    this.discovery = {
      async listPackages(): Promise<PackageInfo[]> {
        self.assertNotClosed();
        let raw: any;
        try {
          raw = await fetchRemoteInfo(self.serverUrl, self.token, {
            ...self.transportOptions(),
          });
        } catch (err: any) {
          wrapRemoteError(err);
        }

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
        const rawList = await fetchRemoteActions(self.serverUrl, self.token, opts?.query, {
          ...self.transportOptions(),
        });
        let summaries: ActionSummary[] = rawList.map((item: any) => ({
          id: item.id,
          description: item.description,
          tags: item.tags,
          inputSchema: item.inputSchema,
          outputSchema: item.outputSchema,
          packageId: item.packageId,
        }));

        if (opts?.prefix) {
          summaries = summaries.filter((s) => s.id.startsWith(opts.prefix!));
        }
        if (opts?.tags && opts.tags.length > 0) {
          summaries = summaries.filter((s) =>
            opts.tags!.every((t) => s.tags?.includes(t))
          );
        }
        return summaries;
      },

      async describeAction(ref: ActionRef | string): Promise<ActionSpec> {
        self.assertNotClosed();
        const parsed = parseActionRefLoose(ref);
        const actionId = formatActionRef(parsed);
        const raw = await fetchRemoteActionShow(self.serverUrl, actionId, self.token, {
          ...self.transportOptions(),
        });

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
        const raw = await fetchRemotePlaybookShow(self.serverUrl, id, self.token, {
          ...self.transportOptions(),
        });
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

    this.execution = {
      async run(
        ref: ActionRef,
        input?: unknown,
        opts?: RunOptions
      ): Promise<ExecutionResult> {
        self.assertNotClosed();
        const actionId = formatActionRef(parseActionRefLoose(ref));

        return executeRemoteAction(
          self.serverUrl,
          actionId,
          (input ?? {}) as JsonValue,
          {
            configOverrides: opts?.config,
            token: self.token,
            timeoutMs: opts?.timeoutMs ?? self.timeoutMs,
            signal: opts?.signal,
            requestId: opts?.requestId,
            async: false,
            ...self.transportOptions(),
          }
        );
      },

      async start(
        ref: ActionRef,
        input?: unknown,
        opts?: RunOptions
      ): Promise<ExecutionTicket> {
        self.assertNotClosed();
        const actionId = formatActionRef(parseActionRefLoose(ref));

        const res = await executeRemoteAction(
          self.serverUrl,
          actionId,
          (input ?? {}) as JsonValue,
          {
            configOverrides: opts?.config,
            token: self.token,
            timeoutMs: opts?.timeoutMs ?? self.timeoutMs,
            signal: opts?.signal,
            requestId: opts?.requestId,
            async: true,
            ...self.transportOptions(),
          }
        );

        if (!res.ok) {
          return {
            runId: res.runId,
            status: "failed",
            result: Promise.resolve(res),
          };
        }

        const runId = (res as any).runId || (res.data as any)?.runId;
        const status = (res as any).status || (res.data as any)?.status || "running";

        return {
          runId,
          status,
          result: self.waitForRunCompletion(runId, opts?.signal, opts?.timeoutMs),
        };
      },
    };

    this.runs = {
      async list(query?: ListRunsOptions, options?: import("./types").RunReadOptions): Promise<RunRecord[]> {
        self.assertNotClosed();
        const effectiveSignal = options?.signal ?? query?.signal;
        try {
          const SERVER_MAX_PAGE_SIZE = 500;
          const SERVER_MAX_OFFSET = 100_000;

          if (query?.offset !== undefined && (query.offset < 0 || query.offset > SERVER_MAX_OFFSET || !Number.isSafeInteger(query.offset))) {
            throw new ActionDockError(
              INVALID_ARGUMENT,
              `Invalid offset '${query.offset}': must be a non-negative safe integer <= ${SERVER_MAX_OFFSET}`
            );
          }

          const requestedLimit = query?.limit;
          let offset = query?.offset ?? 0;
          const allItems: RunRecord[] = [];

          while (true) {
            if (effectiveSignal?.aborted) {
              throw createAbortError(effectiveSignal.reason);
            }

            if (offset > SERVER_MAX_OFFSET) {
              throw new ActionDockError(
                INVALID_ARGUMENT,
                `Invalid offset '${offset}': must be a non-negative safe integer <= ${SERVER_MAX_OFFSET}`
              );
            }

            let batchLimit = SERVER_MAX_PAGE_SIZE;
            if (requestedLimit !== undefined) {
              const remaining = requestedLimit - allItems.length;
              if (remaining <= 0) {
                break;
              }
              batchLimit = Math.min(remaining, SERVER_MAX_PAGE_SIZE);
            }

            const res = await fetchRemoteRuns(self.serverUrl, self.token, {
              packageId: query?.packageId,
              actionId: query?.actionId,
              status: query?.status,
              channel: query?.channel,
              view: query?.view,
              since: query?.since,
              until: query?.until,
              rootRunId: query?.rootRunId,
              parentRunId: query?.parentRunId,
              withTotal: query?.withTotal,
              intent: query?.intent,
              limit: batchLimit,
              offset,
              requestIds: query?.requestIds,
              ...self.transportOptions(),
              signal: effectiveSignal,
            });

            if (effectiveSignal?.aborted) {
              throw createAbortError(effectiveSignal.reason);
            }

            const items = res.items || [];
            if (items.length === 0) {
              break;
            }

            allItems.push(...items);
            offset += items.length;

            if (requestedLimit !== undefined && allItems.length >= requestedLimit) {
              break;
            }

            if (typeof res.total === "number" && offset >= res.total) {
              break;
            }

            if (items.length < batchLimit) {
              break;
            }

            if (offset > SERVER_MAX_OFFSET) {
              throw new ActionDockError(
                INVALID_ARGUMENT,
                `Invalid offset '${offset}': must be a non-negative safe integer <= ${SERVER_MAX_OFFSET}`
              );
            }
          }

          return allItems;
        } catch (err: any) {
          if (effectiveSignal?.aborted || err?.name === "AbortError") {
            throw createAbortError(effectiveSignal?.reason ?? err);
          }
          wrapRemoteError(err);
        }
      },

      async count(query?: ListRunsOptions, options?: import("./types").RunReadOptions): Promise<number> {
        self.assertNotClosed();
        const effectiveSignal = options?.signal ?? query?.signal;
        try {
          const res = await fetchRemoteRuns(self.serverUrl, self.token, {
            packageId: query?.packageId,
            actionId: query?.actionId,
            status: query?.status,
            channel: query?.channel,
            view: query?.view,
            since: query?.since,
            until: query?.until,
            rootRunId: query?.rootRunId,
            parentRunId: query?.parentRunId,
            withTotal: true,
            intent: query?.intent,
            limit: 1,
            offset: 0,
            requestIds: query?.requestIds,
            ...self.transportOptions(),
            signal: effectiveSignal,
          });
          if (typeof res.total === "number") {
            return res.total;
          }
          const all = await self.runs.list(
            { ...query, limit: undefined, offset: undefined },
            options
          );
          return all.length;
        } catch (err: any) {
          if (effectiveSignal?.aborted || err?.name === "AbortError") {
            throw createAbortError(effectiveSignal?.reason ?? err);
          }
          wrapRemoteError(err);
        }
      },

      async get(runId: string, options?: import("./types").RunReadOptions): Promise<RunRecord | undefined> {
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
          const code = String(err?.code || "");
          if (code === "RUN_NOT_FOUND" || code === "NOT_FOUND" || err?.status === 404) {
            return undefined;
          }
          throw err;
        }
      },

      async cancel(runId: string, reason?: string): Promise<CancelResult> {
        self.assertNotClosed();
        try {
          const res = await cancelRemoteRun(self.serverUrl, runId, self.token, reason, {
            ...self.transportOptions(),
          });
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
              const run = await self.runs.get(runId);
              if (run?.status && isTerminalRunStatus(run.status)) {
                return { outcome: "already_terminal", runId, status: run.status };
              }
            } catch {}
            throw err;
          }
          if (code === "RUN_NOT_FOUND" || code === "NOT_FOUND" || err?.status === 404) {
            return { outcome: "not_found", runId };
          }
          throw err;
        }
      },

      async clear(opts?: { packageId?: string; actionId?: string; status?: string; olderThanMs?: number; keep?: number }): Promise<number> {
        self.assertNotClosed();
        try {
          const res = await clearRemoteRuns(self.serverUrl, self.token, {
            ...opts,
            ...self.transportOptions(),
          });
          return res.clearedCount ?? 0;
        } catch (err: any) {
          wrapRemoteError(err);
        }
      },

      async cleanExpired(policy?: import("../storage/types").RunsRetentionPolicy): Promise<number> {
        self.assertNotClosed();
        try {
          const res = await cleanExpiredRemoteRuns(self.serverUrl, self.token, {
            ...policy,
            ...self.transportOptions(),
          });
          return res.cleanedCount ?? 0;
        } catch (err: any) {
          wrapRemoteError(err);
        }
      },
    };

    this.events = {
      events(
        runId: string,
        opts?: RunEventSubscriptionOptions
      ): AsyncIterable<ExecutionEvent> {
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

    if (options?.enableManagement !== false) {
      this.management = {
        config: {
          async get(packageId: string, key: string): Promise<ConfigValueView> {
            self.assertNotClosed();
            assertConcreteConfigKey(key);
            try {
              const response = await fetchRemoteConfigItem(self.serverUrl, key, self.token, packageId || undefined, {
                ...self.transportOptions(),
              });
              // 严格单项读取已保证恰一项且键匹配，直接消费，不伪造未命中视图掩盖契约错误。
              return response.items[0];
            } catch (err: any) {
              wrapRemoteError(err);
            }
          },

          async set(packageId: string, key: string, value: JsonValue): Promise<void> {
            self.assertNotClosed();
            assertConcreteConfigKey(key);
            try {
              await setRemoteConfig(self.serverUrl, key, value, self.token, packageId || undefined, {
                ...self.transportOptions(),
              });
            } catch (err: any) {
              wrapRemoteError(err);
            }
          },

          async delete(packageId: string, key: string): Promise<boolean> {
            self.assertNotClosed();
            assertConcreteConfigKey(key);
            try {
              const res = await deleteRemoteConfig(self.serverUrl, key, self.token, packageId || undefined, {
                ...self.transportOptions(),
              });
              return Boolean(res?.deleted ?? true);
            } catch (err: any) {
              wrapRemoteError(err);
            }
          },

          async list(packageId: string): Promise<ConfigValueView[]> {
            self.assertNotClosed();
            try {
              const res = await fetchRemoteConfig(self.serverUrl, self.token, packageId || undefined, {
                ...self.transportOptions(),
              });
              // 归一化边界已强校验完整视图，直接消费，不再叠加兜底。
              return res.items;
            } catch (err: any) {
              wrapRemoteError(err);
            }
          },
        },

        state: {
          async get<T extends JsonValue = JsonValue>(
            packageId: string,
            actionId: string,
            key: string,
            opts?: StateScopeOptions
          ): Promise<T | undefined> {
            self.assertNotClosed();
            try {
              const res = await getRemoteStateKey(self.serverUrl, key, self.token, {
                package: packageId || undefined,
                action: actionId ?? undefined,
                namespace: opts?.namespace,
                ...self.transportOptions(),
              });
              if (res === undefined) return undefined;
              if (opts?.detail) {
                return res as T;
              }
              return (res?.value !== undefined ? res.value : res) as T;
            } catch (err: any) {
              if (isRemoteStateKeyNotFound(err)) {
                return undefined;
              }
              wrapRemoteError(err);
            }
          },

          async set<T extends JsonValue = JsonValue>(
            packageId: string,
            actionId: string,
            key: string,
            value: T,
            opts?: StateScopeOptions
          ): Promise<void> {
            self.assertNotClosed();
            try {
              await setRemoteStateKey(self.serverUrl, key, value, self.token, {
                package: packageId || undefined,
                action: actionId ?? undefined,
                namespace: opts?.namespace,
                ttl: opts?.ttl,
                ...self.transportOptions(),
              });
            } catch (err: any) {
              wrapRemoteError(err);
            }
          },

          async delete(
            packageId: string,
            actionId: string,
            key: string,
            opts?: StateScopeOptions
          ): Promise<boolean> {
            self.assertNotClosed();
            try {
              const res = await deleteRemoteStateKey(self.serverUrl, key, self.token, {
                package: packageId || undefined,
                action: actionId ?? undefined,
                namespace: opts?.namespace,
                ...self.transportOptions(),
              });
              return Boolean(res?.deleted ?? true);
            } catch (err: any) {
              if (isRemoteStateKeyNotFound(err)) {
                return false;
              }
              wrapRemoteError(err);
            }
          },

          async list(
            packageId: string,
            actionId?: string,
            opts?: StateScopeOptions
          ): Promise<string[]> {
            self.assertNotClosed();
            try {
              const res = await fetchRemoteStateList(self.serverUrl, self.token, {
                package: packageId || undefined,
                action: actionId ?? undefined,
                namespace: opts?.namespace,
                prefix: opts?.prefix,
                ...self.transportOptions(),
              });
              return res.keys || [];
            } catch (err: any) {
              wrapRemoteError(err);
            }
          },

          async clear(
            packageId: string,
            actionId?: string,
            opts?: StateScopeOptions
          ): Promise<number> {
            self.assertNotClosed();
            try {
              const res = await clearRemoteState(self.serverUrl, self.token, {
                package: packageId || undefined,
                action: actionId ?? undefined,
                namespace: opts?.namespace,
                prefix: opts?.prefix,
                all: opts?.all,
                ...self.transportOptions(),
              });
              return res.clearedCount ?? 0;
            } catch (err: any) {
              wrapRemoteError(err);
            }
          },

          async listEntries(
            _packageId: string,
            _opts?: any
          ): Promise<StateEntry[]> {
            self.assertNotClosed();
            throw new ActionDockError(
              CAPABILITY_UNAVAILABLE,
              "CAPABILITY_UNAVAILABLE: listStateEntries is not supported on remote service"
            );
          },
        },
      };
    }
  }

  private assertNotClosed(): void {
    if (this.isClosed) {
      throw new ActionDockError(
        SERVICE_CLOSED,
        "RemoteActionDockService is closed"
      );
    }
  }

  async info(): Promise<PackageInfo[]> {
    return this.discovery.listPackages();
  }

  private async waitForRunCompletion(
    runId: string,
    signal?: AbortSignal,
    timeoutMs?: number
  ): Promise<ExecutionResult> {
    const startTime = this.clock.monotonic();
    const maxWaitMs = Math.max(this.baseTimeoutMs, timeoutMs ?? 0);

    // 服务已关闭时的统一失败结果
    const closedResult = () => ({
      ok: false as const,
      runId,
      error: {
        code: SERVICE_CLOSED,
        message: "RemoteActionDockService is closed",
      },
    });

    // 外部取消信号已触发时的统一取消结果
    const cancelledResult = () => ({
      ok: false as const,
      runId,
      error: {
        code: ACTION_CANCELLED,
        message: "Action execution was cancelled",
      },
    });

    if (signal?.aborted) {
      return cancelledResult();
    }

    if (this.isClosed) {
      return closedResult();
    }

    const internalController = new AbortController();
    let sseTimedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    if (maxWaitMs > 0 && maxWaitMs !== Infinity) {
      timer = setTimeout(() => {
        sseTimedOut = true;
        internalController.abort();
      }, maxWaitMs);
    }

    const onAbort = () => {
      internalController.abort();
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      for await (const evt of this.events.events(runId, { signal: internalController.signal })) {
        if (evt.type === "finish") {
          const res = (evt as any).result || (evt as any).data || evt;
          if (typeof res?.ok === "boolean") {
            return res;
          }
        }
      }
    } catch (err: any) {
      if (err?.code === SERVICE_CLOSED || this.isClosed) {
        return closedResult();
      }
      if (!signal?.aborted && !sseTimedOut) {
        console.warn(
          `[ActionDock] SSE event stream unavailable for run '${runId}', falling back to polling: ${err?.message || String(err)}`
        );
      }
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    }

    if (signal?.aborted) {
      return cancelledResult();
    }

    const remainingWaitMs = Math.max(0, maxWaitMs - (this.clock.monotonic() - startTime));
    if (remainingWaitMs <= 0) {
      if (this.isClosed) {
        return closedResult();
      }
      try {
        const run = await this.runs.get(runId);
        if (run && isTerminalRunStatus(run.status)) {
          return formatTerminalRunResult(run, runId);
        }
      } catch (err: any) {
        if (err?.code === SERVICE_CLOSED || this.isClosed) {
          return closedResult();
        }
        throw err;
      }
      const waitedMs = Math.round(this.clock.monotonic() - startTime);
      return {
        ok: false,
        runId,
        error: {
          code: TIMEOUT,
          message: `Timed out waiting for run '${runId}' completion after ${waitedMs}ms`,
        },
      };
    }

    return pollRunCompletion(
      {
        baseTimeoutMs: this.baseTimeoutMs,
        isClosed: () => this.isClosed,
        getRun: (id) => this.runs.get(id),
        clock: this.clock,
      },
      runId,
      signal,
      remainingWaitMs,
      startTime,
      maxWaitMs
    );
  }

  async close(_options?: { timeoutMs?: number; graceMs?: number }): Promise<void> {
    if (this.isClosed) {
      return;
    }
    this.isClosed = true;
  }
}
