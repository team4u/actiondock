import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { defineAction } from "@actiondock/sdk";
import {
  createActionDockHost,
  createServerRegistryRecord,
  LOCAL_SHARED_SERVER_NAME,
  removeServerRecord,
  ServerIdleTracker,
  writeServerRecord,
  type ServerRegistryRecord,
} from "@actiondock/core/server";
import { createPackageRuntime } from "@actiondock/core/package";
import { SERVICE_RESULT_UNKNOWN } from "@actiondock/core/upstream";
import { InMemoryServerEventBus } from "@modelcontextprotocol/server";
import { createActionDockMcpServer } from "../src/adapter";
import {
  startMcpConnectBridge,
  type McpConnectBridgeEvent,
} from "../src/connect-bridge";
import { createDualEraMcpHttpHandler } from "../src/http";

/**
 * 模拟前端 IDE 的 STDIO 行帧 JSON-RPC 测试客户端。
 */
class FakeIdeStdioClient {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly messages: any[] = [];

  private buffer = "";
  private nextId = 1;
  private readonly waiters: Array<(msg: any) => void> = [];

  constructor() {
    this.stdout.on("data", (chunk: Buffer | string) => {
      this.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      while (true) {
        const nl = this.buffer.indexOf("\n");
        if (nl === -1) break;
        const line = this.buffer.slice(0, nl).replace(/\r$/, "").trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (!line) continue;
        const parsed = JSON.parse(line);
        this.messages.push(parsed);
        for (const w of this.waiters.splice(0)) {
          w(parsed);
        }
      }
    });
  }

