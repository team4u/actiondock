import {
  isFlatPathPropertyName,
  isForbiddenActionInputPropertyName,
} from "./flat-predicates";

/**
 * 单个字段的输入建议明细（v1 机器契约）。
 */
export interface CliInputFieldAdviceV1 {
  /** 字段路径（属性名） */
  path: string;
  /** 是否允许作为输入传入 */
  inputAllowed: boolean;
  /** 是否可通过扁平语法安全赋值 */
  flatSafe: boolean;
  /** 是否为必填字段 */
  required?: boolean;
  /** 字段模式类型 */
  type?: string;
  /** 赋值操作符（"=" 或 ":="） */
  operator?: "=" | ":=";
  /** 编码类型标识 */
  encoding?:
    | "string"
    | "json-number"
    | "json-boolean"
    | "json-null"
    | "json-array"
    | "json-object"
    | "json"
    | string;
  /** 赋值模板样例 */
  assignmentTemplate?: string;
  /** 无法通过扁平赋值或被禁止的原因代码 */
  reason?: "FORBIDDEN_PROPERTY" | "UNSAFE_FLAT_PROPERTY" | "PROPERTY_SCHEMA_FALSE" | string;
  /** 推荐的降级输入通道 */
  fallback?: "stdin-json" | null;
  /** 字段描述信息 */
  description?: string;
  /** 人类提示信息 */
  hint?: string;
}

/**
 * Action 输入模式编码顾问分析报告（v1 机器契约）。
 */
export interface CliInputAdviceV1 {
  version: 1;

  analysisMode: "declared-properties-only";
  analysisStatus: "ok" | "unsupported" | "malformed";

  analysisCode?:
    | "MALFORMED_SCHEMA"
    | "COMPLEX_SCHEMA"
    | "UNSUPPORTED_SCHEMA_SHAPE";

  analysisMessage?: string;

  schemaState:
    | "absent"
    | "reject-all"
    | "any"
    | "object"
    | "json-only"
    | "complex";

  inputFeasibility:
    | "known-impossible"
    | "possible-or-unknown";

  flatAvailable: boolean;
  requiredSatisfiable: boolean | null;
  flatCandidate: boolean;

  schemaRecommendedMode:
    | "none"
    | "flat"
    | "full-json";

  feasibilityCode?:
    | "SCHEMA_REJECTS_ALL"
    | "REQUIRED_FIELD_FORBIDDEN"
    | "REQUIRED_FIELD_REJECTS_ALL"
    | "REQUIRED_FIELD_DISALLOWED_BY_ADDITIONAL_PROPERTIES";

  fields: CliInputFieldAdviceV1[];
}

const RECOGNIZED_SCHEMA_TYPES = new Set([
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "null",
]);

const COMPLEX_KEYWORDS = [
  "oneOf",
  "anyOf",
  "allOf",
  "$ref",
  "not",
  "if",
  "then",
  "else",
  "patternProperties",
  "dependentSchemas",
  "dependentRequired",
  "propertyNames",
  "unevaluatedProperties",
] as const;

function isPlainObject(val: unknown): val is Record<string, any> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function isJsonValueLike(val: unknown): boolean {
  if (
    typeof val === "function" ||
    typeof val === "symbol" ||
    typeof val === "undefined" ||
    typeof val === "bigint"
  ) {
    return false;
  }
  if (typeof val === "number" && (!Number.isFinite(val) || Number.isNaN(val))) {
    return false;
  }
  return true;
}

function createMalformedAdvice(message: string): CliInputAdviceV1 {
  return {
    version: 1,
    analysisMode: "declared-properties-only",
    analysisStatus: "malformed",
    analysisCode: "MALFORMED_SCHEMA",
    analysisMessage: message,
    schemaState: "complex",
    inputFeasibility: "possible-or-unknown",
    flatAvailable: false,
    requiredSatisfiable: null,
    flatCandidate: false,
    schemaRecommendedMode: "full-json",
    fields: [],
  };
}

/**
 * 构造无字段可用、推荐 full-json 的 ok 状态报告骨架（absent / any 语义共用单一事实源）。
 * 字段顺序与既有契约保持一致，禁止调整键序。
 */
