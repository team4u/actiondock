import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { linkPackage } from "@actiondock/core/registry";
import {
  acquireServerStartupLock,
  discoverReusableServer,
  listServerRecords,
  LOCAL_SHARED_SERVER_NAME,
  probeSharedServer,
  readServerRecord,
  readSharedExecutionCapability,
  resolveServerLockPath,
  SHARED_EXECUTION_CAPABILITY,
  type ServerRegistryRecord,
} from "@actiondock/core/server";

/**
 * 阶段一合流的交叉验收：在独立 ACTIONDOCK_HOME 下用真实进程并发 `ad run --shared` 与默认 `ad mcp`，
 * 断言只产生一个实例、每个业务请求只提交一次、一个等待者取消不伤其他等待者，
 * 并核对普通前台 CLI、显式远端与自定义数据目录实例的隔离。
 */

const CLI_PATH = resolve(import.meta.dirname, "../bin/ad.js");
const ROOT_NODE_MODULES = resolve(import.meta.dirname, "../../../node_modules");
const SIGINT_EXIT_CODE = 130;

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

interface CliProcess {
  child: ChildProcess;
  exited: Promise<CliResult>;
  stdout: () => string;
  stderr: () => string;
}

interface ExecutionMark {
  tag: string | null;
  pid: number;
}

interface Fixture {
  dir: string;
  home: string;
  pkg: string;
  /** 登记本测试拉起的子进程，收尾时只按句柄终止 */
  track(child: ChildProcess): void;
}

function baseEnv(home: string, env?: Record<string, string>): NodeJS.ProcessEnv {
  return { ...process.env, ACTIONDOCK_HOME: home, ACTIONDOCK_AUTO_INSTALL: "false", ...(env ?? {}) };
}

function spawnCli(args: string[], options: { cwd: string; home: string; env?: Record<string, string>; stdin?: "pipe" | "ignore" }): CliProcess {
  const child = spawn(process.execPath, [CLI_PATH, ...args], {
    cwd: options.cwd,
    env: baseEnv(options.home, options.env),
    stdio: [options.stdin ?? "ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr!.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const exited = new Promise<CliResult>((resolveExit, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolveExit({ code, stdout, stderr }));
  });
  return { child, exited, stdout: () => stdout, stderr: () => stderr };
}

async function runCli(args: string[], options: { cwd: string; home: string; env?: Record<string, string> }): Promise<CliResult> {
  return spawnCli(args, options).exited;
}

function json<T = any>(result: CliResult): T {
  assert.equal(result.code, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout) as T;
}

function errorEnvelope(result: CliResult): { code: string; message: string; details: Record<string, unknown>; hint?: string } {
  const envelope = JSON.parse(result.stdout);
  assert.equal(envelope.ok, false, result.stderr || result.stdout);
  return { code: envelope.error.code, message: envelope.error.message, details: envelope.error.details ?? {}, hint: envelope.hint };
}

interface Bridge {
  proc: CliProcess;
  stderr: () => string;
  initialize(id: number): Promise<any>;
  list(id: number): Promise<Array<{ name: string; description?: string }>>;
  call(id: number, name: string, args: Record<string, unknown>): Promise<any>;
  close(): Promise<void>;
}

/** 默认 `ad mcp` STDIO 桥接（可附加参数）：按行解析 JSON-RPC 响应。 */
function spawnBridge(options: { cwd: string; home: string; env?: Record<string, string>; args?: string[] }): Bridge {
  const proc = spawnCli(["mcp", ...(options.args ?? [])], { cwd: options.cwd, home: options.home, env: options.env, stdin: "pipe" });
  const messages: any[] = [];
  let buffer = "";
  proc.child.stdout!.on("data", (chunk: string) => {
    buffer += chunk;
    while (true) {
      const nl = buffer.indexOf("\n");
      if (nl === -1) break;
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      try { messages.push(JSON.parse(line)); } catch {}
    }
  });
  const waitFor = async (predicate: (m: any) => boolean, timeoutMs = 30_000): Promise<any> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = messages.find(predicate);
      if (found) return found;
      if (proc.child.exitCode !== null) throw new Error(`ad mcp exited with ${proc.child.exitCode}: ${proc.stderr()}`);
      await delay(25);
    }
    throw new Error(`Timed out waiting for bridge message; stderr=${proc.stderr()}`);
  };
  const send = (message: Record<string, unknown>) => proc.child.stdin!.write(`${JSON.stringify(message)}\n`);
  return {
    proc,
    stderr: proc.stderr,
    initialize: async (id: number) => {
      send({ jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "mixed-cold-start-test", version: "1" } } });
      const response = await waitFor((m) => m.id === id);
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      return response;
    },
    list: async (id: number) => {
      send({ jsonrpc: "2.0", id, method: "tools/list", params: {} });
      const response = await waitFor((m) => m.id === id);
      assert.equal(response.error, undefined, response.error?.message);
      return response.result.tools as Array<{ name: string; description?: string }>;
    },
    call: async (id: number, name: string, args: Record<string, unknown>) => {
      send({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
      return waitFor((m) => m.id === id);
    },
    close: async () => {
      proc.child.stdin!.end();
      const deadline = Date.now() + 5_000;
      while (proc.child.exitCode === null && Date.now() < deadline) await delay(25);
      if (proc.child.exitCode === null) proc.child.kill("SIGTERM");
      await proc.exited;
    },
  };
}

