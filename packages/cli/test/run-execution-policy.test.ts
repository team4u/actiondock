import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { linkPackage } from "@actiondock/core/registry";
import { createServerRegistryRecord, resolveServerRecordPath, writeServerRecord } from "@actiondock/core/server";
import { CLI_VERSION } from "../src/commands/index";
import {
  FAKE_SHARED_INSTANCE_ID,
  FAKE_SHARED_TOKEN,
  startFakeSharedInstance,
  type FakeSharedInstance,
} from "./helpers/fake-shared-instance";
import { createCliWorkspace, type CliWorkspace } from "./helpers/temp-workspace";

/**
 * 阶段二清单执行策略的 CLI 根调用路由：direct 与旧清单前台不探测；prefer 严格探测、缺席前台、
 * 状态不明报错；required 允许启动且未登记只提示登记。决策全部先于依赖安装与业务请求。
 */

function echoSource(dir: string): string {
  return `import { appendFileSync } from "node:fs";
export default {
  async run(input) {
    appendFileSync(${JSON.stringify(join(dir, "executions.log"))}, JSON.stringify({ pid: process.pid }) + "\\n");
    return { pid: process.pid, tag: input.tag ?? null };
  },
};
`;
}

function executions(dir: string): number {
  const path = join(dir, "executions.log");
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).length : 0;
}

type Policy = "direct" | "prefer" | "required";

/** 第三版清单：包级 prefer，动作可覆盖为 direct / required；旧清单用 schemaVersion 2。 */
function writePolicyPackage(
  dir: string,
  spec: { id: string; schemaVersion?: number; execution?: Policy; actions: Record<string, { execution?: Policy }> }
): void {
  // 直接写文件以保证 v3 字段原样落盘；入口为纯 JavaScript，前台执行不依赖 SDK 导入
  for (const id of Object.keys(spec.actions)) {
    mkdirSync(join(dir, "actions"), { recursive: true });
    writeFileSync(join(dir, `actions/${id}.mjs`), echoSource(dir), "utf8");
  }
  const manifest: Record<string, unknown> = {
    schemaVersion: spec.schemaVersion ?? 3,
    id: spec.id,
    name: spec.id,
    version: "1.0.0",
    actions: Object.fromEntries(
      Object.entries(spec.actions).map(([id, declaration]) => [
        id,
        { entry: `actions/${id}.mjs`, description: `${id} fixture`, inputSchema: { type: "object" }, ...declaration },
      ])
    ),
  };
  if (spec.execution) {
    manifest.execution = spec.execution;
  }
  writeFileSync(join(dir, "actiondock.json"), JSON.stringify(manifest, null, 2), "utf8");
}

interface PolicyFixture {
  workspace: CliWorkspace;
  instance: FakeSharedInstance;
  dir: string;
}

async function fixture(
  t: TestContext,
  options: {
    prefix?: string;
    link?: boolean;
    schemaVersion?: number;
    execution?: Policy;
    actions?: Record<string, { execution?: Policy }>;
    health?: Record<string, unknown>;
    record?: "online" | "absent" | "not-reusable";
  } = {}
): Promise<PolicyFixture> {
  const workspace = createCliWorkspace({
    prefix: options.prefix ?? "ad-run-policy-",
    withHome: true,
    linkNodeModules: true,
  });
  t.after(() => workspace.cleanup());
  const dir = workspace.dir;
  writePolicyPackage(dir, {
    id: "demo.policy",
    schemaVersion: options.schemaVersion ?? 3,
    execution: options.execution ?? "prefer",
    actions: options.actions ?? { ping: {}, isolated: { execution: "direct" }, must: { execution: "required" } },
  });
  if (options.link !== false) {
    await linkPackage(dir, workspace.home!);
  }
  const instance = await startFakeSharedInstance(t, { health: options.health });
  if ((options.record ?? "online") === "online") {
    await writeRecord(workspace, instance, true);
  } else if (options.record === "not-reusable") {
    await writeRecord(workspace, instance, false);
  }
  return { workspace, instance, dir };
}

