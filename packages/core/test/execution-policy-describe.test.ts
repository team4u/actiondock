import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { defineAction, type ProcessAPI } from "@actiondock/sdk";
import { ActionDockError, MANIFEST_INVALID, PROTOCOL_UNSUPPORTED } from "../src/errors";
import { createActionDockHost } from "../src/host/host";
import { buildActionDescribePayload, formatActionDetail } from "../src/input/describe";
import type { ModuleLoader } from "../src/platform/module-loader";
import { createNodePlatform } from "../src/platform/node";
import type { RuntimePlatform } from "../src/platform/types";
import { DefaultPackageRuntime } from "../src/package/runtime";
import { buildStaticActionMap, readRemoteActionMetadata } from "../src/package/static-index";
import type { ActionSpec } from "../src/package/types";
import type { ProjectConfig } from "../src/project/types";
import {
  buildUpstreamSnapshot,
  createUpstreamPackageRuntime,
  resolveUpstreamEntry,
  type UpstreamMcpConnector,
} from "../src/upstream";

/**
 * 第二阶段执行策略与会话角色元数据的发现与描述：
 * - 包目录中的 ActionSpec 与 ActionSummary 携带按清单求值的有效 execution 与 executionSource，以及动作项声明的 session；
 * - 旧清单、内存注入动作与外部虚拟包回落 direct / default 且不带 session，非法声明显式报 MANIFEST_INVALID；
 * - 静态发现不导入动作模块、不创建存储与模块加载器；
 * - describe 载荷与人类输出展示有效策略、来源与会话角色。
 */

function pick(spec: Pick<ActionSpec, "execution" | "executionSource" | "session">) {
  return Object.fromEntries(
    Object.entries({ execution: spec.execution, executionSource: spec.executionSource, session: spec.session }).filter(
      (([, value]) => value !== undefined) as (entry: [string, unknown]) => boolean
    )
  );
}

