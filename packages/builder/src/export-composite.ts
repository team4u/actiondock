import { existsSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  loadProjectConfig,
} from "@actiondock/core";
import {
  getPackageSlug,
  loadManifest,
  loadPlaybooks,
  resolveExecutionPolicy,
} from "@actiondock/core/project";
import {
  generateCompositeSkillMd,
  RUNTIME_REFERENCE_REL_PATH,
  summarizeExecutionPolicies,
  type CompositeSkillPackageInfo,
} from "./skill";
import { writeRuntimeReferenceFile } from "./export-source";
import { BuilderError } from "./errors";
import { collectRelativeFiles, getInternalDependencyVersion, replaceDirAtomic } from "./fs-utils";
import { allocatePackageDirName, sanitizeExportDependencies } from "./manifest";
import { SelectionPlanner } from "./planner";
import {
  findExistingCompositeSkillMd,
  resolveCustomSkillDeclaration,
} from "./skill-md";
import { createArchive, resolveArchiveFormat } from "./export-archive";
import type {
  CompositeSkillExportOptions,
  CompositeSkillExportResult,
  SkillExporterOptions,
  SkillExportResult,
} from "./types";

/**
 * 复合套件导出装配层。
 *
 * 职责：将多个包聚合为一个统一的复合技能目录（mini-workspace 形态），
 * 聚合各子包依赖生成复合根 package.json，并生成或复用复合 SKILL.md。
 */

/** 子包导出回调：由 SkillExporter 注入自身导出能力，避免模块间循环依赖 */
export type SubpackageExporter = (
  options: SkillExporterOptions
) => Promise<SkillExportResult>;

/**
 * 校验复合导出选项（根集合、bundleName 与模式约束）。
 */
function assertCompositeOptions(options: CompositeSkillExportOptions): void {
  if (!options.projectRoots || options.projectRoots.length === 0) {
    throw new BuilderError("No project roots provided for composite skill export.");
  }
  if (!options.bundleName || !options.bundleName.trim()) {
    throw new BuilderError("bundleName is required for composite skill export.");
  }
  if (options.standalone) {
    throw new BuilderError(
      "Composite Skill export currently only supports source mode. Standalone mode is not supported for composite bundles.",
      "UNSUPPORTED_BUILD_MODE"
    );
  }
}

/**
 * 展开有效导出根集合：仅在显式 bundleDeps 时展开依赖闭包中的外部项目根目录。
 */
function expandEffectiveRoots(projectRoots: string[], bundleDeps: boolean): string[] {
  const effectiveRoots = new Set<string>();
  for (const r of projectRoots) {
    effectiveRoots.add(resolve(r));
    if (bundleDeps) {
      try {
        const p = SelectionPlanner.plan({ projectRoot: r });
        if (p.externalProjectRoots) {
          for (const extRoot of p.externalProjectRoots) {
            effectiveRoots.add(resolve(extRoot));
          }
        }
      } catch {
        // 忽略规划解析异常，由主循环处理
      }
    }
  }
  return Array.from(effectiveRoots);
}

/** 单个子包的清单与标识收集结果。 */
interface StagedPackageInfo {
  projectRoot: string;
  config: ReturnType<typeof loadProjectConfig>;
  pkgSlug: string;
  manifest: ReturnType<typeof loadManifest>;
  actionIds: string[];
  playbookIds: string[];
}

/**
 * 逐包收集清单与标识：skillMdOnly 直接读清单，否则先导出子包再回读产物清单（双回退）。
 */
