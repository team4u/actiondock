import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createActionDock } from "@actiondock/core";
import { defineAction, type ActionContext } from "@actiondock/sdk";
import { createActionDockMcpServer } from "../src/adapter";
import { connectMcpInMemory, waitWithTimeout } from "./helpers/in-memory-client";

describe("@actiondock/mcp Host Integration", () => {
  it("connects ActionDockService directly, handling tools/list, tools/call, cancellation, and close", async () => {
    let slowTaskCancelled = false;
    let slowTimer: ReturnType<typeof setTimeout> | undefined;
    let markSlowStarted!: () => void;
    let markSlowAborted!: () => void;
    const slowStarted = new Promise<void>((r) => {
      markSlowStarted = r;
    });
    const slowAborted = new Promise<void>((r) => {
      markSlowAborted = r;
    });

    const addAction = defineAction({
      run(input: { a: number; b: number }) {
        return { sum: input.a + input.b };
      },
    });

    const slowAction = defineAction({
      async run(input: { durationMs?: number }, ctx: ActionContext) {
        const delay = input.durationMs || 1000;
        return new Promise((resolve, reject) => {
          markSlowStarted();
          slowTimer = setTimeout(() => {
            slowTimer = undefined;
            resolve({ completed: true });
          }, delay);

          ctx.signal.addEventListener("abort", () => {
            slowTaskCancelled = true;
            if (slowTimer !== undefined) {
              clearTimeout(slowTimer);
              slowTimer = undefined;
            }
            markSlowAborted();
            reject(new Error("Action execution was cancelled"));
          });
        });
      },
    });

    const service = await createActionDock({
      packages: [
        {
          projectConfig: {
            id: "test.mcp-host-app",
            name: "MCP Host Test App",
            version: "1.0.0",
            description: "Package for testing ActionDockHost with MCP",
            actions: {
              "calc.add": {
                entry: "",
                description: "加法计算动作",
                inputSchema: {
                  type: "object",
                  properties: {
                    a: { type: "number" },
                    b: { type: "number" },
                  },
                  required: ["a", "b"],
                },
                outputSchema: {
                  type: "object",
                  properties: {
                    sum: { type: "number" },
                  },
                  required: ["sum"],
                },
              },
              "task.slow": {
                entry: "",
                description: "慢速动作用于取消测试",
                inputSchema: {
                  type: "object",
                  properties: {
                    durationMs: { type: "number" },
                  },
                },
              },
            },
          },
          actions: {
            "calc.add": addAction,
            "task.slow": slowAction,
          },
          inMemory: true,
        },
      ],
      autoLoadCurrentProject: false,
      scanLinkedPackages: false,
      inMemory: true,
    });

    const server = await createActionDockMcpServer({
      service,
      packageAllowlist: ["*"],
      cascadeServiceClose: true,
    });
    let serverClosed = false;
    try {
      const { request, startRequest } = await connectMcpInMemory(server, {
        clientName: "test-mcp-host-client",
      });

      // 断言 tools/list 正确注册工具且单包场景保持字面短名不加前缀
      const toolsListResult = (await request("tools/list")).result;
      assert.notStrictEqual(toolsListResult, undefined);
      assert.strictEqual(Array.isArray(toolsListResult.tools), true);
      assert.strictEqual(toolsListResult.tools.length, 2);

      const calcTool = toolsListResult.tools.find((t: any) => t.name === "calc.add");
      assert.notStrictEqual(calcTool, undefined);
      assert.strictEqual(calcTool.description, "加法计算动作");
      assert.strictEqual(calcTool.inputSchema.properties.a.type, "number");
      assert.strictEqual(calcTool.outputSchema.properties.sum.type, "number");
      assert.notStrictEqual(toolsListResult.tools.find((t: any) => t.name === "task.slow"), undefined);

      // 以字面短名发起 tools/call 同步执行
      const syncCallResult = (
        await request("tools/call", {
          name: "calc.add",
          arguments: { a: 15, b: 27 },
        })
      ).result;
      assert.notStrictEqual(syncCallResult, undefined);
      assert.deepStrictEqual(syncCallResult.structuredContent, { sum: 42 });
      const syncParsed = JSON.parse(syncCallResult.content[0].text);
      assert.strictEqual(syncParsed.ok, true);
      assert.deepStrictEqual(syncParsed.data, { sum: 42 });

      // 以字面短名发起真实异步挂起调用并通过 notifications/cancelled 向下传播中止信号
      const slowCall = await startRequest("tools/call", {
        name: "task.slow",
        arguments: { durationMs: 2000 },
      });
      try {
        await slowCall.waitForStart(slowStarted, 2000);
        await slowCall.cancel("Testing MCP host cancel");
        await waitWithTimeout(slowAborted, 1500, "task.slow abort signal");
        assert.strictEqual(slowTaskCancelled, true);
      } finally {
        slowCall.dispose();
      }

      // 断言 server.close() 优雅关闭 host 资源（全限定名与短名均拒绝）
      await server.close();
      serverClosed = true;
      await assert.rejects(service.execution.run("test.mcp-host-app/calc.add", { a: 1, b: 2 }));
      await assert.rejects(service.execution.run("calc.add", { a: 1, b: 2 }));
    } finally {
      if (slowTimer !== undefined) clearTimeout(slowTimer);
      if (!serverClosed) await server.close();
    }
  });
});
