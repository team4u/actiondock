import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import { it, type TestContext } from "node:test";
import { addProfile } from "@actiondock/core/profile";
import { createServerRegistryRecord, writeServerRecord } from "@actiondock/core/server";
import { createCliWorkspace } from "./helpers/temp-workspace";

async function fixture(t: TestContext, listener: RequestListener) {
  const workspace = createCliWorkspace({ prefix: "ad-run-remote-", withHome: true });
  t.after(() => workspace.cleanup());
  const server = createServer(listener);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { workspace, url: `http://127.0.0.1:${address.port}` };
}

it("远端同步执行生成一次 requestId，断链后提示到同一视图反查", async (t) => {
  const posts: { path?: string; requestId?: string | string[]; idempotencyKey?: string | string[]; body: any }[] = [];
  const { workspace, url } = await fixture(t, async (req) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    posts.push({
      path: req.url,
      requestId: req.headers["x-request-id"],
      idempotencyKey: req.headers["idempotency-key"],
      body: JSON.parse(Buffer.concat(chunks).toString()),
    });
    req.socket.destroy();
  });
  addProfile("production", { serverUrl: `${url}/views/tools` }, workspace.home);
  const proc = await workspace.runInproc(["run", "tool/write", "--profile", "production", "--token", "private-token", "--json"]);
  assert.equal(proc.exitCode, 1);
  const result = JSON.parse(proc.stdout.toString());
  assert.equal(result.ok, false);
  assert.equal(result.runId, "");
  assert.equal(result.error.code, "SERVICE_RESULT_UNKNOWN");
  const { requestId } = result.error.details;
  assert.match(requestId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(posts, [{
    path: "/views/tools/api/v2/actions/tool%2Fwrite/run",
    requestId,
    idempotencyKey: requestId,
    body: { input: {}, config: {}, execution: { requestId } },
  }]);
  assert.ok(result.hint.includes(`ad runs watch --profile production --request-id ${requestId}`));
  assert.match(result.hint, /Do not retry/);
  assert.doesNotMatch(proc.stdout.toString(), /private-token/);
});

it("显式 requestId 优先，异步提交失败按两种输出模式保留真实错误与提示", async (t) => {
  const requests: (string | string[] | undefined)[] = [];
  const { workspace, url } = await fixture(t, (req, res) => {
    requests.push(req.headers["idempotency-key"]);
    res.writeHead(403).end(JSON.stringify({
      ok: false,
      error: { code: "ACTION_FORBIDDEN", message: "Remote policy denied this action", details: { policy: "restricted" } },
      hint: "Use the approved service view.",
    }));
  });
  const args = ["run", "tool/write", "--server", url, "--async", "--request-id", "explicit-key"];
  const machine = await workspace.runInproc([...args, "--json"]);
  assert.equal(machine.exitCode, 1);
  const result = JSON.parse(machine.stdout.toString());
  assert.equal(result.ok, false);
  assert.equal(result.status, "failed");
  assert.equal(result.runId, "");
  assert.equal(result.error.code, "ACTION_FORBIDDEN");
  assert.equal(result.error.message, "Remote policy denied this action");
  assert.deepEqual(result.error.details, { policy: "restricted", requestId: "explicit-key" });
  assert.equal(result.hint, "Use the approved service view.");
  const human = await workspace.runInproc(args);
  assert.equal(human.exitCode, 1);
  assert.equal(human.stdout.toString(), "");
  assert.match(human.stderr.toString(), /Error \[ACTION_FORBIDDEN\]: Remote policy denied this action/);
  assert.match(human.stderr.toString(), /explicit-key/);
  assert.match(human.stderr.toString(), /Use the approved service view/);
  assert.deepEqual(requests, ["explicit-key", "explicit-key"]);
});

it("异步受理结果丢失时报告未知状态和用于反查的标识", async (t) => {
  const { workspace, url } = await fixture(t, (_req, res) => {
    res.writeHead(202).end("{");
  });
  const proc = await workspace.runInproc(["run", "tool/write", "--server", url, "--async", "--json"]);
  assert.equal(proc.exitCode, 1);
  const result = JSON.parse(proc.stdout.toString());
  assert.equal(result.status, "unknown");
  assert.equal(result.runId, "");
  assert.equal(result.error.code, "SERVICE_RESULT_UNKNOWN");
  assert.match(result.error.details.requestId, /^[a-f0-9-]{36}$/);
});

it("异步提交成功只返回受理凭据", async (t) => {
  const requests: string[] = [];
  const { workspace, url } = await fixture(t, (req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (req.method === "POST") {
      res.writeHead(202).end(JSON.stringify({ ok: true, runId: "accepted-run", status: "running" }));
    }
  });
  const proc = await workspace.runInproc(["run", "tool/write", "--server", url, "--async", "--json"]);
  assert.equal(proc.exitCode, 0);
  assert.deepEqual(JSON.parse(proc.stdout.toString()), { ok: true, runId: "accepted-run", status: "running" });
  assert.deepEqual(requests, ["POST /api/v2/actions/tool%2Fwrite/run"]);
});

it("本机复用共享 HTTP 服务时为未知结果提供共享目标与反查标识", async (t) => {
  const instanceId = "shared-fixture";
  const requests: (string | string[] | undefined)[] = [];
  const { workspace, url } = await fixture(t, (req, res) => {
    if (req.url === "/health") {
      res.end(JSON.stringify({ ok: true, instanceId }));
    } else {
      requests.push(req.headers["idempotency-key"]);
      res.end(JSON.stringify({ ok: true, data: { unconfirmed: true } }));
    }
  });
  await writeServerRecord(createServerRegistryRecord({
    name: "local-shared", url, instanceId, pid: process.pid, token: "shared-token", reusable: true,
  }), { customHome: workspace.home });
  const proc = await workspace.runInproc(["run", "mcp.sample/write", "--profile", "local", "--json"]);
  assert.equal(proc.exitCode, 1);
  const result = JSON.parse(proc.stdout.toString());
  assert.equal(result.error.code, "SERVICE_RESULT_UNKNOWN");
  assert.equal(result.runId, "");
  const { requestId } = result.error.details;
  assert.match(requestId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(requests, [requestId]);
  assert.ok(result.hint.includes(`ad runs watch --server ${url}/ --request-id ${requestId}`));
  assert.doesNotMatch(proc.stdout.toString(), /shared-token/);
});
