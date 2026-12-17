import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { linkPackage } from "@actiondock/core/registry";
import {
  discoverReusableServer,
  readServerRecord,
  writeServerRecord,
  type ServerRegistryRecord,
} from "@actiondock/core/server";

/**
 * 真实进程验证 `ad run --shared` 的冷启动、复用、一次性路径与任务追踪。
 * 依赖共享服务端在默认数据目录的 `ad serve --shared` 上发布 `capabilities.sharedExecution: 1`。
 */

const CLI_PATH = resolve(import.meta.dirname, "../bin/ad.js");
const ROOT_NODE_MODULES = resolve(import.meta.dirname, "../../../node_modules");

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], options: { cwd: string; home: string; env?: Record<string, string> }): Promise<CliResult> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: options.cwd,
      env: { ...process.env, ACTIONDOCK_HOME: options.home, ...(options.env ?? {}) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolveRun({ code, stdout, stderr }));
  });
}

function lineCount(path: string): number {
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).length : 0;
}

/** 写入已登记源码包：echo 追加执行标记并返回宿主进程身份；可声明包级执行策略并附加其它动作源码。 */
function writeSharedPackage(
  dir: string,
  spec: {
    id: string;
    version?: string;
    extraActions?: Record<string, string>;
    /** 第三版清单的包级 execution 声明；缺省写第二版清单 */
    execution?: "direct" | "prefer" | "required";
  }
): void {
  mkdirSync(join(dir, "actions"), { recursive: true });
  if (existsSync(ROOT_NODE_MODULES) && !existsSync(join(dir, "node_modules"))) {
    symlinkSync(ROOT_NODE_MODULES, join(dir, "node_modules"), "junction");
  }
  const actions: Record<string, { entry: string; description: string; inputSchema: unknown }> = {
    echo: {
      entry: "actions/echo.mjs",
      description: "Append a marker line and return the host process identity",
      inputSchema: { type: "object", properties: { tag: { type: "string" } } },
    },
  };
  for (const [id, source] of Object.entries(spec.extraActions ?? {})) {
    writeFileSync(join(dir, `actions/${id}.mjs`), source, "utf8");
    actions[id] = { entry: `actions/${id}.mjs`, description: `${id} fixture`, inputSchema: { type: "object", properties: {} } };
  }
  writeFileSync(
    join(dir, "actions/echo.mjs"),
    `import { appendFileSync } from "node:fs";
export default {
  async run(input) {
    appendFileSync(${JSON.stringify(join(dir, "executions.log"))}, JSON.stringify({ tag: input.tag ?? null, pid: process.pid }) + "\\n");
    return { pid: process.pid, tag: input.tag ?? null };
  },
};
`,
    "utf8"
  );
  writeFileSync(
    join(dir, "actiondock.json"),
    JSON.stringify({
      schemaVersion: spec.execution ? 3 : 2,
      id: spec.id,
      name: spec.id,
      version: spec.version ?? "1.0.0",
      ...(spec.execution ? { execution: spec.execution } : {}),
      actions,
    }, null, 2),
    "utf8"
  );
}

async function until<T>(read: () => Promise<T | undefined> | T | undefined, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await delay(50);
  }
  throw new Error("Timed out waiting for condition");
}

/** 只停止本测试拉起的 local-shared：按注册记录的实例与 PID 停机，不按名称扫杀。 */
async function stopShared(home: string): Promise<void> {
  const record = await readServerRecord("local-shared", { customHome: home });
  if (!record) return;
  const live = await discoverReusableServer("local-shared", { customHome: home });
  if (live.alive) {
    await fetch(`${live.record.url}/_control/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${live.record.token}` },
      body: "{}",
      signal: AbortSignal.timeout(5_000),
    }).catch(() => {});
  }
  try {
    await until(async () => (!await readServerRecord("local-shared", { customHome: home }) ? true : undefined), 10_000);
    return;
  } catch {
    // 记录仍在：按已知 PID 终止本测试拉起的实例后移除记录
    try {
      process.kill(record.pid, "SIGTERM");
    } catch {}
    await rmSync(join(home, ".actiondock", "servers"), { recursive: true, force: true });
  }
}

