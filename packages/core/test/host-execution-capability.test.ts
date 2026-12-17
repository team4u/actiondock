import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineAction, type ActionContext, type ActionDefinition } from "@actiondock/sdk";
import type { ActionDockHost, ActionDockHostOptions } from "../src/host";
import { createActionDockHost, DefaultActionDockHost } from "../src/host/host";
import type { LocalPackagePreparationTarget } from "../src/invocation/types";
import { addProfile } from "../src/profile/manager";
import { startActionDockServer, type ActionDockServerInstance } from "../src/server";
import { connectActionDock, createActionDock } from "../src/service";
import type { ActionDockService } from "../src/service/types";
import {
  CAPABILITY_UNAVAILABLE,
  INVALID_ARGUMENT,
  MANIFEST_INVALID,
  UNDECLARED_ACTION_DEPENDENCY,
} from "../src/errors";
import type { PackageRuntimeOptions } from "../src/package/types";
import { createTempDir, removeDir } from "./helpers/temp-package";

/**
 * 第二阶段宿主侧执行能力校验：
 * - 以可信开关 persistentHost 区分持久宿主与一次性宿主，缺省一次性；
 * - 有效策略经 resolveExecutionPolicy 求值，required 在一次性宿主于依赖准备与业务代码前
 *   以 CAPABILITY_UNAVAILABLE 拒绝，并附字段、调用链与修复指引；
 * - direct 与 prefer 不受影响；远端显式绑定保留原目标并由远端自行校验；父动作绝不重跑。
 */

interface CounterPackageSpec {
  id: string;
  execution?: "direct" | "prefer" | "required";
  actions: Record<string, { execution?: "direct" | "prefer" | "required"; uses?: string[]; run?: ActionDefinition["run"] }>;
}

/** 内存包：第三版清单携带 execution 声明，动作以计数器记录真实执行次数。 */
function makeCounterPackage(spec: CounterPackageSpec, counters: Map<string, number>): PackageRuntimeOptions {
  const actions: Record<string, ActionDefinition> = {};
  for (const [actionId, entry] of Object.entries(spec.actions)) {
    actions[actionId] = defineAction({
      ...(entry.uses ? { uses: entry.uses } : {}),
      async run(input: unknown, ctx: ActionContext) {
        counters.set(actionId, (counters.get(actionId) ?? 0) + 1);
        if (entry.run) return entry.run(input, ctx);
        return { actionId, ran: counters.get(actionId) };
      },
    });
  }
  return {
    projectConfig: {
      schemaVersion: 3,
      id: spec.id,
      name: spec.id,
      version: "1.0.0",
      ...(spec.execution ? { execution: spec.execution } : {}),
      actions: Object.fromEntries(
        Object.entries(spec.actions).map(([actionId, entry]) => [
          actionId,
          {
            entry: `actions/${actionId}.ts`,
            ...(entry.execution ? { execution: entry.execution } : {}),
            ...(entry.uses ? { uses: entry.uses } : {}),
          },
        ])
      ),
    },
    actions,
    inMemory: true,
  };
}

/** 导入即写标记、运行再追加记录的磁盘动作模块，用于证明拒绝发生在模块导入之前。 */
function writeMarkerPackage(pkgDir: string, opts: { id: string; execution: "required" }): { marker: string } {
  const marker = join(pkgDir, "..", `${opts.id}.marker`);
  mkdirSync(join(pkgDir, "actions"), { recursive: true });
  writeFileSync(
    join(pkgDir, "actions", "open.ts"),
    `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(marker)}, "imported\\n");
export default { async run() { appendFileSync(${JSON.stringify(marker)}, "ran\\n"); return { ok: true }; } };`,
    "utf-8"
  );
  writeFileSync(
    join(pkgDir, "actiondock.json"),
    JSON.stringify(
      {
        schemaVersion: 3,
        id: opts.id,
        name: opts.id,
        version: "1.0.0",
        execution: opts.execution,
        actions: { open: { entry: "actions/open.ts", description: "open" } },
      },
      null,
      2
    ),
    "utf-8"
  );
  return { marker };
}

