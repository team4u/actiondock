import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { after, describe, it } from "node:test";
import { connectActionDock, type ActionDockService, type RunOptions } from "@actiondock/core";
import { createPackageRuntime } from "@actiondock/core/package";
import { createActionDockHost, startActionDockServer } from "@actiondock/core/server";
import { defineAction, type ActionRef, type ExecutionResult, type JsonSchema, type JsonValue } from "@actiondock/sdk";
import { createActionDockMcpServer } from "../src/adapter";
import { RESERVED_SESSION_INPUT_FIELD as SESSION_ID_ARGUMENT } from "@actiondock/core/project";
import {
  mergeSessionArgument,
  readActionSessionRole,
  resolveGatewaySessionArgument,
  splitSessionArgument,
} from "../src/session-argument";
import { connectMcpInMemory } from "./helpers/in-memory-client";

interface FakeAction {
  id: string;
  packageId?: string;
  description?: string;
  inputSchema?: JsonSchema;
  session?: unknown;
}

interface CapturedCall {
  via: "run" | "start";
  ref: string;
  input: unknown;
  options: RunOptions & { sessionId?: string };
}

type McpServer = Awaited<ReturnType<typeof createActionDockMcpServer>>;
type ToolResult = { isError?: boolean; content: Array<{ type: string; text?: string }> };
type ListedTool = { name: string; description?: string; inputSchema: Record<string, unknown> };

/**
 * 可控服务替身：动作摘要直接携带 session 声明，记录每次派发的 input 与执行选项。
 * 真实宿主尚未透出会话角色字段，适配层逻辑以该替身验证，旧契约另用真实宿主覆盖。
 */
function createFakeService(
  actions: FakeAction[],
  opts: { result?: (call: CapturedCall) => ExecutionResult; stream?: boolean } = {}
) {
  const calls: CapturedCall[] = [];
  const dispatch = (via: "run" | "start", ref: string, input: unknown, options: CapturedCall["options"]) => {
    const call: CapturedCall = { via, ref, input, options };
    calls.push(call);
    return opts.result ? opts.result(call) : { ok: true, runId: "run-1", data: { echo: input } };
  };
  const service = {
    info: async () => [{ id: "browser", name: "browser", version: "1.0.0" }],
    discovery: {
      listActions: async () => actions.map((action) => ({ ...action })),
      describeAction: async (ref: string) => {
        const found = actions.find((action) => action.id === ref || ref.endsWith(`/${action.id}`));
        if (!found) throw new Error(`describeAction: ${ref} not found`);
        return { ...found };
      },
      listPlaybooks: async () => [],
      describePlaybook: async () => {
        throw new Error("no playbooks");
      },
    },
    execution: {
      run: async (ref: string, input: unknown, options: CapturedCall["options"]) =>
        dispatch("run", ref, input, options),
      start: async (ref: string, input: unknown, options: CapturedCall["options"]) => {
        const result = dispatch("start", ref, input, options);
        return {
          runId: "run-1",
          status: "running",
          ...(opts.stream ? {} : { result: Promise.resolve(result) }),
        };
      },
    },
    ...(opts.stream
      ? {
          events: {
            events: async function* () {
              yield { type: "progress", current: 1, total: 1, message: "stepped" };
              yield { type: "finish", result: { ok: true, runId: "run-1", data: { streamed: true } } };
            },
          },
        }
      : {}),
    close: async () => {},
  };
  return { service: service as unknown as ActionDockService, calls };
}

const CLICK_SCHEMA = {
  type: "object",
  properties: { selector: { type: "string" } },
  required: ["selector"],
  additionalProperties: false,
} as const;

const sessionActions: FakeAction[] = [
  { id: "open", packageId: "browser", description: "opens a browser session", session: "open", inputSchema: true },
  { id: "click", packageId: "browser", description: "clicks in a session", session: "use", inputSchema: CLICK_SCHEMA },
  { id: "close", packageId: "browser", description: "closes a session", session: "close" },
  { id: "parse", packageId: "browser", description: "parses html without a session", inputSchema: CLICK_SCHEMA },
];

const sessionProperties = (tool: ListedTool) => tool.inputSchema.properties as Record<string, Record<string, unknown>>;

/** 保留的 sessionId 属性固定为带说明的字符串类型 */
function expectSessionProperty(tool: ListedTool) {
  const property = sessionProperties(tool)[SESSION_ID_ARGUMENT];
  assert.deepStrictEqual(Object.keys(property).sort(), ["description", "type"]);
  assert.strictEqual(property.type, "string");
  assert.strictEqual(typeof property.description, "string");
  return property;
}

function parseToolResult(result: ToolResult) {
  assert.ok(result.content[0]?.text, "tool result must carry text content");
  return JSON.parse(result.content[0].text) as {
    ok: boolean;
    runId?: string;
    error: { code: string; message: string; details: Record<string, unknown>; hint?: string };
  };
}

/** 派发选项中与会话无关的字段逐项核对，requestId 为每次调用新生成的标识 */
function expectDispatch(call: CapturedCall, expected: { via: string; ref: string; input: unknown; sessionId?: string }) {
  assert.strictEqual(call.via, expected.via);
  assert.strictEqual(call.ref, expected.ref);
  assert.deepStrictEqual(call.input, expected.input);
  assert.strictEqual(typeof call.options.requestId, "string");
  assert.strictEqual(call.options.timeoutMs, undefined);
  assert.strictEqual(call.options.origin, undefined);
  assert.strictEqual("sessionId" in call.options, expected.sessionId !== undefined);
  assert.strictEqual(call.options.sessionId, expected.sessionId);
}