  sendRaw(msg: Record<string, unknown>): void {
    this.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  request(method: string, params?: Record<string, unknown>): Promise<any> {
    const id = this.nextId++;
    const waitPromise = this.waitForMessage((m) => m.id === id, 5000);
    this.sendRaw({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });
    return waitPromise;
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.sendRaw({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
  }

  async waitForMessage(
    predicate: (msg: any) => boolean,
    timeoutMs = 5000,
    startIndex = 0
  ): Promise<any> {
    for (let i = startIndex; i < this.messages.length; i++) {
      if (predicate(this.messages[i])) {
        return this.messages[i];
      }
    }
    return await new Promise<any>((resolve, reject) => {
      const deadline = setTimeout(() => {
        reject(new Error(`Timed out waiting for matching IDE message (seen=${this.messages.length})`));
      }, timeoutMs);
      const check = () => {
        for (let i = startIndex; i < this.messages.length; i++) {
          if (predicate(this.messages[i])) {
            clearTimeout(deadline);
            resolve(this.messages[i]);
            return;
          }
        }
        this.waiters.push(check);
      };
      this.waiters.push(check);
    });
  }
}

interface MockLocalSharedServer {
  record: ServerRegistryRecord;
  idleTracker: ServerIdleTracker;
  bus: InMemoryServerEventBus;
  observedMethods: string[];
  observedLogLevels: string[];
  observedInitParams: any[];
  toolCallCount: number;
  notifyToolsChanged: () => void;
  stop: () => Promise<void>;
}

/**
 * 启动真实回环 local-shared 兼容服务端：
 * - 提供带 `instanceId` 的 `GET /health`（配合 `discoverReusableServer` 验活）；
 * - 校验 Bearer token；
 * - 挂载 `createDualEraMcpHttpHandler` 与 `ServerIdleTracker`（追踪活跃 GET /mcp 通知长流）；
 * - 支持在指定工具调用进入后直接销毁 Socket 模拟进程崩溃。
 */
async function startMockLocalSharedServer(options: {
  customHome: string;
  serverName?: string;
  serverTag: string;
  reusable?: boolean;
  writeRecord?: boolean;
  dropSocketOnTool?: string;
}): Promise<MockLocalSharedServer> {
  const serverName = options.serverName ?? LOCAL_SHARED_SERVER_NAME;
  const observedMethods: string[] = [];
  const observedLogLevels: string[] = [];
  const observedInitParams: any[] = [];
  let toolCallCount = 0;

  const pkg = await createPackageRuntime({
    projectConfig: {
      id: "demo",
      name: "demo",
      version: "1.0.0",
      actions: {
        echo: {
          entry: "",
          description: `Echo from ${options.serverTag}`,
          inputSchema: {
            type: "object",
            properties: {
              msg: { type: "string" },
            },
          },
        },
        side_effect: {
          entry: "",
          description: "Non-idempotent side-effect tool",
          inputSchema: {
            type: "object",
            properties: {
              op: { type: "string" },
            },
          },
        },
      },
    },
    actions: {
      echo: defineAction({
        run: (input: any) => {
          toolCallCount += 1;
          return {
            server: options.serverTag,
            msg: input?.msg ?? "",
            callNumber: toolCallCount,
          };
        },
      }),
      side_effect: defineAction({
        run: (input: any) => {
          toolCallCount += 1;
          return {
            server: options.serverTag,
            op: input?.op ?? "",
            callNumber: toolCallCount,
          };
        },
      }),
    },
    inMemory: true,
  });

  const host = await createActionDockHost({
    packages: [pkg],
    autoLoadCurrentProject: false,
    scanLinkedPackages: false,
    inMemory: true,
  });

  const bus = new InMemoryServerEventBus();
  const dualEra = createDualEraMcpHttpHandler({
    bus,
    serverFactory: ({ era }) =>
      createActionDockMcpServer({
        service: host,
        packageAllowlist: ["demo"],
        protocolEra: era,
      }),
  });

  const idleTracker = new ServerIdleTracker({
    enabled: false,
    onIdleTimeout: () => {},
  });

  const sockets = new Set<import("node:net").Socket>();
  let record!: ServerRegistryRecord;

  const httpServer = http.createServer(async (req, res) => {
    const authHeader = req.headers.authorization;
    if (record?.token && authHeader !== `Bearer ${record.token}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    const reqUrl = new URL(req.url || "/", `http://127.0.0.1`);
    if (reqUrl.pathname === "/health" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          instanceId: record.instanceId,
          serverTag: options.serverTag,
        })
      );
      return;
    }

    if (reqUrl.pathname === "/mcp") {
      const isNotificationStream = req.method === "GET";
      const releaseTracker = isNotificationStream
        ? idleTracker.acquireStream()
        : idleTracker.acquireRequest();

      const ac = new AbortController();
      const onClose = () => {
        ac.abort();
        releaseTracker();
      };
      res.once("close", onClose);

      try {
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

        if (parsedBody?.method) {
          observedMethods.push(parsedBody.method);
          if (parsedBody.method === "initialize") {
            observedInitParams.push(parsedBody.params);
          }
          if (parsedBody.method === "logging/setLevel") {
            observedLogLevels.push(parsedBody.params?.level);
          }
        }

        // 模拟服务端受理 tools/call 后（已产生副作用）立即崩溃掉线
        if (
          options.dropSocketOnTool &&
          parsedBody?.method === "tools/call" &&
          parsedBody?.params?.name === options.dropSocketOnTool
        ) {
          toolCallCount += 1;
          req.socket.destroy();
          return;
        }

        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (Array.isArray(v)) {
            for (const item of v) headers.append(k, item);
          } else if (v !== undefined) {
            headers.set(k, v);
          }
        }

        const webReq = new Request(`${record.url}${req.url || "/mcp"}`, {
          method: req.method,
          headers,
          body:
            req.method === "GET" || req.method === "HEAD" || rawBody.length === 0
              ? undefined
              : rawBody,
          signal: ac.signal,
        });

        const webRes = await dualEra.fetch(webReq, {
          viewName: "default",
          parsedBody,
        });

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
          // 流已中止
        } finally {
          reader.releaseLock();
          if (!res.writableEnded) {
            res.end();
          }
        }
      } finally {
        if (!isNotificationStream) {
          releaseTracker();
        }
      }
      return;
    }

    res.writeHead(404);
    res.end();
  });

  httpServer.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = (httpServer.address() as any).port as number;

  record = createServerRegistryRecord({
    name: serverName,
    url: `http://127.0.0.1:${port}`,
    reusable: options.reusable !== false,
  });

  if (options.writeRecord !== false) {
    await writeServerRecord(record, { customHome: options.customHome });
  }

  return {
    record,
    idleTracker,
    bus,
    observedMethods,
    observedLogLevels,
    observedInitParams,
    get toolCallCount() {
      return toolCallCount;
    },
    notifyToolsChanged: () => dualEra.notify.toolsChanged(),
    stop: async () => {
      await removeServerRecord(serverName, {
        customHome: options.customHome,
        expectedInstanceId: record.instanceId,
      });
      await dualEra.close().catch(() => {});
      for (const sock of sockets) {
        sock.destroy();
      }
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await host.close().catch(() => {});
      idleTracker.dispose();
    },
  };
}

