import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { realpathSync } from "node:fs";
import { loadProjectConfig } from "@actiondock/core/project";
import { linkPackage } from "@actiondock/core/registry";
import {
  buildSharedExecutionTarget,
  createServerRegistryRecord,
  resolveServerRecordPath,
  writeServerRecord,
} from "@actiondock/core/server";
import {
  resolveSharedPackageIdentity,
  toSharedExecutionTarget,
} from "../src/services/shared-run";
import { CLI_VERSION } from "../src/commands/index";
import { createCliWorkspace, writePackageFixture, type CliWorkspace } from "./helpers/temp-workspace";

const SHARED_TOKEN = "shared-secret-token";
const INSTANCE_ID = "11111111-2222-4333-8444-555555555555";

interface RecordedRequest {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: any;
}

interface FakeSharedInstance {
  url: string;
  requests: RecordedRequest[];
  /** 当前 /health 响应体；测试可随时改写以模拟能力缺失或实例替换 */
  health: Record<string, unknown>;
  /** 业务与查询请求的应答函数；默认返回成功结果 */
  reply: (req: RecordedRequest, res: ServerResponse, raw: IncomingMessage) => void;
}

async function readBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : undefined;
}

/**
 * 以假共享实例替代真实 `ad serve --shared`：按注册记录的地址与令牌响应 `/health`、
 * 执行与运行记录端点，记录每个到达的请求供断言「业务请求至多提交一次」。
 */
async function startFakeSharedInstance(
  t: TestContext,
  options: { health?: Record<string, unknown> } = {}
): Promise<FakeSharedInstance> {
  const instance: FakeSharedInstance = {
    url: "",
    requests: [],
    health: options.health ?? {
      ok: true,
      status: "healthy",
      version: "2.22.0",
      instanceId: INSTANCE_ID,
      capabilities: { rest: true, mcp: true, sharedExecution: 1 },
    },
    reply: (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, runId: "run-fake-1", data: { converted: true } }));
    },
  };
  const server: Server = createServer(async (req, res) => {
    const body = req.method === "POST" ? await readBody(req) : undefined;
    const record: RecordedRequest = {
      method: req.method ?? "",
      path: req.url ?? "",
      headers: req.headers,
      body,
    };
    instance.requests.push(record);
    if (record.path === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(instance.health));
      return;
    }
    if (record.path === "/ready") {
      res.writeHead(200).end(JSON.stringify({ ok: true, status: "ready" }));
      return;
    }
    instance.reply(record, res, req);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  instance.url = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  return instance;
}

/** 在独立用户环境下登记源码包并写入指向假实例的 `local-shared` 注册记录。 */
async function fixture(t: TestContext, options: { health?: Record<string, unknown>; link?: boolean } = {}) {
  const workspace = createCliWorkspace({
    prefix: "ad-run-shared-",
    withHome: true,
    linkNodeModules: true,
    fixture: {
      id: "csv.tools",
      version: "1.2.3",
      actions: { convert: { entry: "actions/convert.ts", description: "Convert a file" } },
    },
  });
  t.after(() => workspace.cleanup());
  if (options.link !== false) {
    await linkPackage(workspace.dir, homeOf(workspace));
  }
  const instance = await startFakeSharedInstance(t, options);
  await writeServerRecord(createServerRegistryRecord({
    name: "local-shared",
    url: instance.url,
    instanceId: INSTANCE_ID,
    pid: process.pid,
    token: SHARED_TOKEN,
    reusable: true,
  }), { customHome: homeOf(workspace) });
  return { workspace, instance };
}

function postCount(instance: FakeSharedInstance): number {
  return instance.requests.filter((r) => r.method === "POST" && r.path.includes("/actions/")).length;
}

/** 独立用户环境目录（夹具总是创建 home）。 */
function homeOf(workspace: CliWorkspace): string {
  const home = workspace.home;
  assert.ok(home);
  return home;
}

function stdoutJson(proc: { stdout: Buffer }): any {
  return JSON.parse(proc.stdout.toString("utf8"));
}

/** 顶层错误信封：code/message/details 位于 error 字段，hint 位于顶层。 */
function errorOf(proc: { stdout: Buffer }): any {
  const envelope = stdoutJson(proc);
  assert.equal(envelope.ok, false, proc.stdout.toString());
  return envelope.error;
}

