import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createActionDock, openManagedAccess } from "@actiondock/core";
import { readServerRecord } from "@actiondock/core/server";
import { createConsoleWeb } from "../src/services/console-web";
import { createConsoleAuth, readConsoleCredential } from "../src/services/console-auth";
import { cleanupTempDirs, createTempDir, initMcpHttp, sendMcpHttpRequest, sendMcpRpc, startServeProcess, writeServePackage } from "./helpers/serve-harness";

async function signIn(origin: string, home: string) {
  const session = await fetch(`${origin}/console/api/session`).then((res) => res.json());
  assert.equal(session.data.authenticated, false);
  const credential = await readConsoleCredential(session.data.instanceId, origin, home);
  const { data } = await fetch(`${origin}/console/api/ticket`, {
    method: "POST", headers: { Authorization: `Bearer ${credential}` },
  }).then((res) => res.json());
  const login = () => fetch(`${origin}/console/api/login`, {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ token: data.ticket }),
  });
  const response = await login();
  assert.equal(response.status, 200, await response.clone().text());
  const cookie = response.headers.get("set-cookie")!;
  assert.match(cookie, /SameSite=Strict; HttpOnly/);
  const loginData = await response.json();
  assert.equal((await login()).status, 401);
  return (path: string, method = "GET", payload?: unknown, originHeader = origin, requestId = randomUUID()) =>
    fetch(`${origin}/console/api${path}`, {
      method,
      headers: { Cookie: cookie.split(";")[0], Origin: originHeader, "X-CSRF-Token": loginData.data.csrf, "X-Request-Id": requestId,
        ...(payload !== undefined && { "Content-Type": "application/json" }) },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
}

async function expectData(response: Response) {
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const result = JSON.parse(text);
  assert.equal(result.ok, true);
  return result.data;
}

test("内置受管控制台批量配置同角色的凭据并在重启后保留权限和审计", async (t) => {
  const dirs: string[] = [];
  const home = createTempDir("actiondock-console-home-", dirs);
  const pkg = createTempDir("actiondock-console-pkg-", dirs);
  await writeServePackage(pkg, { id: "console.example", actions: { query: { run: "async run() { return null; }" }, write: {} } });
  const start = () => startServeProcess({
    args: ["--managed", "team", "-d", pkg], cwd: pkg,
    env: { ACTIONDOCK_HOME: home, ACTIONDOCK_TOKEN: undefined }, healthPath: "/health",
    readyWhen: (stdout) => stdout.includes("Console:"),
  });
  let server: Awaited<ReturnType<typeof start>> | undefined;
  t.after(async () => { await server?.stop(); cleanupTempDirs(dirs); });
  server = await start();
  const page = await fetch(`${server.url}/console/`);
  assert.equal(page.status, 200, await page.clone().text());
  const csp = page.headers.get("content-security-policy") ?? "";
  assert.match(csp, /frame-ancestors 'none'/);
  assert.doesNotMatch(csp, /unsafe-inline/);
  const nonce = /style-src 'self' 'nonce-([^']+)'/.exec(csp)?.[1];
  assert.ok(nonce);
  const html = await page.text();
  assert.match(html, /type="module"/);
  assert.ok(html.includes(`name="actiondock-style-nonce" content="${nonce}"`));
  const nextPage = await fetch(`${server.url}/console/`, { method: "HEAD" });
  assert.notEqual(nextPage.headers.get("content-security-policy"), csp);

  const api = await signIn(server.url, home);
  const control = await readServerRecord("team", { customHome: home });
  assert.ok(control?.token);
  const controlHeaders = { Authorization: `Bearer ${control.token}` };
  assert.equal((await fetch(`${server.url}/console/api/ticket`, { method: "POST", headers: controlHeaders })).status, 401);
  assert.equal((await fetch(`${server.url}/api/v2/actions`, { headers: controlHeaders })).status, 401);

  const draft = { name: "team-reader", packageAllowlist: [], actionAllowlist: ["console.example/query"],
    enableMcp: true, enableManagement: false, enabled: true };
  assert.equal((await api("/views", "POST", draft, "https://elsewhere.invalid")).status, 403);
  assert.deepEqual((await expectData(await api("/preview", "POST", draft))).actions, [{ id: "console.example/query" }]);
  const requestId = randomUUID();
  const view = await expectData(await api("/views", "POST", draft, server.url, requestId));
  const repeated = await api("/views", "POST", { ...draft, name: "repeated" }, server.url, requestId);
  assert.equal(repeated.status, 409);
  assert.equal((await repeated.json()).error.code, "SERVICE_RESULT_UNKNOWN");
  const importInput = { default: { packageAllowlist: ["*"] }, imported: { actionAllowlist: ["console.example/query"] } };
  const importedPreview = await expectData(await api("/views/import", "POST", { views: importInput, preview: true }));
  assert.equal(importedPreview.skippedDefault, true);
  assert.equal((await expectData(await api("/views"))).length, 1);
  const imported = await expectData(await api("/views/import", "POST", { views: importInput, preview: false }));
  assert.deepEqual(imported.views.map(({ name }: { name: string }) => name), ["imported"]);
  await expectData(await api("/tokens", "POST", { names: Array.from({ length: 100 }, (_, i) => `成员${i}`), viewId: view.id }));
  const tokens = await expectData(await api("/tokens"));
  assert.equal(tokens.length, 100);
  assert.ok(tokens.every((token: Record<string, unknown>) => !Object.keys(token).some((key) => /secret|token$/i.test(key))));
  const [first, second] = tokens;
  const a = await expectData(await api(`/tokens/${first.id}/reveal`, "POST", { purpose: "agent-prompt" }));
  const b = await expectData(await api(`/tokens/${second.id}/reveal`, "POST"));
  assert.notEqual(a.token, b.token);
  assert.equal((await fetch(`${server.url}/console/api/tokens`, { headers: { Authorization: `Bearer ${a.token}` } })).status, 401);

  const business = (token: string, path = "/api/v2/actions", init?: RequestInit) => fetch(`${server!.url}${path}`, {
    ...init, headers: { ...init?.headers, Authorization: `Bearer ${token}` },
  });
  const authorized = await business(a.token);
  assert.equal(authorized.status, 200);
  const actions = await authorized.json();
  assert.equal(actions.length, 1);
  assert.match(actions[0].id, /query$/);
  const run = await business(a.token, "/api/v2/packages/console.example/actions/query/run", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  });
  assert.equal(run.status, 200, await run.clone().text());
  const [summary] = (await expectData(await api(`/runs?tokenId=${first.id}`))).items;
  assert.equal(summary.origin.tokenName, first.name);
  assert.equal(summary.origin.viewName, view.name);
  assert.equal(summary.origin.channel, "http");
  assert.equal("output" in summary, false);
  const detail = await expectData(await api(`/runs/${summary.id}`));
  assert.equal(detail.rootRunId, summary.id);
  assert.ok(detail.finishedAt);
  assert.deepEqual(detail.input, {});
  assert.equal(detail.output, null);
  for (const key of ["ownerId", "hostSessionId", "hostPid", "heartbeatAt", "generationId", "packageInstanceId"]) {
    assert.equal(key in detail, false);
  }
  const startedAt = encodeURIComponent(summary.startedAt);
  const filtered = await expectData(await api(`/runs?actionId=console.example/query&status=success&since=${startedAt}&until=${startedAt}`));
  assert.deepEqual(filtered.items.map(({ id }: { id: string }) => id), [summary.id]);
  assert.deepEqual((await expectData(await api("/runs?actionId=console.example/write"))).items, []);
  for (const filter of ["status=unknown", "since=2026-02-30T00:00:00Z", "since=2026-02-28T00:00:00Z&until=2026-01-01T00:00:00Z"]) {
    assert.equal((await api(`/runs?${filter}`)).status, 400);
  }

  const mcpUrl = `${server.url}/mcp`;
  const mcp = await initMcpHttp(mcpUrl, a.token, { protocolVersion: "2025-11-25" });
  assert.equal(mcp.status, 200, mcp.rawText);
  assert.ok(mcp.sessionId);
  assert.equal((await sendMcpHttpRequest(mcpUrl, a.token, {
    jsonrpc: "2.0", method: "notifications/initialized",
  }, mcp.sessionId)).status, 202);
  const list = await sendMcpRpc(mcpUrl, a.token, "tools/list", {}, mcp.sessionId);
  assert.equal(list.status, 200, list.rawText);
  assert.equal(list.data.result.tools.length, 1);
  await expectData(await api(`/tokens/${first.id}`, "PUT", { name: "更名后的成员" }));
  const called = await sendMcpRpc(mcpUrl, a.token, "tools/call", {
    name: list.data.result.tools[0].name, arguments: {},
  }, mcp.sessionId);
  assert.equal(called.status, 200, called.rawText);
  assert.equal(called.data.result.isError ?? false, false, called.rawText);
  const renamed = await expectData(await api(`/runs?tokenId=${first.id}`));
  assert.equal(renamed.items.find((item: typeof summary) => item.origin.channel === "mcp").origin.tokenName, "更名后的成员");
  assert.equal(renamed.items.find((item: typeof summary) => item.id === summary.id).origin.tokenName, first.name);
  assert.equal((await expectData(await api(`/runs?tokenId=${second.id}`))).items.length, 0);

  const changed = await expectData(await api(`/views/${view.id}`, "PUT", { ...draft, enableMcp: false, revision: view.revision }));
  assert.equal(changed.enableMcp, false);
  assert.equal((await api(`/views/${view.id}`, "PUT", { ...draft, revision: view.revision })).status, 409);
  assert.equal((await api(`/views/${view.id}`, "DELETE")).status, 409);
  await expectData(await api(`/tokens/${first.id}`, "PUT", { enabled: false }));
  assert.equal((await api("/settings", "PUT", { publicUrl: "http://example.invalid" })).status, 400);
  const config = await expectData(await api("/settings", "PUT", { publicUrl: "https://actiondock.example.invalid", auditRetentionDays: 30 }));
  assert.equal(config.auditRetentionDays, 30);
  assert.equal((await business(a.token)).status, 401);
  assert.equal((await business(b.token)).status, 200);
  await server.stop();
  server = await start();
  const afterRestart = await signIn(server.url, home);
  assert.equal((await business(a.token)).status, 401);
  assert.equal((await business(b.token)).status, 200);
  assert.equal((await expectData(await afterRestart(`/tokens/${second.id}/reveal`, "POST"))).token, b.token);
  assert.equal((await expectData(await afterRestart("/overview"))).publicUrl, "https://actiondock.example.invalid");
  const audit = await expectData(await afterRestart("/audit"));
  assert.ok(audit.items.length >= 5);
  const exports = await expectData(await afterRestart("/audit?operation=token.exportPrompt"));
  const entry = exports.items[0];
  assert.equal(entry.target, first.id);
  assert.equal(entry.detail.name, first.name);
  assert.equal(entry.actor.kind, "local-admin");
  assert.match(entry.actor.sessionId, /^[\da-f-]{36}$/);
  const sameSession = await expectData(await afterRestart(`/audit?operation=view.update&actorKind=local-admin&sessionId=${entry.actor.sessionId}`));
  const { actor, detail: change } = sameSession.items[0];
  assert.deepEqual(actor, entry.actor);
  assert.deepEqual(change.before.actionAllowlist, ["console.example/query"]);
  assert.equal(change.before.enableMcp, true);
  assert.equal(change.after.enableMcp, false);
  const logins = await expectData(await afterRestart("/audit?operation=console.login&result=success"));
  assert.notEqual(logins.items[0].actor.sessionId, entry.actor.sessionId);
  assert.deepEqual(logins.items[1].actor, entry.actor);
  const denied = await expectData(await afterRestart("/audit?operation=console.login&result=denied"));
  assert.ok(denied.items.length > 0);
  assert.ok(denied.items.every((item: object) => !("actor" in item)));
  assert.ok(!JSON.stringify(audit).includes(b.token));
  assert.equal((await expectData(await afterRestart(`/runs/${summary.id}`))).origin.tokenName, first.name);
});