function writeRecord(workspace: CliWorkspace, instance: FakeSharedInstance, reusable: boolean) {
  return writeServerRecord(createServerRegistryRecord({
    name: "local-shared",
    url: instance.url,
    instanceId: FAKE_SHARED_INSTANCE_ID,
    pid: process.pid,
    token: FAKE_SHARED_TOKEN,
    reusable,
  }), { customHome: workspace.home! }) as Promise<string>;
}

function serversDir(workspace: CliWorkspace): string {
  return join(workspace.home!, ".actiondock", "servers");
}

function errorOf(proc: { stdout: Buffer }): any {
  const envelope = JSON.parse(proc.stdout.toString("utf8"));
  assert.equal(envelope.ok, false, proc.stdout.toString());
  return envelope.error;
}

function sharedPosts(instance: FakeSharedInstance) {
  return instance.requests.filter((r) => r.method === "POST" && r.path.includes("/actions/"));
}

it("direct 动作与旧清单保持前台执行，不探测共享服务", async (t) => {
  const { workspace, instance, dir } = await fixture(t);
  const direct = await workspace.runInproc(["run", "demo.policy/isolated", "--json", "--", "tag=a"]);
  assert.equal(direct.exitCode, 0, direct.stderr.toString());
  assert.equal(JSON.parse(direct.stdout.toString("utf8")).data.pid, process.pid);
  assert.equal(executions(dir), 1);
  assert.deepEqual(instance.requests, []);

  // 旧清单即使动作与 prefer 包同名也不探测
  const legacy = createCliWorkspace({ prefix: "ad-run-policy-legacy-", withHome: true, linkNodeModules: true });
  t.after(() => legacy.cleanup());
  writePolicyPackage(legacy.dir, { id: "demo.legacy", schemaVersion: 2, actions: { ping: {} } });
  await linkPackage(legacy.dir, workspace.home!);
  const old = await workspace.runInproc(["run", "demo.legacy/ping", "--json"], { cwd: legacy.dir });
  assert.equal(old.exitCode, 0, old.stderr.toString());
  assert.equal(executions(legacy.dir), 1);
  assert.deepEqual(instance.requests, []);
});

it("prefer 未登记且无身份冲突时只在本地执行，不探测", async (t) => {
  const { workspace, instance, dir } = await fixture(t, { link: false });
  const proc = await workspace.runInproc(["run", "demo.policy/ping", "--json"]);
  assert.equal(proc.exitCode, 0, proc.stderr.toString());
  assert.equal(executions(dir), 1);
  assert.deepEqual(instance.requests, []);
});

it("prefer 已登记且实例在线时复用共享服务，业务请求只提交一次并携带身份", async (t) => {
  const { workspace, instance, dir } = await fixture(t);
  instance.reply = (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, runId: "run-prefer-1", data: { pid: 4242 } }));
  };
  const proc = await workspace.runInproc(["run", "demo.policy/ping", "--json", "--", "tag=b"], { cwd: workspace.home });
  assert.equal(proc.exitCode, 0, proc.stderr.toString());
  assert.deepEqual(JSON.parse(proc.stdout.toString("utf8")), { ok: true, runId: "run-prefer-1", data: { pid: 4242 } });
  assert.equal(executions(dir), 0);
  const posts = sharedPosts(instance);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].headers.authorization, `Bearer ${FAKE_SHARED_TOKEN}`);
  assert.equal(posts[0].body.sharedTarget.packageId, "demo.policy");
  assert.equal(posts[0].body.sharedTarget.instanceId, FAKE_SHARED_INSTANCE_ID);
  assert.ok(!instance.requests.some((r) => r.method === "POST" && !r.path.includes("/actions/")), "prefer 不触发重启或启动");
});

it("prefer 已登记但实例缺席时前台执行，不启动服务", async (t) => {
  const { workspace, instance, dir } = await fixture(t, { record: "absent" });
  const proc = await workspace.runInproc(["run", "demo.policy/ping", "--json"]);
  assert.equal(proc.exitCode, 0, proc.stderr.toString());
  assert.equal(executions(dir), 1);
  assert.deepEqual(instance.requests, []);
  assert.ok(!existsSync(resolveServerRecordPath("local-shared", workspace.home!)));
  assert.ok(!existsSync(join(serversDir(workspace), "local-shared.lock")));
});