describe("会话参数纯函数", () => {
  it("readActionSessionRole 只接受 open、use、close，其余非空值判定非法", () => {
    assert.deepStrictEqual(readActionSessionRole({ id: "a" }), { kind: "none" });
    assert.deepStrictEqual(readActionSessionRole({ id: "a", session: undefined }), { kind: "none" });
    for (const role of ["open", "use", "close"] as const) {
      assert.deepStrictEqual(readActionSessionRole({ id: "a", session: role }), { kind: "role", role });
    }
    for (const invalid of ["renew", "", null, 1, true, {}]) {
      assert.deepStrictEqual(readActionSessionRole({ id: "a", session: invalid }), { kind: "invalid", value: invalid });
    }
  });

  it("mergeSessionArgument 对 true 与缺省 Schema 归一为仅含必填 sessionId 的对象", () => {
    for (const schema of [true, undefined] as const) {
      const merged = mergeSessionArgument(schema);
      assert.strictEqual(merged.ok, true);
      if (!merged.ok) continue;
      assert.deepStrictEqual(Object.keys(merged.schema).sort(), ["properties", "required", "type"]);
      assert.strictEqual(merged.schema.type, "object");
      assert.deepStrictEqual(merged.schema.required, ["sessionId"]);
      assert.deepStrictEqual(Object.keys(merged.schema.properties as object), ["sessionId"]);
      expectSessionProperty({ name: "", inputSchema: merged.schema });
    }
  });

  it("mergeSessionArgument 保留业务根关键字、剥离 $id 并按保留属性放宽 maxProperties", () => {
    const merged = mergeSessionArgument({
      $id: "https://example.test/click.json",
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      title: "click",
      properties: { selector: { type: "string", minLength: 1 } },
      required: ["selector"],
      additionalProperties: false,
      minProperties: 1,
      maxProperties: 1,
    });
    assert.strictEqual(merged.ok, true);
    if (!merged.ok) return;
    assert.strictEqual("$id" in merged.schema, false);
    assert.strictEqual(merged.schema.$schema, "https://json-schema.org/draft/2020-12/schema");
    assert.strictEqual(merged.schema.type, "object");
    assert.strictEqual(merged.schema.title, "click");
    assert.strictEqual(merged.schema.additionalProperties, false);
    assert.strictEqual(merged.schema.minProperties, 1);
    assert.strictEqual(merged.schema.maxProperties, 2);
    assert.deepStrictEqual(merged.schema.required, ["selector", "sessionId"]);
    assert.deepStrictEqual(sessionProperties({ name: "", inputSchema: merged.schema }).selector, { type: "string", minLength: 1 });
    assert.strictEqual(sessionProperties({ name: "", inputSchema: merged.schema }).sessionId.type, "string");
  });

  it("mergeSessionArgument 对 false 与非对象形态判定不可表达并指出阻断关键字", () => {
    assert.deepStrictEqual(mergeSessionArgument(false), {
      ok: false,
      reason: "session-schema-unexpressible",
      blockers: ["false"],
    });
    assert.deepStrictEqual(mergeSessionArgument({ type: "string" }), {
      ok: false,
      reason: "session-schema-unexpressible",
      blockers: ["type"],
    });
    assert.deepStrictEqual(mergeSessionArgument({ type: ["string", "null"] }), {
      ok: false,
      reason: "session-schema-unexpressible",
      blockers: ["type"],
    });
    assert.deepStrictEqual(
      mergeSessionArgument({
        oneOf: [{ type: "object", properties: { a: { type: "string" } } }],
        if: { type: "object" },
        then: {},
      }),
      // 阻断关键字按 Schema 自身顺序报告
      { ok: false, reason: "session-schema-unexpressible", blockers: ["oneOf", "if", "then"] }
    );
    for (const keyword of ["$ref", "allOf", "anyOf", "not", "else", "propertyNames"]) {
      assert.deepStrictEqual(mergeSessionArgument({ [keyword]: {} }), {
        ok: false,
        reason: "session-schema-unexpressible",
        blockers: [keyword],
      });
    }
    // 类型数组包含 object 时仍可合并
    assert.strictEqual(mergeSessionArgument({ type: ["object", "null"], properties: {} }).ok, true);
  });

  it("mergeSessionArgument 对已占用保留名的根属性、必填与依赖关键字判定冲突", () => {
    const conflict = (schema: JsonSchema, blockers: string[]) =>
      assert.deepStrictEqual(mergeSessionArgument(schema), {
        ok: false,
        reason: "session-schema-conflict",
        blockers,
      });
    conflict(
      { type: "object", properties: { sessionId: { type: "string" } }, required: ["sessionId"] },
      ["properties.sessionId", "required"]
    );
    conflict({ type: "object", patternProperties: { "^session": { type: "string" } } }, ["patternProperties"]);
    conflict({ type: "object", patternProperties: { ".*": { type: "string" } } }, ["patternProperties"]);
    conflict({ type: "object", dependentRequired: { selector: ["sessionId"] } }, ["dependentRequired"]);
    conflict({ type: "object", dependencies: { sessionId: ["selector"] } }, ["dependencies"]);
    conflict({ type: "object", dependentSchemas: { selector: { required: ["sessionId"] } } }, ["dependentSchemas"]);
  });

  it("mergeSessionArgument 不把与保留名无关的模式属性与依赖当作冲突", () => {
    const merged = mergeSessionArgument({
      type: "object",
      properties: { selector: { type: "string" } },
      patternProperties: { "^x-": { type: "string" } },
      dependentRequired: { selector: ["token"] },
    });
    assert.strictEqual(merged.ok, true);
    if (!merged.ok) return;
    assert.deepStrictEqual(merged.schema.patternProperties, { "^x-": { type: "string" } });
    assert.deepStrictEqual(merged.schema.dependentRequired, { selector: ["token"] });
    assert.deepStrictEqual(merged.schema.required, ["sessionId"]);
  });

  it("splitSessionArgument 拆出 sessionId 后业务 input 为浅拷贝且原参数不被修改", () => {
    const original = { selector: "#details", sessionId: "lease-1" };
    const split = splitSessionArgument(original, "browser/click", "use");
    assert.deepStrictEqual(split, { ok: true, sessionId: "lease-1", input: { selector: "#details" } });
    if (!split.ok) return;
    assert.deepStrictEqual(original, { selector: "#details", sessionId: "lease-1" });
    assert.notStrictEqual(split.input, original);

    // 合法形态沿用核心规则：字母或数字开头，长度不超过 128，允许点、下划线、冒号与短横线
    for (const valid of ["lease-1", "a".repeat(128), "9f8c:gen-7_x.y"]) {
      const accepted = splitSessionArgument({ sessionId: valid }, "browser/click", "use");
      assert.deepStrictEqual(accepted, { ok: true, sessionId: valid, input: {} });
    }

    const missing = splitSessionArgument({ selector: "#details" }, "browser/click", "use");
    assert.strictEqual(missing.ok, false);
    if (!missing.ok) {
      assert.strictEqual(missing.rejection.code, "INVALID_ARGUMENT");
      assert.strictEqual(missing.rejection.details.reason, "session-argument-missing");
    }

    // 非法值按核心规则拒绝：细节只含字段与原因，消息与细节都不回显原值
    const invalid: Array<[unknown, "format" | "type"]> = [
      ["", "format"],
      ["   ", "format"],
      ["-leading", "format"],
      ["lease 1", "format"],
      ["bad\u0000id", "format"],
      ["a".repeat(129), "format"],
      [1, "type"],
      [null, "type"],
      [true, "type"],
    ];
    for (const [raw, cause] of invalid) {
      const rejected = splitSessionArgument({ selector: "#details", sessionId: raw }, "browser/click", "use");
      assert.strictEqual(rejected.ok, false);
      if (rejected.ok) continue;
      assert.strictEqual(rejected.rejection.code, "INVALID_ARGUMENT");
      assert.strictEqual(rejected.rejection.details.phase, "mcp-adapter");
      assert.strictEqual(rejected.rejection.details.reason, "session-argument-invalid");
      assert.strictEqual(rejected.rejection.details.action, "browser/click");
      assert.strictEqual(rejected.rejection.details.sessionRole, "use");
      assert.strictEqual(rejected.rejection.details.field, "sessionId");
      assert.strictEqual(rejected.rejection.details.cause, cause);
      // 原值以 JSON 转义形态出现在任何位置都算回显；过短的值（空串、单字符）无法可靠判定，跳过
      if (typeof raw === "string" && raw.trim().length >= 3) {
        const needle = JSON.stringify(raw).slice(1, -1);
        assert.ok(!JSON.stringify(rejected.rejection).includes(needle), `must not echo ${needle}`);
      }
      assert.ok(rejected.rejection.message.includes(SESSION_ID_ARGUMENT));
    }
    const nonObject = splitSessionArgument("not-an-object", "browser/click", "use");
    assert.strictEqual(nonObject.ok, false);
    if (!nonObject.ok) {
      assert.strictEqual(nonObject.rejection.details.reason, "session-argument-missing");
    }
  });

  it("resolveGatewaySessionArgument 按目标角色要求或拒绝独立 sessionId", () => {
    const use = readActionSessionRole({ session: "use" });
    assert.deepStrictEqual(resolveGatewaySessionArgument({ sessionId: "lease-1" }, "a", use), { ok: true, sessionId: "lease-1" });
    assert.strictEqual(resolveGatewaySessionArgument({}, "a", use).ok, false);
    assert.strictEqual(resolveGatewaySessionArgument({ sessionId: "  " }, "a", use).ok, false);
    assert.strictEqual(resolveGatewaySessionArgument({ sessionId: 7 }, "a", use).ok, false);

    for (const read of [readActionSessionRole({}), readActionSessionRole({ session: "open" })]) {
      assert.deepStrictEqual(resolveGatewaySessionArgument({}, "a", read), { ok: true });
      assert.deepStrictEqual(resolveGatewaySessionArgument({ sessionId: undefined }, "a", read), { ok: true });
      const rejected = resolveGatewaySessionArgument({ sessionId: "lease-1" }, "a", read);
      assert.strictEqual(rejected.ok, false);
      if (rejected.ok) continue;
      assert.strictEqual(rejected.rejection.code, "INVALID_ARGUMENT");
      assert.strictEqual(rejected.rejection.details.reason, "session-argument-not-accepted");
      assert.ok(rejected.rejection.hint.length > 0);
    }

    const rejectedOpen = resolveGatewaySessionArgument({ sessionId: "lease-1" }, "browser/open", readActionSessionRole({ session: "open" }));
    assert.strictEqual(rejectedOpen.ok, false);
    if (!rejectedOpen.ok) {
      assert.strictEqual(rejectedOpen.rejection.details.sessionRole, "open");
      assert.ok(rejectedOpen.rejection.hint.includes("data.sessionId"));
    }

    const rejectedInvalid = resolveGatewaySessionArgument({ sessionId: "lease-1" }, "a", readActionSessionRole({ session: "renew" }));
    assert.strictEqual(rejectedInvalid.ok, false);
    if (!rejectedInvalid.ok) {
      assert.strictEqual(rejectedInvalid.rejection.code, "CAPABILITY_UNAVAILABLE");
      assert.strictEqual(rejectedInvalid.rejection.details.reason, "session-role-invalid");
    }
  });
});

