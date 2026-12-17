import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createLeaseTestHarness, FakeClock, FakeProcessDriver } from "../src/index";
import type { ProcessOwner } from "@actiondock/core/package";

/**
 * 租约测试台：可控时钟驱动到期、模拟驱动记录终止，装配即用。
 */

const owner: ProcessOwner = {
  tenantId: "tenant-a",
  principalId: "alice",
  packageInstanceId: "browser",
  generationId: "gen-1",
};

describe("createLeaseTestHarness", () => {
  it("以注入时钟与驱动装配，推进时钟触发到期清理", async () => {
    const clock = new FakeClock({ now: new Date("2026-01-01T00:00:00.000Z") });
    const driver = new FakeProcessDriver();
    const summaries: number[] = [];
    const h = createLeaseTestHarness({
      clock,
      driver,
      defaultLimits: { idleMs: 60_000, lifetimeMs: 60 * 60_000 },
      registry: { onChange: (summary) => summaries.push(summary.active) },
    });
    try {
      assert.equal(h.clock, clock);
      assert.equal(h.driver, driver);
      const started = await h.startProcess(owner, "run-open");
      assert.equal(driver.spawnCalls.length, 1);
      assert.equal(started.process.state, "running");

      const runtime = h.registry.forCall(h.identity(owner, "run-open", "open"));
      assert.equal(runtime.session, undefined);
      const lease = await runtime.acquireLease({ processId: started.process.id, ttl: "2m" });
      assert.equal(lease.processId, started.process.id);
      assert.equal(lease.expiresAt, "2026-01-01T00:02:00.000Z");
      assert.deepEqual(summaries, [1]);

      await clock.advance(2 * 60_000);
      assert.equal(h.registry.get(lease.leaseId)?.state, "closed");
      assert.equal(h.registry.get(lease.leaseId)?.endReason, "expired");
      assert.equal(driver.terminateCalls.length, 1);
      assert.equal(summaries.at(-1), 0);
    } finally {
      await h.close();
      assert.equal(h.registry.isClosed, true);
    }
  });

  it("缺省装配下关闭测试台停止全部受管进程", async () => {
    const h = createLeaseTestHarness();
    await h.startProcess(owner, "run-1");
    await h.startProcess(owner, "run-2");
    await h.close();
    assert.equal(h.driver.terminateCalls.length, 2);
  });
});
