import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ActionDockError,
  INVALID_ARGUMENT,
  SERVER_ERROR,
  SERVICE_CLOSED,
  STORAGE_BUSY,
  UNAUTHORIZED,
} from "../src/errors";
import {
  acquireServerStartupLock,
  checkServerLiveness,
  cleanupServerRuntimeFiles,
  createServerRegistryRecord,
  discoverReusableServer,
  ensureServerStartedWithLock,
  inspectServerRecord,
  listServerRecords,
  LOCAL_SHARED_SERVER_NAME,
  probeSharedServer,
  readRotatingServerLogs,
  readServerRecord,
  removeServerRecord,
  resolveServerLockPath,
  resolveServerLogPath,
  resolveServerRecordPath,
  RotatingFileLogWriter,
  buildSharedServerLaunchEnv,
  ServerIdleTracker,
  sharedServerBlockedError,
  writeServerRecord,
  type SharedServerProbe,
} from "../src/server/registry";
import { readSharedExecutionCapability } from "../src/service/shared-target";
import type { Clock } from "../src/storage/clock";

const tempDirs: string[] = [];
const activeServers: Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface MockServerOptions {
  instanceId: string;
  token: string;
  /** `/ready` 行为：默认 200；`draining` 返回 503 SERVICE_CLOSED；`unavailable` 返回 503 SERVICE_ERROR；`missing` 返回 404（旧服务） */
  ready?: "ok" | "draining" | "unavailable" | "missing";
  /** `/health` 返回指定状态码（如 302 模拟重定向） */
  healthStatus?: number;
  health?: Record<string, unknown>;
}

/** 直接写入任意原始内容到注册记录文件（模拟损坏或被第三方改写的记录）。 */
function writeRawRecord(home: string, content: string): string {
  const filePath = resolveServerRecordPath(LOCAL_SHARED_SERVER_NAME, home);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
  return filePath;
}

async function startHealthHttpServer(opts: MockServerOptions): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    const authorized = !opts.token || req.headers.authorization === `Bearer ${opts.token}`;
    if (req.url === "/health") {
      if (!authorized) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: { code: "UNAUTHORIZED" } }));
        return;
      }
      if (opts.healthStatus !== undefined) {
        res.writeHead(opts.healthStatus, { location: "http://192.0.2.1:9/health" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          status: "healthy",
          instanceId: opts.instanceId,
          version: "2.22.0",
          ...opts.health,
        })
      );
      return;
    }
    if (req.url === "/ready" && opts.ready) {
      if (!authorized) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (opts.ready === "ok") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, status: "ready" }));
      } else if (opts.ready === "missing") {
        res.writeHead(404);
        res.end();
      } else {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: { code: opts.ready === "draining" ? "SERVICE_CLOSED" : "SERVICE_ERROR" } }));
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  activeServers.push(server);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Unexpected address");
  }
  return { server, url: `http://127.0.0.1:${addr.port}` };
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe("Server runtime registry file & liveness checks", () => {
  it("atomically writes 0600 server records, enforces reusable=false default, guards removeServerRecord by instanceId, and blocks path traversal", async () => {
    const home = makeTempDir("ad-srv-reg-");

    // Path traversal / invalid names must fail loudly
    assert.throws(
      () => resolveServerRecordPath("../escape", home),
      (err: any) => err.code === INVALID_ARGUMENT
    );
    assert.throws(
      () => resolveServerRecordPath("a/b", home),
      (err: any) => err.code === INVALID_ARGUMENT
    );

    const rec = createServerRegistryRecord({
      name: LOCAL_SHARED_SERVER_NAME,
      url: "http://127.0.0.1:41234",
    });
    // Default reusable MUST be false unless explicitly set true
    assert.equal(rec.reusable, false);
    assert.equal(rec.version, "1");
    assert.equal(rec.pid, process.pid);
    assert.ok(rec.token.length >= 64);

    const filePath = await writeServerRecord(rec, { customHome: home });
    assert.equal(filePath, resolveServerRecordPath(LOCAL_SHARED_SERVER_NAME, home));

    if (process.platform !== "win32") {
      const mode = statSync(filePath).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    const loaded = await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home });
    assert.deepEqual(loaded, rec);

    const all = await listServerRecords({ customHome: home });
    assert.equal(all.length, 1);
    assert.equal(all[0].instanceId, rec.instanceId);

    // Mismatched expectedInstanceId must NOT delete the record
    const deletedWrong = await removeServerRecord(LOCAL_SHARED_SERVER_NAME, {
      customHome: home,
      expectedInstanceId: "wrong-instance-id",
    });
    assert.equal(deletedWrong, false);
    assert.equal(existsSync(filePath), true);

    // Matching expectedInstanceId removes cleanly
    const deletedRight = await cleanupServerRuntimeFiles(LOCAL_SHARED_SERVER_NAME, {
      customHome: home,
      expectedInstanceId: rec.instanceId,
    });
    assert.equal(deletedRight, true);
    assert.equal(existsSync(filePath), false);
  });

  it("verifies PID liveness and /health instanceId match (catching dead PID, PID reuse mismatch, auth failure, and reusable=false)", async () => {
    const home = makeTempDir("ad-srv-live-");
    const token = "secret-test-token-123";
    const instanceId = "inst-match-001";
    const { url } = await startHealthHttpServer({ instanceId, token });

    const reusableRec = createServerRegistryRecord({
      name: LOCAL_SHARED_SERVER_NAME,
      instanceId,
      url,
      token,
      reusable: true,
    });
    await writeServerRecord(reusableRec, { customHome: home });

    // 1. Healthy + matching instanceId + reusable: true
    const okCheck = await discoverReusableServer(LOCAL_SHARED_SERVER_NAME, { customHome: home });
    assert.equal(okCheck.alive, true);
    assert.equal(okCheck.record.instanceId, instanceId);

    // 2. Dead PID fails before HTTP call
    const deadCheck = await checkServerLiveness(reusableRec, {
      isPidAlive: () => false,
    });
    assert.equal(deadCheck.alive, false);
    assert.equal(deadCheck.reason, "pid_dead");

    // 3. PID alive but instanceId mismatch (OS PID reuse)
    const mismatchRec = { ...reusableRec, instanceId: "old-instance-999" };
    const mismatchCheck = await checkServerLiveness(mismatchRec);
    assert.equal(mismatchCheck.alive, false);
    assert.equal(mismatchCheck.reason, "instance_mismatch");
    assert.equal(mismatchCheck.observedInstanceId, instanceId);

    // 4. Wrong token -> HTTP 401
    const badTokenRec = { ...reusableRec, token: "wrong-token" };
    const authCheck = await checkServerLiveness(badTokenRec);
    assert.equal(authCheck.alive, false);
    assert.equal(authCheck.reason, "health_status");
    assert.equal(authCheck.statusCode, 401);

    // 5. reusable: false rejected by discoverReusableServer
    const isolatedRec = { ...reusableRec, reusable: false };
    await writeServerRecord(isolatedRec, { customHome: home });
    const isolatedCheck = await discoverReusableServer(LOCAL_SHARED_SERVER_NAME, { customHome: home });
    assert.equal(isolatedCheck.alive, false);
    assert.equal(isolatedCheck.reason, "not_reusable");

    // 6. Unreachable port fails quickly
    const unreachableRec = { ...reusableRec, url: "http://127.0.0.1:1" };
    const unreachCheck = await checkServerLiveness(unreachableRec, { timeoutMs: 300 });
    assert.equal(unreachCheck.alive, false);
    assert.equal(unreachCheck.reason, "health_unreachable");
  });
});

