import { createRequire } from "node:module";
import type { default as Ajv, ValidateFunction } from "ajv";
import type { JsonSchema } from "@actiondock/sdk";

const require = createRequire(import.meta.url);
function createValidator(strictSchema: boolean): Ajv {
  const { default: Ajv } = require("ajv") as typeof import("ajv");
  const { default: addFormats } = require("ajv-formats") as typeof import("ajv-formats");
  const ajv = new Ajv({
    allErrors: true, strict: false, strictSchema, coerceTypes: false, addUsedSchema: !strictSchema,
  });
  addFormats(ajv);
  return ajv;
}

let ajvInstance: Ajv | undefined;
function getAjv(): Ajv {
  return ajvInstance ??= createValidator(false);
}

// 开发期拒绝运行时会忽略的关键字，避免导入后悄悄丢失约束。
let schemaCompiler: Ajv | undefined;
export function assertCompilableActionSchema(schema: Record<string, unknown>): void {
  const compiler = schemaCompiler ??= createValidator(true);
  if (schema.$async !== undefined) throw new Error("Async schemas are unsupported");
  compileSchema(compiler, schema);
}

function compileSchema(compiler: Ajv, schema: Record<string, unknown>): ValidateFunction {
  // 每个动作独立编译，项目之间可以复用相同的 Schema ID。
  const { $id, ...localSchema } = schema;
  return compiler.compile($id === undefined ? schema : localSchema);
}

// 缓存已编译的 ValidateFunction，提升性能并支持同对象引用复用
const validatorCache = new WeakMap<object, ValidateFunction>();

/**
 * JSON Schema 校验结果对象。
 */
export interface ValidationResult {
  /** 数据是否完全符合 Schema 规范 */
  valid: boolean;
  /** 校验失败时的具体错误详情列表 */
  errors?: string[];
  issues?: { path: string; keyword: string }[];
}

/**
 * 递归检查数据中是否包含危险的原型污染属性键名（__proto__、constructor、prototype）。
 */
import { appendJsonPointer, hasDangerousKeys } from "../value-validator";

export { hasDangerousKeys };


/**
 * 内部纯 Schema 校验器。
 * 仅处理布尔 Schema 与 Ajv 规则校验，严禁执行 dangerous-key 遍历。
 *
 * @param schema 期望匹配的 JSON Schema 对象
 * @param data 待校验的原始数据
 * @returns 包含 valid 状态与错误信息列表的 ValidationResult
 */
export function validateSchemaOnly(
  schema: JsonSchema | undefined,
  data: unknown
): ValidationResult {
  if (schema === false) {
    return {
      valid: false,
      errors: ["Schema is false, rejecting all data"],
    };
  }

  if (
    schema === true ||
    !schema ||
    typeof schema !== "object" ||
    Object.keys(schema).length === 0
  ) {
    return { valid: true };
  }

  try {
    let validate = validatorCache.get(schema);
    if (!validate) {
      validate = compileSchema(getAjv(), schema);
      validatorCache.set(schema, validate);
    }
    const valid = validate(data);

    if (valid) {
      return { valid: true };
    }

    const issues = (validate.errors ?? []).map((err) => ({
      path: err.keyword === "required" ? appendJsonPointer(err.instancePath, String(err.params.missingProperty)) : err.instancePath,
      keyword: err.keyword,
    }));
    const errors = (validate.errors || []).map((err) => {
      const path = err.instancePath ? `at '${err.instancePath}' ` : "";
      return `${path}${err.message || "failed validation"}`.trim();
    });

    return {
      valid: false,
      errors: errors.length > 0 ? errors : ["Schema validation failed"],
      issues,
    };
  } catch (err: any) {
    return {
      valid: false,
      errors: [`Schema compilation error: ${err.message || String(err)}`],
    };
  }
}

/**
 * 校验指定数据是否符合给定的 JSON Schema 契约。
 *
 * 行为与策略约定：
 * 1. 严格契约校验：当 Schema 中定义 additionalProperties: false 时，包含未声明属性的输入将被直接拒绝（返回 valid: false），系统不会静默过滤或篡改用户输入。
 * 2. 危险原型键硬拦截：输入数据或其任意嵌套对象中若出现 __proto__、constructor 或 prototype 键名，即使 Schema 允许亦立即拒绝，彻底杜绝原型污染。
 * 3. 布尔 Schema：false 显式拒绝所有输入；true 或未定义时允许所有合法非污染数据。
 * 4. 无原型对象支持：完全支持 Object.create(null) 创建的无原型对象校验。
 *
 * @param schema 期望匹配的 JSON Schema 对象（未提供或为空对象/true 时默认通过；为 false 时拒绝所有数据）
 * @param data 待校验的原始数据
 * @returns 包含 valid 状态与错误信息列表的 ValidationResult
 */
export function validateSchema(
  schema: JsonSchema | undefined,
  data: unknown
): ValidationResult {
  // 1. 布尔 Schema 支持：false 拒绝一切输入
  if (schema === false) {
    return {
      valid: false,
      errors: ["Schema is false, rejecting all data"],
    };
  }

  // 2. 危险原型键拦截（保持历史兼容，包含 schema 为 true / undefined / {} 的场景）
  if (hasDangerousKeys(data)) {
    return {
      valid: false,
      errors: [
        "Data contains prohibited prototype pollution keys (__proto__, constructor, or prototype)",
      ],
    };
  }

  // 3. 委托纯 Schema 校验器处理其余规则校验
  return validateSchemaOnly(schema, data);
}
