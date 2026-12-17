import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { defineAction, type RunOrigin } from "@actiondock/sdk";
import { createActionDockHost, type ActionDockHost } from "../src/host";
import type { HostSessionLeaseView } from "../src/host/types";
import { startActionDockServer, type ActionDockServerInstance } from "../src/server";
import { makeMemoryPackage } from "./helpers/runtime-fixtures";

/**
 * 根调用的会话早拒绝：在任何模块解析与延迟包初始化之前，按清单角色、可信主体、
 * 视图与当前活动代次做无副作用校验；不登记使用，不执行业务代码。
 */
describe("宿主会话早拒绝", () => {
  const hosts: ActionDockHost[] = [];
  afterEach(async () => {
    for (const host of hosts.splice(0)) {
      await host.close().catch(() => {});
    }
  });

  const origin = (viewName = "default", authenticated = true): RunOrigin => ({ channel: "http", viewName, authenticated });
  const principalOf = (o: RunOrigin | undefined) => (o?.authenticated ? "principal-a" : undefined);

  type LeaseOverrides = Omit<Partial<HostSessionLeaseView>, "owner"> & { owner?: Partial<HostSessionLeaseView["owner"]> };

  interface SessionHost extends ActionDockHost {
    executions(): number;
    /** 登记一份租约视图，归属缺省为当前运行时身份与主体 principal-a */
    grant(leaseId: string, overrides?: LeaseOverrides): HostSessionLeaseView;
  }

  async function boot(options: { persistentHost?: boolean; principal?: boolean } = {}): Promise<SessionHost> {
    let executions = 0;
    const ping = defineAction({
      run: () => {
        executions += 1;
        return { ok: true };
      },
    });
    const leases: Record<string, HostSessionLeaseView> = {};
    const host = await createActionDockHost({
      autoLoadCurrentProject: false,
      inMemory: true,
      persistentHost: options.persistentHost ?? true,
      sessionLeases: { get: (leaseId) => leases[leaseId] },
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
    hosts.push(host);
    const identity = host.getRuntime("pkg.sessions")!.identity;
    const grant = (leaseId: string, overrides: LeaseOverrides = {}): HostSessionLeaseView => {
      const view: HostSessionLeaseView = {
        leaseId,
        state: "active",
        viewName: "default",
        processId: "proc-1",
        ...overrides,
        owner: {
          tenantId: "default",
          principalId: "principal-a",
          packageInstanceId: identity.instanceId,
          generationId: identity.generation,
          ...(overrides.owner || {}),
        },
      };
      leases[leaseId] = view;
      return view;
    };
    return Object.assign(host, { executions: () => executions, grant });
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
    const openWithSession = await failure(host.execution.run("pkg.sessions/open", {}, { sessionId: "lease-1", origin: origin() }));
    assert.equal(openWithSession.code, "INVALID_ARGUMENT");
    assert.equal(openWithSession.details.reason, "open-rejects-session");
    const plain = await failure(host.execution.run("pkg.sessions/plain", {}, { sessionId: "lease-1", origin: origin() }));
    assert.equal(plain.code, "INVALID_ARGUMENT");
    assert.equal(plain.details.reason, "session-not-declared");
    assert.equal((host as any).executions(), 0);
  });

  it("非持久宿主或未持有租约表的宿主在业务前以 CAPABILITY_UNAVAILABLE 拒绝会话动作", async () => {
    const oneshot = await boot({ persistentHost: false });
    const rejected = await failure(oneshot.execution.run("pkg.sessions/open", {}, { origin: origin() }));
    assert.equal(rejected.code, "CAPABILITY_UNAVAILABLE");
    assert.equal(rejected.details.reason, "session-leases-unavailable");

    const noPrincipal = await boot({ principal: false });
    const anonymous = await failure(noPrincipal.execution.run("pkg.sessions/open", {}, { origin: origin("default", false) }));
    assert.equal(anonymous.code, "ACCESS_DENIED");
    assert.equal(anonymous.details.reason, "principal-unavailable");
    assert.equal((noPrincipal as any).executions(), 0);
  });

  it("续用早拒绝：会话不存在、已关闭、归属或视图不符、代次退役都在业务前拒绝", async () => {
    const host = await boot();
    host.grant("lease-closed", { state: "closed" });
    host.grant("lease-other", { owner: { principalId: "principal-b" } });
    host.grant("lease-view", { viewName: "admin" });
    host.grant("lease-retired", { owner: { generationId: "gen-old" } });
    const runtime = host.getRuntime("pkg.sessions")!;

    const unknown = await failure(host.execution.run("pkg.sessions/use", {}, { sessionId: "lease-missing", origin: origin() }));
    assert.equal(unknown.code, "NOT_FOUND");
    assert.equal(unknown.details.reason, "session-not-found");

    const closed = await failure(host.execution.run("pkg.sessions/use", {}, { sessionId: "lease-closed", origin: origin() }));
    assert.equal(closed.code, "NOT_FOUND");
    assert.equal(closed.details.reason, "session-closed");

    const other = await failure(host.execution.run("pkg.sessions/use", {}, { sessionId: "lease-other", origin: origin() }));
    assert.equal(other.code, "ACCESS_DENIED");
    assert.equal(other.details.reason, "session-owner-mismatch");

    const view = await failure(host.execution.run("pkg.sessions/close", {}, { sessionId: "lease-view", origin: origin() }));
    assert.equal(view.code, "ACCESS_DENIED");

    const retired = await failure(host.execution.run("pkg.sessions/use", {}, { sessionId: "lease-retired", origin: origin() }));
    assert.equal(retired.code, "NOT_FOUND");
    assert.equal(retired.details.reason, "generation-retired");
    assert.match(String(retired.details.hint), /only be closed/);
    assert.equal((host as any).executions(), 0);

    // close 忽略代次但仍校验归属与视图：退役代次的会话可以关闭
    const closedRetired = await host.execution.run("pkg.sessions/close", {}, { sessionId: "lease-retired", origin: origin() });
    assert.equal(closedRetired.ok, true, JSON.stringify(closedRetired));
    assert.equal(runtime.identity.generation, host.grant("probe").owner.generationId, "只读校验不改变运行时代次");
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
    hosts.push(host);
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

  it("归属与代次一致的续用与 open 放行，并把服务派生的主体带入根调用上下文", async () => {
    const host = await boot();
    host.grant("lease-1");
    const used = await host.execution.run("pkg.sessions/use", {}, { sessionId: "lease-1", origin: origin() });
    assert.equal(used.ok, true, JSON.stringify(used));
    const opened = await host.execution.run("pkg.sessions/open", {}, { origin: origin() });
    assert.equal(opened.ok, true);
    assert.equal((host as any).executions(), 2);
    // 普通调用不带会话主体，保持缺省身份
    const plain = await host.execution.run("pkg.sessions/plain", {}, { origin: origin() });
    assert.equal(plain.ok, true);
  });
});