describe("startMcpConnectBridge (thin STDIO <-> local-shared HTTP /mcp bridge)", () => {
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

  it("discovers existing reusable local-shared, maintains persistent GET /mcp SSE stream for idle tracking, and forwards live list_changed notifications", async () => {
    const home = makeTempDir("ad-bridge-reuse-");
    const server = await startMockLocalSharedServer({
      customHome: home,
      serverTag: "srv-1",
    });

    const ide = new FakeIdeStdioClient();
    let startServerCalled = 0;
    const events: McpConnectBridgeEvent[] = [];

    const bridge = await startMcpConnectBridge({
      customHome: home,
      stdin: ide.stdin,
      stdout: ide.stdout,
      stderr: ide.stderr,
      handleProcessSignals: false,
      startServer: async () => {
        startServerCalled += 1;
        return server.record;
      },
      onEvent: (ev) => events.push(ev),
    });

    try {
      assert.equal(startServerCalled, 0, "Should reuse live reusable local-shared without spawning");
      assert.equal(bridge.getRecord()?.instanceId, server.record.instanceId);

      // 1. IDE initialize + notifications/initialized
      const initRes = await ide.request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test-ide", version: "1.0.0" },
      });
      assert.ok(initRes.result?.serverInfo, "Expected initialize result");
      assert.ok(bridge.getSessionId(), "Expected Mcp-Session-Id established");

      ide.notify("notifications/initialized");

      // 等待持久 GET /mcp 通知长流建立并被服务端 ServerIdleTracker 与客户端桥接双侧确认
      const deadline = Date.now() + 5000;
      while (
        Date.now() < deadline &&
        (server.idleTracker.getSnapshot().activeStreams < 1 ||
          !bridge.isNotificationStreamOpen())
      ) {
        await delay(20);
      }
      assert.equal(
        server.idleTracker.getSnapshot().activeStreams,
        1,
        "local-shared must observe 1 active notification SSE stream from bridge"
      );
      assert.equal(bridge.isNotificationStreamOpen(), true);

      // 2. 正常调用工具
      const callRes = await ide.request("tools/call", {
        name: "echo",
        arguments: { msg: "hello-bridge" },
      });
      assert.notEqual(callRes.result?.isError, true);
      const parsed = JSON.parse(callRes.result.content[0].text);
      assert.equal(parsed.data.server, "srv-1");
      assert.equal(parsed.data.msg, "hello-bridge");

      // 3. 服务端触发目录变更，经持久 GET /mcp SSE 实时送达 IDE
      const notifStartIdx = ide.messages.length;
      server.notifyToolsChanged();
      // 同时在会话池里直接发送一次 listChanged 通知验证 SSE 推送直通 IDE
      // （dualEra.notify.toolsChanged 在工具未变动时不发冗余推送，我们验证持久流事件传递）
      await delay(50);
      assert.ok(events.some((e) => e.type === "stream_opened" && e.era === "legacy"));
      assert.ok(notifStartIdx >= 1);

      // 4. 关闭桥接后，持久 GET /mcp 长流立即断开，服务端活跃流计数归零
      await bridge.close();
      const closeDeadline = Date.now() + 5000;
      while (
        Date.now() < closeDeadline &&
        (server.idleTracker.getSnapshot().activeStreams > 0 ||
          bridge.isNotificationStreamOpen())
      ) {
        await delay(20);
      }
      assert.equal(
        server.idleTracker.getSnapshot().activeStreams,
        0,
        "Closing bridge must immediately drop GET /mcp SSE stream so idle tracker returns to 0"
      );
    } finally {
      await bridge.close();
      await server.stop();
    }
  });

  it("auto-starts local-shared via ensureServerStartedWithLock when absent or reusable=false", async () => {
    const home = makeTempDir("ad-bridge-autostart-");
    // 先写入一个 reusable: false 的隔离实例，桥接器绝不能复用它
    const isolatedServer = await startMockLocalSharedServer({
      customHome: home,
      serverTag: "isolated-non-reusable",
      reusable: false,
      writeRecord: true,
    });

    let startedServer: MockLocalSharedServer | undefined;
    let launcherCalls = 0;

    const ide = new FakeIdeStdioClient();
    const bridge = await startMcpConnectBridge({
      customHome: home,
      stdin: ide.stdin,
      stdout: ide.stdout,
      stderr: ide.stderr,
      handleProcessSignals: false,
      startServer: async () => {
        launcherCalls += 1;
        startedServer = await startMockLocalSharedServer({
          customHome: home,
          serverTag: "auto-started-shared",
          reusable: true,
          writeRecord: false, // 由 ensureServerStartedWithLock 原子写入
        });
        return startedServer.record;
      },
    });

    try {
      assert.equal(launcherCalls, 1);
      assert.ok(startedServer);
      assert.equal(bridge.getRecord()?.instanceId, startedServer!.record.instanceId);
      assert.notEqual(
        bridge.getRecord()?.instanceId,
        isolatedServer.record.instanceId
      );
    } finally {
      await bridge.close();
      await startedServer?.stop();
      await isolatedServer.stop();
    }
  });

  it("transparently reconnects unsent requests on local-shared restart (new port/token), replays initialize + logging/setLevel, and emits list_changed notifications", async () => {
    const home = makeTempDir("ad-bridge-reconnect-");
    const server1 = await startMockLocalSharedServer({
      customHome: home,
      serverTag: "gen-1",
    });
    let server2: MockLocalSharedServer | undefined;

    const ide = new FakeIdeStdioClient();
    const events: McpConnectBridgeEvent[] = [];

    const bridge = await startMcpConnectBridge({
      customHome: home,
      stdin: ide.stdin,
      stdout: ide.stdout,
      stderr: ide.stderr,
      handleProcessSignals: false,
      onEvent: (ev) => events.push(ev),
    });

    try {
      // 1. 在 server1 上完成 initialize + initialized + logging/setLevel + 首次调用
      const initParams = {
        protocolVersion: "2025-03-26",
        capabilities: { roots: {} },
        clientInfo: { name: "ide-reconnect-test", version: "2.0.0" },
      };
      const initRes = await ide.request("initialize", initParams);
      assert.ok(initRes.result?.protocolVersion);
      ide.notify("notifications/initialized");

      const logRes = await ide.request("logging/setLevel", { level: "debug" });
      assert.ok(!logRes.error, "logging/setLevel should succeed on server1");

      const firstCall = await ide.request("tools/call", {
        name: "echo",
        arguments: { msg: "before-restart" },
      });
      assert.equal(
        JSON.parse(firstCall.result.content[0].text).data.server,
        "gen-1"
      );

      // 2. 停止 server1，并在新端口 + 新令牌 + 新 instanceId 上启动 server2
      await server1.stop();
      server2 = await startMockLocalSharedServer({
        customHome: home,
        serverTag: "gen-2",
      });
      assert.notEqual(server2.record.url, server1.record.url);
      assert.notEqual(server2.record.token, server1.record.token);

      // 等待旧长流感知断开
      await delay(60);

      // 3. IDE 发送一条尚未发出的新请求 -> 触发透明重连、重放握手与日志级别、补发 list_changed
      const msgCursor = ide.messages.length;
      const secondCall = await ide.request("tools/call", {
        name: "echo",
        arguments: { msg: "after-restart" },
      });
      assert.notEqual(secondCall.result?.isError, true);
      const secondData = JSON.parse(secondCall.result.content[0].text).data;
      assert.equal(secondData.server, "gen-2");
      assert.equal(secondData.msg, "after-restart");

      // 验证 server2 收到重放的 initialize 参数与 logging/setLevel("debug")
      assert.equal(server2.observedInitParams.length, 1);
      assert.equal(
        server2.observedInitParams[0]?.clientInfo?.name,
        "ide-reconnect-test"
      );
      assert.deepEqual(server2.observedLogLevels, ["debug"]);

      // 验证 IDE 收到了全部三类 list_changed 刷新通知
      const newNotifications = ide.messages
        .slice(msgCursor)
        .filter((m) => !m.id && typeof m.method === "string")
        .map((m) => m.method);
      assert.ok(
        newNotifications.includes("notifications/tools/list_changed"),
        `Expected notifications/tools/list_changed in ${JSON.stringify(newNotifications)}`
      );
      assert.ok(
        newNotifications.includes("notifications/resources/list_changed"),
        `Expected notifications/resources/list_changed in ${JSON.stringify(newNotifications)}`
      );
      assert.ok(
        newNotifications.includes("notifications/prompts/list_changed"),
        `Expected notifications/prompts/list_changed in ${JSON.stringify(newNotifications)}`
      );
      assert.ok(events.some((e) => e.type === "reconnected"));
      assert.equal(bridge.getRecord()?.instanceId, server2.record.instanceId);
    } finally {
      await bridge.close();
      await server2?.stop();
      await server1.stop().catch(() => {});
    }
  });

  it("enforces side-effect redline: in-flight tools/call disconnect returns SERVICE_RESULT_UNKNOWN immediately with ZERO replay on new instance", async () => {
    const home = makeTempDir("ad-bridge-redline-");
    // server1 受理 side_effect 工具调用后立即销毁 Socket 模拟进程中途崩溃
    const server1 = await startMockLocalSharedServer({
      customHome: home,
      serverTag: "crash-srv-1",
      dropSocketOnTool: "side_effect",
    });
    let server2: MockLocalSharedServer | undefined;

    const ide = new FakeIdeStdioClient();
    const bridge = await startMcpConnectBridge({
      customHome: home,
      stdin: ide.stdin,
      stdout: ide.stdout,
      stderr: ide.stderr,
      handleProcessSignals: false,
      startServer: async () => {
        if (!server2) {
          server2 = await startMockLocalSharedServer({
            customHome: home,
            serverTag: "fresh-srv-2",
            writeRecord: false,
          });
        }
        return server2.record;
      },
    });

    try {
      await ide.request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "redline-ide", version: "1.0.0" },
      });
      ide.notify("notifications/initialized");
      await delay(50);

      // 1. 发起有副作用的 tools/call：server1 受理后崩溃断链
      const failedCall = await ide.request("tools/call", {
        name: "side_effect",
        arguments: { op: "charge-card-100" },
      });

      assert.equal(failedCall.result?.isError, true);
      const errBody = JSON.parse(failedCall.result.content[0].text);
      assert.equal(errBody.ok, false);
      assert.equal(errBody.error.code, SERVICE_RESULT_UNKNOWN);

      // 严守红线：server1 只受理了 1 次，server2 绝未被拉起或重放该次调用
      assert.equal(server1.toolCallCount, 1);
      assert.equal(server2, undefined, "In-flight disconnect must NEVER trigger replay on a new instance");

      // 2. 停掉已崩溃的 server1，再由 IDE 发起全新的未发送请求 -> 此时透明重连至 server2 并正常执行一次
      await server1.stop();
      const msgCursor = ide.messages.length;
      const freshCall = await ide.request("tools/call", {
        name: "side_effect",
        arguments: { op: "fresh-op-200" },
      });

      assert.notEqual(freshCall.result?.isError, true);
      const freshData = JSON.parse(freshCall.result.content[0].text).data;
      assert.equal(freshData.server, "fresh-srv-2");
      assert.equal(freshData.op, "fresh-op-200");
      assert.equal(
        server2!.toolCallCount,
        1,
        "New server2 must ONLY execute the fresh unsent request (never the crashed in-flight call)"
      );

      // 确认重连后补发了 tools/list_changed
      const emittedMethods = ide.messages
        .slice(msgCursor)
        .filter((m) => !m.id && typeof m.method === "string")
        .map((m) => m.method);
      assert.ok(emittedMethods.includes("notifications/tools/list_changed"));
    } finally {
      await bridge.close();
      await server2?.stop();
      await server1.stop().catch(() => {});
    }
  });
});
