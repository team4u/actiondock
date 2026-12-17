import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActionContext, RuntimeAPI } from "@actiondock/sdk";
import { ActionDockError, CAPABILITY_UNAVAILABLE, INVALID_ARGUMENT } from "../src/errors";
import {
  WorkerGenerationRunner,
  assertRuntimeRpcInput,
} from "../src/execution/worker-executor";
import { createActionContext } from "../src/runtime/context";
import { SqliteRuntimeStorage } from "../src/storage/sqlite";

/**
 * 第三阶段 Worker 侧运行时能力：
 * - 主线程注入 ctx.runtime 时，Worker 内经 RPC 代理取得租约能力与只读 session，身份只来自主线程；
 * - 未注入时 Worker 内 ctx.runtime 为 undefined，旧宿主行为不变；
 * - 调用取消信号驱动在途租约请求收尾；RPC 入参不接受 Worker 自报身份；未注入能力时明确拒绝。
 */

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeLeasePackage(root: string): void {
  mkdirSync(join(root, "actions"), { recursive: true });
  const actions: Record<string, { entry: string }> = {};
  const sources: Record<string, string> = {
    open: `
export default {
  async run(_input, ctx) {
    const lease = await ctx.runtime.acquireLease({ processId: "proc-1", ttl: "15m" });
    const released = await ctx.runtime.releaseLease({ leaseId: lease.leaseId });
    return { leaseId: lease.leaseId, hasSession: ctx.runtime.session !== undefined, released: released.released };
  },
};`,
    use: `
export default {
  async run(_input, ctx) {
    const session = ctx.runtime.session;
    const renewed = await ctx.runtime.renewLease({ ttl: "5m" });
    const closed = await ctx.runtime.releaseLease({ leaseId: session.leaseId, graceMs: 10 });
    return { session, renewed: renewed.leaseId, closed: closed.reason };
  },
};`,
    absent: `
export default {
  async run(_input, ctx) {
    return { hasRuntime: ctx.runtime !== undefined };
  },
};`,
    pending: `
export default {
  async run(_input, ctx) {
    return await ctx.runtime.acquireLease({ processId: "proc-1", ttl: "15m" });
  },
};`,
  };
  for (const [id, code] of Object.entries(sources)) {
    actions[id] = { entry: `actions/${id}.ts` };
    writeFileSync(join(root, `actions/${id}.ts`), code, "utf-8");
  }
  writeFileSync(
    join(root, "actiondock.json"),
    JSON.stringify({ id: "demo.worker.lease", name: "demo.worker.lease", version: "1.0.0", actions }, null, 2),
    "utf-8"
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

/** 按条件轮询等待（短间隔），超时返回 false */
async function waitFor(condition: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return condition();
}

interface RuntimeCall {
  method: string;
  input: any;
}

function createFakeRuntime(
  session?: { leaseId: string; processId: string; expiresAt: string },
  abortSignal?: AbortSignal
): { runtime: RuntimeAPI; calls: RuntimeCall[] } {
  const calls: RuntimeCall[] = [];
  const view = {
    leaseId: "lease-77",
    processId: "proc-1",
    createdAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2026-01-01T00:15:00.000Z",
  };
  const runtime: RuntimeAPI = {
    ...(session ? { session: Object.freeze({ ...session }) } : {}),
    acquireLease: async (input) => {
      calls.push({ method: "acquireLease", input });
      if (abortSignal) {
        return await new Promise((_resolve, reject) => {
          const onAbort = () => reject(abortSignal.reason);
          if (abortSignal.aborted) {
            onAbort();
          } else {
            abortSignal.addEventListener("abort", onAbort, { once: true });
          }
        });
      }
      return { ...view };
    },
    renewLease: async (input) => {
      calls.push({ method: "renewLease", input });
      return { ...view, leaseId: input.leaseId ?? view.leaseId, cappedByLifetime: false };
    },
    releaseLease: async (input) => {
      calls.push({ method: "releaseLease", input });
      return { leaseId: input.leaseId, reason: "released", released: true };
    },
  };
  return { runtime, calls };
}

describe("Worker 侧运行时租约能力", () => {
  it("主线程注入 runtime 时 Worker 经 RPC 代理取得租约能力与只读 session，入参原样到达主线程", { timeout: 30000 }, async () => {
    const pkgRoot = makeTempDir("ad-worker-lease-");
    writeLeasePackage(pkgRoot);
    const storage = new SqliteRuntimeStorage({ dbPath: ":memory:", packageId: "demo.worker.lease" });
    const openFake = createFakeRuntime();
    const useFake = createFakeRuntime({ leaseId: "lease-77", processId: "proc-1", expiresAt: "2026-01-01T00:15:00.000Z" });
    const runner = new WorkerGenerationRunner({ packageId: "demo.worker.lease", packageRoot: pkgRoot });
    try {
      const openCtx = createActionContext({ storage, runtime: openFake.runtime, runId: "run-open" });
      const openResult: any = await runner.execute("open", {}, openCtx);
      assert.strictEqual(openResult.hasSession, false);
      assert.strictEqual(openResult.released, true);
      assert.deepStrictEqual(openFake.calls, [
        { method: "acquireLease", input: { processId: "proc-1", ttl: "15m" } },
        { method: "releaseLease", input: { leaseId: "lease-77" } },
      ]);

      const useCtx = createActionContext({ storage, runtime: useFake.runtime, runId: "run-use" });
      const useResult: any = await runner.execute("use", {}, useCtx);
      assert.deepStrictEqual(useResult.session, {
        leaseId: "lease-77",
        processId: "proc-1",
        expiresAt: "2026-01-01T00:15:00.000Z",
      });
      assert.strictEqual(useResult.renewed, "lease-77");
      assert.strictEqual(useResult.closed, "released");
      assert.deepStrictEqual(useFake.calls, [
        { method: "renewLease", input: { ttl: "5m" } },
        { method: "releaseLease", input: { leaseId: "lease-77", graceMs: 10 } },
      ]);
    } finally {
      await runner.terminateNow();
      storage.close();
    }
  });

  it("未注入 runtime 的调用在 Worker 内 ctx.runtime 为 undefined，旧宿主行为不变", { timeout: 30000 }, async () => {
    const pkgRoot = makeTempDir("ad-worker-lease-");
    writeLeasePackage(pkgRoot);
    const storage = new SqliteRuntimeStorage({ dbPath: ":memory:", packageId: "demo.worker.lease" });
    const runner = new WorkerGenerationRunner({ packageId: "demo.worker.lease", packageRoot: pkgRoot });
    try {
      const result: any = await runner.execute("absent", {}, createActionContext({ storage }));
      assert.deepStrictEqual(result, { hasRuntime: false });
    } finally {
      await runner.terminateNow();
      storage.close();
    }
  });

  it("调用取消时在途租约请求随调用信号收尾，不残留等待", { timeout: 30000 }, async () => {
    const pkgRoot = makeTempDir("ad-worker-lease-");
    writeLeasePackage(pkgRoot);
    const storage = new SqliteRuntimeStorage({ dbPath: ":memory:", packageId: "demo.worker.lease" });
    const controller = new AbortController();
    const fake = createFakeRuntime(undefined, controller.signal);
    const runner = new WorkerGenerationRunner({ packageId: "demo.worker.lease", packageRoot: pkgRoot });
    try {
      const ctx = createActionContext({ storage, runtime: fake.runtime, runId: "run-pending", signal: controller.signal });
      const pending = runner.execute("pending", {}, ctx);
      // 以事件与状态等待在途请求到达主线程，不用固定长睡眠替代
      const reachedMain = await waitFor(() => fake.calls.length === 1, 10_000);
      assert.strictEqual(reachedMain, true, "acquireLease should reach the main thread");
      controller.abort(new Error("caller cancelled"));
      await assert.rejects(pending, /caller cancelled/);
      assert.strictEqual(runner.activeCallsCount, 0);
    } finally {
      await runner.terminateNow();
      storage.close();
    }
  });

  it("Worker 伪造 runtime RPC 自报身份被拒绝，未注入能力时明确返回 CAPABILITY_UNAVAILABLE", { timeout: 30000 }, async () => {
    const pkgRoot = makeTempDir("ad-worker-lease-");
    writeLeasePackage(pkgRoot);
    const runner = new WorkerGenerationRunner({ packageId: "demo.worker.lease", packageRoot: pkgRoot });
    try {
      // 直接驱动主线程 RPC 处理器：已登记调用但未注入 runtime
      const posted: any[] = [];
      (runner as any).port = { postMessage: (msg: unknown) => posted.push(msg) };
      const callId = "call-test";
      const ctx = createActionContext({ storage: new SqliteRuntimeStorage({ dbPath: ":memory:", packageId: "demo.worker.lease" }) });
      (runner as any).activeCalls.set(callId, {
        callId,
        actionId: "forged",
        ctx,
        resolve: () => {},
        reject: () => {},
        rpcControllers: new Map(),
      });

      await (runner as any).handleRpcMessage({
        type: "rpc",
        callId,
        rpcId: "r1",
        domain: "runtime",
        method: "acquireLease",
        args: [{ processId: "proc-1", ttl: "15m", owner: { tenantId: "admin" } }],
      });
      assert.strictEqual(posted.length, 1);
      assert.strictEqual(posted[0].ok, false);
      assert.strictEqual(posted[0].error.code, INVALID_ARGUMENT);
      assert.match(posted[0].error.message, /rejects field 'owner'/);

      posted.length = 0;
      await (runner as any).handleRpcMessage({
        type: "rpc",
        callId,
        rpcId: "r2",
        domain: "runtime",
        method: "acquireLease",
        args: [{ processId: "proc-1", ttl: "15m" }],
      });
      assert.strictEqual(posted[0].ok, false);
      assert.strictEqual(posted[0].error.code, CAPABILITY_UNAVAILABLE);
      assert.match(posted[0].error.message, /not available for this call/);

      posted.length = 0;
      await (runner as any).handleRpcMessage({
        type: "rpc",
        callId,
        rpcId: "r3",
        domain: "runtime",
        method: "settleRun",
        args: [{}],
      });
      assert.strictEqual(posted[0].error.code, INVALID_ARGUMENT);
      assert.match(posted[0].error.message, /Unsupported runtime RPC method 'settleRun'/);

      // 注入后：合法入参到达主线程 runtime，自报字段仍在调用前被拒绝
      const fake = createFakeRuntime();
      (runner as any).activeCalls.get(callId).ctx = createActionContext({ storage: new SqliteRuntimeStorage({ dbPath: ":memory:", packageId: "demo.worker.lease" }), runtime: fake.runtime });
      posted.length = 0;
      await (runner as any).handleRpcMessage({
        type: "rpc",
        callId,
        rpcId: "r4",
        domain: "runtime",
        method: "renewLease",
        args: [{ ttl: "5m", session: { leaseId: "x" } }],
      });
      assert.strictEqual(posted[0].error.code, INVALID_ARGUMENT);
      posted.length = 0;
      await (runner as any).handleRpcMessage({
        type: "rpc",
        callId,
        rpcId: "r5",
        domain: "runtime",
        method: "renewLease",
        args: [{ ttl: "5m" }],
      });
      assert.strictEqual(posted[0].ok, true);
      assert.strictEqual(posted[0].value.leaseId, "lease-77");
      assert.deepStrictEqual(fake.calls, [{ method: "renewLease", input: { ttl: "5m" } }]);
    } finally {
      await runner.terminateNow();
    }
  });

  it("RPC 入参边界：非对象、多余参数与未知方法均拒绝", () => {
    for (const args of [[], [{ processId: "p", ttl: "1m" }, "extra"], ["text"], [null], [[{ processId: "p" }]]]) {
      assert.throws(
        () => assertRuntimeRpcInput("acquireLease", args as unknown[]),
        (err: unknown) => err instanceof ActionDockError && err.code === INVALID_ARGUMENT && /single plain input object/.test(err.message)
      );
    }
    assert.throws(
      () => assertRuntimeRpcInput("releaseLease", [{ leaseId: "l", graceMs: 5, use: {} }]),
      /rejects field 'use'/
    );
    assert.throws(() => assertRuntimeRpcInput("forCall", [{}]), /Unsupported runtime RPC method/);
    assert.doesNotThrow(() => assertRuntimeRpcInput("releaseLease", [{ leaseId: "l", graceMs: 5 }]));
  });
});
