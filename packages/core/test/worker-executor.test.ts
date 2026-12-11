import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActionContext, ProcessAPI, StateStore } from "@actiondock/sdk";
import {
  ACTION_LOAD_FAILED,
  ActionDockError,
  EXECUTION_FAILED,
  PROFILE_NOT_FOUND,
  UNDECLARED_ACTION_DEPENDENCY,
} from "../src/errors";
import {
  WorkerGenerationRunner,
  WorkerPackageExecutor,
} from "../src/execution/worker-executor";
import { HostRuntimeRegistry } from "../src/host/runtime-registry";
import { InvocationPolicy } from "../src/invocation/policy";
import { DefaultPackageRuntime } from "../src/package/runtime";
import { createActionContext, RuntimeConfig } from "../src/runtime/context";
import { InMemoryEventSink } from "../src/runtime/events";
import { createPackageIdentity } from "../src/runtime/identity";
import { SqliteRuntimeStorage } from "../src/storage/sqlite";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeTestPackage(
  root: string,
  opts: {
    id: string;
    version?: string;
    actions: Record<string, { entry: string; code: string; description?: string; uses?: string[] }>;
    helpers?: Record<string, string>;
    config?: Record<string, any>;
  }
): void {
  mkdirSync(join(root, "actions"), { recursive: true });
  const manifestActions: Record<string, any> = {};
  for (const [actionId, spec] of Object.entries(opts.actions)) {
    manifestActions[actionId] = {
      entry: spec.entry,
      ...(spec.description ? { description: spec.description } : {}),
      ...(spec.uses ? { uses: spec.uses } : {}),
    };
    writeFileSync(join(root, spec.entry), spec.code, "utf-8");
  }
  if (opts.helpers) {
    for (const [relPath, code] of Object.entries(opts.helpers)) {
      writeFileSync(join(root, relPath), code, "utf-8");
    }
  }
  const manifest = {
    id: opts.id,
    name: opts.id,
    version: opts.version || "1.0.0",
    actions: manifestActions,
    ...(opts.config ? { config: opts.config } : {}),
  };
  writeFileSync(join(root, "actiondock.json"), JSON.stringify(manifest, null, 2), "utf-8");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe("WorkerGenerationRunner & WorkerPackageExecutor", () => {
  it("bridges full ActionContext (config snapshot, state/scope, actions, process, log, progress, signal, run) over MessagePort", async () => {
    const pkgRoot = makeTempDir("ad-worker-ctx-");
    writeTestPackage(pkgRoot, {
      id: "demo.worker.ctx",
      config: {
        API_URL: { type: "string", default: "https://default.example" },
        PACKAGE_KEY: { type: "string" },
        GLOBAL_KEY: { type: "string" },
        OVERRIDE_KEY: { type: "string", default: "from-default" },
      },
      actions: {
        full: {
          entry: "actions/full.ts",
          code: `
export default {
  async run(input: { name: string }, ctx: any) {
    ctx.log.info("worker-start", { name: input.name });
    ctx.progress.report(1, 2, "halfway");

    // 1. Synchronous RuntimeConfig snapshot (zero SQLite in worker)
    const cfg = {
      apiUrl: ctx.config.get("API_URL"),
      pkgKey: ctx.config.get("PACKAGE_KEY"),
      globalKey: ctx.config.get("GLOBAL_KEY"),
      overrideKey: ctx.config.get("OVERRIDE_KEY"),
      missing: ctx.config.get("NON_EXISTENT", "fallback-val"),
      hasPkgKey: ctx.config.has("PACKAGE_KEY"),
      hasMissing: ctx.config.has("NON_EXISTENT"),
    };

    // 2. StateStore + nested scope RPC
    await ctx.state.set("rootKey", { hello: input.name });
    const rootVal = await ctx.state.get("rootKey");
    const sub = ctx.state.scope("ns1").scope("ns2");
    await sub.set("deep", 42);
    const deepVal = await sub.get("deep");
    const deepKeys = await sub.keys();
    const deleted = await sub.delete("deep");

    // 3. ActionInvoker RPC (both callable and .invoke)
    const childA = await ctx.actions("other.pkg/ping", { via: "fn" });
    const childB = await ctx.actions.invoke({ packageId: "other.pkg", actionId: "ping" }, { via: "invoke" });

    // 4. ProcessAPI RPC
    const procRes = await ctx.process.run({
      spec: { executable: "echo", args: ["hi"], io: { mode: "pipe" } },
      timeoutMs: 5000,
      maxOutputBytes: 1024,
    });

    ctx.progress.report(2, 2, "done");
    return {
      cfg,
      state: { rootVal, deepVal, deepKeys, deleted },
      children: [childA, childB],
      procExit: procRes.exit.code,
      run: ctx.run,
    };
  },
};
`,
        },
      },
    });

    const pkgStorage = new SqliteRuntimeStorage({ dbPath: ":memory:", packageId: "demo.worker.ctx" });
    const globalStorage = new SqliteRuntimeStorage({ dbPath: ":memory:", packageId: "__global__" });
    pkgStorage.setConfig("PACKAGE_KEY", "from-package-db");
    globalStorage.setConfig("GLOBAL_KEY", "from-global-db");
    pkgStorage.setConfig("OVERRIDE_KEY", "from-package-db");

    const logs: Array<{ level: string; message: string; data?: unknown }> = [];
    const progressEvents: Array<{ current: number; total?: number; message?: string }> = [];
    const invokedCalls: Array<{ ref: unknown; input: unknown }> = [];
    const processCalls: unknown[] = [];

    const mockProcess: ProcessAPI = {
      async run(input) {
        processCalls.push(input);
        return { exit: { code: 0, signal: null }, chunks: [], truncated: false };
      },
      async start() { throw new Error("unused"); },
      async inspect() { throw new Error("unused"); },
      async list() { return { processes: [] }; },
      async write() { throw new Error("unused"); },
      async operation() { throw new Error("unused"); },
      async read() { throw new Error("unused"); },
      async control() { throw new Error("unused"); },
      async stop() { throw new Error("unused"); },
    };

    const projectConfig = {
      id: "demo.worker.ctx",
      name: "demo.worker.ctx",
      version: "1.0.0",
      config: {
        API_URL: { type: "string" as const, default: "https://default.example" },
        PACKAGE_KEY: { type: "string" as const },
        GLOBAL_KEY: { type: "string" as const },
        OVERRIDE_KEY: { type: "string" as const, default: "from-default" },
      },
      actions: {
        full: { entry: "actions/full.ts" },
      },
    };

    const ctx: ActionContext = createActionContext({
      actionId: "full",
      storage: pkgStorage,
      globalStorage,
      overrides: { OVERRIDE_KEY: "from-override" },
      projectConfig,
      runId: "run-123",
      rootRunId: "root-999",
      parentRunId: "parent-456",
      process: mockProcess,
      logger: {
        debug: (m, d) => logs.push({ level: "debug", message: m, data: d }),
        info: (m, d) => logs.push({ level: "info", message: m, data: d }),
        warn: (m, d) => logs.push({ level: "warn", message: m, data: d }),
        error: (m, d) => logs.push({ level: "error", message: m, data: d }),
      },
      progress: {
        report: (current, total, message) => progressEvents.push({ current, total, message }),
      },
      onActionInvoke: async (action, input) => {
        invokedCalls.push({ ref: action, input });
        return { pong: input };
      },
    });

    const runner = new WorkerGenerationRunner({
      packageId: "demo.worker.ctx",
      packageRoot: pkgRoot,
      projectConfig,
    });

    try {
      const result: any = await runner.execute("full", { name: "alice" }, ctx);

      assert.deepEqual(result.cfg, {
        apiUrl: "https://default.example",
        pkgKey: "from-package-db",
        globalKey: "from-global-db",
        overrideKey: "from-override",
        missing: "fallback-val",
        hasPkgKey: true,
        hasMissing: false,
      });

      assert.deepEqual(result.state, {
        rootVal: { hello: "alice" },
        deepVal: 42,
        deepKeys: ["deep"],
        deleted: true,
      });
      // Main-thread storage actually persisted rootKey
      assert.deepEqual(await pkgStorage.getState("", "rootKey"), { hello: "alice" });

      assert.equal(invokedCalls.length, 2);
      assert.deepEqual(result.children, [
        { pong: { via: "fn" } },
        { pong: { via: "invoke" } },
      ]);
      assert.equal(processCalls.length, 1);
      assert.equal(result.procExit, 0);
      assert.deepEqual(result.run, {
        id: "run-123",
        rootId: "root-999",
        parentId: "parent-456",
      });

      assert.equal(logs.length, 1);
      assert.equal(logs[0].message, "worker-start");
      assert.deepEqual(progressEvents, [
        { current: 1, total: 2, message: "halfway" },
        { current: 2, total: 2, message: "done" },
      ]);
    } finally {
      await runner.terminateNow();
      pkgStorage.close();
      globalStorage.close();
    }
  });

  it("propagates AbortSignal to Worker and preserves ActionDockError codes across RPC", async () => {
    const pkgRoot = makeTempDir("ad-worker-abort-");
    writeTestPackage(pkgRoot, {
      id: "demo.worker.abort",
      actions: {
        wait_abort: {
          entry: "actions/wait.ts",
          code: `
export default {
  async run(_input: unknown, ctx: any) {
    return await new Promise((resolve) => {
      if (ctx.signal.aborted) {
        resolve({ aborted: true, reason: String(ctx.signal.reason?.message || ctx.signal.reason) });
        return;
      }
      ctx.signal.addEventListener("abort", () => {
        resolve({ aborted: true, reason: String(ctx.signal.reason?.message || ctx.signal.reason) });
      }, { once: true });
    });
  },
};
`,
        },
        call_denied: {
          entry: "actions/denied.ts",
          code: `
export default {
  async run(_input: unknown, ctx: any) {
    try {
      await ctx.actions.invoke("secret.pkg/op", {});
      return { caught: false };
    } catch (err: any) {
      return { caught: true, code: err.code, message: err.message };
    }
  },
};
`,
        },
      },
    });

    const storage = new SqliteRuntimeStorage({ dbPath: ":memory:", packageId: "demo.worker.abort" });
    const runner = new WorkerGenerationRunner({
      packageId: "demo.worker.abort",
      packageRoot: pkgRoot,
    });

    try {
      const controller = new AbortController();
      const ctx = createActionContext({
        storage,
        signal: controller.signal,
        onActionInvoke: async () => {
          throw new ActionDockError(
            UNDECLARED_ACTION_DEPENDENCY,
            "Action dependency not declared in uses"
          );
        },
      });

      const pending = runner.execute("wait_abort", {}, ctx);
      setTimeout(() => controller.abort(new Error("user-stop")), 60);
      const abortResult: any = await pending;
      assert.equal(abortResult.aborted, true);
      assert.match(abortResult.reason, /user-stop/);

      const deniedCtx = createActionContext({
        storage,
        onActionInvoke: async () => {
          throw new ActionDockError(
            UNDECLARED_ACTION_DEPENDENCY,
            "Action dependency not declared in uses"
          );
        },
      });
      const deniedRes: any = await runner.execute("call_denied", {}, deniedCtx);
      assert.equal(deniedRes.caught, true);
      assert.equal(deniedRes.code, UNDECLARED_ACTION_DEPENDENCY);
    } finally {
      await runner.terminateNow();
      storage.close();
    }
  });

  it("performs zero-blocking generation swap, reloads changed TS + helper without ESM cache leak, and drains + terminates old Worker", async () => {
    const pkgRoot = makeTempDir("ad-worker-swap-");
    writeTestPackage(pkgRoot, {
      id: "demo.worker.swap",
      helpers: {
        "actions/helper.ts": `export const VERSION = "v1";\n`,
      },
      actions: {
        slow: {
          entry: "actions/slow.ts",
          code: `
import { VERSION } from "./helper";
export default {
  async run(input: { waitGate?: boolean }, ctx: any) {
    if (input?.waitGate) {
      await ctx.actions.invoke("gate/wait", {});
    }
    return { version: VERSION };
  },
};
`,
        },
      },
    });

    const storage = new SqliteRuntimeStorage({ dbPath: ":memory:", packageId: "demo.worker.swap" });
    const executor = new WorkerPackageExecutor({ drainGraceMs: 5000 });

    try {
      const { generation: gen1 } = await executor.activateGeneration({
        packageId: "demo.worker.swap",
        packageRoot: pkgRoot,
        generationId: "gen-1",
        preflight: true,
      });

      let gateReached!: () => void;
      const gateReachedPromise = new Promise<void>((r) => {
        gateReached = r;
      });
      let releaseGate!: () => void;
      const gateReleasePromise = new Promise<void>((r) => {
        releaseGate = r;
      });

      const ctx1 = createActionContext({
        storage,
        onActionInvoke: async () => {
          gateReached();
          await gateReleasePromise;
          return { released: true };
        },
      });
      // Start an in-flight slow call on Gen 1 deterministically parked on the gate
      const slowCallPromise = executor.execute("demo.worker.swap", "slow", { waitGate: true }, ctx1);
      await gateReachedPromise;
      assert.equal(gen1.activeCallsCount, 1);

      // Update helper.ts on disk while Gen 1 is still parked in-flight
      writeFileSync(join(pkgRoot, "actions/helper.ts"), `export const VERSION = "v2";\n`, "utf-8");

      // Swap to Gen 2 immediately (must NOT block on Gen 1 slow call!)
      const { generation: gen2, previous, drainPromise } = await executor.activateGeneration({
        packageId: "demo.worker.swap",
        packageRoot: pkgRoot,
        generationId: "gen-2",
        preflight: true,
      });
      assert.equal(previous, gen1);
      assert.equal(gen1.isDraining, true);
      assert.equal(gen1.isTerminated, false);

      // New call routes immediately to Gen 2 and observes updated ESM module v2 while Gen 1 is still active
      const fastCtx = createActionContext({ storage });
      const fastRes: any = await executor.execute("demo.worker.swap", "slow", { waitGate: false }, fastCtx);
      assert.equal(fastRes.version, "v2");
      assert.equal(gen2.generationId, "gen-2");
      assert.equal(gen1.isTerminated, false);

      // Release Gen 1 in-flight call -> finishes with v1 and triggers automatic Worker terminate()
      releaseGate();
      const slowRes: any = await slowCallPromise;
      assert.equal(slowRes.version, "v1");

      // Drain finishes promptly once active calls hit 0 and terminates Gen 1 Worker
      await drainPromise;
      assert.equal(gen1.isTerminated, true);
      assert.equal(gen1.isWorkerAlive, false);
      assert.equal(executor.listDrainingGenerations("demo.worker.swap").length, 0);
    } finally {
      await executor.close();
      storage.close();
    }
  });

  it("handles built .js entrypoints cleanly in Worker", async () => {
    const pkgRoot = makeTempDir("ad-worker-js-");
    writeTestPackage(pkgRoot, {
      id: "demo.worker.js",
      actions: {
        greet: {
          entry: "actions/greet.js",
          code: `
export default {
  async run(input) {
    return { message: "hello-js-" + input.who };
  },
};
`,
        },
      },
    });

    const storage = new SqliteRuntimeStorage({ dbPath: ":memory:", packageId: "demo.worker.js" });
    const runner = new WorkerGenerationRunner({
      packageId: "demo.worker.js",
      packageRoot: pkgRoot,
    });

    try {
      const pre = await runner.preflight();
      assert.equal(pre.ok, true);
      const res: any = await runner.execute("greet", { who: "world" }, createActionContext({ storage }));
      assert.equal(res.message, "hello-js-world");
    } finally {
      await runner.terminateNow();
      storage.close();
    }
  });

  it("isolates process.chdir() and process.exit() in Worker and trips crash circuit breaker after 3 consecutive crashes", async () => {
    const pkgRoot = makeTempDir("ad-worker-isolation-");
    writeTestPackage(pkgRoot, {
      id: "demo.worker.isolation",
      actions: {
        try_chdir: {
          entry: "actions/chdir.ts",
          code: `
export default {
  async run() {
    process.chdir("/");
    return { changed: true };
  },
};
`,
        },
        crash_exit: {
          entry: "actions/exit.ts",
          code: `
export default {
  async run() {
    process.exit(42);
  },
};
`,
        },
      },
    });

    const storage = new SqliteRuntimeStorage({ dbPath: ":memory:", packageId: "demo.worker.isolation" });
    const crashes: Array<{ consecutiveCrashes: number; circuitBreakerOpen: boolean }> = [];
    const runner = new WorkerGenerationRunner({
      packageId: "demo.worker.isolation",
      packageRoot: pkgRoot,
      maxConsecutiveCrashes: 3,
      onWorkerCrash: (info) => {
        crashes.push({
          consecutiveCrashes: info.consecutiveCrashes,
          circuitBreakerOpen: info.circuitBreakerOpen,
        });
      },
    });

    const cwdBefore = process.cwd();
    try {
      // 1. process.chdir() MUST throw inside Worker without affecting host cwd
      await assert.rejects(
        () => runner.execute("try_chdir", {}, createActionContext({ storage })),
        (err: any) => {
          assert.match(String(err?.message || err), /chdir|not supported/i);
          return true;
        }
      );
      assert.equal(process.cwd(), cwdBefore);
      // Normal JS error did not crash the worker
      assert.equal(runner.crashCount, 0);

      // 2. process.exit(42) terminates ONLY the Worker, NOT main host; 3 consecutive crashes open circuit breaker
      for (let i = 1; i <= 3; i++) {
        await assert.rejects(
          () => runner.execute("crash_exit", {}, createActionContext({ storage })),
          (err: any) => {
            assert.equal(err.code, EXECUTION_FAILED);
            assert.equal(err.details?.workerCrash, true);
            assert.equal(err.details?.exitCode, 42);
            assert.equal(err.details?.consecutiveCrashes, i);
            return true;
          }
        );
      }

      assert.equal(crashes.length, 3);
      assert.equal(crashes[2].circuitBreakerOpen, true);
      assert.equal(runner.isCircuitBroken, true);

      // 4th call fails fast immediately via circuit breaker without spawning another Worker
      await assert.rejects(
        () => runner.execute("try_chdir", {}, createActionContext({ storage })),
        (err: any) => {
          assert.equal(err.code, EXECUTION_FAILED);
          assert.equal(err.details?.circuitBreakerOpen, true);
          return true;
        }
      );
      assert.equal(runner.isWorkerAlive, false);
    } finally {
      await runner.terminateNow();
      storage.close();
    }
  });

  it("integrates with DefaultPackageRuntime + HostRuntimeRegistry replaceRuntimeAsync & unregisterRuntimeAsync", async () => {
    const pkgRoot = makeTempDir("ad-worker-reg-");
    writeTestPackage(pkgRoot, {
      id: "demo.swap.rt",
      version: "1.0.0",
      actions: {
        hello: {
          entry: "actions/hello.ts",
          description: "v1 hello",
          code: `export default { async run() { return { gen: 1 }; } };`,
        },
      },
    });

    const policy = new InvocationPolicy();
    const registry = new HostRuntimeRegistry({
      policy,
      createInvoker: () => async () => {
        throw new Error("unused");
      },
    });
    const executor = new WorkerPackageExecutor();
    const eventSink = new InMemoryEventSink();

    try {
      const { generation: gen1 } = await executor.activateGeneration({
        packageId: "demo.swap.rt",
        packageRoot: pkgRoot,
        generationId: "gen-1",
        preflight: true,
      });

      const rt1 = new DefaultPackageRuntime({
        packageRoot: pkgRoot,
        inMemory: true,
        identity: createPackageIdentity({ id: "demo.swap.rt", generation: "gen-1" }),
        actionResolver: gen1.createActionResolver(),
        eventSink,
      });

      const prev0 = await registry.replaceRuntimeAsync("demo.swap.rt", rt1, true, {});
      assert.equal(prev0, undefined);
      assert.equal(registry.hasRuntime("demo.swap.rt"), true);
      assert.ok(registry.currentCatalog.get("demo.swap.rt", "hello"));

      const res1 = await rt1.runAction("hello", {});
      assert.equal(res1.ok, true);
      assert.deepEqual(res1.data, { gen: 1 });

      // Write v2 with new action & updated code
      writeTestPackage(pkgRoot, {
        id: "demo.swap.rt",
        version: "2.0.0",
        actions: {
          hello: {
            entry: "actions/hello.ts",
            description: "v2 hello",
            code: `export default { async run() { return { gen: 2 }; } };`,
          },
          extra: {
            entry: "actions/extra.ts",
            description: "new action",
            code: `export default { async run() { return { extra: true }; } };`,
          },
        },
      });

      const { generation: gen2, drainPromise } = await executor.activateGeneration({
        packageId: "demo.swap.rt",
        packageRoot: pkgRoot,
        generationId: "gen-2",
        preflight: true,
      });

      const rt2 = new DefaultPackageRuntime({
        packageRoot: pkgRoot,
        inMemory: true,
        identity: createPackageIdentity({ id: "demo.swap.rt", generation: "gen-2" }),
        actionResolver: gen2.createActionResolver(),
        eventSink,
      });

      // Invalid remote binding must reject WITHOUT mutating existing healthy runtime
      await assert.rejects(
        () =>
          registry.replaceRuntimeAsync("demo.swap.rt", rt2, true, {
            "other/act": { default: { type: "remote", profile: "nonexistent-profile-xyz" } },
          }),
        (err: any) => err instanceof ActionDockError && err.code === PROFILE_NOT_FOUND
      );
      assert.equal(registry.getRuntime("demo.swap.rt"), rt1);

      // Valid swap updates runtime, PackageGraph, and ActionCatalog
      const replaced = await registry.replaceRuntimeAsync("demo.swap.rt", rt2, true, {});
      assert.equal(replaced, rt1);
      assert.equal(registry.getRuntime("demo.swap.rt"), rt2);
      assert.ok(registry.currentCatalog.get("demo.swap.rt", "extra"));

      const res2 = await rt2.runAction("hello", {});
      assert.equal(res2.ok, true);
      assert.deepEqual(res2.data, { gen: 2 });

      await drainPromise;
      await rt1.close();

      // Unregister removes runtime and rebuilds graph & catalog
      const removed = await registry.unregisterRuntimeAsync("demo.swap.rt");
      assert.equal(removed, rt2);
      assert.equal(registry.hasRuntime("demo.swap.rt"), false);
      assert.equal(registry.currentCatalog.get("demo.swap.rt", "hello"), undefined);
      assert.equal(await registry.unregisterRuntimeAsync("demo.swap.rt"), undefined);

      await rt2.close();
    } finally {
      await executor.close();
    }
  });

  it("rejects broken syntax on preflight without replacing healthy generation", async () => {
    const pkgRoot = makeTempDir("ad-worker-preflight-");
    writeTestPackage(pkgRoot, {
      id: "demo.preflight",
      actions: {
        ok: {
          entry: "actions/ok.ts",
          code: `export default { async run() { return { ok: 1 }; } };`,
        },
      },
    });

    const storage = new SqliteRuntimeStorage({ dbPath: ":memory:", packageId: "demo.preflight" });
    const executor = new WorkerPackageExecutor();

    try {
      const { generation: gen1 } = await executor.activateGeneration({
        packageId: "demo.preflight",
        packageRoot: pkgRoot,
        generationId: "gen-1",
        preflight: true,
      });

      // Introduce syntax error in action source
      writeFileSync(join(pkgRoot, "actions/ok.ts"), `export default { async run( { broken syntax!!!`, "utf-8");

      await assert.rejects(
        () =>
          executor.activateGeneration({
            packageId: "demo.preflight",
            packageRoot: pkgRoot,
            generationId: "gen-2",
            preflight: true,
          }),
        (err: any) => err.code === ACTION_LOAD_FAILED
      );

      // Healthy Gen 1 remains active and serves calls
      assert.equal(executor.getGeneration("demo.preflight"), gen1);
      const res: any = await executor.execute("demo.preflight", "ok", {}, createActionContext({ storage }));
      assert.deepEqual(res, { ok: 1 });
    } finally {
      await executor.close();
      storage.close();
    }
  });
});