it("显式 --shared 与目标、传输及数据目录选项互斥，冲突在启动与请求之前拒绝", async (t) => {
  const { workspace, instance } = await fixture(t);
  const conflicts = [
    ["--shared", "--profile", "local", "--", "key=value"],
    ["--shared", "--server", "http://127.0.0.1:9", "--", "key=value"],
    ["--shared", "--token", "env-token", "--", "key=value"],
    ["--shared", "--insecure", "--", "key=value"],
    ["--shared", "--allow-insecure-http", "--", "key=value"],
    ["--shared", "--data-dir", join(workspace.dir, "data"), "--", "key=value"],
  ];
  for (const conflict of conflicts) {
    const proc = await workspace.runInproc(["run", "csv.tools/convert", "--json", ...conflict]);
    assert.equal(proc.exitCode, 2, `${conflict.join(" ")}\n${proc.stderr.toString()}`);
    const result = JSON.parse(proc.stdout.toString("utf8"));
    assert.equal(errorOf(proc).code, "INVALID_ARGUMENT");
    assert.match(errorOf(proc).message, /--shared cannot be combined with/);
  }
  assert.deepEqual(instance.requests, []);
  assert.ok(!existsSync(join(homeOf(workspace), ".actiondock", "servers", "local-shared.lock")));
});

it("--shared 优先于目标地址环境变量与默认 Profile，只使用注册凭据并提交一次带身份的请求", async (t) => {
  const { workspace, instance } = await fixture(t);
  instance.reply = (req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, runId: "run-sync-1", data: { rows: 3 } }));
  };
  const proc = await workspace.runInproc(["run", "csv.tools/convert", "--shared", "--json", "--", "source=report.csv"], {
    cwd: homeOf(workspace),
    env: {
      ACTIONDOCK_SERVER_URL: "http://127.0.0.1:9",
      ACTIONDOCK_PROFILE: "local",
      ACTIONDOCK_TOKEN: "env-token-must-be-ignored",
    },
  });
  assert.equal(proc.exitCode, 0, proc.stderr.toString());
  assert.deepEqual(stdoutJson(proc), { ok: true, runId: "run-sync-1", data: { rows: 3 } });
  const posts = instance.requests.filter((r) => r.method === "POST");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].path, "/api/v2/actions/csv.tools%2Fconvert/run");
  assert.equal(posts[0].headers.authorization, `Bearer ${SHARED_TOKEN}`);
  const requestId = posts[0].body.execution.requestId;
  assert.match(requestId, /^[a-f0-9-]{36}$/);
  assert.equal(String(posts[0].headers["idempotency-key"]), requestId);
  assert.deepEqual(posts[0].body.input, { source: "report.csv" });
  assert.deepEqual(posts[0].body.config, {});
  assert.deepEqual(posts[0].body.sharedTarget, buildSharedExecutionTarget({
    instanceId: INSTANCE_ID,
    manifest: loadProjectConfig(workspace.dir),
    realPath: realpathSync(workspace.dir),
  }));
  assert.ok(!proc.stdout.toString().includes(SHARED_TOKEN));
  assert.ok(!proc.stdout.toString().includes(instance.url));
});

it("--shared --async 返回受理票据并补充非敏感目标信息，人类模式沿用原输出契约", async (t) => {
  const { workspace, instance } = await fixture(t);
  instance.reply = (_req, res) => {
    res.writeHead(202, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, runId: "run-async-7", status: "running" }));
  };
  const machine = await workspace.runInproc(["run", "csv.tools/convert", "--shared", "--async", "--request-id", "job-42", "--json", "--", "url=https://example.org/a"]);
  assert.equal(machine.exitCode, 0, machine.stderr.toString());
  assert.deepEqual(stdoutJson(machine), {
    ok: true,
    runId: "run-async-7",
    status: "running",
    target: { name: "local-shared", instanceId: INSTANCE_ID, packageId: "csv.tools" },
  });
  const human = await workspace.runInproc(["run", "csv.tools/convert", "--shared", "--async", "--", "url=https://example.org/b"]);
  assert.equal(human.exitCode, 0, human.stderr.toString());
  assert.equal(human.stdout.toString("utf8"), "run-async-7\n");
  assert.match(human.stderr.toString(), /\[running\] runId: run-async-7/);
  assert.equal(postCount(instance), 2);
  const submissions = instance.requests.filter((r) => r.path.includes("/actions/"));
  assert.equal(String(submissions[0].headers["idempotency-key"]), "job-42");
  assert.equal(submissions[0].body.execution.mode, "async");
  assert.match(String(submissions[1].headers["idempotency-key"]), /^[a-f0-9-]{36}$/);
});

