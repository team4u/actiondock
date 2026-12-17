import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { createCliWorkspace } from "./helpers/temp-workspace";

/**
 * 第二阶段执行策略与会话角色元数据的命令行描述：
 * - 第三版清单的有效 execution、executionSource 与动作项声明的 session 经 ad describe 的 JSON 与人类输出展示；
 * - 前台 describe 与 list 不启动共享服务、不导入动作实现；
 * - 旧清单保持 direct / default 且不带 session，非法声明在读取阶段报 MANIFEST_INVALID；
 * - 旧远端未携带策略字段时载荷缺省、不报错。
 */

const MARKER_MODULE = (marker: string) =>
  [
    'import { writeFileSync } from "node:fs";',
    `writeFileSync(${JSON.stringify(marker)}, "imported");`,
    'export default { run: () => "ok" };',
    "",
  ].join("\n");

function writeBrowserPackage(dir: string, withMarker: boolean) {
  mkdirSync(join(dir, "actions"), { recursive: true });
  const marker = join(dir, "actions", "imported.txt");
  for (const name of ["open", "click", "close", "parse-html"]) {
    writeFileSync(
      join(dir, "actions", `${name}.ts`),
      withMarker ? MARKER_MODULE(marker) : 'export default { run: () => "ok" };\n'
    );
  }
  writeFileSync(
    join(dir, "actiondock.json"),
    JSON.stringify(
      {
        schemaVersion: 3,
        id: "test.browser",
        name: "Browser",
        version: "1.1.0",
        execution: "required",
        actions: {
          open: { entry: "actions/open.ts", description: "创建浏览器会话", session: "open" },
          click: { entry: "actions/click.ts", execution: "required", session: "use" },
          close: { entry: "actions/close.ts", session: "close" },
          "parse-html": { entry: "actions/parse-html.ts", execution: "direct" },
        },
      },
      null,
      2
    )
  );
  return marker;
}

function listServerRecords(home: string): string[] {
  const dir = join(home, ".actiondock", "servers");
  return existsSync(dir) ? readdirSync(dir) : [];
}

it("ad describe 展示第三版清单的有效策略与来源，且不启动共享服务、不导入实现", async (t) => {
  const ws = createCliWorkspace({ prefix: "ad-describe-policy-", withHome: true, fixture: { id: "test.browser" } });
  t.after(() => ws.cleanup());
  const marker = writeBrowserPackage(ws.dir, true);

  const open = await ws.runInproc(["describe", "open", "--json"]);
  assert.equal(open.exitCode, 0, open.stderr.toString());
  const openPayload = JSON.parse(open.stdout.toString());
  assert.equal(openPayload.execution, "required");
  assert.equal(openPayload.executionSource, "package");
  assert.equal(openPayload.session, "open");

  const click = JSON.parse((await ws.runInproc(["describe", "test.browser/click", "--json"])).stdout.toString());
  assert.equal(click.execution, "required");
  assert.equal(click.executionSource, "action");
  assert.equal(click.session, "use");

  const parse = JSON.parse((await ws.runInproc(["describe", "parse-html", "--json"])).stdout.toString());
  assert.equal(parse.execution, "direct");
  assert.equal(parse.executionSource, "action");
  assert.ok(!("session" in parse));

  const human = await ws.runInproc(["describe", "open"]);
  assert.equal(human.exitCode, 0, human.stderr.toString());
  const text = human.stdout.toString();
  assert.match(text, /^Execution: required \(declared on package\)$/m);
  assert.match(text, /^Session: open \(creates a session\)$/m);
  assert.ok(text.indexOf("Entry: actions/open.ts") < text.indexOf("Execution: required"));
  assert.ok(text.indexOf("Execution: required") < text.indexOf("Session: open"));
  assert.match(
    (await ws.runInproc(["describe", "close"])).stdout.toString(),
    /^Session: close \(releases an existing session\)$/m
  );
  assert.ok(!(await ws.runInproc(["describe", "parse-html"])).stdout.toString().includes("Session:"));
  assert.match(
    (await ws.runInproc(["describe", "parse-html"])).stdout.toString(),
    /^Execution: direct \(declared on action\)$/m
  );

  // 前台 describe 只读清单：模块未被导入，共享服务注册目录未被创建
  assert.equal(existsSync(marker), false);
  assert.deepStrictEqual(listServerRecords(ws.home!), []);
});

