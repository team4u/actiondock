import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineAction, type ActionContext, type ExecutionEvent } from "@actiondock/sdk";
import type { ActionDockHost, ActionDockHostOptions } from "../src/host";
import type { ActionDockServerInstance, ServerOptions } from "../src/server";
import { useProfile, removeProfile } from "../src/profile/manager";
import {
  ActionDockError,
  ACTION_CALL_CYCLE,
  ACTION_SUBRUN_LIMIT,
  NOT_FOUND,
  UNDECLARED_ACTION_DEPENDENCY,
} from "../src/errors";
import {
  createMemoryHost,
  startRemoteProfileServer,
  type MemoryPackageSpec,
} from "./helpers/runtime-fixtures";
import { createTempDir, removeDir } from "./helpers/temp-package";

interface BindingEnv {
  tempHome: string;
  tempPkgDir?: string;
  startRemote: (opts: {
    remotePackage: MemoryPackageSpec;
    server: Omit<ServerOptions, "service">;
    profileName: string;
  }) => Promise<ActionDockServerInstance>;
  createHost: (
    packages: MemoryPackageSpec[],
    options?: Omit<ActionDockHostOptions, "packages" | "customHome">
  ) => Promise<ActionDockHost>;
}

async function withBindingEnv(
  run: (env: BindingEnv) => Promise<void>,
  options: { withPkgDir?: boolean } = {}
): Promise<void> {
  const tempHome = createTempDir("ad-host-bindings-home-");
  const tempPkgDir = options.withPkgDir ? createTempDir("ad-host-bindings-pkg-") : undefined;
  const hosts: ActionDockHost[] = [];
  const servers: ActionDockServerInstance[] = [];

  const env: BindingEnv = {
    tempHome,
    tempPkgDir,
    async startRemote({ remotePackage, server, profileName }) {
      const started = await startRemoteProfileServer({
        remotePackage,
        server,
        profile: { name: profileName, customHome: tempHome },
      });
      servers.push(started.server);
      return started.server;
    },
    async createHost(packages, hostOptions = {}) {
      const host = await createMemoryHost(packages, { ...hostOptions, customHome: tempHome });
      hosts.push(host);
      return host;
    },
  };

  try {
    await run(env);
  } finally {
    for (const host of [...hosts].reverse()) {
      try {
        await host.close();
      } catch {}
    }
    for (const server of [...servers].reverse()) {
      try {
        await server.stop();
      } catch {}
    }
    try {
      removeDir(tempHome);
    } catch {}
    try {
      removeDir(tempPkgDir);
    } catch {}
  }
}

