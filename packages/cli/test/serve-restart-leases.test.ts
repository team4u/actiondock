import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createServerRegistryRecord, writeServerRecord } from "@actiondock/core/server";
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

test("prepare 通过后、停机前才出现租约：切换安全取消并精确记录，不停止进程、不启动替换", async () => {
  let blocks: Array<{ packageId: string; active: number; closing: number }> = [];
  let shutdowns = 0;
  let completed = 0;
  const logs: string[] = [];
  let notifyLog: (() => void) | undefined;
  // perform 会先持启动锁并核对登记实例：准备一条与请求实例一致的登记记录
  const customHome = mkdtempSync(join(tmpdir(), "ad-restart-race-"));
  const registeredRecord = createServerRegistryRecord({
    name: "local-shared",
    instanceId: "inst-1",
    pid: process.pid,
    url: "http://127.0.0.1:1",
    token: "token-for-test",
    reusable: true,
  });
  await writeServerRecord(registeredRecord, { customHome });
  const restarter = createServerRestarter({
    name: "local-shared",
    customHome,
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
    log: (message) => {
      logs.push(message);
      notifyLog?.();
    },
    complete: async () => {
      completed += 1;
    },
  });
  try {

    const plan = await restarter.prepare({ instanceId: "inst-1", expectedVersion: CLI_VERSION, automatic: false });
    // 确认受理后才被持有的会话：停机前的同步段发现租约
    blocks = [{ packageId: "browser", active: 1, closing: 0 }];
    const logged = new Promise<void>((resolve) => {
      notifyLog = resolve;
    });
    plan.activate();
    await logged;
    assert.equal(shutdowns, 0, "未停止旧实例");
    assert.equal(completed, 0, "未进入切换完成流程");
    assert.ok(logs.some((line) => line.includes("cancelled before shutdown") && line.includes("browser: 1 active")), logs.join("\n"));

    // 取消后 pending 已清除：租约归零不会自动重放这次手动请求，实例继续存活；操作者可重新发起
    blocks = [];
    restarter.onRunsSettled();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(shutdowns, 0, "没有自动重放被取消的手动重启");
    assert.equal(logs.length, 1, "没有再次进入切换流程");
    const retried = await restarter.prepare({ instanceId: "inst-1", expectedVersion: CLI_VERSION, automatic: false });
    assert.equal(typeof retried.activate, "function");
    assert.equal(shutdowns, 0);
  } finally {
    rmSync(customHome, { recursive: true, force: true });
  }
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
