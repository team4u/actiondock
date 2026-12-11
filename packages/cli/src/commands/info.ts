import {
  fetchRemoteInfo,
} from "@actiondock/core/profile";
import {
  filterWithFallbackInfo,
} from "@actiondock/core/project";
import {
  getRegistryStatus,
  resolvePackageRoot,
} from "@actiondock/core/registry";
import { Command } from "commander";
import { ExecutionError, NO_PROJECT_NO_LINKED_MESSAGE, packageNotFoundError } from "../errors";
import {
  projectDetailToJson,
  renderAggregatedPackages,
  renderProjectDetail,
  renderRegistryTree,
  renderResult,
} from "../renderer";
import {
  getProjectDetailInfo,
  getUpstreamPackageDetailInfo,
  scanLocalAggregatedPackages,
} from "../services";
import type { AggregatedPackage, CliContext, ProjectDetailInfo } from "../types";
import {
  applyTargetOptions,
  getEffectiveOptions,
  resolveFallbackStrategy,
  resolveIntent,
  resolveTargetFromOptions,
  resolveUpstreamPackageEntry,
} from "../utils";

/**
 * 将远端信息响应归一为本地工程详情视图。
 */
function remoteInfoToDetail(remoteInfo: any): ProjectDetailInfo {
  const actionsMap = new Map<string, { id: string; description?: string }>();
  const rawActions = remoteInfo.actionsDetail || remoteInfo.actions || [];
  for (const a of rawActions) {
    if (typeof a === "string") {
      actionsMap.set(a, { id: a });
    } else if (a && typeof a === "object") {
      actionsMap.set(a.id, { id: a.id, description: a.description });
    }
  }

  const playbooksMap = new Map<string, any>();
  const rawPlaybooks = remoteInfo.playbooksDetail || remoteInfo.playbooks || [];
  for (const pb of rawPlaybooks) {
    if (typeof pb === "string") {
      playbooksMap.set(pb, { id: pb });
    } else if (pb && typeof pb === "object") {
      playbooksMap.set(pb.id, { id: pb.id, description: pb.description });
    }
  }

  return {
    id: remoteInfo.id,
    name: remoteInfo.name || remoteInfo.id,
    version: remoteInfo.version || "unknown",
    description: remoteInfo.description,
    projectRoot: remoteInfo.path || remoteInfo.projectRoot || "",
    actionsDir: "remote",
    playbooksDir: "remote",
    actionsCount: actionsMap.size,
    playbooksCount: playbooksMap.size,
    actions: Array.from(actionsMap.keys()),
    playbooks: Array.from(playbooksMap.keys()),
    configDeclared: Object.keys(remoteInfo.configDeclared || {}),
    configDef: remoteInfo.configDeclared,
    actionsMap,
    playbooksMap,
  };
}

/**
 * 渲染工程详情输出（机器模式输出视图转换结果，人类模式渲染详情）。
 */
function renderProjectDetailOutput(
  detail: ProjectDetailInfo,
  options: { json?: boolean; context?: CliContext }
): void {
  renderResult(projectDetailToJson(detail), {
    json: options.json,
    humanFormatter: () => renderProjectDetail(detail),
    context: options.context,
  });
}

/**
 * 渲染远端目标信息：机器态透传、树状图 / 包详情 / 聚合列表三路人类态渲染。
 */
async function renderRemoteInfo(
  remoteInfo: any,
  options: {
    tree?: boolean;
    json?: boolean;
    isMachine: boolean;
    context?: CliContext;
  }
): Promise<void> {
  if (options.isMachine) {
    renderResult(remoteInfo, { json: options.json, context: options.context });
    return;
  }

  if (remoteInfo.type === "tree" || (options.tree && remoteInfo.workspaces)) {
    renderResult(remoteInfo, {
      humanFormatter: () => renderRegistryTree(remoteInfo),
      context: options.context,
    });
    return;
  }

  if (remoteInfo.type === "package_detail" || (remoteInfo.id && !remoteInfo.packages)) {
    const detail = remoteInfoToDetail(remoteInfo);
    renderResult(detail, {
      humanFormatter: () => renderProjectDetail(detail),
      context: options.context,
    });
    return;
  }

  const packages = remoteInfo.packages || remoteInfo.linkedPackages || [];
  renderResult(packages, {
    humanFormatter: () => renderAggregatedPackages(packages),
    context: options.context,
  });
}

