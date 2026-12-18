import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import {
  acquireProjectLock,
  assertPathWithinRoot,
  loadManifest,
  saveManifest,
} from "@actiondock/core/project";
import { loadProjectConfig } from "@actiondock/core";
import { Command } from "commander";
import {
  CliError,
  ExecutionError,
  wrapAsExecutionError,
} from "../../errors";
import { writeStdout } from "../../renderer";
import type { CliContext } from "../../types";
import { requirePackageRoot } from "../../utils";

/**
 * 执行 playbook create 子命令：脚手架生成 Playbook Markdown 文件并登记清单。
 *
 * @param id Playbook 标识
 * @param options 命令行生效选项
 * @param context 命令行上下文
 */
export function handlePlaybookCreate(
  id: string,
  options: any,
  context?: CliContext
): void {
  const { root } = requirePackageRoot(undefined);
  const unlock = acquireProjectLock(root);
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
  } finally {
    unlock();
  }
}

/**
 * 注册 playbook create 子命令。
 *
 * @param pbCmd playbook 父命令节点
 * @param context 命令行上下文
 */
export function registerPlaybookCreateCommand(pbCmd: Command, context?: CliContext): void {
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
