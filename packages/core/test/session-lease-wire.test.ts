import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type RequestListener, type Server } from "node:http";
import { after, describe, it } from "node:test";
import { defineAction, type RunOrigin } from "@actiondock/sdk";
import { createMemoryHost, startTestHttpServer } from "./helpers/runtime-fixtures";
import { createExecutionPort } from "../src/host/ports";
import type { ActionDockHost } from "../src/host/types";
import { MemoryProcessDriver } from "../src/process/driver";
import { ProcessManager } from "../src/process/process-manager";
import { SessionLeaseRegistry } from "../src/process/session-leases";
import { randomUUID } from "node:crypto";
import { executeRemoteAction } from "../src/client/actions";
import { createRemoteExecution, type RemoteServiceCore } from "../src/service/remote-ports";
import type { ActionDockService } from "../src/service/types";
import type { SharedExecutionAcceptance, SharedExecutionGate, SharedExecutionRequest } from "../src/server";
import {
  parseSessionId,
  readSessionLeaseCapability,
  SESSION_ID_MAX_LENGTH,
  SESSION_LEASE_CAPABILITY,
  SESSION_LEASE_CAPABILITY_KEY,
} from "../src/service/session-lease";
import type { ActionDockServerInstance } from "../src/server";

/**
 * 会话参数传输契约：
 * - 客户端在派发会话业务请求前核对目标发布独立的会话租约能力，旧服务不会收到带副作用的会话动作；
 * - sessionId 严格有界校验，同步与异步都在 JSON 顶层传输，错误细节不回显会话标识；
 * - 服务端只在宿主明确接线后受理并透传，宿主执行入口在首个 await 前快照。
 */

interface SeenRequest {
  method: string;
  path: string;
  body: any;
}

