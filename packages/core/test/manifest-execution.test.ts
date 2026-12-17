import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACTION_EXECUTION_POLICIES,
  ACTION_SESSION_ROLES,
  EXECUTION_SCHEMA_VERSION,
  MAX_MANIFEST_SCHEMA_VERSION,
  RESERVED_SESSION_INPUT_FIELD,
  loadManifest,
  loadManifestAsync,
  resolveExecutionPolicy,
  validateExecutionDeclarations,
  validateManifest,
  validateSessionDeclarations,
} from "../src/project/manifest";
import { loadProjectConfig, loadProjectConfigAsync } from "../src/project/loader";
import {
  ActionDockError,
  INVALID_JSON,
  MANIFEST_INVALID,
  PROJECT_CONFIG_NOT_FOUND,
  UNSUPPORTED_MANIFEST_SCHEMA,
} from "../src/errors";
import type { ActionDockManifest } from "../src/project/types";

/**
 * 第三版清单执行策略与会话契约：
 * - 包级与动作级 execution、动作级 session 仅在 schemaVersion 3 下可用，旧版与缺省版本携带新字段即拒绝；
 * - loadManifest 与 loadProjectConfig 两条读取入口（同步与异步）共用同一检查，错误定位到字段路径；
 * - 有效策略由单一求值函数给出（动作声明、包声明、direct）并附来源。
 */

const browserManifest: ActionDockManifest = {
  schemaVersion: 3,
  id: "test.browser",
  execution: "required",
  actions: {
    open: { entry: "actions/open.ts" },
    click: { entry: "actions/click.ts", execution: "required" },
    "parse-html": { entry: "actions/parse-html.ts", execution: "direct" },
  },
};

const sessionManifest: ActionDockManifest = {
  schemaVersion: 3,
  id: "test.session-browser",
  name: "Session Browser",
  version: "1.0.0",
  actions: {
    open: { entry: "actions/open.ts", execution: "required", session: "open" },
    click: {
      entry: "actions/click.ts",
      session: "use",
      inputSchema: { type: "object", properties: { selector: { type: "string" } } },
    },
    close: { entry: "actions/close.ts", session: "close", inputSchema: true },
  },
  execution: "required",
};

function writeManifest(dir: string, value: unknown): void {
  writeFileSync(join(dir, "actiondock.json"), JSON.stringify(value, null, 2), "utf-8");
}

function expectManifestError(code: string, pattern: RegExp) {
  return (err: unknown) => {
    assert.ok(err instanceof ActionDockError, `expected ActionDockError, received ${String(err)}`);
    assert.strictEqual(err.code, code);
    assert.match(err.message, pattern);
    return true;
  };
}

