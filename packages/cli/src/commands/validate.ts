import {
  checkGeneratedTypes,
  GENERATED_TYPES_OUTDATED_CODE,
  loadActions,
  analyzeActionOutputContract,
} from "@actiondock/core/project";
import type { SelectionPlan } from "@actiondock/builder";
import { Command } from "commander";
import { ArgumentError, ExecutionError } from "../errors";
import { renderActionValidation, renderResult } from "../renderer";
import type { CliContext } from "../types";
import { getEffectiveOptions, requirePackageRoot } from "../utils";

/** 规划阶段错误中属于依赖完整性问题的错误码，按校验失败包装并保留原错误码 */
const DEPENDENCY_INTEGRITY_CODES = new Set([
  "UNMET_LOCAL_DEPENDENCY",
  "EXTERNAL_LOCAL_DEPENDENCY",
  "FILE_NOT_FOUND",
]);

/**
 * 按原有语义抛出推迟的规划错误：依赖完整性问题包装为校验失败，其余原样透出。
 */
function rethrowDeferredPlanError(err: unknown): never {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  if (typeof code === "string" && DEPENDENCY_INTEGRITY_CODES.has(code)) {
    throw new ExecutionError(
      `Action dependency integrity validation failed:\n${(err as Error).message}`,
      undefined,
      code
    );
  }
  throw err;
}

/**
 * 注册顶层统一 validate 命令：校验 Action 的 Schema 与方法定义完整性。
 *
 * @param program Commander 根程序对象
 * @param context 命令行上下文
 */
export function registerValidateCommand(program: Command, context?: CliContext): void {
  program
    .command("validate [id]")
    .description("Validate action schemas and definitions")
    .option("-P, --package <id>", "Target package ID or path")
    .option("--json", "Output as JSON")
    .option("--data-dir <path>", "Custom database storage directory")
    .action(async (id: string | undefined, rawOptions: any, cmd: any) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      const { root, projConfig: config } = requirePackageRoot(options.package, { loadConfig: true });

      const actions = await loadActions(root, config.actionsDir);

      let toValidate: Array<{ id: string; act: any; spec?: any }> = [];
      if (id) {
        const act = actions.get(id);
        if (!act) {
          throw new ArgumentError(`Action '${id}' not found in project '${config.id}'`);
        }
        toValidate = [{ id, act, spec: config.actions?.[id] }];
      } else {
        toValidate = Array.from(actions.entries()).map(([actId, act]) => ({
          id: actId,
          act,
          spec: config.actions?.[actId],
        }));
      }

      // 依赖闭包规划只读取清单、绑定与文件存在性，不导入动作模块、不安装依赖、不启动服务。
      // 规划结果用于静态诊断单次执行宿主可达的 required 子动作；规划错误推迟到逐动作结果输出后
      // 再按原有语义抛出，保持既有输出与退出码契约。
      let plan: SelectionPlan | undefined;
      let deferredPlanError: unknown;
      try {
        const { SelectionPlanner } = await import("@actiondock/builder");
        plan = SelectionPlanner.plan({ projectRoot: root, actions: id ? [id] : undefined });
      } catch (err) {
        deferredPlanError = err;
      }

      const results: Array<{ id: string; valid: boolean; errors: string[]; warnings?: string[] }> = [];

      for (const item of toValidate) {
        const errors: string[] = [];
        if (!item.id) errors.push("Missing id property");
        if (!item.act?.run || typeof item.act.run !== "function") errors.push("Missing run method");
        const inSchema = item.spec?.inputSchema ?? (item.act as any).inputSchema;
        if (inSchema && typeof inSchema !== "object") {
          errors.push("Invalid inputSchema object");
        }
        const outSchema = item.spec?.outputSchema ?? (item.act as any).outputSchema;
        if (outSchema && typeof outSchema !== "object") {
          errors.push("Invalid outputSchema object");
        }

        const annotations = item.spec?.annotations ?? (item.act as any)?.annotations;
        const contractAnalysis = analyzeActionOutputContract({
          annotations,
          outputSchema: outSchema,
        });

        if (contractAnalysis.errors.length > 0) {
          for (const err of contractAnalysis.errors) {
            errors.push(err);
          }
        }

        const warnings: string[] = contractAnalysis.warnings.slice();

        results.push({
          id: item.id,
          valid: errors.length === 0,
          errors,
          ...(warnings.length > 0 ? { warnings } : {}),
        });
      }

      // 静态可达的 required 子动作只提示不阻断：可达关系不等于运行时必然执行
      if (plan) {
        const { collectOneShotHostRequirements, formatOneShotHostRequirementWarning } =
          await import("../services/execution-requirements");
        const requirements = new Map(
          collectOneShotHostRequirements(plan).map((requirement) => [requirement.actionId, requirement])
        );
        for (const result of results) {
          const requirement = requirements.get(result.id);
          if (!requirement) {
            continue;
          }
          result.warnings = [...(result.warnings ?? []), formatOneShotHostRequirementWarning(requirement)];
        }
      }

      const allValid = results.every((r) => r.valid);
      const validationPayload = { valid: allValid, results };

      renderResult(validationPayload, {
        json: options.json,
        humanFormatter: () => renderActionValidation(results),
        context,
      });

      if (!allValid) {
        process.exitCode = 1;
        return;
      }

      // 校验 Action 本地相对依赖完整性
      if (deferredPlanError !== undefined) {
        rethrowDeferredPlanError(deferredPlanError);
      }

      // 只读校验已生成的类型文件摘要是否过期
      const typeCheck = checkGeneratedTypes(root);
      if (typeCheck.exists && typeCheck.outdated) {
        throw new ExecutionError(
          `Generated types in ${typeCheck.filePath} are outdated. Expected manifest digest '${typeCheck.expectedDigest}', but got '${typeCheck.actualDigest || "none"}'. Run 'ad generate types' to update.`,
          {
            expectedDigest: typeCheck.expectedDigest,
            actualDigest: typeCheck.actualDigest,
          },
          GENERATED_TYPES_OUTDATED_CODE
        );
      }
    });
}
