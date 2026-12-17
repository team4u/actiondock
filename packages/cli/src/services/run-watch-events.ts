import {
  ActionDockError,
  CAPABILITY_UNAVAILABLE,
  EVENT_BACKPRESSURE_LIMIT,
  EVENT_CURSOR_EXPIRED,
  type EventsPort,
  type ExecutionEvent,
} from "@actiondock/core";
import { writeStderr } from "../renderer";
import type { CliContext } from "../types";

function renderLiveEvent(event: ExecutionEvent, context?: CliContext): void {
  if (event.type === "log") {
    const data = event.data === undefined ? "" : ` ${JSON.stringify(event.data)}`;
    writeStderr(`[${event.runId}] ${event.level}: ${event.message}${data}`, context);
  } else if (event.type === "progress") {
    const current = event.current === undefined ? "" : String(event.current);
    const total = event.total === undefined ? "" : `/${event.total}`;
    const details = [`${current}${total}`, event.message].filter(Boolean).join(" ");
    writeStderr(`[${event.runId}] progress${details ? `: ${details}` : ""}`, context);
  }
}

/** 通过序号续订一次。事件流不可恢复时，由调用方继续读取运行记录。 */
export async function followRunEvents(
  events: EventsPort,
  runId: string,
  signal: AbortSignal,
  onFinish: () => void,
  context?: CliContext
): Promise<void> {
  let lastSequence: number | undefined;
  for (const canResume of [true, false]) {
    if (signal.aborted) return;
    try {
      // 序号与事件 ID 属于不同的游标空间，即使事件 ID 看起来也是数字。
      for await (const event of events.events(runId, { after: lastSequence, signal })) {
        if (signal.aborted) return;
        if (event.runId !== runId) {
          throw new Error(`Received event for unexpected run '${event.runId}'`);
        }
        if (event.type === "error") {
          const { code, message } = event.error;
          if (code === EVENT_BACKPRESSURE_LIMIT || code === EVENT_CURSOR_EXPIRED) {
            throw new ActionDockError(code, message);
          }
        }

        if (event.historyTruncated) {
          const dropped = event.historyTruncated.droppedCount;
          const description = dropped === undefined
            ? "Earlier events are unavailable" : `${dropped} earlier events are unavailable`;
          writeStderr(`Warning: Run ${runId}: ${description}.`, context);
        }

        // 旧服务可能发送没有序号的完成事件，仍可据此唤醒状态查询。
        if (event.type !== "finish" || event.sequence !== undefined) {
          const expected = (lastSequence ?? -1) + 1;
          if (!Number.isSafeInteger(event.sequence) || event.sequence < 0) {
            throw new Error("Received event without a valid sequence");
          }
          if (event.sequence < expected) continue;
          if (event.sequence > expected && !event.historyTruncated) {
            throw new Error(`Event sequence gap (expected ${expected}, received ${event.sequence})`);
          }
          lastSequence = event.sequence;
        }

        if (event.type === "finish") {
          onFinish();
          return;
        }
        renderLiveEvent(event, context);
      }
      throw new Error("Event stream ended before a finish event arrived");
    } catch (err: unknown) {
      if (signal.aborted) return;
      const code = (err as { code?: unknown } | undefined)?.code;
      const message = err instanceof Error ? err.message : String(err);
      const diagnostic = typeof code === "string" ? `[${code}] ${message}` : message;
      const retry = canResume && code !== EVENT_CURSOR_EXPIRED && code !== CAPABILITY_UNAVAILABLE;
      writeStderr(
        `Warning: Run ${runId}: ${diagnostic}. ${retry ? "Reconnecting to the event stream once." : "Continuing with read-only status polling."}`,
        context
      );
      if (!retry) return;
    }
  }
}