describe("Async heartbeat startup lock (local-shared.lock)", () => {
  it("serializes concurrent startups via local-shared.lock with double-check liveness so startServer runs exactly once", async () => {
    const home = makeTempDir("ad-srv-lock-");
    let startCount = 0;

    const launch = () =>
      ensureServerStartedWithLock({
        name: LOCAL_SHARED_SERVER_NAME,
        customHome: home,
        heartbeatMs: 100,
        acquireTimeoutMs: 10_000,
        retryDelayMs: 15,
        startServer: async () => {
          startCount += 1;
          // Simulate startup latency while other contenders wait on local-shared.lock
          await new Promise((r) => setTimeout(r, 120));
          const token = "shared-token-xyz";
          const instanceId = `shared-inst-${startCount}`;
          const { url } = await startHealthHttpServer({ instanceId, token });
          return createServerRegistryRecord({
            name: LOCAL_SHARED_SERVER_NAME,
            instanceId,
            url,
            token,
            reusable: true,
          });
        },
      });

    const results = await Promise.all([launch(), launch(), launch(), launch(), launch()]);

    assert.equal(startCount, 1);
    const starterCount = results.filter((r) => !r.reused).length;
    const reuserCount = results.filter((r) => r.reused).length;
    assert.equal(starterCount, 1);
    assert.equal(reuserCount, 4);

    const uniqueIds = new Set(results.map((r) => r.record.instanceId));
    assert.equal(uniqueIds.size, 1);

    // Lock directory must be cleaned up after release
    assert.equal(existsSync(resolveServerLockPath(LOCAL_SHARED_SERVER_NAME, home)), false);
  });

  it("handles high same-PID contention on acquireServerStartupLock without false STORAGE_BUSY", async () => {
    const home = makeTempDir("ad-srv-lock-contention-");
    let activeHolders = 0;
    let maxConcurrentHolders = 0;
    let completed = 0;

    const contend = async () => {
      for (let round = 0; round < 3; round += 1) {
        const lock = await acquireServerStartupLock(LOCAL_SHARED_SERVER_NAME, {
          customHome: home,
          heartbeatMs: 100,
          acquireTimeoutMs: 10_000,
          retryDelayMs: 5,
        });
        try {
          activeHolders += 1;
          maxConcurrentHolders = Math.max(maxConcurrentHolders, activeHolders);
          await new Promise((r) => setTimeout(r, 5));
          completed += 1;
        } finally {
          activeHolders -= 1;
          await lock.release();
        }
      }
    };

    await Promise.all(Array.from({ length: 8 }, () => contend()));

    assert.equal(maxConcurrentHolders, 1);
    assert.equal(completed, 24);
    assert.equal(existsSync(resolveServerLockPath(LOCAL_SHARED_SERVER_NAME, home)), false);
  });
});

