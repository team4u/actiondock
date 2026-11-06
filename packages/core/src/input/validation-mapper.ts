import {
  INPUT_NOT_JSON,
  INPUT_VALIDATION_FAILED,
} from "../errors";
import {
  InputError,
  invalidJson,
  invalidJsonLiteral,
  flatInputLimitExceeded,
  inputLimitExceeded,
  inputPolicyViolation,
  type InputValidationSource,
} from "./flat-errors";
import type {
  ActionInputValidationResult,
  JsonValueValidationResult,
} from "../value-validator";

/**
 * 校验失败结构化输入描述。
 */
export type ValidationFailureInput =
  | Exclude<ActionInputValidationResult, { valid: true }>
  | Exclude<JsonValueValidationResult, { valid: true }>
  | {
      valid: false;
      kind?: "json-value" | "input-policy";
      code: string;
      reason: string;
      path?: string;
      property?: string;
      [key: string]: unknown;
    };

/** 失败映射构造器：接收最终消息与附加字段（reason 标签与 source/path 等差异项）。 */
type FailureConstructor = (
  message: string,
  extra: Record<string, unknown>
) => InputError;

/** 单个错误码的映射行：默认文案、可选的构造器覆盖与 reason 标签重映射。 */
interface FailureRule {
  message: string;
  construct?: FailureConstructor;
  reasonLabel?: string;
}

/** 单个输入来源的失败映射表：错误码映射行为单一事实源，兜底行为单独声明。 */
interface FailureTable {
  /** 错误码到「默认文案 + 可选构造器/标签重映射」的映射 */
  rules: Record<string, FailureRule>;
  /** 兜底映射（未命中 rules 的错误码走此行） */
  fallback: FailureRule & { construct: FailureConstructor };
  /** 附加字段：由各分支注入 source 标签与 path 等差异项 */
  extraFields: Record<string, unknown>;
}

/**
 * 表驱动映射执行器：命中 rules 用行内文案与构造器，
 * 未命中走 fallback；文案优先取调用方提供的 reason，
 * reason 标签默认取原始错误码（行内 reasonLabel 可重映射）。
 */
function mapFailureByTable(
  table: FailureTable,
  code: string,
  reason: string | undefined
): InputError {
  const rule: FailureRule & { construct: FailureConstructor } =
    code in table.rules
      ? { construct: table.fallback.construct, ...table.rules[code] }
      : table.fallback;
  return rule.construct(reason || rule.message, {
    ...table.extraFields,
    reason: rule.reasonLabel ?? code,
  });
}

/**
 * 将校验失败结果根据输入来源映射为统一结构化异常。
 * 遵循技术设计文档第 19 节 Mapping Table 规范。
 *
 * @param source 输入校验来源
 * @param result 校验失败结果对象
 * @returns 映射后的结构化输入异常
 */
export function mapInputValidationFailure(
  source: InputValidationSource,
  result: ActionInputValidationResult | JsonValueValidationResult | ValidationFailureInput
): InputError {
  const failure = result as any;
  const code: string = failure.code;
  const reason: string = failure.reason;
  const path: string | undefined = failure.path;
  const isPolicyViolation =
    failure.kind === "input-policy" || code === "FORBIDDEN_PROPERTY";

  switch (source) {
    case "flat-json-literal":
      return mapFailureByTable(
        {
          rules: {
            SYNTAX_ERROR: { message: "Invalid JSON literal syntax" },
            NON_FINITE_NUMBER: { message: "Non-finite number in JSON literal" },
            MAX_JSON_DEPTH: { message: "Max JSON depth limit exceeded in JSON literal" },
          },
          fallback: { message: "Invalid JSON literal value", construct: invalidJsonLiteral, reasonLabel: "INVALID_JSON_VALUE" },
          extraFields: { path },
        },
        code,
        reason
      );

    case "full-json-inline":
    case "full-json-file":
    case "full-json-stdin": {
      const cliSource =
        source === "full-json-inline"
          ? "inline-json"
          : source === "full-json-file"
            ? "file"
            : "stdin";

      return mapFailureByTable(
        {
          rules: {
            SYNTAX_ERROR: { message: "Invalid JSON syntax" },
            INVALID_UTF8: { message: "Invalid UTF-8 encoding in JSON input" },
            NON_FINITE_NUMBER: { message: "Number is non-finite or NaN" },
            MAX_JSON_DEPTH: { message: "Max JSON depth limit exceeded" },
          },
          fallback: { message: "Invalid JSON value", construct: invalidJson, reasonLabel: "INVALID_JSON_VALUE" },
          extraFields: { source: cliSource, path },
        },
        code,
        reason
      );
    }

    case "flat-materialized":
      return mapFailureByTable(
        {
          rules: {
            MAX_JSON_DEPTH: {
              message: "Materialized JSON depth limit exceeded",
              reasonLabel: "MAX_MATERIALIZED_JSON_DEPTH",
            },
            MAX_MATERIALIZED_BYTES: { message: "Materialized input size exceeds limit" },
          },
          fallback: { message: "Materialized input validation failed", construct: flatInputLimitExceeded, reasonLabel: "INVALID_JSON_VALUE" },
          extraFields: { path },
        },
        code,
        reason
      );

    case "cli-pre-target": {
      if (isPolicyViolation) {
        const property = failure.property;
        return inputPolicyViolation(
          reason || `Forbidden property "${property}" is not allowed in Action input`,
          {
            reason: "FORBIDDEN_PROPERTY",
            property,
            path,
          }
        );
      }
      return mapFailureByTable(
        {
          rules: {
            MAX_JSON_DEPTH: { message: "Max JSON depth limit exceeded", construct: inputLimitExceeded },
            NON_FINITE_NUMBER: { message: "Number is non-finite or NaN", construct: invalidJson },
          },
          fallback: { message: "Invalid JSON value in Action input", construct: invalidJson, reasonLabel: "INVALID_JSON_VALUE" },
          extraFields: { path },
        },
        code,
        reason
      );
    }

    case "runtime": {
      if (isPolicyViolation) {
        return new InputError(
          INPUT_VALIDATION_FAILED,
          reason || "Action input contains forbidden property",
          [reason || "Forbidden property in input"]
        );
      }
      return new InputError(
        INPUT_NOT_JSON,
        reason || "Input is not a valid JSON value",
        {
          reason: code,
          path,
        }
      );
    }

    default: {
      return new InputError(
        INPUT_NOT_JSON,
        reason || "Input validation failed",
        {
          reason: code,
          path,
        }
      );
    }
  }
}