/**
 * 渲染本地无意图场景：当前工程详情 / 空链接提示 / 聚合列表三路。
 */
async function renderLocalNoIntent(
  currentRoot: string | undefined,
  aggregated: AggregatedPackage[],
  outOpts: { json?: boolean; context?: CliContext }
): Promise<void> {
  if (currentRoot) {
    const detail = await getProjectDetailInfo(currentRoot);
    renderProjectDetailOutput(detail, outOpts);
    return;
  }

  if (aggregated.length === 0) {
    renderResult(
      { linkedPackages: [] },
      {
        ...outOpts,
        humanFormatter: () =>
          `${NO_PROJECT_NO_LINKED_MESSAGE}\nRun 'ad link' inside an Action package to register it.`,
      }
    );
    return;
  }

  const infoHints = [
    "Tip: Run 'ad info <package-id>' to view detailed package configuration and schema.",
  ];
  renderResult(
    { linkedPackages: aggregated, hints: infoHints },
    {
      ...outOpts,
      humanFormatter: () => renderAggregatedPackages(aggregated),
    }
  );
}

/**
 * 渲染意图过滤结果：无匹配 / 回退 / 机器态列表 / 单匹配详情 / 多匹配列表五路。
 */
async function renderIntentFilterResult(
  aggregated: AggregatedPackage[],
  effectiveIntent: string,
  filterRes: { items: AggregatedPackage[]; matchedCount: number; isFallback: boolean },
  shouldFallback: boolean,
  isMachine: boolean,
  outOpts: { json?: boolean; context?: CliContext }
): Promise<void> {
  const infoHints = [
    "Tip: Run 'ad info <package-id>' to view detailed package configuration and schema.",
  ];

  // 无匹配项
  if (filterRes.matchedCount === 0) {
    if (!filterRes.isFallback) {
      if (isMachine) {
        renderResult(
          { linkedPackages: [], matchedCount: 0, isFallback: false, hints: infoHints },
          outOpts
        );
        return;
      }
      throw new ExecutionError(`No packages matched intent '${effectiveIntent}'`);
    }

    // 回退模式：展示全部包并附带提示
    if (isMachine) {
      renderResult(
        { linkedPackages: filterRes.items, isFallback: true, matchedCount: 0, hints: infoHints },
        outOpts
      );
      return;
    }

    renderResult(
      { linkedPackages: filterRes.items, isFallback: true, matchedCount: 0 },
      {
        ...outOpts,
        humanFormatter: () =>
          `(No linked packages matched intent '${effectiveIntent}', showing all packages)\n\n` +
          renderAggregatedPackages(filterRes.items),
      }
    );
    return;
  }

  // 机器模式下搜索：稳定返回列表结构，不因为 matchedCount === 1 突变为详情
  if (isMachine) {
    renderResult(
      { linkedPackages: filterRes.items, matchedCount: filterRes.matchedCount, isFallback: false, hints: infoHints },
      outOpts
    );
    return;
  }

  // 人类终端交互：精确匹配单个包展开详情
  if (filterRes.matchedCount === 1) {
    const matchedPkg = filterRes.items[0];
    const upstreamEntry = resolveUpstreamPackageEntry(matchedPkg.id, outOpts.context?.customHome);
    const detail = upstreamEntry
      ? getUpstreamPackageDetailInfo(upstreamEntry, outOpts.context?.customHome)
      : await getProjectDetailInfo(matchedPkg.path);
    renderProjectDetailOutput(detail, outOpts);
    return;
  }

  // 匹配多个包：输出摘要列表
  renderResult(
    { linkedPackages: filterRes.items },
    {
      ...outOpts,
      humanFormatter: () =>
        renderAggregatedPackages(filterRes.items, {
          header: `ActionDock Linked Packages (${filterRes.matchedCount} matches for '${effectiveIntent}'):\n`,
          showTip: true,
        }),
    }
  );
}

/**
 * 注册 info 命令。
 *
 * @param program Commander 实例
 * @param context 命令行上下文
 */
