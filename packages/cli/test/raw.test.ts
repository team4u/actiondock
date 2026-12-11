import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderRawExecutionResult } from "../src/commands/run";
import { extractTextFieldPayload, resolveActionDefaultTextField } from "../src/renderer";
import { ExecutionError } from "../src/errors";
import { startActionDockServer, type ActionDockServerInstance } from "@actiondock/core/server";
import type { ExecutionResult } from "@actiondock/sdk";
import { addPackageActions, createCliWorkspace, type CliWorkspace } from "./helpers/temp-workspace";

const REMOTE_SECRET = "test-secret-raw-token";

function captureRaw(
  actionId: string,
  result: ExecutionResult,
  options?: { textField?: string }
): { stdout: string[]; stderr: string[]; exitCode: typeof process.exitCode } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const prevExitCode = process.exitCode;
  try {
    process.exitCode = 0;
    renderRawExecutionResult(
      actionId,
      result,
      { stdout: (msg) => stdout.push(msg), stderr: (msg) => stderr.push(msg) },
      options
    );
    return { stdout, stderr, exitCode: process.exitCode };
  } finally {
    process.exitCode = prevExitCode ?? 0;
  }
}

describe("CLI Action Raw Output Mode - Unit Tests", () => {
  it("renders pure string data directly to stdout without metadata", () => {
    const res = captureRaw("test.echo", { ok: true, runId: "test-run-3", data: "pure string output" });
    assert.strictEqual(res.stdout.join("\n"), "pure string output");
    assert.strictEqual(res.stderr.length, 0);
  });

  it("renders scalar numbers and booleans directly to stdout without metadata", () => {
    const num = captureRaw("test.num", { ok: true, runId: "test-run-num", data: 42 });
    const bool = captureRaw("test.bool", { ok: true, runId: "test-run-bool", data: true });
    assert.strictEqual(num.stdout[0], "42");
    assert.strictEqual(bool.stdout[0], "true");
    assert.strictEqual(num.stderr.length + bool.stderr.length, 0);
  });

  it("renders structured object as standard formatted JSON without private metadata sniffing", () => {
    const data = {
      path: "system-knowledge/db-map.md",
      startLine: 1,
      endLine: 17,
      content: "# Database Map\nLine 2\nLine 3",
      hasMore: false,
    };
    const res = captureRaw("files.read", { ok: true, runId: "test-run-1", data });
    assert.strictEqual(res.stdout.join("\n"), JSON.stringify(data, null, 2));
    assert.strictEqual(res.stderr.length, 0, "通用纯文本输出不应嗅探业务字段写入 stderr 元数据");
  });

  it("renders empty string for undefined data", () => {
    const res = captureRaw("test.noop", { ok: true, runId: "test-run-empty", data: undefined as any });
    assert.strictEqual(res.stdout.join("\n"), "");
    assert.strictEqual(res.stderr.length, 0);
  });

  it("renders error to stderr and sets exitCode on failure", () => {
    const res = captureRaw("files.read", {
      ok: false,
      runId: "test-run-err",
      error: { code: "FILE_NOT_FOUND", message: "File could not be opened" },
    });
    assert.strictEqual(res.stdout.length, 0);
    assert.ok((res.stderr.join("\n")).includes("Error [FILE_NOT_FOUND]: File could not be opened"));
    assert.ok(!(res.stderr.join("\n")).includes("Tip: Run 'ad describe"));
    assert.strictEqual(res.exitCode, 1);
  });

  it("renders describe guidance tip to stderr when error code is INPUT_VALIDATION_FAILED", () => {
    const res = captureRaw("files.read", {
      ok: false,
      runId: "test-run-input-val-err",
      error: {
        code: "INPUT_VALIDATION_FAILED",
        message: "Input schema validation failed for action 'files.read'",
        details: ["must have required property 'path'"],
      },
    });
    assert.strictEqual(res.stdout.length, 0);
    const stderr = res.stderr.join("\n");
    assert.ok((stderr).includes("Error [INPUT_VALIDATION_FAILED]: Input schema validation failed for action 'files.read'"));
    assert.ok((stderr).includes("must have required property 'path'"));
    assert.ok((stderr).includes("Tip: Run 'ad describe files.read' to inspect schema and syntax examples."));
    assert.strictEqual(res.exitCode, 1);
  });

  it("does not render describe guidance tip when error code is ACTION_FAILED", () => {
    const res = captureRaw("files.read", {
      ok: false,
      runId: "test-run-action-failed",
      error: { code: "ACTION_FAILED", message: "Action business logic threw an unhandled error" },
    });
    assert.strictEqual(res.stdout.length, 0);
    const stderr = res.stderr.join("\n");
    assert.ok((stderr).includes("Error [ACTION_FAILED]: Action business logic threw an unhandled error"));
    assert.ok(!(stderr).includes("Tip: Run 'ad describe"));
    assert.strictEqual(res.exitCode, 1);
  });

  describe("Text Field Extraction & Default Annotation - Unit Tests", () => {
    it("resolveActionDefaultTextField extracts valid textField string", () => {
      assert.strictEqual(
        resolveActionDefaultTextField({ "actiondock.cli": { textField: "content" } }),
        "content"
      );
    });

    it("resolveActionDefaultTextField returns undefined when annotations or actiondock.cli is absent", () => {
      assert.strictEqual(resolveActionDefaultTextField(undefined), undefined);
      assert.strictEqual(resolveActionDefaultTextField({}), undefined);
      assert.strictEqual(resolveActionDefaultTextField({ other: "val" }), undefined);
      assert.strictEqual(resolveActionDefaultTextField({ "actiondock.cli": {} }), undefined);
    });

    it("resolveActionDefaultTextField throws ExecutionError on invalid actiondock.cli annotation", () => {
      for (const bad of ["not-an-object", [1, 2], { textField: 123 }, { textField: "" }, { textField: "   " }]) {
        assert.throws(
          () => resolveActionDefaultTextField({ "actiondock.cli": bad as any }),
          (err: any) => err instanceof ExecutionError && err.code === "INVALID_ANNOTATION"
        );
      }
    });

    it("extractTextFieldPayload extracts string text and non-empty metadata", () => {
      const data = {
        path: "README.md",
        startLine: 1,
        endLine: 3,
        content: "# Header\nLine 2",
        hasMore: false,
      };
      const res = extractTextFieldPayload(data, "content");
      assert.strictEqual(res.text, "# Header\nLine 2");
      assert.deepStrictEqual(res.metadata, {
        path: "README.md",
        startLine: 1,
        endLine: 3,
        hasMore: false,
      });
    });

    it("extractTextFieldPayload handles text-only data with undefined metadata", () => {
      const res = extractTextFieldPayload({ message: "just message" }, "message");
      assert.strictEqual(res.text, "just message");
      assert.strictEqual(res.metadata, undefined);
    });

    it("extractTextFieldPayload accepts empty string as valid text", () => {
      const res = extractTextFieldPayload({ content: "", path: "test.txt" }, "content");
      assert.strictEqual(res.text, "");
      assert.deepStrictEqual(res.metadata, { path: "test.txt" });
    });

    it("extractTextFieldPayload throws on non-object or array data", () => {
      for (const bad of [null, "scalar string", 42, [{ content: "in array" }]]) {
        assert.throws(
          () => extractTextFieldPayload(bad, "content"),
          (err: any) => err instanceof ExecutionError && err.code === "OUTPUT_FORMAT_ERROR"
        );
      }
    });

    it("extractTextFieldPayload throws when field is missing or non-string", () => {
      for (const bad of [{ path: "test.txt" }, { content: 123 }, { content: null }, { content: { nested: true } }]) {
        assert.throws(
          () => extractTextFieldPayload(bad, "content"),
          (err: any) => err instanceof ExecutionError && err.code === "OUTPUT_FORMAT_ERROR"
        );
      }
    });

    it("extractTextFieldPayload rejects prototype-inherited fields and avoids prototype pollution in metadata", () => {
      const proto = { inherited: "proto-val" };
      const obj = Object.create(proto);
      obj.own = "own-val";

      assert.throws(
        () => extractTextFieldPayload(obj, "inherited"),
        (err: any) => err instanceof ExecutionError && err.code === "OUTPUT_FORMAT_ERROR"
      );

      const res = extractTextFieldPayload(
        { content: "text", __proto__: { evil: true } as any, normal: 1 },
        "content"
      );
      assert.strictEqual(res.text, "text");
      assert.strictEqual(Object.prototype.hasOwnProperty.call(Object.prototype, "evil"), false);
    });

    it("renderRawExecutionResult with textField outputs raw text to stdout and metadata to stderr", () => {
      const res = captureRaw(
        "files.read",
        { ok: true, runId: "run-tf-1", data: { path: "a.ts", content: "export default 1;\n" } },
        { textField: "content" }
      );
      assert.strictEqual(res.stdout.join("\n"), "export default 1;\n");
      assert.strictEqual(res.stderr.join("\n"), JSON.stringify({ path: "a.ts" }, null, 2));
    });

    it("renderRawExecutionResult with textField does not write to stderr if metadata is empty", () => {
      const res = captureRaw(
        "files.read",
        { ok: true, runId: "run-tf-2", data: { content: "only body" } },
        { textField: "content" }
      );
      assert.strictEqual(res.stdout.join("\n"), "only body");
      assert.strictEqual(res.stderr.length, 0);
    });
  });
});

