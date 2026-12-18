import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { defineAction } from "@actiondock/sdk";
import { extractBearerToken, type EffectiveServerPolicy } from "@actiondock/core/server";
import { CLIENT_CAPABILITIES_META_KEY, PROTOCOL_VERSION_META_KEY } from "@modelcontextprotocol/server";
import { createManagedProtocol } from "../../cli/src/services/managed-protocol";
import { createMemoryHost, parseMcpPayload, startTestHttpServer } from "../../core/test/helpers/runtime-fixtures";
import { createNodePlatform } from "../../core/src/platform/node";
import { MemoryProcessDriver } from "../../core/src/process/driver";
import { ProcessManager } from "../../core/src/process/process-manager";
import { SessionLeaseRegistry } from "../../core/src/process/session-leases";

const modernVersion = "2026-07-28";
const actionsPath = "/api/v2/packages/pkg.mcp-managed/actions";

const initial = (tokenId: string, serviceId = "service") => ({
  policy: {
    viewName: "agent",
    packageAllowlist: ["*"],
    identity: { serviceId, tokenId, viewId: "view-1", viewRevision: 1, credentialVersion: 1 },
  } satisfies EffectiveServerPolicy,
  enableMcp: true,
});

async function boot(t: TestContext) {
  const processDriver = new MemoryProcessDriver();
  const processManager = new ProcessManager({ driver: processDriver });
  const leases = new SessionLeaseRegistry({ processManager });
  const platform = createNodePlatform({ processManager, processDriver });
  const accepted = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const host = await createMemoryHost([{
    id: "pkg.mcp-managed",
    manifestActions: {
      read: { entry: "" }, hold: { entry: "" },
      open: { entry: "", session: "open" }, use: { entry: "", session: "use" },
    },
    actions: {
      read: defineAction({ run: () => "visible" }),
      hold: defineAction({ run: async () => {
        accepted.resolve();
        await finish.promise;
        return "completed";
      } }),
      open: defineAction({ run: async (_input, ctx) => {
        const started = await ctx.process.start({ requestId: ctx.run.id, spec: { executable: "fake", args: [], io: { mode: "pipe" } } });
        const lease = await ctx.runtime!.acquireLease({ processId: started.process.id, ttl: "5m" });
        return { sessionId: lease.leaseId };
      } }),
      use: defineAction({ run: (_input, ctx) => ctx.runtime!.session?.leaseId ?? null }),
    },
  }], { persistentHost: true, sessionLeases: leases, platform });
  const alpha = initial("alpha");
  const beta = initial("beta");
  const credentials = new Map([["alpha", alpha], ["beta", beta], ["other", initial("alpha", "other-service")]]);
  const protocol = createManagedProtocol({ service: host, leaseRegistry: leases });
  const server = await startTestHttpServer(host, {
    sessionLeases: true,
    managedAccess: { resolve: (req) => credentials.get(extractBearerToken(req) ?? "") ?? null },
    mcpHandlerFactory: protocol.mcpHandlerFactory,
    onClose: protocol.close,
  });
  t.after(async () => {
    finish.resolve();
    try {
      await server.stop({ graceMs: 0 });
    } finally {
      await leases.close();
      await processManager.shutdown();
    }
  });

  function send(path: string, token: string, options: RequestInit = {}) {
    return fetch(`${server.url}${path}`, {
      signal: AbortSignal.timeout(6_000),
      ...options,
      headers: { Authorization: `Bearer ${token}`, ...options.headers },
    });
  }

  function mcp(token: string, method: string, params: Record<string, unknown> = {}, options: {
    sessionId?: string; modern?: boolean; path?: string; notification?: boolean;
  } = {}) {
    const headers: Record<string, string> = {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
    };
    if (options.sessionId) headers["Mcp-Session-Id"] = options.sessionId;
    if (options.modern) {
      headers["MCP-Protocol-Version"] = modernVersion;
      headers["Mcp-Method"] = method;
      if (method === "tools/call") headers["Mcp-Name"] = String(params.name);
      params = {
        ...params,
        _meta: { [PROTOCOL_VERSION_META_KEY]: modernVersion, [CLIENT_CAPABILITIES_META_KEY]: {}, ...params._meta as object },
      };
    }
    return send(options.path ?? "/mcp", token, {
      method: "POST", headers,
      body: JSON.stringify({ jsonrpc: "2.0", ...(options.notification ? {} : { id: method }), method, params }),
    });
  }

  async function initialize(token: string, path = "/mcp") {
    const res = await mcp(token, "initialize", { protocolVersion: "2025-11-25", capabilities: {},
      clientInfo: { name: "managed-http-test", version: "1" } }, { path });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    const sessionId = res.headers.get("mcp-session-id");
    assert.ok(sessionId);
    const notification = await mcp(token, "notifications/initialized", {}, { sessionId, notification: true, path });
    assert.equal(notification.status, 202);
    return sessionId;
  }

  async function tools(res: Response): Promise<string[]> {
    const body = await res.text();
    assert.equal(res.status, 200, body);
    return parseMcpPayload(body).result.tools.map((tool: { name: string }) => tool.name);
  }

  async function rest(token: string, action: string, body: object) {
    const res = await send(`${actionsPath}/${action}/run`, token, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }

  return { alpha, beta, credentials, accepted, finish, host, initialize, leases, mcp, protocol, rest, send, tools };
}

it("2025 会话绑定服务、Token、视图、授权版本与暴露模式，2026 按当前视图创建处理器", async (t) => {
  const { alpha, credentials, initialize, mcp, protocol, send, tools } = await boot(t);
  const oldSession = await initialize("alpha", "/views/agent/mcp");
  const unrelated = await initialize("beta");
  assert.equal(protocol.sessionCount, 2);
  const names = await tools(await mcp("alpha", "tools/list", {}, { sessionId: oldSession }));
  assert.ok(names.includes("read") && names.includes("hold"));
  assert.deepEqual(await tools(await mcp("alpha", "tools/list", {}, { modern: true })), names);

  for (const token of ["beta", "other"]) {
    assert.equal((await mcp(token, "tools/list", {}, { sessionId: oldSession })).status, 403);
    assert.equal((await mcp(token, "tools/list", {}, { sessionId: oldSession, modern: true })).status, 403);
    const headers = { "Mcp-Session-Id": oldSession, Accept: "text/event-stream" };
    assert.equal((await send("/mcp", token, { headers })).status, 403);
    assert.equal((await send("/mcp", token, { method: "DELETE", headers })).status, 403);
  }
  assert.equal((await mcp("alpha", "tools/list", {}, { sessionId: oldSession, path: "/mcp/gateway" })).status, 403);

  const identity = alpha.policy.identity;
  const narrower = { ...alpha, policy: { ...alpha.policy, packageAllowlist: [], actionAllowlist: ["pkg.mcp-managed/read"],
    identity: { ...identity, viewRevision: 2 } } };
  credentials.set("alpha", narrower);
  assert.equal((await mcp("alpha", "tools/list", {}, { sessionId: oldSession })).status, 403);
  assert.deepEqual(await tools(await mcp("alpha", "tools/list", {}, { modern: true })), ["read"]);
  assert.ok((await tools(await mcp("beta", "tools/list", {}, { modern: true }))).includes("hold"));
  await protocol.revoke({ serviceId: "service", viewId: "view-1", tokenId: "alpha", viewRevision: 1 });
  assert.equal(protocol.sessionCount, 1);
  assert.equal((await mcp("alpha", "tools/list", {}, { sessionId: oldSession })).status, 404);
  assert.equal((await mcp("beta", "tools/list", {}, { sessionId: unrelated })).status, 200);

  const second = await initialize("alpha");
  const migrated = { ...narrower, policy: { ...narrower.policy, viewName: "new-agent",
    identity: { ...identity, viewId: "view-2", viewRevision: 2, credentialVersion: 2 } } };
  credentials.set("alpha", { ...migrated, enableMcp: false });
  assert.equal((await mcp("alpha", "tools/list", {}, { sessionId: second })).status, 404);
  credentials.set("alpha", migrated);
  assert.equal((await mcp("alpha", "tools/list", {}, { path: "/views/agent/mcp" })).status, 401);
  assert.equal((await mcp("alpha", "tools/list", {}, { sessionId: second })).status, 403);
  const third = await initialize("alpha", "/views/new-agent/mcp");
  credentials.delete("alpha");
  assert.equal((await mcp("alpha", "tools/list", {}, { sessionId: third })).status, 401);
  credentials.set("new-alpha", { ...migrated, policy: { ...migrated.policy, identity: { ...migrated.policy.identity, credentialVersion: 3 } } });
  assert.equal((await mcp("new-alpha", "tools/list", {}, { sessionId: third })).status, 403);
});

it("版本撤权退役两代 MCP 长流并释放相应租约，已受理调用继续结算", async (t) => {
  const { alpha, credentials, accepted, finish, host, initialize, leases, mcp, protocol, rest, send } = await boot(t);
  const sessionId = await initialize("alpha");
  const unrelated = await rest("beta", "open", {});
  assert.equal(unrelated.status, 200);
  const opened = await mcp("alpha", "tools/call", { name: "open", arguments: {} }, { sessionId });
  const tool = parseMcpPayload(await opened.text()).result;
  assert.equal(tool.isError ?? false, false, JSON.stringify(tool));
  const leaseId = tool.structuredContent.sessionId;
  assert.ok(leaseId);
  assert.equal((await rest("alpha", "use", { sessionId: leaseId })).body.data, leaseId);
  assert.equal((await rest("beta", "use", { sessionId: leaseId })).body.error.code, "NOT_FOUND");
  assert.equal((await rest("other", "use", { sessionId: leaseId })).body.error.code, "NOT_FOUND");

  const legacy = await send("/mcp", "alpha", { headers: { Accept: "text/event-stream", "Mcp-Session-Id": sessionId } });
  const modern = await mcp("alpha", "subscriptions/listen", { notifications: { toolsListChanged: true } }, { modern: true });
  assert.equal(legacy.status, 200);
  assert.equal(modern.status, 200);
  const readers = [legacy.body!.getReader(), modern.body!.getReader()];
  for (const reader of readers) assert.equal((await reader.read()).done, false);

  const pending = mcp("alpha", "tools/call", { name: "hold", arguments: {}, _meta: { progressToken: "p" } }, { modern: true });
  const consumePending = pending.then((res) => res.text());
  await accepted.promise;
  const [running] = await host.runs.list({ status: "running", actionId: "hold", serviceId: "service", tokenId: "alpha" });
  assert.ok(running);
  assert.equal(running.origin?.channel, "mcp");
  assert.equal(running.origin?.viewId, "view-1");
  assert.equal((await rest("beta", "use", { sessionId: leaseId })).body.error.code, "NOT_FOUND");

  credentials.set("alpha", { ...alpha, policy: { ...alpha.policy, identity: { ...alpha.policy.identity, credentialVersion: 2 } } });
  await protocol.revoke({ ...alpha.policy.identity });
  for (const reader of readers) {
    while (!(await reader.read()).done) { /* drain already delivered frames */ }
  }
  assert.equal(leases.get(leaseId)?.state, "closed");
  assert.equal(leases.get(unrelated.body.data.sessionId)?.state, "active");
  assert.equal((await mcp("alpha", "tools/list", {}, { sessionId })).status, 404);
  assert.equal((await rest("alpha", "use", { sessionId: leaseId })).body.ok, false);
  assert.equal((await host.runs.get(running.id))?.status, "running");

  const events = host.events!.events(running.id, { signal: AbortSignal.timeout(5_000) });
  finish.resolve();
  await consumePending;
  for await (const event of events) {
    if (event.type === "finish") {
      assert.ok(event.result.ok, JSON.stringify(event.result));
      assert.equal(event.result.data, "completed");
      return;
    }
  }
  assert.fail("Expected the admitted MCP run to finish");
});