describe("Host 端到端 Action 绑定与远端调用测试 (host-action-bindings)", () => {
  it("同一根 Action 依次调用同一完全限定引用本地 fallback 与 office primary，返回不同值证明双目标", () =>
    withBindingEnv(async (env) => {
      await env.startRemote({
        remotePackage: {
          id: "pkg.math",
          name: "Remote Math Service",
          actions: {
            calc: defineAction({
              run: (input: { val: number }) => ({ result: input.val * 10, target: "remote-office" }),
            }),
          },
        },
        server: { token: "secret-office-token", enableManagement: false, packageAllowlist: ["*"] },
        profileName: "office",
      });

      const host = await env.createHost(
        [
          {
            id: "pkg.math",
            name: "Local Math Package",
            actions: {
              calc: defineAction({
                run: (input: { val: number }) => ({ result: input.val + 1, target: "local-fallback" }),
              }),
            },
          },
          {
            id: "pkg.caller",
            name: "Caller Package",
            actions: {
              "dual-call": defineAction({
                uses: ["pkg.math/calc"],
                run: async (input: { val: number }, actCtx: ActionContext) => {
                  const officeRes = await actCtx.actions.invoke<{ val: number }, { result: number; target: string }>(
                    "pkg.math/calc",
                    { val: input.val },
                    { binding: "office" }
                  );
                  const localRes = await actCtx.actions("pkg.math/calc", { val: input.val }, { binding: "local" });
                  return { officeRes, localRes };
                },
              }),
            },
          },
        ],
        {
          actionBindings: {
            "pkg.caller": {
              "pkg.math/calc": {
                local: { type: "local" },
                office: { type: "remote", profile: "office" },
              },
            },
          },
        }
      );

      const execResult = await host.execution.run("pkg.caller/dual-call", { val: 5 });
      assert.strictEqual(execResult.ok, true, JSON.stringify(execResult));
      assert.deepStrictEqual((execResult as any).data, {
        officeRes: { result: 50, target: "remote-office" },
        localRes: { result: 6, target: "local-fallback" },
      });
    }));

  it("支持本地 Action 与 remote-only Action 混合调用，远端依赖无需本地源码与 Runtime", () =>
    withBindingEnv(async (env) => {
      await env.startRemote({
        remotePackage: {
          id: "pkg.cloud-only",
          name: "Cloud Only Package",
          actions: {
            query: defineAction({
              run: (input: { text: string }) => ({ echo: `remote:${input.text}`, fromRemote: true }),
            }),
          },
        },
        server: { token: "token-cloud", enableManagement: false, packageAllowlist: ["*"] },
        profileName: "office",
      });

      const host = await env.createHost(
        [
          {
            id: "pkg.local-only",
            name: "Local Service Package",
            actions: { ping: defineAction({ run: () => ({ pong: true, fromLocal: true }) }) },
          },
          {
            id: "pkg.client",
            name: "Mixed Client Package",
            actions: {
              orchestrate: defineAction({
                uses: ["pkg.local-only/ping", "pkg.cloud-only/query"],
                run: async (_input: unknown, actCtx: ActionContext) => {
                  const local = await actCtx.actions.invoke("pkg.local-only/ping", {});
                  const remote = await actCtx.actions.invoke(
                    "pkg.cloud-only/query",
                    { text: "hello" },
                    { binding: "office" }
                  );
                  return { local, remote };
                },
              }),
            },
          },
        ],
        {
          actionBindings: {
            "pkg.client": {
              "pkg.cloud-only/query": { office: { type: "remote", profile: "office" } },
            },
          },
        }
      );

      assert.strictEqual(host.getRuntime("pkg.cloud-only"), undefined);

      const execResult = await host.execution.run("pkg.client/orchestrate", {});
      assert.strictEqual(execResult.ok, true);
      assert.deepStrictEqual((execResult as any).data, {
        local: { pong: true, fromLocal: true },
        remote: { echo: "remote:hello", fromRemote: true },
      });
    }));

  it("省略 binding 旧调用保持本地执行；default 显式 remote 配置生效", () =>
    withBindingEnv(async (env) => {
      await env.startRemote({
        remotePackage: {
          id: "pkg.service",
          name: "Remote Target Service",
          actions: { identify: defineAction({ run: () => ({ location: "remote-cluster" }) }) },
        },
        server: { token: "token-identify", enableManagement: false, packageAllowlist: ["*"] },
        profileName: "office",
      });

      const invokeIdentify = defineAction({
        uses: ["pkg.service/identify"],
        run: async (_input: unknown, actCtx: ActionContext) => actCtx.actions.invoke("pkg.service/identify", {}),
      });

      const host = await env.createHost(
        [
          {
            id: "pkg.service",
            name: "Local Service Package",
            actions: { identify: defineAction({ run: () => ({ location: "local-node" }) }) },
          },
          { id: "pkg.caller-no-default", name: "Caller Without Default", actions: { call: invokeIdentify } },
          { id: "pkg.caller-with-remote-default", name: "Caller With Remote Default", actions: { call: invokeIdentify } },
        ],
        {
          actionBindings: {
            "pkg.caller-no-default": {
              "pkg.service/identify": { office: { type: "remote", profile: "office" } },
            },
            "pkg.caller-with-remote-default": {
              "pkg.service/identify": {
                default: { type: "remote", profile: "office" },
                fallback: { type: "local" },
              },
            },
          },
        }
      );

      const resNoDefault = await host.execution.run("pkg.caller-no-default/call", {});
      assert.strictEqual(resNoDefault.ok, true);
      assert.deepStrictEqual((resNoDefault as any).data, { location: "local-node" });

      const resRemoteDefault = await host.execution.run("pkg.caller-with-remote-default/call", {});
      assert.strictEqual(resRemoteDefault.ok, true);
      assert.deepStrictEqual((resRemoteDefault as any).data, { location: "remote-cluster" });
    }));

  it("显式请求 missing binding 时直接抛出 NOT_FOUND，不发生自动回退", () =>
    withBindingEnv(async (env) => {
      const host = await env.createHost(
        [
          {
            id: "pkg.target",
            name: "Target Package",
            actions: { greet: defineAction({ run: () => ({ message: "local greet" }) }) },
          },
          {
            id: "pkg.caller",
            name: "Caller Package",
            actions: {
              testMissing: defineAction({
                uses: ["pkg.target/greet"],
                run: async (_input: unknown, actCtx: ActionContext) =>
                  actCtx.actions.invoke("pkg.target/greet", {}, { binding: "non-existent-binding" }),
              }),
            },
          },
        ],
        {
          actionBindings: {
            "pkg.caller": {
              "pkg.target/greet": { default: { type: "local" } },
            },
          },
        }
      );

      const res = await host.execution.run("pkg.caller/testMissing", {});
      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.error.code, NOT_FOUND);
      assert.deepStrictEqual(res.error.details, {
        action: "pkg.target/greet",
        binding: "non-existent-binding",
      });
    }));

  it("uses 未声明（含跨包及同包远端调用）在执行前均被严格拒绝，同包短名声明正常放行", () =>
    withBindingEnv(async (env) => {
      await env.startRemote({
        remotePackage: {
          id: "pkg.app",
          name: "Remote App Package",
          actions: { worker: defineAction({ run: () => ({ remoteDone: true }) }) },
        },
        server: { token: "token-uses", enableManagement: false, packageAllowlist: ["*"] },
        profileName: "office",
      });

      const host = await env.createHost(
        [
          {
            id: "pkg.target",
            name: "External Target",
            actions: { act: defineAction({ run: () => ({ done: true }) }) },
          },
          {
            id: "pkg.app",
            name: "Application Package",
            actions: {
              "unauth-cross": defineAction({
                uses: [],
                run: async (_input: unknown, actCtx: ActionContext) =>
                  actCtx.actions.invoke("pkg.target/act", {}, { binding: "office" }),
              }),
              "unauth-same-remote": defineAction({
                uses: [],
                run: async (_input: unknown, actCtx: ActionContext) =>
                  actCtx.actions.invoke("pkg.app/worker", {}, { binding: "office" }),
              }),
              "auth-same-remote-short": defineAction({
                uses: ["worker"],
                run: async (_input: unknown, actCtx: ActionContext) =>
                  actCtx.actions.invoke("pkg.app/worker", {}, { binding: "office" }),
              }),
            },
          },
        ],
        {
          actionBindings: {
            "pkg.app": {
              "pkg.target/act": { office: { type: "remote", profile: "office" } },
              "pkg.app/worker": { office: { type: "remote", profile: "office" } },
            },
          },
        }
      );

      const resCross = await host.execution.run("pkg.app/unauth-cross", {});
      assert.strictEqual(resCross.ok, false);
      assert.strictEqual(resCross.error.code, UNDECLARED_ACTION_DEPENDENCY);

      const resSameUndeclared = await host.execution.run("pkg.app/unauth-same-remote", {});
      assert.strictEqual(resSameUndeclared.ok, false);
      assert.strictEqual(resSameUndeclared.error.code, UNDECLARED_ACTION_DEPENDENCY);

      const resSameShort = await host.execution.run("pkg.app/auth-same-remote-short", {});
      assert.strictEqual(resSameShort.ok, true);
      assert.deepStrictEqual((resSameShort as any).data, { remoteDone: true });
    }));

  it("不同调用方对同一目标 Action 完全限定引用绑定配置严格隔离", () =>
    withBindingEnv(async (env) => {
      await env.startRemote({
        remotePackage: {
          id: "pkg.shared",
          name: "Remote Shared Service",
          actions: { execute: defineAction({ run: () => ({ routedTo: "remote-cluster" }) }) },
        },
        server: { token: "token-shared", enableManagement: false, packageAllowlist: ["*"] },
        profileName: "office",
      });

      const invokeShared = defineAction({
        uses: ["pkg.shared/execute"],
        run: async (_input: unknown, actCtx: ActionContext) => actCtx.actions.invoke("pkg.shared/execute", {}),
      });

      const host = await env.createHost(
        [
          {
            id: "pkg.shared",
            name: "Local Shared Service",
            actions: { execute: defineAction({ run: () => ({ routedTo: "local-instance" }) }) },
          },
          { id: "pkg.client-a", name: "Client A", actions: { runAction: invokeShared } },
          { id: "pkg.client-b", name: "Client B", actions: { runAction: invokeShared } },
        ],
        {
          actionBindings: {
            "pkg.client-a": {
              "pkg.shared/execute": { default: { type: "remote", profile: "office" } },
            },
            "pkg.client-b": {
              "pkg.shared/execute": { default: { type: "local" } },
            },
          },
        }
      );

      const resA = await host.execution.run("pkg.client-a/runAction", {});
      assert.strictEqual(resA.ok, true);
      assert.deepStrictEqual((resA as any).data, { routedTo: "remote-cluster" });

      const resB = await host.execution.run("pkg.client-b/runAction", {});
      assert.strictEqual(resB.ok, true);
      assert.deepStrictEqual((resB as any).data, { routedTo: "local-instance" });
    }));

  it("支持从 packageRoot/.actiondock/bindings.json 加载文件绑定并在修改后保持初始快照，且 API 配置优先覆盖文件", () =>
    withBindingEnv(
      async (env) => {
        await env.startRemote({
          remotePackage: {
            id: "pkg.remote-svc",
            name: "Remote Target",
            actions: { action: defineAction({ run: () => ({ executedAt: "remote-office" }) }) },
          },
          server: { token: "token-file-test", enableManagement: false, packageAllowlist: ["*"] },
          profileName: "office",
        });

        const bindingsDir = join(env.tempPkgDir!, ".actiondock");
        mkdirSync(bindingsDir, { recursive: true });
        const bindingsFilePath = join(bindingsDir, "bindings.json");
        writeFileSync(
          bindingsFilePath,
          JSON.stringify({
            bindings: {
              "pkg.remote-svc/action": {
                default: { type: "remote", profile: "office" },
              },
            },
          }),
          "utf-8"
        );

        const callRemoteAction = defineAction({
          uses: ["pkg.remote-svc/action"],
          run: async (_input: unknown, actCtx: ActionContext) => actCtx.actions.invoke("pkg.remote-svc/action", {}),
        });

        const host = await env.createHost(
          [
            {
              id: "pkg.file-caller",
              name: "File Configured Caller",
              packageRoot: env.tempPkgDir,
              actions: { runCall: callRemoteAction },
            },
            {
              id: "pkg.api-override-caller",
              name: "API Override Caller",
              packageRoot: env.tempPkgDir,
              actions: { runCall: callRemoteAction },
            },
          ],
          {
            actionBindings: {
              "pkg.api-override-caller": {
                "pkg.remote-svc/action": { default: { type: "local" } },
              },
            },
          }
        );

        writeFileSync(bindingsFilePath, JSON.stringify({ bindings: {} }), "utf-8");

        const resFile = await host.execution.run("pkg.file-caller/runCall", {});
        assert.strictEqual(resFile.ok, true);
        assert.deepStrictEqual((resFile as any).data, { executedAt: "remote-office" });

        const resApiOverride = await host.execution.run("pkg.api-override-caller/runCall", {});
        assert.strictEqual(resApiOverride.ok, false);
        assert.strictEqual(resApiOverride.error.code, "PACKAGE_NOT_FOUND");
      },
      { withPkgDir: true }
    ));

  it("API 配置对象在 Host 初始化及调用后被外部修改，运行时快照不受任何影响", () =>
    withBindingEnv(async (env) => {
      await env.startRemote({
        remotePackage: {
          id: "pkg.target-immut",
          name: "Immut Target",
          actions: { serve: defineAction({ run: () => ({ immutOk: true }) }) },
        },
        server: { token: "token-immut", enableManagement: false, packageAllowlist: ["*"] },
        profileName: "office",
      });

      const targetBinding = { type: "remote" as const, profile: "office" };
      const groupBinding = { default: targetBinding };
      const actionGroup = { "pkg.target-immut/serve": groupBinding };
      const mutableBindings = { "pkg.mut-caller": actionGroup };

      const host = await env.createHost(
        [
          {
            id: "pkg.mut-caller",
            name: "Mutable Caller",
            actions: {
              call: defineAction({
                uses: ["pkg.target-immut/serve"],
                run: async (_input: unknown, actCtx: ActionContext) =>
                  actCtx.actions.invoke("pkg.target-immut/serve", {}),
              }),
            },
          },
        ],
        { actionBindings: mutableBindings }
      );

      (targetBinding as any).profile = "tampered-profile";
      (groupBinding as any).default = { type: "local" };
      (actionGroup as any)["pkg.target-immut/serve"] = {};
      delete (mutableBindings as any)["pkg.mut-caller"];

      const res = await host.execution.run("pkg.mut-caller/call", {});
      assert.strictEqual(res.ok, true);
      assert.deepStrictEqual((res as any).data, { immutOk: true });
    }));

  it("业务代码显式 catch 特定远端错误后 fallback 本地成功，非框架自动回退", () =>
    withBindingEnv(async (env) => {
      await env.startRemote({
        remotePackage: {
          id: "pkg.flaky",
          name: "Remote Flaky Service",
          actions: {
            operate: defineAction({
              run: () => {
                throw new ActionDockError("REMOTE_TEMP_DOWN" as any, "Remote subsystem temporarily down");
              },
            }),
          },
        },
        server: { token: "token-flaky", enableManagement: false, packageAllowlist: ["*"] },
        profileName: "office",
      });

      const host = await env.createHost(
        [
          {
            id: "pkg.flaky",
            name: "Local Flaky Service",
            actions: { operate: defineAction({ run: () => ({ status: "local-fallback-success" }) }) },
          },
          {
            id: "pkg.resilient-client",
            name: "Resilient Client",
            actions: {
              execute: defineAction({
                uses: ["pkg.flaky/operate"],
                run: async (_input: unknown, actCtx: ActionContext) => {
                  let caughtErrorCode = "";
                  let output: any;
                  try {
                    output = await actCtx.actions.invoke("pkg.flaky/operate", {}, { binding: "office" });
                  } catch (err: any) {
                    if (err instanceof ActionDockError && String(err.code) === "REMOTE_TEMP_DOWN") {
                      caughtErrorCode = err.code;
                      output = await actCtx.actions.invoke("pkg.flaky/operate", {}, { binding: "local" });
                    } else {
                      throw err;
                    }
                  }
                  return { output, caughtErrorCode };
                },
              }),
            },
          },
        ],
        {
          actionBindings: {
            "pkg.resilient-client": {
              "pkg.flaky/operate": {
                local: { type: "local" },
                office: { type: "remote", profile: "office" },
              },
            },
          },
        }
      );

      const res = await host.execution.run("pkg.resilient-client/execute", {});
      assert.strictEqual(res.ok, true);
      assert.deepStrictEqual((res as any).data, {
        output: { status: "local-fallback-success" },
        caughtErrorCode: "REMOTE_TEMP_DOWN",
      });
    }));

  it("远端调用受 maxSubRuns 配额约束并在调用结束后及时释放槽位", () =>
    withBindingEnv(async (env) => {
      await env.startRemote({
        remotePackage: {
          id: "pkg.quota-remote",
          name: "Quota Remote",
          actions: {
            "slow-task": defineAction({
              run: async (input: { durationMs: number }) => {
                if (input.durationMs > 0) {
                  await new Promise((r) => setTimeout(r, input.durationMs));
                }
                return { finished: true, ms: input.durationMs };
              },
            }),
          },
        },
        server: { token: "token-quota", enableManagement: false, packageAllowlist: ["*"] },
        profileName: "office",
      });

      const host = await env.createHost(
        [
          {
            id: "pkg.quota-caller",
            name: "Quota Caller",
            actions: {
              testQuota: defineAction({
                uses: ["pkg.quota-remote/slow-task"],
                run: async (_input: unknown, actCtx: ActionContext) => {
                  const firstInvocationPromise = actCtx.actions.invoke(
                    "pkg.quota-remote/slow-task",
                    { durationMs: 40 },
                    { binding: "office" }
                  );

                  let secondRejectedCode = "";
                  try {
                    await actCtx.actions.invoke(
                      "pkg.quota-remote/slow-task",
                      { durationMs: 5 },
                      { binding: "office" }
                    );
                  } catch (err: any) {
                    if (err instanceof ActionDockError) {
                      secondRejectedCode = err.code;
                    }
                  }

                  const firstResult = await firstInvocationPromise;
                  const thirdResult = await actCtx.actions.invoke(
                    "pkg.quota-remote/slow-task",
                    { durationMs: 0 },
                    { binding: "office" }
                  );

                  return { firstResult, secondRejectedCode, thirdResult };
                },
              }),
            },
          },
        ],
        {
          maxSubRuns: 1,
          actionBindings: {
            "pkg.quota-caller": {
              "pkg.quota-remote/slow-task": { office: { type: "remote", profile: "office" } },
            },
          },
        }
      );

      const res = await host.execution.run("pkg.quota-caller/testQuota", {});
      assert.strictEqual(res.ok, true);
      assert.deepStrictEqual((res as any).data, {
        firstResult: { finished: true, ms: 40 },
        secondRejectedCode: ACTION_SUBRUN_LIMIT,
        thirdResult: { finished: true, ms: 0 },
      });
    }));

  it("命名远端调用不应假报本地同名 Action 环路死锁", () =>
    withBindingEnv(async (env) => {
      await env.startRemote({
        remotePackage: {
          id: "pkg.recursive",
          name: "Recursive Remote",
          actions: {
            step: defineAction({
              run: (input: { depth: number }) => ({ executedOnRemote: true, depth: input.depth }),
            }),
          },
        },
        server: { token: "token-recursive", enableManagement: false, packageAllowlist: ["*"] },
        profileName: "office",
      });

      const host = await env.createHost(
        [
          {
            id: "pkg.recursive",
            name: "Recursive Local",
            actions: {
              step: defineAction({
                uses: ["step"],
                run: async (input: { depth: number; target: "local" | "remote" }, actCtx: ActionContext) => {
                  const binding = input.target === "remote" ? "office" : "local";
                  return actCtx.actions.invoke("pkg.recursive/step", { depth: input.depth + 1 }, { binding });
                },
              }),
            },
          },
        ],
        {
          actionBindings: {
            "pkg.recursive": {
              "pkg.recursive/step": {
                local: { type: "local" },
                office: { type: "remote", profile: "office" },
              },
            },
          },
        }
      );

      const remoteRes = await host.execution.run("pkg.recursive/step", { depth: 0, target: "remote" });
      assert.strictEqual(remoteRes.ok, true);
      assert.deepStrictEqual((remoteRes as any).data, { executedOnRemote: true, depth: 1 });

      const localRes = await host.execution.run("pkg.recursive/step", { depth: 0, target: "local" });
      assert.strictEqual(localRes.ok, false);
      assert.strictEqual(localRes.error.code, ACTION_CALL_CYCLE);
    }));

  it("profile 由 Host 初始化时从 customHome 读取并冻结连接信息，不跟随后续 profile use 或 remove 变动", () =>
    withBindingEnv(async (env) => {
      await env.startRemote({
        remotePackage: {
          id: "pkg.profile-target",
          name: "Profile Target",
          actions: { ping: defineAction({ run: () => ({ profileConn: "stable" }) }) },
        },
        server: { token: "token-profile-test", enableManagement: false, packageAllowlist: ["*"] },
        profileName: "office",
      });

      const host = await env.createHost(
        [
          {
            id: "pkg.profile-caller",
            name: "Profile Caller",
            actions: {
              testCall: defineAction({
                uses: ["pkg.profile-target/ping"],
                run: async (_input: unknown, actCtx: ActionContext) =>
                  actCtx.actions.invoke("pkg.profile-target/ping", {}, { binding: "office" }),
              }),
            },
          },
        ],
        {
          actionBindings: {
            "pkg.profile-caller": {
              "pkg.profile-target/ping": { office: { type: "remote", profile: "office" } },
            },
          },
        }
      );

      useProfile("local", env.tempHome);
      removeProfile("office", env.tempHome);

      const res = await host.execution.run("pkg.profile-caller/testCall", {});
      assert.strictEqual(res.ok, true);
      assert.deepStrictEqual((res as any).data, { profileConn: "stable" });
    }));

  it("远端执行成功后可从父运行事件日志查到 remoteRunId 关联", () =>
    withBindingEnv(async (env) => {
      await env.startRemote({
        remotePackage: {
          id: "pkg.audit-target",
          name: "Audit Target",
          actions: { work: defineAction({ run: () => ({ auditSuccess: true }) }) },
        },
        server: { token: "token-audit", enableManagement: false, packageAllowlist: ["*"] },
        profileName: "office",
      });

      const host = await env.createHost(
        [
          {
            id: "pkg.audit-caller",
            name: "Audit Caller",
            actions: {
              runAudit: defineAction({
                uses: ["pkg.audit-target/work"],
                run: async (_input: unknown, actCtx: ActionContext) =>
                  actCtx.actions.invoke("pkg.audit-target/work", {}, { binding: "office" }),
              }),
            },
          },
        ],
        {
          actionBindings: {
            "pkg.audit-caller": {
              "pkg.audit-target/work": { office: { type: "remote", profile: "office" } },
            },
          },
        }
      );

      const ticket = await host.execution.start("pkg.audit-caller/runAudit", {});
      assert.ok(ticket.runId);

      const events: ExecutionEvent[] = [];
      const eventSubscription = (async () => {
        try {
          for await (const evt of host.events(ticket.runId)) {
            events.push(evt);
            if (evt.type === "finish") {
              break;
            }
          }
        } catch {}
      })();

      const execResult = await ticket.result!;
      await eventSubscription;

      assert.strictEqual(execResult.ok, true);

      const logEvents = events.filter((e) => e.type === "log");
      const hasRemoteRunIdLog = logEvents.some(
        (e) => typeof (e as any).message === "string" && (e as any).message.includes("remoteRunId=")
      );

      assert.strictEqual(
        hasRemoteRunIdLog,
        true,
        `Parent run event stream must contain a log entry with 'remoteRunId='. Captured logs: ${JSON.stringify(
          logEvents
        )}`
      );
    }));
});