function createNonFlatOkAdvice(schemaState: "absent" | "any"): CliInputAdviceV1 {
  return {
    version: 1,
    analysisMode: "declared-properties-only",
    analysisStatus: "ok",
    schemaState,
    inputFeasibility: "possible-or-unknown",
    flatAvailable: false,
    requiredSatisfiable: null,
    flatCandidate: false,
    schemaRecommendedMode: "full-json",
    fields: [],
  };
}

/**
 * type 关键字结构校验结果原因码（根级与属性级共用单一事实源）。
 *
 * 消息拼接规则（措辞模板由调用方持有，保证既有消息逐字节不变）：
 * - UNRECOGNIZED_TYPE：字符串型 type 非法；
 * - UNRECOGNIZED_TYPE_IN_ARRAY：数组型 type 内元素非法；
 * - EMPTY_TYPE_ARRAY / NOT_STRING_OR_ARRAY：无插值；
 * - DUPLICATE_TYPE：数组内重复元素。
 */
interface TypeKeywordIssue {
  code:
    | "UNRECOGNIZED_TYPE"
    | "UNRECOGNIZED_TYPE_IN_ARRAY"
    | "EMPTY_TYPE_ARRAY"
    | "DUPLICATE_TYPE"
    | "NOT_STRING_OR_ARRAY";
  /** 参与消息插值的目标类型值（非法与重复场景提供） */
  value?: string;
}

/**
 * 校验 schema 节点的 type 关键字结构合法性（根级与属性级重复逻辑的单一事实源）。
 *
 * 判定规则：
 * - 字符串型 type 必须属于 RECOGNIZED_SCHEMA_TYPES；
 * - 数组型 type 不得为空、元素必须是受认可字符串且不得重复；
 * - 其余形态（数字、对象等）非法。
 *
 * @param type 待校验的 type 关键字值
 * @returns 非法时返回结构化原因，合法时返回 undefined
 */
function validateTypeKeyword(type: unknown): TypeKeywordIssue | undefined {
  if (typeof type === "string") {
    if (!RECOGNIZED_SCHEMA_TYPES.has(type)) {
      return { code: "UNRECOGNIZED_TYPE", value: type };
    }
    return undefined;
  }
  if (Array.isArray(type)) {
    if (type.length === 0) {
      return { code: "EMPTY_TYPE_ARRAY" };
    }
    const seen = new Set<string>();
    for (const t of type) {
      if (typeof t !== "string" || !RECOGNIZED_SCHEMA_TYPES.has(t)) {
        return { code: "UNRECOGNIZED_TYPE_IN_ARRAY", value: String(t) };
      }
      if (seen.has(t)) {
        return { code: "DUPLICATE_TYPE", value: t };
      }
      seen.add(t);
    }
    return undefined;
  }
  return { code: "NOT_STRING_OR_ARRAY" };
}

/**
 * 依 TypeKeywordIssue 构造根级 type 关键字 malformed 消息（措辞与历史实现逐字节一致）。
 */
function formatRootTypeKeywordMessage(issue: TypeKeywordIssue): string {
  switch (issue.code) {
    case "UNRECOGNIZED_TYPE":
      return `Unrecognized type keyword: '${issue.value}'`;
    case "UNRECOGNIZED_TYPE_IN_ARRAY":
      return `Unrecognized type in type array: '${issue.value}'`;
    case "EMPTY_TYPE_ARRAY":
      return "Type array must not be empty";
    case "DUPLICATE_TYPE":
      return `Duplicate type in type array: '${issue.value}'`;
    case "NOT_STRING_OR_ARRAY":
      return "Type keyword must be a string or array of strings";
  }
}

/**
 * 依 TypeKeywordIssue 构造属性级 type 关键字 malformed 消息（措辞与历史实现逐字节一致）。
 */
function formatPropertyTypeKeywordMessage(issue: TypeKeywordIssue, propKey: string): string {
  switch (issue.code) {
    case "UNRECOGNIZED_TYPE":
    case "UNRECOGNIZED_TYPE_IN_ARRAY":
      return `Unrecognized type '${issue.value}' in property '${propKey}'`;
    case "EMPTY_TYPE_ARRAY":
      return `Type array in property '${propKey}' must not be empty`;
    case "DUPLICATE_TYPE":
      return `Duplicate type '${issue.value}' in property '${propKey}'`;
    case "NOT_STRING_OR_ARRAY":
      return `Type in property '${propKey}' must be string or array of strings`;
  }
}

