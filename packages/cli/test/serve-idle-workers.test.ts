import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { connectActionDock } from "@actiondock/core";
import { loadProjectConfig } from "@actiondock/core/project";
import { linkPackage } from "@actiondock/core/registry";
import { buildSharedExecutionTarget } from "@actiondock/core/server";
import { cleanupTempDirs, createTempDir, initMcpHttp, startServeProcess, writeServePackage } from "./helpers/serve-harness";

it("共享服务保留 MCP 通知连接时释放闲置 Worker，并按已核对的清单重新装载", { timeout: 30_000 }, async (t) => {
  const dirs: string[] = [];
  t.after(() => cleanupTempDirs(dirs));
  const home = createTempDir("ad-idle-worker-home-", dirs);
  const packageRoot = createTempDir("ad-idle-worker-package-", dirs);
  const marker = join(packageRoot, "executed.log");
  const imported = join(packageRoot, "imported.log");
  const manifestPath = join(packageRoot, "actiondock.json");
  const token = "test-idle-worker-token";
  const packageId = "test.idle-worker";
  const reference = `${packageId}/run`;
  const source = (version: string) => `
import { appendFileSync } from "node:fs";
import { threadId } from "node:worker_threads";
appendFileSync(${JSON.stringify(imported)}, ${JSON.stringify(`${version}\n`)});
export default { async run() {
  appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(`${version}\n`)});
  return { threadId, version: ${JSON.stringify(version)} };
} };`;
  await writeServePackage(packageRoot, {
    id: packageId,
    actions: {
      run: { entry: "actions/run.ts", description: "Version one", source: source("1") },
      open: { source: 'export { default } from "./run.ts";' },
      use: { source: 'export { default } from "./run.ts";' },
      close: { source: 'export { default } from "./run.ts";' },
    },
  });
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.schemaVersion = 3;
  for (const role of ["open", "use", "close"]) {
    Object.assign(manifest.actions[role], { execution: "required", session: role });
  }
  writeFileSync(manifestPath, JSON.stringify(manifest));
  await linkPackage(packageRoot, home);
  const serve = await startServeProcess({
    args: ["--shared", "--auto-idle", "1500", "--token", token, "--views", JSON.stringify({
      default: { packageAllowlist: [packageId] }, guest: { actionAllowlist: [`${packageId}/open`] },
    })],
    cwd: packageRoot,
    env: { ACTIONDOCK_HOME: home },
    healthToken: token,
  });
  const controller = new AbortController();
  const service = await connectActionDock(serve.url, { token });
  try {
    const initialized = await initMcpHttp(`${serve.url}/mcp`, token, { protocolVersion: "2025-11-25" });
    assert.equal(initialized.status, 200, initialized.rawText);
    assert.ok(initialized.sessionId, initialized.rawText);
    const auth = { Authorization: `Bearer ${token}` };
    const mcpHeaders = { ...auth, "Mcp-Session-Id": initialized.sessionId };
    const acknowledged = await fetch(`${serve.url}/mcp`, {
      method: "POST",
      headers: { ...mcpHeaders, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    assert.equal(acknowledged.status, 202);
    const stream = await fetch(`${serve.url}/mcp`, {
      headers: { ...mcpHeaders, Accept: "text/event-stream" },
      signal: controller.signal,
    });
    assert.equal(stream.status, 200);

    const status = async () => {
      const res = await fetch(`${serve.url}/_control/status`, { headers: auth });
      assert.equal(res.status, 200);
      return await res.json() as { instanceId: string; idleReleasedPackages: string[]; activeStreams: number };
    };
    const before = await status();
    assert.ok(before.activeStreams > 0);
    assert.deepEqual(before.idleReleasedPackages, []);
    const target = () => buildSharedExecutionTarget({
      instanceId: before.instanceId, manifest: loadProjectConfig(packageRoot), realPath: realpathSync(packageRoot),
    });
    const oldTarget = target();
    const rejectInvalidSessions = async () => {
      for (const role of ["use", "close"]) {
        const res = await service.execution.run(`${packageId}/${role}`, {}, { sharedTarget: oldTarget });
        assert.ok(!res.ok);
        assert.equal(res.error.code, "INVALID_ARGUMENT");
        const details = res.error.details as Record<string, unknown>;
        assert.equal(details.phase, "control");
        assert.equal(details.reason, "session-reference-required");
        assert.equal(details.sessionRole, role);
      }
      const openPath = `/api/v2/packages/${packageId}/actions/open/run`;
      const request = {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sharedTarget: oldTarget }),
      };
      const unauthenticated = await fetch(`${serve.url}${openPath}`, request);
      assert.equal(unauthenticated.status, 401);
      assert.equal((await unauthenticated.json()).error.code, "UNAUTHORIZED");

      const anonymous = await fetch(`${serve.url}/views/guest${openPath}`, request);
      const rejected = await anonymous.json();
      assert.equal(anonymous.status, 403, JSON.stringify(rejected));
      assert.equal(rejected.error.details.reason, "principal-unavailable");
    };
    await rejectInvalidSessions();
    assert.equal(existsSync(imported), false);
    const first = await service.execution.run(reference, {}, { sharedTarget: oldTarget });
    assert.ok(first.ok, JSON.stringify(first));
    const firstThread = (first.data as { threadId: number }).threadId;

    const waitForRelease = async () => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const snapshot = await status();
        assert.equal(snapshot.instanceId, before.instanceId);
        if (snapshot.idleReleasedPackages.includes(packageId)) return;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.fail("Idle Worker was not released");
    };
    await waitForRelease();
    assert.equal((await service.discovery.describeAction(reference)).description, "Version one");
    await rejectInvalidSessions();
    assert.equal(readFileSync(imported, "utf8"), "1\n");
    assert.deepEqual((await status()).idleReleasedPackages, [packageId]);
    const second = await service.execution.run(reference, {});
    assert.ok(second.ok, JSON.stringify(second));
    assert.notEqual((second.data as { threadId: number }).threadId, firstThread);
    assert.equal(readFileSync(marker, "utf8"), "1\n1\n");

    await waitForRelease();
    manifest.version = "2.0.0";
    manifest.actions.run.description = "Version two";
    writeFileSync(join(packageRoot, "actions/run.ts"), source("2"));
    writeFileSync(manifestPath, JSON.stringify(manifest));

    const stale = await service.execution.run(reference, {}, { sharedTarget: oldTarget });
    assert.ok(!stale.ok);
    assert.equal(stale.error.code, "ACTION_PACKAGE_VERSION_CONFLICT");
    assert.equal(readFileSync(marker, "utf8"), "1\n1\n");
    const third = await service.execution.run(reference, {}, { sharedTarget: target(), requestId: "idle-new-version" });
    assert.ok(third.ok, JSON.stringify(third));
    assert.equal((third.data as { version: string }).version, "2");
    assert.equal(readFileSync(marker, "utf8"), "1\n1\n2\n");
  } finally {
    controller.abort();
    await service.close();
    await serve.stop();
  }
});
