import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { request as requestHttp } from "node:http";
import { defineAction } from "@actiondock/sdk";
import { createServerRunOrigin, extractBearerToken, getRequestPeerAddress, type EffectiveServerPolicy } from "../src/server";
import { createMemoryHost, startTestHttpServer } from "./helpers/runtime-fixtures";

const actionPath = "/api/v2/packages/pkg.managed/actions/echo";
const runsPath = "/api/v2/runs";

function policy(serviceId: string, tokenId: string, allowed: string[] = ["*"]): EffectiveServerPolicy {
  return {
    viewName: "agent",
    packageAllowlist: allowed,
    identity: { serviceId, tokenId, viewId: "view-1", viewRevision: 1, credentialVersion: 1 },
  };
}

async function boot(t: TestContext) {
  const hold = Promise.withResolvers<void>();
  const running = Promise.withResolvers<void>();
  let executions = 0;
  const host = await createMemoryHost([{
    id: "pkg.managed",
    actions: {
      echo: defineAction({
        async run(input: { hold?: boolean; value?: string }) {
          executions++;
          if (input.hold) {
            running.resolve();
            await hold.promise;
          }
          return { value: input.value ?? "" };
        },
      }),
    },
  }]);
  const credentials = new Map([
    ["alpha-secret", policy("service-1", "token-a")],
    ["beta-secret", policy("service-1", "token-b")],
    ["other-service-secret", policy("service-2", "token-a")],
  ]);
  const server = await startTestHttpServer(host, {
    token: "control-secret",
    instanceId: "test-instance",
    packageAllowlist: ["*"],
    allowQueryToken: true,
    corsOrigins: ["*"],
    maxBodyBytes: 256,
    onStatus: async () => ({ special: true }),
    managedAccess: {
      resolve(req) {
        const resolved = credentials.get(extractBearerToken(req) ?? "");
        return resolved ? { policy: resolved, enableMcp: true } : null;
      },
    },
    webHandler: async (req) => Response.json({ peer: getRequestPeerAddress(req), method: req.method }),
    mcpHandlerFactory: () => (req, context) => Response.json({
      viewName: context?.policy?.viewName,
      identity: context?.policy?.identity,
      valid: context?.isAccessCurrent?.(),
      parsedBody: context?.parsedBody,
    }),
  });
  t.after(async () => {
    hold.resolve();
    await server.stop({ graceMs: 0 });
  });

  function request(path: string, token?: string, body?: unknown, method = body === undefined ? "GET" : "POST", extra?: Record<string, string>) {
    return fetch(`${server.url}${path}`, {
      method,
      signal: AbortSignal.timeout(5_000),
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...extra,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  }

  return { host, server, credentials, hold, running, getExecutions: () => executions, request };
}

it("受管 HTTP 和 MCP 在读取请求体前鉴权，根控制台与本机控制令牌独立", async (t) => {
  const { request } = await boot(t);
  assert.deepEqual(await (await request("/health")).json(), {
    ok: true, status: "healthy", instanceId: "test-instance",
  });
  assert.equal((await request("/health", "expired-secret")).status, 401);
  assert.equal((await request("/api/v2/health")).status, 401);
  const controlHealth = await (await request("/health", "control-secret")).json();
  assert.equal(controlHealth.instanceId, "test-instance");
  assert.equal(controlHealth.capabilities.mcp, true);
  assert.equal((await request("/_control/status", "control-secret")).status, 200);
  assert.equal((await request("/_control/status", "alpha-secret")).status, 401);

  for (const path of [actionPath + "/run", "/mcp", "/views/agent/mcp"]) {
    for (const token of [undefined, "expired-secret", "control-secret"]) {
      const denied = await request(path + "?token=alpha-secret", token, { padding: "x".repeat(1024) });
      assert.equal(denied.status, 401);
    }
  }
  assert.equal((await request("/views/other/mcp", "alpha-secret", {})).status, 401);
  assert.equal((await request("/views/other/health", "alpha-secret")).status, 401);
  assert.equal((await request("/views/agent/_control/status", "control-secret")).status, 401);
  assert.equal((await request("/views/agent/console", "alpha-secret")).status, 404);

  const preflight = await request("/console/api/token", undefined, undefined, "OPTIONS", {
    Origin: "https://external.example",
    "X-Forwarded-For": "198.51.100.12",
  });
  assert.deepEqual(await preflight.json(), { peer: "127.0.0.1", method: "OPTIONS" });
  assert.equal(preflight.headers.has("access-control-allow-origin"), false);

  const payload = { jsonrpc: "2.0", method: "tools/list", id: 1 };
  const mcp = await request("/views/agent/mcp", "alpha-secret", payload);
  assert.deepEqual(await mcp.json(), {
    viewName: "agent",
    identity: policy("service-1", "token-a").identity,
    valid: true,
    parsedBody: payload,
  });
});

it("受管监听在回环以外要求原生 HTTPS", async (t) => {
  const host = await createMemoryHost([]);
  t.after(() => host.close());
  await assert.rejects(() => startTestHttpServer(host, {
    hostname: "0.0.0.0", managedAccess: { resolve: () => null },
  }), { code: "INSECURE_TRANSPORT" });
});

it("受管运行按服务与 Token 隔离列表、详情、事件、取消、清理和幂等", async (t) => {
  const { request, host, hold, running, credentials, getExecutions } = await boot(t);
  const run = async (token: string, value: string) => {
    const response = await request(actionPath + "/run", token, { input: { value }, requestId: "same-key" });
    return { status: response.status, body: await response.json() };
  };
  const legacy = await host.execution.run("pkg.managed/echo", { value: "legacy" });
  const [alpha, beta, otherService] = await Promise.all([
    run("alpha-secret", "alpha"), run("beta-secret", "beta"), run("other-service-secret", "other"),
  ]);
  assert.equal(alpha.status, 200);
  assert.equal(beta.status, 200);
  assert.equal(otherService.status, 200);
  assert.equal(new Set([alpha.body.runId, beta.body.runId, otherService.body.runId]).size, 3);
  assert.equal((await run("alpha-secret", "alpha")).body.runId, alpha.body.runId);
  assert.equal((await run("alpha-secret", "different")).status, 409);
  assert.equal(getExecutions(), 4);

  const second = await (await request(actionPath + "/run", "alpha-secret", { input: { value: "second" } })).json();
  const firstPage = await (await request(`${runsPath}?limit=1&serviceId=service-2&tokenId=token-b`, "alpha-secret")).json();
  const nextPage = await (await request(`${runsPath}?limit=1&offset=1`, "alpha-secret")).json();
  assert.equal(firstPage.total, 2);
  assert.equal(nextPage.total, 2);
  assert.deepEqual(new Set([firstPage.items[0].id, nextPage.items[0].id]), new Set([alpha.body.runId, second.runId]));
  const requestIdLookup = await (await request(`${runsPath}?requestId=same-key`, "alpha-secret")).json();
  assert.equal(requestIdLookup.total, 1);
  assert.equal(requestIdLookup.items[0].id, alpha.body.runId);
  assert.deepEqual(requestIdLookup.items[0].origin, createServerRunOrigin(policy("service-1", "token-a"), "http"));
  assert.equal(JSON.stringify(requestIdLookup).includes("alpha-secret"), false);
  assert.equal((await host.runs.list({ serviceId: "service-1", tokenId: "token-b", limit: 1 }))[0].id, beta.body.runId);
  assert.equal(await host.runs.count?.({ serviceId: "service-1", tokenId: "token-a", requestIds: ["same-key"] }), 1);
  const serviceHistory = await host.runs.list({ serviceId: "service-1", includeUnowned: true, limit: 10 });
  assert.ok(serviceHistory.some((record) => record.id === legacy.runId));
  assert.ok(!serviceHistory.some((record) => record.id === otherService.body.runId));
  assert.equal(await host.runs.count?.({ serviceId: "service-1", includeUnowned: true }), 4);

  for (const id of [legacy.runId, beta.body.runId, otherService.body.runId]) {
    assert.equal((await request(`${runsPath}/${id}`, "alpha-secret")).status, 404);
    assert.equal((await request(`${runsPath}/${id}/events`, "alpha-secret")).status, 404);
    assert.equal((await request(`${runsPath}/${id}/cancel`, "alpha-secret", {})).status, 404);
  }
  const ownEvents = await request(`${runsPath}/${alpha.body.runId}/events`, "alpha-secret");
  assert.equal(ownEvents.status, 200);
  assert.match(await ownEvents.text(), /event: finish/);

  credentials.set("alpha-secret", { ...policy("service-1", "token-a", []), actionAllowlist: [] });
  assert.equal((await request(`${runsPath}/${alpha.body.runId}`, "alpha-secret")).status, 403);
  assert.equal((await request(`${runsPath}/clear`, "alpha-secret", {})).status, 403);
  assert.equal((await request(`${runsPath}/clean-expired`, "alpha-secret", {})).status, 403);
  const migrated = policy("service-1", "token-a");
  credentials.set("alpha-secret", { ...migrated, viewName: "new-agent", identity: { ...migrated.identity!, viewId: "view-2" } });

  const active = await (await request(actionPath + "/start", "alpha-secret", { input: { hold: true } })).json();
  await running.promise;
  const cleaned = await (await request(`${runsPath}/clean-expired`, "alpha-secret", {
    maxRuns: 1, maxAgeMs: 0, minRetainRuns: 0, serviceId: "service-2",
  })).json();
  assert.equal(cleaned.cleanedCount, 1);
  const cleared = await (await request(`${runsPath}/clear`, "alpha-secret", { tokenId: "token-b" })).json();
  assert.equal(cleared.clearedCount, 1);
  assert.equal((await host.runs.get(active.runId))?.status, "running");
  for (const id of [beta.body.runId, legacy.runId, otherService.body.runId]) assert.ok(await host.runs.get(id));
  assert.equal((await request(`${runsPath}/${active.runId}/cancel`, "alpha-secret", {})).status, 200);
  hold.resolve();
});

it("撤权会退役 HTTP 事件长流，已受理运行继续结算", async (t) => {
  const { request, server, host, credentials, running, hold } = await boot(t);
  const result = await (await request(actionPath + "/start", "alpha-secret", { input: { hold: true } })).json();
  await running.promise;
  const stream = await request(`${runsPath}/${result.runId}/events`, "alpha-secret");
  const reader = stream.body!.getReader();
  assert.equal((await reader.read()).done, false);

  credentials.delete("alpha-secret");
  server.revokeManagedAccess({ serviceId: "service-1", tokenId: "token-a", credentialVersion: 1 });
  while (!(await reader.read()).done) { /* drain already delivered frames */ }
  assert.equal((await request(`${runsPath}/${result.runId}`, "alpha-secret")).status, 401);
  assert.equal((await host.runs.get(result.runId))?.status, "running");
  const events = host.events!.events(result.runId, { signal: AbortSignal.timeout(5_000) });
  hold.resolve();
  for await (const event of events) {
    if (event.type === "finish") {
      assert.equal(event.result.ok, true);
      return;
    }
  }
  assert.fail("Expected the admitted run to finish");
});

it("已通过入口鉴权的慢请求在读取完请求体后复核视图修订", { timeout: 6000 }, async (t) => {
  const { credentials, getExecutions, server } = await boot(t);
  const authenticated = Promise.withResolvers<void>();
  const host = server.service;
  const describe = host.discovery.describeAction;
  host.discovery.describeAction = async (ref) => {
    const action = await describe(ref);
    authenticated.resolve();
    return action;
  };
  const done = Promise.withResolvers<number>();
  const sender = requestHttp(new URL(`${server.url}/api/v2/actions/echo/run`), {
    method: "POST", headers: { Authorization: "Bearer alpha-secret", "Content-Type": "application/json" },
  }, (response) => {
    response.resume();
    response.once("end", () => done.resolve(response.statusCode!));
  });
  sender.once("error", done.reject);
  t.after(() => { sender.destroy(); });
  sender.write('{"input":');
  await authenticated.promise;
  const original = credentials.get("alpha-secret")!;
  credentials.set("alpha-secret", { ...original, identity: { ...original.identity!, viewRevision: 2 } });
  sender.end('{}}');
  assert.equal(await done.promise, 403);
  assert.equal(getExecutions(), 0);
});

it("静态 HTTP 只能查询、取消与清理同库中的无受管归属运行", async (t) => {
  const { host, request } = await boot(t);
  const staticServer = await startTestHttpServer(host, { token: "static-secret", packageAllowlist: ["*"] });
  t.after(() => staticServer.stop({ graceMs: 0 }));
  const callStatic = (path: string, body?: object) => fetch(staticServer.url + path, {
    method: body ? "POST" : "GET",
    headers: { Authorization: "Bearer static-secret", ...(body ? { "Content-Type": "application/json" } : {}) },
    signal: AbortSignal.timeout(5_000),
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  const oldRun = await host.execution.run("pkg.managed/echo", {}, { requestId: "lookup" });
  const staticRun = await (await callStatic(actionPath + "/run", { requestId: "static-key" })).json();
  const managedRun = await (await request(actionPath + "/run", "alpha-secret", { requestId: "lookup" })).json();
  const page = await (await callStatic(`${runsPath}?limit=1&offset=1&serviceId=service-1&includeUnowned=true`)).json();
  assert.equal(page.total, 2);
  assert.equal(page.items.length, 1);
  const staticMatches = await (await callStatic(`${runsPath}?requestId=lookup`)).json();
  assert.deepEqual(staticMatches.items.map((run: { id: string }) => run.id), [oldRun.runId]);
  assert.equal((await callStatic(`${runsPath}/${oldRun.runId}`)).status, 200);
  for (const suffix of ["", "/events", "/cancel"]) {
    assert.equal((await callStatic(`${runsPath}/${managedRun.runId}${suffix}`, suffix === "/cancel" ? {} : undefined)).status, 404);
  }
  assert.equal((await host.runs.list({ unownedOnly: true, intent: "echo" })).length, 2);
  await assert.rejects(() => host.runs.count!({ serviceId: "service-1", unownedOnly: true }), { code: "INVALID_ARGUMENT" });

  const cleanup = await (await callStatic(`${runsPath}/clean-expired`, { maxRuns: 1, maxAgeMs: 0 })).json();
  assert.equal(cleanup.cleanedCount, 1);
  const clear = await (await callStatic(`${runsPath}/clear`, {})).json();
  assert.equal(clear.clearedCount, 1);
  assert.equal(await host.runs.get(staticRun.runId), undefined);
  assert.equal(await host.runs.get(oldRun.runId), undefined);
  assert.ok(await host.runs.get(managedRun.runId));
});
