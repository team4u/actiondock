import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { linkPackage } from "@actiondock/core/registry";
import {
  discoverReusableServer,
  LOCAL_SHARED_SERVER_NAME,
  readServerRecord,
  removeServerRecord,
} from "@actiondock/core/server";

export const CLI_PATH = resolve(import.meta.dirname, "../../bin/ad.js");
const ROOT_NODE_MODULES = resolve(import.meta.dirname, "../../../../node_modules");

export interface StartServeOptions {
  args: string[];
  cwd: string;
  env?: Record<string, string | undefined>;
  host?: string;
  healthToken?: string;
  healthPath?: string;
  readyWhen?: (stdout: string, stderr: string) => boolean;
  timeoutMs?: number;
}

export interface ServeHandle {
  url: string;
  port: number;
  proc: ChildProcess;
  stdout: () => string;
  stderr: () => string;
  stop: () => Promise<void>;
}

export interface McpHttpResponse {
  status: number;
  data: any;
  sessionId: string | null;
  rawText: string;
}

export interface ServeActionFixture {
  entry?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  source?: string;
  run?: string;
}

export interface ServePlaybookFixture {
  entry?: string;
  description?: string;
  content: string;
}

export interface ServePackageSpec {
  id: string;
  name?: string;
  version?: string;
  actions?: Record<string, ServeActionFixture>;
  playbooks?: Record<string, ServePlaybookFixture>;
  config?: Record<string, unknown>;
  server?: Record<string, unknown>;
  linkToHome?: string;
}

const LISTENING_PORT = /\* Listening on:\s+https?:\/\/\S+:(\d+)/;

/** 从 ad serve 启动横幅回读实际监听端口；尚未打印横幅时返回 undefined。 */
export function readListeningPort(stdout: string): number | undefined {
  const match = LISTENING_PORT.exec(stdout);
  return match ? Number(match[1]) : undefined;
}

export async function stopChildProcess(proc?: ChildProcess, killAfterMs = 500): Promise<void> {
  if (!proc || !proc.pid || proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise<void>((resolveExit) => {
    let settled = false;
    let killTimer: NodeJS.Timeout | null = null;
    let finalTimer: NodeJS.Timeout | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      if (finalTimer) clearTimeout(finalTimer);
      proc.off("exit", finish);
      proc.off("error", finish);
      resolveExit();
    };
    proc.once("exit", finish);
    proc.once("error", finish);
    try {
      proc.kill("SIGTERM");
    } catch {
      finish();
      return;
    }
    killTimer = setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) {
        try {
          proc.kill("SIGKILL");
        } catch {
          finish();
          return;
        }
      }
      finalTimer = setTimeout(finish, 1000);
    }, killAfterMs);
  });
}
/** 基于 process.kill(pid, 0) 的存活探测：仅 ESRCH 视为已退出，权限不足等异常保守视为存活。 */
export function isPidAlive(pid: number | undefined): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code !== "ESRCH";
  }
}

/** 有界轮询直到条件成立：超时返回 false，不抛错，由调用方决定后续处置。 */
export async function waitUntil(read: () => boolean | Promise<boolean>, timeoutMs: number, intervalMs = 50): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (await read()) return true;
    if (Date.now() >= deadline) return false;
    await delay(intervalMs);
  }
}

/** 有界等待进程退出：超时返回 false，不抛错。 */
export async function waitForProcessExit(pid: number | undefined, timeoutMs: number): Promise<boolean> {
  return waitUntil(() => !isPidAlive(pid), timeoutMs);
}

/**
 * 等待已知 PID 的进程退出；超时后只按该 PID 终止并再等待，仍存活则如实抛错。
 * 仅用于本测试已经确认过身份的进程（刚停掉的实例、登记过的子进程）。
 */
export async function ensureProcessExited(pid: number, timeoutMs: number): Promise<void> {
  if (await waitForProcessExit(pid, timeoutMs)) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {}
  if (!(await waitForProcessExit(pid, 3_000))) {
    throw new Error(`Process ${pid} did not exit within ${timeoutMs + 3_000}ms`);
  }
}

/**
 * 停止本测试拉起的共享实例并确认其进程真正退出。
 *
 * 注册记录移除只代表实例停止服务；Windows 上进程随后的退出仍需时间，期间它继续持有
 * 从调用方工作目录继承来的 cwd 与数据目录内已打开的文件，此时删除临时目录会报 EPERM/EBUSY。
 * 等待超时后只按记录中的 PID 终止（仅在已确认该实例存活的情况下），绝不按名称扫杀。
 */