async function stageCompositePackages(
  effectiveRoots: string[],
  packagesDestDir: string | null,
  skillMdOnly: boolean,
  exportSubpackage: SubpackageExporter
): Promise<StagedPackageInfo[]> {
  const usedDirNames = new Set<string>();
  const staged: StagedPackageInfo[] = [];

  for (const projectRoot of effectiveRoots) {
    const config = loadProjectConfig(projectRoot);
    let pkgSlug: string;
    if (skillMdOnly) {
      // 就地生成：规程链接基于工作区实际子目录名
      pkgSlug = basename(resolve(projectRoot));
    } else {
      // 目录名分配统一复用 manifest 的 allocatePackageDirName，回退后仍冲突会追加数字后缀
      pkgSlug = allocatePackageDirName(usedDirNames, config.id);
    }

    let actionIds: string[];
    let playbookIds: string[];
    let manifest: ReturnType<typeof loadManifest>;
    if (skillMdOnly) {
      // 仅生成 SKILL.md：直接读取清单获取 Action 契约描述，不拷贝子包产物
      manifest = loadManifest(projectRoot);
      actionIds = manifest?.actions ? Object.keys(manifest.actions) : [];
      playbookIds = Array.from(loadPlaybooks(projectRoot, config.playbooksDir).keys());
    } else {
      const destPkgDir = join(packagesDestDir!, pkgSlug);

      const singleExport = await exportSubpackage({
        projectRoot,
        outDir: destPkgDir,
        archive: false,
        skipSkillMd: true,
        mode: "source",
        _isSubpackage: true,
      } as SkillExporterOptions);

      manifest = loadManifest(destPkgDir) || loadManifest(projectRoot);
      actionIds = singleExport.actions;
      playbookIds = singleExport.playbooks;
    }

    staged.push({ projectRoot, config, pkgSlug, manifest, actionIds, playbookIds });
  }

  return staged;
}

/**
 * 就地仅重生成复合 SKILL.md：始终重新生成（忽略已有复用逻辑），不产出完整套件目录。
 */
async function exportCompositeMdOnly(
  options: CompositeSkillExportOptions,
  compositeSkillMd: string,
  packageInfos: CompositeSkillPackageInfo[],
  packageSummaries: Array<{ packageId: string; actions: string[]; playbooks: string[] }>
): Promise<CompositeSkillExportResult> {
  const targetFile =
    options.outDir && options.outDir.toLowerCase().endsWith(".md")
      ? resolve(options.outDir)
      : resolve(options.outDir ? join(options.outDir, "SKILL.md") : join(process.cwd(), "SKILL.md"));
  await fsPromises.mkdir(dirname(targetFile), { recursive: true });
  // 目标文件即将被覆盖时输出警告，避免无提示覆盖用户已有内容
  if (existsSync(targetFile)) {
    console.warn(`[WARN] Existing SKILL.md will be overwritten: ${targetFile}`);
  }
  // 就地重生成只修改 SKILL.md：若参考文件尚未物化则同步写出，避免产生悬空链接
  const referencePath = join(dirname(targetFile), RUNTIME_REFERENCE_REL_PATH);
  if (!existsSync(referencePath)) {
    writeRuntimeReferenceFile(dirname(targetFile), {
      dependencyStepLabel: "安装复合技能聚合依赖",
      relinkStepLabel: "完成安装后重新链接复合技能",
      compositeLinkNote: true,
      invocationStyle: "global-ad",
      executionPolicies: summarizeExecutionPolicies(packageInfos.flatMap((p) => p.actions)),
    });
  }
  await fsPromises.writeFile(targetFile, compositeSkillMd, "utf-8");

  return {
    bundleName: options.bundleName,
    skillDir: dirname(targetFile),
    skillMdFile: targetFile,
    packagesCount: packageInfos.length,
    actionsCount: packageInfos.reduce((acc, p) => acc + p.actions.length, 0),
    playbooksCount: packageInfos.reduce((acc, p) => acc + p.playbooks.length, 0),
    packages: packageSummaries,
    files: [basename(targetFile)],
  };
}

/**
 * 将复合 SKILL.md 写入暂存目录：优先复用既有文件，否则生成模板并物化运行参考文件。
 */
