import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { initProject } from "@actiondock/core";
import { runCommandSync, type RunCommandResult } from "../../../../scripts/lib/spawn-helper.mjs";
import { runCliAsync, type RunCliResult } from "./run-cli";

export const CLI_BIN_PATH = resolve(import.meta.dirname, "../../bin/ad.js");
export const ECHO_ACTION_SOURCE = `import { defineAction } from "@actiondock/sdk";
export default defineAction(async (input: any) => {
  return { received: input };
});
`;

const ROOT_NODE_MODULES = resolve(import.meta.dirname, "../../../../node_modules");
const deferredCleanupDirs = new Set<string>();

export interface FixtureActionSpec {
  entry?: string;
  source?: string;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  uses?: string[];
  annotations?: Record<string, unknown>;
}

export interface FixturePlaybookSpec {
  entry?: string;
  content?: string;
  description?: string;
  actions?: string[];
}

export interface FixturePackageSpec {
  id: string;
  name?: string;
  version?: string;
  description?: string;
  $schema?: string;
  schemaVersion?: number;
  actionsDir?: string;
  actions?: Record<string, FixtureActionSpec>;
  playbooks?: Record<string, FixturePlaybookSpec>;
  config?: Record<string, unknown>;
  files?: string[];
}

export interface CliRunOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  stdin?: string | Buffer;
}

export interface CliWorkspaceOptions {
  prefix: string;
  parentDir?: string;
  withHome?: boolean;
  withDataDir?: boolean;
  linkNodeModules?: boolean;
  init?: { id: string; name?: string; description?: string };
  fixture?: FixturePackageSpec;
  actions?: Record<string, FixtureActionSpec>;
  cleanupMode?: "retry" | "deferred" | "strict";
}

export interface CliWorkspace {
  dir: string;
  home?: string;
  dataDir?: string;
  runInproc: (args: string[], opts?: CliRunOptions) => Promise<RunCliResult>;
  runSubprocess: (args: string[], opts?: CliRunOptions) => RunCommandResult;
  cleanup: () => Promise<void>;
}

/** 将 monorepo 根 node_modules 以 junction 方式链接至目标目录（Windows 无需管理员权限） */
export function linkRootNodeModules(targetDir: string): void {
  const linkPath = join(targetDir, "node_modules");
  if (existsSync(ROOT_NODE_MODULES) && !existsSync(linkPath)) {
    symlinkSync(ROOT_NODE_MODULES, linkPath, "junction");
  }
}

/** 快速非阻塞清理目录：遇到 Windows 短暂句柄占用时延后回收 */
export function safeCleanDir(targetDir?: string): void {
  if (!targetDir || !existsSync(targetDir)) return;
  try {
    rmSync(targetDir, { recursive: true, force: true, maxRetries: 1, retryDelay: 10 });
  } catch {
    deferredCleanupDirs.add(targetDir);
  }
}

/** 冲刷延后清理队列（通常在套件 after 钩子调用） */
export function flushDeferredCleanup(): void {
  for (const dir of deferredCleanupDirs) {
    if (existsSync(dir)) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 1, retryDelay: 10 });
      } catch {}
    }
  }
  deferredCleanupDirs.clear();
}

