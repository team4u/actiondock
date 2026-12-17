import { Command } from "commander";
import { CAPABILITY_UNAVAILABLE, type ActionDockService } from "@actiondock/core";
import {
  ArgumentError,
  ExecutionError,
} from "../../errors";
import { renderResult } from "../../renderer";
import {
  pollRunsUntilTerminal,
  renderWatchSummary,
  resolveRunsByRequestIds,
  type RequestIdResolution,
  type WatchAggregation,
  type WatchRunSource,
} from "../../services/run-watch";
import type { CliContext } from "../../types";
import {
  applyTargetOptions,
  getEffectiveOptions,
  resolvedTargetSuffix,
  withService,
} from "../../utils";
import {
  collectRepeatableOption,
  createDeadline,
  normalizeRequestIds,
  parsePositiveDuration,
  resolveLocalRunScope,
  type CommandDeadline,
} from "./shared";

/**
 * 解析 --request-id 至 runId 映射。
 *
 * 预算取「总截止时间」与「解析超时预算」的较小者；
 * 解析预算计时器由 resolveRunsByRequestIds 内部统一管理，外部仅透传 deadline.readSignal。
 */
async function resolveWatchRequestIds(
  service: ActionDockService,
  requestIds: string[],
  args: {
    intervalMs: number;
    resolveTimeoutMs: number;
    resolveTimeoutRaw: string;
    commandStartedAt: number;
    deadline: CommandDeadline;
    normalizedPackageId: string | undefined;
    whereDescription: string;
  }
): Promise<Map<string, RequestIdResolution>> {
  const resolvedMap = new Map<string, RequestIdResolution>();
  if (requestIds.length === 0) {
    return resolvedMap;
  }

  const resolveDeadline =
    args.deadline.deadline !== undefined
      ? Math.min(args.deadline.deadline, args.commandStartedAt + args.resolveTimeoutMs)
      : args.commandStartedAt + args.resolveTimeoutMs;
  const remainingResolveBudgetMs = Math.max(0, resolveDeadline - Date.now());

  const { resolved: hits, unresolved } = await resolveRunsByRequestIds(service, requestIds, {
    packageId: args.normalizedPackageId,
    intervalMs: args.intervalMs,
    resolveTimeoutMs: remainingResolveBudgetMs,
    deadline: resolveDeadline,
    signal: args.deadline.signal,
  });

  // 查询返回后再次校验截止时间
  if (unresolved.length > 0 || Date.now() >= resolveDeadline) {
    const missingList = unresolved.length > 0 ? unresolved : requestIds;
    throw new ExecutionError(
      `Request ID(s) not found ${args.whereDescription} within ${args.resolveTimeoutRaw}: ${missingList.join(", ")}`
    );
  }

  for (const hit of hits) {
    resolvedMap.set(hit.requestId, hit);
  }
  return resolvedMap;
}

/**
 * 按用户输入顺序合并位置参数 runId 与 --request-id 解析结果，
 * runId 去重且重复项补齐 requestId 与初始记录。
 */
function buildWatchSources(
  watchIds: string[],
  requestIds: string[],
  resolvedMap: Map<string, RequestIdResolution>,
  sourceType: WatchRunSource["source"]
): WatchRunSource[] {
  const sources: WatchRunSource[] = [];
  const seenRunIds = new Set<string>();

  // 先按用户输入的位置参数添加
  for (const id of watchIds) {
    if (seenRunIds.has(id)) continue;
    seenRunIds.add(id);
    sources.push({ runId: id, source: sourceType });
  }

  // 再按用户输入的 --request-id 顺序添加或补齐
  for (const reqId of requestIds) {
    const hit = resolvedMap.get(reqId);
    if (!hit) continue;
    const existing = sources.find((s) => s.runId === hit.runId);
    if (existing) {
      if (!existing.requestId) existing.requestId = hit.requestId;
      if (!existing.initialRecord) existing.initialRecord = hit.record;
    } else if (!seenRunIds.has(hit.runId)) {
      seenRunIds.add(hit.runId);
      sources.push({
        runId: hit.runId,
        source: sourceType,
        requestId: hit.requestId,
        initialRecord: hit.record,
      });
    }
  }

  return sources;
}

