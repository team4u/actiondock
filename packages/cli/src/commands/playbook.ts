import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import {
  assertPathWithinRoot,
  loadActions,
  loadManifest,
  loadPlaybooks,
  saveManifest,
  type PlaybookDefinition,
  filterWithFallbackInfo,
} from "@actiondock/core/project";
import {
  DefaultActionCatalog,
  PackageGraphBuilder,
  resolveAction,
  resolvePlaybook,
} from "@actiondock/core/graph";
import {
  fetchRemotePlaybooks,
  fetchRemotePlaybookShow,
} from "@actiondock/core/profile";
import {
  loadProjectConfig,
  PACKAGE_ID_CONFLICT,
} from "@actiondock/core";
import {
  listLinkedPackages,
} from "@actiondock/core/registry";
import { Command } from "commander";
import {
  ArgumentError,
  CliError,
  ExecutionError,
  NO_PROJECT_NO_LINKED_MESSAGE,
  wrapAsExecutionError,
} from "../errors";
import {
  renderPlaybookDetail,
  renderPlaybookList,
  renderResult,
  writeStdout,
} from "../renderer";
import type { CliContext } from "../types";
import {
  applyTargetOptions,
  getEffectiveOptions,
  remoteTargetSuffix,
  requirePackageRoot,
  resolveFallbackStrategy,
  resolveIntent,
  resolveLocalPackageRoot,
  resolveTargetFromOptions,
} from "../utils";

/**
 * 注册 playbook list 子命令：列出当前工程与链接包内的规程。
 */
function registerPlaybookListCommand(pbCmd: Command, context?: CliContext): void {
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

      const aggregated: Array<{
        packageId: string;
        packageName: string;
        path: string;
        playbooks: Array<{ id: string; description?: string }>;
      }> = [];

      for (const pkg of linkedList) {
        if (!existsSync(pkg.path)) continue;
        try {
          const config = loadProjectConfig(pkg.path);
          const pbs = loadPlaybooks(pkg.path, config.playbooksDir);
          const list = Array.from(pbs.values()).map((p) => ({
            id: p.id,
            description: p.description,
          }));
          aggregated.push({
            packageId: pkg.id,
            packageName: pkg.name,
            path: pkg.path,
            playbooks: list,
          });
        } catch {
          // 单个链接包清单损坏或 Playbook 加载失败时跳过，继续聚合其余包
        }
      }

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

/**
 * 注册 playbook show 子命令：查看规程正文与元数据。
 */
function registerPlaybookShowCommand(pbCmd: Command, context?: CliContext): void {
  applyTargetOptions(
    pbCmd
      .command("show <id>")
      .description("Show playbook content and metadata")
      .option("-P, --package <id>", "Target package ID or path")
  )
    .option("--json", "Output as JSON")
    .action(async (id: string, rawOptions: any, cmd: any) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      if (!id) {
        throw new ArgumentError("Playbook ID is required for show");
      }

      // 1. 远端服务分支
      const target = resolveTargetFromOptions(options, context);

      if (target.type === "remote") {
        try {
          const detail = await fetchRemotePlaybookShow(target.serverUrl!, id, target.token, {
            allowInsecureHttp: Boolean(options.allowInsecureHttp),
            insecure: target.insecure,
          });
          renderResult(detail, {
            json: options.json,
            humanFormatter: () => renderPlaybookDetail(detail),
            context,
          });
          return;
        } catch (err: any) {
          if (err?.code === PACKAGE_ID_CONFLICT) {
            throw err;
          }
          const hint = "Tip: Run 'ad playbook list' to discover available playbooks.";
          throw new ArgumentError(`${err.message}\n${hint}`, err?.details, err?.code, hint);
        }
      }

      // 2. 本地项目模式
      let showTarget = id;
      if (options.package && !id.includes("/")) {
        requirePackageRoot(options.package);
        showTarget = `${options.package}/${id}`;
      }

      let resolved;
      try {
        const graph = new PackageGraphBuilder({
          root: resolveLocalPackageRoot() || undefined,
          customHome: context?.customHome,
          allowDevLinks: true,
        }).buildSync();
        resolved = resolvePlaybook(showTarget, { graph });
      } catch (err: any) {
        if (err?.code === PACKAGE_ID_CONFLICT) {
          throw err;
        }
        const hint = "Tip: Run 'ad playbook list' to discover available playbooks.";
        throw new ArgumentError(`${err.message}\n${hint}`, err?.details, err?.code, hint);
      }

      const pb = resolved.playbook;
      const hints = [
        "Tip: Follow steps sequentially. Invoke constituent actions using 'ad run <action> [options] -- <assignments...>'.",
      ];
      const detail = {
        id: pb.id,
        packageId: resolved.packageId,
        description: pb.description,
        actions: pb.actions,
        filePath: pb.filePath,
        content: pb.content,
        hints,
      };

      renderResult(detail, {
        json: options.json,
        humanFormatter: () => renderPlaybookDetail(detail),
        context,
      });
    });

}

