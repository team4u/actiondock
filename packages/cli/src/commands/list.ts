import { Command } from "commander";
import {
  filterWithFallbackInfo,
} from "@actiondock/core/project";
import { packageNotFoundError } from "../errors";
import { renderActionList, renderResult } from "../renderer";
import type { CliContext } from "../types";
import {
  applyTargetOptions,
  getEffectiveOptions,
  remoteTargetSuffix,
  resolveFallbackStrategy,
  resolveIntent,
  resolveLocalPackageRoot,
  resolveUpstreamPackageEntry,
  withService,
} from "../utils";

/**
 * 挂载 list 子命令至指定 Commander 节点。
 * 
 * @param parent 目标 Commander 命令节点
 * @param context 命令行上下文
 */
export function attachListCommand(parent: Command, context?: CliContext): Command {
  const cmd = parent
    .command("list [patterns...]")
    .description("List actions in current project, linked packages, or remote profile")
    .option("-i, --intent <pattern>", "Regex or fuzzy intent filter; falls back to full list when no match")
    .option("-P, --package <id>", "Target package ID or path");

  return applyTargetOptions(cmd)
    .option("--fallback", "Enable fallback to full list when no items match intent")
    .option("--no-fallback", "Disable fallback to full list when no items match intent")
    .option("--json", "Output as JSON")
    .option("--data-dir <path>", "Custom database storage directory")
    .action(async (patterns: string[] = [], rawOptions: any, cmd: any) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      const effectiveIntent = resolveIntent(options.intent, patterns);
      const { isMachine, shouldFallback } = resolveFallbackStrategy(options);

      // 目标拓扑解析（仅 local 分支需要包寻址；支持磁盘包与 mcp.<name> 外部上游虚拟包）
      const targetPackageRoot = resolveLocalPackageRoot(options.package, context?.customHome);
      const upstreamEntry =
        options.package && !targetPackageRoot
          ? resolveUpstreamPackageEntry(options.package, context?.customHome)
          : undefined;
      if (options.package && !targetPackageRoot && !upstreamEntry) {
        throw packageNotFoundError(options.package);
      }

      // 通过 Service 门面统一获取 Action 列表
      await withService(
        options,
        context,
        async (service, resolved) => {
          let rawSummaries = await service.discovery.listActions();

          // 若指定了目标包但本地未过滤，则按包归属精确过滤：
          // 仅保留全限定名命中目标包前缀、或 packageId 归属目标包的条目；
          // 无法归属到目标包的无前缀短 id 条目不放行，避免他包短 id 混入
          if (options.package && !options.profile && !options.server) {
            const targetPkg = options.package;
            rawSummaries = rawSummaries.filter((s) => {
              if ((s as any).packageId) {
                return (
                  (s as any).packageId === targetPkg ||
                  s.id === targetPkg ||
                  s.id.startsWith(`${targetPkg}/`)
                );
              }
              // 无 packageId 归属信息的条目：仅全限定名前缀命中时放行
              return s.id === targetPkg || s.id.startsWith(`${targetPkg}/`);
            });
          }

          const rawList = rawSummaries.map((s) => {
            let id = s.id;
            if (targetPackageRoot || options.package) {
              const pkgId = (s as any).packageId || options.package;
              if (pkgId && id.startsWith(`${pkgId}/`)) {
                id = id.slice(pkgId.length + 1);
              } else if (targetPackageRoot && id.includes("/")) {
                id = id.slice(id.indexOf("/") + 1);
              }
            }
            return {
              id,
              description: s.description || "",
            };
          });

          const filterRes = filterWithFallbackInfo(
            rawList,
            effectiveIntent,
            [(a) => a.id, (a) => a.description],
            shouldFallback
          );

          const hints = [
            "Tip: For composite or multi-step tasks, check 'ad playbook list' for standard operating procedures.",
          ];

          if (isMachine) {
            if (filterRes.isFallback) {
              renderResult(
                { items: filterRes.items, isFallback: true, matchedCount: 0, hints },
                { json: options.json, context }
              );
              return;
            }

            renderResult(
              {
                items: filterRes.items,
                ...(filterRes.matchedCount !== undefined ? { matchedCount: filterRes.matchedCount } : {}),
                hints,
              },
              { json: options.json, context }
            );
            return;
          }

          const title =
            resolved.type === "remote"
              ? `Actions ${remoteTargetSuffix(resolved)}`
              : targetPackageRoot || upstreamEntry
              ? `Actions in ${options.package || "current project"}`
              : "Available Actions";

          renderResult(filterRes.items, {
            json: options.json,
            humanFormatter: () =>
              renderActionList(
                filterRes.items,
                title,
                filterRes.isFallback,
                effectiveIntent
              ),
            context,
          });
        },
        { localRoot: targetPackageRoot || undefined, scanLinkedPackages: true }
      );
    });
}

/**
 * 注册顶层统一 list 命令：列出当前工程、已链接包或远端服务中的可用 Action。
 * 
 * @param program Commander 根程序对象
 * @param context 命令行上下文
 */
export function registerListCommand(program: Command, context?: CliContext): void {
  attachListCommand(program, context);
}