function executionMarks(pkg: string): ExecutionMark[] {
  const path = join(pkg, "executions.log");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as ExecutionMark);
}

/** 写入已登记源码包：echo 追加执行标记并返回宿主进程身份。 */
function writePackage(pkg: string): void {
  mkdirSync(join(pkg, "actions"), { recursive: true });
  if (existsSync(ROOT_NODE_MODULES) && !existsSync(join(pkg, "node_modules"))) {
    symlinkSync(ROOT_NODE_MODULES, join(pkg, "node_modules"), "junction");
  }
  writeFileSync(
    join(pkg, "actions/echo.mjs"),
    `import { appendFileSync } from "node:fs";
export default {
  async run(input) {
    appendFileSync(new URL("../executions.log", import.meta.url), JSON.stringify({ tag: input.tag ?? null, pid: process.pid }) + "\\n");
    return { pid: process.pid, tag: input.tag ?? null };
  },
};
`,
    "utf8"
  );
  writeFileSync(
    join(pkg, "actiondock.json"),
    JSON.stringify({
      schemaVersion: 2,
      id: "demo.mixed",
      name: "demo.mixed",
      version: "1.0.0",
      actions: {
        echo: { entry: "actions/echo.mjs", description: "Append a marker line and return the host process identity", inputSchema: { type: "object", properties: { tag: { type: "string" } } } },
      },
    }, null, 2),
    "utf8"
  );
}

async function until<T>(read: () => Promise<T | undefined> | T | undefined, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await delay(50);
  }
  throw new Error("Timed out waiting for condition");
}

/** 有界等待：超时即失败，不用长时间休眠替代事件等待。 */
async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function fixture(t: TestContext, prefix: string): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const home = join(dir, "home");
  const pkg = join(dir, "pkg");
  mkdirSync(home, { recursive: true });
  writePackage(pkg);
  await linkPackage(pkg, home);
  const children: ChildProcess[] = [];
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    }
    await stopShared(home);
    await rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  return { dir, home, pkg, track: (child: ChildProcess) => children.push(child) };
}

/** 只停止本测试拉起的 local-shared：按注册记录的实例与 PID 停机，不按名称扫杀。 */
async function stopShared(home: string): Promise<void> {
  const record = await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home });
  if (!record) return;
  const live = await discoverReusableServer(LOCAL_SHARED_SERVER_NAME, { customHome: home });
  if (live.alive) {
    await fetch(`${live.record.url}/_control/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${live.record.token}` },
      body: "{}",
      signal: AbortSignal.timeout(5_000),
    }).catch(() => {});
  }
  try {
    await until(async () => (!await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home }) ? true : undefined), 10_000);
    return;
  } catch {
    try {
      process.kill(record.pid, "SIGTERM");
    } catch {}
    await rmSync(join(home, ".actiondock", "servers"), { recursive: true, force: true });
  }
}

async function healthOf(record: ServerRegistryRecord): Promise<Record<string, any>> {
  const response = await fetch(`${record.url}/health`, { headers: { Authorization: `Bearer ${record.token}` }, signal: AbortSignal.timeout(5_000) });
  return (await response.json()) as Record<string, any>;
}

