import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { defineAction } from "@actiondock/sdk";
import { createActionDock } from "@actiondock/core";
import {
  createActionDockHost,
  startActionDockServer,
} from "@actiondock/core/server";
import { createPackageRuntime } from "@actiondock/core/package";
import {
  CLIENT_CAPABILITIES_META_KEY,
  InMemoryServerEventBus,
  LOG_LEVEL_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import {
  activeBridgeSessions,
  BridgeSessionRegistry,
  createActionDockMcpServer,
} from "../src/adapter";
import { createDualEraMcpHttpHandler } from "../src/http";
import { LegacyMcpSessionPool } from "../src/session-pool";
import { connectMcpInMemory } from "./helpers/in-memory-client";

function parseSseMessages(rawText: string): any[] {
  const messages: any[] = [];
  const blocks = rawText.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const dataLines = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    if (dataLines.length > 0) {
      try {
        messages.push(JSON.parse(dataLines.join("\n")));
      } catch {
        // 忽略非 JSON SSE 帧
      }
    }
  }
  return messages;
}

async function parseMcpHttpResponse(res: Response): Promise<any> {
  const text = await res.text();
  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream") || text.includes("event:")) {
    const msgs = parseSseMessages(text);
    return msgs[msgs.length - 1];
  }
  return text ? JSON.parse(text) : null;
}

function rawHttpRequest(options: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: options.port,
        path: options.path,
        method: options.method ?? "GET",
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolveReq({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("error", rejectReq);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

class SseStreamCollector {
  readonly messages: any[] = [];
  private readonly waiters: Array<() => void> = [];
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly controller: AbortController;
  private buffer = "";
  private done = false;

  constructor(response: Response, controller: AbortController) {
    assert.ok(response.body, "Expected SSE response body");
    this.reader = response.body.getReader();
    this.controller = controller;
    void this.pump();
  }

  private async pump(): Promise<void> {
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await this.reader.read();
        if (done) break;
        this.buffer += decoder.decode(value, { stream: true });
        let sepIdx = this.buffer.indexOf("\n\n");
        while (sepIdx !== -1) {
          const frame = this.buffer.slice(0, sepIdx);
          this.buffer = this.buffer.slice(sepIdx + 2);
          const parsed = parseSseMessages(frame);
          if (parsed.length > 0) {
            this.messages.push(...parsed);
            this.notifyWaiters();
          }
          sepIdx = this.buffer.indexOf("\n\n");
        }
      }
    } catch {
      // 流关闭或中止
    } finally {
      this.done = true;
      this.notifyWaiters();
    }
  }

  private notifyWaiters(): void {
    while (this.waiters.length > 0) {
      this.waiters.shift()!();
    }
  }

  async waitFor(
    predicate: (msgs: any[]) => boolean,
    timeoutMs = 3000
  ): Promise<any[]> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate(this.messages)) {
      if (this.done) break;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          `Timed out waiting for SSE messages. Received: ${JSON.stringify(this.messages)}`
        );
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(remaining, 100));
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return this.messages;
  }

  async close(): Promise<void> {
    this.controller.abort();
    try {
      await this.reader.cancel();
    } catch {
      // ignore
    }
  }
}