describe("Shared server discovery (inspectServerRecord / probeSharedServer)", () => {
  function deadRecord(home: string, overrides: Partial<ReturnType<typeof createServerRegistryRecord>> = {}) {
    return {
      ...createServerRegistryRecord({
        name: LOCAL_SHARED_SERVER_NAME,
        url: "http://127.0.0.1:1",
        reusable: true,
      }),
      // 以本测试进程不可能存活的 PID 作为「确认已死」的记录（PID 1 之外的极大值在 CI 容器内通常空闲）
      pid: 0x7ffffff0,
      ...overrides,
    };
  }

  it("distinguishes missing from corrupt records while readServerRecord keeps returning undefined for both", async () => {
    const home = makeTempDir("ad-srv-inspect-");
    assert.deepEqual(await inspectServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home }), { status: "missing" });
    assert.equal(await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home }), undefined);

    const filePath = writeRawRecord(home, "{ not json");
    const corrupt = await inspectServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home });
    assert.equal(corrupt.status, "corrupt");
    assert.match((corrupt as Extract<typeof corrupt, { status: "corrupt" }>).detail, /invalid JSON/);
    writeRawRecord(home, JSON.stringify({ version: "1", name: LOCAL_SHARED_SERVER_NAME }));
    const malformed = await inspectServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home });
    assert.equal(malformed.status, "corrupt");

    assert.equal(await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home }), undefined);
    assert.deepEqual(await listServerRecords({ customHome: home }), []);
  });

  it("reports absent, dead and corrupt states without touching the network", async () => {
    const home = makeTempDir("ad-srv-probe-basic-");
    let fetchCalls = 0;
    const liveness = { fetchImpl: (async () => { fetchCalls += 1; throw new Error("must not fetch"); }) as typeof fetch };

    assert.deepEqual(await probeSharedServer(LOCAL_SHARED_SERVER_NAME, { customHome: home, liveness }), { state: "absent" });

    const dead = deadRecord(home);
    await writeServerRecord(dead, { customHome: home });
    const deadProbe = await probeSharedServer(LOCAL_SHARED_SERVER_NAME, { customHome: home, liveness });
    assert.equal(deadProbe.state, "dead");
    assert.equal((deadProbe as Extract<SharedServerProbe, { state: "dead" }>).record.instanceId, dead.instanceId);

    writeRawRecord(home, "[]");
    const corrupt = await probeSharedServer(LOCAL_SHARED_SERVER_NAME, { customHome: home, liveness });
    assert.deepEqual(corrupt, { state: "blocked", reason: "record_corrupt", detail: "missing or malformed required fields" });
    assert.equal(fetchCalls, 0);
  });

  it("blocks non-reusable, non-loopback and unverifiable live records instead of treating them as absent", async () => {
    const home = makeTempDir("ad-srv-probe-block-");
    const token = "{{SECRET_k9d2q7vx}}";
    const { url } = await startHealthHttpServer({ instanceId: "inst-block", token, ready: "ok" });
    let fetchCalls = 0;
    const countingFetch: typeof fetch = (input, init) => {
      fetchCalls += 1;
      return fetch(input, init);
    };
    const base = createServerRegistryRecord({ name: LOCAL_SHARED_SERVER_NAME, url, token, reusable: true, instanceId: "inst-block" });

    // 同名实例禁止复用：存活也不发请求
    await writeServerRecord({ ...base, reusable: false }, { customHome: home });
    let probe = await probeSharedServer(LOCAL_SHARED_SERVER_NAME, { customHome: home, liveness: { fetchImpl: countingFetch } });
    assert.equal(probe.state, "blocked");
    assert.equal((probe as any).reason, "not_reusable");
    assert.equal(fetchCalls, 0);

    // 非回环地址：不得发送令牌
    await writeServerRecord({ ...base, url: "http://192.0.2.10:5177" }, { customHome: home });
    probe = await probeSharedServer(LOCAL_SHARED_SERVER_NAME, { customHome: home, liveness: { fetchImpl: countingFetch } });
    assert.equal((probe as any).reason, "not_loopback");
    assert.match((probe as any).detail, /non-loopback host/);
    assert.equal(fetchCalls, 0);

    // 进程存活但端口不可达 → 不可确认
    await writeServerRecord({ ...base, url: "http://127.0.0.1:1" }, { customHome: home });
    probe = await probeSharedServer(LOCAL_SHARED_SERVER_NAME, { customHome: home, liveness: { fetchImpl: countingFetch, timeoutMs: 300 } });
    assert.equal((probe as any).reason, "pid_alive_unverified");

    // 令牌不符 → 401
    await writeServerRecord({ ...base, token: "wrong-token" }, { customHome: home });
    probe = await probeSharedServer(LOCAL_SHARED_SERVER_NAME, { customHome: home, liveness: { fetchImpl: countingFetch } });
    assert.equal((probe as any).reason, "health_status");
    assert.equal((probe as any).statusCode, 401);

    // 实例不符
    await writeServerRecord({ ...base, instanceId: "stale-instance" }, { customHome: home });
    probe = await probeSharedServer(LOCAL_SHARED_SERVER_NAME, { customHome: home, liveness: { fetchImpl: countingFetch } });
    assert.equal((probe as any).reason, "instance_mismatch");
    assert.equal((probe as any).observedInstanceId, "inst-block");

    // 就绪且能力齐全
    await writeServerRecord(base, { customHome: home });
    probe = await probeSharedServer(LOCAL_SHARED_SERVER_NAME, { customHome: home, liveness: { fetchImpl: countingFetch } });
    assert.equal(probe.state, "ready");
    const ready = probe as Extract<SharedServerProbe, { state: "ready" }>;
    assert.equal(ready.record.instanceId, "inst-block");
    assert.equal(ready.health.instanceId, "inst-block");
    assert.equal(readSharedExecutionCapability(ready.health), undefined);
    assert.equal(readSharedExecutionCapability({ capabilities: { sharedExecution: 1 } }), 1);
    assert.equal(readSharedExecutionCapability({ capabilities: { sharedExecution: 0 } }), undefined);
    assert.equal(readSharedExecutionCapability({ capabilities: { sharedExecution: "1" } }), undefined);
  });

  it("detects draining and unready instances via /ready while treating a missing /ready endpoint as ready", async () => {
    const home = makeTempDir("ad-srv-probe-ready-");
    const token = "{{SECRET_m4z8c1tq}}";
    const draining = await startHealthHttpServer({ instanceId: "inst-drain", token, ready: "draining" });
    await writeServerRecord(createServerRegistryRecord({ name: LOCAL_SHARED_SERVER_NAME, url: draining.url, token, reusable: true, instanceId: "inst-drain" }), { customHome: home });
    let probe = await probeSharedServer(LOCAL_SHARED_SERVER_NAME, { customHome: home });
    assert.equal(probe.state, "blocked");
    assert.equal((probe as any).reason, "draining");
    assert.equal((probe as any).health.instanceId, "inst-drain");
    assert.equal(sharedServerBlockedError(LOCAL_SHARED_SERVER_NAME, probe as Extract<SharedServerProbe, { state: "blocked" }>).code, SERVICE_CLOSED);

    const unavailable = await startHealthHttpServer({ instanceId: "inst-unready", token, ready: "unavailable" });
    await writeServerRecord(createServerRegistryRecord({ name: LOCAL_SHARED_SERVER_NAME, url: unavailable.url, token, reusable: true, instanceId: "inst-unready" }), { customHome: home });
    probe = await probeSharedServer(LOCAL_SHARED_SERVER_NAME, { customHome: home });
    assert.equal((probe as any).reason, "not_ready");
    assert.equal(sharedServerBlockedError(LOCAL_SHARED_SERVER_NAME, probe as Extract<SharedServerProbe, { state: "blocked" }>).code, STORAGE_BUSY);

    const legacy = await startHealthHttpServer({ instanceId: "inst-legacy", token, ready: "missing" });
    await writeServerRecord(createServerRegistryRecord({ name: LOCAL_SHARED_SERVER_NAME, url: legacy.url, token, reusable: true, instanceId: "inst-legacy" }), { customHome: home });
    probe = await probeSharedServer(LOCAL_SHARED_SERVER_NAME, { customHome: home });
    assert.equal(probe.state, "ready");

    const codes = [
      ["record_corrupt", SERVER_ERROR], ["not_reusable", STORAGE_BUSY], ["not_loopback", SERVER_ERROR],
      ["pid_alive_unverified", STORAGE_BUSY], ["health_status", UNAUTHORIZED], ["instance_mismatch", STORAGE_BUSY],
      ["not_ready", STORAGE_BUSY], ["draining", SERVICE_CLOSED],
    ] as const;
    for (const [reason, code] of codes) {
      const err = sharedServerBlockedError("local-shared", { state: "blocked", reason, detail: "x", statusCode: reason === "health_status" ? 401 : undefined });
      assert.equal(err.code, code, reason);
      assert.equal((err.details as any).reason, reason);
    }
    assert.equal(sharedServerBlockedError("local-shared", { state: "blocked", reason: "health_status", detail: "x", statusCode: 302 }).code, STORAGE_BUSY);
  });

  it("never follows health redirects with the registered token", async () => {
    const home = makeTempDir("ad-srv-redirect-");
    const token = "{{SECRET_p6r3w8ln}}";
    const redirecting = await startHealthHttpServer({ instanceId: "inst-redirect", token, healthStatus: 302 });
    const record = createServerRegistryRecord({ name: LOCAL_SHARED_SERVER_NAME, url: redirecting.url, token, reusable: true, instanceId: "inst-redirect" });
    await writeServerRecord(record, { customHome: home });
    const live = await checkServerLiveness(record);
    assert.equal(live.alive, false);
    assert.equal(live.reason, "health_status");
    assert.equal(live.statusCode, 302);
    const probe = await probeSharedServer(LOCAL_SHARED_SERVER_NAME, { customHome: home });
    assert.equal((probe as any).reason, "health_status");
    assert.equal((probe as any).statusCode, 302);
  });
});