async function assertSingleReadyInstance(home: string): Promise<ServerRegistryRecord> {
  const records = await listServerRecords({ customHome: home });
  assert.equal(records.length, 1, JSON.stringify(records));
  const record = records[0];
  assert.equal(record.name, LOCAL_SHARED_SERVER_NAME);
  assert.equal(record.reusable, true);
  const probe = await probeSharedServer(LOCAL_SHARED_SERVER_NAME, { customHome: home });
  assert.equal(probe.state, "ready");
  if (probe.state !== "ready") throw new Error("unreachable");
  assert.equal(probe.record.instanceId, record.instanceId);
  assert.equal(readSharedExecutionCapability(probe.health), SHARED_EXECUTION_CAPABILITY);
  assert.equal(probe.health.instanceId, record.instanceId);
  return record;
}

test("混合冷启动：并发 ad run --shared 与默认 ad mcp 只产生一个实例，每个业务请求只提交一次", { timeout: 120_000 }, async (t) => {
  const fx = await fixture(t, "ad-mixed-cold-start-");
  const { dir, home, pkg } = fx;

  // 普通前台 CLI：不带 --shared 的 ad run 在当前进程内执行，不拉起实例
  const local = json<any>(await runCli(["run", "demo.mixed/echo", "--json", "--", "tag=local"], { cwd: dir, home }));
  assert.equal(local.ok, true);
  assert.deepEqual(executionMarks(pkg), [{ tag: "local", pid: local.data.pid }]);
  assert.equal(await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home }), undefined);

  // 混合冷启动：调用方令牌不得进入共享实例
  const callerToken = `caller-only-${Math.random().toString(16).slice(2)}`;
  const bridge = spawnBridge({ cwd: dir, home, env: { ACTIONDOCK_TOKEN: callerToken, ACTIONDOCK_PROFILE: "remote-profile" } });
  fx.track(bridge.proc.child);
  const runs = [1, 2].map((n) => {
    const proc = spawnCli(["run", "demo.mixed/echo", "--shared", "--json", "--request-id", `mixed-${n}`, "--", `tag=run-${n}`], { cwd: dir, home });
    fx.track(proc.child);
    return proc;
  });
  const [init, ...results] = await Promise.all([bridge.initialize(1), ...runs.map((run) => run.exited)]);
  assert.equal(init.error, undefined, init.error?.message);

  const record = await assertSingleReadyInstance(home);
  assert.notEqual(record.token, callerToken);
  const tags: string[] = [];
  for (const result of results) {
    const payload = json<any>(result);
    assert.equal(payload.ok, true);
    assert.equal(payload.data.pid, record.pid, "共享执行必须落在登记的实例进程内");
    tags.push(payload.data.tag);
  }
  assert.deepEqual(tags.sort(), ["run-1", "run-2"]);
  const afterRuns = executionMarks(pkg);
  assert.equal(afterRuns.filter((mark) => mark.tag === "run-1").length, 1);
  assert.equal(afterRuns.filter((mark) => mark.tag === "run-2").length, 1);
  assert.ok(afterRuns.filter((mark) => mark.tag !== "local").every((mark) => mark.pid === record.pid));

  // 经默认 ad mcp 桥接的业务请求落在同一实例且只提交一次（桥接沿用服务端默认的扁平暴露）
  const tools = await bridge.list(2);
  const echoTool = tools.find((tool) => tool.name === "echo" || tool.name.endsWith("_echo"));
  assert.ok(echoTool, JSON.stringify(tools));
  const called = await bridge.call(3, echoTool.name, { tag: "mcp" });
  assert.equal(called.error, undefined, called.error?.message);
  assert.notEqual(called.result?.isError, true, JSON.stringify(called.result));
  const afterMcp = executionMarks(pkg);
  assert.equal(afterMcp.filter((mark) => mark.tag === "mcp").length, 1);
  assert.equal(afterMcp.length, afterRuns.length + 1);
  assert.equal((await assertSingleReadyInstance(home)).instanceId, record.instanceId);

  // 显式远端：--server 直连同一实例按普通调用执行，不读取本机注册表
  const remote = json<any>(await runCli(["run", "demo.mixed/echo", "--server", record.url, "--token", record.token, "--json", "--", "tag=remote"], { cwd: dir, home }));
  assert.equal(remote.ok, true);
  assert.equal(remote.data.pid, record.pid);
  assert.equal(executionMarks(pkg).filter((mark) => mark.tag === "remote").length, 1);
  const remoteBridge = spawnBridge({ cwd: dir, home, args: ["--server", record.url, "--token", record.token] });
  fx.track(remoteBridge.proc.child);
  const remoteInit = await remoteBridge.initialize(1);
  assert.equal(remoteInit.error, undefined, remoteInit.error?.message);
  await remoteBridge.close();

  // 实例在线时普通前台 CLI 仍在进程内执行，不改投共享实例
  const localAgain = json<any>(await runCli(["run", "demo.mixed/echo", "--json", "--", "tag=local-again"], { cwd: dir, home }));
  assert.equal(localAgain.ok, true);
  assert.notEqual(localAgain.data.pid, record.pid);
  assert.equal(executionMarks(pkg).filter((mark) => mark.tag === "local-again").length, 1);
  assert.equal((await assertSingleReadyInstance(home)).instanceId, record.instanceId);

  await bridge.close();
  await stopShared(home);
  assert.equal(await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home }), undefined);
});

