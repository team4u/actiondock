import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACTION_EXECUTION_POLICIES,
  EXECUTION_SCHEMA_VERSION,
  MAX_MANIFEST_SCHEMA_VERSION,
  loadManifest,
  loadManifestAsync,
  resolveExecutionPolicy,
  validateExecutionDeclarations,
  validateManifest,
} from "../src/project/manifest";
import { ActionDockError, MANIFEST_INVALID, UNSUPPORTED_MANIFEST_SCHEMA } from "../src/errors";
import type { ActionDockManifest } from "../src/project/types";

/**
 * 第三版清单执行策略契约：
 * - 包级与动作级 execution 仅在 schemaVersion 3 下可用，旧版与缺省版本携带新字段即拒绝；
 * - 读取与 validate 共用同一检查，错误定位到字段路径；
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

function writeManifest(dir: string, value: unknown): void {
  writeFileSync(join(dir, "actiondock.json"), JSON.stringify(value, null, 2), "utf-8");
}

describe("Manifest v3 execution declarations", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "actiondock-manifest-execution-"));
    mkdirSync(join(tempDir, "actions"), { recursive: true });
    for (const name of ["open", "click", "parse-html", "query"]) {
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
    assert.strictEqual(EXECUTION_SCHEMA_VERSION, 3);
    assert.strictEqual(MAX_MANIFEST_SCHEMA_VERSION, 3);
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

  it("旧版与缺省版本清单保持原行为，有效策略为 direct", () => {
    for (const schemaVersion of [undefined, 1, 2]) {
      const manifest: ActionDockManifest = {
        id: "test.legacy",
        ...(schemaVersion !== undefined ? { schemaVersion } : {}),
        actions: { query: { entry: "actions/query.ts" } },
      };
      writeManifest(tempDir, manifest);
      const loaded = loadManifest(tempDir);
      assert.notStrictEqual(loaded, null);
      assert.strictEqual(loaded?.schemaVersion, schemaVersion);
      assert.strictEqual(validateManifest(loaded, { projectRoot: tempDir }).valid, true);
      assert.deepStrictEqual(resolveExecutionPolicy(loaded, "query"), {
        execution: "direct",
        source: "default",
      });
    }
  });

  it("旧版与缺省版本携带 execution 字段时读取与 validate 共用检查并拒绝", async () => {
    for (const schemaVersion of [undefined, 1, 2]) {
      const versionFields = schemaVersion !== undefined ? { schemaVersion } : {};
      const rootOffender = { id: "test.legacy", ...versionFields, execution: "required", actions: {} };
      writeManifest(tempDir, rootOffender);
      const expectedRoot = new RegExp(
        `Manifest 'execution' requires schemaVersion 3 \\(received '${String(schemaVersion)}'\\)`
      );
      assert.throws(() => loadManifest(tempDir), (err: unknown) => {
        assert.ok(err instanceof ActionDockError);
        assert.strictEqual(err.code, MANIFEST_INVALID);
        assert.match(err.message, /Invalid manifest in .*actiondock\.json/);
        assert.match(err.message, expectedRoot);
        return true;
      });
      await assert.rejects(() => loadManifestAsync(tempDir), (err: unknown) => {
        assert.ok(err instanceof ActionDockError);
        assert.strictEqual(err.code, MANIFEST_INVALID);
        assert.match(err.message, expectedRoot);
        return true;
      });
      const rootValidation = validateManifest(rootOffender);
      assert.strictEqual(rootValidation.valid, false);
      assert.strictEqual(rootValidation.errors?.length, 1);
      assert.match(rootValidation.errors![0], expectedRoot);

      const actionOffender = {
        id: "test.legacy",
        ...versionFields,
        actions: { query: { entry: "actions/query.ts", execution: "prefer" } },
      };
      writeManifest(tempDir, actionOffender);
      const expectedAction = new RegExp(
        `Manifest 'actions\\.query\\.execution' requires schemaVersion 3 \\(received '${String(
          schemaVersion
        )}'\\)`
      );
      assert.throws(() => loadManifest(tempDir), (err: unknown) => {
        assert.ok(err instanceof ActionDockError);
        assert.strictEqual(err.code, MANIFEST_INVALID);
        assert.match(err.message, expectedAction);
        return true;
      });
      const actionValidation = validateManifest(actionOffender);
      assert.strictEqual(actionValidation.valid, false);
      assert.match(actionValidation.errors![0], expectedAction);
    }
  });

  it("非法枚举、空值与错误类型均被拒绝并定位到字段路径", () => {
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
      assert.throws(
        () => loadManifest(tempDir),
        (err: unknown) => {
          assert.ok(err instanceof ActionDockError);
          assert.strictEqual(err.code, MANIFEST_INVALID);
          assert.match(err.message, expected);
          return true;
        },
        `root execution value ${JSON.stringify(testCase.value)} should be rejected`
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
    assert.throws(() => loadManifest(tempDir), /Manifest 'actions\.query\.execution' must be one of/);
    const actionValidation = validateManifest(actionManifest);
    assert.strictEqual(actionValidation.valid, false);
    assert.strictEqual(actionValidation.errors?.length, 1);
    assert.match(actionValidation.errors![0], /'actions\.query\.execution'/);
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

  it("超过支持版本的清单仍按不支持版本拒绝", () => {
    writeManifest(tempDir, { schemaVersion: MAX_MANIFEST_SCHEMA_VERSION + 1, id: "test.future", actions: {} });
    assert.throws(() => loadManifest(tempDir), (err: unknown) => {
      assert.ok(err instanceof ActionDockError);
      assert.strictEqual(err.code, UNSUPPORTED_MANIFEST_SCHEMA);
      assert.match(err.message, /supported versions are 1 to 3/);
      return true;
    });
    const validation = validateManifest({ schemaVersion: MAX_MANIFEST_SCHEMA_VERSION + 1, id: "x" });
    assert.strictEqual(validation.valid, false);
    assert.match(validation.errors![0], /Unsupported manifest schemaVersion/);
  });

  it("求值函数对未校验清单中的非法声明显式报错，不静默回落为 direct", () => {
    assert.throws(
      () => resolveExecutionPolicy({ schemaVersion: 3, execution: "shared" as any, actions: {} }, "query"),
      (err: unknown) => {
        assert.ok(err instanceof ActionDockError);
        assert.strictEqual(err.code, MANIFEST_INVALID);
        assert.match(err.message, /Manifest 'execution' must be one of/);
        return true;
      }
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
