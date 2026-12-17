import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { WorkerPackageExecutor } from "../src/execution/worker-executor";
import { createActionDockHost } from "../src/host/host";
import { PackagesReloader, type LeaseSummaryView } from "../src/host/packages-reloader";
import type { HostRuntimeRegistry } from "../src/host/runtime-registry";
import { loadProjectConfig } from "../src/project/loader";
import { buildSharedExecutionTarget } from "../src/service/shared-target";
import { createFixturePackage, createTempDir, removeDir, updatePackageManifest } from "./helpers/temp-package";

async function setup(t: TestContext) {
  const root = createTempDir("ad-reloader-idle-");
  const imported = join(root, "imported.log");
  const executed = join(root, "executed.log");
  const pkgId = "test.idle";
  const writeSource = (label: string) => `
    import { appendFileSync } from "node:fs";
    appendFileSync(${JSON.stringify(imported)}, ${JSON.stringify(`${label}\n`)});
    export default { async run() {
      appendFileSync(${JSON.stringify(executed)}, ${JSON.stringify(`${label}\n`)});
      return ${JSON.stringify(label)};
    } };
  `;
  const packageRoot = createFixturePackage(join(root, "package"), {
    id: pkgId,
    linkNodeModules: false,
    actions: { run: { source: writeSource("one"), description: "one" } },
  });
  let now = 0;
  let preparing = false;
  let heldLeases: LeaseSummaryView["packages"] = [];
  let duringReadiness: (() => Promise<void>) | undefined;
  const workerExecutor = new WorkerPackageExecutor({
    onWorkerCrash: () => assert.fail("idle release must not report a Worker crash"),
  });
  let reloader: PackagesReloader;
  const host = await createActionDockHost({
    inMemory: true,
    autoLoadCurrentProject: false,
    prepareLocalPackage: async ({ identity }, { signal }) => { await reloader.prepareIdleWorker(identity, signal); },
  });
  reloader = new PackagesReloader({
    dirs: [packageRoot],
    registry: host as unknown as HostRuntimeRegistry,
    workerExecutor,
    inMemory: true,
    lazyLoad: true,
    workerIdle: { graceMs: 60_000, hasActiveRuns: () => preparing || host.activeRunsCount > 0 },
    checkPackageReadiness: async () => duringReadiness?.(),
    clock: { now: () => new Date(now), monotonic: () => now, sleep: async () => {} },
    leases: {
      summary: () => ({ packages: heldLeases }),
      suspendAcquisition: () => {},
      resumeAcquisition: () => {},
      revoke: async () => {},
    },
  });
  t.after(async () => {
    await reloader.close();
    await host.close();
    await workerExecutor.close();
    removeDir(root);
  });
  await reloader.start();
  const instanceId = "test-instance";
  const target = () => buildSharedExecutionTarget({
    instanceId,
    manifest: loadProjectConfig(packageRoot),
    realPath: realpathSync(packageRoot),
  });
  const gate = reloader.createSharedExecutionGate(instanceId);
  return {
    host, reloader, imported, executed, pkgId, target, workerExecutor, packageRoot,
    advance: (ms: number) => { now += ms; },
    prepare: (active: boolean) => { preparing = active; },
    setLeases: (leases: LeaseSummaryView["packages"]) => { heldLeases = leases; },
    setReadiness: (hook: () => Promise<void>) => { duringReadiness = hook; },
    publish(label: string) {
      updatePackageManifest(packageRoot, (manifest) => {
        manifest.version = "2.0.0";
        manifest.actions.run.description = label;
      });
      writeFileSync(join(packageRoot, "actions/run.ts"), writeSource(label));
    },
    async runShared(sharedTarget = target(), requestId?: string) {
      const ticket = await gate.accept({ packageId: pkgId, actionId: "run", target: sharedTarget },
        () => host.execution.start(`${pkgId}/run`, {}, { requestId }));
      return ticket.result!;
    },
  };
}

