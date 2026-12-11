import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ActionContext, defineAction } from "@actiondock/sdk";
import { createPackageRuntime } from "../src/package";
import { createPackageIdentity } from "../src/runtime/identity";
import { createActionDockHost, DefaultActionDockHost } from "../src/host";
import { createNodePlatform } from "../src/platform";
import { MemoryProcessDriver } from "../src/process/driver";
import { INVALID_ACTION_REF, PROJECT_RECOVERY_REQUIRED, SERVICE_CLOSED } from "../src/errors";

describe("ActionDockHost 多包宿主容器", () => {
  it("初始化并支持 PackageRuntime 实例与 PackageRuntimeOptions 配置混合注册", async () => {
    const mathAddAction = defineAction({
      run: (input: { a: number; b: number }) => ({ sum: input.a + input.b }),
    });

    const appA = await createPackageRuntime({
      projectConfig: {
        id: "pkg.math",
        name: "数学计算包",
        version: "1.0.0",
      },
      actions: { add: mathAddAction },
      inMemory: true,
    });

    const host = await createActionDockHost({
      packages: [
        appA,
        {
          projectConfig: {
            id: "pkg.string",
            name: "字符串工具包",
            version: "1.0.0",
          },
          actions: {
            concat: defineAction({
              run: (input: { a: string; b: string }) => ({ result: `${input.a}${input.b}` }),
            }),
          },
          inMemory: true,
        },
      ],
      autoLoadCurrentProject: false,
    });

    assert.ok(host instanceof DefaultActionDockHost);
    const apps = host.listRuntimes();
    assert.strictEqual(apps.length, 2);

    const mathApp = host.getRuntime("pkg.math");
    assert.notStrictEqual(mathApp, undefined);
    assert.strictEqual(mathApp?.packageId, "pkg.math");

    const strApp = host.getRuntime("pkg.string");
    assert.notStrictEqual(strApp, undefined);
    assert.strictEqual(strApp?.packageId, "pkg.string");

    const unknownApp = host.getRuntime("pkg.unknown");
    assert.strictEqual(unknownApp, undefined);

    const infoList = await host.info();
    assert.strictEqual(infoList.length, 2);
    const ids = infoList.map((i) => i.id).sort();
    assert.deepStrictEqual(ids, ["pkg.math", "pkg.string"]);

    await host.close();
  });

  it("当仅传入 PackageRuntime 内存实例且未显式指定 inMemory 时，Host 全局存储自动继承内存模式", async () => {
    const appA = await createPackageRuntime({
      projectConfig: { id: "pkg.inmem-a", name: "InMem A", actions: {} },
      inMemory: true,
    });
    const appB = await createPackageRuntime({
      projectConfig: { id: "pkg.inmem-b", name: "InMem B", actions: {} },
      inMemory: true,
    });

    const host = await createActionDockHost({
      packages: [appA, appB],
      autoLoadCurrentProject: false,
    });

    assert.strictEqual(appA.inMemory, true);
    assert.strictEqual(appB.inMemory, true);
    const globalStorage = (host as any).getGlobalStorage();
    assert.strictEqual((globalStorage as any).dbPath, ":memory:");

    await host.close();
  });

  it("支持通过 projectRoot 自动加载当前工程及重复包注册冲突校验", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "actiondock-host-proj-"));

    try {
      writeFileSync(
        join(tempDir, "actiondock.json"),
        JSON.stringify(
          {
            id: "pkg.auto",
            name: "自动加载工程",
            version: "1.2.0",
          },
          null,
          2
        )
      );

      const host = await createActionDockHost({
        projectRoot: tempDir,
        autoLoadCurrentProject: true,
        inMemory: true,
      });

      const autoApp = host.getRuntime("pkg.auto");
      assert.notStrictEqual(autoApp, undefined);
      assert.strictEqual(autoApp?.packageId, "pkg.auto");

      // 注册同名冲突包抛出异常
      const duplicateApp = await createPackageRuntime({
        projectConfig: {
          id: "pkg.auto",
          name: "同名冲突包",
          version: "1.2.0",
        },
        inMemory: true,
      });

      assert.throws(() => host.registerRuntime(duplicateApp),
        /Package ID conflict: package 'pkg\.auto' is already registered in host/
      );

      // 重复注册同一实例为幂等无害操作
      host.registerRuntime(autoApp!);

      await duplicateApp.close();
      await host.close();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("静态列出全量 Actions 与条件过滤，支持短名与完全限定引用查询", async () => {
    const actionA = defineAction({
      run: () => ({ found: true }),
    });

    const actionB = defineAction({
      run: () => ({ created: true }),
    });

    const actionC = defineAction({
      run: () => ({ users: [] }),
    });

    const host = await createActionDockHost({
      packages: [
        {
          projectConfig: {
            id: "pkg.items",
            name: "资源包",
            version: "1.0.0",
            actions: {
              search: { entry: "", description: "搜索资源", tags: ["query", "index"] },
              create: { entry: "", description: "创建资源", tags: ["mutation"] },
            },
          },
          actions: { search: actionA, create: actionB },
          inMemory: true,
        },
        {
          projectConfig: {
            id: "pkg.users",
            name: "用户包",
            version: "1.0.0",
            actions: {
              search: { entry: "", description: "用户搜索", tags: ["user", "query"] },
            },
          },
          actions: { search: actionC },
          inMemory: true,
        },
      ],
      autoLoadCurrentProject: false,
    });

    // 1. 全量列出 Actions 带有完全限定标识
    const allActions = await host.listActions();
    assert.strictEqual(allActions.length, 3);
    const allIds = allActions.map((a) => a.id).sort();
    assert.deepStrictEqual(allIds, ["pkg.items/create", "pkg.items/search", "pkg.users/search"]);

    // 2. 标签过滤
    const queryActions = await host.listActions({ tags: ["query"] });
    assert.strictEqual(queryActions.length, 2);

    // 3. 关键词过滤
    const userActions = await host.listActions({ query: "用户" });
    assert.strictEqual(userActions.length, 1);
    assert.strictEqual(userActions[0].id, "pkg.users/search");

    // 4. 前缀过滤
    const prefixActions = await host.listActions({ prefix: "pkg.items/" });
    assert.strictEqual(prefixActions.length, 2);

    // 5. 完全限定 describeAction
    const specExact = await host.describeAction("pkg.items/search");
    assert.strictEqual(specExact.id, "search");
    assert.strictEqual(specExact.description, "搜索资源");

    // 6. 唯一短标识符 describeAction
    const specUnique = await host.describeAction("create");
    assert.strictEqual(specUnique.id, "create");

    // 7. 冲突短标识符 describeAction 抛出歧义异常
    await assert.rejects(host.describeAction("search"), /AMBIGUOUS_ACTION_REF/);

    // 8. 不存在的 Action 抛出异常
    await assert.rejects(host.describeAction("missing"), /ACTION_NOT_FOUND/);
    await assert.rejects(host.describeAction("pkg.none/action"), /Package 'pkg\.none' not found in host/);

    await host.close();
  });

  it("支持跨包规程 Playbooks 检索与详细查询", async () => {
    const tempDirA = mkdtempSync(join(tmpdir(), "actiondock-host-pba-"));
    const tempDirB = mkdtempSync(join(tmpdir(), "actiondock-host-pbb-"));

    try {
      const pbDirA = join(tempDirA, "playbooks");
      mkdirSync(pbDirA, { recursive: true });
      writeFileSync(
        join(pbDirA, "deploy.md"),
        `---
id: deploy
description: 部署生产环境
actions:
  - build
---

# 部署规程指南
`
      );

      const pbDirB = join(tempDirB, "playbooks");
      mkdirSync(pbDirB, { recursive: true });
      writeFileSync(
        join(pbDirB, "backup.md"),
        `---
id: backup
description: 备份数据库
actions:
  - dump
---

# 备份操作指南
`
      );

      writeFileSync(
        join(tempDirA, "actiondock.json"),
        JSON.stringify({
          schemaVersion: 2,
          id: "ops.deploy",
          name: "部署包",
          version: "1.0.0",
          playbooks: {
            deploy: {
              entry: "playbooks/deploy.md",
              description: "部署生产环境",
              actions: ["build"],
            },
          },
        })
      );

      writeFileSync(
        join(tempDirB, "actiondock.json"),
        JSON.stringify({
          schemaVersion: 2,
          id: "ops.backup",
          name: "备份包",
          version: "1.0.0",
          playbooks: {
            backup: {
              entry: "playbooks/backup.md",
              description: "备份数据库",
              actions: ["dump"],
            },
          },
        })
      );

      const host = await createActionDockHost({
        packages: [
          {
            packageRoot: tempDirA,
            projectConfig: { id: "ops.deploy", name: "部署包", version: "1.0.0", playbooksDir: "playbooks" },
            inMemory: true,
          },
          {
            packageRoot: tempDirB,
            projectConfig: { id: "ops.backup", name: "备份包", version: "1.0.0", playbooksDir: "playbooks" },
            inMemory: true,
          },
        ],
        autoLoadCurrentProject: false,
      });

      const playbooks = await host.listPlaybooks();
      assert.strictEqual(playbooks.length, 2);
      const pbIds = playbooks.map((p) => p.id).sort();
      assert.deepStrictEqual(pbIds, ["ops.backup/backup", "ops.deploy/deploy"]);

      const deploySpec = await host.describePlaybook("ops.deploy/deploy");
      assert.strictEqual(deploySpec.id, "deploy");
      assert.ok((deploySpec.content).includes("# 部署规程指南"));

      const backupSpec = await host.describePlaybook("backup");
      assert.strictEqual(backupSpec.id, "backup");
      assert.ok((backupSpec.content).includes("# 备份操作指南"));

      await assert.rejects(host.describePlaybook("nonexistent"), /not found in any registered package/);

      await host.close();
    } finally {
      rmSync(tempDirA, { recursive: true, force: true });
      rmSync(tempDirB, { recursive: true, force: true });
    }
  });

  it("支持跨包完全限定引用路由执行与异步票据启动", async () => {
    const calcAction = defineAction({
      run: (input: { x: number; y: number }) => ({ val: input.x * input.y }),
    });

    const host = await createActionDockHost({
      packages: [
        {
          projectConfig: { id: "service.math", name: "计算服务", version: "1.0.0" },
          actions: { multiply: calcAction },
          inMemory: true,
        },
      ],
      autoLoadCurrentProject: false,
    });

    // 1. 同步执行 runAction
    const syncRes = await host.runAction("service.math/multiply", { x: 6, y: 7 });
    assert.strictEqual(syncRes.ok, true);
    if (syncRes.ok) {
      assert.deepStrictEqual(syncRes.data, { val: 42 });
    }

    // 2. 异步执行 startAction
    const ticket = await host.startAction("service.math/multiply", { x: 8, y: 9 });
    assert.notStrictEqual(ticket.runId, undefined);
    assert.strictEqual(ticket.status, "running");

    const asyncRes = await ticket.result!;
    assert.strictEqual(asyncRes.ok, true);
    if (asyncRes.ok) {
      assert.deepStrictEqual(asyncRes.data, { val: 72 });
    }

    // 3. 通过 getRun 检索运行详情
    const run = await host.getRun(ticket.runId);
    assert.notStrictEqual(run, undefined);
    assert.strictEqual(run?.id, ticket.runId);
    assert.strictEqual(run?.status, "success");
    assert.deepStrictEqual(run?.output, { val: 72 });

    // 4. 调用不存在的包返回结构化错误
    const badPkgRes = await host.runAction("unknown.pkg/action", {});
    assert.strictEqual(badPkgRes.ok, false);
    if (!badPkgRes.ok) {
      assert.strictEqual(badPkgRes.error?.code, "PACKAGE_NOT_FOUND");
    }

    // 5. 调用不存在的动作返回结构化错误
    const badActRes = await host.runAction("service.math/not-exist", {});
    assert.strictEqual(badActRes.ok, false);
    if (!badActRes.ok) {
      assert.strictEqual(badActRes.error?.code, "ACTION_NOT_FOUND");
    }

    await host.close();
  });

  it("声明 uses 时跨包调用成功执行，未声明 uses 时返回 UNDECLARED_ACTION_DEPENDENCY", async () => {
    // 目标工作服务
    const workerAction = defineAction({
      run: (input: { num: number }) => ({ result: input.num * 10 }),
    });

    // 声明了 uses 的调用者动作
    const declaredCallerAction = defineAction({
      run: async (input: { val: number }, ctx: ActionContext) => {
        const res = await ctx.actions.invoke("service.worker/worker-task", { num: input.val });
        return { callerOutput: res };
      },
    });

    // 未声明 uses 的调用者动作
    const undeclaredCallerAction = defineAction({
      run: async (input: { val: number }, ctx: ActionContext) => {
        const res = await ctx.actions.invoke("service.worker/worker-task", { num: input.val });
        return { callerOutput: res };
      },
    });

    const host = await createActionDockHost({
      packages: [
        {
          projectConfig: { id: "service.worker", name: "工作服务", version: "1.0.0" },
          actions: { "worker-task": workerAction },
          inMemory: true,
        },
        {
          projectConfig: {
            id: "service.caller",
            name: "调用者服务",
            version: "1.0.0",
            actions: {
              "declared-caller": {
                entry: "",
                uses: ["service.worker/worker-task"],
              },
              "undeclared-caller": {
                entry: "",
                uses: [],
              },
            },
          },
          actions: {
            "declared-caller": declaredCallerAction,
            "undeclared-caller": undeclaredCallerAction,
          },
          inMemory: true,
        },
      ],
      autoLoadCurrentProject: false,
    });

    // 1. 已声明依赖的动作成功执行
    const successRes = await host.runAction("service.caller/declared-caller", { val: 5 });
    assert.strictEqual(successRes.ok, true);
    if (successRes.ok) {
      assert.deepStrictEqual(successRes.data, { callerOutput: { result: 50 } });
    }

    // 2. 未声明依赖的动作执行失败并返回 UNDECLARED_ACTION_DEPENDENCY
    const failedRes = await host.runAction("service.caller/undeclared-caller", { val: 5 });
    assert.strictEqual(failedRes.ok, false);
    if (!failedRes.ok) {
      assert.strictEqual(failedRes.error.code, "UNDECLARED_ACTION_DEPENDENCY");
      assert.ok((failedRes.error.message).includes("Undeclared cross-package dependency"));
    }

    await host.close();
  });

  it("跨包调用继承调用方租户与用户，并使用目标包的真实 packageInstanceId 与 generationId", async () => {
    const workerAction = defineAction({
      run: async (_input: unknown, ctx: ActionContext) => {
        return {
          workerOwner: (ctx.process as any).owner,
        };
      },
    });

    const callerAction = defineAction({
      run: async (_input: unknown, ctx: ActionContext) => {
        const workerRes = await ctx.actions.invoke("target.worker/do-work", {});
        return {
          callerOwner: (ctx.process as any).owner,
          workerRes,
        };
      },
    });

    const host = await createActionDockHost({
      platform: createNodePlatform({ name: "test", processDriver: new MemoryProcessDriver() }),
      packages: [
        {
          projectConfig: { id: "target.worker", name: "Worker", version: "1.0.0" },
          identity: createPackageIdentity({
            id: "target.worker",
            instanceId: "target-worker-inst-9",
            generation: "target-worker-gen-3",
          }),
          actions: { "do-work": workerAction },
          inMemory: true,
        },
        {
          projectConfig: {
            id: "source.caller",
            name: "Caller",
            version: "1.0.0",
            actions: {
              "call-worker": {
                entry: "",
                uses: ["target.worker/do-work"],
              },
            },
          },
          identity: createPackageIdentity({
            id: "source.caller",
            instanceId: "source-caller-inst-1",
            generation: "source-caller-gen-1",
          }),
          actions: { "call-worker": callerAction },
          inMemory: true,
        },
      ],
      autoLoadCurrentProject: false,
    });

    const callerApp = host.getRuntime("source.caller")!;
    const testRunId = "run-caller-test";
    const ticket = await callerApp.startInvocation("call-worker", {}, {
      runId: testRunId,
      rootRunId: testRunId,
      callStack: [],
      package: callerApp.identity,
      signal: new AbortController().signal,
      owner: {
        tenantId: "tenant-corp-1",
        principalId: "user-alice",
        packageInstanceId: "custom-caller-inst",
        generationId: "custom-caller-gen",
      },
    });
    const res = await ticket.result!;
    assert.strictEqual(res.ok, true);
    const data = (res as any).data;
    assert.deepStrictEqual(data.callerOwner, {
      tenantId: "tenant-corp-1",
      principalId: "user-alice",
      packageInstanceId: "custom-caller-inst",
      generationId: "custom-caller-gen",
    });
    assert.deepStrictEqual(data.workerRes.workerOwner, {
      tenantId: "tenant-corp-1",
      principalId: "user-alice",
      packageInstanceId: "target-worker-inst-9",
      generationId: "target-worker-gen-3",
    });

    await host.close();
  });

  it("统一限制调用深度与根运行子任务数配额", async () => {
    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => {
      releaseGate = r;
    });

    const stepA = defineAction({
      run: async (_input, ctx) => ctx.actions.invoke("pkg.depth/stepB", {}),
    });
    const stepB = defineAction({
      run: async (_input, ctx) => ctx.actions.invoke("pkg.depth/stepC", {}),
    });
    const stepC = defineAction({
      run: async (_input, ctx) => ctx.actions.invoke("pkg.depth/stepD", {}),
    });
    const stepD = defineAction({
      run: async () => ({ done: true }),
    });

    const slowAction = defineAction({
      run: async () => {
        await gate;
        return { finished: true };
      },
    });

    const rootParallelAction = defineAction({
      run: async (_input, ctx) => {
        const p1 = ctx.actions.invoke("pkg.depth/slow", {});
        const p2 = ctx.actions.invoke("pkg.depth/slow", {});
        try {
          await ctx.actions.invoke("pkg.depth/slow", {});
          return { error: null };
        } catch (err: any) {
          return { error: { code: err.code, message: err.message } };
        } finally {
          releaseGate();
          await Promise.allSettled([p1, p2]);
        }
      },
    });

    const host = await createActionDockHost({
      packages: [
        {
          projectConfig: {
            id: "pkg.depth",
            name: "深度测试包",
            version: "1.0.0",
            actions: {
              stepA: { entry: "" },
              stepB: { entry: "" },
              stepC: { entry: "" },
              stepD: { entry: "" },
              slow: { entry: "" },
              rootParallel: { entry: "" },
            },
          },
          actions: {
            stepA,
            stepB,
            stepC,
            stepD,
            slow: slowAction,
            rootParallel: rootParallelAction,
          },
          inMemory: true,
        },
      ],
      maxCallDepth: 3,
      maxSubRuns: 2,
      autoLoadCurrentProject: false,
    });

    // 1. 调用深度测试：A -> B -> C -> D 超过 maxCallDepth (3)
    const depthRes = await host.runAction("pkg.depth/stepA", {});
    assert.strictEqual(depthRes.ok, false);
    if (!depthRes.ok) {
      assert.strictEqual(depthRes.error.code, "ACTION_CALL_CYCLE");
    }

    // 2. 子任务限额测试：maxSubRuns: 2，第 3 个并发子任务被拒
    const quotaRes = await host.runAction("pkg.depth/rootParallel", {});
    assert.strictEqual(quotaRes.ok, true);
    if (quotaRes.ok) {
      const data = quotaRes.data as any;
      assert.strictEqual(data.error?.code, "ACTION_SUBRUN_LIMIT");
    }

    await host.close();
  });

  it("支持 cancelRun 任务取消、events 事件流订阅与 close 优雅收尾", async () => {
    let cancelled = false;
    const longAction = defineAction({
      run: async (_input: unknown, ctx: ActionContext) => {
        ctx.log.info("long task running");
        ctx.signal.addEventListener("abort", () => {
          cancelled = true;
        });
        for (let i = 0; i < 20; i++) {
          if (ctx.signal.aborted) {
            cancelled = true;
            throw new Error("aborted");
          }
          await new Promise((r) => setTimeout(r, 20));
        }
        return { success: true };
      },
    });

    const host = await createActionDockHost({
      packages: [
        {
          projectConfig: { id: "pkg.lifecycle", name: "生命周期包", version: "1.0.0" },
          actions: { "long-task": longAction },
          inMemory: true,
        },
      ],
      autoLoadCurrentProject: false,
    });

    const ticket = await host.startAction("pkg.lifecycle/long-task", {});
    assert.notStrictEqual(ticket.runId, undefined);

    const receivedEvents: any[] = [];
    const eventPromise = (async () => {
      for await (const evt of host.events(ticket.runId)) {
        receivedEvents.push(evt);
        if (evt.type === "finish") break;
      }
    })();

    await new Promise((r) => setTimeout(r, 30));
    const cancelRes = await host.cancelRun(ticket.runId, "用户终止");
    assert.strictEqual(cancelRes.outcome, "requested");

    const res = await ticket.result!;
    assert.strictEqual(res.ok, false);
    assert.strictEqual(cancelled, true);

    await eventPromise;
    assert.strictEqual(receivedEvents.some((e) => e.type === "status"), true);
    assert.strictEqual(receivedEvents.some((e) => e.type === "finish"), true);

    // 取消不存在的任务
    const missingCancel = await host.cancelRun("unknown-run-id");
    assert.strictEqual(missingCancel.outcome, "not_found");

    // 优雅关闭
    await host.close();
    await assert.rejects(host.runAction("pkg.lifecycle/long-task", {}), 
      /ActionDockHost is closed: new tasks rejected/
    );
  });

  it("支持通过软链接的 ~/.actiondock 目录正常装载链接包并执行 (OpenClaw 软链场景)", async () => {
    const { symlinkSync } = await import("node:fs");
    const tempBase = mkdtempSync(join(tmpdir(), "ad-host-symlink-test-"));
    try {
      // 真实目标目录
      const realTarget = join(tempBase, "openclaw", ".actiondock");
      mkdirSync(realTarget, { recursive: true });

      // 宿主伪造家目录，内建软链: fakeHome/.actiondock -> realTarget
      const fakeHome = join(tempBase, "fakehome");
      mkdirSync(fakeHome, { recursive: true });
      const symlinkHome = join(fakeHome, ".actiondock");
      symlinkSync(realTarget, symlinkHome);

      // 创建一个外部包工程
      const pkgDir = join(tempBase, "my-external-pkg");
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(
        join(pkgDir, "actiondock.json"),
        JSON.stringify({
          id: "openclaw.test-tool",
          name: "OpenClaw 测试工具",
          version: "1.0.0",
          actions: {
            greet: {
              description: "问候 Action",
            },
          },
        })
      );

      // 在注册表中登记该链接包
      const registryPath = join(symlinkHome, "registry.json");
      writeFileSync(
        registryPath,
        JSON.stringify({
          version: "2.0.0",
          packages: {
            "openclaw.test-tool": {
              id: "openclaw.test-tool",
              name: "OpenClaw 测试工具",
              version: "1.0.0",
              path: pkgDir,
              linkedAt: new Date().toISOString(),
            },
          },
        })
      );

      // 启动 Host，开启扫描链接包
      const host = await createActionDockHost({
        scanLinkedPackages: true,
        customHome: fakeHome,
        autoLoadCurrentProject: false,
      });

      // 验证 Host 成功装载该链接包（未被静默丢弃）
      const app = host.getRuntime("openclaw.test-tool");
      assert.notStrictEqual(app, undefined);
      assert.strictEqual(app?.packageId, "openclaw.test-tool");

      // 验证 describeAction 能够正常调阅
      const spec = await host.describeAction("openclaw.test-tool/greet");
      assert.strictEqual(spec.description, "问候 Action");

      await host.close();
    } finally {
      rmSync(tempBase, { recursive: true, force: true });
    }
  });

  it("当链接包损坏或路径不存在时，输出告警日志并在调阅时透传精准失败原因", async () => {
    const tempBase = mkdtempSync(join(tmpdir(), "ad-host-failed-link-test-"));
    try {
      const fakeHome = join(tempBase, "fakehome");
      const adHome = join(fakeHome, ".actiondock");
      mkdirSync(adHome, { recursive: true });

      // 注册表中登记一个物理不存在的路径
      const nonExistentPath = join(tempBase, "does-not-exist");
      writeFileSync(
        join(adHome, "registry.json"),
        JSON.stringify({
          version: "2.0.0",
          packages: {
            "broken.pkg": {
              id: "broken.pkg",
              name: "损坏包",
              version: "1.0.0",
              path: nonExistentPath,
              linkedAt: new Date().toISOString(),
            },
          },
        })
      );

      const warnings: string[] = [];
      const mockLogger = {
        debug: () => {},
        info: () => {},
        warn: (msg: string) => warnings.push(msg),
        error: () => {},
      };

      const host = await createActionDockHost({
        scanLinkedPackages: true,
        customHome: fakeHome,
        autoLoadCurrentProject: false,
        logger: mockLogger,
      });

      // 应该记录了警告日志
      assert.strictEqual(warnings.some((w) => w.includes("broken.pkg")), true);

      // 调用 describeAction 时，错误信息必须携带具体的失败原因与路径
      await assert.rejects(host.describeAction("broken.pkg/any-action"), 
        /broken\.pkg.*failed to load.*does-not-exist/
      );

      // 调用 runAction 时，错误信息亦必须透传
      const res = await host.runAction("broken.pkg/any-action", {});
      assert.strictEqual(res.ok, false);
      if (!res.ok) {
        assert.ok(/broken\.pkg.*failed to load.*does-not-exist/.test(res.error.message));
      }

      await host.close();
    } finally {
      rmSync(tempBase, { recursive: true, force: true });
    }
  });

  it("当工程存在待恢复事务且恢复失败时，createActionDockHost 抛出异常阻止 Host 启动", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ad-host-recovery-fail-"));

    try {
      writeFileSync(
        join(tempDir, "actiondock.json"),
        JSON.stringify({
          id: "pkg.recovery-fail",
          name: "事务恢复失败工程",
          version: "1.0.0",
        })
      );

      // 构造待恢复事务
      const txDir = join(tempDir, ".actiondock", "transactions", "tx-crash-fail");
      const snapDir = join(txDir, "snapshot");
      mkdirSync(snapDir, { recursive: true });

      // 快照中包含 package.json
      writeFileSync(
        join(snapDir, "package.json"),
        JSON.stringify({
          name: "pkg.recovery-fail",
          dependencies: { "unmatched-dep-xyz": "1.0.0" },
        })
      );

      writeFileSync(
        join(txDir, "transaction.json"),
        JSON.stringify({
          id: "tx-crash-fail",
          status: "pending",
          createdAt: Date.now(),
          files: [{ name: "package.json", existed: true }],
        })
      );

      // 准备冲突的 package.json 与 package-lock.json，确保冻结安装直接报错
      writeFileSync(
        join(tempDir, "package.json"),
        JSON.stringify({
          name: "pkg.recovery-fail",
          dependencies: { "unmatched-dep-xyz": "1.0.0" },
        })
      );
      writeFileSync(
        join(tempDir, "package-lock.json"),
        JSON.stringify({ name: "pkg.recovery-fail", lockfileVersion: 3 })
      );

      // 验证 createActionDockHost 抛出异常并阻止 Host 启动
      let caughtError: any;
      try {
        await createActionDockHost({
          projectRoot: tempDir,
          autoLoadCurrentProject: true,
        });
      } catch (err) {
        caughtError = err;
      }

      assert.notStrictEqual(caughtError, undefined);
      assert.strictEqual(caughtError?.code, "PROJECT_RECOVERY_REQUIRED");
      assert.ok((caughtError?.message).includes("PROJECT_RECOVERY_REQUIRED"));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("当 project.lock 被活跃 PID 持有时，createActionDockHost 抛出 PROJECT_BUSY 异常，且 new DefaultActionDockHost 仅执行轻量装配并给出警告", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ad-host-lock-busy-"));
    const dummyChild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });

    try {
      writeFileSync(
        join(tempDir, "actiondock.json"),
        JSON.stringify({
          id: "pkg.busy-test",
          name: "并发锁测试工程",
          version: "1.0.0",
        })
      );

      const lockDir = join(tempDir, ".actiondock", "project.lock");
      mkdirSync(lockDir, { recursive: true });
      const lockInfo = {
        pid: dummyChild.pid,
        sessionToken: "active-holder-token",
        createdAt: Date.now(),
      };
      writeFileSync(join(lockDir, "metadata.json"), JSON.stringify(lockInfo, null, 2), "utf-8");

      // 验证 createActionDockHost 抛出 PROJECT_BUSY 异常
      let createErr: any;
      try {
        await createActionDockHost({
          projectRoot: tempDir,
          autoLoadCurrentProject: true,
        });
      } catch (err) {
        createErr = err;
      }

      assert.notStrictEqual(createErr, undefined);
      assert.strictEqual(createErr?.code, "PROJECT_BUSY");
      assert.ok((createErr?.message).includes(
        "PROJECT_BUSY: Project directory is locked by another active process holding project.lock"
      ));

      // 验证 new DefaultActionDockHost 仅执行轻量装配，不触碰文件锁并记录警告
      const warnings: string[] = [];
      const testLogger = {
        warn: (msg: string) => warnings.push(msg),
      };

      const minimalHost = new DefaultActionDockHost({
        projectRoot: tempDir,
        autoLoadCurrentProject: true,
        logger: testLogger as any,
      });

      assert.notStrictEqual(minimalHost, undefined);
      assert.ok(warnings.some((w) => w.includes("minimal object assembly")));
    } finally {
      try {
        dummyChild.kill("SIGKILL");
      } catch {}
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("当 createActionDockHost 因 PROJECT_BUSY 抛出异常时，妥善释放 dataDirLock 且后续实例可立刻获取该数据目录", async () => {
    const tempProjDir = mkdtempSync(join(tmpdir(), "ad-host-lock-release-proj-"));
    const tempDataDir = mkdtempSync(join(tmpdir(), "ad-host-lock-release-data-"));
    const dummyChild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });

    try {
      writeFileSync(
        join(tempProjDir, "actiondock.json"),
        JSON.stringify({
          id: "pkg.release-busy-test",
          name: "释放锁测试工程",
          version: "1.0.0",
        })
      );

      const lockDir = join(tempProjDir, ".actiondock", "project.lock");
      mkdirSync(lockDir, { recursive: true });
      const lockInfo = {
        pid: dummyChild.pid,
        sessionToken: "active-holder-token",
        createdAt: Date.now(),
      };
      writeFileSync(join(lockDir, "metadata.json"), JSON.stringify(lockInfo, null, 2), "utf-8");

      // 初始化 Host 失败（因 project.lock 被占用）
      let createErr: any;
      try {
        await createActionDockHost({
          projectRoot: tempProjDir,
          dataDir: tempDataDir,
          autoLoadCurrentProject: true,
        });
      } catch (err) {
        createErr = err;
      }

      assert.notStrictEqual(createErr, undefined);
      assert.strictEqual(createErr?.code, "PROJECT_BUSY");

      // 验证 tempDataDir 上的 dataDirLock 已被妥善释放，未在磁盘遗留锁目录
      const dataLockPath = join(tempDataDir, ".actiondock.data.lock");
      assert.strictEqual(existsSync(dataLockPath), false);

      // 验证后续实例可以立刻获取该数据目录，绝无 DATA_DIR_IN_USE
      const subsequentHost = await createActionDockHost({
        dataDir: tempDataDir,
        autoLoadCurrentProject: false,
      });
      assert.notStrictEqual(subsequentHost, undefined);
      await subsequentHost.close();
      assert.strictEqual(existsSync(dataLockPath), false);
    } finally {
      try {
        dummyChild.kill("SIGKILL");
      } catch {}
      rmSync(tempProjDir, { recursive: true, force: true });
      rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  it("当 createActionDockHost 因包加载失败抛出异常时，妥善释放 dataDirLock 并安全关闭已注册子 app", async () => {
    const tempDataDir = mkdtempSync(join(tmpdir(), "ad-host-fail-load-data-"));

    try {
      let createErr: any;
      try {
        await createActionDockHost({
          dataDir: tempDataDir,
          packages: [
            {
              projectConfig: {
                id: "pkg.good",
                name: "正常包",
                version: "1.0.0",
              },
              inMemory: true,
            },
            {
              projectConfig: {
                id: "pkg.good",
                name: "冲突包",
                version: "1.0.0",
              },
              inMemory: true,
            },
          ],
          autoLoadCurrentProject: false,
        });
      } catch (err) {
        createErr = err;
      }

      assert.notStrictEqual(createErr, undefined);
      assert.ok((createErr?.message).includes("Package ID conflict"));

      // 验证 dataDirLock 已被妥善释放
      const dataLockPath = join(tempDataDir, ".actiondock.data.lock");
      assert.strictEqual(existsSync(dataLockPath), false);

      // 后续实例可立刻获取该数据目录
      const hostOk = await createActionDockHost({
        dataDir: tempDataDir,
        autoLoadCurrentProject: false,
      });
      assert.notStrictEqual(hostOk, undefined);
      await hostOk.close();
    } finally {
      rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  it("当直接构造 new DefaultActionDockHost 并在端口方法调用中惰性初始化失败时，统一回滚并释放数据目录排他锁", async () => {
    const tempProjDir = mkdtempSync(join(tmpdir(), "ad-host-lazy-corrupt-proj-"));
    const tempDataDir = mkdtempSync(join(tmpdir(), "ad-host-lazy-fail-data-"));

    try {
      // 写入损坏的 actiondock.json 配置
      writeFileSync(join(tempProjDir, "actiondock.json"), "{ invalid json syntax", "utf-8");

      // 直接实例化 Host，此时由于惰性加载不会立即报错
      const directHost = new DefaultActionDockHost({
        projectRoot: tempProjDir,
        dataDir: tempDataDir,
        autoLoadCurrentProject: true,
      });

      // 调用端口方法触发惰性初始化，断言其捕获预期解析失败
      await assert.rejects(
        async () => {
          await directHost.discovery.listActions();
        }
      );

      // 验证数据目录排他锁已妥善释放，未残留锁文件目录
      const dataLockPath = join(tempDataDir, ".actiondock.data.lock");
      assert.strictEqual(existsSync(dataLockPath), false);

      // 验证失败后的实例已被置为已关闭状态，再次调用报错 SERVICE_CLOSED
      await assert.rejects(
        async () => {
          await directHost.discovery.listActions();
        },
        (err: any) => err?.code === "SERVICE_CLOSED"
      );

      // 紧接着在同一数据目录再次创建新的 Host 实例，断言其成功获取排他锁，绝不抛出 DATA_DIR_IN_USE
      const subsequentHost = new DefaultActionDockHost({
        dataDir: tempDataDir,
        autoLoadCurrentProject: false,
      });
      const actions = await subsequentHost.discovery.listActions();
      assert.ok(Array.isArray(actions));
      await subsequentHost.close();
      assert.strictEqual(existsSync(dataLockPath), false);
    } finally {
      rmSync(tempProjDir, { recursive: true, force: true });
      rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  it("当工程存在崩溃悬挂事务时，createActionDockHost 自动完成事务恢复并正常启动，而直接构造仅完成轻量装配", async () => {
    const tempProjDir = mkdtempSync(join(tmpdir(), "ad-host-pending-tx-proj-"));
    const tempDataDir = mkdtempSync(join(tmpdir(), "ad-host-pending-tx-data-"));

    try {
      writeFileSync(
        join(tempProjDir, "actiondock.json"),
        JSON.stringify({
          id: "pkg.pending-tx",
          name: "崩溃事务测试工程",
          version: "1.0.0",
        })
      );
      writeFileSync(
        join(tempProjDir, "package.json"),
        JSON.stringify({
          name: "pkg.pending-tx",
          version: "1.0.0",
        })
      );

      // 写入悬挂事务
      const txDir = join(tempProjDir, ".actiondock", "transactions", "tx-crash-pending");
      mkdirSync(txDir, { recursive: true });
      writeFileSync(
        join(txDir, "transaction.json"),
        JSON.stringify({
          id: "tx-crash-pending",
          status: "pending",
          createdAt: Date.now(),
          files: [{ name: "package.json", existed: true }],
        })
      );

      // 验证直接调用 new DefaultActionDockHost 仅完成装配并发出轻量警告，不执行磁盘恢复
      const warnings: string[] = [];
      const testLogger = {
        warn: (msg: string) => warnings.push(msg),
      };
      const directHost = new DefaultActionDockHost({
        projectRoot: tempProjDir,
        dataDir: tempDataDir,
        autoLoadCurrentProject: true,
        logger: testLogger as any,
      });
      assert.notStrictEqual(directHost, undefined);
      assert.ok(warnings.some((w) => w.includes("minimal object assembly")));

      // 验证异步工厂 createActionDockHost 能够自动完成恢复并正常启动
      const host = await createActionDockHost({
        projectRoot: tempProjDir,
        dataDir: tempDataDir,
        autoLoadCurrentProject: true,
      });

      assert.notStrictEqual(host, undefined);
      assert.notStrictEqual(host.getRuntime("pkg.pending-tx"), undefined);
      await host.close();
    } finally {
      rmSync(tempProjDir, { recursive: true, force: true });
      rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  it("当 Host 初始化失败时，执行回滚并安全关闭所有已注册的 Runtime 实例", async () => {
    let appClosed = false;
    const externalApp = await createPackageRuntime({
      projectConfig: { id: "pkg.external", name: "外部包", version: "1.0.0" },
      actions: [
        {
          id: "ping",
          action: defineAction({
            run: () => ({ pong: true }),
          }),
        },
      ],
      inMemory: true,
    });
    const origClose = externalApp.close.bind(externalApp);
    externalApp.close = async (opts?: any) => {
      appClosed = true;
      return origClose(opts);
    };

    const tempDir = mkdtempSync(join(tmpdir(), "ad-host-external-app-test-"));
    const dummyChild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });

    try {
      writeFileSync(
        join(tempDir, "actiondock.json"),
        JSON.stringify({
          id: "pkg.busy-project",
          name: "繁忙工程",
          version: "1.0.0",
        })
      );

      const lockDir = join(tempDir, ".actiondock", "project.lock");
      mkdirSync(lockDir, { recursive: true });
      writeFileSync(
        join(lockDir, "metadata.json"),
        JSON.stringify({
          pid: dummyChild.pid,
          sessionToken: "active-token",
          createdAt: Date.now(),
        })
      );

      // 测试 createActionDockHost 抛错时回滚并关闭已注册的 runtime
      let createErr: any;
      try {
        await createActionDockHost({
          projectRoot: tempDir,
          packages: [externalApp],
          autoLoadCurrentProject: true,
        });
      } catch (err) {
        createErr = err;
      }
      assert.strictEqual(createErr?.code, "PROJECT_BUSY");
      assert.strictEqual(appClosed, true);
    } finally {
      try {
        dummyChild.kill("SIGKILL");
      } catch {}
      rmSync(tempDir, { recursive: true, force: true });
      await externalApp.close();
      assert.strictEqual(appClosed, true);
    }
  });

  it("传入 Host 的 Runtime 实例在 host.close() 执行后统一完整关闭", async () => {
    let externalClosed = false;
    let internalClosed = false;

    const externalApp = await createPackageRuntime({
      projectConfig: {
        id: "pkg.borrowed-app",
        name: "托管包",
        version: "1.0.0",
        actions: {
          ping: { entry: "", description: "存活探针" },
        },
      },
      actions: {
        ping: defineAction({
          run: () => ({ status: "alive" }),
        }),
      },
      inMemory: true,
    });
    const origExternalClose = externalApp.close.bind(externalApp);
    externalApp.close = async (opts?: any) => {
      externalClosed = true;
      return origExternalClose(opts);
    };

    try {
      const host = await createActionDockHost({
        packages: [
          externalApp,
          {
            projectConfig: {
              id: "pkg.internal-app",
              name: "内部创建包",
              version: "1.0.0",
            },
            inMemory: true,
          },
        ],
        autoLoadCurrentProject: false,
      });

      const internalApp = host.getRuntime("pkg.internal-app");
      assert.notStrictEqual(internalApp, undefined);
      if (internalApp) {
        const origInternalClose = internalApp.close.bind(internalApp);
        internalApp.close = async (opts?: any) => {
          internalClosed = true;
          return origInternalClose(opts);
        };
      }

      // 执行 Host 关闭
      await host.close();

      // 验证 Host 统一所有权：内部创建与外部传入的 Runtime 均被安全关闭
      assert.strictEqual(internalClosed, true);
      assert.strictEqual(externalClosed, true);
    } finally {
      await externalApp.close();
      assert.strictEqual(externalClosed, true);
    }
  });

  it("子任务启动抛出异常时配额计数正确回滚不泄漏", async () => {
    let callCount = 0;
    const workerAction = defineAction({
      run: () => {
        callCount++;
        if (callCount === 1) {
          throw new Error("Simulated worker failure");
        }
        return { fine: true };
      },
    });

    const callerAction = defineAction({
      run: async (_input, ctx) => {
        let firstFailed = false;
        try {
          await ctx.actions.invoke("pkg.quota-rollback/worker", {});
        } catch {
          firstFailed = true;
        }

        const secondRes = await ctx.actions.invoke("pkg.quota-rollback/worker", {});
        return { firstFailed, secondRes };
      },
    });

    const host = await createActionDockHost({
      packages: [
        {
          projectConfig: {
            id: "pkg.quota-rollback",
            name: "配额回退包",
            version: "1.0.0",
            actions: {
              worker: { entry: "" },
              caller: { entry: "" },
            },
          },
          actions: {
            worker: workerAction,
            caller: callerAction,
          },
          inMemory: true,
        },
      ],
      maxSubRuns: 1,
      autoLoadCurrentProject: false,
    });

    try {
      const res = await host.runAction("pkg.quota-rollback/caller", {});
      assert.strictEqual(res.ok, true);
      if (res.ok) {
        assert.strictEqual((res.data as any).firstFailed, true);
        assert.deepStrictEqual((res.data as any).secondRes, { fine: true });
      }
    } finally {
      await host.close();
    }
  });

  it("包内 describeAction 抛出内部错误时向调用方透传而非伪装 ACTION_NOT_FOUND", async () => {
    const host = await createActionDockHost({
      packages: [
        {
          projectConfig: { id: "pkg.error-app", name: "内部错误包", version: "1.0.0" },
          actions: {
            fine: defineAction({ run: () => ({ ok: true }) }),
          },
          inMemory: true,
        },
        {
          projectConfig: { id: "pkg.good-app", name: "健康包", version: "1.0.0" },
          actions: {
            okAction: defineAction({ run: () => ({ ok: true }) }),
          },
          inMemory: true,
        },
      ],
      autoLoadCurrentProject: false,
    });

    // 篡改其中一个 app 的 describeAction 抛出存储损坏类内部错误（非 not-found 语义）
    const errorApp = host.getRuntime("pkg.error-app")!;
    const origDescribe = errorApp.describeAction.bind(errorApp);
    errorApp.describeAction = async (id: string) => {
      if (id === "fine") {
        const err = new Error("STORAGE_BUSY: database is locked");
        (err as any).code = "STORAGE_BUSY";
        throw err;
      }
      return origDescribe(id);
    };

    try {
      // 短标识符遍历遇内部错误时必须透传原始错误，而非 ACTION_NOT_FOUND
      await assert.rejects(host.describeAction("fine"), /STORAGE_BUSY/);

      // 完全限定引用下同样透传
      await assert.rejects(host.describeAction("pkg.error-app/fine"), /STORAGE_BUSY/);

      // 真正不存在的 Action 仍返回 ACTION_NOT_FOUND 语义
      await assert.rejects(host.describeAction("missing"), /ACTION_NOT_FOUND/);
    } finally {
      await host.close();
    }
  });

  it("runAction 遇包内内部错误时向调用方透传而非伪装 ACTION_NOT_FOUND", async () => {
    const host = await createActionDockHost({
      packages: [
        {
          projectConfig: { id: "pkg.err-run", name: "运行错误包", version: "1.0.0" },
          actions: {
            task: defineAction({ run: () => ({ ok: true }) }),
          },
          inMemory: true,
        },
        {
          projectConfig: { id: "pkg.ok-run", name: "运行健康包", version: "1.0.0" },
          actions: {
            other: defineAction({ run: () => ({ ok: true }) }),
          },
          inMemory: true,
        },
      ],
      autoLoadCurrentProject: false,
    });

    const errorApp = host.getRuntime("pkg.err-run")!;
    errorApp.startInvocation = async () => {
      const err = new Error("SQLITE_CORRUPT: database disk image is malformed");
      (err as any).code = "SQLITE_CORRUPT";
      throw err;
    };

    try {
      await assert.rejects(host.runAction("task", {}), /SQLITE_CORRUPT/);
    } finally {
      await host.close();
    }
  });

  it("验证直接 new DefaultActionDockHost 构造后输出弃用警告与迁移引导，并在调用 host.discovery.listActions 时自动完成惰性初始化", async () => {
    const origWarn = console.warn;
    const consoleWarnings: string[] = [];
    console.warn = (...args: any[]) => {
      consoleWarnings.push(args.map(String).join(" "));
    };

    try {
      const host = new DefaultActionDockHost({
        packages: [
          {
            projectConfig: { id: "pkg.legacy-compat", name: "向后兼容包", version: "1.0.0" },
            actions: {
              echo: defineAction({ run: () => ({ echo: true }) }),
            },
            inMemory: true,
          },
        ],
        autoLoadCurrentProject: false,
      });

      // 验证控制台输出了弃用告警与迁移引导
      assert.ok(
        consoleWarnings.some((w) => w.includes("@deprecated")),
        "控制台必须输出包含 @deprecated 告警信息"
      );

      // 验证调用 host.discovery.listActions() 能够自动触发惰性初始化并返回动作列表
      const actions = await host.discovery.listActions();
      assert.strictEqual(actions.length, 1);
      assert.strictEqual(actions[0].id, "echo");

      await host.close();
    } finally {
      console.warn = origWarn;
    }
  });

  it("验证直接 new DefaultActionDockHost 构造后通过 projectRoot 自动加载当前工程并在调用 discovery 时成功解析动作", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ad-host-compat-proj-"));
    const origWarn = console.warn;
    const consoleWarnings: string[] = [];
    console.warn = (...args: any[]) => {
      consoleWarnings.push(args.map(String).join(" "));
    };

    try {
      writeFileSync(
        join(tempDir, "actiondock.json"),
        JSON.stringify({
          id: "pkg.compat-project",
          name: "兼容工程测试",
          version: "1.0.0",
          actions: {
            greet: {
              description: "问候动作",
            },
          },
        })
      );

      const host = new DefaultActionDockHost({
        projectRoot: tempDir,
        autoLoadCurrentProject: true,
        inMemory: true,
      });

      // 验证控制台输出了迁移引导警告
      assert.ok(
        consoleWarnings.some((w) => w.includes("@deprecated")),
        "控制台必须输出包含 @deprecated 告警信息"
      );

      // 验证调用 host.discovery.listActions() 自动完成惰性初始化并获取动作列表
      const actions = await host.discovery.listActions();
      assert.strictEqual(actions.length, 1);
      assert.strictEqual(actions[0].id, "greet");
      assert.strictEqual(actions[0].description, "问候动作");

      await host.close();
    } finally {
      console.warn = origWarn;
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("验证直接 new DefaultActionDockHost 构造后调用各类端口方法均触发惰性初始化正常运行", async () => {
    const host = new DefaultActionDockHost({
      packages: [
        {
          projectConfig: {
            id: "pkg.multi-port",
            name: "多端口测试包",
            version: "1.0.0",
            actions: {
              ping: { entry: "actions/ping.ts", description: "Ping 测试" },
            },
          },
          actions: {
            ping: defineAction({
              run: () => ({ pong: true }),
            }),
          },
          inMemory: true,
        },
      ],
      autoLoadCurrentProject: false,
      logger: { warn: () => {} } as any,
    });

    try {
      // 验证 execution 端口自动触发惰性初始化
      const res = await host.execution.run("ping", {});
      assert.strictEqual(res.ok, true);

      // 验证 runs 端口自动触发惰性初始化
      const runList = await host.runs.list();
      assert.ok(runList.length >= 1);

      // 验证 management 端口自动触发惰性初始化
      const configList = await host.management?.config.list("pkg.multi-port");
      assert.ok(Array.isArray(configList));
    } finally {
      await host.close();
    }
  });

  it("验证静态工厂方法 DefaultActionDockHost.create 创建并初始化 Host 实例", async () => {
    const host = await DefaultActionDockHost.create({
      packages: [
        {
          projectConfig: {
            id: "pkg.factory-test",
            name: "工厂测试包",
            version: "1.0.0",
            actions: {
              ping: { entry: "actions/ping.ts", description: "Ping 测试" },
            },
          },
          actions: {
            ping: defineAction({
              run: () => ({ pong: true }),
            }),
          },
          inMemory: true,
        },
      ],
      autoLoadCurrentProject: false,
    });

    try {
      const res = await host.execution.run("ping", {});
      assert.strictEqual(res.ok, true);
    } finally {
      await host.close();
    }
  });

  it("验证 buildStaticActionMap 直接使用规范化的清单配置快照作为单一事实源", async () => {
    const { buildStaticActionMap } = await import("../src/package/static-index");
    const staticMap = buildStaticActionMap({
      packageId: "pkg.static-test",
      projectConfig: {
        id: "pkg.static-test",
        name: "静态测试包",
        version: "1.0.0",
        actions: {
          convert: {
            entry: "actions/convert.ts",
            description: "格式转换",
            tags: ["format"],
          },
        },
      },
      actionsMap: new Map(),
    });

    assert.strictEqual(staticMap.size, 1);
    const spec = staticMap.get("convert");
    assert.notStrictEqual(spec, undefined);
    assert.strictEqual(spec?.description, "格式转换");
    assert.deepStrictEqual(spec?.tags, ["format"]);
    assert.deepStrictEqual(spec?.uses, []);
  });

  it("execution 与 runs 端口严格保持就绪优先于引用解析和预中止信号的错误优先级", async () => {
    const aborted = new AbortController();
    aborted.abort("pre-aborted");

    const closedHost = new DefaultActionDockHost({
      autoLoadCurrentProject: false,
      inMemory: true,
      logger: { warn: () => {} } as any,
    });
    await closedHost.close();

    await assert.rejects(closedHost.execution.run("invalid:ref", {}), { code: SERVICE_CLOSED });
    await assert.rejects(closedHost.execution.start("invalid:ref", {}), { code: SERVICE_CLOSED });
    await assert.rejects(closedHost.runs.list(undefined, { signal: aborted.signal }), { code: SERVICE_CLOSED });
    await assert.rejects(closedHost.runs.count!(undefined, { signal: aborted.signal }), { code: SERVICE_CLOSED });
    await assert.rejects(closedHost.runs.get("r1", { signal: aborted.signal }), { code: SERVICE_CLOSED });

    const readyHost = await createActionDockHost({
      autoLoadCurrentProject: false,
      inMemory: true,
    });
    try {
      await assert.rejects(readyHost.execution.run("invalid:ref", {}), { code: INVALID_ACTION_REF });
      await assert.rejects(readyHost.execution.start("invalid:ref", {}), { code: INVALID_ACTION_REF });
      await assert.rejects(readyHost.runs.list(undefined, { signal: aborted.signal }), { name: "AbortError" });
      await assert.rejects(readyHost.runs.count!(undefined, { signal: aborted.signal }), { name: "AbortError" });
      await assert.rejects(readyHost.runs.get("r1", { signal: aborted.signal }), { name: "AbortError" });
    } finally {
      await readyHost.close();
    }
  });

  it("显式包选项为原型 getter 实例时正确读取包声明并继承宿主默认选项", async () => {
    class RuntimeOptions {
      actions = { ping: defineAction({ run: () => ({ ok: true }) }) };
      get projectConfig() {
        return {
          id: "getter-options",
          name: "原型 Getter 包",
          version: "1.0.0",
          actions: { ping: { entry: "" } },
        };
      }
    }

    const host = await createActionDockHost({
      packages: [new RuntimeOptions() as any],
      inMemory: true,
      autoLoadCurrentProject: false,
    });
    try {
      assert.notStrictEqual(host.getRuntime("getter-options"), undefined);
      assert.strictEqual(host.getRuntime("default"), undefined);
    } finally {
      await host.close();
    }
  });

  it("listActions 在等待运行时返回期间图可见性更新后，当次调用即反映最新委托状态", async () => {
    const rt = await createPackageRuntime({
      projectConfig: {
        id: "pkg.live-visibility",
        name: "动态可见性包",
        version: "1.0.0",
        actions: { reveal: { entry: "" } },
      },
      actions: { reveal: defineAction({ run: () => "ok" }) },
      inMemory: true,
    });

    const host = await createActionDockHost({
      packages: [rt],
      autoLoadCurrentProject: false,
      inMemory: true,
    });

    try {
      // 先将包设为非公开并重建图，使 reveal 初始不可见
      (host as any).hostPublicPackageIds.delete("pkg.live-visibility");
      (host as any).rebuildGraphAndCatalog();

      let releaseList!: () => void;
      let startedList!: () => void;
      const listStarted = new Promise<void>((r) => { startedList = r; });
      const gate = new Promise<void>((r) => { releaseList = r; });
      const origListActions = rt.listActions.bind(rt);
      rt.listActions = async (...args) => {
        startedList();
        await gate;
        return origListActions(...args);
      };

      const pending = host.discovery.listActions();
      await listStarted;

      // 在 listActions 挂起期间将包重新公开并重建图，再恢复返回
      (host as any).hostPublicPackageIds.add("pkg.live-visibility");
      (host as any).rebuildGraphAndCatalog();
      releaseList();

      const actions = await pending;
      assert.deepStrictEqual(actions.map((a) => a.id), ["reveal"]);
    } finally {
      await host.close();
    }
  });

  it("DefaultActionDockHost 子类覆写委派方法时，端口与 runAction 仍先执行就绪闸门", async () => {
    class SubHost extends DefaultActionDockHost {
      override async info() {
        return [];
      }
      override async startAction() {
        return { runId: "r-sub", status: "success" as const, result: Promise.resolve({ ok: true as const, runId: "r-sub", data: "bypass" }) };
      }
      override async getConfig() {
        return { key: "k", configured: false, secret: false, source: null, value: undefined, redactedPaths: [] };
      }
      override async cancelRun() {
        return { outcome: "not_found" as const, runId: "r-sub" };
      }
    }

    const host = new SubHost({
      autoLoadCurrentProject: false,
      inMemory: true,
      logger: { warn: () => {} } as any,
    });
    await host.close();

    await assert.rejects(host.discovery.listPackages(), { code: SERVICE_CLOSED });
    await assert.rejects(host.runAction("ping", {}), { code: SERVICE_CLOSED });
    await assert.rejects(host.management!.config.get("global", "k"), { code: SERVICE_CLOSED });
    await assert.rejects(host.runs.cancel("r-sub"), { code: SERVICE_CLOSED });
  });
});