test("冷启动持锁的等待者被 Ctrl-C 取消后不提交业务请求，实例照常登记且其他等待者复用同一实例", { timeout: 120_000 }, async (t) => {
  const fx = await fixture(t, "ad-mixed-cancel-holder-");
  const { dir, home, pkg } = fx;
  const lockPath = resolveServerLockPath(LOCAL_SHARED_SERVER_NAME, home);

  const holder = spawnCli(["run", "demo.mixed/echo", "--shared", "--json", "--", "tag=holder"], { cwd: dir, home });
  fx.track(holder.child);
  // 首个调用者独占启动锁并开始拉起实例：锁目录出现且实例尚未登记
  await until(() => (existsSync(lockPath) && !existsSync(join(home, ".actiondock", "servers", `${LOCAL_SHARED_SERVER_NAME}.json`)) ? true : undefined));

  const keeper = spawnCli(["run", "demo.mixed/echo", "--shared", "--json", "--", "tag=keeper"], { cwd: dir, home });
  fx.track(keeper.child);
  const bridge = spawnBridge({ cwd: dir, home });
  fx.track(bridge.proc.child);

  holder.child.kill("SIGINT");
  const cancelled = await holder.exited;
  assert.equal(cancelled.code, SIGINT_EXIT_CODE, cancelled.stderr);
  assert.ok(!cancelled.stdout.includes("runId"), cancelled.stdout);

  const [keeperResult, init] = await Promise.all([keeper.exited, bridge.initialize(1)]);
  assert.equal(init.error, undefined, init.error?.message);
  const record = await assertSingleReadyInstance(home);
  assert.notEqual(record.pid, holder.child.pid, "实例由拉起的后台子进程登记，不是被取消的调用方");
  const payload = json<any>(keeperResult);
  assert.equal(payload.data.pid, record.pid);
  assert.deepEqual(executionMarks(pkg).map((mark) => mark.tag), ["keeper"]);
  assert.equal(existsSync(lockPath), false, "启动结束后锁已释放");
  await bridge.close();
  await stopShared(home);
});

