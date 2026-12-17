import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { runCommandSync } from "../../../scripts/lib/spawn-helper.mjs";
import { ActionDockError, CAPABILITY_UNAVAILABLE } from "@actiondock/core";
import {
  loadManifest,
  resolveExecutionPolicy,
  type ActionDockManifest,
  type EffectiveExecutionPolicy,
} from "@actiondock/core/project";
import { buildProject } from "../src/build";
import { PlannerError } from "../src/errors";
import { exportCompositeSkill, exportSkill } from "../src/exporter";
import { collectPersistentHostRequirements, listPersistentHostRequirements } from "../src/execution-policy";
import { serializePlanManifest } from "../src/manifest";
import { SelectionPlanner } from "../src/planner";
import {
  RUNTIME_REFERENCE_REL_PATH,
  generateCompositeSkillMd,
  generateSourceSkillMd,
  generateStandaloneSkillMd,
  renderRuntimeReferenceContent,
} from "../src/skill/templates";
import type { SelectionPlan } from "../src/types";
import {
  flushDeferredCleanup,
  linkRootNodeModules,
  safeCleanDir,
  writeFixturePackage,
} from "./helpers/fixture-project";

/**
 * 清单执行策略在构建链路中的契约：
 * - 规划保留每个动作的有效策略与来源，外部动作按其所属包求值；
 * - 源码导出、npm 打包与复合导出保留源清单版本与原有效值，重新读取产物结果一致，旧版不升级；
 * - 单次执行交付（Node 目录型）闭包含 required 时在创建产物前拒绝并给出调用链，不静默降级；
 * - 技能模板仅按最终选中动作生成当前阶段已交付能力的指引。
 */

interface PolicyCase {
  id: string;
  expected: EffectiveExecutionPolicy;
  declared?: "direct" | "prefer" | "required";
}

function writeBrowserPackage(root: string): void {
  writeFixturePackage(root, {
    id: "pkg.browser",
    name: "Browser",
    schemaVersion: 3,
    execution: "required",
    actions: {
      open: { description: "打开浏览器会话" },
      click: { description: "点击页面元素", uses: ["open"], execution: "required" },
      "parse-html": { description: "解析已有 HTML", execution: "direct" },
      report: { description: "生成报表并打开浏览器", uses: ["open"], execution: "direct" },
    },
  });
}

function policiesOf(root: string, manifest: ActionDockManifest): Record<string, EffectiveExecutionPolicy> {
  const result: Record<string, EffectiveExecutionPolicy> = {};
  for (const actionId of Object.keys(manifest.actions || {})) {
    result[actionId] = resolveExecutionPolicy(manifest, actionId);
  }
  return result;
}

function assertPlanPolicies(plan: SelectionPlan, cases: PolicyCase[]): void {
  assert.deepStrictEqual(
    plan.actions.map((a) => a.id).sort(),
    cases.map((c) => c.id).sort()
  );
  for (const testCase of cases) {
    const action = plan.actions.find((a) => a.id === testCase.id)!;
    assert.deepStrictEqual(
      { execution: action.execution, source: action.executionSource },
      testCase.expected,
      `effective policy of '${testCase.id}'`
    );
    assert.strictEqual(action.declaredExecution, testCase.declared, `declared execution of '${testCase.id}'`);
  }
}

