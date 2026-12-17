import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkerPackageExecutor } from "../src/execution/worker-executor";
import {
  PackagesReloader,
  type ReloadSummary,
} from "../src/host/packages-reloader";
import { HostRuntimeRegistry } from "../src/host/runtime-registry";
import { InvocationPolicy } from "../src/invocation/policy";
import { loadProjectConfig } from "../src/project/loader";
import { linkPackage } from "../src/registry/registry";
import {
  buildSharedExecutionTarget,
  computeSourceDigest,
  type SharedExecutionAcceptance,
  type SharedExecutionRequest,
} from "../src/service/shared-target";
import type { Clock } from "../src/storage/clock";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class MutableTestClock implements Clock {
  private currentMs: number;
  constructor(initialMs = 1_700_000_000_000) {
    this.currentMs = initialMs;
  }
  now(): Date {
    return new Date(this.currentMs);
  }
  monotonic(): number {
    return this.currentMs;
  }
  async sleep(ms: number): Promise<void> {
    this.currentMs += ms;
  }
  advance(ms: number): void {
    this.currentMs += ms;
  }
}

/** 写入导入即产生副作用的动作模块，用于断言“未授权不加载”。 */
function createMarkerPackage(root: string, opts: { id: string; version: string; broken?: boolean; withPackageJson?: boolean }): {
  dir: string;
  marker: string;
} {
  const dir = join(root, ...opts.id.split("."));
  const marker = join(root, `${opts.id}.marker`);
  mkdirSync(join(dir, "actions"), { recursive: true });
  writeFileSync(
    join(dir, "actions", "run.ts"),
    opts.broken
      ? `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "imported"); export default { broken( !!!`
      : `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "imported");
export default { async run() { return { id: ${JSON.stringify(opts.id)}, v: ${JSON.stringify(opts.version)} }; } };`,
    "utf-8"
  );
  writeFileSync(
    join(dir, "actiondock.json"),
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
  if (opts.withPackageJson) {
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: opts.id, version: opts.version, dependencies: { "left-pad": "^1.3.0" } }, null, 2),
      "utf-8"
    );
  }
  return { dir, marker };
}

function createTestRegistry(): HostRuntimeRegistry {
  return new HostRuntimeRegistry({
    policy: new InvocationPolicy(),
    createInvoker: () => async () => {
      throw new Error("unused");
    },
  });
}

function bumpVersion(dir: string, version: string): void {
  const manifestPath = join(dir, "actiondock.json");
  const raw = JSON.parse(readFileSync(manifestPath, "utf-8"));
  raw.version = version;
  writeFileSync(manifestPath, JSON.stringify(raw, null, 2), "utf-8");
}

function targetFor(instanceId: string, dir: string) {
  return buildSharedExecutionTarget({
    instanceId,
    manifest: loadProjectConfig(dir),
    realPath: realpathSync(dir),
  });
}

async function acceptThrough(
  reloader: PackagesReloader,
  instanceId: string,
  request: Omit<SharedExecutionRequest, "signal">,
  onDispatch: (acceptance: SharedExecutionAcceptance) => Promise<string> = async (acceptance) => acceptance.generationId
): Promise<{ outcome: string; acceptance?: SharedExecutionAcceptance }> {
  const gate = reloader.createSharedExecutionGate(instanceId);
  let acceptance: SharedExecutionAcceptance | undefined;
  const outcome = await gate.accept(request, async (acc) => {
    acceptance = acc;
    return onDispatch(acc);
  });
  return { outcome, acceptance };
}

