import {
  decodeBytes,
  encodeBytes,
  type CallOptions,
  type Limits,
  type Logger,
  type OperationReceipt,
  type OutputChunk,
  type ProcessControlInput,
  type ProcessInfo,
  type ProcessListInput,
  type ProcessListResult,
  type ProcessReadInput,
  type ProcessRunInput,
  type ProcessRunResult,
  type ProcessStartInput,
  type ProcessStartResult,
  type ProcessStopInput,
  type ProcessWriteInput,
  type ReadResult,
} from "@actiondock/sdk";
import {
  NOT_FOUND,
  PROCESS_CANCELLED,
  PROCESS_LOST,
  PROCESS_SPAWN_ERROR,
  REQUEST_CONFLICT,
  SERVER_ERROR,
  UNSUPPORTED_CAPABILITY,
  OUTPUT_UNAVAILABLE,
  ProcessError,
} from "../errors";
import { formatProcessScope, checkOwnerAuthorized, hashRequestPayload, toSdkProcessInfo, toStoredProcessRecord } from "./converters";
import { DiagnosticsSink } from "./diagnostics";
import { ProcessQuotaTracker } from "./quotas";
import { ProcessControlManager } from "./control";
import { ContextProcessAPI } from "./context-process";
import { InputDispatcher } from "./input-dispatcher";
import type {
  ProcessDriver,
  ProcessObserver,
} from "./driver";
import {
  MemoryProcessMetadataStore,
  type ProcessMetadataStore,
  type ProcessRequestKey,
  type StoredProcessRecord,
} from "./metadata-store";
import type {
  ManagedProcessRecord,
  ProcessOwner,
} from "./managed-record";
import { ProcessOutputLog, type OutputChunk as InternalOutputChunk } from "./output-log";
import {
  ReservationTable,
  type RequestReservation,
} from "./reservation-table";
import { RunExecutor } from "./run-executor";
import { TerminalOutputCache } from "./terminal-output-cache";

export type {
  ManagedProcessRecord,
  QueuedOperation,
  ProcessOwner,
} from "./managed-record";
export { formatProcessScope } from "./converters";

/** 进程终止原因（与 SDK ProcessInfo.endReason 同源）。 */
export type ProcessTerminationReason = NonNullable<ProcessInfo["endReason"]>;

/** 运行收尾结果：成功交付或失败（含取消与超时）。 */
export type RunDisposeOutcome = "succeeded" | "failed";

/** 进程到达终态的通知事件。 */
export interface ProcessEndedEvent {
  /** 进程标识 */
  processId: string;
  /** 进程归属所有者（内存量快照） */
  owner: ProcessOwner;
  /** 到达的终态 */
  state: "exited" | "failed" | "lost";
  /** 终止原因分类 */
  endReason?: ProcessTerminationReason;
  /** 退出状态详情 */
  exit?: { code: number | null; signal: string | null };
}

/**
 * 进程管理器生命周期监听器。
 * 仅提供机制通知，不承载租约或收尾策略。
 */
export interface ProcessManagerListeners {
  /** 进程到达终态（自然退出、故障或宿主丢失）时同步触发 */
  onProcessEnded?(event: ProcessEndedEvent): void;
  /** 运行级上下文释放时触发，outcome 缺省表示交付结果未知 */
  onRunDisposed?(runId: string, outcome?: RunDisposeOutcome): void | Promise<void>;
}

/** 停止进程的宿主内部选项。 */
export interface ProcessStopOptions {
  /** 终止原因分类，缺省沿用 requested */
  endReason?: ProcessTerminationReason;
}

/**
 * 宿主资源配额配置。
 */
export interface ProcessManagerQuotas {
  /** 每个宿主允许并发存在的活跃进程上限，默认 64 */
  maxActiveProcessesPerHost: number;
  /** 单个进程输出缓冲区保留字节数上限，默认 4MB */
  maxOutputBufferBytesPerProcess: number;
}

/**
 * 进程管理器构造选项。
 */
export interface ProcessManagerOptions {
  /** 宿主纪元代次标识，不传时自动生成 */
  hostEpoch?: string;
  /** 底层进程驱动实例 */
  driver: ProcessDriver;
  /** 元数据存储后端，默认采用内存存储 */
  metadataStore?: ProcessMetadataStore;
  /** 资源限额与配额覆盖 */
  quotas?: Partial<ProcessManagerQuotas>;
  /** 默认单进程硬性资源限额 */
  defaultLimits?: Partial<Limits>;
  /** 进程退出后输出排空宽限期（毫秒），默认 5000 */
  drainDeadlineMs?: number;
  /** 终态保留输出日志最大缓存保留时长（毫秒），默认 10 分钟 (600,000 毫秒) */
  terminalLogRetentionMs?: number;
  /** 可选结构化日志接口，用于透出持久化失败与驱动终止失败等诊断信息 */
  logger?: Logger;
}

function isTerminalState(state: ProcessInfo["state"]): boolean {
  return state === "exited" || state === "failed" || state === "lost";
}








/**
 * 受管进程核心管理器。
 *
 * 职责范畴：
 * - 宿主身份与配额检查（每宿主进程、单进程输出缓冲上限）。
 * - 严格归属所有者鉴权校验（基于 tenantId, principalId, packageInstanceId, generationId）。
 * - 控制权状态机推进（free -> held -> quarantined -> closed）。
 * - 输入队列去重与串行调度执行。
 * - 资源生命周期定时器管理（idleTimeout, maxLifetime, drainDeadline）。
 */
export class ProcessManager {
  public readonly hostEpoch: string;
  public readonly driver: ProcessDriver;
  public readonly metadataStore: ProcessMetadataStore;
  public readonly quotas: ProcessManagerQuotas;
  public readonly defaultLimits: Required<Limits>;
  public readonly drainDeadlineMs: number;
  public readonly terminalLogRetentionMs: number;

