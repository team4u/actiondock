import { runCommandSync } from "../../../scripts/lib/spawn-helper.mjs";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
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

function runCli(args: string[], cwd?: string, env?: Record<string, string>) {
  return runCommandSync([process.execPath, CLI_PATH, ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
}

describe("ad serve 模式下进程驱动与 ctx.process 远程执行验证", () => {
  let tempDirs: string[];
  let tempDir: string;
  let tempHome: string;
  let tempDataDir: string;
  let serve: ServeHandle | undefined;

  beforeEach(async () => {
    tempDirs = [];
    tempDir = createTempDir("actiondock-serve-proc-test-", tempDirs);
    tempHome = createTempDir("actiondock-serve-proc-home-", tempDirs);
    tempDataDir = createTempDir("actiondock-serve-proc-data-", tempDirs);

    await writeServePackage(tempDir, {
      id: "test.serve-process",
      name: "Serve Process Test Package",
      actions: {
        "proc.exec": {
          entry: "actions/proc.ts",
          description: "Action utilizing ctx.process",
          inputSchema: { type: "object", properties: { message: { type: "string" } } },
          source: `
import { decodeText, defineAction } from "@actiondock/sdk";

export default defineAction({
  id: "proc.exec",
  description: "Action utilizing ctx.process",
  async run(input: { message?: string }, ctx) {
    const msg = input.message || "hello-from-process";
    const res = await ctx.process.run({
      spec: {
        executable: process.execPath,
        args: ["-e", \`console.log("\${msg}")\`],
        io: { mode: "pipe" },
      },
      timeoutMs: 5000,
      maxOutputBytes: 1024,
    });
    return {
      output: decodeText(res.chunks).trim(),
      exitCode: res.exit.code,
    };
  },
});
`,
        },
      },
    });
  });

  afterEach(async () => {
    await serve?.stop();
    serve = undefined;
    cleanupTempDirs(tempDirs);
    tempDirs = [];
  });

  it("通过 ad serve 启动并在远程执行调用 ctx.process 的 Action 成功", async () => {
    const SECRET = "token-serve-proc-123";
    serve = await startServeProcess({
      args: ["--token", SECRET, "-P", "*", "--dir", tempDir, "--data-dir", tempDataDir],
      cwd: tempDir,
      env: { ACTIONDOCK_HOME: tempHome },
      healthToken: SECRET,
    });
    const serverUrl = serve.url;

    // 1. 通过远程 ad run 执行进程类 Action
    const runResultProc = runCli(
      [
        "run",
        "proc.exec",
        "--server",
        serverUrl,
        "--token",
        SECRET,
        "--input",
        '{"message":"custom-echo-success"}',
        "--json",
      ],
      tempDir,
      { ACTIONDOCK_HOME: tempHome }
    );

    assert.strictEqual(runResultProc.exitCode, 0);
    const resultJson = JSON.parse(runResultProc.stdout.toString());
    assert.strictEqual(resultJson.ok, true);
    assert.strictEqual(resultJson.data.output, "custom-echo-success");
    assert.strictEqual(resultJson.data.exitCode, 0);

    // 2. 通过内置 /mcp 端点执行进程类 Action
    const mcpInit = await initMcpHttp(`${serverUrl}/mcp`, SECRET, { id: "init-1" });
    assert.strictEqual(mcpInit.status, 200);

    const mcpCall = await sendMcpRpc(
      `${serverUrl}/mcp`,
      SECRET,
      "tools/call",
      { name: "proc.exec", arguments: { message: "mcp-echo-success" } },
      mcpInit.sessionId,
      "call-1"
    );
    assert.strictEqual(mcpCall.status, 200);
    assert.strictEqual(mcpCall.data.error, undefined);
    assert.ok(!mcpCall.data.result.isError);
    const parsedActionData = JSON.parse(mcpCall.data.result.content[0].text);
    assert.strictEqual(parsedActionData.ok, true);
    assert.strictEqual(parsedActionData.data.output, "mcp-echo-success");
  });
});