describe("清单执行策略规划与导出契约", () => {
  let tempDir: string;
  let projectRoot: string;
  let outDir: string;
  let tempHome: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "actiondock-execution-policy-"));
    projectRoot = join(tempDir, "project");
    outDir = join(tempDir, "out");
    tempHome = join(tempDir, "home");
    mkdirSync(tempHome, { recursive: true });
    linkRootNodeModules(tempDir, { ignoreErrors: true });
  });

  afterEach(() => {
    safeCleanDir(tempDir);
  });

  after(() => {
    flushDeferredCleanup();
  });

  it("规划保留包默认值、动作覆盖与来源", () => {
    writeBrowserPackage(projectRoot);
    const plan = SelectionPlanner.plan({ projectRoot });

    assert.strictEqual(plan.manifestSchemaVersion, 3);
    assert.strictEqual(plan.execution, "required");
    assertPlanPolicies(plan, [
      { id: "open", expected: { execution: "required", source: "package" } },
      { id: "click", expected: { execution: "required", source: "action" }, declared: "required" },
      { id: "parse-html", expected: { execution: "direct", source: "action" }, declared: "direct" },
      { id: "report", expected: { execution: "direct", source: "action" }, declared: "direct" },
    ]);
  });

  it("旧版清单规划维持第二版且有效策略为 direct", () => {
    writeFixturePackage(projectRoot, {
      id: "pkg.legacy",
      schemaVersion: 2,
      actions: { query: { description: "查询" } },
    });
    const plan = SelectionPlanner.plan({ projectRoot });
    assert.strictEqual(plan.manifestSchemaVersion, 2);
    assert.strictEqual(plan.execution, undefined);
    assertPlanPolicies(plan, [{ id: "query", expected: { execution: "direct", source: "default" } }]);
  });

  it("非法声明在规划阶段被拒绝且定位字段路径", () => {
    writeFixturePackage(projectRoot, {
      id: "pkg.invalid",
      schemaVersion: 2,
      execution: "required",
      actions: { query: {} },
    });
    // 从磁盘读取：loadManifest 读取阶段即拒绝
    assert.throws(
      () => SelectionPlanner.plan({ projectRoot }),
      (err: any) => {
        assert.strictEqual(err?.code, "MANIFEST_INVALID");
        assert.match(err.message, /Manifest 'execution' requires schemaVersion 3 \(received '2'\)/);
        return true;
      }
    );

    // 显式传入清单：由 validateManifest 共用检查拒绝
    writeFixturePackage(projectRoot, {
      id: "pkg.invalid",
      schemaVersion: 2,
      actions: { query: {} },
    });
    const manifest = loadManifest(projectRoot)!;
    assert.throws(
      () =>
        SelectionPlanner.plan({
          projectRoot,
          manifest: { ...manifest, actions: { query: { entry: "actions/query.js", execution: "required" } } },
        }),
      (err: unknown) => {
        assert.ok(err instanceof PlannerError);
        assert.strictEqual(err.code, "INVALID_MANIFEST");
        assert.match(err.message, /'actions\.query\.execution' requires schemaVersion 3 \(received '2'\)/);
        return true;
      }
    );
  });

  it("源码导出保留第三版清单与原有效值，重新读取产物结果一致", async () => {
    writeBrowserPackage(projectRoot);
    const source = loadManifest(projectRoot)!;
    const res = await exportSkill({ projectRoot, mode: "source", outDir });

    const exported = loadManifest(res.skillDir)!;
    assert.strictEqual(exported.schemaVersion, 3);
    assert.strictEqual(exported.execution, "required");
    assert.strictEqual("$schema" in exported, false);
    // 沿用包声明的动作不写出覆盖，动作自身声明原样保留
    assert.strictEqual("execution" in exported.actions!.open, false);
    assert.strictEqual(exported.actions!.click.execution, "required");
    assert.strictEqual(exported.actions!["parse-html"].execution, "direct");
    assert.deepStrictEqual(policiesOf(res.skillDir, exported), policiesOf(projectRoot, source));

    // 原始 actiondock.json 中的字段同样按原声明写出
    const raw = JSON.parse(readFileSync(join(res.skillDir, "actiondock.json"), "utf-8"));
    assert.strictEqual(raw.schemaVersion, 3);
    assert.strictEqual(raw.execution, "required");
    assert.strictEqual(raw.actions.open.execution, undefined);
  });

  it("裁剪只保留选中动作及其闭包，不改变包默认值与动作覆盖", async () => {
    writeBrowserPackage(projectRoot);
    const source = loadManifest(projectRoot)!;

    // 仅选中动作级 direct 覆盖：包默认值 required 保留，覆盖必须写出才能保持 direct
    const pruned = await exportSkill({ projectRoot, mode: "source", outDir, actions: ["parse-html"] });
    const prunedManifest = loadManifest(pruned.skillDir)!;
    assert.deepStrictEqual(Object.keys(prunedManifest.actions!).sort(), ["parse-html"]);
    assert.strictEqual(prunedManifest.execution, "required");
    assert.strictEqual(prunedManifest.actions!["parse-html"].execution, "direct");
    assert.deepStrictEqual(resolveExecutionPolicy(prunedManifest, "parse-html"), {
      execution: "direct",
      source: "action",
    });
    assert.deepStrictEqual(
      resolveExecutionPolicy(prunedManifest, "parse-html"),
      resolveExecutionPolicy(source, "parse-html")
    );
    // 仅一次性动作：主说明与运行参考均不出现执行策略指引
    const prunedSkillMd = readFileSync(join(pruned.skillDir, "SKILL.md"), "utf-8");
    assert.strictEqual(prunedSkillMd.includes("## 执行要求"), false);
    const prunedRef = readFileSync(join(pruned.skillDir, RUNTIME_REFERENCE_REL_PATH), "utf-8");
    assert.strictEqual(prunedRef.includes("共享执行排查"), false);

    // 选中 click：闭包带入 open，两者均为 required，指引必须出现
    const chained = await exportSkill({ projectRoot, mode: "source", outDir: join(tempDir, "chained"), actions: ["click"] });
    const chainedManifest = loadManifest(chained.skillDir)!;
    assert.deepStrictEqual(Object.keys(chainedManifest.actions!).sort(), ["click", "open"]);
    assert.strictEqual(chainedManifest.execution, "required");
    assert.strictEqual(chainedManifest.actions!.click.execution, "required");
    assert.strictEqual("execution" in chainedManifest.actions!.open, false);
    const chainedSkillMd = readFileSync(join(chained.skillDir, "SKILL.md"), "utf-8");
    assert.ok(chainedSkillMd.includes("## 执行要求"));
    assert.ok(chainedSkillMd.includes("`required` 动作必须由具备共享执行能力的宿主执行"));
    assert.ok(chainedSkillMd.includes("执行要求: 必须由具备共享执行能力的宿主执行（required）"));
    assert.ok(chainedSkillMd.includes("ad runs watch --shared --request-id <id>"));
    assert.strictEqual(chainedSkillMd.includes("`prefer` 动作正常调用即可"), false);
    const chainedRef = readFileSync(join(chained.skillDir, RUNTIME_REFERENCE_REL_PATH), "utf-8");
    assert.ok(chainedRef.includes("共享执行排查"));
    assert.ok(chainedRef.includes("ad serve logs"));
    assert.strictEqual(chainedRef.includes("`prefer` 动作经"), false);
    assert.strictEqual(chainedRef.includes("ad serve status"), false);
  });

  it("旧版导出维持第二版，不升级到第三版", async () => {
    writeFixturePackage(projectRoot, {
      id: "pkg.legacy",
      schemaVersion: 1,
      actions: { query: { description: "查询" } },
    });
    const res = await exportSkill({ projectRoot, mode: "source", outDir });
    const exported = loadManifest(res.skillDir)!;
    assert.strictEqual(exported.schemaVersion, 2);
    assert.strictEqual(exported.execution, undefined);
    assert.strictEqual("execution" in exported.actions!.query, false);
    assert.deepStrictEqual(resolveExecutionPolicy(exported, "query"), {
      execution: "direct",
      source: "default",
    });
    assert.strictEqual(readFileSync(join(res.skillDir, "SKILL.md"), "utf-8").includes("## 执行要求"), false);
  });

  it("npm 打包形态不生成不存在的第三版 Schema 地址", () => {
    writeBrowserPackage(projectRoot);
    const v3 = serializePlanManifest(SelectionPlanner.plan({ projectRoot }), {
      includeSchema: true,
      configBeforeActions: true,
      includePlaybooks: false,
    });
    assert.strictEqual("$schema" in v3, false);
    assert.strictEqual(v3.schemaVersion, 3);
    assert.strictEqual(v3.execution, "required");
    assert.deepStrictEqual(Object.keys(v3).slice(0, 4), ["schemaVersion", "id", "name", "version"]);

    writeFixturePackage(join(tempDir, "legacy"), {
      id: "pkg.legacy",
      schemaVersion: 2,
      actions: { query: {} },
    });
    const v2 = serializePlanManifest(SelectionPlanner.plan({ projectRoot: join(tempDir, "legacy") }), {
      includeSchema: true,
    });
    assert.strictEqual(v2.$schema, "https://actiondock.dev/schema/v2.json");
    assert.strictEqual(v2.schemaVersion, 2);
    assert.strictEqual("execution" in v2, false);
    const v2Actions = v2.actions as Record<string, Record<string, unknown>>;
    assert.strictEqual("execution" in v2Actions.query, false);
  });

  it("单次执行交付拒绝 required 动作且不创建任何产物", async () => {
    writeBrowserPackage(projectRoot);
    const expectRejection = (err: unknown, delivery: string) => {
      assert.ok(err instanceof ActionDockError, "expected ActionDockError");
      assert.strictEqual(err.code, CAPABILITY_UNAVAILABLE);
      assert.match(err.message, /Single-execution host cannot host actions that require a persistent shared host/);
      assert.deepStrictEqual(
        (err as ActionDockError<any>).details,
        {
          phase: "build",
          packageId: "pkg.browser",
          delivery,
          actions: [
            {
              actionId: "open",
              executionSource: "package",
              chains: ["click -> open", "report -> open"],
            },
            { actionId: "click", executionSource: "action", chains: ["click"] },
          ],
        }
      );
      assert.match(err.hint ?? "", /ad run <action> --shared/);
      assert.match(
        err.message,
        /- 'open' \(execution 'required', declared on the package\); call chains: 'click -> open', 'report -> open'/
      );
      assert.match(
        err.message,
        /- 'click' \(execution 'required', declared on the action\); call chains: 'click'/
      );
      return true;
    };

    await assert.rejects(
      () => buildProject({ projectRoot, outDir }),
      (err) => expectRejection(err, "node-directory")
    );
    assert.strictEqual(existsSync(outDir), false);
    await assert.rejects(
      () => exportSkill({ projectRoot, mode: "node", outDir }),
      (err) => expectRejection(err, "node-skill")
    );
    assert.strictEqual(existsSync(outDir), false);
    await assert.rejects(
      () => exportSkill({ projectRoot, standalone: true, outDir }),
      (err) => expectRejection(err, "node-skill")
    );
    assert.strictEqual(existsSync(outDir), false);
  });

  it("经 uses 闭包到达的 required 动作按调用链拒绝，远端绑定的 required 依赖不受影响", async () => {
    writeFixturePackage(projectRoot, {
      id: "pkg.report",
      schemaVersion: 3,
      execution: "prefer",
      actions: {
        export: { description: "生成报表后打开浏览器", uses: ["open"] },
        open: { description: "打开浏览器", execution: "required" },
        invoke: { description: "调用云端远端动作", uses: ["cloud-pkg/remote-worker"] },
      },
      bindings: {
        "cloud-pkg/remote-worker": { primary: { type: "remote", profile: "prod-cloud" } },
      },
    });

    const plan = SelectionPlanner.plan({ projectRoot });
    assert.deepStrictEqual(plan.remoteActionRefs, ["cloud-pkg/remote-worker"]);
    const requirements = collectPersistentHostRequirements(plan);
    assert.deepStrictEqual(
      requirements.map((r) => ({ actionId: r.actionId, source: r.executionSource, chains: r.chains })),
      [{ actionId: "open", source: "action", chains: ["export -> open"] }]
    );

    await assert.rejects(() => buildProject({ projectRoot, outDir }), (err: any) => {
      assert.ok(err instanceof ActionDockError);
      assert.strictEqual(err.code, CAPABILITY_UNAVAILABLE);
      assert.match(
        err.message,
        /- 'open' \(execution 'required', declared on the action\); call chains: 'export -> open'/
      );
      assert.strictEqual(err.message.includes("invoke"), false);
      assert.deepStrictEqual(err.details.actions, [
        { actionId: "open", executionSource: "action", chains: ["export -> open"] },
      ]);
      assert.strictEqual(err.details.delivery, "node-directory");
      return true;
    });
    assert.strictEqual(existsSync(outDir), false);

    // 远端绑定依赖不在本地闭包内：只选中 invoke 时允许单次交付
    const remoteOnly = join(tempDir, "remote-only");
    await buildProject({ projectRoot, outDir: remoteOnly, actions: ["invoke"] });
    assert.strictEqual(existsSync(join(remoteOnly, "entry.mjs")), true);
    const remoteManifest = loadManifest(remoteOnly)!;
    assert.deepStrictEqual(Object.keys(remoteManifest.actions!), ["invoke"]);
    assert.strictEqual(remoteManifest.execution, "prefer");
  });

  it("外部链接包的 required 动作按其所属包求值并阻止单次交付，源码导出不混入外部策略", async () => {
    writeFixturePackage(join(projectRoot, "node_modules", "linked-pkg"), {
      id: "linked-pkg",
      name: "Linked Package",
      schemaVersion: 3,
      execution: "required",
      packageJson: { name: "linked-pkg", version: "1.0.0" },
      actions: { helper: { description: "外部必须共享执行的动作" } },
    });
    writeFixturePackage(projectRoot, {
      id: "pkg.caller",
      schemaVersion: 3,
      execution: "prefer",
      dependencies: { "linked-pkg": "^1.0.0" },
      actions: {
        caller: { description: "调用外部 required 动作", uses: ["linked-pkg/helper"] },
        local: { description: "本地 prefer 动作" },
      },
    });

    const plan = SelectionPlanner.plan({ projectRoot });
    assertPlanPolicies(plan, [
      { id: "caller", expected: { execution: "prefer", source: "package" } },
      { id: "local", expected: { execution: "prefer", source: "package" } },
      { id: "linked-pkg/helper", expected: { execution: "required", source: "package" } },
    ]);
    assert.strictEqual(plan.actions.find((a) => a.id === "linked-pkg/helper")!.isExternal, true);

    await assert.rejects(() => buildProject({ projectRoot, outDir }), (err: any) => {
      assert.ok(err instanceof ActionDockError);
      assert.strictEqual(err.code, CAPABILITY_UNAVAILABLE);
      assert.match(
        err.message,
        /- 'linked-pkg\/helper' \(execution 'required', declared on the package\); call chains: 'caller -> linked-pkg\/helper'/
      );
      assert.deepStrictEqual(err.details.actions, [
        { actionId: "linked-pkg/helper", executionSource: "package", chains: ["caller -> linked-pkg/helper"] },
      ]);
      return true;
    });

    // 源码导出保留当前包声明，不把外部包默认值覆盖到当前包，也不混入外部动作
    const res = await exportSkill({ projectRoot, mode: "source", outDir });
    const exported = loadManifest(res.skillDir)!;
    assert.strictEqual(exported.schemaVersion, 3);
    assert.strictEqual(exported.execution, "prefer");
    assert.deepStrictEqual(Object.keys(exported.actions!).sort(), ["caller", "local"]);
    assert.deepStrictEqual(exported.actions!.caller.uses, ["linked-pkg/helper"]);
    assert.strictEqual("execution" in exported.actions!.caller, false);
  });

  it("本包动作以完全限定引用出现在 uses 时按同包目标解析，不登记为外部动作", async () => {
    writeFixturePackage(projectRoot, {
      id: "pkg.report",
      schemaVersion: 3,
      actions: {
        export: { description: "以完全限定与短引用调用本包 required 动作", uses: ["pkg.report/open", "open"] },
        open: { description: "打开浏览器", execution: "required" },
      },
    });

    const plan = SelectionPlanner.plan({ projectRoot });
    assertPlanPolicies(plan, [
      { id: "export", expected: { execution: "direct", source: "default" } },
      { id: "open", expected: { execution: "required", source: "action" }, declared: "required" },
    ]);
    assert.strictEqual(plan.actions.every((a) => a.isExternal !== true), true);
    assert.deepStrictEqual(
      collectPersistentHostRequirements(plan).map((r) => ({ actionId: r.actionId, chains: r.chains })),
      [{ actionId: "open", chains: ["export -> open"] }]
    );
    await assert.rejects(() => buildProject({ projectRoot, outDir }), (err: any) => {
      assert.ok(err instanceof ActionDockError);
      assert.strictEqual(err.code, CAPABILITY_UNAVAILABLE);
      assert.deepStrictEqual(err.details.actions, [
        { actionId: "open", executionSource: "action", chains: ["export -> open"] },
      ]);
      return true;
    });
  });

  it("外部包动作的短引用按调用方所属包解析：本包同名动作不被误配，外部链路完整", () => {
    writeFixturePackage(join(projectRoot, "node_modules", "linked-pkg"), {
      id: "linked-pkg",
      name: "Linked Package",
      schemaVersion: 3,
      packageJson: { name: "linked-pkg", version: "1.0.0" },
      actions: {
        helper: { description: "以短引用调用同包 required 动作", uses: ["open"], execution: "direct" },
        open: { description: "外部 required 动作", execution: "required" },
      },
    });
    writeFixturePackage(projectRoot, {
      id: "pkg.caller",
      schemaVersion: 3,
      dependencies: { "linked-pkg": "^1.0.0" },
      actions: {
        caller: { description: "调用外部 helper", uses: ["linked-pkg/helper"] },
        open: { description: "本包同名 required 动作", execution: "required" },
      },
    });

    const plan = SelectionPlanner.plan({ projectRoot });
    assertPlanPolicies(plan, [
      { id: "caller", expected: { execution: "direct", source: "default" } },
      { id: "open", expected: { execution: "required", source: "action" }, declared: "required" },
      { id: "linked-pkg/helper", expected: { execution: "direct", source: "action" }, declared: "direct" },
      { id: "linked-pkg/open", expected: { execution: "required", source: "action" }, declared: "required" },
    ]);
    // 本包 open 是顶层动作（链只含自身），不被 linked-pkg/helper 的短引用误配；外部链路经 helper 到达 linked-pkg/open
    assert.deepStrictEqual(
      collectPersistentHostRequirements(plan).map((r) => ({ actionId: r.actionId, chains: r.chains })),
      [
        { actionId: "open", chains: ["open"] },
        { actionId: "linked-pkg/open", chains: ["caller -> linked-pkg/helper -> linked-pkg/open"] },
      ]
    );
  });

  it("环路依赖的调用链在不重复节点处截断", () => {
    writeFixturePackage(projectRoot, {
      id: "pkg.cycle",
      schemaVersion: 3,
      actions: {
        a: { description: "经环到达 required", uses: ["b"] },
        b: { description: "环中间", uses: ["c"] },
        c: { description: "回到 a 并调用 required", uses: ["a", "r"] },
        r: { description: "required", uses: ["a"], execution: "required" },
      },
    });
    const requirements = collectPersistentHostRequirements(SelectionPlanner.plan({ projectRoot }));
    assert.deepStrictEqual(
      requirements.map((r) => ({ actionId: r.actionId, chains: r.chains })),
      [{ actionId: "r", chains: ["a -> b -> c -> r"] }]
    );
    assert.strictEqual(requirements[0].chainsTruncated, undefined);
  });

  it("调用链按上限截断但 required 动作清单完整，可达 required 必拒绝不丢", async () => {
    const actions: Record<string, { description: string; uses?: string[]; execution?: string }> = {
      r: { description: "多路到达的 required", execution: "required" },
      r2: { description: "经长链到达的 required", execution: "required" },
    };
    for (let i = 1; i <= 5; i++) actions[`m${i}`] = { description: `中间 ${i}`, uses: ["r"] };
    for (let i = 1; i <= 3; i++) {
      actions[`x${i}`] = { description: `顶层 ${i}`, uses: ["m1", "m2", "m3", "m4", "m5"] };
    }
    actions.chain = { description: "经两跳到达 r2", uses: ["hop"] };
    actions.hop = { description: "一跳", uses: ["r2"] };
    writeFixturePackage(projectRoot, { id: "pkg.dense", schemaVersion: 3, actions });

    const plan = SelectionPlanner.plan({ projectRoot });
    assert.deepStrictEqual(listPersistentHostRequirements(plan), [
      { actionId: "r", executionSource: "action" },
      { actionId: "r2", executionSource: "action" },
    ]);
    const requirements = collectPersistentHostRequirements(plan);
    assert.strictEqual(requirements.length, 2);
    assert.strictEqual(requirements[0].chains.length, 10);
    assert.ok(requirements[0].chains.every((chain) => /^x\d -> m\d -> r$/.test(chain)));
    assert.strictEqual(requirements[0].chainsTruncated, true);
    assert.deepStrictEqual(requirements[1].chains, ["chain -> hop -> r2"]);
    assert.strictEqual(requirements[1].chainsTruncated, undefined);

    await assert.rejects(() => buildProject({ projectRoot, outDir }), (err: any) => {
      assert.ok(err instanceof ActionDockError);
      assert.strictEqual(err.code, CAPABILITY_UNAVAILABLE);
      assert.deepStrictEqual(err.details.actions.map((a: any) => a.actionId), ["r", "r2"]);
      assert.strictEqual(err.details.actions[0].chainsTruncated, true);
      assert.match(err.message, /call chains: .*\(more chains omitted\)/);
      return true;
    });
  });

  it("prefer 动作允许单次交付：内嵌清单保留策略并在进程内执行", { timeout: 30000 }, async () => {
    writeFixturePackage(projectRoot, {
      id: "pkg.prefer",
      name: "Prefer Package",
      schemaVersion: 3,
      execution: "prefer",
      actions: {
        query: { description: "优先复用共享实例的查询", source: "export default { run: async () => ({ rows: 1 }) };" },
      },
    });

    const buildRes = await buildProject({ projectRoot, outDir });
    const manifest = loadManifest(outDir)!;
    assert.strictEqual(manifest.schemaVersion, 3);
    assert.strictEqual(manifest.execution, "prefer");
    assert.strictEqual("execution" in manifest.actions!.query, false);

    const hostSource = readFileSync(join(outDir, "entry-host.js"), "utf-8");
    assert.ok(hostSource.includes("schemaVersion: 3,"));
    assert.ok(hostSource.includes('execution: "prefer"'));

    const skillMdPath = join(outDir, "SKILL.md");
    assert.strictEqual(existsSync(skillMdPath), false);

    const runProc = runCommandSync(
      [buildRes.entrypointPath, "run", "query", "--input", "{}", "--timeout", "10s", "--json"],
      { cwd: tempDir, env: { ...process.env, ACTIONDOCK_HOME: tempHome } }
    );
    assert.strictEqual(runProc.exitCode, 0, runProc.stderr.toString());
    const runJson = JSON.parse(runProc.stdout.toString());
    assert.strictEqual(runJson.ok, true);
    assert.deepStrictEqual(runJson.data, { rows: 1 });

    // Node 目录型技能导出：主说明说明单次入口下 prefer 在进程内执行，不承诺复用共享服务
    const exportRes = await exportSkill({ projectRoot, mode: "node", outDir: join(tempDir, "node-skill") });
    const skillMd = readFileSync(join(exportRes.skillDir, "SKILL.md"), "utf-8");
    assert.ok(skillMd.includes("本目录为单次执行入口：`prefer` 动作在当前进程内直接执行，不复用共享服务"));
    assert.strictEqual(skillMd.includes("`required` 动作必须由具备共享执行能力的宿主执行"), false);
    const reference = readFileSync(join(exportRes.skillDir, RUNTIME_REFERENCE_REL_PATH), "utf-8");
    assert.ok(reference.includes("`prefer` 动作经 `ad run` 调用时"));
    assert.strictEqual(reference.includes("`required` 动作首次启动失败"), false);
  });

  it("旧版清单的 Node 交付入口不携带第三版字段", async () => {
    writeFixturePackage(projectRoot, {
      id: "pkg.legacy",
      schemaVersion: 2,
      actions: { query: { description: "查询" } },
    });
    await buildProject({ projectRoot, outDir });
    const hostSource = readFileSync(join(outDir, "entry-host.js"), "utf-8");
    assert.strictEqual(hostSource.includes("schemaVersion:"), false);
    assert.strictEqual(hostSource.includes("execution:"), false);
    const manifest = loadManifest(outDir)!;
    assert.strictEqual(manifest.schemaVersion, 2);
    assert.strictEqual(manifest.execution, undefined);
  });

  it("复合导出逐包核对执行策略，不使用主包默认值覆盖其他来源", async () => {
    const pkgA = join(tempDir, "pkg-a");
    const pkgB = join(tempDir, "pkg-b");
    writeFixturePackage(pkgA, {
      id: "pkg.a",
      name: "A",
      schemaVersion: 3,
      execution: "required",
      actions: {
        open: { description: "打开会话" },
        parse: { description: "解析文本", execution: "direct" },
      },
    });
    writeFixturePackage(pkgB, {
      id: "pkg.b",
      name: "B",
      schemaVersion: 2,
      actions: { plain: { description: "一次性动作" } },
    });

    const res = await exportCompositeSkill({
      bundleName: "Suite",
      projectRoots: [pkgA, pkgB],
      outDir,
    });
    // 子包目录名按包 ID 尾段分配
    const manifestA = loadManifest(join(res.skillDir, "packages", "a"))!;
    const manifestB = loadManifest(join(res.skillDir, "packages", "b"))!;
    assert.strictEqual(manifestA.schemaVersion, 3);
    assert.strictEqual(manifestA.execution, "required");
    assert.strictEqual(manifestA.actions!.parse.execution, "direct");
    assert.strictEqual(manifestB.schemaVersion, 2);
    assert.strictEqual(manifestB.execution, undefined);

    const skillMd = readFileSync(join(res.skillDir, "SKILL.md"), "utf-8");
    assert.ok(skillMd.includes("- `pkg.a/open`: 打开会话\n  - 执行要求: 必须由具备共享执行能力的宿主执行（required）"));
    assert.ok(skillMd.includes("- `pkg.a/parse`: 解析文本\n\n"));
    assert.ok(skillMd.includes("- `pkg.b/plain`: 一次性动作\n"));
    assert.strictEqual(skillMd.includes("pkg.b/plain\n  - 执行"), false);
    assert.ok(skillMd.includes("## 执行要求"));
    const reference = readFileSync(join(res.skillDir, RUNTIME_REFERENCE_REL_PATH), "utf-8");
    assert.ok(reference.includes("`required` 动作首次启动失败"));
    assert.strictEqual(reference.includes("`prefer` 动作经"), false);
  });
});

