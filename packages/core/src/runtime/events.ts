import type { ExecutionEvent } from "@actiondock/sdk";
import { ActionDockError, EVENT_BACKPRESSURE_LIMIT, EVENT_CURSOR_EXPIRED, INVALID_ARGUMENT } from "../errors";

export interface EventSinkSubscribeOptions {
  /** 数字表示运行内序号，字符串表示完整事件标识。 */
  after?: number | string;
  /** 外部取消信号 */
  signal?: AbortSignal;
  /** 最大实时事件队列深度 */
  maxQueueSize?: number;
  /** @internal 服务端为已知终态的运行请求有限回放。 */
  replayOnly?: boolean;
  /** @internal 游标已校验、订阅已建立时调用。hasFinish 表示快照中是否包含 finish。 */
  onReady?: (history: { hasFinish?: boolean }) => void;
}

export interface EventSink {
  emit(event: ExecutionEvent): void;
  subscribe(runId: string, options?: EventSinkSubscribeOptions): AsyncIterable<ExecutionEvent>;
  clear(runId: string): void;
  close?(): void;
}

export interface InMemoryEventSinkOptions {
  /** 单个运行最大缓冲事件数（默认 1000） */
  maxEventsPerRun?: number;
  /** 全局最大缓存运行数（默认 500） */
  maxRuns?: number;
  /** 订阅者实时队列上限（默认 1000） */
  maxSubscriberQueueSize?: number;
}

interface RunBuffer {
  entries: ExecutionEvent[];
  lastAccessedAt: number;
  isTerminal: boolean;
  droppedCount: number;
  lastDroppedSequence?: number;
}

class SubscriberChannel {
  readonly queue: ExecutionEvent[] = [];
  done = false;
  overflow?: ExecutionEvent;
  notify?: () => void;

  private readonly maxQueueSize: number;
  private readonly afterSequence: number;

  constructor(maxQueueSize: number, afterSequence: number) {
    this.maxQueueSize = maxQueueSize;
    this.afterSequence = afterSequence;
  }

  receive(event: ExecutionEvent): void {
    if (this.done || event.sequence <= this.afterSequence) return;
    if (this.queue.length === this.maxQueueSize) {
      const { runId, rootRunId, sequence, timestamp } = event;
      this.stop();
      this.overflow = {
        type: "error", runId, rootRunId, sequence, timestamp,
        error: {
          code: EVENT_BACKPRESSURE_LIMIT,
          message: "Event subscriber could not keep up with the live stream",
          details: { maxQueueSize: this.maxQueueSize },
        },
      };
      return;
    }
    this.queue.push(event);
    this.wake();
  }

  stop(): void {
    this.done = true;
    this.queue.length = 0;
    this.overflow = undefined;
    this.wake();
  }

  private wake(): void {
    const notify = this.notify;
    this.notify = undefined;
    notify?.();
  }
}

function positiveLimit(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ActionDockError(INVALID_ARGUMENT, `${name} must be a positive safe integer`);
  }
  return value;
}

/** 保留有界历史，向每个订阅者独立分发实时事件。 */
export class InMemoryEventSink implements EventSink {
  private readonly runs = new Map<string, RunBuffer>();
  private readonly listeners = new Map<string, Set<SubscriberChannel>>();
  private readonly evictedRuns = new Set<string>();
  private globalEventSeq = 0;

  private readonly maxEventsPerRun: number;
  private readonly maxRuns: number;
  private readonly maxSubscriberQueueSize: number;

  constructor(options: InMemoryEventSinkOptions = {}) {
    this.maxEventsPerRun = positiveLimit(options.maxEventsPerRun ?? 1000, "maxEventsPerRun");
    this.maxRuns = positiveLimit(options.maxRuns ?? 500, "maxRuns");
    this.maxSubscriberQueueSize = positiveLimit(options.maxSubscriberQueueSize ?? 1000, "maxSubscriberQueueSize");
  }

  emit(event: ExecutionEvent): void {
    const runId = event.runId;
    const now = Date.now();
    let run = this.runs.get(runId);
    if (!run) {
      if (this.runs.size >= this.maxRuns) this.evictOldestRun();
      const droppedCount = this.evictedRuns.delete(runId) ? Math.max(event.sequence, 0) : 0;
      run = {
        entries: [], lastAccessedAt: now, isTerminal: false, droppedCount,
        lastDroppedSequence: droppedCount > 0 ? droppedCount - 1 : undefined,
      };
      this.runs.set(runId, run);
    }
    if (run.isTerminal) return;

    const entry = event.eventId ? event : { ...event, eventId: String(++this.globalEventSeq) };
    run.lastAccessedAt = now;
    if (run.entries.length === this.maxEventsPerRun) {
      run.lastDroppedSequence = run.entries.shift()!.sequence;
      run.droppedCount++;
    }
    run.entries.push(entry);
    run.isTerminal = entry.type === "finish";

    const subscribers = this.listeners.get(runId);
    if (!subscribers) return;
    for (const channel of subscribers) {
      channel.receive(entry);
      if (channel.done) subscribers.delete(channel);
    }
    if (subscribers.size === 0) this.listeners.delete(runId);
  }

