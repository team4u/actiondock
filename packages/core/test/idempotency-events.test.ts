import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { type ActionContext, defineAction } from "@actiondock/sdk";
import { createPackageRuntime } from "../src/package";
import { createActionDockHost } from "../src/host";
import { parseSseMessages } from "../src/service/sse-parser";
import { streamRemoteEvents } from "../src/service/sse-stream";
import { startActionDockServer } from "../src/server";
import { InMemoryEventSink } from "../src/runtime/events";
import { SqliteRuntimeStorage } from "../src/storage/sqlite";

describe("Task F: requestId 幂等去重与高级事件流契约验证", () => {
  describe("requestId 提交去重与冲突检测", () => {
    it("相同 requestId 与相同输入摘要时返回同一运行票据及终态结果，Action 不重复执行", async () => {
      let runCount = 0;
      const testAction = defineAction({
        run: async (input: { value: number }) => {
          runCount++;
          return { doubled: input.value * 2 };
        },
      });

      const app = await createPackageRuntime({
        projectConfig: {
          id: "pkg.idemp",
          name: "Idempotency Test",
          version: "1.0.0",
          actions: {
            double: {
              entry: "",
              description: "数值翻倍动作",
            },
          },
        },
        actions: {
          double: testAction,
        },
        inMemory: true,
      });

      const host = await createActionDockHost({
        packages: [app],
        autoLoadCurrentProject: false,
        inMemory: true,
      });
      const service = host;

      const reqId = "client-req-001";
      const input = { value: 21 };

      const res1 = await service.execution.run("pkg.idemp/double", input, { requestId: reqId });
      assert.strictEqual(res1.ok, true);
      if (res1.ok) {
        assert.deepStrictEqual(res1.data, { doubled: 42 });
      }
      assert.strictEqual(runCount, 1);

      const res2 = await service.execution.run("pkg.idemp/double", input, { requestId: reqId });
      assert.strictEqual(res2.ok, true);
      if (res2.ok) {
        assert.deepStrictEqual(res2.data, { doubled: 42 });
      }
      assert.strictEqual(res2.runId, res1.runId);
      assert.strictEqual(runCount, 1);

      const ticket = await service.execution.start("pkg.idemp/double", input, { requestId: reqId });
      assert.strictEqual(ticket.runId, res1.runId);
      const ticketRes = await ticket.result;
      assert.strictEqual(ticketRes?.ok, true);
      if (ticketRes?.ok) {
        assert.deepStrictEqual(ticketRes.data, { doubled: 42 });
      }
      assert.strictEqual(runCount, 1);

      await host.close();
    });

    it("相同 requestId 但输入摘要不同时抛出带有 IDEMPOTENCY_CONFLICT 错误码的异常", async () => {
      const testAction = defineAction({
        run: async (input: { message: string }) => ({ echo: input.message }),
      });

      const app = await createPackageRuntime({
        projectConfig: {
          id: "pkg.conflict",
          name: "Conflict Test",
          version: "1.0.0",
          actions: {
            echo: {
              entry: "",
              description: "回声动作",
            },
          },
        },
        actions: {
          echo: testAction,
        },
        inMemory: true,
      });

      const host = await createActionDockHost({
        packages: [app],
        autoLoadCurrentProject: false,
        inMemory: true,
      });
      const service = host;

      const reqId = "client-conflict-001";
      const res1 = await service.execution.run("pkg.conflict/echo", { message: "initial" }, { requestId: reqId });
      assert.strictEqual(res1.ok, true);

      let conflictError: any;
      try {
        await service.execution.run("pkg.conflict/echo", { message: "tampered" }, { requestId: reqId });
      } catch (err: any) {
        conflictError = err;
      }

      assert.notStrictEqual(conflictError, undefined);
      assert.strictEqual(conflictError.code, "IDEMPOTENCY_CONFLICT");
      assert.ok((conflictError.message).includes("Idempotency conflict"));

      await host.close();
    });

    it("未提供 requestId 的请求不进行去重，每次创建独立运行", async () => {
      let counter = 0;
      const testAction = defineAction({
        run: async () => ({ count: ++counter }),
      });

      const app = await createPackageRuntime({
        projectConfig: {
          id: "pkg.no-idemp",
          name: "No Idempotency Test",
          version: "1.0.0",
          actions: {
            inc: { entry: "" },
          },
        },
        actions: {
          inc: testAction,
        },
        inMemory: true,
      });

      const host = await createActionDockHost({
        packages: [app],
        autoLoadCurrentProject: false,
        inMemory: true,
      });
      const service = host;

      const res1 = await service.execution.run("pkg.no-idemp/inc", {});
      const res2 = await service.execution.run("pkg.no-idemp/inc", {});

      assert.notStrictEqual(res1.runId, res2.runId);
      if (res1.ok && res2.ok) {
        assert.deepStrictEqual(res1.data, { count: 1 });
        assert.deepStrictEqual(res2.data, { count: 2 });
      }

      await host.close();
    });

    it("当原运行记录被清理淘汰后，同一 requestId 可再次安全使用重新创建运行", async () => {
      const storage = new SqliteRuntimeStorage({ packageId: "pkg.cleanup" });
      const record = {
        ownerId: "local",
        actionRef: "pkg.cleanup/action",
        requestId: "reusable-req-1",
        inputDigest: "sha256-hash-val",
        runId: "run-target-1",
      };

      storage.createRun({
        id: "run-target-1",
        packageId: "pkg.cleanup",
        actionId: "action",
        status: "success",
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      });

      const check1 = storage.checkAndRecordIdempotency(record);
      assert.strictEqual(check1.outcome, "new");

      const checkDup = storage.checkAndRecordIdempotency(record);
      assert.strictEqual(checkDup.outcome, "duplicate");

      storage.clearRuns({ actionId: "action" });

      const check2 = storage.checkAndRecordIdempotency(record);
      assert.strictEqual(check2.outcome, "new");

      await storage.close();
    });
  });

  describe("基于游标的断点续传", () => {
    it("基于 after 游标正常续传后续增量事件", async () => {
      const eventSink = new InMemoryEventSink();
      const runId = "run-cursor-1";

      for (let i = 0; i < 5; i++) {
        eventSink.emit({
          runId,
          rootRunId: runId,
          sequence: i,
          timestamp: new Date().toISOString(),
          type: "log",
          level: "info",
          message: `Log line ${i}`,
        });
      }
      eventSink.emit({
        runId,
        rootRunId: runId,
        sequence: 5,
        timestamp: new Date().toISOString(),
        type: "finish",
        result: { ok: true, runId, data: null },
      });

      const resumedEvents: any[] = [];
      const sub = eventSink.subscribe(runId, { after: 2 });
      for await (const evt of sub) {
        resumedEvents.push(evt);
      }

      assert.strictEqual(resumedEvents.length, 3);
      assert.strictEqual(resumedEvents[0].sequence, 3);
      assert.strictEqual(resumedEvents[1].sequence, 4);
      assert.strictEqual(resumedEvents[2].sequence, 5);

      eventSink.close();
    });

    it("拒绝缺失后续事件的序号游标，接受紧邻保留历史的序号", async () => {
      const eventSink = new InMemoryEventSink({ maxEventsPerRun: 5 });
      const runId = "run-pruned-1";

      for (let i = 0; i < 10; i++) {
        eventSink.emit({
          runId,
          rootRunId: runId,
          sequence: i,
          timestamp: new Date().toISOString(),
          type: "progress",
          current: i,
          total: 10,
        });
      }
      eventSink.emit({
        runId,
        rootRunId: runId,
        sequence: 10,
        timestamp: new Date().toISOString(),
        type: "finish",
        result: { ok: true, runId, data: null },
      });

      await assert.rejects(Array.fromAsync(eventSink.subscribe(runId, { after: 1 })), {
        code: "EVENT_CURSOR_EXPIRED",
        details: { runId, after: 1, earliestEventId: "7", earliestSequence: 6 },
      });
      await assert.rejects(Array.fromAsync(eventSink.subscribe(runId, { after: "6" })), {
        code: "EVENT_CURSOR_EXPIRED",
      });
      const events = await Array.fromAsync(eventSink.subscribe(runId, { after: 5 }));
      assert.deepStrictEqual(events.map((event) => event.sequence), [6, 7, 8, 9, 10]);

      eventSink.close();
    });
  });

  describe("HTTP SSE 协议接入（Last-Event-ID、HTTP 409）", () => {
    const AUTH_TOKEN = "test-stream-secret";
    let serverInstance: any;
    let serverUrl: string;
    let host: any;
    let service: any;

    before(async () => {
      const stepAction = defineAction({
        run: async (_input: unknown, ctx: ActionContext) => {
          for (let i = 0; i < 4; i++) {
            ctx.log.info(`Step ${i}`);
            await new Promise((r) => setTimeout(r, 20));
          }
          return { done: true };
        },
      });

      const app = await createPackageRuntime({
        projectConfig: {
          id: "pkg.stream",
          name: "Stream Package",
          version: "1.0.0",
          actions: {
            step: {
              entry: "",
              description: "步骤进度动作",
            },
          },
        },
        actions: {
          step: stepAction,
        },
        inMemory: true,
      });

      host = await createActionDockHost({
        packages: [app],
        autoLoadCurrentProject: false,
        inMemory: true,
      });
      service = host;

      serverInstance = await startActionDockServer({
        port: 0,
        hostname: "127.0.0.1",
        token: AUTH_TOKEN,
        service,
        enableManagement: false,
        packageAllowlist: ["*"],
      });
      serverUrl = `http://127.0.0.1:${serverInstance.port}`;
    });

    after(async () => {
      if (serverInstance) {
        await serverInstance.stop();
      }
      if (host) {
        await host.close();
      }
    });

    it("HTTP POST 携带 Idempotency-Key 请求头重复提交返回相同运行并阻止重复执行", async () => {
      const reqId = "http-idemp-001";
      const headers = {
        Authorization: `Bearer ${AUTH_TOKEN}`,
        "Content-Type": "application/json",
        "Idempotency-Key": reqId,
      };

      const res1 = await fetch(`${serverUrl}/api/v2/packages/pkg.stream/actions/step/run`, {
        method: "POST",
        headers,
        body: JSON.stringify({ input: {} }),
      });
      assert.strictEqual(res1.status, 200);
      const data1 = (await res1.json()) as any;
      assert.strictEqual(data1.ok, true);

      const res2 = await fetch(`${serverUrl}/api/v2/packages/pkg.stream/actions/step/run`, {
        method: "POST",
        headers,
        body: JSON.stringify({ input: {} }),
      });
      assert.strictEqual(res2.status, 200);
      const data2 = (await res2.json()) as any;
      assert.strictEqual(data2.ok, true);
      assert.strictEqual(data2.runId, data1.runId);
    });

    it("HTTP POST 携带相同 Idempotency-Key 但不同参数时返回 HTTP 409 状态码", async () => {
      const reqId = "http-conflict-001";
      const headers = {
        Authorization: `Bearer ${AUTH_TOKEN}`,
        "Content-Type": "application/json",
        "Idempotency-Key": reqId,
      };

      const res1 = await fetch(`${serverUrl}/api/v2/packages/pkg.stream/actions/step/run`, {
        method: "POST",
        headers,
        body: JSON.stringify({ input: { param: "A" } }),
      });
      assert.strictEqual(res1.status, 200);

      const res2 = await fetch(`${serverUrl}/api/v2/packages/pkg.stream/actions/step/run`, {
        method: "POST",
        headers,
        body: JSON.stringify({ input: { param: "B" } }),
      });
      assert.strictEqual(res2.status, 409);
      const errBody = (await res2.json()) as any;
      assert.strictEqual(errBody.ok, false);
      assert.strictEqual(errBody.error?.code, "IDEMPOTENCY_CONFLICT");
    });

    it("通过数字事件标识续传全局游标，并保留 SDK 数字序号语义", async () => {
      const ticket = await service.execution.start("pkg.stream/step", {});
      const other = await service.execution.start("pkg.stream/step", {});
      await Promise.all([ticket.result, other.result]);
      const endpoint = `${serverUrl}/api/v2/runs/${ticket.runId}/events`;
      const headers = { Authorization: `Bearer ${AUTH_TOKEN}` };
      const all = await fetch(endpoint, { headers, signal: AbortSignal.timeout(3000) });
      assert.strictEqual(all.status, 200);
      const frames = await Array.fromAsync(parseSseMessages(all.body!));
      const cursor = frames[2].id!;
      assert.match(cursor, /^\d+$/);
      assert.ok(Number(cursor) > 2);

      const resumed = await fetch(`${endpoint}?after=0`, {
        headers: { ...headers, "Last-Event-ID": cursor }, signal: AbortSignal.timeout(3000),
      });
      assert.strictEqual(resumed.status, 200);
      assert.deepStrictEqual(await Array.fromAsync(parseSseMessages(resumed.body!)), frames.slice(3));

      const options = { signal: AbortSignal.timeout(3000) };
      const bySequence = await Array.fromAsync(streamRemoteEvents(serverUrl, ticket.runId, AUTH_TOKEN, { ...options, after: 2 }));
      const byId = await Array.fromAsync(streamRemoteEvents(serverUrl, ticket.runId, AUTH_TOKEN, { ...options, after: cursor }));
      assert.deepStrictEqual(byId, bySequence);
      assert.deepStrictEqual(byId.map((event) => event.eventId), frames.slice(3).map((msg) => msg.id));
      assert.strictEqual(byId.at(-1)?.sequence, JSON.parse(frames.at(-1)!.data).sequence);

      const afterFinish = await fetch(endpoint, {
        headers: { ...headers, "Last-Event-ID": frames.at(-1)!.id! }, signal: AbortSignal.timeout(3000),
      });
      assert.strictEqual(afterFinish.status, 200);
      assert.deepStrictEqual(await Array.fromAsync(parseSseMessages(afterFinish.body!)), []);
    });

    it("用 HTTP 410 拒绝已失效的游标", async () => {
      const ticket = await service.execution.start("pkg.stream/step", {});
      await ticket.result;

      const eventsRes = await fetch(`${serverUrl}/api/v2/runs/${ticket.runId}/events`, {
        headers: { Authorization: `Bearer ${AUTH_TOKEN}`, "Last-Event-ID": "0" },
        signal: AbortSignal.timeout(3000),
      });
      assert.strictEqual(eventsRes.status, 410);
      assert.strictEqual((await eventsRes.json() as any).error.code, "EVENT_CURSOR_EXPIRED");
      await assert.rejects(Array.fromAsync(streamRemoteEvents(serverUrl, ticket.runId, AUTH_TOKEN, {
        after: "0", signal: AbortSignal.timeout(3000),
      })), { code: "EVENT_CURSOR_EXPIRED", status: 410 });
    });
  });
});
