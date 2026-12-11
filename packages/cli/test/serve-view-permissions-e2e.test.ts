import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import {
  CLI_PATH,
  cleanupTempDirs,
  createTempDir,
  getAvailablePort,
  initMcpHttp,
  sendMcpRpc,
  startServeProcess,
  stopChildProcess,
  writeServePackage,
  type ServeHandle,
} from "./helpers/serve-harness";

/**
 * ad serve 视图并集授权端到端验证：
 * 外部视图文件承载 packageAllowlist/actionAllowlist 声明，附加包真实装载，
 * HTTP 与 MCP 双通道按整包 + 全限定单动作并集收敛。
 */
describe("ad serve 视图并集授权端到端集成测试", () => {
  let tempDirs: string[];
  let tempHome: string;
  let tempDataDir: string;
  let viewsFilePath: string;
  let serve: ServeHandle | undefined;
  let rawProc: ChildProcess | undefined;

  const AGENT_TOKEN = "agent-access-token-2026";
  const MASTER_TOKEN = "master-access-token-2026";

  beforeEach(async () => {
    tempDirs = [];
    tempHome = createTempDir("ad-access-home-", tempDirs);
    tempDataDir = createTempDir("ad-access-data-", tempDirs);
    const readPkgDir = createTempDir("ad-pkg-read-", tempDirs);
    const writePkgDir = createTempDir("ad-pkg-write-", tempDirs);

    // 1. 构建 read-pkg（整包授权）
    await writeServePackage(readPkgDir, {
      id: "test.read-pkg",
      name: "Read Package",
      actions: {
        "read-a": { description: "读取 A", run: `async run() { return { op: "read-a" }; }` },
        "read-b": { description: "读取 B", run: `async run() { return { op: "read-b" }; }` },
      },
      playbooks: {
        "read-sop": { description: "读取规程", content: "# Read SOP" },
      },
      linkToHome: tempHome,
    });

    // 2. 构建 write-pkg（仅 read 单动作授权；write 动作未授权）
    await writeServePackage(writePkgDir, {
      id: "test.write-pkg",
      name: "Write Package",
      actions: {
        read: { description: "读取", run: `async run() { return { op: "w-read" }; }` },
        write: { description: "写入", run: `async run() { return { op: "w-write" }; }` },
      },
      playbooks: {
        "write-sop": { description: "写入规程", content: "# Write CLASSIFIED SOP" },
      },
      config: {
        writeKey: { type: "string", default: "write-secret" },
      },
      linkToHome: tempHome,
    });

    // 3. 外部视图文件：agent 视图声明 A 整包 + B/read 全限定单动作（并集授权）
    viewsFilePath = join(tempHome, "access-views.json");
    writeFileSync(
      viewsFilePath,
      JSON.stringify({
        views: {
          agent: {
            token: AGENT_TOKEN,
            packageAllowlist: ["test.read-pkg"],
            actionAllowlist: ["test.write-pkg/read"],
          },
        },
      })
    );
  });

  afterEach(async () => {
    await serve?.stop();
    serve = undefined;
    await stopChildProcess(rawProc);
    rawProc = undefined;
    cleanupTempDirs(tempDirs);
    tempDirs = [];
  });

  it("通过 --views-file 的并集授权启动：附加包装载、HTTP 并集边界与 MCP 工具/规程隔离", async () => {
    serve = await startServeProcess({
      args: ["--views-file", viewsFilePath, "--token", MASTER_TOKEN, "--data-dir", tempDataDir],
      cwd: tempHome,
      env: { ACTIONDOCK_HOME: tempHome },
      healthToken: MASTER_TOKEN,
      readyWhen: (stdout) => stdout.includes("* Views:"),
    });
    const serverUrl = serve.url;
    const agentHeaders = { Authorization: `Bearer ${AGENT_TOKEN}` };

    // 1. 附加包装载验证：授权引用的两包均已加载且按并集可见
    const actionsRes = await fetch(`${serverUrl}/views/agent/api/v2/actions`, { headers: agentHeaders });
    assert.strictEqual(actionsRes.status, 200);
    const actions: any[] = await actionsRes.json();
    const ids = actions.map((a) => a.id).sort();
    assert.deepStrictEqual(ids, ["test.read-pkg/read-a", "test.read-pkg/read-b", "test.write-pkg/read"]);

    // 2. info 投影：read-pkg 完整、write-pkg 最小身份元数据
    const infoRes = await fetch(`${serverUrl}/views/agent/api/v2/info`, { headers: agentHeaders });
    assert.strictEqual(infoRes.status, 200);
    const infoData: any = await infoRes.json();
    const pkgIds = infoData.packages.map((p: any) => p.id).sort();
    assert.deepStrictEqual(pkgIds, ["test.read-pkg", "test.write-pkg"]);
    const writePkg = infoData.packages.find((p: any) => p.id === "test.write-pkg");
    assert.deepStrictEqual(writePkg.actions, ["read"]);
    assert.strictEqual(writePkg.config, undefined);
    assert.strictEqual(writePkg.playbooks, undefined);

    // 3. 执行边界：A 全部动作与 B/read 放行；B/write 拒绝
    const runA = await fetch(`${serverUrl}/views/agent/api/v2/actions/read-a/run`, {
      method: "POST",
      headers: { ...agentHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ input: {} }),
    });
    assert.strictEqual(runA.status, 200);

    const runBRead = await fetch(`${serverUrl}/views/agent/api/v2/packages/test.write-pkg/actions/read/run`, {
      method: "POST",
      headers: { ...agentHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ input: {} }),
    });
    assert.strictEqual(runBRead.status, 200);

    const runBWrite = await fetch(`${serverUrl}/views/agent/api/v2/packages/test.write-pkg/actions/write/run`, {
      method: "POST",
      headers: { ...agentHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ input: {} }),
    });
    assert.strictEqual(runBWrite.status, 403);

    // 4. 规程边界：B 的规程不开放
    const pbRes = await fetch(`${serverUrl}/views/agent/api/v2/playbooks`, { headers: agentHeaders });
    assert.strictEqual(pbRes.status, 200);
    const pbs: any[] = await pbRes.json();
    assert.ok(pbs.some((p) => p.id.includes("read-sop")));
    assert.ok(!pbs.some((p) => p.id.includes("write-sop")));

    // 5. MCP 工具隔离：仅注册并集工具，未授权工具不可调用
    const agentMcpUrl = `${serverUrl}/views/agent/mcp`;
    const agentInit = await initMcpHttp(agentMcpUrl, AGENT_TOKEN, {
      id: "agent-init",
      protocolVersion: "2026-07-08",
      clientName: "view-perm-test",
    });
    assert.strictEqual(agentInit.status, 200);

    const agentTools = await sendMcpRpc(agentMcpUrl, AGENT_TOKEN, "tools/list", {}, agentInit.sessionId, "agent-tools");
    assert.strictEqual(agentTools.status, 200);
    const toolNames = (agentTools.data?.result?.tools || []).map((t: any) => t.name);
    assert.strictEqual(toolNames.length, 3, `expected 3 tools got ${JSON.stringify(toolNames)}`);
    assert.ok(!toolNames.some((n: string) => n.toLowerCase().includes("write")), "write tool must not be registered");

    // 授权工具可调用
    const callOk = await sendMcpRpc(
      agentMcpUrl,
      AGENT_TOKEN,
      "tools/call",
      { name: "read-a", arguments: {} },
      agentInit.sessionId,
      "call-ok"
    );
    assert.strictEqual(callOk.status, 200);
    assert.strictEqual(JSON.parse(callOk.data.result.content[0].text).ok, true);

    // 未授权工具调用被拒绝
    const forbiddenCall = await sendMcpRpc(
      agentMcpUrl,
      AGENT_TOKEN,
      "tools/call",
      { name: "write", arguments: {} },
      agentInit.sessionId,
      "call-bad"
    );
    const forbiddenBlocked =
      forbiddenCall.data?.error !== undefined || forbiddenCall.data?.result?.isError === true;
    assert.strictEqual(forbiddenBlocked, true, `forbidden tool call must be rejected: ${forbiddenCall.rawText}`);

    // 6. MCP 规程防泄露：B 规程不得出现在资源与提示列表
    const resourcesRes = await sendMcpRpc(agentMcpUrl, AGENT_TOKEN, "resources/list", {}, agentInit.sessionId, "res-list");
    const resourceUris = JSON.stringify(resourcesRes.data?.result?.resources || []);
    assert.ok(!resourceUris.includes("write-sop"), "B playbook must not leak via MCP resources");

    const promptsRes = await sendMcpRpc(agentMcpUrl, AGENT_TOKEN, "prompts/list", {}, agentInit.sessionId, "prompt-list");
    const promptNames = JSON.stringify(promptsRes.data?.result?.prompts || []);
    assert.ok(!promptNames.includes("write-sop"), "B playbook must not leak via MCP prompts");

    // 7. 根路径 token 智能匹配同样按并集收敛
    const rootRes = await fetch(`${serverUrl}/api/v2/actions`, { headers: agentHeaders });
    assert.strictEqual(rootRes.status, 200);
    const rootActions: any[] = await rootRes.json();
    assert.strictEqual(rootActions.length, 3);
    const defaultRes = await fetch(`${serverUrl}/api/v2/actions`, {
      headers: { Authorization: `Bearer ${MASTER_TOKEN}` },
    });
    assert.strictEqual(defaultRes.status, 200);
    assert.deepStrictEqual(await defaultRes.json(), [], "默认视图未声明授权，不得回退全开放");
  });

  it("不完整动作授权在启动时明确拒绝", async () => {
    writeFileSync(
      viewsFilePath,
      JSON.stringify({
        views: { invalid: { token: "invalid-token", actionAllowlist: ["read"] } },
      })
    );
    const port = await getAvailablePort();
    const proc = spawn(
      process.execPath,
      [CLI_PATH, "serve", "--port", String(port), "--views-file", viewsFilePath, "--data-dir", tempDataDir],
      {
        cwd: tempHome,
        env: { ...process.env, ACTIONDOCK_HOME: tempHome },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    rawProc = proc;
    let errors = "";
    proc.stderr!.on("data", (chunk) => {
      errors += chunk.toString();
    });
    const code = await new Promise<number | null>((resolveExit, reject) => {
      const timeout = setTimeout(() => reject(new Error("Invalid configuration did not terminate startup")), 20_000);
      proc.once("exit", (result) => {
        clearTimeout(timeout);
        resolveExit(result);
      });
      proc.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
    });
    assert.notStrictEqual(code, 0);
    assert.ok(errors.includes("actionAllowlist"), errors);
  });
});
