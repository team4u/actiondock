import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { readServerRecord } from "@actiondock/core/server";
import { readConsoleCredential } from "../src/services/console-auth";
import { cleanupTempDirs, createTempDir, startServeProcess, writeServePackage } from "./helpers/serve-harness";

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
  await writeServePackage(pkg, { id: "console.example", actions: { query: {}, write: {} } });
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
  assert.match(page.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  assert.match(await page.text(), /type="module"/);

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
  assert.equal((await expectData(await api(`/runs?tokenId=${first.id}`))).items.length, 1);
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
  assert.equal(exports.items[0].target, first.id);
  assert.ok(!JSON.stringify(audit).includes(b.token));
});

test("关闭控制台会同时移除页面和管理接口", async (t) => {
  const dirs: string[] = [];
  const home = createTempDir("actiondock-console-disabled-", dirs);
  const server = await startServeProcess({ args: ["--no-console"], cwd: home, env: { ACTIONDOCK_HOME: home } });
  t.after(async () => { await server.stop(); cleanupTempDirs(dirs); });
  assert.equal((await fetch(`${server.url}/console/`)).status, 404);
  assert.equal((await fetch(`${server.url}/console/api/session`)).status, 404);
});
