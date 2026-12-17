import assert from "node:assert/strict";
import { test } from "node:test";
import { CLI_VERSION } from "../src/commands/index";
import { createServerRestarter } from "../src/services/server-restart";

/**
 * 显式重启遇有效租约必须拒绝并列出受影响包：版本核对前后各检查一次，
 * 两次之间会话可能被持有；拒绝发生在停机之前，不启动替换进程。
 */
test("手动重启在有租约时以 STORAGE_BUSY 拒绝并附受影响包计数，不进入停机", async () => {
  let blocks: Array<{ packageId: string; active: number; closing: number }> = [];
  let shutdowns = 0;
  const restarter = createServerRestarter({
    name: "local-shared",
    auto: false,
    activeRuns: () => 0,
    leaseBlocks: () => blocks,
    isStopping: () => false,
    shutdown: async () => {
      shutdowns += 1;
      return true;
    },
    launchArgs: () => ["serve", "--shared"],
    launchEnv: {},
    port: () => 0,
    log: () => {},
    complete: async () => {},
  });

  blocks = [{ packageId: "browser", active: 2, closing: 1 }];
  await assert.rejects(
    () => restarter.prepare({ instanceId: "inst-1", expectedVersion: CLI_VERSION, automatic: false }),
    (err: any) => {
      assert.equal(err.code, "STORAGE_BUSY");
      assert.match(err.message, /browser: 2 active, 1 closing/);
      assert.deepEqual(err.details.affectedPackages, [{ packageId: "browser", active: 2, closing: 1 }]);
      assert.match(String(err.hint), /close/i);
      return true;
    }
  );

  // 版本核对通过后才被持有：第二次检查同样拒绝，仍未停机
  blocks = [];
  const pending = restarter.prepare({ instanceId: "inst-1", expectedVersion: CLI_VERSION, automatic: false });
  blocks = [{ packageId: "mysql", active: 1, closing: 0 }];
  await assert.rejects(pending, (err: any) => err.code === "STORAGE_BUSY" && err.details.affectedPackages[0].packageId === "mysql");
  assert.equal(shutdowns, 0);
});

test("无租约的手动重启沿用原流程；未提供租约计数的实例视为无租约", async () => {
  const restarter = createServerRestarter({
    name: "local-shared",
    auto: false,
    activeRuns: () => 0,
    isStopping: () => false,
    shutdown: async () => true,
    launchArgs: () => ["serve", "--shared"],
    launchEnv: {},
    port: () => 0,
    log: () => {},
    complete: async () => {},
  });
  const plan = await restarter.prepare({ instanceId: "inst-1", expectedVersion: CLI_VERSION, automatic: false });
  assert.equal(plan.deferred, false);
  // 计划未激活前不会进入停机
  assert.equal(typeof plan.activate, "function");
});