describe("会话声明随第三版清单在构建链路保留", () => {
  let tempDir: string;
  let projectRoot: string;
  let outDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "actiondock-session-contract-"));
    projectRoot = join(tempDir, "project");
    outDir = join(tempDir, "out");
    linkRootNodeModules(tempDir, { ignoreErrors: true });
  });

  afterEach(() => {
    safeCleanDir(tempDir);
  });

  after(() => {
    flushDeferredCleanup();
  });

  function writeSessionPackage(): void {
    writeFixturePackage(projectRoot, {
      id: "pkg.session-browser",
      name: "Session Browser",
      schemaVersion: 3,
      execution: "required",
      actions: {
        open: { description: "打开浏览器", session: "open" },
        click: { description: "操作指定页面", uses: ["open"], session: "use" },
        close: { description: "关闭浏览器", session: "close" },
        "parse-html": { description: "解析已有 HTML", execution: "direct" },
      },
    });
  }

  it("规划携带会话角色，源码导出与 npm 打包形态原样保留且裁剪不吞掉", async () => {
    writeSessionPackage();
    const plan = SelectionPlanner.plan({ projectRoot });
    assert.deepStrictEqual(
      plan.actions.map((a) => [a.id, a.execution, a.declaredSession]),
      [
        ["open", "required", "open"],
        ["click", "required", "use"],
        ["close", "required", "close"],
        ["parse-html", "direct", undefined],
      ]
    );

    // npm pack 形态的动作声明保留 session
    const packed = serializePlanManifest(plan, { includeSchema: true });
    const packedActions = packed.actions as Record<string, Record<string, unknown>>;
    assert.strictEqual(packedActions.open.session, "open");
    assert.strictEqual(packedActions.click.session, "use");
    assert.strictEqual("session" in packedActions["parse-html"], false);

    // 源码导出：全部动作保留会话角色，重新读取通过会话声明校验
    const full = await exportSkill({ projectRoot, mode: "source", outDir });
    const fullManifest = loadManifest(full.skillDir)!;
    assert.strictEqual(fullManifest.schemaVersion, 3);
    assert.strictEqual(fullManifest.execution, "required");
    assert.strictEqual(fullManifest.actions!.open.session, "open");
    assert.strictEqual(fullManifest.actions!.click.session, "use");
    assert.strictEqual(fullManifest.actions!.close.session, "close");
    assert.strictEqual("session" in fullManifest.actions!["parse-html"], false);

    // 裁剪到 click：闭包带入 open，两者的会话角色与 required 策略均保留
    const pruned = await exportSkill({ projectRoot, mode: "source", outDir: join(tempDir, "pruned"), actions: ["click"] });
    const prunedManifest = loadManifest(pruned.skillDir)!;
    assert.deepStrictEqual(Object.keys(prunedManifest.actions!).sort(), ["click", "open"]);
    assert.strictEqual(prunedManifest.actions!.click.session, "use");
    assert.strictEqual(prunedManifest.actions!.open.session, "open");
    assert.deepStrictEqual(resolveExecutionPolicy(prunedManifest, "click"), {
      execution: "required",
      source: "package",
    });

    // 说明书按最终选中动作的清单角色生成会话步骤：裁剪到 click 只带入 open，不出现关闭命令
    const skillMd = readFileSync(join(pruned.skillDir, "SKILL.md"), "utf-8");
    assert.ok(skillMd.includes("`required` 动作必须由具备共享执行能力的宿主执行"));
    assert.ok(skillMd.includes("## 会话操作"));
    assert.ok(skillMd.includes("ad run pkg.session-browser/open --json"));
    assert.ok(skillMd.includes('ad run pkg.session-browser/click --session "$SESSION_ID"'));
    assert.ok(skillMd.includes("从成功结果中保存 `data.sessionId`"));
    assert.ok(skillMd.includes("实例重启、会话到期或资源故障后"));
    assert.ok(skillMd.includes("禁止自动重放提交类操作"));
    assert.ok(skillMd.includes("会话角色: 创建会话（open）"));
    assert.ok(skillMd.includes("会话角色: 续用已有会话（use）"));
    assert.strictEqual(skillMd.includes("pkg.session-browser/close"), false);

    // 全量导出包含关闭命令；运行参考追加会话失效与重启排队的恢复边界
    const fullSkillMd = readFileSync(join(full.skillDir, "SKILL.md"), "utf-8");
    assert.ok(fullSkillMd.includes('ad run pkg.session-browser/close --session "$SESSION_ID"'));
    const reference = readFileSync(join(full.skillDir, RUNTIME_REFERENCE_REL_PATH), "utf-8");
    assert.ok(reference.includes("会话续用返回 `UPSTREAM_UNAVAILABLE`"));
    assert.ok(reference.includes("`STORAGE_BUSY`"));
  });

  it("复合源码导出从子包清单生成会话命令", async () => {
    writeSessionPackage();
    const plainRoot = join(tempDir, "plain");
    writeFixturePackage(plainRoot, { id: "pkg.plain", actions: { open: {} } });
    const bundle = await exportCompositeSkill({ bundleName: "会话技能", projectRoots: [projectRoot, plainRoot], outDir });
    const md = readFileSync(join(bundle.skillDir, "SKILL.md"), "utf-8");
    assert.ok(md.includes("ad run pkg.session-browser/open --json"));
    assert.ok(md.includes('ad run pkg.session-browser/close --session "$SESSION_ID"'));
    assert.ok(!md.includes("ad run pkg.plain/open --json"));
  });

  it("单次执行交付拒绝会话动作（有效策略 required）", async () => {
    writeSessionPackage();
    await assert.rejects(() => buildProject({ projectRoot, outDir }), (err: any) => {
      assert.ok(err instanceof ActionDockError);
      assert.strictEqual(err.code, CAPABILITY_UNAVAILABLE);
      assert.deepStrictEqual(
        err.details.actions.map((a: any) => a.actionId).sort(),
        ["click", "close", "open"]
      );
      return true;
    });
    assert.strictEqual(existsSync(outDir), false);
  });

  it("会话角色但有效策略不是 required、或 use 占用根 sessionId 时在规划阶段被拒绝", () => {
    writeFixturePackage(projectRoot, {
      id: "pkg.session-invalid",
      schemaVersion: 3,
      execution: "prefer",
      actions: { click: { description: "续用会话", session: "use" } },
    });
    assert.throws(
      () => SelectionPlanner.plan({ projectRoot }),
      (err: any) => {
        assert.strictEqual(err.code, "MANIFEST_INVALID");
        assert.match(
          err.message,
          /'actions\.click\.session' requires execution 'required' but the effective execution is 'prefer' \(declared on the package\)/
        );
        return true;
      }
    );

    writeFixturePackage(projectRoot, {
      id: "pkg.session-reserved",
      schemaVersion: 3,
      execution: "required",
      actions: {
        click: {
          description: "续用会话",
          session: "use",
          inputSchema: { type: "object", properties: { sessionId: { type: "string" } } },
        },
      },
    });
    assert.throws(
      () => SelectionPlanner.plan({ projectRoot }),
      (err: any) => {
        assert.strictEqual(err.code, "MANIFEST_INVALID");
        assert.match(
          err.message,
          /'actions\.click\.inputSchema' must not declare root property 'sessionId'/
        );
        return true;
      }
    );
  });
});

