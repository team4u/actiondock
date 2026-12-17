import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { linkPackage } from "@actiondock/core/registry";
import { createServerRegistryRecord, resolveServerRecordPath, writeServerRecord } from "@actiondock/core/server";
import {
  FAKE_SHARED_INSTANCE_ID,
  FAKE_SHARED_TOKEN,
  startFakeSharedInstance,
  type FakeSharedInstance,
} from "./helpers/fake-shared-instance";
import { createCliWorkspace, type CliWorkspace } from "./helpers/temp-workspace";

/**
 * 阶段三会话入口的 CLI 接线：`--session` 只续用已有实例，不触发冷启动或版本对齐；
 * 租约能力独立协商，缺失在发送前拒绝；会话标识不进入任何输出。
 */

const SESSION = "browser.session-1";

function writeSessionPackage(dir: string): void {
  mkdirSync(join(dir, "actions"), { recursive: true });
  const source = `import { appendFileSync } from "node:fs";
export default { async run() { appendFileSync(${JSON.stringify(join(dir, "executions.log"))}, "run\\n"); return { pid: process.pid }; } };
`;
  for (const id of ["open", "click", "close", "plain", "parse"]) {
    writeFileSync(join(dir, `actions/${id}.mjs`), source, "utf8");
  }
  writeFileSync(
    join(dir, "actiondock.json"),
    JSON.stringify({
      schemaVersion: 3,
      id: "demo.session",
      name: "demo.session",
      version: "1.0.0",
      actions: {
        open: { entry: "actions/open.mjs", description: "open", inputSchema: { type: "object" }, execution: "required", session: "open" },
        click: { entry: "actions/click.mjs", description: "click", inputSchema: { type: "object" }, execution: "required", session: "use" },
        close: { entry: "actions/close.mjs", description: "close", inputSchema: { type: "object" }, execution: "required", session: "close" },
        plain: { entry: "actions/plain.mjs", description: "plain", inputSchema: { type: "object" }, execution: "required" },
        parse: { entry: "actions/parse.mjs", description: "parse", inputSchema: { type: "object" }, execution: "direct" },
      },
    }, null, 2),
    "utf8"
  );
}

function executions(dir: string): number {
  const path = join(dir, "executions.log");
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).length : 0;
}

async function fixture(
  t: TestContext,
  options: { record?: "online" | "absent"; sessionLeases?: boolean; link?: boolean } = {}
): Promise<{ workspace: CliWorkspace; instance: FakeSharedInstance; dir: string }> {
  const workspace = createCliWorkspace({ prefix: "ad-run-session-", withHome: true, linkNodeModules: true });
  t.after(() => workspace.cleanup());
  const dir = workspace.dir;
  writeSessionPackage(dir);
  if (options.link !== false) {
    await linkPackage(dir, workspace.home!);
  }
  const instance = await startFakeSharedInstance(t, {
    health: {
      ok: true,
      version: "2.22.0",
      instanceId: FAKE_SHARED_INSTANCE_ID,
      capabilities: { rest: true, mcp: true, sharedExecution: 1, ...(options.sessionLeases === false ? {} : { sessionLeases: 1 }) },
    },
  });
  if ((options.record ?? "online") === "online") {
    await writeServerRecord(createServerRegistryRecord({
      name: "local-shared",
      url: instance.url,
      instanceId: FAKE_SHARED_INSTANCE_ID,
      pid: process.pid,
      token: FAKE_SHARED_TOKEN,
      reusable: true,
    }), { customHome: workspace.home! });
  }
  return { workspace, instance, dir };
}

function errorOf(proc: { stdout: Buffer }): any {
  const envelope = JSON.parse(proc.stdout.toString("utf8"));
  assert.equal(envelope.ok, false, proc.stdout.toString());
  return envelope.error;
}

function submissions(instance: FakeSharedInstance) {
  return instance.requests.filter((r) => r.method === "POST" && r.path.includes("/actions/"));
}

function assertNoStart(workspace: CliWorkspace): void {
  assert.ok(!existsSync(join(workspace.home!, ".actiondock", "servers", "local-shared.lock")), "不得获取启动锁");
}

