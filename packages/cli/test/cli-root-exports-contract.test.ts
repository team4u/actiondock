import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Command } from "commander";
import { initProject } from "@actiondock/core";
import * as cliExports from "../src/index";
import { runCliAsync } from "./helpers/run-cli";

describe("CLI 根导出注册器、帮助文案与公开签名契约", () => {
  it("全部 24 个根导出 register* 挂载至裸 Command 时保留局部选项、顺序、帮助文案与实际解析", async () => {
    const program = new Command();
    program.exitOverride();
    const untouched = program.command("external-untouched");

    const registerFns: Array<(p: Command) => Promise<unknown>> = [
      cliExports.registerActionCommands,
      cliExports.registerAddCommand,
      cliExports.registerBuildCommand,
      cliExports.registerConfigCommands,
      cliExports.registerDescribeCommand,
      cliExports.registerDoctorCommand,
      cliExports.registerExportCommand,
      cliExports.registerGenerateCommands,
      cliExports.registerInfoCommand,
      cliExports.registerInitCommand,
      cliExports.registerLinkCommands,
      cliExports.registerListCommand,
      cliExports.registerMcpCommands,
      cliExports.registerPackCommand,
      cliExports.registerPlaybookCommands,
      cliExports.registerProfileCommands,
      cliExports.registerRemoveCommand,
      cliExports.registerRunCommand,
      cliExports.registerRunsCommands,
      cliExports.registerServeCommand,
      cliExports.registerStateCommands,
      cliExports.registerTestCommand,
      cliExports.registerUpstreamCommands,
      cliExports.registerValidateCommand,
    ];

    for (const register of registerFns) {
      await register(program);
    }

    // 单参/双参公开函数签名长度保持原样
    assert.strictEqual(cliExports.registerInitCommand.length, 1);
    assert.strictEqual(cliExports.registerLinkCommands.length, 1);
    assert.strictEqual(cliExports.registerProfileCommands.length, 1);
    assert.strictEqual(cliExports.registerTestCommand.length, 1);
    assert.strictEqual(cliExports.registerListCommand.length, 2);
    assert.strictEqual(cliExports.registerUpstreamCommands.length, 2);

    // 保留新增 upstream 根命令及其子命令帮助
    const upstreamHelp = program.commands.find((c) => c.name() === "upstream")!.helpInformation();
    assert.match(upstreamHelp, /\badd\b/);
    assert.match(upstreamHelp, /\bsync\b/);
    assert.match(upstreamHelp, /\blist\b/);

    // 不污染外部既有命令节点
    assert.strictEqual(untouched.options.some((o) => o.long === "--json"), false);

    // 校验自有文案与选项顺序
    const infoHelp = program.commands.find((c) => c.name() === "info")!.helpInformation();
    assert.match(infoHelp, /--json\s+Output information as JSON/);
    assert.ok(infoHelp.indexOf("-i, --intent") < infoHelp.indexOf("-p, --profile"));
    assert.ok(infoHelp.indexOf("--json") < infoHelp.indexOf("--data-dir"));

    const doctorHelp = program.commands.find((c) => c.name() === "doctor")!.helpInformation();
    assert.match(doctorHelp, /--json\s+Output diagnostics report in JSON format/);

    const runHelp = program.commands.find((c) => c.name() === "run")!.helpInformation();
    assert.match(runHelp, /--data-dir <path>\s+Custom database directory/);
    assert.ok(runHelp.indexOf("--data-dir") < runHelp.indexOf("--json"));
    assert.ok(runHelp.indexOf("--json") < runHelp.indexOf("--text-field"));

    // state list 与 state keys 保持独立命令节点与各自帮助描述
    const stateCmd = program.commands.find((c) => c.name() === "state")!;
    const stateHelp = stateCmd.helpInformation();
    assert.match(stateHelp, /list \[options\] \[prefix\]\s+List state keys in current project or linked\s+packages/);
    assert.match(stateHelp, /keys \[options\] \[prefix\]\s+Alias for 'ad state list \[prefix\]'/);
    const stateKeysHelp = stateCmd.commands.find((c) => c.name() === "keys")!.helpInformation();
    assert.match(stateKeysHelp, /--no-fallback\s+Disable fallback\n/);
    assert.match(stateKeysHelp, /--json\s+Output as JSON/);

    // 统一后的 ad mcp 契约：已移除 mcp serve 子命令与 --connect，复用 applyTargetOptions + 独立 STDIO 参数
    const mcpCmd = program.commands.find((c) => c.name() === "mcp")!;
    const mcpHelp = mcpCmd.helpInformation();
    assert.strictEqual(mcpCmd.commands.find((c) => c.name() === "serve"), undefined);
    assert.doesNotMatch(mcpHelp, /--connect/);
    assert.match(mcpHelp, /-p, --profile <name>/);
    assert.match(mcpHelp, /-s, --server <url>/);
    assert.match(mcpHelp, /-t, --token <token>/);
    assert.match(mcpHelp, /-k, --insecure/);
    assert.match(mcpHelp, /--allow-insecure-http/);
    assert.match(mcpHelp, /-P, --package <package-id>/);
    assert.match(mcpHelp, /-d, --dir <path>/);
    assert.match(mcpHelp, /--all/);
    assert.match(mcpHelp, /--standalone/);
    assert.match(mcpHelp, /--exposure <mode>/);
    assert.match(mcpHelp, /--timeout <duration>/);
    assert.match(mcpHelp, /--data-dir <path>/);

    // 统一后的 ad serve 契约：支持 --mcp-only 与 --shared
    const serveHelp = program.commands.find((c) => c.name() === "serve")!.helpInformation();
    assert.match(serveHelp, /--mcp-only/);
    assert.match(serveHelp, /--shared/);
    assert.match(serveHelp, /--exposure <mode>/);

    // 真实调用裸 Command 注册的子命令验证 --json 与 --data-dir 可直接解析执行
    const outputs: string[] = [];
    const bare = new Command();
    bare.exitOverride();
    await cliExports.registerListCommand(bare, {
      stdout: (line) => outputs.push(line),
      stderr: () => {},
    });
    const tempDir = mkdtempSync(join(tmpdir(), "actiondock-bare-register-"));
    const tempHome = mkdtempSync(join(tmpdir(), "actiondock-bare-home-"));
    const prevCwd = process.cwd();
    const prevHome = process.env.ACTIONDOCK_HOME;
    try {
      initProject(tempDir, { id: "bare.register.pkg", name: "Bare Register" });
      process.chdir(tempDir);
      process.env.ACTIONDOCK_HOME = tempHome;
      await bare.parseAsync(["node", "ad", "list", "--json", "--data-dir", join(tempDir, ".custom-data")]);
      const parsed = JSON.parse(outputs.join("\n"));
      assert.ok(Array.isArray(parsed.items));
    } finally {
      process.chdir(prevCwd);
      if (prevHome === undefined) delete process.env.ACTIONDOCK_HOME;
      else process.env.ACTIONDOCK_HOME = prevHome;
      for (const dir of [tempDir, tempHome]) {
        if (existsSync(dir)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }
  });

  it("保留 renderActionDetail 单参包装、withService 原签名与 resolveLocalPackageRoot 单参契约", () => {
    assert.strictEqual(cliExports.renderActionDetail.length, 1);
    const single = cliExports.renderActionDetail({ id: "demo.ping", description: "Ping" });
    const withExtra = (cliExports.renderActionDetail as (...args: unknown[]) => string)(
      { id: "demo.ping", description: "Ping" },
      { commandPrefix: "should-be-ignored" }
    );
    assert.strictEqual(withExtra, single);

    assert.strictEqual(cliExports.resolveLocalPackageRoot.length, 2);
    assert.strictEqual(cliExports.withService.length, 4);
    assert.strictEqual(typeof cliExports.resolveUpstreamPackageEntry, "function");
    assert.strictEqual(typeof cliExports.parseConfigOverrideAssignment, "function");
    assert.strictEqual("applyIntentFilterOptions" in cliExports, false);
    assert.strictEqual("collectRepeatableOption" in cliExports, false);
  });

  it("有效工程内以不存在的 -P 执行 config 读写拒绝落回当前包，且 runs clear 保留本地错误优先级", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "actiondock-cfg-scope-"));
    const tempHome = mkdtempSync(join(tmpdir(), "actiondock-cfg-scope-home-"));
    const prevHome = process.env.ACTIONDOCK_HOME;
    process.env.ACTIONDOCK_HOME = tempHome;
    try {
      const rootNodeModules = resolve(import.meta.dirname, "../../../node_modules");
      if (existsSync(rootNodeModules)) {
        try {
          symlinkSync(rootNodeModules, join(tempDir, "node_modules"), "junction");
        } catch {}
      }
      initProject(tempDir, { id: "scope.guard.pkg", name: "Scope Guard" });
      const initSet = await runCliAsync(["config", "set", "SAMPLE_GREETING", "KeepMe"], tempDir);
      assert.strictEqual(initSet.exitCode, 0);

      for (const args of [
        ["config", "set", "SAMPLE_GREETING", "Overwritten", "-P", "nonexistent.pkg", "--json"],
        ["config", "delete", "SAMPLE_GREETING", "-P", "nonexistent.pkg", "--json"],
        ["config", "get", "SAMPLE_GREETING", "-P", "nonexistent.pkg", "--json"],
        ["config", "list", "-P", "nonexistent.pkg", "--json"],
      ]) {
        const res = await runCliAsync(args, tempDir);
        assert.strictEqual(res.exitCode, 2, `${args.join(" ")} should fail with exit code 2`);
        const env = JSON.parse(res.stdout.toString());
        assert.strictEqual(env.error.code, "INVALID_ARGUMENT");
        assert.match(env.error.message, /Package 'nonexistent\.pkg' not found/);
      }

      const verify = await runCliAsync(["config", "get", "SAMPLE_GREETING", "--json"], tempDir);
      assert.strictEqual(verify.exitCode, 0);
      assert.strictEqual(JSON.parse(verify.stdout.toString()).value, "KeepMe");

      const emptyCwd = mkdtempSync(join(tmpdir(), "actiondock-runs-clear-prio-"));
      try {
        const clearRes = await runCliAsync(["runs", "clear", "--keep", "-1", "--json"], emptyCwd);
        assert.strictEqual(clearRes.exitCode, 2);
        const env = JSON.parse(clearRes.stdout.toString());
        assert.strictEqual(env.error.code, "INVALID_ARGUMENT");
        assert.match(env.error.message, /Not in an ActionDock project/);
      } finally {
        if (existsSync(emptyCwd)) rmSync(emptyCwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    } finally {
      if (prevHome === undefined) delete process.env.ACTIONDOCK_HOME;
      else process.env.ACTIONDOCK_HOME = prevHome;
      for (const dir of [tempDir, tempHome]) {
        if (existsSync(dir)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }
  });
});
