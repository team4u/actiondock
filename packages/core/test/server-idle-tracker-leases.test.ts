import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ServerIdleTracker } from "../src/server/registry";

/**
 * 空闲追踪器对租约计数的处理：两次调用之间仍被持有的租约阻止空闲退出，
 * 最后一份租约释放后重新开始宽限计时；计数不会下溢。
 */
describe("ServerIdleTracker 租约计数", () => {
  it("有效租约阻止空闲退出，归零后按宽限触发", async () => {
    let triggered = 0;
    const tracker = new ServerIdleTracker({
      graceMs: 60,
      enabled: true,
      onIdleTimeout: () => {
        triggered += 1;
      },
    });
    try {
      tracker.setActiveLeases(2);
      assert.equal(tracker.getSnapshot().activeLeases, 2);
      assert.equal(tracker.getSnapshot().totalActive, 2);
      assert.equal(tracker.getSnapshot().graceTimerActive, false);

      await new Promise((r) => setTimeout(r, 120));
      assert.equal(triggered, 0, "持有租约期间超过宽限也不退出");

      tracker.setActiveLeases(1);
      tracker.setActiveLeases(0);
      assert.equal(tracker.getSnapshot().activeLeases, 0);
      assert.equal(tracker.getSnapshot().graceTimerActive, true);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(triggered, 0, "归零后仍在宽限期内");
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(triggered, 1);

      tracker.setActiveLeases(-1);
      assert.equal(tracker.getSnapshot().activeLeases, 0, "负数不下溢");
    } finally {
      tracker.dispose();
    }
  });

  it("租约与请求、运行计数共同计入活跃总数", () => {
    const tracker = new ServerIdleTracker({ graceMs: 1000, enabled: true, onIdleTimeout: () => {} });
    try {
      const releaseRequest = tracker.acquireRequest();
      tracker.setActiveRuns(2);
      tracker.setActiveLeases(3);
      assert.equal(tracker.getSnapshot().totalActive, 6);
      releaseRequest();
      tracker.setActiveRuns(0);
      tracker.setActiveLeases(0);
      assert.equal(tracker.getSnapshot().totalActive, 0);
    } finally {
      tracker.dispose();
    }
  });
});