it("prefer 已登记但实例状态不明时报错保留诊断，不改投前台", async (t) => {
  const { workspace, instance, dir } = await fixture(t, { record: "not-reusable" });
  const proc = await workspace.runInproc(["run", "demo.policy/ping", "--json"]);
  assert.equal(proc.exitCode, 1);
  const error = errorOf(proc);
  assert.equal(error.code, "STORAGE_BUSY");
  assert.equal(error.details.reason, "not_reusable");
  assert.equal(error.details.phase, "control");
  assert.equal(executions(dir), 0);
  assert.deepEqual(instance.requests, []);
});

it("prefer 已登记但实例缺少共享能力时在发送前拒绝，不回退本地", async (t) => {
  const { workspace, instance, dir } = await fixture(t, {
    health: { ok: true, version: "2.21.0", instanceId: FAKE_SHARED_INSTANCE_ID, capabilities: { rest: true, mcp: true } },
  });
  const proc = await workspace.runInproc(["run", "demo.policy/ping", "--json"]);
  assert.equal(proc.exitCode, 1);
  assert.equal(errorOf(proc).code, "PROTOCOL_UNSUPPORTED");
  assert.equal(executions(dir), 0);
  assert.equal(sharedPosts(instance).length, 0);
});

it("prefer 配自定义数据目录时前台执行且不探测", async (t) => {
  const { workspace, instance, dir } = await fixture(t);
  const dataDir = join(workspace.dir, "data");
  mkdirSync(dataDir, { recursive: true });
  const proc = await workspace.runInproc(["run", "demo.policy/ping", "--json", "--data-dir", dataDir]);
  assert.equal(proc.exitCode, 0, proc.stderr.toString());
  assert.equal(executions(dir), 1);
  assert.deepEqual(instance.requests, []);
});

it("required 已登记时复用共享服务并允许无 --shared 的异步提交", async (t) => {
  const { workspace, instance, dir } = await fixture(t);
  instance.reply = (_req, res) => {
    res.writeHead(202, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, runId: "run-required-1", status: "running" }));
  };
  const proc = await workspace.runInproc(["run", "demo.policy/must", "--async", "--request-id", "job-9", "--json"], { cwd: workspace.home });
  assert.equal(proc.exitCode, 0, proc.stderr.toString());
  assert.deepEqual(JSON.parse(proc.stdout.toString("utf8")), {
    ok: true,
    runId: "run-required-1",
    status: "running",
    target: { name: "local-shared", instanceId: FAKE_SHARED_INSTANCE_ID, packageId: "demo.policy" },
  });
  assert.equal(executions(dir), 0);
  const posts = sharedPosts(instance);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.execution.mode, "async");
  assert.equal(String(posts[0].headers["idempotency-key"]), "job-9");
});

it("required 未登记时提示登记，不自动登记当前目录也不启动实例", async (t) => {
  const { workspace, instance, dir } = await fixture(t, { link: false, record: "absent" });
  const proc = await workspace.runInproc(["run", "demo.policy/must", "--json"]);
  assert.equal(proc.exitCode, 2);
  const error = errorOf(proc);
  assert.equal(error.code, "PACKAGE_NOT_FOUND");
  assert.equal(error.details.phase, "control");
  const hint = JSON.parse(proc.stdout.toString("utf8")).hint;
  assert.match(hint, /ad link <path>/);
  assert.equal(executions(dir), 0);
  assert.deepEqual(instance.requests, []);
  assert.ok(!existsSync(resolveServerRecordPath("local-shared", workspace.home!)));
  assert.ok(!existsSync(join(serversDir(workspace), "local-shared.lock")));
});