export async function stopSharedServer(options: { name?: string; customHome?: string; timeoutMs?: number } = {}): Promise<void> {
  const name = options.name ?? LOCAL_SHARED_SERVER_NAME;
  const customHome = options.customHome;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const record = await readServerRecord(name, { customHome });
  if (!record) return;

  const live = await discoverReusableServer(name, { customHome });
  if (live.alive) {
    await fetch(`${live.record.url}/_control/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${live.record.token}` },
      body: "{}",
      signal: AbortSignal.timeout(5_000),
    }).catch(() => {});

    await waitUntil(async () => !(await readServerRecord(name, { customHome })), timeoutMs);
    await ensureProcessExited(record.pid, timeoutMs);
  }
  await removeServerRecord(name, { customHome, expectedInstanceId: record.instanceId }).catch(() => {});
}

/** 按 PID 终止整棵进程树：Windows 的 process.kill 不会传递给孙进程，只能借助 taskkill /T。 */
function killProcessTree(proc: ChildProcess): void {
  if (process.platform === "win32") {
    if (proc.pid) spawnSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
    return;
  }
  try {
    proc.kill("SIGKILL");
  } catch {}
}

function waitForChildExit(proc: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolveExit) => {
    const exited = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    const finish = (didExit: boolean) => {
      clearTimeout(timer);
      proc.off("exit", exited);
      proc.off("error", exited);
      resolveExit(didExit);
    };
    proc.once("exit", exited);
    proc.once("error", exited);
  });
}

/**
 * 终止本测试拉起的子进程：先关闭 stdin 让 STDIO 桥接器按协议自行退出，
 * 宽限期内未退出再按 PID 回收进程树，最后有界等待退出。
 * 未关闭的子进程管道会让测试文件进程永不退出，进而拖死整个测试运行器。
 */
export async function terminateChildTree(proc: ChildProcess | undefined, options: { graceMs?: number } = {}): Promise<void> {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  if (proc.stdin && !proc.stdin.destroyed) {
    try {
      proc.stdin.end();
    } catch {}
  }
  if (await waitForChildExit(proc, options.graceMs ?? 3_000)) return;
  killProcessTree(proc);
  if (!(await waitForChildExit(proc, 5_000))) {
    throw new Error(`Child process ${proc.pid} did not exit after termination`);
  }
}

/** 延后回收队列：进程退出时再试一次 */
const deferredCleanupDirs = new Set<string>();
process.on("exit", flushDeferredCleanup);

function flushDeferredCleanup(): void {
  for (const dir of deferredCleanupDirs) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {}
  }
  deferredCleanupDirs.clear();
}

/**
 * 递归删除临时目录：Windows 上句柄释放有延迟，退出中的进程、杀毒与索引等过滤驱动都会短暂占用目录或文件。
 * 调用方已确认相关进程退出后，按 EBUSY/EPERM/ENOTEMPTY 有界重试约 10 秒；仍被占用时输出警告并登记为
 * 进程退出时再试，不让环境性占用把用例判为失败（与 temp-workspace 的延后回收口径一致，但保留可见告警）。
 */
export function removeDirWithRetry(targetDir: string): void {
  if (!existsSync(targetDir)) return;
  try {
    rmSync(targetDir, { recursive: true, force: true, maxRetries: 50, retryDelay: 200 });
    return;
  } catch (err: any) {
    console.warn(`[serve-harness] 目录暂时无法删除（${err?.code ?? err}），已登记为进程退出时重试：${targetDir}`);
    deferredCleanupDirs.add(targetDir);
  }
}

/**
 * 回收共享实例测试夹具：先回收桥接子进程，再停共享实例并等待其进程退出，最后删除临时目录。
 * 各步互不阻断，失败聚合抛出。node:test 的 after 钩子在首个失败处中断后续钩子，
 * 若把桥接器回收放在单独钩子里，一旦目录清理失败就会跳过 stdin 关闭，
 * 残留的 ad mcp 管道会让测试文件进程永不退出，进而拖死整个测试运行器。
 */