describe("宿主侧执行能力校验：一次性宿主与持久宿主", () => {
  let tempDir: string;
  let customHome: string;
  const hosts: ActionDockHost[] = [];
  const services: ActionDockService[] = [];
  const servers: ActionDockServerInstance[] = [];

  async function mountHost(
    packages: Array<PackageRuntimeOptions | string>,
    options: Omit<ActionDockHostOptions, "packages" | "customHome"> = {}
  ): Promise<ActionDockHost> {
    const host = await createActionDockHost({
      autoLoadCurrentProject: false,
      scanLinkedPackages: false,
      inMemory: true,
      ...options,
      customHome,
      packages,
    });
    hosts.push(host);
    return host;
  }

  /** 在回环地址以令牌鉴权启动真实 HTTP 服务，模拟已选定的远端或嵌入宿主。 */
  async function startRemoteService(service: ActionDockService, token: string): Promise<ActionDockServerInstance> {
    const server = await startActionDockServer({
      service,
      port: 0,
      hostname: "127.0.0.1",
      token,
      enableManagement: false,
      packageAllowlist: ["*"],
    });
    servers.push(server);
    return server;
  }

  beforeEach(() => {
    tempDir = createTempDir("ad-host-capability-");
    customHome = join(tempDir, "home");
  });

  afterEach(async () => {
    for (const server of servers.splice(0).reverse()) {
      await Promise.resolve(server.stop()).catch(() => {});
    }
    for (const service of services.splice(0).reverse()) {
      await service.close().catch(() => {});
    }
    for (const host of hosts.splice(0).reverse()) {
      await host.close().catch(() => {});
    }
    removeDir(tempDir);
  });

  describe("根调用", () => {
    it("required 根调用在依赖准备与模块导入前拒绝，不产生运行记录，附字段与修复指引", async () => {
      const pkgDir = join(tempDir, "browser");
      const { marker } = writeMarkerPackage(pkgDir, { id: "test.browser", execution: "required" });
      const prepared: LocalPackagePreparationTarget[] = [];
      const host = await mountHost([pkgDir], {
        prepareLocalPackage: async (target) => {
          prepared.push(target);
        },
      });
      assert.equal((host as DefaultActionDockHost).persistentHost, false);

      const result = await host.runAction("test.browser/open", {});
      assert.equal(result.ok, false);
      if (result.ok) throw new Error("unreachable");
      assert.equal(result.error.code, CAPABILITY_UNAVAILABLE);
      assert.match(result.error.message, /Action 'test\.browser\/open' requires a persistent host \(execution 'required', declared on the package\), but this host is a one-shot execution host/);
      const details = result.error.details as Record<string, unknown>;
      assert.deepEqual(
        {
          phase: details.phase,
          reason: details.reason,
          capability: details.capability,
          packageId: details.packageId,
          actionId: details.actionId,
          execution: details.execution,
          executionSource: details.executionSource,
          persistentHost: details.persistentHost,
          callChain: details.callChain,
        },
        {
          phase: "control",
          reason: "persistent-host-required",
          capability: "sharedExecution",
          packageId: "test.browser",
          actionId: "open",
          execution: "required",
          executionSource: "package",
          persistentHost: false,
          callChain: ["test.browser/open"],
        }
      );
      assert.match(String(details.hint), /ad run test\.browser\/open --shared/);
      assert.doesNotMatch(String(details.hint), /do not re-run/i);

      assert.equal(existsSync(marker), false, "拒绝必须发生在模块导入之前");
      assert.deepEqual(prepared, [], "拒绝必须发生在依赖准备之前");
      assert.equal((await host.listRuns()).length, 0, "业务代码未执行，不产生运行记录");
      assert.equal(host.activeRunsCount, 0);
    });

    it("异步票据同样在业务代码前以失败终态返回", async () => {
      const pkgDir = join(tempDir, "browser");
      const { marker } = writeMarkerPackage(pkgDir, { id: "test.browser", execution: "required" });
      const host = await mountHost([pkgDir]);

      const ticket = await host.startAction("test.browser/open", {});
      assert.equal(ticket.status, "failed");
      const result = await ticket.result!;
      assert.equal(result.ok, false);
      if (result.ok) throw new Error("unreachable");
      assert.equal(result.error.code, CAPABILITY_UNAVAILABLE);
      assert.equal((result.error.details as any).reason, "persistent-host-required");
      assert.equal(existsSync(marker), false);
    });

    it("direct 与 prefer 在一次性宿主照常前台执行，不受能力校验影响", async () => {
      const counters = new Map<string, number>();
      const host = await mountHost([
        makeCounterPackage(
          {
            id: "test.browser",
            execution: "required",
            actions: {
              open: {},
              "parse-html": { execution: "direct" },
              fetch: { execution: "prefer" },
              click: { execution: "required" },
            },
          },
          counters
        ),
      ]);

      const spec = await host.describeAction("test.browser/fetch");
      assert.equal(spec.execution, "prefer");
      assert.equal(spec.executionSource, "action");

      const parsed = await host.runAction("test.browser/parse-html", {});
      assert.equal(parsed.ok, true, JSON.stringify(parsed));
      const fetched = await host.runAction("test.browser/fetch", {});
      assert.equal(fetched.ok, true, JSON.stringify(fetched));
      const click = await host.runAction("test.browser/click", {});
      assert.equal(click.ok, false);
      if (click.ok) throw new Error("unreachable");
      assert.equal(click.error.code, CAPABILITY_UNAVAILABLE);
      assert.equal((click.error.details as any).executionSource, "action");

      assert.deepEqual(Object.fromEntries(counters), { "parse-html": 1, fetch: 1 });
    });

    it("非法 execution 声明在两种宿主上都按 MANIFEST_INVALID 拒绝，不静默回落为 direct", async () => {
      const counters = new Map<string, number>();
      const legacyPackage = (): PackageRuntimeOptions => ({
        projectConfig: { schemaVersion: 2, id: "test.legacy", name: "legacy", version: "1.0.0", execution: "required" },
        actions: {
          run: defineAction({
            async run() {
              counters.set("run", (counters.get("run") ?? 0) + 1);
              return { ok: true };
            },
          }),
        },
        inMemory: true,
      });
      const host = await mountHost([legacyPackage()]);
      const result = await host.runAction("test.legacy/run", {});
      assert.equal(result.ok, false);
      if (result.ok) throw new Error("unreachable");
      assert.equal(result.error.code, MANIFEST_INVALID);
      assert.equal((result.error.details as any).phase, "control");
      assert.equal((result.error.details as any).packageId, "test.legacy");
      assert.equal(counters.get("run") ?? 0, 0);

      // 持久宿主同样先求值：非法声明不会因为宿主有能力被放过
      const persistent = await mountHost([legacyPackage()], { persistentHost: true });
      const persistentResult = await persistent.runAction("test.legacy/run", {});
      assert.equal(persistentResult.ok, false);
      if (persistentResult.ok) throw new Error("unreachable");
      assert.equal(persistentResult.error.code, MANIFEST_INVALID);
      assert.equal(counters.get("run") ?? 0, 0);
    });

    it("persistentHost 非布尔值在构造时拒绝", async () => {
      await assert.rejects(
        () => createActionDockHost({ persistentHost: "yes" as unknown as boolean }),
        (err: unknown) => err instanceof Error && (err as { code?: string }).code === INVALID_ARGUMENT
      );
    });

    it("持久宿主放行 required 根调用", async () => {
      const counters = new Map<string, number>();
      const host = await mountHost(
        [makeCounterPackage({ id: "test.browser", execution: "required", actions: { open: {} } }, counters)],
        { persistentHost: true }
      );
      assert.equal((host as DefaultActionDockHost).persistentHost, true);
      const result = await host.runAction("test.browser/open", {});
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(counters.get("open"), 1);
    });

    it("公开工厂：缺省一次性，hostOptions 与 runtimeOptions 两种装配均可声明持久能力", async () => {
      const counters = new Map<string, number>();
      const pkg = () => makeCounterPackage({ id: "test.browser", execution: "required", actions: { open: {} } }, counters);

      const oneShot = await createActionDock({
        packages: [pkg()],
        autoLoadCurrentProject: false,
        scanLinkedPackages: false,
        inMemory: true,
        customHome,
      });
      services.push(oneShot);
      assert.equal((oneShot as DefaultActionDockHost).persistentHost, false);
      const rejected = await oneShot.execution.run("test.browser/open", {});
      assert.equal(rejected.ok, false);
      if (rejected.ok) throw new Error("unreachable");
      assert.equal(rejected.error.code, CAPABILITY_UNAVAILABLE);

      const viaHostOptions = await createActionDock({
        hostOptions: { persistentHost: true },
        autoLoadCurrentProject: false,
        scanLinkedPackages: false,
        inMemory: true,
        customHome,
      });
      services.push(viaHostOptions);
      assert.equal((viaHostOptions as DefaultActionDockHost).persistentHost, true);

      const viaRuntimeOptions = await createActionDock({
        runtimeOptions: { ...pkg(), packageRoot: undefined },
        persistentHost: true,
        inMemory: true,
        customHome,
      });
      services.push(viaRuntimeOptions);
      assert.equal((viaRuntimeOptions as DefaultActionDockHost).persistentHost, true);
      const run = await viaRuntimeOptions.execution.run("test.browser/open", {});
      assert.equal(run.ok, true, JSON.stringify(run));
      assert.equal(counters.get("open"), 1);
    });
  });

  describe("子调用", () => {
    function makeReporter(counters: Map<string, number>, sideEffect: string, opts: { uses: string[] }) {
      return makeCounterPackage(
        {
          id: "test.reports",
          actions: {
            export: {
              uses: opts.uses,
              run: async (input: { url: string; binding?: string }, ctx: ActionContext) => {
                writeFileSync(sideEffect, "written");
                await ctx.actions.invoke("test.browser/open", { url: input.url }, input.binding ? { binding: input.binding } : undefined);
                return { exported: true };
              },
            },
          },
        },
        counters
      );
    }

    it("一次性宿主内 direct 父动作调用 required 子动作：子调用拒绝、调用链可见，父动作只执行一次且不被重跑", async () => {
      const counters = new Map<string, number>();
      const sideEffect = join(tempDir, "export.side-effect");
      const host = await mountHost([
        makeReporter(counters, sideEffect, { uses: ["test.browser/open"] }),
        makeCounterPackage({ id: "test.browser", execution: "required", actions: { open: {} } }, counters),
      ]);

      const result = await host.runAction("test.reports/export", { url: "https://example.org" });
      assert.equal(result.ok, false);
      if (result.ok) throw new Error("unreachable");
      assert.equal(result.error.code, CAPABILITY_UNAVAILABLE);
      assert.match(result.error.message, /Sub-call 'test\.browser\/open' requires a persistent host/);
      assert.match(result.error.message, /caller 'test\.reports\/export' may already have side effects and must not be re-run automatically/);
      const details = result.error.details as Record<string, unknown>;
      assert.equal(details.phase, "control");
      assert.equal(details.reason, "persistent-host-required");
      assert.equal(details.capability, "sharedExecution");
      assert.equal(details.caller, "test.reports/export");
      assert.equal(details.packageId, "test.browser");
      assert.equal(details.actionId, "open");
      assert.equal(details.executionSource, "package");
      assert.deepEqual(details.callChain, ["test.reports/export", "test.browser/open"]);
      assert.match(String(details.hint), /Declare 'test\.reports\/export' as execution 'required'/);
      assert.match(String(details.hint), /Do not re-run 'test\.reports\/export' automatically/);

      assert.equal(readFileSync(sideEffect, "utf-8"), "written", "父动作在子调用前已产生副作用");
      assert.equal(counters.get("export"), 1, "宿主只派发一次父动作");
      assert.equal(counters.get("open") ?? 0, 0, "子动作业务代码未执行");
    });

    it("未声明 uses 的子调用先按授权拒绝，不进入能力校验", async () => {
      const counters = new Map<string, number>();
      const sideEffect = join(tempDir, "export.side-effect");
      const host = await mountHost([
        makeReporter(counters, sideEffect, { uses: [] }),
        makeCounterPackage({ id: "test.browser", execution: "required", actions: { open: {} } }, counters),
      ]);
      const result = await host.runAction("test.reports/export", { url: "https://example.org" });
      assert.equal(result.ok, false);
      if (result.ok) throw new Error("unreachable");
      assert.equal(result.error.code, UNDECLARED_ACTION_DEPENDENCY);
      assert.equal(counters.get("open") ?? 0, 0);
    });

    it("持久宿主内 direct 父动作调用 required 子动作直接执行目标包", async () => {
      const counters = new Map<string, number>();
      const sideEffect = join(tempDir, "export.side-effect");
      const host = await mountHost(
        [
          makeReporter(counters, sideEffect, { uses: ["test.browser/open"] }),
          makeCounterPackage({ id: "test.browser", execution: "required", actions: { open: {} } }, counters),
        ],
        { persistentHost: true }
      );
      const result = await host.runAction("test.reports/export", { url: "https://example.org" });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(counters.get("export"), 1);
      assert.equal(counters.get("open"), 1);
    });

    it("显式绑定到远端的 required 子调用不经本地能力校验：由原目标自行校验，失败时不改投本地", async () => {
      const counters = new Map<string, number>();
      const remoteCounters = new Map<string, number>();
      const sideEffect = join(tempDir, "export.side-effect");

      // 远端为一次性宿主：在远端自身的能力校验中拒绝
      const oneShotRemote = await createActionDock({
        runtimeOptions: makeCounterPackage({ id: "test.browser", execution: "required", actions: { open: {} } }, remoteCounters),
        inMemory: true,
      });
      services.push(oneShotRemote);
      const oneShotServer = await startRemoteService(oneShotRemote, "remote-token");
      addProfile("office-oneshot", { serverUrl: oneShotServer.url, token: "remote-token" }, customHome);

      // 远端为持久宿主：绑定目标按原 Profile 执行成功
      const persistentRemote = await createActionDock({
        runtimeOptions: makeCounterPackage({ id: "test.browser", execution: "required", actions: { open: {} } }, remoteCounters),
        persistentHost: true,
        inMemory: true,
      });
      services.push(persistentRemote);
      const persistentServer = await startRemoteService(persistentRemote, "remote-token");
      addProfile("office-persistent", { serverUrl: persistentServer.url, token: "remote-token" }, customHome);

      const host = await mountHost(
        [
          makeReporter(counters, sideEffect, { uses: ["test.browser/open"] }),
          // 本地同 ID 的 direct 副本不得被改投执行
          makeCounterPackage({ id: "test.browser", execution: "direct", actions: { open: {} } }, counters),
        ],
        {
          actionBindings: {
            "test.reports": {
              "test.browser/open": {
                oneshot: { type: "remote", profile: "office-oneshot" },
                persistent: { type: "remote", profile: "office-persistent" },
              },
            },
          },
        }
      );

      const rejected = await host.runAction("test.reports/export", { url: "https://example.org", binding: "oneshot" });
      assert.equal(rejected.ok, false);
      if (rejected.ok) throw new Error("unreachable");
      assert.equal(rejected.error.code, CAPABILITY_UNAVAILABLE);
      assert.match(rejected.error.message, /Action 'test\.browser\/open' requires a persistent host/);
      const remoteError = (rejected.error.details as any).remoteError;
      assert.equal(remoteError.reason, "persistent-host-required", "错误来自远端宿主的能力校验");
      assert.equal(remoteError.packageId, "test.browser");
      assert.equal((rejected.error.details as any).callChain, undefined, "远端拒绝不是本地派发边界的调用链");
      assert.equal(counters.get("open") ?? 0, 0, "本地 direct 副本不得被改投执行");
      assert.equal(remoteCounters.get("open") ?? 0, 0);
      assert.equal(counters.get("export"), 1, "父动作只执行一次");

      const ok = await host.runAction("test.reports/export", { url: "https://example.org", binding: "persistent" });
      assert.equal(ok.ok, true, JSON.stringify(ok));
      assert.equal(remoteCounters.get("open"), 1);
      assert.equal(counters.get("open") ?? 0, 0);
      assert.equal(counters.get("export"), 2);
    });
  });

  describe("HTTP 已选宿主", () => {
    it("HTTP 执行入口沿用宿主能力：一次性宿主拒绝并透传详情，持久宿主放行", async () => {
      const counters = new Map<string, number>();
      const oneShot = await createActionDock({
        runtimeOptions: makeCounterPackage(
          { id: "test.browser", execution: "required", actions: { open: {}, "parse-html": { execution: "direct" } } },
          counters
        ),
        inMemory: true,
      });
      services.push(oneShot);
      const oneShotServer = await startRemoteService(oneShot, "remote-token");

      const oneShotClient = await connectActionDock(oneShotServer.url, { token: "remote-token" });
      services.push(oneShotClient);
      const rejected = await oneShotClient.execution.run("test.browser/open", {});
      assert.equal(rejected.ok, false);
      if (rejected.ok) throw new Error("unreachable");
      assert.equal(rejected.error.code, CAPABILITY_UNAVAILABLE);
      assert.equal((rejected.error.details as any).reason, "persistent-host-required");
      assert.match(String((rejected.error.details as any).hint), /ad run test\.browser\/open --shared/);
      // 普通 direct 经已选 HTTP 宿主照常执行
      const direct = await oneShotClient.execution.run("test.browser/parse-html", {});
      assert.equal(direct.ok, true, JSON.stringify(direct));
      assert.deepEqual(Object.fromEntries(counters), { "parse-html": 1 });

      const persistent = await createActionDock({
        runtimeOptions: makeCounterPackage({ id: "test.browser", execution: "required", actions: { open: {} } }, counters),
        persistentHost: true,
        inMemory: true,
      });
      services.push(persistent);
      const persistentServer = await startRemoteService(persistent, "remote-token");
      const persistentClient = await connectActionDock(persistentServer.url, { token: "remote-token" });
      services.push(persistentClient);
      const spec = await persistentClient.discovery.describeAction("test.browser/open");
      assert.equal(spec.execution, "required");
      assert.equal(spec.executionSource, "package");
      const run = await persistentClient.execution.run("test.browser/open", {});
      assert.equal(run.ok, true, JSON.stringify(run));
      assert.equal(counters.get("open"), 1);
    });
  });
});
