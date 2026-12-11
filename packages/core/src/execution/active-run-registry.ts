import type { Logger } from "@actiondock/sdk";
import type { Clock } from "../storage/clock";
import type { RuntimeStorage } from "../storage/types";
import type { ExecutionTicket, ExecutionHandle } from "./types";

/**
 * 在途运行心跳刷新间隔（毫秒）。
 *
 * 必须显著小于存活判定的宽限期（见 run-liveness 的 RUN_LIVENESS_GRACE_MS），
 * 保证心跳正常的宿主绝不被误判过期；间隔内崩溃由进程探测兜底，
 * 心跳只服务无进程标识的遗留记录收敛判定。
 */
export const RUN_HEARTBEAT_INTERVAL_MS = 30_000;

/**
 * 在途运行登记项：单次执行的生命周期跟踪实体。
 */
export interface ActiveRun {
  runId: string;
  controller: AbortController;
  status: import("@actiondock/sdk").RunStatus;
  startedAt: string;
  signal?: AbortSignal;
  onAbort?: () => void;
  ticket: ExecutionTicket & ExecutionHandle;
}

/**
 * 在途运行登记表：在途运行表、并发预留票据与心跳定时器的统一生命周期管理者。
 *
 * 职责单一聚焦：
 * - 在途运行登记、查询、注销与并发容量判定；
 * - 并发预留票据（reservedSlots）的获取与释放；
 * - 在途运行心跳定时器的按需启动与关闭期停止（定时器 unref，无在途运行时不产生调度）。
 *
 * 执行编排（DefaultExecutionService）仅消费其登记/查询/注销接口，
 * 不再内联维护在途表与心跳定时器细节。
 */
export class ActiveRunRegistry {
  private readonly runs = new Map<string, ActiveRun>();
  private readonly storage: RuntimeStorage;
  private readonly logger?: Logger;
  private readonly heartbeatIntervalMs: number;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private closing = false;
  private reservedSlots = 0;

  constructor(options: {
    storage: RuntimeStorage;
    logger?: Logger;
    heartbeatIntervalMs?: number;
  }) {
    this.storage = options.storage;
    this.logger = options.logger;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? RUN_HEARTBEAT_INTERVAL_MS;
  }

  /** 获取在途运行总数（登记项与预留票据之和） */
  get size(): number {
    return this.runs.size + this.reservedSlots;
  }

  /** 查询指定运行 ID 的在途登记项 */
  get(runId: string): ActiveRun | undefined {
    return this.runs.get(runId);
  }

  /** 全部在途登记项快照 */
  entries(): ActiveRun[] {
    return Array.from(this.runs.values());
  }

  /** 并发容量判定：当前总数是否已达上限 */
  isAtCapacity(maxActiveRuns: number): boolean {
    return this.size >= maxActiveRuns;
  }

  /** 获取一个并发预留票据（解析与校验阶段占用名额） */
  reserveSlot(): () => void {
    this.reservedSlots++;
    let released = false;
    return () => {
      if (!released) {
        this.reservedSlots--;
        released = true;
      }
    };
  }

  /** 登记在途运行并按需启动心跳定时器 */
  register(run: ActiveRun): void {
    this.runs.set(run.runId, run);
    this.ensureHeartbeatTimer();
  }

  /** 注销在途运行登记项 */
  remove(runId: string): void {
    this.runs.delete(runId);
  }

  /**
   * 确保在途运行心跳定时器存在。
   *
   * 存活判定的第一依据是进程探测（运行记录已落库宿主进程标识），
   * 心跳是对遗留记录（无进程标识）与其他协作场景的兜底信号：
   * 持有进程周期性刷新在途记录的心跳时间戳，收割方仅对心跳过期的
   * 遗留记录做宽限期判定，正常运行中的记录绝不会被误判过期。
   * 定时器不阻塞进程退出（unref），无在途运行时不产生任何调度。
   */
  private ensureHeartbeatTimer(): void {
    if (this.heartbeatTimer) return;
    const touch = () => {
      if (this.closing || this.runs.size === 0) return;
      if (typeof this.storage.touchRunHeartbeat !== "function") return;
      try {
        this.storage.touchRunHeartbeat(Array.from(this.runs.keys()));
      } catch (err: any) {
        // 心跳失败不影响执行主链路，存活判定仍可依赖进程探测，但必须通过 logger.warn 记录告警
        const errDetail = err instanceof Error ? `${err.message}${err.stack ? `\n${err.stack}` : ""}` : String(err);
        const warnMsg = `[ExecutionService] Failed to touch run heartbeat: ${errDetail}`;
        if (this.logger) {
          this.logger.warn(warnMsg, {
            error: err instanceof Error ? err.message : String(err),
            stack: err instanceof Error ? err.stack : undefined,
          });
        } else {
          console.warn(warnMsg);
        }
      }
    };
    this.heartbeatTimer = setInterval(touch, this.heartbeatIntervalMs);
    if (this.heartbeatTimer.unref) {
      this.heartbeatTimer.unref();
    }
  }

  /** 进入排水态：拒绝新任务预留但保留在途任务控制器与心跳，等待其自然完成 */
  beginDrain(): ActiveRun[] {
    this.closing = true;
    this.reservedSlots = 0;
    return this.entries();
  }

  /** 进入关闭态：停止心跳定时器、清空预留票据并终止全部在途控制器 */
  beginClose(): ActiveRun[] {
    this.closing = true;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    this.reservedSlots = 0;
    const snapshot = this.entries();
    for (const active of snapshot) {
      active.controller.abort(new Error("Service shutting down"));
    }
    return snapshot;
  }

  /** 清空全部在途登记项（仅在等待在途运行结算后调用） */
  clear(): void {
    this.runs.clear();
  }
}
