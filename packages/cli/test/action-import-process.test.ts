import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { ActionRuntimeError, type ActionDefinition } from "@actiondock/sdk";
import { createTestRuntime, FakeProcessDriver, MockProcessExecutor } from "@actiondock/testing";
import ts from "typescript";
import { generateProcess } from "../src/services/action-import/process.ts";

const schema = {
  type: "object",
  properties: {
    repo: { type: "string" },
    draft: { type: "boolean" },
    count: { type: "integer" },
    ratio: { type: "number" },
    labels: { type: "array", items: { type: "string" } },
  },
  required: ["repo"],
  additionalProperties: false,
};
const base = { executable: "gh", args: [], output: "json" };

async function loadAction(t: TestContext, source: string, typecheck = false) {
  const directory = await mkdtemp(join(import.meta.dirname, ".action-import-process-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "action.ts");
  await writeFile(file, source, "utf8");
  if (typecheck) {
    const program = ts.createProgram([file], {
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.NodeNext,
    });
    const diagnostics = ts.getPreEmitDiagnostics(program);
    assert.deepEqual(diagnostics.map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, "\n")), []);
  }
  const module = await import(pathToFileURL(file).href);
  return module.default as ActionDefinition<Record<string, unknown>, unknown>;
}

function successfulDriver(stdout: string, stderr = "") {
  const driver = new FakeProcessDriver();
  driver.onSpawn = (handle) => {
    const bytes = Buffer.from(stdout);
    driver.emitOutput(handle, "stdout", bytes.subarray(0, 1));
    driver.emitOutput(handle, "stderr", stderr);
    driver.emitOutput(handle, "stdout", bytes.subarray(1));
    driver.emitExit(handle, { code: 0, signal: null });
    driver.emitOutputClosed(handle, "natural");
  };
  return driver;
}

function assertSafeError(code: string, message: RegExp) {
  return (error: unknown) => {
    assert.ok(error instanceof ActionRuntimeError);
    assert.equal(error.code, code);
    assert.match(error.message, message);
    assert.doesNotMatch(error.message, /private-value/);
    assert.equal(error.details, undefined);
    return true;
  };
}

test("生成严格可编译的模块，按顺序传递参数，配置只进入子进程环境", async (t) => {
  const inputKey = '"` ${neverRun}';
  const literal = '"\\` ${neverRun} \u2028';
  const generated = generateProcess({
    ...base,
    args: ["pr", "list", { input: "repo", flag: "--repo" }, { input: "draft", flag: "--draft", switch: true },
      { input: "count", flag: "--limit" }, { input: "ratio" }, "--json", "title", literal, { input: inputKey }],
    env: { GH_TOKEN: { config: "TOKEN" }, CLI_TOKEN: { config: "TOKEN" }, GH_ENTERPRISE_TOKEN: { config: "OTHER" } },
  }, { ...schema, properties: { ...schema.properties, [inputKey]: { type: "string" } } }, false);
  assert.deepEqual(generated.secrets, ["TOKEN", "OTHER"]);
  assert.doesNotMatch(generated.source, /private-value|node:child_process/);
  const action = await loadAction(t, generated.source, true);
  const driver = successfulDriver('{"title":"你好"}', "private-value");
  const process = new MockProcessExecutor({ driver });
  const runtime = createTestRuntime({ process, config: { TOKEN: "private-value", OTHER: "other-value" } });
  assert.deepEqual(await runtime.run(action, { repo: "org/project", draft: true, count: 0, [inputKey]: "value" }), { title: "你好" });
  assert.deepEqual(driver.spawnCalls[0].spec, {
    executable: "gh",
    args: ["pr", "list", "--repo", "org/project", "--draft", "--limit", "0", "--json", "title", literal, "value"],
    env: { inherit: "allowlisted", set: { GH_TOKEN: "private-value", CLI_TOKEN: "private-value", GH_ENTERPRISE_TOKEN: "other-value" } },
    io: { mode: "pipe" },
  });
  assert.equal(process.calls[0].input.timeoutMs, 15_000);
  assert.equal(process.calls[0].input.maxOutputBytes, 1_048_576);
});

test("文本仅返回 stdout，保留跨输出块的 UTF-8 字符和空白", async (t) => {
  const { source } = generateProcess({
    ...base, output: "text", args: [{ input: "draft", flag: "--draft", switch: true }, { input: "ratio" }],
  }, schema, false);
  const action = await loadAction(t, source);
  const driver = successfulDriver("行\n \n", "private-value");
  const runtime = createTestRuntime({ process: new MockProcessExecutor({ driver }) });
  assert.equal(await runtime.run(action, { draft: false, ratio: 1.25 }), "行\n \n");
  assert.deepEqual(driver.spawnCalls[0].spec.args, ["1.25"]);
});

