import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkerPackageExecutor } from "../src/execution/worker-executor";
import {
  PackagesReloader,
  type LeaseSummaryView,
  type PackagesReloaderLeasePort,
} from "../src/host/packages-reloader";
import { HostRuntimeRegistry } from "../src/host/runtime-registry";
import { InvocationPolicy } from "../src/invocation/policy";
import { computeManifestDigest } from "../src/project/digest";
import { loadProjectConfig } from "../src/project/loader";
import { linkPackage } from "../src/registry/registry";
import { buildSharedExecutionTarget, type SharedExecutionAcceptance } from "../src/service/shared-target";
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

interface LeaseCount {
  packageInstanceId: string;
  generationId: string;
  active: number;
  closing: number;
}

/** 按换代器端口契约实现的内存租约表：只记录封禁、解除与撤销，不模拟进程。 */
class FakeLeases implements PackagesReloaderLeasePort {
  readonly counts = new Map<string, LeaseCount>();
  onChange?: () => void;
  readonly suspended: Array<{ target: { packageInstanceId: string; generationId: string }; reason: string }> = [];
  readonly resumed: Array<{ packageInstanceId: string; generationId: string }> = [];
  readonly revocations: Array<{ filter: { packageInstanceId: string; generationId?: string }; reason: string }> = [];

  summary(): LeaseSummaryView {
    return { packages: Array.from(this.counts.values()).filter((c) => c.active + c.closing > 0) };
  }
  suspendAcquisition(
    target: { packageInstanceId: string; generationId: string },
    reason: string
  ): void {
    this.suspended.push({ target: { ...target }, reason });
    this.onChange?.();
  }
  resumeAcquisition(target: { packageInstanceId: string; generationId: string }): void {
    this.resumed.push({ ...target });
    this.onChange?.();
  }
  async revoke(
    filter: { packageInstanceId: string; generationId?: string },
    reason: string
  ): Promise<unknown> {
    this.revocations.push({ filter: { ...filter }, reason });
    for (const [key, count] of this.counts) {
      if (count.packageInstanceId === filter.packageInstanceId &&
          (filter.generationId === undefined || count.generationId === filter.generationId)) {
        this.counts.delete(key);
      }
    }
    return { revoked: 1 };
  }
  hold(packageInstanceId: string, generationId: string, active = 1): void {
    this.counts.set(`${packageInstanceId}/${generationId}`, { packageInstanceId, generationId, active, closing: 0 });
  }
  release(packageInstanceId: string, generationId: string): void {
    this.counts.delete(`${packageInstanceId}/${generationId}`);
  }
}

