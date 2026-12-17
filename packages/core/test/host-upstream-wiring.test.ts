import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ExecutionEvent } from "@actiondock/sdk";
import {
  ActionDockError,
  EXECUTION_CONCURRENCY_LIMIT,
  IDEMPOTENCY_CONFLICT,
  PACKAGE_ID_CONFLICT,
} from "../src/errors";
import { createActionDockHost, DefaultActionDockHost } from "../src/host";
import { DefaultPackageRuntime } from "../src/package/runtime";
import { WorkerPackageExecutor } from "../src/execution/worker-executor";
import { startActionDockServer } from "../src/server/server";
import {
  checkServerLiveness,
  createServerRegistryRecord,
  ServerIdleTracker,
} from "../src/server/registry";
import {
  buildUpstreamSnapshot,
  removeUpstreamServer,
  saveUpstreamSnapshot,
  upsertUpstreamServer,
  type UpstreamCallToolOptions,
  type UpstreamMcpConnector,
} from "../src/upstream";

function writeDiskPackage(
  dir: string,
  options: {
    id: string;
    version?: string;
    actions: Record<
      string,
      {
        entry: string;
        code: string;
        description?: string;
        uses?: string[];
      }
    >;
  }
): void {
  mkdirSync(join(dir, "actions"), { recursive: true });
  const rootNodeModules = resolve(import.meta.dirname, "../../../node_modules");
  const targetNodeModules = join(dir, "node_modules");
  if (existsSync(rootNodeModules) && !existsSync(targetNodeModules)) {
    symlinkSync(rootNodeModules, targetNodeModules, "junction");
  }
  const manifestActions: Record<string, Record<string, unknown>> = {};
  for (const [actionId, spec] of Object.entries(options.actions)) {
    writeFileSync(join(dir, spec.entry), spec.code, "utf8");
    manifestActions[actionId] = {
      entry: spec.entry,
      ...(spec.description ? { description: spec.description } : {}),
      ...(spec.uses ? { uses: spec.uses } : {}),
    };
  }
  writeFileSync(
    join(dir, "actiondock.json"),
    JSON.stringify(
      {
        schemaVersion: 2,
        id: options.id,
        name: options.id,
        version: options.version || "1.0.0",
        actions: manifestActions,
      },
      null,
      2
    ),
    "utf8"
  );
}

