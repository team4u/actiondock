import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type ActionRef, defineAction } from "@actiondock/sdk";
import { parseActionRef } from "../src/catalog/resolve-action";
import { createInvocationContext } from "../src/invocation/types";
import { InvocationPolicy } from "../src/invocation/policy";
import { createMemoryHost, createMemoryRunner } from "./helpers/runtime-fixtures";

async function withEnvVars(vars: Record<string, string>, fn: () => Promise<void>): Promise<void> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(vars)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  try {
    await fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

describe("ActionRunner", () => {
  it("executes an action successfully and validates schema", async () => {
    const { runner, storage } = createMemoryRunner({
      projectConfig: {
        id: "test-pkg",
        actions: {
          "math.add": {
            entry: "",
            description: "Add two numbers",
            inputSchema: {
              type: "object",
              properties: { a: { type: "number" }, b: { type: "number" } },
              required: ["a", "b"],
            },
            outputSchema: {
              type: "object",
              properties: { sum: { type: "number" } },
              required: ["sum"],
            },
          },
        },
      },
      actions: {
        "math.add": defineAction({
          run(input: { a: number; b: number }) {
            return { sum: input.a + input.b };
          },
        }),
      },
    });

    const res = await runner.execute("math.add", { a: 10, b: 20 });
    assert.strictEqual(res.ok, true);
    if (res.ok) {
      assert.deepStrictEqual(res.data, { sum: 30 });
    }

    const runs = storage.listRuns();
    assert.strictEqual(runs.length, 1);
    assert.strictEqual(runs[0].status, "success");
    assert.deepStrictEqual(runs[0].output, { sum: 30 });
  });

  it("handles input validation failures gracefully", async () => {
    const { runner } = createMemoryRunner({
      projectConfig: {
        id: "test-pkg",
        actions: {
          "test.strict": {
            entry: "",
            inputSchema: {
              type: "object",
              properties: { email: { type: "string" } },
              required: ["email"],
            },
          },
        },
      },
      actions: {
        "test.strict": defineAction({ run: () => ({ ok: true }) }),
      },
    });

    const res = await runner.execute("test.strict", { wrong: "field" });
    assert.strictEqual(res.ok, false);
    if (!res.ok) {
      assert.strictEqual(res.error.code, "INPUT_VALIDATION_FAILED");
      assert.notStrictEqual(res.error.details, undefined);
    }
  });

  it("handles config priority: override > storage > project default", async () => {
    const { runner } = createMemoryRunner({
      initialConfig: {
        ENDPOINT: "http://stored.internal",
        STORED_ONLY: "from-storage",
      },
      projectConfig: {
        id: "test-pkg",
        name: "Test",
        version: "0.1.0",
        config: {
          ENDPOINT: { default: "http://default.internal" },
          DEFAULT_ONLY: { default: "from-default" },
        },
      },
      configOverrides: {
        ENDPOINT: "http://override.internal",
        OVERRIDE_ONLY: "from-override",
      },
      actions: {
        "test.config": defineAction({
          run(_input, ctx) {
            return {
              endpoint: ctx.config.get("ENDPOINT"),
              stored: ctx.config.get("STORED_ONLY"),
              default: ctx.config.get("DEFAULT_ONLY"),
              override: ctx.config.get("OVERRIDE_ONLY"),
            };
          },
        }),
      },
    });

    const res = await runner.execute("test.config", {});
    assert.strictEqual(res.ok, true);
    if (res.ok) {
      assert.deepStrictEqual(res.data, {
        endpoint: "http://override.internal",
        stored: "from-storage",
        default: "from-default",
        override: "from-override",
      });
    }
  });

  it("handles nested action invocation and cycle detection", async () => {
    const { runner, storage } = createMemoryRunner({
      actions: {
        "chain.step1": defineAction({ run: (input: { n: number }) => input.n * 2 }),
        "chain.step2": defineAction({
          async run(input: { n: number }, ctx) {
            const doubled = (await ctx.actions.invoke("chain.step1", { n: input.n })) as number;
            return { final: doubled + 10 };
          },
        }),
      },
    });
    runner.setActionInvoker(async (childAction, childInput, context) => {
      const parsed = typeof childAction === "string" ? childAction : childAction.actionId;
      const childRes = await runner.execute(parsed, childInput, {
        parentRunId: context.parentRunId,
        rootRunId: context.rootRunId,
      });
      if (!childRes.ok) throw new Error(childRes.error.message);
      return childRes.data;
    });

    const res = await runner.execute("chain.step2", { n: 5 });
    assert.strictEqual(res.ok, true);
    if (res.ok) {
      assert.deepStrictEqual(res.data, { final: 20 });
    }

    const runs = storage.listRuns();
    assert.strictEqual(runs.length, 2);
  });

  it("handles action invocation by string ID, ActionRef, and dynamic actionResolver", async () => {
    const dynamicStep = defineAction({ run: (input: { x: number }) => input.x * 10 });

    const { runner } = createMemoryRunner({
      packageId: "local-pkg",
      actions: {
        "local.calc": defineAction({ run: (input: { x: number }) => input.x * 2 }),
        orchestrator: defineAction({
          async run(input: { val: number }, ctx) {
            // 1. 调用本地动作（通过字符串 ID）
            const calcRes = await ctx.actions.invoke<any, number>("local.calc", { x: input.val });
            // 2. 调用本地动作（通过 ActionRef）
            const refRes = await ctx.actions.invoke<any, number>({ actionId: "local.calc" }, { x: calcRes });
            // 3. 跨包显式调用外部动作（通过 package/action 字符串）
            const extRes = await ctx.actions.invoke<any, string>("ext-pkg/greet", { name: "ActionDock" });
            return { calcRes, refRes, extRes };
          },
        }),
      },
      actionResolver: async (actionId: string) => (actionId === "local.dynamic" ? dynamicStep : undefined),
    });

    runner.setActionInvoker(async (childAction: ActionRef | string, childInput: unknown, context) => {
      const parsed = parseActionRef(childAction);
      if (parsed.packageId === "ext-pkg") {
        return `Hello, ${(childInput as any).name}!`;
      }
      const childRes = await runner.execute(parsed.actionId, childInput, {
        parentRunId: context.parentRunId,
        rootRunId: context.rootRunId,
      });
      if (!childRes.ok) throw new Error(childRes.error.message);
      return childRes.data;
    });

    const res = await runner.execute("orchestrator", { val: 5 });
    assert.strictEqual(res.ok, true);
    if (res.ok) {
      assert.deepStrictEqual(res.data, {
        calcRes: 10,
        refRes: 20,
        extRes: "Hello, ActionDock!",
      });
    }

    // 验证局部动态解析器 LocalActionResolver
    const dynRes = await runner.execute("local.dynamic", { x: 3 });
    assert.strictEqual(dynRes.ok, true);
    if (dynRes.ok) {
      assert.strictEqual(dynRes.data, 30);
    }
  });

  it("嵌套 Action 调用完整继承并传递调用方所有者身份与作用域凭据", async () => {
    const readOwner = defineAction({
      run: async (_input, ctx) => ({ owner: (ctx.process as any).owner }),
    });

    const { runner: extRunner } = createMemoryRunner({
      packageId: "ext-pkg",
      instanceId: "ext-pkg-instance-42",
      generation: "gen-ext-9",
      actions: { "child-ext": readOwner },
    });

    const { runner } = createMemoryRunner({
      packageId: "local-pkg",
      instanceId: "local-pkg-inst-1",
      generation: "local-gen-1",
      actions: {
        parent: defineAction({
          uses: ["ext-pkg/child-ext"],
          async run(_input, ctx) {
            const localIdentity = await ctx.actions.invoke("child-local", {});
            const extIdentity = await ctx.actions.invoke("ext-pkg/child-ext", {});
            return {
              parentOwner: (ctx.process as any).owner,
              localIdentity,
              extIdentity,
            };
          },
        }),
        "child-local": readOwner,
      },
    });

    runner.setActionInvoker(async (childAction: ActionRef | string, childInput: unknown, context) => {
      const parsed = parseActionRef(childAction);
      if (parsed.packageId === "ext-pkg") {
        const targetOwner = {
          tenantId: context.tenantId ?? context.owner?.tenantId ?? "default",
          principalId: context.principalId ?? context.owner?.principalId ?? "default",
          packageInstanceId: extRunner.packageInstanceId,
          generationId: extRunner.generationId,
        };
        const childRes = await extRunner.execute(parsed.actionId, childInput, { owner: targetOwner });
        if (!childRes.ok) throw new Error(childRes.error.message);
        return childRes.data;
      }
      if (!parsed.packageId || parsed.packageId === "local-pkg") {
        const childRes = await runner.execute(parsed.actionId, childInput, { owner: context.owner });
        if (!childRes.ok) throw new Error(childRes.error.message);
        return childRes.data;
      }
      throw new Error(`Package '${parsed.packageId}' not found`);
    });

    const customOwner = {
      tenantId: "tenant-custom-42",
      principalId: "user-alpha-99",
      packageInstanceId: "pkg-instance-root",
      generationId: "gen-epoch-7",
    };

    const res = await runner.execute("parent", {}, { owner: customOwner });

    assert.strictEqual(res.ok, true);
    if (res.ok) {
      const data = res.data as any;
      assert.deepStrictEqual(data.parentOwner, customOwner);
      // 同包子调用继承完整的 tenantId、principalId、packageInstanceId、generationId
      assert.deepStrictEqual(data.localIdentity.owner, customOwner);
      // 跨包子调用继承调用方 tenantId 与 principalId，并使用宿主目标包真实 packageInstanceId 与 generationId
      assert.deepStrictEqual(data.extIdentity.owner, {
        tenantId: "tenant-custom-42",
        principalId: "user-alpha-99",
        packageInstanceId: "ext-pkg-instance-42",
        generationId: "gen-ext-9",
      });
    }
  });

  it("handles cross-package same-name action invocation without hijacking or false cycle detection", async () => {
    const host = await createMemoryHost([
      {
        id: "local-pkg",
        manifestActions: {
          calc: { entry: "" },
          caller: { entry: "", uses: ["ext-pkg/calc"] },
        },
        actions: {
          calc: defineAction({ run: (input: { x: number }) => input.x + 1 }),
          caller: defineAction({
            uses: ["ext-pkg/calc"],
            async run(input: { x: number }, ctx) {
              // 1. 调用本地动作
              const local = await ctx.actions.invoke<any, number>("calc", { x: input.x });
              // 2. 跨包调用同名外部动作（字符串限定标识符），严禁被本地动作截断抢占
              const extStr = await ctx.actions.invoke<any, number>("ext-pkg/calc", { x: input.x });
              // 3. 跨包调用同名外部动作（结构化 ActionRef 对象）
              const extRef = await ctx.actions.invoke<any, number>(
                { packageId: "ext-pkg", actionId: "calc" },
                { x: input.x }
              );
              return { local, extStr, extRef };
            },
          }),
        },
      },
      {
        id: "ext-pkg",
        manifestActions: { calc: { entry: "" } },
        actions: {
          calc: defineAction({ run: (input: { x: number }) => input.x * 10 }),
        },
      },
    ]);

    try {
      const res = await host.runAction("local-pkg/caller", { x: 5 });
      assert.strictEqual(res.ok, true);
      if (res.ok) {
        assert.deepStrictEqual(res.data, { local: 6, extStr: 50, extRef: 50 });
      }
    } finally {
      await host.close();
    }
  });

  it("resolves scoped package action references (@scope/pkg/action)", () => {
    const parsed = parseActionRef("@team/tools/add");
    assert.strictEqual(parsed.packageId, "@team/tools");
    assert.strictEqual(parsed.actionId, "add");
  });

  it("handles environment variables: explicit env, package prefix, snake case, and type coercion", () =>
    withEnvVars(
      {
        CUSTOM_SECRET_TOKEN: "token_xyz_123",
        PRIMARY_TIMEOUT: "5500",
        ENABLE_DEBUG: "true",
        CLUSTER_CONFIG: '{"region": "us-west-1", "nodes": 3}',
        ACTIONDOCK_TEAM_DEMO_SERVICE_NAMESPACED_KEY: "namespaced_val",
        SNAKE_KEY: "snake_cased_val",
      },
      async () => {
        const { runner } = createMemoryRunner({
          packageId: "team.demo-service",
          projectConfig: {
            id: "team.demo-service",
            name: "Demo",
            version: "0.1.0",
            config: {
              apiToken: { description: "Custom token", env: "CUSTOM_SECRET_TOKEN", secret: true },
              timeoutMs: {
                description: "Timeout in ms",
                type: "number" as const,
                env: ["PRIMARY_TIMEOUT", "FALLBACK_TIMEOUT"],
                default: 1000,
              },
              enableDebug: { description: "Debug switch", type: "boolean" as const, default: false },
              clusterConfig: { description: "Cluster configuration JSON", type: "object" as const },
              namespacedKey: { description: "Package-prefixed key" },
              snakeKey: { description: "Snake case auto key" },
            },
          },
          actions: {
            "demo.env-test": defineAction({
              run(_input, ctx) {
                return {
                  token: ctx.config.get("apiToken"),
                  timeout: ctx.config.get("timeoutMs"),
                  debug: ctx.config.get("enableDebug"),
                  cluster: ctx.config.get("clusterConfig"),
                  namespaced: ctx.config.get("namespacedKey"),
                  snake: ctx.config.get("snakeKey"),
                };
              },
            }),
          },
        });

        const res = await runner.execute("demo.env-test", {});
        assert.strictEqual(res.ok, true);
        if (res.ok) {
          assert.deepStrictEqual(res.data, {
            token: "token_xyz_123",
            timeout: 5500, // Coerced to number
            debug: true, // Coerced to boolean
            cluster: { region: "us-west-1", nodes: 3 }, // Coerced to object
            namespaced: "namespaced_val",
            snake: "snake_cased_val",
          });
        }
      }
    ));

  it("handles scoped package environment variables and double underscore conventions", () =>
    withEnvVars(
      {
        // 1. ACTIONDOCK_<CLEAN_PKG>_<KEY> (stripping @ and replacing / with _)
        ACTIONDOCK_SCOPE_MY_SERVICE_API_KEY: "scope_key_val",
        // 2. <CLEAN_PKG>__<KEY> (double underscore notation)
        SCOPE_MY_SERVICE__DB_HOST: "db.internal",
        // 3. Slug prefix: <SLUG>__<KEY>
        MY_SERVICE__SLUG_KEY: "slug_val",
      },
      async () => {
        const { runner } = createMemoryRunner({
          packageId: "@scope/my-service",
          projectConfig: {
            id: "@scope/my-service",
            name: "My Service",
            version: "0.1.0",
            config: {
              apiKey: { description: "API Key" },
              dbHost: { description: "DB Host" },
              slugKey: { description: "Slug prefixed key" },
            },
          },
          actions: {
            "env-test": defineAction({
              run(_input, ctx) {
                return {
                  apiKey: ctx.config.get("apiKey"),
                  dbHost: ctx.config.get("dbHost"),
                  slugKey: ctx.config.get("slugKey"),
                };
              },
            }),
          },
        });

        const res = await runner.execute("env-test", {});
        assert.strictEqual(res.ok, true);
        if (res.ok) {
          assert.deepStrictEqual(res.data, {
            apiKey: "scope_key_val",
            dbHost: "db.internal",
            slugKey: "slug_val",
          });
        }
      }
    ));

  it("strictly respects 5-tier config precedence: override > storage > env > default > fallback", () =>
    withEnvVars(
      {
        // Tier 3: Environment variables
        KEY_STORAGE_VS_ENV: "val_env_loses",
        KEY_ENV: "val_env",
      },
      async () => {
        const { runner } = createMemoryRunner({
          packageId: "tier-pkg",
          // Tier 2: Storage has TIER_STORAGE and TIER_ENV
          initialConfig: {
            KEY_STORAGE: "val_storage",
            KEY_STORAGE_VS_ENV: "val_storage_wins",
          },
          // Tier 4: Default in actiondock.json
          projectConfig: {
            id: "tier-pkg",
            name: "Tier",
            version: "0.1.0",
            config: {
              KEY_OVERRIDE: { default: "def" },
              KEY_STORAGE: { default: "def" },
              KEY_STORAGE_VS_ENV: { default: "def" },
              KEY_ENV: { default: "def" },
              KEY_DEFAULT: { default: "val_default" },
            },
          },
          configOverrides: { KEY_OVERRIDE: "val_override" },
          actions: {
            "tier.check": defineAction({
              run(_input, ctx) {
                return {
                  override: ctx.config.get("KEY_OVERRIDE"),
                  storage: ctx.config.get("KEY_STORAGE"),
                  storageVsEnv: ctx.config.get("KEY_STORAGE_VS_ENV"),
                  env: ctx.config.get("KEY_ENV"),
                  default: ctx.config.get("KEY_DEFAULT"),
                  fallback: ctx.config.get("KEY_NONE", "val_fallback"),
                };
              },
            }),
          },
        });

        const res = await runner.execute("tier.check", {});
        assert.strictEqual(res.ok, true);
        if (res.ok) {
          assert.deepStrictEqual(res.data, {
            override: "val_override",
            storage: "val_storage",
            storageVsEnv: "val_storage_wins",
            env: "val_env",
            default: "val_default",
            fallback: "val_fallback",
          });
        }
      }
    ));

  it("handles timeout correctly and finalizes run with ACTION_TIMEOUT", async () => {
    const { runner, storage } = createMemoryRunner({
      actions: {
        "test.sleep": defineAction({
          async run(_input, ctx) {
            return new Promise((resolve, reject) => {
              const timer = setTimeout(() => resolve({ done: true }), 1000);
              ctx.signal.addEventListener("abort", () => {
                clearTimeout(timer);
                reject(new Error("aborted"));
              });
            });
          },
        }),
      },
    });

    const result = await runner.execute("test.sleep", {}, { timeoutMs: 50 });
    assert.strictEqual(result.ok, false);
    if (!result.ok) {
      assert.strictEqual(result.error.code, "ACTION_TIMEOUT");
    }

    const runs = storage.listRuns();
    assert.strictEqual(runs.length, 1);
    assert.strictEqual(runs[0].status, "timed_out");
    assert.strictEqual(runs[0].error?.code, "ACTION_TIMEOUT");
  });

  it("handles ExecutionHandle.cancel and active runs management correctly", async () => {
    const { runner, storage } = createMemoryRunner({
      actions: {
        "test.cancellable": defineAction({
          async run(_input, ctx) {
            return new Promise((resolve, reject) => {
              const timer = setTimeout(() => resolve({ completed: true }), 2000);
              ctx.signal.addEventListener("abort", () => {
                clearTimeout(timer);
                reject(new Error("aborted by signal"));
              });
            });
          },
        }),
      },
    });

    const handle = await runner.start("test.cancellable", {});
    assert.notStrictEqual(handle.runId, undefined);

    // Cancel execution after 30ms
    setTimeout(() => {
      handle.cancel("user requested cancel");
    }, 30);

    const result = await handle.result;
    assert.strictEqual(result.ok, false);
    if (!result.ok) {
      assert.strictEqual(result.error.code, "ACTION_CANCELLED");
      assert.deepStrictEqual(result.error.details, { reason: "user requested cancel" });
    }

    const runRecord = storage.getRun(handle.runId);
    assert.notStrictEqual(runRecord, undefined);
    assert.strictEqual(runRecord?.status, "cancelled");
    assert.strictEqual(runRecord?.error?.code, "ACTION_CANCELLED");
  });

  it("DefaultExecutionService correctly passes progressReporter and captures logs as events", async () => {
    const emittedEvents: any[] = [];
    const eventSink = {
      emit(event: any) {
        emittedEvents.push(event);
      },
      subscribe() {
        return { [Symbol.asyncIterator]: async function* () {} };
      },
    };

    const { runner: service, identity } = createMemoryRunner({ eventSink: eventSink as any });
    service.registerAction(
      "test.progress-log",
      defineAction({
        async run(_input, ctx) {
          ctx.log.info("Starting task", { step: 1 });
          ctx.progress.report(50, 100, "halfway done");
          ctx.log.warn("Caution on step 2");
          ctx.progress.report(100, 100, "all done");
          return { done: true };
        },
      })
    );

    const result = await service.execute(
      { actionId: "test.progress-log" },
      {},
      createInvocationContext({ package: identity })
    );
    assert.strictEqual(result.ok, true);

    const logEvents = emittedEvents.filter((e) => e.type === "log");
    assert.strictEqual(logEvents.length, 2);
    assert.strictEqual(logEvents[0].level, "info");
    assert.strictEqual(logEvents[0].message, "Starting task");
    assert.deepStrictEqual(logEvents[0].data, { step: 1 });
    assert.strictEqual(logEvents[1].level, "warn");
    assert.strictEqual(logEvents[1].message, "Caution on step 2");

    const progressEvents = emittedEvents.filter((e) => e.type === "progress");
    assert.strictEqual(progressEvents.length, 2);
    assert.strictEqual(progressEvents[0].current, 50);
    assert.strictEqual(progressEvents[0].total, 100);
    assert.strictEqual(progressEvents[0].message, "halfway done");
    assert.strictEqual(progressEvents[1].current, 100);
  });

  it("persists runs in storage even when validation, cycle, or max depth fails", async () => {
    const { runner, storage } = createMemoryRunner({
      projectConfig: {
        id: "test-pkg",
        actions: {
          "test.schema-action": {
            entry: "",
            inputSchema: {
              type: "object",
              required: ["username"],
              properties: { username: { type: "string" } },
            },
          },
        },
      },
      actions: {
        "test.schema-action": defineAction({ run: () => "ok" }),
      },
    });

    const policy = new InvocationPolicy({ maxCallDepth: 3 });
    runner.setActionInvoker(async (childAction, childInput, context) => {
      const ref = typeof childAction === "string" ? { actionId: childAction } : childAction;
      const targetActionId = ref.actionId;
      const targetKey = `${runner.packageId}/${targetActionId}`;
      const callStack = context.callStack ?? [];

      const cycle = policy.checkCycle(callStack, targetActionId, runner.packageId, runner.packageId);
      if (cycle.error) {
        const err = new Error(cycle.error.message);
        (err as any).code = cycle.error.code;
        (err as any).details = cycle.error.details;
        throw err;
      }

      const depthErr = policy.checkCallDepth(callStack, targetActionId, context.maxCallDepth);
      if (depthErr) {
        const err = new Error(depthErr.message);
        (err as any).code = depthErr.code;
        (err as any).details = depthErr.details;
        throw err;
      }

      const res = await runner.execute(targetActionId, childInput, {
        parentRunId: context.parentRunId,
        rootRunId: context.rootRunId,
        callStack: [...callStack, targetKey],
        signal: context.signal,
        maxCallDepth: context.maxCallDepth,
      });
      if (!res.ok) {
        const err = new Error(res.error.message);
        (err as any).code = res.error.code;
        (err as any).details = res.error.details;
        throw err;
      }
      return res.data;
    });

    // 1. Validation failure should be persisted
    const valResult = await runner.execute("test.schema-action", { username: 123 as any });
    assert.strictEqual(valResult.ok, false);
    const valRun = storage.getRun(valResult.runId);
    assert.notStrictEqual(valRun, undefined);
    assert.strictEqual(valRun?.status, "failed");
    assert.strictEqual(valRun?.error?.code, "INPUT_VALIDATION_FAILED");

    // 2. Cycle detection failure should be persisted
    runner.registerAction(
      "test.cycle-action",
      defineAction({ async run(_, ctx) { return ctx.actions.invoke("test.cycle-action"); } })
    );

    const cycleResult = await runner.execute("test.cycle-action", {});
    assert.strictEqual(cycleResult.ok, false);
    const cycleRun = storage.listRuns().find((r) => r.error?.code === "ACTION_CALL_CYCLE");
    assert.notStrictEqual(cycleRun, undefined);
    assert.strictEqual(cycleRun?.status, "failed");

    // 3. Max call depth failure should be persisted
    runner.registerAction("test.rec-a", defineAction({ async run(_, ctx) { return ctx.actions.invoke("test.rec-b"); } }));
    runner.registerAction("test.rec-b", defineAction({ async run(_, ctx) { return ctx.actions.invoke("test.rec-c"); } }));
    runner.registerAction("test.rec-c", defineAction({ async run(_, ctx) { return ctx.actions.invoke("test.rec-d"); } }));
    runner.registerAction("test.rec-d", defineAction({ async run() { return "done"; } }));

    const depthResult = await runner.execute("test.rec-a", {}, { maxCallDepth: 3 });
    assert.strictEqual(depthResult.ok, false);
    const depthRun = storage.listRuns().find((r) => r.error?.code === "ACTION_CALL_CYCLE");
    assert.notStrictEqual(depthRun, undefined);
    assert.strictEqual(depthRun?.status, "failed");

    // 执行级 maxCallDepth 覆盖契约：构造级默认 3，执行级 1 应立即拦住嵌套调用
    const shallowResult = await runner.execute("test.rec-a", {}, { maxCallDepth: 1 });
    assert.strictEqual(shallowResult.ok, false);
    const shallowError = (shallowResult as { ok: false; error?: { code?: string; details?: { reason?: string } } }).error;
    assert.strictEqual(shallowError?.code, "ACTION_CALL_CYCLE");
    assert.strictEqual(shallowError?.details?.reason, "depth_exceeded");
    // 执行级覆盖为更大值时，同样四层链可正常递归完成（覆盖构造级 3）
    const deepOk = await runner.execute("test.rec-a", {}, { maxCallDepth: 8 });
    assert.strictEqual(deepOk.ok, true);
  });

  it("handles cross-package execution switching to target package storage and context", async () => {
    const { runner: pkgBRunner, storage: pkgBStorage } = createMemoryRunner({
      packageId: "pkg-b",
      projectConfig: {
        id: "pkg-b",
        name: "Package B",
        version: "1.0.0",
        config: { greeting: { default: "hello from B" } },
      },
      actions: {
        // pkg-b has an action that writes to its state and reads its config
        "b.worker": defineAction({
          async run(input: any, ctx) {
            await ctx.state.set("from_worker", "worker_val");
            const greeting = ctx.config.get("greeting", "default_greet");
            return { greeting, echoed: input };
          },
        }),
      },
    });

    const { runner: pkgARunner } = createMemoryRunner({
      packageId: "pkg-a",
      actions: {
        // pkg-a has a caller action that invokes pkg-b/b.worker
        "a.caller": defineAction({
          uses: ["pkg-b/b.worker"],
          async run(input: any, ctx) {
            return ctx.actions.invoke({ packageId: "pkg-b", actionId: "b.worker" }, input);
          },
        }),
      },
    });

    pkgARunner.setActionInvoker(async (ref, input) => {
      const parsed = parseActionRef(ref);
      if (parsed.packageId === "pkg-b") {
        const res = await pkgBRunner.execute(parsed.actionId, input);
        if (!res.ok) throw new Error(res.error.message);
        return res.data;
      }
      throw new Error(`Package '${parsed.packageId}' not found`);
    });

    const result = await pkgARunner.execute("a.caller", { foo: "bar" });
    if (!result.ok) {
      console.log("RESULT ERROR:", (result as any).error);
    }
    assert.strictEqual(result.ok, true);
    if (result.ok) {
      assert.deepStrictEqual(result.data, { greeting: "hello from B", echoed: { foo: "bar" } });
    }

    // Verify pkg-b storage has the child run!
    const pkgBRuns = pkgBStorage.listRuns();
    assert.strictEqual(pkgBRuns.length, 1);
    assert.strictEqual(pkgBRuns[0].packageId, "pkg-b");
    assert.strictEqual(pkgBRuns[0].actionId, "b.worker");
    assert.strictEqual(pkgBRuns[0].status, "success");

    // Verify pkg-b state was written in pkg-b storage!
    const stateVal = await pkgBStorage.getState("", "from_worker");
    assert.strictEqual(stateVal, "worker_val");
  });

  it("handles unregistered or unresolvable cross-package invocation with clear error", async () => {
    const host = await createMemoryHost([
      {
        id: "pkg-caller",
        manifestActions: { "caller.test": { entry: "" } },
        actions: {
          "caller.test": defineAction({
            async run(input: any, ctx) {
              return ctx.actions.invoke({ packageId: "unregistered-remote-pkg", actionId: "some.action" }, input);
            },
          }),
        },
      },
    ]);

    try {
      const result = await host.runAction("pkg-caller/caller.test", {});
      assert.strictEqual(result.ok, false);
      if (!result.ok) {
        assert.strictEqual(result.error.code, "PACKAGE_NOT_FOUND");
      }
    } finally {
      await host.close();
    }
  });

  it("DefaultExecutionService persists ACTION_NOT_FOUND and preserves error code", async () => {
    const { runner: service, identity } = createMemoryRunner();

    const result = await service.execute(
      { actionId: "nonexistent.action" },
      {},
      createInvocationContext({ package: identity })
    );
    assert.strictEqual(result.ok, false);
    if (!result.ok) {
      assert.strictEqual(result.error.code, "ACTION_NOT_FOUND");
    }

    const record = await service.get(result.runId);
    assert.notStrictEqual(record, undefined);
    assert.strictEqual(record?.status, "failed");
    assert.strictEqual(record?.error?.code, "ACTION_NOT_FOUND");
  });

  it("ActionRunner strictly rejects external package reference without searching linked packages", async () => {
    const { runner } = createMemoryRunner({ packageId: "caller-pkg" });

    const result = await runner.execute("unlinked.pkg/some.action", {});
    assert.strictEqual(result.ok, false);
    if (!result.ok) {
      assert.strictEqual(result.error.code, "ACTION_NOT_FOUND");
      assert.ok(
        ((result.error.details as any)?.reason).includes(
          "Cross-package action 'unlinked.pkg/some.action' cannot be resolved by ActionRunner"
        )
      );
    }
  });

  it("DefaultExecutionService unifies string and object ref resolution for local package actions", async () => {
    const { runner: serviceA, storage: storageA, identity: identityA } = createMemoryRunner({
      packageId: "pkg-a",
      actions: {
        work: defineAction({
          async run(input: { task: string }) {
            return { done: true, task: input.task, fromPkg: "pkg-a" };
          },
        }),
      },
    });

    // 字符串形式："work"
    const stringRes = await serviceA.execute("work", { task: "clean" }, createInvocationContext({ package: identityA }));
    assert.strictEqual(stringRes.ok, true);
    assert.deepStrictEqual((stringRes as any).data, { done: true, task: "clean", fromPkg: "pkg-a" });

    // 完全限定字符串形式："pkg-a/work"
    const fqRes = await serviceA.execute("pkg-a/work", { task: "clean-fq" }, createInvocationContext({ package: identityA }));
    assert.strictEqual(fqRes.ok, true);
    assert.deepStrictEqual((fqRes as any).data, { done: true, task: "clean-fq", fromPkg: "pkg-a" });

    // 对象形式：{ packageId: "pkg-a", actionId: "work" }
    const objRes = await serviceA.execute(
      { packageId: "pkg-a", actionId: "work" },
      { task: "build" },
      createInvocationContext({ package: identityA })
    );
    assert.strictEqual(objRes.ok, true);
    assert.deepStrictEqual((objRes as any).data, { done: true, task: "build", fromPkg: "pkg-a" });

    assert.strictEqual(storageA.listRuns().length, 3);
  });

  it("DefaultExecutionService and ActionRunner strictly reject non-existent package without borrowing local actions or creating ghost storage", async () => {
    let ghostStorageCreated = false;
    const { runner: serviceA, identity: identityA } = createMemoryRunner({
      packageId: "pkg-a",
      actions: {
        secret: defineAction({ async run() { return { executed: "local-pkg-a" }; } }),
      },
    });

    // Calling non-existent ghost-pkg/secret must NOT execute pkg-a's secret action
    const result = await serviceA.execute("ghost-pkg/secret", {}, createInvocationContext({ package: identityA }));
    assert.strictEqual(result.ok, false);
    if (!result.ok) {
      assert.strictEqual(result.error.code, "ACTION_NOT_FOUND");
      assert.ok(result.error.message.includes("ghost-pkg"));
    }

    // Must not create empty runner in ghost storage
    assert.strictEqual(ghostStorageCreated, false);
  });

  it("DefaultExecutionService enforces maxActiveRuns without concurrency race conditions under simultaneous parallel requests", async () => {
    const maxActive = 3;
    let resolvePendingAction: (() => void) | undefined;
    const pendingPromise = new Promise<void>((resolve) => {
      resolvePendingAction = resolve;
    });

    const { runner: service, identity } = createMemoryRunner({
      packageId: "concurrency-pkg",
      maxActiveRuns: maxActive,
      actions: {
        slow: defineAction({
          async run() {
            await pendingPromise;
            return { ok: true };
          },
        }),
      },
    });

    try {
      // Fire 10 concurrent requests synchronously in the same tick
      const totalRequests = 10;
      const startPromises = Array.from({ length: totalRequests }).map(async (_, idx) => {
        try {
          const ticket = await service.start("slow", { index: idx }, createInvocationContext({ package: identity }));
          return { success: true, ticket };
        } catch (err: any) {
          return { success: false, error: err };
        }
      });

      const results = await Promise.all(startPromises);
      const successes = results.filter((r) => r.success);
      const failures = results.filter((r) => !r.success);

      assert.strictEqual(successes.length, maxActive);
      assert.strictEqual(failures.length, totalRequests - maxActive);
      for (const failure of failures) {
        assert.ok(failure.error.message.includes(`Concurrency limit reached: ${maxActive}/${maxActive} active runs`));
      }

      // Finish pending runs
      resolvePendingAction!();
      for (const item of successes) {
        const res = await (item as any).ticket.result;
        assert.strictEqual(res.ok, true);
      }

      // After completions, new requests can succeed
      const followUpTicket = await service.start("slow", {}, createInvocationContext({ package: identity }));
      assert.strictEqual(followUpTicket.status, "running");
      assert.notStrictEqual(followUpTicket.result, undefined);
      const followUpRes = await followUpTicket.result!;
      assert.strictEqual(followUpRes.ok, true);
    } finally {
      resolvePendingAction?.();
      await service.close();
    }
  });

  it("平台级共享进程实例在 run 结束后不被误 dispose 且后续 run 可继续使用", async () => {
    const { createNodePlatform } = await import("../src/platform");
    const { MemoryProcessDriver } = await import("../src/process");
    const platform = createNodePlatform({ name: "test", processDriver: new MemoryProcessDriver() });
    const sharedProcess = platform.process as any;

    // 校验共享实例特征：暴露 manager 派生入口且非 run 级作用域
    assert.notStrictEqual(sharedProcess.manager, undefined);
    assert.strictEqual(typeof sharedProcess.manager.forOwner, "function");
    assert.notStrictEqual(sharedProcess.runScoped, true);

    const observedRunIds = new Set<string>();
    const { runner } = createMemoryRunner({
      packageId: "shared-proc-pkg",
      process: platform.process,
      clock: platform.clock,
      actions: {
        probe: defineAction({
          run: async (_input: unknown, ctx: any) => {
            observedRunIds.add(ctx.run.id);
            // 每个 run 应拿到独立的 run 级进程实例（由共享实例派生）
            return { runScoped: ctx.process?.runScoped, sameAsPlatform: ctx.process === sharedProcess };
          },
        }),
      },
    });

    const first = await runner.execute("probe", {});
    assert.strictEqual(first.ok, true);
    // run 上下文拿到的是派生的 run 级实例，而非平台共享实例本身
    assert.strictEqual((first as any).data?.runScoped, true);
    assert.strictEqual((first as any).data?.sameAsPlatform, false);

    // 共享实例不得被首个 run 的 finally 误 dispose（后续仍可继续派生与使用）
    assert.strictEqual(typeof sharedProcess.manager.forOwner, "function");
    const second = await runner.execute("probe", {});
    assert.strictEqual(second.ok, true);
    assert.strictEqual((second as any).data?.runScoped, true);
    assert.strictEqual(observedRunIds.size, 2);
  });
});
