import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const rootDir = resolve(import.meta.dirname, "..");
const sdkDist = join(rootDir, "packages", "sdk", "dist", "index.js");

if (!existsSync(sdkDist)) {
  console.log("[TEST PRELOAD] Monorepo dist not found, auto-building packages before tests...");
  const proc = spawnSync(process.execPath, [join(rootDir, "scripts", "build.ts")], {
    cwd: rootDir,
    stdio: "inherit",
  });
  if (proc.status !== 0) {
    throw new Error("Failed to auto-build packages in test preload");
  }
}

// Register loader hooks in Node
import { register } from "node:module";
try {
  const loaderUrl = pathToFileURL(join(rootDir, "scripts", "test-loader.mjs")).href;
  register(loaderUrl);
} catch {
  // Ignore if already registered
}

/**
 * 文件级退出看门狗。
 *
 * node:test 的 --test-timeout 只约束单个测试与钩子，测试文件子进程本身没有超时：
 * 一旦用例遗留了仍被引用的句柄（典型是未退出的子进程及其 stdio 管道），父运行器会无限等待。
 * 这里在全部用例结束后武装一个不阻止退出的计时器：进程正常退出则无事发生；
 * 仍在存活则转储活动资源、按 PID 回收本进程拉起的子进程树，并以非零码退出，
 * 把无限挂起变成带诊断的显式失败。
 */
const EXIT_GRACE_MS = Number(process.env.ACTIONDOCK_TEST_EXIT_GRACE_MS ?? 15_000);

interface LingeringChild {
  pid: number | undefined;
  spawnfile: string;
  spawnargs: string[];
  kill(): void;
}

function findLingeringChildren(): LingeringChild[] {
  const getActiveHandles = (process as unknown as { _getActiveHandles?: () => unknown[] })._getActiveHandles;
  if (typeof getActiveHandles !== "function") return [];
  try {
    return getActiveHandles.call(process).filter((handle): handle is LingeringChild => {
      const child = handle as { constructor?: { name?: string }; exitCode?: number | null; signalCode?: string | null; kill?: () => void };
      return child?.constructor?.name === "ChildProcess" && child.exitCode === null && child.signalCode === null && typeof child.kill === "function";
    });
  } catch {
    return [];
  }
}

function killProcessTree(child: LingeringChild): void {
  if (process.platform === "win32" && child.pid) {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    return;
  }
  try {
    child.kill();
  } catch {}
}

// 由 run-tests.ts 显式授权且只在测试文件子进程中武装（父运行器没有 NODE_TEST_CONTEXT）。
// 武装后立即删除标记：测试拉起的子进程往往同样通过 --import 加载本预加载，不能让它们再次武装，
// 否则 node:test 会在这些工作进程里引导并把二进制协议写进 stdout。
if (process.env.ACTIONDOCK_TEST_EXIT_WATCHDOG !== undefined && process.env.NODE_TEST_CONTEXT !== undefined) {
  delete process.env.ACTIONDOCK_TEST_EXIT_WATCHDOG;
  const { after } = await import("node:test");
  after(function exitWatchdog() {
    const timer = setTimeout(() => {
      let resources: string[] = [];
      try {
        resources = process.getActiveResourcesInfo();
      } catch {}
      console.error(
        `[TEST PRELOAD] 测试文件进程在全部用例结束 ${EXIT_GRACE_MS}ms 后仍未退出，活动资源：${JSON.stringify(resources)}`
      );
      for (const child of findLingeringChildren()) {
        console.error(
          `[TEST PRELOAD] 回收未退出的子进程 pid=${child.pid} ${child.spawnfile} ${child.spawnargs.slice(0, 6).join(" ")}`
        );
        killProcessTree(child);
      }
      process.exit(1);
    }, EXIT_GRACE_MS);
    timer.unref();
  });
}