it("已发送后断链返回未知结果，引导用 --shared 反查且不含令牌与动态地址，不重发", async (t) => {
  const { workspace, instance } = await fixture(t);
  instance.reply = (_req, _res, raw) => {
    raw.socket?.destroy();
  };
  const proc = await workspace.runInproc(["run", "csv.tools/convert", "--shared", "--json", "--", "key=value"]);
  assert.equal(proc.exitCode, 1);
  const result = stdoutJson(proc);
  assert.equal(result.ok, false);
  assert.equal(result.runId, "");
  assert.equal(result.error.code, "SERVICE_RESULT_UNKNOWN");
  const { requestId, target } = result.error.details;
  assert.match(requestId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(target, { name: "local-shared", instanceId: INSTANCE_ID, packageId: "csv.tools" });
  assert.equal(result.hint, `Tip: Check the run on the same shared instance with \`ad runs watch --shared --request-id ${requestId}\`. Do not retry while the result is unknown.`);
  assert.equal(postCount(instance), 1);
  const output = proc.stdout.toString() + proc.stderr.toString();
  assert.ok(!output.includes(SHARED_TOKEN));
  assert.ok(!output.includes(instance.url));
});

it("服务端明确拒绝时原样保留错误码与标识，不改投本地", async (t) => {
  const { workspace, instance } = await fixture(t);
  instance.reply = (_req, res) => {
    res.writeHead(409, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      ok: false,
      runId: "",
      error: {
        code: "ACTION_PACKAGE_VERSION_CONFLICT",
        message: "Package 'csv.tools' changed",
        details: { phase: "control", packageId: "csv.tools", instanceId: INSTANCE_ID },
      },
    }));
  };
  const proc = await workspace.runInproc(["run", "csv.tools/convert", "--shared", "--json", "--", "key=value"]);
  assert.equal(proc.exitCode, 1);
  const result = stdoutJson(proc);
  assert.equal(result.error.code, "ACTION_PACKAGE_VERSION_CONFLICT");
  assert.equal(result.error.details.instanceId, INSTANCE_ID);
  assert.equal(result.error.details.packageId, "csv.tools");
  assert.equal(result.error.details.target.packageId, "csv.tools");
  assert.equal(postCount(instance), 1);
});

it("共享实例缺少或使用未知 sharedExecution 能力等级时在业务请求前以 PROTOCOL_UNSUPPORTED 拒绝", async (t) => {
  for (const capabilities of [{ rest: true, mcp: true }, { rest: true, mcp: true, sharedExecution: 2 }]) {
    const { workspace, instance } = await fixture(t, {
      health: { ok: true, version: "2.21.0", instanceId: INSTANCE_ID, capabilities },
    });
    const proc = await workspace.runInproc(["run", "csv.tools/convert", "--shared", "--json", "--", "key=value"]);
    assert.equal(proc.exitCode, 1);
    assert.equal(errorOf(proc).code, "PROTOCOL_UNSUPPORTED");
    assert.match(errorOf(proc).message, /shared execution/);
    assert.equal(errorOf(proc).details.phase, "control");
    assert.match(stdoutJson(proc).hint, /ad serve restart local-shared/);
    assert.equal(postCount(instance), 0);
  }
});

it("与当前安装同版本的实例缺少能力时提示升级安装而非重启", async (t) => {
  const { workspace, instance } = await fixture(t, {
    health: { ok: true, version: CLI_VERSION, instanceId: INSTANCE_ID, capabilities: { rest: true, mcp: true } },
  });
  const proc = await workspace.runInproc(["run", "csv.tools/convert", "--shared", "--json"]);
  assert.equal(proc.exitCode, 1);
  assert.equal(errorOf(proc).code, "PROTOCOL_UNSUPPORTED");
  assert.match(stdoutJson(proc).hint, /Upgrade ActionDock/);
  assert.doesNotMatch(stdoutJson(proc).hint, /ad serve restart/);
  assert.equal(postCount(instance), 0);
});