describe("flat 模式会话参数", () => {
  const servers: McpServer[] = [];
  after(async () => {
    for (const server of servers) await server.close();
  });

  async function startFlat(actions: FakeAction[], opts: Parameters<typeof createFakeService>[1] = {}) {
    const fake = createFakeService(actions, opts);
    const server = await createActionDockMcpServer({ service: fake.service, packageAllowlist: ["*"] });
    servers.push(server);
    const client = await connectMcpInMemory(server, { clientName: "session-test", clientVersion: "1.0" });
    const listTools = async () => (await client.request("tools/list")).result.tools as ListedTool[];
    return { ...fake, server, client, listTools };
  }

  it("use 与 close 工具的对外 Schema 合并必填 sessionId 且保留业务约束，回调拆出后业务 input 不含会话引用", async () => {
    const { client, listTools, calls } = await startFlat(sessionActions);
    const byName = new Map((await listTools()).map((tool) => [tool.name, tool.inputSchema]));
    const clickSchema = byName.get("click")!;
    assert.deepStrictEqual(
      { ...clickSchema, properties: { ...(clickSchema.properties as object), [SESSION_ID_ARGUMENT]: null } },
      {
        type: "object",
        properties: { selector: { type: "string" }, [SESSION_ID_ARGUMENT]: null },
        required: ["selector", "sessionId"],
        additionalProperties: false,
      }
    );
    expectSessionProperty({ name: "click", inputSchema: clickSchema });
    const closeSchema = byName.get("close")!;
    assert.deepStrictEqual(
      { ...closeSchema, properties: { ...(closeSchema.properties as object), [SESSION_ID_ARGUMENT]: null } },
      { type: "object", properties: { [SESSION_ID_ARGUMENT]: null }, required: ["sessionId"] }
    );
    expectSessionProperty({ name: "close", inputSchema: closeSchema });

    const clicked = (await client.request("tools/call", { name: "click", arguments: { selector: "#details", sessionId: "lease-1" } })).result;
    assert.notStrictEqual(clicked.isError, true);
    expectDispatch(calls[0], { via: "run", ref: "click", input: { selector: "#details" }, sessionId: "lease-1" });

    const closed = (await client.request("tools/call", { name: "close", arguments: { sessionId: "lease-1" } })).result;
    assert.notStrictEqual(closed.isError, true);
    expectDispatch(calls[1], { via: "run", ref: "close", input: {}, sessionId: "lease-1" });

    // 对外 Schema 只约束字符串类型，格式由适配层按核心规则在派发前拒绝，不回显原值
    const before = calls.length;
    const malformed = parseToolResult(
      (await client.request("tools/call", { name: "click", arguments: { selector: "#x", sessionId: "bad id" } })).result
    );
    assert.strictEqual(malformed.error.code, "INVALID_ARGUMENT");
    assert.strictEqual(malformed.error.details.reason, "session-argument-invalid");
    assert.strictEqual(malformed.error.details.cause, "format");
    assert.ok(!JSON.stringify(malformed).includes("bad id"));
    assert.strictEqual(calls.length, before);

    // MCP SDK 先按合并后的对外 Schema 校验：缺 sessionId 或多出未声明属性都在回调前被拒，不派发执行
    const missing = (await client.request("tools/call", { name: "click", arguments: { selector: "#x" } })).result;
    assert.strictEqual(missing.isError, true);
    assert.ok(missing.content[0].text?.includes("required property 'sessionId'"));
    const extra = (
      await client.request("tools/call", { name: "click", arguments: { selector: "#x", sessionId: "lease-1", rogue: true } })
    ).result;
    assert.strictEqual(extra.isError, true);
    assert.strictEqual(calls.length, before);
  });

  it("open 与普通工具保持业务 Schema 原样且不接会话参数，sessionId 作为业务 input 原样透传", async () => {
    const { client, listTools, calls } = await startFlat(sessionActions);
    const byName = new Map((await listTools()).map((tool) => [tool.name, tool.inputSchema]));
    assert.deepStrictEqual(byName.get("open"), { type: "object" });
    assert.deepStrictEqual(byName.get("parse"), CLICK_SCHEMA);

    const opened = (
      await client.request("tools/call", {
        name: "open",
        arguments: { url: "https://example.test", sessionId: "business-owned" },
      })
    ).result;
    assert.notStrictEqual(opened.isError, true);
    expectDispatch(calls[0], { via: "run", ref: "open", input: { url: "https://example.test", sessionId: "business-owned" } });

    const parsed = (await client.request("tools/call", { name: "parse", arguments: { selector: "#x" } })).result;
    assert.notStrictEqual(parsed.isError, true);
    expectDispatch(calls[1], { via: "run", ref: "parse", input: { selector: "#x" } });
  });

  it("业务 Schema 已占用根 sessionId 时保持原 Schema 注册，调用即明确拒绝且不派发执行", async () => {
    const { client, listTools, calls } = await startFlat([
      {
        id: "click",
        packageId: "browser",
        session: "use",
        inputSchema: { type: "object", properties: { sessionId: { type: "string" } }, required: ["sessionId"] },
      },
    ]);
    const tool = (await listTools())[0];
    assert.deepStrictEqual(tool.inputSchema.properties, { sessionId: { type: "string" } });
    assert.deepStrictEqual(tool.inputSchema.required, ["sessionId"]);

    const rejected = parseToolResult((await client.request("tools/call", { name: "click", arguments: { sessionId: "lease-1" } })).result);
    assert.strictEqual(rejected.ok, false);
    assert.strictEqual(rejected.runId, undefined);
    assert.strictEqual(rejected.error.code, "CAPABILITY_UNAVAILABLE");
    assert.strictEqual(rejected.error.details.phase, "mcp-adapter");
    assert.strictEqual(rejected.error.details.reason, "session-schema-conflict");
    assert.deepStrictEqual(rejected.error.details.blockers, ["properties.sessionId", "required"]);
    assert.strictEqual(rejected.error.details.sessionRole, "use");
    assert.ok(rejected.error.hint?.includes(SESSION_ID_ARGUMENT));
    assert.deepStrictEqual(calls, []);
  });

  it("非对象形态与根层级组合关键字无法在 flat 表达时按明确诊断拒绝", async () => {
    const { client, listTools, calls } = await startFlat([
      { id: "close", packageId: "browser", session: "close", inputSchema: false },
      {
        id: "click",
        packageId: "browser",
        session: "use",
        inputSchema: { oneOf: [{ type: "object", properties: { a: { type: "string" } } }] },
      },
    ]);
    const tools = await listTools();
    // false Schema 对外原样暴露，MCP SDK 在回调前拒绝一切参数
    assert.deepStrictEqual(tools.find((tool) => tool.name === "close")?.inputSchema, { type: "object", not: {} });
    assert.deepStrictEqual(tools.find((tool) => tool.name === "click")?.inputSchema, {
      type: "object",
      oneOf: [{ type: "object", properties: { a: { type: "string" } } }],
    });
    const closeRejected = (await client.request("tools/call", { name: "close", arguments: {} })).result;
    assert.strictEqual(closeRejected.isError, true);
    assert.ok(closeRejected.content[0].text?.includes("Invalid arguments for tool close"));

    const clickRejected = parseToolResult(
      (await client.request("tools/call", { name: "click", arguments: { a: "x", sessionId: "lease-1" } })).result
    );
    assert.strictEqual(clickRejected.error.code, "CAPABILITY_UNAVAILABLE");
    assert.strictEqual(clickRejected.error.details.reason, "session-schema-unexpressible");
    assert.deepStrictEqual(clickRejected.error.details.blockers, ["oneOf"]);
    assert.ok(clickRejected.error.hint?.includes("run_action"));
    assert.deepStrictEqual(calls, []);
  });

  it("非法会话角色声明不会回退为普通工具，调用即拒绝", async () => {
    const { client, calls } = await startFlat([{ id: "renew", packageId: "browser", session: "renew", inputSchema: CLICK_SCHEMA }]);
    const rejected = parseToolResult(
      (await client.request("tools/call", { name: "renew", arguments: { selector: "#x" } })).result
    );
    assert.strictEqual(rejected.error.code, "CAPABILITY_UNAVAILABLE");
    assert.strictEqual(rejected.error.details.reason, "session-role-invalid");
    assert.strictEqual(rejected.error.details.declared, "renew");
    assert.deepStrictEqual(calls, []);
  });

  it("进度与日志流式路径同样随 start 下发会话参数", async () => {
    const { client, calls } = await startFlat(
      [{ id: "click", packageId: "browser", session: "use", inputSchema: CLICK_SCHEMA }],
      { stream: true }
    );
    const result = (
      await client.request("tools/call", {
        name: "click",
        arguments: { selector: "#x", sessionId: "lease-1" },
        _meta: { progressToken: "prog-1" },
      })
    ).result;
    assert.strictEqual(result.isError, undefined);
    assert.deepStrictEqual(JSON.parse(result.content[0].text).data, { streamed: true });
    assert.strictEqual(calls.length, 1);
    expectDispatch(calls[0], { via: "start", ref: "click", input: { selector: "#x" }, sessionId: "lease-1" });
  });

  it("对账时会话角色变化驱动工具 Schema 与回调更新", async () => {
    const actions: FakeAction[] = [{ id: "click", packageId: "browser", inputSchema: CLICK_SCHEMA }];
    const { client, server, listTools, calls } = await startFlat(actions);
    assert.deepStrictEqual((await listTools())[0].inputSchema, CLICK_SCHEMA);

    actions[0].session = "use";
    assert.deepStrictEqual(await server.reconcile({ resources: false, prompts: false }), {
      toolsChanged: true,
      resourcesChanged: false,
      promptsChanged: false,
    });
    assert.deepStrictEqual((await listTools())[0].inputSchema.required, ["selector", "sessionId"]);

    actions[0].session = undefined;
    await server.reconcile({ resources: false, prompts: false });
    assert.deepStrictEqual((await listTools())[0].inputSchema, CLICK_SCHEMA);

    const plain = (await client.request("tools/call", { name: "click", arguments: { selector: "#x" } })).result;
    assert.notStrictEqual(plain.isError, true);
    expectDispatch(calls[0], { via: "run", ref: "click", input: { selector: "#x" } });
  });
});