describe("ensureServerStartedWithLock startup decisions (shared mode)", () => {
  function deadRecord(home: string) {
    return {
      ...createServerRegistryRecord({ name: LOCAL_SHARED_SERVER_NAME, url: "http://127.0.0.1:1", reusable: true }),
      pid: 0x7ffffff0,
    };
  }

  const fast = { heartbeatMs: 100, acquireTimeoutMs: 5_000, retryDelayMs: 10 };

  it("refuses to start when the record is corrupt, non-reusable, unverifiable or mismatched and keeps the record untouched", async () => {
    const home = makeTempDir("ad-srv-refuse-");
    const token = "{{SECRET_h2v7n4ds}}";
    const { url } = await startHealthHttpServer({ instanceId: "inst-refuse", token, ready: "ok" });
    let startCount = 0;
    const ensure = () =>
      ensureServerStartedWithLock({
        name: LOCAL_SHARED_SERVER_NAME,
        customHome: home,
        ...fast,
      shared: true,
        liveness: { timeoutMs: 300 },
        startServer: async () => {
          startCount += 1;
          return createServerRegistryRecord({ name: LOCAL_SHARED_SERVER_NAME, url, token, reusable: true });
        },
      });

    const filePath = writeRawRecord(home, "{broken");
    await assert.rejects(ensure(), (err: ActionDockError) => err.code === SERVER_ERROR && err.details.reason === "record_corrupt");
    assert.equal(readFileSync(filePath, "utf-8"), "{broken");

    const live = createServerRegistryRecord({ name: LOCAL_SHARED_SERVER_NAME, url, token, reusable: true, instanceId: "inst-refuse" });
    await writeServerRecord({ ...live, reusable: false }, { customHome: home });
    await assert.rejects(ensure(), (err: ActionDockError) => err.code === STORAGE_BUSY && err.details.reason === "not_reusable");
    assert.equal((await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home }))?.reusable, false);

    await writeServerRecord({ ...live, url: "http://127.0.0.1:1" }, { customHome: home });
    await assert.rejects(ensure(), (err: ActionDockError) => err.code === STORAGE_BUSY && err.details.reason === "pid_alive_unverified");

    await writeServerRecord({ ...live, instanceId: "other-instance" }, { customHome: home });
    await assert.rejects(ensure(), (err: ActionDockError) => err.code === STORAGE_BUSY && err.details.reason === "instance_mismatch");
    assert.equal((await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home }))?.instanceId, "other-instance");

    assert.equal(startCount, 0);
    assert.equal(existsSync(resolveServerLockPath(LOCAL_SHARED_SERVER_NAME, home)), false);
  });

  it("cleans a confirmed dead record by its instanceId, never overwrites a child-registered record and reuses a concurrently replaced live instance", async () => {
    const home = makeTempDir("ad-srv-start-");
    const token = "{{SECRET_c8y1k5fe}}";

    // 1. 死记录：只按原 instanceId 清理后启动；子进程登记的记录不被父进程返回值覆盖
    const dead = deadRecord(home);
    await writeServerRecord(dead, { customHome: home });
    const child = await startHealthHttpServer({ instanceId: "inst-child", token, ready: "ok" });
    const childRecord = createServerRegistryRecord({ name: LOCAL_SHARED_SERVER_NAME, url: child.url, token, reusable: true, instanceId: "inst-child", startedAt: "2026-01-01T00:00:00.000Z" });
    let staleSnapshot: ReturnType<typeof createServerRegistryRecord> | undefined;
    const result = await ensureServerStartedWithLock({
      name: LOCAL_SHARED_SERVER_NAME,
      customHome: home,
      ...fast,
      shared: true,
      startServer: async () => {
        assert.equal(await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home }), undefined, "dead record must be cleaned before startServer");
        await writeServerRecord(childRecord, { customHome: home });
        // 模拟父进程持有的过时快照（startedAt 不同），不得覆盖子进程登记的记录
        staleSnapshot = { ...childRecord, startedAt: "2020-01-01T00:00:00.000Z" };
        return staleSnapshot;
      },
    });
    assert.equal(result.reused, false);
    assert.equal(result.record.instanceId, "inst-child");
    assert.deepEqual(await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home }), childRecord);

    // 2. 启动期间记录被其他进程变更：不覆盖；若其存活可复用则直接复用
    const replaced = await startHealthHttpServer({ instanceId: "inst-replaced", token, ready: "ok" });
    const replacedRecord = createServerRegistryRecord({ name: LOCAL_SHARED_SERVER_NAME, url: replaced.url, token, reusable: true, instanceId: "inst-replaced" });
    await removeServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home });
    const concurrent = await ensureServerStartedWithLock({
      name: LOCAL_SHARED_SERVER_NAME,
      customHome: home,
      ...fast,
      shared: true,
      startServer: async () => {
        await writeServerRecord(replacedRecord, { customHome: home });
        return childRecord;
      },
    });
    assert.equal(concurrent.reused, true);
    assert.equal(concurrent.record.instanceId, "inst-replaced");
    assert.deepEqual(await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home }), replacedRecord);

    // 3. 变更后的记录不存活：报错且不覆盖
    await removeServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home });
    await assert.rejects(
      ensureServerStartedWithLock({
        name: LOCAL_SHARED_SERVER_NAME,
        customHome: home,
        ...fast,
        shared: true,
        startServer: async () => {
          await writeServerRecord(deadRecord(home), { customHome: home });
          return childRecord;
        },
      }),
      (err: ActionDockError) => err.code === STORAGE_BUSY && err.details.reason === "instance_mismatch"
    );
    let survivor = await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home });
    assert.notEqual(survivor?.instanceId, "inst-child");
    assert.notEqual(survivor?.instanceId, undefined);

    // 4. 变更后的记录指向非回环地址：不发送令牌、不覆盖、不启动
    let fetchCalls = 0;
    const countingFetch: typeof fetch = (input, init) => {
      fetchCalls += 1;
      return fetch(input, init);
    };
    await removeServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home });
    const hijacked = { ...childRecord, instanceId: "inst-hijacked", url: "http://192.0.2.10:5177" };
    await assert.rejects(
      ensureServerStartedWithLock({
        name: LOCAL_SHARED_SERVER_NAME,
        customHome: home,
        ...fast,
        shared: true,
        liveness: { fetchImpl: countingFetch },
        startServer: async () => {
          await writeServerRecord(hijacked, { customHome: home });
          return childRecord;
        },
      }),
      (err: ActionDockError) => err.code === STORAGE_BUSY && err.details.reason === "not_loopback"
    );
    assert.equal(fetchCalls, 0, "no request may be sent to a non-loopback record");
    survivor = await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home });
    assert.equal(survivor?.instanceId, "inst-hijacked");
    assert.equal(survivor?.url, hijacked.url);
    await removeServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home });
    assert.equal(existsSync(resolveServerLockPath(LOCAL_SHARED_SERVER_NAME, home)), false);
  });

  it("removes its own record when the started instance fails verification", async () => {
    const home = makeTempDir("ad-srv-verify-");
    await assert.rejects(
      ensureServerStartedWithLock({
        name: LOCAL_SHARED_SERVER_NAME,
        customHome: home,
        ...fast,
      shared: true,
        liveness: { timeoutMs: 200 },
        startServer: async () => createServerRegistryRecord({ name: LOCAL_SHARED_SERVER_NAME, url: "http://127.0.0.1:1", reusable: true }),
      }),
      (err: ActionDockError) => err.code === SERVER_ERROR && /post-start health verification/.test(err.message)
    );
    assert.equal(await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home }), undefined);
  });

  it("lets a cancelled lock holder exit immediately while keeping the lock until the startup task settles, so other waiters reuse the single instance", async () => {
    const home = makeTempDir("ad-srv-cancel-");
    const token = "{{SECRET_x3b9w6rg}}";
    let startCount = 0;
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolveGate) => { releaseGate = resolveGate; });

    const startServer = async () => {
      startCount += 1;
      await gate;
      const server = await startHealthHttpServer({ instanceId: "inst-gated", token, ready: "ok" });
      const record = createServerRegistryRecord({ name: LOCAL_SHARED_SERVER_NAME, url: server.url, token, reusable: true, instanceId: "inst-gated" });
      await writeServerRecord(record, { customHome: home });
      return record;
    };

    const controller = new AbortController();
    const holder = ensureServerStartedWithLock({ name: LOCAL_SHARED_SERVER_NAME, customHome: home, ...fast, shared: true, startServer, signal: controller.signal });
    // 等待持锁者进入启动任务后再取消
    while (startCount === 0) await new Promise((r) => setTimeout(r, 5));
    const waiter = ensureServerStartedWithLock({ name: LOCAL_SHARED_SERVER_NAME, customHome: home, ...fast, shared: true, startServer });

    const cancelStart = Date.now();
    controller.abort();
    await assert.rejects(holder, (err: Error) => err.name === "AbortError");
    assert.ok(Date.now() - cancelStart < 400, "cancelled holder must not wait for the startup task");

    // 等待者此时仍被启动锁阻塞，不得拉起第二个实例
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(startCount, 1);

    releaseGate();
    const waiterResult = await waiter;
    assert.equal(waiterResult.reused, true);
    assert.equal(waiterResult.record.instanceId, "inst-gated");
    assert.equal(startCount, 1);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(existsSync(resolveServerLockPath(LOCAL_SHARED_SERVER_NAME, home)), false);
  });

  it("releases a lock acquisition that completes after its waiter gave up", async () => {
    const home = makeTempDir("ad-srv-cancel-lock-");
    const holder = await acquireServerStartupLock(LOCAL_SHARED_SERVER_NAME, { customHome: home, retryDelayMs: 10 });
    try {
      const controller = new AbortController();
      const pending = ensureServerStartedWithLock({
        name: LOCAL_SHARED_SERVER_NAME,
        customHome: home,
        ...fast,
      shared: true,
        signal: controller.signal,
        startServer: async () => { throw new Error("must not start"); },
      });
      setTimeout(() => controller.abort(), 60);
      await assert.rejects(pending, (err: Error) => err.name === "AbortError");
      assert.equal(existsSync(resolveServerLockPath(LOCAL_SHARED_SERVER_NAME, home)), true, "holder lock must survive waiter cancellation");
    } finally {
      await holder.release();
    }
    // 被放弃的获取请求随后拿到锁时必须立即释放，不留残锁
    const deadline = Date.now() + 3_000;
    while (existsSync(resolveServerLockPath(LOCAL_SHARED_SERVER_NAME, home)) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(existsSync(resolveServerLockPath(LOCAL_SHARED_SERVER_NAME, home)), false);
    const again = await acquireServerStartupLock(LOCAL_SHARED_SERVER_NAME, { customHome: home, acquireTimeoutMs: 1_000 });
    await again.release();
  });

  it("stops retrying the lock acquisition once the waiting caller is cancelled", async () => {
    const home = makeTempDir("ad-srv-cancel-retry-");
    const holder = await acquireServerStartupLock(LOCAL_SHARED_SERVER_NAME, { customHome: home });
    let sleeps = 0;
    const clock: Clock = {
      now: () => new Date(),
      monotonic: () => Date.now(),
      sleep: async (ms: number) => {
        sleeps += 1;
        await new Promise((r) => setTimeout(r, ms));
      },
    };
    const controller = new AbortController();
    const pending = ensureServerStartedWithLock({
      name: LOCAL_SHARED_SERVER_NAME,
      customHome: home,
      shared: true,
      acquireTimeoutMs: 10_000,
      retryDelayMs: 5,
      clock,
      signal: controller.signal,
      startServer: async () => {
        throw new Error("must not start");
      },
    });
    setTimeout(() => controller.abort(), 60);
    const cancelAt = Date.now();
    await assert.rejects(pending, (err: Error) => err.name === "AbortError");
    assert.ok(Date.now() - cancelAt < 400, "cancelled waiter must return promptly");
    const sleepsAtAbort = sleeps;
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(sleeps - sleepsAtAbort <= 1, `acquisition must stop retrying after cancellation (sleeps=${sleeps - sleepsAtAbort})`);
    assert.equal(existsSync(resolveServerLockPath(LOCAL_SHARED_SERVER_NAME, home)), true, "holder lock must survive");
    await holder.release();
    assert.equal(existsSync(resolveServerLockPath(LOCAL_SHARED_SERVER_NAME, home)), false);
  });

  it("rejects a startServer result for a different instance name", async () => {
    const home = makeTempDir("ad-srv-name-");
    await assert.rejects(
      ensureServerStartedWithLock({
        name: LOCAL_SHARED_SERVER_NAME,
        customHome: home,
        ...fast,
      shared: true,
        startServer: async () => createServerRegistryRecord({ name: "other-name", url: "http://127.0.0.1:1", reusable: true }),
      }),
      (err: ActionDockError) => err.code === INVALID_ARGUMENT
    );
    assert.equal(existsSync(resolveServerLockPath(LOCAL_SHARED_SERVER_NAME, home)), false);
  });
});

