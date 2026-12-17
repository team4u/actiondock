import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActionContext } from "@actiondock/sdk";
import type { WorkerCrashInfo } from "../src/execution/worker-executor";
import { WorkerGenerationRunner, WorkerPackageExecutor } from "../src/execution/worker-executor";
import { ActionDockError, ACTION_LOAD_FAILED, ACTION_PACKAGE_VERSION_CONFLICT, SERVICE_CLOSED } from "../src/errors";
import { createActionContext } from "../src/runtime/context";
import { SqliteRuntimeStorage } from "../src/storage/sqlite";

/**
 * 包级闲置 Worker 回收的 Worker 侧能力：
 * - 闲置识别：线程存活且在途调用与预检归零后记录闲置起点，忙碌、排水与回收期间清除；
 * - 闲置回收：无在途工作时立即释放线程，保留代次对象与登记身份，缺少重新激活守卫的代次不允许回收；
 * - 重新激活：显式唤醒按配置预检，隐式唤醒先经守卫再合并到同一在途任务；预检失败回到已回收状态；
 * - 互斥：回收进行中到达的调用不投向旧线程也不失败，有意释放不触发崩溃回调，退役后的代次不再唤醒。
 */

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface IdlePackage {
  root: string;
  importMarker: string;
  startedMarker: string;
  releaseMarker: string;
}

/** 夹具包：导入即写标记，ping 回报线程标识，slow 等待释放文件后才返回。 */
function writeIdlePackage(root: string): IdlePackage {
  const importMarker = join(root, "imported.log");
  const startedMarker = join(root, "started.log");
  const releaseMarker = join(root, "release.log");
  mkdirSync(join(root, "actions"), { recursive: true });
  const actions: Record<string, { entry: string }> = {};
  const sources: Record<string, string> = {
    ping: `
import { threadId } from "node:worker_threads";
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(importMarker)}, "imported\\n");
export default {
  async run() {
    return { threadId };
  },
};`,
    slow: `
import { appendFileSync, existsSync } from "node:fs";
export default {
  async run() {
    appendFileSync(${JSON.stringify(startedMarker)}, "started\\n");
    const deadline = Date.now() + 15000;
    while (!existsSync(${JSON.stringify(releaseMarker)})) {
      if (Date.now() > deadline) throw new Error("slow action was never released");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return { released: true };
  },
};`,
    crash: `
export default {
  async run() {
    process.exit(7);
  },
};`,
  };
  for (const [id, code] of Object.entries(sources)) {
    actions[id] = { entry: `actions/${id}.ts` };
    writeFileSync(join(root, `actions/${id}.ts`), code, "utf-8");
  }
  writeFileSync(
    join(root, "actiondock.json"),
    JSON.stringify({ id: "demo.worker.idle", name: "demo.worker.idle", version: "1.0.0", actions }, null, 2),
    "utf-8"
  );
  return { root, importMarker, startedMarker, releaseMarker };
}

function countLines(path: string): number {
  return existsSync(path) ? readFileSync(path, "utf-8").split("\n").filter(Boolean).length : 0;
}

/** 按条件轮询等待（短间隔），超时返回 false */
async function waitFor(condition: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return condition();
}

