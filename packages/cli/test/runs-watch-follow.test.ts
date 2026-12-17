import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { join } from "node:path";
import { it } from "node:test";
import {
  ActionDockError,
  CAPABILITY_UNAVAILABLE,
  EVENT_BACKPRESSURE_LIMIT,
  EVENT_CURSOR_EXPIRED,
  type ActionDockService,
  type ExecutionEvent,
  type RunRecord,
} from "@actiondock/core";
import { addProfile } from "@actiondock/core/profile";
import { main } from "../src/index";
import { pollRunsUntilTerminal } from "../src/services/run-watch";
import { followRunEvents } from "../src/services/run-watch-events";

const timestamp = "2026-01-01T00:00:00Z";

function record(id: string, status: RunRecord["status"] = "running"): RunRecord {
  return {
    id,
    status,
    rootRunId: id,
    packageId: "pkg.watch",
    packageInstanceId: "instance",
    actionId: "step",
    generationId: "generation",
    ownerId: "owner",
    startedAt: timestamp,
  };
}

function eventMetadata(runId: string, sequence: number) {
  return { runId, rootRunId: runId, timestamp, sequence, eventId: String(sequence + 100) };
}

function log(runId: string, sequence: number, message: string): ExecutionEvent {
  return { ...eventMetadata(runId, sequence), type: "log", level: "info", message };
}

function finish(runId: string, sequence: number): ExecutionEvent {
  return {
    ...eventMetadata(runId, sequence),
    type: "finish",
    result: { ok: false, runId, error: { code: "FAILED", message: "unverified event result" } },
  };
}

function sendEvent(response: ServerResponse, event: ExecutionEvent): void {
  response.write(`id: ${event.eventId}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

it("远端 Profile 跟随多条运行，实时内容走 stderr，最终输出以运行记录为准", { timeout: 5000 }, async (t) => {
  const home = mkdtempSync(join(import.meta.dirname, ".watch-follow-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const subscriptions = new Map<string, ServerResponse>();
  const complete = new Set<string>();
  const requests: string[] = [];
  const requestId = "request-b";
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");
    requests.push(`${req.method} ${url.pathname}`);
    if (url.pathname === "/api/v2/runs") {
      assert.deepEqual(url.searchParams.getAll("requestIds"), [requestId]);
      res.end(JSON.stringify({ items: [{ ...record("run-b", "failed"), requestId }] }));
      return;
    }
    const [, runId, route] = url.pathname.match(/^\/api\/v2\/runs\/([^/]+)(?:\/([^/]+))?$/) ?? [];
    if (route === "events") {
      subscriptions.set(runId, res);
      res.setHeader("content-type", "text/event-stream");
      sendEvent(res, log(runId, 0, "started"));
      sendEvent(res, {
        ...eventMetadata(runId, 1),
        type: "progress",
        current: 0,
        total: 3,
        message: "working",
      });
      return;
    }
    res.end(JSON.stringify(complete.has(runId)
      ? { ...record(runId, "success"), output: { persisted: runId } }
      : record(runId)));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  addProfile("office", { serverUrl: `http://127.0.0.1:${address.port}` }, home);

  for (const json of [false, true]) {
    subscriptions.clear();
    complete.clear();
    requests.length = 0;
    const stdout: string[] = [];
    const stderr: string[] = [];
    const exitCode = await main([
      "runs", "watch", "run-a", "-p", "office", "--follow", "--request-id", requestId,
      "--interval", "30s", "--timeout", "2s", ...(json ? ["--json"] : []),
    ], { signal: new AbortController().signal }, {
      customHome: home,
      stdout: (line) => stdout.push(line),
      stderr: (line) => {
        stderr.push(line);
        const runId = line.match(/^\[(run-[ab])\] progress: 0\/3 working$/)?.[1];
        if (runId) {
          assert.deepEqual(stdout, []);
          complete.add(runId);
          sendEvent(subscriptions.get(runId)!, finish(runId, 2));
        }
      },
    });

    assert.equal(exitCode, 0);
    assert.deepEqual([...subscriptions.keys()].sort(), ["run-a", "run-b"]);
    assert.ok(requests.every((request) => request.startsWith("GET ")));
    assert.deepEqual(stderr.sort(), [
      "[run-a] info: started", "[run-a] progress: 0/3 working",
      "[run-b] info: started", "[run-b] progress: 0/3 working",
    ]);
    assert.equal(stdout.length, 1);
    if (json) {
      assert.deepEqual(JSON.parse(stdout[0]), {
        ok: true, reason: "all_terminal", timedOut: false, interrupted: false,
        runs: [
          { runId: "run-a", source: "remote", status: "success", terminal: true, data: { persisted: "run-a" } },
          { runId: "run-b", source: "remote", requestId, status: "success", terminal: true, data: { persisted: "run-b" } },
        ],
      });
    } else {
      assert.match(stdout[0], /run-a.+success[\s\S]+run-b.+request-b.+success/);
    }
  }
});

