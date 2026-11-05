import {
  filterWithFallbackInfo,
} from "@actiondock/core/project";
import {
  listLinkedPackages,
} from "@actiondock/core/registry";
import { Command } from "commander";
import {
  NO_PROJECT_NO_LINKED_MESSAGE,
} from "../../errors";
import { renderResult, renderRunsList } from "../../renderer";
import type { CliContext } from "../../types";
import {
  applyTargetOptions,
  getEffectiveOptions,
  remoteTargetSuffix,
  resolveFallbackStrategy,
  resolveIntent,
  withService,
} from "../../utils";
import { collectRepeatableOption, normalizeRequestIds, resolveLocalRunScope } from "./shared";

/**
 * 注册 runs list 子命令：按多维过滤条件列出执行历史记录。
 *
 * limit 下推查询层（intent 内存过滤时附加裕量），intent 过滤失败
 * 可按 fallback 策略回退全量清单。
 *
 * @param runsCmd runs 父命令节点
 * @param context 命令行上下文
 */
export function registerRunsListCommand(runsCmd: Command, context?: CliContext): void {
  applyTargetOptions(
    runsCmd
      .command("list [patterns...]")
      .description("List recent execution records")
      .option("-P, --package <id>", "Target package ID or path")
      .option("-i, --intent <pattern>", "Regex or fuzzy intent filter; falls back to full list when no match")
      .option("-a, --action <actionId>", "Filter by action ID")
      .option("--channel <channel>", "Filter by run origin channel (e.g. http, mcp)")
      .option("--status <status>", "Filter by run status (e.g. success, failed, running)")
      .option("--offset <count>", "Number of records to skip", "0")
      .option("--with-total", "Include total matched count in output")
      .option("--since <time>", "Filter runs started at or after specified time (ISO 8601 or timestamp)")
      .option("--until <time>", "Filter runs started at or before specified time (ISO 8601 or timestamp)")
      .option("--root-run-id <id>", "Filter by root execution run ID")
      .option("--parent-run-id <id>", "Filter by parent execution run ID")
      .option("--view <viewName>", "Filter by service virtual view name")
      .option("--request-id <id>", "Filter by idempotency request ID (repeatable)", collectRepeatableOption, [])
      .option("-n, --limit <count>", "Maximum number of records to return", "20")
  )
    .option("--fallback", "Enable fallback to full list when no items match intent")
    .option("--no-fallback", "Disable fallback to full list when no items match intent")
    .option("--data-dir <path>", "Custom database storage directory")
    .option("--json", "Output as JSON")
    .action(async (patterns: string[] = [], rawOptions: any, cmd: any) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      const effectiveIntent = resolveIntent(options.intent, patterns);
      const { shouldFallback } = resolveFallbackStrategy(options);
      const limit = Number.parseInt(options.limit, 10) || 20;
      const offset = Number.parseInt(options.offset, 10) || 0;
      const requestIds = normalizeRequestIds(options.requestId);
      const scope = resolveLocalRunScope(options.package);

      // 通过 Service 门面统一访问
      await withService(
        options,
        context,
        async (service, resolved) => {
          // limit 下推查询层：intent 过滤发生在内存（过滤后仍需截断到用户值），
          // 下推时附加合理裕量，保证过滤后可截断数量不少于用户请求
          const FETCH_HEADROOM = 200;
          const queryLimit = effectiveIntent ? limit + FETCH_HEADROOM : limit;
          const records = await service.runs.list({
            packageId: options.package,
            actionId: options.action,
            status: options.status,
            channel: options.channel,
            view: options.view,
            since: options.since,
            until: options.until,
            rootRunId: options.rootRunId,
            parentRunId: options.parentRunId,
            requestIds: requestIds.length > 0 ? requestIds : undefined,
            offset: effectiveIntent ? 0 : offset,
            limit: queryLimit,
            withTotal: Boolean(options.withTotal),
          });

          // 若处于本地无项目环境且无任何软链接包，则直接输出友好提示
          if (resolved.type === "local" && !scope.targetPackageRoot) {
            const linked = listLinkedPackages(context?.customHome);
            if (linked.length === 0) {
              const emptyPayload = options.withTotal
                ? { total: 0, items: [], limit, offset }
                : [];
              renderResult(emptyPayload, {
                json: options.json,
                humanFormatter: () => NO_PROJECT_NO_LINKED_MESSAGE,
                context,
              });
              return;
            }
          }

          const filterRes = filterWithFallbackInfo(
            records,
            effectiveIntent,
            [(r) => r.id, (r) => r.actionId, (r) => (r as any).packageId, (r) => r.status, (r) => r.error?.message],
            shouldFallback
          );

          const capped = effectiveIntent
            ? filterRes.items.slice(offset, offset + limit)
            : filterRes.items.slice(0, limit);

          let total: number | undefined;
          if (options.withTotal) {
            if (typeof service.runs.count === "function") {
              total = await service.runs.count({
                packageId: options.package,
                actionId: options.action,
                status: options.status,
                channel: options.channel,
                view: options.view,
                since: options.since,
                until: options.until,
                rootRunId: options.rootRunId,
                parentRunId: options.parentRunId,
                requestIds: requestIds.length > 0 ? requestIds : undefined,
              });
            } else {
              total = records.length;
            }
          }

          const payload = options.withTotal
            ? { total: total ?? capped.length, items: capped, limit, offset }
            : capped;

          renderResult(payload, {
            json: options.json,
            humanFormatter: () => {
              let title = "Execution Runs";
              if (resolved.type === "remote") {
                title = `Execution Runs ${remoteTargetSuffix(resolved)}`;
              } else if (scope.projConfig) {
                title = `Execution Runs in ${scope.projConfig.name} (${scope.projConfig.id})`;
              } else {
                title = "Execution Runs (Linked Packages)";
              }
              return renderRunsList(capped, title, filterRes.isFallback, effectiveIntent, {
                total,
                limit,
                offset,
                channel: options.channel,
                status: options.status,
                view: options.view,
                since: options.since,
                until: options.until,
                rootRunId: options.rootRunId,
                parentRunId: options.parentRunId,
              });
            },
            context,
          });
        },
        { localRoot: scope.targetPackageRoot, scanLinkedPackages: true }
      );
    });
}
