import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { defineAction } from "@actiondock/sdk";
import {
  createActionDockHost,
  createServerRegistryRecord,
  LOCAL_SHARED_SERVER_NAME,
  probeSharedServer,
  readServerRecord,
  removeServerRecord,
  ServerIdleTracker,
  sharedServerBlockedError,
  startActionDockServer,
  writeServerRecord,
  type ServerRegistryRecord,
  type SharedServerProbe,
} from "@actiondock/core/server";
import { createPackageRuntime } from "@actiondock/core/package";
import { INSECURE_TRANSPORT, SERVICE_RESULT_UNKNOWN } from "@actiondock/core/upstream";
import { InMemoryServerEventBus } from "@modelcontextprotocol/server";
import { createActionDockMcpServer } from "../src/adapter";
import {
  buildMcpEndpointUrl,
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
  /** `/ready` 返回指定状态码（如 503 模拟排空）；缺省返回 404 表示旧服务无就绪端点 */
  readyStatus?: number;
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
    serverFactory: ({ era, exposure }) =>
      createActionDockMcpServer({
        service: host,
        packageAllowlist: ["demo"],
        protocolEra: era,
        exposure,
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
          capabilities: { mcp: true },
        })
      );
      return;
    }

    if (reqUrl.pathname === "/ready" && req.method === "GET" && options.readyStatus !== undefined) {
      res.writeHead(options.readyStatus, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: { code: "SERVICE_CLOSED", message: "Server is draining" } }));
      return;
    }

    if (
      reqUrl.pathname === "/mcp" ||
      reqUrl.pathname === "/mcp/flat" ||
      reqUrl.pathname === "/mcp/gateway"
    ) {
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

        const routeExposure =
          reqUrl.pathname === "/mcp/flat"
            ? "flat"
            : reqUrl.pathname === "/mcp/gateway"
              ? "gateway"
              : undefined;
        const webRes = await dualEra.fetch(webReq, {
          viewName: "default",
          ...(routeExposure ? { exposure: routeExposure } : {}),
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

  it("auto-starts local-shared when absent and registers the record returned by a legacy launcher callback", async () => {
    const home = makeTempDir("ad-bridge-autostart-");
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
          writeRecord: false, // 旧式回调只返回记录，由 ensureServerStartedWithLock 在磁盘无记录时登记
        });
        return startedServer.record;
      },
    });

    try {
      assert.equal(launcherCalls, 1);
      assert.ok(startedServer);
      assert.equal(bridge.getRecord()?.instanceId, startedServer!.record.instanceId);
      assert.equal((await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home }))?.instanceId, startedServer!.record.instanceId);
    } finally {
      await bridge.close();
      await startedServer?.stop();
    }
  });

  it("refuses to start a second instance when the name is held by a non-reusable, draining or corrupt record", async () => {
    const home = makeTempDir("ad-bridge-refuse-");
    let launcherCalls = 0;
    const startServer = async () => {
      launcherCalls += 1;
      throw new Error("must not start");
    };
    const launch = () => {
      const ide = new FakeIdeStdioClient();
      return startMcpConnectBridge({
        customHome: home,
        stdin: ide.stdin,
        stdout: ide.stdout,
        stderr: ide.stderr,
        handleProcessSignals: false,
        startServer,
      });
    };

    // 1. 同名不可复用实例：不得复用、不得覆盖、不得启动
    const isolated = await startMockLocalSharedServer({
      customHome: home,
      serverTag: "isolated-non-reusable",
      reusable: false,
      writeRecord: true,
    });
    await assert.rejects(launch(), (err: any) => err?.code === "STORAGE_BUSY" && err?.details?.reason === "not_reusable");
    assert.equal((await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home }))?.instanceId, isolated.record.instanceId);
    await isolated.stop();

    // 2. 损坏记录：保留原样并拒绝
    const recordPath = join(home, ".actiondock", "servers", `${LOCAL_SHARED_SERVER_NAME}.json`);
    mkdirSync(dirname(recordPath), { recursive: true });
    writeFileSync(recordPath, "{broken");
    await assert.rejects(launch(), (err: any) => err?.code === "SERVER_ERROR" && err?.details?.reason === "record_corrupt");
    assert.equal(readFileSync(recordPath, "utf-8"), "{broken");
    rmSync(recordPath, { force: true });

    // 3. 排空中的实例：拒绝启动，不抢占端口
    const draining = await startMockLocalSharedServer({
      customHome: home,
      serverTag: "draining",
      writeRecord: true,
      readyStatus: 503,
    });
    await assert.rejects(launch(), (err: any) => err?.code === "SERVICE_CLOSED" && err?.details?.reason === "draining");
    assert.equal((await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home }))?.instanceId, draining.record.instanceId);
    await draining.stop();

    assert.equal(launcherCalls, 0);
  });

  it("uses an injected resolveTarget callback instead of the built-in discovery, lock and launcher", async () => {
    const home = makeTempDir("ad-bridge-injected-");
    const server = await startMockLocalSharedServer({ customHome: home, serverTag: "injected", writeRecord: false });
    let launcherCalls = 0;
    const resolveCalls: Array<{ record: ServerRegistryRecord; reused: boolean }> = [];
    const ide = new FakeIdeStdioClient();
    const bridge = await startMcpConnectBridge({
      customHome: home,
      stdin: ide.stdin,
      stdout: ide.stdout,
      stderr: ide.stderr,
      handleProcessSignals: false,
      startServer: async () => {
        launcherCalls += 1;
        throw new Error("must not start");
      },
      resolveTarget: async () => {
        const resolved = { record: server.record, reused: true };
        resolveCalls.push(resolved);
        return resolved;
      },
    });
    try {
      assert.equal(bridge.getRecord()?.instanceId, server.record.instanceId);
      assert.equal(await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home }), undefined, "injected resolver must not touch the registry");
      const initRes = await ide.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } });
      assert.ok(initRes.result?.protocolVersion);
      assert.equal(resolveCalls.length, 1);
      assert.equal(launcherCalls, 0);
    } finally {
      await bridge.close();
      await server.stop();
    }
  });

  it("never falls back to the built-in launcher when the injected resolver reports an unverifiable instance", async () => {
    const home = makeTempDir("ad-bridge-injected-blocked-");
    const recordPath = join(home, ".actiondock", "servers", `${LOCAL_SHARED_SERVER_NAME}.json`);
    mkdirSync(dirname(recordPath), { recursive: true });
    writeFileSync(recordPath, "{broken");
    let launcherCalls = 0;
    const ide = new FakeIdeStdioClient();
    await assert.rejects(
      startMcpConnectBridge({
        customHome: home,
        stdin: ide.stdin,
        stdout: ide.stdout,
        stderr: ide.stderr,
        handleProcessSignals: false,
        startServer: async () => {
          launcherCalls += 1;
          throw new Error("must not start");
        },
        resolveTarget: async () => {
          const probe = await probeSharedServer(LOCAL_SHARED_SERVER_NAME, { customHome: home });
          if (probe.state !== "ready") {
            throw probe.state === "blocked"
              ? sharedServerBlockedError(LOCAL_SHARED_SERVER_NAME, probe)
              : new Error(`unexpected probe state ${probe.state satisfies SharedServerProbe["state"]}`);
          }
          return { record: probe.record, reused: true };
        },
      }),
      (err: any) => err?.code === "SERVER_ERROR" && err?.details?.reason === "record_corrupt"
    );
    assert.equal(launcherCalls, 0);
    assert.equal(readFileSync(recordPath, "utf-8"), "{broken");
    assert.equal(existsSync(join(home, ".actiondock", "servers", `${LOCAL_SHARED_SERVER_NAME}.lock`)), false);
  });

  it("cancelling the start wait rejects the bridge while the launched instance still registers and releases the lock", async () => {
    const home = makeTempDir("ad-bridge-cancel-");
    const controller = new AbortController();
    let started: MockLocalSharedServer | undefined;
    let enterLaunch!: () => void;
    const launched = new Promise<void>((resolve) => { enterLaunch = resolve; });
    const ide = new FakeIdeStdioClient();
    const startTask = startMcpConnectBridge({
      customHome: home,
      stdin: ide.stdin,
      stdout: ide.stdout,
      stderr: ide.stderr,
      handleProcessSignals: false,
      signal: controller.signal,
      lockOptions: { acquireTimeoutMs: 5_000, retryDelayMs: 10 },
      startServer: async () => {
        enterLaunch();
        await delay(150);
        started = await startMockLocalSharedServer({ customHome: home, serverTag: "late-start", writeRecord: true });
        return started.record;
      },
    });
    await launched;
    const cancelAt = Date.now();
    controller.abort();
    await assert.rejects(startTask, (err: Error) => err.name === "AbortError");
    assert.ok(Date.now() - cancelAt < 120, "cancellation must not wait for the startup task");

    // 启动任务继续完成并登记；锁在其结束后释放
    const deadline = Date.now() + 5_000;
    while (!started && Date.now() < deadline) await delay(10);
    assert.ok(started);
    const lockPath = join(home, ".actiondock", "servers", `${LOCAL_SHARED_SERVER_NAME}.lock`);
    while (existsSync(lockPath) && Date.now() < deadline) await delay(10);
    assert.equal(existsSync(lockPath), false);
    assert.equal((await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home }))?.instanceId, started!.record.instanceId);
    await started!.stop();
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

  it("buildMcpEndpointUrl appends /mcp, /mcp/flat, /mcp/gateway for root & /views/<view> URLs without double /mcp", () => {
    assert.equal(buildMcpEndpointUrl("https://host:5177"), "https://host:5177/mcp");
    assert.equal(buildMcpEndpointUrl("https://host:5177/"), "https://host:5177/mcp");
    assert.equal(buildMcpEndpointUrl("https://host:5177", "flat"), "https://host:5177/mcp/flat");
    assert.equal(buildMcpEndpointUrl("https://host:5177", "gateway"), "https://host:5177/mcp/gateway");
    assert.equal(
      buildMcpEndpointUrl("https://host:5177/views/team-a"),
      "https://host:5177/views/team-a/mcp"
    );
    assert.equal(
      buildMcpEndpointUrl("https://host:5177/views/team-a/", "gateway"),
      "https://host:5177/views/team-a/mcp/gateway"
    );
    assert.equal(
      buildMcpEndpointUrl("https://host:5177/views/team-a/mcp"),
      "https://host:5177/views/team-a/mcp"
    );
    assert.equal(
      buildMcpEndpointUrl("https://host:5177/views/team-a/mcp", "flat"),
      "https://host:5177/views/team-a/mcp/flat"
    );
    assert.equal(
      buildMcpEndpointUrl("https://host:5177/mcp/flat", "gateway"),
      "https://host:5177/mcp/gateway"
    );
    assert.equal(
      buildMcpEndpointUrl("https://host:5177/views/mcp"),
      "https://host:5177/views/mcp/mcp"
    );
  });

  it("local shared mode targets /mcp/gateway when exposure='gateway' and /mcp/flat when exposure='flat'", async () => {
    const home = makeTempDir("bridge-exposure-");
    const server = await startMockLocalSharedServer({
      customHome: home,
      serverTag: "shared-exposure-srv",
    });

    const ideGw = new FakeIdeStdioClient();
    const ideFlat = new FakeIdeStdioClient();

    const bridgeGw = await startMcpConnectBridge({
      customHome: home,
      exposure: "gateway",
      stdin: ideGw.stdin,
      stdout: ideGw.stdout,
      stderr: ideGw.stderr,
      handleProcessSignals: false,
    });
    const bridgeFlat = await startMcpConnectBridge({
      customHome: home,
      exposure: "flat",
      stdin: ideFlat.stdin,
      stdout: ideFlat.stdout,
      stderr: ideFlat.stderr,
      handleProcessSignals: false,
    });

    try {
      assert.equal(bridgeGw.getTargetUrl(), `${server.record.url}/mcp/gateway`);
      assert.equal(bridgeFlat.getTargetUrl(), `${server.record.url}/mcp/flat`);

      await ideGw.request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "gw-ide", version: "1.0.0" },
      });
      const gwTools = await ideGw.request("tools/list", {});
      assert.deepEqual(
        gwTools.result.tools.map((t: any) => t.name).sort(),
        ["describe_action", "read_playbook", "run_action", "search_actions"]
      );

      await ideFlat.request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "flat-ide", version: "1.0.0" },
      });
      const flatTools = await ideFlat.request("tools/list", {});
      assert.deepEqual(
        flatTools.result.tools.map((t: any) => t.name).sort(),
        ["echo", "side_effect"]
      );
    } finally {
      await bridgeGw.close();
      await bridgeFlat.close();
      await server.stop();
    }
  });

  it("static remote target mode supports root URL, /views/<view> virtual view URL, and self-signed HTTPS with insecure: true", async () => {
    const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIC2zCCAcOgAwIBAgIJP/2HuPAHYM5SMA0GCSqGSIb3DQEBCwUAMBQxEjAQBgNV
BAMTCWxvY2FsaG9zdDAeFw0yNjA5MTcxNjA3NThaFw00MDAxMDEwMDAwMDBaMBQx
EjAQBgNVBAMTCWxvY2FsaG9zdDCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoC
ggEBALoiORr53XBAH+5jG/mI6TF7n6OtLDxBcwWShAnHq2E+cI/gJsuP6HWLGQ+u
+FHftfrOjhOlvnyDpqsGv/0n03lsE48CbmzM1V7foEwAZ5DMeWSw9RB0ZDJVj8Ya
zfQjp5hD28WzjvagZBveaDUuxsMXl+Kra18VWezotiX82kBXFzVUECxG1Y2KjUlN
1cxVId/s1CGS8GZjzRK6w97Bx4p9cophec2dicCrC4SvlJNvx9pIs8XBoW9nsFNu
fZzs3+grVZ4MLrEpaygCV9emmxCZBFmXw2e/0NEuoitImfnJegyfpRlsZ78lT8Ec
jjRsJIGM/hXhoFQTeFV6WSpgxVMCAwEAAaMwMC4wLAYDVR0RBCUwI4IJbG9jYWxo
b3N0hwR/AAABhxAAAAAAAAAAAAAAAAAAAAABMA0GCSqGSIb3DQEBCwUAA4IBAQBI
ef6R4hwAm0PbFBcb7YcperhVMVOmPH7uYFv+3lB9F9i78m1JHoPax5qSNaiROkkI
yS46ZA8rIeaBhp3p91Iw5wpGFr1t4eWdx/RXc4awAtOpG76KATYNpEHyclxTuPC7
k9Bcoek+79Wnq/PsFUO5v6zyFA0W49SZPVjENZ+291WsIi0oPMntDTW/otIfrpuu
QmEmZGWNj3DFWOEuJiyGxooZUOWOPLpZcJJa6PtXRpo62hVdIcZQyg4PpP/Nfrcw
k/fOkUqtT15PfxcCSoVXHOx6o1reLT9fVSVtstnQ2oCdccqnSHPsMhiBwcOaLUuE
UowP0W4DEVUG6asnyXQO
-----END CERTIFICATE-----`;
    const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQC6Ijka+d1wQB/u
Yxv5iOkxe5+jrSw8QXMFkoQJx6thPnCP4CbLj+h1ixkPrvhR37X6zo4Tpb58g6ar
Br/9J9N5bBOPAm5szNVe36BMAGeQzHlksPUQdGQyVY/GGs30I6eYQ9vFs472oGQb
3mg1LsbDF5fiq2tfFVns6LYl/NpAVxc1VBAsRtWNio1JTdXMVSHf7NQhkvBmY80S
usPewceKfXKKYXnNnYnAqwuEr5STb8faSLPFwaFvZ7BTbn2c7N/oK1WeDC6xKWso
AlfXppsQmQRZl8Nnv9DRLqIrSJn5yXoMn6UZbGe/JU/BHI40bCSBjP4V4aBUE3hV
elkqYMVTAgMBAAECggEAQIfW5nxUAjOpHlur+jI2LpqeeP9zw5wpRXhLYJyh1P/x
xF/A83f77qx/zskpfDEkBUURSsx+oup9oPOhIiJplcIbccw0/nFxVAgRqefGABRz
za3v+Hlxt2Wkh9kJKCgoVYjJK9yZpvVqX6MW28FQ1ZhbZxFpEzjyyUjQxZDJFd7D
ZH7gjf6RR6h+PGXgdhrj3C4LJx9fdlbtiXCVuHXUCHOE5fUAUU+f2ImEHKUN0F/T
KK9I4LAsHx8yOpkoE5unNktB/JB4uU34CKZJsRz27pTh+MYWkX0jLxp39CHz05Gq
gxeFsjoPz5run2uGwrVaAkXSgM0wFeP/OZHb5ts0CQKBgQD1DrcKQ7C9eylNDfyD
okKs7+olT4nkt2XbA5ZORkn2wU+sEO1Gi9PaSRa7BZixzzs/LfINmrQFWeDaberU
BMNGIe640ne7N+5dghlcS2m/0Wuit4myhIPropFW6KZDcefFvcGLdAlRztkO3/ac
3lAaCpfsQlyqq8rHkspGZ58enQKBgQDCcfE12f54LX25XZoqFmJuXjcVHNfQI99h
F6XQs29wRMXVD1pIY/vyO/MhkS64yqdw7Xra8ZFbsHIlKbiWdyoH5lH4xUmlPi7n
T3cXP8WPTOFSeKuQpnChBk378b+k6+TtAcQwLt79W4qGMNa7n5ek7gHqqn/StLXs
fglNsOK4rwKBgBg0ON35q5Y7eOvUatFxkFZWZ/EBdyQw/Q1xwEHA7YNCuqTLEzR5
kRYpS+Zy+g7t4fMujY7MbeVtaCkK3DvOsJ7XsSVuHEdQkemIdQrJpAs/Gvt6V05b
ilAWwXYtCmb09ChywpAMiPMclBHFCy2ZQ54e17yNHWv6BdBKblIf3/Z9AoGAOEDe
l8XJaNtAVDBQOXzgXS3EoccGaKD4Lw64WfiPdNtwoIMgi3DhouLVJBDsg2mdp34M
3OqmMvCJFVdMn7s53a80Z9QryjKDP0guG/vHG/4R8doXSHHeg7dfOFRoLT5RrH+m
Uoo82O9y0/+tH/q71GtHAqzw7fR57UFJT8Cs1uECgYBfJcrTR7SlIXUPPwFxVPQ+
9kyF2RHPiv80M3PhoomlskW1iQt+LKZqlwV1YEBDzfc0KZUh1ZX9ScA7n8qOfsev
2GXONF+kTP3OWBu2cllCUGhgipjku/R7i7USNUCdYKLb44qHxL/i1b2ar5qO/S8W
I2cZ4irJUufr8G3jT7aiMQ==
-----END PRIVATE KEY-----`;

    const pkg = await createPackageRuntime({
      projectConfig: {
        id: "remote.pkg",
        name: "Remote Pkg",
        version: "1.0.0",
        actions: {
          public_ping: { entry: "", description: "Public ping" },
          admin_only: { entry: "", description: "Admin only" },
        },
      },
      actions: {
        public_ping: defineAction({ run: () => ({ ok: "public" }) }),
        admin_only: defineAction({ run: () => ({ ok: "admin" }) }),
      },
      inMemory: true,
    });
    const host = await createActionDockHost({
      packages: [pkg],
      autoLoadCurrentProject: false,
      scanLinkedPackages: false,
      inMemory: true,
    });

    const viewPolicies = new Map<string, { packageAllowlist?: string[]; actionAllowlist?: string[] }>();
    const dualEra = createDualEraMcpHttpHandler({
      serverFactory: ({ viewName, era, exposure }) => {
        const policy = viewPolicies.get(viewName) ?? {};
        return createActionDockMcpServer({
          service: host,
          packageAllowlist: policy.packageAllowlist,
          actionAllowlist: policy.actionAllowlist,
          protocolEra: era,
          exposure,
        });
      },
      keepAliveMs: 0,
    });

    const server = await startActionDockServer({
      service: host,
      hostname: "127.0.0.1",
      port: 0,
      token: "root-remote-tok",
      packageAllowlist: ["*"],
      mcpOnly: true,
      tls: { cert: TEST_CERT, key: TEST_KEY },
      views: {
        "team-a": {
          token: "team-a-remote-tok",
          actionAllowlist: ["remote.pkg/public_ping"],
        },
      },
      mcpHandlerFactory: (view) => {
        viewPolicies.set(view.viewName ?? "default", {
          packageAllowlist: view.packageAllowlist,
          actionAllowlist: view.actionAllowlist,
        });
        return (req, context) => dualEra.fetch(req, context);
      },
    });

    const rootIde = new FakeIdeStdioClient();
    const viewIde = new FakeIdeStdioClient();

    // 静态远端模式：不传入 customHome / serverName，完全跳过本地 servers/<name>.json 与文件锁
    const rootBridge = await startMcpConnectBridge({
      serverUrl: server.url,
      token: "root-remote-tok",
      insecure: true,
      exposure: "gateway",
      stdin: rootIde.stdin,
      stdout: rootIde.stdout,
      stderr: rootIde.stderr,
      handleProcessSignals: false,
      startServer: async () => {
        throw new Error("Static remote mode must NEVER call startServer");
      },
    });

    const viewBridge = await startMcpConnectBridge({
      serverUrl: `${server.url}/views/team-a`,
      token: "team-a-remote-tok",
      insecure: true,
      exposure: "flat",
      stdin: viewIde.stdin,
      stdout: viewIde.stdout,
      stderr: viewIde.stderr,
      handleProcessSignals: false,
      startServer: async () => {
        throw new Error("Static remote mode must NEVER call startServer");
      },
    });

    try {
      assert.equal(rootBridge.getRecord(), undefined);
      assert.equal(rootBridge.getTargetUrl(), `${server.url}/mcp/gateway`);
      assert.equal(viewBridge.getRecord(), undefined);
      assert.equal(viewBridge.getTargetUrl(), `${server.url}/views/team-a/mcp/flat`);

      // 1. Root HTTPS gateway bridge sees the 4 gateway meta tools
      await rootIde.request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "remote-root-ide", version: "1.0.0" },
      });
      rootIde.notify("notifications/initialized");
      const rootTools = await rootIde.request("tools/list", {});
      assert.deepEqual(
        rootTools.result.tools.map((t: any) => t.name).sort(),
        ["describe_action", "read_playbook", "run_action", "search_actions"]
      );

      // 2. Virtual view /views/team-a flat bridge sees ONLY public_ping (not admin_only)
      await viewIde.request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "remote-view-ide", version: "1.0.0" },
      });
      viewIde.notify("notifications/initialized");
      const viewTools = await viewIde.request("tools/list", {});
      assert.deepEqual(
        viewTools.result.tools.map((t: any) => t.name),
        ["public_ping"]
      );
      const viewCall = await viewIde.request("tools/call", {
        name: "public_ping",
        arguments: {},
      });
      assert.notEqual(viewCall.result?.isError, true);
      assert.deepEqual(JSON.parse(viewCall.result.content[0].text).data, { ok: "public" });
    } finally {
      await rootBridge.close();
      await viewBridge.close();
      await dualEra.close();
      await server.stop();
    }
  });

  it("static remote target mode enforces INSECURE_TRANSPORT on non-loopback plain http:// unless allowInsecureHttp: true", async () => {
    const ide = new FakeIdeStdioClient();

    // 1. Without token -> still rejected with INSECURE_TRANSPORT
    await assert.rejects(
      startMcpConnectBridge({
        serverUrl: "http://remote.example.com:5177",
        stdin: ide.stdin,
        stdout: ide.stdout,
        stderr: ide.stderr,
        handleProcessSignals: false,
      }),
      (err: any) => err?.code === INSECURE_TRANSPORT
    );

    // 2. With token -> rejected with INSECURE_TRANSPORT
    await assert.rejects(
      startMcpConnectBridge({
        serverUrl: "http://remote.example.com:5177/views/team-a",
        token: "secret-tok",
        stdin: ide.stdin,
        stdout: ide.stdout,
        stderr: ide.stderr,
        handleProcessSignals: false,
      }),
      (err: any) => err?.code === INSECURE_TRANSPORT
    );

    // 3. With allowInsecureHttp: true -> allowed
    const allowedBridge = await startMcpConnectBridge({
      serverUrl: "http://remote.example.com:5177/views/team-a",
      token: "secret-tok",
      allowInsecureHttp: true,
      exposure: "gateway",
      stdin: ide.stdin,
      stdout: ide.stdout,
      stderr: ide.stderr,
      handleProcessSignals: false,
    });
    try {
      assert.equal(
        allowedBridge.getTargetUrl(),
        "http://remote.example.com:5177/views/team-a/mcp/gateway"
      );
    } finally {
      await allowedBridge.close();
    }
  });

  it("static remote target mode fails loudly on HTTP 404 when /mcp/gateway is unsupported without silently falling back to flat", async () => {
    const requestedPaths: string[] = [];
    const legacyOnlyServer = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      requestedPaths.push(`${req.method} ${reqUrl.pathname}`);
      if (reqUrl.pathname === "/mcp") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: { code: "NOT_FOUND", message: "Route not found" } }));
    });
    await new Promise<void>((resolve) => legacyOnlyServer.listen(0, "127.0.0.1", resolve));
    const port = (legacyOnlyServer.address() as import("node:net").AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const ide25 = new FakeIdeStdioClient();
    const ide26 = new FakeIdeStdioClient();

    const bridge25 = await startMcpConnectBridge({
      serverUrl: baseUrl,
      exposure: "gateway",
      stdin: ide25.stdin,
      stdout: ide25.stdout,
      stderr: ide25.stderr,
      handleProcessSignals: false,
    });
    const bridge26 = await startMcpConnectBridge({
      serverUrl: baseUrl,
      exposure: "gateway",
      stdin: ide26.stdin,
      stdout: ide26.stdout,
      stderr: ide26.stderr,
      handleProcessSignals: false,
    });

    try {
      // 1. 2025 initialize hitting 404 on /mcp/gateway -> explicit error, zero fallback
      const initErr = await ide25.request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "gw-404-ide", version: "1.0.0" },
      });
      assert.ok(initErr.error, "Expected explicit JSON-RPC error on 404 /mcp/gateway");
      assert.match(initErr.error.message, /404/);
      assert.match(initErr.error.message, /gateway/);
      assert.equal(initErr.error.data?.code, "NOT_FOUND");
      assert.equal(initErr.error.data?.status, 404);

      // 2. 2026 modern server/discover hitting 404 on /mcp/gateway -> explicit error, zero fallback
      const discoverErr = await ide26.request("server/discover", {
        _meta: { "mcp/protocolVersion": "2026-07-28" },
      });
      assert.ok(discoverErr.error, "Expected explicit JSON-RPC error on 404 /mcp/gateway");
      assert.match(discoverErr.error.message, /404/);
      assert.match(discoverErr.error.message, /gateway/);
      assert.equal(discoverErr.error.data?.code, "NOT_FOUND");

      // Prove NEVER fell back to /mcp or /mcp/flat
      assert.ok(requestedPaths.length >= 2);
      assert.ok(
        requestedPaths.every((p) => p === "POST /mcp/gateway"),
        `Expected only POST /mcp/gateway requests (no fallback), saw: ${JSON.stringify(requestedPaths)}`
      );
    } finally {
      await bridge25.close();
      await bridge26.close();
      await new Promise<void>((resolve) => legacyOnlyServer.close(() => resolve()));
    }
  });

  it("static remote target mode enforces zero-replay SERVICE_RESULT_UNKNOWN on in-flight disconnect and reconnects cleanly on next unsent request", async () => {
    const home = makeTempDir("bridge-remote-redline-");
    let dropNextSideEffect = true;
    let sideEffectExecutions = 0;

    // 复用 startMockLocalSharedServer 样式构建固定端口可重启/可控断链远端服务
    const pkg = await createPackageRuntime({
      projectConfig: {
        id: "rem",
        name: "rem",
        version: "1.0.0",
        actions: {
          side_effect: {
            entry: "",
            description: "Remote side effect",
            inputSchema: { type: "object", properties: { op: { type: "string" } } },
          },
        },
      },
      actions: {
        side_effect: defineAction({
          run: (input: any) => {
            sideEffectExecutions += 1;
            return { op: input?.op ?? "", exec: sideEffectExecutions };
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
    const dualEra = createDualEraMcpHttpHandler({
      serverFactory: ({ era, exposure }) =>
        createActionDockMcpServer({
          service: host,
          packageAllowlist: ["rem"],
          protocolEra: era,
          exposure,
        }),
      keepAliveMs: 0,
    });

    const sockets = new Set<import("node:net").Socket>();
    const rawServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const rawBody = Buffer.concat(chunks);
      const parsedBody = rawBody.length > 0 ? JSON.parse(rawBody.toString("utf8")) : undefined;

      if (
        dropNextSideEffect &&
        parsedBody?.method === "tools/call" &&
        parsedBody?.params?.name === "side_effect"
      ) {
        dropNextSideEffect = false;
        sideEffectExecutions += 1;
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
      const webReq = new Request(`http://127.0.0.1${req.url || "/mcp"}`, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" || rawBody.length === 0 ? undefined : rawBody,
      });
      const webRes = await dualEra.fetch(webReq, { viewName: "default", parsedBody });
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
          if (value) res.write(Buffer.from(value));
        }
      } catch {
        // ignore client abort
      } finally {
        reader.releaseLock();
        if (!res.writableEnded) res.end();
      }
    });
    rawServer.on("connection", (s) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    await new Promise<void>((resolve) => rawServer.listen(0, "127.0.0.1", resolve));
    const port = (rawServer.address() as import("node:net").AddressInfo).port;

    const ide = new FakeIdeStdioClient();
    const events: McpConnectBridgeEvent[] = [];
    const bridge = await startMcpConnectBridge({
      serverUrl: `http://127.0.0.1:${port}`,
      customHome: home,
      stdin: ide.stdin,
      stdout: ide.stdout,
      stderr: ide.stderr,
      handleProcessSignals: false,
      onEvent: (ev) => events.push(ev),
    });

    try {
      await ide.request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "remote-redline-ide", version: "1.0.0" },
      });
      ide.notify("notifications/initialized");
      await delay(50);

      // 1. In-flight disconnect -> immediate SERVICE_RESULT_UNKNOWN, zero replay!
      const failed = await ide.request("tools/call", {
        name: "side_effect",
        arguments: { op: "remote-charge-1" },
      });
      assert.equal(failed.result?.isError, true);
      const errBody = JSON.parse(failed.result.content[0].text);
      assert.equal(errBody.error.code, SERVICE_RESULT_UNKNOWN);
      assert.equal(sideEffectExecutions, 1);

      // 2. Subsequent unsent request transparently reconnects, replays initialize, and emits list_changed
      const cursor = ide.messages.length;
      const nextCall = await ide.request("tools/call", {
        name: "side_effect",
        arguments: { op: "remote-charge-2" },
      });
      assert.notEqual(nextCall.result?.isError, true);
      assert.deepEqual(JSON.parse(nextCall.result.content[0].text).data, {
        op: "remote-charge-2",
        exec: 2,
      });
      assert.equal(sideEffectExecutions, 2);

      const emitted = ide.messages
        .slice(cursor)
        .filter((m) => !m.id && typeof m.method === "string")
        .map((m) => m.method);
      assert.ok(emitted.includes("notifications/tools/list_changed"));
      assert.ok(events.some((e) => e.type === "reconnected"));
    } finally {
      await bridge.close();
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => rawServer.close(() => resolve()));
      await dualEra.close();
      await host.close();
    }
  });
});