it("事件序号有缺口时用数字序号续订，跳过重放的重复事件", async () => {
  const cursors: Array<number | string | undefined> = [];
  const stderr: string[] = [];
  let completed = false;
  await followRunEvents({
    async *events(runId, options) {
      cursors.push(options?.after);
      yield log(runId, 0, "first");
      if (options?.after === undefined) {
        yield log(runId, 2, "skip until repaired");
      } else {
        yield log(runId, 1, "recovered");
        yield log(runId, 2, "last");
        yield finish(runId, 3);
      }
    },
  }, "run-a", new AbortController().signal, () => { completed = true; }, {
    stderr: (line) => stderr.push(line),
  });

  assert.deepEqual(cursors, [undefined, 0]);
  assert.equal(completed, true);
  assert.match(stderr[1], /Event sequence gap \(expected 1, received 2\).*Reconnecting/);
  assert.deepEqual(stderr.filter((line) => line.startsWith("[")), [
    "[run-a] info: first", "[run-a] info: recovered", "[run-a] info: last",
  ]);
});

it("已截断历史告警后仍显示保留的日志并等待终态", async () => {
  const stderr: string[] = [];
  let finished = false;
  await followRunEvents({
    async *events(runId) {
      yield { ...log(runId, 200, "still retained"), historyTruncated: { droppedCount: 200 } };
      yield finish(runId, 201);
    },
  }, "run-a", new AbortController().signal, () => { finished = true; }, {
    stderr: (line) => stderr.push(line),
  });
  assert.equal(finished, true);
  assert.deepEqual(stderr, [
    "Warning: Run run-a: 200 earlier events are unavailable.",
    "[run-a] info: still retained",
  ]);
});

it("订阅背压后游标过期，明确告警并继续轮询直到运行终态", { timeout: 2000 }, async () => {
  const cursors: Array<number | string | undefined> = [];
  const stderr: string[] = [];
  const fallback = Promise.withResolvers<void>();
  let complete = false;
  const service = {
    events: {
      async *events(runId, options) {
        cursors.push(options?.after);
        if (options?.after !== undefined) {
          throw new ActionDockError(EVENT_CURSOR_EXPIRED, "Cursor expired");
        }
        yield log(runId, 0, "first");
        yield {
          ...eventMetadata(runId, 0),
          type: "error",
          error: { code: EVENT_BACKPRESSURE_LIMIT, message: "Queue full" },
        };
      },
    },
    runs: {
      get: async (runId: string) => record(runId, complete ? "success" : "running"),
    },
  } satisfies Pick<ActionDockService, "events"> & { runs: Pick<ActionDockService["runs"], "get"> };
  const outcome = await pollRunsUntilTerminal([{ runId: "run-a", source: "remote" }], {
    service: service as unknown as ActionDockService,
    follow: true,
    intervalMs: 1,
    sleep: () => fallback.promise,
    context: {
      stderr: (line) => {
        stderr.push(line);
        if (line.includes(EVENT_CURSOR_EXPIRED)) {
          complete = true;
          fallback.resolve();
        }
      },
    },
  });

  assert.equal(outcome.reason, "all_terminal");
  assert.equal(outcome.ok, true);
  assert.deepEqual(cursors, [undefined, 0]);
  assert.match(stderr[1], /EVENT_BACKPRESSURE_LIMIT.*Reconnecting/);
  assert.match(stderr[2], /EVENT_CURSOR_EXPIRED.*read-only status polling/);
});