export function registerInfoCommand(program: Command, context?: CliContext): void {
  const cmd = program
    .command("info [patterns...]")
    .description("Display information about current project, linked package, or remote target")
    .option("-i, --intent <pattern>", "Regex or fuzzy intent filter; falls back to full list when no match")
    .option("-P, --package <id>", "Target package ID or path")
    .option("--tree", "Display packages in hierarchical tree view grouped by workspace");

  applyTargetOptions(cmd)
    .option("--fallback", "Enable fallback to full list when no items match intent")
    .option("--no-fallback", "Disable fallback to full list when no items match intent")
    .option("--json", "Output information as JSON")
    .option("--data-dir <path>", "Custom database storage directory")
    .action(async (patterns: string[] = [], rawOptions: any, cmd: any) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      const effectiveIntent = resolveIntent(options.intent, patterns);
      const { isMachine, shouldFallback } = resolveFallbackStrategy(options);

      const outOpts = { json: options.json, context };

      // 远端服务目标分支
      const target = resolveTargetFromOptions(options, context);

      if (target.type === "remote") {
        const remoteInfo = await fetchRemoteInfo(
          target.serverUrl!,
          target.token,
          {
            intent: effectiveIntent,
            package: options.package,
            tree: Boolean(options.tree),
            allowInsecureHttp: Boolean(options.allowInsecureHttp),
            insecure: target.insecure,
          }
        );
        await renderRemoteInfo(remoteInfo, {
          tree: Boolean(options.tree),
          json: options.json,
          isMachine,
          context,
        });
        return;
      }

      // 本地注册表树状图分支
      if (options.tree) {
        const status = getRegistryStatus(context?.customHome);
        renderResult(status, {
          json: options.json,
          humanFormatter: () => renderRegistryTree(status),
          context,
        });
        return;
      }

      // 显式指定 Package 参数分支（支持磁盘包与 mcp.<name> 外部上游虚拟包）
      if (options.package) {
        const directRoot = resolvePackageRoot(options.package, undefined, context?.customHome);
        if (directRoot) {
          const detail = await getProjectDetailInfo(directRoot);
          renderProjectDetailOutput(detail, outOpts);
          return;
        }
        const upstreamEntry = resolveUpstreamPackageEntry(options.package, context?.customHome);
        if (upstreamEntry) {
          const detail = getUpstreamPackageDetailInfo(upstreamEntry, context?.customHome);
          renderProjectDetailOutput(detail, outOpts);
          return;
        }
        throw packageNotFoundError(options.package);
      }

      // 扫描本地候选包（当前工程根目录 + 全局已链接包）
      const { currentRoot, aggregated } = scanLocalAggregatedPackages(context);

      // 无关键字过滤场景
      if (!effectiveIntent) {
        await renderLocalNoIntent(currentRoot ?? undefined, aggregated, outOpts);
        return;
      }

      // 有关键字过滤场景：单一位置参数且非显式 --intent 时优先尝试包寻址
      if (patterns.length === 1 && !options.intent) {
        const directRoot = resolvePackageRoot(patterns[0], undefined, context?.customHome);
        if (directRoot) {
          const detail = await getProjectDetailInfo(directRoot);
          renderProjectDetailOutput(detail, outOpts);
          return;
        }
        const upstreamEntry = resolveUpstreamPackageEntry(patterns[0], context?.customHome);
        if (upstreamEntry) {
          const detail = getUpstreamPackageDetailInfo(upstreamEntry, context?.customHome);
          renderProjectDetailOutput(detail, outOpts);
          return;
        }
      }

      if (aggregated.length === 0) {
        if (isMachine) {
          const infoHints = [
            "Tip: Run 'ad info <package-id>' to view detailed package configuration and schema.",
          ];
          renderResult(
            { linkedPackages: [], matchedCount: 0, isFallback: false, hints: infoHints },
            outOpts
          );
          return;
        }
        throw new ExecutionError(
          `No ActionDock project or linked packages available to match '${effectiveIntent}'`
        );
      }

      const filterRes = filterWithFallbackInfo(
        aggregated,
        effectiveIntent,
        [
          (p: AggregatedPackage) => p.id,
          (p: AggregatedPackage) => p.name,
          (p: AggregatedPackage) => p.description,
          (p: AggregatedPackage) => p.path,
          (p: AggregatedPackage) => p.actions,
          (p: AggregatedPackage) => p.playbooks,
        ],
        shouldFallback
      );

      await renderIntentFilterResult(aggregated, effectiveIntent, filterRes, shouldFallback, isMachine, outOpts);
    });
}