describe("技能模板按最终选中动作生成执行指引", () => {
  const config = { id: "pkg.template", name: "Template", version: "1.0.0" } as any;

  it("源码型模板：出现 prefer 或 required 才输出执行要求，direct 不标注", () => {
    const mixed = generateSourceSkillMd(
      config,
      [
        { id: "plain", description: "一次性动作" },
        { id: "query", description: "查询", execution: "prefer" },
        { id: "open", description: "打开", execution: "required" },
      ] as any,
      []
    );
    assert.ok(mixed.includes("## 执行要求"));
    assert.ok(mixed.includes("`required` 动作必须由具备共享执行能力的宿主执行"));
    assert.ok(mixed.includes("`prefer` 动作正常调用即可"));
    assert.ok(mixed.includes("ad describe pkg.template/<action-id> --json"));
    assert.ok(mixed.includes("执行要求: 必须由具备共享执行能力的宿主执行（required）"));
    assert.ok(mixed.includes("执行策略: 优先复用兼容的共享实例，确认缺席才前台执行（prefer）"));
    assert.strictEqual(mixed.includes("租约"), false);
    assert.strictEqual(mixed.includes("sessionId"), false);

    const directOnly = generateSourceSkillMd(
      config,
      [{ id: "plain", description: "一次性动作" }] as any,
      []
    );
    assert.strictEqual(directOnly.includes("## 执行要求"), false);
    assert.strictEqual(directOnly.includes("执行要求:"), false);
    assert.strictEqual(directOnly.includes("执行策略:"), false);
  });

  it("单次执行模板仅说明 prefer 在进程内执行，不输出共享服务指引", () => {
    const md = generateStandaloneSkillMd(
      config,
      [{ id: "query", description: "查询", execution: "prefer" }] as any,
      [],
      "node ./entry.mjs"
    );
    assert.ok(md.includes("本目录为单次执行入口：`prefer` 动作在当前进程内直接执行"));
    assert.strictEqual(md.includes("ad runs watch --shared"), false);
    assert.strictEqual(md.includes("ad serve"), false);
    // 单次入口不承载 required；指引经 ad run 复用共享实例，异步提交才需要显式 --shared
    assert.ok(md.includes("通过 `ad run <action-id>` 调用（已登记且存在合格共享实例时复用，需要异步提交时追加 `--shared`）"));
    assert.ok(md.includes("执行策略: 优先复用兼容的共享实例，确认缺席才前台执行（prefer）"));
  });

  it("运行参考仅在选中动作含执行策略时追加共享执行排查", () => {
    const base = {
      dependencyStepLabel: "安装技能源码依赖",
      relinkStepLabel: "完成安装后重新链接本技能",
      invocationStyle: "global-ad" as const,
    };
    const withoutPolicy = renderRuntimeReferenceContent(base);
    assert.strictEqual(withoutPolicy.includes("共享执行排查"), false);

    const preferOnly = renderRuntimeReferenceContent({ ...base, executionPolicies: { prefer: true, required: false } });
    assert.ok(preferOnly.includes("## 共享执行排查"));
    assert.ok(preferOnly.includes("`prefer` 动作经 `ad run` 调用时"));
    assert.strictEqual(preferOnly.includes("`required` 动作首次启动失败"), false);
    assert.ok(preferOnly.includes("禁止为清理本次任务而停止共享实例"));

    const requiredOnly = renderRuntimeReferenceContent({ ...base, executionPolicies: { prefer: false, required: true } });
    assert.ok(requiredOnly.includes("`required` 动作首次启动失败"));
    assert.ok(requiredOnly.includes("PACKAGE_NOT_FOUND"));
    assert.ok(requiredOnly.includes("DEPENDENCIES_NOT_READY"));
    assert.ok(requiredOnly.includes("UNSUPPORTED_MANIFEST_SCHEMA"));
    assert.ok(requiredOnly.includes("PACKAGE_ID_CONFLICT"));
    assert.ok(requiredOnly.includes("ACTION_PACKAGE_VERSION_CONFLICT"));
    assert.strictEqual(requiredOnly.includes("`prefer` 动作"), false);
  });

  it("复合模板按子包动作标注执行策略", () => {
    const md = generateCompositeSkillMd("Suite", "复合套件", [
      {
        config: { ...config, id: "pkg.a", name: "A" } as any,
        actions: [
          { id: "open", description: "打开", execution: "required" },
          { id: "parse", description: "解析", execution: "direct" },
        ],
        playbooks: [],
        packageDir: "a",
      },
      {
        config: { ...config, id: "pkg.b", name: "B" } as any,
        actions: [{ id: "plain", description: "一次性" }],
        playbooks: [],
        packageDir: "b",
      },
    ]);
    assert.ok(md.includes("- `pkg.a/open`: 打开\n  - 执行要求: 必须由具备共享执行能力的宿主执行（required）"));
    assert.ok(md.includes("- `pkg.a/parse`: 解析\n"));
    assert.ok(md.includes("- `pkg.b/plain`: 一次性\n"));
    assert.ok(md.includes("## 执行要求"));
  });
});
