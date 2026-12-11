import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import {
  CLI_PATH,
  cleanupTempDirs,
  createTempDir,
  initMcpHttp,
  sendMcpRpc,
  startServeProcess,
  writeServePackage,
  type ServeHandle,
} from "./helpers/serve-harness";

describe("ad serve 命令行 -P, --package 选项与包白名单过滤验证", () => {
  let tempDirs: string[];
  let tempHome: string;
  let tempDataDir: string;
  let serve: ServeHandle | undefined;

  beforeEach(async () => {
    tempDirs = [];
    tempHome = createTempDir("actiondock-serve-filter-home-", tempDirs);
    tempDataDir = createTempDir("actiondock-serve-filter-data-", tempDirs);
    const pkgADir = createTempDir("actiondock-pkg-a-", tempDirs);
    const pkgBDir = createTempDir("actiondock-pkg-b-", tempDirs);
    const pkgCDir = createTempDir("actiondock-pkg-c-", tempDirs);

    await writeServePackage(pkgADir, {
      id: "test.pkg-a",
      name: "Package A",
      actions: {
        "echo-a": {
          description: "Action from Package A",
          inputSchema: { type: "object", properties: { message: { type: "string" } } },
          run: `async run(input: { message?: string }) { return { from: "pkg-a", echo: input.message || "hello-a" }; }`,
        },
      },
      linkToHome: tempHome,
    });

    await writeServePackage(pkgBDir, {
      id: "test.pkg-b",
      name: "Package B",
      actions: {
        "echo-b": {
          description: "Action from Package B",
          inputSchema: { type: "object", properties: { message: { type: "string" } } },
          run: `async run(input: { message?: string }) { return { from: "pkg-b", echo: input.message || "hello-b" }; }`,
        },
      },
      linkToHome: tempHome,
    });

    await writeServePackage(pkgCDir, {
      id: "test.pkg-c",
      name: "Package C",
      actions: {
        "echo-c": {
          description: "Action from Package C",
          run: `async run() { return { from: "pkg-c" }; }`,
        },
      },
      linkToHome: tempHome,
    });
  });

  afterEach(async () => {
    await serve?.stop();
    serve = undefined;
    cleanupTempDirs(tempDirs);
    tempDirs = [];
  });

  it("当通过 -P 指定的包不存在时抛出清晰的错误并以非零码退出", async () => {
    const res = spawnSync(
      process.execPath,
      [CLI_PATH, "serve", "-P", "non-existent-package-id"],
      {
        cwd: tempHome,
        env: { ...process.env, ACTIONDOCK_HOME: tempHome },
        encoding: "utf-8",
      }
    );

    assert.notStrictEqual(res.status, 0);
    const combinedOutput = `${res.stdout}\n${res.stderr}`;
    assert.ok(combinedOutput.includes("Package 'non-existent-package-id' not found in linked packages or path"));
  });

  it("通过 -P 指定单个包启动时，横幅正确展示且 HTTP 路由与 MCP 端点均受白名单限制", async () => {
    const SECRET = "test-token-single-pkg";
    serve = await startServeProcess({
      args: ["--token", SECRET, "-P", "test.pkg-a", "--data-dir", tempDataDir],
      cwd: tempHome,
      env: { ACTIONDOCK_HOME: tempHome },
      healthToken: SECRET,
      readyWhen: (stdout) => stdout.includes("* Packages:"),
    });
    const serverUrl = serve.url;

    // 1. 验证启动横幅（banner）中清晰输出了当前服务的 Packages 清单
    assert.ok(serve.stdout().includes("* Packages:        test.pkg-a"));

    // 2. 验证 HTTP 路由：GET /api/v2/actions 仅返回 test.pkg-a 的 actions
    const actionsRes = await fetch(`${serverUrl}/api/v2/actions`, {
      headers: { Authorization: `Bearer ${SECRET}` },
    });
    assert.strictEqual(actionsRes.status, 200);
    const actionIds = ((await actionsRes.json()) as any[]).map((a: any) => a.id);
    assert.strictEqual(actionIds.some((id: string) => id.includes("echo-a")), true);
    assert.strictEqual(actionIds.some((id: string) => id.includes("echo-b")), false);
    assert.strictEqual(actionIds.some((id: string) => id.includes("echo-c")), false);

    // 3. 验证 HTTP 路由：GET /api/v2/info 仅返回授权包
    const infoRes = await fetch(`${serverUrl}/api/v2/info`, {
      headers: { Authorization: `Bearer ${SECRET}` },
    });
    assert.strictEqual(infoRes.status, 200);
    const infoData = (await infoRes.json()) as any;
    const packageIdsInInfo = (infoData.packages || [infoData]).map((p: any) => p.id);
    assert.ok(packageIdsInInfo.includes("test.pkg-a"));
    assert.ok(!packageIdsInInfo.includes("test.pkg-b"));
    assert.ok(!packageIdsInInfo.includes("test.pkg-c"));

    // 4. 验证 HTTP 路由：已授权包详情返回 200，未授权包详情返回 403
    const showAllowedRes = await fetch(`${serverUrl}/api/v2/packages/test.pkg-a/actions/echo-a`, {
      headers: { Authorization: `Bearer ${SECRET}` },
    });
    assert.strictEqual(showAllowedRes.status, 200);

    const showForbiddenRes = await fetch(`${serverUrl}/api/v2/packages/test.pkg-b/actions/echo-b`, {
      headers: { Authorization: `Bearer ${SECRET}` },
    });
    assert.strictEqual(showForbiddenRes.status, 403);
    assert.strictEqual(((await showForbiddenRes.json()) as any).error.code, "PACKAGE_FORBIDDEN");

    // 5. 验证 HTTP 路由：未授权包执行返回 403，已授权包执行返回 200
    const runForbiddenRes = await fetch(`${serverUrl}/api/v2/packages/test.pkg-b/actions/echo-b/run`, {
      method: "POST",
      headers: { Authorization: `Bearer ${SECRET}`, "Content-Type": "application/json" },
      body: JSON.stringify({ input: {} }),
    });
    assert.strictEqual(runForbiddenRes.status, 403);
    assert.strictEqual(((await runForbiddenRes.json()) as any).error.code, "PACKAGE_FORBIDDEN");

    const runAllowedRes = await fetch(`${serverUrl}/api/v2/packages/test.pkg-a/actions/echo-a/run`, {
      method: "POST",
      headers: { Authorization: `Bearer ${SECRET}`, "Content-Type": "application/json" },
      body: JSON.stringify({ input: { message: "run-success" } }),
    });
    assert.strictEqual(runAllowedRes.status, 200);
    const runAllowedJson = (await runAllowedRes.json()) as any;
    assert.strictEqual(runAllowedJson.ok, true);
    assert.strictEqual(runAllowedJson.data.echo, "run-success");

    // 6. 验证 MCP 端点 (/mcp)：tools/list 限制在指定包范围内
    const init = await initMcpHttp(`${serverUrl}/mcp`, SECRET, { id: "init-1" });
    assert.strictEqual(init.status, 200);

    const listTools = await sendMcpRpc(`${serverUrl}/mcp`, SECRET, "tools/list", {}, init.sessionId, "tools-list-1");
    assert.strictEqual(listTools.status, 200);
    const toolNames = listTools.data.result.tools.map((t: any) => t.name);
    assert.strictEqual(toolNames.some((name: string) => name.includes("echo-a")), true);
    assert.strictEqual(toolNames.some((name: string) => name.includes("echo-b")), false);
    assert.strictEqual(toolNames.some((name: string) => name.includes("echo-c")), false);

    // 7. 验证 MCP 端点：调用已授权工具成功，调用未授权工具失败
    const callAllowed = await sendMcpRpc(
      `${serverUrl}/mcp`,
      SECRET,
      "tools/call",
      { name: toolNames.find((name: string) => name.includes("echo-a")), arguments: { message: "mcp-hello" } },
      init.sessionId,
      "call-allowed"
    );
    assert.strictEqual(callAllowed.status, 200);
    assert.strictEqual(callAllowed.data.error, undefined);
    assert.ok(!callAllowed.data.result.isError);
    const parsedPayload = JSON.parse(callAllowed.data.result.content[0].text);
    assert.strictEqual(parsedPayload.ok, true);
    assert.strictEqual(parsedPayload.data.echo, "mcp-hello");

    const callForbidden = await sendMcpRpc(
      `${serverUrl}/mcp`,
      SECRET,
      "tools/call",
      { name: "echo-b", arguments: {} },
      init.sessionId,
      "call-forbidden"
    );
    assert.strictEqual(callForbidden.status, 200);
    assert.notStrictEqual(callForbidden.data.error, undefined);
  });

  it("支持通过逗号分隔或多次 -P 指定多个包，横幅聚合且服务限制在集合范围内", async () => {
    const SECRET = "test-token-multi-pkg";
    serve = await startServeProcess({
      args: ["--token", SECRET, "-P", "test.pkg-a,test.pkg-b", "--data-dir", tempDataDir],
      cwd: tempHome,
      env: { ACTIONDOCK_HOME: tempHome },
      healthToken: SECRET,
      readyWhen: (stdout) => stdout.includes("* Packages:"),
    });
    const serverUrl = serve.url;

    // 1. 横幅包含两个包
    assert.ok(serve.stdout().includes("* Packages:        test.pkg-a, test.pkg-b"));

    // 2. Actions 接口包含 A 和 B，不包含 C
    const actionsRes = await fetch(`${serverUrl}/api/v2/actions`, {
      headers: { Authorization: `Bearer ${SECRET}` },
    });
    assert.strictEqual(actionsRes.status, 200);
    const actionIds = ((await actionsRes.json()) as any[]).map((a: any) => a.id);
    assert.strictEqual(actionIds.some((id: string) => id.includes("echo-a")), true);
    assert.strictEqual(actionIds.some((id: string) => id.includes("echo-b")), true);
    assert.strictEqual(actionIds.some((id: string) => id.includes("echo-c")), false);

    // 3. A 和 B 均可访问，C 返回 403
    const showARes = await fetch(`${serverUrl}/api/v2/packages/test.pkg-a/actions/echo-a`, {
      headers: { Authorization: `Bearer ${SECRET}` },
    });
    assert.strictEqual(showARes.status, 200);

    const showBRes = await fetch(`${serverUrl}/api/v2/packages/test.pkg-b/actions/echo-b`, {
      headers: { Authorization: `Bearer ${SECRET}` },
    });
    assert.strictEqual(showBRes.status, 200);

    const showCRes = await fetch(`${serverUrl}/api/v2/packages/test.pkg-c/actions/echo-c`, {
      headers: { Authorization: `Bearer ${SECRET}` },
    });
    assert.strictEqual(showCRes.status, 403);
    assert.strictEqual(((await showCRes.json()) as any).error.code, "PACKAGE_FORBIDDEN");
  });

  it("多次指定 -P 选项（-P pkgA -P pkgB）正确聚合参数", async () => {
    const SECRET = "test-token-repeat-flags";
    serve = await startServeProcess({
      args: ["--token", SECRET, "-P", "test.pkg-a", "-P", "test.pkg-b", "--data-dir", tempDataDir],
      cwd: tempHome,
      env: { ACTIONDOCK_HOME: tempHome },
      healthToken: SECRET,
      readyWhen: (stdout) => stdout.includes("* Packages:"),
    });
    const serverUrl = serve.url;

    assert.ok(serve.stdout().includes("* Packages:        test.pkg-a, test.pkg-b"));

    const actionsRes = await fetch(`${serverUrl}/api/v2/actions`, {
      headers: { Authorization: `Bearer ${SECRET}` },
    });
    assert.strictEqual(actionsRes.status, 200);
    const actionIds = ((await actionsRes.json()) as any[]).map((a: any) => a.id);
    assert.strictEqual(actionIds.some((id: string) => id.includes("echo-a")), true);
    assert.strictEqual(actionIds.some((id: string) => id.includes("echo-b")), true);
    assert.strictEqual(actionIds.some((id: string) => id.includes("echo-c")), false);
  });
});
