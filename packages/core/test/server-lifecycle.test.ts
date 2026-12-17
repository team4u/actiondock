import assert from "node:assert/strict";
import { it } from "node:test";
import { defineAction } from "@actiondock/sdk";
import { createActionDockHost, ServerIdleTracker, startActionDockServer } from "../src/server";

it("keeps accepted calls alive during shutdown and rejects new calls", { timeout: 5_000 }, async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const host = await createActionDockHost({
    inMemory: true,
    autoLoadCurrentProject: false,
    packages: [{
      projectConfig: { id: "drain", name: "Drain", version: "1.0.0" },
      actions: { wait: defineAction({
        async run() {
          started.resolve();
          await release.promise;
          return { done: true };
        },
      }) },
    }],
  });
  const token = "test-drain-token";
  const server = await startActionDockServer({ port: 0, service: host, token, packageAllowlist: ["drain"] });
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const run = () => fetch(`${server.url}/api/v2/actions/drain/wait/run`, {
    method: "POST", headers, body: "{}", signal: AbortSignal.timeout(2_500),
  });

  const pending = run();
  try {
    await Promise.race([started.promise, pending.then(() => Promise.reject(new Error("Call settled before starting")))]);
    const stopping = server.stop({ graceMs: 2_000 });
    const response = await fetch(`${server.url}/ready`, { headers });
    assert.equal(response.status, 503);
    assert.equal((await response.json() as any).error.code, "SERVICE_CLOSED");
    const denied = await run();
    assert.equal(denied.status, 503);
    assert.equal((await denied.json() as any).error.code, "SERVICE_CLOSED");
    release.resolve();
    const result = await pending;
    assert.equal(result.status, 200);
    assert.deepEqual((await result.json() as any).data, { done: true });
    await stopping;
  } finally {
    release.resolve();
    await server.stop();
  }
});

it("does not count the time between async acceptance and settlement as idle", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let stops = 0;
  const idle = new ServerIdleTracker({ graceMs: 10, onIdleTimeout: () => { stops += 1; } });
  const releaseRequest = idle.acquireRequest();
  idle.setActiveRuns(1);
  releaseRequest();
  t.mock.timers.tick(30);
  assert.equal(stops, 0);
  assert.equal(idle.getSnapshot().activeRuns, 1);
  idle.setActiveRuns(0);
  t.mock.timers.tick(10);
  assert.equal(stops, 1);
});

it("reports view capabilities and uses the same version check after REST and MCP authentication", async () => {
  const host = await createActionDockHost({ inMemory: true, autoLoadCurrentProject: false });
  let checks = 0;
  const headers = { Authorization: "Bearer test-default-token" };
  const server = await startActionDockServer({
    port: 0,
    service: host,
    token: "test-default-token",
    views: { rest: { token: "test-rest-token", enableMcp: false } },
    mcpHandlerFactory: () => () => new Response(null, { status: 204 }),
    beforeDispatch: async () => { checks += 1; },
    onStatus: async () => ({ activeRuns: 0 }),
  });
  try {
    const health = await fetch(`${server.url}/views/rest/health`, { headers: { Authorization: "Bearer test-rest-token" } });
    assert.deepEqual((await health.json() as any).capabilities, { rest: true, mcp: false });
    const status = await fetch(`${server.url}/_control/status`, { headers });
    assert.equal((await status.json() as any).state, "running");
    await fetch(`${server.url}/api/v2/actions`);
    await fetch(`${server.url}/mcp`);
    assert.equal(checks, 0);
    await fetch(`${server.url}/api/v2/actions`, { headers });
    await fetch(`${server.url}/mcp`, { headers });
    assert.equal(checks, 2);
    const scopedStatus = await fetch(`${server.url}/_control/status`, { headers: { Authorization: "Bearer test-rest-token" } });
    assert.equal(scopedStatus.status, 401);
  } finally {
    await server.stop();
  }
});

it("requires independent credentials for views that grant access on a non-loopback server", async () => {
  await assert.rejects(startActionDockServer({
    port: 0,
    host: "0.0.0.0",
    packageAllowlist: ["*"],
    views: { agent: { token: "test-agent-token", actionAllowlist: ["demo/tool"] } },
  }), { code: "ACCESS_DENIED", message: /default.*requires a token/ });
});
