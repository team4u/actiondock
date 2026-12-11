import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseConfigOverrideAssignment, parseStandaloneArgs } from "../../../packages/core/src/runtime/standalone-help";
import { createCliWorkspace, type CliWorkspace } from "./helpers/temp-workspace";

const REFLECT_CONFIG_ACTION = `import { defineAction } from "@actiondock/sdk";

export default defineAction(async (input: { name: string }, ctx) => {
  const val = ctx.config.get(input.name);
  return {
    message: typeof val === "string" ? val : JSON.stringify(val),
    timesGreeted: 1,
    key: input.name,
    value: val,
    type: typeof val,
  };
});
`;

describe("CLI Temporary Config Overrides (-c / --config)", () => {
  let ws: CliWorkspace;

  beforeEach(() => {
    ws = createCliWorkspace({
      prefix: "ad-cli-ovr-",
      withHome: true,
      linkNodeModules: true,
      init: { id: "test.overrides", name: "Overrides Test" },
    });
    // 重写 actions/greet.ts 用于反射读取任意配置项，同时满足清单默认 outputSchema
    writeFileSync(join(ws.dir, "actions", "greet.ts"), REFLECT_CONFIG_ACTION, "utf8");
  });

  afterEach(async () => {
    await ws.cleanup();
  });

  it("KEY=value 保持原始字符串类型", async () => {
    const res = await ws.runInproc([
      "run", "sample.greet", "--input", '{"name":"SAMPLE_STRING"}', "-c", "SAMPLE_STRING=12345", "--json",
    ]);

    assert.strictEqual(res.exitCode, 0, res.stderr.toString());
    const payload = JSON.parse(res.stdout.toString());
    assert.strictEqual(payload.data.value, "12345");
    assert.strictEqual(payload.data.type, "string");
  });

  it("KEY:=json 严格解析 JSON 对象、数字、布尔值", async () => {
    const cases: Array<[string, string, unknown, string?]> = [
      ["SAMPLE_NUM", "SAMPLE_NUM:=12345", 12345, "number"],
      ["SAMPLE_BOOL", "SAMPLE_BOOL:=true", true, "boolean"],
      ["DB_CONFIG", 'DB_CONFIG:={"host":"127.0.0.1","port":5432}', { host: "127.0.0.1", port: 5432 }],
    ];
    for (const [key, assignment, expected, expectedType] of cases) {
      const res = await ws.runInproc([
        "run", "sample.greet", "--input", JSON.stringify({ name: key }), "-c", assignment, "--json",
      ]);
      assert.strictEqual(res.exitCode, 0, res.stderr.toString());
      const payload = JSON.parse(res.stdout.toString());
      assert.deepStrictEqual(payload.data.value, expected);
      if (expectedType) assert.strictEqual(payload.data.type, expectedType);
    }
  });

  it("配置名中包含点号时不转换为嵌套对象，保持字面键名", async () => {
    const res = await ws.runInproc([
      "run", "sample.greet", "--input", '{"name":"database.service.host"}', "-c", "database.service.host:=9999", "--json",
    ]);

    assert.strictEqual(res.exitCode, 0, res.stderr.toString());
    const payload = JSON.parse(res.stdout.toString());
    assert.strictEqual(payload.data.key, "database.service.host");
    assert.strictEqual(payload.data.value, 9999);
  });

  it("配置键按字面保留原型名称，不改变覆盖字典原型，独立入口缺值立即报错", () => {
    const parsed = parseStandaloneArgs(["--config", '__proto__:={"x":1}']);
    assert.equal(Object.getPrototypeOf(parsed.configOverrides), Object.prototype);
    assert.equal(Object.hasOwn(parsed.configOverrides, "__proto__"), true);
    assert.deepEqual(parsed.configOverrides["__proto__"], { x: 1 });
    assert.throws(() => parseStandaloneArgs(["--config"]), { code: "INVALID_ARGUMENT" });
    assert.throws(() => parseConfigOverrideAssignment('KEY:={"n":1e999}'), { code: "INVALID_ARGUMENT" });
  });

  it("重复指定同一键名时遵循 last-wins 语义", async () => {
    const res = await ws.runInproc([
      "run", "sample.greet", "--input", '{"name":"MY_KEY"}', "-c", "MY_KEY=first_str", "-c", "MY_KEY:=888", "--json",
    ]);

    assert.strictEqual(res.exitCode, 0, res.stderr.toString());
    const payload = JSON.parse(res.stdout.toString());
    assert.strictEqual(payload.data.value, 888);
  });

  it("KEY:=json 语法非法或非有限数时以退出码 2 报错，且不泄露敏感文本与不执行 Action", async () => {
    const sensitiveSecret = "p@ssword_SECRET_TOKEN_999";
    const resSyntax = await ws.runInproc([
      "run", "sample.greet", "--input", '{"name":"INVALID_CFG"}', "-c", `SECRET_CFG:=${sensitiveSecret}`,
    ]);

    assert.strictEqual(resSyntax.exitCode, 2);
    const stderrSyntax = resSyntax.stderr.toString();
    // 严禁包含密码原文
    assert.strictEqual(stderrSyntax.includes(sensitiveSecret), false);
    assert.ok(stderrSyntax.includes("SECRET_CFG"));

    for (const [key, assignment] of [
      ["NAN_CFG", "NAN_CFG:=NaN"],
      ["INF_CFG", "INF_CFG:=Infinity"],
    ]) {
      const res = await ws.runInproc([
        "run", "sample.greet", "--input", JSON.stringify({ name: key }), "-c", assignment,
      ]);
      assert.strictEqual(res.exitCode, 2);
    }
  });

  it("-c 指定模板通配键时被 assertConcreteConfigKey 拒绝，以参数错误 2 退出", async () => {
    const res = await ws.runInproc([
      "run", "sample.greet", "--input", '{"name":"tmpl"}', "-c", "provider.*.apiKey:=123",
    ]);

    assert.strictEqual(res.exitCode, 2);
    assert.ok(res.stderr.toString().includes("Concrete configuration key expected"));
  });

  it("独立运行解析器 standalone-help 同样支持 KEY=val 与 KEY:=json", () => {
    const parsed = parseStandaloneArgs([
      "--config",
      "STR_VAL=hello",
      "--config",
      'JSON_OBJ:={"nested":true}',
      "--config=NUM_VAL:=42",
      "run",
      "my.action",
    ]);

    assert.strictEqual(parsed.configOverrides.STR_VAL, "hello");
    assert.deepStrictEqual(parsed.configOverrides.JSON_OBJ, { nested: true });
    assert.strictEqual(parsed.configOverrides.NUM_VAL, 42);

    // 拒绝模板通配
    assert.throws(
      () => parseConfigOverrideAssignment("provider.*.token:=123"),
      /Concrete configuration key expected/
    );

    // 错误不携带敏感明文
    const secret = "SUPER_SECRET_123";
    try {
      parseConfigOverrideAssignment(`PASSWORD:=${secret}`);
      assert.fail("Should have thrown");
    } catch (err: any) {
      assert.strictEqual(err.message.includes(secret), false);
    }
  });

  it("临时覆盖在管理视图中来源标注为 override，未配置项不伪装", async (t) => {
    const { createPackageRuntime } = await import("@actiondock/core/package");
    const runtime = await createPackageRuntime({
      projectConfig: {
        id: "test.overrides",
        config: {
          OVERRIDE_VIEW_KEY: { type: "string" as const },
          PLAIN_DEFAULT_KEY: { type: "string" as const, default: "pd" },
        },
      },
      configOverrides: { OVERRIDE_VIEW_KEY: "cli-value" },
      inMemory: true,
    });
    t.after(() => runtime.close());

    const views = await runtime.listConfig();
    const overrideView = views.find((v) => v.key === "OVERRIDE_VIEW_KEY");
    assert.ok(overrideView);
    assert.strictEqual(overrideView.source, "override");
    assert.strictEqual(overrideView.configured, true);
    assert.strictEqual(overrideView.value, "cli-value");

    // 未配置且无默认值的项 source null，不得伪装为 default/package
    const runtime2 = await createPackageRuntime({
      projectConfig: { id: "test.overrides", config: { OVERRIDE_VIEW_KEY: { type: "string" as const } } },
      inMemory: true,
    });
    t.after(() => runtime2.close());
    const missView = await runtime2.getConfig("OVERRIDE_VIEW_KEY");
    assert.strictEqual(missView.source, null);
    assert.strictEqual(missView.configured, false);
  });
});
