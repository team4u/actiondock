import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MANIFEST_NOT_FOUND,
  PACKAGE_ID_CONFLICT,
  PROJECT_ROOT_NOT_FOUND,
} from "../src/errors";
import { WorkerPackageExecutor } from "../src/execution/worker-executor";
import {
  PackagesReloader,
  resolveDirectoryPackagesAsync,
  type CatalogChangeEvent,
} from "../src/host/packages-reloader";
import { HostRuntimeRegistry } from "../src/host/runtime-registry";
import type { ActionBindings } from "../src/invocation/bindings";
import { InvocationPolicy } from "../src/invocation/policy";
import { linkPackage, listLinkedWorkspaces } from "../src/registry/registry";
import type { Clock } from "../src/storage/clock";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class MutableTestClock implements Clock {
  private currentMs: number;
  constructor(initialMs = 1_700_000_000_000) {
    this.currentMs = initialMs;
  }
  now(): Date {
    return new Date(this.currentMs);
  }
  monotonic(): number {
    return this.currentMs;
  }
  async sleep(ms: number): Promise<void> {
    this.currentMs += ms;
  }
  advance(ms: number): void {
    this.currentMs += ms;
  }
}

function createPackageDir(
  root: string,
  opts: {
    id: string;
    version?: string;
    actionCode?: string;
    actionDescription?: string;
    playbookContent?: string;
    withSkillMd?: boolean;
  }
): void {
  mkdirSync(join(root, "actions"), { recursive: true });
  writeFileSync(
    join(root, "actions", "run.ts"),
    opts.actionCode ?? `export default { async run() { return { id: "${opts.id}", v: "${opts.version || "1.0.0"}" }; } };\n`,
    "utf-8"
  );
  if (opts.playbookContent !== undefined) {
    mkdirSync(join(root, "playbooks"), { recursive: true });
    writeFileSync(join(root, "playbooks", "guide.md"), opts.playbookContent, "utf-8");
  }
  if (opts.withSkillMd) {
    writeFileSync(join(root, "SKILL.md"), `---\nname: ${opts.id}\n---\n`, "utf-8");
  }
  const manifest = {
    id: opts.id,
    name: opts.id,
    version: opts.version || "1.0.0",
    actions: {
      run: {
        entry: "actions/run.ts",
        description: opts.actionDescription || `run ${opts.id}`,
      },
    },
  };
  writeFileSync(join(root, "actiondock.json"), JSON.stringify(manifest, null, 2), "utf-8");
}

function createTestRegistry(): HostRuntimeRegistry {
  const policy = new InvocationPolicy();
  return new HostRuntimeRegistry({
    policy,
    createInvoker: () => async () => {
      throw new Error("unused");
    },
  });
}

