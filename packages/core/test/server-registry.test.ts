import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INVALID_ARGUMENT } from "../src/errors";
import {
  acquireServerStartupLock,
  checkServerLiveness,
  cleanupServerRuntimeFiles,
  createServerRegistryRecord,
  discoverReusableServer,
  ensureServerStartedWithLock,
  listServerRecords,
  LOCAL_SHARED_SERVER_NAME,
  readRotatingServerLogs,
  readServerRecord,
  removeServerRecord,
  resolveServerLockPath,
  resolveServerLogPath,
  resolveServerRecordPath,
  RotatingFileLogWriter,
  ServerIdleTracker,
  writeServerRecord,
} from "../src/server/registry";

const tempDirs: string[] = [];
const activeServers: Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startHealthHttpServer(opts: {
  instanceId: string;
  token: string;
}): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    if (req.url === "/health") {
      if (opts.token && req.headers.authorization !== `Bearer ${opts.token}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: { code: "UNAUTHORIZED" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          status: "healthy",
          instanceId: opts.instanceId,
        })
      );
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
        verifyAfterStart: true,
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
