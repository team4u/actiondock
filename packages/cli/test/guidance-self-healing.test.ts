import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defineAction } from "@actiondock/sdk";
import { describeActionLoadFailure, createErrorEnvelope } from "@actiondock/core";
import { resolveActionInput } from "@actiondock/core/project";
import { UndeclaredActionDependencyError } from "@actiondock/core/graph";
import { StandaloneDispatcher, ExitCode } from "@actiondock/core/server";
import { main } from "../src/index";
import { withTempWorkspace, type FixturePackageSpec } from "./helpers/temp-workspace";
import "node:sqlite";

// 首次加载 SQLite 的进程级提示先行排空，避免异步写入落入后续 CLI 输出捕获。
await new Promise<void>((resolve) => setImmediate(resolve));

const SLOW_ACTION_FIXTURE: FixturePackageSpec = {
  id: "test.pkg",
  actions: {
    slow: {
      entry: "actions/slow.ts",
      source: `import { setTimeout as delay } from "node:timers/promises";
export default async function run(_input, ctx) {
  await delay(30_000, undefined, { signal: ctx.signal });
  return {};
}
`,
    },
  },
};

describe("ActionDock CLI 全自提示与零文档依赖增强体系", () => {
  describe("第一阶段：执行与高频传参自愈 + 确定性缺陷修复", () => {
    it("describeActionLoadFailure 在缺失依赖时输出规范自愈提示", () => {
      const failure = describeActionLoadFailure(new Error("Cannot find module 'foo'"), {
        actionId: "test-act",
        packageId: "test-pkg",
        projectRoot: "/workspace/my-pkg",
      });

      assert.strictEqual(
        failure.details.hint,
        "Project dependencies are missing. Run 'npm install --omit=dev' in '/workspace/my-pkg' and try again."
      );
    });

    it("resolveActionInput 在多输入模式冲突时给出清晰单选引导", async () => {
      let err: any;
      try {
        await resolveActionInput({
          input: '{"a": 1}',
          inputFile: "some-file.json",
        });
      } catch (e) {
        err = e;
      }

      assert.notStrictEqual(err, undefined);
      assert.strictEqual(err.code, "INPUT_CONFLICT");
      assert.strictEqual(
        err.message,
        "Input options conflict: flat arguments (-- key=val), inline JSON (-i/--input), and file (-f/--input-file) are mutually exclusive. Specify only one input mode."
      );
    });

    it("CLI 未加 -- 分隔符导致入参被当作未知选项时输出清晰分隔符提示", async () => {
      let stderr = "";
      let stdout = "";
      const exitCode = await main(["node", "ad", "run", "test-act", "--unknownField=123"], undefined, {
        stderr: (msg) => (stderr += msg + "\n"),
        stdout: (msg) => (stdout += msg + "\n"),
      });

      assert.strictEqual(exitCode, ExitCode.INVALID_ARGUMENT);
      assert.ok((stderr).includes("Hint: Separate action inputs from CLI options using '--', e.g.: ad run <id> [options] -- <param>=<val> or <param>:=<json>."));
    });

    it("CLI 在 --json 模式下未知选项保持纯净 JSON 信封并携带 hint", async () => {
      let stderr = "";
      let stdout = "";
      const exitCode = await main(["node", "ad", "run", "test-act", "--unknownField=123", "--json"], undefined, {
        stderr: (msg) => (stderr += msg + "\n"),
        stdout: (msg) => (stdout += msg + "\n"),
      });

      assert.strictEqual(exitCode, ExitCode.INVALID_ARGUMENT);
      const parsed = JSON.parse(stdout);
      assert.strictEqual(parsed.ok, false);
      assert.strictEqual(parsed.error.code, "INVALID_ARGUMENT");
      assert.ok((parsed.hint).includes("Separate action inputs from CLI options using '--'"));
    });

    it("Standalone handleRun 在未知选项时输出清晰分隔符提示并在 --json 时注入 hint", async () => {
      let stderr = "";
      let stdout = "";
      const dispatcher = new StandaloneDispatcher({
        packageId: "test.standalone",
        version: "1.0.0",
        actions: [{ id: "greet", action: defineAction(() => ({ ok: true })) }],
        stderr: (msg) => (stderr += msg + "\n"),
        stdout: (msg) => (stdout += msg + "\n"),
      });

      const code = await dispatcher.dispatch(["run", "greet", "--unknownOption=456"]);
      assert.strictEqual(code, ExitCode.INVALID_ARGUMENT);
      assert.ok((stderr).includes("Hint: Separate action inputs from CLI options using '--', e.g.: ad run <id> [options] -- <param>=<val> or <param>:=<json>."));

      stderr = "";
      stdout = "";
      const jsonCode = await dispatcher.dispatch(["run", "greet", "--unknownOption=456", "--json"]);
      assert.strictEqual(jsonCode, ExitCode.INVALID_ARGUMENT);
      assert.strictEqual(stderr.trim(), "");
      const parsed = JSON.parse(stdout);
      assert.strictEqual(parsed.ok, false);
      assert.strictEqual(parsed.error.code, "INVALID_ARGUMENT");
      assert.ok((parsed.hint).includes("Separate action inputs from CLI options using '--'"));
    });

    it("CLI run 当 ACTION_NOT_FOUND 时向 stderr 注入 list / info 发现提示", async () => {
      await withTempWorkspace(
        { prefix: "ad-guidance-notfound-", fixture: { id: "test.pkg", actions: {} } },
        async (ws) => {
          const proc = await ws.runInproc(["run", "nonexistent-action"]);
          assert.strictEqual(proc.exitCode, 1);
          const stderr = proc.stderr.toString();
          assert.ok((stderr).includes("Error [ACTION_NOT_FOUND]"));
          assert.ok((stderr).includes("Tip: Run 'ad list' to discover available actions, or 'ad info' to inspect packages."));
        }
      );
    });

    it("CLI run 当 ACTION_TIMEOUT 时向 stderr 注入超时调优与异步排队提示", async () => {
      await withTempWorkspace(
        { prefix: "ad-guidance-timeout-", fixture: SLOW_ACTION_FIXTURE },
        async (ws) => {
          const proc = await ws.runInproc(["run", "slow", "--timeout", "100ms"]);
          assert.strictEqual(proc.exitCode, 1);
          const stderr = proc.stderr.toString();
          assert.ok((stderr).includes("Error [ACTION_TIMEOUT]"));
          assert.ok((stderr).includes(
            "Tip: Increase timeout via '--timeout <duration>', or run in background via '--async' and track with 'ad runs show <runId>'."
          ));
        }
      );
    });
  });

  describe("第二阶段：能力发现与规程优先决议引导", () => {
    it("CLI 根命令帮助信息包含 Workflow Guidance 区块", async () => {
      let stdout = "";
      await main(["node", "ad", "--help"], undefined, {
        stdout: (msg) => (stdout += msg + "\n"),
      });

      assert.ok((stdout).includes("Workflow Guidance:"));
      assert.ok((stdout).includes("For multi-step workflows, run 'ad playbook list' before invoking atomic actions."));
      assert.ok((stdout).includes("Run 'ad info [intent]' to discover packages and playbooks by keyword."));
    });

    it("ad list 人类视图尾部包含 Playbook SOP 引导 Tip", async () => {
      await withTempWorkspace(
        { prefix: "ad-guidance-list-", fixture: { id: "test.pkg", actions: {} } },
        async (ws) => {
          const proc = await ws.runInproc(["list"]);
          assert.strictEqual(proc.exitCode, 0);
          assert.ok((proc.stdout.toString()).includes(
            "Tip: For composite or multi-step tasks, check 'ad playbook list' for standard operating procedures."
          ));
        }
      );
    });

    it("ad playbook show 未找到规程时向 stderr 输出发现提示", async () => {
      await withTempWorkspace(
        { prefix: "ad-guidance-pb-show-", fixture: { id: "test.pkg", actions: {}, playbooks: {} } },
        async (ws) => {
          const proc = await ws.runInproc(["playbook", "show", "nonexistent-pb"]);
          assert.strictEqual(proc.exitCode, ExitCode.INVALID_ARGUMENT);
          assert.ok((proc.stderr.toString()).includes("Tip: Run 'ad playbook list' to discover available playbooks."));
        }
      );
    });

    it("ad playbook validate 动作引用失效时提供新建或安装提示", async () => {
      await withTempWorkspace(
        {
          prefix: "ad-guidance-pb-val-",
          fixture: {
            id: "test.pkg",
            actions: {},
            playbooks: {
              "broken-flow": {
                entry: "playbooks/broken-flow.md",
                content: "# Broken Flow\n",
                description: "Broken flow",
                actions: ["missing.action"],
              },
            },
          },
        },
        async (ws) => {
          const proc = await ws.runInproc(["playbook", "validate", "broken-flow"]);
          assert.ok((proc.stdout.toString()).includes(
            "Hint: Action 'missing.action' not found. Run 'ad action create missing.action' to create local action, or 'ad add <pkg>' to install external dependency."
          ));
        }
      );
    });
  });

  describe("第三阶段：工程上下文与依赖治理引导", () => {
    it("notInProjectError 输出三路自愈补救提示", async () => {
      await withTempWorkspace({ prefix: "ad-guidance-empty-" }, async (ws) => {
        const proc = await ws.runInproc(["action", "create", "test-act"]);
        assert.strictEqual(proc.exitCode, ExitCode.INVALID_ARGUMENT);
        assert.ok((proc.stderr.toString()).includes(
          "Hint: Run 'ad init' to start a new project, specify '-P <id|path>' for an existing package, or run 'ad link <path>' to register it."
        ));
      });
    });

    it("packageNotFoundError 输出依赖安装与链接提示", async () => {
      await withTempWorkspace(
        { prefix: "ad-guidance-pkg-not-found-", fixture: { id: "test.pkg" } },
        async (ws) => {
          const proc = await ws.runInproc(["list", "-P", "unknown-dependency-pkg"]);
          assert.strictEqual(proc.exitCode, ExitCode.INVALID_ARGUMENT);
          assert.ok((proc.stderr.toString()).includes(
            "Hint: Package 'unknown-dependency-pkg' not found. Run 'ad add unknown-dependency-pkg' to install project dependency, or 'ad link <path>' for local development."
          ));
        }
      );
    });

    it("ad describe 动作未找到时向 stderr 追加 discover tip", async () => {
      await withTempWorkspace(
        { prefix: "ad-guidance-desc-missing-", fixture: { id: "test.pkg", actions: {} } },
        async (ws) => {
          const proc = await ws.runInproc(["describe", "missing-action"]);
          assert.strictEqual(proc.exitCode, ExitCode.INVALID_ARGUMENT);
          assert.ok((proc.stderr.toString()).includes("Tip: Run 'ad list' to discover available actions."));
        }
      );
    });

    it("UNDECLARED_ACTION_DEPENDENCY 异常中携带 uses 声明与校验指引", () => {
      const err = new UndeclaredActionDependencyError("remote.pkg/fetch", "local.pkg/caller");
      assert.strictEqual(
        err.hint,
        "Hint: Add 'remote.pkg/fetch' to the 'uses' array of action 'local.pkg/caller' in actiondock.json, then run 'ad validate'."
      );
      assert.ok((err.message).includes(
        "Hint: Add 'remote.pkg/fetch' to the 'uses' array of action 'local.pkg/caller' in actiondock.json, then run 'ad validate'."
      ));
    });
  });

  describe("第四阶段：机器信封提示下沉与标准流中立", () => {
    it("createErrorEnvelope 规范支持根节点 hint 且保持 details 可选", () => {
      const env = createErrorEnvelope("CUSTOM_ERROR", "Custom error msg", { foo: "bar" }, undefined, "Tip: Fix foo");
      assert.strictEqual(env.ok, false);
      assert.strictEqual(env.error.code, "CUSTOM_ERROR");
      assert.strictEqual(env.error.message, "Custom error msg");
      assert.deepStrictEqual(env.error.details, { foo: "bar" });
      assert.strictEqual(env.hint, "Tip: Fix foo");
    });

    it("机器模式下 --json 错误信封中根节点自动写入 hint 且无非格式化 stderr 文本", async () => {
      await withTempWorkspace({ prefix: "ad-guidance-nip-json-" }, async (ws) => {
        const proc = await ws.runInproc(["action", "create", "test-act", "--json"]);
        assert.strictEqual(proc.exitCode, ExitCode.INVALID_ARGUMENT);
        assert.strictEqual(proc.stderr.toString().trim(), "");

        const parsed = JSON.parse(proc.stdout.toString());
        assert.strictEqual(parsed.ok, false);
        assert.ok((parsed.hint).includes("Run 'ad init' to start a new project"));
      });
    });

    it("机器模式与文本模式功能完全对等：ad info --json 携带 hints 数组", async () => {
      await withTempWorkspace({ prefix: "ad-guidance-info-json-" }, async (ws) => {
        await ws.runInproc(["init", "--id", "test.hints-pkg", "--name", "Hints Pkg"]);
        const infoProc = await ws.runInproc(["info", "--json"]);
        assert.strictEqual(infoProc.exitCode, 0);

        const info = JSON.parse(infoProc.stdout.toString());
        assert.strictEqual(info.id, "test.hints-pkg");
        assert.strictEqual(Array.isArray(info.hints), true);
        assert.strictEqual(info.hints.some((h: string) => h.includes("Run 'ad list'")), false);
        assert.strictEqual(info.hints.some((h: string) => h.includes("Run 'ad playbook show <id>'")), true);
      });
    });

    it("机器模式与文本模式功能完全对等：ad playbook show --json 携带 hints 数组", async () => {
      await withTempWorkspace({ prefix: "ad-guidance-pb-show-json-" }, async (ws) => {
        await ws.runInproc(["init", "--id", "test.pb-hints", "--name", "Playbook Hints"]);
        const pbShowProc = await ws.runInproc(["playbook", "show", "greet-user", "--json"]);
        assert.strictEqual(pbShowProc.exitCode, 0);

        const detail = JSON.parse(pbShowProc.stdout.toString());
        assert.strictEqual(detail.id, "greet-user");
        assert.strictEqual(Array.isArray(detail.hints), true);
        assert.strictEqual(detail.hints.some((h: string) => h.includes("Follow steps sequentially")), true);
      });
    });

    it("ad describe 动作未找到时在 --json 模式下其错误信封根节点携带 discover tip", async () => {
      await withTempWorkspace(
        { prefix: "ad-guidance-desc-json-", fixture: { id: "test.pkg", actions: {} } },
        async (ws) => {
          const proc = await ws.runInproc(["describe", "missing-action", "--json"]);
          assert.strictEqual(proc.exitCode, ExitCode.INVALID_ARGUMENT);
          assert.strictEqual(proc.stderr.toString().trim(), "");

          const parsed = JSON.parse(proc.stdout.toString());
          assert.strictEqual(parsed.ok, false);
          assert.strictEqual(parsed.error.code, "ACTION_NOT_FOUND");
          assert.strictEqual(parsed.hint, "Tip: Run 'ad list' to discover available actions.");
        }
      );
    });

    it("CLI run 当 ACTION_NOT_FOUND 时在 --json 模式下向根节点写入发现提示", async () => {
      await withTempWorkspace(
        { prefix: "ad-guidance-run-notfound-json-", fixture: { id: "test.pkg", actions: {} } },
        async (ws) => {
          const proc = await ws.runInproc(["run", "nonexistent-action", "--json"]);
          assert.strictEqual(proc.exitCode, 1);
          assert.strictEqual(proc.stderr.toString().trim(), "");

          const parsed = JSON.parse(proc.stdout.toString());
          assert.strictEqual(parsed.ok, false);
          assert.strictEqual(parsed.error.code, "ACTION_NOT_FOUND");
          assert.strictEqual(parsed.hint, "Tip: Run 'ad list' to discover available actions, or 'ad info' to inspect packages.");
        }
      );
    });

    it("CLI run 当 ACTION_TIMEOUT 时在 --json 模式下向根节点写入超时调优与异步排队提示", async () => {
      await withTempWorkspace(
        { prefix: "ad-guidance-timeout-json-", fixture: SLOW_ACTION_FIXTURE },
        async (ws) => {
          const proc = await ws.runInproc(["run", "slow", "--timeout", "100ms", "--json"]);
          assert.strictEqual(proc.exitCode, 1);
          assert.strictEqual(proc.stderr.toString().trim(), "");

          const parsed = JSON.parse(proc.stdout.toString());
          assert.strictEqual(parsed.ok, false);
          assert.strictEqual(parsed.error.code, "ACTION_TIMEOUT");
          assert.strictEqual(
            parsed.hint,
            "Tip: Increase timeout via '--timeout <duration>', or run in background via '--async' and track with 'ad runs show <runId>'."
          );
        }
      );
    });
  });

  describe("第三阶段：机器模式与人类模式完全对等信封与全自提示体系", () => {
    it("ad list --json 输出顶层对象信封且携带根节点 hints，列表项未被污染", async () => {
      await withTempWorkspace(
        {
          prefix: "ad-guidance-list-json-",
          withHome: true,
          fixture: {
            id: "test.pkg",
            actions: { "demo.echo": { entry: "actions/echo.ts", description: "Echo action" } },
          },
        },
        async (ws) => {
          const proc = await ws.runInproc(["list", "--json"]);
          assert.strictEqual(proc.exitCode, 0);
          const parsed = JSON.parse(proc.stdout.toString());
          assert.strictEqual(Array.isArray(parsed), false);
          assert.strictEqual(Array.isArray(parsed.items), true);
          assert.strictEqual(parsed.items.length, 1);
          assert.strictEqual(parsed.items[0].id, "demo.echo");
          assert.strictEqual(parsed.items[0].hints, undefined);
          assert.deepStrictEqual(parsed.hints, [
            "Tip: For composite or multi-step tasks, check 'ad playbook list' for standard operating procedures.",
          ]);
        }
      );
    });

    it("ad playbook list --json 输出顶层对象信封且携带根节点 hints", async () => {
      await withTempWorkspace(
        {
          prefix: "ad-guidance-pb-list-json-",
          withHome: true,
          fixture: {
            id: "test.pkg",
            actions: {},
            playbooks: {
              "sop-deploy": { entry: "playbooks/deploy.md", content: "# Deploy\n", description: "Deploy SOP" },
            },
          },
        },
        async (ws) => {
          const proc = await ws.runInproc(["playbook", "list", "--json"]);
          assert.strictEqual(proc.exitCode, 0);
          const parsed = JSON.parse(proc.stdout.toString());
          assert.strictEqual(Array.isArray(parsed), false);
          assert.strictEqual(Array.isArray(parsed.items), true);
          assert.strictEqual(parsed.items.length, 1);
          assert.strictEqual(parsed.items[0].id, "sop-deploy");
          assert.deepStrictEqual(parsed.hints, [
            "Tip: Run 'ad playbook show <id>' to inspect procedure steps before execution.",
          ]);
        }
      );
    });

    it("ad info 多包查询与回退在 --json 模式下根节点注入 hints", async () => {
      await withTempWorkspace(
        {
          prefix: "ad-guidance-info-pkg-",
          withHome: true,
          fixture: { id: "test.multi-pkg", actions: {} },
        },
        async (ws) => {
          for (const intent of ["nonexistent-xyz", "multi"]) {
            const proc = await ws.runInproc(["info", "--intent", intent, "--json"]);
            assert.strictEqual(proc.exitCode, 0);
            assert.deepStrictEqual(JSON.parse(proc.stdout.toString()).hints, [
              "Tip: Run 'ad info <package-id>' to view detailed package configuration and schema.",
            ]);
          }
        }
      );
    });

    it("ad config schema 在存在未配置必需项时向根节点追加自愈 hints", async () => {
      await withTempWorkspace(
        {
          prefix: "ad-guidance-cfg-schema-",
          fixture: {
            id: "test.cfg-req",
            config: {
              DATABASE_URL: { description: "Main DB connection URL", required: true },
            },
            actions: {},
          },
        },
        async (ws) => {
          const proc = await ws.runInproc(["config", "schema", "--json"]);
          assert.strictEqual(proc.exitCode, 1);
          const parsed = JSON.parse(proc.stdout.toString());
          assert.strictEqual(parsed.ok, false);
          assert.strictEqual(parsed.missingCount, 1);
          assert.deepStrictEqual(parsed.hints, [
            "Tip: Run 'ad config setup -P test.cfg-req --missing --browser' to configure required settings.",
          ]);
        }
      );
    });

    it("ad describe --json 自省载荷下沉 syntaxReference 语法速查", async () => {
      await withTempWorkspace(
        {
          prefix: "ad-guidance-describe-json-",
          fixture: {
            id: "test.describe-pkg",
            actions: {
              "demo.greet": {
                entry: "actions/greet.ts",
                description: "Greet user",
                inputSchema: {
                  type: "object",
                  properties: { name: { type: "string" }, count: { type: "number" } },
                  required: ["name"],
                },
              },
            },
          },
        },
        async (ws) => {
          const proc = await ws.runInproc(["describe", "demo.greet", "--json"]);
          assert.strictEqual(proc.exitCode, 0);
          const parsed = JSON.parse(proc.stdout.toString());
          assert.strictEqual(parsed.id, "demo.greet");
          assert.strictEqual(parsed.inputAdvice.recommendedMode, "flat");
          assert.strictEqual(Array.isArray(parsed.syntaxReference), true);
          assert.strictEqual(parsed.syntaxReference.some((l: string) => l.includes('key="value"')), true);
          assert.strictEqual(parsed.syntaxReference.some((l: string) => l.includes("count:=10")), true);
          assert.strictEqual(parsed.syntaxReference.some((l: string) => l.includes("--input-file")), true);
        }
      );
    });
  });
});