it("--session 的非法值在解析目标之前拒绝，不触发控制流程也不回显原值", async (t) => {
  const { workspace, instance } = await fixture(t);
  for (const value of ["", "  ", ".dotstart", "has space", "x".repeat(129), "bad/slash"]) {
    const proc = await workspace.runInproc(["run", "demo.session/click", "--shared", "--session", value, "--json"]);
    assert.equal(proc.exitCode, 2, JSON.stringify(value));
    const error = errorOf(proc);
    assert.equal(error.code, "INVALID_ARGUMENT");
    assert.equal(error.details.field, "sessionId");
    assert.ok(value.trim() === "" || !proc.stdout.toString().includes(value.trim()), "诊断不回显原值");
  }
  assert.deepEqual(instance.requests, []);
  assertNoStart(workspace);
});

it("--shared --session 只连接已有实例并在请求顶层携带会话引用", async (t) => {
  const { workspace, instance, dir } = await fixture(t);
  instance.reply = (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, runId: "run-session-1", data: { clicked: true } }));
  };
  const proc = await workspace.runInproc(["run", "demo.session/click", "--shared", "--session", SESSION, "--json"], { cwd: workspace.home });
  assert.equal(proc.exitCode, 0, proc.stderr.toString());
  assert.deepEqual(JSON.parse(proc.stdout.toString("utf8")), { ok: true, runId: "run-session-1", data: { clicked: true } });
  const posts = submissions(instance);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.sessionId, SESSION);
  assert.equal(posts[0].body.sharedTarget.packageId, "demo.session");
  assert.equal(executions(dir), 0);
  assertNoStart(workspace);
  assert.ok(!proc.stdout.toString().includes(SESSION) && !proc.stderr.toString().includes(SESSION));
});

it("--shared --async --session 受理后返回票据", async (t) => {
  const { workspace, instance } = await fixture(t);
  instance.reply = (_req, res) => {
    res.writeHead(202, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, runId: "run-session-2", status: "running" }));
  };
  const proc = await workspace.runInproc(["run", "demo.session/click", "--shared", "--async", "--session", SESSION, "--json"], { cwd: workspace.home });
  assert.equal(proc.exitCode, 0, proc.stderr.toString());
  assert.equal(JSON.parse(proc.stdout.toString("utf8")).runId, "run-session-2");
  assert.equal(submissions(instance)[0].body.sessionId, SESSION);
  assert.equal(submissions(instance)[0].body.execution.mode, "async");
});

it("--session 在实例缺席时报告不可用，不冷启动也不改投前台", async (t) => {
  const { workspace, instance, dir } = await fixture(t, { record: "absent" });
  const explicit = await workspace.runInproc(["run", "demo.session/click", "--shared", "--session", SESSION, "--json"]);
  assert.equal(explicit.exitCode, 1);
  assert.equal(errorOf(explicit).code, "UPSTREAM_UNAVAILABLE");
  assert.equal(errorOf(explicit).details.reason, "absent");
  // 会话续用的缺席指引是重新打开会话，不引导反查持久化运行记录
  const hint = JSON.parse(explicit.stdout.toString("utf8")).hint;
  assert.match(hint, /sessions do not survive an instance restart/);
  assert.doesNotMatch(hint, /ad runs show <runId> --profile local/);
  // required 动作隐式路由同样只连接，不因会话请求冷启动
  const implicit = await workspace.runInproc(["run", "demo.session/click", "--session", SESSION, "--json"]);
  assert.equal(implicit.exitCode, 1);
  assert.equal(errorOf(implicit).code, "UPSTREAM_UNAVAILABLE");
  assert.equal(errorOf(implicit).details.execution, "required");
  assert.equal(executions(dir), 0);
  assert.deepEqual(instance.requests, []);
  assert.ok(!existsSync(resolveServerRecordPath("local-shared", workspace.home!)));
  assertNoStart(workspace);
});

it("实例缺少租约能力时在发送前拒绝，不由 sharedExecution 推断", async (t) => {
  const { workspace, instance, dir } = await fixture(t, { sessionLeases: false });
  const proc = await workspace.runInproc(["run", "demo.session/click", "--shared", "--session", SESSION, "--json"], { cwd: workspace.home });
  assert.equal(proc.exitCode, 1);
  const error = errorOf(proc);
  assert.equal(error.code, "PROTOCOL_UNSUPPORTED");
  assert.equal(error.details.reason, "session_leases_unsupported");
  assert.equal(error.details.phase, "control");
  assert.equal(error.details.instanceId, FAKE_SHARED_INSTANCE_ID);
  assert.equal(submissions(instance).length, 0);
  assert.equal(executions(dir), 0);
  // 不带会话的普通共享调用仍可使用该实例
  const plain = await workspace.runInproc(["run", "demo.session/plain", "--shared", "--json"], { cwd: workspace.home });
  assert.equal(plain.exitCode, 0, plain.stderr.toString());
  assert.equal(submissions(instance).length, 1);
  assert.equal(submissions(instance)[0].body.sessionId, undefined);
});