it("未登记的包与上游 MCP 包不能进入共享路径，且不会冷启动实例", async (t) => {
  const { workspace, instance } = await fixture(t, { link: false });
  const unregistered = await workspace.runInproc(["run", "csv.tools/convert", "--shared", "--json", "--", "key=value"]);
  assert.equal(unregistered.exitCode, 2);
  assert.equal(errorOf(unregistered).code, "PACKAGE_NOT_FOUND");
  assert.match(stdoutJson(unregistered).hint, /ad link <path>/);
  const upstream = await workspace.runInproc(["run", "mcp.sample/tool", "--shared", "--json"]);
  assert.equal(upstream.exitCode, 2);
  assert.equal(errorOf(upstream).code, "INVALID_ARGUMENT");
  const bare = await workspace.runInproc(["run", "convert", "--shared", "--json"]);
  assert.equal(bare.exitCode, 2);
  assert.match(errorOf(bare).message, /must name its package/);
  assert.deepEqual(instance.requests, []);
});

it("短名引用必须唯一命中已登记包，多个候选时要求完整包 ID", async (t) => {
  const workspace = createCliWorkspace({ prefix: "ad-run-shared-ambiguous-", withHome: true });
  t.after(() => workspace.cleanup());
  for (const id of ["alpha.tools", "beta.tools"]) {
    const dir = join(workspace.dir, id.replace(".", "-"));
    mkdirSync(dir, { recursive: true });
    writePackageFixture(dir, { id, actions: { convert: { entry: "actions/convert.ts" } } });
    await linkPackage(dir, homeOf(workspace));
  }
  const proc = await workspace.runInproc(["run", "tools/convert", "--shared", "--json"]);
  assert.equal(proc.exitCode, 2);
  const result = stdoutJson(proc);
  assert.equal(errorOf(proc).code, "INVALID_ARGUMENT");
  assert.match(errorOf(proc).message, /alpha\.tools, beta\.tools/);
});

it("当前工程与已登记包同 ID 不同源时拒绝共享调用", async (t) => {
  const { workspace, instance } = await fixture(t);
  const twin = join(workspace.dir, "twin-csv");
  mkdirSync(twin, { recursive: true });
  writePackageFixture(twin, { id: "csv.tools", version: "1.2.3", actions: { convert: { entry: "actions/convert.ts" } } });
  const proc = await workspace.runInproc(["run", "csv.tools/convert", "--shared", "--json"], { cwd: twin });
  assert.equal(proc.exitCode, 1);
  const conflict = errorOf(proc);
  assert.equal(conflict.code, "PACKAGE_ID_CONFLICT");
  assert.equal(conflict.details.incomingPath, twin);
  assert.equal(conflict.details.existingPath, workspace.dir);
  assert.deepEqual(instance.requests, []);
});