export async function cleanupSharedFixture(dir: string, home: string, children: ChildProcess[]): Promise<void> {
  const errors: unknown[] = [];
  for (const child of children) {
    try {
      await terminateChildTree(child);
    } catch (err) {
      errors.push(err);
    }
  }
  try {
    await stopSharedServer({ customHome: home });
  } catch (err) {
    errors.push(err);
  }
  try {
    removeDirWithRetry(dir);
  } catch (err) {
    errors.push(err);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "fixture cleanup failed");
}

/**
 * 拉起 ad serve 子进程并等待就绪。
 *
 * 端口始终由服务以 --port 0 在绑定时向内核申请，并发用例各自拿到互不冲突的端口，
 * 夹具再从启动横幅回读实际端口。此前由夹具先探测空闲端口、关闭后再交给子进程监听，
 * 探测与监听之间的间隙会让并发用例拿到同一端口：一方 EADDRINUSE，
 * 另一方的模拟服务则收到外来的就绪探测。
 */
export async function startServeProcess(options: StartServeOptions): Promise<ServeHandle> {
  const host = options.host ?? "127.0.0.1";
  const timeoutMs = options.timeoutMs ?? 15_000;

  const env: NodeJS.ProcessEnv = { ...process.env };
  if (options.env) {
    for (const [key, value] of Object.entries(options.env)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
  }

  const proc = spawn(
    process.execPath,
    [CLI_PATH, "serve", "--port", "0", "--host", host, ...options.args],
    { cwd: options.cwd, env, stdio: ["ignore", "pipe", "pipe"] }
  );

  let stdoutBuf = "";
  let stderrBuf = "";
  const state: { exited: boolean; exitInfo: string; spawnErr: Error | null } = {
    exited: false,
    exitInfo: "",
    spawnErr: null,
  };

  proc.stdout?.on("data", (chunk) => {
    stdoutBuf += chunk.toString();
  });
  proc.stderr?.on("data", (chunk) => {
    stderrBuf += chunk.toString();
  });
  proc.once("exit", (code, signal) => {
    state.exited = true;
    state.exitInfo = `code=${code} signal=${signal}`;
  });
  proc.once("error", (err) => {
    state.spawnErr = err;
  });

  let stopPromise: Promise<void> | undefined;
  const stop = () => (stopPromise ??= stopChildProcess(proc));

  const headers: Record<string, string> = options.healthToken
    ? { Authorization: `Bearer ${options.healthToken}` }
    : {};
  const deadline = Date.now() + timeoutMs;
  let lastStatus = 0;
  let port: number | undefined;

  while (Date.now() < deadline) {
    if (state.spawnErr) {
      await stop();
      throw new Error(`ad serve failed to spawn: ${state.spawnErr.message}`);
    }
    if (state.exited) {
      await new Promise((r) => setTimeout(r, 50));
      throw new Error(
        `ad serve exited before ready (${state.exitInfo}).\nstdout: ${stdoutBuf.slice(-800)}\nstderr: ${stderrBuf.slice(-800)}`
      );
    }
    port ??= readListeningPort(stdoutBuf);
    let healthStatus = 0;
    if (port !== undefined) {
      try {
        const remaining = Math.max(500, deadline - Date.now());
        const res = await fetch(`http://${host}:${port}${options.healthPath ?? "/api/v2/health"}`, {
          headers,
          signal: AbortSignal.timeout(Math.min(2000, remaining)),
        });
        healthStatus = res.status;
        lastStatus = healthStatus;
        await res.body?.cancel().catch(() => {});
      } catch {
        // 服务尚未就绪，继续轮询
      }
    }
    if (healthStatus === 200 && port !== undefined) {
      try {
        if (!options.readyWhen || options.readyWhen(stdoutBuf, stderrBuf)) {
          const url = `http://${host}:${port}`;
          return { url, port, proc, stdout: () => stdoutBuf, stderr: () => stderrBuf, stop };
        }
      } catch (err) {
        await stop();
        throw err;
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  await stop();
  const progress = port === undefined ? "no listening banner" : `last health status=${lastStatus}`;
  throw new Error(
    `ad serve not ready within ${timeoutMs}ms (${progress}).\nstdout: ${stdoutBuf.slice(-800)}\nstderr: ${stderrBuf.slice(-800)}`
  );
}

export function parseMcpSsePayload(rawText: string): any {
  const trimmed = rawText.trim();
  if (
    trimmed.startsWith("event:") ||
    trimmed.startsWith("data:") ||
    trimmed.startsWith("id:") ||
    trimmed.startsWith(":")
  ) {
    const dataLine = trimmed
      .split(/\r?\n/)
      .find((line) => line.startsWith("data:") && line.slice(5).trim().length > 0);
    if (dataLine) return JSON.parse(dataLine.slice(5).trim());
  }
  return JSON.parse(trimmed);
}

export async function sendMcpHttpRequest(
  url: string,
  token: string,
  payload: unknown,
  sessionId?: string | null
): Promise<McpHttpResponse> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;

  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(payload) });
  const nextSessionId = res.headers.get("mcp-session-id") || sessionId || null;
  const rawText = await res.text();
  let data: any = null;
  try {
    data = parseMcpSsePayload(rawText);
  } catch {
    // 非 JSON 或空白响应由调用方按 status/rawText 断言
  }
  return { status: res.status, data, sessionId: nextSessionId, rawText };
}

let mcpRequestSeq = 0;

export function sendMcpRpc(
  url: string,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  sessionId?: string | null,
  id = `mcp-${++mcpRequestSeq}`
): Promise<McpHttpResponse> {
  return sendMcpHttpRequest(url, token, { jsonrpc: "2.0", id, method, params }, sessionId);
}

export function initMcpHttp(
  url: string,
  token: string,
  options?: { id?: string; protocolVersion?: string; clientName?: string }
): Promise<McpHttpResponse> {
  return sendMcpRpc(
    url,
    token,
    "initialize",
    {
      protocolVersion: options?.protocolVersion ?? "2026-07-28",
      capabilities: {},
      clientInfo: { name: options?.clientName ?? "test-client", version: "1.0.0" },
    },
    undefined,
    options?.id
  );
}

export function linkRootNodeModules(targetDir: string): void {
  const linkPath = join(targetDir, "node_modules");
  if (existsSync(ROOT_NODE_MODULES) && !existsSync(linkPath)) {
    symlinkSync(ROOT_NODE_MODULES, linkPath, "junction");
  }
}

export function createTempDir(prefix: string, cleanupList?: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupList?.push(dir);
  return dir;
}

export function cleanupTempDirs(dirs: string[]): void {
  for (const dir of dirs) {
    if (dir && existsSync(dir)) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
      } catch {
        // 忽略临时目录清理异常
      }
    }
  }
}