function ctx(storage: SqliteRuntimeStorage, runId: string): ActionContext {
  return createActionContext({ storage, runId });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe("Worker 代次闲置识别与回收", () => {
  it("闲置识别：预检后进入闲置，在途调用期间清除，调用结束后重新记录；忙碌时不回收", { timeout: 60000 }, async () => {
    const pkg = writeIdlePackage(makeTempDir("ad-worker-idle-"));
    const storage = new SqliteRuntimeStorage({ dbPath: ":memory:", packageId: "demo.worker.idle" });
    const runner = new WorkerGenerationRunner({
      packageId: "demo.worker.idle",
      packageRoot: pkg.root,
      beforeReactivate: async () => {},
    });
    try {
      assert.equal(runner.isIdle, false, "尚无线程时不算闲置");
      assert.equal(await runner.hibernate(), false, "尚无线程时无从回收");

      const check = await runner.preflight();
      assert.equal(check.ok, true, JSON.stringify(check));
      assert.equal(runner.isIdle, true);
      assert.equal(typeof runner.idleSince, "number");

      const slow = runner.execute("slow", {}, ctx(storage, "run-slow"));
      assert.equal(
        await waitFor(() => existsSync(pkg.startedMarker), 15000),
        true,
        "slow 动作应在 Worker 内开始执行"
      );
      assert.equal(runner.isIdle, false, "在途调用期间不是闲置");
      assert.equal(runner.idleSince, undefined);
      assert.equal(runner.activeCallsCount, 1);
      assert.equal(await runner.hibernate(), false, "有在途调用时不回收");
      assert.equal(runner.isWorkerAlive, true);

      writeFileSync(pkg.releaseMarker, "release");
      assert.deepEqual((await slow) as unknown, { released: true });
      assert.equal(runner.activeCallsCount, 0);
      assert.equal(runner.isIdle, true, "调用结束后重新进入闲置");
      assert.equal(typeof runner.idleSince, "number");
    } finally {
      await runner.terminateNow();
      storage.close();
    }
  });

  it("预检进行中不回收", { timeout: 60000 }, async () => {
    const pkg = writeIdlePackage(makeTempDir("ad-worker-idle-preflight-"));
    const runner = new WorkerGenerationRunner({
      packageId: "demo.worker.idle",
      packageRoot: pkg.root,
      beforeReactivate: async () => {},
    });
    try {
      const pending = runner.preflight();
      assert.equal(await runner.hibernate(), false, "预检未完成时不回收");
      assert.equal(runner.isWorkerAlive, true);
      assert.equal((await pending).ok, true);
    } finally {
      await runner.terminateNow();
    }
  });

  it("缺少重新激活守卫的代次不允许回收", { timeout: 60000 }, async () => {
    const pkg = writeIdlePackage(makeTempDir("ad-worker-idle-guard-"));
    const runner = new WorkerGenerationRunner({ packageId: "demo.worker.idle", packageRoot: pkg.root });
    try {
      assert.equal((await runner.preflight()).ok, true);
      assert.equal(runner.isIdle, true);
      assert.equal(await runner.hibernate(), false, "没有守卫就无法保证唤醒前复核清单，拒绝回收");
      assert.equal(runner.isHibernated, false);
      assert.equal(runner.isWorkerAlive, true);
    } finally {
      await runner.terminateNow();
    }
  });

  it("无活动时释放线程并保留代次身份，下次调用经守卫在新线程激活且模块重新导入", { timeout: 60000 }, async () => {
    const pkg = writeIdlePackage(makeTempDir("ad-worker-idle-cycle-"));
    const storage = new SqliteRuntimeStorage({ dbPath: ":memory:", packageId: "demo.worker.idle" });
    const crashes: WorkerCrashInfo[] = [];
    let guardCalls = 0;
    const runner = new WorkerGenerationRunner({
      packageId: "demo.worker.idle",
      packageRoot: pkg.root,
      generationId: "gen-idle-1",
      onWorkerCrash: (info) => crashes.push(info),
      beforeReactivate: async () => {
        guardCalls += 1;
      },
    });
    const executor = new WorkerPackageExecutor();
    try {
      const first = (await runner.execute("ping", {}, ctx(storage, "run-1"))) as { threadId: number };
      assert.equal(countLines(pkg.importMarker), 1);
      assert.equal(runner.isIdle, true);
      executor.commitGeneration(runner);

      assert.equal(await runner.hibernate(), true);
      assert.equal(runner.isHibernated, true);
      assert.equal(runner.isWorkerAlive, false, "线程已释放");
      assert.equal(runner.isIdle, false, "回收期间不算闲置");
      assert.equal(runner.idleSince, undefined);
      assert.equal(runner.isTerminated, false, "代次对象仍然可用");
      assert.equal(executor.getGeneration("demo.worker.idle"), runner, "登记身份不变");
      assert.equal(guardCalls, 0, "回收本身不触发守卫");
      assert.deepEqual(crashes, [], "有意释放不是崩溃");

      // 隐式重新激活：经守卫后在新线程执行，模块重新导入
      const second = (await runner.execute("ping", {}, ctx(storage, "run-2"))) as { threadId: number };
      assert.equal(guardCalls, 1);
      assert.notEqual(second.threadId, first.threadId, "必须在新线程执行");
      assert.equal(runner.generationId, "gen-idle-1");
      assert.equal(runner.isHibernated, false);
      assert.equal(runner.isWorkerAlive, true);
      assert.equal(runner.isIdle, true);
      assert.equal(countLines(pkg.importMarker), 2, "新线程重新导入模块");

      // 显式重新激活：守卫已由调用方完成，不再触发守卫
      assert.equal(await runner.hibernate(), true);
      await runner.reactivate({ preflight: true });
      assert.equal(guardCalls, 1, "显式重新激活不调用守卫");
      assert.equal(runner.isHibernated, false);
      assert.equal(runner.isIdle, true, "预检完成后无在途工作即进入闲置");
      const third = (await executor.execute("demo.worker.idle", "ping", {}, ctx(storage, "run-3"))) as { threadId: number };
      assert.equal(guardCalls, 1);
      assert.notEqual(third.threadId, second.threadId);
      assert.equal(countLines(pkg.importMarker), 3);
      assert.deepEqual(crashes, []);
    } finally {
      await executor.close();
      storage.close();
    }
  });

  it("回收进行中到达的调用不投向旧线程也不失败：等待守卫唤醒后在新线程执行", { timeout: 60000 }, async () => {
    const pkg = writeIdlePackage(makeTempDir("ad-worker-idle-race-"));
    const storage = new SqliteRuntimeStorage({ dbPath: ":memory:", packageId: "demo.worker.idle" });
    const crashes: WorkerCrashInfo[] = [];
    let guardCalls = 0;
    const runner = new WorkerGenerationRunner({
      packageId: "demo.worker.idle",
      packageRoot: pkg.root,
      onWorkerCrash: (info) => crashes.push(info),
      beforeReactivate: async () => {
        guardCalls += 1;
      },
    });
    try {
      const first = (await runner.execute("ping", {}, ctx(storage, "run-1"))) as { threadId: number };
      const hibernating = runner.hibernate();
      assert.equal(runner.isIdle, false, "回收标记同步生效");
      // 回收尚未完成时到达的调用：不向正在释放的线程投递，而是等待重新激活
      const duringRelease = runner.execute("ping", {}, ctx(storage, "run-2"));
      const concurrent = runner.execute("ping", {}, ctx(storage, "run-3"));
      assert.equal(await hibernating, true);
      const [second, third] = (await Promise.all([duringRelease, concurrent])) as Array<{ threadId: number }>;
      assert.notEqual(second.threadId, first.threadId);
      assert.equal(third.threadId, second.threadId, "并发调用合并到同一次唤醒");
      assert.equal(runner.isHibernated, false);
      assert.equal(runner.activeCallsCount, 0);
      assert.equal(countLines(pkg.importMarker), 2);
      assert.deepEqual(crashes, [], "有意释放不触发崩溃回调");
      assert.ok(guardCalls >= 1);
    } finally {
      await runner.terminateNow();
      storage.close();
    }
  });

  it("守卫拒绝时调用以守卫错误失败且代次保持已回收，不拉起线程；守卫放行后可重试", { timeout: 60000 }, async () => {
    const pkg = writeIdlePackage(makeTempDir("ad-worker-idle-deny-"));
    const storage = new SqliteRuntimeStorage({ dbPath: ":memory:", packageId: "demo.worker.idle" });
    let allow = false;
    const runner = new WorkerGenerationRunner({
      packageId: "demo.worker.idle",
      packageRoot: pkg.root,
      beforeReactivate: async () => {
        if (!allow) {
          throw new ActionDockError(
            ACTION_PACKAGE_VERSION_CONFLICT,
            "Package 'demo.worker.idle' changed on disk; the loaded generation was replaced, retry on the new one"
          );
        }
      },
    });
    try {
      await runner.execute("ping", {}, ctx(storage, "run-1"));
      assert.equal(await runner.hibernate(), true);

      await assert.rejects(
        () => runner.execute("ping", {}, ctx(storage, "run-2")),
        (err: unknown) => err instanceof ActionDockError && err.code === ACTION_PACKAGE_VERSION_CONFLICT
      );
      assert.equal(runner.isHibernated, true, "守卫拒绝后保持已回收");
      assert.equal(runner.isWorkerAlive, false, "守卫拒绝时不拉起线程");
      assert.equal(countLines(pkg.importMarker), 1, "未在旧身份下加载实现");
      assert.equal(runner.activeCallsCount, 0);

      // 已回收代次上直接预检也被拒绝，不能绕过守卫
      const direct = await runner.preflight();
      assert.equal(direct.ok, false);
      if (!direct.ok) assert.equal(direct.error.code, SERVICE_CLOSED);
      assert.equal(runner.isWorkerAlive, false);

      allow = true;
      const result = (await runner.execute("ping", {}, ctx(storage, "run-3"))) as { threadId: number };
      assert.equal(typeof result.threadId, "number");
      assert.equal(runner.isHibernated, false);
      assert.equal(countLines(pkg.importMarker), 2);
    } finally {
      await runner.terminateNow();
      storage.close();
    }
  });

  it("显式重新激活时预检失败回到已回收状态并透传加载错误，修复后可重试", { timeout: 60000 }, async () => {
    const pkg = writeIdlePackage(makeTempDir("ad-worker-idle-preflight-fail-"));
    const storage = new SqliteRuntimeStorage({ dbPath: ":memory:", packageId: "demo.worker.idle" });
    const crashes: WorkerCrashInfo[] = [];
    const runner = new WorkerGenerationRunner({
      packageId: "demo.worker.idle",
      packageRoot: pkg.root,
      onWorkerCrash: (info) => crashes.push(info),
      beforeReactivate: async () => {},
    });
    try {
      await runner.execute("ping", {}, ctx(storage, "run-1"));
      assert.equal(await runner.hibernate(), true);

      const brokenPath = join(pkg.root, "actions", "ping.ts");
      const original = readFileSync(brokenPath, "utf-8");
      writeFileSync(brokenPath, "export default { broken( !!!", "utf-8");
      await assert.rejects(
        () => runner.reactivate({ preflight: true }),
        (err: unknown) => err instanceof ActionDockError && err.code === ACTION_LOAD_FAILED
      );
      assert.equal(runner.isHibernated, true, "预检失败后回到已回收状态");
      assert.equal(runner.isWorkerAlive, false, "失败线程已释放");
      assert.deepEqual(crashes, [], "预检失败不是崩溃");

      writeFileSync(brokenPath, original, "utf-8");
      await runner.reactivate({ preflight: true });
      assert.equal(runner.isHibernated, false);
      const result = (await runner.execute("ping", {}, ctx(storage, "run-2"))) as { threadId: number };
      assert.equal(typeof result.threadId, "number");
    } finally {
      await runner.terminateNow();
      storage.close();
    }
  });

  it("并发执行等待唤醒预检，预检失败时两个请求都收到错误", { timeout: 20_000 }, async () => {
    const pkg = writeIdlePackage(makeTempDir("ad-worker-idle-wake-race-"));
    const storage = new SqliteRuntimeStorage({ dbPath: ":memory:", packageId: "demo.worker.idle" });
    const runner = new WorkerGenerationRunner({
      packageId: "demo.worker.idle",
      packageRoot: pkg.root,
      beforeReactivate: async () => {},
    });
    try {
      await runner.execute("ping", {}, ctx(storage, "initial"));
      assert.equal(await runner.hibernate(), true);
      writeFileSync(join(pkg.root, "actions", "slow.ts"), `
        import { existsSync, writeFileSync } from "node:fs";
        writeFileSync(${JSON.stringify(pkg.startedMarker)}, "preflight started");
        while (!existsSync(${JSON.stringify(pkg.releaseMarker)})) {
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
        throw new Error("controlled preflight failure");
      `);
      const waking = Promise.allSettled([runner.reactivate()]);
      assert.equal(await waitFor(() => existsSync(pkg.startedMarker), 5000), true);
      const calling = Promise.allSettled([runner.execute("ping", {}, ctx(storage, "concurrent"))]);
      assert.equal((await runner.preflight()).ok, false);
      assert.equal(await runner.hibernate(), false);
      assert.equal(runner.activeCallsCount, 0, "预检期间已收到的请求还未发送给线程");
      writeFileSync(pkg.releaseMarker, "release");
      for (const [outcome] of await Promise.all([waking, calling])) {
        assert.equal(outcome.status, "rejected");
        assert.match(String(outcome.reason), /controlled preflight failure/);
      }
      assert.equal(runner.isHibernated, true);
      assert.equal(runner.isWorkerAlive, false);
    } finally {
      await runner.terminateNow();
      storage.close();
    }
  });

  it("已回收代次被退役或替换后不再唤醒，调用与显式重新激活均以关闭拒绝", { timeout: 60000 }, async () => {
    const pkg = writeIdlePackage(makeTempDir("ad-worker-idle-retire-"));
    const storage = new SqliteRuntimeStorage({ dbPath: ":memory:", packageId: "demo.worker.idle" });
    const runner = new WorkerGenerationRunner({
      packageId: "demo.worker.idle",
      packageRoot: pkg.root,
      beforeReactivate: async () => {},
    });
    const executor = new WorkerPackageExecutor();
    try {
      await runner.execute("ping", {}, ctx(storage, "run-1"));
      assert.equal(await runner.hibernate(), true);
      executor.commitGeneration(runner);

      // 换代替换：已回收的旧代次随之退役，不再保留可唤醒状态
      const next = await executor.prepareGeneration({
        packageId: "demo.worker.idle",
        packageRoot: pkg.root,
        generationId: "gen-next",
        preflight: false,
        beforeReactivate: async () => {},
      });
      executor.commitGeneration(next, { drainGraceMs: 0 });
      await runner.retire({ graceMs: 0 });
      assert.equal(runner.isTerminated, true);
      assert.equal(runner.isHibernated, false);
      await assert.rejects(
        () => runner.execute("ping", {}, ctx(storage, "run-2")),
        (err: unknown) => err instanceof ActionDockError && err.code === SERVICE_CLOSED
      );
      await assert.rejects(
        () => runner.reactivate(),
        (err: unknown) => err instanceof ActionDockError && err.code === SERVICE_CLOSED
      );
      assert.equal(runner.isWorkerAlive, false);
      assert.equal(executor.getGeneration("demo.worker.idle"), next);
    } finally {
      await executor.close();
      storage.close();
    }
  });

  it("闲置线程自行退出会清除闲置起点并报告真实崩溃", { timeout: 60000 }, async () => {
    const pkg = writeIdlePackage(makeTempDir("ad-worker-idle-crash-"));
    const storage = new SqliteRuntimeStorage({ dbPath: ":memory:", packageId: "demo.worker.idle" });
    const crashes: WorkerCrashInfo[] = [];
    const runner = new WorkerGenerationRunner({
      packageId: "demo.worker.idle",
      packageRoot: pkg.root,
      onWorkerCrash: (info) => crashes.push(info),
      beforeReactivate: async () => {},
    });
    try {
      writeFileSync(join(pkg.root, "actions", "crash.ts"), `
        import { existsSync } from "node:fs";
        export default { async run() {
          setInterval(() => {
            if (existsSync(${JSON.stringify(pkg.releaseMarker)})) process.exit(7);
          }, 15).unref();
        } };
      `);
      await runner.execute("crash", {}, ctx(storage, "run-crash"));
      assert.equal(runner.isIdle, true);
      writeFileSync(pkg.releaseMarker, "exit");
      assert.equal(await waitFor(() => crashes.length === 1, 5000), true);
      assert.equal(crashes.length, 1);
      assert.equal(crashes[0].generationId, runner.generationId);
      assert.equal(runner.isWorkerAlive, false);
      assert.equal(runner.isIdle, false);
      assert.equal(await runner.hibernate(), false, "崩溃后的代次没有可回收的线程");
      assert.equal(runner.isHibernated, false, "崩溃不能伪装成闲置回收");
    } finally {
      await runner.terminateNow();
      storage.close();
    }
  });
});
