import { randomUUID } from "node:crypto";
import type {
  LeaseAcquireInput,
  LeaseEndReason,
  LeaseReleaseResult,
  LeaseRenewInput,
  LeaseRenewResult,
  LeaseReleaseInput,
  LeaseView,
  Logger,
  RuntimeAPI,
} from "@actiondock/sdk";
import {
  ACCESS_DENIED,
  ActionDockError,
  EXECUTION_ABORTED,
  INVALID_ARGUMENT,
  INVALID_STATE,
  NOT_FOUND,
  QUOTA_EXCEEDED,
  SERVICE_CLOSED,
} from "../errors";
import { SystemClock, type Clock } from "../storage/clock";
import { parseDuration } from "../utils";
import { checkOwnerAuthorized, formatProcessScope } from "./converters";
import type { ProcessOwner } from "./managed-record";
import type {
  ProcessEndedEvent,
  ProcessManager,
  ProcessManagerListeners,
  RunDisposeOutcome,
} from "./process-manager";

/** 租约生命周期状态：active 持有资源，closing 封闸清理中，closed 终态。 */
export type LeaseState = "active" | "closing" | "closed";

/**
 * 撤销原因。宿主侧细分原因（代次退役、包卸载、Worker 崩溃）在租约上落为 revoked，
 * 并以原文保留在快照的 revocationCause 供诊断；host-shutdown 仅用于停机。
 */
export type LeaseRevocationReason =
  | Extract<LeaseEndReason, "revoked" | "host-shutdown">
  | "generation-retired"
  | "package-removed"
  | "worker-crashed";

/**
 * 宿主已验明的调用身份。
 * 只能由主线程从已授权的调用上下文构造，禁止从动作输入或客户端参数取值。
 */
export interface LeaseCallIdentity {
  /** 归属所有者四字段 */
  owner: ProcessOwner;
  /** 已验证的服务视图名称 */
  viewName: string;
  /** 当前运行标识 */
  runId: string;
}

/** 续用请求的调用方身份。 */
export interface LeaseCaller {
  owner: ProcessOwner;
  viewName: string;
}

/**
 * 会话入口操作，由宿主按已认证的动作声明下发：
 * open 创建会话，use 续用已绑定会话，close 释放已绑定会话。
 */
export type LeaseOperation = "open" | "use" | "close";

/** 续用无副作用校验结果：与登记句柄同形，但不登记在用。 */
export interface LeaseUsePreview {
  readonly leaseId: string;
  readonly processId: string;
  readonly expiresAt: string;
}

/** 续用登记句柄：宿主在运行结束时调用 end 释放在用标记。 */
export interface LeaseUseHandle extends LeaseUsePreview {
  readonly useId: string;
  readonly leaseId: string;
  readonly processId: string;
  readonly expiresAt: string;
  /** 结束本次续用登记；重复调用无副作用 */
  end(): void;
}

/** 为一次调用装配 ctx.runtime 的完整参数。 */
export interface LeaseCallOptions extends LeaseCallIdentity {
  /** 宿主按动作声明下发的会话操作，决定可用方法 */
  operation: LeaseOperation;
  /** 调用取消信号 */
  signal?: AbortSignal;
  /** 宿主经 beginUse 验明的续用登记；use 与 close 必须提供，open 不得提供 */
  use?: LeaseUseHandle;
}

/** 运行收尾参数。 */
export interface LeaseRunSettlement {
  /** 显式声明该运行为 open 执行时，即使从未调用租约能力也补偿其创建的未交付进程 */
  operation?: Extract<LeaseOperation, "open">;
  /** 交付结果；缺省视为未知，租约交由期限兜底 */
  outcome?: RunDisposeOutcome;
}

/** 租约同步查验快照。 */
export interface LeaseSnapshot {
  leaseId: string;
  processId: string;
  owner: ProcessOwner;
  viewName: string;
  hostEpoch: string;
  createdRunId: string;
  /** 创建运行是否已成功交付 */
  delivered: boolean;
  state: LeaseState;
  createdAt: string;
  expiresAt: string;
  lifetimeDeadline?: string;
  /** 当前在用操作数 */
  inUse: number;
  endReason?: LeaseEndReason;
  /** 撤销类清理的细分原因文本（如 worker-crashed） */
  revocationCause?: string;
  /** 清理后资源是否真实到达终态 */
  released?: boolean;
  cleanupError?: string;
  closedAt?: string;
}

/** 按包实例与代次的新增租约挂起记录。 */
export interface LeaseSuspension {
  packageInstanceId: string;
  generationId: string;
  /** 挂起原因（如待换代版本） */
  reason: string;
  /** 挂起开始时间（UTC ISO 8601 格式） */
  since: string;
}

/** 按包实例与代次聚合的租约计数。 */
export interface LeasePackageSummary {
  packageInstanceId: string;
  generationId: string;
  active: number;
  closing: number;
  suspension?: LeaseSuspension;
}

/** 最近一次清理失败诊断；不含会话标识与业务输入。 */
export interface LeaseCleanupFailure {
  processId: string;
  owner: ProcessOwner;
  reason: LeaseEndReason;
  message: string;
  at: string;
}

/** 租约表汇总，供空闲计时、延期升级复核与状态输出消费。 */
export interface LeaseSummary {
  active: number;
  closing: number;
  packages: LeasePackageSummary[];
  lastCleanupFailure?: LeaseCleanupFailure;
}

/** 撤销过滤器：字段间取交集，缺省字段不参与匹配。 */
export interface LeaseFilter {
  tenantId?: string;
  principalId?: string;
  packageInstanceId?: string;
  generationId?: string;
  viewName?: string;
}

/** 新增租约挂起的目标包代次。 */
export interface LeaseGenerationKey {
  packageInstanceId: string;
  generationId: string;
}

/**
 * 可取消的定时调度接口，供到期扫描与有界等待使用。
 * 与 Clock.sleep 的区别在于可取消：被唤醒取代的计时器必须真正释放，不得残留拖住进程退出。
 */
export interface LeaseScheduler {
  /** 在指定毫秒后触发回调，返回取消函数（幂等） */
  schedule(ms: number, callback: () => void): () => void;
}

/** 基于可 unref 定时器的系统调度器：租约计时本身不阻止进程退出。 */
export function createSystemLeaseScheduler(): LeaseScheduler {
  return {
    schedule(ms, callback) {
      const timer = setTimeout(callback, ms);
      if (typeof timer.unref === "function") {
        timer.unref();
      }
      return () => clearTimeout(timer);
    },
  };
}

