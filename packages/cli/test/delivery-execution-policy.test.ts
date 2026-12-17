import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CAPABILITY_UNAVAILABLE } from "@actiondock/core";
import { createCliWorkspace, type CliWorkspace } from "./helpers/temp-workspace";

/**
 * 单次执行交付（`ad build`、Node 模式技能导出）拒绝承载 required 动作时，
 * CLI 错误信封保留构建器的结构化错误码、交付形态与修复指引；
 * 源码技能导出与 npm 打包语义不变，规划与清单错误同样保留原错误码。
 */

interface ErrorEnvelope {
  ok: false;
  error: { code: string; message: string; details?: Record<string, unknown> };
  hint?: string;
}

function parseEnvelope(stdout: Buffer): ErrorEnvelope {
  return JSON.parse(stdout.toString()) as ErrorEnvelope;
}

describe("CLI 单次执行交付的执行要求错误信封", () => {
  let ws: CliWorkspace;

  beforeEach(() => {
    ws = createCliWorkspace({
      prefix: "actiondock-delivery-policy-",
      withHome: true,
      linkNodeModules: true,
      init: { id: "pkg.browser", name: "Browser" },
    });
  });

  afterEach(async () => {
    await ws.cleanup();
  });

  function declarePackageExecution(execution: "required"): void {
    const manifestPath = join(ws.dir, "actiondock.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
    manifest.schemaVersion = 3;
    manifest.execution = execution;
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  }

  it("ad build --json 透出 CAPABILITY_UNAVAILABLE、交付形态与修复指引，且不创建产物", async () => {
    declarePackageExecution("required");
    const outDir = join(ws.dir, "dist", "rejected-build");

    const machine = await ws.runInproc(["build", "--json", "-o", outDir]);
    assert.strictEqual(machine.exitCode, 1);
    const envelope = parseEnvelope(machine.stdout);
    assert.strictEqual(envelope.ok, false);
    assert.strictEqual(envelope.error.code, CAPABILITY_UNAVAILABLE);
    assert.ok(envelope.error.message.includes("Single-execution host cannot host actions that require a persistent shared host"));
    assert.deepStrictEqual(envelope.error.details, {
      phase: "build",
      packageId: "pkg.browser",
      delivery: "node-directory",
      actions: [{ actionId: "sample.greet", executionSource: "package", chains: ["sample.greet"] }],
    });
    assert.ok(envelope.hint?.includes("Export a source skill (ad export skill)"));
    assert.ok(envelope.hint?.includes("ad run <action> --shared"));
    assert.strictEqual(machine.stdout.toString().includes("Building Node.js"), false);
    assert.strictEqual(existsSync(outDir), false);

    const human = await ws.runInproc(["build", "-o", outDir]);
    assert.strictEqual(human.exitCode, 1);
    const stderr = human.stderr.toString();
    assert.ok(stderr.includes("Error: Single-execution host cannot host actions that require a persistent shared host"));
    assert.ok(stderr.includes("Export a source skill (ad export skill)"));
    assert.strictEqual(existsSync(outDir), false);
  });

  it("Node 模式与 standalone 技能导出按 node-skill 交付形态拒绝", async () => {
    declarePackageExecution("required");

    for (const args of [["export", "skill", "--mode", "node"], ["export", "skill", "--standalone"]]) {
      const outDir = join(ws.dir, "dist", `rejected-${args.includes("--standalone") ? "standalone" : "node"}`);
      const proc = await ws.runInproc([...args, "--json", "-o", outDir]);
      assert.strictEqual(proc.exitCode, 1, args.join(" "));
      const envelope = parseEnvelope(proc.stdout);
      assert.strictEqual(envelope.error.code, CAPABILITY_UNAVAILABLE);
      assert.strictEqual(envelope.error.details?.delivery, "node-skill");
      assert.strictEqual((envelope.error.details?.actions as unknown[]).length, 1);
      assert.ok(envelope.hint?.includes("ad run <action> --shared"));
      assert.strictEqual(existsSync(outDir), false);
    }
  });

  it("源码技能导出与 npm 打包保持原语义并保留执行策略", async () => {
    declarePackageExecution("required");

    const skillOut = join(ws.dir, "dist", "source-skill");
    const exportProc = await ws.runInproc(["export", "skill", "-o", skillOut, "--json"]);
    assert.strictEqual(exportProc.exitCode, 0, exportProc.stderr.toString());
    assert.strictEqual(existsSync(join(skillOut, "SKILL.md")), true);
    const exportedManifest = JSON.parse(readFileSync(join(skillOut, "actiondock.json"), "utf-8"));
    assert.strictEqual(exportedManifest.schemaVersion, 3);
    assert.strictEqual(exportedManifest.execution, "required");

    const packProc = await ws.runInproc(["pack", "--json"]);
    assert.strictEqual(packProc.exitCode, 0, packProc.stderr.toString());
    const packResult = JSON.parse(packProc.stdout.toString());
    assert.strictEqual(existsSync(packResult.tarballPath), true);
    assert.ok(packResult.tarballPath.endsWith("pkg.browser-0.1.0.tgz"));
  });

  it("规划与清单错误保留原错误码而不是统一降级为执行失败", async () => {
    // 运行时配置目录被声明为构建资产：规划器以 RESTRICTED_CONFIG_ASSET 拒绝
    const manifestPath = join(ws.dir, "actiondock.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
    manifest.files = [".actiondock/runtime.json"];
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    const build = await ws.runInproc(["build", "--json"]);
    assert.strictEqual(build.exitCode, 1);
    const buildEnvelope = parseEnvelope(build.stdout);
    assert.strictEqual(buildEnvelope.error.code, "RESTRICTED_CONFIG_ASSET");
    assert.ok(buildEnvelope.error.message.startsWith("Build failed: "));

    // 第二版清单携带新执行字段：两条读取入口共用校验并以 MANIFEST_INVALID 定位字段
    delete manifest.files;
    manifest.execution = "required";
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    const pack = await ws.runInproc(["pack", "--json"]);
    assert.strictEqual(pack.exitCode, 1);
    const packEnvelope = parseEnvelope(pack.stdout);
    assert.strictEqual(packEnvelope.error.code, "MANIFEST_INVALID");
    assert.ok(packEnvelope.error.message.includes("execution"));
  });
});