it("共享身份按已登记真实路径与清单经核心单一实现求值，不含明文路径", async (t) => {
  const { workspace } = await fixture(t);
  const identity = await resolveSharedPackageIdentity({ ref: "csv.tools/convert", customHome: homeOf(workspace) });
  assert.deepEqual(identity, {
    packageId: "csv.tools",
    realPath: realpathSync(workspace.dir),
    manifest: loadProjectConfig(workspace.dir),
  });
  const connection = {
    record: createServerRegistryRecord({ name: "local-shared", url: "http://127.0.0.1:1", instanceId: INSTANCE_ID }),
    health: {},
    reused: true,
    aligned: false,
  };
  const target = toSharedExecutionTarget(identity, connection);
  assert.deepEqual(target, buildSharedExecutionTarget({
    instanceId: INSTANCE_ID,
    manifest: loadProjectConfig(workspace.dir),
    realPath: realpathSync(workspace.dir),
  }));
  assert.equal(target.packageId, "csv.tools");
  assert.equal(target.version, "1.2.3");
  assert.match(target.manifestDigest, /^sha256-[0-9a-f]{64}$/);
  assert.match(target.sourceDigest, /^sha256-[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(target).includes(workspace.dir));
});

it("runs show/list/watch/cancel --shared 只连接已有实例并沿用同一目标", async (t) => {
  const { workspace, instance } = await fixture(t);
  const runRecord = {
    id: "run-async-7",
    rootRunId: "run-async-7",
    packageId: "csv.tools",
    packageInstanceId: "csv.tools@1.2.3",
    actionId: "convert",
    generationId: "gen-1",
    ownerId: "owner-1",
    requestId: "job-42",
    status: "success",
    output: { rows: 3 },
    startedAt: "2026-12-18T00:00:00.000Z",
    finishedAt: "2026-12-18T00:00:01.000Z",
  };
  instance.reply = (req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.method === "GET" && req.path.startsWith("/api/v2/runs?")) {
      const query = new URL(req.path, instance.url).searchParams;
      res.end(JSON.stringify({ ok: true, total: 1, items: query.getAll("requestIds").every((id) => id === runRecord.requestId) ? [runRecord] : [], limit: Number(query.get("limit")), offset: 0 }));
    } else if (req.method === "GET") {
      res.end(JSON.stringify(runRecord));
    } else {
      res.end(JSON.stringify({ ok: true, runId: "run-async-7", status: "cancelled" }));
    }
  };

  const show = await workspace.runInproc(["runs", "show", "run-async-7", "--shared", "--json"], { cwd: homeOf(workspace) });
  assert.equal(show.exitCode, 0, show.stderr.toString());
  assert.equal(stdoutJson(show).id, "run-async-7");

  const list = await workspace.runInproc(["runs", "list", "--shared", "--request-id", "job-42"]);
  assert.equal(list.exitCode, 0, list.stderr.toString());
  assert.match(list.stdout.toString(), /Execution Runs on shared instance 'local-shared'/);
  assert.ok(!list.stdout.toString().includes(instance.url));
  const listRequest = instance.requests.find((r) => r.path.startsWith("/api/v2/runs?"));
  assert.equal(new URL(listRequest!.path, instance.url).searchParams.getAll("requestIds").join(","), "job-42");
  assert.equal(String(listRequest?.headers.authorization), `Bearer ${SHARED_TOKEN}`);

  const watch = await workspace.runInproc(["runs", "watch", "--shared", "--request-id", "job-42", "--json"], { cwd: homeOf(workspace) });
  assert.equal(watch.exitCode, 0, watch.stderr.toString());
  const watched = stdoutJson(watch);
  assert.equal(watched.ok, true);
  assert.equal(watched.runs[0].runId, "run-async-7");
  assert.equal(watched.runs[0].status, "success");

  const cancel = await workspace.runInproc(["runs", "cancel", "run-async-7", "--shared", "--json"], { cwd: homeOf(workspace) });
  assert.equal(cancel.exitCode, 0, cancel.stderr.toString());
  assert.equal(stdoutJson(cancel).outcome, "requested");
  assert.ok(instance.requests.some((r) => r.path === "/api/v2/runs/run-async-7/cancel" && r.method === "POST"));
  assert.equal(instance.requests.filter((r) => r.path === "/health").length >= 4, true);
});

it("实例已退出时 runs --shared 报告不可用并指向本地持久化记录，不启动实例", async (t) => {
  const { workspace, instance } = await fixture(t);
  await writeServerRecord(createServerRegistryRecord({
    name: "local-shared",
    url: instance.url,
    instanceId: INSTANCE_ID,
    pid: 2147483646,
    token: SHARED_TOKEN,
    reusable: true,
  }), { customHome: homeOf(workspace) });
  const proc = await workspace.runInproc(["runs", "show", "run-async-7", "--shared", "--json"], { cwd: homeOf(workspace) });
  assert.equal(proc.exitCode, 1);
  assert.equal(errorOf(proc).code, "UPSTREAM_UNAVAILABLE");
  assert.equal(errorOf(proc).details.reason, "dead");
  assert.equal(errorOf(proc).details.phase, "control");
  assert.match(stdoutJson(proc).hint, /only connects to an existing instance/);
  assert.match(stdoutJson(proc).hint, /ad runs show <runId> --profile local -P <package-id>/);
  assert.ok(!proc.stdout.toString().includes(SHARED_TOKEN));
  assert.ok(existsSync(resolveServerRecordPath("local-shared", homeOf(workspace))));
  assert.ok(!existsSync(join(homeOf(workspace), ".actiondock", "servers", "local-shared.lock")));
  assert.deepEqual(instance.requests, []);

  const cancel = await workspace.runInproc(["runs", "cancel", "run-async-7", "--shared"], { cwd: homeOf(workspace) });
  assert.equal(cancel.exitCode, 1);
  assert.match(cancel.stderr.toString(), /Shared server 'local-shared' is not running/);
  assert.match(cancel.stderr.toString(), /cancellation must be sent to the online instance/);
  assert.deepEqual(instance.requests, []);
});