function createMarkerPackage(root: string, opts: { id: string; version: string }): { dir: string; marker: string } {
  const dir = join(root, ...opts.id.split("."));
  const marker = join(root, `${opts.id}.marker`);
  mkdirSync(join(dir, "actions"), { recursive: true });
  writeFileSync(
    join(dir, "actions", "run.ts"),
    `export default { async run() { return { id: ${JSON.stringify(opts.id)}, v: ${JSON.stringify(opts.version)} }; } };`,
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
  return { dir, marker };
}

function publish(dir: string, opts: { id: string; version: string; broken?: boolean }): void {
  const manifestPath = join(dir, "actiondock.json");
  const raw = JSON.parse(readFileSync(manifestPath, "utf-8"));
  raw.version = opts.version;
  writeFileSync(manifestPath, JSON.stringify(raw, null, 2), "utf-8");
  writeFileSync(
    join(dir, "actions", "run.ts"),
    opts.broken
      ? `export default { broken( !!!`
      : `export default { async run() { return { id: ${JSON.stringify(opts.id)}, v: ${JSON.stringify(opts.version)} }; } };`,
    "utf-8"
  );
}

function createTestRegistry(): HostRuntimeRegistry {
  return new HostRuntimeRegistry({
    policy: new InvocationPolicy(),
    createInvoker: () => async () => {
      throw new Error("unused");
    },
  });
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5000, intervalMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error("Condition not met within timeout");
}

async function expectRejection(promise: Promise<unknown>): Promise<{ code: string; message: string; details: any; hint?: string }> {
  try {
    await promise;
  } catch (err: any) {
    return { code: err.code, message: err.message, details: err.details ?? {}, hint: err.hint };
  }
  throw new Error("expected rejection");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("PackagesReloader 租约生命周期", () => {
  it("有效租约让已加载代次延期换代：封禁新增、仍按旧清单服务，租约归零后自动换代并撤销退役代次", async () => {
    const root = makeTempDir("ad-lease-defer-");
    const home = makeTempDir("ad-lease-defer-home-");
    const pkg = createMarkerPackage(root, { id: "pkg.hold", version: "1.0.0" });
    await linkPackage(pkg.dir, home);
    const leases = new FakeLeases();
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
      leases,
    });
    const instanceId = "inst-hold";
    try {
      await reloader.start();
      const runtime = registry.getRuntime("pkg.hold")!;
      const first = await runtime.runAction("run", {});
      assert.equal((first as any).data.v, "1.0.0");
      const identity = {
        packageInstanceId: runtime.identity.instanceId,
        generationId: reloader.getGenerationId("pkg.hold")!,
      };
      const loadedTarget = buildSharedExecutionTarget({
        instanceId,
        manifest: loadProjectConfig(pkg.dir),
        realPath: pkg.dir,
      });
      leases.hold(identity.packageInstanceId, identity.generationId, 2);

      // 发布新版本：有租约，换代延期
      publish(pkg.dir, { id: "pkg.hold", version: "2.0.0" });
      const freshManifest = loadProjectConfig(pkg.dir);
      const deferred = await reloader.reload("pkg.hold");
      assert.deepEqual(deferred.deferred, ["pkg.hold"]);
      assert.deepEqual(deferred.reloaded, []);
      assert.deepEqual(deferred.failed, []);
      assert.equal(reloader.getGenerationId("pkg.hold"), identity.generationId, "活跃代次未被替换");
      assert.equal(leases.suspended.at(-1)?.reason, "package-update-pending");
      assert.deepEqual(leases.suspended.at(-1)?.target, identity);
      assert.deepEqual(reloader.listPendingUpdates(), [
        { packageId: "pkg.hold", version: "2.0.0", manifestDigest: computeManifestDigest(freshManifest) },
      ]);
      const stillOld = await registry.getRuntime("pkg.hold")!.runAction("run", {});
      assert.equal((stillOld as any).data.v, "1.0.0");

      // 待换代期间：新清单摘要的共享调用拒绝执行旧实现，并带待更新信息
      const gate = reloader.createSharedExecutionGate(instanceId);
      let dispatched = 0;
      const dispatch = async (_acceptance: SharedExecutionAcceptance) => {
        dispatched += 1;
        return "done";
      };
      const freshTarget = buildSharedExecutionTarget({ instanceId, manifest: freshManifest, realPath: pkg.dir });
      const rejected = await expectRejection(
        gate.accept({ target: freshTarget, packageId: "pkg.hold", actionId: "run" }, dispatch)
      );
      assert.equal(rejected.code, "ACTION_PACKAGE_VERSION_CONFLICT");
      assert.equal(rejected.details.pendingUpdate.version, "2.0.0");
      assert.match(String(rejected.hint), /waiting for the active sessions/);
      assert.equal(dispatched, 0);

      // 与当前代次清单一致的调用（会话续用的目标校验）照常受理，会话归属由宿主另行校验
      const continued = await gate.accept(
        { target: loadedTarget, packageId: "pkg.hold", actionId: "run" },
        dispatch
      );
      assert.equal(continued, "done");
      assert.equal(dispatched, 1);

      // 租约归零：复核后自动换代
      leases.release(identity.packageInstanceId, identity.generationId);
      reloader.onLeasesSettled(leases.summary());
      await waitUntil(() => reloader.getGenerationId("pkg.hold") !== identity.generationId);
      await waitUntil(() => reloader.listPendingUpdates().length === 0);
      const upgraded = await registry.getRuntime("pkg.hold")!.runAction("run", {});
      assert.equal((upgraded as any).data.v, "2.0.0");
      assert.ok(
        leases.revocations.some(
          (r) => r.reason === "generation-retired" &&
            r.filter.packageInstanceId === identity.packageInstanceId &&
            r.filter.generationId === identity.generationId
        ),
        "换代替换后撤销退役代次"
      );
      assert.ok(
        leases.resumed.some((r) => r.packageInstanceId === identity.packageInstanceId && r.generationId === identity.generationId),
        "换代后解除对退役代次的封禁"
      );
    } finally {
      await reloader.close();
      await workerExecutor.close();
    }
  });

  it("无租约换代在预检前封禁：失败解除封禁并保留旧代次，成功后撤销退役代次", async () => {
    const root = makeTempDir("ad-lease-swap-");
    const home = makeTempDir("ad-lease-swap-home-");
    const pkg = createMarkerPackage(root, { id: "pkg.swap", version: "1.0.0" });
    await linkPackage(pkg.dir, home);
    const leases = new FakeLeases();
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
      leases,
    });
    try {
      await reloader.start();
      const runtime = registry.getRuntime("pkg.swap")!;
      await runtime.runAction("run", {});
      const identity = { packageInstanceId: runtime.identity.instanceId, generationId: reloader.getGenerationId("pkg.swap")! };

      publish(pkg.dir, { id: "pkg.swap", version: "2.0.0", broken: true });
      const failed = await reloader.reload("pkg.swap");
      assert.equal(failed.failed.length, 1);
      assert.equal(leases.suspended.at(-1)?.reason, "package-update");
      assert.deepEqual(leases.resumed.at(-1), identity, "预检失败后解除封禁");
      assert.equal(reloader.getGenerationId("pkg.swap"), identity.generationId);
      assert.equal(leases.revocations.length, 0, "未换代替换不撤销租约");

      publish(pkg.dir, { id: "pkg.swap", version: "2.0.0" });
      const swapped = await reloader.reload("pkg.swap");
      assert.deepEqual(swapped.reloaded, ["pkg.swap"]);
      assert.notEqual(reloader.getGenerationId("pkg.swap"), identity.generationId);
      assert.deepEqual(leases.revocations.at(-1), { filter: identity, reason: "generation-retired" });
      assert.deepEqual(leases.resumed.at(-1), identity);
      assert.deepEqual(reloader.listPendingUpdates(), []);
    } finally {
      await reloader.close();
      await workerExecutor.close();
    }
  });

  it("包移除立即封禁并撤销租约，再排水关闭 Worker 与运行时", async () => {
    const root = makeTempDir("ad-lease-remove-");
    const home = makeTempDir("ad-lease-remove-home-");
    const pkg = createMarkerPackage(root, { id: "pkg.remove", version: "1.0.0" });
    await linkPackage(pkg.dir, home);
    const leases = new FakeLeases();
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
      leases,
    });
    try {
      await reloader.start();
      const runtime = registry.getRuntime("pkg.remove")!;
      await runtime.runAction("run", {});
      const identity = { packageInstanceId: runtime.identity.instanceId, generationId: reloader.getGenerationId("pkg.remove")! };
      leases.hold(identity.packageInstanceId, identity.generationId, 1);

      rmSync(join(pkg.dir, "actiondock.json"));
      const summary = await reloader.reload("pkg.remove");
      assert.deepEqual(summary.removed, ["pkg.remove"]);
      assert.equal(leases.suspended.at(-1)?.reason, "package-removed");
      assert.deepEqual(leases.revocations.at(-1), { filter: identity, reason: "package-removed" });
      assert.equal(leases.counts.size, 0, "移除后租约全部撤销");
      assert.equal(registry.hasRuntime("pkg.remove"), false);
      assert.deepEqual(workerExecutor.listActivePackageIds(), []);
      assert.deepEqual(reloader.listPendingUpdates(), []);
    } finally {
      await reloader.close();
      await workerExecutor.close();
    }
  });

  it("Worker 崩溃按当前运行时身份撤销租约（按需加载的 Worker 代次与登记身份不同）", async () => {
    const root = makeTempDir("ad-lease-crash-");
    const home = makeTempDir("ad-lease-crash-home-");
    const pkg = createMarkerPackage(root, { id: "pkg.crash", version: "1.0.0" });
    await linkPackage(pkg.dir, home);
    const leases = new FakeLeases();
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
      leases,
    });
    try {
      await reloader.start();
      await registry.getRuntime("pkg.crash")!.runAction("run", {});
      const runtime = registry.getRuntime("pkg.crash")!;
      const workerGenerationId = workerExecutor.getGeneration("pkg.crash")!.generationId;
      assert.notEqual(workerGenerationId, reloader.getGenerationId("pkg.crash"), "懒加载包的 Worker 代次与登记身份不同");
      const identity = { packageInstanceId: runtime.identity.instanceId, generationId: reloader.getGenerationId("pkg.crash")! };
      leases.hold(identity.packageInstanceId, identity.generationId, 1);

      await reloader.revokeLeasesForWorkerCrash({ packageId: "pkg.crash", generationId: workerGenerationId });
      assert.deepEqual(leases.revocations, [{ filter: identity, reason: "worker-crashed" }]);
      assert.equal(leases.counts.size, 0);

      // 非当前 Worker 代次或未加载包不撤销
      await reloader.revokeLeasesForWorkerCrash({ packageId: "pkg.crash", generationId: "gen-stale" });
      assert.equal(leases.revocations.length, 1);
    } finally {
      await reloader.close();
      await workerExecutor.close();
    }
  });

  it("租约归零只重试一次，预检失败后保留诊断并等待显式重载或新清单", async () => {
    const root = makeTempDir("ad-lease-retry-");
    const home = makeTempDir("ad-lease-retry-home-");
    const pkg = createMarkerPackage(root, { id: "pkg.retry", version: "1.0.0" });
    await linkPackage(pkg.dir, home);
    const leases = new FakeLeases();
    const registry = createTestRegistry();
    const workerExecutor = new WorkerPackageExecutor();
    const clock = new MutableTestClock();
    let failures = 0;
    const reloader = new PackagesReloader({
      scanLinkedPackages: true,
      customHome: home,
      registry,
      workerExecutor,
      reloadMode: "version",
      lazyLoad: true,
      inMemory: true,
      leases,
      clock,
      onError: () => { failures += 1; },
    });
    leases.onChange = () => reloader.onLeasesSettled(leases.summary());
    try {
      await reloader.start();
      const runtime = registry.getRuntime("pkg.retry")!;
      await runtime.runAction("run", {});
      const identity = { packageInstanceId: runtime.identity.instanceId, generationId: reloader.getGenerationId("pkg.retry")! };
      leases.hold(identity.packageInstanceId, identity.generationId, 1);

      // 新版本损坏且有租约：延期；租约归零后的重试预检失败，仍不换代替换
      publish(pkg.dir, { id: "pkg.retry", version: "2.0.0", broken: true });
      const deferred = await reloader.reload("pkg.retry");
      assert.deepEqual(deferred.deferred, ["pkg.retry"]);
      leases.release(identity.packageInstanceId, identity.generationId);
      const resumedBefore = leases.resumed.length;
      reloader.onLeasesSettled(leases.summary());
      reloader.onLeasesSettled(leases.summary());
      await waitUntil(() => reloader.getDiagnostics().some((d) => d.packageId === "pkg.retry" && d.stage === "preflight"));

      // 通知、版本巡检和同一失败清单的共享调用都不应再次触发预检。
      clock.advance(60_000);
      const unchanged = await reloader.checkForUpdates();
      assert.deepEqual(unchanged.failed.map((diagnostic) => diagnostic.packageId), ["pkg.retry"]);
      const instanceId = "inst-retry";
      const target = buildSharedExecutionTarget({ instanceId, manifest: loadProjectConfig(pkg.dir), realPath: pkg.dir });
      const rejected = await expectRejection(reloader.createSharedExecutionGate(instanceId).accept(
        { target, packageId: "pkg.retry", actionId: "run" },
        async () => assert.fail("failed update must not dispatch")
      ));
      assert.equal(rejected.code, "ACTION_PACKAGE_VERSION_CONFLICT");
      assert.match(rejected.hint ?? "", /failed to load/);
      assert.equal(failures, 1);
      assert.equal(reloader.getGenerationId("pkg.retry"), identity.generationId, "预检失败不换代替换");
      assert.equal(reloader.listPendingUpdates().length, 1, "待更新记录保留");
      assert.equal(leases.suspended.at(-1)?.reason, "package-update-pending", "失败后仍封禁新增租约");
      assert.equal(leases.resumed.length, resumedBefore, "失败后不解除封禁");
      const stillOld = await registry.getRuntime("pkg.retry")!.runAction("run", {});
      assert.equal((stillOld as any).data.v, "1.0.0");

      // 新清单允许巡检再试一次，即使新版本仍然损坏。
      publish(pkg.dir, { id: "pkg.retry", version: "3.0.0", broken: true });
      clock.advance(60_000);
      const changed = await reloader.checkForUpdates();
      assert.deepEqual(changed.failed.map((diagnostic) => diagnostic.packageId), ["pkg.retry"]);
      assert.equal(failures, 2);
      assert.equal(reloader.listPendingUpdates()[0]?.version, "3.0.0");

      // 只修动作源码后显式重载，成功时切换代次并解除对退役代次的封禁。
      publish(pkg.dir, { id: "pkg.retry", version: "3.0.0" });
      const fixed = await reloader.reload("pkg.retry");
      assert.deepEqual(fixed.reloaded, ["pkg.retry"]);
      assert.notEqual(reloader.getGenerationId("pkg.retry"), identity.generationId);
      assert.deepEqual(reloader.listPendingUpdates(), []);
      assert.deepEqual(leases.resumed.at(-1), identity);
    } finally {
      await reloader.close();
      await workerExecutor.close();
    }
  });

  it("待换代期间：请求摘要恰为待更新版本的续用经宿主前置校验后按已加载快照受理，其余仍按版本冲突拒绝", async () => {
    const root = makeTempDir("ad-lease-continue-");
    const home = makeTempDir("ad-lease-continue-home-");
    const pkg = createMarkerPackage(root, { id: "pkg.continue", version: "1.0.0" });
    await linkPackage(pkg.dir, home);
    const leases = new FakeLeases();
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
      leases,
    });
    const instanceId = "inst-continue";
    try {
      await reloader.start();
      const runtime = registry.getRuntime("pkg.continue")!;
      await runtime.runAction("run", {});
      const identity = { packageInstanceId: runtime.identity.instanceId, generationId: reloader.getGenerationId("pkg.continue")! };
      const loadedTarget = buildSharedExecutionTarget({ instanceId, manifest: loadProjectConfig(pkg.dir), realPath: pkg.dir });
      leases.hold(identity.packageInstanceId, identity.generationId, 1);

      publish(pkg.dir, { id: "pkg.continue", version: "2.0.0" });
      const deferred = await reloader.reload("pkg.continue");
      assert.deepEqual(deferred.deferred, ["pkg.continue"]);
      const pendingTarget = buildSharedExecutionTarget({ instanceId, manifest: loadProjectConfig(pkg.dir), realPath: pkg.dir });
      assert.equal(reloader.listPendingUpdates()[0]?.manifestDigest, pendingTarget.manifestDigest);

      const prechecks: unknown[] = [];
      let rejectNext: Error | undefined;
      const origin = { channel: "http" as const, viewName: "default", authenticated: true };
      const gate = reloader.createSharedExecutionGate(instanceId, {
        validateSessionContinuation: (args) => {
          prechecks.push(args);
          if (rejectNext) throw rejectNext;
        },
      });
      let dispatched = 0;
      const dispatch = async (acceptance: SharedExecutionAcceptance) => {
        dispatched += 1;
        return `${acceptance.version}:${acceptance.generationId}`;
      };

      // 非会话动作：sessionId 自述缺失，仍按版本冲突拒绝
      const plain = await expectRejection(gate.accept({ target: pendingTarget, packageId: "pkg.continue", actionId: "run" }, dispatch));
      assert.equal(plain.code, "ACTION_PACKAGE_VERSION_CONFLICT");
      assert.equal(prechecks.length, 0);

      // 任意错误摘要：不是待更新版本，拒绝且不进入前置校验
      const arbitrary = await expectRejection(
        gate.accept({ target: { ...pendingTarget, manifestDigest: `sha256-${"e".repeat(64)}` }, packageId: "pkg.continue", actionId: "run", sessionId: "lease-1" }, dispatch)
      );
      assert.equal(arbitrary.code, "ACTION_PACKAGE_VERSION_CONFLICT");
      assert.equal(prechecks.length, 0);

      // 无效会话：宿主前置校验拒绝，业务不受理
      rejectNext = new Error("session rejected by host");
      const invalid = await expectRejection(
        gate.accept({ target: pendingTarget, packageId: "pkg.continue", actionId: "run", sessionId: "lease-stale", origin }, dispatch)
      );
      assert.equal(invalid.message, "session rejected by host");
      assert.equal(prechecks.length, 1);
      assert.deepEqual(prechecks[0], { sessionId: "lease-stale", packageId: "pkg.continue", actionId: "run", origin });

      // 有效续用：按已加载快照受理，代次与版本都是原代次，租约仍在、未换代替换
      rejectNext = undefined;
      const accepted = await gate.accept(
        { target: pendingTarget, packageId: "pkg.continue", actionId: "run", sessionId: "lease-1", origin },
        dispatch
      );
      assert.equal(accepted, `1.0.0:${identity.generationId}`);
      assert.equal(dispatched, 1);
      assert.equal(reloader.getGenerationId("pkg.continue"), identity.generationId);
      assert.equal(reloader.listPendingUpdates().length, 1);

      // 未提供前置校验的入口不能因 sessionId 放行
      const bareGate = reloader.createSharedExecutionGate(instanceId);
      await assert.rejects(
        bareGate.accept({ target: pendingTarget, packageId: "pkg.continue", actionId: "run", sessionId: "lease-1", origin }, dispatch),
        (err: any) => err.code === "ACTION_PACKAGE_VERSION_CONFLICT"
      );
      assert.equal(dispatched, 1);

      // 与已加载版本一致的普通调用不受影响
      const sameLoaded = await bareGate.accept({ target: loadedTarget, packageId: "pkg.continue", actionId: "run" }, dispatch);
      assert.equal(sameLoaded, `1.0.0:${identity.generationId}`);
    } finally {
      await reloader.close();
      await workerExecutor.close();
    }
  });

  it("续用必须已有活动代次：未首次加载的包不为会话引用触发加载", async () => {
    const root = makeTempDir("ad-lease-resume-");
    const home = makeTempDir("ad-lease-resume-home-");
    const pkg = createMarkerPackage(root, { id: "pkg.resume", version: "1.0.0" });
    await linkPackage(pkg.dir, home);
    const leases = new FakeLeases();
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
      leases,
    });
    const instanceId = "inst-resume";
    try {
      await reloader.start();
      const target = buildSharedExecutionTarget({ instanceId, manifest: loadProjectConfig(pkg.dir), realPath: pkg.dir });
      const gate = reloader.createSharedExecutionGate(instanceId);
      let dispatched = 0;
      const rejected = await expectRejection(
        gate.accept(
          { target, packageId: "pkg.resume", actionId: "run", sessionId: "lease-stale" },
          async () => {
            dispatched += 1;
            return "done";
          }
        )
      );
      assert.equal(rejected.code, "NOT_FOUND");
      assert.equal(rejected.details.reason, "generation-not-active");
      assert.equal(rejected.details.phase, "control");
      assert.equal(dispatched, 0);
      assert.deepEqual(workerExecutor.listActivePackageIds(), [], "续用不触发按包加载");
      assert.deepEqual(reloader.listPendingPackageIds(), ["pkg.resume"]);
      assert.equal(existsSync(pkg.marker), false);

      // 已加载的包按当前清单受理续用路径，会话归属交由宿主校验
      await registry.getRuntime("pkg.resume")!.runAction("run", {});
      const accepted = await gate.accept(
        { target, packageId: "pkg.resume", actionId: "run", sessionId: "lease-stale" },
        async () => {
          dispatched += 1;
          return "done";
        }
      );
      assert.equal(accepted, "done");
      assert.equal(dispatched, 1);
    } finally {
      await reloader.close();
      await workerExecutor.close();
    }
  });

  it("磁盘清单回到已加载版本时清除待更新记录并解除封禁", async () => {
    const root = makeTempDir("ad-lease-revert-");
    const home = makeTempDir("ad-lease-revert-home-");
    const pkg = createMarkerPackage(root, { id: "pkg.revert", version: "1.0.0" });
    await linkPackage(pkg.dir, home);
    const clock = new MutableTestClock();
    const leases = new FakeLeases();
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
      leases,
      clock,
    });
    try {
      await reloader.start();
      const runtime = registry.getRuntime("pkg.revert")!;
      await runtime.runAction("run", {});
      const identity = { packageInstanceId: runtime.identity.instanceId, generationId: reloader.getGenerationId("pkg.revert")! };
      leases.hold(identity.packageInstanceId, identity.generationId, 1);

      publish(pkg.dir, { id: "pkg.revert", version: "2.0.0" });
      clock.advance(2500);
      const deferred = await reloader.checkForUpdates();
      assert.deepEqual(deferred.deferred, ["pkg.revert"]);
      assert.equal(reloader.listPendingUpdates().length, 1);

      // 回滚磁盘到已加载版本：巡检发现无变化，撤销待更新记录并解除封禁
      publish(pkg.dir, { id: "pkg.revert", version: "1.0.0" });
      clock.advance(2500);
      const reverted = await reloader.checkForUpdates();
      assert.deepEqual(reverted.reloaded, []);
      assert.deepEqual(reverted.deferred, []);
      assert.equal(reloader.listPendingUpdates().length, 0);
      assert.deepEqual(leases.resumed.at(-1), identity);
      // 租约仍在：不会误触发换代替换
      assert.equal(reloader.getGenerationId("pkg.revert"), identity.generationId);
    } finally {
      await reloader.close();
      await workerExecutor.close();
    }
  });
});