it("宽限内以及有任务准备、租约或租约封禁时保留线程，释放后仍可查询并按需加载", async (t) => {
  const env = await setup(t);
  const ref = `${env.pkgId}/run`;
  const first = await env.runShared();
  assert.ok(first.ok);
  const runner = env.workerExecutor.getGeneration(env.pkgId)!;
  const identity = env.host.getRuntime(env.pkgId)!.identity;
  env.advance(59_999);
  await env.reloader.reclaimIdleWorkers();
  assert.equal(runner.isWorkerAlive, true);
  env.advance(1);
  env.prepare(true);
  await env.reloader.reclaimIdleWorkers();
  assert.equal(runner.isWorkerAlive, true, "宿主准备中即使 Worker 空闲也不能释放");
  env.prepare(false);
  const scope = { packageInstanceId: identity.instanceId, generationId: identity.generation };
  for (const held of [
    { ...scope, active: 1, closing: 0 },
    { ...scope, active: 0, closing: 1 },
    { ...scope, active: 0, closing: 0, suspension: "package-update" },
  ]) {
    env.setLeases([held]);
    await env.reloader.reclaimIdleWorkers();
    assert.equal(runner.isWorkerAlive, true);
  }
  env.setLeases([]);
  await env.reloader.reclaimIdleWorkers();
  assert.equal(runner.isWorkerAlive, false);
  assert.deepEqual(env.reloader.listIdleReleasedPackageIds(), [env.pkgId]);
  assert.equal((await env.host.discovery.describeAction(ref)).description, "one");
  assert.equal((await env.host.discovery.listActions()).length, 1);
  assert.equal(readFileSync(env.imported, "utf8"), "one\n");

  // 普通宿主调用恢复同一登记，已解析的 Action 包装继续可用。
  const second = await env.host.execution.run(ref);
  assert.ok(second.ok);
  assert.equal(second.data, "one");
  assert.equal(env.host.getRuntime(env.pkgId)!.identity, identity);
  env.advance(60_000);
  await env.reloader.reclaimIdleWorkers();
  assert.equal(runner.isWorkerAlive, false);

  // 共享 gate 在同一换代队列直接恢复，且幂等回放只发生一次业务执行。
  const shared = await env.runShared(env.target(), "idle-once");
  assert.ok(shared.ok);
  assert.deepEqual(await env.runShared(env.target(), "idle-once"), shared);
  assert.equal(readFileSync(env.executed, "utf8"), "one\none\none\n");
});

it("释放期间发布新清单，拒绝旧摘要且仅获准的新请求加载新代次", async (t) => {
  const env = await setup(t);
  const oldTarget = env.target();
  assert.ok((await env.runShared(oldTarget)).ok);
  const oldIdentity = env.host.getRuntime(env.pkgId)!.identity;
  env.advance(60_000);
  await env.reloader.reclaimIdleWorkers();
  env.publish("two");
  await assert.rejects(env.runShared(oldTarget), { code: "ACTION_PACKAGE_VERSION_CONFLICT" });
  assert.equal(readFileSync(env.imported, "utf8"), "one\n");
  assert.equal(readFileSync(env.executed, "utf8"), "one\n");
  assert.equal((await env.host.discovery.describeAction(`${env.pkgId}/run`)).description, "two");
  assert.notEqual(env.host.getRuntime(env.pkgId)!.identity.generation, oldIdentity.generation);
  const fresh = await env.runShared();
  assert.ok(fresh.ok);
  assert.equal(fresh.data, "two");
  assert.equal(readFileSync(env.executed, "utf8"), "one\ntwo\n");
});

it("首次装载的准备期间清单变化，刷新静态登记并拒绝旧请求", async (t) => {
  const env = await setup(t);
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  env.setReadiness(async () => { ready.resolve(); await release.promise; });
  const current = env.runShared();
  await ready.promise;
  try {
    env.publish("two");
  } finally {
    release.resolve();
  }
  await assert.rejects(current, { code: "ACTION_PACKAGE_VERSION_CONFLICT" });
  assert.equal(existsSync(env.imported), false);
  assert.equal((await env.host.discovery.describeAction(`${env.pkgId}/run`)).description, "two");
  assert.ok((await env.runShared()).ok);
  assert.equal(readFileSync(env.executed, "utf8"), "two\n");
});


it("准备期间登记路径被重指向时拒绝加载原请求，即使清单摘要未变", async (t) => {
  const env = await setup(t);
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  env.setReadiness(async () => { ready.resolve(); await release.promise; });
  const submitted = env.runShared();
  await ready.promise;
  try {
    const movedRoot = `${env.packageRoot}-moved`;
    renameSync(env.packageRoot, movedRoot);
    symlinkSync(movedRoot, env.packageRoot, "junction");
  } finally {
    release.resolve();
  }
  await assert.rejects(submitted, { code: "PACKAGE_ID_CONFLICT" });
  assert.equal(existsSync(env.imported), false);
  assert.equal(existsSync(env.executed), false);
});