function json(res: import("node:http").ServerResponse, status: number, payload: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

async function readBody(req: import("node:http").IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString("utf-8");
  return raw ? JSON.parse(raw) : undefined;
}

function healthy(withLeases: boolean) {
  return {
    ok: true,
    status: "healthy",
    version: "test",
    capabilities: { rest: true, mcp: false, ...(withLeases ? { sessionLeases: 1 } : {}) },
  };
}

async function listen(listener: RequestListener): Promise<{ server: Server; url: string }> {
  const server = createServer(listener);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { server, url: `http://127.0.0.1:${address.port}` };
}

async function stop(server: Server) {
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
}

/** 嵌入非法会话标识的独有标记：任何错误消息与细节都不得出现它 */
const LEAK = "LEAK-MARKER-7f3a";

/**
 * 选项形态：与远端端口一致，总是携带 configOverrides 等选项键。
 * 只含 sessionId 的对象会被旧的位置形态当作业务配置，不作为会话引用发送。
 */
const session = (sessionId: unknown, extra: Record<string, unknown> = {}) => ({ configOverrides: undefined, sessionId, ...extra });

const RUN_RESULT = { ok: true, runId: "run-1", data: { ok: true } };
const START_RESULT = { ok: true, runId: "run-2", status: "running" };

describe("会话引用传输：客户端前置核对能力", () => {
  const servers: Server[] = [];
  after(async () => {
    for (const server of servers) await stop(server);
  });

  async function fakeService(options: { leases: boolean; healthStatus?: number; versionedHealthOnly?: boolean }) {
    const seen: SeenRequest[] = [];
    const { server, url } = await listen(async (req, res) => {
      const path = req.url ?? "";
      if (req.method === "GET" && (path === "/health" || path === "/api/v2/health")) {
        seen.push({ method: req.method, path, body: undefined });
        if (options.healthStatus !== undefined) return json(res, options.healthStatus, { ok: false });
        if (options.versionedHealthOnly && path === "/health") return json(res, 404, { ok: false });
        return json(res, 200, healthy(options.leases));
      }
      const body = await readBody(req);
      seen.push({ method: req.method!, path, body });
      return body?.execution?.mode === "async" ? json(res, 202, START_RESULT) : json(res, 200, RUN_RESULT);
    });
    servers.push(server);
    return { url, seen };
  }

  it("新服务：同步与异步会话请求先核对健康能力，sessionId 位于 JSON 顶层", async () => {
    const { url, seen } = await fakeService({ leases: true });
    const action = encodeURIComponent("pkg.browser/click");

    const sync = await executeRemoteAction(url, "pkg.browser/click", { selector: "#a" }, session("lease-abc123"));
    assert.equal(sync.ok, true);
    assert.deepEqual(seen.map((s) => `${s.method} ${s.path}`), [`GET /health`, `POST /api/v2/actions/${action}/run`]);
    assert.deepEqual(seen[1].body, { input: { selector: "#a" }, sessionId: "lease-abc123" });

    seen.length = 0;
    const async = await executeRemoteAction(url, "pkg.browser/click", {}, session("lease-abc123", { async: true }));
    assert.equal(async.ok, true);
    assert.equal(seen[0].path, "/health");
    assert.equal((seen[1].body as any).execution.mode, "async");
    assert.equal((seen[1].body as any).sessionId, "lease-abc123");
  });

  it("旧服务：能力缺失时在派发前以 PROTOCOL_UNSUPPORTED 拒绝，业务请求不会发出", async () => {
    const { url, seen } = await fakeService({ leases: false });
    const result = await executeRemoteAction(url, "pkg.browser/close", {}, session("lease-abc123"));
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, "PROTOCOL_UNSUPPORTED");
    assert.deepEqual((result.error.details as any).phase, "control");
    assert.deepEqual((result.error.details as any).reason, "session_leases_unsupported");
    assert.ok(!JSON.stringify(result).includes("lease-abc123"));
    assert.deepEqual(seen.map((s) => `${s.method} ${s.path}`), ["GET /health"]);
  });

  it("未知能力等级按不支持处理", async () => {
    const { server, url } = await listen((_req, res) => json(res, 200, {
      ok: true, status: "healthy", capabilities: { rest: true, mcp: false, sessionLeases: 2 },
    }));
    servers.push(server);
    const result = await executeRemoteAction(url, "pkg.browser/close", {}, session("lease-abc123"));
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, "PROTOCOL_UNSUPPORTED");
  });

  it("普通请求不核对健康，也不携带 sessionId", async () => {
    const { url, seen } = await fakeService({ leases: true });
    const result = await executeRemoteAction(url, "pkg.csv/convert", { a: 1 });
    assert.equal(result.ok, true);
    assert.deepEqual(seen.map((s) => `${s.method} ${s.path}`), ["POST /api/v2/actions/pkg.csv%2Fconvert/run"]);
    assert.ok(!("sessionId" in seen[0].body));
  });

  it("非法 sessionId 以 INVALID_ARGUMENT 拒绝且不发出任何请求，细节不回显原值", async () => {
    const { url, seen } = await fakeService({ leases: true });
    const cases: unknown[] = [
      123,
      "",
      `${LEAK} has space`,
      `x`.repeat(SESSION_ID_MAX_LENGTH + 1 - LEAK.length) + LEAK,
      `-${LEAK}`,
      `tab\t${LEAK}`,
    ];
    for (const value of cases) {
      const result = await executeRemoteAction(url, "pkg.browser/click", {}, session(value));
      assert.equal(result.ok, false, String(value));
      if (result.ok) continue;
      assert.equal(result.error.code, "INVALID_ARGUMENT");
      assert.deepEqual((result.error.details as any).field, "sessionId");
      assert.ok(!JSON.stringify(result).includes(LEAK), "details must not echo the sessionId");
    }
    assert.equal(seen.length, 0);
  });

  it("健康检查失败按控制阶段错误拒绝，不派发业务请求", async () => {
    const { url, seen } = await fakeService({ leases: true, healthStatus: 500 });
    const result = await executeRemoteAction(url, "pkg.browser/close", {}, session("lease-abc123"));
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, "NETWORK_ERROR");
    assert.deepEqual((result.error.details as any).phase, "control");
    assert.deepEqual((result.error.details as any).reason, "capability_check_failed");
    assert.deepEqual(seen.map((s) => `${s.method} ${s.path}`), ["GET /health"]);
  });

  it("仅暴露版本化健康端点的旧代理回退到 /api/v2/health", async () => {
    const { url, seen } = await fakeService({ leases: true, versionedHealthOnly: true });
    const result = await executeRemoteAction(url, "pkg.browser/click", {}, session("lease-abc123"));
    assert.equal(result.ok, true);
    assert.deepEqual(seen.map((s) => `${s.method} ${s.path}`), [
      "GET /health",
      "GET /api/v2/health",
      "POST /api/v2/actions/pkg.browser%2Fclick/run",
    ]);
  });

  it("健康预检不跟随重定向：指向声称支持能力的外部目标也不放行", async () => {
    const externalSeen: string[] = [];
    const external = await listen((req, res) => {
      externalSeen.push(req.url ?? "");
      json(res, 200, healthy(true));
    });
    servers.push(external.server);
    const { url, seen } = await fakeService({ leases: true });
    // 把假服务的健康端点改为重定向到外部目标
    const redirecting = await listen((req, res) => {
      seen.push({ method: req.method!, path: req.url!, body: undefined });
      if (req.url === "/health" || req.url === "/api/v2/health") {
        res.writeHead(307, { Location: `${external.url}${req.url}` }).end();
        return;
      }
      json(res, 200, RUN_RESULT);
    });
    servers.push(redirecting.server);

    const result = await executeRemoteAction(redirecting.url, "pkg.browser/click", {}, session("lease-abc123"));
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, "NETWORK_ERROR");
    assert.equal((result.error.details as any).reason, "capability_check_failed");
    // 307 不是端点缺失，不回退到版本化端点，也不跟随到外部目标
    assert.deepEqual(seen.map((s) => `${s.method} ${s.path}`), ["GET /health"]);
    assert.deepEqual(externalSeen, []);
    assert.ok(url.length > 0);
  });

  it("健康预检返回 401 时按未授权拒绝，不派发业务请求", async () => {
    const seen: SeenRequest[] = [];
    const { server, url } = await listen((req, res) => {
      seen.push({ method: req.method!, path: req.url!, body: undefined });
      json(res, 401, { ok: false });
    });
    servers.push(server);
    const result = await executeRemoteAction(url, "pkg.browser/click", {}, { sessionId: "lease-abc123", token: "t" });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, "UNAUTHORIZED");
    assert.equal((result.error.details as any).reason, "capability_check_failed");
    assert.deepEqual(seen.map((s) => `${s.method} ${s.path}`), ["GET /health"]);
  });

  it("旧的位置形态配置对象里的同名键仍是业务配置，只有选项形态才把 sessionId 当控制参数", async () => {
    const { url, seen } = await fakeService({ leases: true });
    const legacy = await executeRemoteAction(url, "pkg.browser/click", {}, { sessionId: "config-value" });
    assert.equal(legacy.ok, true);
    assert.deepEqual(seen.map((s) => `${s.method} ${s.path}`), ["POST /api/v2/actions/pkg.browser%2Fclick/run"]);
    assert.deepEqual(seen[0].body, { input: {}, config: { sessionId: "config-value" } });

    seen.length = 0;
    const options = await executeRemoteAction(url, "pkg.browser/click", {}, {
      configOverrides: { sessionId: "config-value" },
      sessionId: "lease-abc123",
    });
    assert.equal(options.ok, true);
    assert.equal(seen[0].path, "/health");
    assert.deepEqual(seen[1].body, { input: {}, config: { sessionId: "config-value" }, sessionId: "lease-abc123" });
  });

  it("远端执行端口原样透传 RunOptions.sessionId", async () => {
    const { url, seen } = await fakeService({ leases: true });
    const core: RemoteServiceCore = {
      serverUrl: url,
      transportOptions: () => ({}),
      assertNotClosed() {},
      waitForRunCompletion: async () => { throw new Error("not used"); },
    };
    const result = await createRemoteExecution(core).run("pkg.browser/click", {}, { sessionId: "lease-abc123" });
    assert.equal(result.ok, true);
    const post = seen.find((s) => s.method === "POST")!;
    assert.equal(post.body.sessionId, "lease-abc123");
  });
});

