import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { it } from "node:test";
import { defineAction } from "@actiondock/sdk";
import { ACTION_CANCELLED, ACTION_TIMEOUT, EXECUTION_CONCURRENCY_LIMIT, INVALID_ARGUMENT, SERVICE_CLOSED } from "../src/errors";
import { DefaultPackageRuntime } from "../src/package/runtime";
import { createMemoryHost, makeMemoryPackage } from "./helpers/runtime-fixtures";

it("counts preparation and async execution, and allows an admitted root to invoke children while draining", async () => {
  const preparing = Promise.withResolvers<void>();
  const prepared = Promise.withResolvers<void>();
  const callChild = Promise.withResolvers<void>();
  const childStarted = Promise.withResolvers<void>();
  const childFinished = Promise.withResolvers<void>();
  const changes: number[] = [];
  const host = await createMemoryHost([{
    id: "pkg.root",
    packageRoot: import.meta.dirname,
    actions: {
      parent: defineAction({ run: async (_input, ctx) => {
        await callChild.promise;
        return ctx.actions.invoke("child", {});
      } }),
      child: defineAction({ run: async () => {
        childStarted.resolve();
        await childFinished.promise;
        return "done";
      } }),
    },
  }], {
    maxConcurrentRuns: 1,
    onActiveRunsChange: (active) => changes.push(active),
    prepareLocalPackage: async () => {
      preparing.resolve();
      await prepared.promise;
    },
  });
  try {
    const starting = host.execution.start("pkg.root/parent", {}, {
      origin: { channel: "http", viewName: "default", authenticated: false },
    });
    await preparing.promise;
    assert.equal(host.activeRunsCount, 1);
    await assert.rejects(host.execution.run("pkg.root/child", {}), {
      code: EXECUTION_CONCURRENCY_LIMIT,
      details: { scope: "host", limit: 1, active: 1 },
    });

    const draining = host.beginDrain();
    assert.equal(host.beginDrain(), draining);
    let drained = false;
    void draining.then(() => { drained = true; });
    await assert.rejects(host.execution.start("pkg.root/child", {}, {
      origin: { channel: "mcp", viewName: "default", authenticated: false },
    }), { code: SERVICE_CLOSED });

    prepared.resolve();
    const ticket = await starting;
    assert.equal(host.activeRunsCount, 1);
    assert.equal(drained, false);
    callChild.resolve();
    await childStarted.promise;
    assert.equal(host.activeRunsCount, 1);
    assert.equal(drained, false);
    childFinished.resolve();
    assert.deepEqual(await ticket.result, { ok: true, runId: ticket.runId, data: "done" });
    await draining;
    assert.deepEqual(changes, [1, 0]);
    assert.equal(host.activeRunsCount, 0);
    assert.equal((await host.listActions()).length, 2);
  } finally {
    prepared.resolve();
    callChild.resolve();
    childFinished.resolve();
    await host.close();
  }
});

it("tracks one run ID for concurrent idempotent roots and preserves settled replay", async () => {
  const finish = Promise.withResolvers<void>();
  let executions = 0;
  const host = await createMemoryHost([{
    id: "pkg.idempotent",
    actions: {
      work: defineAction({ run: async () => {
        executions++;
        await finish.promise;
        return executions;
      } }),
    },
  }]);
  try {
    const options = { requestId: "same-root" };
    const [first, second] = await Promise.all([
      host.execution.start("pkg.idempotent/work", {}, options),
      host.execution.start("pkg.idempotent/work", {}, options),
    ]);
    assert.equal(first.runId, second.runId);
    assert.equal(host.activeRunsCount, 1);
    assert.equal(executions, 1);
    assert.equal((await host.getRun(first.runId))?.rootRunId, first.runId);
    finish.resolve();
    assert.deepEqual(await first.result, { ok: true, runId: first.runId, data: 1 });
    assert.equal(host.activeRunsCount, 0);
    assert.deepEqual(await host.execution.run("pkg.idempotent/work", {}, options), await second.result);
    assert.equal(executions, 1);
    assert.equal(host.activeRunsCount, 0);
  } finally {
    finish.resolve();
    await host.close();
  }
});