async function waitUntil(predicate: () => boolean, timeoutMs = 4000, intervalMs = 30): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe("resolveDirectoryPackagesAsync & linkPackage({ workspace: true })", () => {
  it("resolves both ordinary Action Packages (without SKILL.md) and source-mode Skills, ignoring node_modules/.git", async () => {
    const root = makeTempDir("ad-dir-scan-");
    createPackageDir(join(root, "ordinary-pkg"), { id: "team.ordinary", withSkillMd: false });
    createPackageDir(join(root, "skill-pkg"), { id: "team.skill", withSkillMd: true });
    // Ignored directories must not be picked up
    createPackageDir(join(root, "node_modules", "ignored-pkg"), { id: "team.ignored" });
    createPackageDir(join(root, ".git", "hidden-pkg"), { id: "team.hidden" });

    const res = await resolveDirectoryPackagesAsync([root]);
    const ids = res.packages.map((p) => p.packageId).sort();
    assert.deepEqual(ids, ["team.ordinary", "team.skill"]);
    assert.equal(res.diagnostics.length, 0);

    // Direct package directory (directly containing actiondock.json) is treated as single package
    const directRes = await resolveDirectoryPackagesAsync([join(root, "ordinary-pkg")]);
    assert.deepEqual(directRes.packages.map((p) => p.packageId), ["team.ordinary"]);
  });

  it("throws loudly on missing or empty explicit dir without falling back upward via findProjectRoot", async () => {
    const parent = makeTempDir("ad-no-fallback-");
    // Put actiondock.json in parent, and create an empty child directory inside it
    createPackageDir(parent, { id: "parent.pkg" });
    const emptyChild = join(parent, "empty-subdir");
    mkdirSync(emptyChild, { recursive: true });

    await assert.rejects(
      () => resolveDirectoryPackagesAsync([join(parent, "does-not-exist")]),
      (err: any) => err.code === PROJECT_ROOT_NOT_FOUND
    );

    // Must throw MANIFEST_NOT_FOUND instead of falling back up to parent.pkg!
    await assert.rejects(
      () => resolveDirectoryPackagesAsync([emptyChild]),
      (err: any) => err.code === MANIFEST_NOT_FOUND
    );
  });

  it("enforces PACKAGE_ID_CONFLICT when duplicate packageId maps to different physical paths", async () => {
    const root = makeTempDir("ad-conflict-");
    createPackageDir(join(root, "copy-a"), { id: "dup.pkg" });
    createPackageDir(join(root, "copy-b"), { id: "dup.pkg" });

    await assert.rejects(
      () => resolveDirectoryPackagesAsync([root]),
      (err: any) => err.code === PACKAGE_ID_CONFLICT
    );

    // Same physical path passed twice is deduplicated cleanly
    const deduped = await resolveDirectoryPackagesAsync([
      join(root, "copy-a"),
      join(root, "copy-a"),
    ]);
    assert.deepEqual(deduped.packages.map((p) => p.packageId), ["dup.pkg"]);
  });

  it("allows pre-linking an empty directory as a workspace via linkPackage({ workspace: true }) and discovers newly added packages", async () => {
    const customHome = makeTempDir("ad-home-ws-");
    const emptyWs = makeTempDir("ad-empty-ws-");

    const linkResult = await linkPackage(emptyWs, customHome, { workspace: true });
    assert.equal(linkResult.isWorkspace, true);
    assert.deepEqual(linkResult.entries, []);

    const workspaces = listLinkedWorkspaces(customHome);
    assert.equal(workspaces.length, 1);
    assert.equal(workspaces[0].path, emptyWs);

    // Start PackagesReloader in scanLinkedPackages mode while workspace is still empty
    const registry = createTestRegistry();
    const workerExecutor = new WorkerPackageExecutor();
    const clock = new MutableTestClock();
    const events: CatalogChangeEvent[] = [];

    const reloader = new PackagesReloader({
      scanLinkedPackages: true,
      customHome,
      registry,
      workerExecutor,
      reloadMode: "version",
      clock,
      inMemory: true,
      onCatalogChange: (evt) => events.push(evt),
    });

    try {
      const initial = await reloader.start();
      assert.deepEqual(initial.added, []);

      // Drop a brand new package into the pre-linked workspace
      createPackageDir(join(emptyWs, "new-skill"), {
        id: "ws.new.skill",
        version: "1.0.0",
        playbookContent: "# Guide\nStep one.\n",
      });

      clock.advance(2500);
      const updated = await reloader.checkForUpdates();
      assert.deepEqual(updated.added, ["ws.new.skill"]);
      assert.equal(registry.hasRuntime("ws.new.skill"), true);
      assert.equal(events.length, 1);
      assert.equal(events[0].tools, true);
      assert.equal(events[0].resources, true);
      assert.equal(events[0].prompts, true);
    } finally {
      await reloader.close();
      await workerExecutor.close();
    }
  });
});

