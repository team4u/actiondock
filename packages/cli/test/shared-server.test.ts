import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  acquireServerStartupLock,
  createServerRegistryRecord,
  LOCAL_SHARED_SERVER_NAME,
  probeSharedServer,
  readServerRecord,
  removeServerRecord,
  resolveServerLockPath,
  resolveServerRecordPath,
  writeServerRecord,
  type ServerRegistryRecord,
} from "@actiondock/core/server";
import { CLI_VERSION } from "../src/commands/index";
import { resolveSharedServer, sharedServerRemoteTarget } from "../src/services/shared-server";

const cliPath = resolve(import.meta.dirname, "../bin/ad.js");

/** 同主版本的旧稳定版：自动对齐只对这类版本生效。 */
function olderStableVersion(): string {
  const [major, minor, patch] = CLI_VERSION.split(".").map(Number);
  return `${major}.${Math.max(0, minor - 1)}.${patch}`;
}

interface MockSharedOptions {
  home: string;
  version?: string;
  /** 省略时不发布 restart 协议（旧服务）；false 表示手动实例 */
  restart?: { automatic: boolean } | false;
  capabilities?: Record<string, number>;
  /** `/ready` 状态码；缺省 200 */
  readyStatus?: number;
  /** 收到 /_control/restart 时的行为：延期、由新实例替换、或拒绝（无能力） */
  onRestartRequest?: "defer" | "replace" | "unavailable";
}

interface MockShared {
  record: ServerRegistryRecord;
  restartRequests: unknown[];
  replace(): Promise<MockShared>;
  stop(): Promise<void>;
}

/** 本文件拉起的全部 mock 实例：用例中途失败时由 afterEach 统一关闭，不让监听句柄拖住测试文件进程退出。 */
const liveMockServers = new Set<http.Server>();

async function startMockShared(options: MockSharedOptions): Promise<MockShared> {
  const version = options.version ?? CLI_VERSION;
  const restartRequests: unknown[] = [];
  let record!: ServerRegistryRecord;
  let replacement: MockShared | undefined;
  const token = `mock-token-${Math.random().toString(16).slice(2)}`;

  const server = http.createServer((req, res) => {
    const respond = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${token}`) {
      return respond(401, { ok: false, error: { code: "UNAUTHORIZED" } });
    }
    if (req.url === "/health") {
      return respond(200, {
        ok: true,
        status: "healthy",
        version,
        instanceId: record.instanceId,
        ...(options.restart ? { restart: options.restart } : {}),
        capabilities: { rest: true, mcp: true, ...(options.capabilities ?? { sharedExecution: 1 }) },
      });
    }
    if (req.url === "/ready") {
      return options.readyStatus === 200 || options.readyStatus === undefined
        ? respond(200, { ok: true, status: "ready" })
        : respond(options.readyStatus ?? 503, { ok: false, error: { code: "SERVICE_CLOSED" } });
    }
    if (req.url === "/_control/restart" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.once("end", async () => {
        restartRequests.push(JSON.parse(body || "{}"));
        if (options.onRestartRequest === "unavailable") {
          return respond(501, { ok: false, error: { code: "CAPABILITY_UNAVAILABLE", message: "Restart is unavailable." } });
        }
        if (options.onRestartRequest === "defer") {
          return respond(202, { ok: true, instanceId: "plan-deferred", deferred: true });
        }
        replacement = await startMockShared({ home: options.home, capabilities: { sharedExecution: 1 } });
        respond(202, { ok: true, instanceId: replacement.record.instanceId, deferred: false });
      });
      return undefined;
    }
    respond(404, { ok: false });
    return undefined;
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  liveMockServers.add(server);
  const port = (server.address() as any).port as number;
  record = createServerRegistryRecord({
    name: LOCAL_SHARED_SERVER_NAME,
    url: `http://127.0.0.1:${port}`,
    token,
    reusable: true,
  });
  await writeServerRecord(record, { customHome: options.home });

  return {
    record,
    get restartRequests() {
      return restartRequests;
    },
    replace: async () => {
      while (!replacement) await new Promise((r) => setTimeout(r, 5));
      return replacement!;
    },
    stop: async () => {
      await removeServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: options.home, expectedInstanceId: record.instanceId });
      await closeMockServer(server);
    },
  };
}