test("拒绝未知字段、非法映射和高风险目标，错误不回显声明值", () => {
  const invalid = [
    null,
    { ...base, hidden: "private-value" },
    { ...base, executable: "./private-value" },
    { ...base, executable: "C:\\private-value\\gh.exe" },
    { ...base, executable: "private-value; gh" },
    { ...base, executable: "tool.cmd" },
    { ...base, executable: "BASH.EXE" },
    { ...base, executable: "pwsh.exe." },
    { ...base, executable: "NUL.exe" },
    { ...base, executable: "powershell" },
    { ...base, executable: "python3.12" },
    { ...base, executable: "env" },
    { ...base, args: "private-value" },
    { ...base, args: Array(1) },
    { ...base, args: ["@private-value"] },
    { ...base, args: ["--token=private-value"] },
    { ...base, args: ["--accessToken:private-value"] },
    { ...base, args: ["--APIKey=private-value"] },
    { ...base, args: ["--url=https://test-user:private-value@example.invalid/"] },
    { ...base, args: ["--client-secret", "private-value"] },
    { ...base, args: ["-H", "private-value"] },
    { ...base, args: ["-sHprivate-value"] },
    { ...base, args: ["/Password:private-value"] },
    { ...base, args: [{ input: "private-value" }] },
    { ...base, args: [{ input: "toString" }] },
    { ...base, args: [{ input: "labels" }] },
    { ...base, args: [{ input: "repo", flag: "--repo=private-value" }] },
    { ...base, args: [{ input: "repo", flag: "--password" }] },
    { ...base, args: [{ input: "repo", flag: "--draft", switch: true }] },
    { ...base, args: [{ input: "draft", switch: true }] },
    { ...base, args: [{ input: "draft", switch: "private-value" }] },
    { ...base, args: [{ input: "draft", unknown: "private-value" }] },
    { ...base, env: { GH_TOKEN: "private-value" } },
    { ...base, env: { GH_TOKEN: { config: "*private-value" } } },
    { ...base, env: { GH_TOKEN: { config: "TOKEN", fallback: "private-value" } } },
    { ...base, env: { GH_TOKEN: { config: "TOKEN" }, gh_token: { config: "OTHER" } } },
    { ...base, env: { Path: { config: "TOKEN" } } },
    { ...base, env: { LD_PRELOAD: { config: "TOKEN" } } },
    { ...base, env: { BASH_ENV: { config: "TOKEN" } } },
    { ...base, env: { NODE_OPTIONS: { config: "TOKEN" } } },
    { ...base, env: { GIT_SSH_COMMAND: { config: "TOKEN" } } },
    { ...base, env: JSON.parse('{"__proto__":{"config":"TOKEN"}}') },
    { ...base, output: undefined },
    { ...base, output: "private-value" },
    { ...base, maxOutputBytes: 0 },
    { ...base, maxOutputBytes: Infinity },
    { ...base, timeoutMs: 2_147_483_648 },
    { ...base, timeoutMs: 1.5 },
  ];
  for (const spec of invalid) {
    assert.throws(() => generateProcess(spec, schema, false), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.constructor, Error);
      assert.doesNotMatch(error.message, /private-value/);
      return true;
    });
  }
});

test("在派生前拦截参数注入和类型错误", async (t) => {
  const { source } = generateProcess({ ...base, args: [{ input: "repo", flag: "--repo" }, { input: "count" }] }, schema, false);
  const action = await loadAction(t, source);
  const driver = new FakeProcessDriver();
  const runtime = createTestRuntime({ process: new MockProcessExecutor({ driver }) });
  for (const input of [
    { repo: "--private-value" }, { repo: " \t/private-value" }, { repo: "@private-value" },
    { repo: "org/private-value\0" }, { count: 1 }, { repo: false }, { repo: "ok", count: 1.5 },
    { repo: "ok", count: -1 },
  ]) {
    await assert.rejects(runtime.run(action, input), assertSafeError("INVALID_ARGUMENT", /进程参数/));
  }
  assert.equal(driver.spawnCalls.length, 0);
});

test("缺失或无效的环境变量配置阻止启动", async (t) => {
  const { source } = generateProcess({ ...base, env: { GH_TOKEN: { config: "TOKEN" } } }, schema, true);
  const action = await loadAction(t, source);
  for (const config of [{}, { TOKEN: false }, { TOKEN: "private-value\0" }]) {
    const driver = new FakeProcessDriver();
    const runtime = createTestRuntime({
      process: new MockProcessExecutor({ driver }),
      config,
      projectConfig: { id: "test-pkg", name: "测试包", config: { TOKEN: { secret: true, schema: { type: "string" } } } },
    });
    await assert.rejects(runtime.run(action), assertSafeError("CONFIG_VALUE_INVALID", /配置/));
    assert.equal(driver.spawnCalls.length, 0);
  }
});

