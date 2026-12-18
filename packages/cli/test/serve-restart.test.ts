import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { cp, mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { readServerRecord, type ServerRegistryRecord } from "@actiondock/core/server";
import { CLI_VERSION } from "../src/commands/index";
import { isNewerStableVersion } from "../src/services/server-restart";
import { ensureProcessExited, removeDirWithRetry, terminateChildTree } from "./helpers/serve-harness";

const packageRoot = resolve(import.meta.dirname, "..");
const bin = join(packageRoot, "bin/ad.js");

// 就绪与请求预算与 startServeProcess 的默认值对齐：Windows 上服务进程冷启动与 Worker 热身远慢于 Linux
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * 被重启替换掉的旧实例应以 0 退出；Windows 上存在已知的 Node 运行时缺陷：进程退出阶段 libuv 的
 * async 句柄收尾竞态触发 `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), file src\win\async.c`，
 * CRT abort 会向控制台发送 Ctrl+C，退出码为 STATUS_CONTROL_C_EXIT（nodejs/node#64322，修复 PR 尚未合入）。
 * 重启契约本身仍完整断言，这里只精确豁免该崩溃签名。
 */
const WINDOWS_STATUS_CONTROL_C_EXIT = 3221226505;

function assertReplacedServerExit(exit: { code: number | null; signal: string | null; stderr: string }): void {
  const knownRuntimeCrash = process.platform === "win32" && exit.code === WINDOWS_STATUS_CONTROL_C_EXIT &&
    /Assertion failed: !\(handle->flags & UV_HANDLE_CLOSING\), file src\\win\\async\.c/.test(exit.stderr);
  assert.ok(
    knownRuntimeCrash || exit.code === 0,
    `old server exited with code=${exit.code} signal=${exit.signal}\n${exit.stderr.slice(-2000)}`
  );
}

async function until<T>(read: () => Promise<T | undefined>, options: { timeout?: number } = {}): Promise<T> {
  const signal = AbortSignal.timeout(options.timeout ?? REQUEST_TIMEOUT_MS);
  while (!signal.aborted) {
    const result = await read();
    if (result !== undefined) return result;
    await delay(25);
  }
  throw new Error("Timed out waiting for test service state");
}

async function fixture(t: TestContext, name: string) {
  // 夹具落在系统临时目录：实例与 CLI 子进程都以它为 cwd，Windows 上清理失败时也不会污染源码树
  const dir = await mkdtemp(join(tmpdir(), ".restart-"));
  const home = join(dir, "home");
  const children = new Set<ChildProcessWithoutNullStreams>();
  const serverPids = new Set<number>();
  const record = async () => {
    const current = await readServerRecord(name, { customHome: home });
    if (current) serverPids.add(current.pid);
    return current;
  };

  const request = (target: ServerRegistryRecord, path: string, body?: object) => fetch(`${target.url}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      "Content-Type": "application/json",
      ...(target.token ? { Authorization: `Bearer ${target.token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  const launches: Array<{ args: string[]; child: ChildProcessWithoutNullStreams; output: () => string }> = [];

  /** 等待实例登记：服务进程在登记前退出时立即带输出失败，不空等到超时。 */
  async function waitReady(): Promise<ServerRegistryRecord> {
    try {
      return await until(record);
    } catch {
      const detail = launches
        .filter((item) => item.args[0] === "serve")
        .map((item) => `pid=${item.child.pid} exit=${item.child.exitCode} args=${item.args.join(" ")}\n${item.output().slice(-600)}`)
        .join("\n---\n");
      throw new Error(`server '${name}' did not register within ${REQUEST_TIMEOUT_MS}ms\n${detail}`);
    }
  }

  t.after(async () => {
    const errors: unknown[] = [];
    try {
      const current = await record();
      if (current) {
        await request(current, "/_control/stop", {});
        await until(async () => !await record() ? true : undefined, { timeout: 6_000 });
      }
    } catch (err) {
      errors.push(err);
    }
    for (const child of children) {
      try {
        await terminateChildTree(child);
      } catch (err) {
        errors.push(err);
      }
    }
    // 重启后的替换实例由旧实例拉起并继承 cwd=dir，注册记录移除时进程仍在退出；
    // Windows 上它持有的目录句柄会让删除报 EBUSY，必须等每个观察过的实例进程真正退出
    for (const pid of serverPids) {
      try {
        await ensureProcessExited(pid, 10_000);
      } catch (err) {
        errors.push(err);
      }
    }
    try {
      removeDirWithRetry(dir);
    } catch (err) {
      errors.push(err);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, "fixture cleanup failed");
  });

  function launch(args: string[], entry = bin, extraEnv?: NodeJS.ProcessEnv) {
    const child = spawn(process.execPath, [entry, ...args], {
      cwd: dir,
      env: { ...process.env, ACTIONDOCK_HOME: home, ...extraEnv },
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.add(child);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    launches.push({ args, child, output: () => (stderr || stdout) });
    const closed = new Promise<{ code: number | null; signal: string | null; stdout: string; stderr: string }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => { children.delete(child); resolve({ code, signal, stdout, stderr }); });
    });
    return { child, closed, stderr: () => stderr };
  }

  await mkdir(join(dir, "actions"));
  await writeFile(join(dir, "actiondock.json"), JSON.stringify({
    schemaVersion: 2, id: "demo.restart", name: "Restart Test", version: "1.0.0",
    actions: { work: { description: "Wait for the test gate", entry: "actions/work.mjs" } },
  }));
  await writeFile(join(dir, "actions/work.mjs"), `
    import { existsSync } from "node:fs";
    import { setTimeout as delay } from "node:timers/promises";
    export default { async run(input, ctx) {
      if (input.wait) while (!existsSync(new URL("../released", import.meta.url))) {
        await delay(10, undefined, { signal: ctx.signal });
      }
      return { flag: process.env.AD_TEST_RESTART_FLAG };
    }};
  `);
  return { dir, launch, record, request, waitReady };
}

test("restart preserves the original listener, authorization, environment and data", { timeout: 60_000 }, async (t) => {
  const name = "fixed-test";
  const { launch, record, request, waitReady } = await fixture(t, name);
  const old = launch(["serve", "--name", name, "--port", "0", "-A", "demo.restart/work", "--data-dir", "data"],
    bin, { AD_TEST_RESTART_FLAG: "preserved", ACTIONDOCK_TOKEN: "fixture-restart-token" });
  const target = await waitReady();
  const input = await request(target, "/api/v2/actions/demo.restart/work/run", { input: {} });
  const result = await input.json();
  assert.deepEqual(result.data, { flag: "preserved" });

  const unauthorized = await fetch(`${target.url}/_control/restart`, { method: "POST", body: "{}" });
  assert.equal(unauthorized.status, 401);
  const wrongInstance = await request(target, "/_control/restart", { instanceId: "other", expectedVersion: CLI_VERSION });
  assert.equal(wrongInstance.status, 400);
  const wrongVersion = await request(target, "/_control/restart", { instanceId: target.instanceId, expectedVersion: "99.0.0" });
  assert.equal(wrongVersion.status, 501);
  assert.equal((await record())?.instanceId, target.instanceId);

  const restart = await launch(["serve", "restart", name, "--json"]).closed;
  assert.equal(restart.code, 0, restart.stderr || restart.stdout);
  const replacement = await until(record);
  assert.notEqual(replacement.instanceId, target.instanceId);
  assert.equal(replacement.url, target.url);
  assert.equal(replacement.token, target.token);
  assert.equal(JSON.parse(restart.stdout).version, CLI_VERSION);
  const oldExit = await old.closed;
  assertReplacedServerExit(oldExit);
  assert.equal((await (await request(replacement, `/api/v2/runs/${result.runId}`)).json()).status, "success");
  assert.deepEqual((await (await request(replacement, "/api/v2/actions/demo.restart/work/run", { input: {} })).json()).data, { flag: "preserved" });
  assert.ok(!restart.stdout.includes(replacement.token));
  const ps = await launch(["serve", "ps", "--json"]).closed;
  assert.equal(JSON.parse(ps.stdout).servers[0].version, CLI_VERSION);
  const status = await launch(["serve", "status", name, "--json"]).closed;
  assert.equal(JSON.parse(status.stdout).versionMismatch, false);
});

test("a newer bridge defers replacing an auto-started shared server until an accepted run settles", { timeout: 60_000 }, async (t) => {
  const oldVersion = "2.22.0";
  const targetVersion = "2.23.0";
  const { dir, launch, record, request, waitReady } = await fixture(t, "local-shared");
  const installed = join(dir, "installed");
  await mkdir(installed);
  await cp(join(packageRoot, "bin"), join(installed, "bin"), { recursive: true });
  await cp(join(packageRoot, "dist"), join(installed, "dist"), { recursive: true });
  await symlink(resolve(packageRoot, "../../node_modules"), join(installed, "node_modules"), "junction");
  const metadata = join(installed, "package.json");
  await writeFile(metadata, JSON.stringify({ type: "module", version: oldVersion }));
  const old = launch(["serve", "--shared", "--reload", "off", "-d", dir], join(installed, "bin/ad.js"), {
    ACTIONDOCK_SHARED_AUTO_STARTED: "1", AD_TEST_RESTART_FLAG: "old-environment",
  });
  const target = await waitReady();
  const accepted = await request(target, "/api/v2/actions/demo.restart/work/start", { input: { wait: true } });
  assert.equal(accepted.status, 202);
  const { runId } = await accepted.json();
  await writeFile(metadata, JSON.stringify({ type: "module", version: targetVersion }));
  const bridge = launch(["mcp"], join(installed, "bin/ad.js"));
  try {
    await until(async () => bridge.stderr().includes("after active runs finish") ? true : undefined);
    assert.equal((await record())?.instanceId, target.instanceId);
    await writeFile(join(dir, "released"), "");
    const newer = await until(async () => {
      const active = await record();
      return active && active.instanceId !== target.instanceId ? active : undefined;
    });
    assert.equal(newer.url, target.url);
    assert.equal(newer.token, target.token);
    const history = await (await request(newer, `/api/v2/runs/${runId}`)).json();
    assert.equal(history.status, "success");
    assert.deepEqual(history.output, { flag: "old-environment" });
    assertReplacedServerExit(await old.closed);
    assert.equal((await (await request(newer, "/health")).json()).version, targetVersion);
  } finally {
    bridge.child.stdin.end();
    await writeFile(join(dir, "released"), "");
  }
});

test("automatic alignment advances stable versions within one major", () => {
  assert.equal(isNewerStableVersion("2.10.0", "2.9.9"), true);
  for (const candidate of ["2.9.8", "2.9.9", "2.10.0-beta.1", "3.0.0", "invalid"]) {
    assert.equal(isNewerStableVersion(candidate, "2.9.9"), false);
  }
});