/** 租约表构造选项。 */
export interface SessionLeaseRegistryOptions {
  /** 绑定的受管进程管理器（宿主作用域即其纪元） */
  processManager: ProcessManager;
  /** 时钟，缺省系统时钟；测试注入可控时钟推进期限 */
  clock?: Clock;
  /** 可取消定时调度器，缺省基于可 unref 定时器；测试注入可控时钟的调度器 */
  scheduler?: LeaseScheduler;
  /** 单份租约允许的最长时长（毫秒），默认 24 小时；超出拒绝而不截断 */
  maxTtlMs?: number;
  /** 单个归属所有者并发持有的租约上限，默认 32 */
  maxActiveLeasesPerOwner?: number;
  /** 清理时等待在用操作的默认上限（毫秒），默认 5000 */
  defaultCleanupGraceMs?: number;
  /** 已关闭租约的保留条数，用于重复释放幂等返回，默认 256 */
  maxHistory?: number;
  /** 可选日志接口，记录清理失败 */
  logger?: Logger;
  /** 租约计数或挂起状态变化时同步触发 */
  onChange?: (summary: LeaseSummary) => void;
}

interface LeaseRecord {
  leaseId: string;
  processId: string;
  owner: ProcessOwner;
  viewName: string;
  hostEpoch: string;
  createdRunId: string;
  delivered: boolean;
  state: LeaseState;
  createdAtIso: string;
  /** 单调时钟域的到期时刻 */
  expiresAtMono: number;
  /** 单调时钟域的资源寿命硬上限，无上限为 Infinity */
  lifetimeDeadlineMono: number;
  lifetimeDeadlineIso?: string;
  /** 在用登记：useId → 运行标识 */
  uses: Map<string, { runId: string }>;
  /** 在用归零时需要唤醒的等待者 */
  useWaiters: Set<() => void>;
  endReason?: LeaseEndReason;
  revocationCause?: string;
  released?: boolean;
  cleanupError?: string;
  closedAtIso?: string;
  cleanupPromise?: Promise<LeaseReleaseResult>;
  cleanupResult?: LeaseReleaseResult;
}

interface CleanupOptions {
  /** 等待在用操作结束时排除的登记（关闭动作避免等待自己） */
  excludeUseId?: string;
  /** 等待上限（毫秒），缺省取 defaultCleanupGraceMs */
  graceMs?: number;
  /** 资源已自行终止时跳过在用等待 */
  skipUseWait?: boolean;
  /** 撤销类清理的细分原因文本 */
  cause?: string;
}

/** 解析后的清理参数：等待时限与是否跳过等待已确定。 */
interface ResolvedCleanupOptions {
  excludeUseId?: string;
  graceMs: number;
  skipUseWait: boolean;
  cause?: string;
}

const DEFAULT_MAX_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ACTIVE_PER_OWNER = 32;
const DEFAULT_CLEANUP_GRACE_MS = 5000;
const DEFAULT_HISTORY = 256;
/** 清理停止进程的优雅退出宽限，与空闲、寿命回收保持一致 */
const CLEANUP_STOP_GRACE_MS = 1000;

/**
 * 跨调用受管进程租约表。
 *
 * 职责范畴：
 * - 以宿主验明的归属身份（所有者四字段加视图）创建、续期、释放租约，一个进程一份租约。
 * - 租约持有期间暂停进程空闲计时，到期与寿命硬上限取较早者，续期不突破寿命上限。
 * - 显式释放、到期、自然退出、故障与撤销共用一次清理：先封闸再在有界时间内等待在用操作，最后按归属停止进程。
 * - 提供同步查验、按包代次聚合、原子挂起新增与撤销，回调供宿主接空闲计时与延期升级。
 * - 运行收尾只补偿同一 open 执行创建且未交付的进程，不扫一般动作创建的进程。
 */
export class SessionLeaseRegistry {
  private readonly processManager: ProcessManager;
  private readonly clock: Clock;
  private readonly scheduler: LeaseScheduler;
  private readonly maxTtlMs: number;
  private readonly maxActiveLeasesPerOwner: number;
  private readonly defaultCleanupGraceMs: number;
  private readonly maxHistory: number;
  private readonly logger?: Logger;
  private readonly onChange?: (summary: LeaseSummary) => void;

  /** 活跃与清理中的租约 */
  private readonly leases = new Map<string, LeaseRecord>();
  /** 已关闭租约的有界历史，支撑重复释放幂等与明确失效诊断 */
  private readonly history = new Map<string, LeaseRecord>();
  /** 进程到租约的索引：保证一个进程只有一份未结束的租约 */
  private readonly byProcess = new Map<string, string>();
  /** 调用过租约能力的运行：收尾时才执行未交付进程补偿 */
  private readonly leaseAwareRuns = new Set<string>();
  private readonly suspensions = new Map<string, LeaseSuspension>();
  private lastCleanupFailure?: LeaseCleanupFailure;
  private closed = false;
  private unsubscribe?: () => void;

  /** 到期扫描循环：按最近到期时间休眠，任何新建或续期都会唤醒后重读状态 */
  private loopPromise?: Promise<void>;
  private wakeRequested = false;
  /** 当前休眠的唤醒集合：每个等待者自带取消函数，唤醒后计时器立即释放 */
  private readonly sleepers = new Set<() => void>();

  constructor(options: SessionLeaseRegistryOptions) {
    this.processManager = options.processManager;
    this.clock = options.clock ?? new SystemClock();
    this.scheduler = options.scheduler ?? createSystemLeaseScheduler();
    this.maxTtlMs = options.maxTtlMs ?? DEFAULT_MAX_TTL_MS;
    this.maxActiveLeasesPerOwner = options.maxActiveLeasesPerOwner ?? DEFAULT_MAX_ACTIVE_PER_OWNER;
    this.defaultCleanupGraceMs = options.defaultCleanupGraceMs ?? DEFAULT_CLEANUP_GRACE_MS;
    this.maxHistory = options.maxHistory ?? DEFAULT_HISTORY;
    this.logger = options.logger;
    this.onChange = options.onChange;
    this.unsubscribe = this.processManager.addListener({
      onProcessEnded: (event) => this.handleProcessEnded(event),
      onRunDisposed: (runId, outcome) => this.settleRun(runId, { outcome }),
    });
  }

