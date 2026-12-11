import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createActionDock, PACKAGE_ID_CONFLICT } from "../src/index";
import {
  getRegistryFilePath,
  linkPackage,
  listLinkedPackages,
  resolvePackageRoot,
  unlinkPackage,
} from "../src/registry";
import { PackageDiscovery } from "../src/catalog/discovery";
import { PackageGraphBuilder } from "../src/catalog/graph";
import { quotePathForCli } from "../src/registry/package-conflict";
import { runDoctorChecks } from "../src/doctor";
import {
  createFixturePackage,
  createTempDir,
  removeDir,
  updatePackageManifest,
  type DiskPackageSpec,
} from "./helpers/temp-package";

/**
 * 判断诊断报告文本是否提及指定目录。
 * Windows 路径反斜杠在 JSON 序列化中会被转义，需同时匹配原始与转义形式，
 * 确保正反两类断言在双平台都真实生效。
 */
function reportMentionsPath(report: unknown, dir: string): boolean {
  const text = JSON.stringify(report) || "";
  return text.includes(dir) || text.includes(JSON.stringify(dir).slice(1, -1));
}

describe("Package ID Conflict Resolution & Identity Uniqueness Regressions", () => {
  let fakeHome: string;
  let testBaseDir: string;

  beforeEach(() => {
    fakeHome = createTempDir("ad-conflict-home-");
    testBaseDir = createTempDir("ad-conflict-test-");
  });

  afterEach(() => {
    removeDir(fakeHome);
    removeDir(testBaseDir);
  });

  function makePkg(
    relPath: string,
    id: string,
    name?: string,
    extra: Omit<DiskPackageSpec, "id" | "name"> = {}
  ): string {
    return createFixturePackage(join(testBaseDir, relPath), { id, name: name || id, ...extra });
  }

  function renamePkg(dir: string, newId: string): void {
    updatePackageManifest(dir, (cfg) => {
      cfg.id = newId;
    });
  }

  function writeHandcraftedRegistry(spec: {
    packages?: Record<string, { id?: string; name?: string; version?: string; path: string }>;
    workspaces?: string[];
  }): void {
    const linkedAt = new Date().toISOString();
    const packages = Object.fromEntries(
      Object.entries(spec.packages ?? {}).map(([key, pkg]) => [
        key,
        { id: pkg.id ?? key, name: pkg.name ?? key, version: pkg.version ?? "1.0.0", path: pkg.path, linkedAt },
      ])
    );
    const workspaces = Object.fromEntries((spec.workspaces ?? []).map((wsPath) => [wsPath, { path: wsPath, linkedAt }]));
    mkdirSync(join(fakeHome, ".actiondock"), { recursive: true });
    writeFileSync(getRegistryFilePath(fakeHome), JSON.stringify({ version: "2.0.0", packages, workspaces }, null, 2));
  }

  it("single package: rejects conflicting link and leaves registry completely intact", async () => {
    const pkgADir = makePkg("pkg-a", "shared.pkg", "Package A");
    const pkgBDir = makePkg("pkg-b", "shared.pkg", "Package B");

    // First link succeeds
    const resA = await linkPackage(pkgADir, fakeHome);
    assert.strictEqual(resA.id, "shared.pkg");

    // Second link with same ID and different path must fail
    await assert.rejects(
      async () => {
        await linkPackage(pkgBDir, fakeHome);
      },
      (err: any) => {
        assert.strictEqual(err.code, PACKAGE_ID_CONFLICT);
        assert.ok(err.message.includes("PACKAGE_ID_CONFLICT"));
        assert.ok(err.hint.includes("ad unlink"));
        return true;
      }
    );

    // Registry must remain intact with only pkg-a
    const linked = listLinkedPackages(fakeHome);
    assert.strictEqual(linked.length, 1);
    assert.strictEqual(linked[0].path, pkgADir);
  });

  it("workspace: rejects cross-workspace conflict and leaves registry intact", async () => {
    const ws1Dir = join(testBaseDir, "ws1");
    const ws2Dir = join(testBaseDir, "ws2");
    makePkg("ws1/tool-x", "common.tool", "Tool WS1");
    makePkg("ws2/tool-x", "common.tool", "Tool WS2");

    // Link ws1
    await linkPackage(ws1Dir, fakeHome);

    // Link ws2 conflicting with ws1 subpackage
    await assert.rejects(
      async () => {
        await linkPackage(ws2Dir, fakeHome);
      },
      (err: any) => {
        assert.strictEqual(err.code, PACKAGE_ID_CONFLICT);
        assert.strictEqual(err.details.existingWorkspaceRoot, ws1Dir);
        assert.ok(err.hint.includes(`ad unlink '${ws1Dir}'`));
        assert.ok(err.hint.includes("连带解除"));
        return true;
      }
    );

    // Registry must only contain ws1
    const regRaw = JSON.parse(readFileSync(getRegistryFilePath(fakeHome), "utf-8"));
    assert.ok(regRaw.workspaces[ws1Dir]);
    assert.strictEqual(regRaw.workspaces[ws2Dir], undefined);
  });

  it("workspace: rejects duplicate package ID within same workspace during link", async () => {
    const wsDir = join(testBaseDir, "intra-ws");
    makePkg("intra-ws/dir1", "dupe.id", "Dupe 1");
    makePkg("intra-ws/dir2", "dupe.id", "Dupe 2");

    await assert.rejects(
      async () => {
        await linkPackage(wsDir, fakeHome);
      },
      (err: any) => {
        assert.strictEqual(err.code, PACKAGE_ID_CONFLICT);
        return true;
      }
    );

    if (existsSync(getRegistryFilePath(fakeHome))) {
      const regRaw = JSON.parse(readFileSync(getRegistryFilePath(fakeHome), "utf-8"));
      assert.strictEqual(Object.keys(regRaw.workspaces || {}).length, 0);
    }
  });

  it("deduplicates identical realpath and symlinks/junction aliases", async () => {
    const pkgDir = makePkg("pkg-orig", "alias.tool", "Alias Tool");
    const symlinkDir = join(testBaseDir, "pkg-symlink");
    symlinkSync(pkgDir, symlinkDir, "junction");

    // Link original
    await linkPackage(pkgDir, fakeHome);

    // Link via symlink to same directory must not throw and deduplicate
    const resSym = await linkPackage(symlinkDir, fakeHome);
    assert.strictEqual(resSym.id, "alias.tool");

    const linked = listLinkedPackages(fakeHome);
    assert.strictEqual(linked.length, 1);
  });

  it("concurrent conflicting links: at most one succeeds", async () => {
    const dirA = makePkg("race-a", "race.pkg", "Race A");
    const dirB = makePkg("race-b", "race.pkg", "Race B");

    const results = await Promise.allSettled([linkPackage(dirA, fakeHome), linkPackage(dirB, fakeHome)]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");

    assert.strictEqual(fulfilled.length, 1);
    assert.strictEqual(rejected.length, 1);
    const err = (rejected[0] as PromiseRejectedResult).reason;
    assert.strictEqual(err.code, PACKAGE_ID_CONFLICT);
  });

  it("dynamically added subpackage into workspace causing conflict is detected", async () => {
    const wsDir = join(testBaseDir, "ws-dyn");
    const standaloneDir = makePkg("pkg-dyn", "dyn.tool", "Standalone Tool");
    await linkPackage(standaloneDir, fakeHome);

    // Link empty workspace first
    makePkg("ws-dyn/sub-initial", "initial.tool", "Initial Tool");
    await linkPackage(wsDir, fakeHome);

    // Now dynamically add conflicting subproject into workspace
    const subConflict = makePkg("ws-dyn/sub-conflict", "dyn.tool", "Conflicting Tool in WS");

    // Dynamic scan via listLinkedPackages must throw PACKAGE_ID_CONFLICT
    assert.throws(
      () => listLinkedPackages(fakeHome),
      (err: any) => {
        assert.strictEqual(err.code, PACKAGE_ID_CONFLICT);
        assert.ok(
          (err.details.existingPath === subConflict && err.details.incomingPath === standaloneDir) ||
            (err.details.existingPath === standaloneDir && err.details.incomingPath === subConflict)
        );
        return true;
      }
    );
  });

  it("handcrafted historical conflict in registry blocks discovery, Host, and GraphBuilder", async () => {
    const ws1 = join(testBaseDir, "hist-ws1");
    const ws2 = join(testBaseDir, "hist-ws2");
    const child1 = makePkg("hist-ws1/sub1", "hist.pkg", "Hist 1");
    makePkg("hist-ws2/sub2", "hist.pkg", "Hist 2");

    // Write handcrafted historical conflict with two workspaces containing same ID
    writeHandcraftedRegistry({ workspaces: [ws1, ws2] });

    // 1. PackageDiscovery discoverSync throws
    const disc = new PackageDiscovery({ customHome: fakeHome });
    assert.throws(() => disc.discoverSync(), (err: any) => err.code === PACKAGE_ID_CONFLICT);

    // 2. Host creation throws
    await assert.rejects(
      async () => {
        await createActionDock({ type: "local", customHome: fakeHome });
      },
      (err: any) => err.code === PACKAGE_ID_CONFLICT
    );

    // 3. PackageGraphBuilder throws
    assert.throws(
      () => new PackageGraphBuilder({ customHome: fakeHome, allowDevLinks: true }).buildSync(),
      (err: any) => err.code === PACKAGE_ID_CONFLICT
    );

    // 4. Unlinking one workspace in conflict state succeeds without error
    const unlinkRes = await unlinkPackage(ws2, fakeHome);
    assert.notStrictEqual(unlinkRes, null);

    // 5. Subsequent listing and discovery succeed
    const linkedAfter = listLinkedPackages(fakeHome);
    assert.strictEqual(linkedAfter.length, 1);
    assert.strictEqual(linkedAfter[0].path, child1);
  });

  it("scenario: registry links installed B, current project is unlinked dev A with same ID", async () => {
    const installedB = makePkg("installed-b", "app.core", "Installed B");
    const devA = makePkg("dev-a", "app.core", "Dev A");

    // Registry only links B (global registry itself has no duplicates!)
    await linkPackage(installedB, fakeHome);
    const globalLinked = listLinkedPackages(fakeHome);
    assert.strictEqual(globalLinked.length, 1);
    assert.strictEqual(globalLinked[0].path, installedB);

    // 1. resolvePackageRoot from devA with target 'app.core' must fail
    assert.throws(
      () => resolvePackageRoot("app.core", devA, fakeHome),
      (err: any) => {
        assert.strictEqual(err.code, PACKAGE_ID_CONFLICT);
        return true;
      }
    );

    // 2. PackageDiscovery from devA must fail
    const disc = new PackageDiscovery({ currentProjectRoot: devA, customHome: fakeHome });
    assert.throws(() => disc.discoverSync(), (err: any) => err.code === PACKAGE_ID_CONFLICT);

    // 3. PackageGraphBuilder in mode B with root devA must fail
    assert.throws(
      () => new PackageGraphBuilder({ root: devA, customHome: fakeHome, allowDevLinks: true }).buildSync(),
      (err: any) => err.code === PACKAGE_ID_CONFLICT
    );

    // 4. Host with devA and scanLinkedPackages:true must fail
    await assert.rejects(
      async () => {
        await createActionDock({
          type: "local",
          projectRoot: devA,
          customHome: fakeHome,
          scanLinkedPackages: true,
        });
      },
      (err: any) => err.code === PACKAGE_ID_CONFLICT
    );

    // 5. Host with devA and scanLinkedPackages:false must NOT fail
    const serviceNoScan = await createActionDock({
      type: "local",
      projectRoot: devA,
      customHome: fakeHome,
      scanLinkedPackages: false,
    });
    try {
      const pkgs = await serviceNoScan.discovery.listPackages();
      assert.strictEqual(pkgs.length, 1);
      assert.strictEqual(pkgs[0].packageRoot, devA);
    } finally {
      await serviceNoScan.close();
    }
  });

  it("doctor: reports registry.duplicates with status error and allows other checks to complete", async () => {
    const dir1 = makePkg("doc-1", "doc.tool", "Doc 1");
    const ws2 = join(testBaseDir, "doc-ws2");
    makePkg("doc-ws2/sub2", "doc.tool", "Doc 2");

    writeHandcraftedRegistry({
      packages: { "doc.tool": { name: "Doc 1", path: dir1 } },
      workspaces: [ws2],
    });

    const report = await runDoctorChecks({ customHome: fakeHome, cwd: fakeHome });
    assert.strictEqual(report.ok, false);

    const dupeCheck = report.checks.find((c) => c.id === "registry.duplicates");
    assert.notStrictEqual(dupeCheck, undefined);
    assert.strictEqual(dupeCheck?.status, "error");
    assert.ok(dupeCheck?.message.includes("PACKAGE_ID_CONFLICT"));
    assert.ok(dupeCheck?.fix?.includes("ad unlink"));

    // Other checks like runtime.node must still run and be ok
    const nodeCheck = report.checks.find((c) => c.id === "runtime.node");
    assert.notStrictEqual(nodeCheck, undefined);
    assert.strictEqual(nodeCheck?.status, "ok");
  });

  it("doctor allowlist: does not leak unallowed package paths into report", async () => {
    const unallowed1 = makePkg("unauth-1", "secret.tool", "Secret 1");
    const unallowedWs = join(testBaseDir, "unauth-ws");
    const unallowed2 = makePkg("unauth-ws/sub", "secret.tool", "Secret 2");
    const allowedDir = makePkg("allowed-pkg", "public.tool", "Public Tool");

    writeHandcraftedRegistry({
      packages: {
        "public.tool": { name: "Public Tool", path: allowedDir },
        "secret.tool": { name: "Secret 1", path: unallowed1 },
      },
      workspaces: [unallowedWs],
    });

    // Run doctor with packageAllowlist restricted to 'public.tool'
    const report = await runDoctorChecks({
      customHome: fakeHome,
      cwd: allowedDir,
      packageAllowlist: ["public.tool"],
    });

    const dupeCheck = report.checks.find((c) => c.id === "registry.duplicates");
    assert.notStrictEqual(dupeCheck, undefined);
    assert.strictEqual(dupeCheck?.status, "ok");

    // Ensure neither unauth-1 nor unauth-2 physical path is leaked in report
    const reportJson = JSON.stringify(report);
    assert.ok(!reportJson.includes(unallowed1), "unauthorized path 1 must not appear in report");
    assert.ok(!reportJson.includes(unallowed2), "unauthorized path 2 must not appear in report");
  });

  it("doctor explicit packageIdOrPath + allowlist does not crash or leak unauthorized paths", async () => {
    const unallowedWs = join(testBaseDir, "secret-ws");
    makePkg("secret-ws/sub", "secret.conflict", "Secret 1");
    const allowedDir = makePkg("explicit-allowed", "public.tool", "Public Tool");

    writeHandcraftedRegistry({
      packages: {
        "public.tool": { name: "Public Tool", path: allowedDir },
        "secret.conflict": { name: "Secret Dup", path: join(testBaseDir, "secret-dup") },
      },
      workspaces: [unallowedWs],
    });

    // Call runDoctorChecks with explicit packageIdOrPath: 'public.tool' and packageAllowlist
    const report = await runDoctorChecks({
      customHome: fakeHome,
      cwd: fakeHome,
      packageIdOrPath: "public.tool",
      packageAllowlist: ["public.tool"],
    });

    assert.strictEqual(report.hasProject, true);
    const dupeCheck = report.checks.find((c) => c.id === "registry.duplicates");
    assert.strictEqual(dupeCheck?.status, "ok");
    const reportJson = JSON.stringify(report);
    assert.ok(!reportJson.includes("secret-ws"));
    assert.ok(!reportJson.includes("secret-dup"));
  });

  it("doctor registry conflict failure does not mark dependencies or uses as ok", async () => {
    const dir1 = makePkg("doc-fail-1", "fail.tool", "Doc 1");
    const ws2 = join(testBaseDir, "doc-fail-ws2");
    makePkg("doc-fail-ws2/sub2", "fail.tool", "Doc 2");

    writeHandcraftedRegistry({
      packages: { "fail.tool": { name: "Doc 1", path: dir1 } },
      workspaces: [ws2],
    });

    const report = await runDoctorChecks({ customHome: fakeHome, cwd: fakeHome });
    assert.strictEqual(report.ok, false);

    const depCheck = report.checks.find((c) => c.id === "registry.dependencies");
    assert.notStrictEqual(depCheck, undefined);
    assert.strictEqual(depCheck?.status, "error");

    const usesCheck = report.checks.find((c) => c.id === "registry.uses_closure");
    assert.notStrictEqual(usesCheck, undefined);
    assert.strictEqual(usesCheck?.status, "error");
  });

  it("host ignores stale/missing linked paths without false package conflict", async () => {
    const activeDir = makePkg("active-host-pkg", "stale.test", "Active");
    const missingDir = join(testBaseDir, "missing-old-pkg");

    writeHandcraftedRegistry({
      packages: { "stale.test": { name: "Old Stale", path: missingDir } },
    });

    // Starting host with activeDir must NOT falsely throw PACKAGE_ID_CONFLICT against missingDir
    const hostService = await createActionDock({
      type: "local",
      projectRoot: activeDir,
      customHome: fakeHome,
      scanLinkedPackages: true,
    });
    try {
      const pkgs = await hostService.discovery.listPackages();
      assert.strictEqual(pkgs.length, 1);
      assert.strictEqual(pkgs[0].packageRoot, activeDir);
    } finally {
      await hostService.close();
    }
  });

  it("workspace child package manifest rename does not trigger false conflict on old cached ID", async () => {
    const wsA = join(testBaseDir, "ws-a");
    const childA = makePkg("ws-a/sub-a", "review.original", "Original A");

    // Link workspace A
    await linkPackage(wsA, fakeHome);

    // Now rename child A manifest ID to 'review.renamed' (simulating git branch switch or rename)
    renamePkg(childA, "review.renamed");

    // Workspace B contains 'review.original'
    const wsB = join(testBaseDir, "ws-b");
    makePkg("ws-b/sub-b", "review.original", "Original B");

    // Linking workspace B must succeed without false conflict!
    const linkBRes = await linkPackage(wsB, fakeHome);
    assert.strictEqual(linkBRes.id, "ws-b");

    // Dynamic list should contain both review.renamed and review.original cleanly
    const linked = listLinkedPackages(fakeHome);
    const ids = linked.map((p) => p.id).sort();
    assert.deepEqual(ids, ["review.original", "review.renamed"]);
  });

  it("quotes POSIX repair paths without expanding shell operators or variables", () => {
    const path = "/tmp/Agent tools/Bob's $cache;`tool";
    assert.strictEqual(quotePathForCli(path, "linux"), "'/tmp/Agent tools/Bob'\\''s $cache;`tool'");
    assert.strictEqual(quotePathForCli("/tmp/a;b", "linux"), "'/tmp/a;b'");
  });

  it("quotes PowerShell repair paths while preserving backslashes and literal special characters", () => {
    const path = "D:\\Agent tools\\Bob's $cache\\`tool";
    assert.strictEqual(quotePathForCli(path, "win32"), "'D:\\Agent tools\\Bob''s $cache\\`tool'");
  });

  it("discovery and graph retain workspaceRoot and format quoted path for spaces in conflict hint", async () => {
    const wsWithSpace = join(testBaseDir, "workspace with space");
    const child = makePkg("workspace with space/child pkg", "space.tool", "Child Tool");
    const devDir = makePkg("dev local", "space.tool", "Dev Tool");

    await linkPackage(wsWithSpace, fakeHome);

    // 1. PackageDiscovery from devDir
    const disc = new PackageDiscovery({ currentProjectRoot: devDir, customHome: fakeHome });
    try {
      disc.discoverSync();
      assert.fail("should have thrown PACKAGE_ID_CONFLICT");
    } catch (err: any) {
      assert.strictEqual(err.code, PACKAGE_ID_CONFLICT);
      assert.strictEqual(err.details.incomingWorkspaceRoot, wsWithSpace);
      // Hint must have quoted path
      assert.ok(err.hint.includes(`ad unlink '${wsWithSpace}'`));
      assert.ok(err.message.includes(wsWithSpace));
      assert.ok(err.message.includes(child));
    }

    // 2. PackageGraphBuilder from devDir
    try {
      new PackageGraphBuilder({ root: devDir, customHome: fakeHome, allowDevLinks: true }).buildSync();
      assert.fail("should have thrown PACKAGE_ID_CONFLICT");
    } catch (err: any) {
      assert.strictEqual(err.code, PACKAGE_ID_CONFLICT);
      assert.strictEqual(err.details.incomingWorkspaceRoot, wsWithSpace);
      assert.ok(err.hint.includes(`ad unlink '${wsWithSpace}'`));
      assert.ok(err.message.includes(wsWithSpace));
    }
  });

  it("regression 1: stale entry does not block live candidate; conflicting link fails atomically and leaves registry file intact", async () => {
    const dirA = makePkg("stale-live-a", "app.x", "App X");
    const dirB = makePkg("stale-live-b", "app.y", "App Y");
    const dirC = makePkg("stale-live-c", "app.x", "App X Candidate");

    await linkPackage(dirA, fakeHome);
    await linkPackage(dirB, fakeHome);

    // 删除 dirA，将 dirB 的清单 ID 改为 app.x
    removeDir(dirA);
    renamePkg(dirB, "app.x");

    // listLinkedPackages 必须返回存活的 dirB，陈旧的 dirA 不得占住有效身份
    const effectiveList = listLinkedPackages(fakeHome);
    const matchedLive = effectiveList.find((p) => p.id === "app.x");
    assert.strictEqual(matchedLive?.path, dirB);

    // 尝试 link 冲突的 dirC 必须被拒绝且注册表文件完全保持原样不变（失败 link 文件不变）
    const regFilePath = getRegistryFilePath(fakeHome);
    const beforeContent = readFileSync(regFilePath, "utf-8");

    await assert.rejects(
      async () => {
        await linkPackage(dirC, fakeHome);
      },
      (err: any) => {
        assert.strictEqual(err.code, PACKAGE_ID_CONFLICT);
        return true;
      }
    );

    const afterContent = readFileSync(regFilePath, "utf-8");
    assert.strictEqual(afterContent, beforeContent);
  });

  it("regression 2: rename-preserves-source, unlink without revival, and unlink by path survives conflict", async () => {
    const dirA = makePkg("rename-pkg-a", "old.id", "Package A");
    await linkPackage(dirA, fakeHome);

    // 改名 A 为 new.id，并链接具有 old.id 的 B
    renamePkg(dirA, "new.id");
    const dirB = makePkg("rename-pkg-b", "old.id", "Package B");
    await linkPackage(dirB, fakeHome);

    // 两个来源均必须保留，不能相互覆盖丢包
    const entries = listLinkedPackages(fakeHome);
    assert.strictEqual(entries.find((p) => p.id === "new.id")?.path, dirA);
    assert.strictEqual(entries.find((p) => p.id === "old.id")?.path, dirB);

    // unlink new.id 成功解除且彻底移除物理来源别名，删除后旧记录不复活
    const unlinkRes = await unlinkPackage("new.id", fakeHome);
    assert.ok(unlinkRes);
    const afterUnlink = listLinkedPackages(fakeHome);
    assert.ok(!afterUnlink.some((p) => p.path === dirA));
    assert.strictEqual(afterUnlink.length, 1);
    assert.strictEqual(afterUnlink[0].id, "old.id");

    // 冲突场景下仍可通过工作区路径强制解除链接
    const wsDir = join(testBaseDir, "conflict-ws");
    makePkg("conflict-ws/conflict-child", "old.id", "Conflict Child");
    const regFilePath = getRegistryFilePath(fakeHome);
    const regData = JSON.parse(readFileSync(regFilePath, "utf-8"));
    regData.workspaces = regData.workspaces || {};
    regData.workspaces[wsDir] = { path: wsDir, linkedAt: new Date().toISOString() };
    writeFileSync(regFilePath, JSON.stringify(regData, null, 2));

    // 此时 listLinkedPackages 会因重复 old.id 冲突抛出 PACKAGE_ID_CONFLICT
    assert.throws(() => listLinkedPackages(fakeHome), (err: any) => err.code === PACKAGE_ID_CONFLICT);

    // 但 unlinkPackage(wsDir) 仍可按工作区根绝对路径成功解除
    const unlinkWsRes = await unlinkPackage(wsDir, fakeHome);
    assert.ok(unlinkWsRes);
    assert.strictEqual(listLinkedPackages(fakeHome).length, 1);
  });

  it("regression 3: exact ID match takes priority over slug match without false conflict", async () => {
    const dirCurrent = makePkg("exact-slug-current", "tools", "Current Tools");
    const dirLinked = makePkg("exact-slug-linked", "team.tools", "Team Tools");
    await linkPackage(dirLinked, fakeHome);

    // 当前工程完整 ID 为 tools，外部链接包短名亦为 tools；必须准确解析为当前工程，绝不能抛 PACKAGE_ID_CONFLICT
    const resolved = resolvePackageRoot("tools", dirCurrent, fakeHome);
    assert.strictEqual(resolved, dirCurrent);

    // 当两工程均仅命中短名时，当前所在工程优先
    const dirA = makePkg("short-name-a", "team.a.tools", "Tools A");
    const dirB = makePkg("short-name-b", "team.b.tools", "Tools B");
    await linkPackage(dirB, fakeHome);

    const resolvedShort = resolvePackageRoot("tools", dirA, fakeHome);
    assert.strictEqual(resolvedShort, dirA);
  });

  it("regression 4: deleted / missing linked directory does not trigger false conflict with live project", async () => {
    const dirLive = makePkg("missing-live", "same.id", "Live Pkg");
    const dirStale = makePkg("missing-stale", "same.id", "Stale Pkg");

    await linkPackage(dirStale, fakeHome);
    removeDir(dirStale);

    // 外部已链接包已从磁盘删除，当前工程依然可按 ID 正常解析，陈旧来源不抛身份冲突
    const resolved = resolvePackageRoot("same.id", dirLive, fakeHome);
    assert.strictEqual(resolved, dirLive);
  });

  it("regression 5: corrupted workspace and standalone sources keep diagnostics, without faking valid identity or leaking unauthorized paths", async () => {
    const wsDir = join(testBaseDir, "corrupt-ws");
    makePkg("corrupt-ws/valid-child", "valid.pkg", "Valid");
    const brokenChild = makePkg("corrupt-ws/broken-child", "broken.pkg", "Broken");
    await linkPackage(wsDir, fakeHome);

    // 将 brokenChild 写为损坏的 JSON
    writeFileSync(join(brokenChild, "actiondock.json"), "{ invalid manifest json");

    // 1. Host 启动时输出告警并保留失败记录
    const hostWarnings: string[] = [];
    const host = await createActionDock({
      type: "local",
      customHome: fakeHome,
      hostOptions: {
        autoLoadCurrentProject: false,
        scanLinkedPackages: true,
        logger: {
          debug() {},
          info() {},
          error() {},
          warn(msg: string) { hostWarnings.push(String(msg)); },
        },
      },
    });
    try {
      assert.ok(hostWarnings.some((w) => w.includes(brokenChild)));
    } finally {
      await host.close();
    }

    // 2. Doctor 报告实际扫描/清单错误，不能为 ok: true
    const reportFull = await runDoctorChecks({ cwd: fakeHome, customHome: fakeHome });
    assert.strictEqual(reportFull.ok, false);
    const regCheck = reportFull.checks.find((c) => c.category === "registry" && c.status === "error");
    assert.ok(regCheck);

    // 3. 受限白名单不泄露未授权路径（白名单仅含 valid.pkg 时，报告绝不包含 brokenChild 路径）
    const reportLimited = await runDoctorChecks({
      cwd: fakeHome,
      customHome: fakeHome,
      packageAllowlist: ["valid.pkg"],
    });
    assert.ok(!reportMentionsPath(reportLimited, brokenChild));

    // 4. 损坏的独立包不冒充有效身份触发与存活工程的 PACKAGE_ID_CONFLICT
    const standaloneBroken = makePkg("standalone-broken", "shared.identity", "Broken Standalone");
    const currentLive = makePkg("current-live", "shared.identity", "Current Live");

    await linkPackage(standaloneBroken, fakeHome);
    writeFileSync(join(standaloneBroken, "actiondock.json"), "{ corrupt json");

    const resolved = resolvePackageRoot("shared.identity", currentLive, fakeHome);
    assert.strictEqual(resolved, currentLive);
  });

  it("regression 6: doctor locateProject considers cwd under allowlist and detects conflict with registered package", async () => {
    const dirA = makePkg("doctor-cwd-a", "app.a", "App A");
    const dirB = makePkg("doctor-cwd-b", "app.a", "App B");

    // 只有 A，无链接 B：指定 packageIdOrPath='app.a' 且白名单限制为 ['app.a'] 时必须定位到 A
    const reportOwn = await runDoctorChecks({
      cwd: dirA,
      packageIdOrPath: "app.a",
      customHome: fakeHome,
      packageAllowlist: ["app.a"],
    });
    assert.strictEqual(reportOwn.projectRoot, dirA);
    assert.strictEqual(reportOwn.hasProject, true);

    // 链接 B 后，再次体检必须检测出当前工程 A 与已链接 B 的包冲突，且状态为 error
    await linkPackage(dirB, fakeHome);
    const reportConflict = await runDoctorChecks({
      cwd: dirA,
      packageIdOrPath: "app.a",
      customHome: fakeHome,
      packageAllowlist: ["app.a"],
    });
    assert.strictEqual(reportConflict.ok, false);
    const dupCheck = reportConflict.checks.find((c) => c.id === "registry.duplicates");
    assert.strictEqual(dupCheck?.status, "error");
  });

  it("regression 7: doctor uses closure verifies live cross-package dependency under allowlist without false missing warning or path leakage", async () => {
    // 在 app.main 中声明 uses: ['dep.lib/ping']
    const dirApp = makePkg("closure-app", "app.main", "App Main", {
      actions: {
        ping: { entry: "actions/call.ts", source: "export default { run: () => ({}) };\n", uses: ["dep.lib/ping"] },
      },
    });
    const dirDep = makePkg("closure-dep", "dep.lib", "Dep Lib");

    await linkPackage(dirDep, fakeHome);

    // 受限仅体检 app.main 时，已链接的 dep.lib 必须被正确判定为可用，不得误报缺失
    const report = await runDoctorChecks({
      cwd: dirApp,
      customHome: fakeHome,
      packageAllowlist: ["app.main"],
    });
    const usesCheck = report.checks.find((c) => c.id === "registry.uses_closure");
    assert.strictEqual(usesCheck?.status, "ok");
    assert.ok(!reportMentionsPath(report, dirDep));
  });

  it("sequential renaming preserves all sources across multiple packages without dropping records", async () => {
    const dirA = makePkg("rename-a", "old.id", "Pkg A");
    const dirB = makePkg("rename-b", "new.id", "Pkg B");
    const dirC = makePkg("rename-c", "extra.id", "Pkg C");

    await linkPackage(dirA, fakeHome);
    await linkPackage(dirB, fakeHome);

    // 修改 A -> new.id, B -> other.id
    renamePkg(dirA, "new.id");
    renamePkg(dirB, "other.id");

    // 链接无关 C
    await linkPackage(dirC, fakeHome);

    const list = listLinkedPackages(fakeHome);
    assert.strictEqual(list.length, 3);
    const itemNew = list.find((p) => p.id === "new.id");
    const itemOther = list.find((p) => p.id === "other.id");
    const itemExtra = list.find((p) => p.id === "extra.id");

    assert.ok(itemNew);
    assert.strictEqual(itemNew.path, dirA);
    assert.ok(itemOther);
    assert.strictEqual(itemOther.path, dirB);
    assert.ok(itemExtra);
    assert.strictEqual(itemExtra.path, dirC);
  });

  it("swapping package IDs preserves all sources without dropping entries", async () => {
    const dirA = makePkg("swap-a", "one.id", "Pkg A");
    const dirB = makePkg("swap-b", "two.id", "Pkg B");
    const dirC = makePkg("swap-c", "c.id", "Pkg C");

    await linkPackage(dirA, fakeHome);
    await linkPackage(dirB, fakeHome);

    // 交换清单 ID: A -> two.id, B -> one.id
    renamePkg(dirA, "two.id");
    renamePkg(dirB, "one.id");

    // 链接无关 C 触发锁内索引同步
    await linkPackage(dirC, fakeHome);

    const list = listLinkedPackages(fakeHome);
    assert.strictEqual(list.length, 3);
    const itemTwo = list.find((p) => p.id === "two.id");
    const itemOne = list.find((p) => p.id === "one.id");
    const itemC = list.find((p) => p.id === "c.id");

    assert.ok(itemTwo);
    assert.strictEqual(itemTwo.path, dirA);
    assert.ok(itemOne);
    assert.strictEqual(itemOne.path, dirB);
    assert.ok(itemC);
    assert.strictEqual(itemC.path, dirC);
  });

  it("unlink by live renamed ID targets valid source rather than stale raw key", async () => {
    const dirA = makePkg("unlink-a", "old.id", "Pkg A");
    const dirB = makePkg("unlink-b", "new.id", "Pkg B");

    await linkPackage(dirA, fakeHome);
    await linkPackage(dirB, fakeHome);

    // 修改 A -> new.id, B -> other.id（不重新 link）
    renamePkg(dirA, "new.id");
    renamePkg(dirB, "other.id");

    // 不做 relink，按 new.id 执行 unlink
    const removed = await unlinkPackage("new.id", fakeHome);
    assert.ok(removed);
    assert.strictEqual(removed.path, dirA);

    // B (other.id) 依然完好保留
    const list = listLinkedPackages(fakeHome);
    assert.ok(list.some((p) => p.path === dirB && p.id === "other.id"));
    assert.ok(!list.some((p) => p.path === dirA));
  });

  it("reverse insertion order of stale record and valid renamed source resolves correctly", async () => {
    const dirLive = makePkg("rev-live", "y.id", "Live Pkg");
    const dirStale = makePkg("rev-stale", "x.id", "Stale Pkg");

    // 先 link Live(y)，后 link Stale(x)
    await linkPackage(dirLive, fakeHome);
    await linkPackage(dirStale, fakeHome);

    // 删除 Stale 目录
    removeDir(dirStale);

    // Live 改名为 x.id
    renamePkg(dirLive, "x.id");

    const list = listLinkedPackages(fakeHome);
    const item = list.find((p) => p.id === "x.id");
    assert.ok(item);
    assert.strictEqual(item.path, dirLive);
  });

  it("resolving by slug throws PACKAGE_ID_CONFLICT when current project and linked package share identical full ID", async () => {
    const dirCurrent = makePkg("slug-curr", "team.tools", "Current Tools");
    const dirLinked = makePkg("slug-link", "team.tools", "Linked Tools");

    await linkPackage(dirLinked, fakeHome);

    assert.throws(
      () => {
        resolvePackageRoot("tools", dirCurrent, fakeHome);
      },
      (err: any) => {
        assert.strictEqual(err.code, PACKAGE_ID_CONFLICT);
        return true;
      }
    );
  });

  it("unrelated global conflicts do not break direct parameterless resolve or explicit path lookup", async () => {
    const wsDir = join(testBaseDir, "unrelated-ws");
    makePkg("unrelated-ws/child1", "unrelated.id", "Child 1");

    await linkPackage(wsDir, fakeHome);

    // 在工作区内新增同 ID 子包引入动态扫描冲突
    makePkg("unrelated-ws/child2", "unrelated.id", "Child 2");

    // 独立当前包
    const currentDir = makePkg("independent-curr", "local.id", "Local Current");

    // 1. 无参数 resolvePackageRoot(undefined, currentDir, fakeHome) 返回 currentDir
    const resolvedSelf = resolvePackageRoot(undefined, currentDir, fakeHome);
    assert.strictEqual(resolvedSelf, currentDir);

    // 2. 显式物理路径 resolvePackageRoot(currentDir, testBaseDir, fakeHome) 返回 currentDir
    const resolvedPath = resolvePackageRoot(currentDir, testBaseDir, fakeHome);
    assert.strictEqual(resolvedPath, currentDir);

    // 3. 全局扫描 listLinkedPackages 仍因全局冲突抛错
    assert.throws(
      () => {
        listLinkedPackages(fakeHome);
      },
      (err: any) => {
        assert.strictEqual(err.code, PACKAGE_ID_CONFLICT);
        return true;
      }
    );
  });

  it("restricted doctor confirms live dependency after rename without false missing alarm or physical path leakage", async () => {
    // app.main 使用 dep.after/ping
    const dirApp = makePkg("dep-rename-app", "app.main", "App Main", {
      actions: {
        ping: { entry: "actions/call.ts", source: "export default { run: () => ({}) };\n", uses: ["dep.after/ping"] },
      },
    });
    const dirDep = makePkg("dep-rename-dep", "dep.before", "Dep Lib");

    await linkPackage(dirDep, fakeHome);

    // 将 dep 清单 ID 改为 dep.after（不重新 link）
    renamePkg(dirDep, "dep.after");

    // 受限体检 app.main，白名单限制为 ['app.main']
    const report = await runDoctorChecks({
      cwd: dirApp,
      customHome: fakeHome,
      packageAllowlist: ["app.main"],
    });

    const usesCheck = report.checks.find((c) => c.id === "registry.uses_closure");
    assert.strictEqual(usesCheck?.status, "ok");
    assert.ok(!reportMentionsPath(report, dirDep));
  });

  it("new corrupted workspace child without cache triggers global doctor error while allowlist prevents path leakage", async () => {
    const wsDir = join(testBaseDir, "uncached-broken-ws");
    makePkg("uncached-broken-ws/child-known", "known.id", "Known Child");

    // 先 link 只有 known.id 的 workspace
    await linkPackage(wsDir, fakeHome);

    // 随后在工作区新建损坏子包（无缓存记录）
    const childBroken = join(wsDir, "child-broken");
    mkdirSync(childBroken, { recursive: true });
    writeFileSync(join(childBroken, "actiondock.json"), "{ invalid manifest json");

    // 全局 doctor 必须 ok: false，且包含 registry 类别错误
    const reportGlobal = await runDoctorChecks({ cwd: fakeHome, customHome: fakeHome });
    assert.strictEqual(reportGlobal.ok, false);
    const errCheck = reportGlobal.checks.find((c) => c.category === "registry" && c.status === "error");
    assert.ok(errCheck);

    // 白名单仅含 known.id 时，诊断报告严禁泄露损坏子包路径
    const reportLimited = await runDoctorChecks({
      cwd: fakeHome,
      customHome: fakeHome,
      packageAllowlist: ["known.id"],
    });
    assert.ok(!reportMentionsPath(reportLimited, childBroken));
  });

  it("HTTP doctor route confirms live dependency without false missing warning or path leakage under restricted allowlist", async () => {
    const { handleDoctorRoute } = await import("../src/server/routes/doctor");

    // app.a 动作 ping 声明 uses: ['dep.b/ping']
    const dirApp = makePkg("http-app", "app.a", "App A", {
      actions: {
        ping: { entry: "actions/ping.ts", source: "export default { run: () => ({}) };\n", uses: ["dep.b/ping"] },
      },
    });
    const dirDep = makePkg("http-dep", "dep.b", "Dep B");

    // 挂载已链接依赖 dep.b
    await linkPackage(dirDep, fakeHome);

    const url = new URL("http://localhost/api/v2/doctor?package=app.a");
    const response = await handleDoctorRoute({
      req: new Request(url),
      url,
      pathname: url.pathname,
      corsHeaders: {},
      projectRoot: dirApp,
      customHome: fakeHome,
      service: {
        discovery: {
          listPackages: async () => [
            { id: "app.a", packageRoot: dirApp },
            { id: "dep.b", packageRoot: dirDep },
          ],
        },
      },
      options: {},
      activePolicy: { packageAllowlist: ["app.a"] },
    } as any);

    assert.ok(response);
    assert.strictEqual(response.status, 200);
    const body = (await response.json()) as any;
    assert.ok(body.report);
    const usesCheck = body.report.checks.find((c: any) => c.id === "registry.uses_closure");
    assert.strictEqual(usesCheck?.status, "ok");
    assert.ok(!JSON.stringify(body.report).includes(dirDep));
  });

  it("workspace link relative '.' does not prune unrelated standalone packages with undefined workspaceRoot", async () => {
    const outsideDir = makePkg("outside-pkg", "unique.id", "Unique Outside Package");
    await linkPackage(outsideDir, fakeHome);

    const wsDir = join(testBaseDir, "rel-ws");
    const childDir = makePkg("rel-ws/child-pkg", "child.id", "Child Package");

    const savedCwd = process.cwd();
    process.chdir(wsDir);
    try {
      await linkPackage(".", fakeHome);
    } finally {
      process.chdir(savedCwd);
    }

    const linked = listLinkedPackages(fakeHome);
    const outsideEntry = linked.find((p) => p.id === "unique.id");
    const childEntry = linked.find((p) => p.id === "child.id");
    assert.ok(outsideEntry, "outside package must not be pruned");
    assert.strictEqual(outsideEntry.path, outsideDir);
    assert.ok(childEntry, "child package must be linked");
    assert.strictEqual(childEntry.path, childDir);
  });

  it("corrupted workspace child remains in restricted allowlist doctor checks after unrelated standalone link", async () => {
    const wsDir = join(testBaseDir, "ws-with-broken");
    const childDir = makePkg("ws-with-broken/child-broken", "broken.id", "Broken Child");

    // 先正常 link 该工作区
    await linkPackage(wsDir, fakeHome);

    // 破坏子包 actiondock.json
    writeFileSync(join(childDir, "actiondock.json"), "{ invalid json");

    // 白名单 broken.id 诊断必须为 ok: false，且包含损坏子包路径
    const report1 = await runDoctorChecks({
      cwd: fakeHome,
      customHome: fakeHome,
      packageAllowlist: ["broken.id"],
    });
    assert.strictEqual(report1.ok, false);
    assert.ok(reportMentionsPath(report1, childDir));

    // link 无关 standalone 包
    const unrelatedDir = makePkg("standalone-unrelated", "unrelated.id", "Unrelated Standalone");
    await linkPackage(unrelatedDir, fakeHome);

    // 再次以同白名单执行 doctor，仍应为 ok: false 且包含损坏子包路径
    const report2 = await runDoctorChecks({
      cwd: fakeHome,
      customHome: fakeHome,
      packageAllowlist: ["broken.id"],
    });
    assert.strictEqual(report2.ok, false);
    assert.ok(reportMentionsPath(report2, childDir));
  });
});