/**
 * 校验各 watch 目标存在且归属于指定包（未命中收集后统一抛错）。
 */
async function assertWatchSourcesFound(
  service: ActionDockService,
  sources: WatchRunSource[],
  normalizedPackageId: string | undefined,
  readSignal: AbortSignal | undefined,
  whereDescription: string,
  refresh: boolean
): Promise<void> {
  const notFound: string[] = [];
  for (const source of sources) {
    if (refresh || !source.initialRecord) {
      const record = await service.runs.get(source.runId, { signal: readSignal });
      if (record) {
        if (normalizedPackageId && record.packageId !== normalizedPackageId) {
          notFound.push(source.runId);
        } else {
          source.initialRecord = record;
        }
      } else {
        notFound.push(source.runId);
      }
    } else if (normalizedPackageId && source.initialRecord.packageId !== normalizedPackageId) {
      notFound.push(source.runId);
    }
  }

  if (notFound.length > 0) {
    throw new ExecutionError(
      `Run record(s) not found ${whereDescription}: ${notFound.join(", ")}`
    );
  }

  if (sources.length === 0) {
    throw new ArgumentError("At least one valid run is required for watch");
  }
}

/**
 * 输出 watch 聚合结果（JSON 携带逐运行明细或人类可读摘要），
 * 并按聚合 ok 标记失败退出码。
 */
function renderWatchOutcome(
  aggregation: WatchAggregation,
  options: any,
  context: CliContext | undefined,
  remoteSuffix: string | undefined
): void {
  renderResult(
    {
      ok: aggregation.ok,
      timedOut: aggregation.timedOut,
      interrupted: aggregation.interrupted,
      reason: aggregation.reason,
      runs: aggregation.runs.map((r) => ({
        runId: r.runId,
        source: r.source,
        ...(r.requestId !== undefined ? { requestId: r.requestId } : {}),
        status: r.status,
        terminal: r.terminal,
        ...(r.data !== undefined ? { data: r.data } : {}),
        ...(r.error !== undefined ? { error: r.error } : {}),
      })),
    },
    {
      json: options.json,
      humanFormatter: () => renderWatchSummary(aggregation, remoteSuffix),
      context,
    }
  );

  if (!aggregation.ok) {
    if (context) {
      context.exitCode = 1;
    }
    if (!context?.control) {
      process.exitCode = 1;
    }
  }
}

/**
 * 注册 runs watch 子命令：阻塞等待目标运行到达终态后聚合输出。
 *
 * 单一 withService 生命周期覆盖 requestId 解析与整个等待过程；
 * 总超时与 requestId 解析预算分别由独立计时器驱动。
 *
 * @param runsCmd runs 父命令节点
 * @param context 命令行上下文
 */