test("关闭控制台会同时移除页面和管理接口", async (t) => {
  const dirs: string[] = [];
  const home = createTempDir("actiondock-console-disabled-", dirs);
  const server = await startServeProcess({ args: ["--no-console"], cwd: home, env: { ACTIONDOCK_HOME: home } });
  t.after(async () => { await server.stop(); cleanupTempDirs(dirs); });
  assert.equal((await fetch(`${server.url}/console/`)).status, 404);
  assert.equal((await fetch(`${server.url}/console/api/session`)).status, 404);
});


test("控制台运行详情与列表采用相同的服务归属隔离", async (t) => {
  const dirs: string[] = [];
  const home = createTempDir("actiondock-console-scope-home-", dirs);
  const pkg = createTempDir("actiondock-console-scope-pkg-", dirs);
  await writeServePackage(pkg, { id: "console.scope", actions: { read: {} } });
  const staticToken = "scope-test-declarative-token";
  const start = (args: string[]) => startServeProcess({
    args: ["-d", pkg, ...args], cwd: pkg,
    env: { ACTIONDOCK_HOME: home, ACTIONDOCK_TOKEN: undefined }, healthPath: "/health",
    healthToken: args.includes("--managed") ? undefined : staticToken,
    readyWhen: (stdout) => stdout.includes("Console:"),
  });
  let server: Awaited<ReturnType<typeof start>> | undefined;
  t.after(async () => { await server?.stop(); cleanupTempDirs(dirs); });
  const run = async (token: string) => {
    const response = await fetch(`${server!.url}/api/v2/packages/console.scope/actions/read/run`, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: "{}",
    });
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).runId;
  };

  const declarative = ["-P", "console.scope", "--token", staticToken];
  server = await start(declarative);
  const unownedId = await run(staticToken);
  await server.stop();

  server = await start(["--managed", "scope-first"]);
  const api = await signIn(server.url, home);
  assert.deepEqual((await expectData(await api("/runs"))).items, []);
  assert.equal((await api(`/runs/${unownedId}`)).status, 404);
  const unowned = await expectData(await api(`/runs/${unownedId}?includeUnowned=true`));
  assert.equal(unowned.id, unownedId);
  assert.equal(unowned.origin.tokenName, undefined);
  assert.equal((await api(`/runs/${unownedId}?includeUnowned=false`)).status, 400);
  const view = await expectData(await api("/views", "POST", { name: "reader", packageAllowlist: ["console.scope"] }));
  const [token] = await expectData(await api("/tokens", "POST", { names: ["Reader"], viewId: view.id }));
  const { token: value } = await expectData(await api(`/tokens/${token.id}/reveal`, "POST"));
  const managedId = await run(value);
  await server.stop();

  server = await start(["--managed", "scope-second"]);
  const other = await signIn(server.url, home);
  assert.equal((await other(`/runs/${managedId}`)).status, 404);
  assert.equal((await other(`/runs/${managedId}?includeUnowned=true`)).status, 404);
  assert.deepEqual((await expectData(await other("/runs?includeUnowned=true"))).items.map(({ id }: { id: string }) => id), [unownedId]);
  await server.stop();

  server = await start(declarative);
  const readOnly = await signIn(server.url, home);
  assert.equal((await readOnly(`/runs/${managedId}`)).status, 404);
  assert.equal((await expectData(await readOnly(`/runs/${unownedId}`))).id, unownedId);
});

