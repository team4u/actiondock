import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createCliWorkspace, type CliWorkspace } from "./helpers/temp-workspace";

describe("CLI ad validate 本地相对依赖完整性校验", () => {
  let ws: CliWorkspace;

  before(() => {
    ws = createCliWorkspace({
      prefix: "actiondock-validate-deps-",
      linkNodeModules: true,
      init: { id: "test.validate-deps", name: "Validate Deps Package" },
    });
  });

  after(async () => {
    await ws.cleanup();
  });

  it("当 Action 引用未在 files 中声明的本地代码模块时 ad validate 报错阻断", () => {
    // 创建 src/helper.js
    const srcDir = join(ws.dir, "src");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(join(srcDir, "helper.js"), "export const calc = (x) => x * 2;\n");

    // 修改 actions/greet.ts 引入 ../src/helper.js
    writeFileSync(
      join(ws.dir, "actions", "greet.ts"),
      `import { defineAction } from "@actiondock/sdk";
import { calc } from "../src/helper.js";

export default defineAction(async () => {
  return { res: calc(21) };
});
`
    );

    // 执行 ad validate
    const res = ws.runSubprocess(["validate"]);
    assert.notStrictEqual(res.exitCode, 0);
    const output = res.stdout.toString() + "\n" + res.stderr.toString();
    assert.ok((output).includes("Action dependency integrity validation failed"));
    assert.ok((output).includes("src/helper.js"));
    assert.ok((output).includes("files"));

    // 在 actiondock.json 中声明 files 后，再次 validate 应成功
    const configPath = join(ws.dir, "actiondock.json");
    const raw = JSON.parse(readFileSync(configPath, "utf-8"));
    raw.files = ["src"];
    writeFileSync(configPath, JSON.stringify(raw, null, 2));

    const res2 = ws.runSubprocess(["validate"]);
    assert.strictEqual(res2.exitCode, 0);
  });
});
