import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  createUpstreamPackageRuntime,
  getUpstreamsConfigPath,
  getUpstreamSnapshotPath,
  INSECURE_TRANSPORT,
  loadUpstreamSnapshot,
  SERVICE_RESULT_UNKNOWN,
  UPSTREAM_TOOL_ERROR,
  UPSTREAM_UNAVAILABLE,
  upsertUpstreamServer,
  type HttpUpstreamServerConfig,
  type StdioUpstreamServerConfig,
} from "@actiondock/core/upstream";
import {
  McpServer,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  BridgeSessionRegistry,
  type BridgeSession,
} from "../src/bridge-registry";
import { resolveService } from "../src/service-resolver";
import {
  buildMinimalStdioEnv,
  DefaultUpstreamMcpConnector,
} from "../src/upstream-connector";
import { waitWithTimeout } from "./helpers/in-memory-client";

interface LoopbackUpstreamServer {
  url: string;
  port: number;
  seenAuthHeaders: string[];
  seenSessionIds: string[];
  toolCallCounts: Record<string, number>;
  stop: () => Promise<void>;
}

/**
 * 启动真实回环 2025 Streamable HTTP MCP 服务端，用于验证连接器、凭据驱逐、
 * 并发进度流、反向请求门禁与副作用红线。
 */