/**
 * 阶段函数：Schema Sanity 根形状与关键字形状检查（Section 44）。
 *
 * 逐关键字手写校验根级与属性级结构，非法时返回结构化 malformed 消息；
 * 全部合法（或无需检查）时返回 undefined。
 */
function validateSchemaShape(s: Record<string, any>): string | undefined {
  // 检查 type（结构校验单一事实源，根级消息模板独立持有）
  if (s.type !== undefined) {
    const issue = validateTypeKeyword(s.type);
    if (issue) {
      return formatRootTypeKeywordMessage(issue);
    }
  }

  // 检查 properties
  if (s.properties !== undefined) {
    if (!isPlainObject(s.properties)) {
      return "Properties keyword must be a plain object";
    }
    for (const [propKey, propVal] of Object.entries(s.properties)) {
      if (typeof propVal !== "boolean" && !isPlainObject(propVal)) {
        return `Property '${propKey}' schema must be a boolean or plain object`;
      }
      if (isPlainObject(propVal)) {
        if (propVal.type !== undefined) {
          const issue = validateTypeKeyword(propVal.type);
          if (issue) {
            return formatPropertyTypeKeywordMessage(issue, propKey);
          }
        }
        if (propVal.enum !== undefined) {
          if (!Array.isArray(propVal.enum) || propVal.enum.length === 0) {
            return `Enum in property '${propKey}' must be a non-empty array`;
          }
        }
        if (propVal.const !== undefined) {
          if (!isJsonValueLike(propVal.const)) {
            return `Const in property '${propKey}' must be a valid JSON value literal`;
          }
        }
        if (propVal.items !== undefined) {
          if (
            typeof propVal.items !== "boolean" &&
            !isPlainObject(propVal.items) &&
            !Array.isArray(propVal.items)
          ) {
            return `Items in property '${propKey}' must be boolean, plain object, or array`;
          }
        }
      }
    }
  }

  // 检查 required
  if (s.required !== undefined) {
    if (!Array.isArray(s.required)) {
      return "Required keyword must be an array of strings";
    }
    const seen = new Set<string>();
    for (const item of s.required) {
      if (typeof item !== "string") {
        return "Every item in required array must be a string";
      }
      if (seen.has(item)) {
        return `Duplicate required property: '${item}'`;
      }
      seen.add(item);
    }
  }

  // 检查 additionalProperties
  if (s.additionalProperties !== undefined) {
    if (
      typeof s.additionalProperties !== "boolean" &&
      !isPlainObject(s.additionalProperties)
    ) {
      return "AdditionalProperties keyword must be a boolean or plain object";
    }
  }

  // 检查 items
  if (s.items !== undefined) {
    if (
      typeof s.items !== "boolean" &&
      !isPlainObject(s.items) &&
      !Array.isArray(s.items)
    ) {
      return "Items keyword must be boolean, plain object, or array";
    }
  }

  // 检查 enum
  if (s.enum !== undefined) {
    if (!Array.isArray(s.enum) || s.enum.length === 0) {
      return "Enum keyword must be a non-empty array";
    }
  }

  // 检查 const
  if (s.const !== undefined) {
    if (!isJsonValueLike(s.const)) {
      return "Const keyword must be a valid JSON value literal";
    }
  }

  // 检查 applicators
  if (s.oneOf !== undefined && !Array.isArray(s.oneOf)) {
    return "OneOf keyword must be an array";
  }
  if (s.anyOf !== undefined && !Array.isArray(s.anyOf)) {
    return "AnyOf keyword must be an array";
  }
  if (s.allOf !== undefined && !Array.isArray(s.allOf)) {
    return "AllOf keyword must be an array";
  }
  if (s.$ref !== undefined && typeof s.$ref !== "string") {
    return "$ref keyword must be a string";
  }
  if (s.not !== undefined && typeof s.not !== "boolean" && !isPlainObject(s.not)) {
    return "Not keyword must be a boolean or plain object";
  }
  if (s.if !== undefined && typeof s.if !== "boolean" && !isPlainObject(s.if)) {
    return "If keyword must be a boolean or plain object";
  }
  if (s.then !== undefined && typeof s.then !== "boolean" && !isPlainObject(s.then)) {
    return "Then keyword must be a boolean or plain object";
  }
  if (s.else !== undefined && typeof s.else !== "boolean" && !isPlainObject(s.else)) {
    return "Else keyword must be a boolean or plain object";
  }

  return undefined;
}