test("远程管理员审计会话标识独立于凭据且无法请求旧运行记录", async (t) => {
  const dirs: string[] = [];
  const home = createTempDir("actiondock-console-remote-", dirs);
  const secret = randomUUID();
  const instanceId = randomUUID();
  const origin = new URL("https://console.example.invalid");
  const auth = createConsoleAuth(instanceId, home, secret);
  const store = await openManagedAccess({ name: "remote-audit", customHome: home });
  const service = await createActionDock({ inMemory: true, autoLoadCurrentProject: false });
  t.after(async () => { await auth.close(); await service.close(); store.close(); cleanupTempDirs(dirs); });
  const handle = createConsoleWeb({
    auth, instanceId, store, service, views: new Map(), mode: "managed", version: "test", publicUrl: origin,
    localEndpoint: false, remote: true, mcp: false, rest: true,
    runtime: () => ({ activeRuns: 0, activeRequests: 0, activeStreams: 0, mcpSessions: 0 }),
    draining: () => false, reportError: (message) => assert.fail(message),
  });
  const send = async (path: string, init?: RequestInit) => {
    const response = await handle(new Request(new URL(`/console/api${path}`, origin), {
      ...init, headers: { Host: origin.host, Origin: origin.origin, ...init?.headers },
    }));
    assert.ok(response);
    return response;
  };
  const login = await send("/login", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: secret }),
  });
  const cookie = login.headers.get("Set-Cookie")!.split(";")[0];
  const { csrf } = await expectData(login);
  const headers = { Cookie: cookie, "X-CSRF-Token": csrf, "X-Request-Id": randomUUID(), "Content-Type": "application/json" };
  await expectData(await send("/settings", { method: "PUT", headers, body: JSON.stringify({ auditRetentionDays: 20 }) }));
  const audit = await expectData(await send("/audit?actorKind=remote-admin", { headers }));
  assert.deepEqual(audit.items.map(({ operation }: { operation: string }) => operation), ["settings.update", "console.login"]);
  assert.deepEqual(audit.items[0].actor, audit.items[1].actor);
  assert.equal(audit.items[0].actor.kind, "remote-admin");
  const { sessionId } = audit.items[0].actor;
  assert.match(sessionId, /^[\da-f-]{36}$/);
  assert.notEqual(sessionId, secret);
  assert.ok(!cookie.includes(sessionId));
  assert.notEqual(csrf, sessionId);
  assert.equal((await send("/runs?includeUnowned=true", { headers })).status, 400);
  assert.equal((await send(`/runs/${randomUUID()}?includeUnowned=true`, { headers })).status, 400);
});
