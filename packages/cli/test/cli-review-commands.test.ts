import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { createCliWorkspace, type CliWorkspace } from "./helpers/temp-workspace";

describe("CLI Review - Commands & Arguments Regression", () => {
  let ws: CliWorkspace;

  beforeEach(() => {
    ws = createCliWorkspace({
      prefix: "actiondock-reg-cmd-",
      withHome: true,
      linkNodeModules: true,
      init: { id: "reg.demo", name: "Regression Demo" },
    });
  });

  afterEach(async () => {
    await ws.cleanup();
  });

  it("supports -v, -V, and --version flags returning exit code 0 and package version", async () => {
    for (const flag of ["-v", "-V", "--version"]) {
      const proc = await ws.runInproc([flag]);
      assert.strictEqual(proc.exitCode, 0);
      assert.strictEqual(proc.stdout.toString().trim(), pkg.version);
    }
  });

  it("supports top-level commands, rejects removed duplicate action subcommands and show alias", async () => {
    await ws.runInproc(["init", "--id", "test.action-subcommands", "."]);

    // 1. 顶层 ad list
    const listProc = await ws.runInproc(["list", "--json"]);
    assert.strictEqual(listProc.exitCode, 0);
    const listData = JSON.parse(listProc.stdout.toString());
    assert.strictEqual(listData.items.some((a: any) => a.id === "sample.greet"), true);

    // 2. 顶层 ad describe 正常工作，且废弃的 show 别名被移除
    const descProc = await ws.runInproc(["describe", "sample.greet", "--json"]);
    assert.strictEqual(descProc.exitCode, 0);
    assert.strictEqual(JSON.parse(descProc.stdout.toString()).id, "sample.greet");

    const showProc = await ws.runInproc(["show", "sample.greet", "--json"]);
    assert.notStrictEqual(showProc.exitCode, 0, "顶层 show 别名已被移除，应报错拒绝");

    // 3. 顶层 ad validate
    const valProc = await ws.runInproc(["validate", "sample.greet", "--json"]);
    assert.strictEqual(valProc.exitCode, 0);
    assert.strictEqual(JSON.parse(valProc.stdout.toString()).valid, true);

    // 4. 顶层 ad run
    const runProc = await ws.runInproc(["run", "sample.greet", "--input", '{"name":"Tester"}', "--json"]);
    assert.strictEqual(runProc.exitCode, 0);
    const runRes = JSON.parse(runProc.stdout.toString());
    assert.strictEqual(runRes.ok, true);
    assert.strictEqual(runRes.data.message, "Hello, Tester!");

    // 5. 验证 action 下重复套壳命令已被彻底删除，仅保留 action create
    for (const [args, msg] of [
      [["action", "list", "--json"], "action list 套壳命令应被拒绝"],
      [["action", "describe", "sample.greet", "--json"], "action describe 套壳命令应被拒绝"],
      [["action", "validate", "sample.greet", "--json"], "action validate 套壳命令应被拒绝"],
      [["action", "run", "sample.greet", "--input", '{"name":"Tester"}', "--json"], "action run 套壳命令应被拒绝"],
      // 6. 验证彻底移除历史包袱：ad new、ad create 与 ad playbook new 均被拒绝
      [["new", "action", "another-action"], "ad new 应被拒绝"],
      [["create", "action", "another-action"], "ad create 应被拒绝"],
      [["playbook", "new", "sop-task"], "ad playbook new 应被拒绝"],
    ] as Array<[string[], string]>) {
      const proc = await ws.runInproc(args);
      assert.notStrictEqual(proc.exitCode, 0, msg);
    }
  });

  it("supports ad action create and rejects legacy action new alias", async () => {
    await ws.runInproc(["init", "--id", "test.action-cmd", "."]);

    for (const [id, desc] of [
      ["worker-task", "Worker Task"],
      ["worker-task2", "Worker Task 2"],
    ]) {
      const proc = await ws.runInproc(["action", "create", id, "--desc", desc]);
      assert.strictEqual(proc.exitCode, 0);
      const filePath = join(ws.dir, "actions", `${id}.ts`);
      assert.strictEqual(existsSync(filePath), true);
      const content = readFileSync(filePath, "utf-8");
      assert.ok((content).includes('import type { ActionInput, ActionOutput } from "../.actiondock/generated/actions";'));
      assert.ok((content).includes(`export type Input = ActionInput<"${id}">;`));
      assert.ok((content).includes(`export type Output = ActionOutput<"${id}">;`));
    }

    // 验证废弃别名 action new 被严格拒绝
    const legacyNewProc = await ws.runInproc(["action", "new", "worker-task3"]);
    assert.notStrictEqual(legacyNewProc.exitCode, 0);

    const typesPath = join(ws.dir, ".actiondock", "generated", "actions.d.ts");
    assert.strictEqual(existsSync(typesPath), true);
    const typesContent = readFileSync(typesPath, "utf-8");
    assert.ok((typesContent).includes('"worker-task": {'));
    assert.ok((typesContent).includes('"worker-task2": {'));

    // 验证 --input 和 --output 快捷字段契约与中性占位模版生成
    const greetProc = await ws.runInproc([
      "action", "create", "custom-greet", "--desc", "Greet Action", "--input", "name:string", "--output", "message:string",
    ]);
    assert.strictEqual(greetProc.exitCode, 0);
    const greetActionFile = readFileSync(join(ws.dir, "actions", "custom-greet.ts"), "utf-8");
    assert.ok((greetActionFile).includes('message: "done",'));
    const manifestJson = JSON.parse(readFileSync(join(ws.dir, "actiondock.json"), "utf-8"));
    assert.strictEqual(manifestJson.actions["custom-greet"].inputSchema.properties.name.type, "string");
    assert.strictEqual(manifestJson.actions["custom-greet"].outputSchema.properties.message.type, "string");

    // 验证带有自定义输入与输出字段时的中性类型占位生成，确保不产生虚假字段访问
    const calcProc = await ws.runInproc([
      "action", "create", "calculate", "--input", "count:number", "--output", "success:boolean,total:number",
    ]);
    assert.strictEqual(calcProc.exitCode, 0);
    const calcContent = readFileSync(join(ws.dir, "actions", "calculate.ts"), "utf-8");
    assert.ok((calcContent).includes("success: true,"));
    assert.ok((calcContent).includes("total: 0,"));
    assert.ok(!(calcContent).includes("exampleParam"));
  });

  it("enforces strict target resolution with exit code 2 on nonexistent package across all commands", async () => {
    const nonExistentId = "review-nonexistent-pkg";
    const commands = [
      ["info"],
      ["list"],
      ["run", "greet"],
      ["config", "list"],
      ["config", "get", "api_key"],
      ["state", "list"],
      ["state", "get", "mykey"],
      ["runs", "list"],
      ["playbook", "list"],
      ["playbook", "show", "mypb"],
    ];

    for (const cmd of commands) {
      const proc = await ws.runInproc([...cmd, "-P", nonExistentId, "--json"]);
      assert.strictEqual(proc.exitCode, 2, `command '${cmd.join(" ")}' should exit with 2`);
      const json = JSON.parse(proc.stdout.toString());
      assert.strictEqual(json.ok, false);
      assert.strictEqual(json.error.code, "INVALID_ARGUMENT");
      if (cmd[0] === "info") {
        assert.ok((json.error.message).includes(`Package '${nonExistentId}' not found`));
      }
    }
  });

  it("supports ad run defaulting to raw mode and machine format with --json", async () => {
    // 默认 raw 纯文本输出（结构化对象按标准规范呈现）
    const rawProc = await ws.runInproc(["run", "sample.greet", "--input", '{"name":"Tester"}']);
    assert.strictEqual(rawProc.exitCode, 0);
    const parsedRaw = JSON.parse(rawProc.stdout.toString());
    assert.strictEqual(parsedRaw.message, "Hello, Tester!");

    // --json 模式输出标准机器信封
    const jsonProc = await ws.runInproc(["run", "sample.greet", "--input", '{"name":"Tester"}', "--json"]);
    assert.strictEqual(jsonProc.exitCode, 0);
    const runRes = JSON.parse(jsonProc.stdout.toString());
    assert.strictEqual(runRes.ok, true);
    assert.strictEqual(runRes.data.message, "Hello, Tester!");
  });

  it("displays introspection guidance and flat input syntax in ad run help", async () => {
    const res = await ws.runInproc(["run", "--help"]);
    assert.strictEqual(res.exitCode, 0);
    const output = res.stdout.toString();
    assert.ok((output).includes("Introspection & Guidance:"));
    assert.ok((output).includes("ad describe <id>"));
    assert.ok((output).includes("ad playbook list"));
    assert.ok((output).includes("ad playbook show <id>"));
    assert.ok((output).includes("Flat Input Syntax & Examples:"));
    assert.ok((output).includes('key="value"'));
    assert.ok((output).includes("count:=10"));
    assert.ok((output).includes('paths.0="src"'));
    assert.ok((output).includes("--input-file"));
  });
});