it("ad list 在第三版清单包上保持原有输出且不启动共享服务", async (t) => {
  const ws = createCliWorkspace({ prefix: "ad-list-policy-", withHome: true, fixture: { id: "test.browser" } });
  t.after(() => ws.cleanup());
  const marker = writeBrowserPackage(ws.dir, true);

  const machine = await ws.runInproc(["list", "--json"]);
  assert.equal(machine.exitCode, 0, machine.stderr.toString());
  const payload = JSON.parse(machine.stdout.toString());
  assert.deepStrictEqual(
    payload.items.map((item: any) => item.id).sort(),
    ["click", "close", "open", "parse-html"]
  );
  assert.ok(payload.items.every((item: any) => Object.keys(item).sort().join(",") === "description,id"));

  const human = await ws.runInproc(["list"]);
  assert.equal(human.exitCode, 0, human.stderr.toString());
  assert.match(human.stdout.toString(), /Actions in current project/);

  assert.equal(existsSync(marker), false);
  assert.deepStrictEqual(listServerRecords(ws.home!), []);
});

it("旧版清单与缺省版本清单的 describe 回落 direct / default", async (t) => {
  const ws = createCliWorkspace({
    prefix: "ad-describe-legacy-",
    withHome: true,
    fixture: { id: "test.legacy", schemaVersion: 2, actions: { convert: { entry: "actions/convert.ts" } } },
  });
  t.after(() => ws.cleanup());

  const legacy = JSON.parse((await ws.runInproc(["describe", "convert", "--json"])).stdout.toString());
  assert.equal(legacy.execution, "direct");
  assert.equal(legacy.executionSource, "default");
  assert.match((await ws.runInproc(["describe", "convert"])).stdout.toString(), /^Execution: direct \(default\)$/m);

  writeFileSync(
    join(ws.dir, "actiondock.json"),
    JSON.stringify({ id: "test.legacy", name: "Legacy", version: "1.0.0", actions: { convert: { entry: "actions/convert.ts" } } })
  );
  const undeclared = JSON.parse((await ws.runInproc(["describe", "convert", "--json"])).stdout.toString());
  assert.equal(undeclared.execution, "direct");
  assert.equal(undeclared.executionSource, "default");
});

it("会话角色声明在不满足条件时 describe 在读取阶段报 MANIFEST_INVALID", async (t) => {
  const ws = createCliWorkspace({ prefix: "ad-describe-session-invalid-", withHome: true, fixture: { id: "test.session-invalid" } });
  t.after(() => ws.cleanup());
  writeFileSync(
    join(ws.dir, "actiondock.json"),
    JSON.stringify({
      schemaVersion: 3,
      id: "test.session-invalid",
      name: "Invalid",
      version: "1.0.0",
      actions: { click: { entry: "actions/click.ts", execution: "direct", session: "use" } },
    })
  );

  const result = await ws.runInproc(["describe", "click", "--json"]);
  assert.notEqual(result.exitCode, 0);
  const output = `${result.stdout.toString()}${result.stderr.toString()}`;
  assert.match(output, /MANIFEST_INVALID/);
  assert.match(output, /actions\.click\.session' requires execution 'required'/);
});

it("旧版清单携带 execution 字段时 describe 在读取阶段报 MANIFEST_INVALID", async (t) => {
  const ws = createCliWorkspace({ prefix: "ad-describe-invalid-", withHome: true, fixture: { id: "test.invalid" } });
  t.after(() => ws.cleanup());
  writeFileSync(
    join(ws.dir, "actiondock.json"),
    JSON.stringify({
      schemaVersion: 2,
      id: "test.invalid",
      name: "Invalid",
      version: "1.0.0",
      actions: { query: { entry: "actions/query.ts", execution: "required" } },
    })
  );

  const result = await ws.runInproc(["describe", "query", "--json"]);
  assert.notEqual(result.exitCode, 0);
  const output = `${result.stdout.toString()}${result.stderr.toString()}`;
  assert.match(output, /MANIFEST_INVALID/);
  assert.match(output, /actions\.query\.execution' requires schemaVersion 3/);
});

it("旧远端未携带策略字段时 describe 载荷缺省且不报错", async (t) => {
  const ws = createCliWorkspace({ prefix: "ad-describe-remote-", withHome: true });
  t.after(() => ws.cleanup());
  const server = createServer(((req, res) => {
    assert.equal(req.method, "GET");
    assert.equal(req.url, "/api/v2/actions/tool%2Fwrite");
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ id: "write", packageId: "tool", description: "写入数据", inputSchema: { type: "object" } }));
  }) as RequestListener);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  const machine = await ws.runInproc(["describe", "tool/write", "--server", `http://127.0.0.1:${address.port}`, "--json"]);
  assert.equal(machine.exitCode, 0, machine.stderr.toString());
  const payload = JSON.parse(machine.stdout.toString());
  assert.equal(payload.id, "write");
  assert.ok(!("execution" in payload));
  assert.ok(!("executionSource" in payload));

  const human = await ws.runInproc(["describe", "tool/write", "--server", `http://127.0.0.1:${address.port}`]);
  assert.equal(human.exitCode, 0, human.stderr.toString());
  assert.ok(!human.stdout.toString().includes("Execution:"));
  assert.deepStrictEqual(listServerRecords(ws.home!), []);
});