  async *subscribe(runId: string, options: EventSinkSubscribeOptions = {}): AsyncIterable<ExecutionEvent> {
    if (options.signal?.aborted) return;

    const { after, onReady } = options;
    const run = this.runs.get(runId);
    const snapshot = run?.entries.slice() ?? [];
    const cursorIndex = typeof after === "string"
      ? snapshot.findIndex((event) => event.eventId === after)
      : -1;
    if (typeof after === "number" && !Number.isSafeInteger(after)) {
      throw new ActionDockError(INVALID_ARGUMENT, "Event sequence cursor must be a safe integer");
    }
    if (
      (typeof after === "string" && cursorIndex === -1) ||
      (typeof after === "number" && (
        (run?.lastDroppedSequence !== undefined && after < run.lastDroppedSequence) ||
        (!run && (options.replayOnly || this.evictedRuns.has(runId)))
      ))
    ) {
      throw new ActionDockError(EVENT_CURSOR_EXPIRED, "Event cursor is outside the retained history", {
        runId, after, earliestEventId: snapshot[0]?.eventId, earliestSequence: snapshot[0]?.sequence,
      }, 410);
    }
    if (run) run.lastAccessedAt = Date.now();

    const afterSequence = typeof after === "number" ? after : (snapshot[cursorIndex]?.sequence ?? -1);
    const follow = !options.replayOnly && !run?.isTerminal && !this.evictedRuns.has(runId);
    const maxQueueSize = positiveLimit(options.maxQueueSize ?? this.maxSubscriberQueueSize, "maxQueueSize");
    const channel = new SubscriberChannel(maxQueueSize, afterSequence);
    let subscribers = this.listeners.get(runId);
    if (follow) {
      if (!subscribers) {
        subscribers = new Set();
        this.listeners.set(runId, subscribers);
      }
      subscribers.add(channel);
    }

    const cleanup = () => {
      channel.stop();
      subscribers?.delete(channel);
      if (subscribers?.size === 0 && this.listeners.get(runId) === subscribers) this.listeners.delete(runId);
      options.signal?.removeEventListener("abort", cleanup);
    };
    options.signal?.addEventListener("abort", cleanup, { once: true });

    try {
      onReady?.({ hasFinish: run?.isTerminal ?? false });
      let droppedCount = after === undefined ? run?.droppedCount : undefined;
      for (let index = cursorIndex + 1; index < snapshot.length && !channel.done; index++) {
        const event = snapshot[index];
        if (event.sequence <= afterSequence) continue;
        yield droppedCount ? { ...event, historyTruncated: { droppedCount } } : event;
        droppedCount = undefined;
        if (event.type === "finish") return;
      }

      while (follow && !channel.done) {
        const event = channel.queue.shift();
        if (event) {
          yield event;
          if (event.type === "finish") return;
        } else {
          await new Promise<void>((resolve) => { channel.notify = resolve; });
        }
      }
      if (channel.overflow) yield channel.overflow;
    } finally {
      cleanup();
    }
  }

  clear(runId: string): void {
    this.evictedRuns.add(runId);
    if (this.evictedRuns.size > 2000) {
      this.evictedRuns.delete(this.evictedRuns.values().next().value!);
    }
    this.runs.delete(runId);
    const subscribers = this.listeners.get(runId);
    this.listeners.delete(runId);
    for (const channel of subscribers ?? []) channel.stop();
  }

  getRunStats(runId: string): { count: number; isTerminal: boolean; droppedCount: number } | undefined {
    const run = this.runs.get(runId);
    if (!run) return undefined;
    return { count: run.entries.length, isTerminal: run.isTerminal, droppedCount: run.droppedCount };
  }

  getRunCount(): number {
    return this.runs.size;
  }

  private evictOldestRun(): void {
    let candidate: [string, RunBuffer] | undefined;
    for (const entry of this.runs) {
      const [, run] = entry;
      const current = candidate?.[1];
      if (!current || (run.isTerminal && !current.isTerminal) || (
        run.isTerminal === current.isTerminal && run.lastAccessedAt < current.lastAccessedAt
      )) candidate = entry;
    }
    if (candidate) this.clear(candidate[0]);
  }

  close(): void {
    for (const subscribers of this.listeners.values()) {
      for (const channel of subscribers) channel.stop();
    }
    this.listeners.clear();
  }
}
