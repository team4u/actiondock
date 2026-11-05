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

/**
 * 单个校验目标的预载上下文：包配置、清单与动作集合。
 */
interface TargetContext {
  manifest: ReturnType<typeof loadManifest>;
  actions: Awaited<ReturnType<typeof loadActions>>;
  graph: ReturnType<PackageGraphBuilder["buildSync"]>;
  catalog: DefaultActionCatalog;
}

/**
 * 收集 validate 校验目标（三分支：本地工程、显式 ID 图解析、链接包聚合）。
 */
async function collectValidateTargets(
  id: string | undefined,
  options: any,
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
    let resolved;
    try {
      const graph = new PackageGraphBuilder({
        root: resolveLocalPackageRoot() || undefined,
        customHome: context?.customHome,
        allowDevLinks: true,
      }).buildSync();
      resolved = resolvePlaybook(id, { graph });
    } catch (err: any) {
      if (err?.code === "PACKAGE_ID_CONFLICT") {
        throw err;
      }
      throw new ArgumentError(err.message);
    }
    return [
      {
        root: resolved.projectRoot,
        packageId: resolved.packageId,
        playbooks: [resolved.playbook],
      },
    ];
  }

  const linkedList = listLinkedPackages(context?.customHome);
  if (linkedList.length === 0) {
    throw new ArgumentError(`${NO_PROJECT_NO_LINKED_MESSAGE} Please run 'ad link' inside a package first.`);
  }
  return collectLinkedPackageSummaries(context, ({ entry, config }) => ({
    root: entry.path,
    packageId: entry.id,
    playbooks: Array.from(loadPlaybooks(entry.path, config.playbooksDir).values()),
  }));
}

/**
 * 预载单个校验目标的清单、动作集合与共享图目录。
 */
async function loadTargetContext(
  target: ValidateTarget,
  context?: CliContext
): Promise<TargetContext> {
  const config = loadProjectConfig(target.root);
  const manifest = loadManifest(target.root);
  const actions = await loadActions(target.root, config.actionsDir);
  const graph = new PackageGraphBuilder({
    root: resolveLocalPackageRoot() || undefined,
    customHome: context?.customHome,
    allowDevLinks: true,
  }).buildSync();
  return { manifest, actions, graph, catalog: new DefaultActionCatalog(graph) };
}

/**
 * 校验单个 Playbook 的格式与动作引用
 * （包内动作查 manifest/actions，跨包动作走共享图目录解析）。
 */
function validateSinglePlaybook(
  target: ValidateTarget,
  pb: PlaybookDefinition,
  targetCtx: TargetContext
): { id: string; packageId: string; valid: boolean; warnings: string[]; errors: string[] } {
  const warnings: string[] = [];
  const errors: string[] = [];

  if (!pb.id) {
    errors.push("Missing id in playbook");
  }
  if (!pb.description) {
    warnings.push("Missing description in actiondock.json");
  }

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
          errors.push(`Referenced cross-package action '${actRef}' not resolvable: ${e.message}. Hint: Action '${actRef}' not found. Run 'ad action create ${actRef}' to create local action, or 'ad add <pkg>' to install external dependency.`);
        }
      } else {
        const foundInActions = targetCtx.actions.has(actRef);
        const foundInManifest = Boolean(targetCtx.manifest?.actions?.[actRef]);
        if (!foundInActions && !foundInManifest) {
          errors.push(`Referenced action '${actRef}' not found in project actions. Hint: Action '${actRef}' not found. Run 'ad action create ${actRef}' to create local action, or 'ad add <pkg>' to install external dependency.`);
        }
      }
    }
  }

  return {
    id: pb.id,
    packageId: target.packageId,
    valid: errors.length === 0,
    warnings,
    errors,
  };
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

      const targets = await collectValidateTargets(id, options, context);

      const results: Array<{ id: string; packageId: string; valid: boolean; warnings: string[]; errors: string[] }> = [];
      for (const target of targets) {
        const targetCtx = await loadTargetContext(target, context);
        for (const pb of target.playbooks) {
          results.push(validateSinglePlaybook(target, pb, targetCtx));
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