test("等待启动锁的调用者被 Ctrl-C 取消后及时退出，不伤锁与其他等待者", { timeout: 120_000 }, async (t) => {
  const fx = await fixture(t, "ad-mixed-cancel-waiter-");
  const { dir, home, pkg } = fx;
  const lockPath = resolveServerLockPath(LOCAL_SHARED_SERVER_NAME, home);

  // 测试进程持有启动锁，模拟另一进程正在拉起实例：持锁期间不可能有就绪实例
  const lock = await acquireServerStartupLock(LOCAL_SHARED_SERVER_NAME, { customHome: home });
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    await lock.release();
  };
  t.after(() => release());

  const cancelledProc = spawnCli(["run", "demo.mixed/echo", "--shared", "--json", "--", "tag=cancelled"], { cwd: dir, home });
  const keeper = spawnCli(["run", "demo.mixed/echo", "--shared", "--json", "--", "tag=keeper"], { cwd: dir, home });
  const bridge = spawnBridge({ cwd: dir, home });
  for (const child of [cancelledProc.child, keeper.child, bridge.proc.child]) fx.track(child);

  // 让各调用者完成引导进入锁等待；锁被持有期间实例不存在，取消前不可能提交业务请求
  await delay(1_200);
  assert.equal(cancelledProc.child.exitCode, null, cancelledProc.stderr());
  assert.equal(await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home }), undefined);
  assert.equal(existsSync(lockPath), true);

  // 持锁期间被取消的等待者必须已经退出：等锁退避可取消，不残留计时器，也不等待获取超时
  cancelledProc.child.kill("SIGINT");
  const cancelled = await withTimeout(cancelledProc.exited, 8_000, "cancelled lock waiter did not exit while the startup lock was still held");
  assert.equal(cancelled.code, SIGINT_EXIT_CODE, cancelled.stderr);
  assert.ok(!cancelled.stdout.includes("runId"), cancelled.stdout);
  assert.equal(existsSync(lockPath), true, "取消没有破坏其他进程持有的锁");
  assert.equal(await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home }), undefined, "取消的等待者没有拉起实例");

  await release();
  const [keeperResult, init] = await Promise.all([keeper.exited, bridge.initialize(1)]);
  assert.equal(init.error, undefined, init.error?.message);
  const record = await assertSingleReadyInstance(home);
  const payload = json<any>(keeperResult);
  assert.equal(payload.data.pid, record.pid);
  assert.deepEqual(executionMarks(pkg).map((mark) => mark.tag), ["keeper"]);
  assert.equal(existsSync(lockPath), false, "启动结束后锁已释放");
  await bridge.close();
  await stopShared(home);
});

test("自定义数据目录的实例不发布共享执行能力：ad run --shared 在提交前拒绝且不替换实例", { timeout: 120_000 }, async (t) => {
  const fx = await fixture(t, "ad-mixed-data-dir-");
  const { dir, home, pkg } = fx;
  const dataDir = join(dir, "data");

  // 显式共享与自定义数据目录互斥，在启动与请求之前拒绝
  const conflict = await runCli(["run", "demo.mixed/echo", "--shared", "--data-dir", dataDir, "--json", "--", "tag=never"], { cwd: dir, home });
  assert.notEqual(conflict.code, 0);
  assert.equal(await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home }), undefined);
  assert.deepEqual(executionMarks(pkg), []);

  // 默认 ad mcp --data-dir 冷启动独立数据目录实例
  const bridge = spawnBridge({ cwd: dir, home, args: ["--data-dir", dataDir] });
  fx.track(bridge.proc.child);
  const init = await bridge.initialize(1);
  assert.equal(init.error, undefined, init.error?.message);
  const record = await until(() => readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home }));
  assert.equal(readSharedExecutionCapability(await healthOf(record)), undefined);
  assert.ok(existsSync(dataDir));

  const refused = await runCli(["run", "demo.mixed/echo", "--shared", "--json", "--", "tag=never"], { cwd: dir, home });
  assert.notEqual(refused.code, 0);
  const error = errorEnvelope(refused);
  assert.equal(error.code, "PROTOCOL_UNSUPPORTED");
  assert.equal(error.details.phase, "control");
  assert.match(error.message, /not sent|No action was submitted/);
  // 同安装版本缺能力的指引指向自定义数据目录与停机重启，而不是误导性的升级提示
  assert.match(error.hint ?? "", /custom data directory.*ad serve stop/s);
  assert.doesNotMatch(error.hint ?? "", /Upgrade ActionDock/);
  assert.deepEqual(executionMarks(pkg), []);
  const probe = await probeSharedServer(LOCAL_SHARED_SERVER_NAME, { customHome: home });
  assert.equal(probe.state, "ready");
  if (probe.state !== "ready") throw new Error("unreachable");
  assert.equal(probe.record.instanceId, record.instanceId, "拒绝不得替换或重启该实例");
  assert.equal(probe.record.pid, record.pid);

  await bridge.close();
  await stopShared(home);

  // 独立数据目录实例停止后，默认数据目录的共享路径恢复冷启动并发布能力
  const after = json<any>(await runCli(["run", "demo.mixed/echo", "--shared", "--json", "--", "tag=after"], { cwd: dir, home }));
  assert.equal(after.ok, true);
  const fresh = await assertSingleReadyInstance(home);
  assert.notEqual(fresh.instanceId, record.instanceId);
  assert.equal(after.data.pid, fresh.pid);
  assert.deepEqual(executionMarks(pkg).map((mark) => mark.tag), ["after"]);
  await stopShared(home);
});