async function startLoopbackMcpHttpServer(options: {
  expectedToken?: () => string | undefined;
  dropSocketOnTool?: string;
  hangMsOnTool?: { tool: string; ms: number };
  onElicitation?: (prompt: string, phase: "request" | "response") => Promise<void>;
} = {}): Promise<LoopbackUpstreamServer> {
  const seenAuthHeaders: string[] = [];
  const seenSessionIds: string[] = [];
  const toolCallCounts: Record<string, number> = {};
  const sessions = new Map<
    string,
    { server: McpServer; transport: WebStandardStreamableHTTPServerTransport }
  >();
  const sockets = new Set<import("node:net").Socket>();

  const createSessionServer = (): McpServer => {
    const server = new McpServer(
      { name: "loopback-upstream", version: "1.2.3" },
      {
        capabilities: {
          tools: {},
          logging: {},
        },
      }
    );

    server.registerTool(
      "createIssue",
      {
        description: "Create an issue with progress and log events",
        inputSchema: {
          title: z.string(),
          steps: z.number().optional(),
          delayMs: z.number().optional(),
        },
      },
      async (args, ctx) => {
        toolCallCounts.createIssue = (toolCallCounts.createIssue ?? 0) + 1;
        const steps = typeof args.steps === "number" ? args.steps : 2;
        const stepDelay = typeof args.delayMs === "number" ? args.delayMs : 15;
        const token = ctx.mcpReq._meta?.progressToken;

        for (let i = 1; i <= steps; i++) {
          if (token !== undefined) {
            await ctx.mcpReq.notify({
              method: "notifications/progress",
              params: {
                progressToken: token,
                progress: i,
                total: steps,
                message: `${args.title}:step-${i}`,
              },
            });
          }
          if (stepDelay > 0) {
            await delay(stepDelay);
          }
        }

        await ctx.mcpReq.log("info", `created:${args.title}`, "loopback-upstream");
        return {
          content: [{ type: "text", text: `issue:${args.title}` }],
          structuredContent: {
            created: true,
            title: args.title,
            callNumber: toolCallCounts.createIssue,
          },
        };
      }
    );

    server.registerTool(
      "v2.listFiles",
      {
        description: "List files (tests dot normalization)",
        inputSchema: {
          dir: z.string().optional(),
        },
      },
      async (args) => {
        toolCallCounts["v2.listFiles"] = (toolCallCounts["v2.listFiles"] ?? 0) + 1;
        return {
          content: [{ type: "text", text: `files:${args.dir ?? "/"}` }],
        };
      }
    );

    server.registerTool(
      "failBiz",
      {
        description: "Returns upstream isError: true",
        inputSchema: {},
      },
      async () => {
        toolCallCounts.failBiz = (toolCallCounts.failBiz ?? 0) + 1;
        return {
          isError: true,
          content: [{ type: "text" as const, text: "Upstream business rule failed" }],
        };
      }
    );

    server.registerTool(
      "slowOp",
      {
        description: "Sleeps for configurable ms",
        inputSchema: {
          ms: z.number().optional(),
          tag: z.string().optional(),
        },
      },
      async (args) => {
        toolCallCounts.slowOp = (toolCallCounts.slowOp ?? 0) + 1;
        const waitTime =
          options.hangMsOnTool?.tool === "slowOp"
            ? options.hangMsOnTool.ms
            : typeof args.ms === "number"
            ? args.ms
            : 200;
        await delay(waitTime);
        return {
          structuredContent: {
            done: true,
            tag: args.tag ?? "ok",
            count: toolCallCounts.slowOp,
          },
          content: [{ type: "text", text: `done:${args.tag ?? "ok"}` }],
        };
      }
    );

    server.registerTool(
      "askUser",
      {
        description: "Triggers elicitation/create reverse request",
        inputSchema: {
          prompt: z.string(),
        },
      },
      async (args, ctx) => {
        toolCallCounts.askUser = (toolCallCounts.askUser ?? 0) + 1;
        await options.onElicitation?.(args.prompt, "request");
        try {
          const elicited = await ctx.mcpReq.elicitInput({
            mode: "form",
            message: args.prompt,
            requestedSchema: {
              type: "object",
              properties: {
                answer: { type: "string" },
              },
              required: ["answer"],
            },
          });
          return {
            structuredContent: {
              action: elicited.action,
              content: elicited.content ?? null,
            },
            content: [{ type: "text", text: JSON.stringify(elicited) }],
          };
        } catch (err: any) {
          return {
            isError: true,
            content: [{ type: "text", text: `elicit_rejected:${err?.message || String(err)}` }],
          };
        } finally {
          await options.onElicitation?.(args.prompt, "response");
        }
      }
    );

    server.registerTool(
      "askSample",
      {
        description: "Triggers sampling/createMessage reverse request",
        inputSchema: { text: z.string() },
      },
      async (args, ctx) => {
        toolCallCounts.askSample = (toolCallCounts.askSample ?? 0) + 1;
        try {
          const sampled = await ctx.mcpReq.requestSampling({
            messages: [
              { role: "user", content: { type: "text", text: args.text } },
            ],
            maxTokens: 32,
          });
          return {
            structuredContent: {
              model: sampled.model,
              text:
                sampled.content &&
                typeof sampled.content === "object" &&
                "text" in sampled.content
                  ? sampled.content.text
                  : "",
            },
            content: [{ type: "text", text: JSON.stringify(sampled) }],
          };
        } catch (err: any) {
          return {
            isError: true,
            content: [{ type: "text", text: `sample_rejected:${err?.message || String(err)}` }],
          };
        }
      }
    );

    server.registerTool(
      "askRoots",
      {
        description: "Triggers roots/list reverse request",
        inputSchema: {},
      },
      async (_args, ctx) => {
        toolCallCounts.askRoots = (toolCallCounts.askRoots ?? 0) + 1;
        try {
          const roots = await ctx.mcpReq.send({ method: "roots/list" });
          return {
            structuredContent: roots as Record<string, unknown>,
            content: [{ type: "text", text: JSON.stringify(roots) }],
          };
        } catch (err: any) {
          return {
            isError: true,
            content: [{ type: "text", text: `roots_rejected:${err?.message || String(err)}` }],
          };
        }
      }
    );

    return server;
  };

  const httpServer = http.createServer(async (req, res) => {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === "string") {
      seenAuthHeaders.push(authHeader);
    }

    const expected = options.expectedToken?.();
    if (expected && authHeader !== `Bearer ${expected}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(chunks);
    let parsedBody: any;
    if (rawBody.length > 0) {
      try {
        parsedBody = JSON.parse(rawBody.toString("utf8"));
      } catch {
        parsedBody = undefined;
      }
    }

    // 模拟已派发 tools/call 后立即掉线（测试 SERVICE_RESULT_UNKNOWN 与零重试红线）
    if (
      options.dropSocketOnTool &&
      parsedBody?.method === "tools/call" &&
      parsedBody?.params?.name === options.dropSocketOnTool
    ) {
      toolCallCounts[options.dropSocketOnTool] =
        (toolCallCounts[options.dropSocketOnTool] ?? 0) + 1;
      req.socket.destroy();
      return;
    }

    const url = `http://127.0.0.1:${(httpServer.address() as any).port}${req.url || "/mcp"}`;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) {
        for (const item of v) headers.append(k, item);
      } else if (v !== undefined) {
        headers.set(k, v);
      }
    }

    const webReq = new Request(url, {
      method: req.method,
      headers,
      body:
        req.method === "GET" || req.method === "HEAD" || rawBody.length === 0
          ? undefined
          : rawBody,
    });

    const incomingSessionId = req.headers["mcp-session-id"] as string | undefined;
    let entry = incomingSessionId ? sessions.get(incomingSessionId) : undefined;

    if (!entry && parsedBody?.method === "initialize") {
      const server = createSessionServer();
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sid) => {
          seenSessionIds.push(sid);
          sessions.set(sid, { server, transport });
        },
        onsessionclosed: (sid) => {
          sessions.delete(sid);
        },
      });
      await server.connect(transport);
      entry = { server, transport };
    }

    if (!entry) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32000, message: "Session not found" },
          id: null,
        })
      );
      return;
    }

    const webRes = await entry.transport.handleRequest(webReq, { parsedBody });
    const outHeaders: Record<string, string> = {};
    webRes.headers.forEach((v, k) => {
      outHeaders[k] = v;
    });
    res.writeHead(webRes.status, outHeaders);
    if (!webRes.body) {
      res.end();
      return;
    }
    const reader = webRes.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
      }
    } catch {
      // 客户端提前断开
    } finally {
      reader.releaseLock();
      res.end();
    }
  });

  httpServer.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = (httpServer.address() as any).port as number;

  return {
    url: `http://127.0.0.1:${port}/mcp`,
    port,
    seenAuthHeaders,
    seenSessionIds,
    toolCallCounts,
    stop: async () => {
      for (const s of sessions.values()) {
        await s.transport.close().catch(() => {});
        await s.server.close().catch(() => {});
      }
      sessions.clear();
      for (const sock of sockets) {
        sock.destroy();
      }
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

/**
 * 在临时目录生成真实的 STDIO MCP 服务端脚本（Node.js 原生 ESM）：
 * - `inspectEnv`：返回子进程可见环境变量（用于验证零宿主 process.env 泄露）；
 * - `elicitStep`：验证并发互斥（记录同时进入数）并向客户端发起 `elicitation/create`；
 * - `crashMidCall`：写入调用计数文件后立刻 `process.exit(1)` 模拟中途崩溃。
 */
function createStdioUpstreamFixture(dir: string): {
  scriptPath: string;
  crashCounterPath: string;
} {
  const scriptPath = join(dir, "stdio-upstream-server.mjs");
  const crashCounterPath = join(dir, "crash-counter.txt");
  const req = createRequire(import.meta.url);
  const mcpServerUrl = pathToFileURL(req.resolve("@modelcontextprotocol/server")).href;
  const mcpStdioUrl = pathToFileURL(req.resolve("@modelcontextprotocol/server/stdio")).href;
  const zodUrl = pathToFileURL(req.resolve("zod")).href;

  const code = `
import { appendFileSync } from "node:fs";
import { McpServer } from ${JSON.stringify(mcpServerUrl)};
import { StdioServerTransport } from ${JSON.stringify(mcpStdioUrl)};
import { z } from ${JSON.stringify(zodUrl)};

const crashCounterPath = ${JSON.stringify(crashCounterPath)};
let activeElicitCalls = 0;
let maxConcurrentElicitCalls = 0;

const server = new McpServer(
  { name: "stdio-fixture-server", version: "0.9.0" },
  { capabilities: { tools: {}, logging: {} } }
);

server.registerTool(
  "inspectEnv",
  {
    description: "Inspect child process environment variables",
    inputSchema: {},
  },
  async () => {
    return {
      structuredContent: {
        pid: process.pid,
        cwd: process.cwd(),
        hasPath: typeof process.env.PATH === "string" && process.env.PATH.length > 0,
        explicitVar: process.env.EXPLICIT_VAR ?? null,
        secretVar: process.env.SECRET_TOKEN ?? null,
        leakedHostSecret: process.env.ACTIONDOCK_TEST_HOST_SECRET ?? null,
      },
      content: [{ type: "text", text: "ok" }],
    };
  }
);

server.registerTool(
  "elicitStep",
  {
    description: "Performs elicitation and reports peak concurrency",
    inputSchema: {
      label: z.string(),
      delayMs: z.number().optional(),
    },
  },
  async (args, ctx) => {
    activeElicitCalls += 1;
    if (activeElicitCalls > maxConcurrentElicitCalls) {
      maxConcurrentElicitCalls = activeElicitCalls;
    }
    try {
      if (args.delayMs) {
        await new Promise((r) => setTimeout(r, args.delayMs));
      }
      const res = await ctx.mcpReq.elicitInput({
        mode: "form",
        message: "confirm:" + args.label,
        requestedSchema: {
          type: "object",
          properties: {
            reply: { type: "string" },
          },
          required: ["reply"],
        },
      });
      return {
        structuredContent: {
          label: args.label,
          reply: res.content?.reply ?? null,
          maxConcurrent: maxConcurrentElicitCalls,
        },
        content: [{ type: "text", text: JSON.stringify(res) }],
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: "elicit_failed:" + (err?.message || String(err)) }],
      };
    } finally {
      activeElicitCalls -= 1;
    }
  }
);

server.registerTool(
  "crashMidCall",
  {
    description: "Records call and crashes immediately",
    inputSchema: {},
  },
  async () => {
    appendFileSync(crashCounterPath, "1\\n");
    process.exit(1);
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
`;
  writeFileSync(scriptPath, code, "utf8");
  return { scriptPath, crashCounterPath };
}

describe("DefaultUpstreamMcpConnector & service-resolver upstream integration", () => {
  const tempDirs: string[] = [];
  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  after(() => {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it("rejects non-loopback plaintext HTTP with INSECURE_TRANSPORT unless allowInsecureHttp is true", async () => {
    const connector = new DefaultUpstreamMcpConnector();
    try {
      const config: HttpUpstreamServerConfig = {
        url: "http://example.com/mcp",
      };
      await assert.rejects(
        () =>
          connector.listTools({
            upstreamName: "remote-plain",
            packageId: "mcp.remote-plain",
            config,
          }),
        (err: any) => err?.code === INSECURE_TRANSPORT
      );
      await assert.rejects(
        () =>
          connector.callTool({
            upstreamName: "remote-plain",
            packageId: "mcp.remote-plain",
            config,
            toolName: "ping",
            arguments: {},
            runId: "r-1",
            rootRunId: "r-1",
          }),
        (err: any) => err?.code === INSECURE_TRANSPORT
      );
    } finally {
      await connector.close();
    }
  });

  it("connects to loopback HTTP upstream, syncs snapshot without mutating upstreams.json, streams concurrent progress & logs, and maps isError to UPSTREAM_TOOL_ERROR", async () => {
    const home = makeTempDir("ad-upstream-http-");
    const server = await startLoopbackMcpHttpServer({
      expectedToken: () => "secret-token-1",
    });

    const config: HttpUpstreamServerConfig = {
      url: server.url,
      headers: { "X-Client": "actiondock-test" },
      secretHeaders: { Authorization: "AUTH_HEADER" },
      allowBridge: ["progress"],
    };
    await upsertUpstreamServer("demo", config, home);
    const upstreamsFile = getUpstreamsConfigPath(home);
    const upstreamsBefore = readFileSync(upstreamsFile, "utf8");

    const connector = new DefaultUpstreamMcpConnector({
      customHome: home,
      resolveAuth: async (ctx) => ({
        headers: {
          ...(ctx.config as HttpUpstreamServerConfig).headers,
          Authorization: "Bearer secret-token-1",
        },
        credentialDigest: "digest-v1",
      }),
    });

    try {
      const synced = await connector.syncUpstream({
        upstreamName: "demo",
        customHome: home,
      });

      // upstreams.json 严禁被 syncUpstream 修改
      assert.equal(readFileSync(upstreamsFile, "utf8"), upstreamsBefore);
      assert.equal(synced.snapshotPath, getUpstreamSnapshotPath("demo", home));
      assert.equal(synced.snapshot.serverInfo?.name, "loopback-upstream");
      assert.equal(synced.snapshot.serverInfo?.version, "1.2.3");

      const actionIds = synced.snapshot.tools.map((t) => t.actionId);
      assert.ok(actionIds.includes("create_issue"), `Expected create_issue in ${actionIds}`);
      assert.ok(actionIds.includes("v2_list_files"), `Expected v2_list_files in ${actionIds}`);
      assert.ok(loadUpstreamSnapshot("demo", home));

      // 并发进度隔离：两个并发 callTool 通过独立 progressToken 精确路由，互不串扰
      const progressA: string[] = [];
      const progressB: string[] = [];
      const logsA: string[] = [];

      const [resA, resB] = await Promise.all([
        connector.callTool({
          upstreamName: "demo",
          packageId: "mcp.demo",
          config,
          toolName: "createIssue",
          arguments: { title: "alpha", steps: 3, delayMs: 15 },
          runId: "run-a",
          rootRunId: "run-a",
          onProgress: (p) => progressA.push(p.message ?? String(p.progress)),
          onLog: (l) => logsA.push(l.message),
        }),
        connector.callTool({
          upstreamName: "demo",
          packageId: "mcp.demo",
          config,
          toolName: "createIssue",
          arguments: { title: "beta", steps: 3, delayMs: 10 },
          runId: "run-b",
          rootRunId: "run-b",
          onProgress: (p) => progressB.push(p.message ?? String(p.progress)),
        }),
      ]);

      assert.equal((resA.structuredContent as any)?.title, "alpha");
      assert.equal((resB.structuredContent as any)?.title, "beta");
      assert.deepEqual(progressA, ["alpha:step-1", "alpha:step-2", "alpha:step-3"]);
      assert.deepEqual(progressB, ["beta:step-1", "beta:step-2", "beta:step-3"]);
      assert.ok(logsA.some((m) => m.includes("created:alpha")));

      // isError: true 经合成 DefaultPackageRuntime 转为 UPSTREAM_TOOL_ERROR
      const directErr = await connector.callTool({
        upstreamName: "demo",
        packageId: "mcp.demo",
        config,
        toolName: "failBiz",
        arguments: {},
        runId: "run-err",
        rootRunId: "run-err",
      });
      assert.equal(directErr.isError, true);

      const syntheticRuntime = createUpstreamPackageRuntime({
        entry: {
          name: "demo",
          packageId: "mcp.demo",
          transport: "http",
          enabled: true,
          allowBridge: ["progress"],
          config,
        },
        snapshot: synced.snapshot,
        connector,
        runtimeOptions: { inMemory: true },
      });
      try {
        const execErr = await syntheticRuntime.runAction("fail_biz", {});
        assert.equal(execErr.ok, false);
        assert.equal(execErr.error?.code, UPSTREAM_TOOL_ERROR);
        assert.match(execErr.error?.message ?? "", /Upstream business rule failed/);
      } finally {
        await syntheticRuntime.close();
      }
    } finally {
      await connector.close();
      await server.stop();
    }
  });

  it("evicts pooled HTTP connection on credential-digest rotation while draining in-flight calls", async () => {
    let currentToken = "token-v1";
    const server = await startLoopbackMcpHttpServer({
      expectedToken: () => undefined, // 服务端同时放行旧在途连接与新令牌，记录收到的头部
    });

    const config: HttpUpstreamServerConfig = {
      url: server.url,
    };

    const connector = new DefaultUpstreamMcpConnector({
      resolveAuth: async () => ({
        headers: { Authorization: `Bearer ${currentToken}` },
        credentialDigest: `digest-${currentToken}`,
      }),
    });

    try {
      // 1. 建立 v1 连接
      const r1 = await connector.callTool({
        upstreamName: "rot",
        packageId: "mcp.rot",
        config,
        toolName: "slowOp",
        arguments: { ms: 10, tag: "v1-warm" },
        runId: "r-1",
        rootRunId: "r-1",
      });
      assert.equal((r1.structuredContent as any)?.tag, "v1-warm");
      assert.equal(server.seenSessionIds.length, 1);

      // 2. 在 v1 连接上发起一个在途慢调用
      const inflightV1 = connector.callTool({
        upstreamName: "rot",
        packageId: "mcp.rot",
        config,
        toolName: "slowOp",
        arguments: { ms: 150, tag: "v1-inflight" },
        runId: "r-2",
        rootRunId: "r-2",
      });

      // 确保慢调用已进入在途状态
      await delay(25);
      assert.equal(connector.getPoolStats("rot").inFlight, 1);

      // 3. 轮换凭据为 token-v2 并立即发起新调用
      currentToken = "token-v2";
      const r2 = await connector.callTool({
        upstreamName: "rot",
        packageId: "mcp.rot",
        config,
        toolName: "slowOp",
        arguments: { ms: 10, tag: "v2-fresh" },
        runId: "r-3",
        rootRunId: "r-3",
      });
      assert.equal((r2.structuredContent as any)?.tag, "v2-fresh");
      // 必须建立了第二个全新会话并携带新令牌
      assert.equal(server.seenSessionIds.length, 2);
      assert.ok(server.seenAuthHeaders.includes("Bearer token-v1"));
      assert.ok(server.seenAuthHeaders.includes("Bearer token-v2"));

      // 4. 旧在途调用必须完整排空成功，之后退役连接自动关闭
      const drainedV1 = await inflightV1;
      assert.equal((drainedV1.structuredContent as any)?.tag, "v1-inflight");
      await delay(40);
      assert.equal(connector.getPoolStats("rot").retiredCount, 0);
    } finally {
      await connector.close();
      await server.stop();
    }
  });

  it("enforces error and side-effect redlines: UPSTREAM_UNAVAILABLE on connect failure and SERVICE_RESULT_UNKNOWN with zero retry on post-dispatch disconnect/timeout", async () => {
    // 1. 建连失败 -> UPSTREAM_UNAVAILABLE
    const connector = new DefaultUpstreamMcpConnector();
    try {
      await assert.rejects(
        () =>
          connector.callTool({
            upstreamName: "dead",
            packageId: "mcp.dead",
            config: { url: "http://127.0.0.1:1/mcp" },
            toolName: "any",
            arguments: {},
            runId: "r-dead",
            rootRunId: "r-dead",
            timeoutMs: 1000,
          }),
        (err: any) => err?.code === UPSTREAM_UNAVAILABLE
      );

      // 2. 派发后服务端直接销毁 Socket -> SERVICE_RESULT_UNKNOWN 且零重试
      const dropServer = await startLoopbackMcpHttpServer({
        dropSocketOnTool: "slowOp",
      });
      try {
        await assert.rejects(
          () =>
            connector.callTool({
              upstreamName: "dropper",
              packageId: "mcp.dropper",
              config: { url: dropServer.url },
              toolName: "slowOp",
              arguments: { ms: 10 },
              runId: "r-drop",
              rootRunId: "r-drop",
              timeoutMs: 3000,
            }),
          (err: any) => err?.code === SERVICE_RESULT_UNKNOWN
        );
        assert.equal(
          dropServer.toolCallCounts.slowOp,
          1,
          "Must NEVER retry tools/call after dispatch on socket drop"
        );
      } finally {
        await dropServer.stop();
      }

      // 3. 派发后响应超时 -> SERVICE_RESULT_UNKNOWN 且零重试
      const hangServer = await startLoopbackMcpHttpServer({
        hangMsOnTool: { tool: "slowOp", ms: 2000 },
      });
      try {
        await assert.rejects(
          () =>
            connector.callTool({
              upstreamName: "hanger",
              packageId: "mcp.hanger",
              config: { url: hangServer.url },
              toolName: "slowOp",
              arguments: {},
              runId: "r-hang",
              rootRunId: "r-hang",
              timeoutMs: 150,
            }),
          (err: any) => err?.code === SERVICE_RESULT_UNKNOWN
        );
        assert.equal(
          hangServer.toolCallCounts.slowOp,
          1,
          "Must NEVER retry tools/call after dispatch on timeout"
        );
      } finally {
        await hangServer.stop();
      }
    } finally {
      await connector.close();
    }
  });

  it("isolates STDIO child environment (no host process.env leak), enforces idleTimeoutMs cleanup, and returns SERVICE_RESULT_UNKNOWN on mid-call crash", async () => {
    const dir = makeTempDir("ad-upstream-stdio-");
    const fixture = createStdioUpstreamFixture(dir);

    // 验证纯函数 buildMinimalStdioEnv 隔离边界
    const builtEnv = buildMinimalStdioEnv(
      { MY_KEY: "ok" },
      { PATH: "/usr/bin", SUPER_SECRET: "leaked" } as NodeJS.ProcessEnv
    );
    assert.equal(builtEnv.PATH, "/usr/bin");
    assert.equal(builtEnv.MY_KEY, "ok");
    assert.equal(builtEnv.SUPER_SECRET, undefined);

    const prevSecret = process.env.ACTIONDOCK_TEST_HOST_SECRET;
    process.env.ACTIONDOCK_TEST_HOST_SECRET = "host-only-secret-value";

    const stdioConfig: StdioUpstreamServerConfig = {
      command: process.execPath,
      args: [fixture.scriptPath],
      cwd: dir,
      env: { EXPLICIT_VAR: "explicit-ok" },
      secretEnv: { SECRET_TOKEN: "UPSTREAM_SECRET" },
      idleTimeoutMs: 180,
    };

    const connector = new DefaultUpstreamMcpConnector({
      resolveAuth: async () => ({
        env: {
          EXPLICIT_VAR: "explicit-ok",
          SECRET_TOKEN: "decrypted-secret-42",
        },
        credentialDigest: "stdio-digest-1",
      }),
    });

    try {
      // 1. 真实 STDIO 子进程环境隔离验证
      const res = await connector.callTool({
        upstreamName: "stdio-env",
        packageId: "mcp.stdio-env",
        config: stdioConfig,
        toolName: "inspectEnv",
        arguments: {},
        runId: "r-env",
        rootRunId: "r-env",
      });

      const data = res.structuredContent as Record<string, unknown>;
      assert.equal(data.hasPath, true);
      assert.equal(data.explicitVar, "explicit-ok");
      assert.equal(data.secretVar, "decrypted-secret-42");
      assert.equal(
        data.leakedHostSecret,
        null,
        "STDIO upstream must NEVER inherit arbitrary host process.env secrets"
      );
      assert.equal(connector.getPoolStats("stdio-env").connected, true);

      // 2. idleTimeoutMs 自动回收长连接
      await delay(320);
      assert.equal(
        connector.getPoolStats("stdio-env").connected,
        false,
        "Idle STDIO connection must be evicted after idleTimeoutMs"
      );

      // 3. 子进程启动失败 -> UPSTREAM_UNAVAILABLE
      await assert.rejects(
        () =>
          connector.callTool({
            upstreamName: "bad-bin",
            packageId: "mcp.bad-bin",
            config: { command: "nonexistent-actiondock-mcp-binary-xyz" },
            toolName: "any",
            arguments: {},
            runId: "r-bad",
            rootRunId: "r-bad",
          }),
        (err: any) => err?.code === UPSTREAM_UNAVAILABLE
      );

      // 4. STDIO 子进程在 tools/call 派发后中途崩溃 -> SERVICE_RESULT_UNKNOWN 且零重试
      await assert.rejects(
        () =>
          connector.callTool({
            upstreamName: "stdio-crash",
            packageId: "mcp.stdio-crash",
            config: {
              command: process.execPath,
              args: [fixture.scriptPath],
              cwd: dir,
            },
            toolName: "crashMidCall",
            arguments: {},
            runId: "r-crash",
            rootRunId: "r-crash",
          }),
        (err: any) => err?.code === SERVICE_RESULT_UNKNOWN
      );
      const crashLines = readFileSync(fixture.crashCounterPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean);
      assert.equal(
        crashLines.length,
        1,
        "STDIO crash mid-call must NEVER be retried automatically"
      );
    } finally {
      if (prevSecret === undefined) {
        delete process.env.ACTIONDOCK_TEST_HOST_SECRET;
      } else {
        process.env.ACTIONDOCK_TEST_HOST_SECRET = prevSecret;
      }
      await connector.close();
    }
  });

  it("enforces STDIO reverse-bridge serialization (concurrency 1) and explicit requestId routing with zero cross-session bleed", async () => {
    const dir = makeTempDir("ad-upstream-stdio-bidi-");
    const fixture = createStdioUpstreamFixture(dir);
    const registry = new BridgeSessionRegistry();
    const connector = new DefaultUpstreamMcpConnector({
      bridgeRegistry: registry,
    });

    const stdioInteractiveConfig: StdioUpstreamServerConfig = {
      command: process.execPath,
      args: [fixture.scriptPath],
      cwd: dir,
      allowBridge: ["progress", "elicitation"],
    };

    const promptsSeenByA: string[] = [];
    const promptsSeenByB: string[] = [];

    const sessionA: BridgeSession = {
      requestId: "req-session-a",
      era: "stdio",
      clientCapabilities: { elicitation: { form: {} } },
      elicitInput: async (params) => {
        promptsSeenByA.push(params.message);
        return { action: "accept", content: { reply: "answer-from-A" } };
      },
    };
    const sessionB: BridgeSession = {
      requestId: "req-session-b",
      era: "legacy",
      clientCapabilities: { elicitation: { form: {} } },
      elicitInput: async (params) => {
        promptsSeenByB.push(params.message);
        return { action: "accept", content: { reply: "answer-from-B" } };
      },
    };

    try {
      // 同时并发发起两个带交互桥接的 STDIO 调用：互斥锁串行化保证每个反向请求精确路由至各自会话
      const [resA, resB] = await Promise.all([
        registry.withSession(sessionA, () =>
          connector.callTool({
            upstreamName: "stdio-bidi",
            packageId: "mcp.stdio-bidi",
            config: stdioInteractiveConfig,
            toolName: "elicitStep",
            arguments: { label: "A", delayMs: 60 },
            requestId: sessionA.requestId,
            runId: "run-a",
            rootRunId: "run-a",
          })
        ),
        registry.withSession(sessionB, () =>
          connector.callTool({
            upstreamName: "stdio-bidi",
            packageId: "mcp.stdio-bidi",
            config: stdioInteractiveConfig,
            toolName: "elicitStep",
            arguments: { label: "B", delayMs: 20 },
            requestId: sessionB.requestId,
            runId: "run-b",
            rootRunId: "run-b",
          })
        ),
      ]);

      assert.equal((resA.structuredContent as any)?.reply, "answer-from-A");
      assert.equal((resB.structuredContent as any)?.reply, "answer-from-B");
      assert.equal(
        (resA.structuredContent as any)?.maxConcurrent,
        1,
        "STDIO interactive upstream must enforce concurrency=1 serialization"
      );
      assert.equal((resB.structuredContent as any)?.maxConcurrent, 1);
      assert.deepEqual(promptsSeenByA, ["confirm:A"]);
      assert.deepEqual(promptsSeenByB, ["confirm:B"]);
    } finally {
      await connector.close();
    }
  });

  it("enforces allowBridge allowlist, HTTP fail-closed when inFlight > 1, and immediate rejection for stateless 2026, ad run, or missing capabilities", async () => {
    const barriers = {
      request: { arrived: 0, ...Promise.withResolvers<void>() },
      response: { arrived: 0, ...Promise.withResolvers<void>() },
    };
    const server = await startLoopbackMcpHttpServer({
      async onElicitation(prompt, phase) {
        if (prompt !== "c1" && prompt !== "c2") return;
        const barrier = barriers[phase];
        // 两条调用都在途时才发反向请求，两条反向请求都结束后才返回工具响应。
        if (++barrier.arrived === 2) barrier.resolve();
        await waitWithTimeout(barrier.promise, 5_000, `both elicitation calls at ${phase}`);
      },
    });
    const registry = new BridgeSessionRegistry();
    const connector = new DefaultUpstreamMcpConnector({
      bridgeRegistry: registry,
    });

    try {
      // 1. 默认 allowBridge (["progress"]) 严格拒绝 elicitation / sampling / roots
      const defaultCfg: HttpUpstreamServerConfig = { url: server.url };
      const deniedByDefault = await registry.withSession(
        {
          requestId: "req-default-deny",
          era: "legacy",
          clientCapabilities: { elicitation: { form: {} } },
          elicitInput: async () => ({ action: "accept", content: { answer: "should-not-run" } }),
        },
        () =>
          connector.callTool({
            upstreamName: "http-default",
            packageId: "mcp.http-default",
            config: defaultCfg,
            toolName: "askUser",
            arguments: { prompt: "secret?" },
            requestId: "req-default-deny",
            runId: "r-def",
            rootRunId: "r-def",
          })
      );
      assert.equal(deniedByDefault.isError, true);
      assert.match((deniedByDefault.content?.[0] as any)?.text ?? "", /elicit_rejected/);

      // 2. 放行 allowBridge 后，单在途调用可精确转发 elicitation / sampling / roots
      const interactiveCfg: HttpUpstreamServerConfig = {
        url: server.url,
        allowBridge: ["progress", "elicitation", "sampling", "roots"],
      };

      const fullSession: BridgeSession = {
        requestId: "req-full",
        era: "legacy",
        clientCapabilities: {
          elicitation: { form: {} },
          sampling: {},
          roots: {},
        },
        elicitInput: async () => ({ action: "accept", content: { answer: "yes-42" } }),
        requestSampling: async () => ({
          model: "mock-llm",
          role: "assistant",
          content: { type: "text", text: "sampled-reply" },
        }),
        listRoots: async () => ({
          roots: [{ uri: "file:///workspace", name: "workspace" }],
        }),
      };

      await registry.withSession(fullSession, async () => {
        const elicitRes = await connector.callTool({
          upstreamName: "http-full",
          packageId: "mcp.http-full",
          config: interactiveCfg,
          toolName: "askUser",
          arguments: { prompt: "proceed?" },
          requestId: fullSession.requestId,
          runId: "r-elicit",
          rootRunId: "r-elicit",
        });
        assert.equal((elicitRes.structuredContent as any)?.action, "accept");
        assert.equal((elicitRes.structuredContent as any)?.content?.answer, "yes-42");

        const sampleRes = await connector.callTool({
          upstreamName: "http-full",
          packageId: "mcp.http-full",
          config: interactiveCfg,
          toolName: "askSample",
          arguments: { text: "hi" },
          requestId: fullSession.requestId,
          runId: "r-sample",
          rootRunId: "r-sample",
        });
        assert.equal((sampleRes.structuredContent as any)?.text, "sampled-reply");

        const rootsRes = await connector.callTool({
          upstreamName: "http-full",
          packageId: "mcp.http-full",
          config: interactiveCfg,
          toolName: "askRoots",
          arguments: {},
          requestId: fullSession.requestId,
          runId: "r-roots",
          rootRunId: "r-roots",
        });
        assert.equal((rootsRes.structuredContent as any)?.roots?.[0]?.uri, "file:///workspace");
      });

      // 3. 无状态 2026（era: "modern"）、ad run（无 requestId）及缺失客户端能力一律立即拒绝
      const modernRejected = await registry.withSession(
        {
          requestId: "req-modern",
          era: "modern",
          clientCapabilities: { elicitation: { form: {} } },
          elicitInput: async () => ({ action: "accept", content: { answer: "nope" } }),
        },
        () =>
          connector.callTool({
            upstreamName: "http-full",
            packageId: "mcp.http-full",
            config: interactiveCfg,
            toolName: "askUser",
            arguments: { prompt: "modern?" },
            requestId: "req-modern",
            runId: "r-modern",
            rootRunId: "r-modern",
          })
      );
      assert.equal(modernRejected.isError, true);
      assert.match((modernRejected.content?.[0] as any)?.text ?? "", /stateless 2026/);

      const adRunRejected = await connector.callTool({
        upstreamName: "http-full",
        packageId: "mcp.http-full",
        config: interactiveCfg,
        toolName: "askUser",
        arguments: { prompt: "cli?" },
        runId: "r-cli",
        rootRunId: "r-cli",
      });
      assert.equal(adRunRejected.isError, true);
      assert.match((adRunRejected.content?.[0] as any)?.text ?? "", /no requestId/);

      const noCapRejected = await registry.withSession(
        {
          requestId: "req-nocap",
          era: "legacy",
          clientCapabilities: {},
          elicitInput: async () => ({ action: "accept", content: { answer: "nope" } }),
        },
        () =>
          connector.callTool({
            upstreamName: "http-full",
            packageId: "mcp.http-full",
            config: interactiveCfg,
            toolName: "askUser",
            arguments: { prompt: "nocap?" },
            requestId: "req-nocap",
            runId: "r-nocap",
            rootRunId: "r-nocap",
          })
      );
      assert.equal(noCapRejected.isError, true);
      assert.match((noCapRejected.content?.[0] as any)?.text ?? "", /does not support elicitation/);

      // 4. HTTP 并发 inFlight > 1 时 fail-closed 立即拒绝反向请求，绝不跨会话盲猜路由
      let misroutedCount = 0;
      const concurrentSession1: BridgeSession = {
        requestId: "req-c1",
        era: "legacy",
        clientCapabilities: { elicitation: { form: {} } },
        elicitInput: async () => {
          misroutedCount += 1;
          return { action: "accept", content: { answer: "c1" } };
        },
      };
      const concurrentSession2: BridgeSession = {
        requestId: "req-c2",
        era: "legacy",
        clientCapabilities: { elicitation: { form: {} } },
        elicitInput: async () => {
          misroutedCount += 1;
          return { action: "accept", content: { answer: "c2" } };
        },
      };

      const [cRes1, cRes2] = await Promise.all([
        registry.withSession(concurrentSession1, () =>
          connector.callTool({
            upstreamName: "http-full",
            packageId: "mcp.http-full",
            config: interactiveCfg,
            toolName: "askUser",
            arguments: { prompt: "c1" },
            requestId: concurrentSession1.requestId,
            runId: "r-c1",
            rootRunId: "r-c1",
          })
        ),
        registry.withSession(concurrentSession2, () =>
          connector.callTool({
            upstreamName: "http-full",
            packageId: "mcp.http-full",
            config: interactiveCfg,
            toolName: "askUser",
            arguments: { prompt: "c2" },
            requestId: concurrentSession2.requestId,
            runId: "r-c2",
            rootRunId: "r-c2",
          })
        ),
      ]);

      assert.equal(cRes1.isError, true);
      assert.equal(cRes2.isError, true);
      assert.equal(misroutedCount, 0, "Must fail-closed without calling either frontend session");
      assert.match((cRes1.content?.[0] as any)?.text ?? "", /ambiguous ownership/);
    } finally {
      await connector.close();
      await server.stop();
    }
  });

  it("recognizes virtual mcp.<name> in service-resolver without disk resolvePackageRoot and loads enabled upstreams via default connector", async () => {
    const home = makeTempDir("ad-resolver-upstream-");
    const server = await startLoopbackMcpHttpServer();

    try {
      await upsertUpstreamServer(
        "github",
        {
          url: server.url,
          headers: { "X-Origin": "resolver-test" },
        },
        home
      );
      await upsertUpstreamServer(
        "disabled-one",
        {
          url: server.url,
          enabled: false,
        },
        home
      );

      const syncConnector = new DefaultUpstreamMcpConnector({ customHome: home });
      try {
        await syncConnector.syncUpstream({ upstreamName: "github", customHome: home });
      } finally {
        await syncConnector.close();
      }

      // 1. 显式指定虚拟包 ID mcp.github（无任何磁盘项目目录）
      const { service } = await resolveService({
        packageId: "mcp.github",
        packageAllowlist: ["mcp.github"],
        customHome: home,
      });
      try {
        const pkgs = await service.info();
        assert.ok(pkgs.some((p) => p.id === "mcp.github"));

        const execRes = await service.execution.run("mcp.github/create_issue", {
          title: "via-resolver",
          steps: 1,
          delayMs: 0,
        });
        assert.equal(execRes.ok, true, JSON.stringify(execRes));
        assert.equal((execRes.data as any)?.title, "via-resolver");
      } finally {
        await service.close();
      }

      // 2. all: true 自动加载全部已启用上游并跳过 enabled: false
      const { service: allService } = await resolveService({
        all: true,
        packageAllowlist: ["*"],
        customHome: home,
      });
      try {
        const pkgs = await allService.info();
        const ids = pkgs.map((p) => p.id);
        assert.ok(ids.includes("mcp.github"));
        assert.ok(!ids.includes("mcp.disabled-one"));
      } finally {
        await allService.close();
      }
    } finally {
      await server.stop();
    }
  });
});
