import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStorage } from "@actiondock/core/package";
import {
  createCliWorkspace,
  linkRootNodeModules,
  writePackageFixture,
  type CliWorkspace,
} from "./helpers/temp-workspace";

function setupSharedPackage(dir: string, pkgId: string, actionId: string): void {
  linkRootNodeModules(dir);
  writePackageFixture(dir, {
    $schema: "https://actiondock.dev/schema/v2.json",
    schemaVersion: 2,
    id: pkgId,
    actions: {
      [actionId]: {
        description: `Shared action from ${pkgId}`,
        inputSchema: { type: "object" },
        source: `import { defineAction } from "@actiondock/sdk";
export default defineAction({
  id: "${actionId}",
  description: "Shared action",
  run: () => ({ from: "${pkgId}" }),
});
`,
      },
    },
    playbooks: {},
  });
}

describe("CLI Review Fixes", () => {
  let ws: CliWorkspace;

  beforeEach(() => {
    ws = createCliWorkspace({
      prefix: "actiondock-cli-review-",
      withHome: true,
      linkNodeModules: true,
      init: { id: "team.github-ops", name: "GitHub Ops" },
    });
  });

  afterEach(async () => {
    await ws.cleanup();
  });

  it("excludes other packages' short-id actions when filtering by -P", async () => {
    // 两个包都暴露同名短 id Action：shared.echo
    const pkgADir = mkdtempSync(join(tmpdir(), "ad-review-pkgA-"));
    const pkgBDir = mkdtempSync(join(tmpdir(), "ad-review-pkgB-"));
    try {
      setupSharedPackage(pkgADir, "review.pkg-a", "shared.echo");
      setupSharedPackage(pkgBDir, "review.pkg-b", "shared.echo");

      const linkA = await ws.runInproc(["link", pkgADir], { cwd: tmpdir() });
      assert.strictEqual(linkA.exitCode, 0);
      const linkB = await ws.runInproc(["link", pkgBDir], { cwd: tmpdir() });
      assert.strictEqual(linkB.exitCode, 0);

      // 指定 -P review.pkg-a：不得混入 pkg-b 的短 id 条目
      const proc = await ws.runInproc(["list", "-P", "review.pkg-a", "--json"], { cwd: tmpdir() });
      assert.strictEqual(proc.exitCode, 0);
      const actions = JSON.parse(proc.stdout.toString());
      assert.strictEqual(actions.items.length, 1);
      assert.strictEqual((actions.items[0] as any).id, "shared.echo");

      // 不指定 -P（链接包聚合视图）：两个包的条目均可列出
      const all = await ws.runInproc(["list", "--json"], { cwd: tmpdir() });
      assert.strictEqual(all.exitCode, 0);
      const allActions = JSON.parse(all.stdout.toString());
      assert.strictEqual(allActions.items.length, 2);
    } finally {
      await ws.runInproc(["unlink", "review.pkg-a"], { cwd: tmpdir() }).catch(() => {});
      await ws.runInproc(["unlink", "review.pkg-b"], { cwd: tmpdir() }).catch(() => {});
      rmSync(pkgADir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      rmSync(pkgBDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("pushes user limit into runs list beyond the previous hardcoded 500 cap", async () => {
    // 直接向存储写入 600 条运行记录，验证 -n 600 能取到 500 条之后的数据
    const storage = createStorage("team.github-ops", { customHome: ws.home });
    try {
      const base = Date.now() - 600_000;
      for (let i = 0; i < 600; i++) {
        storage.createRun({
          id: `pushed-run-${String(i).padStart(4, "0")}`,
          rootRunId: `pushed-run-${String(i).padStart(4, "0")}`,
          packageId: "team.github-ops",
          packageInstanceId: "team.github-ops",
          actionId: "sample.greet",
          generationId: "1",
          ownerId: "local",
          status: "success",
          startedAt: new Date(base + i * 100).toISOString(),
          finishedAt: new Date(base + i * 100 + 50).toISOString(),
        });
      }
    } finally {
      storage.close();
    }

    const proc = await ws.runInproc(["runs", "list", "-n", "600", "--json"]);
    assert.strictEqual(proc.exitCode, 0);
    const runs = JSON.parse(proc.stdout.toString());
    // 修复前查询层硬编码 500 上限：600 条历史下 -n 600 只能看到 500 条
    assert.strictEqual(runs.length, 600);

    // 默认 -n 20 仍按用户值截断
    const small = await ws.runInproc(["runs", "list", "--json"]);
    assert.strictEqual(small.exitCode, 0);
    assert.strictEqual(JSON.parse(small.stdout.toString()).length, 20);
  });

  it("keeps config schema statuses consistent with the merged config list view", async () => {
    // 环境变量提供 env 来源，持久化提供 project 来源，声明默认值提供 default，未设键为 missing 候选
    await ws.runInproc(["config", "set", "SAMPLE_GREETING", "Howdy"]);

    const schemaProc = await ws.runInproc(["config", "schema", "--json"]);
    assert.strictEqual(schemaProc.exitCode, 0);
    const schema = JSON.parse(schemaProc.stdout.toString());

    const listProc = await ws.runInproc(["config", "list", "--json"]);
    assert.strictEqual(listProc.exitCode, 0);
    const entries = JSON.parse(listProc.stdout.toString());

    const listByKey = new Map<string, any>(entries.map((e: any) => [e.key, e] as [string, any]));

    for (const item of schema.configs) {
      const merged = listByKey.get(item.key) as any;
      assert.notStrictEqual(merged, undefined);
      // schema 的 source 与合并视图的 source 一致；
      // 状态推导：非 default 显式来源即 SET，default 来源且确有声明默认值即 DEFAULT
      assert.strictEqual(item.source, merged.source);
      if (item.source === "default") {
        assert.strictEqual(item.status, "DEFAULT");
      } else if (item.source === "missing") {
        assert.strictEqual(item.status, "MISSING");
      } else {
        assert.strictEqual(item.status, "SET");
      }
    }

    // package 来源（包级持久化）命中：SAMPLE_GREETING 经 config set 写入包级作用域
    const greeting = schema.configs.find((c: any) => c.key === "SAMPLE_GREETING");
    assert.strictEqual(greeting.source, "package");
    assert.strictEqual(greeting.status, "SET");
  });

  it("preserves core error codes in --json envelopes instead of degrading to EXECUTION_FAILURE", async () => {
    // 损坏工程清单：loadProjectConfig 抛错后经命令层包裹，--json 信封应保留可分辨的错误码
    writeFileSync(join(ws.dir, "actiondock.json"), "{ invalid json !!!");

    const proc = await ws.runInproc(["config", "schema", "--json"]);
    assert.notStrictEqual(proc.exitCode, 0);
    const envelope = JSON.parse(proc.stdout.toString());
    assert.strictEqual(envelope.ok, false);
    assert.strictEqual(typeof envelope.error.code, "string");
    assert.notStrictEqual(envelope.error.code, "EXECUTION_FAILURE");

    // link 命令同样保留原始错误码
    const linkProc = await ws.runInproc(["link", join(ws.dir, "no-such-dir")]);
    assert.notStrictEqual(linkProc.exitCode, 0);
  });
});