  private processes = new Map<string, ManagedProcessRecord>();
  /** 内部诊断日志汇聚器：未注入 logger 时保留最近的持久化与驱动错误，避免静默吞没异常 */
  private readonly diagnosticsSink: DiagnosticsSink;
  /** 同步幂等预占表：以复合键在异步落盘窗口内锁定并发重复请求 */
  private readonly reservationTable: ReservationTable;
  /** 终态输出日志保留缓存：附带 TTL 过期回收与 LRU 淘汰，及墓碑登记 */
  private readonly terminalOutputCache: TerminalOutputCache;
  /** 一次性 run 执行器：仅依赖驱动、错误映射与输入校验，不触碰进程注册表 */
  private readonly runExecutor: RunExecutor;
  /** 控制权仲裁器：独占控制权状态机全部推进路径的唯一持有者 */
  /** 输入调度器：输入队列入队、串行调度与接管原语的唯一持有者 */
  private readonly inputDispatcher: InputDispatcher;
  private readonly quotaTracker: ProcessQuotaTracker;
  private readonly controlManager: ProcessControlManager;
  private readonly listeners: ProcessManagerListeners[] = [];
  private initPromise: Promise<number> | undefined;
  private isShutdown = false;

  constructor(options: ProcessManagerOptions) {
    this.hostEpoch = options.hostEpoch ?? `epoch-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
    this.driver = options.driver;
    this.metadataStore = options.metadataStore ?? new MemoryProcessMetadataStore();

    this.quotas = {
      maxActiveProcessesPerHost: options.quotas?.maxActiveProcessesPerHost ?? 64,
      maxOutputBufferBytesPerProcess:
        options.quotas?.maxOutputBufferBytesPerProcess ?? 4 * 1024 * 1024,
    };

    this.defaultLimits = {
      idleMs: options.defaultLimits?.idleMs ?? 60000,
      lifetimeMs: options.defaultLimits?.lifetimeMs ?? 3600000,
      outputBufferBytes: options.defaultLimits?.outputBufferBytes ?? 4 * 1024 * 1024,
    };

    this.drainDeadlineMs = options.drainDeadlineMs ?? 5000;
    this.terminalLogRetentionMs = options.terminalLogRetentionMs ?? 10 * 60 * 1000;
    this.diagnosticsSink = new DiagnosticsSink({ logger: options.logger });
    this.reservationTable = new ReservationTable();
    this.terminalOutputCache = new TerminalOutputCache({
      retentionMs: this.terminalLogRetentionMs,
    });
    this.runExecutor = new RunExecutor(this.driver);
    this.inputDispatcher = new InputDispatcher(
      {
        persistReceipt: (key, receipt, payloadHash) =>
          this.persistReceipt(key, receipt, payloadHash),
        persistState: (processId, patch) => this.persistState(processId, patch),
        quarantineProcess: (owner, processId, reason) =>
          this.quarantineProcess(owner, processId, reason),
        refreshIdleTimer: (proc) => this.refreshIdleTimer(proc),
        recordDiagnostic: (message, err) => this.recordDiagnostic(message, err),
      }
    );
    this.quotaTracker = new ProcessQuotaTracker({
      processes: this.processes,
      quotas: this.quotas,
      defaultLimits: this.defaultLimits,
    });
    this.controlManager = new ProcessControlManager({
      persistState: (processId, patch) => this.persistState(processId, patch),
      takeoverQueue: (proc, reason) => this.inputDispatcher.takeoverQueue(proc, reason)
    });
  }

  /**
   * 初始化宿主环境，原子性收敛旧宿主遗留的非终态进程。
   * 幂等：重复调用返回同一份缓存 Promise。
   */
  async initialize(): Promise<number> {
    if (!this.initPromise) {
      this.initPromise = this.metadataStore
        .initializeHost(this.hostEpoch)
        .catch((err: unknown) => {
          this.initPromise = undefined;
          this.recordDiagnostic("initializeHost failed", err);
          throw err instanceof ProcessError
            ? err
            : new ProcessError(SERVER_ERROR, `Failed to initialize process host: ${err instanceof Error ? err.message : String(err)}`);
        });
    }
    return this.initPromise;
  }

  /**
   * 惰性收敛入口：所有公共操作前调用，确保崩溃恢复无需平台显式接线。
   */
  private ensureInitialized(): Promise<number> {
    return this.initialize();
  }

  /**
   * 记录内部诊断信息：优先写入注入的 logger，缺失时保留在内存环形缓冲区。
   */
  private recordDiagnostic(message: string, err?: unknown): void {
    this.diagnosticsSink.record(message, err);
  }

  /**
   * 获取最近的内部诊断日志快照（最近条目在前）。
   */
  get recentDiagnostics(): string[] {
    return this.diagnosticsSink.recent();
  }

  /**
   * 异步落盘进程状态：捕获并记录持久化失败，杜绝静默吞没异常。
   */
  private async persistState(processId: string, patch: Partial<StoredProcessRecord>): Promise<void> {
    try {
      await this.metadataStore.updateProcessState(processId, patch);
    } catch (err) {
      this.recordDiagnostic(`Failed to persist state for process '${processId}'`, err);
    }
  }

  /**
   * 异步落盘请求凭据：捕获并记录持久化失败，杜绝静默吞没异常。
   */
  private async persistReceipt(
    key: ProcessRequestKey,
    receipt: OperationReceipt,
    payloadHash?: string
  ): Promise<void> {
    try {
      await this.metadataStore.recordRequest(key, receipt as any, payloadHash);
    } catch (err) {
      this.recordDiagnostic(`Failed to persist receipt for request '${key.requestId}'`, err);
    }
  }

  /**
   * 同步预占幂等请求：跨 await 的检查与落盘窗口内锁定同复合键并发调用。
   * 实现委托给独立持有的预占表，语义详见 ReservationTable.reserve。
   */
  private reserveRequest(
    key: ProcessRequestKey,
    payloadHash: string,
    operation: string
  ): RequestReservation | undefined {
    return this.reservationTable.reserve(key, payloadHash, operation);
  }

  private commitReservation(key: ProcessRequestKey, operation: string, value: unknown): void {
    this.reservationTable.commit(key, operation, value);
  }

  private rejectReservation(key: ProcessRequestKey, operation: string, err: unknown): void {
    this.reservationTable.reject(key, operation, err);
  }

  /**
   * 幂等请求预占包裹器：start/write/control 共用的单一事实源。
   *
   * 统一完成预占编排序列：同步预占拦截并发同 requestId → 请求去重回放
   * （同 requestId 不同负载抛 REQUEST_CONFLICT，命中缓存回放凭据）→
   * 业务体 → catch 以原始错误结算预占（等待方收到真实失败原因）→
   * finally 为既未 commit 也未 reject 的异常逃逸路径兜底释放并唤醒等待方。
   * 新增幂等操作仅需提供 key、payloadHash 与业务体，禁止另拷贝预占序列。
   */
  private async withReservation<T>(args: {
    key: ProcessRequestKey;
    payloadHash: string;
    operation: string;
    /** 幂等去重检查通过后的业务体，返回值轻 commit 结算 */
    body: () => Promise<T>;
  }): Promise<T> {
    const { key, payloadHash, operation, body } = args;

    // 同步预占幂等请求，跨 await 窗口内拦截并发同 requestId 双重执行
    const inFlight = this.reserveRequest(key, payloadHash, operation);
    if (inFlight) {
      return (await inFlight.promise) as T;
    }

    try {
      // 请求去重校验
      const existing = await this.metadataStore.getRequest(key);
      if (existing) {
        if (existing.payloadHash !== payloadHash) {
          throw new ProcessError(REQUEST_CONFLICT, "Request conflict: identical requestId with different payload", {
            requestId: key.requestId,
          });
        }
        const cached = existing.receipt as unknown as T;
        this.commitReservation(key, operation, cached);
        return cached;
      }

      const result = await body();
      this.commitReservation(key, operation, result);
      return result;
    } catch (err) {
      // 失败路径：以原始错误结算预占，等待同 requestId 的并发调用方收到真实失败原因而非固定冲突错误
      this.rejectReservation(key, operation, err);
      throw err;
    } finally {
      // 成功路径已在 commit 中移除预占；失败路径已在 catch 中以原始错误结算；
      // 此处仅为既未 commit 也未 reject 的异常逃逸路径释放预占并唤醒等待方
      this.rejectReservation(key, operation, new ProcessError(
        REQUEST_CONFLICT,
        `Concurrent ${operation} request did not produce a result`,
        { requestId: key.requestId }
      ));
    }
  }

  /**
   * 停止全部受管进程、清理全部定时器并置为关闭态，供宿主优雅退出使用。
   */
  async shutdown(): Promise<void> {
    if (this.isShutdown) {
      return;
    }
    this.isShutdown = true;

    const targets = Array.from(this.processes.values()).filter(
      (proc) =>
        proc.info.state !== "exited" &&
        proc.info.state !== "failed" &&
        proc.info.state !== "lost"
    );

    for (const proc of targets) {
      proc.info.endReason = proc.info.endReason ?? "requested";
      try {
        await this.stop(proc.owner, proc.info.id, {
          requestId: `shutdown-${proc.info.id}`,
          graceMs: 1000,
        });
      } catch (err) {
        this.recordDiagnostic(`Failed to stop process '${proc.info.id}' during shutdown`, err);
      }
    }

    // 防御性清理残余定时器（stop 内部已清理，此处兜底）
    for (const proc of this.processes.values()) {
      if (proc.idleTimer) {
        clearTimeout(proc.idleTimer);
        proc.idleTimer = undefined;
      }
      if (proc.lifetimeTimer) {
        clearTimeout(proc.lifetimeTimer);
        proc.lifetimeTimer = undefined;
      }
      if (proc.drainTimer) {
        clearTimeout(proc.drainTimer);
        proc.drainTimer = undefined;
      }
    }

    this.reservationTable.rejectAll(new ProcessError(PROCESS_CANCELLED, "Process manager has been shut down"));
  }

  private assertNotShutdown(): void {
    if (this.isShutdown) {
      throw new ProcessError(PROCESS_CANCELLED, "Process manager has been shut down");
    }
  }

  /**
   * 为指定所有者与运行上下文创建 ProcessAPI 代理适配器。
   */
  forOwner(owner: ProcessOwner, runId?: string, signal?: AbortSignal): ContextProcessAPI {
    return new ContextProcessAPI(this, owner, runId ?? crypto.randomUUID(), signal, Boolean(runId));
  }

  /**
   * 启动新的受管进程资源。
   * runId 由运行级上下文派生时传入，记录为进程的创建运行，供收尾只清理本次创建的未交付进程。
   */
  async start(
    owner: ProcessOwner,
    input: ProcessStartInput,
    call?: CallOptions,
    runId?: string
  ): Promise<ProcessStartResult> {
    checkOwnerAuthorized(owner, owner);
    await this.ensureInitialized();
    this.assertNotShutdown();

    const scope = formatProcessScope(owner);
    const key: ProcessRequestKey = {
      hostEpoch: this.hostEpoch,
      scope,
      requestId: input.requestId,
    };
    const payloadHash = hashRequestPayload({ spec: input.spec, limits: input.limits });

    return this.withReservation<ProcessStartResult>({
      key,
      payloadHash,
      operation: "start",
      body: () => this.spawnManagedProcess(owner, input, call, key, payloadHash, scope, runId),
    });
  }

  /**
   * 阶段函数：幂等去重检查通过后的受管进程派生业务体。
   * 覆盖配额检查、驱动能力校验、进程记录装配、派生竞速与
   * 状态收敛，预占编排由 withReservation 统一持有。
   */
  private async spawnManagedProcess(
    owner: ProcessOwner,
    input: ProcessStartInput,
    call: CallOptions | undefined,
    key: ProcessRequestKey,
    payloadHash: string,
    scope: string,
    runId?: string
  ): Promise<ProcessStartResult> {
    // 宿主与作用域配额检查
    this.quotaTracker.checkSpawnQuotas(scope, input.limits?.outputBufferBytes);

    // 驱动能力校验
    const caps = this.driver.getCapabilities();
    if (input.spec.io.mode === "pty" && !caps.pty) {
      throw new ProcessError(UNSUPPORTED_CAPABILITY, "Driver does not support PTY mode");
    }

    const processId = `proc-${crypto.randomUUID()}`;
    const effectiveLimits: Required<Limits> = {
      idleMs: input.limits?.idleMs ?? this.defaultLimits.idleMs,
      lifetimeMs: input.limits?.lifetimeMs ?? this.defaultLimits.lifetimeMs,
      outputBufferBytes: input.limits?.outputBufferBytes ?? this.defaultLimits.outputBufferBytes,
    };

    const outputLog = new ProcessOutputLog(this.hostEpoch, processId, {
      maxBufferBytes: effectiveLimits.outputBufferBytes,
    });

    const info: ProcessInfo = {
      id: processId,
      hostEpoch: this.hostEpoch,
      state: "starting",
      control: "free",
      io: input.spec.io,
      capabilities: caps,
      createdAt: new Date().toISOString(),
      outputClosed: false,
      effectiveLimits,
    };

    const procRecord: ManagedProcessRecord = {
      info,
      owner: { ...owner },
      scope,
      createdRunId: runId,
      outputLog,
      cancelEpoch: 0,
      inputQueue: [],
      inputClosed: false,
      isDispatching: false,
      effectiveLimits,
    };

    this.processes.set(processId, procRecord);
    await this.metadataStore.saveProcess(toStoredProcessRecord(owner, info, input.requestId));

    // 调用驱动派生进程
    let abortListener: (() => void) | undefined;
    try {
      const observer: ProcessObserver = {
        processId,
        output: (stream, data) => {
          procRecord.outputLog.append(stream, data);
        },
        exited: (exit) => {
          this.handleProcessExit(procRecord, exit);
        },
        outputClosed: (reason) => {
          this.handleOutputClosed(procRecord, reason);
        },
        fault: (err) => {
          this.handleProcessError(procRecord, err);
        },
      };

      if (call?.signal?.aborted) {
        throw call.signal.reason instanceof ProcessError
          ? call.signal.reason
          : new ProcessError(PROCESS_CANCELLED, "Process start was cancelled");
      }

      const spawnPromise = this.driver.spawn(input.spec, observer);
      if (call?.signal) {
        const abortPromise = new Promise<never>((_, reject) => {
          abortListener = () => {
            reject(
              call.signal?.reason instanceof ProcessError
                ? call.signal.reason
                : new ProcessError(PROCESS_CANCELLED, "Process start was cancelled")
            );
          };
          call.signal?.addEventListener("abort", abortListener, { once: true });
        });

        try {
          procRecord.handle = (await Promise.race([spawnPromise, abortPromise])) as any;
        } catch (raceErr) {
          void spawnPromise
            .then((h) => {
              if (h) {
                void this.driver.terminate(h, 0);
              }
            })
            .catch(() => {});
          throw raceErr;
        } finally {
          if (abortListener) {
            call.signal.removeEventListener("abort", abortListener);
          }
        }
      } else {
        procRecord.handle = (await spawnPromise) as any;
      }

      if (call?.signal?.aborted) {
        if (procRecord.handle) {
          await this.driver.terminate(procRecord.handle, 0);
        }
        throw call.signal.reason instanceof ProcessError
          ? call.signal.reason
          : new ProcessError(PROCESS_CANCELLED, "Process start was cancelled");
      }

      // 仅在进程仍处于 starting 初始阶段时转为 running 并挂接定时器；
      // 若驱动在 spawn 完成前已触发 exited / failed / stopping，切勿回写为 running 且严禁启动空闲与寿命定时器
      if (procRecord.info.state === "starting") {
        procRecord.info.state = "running";
        await this.metadataStore.updateProcessState(processId, { state: "running" });

        this.startIdleTimer(procRecord);
        this.startLifetimeTimer(procRecord);
      }
    } catch (err: any) {
      if ((err instanceof ProcessError && err.code === PROCESS_CANCELLED) || call?.signal?.aborted) {
        if (procRecord.info.state !== "exited" && procRecord.info.state !== "failed") {
          procRecord.info.state = "exited";
          procRecord.info.endReason = "requested";
          procRecord.info.control = "closed";
          procRecord.outputLog.closeOutput("natural");
          await this.metadataStore.updateProcessState(processId, {
            state: "exited",
            endReason: "requested",
            control: "closed",
            controlState: "closed",
          });
          this.notifyProcessEnded(procRecord, "exited");
        }
        throw err instanceof ProcessError
          ? err
          : new ProcessError(PROCESS_CANCELLED, "Process start was cancelled");
      }
      if (procRecord.info.state !== "exited" && procRecord.info.state !== "failed") {
        procRecord.info.state = "failed";
        procRecord.info.endReason = "spawn-failure";
        procRecord.info.control = "closed";
        procRecord.outputLog.closeOutput("natural");
        await this.metadataStore.updateProcessState(processId, {
          state: "failed",
          endReason: "spawn-failure",
          control: "closed",
          controlState: "closed",
        });
        this.notifyProcessEnded(procRecord, "failed");
      }
      throw new ProcessError(PROCESS_SPAWN_ERROR, `Failed to spawn process: ${err?.message || String(err)}`);
    }

    const startResult: ProcessStartResult = {
      process: { ...procRecord.info },
      initialCursor: outputLog.earliestCursor,
    };

    await this.metadataStore.recordRequest(key, startResult as any, payloadHash);
    return startResult;
  }

  /**
   * 查看指定受管进程资源的当前最新状态。
   */
  async inspect(owner: ProcessOwner, id: string, call?: CallOptions): Promise<ProcessInfo> {
    await this.ensureInitialized();
    const proc = await this.getOrLoadProcess(owner, id);
    return { ...proc.info };
  }

  /**
   * 分页列出指定归属所有者可见的受管进程列表。
   */
  async list(
    owner: ProcessOwner,
    input: ProcessListInput,
    call?: CallOptions
  ): Promise<ProcessListResult> {
    checkOwnerAuthorized(owner, owner);
    await this.ensureInitialized();

    const res = await this.metadataStore.listProcesses(owner, input.pageToken, input.limit);
    const processes: ProcessInfo[] = [];

    for (const item of res.processes) {
      const active = this.processes.get(item.processId);
      if (active) {
        processes.push({ ...active.info });
      } else {
        processes.push(toSdkProcessInfo(item as StoredProcessRecord));
      }
    }

    return {
      processes,
      nextPageToken: res.nextPageToken,
    };
  }

  /**
   * 向受管进程输入流写入原始字节数据。
   */
  async write(
    owner: ProcessOwner,
    id: string,
    input: ProcessWriteInput,
    call?: CallOptions
  ): Promise<OperationReceipt> {
    await this.ensureInitialized();
    const proc = await this.getOrLoadProcess(owner, id);

    const key: ProcessRequestKey = {
      hostEpoch: this.hostEpoch,
      scope: proc.scope,
      processId: id,
      requestId: input.requestId,
    };
    const payloadHash = hashRequestPayload({ data: input.data });

    return this.withReservation<OperationReceipt>({
      key,
      payloadHash,
      operation: "write",
      body: () => {
        // 输入调度器同步阶段完成授权校验与队列容量预扣，异步阶段落盘入队
        const rawBytes = decodeBytes(input.data);
        return this.inputDispatcher.enqueueWrite(proc, {
          requestId: input.requestId,
          data: rawBytes,
          key,
          payloadHash,
        });
      },
    });
  }

  /**
   * 向受管进程发送结构化控制指令。
   */
  async control(
    owner: ProcessOwner,
    id: string,
    input: ProcessControlInput,
    call?: CallOptions
  ): Promise<OperationReceipt> {
    await this.ensureInitialized();
    const proc = await this.getOrLoadProcess(owner, id);

    const key: ProcessRequestKey = {
      hostEpoch: this.hostEpoch,
      scope: proc.scope,
      processId: id,
      requestId: input.requestId,
    };
    const payloadHash = hashRequestPayload({ action: input.action });

    return this.withReservation<OperationReceipt>({
      key,
      payloadHash,
      operation: "control",
      body: () => {
        // 校验能力支持（能力归属管理器，在调度器入队前完成）
        if (input.action.type === "input-eof" && !proc.info.capabilities.inputEOF) {
          throw new ProcessError(UNSUPPORTED_CAPABILITY, "Driver does not support input-eof action");
        }
        if (
          input.action.type === "interrupt-foreground" &&
          !proc.info.capabilities.interruptForeground
        ) {
          throw new ProcessError(
            UNSUPPORTED_CAPABILITY,
            "Driver does not support interrupt-foreground action"
          );
        }
        if (
          input.action.type === "resize" &&
          (!proc.info.capabilities.resize || proc.info.io.mode !== "pty")
        ) {
          throw new ProcessError(
            UNSUPPORTED_CAPABILITY,
            "Driver does not support resize or IO mode is not pty"
          );
        }

        // 输入调度器完成授权校验、落盘与入队
        return this.inputDispatcher.enqueueControl(proc, {
          requestId: input.requestId,
          action: input.action,
          key,
          payloadHash,
        });
      },
    });
  }

  /**
   * 查询指定请求标识的操作执行收据。
   */
  async operation(
    owner: ProcessOwner,
    id: string,
    requestId: string,
    call?: CallOptions
  ): Promise<OperationReceipt> {
    await this.ensureInitialized();
    const proc = await this.getOrLoadProcess(owner, id);

    const key: ProcessRequestKey = {
      hostEpoch: this.hostEpoch,
      scope: proc.scope,
      processId: id,
      requestId,
    };

    const record = await this.metadataStore.getRequest(key);
    if (!record) {
      throw new ProcessError(NOT_FOUND, `Operation receipt not found for request ID: ${requestId}`);
    }

    return record.receipt as unknown as OperationReceipt;
  }

  /**
   * 按游标读取受管进程输出流。
   */
  async read(
    owner: ProcessOwner,
    id: string,
    input: ProcessReadInput,
    call?: CallOptions
  ): Promise<ReadResult> {
    await this.ensureInitialized();
    const proc = await this.getOrLoadProcess(owner, id);

    if (proc.outputUnavailable) {
      throw new ProcessError(
        OUTPUT_UNAVAILABLE,
        `Process output for '${id}' is unavailable because it has been evicted from memory`,
        { processId: id }
      );
    }

    const logResult = await proc.outputLog.waitForData(
      input.cursor,
      input.waitMs,
      call?.signal,
      {
        maxBytes: input.maxBytes,
        onGap: input.onGap,
      }
    );

    const chunks: OutputChunk[] = logResult.chunks.map((chunk: InternalOutputChunk) => ({
      stream: chunk.stream,
      data: encodeBytes(chunk.data),
    }));

    return {
      chunks,
      nextCursor: logResult.nextCursor,
      earliestCursor: logResult.earliestCursor,
      tailCursor: logResult.tailCursor,
      truncated: logResult.truncated,
      gap: logResult.gap,
      eof: logResult.eof,
      process: { ...proc.info },
    };
  }

  /**
   * 独立鉴权紧急终止通道，强行回收资源。
   */
  async stop(
    owner: ProcessOwner,
    id: string,
    input: ProcessStopInput,
    call?: CallOptions,
    options?: ProcessStopOptions
  ): Promise<ProcessInfo> {
    await this.ensureInitialized();
    const proc = await this.getOrLoadProcess(owner, id);

    // 幂等返回已终止状态
    if (isTerminalState(proc.info.state)) {
      return { ...proc.info };
    }

    if (proc.idleTimer) {
      clearTimeout(proc.idleTimer);
      proc.idleTimer = undefined;
    }
    if (proc.lifetimeTimer) {
      clearTimeout(proc.lifetimeTimer);
      proc.lifetimeTimer = undefined;
    }
    if (proc.drainTimer) {
      clearTimeout(proc.drainTimer);
      proc.drainTimer = undefined;
    }

    // 调度器同步原子接管输入队列：纪元递增、标记失败、登记落盘、清空与字节归零
    this.inputDispatcher.takeoverQueue(proc, PROCESS_CANCELLED);

    proc.info.endReason = proc.info.endReason ?? options?.endReason ?? "requested";
    proc.info.state = "stopping";
    proc.info.control = "closed";

    await this.persistState(id, {
      state: proc.info.state,
      control: "closed",
      controlState: "closed",
      endReason: proc.info.endReason,
    });

    // 调用底层驱动终止；真实退出状态与输出流关闭由底层观察者事件收敛
    try {
      if (proc.handle) {
        await this.driver.terminate(proc.handle, input.graceMs);
      }
    } catch (err) {
      proc.lastTerminateError = err instanceof Error ? err.message : String(err);
      this.recordDiagnostic(`Failed to terminate process '${id}' during stop`, err);
    }

    return { ...proc.info };
  }

  /**
   * 由租约持有进程：暂停空闲计时，寿命硬上限不受影响。
   * 返回 false 表示内存中不存在该进程。
   */
  holdProcess(processId: string): boolean {
    const proc = this.processes.get(processId);
    if (!proc) {
      return false;
    }
    proc.leaseHeld = true;
    if (proc.idleTimer) {
      clearTimeout(proc.idleTimer);
      proc.idleTimer = undefined;
    }
    return true;
  }

  /**
   * 解除租约持有：进程仍在运行时恢复空闲计时。幂等。
   */
  releaseProcessHold(processId: string): void {
    const proc = this.processes.get(processId);
    if (!proc || !proc.leaseHeld) {
      return;
    }
    proc.leaseHeld = false;
    if (proc.info.state === "running") {
      this.startIdleTimer(proc);
    }
  }

  /**
   * 同步读取本宿主纪元内存中的进程记录快照；不存在时返回 undefined。
   * 供租约在同一临界区完成校验与占用，禁止跨 await 使用快照做授权判定。
   */
  getActiveProcess(processId: string): Readonly<ManagedProcessRecord> | undefined {
    return this.processes.get(processId);
  }

  /**
   * 计算进程寿命硬上限的剩余毫秒数；无寿命上限或无法判定时返回 undefined。
   */
  getLifetimeRemainingMs(processId: string): number | undefined {
    const proc = this.processes.get(processId);
    if (!proc) {
      return undefined;
    }
    const lifetimeMs = proc.effectiveLimits.lifetimeMs;
    const createdAt = Date.parse(proc.info.createdAt);
    if (!(lifetimeMs > 0) || !Number.isFinite(createdAt)) {
      return undefined;
    }
    return createdAt + lifetimeMs - Date.now();
  }

  /**
   * 运行收尾补偿：停止由指定运行创建、仍非终态且 retain 判定无需保留的进程。
   * 不触碰其他运行或未记录创建运行的进程。
   */
  async stopRunProcesses(
    runId: string,
    retain: (processId: string) => boolean
  ): Promise<ProcessInfo[]> {
    const targets = Array.from(this.processes.values()).filter(
      (proc) =>
        proc.createdRunId === runId &&
        !isTerminalState(proc.info.state) &&
        !retain(proc.info.id)
    );
    const results: ProcessInfo[] = [];
    for (const proc of targets) {
      try {
        results.push(
          await this.stop(proc.owner, proc.info.id, {
            requestId: `run-dispose-${runId}-${proc.info.id}`,
            graceMs: 1000,
          })
        );
      } catch (err) {
        this.recordDiagnostic(`Failed to stop process '${proc.info.id}' created by run '${runId}'`, err);
      }
    }
    return results;
  }

  /**
   * 运行级上下文释放通知：转发给生命周期监听器，监听器异常只记录诊断。
   * outcome 缺省表示交付结果未知。
   */
  async notifyRunDisposed(runId: string, outcome?: RunDisposeOutcome): Promise<void> {
    for (const listener of [...this.listeners]) {
      if (!listener.onRunDisposed) {
        continue;
      }
      try {
        await listener.onRunDisposed(runId, outcome);
      } catch (err) {
        this.recordDiagnostic(`Run disposed listener failed for run '${runId}'`, err);
      }
    }
  }

  /**
   * 注册生命周期监听器，返回取消注册函数。
   */
  addListener(listener: ProcessManagerListeners): () => void {
    this.listeners.push(listener);
    return () => {
      const index = this.listeners.indexOf(listener);
      if (index >= 0) {
        this.listeners.splice(index, 1);
      }
    };
  }

  /**
   * 进程到达终态时同步通知生命周期监听器，监听器异常只记录诊断。
   */
  private notifyProcessEnded(
    proc: ManagedProcessRecord,
    state: ProcessEndedEvent["state"]
  ): void {
    if (this.listeners.length === 0) {
      return;
    }
    const event: ProcessEndedEvent = {
      processId: proc.info.id,
      owner: { ...proc.owner },
      state,
      endReason: proc.info.endReason,
      ...(proc.info.exit ? { exit: { ...proc.info.exit } } : {}),
    };
    for (const listener of [...this.listeners]) {
      try {
        listener.onProcessEnded?.(event);
      } catch (err) {
        this.recordDiagnostic(`Process ended listener failed for process '${proc.info.id}'`, err);
      }
    }
  }

  /**
   * 将进程置入隔离状态，撤销有效控制权并取消待 dispatch 的输入队列。
   */
  async quarantineProcess(
    owner: ProcessOwner,
    processId: string,
    reason?: string
  ): Promise<void> {
    const proc = this.processes.get(processId);
    if (!proc) {
      return;
    }
    await this.controlManager.quarantine(proc, owner, reason);
  }

  /**
   * 一次性运行外部命令，收集有限输出并支持协作式取消与超时回收。
   * 实现委托给独立持有的一次性 run 执行器，不触碰受管进程注册表。
   */
  async run(
    owner: ProcessOwner,
    input: ProcessRunInput,
    call?: CallOptions
  ): Promise<ProcessRunResult> {
    checkOwnerAuthorized(owner, owner);
    await this.ensureInitialized();
    this.assertNotShutdown();

    return this.runExecutor.execute(input, call);
  }

  /**
   * 启动空闲超时定时器。租约持有期间暂停，由释放持有时恢复。
   */
  private startIdleTimer(proc: ManagedProcessRecord): void {
    if (proc.effectiveLimits.idleMs <= 0 || proc.leaseHeld) {
      return;
    }
    if (proc.idleTimer) {
      clearTimeout(proc.idleTimer);
    }
    proc.idleTimer = setTimeout(() => {
      this.handleIdleTimeout(proc);
    }, proc.effectiveLimits.idleMs);
    if (typeof proc.idleTimer.unref === "function") {
      proc.idleTimer.unref();
    }
  }

  /**
   * 刷新空闲超时定时器（仅在成功输入与续租时刷新，输出不刷新）。
   */
  private refreshIdleTimer(proc: ManagedProcessRecord): void {
    if (
      proc.info.state === "exited" ||
      proc.info.state === "failed" ||
      proc.info.state === "lost"
    ) {
      return;
    }
    this.startIdleTimer(proc);
  }

  /**
   * 启动硬性存活上限定时器。
   */
  private startLifetimeTimer(proc: ManagedProcessRecord): void {
    if (proc.effectiveLimits.lifetimeMs <= 0) {
      return;
    }
    proc.lifetimeTimer = setTimeout(() => {
      this.handleLifetimeTimeout(proc);
    }, proc.effectiveLimits.lifetimeMs);
    if (typeof proc.lifetimeTimer.unref === "function") {
      proc.lifetimeTimer.unref();
    }
  }

  /**
   * 处理空闲超时到期。
   */
  private handleIdleTimeout(proc: ManagedProcessRecord): void {
    if (
      proc.info.state === "exited" ||
      proc.info.state === "failed" ||
      proc.info.state === "lost"
    ) {
      return;
    }
    proc.info.endReason = "idle";
    this.stop(proc.owner, proc.info.id, {
      requestId: `idle-${crypto.randomUUID()}`,
      graceMs: 1000,
    }).catch((err: unknown) => {
      this.recordDiagnostic(`Idle timeout stop failed for process '${proc.info.id}'`, err);
    });
  }

  /**
   * 处理存活上限到期。
   */
  private handleLifetimeTimeout(proc: ManagedProcessRecord): void {
    if (
      proc.info.state === "exited" ||
      proc.info.state === "failed" ||
      proc.info.state === "lost"
    ) {
      return;
    }
    proc.info.endReason = "lifetime";
    this.stop(proc.owner, proc.info.id, {
      requestId: `lifetime-${crypto.randomUUID()}`,
      graceMs: 1000,
    }).catch((err: unknown) => {
      this.recordDiagnostic(`Lifetime timeout stop failed for process '${proc.info.id}'`, err);
    });
  }

  /**
   * 处理驱动通知的自然退出或信号退出。
   */
  private handleProcessExit(
    proc: ManagedProcessRecord,
    exit: { code: number | null; signal: string | null }
  ): void {
    if (
      proc.info.state === "exited" ||
      proc.info.state === "failed" ||
      proc.info.state === "lost"
    ) {
      return;
    }

    if (proc.idleTimer) clearTimeout(proc.idleTimer);
    if (proc.lifetimeTimer) clearTimeout(proc.lifetimeTimer);

    proc.info.state = "exited";
    proc.info.control = "closed";
    proc.info.exit = { code: exit.code, signal: exit.signal };
    if (!proc.info.endReason) {
      proc.info.endReason = "natural";
    }

    void this.persistState(proc.info.id, {
      state: "exited",
      control: "closed",
      controlState: "closed",
      endReason: proc.info.endReason,
      exitCode: exit.code,
      exitSignal: exit.signal,
    });

    this.notifyProcessEnded(proc, "exited");

    // 启动 drain 宽限期
    proc.drainTimer = setTimeout(() => {
      if (!proc.outputLog.outputClosed) {
        proc.outputLog.closeOutput("drain-timeout");
        proc.info.outputClosed = true;
        proc.info.outputEndReason = "drain-timeout";
        void this.persistState(proc.info.id, {
          outputClosed: true,
          outputEndReason: "drain-timeout",
        });
        this.maybeEvictProcess(proc);
      }
    }, this.drainDeadlineMs);
    if (typeof proc.drainTimer.unref === "function") {
      proc.drainTimer.unref();
    }
  }

  /**
   * 处理驱动通知的输出流彻底关闭事件。
   */
  private handleOutputClosed(
    proc: ManagedProcessRecord,
    reason: "natural" | "drain-timeout" | "host-lost" = "natural"
  ): void {
    if (proc.drainTimer) {
      clearTimeout(proc.drainTimer);
      proc.drainTimer = undefined;
    }
    if (!proc.outputLog.outputClosed) {
      proc.outputLog.closeOutput(reason);
      proc.info.outputClosed = true;
      proc.info.outputEndReason = reason;
      void this.persistState(proc.info.id, {
        outputClosed: true,
        outputEndReason: reason,
      });
    }

    this.maybeEvictProcess(proc);
  }

  /**
   * 处理驱动通知的底层故障。
   */
  private handleProcessError(proc: ManagedProcessRecord, err: Error): void {
    if (
      proc.info.state === "exited" ||
      proc.info.state === "failed" ||
      proc.info.state === "lost"
    ) {
      return;
    }

    if (proc.idleTimer) clearTimeout(proc.idleTimer);
    if (proc.lifetimeTimer) clearTimeout(proc.lifetimeTimer);

    proc.info.state = "failed";
    proc.info.control = "closed";
    proc.info.endReason = "natural";
    proc.outputLog.closeOutput("natural");
    proc.info.outputClosed = true;

    void this.persistState(proc.info.id, {
      state: "failed",
      control: "closed",
      controlState: "closed",
      endReason: "natural",
      outputClosed: true,
      outputEndReason: "natural",
    });

    this.notifyProcessEnded(proc, "failed");

    this.maybeEvictProcess(proc);
  }

  /**
   * 加载或读取受管进程记录并校验所有者鉴权。
   */
  private async getOrLoadProcess(
    owner: ProcessOwner,
    processId: string
  ): Promise<ManagedProcessRecord> {
    const memoryProc = this.processes.get(processId);
    if (memoryProc) {
      checkOwnerAuthorized(owner, memoryProc.owner);
      return memoryProc;
    }

    const record = await this.metadataStore.getProcess(processId);
    if (!record) {
      throw new ProcessError(NOT_FOUND, `Process '${processId}' not found`, { processId });
    }

    checkOwnerAuthorized(owner, record);

    // 旧纪元非终态记录：宿主已丢失，拒绝后续操作并标记 lost
    if (
      record.hostEpoch !== this.hostEpoch &&
      record.state !== "exited" &&
      record.state !== "failed" &&
      record.state !== "lost"
    ) {
      await this.metadataStore.updateProcessState(processId, {
        state: "lost",
        controlState: "closed",
        control: "closed",
        endReason: "host-lost",
        outputClosed: true,
        outputEndReason: "host-lost",
      });
      throw new ProcessError(
        PROCESS_LOST,
        `Process '${processId}' belonged to a previous host epoch '${record.hostEpoch}' and has been marked lost; current epoch is '${this.hostEpoch}'`,
        { processId, hostEpoch: record.hostEpoch, currentHostEpoch: this.hostEpoch }
      );
    }

    const info = toSdkProcessInfo(record);
    const retainedLog = this.terminalOutputCache.get(processId);
    const isTerminalLoaded =
      info.state === "exited" || info.state === "failed" || info.state === "lost";
    const isOutputUnavailable =
      !retainedLog && (isTerminalLoaded && Boolean(record.outputClosed));

    const outputLog =
      retainedLog ??
      new ProcessOutputLog(record.hostEpoch, processId, {
        maxBufferBytes: info.effectiveLimits.outputBufferBytes,
      });
    if (record.outputClosed && !outputLog.outputClosed) {
      outputLog.closeOutput(record.outputEndReason as any ?? "natural");
    }

    const loaded: ManagedProcessRecord = {
      info,
      owner: {
        tenantId: record.tenantId,
        principalId: record.principalId,
        packageInstanceId: record.packageInstanceId,
        generationId: record.generationId,
      },
      scope: formatProcessScope(owner),
      outputLog,
      outputUnavailable: isOutputUnavailable,
      cancelEpoch: 0,
      inputQueue: [],
      inputClosed: Boolean(record.inputClosed),
      isDispatching: false,
      effectiveLimits: info.effectiveLimits,
    };

    // 终态且输出已关闭的记录不再回填内存表，保持终态驱逐语义
    if (isTerminalLoaded && info.outputClosed) {
      return loaded;
    }

    this.processes.set(processId, loaded);
    return loaded;
  }

  /**
   * 终态驱逐与驱动释放：进程到达终态且输出已关闭后移除内存记录，
   * 并防御性释放底层驱动句柄（失败仅记录诊断不中断）。
   */
  private maybeEvictProcess(proc: ManagedProcessRecord): void {
    const isTerminal =
      proc.info.state === "exited" || proc.info.state === "failed" || proc.info.state === "lost";
    if (!isTerminal || !proc.info.outputClosed) {
      return;
    }

    // 仍存在未结算输入时暂缓驱逐
    if (proc.inputQueue.length > 0) {
      return;
    }

    this.processes.delete(proc.info.id);

    // 保留输出日志支撑后续游标读取（内存输出无法从持久层恢复）
    this.terminalOutputCache.retain(proc.info.id, proc.outputLog);

    if (proc.handle && typeof this.driver.dispose === "function") {
      try {
        const disposed = this.driver.dispose(proc.handle as any);
        if (disposed && typeof (disposed as any).catch === "function") {
          (disposed as Promise<void>).catch((err: unknown) => {
            this.recordDiagnostic(`Driver dispose failed for process '${proc.info.id}'`, err);
          });
        }
      } catch (err) {
        this.recordDiagnostic(`Driver dispose failed for process '${proc.info.id}'`, err);
      }
    }
  }
}