export function registerRunsWatchCommand(runsCmd: Command, context?: CliContext): void {
  applyTargetOptions(
    runsCmd
      .command("watch [ids...]")
      .description("Block until the given runs reach a terminal state, then aggregate results")
      .option("-P, --package <id>", "Target package ID or path")
      .option(
        "--request-id <id>",
        "Wait by idempotency request ID(s) instead of run IDs (repeatable)",
        collectRepeatableOption,
        []
      )
  )
    .option("--resolve-timeout <duration>", "Budget for resolving --request-id to run IDs (e.g. 30s)", "30s")
    .option("--timeout <duration>", "Overall wait limit (e.g. 30s, 5m, 500ms); exits with current statuses on expiry")
    .option("--interval <duration>", "Polling interval (e.g. 500ms, 30s)", "2s")
    .option("--follow", "Stream logs and progress to stderr for runs on a remote server")
    .option("--shared", "Wait for runs on the existing local shared instance (never starts or upgrades it)")
    .option("-q, --quiet", "Suppress periodic waiting progress lines")
    .option("--data-dir <path>", "Custom database storage directory")
    .option("--json", "Output as JSON")
    .action(async (ids: string[], rawOptions: any, cmd: any) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      const watchIds = (ids || []).filter((id: string) => id && id.trim());
      const requestIds = normalizeRequestIds(options.requestId);
      if (watchIds.length === 0 && requestIds.length === 0) {
        throw new ArgumentError(
          "At least one run ID or --request-id is required for watch"
        );
      }

      const intervalMs = parsePositiveDuration(options.interval, "--interval");
      const timeoutMs = options.timeout
        ? parsePositiveDuration(options.timeout, "--timeout")
        : undefined;
      const resolveTimeoutMs = parsePositiveDuration(
        options.resolveTimeout,
        "--resolve-timeout"
      );

      // 从命令入口开始计算统一绝对截止时间
      const commandStartedAt = Date.now();

      const effectiveControl = context?.control;
      const externalSignal = effectiveControl?.signal;

      // 绑定统一超时与外部取消信号至读取取消控制器
      const overallDeadline = createDeadline(timeoutMs, externalSignal);

      let localScope: ReturnType<typeof resolveLocalRunScope> | undefined;
      const getLocalScope = () => {
        if (options.follow) {
          throw new ArgumentError(
            "Local one-shot runs have no live event source. Use --follow with --profile <name> or --server <url> for a server-hosted run.",
            undefined,
            CAPABILITY_UNAVAILABLE
          );
        }
        return (localScope ??= resolveLocalRunScope(options.package));
      };

      try {
        // 单一环境服务生命周期：一次 withService 包住标识解析和整个等待过程
        await withService(
          options,
          context,
          async (service, resolved) => {
            const scope = resolved.type === "local" ? getLocalScope() : undefined;
            const normalizedPackageId = options.package
              ? (resolved.type === "remote" ? options.package : scope?.projConfig?.id || options.package)
              : undefined;
            const whereDescription =
              resolved.type === "remote"
                ? `on remote server ${resolved.serverUrl || ""}`
                : options.package
                  ? `in package '${normalizedPackageId}'`
                  : "in current project or any linked packages";

            // 1. 解析 requestId
            const resolvedMap = await resolveWatchRequestIds(service, requestIds, {
              intervalMs,
              resolveTimeoutMs,
              resolveTimeoutRaw: options.resolveTimeout,
              commandStartedAt,
              deadline: overallDeadline,
              normalizedPackageId,
              whereDescription,
            });

            // 2. 保持用户输入顺序与 runId 去重
            const sources = buildWatchSources(watchIds, requestIds, resolvedMap, resolved.type);

            // 3. 校验位置参数 runId 是否存在与归属校验
            await assertWatchSourcesFound(
              service,
              sources,
              normalizedPackageId,
              overallDeadline.signal,
              whereDescription,
              options.follow === true
            );

            // 4. 等待结果
            const aggregation = await pollRunsUntilTerminal(sources, {
              service,
              intervalMs,
              timeoutMs: overallDeadline.remainingMs(),
              deadline: overallDeadline.deadline,
              signal: externalSignal,
              timeoutSignal: overallDeadline.timeoutController?.signal,
              quiet: options.quiet || options.json,
              follow: options.follow,
              context,
            });

            // 5. 输出结果（携带 reason、timedOut、interrupted 与逐运行结果）
            renderWatchOutcome(
              aggregation,
              options,
              context,
              resolved.type === "remote" ? resolvedTargetSuffix(resolved) : undefined
            );
          },
          {
            localRoot: () => getLocalScope().targetPackageRoot,
            scanLinkedPackages: !options.package,
            sharedSignal: overallDeadline.signal,
            sharedDeadline: overallDeadline.deadline,
          }
        );
      } finally {
        overallDeadline.dispose();
      }
    });
}
