import type { ActionContext } from "@actiondock/sdk";
import { ActionDockError, SERVICE_RESULT_UNKNOWN } from "../errors";

export const SIDE_EFFECTS_ANNOTATION = "actiondock.sideEffects";

export type WorkerRunStart = Int32Array<SharedArrayBuffer>;

const pending = 0;
const started = 1;
const stopped = 2;

export const sideEffectRuns = new WeakMap<ActionContext, { workerStart?: WorkerRunStart }>();

export function createWorkerRunStart(): WorkerRunStart {
  return new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
}

// 用原子状态裁定超时与进入 run 的先后，避免消息传递延迟误报未开始。
export function enterWorkerRun(state: WorkerRunStart): boolean {
  return Atomics.compareExchange(state, 0, pending, started) === pending;
}

/** 阻止尚未开始的调用进入 run，并返回该调用是否已进入 run。 */
export function stopPendingWorkerRun(state: WorkerRunStart): boolean {
  return Atomics.compareExchange(state, 0, pending, stopped) === started;
}

export function sideEffectInterruptedError(reason: "timed out" | "lost its worker"): ActionDockError {
  return new ActionDockError(
    SERVICE_RESULT_UNKNOWN,
    `Action ${reason} after execution began and its side effects could not be confirmed. Verify the outcome before retrying.`
  );
}
