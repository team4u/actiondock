import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createCliWorkspace, type CliWorkspace } from "./helpers/temp-workspace";

/**
 * `ad validate` 对单次执行宿主可达的 required 子动作的静态诊断：
 * - 仅依据 `uses` 声明做静态可达推导，输出 warning 不阻断，不导入动作、不安装依赖、不启动服务；
 * - 起点为可能单次执行的（direct / prefer）本包动作，`required` 起点与 `required` 之后的链路不提示；
 * - 显式远端绑定的边不计入；针对单动作校验、旧版清单与 JSON 输出契约保持不变。
 * 夹具动作均为无依赖的纯对象模块，工程不安装任何依赖。
 */

type Execution = "direct" | "prefer" | "required";

interface ProjectSpec {
  id: string;
  schemaVersion?: number;
  execution?: Execution;
  actions: Record<string, { uses?: string[]; execution?: Execution }>;
  bindings?: Record<string, Record<string, { type: "remote"; profile: string }>>;
}

function writeText(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf-8");
}

function writeProject(dir: string, spec: ProjectSpec): void {
  const actions: Record<string, unknown> = {};
  for (const [id, { uses, execution }] of Object.entries(spec.actions)) {
    writeText(join(dir, "actions", `${id}.ts`), "export default { run() { return {}; } };\n");
    actions[id] = {
      entry: `actions/${id}.ts`,
      description: `${id} action`,
      ...(uses ? { uses } : {}),
      ...(execution ? { execution } : {}),
    };
  }
  writeText(
    join(dir, "actiondock.json"),
    JSON.stringify(
      {
        schemaVersion: spec.schemaVersion ?? 3,
        id: spec.id,
        name: spec.id,
        version: "1.0.0",
        ...(spec.execution ? { execution: spec.execution } : {}),
        actions,
      },
      null,
      2
    )
  );
  if (spec.bindings) {
    writeText(
      join(dir, ".actiondock", "bindings.json"),
      JSON.stringify({ schemaVersion: 1, bindings: spec.bindings }, null, 2)
    );
  }
}

interface ValidationResult {
  id: string;
  valid: boolean;
  errors: string[];
  warnings?: string[];
}

async function validateJson(ws: CliWorkspace, args: string[] = ["validate", "--json"]) {
  const proc = await ws.runInproc(args);
  return { proc, payload: JSON.parse(proc.stdout.toString()) as { valid: boolean; results: ValidationResult[] } };
}

