import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { spawn } from "node:child_process";
import fs, { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  acquireProjectLock,
  beginTransaction,
  hasPendingTransactions,
  hasPendingTransactionsAsync,
  recoverPendingTransactions,
} from "../src/project/transactions";

describe("原子事务快照与崩溃恢复", () => {
  const tempDir = join(process.cwd(), ".tmp-tx-test-" + Date.now());

  beforeEach(() => {
    mkdirSync(tempDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("获取排他锁并阻止并发加锁", () => {
    const release1 = acquireProjectLock(tempDir);
    assert.strictEqual(existsSync(join(tempDir, ".actiondock", "project.lock")), true);

    // 同一进程再次加锁检测活跃 PID 并抛出异常
    assert.throws(() => acquireProjectLock(tempDir), /Project modification lock is held/);

    release1();
    assert.strictEqual(existsSync(join(tempDir, ".actiondock", "project.lock")), false);

    // 释放后可再次加锁
    const release2 = acquireProjectLock(tempDir);
    release2();
  });

  it("正常提交事务并清理事务快照目录", async () => {
    writeFileSync(join(tempDir, "actiondock.json"), JSON.stringify({ id: "test", version: "1.0.0" }));

    const tx = await beginTransaction(tempDir, "test commit");
    assert.strictEqual(hasPendingTransactions(tempDir), true);

    // 修改文件
    writeFileSync(join(tempDir, "actiondock.json"), JSON.stringify({ id: "test", version: "1.1.0" }));

    await tx.commit();
    assert.strictEqual(hasPendingTransactions(tempDir), false);

    const after = JSON.parse(readFileSync(join(tempDir, "actiondock.json"), "utf-8"));
    assert.strictEqual(after.version, "1.1.0");
  });

  it("事务回滚恢复旧快照并清理新生成的文件", async () => {
    writeFileSync(join(tempDir, "actiondock.json"), JSON.stringify({ id: "test", version: "1.0.0" }));

    const tx = await beginTransaction(tempDir, "test rollback");

    // 修改旧文件并新建文件
    writeFileSync(join(tempDir, "actiondock.json"), JSON.stringify({ id: "test", version: "2.0.0" }));
    writeFileSync(join(tempDir, "actiondock.lock.json"), JSON.stringify({ lockfileVersion: 1 }));

    // 回滚（单测中禁用外部网络安装 frozenInstall: false）
    await tx.rollback({ frozenInstall: false });

    const content = JSON.parse(readFileSync(join(tempDir, "actiondock.json"), "utf-8"));
    assert.strictEqual(content.version, "1.0.0");
    // 新生成的文件应被清理删除
    assert.strictEqual(existsSync(join(tempDir, "actiondock.lock.json")), false);
    assert.strictEqual(hasPendingTransactions(tempDir), false);
  });

  it("模拟异常崩溃在下一次启动或修改前依据事务日志恢复快照", async () => {
    writeFileSync(join(tempDir, "actiondock.json"), JSON.stringify({ id: "test", version: "1.0.0" }));

    const tx = await beginTransaction(tempDir, "crash simulation");

    // 模拟破坏性修改
    writeFileSync(join(tempDir, "actiondock.json"), JSON.stringify({ id: "test", version: "damaged" }));

    // 模拟进程直接退出（释放排他锁但未执行 commit 或 rollback，留下 pending 状态）
    tx.releaseLock();
    assert.strictEqual(hasPendingTransactions(tempDir), true);
    assert.strictEqual(await hasPendingTransactionsAsync(tempDir), true);

    // 下次执行恢复
    const recovered = await recoverPendingTransactions(tempDir, { frozenInstall: false });
    assert.strictEqual(recovered.length, 1);
    assert.strictEqual(hasPendingTransactions(tempDir), false);
    assert.strictEqual(await hasPendingTransactionsAsync(tempDir), false);

    const restored = JSON.parse(readFileSync(join(tempDir, "actiondock.json"), "utf-8"));
    assert.strictEqual(restored.version, "1.0.0");
  });

  it("真实多进程并发争抢陈旧工程主锁时，严格保证仅有一个子进程成功接管，其余子进程均被拦截", async () => {
    const lockDir = join(tempDir, ".actiondock", "project.lock");
    mkdirSync(lockDir, { recursive: true });
    // 构造模拟崩溃残留锁文件：PID 99999998 已死亡且超出宽限期
    const staleLockInfo = {
      pid: 99999998,
      sessionToken: "crashed-project-token",
      createdAt: Date.now() - 20000,
    };
    writeFileSync(join(lockDir, "metadata.json"), JSON.stringify(staleLockInfo, null, 2), "utf-8");

    const txModulePath = resolve(import.meta.dirname, "../src/project/transactions.ts");
    const workerScript = join(tempDir, "proj-lock-worker.mjs");
    const workerContent = `
import { acquireProjectLock } from ${JSON.stringify(pathToFileURL(txModulePath).href)};
import readline from "node:readline";

const projectDir = process.argv[2];
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
let release = null;

process.stdout.write("READY\\n");

rl.on("line", (cmd) => {
  const action = cmd.trim();
  if (action === "START") {
    try {
      release = acquireProjectLock(projectDir);
      process.stdout.write("RESULT:SUCCESS\\n");
    } catch (err) {
      process.stdout.write("RESULT:" + (err?.code || "LOCK_FAILED") + "\\n");
      process.exit(0);
    }
  } else if (action === "RELEASE") {
    if (release) {
      release();
    }
    process.exit(0);
  }
});
`;
    writeFileSync(workerScript, workerContent, "utf-8");

    const isBun = Boolean((process as any).isBun || process.versions?.bun);
    const repoRoot = resolve(import.meta.dirname, "../../..");
    const preloadScript = join(repoRoot, "scripts", "test-preload.ts");
    const preloadUrl = pathToFileURL(preloadScript).href;

    const childArgs = isBun
      ? [workerScript, tempDir]
      : ["--no-deprecation", "--import", preloadUrl, workerScript, tempDir];

    const concurrency = 6;
    const procs: ReturnType<typeof spawn>[] = [];
    const results: string[] = [];

    for (let i = 0; i < concurrency; i++) {
      const child = spawn(process.execPath, childArgs, {
        stdio: ["pipe", "pipe", "inherit"],
      });
      procs.push(child);
    }

    const winnerProcs: ReturnType<typeof spawn>[] = [];
    let readyCount = 0;

    try {
      await new Promise<void>((resolvePromise, rejectPromise) => {
        const timeout = setTimeout(() => {
          for (const p of procs) {
            try {
              p.kill("SIGKILL");
            } catch {}
          }
          rejectPromise(
            new Error(`Test timed out waiting for children results (got ${results.length}/${concurrency})`)
          );
        }, 10000);

        for (const child of procs) {
          let buffer = "";
          child.stdout?.on("data", (chunk) => {
            buffer += chunk.toString();
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";

            for (const line of lines) {
              const trimmed = line.trim();
              if (trimmed === "READY") {
                readyCount++;
                if (readyCount === concurrency) {
                  for (const p of procs) {
                    p.stdin?.write("START\n");
                  }
                }
              } else if (trimmed.startsWith("RESULT:")) {
                const res = trimmed.replace("RESULT:", "");
                results.push(res);
                if (res === "SUCCESS") {
                  winnerProcs.push(child);
                }
                if (results.length === concurrency) {
                  clearTimeout(timeout);
                  resolvePromise();
                }
              }
            }
          });

          child.on("error", (err) => {
            clearTimeout(timeout);
            rejectPromise(err);
          });
        }
      });

      const successCount = results.filter((r) => r === "SUCCESS").length;

      for (const w of winnerProcs) {
        (w as any).stdin?.write("RELEASE\n");
      }

      await Promise.all(
        procs.map(
          (p) =>
            new Promise<void>((res) => {
              if (p.exitCode !== null) {
                res();
              } else {
                p.on("exit", () => res());
              }
            })
        )
      );

      assert.strictEqual(successCount, 1);
      assert.strictEqual(results.length, concurrency);

      assert.strictEqual(existsSync(lockDir), false);
    } finally {
      for (const p of procs) {
        try {
          p.kill("SIGKILL");
        } catch {}
      }
    }
  });

  it("当 acquireProjectLock 遇到存活进程持锁抛出 PROJECT_BUSY 错误代码", () => {
    const lockDir = join(tempDir, ".actiondock", "project.lock");
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(
      join(lockDir, "metadata.json"),
      JSON.stringify({
        pid: process.pid,
        sessionToken: "active-holder-token",
        createdAt: Date.now(),
      })
    );

    let caughtErr: any;
    try {
      acquireProjectLock(tempDir);
    } catch (err) {
      caughtErr = err;
    }

    assert.notStrictEqual(caughtErr, undefined);
    assert.strictEqual(caughtErr?.code, "PROJECT_BUSY");
    assert.ok((caughtErr?.message).includes("PROJECT_BUSY"));
  });

  it("当工程锁被存活进程占用（PROJECT_BUSY）时 recoverPendingTransactions 安全返回空数组", async () => {
    const txBaseDir = join(tempDir, ".actiondock", "transactions");
    mkdirSync(txBaseDir, { recursive: true });
    const lockDir = join(tempDir, ".actiondock", "project.lock");
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(
      join(lockDir, "metadata.json"),
      JSON.stringify({
        pid: process.pid,
        sessionToken: "active-holder-token",
        createdAt: Date.now(),
      })
    );

    const res = await recoverPendingTransactions(tempDir);
    assert.deepStrictEqual(res, []);
  });

  it("当 acquireProjectLock 遇到非 busy 文件系统异常时 recoverPendingTransactions 会正确向外抛出", async () => {
    // 用「锁父目录路径被普通文件占用」制造真实的 ENOTDIR 错误,验证非 busy 异常原样透传,严禁静默吞掉
    const blockerDir = join(tempDir, "blocker");
    const blockerPath = join(blockerDir, ".actiondock", "transactions");
    mkdirSync(dirname(blockerPath), { recursive: true });
    writeFileSync(blockerPath, "not a directory");

    let caughtErr: any;
    try {
      await recoverPendingTransactions(blockerDir);
    } catch (err) {
      caughtErr = err;
    }

    assert.notStrictEqual(caughtErr, undefined);
    assert.strictEqual(caughtErr?.code, "ENOTDIR");
  });

  it("当 allowInstall 为 false 且存在待恢复事务时，recoverPendingTransactions 拒绝安装并抛出 PROJECT_RECOVERY_REQUIRED，保留原始文件不变", async () => {
    writeFileSync(join(tempDir, "package.json"), JSON.stringify({ name: "tx-test", version: "1.0.0" }));
    const tx = await beginTransaction(tempDir, "recovery blocked test");

    // 模拟破坏性修改
    writeFileSync(join(tempDir, "package.json"), JSON.stringify({ name: "tx-test", version: "modified-in-tx" }));
    tx.releaseLock();

    assert.strictEqual(hasPendingTransactions(tempDir), true);

    let caughtErr: any;
    try {
      await recoverPendingTransactions(tempDir, { frozenInstall: true, allowInstall: false });
    } catch (err) {
      caughtErr = err;
    }

    assert.notStrictEqual(caughtErr, undefined);
    assert.strictEqual(caughtErr?.code, "PROJECT_RECOVERY_REQUIRED");
    // 事务状态仍应保持 pending，不被篡改
    assert.strictEqual(hasPendingTransactions(tempDir), true);
    // 文件内容保留为未篡改状态（由于拦截在恢复前，文件保持原样）
    const current = JSON.parse(readFileSync(join(tempDir, "package.json"), "utf-8"));
    assert.strictEqual(current.version, "modified-in-tx");
  });

  it("当 signal 已中止时，recoverPendingTransactions 立即以取消语义抛出且不修改任何快照文件与事务状态", async () => {
    writeFileSync(join(tempDir, "package.json"), JSON.stringify({ name: "tx-test", version: "1.0.0" }));
    const tx = await beginTransaction(tempDir, "aborted recovery test");

    // 模拟破坏性修改
    writeFileSync(join(tempDir, "package.json"), JSON.stringify({ name: "tx-test", version: "broken-after-tx" }));
    tx.releaseLock();

    assert.strictEqual(hasPendingTransactions(tempDir), true);

    const txDir = join(tempDir, ".actiondock", "transactions", tx.id);
    const metaBefore = readFileSync(join(txDir, "transaction.json"), "utf-8");
    const snapBefore = readFileSync(join(txDir, "snapshot", "package.json"), "utf-8");

    const controller = new AbortController();
    controller.abort();

    let caughtErr: any;
    try {
      await recoverPendingTransactions(tempDir, {
        frozenInstall: false,
        signal: controller.signal,
      });
    } catch (err) {
      caughtErr = err;
    }

    assert.notStrictEqual(caughtErr, undefined);
    assert.strictEqual(caughtErr?.name, "AbortError");

    // 事务状态与快照文件必须完全未修改，严禁改写
    assert.strictEqual(hasPendingTransactions(tempDir), true);
    const metaAfter = readFileSync(join(txDir, "transaction.json"), "utf-8");
    assert.strictEqual(metaBefore, metaAfter);
    const snapAfter = readFileSync(join(txDir, "snapshot", "package.json"), "utf-8");
    assert.strictEqual(snapBefore, snapAfter);

    // 工作区文件依然保持原样，未被快照覆盖
    const current = JSON.parse(readFileSync(join(tempDir, "package.json"), "utf-8"));
    assert.strictEqual(current.version, "broken-after-tx");
  });

  it("当存在挂起 pending 事务时，beginTransaction 拒绝开启新事务并抛出 PROJECT_RECOVERY_REQUIRED，同时释放锁", async () => {
    writeFileSync(join(tempDir, "package.json"), JSON.stringify({ name: "tx-pending-guard", version: "1.0.0" }));
    const tx1 = await beginTransaction(tempDir, "first pending tx");
    tx1.releaseLock();

    assert.strictEqual(hasPendingTransactions(tempDir), true);

    let caughtErr: any;
    try {
      await beginTransaction(tempDir, "second tx should fail");
    } catch (err) {
      caughtErr = err;
    }

    assert.notStrictEqual(caughtErr, undefined);
    assert.strictEqual(caughtErr?.code, "PROJECT_RECOVERY_REQUIRED");
    assert.ok(caughtErr?.message.includes("pending transaction exists"));

    // 验证锁已被安全释放，而不是被泄漏占用
    const lockDir = join(tempDir, ".actiondock", "project.lock");
    assert.strictEqual(existsSync(lockDir), false);

    // 既有 pending 状态不受影响
    assert.strictEqual(hasPendingTransactions(tempDir), true);
  });
});