it("反复提前断流只重连一次，重复日志不会重新输出", async () => {
  const stderr: string[] = [];
  let subscriptions = 0;
  await followRunEvents({
    async *events(runId) {
      subscriptions++;
      yield log(runId, 0, "first");
    },
  }, "run-a", new AbortController().signal, assert.fail, { stderr: (line) => stderr.push(line) });

  assert.equal(subscriptions, 2);
  assert.equal(stderr.filter((line) => line.includes("info: first")).length, 1);
  assert.match(stderr.at(-1)!, /Event stream ended.*read-only status polling/);
});

it("中断观察立即退出并取消订阅，即使事件迭代器仍在等待", { timeout: 2000 }, async () => {
  const controller = new AbortController();
  const subscribed = Promise.withResolvers<AbortSignal>();
  const releaseIterator = Promise.withResolvers<void>();
  const service = {
    events: {
      async *events(_runId, options) {
        subscribed.resolve(options!.signal!);
        await releaseIterator.promise;
      },
    },
    runs: {
      get: async (runId: string) => record(runId),
      cancel: () => assert.fail("Observing must not cancel the run"),
    },
  } satisfies Pick<ActionDockService, "events"> & { runs: Pick<ActionDockService["runs"], "get" | "cancel"> };
  const watching = pollRunsUntilTerminal([{ runId: "run-a", source: "remote" }], {
    service: service as unknown as ActionDockService,
    follow: true,
    intervalMs: 30_000,
    signal: controller.signal,
  });
  try {
    const subscriptionSignal = await subscribed.promise;
    controller.abort();
    const outcome = await watching;
    assert.equal(outcome.reason, "interrupted");
    assert.equal(outcome.runs[0].terminal, false);
    assert.equal(subscriptionSignal.aborted, true);
  } finally {
    releaseIterator.resolve();
  }
});

it("运行记录到达终态时，等待未关闭事件流的时间有上限", { timeout: 2000 }, async () => {
  const releaseIterator = Promise.withResolvers<void>();
  const stderr: string[] = [];
  let subscriptionSignal: AbortSignal | undefined;
  const service = {
    events: {
      async *events(runId, options) {
        subscriptionSignal = options?.signal;
        yield log(runId, 0, "last log");
        await releaseIterator.promise;
      },
    },
    runs: { get: async (runId: string) => record(runId, "success") },
  } satisfies Pick<ActionDockService, "events"> & { runs: Pick<ActionDockService["runs"], "get"> };

  try {
    const outcome = await pollRunsUntilTerminal([{ runId: "run-a", source: "remote" }], {
      service: service as unknown as ActionDockService,
      follow: true,
      intervalMs: 30_000,
      context: { stderr: (line) => stderr.push(line) },
    });
    assert.equal(outcome.ok, true);
    assert.equal(subscriptionSignal?.aborted, true);
    assert.equal(stderr[0], "[run-a] info: last log");
    assert.match(stderr[1], /Event streams did not finish for run-a/);
  } finally {
    releaseIterator.resolve();
  }
});

it("本地一次性目标拒绝跟随并保留 JSON 错误信封", async (t) => {
  const home = mkdtempSync(join(import.meta.dirname, ".watch-follow-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const stdout: string[] = [];
  const exitCode = await main(["runs", "watch", "run-local", "--follow", "--json"], undefined, {
    customHome: home,
    stdout: (line) => stdout.push(line),
  });
  assert.equal(exitCode, 2);
  const result = JSON.parse(stdout.join("\n"));
  assert.equal(result.ok, false);
  assert.equal(result.error.code, CAPABILITY_UNAVAILABLE);
  assert.match(result.error.message, /Local one-shot runs have no live event source/);
});
