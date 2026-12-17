import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineAction, type ProcessAPI, type RuntimeAPI } from "@actiondock/sdk";
import { DefaultExecutionService } from "../src/execution/service";
import { WorkerGenerationRunner } from "../src/execution/worker-executor";
import type {
  SessionCallAuthorizer,
  SessionCallBinding,
  SessionCallScope,
  SessionRunOutcome,
} from "../src/execution/types";
import { ActionDockError, IDEMPOTENCY_CONFLICT, INVALID_ARGUMENT } from "../src/errors";
import { createInvocationContext, type InvocationContext } from "../src/invocation/types";
import { SqliteRuntimeStorage } from "../src/storage/sqlite";
import { createPackageIdentity } from "../src/runtime/identity";

/**
 * 第三阶段编排上下文：ExecutionService 对宿主会话授权工厂的装配与收尾。
 * - 工厂在 owner、runId 与 signal 确定后恰好调用一次，早于此的快速失败不登记在用标记；
 * - 动作收到宿主装配的 ctx.runtime，未提供工厂的旧宿主 ctx.runtime 保持 undefined；
 * - 成功、失败、取消与 Worker 崩溃分别结算，settle 先于进程归属释放，真实交付结果传给 dispose；
 * - 子调用不继承会话授权。
 */

interface FakeRuntime {
  runtime: RuntimeAPI;
  calls: Array<{ method: string; input: unknown }>;
}

function createFakeRuntime(session?: { leaseId: string; processId: string; expiresAt: string }): FakeRuntime {
  const calls: FakeRuntime["calls"] = [];
  const view = {
    leaseId: "lease-1",
    processId: "proc-1",
    createdAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2026-01-01T00:15:00.000Z",
  };
  const runtime: RuntimeAPI = {
    ...(session ? { session: Object.freeze({ ...session }) } : {}),
    acquireLease: async (input) => {
      calls.push({ method: "acquireLease", input });
      return { ...view, processId: input.processId };
    },
    renewLease: async (input) => {
      calls.push({ method: "renewLease", input });
      return { ...view, ...(input.leaseId ? { leaseId: input.leaseId } : {}), cappedByLifetime: false };
    },
    releaseLease: async (input) => {
      calls.push({ method: "releaseLease", input });
      return { leaseId: input.leaseId, reason: "released", released: true };
    },
  };
  return { runtime, calls };
}

/** 宿主授权工厂：带幂等指纹的可调用对象（指纹为摘要，不含明文 sessionId） */
function authorizer(
  fingerprint: string,
  factory: (scope: SessionCallScope) => SessionCallBinding
): SessionCallAuthorizer {
  return Object.assign(factory, { fingerprint });
}

/** 收尾在结果返回后的 finally 中执行：按条件等待其落地，不用固定长睡眠 */
async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function createTrackedProcess(events: string[]): ProcessAPI {
  return {
    runScoped: true,
    dispose: async (outcome?: string) => {
      events.push(`dispose:${outcome}`);
    },
  } as unknown as ProcessAPI;
}

