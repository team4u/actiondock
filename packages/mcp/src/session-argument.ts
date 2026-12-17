import { ActionDockError, CAPABILITY_UNAVAILABLE, INVALID_ARGUMENT } from "@actiondock/core";
import {
  isActionSessionRole,
  RESERVED_SESSION_INPUT_FIELD,
  type ActionSessionRole,
} from "@actiondock/core/project";
import { parseSessionId } from "@actiondock/core/server";
import type { JsonSchema } from "@actiondock/sdk";

/**
 * MCP 对外保留的会话参数名，直接取清单锚点的保留字段（单一事实源）。
 * flat 模式下作为 use 与 close 工具的必填根属性，gateway 模式下作为 run_action 的独立参数；
 * 两种模式都在派发前拆出并交给执行选项，绝不进入业务 input。
 */
const SESSION_ID_ARGUMENT = RESERVED_SESSION_INPUT_FIELD;

const SESSION_ID_PROPERTY = {
  type: "string",
  description:
    "Session reference returned as data.sessionId by the open action. Forwarded to the host to locate the existing session and never included in the action input.",
} as const;

/** 根层级无法与保留属性静态合并的组合与条件关键字，命中即判定 flat 不可表达 */
const ROOT_COMPOSITION_KEYWORDS = [
  "$ref",
  "allOf",
  "anyOf",
  "oneOf",
  "not",
  "if",
  "then",
  "else",
  "propertyNames",
] as const;

/** 根层级可能隐式约束或依赖保留属性的关键字，取值中提及保留名即判定冲突 */
const ROOT_DEPENDENCY_KEYWORDS = [
  "patternProperties",
  "dependentRequired",
  "dependentSchemas",
  "dependencies",
] as const;

export type SessionRoleRead =
  | { kind: "none" }
  | { kind: "role"; role: ActionSessionRole }
  | { kind: "invalid"; value: unknown };

/**
 * 读取动作摘要或规范上的会话角色声明，枚举判断复用清单锚点。
 * 清单读取入口与远端投影已拒绝非法值，这里是适配层边界的兜底：
 * 其余非空值一律视为非法声明并明确拒绝，不回退为普通动作。
 */
export function readActionSessionRole(action: object): SessionRoleRead {
  const raw: unknown = "session" in action ? action.session : undefined;
  if (raw === undefined) {
    return { kind: "none" };
  }
  if (isActionSessionRole(raw)) {
    return { kind: "role", role: raw };
  }
  return { kind: "invalid", value: raw };
}

/** 会话角色声明的签名片段，供工具句柄对账判定角色变化 */
export function sessionRoleSignature(read: SessionRoleRead): string {
  return JSON.stringify(read);
}

export type SessionRejectionReason =
  | "session-role-invalid"
  | "session-schema-conflict"
  | "session-schema-unexpressible"
  | "session-argument-missing"
  | "session-argument-invalid"
  | "session-argument-not-accepted";

/**
 * 适配层拒绝：发生在取得会话能力与派发执行之前，不含 runId，
 * 与宿主返回的运行错误（带 runId 与宿主错误码）可辨识区分。
 *
 * 错误码复用核心已导出的两个：调用方参数问题用 INVALID_ARGUMENT，
 * 动作声明与当前暴露方式不兼容用 CAPABILITY_UNAVAILABLE；细分原因由 details.reason 区分。
 */
