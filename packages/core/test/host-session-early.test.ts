import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { defineAction, type RunOrigin } from "@actiondock/sdk";
import { createActionDockHost, type ActionDockHost } from "../src/host";
import { startActionDockServer, type ActionDockServerInstance } from "../src/server";
import { MemoryProcessDriver } from "../src/process/driver";
import { ProcessManager, type ProcessOwner } from "../src/process/process-manager";
import { SessionLeaseRegistry } from "../src/process/session-leases";
import { makeMemoryPackage } from "./helpers/runtime-fixtures";

/**
 * 根调用的会话早拒绝：在任何模块解析与延迟包初始化之前，按清单角色、可信主体、视图
 * 与当前活动代次经真实租约表做无副作用校验；不登记使用，不执行业务代码，不回显会话标识。
 */
describe("宿主会话早拒绝", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!().catch(() => {});
  });

  const origin = (viewName = "default", authenticated = true): RunOrigin => ({ channel: "http", viewName, authenticated });
  const principalOf = (o: RunOrigin | undefined) => (o?.authenticated ? "principal-a" : undefined);
  const spec = { executable: "fake", args: [], io: { mode: "pipe" as const } };

  interface SessionHost extends ActionDockHost {
    executions(): number;
    /** 以指定归属与视图经真实 open 流程登记一份租约 */
    grant(overrides?: { owner?: Partial<ProcessOwner>; viewName?: string; sessionId?: string }): Promise<{ leaseId: string; processId: string }>;
    release(leaseId: string, owner: ProcessOwner, viewName?: string): Promise<void>;
    leases: SessionLeaseRegistry;
  }

  async function boot(options: { persistentHost?: boolean; principal?: boolean } = {}): Promise<SessionHost> {
    let executions = 0;
    const ping = defineAction({
      run: () => {
        executions += 1;
        return { ok: true };
      },
    });
    const processManager = new ProcessManager({ driver: new MemoryProcessDriver() });
    const registry = new SessionLeaseRegistry({ processManager });
    const host = await createActionDockHost({
      autoLoadCurrentProject: false,
      inMemory: true,
      persistentHost: options.persistentHost ?? true,
      sessionLeases: registry,
      ...(options.principal === false ? {} : { resolvePrincipal: principalOf }),
      packages: [
        makeMemoryPackage({
          id: "pkg.sessions",
          manifestActions: {
            open: { entry: "", session: "open" },
            use: { entry: "", session: "use" },
            close: { entry: "", session: "close" },
            plain: { entry: "" },
          },
          actions: { open: ping, use: ping, close: ping, plain: ping },
        }),
      ],
    });
    cleanups.push(async () => {
      await host.close().catch(() => {});
      await registry.close();
      await processManager.shutdown();
    });
    const identity = host.getRuntime("pkg.sessions")!.identity;
    const ownerOf = (overrides?: { owner?: Partial<ProcessOwner> }): ProcessOwner => ({
      tenantId: "default",
      principalId: "principal-a",
      packageInstanceId: identity.instanceId,
      generationId: identity.generation,
      ...(overrides?.owner || {}),
    });
    let counter = 0;
    return Object.assign(host, {
      executions: () => executions,
      leases: registry,
      async grant(overrides: { owner?: Partial<ProcessOwner>; viewName?: string; sessionId?: string } = {}) {
        const owner = ownerOf(overrides);
        const runId = `run-open-${++counter}`;
        const started = await processManager.forOwner(owner, runId).start({ requestId: `start-${counter}`, spec });
        const runtime = registry.forCall({ owner, viewName: overrides.viewName ?? "default", runId, operation: "open" });
        const lease = await runtime.acquireLease({ processId: started.process.id, ttl: "15m" });
        return { leaseId: lease.leaseId, processId: started.process.id };
      },
      async release(leaseId: string, owner: ProcessOwner, viewName = "default") {
        const runtime = registry.forCall({ owner, viewName, runId: `run-release-${++counter}`, operation: "close", use: registry.beginUse(leaseId, { owner, viewName, runId: `run-release-${counter}` }) });
        await runtime.releaseLease({ leaseId });
      },
    });
  }

  async function failure(run: Promise<{ ok: boolean; error?: { code: string; message: string; details?: any } }>) {
    const result = await run;
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error?.details?.phase, "control");
    return result.error!;
  }

  it("use 与 close 必须携带会话引用，open 不得携带，无角色动作拒绝会话引用", async () => {
    const host = await boot();
    const missing = await failure(host.execution.run("pkg.sessions/use", {}, { origin: origin() }));
    assert.equal(missing.code, "INVALID_ARGUMENT");
    assert.equal(missing.details.reason, "session-reference-required");
    const openWithSession = await failure(host.execution.run("pkg.sessions/open", {}, { sessionId: "lease-abc123", origin: origin() }));
    assert.equal(openWithSession.code, "INVALID_ARGUMENT");
    assert.equal(openWithSession.details.reason, "open-rejects-session");
    const plain = await failure(host.execution.run("pkg.sessions/plain", {}, { sessionId: "lease-abc123", origin: origin() }));
    assert.equal(plain.code, "INVALID_ARGUMENT");
    assert.equal(plain.details.reason, "session-not-declared");
    assert.equal(host.executions(), 0);
  });

  it("非持久宿主在业务前以 CAPABILITY_UNAVAILABLE 拒绝会话动作，匿名无可区分身份不得续用或创建会话", async () => {
    const oneshot = await boot({ persistentHost: false });
    const rejected = await failure(oneshot.execution.run("pkg.sessions/open", {}, { origin: origin() }));
    assert.equal(rejected.code, "CAPABILITY_UNAVAILABLE");
    assert.equal(rejected.details.reason, "session-leases-unavailable");

    const noPrincipal = await boot({ principal: false });
    const anonymous = await failure(noPrincipal.execution.run("pkg.sessions/open", {}, { origin: origin("default", false) }));
    assert.equal(anonymous.code, "ACCESS_DENIED");
    assert.equal(anonymous.details.reason, "principal-unavailable");
    assert.equal(noPrincipal.executions(), 0);
  });

  it("续用早拒绝经真实租约表：不存在、归属或视图不符、已关闭、代次退役都在业务前拒绝且不回显标识", async () => {
    const host = await boot();
    const unknownId = "lease-unknown-xyz";
    const unknown = await failure(host.execution.run("pkg.sessions/use", {}, { sessionId: unknownId, origin: origin() }));
    assert.equal(unknown.code, "NOT_FOUND");
    assert.equal(unknown.details.reason, "session-not-found");
    assert.ok(!unknown.message.includes(unknownId), "错误消息不回显会话标识");
    assert.ok(!JSON.stringify(unknown.details).includes(unknownId), "错误详情不回显会话标识");

    // 其他主体或其他视图持有的会话：防枚举，按不存在拒绝
    const other = await host.grant({ owner: { principalId: "principal-b" } });
    const otherView = await host.grant({ viewName: "admin" });
    const asOther = await failure(host.execution.run("pkg.sessions/use", {}, { sessionId: other.leaseId, origin: origin() }));
    assert.equal(asOther.code, "NOT_FOUND");
    const asAdmin = await failure(host.execution.run("pkg.sessions/close", {}, { sessionId: otherView.leaseId, origin: origin() }));
    assert.equal(asAdmin.code, "NOT_FOUND");

    // 退役代次：use 拒绝并提示仅可关闭；close 以租约自身代次校验归属后放行
    const retired = await host.grant({ owner: { generationId: "gen-old" } });
    const useRetired = await failure(host.execution.run("pkg.sessions/use", {}, { sessionId: retired.leaseId, origin: origin() }));
    assert.equal(useRetired.code, "INVALID_STATE");
    assert.equal(useRetired.details.reason, "generation-retired");
    assert.match(String(useRetired.details.hint), /only be closed/);
    assert.equal(host.executions(), 0);
    const closedRetired = await host.execution.run("pkg.sessions/close", {}, { sessionId: retired.leaseId, origin: origin() });
    assert.equal(closedRetired.ok, true, JSON.stringify(closedRetired));

    // 已释放的会话：续用与关闭都拒绝
    const closed = await host.grant();
    await host.release(closed.leaseId, {
      tenantId: "default",
      principalId: "principal-a",
      packageInstanceId: host.getRuntime("pkg.sessions")!.identity.instanceId,
      generationId: host.getRuntime("pkg.sessions")!.identity.generation,
    });
    const useClosed = await failure(host.execution.run("pkg.sessions/use", {}, { sessionId: closed.leaseId, origin: origin() }));
    assert.equal(useClosed.code, "INVALID_STATE");
    assert.equal(host.executions(), 1, "只有退役代次的 close 被执行");

    // 归属与代次一致的续用放行
    const valid = await host.grant();
    const used = await host.execution.run("pkg.sessions/use", {}, { sessionId: valid.leaseId, origin: origin() });
    assert.equal(used.ok, true, JSON.stringify(used));
    assert.equal(host.executions(), 2);
  });

  it("待换代续用的前置校验：有效会话放行，无效会话与无角色或 open 动作拒绝且不回显标识", async () => {
    const host = await boot();
    const valid = await host.grant();
    await host.validateSessionContinuation({ sessionId: valid.leaseId, packageId: "pkg.sessions", actionId: "use", origin: origin() });
    await host.validateSessionContinuation({ sessionId: valid.leaseId, packageId: "pkg.sessions", actionId: "close", origin: origin() });

    const unknownId = "lease-unknown-xyz";
    await assert.rejects(
      () => host.validateSessionContinuation({ sessionId: unknownId, packageId: "pkg.sessions", actionId: "use", origin: origin() }),
      (err: any) => {
        assert.equal(err.code, "NOT_FOUND");
        assert.equal(err.details.reason, "session-not-found");
        assert.ok(!err.message.includes(unknownId) && !JSON.stringify(err.details).includes(unknownId));
        return true;
      }
    );
    await assert.rejects(
      () => host.validateSessionContinuation({ sessionId: valid.leaseId, packageId: "pkg.sessions", actionId: "plain", origin: origin() }),
      (err: any) => err.code === "INVALID_ARGUMENT" && err.details.reason === "session-not-declared"
    );
    await assert.rejects(
      () => host.validateSessionContinuation({ sessionId: valid.leaseId, packageId: "pkg.sessions", actionId: "open", origin: origin() }),
      (err: any) => err.code === "INVALID_ARGUMENT" && err.details.reason === "open-rejects-session"
    );
    assert.equal(host.executions(), 0);
    assert.equal(host.leases.summary().active, 1, "前置校验不登记使用、不触发清理");
  });

  it("REST 对缺少承载能力的已选宿主返回 424 CAPABILITY_UNAVAILABLE，业务不执行", async () => {
    let executions = 0;
    const ping = defineAction({
      run: () => {
        executions += 1;
        return { ok: true };
      },
    });
    const host = await createActionDockHost({
      autoLoadCurrentProject: false,
      inMemory: true,
      persistentHost: true,
      resolvePrincipal: principalOf,
      packages: [
        makeMemoryPackage({
          id: "pkg.sessions",
          manifestActions: { use: { entry: "", session: "use" } },
          actions: { use: ping },
        }),
      ],
    });
    cleanups.push(() => host.close());
    const server: ActionDockServerInstance = await startActionDockServer({
      service: host,
      hostname: "127.0.0.1",
      port: 0,
      packageAllowlist: ["*"],
      sessionLeases: true,
    });
    try {
      const res = await fetch(`${server.url}/api/v2/actions/pkg.sessions/use/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input: {}, sessionId: "lease-abc123" }),
      });
      assert.equal(res.status, 424);
      const body = await res.json();
      assert.equal(body.error.code, "CAPABILITY_UNAVAILABLE");
      assert.equal(body.error.details.reason, "session-leases-unavailable");
      assert.equal(executions, 0);
    } finally {
      await server.stop();
    }
  });
});
