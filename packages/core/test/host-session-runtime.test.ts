import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { defineAction, type ActionContext, type RunOrigin } from "@actiondock/sdk";
import { createActionDockHost, type ActionDockHost } from "../src/host";
import { createNodePlatform } from "../src/platform/node";
import { MemoryProcessDriver } from "../src/process/driver";
import { ProcessManager } from "../src/process/process-manager";
import { SessionLeaseRegistry } from "../src/process/session-leases";
import { makeMemoryPackage } from "./helpers/runtime-fixtures";

/**
 * 宿主会话授权工厂端到端（内存宿主 + 真实租约表 + 内存进程驱动）：
 * open 经 ctx.runtime 创建会话，use 续用同一进程，close 释放；幂等指纹绑定会话；失败的 open 补偿未交付租约。
 */
describe("宿主会话授权工厂", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!().catch(() => {});
  });

  const origin: RunOrigin = { channel: "http", viewName: "default", authenticated: true };
  const spec = { executable: "fake", args: [], io: { mode: "pipe" as const } };

  async function boot(): Promise<{ host: ActionDockHost; registry: SessionLeaseRegistry }> {
    const processManager = new ProcessManager({ driver: new MemoryProcessDriver() });
    const registry = new SessionLeaseRegistry({ processManager });
    const platform = createNodePlatform({ processManager, processDriver: new MemoryProcessDriver() });
    const open = defineAction({
      run: async (_input: unknown, ctx: ActionContext) => {
        const started = await ctx.process.start({ requestId: `open-${ctx.run.id}`, spec });
        const lease = await ctx.runtime!.acquireLease({ processId: started.process.id, ttl: "15m" });
        return { sessionId: lease.leaseId, pid: started.process.id };
      },
    });
    const failingOpen = defineAction({
      run: async (_input: unknown, ctx: ActionContext) => {
        const started = await ctx.process.start({ requestId: `fail-${ctx.run.id}`, spec });
        await ctx.runtime!.acquireLease({ processId: started.process.id, ttl: "15m" });
        throw new Error("open failed after acquiring the lease");
      },
    });
    const use = defineAction({
      run: async (_input: unknown, ctx: ActionContext) => {
        const renewed = await ctx.runtime!.renewLease({ ttl: "5m" });
        return { session: ctx.runtime!.session?.leaseId ?? null, pid: ctx.runtime!.session?.processId ?? null, renewed: renewed.leaseId };
      },
    });
    const close = defineAction({
      run: async (_input: unknown, ctx: ActionContext) => {
        const released = await ctx.runtime!.releaseLease({ leaseId: ctx.runtime!.session!.leaseId });
        return { released: released.released, reason: released.reason };
      },
    });
    const host = await createActionDockHost({
      autoLoadCurrentProject: false,
      inMemory: true,
      persistentHost: true,
      sessionLeases: registry,
      resolvePrincipal: () => "principal-a",
      platform,
      packages: [
        makeMemoryPackage({
          id: "pkg.live",
          manifestActions: {
            open: { entry: "", session: "open" },
            "failing-open": { entry: "", session: "open" },
            use: { entry: "", session: "use" },
            close: { entry: "", session: "close" },
          },
          actions: { open, "failing-open": failingOpen, use, close },
        }),
      ],
    });
    cleanups.push(async () => {
      await host.close().catch(() => {});
      await registry.close();
      await processManager.shutdown();
    });
    return { host, registry };
  }

  it("open 创建会话、use 续用同一进程并续期、close 释放；关闭后续用按不存在拒绝", async () => {
    const { host, registry } = await boot();
    const opened = await host.execution.run("pkg.live/open", {}, { origin });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const sessionId = (opened as any).data.sessionId as string;
    assert.equal(registry.summary().active, 1);

    const used = await host.execution.run("pkg.live/use", {}, { sessionId, origin });
    assert.equal(used.ok, true, JSON.stringify(used));
    assert.equal((used as any).data.session, sessionId, "动作收到宿主注入的只读会话引用");
    assert.equal((used as any).data.pid, (opened as any).data.pid, "续用绑定原进程");
    assert.equal(registry.summary().active, 1, "续用不新增租约");

    const closed = await host.execution.run("pkg.live/close", {}, { sessionId, origin });
    assert.equal(closed.ok, true, JSON.stringify(closed));
    assert.equal((closed as any).data.released, true);
    assert.equal(registry.summary().active, 0);

    const afterClose = await host.execution.run("pkg.live/use", {}, { sessionId, origin });
    assert.equal(afterClose.ok, false);
    assert.equal(afterClose.error.code, "INVALID_STATE");
    assert.ok(!JSON.stringify(afterClose).includes(sessionId), "失败结果不回显会话标识");
  });

  it("同一 requestId 换会话不复用原运行，同会话回放原票据且不重复登记使用", async () => {
    const { host, registry } = await boot();
    const first = await host.execution.run("pkg.live/open", {}, { origin });
    const second = await host.execution.run("pkg.live/open", {}, { origin });
    const sessionA = (first as any).data.sessionId as string;
    const sessionB = (second as any).data.sessionId as string;

    const usedA = await host.execution.run("pkg.live/use", {}, { sessionId: sessionA, requestId: "req-use-1", origin });
    assert.equal(usedA.ok, true, JSON.stringify(usedA));
    const replay = await host.execution.run("pkg.live/use", {}, { sessionId: sessionA, requestId: "req-use-1", origin });
    assert.equal(replay.ok, true);
    assert.equal(replay.runId, usedA.runId, "同会话同 requestId 回放原运行");

    // 同一 requestId 换会话：幂等身份含会话指纹，不复用原运行（REST 层映射为 409）
    await assert.rejects(
      () => host.execution.run("pkg.live/use", {}, { sessionId: sessionB, requestId: "req-use-1", origin }),
      (err: any) => err.code === "IDEMPOTENCY_CONFLICT"
    );
    assert.equal(registry.summary().active, 2, "冲突与回放都不改变租约");
  });

  it("open 取得租约后失败：运行按失败交付补偿未交付的进程与租约", async () => {
    const { host, registry } = await boot();
    const failed = await host.execution.run("pkg.live/failing-open", {}, { origin });
    assert.equal(failed.ok, false);
    assert.match(String(failed.error.message), /open failed after acquiring/);
    // 收尾在业务结果返回之后结算：等待补偿收敛，未交付租约被释放且进程被停止
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && registry.summary().active + registry.summary().closing > 0) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(registry.summary().active, 0, "失败的 open 释放未交付租约");
    assert.equal(registry.summary().closing, 0);
  });
});
