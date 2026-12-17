/**
 * 远端运行轮询兜底。
 *
 * 职责单一：SSE 事件流不可用且等待预算仍有剩余时，按指数退避轮询远端
 * 运行详情直至终态、取消或超时上限；并将终态运行记录翻译为统一
 * ExecutionResult 结构。不感知 SSE 通道与门面生命周期。
 */

import type { ExecutionResult, RunRecord } from "@actiondock/sdk";
import { ActionDockError, EXECUTION_FAILED, RUN_INTERRUPTED, TIMEOUT } from "../errors";
import { isRemoteTerminalResult } from "../client/actions";
import type { Clock } from "../storage/clock";
import { isTerminalRunStatus } from "../storage/types";
import type { RunsPort } from "./types";

function formatTerminalRunResult(run: RunRecord): ExecutionResult {
  if (run.status === "success") {
    if (run.output === undefined) {
      throw new Error(`Missing output for successful run '${run.id}'`);
    }
    return { ok: true, runId: run.id, data: run.output };
  }
  return {
    ok: false,
    runId: run.id,
    error: run.error ?? (run.status === "interrupted"
      ? { code: RUN_INTERRUPTED, message: `Run '${run.id}' was interrupted` }
      : { code: EXECUTION_FAILED, message: `Run finished with status ${run.status}` }),
  };
}

/** 指数退避轮询仅查询状态，沿用 SSE 阶段的同一等待期限。 */
export async function pollRunCompletion(
  runs: Pick<RunsPort, "get">,
  clock: Clock,
  runId: string,
  signal: AbortSignal,
  expiresAt: number
): Promise<ExecutionResult> {
  let delayMs = Math.min(150, Math.max(10, Math.floor((expiresAt - clock.monotonic()) / 4)));
  while (clock.monotonic() < expiresAt) {
    signal.throwIfAborted();
    const run = await runs.get(runId, { signal });
    if (run !== undefined) {
      if (run?.id !== runId || (run.status !== "running" && !isTerminalRunStatus(run.status))) {
        throw new Error(`Invalid run record for '${runId}'`);
      }
      if (isTerminalRunStatus(run.status)) {
        const result = formatTerminalRunResult(run);
        if (!isRemoteTerminalResult(result, runId)) {
          throw new Error(`Invalid terminal run record for '${runId}'`);
        }
        return result;
      }
    }
    const remainingMs = expiresAt - clock.monotonic();
    if (remainingMs > 0 && !signal.aborted) {
      await clock.sleep(Math.min(delayMs, remainingMs));
    }
    delayMs = Math.min(delayMs * 2, 2000);
  }
  signal.throwIfAborted();
  throw new ActionDockError(TIMEOUT, `Timed out waiting for run '${runId}' completion`);
}
