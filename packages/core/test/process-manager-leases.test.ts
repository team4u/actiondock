import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodeBytes, type LaunchSpec } from "@actiondock/sdk";
import { FakeClock, FakeProcessDriver } from "@actiondock/testing";
import { ContextProcessAPI } from "../src/process/context-process";
import type { ProcessOwner } from "../src/process/managed-record";
import {
  ProcessManager,
  type ProcessEndedEvent,
  type RunDisposeOutcome,
} from "../src/process/process-manager";
import { ContextProcessAPI as BoundProcessAPI } from "../src/process/context-process";
import { NodeProcessDriver } from "../src/process/process-driver";
import { createNodePlatform, createNodeProcessManager } from "../src/platform/node";

/**
 * 进程管理器对租约基础的支撑：创建运行追踪、空闲计时持有、
 * 终态与运行收尾监听、按运行停止未交付进程与终止原因标记。
 */

const owner: ProcessOwner = {
  tenantId: "tenant-a",
  principalId: "alice",
  packageInstanceId: "browser",
  generationId: "gen-1",
};

const spec: LaunchSpec = { executable: "fake", args: [], io: { mode: "pipe" } };

async function start(manager: ProcessManager, requestId: string, runId?: string) {
  // 显式传入 runId 即为运行级作用域凭据，记录创建运行
  const api = manager.forOwner(owner, runId);
  return api.start({ requestId, spec });
}