describe("Dual-era bidirectional MCP base", () => {
  it("declares listChanged and logging capabilities, streams progress and SDK-filtered logs, and registers BridgeSession by requestId", async () => {
    const bridgeRegistry = new BridgeSessionRegistry();
    let observedBridgeSession: any;

    const progressAndLogAction = defineAction({
      id: "work",
      description: "Emit progress and logs",
      async run(_input, ctx) {
        // 验证显式 BridgeSession 表在工具执行期间可见
        assert.strictEqual(bridgeRegistry.size, 1);
        observedBridgeSession = Array.from(bridgeRegistry.sessions.values())[0];

        ctx.progress.report(1, 3, "step-1");
        ctx.log.debug("debug-hidden");
        ctx.log.info("info-hidden");
        ctx.log.warn("warn-visible", { detail: 1 });
        ctx.progress.report(2, 3, "step-2");
        ctx.log.error("error-visible");
        ctx.progress.report(3, 3, "step-3");
        return { finished: true };
      },
    });

    const service = await createActionDock({
      runtimeOptions: {
        projectConfig: {
          id: "bidi.pkg",
          name: "Bidi Pkg",
          version: "1.0.0",
          actions: { work: { entry: "", description: "Emit progress and logs" } },
        },
        actions: { work: progressAndLogAction },
        inMemory: true,
      },
    });

    const server = await createActionDockMcpServer({
      service,
      packageAllowlist: ["*"],
      protocolEra: "stdio",
      bridgeRegistry,
      cascadeServiceClose: true,
    });

    const { initResult: initRes, notifications, request } = await connectMcpInMemory(server, {
      protocolVersion: "2025-11-25",
      capabilities: { sampling: {}, elicitation: {}, roots: { listChanged: true } },
      clientName: "bidi-client",
    });

    try {
      // 1. Verify declared capabilities
      assert.deepStrictEqual(initRes.result.capabilities.tools, { listChanged: true });
      assert.deepStrictEqual(initRes.result.capabilities.resources, { listChanged: true });
      assert.deepStrictEqual(initRes.result.capabilities.prompts, { listChanged: true });
      assert.deepStrictEqual(initRes.result.capabilities.logging, {});

      // 2. Scenario A: progressToken present, logging not set -> receives ordered progress notifications
      const resA = await request("tools/call", {
        name: "work",
        arguments: {},
        _meta: { progressToken: "tok-progress-1" },
      });
      assert.notStrictEqual(resA.result?.isError, true);
      assert.strictEqual(bridgeRegistry.size, 0, "BridgeSession must be unregistered in finally");
      assert.ok(observedBridgeSession);
      assert.strictEqual(observedBridgeSession.era, "stdio");
      assert.strictEqual(typeof observedBridgeSession.elicitInput, "function");
      assert.strictEqual(typeof observedBridgeSession.requestSampling, "function");
      assert.strictEqual(typeof observedBridgeSession.listRoots, "function");
      assert.deepStrictEqual(observedBridgeSession.clientCapabilities?.sampling, {});

      const progressNotes = notifications.filter(
        (n) => n.method === "notifications/progress"
      );
      assert.strictEqual(progressNotes.length, 3);
      assert.deepStrictEqual(
        progressNotes.map((n) => n.params),
        [
          { progressToken: "tok-progress-1", progress: 1, total: 3, message: "step-1" },
          { progressToken: "tok-progress-1", progress: 2, total: 3, message: "step-2" },
          { progressToken: "tok-progress-1", progress: 3, total: 3, message: "step-3" },
        ]
      );

      // 3. Scenario B: set logging/setLevel to "warning", call without progressToken -> only warning & error logs delivered
      notifications.length = 0;
      const setLevelRes = await request("logging/setLevel", { level: "warning" });
      assert.strictEqual(setLevelRes.error, undefined);

      const resB = await request("tools/call", {
        name: "work",
        arguments: {},
      });
      assert.notStrictEqual(resB.result?.isError, true);

      const logNotes = notifications.filter(
        (n) => n.method === "notifications/message"
      );
      const progressNotesB = notifications.filter(
        (n) => n.method === "notifications/progress"
      );
      assert.strictEqual(progressNotesB.length, 0);
      assert.strictEqual(logNotes.length, 2);
      assert.strictEqual(logNotes[0].params.level, "warning");
      assert.deepStrictEqual(logNotes[0].params.data, {
        message: "warn-visible",
        data: { detail: 1 },
      });
      assert.strictEqual(logNotes[0].params.logger, "bidi.pkg");
      assert.strictEqual(logNotes[1].params.level, "error");
      assert.strictEqual(logNotes[1].params.data, "error-visible");
      assert.strictEqual(activeBridgeSessions.size, 0);
    } finally {
      await server.close();
    }
  });

  it("reconciles RegisteredTool (via paramsSchema), RegisteredResource, and RegisteredPrompt across 2025 GET SSE and 2026 subscriptions/listen via shared InMemoryServerEventBus", async () => {
    // 动态可变假服务，模拟热换代与上游同步导致的工具/规程增删改
    let actions: any[] = [
      {
        id: "dyn.pkg/alpha",
        packageId: "dyn.pkg",
        description: "Alpha v1",
        inputSchema: {
          type: "object",
          properties: { x: { type: "string" } },
          required: ["x"],
          additionalProperties: false,
        },
      },
      {
        id: "dyn.pkg/remove_me",
        packageId: "dyn.pkg",
        description: "Will be removed",
      },
    ];
    let playbooks: any[] = [
      { id: "pb.one", packageId: "dyn.pkg", description: "Guide v1" },
    ];
    let pbContent = "# Guide v1";

    const fakeService: any = {
      info: async () => [{ id: "dyn.pkg", name: "Dynamic Pkg", version: "1.0.0" }],
      discovery: {
        listPackages: async () => [{ id: "dyn.pkg", name: "Dynamic Pkg", version: "1.0.0" }],
        listActions: async () => actions.map((a) => ({ ...a })),
        describeAction: async (ref: string) => actions.find((a) => a.id === ref),
        listPlaybooks: async () => playbooks.map((p) => ({ ...p })),
        describePlaybook: async (id: string) => ({
          id,
          packageId: "dyn.pkg",
          description: playbooks.find((p) => p.id === id)?.description,
          content: pbContent,
        }),
      },
      execution: {
        run: async (ref: string, input: unknown) => ({
          ok: true,
          runId: "run-dyn",
          data: { ref, input },
        }),
        start: async (ref: string, input: unknown) => ({
          runId: "run-dyn",
          status: "running",
          result: Promise.resolve({
            ok: true,
            runId: "run-dyn",
            data: { ref, input },
          }),
        }),
      },
      events: {
        async *events(runId: string) {
          yield {
            type: "progress",
            runId,
            rootRunId: runId,
            sequence: 0,
            timestamp: new Date().toISOString(),
            current: 1,
            total: 2,
            message: "halfway",
          };
          yield {
            type: "finish",
            runId,
            rootRunId: runId,
            sequence: 1,
            timestamp: new Date().toISOString(),
            result: { ok: true, runId, data: { streamed: true } },
          };
        },
      },
      runs: {
        list: async () => [],
        get: async () => undefined,
        cancel: async () => ({ outcome: "not_found" }),
      },
      close: async () => {},
    };

    const dualEra = createDualEraMcpHttpHandler({
      serverFactory: ({ era, exposure }) =>
        createActionDockMcpServer({
          service: fakeService,
          packageAllowlist: ["*"],
          protocolEra: era,
          exposure,
        }),
      keepAliveMs: 0,
    });

    const httpServer = await startActionDockServer({
      host: "127.0.0.1",
      port: 0,
      token: "dual-tok",
      packageAllowlist: ["*"],
      service: fakeService,
      corsOrigins: ["https://client.example"],
      mcpOnly: true,
      mcpHandlerFactory: () => (req, context) => dualEra.fetch(req, context),
    });

    const baseUrl = httpServer.url;
    const authHeaders = {
      Authorization: "Bearer dual-tok",
    };

    try {
      // 0. mcpOnly: true disables REST routes with 404 while /health works
      const healthRes = await fetch(`${baseUrl}/health`, { headers: authHeaders });
      assert.strictEqual(healthRes.status, 200);
      const restRes = await fetch(`${baseUrl}/api/v2/actions`, { headers: authHeaders });
      assert.strictEqual(restRes.status, 404);

      // 1. 2025 legacy client: initialize -> Mcp-Session-Id -> GET /mcp SSE stream
      const init25 = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Origin: "https://client.example",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "client-2025", version: "1.0" },
          },
        }),
      });
      assert.strictEqual(init25.status, 200);
      assert.strictEqual(init25.headers.get("access-control-allow-origin"), "https://client.example");
      assert.strictEqual(init25.headers.get("access-control-expose-headers"), "Mcp-Session-Id");
      const sessionId = init25.headers.get("mcp-session-id");
      assert.ok(sessionId, "2025 initialize must issue Mcp-Session-Id");
      await init25.text();

      await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Mcp-Session-Id": sessionId!,
        },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      });

      const sse25Controller = new AbortController();
      const sse25Res = await fetch(`${baseUrl}/mcp`, {
        method: "GET",
        headers: {
          ...authHeaders,
          Accept: "text/event-stream",
          "Mcp-Session-Id": sessionId!,
        },
        signal: sse25Controller.signal,
      });
      assert.strictEqual(sse25Res.status, 200);
      const sse25 = new SseStreamCollector(sse25Res, sse25Controller);

      // 2. 2026 modern client: subscriptions/listen SSE stream
      const sse26Controller = new AbortController();
      const sse26Res = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "application/json",
          Accept: "text/event-stream, application/json",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "subscriptions/listen",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "sub-26",
          method: "subscriptions/listen",
          params: {
            _meta: {
              [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
              [CLIENT_CAPABILITIES_META_KEY]: {},
            },
            notifications: {
              toolsListChanged: true,
              resourcesListChanged: true,
              promptsListChanged: true,
            },
          },
        }),
        signal: sse26Controller.signal,
      });
      assert.strictEqual(sse26Res.status, 200);
      const sse26 = new SseStreamCollector(sse26Res, sse26Controller);
      await sse26.waitFor((msgs) =>
        msgs.some((m) => m.method === "notifications/subscriptions/acknowledged")
      );

      // 3. No-op notify emits ZERO notifications to 2025 session when catalog unchanged
      dualEra.notify.toolsChanged();
      await new Promise((r) => setTimeout(r, 80));
      assert.strictEqual(
        sse25.messages.filter((m) => m.method === "notifications/tools/list_changed").length,
        0,
        "2025 session should not emit spurious tools/list_changed when nothing changed"
      );

      // 4. Mutate catalog: update alpha's inputSchema (paramsSchema!), remove remove_me, add beta; update pb.one and add pb.two
      actions = [
        {
          id: "dyn.pkg/alpha",
          packageId: "dyn.pkg",
          description: "Alpha v2",
          inputSchema: {
            type: "object",
            properties: { y: { type: "number" } },
            required: ["y"],
            additionalProperties: false,
          },
        },
        {
          id: "dyn.pkg/beta",
          packageId: "dyn.pkg",
          description: "Beta v1",
        },
      ];
      playbooks = [
        { id: "pb.one", packageId: "dyn.pkg", description: "Guide v2" },
        { id: "pb.two", packageId: "dyn.pkg", description: "Guide two" },
      ];
      pbContent = "# Guide v2";

      dualEra.notify.toolsChanged();
      dualEra.notify.resourcesChanged();
      dualEra.notify.promptsChanged();

      // Both 2025 and 2026 receive all 3 list_changed notifications
      await sse25.waitFor(
        (msgs) =>
          msgs.some((m) => m.method === "notifications/tools/list_changed") &&
          msgs.some((m) => m.method === "notifications/resources/list_changed") &&
          msgs.some((m) => m.method === "notifications/prompts/list_changed")
      );
      await sse26.waitFor(
        (msgs) =>
          msgs.some((m) => m.method === "notifications/tools/list_changed") &&
          msgs.some((m) => m.method === "notifications/resources/list_changed") &&
          msgs.some((m) => m.method === "notifications/prompts/list_changed")
      );

      // Verify 2025 session tools/list reflects updated paramsSchema & added/removed tools
      const list25Res = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Mcp-Session-Id": sessionId!,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      });
      const list25 = await parseMcpHttpResponse(list25Res);
      const toolNames25 = list25.result.tools.map((t: any) => t.name).sort();
      assert.deepStrictEqual(toolNames25, ["alpha", "beta"]);
      const alpha25 = list25.result.tools.find((t: any) => t.name === "alpha");
      assert.strictEqual(alpha25.description, "[dyn.pkg/alpha] Alpha v2");
      assert.deepStrictEqual(alpha25.inputSchema.required, ["y"]);

      // Verify updated paramsSchema actually validates new arguments (rejects old { x: "a" }, accepts { y: 42 })
      const badCall25 = await parseMcpHttpResponse(
        await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: {
            ...authHeaders,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "Mcp-Session-Id": sessionId!,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "alpha", arguments: { x: "old" } },
          }),
        })
      );
      assert.ok(badCall25.error || badCall25.result?.isError);

      const okCall25 = await parseMcpHttpResponse(
        await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: {
            ...authHeaders,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "Mcp-Session-Id": sessionId!,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "alpha", arguments: { y: 42 } },
          }),
        })
      );
      assert.strictEqual(okCall25.result?.isError, undefined);
      assert.deepStrictEqual(okCall25.result?.structuredContent, {
        ref: "dyn.pkg/alpha",
        input: { y: 42 },
      });

      // Verify 2025 resources/list and prompts/list reconciled
      const resList25 = await parseMcpHttpResponse(
        await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: {
            ...authHeaders,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "Mcp-Session-Id": sessionId!,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "resources/list", params: {} }),
        })
      );
      assert.deepStrictEqual(
        resList25.result.resources.map((r: any) => r.uri).sort(),
        ["playbook://pb.one", "playbook://pb.two"]
      );
      const promptList25 = await parseMcpHttpResponse(
        await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: {
            ...authHeaders,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "Mcp-Session-Id": sessionId!,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 6, method: "prompts/list", params: {} }),
        })
      );
      assert.deepStrictEqual(
        promptList25.result.prompts.map((p: any) => p.name).sort(),
        ["pb.one", "pb.two"]
      );

      // 5. Verify 2026 modern auto-SSE upgrade when progressToken is passed on tools/call
      const call26Res = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "tools/call",
          "Mcp-Name": "beta",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "call-26-progress",
          method: "tools/call",
          params: {
            name: "beta",
            arguments: {},
            _meta: {
              [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
              [CLIENT_CAPABILITIES_META_KEY]: {},
              [LOG_LEVEL_META_KEY]: "info",
              progressToken: "tok-26",
            },
          },
        }),
      });
      assert.strictEqual(call26Res.status, 200);
      assert.ok(
        (call26Res.headers.get("content-type") ?? "").includes("text/event-stream"),
        "2026 responseMode='auto' should upgrade to SSE on progress notification"
      );
      const frames26 = parseSseMessages(await call26Res.text());
      assert.ok(
        frames26.some(
          (f) =>
            f.method === "notifications/progress" &&
            f.params?.progressToken === "tok-26" &&
            f.params?.progress === 1
        )
      );
      assert.ok(
        frames26.some(
          (f) => f.id === "call-26-progress" && f.result?.structuredContent?.ref === "dyn.pkg/beta"
        )
      );

      // 6. Close SSE streams and test bodyless DELETE /mcp session teardown
      await sse25.close();
      await sse26.close();

      const delRes = await fetch(`${baseUrl}/mcp`, {
        method: "DELETE",
        headers: {
          ...authHeaders,
          "Mcp-Session-Id": sessionId!,
        },
      });
      assert.strictEqual(delRes.status, 200);

      // Reusing terminated session returns 404
      const afterDelRes = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Mcp-Session-Id": sessionId!,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list", params: {} }),
      });
      assert.strictEqual(afterDelRes.status, 404);

      // 7. Loopback Host/Origin anti-DNS-Rebinding enforced on startActionDockServer(mcpOnly)
      const badHost = await rawHttpRequest({
        port: httpServer.port,
        path: "/mcp",
        method: "POST",
        headers: {
          Host: "evil.test",
          Authorization: "Bearer dual-tok",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      assert.strictEqual(badHost.status, 403);

      const badOrigin = await rawHttpRequest({
        port: httpServer.port,
        path: "/mcp",
        method: "POST",
        headers: {
          Host: `127.0.0.1:${httpServer.port}`,
          Origin: "https://evil.test",
          Authorization: "Bearer dual-tok",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      assert.strictEqual(badOrigin.status, 403);
    } finally {
      await dualEra.close();
      await httpServer.stop();
    }
  });

  it("serves simultaneous /mcp/flat and /mcp/gateway clients over one shared InMemoryServerEventBus with strict (viewName, exposure) session binding", async () => {
    let actions: any[] = [
      {
        id: "combo.pkg/alpha",
        packageId: "combo.pkg",
        description: "Alpha v1",
        inputSchema: { type: "object", properties: { msg: { type: "string" } } },
      },
    ];
    let playbooks: any[] = [
      { id: "guide.one", packageId: "combo.pkg", description: "Guide v1" },
    ];

    const fakeService: any = {
      info: async () => [{ id: "combo.pkg", name: "Combo Pkg", version: "1.0.0" }],
      discovery: {
        listPackages: async () => [{ id: "combo.pkg", name: "Combo Pkg", version: "1.0.0" }],
        listActions: async () => actions,
        describeAction: async (ref: string) =>
          actions.find((a) => a.id === ref || a.id.endsWith(`/${ref}`)),
        listPlaybooks: async () => playbooks,
        describePlaybook: async (id: string) => ({
          id,
          packageId: "combo.pkg",
          content: `# ${id}`,
        }),
      },
      execution: {
        run: async (ref: string, input: unknown) => ({
          ok: true,
          runId: "run-combo",
          data: { ref, input },
        }),
      },
      runs: {
        list: async () => [],
        get: async () => undefined,
        cancel: async () => ({ outcome: "not_found" }),
      },
      close: async () => {},
    };

    const sharedBus = new InMemoryServerEventBus();
    const dualEra = createDualEraMcpHttpHandler({
      bus: sharedBus,
      defaultExposure: "flat",
      serverFactory: ({ era, exposure }) =>
        createActionDockMcpServer({
          service: fakeService,
          packageAllowlist: ["*"],
          protocolEra: era,
          exposure,
        }),
      keepAliveMs: 0,
    });

    assert.strictEqual(dualEra.bus, sharedBus);

    const server = await startActionDockServer({
      service: fakeService,
      hostname: "127.0.0.1",
      port: 0,
      token: "combo-tok",
      packageAllowlist: ["*"],
      mcpOnly: true,
      mcpHandlerFactory: () => (req, context) => dualEra.fetch(req, context),
    });

    const authHeaders = { Authorization: "Bearer combo-tok" };

    try {
      // 1. Initialize 2025 flat session on /mcp/flat
      const initFlat = await fetch(`${server.url}/mcp/flat`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "flat-25", version: "1.0" },
          },
        }),
      });
      assert.strictEqual(initFlat.status, 200);
      const flatSessionId = initFlat.headers.get("mcp-session-id")!;
      assert.ok(flatSessionId);
      assert.strictEqual(dualEra.sessionPool.getSession(flatSessionId)?.exposure, "flat");
      await initFlat.text();

      await fetch(`${server.url}/mcp/flat`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Mcp-Session-Id": flatSessionId,
        },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      });

      // 2. Initialize 2025 gateway session on /mcp/gateway
      const initGw = await fetch(`${server.url}/mcp/gateway`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "gw-25", version: "1.0" },
          },
        }),
      });
      assert.strictEqual(initGw.status, 200);
      const gwSessionId = initGw.headers.get("mcp-session-id")!;
      assert.ok(gwSessionId);
      assert.strictEqual(dualEra.sessionPool.getSession(gwSessionId)?.exposure, "gateway");
      await initGw.text();

      await fetch(`${server.url}/mcp/gateway`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Mcp-Session-Id": gwSessionId,
        },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      });

      // 3. Verify /mcp/flat exposes action tools while /mcp/gateway exposes the 4 meta-tools
      const flatList = await parseMcpHttpResponse(
        await fetch(`${server.url}/mcp/flat`, {
          method: "POST",
          headers: {
            ...authHeaders,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "Mcp-Session-Id": flatSessionId,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
        })
      );
      assert.deepStrictEqual(
        flatList.result.tools.map((t: any) => t.name),
        ["alpha"]
      );

      const gwList = await parseMcpHttpResponse(
        await fetch(`${server.url}/mcp/gateway`, {
          method: "POST",
          headers: {
            ...authHeaders,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "Mcp-Session-Id": gwSessionId,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
        })
      );
      assert.deepStrictEqual(
        gwList.result.tools.map((t: any) => t.name).sort(),
        ["describe_action", "read_playbook", "run_action", "search_actions"]
      );

      // 4. Cross-exposure Mcp-Session-Id reuse strictly returns 403; unknown returns 404
      const flatOnGw = await fetch(`${server.url}/mcp/gateway`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Mcp-Session-Id": flatSessionId,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
      });
      assert.strictEqual(flatOnGw.status, 403);

      const gwOnFlat = await fetch(`${server.url}/mcp/flat`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Mcp-Session-Id": gwSessionId,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
      });
      assert.strictEqual(gwOnFlat.status, 403);

      // Gateway session sent to default /mcp (defaultExposure="flat") is also cross-exposure -> 403
      const gwOnDefault = await fetch(`${server.url}/mcp`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Mcp-Session-Id": gwSessionId,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
      });
      assert.strictEqual(gwOnDefault.status, 403);

      // Unknown session ID returns 404
      const unknownSess = await fetch(`${server.url}/mcp/gateway`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Mcp-Session-Id": "does-not-exist",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
      });
      assert.strictEqual(unknownSess.status, 404);

      // 5. Open SSE streams for both 2025 (flat + gateway) and 2026 (flat + gateway) clients
      const sseFlat25Ac = new AbortController();
      const sseFlat25 = new SseStreamCollector(
        await fetch(`${server.url}/mcp/flat`, {
          method: "GET",
          headers: { ...authHeaders, Accept: "text/event-stream", "Mcp-Session-Id": flatSessionId },
          signal: sseFlat25Ac.signal,
        }),
        sseFlat25Ac
      );

      const sseGw25Ac = new AbortController();
      const sseGw25 = new SseStreamCollector(
        await fetch(`${server.url}/mcp/gateway`, {
          method: "GET",
          headers: { ...authHeaders, Accept: "text/event-stream", "Mcp-Session-Id": gwSessionId },
          signal: sseGw25Ac.signal,
        }),
        sseGw25Ac
      );

      const openModernListen = async (path: string, id: string) => {
        const ac = new AbortController();
        const res = await fetch(`${server.url}${path}`, {
          method: "POST",
          headers: {
            ...authHeaders,
            "Content-Type": "application/json",
            Accept: "text/event-stream, application/json",
            "MCP-Protocol-Version": "2026-07-28",
            "Mcp-Method": "subscriptions/listen",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "subscriptions/listen",
            params: {
              _meta: {
                [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
                [CLIENT_CAPABILITIES_META_KEY]: {},
              },
              notifications: {
                toolsListChanged: true,
                resourcesListChanged: true,
                promptsListChanged: true,
              },
            },
          }),
          signal: ac.signal,
        });
        assert.strictEqual(res.status, 200);
        const collector = new SseStreamCollector(res, ac);
        await collector.waitFor((msgs) =>
          msgs.some((m) => m.method === "notifications/subscriptions/acknowledged")
        );
        return collector;
      };

      const sseFlat26 = await openModernListen("/mcp/flat", "sub-flat-26");
      const sseGw26 = await openModernListen("/mcp/gateway", "sub-gw-26");

      try {
        // 6. Mutate catalog and publish via single shared bus -> all flat & gateway clients receive list_changed
        actions = [
          ...actions,
          {
            id: "combo.pkg/beta",
            packageId: "combo.pkg",
            description: "Beta v1",
          },
        ];
        playbooks = [
          ...playbooks,
          { id: "guide.two", packageId: "combo.pkg", description: "Guide v2" },
        ];

        dualEra.notify.toolsChanged();
        dualEra.notify.resourcesChanged();
        dualEra.notify.promptsChanged();

        await sseFlat25.waitFor(
          (msgs) =>
            msgs.some((m) => m.method === "notifications/tools/list_changed") &&
            msgs.some((m) => m.method === "notifications/resources/list_changed") &&
            msgs.some((m) => m.method === "notifications/prompts/list_changed")
        );
        await sseGw25.waitFor(
          (msgs) =>
            msgs.some((m) => m.method === "notifications/resources/list_changed") &&
            msgs.some((m) => m.method === "notifications/prompts/list_changed")
        );
        await sseFlat26.waitFor(
          (msgs) =>
            msgs.some((m) => m.method === "notifications/tools/list_changed") &&
            msgs.some((m) => m.method === "notifications/resources/list_changed") &&
            msgs.some((m) => m.method === "notifications/prompts/list_changed")
        );
        await sseGw26.waitFor(
          (msgs) =>
            msgs.some((m) => m.method === "notifications/tools/list_changed") &&
            msgs.some((m) => m.method === "notifications/resources/list_changed") &&
            msgs.some((m) => m.method === "notifications/prompts/list_changed")
        );

        // Verify gateway search_actions immediately sees newly added beta action
        const gwSearch = await parseMcpHttpResponse(
          await fetch(`${server.url}/mcp/gateway`, {
            method: "POST",
            headers: {
              ...authHeaders,
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
              "Mcp-Session-Id": gwSessionId,
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 9,
              method: "tools/call",
              params: { name: "search_actions", arguments: { query: "beta" } },
            }),
          })
        );
        assert.strictEqual(gwSearch.result?.isError, undefined);
        assert.ok(
          gwSearch.result?.structuredContent?.actions?.some(
            (a: any) => a.action === "combo.pkg/beta"
          )
        );
      } finally {
        await sseFlat25.close();
        await sseGw25.close();
        await sseFlat26.close();
        await sseGw26.close();
      }
    } finally {
      await dualEra.close();
      await server.stop();
    }
  });

  it("enforces strict cross-view Mcp-Session-Id isolation (403) in multi-view startActionDockServer", async () => {
    const pkgA = await createPackageRuntime({
      projectConfig: {
        id: "pkg.a",
        name: "Pkg A",
        version: "1.0.0",
        actions: {
          read: { entry: "", description: "public read" },
          secret: { entry: "", description: "private secret" },
        },
      },
      actions: {
        read: defineAction({ run: () => ({ ok: "read" }) }),
        secret: defineAction({ run: () => ({ ok: "secret" }) }),
      },
      inMemory: true,
    });

    const host = await createActionDockHost({
      packages: [pkgA],
      autoLoadCurrentProject: false,
      inMemory: true,
    });

    const viewPolicies = new Map<string, { packageAllowlist?: string[]; actionAllowlist?: string[] }>();
    const dualEra = createDualEraMcpHttpHandler({
      serverFactory: ({ viewName, era }) => {
        const policy = viewPolicies.get(viewName) ?? {};
        return createActionDockMcpServer({
          service: host,
          packageAllowlist: policy.packageAllowlist,
          actionAllowlist: policy.actionAllowlist,
          protocolEra: era,
        });
      },
      keepAliveMs: 0,
    });

    const server = await startActionDockServer({
      service: host,
      hostname: "127.0.0.1",
      port: 0,
      token: "root-tok",
      packageAllowlist: ["*"],
      views: {
        public: {
          token: "pub-tok",
          actionAllowlist: ["pkg.a/read"],
        },
        private: {
          token: "priv-tok",
          packageAllowlist: ["*"],
        },
      },
      mcpHandlerFactory: (policy) => {
        const viewName = policy.viewName ?? "default";
        viewPolicies.set(viewName, {
          packageAllowlist: policy.packageAllowlist,
          actionAllowlist: policy.actionAllowlist,
        });
        return (req, ctx) =>
          dualEra.fetch(req, { ...ctx, viewName: ctx?.viewName ?? viewName });
      },
    });

    try {
      // Private view initializes a stateful 2025 session
      const privInit = await fetch(`${server.url}/mcp`, {
        method: "POST",
        headers: {
          Authorization: "Bearer priv-tok",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "priv-client", version: "1.0" },
          },
        }),
      });
      assert.strictEqual(privInit.status, 200);
      const privSessionId = privInit.headers.get("mcp-session-id")!;
      assert.ok(privSessionId);
      await privInit.text();

      // Public view attempting to hijack private Mcp-Session-Id via POST/GET/DELETE MUST be rejected with 403
      const hijackPost = await fetch(`${server.url}/mcp`, {
        method: "POST",
        headers: {
          Authorization: "Bearer pub-tok",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Mcp-Session-Id": privSessionId,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      });
      assert.strictEqual(hijackPost.status, 403);

      const hijackGet = await fetch(`${server.url}/mcp`, {
        method: "GET",
        headers: {
          Authorization: "Bearer pub-tok",
          Accept: "text/event-stream",
          "Mcp-Session-Id": privSessionId,
        },
      });
      assert.strictEqual(hijackGet.status, 403);

      const hijackDelete = await fetch(`${server.url}/mcp`, {
        method: "DELETE",
        headers: {
          Authorization: "Bearer pub-tok",
          "Mcp-Session-Id": privSessionId,
        },
      });
      assert.strictEqual(hijackDelete.status, 403);

      // Private view can still use its own session cleanly
      const privList = await parseMcpHttpResponse(
        await fetch(`${server.url}/mcp`, {
          method: "POST",
          headers: {
            Authorization: "Bearer priv-tok",
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "Mcp-Session-Id": privSessionId,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
        })
      );
      assert.deepStrictEqual(
        privList.result.tools.map((t: any) => t.name).sort(),
        ["read", "secret"]
      );
    } finally {
      await dualEra.close();
      await server.stop();
    }
  });

  it("enforces idle timeout eviction and maxSessions cap in LegacyMcpSessionPool", async () => {
    let fakeNow = 1_000_000;
    const bus = new InMemoryServerEventBus();
    const service = await createActionDock({
      runtimeOptions: {
        projectConfig: {
          id: "cap.pkg",
          name: "Cap Pkg",
          version: "1.0.0",
          actions: { ping: { entry: "", description: "ping" } },
        },
        actions: { ping: defineAction({ run: () => ({ ok: true }) }) },
        inMemory: true,
      },
    });

    const pool = new LegacyMcpSessionPool({
      serverFactory: () =>
        createActionDockMcpServer({
          service,
          packageAllowlist: ["*"],
          protocolEra: "legacy",
        }),
      bus,
      idleTimeoutMs: 30 * 60 * 1000,
      maxSessions: 2,
      keepAliveMs: 0,
      cleanupIntervalMs: 60_000,
      now: () => fakeNow,
    });

    const makeInitReq = () => {
      const body = {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "cap-client", version: "1.0" },
        },
      };
      const req = new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify(body),
      });
      return { req, body };
    };

    try {
      const i1 = makeInitReq();
      const r1 = await pool.handleRequest(i1.req, { viewName: "default", parsedBody: i1.body });
      assert.strictEqual(r1.status, 200);
      const s1 = r1.headers.get("mcp-session-id")!;

      const i2 = makeInitReq();
      const r2 = await pool.handleRequest(i2.req, { viewName: "default", parsedBody: i2.body });
      assert.strictEqual(r2.status, 200);
      const s2 = r2.headers.get("mcp-session-id")!;

      // 3rd concurrent session exceeds maxSessions=2 -> 503
      const i3 = makeInitReq();
      const r3 = await pool.handleRequest(i3.req, { viewName: "default", parsedBody: i3.body });
      assert.strictEqual(r3.status, 503);
      assert.strictEqual(pool.size, 2);

      // Advance clock past 30 min idle timeout -> s1 & s2 expire, allowing new session
      fakeNow += 30 * 60 * 1000 + 1;
      const staleReq = await pool.handleRequest(
        new Request("http://127.0.0.1/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "Mcp-Session-Id": s1,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
        }),
        { viewName: "default", parsedBody: { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} } }
      );
      assert.strictEqual(staleReq.status, 404);

      const i4 = makeInitReq();
      const r4 = await pool.handleRequest(i4.req, { viewName: "default", parsedBody: i4.body });
      assert.strictEqual(r4.status, 200);
      assert.strictEqual(pool.getSession(s2), undefined);
      assert.strictEqual(pool.size, 1);
    } finally {
      await pool.close();
      await service.close();
    }
  });
});
