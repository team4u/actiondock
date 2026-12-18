import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// 等待子进程响应的预算：Windows 上 supervisor 与 worker 的冷启动（含实时扫描）远慢于 Linux
const RESPONSE_TIMEOUT_MS = 15_000;

/**
 * 终止 ad mcp 子进程并等待其退出。
 *
 * Windows 兼容：Node 的 child.kill("SIGTERM") 仅硬杀直接子进程（supervisor），
 * 其派生的 worker 进程会成为孤儿并继续持有 tempDir 工作目录句柄——Windows
 * 禁止删除任何进程的 cwd，after 清理将永久 EPERM。因此 Windows 下必须用
 * taskkill /T /F 按进程树整棵终止；POSIX 下保持 SIGTERM 语义。
 */
async function killMcpChild(child: ChildProcess): Promise<void> {
  if (process.platform === "win32") {
    if (child.pid) {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    }
  } else {
    child.kill("SIGTERM");
  }
  await new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    const timer = setTimeout(resolve, 3000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

describe("MCP STDIO Protocol Process Isolation", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "mcp-stdio-test-"));

    const rootNodeModules = resolve(import.meta.dirname, "../../../node_modules");
    if (existsSync(rootNodeModules)) {
      symlinkSync(rootNodeModules, join(tempDir, "node_modules"), "junction");
    }

    mkdirSync(join(tempDir, "actions"), { recursive: true });

    writeFileSync(
      join(tempDir, "actiondock.json"),
      JSON.stringify(
        {
          id: "test.noisy-pkg",
          name: "Noisy Package",
          version: "1.0.0",
          schemaVersion: 2,
          actions: {
            "noisy.greet": {
              entry: "actions/greet.ts",
              description: "Action that pollutes console.log heavily",
              inputSchema: {
                type: "object",
                properties: {
                  name: { type: "string" },
                },
                required: ["name"],
              },
              outputSchema: {
                type: "object",
                properties: {
                  message: { type: "string" },
                },
                required: ["message"],
              },
            },
            "fatal.crash": {
              entry: "actions/crash.ts",
              description: "Action that deliberately crashes the process",
              inputSchema: { type: "object" },
            },
          },
        },
        null,
        2
      )
    );

    writeFileSync(
      join(tempDir, "actions", "greet.ts"),
      `
import { defineAction } from "@actiondock/sdk";

export default defineAction({
  id: "noisy.greet",
  description: "Action that pollutes console.log heavily",
  inputSchema: {
    type: "object",
    properties: { name: { type: "string" } },
    required: ["name"],
  },
  run(input: { name: string }) {
    console.log("=== RAW POLLUTING LOG THAT MUST NOT CORRUPT MCP PROTOCOL ===");
    console.log(JSON.stringify({ arbitrary: "unframed business debug info" }));
    process.stdout.write("UNFORMATTED_RAW_STREAM_DATA\\n");
    return { message: "Hello " + input.name };
  },
});
`
    );

    writeFileSync(
      join(tempDir, "actions", "crash.ts"),
      `
import { defineAction } from "@actiondock/sdk";

export default defineAction({
  id: "fatal.crash",
  description: "Action that deliberately crashes the process",
  inputSchema: { type: "object" },
  run() {
    process.exit(42);
  },
});
`
    );
  });

  after(() => {
    if (tempDir && existsSync(tempDir)) {
      // Windows 兼容：ad mcp 子进程退出与句柄释放存在竞态，EPERM/EBUSY 需重试
      rmSync(tempDir, { recursive: true, force: true, maxRetries: 50, retryDelay: 200 });
    }
  });

  it("physically isolates child process stdout and protects MCP JSON-RPC protocol framing", { timeout: 30000 }, async () => {
    const cliScript = resolve(import.meta.dirname, "../../cli/dist/index.js");

    const child = spawn(process.execPath, [cliScript, "mcp", "-d", tempDir], {
      cwd: tempDir,
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const receivedLines: string[] = [];
    const stderrChunks: string[] = [];

    child.stderr.on("data", (chunk) => {
      stderrChunks.push(chunk.toString());
    });

    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (line.trim()) {
          receivedLines.push(line.trim());
        }
      }
    });

    try {
      // 1. 初始化 MCP 握手 (initialize)
      const initReq = {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
      };
      child.stdin.write(JSON.stringify(initReq) + "\n");

      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("Timeout waiting for init response")), RESPONSE_TIMEOUT_MS);
        const check = setInterval(() => {
          if (receivedLines.some((l) => l.includes(`"id":1`))) {
            clearTimeout(timeout);
            clearInterval(check);
            resolve();
          }
        }, 50);
      });

      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

      // 2. 执行包含大量 console.log 输出的 noisy.greet 工具
      const callReq = {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "noisy.greet",
          arguments: { name: "World" },
        },
      };
      child.stdin.write(JSON.stringify(callReq) + "\n");

      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("Timeout waiting for call response")), RESPONSE_TIMEOUT_MS);
        const check = setInterval(() => {
          if (receivedLines.some((l) => l.includes(`"id":2`))) {
            clearTimeout(timeout);
            clearInterval(check);
            resolve();
          }
        }, 50);
      });
    } finally {
      // 等待响应超时等中途失败也必须回收子进程，否则其 stdio 管道会让测试文件进程永不退出
      await killMcpChild(child);
    }

    assert.ok((receivedLines.length) >= 2);
    for (const line of receivedLines) {
      const parsed = JSON.parse(line);
      assert.strictEqual(parsed.jsonrpc, "2.0");
    }

    const callRespLine = receivedLines.find((l) => l.includes(`"id":2`));
    assert.notStrictEqual(callRespLine, undefined);
    const callResp = JSON.parse(callRespLine!);
    assert.ok((callResp.result.content[0].text).includes("Hello World"));

    const fullStderr = stderrChunks.join("");
    assert.ok((fullStderr).includes("RAW POLLUTING LOG THAT MUST NOT CORRUPT MCP PROTOCOL"));
    assert.ok((fullStderr).includes("unframed business debug info"));
    assert.ok((fullStderr).includes("UNFORMATTED_RAW_STREAM_DATA"));
  });

  it("converts child process sudden exit into structured JSON-RPC error without corrupting transport framing", { timeout: 30000 }, async () => {
    const cliScript = resolve(import.meta.dirname, "../../cli/dist/index.js");

    const child = spawn(process.execPath, [cliScript, "mcp", "-d", tempDir], {
      cwd: tempDir,
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const receivedLines: string[] = [];

    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (line.trim()) {
          receivedLines.push(line.trim());
        }
      }
    });

    try {
      // 1. 初始化 MCP 握手
      child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 10,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "crash-test", version: "1.0.0" },
          },
        }) + "\n"
      );

      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("Timeout waiting for init response")), RESPONSE_TIMEOUT_MS);
        const check = setInterval(() => {
          if (receivedLines.some((l) => l.includes(`"id":10`))) {
            clearTimeout(timeout);
            clearInterval(check);
            resolve();
          }
        }, 50);
      });

      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

      // 2. 调用会故意导致进程退出的 fatal.crash 工具
      child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 20,
          method: "tools/call",
          params: {
            name: "fatal.crash",
            arguments: {},
          },
        }) + "\n"
      );

      // 等待响应返回
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("Timeout waiting for crash tool response")), RESPONSE_TIMEOUT_MS);
        const check = setInterval(() => {
          if (receivedLines.some((l) => l.includes(`"id":20`))) {
            clearTimeout(timeout);
            clearInterval(check);
            resolve();
          }
        }, 50);
      });
    } finally {
      // 等待响应超时等中途失败也必须回收子进程，否则其 stdio 管道会让测试文件进程永不退出
      await killMcpChild(child);
    }

    // 校验：即使子进程崩溃，监督进程仍返回标准的 JSON-RPC 错误，未破坏通信协议
    const crashRespLine = receivedLines.find((l) => l.includes(`"id":20`));
    assert.notStrictEqual(crashRespLine, undefined);
    const crashResp = JSON.parse(crashRespLine!);
    assert.strictEqual(crashResp.jsonrpc, "2.0");
    // MCP tool error result (isError: true) or JSON-RPC error
    if (crashResp.result) {
      assert.strictEqual(crashResp.result.isError, true);
      assert.ok((crashResp.result.content[0].text).includes("HOST_PROCESS_EXITED"));
    } else {
      assert.notStrictEqual(crashResp.error, undefined);
      assert.ok((crashResp.error.message).includes("HOST_PROCESS_EXITED"));
    }
  });

  it("exits the supervisor process after the MCP client closes stdin instead of hanging forever", { timeout: 30000 }, async () => {
    const cliScript = resolve(import.meta.dirname, "../../cli/dist/index.js");

    const child = spawn(process.execPath, [cliScript, "mcp", "-d", tempDir], {
      cwd: tempDir,
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const receivedLines: string[] = [];

    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (line.trim()) {
          receivedLines.push(line.trim());
        }
      }
    });

    // 初始化 MCP 握手
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 30,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "detach-test", version: "1.0.0" },
        },
      }) + "\n"
    );

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Timeout waiting for init response")), RESPONSE_TIMEOUT_MS);
      const check = setInterval(() => {
        if (receivedLines.some((l) => l.includes(`"id":30`))) {
          clearTimeout(timeout);
          clearInterval(check);
          resolve();
        }
      }, 50);
    });

    // 模拟 MCP 客户端断开：关闭 stdin 管道
    child.stdin.end();

    // 断言监督进程在有限时间内自行退出（不依赖外部信号），且退出码为 0
    const exitInfo = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      const timeout = setTimeout(() => resolve({ code: null, signal: "HANG_TIMEOUT" }), 8000);
      child.once("exit", (code, signal) => {
        clearTimeout(timeout);
        resolve({ code, signal });
      });
    });

    assert.notStrictEqual(exitInfo.signal, "HANG_TIMEOUT");
    assert.strictEqual(exitInfo.code, 0);
  });

  it("supports ad mcp --standalone inside a project root without touching local-shared", { timeout: 30000 }, async () => {
    const cliScript = resolve(import.meta.dirname, "../../cli/dist/index.js");
    const fakeHome = mkdtempSync(join(tmpdir(), "mcp-stdio-standalone-home-"));

    try {
      const child = spawn(process.execPath, [cliScript, "mcp", "--standalone"], {
        cwd: tempDir,
        env: { ...process.env, ACTIONDOCK_HOME: fakeHome },
        stdio: ["pipe", "pipe", "pipe"],
      });

      const receivedLines: string[] = [];
      const stderrChunks: string[] = [];
      child.stderr.on("data", (chunk) => {
        stderrChunks.push(chunk.toString());
      });

      let buffer = "";
      child.stdout.on("data", (chunk) => {
        buffer += chunk.toString();
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        for (const line of lines) {
          if (line.trim()) {
            receivedLines.push(line.trim());
          }
        }
      });

      child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 40,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "standalone-test", version: "1.0.0" },
          },
        }) + "\n"
      );

      await new Promise<void>((resolveWait, rejectWait) => {
        const timeout = setTimeout(
          () => rejectWait(new Error(`Timeout waiting for init response; stderr=${stderrChunks.join("")}`)),
          RESPONSE_TIMEOUT_MS
        );
        const check = setInterval(() => {
          if (receivedLines.some((l) => l.includes(`"id":40`))) {
            clearTimeout(timeout);
            clearInterval(check);
            resolveWait();
          }
        }, 50);
      });

      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 41,
          method: "tools/call",
          params: { name: "noisy.greet", arguments: { name: "Standalone" } },
        }) + "\n"
      );

      await new Promise<void>((resolveWait, rejectWait) => {
        const timeout = setTimeout(
          () => rejectWait(new Error(`Timeout waiting for call response; stderr=${stderrChunks.join("")}`)),
          RESPONSE_TIMEOUT_MS
        );
        const check = setInterval(() => {
          if (receivedLines.some((l) => l.includes(`"id":41`))) {
            clearTimeout(timeout);
            clearInterval(check);
            resolveWait();
          }
        }, 50);
      });

      child.stdin.end();
      const exitInfo = await new Promise<{ code: number | null; signal: string | null }>((resolveExit) => {
        const timeout = setTimeout(() => resolveExit({ code: null, signal: "HANG_TIMEOUT" }), 8000);
        child.once("exit", (code, signal) => {
          clearTimeout(timeout);
          resolveExit({ code, signal });
        });
      });

      assert.notStrictEqual(exitInfo.signal, "HANG_TIMEOUT");
      assert.strictEqual(exitInfo.code, 0);

      for (const line of receivedLines) {
        const parsed = JSON.parse(line);
        assert.strictEqual(parsed.jsonrpc, "2.0");
      }
      const callResp = JSON.parse(receivedLines.find((l) => l.includes(`"id":41`))!);
      assert.ok(callResp.result.content[0].text.includes("Hello Standalone"));
      assert.ok(stderrChunks.join("").includes("RAW POLLUTING LOG THAT MUST NOT CORRUPT MCP PROTOCOL"));
      assert.strictEqual(existsSync(join(fakeHome, ".actiondock", "servers", "local-shared.json")), false);
    } finally {
      if (existsSync(fakeHome)) {
        rmSync(fakeHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }
  });
});