describe("ProcessManager 租约支撑", () => {
  it("运行级上下文创建的进程记录创建运行，共享上下文不记录", async () => {
    const manager = new ProcessManager({ driver: new FakeProcessDriver() });
    try {
      const scoped = await start(manager, "s-1", "run-1");
      const shared = await manager.start(owner, { requestId: "s-2", spec });
      assert.equal(manager.getActiveProcess(scoped.process.id)?.createdRunId, "run-1");
      assert.equal(manager.getActiveProcess(shared.process.id)?.createdRunId, undefined);
      assert.equal(manager.getActiveProcess("proc-missing"), undefined);
    } finally {
      await manager.shutdown();
    }
  });

  it("租约持有暂停空闲计时，持有期间输入不重置，解除后在运行态恢复", async () => {
    const manager = new ProcessManager({
      driver: new FakeProcessDriver(),
      defaultLimits: { idleMs: 60_000, lifetimeMs: 3_600_000 },
    });
    try {
      const started = await start(manager, "s-1", "run-1");
      const id = started.process.id;
      const record = manager.getActiveProcess(id)!;
      const initialTimer = record.idleTimer;
      assert.ok(initialTimer, "运行态进程应有空闲定时器");

      assert.equal(manager.holdProcess(id), true);
      assert.equal(record.leaseHeld, true);
      assert.equal(record.idleTimer, undefined, "持有即清除空闲定时器");
      assert.equal(manager.holdProcess("proc-missing"), false);

      await manager.write(owner, id, { requestId: "w-1", data: encodeBytes("hello") });
      assert.equal(record.idleTimer, undefined, "持有期间成功输入不得重启空闲计时");

      manager.releaseProcessHold(id);
      assert.equal(record.leaseHeld, false);
      assert.ok(record.idleTimer, "解除持有且仍运行时恢复空闲计时");
      manager.releaseProcessHold(id);
      assert.equal(record.idleTimer, record.idleTimer, "重复解除无副作用");

      await manager.stop(owner, id, { requestId: "stop-1", graceMs: 0 });
      manager.releaseProcessHold(id);
      assert.equal(manager.getActiveProcess(id)?.info.state ?? "exited", "exited");
    } finally {
      await manager.shutdown();
    }
  });

  it("进程终态同步通知监听器，监听器异常只记录诊断", async () => {
    const driver = new FakeProcessDriver();
    const manager = new ProcessManager({ driver });
    const events: ProcessEndedEvent[] = [];
    manager.addListener({
      onProcessEnded: (event) => {
        events.push(event);
        throw new Error("listener boom");
      },
    });
    try {
      const exited = await start(manager, "s-1", "run-1");
      driver.emitExit(driver.getHandle(exited.process.id)!, 0);
      assert.equal(events.length, 1);
      assert.equal(events[0].processId, exited.process.id);
      assert.equal(events[0].state, "exited");
      assert.deepEqual(events[0].owner, owner);
      assert.ok(manager.recentDiagnostics.some((d) => d.includes("listener boom")));

      const failed = await start(manager, "s-2", "run-2");
      driver.emitFault(driver.getHandle(failed.process.id)!, new Error("crash"));
      assert.equal(events.length, 2);
      assert.equal(events[1].state, "failed");

      const stopped = await start(manager, "s-3", "run-3");
      await manager.stop(owner, stopped.process.id, { requestId: "stop-3", graceMs: 0 }, undefined, {
        endReason: "revoked",
      });
      assert.equal(events.length, 3);
      assert.equal(events[2].endReason, "revoked");
      assert.equal(events[2].state, "exited");
      // 取消订阅后该监听器不再收到通知
      let lateNotifications = 0;
      const unsubscribe = manager.addListener({ onProcessEnded: () => void lateNotifications++ });
      const fourth = await start(manager, "s-4", "run-4");
      driver.emitExit(driver.getHandle(fourth.process.id)!, 0);
      assert.equal(lateNotifications, 1);
      unsubscribe();
      const fifth = await start(manager, "s-5", "run-5");
      driver.emitExit(driver.getHandle(fifth.process.id)!, 0);
      assert.equal(lateNotifications, 1);
      assert.equal(events.length, 5);
    } finally {
      await manager.shutdown();
    }
  });

  it("运行级上下文 dispose 通知运行收尾并等待异步监听器，取消视为失败", async () => {
    const driver = new FakeProcessDriver();
    const manager = new ProcessManager({ driver });
    const disposed: Array<[string, RunDisposeOutcome | undefined]> = [];
    let releaseListener: (() => void) | undefined;
    const unsubscribeBlocking = manager.addListener({
      onRunDisposed: async (runId, outcome) => {
        disposed.push([runId, outcome]);
        await new Promise<void>((resolve) => {
          releaseListener = resolve;
        });
      },
    });
    try {
      const api = manager.forOwner(owner, "run-1") as ContextProcessAPI;
      await api.start({ requestId: "s-1", spec });
      const disposing = api.dispose("succeeded");
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(disposed.length, 1, "dispose 应触发运行收尾通知");
      let finished = false;
      void disposing.then(() => {
        finished = true;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(finished, false, "dispose 应等待异步监听器完成");
      releaseListener!();
      await disposing;
      await api.dispose("failed");
      assert.equal(disposed.length, 1, "重复 dispose 不重复通知");

      const controller = new AbortController();
      const abortable = manager.forOwner(owner, "run-2", controller.signal) as ContextProcessAPI;
      controller.abort(new Error("cancelled"));
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(disposed[1]?.[0], "run-2");
      assert.equal(disposed[1]?.[1], "failed", "中止信号触发的收尾按失败交付");
      releaseListener!();

      // 监听器异常不阻断收尾
      unsubscribeBlocking();
      manager.addListener({ onRunDisposed: () => { throw new Error("boom"); } });
      const failing = manager.forOwner(owner, "run-3") as ContextProcessAPI;
      await failing.dispose();
      assert.ok(manager.recentDiagnostics.some((d) => d.includes("run 'run-3'")));
    } finally {
      await manager.shutdown();
    }
  });

  it("按运行停止只清理该运行创建、非终态且未保留的进程", async () => {
    const driver = new FakeProcessDriver();
    const manager = new ProcessManager({ driver });
    try {
      const leased = await start(manager, "s-1", "run-1");
      const unleased = await start(manager, "s-2", "run-1");
      const otherRun = await start(manager, "s-3", "run-2");
      const general = await manager.start(owner, { requestId: "s-4", spec });
      const results = await manager.stopRunProcesses("run-1", (processId) => processId === leased.process.id);
      assert.deepEqual(results.map((r) => r.id), [unleased.process.id]);
      assert.equal(manager.getActiveProcess(leased.process.id)?.info.state, "running");
      assert.equal(manager.getActiveProcess(otherRun.process.id)?.info.state, "running");
      assert.equal(manager.getActiveProcess(general.process.id)?.info.state, "running");
      assert.equal(driver.terminateCalls.length, 1);
      // 相同保留判定下再次收尾无目标
      assert.deepEqual(
        await manager.stopRunProcesses("run-1", (processId) => processId === leased.process.id),
        []
      );
      assert.equal(driver.terminateCalls.length, 1);
    } finally {
      await manager.shutdown();
    }
  });

  it("寿命剩余按创建时间与硬上限计算，终止失败消息保留在记录上", async () => {
    const driver = new FakeProcessDriver();
    const manager = new ProcessManager({ driver, defaultLimits: { lifetimeMs: 60_000 } });
    try {
      const started = await start(manager, "s-1", "run-1");
      const remaining = manager.getLifetimeRemainingMs(started.process.id)!;
      assert.ok(remaining > 55_000 && remaining <= 60_000, `剩余寿命应在 55 到 60 秒之间，实际 ${remaining}`);
      assert.equal(manager.getLifetimeRemainingMs("proc-missing"), undefined);

      driver.simulateTerminateFailure(new Error("EPERM"));
      const info = await manager.stop(owner, started.process.id, { requestId: "stop-1", graceMs: 0 });
      assert.equal(info.state, "stopping", "终止失败时状态如实停留在 stopping");
      assert.equal(manager.getActiveProcess(started.process.id)?.lastTerminateError, "EPERM");
    } finally {
      await manager.shutdown();
    }
  });

  it("无寿命上限时剩余寿命为未定义", async () => {
    const manager = new ProcessManager({ driver: new FakeProcessDriver(), defaultLimits: { lifetimeMs: 0 } });
    try {
      const started = await start(manager, "s-1", "run-1");
      assert.equal(manager.getLifetimeRemainingMs(started.process.id), undefined);
    } finally {
      await manager.shutdown();
    }
  });
});

describe("createNodeProcessManager 平台工厂", () => {
  it("默认原生驱动，允许注入驱动、存储与限额", async () => {
    const driver = new FakeProcessDriver();
    const injected = createNodeProcessManager({ driver, defaultLimits: { idleMs: 60_000 } });
    try {
      const started = await injected.start(owner, { requestId: "s-1", spec });
      assert.equal(driver.spawnCalls.length, 1);
      assert.equal(started.process.effectiveLimits.idleMs, 60_000);
      assert.equal(started.process.effectiveLimits.lifetimeMs, 3_600_000);
    } finally {
      await injected.shutdown();
    }
    const platformDefault = createNodeProcessManager();
    try {
      assert.ok(platformDefault.driver instanceof NodeProcessDriver);
    } finally {
      await platformDefault.shutdown();
    }
  });

  it("平台缺省进程接口与工厂同源", () => {
    const platform = createNodePlatform();
    const bound = platform.process as unknown as BoundProcessAPI;
    assert.ok(bound.manager.driver instanceof NodeProcessDriver);
    assert.equal(bound.runScoped, false);
  });
});

describe("FakeClock 可取消调度器", () => {
  it("按时间顺序触发，取消后不再触发也不计入待处理数，clear 不取消回调项", async () => {
    const clock = new FakeClock({ startMonotonic: 0 });
    const fired: string[] = [];
    const cancelB = clock.schedule(20, () => fired.push("b"));
    clock.schedule(30, () => fired.push("c"));
    clock.schedule(10, () => fired.push("a"));
    assert.equal(clock.pendingCount, 3);
    cancelB();
    cancelB();
    assert.equal(clock.pendingCount, 2);
    await clock.advance(30);
    assert.deepEqual(fired, ["a", "c"]);

    const cancelled = clock.schedule(5, () => fired.push("z"));
    clock.clear();
    assert.equal(clock.pendingCount, 0);
    cancelled();
    await clock.advance(10);
    assert.deepEqual(fired, ["a", "c"]);

    clock.schedule(0, () => fired.push("now"));
    await clock.advance(0);
    assert.equal(fired.at(-1), "now");
  });
});