describe("buildSharedServerLaunchEnv", () => {
  it("keeps host runtime configuration but drops the caller's remote targets, credentials and handoff data", () => {
    const env = buildSharedServerLaunchEnv({
      PATH: "/usr/bin",
      HOME: "/home/tester",
      HTTPS_PROXY: "http://proxy:3128",
      NODE_OPTIONS: "--max-old-space-size=512",
      ACTIONDOCK_HOME: "/home/tester",
      ACTIONDOCK_AUTO_INSTALL: "false",
      ACTIONDOCK_PROFILE: "team",
      ACTIONDOCK_SERVER_URL: "https://remote.example",
      ACTIONDOCK_TOKEN: "{{SECRET_q7tn2xvb}}",
      ACTIONDOCK_TEAM_TOKEN: "{{SECRET_j5wc8hdp}}",
      ACTIONDOCK_RESTART_HANDOFF: "{\"instanceId\":\"x\"}",
      ACTIONDOCK_ALLOW_INSECURE_HTTP: "1",
      ACTIONDOCK_INSECURE: "true",
      ACTIONDOCK_MCP_OPTIONS: "{}",
      ACTIONDOCK_SHARED_AUTO_STARTED: "0",
      UNDEFINED_VALUE: undefined,
    });
    assert.deepEqual(env, {
      PATH: "/usr/bin",
      HOME: "/home/tester",
      HTTPS_PROXY: "http://proxy:3128",
      NODE_OPTIONS: "--max-old-space-size=512",
      ACTIONDOCK_HOME: "/home/tester",
      ACTIONDOCK_AUTO_INSTALL: "false",
      ACTIONDOCK_SHARED_AUTO_STARTED: "1",
    });
    assert.equal(buildSharedServerLaunchEnv({ ACTIONDOCK_HOME: "/a" }, { customHome: "/b" }).ACTIONDOCK_HOME, "/b");
  });
});