it("runs --shared 与 --profile/--server/--data-dir 互斥", async (t) => {
  const { workspace, instance } = await fixture(t);
  for (const args of [
    ["runs", "list", "--shared", "--profile", "local", "--json"],
    ["runs", "show", "run-1", "--shared", "--server", "http://127.0.0.1:9", "--json"],
    ["runs", "cancel", "run-1", "--shared", "--token", "x", "--json"],
    ["runs", "watch", "run-1", "--shared", "--data-dir", join(workspace.dir, "data"), "--json"],
  ]) {
    const proc = await workspace.runInproc(args);
    assert.equal(proc.exitCode, 2, args.join(" "));
    assert.equal(errorOf(proc).code, "INVALID_ARGUMENT");
  }
  assert.deepEqual(instance.requests, []);
});

it("远端目标不读取本机注册表：注册表损坏时 --server 查询照常而 --shared 需要注册记录", async (t) => {
  const workspace: CliWorkspace = createCliWorkspace({ prefix: "ad-run-shared-remote-", withHome: true });
  t.after(() => workspace.cleanup());
  mkdirSync(join(homeOf(workspace), ".actiondock"), { recursive: true });
  writeFileSync(join(homeOf(workspace), ".actiondock", "registry.json"), "{ not json", "utf8");
  const instance = await startFakeSharedInstance(t);
  instance.reply = (req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(req.path.startsWith("/api/v2/runs?") ? { ok: true, items: [] } : { ok: true, runId: "r", status: "cancelled" }));
  };
  const remote = await workspace.runInproc(["runs", "list", "--server", instance.url, "-P", "csv.tools", "--json"]);
  assert.equal(remote.exitCode, 0, remote.stderr.toString());
  assert.deepEqual(stdoutJson(remote), []);
  const shared = await workspace.runInproc(["runs", "list", "--shared", "--json"]);
  assert.equal(shared.exitCode, 1, shared.stderr.toString());
  assert.equal(errorOf(shared).code, "UPSTREAM_UNAVAILABLE", shared.stdout.toString());
  assert.equal(errorOf(shared).details.reason, "absent");
  // 只有远端查询到达假实例；--shared 未写入注册记录，既没有启动实例，也没有发送任何探测或请求
  assert.deepEqual(instance.requests.map((r) => `${r.method} ${r.path}`), [
    "GET /api/v2/runs?packageId=csv.tools&limit=20&offset=0",
  ]);
});

it("注册记录指向非回环地址时拒绝发送凭据", async (t) => {
  const workspace = createCliWorkspace({
    prefix: "ad-run-shared-loopback-",
    withHome: true,
    fixture: { id: "demo.shared", actions: { echo: { entry: "actions/echo.ts" } } },
  });
  t.after(() => workspace.cleanup());
  await linkPackage(workspace.dir, homeOf(workspace));
  await writeServerRecord(createServerRegistryRecord({
    name: "local-shared",
    url: "http://203.0.113.10:5177",
    instanceId: INSTANCE_ID,
    pid: process.pid,
    token: SHARED_TOKEN,
    reusable: true,
  }), { customHome: homeOf(workspace) });
  const proc = await workspace.runInproc(["runs", "list", "--shared", "--json"]);
  assert.equal(proc.exitCode, 1);
  assert.equal(errorOf(proc).code, "SERVER_ERROR");
  assert.equal(errorOf(proc).details.reason, "not_loopback");
  assert.match(errorOf(proc).message, /refusing to send credentials/);
  assert.ok(!proc.stdout.toString().includes(SHARED_TOKEN));
  const run = await workspace.runInproc(["run", "demo.shared/x", "--shared", "--json"], { cwd: workspace.dir });
  assert.equal(run.exitCode, 1);
  assert.equal(errorOf(run).details.reason, "not_loopback");
});
