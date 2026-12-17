import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createLeaseTestHarness, FakeClock, type LeaseTestHarness } from "@actiondock/testing";
import type { ProcessOwner } from "../src/process/managed-record";
import { ContextProcessAPI } from "../src/process/context-process";
import { ProcessManager } from "../src/process/process-manager";
import { MemoryProcessDriver } from "../src/process/driver";
import { SessionLeaseRegistry } from "../src/process/session-leases";
import {
  ACCESS_DENIED,
  INVALID_ARGUMENT,
  INVALID_STATE,
  NOT_FOUND,
  QUOTA_EXCEEDED,
  SERVICE_CLOSED,
  type ActionDockError,
} from "../src/errors";

/**
 * 跨调用受管进程租约：持有跨过空闲宽限、身份验明、一次性清理、
 * 寿命截断、有界等待、停止失败诊断、撤销挂钩与运行收尾补偿。
 */

const alice: ProcessOwner = {
  tenantId: "tenant-a",
  principalId: "alice",
  packageInstanceId: "browser",
  generationId: "gen-1",
};
const bob: ProcessOwner = { ...alice, principalId: "bob" };
const otherPackage: ProcessOwner = { ...alice, packageInstanceId: "db", generationId: "gen-db" };
const retiredGeneration: ProcessOwner = { ...alice, generationId: "gen-0" };

const MINUTE = 60_000;

async function openSession(
  h: LeaseTestHarness,
  owner: ProcessOwner,
  options: { runId?: string; ttl?: string; viewName?: string } = {}
) {
  const runId = options.runId ?? "run-open";
  const started = await h.startProcess(owner, runId);
  const identity = { ...h.identity(owner, runId, "open"), viewName: options.viewName ?? "default" };
  const runtime = h.registry.forCall(identity);
  const lease = await runtime.acquireLease({
    processId: started.process.id,
    ttl: options.ttl ?? "15m",
  });
  return { started, runtime, lease, identity };
}

async function expectError(
  fn: () => unknown | Promise<unknown>,
  code: string,
  reason?: string
): Promise<ActionDockError> {
  try {
    await fn();
  } catch (err) {
    const error = err as ActionDockError;
    assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
    if (reason !== undefined) {
      assert.equal((error.details as Record<string, unknown>)?.reason, reason, error.message);
    }
    return error;
  }
  throw new Error(`expected error ${code} but call succeeded`);
}

/** 进程状态：内存记录被终态驱逐后回退到持久化快照。 */
async function processState(h: LeaseTestHarness, owner: ProcessOwner, processId: string): Promise<string> {
  const active = h.processManager.getActiveProcess(processId);
  return active?.info.state ?? (await h.processManager.inspect(owner, processId)).state;
}