  // ---------------------------------------------------------------------------
  // 调用装配与动作侧能力
  // ---------------------------------------------------------------------------

  /**
   * 为一次已验明的调用装配 ctx.runtime。
   * 身份字段缺失、操作与续用登记不匹配或登记已结束即刻拒绝；返回对象冻结，动作无法篡改身份或会话引用。
   * 方法按操作收口：open 只能取得、续期与释放本运行创建的租约，
   * use 只能续期已绑定会话，close 只能释放已绑定会话。
   */
  forCall(identity: LeaseCallOptions): RuntimeAPI {
    this.assertClosed();
    this.assertIdentity(identity);
    const use = identity.use;
    if (identity.operation === "open") {
      if (use) {
        throw leaseError(ACCESS_DENIED, "Open operation must not carry a session", {
          operation: "open",
          reason: "operation-not-allowed",
        });
      }
    } else if (!use) {
      throw leaseError(ACCESS_DENIED, `Operation '${identity.operation}' requires a verified session`, {
        operation: identity.operation,
        reason: "operation-not-allowed",
      });
    }
    const lease = use ? this.resolveLease(use.leaseId) : undefined;
    if (use && (!lease || !lease.uses.has(use.useId))) {
      throw leaseError(INVALID_STATE, "Verified session use is no longer registered", {
        operation: identity.operation,
        reason: "use-ended",
      });
    }
    const session = use && lease
      ? Object.freeze({
          leaseId: lease.leaseId,
          processId: lease.processId,
          expiresAt: this.monoToIso(lease.expiresAtMono),
        })
      : undefined;
    const registry = this;
    return Object.freeze({
      ...(session ? { session } : {}),
      acquireLease: (input: LeaseAcquireInput) => registry.acquire(identity, input),
      renewLease: (input: LeaseRenewInput) => registry.renew(identity, input),
      releaseLease: (input: LeaseReleaseInput) => registry.release(identity, input),
    });
  }

  /**
   * 宿主 use/close 入口：同步校验会话归属、状态与截止时间并登记在用。
   * 校验与登记在同一临界区完成，返回句柄的 end 由宿主在运行结束时调用。
   * 过期或资源已终止的会话在此顺带触发一次清理。
   */
  beginUse(sessionId: string, caller: LeaseCaller & { runId: string }): LeaseUseHandle {
    this.assertClosed();
    const lease = this.resolveUsableLease(sessionId, caller);
    const proc = this.processManager.getActiveProcess(lease.processId);
    if (lease.expiresAtMono <= this.clock.monotonic()) {
      void this.beginCleanup(lease, "expired", { skipUseWait: true });
    } else if (!proc || proc.info.state !== "running") {
      void this.beginCleanup(lease, this.processEndReason(proc?.info.state), { skipUseWait: true });
    }
    const useId = randomUUID();
    lease.uses.set(useId, { runId: caller.runId });
    const registry = this;
    return Object.freeze({
      useId,
      leaseId: lease.leaseId,
      processId: lease.processId,
      expiresAt: this.monoToIso(lease.expiresAtMono),
      end: () => registry.endUse(lease, useId),
    });
  }

  /**
   * 续用无副作用校验：按真实归属、视图、代次、状态与截止时间判定会话可否续用。
   * 供宿主在触发延迟包初始化之前提前拒绝无效会话；不登记在用、不触发清理。
   * 校验通过不代表已取得使用权，执行阶段仍须在同一临界区调用 beginUse。
   */
  validateUse(sessionId: string, caller: LeaseCaller): LeaseUsePreview & { state: LeaseState } {
    this.assertClosed();
    const lease = this.resolveUsableLease(sessionId, caller);
    return Object.freeze({
      leaseId: lease.leaseId,
      processId: lease.processId,
      expiresAt: this.monoToIso(lease.expiresAtMono),
      state: lease.state,
    });
  }

  /**
   * 查找并校验可续用的租约：纯校验无副作用，过期或资源已终止时如实报错。
   * 过期与已终止会话的清理由 beginUse 负责，不在此触发。
   */
  private resolveUsableLease(sessionId: string, caller: LeaseCaller): LeaseRecord {
    checkOwnerAuthorized(caller.owner, caller.owner);
    if (typeof caller.viewName !== "string" || caller.viewName === "") {
      throw leaseError(ACCESS_DENIED, "Missing required lease identity field 'viewName'");
    }
    const lease = this.resolveLease(sessionId);
    if (!lease) {
      throw notFoundSession(sessionId);
    }
    assertUseAuthorized(lease, caller, sessionId);
    if (lease.state === "closing") {
      throw leaseError(INVALID_STATE, `Session '${sessionId}' is being released`, {
        sessionId,
        reason: "closing",
      });
    }
    if (lease.state === "closed") {
      throw leaseError(INVALID_STATE, `Session '${sessionId}' is no longer available`, {
        sessionId,
        reason: lease.endReason ?? "closed",
      });
    }
    if (lease.expiresAtMono <= this.clock.monotonic()) {
      throw leaseError(INVALID_STATE, `Session '${sessionId}' expired`, {
        sessionId,
        reason: "expired",
      });
    }
    const proc = this.processManager.getActiveProcess(lease.processId);
    if (!proc || proc.info.state !== "running") {
      throw leaseError(INVALID_STATE, `Session '${sessionId}' is no longer available`, {
        sessionId,
        reason: this.processEndReason(proc?.info.state),
      });
    }
    return lease;
  }

  // ---------------------------------------------------------------------------
  // 同步查验与聚合
  // ---------------------------------------------------------------------------

  /** 读取租约快照；已关闭租约在历史保留期内仍可查询。 */
  get(leaseId: string): LeaseSnapshot | undefined {
    const lease = this.resolveLease(leaseId);
    return lease ? this.toSnapshot(lease) : undefined;
  }

  /** 进程是否持有未结束的租约（含清理中）。 */
  hasLeaseForProcess(processId: string): boolean {
    return this.byProcess.has(processId);
  }

  /** 租约是否处于 active 且未到期；纯查验不触发清理。 */
  isActive(leaseId: string): boolean {
    const lease = this.leases.get(leaseId);
    return Boolean(
      lease && lease.state === "active" && lease.expiresAtMono > this.clock.monotonic()
    );
  }

