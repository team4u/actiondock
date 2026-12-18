import { existsSync, readdirSync, statSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const rootDir = resolve(import.meta.dirname, "..");
const preloadScript = join(rootDir, "scripts", "test-preload.ts");
const buildScript = join(rootDir, "scripts", "build.ts");

function ensureBuild(): void {
  const sdkDist = join(rootDir, "packages", "sdk", "dist", "index.js");
  if (!existsSync(sdkDist)) {
    console.log("[TEST] Monorepo dist not found, auto-building packages...");
    const proc = spawnSync(process.execPath, [buildScript], {
      cwd: rootDir,
      stdio: "inherit",
    });
    if (proc.status !== 0) {
      console.error("[ERROR] Pre-test build failed");
      process.exit(1);
    }
  }
}

function scanTestFiles(dir: string): string[] {
  const results: string[] = [];
  if (!existsSync(dir)) return results;

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && entry.name !== "dist" && entry.name !== ".git") {
        results.push(...scanTestFiles(fullPath));
      }
    } else if (entry.isFile() && entry.name.endsWith(".test.ts")) {
      results.push(fullPath);
    }
  }

  return results;
}

function discoverAllTests(): string[] {
  const testFiles: string[] = [];

  // Scan packages/*/test/
  const packagesDir = join(rootDir, "packages");
  if (existsSync(packagesDir)) {
    for (const pkg of readdirSync(packagesDir, { withFileTypes: true })) {
      if (pkg.isDirectory()) {
        const testDir = join(packagesDir, pkg.name, "test");
        testFiles.push(...scanTestFiles(testDir));
      }
    }
  }

  // Scan examples/*/tests/
  const examplesDir = join(rootDir, "examples");
  if (existsSync(examplesDir)) {
    for (const ex of readdirSync(examplesDir, { withFileTypes: true })) {
      if (ex.isDirectory()) {
        const testDir = join(examplesDir, ex.name, "tests");
        testFiles.push(...scanTestFiles(testDir));
      }
    }
  }

  return testFiles.sort();
}

async function main() {
  ensureBuild();

  const userArgs = process.argv.slice(2);
  let targetFiles: string[] = [];

  if (userArgs.length > 0) {
    // If user passed specific files or patterns
    const all = discoverAllTests();
    for (const arg of userArgs) {
      const resolved = resolve(arg);
      if (existsSync(resolved)) {
        if (statSync(resolved).isDirectory()) {
          targetFiles.push(...scanTestFiles(resolved));
        } else {
          targetFiles.push(resolved);
        }
      } else {
        const filtered = all.filter((f) => f.includes(arg));
        targetFiles.push(...filtered);
      }
    }
    targetFiles = Array.from(new Set(targetFiles));
  } else {
    targetFiles = discoverAllTests();
  }

  if (targetFiles.length === 0) {
    console.warn("[WARN] No test files found.");
    process.exit(0);
  }

  const concurrencyEnv = process.env.ACTIONDOCK_TEST_CONCURRENCY;
  const concurrency = concurrencyEnv
    ? parseInt(concurrencyEnv, 10)
    : Math.max(1, availableParallelism());

  console.log(
    `[TEST] Running ${targetFiles.length} test files via Node.js native test runner (concurrency: ${concurrency})...\n`
  );

  const nodeArgs = [
    "--no-deprecation",
    `--test-concurrency=${concurrency}`,
    // 单个测试与钩子的超时上限：防止环境性挂起（如 CI 慢速 runner 上等待条件永不满足）拖死单个用例。
    // 测试文件子进程本身没有超时，遗留句柄导致的文件进程不退出由 test-preload.ts 的退出看门狗兜底
    `--test-timeout=${process.env.ACTIONDOCK_TEST_FILE_TIMEOUT_MS || 300000}`,
    "--import",
    // Windows 兼容：--import 说明符按 URL 解析，裸绝对路径（D:\...）会被当成
    // "d:" 协议导致 ERR_UNSUPPORTED_ESM_URL_SCHEME，必须转为 file:// URL
    pathToFileURL(preloadScript).href,
    "--test",
    ...targetFiles,
  ];

  const testProc = spawn(process.execPath, nodeArgs, {
    cwd: rootDir,
    stdio: "inherit",
    // 授权 test-preload.ts 的文件级退出看门狗：预加载只在测试文件子进程里武装并立即删除该标记
    env: {
      NODE_COMPILE_CACHE: join(rootDir, "node_modules", ".cache", "actiondock-tests"),
      ...process.env,
      ACTIONDOCK_TEST_EXIT_WATCHDOG: "1",
    },
  });

  testProc.on("exit", (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
    } else {
      process.exit(code ?? 0);
    }
  });
}

main().catch((err) => {
  console.error("[FATAL]", err);
  process.exit(1);
});