it("required 配自定义数据目录时在启动前拒绝并提示独立服务", async (t) => {
  const { workspace, instance } = await fixture(t, { record: "absent" });
  const dataDir = join(workspace.dir, "data");
  mkdirSync(dataDir, { recursive: true });
  const proc = await workspace.runInproc(["run", "demo.policy/must", "--json", "--data-dir", dataDir]);
  assert.equal(proc.exitCode, 2);
  const error = errorOf(proc);
  assert.equal(error.code, "INVALID_ARGUMENT");
  assert.equal(error.details.execution, "required");
  assert.equal(error.details.executionSource, "action");
  assert.match(JSON.parse(proc.stdout.toString("utf8")).hint, /ad serve --data-dir <path>/);
  assert.deepEqual(instance.requests, []);
  assert.ok(!existsSync(join(serversDir(workspace), "local-shared.lock")));
});

it("prefer 的异步提交保持确定性：不因实例在线而隐式进入共享实例", async (t) => {
  const { workspace, instance, dir } = await fixture(t);
  instance.reply = (_req, res) => {
    res.writeHead(202, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, runId: "run-prefer-async", status: "running" }));
  };
  const implicit = await workspace.runInproc(["run", "demo.policy/ping", "--async", "--json"], { cwd: workspace.home });
  assert.equal(implicit.exitCode, 2);
  const error = errorOf(implicit);
  assert.equal(error.code, "INVALID_ARGUMENT");
  assert.equal(error.details.execution, "prefer");
  assert.equal(error.details.executionSource, "package");
  assert.match(JSON.parse(implicit.stdout.toString("utf8")).hint, /Add --shared/);
  assert.deepEqual(instance.requests, [], "拒绝发生在探测之前");
  assert.equal(executions(dir), 0);
  // 显式 --shared 才受理
  const explicit = await workspace.runInproc(["run", "demo.policy/ping", "--shared", "--async", "--json"], { cwd: workspace.home });
  assert.equal(explicit.exitCode, 0, explicit.stderr.toString());
  assert.equal(JSON.parse(explicit.stdout.toString("utf8")).status, "running");
});

it("隐式选中共享实例时显式远端凭据按显式 --shared 同口径拒绝，required 在启动前拒绝", async (t) => {
  const absent = await fixture(t, { record: "absent", prefix: "ad-run-policy-cred-" });
  const required = await absent.workspace.runInproc(["run", "demo.policy/must", "--token", "secret-token", "--json"]);
  assert.equal(required.exitCode, 2);
  const error = errorOf(required);
  assert.equal(error.code, "INVALID_ARGUMENT");
  assert.match(error.message, /--token cannot be combined with the shared instance selected by the action's execution policy/);
  assert.ok(!required.stdout.toString().includes("secret-token"));
  assert.ok(!existsSync(join(serversDir(absent.workspace), "local-shared.lock")), "required 在 ensure 之前拒绝");
  assert.ok(!existsSync(resolveServerRecordPath("local-shared", absent.workspace.home!)));

  const online = await fixture(t, { prefix: "ad-run-policy-cred-" });
  const prefer = await online.workspace.runInproc(["run", "demo.policy/ping", "--insecure", "--json"], { cwd: online.workspace.home });
  assert.equal(prefer.exitCode, 2);
  assert.match(errorOf(prefer).message, /--insecure cannot be combined/);
  assert.equal(sharedPosts(online.instance).length, 0);
  // 前台路径不选中共享实例：凭据仍按原行为忽略，不改投也不报错
  const foreground = await online.workspace.runInproc(["run", "demo.policy/isolated", "--token", "ignored", "--json"]);
  assert.equal(foreground.exitCode, 0, foreground.stderr.toString());
});

it("前台目标的 --async 仍被拒绝并提示可用的常驻目标选项", async (t) => {
  const { workspace, instance } = await fixture(t, { record: "absent" });
  const direct = await workspace.runInproc(["run", "demo.policy/isolated", "--async", "--json"]);
  assert.equal(direct.exitCode, 1);
  assert.equal(errorOf(direct).code, "EXECUTION_FAILURE");
  assert.match(errorOf(direct).message, /Async execution requires a long-running ActionDock server/);
  assert.match(errorOf(direct).message, /--shared/);
  // prefer 缺席时同样不隐式进入前台异步，确定性拒绝口径与在线时一致
  const prefer = await workspace.runInproc(["run", "demo.policy/ping", "--async", "--json"]);
  assert.equal(prefer.exitCode, 2);
  assert.equal(errorOf(prefer).code, "INVALID_ARGUMENT");
  assert.match(JSON.parse(prefer.stdout.toString("utf8")).hint, /Add --shared/);
  assert.deepEqual(instance.requests, []);
});

it("远端目标按原服务执行，不读本机清单也不附带共享身份", async (t) => {
  const { workspace, instance } = await fixture(t, { record: "absent" });
  instance.reply = (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, runId: "run-remote-1", data: { remote: true } }));
  };
  const proc = await workspace.runInproc([
    "run", "demo.policy/must", "--server", instance.url, "--token", "remote-token", "--json",
  ], { cwd: workspace.home });
  assert.equal(proc.exitCode, 0, proc.stderr.toString());
  assert.deepEqual(JSON.parse(proc.stdout.toString("utf8")), { ok: true, runId: "run-remote-1", data: { remote: true } });
  const posts = sharedPosts(instance);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].headers.authorization, "Bearer remote-token");
  assert.equal(posts[0].body.sharedTarget, undefined);
  assert.ok(!instance.requests.some((r) => r.path === "/health" || r.path === "/ready"));
});

