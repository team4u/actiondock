import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connectActionDock, createActionDock, type ActionDockService } from "@actiondock/core";
import { startActionDockServer } from "@actiondock/core/server";
import {
  CLI_PATH,
  cleanupTempDirs,
  createTempDir,
  startServeProcess,
  writeServePackage,
  type ServeHandle,
} from "./helpers/serve-harness";
import { runCommandSync } from "../../../scripts/lib/spawn-helper.mjs";

/**
 * 常驻 `ad serve` 按真实生命周期声明持久宿主能力：
 * 第三版清单中有效策略为 required 的动作可以经已选 HTTP 宿主执行，
 * 宿主内 direct 父动作调用 required 子动作同样放行；换代器与直接装载两条装配路径行为一致。
 */

const TOKEN = "{{SECRET_q7vm2pkc}}";

function runCli(args: string[], cwd: string, env: Record<string, string>) {
  return runCommandSync([process.execPath, CLI_PATH, ...args], {
    cwd,
    env: { ...process.env, ...env, ACTIONDOCK_AUTO_INSTALL: "false" },
    stdout: "pipe",
    stderr: "pipe",
  });
}

/** 把夹具包升级为第三版清单并写入包级执行策略，动作级覆盖按需补齐。 */
function upgradeManifest(
  pkgDir: string,
  patch: { execution?: "direct" | "prefer" | "required"; actions?: Record<string, { execution: "direct" | "prefer" | "required"; uses?: string[] }> }
): void {
  const manifestPath = join(pkgDir, "actiondock.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
  manifest.schemaVersion = 3;
  if (patch.execution) manifest.execution = patch.execution;
  for (const [actionId, entry] of Object.entries(patch.actions ?? {})) {
    manifest.actions[actionId] = { ...manifest.actions[actionId], ...entry };
  }
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
}

describe("ad serve 常驻宿主承载 required 动作", () => {
  let tempDirs: string[] = [];
  let root: string;
  let tempHome: string;
  let browserDir: string;
  let reportsDir: string;
  let serve: ServeHandle | undefined;
  let client: ActionDockService | undefined;

  afterEach(async () => {
    await client?.close().catch(() => {});
    client = undefined;
    await serve?.stop();
    serve = undefined;
    cleanupTempDirs(tempDirs);
    tempDirs = [];
  });

  async function writePackages(): Promise<void> {
    root = createTempDir("ad-serve-persistent-", tempDirs);
    tempHome = createTempDir("ad-serve-persistent-home-", tempDirs);
    browserDir = join(root, "browser");
    reportsDir = join(root, "reports");
    mkdirSync(browserDir, { recursive: true });
    mkdirSync(reportsDir, { recursive: true });
    await writeServePackage(browserDir, {
      id: "test.browser",
      name: "Browser",
      actions: {
        open: {
          description: "打开会话",
          run: 'async run() { return { opened: true, pid: process.pid }; }',
        },
        "parse-html": {
          description: "解析页面",
          run: 'async run() { return { parsed: true }; }',
        },
      },
    });
    upgradeManifest(browserDir, { execution: "required", actions: { "parse-html": { execution: "direct" } } });
    await writeServePackage(reportsDir, {
      id: "test.reports",
      name: "Reports",
      actions: {
        export: {
          description: "导出报告并打开浏览器",
          run: `async run(input, ctx) {
  const opened = await ctx.actions.invoke("test.browser/open", {});
  return { exported: true, opened };
}`,
        },
      },
    });
    upgradeManifest(reportsDir, { actions: { export: { execution: "direct", uses: ["test.browser/open"] } } });
  }

  for (const variant of [
    { label: "默认换代器装配", args: [] as string[] },
    { label: "--reload off 与自定义数据目录", args: ["--reload", "off", "--data-dir", "__DATA_DIR__"] as string[] },
  ]) {
    it(`${variant.label}：required 动作经已选 HTTP 宿主执行，宿主内子调用放行`, async () => {
      await writePackages();
      const dataDir = createTempDir("ad-serve-persistent-data-", tempDirs);
      const args = variant.args.map((arg) => (arg === "__DATA_DIR__" ? dataDir : arg));
      serve = await startServeProcess({
        args: ["--token", TOKEN, "-P", "*", "--dir", browserDir, "--dir", reportsDir, ...args],
        cwd: root,
        env: { ACTIONDOCK_HOME: tempHome },
        healthToken: TOKEN,
      });

      // 发现层携带有效策略，查询不执行业务
      client = await connectActionDock(serve.url, { token: TOKEN });
      const spec = await client.discovery.describeAction("test.browser/open");
      assert.equal(spec.execution, "required");
      assert.equal(spec.executionSource, "package");
      assert.equal((await client.discovery.describeAction("test.browser/parse-html")).execution, "direct");

      // 普通调用（无 sharedTarget）在常驻宿主直接执行 required 动作
      const run = await client.execution.run("test.browser/open", {});
      assert.equal(run.ok, true, JSON.stringify(run));
      assert.equal((run as unknown as { data: { opened: boolean } }).data.opened, true);

      // 宿主内 direct 父动作调用 required 子动作：持久宿主内直接调用目标包
      const exported = (await client.execution.run("test.reports/export", {})) as unknown as {
        ok: boolean;
        data: { exported: boolean; opened: { opened: boolean; pid: number } };
      };
      assert.equal(exported.ok, true, JSON.stringify(exported));
      assert.deepEqual(exported.data, { exported: true, opened: { opened: true, pid: exported.data.opened.pid } });

      // 已选定 HTTP 宿主的 CLI 远端调用沿用同一校验
      const cliRun = runCli(
        ["run", "test.browser/open", "--server", serve.url, "--token", TOKEN, "--json"],
        root,
        { ACTIONDOCK_HOME: tempHome }
      );
      assert.equal(cliRun.exitCode, 0, cliRun.stderr.toString());
      const cliJson = JSON.parse(cliRun.stdout.toString());
      assert.equal(cliJson.ok, true);
      assert.equal(cliJson.data.opened, true);
    });
  }

  it("未声明持久能力的嵌入服务对 required 动作返回 CAPABILITY_UNAVAILABLE 并附指引", async () => {
    await writePackages();
    // 直接以一次性宿主启动 HTTP 服务：等价于嵌入调用方未声明持久能力的场景
    const service = await createActionDock({
      packages: [browserDir],
      autoLoadCurrentProject: false,
      scanLinkedPackages: false,
      inMemory: true,
    });
    const server = await startActionDockServer({
      service,
      port: 0,
      hostname: "127.0.0.1",
      enableManagement: false,
      packageAllowlist: ["*"],
    });
    const embeddedClient = await connectActionDock(server.url);
    client = embeddedClient;
    try {
      const rejected = await embeddedClient.execution.run("test.browser/open", {});
      assert.equal(rejected.ok, false);
      if (rejected.ok) throw new Error("unreachable");
      assert.equal(rejected.error.code, "CAPABILITY_UNAVAILABLE");
      assert.equal((rejected.error.details as Record<string, unknown>).reason, "persistent-host-required");
      assert.match(String((rejected.error.details as Record<string, unknown>).hint), /ad run test\.browser\/open --shared/);
      const direct = await embeddedClient.execution.run("test.browser/parse-html", {});
      assert.equal(direct.ok, true, JSON.stringify(direct));
    } finally {
      await embeddedClient.close().catch(() => {});
      client = undefined;
      await Promise.resolve(server.stop());
      await service.close();
    }
  });
});