test("非零或信号退出、输出截断和无效 JSON 都失败且不回显输出", async (t) => {
  const { source } = generateProcess({ ...base, maxOutputBytes: 16 }, schema, false);
  const action = await loadAction(t, source);
  const driver = new FakeProcessDriver();
  const process = new MockProcessExecutor({ driver });
  const runtime = createTestRuntime({ process });
  for (const [stdout, stderr, code, signal, errorCode, error] of [
    ["{}", "private-value", 7, null, "PROCESS_FAILED", /退出码为 7/],
    ["{}", "private-value", null, "SIGTERM", "PROCESS_FAILED", /被信号终止/],
    ["{}", "private-value", null, null, "PROCESS_FAILED", /未报告退出码/],
    ["{}", "private-value\n123", 0, null, "PROCESS_OUTPUT_LIMIT", /输出超过字节上限/],
    ["private-value", "", 0, null, "PROCESS_FAILED", /不是有效 JSON/],
  ] as const) {
    driver.onSpawn = (handle) => {
      driver.emitOutput(handle, "stdout", stdout);
      driver.emitOutput(handle, "stderr", stderr);
      driver.emitExit(handle, { code, signal });
      driver.emitOutputClosed(handle, "natural");
    };
    await assert.rejects(runtime.run(action), assertSafeError(errorCode, error));
  }
  assert.equal(process.calls[0].input.maxOutputBytes, 16);
  assert.equal(driver.terminateCalls.length, 1);
});

test("有副作用的进程断链时返回结果未知，确定未启动时返回启动失败", async (t) => {
  const { source } = generateProcess(base, schema, true);
  const action = await loadAction(t, source);
  const driver = new FakeProcessDriver();
  const process = new MockProcessExecutor({ driver });
  const runtime = createTestRuntime({ process });
  driver.nextSpawnError = Object.assign(new Error("private-value"), { code: "ENOENT" });
  await assert.rejects(runtime.run(action), assertSafeError("PROCESS_SPAWN_ERROR", /无法启动/));
  assert.equal(driver.spawnCalls.length, 0);

  driver.onSpawn = (handle) => {
    driver.emitFault(handle, Object.assign(new Error("private-value"), { code: "ECONNRESET" }));
  };
  await assert.rejects(runtime.run(action), assertSafeError("SERVICE_RESULT_UNKNOWN", /执行结果未知/));
  assert.equal(driver.spawnCalls.length, 1);
  assert.equal(driver.terminateCalls.length, 1);
});

test("Action 取消信号会终止已经派生的进程", async (t) => {
  const action = await loadAction(t, generateProcess(base, schema, true).source);
  const driver = new FakeProcessDriver();
  const { promise: spawned, resolve } = Promise.withResolvers<void>();
  driver.onSpawn = () => resolve();
  const controller = new AbortController();
  const runtime = createTestRuntime({ process: new MockProcessExecutor({ driver }) });
  const completed = runtime.execute(action, {}, { signal: controller.signal });
  await spawned;
  controller.abort();
  const result = await completed;
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, "ACTION_CANCELLED");
  await setImmediate();
  assert.equal(driver.spawnCalls.length, 1);
  assert.equal(driver.terminateCalls.length, 1);
});

test("进程超时只派生一次并等待清理，按副作用标志分类", async (t) => {
  for (const sideEffects of [false, true]) {
    const { source } = generateProcess({ ...base, timeoutMs: 25 }, schema, sideEffects);
    const action = await loadAction(t, source);
    await t.test(String(sideEffects), async (subtest) => {
      subtest.mock.timers.enable({ apis: ["setTimeout"] });
      const driver = new FakeProcessDriver();
      const { promise: spawned, resolve } = Promise.withResolvers<void>();
      driver.onSpawn = () => resolve();
      const runtime = createTestRuntime({ process: new MockProcessExecutor({ driver }) });
      const completed = assert.rejects(runtime.run(action), sideEffects
        ? assertSafeError("SERVICE_RESULT_UNKNOWN", /执行结果未知/)
        : assertSafeError("PROCESS_TIMEOUT", /进程执行超时/));
      await spawned;
      await setImmediate();
      subtest.mock.timers.tick(25);
      await completed;
      assert.equal(driver.spawnCalls.length, 1);
      assert.equal(driver.terminateCalls.length, 1);
    });
  }
});