describe("ensureServerStartedWithLock legacy mode (non-shared external callers)", () => {
  const fast = { heartbeatMs: 100, acquireTimeoutMs: 5_000, retryDelayMs: 10 };

  it("keeps treating non-reusable, corrupt or unverifiable records as misses and overwrites them with the started record", async () => {
    const home = makeTempDir("ad-srv-legacy-");
    const token = "{{SECRET_b6n3v8ky}}";
    const live = await startHealthHttpServer({ instanceId: "inst-live", token, ready: "ok" });
    // 模拟历史调用方的 startServer：返回与存活实例同一身份的记录，但不自行登记
    const started = createServerRegistryRecord({ name: LOCAL_SHARED_SERVER_NAME, url: live.url, token, reusable: true, instanceId: "inst-live" });
    let startCount = 0;
    const ensure = (overrides: Partial<Parameters<typeof ensureServerStartedWithLock>[0]> = {}) =>
      ensureServerStartedWithLock({
        name: LOCAL_SHARED_SERVER_NAME,
        customHome: home,
        ...fast,
        startServer: async () => {
          startCount += 1;
          return started;
        },
        ...overrides,
      });

    // 不可复用的活实例：历史语义视为未命中并覆盖
    await writeServerRecord(createServerRegistryRecord({ name: LOCAL_SHARED_SERVER_NAME, url: live.url, token, reusable: false, instanceId: "inst-manual" }), { customHome: home });
    let result = await ensure();
    assert.equal(result.reused, false);
    assert.equal(result.health, undefined, "legacy mode without verifyAfterStart returns without a health check");
    assert.equal((await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home }))?.instanceId, "inst-live");
    assert.equal((await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home }))?.reusable, true);
    assert.equal(startCount, 1);

    // requireReusable: false 时允许复用非共享实例
    await writeServerRecord(createServerRegistryRecord({ name: LOCAL_SHARED_SERVER_NAME, url: live.url, token, reusable: false, instanceId: "inst-live" }), { customHome: home });
    result = await ensure({ requireReusable: false });
    assert.equal(result.reused, true);
    assert.equal(result.record.instanceId, "inst-live");
    assert.equal(startCount, 1);

    // 损坏记录：历史语义视为未命中并覆盖
    writeRawRecord(home, "{broken");
    result = await ensure({ verifyAfterStart: true });
    assert.equal(result.reused, false);
    assert.deepEqual(result.health?.instanceId, "inst-live");
    assert.equal((await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home }))?.reusable, true);
    assert.equal(startCount, 2);
  });

  it("removes its own record when verifyAfterStart fails", async () => {
    const home = makeTempDir("ad-srv-legacy-verify-");
    await assert.rejects(
      ensureServerStartedWithLock({
        name: LOCAL_SHARED_SERVER_NAME,
        customHome: home,
        ...fast,
        verifyAfterStart: true,
        liveness: { timeoutMs: 200 },
        startServer: async () => createServerRegistryRecord({ name: LOCAL_SHARED_SERVER_NAME, url: "http://127.0.0.1:1", reusable: true }),
      }),
      (err: ActionDockError) => err.code === SERVER_ERROR && /post-start health verification/.test(err.message)
    );
    assert.equal(await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: home }), undefined);
  });
});