/**
 * 阶段函数：语义分类（Section 45）。返回 schemaState 与是否为元组 items。
 */
function classifySchemaState(s: Record<string, any>): {
  schemaState: CliInputAdviceV1["schemaState"];
  isTupleItems: boolean;
} {
  const isTupleItems = Array.isArray(s.items);

  if (Object.keys(s).length === 0) {
    return { schemaState: "any", isTupleItems };
  }

  const hasComplexKeyword =
    isTupleItems ||
    COMPLEX_KEYWORDS.some((kw) => s[kw] !== undefined);

  let schemaState: CliInputAdviceV1["schemaState"];
  if (hasComplexKeyword) {
    schemaState = "complex";
  } else if (s.type === "object") {
    schemaState = "object";
  } else if (typeof s.type === "string" && s.type !== "object") {
    schemaState = "json-only";
  } else if (Array.isArray(s.type)) {
    schemaState = "complex";
  } else if (
    s.type === undefined &&
    (s.properties !== undefined || s.required !== undefined || s.additionalProperties !== undefined)
  ) {
    schemaState = "complex";
  } else {
    schemaState = "complex";
  }

  return { schemaState, isTupleItems };
}

/**
 * 阶段函数：字段建议生成（Section 50）。
 * 依属性模式生成每个字段的输入建议明细。
 */
function buildFieldAdvice(
  properties: Record<string, any>,
  requiredList: string[]
): CliInputFieldAdviceV1[] {
  const fields: CliInputFieldAdviceV1[] = [];
  for (const [key, propSchema] of Object.entries(properties)) {
    const isReq = requiredList.includes(key);

    if (isForbiddenActionInputPropertyName(key)) {
      fields.push({
        path: key,
        inputAllowed: false,
        flatSafe: false,
        required: isReq,
        reason: "FORBIDDEN_PROPERTY",
        fallback: null,
        ...(isPlainObject(propSchema) && propSchema.description
          ? { description: propSchema.description }
          : {}),
        hint: "Globally forbidden property",
      });
      continue;
    }

    if (propSchema === false) {
      fields.push({
        path: key,
        inputAllowed: false,
        flatSafe: false,
        required: isReq,
        reason: "PROPERTY_SCHEMA_FALSE",
        fallback: null,
        hint: "Property schema rejects all values",
      });
      continue;
    }

    if (!isFlatPathPropertyName(key)) {
      const typeStr =
        isPlainObject(propSchema) && propSchema.type
          ? String(propSchema.type)
          : "any";
      fields.push({
        path: key,
        inputAllowed: true,
        flatSafe: false,
        required: isReq,
        type: typeStr,
        reason: "UNSAFE_FLAT_PROPERTY",
        fallback: "stdin-json",
        ...(isPlainObject(propSchema) && propSchema.description
          ? { description: propSchema.description }
          : {}),
        hint: "Property name contains unsafe characters for flat encoding",
      });
      continue;
    }

    // Flat-safe property
    if (propSchema === true) {
      fields.push({
        path: key,
        inputAllowed: true,
        flatSafe: true,
        required: isReq,
        type: "any",
        operator: ":=",
        encoding: "json",
        assignmentTemplate: `${key}:=JSON`,
      });
      continue;
    }

    const propObj = propSchema as Record<string, any>;
    const propType = propObj.type;
    const desc = propObj.description;

    // Section 46: enum/const 规则：
    // enum/const 绝不改变 operator 选择，仅显式单一 schema.type 决定 operator。
    // 无显式 type 时不推断类型，推荐 full-json，flatSafe: false。
    if (typeof propType === "string") {
      // Flat-safe 显式单一类型的编码参数表（string/number/integer/boolean/null/array/object）。
      // 各分支仅在 type、encoding、assignmentTemplate 与 hint 上差异，结构完全一致。
      const flatSafeTypeTable: Record<
        string,
        { encoding: string; assignmentTemplate: string; hint?: string }
      > = {
        string: { encoding: "string", assignmentTemplate: `${key}=TEXT` },
        number: { encoding: "json-number", assignmentTemplate: `${key}:=NUMBER` },
        integer: { encoding: "json-number", assignmentTemplate: `${key}:=NUMBER` },
        boolean: { encoding: "json-boolean", assignmentTemplate: `${key}:=BOOLEAN` },
        null: { encoding: "json-null", assignmentTemplate: `${key}:=null` },
        array: {
          encoding: "json-array",
          assignmentTemplate: `${key}:=JSON`,
          hint: "Using --input-file or stdin is recommended for arrays",
        },
        object: {
          encoding: "json-object",
          assignmentTemplate: `${key}:=JSON`,
          hint: "Using --input-file is recommended for large structures",
        },
      };
      const flatSafeEntry = flatSafeTypeTable[propType];
      if (flatSafeEntry) {
        fields.push({
          path: key,
          inputAllowed: true,
          flatSafe: true,
          required: isReq,
          type: propType,
          operator: propType === "string" ? "=" : ":=",
          encoding: flatSafeEntry.encoding,
          assignmentTemplate: flatSafeEntry.assignmentTemplate,
          ...(flatSafeEntry.hint ? { hint: flatSafeEntry.hint } : {}),
          ...(desc ? { description: desc } : {}),
        });
      } else {
        fields.push({
          path: key,
          inputAllowed: true,
          flatSafe: false,
          required: isReq,
          type: propType,
          reason: "UNSAFE_FLAT_PROPERTY",
          fallback: "stdin-json",
          ...(desc ? { description: desc } : {}),
        });
      }
    } else {
      // 无显式单一类型（如 union type 或无 type 的 enum/const）
      fields.push({
        path: key,
        inputAllowed: true,
        flatSafe: false,
        required: isReq,
        type: Array.isArray(propType) ? propType.join(" | ") : "any",
        reason: "UNSAFE_FLAT_PROPERTY",
        fallback: "stdin-json",
        ...(desc ? { description: desc } : {}),
      });
    }
  }
  return fields;
}

