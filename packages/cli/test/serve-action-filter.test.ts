import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  cleanupTempDirs,
  createTempDir,
  initMcpHttp,
  sendMcpRpc,
  startServeProcess,
  writeServePackage,
  type ServeHandle,
} from "./helpers/serve-harness";

describe("ad serve 命令行 -A, --action 选项与动作白名单验证", () => {
  let tempDirs: string[];
  let tempHome: string;
  let tempDataDir: string;
  let serve: ServeHandle | undefined;

  beforeEach(async () => {
    tempDirs = [];
    tempHome = createTempDir("actiondock-serve-act-home-", tempDirs);
    tempDataDir = createTempDir("actiondock-serve-act-data-", tempDirs);
    const pkgADir = createTempDir("actiondock-act-pkg-a-", tempDirs);
    const pkgBDir = createTempDir("actiondock-act-pkg-b-", tempDirs);
    const pkgCDir = createTempDir("actiondock-act-pkg-c-", tempDirs);

    await writeServePackage(pkgADir, {
      id: "test.pkg-a",
      name: "Package A",
      actions: {
        "echo-a": {
          description: "Action from Package A",
          inputSchema: { type: "object", properties: { message: { type: "string" } } },
          run: `async run(input: { message?: string }) { return { from: "pkg-a", echo: input.message || "hello-a" }; }`,
        },
        "secret-a": {
          description: "Secret Action in Package A",
          run: `async run() { return { secret: "hidden" }; }`,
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

  it("通过 -A 指定单个全限定动作启动时，横幅输出、HTTP 与 MCP 均受到动作白名单限制", async () => {
    const SECRET = "test-token-single-act";
    serve = await startServeProcess({
      args: ["--token", SECRET, "-A", "test.pkg-a/echo-a", "--data-dir", tempDataDir],
      cwd: tempHome,
      env: { ACTIONDOCK_HOME: tempHome },
      healthToken: SECRET,
      readyWhen: (stdout) => stdout.includes("* Actions:"),
    });
    const serverUrl = serve.url;

    // 1. 验证横幅展示 Actions 白名单信息
    assert.ok(serve.stdout().includes("* Actions:         test.pkg-a/echo-a"));

    // 2. 验证 GET /api/v2/actions 仅返回 echo-a
    const actionsRes = await fetch(`${serverUrl}/api/v2/actions`, {
      headers: { Authorization: `Bearer ${SECRET}` },
    });
    assert.strictEqual(actionsRes.status, 200);
    const actionIds = ((await actionsRes.json()) as any[]).map((a: any) => a.id);
    assert.strictEqual(actionIds.some((id: string) => id.includes("echo-a")), true);
    assert.strictEqual(actionIds.some((id: string) => id.includes("secret-a")), false);
    assert.strictEqual(actionIds.some((id: string) => id.includes("echo-b")), false);

    // 3. 验证 GET /packages/:packageId/actions/:actionId 拦截与放行
    const showAllowedRes = await fetch(`${serverUrl}/api/v2/packages/test.pkg-a/actions/echo-a`, {
      headers: { Authorization: `Bearer ${SECRET}` },
    });
    assert.strictEqual(showAllowedRes.status, 200);

    const showForbiddenSamePkgRes = await fetch(`${serverUrl}/api/v2/packages/test.pkg-a/actions/secret-a`, {
      headers: { Authorization: `Bearer ${SECRET}` },
    });
    assert.strictEqual(showForbiddenSamePkgRes.status, 403);
    assert.strictEqual((await showForbiddenSamePkgRes.json()).error.code, "ACTION_FORBIDDEN");

    const showForbiddenOtherPkgRes = await fetch(`${serverUrl}/api/v2/packages/test.pkg-b/actions/echo-b`, {
      headers: { Authorization: `Bearer ${SECRET}` },
    });
    assert.strictEqual(showForbiddenOtherPkgRes.status, 403);
    assert.strictEqual((await showForbiddenOtherPkgRes.json()).error.code, "PACKAGE_FORBIDDEN");

    // 4. 验证 POST run 路由阻断与放行
    const runAllowedRes = await fetch(`${serverUrl}/api/v2/packages/test.pkg-a/actions/echo-a/run`, {
      method: "POST",
      headers: { Authorization: `Bearer ${SECRET}`, "Content-Type": "application/json" },
      body: JSON.stringify({ input: { message: "hello-cli" } }),
    });
    assert.strictEqual(runAllowedRes.status, 200);
    const runAllowedData = await runAllowedRes.json();
    assert.strictEqual(runAllowedData.ok, true);
    assert.strictEqual(runAllowedData.data.echo, "hello-cli");

    const runForbiddenRes = await fetch(`${serverUrl}/api/v2/packages/test.pkg-a/actions/secret-a/run`, {
      method: "POST",
      headers: { Authorization: `Bearer ${SECRET}`, "Content-Type": "application/json" },
      body: JSON.stringify({ input: {} }),
    });
    assert.strictEqual(runForbiddenRes.status, 403);
    assert.strictEqual((await runForbiddenRes.json()).error.code, "ACTION_FORBIDDEN");

    // 5. 验证 MCP 端点工具过滤
    const mcpInit = await initMcpHttp(`${serverUrl}/mcp`, SECRET, { id: "init-1" });
    assert.strictEqual(mcpInit.status, 200);

    const mcpTools = await sendMcpRpc(`${serverUrl}/mcp`, SECRET, "tools/list", {}, mcpInit.sessionId, "tools-1");
    assert.strictEqual(mcpTools.status, 200);
    const toolNames = mcpTools.data?.result?.tools?.map((t: any) => t.name) || [];
    assert.ok(toolNames.includes("echo-a"));
    assert.ok(!toolNames.includes("secret-a"));
    assert.ok(!toolNames.includes("echo-b"));
  });

  it("支持多次指定与逗号分隔的 -A 参数配置", async () => {
    const SECRET = "test-token-multi-act";
    serve = await startServeProcess({
      args: [
        "--token",
        SECRET,
        "-A",
        "test.pkg-a/echo-a,test.pkg-b/echo-b",
        "-A",
        "test.pkg-a/secret-a",
        "--data-dir",
        tempDataDir,
      ],
      cwd: tempHome,
      env: { ACTIONDOCK_HOME: tempHome },
      healthToken: SECRET,
      readyWhen: (stdout) => stdout.includes("test.pkg-a/echo-a"),
    });
    const serverUrl = serve.url;

    // 验证横幅展示
    assert.ok(serve.stdout().includes("test.pkg-a/echo-a, test.pkg-b/echo-b, test.pkg-a/secret-a"));

    // 验证授权的 actions 均可执行
    const runARes = await fetch(`${serverUrl}/api/v2/packages/test.pkg-a/actions/echo-a/run`, {
      method: "POST",
      headers: { Authorization: `Bearer ${SECRET}`, "Content-Type": "application/json" },
      body: JSON.stringify({ input: {} }),
    });
    assert.strictEqual(runARes.status, 200);

    const runBRes = await fetch(`${serverUrl}/api/v2/packages/test.pkg-b/actions/echo-b/run`, {
      method: "POST",
      headers: { Authorization: `Bearer ${SECRET}`, "Content-Type": "application/json" },
      body: JSON.stringify({ input: {} }),
    });
    assert.strictEqual(runBRes.status, 200);

    // 验证未包含在白名单中的 echo-c 被拦截
    const runCRes = await fetch(`${serverUrl}/api/v2/packages/test.pkg-c/actions/echo-c/run`, {
      method: "POST",
      headers: { Authorization: `Bearer ${SECRET}`, "Content-Type": "application/json" },
      body: JSON.stringify({ input: {} }),
    });
    assert.strictEqual(runCRes.status, 403);
    assert.strictEqual((await runCRes.json()).error.code, "PACKAGE_FORBIDDEN");
  });

  it("当 -A 参数指定不存在的包时输出告警信息至 stderr", async () => {
    const SECRET = "test-token-warning";
    serve = await startServeProcess({
      args: ["--token", SECRET, "-A", "nonexistent-pkg/my-action", "--data-dir", tempDataDir],
      cwd: tempHome,
      env: { ACTIONDOCK_HOME: tempHome },
      healthToken: SECRET,
      readyWhen: (_stdout, stderr) => stderr.includes("Warning: Package 'nonexistent-pkg'"),
    });

    assert.ok(
      serve.stderr().includes("Warning: Package 'nonexistent-pkg' specified in action 'nonexistent-pkg/my-action' was not found.")
    );
  });
});
