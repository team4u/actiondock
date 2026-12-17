import { Command } from "commander";
import { ArgumentError } from "../../errors";
import { renderResult } from "../../renderer";
import type { CliContext } from "../../types";
import {
  applyTargetOptions,
  getEffectiveOptions,
  resolvedTargetSuffix,
  withService,
} from "../../utils";

/**
 * 注册 runs cancel 子命令：请求远端服务器取消运行中的执行。
 *
 * @param runsCmd runs 父命令节点
 * @param context 命令行上下文
 */
export function registerRunsCancelCommand(runsCmd: Command, context?: CliContext): void {
  applyTargetOptions(
    runsCmd
      .command("cancel <id>")
      .description("Cancel a running action execution on a remote server or the local shared instance")
      .option("--shared", "Send the cancellation to the existing local shared instance (never starts or upgrades it)")
  )
    .option("-r, --reason <reason>", "Reason for cancellation")
    .option("--json", "Output as JSON")
    .action(async (id: string, rawOptions: any, cmd: any) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      if (!id) {
        throw new ArgumentError("Run ID is required for cancel");
      }

      await withService(
        options,
        context,
        async (service, resolved) => {
          const result = await service.runs.cancel(id, options.reason);
          const isErrorOutcome = result.outcome === "not_found" || result.outcome === "not_owner";
          renderResult(result, {
            json: options.json,
            humanFormatter: () => {
              if (result.outcome === "not_found") {
                return `Error: Run record '${id}' not found ${resolvedTargetSuffix(resolved)}.`;
              }
              if (result.outcome === "not_owner") {
                return `Error: Cannot cancel run '${id}': not the owner.`;
              }
              return `Run '${id}' cancellation requested (Status: ${(result as any).status || result.outcome}).`;
            },
            context,
          });
          if (isErrorOutcome) {
            process.exitCode = 1;
          }
        },
        { requireRemote: true }
      );
    });
}