describe("CLI ad validate 单次执行宿主可达的 required 子动作诊断", () => {
  let ws: CliWorkspace;

  beforeEach(() => {
    ws = createCliWorkspace({ prefix: "actiondock-validate-policy-", withHome: true });
  });

  afterEach(async () => {
    await ws.cleanup();
  });

  it("direct 动作经 uses 到达 required 子动作时输出带调用链与修复方式的 warning 但校验通过", async () => {
    writeProject(ws.dir, {
      id: "pkg.report",
      actions: {
        export: { uses: ["open"] },
        open: { execution: "required" },
        parse: {},
      },
    });

    const { proc, payload } = await validateJson(ws);
    assert.strictEqual(proc.exitCode, 0);
    assert.strictEqual(payload.valid, true);
    assert.deepStrictEqual(Object.keys(payload).sort(), ["results", "valid"]);

    const warnings = payload.results.find((r) => r.id === "export")!.warnings;
    assert.strictEqual(warnings?.length, 1);
    assert.ok(warnings![0].startsWith("Static uses reachability: 'export' may call actions that require a persistent shared host"));
    assert.ok(warnings![0].includes("'open' (execution 'required', declared on the action)"));
    assert.ok(warnings![0].includes("call chain: 'export' -> 'open'"));
    assert.ok(warnings![0].includes("Declare 'export' as 'required'"));
    assert.ok(warnings![0].includes("ad run export --shared"));
    assert.ok(warnings![0].includes("CAPABILITY_UNAVAILABLE"));

    // required 子动作本身与无依赖的动作不产生 warning，warnings 字段保持缺省
    assert.strictEqual(payload.results.find((r) => r.id === "open")!.warnings, undefined);
    assert.strictEqual(payload.results.find((r) => r.id === "parse")!.warnings, undefined);

    const human = await ws.runInproc(["validate"]);
    assert.strictEqual(human.exitCode, 0);
    const stdout = human.stdout.toString();
    assert.ok(stdout.includes("[OK] export: Valid (warnings: Static uses reachability: 'export'"));
    assert.ok(stdout.includes("[OK] open: Valid\n"));
    assert.strictEqual(human.stderr.toString().includes("Error"), false);
  });

  it("包级 required 声明标注来源为 package，required 起点不提示，prefer 起点同样提示", async () => {
    writeProject(ws.dir, {
      id: "pkg.browser",
      execution: "required",
      actions: {
        open: {},
        click: { uses: ["open"] },
        report: { execution: "direct", uses: ["open"] },
        summary: { execution: "prefer", uses: ["click"] },
      },
    });

    const { proc, payload } = await validateJson(ws);
    assert.strictEqual(proc.exitCode, 0);
    const warningsOf = (id: string) => payload.results.find((r) => r.id === id)!.warnings;

    // required 起点到 required 子动作：整条链路都在持久宿主内执行，不提示
    assert.strictEqual(warningsOf("open"), undefined);
    assert.strictEqual(warningsOf("click"), undefined);

    const report = warningsOf("report")!;
    assert.ok(report[0].includes("'open' (execution 'required', declared on the package)"));
    assert.ok(report[0].includes("call chain: 'report' -> 'open'"));

    // prefer 起点经 required 中间动作 click 到达：单次宿主在 click 处即被拒绝，只提示 click
    const summary = warningsOf("summary")!;
    assert.strictEqual(summary.length, 1);
    assert.ok(summary[0].startsWith("Static uses reachability: 'summary' may call actions that require a persistent shared host when run on a single-execution host (no shared instance available)"));
    assert.ok(summary[0].includes("'click' (execution 'required', declared on the package)"));
    assert.ok(summary[0].includes("call chain: 'summary' -> 'click'"));
    assert.strictEqual(summary[0].includes("'open'"), false);
  });

  it("针对单个动作校验只报告该动作的可达链路", async () => {
    writeProject(ws.dir, {
      id: "pkg.report",
      actions: {
        export: { uses: ["stage"] },
        stage: { uses: ["open"] },
        open: { execution: "required" },
      },
    });

    const all = await validateJson(ws);
    const warningsOf = (payload: { results: ValidationResult[] }, id: string) =>
      payload.results.find((r) => r.id === id)!.warnings;
    // 中间动作 stage 自身也可作为根调用单次执行，因此两个起点都提示且链路完整
    assert.ok(warningsOf(all.payload, "export")![0].includes("call chain: 'export' -> 'stage' -> 'open'"));
    assert.ok(warningsOf(all.payload, "stage")![0].includes("call chain: 'stage' -> 'open'"));

    const single = await validateJson(ws, ["validate", "export", "--json"]);
    assert.strictEqual(single.proc.exitCode, 0);
    assert.deepStrictEqual(single.payload.results.map((r) => r.id), ["export"]);
    assert.ok(single.payload.results[0].warnings![0].includes("call chain: 'export' -> 'stage' -> 'open'"));

    const required = await validateJson(ws, ["validate", "open", "--json"]);
    assert.strictEqual(required.proc.exitCode, 0);
    assert.strictEqual(required.payload.results[0].warnings, undefined);
  });

  it("显式远端绑定的 required 依赖不计入静态可达链路", async () => {
    writeProject(ws.dir, {
      id: "pkg.report",
      actions: {
        export: { uses: ["open", "cloud-pkg/remote-worker"] },
        open: { execution: "required" },
      },
      // 本地可解析的 open 与仅远端可解析的 remote-worker 都显式绑定到远端 Profile
      bindings: {
        "pkg.report/open": { default: { type: "remote", profile: "shared-browser" } },
        "cloud-pkg/remote-worker": { primary: { type: "remote", profile: "prod-cloud" } },
      },
    });

    const { proc, payload } = await validateJson(ws);
    assert.strictEqual(proc.exitCode, 0);
    assert.strictEqual(payload.results.find((r) => r.id === "export")!.warnings, undefined);
  });

  it("已链接外部包的 required 动作按所属包求值并出现在本包起点的调用链中", async () => {
    const extWs = createCliWorkspace({ prefix: "actiondock-validate-policy-ext-" });
    try {
      writeProject(extWs.dir, {
        id: "ext.browser",
        execution: "required",
        actions: {
          open: {},
          helper: { execution: "direct", uses: ["open"] },
        },
      });
      const link = await ws.runInproc(["link", extWs.dir], { cwd: ws.home! });
      assert.strictEqual(link.exitCode, 0, link.stderr.toString());

      writeProject(ws.dir, {
        id: "pkg.report",
        actions: {
          export: { uses: ["ext.browser/open"] },
          local: {},
        },
      });

      const { proc, payload } = await validateJson(ws);
      assert.strictEqual(proc.exitCode, 0);
      const warnings = payload.results.find((r) => r.id === "export")!.warnings!;
      assert.strictEqual(warnings.length, 1);
      assert.ok(warnings[0].includes("'ext.browser/open' (execution 'required', declared on the package)"));
      assert.ok(warnings[0].includes("call chain: 'export' -> 'ext.browser/open'"));
      assert.strictEqual(payload.results.find((r) => r.id === "local")!.warnings, undefined);
    } finally {
      await extWs.cleanup();
    }
  });

  it("本包动作以完全限定引用出现在 uses 时按同包目标解析并提示，环路调用链不重复", async () => {
    writeProject(ws.dir, {
      id: "pkg.report",
      actions: {
        // 完全限定引用指向本包动作，与短引用解析到同一目标
        export: { uses: ["pkg.report/open"] },
        open: { execution: "required", uses: ["export"] },
        // 环路：a 经 b 到达 required 的 r，r 又回到 a
        a: { uses: ["b"] },
        b: { uses: ["r"] },
        r: { execution: "required", uses: ["a"] },
      },
    });

    const { proc, payload } = await validateJson(ws);
    assert.strictEqual(proc.exitCode, 0);
    const warningsOf = (id: string) => payload.results.find((r) => r.id === id)!.warnings;
    assert.ok(warningsOf("export")![0].includes("call chain: 'export' -> 'open'"));
    assert.deepStrictEqual(warningsOf("a"), [
      "Static uses reachability: 'a' may call actions that require a persistent shared host when run on a single-execution host: 'r' (execution 'required', declared on the action); call chain: 'a' -> 'b' -> 'r'. Declare 'a' as 'required', bind the dependency to an explicit remote profile, or run it with 'ad run a --shared'; otherwise the sub-call is rejected with CAPABILITY_UNAVAILABLE.",
    ]);
    assert.strictEqual(warningsOf("b")![0].includes("call chain: 'b' -> 'r'"), true);
    assert.strictEqual(warningsOf("open"), undefined);
    assert.strictEqual(warningsOf("r"), undefined);
  });

  it("外部包的短引用按调用方所属包解析：本包同名 required 动作不被误配", async () => {
    const extWs = createCliWorkspace({ prefix: "actiondock-validate-policy-ext-" });
    try {
      writeProject(extWs.dir, {
        id: "ext.browser",
        actions: {
          helper: { uses: ["open"] },
          open: { execution: "required" },
        },
      });
      const link = await ws.runInproc(["link", extWs.dir], { cwd: ws.home! });
      assert.strictEqual(link.exitCode, 0, link.stderr.toString());

      writeProject(ws.dir, {
        id: "pkg.report",
        actions: {
          export: { uses: ["ext.browser/helper"] },
          open: { execution: "required" },
        },
      });

      const { proc, payload } = await validateJson(ws);
      assert.strictEqual(proc.exitCode, 0);
      const warnings = payload.results.find((r) => r.id === "export")!.warnings!;
      assert.strictEqual(warnings.length, 1);
      assert.ok(warnings[0].includes("'ext.browser/open' (execution 'required', declared on the action)"));
      assert.ok(warnings[0].includes("call chain: 'export' -> 'ext.browser/helper' -> 'ext.browser/open'"));
      // 本包 open 是顶层动作，外部 helper 的短引用不指向它
      assert.strictEqual(payload.results.find((r) => r.id === "open")!.warnings, undefined);
    } finally {
      await extWs.cleanup();
    }
  });

  it("旧版清单与没有 required 动作的项目保持原输出契约且不产生 warning", async () => {
    writeProject(ws.dir, {
      id: "pkg.legacy",
      schemaVersion: 2,
      actions: {
        export: { uses: ["open"] },
        open: {},
      },
    });

    const { proc, payload } = await validateJson(ws);
    assert.strictEqual(proc.exitCode, 0);
    assert.deepStrictEqual(Object.keys(payload).sort(), ["results", "valid"]);
    for (const result of payload.results) {
      assert.strictEqual(result.valid, true);
      assert.strictEqual(result.warnings, undefined);
    }
  });

  it("动作自身无效时仍先输出逐动作结果，规划阶段的依赖错误不改变原有退出码与输出", async () => {
    writeProject(ws.dir, {
      id: "pkg.broken",
      actions: {
        export: { uses: ["missing-action"] },
        open: {},
      },
    });
    // 为 open 注入非法注解结构，使逐动作校验失败
    const manifestPath = join(ws.dir, "actiondock.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
    manifest.actions.open.annotations = { "actiondock.cli": "not-an-object" };
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    const { proc, payload } = await validateJson(ws);
    assert.strictEqual(proc.exitCode, 1);
    assert.strictEqual(payload.valid, false);
    assert.deepStrictEqual(payload.results.map((r: ValidationResult) => r.id), ["export", "open"]);
    assert.ok(payload.results.find((r) => r.id === "open")!.errors.some((e) => e.includes("expected an object")));
    // 规划错误（missing-action 无法解析）被推迟并在校验失败时不再抛出，stdout 只有校验结果
    assert.strictEqual(proc.stdout.toString().includes("ACTION_NOT_FOUND"), false);
    assert.strictEqual(proc.stderr.toString().includes("ACTION_NOT_FOUND"), false);
  });
});
