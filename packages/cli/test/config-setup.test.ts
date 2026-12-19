import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, it } from "node:test";
import { resolveDatabasePath } from "@actiondock/core/package";
import { Command } from "commander";
import { registerConfigSetupCommand } from "../src/commands/config/setup";
import { SigintError } from "../src/errors";
import { promptBrowserConfig } from "../src/services/browser-secret-input";
import type { CliContext } from "../src/types";
import { runCliAsync } from "./helpers/run-cli";

const packageId = "config.setup.test";

describe("ad config setup", () => {
  let dir: string;
  let home: string;
  let root: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "actiondock-config-setup-"));
    home = join(dir, "home");
    root = join(dir, "package");
    mkdirSync(home);
    mkdirSync(root);
    dbPath = resolveDatabasePath(packageId, { customHome: home });
    writeFileSync(join(root, "actiondock.json"), JSON.stringify({
      specVersion: 2, id: packageId, name: "Setup fixture", version: "1.0.0", actions: {},
      config: {
        DB_USERNAME: { type: "string", required: true },
        DB_PASSWORD: { type: "string", required: true, secret: true, schema: { type: "string", minLength: 8 } },
        DB_PORT: { type: "number", required: true, default: 3306, schema: { type: "integer", minimum: 1 } },
        DB_SSL: { type: "boolean" },
        DB_RULES: { type: "array" },
        "SERVICE_*": { type: "object", schema: { type: "object", properties: { pin: { type: "string", secret: true } } } },
      },
    }));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = (args: string[], stdin: string) => runCliAsync(
    ["config", "setup", "-P", root, ...args], root,
    { ACTIONDOCK_HOME: home, ACTIONDOCK_PROFILE: undefined, ACTIONDOCK_SERVER_URL: undefined }, stdin
  );
  function stored() {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return Object.fromEntries(db.prepare("SELECT key, value_json FROM config ORDER BY key").all()
        .map(({ key, value_json }) => [key, value_json]));
    } finally { db.close(); }
  }
  function execute(args: string[], context?: Partial<CliContext>, prompt?: typeof promptBrowserConfig) {
    const program = new Command().exitOverride();
    registerConfigSetupCommand(program.command("config"), {
      customHome: home, stdout: () => {}, stderr: () => {}, ...context,
    }, prompt);
    return program.parseAsync(["config", "setup", "-P", root, ...args], { from: "user" });
  }

  it("从标准输入获取键名和类型，失败时保留每个旧值", async () => {
    const success = await run(["--stdin"], JSON.stringify({
      DB_USERNAME: "alice", DB_PASSWORD: "old-secret", DB_PORT: 5432, DB_SSL: false, DB_RULES: [], SERVICE_ONE: { pin: "1234" },
    }));
    assert.equal(success.exitCode, 0, success.stderr.toString());
    const before = stored();
    assert.equal(before.DB_PORT, "5432");
    assert.equal(before.DB_SSL, "false");
    assert.equal(before.DB_RULES, "[]");
    assert.match(String(before.DB_PASSWORD), /^adenc:v1:/);
    assert.match(String(before.SERVICE_ONE), /^adenc:v1:/);
    const failure = await run(["--stdin"], '{"DB_USERNAME":"bob","DB_PASSWORD":"short"}');
    assert.equal(failure.exitCode, 2);
    assert.match(failure.stderr.toString(), /DB_PASSWORD/);
    assert.doesNotMatch(failure.stderr.toString(), /short/);
    assert.deepEqual(stored(), before);
    const duplicate = await run(["--stdin"], '{"DB_USERNAME":"bob","DB_USERNAM\\u0045":"charlie"}');
    assert.equal(duplicate.exitCode, 2);
    assert.match(duplicate.stderr.toString(), /duplicate/i);
    const mixed = await run(["DB_USERNAME", "--stdin"], '{"DB_USERNAME":"bob"}');
    assert.equal(mixed.exitCode, 2);
    assert.deepEqual(stored(), before);
  });

  it("按命令顺序交互，保留已有密码并在取消时放弃整批", async () => {
    const initial = await run(["--stdin"], '{"DB_USERNAME":"alice","DB_PASSWORD":"old-secret"}');
    assert.equal(initial.exitCode, 0, initial.stderr.toString());
    const before = stored();
    const requested: { key: string; secret: boolean }[] = [];
    await execute(["DB_USERNAME", "DB_PASSWORD"], {
      promptInput: async (label, options) => {
        const key = label.includes("DB_USERNAME") ? "DB_USERNAME" : "DB_PASSWORD";
        requested.push({ key, secret: Boolean(options?.secret) });
        return key === "DB_USERNAME" ? "false" : "";
      },
    });
    assert.deepEqual(requested, [{ key: "DB_USERNAME", secret: false }, { key: "DB_PASSWORD", secret: true }]);
    assert.equal(stored().DB_USERNAME, '"false"');
    assert.equal(stored().DB_PASSWORD, before.DB_PASSWORD);
    await assert.rejects(execute(["DB_USERNAME", "DB_PASSWORD"], {
      promptInput: async (label) => {
        if (label.includes("DB_PASSWORD")) throw new SigintError("Cancelled");
        return "charlie";
      },
    }), SigintError);
    assert.equal(stored().DB_USERNAME, '"false"');
  });

  it("全局批量写入使用全局库，拒绝远端而不消费输入", async () => {
    const env = { ACTIONDOCK_HOME: home, ACTIONDOCK_PROFILE: undefined, ACTIONDOCK_SERVER_URL: undefined };
    const result = await runCliAsync(["config", "setup", "--global", "--stdin"], root, env,
      '{"DB_USERNAME":"global-user","DB_PASSWORD":"global-secret"}');
    assert.equal(result.exitCode, 0, result.stderr.toString());
    const global = new DatabaseSync(join(home, ".actiondock", "global.db"), { readOnly: true });
    try {
      const row = global.prepare("SELECT value_json FROM config WHERE key = ?");
      assert.equal(row.get("DB_USERNAME")?.value_json, '"global-user"');
      assert.match(String(row.get("DB_PASSWORD")?.value_json), /^adenc:v1:/);
    } finally { global.close(); }
    let opened = false;
    await execute(["--missing", "--browser"], undefined, async () => { opened = true; });
    assert.equal(opened, false);
    const remote = await runCliAsync(["config", "setup", "--global", "--stdin"], root,
      { ...env, ACTIONDOCK_SERVER_URL: "https://example.invalid" }, "invalid-json");
    assert.equal(remote.exitCode, 2);
    assert.match(remote.stderr.toString(), /only supported for local/);
  });

  it("发现缺失的必填项，排除默认值、可选项及模板", async () => {
    const opened: string[][] = [];
    await execute(["--missing", "--browser"], undefined, async ({ fields, onSubmit }) => {
      opened.push(fields.map(({ key }) => key));
      assert.ok(fields.every(({ required }) => required));
      await onSubmit({ DB_USERNAME: "alice", DB_PASSWORD: "new-secret" });
    });
    assert.deepEqual(opened, [["DB_USERNAME", "DB_PASSWORD"]]);
    assert.equal(stored().DB_PORT, undefined);
    await execute(["--missing", "--browser"], undefined, async () => assert.fail("Unexpected browser session"));
    await execute(["--browser"], undefined, async ({ fields, onSubmit }) => {
      assert.equal(fields.find(({ key }) => key === "DB_PORT")?.source, "default");
      const password = fields.find(({ key }) => key === "DB_PASSWORD");
      assert.equal(password?.configured, true);
      assert.equal(password?.secret, true);
      assert.equal(password?.value, undefined);
      assert.ok(!fields.some(({ key }) => key.includes("*")));
      await onSubmit({ DB_SSL: true });
    });
    assert.equal(stored().DB_SSL, "true");
    await execute(["SERVICE_ONE", "--browser"], undefined, async ({ fields, onSubmit }) => {
      assert.equal(fields[0]?.schema?.properties?.pin.secret, true);
      assert.equal(fields[0]?.value, undefined);
      await onSubmit({ SERVICE_ONE: { pin: "1234" } });
    });
    assert.match(String(stored().SERVICE_ONE), /^adenc:v1:/);
  });
});