  /** 按包代次聚合的当前汇总。 */
  summary(): LeaseSummary {
    const packages = new Map<string, LeasePackageSummary>();
    const entryOf = (key: string, packageInstanceId: string, generationId: string) => {
      let entry = packages.get(key);
      if (!entry) {
        entry = { packageInstanceId, generationId, active: 0, closing: 0 };
        packages.set(key, entry);
      }
      return entry;
    };
    let active = 0;
    let closing = 0;
    for (const lease of this.leases.values()) {
      const key = generationKey(lease.owner.packageInstanceId, lease.owner.generationId);
      const entry = entryOf(key, lease.owner.packageInstanceId, lease.owner.generationId);
      if (lease.state === "active") {
        active++;
        entry.active++;
      } else {
        closing++;
        entry.closing++;
      }
    }
    for (const suspension of this.suspensions.values()) {
      const key = generationKey(suspension.packageInstanceId, suspension.generationId);
      entryOf(key, suspension.packageInstanceId, suspension.generationId).suspension = { ...suspension };
    }
    return {
      active,
      closing,
      packages: [...packages.values()],
      ...(this.lastCleanupFailure ? { lastCleanupFailure: { ...this.lastCleanupFailure } } : {}),
    };
  }

  /** 是否已关闭。 */
  get isClosed(): boolean {
    return this.closed;
  }

  // ---------------------------------------------------------------------------
  // 原子挂起新增与撤销
  // ---------------------------------------------------------------------------

  /**
   * 同步挂起目标包代次的新增租约；已有会话续用、续期与关闭不受影响。
   * 必须在进入换代预检等异步等待之前调用，才能封住竞争窗口。
   */
  suspendAcquisition(target: LeaseGenerationKey, reason: string): void {
    const key = generationKey(target.packageInstanceId, target.generationId);
    this.suspensions.set(key, {
      packageInstanceId: target.packageInstanceId,
      generationId: target.generationId,
      reason,
      since: this.clock.now().toISOString(),
    });
    this.emitChange();
  }

  /** 解除挂起；返回是否确有挂起被解除。 */
  resumeAcquisition(target: LeaseGenerationKey): boolean {
    const removed = this.suspensions.delete(
      generationKey(target.packageInstanceId, target.generationId)
    );
    if (removed) {
      this.emitChange();
    }
    return removed;
  }

  /** 目标包代次当前是否挂起新增租约。 */
  isAcquisitionSuspended(target: LeaseGenerationKey): boolean {
    return this.suspensions.has(generationKey(target.packageInstanceId, target.generationId));
  }

  /**
   * 撤销匹配过滤器的全部活跃租约：封闸、按归属停止进程并返回每份结果。
   * 用于 Worker 崩溃、代次退役、包卸载与访问撤权；graceMs 缺省采用默认等待上限，传 0 立即清理。
   */
  async revoke(
    filter: LeaseFilter,
    reason: LeaseRevocationReason,
    graceMs?: number
  ): Promise<LeaseReleaseResult[]> {
    const targets = [...this.leases.values()].filter(
      (lease) => lease.state === "active" && matchesFilter(lease, filter)
    );
    return Promise.all(
      targets.map((lease) =>
        this.beginCleanup(lease, toEndReason(reason), {
          graceMs,
          cause: isDetailedRevocation(reason) ? reason : undefined,
        })
      )
    );
  }

