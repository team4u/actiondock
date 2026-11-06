import type {
  ExecutionResult,
  RunRecord,
} from "@actiondock/sdk";
import type { PackageInfo } from "../package/types";
import { ActionDockError, ACTION_CANCELLED, INVALID_ARGUMENT, SERVICE_CLOSED, TIMEOUT } from "../errors";
import type { RunOptions } from "../invocation/types";
import { formatTerminalRunResult, pollRunCompletion } from "./remote-polling";
import { type Clock, SystemClock } from "../storage/clock";
import { isTerminalRunStatus } from "../storage/types";
import {
  type ConnectActionDockOptions,
  type ConfigPort,
  type DiscoveryPort,
  type EventsPort,
  type ExecutionPort,
  type ListRunsOptions,
  type RemoteServiceOptions,
  type RunsPort,
  type StatePort,
} from "./types";
import type { ActionDockService } from "./types";
import {
  createRemoteDiscovery,
  createRemoteEvents,
  createRemoteExecution,
  createRemoteManagement,
  createRemoteRuns,
  type RemoteServiceCore,
} from "./remote-ports";

/**
 * 远程 ActionDockService 端口实现。
 * 封装与远端 ActionDock 服务的 HTTP / SSE 协议交互，
 * 遵循统一的 Service Ports 契约。
 *
 * 端口装配委托 remote-ports 工厂（单一事实源），构造器只保留
 * 身份字段装配与传输选项单一事实源初始化。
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

    // 统一传输选项单一事实源：全部远端调用共享同一组传输参数展开
    this.transportOptions = () => ({
      allowInsecureHttp: this.allowInsecureHttp,
      insecure: this.insecure,
      dispatcher: this.dispatcher,
    });

    // 端口装配委托独立工厂：运行记录桥接在端口建成后回填，避免端口间构造循环。
    const core: RemoteServiceCore = {
      serverUrl: this.serverUrl,
      token: this.token,
      timeoutMs: this.timeoutMs,
      baseTimeoutMs: this.baseTimeoutMs,
      transportOptions: () => this.transportOptions(),
      assertNotClosed: () => this.assertNotClosed(),
      waitForRunCompletion: (runId, signal, timeoutMs) =>
        this.waitForRunCompletion(runId, signal, timeoutMs),
    };
    this.discovery = createRemoteDiscovery(core);
    this.execution = createRemoteExecution(core);
    this.runs = createRemoteRuns(core);
    core.getRun = (runId) => this.runs.get(runId);
    core.listRuns = (query, options) => this.runs.list(query, options);
    this.events = createRemoteEvents(core);

    if (options.enableManagement !== false) {
      this.management = createRemoteManagement(core);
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