function runCli(args: string[], options: { cwd: string; customHome: string; env?: Record<string, string>; stdin?: "pipe" | "ignore" }) {
  return new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolveRun) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: options.cwd,
      env: { ...process.env, ACTIONDOCK_HOME: options.customHome, ...(options.env ?? {}) },
      stdio: [options.stdin ?? "ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("close", (code) => resolveRun({ exitCode: code ?? 1, stdout, stderr }));
    if (options.stdin === "pipe") child.stdin!.end();
  });
}

async function stopShared(home: string, cwd: string): Promise<void> {
  await runCli(["serve", "stop", LOCAL_SHARED_SERVER_NAME], { cwd, customHome: home });
}

const tempDirs: string[] = [];
function makeHome(): { dir: string; home: string } {
  const dir = mkdtempSync(join(tmpdir(), "ad-shared-server-"));
  tempDirs.push(dir);
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  return { dir, home };
}

/** 关闭 mock 监听：被中止的探测与 keep-alive 连接会让 close 迟迟不回调（Windows 上尤为明显），需一并断开。 */
async function closeMockServer(server: http.Server): Promise<void> {
  liveMockServers.delete(server);
  await new Promise<void>((resolveClose) => {
    server.close(() => resolveClose());
    server.closeAllConnections();
  });
}