it("控制阶段预算到期按 ACTION_TIMEOUT 报告未提交，不派发业务请求", async (t) => {
  const { workspace, instance } = await fixture(t);
  // 实例排空：/ready 返回 503，等待替换实例直至预算耗尽
  instance.readyStatus = 503;
  const proc = await workspace.runInproc(["run", "demo.policy/must", "--json", "--timeout", "300ms"], { cwd: workspace.home });
  assert.equal(proc.exitCode, 1);
  const error = errorOf(proc);
  assert.equal(error.code, "ACTION_TIMEOUT");
  assert.equal(error.details.phase, "control");
  assert.equal(error.details.packageId, "demo.policy");
  assert.equal(error.details.actionId, "must");
  assert.match(error.message, /before the action was submitted/);
  assert.equal(sharedPosts(instance).length, 0);
  assert.ok(!instance.requests.some((r) => r.method === "POST" && !r.path.includes("/actions/")), "排空等待不申请重启");
});

it("显式 --shared 优先于清单策略，-P 路径提示只接受已登记包", async (t) => {
  const { workspace, instance, dir } = await fixture(t);
  instance.reply = (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, runId: "run-explicit-1", data: { shared: true } }));
  };
  // direct 动本应前台；显式 --shared 仍走共享路径并携带身份
  const explicit = await workspace.runInproc(["run", "demo.policy/isolated", "--shared", "--json"], { cwd: workspace.home });
  assert.equal(explicit.exitCode, 0, explicit.stderr.toString());
  assert.deepEqual(JSON.parse(explicit.stdout.toString("utf8")), { ok: true, runId: "run-explicit-1", data: { shared: true } });
  assert.equal(executions(dir), 0);
  const posts = sharedPosts(instance);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.sharedTarget.packageId, "demo.policy");

  const path = await workspace.runInproc(["run", "echo", "-P", dir, "--shared", "--json"]);
  assert.equal(path.exitCode, 2);
  const error = errorOf(path);
  assert.equal(error.code, "PACKAGE_NOT_FOUND");
  assert.match(error.message, /looks like a filesystem path/);
  assert.equal(sharedPosts(instance).length, 1);
});

it("同版本实例缺少能力时的提示沿用统一入口：停启到默认数据目录而非重启原实例", async (t) => {
  const { workspace } = await fixture(t, {
    health: { ok: true, version: CLI_VERSION, instanceId: FAKE_SHARED_INSTANCE_ID, capabilities: { rest: true } },
  });
  const proc = await workspace.runInproc(["run", "demo.policy/must", "--json"], { cwd: workspace.home });
  assert.equal(proc.exitCode, 1);
  const hint = JSON.parse(proc.stdout.toString("utf8")).hint;
  assert.match(hint, /ad serve stop local-shared/);
  assert.match(hint, /default data directory/);
});