describe("执行策略元数据的静态发现", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "actiondock-execution-policy-"));
  });

  afterEach(() => {
    if (existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  const browserManifest: ProjectConfig = {
    schemaVersion: 3,
    id: "test.browser",
    name: "Browser",
    version: "1.1.0",
    execution: "required",
    actions: {
      open: { entry: "actions/open.ts", session: "open" },
      click: { entry: "actions/click.ts", execution: "required", session: "use" },
      close: { entry: "actions/close.ts", session: "close" },
      "parse-html": { entry: "actions/parse-html.ts", execution: "direct" },
      fetch: { entry: "actions/fetch.ts", execution: "prefer" },
    },
  };

  it("第三版清单：动作声明、包声明与缺省值依次生效并标注来源", async () => {
    const runtime = new DefaultPackageRuntime({
      packageRoot: tempDir,
      projectConfig: browserManifest,
      recoverOrphans: false,
    });

    const summaries = await runtime.listActions();
    const byId = new Map(summaries.map((s) => [s.id, s]));
    assert.deepStrictEqual(
      Object.fromEntries([...byId].map(([id, s]) => [id, pick(s as ActionSpec)])),
      {
        open: { execution: "required", executionSource: "package", session: "open" },
        click: { execution: "required", executionSource: "action", session: "use" },
        close: { execution: "required", executionSource: "package", session: "close" },
        "parse-html": { execution: "direct", executionSource: "action" },
        fetch: { execution: "prefer", executionSource: "action" },
      }
    );

    assert.deepStrictEqual(pick(await runtime.describeAction("open")), {
      execution: "required",
      executionSource: "package",
      session: "open",
    });
    assert.deepStrictEqual(pick(await runtime.describeAction("test.browser/click")), {
      execution: "required",
      executionSource: "action",
      session: "use",
    });
    assert.strictEqual((await runtime.describeAction("close")).session, "close");
    assert.deepStrictEqual(pick(await runtime.describeAction("parse-html")), {
      execution: "direct",
      executionSource: "action",
    });

    await runtime.close();
  });

  it("旧版与缺省版本清单保持 direct / default，内存注入动作继承包级声明", async () => {
    const legacy = new DefaultPackageRuntime({
      projectConfig: {
        id: "test.legacy",
        name: "Legacy",
        version: "1.0.0",
        schemaVersion: 2,
        actions: { convert: { entry: "actions/convert.ts" } },
      },
      actions: { extra: defineAction({ run: () => "ok" }) },
      recoverOrphans: false,
    });
    assert.deepStrictEqual(pick(await legacy.describeAction("convert")), {
      execution: "direct",
      executionSource: "default",
    });
    assert.deepStrictEqual(pick(await legacy.describeAction("extra")), {
      execution: "direct",
      executionSource: "default",
    });
    assert.deepStrictEqual(
      (await legacy.listActions()).map((s) => pick(s as ActionSpec)),
      [
        { execution: "direct", executionSource: "default" },
        { execution: "direct", executionSource: "default" },
      ]
    );
    await legacy.close();

    const undeclared = new DefaultPackageRuntime({
      projectConfig: { id: "test.undeclared", name: "Undeclared", version: "1.0.0" },
      actions: { ping: defineAction({ run: () => "pong" }) },
      recoverOrphans: false,
    });
    assert.deepStrictEqual(pick(await undeclared.describeAction("ping")), {
      execution: "direct",
      executionSource: "default",
    });
    await undeclared.close();

    const preferPackage = new DefaultPackageRuntime({
      projectConfig: {
        schemaVersion: 3,
        id: "test.prefer-package",
        name: "Prefer",
        version: "1.0.0",
        execution: "prefer",
        actions: { query: { entry: "actions/query.ts" } },
      },
      actions: { injected: defineAction({ run: () => "ok" }) },
      recoverOrphans: false,
    });
    assert.deepStrictEqual(pick(await preferPackage.describeAction("query")), {
      execution: "prefer",
      executionSource: "package",
    });
    assert.deepStrictEqual(pick(await preferPackage.describeAction("injected")), {
      execution: "prefer",
      executionSource: "package",
    });
    await preferPackage.close();

    // 会话角色只来自动作项声明：内存实现覆盖已声明动作时保留原值，未声明的动作不带该字段
    const sessionPackage = new DefaultPackageRuntime({
      projectConfig: {
        schemaVersion: 3,
        id: "test.session-package",
        name: "Session",
        version: "1.0.0",
        actions: { open: { entry: "actions/open.ts", session: "open" } },
      },
      actions: { open: defineAction({ run: () => "ok" }), extra: defineAction({ run: () => "ok" }) },
      recoverOrphans: false,
    });
    assert.deepStrictEqual(pick(await sessionPackage.describeAction("open")), {
      execution: "direct",
      executionSource: "default",
      session: "open",
    });
    assert.deepStrictEqual(pick(await sessionPackage.describeAction("extra")), {
      execution: "direct",
      executionSource: "default",
    });
    await sessionPackage.close();
  });

  it("已声明的动作被内存实现覆盖时仍保留清单求值的策略", async () => {
    const runtime = new DefaultPackageRuntime({
      projectConfig: {
        schemaVersion: 3,
        id: "test.override",
        name: "Override",
        version: "1.0.0",
        actions: { open: { entry: "actions/open.ts", description: "manifest description" } },
      },
      actions: { open: defineAction({ description: "runtime description", run: () => "ok" }) },
      recoverOrphans: false,
    });
    const spec = await runtime.describeAction("open");
    assert.strictEqual(spec.description, "runtime description");
    assert.deepStrictEqual(pick(spec), { execution: "direct", executionSource: "default" });
    await runtime.close();
  });

  it("非法声明在静态索引阶段显式报 MANIFEST_INVALID 并定位字段路径", () => {
    // 模拟未经 loadManifest 校验直接注入运行时的非法配置（类型层面不合法，经 JSON 还原绕过静态检查）
    const rawManifest = (value: unknown): ProjectConfig => JSON.parse(JSON.stringify(value));

    assert.throws(
      () =>
        buildStaticActionMap({
          packageId: "test.invalid",
          projectConfig: rawManifest({
            schemaVersion: 2,
            id: "test.invalid",
            name: "Invalid",
            version: "1.0.0",
            actions: { query: { entry: "actions/query.ts", execution: "required" } },
          }),
          actionsMap: new Map(),
        }),
      (err: unknown) => {
        assert.ok(err instanceof ActionDockError);
        assert.strictEqual(err.code, MANIFEST_INVALID);
        assert.match(err.message, /actions\.query\.execution' requires schemaVersion 3/);
        return true;
      }
    );

    assert.throws(
      () =>
        buildStaticActionMap({
          packageId: "test.invalid-root",
          projectConfig: rawManifest({
            schemaVersion: 3,
            id: "test.invalid-root",
            name: "Invalid",
            version: "1.0.0",
            execution: "sometimes",
            actions: { query: { entry: "actions/query.ts" } },
          }),
          actionsMap: new Map(),
        }),
      (err: unknown) => {
        assert.ok(err instanceof ActionDockError);
        assert.strictEqual(err.code, MANIFEST_INVALID);
        assert.match(err.message, /Manifest 'execution' must be one of/);
        return true;
      }
    );
  });

  it("远端投影的策略与会话字段：缺省放行、成对合法放行、残缺或非法拒绝", () => {
    assert.deepStrictEqual(readRemoteActionMetadata({}, "tool/write"), {});
    assert.deepStrictEqual(readRemoteActionMetadata({ id: "write" } as { execution?: unknown }, "tool/write"), {});
    assert.deepStrictEqual(
      readRemoteActionMetadata({ execution: "prefer", executionSource: "action" }, "tool/write"),
      { execution: "prefer", executionSource: "action" }
    );
    assert.deepStrictEqual(readRemoteActionMetadata({ session: "open" }, "browser/open"), { session: "open" });
    assert.deepStrictEqual(
      readRemoteActionMetadata({ execution: "required", executionSource: "package", session: "close" }, "browser/close"),
      { execution: "required", executionSource: "package", session: "close" }
    );

    const reject = (raw: unknown, field: string) =>
      assert.throws(
        () => readRemoteActionMetadata(raw as { execution?: unknown }, "tool/write"),
        (err: unknown) => {
          assert.ok(err instanceof ActionDockError);
          assert.strictEqual(err.code, PROTOCOL_UNSUPPORTED);
          assert.match(err.message, new RegExp(field));
          return true;
        }
      );
    reject({ execution: "required" }, "executionSource");
    reject({ executionSource: "package" }, "execution");
    reject({ execution: "sometimes", executionSource: "package" }, "execution");
    reject({ execution: "required", executionSource: "manifest" }, "executionSource");
    // 任一字段存在即进入校验：显式 null 不视为缺省
    reject({ execution: null }, "execution");
    reject({ execution: null, executionSource: null }, "execution");
    reject({ session: "resume" }, "session");
    reject({ session: null }, "session");
    reject({ execution: "required", executionSource: "package", session: "sometimes" }, "session");
  });

  it("外部 MCP 虚拟包的静态发现固定为 direct / default", async () => {
    const connector: UpstreamMcpConnector = {
      async listTools() {
        throw new Error("static discovery must not call the connector");
      },
      async callTool() {
        throw new Error("static discovery must not call the connector");
      },
      close() {},
    };
    const entry = resolveUpstreamEntry("github", { url: "https://example.invalid/mcp/" });
    const snapshot = buildUpstreamSnapshot({
      upstreamName: "github",
      serverInfo: { name: "GitHub MCP", version: "2.1.0" },
      rawTools: [{ name: "createPR", description: "Create pull request" }],
    });
    const runtime = createUpstreamPackageRuntime({
      entry,
      snapshot,
      connector,
      runtimeOptions: { inMemory: true },
    });

    assert.deepStrictEqual(pick(await runtime.describeAction("create_pr")), {
      execution: "direct",
      executionSource: "default",
    });
    assert.deepStrictEqual(pick((await runtime.listActions())[0] as ActionSpec), {
      execution: "direct",
      executionSource: "default",
    });
    assert.ok(!("session" in (await runtime.describeAction("create_pr"))));
    await runtime.close();
  });

  it("完整声明的包在发现时不导入动作模块、不创建存储与模块加载器", async () => {
    const counters = { packageStorages: 0, globalStorages: 0, processApis: 0, moduleLoaders: 0 };
    const base = createNodePlatform();
    const platform: RuntimePlatform = {
      name: "node",
      clock: base.clock,
      get process(): ProcessAPI {
        counters.processApis++;
        throw new Error("discovery must not touch the process API");
      },
      get modules(): ModuleLoader {
        counters.moduleLoaders++;
        throw new Error("discovery must not touch the module loader");
      },
      storage: {
        createStorage: () => {
          counters.packageStorages++;
          throw new Error("discovery must not create package storage");
        },
        createGlobalStorage: () => {
          counters.globalStorages++;
          throw new Error("discovery must not create global storage");
        },
      },
      eventSink: undefined,
    };

    mkdirSync(join(tempDir, "actions"));
    const marker = join(tempDir, "actions", "imported.txt");
    for (const name of ["open", "click", "close", "parse-html", "fetch"]) {
      writeFileSync(
        join(tempDir, "actions", `${name}.ts`),
        `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "imported");\nexport default { run: () => "ok" };\n`
      );
    }
    writeFileSync(join(tempDir, "actiondock.json"), JSON.stringify(browserManifest, null, 2));

    const runtime = new DefaultPackageRuntime({
      packageRoot: tempDir,
      platform,
      recoverOrphans: false,
    });
    assert.strictEqual(runtime.projectConfig.schemaVersion, 3);

    const summaries = await runtime.listActions();
    assert.strictEqual(summaries.length, 5);
    const spec = await runtime.describeAction("click");
    assert.deepStrictEqual(pick(spec), { execution: "required", executionSource: "action", session: "use" });
    assert.strictEqual(spec.filePath, join(tempDir, "actions", "click.ts"));

    assert.strictEqual(existsSync(marker), false);
    assert.deepStrictEqual(counters, { packageStorages: 0, globalStorages: 0, processApis: 0, moduleLoaders: 0 });
    await runtime.close();
    assert.strictEqual(existsSync(marker), false);
  });

  it("宿主目录查询转发有效策略且不导入实现模块", async () => {
    mkdirSync(join(tempDir, "actions"));
    const marker = join(tempDir, "actions", "imported.txt");
    writeFileSync(
      join(tempDir, "actions", "open.ts"),
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "imported");\nexport default { run: () => "ok" };\n`
    );
    writeFileSync(join(tempDir, "actiondock.json"), JSON.stringify(browserManifest, null, 2));

    const host = await createActionDockHost({
      packages: [{ packageRoot: tempDir, inMemory: true }],
      autoLoadCurrentProject: false,
      recoverOrphans: false,
      dataDir: join(tempDir, "data"),
    });

    const summaries = await host.listActions();
    const open = summaries.find((s) => s.id === "open" || s.id === "test.browser/open");
    assert.ok(open);
    assert.deepStrictEqual(pick(open as ActionSpec), { execution: "required", executionSource: "package", session: "open" });
    assert.deepStrictEqual(pick(await host.describeAction("test.browser/parse-html")), {
      execution: "direct",
      executionSource: "action",
    });
    assert.strictEqual(existsSync(marker), false);
    await host.close();
    assert.strictEqual(existsSync(marker), false);
  });
});

describe("执行策略的描述载荷与人类输出", () => {
  const base = {
    id: "open",
    packageId: "test.browser",
    description: "创建浏览器会话",
    entry: "actions/open.ts",
  };

  it("载荷透传有效策略与来源，缺省时不出字段", () => {
    const payload = buildActionDescribePayload({ ...base, execution: "required", executionSource: "package" });
    assert.strictEqual(payload.execution, "required");
    assert.strictEqual(payload.executionSource, "package");

    const legacy = buildActionDescribePayload({ ...base });
    assert.ok(!("execution" in legacy));
    assert.ok(!("executionSource" in legacy));
    assert.deepStrictEqual(
      Object.keys(buildActionDescribePayload({ ...base, session: "open" })).filter((k) => !(k in legacy)),
      ["session"]
    );
    assert.deepStrictEqual(Object.keys(payload).filter((k) => !(k in legacy)), ["execution", "executionSource"]);
  });

  it("载荷与人类输出展示清单声明的会话角色，缺省时不出字段", () => {
    const payload = buildActionDescribePayload({ ...base, execution: "required", executionSource: "package", session: "open" });
    assert.strictEqual(payload.session, "open");
    const text = formatActionDetail(payload);
    assert.match(text, /^Execution: required \(declared on package\)$/m);
    assert.match(text, /^Session: open \(creates a session\)$/m);
    assert.ok(text.indexOf("Execution: required") < text.indexOf("Session: open"));

    assert.match(
      formatActionDetail({ ...base, execution: "required", executionSource: "action", session: "use" }),
      /^Session: use \(continues an existing session\)$/m
    );
    assert.match(
      formatActionDetail({ ...base, execution: "required", executionSource: "action", session: "close" }),
      /^Session: close \(releases an existing session\)$/m
    );
    assert.ok(!("session" in buildActionDescribePayload({ ...base })));
    assert.ok(!formatActionDetail({ ...base }).includes("Session:"));
  });

  it("人类输出在入口之后展示有效策略与来源", () => {
    const text = formatActionDetail({ ...base, execution: "required", executionSource: "action" });
    assert.match(text, /^Execution: required \(declared on action\)$/m);
    assert.ok(text.indexOf("Entry: actions/open.ts") < text.indexOf("Execution: required"));

    assert.match(
      formatActionDetail({ ...base, execution: "prefer", executionSource: "package" }),
      /^Execution: prefer \(declared on package\)$/m
    );
    assert.match(
      formatActionDetail({ ...base, execution: "direct", executionSource: "default" }),
      /^Execution: direct \(default\)$/m
    );
    assert.match(formatActionDetail({ ...base, execution: "required" }), /^Execution: required$/m);

    const legacy = formatActionDetail({ ...base });
    assert.ok(!legacy.includes("Execution:"));
  });
});
