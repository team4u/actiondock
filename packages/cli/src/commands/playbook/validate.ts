import {
  loadActions,
  loadManifest,
  loadPlaybooks,
  type PlaybookDefinition,
} from "@actiondock/core/project";
import {
  DefaultActionCatalog,
  PackageGraphBuilder,
  resolveAction,
  resolvePlaybook,
} from "@actiondock/core/graph";
import { loadProjectConfig } from "@actiondock/core";
import {
  listLinkedPackages,
} from "@actiondock/core/registry";
import { collectLinkedPackageSummaries } from "../../services/linked-packages";
import { Command } from "commander";
import {
  ArgumentError,
  NO_PROJECT_NO_LINKED_MESSAGE,
} from "../../errors";
import {
  renderResult,
} from "../../renderer";
import type { CliContext } from "../../types";
import {
  getEffectiveOptions,
  requirePackageRoot,
  resolveLocalPackageRoot,
} from "../../utils";

/**
 * playbook validate 校验目标：包根目录、包标识与待校验 Playbook 集合。
 */
interface ValidateTarget {
  root: string;
  packageId: string;
  playbooks: PlaybookDefinition[];
}

function buildSharedGraph(customHome?: string) {
  const graph = new PackageGraphBuilder({
    root: resolveLocalPackageRoot() || undefined,
    customHome,
    allowDevLinks: true,
  }).buildSync();
  return { graph, catalog: new DefaultActionCatalog(graph) };
}

type SharedGraphContext = ReturnType<typeof buildSharedGraph>;

function missingActionHint(actRef: string): string {
  return `Hint: Action '${actRef}' not found. Run 'ad action create ${actRef}' to create local action, or 'ad add <pkg>' to install external dependency.`;
}

/**
 * 收集 validate 校验目标（三分支：本地工程、显式 ID 图解析、链接包聚合）。
 */
async function collectValidateTargets(
  id: string | undefined,
  options: any,
  getSharedGraph: () => SharedGraphContext,
  context?: CliContext
): Promise<ValidateTarget[]> {
  const root = options.package
    ? requirePackageRoot(options.package).root
    : resolveLocalPackageRoot();

  if (root) {
    const config = loadProjectConfig(root);
    const playbooks = loadPlaybooks(root, config.playbooksDir);
    if (id) {
      const pb = playbooks.get(id);
      if (!pb) {
        throw new ArgumentError(`Playbook '${id}' not found in package '${config.id}'`);
      }
      return [{ root, packageId: config.id, playbooks: [pb] }];
    }
    return [{ root, packageId: config.id, playbooks: Array.from(playbooks.values()) }];
  }

  if (id) {
    try {
      const resolved = resolvePlaybook(id, { graph: getSharedGraph().graph });
      return [{ root: resolved.projectRoot, packageId: resolved.packageId, playbooks: [resolved.playbook] }];
    } catch (err: any) {
      if (err?.code === "PACKAGE_ID_CONFLICT") throw err;
      throw new ArgumentError(err.message);
    }
  }

  if (listLinkedPackages(context?.customHome).length === 0) {
    throw new ArgumentError(`${NO_PROJECT_NO_LINKED_MESSAGE} Please run 'ad link' inside a package first.`);
  }
  return collectLinkedPackageSummaries(context, ({ entry, config }) => ({
    root: entry.path,
    packageId: entry.id,
    playbooks: Array.from(loadPlaybooks(entry.path, config.playbooksDir).values()),
  }));
}

/**
 * 校验单个 Playbook 的格式与动作引用
 * （包内动作查 manifest/actions，跨包动作走共享图目录解析）。
 */
function validateSinglePlaybook(
  target: ValidateTarget,
  pb: PlaybookDefinition,
  targetCtx: SharedGraphContext & {
    manifest: ReturnType<typeof loadManifest>;
    actions: Awaited<ReturnType<typeof loadActions>>;
  }
): { id: string; packageId: string; valid: boolean; warnings: string[]; errors: string[] } {
  const warnings: string[] = [];
  const errors: string[] = [];

  if (!pb.id) errors.push("Missing id in playbook");
  if (!pb.description) warnings.push("Missing description in actiondock.json");

  if (pb.actions && Array.isArray(pb.actions)) {
    for (const actRef of pb.actions) {
      if (actRef.includes("/")) {
        try {
          resolveAction(actRef, {
            graph: targetCtx.graph,
            catalog: targetCtx.catalog,
            caller: target.packageId,
          });
        } catch (e: any) {
          errors.push(`Referenced cross-package action '${actRef}' not resolvable: ${e.message}. ${missingActionHint(actRef)}`);
        }
      } else if (!targetCtx.actions.has(actRef) && !targetCtx.manifest?.actions?.[actRef]) {
        errors.push(`Referenced action '${actRef}' not found in project actions. ${missingActionHint(actRef)}`);
      }
    }
  }

  return { id: pb.id, packageId: target.packageId, valid: errors.length === 0, warnings, errors };
}

/**
 * 注册 playbook validate 子命令：校验 Playbook 格式与动作引用。
 *
 * @param pbCmd playbook 父命令节点
 * @param context 命令行上下文
 */
export function registerPlaybookValidateCommand(pbCmd: Command, context?: CliContext): void {
  pbCmd
    .command("validate [id]")
    .description("Validate playbook format and action references (in current project or linked packages)")
    .option("-P, --package <id>", "Target package ID or path")
    .option("--json", "Output as JSON")
    .action(async (id: string | undefined, rawOptions: any, cmd: any) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      let cachedGraph: SharedGraphContext | undefined;
      const getSharedGraph = () => (cachedGraph ??= buildSharedGraph(context?.customHome));

      const targets = await collectValidateTargets(id, options, getSharedGraph, context);
      const results: Array<{ id: string; packageId: string; valid: boolean; warnings: string[]; errors: string[] }> = [];
      if (targets.length > 0) {
        const shared = getSharedGraph();
        for (const target of targets) {
          const config = loadProjectConfig(target.root);
          const targetCtx = {
            ...shared,
            manifest: loadManifest(target.root),
            actions: await loadActions(target.root, config.actionsDir),
          };
          for (const pb of target.playbooks) {
            results.push(validateSinglePlaybook(target, pb, targetCtx));
          }
        }
      }

      const allValid = results.every((r) => r.valid);

      renderResult(
        { valid: allValid, results },
        {
          json: options.json,
          humanFormatter: () => {
            const lines: string[] = [];
            for (const r of results) {
              const tag = r.valid ? "[OK]" : "[FAIL]";
              lines.push(`${tag} ${r.packageId}/${r.id}: ${r.valid ? "Valid" : "Invalid"}`);
              for (const e of r.errors) {
                lines.push(`    Error: ${e}`);
              }
              for (const w of r.warnings) {
                lines.push(`    Warning: ${w}`);
              }
            }
            return lines.join("\n");
          },
          context,
        }
      );

      if (!allValid) {
        process.exitCode = 1;
        return;
      }
    });
}