/**
 * 注册 playbook validate 子命令：校验规程格式与动作引用。
 */
function registerPlaybookValidateCommand(pbCmd: Command, context?: CliContext): void {
  pbCmd
    .command("validate [id]")
    .description("Validate playbook format and action references (in current project or linked packages)")
    .option("-P, --package <id>", "Target package ID or path")
    .option("--json", "Output as JSON")
    .action(async (id: string | undefined, rawOptions: any, cmd: any) => {
      const options = getEffectiveOptions(rawOptions, cmd);

      const root = options.package
        ? requirePackageRoot(options.package).root
        : resolveLocalPackageRoot();

      const targets: Array<{ root: string; packageId: string; playbooks: PlaybookDefinition[] }> = [];

      if (root) {
        const config = loadProjectConfig(root);
        const playbooks = loadPlaybooks(root, config.playbooksDir);
        if (id) {
          const pb = playbooks.get(id);
          if (!pb) {
            throw new ArgumentError(`Playbook '${id}' not found in package '${config.id}'`);
          }
          targets.push({ root, packageId: config.id, playbooks: [pb] });
        } else {
          targets.push({ root, packageId: config.id, playbooks: Array.from(playbooks.values()) });
        }
      } else if (id) {
        let resolved;
        try {
          const graph = new PackageGraphBuilder({
            root: resolveLocalPackageRoot() || undefined,
            customHome: context?.customHome,
            allowDevLinks: true,
          }).buildSync();
          resolved = resolvePlaybook(id, { graph });
        } catch (err: any) {
          if (err?.code === PACKAGE_ID_CONFLICT) {
            throw err;
          }
          throw new ArgumentError(err.message);
        }
        targets.push({
          root: resolved.projectRoot,
          packageId: resolved.packageId,
          playbooks: [resolved.playbook],
        });
      } else {
        const linkedList = listLinkedPackages(context?.customHome);
        if (linkedList.length === 0) {
          throw new ArgumentError(`${NO_PROJECT_NO_LINKED_MESSAGE} Please run 'ad link' inside a package first.`);
        }
        for (const pkg of linkedList) {
          if (!existsSync(pkg.path)) continue;
          try {
            const config = loadProjectConfig(pkg.path);
            const playbooks = loadPlaybooks(pkg.path, config.playbooksDir);
            targets.push({
              root: pkg.path,
              packageId: pkg.id,
              playbooks: Array.from(playbooks.values()),
            });
          } catch {
            // 单个链接包清单损坏或 Playbook 加载失败时跳过，不阻断整体校验
          }
        }
      }

      const results: Array<{ id: string; packageId: string; valid: boolean; warnings: string[]; errors: string[] }> = [];
      const graph = new PackageGraphBuilder({
        root: resolveLocalPackageRoot() || undefined,
        customHome: context?.customHome,
        allowDevLinks: true,
      }).buildSync();
      const catalog = new DefaultActionCatalog(graph);

      for (const target of targets) {
        const config = loadProjectConfig(target.root);
        const manifest = loadManifest(target.root);
        const actions = await loadActions(target.root, config.actionsDir);

        for (const pb of target.playbooks) {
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
                  resolveAction(actRef, { graph, catalog, caller: target.packageId });
                } catch (e: any) {
                  errors.push(`Referenced cross-package action '${actRef}' not resolvable: ${e.message}. Hint: Action '${actRef}' not found. Run 'ad action create ${actRef}' to create local action, or 'ad add <pkg>' to install external dependency.`);
                }
              } else {
                const foundInActions = actions.has(actRef);
                const foundInManifest = Boolean(manifest?.actions?.[actRef]);
                if (!foundInActions && !foundInManifest) {
                  errors.push(`Referenced action '${actRef}' not found in project actions. Hint: Action '${actRef}' not found. Run 'ad action create ${actRef}' to create local action, or 'ad add <pkg>' to install external dependency.`);
                }
              }
            }
          }

          results.push({
            id: pb.id,
            packageId: target.packageId,
            valid: errors.length === 0,
            warnings,
            errors,
          });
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

/**
 * 注册 playbook create 子命令：脚手架生成新的规程 Markdown 文件。
 */
function registerPlaybookCreateCommand(pbCmd: Command, context?: CliContext): void {
  pbCmd
    .command("create <id>")
    .description("Scaffold a new Playbook markdown file")
    .option("-d, --desc <description>", "Playbook description")
    .option("-a, --actions <actions...>", "Referenced action IDs")
    .option("-f, --file <filePath>", "Target file path relative to playbooks dir")
    .action((id, options) => {
      handlePlaybookCreate(id, options, context);
    });
}

/**
 * 注册 Playbook 命令集合（list, show, validate, create）。
 * 仅做子命令挂载编排，各子命令逻辑在独立注册函数内。
 * 
 * @param program Commander 根程序对象
 * @param context 命令行上下文
 */
export function registerPlaybookCommands(program: Command, context?: CliContext): void {
  const pbCmd = program
    .command("playbook")
    .description("Manage task Playbooks (Task SOPs for AI Agents)");

  registerPlaybookListCommand(pbCmd, context);
  registerPlaybookShowCommand(pbCmd, context);
  registerPlaybookValidateCommand(pbCmd, context);
  registerPlaybookCreateCommand(pbCmd, context);
}

export function handlePlaybookCreate(
  id: string,
  options: any,
  context?: CliContext
): void {
  const { root } = requirePackageRoot(undefined);
  try {
    const config = loadProjectConfig(root);
    const pbDir = resolve(root, config.playbooksDir || "playbooks");
    if (!existsSync(pbDir)) {
      mkdirSync(pbDir, { recursive: true });
    }

    if (options.file && isAbsolute(options.file)) {
      throw new ExecutionError(`--file option must be a relative path, received: ${options.file}`);
    }

    const cleanName = id.replace(/[^a-zA-Z0-9-_]/g, "-");
    const targetRelFile = options.file || `${cleanName}.md`;
    const targetFullFile = resolve(pbDir, targetRelFile);
    assertPathWithinRoot(pbDir, targetFullFile, "playbook file");

    if (existsSync(targetFullFile)) {
      throw new ExecutionError(`File '${targetFullFile}' already exists`);
    }

    mkdirSync(dirname(targetFullFile), { recursive: true });

    const desc = options.desc || `SOP guide for ${id}`;
    const actionsList = Array.isArray(options.actions) ? options.actions : [];

    const template = `# ${id.replace(/[-_]/g, " ").replace(/\b\w/g, (c: string) => c.toUpperCase())} SOP

This playbook provides task execution guidance for AI Agents.

## Instructions

- Inspect available actions with \`<binary> list --json\`.
- Follow the required steps to complete the task.
`;

    writeFileSync(targetFullFile, template, "utf-8");

    const manifest = loadManifest(root) || {
      $schema: "https://actiondock.dev/schema/v2/actiondock.json",
      id: config.id,
      name: config.name,
      version: config.version,
      playbooks: {},
    };
    manifest.playbooks = manifest.playbooks || {};
    const relEntry = relative(root, targetFullFile).replace(/\\/g, "/");
    manifest.playbooks[id] = {
      entry: relEntry,
      description: desc,
      actions: actionsList,
    };
    saveManifest(root, manifest);

    writeStdout(`[OK] Created Playbook '${id}' at ${targetFullFile}`, context);
  } catch (err: any) {
    if (err instanceof CliError) {
      throw err;
    }
    throw wrapAsExecutionError(err);
  }
}