export async function writeServePackage(dir: string, spec: ServePackageSpec): Promise<void> {
  linkRootNodeModules(dir);
  const manifest: Record<string, unknown> = {
    id: spec.id,
    name: spec.name ?? spec.id,
    version: spec.version ?? "1.0.0",
    schemaVersion: 2,
  };

  if (spec.actions) {
    const manifestActions: Record<string, Record<string, unknown>> = {};
    for (const [actionId, action] of Object.entries(spec.actions)) {
      const entry = action.entry ?? `actions/${actionId}.ts`;
      const entryPath = join(dir, entry);
      mkdirSync(dirname(entryPath), { recursive: true });
      const source =
        action.source ??
        `import { defineAction } from "@actiondock/sdk";\nexport default defineAction({\n  id: ${JSON.stringify(actionId)},\n${action.description ? `  description: ${JSON.stringify(action.description)},\n` : ""}  ${action.run ?? "async run() { return {}; }"},\n});\n`;
      writeFileSync(entryPath, source);
      manifestActions[actionId] = {
        entry,
        ...(action.description !== undefined ? { description: action.description } : {}),
        ...(action.inputSchema !== undefined ? { inputSchema: action.inputSchema } : {}),
      };
    }
    manifest.actions = manifestActions;
  }

  if (spec.playbooks) {
    const manifestPlaybooks: Record<string, Record<string, unknown>> = {};
    for (const [playbookId, pb] of Object.entries(spec.playbooks)) {
      const entry = pb.entry ?? `playbooks/${playbookId}.md`;
      const entryPath = join(dir, entry);
      mkdirSync(dirname(entryPath), { recursive: true });
      writeFileSync(entryPath, pb.content);
      manifestPlaybooks[playbookId] = {
        entry,
        ...(pb.description !== undefined ? { description: pb.description } : {}),
      };
    }
    manifest.playbooks = manifestPlaybooks;
  }

  if (spec.config !== undefined) manifest.config = spec.config;
  if (spec.server !== undefined) manifest.server = spec.server;

  writeFileSync(join(dir, "actiondock.json"), JSON.stringify(manifest, null, 2));
  if (spec.linkToHome) {
    await linkPackage(dir, spec.linkToHome);
  }
}