/**
 * 阶段函数：requiredSatisfiable 计算（Section 48）。
 */
function computeRequiredSatisfiable(args: {
  schemaState: CliInputAdviceV1["schemaState"];
  requiredList: string[];
  properties: Record<string, any>;
  additionalProperties: unknown;
  fields: CliInputFieldAdviceV1[];
}): boolean | null {
  const { schemaState, requiredList, properties, additionalProperties, fields } = args;
  let requiredSatisfiable: boolean | null = null;
  if (schemaState === "json-only") {
    return false;
  }
  if (schemaState === "complex") {
    return null;
  }
  if (schemaState !== "object") {
    return requiredSatisfiable;
  }
  if (requiredList.length === 0) {
    return true;
  }
  let hasNull = false;
  let allSafe = true;
  for (const reqKey of requiredList) {
    if (isForbiddenActionInputPropertyName(reqKey)) {
      return false;
    }
    const field = fields.find((f) => f.path === reqKey);
    if (!field) {
      if (additionalProperties === false) {
        return false;
      } else {
        hasNull = true;
        continue;
      }
    }
    if (
      !field.inputAllowed ||
      field.flatSafe === false ||
      !field.operator ||
      !field.encoding
    ) {
      return false;
    }
  }
  requiredSatisfiable = hasNull ? null : true;
  return requiredSatisfiable;
}

/**
 * 依据 inputSchema 构造 v1 版本的 Action 输入编码顾问报告（机器契约）。
 *
 * @param schema Action 的 inputSchema 定义
 * @returns 遵循技术设计文档规范的结构化输入建议
 */