describe("CLI Action Raw Output Mode - End-to-End Tests", () => {
  let ws: CliWorkspace;
  let remoteWs: CliWorkspace | undefined;
  let serverInstance: ActionDockServerInstance | undefined;
  let serverUrl: string;

  before(async () => {
    ws = createCliWorkspace({
      prefix: "ad-cli-raw-",
      withHome: true,
      linkNodeModules: true,
      init: { id: "test.raw-pkg", name: "Raw Pkg" },
    });

    addPackageActions(ws.dir, {
      "files.read": {
        entry: "actions/read.ts",
        description: "Read file content",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
        source: `import { defineAction } from "@actiondock/sdk";
export default defineAction(async (input: { path: string }) => {
  if (input.path === "missing.txt") {
    throw new Error("File not found: missing.txt");
  }
  return {
    path: input.path,
    startLine: 1,
    endLine: 3,
    content: "# File Header\\n\\nBody text line 3",
    hasMore: false,
  };
});
`,
      },
      "files.text-only": {
        entry: "actions/text-only.ts",
        description: "Text only",
        source: `import { defineAction } from "@actiondock/sdk";
export default defineAction(async () => ({ content: "only text content" }));
`,
      },
      "files.empty-text": {
        entry: "actions/empty-text.ts",
        description: "Empty text",
        source: `import { defineAction } from "@actiondock/sdk";
export default defineAction(async () => ({ content: "", fileId: "123" }));
`,
      },
      "annotated.read": {
        entry: "actions/annotated.ts",
        description: "Annotated read",
        annotations: { "actiondock.cli": { textField: "content" } },
        source: `import { defineAction } from "@actiondock/sdk";
export default defineAction(async () => ({
  path: "docs/readme.md",
  content: "# Title\\nBody line 2",
  extra: 42,
}));
`,
      },
      "bad-annotated.action": {
        entry: "actions/bad-annotated.ts",
        description: "Bad annotation",
        annotations: { "actiondock.cli": { textField: 12345 } },
        source: `import { defineAction } from "@actiondock/sdk";
import { writeFileSync } from "node:fs";
export default defineAction(async () => {
  writeFileSync("${join(ws.dir, "bad-annotated.ran").replace(/\\/g, "/")}", "ran");
  return { content: "should not run" };
});
`,
      },
      "side-effect.action": {
        entry: "actions/side-effect.ts",
        description: "Side effect counter",
        source: `import { defineAction } from "@actiondock/sdk";
import { appendFileSync } from "node:fs";
export default defineAction(async () => {
  appendFileSync("${join(ws.dir, "side-effect-counter.txt").replace(/\\/g, "/")}", "1\\n");
  return { notContent: "no text field here" };
});
`,
      },
      "array.action": {
        entry: "actions/array.ts",
        description: "Array result",
        source: `import { defineAction } from "@actiondock/sdk";
export default defineAction(async () => [{ content: "in array" }]);
`,
      },
      "proto.action": {
        entry: "actions/proto.ts",
        description: "Proto result",
        source: `import { defineAction } from "@actiondock/sdk";
export default defineAction(async () => {
  const obj = Object.create({ content: "from proto" });
  obj.own = "val";
  return obj;
});
`,
      },
    });

    // Initialize remote package and start server
    remoteWs = createCliWorkspace({
      prefix: "ad-cli-raw-remote-",
      init: { id: "test.remote-pkg", name: "Remote Pkg" },
      actions: {
        "remote.read": {
          entry: "actions/remote-read.ts",
          description: "Remote read with annotation",
          annotations: { "actiondock.cli": { textField: "body" } },
          source: `import { defineAction } from "@actiondock/sdk";
export default defineAction(async () => ({
  remotePath: "remote/file.txt",
  body: "Remote multiline body\\nLine 2",
  version: 1,
}));
`,
        },
      },
    });

    serverInstance = await startActionDockServer({
      port: 0,
      host: "127.0.0.1",
      token: REMOTE_SECRET,
      packageAllowlist: ["*"],
      projectRoot: remoteWs.dir,
    });
    serverUrl = `http://127.0.0.1:${serverInstance.port}`;
  });

  after(async () => {
    if (serverInstance) {
      try {
        await serverInstance.stop();
      } catch {}
      serverInstance = undefined;
    }
    if (remoteWs) {
      await remoteWs.cleanup();
      remoteWs = undefined;
    }
    await ws.cleanup();
  });

  it("defaults to structured JSON output without stderr metadata sniffing", async () => {
    const proc = await ws.runInproc(["run", "files.read", "--input", JSON.stringify({ path: "docs/readme.md" })]);
    assert.strictEqual(proc.exitCode, 0);

    const parsed = JSON.parse(proc.stdout.toString());
    assert.strictEqual(parsed.path, "docs/readme.md");
    assert.strictEqual(parsed.content, "# File Header\n\nBody text line 3");
    assert.strictEqual(proc.stderr.toString().trim(), "");
  });

  it("outputs standard JSON execution envelope when --json is provided", async () => {
    const proc = await ws.runInproc(["run", "files.read", "-i", JSON.stringify({ path: "test.txt" }), "--json"]);
    assert.strictEqual(proc.exitCode, 0);

    assert.strictEqual(proc.stderr.toString().trim(), "");
    const parsed = JSON.parse(proc.stdout.toString());
    assert.strictEqual(parsed.ok, true);
    assert.notStrictEqual(parsed.runId, undefined);
    assert.strictEqual(parsed.data.path, "test.txt");
    assert.strictEqual(parsed.data.content, "# File Header\n\nBody text line 3");
  });

  it("works with ad run defaulting to raw and supporting --json", async () => {
    // Default raw (结构化对象按标准规范呈现)
    const procRaw = await ws.runInproc(["run", "files.read", "-i", JSON.stringify({ path: "info.md" })]);
    assert.strictEqual(procRaw.exitCode, 0);
    const parsedRaw = JSON.parse(procRaw.stdout.toString());
    assert.strictEqual(parsedRaw.path, "info.md");
    assert.strictEqual(procRaw.stderr.toString().trim(), "");

    // --json machine envelope
    const procJson = await ws.runInproc(["run", "files.read", "-i", JSON.stringify({ path: "info.md" }), "--json"]);
    assert.strictEqual(procJson.exitCode, 0);
    const parsed = JSON.parse(procJson.stdout.toString());
    assert.strictEqual(parsed.ok, true);
    assert.strictEqual(parsed.data.path, "info.md");

    // 验证 action run 套壳已被删除拒绝
    const procActionRun = await ws.runInproc(["action", "run", "files.read", "-i", JSON.stringify({ path: "info.md" })]);
    assert.notStrictEqual(procActionRun.exitCode, 0, "action run 套壳命令应被拒绝");
  });

  it("handles action error properly by writing to stderr by default", async () => {
    const proc = await ws.runInproc(["run", "files.read", "-i", JSON.stringify({ path: "missing.txt" })]);
    assert.strictEqual(proc.exitCode, 1);

    assert.strictEqual(proc.stdout.toString().trim(), "");
    const stderr = proc.stderr.toString();
    assert.ok((stderr).includes("Error"));
    assert.ok((stderr).includes("File not found: missing.txt"));
    assert.ok(!(stderr).includes("Tip: Run 'ad describe"));
  });

  it("handles action error properly by outputting JSON envelope when --json is provided", async () => {
    const proc = await ws.runInproc(["run", "files.read", "-i", JSON.stringify({ path: "missing.txt" }), "--json"]);
    assert.strictEqual(proc.exitCode, 1);

    const parsed = JSON.parse(proc.stdout.toString());
    assert.strictEqual(parsed.ok, false);
    assert.ok((parsed.error.message).includes("File not found: missing.txt"));
  });

  it("renders describe guidance tip to stderr on INPUT_VALIDATION_FAILED in raw mode", async () => {
    const proc = await ws.runInproc(["run", "files.read", "-i", JSON.stringify({ wrongField: "val" })]);
    assert.strictEqual(proc.exitCode, 1);

    assert.strictEqual(proc.stdout.toString().trim(), "");
    const stderr = proc.stderr.toString();
    assert.ok((stderr).includes("Error [INPUT_VALIDATION_FAILED]"));
    assert.ok((stderr).includes("Tip: Run 'ad describe files.read' to inspect schema and syntax examples."));
  });

  it("outputs describe guidance hint on INPUT_VALIDATION_FAILED in machine output when --json is provided", async () => {
    const proc = await ws.runInproc(["run", "files.read", "-i", JSON.stringify({ wrongField: "val" }), "--json"]);
    assert.strictEqual(proc.exitCode, 1);

    assert.strictEqual(proc.stderr.toString().trim(), "");
    const parsed = JSON.parse(proc.stdout.toString());
    assert.strictEqual(parsed.ok, false);
    assert.strictEqual(parsed.error.code, "INPUT_VALIDATION_FAILED");
    assert.strictEqual(parsed.hint, "Tip: Run 'ad describe files.read' to inspect schema and syntax examples.");
  });

  it("outputs raw text to stdout and remaining metadata to stderr with --text-field", async () => {
    const proc = await ws.runInproc([
      "run", "files.read", "--text-field", "content", "-i", JSON.stringify({ path: "docs/readme.md" }),
    ]);
    assert.strictEqual(proc.exitCode, 0);
    assert.strictEqual(proc.stdout.toString(), "# File Header\n\nBody text line 3\n");
    assert.deepStrictEqual(JSON.parse(proc.stderr.toString()), {
      path: "docs/readme.md",
      startLine: 1,
      endLine: 3,
      hasMore: false,
    });
  });

  it("outputs raw text to stdout with empty stderr when text field is the only field", async () => {
    const proc = await ws.runInproc(["run", "files.text-only", "--text-field", "content"]);
    assert.strictEqual(proc.exitCode, 0);
    assert.strictEqual(proc.stdout.toString(), "only text content\n");
    assert.strictEqual(proc.stderr.toString().trim(), "");
  });

  it("handles empty string as valid text field value and outputs metadata to stderr", async () => {
    const proc = await ws.runInproc(["run", "files.empty-text", "--text-field", "content"]);
    assert.strictEqual(proc.exitCode, 0);
    assert.strictEqual(proc.stdout.toString(), "\n");
    assert.deepStrictEqual(JSON.parse(proc.stderr.toString()), { fileId: "123" });
  });

  it("automatically outputs declared text field and metadata when Action has default cli annotation", async () => {
    const proc = await ws.runInproc(["run", "annotated.read"]);
    assert.strictEqual(proc.exitCode, 0);
    assert.strictEqual(proc.stdout.toString(), "# Title\nBody line 2\n");
    assert.deepStrictEqual(JSON.parse(proc.stderr.toString()), { path: "docs/readme.md", extra: 42 });
  });

  it("allows explicit --text-field to override Action default cli annotation", async () => {
    const proc = await ws.runInproc(["run", "annotated.read", "--text-field", "path"]);
    assert.strictEqual(proc.exitCode, 0);
    assert.strictEqual(proc.stdout.toString(), "docs/readme.md\n");
    assert.deepStrictEqual(JSON.parse(proc.stderr.toString()), { content: "# Title\nBody line 2", extra: 42 });
  });

  it("ignores Action default cli annotation and outputs machine envelope when --json is provided", async () => {
    const proc = await ws.runInproc(["run", "annotated.read", "--json"]);
    assert.strictEqual(proc.exitCode, 0);
    assert.strictEqual(proc.stderr.toString().trim(), "");
    const parsed = JSON.parse(proc.stdout.toString());
    assert.strictEqual(parsed.ok, true);
    assert.strictEqual(parsed.data.path, "docs/readme.md");
    assert.strictEqual(parsed.data.content, "# Title\nBody line 2");
    assert.strictEqual(parsed.data.extra, 42);
  });

  it("rejects --text-field combined with --json before execution", async () => {
    const proc = await ws.runInproc(["run", "files.read", "--text-field", "content", "--json"]);
    assert.strictEqual(proc.exitCode, 2);
    const parsed = JSON.parse(proc.stdout.toString());
    assert.strictEqual(parsed.ok, false);
    assert.strictEqual(parsed.error.code, "INVALID_ARGUMENT");
    assert.ok(parsed.error.message.includes("Cannot specify both --text-field and --json"));
  });

  it("rejects --text-field combined with --async before execution", async () => {
    const proc = await ws.runInproc(["run", "files.read", "--text-field", "content", "--async"]);
    assert.strictEqual(proc.exitCode, 2);
    assert.ok(proc.stderr.toString().includes("Cannot specify both --text-field and --async"));
  });

  it("rejects empty --text-field option before execution", async () => {
    const proc = await ws.runInproc(["run", "files.read", "--text-field", ""]);
    assert.strictEqual(proc.exitCode, 2);
    assert.ok(proc.stderr.toString().includes("requires a non-empty field name"));
  });

  it("rejects execution before calling action when Action has invalid annotation", async () => {
    const proc = await ws.runInproc(["run", "bad-annotated.action"]);
    assert.strictEqual(proc.exitCode, 1);
    assert.ok(proc.stderr.toString().includes("Invalid 'actiondock.cli.textField' annotation"));

    // Verify action was NEVER invoked (no side-effect executed)
    assert.strictEqual(existsSync(join(ws.dir, "bad-annotated.ran")), false);
  });

  it("reports CLI output format error and does not re-run action on runtime missing text field", async () => {
    const proc = await ws.runInproc(["run", "side-effect.action", "--text-field", "content"]);
    assert.strictEqual(proc.exitCode, 1);
    assert.strictEqual(proc.stdout.toString().trim(), "");
    assert.ok(proc.stderr.toString().includes("CLI output format error: text field 'content' was not found in result data"));

    // Verify action ran exactly once (was NOT re-run)
    const counterContent = readFileSync(join(ws.dir, "side-effect-counter.txt"), "utf-8");
    assert.strictEqual(counterContent.trim(), "1");

    // Verify run record in storage was recorded as completed and not rewritten
    const runsProc = await ws.runInproc(["runs", "list", "-a", "side-effect.action", "--json"]);
    assert.strictEqual(runsProc.exitCode, 0);
    const runsData = JSON.parse(runsProc.stdout.toString());
    const items = Array.isArray(runsData) ? runsData : runsData.items;
    assert.strictEqual(items.length, 1);
    assert.strictEqual(items[0].status, "success");
  });

  it("reports CLI output format error when result data is an array", async () => {
    const proc = await ws.runInproc(["run", "array.action", "--text-field", "content"]);
    assert.strictEqual(proc.exitCode, 1);
    assert.ok(proc.stderr.toString().includes("CLI output format error: expected result data to be an object, but received an array"));
  });

  it("reports CLI output format error when target text field is inherited from prototype", async () => {
    const proc = await ws.runInproc([
      "run", "files.read", "--text-field", "toString", "-i", JSON.stringify({ path: "docs/readme.md" }),
    ]);
    assert.strictEqual(proc.exitCode, 1);
    assert.ok(proc.stderr.toString().includes("CLI output format error: text field 'toString' was not found in result data"));
  });

  const remoteRunArgs = () => [
    "run", "remote.read", "--server", serverUrl, "--token", REMOTE_SECRET, "--allow-insecure-http",
  ];

  it("resolves default annotation and outputs text and metadata on remote server", async () => {
    const proc = await ws.runInproc(remoteRunArgs());
    assert.strictEqual(proc.exitCode, 0);
    assert.strictEqual(proc.stdout.toString(), "Remote multiline body\nLine 2\n");
    assert.deepStrictEqual(JSON.parse(proc.stderr.toString()), { remotePath: "remote/file.txt", version: 1 });
  });

  it("allows explicit --text-field to override default annotation on remote server", async () => {
    const proc = await ws.runInproc([...remoteRunArgs(), "--text-field", "remotePath"]);
    assert.strictEqual(proc.exitCode, 0);
    assert.strictEqual(proc.stdout.toString(), "remote/file.txt\n");
    assert.deepStrictEqual(JSON.parse(proc.stderr.toString()), { body: "Remote multiline body\nLine 2", version: 1 });
  });

  it("ignores default annotation on remote server when --json is provided", async () => {
    const proc = await ws.runInproc([...remoteRunArgs(), "--json"]);
    assert.strictEqual(proc.exitCode, 0);
    assert.strictEqual(proc.stderr.toString().trim(), "");
    const parsed = JSON.parse(proc.stdout.toString());
    assert.strictEqual(parsed.ok, true);
    assert.strictEqual(parsed.data.body, "Remote multiline body\nLine 2");
    assert.strictEqual(parsed.data.remotePath, "remote/file.txt");
    assert.strictEqual(parsed.data.version, 1);
  });
});
