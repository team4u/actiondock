import {
  loadPlaybooks,
  filterWithFallbackInfo,
} from "@actiondock/core/project";
import {
  fetchRemotePlaybooks,
} from "@actiondock/core/profile";
import { loadProjectConfig } from "@actiondock/core";
import {
  listLinkedPackages,
} from "@actiondock/core/registry";
import { collectLinkedPackageSummaries } from "../../services/linked-packages";
import { Command } from "commander";
import {
  NO_PROJECT_NO_LINKED_MESSAGE,
} from "../../errors";
import {
  renderPlaybookList,
  renderResult,
} from "../../renderer";
import type { CliContext } from "../../types";
import {
  applyTargetOptions,
  getEffectiveOptions,
  remoteTargetSuffix,
  requirePackageRoot,
  resolveFallbackStrategy,
  resolveIntent,
  resolveLocalPackageRoot,
  resolveTargetFromOptions,
} from "../../utils";

/**
 * 注册 playbook list 子命令：列出工程内或链接包中的 Playbook。
 *
 * 三分支目标：远端服务、本地工程、链接包聚合；intent 过滤失败可按
 * fallback 策略回退全量清单。
 *
 * @param pbCmd playbook 父命令节点
 * @param context 命令行上下文
 */
export function registerPlaybookListCommand(pbCmd: Command, context?: CliContext): void {
  applyTargetOptions(
    pbCmd
      .command("list [patterns...]")
      .description("List playbooks in current project or linked packages")
      .option("-i, --intent <pattern>", "Regex or fuzzy intent filter; falls back to full list when no match")
      .option("-P, --package <id>", "Target package ID or path")
  )
    .option("--fallback", "Enable fallback to full list when no items match intent")
    .option("--no-fallback", "Disable fallback to full list when no items match intent")
    .option("--json", "Output as JSON")
    .action(async (patterns: string[] = [], rawOptions: any, cmd: any) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      const effectiveIntent = resolveIntent(options.intent, patterns);
      const { shouldFallback, isMachine } = resolveFallbackStrategy(options);

      const hints = [
        "Tip: Run 'ad playbook show <id>' to inspect procedure steps before execution.",
      ];

      // 1. 远端服务分支
      const target = resolveTargetFromOptions(options, context);

      if (target.type === "remote") {
        const remotePbs = await fetchRemotePlaybooks(target.serverUrl!, target.token, {
          intent: effectiveIntent,
          package: options.package,
          allowInsecureHttp: Boolean(options.allowInsecureHttp),
          insecure: target.insecure,
        });

        if (isMachine) {
          renderResult(
            { items: remotePbs, hints },
            { json: options.json, context }
          );
          return;
        }

        renderResult(remotePbs, {
          json: options.json,
          humanFormatter: () =>
            renderPlaybookList(
              remotePbs,
              `Playbooks ${remoteTargetSuffix(target)}`,
              false,
              effectiveIntent
            ),
          context,
        });
        return;
      }

      // 2. 本地工程模式
      const targetRoot = options.package
        ? requirePackageRoot(options.package).root
        : resolveLocalPackageRoot();

      if (targetRoot) {
        const config = loadProjectConfig(targetRoot);
        const playbooks = loadPlaybooks(targetRoot, config.playbooksDir);
        const rawList = Array.from(playbooks.values()).map((pb) => ({
          id: pb.id,
          description: pb.description,
          packageId: config.id,
        }));

        const filterRes = filterWithFallbackInfo(
          rawList,
          effectiveIntent,
          [(p) => p.id, (p) => p.description],
          shouldFallback
        );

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

        renderResult(filterRes.items, {
          json: options.json,
          humanFormatter: () =>
            renderPlaybookList(
              filterRes.items,
              `Playbooks in ${config.id} (${targetRoot})`,
              filterRes.isFallback,
              effectiveIntent
            ),
          context,
        });
        return;
      }

      // 3. 扫描所有已链接的外部包
      const linkedList = listLinkedPackages(context?.customHome);
      if (linkedList.length === 0) {
        if (isMachine) {
          renderResult(
            { packages: [], hints },
            { json: options.json, context }
          );
          return;
        }
        renderResult(
          [],
          {
            json: options.json,
            humanFormatter: () => NO_PROJECT_NO_LINKED_MESSAGE,
            context,
          }
        );
        return;
      }

      const aggregated = await collectLinkedPackageSummaries(context, ({ entry, config }) => ({
        packageId: entry.id,
        packageName: entry.name,
        path: entry.path,
        playbooks: Array.from(loadPlaybooks(entry.path, config.playbooksDir).values()).map(
          (p) => ({ id: p.id, description: p.description })
        ),
      }));

      let filteredPackages: typeof aggregated = [];
      let isFallback = false;
      if (!effectiveIntent) {
        filteredPackages = aggregated;
      } else {
        for (const pkg of aggregated) {
          const pkgMatches =
            filterWithFallbackInfo(
              [pkg],
              effectiveIntent,
              [(p) => p.packageId, (p) => p.packageName, (p) => p.path],
              false
            ).matchedCount > 0;

          if (pkgMatches) {
            filteredPackages.push(pkg);
          } else {
            const matchedPbs = filterWithFallbackInfo(
              pkg.playbooks,
              effectiveIntent,
              [(p) => p.id, (p) => p.description],
              false
            ).items;

            if (matchedPbs.length > 0) {
              filteredPackages.push({
                ...pkg,
                playbooks: matchedPbs,
              });
            }
          }
        }

        if (filteredPackages.length === 0 && shouldFallback) {
          filteredPackages = aggregated;
          isFallback = true;
        }
      }

      if (isMachine) {
        if (isFallback) {
          renderResult(
            { packages: filteredPackages, isFallback: true, matchedCount: 0, hints },
            { json: options.json, context }
          );
          return;
        }

        renderResult(
          { packages: filteredPackages, hints },
          { json: options.json, context }
        );
        return;
      }

      renderResult(filteredPackages, {
        json: options.json,
        humanFormatter: () => {
          const lines: string[] = ["Linked Playbooks:\n"];
          for (const pkg of filteredPackages) {
            lines.push(`- Package: ${pkg.packageId} (${pkg.path})`);
            for (const pb of pkg.playbooks) {
              lines.push(`    - ${pb.id.padEnd(26)} ${pb.description || ""}`);
            }
          }
          lines.push("\nTip: Run 'ad playbook show <id>' to inspect procedure steps before execution.");
          return lines.join("\n");
        },
        context,
      });
    });
}