describe("RotatingFileLogWriter (bounded dual-file rotating log)", () => {
  it("rotates between .log and .log.1 while strictly capping each file size", async () => {
    const home = makeTempDir("ad-srv-log-");
    const logPath = resolveServerLogPath(LOCAL_SHARED_SERVER_NAME, home);
    const backupPath = `${logPath}.1`;
    const maxFileBytes = 256;

    const writer = RotatingFileLogWriter.forServer(LOCAL_SHARED_SERVER_NAME, {
      customHome: home,
      maxFileBytes,
    });

    try {
      for (let i = 1; i <= 30; i++) {
        await writer.writeLine(`line-${String(i).padStart(2, "0")}: ${"x".repeat(40)}`);
      }
      // Also write an oversized single line (> maxFileBytes)
      await writer.writeLine(`oversized-${"Z".repeat(400)}`);
      await writer.flush();
    } finally {
      await writer.close();
    }

    assert.equal(existsSync(logPath), true);
    assert.equal(existsSync(backupPath), true);

    const mainSize = statSync(logPath).size;
    const backupSize = statSync(backupPath).size;
    assert.ok(mainSize <= maxFileBytes, `main log ${mainSize} exceeded ${maxFileBytes}`);
    assert.ok(backupSize <= maxFileBytes, `backup log ${backupSize} exceeded ${maxFileBytes}`);

    const tail = await readRotatingServerLogs(logPath, { maxLines: 2 });
    assert.ok(tail.includes("ZZZZ"));
  });
});