/** 异步重试清理目录：兼容 Windows 子进程与 SQLite 句柄释放延迟 */
export async function cleanDirWithRetry(targetDir?: string): Promise<void> {
  if (!targetDir || !existsSync(targetDir)) return;
  try {
    rmSync(targetDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    await new Promise((r) => setTimeout(r, 200));
    try {
      rmSync(targetDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {}
  }
}

function writeTextFile(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf-8");
}

function materializeActions(dir: string, actions: Record<string, FixtureActionSpec>) {
  const entries: Record<string, Record<string, unknown>> = {};
  for (const [id, { source, entry = `actions/${id}.ts`, ...rest }] of Object.entries(actions)) {
    if (source !== undefined) writeTextFile(join(dir, entry), source);
    entries[id] = { entry, ...rest };
  }
  return entries;
}

/** 写入动作源码文件并将声明合并至已有 actiondock.json */
export function addPackageActions(dir: string, actions: Record<string, FixtureActionSpec>): void {
  const configPath = join(dir, "actiondock.json");
  const manifest = JSON.parse(existsSync(configPath) ? readFileSync(configPath, "utf-8") : "{}");
  manifest.actions = { ...(manifest.actions || {}), ...materializeActions(dir, actions) };
  writeFileSync(configPath, JSON.stringify(manifest, null, 2), "utf-8");
}

/** 写入最小工程清单及可选动作、规程夹具文件 */
export function writePackageFixture(dir: string, spec: FixturePackageSpec): void {
  const { actions, playbooks, name, version, ...rest } = spec;
  const manifest: Record<string, unknown> = {
    ...rest,
    name: name ?? spec.id,
    version: version ?? "1.0.0",
  };
  if (actions) manifest.actions = materializeActions(dir, actions);
  if (playbooks) {
    const entries: Record<string, Record<string, unknown>> = {};
    for (const [id, { content, entry = `playbooks/${id}.md`, ...pbRest }] of Object.entries(playbooks)) {
      if (content !== undefined) writeTextFile(join(dir, entry), content);
      entries[id] = { entry, ...pbRest };
    }
    manifest.playbooks = entries;
  }
  writeFileSync(join(dir, "actiondock.json"), JSON.stringify(manifest, null, 2), "utf-8");
}

/** 创建隔离 CLI 测试工作区，显式区分进程内（runInproc）与真实子进程（runSubprocess）执行 */
export function createCliWorkspace(opts: CliWorkspaceOptions): CliWorkspace {
  const base = opts.parentDir ?? tmpdir();
  const dir = mkdtempSync(join(base, opts.prefix));
  const home = opts.withHome ? mkdtempSync(join(base, `${opts.prefix}home-`)) : undefined;
  const dataDir = opts.withDataDir ? mkdtempSync(join(base, `${opts.prefix}data-`)) : undefined;
  const dirs = [home, dataDir, dir].filter((d): d is string => Boolean(d));

  try {
    if (opts.linkNodeModules) linkRootNodeModules(dir);
    if (opts.init) initProject(dir, opts.init);
    if (opts.fixture) writePackageFixture(dir, opts.fixture);
    if (opts.actions) addPackageActions(dir, opts.actions);
  } catch (err) {
    for (const d of dirs) safeCleanDir(d);
    throw err;
  }

  const mode = opts.cleanupMode ?? "retry";

  return {
    dir,
    home,
    dataDir,
    runInproc: (args, runOpts) => {
      const mergedEnv =
        home || runOpts?.env ? { ...(home ? { ACTIONDOCK_HOME: home } : {}), ...runOpts?.env } : undefined;
      return runCliAsync(args, runOpts?.cwd ?? dir, mergedEnv, runOpts?.stdin);
    },
    runSubprocess: (args, runOpts) => {
      const env: NodeJS.ProcessEnv = { ...process.env, ...(home ? { ACTIONDOCK_HOME: home } : {}), ...runOpts?.env };
      if (runOpts?.env) {
        for (const [k, v] of Object.entries(runOpts.env)) {
          if (v === undefined) delete env[k];
        }
      }
      const stdin =
        runOpts?.stdin !== undefined
          ? Buffer.isBuffer(runOpts.stdin) ? runOpts.stdin : Buffer.from(runOpts.stdin)
          : undefined;
      return runCommandSync([process.execPath, CLI_BIN_PATH, ...args], {
        cwd: runOpts?.cwd ?? dir,
        env,
        stdin,
        stdout: "pipe",
        stderr: "pipe",
      });
    },
    cleanup: async () => {
      if (mode === "deferred") {
        for (const d of dirs) safeCleanDir(d);
        return;
      }
      if (mode === "strict") {
        let firstError: unknown;
        for (const d of dirs) {
          try {
            if (existsSync(d)) rmSync(d, { recursive: true, force: true });
          } catch (err) {
            firstError ??= err;
          }
        }
        if (firstError !== undefined) throw firstError;
        return;
      }
      for (const d of dirs) await cleanDirWithRetry(d);
    },
  };
}

/** 创建带严格清理语义的临时工作区并在回调结束后确定性回收 */
export async function withTempWorkspace<T>(
  opts: CliWorkspaceOptions,
  fn: (ws: CliWorkspace) => Promise<T> | T
): Promise<T> {
  const ws = createCliWorkspace({ cleanupMode: "strict", ...opts });
  try {
    return await fn(ws);
  } finally {
    await ws.cleanup();
  }
}