describe("Manifest v3 execution and session declarations", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "actiondock-manifest-execution-"));
    mkdirSync(join(tempDir, "actions"), { recursive: true });
    for (const name of ["open", "click", "parse-html", "query", "close"]) {
      writeFileSync(join(tempDir, "actions", `${name}.ts`), "export default {};", "utf-8");
    }
  });

  afterEach(() => {
    if (existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("声明枚举与版本常量对齐设计", () => {
    assert.deepStrictEqual([...ACTION_EXECUTION_POLICIES], ["direct", "prefer", "required"]);
    assert.deepStrictEqual([...ACTION_SESSION_ROLES], ["open", "use", "close"]);
    assert.strictEqual(EXECUTION_SCHEMA_VERSION, 3);
    assert.strictEqual(MAX_MANIFEST_SCHEMA_VERSION, 3);
    assert.strictEqual(RESERVED_SESSION_INPUT_FIELD, "sessionId");
  });

  it("第三版清单同步与异步读取均接受包级与动作级声明", async () => {
    writeManifest(tempDir, browserManifest);
    const sync = loadManifest(tempDir);
    assert.strictEqual(sync?.schemaVersion, 3);
    assert.strictEqual(sync?.execution, "required");
    assert.strictEqual(sync?.actions?.click.execution, "required");
    assert.strictEqual(sync?.actions?.["parse-html"].execution, "direct");

    const async = await loadManifestAsync(tempDir);
    assert.deepStrictEqual(async, sync);

    const validation = validateManifest(sync, { projectRoot: tempDir });
    assert.strictEqual(validation.valid, true, validation.errors?.join("; "));
    assert.strictEqual(validation.errors, undefined);
  });

  it("有效策略依次取动作声明、包声明与 direct，并附来源", () => {
    assert.deepStrictEqual(resolveExecutionPolicy(browserManifest, "click"), {
      execution: "required",
      source: "action",
    });
    assert.deepStrictEqual(resolveExecutionPolicy(browserManifest, "open"), {
      execution: "required",
      source: "package",
    });
    assert.deepStrictEqual(resolveExecutionPolicy(browserManifest, "parse-html"), {
      execution: "direct",
      source: "action",
    });

    const preferDefault: ActionDockManifest = {
      schemaVersion: 3,
      id: "test.prefer",
      execution: "prefer",
      actions: { query: { entry: "actions/query.ts" } },
    };
    assert.deepStrictEqual(resolveExecutionPolicy(preferDefault, "query"), {
      execution: "prefer",
      source: "package",
    });

    const noDeclaration: ActionDockManifest = {
      schemaVersion: 3,
      id: "test.plain",
      actions: { query: { entry: "actions/query.ts" } },
    };
    assert.deepStrictEqual(resolveExecutionPolicy(noDeclaration, "query"), {
      execution: "direct",
      source: "default",
    });
    assert.deepStrictEqual(resolveExecutionPolicy(noDeclaration, "not-declared"), {
      execution: "direct",
      source: "default",
    });
    assert.deepStrictEqual(resolveExecutionPolicy(null, "anything"), {
      execution: "direct",
      source: "default",
    });
  });

  it("旧版与缺省版本清单在两条读取入口保持原行为，有效策略为 direct", async () => {
    for (const schemaVersion of [undefined, 1, 2]) {
      const manifest: ActionDockManifest = {
        id: "test.legacy",
        name: "Legacy",
        version: "1.0.0",
        ...(schemaVersion !== undefined ? { schemaVersion } : {}),
        actions: { query: { entry: "actions/query.ts" } },
      };
      writeManifest(tempDir, manifest);
      const loaded = loadManifest(tempDir);
      assert.notStrictEqual(loaded, null);
      assert.strictEqual(loaded?.schemaVersion, schemaVersion);
      assert.strictEqual(validateManifest(loaded, { projectRoot: tempDir }).valid, true);
      assert.deepStrictEqual(loadProjectConfig(tempDir), loaded);
      assert.deepStrictEqual(await loadProjectConfigAsync(tempDir), loaded);
      for (const actionId of ["query"]) {
        assert.deepStrictEqual(resolveExecutionPolicy(loaded, actionId), {
          execution: "direct",
          source: "default",
        });
        assert.deepStrictEqual(
          resolveExecutionPolicy(await loadProjectConfigAsync(tempDir), actionId),
          resolveExecutionPolicy(loaded, actionId)
        );
      }
    }
  });

  it("两条读取入口共用校验：旧版与缺省版本携带 execution 即拒绝", async () => {
    for (const schemaVersion of [undefined, 1, 2]) {
      const versionFields = schemaVersion !== undefined ? { schemaVersion } : {};
      const rootOffender = { id: "test.legacy", ...versionFields, execution: "required", actions: {} };
      writeManifest(tempDir, rootOffender);
      const expectedRoot = new RegExp(
        `Manifest 'execution' requires schemaVersion 3 \\(received '${String(schemaVersion)}'\\)`
      );
      assert.throws(
        () => loadManifest(tempDir),
        expectManifestError(MANIFEST_INVALID, /Invalid manifest declarations in manifest at .*actiondock\.json/)
      );
      assert.throws(() => loadManifest(tempDir), expectManifestError(MANIFEST_INVALID, expectedRoot));
      await assert.rejects(() => loadManifestAsync(tempDir), expectManifestError(MANIFEST_INVALID, expectedRoot));
      assert.throws(
        () => loadProjectConfig(tempDir),
        expectManifestError(MANIFEST_INVALID, /Invalid manifest declarations in actiondock\.json at/)
      );
      assert.throws(() => loadProjectConfig(tempDir), expectManifestError(MANIFEST_INVALID, expectedRoot));
      await assert.rejects(() => loadProjectConfigAsync(tempDir), expectManifestError(MANIFEST_INVALID, expectedRoot));
      const rootValidation = validateManifest(rootOffender);
      assert.strictEqual(rootValidation.valid, false);
      assert.deepStrictEqual(rootValidation.errors, validateExecutionDeclarations(rootOffender));
      assert.match(rootValidation.errors![0], expectedRoot);

      const actionOffender = {
        id: "test.legacy",
        ...versionFields,
        actions: { query: { entry: "actions/query.ts", execution: "prefer" } },
      };
      writeManifest(tempDir, actionOffender);
      const expectedAction = new RegExp(
        `Manifest 'actions\\.query\\.execution' requires schemaVersion 3 \\(received '${String(schemaVersion)}'\\)`
      );
      assert.throws(() => loadManifest(tempDir), expectManifestError(MANIFEST_INVALID, expectedAction));
      await assert.rejects(() => loadManifestAsync(tempDir), expectManifestError(MANIFEST_INVALID, expectedAction));
      assert.throws(() => loadProjectConfig(tempDir), expectManifestError(MANIFEST_INVALID, expectedAction));
      await assert.rejects(() => loadProjectConfigAsync(tempDir), expectManifestError(MANIFEST_INVALID, expectedAction));
      const actionValidation = validateManifest(actionOffender);
      assert.strictEqual(actionValidation.valid, false);
      assert.match(actionValidation.errors![0], expectedAction);
    }
  });

  it("非法枚举、空值与错误类型在两条读取入口均被拒绝并定位到字段路径", async () => {
    const cases: Array<{ value: unknown; path: string }> = [
      { value: "shared", path: "execution" },
      { value: "", path: "execution" },
      { value: null, path: "execution" },
      { value: 1, path: "execution" },
      { value: true, path: "execution" },
      { value: { policy: "required" }, path: "execution" },
    ];
    for (const testCase of cases) {
      const manifest = { schemaVersion: 3, id: "test.invalid", execution: testCase.value, actions: {} };
      writeManifest(tempDir, manifest);
      const expected = new RegExp(
        `Manifest '${testCase.path}' must be one of 'direct', 'prefer', 'required' \\(received '.*'\\)`
      );
      assert.throws(() => loadManifest(tempDir), expectManifestError(MANIFEST_INVALID, expected));
      await assert.rejects(() => loadManifestAsync(tempDir), expectManifestError(MANIFEST_INVALID, expected));
      assert.throws(
        () => loadProjectConfig(tempDir),
        expectManifestError(MANIFEST_INVALID, expected),
        `root execution value ${JSON.stringify(testCase.value)} should be rejected by loadProjectConfig`
      );
      await assert.rejects(
        () => loadProjectConfigAsync(tempDir),
        expectManifestError(MANIFEST_INVALID, expected)
      );
      const validation = validateManifest(manifest);
      assert.strictEqual(validation.valid, false);
      assert.match(validation.errors![0], expected);
      assert.deepStrictEqual(validateExecutionDeclarations(manifest), validation.errors);
    }

    const actionManifest = {
      schemaVersion: 3,
      id: "test.invalid",
      actions: { query: { entry: "actions/query.ts", execution: "sometimes" } },
    };
    writeManifest(tempDir, actionManifest);
    const expectedAction = /Manifest 'actions\.query\.execution' must be one of/;
    assert.throws(() => loadManifest(tempDir), expectManifestError(MANIFEST_INVALID, expectedAction));
    assert.throws(() => loadProjectConfig(tempDir), expectManifestError(MANIFEST_INVALID, expectedAction));
    await assert.rejects(() => loadProjectConfigAsync(tempDir), expectManifestError(MANIFEST_INVALID, expectedAction));
    const actionValidation = validateManifest(actionManifest);
    assert.strictEqual(actionValidation.valid, false);
    assert.strictEqual(actionValidation.errors?.length, 1);
    assert.match(actionValidation.errors![0], /'actions\.query\.execution'/);
  });

  it("超过支持版本的清单在两条读取入口均按不支持版本拒绝", async () => {
    writeManifest(tempDir, { schemaVersion: MAX_MANIFEST_SCHEMA_VERSION + 1, id: "test.future", actions: {} });
    const expected = new RegExp(
      `Unsupported manifest schemaVersion in .*: received '${MAX_MANIFEST_SCHEMA_VERSION + 1}', supported versions are 1 to 3`
    );
    assert.throws(() => loadManifest(tempDir), expectManifestError(UNSUPPORTED_MANIFEST_SCHEMA, expected));
    await assert.rejects(() => loadManifestAsync(tempDir), expectManifestError(UNSUPPORTED_MANIFEST_SCHEMA, expected));
    assert.throws(() => loadProjectConfig(tempDir), expectManifestError(UNSUPPORTED_MANIFEST_SCHEMA, expected));
    await assert.rejects(
      () => loadProjectConfigAsync(tempDir),
      expectManifestError(UNSUPPORTED_MANIFEST_SCHEMA, expected)
    );
    const validation = validateManifest({ schemaVersion: MAX_MANIFEST_SCHEMA_VERSION + 1, id: "x" });
    assert.strictEqual(validation.valid, false);
    assert.match(validation.errors![0], /Manifest 'schemaVersion' is unsupported: received/);
  });

  it("两条读取入口各自保留缺文件与损坏 JSON 的原有错误语义", async () => {
    const missingDir = join(tempDir, "missing");
    assert.strictEqual(loadManifest(missingDir), null);
    assert.strictEqual(await loadManifestAsync(missingDir), null);
    assert.throws(
      () => loadProjectConfig(missingDir),
      expectManifestError(PROJECT_CONFIG_NOT_FOUND, /actiondock\.json not found/)
    );
    await assert.rejects(
      () => loadProjectConfigAsync(missingDir),
      expectManifestCodeOnly(PROJECT_CONFIG_NOT_FOUND)
    );

    writeFileSync(join(tempDir, "actiondock.json"), "{ invalid json", "utf-8");
    assert.throws(() => loadManifest(tempDir), (err: unknown) => {
      assert.ok(err instanceof ActionDockError);
      assert.strictEqual(err.code, "MANIFEST_CORRUPTED");
      return true;
    });
    assert.throws(() => loadProjectConfig(tempDir), expectManifestCodeOnly(INVALID_JSON));
    await assert.rejects(() => loadProjectConfigAsync(tempDir), expectManifestCodeOnly(INVALID_JSON));
  });

  it("第三版会话声明随两条读取入口接受，有效策略保持 required", async () => {
    writeManifest(tempDir, sessionManifest);
    const sync = loadManifest(tempDir);
    assert.strictEqual(sync?.actions?.open.session, "open");
    assert.strictEqual(sync?.actions?.click.session, "use");
    assert.strictEqual(sync?.actions?.close.session, "close");
    assert.deepStrictEqual(await loadManifestAsync(tempDir), sync);
    assert.deepStrictEqual(loadProjectConfig(tempDir), sync);
    assert.deepStrictEqual(await loadProjectConfigAsync(tempDir), sync);
    const validation = validateManifest(sync, { projectRoot: tempDir });
    assert.strictEqual(validation.valid, true, validation.errors?.join("; "));
    assert.deepStrictEqual(validateSessionDeclarations(sync), []);
    assert.deepStrictEqual(resolveExecutionPolicy(sync, "click"), { execution: "required", source: "package" });
    assert.deepStrictEqual(resolveExecutionPolicy(sync, "open"), { execution: "required", source: "action" });
  });

  it("非法会话角色、旧版携带会话字段均在两条读取入口被拒绝", async () => {
    const invalidRole = {
      schemaVersion: 3,
      id: "test.session-invalid",
      execution: "required",
      actions: { click: { entry: "actions/click.ts", session: "resume" } },
    };
    writeManifest(tempDir, invalidRole);
    const expectedRole = /Manifest 'actions\.click\.session' must be one of 'open', 'use', 'close' \(received 'resume'\)/;
    assert.throws(() => loadManifest(tempDir), expectManifestError(MANIFEST_INVALID, expectedRole));
    await assert.rejects(() => loadManifestAsync(tempDir), expectManifestError(MANIFEST_INVALID, expectedRole));
    assert.throws(() => loadProjectConfig(tempDir), expectManifestError(MANIFEST_INVALID, expectedRole));
    await assert.rejects(() => loadProjectConfigAsync(tempDir), expectManifestError(MANIFEST_INVALID, expectedRole));
    assert.deepStrictEqual(validateSessionDeclarations(invalidRole), validateManifest(invalidRole).errors);

    const nullRole = { schemaVersion: 3, id: "test.session-invalid", execution: "required", actions: { click: { entry: "actions/click.ts", session: null } } };
    assert.match(validateSessionDeclarations(nullRole)[0], /must be one of/);

    for (const schemaVersion of [undefined, 2]) {
      const legacy = {
        id: "test.session-legacy",
        ...(schemaVersion !== undefined ? { schemaVersion } : {}),
        actions: { click: { entry: "actions/click.ts", session: "close" } },
      };
      writeManifest(tempDir, legacy);
      const expectedVersion = new RegExp(
        `Manifest 'actions\\.click\\.session' requires schemaVersion 3 \\(received '${String(schemaVersion)}'\\)`
      );
      assert.throws(() => loadManifest(tempDir), expectManifestError(MANIFEST_INVALID, expectedVersion));
      await assert.rejects(() => loadManifestAsync(tempDir), expectManifestError(MANIFEST_INVALID, expectedVersion));
      assert.throws(() => loadProjectConfig(tempDir), expectManifestError(MANIFEST_INVALID, expectedVersion));
      await assert.rejects(
        () => loadProjectConfigAsync(tempDir),
        expectManifestError(MANIFEST_INVALID, expectedVersion)
      );
      assert.strictEqual(validateManifest(legacy).valid, false);
      assert.match(validateSessionDeclarations(legacy)[0], expectedVersion);
    }
  });

  it("声明会话角色但有效 execution 不是 required 时拒绝并指明来源", async () => {
    const cases: Array<{
      manifest: ActionDockManifest;
      expected: RegExp;
    }> = [
      {
        manifest: {
          schemaVersion: 3,
          id: "test.session-direct",
          execution: "required",
          actions: { click: { entry: "actions/click.ts", execution: "direct", session: "use" } },
        },
        expected: /'actions\.click\.session' requires execution 'required' but the effective execution is 'direct' \(declared on the action\)/,
      },
      {
        manifest: {
          schemaVersion: 3,
          id: "test.session-prefer",
          execution: "prefer",
          actions: { click: { entry: "actions/click.ts", session: "close" } },
        },
        expected: /effective execution is 'prefer' \(declared on the package\)/,
      },
      {
        manifest: {
          schemaVersion: 3,
          id: "test.session-default",
          actions: { open: { entry: "actions/open.ts", session: "open" } },
        },
        expected: /effective execution is 'direct' \(no declaration\)/,
      },
    ];
    for (const testCase of cases) {
      writeManifest(tempDir, testCase.manifest);
      assert.throws(() => loadManifest(tempDir), expectManifestError(MANIFEST_INVALID, testCase.expected));
      await assert.rejects(() => loadManifestAsync(tempDir), expectManifestError(MANIFEST_INVALID, testCase.expected));
      assert.throws(() => loadProjectConfig(tempDir), expectManifestError(MANIFEST_INVALID, testCase.expected));
      await assert.rejects(
        () => loadProjectConfigAsync(tempDir),
        expectManifestError(MANIFEST_INVALID, testCase.expected)
      );
      assert.strictEqual(validateManifest(testCase.manifest).valid, false);
      assert.match(validateSessionDeclarations(testCase.manifest)[0], testCase.expected);
    }
  });

  it("use 与 close 的业务 inputSchema 占用根 sessionId 时给出明确诊断", async () => {
    const reservedByProperties = {
      schemaVersion: 3,
      id: "test.session-reserved",
      execution: "required",
      actions: {
        click: {
          entry: "actions/click.ts",
          session: "use",
          inputSchema: { type: "object", properties: { sessionId: { type: "string" } }, required: ["sessionId"] },
        },
      },
    };
    const expected = new RegExp(
      `Manifest 'actions\\.click\\.inputSchema' must not declare root property '${RESERVED_SESSION_INPUT_FIELD}'`
    );
    writeManifest(tempDir, reservedByProperties);
    assert.throws(() => loadManifest(tempDir), expectManifestError(MANIFEST_INVALID, expected));
    await assert.rejects(() => loadManifestAsync(tempDir), expectManifestError(MANIFEST_INVALID, expected));
    assert.throws(() => loadProjectConfig(tempDir), expectManifestError(MANIFEST_INVALID, expected));
    await assert.rejects(() => loadProjectConfigAsync(tempDir), expectManifestError(MANIFEST_INVALID, expected));
    assert.strictEqual(validateManifest(reservedByProperties).valid, false);
    assert.match(validateSessionDeclarations(reservedByProperties)[0], expected);

    const reservedByRequiredOnly = {
      schemaVersion: 3,
      id: "test.session-reserved",
      execution: "required",
      actions: {
        close: { entry: "actions/close.ts", session: "close", inputSchema: { type: "object", required: ["sessionId"] } },
      },
    };
    writeManifest(tempDir, reservedByRequiredOnly);
    const expectedClose = /Manifest 'actions\.close\.inputSchema' must not declare root property 'sessionId'/;
    assert.throws(() => loadProjectConfig(tempDir), expectManifestError(MANIFEST_INVALID, expectedClose));
    await assert.rejects(() => loadProjectConfigAsync(tempDir), expectManifestError(MANIFEST_INVALID, expectedClose));

    // 仅 open 不接收 --session：嵌套属性、其他字段名与布尔 Schema 均不视为占用
    const accepted: ActionDockManifest = {
      schemaVersion: 3,
      id: "test.session-reserved-ok",
      execution: "required",
      actions: {
        open: {
          entry: "actions/open.ts",
          session: "open",
          inputSchema: { type: "object", properties: { sessionId: { type: "string" } } },
        },
        click: {
          entry: "actions/click.ts",
          session: "use",
          inputSchema: {
            type: "object",
            properties: { target: { type: "object", properties: { sessionId: { type: "string" } } } },
          },
        },
      },
    };
    writeManifest(tempDir, accepted);
    assert.strictEqual(loadManifest(tempDir)?.actions?.click.session, "use");
    assert.strictEqual((await loadProjectConfigAsync(tempDir)).actions?.click.session, "use");
    assert.deepStrictEqual(validateSessionDeclarations(accepted), []);
  });

  it("多条非法声明逐条报告且不互相掩盖", () => {
    const manifest = {
      schemaVersion: 2,
      id: "test.multi",
      execution: "required",
      actions: {
        query: { entry: "actions/query.ts", execution: "prefer" },
        open: { entry: "actions/open.ts", execution: "direct" },
      },
    };
    const errors = validateExecutionDeclarations(manifest);
    assert.strictEqual(errors.length, 3);
    assert.match(errors[0], /'execution'/);
    assert.match(errors[1], /'actions\.query\.execution'/);
    assert.match(errors[2], /'actions\.open\.execution'/);
  });

  it("求值函数对未校验清单中的非法声明显式报错，不静默回落为 direct", () => {
    assert.throws(
      () => resolveExecutionPolicy({ schemaVersion: 3, execution: "shared" as any, actions: {} }, "query"),
      expectManifestError(MANIFEST_INVALID, /Manifest 'execution' must be one of/)
    );
    assert.throws(
      () =>
        resolveExecutionPolicy(
          { schemaVersion: 2, actions: { query: { entry: "actions/query.ts", execution: "required" as any } } },
          "query"
        ),
      /Manifest 'actions\.query\.execution' requires schemaVersion 3 \(received '2'\)/
    );
  });
});

function expectManifestCodeOnly(code: string) {
  return (err: unknown) => {
    assert.ok(err instanceof ActionDockError, `expected ActionDockError, received ${String(err)}`);
    assert.strictEqual(err.code, code);
    return true;
  };
}