describe("ServerIdleTracker", () => {
  it("tracks streams and requests, cancels grace timer on new activity, handles idempotent release, and triggers once after grace", async () => {
    let triggeredCount = 0;
    const tracker = new ServerIdleTracker({
      graceMs: 80,
      enabled: true,
      onIdleTimeout: () => {
        triggeredCount += 1;
      },
    });

    try {
      const releaseStream = tracker.acquireStream();
      const releaseReq = tracker.acquireRequest();

      assert.equal(tracker.getSnapshot().activeStreams, 1);
      assert.equal(tracker.getSnapshot().activeRequests, 1);
      assert.equal(tracker.getSnapshot().totalActive, 2);
      assert.equal(tracker.getSnapshot().graceTimerActive, false);

      // Releasing request while stream stays open must NOT start grace timer
      releaseReq();
      releaseReq(); // idempotent double release
      assert.equal(tracker.getSnapshot().activeRequests, 0);
      assert.equal(tracker.getSnapshot().totalActive, 1);
      assert.equal(tracker.getSnapshot().graceTimerActive, false);

      await new Promise((r) => setTimeout(r, 110));
      assert.equal(triggeredCount, 0);

      // Releasing last stream starts grace timer
      releaseStream();
      assert.equal(tracker.getSnapshot().totalActive, 0);
      assert.equal(tracker.getSnapshot().graceTimerActive, true);

      // Activity arriving mid-grace cancels grace timer
      await new Promise((r) => setTimeout(r, 35));
      const releaseReq2 = tracker.acquireRequest();
      assert.equal(tracker.getSnapshot().graceTimerActive, false);

      await new Promise((r) => setTimeout(r, 100));
      assert.equal(triggeredCount, 0);

      // Release and let full grace period elapse
      releaseReq2();
      assert.equal(tracker.getSnapshot().graceTimerActive, true);

      await new Promise((r) => setTimeout(r, 130));
      assert.equal(triggeredCount, 1);
      assert.equal(tracker.getSnapshot().triggered, true);
    } finally {
      tracker.dispose();
    }
  });

  it("never triggers idle shutdown when enabled is false", async () => {
    let triggeredCount = 0;
    const tracker = new ServerIdleTracker({
      graceMs: 40,
      enabled: false,
      onIdleTimeout: () => {
        triggeredCount += 1;
      },
    });

    try {
      tracker.arm();
      const release = tracker.acquireStream();
      release();
      await new Promise((r) => setTimeout(r, 90));
      assert.equal(triggeredCount, 0);
      assert.equal(tracker.getSnapshot().graceTimerActive, false);
    } finally {
      tracker.dispose();
    }
  });
});