describe("会话引用受理：服务端只在明确接线后透传", () => {
  let executions: number;
  let host: ActionDockHost;
  let service: ActionDockService;
  let sessionIds: Array<string | undefined>;
  let server: ActionDockServerInstance | undefined;

  /**
   * 真实租约表夹具：宿主在业务前按真实角色与归属早拒绝，传输用例据此为 use 角色动作登记真实会话。
   */
  const cleanups: Array<() => Promise<void>> = [];
  function createLeaseFixture() {
    const processManager = new ProcessManager({ driver: new MemoryProcessDriver() });
    const registry = new SessionLeaseRegistry({ processManager });
    cleanups.push(async () => {
      await registry.close();
      await processManager.shutdown();
    });
    return {
      registry,
      async grant(target: ActionDockHost, packageId: string, principalId = "principal-a") {
        const identity = target.getRuntime(packageId)!.identity;
        const owner = { tenantId: "default", principalId, packageInstanceId: identity.instanceId, generationId: identity.generation };
        const runId = `run-open-${randomUUID()}`;
        const started = await processManager.forOwner(owner, runId).start({
          requestId: `start-${runId}`,
          spec: { executable: "fake", args: [], io: { mode: "pipe" } },
        });
        const lease = await registry.forCall({ owner, viewName: "default", runId, operation: "open" }).acquireLease({
          processId: started.process.id,
          ttl: "15m",
        });
        return lease.leaseId;
      },
    };
  }

  async function boot(options: { sessionLeases?: boolean; sharedExecution?: SharedExecutionGate } = {}) {
    executions = 0;
    sessionIds = [];
    const leaseFixture = createLeaseFixture();
    host = await createMemoryHost(
      [
        {
          id: "pkg.browser",
          manifestActions: { click: { entry: "", session: "use" }, ping: { entry: "" } },
          actions: {
            click: defineAction({ run: () => { executions += 1; return { ok: true }; } }),
            ping: defineAction({ run: () => { executions += 1; return { ok: true }; } }),
          },
        },
      ],
      { persistentHost: true, sessionLeases: leaseFixture.registry, resolvePrincipal: () => "principal-a" }
    );
    const leaseId = await leaseFixture.grant(host, "pkg.browser");
    // 在宿主入口记录执行选项中的会话引用，验证端口层的校验与快照
    const originalStart = host.startAction.bind(host);
    (host as any).startAction = async (ref: any, input: any, opts: any) => {
      sessionIds.push(opts?.sessionId);
      return originalStart(ref, input, opts);
    };
    service = host as unknown as ActionDockService;
    server = await startTestHttpServer(host, { packageAllowlist: ["*"], ...options });
    return { url: server.url, leaseId };
  }

  async function post(url: string, path: string, body: unknown) {
    const res = await fetch(`${url}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, text: await res.text() };
  }

  async function shutdown() {
    if (server) {
      await server.stop();
      server = undefined;
    }
    while (cleanups.length > 0) await cleanups.pop()!().catch(() => {});
  }

  it("接线后 health 发布 sessionLeases:1，同步 run 与异步 start 都把顶层 sessionId 透传到宿主", async () => {
    const { url, leaseId } = await boot({ sessionLeases: true });
    try {
      const health = await (await fetch(`${url}/api/v2/health`)).json();
      assert.equal(health.capabilities[SESSION_LEASE_CAPABILITY_KEY], SESSION_LEASE_CAPABILITY);
      assert.equal(readSessionLeaseCapability(health), 1);

      const sync = await post(url, "/api/v2/actions/pkg.browser/click/run", { input: {}, sessionId: leaseId });
      assert.equal(sync.status, 200);
      assert.equal(executions, 1);

      const start = await post(url, "/api/v2/actions/pkg.browser/click/start", { input: {}, sessionId: leaseId });
      assert.equal(start.status, 202);
      assert.deepEqual(sessionIds, [leaseId, leaseId]);
    } finally {
      await shutdown();
    }
  });

  it("共享 gate 收到的请求只在实际携带时附带 sessionId，未携带时无该键", async () => {
    const gateCalls: SharedExecutionRequest[] = [];
    const gate: SharedExecutionGate = {
      async accept<T>(request: SharedExecutionRequest, dispatch: (acceptance: SharedExecutionAcceptance) => Promise<T>) {
        gateCalls.push(request);
        return dispatch({ generationId: "gen-test", version: request.target.version, manifestDigest: request.target.manifestDigest });
      },
    };
    const { url: sharedUrl, leaseId } = await boot({ sessionLeases: true, sharedExecution: gate });
    const target = {
      instanceId: "inst-server",
      packageId: "pkg.browser",
      version: "1.0.0",
      manifestDigest: `sha256-${"a".repeat(64)}`,
      sourceDigest: `sha256-${"b".repeat(64)}`,
    };
    try {
      const withSession = await post(sharedUrl, "/api/v2/actions/pkg.browser/click/run", { input: {}, sharedTarget: target, sessionId: leaseId });
      assert.equal(withSession.status, 200);
      // 不携带会话引用的普通动作经同一 gate 受理，请求对象上没有 sessionId 键
      const plain = await post(sharedUrl, "/api/v2/actions/pkg.browser/ping/run", { input: {}, sharedTarget: target });
      assert.equal(plain.status, 200);
      assert.equal(gateCalls.length, 2);
      assert.equal(gateCalls[0].sessionId, leaseId);
      assert.ok(!("sessionId" in gateCalls[1]));
      assert.deepEqual(sessionIds, [leaseId, undefined]);
      // 共享请求携带服务端构造的运行来源，供宿主在待换代续用中派生主体
      assert.equal(gateCalls[0].origin?.channel, "http");
    } finally {
      await shutdown();
    }
  });

  it("未接线时不发布能力，携带 sessionId 的请求按协议不支持拒绝且不执行", async () => {
    const { url } = await boot();
    try {
      const health = await (await fetch(`${url}/api/v2/health`)).json();
      assert.ok(!(SESSION_LEASE_CAPABILITY_KEY in health.capabilities));

      const res = await post(url, "/api/v2/actions/pkg.browser/click/run", { input: {}, sessionId: "lease-abc123" });
      assert.equal(res.status, 501);
      const body = JSON.parse(res.text);
      assert.equal(body.error.code, "PROTOCOL_UNSUPPORTED");
      assert.equal(body.error.details.phase, "control");
      assert.equal(body.error.details.packageId, "pkg.browser");
      assert.equal(executions, 0);
    } finally {
      await shutdown();
    }
  });

  it("非法形态与嵌套位置均以 INVALID_ARGUMENT 拒绝，响应不回显原值，不执行动作", async () => {
    const { url } = await boot({ sessionLeases: true });
    try {
      const cases = [
        { body: { input: {}, sessionId: 42 }, expect: /sessionId must be/ },
        { body: { input: {}, sessionId: `x`.repeat(SESSION_ID_MAX_LENGTH) + LEAK }, expect: /sessionId must be/ },
        { body: { input: {}, sessionId: `${LEAK} space id` }, expect: /sessionId must be/ },
        { body: { input: {}, execution: { sessionId: "lease-abc123" } }, expect: /top-level field/ },
      ];
      for (const { body, expect } of cases) {
        const res = await post(url, "/api/v2/actions/pkg.browser/click/run", body);
        assert.equal(res.status, 400, JSON.stringify(body));
        assert.match(res.text, expect);
        assert.ok(!res.text.includes(LEAK));
      }
      assert.equal(executions, 0);
      assert.deepEqual(sessionIds, []);
    } finally {
      await shutdown();
    }
  });
});

describe("宿主执行入口：会话引用校验与快照", () => {
  it("在首个 await 前快照 sessionId，非法即拒且不回显原值", async () => {
    const seen: Array<string | undefined> = [];
    const processManager = new ProcessManager({ driver: new MemoryProcessDriver() });
    const registry = new SessionLeaseRegistry({ processManager });
    const host = await createMemoryHost(
      [
        {
          id: "pkg.snapshot",
          manifestActions: { ping: { entry: "", session: "use" }, plain: { entry: "" } },
          actions: { ping: defineAction({ run: () => "ok" }), plain: defineAction({ run: () => "ok" }) },
        },
      ],
      { persistentHost: true, sessionLeases: registry, resolvePrincipal: () => "principal-a" }
    );
    const identity = host.getRuntime("pkg.snapshot")!.identity;
    const owner = { tenantId: "default", principalId: "principal-a", packageInstanceId: identity.instanceId, generationId: identity.generation };
    const started = await processManager.forOwner(owner, "run-open").start({
      requestId: "start-1",
      spec: { executable: "fake", args: [], io: { mode: "pipe" } },
    });
    const granted = await registry.forCall({ owner, viewName: "default", runId: "run-open", operation: "open" }).acquireLease({
      processId: started.process.id,
      ttl: "15m",
    });
    const originalStart = host.startAction.bind(host);
    (host as any).startAction = async (ref: any, input: any, opts: any) => {
      seen.push(opts?.sessionId);
      return originalStart(ref, input, opts);
    };
    const port = createExecutionPort(host, async () => {});

    // 会话主体来自已验证的运行来源（无来源的匿名调用不能续用）
    const opts: { sessionId?: string; origin?: RunOrigin } = {
      sessionId: granted.leaseId,
      origin: { channel: "http", viewName: "default", authenticated: true },
    };
    const pending = port.run("pkg.snapshot/ping", {}, opts);
    opts.sessionId = "lease-mutated";
    const result = await pending;
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(seen, [granted.leaseId]);

    const clean = await port.run("pkg.snapshot/plain", {}, { requestId: "req-1" });
    assert.equal(clean.ok, true);
    assert.equal(seen[1], undefined);

    await assert.rejects(
      port.run("pkg.snapshot/ping", {}, { sessionId: "bad value" }),
      (err: any) => err?.code === "INVALID_ARGUMENT" && !err.message.includes("bad value") && err.details?.field === "sessionId"
    );
    assert.deepEqual(seen, [granted.leaseId, undefined]);
    await host.close();
    await registry.close();
    await processManager.shutdown();
  });

  it("parseSessionId 与能力读取的边界", () => {
    assert.equal(parseSessionId("a"), "a");
    assert.equal(parseSessionId("0e1f2c3c-9b8a-4d7e-9f6a-5b4c3d2e1f0a"), "0e1f2c3c-9b8a-4d7e-9f6a-5b4c3d2e1f0a");
    assert.equal(parseSessionId("x".repeat(SESSION_ID_MAX_LENGTH)).length, SESSION_ID_MAX_LENGTH);
    for (const invalid of [undefined, null, 42, "", ` ${LEAK}`, `${LEAK} b`, `${LEAK}\nb`, `${LEAK}汉字`]) {
      assert.throws(() => parseSessionId(invalid), (err: any) => {
        assert.equal(err.code, "INVALID_ARGUMENT");
        assert.equal(err.details.field, "sessionId");
        assert.ok(!err.message.includes(LEAK));
        return true;
      });
    }
    assert.equal(readSessionLeaseCapability(healthy(true)), 1);
    assert.equal(readSessionLeaseCapability(healthy(false)), undefined);
    assert.equal(readSessionLeaseCapability({ capabilities: { sessionLeases: "1" } }), undefined);
    assert.equal(readSessionLeaseCapability({ capabilities: { sessionLeases: 2 } }), undefined);
    assert.equal(readSessionLeaseCapability(null), undefined);
  });
});