async function expectRejection(promise: Promise<unknown>): Promise<{ code: string; message: string; details: any; hint?: string }> {
  try {
    await promise;
  } catch (err: any) {
    assert.ok(err?.code, `expected structured error, got ${String(err)}`);
    return { code: err.code, message: err.message, details: err.details ?? {}, hint: err.hint };
  }
  throw new Error("expected rejection");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe("PackagesReloader 按需加载（lazyLoad）", () => {
  it("启动与目录查询不导入模块；多包各自首次执行才加载，并发首次调用合并为单一代次", async () => {
    const root = makeTempDir("ad-lazy-");
    const home = makeTempDir("ad-lazy-home-");
    const a = createMarkerPackage(root, { id: "pkg.lazya", version: "1.0.0" });
    const b = createMarkerPackage(root, { id: "pkg.lazyb", version: "1.0.0" });
    await linkPackage(a.dir, home);
    await linkPackage(b.dir, home);

    const registry = createTestRegistry();
    const workerExecutor = new WorkerPackageExecutor();
    const reloader = new PackagesReloader({
      scanLinkedPackages: true,
      customHome: home,
      registry,
      workerExecutor,
      reloadMode: "version",
      lazyLoad: true,
      inMemory: true,
    });
    try {
      const started = await reloader.start();
      assert.deepEqual(started.added.sort(), ["pkg.lazya", "pkg.lazyb"]);
      assert.equal(started.failed.length, 0);
      // 登记≠加载：目录可查询但没有 Worker 代次，也没有模块初始化副作用
      assert.deepEqual(reloader.listPendingPackageIds().sort(), ["pkg.lazya", "pkg.lazyb"]);
      assert.deepEqual(workerExecutor.listActivePackageIds(), []);
      assert.equal(existsSync(a.marker), false);
      assert.equal(existsSync(b.marker), false);

      const summaries = await Promise.all(
        ["pkg.lazya", "pkg.lazyb"].map((id) => registry.getRuntime(id)!.listActions())
      );
      assert.deepEqual(summaries.map((items) => items.map((i) => i.id)), [["run"], ["run"]]);
      assert.equal(existsSync(a.marker), false, "listActions 不得触发模块初始化");
      assert.equal(existsSync(b.marker), false);
      const info = await registry.getRuntime("pkg.lazyb")!.info();
      assert.equal(info.version, "1.0.0");
      assert.equal(existsSync(b.marker), false, "info 不得触发模块初始化");

      // 并发首次调用同一目标包：全部成功，只初始化一个代次
      const runtimeA = registry.getRuntime("pkg.lazya")!;
      const results = await Promise.all(
        Array.from({ length: 6 }, () => runtimeA.runAction("run", {}))
      );
      assert.ok(results.every((r) => r.ok));
      assert.deepEqual(workerExecutor.listActivePackageIds(), ["pkg.lazya"]);
      assert.equal(existsSync(a.marker), true, "首次授权执行才导入模块");
      assert.equal(existsSync(b.marker), false, "未用包保持未加载");
      assert.equal(readFileSync(a.marker, "utf-8"), "imported");
      assert.deepEqual(reloader.listPendingPackageIds(), ["pkg.lazyb"]);

      // 另一个包独立按需加载，不影响已加载包的代次
      const genA = reloader.getGenerationId("pkg.lazya");
      const resultB = await registry.getRuntime("pkg.lazyb")!.runAction("run", {});
      assert.equal(resultB.ok, true);
      assert.equal(existsSync(b.marker), true);
      assert.equal(reloader.getGenerationId("pkg.lazya"), genA);
      assert.deepEqual(reloader.listPendingPackageIds(), []);
    } finally {
      await reloader.close();
      await workerExecutor.close();
    }
  });

  it("合并的首次加载不绑定首个调用方的取消信号：首个取消只结束自身，其他并发调用照常完成", async () => {
    const root = makeTempDir("ad-lazy-cancel-");
    const home = makeTempDir("ad-lazy-cancel-home-");
    const pkg = createMarkerPackage(root, { id: "pkg.cancel", version: "1.0.0" });
    await linkPackage(pkg.dir, home);
    let releaseReadiness: (() => void) | undefined;
    const readinessGate = new Promise<void>((resolve) => {
      releaseReadiness = resolve;
    });

    const registry = createTestRegistry();
    const workerExecutor = new WorkerPackageExecutor();
    const reloader = new PackagesReloader({
      scanLinkedPackages: true,
      customHome: home,
      registry,
      workerExecutor,
      reloadMode: "version",
      lazyLoad: true,
      inMemory: true,
      checkPackageReadiness: async () => {
        await readinessGate;
      },
    });
    try {
      await reloader.start();
      const runtime = registry.getRuntime("pkg.cancel")!;
      const first = new AbortController();
      const cancelledRun = runtime.runAction("run", {}, { signal: first.signal });
      const survivingRun = runtime.runAction("run", {});
      // 首个调用方在加载途中取消，加载继续，不被其中断
      await new Promise((r) => setTimeout(r, 50));
      first.abort();
      releaseReadiness!();

      const [cancelled, survived] = await Promise.all([cancelledRun, survivingRun]);
      assert.equal(cancelled.ok, false);
      assert.equal(cancelled.error.code, "ACTION_CANCELLED");
      assert.equal(survived.ok, true, JSON.stringify(survived));
      assert.deepEqual((survived as any).data.id, "pkg.cancel");
      assert.deepEqual(workerExecutor.listActivePackageIds(), ["pkg.cancel"]);
      assert.equal(reloader.getDiagnostic("pkg.cancel"), undefined);
      assert.deepEqual(reloader.listPendingPackageIds(), []);
    } finally {
      await reloader.close();
      await workerExecutor.close();
    }
  });

  it("首次加载失败只影响该包：保留诊断、不产生模块副作用、修复后下次调用重试成功", async () => {
    const root = makeTempDir("ad-lazy-fail-");
    const home = makeTempDir("ad-lazy-fail-home-");
    const broken = createMarkerPackage(root, { id: "pkg.broken", version: "1.0.0", broken: true });
    const healthy = createMarkerPackage(root, { id: "pkg.healthy", version: "1.0.0" });
    await linkPackage(broken.dir, home);
    await linkPackage(healthy.dir, home);

    const registry = createTestRegistry();
    const workerExecutor = new WorkerPackageExecutor();
    const reloader = new PackagesReloader({
      scanLinkedPackages: true,
      customHome: home,
      registry,
      workerExecutor,
      reloadMode: "version",
      lazyLoad: true,
      inMemory: true,
    });
    try {
      await reloader.start();
      const failed = await registry.getRuntime("pkg.broken")!.runAction("run", {});
      assert.equal(failed.ok, false);
      assert.equal(failed.error.code, "ACTION_LOAD_FAILED");
      assert.equal((failed as any).error.details.packageId, "pkg.broken");
      assert.equal(reloader.getDiagnostic("pkg.broken")?.stage, "preflight");
      assert.deepEqual(reloader.listPendingPackageIds(), ["pkg.broken", "pkg.healthy"]);
      // 预检失败只影响该包：兄弟包照常按需加载
      const ok = await registry.getRuntime("pkg.healthy")!.runAction("run", {});
      assert.equal(ok.ok, true);

      writeFileSync(
        join(broken.dir, "actions", "run.ts"),
        `export default { async run() { return { id: "pkg.broken", fixed: true }; } };`,
        "utf-8"
      );
      const retried = await registry.getRuntime("pkg.broken")!.runAction("run", {});
      assert.equal(retried.ok, true, JSON.stringify(retried));
      assert.deepEqual((retried as any).data, { id: "pkg.broken", fixed: true });
      assert.equal(reloader.getDiagnostic("pkg.broken"), undefined);
      assert.deepEqual(reloader.listPendingPackageIds(), []);
    } finally {
      await reloader.close();
      await workerExecutor.close();
    }
  });

  it("已加载的按需包升级先预检新代次：失败保留旧代次与诊断，成功后切换", async () => {
    const root = makeTempDir("ad-lazy-upgrade-");
    const home = makeTempDir("ad-lazy-upgrade-home-");
    const pkg = createMarkerPackage(root, { id: "pkg.upgrade", version: "1.0.0" });
    await linkPackage(pkg.dir, home);
    const clock = new MutableTestClock();

    const registry = createTestRegistry();
    const workerExecutor = new WorkerPackageExecutor();
    const reloader = new PackagesReloader({
      scanLinkedPackages: true,
      customHome: home,
      registry,
      workerExecutor,
      reloadMode: "version",
      lazyLoad: true,
      inMemory: true,
      clock,
    });
    try {
      await reloader.start();
      assert.deepEqual(reloader.listPendingPackageIds(), ["pkg.upgrade"]);
      // 未加载的按需包版本巡检只替换静态登记，不预检、不导入模块
      bumpVersion(pkg.dir, "1.1.0");
      writeFileSync(
        join(pkg.dir, "actions", "run.ts"),
        `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(pkg.marker)}, "imported");
export default { async run() { return { id: "pkg.upgrade", v: "1.1.0" }; } };`
      );
      clock.advance(2500);
      const patrol = await reloader.checkForUpdates();
      assert.deepEqual(patrol.reloaded, ["pkg.upgrade"]);
      assert.equal(existsSync(pkg.marker), false);
      assert.deepEqual(reloader.listPendingPackageIds(), ["pkg.upgrade"]);
      assert.equal((await registry.getRuntime("pkg.upgrade")!.info()).version, "1.1.0");

      const first = await registry.getRuntime("pkg.upgrade")!.runAction("run", {});
      assert.equal((first as any).data.v, "1.1.0");
      const gen1 = reloader.getGenerationId("pkg.upgrade");

      // 已加载包升级：新实现损坏时预检失败，旧代次继续服务
      bumpVersion(pkg.dir, "2.0.0");
      writeFileSync(join(pkg.dir, "actions", "run.ts"), `export default { broken( !!!`);
      const brokenReload = await reloader.reload("pkg.upgrade");
      assert.equal(brokenReload.reloaded.length, 0);
      assert.equal(brokenReload.failed.length, 1);
      assert.equal(brokenReload.failed[0].stage, "preflight");
      assert.equal(reloader.getGenerationId("pkg.upgrade"), gen1);
      const stillOld = await registry.getRuntime("pkg.upgrade")!.runAction("run", {});
      assert.equal((stillOld as any).data.v, "1.1.0");

      writeFileSync(
        join(pkg.dir, "actions", "run.ts"),
        `export default { async run() { return { id: "pkg.upgrade", v: "2.0.0" }; } };`
      );
      const fixed = await reloader.reload("pkg.upgrade");
      assert.deepEqual(fixed.reloaded, ["pkg.upgrade"]);
      assert.notEqual(reloader.getGenerationId("pkg.upgrade"), gen1);
      const upgraded = await registry.getRuntime("pkg.upgrade")!.runAction("run", {});
      assert.equal((upgraded as any).data.v, "2.0.0");
      assert.equal(reloader.getDiagnostic("pkg.upgrade"), undefined);
    } finally {
      await reloader.close();
      await workerExecutor.close();
    }
  });

  it("依赖未就绪或存在悬空事务时在业务代码运行前拒绝，不安装、不执行用户动作", async () => {
    const root = makeTempDir("ad-lazy-deps-");
    const home = makeTempDir("ad-lazy-deps-home-");
    const deps = createMarkerPackage(root, { id: "pkg.deps", version: "1.0.0", withPackageJson: true });
    const tx = createMarkerPackage(root, { id: "pkg.tx", version: "1.0.0" });
    await linkPackage(deps.dir, home);
    await linkPackage(tx.dir, home);
    mkdirSync(join(tx.dir, ".actiondock", "transactions", "tx-1"), { recursive: true });
    writeFileSync(
      join(tx.dir, ".actiondock", "transactions", "tx-1", "transaction.json"),
      JSON.stringify({ id: "tx-1", status: "pending", createdAt: Date.now(), files: [] }),
      "utf-8"
    );

    const registry = createTestRegistry();
    const workerExecutor = new WorkerPackageExecutor();
    const reloader = new PackagesReloader({
      scanLinkedPackages: true,
      customHome: home,
      registry,
      workerExecutor,
      reloadMode: "version",
      lazyLoad: true,
      inMemory: true,
    });
    try {
      await reloader.start();
      const missing = await registry.getRuntime("pkg.deps")!.runAction("run", {});
      assert.equal(missing.ok, false);
      assert.equal(missing.error.code, "DEPENDENCIES_NOT_READY");
      const missingDetails = (missing as any).error.details;
      assert.equal(missingDetails.packageId, "pkg.deps");
      assert.equal(missingDetails.phase, "load");
      assert.match(String(missingDetails.hint), /npm install|bun install/);
      assert.equal(existsSync(deps.marker), false, "依赖未就绪不得导入模块");
      assert.equal(existsSync(join(deps.dir, "node_modules")), false, "共享路径不安装依赖");
      assert.equal(reloader.getDiagnostic("pkg.deps")?.stage, "load");

      const pending = await registry.getRuntime("pkg.tx")!.runAction("run", {});
      assert.equal(pending.ok, false);
      assert.equal(pending.error.code, "PROJECT_RECOVERY_REQUIRED");
      assert.equal((pending as any).error.details.packageId, "pkg.tx");
      assert.equal(existsSync(tx.marker), false);
      // 事务仍为待恢复：服务不代为恢复
      assert.equal(JSON.parse(readFileSync(join(tx.dir, ".actiondock", "transactions", "tx-1", "transaction.json"), "utf-8")).status, "pending");
    } finally {
      await reloader.close();
      await workerExecutor.close();
    }
  });
});

describe("PackagesReloader 共享执行校验入口", () => {
  it("实例、注册来源、版本与摘要全部核对；未通过时业务不执行，通过时固定代次受理", async () => {
    const root = makeTempDir("ad-gate-");
    const home = makeTempDir("ad-gate-home-");
    const pkg = createMarkerPackage(root, { id: "pkg.gate", version: "1.0.0" });
    const other = createMarkerPackage(root, { id: "pkg.other", version: "1.0.0" });
    await linkPackage(pkg.dir, home);
    await linkPackage(other.dir, home);

    const registry = createTestRegistry();
    const workerExecutor = new WorkerPackageExecutor();
    const reloader = new PackagesReloader({
      scanLinkedPackages: true,
      customHome: home,
      registry,
      workerExecutor,
      reloadMode: "version",
      lazyLoad: true,
      inMemory: true,
    });
    const instanceId = "inst-shared-1";
    let dispatched = 0;
    const runInDispatch = async (acceptance: SharedExecutionAcceptance) => {
      dispatched += 1;
      // dispatch 内解析到的运行时就是登记运行时，其身份代次与受理结果一致
      const runtime = registry.getRuntime("pkg.gate")!;
      assert.equal(runtime.identity.generation, acceptance.generationId);
      const result = await runtime.runAction("run", {});
      assert.equal(result.ok, true, JSON.stringify(result));
      return "done";
    };
    try {
      await reloader.start();
      const valid = targetFor(instanceId, pkg.dir);

      // 实例已替换
      const stale = await expectRejection(
        acceptThrough(reloader, instanceId, { target: { ...valid, instanceId: "inst-old" }, packageId: "pkg.gate", actionId: "run" }, runInDispatch)
      );
      assert.equal(stale.code, "SERVICE_CLOSED");
      assert.equal(stale.details.phase, "control");
      assert.equal(stale.details.requestedInstanceId, "inst-old");

      // 包标识与动作引用不符
      const mismatch = await expectRejection(
        acceptThrough(reloader, instanceId, { target: valid, packageId: "pkg.other", actionId: "run" }, runInDispatch)
      );
      assert.equal(mismatch.code, "INVALID_ARGUMENT");

      // 未登记包
      const unregistered = await expectRejection(
        acceptThrough(reloader, instanceId, { target: { ...valid, packageId: "pkg.missing" }, packageId: "pkg.missing", actionId: "run" }, runInDispatch)
      );
      assert.equal(unregistered.code, "PACKAGE_NOT_FOUND");
      assert.match(String(unregistered.hint), /ad link/);

      // 注册来源不同：摘要取自另一目录
      const wrongSource = await expectRejection(
        acceptThrough(reloader, instanceId, {
          target: { ...valid, sourceDigest: computeSourceDigest(realpathSync(other.dir)) },
          packageId: "pkg.gate",
          actionId: "run",
        }, runInDispatch)
      );
      assert.equal(wrongSource.code, "PACKAGE_ID_CONFLICT");
      assert.equal(wrongSource.details.registeredPath, undefined, "不回传服务端登记路径");
      assert.equal(wrongSource.details.registeredSourceDigest, computeSourceDigest(realpathSync(pkg.dir)));
      assert.equal(existsSync(pkg.marker), false, "校验失败不得加载或执行");
      assert.equal(dispatched, 0);

      // 不存在的动作：拒绝且不触发按包加载
      const missingAction = await expectRejection(
        acceptThrough(reloader, instanceId, { target: valid, packageId: "pkg.gate", actionId: "missing" }, runInDispatch)
      );
      assert.equal(missingAction.code, "ACTION_NOT_FOUND");
      assert.equal(missingAction.details.phase, "control");
      assert.deepEqual(workerExecutor.listActivePackageIds(), []);
      assert.equal(existsSync(pkg.marker), false);
      assert.equal(dispatched, 0);

      // 版本巡检落后：磁盘已是新版本，入口在受理前定向刷新并按新版本执行
      bumpVersion(pkg.dir, "1.2.0");
      writeFileSync(
        join(pkg.dir, "actions", "run.ts"),
        `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(pkg.marker)}, "imported");
export default { async run() { return { id: "pkg.gate", v: "1.2.0" }; } };`
      );
      const fresh = targetFor(instanceId, pkg.dir);
      assert.equal(fresh.version, "1.2.0");
      const refreshed = await acceptThrough(reloader, instanceId, { target: fresh, packageId: "pkg.gate", actionId: "run" }, runInDispatch);
      assert.equal(refreshed.outcome, "done");
      assert.equal(refreshed.acceptance?.version, "1.2.0");
      assert.equal(refreshed.acceptance?.manifestDigest, fresh.manifestDigest);
      assert.equal(refreshed.acceptance?.generationId, reloader.getGenerationId("pkg.gate"));
      assert.equal(refreshed.acceptance?.generationId, registry.getRuntime("pkg.gate")!.identity.generation);
      assert.ok(workerExecutor.getGeneration("pkg.gate"), "受理时已发布 Worker 代次");
      assert.equal(existsSync(pkg.marker), true);
      assert.deepEqual(reloader.listPendingPackageIds(), ["pkg.other"], "其他未用包保持未加载");
      assert.equal(dispatched, 1);

      // 刷新后仍不匹配：拒绝使用旧实现
      const stillStale = await expectRejection(
        acceptThrough(reloader, instanceId, {
          target: { ...fresh, manifestDigest: `sha256-${"c".repeat(64)}` },
          packageId: "pkg.gate",
          actionId: "run",
        }, runInDispatch)
      );
      assert.equal(stillStale.code, "ACTION_PACKAGE_VERSION_CONFLICT");
      assert.equal(stillStale.details.phase, "control");
      assert.deepEqual(stillStale.details.requested, { version: "1.2.0", manifestDigest: `sha256-${"c".repeat(64)}` });
      assert.deepEqual(stillStale.details.loaded, { version: "1.2.0", manifestDigest: fresh.manifestDigest });
      assert.match(String(stillStale.hint), /ad serve reload --package/);
      assert.equal(dispatched, 1);

      // 目标包清单损坏且请求摘要已落后：定向刷新失败，拒绝本次执行，不改用已加载旧实现
      writeFileSync(join(pkg.dir, "actiondock.json"), `{ invalid`, "utf-8");
      const corrupted = await expectRejection(
        acceptThrough(reloader, instanceId, { target: { ...fresh, manifestDigest: `sha256-${"d".repeat(64)}` }, packageId: "pkg.gate", actionId: "run" }, runInDispatch)
      );
      assert.equal(corrupted.code, "INVALID_JSON");
      assert.equal(corrupted.details.phase, "control");
      assert.equal(dispatched, 1);

      // 关停中拒绝受理
      await reloader.close();
      const closed = await expectRejection(
        acceptThrough(reloader, instanceId, { target: fresh, packageId: "pkg.gate", actionId: "run" }, runInDispatch)
      );
      assert.equal(closed.code, "SERVICE_CLOSED");
      assert.equal(dispatched, 1);
    } finally {
      await reloader.close();
      await workerExecutor.close();
    }
  });

  it("已加载包经共享受理定向刷新时，在途运行在旧代次上结算，新调用使用新代次", async () => {
    const root = makeTempDir("ad-gate-drain-gen-");
    const home = makeTempDir("ad-gate-drain-gen-home-");
    const pkg = createMarkerPackage(root, { id: "pkg.swap", version: "1.0.0" });
    writeFileSync(
      join(pkg.dir, "actions", "run.ts"),
      `export default { async run(_input, ctx) { await new Promise((r) => setTimeout(r, 400)); return { v: "1.0.0" }; } };`
    );
    await linkPackage(pkg.dir, home);
    const registry = createTestRegistry();
    const workerExecutor = new WorkerPackageExecutor();
    const reloader = new PackagesReloader({
      scanLinkedPackages: true,
      customHome: home,
      registry,
      workerExecutor,
      reloadMode: "version",
      lazyLoad: true,
      inMemory: true,
    });
    const instanceId = "inst-swap";
    try {
      await reloader.start();
      const first = targetFor(instanceId, pkg.dir);
      const gate = reloader.createSharedExecutionGate(instanceId);
      await gate.accept({ target: first, packageId: "pkg.swap", actionId: "run" }, async () => "loaded");
      const gen1 = reloader.getGenerationId("pkg.swap");

      // 旧代次上的长任务在途时发布新版本，并经共享受理触发定向刷新
      const inFlight = registry.getRuntime("pkg.swap")!.runAction("run", {});
      await new Promise((r) => setTimeout(r, 100));
      bumpVersion(pkg.dir, "2.0.0");
      writeFileSync(join(pkg.dir, "actions", "run.ts"), `export default { async run() { return { v: "2.0.0" }; } };`);
      const fresh = targetFor(instanceId, pkg.dir);
      const refreshed = await gate.accept({ target: fresh, packageId: "pkg.swap", actionId: "run" }, async (acceptance) => acceptance.generationId);
      assert.notEqual(refreshed, gen1);

      const settled = await inFlight;
      assert.equal(settled.ok, true, JSON.stringify(settled));
      assert.deepEqual((settled as any).data, { v: "1.0.0" }, "在途运行按原代次完成，不被刷新中止");
      const next = await registry.getRuntime("pkg.swap")!.runAction("run", {});
      assert.deepEqual((next as any).data, { v: "2.0.0" });
    } finally {
      await reloader.close();
      await workerExecutor.close();
    }
  });

  it("首次准备期间客户端取消：加载完成后在派发前以 ACTION_CANCELLED 拒绝，业务不执行", async () => {
    const root = makeTempDir("ad-gate-cancel-");
    const home = makeTempDir("ad-gate-cancel-home-");
    const pkg = createMarkerPackage(root, { id: "pkg.cancelgate", version: "1.0.0" });
    await linkPackage(pkg.dir, home);
    const controller = new AbortController();
    const registry = createTestRegistry();
    const workerExecutor = new WorkerPackageExecutor();
    const reloader = new PackagesReloader({
      scanLinkedPackages: true,
      customHome: home,
      registry,
      workerExecutor,
      reloadMode: "version",
      lazyLoad: true,
      inMemory: true,
      checkPackageReadiness: async () => {
        // 模拟准备期间客户端断开：预检不可取消，加载继续完成
        controller.abort();
      },
    });
    const gate = reloader.createSharedExecutionGate("inst-cancel");
    let dispatched = 0;
    try {
      await reloader.start();
      const target = targetFor("inst-cancel", pkg.dir);
      const rejected = await expectRejection(
        gate.accept(
          { target, packageId: "pkg.cancelgate", actionId: "run", signal: controller.signal },
          async () => {
            dispatched += 1;
            return "done";
          }
        )
      );
      assert.equal(rejected.code, "ACTION_CANCELLED");
      assert.equal(rejected.details.phase, "control");
      assert.equal(dispatched, 0);
      assert.equal(existsSync(pkg.marker), true, "预检已完成加载，但业务动作未执行");
      assert.equal(readFileSync(pkg.marker, "utf-8"), "imported");
      assert.deepEqual(reloader.listPendingPackageIds(), []);
    } finally {
      await reloader.close();
      await workerExecutor.close();
    }
  });

  it("不开启 lazyLoad 时保持启动即预检装载的既有行为", async () => {
    const root = makeTempDir("ad-eager-");
    const home = makeTempDir("ad-eager-home-");
    const pkg = createMarkerPackage(root, { id: "pkg.eager", version: "1.0.0" });
    await linkPackage(pkg.dir, home);
    const registry = createTestRegistry();
    const workerExecutor = new WorkerPackageExecutor();
    const reloader = new PackagesReloader({
      scanLinkedPackages: true,
      customHome: home,
      registry,
      workerExecutor,
      reloadMode: "version",
      inMemory: true,
    });
    try {
      const started: ReloadSummary = await reloader.start();
      assert.deepEqual(started.added, ["pkg.eager"]);
      assert.deepEqual(workerExecutor.listActivePackageIds(), ["pkg.eager"]);
      assert.equal(existsSync(pkg.marker), true);
      assert.deepEqual(reloader.listPendingPackageIds(), []);
    } finally {
      await reloader.close();
      await workerExecutor.close();
    }
  });
});

describe("共享执行入口与宿主排空协调", () => {
  it("真实宿主下共享调用经入口受理；宿主排空后入口受理被拒绝且业务不执行", async () => {
    const { createActionDockHost } = await import("../src/host/host");
    const { startActionDockServer } = await import("../src/server/server");
    const root = makeTempDir("ad-gate-drain-");
    const home = makeTempDir("ad-gate-drain-home-");
    const pkg = createMarkerPackage(root, { id: "pkg.drain", version: "1.0.0" });
    await linkPackage(pkg.dir, home);

    const workerExecutor = new WorkerPackageExecutor();
    const host = await createActionDockHost({
      autoLoadCurrentProject: false,
      scanLinkedPackages: false,
      inMemory: true,
      customHome: home,
      workerExecutor,
      loadUpstreams: false,
    });
    const reloader = new PackagesReloader({
      scanLinkedPackages: true,
      customHome: home,
      registry: host as any,
      workerExecutor,
      reloadMode: "version",
      lazyLoad: true,
      inMemory: true,
    });
    const server = await startActionDockServer({
      service: host,
      hostname: "127.0.0.1",
      port: 0,
      instanceId: "inst-drain",
      packageAllowlist: ["*"],
      sharedExecution: reloader.createSharedExecutionGate("inst-drain"),
    });
    try {
      await reloader.start();
      const target = targetFor("inst-drain", pkg.dir);
      const post = (body: unknown) =>
        fetch(`${server.url}/api/v2/packages/pkg.drain/actions/run/run`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });

      assert.equal(existsSync(pkg.marker), false, "启动与登记不加载模块");
      const ok = await post({ input: {}, sharedTarget: target });
      assert.equal(ok.status, 200);
      const okBody = await ok.json();
      assert.equal(okBody.ok, true);
      assert.equal(existsSync(pkg.marker), true);
      assert.deepEqual(reloader.listPendingPackageIds(), []);
      // 受理后的运行记录落在已核验的登记运行时上（代次与运行时身份一致）
      const record = await host.getRun(okBody.runId);
      assert.equal(record?.generationId, host.getRuntime("pkg.drain")!.identity.generation);
      assert.equal(record?.generationId, reloader.getGenerationId("pkg.drain"));

      // 宿主进入排空：路由与入口都以 SERVICE_CLOSED 拒绝，业务不再执行
      const drain = host.beginDrain();
      const draining = await post({ input: {}, sharedTarget: target });
      assert.equal(draining.status, 503);
      const drainingBody = await draining.json();
      assert.equal(drainingBody.error.code, "SERVICE_CLOSED");
      assert.equal(drainingBody.runId, "");
      void drain;
    } finally {
      await server.stop();
      await reloader.close();
      await workerExecutor.close();
    }
  });
});
