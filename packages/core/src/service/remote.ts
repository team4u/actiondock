import { scheduleDeadline } from "../utils/deadline-timer";
import type { ExecutionResult } from "@actiondock/sdk";
import type { PackageInfo } from "../package/types";
import { ActionDockError, INVALID_ARGUMENT, SERVICE_CLOSED, SERVICE_RESULT_UNKNOWN, TIMEOUT } from "../errors";
import { isRemoteTerminalResult } from "../client/actions";
import { sanitizeStringWithToken } from "../security/sanitize";
import { pollRunCompletion } from "./remote-polling";
import { type Clock, SystemClock } from "../storage/clock";
import {
  type ConnectActionDockOptions,
  type ConfigPort,
  type DiscoveryPort,
  type EventsPort,
  type ExecutionPort,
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
  private readonly closeController = new AbortController();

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
      transportOptions: () => this.transportOptions(),
      assertNotClosed: () => this.assertNotClosed(),
      waitForRunCompletion: (runId, signal, timeoutMs, requestId) =>
        this.waitForRunCompletion(runId, signal, timeoutMs, requestId),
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
    if (this.closeController.signal.aborted) {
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
    timeoutMs?: number,
    requestId?: string
  ): Promise<ExecutionResult> {
    const maxWaitMs = Math.max(this.baseTimeoutMs, timeoutMs ?? 0);
    const deadline = new AbortController();
    const waitSignal = AbortSignal.any([
      this.closeController.signal,
      deadline.signal,
      ...(signal ? [signal] : []),
    ]);
    const cancelTimeout = maxWaitMs > 0 && Number.isFinite(maxWaitMs) ? scheduleDeadline(Date.now() + maxWaitMs, () => {
      deadline.abort(new ActionDockError(TIMEOUT, `Timed out waiting for run '${runId}' after ${maxWaitMs}ms`));
    }) : undefined;
    const expiresAt = this.clock.monotonic() + (maxWaitMs > 0 ? maxWaitMs : Infinity);
    const describeError = (err: unknown) => sanitizeStringWithToken(
      err instanceof Error ? err.message : String(err), this.token
    );

    try {
      waitSignal.throwIfAborted();
      try {
        for await (const evt of this.events.events(runId, { signal: waitSignal })) {
          if (evt.type === "finish") {
            if (isRemoteTerminalResult(evt.result, runId)) {
              return evt.result;
            }
            throw new Error(`Invalid terminal event for run '${runId}'`);
          }
        }
      } catch (err) {
        waitSignal.throwIfAborted();
        console.warn(
          `[ActionDock] SSE event stream unavailable for run '${runId}', falling back to polling: ${describeError(err)}`
        );
      }

      return await pollRunCompletion(this.runs, this.clock, runId, waitSignal, expiresAt);
    } catch (err) {
      return {
        ok: false,
        runId,
        error: {
          code: SERVICE_RESULT_UNKNOWN,
          message: `Could not confirm the result for remote run '${runId}': ${describeError(err)}`,
          details: { requestId, resultUnknown: true },
        },
      };
    } finally {
      cancelTimeout?.();
      deadline.abort();
    }
  }

  async close(_options?: { timeoutMs?: number; graceMs?: number }): Promise<void> {
    this.closeController.abort(new ActionDockError(SERVICE_CLOSED, "RemoteActionDockService is closed"));
  }
}