it("最终目标为前台一次性进程时 --session 在执行前拒绝", async (t) => {
  const { workspace, instance, dir } = await fixture(t, { record: "absent" });
  const direct = await workspace.runInproc(["run", "demo.session/parse", "--session", SESSION, "--json"]);
  assert.equal(direct.exitCode, 2);
  const error = errorOf(direct);
  assert.equal(error.code, "INVALID_ARGUMENT");
  assert.equal(error.details.phase, "control");
  assert.match(JSON.parse(direct.stdout.toString("utf8")).hint, /never starts or upgrades an instance/);
  assert.equal(executions(dir), 0);
  assert.deepEqual(instance.requests, []);
  assertNoStart(workspace);
});

it("显式远端目标按原服务执行并在请求顶层携带会话引用", async (t) => {
  const { workspace, instance, dir } = await fixture(t, { record: "absent", link: false });
  instance.reply = (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, runId: "run-remote-session", data: { pid: 7 } }));
  };
  const proc = await workspace.runInproc([
    "run", "demo.session/click", "--server", instance.url, "--token", "remote-token", "--session", SESSION, "--json",
  ], { cwd: workspace.home });
  assert.equal(proc.exitCode, 0, proc.stderr.toString());
  const posts = submissions(instance);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.sessionId, SESSION);
  assert.equal(posts[0].body.sharedTarget, undefined);
  assert.equal(String(posts[0].headers.authorization), "Bearer remote-token");
  // 传输层在派发会话请求前核对健康
  assert.ok(instance.requests.indexOf(instance.requests.find((r) => r.path === "/health")!) < instance.requests.indexOf(posts[0]));
  assert.equal(executions(dir), 0);
});

it("清单声明 use/close 的动作缺少 --session 时在启动实例之前拒绝", async (t) => {
  const { workspace, instance, dir } = await fixture(t, { record: "absent" });
  for (const ref of ["demo.session/click", "demo.session/close"]) {
    const proc = await workspace.runInproc(["run", ref, "--json"]);
    assert.equal(proc.exitCode, 2, ref);
    const error = errorOf(proc);
    assert.equal(error.code, "INVALID_ARGUMENT");
    assert.equal(error.details.sessionRole, ref.endsWith("click") ? "use" : "close");
    assert.equal(error.details.phase, "control");
    assert.match(JSON.parse(proc.stdout.toString("utf8")).hint, /--session/);
  }
  assert.equal(executions(dir), 0);
  assert.deepEqual(instance.requests, []);
  assert.ok(!existsSync(resolveServerRecordPath("local-shared", workspace.home!)));
  assertNoStart(workspace);
  // 显式 --shared 同样先于连接拒绝
  const explicit = await workspace.runInproc(["run", "demo.session/click", "--shared", "--json"], { cwd: workspace.home });
  assert.equal(explicit.exitCode, 2);
  assert.equal(errorOf(explicit).details.sessionRole, "use");
});

it("清单声明 open 的动作携带 --session 时在连接之前拒绝", async (t) => {
  const { workspace, instance, dir } = await fixture(t);
  const proc = await workspace.runInproc(["run", "demo.session/open", "--shared", "--session", SESSION, "--json"], { cwd: workspace.home });
  assert.equal(proc.exitCode, 2);
  const error = errorOf(proc);
  assert.equal(error.code, "INVALID_ARGUMENT");
  assert.equal(error.details.sessionRole, "open");
  assert.equal(executions(dir), 0);
  assert.deepEqual(instance.requests, []);
});

it("远端目标不读本机清单，会话角色交由宿主最终校验", async (t) => {
  const { workspace, instance } = await fixture(t, { record: "absent", link: false });
  instance.reply = (_req, res) => {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, runId: "", error: { code: "INVALID_ARGUMENT", message: "open does not accept a session", details: { phase: "control" } } }));
  };
  const proc = await workspace.runInproc(["run", "demo.session/open", "--server", instance.url, "--session", SESSION, "--json"], { cwd: workspace.home });
  assert.equal(proc.exitCode, 1);
  assert.equal(errorOf(proc).message, "open does not accept a session");
  assert.equal(submissions(instance)[0].body.sessionId, SESSION);
});
