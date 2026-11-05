import type { ActionDefinition, RuntimeError } from "@actiondock/sdk";
import type { ProjectConfig } from "../project/types";
import { INPUT_NOT_JSON, INPUT_VALIDATION_FAILED, OUTPUT_VALIDATION_FAILED } from "../errors";
import { validateActionInputValue, validateJsonValue } from "../value-validator";
import { validateSchemaOnly } from "../schema/validator";

/**
 * 将输入值校验结果映射为标准运行时错误（单一事实源）。
 */
export function buildInputValidationError(
  targetActionId: string,
  check: Exclude<ReturnType<typeof validateActionInputValue>, { valid: true }>
): RuntimeError {
  if (check.kind === "json-value") {
    return {
      code: INPUT_NOT_JSON,
      message: `Input validation failed for action '${targetActionId}': ${check.reason}`,
    };
  }
  return {
    code: INPUT_VALIDATION_FAILED,
    message: `Input validation failed for action '${targetActionId}': ${check.reason}`,
    details: [check.reason],
  };
}

/**
 * 校验目标 Action 的输入 Schema（动作声明优先，工程配置声明兜底）。
 *
 * 返回标准运行时错误；未声明 Schema 或校验通过时返回 undefined。
 */
export function checkActionInputSchema(
  action: ActionDefinition | undefined,
  targetActionId: string,
  input: unknown,
  projectConfig?: ProjectConfig
): RuntimeError | undefined {
  const targetInputSchema =
    (action as any)?.inputSchema !== undefined
      ? (action as any).inputSchema
      : projectConfig?.actions?.[targetActionId]?.inputSchema;
  if (targetInputSchema !== undefined) {
    const val = validateSchemaOnly(targetInputSchema, input);
    if (!val.valid) {
      return {
        code: INPUT_VALIDATION_FAILED,
        message: `Input schema validation failed for action '${targetActionId}'`,
        details: val.errors,
      };
    }
  }
  return undefined;
}

/**
 * 校验目标 Action 的输出 Schema（动作声明优先，工程配置声明兜底）。
 *
 * 返回标准运行时错误；未声明 Schema 或校验通过时返回 undefined。
 */
export function checkActionOutputSchema(
  action: ActionDefinition | undefined,
  targetActionId: string,
  rawOutput: unknown,
  projectConfig?: ProjectConfig
): RuntimeError | undefined {
  const targetOutputSchema =
    (action as any)?.outputSchema !== undefined
      ? (action as any).outputSchema
      : projectConfig?.actions?.[targetActionId]?.outputSchema;
  if (targetOutputSchema !== undefined) {
    const outVal = validateSchemaOnly(targetOutputSchema, rawOutput);
    if (!outVal.valid) {
      return {
        code: OUTPUT_VALIDATION_FAILED,
        message: `Output schema validation failed for action '${targetActionId}'`,
        details: outVal.errors,
      };
    }
  }
  return undefined;
}

export { validateActionInputValue, validateJsonValue };
