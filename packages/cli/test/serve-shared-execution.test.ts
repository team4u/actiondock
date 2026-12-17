import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connectActionDock } from "@actiondock/core";
import { loadProjectConfig } from "@actiondock/core/project";
import { linkPackage } from "@actiondock/core/registry";
import {
  buildSharedExecutionTarget,
  computeSourceDigest,
  discoverReusableServer,
  LOCAL_SHARED_SERVER_NAME,
  readSessionLeaseCapability,
  readSharedExecutionCapability,
  SHARED_EXECUTION_CAPABILITY,
} from "@actiondock/core/server";

const cliPath = resolve(import.meta.dirname, "../bin/ad.js");

interface SpawnedProc {
  proc: ChildProcess;
  exited: Promise<void>;
}

const spawnedProcs: SpawnedProc[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runCli(
  args: string[],
  options: { cwd: string; customHome: string }
): Promise<{ exitCode: number; stdout: Buffer; stderr: Buffer }> {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: options.cwd,
      env: { ...process.env, ACTIONDOCK_HOME: options.customHome, ACTIONDOCK_AUTO_INSTALL: "false" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("close", (code) =>
      resolveRun({ exitCode: code ?? 1, stdout: Buffer.concat(stdoutChunks), stderr: Buffer.concat(stderrChunks) })
    );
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
  if (entry.proc.exitCode === null && entry.proc.signalCode === null) {
    entry.proc.kill("SIGTERM");
  }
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

/** 导入即写标记文件的动作模块：用于证明“未授权不加载”。 */
function writeMarkerPackage(pkgDir: string, opts: { id: string; version: string }): { marker: string } {
  const marker = join(pkgDir, "..", `${opts.id}.marker`);
  mkdirSync(join(pkgDir, "actions"), { recursive: true });
  writeFileSync(
    join(pkgDir, "actions", "run.ts"),
    `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "imported");
export default { async run() { return { id: ${JSON.stringify(opts.id)}, version: ${JSON.stringify(opts.version)}, pid: process.pid }; } };`,
    "utf-8"
  );
  writeFileSync(
    join(pkgDir, "actiondock.json"),
    JSON.stringify(
      {
        schemaVersion: 2,
        id: opts.id,
        name: opts.id,
        version: opts.version,
        actions: { run: { entry: "actions/run.ts", description: `run ${opts.id}` } },
      },
      null,
      2
    ),
    "utf-8"
  );
  return { marker };
}

afterEach(async () => {
  while (spawnedProcs.length > 0) {
    const entry = spawnedProcs.pop()!;
    await stop(entry).catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("ad serve --shared 共享执行：能力标记、按包加载与目标校验", () => {
  it("默认数据目录的回环共享服务标记 sharedExecution:1，目录查询不加载模块，首次授权执行按包加载，来源不符拒绝", async () => {
    const home = makeTempDir("ad-shared-exec-home-");
    const root = makeTempDir("ad-shared-exec-");
    const pkgA = join(root, "pkg-a");
    const pkgB = join(root, "pkg-b");
    const markerA = writeMarkerPackage(pkgA, { id: "share.a", version: "1.0.0" }).marker;
    const markerB = writeMarkerPackage(pkgB, { id: "share.b", version: "2.0.0" }).marker;
    await linkPackage(pkgA, home);
    await linkPackage(pkgB, home);

    const serve = spawnServe(["--shared", "--auto-idle"], { cwd: root, customHome: home });
    const record = await waitForSharedAlive(home);
    assert.equal(record.instanceId.length > 0, true);

    const health = await (await fetch(`${record.url}/health`, { headers: { Authorization: `Bearer ${record.token}` } })).json();
    assert.equal(readSharedExecutionCapability(health), SHARED_EXECUTION_CAPABILITY);

    const status = JSON.parse(
      (await runCli(["serve", "status", "--json"], { cwd: root, customHome: home })).stdout.toString()
    );
    assert.equal(status.sharedExecution, SHARED_EXECUTION_CAPABILITY);
    assert.deepEqual(status.pendingPackages.sort(), ["share.a", "share.b"]);

    const service = await connectActionDock(record.url, { token: record.token });
    try {
      // 发现与契约查询：完整声明包不导入实现
      const actions = await service.discovery.listActions();
      assert.deepEqual(actions.map((a) => a.id).sort(), ["share.a/run", "share.b/run"]);
      const spec = await service.discovery.describeAction("share.b/run");
      assert.equal(spec.packageId, "share.b");
      assert.equal(existsSync(markerA), false);
      assert.equal(existsSync(markerB), false);

      const targetA = buildSharedExecutionTarget({
        instanceId: record.instanceId,
        manifest: loadProjectConfig(pkgA),
        realPath: realpathSync(pkgA),
      });

      // 来源摘要不符：拒绝，不加载、不执行
      const wrongSource = await service.execution.run("share.a/run", {}, {
        sharedTarget: { ...targetA, sourceDigest: computeSourceDigest(realpathSync(pkgB)) },
      });
      assert.equal(wrongSource.ok, false);
      assert.equal(wrongSource.error.code, "PACKAGE_ID_CONFLICT");
      assert.equal((wrongSource.error.details as any).phase, "control");
      assert.equal(existsSync(markerA), false);

      // 实例身份过期：拒绝
      const staleInstance = await service.execution.run("share.a/run", {}, {
        sharedTarget: { ...targetA, instanceId: "00000000-0000-0000-0000-000000000000" },
      });
      assert.equal(staleInstance.ok, false);
      assert.equal(staleInstance.error.code, "SERVICE_CLOSED");
      assert.equal(existsSync(markerA), false);

      // 附加字段：非法请求
      const extraField = await service.execution.run("share.a/run", {}, {
        sharedTarget: { ...targetA, packageRoot: pkgA } as any,
      });
      assert.equal(extraField.ok, false);
      assert.equal(extraField.error.code, "INVALID_ARGUMENT");

      // 首次授权执行：只加载目标包
      const runA = await service.execution.run("share.a/run", {}, { sharedTarget: targetA, requestId: "req-a-1" });
      assert.equal(runA.ok, true, JSON.stringify(runA));
      assert.equal(existsSync(markerA), true);
      assert.equal(existsSync(markerB), false, "未用包不得被加载");
      assert.equal(readFileSync(markerA, "utf-8"), "imported");

      // 异步受理同样经校验入口固定代次
      const targetB = buildSharedExecutionTarget({
        instanceId: record.instanceId,
        manifest: loadProjectConfig(pkgB),
        realPath: realpathSync(pkgB),
      });
      const ticket = await service.execution.start("share.b/run", {}, { sharedTarget: targetB, requestId: "req-b-1" });
      assert.equal(ticket.status, "running");
      const runB = await ticket.result!;
      assert.equal(runB.ok, true, JSON.stringify(runB));
      assert.equal((runB as any).data.version, "2.0.0");
      assert.equal(existsSync(markerB), true);

      const statusAfter = JSON.parse(
        (await runCli(["serve", "status", "--json"], { cwd: root, customHome: home })).stdout.toString()
      );
      assert.deepEqual(statusAfter.pendingPackages, []);
      assert.deepEqual(statusAfter.pendingUpdates, []);
      // 租约表与执行阶段运行时已装配：状态输出按包计数，发布会话租约能力；无角色动作携带会话引用在业务前被宿主拒绝
      assert.deepEqual(statusAfter.leases, { active: 0, closing: 0, packages: [] });
      const healthAfter = await (await fetch(`${record.url}/health`, { headers: { Authorization: `Bearer ${record.token}` } })).json();
      assert.equal(readSessionLeaseCapability(healthAfter), 1);
      const sessionRes = await fetch(`${record.url}/api/v2/actions/share.a/run/run`, {
        method: "POST",
        headers: { Authorization: `Bearer ${record.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ input: {}, sessionId: "lease-abc123" }),
      });
      assert.equal(sessionRes.status, 400);
      assert.equal((await sessionRes.json()).error.details.reason, "session-not-declared");

      // 普通调用不附带 sharedTarget 仍可执行（已加载包）
      const plain = await service.execution.run("share.a/run", {});
      assert.equal(plain.ok, true);
    } finally {
      await service.close();
      await stop(serve);
    }

    // 子进程登记由真实子进程完成，停止后记录被清理
    assert.equal(await discoverReusableServer(LOCAL_SHARED_SERVER_NAME, { customHome: home }).then((r) => r.alive), false);
  });

  it("自定义数据目录的共享服务不发布 sharedExecution，携带 sharedTarget 的请求按协议不支持拒绝", async () => {
    const home = makeTempDir("ad-shared-dd-home-");
    const root = makeTempDir("ad-shared-dd-");
    const pkgA = join(root, "pkg-a");
    const markerA = writeMarkerPackage(pkgA, { id: "share.dd", version: "1.0.0" }).marker;
    await linkPackage(pkgA, home);
    const dataDir = makeTempDir("ad-shared-dd-data-");

    const serve = spawnServe(["--shared", "--auto-idle", "--data-dir", dataDir], { cwd: root, customHome: home });
    const record = await waitForSharedAlive(home);
    const health = await (await fetch(`${record.url}/health`, { headers: { Authorization: `Bearer ${record.token}` } })).json();
    assert.equal(readSharedExecutionCapability(health), undefined);

    const service = await connectActionDock(record.url, { token: record.token });
    try {
      const rejected = await service.execution.run("share.dd/run", {}, {
        sharedTarget: buildSharedExecutionTarget({
          instanceId: record.instanceId,
          manifest: loadProjectConfig(pkgA),
          realPath: realpathSync(pkgA),
        }),
      });
      assert.equal(rejected.ok, false);
      assert.equal(rejected.error.code, "PROTOCOL_UNSUPPORTED");
      assert.equal((rejected.error.details as any).phase, "control");
      assert.equal(existsSync(markerA), false);
    } finally {
      await service.close();
      await stop(serve);
    }
  });
});
