import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, type TestContext } from "node:test";
import { addProfile, checkRemoteHealth } from "@actiondock/core/profile";
import { createCliWorkspace } from "./helpers/temp-workspace";

const token = "profile-test-credential";
const healthy = { ok: true, status: "healthy", version: "2.22.0", uptime: 1 };
const rest = { rest: true, mcp: true };
const mcpOnly = { rest: false, mcp: true };

async function setup(
  t: TestContext,
  replies: Record<string, { status?: number; body: unknown }>
) {
  const workspace = createCliWorkspace({ prefix: "profile-test-", parentDir: import.meta.dirname, withHome: true });
  t.after(() => workspace.cleanup());
  const requests: Array<{ method?: string; path: string; authenticated: boolean }> = [];
  const server = createServer((req, res) => {
    const path = req.url ?? "";
    const authenticated = req.headers.authorization === `Bearer ${token}`;
    requests.push({ method: req.method, path, authenticated });
    const reply = authenticated ? replies[path] : { status: 401, body: { message: token } };
    res.writeHead(reply?.status ?? (reply ? 200 : 404), { "Content-Type": "application/json" });
    res.end(JSON.stringify(reply?.body ?? { error: "Unexpected route" }));
  });
  server.listen(0, "127.0.0.1");
  t.after(() => server[Symbol.asyncDispose]());
  await once(server, "listening");
  const serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/views/reader`;
  addProfile("reader", { serverUrl, tokenEnv: "ACTIONDOCK_TEST_READER_TOKEN" }, workspace.home);
  const run = (format = "--json", credential = token) => workspace.runInproc(
    ["profile", "test", "reader", ...(format ? [format] : [])],
    { env: { ACTIONDOCK_TEST_READER_TOKEN: credential } }
  );
  return { requests, run, serverUrl };
}

const healthPath = "/views/reader/health";
const listPath = "/views/reader/api/v2/actions";
const get = (path: string) => ({ method: "GET", path, authenticated: true });

describe("ad profile test", () => {
  it("统计当前视图的受限 REST 清单，输出只包含能力和数量", async (t) => {
    const { requests, run } = await setup(t, {
      [healthPath]: { body: { ...healthy, capabilities: rest, projectRoot: "/internal" } },
      [listPath]: { body: [{ id: "private-action-identifier", packageId: "pkg.reader" }] },
    });
    const result = await run();
    assert.equal(result.exitCode, 0);
    const output = result.stdout.toString();
    const health = JSON.parse(output);
    assert.equal(health.ok, true);
    assert.equal(health.alive, true);
    assert.deepEqual(health.capabilities, rest);
    assert.equal(health.actionCount, 1);
    assert.doesNotMatch(output, /private-action-identifier|\/internal|profile-test-credential/);
    assert.deepEqual(requests, [get(healthPath), get(listPath)]);
  });

  it("纯 MCP 仅探测健康端点，明确动作数量未知", async (t) => {
    const { requests, run } = await setup(t, { [healthPath]: { body: { ...healthy, capabilities: mcpOnly } } });
    const json = await run();
    assert.equal(json.exitCode, 0);
    assert.equal(JSON.parse(json.stdout.toString()).actionCount, null);
    const text = await run("");
    assert.equal(text.exitCode, 0);
    assert.match(text.stdout.toString(), /MCP only, accessible action count unavailable/);
    assert.deepEqual(requests, [get(healthPath), get(healthPath)]);
  });

  it("兼容旧 REST 健康端点并区分已确认的空清单", async (t) => {
    const legacy = "/views/reader/api/v2/health";
    const { requests, run } = await setup(t, {
      [legacy]: { body: healthy },
      [listPath]: { body: [] },
    });
    const result = await run();
    assert.equal(result.exitCode, 0);
    assert.equal(JSON.parse(result.stdout.toString()).actionCount, 0);
    assert.deepEqual(requests, [get(healthPath), get(legacy), get(listPath)]);
  });

  it("服务存活但视图未开放 REST 或 MCP 时返回失败", async (t) => {
    const { requests, run } = await setup(t, {
      [healthPath]: { body: { ...healthy, capabilities: { rest: false, mcp: false } } },
    });
    const result = await run();
    assert.equal(result.exitCode, 1);
    const health = JSON.parse(result.stdout.toString());
    assert.equal(health.ok, false);
    assert.equal(health.alive, true);
    assert.equal(health.actionCount, undefined);
    assert.deepEqual(requests, [get(healthPath)]);
  });

  it("清单失败时保留已确认的存活状态，不输出远端错误正文", async (t) => {
    const { requests, run } = await setup(t, {
      [healthPath]: { body: { ...healthy, capabilities: rest } },
      [listPath]: { status: 503, body: { error: token } },
    });
    const result = await run();
    assert.equal(result.exitCode, 1);
    const output = result.stdout.toString();
    const health = JSON.parse(output);
    assert.equal(health.ok, false);
    assert.equal(health.alive, true);
    assert.equal(health.actionCount, undefined);
    assert.match(health.error, /Action discovery failed \(HTTP 503\)/);
    assert.doesNotMatch(output + result.stderr.toString(), /profile-test-credential/);
    assert.deepEqual(requests, [get(healthPath), get(listPath)]);
  });

  it("发现端点返回成功状态但清单结构无效时拒绝报告数量", async (t) => {
    const { requests, run } = await setup(t, {
      [healthPath]: { body: healthy },
      [listPath]: { body: [null] },
    });
    const result = await run();
    assert.equal(result.exitCode, 1);
    const health = JSON.parse(result.stdout.toString());
    assert.equal(health.alive, true);
    assert.equal(health.actionCount, undefined);
    assert.match(health.error, /invalid action list/);
    assert.deepEqual(requests, [get(healthPath), get(listPath)]);
  });

  it("健康端点声明了失败或鉴权失败时停止探测", async (t) => {
    const { requests, run } = await setup(t, {
      [healthPath]: { body: { ok: false, error: token, capabilities: mcpOnly } },
    });
    const rejected = await run("--json", "invalid-credential");
    assert.equal(rejected.exitCode, 1);
    assert.match(JSON.parse(rejected.stdout.toString()).error, /HTTP 401/);
    const unhealthy = await run();
    assert.equal(unhealthy.exitCode, 1);
    assert.equal(JSON.parse(unhealthy.stdout.toString()).ok, false);
    assert.doesNotMatch(rejected.stdout.toString() + unhealthy.stdout.toString(), /profile-test-credential/);
    assert.deepEqual(requests, [{ ...get(healthPath), authenticated: false }, get(healthPath)]);
  });

  it("健康检查单独调用时保持只读健康探测", async (t) => {
    const { requests, serverUrl } = await setup(t, { [healthPath]: { body: healthy } });
    const health = await checkRemoteHealth(serverUrl, token);
    assert.equal(health.ok, true);
    assert.equal(health.actionCount, undefined);
    assert.deepEqual(requests, [get(healthPath)]);
  });
});
