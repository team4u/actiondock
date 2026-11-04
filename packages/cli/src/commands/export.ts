import { existsSync, mkdirSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import {
  discoverProjects,
  listLinkedPackages,
  resolvePackageRoot,
} from "@actiondock/core/registry";
import {
  findProjectRoot,
  loadProjectConfig,
} from "@actiondock/core";
import { Command } from "commander";
import { ExecutionError, notInProjectError, packageNotFoundError, wrapAsExecutionError } from "../errors";
import { renderResult, writeStdout } from "../renderer";
import type { CliContext } from "../types";
import { getEffectiveOptions, parseListOption } from "../utils";

/** skill 导出选项视图：根解析与导出执行阶段函数共用的归一化选项。 */
interface SkillExportCliOptions {
  all?: boolean;
  workspace?: boolean;
  package?: string[];
  bundle?: boolean | string;
  out?: string;
  archive?: boolean;
  playbook?: string[];
  actions?: string[];
  skillMd?: string;
  customMd?: string;
  skillMdOnly?: boolean;
  vendorDeps?: boolean;
  allowInstallScripts?: boolean;
  requireReproducible?: boolean;
  bundleDeps?: boolean;
  standalone?: boolean;
  json?: boolean;
}

/**
 * 解析导出根目录集合：all / workspace / 显式 package / 当前工程四路各带独立错误分支。
 */
function resolveExportRoots(options: SkillExportCliOptions): string[] {
  const roots: string[] = [];

  if (options.all) {
    const linked = listLinkedPackages();
    const linkedRoots = linked.map((p) => p.path).filter((p) => existsSync(p));
    if (linkedRoots.length === 0) {
      throw new ExecutionError("No linked packages found in global registry.");
    }
    return linkedRoots;
  }

  if (options.workspace) {
    const cwd = process.cwd();
    const discovered = discoverProjects(cwd);
    const wsRoots = discovered.length > 0 ? discovered : (findProjectRoot(cwd) ? [findProjectRoot(cwd)!] : []);
    if (wsRoots.length === 0) {
      throw new ExecutionError(
        `No ActionDock packages found in workspace '${cwd}'.\nMake sure child directories contain actiondock.json.`
      );
    }
    return wsRoots;
  }

  if (options.package && options.package.length > 0) {
    for (const pkgIdOrPath of options.package) {
      const root = resolvePackageRoot(pkgIdOrPath);
      if (!root) {
        throw packageNotFoundError(pkgIdOrPath);
      }
      if (!roots.includes(root)) {
        roots.push(root);
      }
    }
    return roots;
  }

  const root = findProjectRoot();
  if (root) {
    return [root];
  }
  throw notInProjectError(
    "Please specify -P, --package <id>, --workspace, --all, or cd into a project directory."
  );
}

/** 渲染复合套件导出结果。 */
function renderCompositeResult(result: any, isMachine: boolean, context?: CliContext): void {
  renderResult(result, {
    json: isMachine,
    humanFormatter: () => {
      const lines: string[] = [];
      lines.push(`[OK] Successfully exported Composite Skill: ${result.bundleName}`);
      lines.push(`  Packages:   ${result.packagesCount}`);
      lines.push(`  Actions:    ${result.actionsCount}`);
      lines.push(`  Playbooks:   ${result.playbooksCount}`);
      lines.push(`  Skill Dir:  ${result.skillDir}`);
      if (result.skillMdFile) {
        lines.push(`  SKILL.md:   Regenerated ${result.skillMdFile}`);
      }
      if (result.usedExistingSkillMd) {
        lines.push(`  SKILL.md:   Reused existing file from ${result.usedExistingSkillMd}`);
      }
      if (result.archivePath) {
        lines.push(`  Archive:    ${result.archivePath}`);
      }
      return lines.join("\n");
    },
    context,
  });
}

/** 渲染单包导出结果。 */
function renderSingleResult(result: any, isMachine: boolean, context?: CliContext): void {
  renderResult(result, {
    json: isMachine,
    humanFormatter: () => {
      const lines: string[] = [];
      lines.push(`[OK] Successfully exported ${result.mode === "node" ? "Node Directory" : "Source"} Skill: ${result.packageId} (v${result.version})`);
      lines.push(`  Mode:       ${result.mode}`);
      lines.push(`  Actions:    ${result.actionsCount}`);
      lines.push(`  Playbooks:  ${result.playbooksCount}`);
      lines.push(`  Skill Dir:  ${result.skillDir}`);
      if (result.usedExistingSkillMd) {
        lines.push(`  SKILL.md:   Reused existing file from ${result.usedExistingSkillMd}`);
      }
      if (result.archivePath) {
        lines.push(`  Archive:    ${result.archivePath}`);
      }
      return lines.join("\n");
    },
    context,
  });
}

/** 渲染批量导出结果。 */
function renderBatchResult(batchRes: any, isMachine: boolean, context?: CliContext): void {
  renderResult(batchRes, {
    json: isMachine,
    humanFormatter: () => {
      const lines: string[] = [];
      lines.push(`[OK] Successfully batch exported ${batchRes.results.length} Skill packages to: ${batchRes.outDir}`);
      for (const res of batchRes.results) {
        lines.push(`  - ${res.packageId} (v${res.version}): ${res.actionsCount} actions, ${res.playbooksCount} playbooks -> ${res.skillDir}`);
      }
      lines.push(`  Total Actions:   ${batchRes.totalActions}`);
      lines.push(`  Total Playbooks: ${batchRes.totalPlaybooks}`);
      return lines.join("\n");
    },
    context,
  });
}

/**
 * 执行导出主流程（根集合已解析）：复合套件 / 批量多包 / 单包三路分发与结果渲染。
 */
async function runSkillExport(
  roots: string[],
  options: SkillExportCliOptions,
  mode: "source" | "node",
  context?: CliContext
): Promise<void> {
  const isMachine = Boolean(options.json);

  const { allocatePackageDirName, exportCompositeSkill, exportSkill } = await import("@actiondock/builder");
  if (options.bundle !== undefined) {
    const bundleName =
      typeof options.bundle === "string" && options.bundle.trim()
        ? options.bundle.trim()
        : basename(process.cwd());
    if (!isMachine) {
      writeStdout(`Exporting composite Skill bundle '${bundleName}' (${roots.length} package${roots.length > 1 ? "s" : ""})...`);
    }
    const result = await exportCompositeSkill({
      bundleName,
      projectRoots: roots,
      outDir: options.out,
      archive: options.archive,
      workspaceRoot: options.workspace ? process.cwd() : undefined,
      skillMdPath: options.skillMd,
      customMdPath: options.customMd,
      skillMdOnly: options.skillMdOnly,
      bundleDeps: Boolean(options.bundleDeps),
      standalone: Boolean(options.standalone),
    });
    renderCompositeResult(result, isMachine, context);
    return;
  }

  if (roots.length > 1) {
    if (!isMachine) {
      writeStdout(`Batch exporting ${roots.length} Skill packages...`);
    }
    const baseOutDir = resolve(options.out || join(process.cwd(), "dist", "skills"));
    mkdirSync(baseOutDir, { recursive: true });

    const usedDirNames = new Set<string>();
    const results = [];

    for (const projectRoot of roots) {
      const config = loadProjectConfig(projectRoot);
      const pkgSlug = allocatePackageDirName(usedDirNames, config.id);

      const pkgOutDir = join(baseOutDir, `${pkgSlug}-skill`);
      const res = await exportSkill({
        projectRoot,
        mode,
        outDir: pkgOutDir,
        archive: options.archive,
        playbooks: options.playbook,
        actions: options.actions,
        skillMdPath: options.skillMd,
        customMdPath: options.customMd,
        vendorDeps: options.vendorDeps,
        allowInstallScripts: options.allowInstallScripts,
        requireReproducible: options.requireReproducible,
        bundleDeps: Boolean(options.bundleDeps),
        standalone: Boolean(options.standalone),
      });
      results.push(res);
    }

    const totalActions = results.reduce((sum, r) => sum + r.actionsCount, 0);
    const totalPlaybooks = results.reduce((sum, r) => sum + r.playbooksCount, 0);
    renderBatchResult(
      { results, outDir: baseOutDir, totalActions, totalPlaybooks },
      isMachine,
      context
    );
    return;
  }

  const root = roots[0];
  if (!isMachine) {
    writeStdout(`Exporting ${mode === "node" ? "Node.js directory" : "source"} Skill artifact...`);
  }
  const result = await exportSkill({
    projectRoot: root,
    mode,
    outDir: options.out,
    archive: options.archive,
    playbooks: options.playbook,
    actions: options.actions,
    skillMdPath: options.skillMd,
    customMdPath: options.customMd,
    vendorDeps: options.vendorDeps,
    allowInstallScripts: options.allowInstallScripts,
    requireReproducible: options.requireReproducible,
    bundleDeps: Boolean(options.bundleDeps),
    standalone: Boolean(options.standalone),
  });
  renderSingleResult(result, isMachine, context);
}

export function registerExportCommand(program: Command, context?: CliContext): void {
  const exportCmd = program
    .command("export")
    .description("Export project artifacts");

  exportCmd
    .command("skill")
    .description("Export Skill directory for AI Agents (default: source; use -m/--mode node for self-contained Node.js directory)")
    .option(
      "-P, --package <id...>",
      "Target package ID(s) or path(s) (can be specified multiple times or comma-separated)",
      parseListOption,
      []
    )
    .option("--workspace", "Export all packages discovered in current workspace")
    .option("--all", "Export all linked packages from global registry")
    .option(
      "--bundle [name]",
      "Export multiple packages as a unified composite Skill bundle (defaults to workspace directory name if omitted)"
    )
    .option("-m, --mode <mode>", "Skill export mode ('source' or 'node')", "source")
    .option(
      "--bundle-deps",
      "Materialize and bundle external package dependencies into the exported skill"
    )
    .option(
      "--standalone",
      "Export self-contained Node.js directory that does not require global ad CLI (alias for --mode node)"
    )
    .option("-o, --out <path>", "Output skill directory")
    .option("-p, --playbook <playbooks...>", "Only export specific playbook(s) and their dependent actions", parseListOption)
    .option("-a, --actions <actions...>", "Only export specific action(s)", parseListOption)
    .option("-z, --archive", "Create a .zip archive of the exported skill")
    .option("--skill-md <path>", "Use specified existing SKILL.md file instead of auto-generating")
    .option("--custom-md <path>", "Custom skill declaration (SKILL.custom.md) with slot-marked sections and optional frontmatter description (auto-discovered at package or workspace root when omitted)")
    .option("--skill-md-only", "Bundle mode only: regenerate only the composite SKILL.md in place (always regenerates, ignores any existing SKILL.md)")
    .option("--vendor-deps", "Materialize locked production dependencies into the exported skill")
    .option("--allow-install-scripts", "Allow lifecycle install scripts to run during dependency materialization")
    .option("--require-reproducible", "Require reproducible build and fail if install scripts must run")
    .action(async (rawOptions, cmd) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      const mode = options.standalone || options.mode === "node" ? "node" : "source";

      if (options.skillMd && options.customMd) {
        throw new ExecutionError(
          "Options --skill-md and --custom-md cannot be used together. Use --skill-md to reuse an existing documentation file, or --custom-md to customize the generated document with custom slots."
        );
      }

      if (options.bundle !== undefined && (options.standalone || mode === "node")) {
        throw new ExecutionError(
          "Composite Skill export (--bundle) currently only supports source mode. Please use '--mode source' to export as a composite workspace Skill."
        );
      }

      if (options.skillMdOnly && options.bundle === undefined) {
        throw new ExecutionError(
          "Option --skill-md-only requires composite bundle mode (--bundle)."
        );
      }

      const sourceCount =
        (options.all ? 1 : 0) +
        (options.workspace ? 1 : 0) +
        (options.package && options.package.length > 0 ? 1 : 0);
      if (sourceCount > 1) {
        throw new ExecutionError(
          "Options -P/--package, --workspace, and --all are mutually exclusive. Please specify only one package selection mode."
        );
      }

      const roots = resolveExportRoots(options);

      if ((roots.length > 1 || options.bundle !== undefined) && (options.actions || options.playbook)) {
        throw new ExecutionError(
          "Filtering options (--actions, --playbook) cannot be combined with composite bundle export (--bundle) or multiple packages."
        );
      }

      try {
        await runSkillExport(roots, options, mode, context);
      } catch (err: any) {
        // wrapAsExecutionError 保留原始错误码（含 UNSUPPORTED_BUILD_MODE）
        throw wrapAsExecutionError(err, "Export failed: ");
      }
    });
}
