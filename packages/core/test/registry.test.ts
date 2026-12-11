import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { initProject } from "../src/project/init";
import {
  getRegistryStatus,
  linkPackage,
  listLinkedPackages,
  pruneRegistry,
  unlinkPackage,
  resolvePackageRoot,
} from "../src/registry";
import {
  DefaultActionCatalog,
  PackageGraphBuilder,
  resolveAction,
  resolvePlaybook,
} from "../src/catalog";
import { PackageDiscovery } from "../src/catalog/discovery";
import { getRegistryFilePath, loadRegistry } from "../src/registry/registry";
import { createFixturePackage, createTempDir, removeDir } from "./helpers/temp-package";

const actionSource = (body: string) =>
  `import { defineAction } from "@actiondock/sdk";\nexport default defineAction(${body});\n`;

describe("Registry and Linking Mechanism", () => {
  let fakeHome: string;
  let pkgADir: string;
  let pkgBDir: string;

  function buildGraphCatalog(currentProjectRoot?: string) {
    const discovery = new PackageDiscovery({
      ...(currentProjectRoot ? { currentProjectRoot } : {}),
      customHome: fakeHome,
    });
    const graph = new PackageGraphBuilder({
      packages: discovery.discoverSync(),
      ...(currentProjectRoot ? { root: currentProjectRoot } : {}),
    }).buildSync();
    return { graph, catalog: new DefaultActionCatalog(graph) };
  }

  beforeEach(() => {
    fakeHome = createTempDir("actiondock-home-");
    pkgADir = createTempDir("pkg-a-");
    pkgBDir = createTempDir("pkg-b-");

    // Init Package A with action 'common.action' and 'unique.a'
    createFixturePackage(pkgADir, {
      id: "team.pkg-a",
      name: "Package A",
      actions: {
        "common.action": { entry: "actions/common.ts", source: actionSource(`async () => ({ pkg: "A" })`) },
      },
      playbooks: {
        "common-sop": {
          description: "Common SOP in A",
          actions: ["common.action"],
          content: "# Common SOP A",
        },
        "unique-a-sop": {
          description: "Unique SOP in A",
          actions: ["common.action"],
          content: "# Unique SOP A",
        },
      },
    });

    // Init Package B with action 'common.action' and 'unique.b'
    createFixturePackage(pkgBDir, {
      id: "team.pkg-b",
      name: "Package B",
      actions: {
        "common.action": { entry: "actions/common.ts", source: actionSource(`async () => ({ pkg: "B" })`) },
        "unique.b": { entry: "actions/unique-b.ts", source: actionSource(`async () => ({ pkg: "B-unique" })`) },
      },
      playbooks: {
        "common-sop": {
          description: "Common SOP in B",
          actions: ["common.action"],
          content: "# Common SOP B",
        },
        "unique-b-sop": {
          description: "Unique SOP in B",
          actions: ["unique.b"],
          content: "# Unique SOP B",
        },
      },
    });
  });

  afterEach(() => {
    removeDir(fakeHome);
    removeDir(pkgADir);
    removeDir(pkgBDir);
  });

  it("links, lists, and unlinks packages in global registry", async () => {
    // 1. Link pkg A
    const entryA = await linkPackage(pkgADir, fakeHome);
    assert.strictEqual(entryA.id, "team.pkg-a");
    assert.strictEqual(entryA.path, pkgADir);

    // 2. Link pkg B
    const entryB = await linkPackage(pkgBDir, fakeHome);
    assert.strictEqual(entryB.id, "team.pkg-b");

    // 3. List
    const list = listLinkedPackages(fakeHome);
    assert.strictEqual(list.length, 2);
    assert.ok(list.map((p) => p.id).includes("team.pkg-a"));
    assert.ok(list.map((p) => p.id).includes("team.pkg-b"));

    // 4. Unlink
    const unlinked = await unlinkPackage("team.pkg-a", fakeHome);
    assert.strictEqual(unlinked?.id, "team.pkg-a");

    const afterList = listLinkedPackages(fakeHome);
    assert.strictEqual(afterList.length, 1);
    assert.strictEqual(afterList[0].id, "team.pkg-b");
  });

  it("resolves action from current project first", async () => {
    await linkPackage(pkgBDir, fakeHome);

    const { graph, catalog } = buildGraphCatalog(pkgADir);

    // When running inside pkgADir, resolving common.action should resolve to pkg A
    const res = resolveAction("common.action", { graph, catalog, caller: "team.pkg-a" });
    assert.strictEqual(res.package.id, "team.pkg-a");
    assert.strictEqual(graph.packages.get(res.package.id)?.root, pkgADir);
  });

  it("resolves unique action from linked packages when outside of project", async () => {
    await linkPackage(pkgBDir, fakeHome);

    const { graph, catalog } = buildGraphCatalog();

    const res = resolveAction("unique.b", { graph, catalog });
    assert.strictEqual(res.package.id, "team.pkg-b");
    assert.strictEqual(graph.packages.get(res.package.id)?.root, pkgBDir);
  });

  it("detects conflict and allows scoped package resolution", async () => {
    await linkPackage(pkgADir, fakeHome);
    await linkPackage(pkgBDir, fakeHome);

    const { graph, catalog } = buildGraphCatalog();

    // Unscoped common.action should throw error because both A and B provide it
    assert.throws(() => resolveAction("common.action", { graph, catalog }), /ambiguous/i);

    // Scoped package specification should resolve cleanly
    const resA = resolveAction("team.pkg-a/common.action", { graph, catalog });
    assert.strictEqual(resA.package.id, "team.pkg-a");

    const resB = resolveAction("team.pkg-b/common.action", { graph, catalog });
    assert.strictEqual(resB.package.id, "team.pkg-b");
  });

  it("resolves playbook from current project and linked packages", async () => {
    await linkPackage(pkgADir, fakeHome);
    await linkPackage(pkgBDir, fakeHome);

    const { graph } = buildGraphCatalog(pkgADir);

    // 1. Inside pkgADir
    const localRes = resolvePlaybook("common-sop", { graph, caller: "team.pkg-a" });
    assert.strictEqual(localRes.packageId, "team.pkg-a");
    assert.strictEqual(localRes.playbook.description, "Common SOP in A");

    // 2. Outside project: unique playbook
    const { graph: outsideGraph } = buildGraphCatalog();
    const uniqueRes = resolvePlaybook("unique-b-sop", { graph: outsideGraph });
    assert.strictEqual(uniqueRes.packageId, "team.pkg-b");
    assert.strictEqual(uniqueRes.playbook.id, "unique-b-sop");

    // 3. Outside project: conflicting playbook throws
    assert.throws(() => resolvePlaybook("common-sop", { graph: outsideGraph }), /provided by multiple linked packages/);

    // 4. Outside project: scoped playbook resolves cleanly
    const scopedRes = resolvePlaybook("team.pkg-a/common-sop", { graph: outsideGraph });
    assert.strictEqual(scopedRes.packageId, "team.pkg-a");
    assert.strictEqual(scopedRes.playbook.id, "common-sop");
  });

  it("links workspace directory and auto-discovers subprojects", async () => {
    // Create a workspace root containing pkg-sub1 and pkg-sub2
    const wsDir = createTempDir("ws-root-");
    try {
      initProject(join(wsDir, "packages", "sub1"), { id: "team.sub-1", name: "Sub 1" });
      initProject(join(wsDir, "packages", "sub2"), { id: "team.sub-2", name: "Sub 2" });

      // Link the workspace root (which does NOT have actiondock.json itself)
      const result = await linkPackage(wsDir, fakeHome);
      assert.strictEqual(result.isWorkspace, true);
      assert.strictEqual(result.entries.length, 2);
      assert.ok(result.entries.map((e) => e.id).includes("team.sub-1"));
      assert.ok(result.entries.map((e) => e.id).includes("team.sub-2"));

      // listLinkedPackages should list both
      const linked = listLinkedPackages(fakeHome);
      assert.ok(linked.map((p) => p.id).includes("team.sub-1"));
      assert.ok(linked.map((p) => p.id).includes("team.sub-2"));

      // Unlink workspace
      const unlinked = await unlinkPackage(wsDir, fakeHome);
      assert.strictEqual(unlinked?.type, "workspace");
      assert.strictEqual(unlinked?.packagesCount, 2);

      const afterUnlink = listLinkedPackages(fakeHome);
      assert.strictEqual(afterUnlink.find((p) => p.id === "team.sub-1"), undefined);
      assert.strictEqual(afterUnlink.find((p) => p.id === "team.sub-2"), undefined);
    } finally {
      removeDir(wsDir);
    }
  });

  it("dynamically discovers newly added subprojects in linked workspace without re-linking", async () => {
    const wsDir = createTempDir("ws-dynamic-");
    try {
      // 1. Create workspace with initial sub1
      createFixturePackage(join(wsDir, "tools", "sub1"), {
        id: "team.dyn-1",
        name: "Dynamic Sub 1",
        actions: { "dyn.action1": { entry: "actions/dyn1.ts", source: actionSource(`async () => ({ ok: true })`) } },
      });

      // 2. Link workspace
      const res = await linkPackage(wsDir, fakeHome);
      assert.strictEqual(res.isWorkspace, true);
      assert.strictEqual(res.entries.length, 1);

      // 3. Add sub2 into workspace WITHOUT calling linkPackage again (simulating git pull / new package)
      const sub2 = createFixturePackage(join(wsDir, "tools", "sub2"), {
        id: "team.dyn-2",
        name: "Dynamic Sub 2",
        actions: {
          "dyn.action2": { entry: "actions/dyn2.ts", source: actionSource(`async () => ({ fromDyn2: true })`) },
        },
      });

      // 4. listLinkedPackages should automatically include newly added sub2!
      const allLinked = listLinkedPackages(fakeHome);
      assert.ok(allLinked.map((p) => p.id).includes("team.dyn-1"));
      assert.ok(allLinked.map((p) => p.id).includes("team.dyn-2"));

      // 5. resolveAction should seamlessly resolve action from newly added sub2!
      const { graph: wsGraph, catalog: wsCatalog } = buildGraphCatalog();
      const resolved = resolveAction("dyn.action2", { graph: wsGraph, catalog: wsCatalog });
      assert.strictEqual(resolved.package.id, "team.dyn-2");
      assert.strictEqual(wsGraph.packages.get(resolved.package.id)?.root, sub2);
      assert.strictEqual(resolved.ref.actionId, "dyn.action2");
    } finally {
      removeDir(wsDir);
    }
  });

  it("unlink workspace 时兄弟目录前缀的包记录不被误删", async () => {
    // 构造两个同前缀的 workspace 目录：ws-sibling-xxx 与 ws-sibling-xxx-extra（裸 startsWith 会误删后者）
    const wsDirA = createTempDir("ws-sibling-");
    const wsDirB = wsDirA + "-extra";
    try {
      mkdirSync(wsDirB, { recursive: true });
      initProject(join(wsDirA, "packages", "sub-a"), { id: "team.sibling-a", name: "Sibling A" });
      initProject(join(wsDirB, "packages", "sub-b"), { id: "team.sibling-b", name: "Sibling B" });

      await linkPackage(wsDirA, fakeHome);
      await linkPackage(wsDirB, fakeHome);

      const beforeList = listLinkedPackages(fakeHome);
      assert.ok(beforeList.map((p) => p.id).includes("team.sibling-a"));
      assert.ok(beforeList.map((p) => p.id).includes("team.sibling-b"));

      // 仅解除 wsDirA：wsDirB 与其子包必须完整保留
      const unlinked = await unlinkPackage(wsDirA, fakeHome);
      assert.strictEqual(unlinked?.type, "workspace");
      assert.strictEqual(unlinked?.packagesCount, 1);

      const afterList = listLinkedPackages(fakeHome);
      assert.strictEqual(afterList.find((p) => p.id === "team.sibling-a"), undefined);
      assert.notStrictEqual(afterList.find((p) => p.id === "team.sibling-b"), undefined);

      // 通过目录别名解除时同样不得误删兄弟目录下的包记录
      await linkPackage(wsDirA, fakeHome);
      const aliasUnlinked = await unlinkPackage(basename(wsDirB), fakeHome);
      assert.strictEqual(aliasUnlinked?.type, "workspace");
      const finalList = listLinkedPackages(fakeHome);
      assert.notStrictEqual(finalList.find((p) => p.id === "team.sibling-a"), undefined);
      assert.strictEqual(finalList.find((p) => p.id === "team.sibling-b"), undefined);
    } finally {
      removeDir(wsDirA);
      removeDir(wsDirB);
    }
  });

  it("reports registry status and prunes stale links", async () => {
    // 1. Link a valid package A
    await linkPackage(pkgADir, fakeHome);

    // 2. Link a temporary package that will be deleted
    const tempDir = createTempDir("temp-stale-");
    try {
      initProject(tempDir, { id: "team.will-delete", name: "Will Delete" });
      await linkPackage(tempDir, fakeHome);

      // Delete tempDir to simulate stale link
      removeDir(tempDir);

      // 3. getRegistryStatus should detect 1 active and 1 stale
      const statusBefore = getRegistryStatus(fakeHome);
      assert.strictEqual(statusBefore.staleCount, 1);
      assert.strictEqual(statusBefore.packages.some((p: any) => p.id === "team.pkg-a" && p.status === "active"), true);
      assert.strictEqual(statusBefore.packages.some((p: any) => p.id === "team.will-delete" && p.status === "stale"), true);

      // 4. pruneRegistry should remove the stale entry
      const pruneRes = await pruneRegistry(fakeHome);
      assert.strictEqual(pruneRes.prunedPackages.length, 1);
      assert.strictEqual(pruneRes.prunedPackages[0].id, "team.will-delete");

      // 5. getRegistryStatus after prune should have 0 stale
      const statusAfter = getRegistryStatus(fakeHome);
      assert.strictEqual(statusAfter.staleCount, 0);
      assert.strictEqual(statusAfter.packages.length, 1);
      assert.strictEqual(statusAfter.packages[0].id, "team.pkg-a");
    } finally {
      removeDir(tempDir);
    }
  });

  it("resolves scoped package IDs, package root, and playbooks (@scope/pkg)", async () => {
    const scopedDir = createTempDir("scoped-pkg-");
    try {
      createFixturePackage(scopedDir, {
        id: "@team/tools",
        name: "Scoped Tools",
        actions: {
          greet: {
            description: "Scoped Greet Action",
            source: actionSource(`{ id: "greet", run() { return "hello"; } }`),
          },
        },
        playbooks: {
          deploy: {
            description: "Scoped Deploy Playbook",
            actions: ["greet"],
            content: "# Scoped Deploy Playbook\nRun greet\n",
          },
        },
      });

      await linkPackage(scopedDir, fakeHome);

      // 1. resolvePackageRoot should resolve @team/tools without being treated as an invalid explicit file path
      const root = resolvePackageRoot("@team/tools", fakeHome, fakeHome);
      assert.strictEqual(root, scopedDir);

      const { graph: scopedGraph, catalog: scopedCatalog } = buildGraphCatalog();

      // 2. resolvePlaybook should resolve @team/tools/deploy correctly using lastIndexOf
      const pbRes = resolvePlaybook("@team/tools/deploy", { graph: scopedGraph });
      assert.strictEqual(pbRes.packageId, "@team/tools");
      assert.strictEqual(pbRes.playbookId, "deploy");
      assert.strictEqual(pbRes.playbook.description, "Scoped Deploy Playbook");
      assert.strictEqual(pbRes.projectRoot, scopedDir);

      // 3. resolveAction should resolve @team/tools/greet
      const actRes = resolveAction("@team/tools/greet", { graph: scopedGraph, catalog: scopedCatalog });
      assert.strictEqual(actRes.package.id, "@team/tools");
      assert.strictEqual(actRes.ref.actionId, "greet");
      assert.strictEqual(scopedGraph.packages.get(actRes.package.id)?.root, scopedDir);
    } finally {
      removeDir(scopedDir);
    }
  });

  it("rejects duplicate package ID between current project and global registry with PACKAGE_ID_CONFLICT", async () => {
    // Simulate an old linked copy in global registry
    const oldDir = createTempDir("old-pkg-");
    const currentDir = createTempDir("current-pkg-");
    try {
      createFixturePackage(oldDir, {
        id: "team.shared",
        name: "Old Copy",
        actions: {
          echo: {
            description: "Old Echo Action",
            source: actionSource(`{ id: "echo", run: () => "old" }`),
          },
        },
        playbooks: { sop: { description: "Old SOP", content: "# Old SOP\n" } },
      });
      createFixturePackage(currentDir, {
        id: "team.shared",
        name: "Current Working Copy",
        actions: {
          echo: {
            description: "Current Echo Action",
            source: actionSource(`{ id: "echo", run: () => "current" }`),
          },
        },
        playbooks: { sop: { description: "Current SOP", content: "# Current SOP\n" } },
      });

      // Link the old directory in registry
      await linkPackage(oldDir, fakeHome);

      // When executing inside currentDir with conflict present:
      // 1. resolvePackageRoot should throw PACKAGE_ID_CONFLICT
      assert.throws(
        () => resolvePackageRoot("team.shared", currentDir, fakeHome),
        (err: any) => err?.code === "PACKAGE_ID_CONFLICT"
      );

      // 2. PackageDiscovery should propagate PACKAGE_ID_CONFLICT
      const prioDiscovery = new PackageDiscovery({ currentProjectRoot: currentDir, customHome: fakeHome });
      assert.throws(() => prioDiscovery.discoverSync(), (err: any) => err?.code === "PACKAGE_ID_CONFLICT");

      // 3. PackageGraphBuilder should detect root conflict with devLinkMap
      assert.throws(
        () => new PackageGraphBuilder({ root: currentDir, customHome: fakeHome, allowDevLinks: true }).buildSync(),
        (err: any) => err?.code === "PACKAGE_ID_CONFLICT"
      );

      // 4. Unlinking the old copy resolves the conflict cleanly
      await unlinkPackage("team.shared", fakeHome);

      assert.strictEqual(resolvePackageRoot("team.shared", currentDir, fakeHome), currentDir);

      const { graph: prioGraph, catalog: prioCatalog } = buildGraphCatalog(currentDir);

      const syncAct = resolveAction("team.shared/echo", { graph: prioGraph, catalog: prioCatalog });
      assert.strictEqual(prioGraph.packages.get(syncAct.package.id)?.root, currentDir);

      const pbRes = resolvePlaybook("team.shared/sop", { graph: prioGraph });
      assert.strictEqual(pbRes.projectRoot, currentDir);
      assert.strictEqual(pbRes.playbook.description, "Current SOP");
    } finally {
      removeDir(oldDir);
      removeDir(currentDir);
    }
  });

  it("manages links and migrates legacy schemaVersion 1 formats seamlessly", async () => {
    // 1. Link packages using standard link
    await linkPackage(pkgADir, fakeHome);
    await linkPackage(pkgBDir, fakeHome);

    // 2. List packages
    const list = listLinkedPackages(fakeHome);
    assert.strictEqual(list.length, 2);
    assert.strictEqual(list.some((l) => l.path === pkgADir), true);
    assert.strictEqual(list.some((l) => l.path === pkgBDir), true);

    // 3. Unlink package
    await unlinkPackage("team.pkg-a", fakeHome);
    const updatedList = listLinkedPackages(fakeHome);
    assert.strictEqual(updatedList.length, 1);
    assert.strictEqual(updatedList[0].path, pkgBDir);

    // 4. Test raw migration when registry file contains ONLY schemaVersion 1 links
    const filePath = getRegistryFilePath(fakeHome);
    writeFileSync(
      filePath,
      JSON.stringify({
        schemaVersion: 1,
        links: [{ type: "package", path: pkgADir, linkedAt: new Date().toISOString() }],
      }),
      "utf-8"
    );

    const migrated = loadRegistry(fakeHome);
    assert.notStrictEqual(migrated.packages["team.pkg-a"], undefined);
    assert.strictEqual(migrated.packages["team.pkg-a"].path, pkgADir);
  });
});