describe("gateway 模式会话参数", () => {
  const servers: McpServer[] = [];
  after(async () => {
    for (const server of servers) await server.close();
  });

  async function startGateway(actions: FakeAction[], opts: Parameters<typeof createFakeService>[1] = {}) {
    const fake = createFakeService(actions, opts);
    const server = await createActionDockMcpServer({ service: fake.service, exposure: "gateway", packageAllowlist: ["*"] });
    servers.push(server);
    const client = await connectMcpInMemory(server, { clientName: "session-test", clientVersion: "1.0" });
    return { ...fake, client };
  }

  it("run_action 为 use 动作接收独立 sessionId，业务 input 原样透传且不含会话参数", async () => {
    const { client, calls } = await startGateway(sessionActions);
    const runTool = ((await client.request("tools/list")).result.tools as ListedTool[]).find((tool) => tool.name === "run_action");
    assert.strictEqual(sessionProperties(runTool!).sessionId.type, "string");
    assert.deepStrictEqual(runTool!.inputSchema.required, ["action"]);
    assert.strictEqual(runTool!.inputSchema.additionalProperties, false);
    assert.ok(runTool!.description?.includes("'open' and ordinary actions must omit it"));

    const input = { selector: "#details", sessionId: "business-owned" };
    const result = (
      await client.request("tools/call", {
        name: "run_action",
        arguments: { action: "browser/click", input, sessionId: "lease-1" },
      })
    ).result;
    assert.notStrictEqual(result.isError, true);
    assert.strictEqual(calls.length, 1);
    // 派发引用沿用既有行为：摘要 id 作为动作引用，包标识单独随 packageId 传递
    expectDispatch(calls[0], { via: "run", ref: "click", input, sessionId: "lease-1" });
    assert.strictEqual(calls[0].input, input, "gateway 不复制也不改写业务 input");
  });

  it("run_action 按目标角色要求或拒绝 sessionId，拒绝发生在派发前并可辨识", async () => {
    const { client, calls } = await startGateway(sessionActions);

    const missing = parseToolResult(
      (await client.request("tools/call", { name: "run_action", arguments: { action: "browser/click", input: { selector: "#x" } } })).result
    );
    assert.strictEqual(missing.error.code, "INVALID_ARGUMENT");
    assert.strictEqual(missing.error.details.phase, "mcp-adapter");
    assert.strictEqual(missing.error.details.reason, "session-argument-missing");
    assert.strictEqual(missing.error.details.sessionRole, "use");
    assert.ok(missing.error.hint?.includes(SESSION_ID_ARGUMENT));
    assert.strictEqual(missing.runId, undefined);

    const blank = parseToolResult(
      (await client.request("tools/call", { name: "run_action", arguments: { action: "browser/close", sessionId: " " } })).result
    );
    assert.strictEqual(blank.error.details.reason, "session-argument-invalid");
    assert.strictEqual(blank.error.details.field, "sessionId");
    assert.strictEqual(blank.error.details.cause, "format");

    const onOpen = parseToolResult(
      (await client.request("tools/call", { name: "run_action", arguments: { action: "browser/open", sessionId: "lease-1" } })).result
    );
    assert.strictEqual(onOpen.error.code, "INVALID_ARGUMENT");
    assert.strictEqual(onOpen.error.details.reason, "session-argument-not-accepted");
    assert.strictEqual(onOpen.error.details.sessionRole, "open");

    const onPlain = parseToolResult(
      (await client.request("tools/call", { name: "run_action", arguments: { action: "browser/parse", sessionId: "lease-1" } })).result
    );
    assert.strictEqual(onPlain.error.details.reason, "session-argument-not-accepted");
    assert.strictEqual("sessionRole" in onPlain.error.details, false);
    assert.deepStrictEqual(calls, []);

    const plain = (
      await client.request("tools/call", { name: "run_action", arguments: { action: "browser/parse", input: { selector: "#x" } } })
    ).result;
    assert.notStrictEqual(plain.isError, true);
    expectDispatch(calls[0], { via: "run", ref: "parse", input: { selector: "#x" } });
  });

  it("describe_action 与 search_actions 提示会话角色与参数用法，普通动作负载保持不变", async () => {
    const { client } = await startGateway([...sessionActions, { id: "renew", packageId: "browser", session: "renew" }]);
    const described = async (action: string) =>
      (await client.request("tools/call", { name: "describe_action", arguments: { action } })).result.structuredContent;

    const click = await described("browser/click");
    assert.deepStrictEqual({ ...click.sessionArgument, description: typeof click.sessionArgument.description }, {
      role: "use",
      sessionId: "required",
      description: "string",
    });
    const open = await described("browser/open");
    assert.strictEqual(open.sessionArgument.role, "open");
    assert.strictEqual(open.sessionArgument.sessionId, "not-accepted");
    assert.ok(open.sessionArgument.description.includes(`data.${SESSION_ID_ARGUMENT}`));
    const plain = await described("browser/parse");
    assert.strictEqual("sessionArgument" in plain, false);
    assert.deepStrictEqual(Object.keys(plain).sort(), ["description", "id", "inputSchema", "packageId"]);
    const renew = await described("browser/renew");
    assert.strictEqual(renew.sessionArgument.reason, "session-role-invalid");
    assert.strictEqual(renew.sessionArgument.sessionId, "not-accepted");
    assert.strictEqual(renew.sessionArgument.role, null);

    const page = (
      await client.request("tools/call", { name: "search_actions", arguments: { packageId: "browser" } })
    ).result.structuredContent as { actions: Array<{ action: string; session?: string }> };
    const sessionByAction = new Map(page.actions.map((item) => [item.action, item.session]));
    assert.deepStrictEqual(
      Object.fromEntries([...sessionByAction].filter(([, value]) => value !== undefined)),
      { "browser/open": "open", "browser/click": "use", "browser/close": "close" }
    );
    assert.strictEqual(sessionByAction.has("browser/renew"), true);
    assert.strictEqual(sessionByAction.get("browser/renew"), undefined);
    assert.strictEqual(sessionByAction.get("browser/parse"), undefined);
  });

  it("宿主对会话引用的拒绝原样透传且不自动重发", async () => {
    const expired: Extract<ExecutionResult, { ok: false }> = {
      ok: false,
      runId: "run-expired",
      error: {
        code: "INVALID_STATE",
        message: "Session lease-1 is closed",
        details: { reason: "closed", leaseId: "lease-1" },
      },
    };
    const { client, calls } = await startGateway(sessionActions, { result: () => expired });
    const result = (
      await client.request("tools/call", {
        name: "run_action",
        arguments: { action: "browser/click", input: { selector: "#x" }, sessionId: "lease-1" },
      })
    ).result;
    assert.strictEqual(result.isError, true);
    assert.deepStrictEqual(JSON.parse(result.content[0].text), expired);
    assert.strictEqual(calls.length, 1);
    expectDispatch(calls[0], { via: "run", ref: "click", input: { selector: "#x" }, sessionId: "lease-1" });
  });
});

