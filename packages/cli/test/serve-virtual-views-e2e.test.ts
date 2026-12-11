import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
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

describe("ad serve 命令行虚拟投影视图（Virtual Views）端到端集成测试", () => {
  let tempDirs: string[];
  let tempHome: string;
  let tempDataDir: string;
  let viewsFilePath: string;
  let serve: ServeHandle | undefined;
  let rawProc: ChildProcess | undefined;

  const ADMIN_TOKEN = "admin-secret-token-2026";
  const RESTRICTED_TOKEN = "restricted-secret-token-2026";
  const NO_MCP_TOKEN = "no-mcp-secret-token-2026";

  beforeEach(async () => {
    tempDirs = [];
    tempHome = createTempDir("ad-views-home-", tempDirs);
    tempDataDir = createTempDir("ad-views-data-", tempDirs);
    const adminPkgDir = createTempDir("ad-pkg-admin-", tempDirs);
    const calcPkgDir = createTempDir("ad-pkg-calc-", tempDirs);

    // 1. 构建 admin-pkg
    await writeServePackage(adminPkgDir, {
      id: "test.admin-pkg",
      name: "Admin Package",
      actions: {
        manage: {
          description: "管理员专属操作",
          run: `async run() { return { ok: true, privileged: true }; }`,
        },
      },
      config: {
        systemKey: { type: "string", default: "admin-root-key" },
      },
      linkToHome: tempHome,
    });

    // 2. 构建 calc-pkg
    await writeServePackage(calcPkgDir, {
      id: "test.calc-pkg",
      name: "Calculator Package",
      actions: {
        "calc-add": {
          description: "加法计算",
          inputSchema: {
            type: "object",
            properties: { a: { type: "number" }, b: { type: "number" } },
            required: ["a", "b"],
          },
          run: `async run(input: { a: number; b: number }) { return { sum: (input.a || 0) + (input.b || 0) }; }`,
        },
        "calc-secret": {
          description: "保密计算",
          run: `async run() { return { secretCode: "classified-formula" }; }`,
        },
      },
      linkToHome: tempHome,
    });

    // 3. 生成多视图配置文件 views.json
    viewsFilePath = join(tempHome, "views.json");
    writeFileSync(
      viewsFilePath,
      JSON.stringify(
        {
          views: {
            admin: {
              token: ADMIN_TOKEN,
              packageAllowlist: ["*"],
              enableManagement: true,
            },
            restricted: {
              token: RESTRICTED_TOKEN,
              actionAllowlist: ["test.calc-pkg/calc-add"],
              enableManagement: false,
            },
            "no-mcp": {
              token: NO_MCP_TOKEN,
              enableMcp: false,
            },
          },
        },
        null,
        2
      )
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

  it("通过 --views-file 启动并加载多视图配置，验证 MCP 隔离性、鉴权边界与执行流", async () => {
    serve = await startServeProcess({
      args: ["--views-file", viewsFilePath, "--data-dir", tempDataDir],
      cwd: tempHome,
      env: { ACTIONDOCK_HOME: tempHome },
      healthToken: ADMIN_TOKEN,
      readyWhen: (stdout) => stdout.includes("* Views:"),
    });
    const serverUrl = serve.url;
    const bannerOutput = serve.stdout();

    // 1. 验证横幅展示配置的多视图标识与端点信息
    assert.ok(bannerOutput.includes("* Views:"));
    assert.ok(bannerOutput.includes("- admin:"));
    assert.ok(bannerOutput.includes("/views/admin"));
    assert.ok(bannerOutput.includes("- restricted:"));
    assert.ok(bannerOutput.includes("/views/restricted"));
    assert.ok(bannerOutput.includes("- no-mcp:"));

    // 2. 验证多视图下的 MCP 隔离性（admin 视图 vs restricted 视图）
    // 2.1 admin 视图下的 MCP initialize 与 tools/list
    const adminMcpUrl = `${serverUrl}/views/admin/mcp`;
    const restrictedMcpUrl = `${serverUrl}/views/restricted/mcp`;

    const adminInit = await initMcpHttp(adminMcpUrl, ADMIN_TOKEN, {
      id: "admin-init",
      clientName: "test-admin-client",
    });
    assert.strictEqual(adminInit.status, 200);

    const adminTools = await sendMcpRpc(adminMcpUrl, ADMIN_TOKEN, "tools/list", {}, adminInit.sessionId, "admin-tools");
    assert.strictEqual(adminTools.status, 200);
    const adminToolNames = adminTools.data?.result?.tools?.map((t: any) => t.name) || [];
    assert.ok(adminToolNames.includes("calc-add"));
    assert.ok(adminToolNames.includes("calc-secret"));
    assert.ok(adminToolNames.includes("manage"));

    // 2.2 restricted 视图下的 MCP initialize 与 tools/list
    const restrictedInit = await initMcpHttp(restrictedMcpUrl, RESTRICTED_TOKEN, {
      id: "restricted-init",
      clientName: "test-restricted-client",
    });
    assert.strictEqual(restrictedInit.status, 200);

    const restrictedTools = await sendMcpRpc(
      restrictedMcpUrl,
      RESTRICTED_TOKEN,
      "tools/list",
      {},
      restrictedInit.sessionId,
      "restricted-tools"
    );
    assert.strictEqual(restrictedTools.status, 200);
    const restrictedToolNames = restrictedTools.data?.result?.tools?.map((t: any) => t.name) || [];
    // 白名单内工具必须存在
    assert.ok(restrictedToolNames.includes("calc-add"));
    // 未授权工具绝不包含在受限视图中
    assert.ok(!restrictedToolNames.includes("calc-secret"));
    assert.ok(!restrictedToolNames.includes("manage"));

    const mcpCalls = await Promise.all([
      sendMcpRpc(
        adminMcpUrl,
        ADMIN_TOKEN,
        "tools/call",
        { name: "calc-add", arguments: { a: 1, b: 2 } },
        adminInit.sessionId,
        "admin-origin"
      ),
      sendMcpRpc(
        `${serverUrl}/mcp`,
        RESTRICTED_TOKEN,
        "tools/call",
        { name: "calc-add", arguments: { a: 3, b: 4 } },
        restrictedInit.sessionId,
        "restricted-origin"
      ),
    ]);
    for (const [index, call] of mcpCalls.entries()) {
      assert.strictEqual(call.status, 200, call.rawText);
      assert.strictEqual(call.data?.error, undefined, call.rawText);
      const execution = JSON.parse(call.data.result.content[0].text);
      assert.strictEqual(execution.ok, true);
      const detail = await fetch(`${serverUrl}/api/v2/runs/${execution.runId}`, {
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      assert.strictEqual(detail.status, 200);
      assert.deepStrictEqual((await detail.json()).origin, {
        channel: "mcp",
        viewName: ["admin", "restricted"][index],
        authenticated: true,
      });
    }

    // 2.3 禁用 MCP 的视图访问返回 404
    const noMcpRes = await initMcpHttp(`${serverUrl}/views/no-mcp/mcp`, NO_MCP_TOKEN, {
      id: "no-mcp-test",
      clientName: "test",
    });
    assert.strictEqual(noMcpRes.status, 404);

    // 3. 验证视图间鉴权边界：Token 不匹配或跨视图访问拦截 401
    // 3.1 携带 admin token 请求 restricted 视图 MCP 端点，拦截 401
    const crossTokenMcpRes = await sendMcpRpc(restrictedMcpUrl, ADMIN_TOKEN, "tools/list", {}, undefined, "cross-token");
    assert.strictEqual(crossTokenMcpRes.status, 401);

    // 3.2 携带 restricted token 请求 admin 视图 MCP 端点，拦截 401
    const reverseCrossTokenMcpRes = await sendMcpRpc(
      adminMcpUrl,
      RESTRICTED_TOKEN,
      "tools/list",
      {},
      undefined,
      "reverse-cross-token"
    );
    assert.strictEqual(reverseCrossTokenMcpRes.status, 401);

    // 3.3 携带错误 Token 请求 restricted 视图 MCP 端点，拦截 401
    const wrongTokenMcpRes = await sendMcpRpc(
      restrictedMcpUrl,
      "invalid-token",
      "tools/list",
      {},
      undefined,
      "wrong-token"
    );
    assert.strictEqual(wrongTokenMcpRes.status, 401);

    // 3.4 携带 admin token 请求 restricted 视图 HTTP API 端点，拦截 401
    const crossTokenHttpRes = await fetch(`${serverUrl}/views/restricted/api/v2/actions`, {
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    assert.strictEqual(crossTokenHttpRes.status, 401);

    // 3.5 携带 restricted token 请求 admin 视图 HTTP API 端点，拦截 401
    const reverseCrossTokenHttpRes = await fetch(`${serverUrl}/views/admin/api/v2/actions`, {
      headers: { Authorization: `Bearer ${RESTRICTED_TOKEN}` },
    });
    assert.strictEqual(reverseCrossTokenHttpRes.status, 401);

    // 4. 验证 HTTP API 路由维度的多视图隔离与权限策略
    // 4.1 admin 视图可见全部动作
    const adminActionsRes = await fetch(`${serverUrl}/views/admin/api/v2/actions`, {
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    assert.strictEqual(adminActionsRes.status, 200);
    const adminActionIds = ((await adminActionsRes.json()) as any[]).map((a: any) => a.id);
    assert.strictEqual(adminActionIds.some((id: string) => id.includes("calc-add")), true);
    assert.strictEqual(adminActionIds.some((id: string) => id.includes("calc-secret")), true);
    assert.strictEqual(adminActionIds.some((id: string) => id.includes("manage")), true);

    // 4.2 restricted 视图仅可见白名单内的 calc-add
    const restrictedActionsRes = await fetch(`${serverUrl}/views/restricted/api/v2/actions`, {
      headers: { Authorization: `Bearer ${RESTRICTED_TOKEN}` },
    });
    assert.strictEqual(restrictedActionsRes.status, 200);
    const restrictedActionIds = ((await restrictedActionsRes.json()) as any[]).map((a: any) => a.id);
    assert.strictEqual(restrictedActionIds.some((id: string) => id.includes("calc-add")), true);
    assert.strictEqual(restrictedActionIds.some((id: string) => id.includes("calc-secret")), false);
    assert.strictEqual(restrictedActionIds.some((id: string) => id.includes("manage")), false);

    // 4.3 访问白名单外的动作详情返回 403
    const forbiddenActionDetail = await fetch(
      `${serverUrl}/views/restricted/api/v2/packages/test.calc-pkg/actions/calc-secret`,
      { headers: { Authorization: `Bearer ${RESTRICTED_TOKEN}` } }
    );
    assert.strictEqual(forbiddenActionDetail.status, 403);
    assert.strictEqual((await forbiddenActionDetail.json()).error.code, "ACTION_FORBIDDEN");

    // 4.4 访问白名单外的包下动作返回 403
    const forbiddenPkgDetail = await fetch(
      `${serverUrl}/views/restricted/api/v2/packages/test.admin-pkg/actions/manage`,
      { headers: { Authorization: `Bearer ${RESTRICTED_TOKEN}` } }
    );
    assert.strictEqual(forbiddenPkgDetail.status, 403);

    // 4.5 管理端点控制：admin 开启返回 200，restricted 关闭返回 403
    const adminConfigRes = await fetch(`${serverUrl}/views/admin/api/v2/config?package=test.admin-pkg`, {
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    assert.strictEqual(adminConfigRes.status, 200);

    const restrictedConfigRes = await fetch(`${serverUrl}/views/restricted/api/v2/config?package=test.admin-pkg`, {
      headers: { Authorization: `Bearer ${RESTRICTED_TOKEN}` },
    });
    assert.strictEqual(restrictedConfigRes.status, 403);

    // 5. 验证动作执行与拦截流
    // 5.1 在受限视图下成功执行允许动作
    const allowedRunRes = await fetch(
      `${serverUrl}/views/restricted/api/v2/packages/test.calc-pkg/actions/calc-add/run`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${RESTRICTED_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ input: { a: 15, b: 25 } }),
      }
    );
    assert.strictEqual(allowedRunRes.status, 200);
    const allowedRunData = await allowedRunRes.json();
    assert.strictEqual(allowedRunData.ok, true);
    assert.strictEqual(allowedRunData.data.sum, 40);

    const expectedHttpOrigin = { channel: "http", viewName: "restricted", authenticated: true };
    const runDetail = await fetch(`${serverUrl}/api/v2/runs/${allowedRunData.runId}`, {
      headers: { Authorization: `Bearer ${RESTRICTED_TOKEN}` },
    });
    assert.strictEqual(runDetail.status, 200);
    assert.deepStrictEqual((await runDetail.json()).origin, expectedHttpOrigin);
    const showArgs = [CLI_PATH, "runs", "show", allowedRunData.runId, "--server", serverUrl, "--token", RESTRICTED_TOKEN];
    const showOptions = {
      cwd: tempHome,
      env: { ...process.env, ACTIONDOCK_HOME: tempHome },
      encoding: "utf-8" as const,
      timeout: 10_000,
    };
    const jsonShow = spawnSync(process.execPath, [...showArgs, "--json"], showOptions);
    assert.strictEqual(jsonShow.status, 0, jsonShow.stderr);
    assert.deepStrictEqual(JSON.parse(jsonShow.stdout).origin, expectedHttpOrigin);
    const humanShow = spawnSync(process.execPath, showArgs, showOptions);
    assert.strictEqual(humanShow.status, 0, humanShow.stderr);
    assert.match(humanShow.stdout, /Origin: +channel=http view=restricted authenticated=true/);

    // 5.2 在受限视图下尝试执行未授权动作拦截 403
    const forbiddenRunRes = await fetch(
      `${serverUrl}/views/restricted/api/v2/packages/test.calc-pkg/actions/calc-secret/run`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${RESTRICTED_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ input: {} }),
      }
    );
    assert.strictEqual(forbiddenRunRes.status, 403);

    // 6. 验证根路径智能 Token 分发机制
    // 6.1 访问根路径 /api/v2/actions 携带 restricted token 自动匹配受限策略
    const rootRestrictedRes = await fetch(`${serverUrl}/api/v2/actions`, {
      headers: { Authorization: `Bearer ${RESTRICTED_TOKEN}` },
    });
    assert.strictEqual(rootRestrictedRes.status, 200);
    const rootRestrictedActions = (await rootRestrictedRes.json()) as any[];
    assert.strictEqual(rootRestrictedActions.length, 1);
    assert.ok(rootRestrictedActions[0].id.includes("calc-add"));

    // 6.2 访问根路径 /mcp 携带 restricted token 自动隔离 MCP 工具列表
    const rootMcpInit = await initMcpHttp(`${serverUrl}/mcp`, RESTRICTED_TOKEN, {
      id: "root-mcp-init",
      clientName: "root-client",
    });
    assert.strictEqual(rootMcpInit.status, 200);

    const rootMcpTools = await sendMcpRpc(
      `${serverUrl}/mcp`,
      RESTRICTED_TOKEN,
      "tools/list",
      {},
      rootMcpInit.sessionId,
      "root-mcp-tools"
    );
    assert.strictEqual(rootMcpTools.status, 200);
    const rootToolNames = rootMcpTools.data?.result?.tools?.map((t: any) => t.name) || [];
    assert.ok(rootToolNames.includes("calc-add"));
    assert.ok(!rootToolNames.includes("calc-secret"));
    assert.ok(!rootToolNames.includes("manage"));
  });

  it("当通过 --views-file 指定的文件不存在时抛出错误并以非零状态码退出", async () => {
    const invalidPath = join(tempHome, "non-existent-views.json");
    const port = await getAvailablePort();

    const proc = spawn(
      process.execPath,
      [CLI_PATH, "serve", "--port", String(port), "--host", "127.0.0.1", "--views-file", invalidPath, "--data-dir", tempDataDir],
      {
        cwd: tempHome,
        env: { ...process.env, ACTIONDOCK_HOME: tempHome },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    rawProc = proc;

    let stderrOutput = "";
    proc.stderr?.on("data", (chunk) => {
      stderrOutput += chunk.toString();
    });

    const exitCode = await new Promise<number | null>((resolveCode, reject) => {
      const timeout = setTimeout(() => reject(new Error("Missing views file did not terminate startup")), 20_000);
      proc.once("exit", (code) => {
        clearTimeout(timeout);
        resolveCode(code);
      });
      proc.once("error", (err) => {
        clearTimeout(timeout);
        reject(err);
      });
    });

    assert.notStrictEqual(exitCode, 0);
    assert.ok(stderrOutput.includes("Views file not found"));
  });
});