async function writeCompositeSkillMd(
  stagingDir: string,
  compositeSkillMd: string,
  existingSkillPath: string | undefined,
  executionPolicies: ReturnType<typeof summarizeExecutionPolicies>
): Promise<void> {
  if (existingSkillPath) {
    const destSkillMdPath = join(stagingDir, "SKILL.md");
    if (resolve(existingSkillPath) !== resolve(destSkillMdPath)) {
      await fsPromises.copyFile(existingSkillPath, destSkillMdPath);
    }
    return;
  }

  await fsPromises.writeFile(join(stagingDir, "SKILL.md"), compositeSkillMd, "utf-8");
  // 仅在使用自动模板时生成复合运行参考文件（含复合链接语义说明）
  writeRuntimeReferenceFile(stagingDir, {
    dependencyStepLabel: "安装复合技能聚合依赖",
    relinkStepLabel: "完成安装后重新链接复合技能",
    compositeLinkNote: true,
    invocationStyle: "global-ad",
    executionPolicies,
  });
}

/**
 * 执行复合模式导出：将多个包聚合为一个统一的复合技能目录。
 * 主函数仅保留校验与阶段编排，各阶段职责由独立函数承担。
 */
export async function exportCompositeImpl(
  options: CompositeSkillExportOptions,
  exportSubpackage: SubpackageExporter
): Promise<CompositeSkillExportResult> {
  assertCompositeOptions(options);

  const skillMdOnly = options.skillMdOnly === true;
  const customDeclaration = resolveCustomSkillDeclaration(options);

  const bundleSlug = getPackageSlug(options.bundleName);
  const defaultSkillDir = join(process.cwd(), "dist", `${bundleSlug}-skill`);
  const targetSkillDir = resolve(options.outDir || defaultSkillDir);
  const parentDir = dirname(targetSkillDir);
  await fsPromises.mkdir(parentDir, { recursive: true });

  const stagingDir = skillMdOnly
    ? null
    : join(
        parentDir,
        `.tmp-composite-${bundleSlug}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      );
  if (stagingDir) {
    await fsPromises.mkdir(stagingDir, { recursive: true });
  }
  const packagesDestDir = stagingDir ? join(stagingDir, "packages") : null;
  if (packagesDestDir) {
    await fsPromises.mkdir(packagesDestDir, { recursive: true });
  }

  const packageInfos: CompositeSkillPackageInfo[] = [];
  const packageSummaries: Array<{ packageId: string; actions: string[]; playbooks: string[] }> = [];

  let existingSkillPath: string | undefined;

  try {
    const effectiveRoots = expandEffectiveRoots(
      options.projectRoots,
      !skillMdOnly && options.bundleDeps === true
    );

    const stagedPackages = await stageCompositePackages(
      effectiveRoots,
      packagesDestDir,
      skillMdOnly,
      exportSubpackage
    );

    for (const staged of stagedPackages) {
      const playbooks = loadPlaybooks(staged.projectRoot, staged.config.playbooksDir);

      // 执行策略按各子包自身清单逐包求值，主包默认值不覆盖其他来源
      const actionEntries = staged.actionIds.map((actId) => ({
        id: actId,
        description: staged.manifest?.actions?.[actId]?.description,
        ...(staged.manifest
          ? { execution: resolveExecutionPolicy(staged.manifest, actId).execution }
          : {}),
        // 会话角色按子包自身清单原样投影，供说明书生成创建、续用与关闭指引
        ...(staged.manifest?.actions?.[actId]?.session !== undefined
          ? { session: staged.manifest.actions[actId].session }
          : {}),
      }));

      packageInfos.push({
        config: staged.config,
        actions: actionEntries,
        playbooks: Array.from(playbooks.values()),
        packageDir: staged.pkgSlug,
      });

      packageSummaries.push({
        packageId: staged.config.id,
        actions: staged.actionIds,
        playbooks: staged.playbookIds,
      });
    }

    const shouldCheckExisting =
      !skillMdOnly &&
      (Boolean(options.skillMdPath) || !customDeclaration);
    existingSkillPath = shouldCheckExisting ? findExistingCompositeSkillMd(options) : undefined;
    const description =
      options.description ||
      customDeclaration?.description ||
      `ActionDock 复合技能套件，聚合 ${packageInfos.map((p) => p.config.name).join("、")}`;
    const compositeSkillMd = generateCompositeSkillMd(
      options.bundleName,
      description,
      packageInfos,
      {
        customSections: customDeclaration?.sections,
        packagesBaseDir: skillMdOnly ? "." : "packages",
      }
    );

    if (skillMdOnly) {
      return await exportCompositeMdOnly(options, compositeSkillMd, packageInfos, packageSummaries);
    }

    await writeCompositeSkillMd(
      stagingDir!,
      compositeSkillMd,
      existingSkillPath,
      summarizeExecutionPolicies(packageInfos.flatMap((p) => p.actions))
    );

    // 聚合所有子包依赖生成复合根目录 package.json
    await writeCompositePkgJson(stagingDir!, packagesDestDir!, packageInfos, bundleSlug, options);

    // 原子替换目标复合技能目录
    await replaceDirAtomic(stagingDir!, targetSkillDir);
  } finally {
    if (stagingDir && existsSync(stagingDir)) {
      await fsPromises.rm(stagingDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }

  let archivePath: string | undefined;
  if (options.archive) {
    archivePath = await createArchive(targetSkillDir, resolveArchiveFormat(options));
  }

  return {
    bundleName: options.bundleName,
    skillDir: targetSkillDir,
    archivePath,
    packagesCount: packageInfos.length,
    actionsCount: packageInfos.reduce((acc, p) => acc + p.actions.length, 0),
    playbooksCount: packageInfos.reduce((acc, p) => acc + p.playbooks.length, 0),
    packages: packageSummaries,
    files: collectRelativeFiles(targetSkillDir),
    // 复用中段已计算的路径，避免结尾重复扫描
    usedExistingSkillMd: existingSkillPath,
  };
}

/**
 * 复合套件聚合各子包依赖并生成复合根目录 package.json。
 * 依赖清洗统一复用 manifest 的 sanitizeExportDependencies 单一入口，与单包导出口径一致。
 */
async function writeCompositePkgJson(
  stagingDir: string,
  packagesDestDir: string,
  packageInfos: CompositeSkillPackageInfo[],
  bundleSlug: string,
  options: CompositeSkillExportOptions
): Promise<void> {
  const aggregatedDeps: Record<string, string> = {
    "@actiondock/sdk": getInternalDependencyVersion(),
  };
  for (const info of packageInfos) {
    const pkgJsonPath = join(packagesDestDir, info.packageDir, "package.json");
    if (existsSync(pkgJsonPath)) {
      try {
        const parsed = JSON.parse(await fsPromises.readFile(pkgJsonPath, "utf-8"));
        Object.assign(
          aggregatedDeps,
          sanitizeExportDependencies(
            join(packagesDestDir, info.packageDir),
            parsed.dependencies,
            "exported skill packages",
            false
          )
        );
      } catch (err) {
        if (err instanceof BuilderError) throw err;
        // 复合导出缺依赖影响面大：读文件与解析失败必须显式报错，严禁静默吞掉导致聚合依赖缺失
        throw new BuilderError(
          `Failed to read or parse package.json of exported subpackage '${info.packageDir}' (${pkgJsonPath}): ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }
  }

  const compositePkg = {
    name: `${bundleSlug}-composite-skill`,
    version: "0.1.0",
    description: options.description || `Composite Skill suite: ${options.bundleName}`,
    type: "module",
    workspaces: ["packages/*"],
    dependencies: aggregatedDeps,
  };
  await fsPromises.writeFile(
    join(stagingDir, "package.json"),
    JSON.stringify(compositePkg, null, 2) + "\n",
    "utf-8"
  );
}
