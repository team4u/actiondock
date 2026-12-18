import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connectActionDock } from "@actiondock/core";
import { loadProjectConfig } from "@actiondock/core/project";
import { linkPackage } from "@actiondock/core/registry";
import {
  buildSharedExecutionTarget,
  discoverReusableServer,
  LOCAL_SHARED_SERVER_NAME,
  readServerRecord,
  readSessionLeaseCapability,
  type ServerRegistryRecord,
} from "@actiondock/core/server";

const cliPath = resolve(import.meta.dirname, "../bin/ad.js");

interface SpawnedProc {
  proc: ChildProcess;
  exited: Promise<void>;
}

const spawnedProcs: SpawnedProc[] = [];
const tempDirs: string[] = [];

function runCli(args: string[], options: { cwd: string; customHome: string }) {
  return new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolveRun) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: options.cwd,
      env: { ...process.env, ACTIONDOCK_HOME: options.customHome, ACTIONDOCK_AUTO_INSTALL: "false" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.on("close", (code) => resolveRun({ exitCode: code ?? 1, stdout, stderr }));
  });
}

function spawnServe(args: string[], options: { cwd: string; customHome: string }): SpawnedProc {
  const proc = spawn(process.execPath, [cliPath, "serve", ...args], {
    cwd: options.cwd,
    env: { ...process.env, ACTIONDOCK_HOME: options.customHome, ACTIONDOCK_AUTO_INSTALL: "false" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise<void>((resolve) => proc.on("close", () => resolve()));
  proc.stdout.on("data", () => {});
  proc.stderr.on("data", () => {});
  const entry = { proc, exited };
  spawnedProcs.push(entry);
  return entry;
}

async function stop(entry: SpawnedProc): Promise<void> {
  if (entry.proc.exitCode === null && entry.proc.signalCode === null) entry.proc.kill("SIGTERM");
  await entry.exited;
}

async function waitForSharedAlive(customHome: string, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await discoverReusableServer(LOCAL_SHARED_SERVER_NAME, { customHome });
    if (res.alive) return res.record;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Timed out waiting for local-shared to become alive");
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000, intervalMs = 100): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error("Condition not met within timeout");
}

async function openMcpNotificationStream(record: ServerRegistryRecord): Promise<ReadableStream<Uint8Array>> {
  const endpoint = `${record.url}/mcp`;
  const protocolVersion = "2025-11-25";
  const headers = { Authorization: `Bearer ${record.token}`, "MCP-Protocol-Version": protocolVersion };
  const post = (body: object, sessionId?: string) => fetch(endpoint, {
    method: "POST",
    headers: {
      ...headers,
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", ...body }),
    signal: AbortSignal.timeout(5_000),
  });
  const initialized = await post({
    id: 1,
    method: "initialize",
    params: { protocolVersion, capabilities: {}, clientInfo: { name: "lease-reload-test", version: "1" } },
  });
  const sessionId = initialized.headers.get("Mcp-Session-Id");
  await initialized.text();
  assert.equal(initialized.status, 200);
  assert.ok(sessionId);
  const notified = await post({ method: "notifications/initialized" }, sessionId);
  await notified.text();
  assert.equal(notified.status, 202);

  const stream = await fetch(endpoint, {
    headers: { ...headers, Accept: "text/event-stream", "Mcp-Session-Id": sessionId },
    signal: AbortSignal.timeout(25_000),
  });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get("content-type") ?? "", /text\/event-stream/);
  assert.ok(stream.body);
  return stream.body;
}

/** 第三版清单的会话包：open 启动一个只回显自身进程号的 Node 子进程并取得租约，use 续用，close 释放。 */
function writeSessionPackage(pkgDir: string, version: string): void {
  mkdirSync(join(pkgDir, "actions"), { recursive: true });
  writeFileSync(
    join(pkgDir, "actions", "open.mjs"),
    `export default {
  async run(_input, ctx) {
    const started = await ctx.process.start({
      requestId: "open-" + ctx.run.id,
      spec: { executable: process.execPath, args: ["-e", "process.stdin.resume(); process.stdout.write(String(process.pid))"], io: { mode: "pipe" } },
    });
    const lease = await ctx.runtime.acquireLease({ processId: started.process.id, ttl: "15m" });
    return { sessionId: lease.leaseId, processId: started.process.id };
  },
};`,
    "utf-8"
  );
  writeFileSync(
    join(pkgDir, "actions", "use.mjs"),
    `export default {
  async run(_input, ctx) {
    const info = await ctx.process.inspect(ctx.runtime.session.processId);
    const renewed = await ctx.runtime.renewLease({ ttl: "10m" });
    return { processId: info.id, state: info.state, leaseId: renewed.leaseId, version: ${JSON.stringify(version)} };
  },
};`,
    "utf-8"
  );
  writeFileSync(
    join(pkgDir, "actions", "close.mjs"),
    `export default {
  async run(_input, ctx) {
    const released = await ctx.runtime.releaseLease({ leaseId: ctx.runtime.session.leaseId });
    return { released: released.released, reason: released.reason };
  },
};`,
    "utf-8"
  );
  writeFileSync(
    join(pkgDir, "actions", "plain.mjs"),
    `export default { async run() { return { version: ${JSON.stringify(version)} }; } };`,
    "utf-8"
  );
  writeFileSync(
    join(pkgDir, "actiondock.json"),
    JSON.stringify(
      {
        schemaVersion: 3,
        id: "demo.session",
        name: "demo.session",
        version,
        execution: "required",
        actions: {
          open: { entry: "actions/open.mjs", session: "open" },
          use: { entry: "actions/use.mjs", session: "use" },
          close: { entry: "actions/close.mjs", session: "close" },
          plain: { entry: "actions/plain.mjs" },
        },
      },
      null,
      2
    ),
    "utf-8"
  );
}

afterEach(async () => {
  while (spawnedProcs.length > 0) await stop(spawnedProcs.pop()!).catch(() => {});
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("ad serve --shared 会话租约真实验收", () => {
  it("open/use/close 跨调用复用同一受管进程：租约阻止换代与空闲退出，显式重启被拒，关闭后换代生效并空闲退出", { timeout: 60_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "ad-session-accept-"));
    tempDirs.push(root);
    const home = join(root, "home");
    const pkgDir = join(root, "pkg");
    mkdirSync(home, { recursive: true });
    writeSessionPackage(pkgDir, "1.0.0");
    await linkPackage(pkgDir, home);

    const serve = spawnServe(["--shared", "--auto-idle", "600"], { cwd: root, customHome: home });
    const record = await waitForSharedAlive(home);
    const service = await connectActionDock(record.url, { token: record.token });
    const targetFor = () => buildSharedExecutionTarget({ instanceId: record.instanceId, manifest: loadProjectConfig(pkgDir), realPath: realpathSync(pkgDir) });
    const status = async () => {
      const response = await fetch(`${record.url}/_control/status`, {
        headers: { Authorization: `Bearer ${record.token}` },
        signal: AbortSignal.timeout(5_000),
      });
      return response.json();
    };
    // 延期换代时可能收到错误信封。保留最后一次状态以便诊断。
    const waitStatus = async (predicate: (current: any) => boolean, timeoutMs = 10_000) => {
      let last: unknown;
      try {
        await waitUntil(async () => {
          last = await status();
          return predicate(last);
        }, timeoutMs);
      } catch (err) {
        throw new Error(`${(err as Error).message}; last status=${JSON.stringify(last)}`, { cause: err });
      }
    };

    let notifications: ReadableStream<Uint8Array> | undefined;
    try {
      const health = await (await fetch(`${record.url}/health`, { headers: { Authorization: `Bearer ${record.token}` } })).json();
      assert.equal(readSessionLeaseCapability(health), 1, "完整装配后发布会话租约能力");

      // open：首次授权执行才加载，启动受管子进程并取得租约
      const opened = await service.execution.run("demo.session/open", {}, { sharedTarget: targetFor() });
      assert.equal(opened.ok, true, JSON.stringify(opened));
      const sessionId = (opened as any).data.sessionId as string;
      const processId = (opened as any).data.processId as string;
      const cliStatus = await runCli(["serve", "status", "--json"], { cwd: root, customHome: home });
      assert.equal(cliStatus.exitCode, 0, cliStatus.stderr);
      const held = JSON.parse(cliStatus.stdout);
      assert.equal(held.leases.active, 1);
      assert.deepEqual(held.leases.packages.map((p: any) => p.packageId), ["demo.session"]);

      // use：续用同一受管进程并可续期
      const used = await service.execution.run("demo.session/use", {}, { sessionId, sharedTarget: targetFor() });
      assert.equal(used.ok, true, JSON.stringify(used));
      assert.equal((used as any).data.processId, processId, "续用绑定原受管进程");
      assert.equal((used as any).data.state, "running");
      assert.equal((used as any).data.version, "1.0.0");

      // 发布新版本并重载：租约阻止换代，待更新状态可观测
      writeSessionPackage(pkgDir, "2.0.0");
      const reloadRes = await fetch(`${record.url}/_control/reload`, {
        method: "POST",
        headers: { Authorization: `Bearer ${record.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ packageId: "demo.session" }),
      });
      assert.equal(reloadRes.status, 200);
      const reload = await reloadRes.json();
      assert.deepEqual(reload.packages.deferred, ["demo.session"]);
      const pending = await status();
      assert.deepEqual(pending.pendingUpdates.map((p: any) => p.packageId), ["demo.session"]);
      assert.equal(pending.leases.packages[0].suspension, "package-update-pending");
      const plainNew = await service.execution.run("demo.session/plain", {}, { sharedTarget: targetFor() });
      assert.equal(plainNew.ok, false, "新清单摘要的普通调用不执行旧实现");
      assert.equal(plainNew.error.code, "ACTION_PACKAGE_VERSION_CONFLICT");

      // 调用方本地已是新版本：原会话续用经宿主校验后仍在原代次执行
      const continued = await service.execution.run("demo.session/use", {}, { sessionId, sharedTarget: targetFor() });
      assert.equal(continued.ok, true, JSON.stringify(continued));
      assert.equal((continued as any).data.processId, processId);
      assert.equal((continued as any).data.version, "1.0.0");

      // 显式重启：有租约按 STORAGE_BUSY 拒绝并列出受影响包，实例存活
      const restart = await runCli(["serve", "restart", LOCAL_SHARED_SERVER_NAME, "--json"], { cwd: root, customHome: home });
      assert.notEqual(restart.exitCode, 0);
      assert.match(`${restart.stdout}${restart.stderr}`, /demo\.session: 1 active/);
      const stillAlive = await discoverReusableServer(LOCAL_SHARED_SERVER_NAME, { customHome: home });
      assert.equal(stillAlive.alive, true);
      assert.equal(stillAlive.record.instanceId, record.instanceId, "被拒绝的重启不替换实例");

      // 没有通知流或在途调用时，租约本身也能让服务跨过空闲宽限。
      const idle = await status();
      assert.equal(idle.activeStreams, 0);
      assert.equal(idle.activeRuns, 0);
      await new Promise((r) => setTimeout(r, 1500));
      assert.equal((await discoverReusableServer(LOCAL_SHARED_SERVER_NAME, { customHome: home })).alive, true, "租约阻止空闲退出");

      // 无效会话：按不存在拒绝且不回显
      const bogus = await service.execution.run("demo.session/use", {}, { sessionId: "lease-bogus-xyz", sharedTarget: targetFor() });
      assert.equal(bogus.ok, false);
      assert.equal(bogus.error.code, "NOT_FOUND");
      assert.ok(!JSON.stringify(bogus).includes("lease-bogus-xyz"));

      // 保持真实 MCP 通知流，直到已观察到延期换代完成。
      notifications = await openMcpNotificationStream(record);
      assert.equal((await status()).activeStreams, 1);

      // close：释放租约并真实停止子进程
      const closed = await service.execution.run("demo.session/close", {}, { sessionId, sharedTarget: targetFor() });
      assert.equal(closed.ok, true, JSON.stringify(closed));
      assert.equal((closed as any).data.released, true);
      // 延期换代窗口内 status 可能短暂不带可选字段，轮询需空安全
      await waitStatus((current) => current.leases?.active === 0);

      // 租约归零后延期换代生效，新调用使用新版本
      await waitStatus((current) => current.pendingUpdates?.length === 0, 30_000);
      const upgraded = await service.execution.run("demo.session/plain", {}, { sharedTarget: targetFor() });
      assert.equal(upgraded.ok, true, JSON.stringify(upgraded));
      assert.equal((upgraded as any).data.version, "2.0.0");

      // 关闭后的会话不能续用
      const afterClose = await service.execution.run("demo.session/use", {}, { sessionId, sharedTarget: targetFor() });
      assert.equal(afterClose.ok, false);
      assert.equal(afterClose.error.code, "INVALID_STATE");
      assert.ok(!JSON.stringify(afterClose).includes(sessionId));
    } finally {
      try {
        await notifications?.cancel();
      } finally {
        await service.close();
      }
    }

    // 无租约、无在途请求后按空闲宽限自行退出，登记记录被清理
    await waitUntil(async () => (await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home })) === undefined, 10_000);
    await serve.exited;
  });
});