describe("ExecutionService 会话调用上下文", () => {
  const storages: SqliteRuntimeStorage[] = [];
  const services: DefaultExecutionService[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const service of services.splice(0)) {
      await service.close();
    }
    for (const storage of storages.splice(0)) {
      storage.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });

  function createService(options?: { actions?: Map<string, any>; projectConfig?: any }) {
    const storage = new SqliteRuntimeStorage({ packageId: "test.session-ctx", dbPath: ":memory:" });
    storages.push(storage);
    const service = new DefaultExecutionService({
      identity: createPackageIdentity({ id: "test.session-ctx", instanceId: "inst-1", generation: "gen-1" }),
      storage,
      actions: options?.actions,
      projectConfig: options?.projectConfig,
    });
    services.push(service);
    return service;
  }

  function createContext(
    session?: InvocationContext["session"],
    process?: ProcessAPI,
    requestId?: string
  ): InvocationContext {
    return createInvocationContext({
      package: createPackageIdentity({ id: "test.session-ctx", instanceId: "inst-1", generation: "gen-1" }),
      tenantId: "tenant-a",
      principalId: "principal-a",
      process,
      requestId,
      session,
    });
  }

  it("工厂在 owner、runId 与 signal 确定后调用一次，动作收到装配的 runtime，成功后先 settle 再释放进程归属", async () => {
    const events: string[] = [];
    const scopes: SessionCallScope[] = [];
    const outcomes: SessionRunOutcome[] = [];
    const fake = createFakeRuntime();
    let actionRuntime: RuntimeAPI | undefined;
    const executed: string[] = [];
    const service = createService({
      actions: new Map([
        [
          "open",
          defineAction({
            run: async (_input, ctx) => {
              executed.push("open");
              actionRuntime = ctx.runtime;
              const lease = await ctx.runtime!.acquireLease({ processId: "proc-9", ttl: "15m" });
              return { leaseId: lease.leaseId, runId: ctx.run.id, hasSession: ctx.runtime!.session !== undefined };
            },
          }),
        ],
      ]),
    });

    const binding: SessionCallBinding = {
      operation: "open",
      runtime: fake.runtime,
      settle: async (outcome) => {
        outcomes.push(outcome);
        events.push("settle");
      },
    };

    const result = await service.execute(
      "open",
      {},
      createContext(authorizer("fp-open", (scope) => {
        scopes.push(scope);
        return binding;
      }))
    );

    assert.strictEqual(result.ok, true, result.ok ? undefined : result.error?.message);
    assert.deepStrictEqual(executed, ["open"]);
    assert.strictEqual(scopes.length, 1);
    assert.strictEqual(scopes[0].runId, result.runId);
    assert.strictEqual(scopes[0].rootRunId, result.runId);
    assert.strictEqual(scopes[0].identity.instanceId, "inst-1");
    assert.strictEqual(scopes[0].identity.generation, "gen-1");
    assert.deepStrictEqual(scopes[0].owner, {
      tenantId: "tenant-a",
      principalId: "principal-a",
      packageInstanceId: "inst-1",
      generationId: "gen-1",
    });
    assert.strictEqual(scopes[0].signal.aborted, false);
    assert.strictEqual(actionRuntime, fake.runtime);
    assert.deepStrictEqual(fake.calls, [{ method: "acquireLease", input: { processId: "proc-9", ttl: "15m" } }]);
    await waitFor(() => outcomes.length === 1 && events.length === 1);
    assert.deepStrictEqual(outcomes, ["succeeded"]);
    assert.deepStrictEqual(events, ["settle"]);
  });

  it("失败与取消分别结算为 failed 与 cancelled，进程归属按失败释放并带真实结果", async () => {
    const events: string[] = [];
    const outcomes: SessionRunOutcome[] = [];
    const fake = createFakeRuntime();
    const binding: SessionCallBinding = {
      operation: "use",
      runtime: fake.runtime,
      settle: (outcome) => {
        outcomes.push(outcome);
        events.push(`settle:${outcome}`);
      },
    };
    const session = authorizer("fp-use", () => binding);

    const failing = createService({
      actions: new Map([
        ["boom", defineAction({ run: async () => { throw new Error("business failed"); } })],
      ]),
    });
    const failedCtx = createContext(session, createTrackedProcess(events));
    const failed = await failing.execute("boom", {}, failedCtx);
    assert.strictEqual(failed.ok, false);
    await waitFor(() => outcomes.length === 1 && events.length === 2);
    assert.deepStrictEqual(outcomes, ["failed"]);
    assert.deepStrictEqual(events, ["settle:failed", "dispose:failed"]);

    outcomes.length = 0;
    events.length = 0;
    const hanging = createService({
      actions: new Map([
        [
          "wait",
          defineAction({
            run: (_input, ctx) =>
              new Promise((_resolve, reject) => {
                ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true });
              }),
          }),
        ],
      ]),
    });
    const pendingCtx = createContext(session, createTrackedProcess(events));
    const ticket = await hanging.start("wait", {}, pendingCtx);
    assert.strictEqual(ticket.cancel("user cancelled"), true);
    const cancelled = await ticket.result!;
    assert.strictEqual(cancelled.ok, false);
    assert.strictEqual(cancelled.error?.code, "ACTION_CANCELLED");
    await waitFor(() => outcomes.length === 1 && events.length === 2);
    assert.deepStrictEqual(outcomes, ["cancelled"]);
    assert.deepStrictEqual(events, ["settle:cancelled", "dispose:failed"]);
  });

  it("输入校验失败与缺动作的快速失败路径不调用授权工厂", async () => {
    let authorizerCalls = 0;
    const session = authorizer("fp-never", () => {
      authorizerCalls += 1;
      throw new Error("must not be called");
    });
    const service = createService({
      actions: new Map([
        [
          "strict",
          defineAction({
            inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
            run: async () => ({ ok: true }),
          }),
        ],
      ]),
    });

    const invalid = await service.execute("strict", { wrong: 1 }, createContext(session));
    assert.strictEqual(invalid.ok, false);
    const missing = await service.execute("missing", {}, createContext(session));
    assert.strictEqual(missing.ok, false);
    assert.strictEqual(authorizerCalls, 0);
  });

  it("未提供工厂的旧宿主行为：动作侧 ctx.runtime 为 undefined，进程归属仍收到真实结果", async () => {
    const events: string[] = [];
    let runtimeInAction: RuntimeAPI | undefined | null = null;
    const service = createService({
      actions: new Map([
        ["plain", defineAction({ run: async (_input, ctx) => { runtimeInAction = ctx.runtime ?? null; return { done: true }; } })],
      ]),
    });
    const ctx = createContext(undefined, createTrackedProcess(events));
    const result = await service.execute("plain", {}, ctx);
    assert.strictEqual(result.ok, true);
    assert.strictEqual(runtimeInAction, null);
    await waitFor(() => events.length === 1);
    assert.deepStrictEqual(events, ["dispose:succeeded"]);
  });

  it("工厂拒绝时尚未派发业务：返回失败票据、不执行动作、不调用 settle", async () => {
    let executed = 0;
    const fake = createFakeRuntime();
    const service = createService({
      actions: new Map([["open", defineAction({ run: async () => { executed += 1; return {}; } })]]),
    });
    const result = await service.execute(
      "open",
      {},
      createContext(
        authorizer("fp-rejected", () => {
          const err = new Error("session not found") as Error & { code: string; details?: unknown };
          err.code = "NOT_FOUND";
          err.details = { reason: "expired" };
          throw err;
        })
      )
    );
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.error?.code, "NOT_FOUND");
    assert.strictEqual(executed, 0);
    assert.deepStrictEqual(fake.calls, []);
    const record = await service.get(result.runId);
    assert.strictEqual(record?.status, "failed");
    assert.strictEqual(service.getActiveHandle(result.runId), undefined);
  });

  it("上下文装配失败时先结算会话再抛出，在用标记不泄漏", async () => {
    const outcomes: SessionRunOutcome[] = [];
    const fake = createFakeRuntime();
    const service = createService({
      actions: new Map([["open", defineAction({ run: async () => ({}) })]]),
      // 非法配置模板声明：RuntimeConfig 构造即拒绝，模拟上下文装配失败
      projectConfig: { id: "test.session-ctx", config: { "servers.*": { env: "SERVERS_ENV" } } },
    });
    await assert.rejects(
      () =>
        service.execute(
          "open",
          {},
          createContext(authorizer("fp-open", () => ({
            operation: "open",
            runtime: fake.runtime,
            settle: (outcome) => {
              outcomes.push(outcome);
            },
          })))
        ),
      (err: any) => err?.code === "MANIFEST_INVALID"
    );
    assert.deepStrictEqual(outcomes, ["failed"]);
  });

  it("子调用上下文不继承会话授权工厂", async () => {
    const childContexts: InvocationContext[] = [];
    const fake = createFakeRuntime();
    const service = createService({
      actions: new Map([
        [
          "parent",
          defineAction({
            run: async (_input, ctx) => {
              await ctx.actions.invoke("child", {});
              return { done: true };
            },
          }),
        ],
      ]),
    });
    service.setActionInvoker(async (_child, _input, childContext) => {
      childContexts.push(childContext);
      return { child: true };
    });
    const outcomes: SessionRunOutcome[] = [];
    const result = await service.execute(
      "parent",
      {},
      createContext(authorizer("fp-open", () => ({
        operation: "open",
        runtime: fake.runtime,
        settle: (outcome) => {
          outcomes.push(outcome);
        },
      })))
    );
    assert.strictEqual(result.ok, true, result.ok ? undefined : result.error?.message);
    assert.strictEqual(childContexts.length, 1);
    assert.strictEqual("session" in childContexts[0], false);
    await waitFor(() => outcomes.length === 1);
    assert.deepStrictEqual(outcomes, ["succeeded"]);
  });

  it("use 调用的只读 session 引用原样到达动作", async () => {
    const fake = createFakeRuntime({ leaseId: "lease-7", processId: "proc-7", expiresAt: "2026-01-01T00:15:00.000Z" });
    let seen: unknown;
    const service = createService({
      actions: new Map([
        [
          "click",
          defineAction({
            run: async (_input, ctx) => {
              seen = ctx.runtime!.session;
              const renewed = await ctx.runtime!.renewLease({ ttl: "5m" });
              return { leaseId: renewed.leaseId };
            },
          }),
        ],
      ]),
    });
    const result = await service.execute(
      "click",
      {},
      createContext(authorizer("fp-use", () => ({
        operation: "use",
        runtime: fake.runtime,
        settle: () => {},
      })))
    );
    assert.strictEqual(result.ok, true);
    assert.deepStrictEqual(seen, { leaseId: "lease-7", processId: "proc-7", expiresAt: "2026-01-01T00:15:00.000Z" });
    assert.deepStrictEqual(fake.calls, [{ method: "renewLease", input: { ttl: "5m" } }]);
  });

  it("会话指纹纳入幂等身份：同一 requestId 换会话报冲突，同会话回放原票据且不重复挂占位", async () => {
    let executed = 0;
    let settleCalls = 0;
    let authorizerCalls = 0;
    const fake = createFakeRuntime();
    const service = createService({
      actions: new Map([["open", defineAction({ run: async () => { executed += 1; return { n: executed }; } })]]),
    });
    const make = (fingerprint: string) =>
      authorizer(fingerprint, () => {
        authorizerCalls += 1;
        return { operation: "open", runtime: fake.runtime, settle: () => { settleCalls += 1; } };
      });

    const first = await service.execute("open", { url: "x" }, createContext(make("fp-session-a"), undefined, "req-1"));
    assert.strictEqual(first.ok, true);

    const replay = await service.execute("open", { url: "x" }, createContext(make("fp-session-a"), undefined, "req-1"));
    assert.strictEqual(replay.ok, true);
    assert.strictEqual(replay.runId, first.runId, "同会话同 requestId 回放原票据");
    assert.strictEqual(executed, 1);
    assert.strictEqual(authorizerCalls, 1, "幂等命中不得重复挂占位");
    await waitFor(() => settleCalls === 1);
    assert.strictEqual(settleCalls, 1, "幂等命中不得重复结算会话");

    await assert.rejects(
      () => service.execute("open", { url: "x" }, createContext(make("fp-session-b"), undefined, "req-1")),
      (err: unknown) => err instanceof ActionDockError && err.code === IDEMPOTENCY_CONFLICT
    );
    assert.strictEqual(executed, 1);
    assert.strictEqual(authorizerCalls, 1);

    // 无指纹的授权工厂在受理前被拒绝
    await assert.rejects(
      () => service.execute("open", {}, createContext(authorizer("   ", () => ({ operation: "open", runtime: fake.runtime, settle: () => {} })))),
      (err: unknown) => err instanceof ActionDockError && err.code === INVALID_ARGUMENT && /fingerprint/.test(err.message)
    );
    assert.strictEqual(authorizerCalls, 1);
  });

  it("Worker 取得租约后异常退出：结算为 crashed、进程归属按失败释放，失败创建的会话不按成功交付保留", { timeout: 30000 }, async () => {
    const pkgRoot = mkdtempSync(join(tmpdir(), "ad-session-crash-"));
    tempDirs.push(pkgRoot);
    mkdirSync(join(pkgRoot, "actions"), { recursive: true });
    // 可控退出信号：动作在 Worker 线程内取得租约后 process.exit，不执行外部命令
    writeFileSync(
      join(pkgRoot, "actions", "crash-open.ts"),
      `export default {
  async run(_input, ctx) {
    await ctx.runtime.acquireLease({ processId: "proc-1", ttl: "15m" });
    process.exit(42);
  },
};
`,
      "utf-8"
    );
    writeFileSync(
      join(pkgRoot, "actiondock.json"),
      JSON.stringify({
        id: "test.session-ctx",
        name: "test.session-ctx",
        version: "1.0.0",
        actions: { "crash-open": { entry: "actions/crash-open.ts" } },
      }),
      "utf-8"
    );

    const storage = new SqliteRuntimeStorage({ packageId: "test.session-ctx", dbPath: ":memory:" });
    storages.push(storage);
    const runner = new WorkerGenerationRunner({ packageId: "test.session-ctx", packageRoot: pkgRoot });
    const service = new DefaultExecutionService({
      identity: createPackageIdentity({ id: "test.session-ctx", instanceId: "inst-1", generation: "gen-1" }),
      storage,
      actionResolver: runner.createActionResolver(),
    });
    services.push(service);

    // 宿主结算视角：非 succeeded 一律按失败交付补偿，不得把崩溃运行的租约当作已交付
    const timeline: string[] = [];
    const outcomes: SessionRunOutcome[] = [];
    const delivered: boolean[] = [];
    const fake = createFakeRuntime();
    try {
      const result = await service.execute(
        "crash-open",
        {},
        createContext(
          authorizer("fp-crash", () => ({
            operation: "open",
            runtime: fake.runtime,
            settle: (outcome) => {
              outcomes.push(outcome);
              timeline.push(`settle:${outcome}`);
              delivered.push(outcome === "succeeded");
            },
          })),
          createTrackedProcess(timeline)
        )
      );

      assert.strictEqual(result.ok, false);
      assert.strictEqual(result.error?.code, "EXECUTION_FAILED");
      assert.strictEqual((result.error?.details as any)?.workerCrash, true);
      assert.strictEqual((result.error?.details as any)?.exitCode, 42);
      assert.deepStrictEqual(fake.calls, [{ method: "acquireLease", input: { processId: "proc-1", ttl: "15m" } }]);

      await waitFor(() => outcomes.length === 1 && timeline.length === 2);
      assert.deepStrictEqual(outcomes, ["crashed"]);
      assert.deepStrictEqual(delivered, [false]);
      assert.deepStrictEqual(timeline, ["settle:crashed", "dispose:failed"]);
      assert.strictEqual(runner.crashCount, 1);
    } finally {
      await runner.terminateNow();
    }
  });
});
