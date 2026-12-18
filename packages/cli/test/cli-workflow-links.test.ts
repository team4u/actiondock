import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";

import { existsSync, mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createCliWorkspace,
  flushDeferredCleanup,
  linkRootNodeModules,
  safeCleanDir,
  type CliWorkspace,
} from "./helpers/temp-workspace";

describe("CLI Workflow - Package Links & Outside Discovery", () => {
  let suiteBaseDir: string;
  let ws: CliWorkspace;

  before(() => {
    suiteBaseDir = mkdtempSync(join(tmpdir(), "actiondock-cli-links-suite-"));
  });

  after(() => {
    safeCleanDir(suiteBaseDir);
    flushDeferredCleanup();
  });

  beforeEach(() => {
    ws = createCliWorkspace({
      prefix: "case-",
      parentDir: suiteBaseDir,
      withHome: true,
      linkNodeModules: true,
      init: { id: "team.github-ops", name: "GitHub Ops" },
      cleanupMode: "deferred",
    });
  });

  afterEach(async () => {
    await ws.cleanup();
  });

  it("supports common CLI options before and after subcommands", async () => {
    // Before subcommand: ad --json list
    const preJson = await ws.runInproc(["--json", "list"]);
    assert.strictEqual(preJson.exitCode, 0);
    const preJsonList = JSON.parse(preJson.stdout.toString());
    assert.strictEqual(Array.isArray(preJsonList.items), true);

    // After subcommand: ad list --json
    const postJson = await ws.runInproc(["list", "--json"]);
    assert.strictEqual(postJson.exitCode, 0);
    const postJsonList = JSON.parse(postJson.stdout.toString());
    assert.strictEqual(Array.isArray(postJsonList.items), true);
  });

  it("links package and discovers/executes actions and playbooks from outside directory", async () => {
    const runOutside = (args: string[]) => ws.runInproc(args, { cwd: tmpdir() });
    await ws.runInproc(["config", "set", "SAMPLE_GREETING", "Howdy"]);

    // 11. link package and execute from outside directory
    const linkProc = ws.runSubprocess(["link"]);
    assert.strictEqual(linkProc.exitCode, 0);
    assert.ok((linkProc.stdout.toString()).includes("[OK] Linked package"));

    // Info from outside directory (summary list)
    const outsideInfoList = await runOutside(["info", "--json"]);
    assert.strictEqual(outsideInfoList.exitCode, 0);
    const outsideInfoListData = JSON.parse(outsideInfoList.stdout.toString());
    assert.notStrictEqual(outsideInfoListData.linkedPackages, undefined);
    const pkgInInfo = outsideInfoListData.linkedPackages.find((p: any) => p.id === "team.github-ops");
    assert.notStrictEqual(pkgInInfo, undefined);
    assert.ok((pkgInInfo.actionsCount) > 0);

    // Info for specific package from outside directory (exact match)
    const outsideInfoPkg = await runOutside(["info", "team.github-ops", "--json"]);
    assert.strictEqual(outsideInfoPkg.exitCode, 0);
    const outsideInfoPkgData = JSON.parse(outsideInfoPkg.stdout.toString());
    assert.strictEqual(outsideInfoPkgData.id, "team.github-ops");

    // Info with fuzzy matching (multi-match pattern returns filtered list)
    const outsideInfoFuzzy = await runOutside(["info", "github", "--json"]);
    assert.strictEqual(outsideInfoFuzzy.exitCode, 0);
    const outsideInfoFuzzyData = JSON.parse(outsideInfoFuzzy.stdout.toString());
    if (outsideInfoFuzzyData.linkedPackages) {
      assert.strictEqual(outsideInfoFuzzyData.linkedPackages.some((p: any) => p.id === "team.github-ops"), true);
    } else {
      assert.strictEqual(outsideInfoFuzzyData.id, "team.github-ops");
    }

    // Info with unique fuzzy matching pattern (returns single package detail)
    const outsideInfoUnique = await runOutside(["info", "github-ops", "--json"]);
    assert.strictEqual(outsideInfoUnique.exitCode, 0);
    const outsideInfoUniqueData = JSON.parse(outsideInfoUnique.stdout.toString());
    assert.strictEqual(outsideInfoUniqueData.id, "team.github-ops");

    // Info with explicit intent flag (--intent)
    const outsideInfoIntent = await runOutside(["info", "-i", "github-ops", "--json"]);
    assert.strictEqual(outsideInfoIntent.exitCode, 0);
    const outsideInfoIntentData = JSON.parse(outsideInfoIntent.stdout.toString());
    assert.notStrictEqual(outsideInfoIntentData.linkedPackages, undefined);
    assert.strictEqual(outsideInfoIntentData.linkedPackages.some((p: any) => p.id === "team.github-ops"), true);
    assert.strictEqual(outsideInfoIntentData.matchedCount, 1);

    // Info with unmatched intent + fallback (returns linked packages with isFallback)
    const outsideInfoFallback = await runOutside(["info", "nonexistent-keyword-xyz", "--fallback", "--json"]);
    assert.strictEqual(outsideInfoFallback.exitCode, 0);
    const outsideInfoFallbackData = JSON.parse(outsideInfoFallback.stdout.toString());
    assert.notStrictEqual(outsideInfoFallbackData.linkedPackages, undefined);
    assert.strictEqual(outsideInfoFallbackData.isFallback, true);

    // Info with unmatched intent + --no-fallback (returns empty list with exit code 0)
    const outsideInfoNoFallback = await runOutside(["info", "nonexistent-keyword-xyz", "--no-fallback", "--json"]);
    assert.strictEqual(outsideInfoNoFallback.exitCode, 0);
    const outsideInfoNoFallbackData = JSON.parse(outsideInfoNoFallback.stdout.toString());
    assert.notStrictEqual(outsideInfoNoFallbackData.linkedPackages, undefined);
    assert.strictEqual(outsideInfoNoFallbackData.linkedPackages.length, 0);

    // List actions and playbooks from outside directory
    const outsidePbList = await runOutside(["playbook", "list", "--json"]);
    assert.strictEqual(outsidePbList.exitCode, 0);
    const outsidePbListData = JSON.parse(outsidePbList.stdout.toString());
    const pkgInList = outsidePbListData.packages.find((p: any) => p.packageId === "team.github-ops");
    assert.notStrictEqual(pkgInList, undefined);
    assert.strictEqual(pkgInList.playbooks.length, 1);
    assert.strictEqual(pkgInList.playbooks[0].id, "greet-user");

    // Show playbook from outside directory
    const outsidePbShow = await runOutside(["playbook", "show", "greet-user", "--json"]);
    assert.strictEqual(outsidePbShow.exitCode, 0);
    const outsidePbShowData = JSON.parse(outsidePbShow.stdout.toString());
    assert.strictEqual(outsidePbShowData.id, "greet-user");
    assert.strictEqual(outsidePbShowData.packageId, "team.github-ops");

    // Validate playbooks from outside directory
    const outsidePbVal = await runOutside(["playbook", "validate", "--json"]);
    assert.strictEqual(outsidePbVal.exitCode, 0);

    // Runs list from outside directory
    const outsideRunsList = await runOutside(["runs", "list", "--json"]);
    assert.strictEqual(outsideRunsList.exitCode, 0);

    // State list from outside directory
    const outsideStateList = await runOutside(["state", "list", "--json"]);
    assert.strictEqual(outsideStateList.exitCode, 0);

    // State get with package prefix from outside directory
    await ws.runInproc(["state", "set", "user:session", "active"]);
    const outsideStateGet = await runOutside(["state", "get", "user:session", "-P", "team.github-ops", "--json"]);
    assert.strictEqual(outsideStateGet.exitCode, 0);

    // Build with -P from outside directory
    const outsideBuildOut = mkdtempSync(join(tmpdir(), "actiondock-dist-outside-bin-"));
    try {
      const outsideBuild = await runOutside(["build", "-P", "team.github-ops", "-o", outsideBuildOut]);
      assert.strictEqual(outsideBuild.exitCode, 0);
      assert.strictEqual(existsSync(join(outsideBuildOut, "entry.mjs")), true);
    } finally {
      safeCleanDir(outsideBuildOut);
    }

    // Export with -P from outside directory
    const outsideExportDir = mkdtempSync(join(tmpdir(), "actiondock-dist-outside-skill-"));
    try {
      const outsideExport = await runOutside(["export", "skill", "-P", "team.github-ops", "-o", outsideExportDir]);
      assert.strictEqual(outsideExport.exitCode, 0);
      assert.strictEqual(existsSync(join(outsideExportDir, "SKILL.md")), true);
    } finally {
      safeCleanDir(outsideExportDir);
    }

    // Execute from root (outside workspace dir)
    const outsideRun = ws.runSubprocess(["run", "sample.greet", "--input", '{"name": "Globetrotter"}', "--json"], { cwd: tmpdir() });
    assert.strictEqual(outsideRun.exitCode, 0);
    const outsideRes = JSON.parse(outsideRun.stdout.toString());
    assert.strictEqual(outsideRes.ok, true);
    assert.strictEqual(outsideRes.data.message, "Howdy, Globetrotter!");

    // 12. Validate cross-package action in playbook
    const pkgBDir = mkdtempSync(join(tmpdir(), "actiondock-test-pkgb-"));
    try {
      linkRootNodeModules(pkgBDir);
      await ws.runInproc(["init", "--id", "team.consumer-pkg", "."], { cwd: pkgBDir });
      await ws.runInproc(
        ["playbook", "create", "cross-playbook", "-d", "Cross package SOP", "-a", "team.github-ops/sample.greet"],
        { cwd: pkgBDir }
      );
      const crossVal = await ws.runInproc(["playbook", "validate", "cross-playbook", "--json"], { cwd: pkgBDir });
      assert.strictEqual(crossVal.exitCode, 0);
      const crossValData = JSON.parse(crossVal.stdout.toString());
      assert.strictEqual(crossValData.valid, true);
      assert.strictEqual(crossValData.results[0].warnings.length, 0);
    } finally {
      safeCleanDir(pkgBDir);
    }

    // 13. unlink
    const unlinkProc = await runOutside(["unlink", "team.github-ops"]);
    assert.strictEqual(unlinkProc.exitCode, 0);
    assert.ok((unlinkProc.stdout.toString()).includes("[OK] Unlinked package"));
  });

  it("supports linked package discovery when ~/.actiondock is a symlink", async () => {
    // 1. Initialize a package in workspace dir
    await ws.runInproc(["init", "--id", "symlink-pkg.demo", "."]);

    // 2. Setup fake home where ~/.actiondock is a symlink to an external directory
    const realActionDockDir = join(ws.dir, "real-symlink-actiondock");
    mkdirSync(realActionDockDir, { recursive: true });

    const fakeUserHome = join(ws.dir, "fake-user-home");
    mkdirSync(fakeUserHome, { recursive: true });
    symlinkSync(realActionDockDir, join(fakeUserHome, ".actiondock"), "junction");

    const customEnv = { ACTIONDOCK_HOME: fakeUserHome };

    // 3. Link the package under this symlink home
    const linkProc = ws.runSubprocess(["link"], { env: customEnv });
    assert.strictEqual(linkProc.exitCode, 0);

    // 4. Test ad info from an outside directory
    const infoProc = await ws.runInproc(["info", "symlink-pkg.demo", "--json"], { cwd: tmpdir(), env: customEnv });
    assert.strictEqual(infoProc.exitCode, 0);
    const infoData = JSON.parse(infoProc.stdout.toString());
    assert.strictEqual(infoData.id, "symlink-pkg.demo");

    // 5. Test ad list from outside directory
    const listProc = await ws.runInproc(["list", "-P", "symlink-pkg.demo", "--json"], { cwd: tmpdir(), env: customEnv });
    assert.strictEqual(listProc.exitCode, 0);
    const listData = JSON.parse(listProc.stdout.toString());
    assert.strictEqual(Array.isArray(listData.items), true);
    assert.ok((listData.items.length) > 0);
  });
});
