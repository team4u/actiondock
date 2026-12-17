import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunOrigin } from "@actiondock/sdk";
import { createActionDockHost, type ActionDockHost } from "../src/host";
import { PackagesReloader } from "../src/host/packages-reloader";
import { MemoryProcessDriver } from "../src/process/driver";
import { ProcessManager } from "../src/process/process-manager";
import { SessionLeaseRegistry } from "../src/process/session-leases";
import { loadProjectConfig } from "../src/project/loader";
import { linkPackage } from "../src/registry/registry";
import { startActionDockServer, type ActionDockServerInstance } from "../src/server";
import { buildSharedExecutionTarget } from "../src/service/shared-target";
import { WorkerPackageExecutor } from "../src/execution/worker-executor";

/**
 * 待换代期间的续用：租约让已加载代次延期换代，调用方本地已是新版本时，
 * 共享校验入口只在请求摘要恰为待更新版本且宿主按真实主体验证原代次上的会话后，才按已加载快照受理。
 */
describe("待换代期间的会话续用（真实宿主与租约表）", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function writePackage(dir: string, version: string, marker: string): void {
    mkdirSync(join(dir, "actions"), { recursive: true });
    writeFileSync(
      join(dir, "actions", "use.ts"),
      `import { appendFileSync } from "node:fs";
export default { async run() { appendFileSync(${JSON.stringify(marker)}, process.pid + "\\n"); return { ok: true, version: ${JSON.stringify(version)} }; } };`,
      "utf-8"
    );
    writeFileSync(join(dir, "actions", "plain.ts"), `export default { async run() { return { ok: true, version: ${JSON.stringify(version)} }; } };`, "utf-8");
    writeFileSync(
      join(dir, "actiondock.json"),
      JSON.stringify(
        {
          schemaVersion: 3,
          id: "pkg.session-pending",
          name: "pkg.session-pending",
          version,
          execution: "required",
          actions: {
            use: { entry: "actions/use.ts", session: "use" },
            plain: { entry: "actions/plain.ts" },
          },
        },
        null,
        2
      ),
      "utf-8"
    );
  }

  it("摘要为待更新版本的续用经宿主校验后在原代次执行，无效会话、任意摘要与非会话动作拒绝", async () => {
    const root = mkdtempSync(join(tmpdir(), "ad-pending-continue-"));
    tempDirs.push(root);
    const home = join(root, "home");
    const pkgDir = join(root, "pkg");
    const marker = join(root, "use.log");
    mkdirSync(home, { recursive: true });
    writePackage(pkgDir, "1.0.0", marker);
    await linkPackage(pkgDir, home);

    const processManager = new ProcessManager({ driver: new MemoryProcessDriver() });
    const leaseRegistry = new SessionLeaseRegistry({ processManager });
    const workerExecutor = new WorkerPackageExecutor();
    const host: ActionDockHost = await createActionDockHost({
      autoLoadCurrentProject: false,
      scanLinkedPackages: false,
      inMemory: true,
      persistentHost: true,
      sessionLeases: leaseRegistry,
      resolvePrincipal: (origin?: RunOrigin) => (origin?.authenticated ? "principal-a" : undefined),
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
      leases: leaseRegistry,
    });
    const instanceId = "inst-pending";
    const server: ActionDockServerInstance = await startActionDockServer({
      service: host,
      hostname: "127.0.0.1",
      port: 0,
      instanceId,
      token: "test-token",
      packageAllowlist: ["*"],
      sessionLeases: true,
      sharedExecution: reloader.createSharedExecutionGate(instanceId, {
        validateSessionContinuation: (args) => host.validateSessionContinuation(args),
      }),
    });
    const post = (path: string, body: unknown) =>
      fetch(`${server.url}/api/v2/packages/pkg.session-pending/actions/${path}`, {
        method: "POST",
        headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    try {
      await reloader.start();
      // 首次加载由普通调用触发，随后以当前运行时身份与已验证主体登记一份会话
      const plain = await post("plain/run", { input: {} });
      assert.equal(plain.status, 200);
      const identity = host.getRuntime("pkg.session-pending")!.identity;
      const owner = { tenantId: "default", principalId: "principal-a", packageInstanceId: identity.instanceId, generationId: identity.generation };
      const started = await processManager.forOwner(owner, "run-open-1").start({
        requestId: "start-1",
        spec: { executable: "fake", args: [], io: { mode: "pipe" } },
      });
      const openRuntime = leaseRegistry.forCall({ owner, viewName: "default", runId: "run-open-1", operation: "open" });
      const lease = await openRuntime.acquireLease({ processId: started.process.id, ttl: "15m" });

      // 发布新版本：租约让换代延期，服务仍运行原代次
      writePackage(pkgDir, "2.0.0", marker);
      const deferred = await reloader.reload("pkg.session-pending");
      assert.deepEqual(deferred.deferred, ["pkg.session-pending"]);
      const pendingTarget = buildSharedExecutionTarget({ instanceId, manifest: loadProjectConfig(pkgDir), realPath: pkgDir });
      assert.equal(pendingTarget.version, "2.0.0");

      // 非会话动作：即使本地已是新版本也按版本冲突拒绝，不执行旧实现
      const plainNew = await post("plain/run", { input: {}, sharedTarget: pendingTarget });
      assert.equal(plainNew.status, 409);
      assert.equal((await plainNew.json()).error.code, "ACTION_PACKAGE_VERSION_CONFLICT");

      // 无效会话：宿主前置校验按不存在拒绝，不回显标识，业务不执行
      const bogus = await post("use/run", { input: {}, sharedTarget: pendingTarget, sessionId: "lease-bogus-xyz" });
      assert.equal(bogus.status, 404);
      const bogusBody = await bogus.json();
      assert.equal(bogusBody.error.code, "NOT_FOUND");
      assert.ok(!JSON.stringify(bogusBody).includes("lease-bogus-xyz"));

      // 任意错误摘要：不是待更新版本，拒绝且不进入会话校验
      const arbitrary = await post("use/run", { input: {}, sharedTarget: { ...pendingTarget, manifestDigest: `sha256-${"f".repeat(64)}` }, sessionId: lease.leaseId });
      assert.equal(arbitrary.status, 409);
      assert.equal(existsSync(marker), false, "被拒绝的调用都不执行业务");

      // 有效续用：按原快照受理，use 在原代次执行
      const continued = await post("use/run", { input: {}, sharedTarget: pendingTarget, sessionId: lease.leaseId });
      assert.equal(continued.status, 200, await continued.clone().text());
      const continuedBody = await continued.json();
      assert.equal(continuedBody.ok, true);
      assert.equal(continuedBody.data.version, "1.0.0", "按已加载的原代次执行");
      assert.equal(readFileSync(marker, "utf-8").trim().split("\n").length, 1);
      assert.equal(reloader.listPendingUpdates().length, 1, "续用不改变待更新状态");
      assert.equal(leaseRegistry.summary().active, 1, "续用不释放租约");
    } finally {
      await server.stop();
      await reloader.close();
      await workerExecutor.close();
      await leaseRegistry.close();
      await processManager.shutdown();
    }
  });
});
