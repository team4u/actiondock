import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { checkGeneratedTypes, loadManifest } from "@actiondock/core/project";
import { initMcpHttp, sendMcpRpc, startServeProcess, type ServeHandle } from "./helpers/serve-harness";
import { createCliWorkspace, type CliWorkspace } from "./helpers/temp-workspace";

const schema = { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false };
const lookup = {
  id: "lookup", description: "查询订单", inputSchema: schema, outputSchema: schema, sideEffects: false,
  http: { method: "GET", url: "https://orders.example.com/orders/{id}", output: "json" },
};
const list = {
  id: "list-prs", description: "列出拉取请求", sideEffects: false,
  inputSchema: { ...schema, properties: { repo: { type: "string" } }, required: ["repo"] },
  outputSchema: { type: "array", items: { type: "object", properties: { title: { type: "string" } }, required: ["title"] } },
  process: { executable: "gh", args: ["pr", "list", { input: "repo", flag: "--repo" }, "--json", "title"],
    env: { GH_TOKEN: { config: "GH_TOKEN" } }, output: "json" },
};

describe("导入原生 Action", () => {
  let ws: CliWorkspace;
  let serve: ServeHandle | undefined;
  beforeEach(() => {
    ws = createCliWorkspace({ prefix: "ad-import-", withHome: true, linkNodeModules: true, init: { id: "demo.tools" } });
  });
  afterEach(async () => {
    await serve?.stop();
    serve = undefined;
    await ws.cleanup();
  });
  const batch = (actions: unknown[], ...args: string[]) => ws.runInproc(
    ["action", "import", "-", "--json", ...args], { stdin: JSON.stringify({ actions }) },
  );

  it("预览无写入，混合导入保留旧清单并生成可构建、打包和导出的源码", async () => {
    const before = readdirSync(ws.dir);
    const preview = await batch([lookup, list], "--dry-run");
    assert.equal(preview.exitCode, 0, preview.stderr.toString());
    const report = JSON.parse(preview.stdout.toString());
    assert.deepEqual(report.secrets, ["GH_TOKEN"]);
    assert.equal(report.dryRun, true);
    assert.deepEqual(readdirSync(ws.dir), before);
    assert.deepEqual(readdirSync(join(ws.dir, "actions")), ["greet.ts"]);
    const result = await batch([lookup, list]);
    assert.equal(result.exitCode, 0, result.stderr.toString());
    assert.deepEqual(JSON.parse(result.stdout.toString()).actions, report.actions);
    const manifest = loadManifest(ws.dir)!;
    assert.equal(manifest.config?.GH_TOKEN.secret, true);
    assert.ok(manifest.actions?.["sample.greet"]);
    assert.equal(checkGeneratedTypes(ws.dir).outdated, false);
    for (const args of [["validate"], ["build"], ["pack"], ["export", "skill"]]) {
      const res = await ws.runInproc(args);
      assert.equal(res.exitCode, 0, res.stderr.toString());
    }
    for (const file of ["tools-build/entry.mjs", "demo.tools-0.1.0.tgz", "tools-skill/actions/lookup.ts", "tools-skill/actions/list-prs.ts"]) {
      assert.ok(existsSync(join(ws.dir, "dist", file)), file);
    }
  });

  it("批量拒绝冲突、危险键、不支持的约束、未知选项及敏感配置冲突", async () => {
    const original = readFileSync(join(ws.dir, "actiondock.json"));
    const conflict = { ...list, process: { ...list.process, env: { GH_TOKEN: { config: "SAMPLE_GREETING" } } } };
    for (const bad of [
      lookup, { ...list, id: "sample.greet" }, { ...list, id: "sample-greet" }, { ...list, id: "greet" },
      { ...list, id: "../escape" }, { ...list, sideEffects: undefined }, { ...list, extra: true }, conflict,
      { ...list, outputSchema: { type: "string", maxLength: -1 } },
      { ...list, outputSchema: { type: "string", maxLenght: 3 } },
      { ...list, outputSchema: { type: "string", $async: true } },
      { ...list, inputSchema: { ...schema, additionalProperties: true } },
      { ...list, inputSchema: { ...schema, properties: { constructor: { type: "string" } } } },
    ]) {
      const res = await batch([lookup, bad]);
      assert.equal(res.exitCode, 2, res.stdout.toString() + res.stderr.toString());
    }
    for (const stdin of ['{"actions":[],"actions":[]}', '{"actions":[],"a":"private-data"']) {
      const invalid = await ws.runInproc(["action", "import", "-"], { stdin });
      assert.equal(invalid.exitCode, 2);
      assert.doesNotMatch(invalid.stderr.toString(), /private-data/);
    }
    assert.deepEqual(readFileSync(join(ws.dir, "actiondock.json")), original);
    assert.deepEqual(readdirSync(join(ws.dir, "actions")), ["greet.ts"]);
  });

  it("拒绝通过软链接把源码或类型写出工程", async () => {
    symlinkSync(ws.home!, join(ws.dir, ".actiondock"), "junction");
    const before = readdirSync(ws.home!);
    assert.notEqual((await batch([lookup])).exitCode, 0);
    assert.deepEqual(readdirSync(ws.home!), before);
    assert.ok(!existsSync(join(ws.dir, "actions", "lookup.ts")));
  });

  it("静态接收 cURL 模板和按操作筛选的 OpenAPI 文件", async () => {
    const { http, ...metadata } = lookup;
    const curl = `curl '${http.url}' -H 'Authorization: Bearer {ORDER_TOKEN}'`;
    const res = await batch([{ ...metadata, curl, output: "json" }]);
    assert.equal(res.exitCode, 0, res.stderr.toString());
    assert.equal(loadManifest(ws.dir)!.config?.ORDER_TOKEN.secret, true);
    const get = (operationId: string) => ({ get: {
      operationId, summary: "查询订单", parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
      responses: { "200": { description: "查询成功", content: { "application/json": { schema } } } },
    } });
    writeFileSync(join(ws.dir, "api.json"), JSON.stringify({
      openapi: "3.0.3", info: { title: "Orders", version: "1" }, servers: [{ url: "https://orders.example.com" }],
      paths: { "/orders/{id}": get("order"), "/other/{id}": get("other") },
    }));
    const api = await ws.runInproc(["action", "import", "api.json", "--operation", "order", "--json"]);
    assert.equal(api.exitCode, 0, api.stderr.toString());
    const manifest = loadManifest(ws.dir)!;
    assert.ok(manifest.actions?.order);
    assert.ok(!manifest.actions?.other);
    assert.equal(checkGeneratedTypes(ws.dir).outdated, false);
  });

  it("本地、远端 Profile 和 MCP 调用同一原生 Action，远端只能访问授权目标", async () => {
    const hits: string[] = [];
    await using upstream = createServer((req, res) => {
      hits.push(req.url!);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ id: "42" }));
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const address = upstream.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}/orders/{id}`;
    const result = await batch([{ ...lookup, http: { ...lookup.http, url } }, list]);
    assert.equal(result.exitCode, 0, result.stderr.toString());
    assert.deepEqual(hits, []);
    const local = await ws.runInproc(["run", "lookup", "--json", "--", "id=42"]);
    assert.equal(local.exitCode, 0, local.stderr.toString());
    assert.deepEqual(JSON.parse(local.stdout.toString()).data, { id: "42" });
    const token = "test-ad-import";
    serve = await startServeProcess({ cwd: ws.dir, env: { ACTIONDOCK_HOME: ws.home }, healthToken: token,
      args: ["-d", ws.dir, "-A", "demo.tools/lookup", "--token", token, "--reload", "dev"] });
    const add = await ws.runInproc(["profile", "add", "office", "--server", serve.url, "--token-env", "TEST_AD_IMPORT"]);
    assert.equal(add.exitCode, 0, add.stderr.toString());
    const remote = await ws.runInproc(["run", "demo.tools/lookup", "-p", "office", "--json", "-c", "API_BASE=https://unexpected.invalid", "--", "id=42"],
      { env: { TEST_AD_IMPORT: token } });
    assert.equal(remote.exitCode, 0, remote.stderr.toString());
    assert.deepEqual(JSON.parse(remote.stdout.toString()).data, { id: "42" });
    const mcp = `${serve.url}/mcp`;
    const init = await initMcpHttp(mcp, token);
    const tools = await sendMcpRpc(mcp, token, "tools/list", {}, init.sessionId);
    assert.deepEqual(tools.data.result.tools.map((t: { name: string }) => t.name), ["lookup"]);
    const call = await sendMcpRpc(mcp, token, "tools/call", { name: "lookup", arguments: { id: "42" } }, init.sessionId);
    assert.ok(call.data.result && !call.data.result.isError, call.rawText);
    assert.deepEqual(hits, Array(3).fill("/orders/42"));
  });
});