it("keeps replaced generation roots active until close cancels them", async () => {
  const finishOld = Promise.withResolvers<void>();
  const id = "pkg.generation";
  const host = await createMemoryHost([{
    id,
    actions: { work: defineAction({ run: async () => { await finishOld.promise; return "old"; } }) },
  }], { maxConcurrentRuns: 1 });
  const next = new DefaultPackageRuntime(makeMemoryPackage({
    id,
    actions: { work: defineAction({ run: () => "new" }) },
  }));
  let previous;
  try {
    const oldTicket = await host.execution.start(`${id}/work`, {});
    previous = await host.replaceRuntimeAsync(id, next);
    assert.ok(previous);
    assert.equal(host.activeRunsCount, 1);
    await assert.rejects(host.execution.run(`${id}/work`, {}), { code: EXECUTION_CONCURRENCY_LIMIT });
    const draining = host.beginDrain();
    await host.close();
    await draining;
    const result = await oldTicket.result;
    assert.ok(result && !result.ok);
    assert.equal(result.error.code, ACTION_CANCELLED);
    assert.equal(host.activeRunsCount, 0);
  } finally {
    finishOld.resolve();
    await host.close();
    await previous?.close();
    await next.close();
  }
});

it("applies package concurrency independently of the host and releases failed starts", async () => {
  const finish = Promise.withResolvers<void>();
  const host = await createMemoryHost([
    { id: "pkg.a", actions: { work: defineAction({ run: async () => { await finish.promise; return 1; } }) } },
    { id: "pkg.b", actions: { work: defineAction({ run: () => 2 }) } },
  ], { maxActiveRunsPerPackage: 1, maxConcurrentRuns: 2 });
  try {
    const ticket = await host.startAction("pkg.a/work", {});
    await assert.rejects(host.runAction("pkg.a/work", {}), {
      code: EXECUTION_CONCURRENCY_LIMIT,
      details: { scope: "package", limit: 1, active: 1, packageId: "pkg.a" },
    });
    assert.equal(host.activeRunsCount, 1);
    assert.equal((await host.runAction("pkg.b/work", {})).ok, true);
    finish.resolve();
    await ticket.result;
    assert.equal(host.activeRunsCount, 0);
  } finally {
    finish.resolve();
    await host.close();
  }
});

it("validates host limits and applies the configured default execution budget to preparation", async () => {
  for (const option of ["maxConcurrentRuns", "maxActiveRunsPerPackage", "maxExecutionTimeMs"] as const) {
    for (const value of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(createMemoryHost([], { [option]: value }), { code: INVALID_ARGUMENT });
    }
  }

  let prepared = 0;
  let executed = false;
  const host = await createMemoryHost([{
    id: "pkg.budget",
    packageRoot: import.meta.dirname,
    actions: { work: defineAction({ run: () => { executed = true; return true; } }) },
  }], {
    maxExecutionTimeMs: 25,
    prepareLocalPackage: async (_target, { signal }) => {
      prepared++;
      signal.throwIfAborted();
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  });
  try {
    for (const value of [0, -1, 1.5, Infinity, 26]) {
      await assert.rejects(host.execution.run("pkg.budget/work", {}, { timeoutMs: value }), { code: INVALID_ARGUMENT });
    }
    assert.equal(prepared, 0);
    const result = await host.execution.run("pkg.budget/work", {});
    assert.ok(!result.ok);
    assert.equal(result.error.code, ACTION_TIMEOUT);
    assert.match(result.error.message, /25ms/);
    assert.equal(executed, false);
    assert.equal(host.activeRunsCount, 0);
  } finally {
    await host.close();
  }
});

it("keeps large positive budgets active across preparation and execution", async () => {
  const host = await createMemoryHost([{
    id: "pkg.large-budget",
    packageRoot: import.meta.dirname,
    actions: { work: defineAction({ run: async () => { await delay(10); return true; } }) },
  }], {
    maxExecutionTimeMs: Number.MAX_SAFE_INTEGER,
    prepareLocalPackage: async () => { await delay(10); },
  });
  try {
    assert.equal((await host.execution.run("pkg.large-budget/work", {})).ok, true);
  } finally {
    await host.close();
  }
});

it("prevents action side effects when the budget expires during action resolution", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const resolving = Promise.withResolvers<void>();
  const loaded = Promise.withResolvers<void>();
  let executed = false;
  const runtime = new DefaultPackageRuntime({
    ...makeMemoryPackage({ id: "pkg.resolver", manifestActions: { work: { entry: "work.ts" } } }),
    actionResolver: async () => {
      resolving.resolve();
      await loaded.promise;
      return defineAction({ run: () => { executed = true; return true; } });
    },
  });
  const host = await createMemoryHost([runtime], { maxExecutionTimeMs: 100 });
  try {
    const resultPromise = host.execution.run("pkg.resolver/work", {});
    await resolving.promise;
    t.mock.timers.tick(100);
    loaded.resolve();
    const result = await resultPromise;
    assert.ok(!result.ok);
    assert.equal(result.error.code, ACTION_TIMEOUT);
    assert.equal(executed, false);
    assert.equal(host.activeRunsCount, 0);
  } finally {
    loaded.resolve();
    await host.close();
  }
});