  /**
   * 关闭租约表：拒绝新增与续用，立即撤销全部租约并解除进程管理器监听。
   * 宿主停机链应在 ProcessManager.shutdown 之前调用。
   */
  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.wakeLoop();
    this.leaseAwareRuns.clear();
    this.suspensions.clear();
    try {
      await this.revoke({}, "host-shutdown", 0);
    } finally {
      this.unsubscribe?.();
      this.unsubscribe = undefined;
      this.emitChange();
    }
  }

  // ---------------------------------------------------------------------------
  // 动作侧能力实现
  // ---------------------------------------------------------------------------

  private async acquire(
    identity: LeaseCallOptions,
    rawInput: LeaseAcquireInput
  ): Promise<LeaseView> {
    this.assertClosed();
    assertOperation(identity, "open", "acquireLease");
    // 只要 open 执行尝试过取得租约，自动收尾路径即负责补偿其创建且未交付的进程；
    // 从未尝试过的失败路径由宿主显式 settleRun({ operation: "open" }) 承担
    this.leaseAwareRuns.add(identity.runId);
    this.assertActive(identity.signal);
    const input = assertLeaseInput(rawInput, ["processId", "ttl"]) as unknown as LeaseAcquireInput;
    if (typeof input.processId !== "string" || input.processId.trim() === "") {
      throw leaseError(INVALID_ARGUMENT, "Lease acquire requires a non-empty 'processId'");
    }
    const ttlMs = this.parseTtl(input.ttl);

    const proc = this.processManager.getActiveProcess(input.processId);
    if (!proc) {
      throw leaseError(NOT_FOUND, `Process '${input.processId}' not found in this host`, {
        processId: input.processId,
      });
    }
    checkOwnerAuthorized(identity.owner, proc.owner);
    // 租约只能绑定本次 open 执行创建的进程，禁止接管其他运行或一般动作创建的进程
    if (proc.createdRunId !== identity.runId) {
      throw leaseError(ACCESS_DENIED, `Process '${input.processId}' was not created by this run`, {
        processId: input.processId,
        reason: "process-not-created-by-run",
      });
    }
    if (proc.info.state !== "running") {
      throw leaseError(INVALID_STATE, `Process '${input.processId}' is not running`, {
        processId: input.processId,
        state: proc.info.state,
        reason: "process-not-running",
      });
    }
    const key = generationKey(proc.owner.packageInstanceId, proc.owner.generationId);
    const suspension = this.suspensions.get(key);
    if (suspension) {
      throw leaseError(
        SERVICE_CLOSED,
        `New leases are suspended for package '${proc.owner.packageInstanceId}' generation '${proc.owner.generationId}': ${suspension.reason}`,
        { ...suspension, reason: "acquisition-suspended" }
      );
    }
    const existingId = this.byProcess.get(input.processId);
    if (existingId) {
      const existing = this.leases.get(existingId);
      if (existing && existing.state !== "closed") {
        throw leaseError(
          INVALID_STATE,
          `Process '${input.processId}' already has lease '${existingId}'`,
          { processId: input.processId, leaseId: existingId, reason: "process-already-leased" }
        );
      }
    }
    const scope = formatProcessScope(identity.owner);
    let activeForOwner = 0;
    for (const lease of this.leases.values()) {
      if (lease.state === "active" && formatProcessScope(lease.owner) === scope) {
        activeForOwner++;
      }
    }
    if (activeForOwner >= this.maxActiveLeasesPerOwner) {
      throw leaseError(QUOTA_EXCEEDED, `Lease quota exceeded: at most ${this.maxActiveLeasesPerOwner} active leases per owner`, {
        limit: this.maxActiveLeasesPerOwner,
      });
    }
    const lifetimeRemaining = this.processManager.getLifetimeRemainingMs(input.processId);
    if (lifetimeRemaining !== undefined && lifetimeRemaining <= 0) {
      throw leaseError(INVALID_STATE, `Process '${input.processId}' reached its lifetime limit`, {
        processId: input.processId,
        reason: "process-at-lifetime-end",
      });
    }

    const now = this.clock.monotonic();
    const lifetimeDeadlineMono = lifetimeRemaining === undefined ? Infinity : now + lifetimeRemaining;
    const expiresAtMono = Math.min(now + ttlMs, lifetimeDeadlineMono);
    const lease: LeaseRecord = {
      leaseId: `lease-${randomUUID()}`,
      processId: input.processId,
      owner: { ...proc.owner },
      viewName: identity.viewName,
      hostEpoch: this.processManager.hostEpoch,
      createdRunId: identity.runId,
      delivered: false,
      state: "active",
      createdAtIso: this.clock.now().toISOString(),
      expiresAtMono,
      lifetimeDeadlineMono,
      ...(Number.isFinite(lifetimeDeadlineMono)
        ? { lifetimeDeadlineIso: this.monoToIso(lifetimeDeadlineMono) }
        : {}),
      uses: new Map(),
      useWaiters: new Set(),
    };
    this.leases.set(lease.leaseId, lease);
    this.byProcess.set(lease.processId, lease.leaseId);
    this.processManager.holdProcess(lease.processId);
    this.ensureLoop();
    this.emitChange();
    return this.toView(lease);
  }

  private async renew(
    identity: LeaseCallOptions,
    rawInput: LeaseRenewInput
  ): Promise<LeaseRenewResult> {
    this.assertClosed();
    if (identity.operation === "close") {
      assertOperation(identity, "use", "renewLease");
    }
    this.assertActive(identity.signal);
    const input = assertLeaseInput(rawInput, ["leaseId", "ttl"]) as unknown as LeaseRenewInput;
    if (input.leaseId !== undefined && typeof input.leaseId !== "string") {
      throw leaseError(INVALID_ARGUMENT, "Lease renew 'leaseId' must be a string when provided");
    }
    const ttlMs = this.parseTtl(input.ttl);
    if (identity.operation === "use") {
      // 续用只能操作当前已绑定的会话，显式传入的标识必须与之一致
      const boundId = identity.use!.leaseId;
      if (input.leaseId !== undefined && input.leaseId !== boundId) {
        throw leaseError(ACCESS_DENIED, "Lease renew can only target the current session", {
          operation: "use",
          reason: "lease-not-bound",
        });
      }
      input.leaseId = boundId;
    } else if (input.leaseId === undefined) {
      throw leaseError(INVALID_ARGUMENT, "Lease renew requires 'leaseId' or a current session");
    }
    const lease = this.resolveLease(input.leaseId);
    if (!lease) {
      throw notFound(input.leaseId);
    }
    if (identity.operation === "open" && lease.createdRunId !== identity.runId) {
      // open 执行只能续期自己创建的租约，不能延长他人会话
      throw notFound(lease.leaseId);
    }
    assertOwnerOrNotFound(lease, identity);
    if (lease.state === "closed") {
      throw leaseError(INVALID_STATE, `Lease '${lease.leaseId}' is closed and cannot be renewed`, {
        leaseId: lease.leaseId,
        reason: lease.endReason ?? "closed",
      });
    }
    if (lease.state === "closing") {
      throw leaseError(INVALID_STATE, `Lease '${lease.leaseId}' is being released`, {
        leaseId: lease.leaseId,
        reason: "closing",
      });
    }
    const now = this.clock.monotonic();
    if (lease.expiresAtMono <= now) {
      void this.beginCleanup(lease, "expired");
      throw leaseError(INVALID_STATE, `Lease '${lease.leaseId}' expired and cannot be renewed`, {
        leaseId: lease.leaseId,
        reason: "expired",
      });
    }
    const proc = this.processManager.getActiveProcess(lease.processId);
    if (!proc || proc.info.state !== "running") {
      void this.beginCleanup(lease, this.processEndReason(proc?.info.state), { skipUseWait: true });
      throw leaseError(INVALID_STATE, `Lease '${lease.leaseId}' is no longer available`, {
        leaseId: lease.leaseId,
        reason: lease.endReason ?? "process-exited",
      });
    }
    if (lease.lifetimeDeadlineMono <= now) {
      throw leaseError(INVALID_STATE, `Lease '${lease.leaseId}' reached the process lifetime limit`, {
        leaseId: lease.leaseId,
        reason: "process-at-lifetime-end",
      });
    }
    const requestedExpiry = now + ttlMs;
    lease.expiresAtMono = Math.min(requestedExpiry, lease.lifetimeDeadlineMono);
    this.ensureLoop();
    return { ...this.toView(lease), cappedByLifetime: requestedExpiry > lease.lifetimeDeadlineMono };
  }

  private async release(
    identity: LeaseCallOptions,
    rawInput: LeaseReleaseInput
  ): Promise<LeaseReleaseResult> {
    if (identity.operation === "use") {
      assertOperation(identity, "close", "releaseLease");
    }
    const input = assertLeaseInput(rawInput, ["leaseId", "graceMs"]) as unknown as LeaseReleaseInput;
    if (typeof input.leaseId !== "string" || input.leaseId.trim() === "") {
      throw leaseError(INVALID_ARGUMENT, "Lease release requires a non-empty 'leaseId'");
    }
    if (input.graceMs !== undefined && (!Number.isFinite(input.graceMs) || input.graceMs < 0)) {
      throw leaseError(INVALID_ARGUMENT, "Lease release 'graceMs' must be a non-negative finite number");
    }
    if (identity.operation === "close" && identity.use!.leaseId !== input.leaseId) {
      // 关闭只能作用于当前已绑定的会话；先于查找判定，不泄露其他会话是否存在
      throw leaseError(ACCESS_DENIED, "Lease release can only target the current session", {
        operation: "close",
        reason: "lease-not-bound",
      });
    }
    const lease = this.resolveLease(input.leaseId);
    if (!lease) {
      throw notFound(input.leaseId);
    }
    if (identity.operation === "open" && lease.createdRunId !== identity.runId) {
      // open 执行只能释放自己创建的租约（失败补偿），不能接管其他会话
      throw notFound(lease.leaseId);
    }
    // 释放只校验租户、主体、包实例与视图：代次退役后仍允许安全关闭；归属不符按不存在处理
    assertOwnerOrNotFound(lease, identity, { ignoreGeneration: true });
    if (lease.state !== "active") {
      if (lease.cleanupResult) {
        return lease.cleanupResult;
      }
      return lease.cleanupPromise ?? this.closedResult(lease);
    }
    return this.beginCleanup(lease, "released", {
      excludeUseId: identity.use?.useId,
      graceMs: input.graceMs,
    });
  }

  // ---------------------------------------------------------------------------
  // 在用登记与运行收尾
  // ---------------------------------------------------------------------------

  private endUse(lease: LeaseRecord, useId: string): void {
    lease.uses.delete(useId);
    // 每个等待者自行复查是否仍有需等待的使用者（排除项不计入）
    for (const waiter of [...lease.useWaiters]) {
      waiter();
    }
  }

  /**
   * 运行收尾：结束该运行的续用登记，并按 open 执行补偿其创建且未交付的进程。
   * 显式声明 operation=open 的运行（含从未调用租约能力的失败路径）与已取得租约的运行进入补偿；
   * 普通动作不进入此路径。outcome 为 failed 时额外释放该运行创建且尚未交付的租约；
   * 缺省视为交付未知，租约交由期限兜底。
   */
  async settleRun(runId: string, settlement: LeaseRunSettlement = {}): Promise<void> {
    if (this.closed) {
      return;
    }
    for (const lease of this.allLeases()) {
      for (const [useId, use] of [...lease.uses]) {
        if (use.runId === runId) {
          this.endUse(lease, useId);
        }
      }
    }
    const isOpenRun = settlement.operation === "open" || this.leaseAwareRuns.delete(runId);
    if (!isOpenRun) {
      return;
    }
    this.leaseAwareRuns.delete(runId);
    const outcome = settlement.outcome;
    // 同步段先封闸全部待释放租约，再等待清理与进程停止收敛，使运行收尾能观察到真实结果
    const cleanups: Promise<LeaseReleaseResult>[] = [];
    for (const lease of this.leases.values()) {
      if (lease.createdRunId !== runId) {
        continue;
      }
      if (outcome === "failed" && lease.state === "active") {
        cleanups.push(this.beginCleanup(lease, "released"));
      } else if (outcome === "succeeded") {
        lease.delivered = true;
      }
    }
    await Promise.all(cleanups);
    await this.processManager.stopRunProcesses(runId, (processId) => this.byProcess.has(processId));
  }

  // ---------------------------------------------------------------------------
  // 清理流水线
  // ---------------------------------------------------------------------------

  /**
   * 进入清理：同一租约并发触发（释放、到期、退出、撤销）只执行一次并共享结果。
   * 同步段完成封闸与状态翻转，随后等待在用操作、按归属停止进程并落定结果。
   */
  private beginCleanup(
    lease: LeaseRecord,
    reason: LeaseEndReason,
    options: CleanupOptions = {}
  ): Promise<LeaseReleaseResult> {
    if (lease.cleanupPromise) {
      return lease.cleanupPromise;
    }
    lease.state = "closing";
    lease.endReason = reason;
    lease.revocationCause = options.cause;
    const graceMs = options.graceMs ?? this.defaultCleanupGraceMs;
    lease.cleanupPromise = this.runCleanup(lease, {
      excludeUseId: options.excludeUseId,
      skipUseWait: options.skipUseWait ?? graceMs <= 0,
      graceMs,
      cause: options.cause,
    });
    return lease.cleanupPromise;
  }

  private async runCleanup(
    lease: LeaseRecord,
    options: ResolvedCleanupOptions
  ): Promise<LeaseReleaseResult> {
    this.emitChange();
    if (!options.skipUseWait && this.hasOtherUses(lease, options.excludeUseId)) {
      await this.waitForUses(lease, options);
    }

    let released = true;
    let cleanupError: string | undefined;
    const proc = this.processManager.getActiveProcess(lease.processId);
    // 进程已自行到达终态或已被驱逐时无需再次终止，资源确已释放；仅存活进程按归属停止
    if (proc && !isTerminalProcessState(proc.info.state)) {
      try {
        const info = await this.processManager.stop(
          proc.owner,
          lease.processId,
          { requestId: `lease-${lease.leaseId}-${lease.endReason}`, graceMs: CLEANUP_STOP_GRACE_MS },
          undefined,
          { endReason: isRevocation(lease.endReason) ? "revoked" : undefined }
        );
        released = isTerminalProcessState(info.state);
        if (!released) {
          const terminateError = this.processManager.getActiveProcess(lease.processId)?.lastTerminateError;
          cleanupError = terminateError
            ? `process remained in state '${info.state}' after stop: ${terminateError}`
            : `process remained in state '${info.state}' after stop`;
        }
      } catch (err) {
        released = false;
        cleanupError = err instanceof Error ? err.message : String(err);
      }
    }

    lease.released = released;
    lease.cleanupError = cleanupError;
    lease.state = "closed";
    lease.closedAtIso = this.clock.now().toISOString();
    lease.uses.clear();
    this.leases.delete(lease.leaseId);
    this.byProcess.delete(lease.processId);
    this.retainHistory(lease);

    const result: LeaseReleaseResult = {
      leaseId: lease.leaseId,
      reason: lease.endReason ?? "released",
      released,
    };
    lease.cleanupResult = result;
    if (!released) {
      this.lastCleanupFailure = {
        processId: lease.processId,
        owner: { ...lease.owner },
        reason: result.reason,
        message: cleanupError ?? "process did not reach a terminal state",
        at: lease.closedAtIso,
      };
      // 诊断不含会话标识与业务输入，只记录进程与原因
      this.logger?.error(
        `Lease cleanup did not release process '${lease.processId}': ${this.lastCleanupFailure.message}`,
        { processId: lease.processId, reason: result.reason }
      );
    }
    this.emitChange();
    return result;
  }

  private hasOtherUses(lease: LeaseRecord, excludeUseId: string | undefined): boolean {
    for (const useId of lease.uses.keys()) {
      if (useId !== excludeUseId) {
        return true;
      }
    }
    return false;
  }

  /** 等待在用操作归零或有界时限到期；超时后由调用方继续清理，计时器随结束立即释放。 */
  private waitForUses(lease: LeaseRecord, options: ResolvedCleanupOptions): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      let cancel: (() => void) | undefined;
      const finish = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        cancel?.();
        lease.useWaiters.delete(check);
        resolve();
      };
      const check = (): void => {
        if (!this.hasOtherUses(lease, options.excludeUseId)) {
          finish();
        }
      };
      lease.useWaiters.add(check);
      if (options.graceMs > 0) {
        cancel = this.scheduler.schedule(options.graceMs, finish);
      }
      check();
    });
  }

  private closedResult(lease: LeaseRecord): Promise<LeaseReleaseResult> {
    return Promise.resolve({
      leaseId: lease.leaseId,
      reason: lease.endReason ?? "released",
      released: lease.released ?? false,
    });
  }

  private handleProcessEnded(event: ProcessEndedEvent): void {
    const leaseId = this.byProcess.get(event.processId);
    if (!leaseId) {
      return;
    }
    const lease = this.leases.get(leaseId);
    if (!lease || lease.state !== "active") {
      return;
    }
    // 资源已自行终止：不再等待在用操作，直接封闸并落定
    void this.beginCleanup(lease, this.processEndReason(event.state), { skipUseWait: true });
  }

  private processEndReason(state: string | undefined): LeaseEndReason {
    return state === "failed" ? "process-failed" : "process-exited";
  }

  private retainHistory(lease: LeaseRecord): void {
    this.history.set(lease.leaseId, lease);
    while (this.history.size > this.maxHistory) {
      const oldest = this.history.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.history.delete(oldest);
    }
  }

  // ---------------------------------------------------------------------------
  // 到期扫描
  // ---------------------------------------------------------------------------

  /** 确保扫描循环运行；已有循环时唤醒其重读最近到期时间。 */
  private ensureLoop(): void {
    if (this.closed) {
      return;
    }
    if (!this.loopPromise) {
      this.loopPromise = this.runExpiryLoop().finally(() => {
        this.loopPromise = undefined;
      });
      return;
    }
    this.wakeLoop();
  }

  private wakeLoop(): void {
    this.wakeRequested = true;
    for (const sleeper of [...this.sleepers]) {
      sleeper();
    }
  }

  /**
   * 可唤醒休眠：计时器与唤醒信号任一先到即结束，并立即取消计时器。
   * ms 缺省表示只等待唤醒（无租约时不注册任何计时器）；已有唤醒请求或已关闭时直接返回。
   */
  private sleepOrWake(ms?: number): Promise<void> {
    if (this.wakeRequested || this.closed) {
      this.wakeRequested = false;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      let cancel: (() => void) | undefined;
      const finish = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        cancel?.();
        this.sleepers.delete(finish);
        resolve();
      };
      this.sleepers.add(finish);
      if (ms !== undefined) {
        cancel = this.scheduler.schedule(ms, finish);
      }
    });
  }

  /**
   * 单循环到期扫描：每轮重读全部活跃租约，触发已到期者清理，
   * 再按最近到期时间休眠；休眠可被新建、续期或关闭唤醒后重新计算。
   */
  private async runExpiryLoop(): Promise<void> {
    for (;;) {
      if (this.closed) {
        return;
      }
      const now = this.clock.monotonic();
      let next = Infinity;
      for (const lease of [...this.leases.values()]) {
        if (lease.state !== "active") {
          continue;
        }
        if (lease.expiresAtMono <= now) {
          void this.beginCleanup(lease, "expired");
        } else {
          next = Math.min(next, lease.expiresAtMono);
        }
      }
      if (next === Infinity) {
        await this.sleepOrWake();
        continue;
      }
      const waitMs = next - this.clock.monotonic();
      if (waitMs > 0) {
        await this.sleepOrWake(waitMs);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 校验与视图
  // ---------------------------------------------------------------------------

  private assertClosed(): void {
    if (this.closed) {
      throw leaseError(SERVICE_CLOSED, "Lease registry has been closed", {
        reason: "registry-closed",
      });
    }
  }

  private assertActive(signal: AbortSignal | undefined): void {
    if (signal?.aborted) {
      throw signal.reason instanceof ActionDockError
        ? signal.reason
        : leaseError(EXECUTION_ABORTED, "Lease operation was cancelled");
    }
  }

  private assertIdentity(identity: LeaseCallIdentity): void {
    if (!identity || !identity.owner) {
      throw leaseError(ACCESS_DENIED, "Missing required lease identity fields");
    }
    checkOwnerAuthorized(identity.owner, identity.owner);
    if (typeof identity.viewName !== "string" || identity.viewName === "") {
      throw leaseError(ACCESS_DENIED, "Missing required lease identity field 'viewName'");
    }
    if (typeof identity.runId !== "string" || identity.runId === "") {
      throw leaseError(ACCESS_DENIED, "Missing required lease identity field 'runId'");
    }
  }

  private parseTtl(ttl: unknown): number {
    if (typeof ttl !== "string") {
      throw leaseError(INVALID_ARGUMENT, "Lease 'ttl' must be a duration string such as '15m' or '30s'");
    }
    const ms = parseDuration(ttl);
    if (ms === undefined || !Number.isFinite(ms) || ms <= 0) {
      throw leaseError(INVALID_ARGUMENT, `Lease 'ttl' must be a positive finite duration, got '${ttl}'`, {
        ttl,
      });
    }
    if (ms > this.maxTtlMs) {
      throw leaseError(
        INVALID_ARGUMENT,
        `Lease 'ttl' exceeds the maximum of ${this.maxTtlMs}ms`,
        { ttl, maxTtlMs: this.maxTtlMs }
      );
    }
    return ms;
  }

  private resolveLease(leaseId: string): LeaseRecord | undefined {
    return this.leases.get(leaseId) ?? this.history.get(leaseId);
  }

  private allLeases(): LeaseRecord[] {
    return [...this.leases.values(), ...this.history.values()];
  }

  private monoToIso(mono: number): string {
    const wallNow = this.clock.now().getTime();
    const monoNow = this.clock.monotonic();
    return new Date(wallNow + (mono - monoNow)).toISOString();
  }

  private toView(lease: LeaseRecord): LeaseView {
    return {
      leaseId: lease.leaseId,
      processId: lease.processId,
      createdAt: lease.createdAtIso,
      expiresAt: this.monoToIso(lease.expiresAtMono),
      ...(lease.lifetimeDeadlineIso ? { lifetimeDeadline: lease.lifetimeDeadlineIso } : {}),
    };
  }

  private toSnapshot(lease: LeaseRecord): LeaseSnapshot {
    return {
      leaseId: lease.leaseId,
      processId: lease.processId,
      owner: { ...lease.owner },
      viewName: lease.viewName,
      hostEpoch: lease.hostEpoch,
      createdRunId: lease.createdRunId,
      delivered: lease.delivered,
      state: lease.state,
      createdAt: lease.createdAtIso,
      expiresAt: this.monoToIso(lease.expiresAtMono),
      ...(lease.lifetimeDeadlineIso ? { lifetimeDeadline: lease.lifetimeDeadlineIso } : {}),
      inUse: lease.uses.size,
      ...(lease.endReason ? { endReason: lease.endReason } : {}),
      ...(lease.revocationCause ? { revocationCause: lease.revocationCause } : {}),
      ...(lease.released === undefined ? {} : { released: lease.released }),
      ...(lease.cleanupError ? { cleanupError: lease.cleanupError } : {}),
      ...(lease.closedAtIso ? { closedAt: lease.closedAtIso } : {}),
    };
  }

  private emitChange(): void {
    if (!this.onChange) {
      return;
    }
    try {
      this.onChange(this.summary());
    } catch (err) {
      this.logger?.error("Lease onChange listener failed", { error: err instanceof Error ? err.message : String(err) });
    }
  }
}

// ---------------------------------------------------------------------------
// 纯函数辅助
// ---------------------------------------------------------------------------

function notFound(leaseId: string): ActionDockError {
  return leaseError(NOT_FOUND, `Lease '${leaseId}' not found`, { leaseId, reason: "lease-not-found" });
}

function notFoundSession(sessionId: string): ActionDockError {
  return leaseError(NOT_FOUND, `Session '${sessionId}' not found`, {
    sessionId,
    reason: "session-not-found",
  });
}

function isDetailedRevocation(reason: LeaseRevocationReason): boolean {
  return reason !== "revoked" && reason !== "host-shutdown";
}

function toEndReason(reason: LeaseRevocationReason): LeaseEndReason {
  return reason === "host-shutdown" ? "host-shutdown" : "revoked";
}

/** 操作收口：方法与宿主下发的会话操作不匹配即拒绝。 */
function assertOperation(
  identity: LeaseCallOptions,
  allowed: LeaseOperation,
  method: string
): void {
  if (identity.operation !== allowed) {
    throw leaseError(
      ACCESS_DENIED,
      `Lease method '${method}' is not allowed for operation '${identity.operation}'`,
      { operation: identity.operation, method, reason: "operation-not-allowed" }
    );
  }
}

function sameOwner(lease: LeaseRecord, owner: ProcessOwner, ignoreGeneration: boolean): boolean {
  return (
    owner.tenantId === lease.owner.tenantId &&
    owner.principalId === lease.owner.principalId &&
    owner.packageInstanceId === lease.owner.packageInstanceId &&
    (ignoreGeneration || owner.generationId === lease.owner.generationId)
  );
}

/**
 * 续用鉴权：归属或视图不符与不存在返回同一错误，杜绝通过错误差异枚举会话标识；
 * 仅代次不同时向已验明的所有者明确报告代次退役、只允许关闭。
 */
function assertUseAuthorized(lease: LeaseRecord, caller: LeaseCaller, sessionId: string): void {
  checkOwnerAuthorized(caller.owner, caller.owner);
  if (!sameOwner(lease, caller.owner, true) || caller.viewName !== lease.viewName) {
    throw leaseError(NOT_FOUND, `Session '${sessionId}' not found`, {
      sessionId,
      reason: "session-not-found",
    });
  }
  if (caller.owner.generationId !== lease.owner.generationId) {
    throw leaseError(
      INVALID_STATE,
      `Session '${sessionId}' belongs to a retired generation; only close is allowed`,
      { sessionId, generationId: lease.owner.generationId, reason: "generation-retired" }
    );
  }
}

function assertOwnerOrNotFound(
  lease: LeaseRecord,
  identity: LeaseCallIdentity,
  options: { ignoreGeneration?: boolean } = {}
): void {
  if (
    !sameOwner(lease, identity.owner, Boolean(options.ignoreGeneration)) ||
    identity.viewName !== lease.viewName
  ) {
    throw notFound(lease.leaseId);
  }
}

function generationKey(packageInstanceId: string, generationId: string): string {
  return `${packageInstanceId}:${generationId}`;
}

function isTerminalProcessState(state: string | undefined): boolean {
  return state === "exited" || state === "failed" || state === "lost";
}

function isRevocation(reason: LeaseEndReason | undefined): boolean {
  return reason === "revoked" || reason === "host-shutdown";
}

function matchesFilter(lease: LeaseRecord, filter: LeaseFilter): boolean {
  return (
    (filter.tenantId === undefined || lease.owner.tenantId === filter.tenantId) &&
    (filter.principalId === undefined || lease.owner.principalId === filter.principalId) &&
    (filter.packageInstanceId === undefined ||
      lease.owner.packageInstanceId === filter.packageInstanceId) &&
    (filter.generationId === undefined || lease.owner.generationId === filter.generationId) &&
    (filter.viewName === undefined || lease.viewName === filter.viewName)
  );
}

/**
 * 租约输入边界校验：必须是普通对象且只含允许字段，非法即拒。
 */
function assertLeaseInput(input: unknown, allowedKeys: string[]): Record<string, unknown> {
  if (
    typeof input !== "object" ||
    input === null ||
    Array.isArray(input) ||
    (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)
  ) {
    throw leaseError(INVALID_ARGUMENT, "Lease input must be a plain object");
  }
  const allowed = new Set(allowedKeys);
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== "string" || !allowed.has(key)) {
      throw leaseError(
        INVALID_ARGUMENT,
        `Unknown lease input field '${String(key)}'; allowed: ${allowedKeys.join(", ")}`
      );
    }
  }
  return input as Record<string, unknown>;
}

function leaseError<T extends Record<string, unknown>>(
  code: ActionDockError["code"],
  message: string,
  details?: T
): ActionDockError<T> {
  return new ActionDockError(code, message, details);
}