describe("PackagesReloader fault isolation, triggers, and catalog change events", () => {
  it("isolates broken actiondock.json and syntax errors while preserving healthy siblings and previous generation", async () => {
    const root = makeTempDir("ad-fault-iso-");
    createPackageDir(join(root, "healthy"), {
      id: "pkg.healthy",
      version: "1.0.0",
      actionCode: `export default { async run() { return { rev: 1 }; } };\n`,
    });
    // Broken manifest sibling
    const brokenDir = join(root, "broken-manifest");
    mkdirSync(brokenDir, { recursive: true });
    writeFileSync(join(brokenDir, "actiondock.json"), `{ invalid json !!!`, "utf-8");

    const registry = createTestRegistry();
    const workerExecutor = new WorkerPackageExecutor();
    const reloader = new PackagesReloader({
      dirs: [root],
      registry,
      workerExecutor,
      reloadMode: "off",
      inMemory: true,
      preflight: true,
    });

    try {
      const startRes = await reloader.start();
      assert.deepEqual(startRes.added, ["pkg.healthy"]);
      assert.equal(startRes.failed.length, 1);
      assert.equal(reloader.getDiagnostics().length, 1);

      const rt1 = registry.getRuntime("pkg.healthy")!;
      const run1 = await rt1.runAction("run", {});
      assert.equal(run1.ok, true);
      assert.deepEqual(run1.data, { rev: 1 });
      const gen1 = reloader.getGenerationId("pkg.healthy");

      // Introduce syntax error in healthy package and trigger reload -> MUST keep Gen 1 alive!
      writeFileSync(join(root, "healthy", "actions", "run.ts"), `export default { broken( !!!`, "utf-8");
      const failedReload = await reloader.reload("pkg.healthy");
      assert.equal(failedReload.reloaded.length, 0);
      assert.equal(failedReload.failed.length, 1);
      assert.equal(failedReload.failed[0].stage, "preflight");
      assert.equal(reloader.getGenerationId("pkg.healthy"), gen1);

      // Healthy Gen 1 still executes cleanly!
      const stillWorks = await registry.getRuntime("pkg.healthy")!.runAction("run", {});
      assert.equal(stillWorks.ok, true);
      assert.deepEqual(stillWorks.data, { rev: 1 });

      // Fix syntax error -> reload succeeds and swaps to Gen 2!
      writeFileSync(
        join(root, "healthy", "actions", "run.ts"),
        `export default { async run() { return { rev: 2 }; } };\n`,
        "utf-8"
      );
      const fixedReload = await reloader.reload("pkg.healthy");
      assert.deepEqual(fixedReload.reloaded, ["pkg.healthy"]);
      assert.notEqual(reloader.getGenerationId("pkg.healthy"), gen1);
      assert.equal(reloader.getDiagnostic("pkg.healthy"), undefined);

      const run2 = await registry.getRuntime("pkg.healthy")!.runAction("run", {});
      assert.equal(run2.ok, true);
      assert.deepEqual(run2.data, { rev: 2 });
    } finally {
      await reloader.close();
      await workerExecutor.close();
    }
  });

  it("enforces >=2s throttle in version mode, detects version/digest/playbook changes, and supports explicit reload()", async () => {
    const root = makeTempDir("ad-version-mode-");
    createPackageDir(join(root, "app"), {
      id: "pkg.ver",
      version: "1.0.0",
      actionCode: `export default { async run() { return { v: "1.0.0" }; } };\n`,
      playbookContent: "# v1\n",
    });

    const clock = new MutableTestClock();
    const registry = createTestRegistry();
    const workerExecutor = new WorkerPackageExecutor();
    const events: CatalogChangeEvent[] = [];

    const reloader = new PackagesReloader({
      dirs: [root],
      registry,
      workerExecutor,
      reloadMode: "version",
      versionCheckThrottleMs: 500, // Must clamp up to >= 2000ms
      clock,
      inMemory: true,
      onCatalogChange: (e) => events.push(e),
    });

    try {
      await reloader.start();
      assert.equal(events.length, 1);

      // First checkForUpdates runs (lastVersionCheckMonotonic was -Infinity)
      const firstCheck = await reloader.checkForUpdates();
      assert.equal(firstCheck.skippedByThrottle, undefined);
      assert.deepEqual(firstCheck.unchanged, ["pkg.ver"]);

      // Update playbook + version on disk
      writeFileSync(join(root, "app", "playbooks", "guide.md"), "# v2 updated playbook\n", "utf-8");

      // Within 1999ms: MUST be throttled!
      clock.advance(1999);
      const throttled = await reloader.checkForUpdates();
      assert.equal(throttled.skippedByThrottle, true);
      assert.equal(events.length, 1);

      // At 2000ms: check executes, detects playbook change -> emits resources+prompts only (tools: false)
      clock.advance(1);
      const secondCheck = await reloader.checkForUpdates();
      assert.equal(secondCheck.skippedByThrottle, undefined);
      assert.deepEqual(secondCheck.reloaded, ["pkg.ver"]);
      assert.equal(events.length, 2);
      assert.equal(events[1].tools, false);
      assert.equal(events[1].resources, true);
      assert.equal(events[1].prompts, true);

      // Change only action description in manifest (without waiting 2s) and call explicit reload() -> bypasses throttle!
      createPackageDir(join(root, "app"), {
        id: "pkg.ver",
        version: "1.1.0",
        actionDescription: "updated description",
        actionCode: `export default { async run() { return { v: "1.1.0" }; } };\n`,
        playbookContent: "# v2 updated playbook\n",
      });
      const explicit = await reloader.reload();
      assert.deepEqual(explicit.reloaded, ["pkg.ver"]);
      assert.equal(events.length, 3);
      assert.equal(events[2].tools, true);
      assert.equal(events[2].resources, false);
      assert.equal(events[2].prompts, false);

      const res = await registry.getRuntime("pkg.ver")!.runAction("run", {});
      assert.equal(res.ok, true);
      assert.deepEqual(res.data, { v: "1.1.0" });
    } finally {
      await reloader.close();
      await workerExecutor.close();
    }
  });

  it("watches source files in dev mode (debounced) and watches upstreams.json / upstream-snapshots/", async () => {
    const root = makeTempDir("ad-dev-watch-");
    const customHome = makeTempDir("ad-upstream-watch-");
    const actiondockDir = join(customHome, ".actiondock");
    const snapshotsDir = join(actiondockDir, "upstream-snapshots");
    mkdirSync(snapshotsDir, { recursive: true });
    writeFileSync(join(actiondockDir, "upstreams.json"), JSON.stringify({ version: "1", mcpServers: {} }), "utf-8");

    createPackageDir(join(root, "devpkg"), {
      id: "pkg.dev",
      version: "1.0.0",
      actionCode: `export default { async run() { return { body: "v1" }; } };\n`,
    });

    const registry = createTestRegistry();
    const workerExecutor = new WorkerPackageExecutor();
    const events: CatalogChangeEvent[] = [];
    let upstreamCallbackCount = 0;

    const reloader = new PackagesReloader({
      dirs: [root],
      customHome,
      registry,
      workerExecutor,
      reloadMode: "dev",
      debounceMs: 80,
      watchUpstreams: true,
      inMemory: true,
      onUpstreamsChanged: () => {
        upstreamCallbackCount += 1;
        return { tools: true, packageIds: ["mcp.demo"] };
      },
      onCatalogChange: (e) => events.push(e),
    });

    try {
      await reloader.start();
      const gen1 = reloader.getGenerationId("pkg.dev");

      // Edit action .ts file WITHOUT changing version -> dev watcher triggers debounced generation swap
      writeFileSync(
        join(root, "devpkg", "actions", "run.ts"),
        `export default { async run() { return { body: "v2" }; } };\n`,
        "utf-8"
      );

      await waitUntil(() => reloader.getGenerationId("pkg.dev") !== gen1, 4000);
      const res = await registry.getRuntime("pkg.dev")!.runAction("run", {});
      assert.equal(res.ok, true);
      assert.deepEqual(res.data, { body: "v2" });

      // Trigger upstream snapshot write -> debounced onUpstreamsChanged + upstream-changed CatalogChangeEvent
      writeFileSync(
        join(snapshotsDir, "demo.json"),
        JSON.stringify({ syncedAt: new Date().toISOString(), tools: [] }),
        "utf-8"
      );

      await waitUntil(() => upstreamCallbackCount >= 1, 4000);
      const upstreamEvent = events.find((e) => e.reason === "upstream-changed");
      assert.ok(upstreamEvent);
      assert.equal(upstreamEvent.tools, true);
      assert.deepEqual(upstreamEvent.packageIds, ["mcp.demo"]);
    } finally {
      await reloader.close();
      await workerExecutor.close();
    }
  });

  it("keeps previous Worker generation live and executable when loadBindings or replaceRuntimeAsync fails during reload", async () => {
    const root = makeTempDir("ad-atomic-swap-");
    createPackageDir(join(root, "app"), {
      id: "pkg.atomic",
      version: "1.0.0",
      actionCode: `export default { async run() { return { rev: 1 }; } };\n`,
    });

    const registry = createTestRegistry();
    const workerExecutor = new WorkerPackageExecutor();
    let failMode: "none" | "loadBindings" | "invalidRemoteBinding" = "none";

    const reloader = new PackagesReloader({
      dirs: [root],
      registry,
      workerExecutor,
      reloadMode: "off",
      inMemory: true,
      preflight: true,
      loadBindings: async (): Promise<ActionBindings> => {
        if (failMode === "loadBindings") {
          throw new Error("simulated loadBindings failure");
        }
        if (failMode === "invalidRemoteBinding") {
          return {
            "other/act": { default: { type: "remote", profile: "missing-profile-for-rollback-test" } },
          };
        }
        return {};
      },
    });

    try {
      await reloader.start();
      const gen1Runner = workerExecutor.getGeneration("pkg.atomic")!;
      const gen1Id = reloader.getGenerationId("pkg.atomic");
      assert.ok(gen1Runner);

      const res1 = await registry.getRuntime("pkg.atomic")!.runAction("run", {});
      assert.equal(res1.ok, true);
      assert.deepEqual(res1.data, { rev: 1 });

      // Update source to v2, then fail in loadBindings -> Gen 1 MUST remain live (not draining, not terminated)
      writeFileSync(
        join(root, "app", "actions", "run.ts"),
        `export default { async run() { return { rev: 2 }; } };\n`,
        "utf-8"
      );
      failMode = "loadBindings";
      const failed1 = await reloader.reload("pkg.atomic");
      assert.equal(failed1.reloaded.length, 0);
      assert.equal(failed1.failed.length, 1);
      assert.equal(failed1.failed[0].stage, "load");
      assert.equal(reloader.getGenerationId("pkg.atomic"), gen1Id);
      assert.equal(workerExecutor.getGeneration("pkg.atomic"), gen1Runner);
      assert.equal(gen1Runner.isDraining, false);
      assert.equal(gen1Runner.isTerminated, false);

      const afterBindingsFail = await registry.getRuntime("pkg.atomic")!.runAction("run", {});
      assert.equal(afterBindingsFail.ok, true);
      assert.deepEqual(afterBindingsFail.data, { rev: 1 });

      // Now fail inside registry.replaceRuntimeAsync (invalid remote profile) -> Gen 1 MUST STILL remain live!
      failMode = "invalidRemoteBinding";
      const failed2 = await reloader.reload("pkg.atomic");
      assert.equal(failed2.reloaded.length, 0);
      assert.equal(failed2.failed.length, 1);
      assert.equal(workerExecutor.getGeneration("pkg.atomic"), gen1Runner);
      assert.equal(gen1Runner.isDraining, false);
      assert.equal(gen1Runner.isTerminated, false);

      const afterReplaceFail = await registry.getRuntime("pkg.atomic")!.runAction("run", {});
      assert.equal(afterReplaceFail.ok, true);
      assert.deepEqual(afterReplaceFail.data, { rev: 1 });

      // Clear fault -> reload succeeds, swaps to v2, and retires Gen 1
      failMode = "none";
      const okReload = await reloader.reload("pkg.atomic");
      assert.deepEqual(okReload.reloaded, ["pkg.atomic"]);
      assert.notEqual(workerExecutor.getGeneration("pkg.atomic"), gen1Runner);
      const res2 = await registry.getRuntime("pkg.atomic")!.runAction("run", {});
      assert.equal(res2.ok, true);
      assert.deepEqual(res2.data, { rev: 2 });
    } finally {
      await reloader.close();
      await workerExecutor.close();
    }
  });

  it("lazily attaches watcher to late-created upstream-snapshots/ directory so subsequent snapshot writes trigger reloads", async () => {
    const customHome = makeTempDir("ad-late-snapshots-");
    const actiondockDir = join(customHome, ".actiondock");
    const snapshotsDir = join(actiondockDir, "upstream-snapshots");
    // Only .actiondock exists at start(); upstream-snapshots/ does NOT exist yet!
    mkdirSync(actiondockDir, { recursive: true });
    writeFileSync(join(actiondockDir, "upstreams.json"), JSON.stringify({ version: "1", mcpServers: {} }), "utf-8");

    const registry = createTestRegistry();
    const workerExecutor = new WorkerPackageExecutor();
    let callbackCount = 0;

    const reloader = new PackagesReloader({
      customHome,
      registry,
      workerExecutor,
      reloadMode: "off",
      debounceMs: 60,
      watchUpstreams: true,
      inMemory: true,
      onUpstreamsChanged: () => {
        callbackCount += 1;
        return { tools: true, packageIds: ["mcp.late"] };
      },
    });

    try {
      await reloader.start();
      assert.equal(callbackCount, 0);

      // 1. Late-create upstream-snapshots/ directory after startup
      mkdirSync(snapshotsDir, { recursive: true });
      await waitUntil(() => callbackCount >= 1, 4000);
      const countAfterCreate = callbackCount;

      // 2. Write a new snapshot file inside the late-created directory -> MUST be detected by lazily attached watcher!
      await new Promise((r) => setTimeout(r, 100));
      writeFileSync(
        join(snapshotsDir, "late-server.json"),
        JSON.stringify({ syncedAt: new Date().toISOString(), tools: [{ id: "ping" }] }),
        "utf-8"
      );
      await waitUntil(() => callbackCount > countAfterCreate, 4000);
      const countAfterFirstWrite = callbackCount;

      // 3. Subsequent update to snapshot file inside upstream-snapshots/ -> ALSO detected!
      await new Promise((r) => setTimeout(r, 100));
      writeFileSync(
        join(snapshotsDir, "late-server.json"),
        JSON.stringify({ syncedAt: new Date().toISOString(), tools: [{ id: "ping" }, { id: "pong" }] }),
        "utf-8"
      );
      await waitUntil(() => callbackCount > countAfterFirstWrite, 4000);
    } finally {
      await reloader.close();
      await workerExecutor.close();
    }
  });
});