afterEach(async () => {
  for (const server of liveMockServers) {
    await closeMockServer(server).catch(() => {});
  }
  liveMockServers.clear();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

describe("resolveSharedServer against a loopback shared instance", () => {
  it("probe never throws and distinguishes absent, dead and ready", async () => {
    const { home } = makeHome();
    assert.deepEqual(await resolveSharedServer({ mode: "probe", customHome: home }), { state: "absent" });

    const dead = { ...createServerRegistryRecord({ name: LOCAL_SHARED_SERVER_NAME, url: "http://127.0.0.1:1", reusable: true }), pid: 0x7ffffff0 };
    await writeServerRecord(dead, { customHome: home });
    const deadProbe = await resolveSharedServer({ mode: "probe", customHome: home });
    assert.equal(deadProbe.state, "dead");

    const mock = await startMockShared({ home });
    const ready = await resolveSharedServer({ mode: "probe", customHome: home });
    assert.equal(ready.state, "ready");
    if (ready.state !== "ready") return;
    assert.equal(ready.record.instanceId, mock.record.instanceId);
    assert.equal((ready.health.capabilities as any).sharedExecution, 1);
    await mock.stop();
  });

  it("connect only attaches to a ready instance and reports absent or dead instances without starting", async () => {
    const { home } = makeHome();
    await assert.rejects(
      resolveSharedServer({ mode: "connect", customHome: home }),
      (err: any) => err?.code === "UPSTREAM_UNAVAILABLE" && err?.details?.reason === "absent" && err?.details?.phase === "control"
    );
    assert.equal(existsSync(resolveServerRecordPath(LOCAL_SHARED_SERVER_NAME, home)), false);

    const dead = { ...createServerRegistryRecord({ name: LOCAL_SHARED_SERVER_NAME, url: "http://127.0.0.1:1", reusable: true }), pid: 0x7ffffff0 };
    await writeServerRecord(dead, { customHome: home });
    await assert.rejects(
      resolveSharedServer({ mode: "connect", customHome: home }),
      (err: any) => err?.code === "UPSTREAM_UNAVAILABLE" && err?.details?.reason === "dead" && err?.details?.pid === dead.pid
    );
    assert.equal((await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home }))?.instanceId, dead.instanceId, "connect must not clean the record");

    writeFileSync(resolveServerRecordPath(LOCAL_SHARED_SERVER_NAME, home), "{broken");
    await assert.rejects(
      resolveSharedServer({ mode: "connect", customHome: home }),
      (err: any) => err?.code === "SERVER_ERROR" && err?.details?.reason === "record_corrupt"
    );
    assert.equal(readFileSync(resolveServerRecordPath(LOCAL_SHARED_SERVER_NAME, home), "utf-8"), "{broken");

    const mock = await startMockShared({ home, restart: { automatic: true }, version: olderStableVersion() });
    const connection = await resolveSharedServer({ mode: "connect", customHome: home });
    assert.equal(connection.reused, true);
    assert.equal(connection.aligned, false, "connect never requests alignment");
    assert.deepEqual(mock.restartRequests, []);
    assert.deepEqual(sharedServerRemoteTarget(connection), { serverUrl: mock.record.url, token: mock.record.token });
    await mock.stop();
  });

  it("ensure reuses a manual old instance without replacing it and notices a missing capability instead of failing", async () => {
    const { home } = makeHome();
    const notices: string[] = [];
    const manual = await startMockShared({ home, version: olderStableVersion(), restart: { automatic: false }, capabilities: {} });
    const connection = await resolveSharedServer({ mode: "ensure", customHome: home, onNotice: (m) => notices.push(m) });
    assert.equal(connection.reused, true);
    assert.equal(connection.aligned, false);
    assert.equal(connection.record.instanceId, manual.record.instanceId);
    assert.deepEqual(manual.restartRequests, []);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /does not advertise shared execution capability/);

    await assert.rejects(
      resolveSharedServer({ mode: "ensure", customHome: home, requireSharedExecution: true }),
      (err: any) => err?.code === "PROTOCOL_UNSUPPORTED" && err?.details?.reason === "capability_missing" && err?.details?.phase === "control" &&
        err?.details?.instanceId === manual.record.instanceId
    );
    assert.deepEqual(manual.restartRequests, []);
    await manual.stop();
  });

  it("points at a custom data directory instead of an upgrade when the installed version itself lacks the capability", async () => {
    const { home } = makeHome();
    const current = await startMockShared({ home, capabilities: {} });
    await assert.rejects(
      resolveSharedServer({ mode: "ensure", customHome: home, requireSharedExecution: true }),
      (err: any) =>
        err?.code === "PROTOCOL_UNSUPPORTED" &&
        err?.details?.version === CLI_VERSION &&
        /custom data directory/.test(err?.hint ?? "") &&
        !/Upgrade/.test(err?.hint ?? "")
    );
    await assert.rejects(
      resolveSharedServer({ mode: "connect", customHome: home, requireSharedExecution: true }),
      (err: any) => err?.code === "PROTOCOL_UNSUPPORTED"
    );
    await current.stop();
  });

  it("ensure requests alignment for an auto-started older stable version and switches to the ready replacement", async () => {
    const { home } = makeHome();
    const old = await startMockShared({
      home,
      version: olderStableVersion(),
      restart: { automatic: true },
      capabilities: {},
      onRestartRequest: "replace",
    });
    const connection = await resolveSharedServer({ mode: "ensure", customHome: home, requireSharedExecution: true });
    assert.equal(connection.aligned, true);
    assert.equal(connection.reused, true);
    const replacement = await old.replace();
    assert.equal(connection.record.instanceId, replacement.record.instanceId);
    assert.equal(connection.health.version, CLI_VERSION);
    assert.equal(old.restartRequests.length, 1);
    assert.deepEqual(old.restartRequests[0], { instanceId: old.record.instanceId, expectedVersion: CLI_VERSION, automatic: true });
    await replacement.stop();
    await old.stop();
  });

  it("keeps using the old instance when the switch is deferred and refuses shared execution there if the capability is missing", async () => {
    const { home } = makeHome();
    const notices: string[] = [];
    const old = await startMockShared({
      home,
      version: olderStableVersion(),
      restart: { automatic: true },
      capabilities: {},
      onRestartRequest: "defer",
    });
    const connection = await resolveSharedServer({ mode: "ensure", customHome: home, onNotice: (m) => notices.push(m) });
    assert.equal(connection.record.instanceId, old.record.instanceId);
    assert.equal(connection.aligned, false);
    assert.ok(notices.some((m) => /after active runs finish/.test(m)));

    await assert.rejects(
      resolveSharedServer({ mode: "ensure", customHome: home, requireSharedExecution: true }),
      (err: any) => err?.code === "PROTOCOL_UNSUPPORTED"
    );
    await old.stop();
  });

  it("reuses an old instance without restart protocol after a one-time-stop notice", async () => {
    const { home } = makeHome();
    const notices: string[] = [];
    const legacy = await startMockShared({ home, version: olderStableVersion(), capabilities: { sharedExecution: 1 } });
    const connection = await resolveSharedServer({
      mode: "ensure",
      customHome: home,
      requireSharedExecution: true,
      onNotice: (m) => notices.push(m),
    });
    assert.equal(connection.record.instanceId, legacy.record.instanceId);
    assert.ok(notices.some((m) => /one-time stop/.test(m)));
    await legacy.stop();
  });

  it("waits for a draining instance's replacement within the budget and fails with SERVICE_CLOSED when none appears", async () => {
    const { home } = makeHome();
    const draining = await startMockShared({ home, readyStatus: 503 });
    const started = Date.now();
    await assert.rejects(
      resolveSharedServer({ mode: "connect", customHome: home, deadline: Date.now() + 300 }),
      (err: any) => err?.code === "SERVICE_CLOSED" && err?.details?.reason === "draining"
    );
    assert.ok(Date.now() - started >= 250, "must wait the remaining budget before giving up");

    const controller = new AbortController();
    const pending = resolveSharedServer({ mode: "ensure", customHome: home, signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(pending, (err: Error) => err.name === "AbortError");

    // 排空期间记录被替换为新实例：等待者拿到新实例
    let replacement: MockShared | undefined;
    setTimeout(async () => {
      await draining.stop();
      replacement = await startMockShared({ home });
    }, 80);
    // 旧实例停机与新实例登记在慢速 runner 上都可能达到秒级，预算留足；超时路径已由上方 300ms 用例覆盖
    const connection = await resolveSharedServer({ mode: "connect", customHome: home, deadline: Date.now() + 15_000 });
    assert.equal(connection.reused, true);
    assert.notEqual(connection.record.instanceId, draining.record.instanceId);
    assert.equal((await probeSharedServer(LOCAL_SHARED_SERVER_NAME, { customHome: home })).state, "ready");
    while (!replacement) await new Promise((r) => setTimeout(r, 5));
    await replacement.stop();
  });
});

describe("ad mcp cold start against the real CLI", () => {
  let spawned: ChildProcess[] = [];
  afterEach(async () => {
    for (const child of spawned.splice(0)) {
      if (child.pid && child.exitCode === null) child.kill("SIGTERM");
    }
  });

  function spawnMcp(home: string, cwd: string, env?: Record<string, string>) {
    const child = spawn(process.execPath, [cliPath, "mcp"], {
      cwd,
      env: { ...process.env, ACTIONDOCK_HOME: home, ...(env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    spawned.push(child);
    let stdout = "";
    let stderr = "";
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const messages: any[] = [];
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      while (true) {
        const nl = stdout.indexOf("\n");
        if (nl === -1) break;
        const line = stdout.slice(0, nl).trim();
        stdout = stdout.slice(nl + 1);
        if (!line) continue;
        try { messages.push(JSON.parse(line)); } catch {}
      }
    });
    const waitFor = async (predicate: (m: any) => boolean, timeoutMs = 20_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = messages.find(predicate);
        if (found) return found;
        if (child.exitCode !== null) throw new Error(`ad mcp exited with ${child.exitCode}: ${stderr}`);
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for bridge message; stderr=${stderr}`);
    };
    const initialize = async (id: number) => {
      child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } } })}\n`);
      return waitFor((m) => m.id === id);
    };
    const close = async () => {
      child.stdin!.end();
      await new Promise<void>((resolveExit) => {
        if (child.exitCode !== null) return resolveExit();
        const timer = setTimeout(resolveExit, 3_000);
        child.once("exit", () => { clearTimeout(timer); resolveExit(); });
      });
    };
    return { child, initialize, close, stderr: () => stderr };
  }

  it("concurrent bridges cold start exactly one instance, registered by the child without the caller's token", { timeout: 60_000 }, async () => {
    const { dir, home } = makeHome();
    const first = spawnMcp(home, dir, { ACTIONDOCK_TOKEN: "{{SECRET_r4k9w2xm}}", ACTIONDOCK_PROFILE: "remote-profile" });
    const second = spawnMcp(home, dir);
    const [a, b] = await Promise.all([first.initialize(1), second.initialize(2)]);
    assert.equal(a.error, undefined, a.error?.message);
    assert.equal(b.error, undefined, b.error?.message);

    const record = await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home });
    assert.ok(record);
    assert.equal(record.reusable, true);
    assert.notEqual(record.token, "{{SECRET_r4k9w2xm}}", "shared instance must not inherit the caller's remote token");
    assert.equal((await probeSharedServer(LOCAL_SHARED_SERVER_NAME, { customHome: home })).state, "ready");

    // 第三个桥接只复用，不产生第二个进程
    const third = spawnMcp(home, dir);
    const c = await third.initialize(3);
    assert.equal(c.error, undefined, c.error?.message);
    assert.equal((await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home }))?.instanceId, record.instanceId);
    assert.ok(existsSync(join(home, ".actiondock", "servers", `${LOCAL_SHARED_SERVER_NAME}.log`)));

    await Promise.all([first.close(), second.close(), third.close()]);
    await stopShared(home, dir);
  });

  it("exits promptly when a bridge waiting for the startup lock is interrupted, without touching the holder", { timeout: 30_000 }, async () => {
    const { dir, home } = makeHome();
    const holder = await acquireServerStartupLock(LOCAL_SHARED_SERVER_NAME, { customHome: home });
    try {
      const child = spawn(process.execPath, [cliPath, "mcp"], {
        cwd: dir,
        env: { ...process.env, ACTIONDOCK_HOME: home },
        stdio: ["pipe", "pipe", "pipe"],
      });
      spawned.push(child);
      let stderr = "";
      child.stderr!.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
      const closed = new Promise<{ code: number | null; signal: string | null }>((resolveExit) => {
        child.once("close", (code, signal) => resolveExit({ code, signal }));
      });
      // 等待桥接进入启动锁等待，再模拟 Ctrl-C
      await new Promise((r) => setTimeout(r, 600));
      assert.equal(child.exitCode, null);
      const interruptAt = Date.now();
      child.kill("SIGINT");
      const result = await new Promise<Awaited<typeof closed> | undefined>((resolveExit) => {
        const timer = setTimeout(resolveExit, 5_000);
        void closed.then((exit) => {
          clearTimeout(timer);
          resolveExit(exit);
        });
      });
      assert.ok(result, `ad mcp must exit promptly after SIGINT; stderr=${stderr}`);
      assert.ok(Date.now() - interruptAt < 3_000, "interrupted waiter must not keep retrying the lock");
      assert.ok(result.code === 130 || result.signal === "SIGINT" || result.code === 1, `unexpected exit ${JSON.stringify(result)}; stderr=${stderr}`);
      assert.equal(existsSync(resolveServerLockPath(LOCAL_SHARED_SERVER_NAME, home)), true, "holder lock must survive the cancelled waiter");
      assert.equal(await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home }), undefined, "no instance may be started");
    } finally {
      await holder.release();
    }
    assert.equal(existsSync(resolveServerLockPath(LOCAL_SHARED_SERVER_NAME, home)), false);
  });

  it("refuses a corrupt or non-reusable record and rebuilds only a confirmed dead one", { timeout: 90_000 }, async () => {
    const { dir, home } = makeHome();
    const recordPath = resolveServerRecordPath(LOCAL_SHARED_SERVER_NAME, home);

    // 1. 损坏记录：拒绝并保留原样
    mkdirSync(join(home, ".actiondock", "servers"), { recursive: true });
    writeFileSync(recordPath, "{broken");
    const corrupt = await runCli(["mcp"], { cwd: dir, customHome: home, stdin: "pipe" });
    assert.notEqual(corrupt.exitCode, 0);
    assert.match(corrupt.stderr, /corrupt/);
    assert.equal(readFileSync(recordPath, "utf-8"), "{broken");

    // 2. 不可复用的手动实例：拒绝启动第二个实例，原实例继续运行
    const manual = spawn(process.execPath, [cliPath, "serve", "--name", LOCAL_SHARED_SERVER_NAME, "--port", "0"], {
      cwd: dir,
      env: { ...process.env, ACTIONDOCK_HOME: home },
      stdio: ["ignore", "pipe", "pipe"],
    });
    spawned.push(manual);
    let manualOutput = "";
    manual.stdout!.on("data", (chunk: Buffer) => { manualOutput += chunk.toString(); });
    manual.stderr!.on("data", (chunk: Buffer) => { manualOutput += chunk.toString(); });
    // 冷启动在慢速 runner 上可能远慢于本机，等待登记时保留输出以便失败时定位
    const deadline = Date.now() + 60_000;
    let manualRecord: ServerRegistryRecord | undefined;
    while (Date.now() < deadline && !manualRecord) {
      manualRecord = await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home });
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(manualRecord, `manual instance did not register within 60s: exit=${manual.exitCode}\n${manualOutput.slice(-2000)}`);
    assert.equal(manualRecord.reusable, false);
    const refused = await runCli(["mcp"], { cwd: dir, customHome: home, stdin: "pipe" });
    assert.notEqual(refused.exitCode, 0);
    assert.match(refused.stderr, /reusable=false/);
    assert.equal((await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home }))?.instanceId, manualRecord.instanceId);
    assert.equal(manual.exitCode, null, "manual instance must stay untouched");
    const stopped = await runCli(["serve", "stop", LOCAL_SHARED_SERVER_NAME], { cwd: dir, customHome: home });
    assert.equal(stopped.exitCode, 0, stopped.stderr);

    // 3. 死 PID 记录：按原 instanceId 清理后重建
    const dead = { ...createServerRegistryRecord({ name: LOCAL_SHARED_SERVER_NAME, url: "http://127.0.0.1:1", reusable: true }), pid: 0x7ffffff0 };
    await writeServerRecord(dead, { customHome: home });
    const bridge = spawnMcp(home, dir);
    const init = await bridge.initialize(1);
    assert.equal(init.error, undefined, init.error?.message);
    const rebuilt = await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home });
    assert.ok(rebuilt);
    assert.notEqual(rebuilt.instanceId, dead.instanceId);
    assert.notEqual(rebuilt.pid, dead.pid);
    const ready = await probeSharedServer(LOCAL_SHARED_SERVER_NAME, { customHome: home });
    assert.equal(ready.state, "ready");
    assert.equal(ready.record?.instanceId, rebuilt.instanceId);
    await bridge.close();
    await stopShared(home, dir);
  });
});
