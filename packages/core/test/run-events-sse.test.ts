import assert from "node:assert/strict";
import { it } from "node:test";
import type { ExecutionEvent, RunRecord } from "@actiondock/sdk";
import { InMemoryEventSink } from "../src/runtime/events";
import { handleRunsRoutes } from "../src/server/routes/runs";
import type { ActionDockService, EventsPort } from "../src/service/types";
import { parseSseMessages } from "../src/service/sse-parser";
import { decodeExecutionEvent } from "../src/service/sse-stream";

const record: RunRecord = {
  id: "run-1", rootRunId: "run-1", packageId: "test", packageInstanceId: "test", actionId: "action",
  generationId: "gen", ownerId: "owner", status: "running", startedAt: "2026-01-01T00:00:00.000Z",
};

async function openEvents(events: EventsPort["events"], run: RunRecord = record, headers?: HeadersInit): Promise<Response> {
  const url = new URL(`http://localhost/api/v2/runs/${run.id}/events`);
  const service = { runs: { get: async () => run }, events: { events } } as unknown as ActionDockService;
  const response = await handleRunsRoutes({
    req: new Request(url, { headers }), url, pathname: url.pathname, corsHeaders: {},
    service, projectRoot: null, options: {}, activePolicy: { packageAllowlist: ["*"] },
  });
  assert.ok(response);
  return response;
}

function progress(sequence: number): ExecutionEvent {
  return { runId: record.id, rootRunId: record.rootRunId, sequence, timestamp: record.startedAt, type: "progress", current: sequence };
}

it("sends the first comment and heartbeats at a silent live cursor, then aborts the pending pull on cancellation", { timeout: 3000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const sink = new InMemoryEventSink();
  sink.emit(progress(0));
  const released = Promise.withResolvers<void>();
  const events: EventsPort["events"] = async function* (runId, options) {
    try {
      yield* sink.subscribe(runId, options);
    } finally {
      released.resolve();
    }
  };

  const response = await openEvents(events, record, { "Last-Event-ID": "1" });
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  assert.strictEqual(decoder.decode((await reader.read()).value), ": connected\n\n");
  const next = reader.read();
  t.mock.timers.tick(15_000);
  assert.strictEqual(decoder.decode((await next).value), ": heartbeat\n\n");
  await reader.cancel();
  await released.promise;
});

it("closes with the persisted result when a terminal run has no retained events", { timeout: 3000 }, async () => {
  const sink = new InMemoryEventSink();
  const finished = { ...record, status: "success" as const, finishedAt: "2026-01-01T00:00:01.000Z", output: { done: true } };
  const response = await openEvents(sink.subscribe.bind(sink), finished);
  const [message, ...rest] = await Array.fromAsync(parseSseMessages(response.body!));
  assert.deepStrictEqual(rest, []);
  assert.deepStrictEqual(decodeExecutionEvent(message, record.id), {
    runId: record.id, rootRunId: record.rootRunId, type: "finish", sequence: 0, timestamp: finished.finishedAt,
    historyTruncated: {}, eventId: undefined, result: { ok: true, runId: record.id, data: { done: true } },
  });
  const stale = await openEvents(sink.subscribe.bind(sink), finished, { "Last-Event-ID": "1" });
  assert.strictEqual(stale.status, 410);
});

it("keeps a slow SSE response bounded and ends it with an error frame without a cursor or a finish", { timeout: 3000 }, async () => {
  const sink = new InMemoryEventSink({ maxSubscriberQueueSize: 2 });
  sink.emit(progress(0));
  const started = Promise.withResolvers<void>();
  const events: EventsPort["events"] = (runId, options) => sink.subscribe(runId, {
    ...options,
    onReady(history) {
      options?.onReady?.(history);
      started.resolve();
    },
  });
  const response = await openEvents(events);
  const messages = parseSseMessages(response.body!);
  assert.strictEqual((await messages.next()).value?.id, "1");
  await started.promise;

  for (let sequence = 1; sequence <= 5; sequence++) sink.emit(progress(sequence));
  const [message, ...rest] = await Array.fromAsync(messages);
  const event = decodeExecutionEvent(message, record.id);
  assert.strictEqual(event.type, "error");
  assert.strictEqual(event.error.code, "EVENT_BACKPRESSURE_LIMIT");
  assert.strictEqual(message.id, undefined);
  assert.deepStrictEqual(rest, []);
});

it("marks only the first retained event when replay starts after history truncation", { timeout: 3000 }, async () => {
  const sink = new InMemoryEventSink({ maxEventsPerRun: 2 });
  sink.emit(progress(0));
  sink.emit(progress(1));
  sink.emit({ ...progress(2), type: "finish", result: { ok: true, runId: record.id, data: null } });
  const response = await openEvents(sink.subscribe.bind(sink), { ...record, status: "success" });
  const frames = await Array.fromAsync(parseSseMessages(response.body!));
  const [first, finish] = frames.map((frame) => decodeExecutionEvent(frame, record.id));
  assert.deepStrictEqual(frames.map((frame) => frame.id), ["2", "3"]);
  assert.deepStrictEqual(first.historyTruncated, { droppedCount: 1 });
  assert.strictEqual(finish.type, "finish");
  assert.strictEqual(finish.historyTruncated, undefined);
});

it("rejects malformed data frames with a protocol error", () => {
  assert.throws(() => decodeExecutionEvent({ event: "log", data: "not json" }, record.id), {
    code: "PROTOCOL_UNSUPPORTED",
  });
});