export function buildCliInputAdviceV1(schema: unknown): CliInputAdviceV1 {
  // 1. Schema Sanity 阶段（Section 44）
  // 1.1 根形状检查（Section 44.1）
  if (schema === undefined) {
    return createNonFlatOkAdvice("absent");
  }

  if (typeof schema === "boolean") {
    if (schema === false) {
      return {
        version: 1,
        analysisMode: "declared-properties-only",
        analysisStatus: "ok",
        schemaState: "reject-all",
        inputFeasibility: "known-impossible",
        feasibilityCode: "SCHEMA_REJECTS_ALL",
        flatAvailable: false,
        requiredSatisfiable: false,
        flatCandidate: false,
        schemaRecommendedMode: "none",
        fields: [],
      };
    }
    return createNonFlatOkAdvice("any");
  }

  if (!isPlainObject(schema)) {
    return createMalformedAdvice(
      "Schema root must be undefined, boolean, or a plain object"
    );
  }

  const s = schema as Record<string, any>;

  // 1.2 关键字形状检查（Section 44.2）
  const malformedMessage = validateSchemaShape(s);
  if (malformedMessage !== undefined) {
    return createMalformedAdvice(malformedMessage);
  }

  // 2. 语义分类阶段（Section 45）
  const { schemaState, isTupleItems } = classifySchemaState(s);

  const analysisStatus: CliInputAdviceV1["analysisStatus"] =
    schemaState === "complex" ? "unsupported" : "ok";
  const analysisCode =
    schemaState === "complex"
      ? isTupleItems
        ? "UNSUPPORTED_SCHEMA_SHAPE"
        : "COMPLEX_SCHEMA"
      : undefined;
  const analysisMessage =
    schemaState === "complex"
      ? "Complex schema structure is not supported for flat encoding"
      : undefined;

  // 3. 输入可行性判定（Section 47）
  const requiredList: string[] = Array.isArray(s.required) ? s.required : [];
  const properties: Record<string, any> = isPlainObject(s.properties) ? s.properties : {};

  let inputFeasibility: CliInputAdviceV1["inputFeasibility"] = "possible-or-unknown";
  let feasibilityCode: CliInputAdviceV1["feasibilityCode"] | undefined;

  if (requiredList.some(isForbiddenActionInputPropertyName)) {
    inputFeasibility = "known-impossible";
    feasibilityCode = "REQUIRED_FIELD_FORBIDDEN";
  } else if (requiredList.some((k) => properties[k] === false)) {
    inputFeasibility = "known-impossible";
    feasibilityCode = "REQUIRED_FIELD_REJECTS_ALL";
  } else if (
    s.additionalProperties === false &&
    requiredList.some((k) => !(k in properties))
  ) {
    inputFeasibility = "known-impossible";
    feasibilityCode = "REQUIRED_FIELD_DISALLOWED_BY_ADDITIONAL_PROPERTIES";
  }

  // 4. 字段建议生成（Section 50）
  const fields = buildFieldAdvice(properties, requiredList);

  // 5. requiredSatisfiable 计算（Section 48）
  const requiredSatisfiable = computeRequiredSatisfiable({
    schemaState,
    requiredList,
    properties,
    additionalProperties: s.additionalProperties,
    fields,
  });

  // 6. flatAvailable, flatCandidate, schemaRecommendedMode（Section 49）
  const flatAvailable = fields.some((f) => f.flatSafe && f.operator !== undefined);
  const flatCandidate =
    schemaState === "object" && requiredSatisfiable === true && flatAvailable;

  let schemaRecommendedMode: CliInputAdviceV1["schemaRecommendedMode"];
  if (inputFeasibility === "known-impossible") {
    schemaRecommendedMode = "none";
  } else if (schemaState === "json-only" || schemaState === "complex") {
    schemaRecommendedMode = "full-json";
  } else if (schemaState === "object" && flatCandidate) {
    schemaRecommendedMode = "flat";
  } else {
    schemaRecommendedMode = "full-json";
  }

  return {
    version: 1,
    analysisMode: "declared-properties-only",
    analysisStatus,
    ...(analysisCode ? { analysisCode } : {}),
    ...(analysisMessage ? { analysisMessage } : {}),
    schemaState,
    inputFeasibility,
    flatAvailable,
    requiredSatisfiable,
    flatCandidate,
    schemaRecommendedMode,
    ...(feasibilityCode ? { feasibilityCode } : {}),
    fields,
  };
}

/**
 * 扁平编码通用指引文案。
 * 属性名安全判定统一引用 flat-predicates 的单一事实源（含禁止属性排除），
 * 禁止在本文件另建独立正则分叉。
 */
export const FLAT_ENCODING_GUIDELINES: readonly string[] = [
  "Strings: path=TEXT",
  "JSON scalars and structures: path:=JSON (e.g. count:=1, enabled:=true)",
  "Array elements: path.INDEX=... (e.g. items.0=first)",
  "Tip: For complex nested data or long text, using --input or --input-file is recommended",
];