async function fixture(
  t: TestContext,
  prefix: string,
  options: { extraActions?: Record<string, string>; execution?: "direct" | "prefer" | "required" } = {}
) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const home = join(dir, "home");
  const pkg = join(dir, "pkg");
  mkdirSync(home, { recursive: true });
  writeSharedPackage(pkg, { id: "demo.shared", extraActions: options.extraActions, execution: options.execution });
  await linkPackage(pkg, home);
  t.after(async () => {
    await stopShared(home);
    await rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  return { dir, home, pkg };
}

function json<T = any>(result: CliResult): T {
  assert.equal(result.code, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout) as T;
}

test("ad run --shared 冷启动单一实例并在同一目标上查询、等待与复用", { timeout: 90_000 }, async (t) => {
  const { dir, home, pkg } = await fixture(t, "ad-run-shared-process-");
  assert.equal(await readServerRecord("local-shared", { customHome: home }), undefined);

  const first = json<any>(await runCli(["run", "demo.shared/echo", "--shared", "--json", "--request-id", "req-1", "--", "tag=first"], { cwd: dir, home }));
  assert.equal(first.ok, true);
  assert.equal(first.data.tag, "first");
  assert.match(first.runId, /^[a-f0-9-]{36}$/);
  assert.equal(lineCount(join(pkg, "executions.log")), 1);

  const record = await until(() => readServerRecord("local-shared", { customHome: home }));
  assert.equal(record.reusable, true);
  assert.equal(record.pid, first.data.pid);
  const live = await discoverReusableServer("local-shared", { customHome: home });
  assert.ok(live.alive);
  assert.equal((live.health.capabilities as any).sharedExecution, 1);
  assert.equal(live.health.instanceId, record.instanceId);

  // 第二次调用复用同一实例，不再拉起第二个进程
  const second = json<any>(await runCli(["run", "demo.shared/echo", "--shared", "--json", "--", "tag=second"], { cwd: dir, home }));
  assert.equal(second.data.pid, record.pid);
  assert.equal((await readServerRecord("local-shared", { customHome: home }))?.instanceId, record.instanceId);
  assert.equal(lineCount(join(pkg, "executions.log")), 2);

  const shown = json<any>(await runCli(["runs", "show", first.runId, "--shared", "--json"], { cwd: dir, home }));
  assert.equal(shown.id, first.runId);
  assert.equal(shown.status, "success");
  assert.equal(shown.requestId, "req-1");

  const listed = json<any[]>(await runCli(["runs", "list", "--shared", "--json", "--request-id", "req-1"], { cwd: dir, home }));
  assert.deepEqual(listed.map((run) => run.id), [first.runId]);

  const watched = json<any>(await runCli(["runs", "watch", "--shared", "--request-id", "req-1", "--json"], { cwd: dir, home }));
  assert.equal(watched.ok, true);
  assert.equal(watched.runs[0].runId, first.runId);
  assert.equal(watched.runs[0].status, "success");

  // 实例记录失效时取消只能报告不可用，不改投、不启动、不泄露令牌
  const stale: ServerRegistryRecord = { ...record, pid: 2147483646 };
  await writeServerRecord(stale, { customHome: home });
  try {
    const cancelled = await runCli(["runs", "cancel", first.runId, "--shared"], { cwd: dir, home });
    assert.notEqual(cancelled.code, 0);
    assert.match(cancelled.stderr, /only connects to an existing instance/);
    assert.ok(!cancelled.stderr.includes(record.token));
  } finally {
    await writeServerRecord(record, { customHome: home });
  }
});

test("ad run --shared --async 受理后 CLI 退出，任务由实例保留并可按请求标识等待与取消", { timeout: 90_000 }, async (t) => {
  // 标记路径在动作进程内按自身位置解析，避免测试模块的路径混入
  const slowSource = `
import { appendFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
export default {
  async run(input, ctx) {
    appendFileSync(new URL("../slow.log", import.meta.url), "started\\n");
    while (!input.quick) {
      await delay(20, undefined, { signal: ctx.signal });
    }
    return { done: true };
  },
};
`;
  const { dir, home, pkg } = await fixture(t, "ad-run-shared-async-", { extraActions: { slow: slowSource } });

  const ticket = json<any>(await runCli(["run", "demo.shared/slow", "--shared", "--async", "--request-id", "job-1", "--json"], { cwd: dir, home }));
  assert.equal(ticket.ok, true);
  assert.equal(ticket.status, "running");
  assert.deepEqual(ticket.target, { name: "local-shared", instanceId: ticket.target.instanceId, packageId: "demo.shared" });
  await until(() => (existsSync(join(pkg, "slow.log")) ? true : undefined));

  // 超时退出携带当前状态（退出码 1），不是任务取消
  const timedOut = await runCli(["runs", "watch", "--shared", "--request-id", "job-1", "--json", "--timeout", "1s", "--interval", "100ms"], { cwd: dir, home });
  assert.equal(timedOut.code, 1, timedOut.stderr);
  const watched = JSON.parse(timedOut.stdout);
  assert.equal(watched.ok, false);
  assert.equal(watched.timedOut, true);
  assert.equal(watched.runs[0].runId, ticket.runId);
  assert.equal(watched.runs[0].status, "running");

  const cancelled = await runCli(["runs", "cancel", ticket.runId, "--shared", "--json"], { cwd: dir, home });
  assert.equal(cancelled.code, 0, cancelled.stderr);
  assert.equal(json<any>(cancelled).outcome, "requested");
  // 取消后的终态不是成功：聚合以失败退出码报告，但记录已可追踪且不再执行
  const settled = await runCli(["runs", "watch", "--shared", "--request-id", "job-1", "--json", "--timeout", "15s", "--interval", "100ms"], { cwd: dir, home });
  assert.equal(settled.code, 1, settled.stderr);
  const final = JSON.parse(settled.stdout);
  assert.equal(final.runs[0].terminal, true);
  assert.notEqual(final.runs[0].status, "running");
  // 已终态的任务不会再次执行：取消与等待都没有产生第二次启动
  assert.equal(lineCount(join(pkg, "slow.log")), 1);
});

test("并发 ad run --shared 只产生一个实例且每个请求各执行一次", { timeout: 90_000 }, async (t) => {
  const { dir, home, pkg } = await fixture(t, "ad-run-shared-concurrent-");
  const runs = await Promise.all([1, 2, 3].map((n) =>
    runCli(["run", "demo.shared/echo", "--shared", "--json", "--", `tag=c${n}`], { cwd: dir, home })
  ));
  for (const result of runs) {
    assert.equal(result.code, 0, result.stderr);
  }
  const pids = new Set(runs.map((result) => json<any>(result).data.pid));
  assert.equal(pids.size, 1);
  assert.equal(lineCount(join(pkg, "executions.log")), 3);
  const record = await readServerRecord("local-shared", { customHome: home });
  assert.ok(record);
  assert.equal(record.pid, [...pids][0]);
});

test("清单声明 required 的动作无需 --shared 即冷启动共享实例并可在同一目标追踪", { timeout: 90_000 }, async (t) => {
  const { dir, home, pkg } = await fixture(t, "ad-run-policy-required-", { execution: "required" });
  assert.equal(await readServerRecord("local-shared", { customHome: home }), undefined);

  const first = json<any>(await runCli(["run", "demo.shared/echo", "--json", "--request-id", "req-r1", "--", "tag=implicit"], { cwd: dir, home }));
  assert.equal(first.ok, true);
  assert.equal(first.data.tag, "implicit");
  const record = await until(() => readServerRecord("local-shared", { customHome: home }));
  assert.equal(record.pid, first.data.pid, "动作在共享实例进程内执行，而非一次性前台进程");
  assert.equal(lineCount(join(pkg, "executions.log")), 1);

  // 再次隐式调用复用同一实例
  const second = json<any>(await runCli(["run", "demo.shared/echo", "--json"], { cwd: dir, home }));
  assert.equal(second.data.pid, record.pid);
  assert.equal((await readServerRecord("local-shared", { customHome: home }))?.instanceId, record.instanceId);

  const shown = json<any>(await runCli(["runs", "show", first.runId, "--shared", "--json"], { cwd: dir, home }));
  assert.equal(shown.status, "success");
  assert.equal(shown.requestId, "req-r1");

  // required 不允许自定义数据目录：启动前拒绝，不触碰已在线实例之外的环境
  const custom = await runCli(["run", "demo.shared/echo", "--json", "--data-dir", join(dir, "data")], { cwd: dir, home });
  assert.equal(custom.code, 2);
  assert.equal(JSON.parse(custom.stdout).error.code, "INVALID_ARGUMENT");
});

test("清单声明 prefer 的动作在实例缺席时前台执行且不启动，实例在线后隐式复用", { timeout: 90_000 }, async (t) => {
  const { dir, home, pkg } = await fixture(t, "ad-run-policy-prefer-", { execution: "prefer" });
  const foreground = json<any>(await runCli(["run", "demo.shared/echo", "--json"], { cwd: dir, home }));
  assert.equal(foreground.ok, true);
  assert.notEqual(foreground.data.pid, undefined);
  assert.equal(await readServerRecord("local-shared", { customHome: home }), undefined, "缺席时前台执行不启动实例");
  assert.ok(!existsSync(join(home, ".actiondock", "servers", "local-shared.lock")));
  assert.equal(lineCount(join(pkg, "executions.log")), 1);

  // 显式 --shared 拉起实例后，同一 prefer 动作隐式复用
  const explicit = json<any>(await runCli(["run", "demo.shared/echo", "--shared", "--json"], { cwd: dir, home }));
  const record = await until(() => readServerRecord("local-shared", { customHome: home }));
  assert.equal(record.pid, explicit.data.pid);
  const reused = json<any>(await runCli(["run", "demo.shared/echo", "--json"], { cwd: dir, home }));
  assert.equal(reused.data.pid, record.pid);
  assert.equal((await readServerRecord("local-shared", { customHome: home }))?.instanceId, record.instanceId);
  // 一次前台加两次共享执行各写一次标记：隐式复用确实在实例进程内执行，而非前台补跑
  assert.equal(lineCount(join(pkg, "executions.log")), 3);
});

test("ad mcp 与 ad run --shared 混合冷启动只产生一个实例", { timeout: 90_000 }, async (t) => {
  const { dir, home } = await fixture(t, "ad-run-shared-mixed-");
  const mcp = spawn(process.execPath, [CLI_PATH, "mcp"], {
    cwd: dir,
    env: { ...process.env, ACTIONDOCK_HOME: home },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let mcpOut = "";
  let mcpErr = "";
  mcp.stdout.setEncoding("utf8").on("data", (chunk: string) => { mcpOut += chunk; });
  mcp.stderr.setEncoding("utf8").on("data", (chunk: string) => { mcpErr += chunk; });
  t.after(async () => {
    mcp.stdin?.end();
    await new Promise<void>((resolveExit) => {
      if (mcp.exitCode !== null || mcp.signalCode !== null) return resolveExit();
      const timer = setTimeout(resolveExit, 3000);
      mcp.once("exit", () => { clearTimeout(timer); resolveExit(); });
    });
  });
  mcp.stdin.write(JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "mixed-test", version: "1.0.0" } },
  }) + "\n");

  const run = json<any>(await runCli(["run", "demo.shared/echo", "--shared", "--json"], { cwd: dir, home }));
  assert.equal(run.ok, true);
  const record = await until(() => readServerRecord("local-shared", { customHome: home }));
  assert.equal(record.pid, run.data.pid);

  const deadline = Date.now() + 20_000;
  while (!mcpOut.includes('"id":1') && Date.now() < deadline) {
    await delay(50);
  }
  assert.match(mcpOut, /"result"/, `桥接器应完成握手；stderr=${mcpErr}`);
  const records = existsSync(join(home, ".actiondock", "servers"))
    ? (await import("node:fs")).readdirSync(join(home, ".actiondock", "servers")).filter((name) => name.endsWith(".json"))
    : [];
  assert.deepEqual(records, ["local-shared.json"]);
  const log = readFileSync(join(home, ".actiondock", "servers", "local-shared.log"), "utf8");
  assert.equal(log.split("\n").filter((line) => line.includes("Started ActionDock server")).length, 1);
});
