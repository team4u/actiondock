import { loadProjectConfig, parseDuration } from "@actiondock/core";
import { Command } from "commander";
import { ArgumentError } from "../../errors";
import { renderResult } from "../../renderer";
import type { CliContext } from "../../types";
import {
  applyTargetOptions,
  getEffectiveOptions,
  requirePackageRoot,
  withService,
} from "../../utils";

/**
 * 注册 runs clear 子命令：按过滤条件清理执行历史记录。
 *
 * @param runsCmd runs 父命令节点
 * @param context 命令行上下文
 */
export function registerRunsClearCommand(runsCmd: Command, context?: CliContext): void {
  applyTargetOptions(
    runsCmd
      .command("clear")
      .description("Clear execution run records")
      .option("-P, --package <id>", "Target package ID or path")
      .option("-a, --action <actionId>", "Filter by action ID")
      .option("--status <status>", "Filter by run status (e.g. success, failed)")
      .option("--older-than <duration>", "Only clear runs older than specified duration (e.g. 14d, 7d, 24h, 30m)")
      .option("--keep <count>", "Keep the most recent N runs and clear older ones")
  )
    .option("--data-dir <path>", "Custom database storage directory")
    .option("--json", "Output as JSON")
    .action(async (rawOptions: any, cmd: any) => {
      const options = getEffectiveOptions(rawOptions, cmd);

      let targetPackageRoot: string | undefined;
      let packageId = options.package;
      if (!options.profile && !options.server) {
        targetPackageRoot = requirePackageRoot(options.package).root;
        try {
          packageId = loadProjectConfig(targetPackageRoot).id;
        } catch {
          // 清单损坏时保留原始 -P 参数作为包标识
        }
      }

      let olderThanMs: number | undefined;
      if (options.olderThan) {
        try {
          olderThanMs = parseDuration(options.olderThan);
        } catch (err: any) {
          throw new ArgumentError(`Invalid --older-than argument: ${err.message}`);
        }
      }

      let keep: number | undefined;
      if (options.keep !== undefined) {
        const parsed = parseInt(String(options.keep), 10);
        if (isNaN(parsed) || parsed < 0) {
          throw new ArgumentError("Invalid --keep argument: must be a non-negative integer");
        }
        keep = parsed;
      }

      await withService(
        options,
        context,
        async (service, resolved) => {
          const count = service.runs.clear
            ? await service.runs.clear({
                packageId,
                actionId: options.action,
                status: options.status,
                olderThanMs,
                keep,
              })
            : 0;

          const filters: string[] = [];
          if (options.action) filters.push(`action='${options.action}'`);
          if (options.status) filters.push(`status='${options.status}'`);
          if (options.olderThan) filters.push(`older than ${options.olderThan}`);
          if (keep !== undefined) filters.push(`keeping newest ${keep}`);
          const filterDesc = filters.length > 0 ? ` (${filters.join(", ")})` : "";

          const payload = { ok: true, clearedCount: count };
          renderResult(payload, {
            json: options.json,
            humanFormatter: () =>
              resolved.type === "remote"
                ? `Cleared ${count} execution run(s) on remote server${filterDesc}.`
                : `Cleared ${count} execution run(s) in package '${packageId}'${filterDesc}.`,
            context,
          });
        },
        { localRoot: targetPackageRoot }
      );
    });
}
