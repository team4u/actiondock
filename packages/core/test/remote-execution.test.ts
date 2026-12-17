import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import { it, type TestContext } from "node:test";
import { RemoteActionDockService } from "../src/service/remote";
import { executeRemoteAction } from "../src/profile";

async function listen(t: TestContext, listener: RequestListener) {
  const server = createServer(listener);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    if (!server.listening) return;
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { server, url: `http://127.0.0.1:${address.port}` };
}

it("执行 POST 断链、超时及损坏响应返回未知结果，且不跟随重定向", async (t) => {
  const requests: string[] = [];
  const { url } = await listen(t, (req, res) => {
    const path = req.url!;
    requests.push(path);
    if (path.includes("disconnect")) {
      req.socket.destroy();
    } else if (path.includes("partial")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write('{"ok":true,');
    } else if (path.includes("headers")) {
      // 收到请求后保持连接打开。
    } else if (path.includes("proxy")) {
      res.writeHead(504).end("Gateway Timeout");
    } else if (path.includes("redirect")) {
      res.writeHead(307, { Location: "/replayed" }).end();
    } else if (path.includes("missing-output")) {
      res.end(JSON.stringify({ ok: true, runId: "not-a-terminal-result" }));
    } else if (path.includes("invalid-ticket")) {
      res.writeHead(202).end(JSON.stringify({ ok: true, status: "running" }));
    } else {
      res.end("{broken");
    }
  });

  for (const action of ["disconnect", "invalid-json", "missing-output", "invalid-ticket", "proxy", "redirect", "headers", "partial"]) {
    const requestId = `request-${action}`;
    const result = await executeRemoteAction(url, action, {}, {
      requestId,
      timeoutMs: action === "headers" || action === "partial" ? 300 : undefined,
      async: action === "invalid-ticket",
    });
    assert.equal(result.ok, false, action);
    assert.equal(result.runId, "");
    assert.equal(result.error.code, "SERVICE_RESULT_UNKNOWN");
    assert.equal((result.error.details as any).requestId, requestId);
    assert.equal(requests.filter((path) => path.endsWith(`/${action}/run`)).length, 1);
  }
  assert.equal(requests.includes("/replayed"), false);
});

it("区分派发前取消、参数错误、连接拒绝和派发后停止等待", async (t) => {
  const controller = new AbortController();
  let requests = 0;
  const { server, url } = await listen(t, () => {
    requests++;
    controller.abort();
  });
  const outcomes = [
    await executeRemoteAction(url, "write", {}, { signal: AbortSignal.abort() }),
    await executeRemoteAction(url, "write", 1n),
    await executeRemoteAction(url, "write", {}, { signal: controller.signal }),
  ];
  assert.equal(requests, 1);
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
  outcomes.push(await executeRemoteAction(url, "write"));
  assert.deepEqual(outcomes.map((result) => result.ok ? null : result.error.code), [
    "ACTION_CANCELLED", "INVALID_ARGUMENT", "SERVICE_RESULT_UNKNOWN", "NETWORK_ERROR",
  ]);
  assert.ok(outcomes.every((result) => result.runId === ""));
});

it("保留服务端确认的失败、运行标识与错误详情", async (t) => {
  const failure = { ok: false, runId: "timed-out-run", error: { code: "ACTION_TIMEOUT", message: "Timed out on server", details: { limitMs: 10 } } };
  const { url } = await listen(t, (req, res) => res.writeHead(504).end(JSON.stringify(failure)));
  assert.deepEqual(await executeRemoteAction(url, "write"), failure);
});

it("SDK 异步票据延迟订阅并复用结果 Promise，忽略损坏的终态事件", async (t) => {
  const { url } = await listen(t, (req, res) => {
    if (req.method === "POST") {
      res.writeHead(202).end(JSON.stringify({ ok: true, runId: "accepted-run", status: "running" }));
    } else if (req.url?.endsWith("/events")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end('event: finish\ndata: {"ok":true,"runId":"accepted-run"}\n\n');
    } else {
      res.end(JSON.stringify({ id: "accepted-run", status: "timed_out", error: { code: "ACTION_TIMEOUT", message: "Confirmed timeout" } }));
    }
  });
  const service = new RemoteActionDockService({ serverUrl: url });
  t.after(() => service.close());
  const events = t.mock.method(service.events, "events");
  const ticket = await service.execution.start("write", {});
  assert.equal(ticket.runId, "accepted-run");
  assert.equal(events.mock.callCount(), 0);
  const result = ticket.result;
  assert.ok(result instanceof Promise);
  assert.strictEqual(result, ticket.result);
  assert.equal(events.mock.callCount(), 1);
  assert.deepEqual(await result, {
    ok: false, runId: "accepted-run", error: { code: "ACTION_TIMEOUT", message: "Confirmed timeout" },
  });
});

it("SDK 结果等待预算覆盖回退查询的响应体", async (t) => {
  let lookupCount = 0;
  const { url } = await listen(t, (req, res) => {
    if (req.method === "POST") {
      res.writeHead(202).end(JSON.stringify({ ok: true, runId: "accepted-run", status: "running" }));
    } else if (req.url?.endsWith("/events")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" }).end();
    } else {
      lookupCount++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write('{"id":');
    }
  });
  const service = new RemoteActionDockService({ serverUrl: url, baseTimeoutMs: 300 });
  t.after(() => service.close());
  const ticket = await service.execution.start("write", {}, { requestId: "lookup-key" });
  const result = await ticket.result;
  assert.equal(lookupCount, 1);
  assert.ok(result && !result.ok);
  assert.equal(result.runId, "accepted-run");
  assert.equal(result.error.code, "SERVICE_RESULT_UNKNOWN");
  assert.deepEqual(result.error.details, { requestId: "lookup-key", resultUnknown: true });
});