export interface AdapterRejection {
  code: string;
  message: string;
  details: {
    phase: "mcp-adapter";
    reason: SessionRejectionReason;
    action: string;
    sessionRole?: ActionSessionRole;
    [key: string]: unknown;
  };
  hint: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidRoleRejection(action: string, value: unknown): AdapterRejection {
  return {
    code: CAPABILITY_UNAVAILABLE,
    message: `Action '${action}' declares an invalid session role ${JSON.stringify(value)}; expected 'open', 'use' or 'close'`,
    details: {
      phase: "mcp-adapter",
      reason: "session-role-invalid",
      action,
      declared: value ?? null,
    },
    hint: "Fix the action's session declaration in the package manifest; the action stays rejected until it is one of 'open', 'use' or 'close'.",
  };
}

function schemaConflictRejection(
  action: string,
  role: ActionSessionRole,
  blockers: string[]
): AdapterRejection {
  return {
    code: CAPABILITY_UNAVAILABLE,
    message: `Action '${action}' declares session role '${role}' but its inputSchema already defines the reserved root property '${SESSION_ID_ARGUMENT}' (${blockers.join(", ")}); the MCP tool cannot reserve '${SESSION_ID_ARGUMENT}' as the independent session argument`,
    details: {
      phase: "mcp-adapter",
      reason: "session-schema-conflict",
      action,
      sessionRole: role,
      schemaPath: "inputSchema",
      blockers,
    },
    hint: `Remove '${SESSION_ID_ARGUMENT}' from the action's inputSchema and pass the session reference returned by the open action as the independent '${SESSION_ID_ARGUMENT}' argument instead.`,
  };
}

function schemaUnexpressibleRejection(
  action: string,
  role: ActionSessionRole,
  blockers: string[]
): AdapterRejection {
  return {
    code: CAPABILITY_UNAVAILABLE,
    message: `Action '${action}' declares session role '${role}' but its inputSchema cannot carry the reserved '${SESSION_ID_ARGUMENT}' argument in flat MCP exposure (${blockers.join(", ")})`,
    details: {
      phase: "mcp-adapter",
      reason: "session-schema-unexpressible",
      action,
      sessionRole: role,
      schemaPath: "inputSchema",
      blockers,
    },
    hint: `Use the gateway exposure's run_action with an independent '${SESSION_ID_ARGUMENT}' argument; other host entries must accept the session reference separately from the action input.`,
  };
}

const SESSION_ARGUMENT_HINT = `Pass the session reference returned as data.sessionId by the open action as '${SESSION_ID_ARGUMENT}'; it is forwarded to the host separately and is not part of the action input.`;

function argumentMissingRejection(action: string, role: ActionSessionRole): AdapterRejection {
  return {
    code: INVALID_ARGUMENT,
    message: `Action '${action}' requires an independent '${SESSION_ID_ARGUMENT}' argument (session role: ${role})`,
    details: {
      phase: "mcp-adapter",
      reason: "session-argument-missing",
      action,
      sessionRole: role,
      argument: SESSION_ID_ARGUMENT,
    },
    hint: SESSION_ARGUMENT_HINT,
  };
}

/** 非法会话引用：规则文案与原因取自核心校验的单一事实源，不回显原值 */
function argumentInvalidRejection(
  action: string,
  role: ActionSessionRole,
  rule: string,
  cause: "format" | "type"
): AdapterRejection {
  return {
    code: INVALID_ARGUMENT,
    message: `Action '${action}' received an invalid '${SESSION_ID_ARGUMENT}' argument (session role: ${role}): ${rule}`,
    details: {
      phase: "mcp-adapter",
      reason: "session-argument-invalid",
      action,
      sessionRole: role,
      argument: SESSION_ID_ARGUMENT,
      field: "sessionId",
      cause,
    },
    hint: SESSION_ARGUMENT_HINT,
  };
}

function argumentNotAcceptedRejection(
  action: string,
  role: ActionSessionRole | undefined
): AdapterRejection {
  return {
    code: INVALID_ARGUMENT,
    message:
      role === "open"
        ? `Action '${action}' creates a session and must not receive '${SESSION_ID_ARGUMENT}'; the session reference is returned in its result data.${SESSION_ID_ARGUMENT}`
        : `Action '${action}' does not declare a session role and must not receive '${SESSION_ID_ARGUMENT}'`,
    details: {
      phase: "mcp-adapter",
      reason: "session-argument-not-accepted",
      action,
      ...(role ? { sessionRole: role } : {}),
      argument: SESSION_ID_ARGUMENT,
    },
    hint:
      role === "open"
        ? "Omit the session argument; save data.sessionId from the open result and pass it to later use or close calls."
        : "Omit the session argument; only actions with session role 'use' or 'close' accept it.",
  };
}

export type SessionSchemaMerge =
  | { ok: true; schema: Record<string, unknown> }
  | {
      ok: false;
      reason: "session-schema-conflict" | "session-schema-unexpressible";
      blockers: string[];
    };

function patternMatchesProperty(pattern: string, property: string): boolean {
  try {
    return new RegExp(pattern).test(property);
  } catch {
    return false;
  }
}

function mentionsSessionId(value: unknown): boolean {
  try {
    return JSON.stringify(value)?.includes(`"${SESSION_ID_ARGUMENT}"`) ?? false;
  } catch {
    return true;
  }
}

/**
 * 把保留的 sessionId 参数合并进动作 inputSchema 的根层级，其余业务关键字原样保留。
 *
 * - false 拒绝一切输入，true 与缺省允许一切输入，后者归一为仅含 sessionId 的对象；
 * - 根层级出现 $ref、组合或条件关键字时无法静态证明合并后语义不变，判定不可表达；
 * - 根层级任何位置已经定义、要求或依赖 sessionId 时判定冲突，不静默覆盖；
 *   清单读取入口已对 use 与 close 拒绝同名根属性，此处兜底未经清单校验的来源；
 * - 合并结果剥离 $id：它是业务 Schema 的身份，复用会让 MCP SDK 按 $id 复用旧校验器而跳过新 Schema。
 */
export function mergeSessionArgument(schema: JsonSchema | undefined): SessionSchemaMerge {
  if (schema === false) {
    return { ok: false, reason: "session-schema-unexpressible", blockers: ["false"] };
  }
  if (schema === true || schema === undefined) {
    return {
      ok: true,
      schema: {
        type: "object",
        properties: { [SESSION_ID_ARGUMENT]: { ...SESSION_ID_PROPERTY } },
        required: [SESSION_ID_ARGUMENT],
      },
    };
  }

  // 按 Schema 自身的关键字顺序报告，便于定位声明位置
  const composition = Object.keys(schema).filter((keyword) =>
    (ROOT_COMPOSITION_KEYWORDS as readonly string[]).includes(keyword)
  );
  if (composition.length > 0) {
    return { ok: false, reason: "session-schema-unexpressible", blockers: composition };
  }
  const type = schema.type;
  const allowsObject =
    type === undefined ||
    type === "object" ||
    (Array.isArray(type) && type.includes("object"));
  if (!allowsObject) {
    return { ok: false, reason: "session-schema-unexpressible", blockers: ["type"] };
  }

  const conflicts: string[] = [];
  if (isRecord(schema.properties) && SESSION_ID_ARGUMENT in schema.properties) {
    conflicts.push(`properties.${SESSION_ID_ARGUMENT}`);
  }
  if (Array.isArray(schema.required) && schema.required.includes(SESSION_ID_ARGUMENT)) {
    conflicts.push("required");
  }
  for (const keyword of ROOT_DEPENDENCY_KEYWORDS) {
    const value = schema[keyword];
    if (value === undefined) continue;
    if (mentionsSessionId(value)) {
      conflicts.push(keyword);
    } else if (
      keyword === "patternProperties" &&
      isRecord(value) &&
      Object.keys(value).some((pattern) => patternMatchesProperty(pattern, SESSION_ID_ARGUMENT))
    ) {
      conflicts.push(keyword);
    }
  }
  if (conflicts.length > 0) {
    return { ok: false, reason: "session-schema-conflict", blockers: conflicts };
  }

  const merged = structuredClone(schema);
  delete merged.$id;
  merged.properties = {
    ...(isRecord(schema.properties) ? schema.properties : {}),
    [SESSION_ID_ARGUMENT]: { ...SESSION_ID_PROPERTY },
  };
  merged.required = [
    ...(Array.isArray(schema.required) ? schema.required : []),
    SESSION_ID_ARGUMENT,
  ];
  // 对外对象比业务输入多出一个保留属性，上限同步放宽一个，避免误拒合法的业务输入
  if (typeof merged.maxProperties === "number") {
    merged.maxProperties = merged.maxProperties + 1;
  }
  return { ok: true, schema: merged };
}

export type FlatSessionBinding =
  | { kind: "plain" }
  | { kind: "open" }
  | { kind: "session"; role: "use" | "close"; inputSchema: Record<string, unknown> }
  | { kind: "rejected"; rejection: AdapterRejection };

/**
 * 解析 flat 模式下动作与保留会话参数的绑定。
 * 普通动作与 open 保持业务 Schema 原样且不接会话参数；use 与 close 合并保留参数；
 * 声明非法或 Schema 无法合并时仍按原 Schema 注册工具，但调用即返回明确拒绝。
 */
export function resolveFlatSessionBinding(
  action: { id: string; inputSchema?: JsonSchema },
  read: SessionRoleRead = readActionSessionRole(action)
): FlatSessionBinding {
  switch (read.kind) {
    case "none":
      return { kind: "plain" };
    case "invalid":
      return { kind: "rejected", rejection: invalidRoleRejection(action.id, read.value) };
    case "role":
      break;
  }
  if (read.role === "open") {
    return { kind: "open" };
  }
  const merge = mergeSessionArgument(action.inputSchema);
  if (merge.ok) {
    return { kind: "session", role: read.role, inputSchema: merge.schema };
  }
  return {
    kind: "rejected",
    rejection:
      merge.reason === "session-schema-conflict"
        ? schemaConflictRejection(action.id, read.role, merge.blockers)
        : schemaUnexpressibleRejection(action.id, read.role, merge.blockers),
  };
}

/** flat 工具实际对外的输入 Schema：仅 use 与 close 使用合并结果 */
export function flatToolInputSchema(
  action: { inputSchema?: JsonSchema },
  binding: FlatSessionBinding
): JsonSchema | undefined {
  return binding.kind === "session" ? binding.inputSchema : action.inputSchema;
}

/**
 * 按核心规则校验会话引用：缺省报缺失，其余交给 parseSessionId（有界、无空白与控制字符），
 * 非法值在派发前以结构化拒绝返回，细节只含字段与原因，不回显会话标识。
 */
function readSessionArgument(
  action: string,
  role: ActionSessionRole,
  raw: unknown
):
  | { ok: true; sessionId: string }
  | { ok: false; rejection: AdapterRejection } {
  if (raw === undefined) {
    return { ok: false, rejection: argumentMissingRejection(action, role) };
  }
  try {
    return { ok: true, sessionId: parseSessionId(raw) };
  } catch (err: unknown) {
    if (err instanceof ActionDockError && err.code === INVALID_ARGUMENT) {
      const cause = (err.details as { reason?: unknown } | undefined)?.reason;
      return {
        ok: false,
        rejection: argumentInvalidRejection(
          action,
          role,
          err.message,
          cause === "type" ? "type" : "format"
        ),
      };
    }
    throw err;
  }
}

/**
 * 回调入口拆出保留的 sessionId：业务 input 为移除该属性后的浅拷贝，原参数对象不被修改。
 * MCP SDK 已按对外 Schema 校验必填字符串，此处再按核心规则拒绝缺省与非法值。
 */
export function splitSessionArgument(
  input: unknown,
  action: string,
  role: "use" | "close"
):
  | { ok: true; sessionId: string; input: unknown }
  | { ok: false; rejection: AdapterRejection } {
  if (!isRecord(input)) {
    return { ok: false, rejection: argumentMissingRejection(action, role) };
  }
  const read = readSessionArgument(action, role, input[SESSION_ID_ARGUMENT]);
  if (!read.ok) {
    return read;
  }
  const business: Record<string, unknown> = { ...input };
  delete business[SESSION_ID_ARGUMENT];
  return { ok: true, sessionId: read.sessionId, input: business };
}

/**
 * 校验 gateway run_action 的独立 sessionId 参数：use 与 close 必填，
 * open 与普通动作不得携带，业务 input 原样透传不受影响。
 */
export function resolveGatewaySessionArgument(
  args: Record<string, unknown>,
  action: string,
  read: SessionRoleRead
):
  | { ok: true; sessionId?: string }
  | { ok: false; rejection: AdapterRejection } {
  if (read.kind === "invalid") {
    return { ok: false, rejection: invalidRoleRejection(action, read.value) };
  }
  if (read.kind === "none" || read.role === "open") {
    return SESSION_ID_ARGUMENT in args && args[SESSION_ID_ARGUMENT] !== undefined
      ? { ok: false, rejection: argumentNotAcceptedRejection(action, read.kind === "none" ? undefined : "open") }
      : { ok: true };
  }
  const session = readSessionArgument(action, read.role, args[SESSION_ID_ARGUMENT]);
  return session.ok ? { ok: true, sessionId: session.sessionId } : session;
}

/** describe_action 对外提示的会话参数用法 */
export interface SessionArgumentHint {
  role: ActionSessionRole | null;
  sessionId: "required" | "not-accepted";
  reason?: "session-role-invalid";
  description: string;
}

export function describeSessionArgument(read: SessionRoleRead): SessionArgumentHint | undefined {
  switch (read.kind) {
    case "none":
      return undefined;
    case "invalid":
      return {
        role: null,
        sessionId: "not-accepted",
        reason: "session-role-invalid",
        description: `The action declares an invalid session role; run_action rejects it until the package manifest declares 'open', 'use' or 'close'.`,
      };
    case "role":
      break;
  }
  if (read.role === "open") {
    return {
      role: "open",
      sessionId: "not-accepted",
      description: `open (creates a session). Save data.${SESSION_ID_ARGUMENT} from the successful result and pass it to later use or close calls; do not pass '${SESSION_ID_ARGUMENT}' to this action.`,
    };
  }
  const usage = read.role === "use" ? "continues an existing session" : "releases an existing session";
  return {
    role: read.role,
    sessionId: "required",
    description: `${read.role} (${usage}). Pass the session reference returned as data.${SESSION_ID_ARGUMENT} by the open action as the independent '${SESSION_ID_ARGUMENT}' argument of run_action; it is forwarded to the host separately and never becomes part of the action input.`,
  };
}
