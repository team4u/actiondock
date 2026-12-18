import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BroadcastChannel } from "node:worker_threads";
import type { ExecutionResult } from "@actiondock/sdk";
import { ACTION_TIMEOUT, ActionDockError, SERVICE_RESULT_UNKNOWN } from "../src/errors";
import { WorkerGenerationRunner } from "../src/execution/worker-executor";
import { createMemoryRunner } from "./helpers/runtime-fixtures";

const packageId = "side-effect-test";
const timeoutReason = new ActionDockError(ACTION_TIMEOUT, "Action exceeded timeout");
const waitForAbort = `
export default {
  async run(input, ctx) {
    if (input.reported) {
      throw Object.assign(new Error("Outcome could not be confirmed"), {
        code: "SERVICE_RESULT_UNKNOWN",
        details: { phase: "response" },
      });
    }
    ctx.progress.report(1);
    if (!ctx.signal.aborted) {
      await new Promise(resolve => ctx.signal.addEventListener("abort", resolve, { once: true }));
    }
    return "late result";
  },
};
`;

function writePackage(root: string, files: Record<string, string>, actions: Record<string, unknown>) {
  mkdirSync(join(root, "actions"));
  for (const [name, source] of Object.entries(files)) {
    writeFileSync(join(root, "actions", name), source);
  }
  writeFileSync(join(root, "actiondock.json"), JSON.stringify({ id: packageId, actions }));
}

function assertFailure(result: ExecutionResult, code: string) {
  assert.ok(!result.ok);
  assert.equal(result.error.code, code);
  return result.error;
}

it("persists an unknown result after a local side-effecting action enters run and times out", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ad-local-side-effect-"));
  const { runner, storage } = createMemoryRunner({ packageId, projectRoot: root });
  let executions = 0;
  t.after(async () => {
    await runner.close();
    storage.close?.();
    rmSync(root, { recursive: true });
  });
  writePackage(root, { "wait.ts": waitForAbort }, {
    write: { entry: "actions/wait.ts", annotations: { "actiondock.sideEffects": true } },
    read: { entry: "actions/wait.ts", annotations: { "actiondock.sideEffects": "true" } },
  });

  const progress = { report() { executions++; } };
  const beforeStart = await runner.execute("write", {}, { signal: AbortSignal.abort(timeoutReason), progress });
  assertFailure(beforeStart, ACTION_TIMEOUT);
  assert.equal(storage.getRun(beforeStart.runId)?.status, "timed_out");
  assert.equal(executions, 0);

  const options = { timeoutMs: 25, requestId: "side-effect-request", progress };
  const result = await runner.execute("write", {}, options);
  const error = assertFailure(result, SERVICE_RESULT_UNKNOWN);
  const record = storage.getRun(result.runId);
  assert.equal(record?.status, "failed");
  assert.deepEqual(record.error, error);
  assert.deepEqual(await runner.execute("write", {}, options), result);
  assert.equal(executions, 1);

  const ordinary = await runner.execute("read", {}, { timeoutMs: 25 });
  assertFailure(ordinary, ACTION_TIMEOUT);
  assert.equal(storage.getRun(ordinary.runId)?.status, "timed_out");
});

it("preserves unknown results from the worker and reports unknown on an outer timeout after entry", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ad-worker-side-effect-"));
  const worker = new WorkerGenerationRunner({ packageId, packageRoot: root });
  const controller = new AbortController();
  const { runner, storage } = createMemoryRunner({ packageId, actionResolver: worker.createActionResolver() });
  t.after(async () => {
    await runner.close();
    await worker.terminateNow();
    storage.close?.();
    rmSync(root, { recursive: true });
  });
  writePackage(root, { "wait.ts": waitForAbort }, {
    write: { entry: "actions/wait.ts", annotations: { "actiondock.sideEffects": true } },
  });

  const reported = await runner.execute("write", { reported: true });
  const reportedError = assertFailure(reported, SERVICE_RESULT_UNKNOWN);
  assert.deepEqual(reportedError, {
    code: SERVICE_RESULT_UNKNOWN,
    message: "Outcome could not be confirmed",
    details: { phase: "response" },
  });
  assert.deepEqual(storage.getRun(reported.runId)?.error, reportedError);

  const result = await runner.execute("write", {}, {
    signal: controller.signal,
    progress: { report: () => controller.abort(timeoutReason) },
  });
  const error = assertFailure(result, SERVICE_RESULT_UNKNOWN);
  const record = storage.getRun(result.runId);
  assert.equal(record?.status, "failed");
  assert.deepEqual(record.error, error);

  const entered = Promise.withResolvers<void>();
  const ticket = await runner.start("write", {}, { progress: { report: () => entered.resolve() } });
  await entered.promise;
  const drain = worker.retire({ graceMs: 10 });
  assertFailure(await ticket.result, SERVICE_RESULT_UNKNOWN);
  assert.equal(storage.getRun(ticket.runId)?.error?.code, SERVICE_RESULT_UNKNOWN);
  await drain;
});

it("keeps a worker timeout during module loading and prevents a late side-effecting run", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ad-worker-before-run-"));
  const name = crypto.randomUUID();
  const channel = new BroadcastChannel(name);
  const worker = new WorkerGenerationRunner({ packageId, packageRoot: root });
  const { runner, storage } = createMemoryRunner({ packageId, localActionLoader: worker.createLocalActionLoader() });
  t.after(async () => {
    channel.close();
    await runner.close();
    await worker.terminateNow();
    storage.close?.();
    rmSync(root, { recursive: true });
  });
  writePackage(root, {
    "write.ts": `
import { BroadcastChannel } from "node:worker_threads";
const channel = new BroadcastChannel(${JSON.stringify(name)});
await new Promise(resolve => {
  channel.onmessage = resolve;
  channel.postMessage("loading");
});
channel.close();
export let executions = 0;
export default { run() { return ++executions; } };
`,
    "read.ts": `
import { executions } from "./write.ts";
export default { run() { return executions; } };
`,
  }, {
    write: { entry: "actions/write.ts", annotations: { "actiondock.sideEffects": true } },
    read: { entry: "actions/read.ts" },
  });

  const loading = once(channel, "message");
  const controller = new AbortController();
  const ticket = await runner.start("write", {}, { signal: controller.signal });
  await loading;
  controller.abort(timeoutReason);
  const result = await ticket.result;
  assertFailure(result, ACTION_TIMEOUT);
  assert.equal(storage.getRun(result.runId)?.status, "timed_out");

  channel.postMessage("continue");
  const count = await runner.execute("read", {});
  assert.deepEqual(count, { ok: true, runId: count.runId, data: 0 });
});


it("preserves the unknown outcome when the worker is disconnected after entry", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ad-worker-lost-run-"));
  const worker = new WorkerGenerationRunner({ packageId, packageRoot: root });
  const { runner, storage } = createMemoryRunner({ packageId, actionResolver: worker.createActionResolver() });
  t.after(async () => {
    await runner.close();
    await worker.terminateNow();
    storage.close?.();
    rmSync(root, { recursive: true });
  });
  writePackage(root, { "wait.ts": waitForAbort }, {
    write: { entry: "actions/wait.ts", annotations: { "actiondock.sideEffects": true } },
  });
  const entered = Promise.withResolvers<void>();
  const ticket = await runner.start("write", {}, { progress: { report: () => entered.resolve() } });
  await entered.promise;
  await worker.terminateNow();
  assertFailure(await ticket.result, SERVICE_RESULT_UNKNOWN);
  assert.equal(storage.getRun(ticket.runId)?.error?.code, SERVICE_RESULT_UNKNOWN);
});