describe("经 connectActionDock 的真实 HTTP 远端", () => {
  const servers: Server[] = [];
  after(async () => {
    for (const server of servers) {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    }
  });

  /** 第三版清单声明的浏览器包：open 创建会话，click 与 close 续用与释放，parse-html 不参与会话 */
  async function createBrowserRuntime(received: { click?: unknown }) {
    return createPackageRuntime({
      projectConfig: {
        schemaVersion: 3,
        id: "browser.pkg",
        name: "browser",
        version: "1.1.0",
        execution: "required",
        actions: {
          open: { entry: "", description: "opens a browser session", session: "open" },
          click: { entry: "", description: "clicks in a session", session: "use", inputSchema: CLICK_SCHEMA },
          close: { entry: "", description: "closes a session", session: "close" },
          "parse-html": { entry: "", description: "parses html", execution: "direct", inputSchema: CLICK_SCHEMA },
        },
      },
      actions: {
        open: defineAction({ run: () => ({ sessionId: "lease-http-1" }) }),
        click: defineAction({
          run(input) {
            received.click = input;
            return { clicked: input };
          },
        }),
        close: defineAction({ run: () => ({ closed: true }) }),
        "parse-html": defineAction({ run: () => ({ parsed: true }) }),
      },
      inMemory: true,
    });
  }

  /** 在宿主执行入口记录执行选项中的会话引用，验证适配器拆出的值经传输层完整到达 */
  function captureHostSessionIds(host: Awaited<ReturnType<typeof createActionDockHost>>) {
    const sessionIds: Array<string | undefined> = [];
    const originalRun = host.runAction.bind(host);
    host.runAction = async (ref: ActionRef | string, input: JsonValue, options?: RunOptions) => {
      sessionIds.push(options?.sessionId);
      return originalRun(ref, input, options);
    };
    return sessionIds;
  }

  it("接线会话租约的服务：flat 工具合并必填 sessionId，调用把顶层 sessionId 经传输层送到宿主执行入口", async () => {
    const received: { click?: unknown } = {};
    const host = await createActionDockHost({
      packages: [await createBrowserRuntime(received)],
      autoLoadCurrentProject: false,
      inMemory: true,
      persistentHost: true,
    });
    const sessionIds = captureHostSessionIds(host);
    const server = await startActionDockServer({
      service: host,
      hostname: "127.0.0.1",
      port: 0,
      packageAllowlist: ["*"],
      sessionLeases: true,
    });
    const remote = await connectActionDock(server.url);
    const mcp = await createActionDockMcpServer({ service: remote, packageAllowlist: ["*"] });
    try {
      const { request } = await connectMcpInMemory(mcp, { clientName: "session-test", clientVersion: "1.0" });
      const byName = new Map(
        ((await request("tools/list")).result.tools as ListedTool[]).map((tool) => [tool.name, tool.inputSchema])
      );
      // 远端摘要携带 session 角色，适配层据此合并保留参数；旧字段缺省的 parse-html 保持原 Schema
      assert.deepStrictEqual(byName.get("click")!.required, ["selector", "sessionId"]);
      assert.strictEqual(byName.get("click")!.additionalProperties, false);
      expectSessionProperty({ name: "click", inputSchema: byName.get("click")! });
      assert.deepStrictEqual(byName.get("close")!.required, ["sessionId"]);
      assert.deepStrictEqual(byName.get("open"), { type: "object" });
      assert.deepStrictEqual(byName.get("parse-html"), CLICK_SCHEMA);

      // 该宿主持久但未装配租约表：会话动作在业务执行前由宿主以 CAPABILITY_UNAVAILABLE 拒绝，
      // 拒绝原因只能来自收到会话引用的宿主入口，证明适配器拆出的 sessionId 经传输层顶层完整到达；
      // 真实租约表下的续用由 mcp-session-acceptance.test.ts 覆盖
      const clicked = parseToolResult(
        (await request("tools/call", { name: "click", arguments: { selector: "#x", sessionId: "lease-http-1" } })).result
      );
      assert.strictEqual(clicked.error.code, "CAPABILITY_UNAVAILABLE");
      assert.strictEqual(clicked.error.details.reason, "session-leases-unavailable");
      assert.strictEqual(clicked.error.details.sessionRole, "use");
      assert.deepStrictEqual(sessionIds, ["lease-http-1"]);
      assert.strictEqual(received.click, undefined, "宿主拒绝在业务之前，动作未执行");

      const closed = parseToolResult(
        (await request("tools/call", { name: "close", arguments: { sessionId: "lease-http-1" } })).result
      );
      assert.strictEqual(closed.error.code, "CAPABILITY_UNAVAILABLE");
      assert.strictEqual(closed.error.details.sessionRole, "close");
      assert.deepStrictEqual(sessionIds, ["lease-http-1", "lease-http-1"]);
    } finally {
      await mcp.close();
      await remote.close();
      await server.stop();
      await host.close();
    }
  });

  it("未接线会话租约的服务：客户端在派发前以 PROTOCOL_UNSUPPORTED 拒绝并原样透传，宿主未执行且不重发", async () => {
    const received: { click?: unknown } = {};
    const host = await createActionDockHost({
      packages: [await createBrowserRuntime(received)],
      autoLoadCurrentProject: false,
      inMemory: true,
      persistentHost: true,
    });
    const sessionIds = captureHostSessionIds(host);
    const server = await startActionDockServer({ service: host, hostname: "127.0.0.1", port: 0, packageAllowlist: ["*"] });
    const remote = await connectActionDock(server.url);
    const mcp = await createActionDockMcpServer({ service: remote, packageAllowlist: ["*"] });
    try {
      const { request } = await connectMcpInMemory(mcp, { clientName: "session-test", clientVersion: "1.0" });
      const result = parseToolResult(
        (await request("tools/call", { name: "click", arguments: { selector: "#x", sessionId: "lease-http-1" } })).result
      );
      assert.strictEqual(result.error.code, "PROTOCOL_UNSUPPORTED");
      assert.strictEqual(result.error.details.phase, "control");
      assert.strictEqual(result.error.details.reason, "session_leases_unsupported");
      assert.strictEqual(received.click, undefined);
      assert.deepStrictEqual(sessionIds, []);
    } finally {
      await mcp.close();
      await remote.close();
      await server.stop();
      await host.close();
    }
  });

  it("旧远端摘要不带 session：flat 按普通动作暴露，gateway 的 run_action 拒绝 sessionId 且不发业务请求", async () => {
    const posts: string[] = [];
    const server = createServer(async (req, res) => {
      const path = req.url ?? "";
      const json = (status: number, payload: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (req.method === "GET" && path === "/api/v2/info") {
        return json(200, { protocolVersion: "2.0", packages: [{ id: "browser", name: "browser", version: "1.0.0" }] });
      }
      if (req.method === "GET" && path === "/api/v2/actions") {
        return json(200, [{ id: "click", packageId: "browser", description: "clicks", inputSchema: CLICK_SCHEMA }]);
      }
      if (req.method === "GET" && path === "/api/v2/actions/click") {
        return json(200, { id: "click", packageId: "browser", description: "clicks", inputSchema: CLICK_SCHEMA });
      }
      if (req.method === "GET" && path === "/api/v2/playbooks") {
        return json(200, []);
      }
      if (req.method === "POST") {
        posts.push(path);
        return json(200, { ok: true, runId: "run-old-1", data: { clicked: true } });
      }
      return json(500, { ok: false });
    });
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}`;

    const remote = await connectActionDock(url);
    const flat = await createActionDockMcpServer({ service: remote, packageAllowlist: ["*"] });
    const gateway = await createActionDockMcpServer({ service: remote, exposure: "gateway", packageAllowlist: ["*"] });
    try {
      const flatClient = await connectMcpInMemory(flat, { clientName: "session-test", clientVersion: "1.0" });
      const tool = ((await flatClient.request("tools/list")).result.tools as ListedTool[]).find((item) => item.name === "click");
      assert.deepStrictEqual(tool!.inputSchema, CLICK_SCHEMA);
      assert.deepStrictEqual(
        (await flatClient.request("tools/call", { name: "click", arguments: { selector: "#x" } })).result.isError,
        undefined
      );

      const gatewayClient = await connectMcpInMemory(gateway, { clientName: "session-test", clientVersion: "1.0" });
      const rejected = parseToolResult(
        (await gatewayClient.request("tools/call", { name: "run_action", arguments: { action: "click", sessionId: "lease-1" } })).result
      );
      assert.strictEqual(rejected.error.code, "INVALID_ARGUMENT");
      assert.strictEqual(rejected.error.details.reason, "session-argument-not-accepted");
      assert.strictEqual("sessionRole" in rejected.error.details, false);
      // 普通动作的一次调用是唯一的业务请求；带会话引用的调用在派发前被拒
      assert.deepStrictEqual(posts, ["/api/v2/actions/click/run"]);
    } finally {
      await flat.close();
      await gateway.close();
      await remote.close();
    }
  });
});

describe("真实宿主下的契约", () => {
  it("未声明会话角色的旧动作保持 Schema、描述与执行结果不变", async () => {
    let received: unknown;
    const runtime = await createPackageRuntime({
      projectConfig: {
        id: "legacy.pkg",
        name: "legacy",
        version: "1.0.0",
        actions: { echo: { entry: "", description: "echoes input", inputSchema: CLICK_SCHEMA } },
      },
      actions: {
        echo: defineAction({
          run(input) {
            received = input;
            return { echoed: input };
          },
        }),
      },
      inMemory: true,
    });
    const host = await createActionDockHost({ packages: [runtime], autoLoadCurrentProject: false, inMemory: true });
    const server = await createActionDockMcpServer({ service: host, packageAllowlist: ["*"] });
    try {
      const { request } = await connectMcpInMemory(server, { clientName: "session-test", clientVersion: "1.0" });
      const tool = (await request("tools/list")).result.tools[0] as ListedTool;
      assert.strictEqual(tool.name, "echo");
      assert.strictEqual(tool.description, "echoes input");
      assert.deepStrictEqual(tool.inputSchema, CLICK_SCHEMA);

      const result = (await request("tools/call", { name: "echo", arguments: { selector: "#x" } })).result;
      assert.notStrictEqual(result.isError, true);
      assert.deepStrictEqual(received, { selector: "#x" });
      assert.deepStrictEqual(JSON.parse(result.content[0].text).data, { echoed: { selector: "#x" } });
    } finally {
      await server.close();
      await host.close();
    }
  });

  it("第三版清单声明的会话角色经目录投影到 flat 工具与 gateway 提示", async () => {
    const runtime = await createPackageRuntime({
      projectConfig: {
        schemaVersion: 3,
        id: "browser.pkg",
        name: "browser",
        version: "1.1.0",
        execution: "required",
        actions: {
          open: { entry: "", description: "opens a browser session", session: "open" },
          click: { entry: "", description: "clicks in a session", session: "use", inputSchema: CLICK_SCHEMA },
          close: { entry: "", description: "closes a session", session: "close" },
          "parse-html": { entry: "", description: "parses html", execution: "direct", inputSchema: CLICK_SCHEMA },
        },
      },
      actions: {
        open: defineAction({ run: () => ({ sessionId: "lease-real" }) }),
        click: defineAction({ run: (input) => ({ clicked: input }) }),
        close: defineAction({ run: () => ({ closed: true }) }),
        "parse-html": defineAction({ run: () => ({ parsed: true }) }),
      },
      inMemory: true,
    });
    const host = await createActionDockHost({ packages: [runtime], autoLoadCurrentProject: false, inMemory: true });

    // flat：目录摘要的 session 决定保留参数的合并，无需逐个 describe
    const flat = await createActionDockMcpServer({ service: host, packageAllowlist: ["*"] });
    const gateway = await createActionDockMcpServer({ service: host, exposure: "gateway", packageAllowlist: ["*"] });
    try {
      const flatClient = await connectMcpInMemory(flat, { clientName: "session-test", clientVersion: "1.0" });
      const byName = new Map(
        ((await flatClient.request("tools/list")).result.tools as ListedTool[]).map((tool) => [tool.name, tool.inputSchema])
      );
      assert.deepStrictEqual(byName.get("open"), { type: "object" });
      assert.deepStrictEqual(byName.get("click")!.required, ["selector", "sessionId"]);
      assert.strictEqual(byName.get("click")!.additionalProperties, false);
      expectSessionProperty({ name: "click", inputSchema: byName.get("click")! });
      assert.deepStrictEqual(byName.get("close")!.required, ["sessionId"]);
      assert.deepStrictEqual(byName.get("parse-html"), CLICK_SCHEMA);

      const gatewayClient = await connectMcpInMemory(gateway, { clientName: "session-test", clientVersion: "1.0" });
      const described = async (action: string) =>
        (await gatewayClient.request("tools/call", { name: "describe_action", arguments: { action } })).result
          .structuredContent;
      const click = await described("browser.pkg/click");
      assert.strictEqual(click.session, "use");
      assert.deepStrictEqual(
        { ...click.sessionArgument, description: typeof click.sessionArgument.description },
        { role: "use", sessionId: "required", description: "string" }
      );
      assert.ok(click.sessionArgument.description.startsWith("use (continues an existing session)"));
      const open = await described("browser.pkg/open");
      assert.ok(open.sessionArgument.description.startsWith("open (creates a session)"));
      const plain = await described("browser.pkg/parse-html");
      assert.strictEqual("sessionArgument" in plain, false);
      // 未声明角色的动作按缺省处理，适配层不补默认值
      assert.strictEqual(plain.session, undefined);
    } finally {
      await flat.close();
      await gateway.close();
      await host.close();
    }
  });
});