describe("Wave 2B: Core Host & Server Wiring", () => {
  let tmpDir: string;
  let fakeHome: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "actiondock-host-wiring-"));
    fakeHome = join(tmpDir, "home");
    mkdirSync(fakeHome, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("Host upstream loading, conflict detection, and reloadUpstreamsAsync", () => {
    it("loads enabled mcp.* upstreams on initialization, skips disabled ones, and forwards progress/log/requestId", async () => {
      await upsertUpstreamServer(
        "github",
        {
          url: "https://api.githubcopilot.com/mcp/",
          secretHeaders: { Authorization: "GITHUB_TOKEN" },
          allowBridge: ["progress"],
        },
        fakeHome
      );
      await upsertUpstreamServer(
        "disabled-svc",
        {
          url: "https://disabled.example.com/mcp",
          enabled: false,
        },
        fakeHome
      );

      await saveUpstreamSnapshot(
        buildUpstreamSnapshot({
          upstreamName: "github",
          serverInfo: { name: "GitHub MCP", version: "1.2.0" },
          rawTools: [
            {
              name: "createPR",
              description: "Create a pull request",
              inputSchema: {
                type: "object",
                properties: { title: { type: "string" } },
                required: ["title"],
              },
            },
          ],
        }),
        fakeHome
      );

      const calls: UpstreamCallToolOptions[] = [];
      const finishCall = Promise.withResolvers<void>();
      const connector: UpstreamMcpConnector = {
        async listTools() {
          throw new Error("listTools should not be called during discovery or execution");
        },
        async callTool(opts) {
          calls.push(opts);
          await finishCall.promise;
          opts.onProgress?.({ progress: 1, total: 2, message: "creating PR" });
          opts.onLog?.({ level: "info", message: "PR created upstream" });
          return {
            structuredContent: {
              ok: true,
              title: String(opts.arguments.title ?? ""),
              authHeader: opts.auth?.headers?.Authorization ?? null,
            },
          };
        },
        close() {},
      };

      const host = await createActionDockHost({
        customHome: fakeHome,
        autoLoadCurrentProject: false,
        scanLinkedPackages: false,
        inMemory: true,
        upstreamConnector: connector,
        maxActiveRunsPerPackage: 1,
      });

      try {
        // Static discovery must not trigger connector
        const infos = await host.info();
        assert.deepEqual(
          infos.map((p) => p.id),
          ["mcp.github"]
        );
        const actions = await host.listActions();
        assert.equal(actions.length, 1);
        assert.equal(actions[0].packageId, "mcp.github");
        assert.equal(calls.length, 0);

        await host.setConfig("mcp.github", "GITHUB_TOKEN", "Bearer secret-tok");

        const ticket = await host.startAction(
          "mcp.github/create_pr",
          { title: "feat: wiring" },
          { requestId: "req-root-100" }
        );
        assert.equal(host.activeRunsCount, 1);
        await assert.rejects(host.execution.run("mcp.github/create_pr", { title: "over limit" }), {
          code: EXECUTION_CONCURRENCY_LIMIT,
          details: { scope: "package", limit: 1, active: 1, packageId: "mcp.github" },
        });
        finishCall.resolve();
        const events: ExecutionEvent[] = [];
        for await (const evt of host.events(ticket.runId)) {
          events.push(evt);
        }
        const result = await ticket.result!;
        assert.equal(result.ok, true);
        if (result.ok) {
          assert.deepEqual(result.data, {
            ok: true,
            title: "feat: wiring",
            authHeader: "Bearer secret-tok",
          });
        }

        assert.equal(calls.length, 1);
        assert.equal(calls[0].toolName, "createPR");
        assert.equal(calls[0].requestId, "req-root-100");
        assert.equal(calls[0].runId, ticket.runId);
        assert.ok(events.some((e) => e.type === "progress" && e.message === "creating PR"));
        assert.ok(events.some((e) => e.type === "log" && e.message === "PR created upstream"));
      } finally {
        finishCall.resolve();
        await host.close();
      }
    });

    it("enforces PACKAGE_ID_CONFLICT when local package collides with mcp.<name>", async () => {
      await upsertUpstreamServer(
        "github",
        { url: "https://api.githubcopilot.com/mcp/" },
        fakeHome
      );

      await assert.rejects(
        () =>
          createActionDockHost({
            customHome: fakeHome,
            autoLoadCurrentProject: false,
            scanLinkedPackages: false,
            inMemory: true,
            packages: [
              {
                projectConfig: { id: "mcp.github", name: "Local Fake", version: "1.0.0" },
                inMemory: true,
                actions: {
                  ping: {
                    id: "ping",
                    run: async () => ({ pong: true }),
                  },
                },
              },
            ],
            loadUpstreams: true,
          }),
        (err: any) => err instanceof ActionDockError && err.code === PACKAGE_ID_CONFLICT
      );
    });

    it("atomically hot-reloads upstreams via reloadUpstreamsAsync and evicts removed or changed connections", async () => {
      await upsertUpstreamServer(
        "alpha",
        { url: "https://alpha.example.com/mcp", headers: { "X-Ver": "1" } },
        fakeHome
      );
      await saveUpstreamSnapshot(
        buildUpstreamSnapshot({
          upstreamName: "alpha",
          rawTools: [{ name: "toolOne", description: "Tool 1" }],
        }),
        fakeHome
      );

      const evicted: string[] = [];
      const connector: UpstreamMcpConnector = {
        async listTools() {
          return { tools: [] };
        },
        async callTool(opts) {
          return { structuredContent: { called: `${opts.upstreamName}:${opts.toolName}` } };
        },
        evict(name) {
          evicted.push(name);
        },
        close() {},
      };

      const host = await createActionDockHost({
        customHome: fakeHome,
        autoLoadCurrentProject: false,
        scanLinkedPackages: false,
        inMemory: true,
        upstreamConnector: connector,
      });

      try {
        assert.deepEqual(
          (await host.info()).map((p) => p.id),
          ["mcp.alpha"]
        );

        // Update alpha config & snapshot, add beta
        await upsertUpstreamServer(
          "alpha",
          { url: "https://alpha.example.com/mcp", headers: { "X-Ver": "2" } },
          fakeHome
        );
        await saveUpstreamSnapshot(
          buildUpstreamSnapshot({
            upstreamName: "alpha",
            rawTools: [
              { name: "toolOne", description: "Tool 1" },
              { name: "toolTwo", description: "Tool 2" },
            ],
          }),
          fakeHome
        );
        await upsertUpstreamServer(
          "beta",
          { url: "https://beta.example.com/mcp" },
          fakeHome
        );
        await saveUpstreamSnapshot(
          buildUpstreamSnapshot({
            upstreamName: "beta",
            rawTools: [{ name: "ping", description: "Ping beta" }],
          }),
          fakeHome
        );

        const reload1 = await host.reloadUpstreamsAsync();
        assert.deepEqual(reload1.added, ["mcp.beta"]);
        assert.deepEqual(reload1.reloaded, ["mcp.alpha"]);
        assert.deepEqual(reload1.removed, []);
        assert.equal(reload1.tools, true);
        assert.deepEqual(evicted, ["alpha"]);

        const res2 = await host.runAction("mcp.alpha/tool_two", {});
        assert.equal(res2.ok, true);
        if (res2.ok) assert.deepEqual(res2.data, { called: "alpha:toolTwo" });

        const resBeta = await host.runAction("mcp.beta/ping", {});
        assert.equal(resBeta.ok, true);
        if (resBeta.ok) assert.deepEqual(resBeta.data, { called: "beta:ping" });

        // Remove alpha and reload
        await removeUpstreamServer("alpha", fakeHome);
        const reload2 = await host.reloadUpstreamsAsync();
        assert.deepEqual(reload2.removed, ["mcp.alpha"]);
        assert.deepEqual(reload2.reloaded, []);
        assert.equal(host.getRuntime("mcp.alpha"), undefined);
        assert.deepEqual(evicted, ["alpha", "alpha"]);
      } finally {
        await host.close();
      }
    });

    it("skips replacing unchanged upstream runtimes and drains in-flight calls across concurrent or changed reloads", async () => {
      await upsertUpstreamServer(
        "slow",
        { url: "https://slow.example.com/mcp", headers: { "X-Ver": "1" } },
        fakeHome
      );
      await saveUpstreamSnapshot(
        buildUpstreamSnapshot({
          upstreamName: "slow",
          rawTools: [{ name: "work", description: "Slow tool" }],
        }),
        fakeHome
      );

      let releaseInFlight!: () => void;
      let startedInFlight!: () => void;
      const inFlightStarted = new Promise<void>((r) => {
        startedInFlight = r;
      });
      const inFlightGate = new Promise<void>((r) => {
        releaseInFlight = r;
      });

      const connector: UpstreamMcpConnector = {
        async listTools() {
          return { tools: [] };
        },
        async callTool(opts) {
          if (opts.arguments?.wait === true) {
            startedInFlight();
            await inFlightGate;
          }
          return {
            structuredContent: {
              ver: opts.config.headers?.["X-Ver"] ?? "none",
              wait: Boolean(opts.arguments?.wait),
            },
          };
        },
        evict() {},
        close() {},
      };

      const host = await createActionDockHost({
        customHome: fakeHome,
        autoLoadCurrentProject: false,
        scanLinkedPackages: false,
        inMemory: true,
        upstreamConnector: connector,
      });

      try {
        const initialRuntime = host.getRuntime("mcp.slow");
        assert.ok(initialRuntime);

        // 1. Concurrent no-op reloads must skip replacing unchanged runtime and keep it intact
        const [noop1, noop2] = await Promise.all([
          host.reloadUpstreamsAsync(),
          host.reloadUpstreamsAsync(),
        ]);
        assert.deepEqual(noop1.added, []);
        assert.deepEqual(noop1.reloaded, []);
        assert.deepEqual(noop1.removed, []);
        assert.equal(noop1.tools, false);
        assert.deepEqual(noop2.reloaded, []);
        assert.equal(noop2.tools, false);
        assert.equal(host.getRuntime("mcp.slow"), initialRuntime);

        // 2. Start an in-flight call on v1, trigger a config change reload while in-flight,
        //    then verify the v1 call drains cleanly while a new call runs on v2.
        const inFlightPromise = host.runAction("mcp.slow/work", { wait: true });
        await inFlightStarted;

        await upsertUpstreamServer(
          "slow",
          { url: "https://slow.example.com/mcp", headers: { "X-Ver": "2" } },
          fakeHome
        );
        const changedReload = await host.reloadUpstreamsAsync();
        assert.deepEqual(changedReload.reloaded, ["mcp.slow"]);
        assert.notEqual(host.getRuntime("mcp.slow"), initialRuntime);

        // Release the in-flight v1 call after replacement; drain grace must let it succeed
        releaseInFlight();
        const inFlightRes = await inFlightPromise;
        assert.equal(inFlightRes.ok, true);
        if (inFlightRes.ok) {
          assert.deepEqual(inFlightRes.data, { ver: "1", wait: true });
        }

        const v2Res = await host.runAction("mcp.slow/work", { wait: false });
        assert.equal(v2Res.ok, true);
        if (v2Res.ok) {
          assert.deepEqual(v2Res.data, { ver: "2", wait: false });
        }
      } finally {
        await host.close();
      }
    });
  });

  describe("Host projectDirs, replaceRuntimeAsync, unregisterRuntimeAsync, and Worker isolation", () => {
    it("expands projectDirs (single package + workspace) and supports atomic replaceRuntimeAsync / unregisterRuntimeAsync", async () => {
      const wsDir = join(tmpDir, "workspace");
      const pkgA = join(wsDir, "pkg-a");
      const pkgB = join(wsDir, "pkg-b");
      writeDiskPackage(pkgA, {
        id: "demo.alpha",
        version: "1.0.0",
        actions: {
          hello: {
            entry: "actions/hello.mjs",
            code: `export default { id: "hello", async run(input) { return { v: 1, name: input.name || "world" }; } };\n`,
          },
        },
      });
      writeDiskPackage(pkgB, {
        id: "demo.beta",
        version: "1.0.0",
        actions: {
          ping: {
            entry: "actions/ping.mjs",
            code: `export default { id: "ping", async run() { return { pong: true }; } };\n`,
          },
        },
      });

      const host = await createActionDockHost({
        customHome: fakeHome,
        autoLoadCurrentProject: false,
        scanLinkedPackages: false,
        inMemory: true,
        projectDirs: [wsDir],
      });

      try {
        const ids = (await host.info()).map((p) => p.id).sort();
        assert.deepEqual(ids, ["demo.alpha", "demo.beta"]);

        const r1 = await host.runAction("demo.alpha/hello", { name: "alice" });
        assert.equal(r1.ok, true);
        if (r1.ok) assert.deepEqual(r1.data, { v: 1, name: "alice" });

        // Atomic hot-swap via replaceRuntimeAsync
        const nextAlpha = new DefaultPackageRuntime({
          projectConfig: {
            id: "demo.alpha",
            name: "demo.alpha",
            version: "2.0.0",
          },
          inMemory: true,
          actions: {
            hello: {
              id: "hello",
              run: async (input: any) => ({ v: 2, name: input.name || "world" }),
            },
          },
        });
        const prevAlpha = await host.replaceRuntimeAsync("demo.alpha", nextAlpha, true);
        assert.ok(prevAlpha);
        await prevAlpha!.close();

        const r2 = await host.runAction("demo.alpha/hello", { name: "bob" });
        assert.equal(r2.ok, true);
        if (r2.ok) assert.deepEqual(r2.data, { v: 2, name: "bob" });

        // Unregister demo.beta
        const removedBeta = await host.unregisterRuntimeAsync("demo.beta");
        assert.ok(removedBeta);
        await removedBeta!.close();
        assert.equal(host.getRuntime("demo.beta"), undefined);
        assert.deepEqual(
          (await host.info()).map((p) => p.id),
          ["demo.alpha"]
        );
      } finally {
        await host.close();
      }
    });

    it("runs disk-loaded packages in Worker thread via workerExecutor while keeping programmatic options.actions in-thread", async () => {
      const diskPkgDir = join(tmpDir, "disk-worker-pkg");
      writeDiskPackage(diskPkgDir, {
        id: "demo.worker",
        actions: {
          where: {
            entry: "actions/where.mjs",
            code: `import { isMainThread, threadId } from "node:worker_threads";
export default {
  id: "where",
  async run() {
    return { isMainThread, threadId };
  },
};
`,
          },
        },
      });

      const workerExecutor = new WorkerPackageExecutor({ drainGraceMs: 2000 });
      const host = await createActionDockHost({
        customHome: fakeHome,
        autoLoadCurrentProject: false,
        scanLinkedPackages: false,
        inMemory: true,
        workerExecutor,
        projectDirs: [diskPkgDir],
        packages: [
          {
            projectConfig: { id: "demo.inmem", name: "demo.inmem", version: "1.0.0" },
            inMemory: true,
            actions: {
              where: {
                id: "where",
                run: async () => {
                  const wt = await import("node:worker_threads");
                  return { isMainThread: wt.isMainThread, threadId: wt.threadId };
                },
              },
            },
          },
        ],
      });

      try {
        const diskRes = await host.runAction("demo.worker/where", {});
        assert.equal(diskRes.ok, true);
        if (diskRes.ok) {
          assert.equal((diskRes.data as any).isMainThread, false);
          assert.ok((diskRes.data as any).threadId > 0);
        }

        const memRes = await host.runAction("demo.inmem/where", {});
        assert.equal(memRes.ok, true);
        if (memRes.ok) {
          assert.equal((memRes.data as any).isMainThread, true);
        }
      } finally {
        await host.close();
        await workerExecutor.close();
      }
    });
  });

  describe("Root requestId propagation across nested ctx.actions.invoke('mcp.*')", () => {
    it("propagates root requestId across multiple nested ctx.actions.invoke('mcp.*') calls without child idempotency conflict", async () => {
      await upsertUpstreamServer(
        "github",
        { url: "https://api.githubcopilot.com/mcp/" },
        fakeHome
      );
      await saveUpstreamSnapshot(
        buildUpstreamSnapshot({
          upstreamName: "github",
          rawTools: [{ name: "createIssue", description: "Create issue" }],
        }),
        fakeHome
      );

      const seenRequestIds: Array<{ title: string; requestId?: string; rootRunId: string }> = [];
      const connector: UpstreamMcpConnector = {
        async listTools() {
          return { tools: [] };
        },
        async callTool(opts) {
          seenRequestIds.push({
            title: String(opts.arguments.title ?? ""),
            requestId: opts.requestId,
            rootRunId: opts.rootRunId,
          });
          return { structuredContent: { created: String(opts.arguments.title ?? "") } };
        },
        close() {},
      };

      let rootRuns = 0;
      const host = await createActionDockHost({
        customHome: fakeHome,
        autoLoadCurrentProject: false,
        scanLinkedPackages: false,
        inMemory: true,
        upstreamConnector: connector,
        packages: [
          {
            projectConfig: {
              id: "demo.caller",
              name: "demo.caller",
              version: "1.0.0",
              actions: {
                orchestrate: {
                  entry: "inline",
                  uses: ["mcp.github/create_issue"],
                },
              },
            },
            inMemory: true,
            actions: {
              orchestrate: {
                id: "orchestrate",
                uses: ["mcp.github/create_issue"],
                run: async (input: any, ctx) => {
                  rootRuns += 1;
                  const first = await ctx.actions.invoke("mcp.github/create_issue", {
                    title: `${input.prefix}-1`,
                  });
                  const second = await ctx.actions.invoke("mcp.github/create_issue", {
                    title: `${input.prefix}-2`,
                  });
                  return { first, second };
                },
              },
            },
          },
        ],
      });

      try {
        const res = await host.runAction(
          "demo.caller/orchestrate",
          { prefix: "bug" },
          { requestId: "req-bridge-nested-1" }
        );
        assert.equal(res.ok, true);
        if (res.ok) {
          assert.deepEqual(res.data, {
            first: { created: "bug-1" },
            second: { created: "bug-2" },
          });
        }

        // Both nested calls received the exact root requestId and shared rootRunId
        assert.equal(seenRequestIds.length, 2);
        assert.equal(seenRequestIds[0].requestId, "req-bridge-nested-1");
        assert.equal(seenRequestIds[1].requestId, "req-bridge-nested-1");
        assert.ok(seenRequestIds[0].rootRunId);
        assert.equal(seenRequestIds[0].rootRunId, seenRequestIds[1].rootRunId);

        // Root-level idempotency must still replay for same requestId + same input
        const replay = await host.runAction(
          "demo.caller/orchestrate",
          { prefix: "bug" },
          { requestId: "req-bridge-nested-1" }
        );
        assert.equal(replay.ok, true);
        assert.equal(replay.runId, res.runId);
        assert.equal(rootRuns, 1);

        // Root-level idempotency must still reject same requestId + different input
        await assert.rejects(
          () =>
            host.runAction(
              "demo.caller/orchestrate",
              { prefix: "different" },
              { requestId: "req-bridge-nested-1" }
            ),
          (err: any) => err instanceof ActionDockError && err.code === IDEMPOTENCY_CONFLICT
        );
      } finally {
        await host.close();
      }
    });

    it("propagates root requestId even when a Worker-isolated disk action calls ctx.actions.invoke('mcp.*')", async () => {
      await upsertUpstreamServer(
        "github",
        { url: "https://api.githubcopilot.com/mcp/" },
        fakeHome
      );
      await saveUpstreamSnapshot(
        buildUpstreamSnapshot({
          upstreamName: "github",
          rawTools: [{ name: "pingUpstream", description: "Ping upstream" }],
        }),
        fakeHome
      );

      const seenRequestIds: Array<string | undefined> = [];
      const connector: UpstreamMcpConnector = {
        async listTools() {
          return { tools: [] };
        },
        async callTool(opts) {
          seenRequestIds.push(opts.requestId);
          return { structuredContent: { echoed: String(opts.arguments.msg ?? "") } };
        },
        close() {},
      };

      const callerDir = join(tmpDir, "worker-caller");
      writeDiskPackage(callerDir, {
        id: "demo.worker-caller",
        actions: {
          relay: {
            entry: "actions/relay.mjs",
            uses: ["mcp.github/ping_upstream"],
            code: `import { isMainThread } from "node:worker_threads";
export default {
  id: "relay",
  uses: ["mcp.github/ping_upstream"],
  async run(input, ctx) {
    const out = await ctx.actions.invoke("mcp.github/ping_upstream", { msg: input.msg });
    return { fromWorker: !isMainThread, out };
  },
};
`,
          },
        },
      });

      const workerExecutor = new WorkerPackageExecutor({ drainGraceMs: 2000 });
      const host = await createActionDockHost({
        customHome: fakeHome,
        autoLoadCurrentProject: false,
        scanLinkedPackages: false,
        inMemory: true,
        workerExecutor,
        upstreamConnector: connector,
        projectDirs: [callerDir],
      });

      try {
        const res = await host.runAction(
          "demo.worker-caller/relay",
          { msg: "hello-bridge" },
          { requestId: "req-worker-bridge-77" }
        );
        assert.equal(res.ok, true);
        if (res.ok) {
          assert.deepEqual(res.data, {
            fromWorker: true,
            out: { echoed: "hello-bridge" },
          });
        }
        assert.deepEqual(seenRequestIds, ["req-worker-bridge-77"]);
      } finally {
        await host.close();
        await workerExecutor.close();
      }
    });
  });

  describe("Server instanceId /health, idleTracker (HTTP + SSE), and authenticated /_control/* routes", () => {
    it("exposes instanceId in /health compatible with checkServerLiveness and enforces auth on /_control/reload & /_control/stop", async () => {
      const host = await createActionDockHost({
        customHome: fakeHome,
        autoLoadCurrentProject: false,
        scanLinkedPackages: false,
        inMemory: true,
        packages: [
          {
            projectConfig: { id: "srv.demo", name: "srv.demo", version: "1.0.0" },
            inMemory: true,
            actions: {
              echo: { id: "echo", run: async (input: any) => input },
            },
          },
        ],
      });

      const instanceId = "inst-wiring-test-001";
      const token = "root-secret-token-xyz";
      const reloadPayloads: Array<Record<string, unknown> | undefined> = [];
      let stopCalled = 0;

      const server = await startActionDockServer(host, {
        host: "127.0.0.1",
        port: 0,
        token,
        allowQueryToken: true, // control routes must still reject query tokens!
        instanceId,
        views: {
          restricted: {
            token: "restricted-view-token",
            packageAllowlist: ["srv.demo"],
          },
        },
        onReload: async (payload) => {
          reloadPayloads.push(payload);
          return { reloaded: ["srv.demo"] };
        },
        onStop: async () => {
          stopCalled += 1;
        },
      });

      try {
        // 1. /health includes instanceId and passes checkServerLiveness
        const healthRes = await fetch(`${server.url}/health`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        assert.equal(healthRes.status, 200);
        const healthBody = (await healthRes.json()) as Record<string, unknown>;
        assert.equal(healthBody.ok, true);
        assert.equal(healthBody.instanceId, instanceId);

        const rec = createServerRegistryRecord({
          name: "local-shared",
          url: server.url,
          instanceId,
          pid: process.pid,
          token,
          reusable: true,
        });
        const liveness = await checkServerLiveness(rec);
        assert.equal(liveness.alive, true);

        // 2. Control routes reject missing auth, wrong token, query token, and scoped view token
        const unauthReload = await fetch(`${server.url}/_control/reload`, { method: "POST" });
        assert.equal(unauthReload.status, 401);

        const queryTokReload = await fetch(`${server.url}/_control/reload?token=${token}`, {
          method: "POST",
        });
        assert.equal(queryTokReload.status, 401);

        const scopedReload = await fetch(`${server.url}/_control/reload`, {
          method: "POST",
          headers: { Authorization: "Bearer restricted-view-token" },
        });
        assert.equal(scopedReload.status, 401);

        const viewPathReload = await fetch(`${server.url}/views/restricted/_control/reload`, {
          method: "POST",
          headers: { Authorization: "Bearer restricted-view-token" },
        });
        assert.equal(viewPathReload.status, 404);

        const getMethodReload = await fetch(`${server.url}/_control/reload`, {
          method: "GET",
          headers: { Authorization: `Bearer ${token}` },
        });
        assert.equal(getMethodReload.status, 405);

        // 3. Disallowed Origin rejected with 403
        const badOriginRes = await fetch(`${server.url}/_control/reload`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            Origin: "https://evil.example.com",
          },
        });
        assert.equal(badOriginRes.status, 403);

        // 4. Authenticated POST /_control/reload succeeds
        const reloadRes = await fetch(`${server.url}/_control/reload`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ packageId: "srv.demo" }),
        });
        assert.equal(reloadRes.status, 200);
        const reloadJson = (await reloadRes.json()) as Record<string, unknown>;
        assert.equal(reloadJson.ok, true);
        assert.deepEqual(reloadJson.reloaded, ["srv.demo"]);
        assert.deepEqual(reloadPayloads, [{ packageId: "srv.demo" }]);

        // 5. Authenticated POST /_control/stop responds 200 and schedules onStop once
        const stopRes1 = await fetch(`${server.url}/_control/stop`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
        });
        assert.equal(stopRes1.status, 200);
        assert.deepEqual(await stopRes1.json(), { ok: true, stopping: true });

        const stopRes2 = await fetch(`${server.url}/_control/stop`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
        });
        assert.equal(stopRes2.status, 200);

        await new Promise((r) => setTimeout(r, 60));
        assert.equal(stopCalled, 1);
      } finally {
        await server.stop();
      }
    });

    it("tracks active HTTP requests and SSE streams in ServerIdleTracker and fires onIdleTimeout after stream closes", async () => {
      let markSlowEntered!: () => void;
      const slowEntered = new Promise<void>((resolveEntered) => {
        markSlowEntered = resolveEntered;
      });
      let releaseSlowAction!: () => void;
      const slowGate = new Promise<void>((resolveGate) => {
        releaseSlowAction = resolveGate;
      });

      const host = await createActionDockHost({
        customHome: fakeHome,
        autoLoadCurrentProject: false,
        scanLinkedPackages: false,
        inMemory: true,
        packages: [
          {
            projectConfig: { id: "srv.idle", name: "srv.idle", version: "1.0.0" },
            inMemory: true,
            actions: {
              slow: {
                id: "slow",
                run: async () => {
                  markSlowEntered();
                  await slowGate;
                  return { done: true };
                },
              },
            },
          },
        ],
      });

      let idleTriggered = 0;
      const idleTracker = new ServerIdleTracker({
        graceMs: 80,
        enabled: true,
        onIdleTimeout: () => {
          idleTriggered += 1;
        },
      });

      const token = "idle-test-token";
      const server = await startActionDockServer(host, {
        host: "127.0.0.1",
        port: 0,
        token,
        packageAllowlist: ["*"],
        idleTracker,
        enableMcp: true,
        mcpHandler: (req: Request, _view) => {
          if (req.method === "GET") {
            let interval: ReturnType<typeof setInterval> | undefined;
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                const enc = new TextEncoder();
                controller.enqueue(enc.encode(": connected\n\n"));
                interval = setInterval(() => {
                  try {
                    controller.enqueue(enc.encode(": ping\n\n"));
                  } catch {
                    if (interval) clearInterval(interval);
                  }
                }, 40);
                req.signal.addEventListener(
                  "abort",
                  () => {
                    if (interval) clearInterval(interval);
                    try {
                      controller.close();
                    } catch {}
                  },
                  { once: true }
                );
              },
              cancel() {
                if (interval) clearInterval(interval);
              },
            });
            return new Response(stream, {
              status: 200,
              headers: { "Content-Type": "text/event-stream" },
            });
          }
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        },
      });

      try {
        // 1. Track in-flight HTTP request
        const slowReqPromise = fetch(`${server.url}/api/v2/packages/srv.idle/actions/slow/run`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ input: {} }),
        });

        // Wait deterministically until request enters slow action
        await slowEntered;
        assert.equal(idleTracker.getSnapshot().activeRequests, 1);
        assert.equal(idleTracker.getSnapshot().graceTimerActive, false);

        // 2. Open SSE stream on /mcp while HTTP request completes
        const sseAbort = new AbortController();
        const sseRes = await fetch(`${server.url}/mcp`, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "text/event-stream",
          },
          signal: sseAbort.signal,
        });
        assert.equal(sseRes.status, 200);
        const reader = sseRes.body!.getReader();
        const firstChunk = await reader.read();
        assert.equal(firstChunk.done, false);

        // Finish the HTTP request — SSE stream must keep server alive!
        releaseSlowAction();
        const slowRes = await slowReqPromise;
        assert.equal(slowRes.status, 200);

        await new Promise((r) => setTimeout(r, 120));
        const snapWithSse = idleTracker.getSnapshot();
        assert.equal(snapWithSse.activeStreams, 1);
        assert.equal(snapWithSse.activeRequests, 0);
        assert.equal(snapWithSse.graceTimerActive, false);
        assert.equal(idleTriggered, 0);

        // 3. Close SSE stream -> activeStreams drops to 0 -> grace timer triggers onIdleTimeout
        await reader.cancel();
        sseAbort.abort();

        await new Promise((r) => setTimeout(r, 180));
        assert.equal(idleTracker.getSnapshot().totalActive, 0);
        assert.equal(idleTriggered, 1);
      } finally {
        idleTracker.dispose();
        await server.stop();
      }
    });
  });
});
