import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ACTION_ID_REGEX, loadActions } from "@actiondock/core/project";
import { addPackageActions, createCliWorkspace, type CliWorkspace } from "./helpers/temp-workspace";

describe("CLI Workflow - Build, Export & Distribution", () => {
  let ws: CliWorkspace;

  beforeEach(() => {
    ws = createCliWorkspace({
      prefix: "actiondock-cli-build-",
      withHome: true,
      linkNodeModules: true,
      init: { id: "team.github-ops", name: "GitHub Ops" },
    });
  });

  afterEach(async () => {
    await ws.cleanup();
  });

  it("scaffolds new actions and playbooks via action create and playbook create", async () => {
    const createAct = await ws.runInproc([
      "action", "create", "calc", "--desc", "Calculator action", "--file", "calc.ts",
    ]);
    assert.strictEqual(createAct.exitCode, 0);
    assert.strictEqual(existsSync(join(ws.dir, "actions", "calc.ts")), true);

    const manifestAfterAct = JSON.parse(readFileSync(join(ws.dir, "actiondock.json"), "utf-8"));
    assert.notStrictEqual(manifestAfterAct.actions.calc, undefined);
    assert.strictEqual(manifestAfterAct.actions.calc.entry, "actions/calc.ts");

    const createPb = await ws.runInproc([
      "playbook", "create", "calc-flow", "--desc", "Calculation SOP", "--actions", "calc",
    ]);
    assert.strictEqual(createPb.exitCode, 0);
    assert.strictEqual(existsSync(join(ws.dir, "playbooks", "calc-flow.md")), true);

    const manifestAfterPb = JSON.parse(readFileSync(join(ws.dir, "actiondock.json"), "utf-8"));
    assert.notStrictEqual(manifestAfterPb.playbooks["calc-flow"], undefined);
    assert.deepStrictEqual(manifestAfterPb.playbooks["calc-flow"].actions, ["calc"]);

    const valPb = await ws.runInproc(["playbook", "validate", "calc-flow", "--json"]);
    assert.strictEqual(valPb.exitCode, 0);
  });

  it("builds delivery bundle and packages distribution tarball", () => {
    // 9. build
    const buildProc = ws.runSubprocess(["build"]);
    assert.strictEqual(buildProc.exitCode, 0);
    assert.strictEqual(existsSync(join(ws.dir, "dist", "github-ops-build", "entry.mjs")), true);
    assert.strictEqual(existsSync(join(ws.dir, "dist", "github-ops-build", "package.json")), true);
    assert.strictEqual(existsSync(join(ws.dir, "dist", "github-ops-build", "artifact.json")), true);

    // 9b. pack: tarball aligns with package ID team.github-ops
    const packProc = ws.runSubprocess(["pack"]);
    assert.strictEqual(packProc.exitCode, 0);
    assert.strictEqual(existsSync(join(ws.dir, "dist", "team.github-ops-0.1.0.tgz")), true);
  });

  it("exports skills in source and node modes, composite bundles, and validates constraints", async () => {
    // 10. export skill (default: source skill)
    const exportProc = ws.runSubprocess(["export", "skill"]);
    assert.strictEqual(exportProc.exitCode, 0);
    assert.strictEqual(existsSync(join(ws.dir, "dist", "github-ops-skill", "SKILL.md")), true);
    assert.strictEqual(existsSync(join(ws.dir, "dist", "github-ops-skill", "actiondock.json")), true);
    assert.strictEqual(existsSync(join(ws.dir, "dist", "github-ops-skill", "package.json")), true);
    assert.strictEqual(existsSync(join(ws.dir, "dist", "github-ops-skill", "actions", "greet.ts")), true);

    // 10b. export skill --mode node
    const exportNodeProc = await ws.runInproc(["export", "skill", "--mode", "node"]);
    assert.strictEqual(exportNodeProc.exitCode, 0);
    assert.strictEqual(existsSync(join(ws.dir, "dist", "github-ops-skill", "entry.mjs")), true);

    // 10c. export skill --standalone (alias for --mode node)
    const standaloneOut = join(ws.dir, "dist", "github-ops-standalone");
    const exportStandaloneProc = await ws.runInproc(["export", "skill", "--standalone", "-o", standaloneOut]);
    assert.strictEqual(exportStandaloneProc.exitCode, 0);
    assert.strictEqual(existsSync(join(standaloneOut, "entry.mjs")), true);
    assert.strictEqual(existsSync(join(standaloneOut, "SKILL.md")), true);

    // 10d. export skill with --playbook selective flag
    const selectiveOut = join(ws.dir, "dist", "custom-skill");
    const exportSelectiveProc = await ws.runInproc(["export", "skill", "--playbook", "greet-user", "-o", selectiveOut]);
    assert.strictEqual(exportSelectiveProc.exitCode, 0);
    assert.strictEqual(existsSync(join(selectiveOut, "SKILL.md")), true);
    assert.strictEqual(existsSync(join(selectiveOut, "playbooks", "greet-user.md")), true);
    assert.strictEqual(existsSync(join(selectiveOut, "actions", "greet.ts")), true);

    // 10d. export skill --bundle composite mode
    const bundleOut = join(ws.dir, "dist", "my-composite-suite");
    const exportBundleProc = await ws.runInproc(["export", "skill", "--bundle", "my-composite-suite", "-o", bundleOut]);
    assert.strictEqual(exportBundleProc.exitCode, 0);
    assert.strictEqual(existsSync(join(bundleOut, "SKILL.md")), true);
    assert.strictEqual(existsSync(join(bundleOut, "actiondock.skill.json")), false);
    assert.strictEqual(existsSync(join(bundleOut, "packages", "github-ops")), true);
    assert.strictEqual(existsSync(join(bundleOut, "packages", "github-ops", "SKILL.md")), false);

    // Roundtrip verification: loadActions on each exported package must have zero errors
    const exportedPackagesDir = join(bundleOut, "packages");
    const subpkgs = readdirSync(exportedPackagesDir);
    assert.ok((subpkgs.length) > 0);
    for (const subpkg of subpkgs) {
      const subpkgDir = join(exportedPackagesDir, subpkg);
      if (statSync(subpkgDir).isDirectory()) {
        const loaded = await loadActions(subpkgDir);
        assert.ok((loaded.size) > 0);
        for (const [id] of loaded) {
          assert.strictEqual(ACTION_ID_REGEX.test(id), true);
        }
      }
    }

    // 10e. export skill validation tests: conflict rejection
    const conflictProc = await ws.runInproc(["export", "skill", "--bundle", "suite", "--mode", "node"]);
    assert.notStrictEqual(conflictProc.exitCode, 0);
    assert.ok((conflictProc.stderr.toString()).includes("Composite Skill export (--bundle) currently only supports source mode"));

    const conflictStandaloneProc = await ws.runInproc(["export", "skill", "--bundle", "suite", "--standalone"]);
    assert.notStrictEqual(conflictStandaloneProc.exitCode, 0);
    assert.ok((conflictStandaloneProc.stderr.toString()).includes("Composite Skill export (--bundle) currently only supports source mode"));

    const conflictSourceProc = await ws.runInproc(["export", "skill", "--all", "--workspace"]);
    assert.notStrictEqual(conflictSourceProc.exitCode, 0);
    assert.ok((conflictSourceProc.stderr.toString()).includes("mutually exclusive"));

    const conflictSkillCustomProc = await ws.runInproc([
      "export", "skill", "--skill-md", "some/path.md", "--custom-md", "some/custom.md",
    ]);
    assert.notStrictEqual(conflictSkillCustomProc.exitCode, 0);
    assert.ok((conflictSkillCustomProc.stderr.toString()).includes("cannot be used together"));

    // 10f. export skill with pre-existing SKILL.md reuse
    const preExistingSkillPath = join(ws.dir, "SKILL.md");
    writeFileSync(preExistingSkillPath, "# Custom Pre-existing CLI Skill\n", "utf-8");
    try {
      const reuseOut = join(ws.dir, "dist", "reuse-skill");
      const reuseProc = await ws.runInproc(["export", "skill", "-o", reuseOut]);
      assert.strictEqual(reuseProc.exitCode, 0);
      assert.ok((reuseProc.stdout.toString()).includes("Reused existing file from"));
      const content = readFileSync(join(reuseOut, "SKILL.md"), "utf-8");
      assert.ok((content).includes("Custom Pre-existing CLI Skill"));
    } finally {
      rmSync(preExistingSkillPath, { force: true });
    }

    // 10g. export skill with --custom-md on single package
    const customDeclPath = join(ws.dir, "my.custom.md");
    writeFileSync(
      customDeclPath,
      "---\ndescription: CLI 自定义描述\n---\n\n<!-- actiondock:slot append -->\n## 自定义段落\n\n单包 CLI 测试追加。\n",
      "utf-8"
    );
    try {
      const customOut = join(ws.dir, "dist", "custom-cli-skill");
      const customProc = await ws.runInproc(["export", "skill", "--custom-md", customDeclPath, "-o", customOut]);
      assert.strictEqual(customProc.exitCode, 0);
      const customContent = readFileSync(join(customOut, "SKILL.md"), "utf-8");
      assert.ok(customContent.includes("description: CLI 自定义描述"));
      assert.ok(customContent.includes("## 自定义段落"));
      assert.ok(customContent.includes("单包 CLI 测试追加。"));
    } finally {
      rmSync(customDeclPath, { force: true });
    }
  });

  it("exports skill with default shallow behavior preserving uses vs --bundle-deps", async () => {
    const extWs = createCliWorkspace({
      prefix: "actiondock-cli-ext-",
      init: { id: "team.ext-dep", name: "Ext Dependency" },
      fixture: {
        id: "team.ext-dep",
        name: "Ext Dependency",
        actions: {
          calc: {
            entry: "actions/calc.ts",
            description: "Calc action",
            source: `export default { id: "calc", run: () => 42 };`,
          },
        },
      },
    });
    try {
      const linkProc = await ws.runInproc(["link", extWs.dir]);
      assert.strictEqual(linkProc.exitCode, 0);

      // Main package declares dependency on team.ext-dep/calc
      addPackageActions(ws.dir, {
        "calc-user": { entry: "actions/greet.ts", uses: ["team.ext-dep/calc"] },
      });

      // 1. Default shallow export: preserves uses, no packages/ dir
      const shallowOut = join(ws.dir, "dist", "shallow-skill");
      const shallowProc = await ws.runInproc(["export", "skill", "-o", shallowOut]);
      assert.strictEqual(shallowProc.exitCode, 0);
      assert.strictEqual(existsSync(join(shallowOut, "packages")), false);
      assert.strictEqual(existsSync(join(shallowOut, "actiondock.json")), true);

      const exportedManifest = JSON.parse(readFileSync(join(shallowOut, "actiondock.json"), "utf-8"));
      assert.deepStrictEqual(exportedManifest.actions["calc-user"].uses, ["team.ext-dep/calc"]);

      // 2. Default shallow export supports filtering (--actions calc-user) without error
      const shallowFilterOut = join(ws.dir, "dist", "shallow-filter-skill");
      const shallowFilterProc = await ws.runInproc(["export", "skill", "--actions", "calc-user", "-o", shallowFilterOut]);
      assert.strictEqual(shallowFilterProc.exitCode, 0);
      assert.strictEqual(existsSync(join(shallowFilterOut, "packages")), false);

      // 3. --bundle-deps: materializes into micro-workspace with packages/ directory
      const bundleDepsOut = join(ws.dir, "dist", "bundled-skill");
      const bundleDepsProc = await ws.runInproc(["export", "skill", "--bundle-deps", "-o", bundleDepsOut]);
      assert.strictEqual(bundleDepsProc.exitCode, 0);
      assert.strictEqual(existsSync(join(bundleDepsOut, "packages")), true);
      assert.strictEqual(existsSync(join(bundleDepsOut, "packages", "ext-dep")), true);

      // 4. --bundle-deps with filter (--actions) is rejected
      const bundleFilterProc = await ws.runInproc(["export", "skill", "--bundle-deps", "--actions", "calc-user"]);
      assert.notStrictEqual(bundleFilterProc.exitCode, 0);
    } finally {
      await extWs.cleanup();
    }
  });
});