/** 以事件循环检查点等待条件成立，不依赖真实计时。 */
async function eventually(condition: () => boolean, label: string): Promise<void> {
  for (let round = 0; round < 2000; round++) {
    if (condition()) {
      return;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`condition not met: ${label}`);
}

describe("SessionLeaseRegistry 租约持有与到期", () => {
  it("租约持有期间暂停空闲计时，超过空闲宽限仍可续用", async () => {
    const changes: Array<{ active: number; closing: number }> = [];
    const h = createLeaseTestHarness({
      defaultLimits: { idleMs: MINUTE, lifetimeMs: 60 * MINUTE },
      registry: { onChange: (summary) => changes.push({ active: summary.active, closing: summary.closing }) },
    });
    try {
      const { started, lease } = await openSession(h, alice, { ttl: "15m" });
      const record = h.processManager.getActiveProcess(started.process.id)!;
      assert.equal(record.leaseHeld, true);
      assert.equal(record.idleTimer, undefined, "持有期间不得保留空闲定时器");
      assert.equal(changes.at(-1)?.active, 1);

      // 推进五分钟，远超 60 秒空闲宽限，但未到 15 分钟租期
      await h.clock.advance(5 * MINUTE);
      assert.equal(await processState(h, alice, started.process.id), "running");
      assert.equal(h.registry.isActive(lease.leaseId), true);

      const use = h.registry.beginUse(lease.leaseId, { owner: alice, viewName: "default", runId: "run-use" });
      assert.equal(use.processId, started.process.id);
      assert.equal(h.registry.summary().active, 1);

      const runtime = h.registry.forCall(h.identity(alice, "run-close", "close", use));
      const result = await runtime.releaseLease({ leaseId: lease.leaseId, graceMs: 0 });
      assert.equal(result.released, true);
      assert.equal(result.reason, "released");
      assert.equal(await processState(h, alice, started.process.id), "exited");
      assert.equal(h.driver.terminateCalls.length, 1, "释放只停止一次");
      assert.deepEqual(changes.at(-1), { active: 0, closing: 0 });
    } finally {
      await h.close();
    }
  });

  it("租期到期自动清理一次，过期后不可续期也不可续用", async () => {
    const h = createLeaseTestHarness();
    try {
      const { lease, runtime } = await openSession(h, alice, { ttl: "1m" });
      await h.clock.advance(59_000);
      assert.equal(h.registry.isActive(lease.leaseId), true);
      assert.equal(h.driver.terminateCalls.length, 0);

      await h.clock.advance(2_000);
      await eventually(() => h.registry.get(lease.leaseId)?.state === "closed", "lease expired");
      assert.equal(h.registry.get(lease.leaseId)?.endReason, "expired");
      assert.equal(h.registry.get(lease.leaseId)?.released, true);
      assert.equal(h.driver.terminateCalls.length, 1);

      await expectError(
        () => runtime.renewLease({ leaseId: lease.leaseId, ttl: "5m" }),
        INVALID_STATE,
        "expired"
      );
      await expectError(
        () =>
          Promise.resolve().then(() =>
            h.registry.beginUse(lease.leaseId, { owner: alice, viewName: "default", runId: "r" })
          ),
        INVALID_STATE,
        "expired"
      );
      // 创建运行重复释放返回同一结果，不再触发终止
      const again = await runtime.releaseLease({ leaseId: lease.leaseId });
      assert.deepEqual(again, { leaseId: lease.leaseId, reason: "expired", released: true });
      assert.equal(h.driver.terminateCalls.length, 1);
    } finally {
      await h.close();
    }
  });

  it("到期时若有在用操作则封闸并等待其结束，再停止进程", async () => {
    const h = createLeaseTestHarness();
    try {
      const { started, lease } = await openSession(h, alice, { ttl: "1m" });
      const use = h.registry.beginUse(lease.leaseId, { owner: alice, viewName: "default", runId: "run-click" });
      await h.clock.advance(60_000);
      await eventually(() => h.registry.get(lease.leaseId)?.state === "closing", "lease closing");
      assert.equal(h.driver.terminateCalls.length, 0, "在用操作未结束前不停止进程");
      await expectError(
        () =>
          Promise.resolve().then(() =>
            h.registry.beginUse(lease.leaseId, { owner: alice, viewName: "default", runId: "run-late" })
          ),
        INVALID_STATE,
        "closing"
      );
      use.end();
      await eventually(() => h.registry.get(lease.leaseId)?.state === "closed", "lease closed");
      assert.equal(h.registry.get(lease.leaseId)?.endReason, "expired");
      assert.equal(h.driver.terminateCalls.length, 1);
      assert.equal(await processState(h, alice, started.process.id), "exited");
    } finally {
      await h.close();
    }
  });

  it("续期不突破进程寿命硬上限，寿命到期后租约随之失效", async () => {
    const h = createLeaseTestHarness({ defaultLimits: { idleMs: MINUTE, lifetimeMs: 10 * MINUTE } });
    try {
      const { started, lease, runtime } = await openSession(h, alice, { ttl: "15m" });
      const createdAt = Date.parse(started.process.createdAt);
      const expiresAt = Date.parse(lease.expiresAt);
      assert.ok(expiresAt <= createdAt + 10 * MINUTE + 1000, "到期不得晚于寿命上限");
      assert.ok(expiresAt >= createdAt + 10 * MINUTE - 60_000, "应被截断到寿命上限附近");
      assert.ok(lease.lifetimeDeadline, "有寿命上限时应给出寿命截止时间");

      await h.clock.advance(5 * MINUTE);
      const renewed = await runtime.renewLease({ leaseId: lease.leaseId, ttl: "15m" });
      assert.equal(renewed.cappedByLifetime, true);
      assert.equal(renewed.expiresAt, lease.expiresAt, "续期后到期时间仍等于寿命截止");
      assert.equal(renewed.lifetimeDeadline, lease.lifetimeDeadline);

      await h.clock.advance(6 * MINUTE);
      await eventually(() => h.registry.get(lease.leaseId)?.state === "closed", "lifetime expired");
      assert.equal(h.registry.get(lease.leaseId)?.endReason, "expired");
      assert.equal(await processState(h, alice, started.process.id), "exited");
    } finally {
      await h.close();
    }
  });

  it("时长必须为正有限且不超过上限，进程到达寿命终点不可取得租约", async () => {
    const h = createLeaseTestHarness();
    try {
      const { started, runtime } = await openSession(h, alice, { ttl: "1m" });
      for (const ttl of ["0", "-5m", "abc", "1e3", "", "25h", "1d1s", "Infinity"]) {
        await expectError(
          () => runtime.acquireLease({ processId: started.process.id, ttl }),
          INVALID_ARGUMENT
        );
      }
      await expectError(
        () => runtime.acquireLease({ processId: started.process.id, ttl: 123 as unknown as string }),
        INVALID_ARGUMENT
      );
      await expectError(
        () => runtime.acquireLease({ processId: started.process.id, ttl: "1m", extra: 1 } as never),
        INVALID_ARGUMENT
      );
      await expectError(() => runtime.acquireLease(null as never), INVALID_ARGUMENT);
      await expectError(
        () => runtime.acquireLease({ processId: started.process.id } as never),
        INVALID_ARGUMENT
      );
      // 纯数字毫秒与恰好上限均合法；本进程已有租约故报已持有
      const boundary = await runtime.acquireLease({ processId: started.process.id, ttl: "500" }).catch((err: ActionDockError) => err);
      assert.equal((boundary as ActionDockError).code, INVALID_STATE);

      // 已到寿命终点的进程无法取得租约（寿命计时器触发前的窗口，以剩余寿命为零模拟）
      const exhausted = createLeaseTestHarness();
      const exhaustedProcess = await exhausted.startProcess(alice, "run-exhausted");
      (exhausted.processManager as unknown as { getLifetimeRemainingMs: () => number }).getLifetimeRemainingMs = () => 0;
      await expectError(
        () =>
          exhausted.registry
            .forCall(exhausted.identity(alice, "run-exhausted", "open"))
            .acquireLease({ processId: exhaustedProcess.process.id, ttl: "1m" }),
        INVALID_STATE,
        "process-at-lifetime-end"
      );
      await exhausted.close();
    } finally {
      await h.close();
    }
  });
});

describe("SessionLeaseRegistry 身份验明与操作收口", () => {
  it("身份缺失即拒绝装配，伪造所有者不能取得、续期或释放他人租约", async () => {
    const h = createLeaseTestHarness();
    try {
      const { started, lease, runtime } = await openSession(h, alice, { viewName: "team" });
      assert.throws(
        () => h.registry.forCall({ owner: alice, viewName: "", runId: "r", operation: "open" }),
        (err: ActionDockError) => err.code === ACCESS_DENIED
      );
      assert.throws(
        () =>
          h.registry.forCall({
            owner: { ...alice, principalId: "" },
            viewName: "team",
            runId: "r",
            operation: "open",
          } as never),
        (err: ActionDockError) => err.code === ACCESS_DENIED
      );
      assert.throws(
        () => h.registry.forCall({ owner: alice, viewName: "team", runId: "", operation: "open" }),
        (err: ActionDockError) => err.code === ACCESS_DENIED
      );

      // 猜中标识的其他主体、其他视图与随机标识得到同一错误，无法枚举会话
      const notFound = await expectError(
        () =>
          h.registry.beginUse(lease.leaseId, { owner: bob, viewName: "team", runId: "run-bob" }),
        NOT_FOUND,
        "session-not-found"
      );
      const unknown = await expectError(
        () =>
          h.registry.beginUse("lease-unknown", { owner: bob, viewName: "team", runId: "run-bob" }),
        NOT_FOUND,
        "session-not-found"
      );
      assert.equal(notFound.message, unknown.message, "归属不符与不存在返回同一错误");
      assert.deepEqual(notFound.details, unknown.details);
      await expectError(
        () =>
          h.registry.beginUse(lease.leaseId, { owner: alice, viewName: "other", runId: "run-v" }),
        NOT_FOUND,
        "session-not-found"
      );
      await expectError(
        () =>
          h.registry.beginUse(lease.leaseId, { owner: retiredGeneration, viewName: "team", runId: "run-g" }),
        INVALID_STATE,
        "generation-retired"
      );

      const bobRuntime = h.registry.forCall(
        h.identity(bob, "run-bob-open", "open") as never
      );
      await expectError(
        () => bobRuntime.acquireLease({ processId: started.process.id, ttl: "1m" }),
        ACCESS_DENIED
      );
      await expectError(
        () =>
          h.registry.forCall(h.identity(alice, "run-bob-open", "open")).releaseLease({ leaseId: lease.leaseId }),
        NOT_FOUND,
        "lease-not-found"
      );
      // 错误视图的 open 执行也不能释放
      await expectError(
        () =>
          h.registry
            .forCall({ ...h.identity(alice, "run-other", "open"), viewName: "other" })
            .releaseLease({ leaseId: lease.leaseId }),
        NOT_FOUND
      );
      assert.equal(h.registry.isActive(lease.leaseId), true);
      assert.equal(await processState(h, alice, started.process.id), "running");

      // 释放后结果可查
      const released = await runtime.releaseLease({ leaseId: lease.leaseId });
      assert.equal(released.released, true);
    } finally {
      await h.close();
    }
  });

  it("操作按入口声明收口：open 只取得本运行创建的进程，use 只续期绑定会话，close 只释放绑定会话", async () => {
    const h = createLeaseTestHarness();
    try {
      const { started, lease } = await openSession(h, alice);
      const use = h.registry.beginUse(lease.leaseId, { owner: alice, viewName: "default", runId: "run-use" });
      const useRuntime = h.registry.forCall(h.identity(alice, "run-use", "use", use));
      assert.ok(useRuntime.session);
      assert.equal(useRuntime.session?.leaseId, lease.leaseId);
      assert.equal(useRuntime.session?.processId, started.process.id);
      assert.ok(Object.isFrozen(useRuntime.session));

      await expectError(
        () => useRuntime.acquireLease({ processId: started.process.id, ttl: "1m" }),
        ACCESS_DENIED,
        "operation-not-allowed"
      );
      await expectError(
        () => useRuntime.releaseLease({ leaseId: lease.leaseId }),
        ACCESS_DENIED,
        "operation-not-allowed"
      );
      await expectError(
        () => useRuntime.renewLease({ leaseId: "lease-other", ttl: "1m" }),
        ACCESS_DENIED,
        "lease-not-bound"
      );
      const renewed = await useRuntime.renewLease({ ttl: "1m" });
      assert.equal(renewed.leaseId, lease.leaseId);
      assert.equal(renewed.cappedByLifetime, false);

      const closeUse = h.registry.beginUse(lease.leaseId, { owner: alice, viewName: "default", runId: "run-close" });
      const closeRuntime = h.registry.forCall(h.identity(alice, "run-close", "close", closeUse));
      await expectError(
        () => closeRuntime.renewLease({ ttl: "1m" }),
        ACCESS_DENIED,
        "operation-not-allowed"
      );
      await expectError(
        () => closeRuntime.releaseLease({ leaseId: "lease-other" }),
        ACCESS_DENIED,
        "lease-not-bound"
      );

      // open 执行不能取得其他运行创建的进程，也不能续期或释放他人会话
      const other = await h.startProcess(alice, "run-other");
      const otherRuntime = h.registry.forCall(h.identity(alice, "run-open-2", "open"));
      // 以 open 执行取得其他运行创建的进程被拒
      await expectError(
        () => otherRuntime.acquireLease({ processId: other.process.id, ttl: "1m" }),
        ACCESS_DENIED,
        "process-not-created-by-run"
      );
      // 其他 open 运行不能续期非本运行创建的租约，按不存在处理不泄露是否存在
      await expectError(
        () => otherRuntime.renewLease({ leaseId: lease.leaseId, ttl: "1m" }),
        NOT_FOUND,
        "lease-not-found"
      );
      await expectError(
        () => otherRuntime.releaseLease({ leaseId: lease.leaseId }),
        NOT_FOUND,
        "lease-not-found"
      );
      // 自己创建的进程由同一运行取得租约
      const own = await h.startProcess(alice, "run-open-2");
      const second = await otherRuntime.acquireLease({ processId: own.process.id, ttl: "1m" });
      assert.equal(h.registry.summary().active, 2);
      assert.equal(await processState(h, alice, other.process.id), "running", "被拒的取得不停止他人进程");

      // 装配阶段拒绝操作与续用登记不匹配
      assert.throws(
        () => h.registry.forCall(h.identity(alice, "run-x", "use")),
        (err: ActionDockError) => err.code === ACCESS_DENIED
      );
      assert.throws(
        () => h.registry.forCall(h.identity(alice, "run-x", "open", use)),
        (err: ActionDockError) => err.code === ACCESS_DENIED
      );

      const closed = await closeRuntime.releaseLease({ leaseId: lease.leaseId, graceMs: 0 });
      assert.equal(closed.released, true);
      assert.equal(h.registry.isActive(second.leaseId), true);
      assert.equal(await processState(h, alice, started.process.id), "exited");
      assert.equal(await processState(h, alice, other.process.id), "running");
    } finally {
      await h.close();
    }
  });

  it("一个进程只有一份租约，所有者并发租约受配额限制", async () => {
    const h = createLeaseTestHarness({ registry: { maxActiveLeasesPerOwner: 2 } });
    try {
      const first = await h.startProcess(alice, "run-1");
      const second = await h.startProcess(alice, "run-2");
      const third = await h.startProcess(alice, "run-3");
      const rt1 = h.registry.forCall(h.identity(alice, "run-1", "open"));
      const rt2 = h.registry.forCall(h.identity(alice, "run-2", "open"));
      const rt3 = h.registry.forCall(h.identity(alice, "run-3", "open"));
      await rt1.acquireLease({ processId: first.process.id, ttl: "1m" });
      await expectError(
        () => rt1.acquireLease({ processId: first.process.id, ttl: "1m" }),
        INVALID_STATE,
        "process-already-leased"
      );
      await rt2.acquireLease({ processId: second.process.id, ttl: "1m" });
      await expectError(
        () => rt3.acquireLease({ processId: third.process.id, ttl: "1m" }),
        QUOTA_EXCEEDED
      );
      // 其他主体不受影响
      const bobProcess = await h.startProcess(bob, "run-bob");
      await h.registry
        .forCall(h.identity(bob, "run-bob", "open"))
        .acquireLease({ processId: bobProcess.process.id, ttl: "1m" });
      assert.equal(h.registry.hasLeaseForProcess(first.process.id), true);
    } finally {
      await h.close();
    }
  });
});

describe("SessionLeaseRegistry 清理流水线", () => {
  it("自然退出触发一次清理，之后释放不再终止进程", async () => {
    const h = createLeaseTestHarness();
    try {
      const { started, lease, runtime } = await openSession(h, alice);
      const handle = h.driver.getHandle(started.process.id)!;
      h.driver.emitExit(handle, 0);
      await eventually(() => h.registry.get(lease.leaseId)?.state === "closed", "process exited");
      const snapshot = h.registry.get(lease.leaseId)!;
      assert.equal(snapshot.endReason, "process-exited");
      assert.equal(snapshot.released, true);
      assert.equal(h.driver.terminateCalls.length, 0, "已退出的进程不得再次终止");
      // 已失效的会话不能续用，宿主据明确原因拒绝而非枚举
      await expectError(
        () =>
          Promise.resolve().then(() =>
            h.registry.beginUse(lease.leaseId, { owner: alice, viewName: "default", runId: "r" })
          ),
        INVALID_STATE,
        "process-exited"
      );
      // 创建运行重复释放返回同一结果，不再终止
      const again = await runtime.releaseLease({ leaseId: lease.leaseId });
      assert.deepEqual(again, { leaseId: lease.leaseId, reason: "process-exited", released: true });
      assert.equal(h.driver.terminateCalls.length, 0);

      // 底层故障同样通知
      const fault = await openSession(h, alice, { runId: "run-fault" });
      h.driver.emitFault(h.driver.getHandle(fault.started.process.id)!, new Error("boom"));
      await eventually(() => h.registry.get(fault.lease.leaseId)?.state === "closed", "process failed");
      assert.equal(h.registry.get(fault.lease.leaseId)?.endReason, "process-failed");
    } finally {
      await h.close();
    }
  });

  it("并发释放、撤销与到期交错只清理一次且结果一致", async () => {
    const h = createLeaseTestHarness();
    try {
      const { started, lease, runtime } = await openSession(h, alice, { ttl: "1m" });
      const closeUse = h.registry.beginUse(lease.leaseId, { owner: alice, viewName: "default", runId: "run-close" });
      const closeRuntime = h.registry.forCall(h.identity(alice, "run-close", "close", closeUse));
      // 推进到到期边界后并发触发全部路径
      await h.clock.advance(59_999);
      const results = await Promise.all([
        runtime.releaseLease({ leaseId: lease.leaseId, graceMs: 0 }),
        closeRuntime.releaseLease({ leaseId: lease.leaseId }),
        h.registry.revoke({ packageInstanceId: "browser" }, "revoked"),
        h.clock.advance(2).then(() => h.registry.get(lease.leaseId)?.state),
      ]);
      const releaseResults = results.slice(0, 3).flat() as Array<{ released: boolean; reason: string }>;
      assert.ok(releaseResults.every((r) => r.released === true));
      assert.equal(new Set(releaseResults.map((r) => r.reason)).size, 1, "同一租约只记录一个终止原因");
      await eventually(() => h.registry.get(lease.leaseId)?.state === "closed", "closed");
      assert.equal(h.driver.terminateCalls.length, 1);
      assert.equal(await processState(h, alice, started.process.id), "exited");
      assert.equal(h.registry.summary().active + h.registry.summary().closing, 0);
    } finally {
      await h.close();
    }
  });

  it("清理封闸并在有界时间内等待其他使用者，关闭动作不等待自己", async () => {
    const h = createLeaseTestHarness();
    try {
      const { started, lease } = await openSession(h, alice);
      const useA = h.registry.beginUse(lease.leaseId, { owner: alice, viewName: "default", runId: "run-a" });
      const closeUse = h.registry.beginUse(lease.leaseId, { owner: alice, viewName: "default", runId: "run-close" });
      const closeRuntime = h.registry.forCall(h.identity(alice, "run-close", "close", closeUse));
      assert.equal(h.registry.get(lease.leaseId)?.inUse, 2);

      let released = false;
      const releasePromise = closeRuntime.releaseLease({ leaseId: lease.leaseId, graceMs: 1000 }).then((r) => {
        released = true;
        return r;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(released, false, "仍有其他使用者时不得立即清理");
      assert.equal(h.registry.get(lease.leaseId)?.state, "closing");
      assert.equal(h.driver.terminateCalls.length, 0);
      // 封闸：清理中拒绝新的续用
      await expectError(
        () =>
          Promise.resolve().then(() =>
            h.registry.beginUse(lease.leaseId, { owner: alice, viewName: "default", runId: "run-late" })
          ),
        INVALID_STATE,
        "closing"
      );
      await h.clock.advance(500);
      assert.equal(released, false);
      useA.end();
      const result = await releasePromise;
      assert.equal(result.released, true, "使用者归零后停止并释放");
      assert.equal(h.driver.terminateCalls.length, 1);
      assert.equal(await processState(h, alice, started.process.id), "exited");

      // 使用者始终不结束：等待上限到期后仍然清理
      const second = await openSession(h, alice, { runId: "run-open-2" });
      h.registry.beginUse(second.lease.leaseId, { owner: alice, viewName: "default", runId: "run-stuck" });
      const stuckUse = h.registry.beginUse(second.lease.leaseId, { owner: alice, viewName: "default", runId: "run-close-2" });
      const stuckClose = h.registry.forCall(h.identity(alice, "run-close-2", "close", stuckUse));
      let stuckDone = false;
      const stuckPromise = stuckClose.releaseLease({ leaseId: second.lease.leaseId, graceMs: 2000 }).then((r) => {
        stuckDone = true;
        return r;
      });
      await h.clock.advance(1999);
      assert.equal(stuckDone, false);
      await h.clock.advance(1);
      const stuckResult = await stuckPromise;
      assert.equal(stuckResult.released, true, "等待上限到期后按归属停止");
      assert.equal(h.driver.terminateCalls.length, 2);
    } finally {
      await h.close();
    }
  });

  it("只有关闭动作自己在用时不等待自己，直接释放", async () => {
    const h = createLeaseTestHarness();
    try {
      const { started, lease } = await openSession(h, alice);
      const pendingBefore = h.clock.pendingCount;
      const closeUse = h.registry.beginUse(lease.leaseId, { owner: alice, viewName: "default", runId: "run-close" });
      const closeRuntime = h.registry.forCall(h.identity(alice, "run-close", "close", closeUse));
      const result = await closeRuntime.releaseLease({ leaseId: lease.leaseId });
      assert.equal(result.released, true);
      assert.equal(await processState(h, alice, started.process.id), "exited");
      assert.ok(h.clock.pendingCount <= pendingBefore, "不等待自己时不应注册等待计时器");
    } finally {
      await h.close();
    }
  });

  it("停止失败不虚报释放，保留诊断且重复关闭不重复终止", async () => {
    const logs: string[] = [];
    const h = createLeaseTestHarness({
      registry: { logger: { debug() {}, info() {}, warn() {}, error: (m) => logs.push(m) } },
    });
    try {
      const { started, lease, runtime } = await openSession(h, alice);
      h.driver.simulateTerminateFailure(new Error("terminate EPERM"));
      const result = await runtime.releaseLease({ leaseId: lease.leaseId });
      assert.equal(result.released, false);
      assert.equal(result.reason, "released");
      const snapshot = h.registry.get(lease.leaseId)!;
      assert.equal(snapshot.state, "closed");
      assert.equal(snapshot.released, false);
      assert.match(snapshot.cleanupError ?? "", /EPERM/);
      assert.equal(await processState(h, alice, started.process.id), "stopping");
      assert.ok(h.processManager.recentDiagnostics.some((d) => d.includes("EPERM")));
      const failure = h.registry.summary().lastCleanupFailure!;
      assert.equal(failure.processId, started.process.id);
      assert.equal(failure.reason, "released");
      assert.match(failure.message, /EPERM/);
      assert.ok(!("leaseId" in failure), "诊断不得包含会话标识");
      assert.ok(logs.some((m) => m.includes(started.process.id)));
      assert.ok(!logs.some((m) => m.includes(lease.leaseId)), "日志不得包含会话标识");

      const again = await runtime.releaseLease({ leaseId: lease.leaseId });
      assert.deepEqual(again, result);
      assert.equal(h.driver.terminateCalls.length, 0);
      assert.equal(h.registry.summary().active + h.registry.summary().closing, 0);
    } finally {
      await h.close();
    }
  });
});

describe("SessionLeaseRegistry 挂起、撤销与关闭", () => {
  it("挂起期间拒绝新增租约，已有会话仍可续用、续期与关闭", async () => {
    const h = createLeaseTestHarness();
    try {
      const { lease } = await openSession(h, alice);
      const second = await h.startProcess(alice, "run-second");
      const key = { packageInstanceId: "browser", generationId: "gen-1" };
      h.registry.suspendAcquisition(key, "pending upgrade to 1.2.0");
      assert.equal(h.registry.isAcquisitionSuspended(key), true);
      const summary = h.registry.summary();
      assert.equal(summary.packages[0].suspension?.reason, "pending upgrade to 1.2.0");

      const err = await expectError(
        () =>
          h.registry
            .forCall(h.identity(alice, "run-second", "open"))
            .acquireLease({ processId: second.process.id, ttl: "1m" }),
        SERVICE_CLOSED,
        "acquisition-suspended"
      );
      assert.equal((err.details as Record<string, unknown>).packageInstanceId, "browser");
      assert.equal(h.registry.summary().active, 1);
      assert.equal(await processState(h, alice, second.process.id), "running", "挂起不停止已创建的进程");

      const use = h.registry.beginUse(lease.leaseId, { owner: alice, viewName: "default", runId: "run-use" });
      const useRuntime = h.registry.forCall(h.identity(alice, "run-use", "use", use));
      assert.equal((await useRuntime.renewLease({ ttl: "5m" })).leaseId, lease.leaseId);

      assert.equal(h.registry.resumeAcquisition(key), true);
      assert.equal(h.registry.isAcquisitionSuspended(key), false);
      await h.registry
        .forCall(h.identity(alice, "run-second", "open"))
        .acquireLease({ processId: second.process.id, ttl: "1m" });
      assert.equal(h.registry.summary().active, 2);
    } finally {
      await h.close();
    }
  });

  it("Worker 崩溃与代次退役可按包代次撤销，只影响匹配租约并标记 revoked", async () => {
    const h = createLeaseTestHarness();
    try {
      const browser = await openSession(h, alice, { runId: "run-browser" });
      const database = await openSession(h, otherPackage, { runId: "run-db" });
      const results = await h.registry.revoke(
        { packageInstanceId: "browser", generationId: "gen-1" },
        "revoked"
      );
      assert.equal(results.length, 1);
      assert.equal(results[0].released, true);
      assert.equal(results[0].reason, "revoked");
      assert.equal(h.registry.get(browser.lease.leaseId)?.state, "closed");
      assert.equal(h.registry.get(browser.lease.leaseId)?.endReason, "revoked");
      assert.equal(
        (await h.processManager.inspect(alice, browser.started.process.id)).endReason,
        "revoked"
      );
      assert.equal(h.registry.isActive(database.lease.leaseId), true);
      assert.equal(await processState(h, otherPackage, database.started.process.id), "running");

      // 按主体撤销：只命中匹配主体
      const bobLease = await openSession(h, bob, { runId: "run-bob" });
      const byPrincipal = await h.registry.revoke({ principalId: "bob" }, "revoked");
      assert.equal(byPrincipal.length, 1);
      assert.equal(h.registry.isActive(bobLease.lease.leaseId), false);
      assert.equal(h.registry.isActive(database.lease.leaseId), true);
      // 重复撤销无目标
      assert.deepEqual(await h.registry.revoke({ principalId: "bob" }, "revoked"), []);
    } finally {
      await h.close();
    }
  });

  it("细分撤销原因落为 revoked 并保留原因文本，进程标记 revoked", async () => {
    const h = createLeaseTestHarness();
    try {
      const browser = await openSession(h, alice, { runId: "run-browser" });
      const results = await h.registry.revoke(
        { packageInstanceId: "browser", generationId: "gen-1" },
        "worker-crashed",
        0
      );
      assert.equal(results[0].reason, "revoked");
      const snapshot = h.registry.get(browser.lease.leaseId)!;
      assert.equal(snapshot.endReason, "revoked");
      assert.equal(snapshot.revocationCause, "worker-crashed");
      assert.equal((await h.processManager.inspect(alice, browser.started.process.id)).endReason, "revoked");
      assert.equal(h.registry.summary().lastCleanupFailure, undefined);
    } finally {
      await h.close();
    }
  });

  it("错误消息与详情不回显会话标识原值", async () => {
    const h = createLeaseTestHarness();
    try {
      const { started, lease, runtime } = await openSession(h, alice, { ttl: "1m" });
      const closing = await openSession(h, otherPackage, { runId: "run-closing", ttl: "1m" });
      const collected: Array<{ code: string; reason: string; error: ActionDockError }> = [];
      const collect = async (fn: () => unknown) => {
        try {
          await fn();
        } catch (err) {
          const error = err as ActionDockError;
          collected.push({
            code: error.code,
            reason: String((error.details as Record<string, unknown> | undefined)?.reason ?? ""),
            error,
          });
        }
      };
      // 不存在与归属不符：同一错误
      await collect(() =>
        h.registry.beginUse("lease-unknown", { owner: alice, viewName: "default", runId: "run-x" })
      );
      await collect(() =>
        h.registry.beginUse(lease.leaseId, { owner: bob, viewName: "default", runId: "run-bob" })
      );
      await collect(() =>
        h.registry.beginUse(lease.leaseId, { owner: alice, viewName: "other", runId: "run-view" })
      );
      await collect(() =>
        h.registry.validateUse(lease.leaseId, { owner: bob, viewName: "default" })
      );
      // 代次退役
      await collect(() =>
        h.registry.beginUse(lease.leaseId, { owner: retiredGeneration, viewName: "default", runId: "run-g" })
      );
      // 越权取得：他人进程与已持有租约的进程
      await collect(() =>
        h.registry
          .forCall(h.identity(bob, "run-bob-open", "open"))
          .acquireLease({ processId: started.process.id, ttl: "1m" })
      );
      // 本运行重复取得已持有租约的进程
      await collect(() => runtime.acquireLease({ processId: started.process.id, ttl: "1m" }));
      await collect(() =>
        h.registry
          .forCall(h.identity(alice, "run-other", "open"))
          .acquireLease({ processId: started.process.id, ttl: "abc" })
      );
      // 未绑定续期与释放、非本运行创建的租约释放、非法时长
      const use = h.registry.beginUse(lease.leaseId, { owner: alice, viewName: "default", runId: "run-use" });
      await collect(() =>
        h.registry.forCall(h.identity(alice, "run-use", "use", use)).renewLease({ leaseId: "lease-other", ttl: "1m" })
      );
      await collect(() =>
        h.registry.forCall(h.identity(alice, "run-use", "use", use)).renewLease({ ttl: "0" })
      );
      await collect(() =>
        h.registry.forCall(h.identity(alice, "run-other", "open")).releaseLease({ leaseId: lease.leaseId })
      );
      await collect(() =>
        h.registry.forCall(h.identity(alice, "run-other", "open")).releaseLease({ leaseId: "lease-unknown" })
      );
      // 清理中
      // 清理中：另一包的租约被撤销且仍在等待，续用被拒
      const stuckUse = h.registry.beginUse(closing.lease.leaseId, {
        owner: otherPackage,
        viewName: "default",
        runId: "run-stuck",
      });
      void h.registry.revoke({ packageInstanceId: "db" }, "revoked").then(() => undefined);
      await collect(() =>
        Promise.resolve().then(() =>
          h.registry.beginUse(closing.lease.leaseId, { owner: otherPackage, viewName: "default", runId: "run-late" })
        )
      );
      stuckUse.end();
      use.end();
      // 过期后：续期、续用与校验
      await h.clock.advance(60_000);
      await eventually(() => h.registry.get(lease.leaseId)?.state === "closed", "lease expired");
      await collect(() => runtime.renewLease({ leaseId: lease.leaseId, ttl: "1m" }));
      await collect(() =>
        Promise.resolve().then(() =>
          h.registry.beginUse(lease.leaseId, { owner: alice, viewName: "default", runId: "run-late" })
        )
      );
      await collect(() => h.registry.validateUse(lease.leaseId, { owner: alice, viewName: "default" }));
      // 已释放：续用报已释放
      await eventually(() => h.registry.get(closing.lease.leaseId)?.state === "closed", "lease revoked");
      await collect(() =>
        Promise.resolve().then(() =>
          h.registry.beginUse(closing.lease.leaseId, { owner: otherPackage, viewName: "default", runId: "run-late" })
        )
      );
      await collect(() =>
        h.registry.forCall(h.identity(otherPackage, "run-closing", "open")).renewLease({ leaseId: closing.lease.leaseId, ttl: "1m" })
      );

      const reasons = new Set(collected.map((item) => `${item.code}:${item.reason}`));
      for (const expected of [
        `${NOT_FOUND}:session-not-found`,
        `${NOT_FOUND}:lease-not-found`,
        `${INVALID_STATE}:generation-retired`,
        `${ACCESS_DENIED}:`,
        `${INVALID_STATE}:process-already-leased`,
        `${INVALID_ARGUMENT}:`,
        `${ACCESS_DENIED}:lease-not-bound`,
        `${INVALID_STATE}:closing`,
        `${INVALID_STATE}:expired`,
        `${INVALID_STATE}:revoked`,
      ]) {
        assert.ok(reasons.has(expected), `缺少错误形态 ${expected}，实际 ${[...reasons].join(", ")}`);
      }
      const notFoundMessages = new Set(
        collected.filter((item) => item.reason === "session-not-found").map((item) => item.error.message)
      );
      assert.equal(notFoundMessages.size, 1, "不存在、归属不符与视图不符的消息必须一致");
      const notFoundDetails = new Set(
        collected
          .filter((item) => item.reason === "session-not-found")
          .map((item) => JSON.stringify(item.error.details))
      );
      assert.equal(notFoundDetails.size, 1, "不存在、归属不符与视图不符的详情必须一致");
      for (const item of collected) {
        for (const id of [lease.leaseId, closing.lease.leaseId, "lease-unknown", "lease-other"]) {
          assert.ok(!item.error.message.includes(id), `消息不得回显会话标识: ${item.error.message}`);
          assert.ok(
            !JSON.stringify(item.error.details ?? {}).includes(id),
            `详情不得回显会话标识: ${JSON.stringify(item.error.details)}`
          );
        }
      }
      assert.ok(!h.registry.summary().lastCleanupFailure);
    } finally {
      await h.close();
    }
  });

  it("validateUse 无副作用校验与 beginUse 同口径，不登记在用", async () => {
    const h = createLeaseTestHarness();
    try {
      const { started, lease } = await openSession(h, alice, { viewName: "team" });
      const preview = h.registry.validateUse(lease.leaseId, { owner: alice, viewName: "team" });
      assert.ok(Object.isFrozen(preview));
      assert.equal(preview.state, "active");
      assert.equal(preview.processId, started.process.id);
      assert.equal(h.registry.get(lease.leaseId)?.inUse, 0, "校验不登记在用");
      await expectError(
        () => h.registry.validateUse(lease.leaseId, { owner: bob, viewName: "team" }),
        NOT_FOUND,
        "session-not-found"
      );
      await expectError(
        () => h.registry.validateUse(lease.leaseId, { owner: retiredGeneration, viewName: "team" }),
        INVALID_STATE,
        "generation-retired"
      );
      await expectError(
        () => h.registry.validateUse("lease-unknown", { owner: alice, viewName: "team" }),
        NOT_FOUND,
        "session-not-found"
      );
      assert.throws(
        () => h.registry.validateUse(lease.leaseId, { owner: alice, viewName: "" }),
        (err: ActionDockError) => err.code === ACCESS_DENIED
      );
      assert.equal(h.registry.get(lease.leaseId)?.state, "active", "校验失败不触发清理");
      assert.equal(h.driver.terminateCalls.length, 0);
    } finally {
      await h.close();
    }
  });

  it("关闭租约表立即撤销全部租约并拒绝新增与续用", async () => {
    const changes: number[] = [];
    const h = createLeaseTestHarness({
      registry: { onChange: (s) => changes.push(s.active + s.closing) },
    });
    try {
      const first = await openSession(h, alice);
      const second = await openSession(h, bob, { runId: "run-bob" });
      h.registry.beginUse(first.lease.leaseId, { owner: alice, viewName: "default", runId: "run-use" });
      await h.registry.close();
      assert.equal(h.registry.isClosed, true);
      for (const lease of [first.lease, second.lease]) {
        assert.equal(h.registry.get(lease.leaseId)?.state, "closed");
        assert.equal(h.registry.get(lease.leaseId)?.endReason, "host-shutdown");
        assert.equal(h.registry.get(lease.leaseId)?.released, true);
      }
      assert.equal(changes.at(-1), 0);
      assert.throws(
        () => h.registry.forCall(h.identity(alice, "run-late", "open")),
        (err: ActionDockError) => err.code === SERVICE_CLOSED
      );
      assert.throws(
        () =>
          h.registry.beginUse(first.lease.leaseId, { owner: alice, viewName: "default", runId: "run-late" }),
        (err: ActionDockError) => err.code === SERVICE_CLOSED
      );
      await h.registry.close();
      assert.equal(h.driver.terminateCalls.length, 2);
    } finally {
      await h.close();
    }
  });

  it("汇总按包代次聚合并随变化回调推送", async () => {
    const h = createLeaseTestHarness();
    try {
      await openSession(h, alice, { runId: "run-a" });
      await openSession(h, otherPackage, { runId: "run-b" });
      const summary = h.registry.summary();
      assert.equal(summary.active, 2);
      assert.deepEqual(
        summary.packages.map((p) => [p.packageInstanceId, p.generationId, p.active]).sort(),
        [
          ["browser", "gen-1", 1],
          ["db", "gen-db", 1],
        ]
      );
      assert.equal(h.registry.get("lease-missing"), undefined);
    } finally {
      await h.close();
    }
  });
});

describe("SessionLeaseRegistry 运行收尾补偿", () => {
  it("收尾只停止同一 open 执行创建且未交付的进程，不扫一般动作进程", async () => {
    const h = createLeaseTestHarness({ registry: { maxActiveLeasesPerOwner: 1 } });
    try {
      // open 运行创建两个进程，只交付一个
      const openRun = "run-open";
      const leased = await h.startProcess(alice, openRun);
      const unleased = await h.startProcess(alice, openRun);
      const runtime = h.registry.forCall(h.identity(alice, openRun, "open"));
      const lease = await runtime.acquireLease({ processId: leased.process.id, ttl: "15m" });
      // 一般动作创建的进程
      const general = await h.startProcess(alice, "run-general");
      // 另一个 open 运行：创建后取得租约失败（配额 1）
      const failedRun = "run-open-failed";
      const failedProcess = await h.startProcess(alice, failedRun);
      await expectError(
        () =>
          h.registry
            .forCall(h.identity(alice, failedRun, "open"))
            .acquireLease({ processId: failedProcess.process.id, ttl: "15m" }),
        QUOTA_EXCEEDED
      );

      await h.registry.settleRun(openRun, { operation: "open", outcome: "succeeded" });
      assert.equal(await processState(h, alice, leased.process.id), "running");
      assert.equal(h.registry.isActive(lease.leaseId), true);
      assert.equal(h.registry.get(lease.leaseId)?.delivered, true);
      assert.equal(await processState(h, alice, unleased.process.id), "exited");

      // 自动路径：调用过租约能力的运行收尾时补偿未交付进程
      await h.registry.settleRun(failedRun, { outcome: "failed" });
      assert.equal(await processState(h, alice, failedProcess.process.id), "exited");

      // 普通动作不进入补偿路径
      await h.registry.settleRun("run-general");
      assert.equal(await processState(h, alice, general.process.id), "running");
      // 从未调用租约能力的失败 open 执行由宿主显式声明后补偿
      const neverAcquired = "run-open-never";
      const neverProcess = await h.startProcess(alice, neverAcquired);
      await h.registry.settleRun(neverAcquired);
      assert.equal(await processState(h, alice, neverProcess.process.id), "running");
      await h.registry.settleRun(neverAcquired, { operation: "open", outcome: "failed" });
      assert.equal(await processState(h, alice, neverProcess.process.id), "exited");
    } finally {
      await h.close();
    }
  });

  it("open 执行失败时释放其尚未交付的租约，成功交付则保留", async () => {
    const h = createLeaseTestHarness({ registry: { maxActiveLeasesPerOwner: 5 } });
    try {
      const failedRun = "run-open-failed";
      const failed = await openSession(h, alice, { runId: failedRun });
      await h.registry.settleRun(failedRun, { operation: "open", outcome: "failed" });
      assert.equal(h.registry.get(failed.lease.leaseId)?.endReason, "released");
      assert.equal(await processState(h, alice, failed.started.process.id), "exited");

      // 交付结果未知：租约保留交由期限兜底
      const unknownRun = "run-open-unknown";
      const unknown = await openSession(h, alice, { runId: unknownRun });
      await h.registry.settleRun(unknownRun, { operation: "open" });
      assert.equal(h.registry.isActive(unknown.lease.leaseId), true);
    } finally {
      await h.close();
    }
  });

  it("运行级上下文 dispose 经进程管理器触发收尾：取消视为失败交付", async () => {
    const driver = new MemoryProcessDriver();
    const processManager = new ProcessManager({ driver });
    const registry = new SessionLeaseRegistry({ processManager, clock: new FakeClock(), scheduler: new FakeClock() });
    const api = processManager.forOwner(alice, "run-ctx") as ContextProcessAPI;
    try {
      const started = await api.start({ requestId: "ctx-1", spec: { executable: "cat", args: [], io: { mode: "pipe" } } });
      const lease = await registry
        .forCall({ owner: alice, viewName: "default", runId: "run-ctx", operation: "open" })
        .acquireLease({ processId: started.process.id, ttl: "15m" });
      await api.dispose("failed");
      assert.equal(registry.get(lease.leaseId)?.endReason, "released");
      assert.equal(processManager.getActiveProcess(started.process.id)?.info.state, "exited");

      // 一般动作经同一上下文创建的进程在 dispose 后保留
      const generalApi = processManager.forOwner(alice, "run-general") as ContextProcessAPI;
      const general = await generalApi.start({ requestId: "ctx-2", spec: { executable: "cat", args: [], io: { mode: "pipe" } } });
      await generalApi.dispose();
      assert.equal(processManager.getActiveProcess(general.process.id)?.info.state, "running");
    } finally {
      await registry.close();
      await processManager.shutdown();
    }
  });
});
