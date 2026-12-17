import { Command } from "commander";
import {
  ArgumentError,
  ExecutionError,
} from "../../errors";
import { renderResult, renderRunDetail } from "../../renderer";
import type { CliContext } from "../../types";
import {
  applyTargetOptions,
  getEffectiveOptions,
  resolvedTargetSuffix,
  withService,
} from "../../utils";
import { resolveLocalRunScope } from "./shared";

/**
 * 注册 runs show 子命令：查询单条执行记录详情。
 *
 * 本地分支区分当前工程与指定包两种归属提示；远端分支提示远端未命中。
 *
 * @param runsCmd runs 父命令节点
 * @param context 命令行上下文
 */
export function registerRunsShowCommand(runsCmd: Command, context?: CliContext): void {
  applyTargetOptions(
    runsCmd
      .command("show <id>")
      .description("Show details of a specific execution run")
      .option("-P, --package <id>", "Target package ID or path")
      .option("--shared", "Read the record on the existing local shared instance (never starts or upgrades it)")
  )
    .option("--data-dir <path>", "Custom database storage directory")
    .option("--json", "Output as JSON")
    .action(async (id: string, rawOptions: any, cmd: any) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      if (!id) {
        throw new ArgumentError("Run ID is required");
      }

      // 通过 Service 门面统一查询；远端与共享目标不查本机包
      await withService(
        options,
        context,
        async (service, resolved) => {
          const scope = resolved.type === "local" ? resolveLocalRunScope(options.package) : { targetPackageRoot: undefined, projConfig: null };
          const run = await service.runs.get(id);
          if (!run) {
            if (resolved.type === "remote") {
              throw new ExecutionError(`Run record '${id}' not found ${resolvedTargetSuffix(resolved)}`);
            } else if (options.package) {
              throw new ExecutionError(`Run record '${id}' not found in package '${scope.projConfig?.id || options.package}'`);
            } else {
              throw new ExecutionError(`Run record '${id}' not found in current project or any linked packages`);
            }
          }

          renderResult(run, {
            json: options.json,
            humanFormatter: () => renderRunDetail(run),
            context,
          });
        },
        // localRoot 仅在 local 分支求值，远端与共享目标不触发本机包寻址
        { localRoot: () => resolveLocalRunScope(options.package).targetPackageRoot, scanLinkedPackages: true }
      );
    });
}
