import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import {
  GENERATED_TYPES_REL_PATH, MANIFEST_FILE_NAME, acquireProjectLock, actionTypeName, assertPathWithinRoot,
  ensureNoPendingTransactions, generateActionTypes, loadManifest, parseJsonWithoutDuplicates,
  resolveConfigDeclaration, saveManifest, validateManifest, type ActionDockManifest,
} from "@actiondock/core/project";
import { ArgumentError, ExecutionError, notInProjectError } from "../../errors";
import { planImport } from "./plan";

type Batch = ReturnType<typeof planImport>;

function prepare(root: string, manifest: ActionDockManifest, batch: Batch) {
  const actions = manifest.actions ??= {};
  const names = new Set(Object.keys(actions).map(actionTypeName));
  const entries = new Set(Object.values(actions).map(a => resolve(root, a.entry)));
  const dir = resolve(root, manifest.actionsDir || "actions");
  assertPathWithinRoot(root, dir, "actionsDir");
  const secrets = new Set<string>();
  const summary = batch.map(({ id, definition, sideEffects, target, secrets: keys }) => {
    const path = join(dir, `${id}.ts`);
    const entry = relative(root, path).replaceAll("\\", "/");
    if (names.has(actionTypeName(id)) || entries.has(path) || lstatSync(path, { throwIfNoEntry: false })) {
      throw new ArgumentError(`Action, type or file already exists for '${id}'. Choose a different id.`);
    }
    for (const key of keys) {
      const existing = resolveConfigDeclaration(manifest.config, key)?.item;
      if (existing) {
        if (existing.secret !== true || (existing.type ?? existing.schema?.type ?? "string") !== "string") {
          throw new ArgumentError(`Configuration '${key}' must be a secret string`);
        }
      } else {
        manifest.config ??= {};
        manifest.config[key] = { type: "string", secret: true };
      }
      secrets.add(key);
    }
    actions[id] = { entry, ...definition };
    return { id, entry, target, sideEffects };
  });
  const validation = validateManifest(manifest, { projectRoot: root });
  if (!validation.valid) throw new ArgumentError(validation.errors!.join("\n"));
  return { actions: summary, secrets: [...secrets], types: generateActionTypes(manifest).code };
}

// 清单是发现入口，最后原子替换。文件用排他创建，失败时只移除本轮已成功创建的入口。
async function publish(
  root: string, batch: Batch, manifest: ActionDockManifest, original: string, types: string, signal?: AbortSignal,
) {
  const typePath = join(root, GENERATED_TYPES_REL_PATH);
  const staged = `${typePath}.${randomUUID()}`;
  const created: string[] = [];
  const hadTypes = !!lstatSync(typePath, { throwIfNoEntry: false });
  const backup = `${staged}.bak`;
  let backedUp = false;
  let replaced = false;
  try {
    await mkdir(dirname(typePath), { recursive: true });
    await writeFile(staged, types, { flag: "wx" });
    for (const { id, source } of batch) {
      signal?.throwIfAborted();
      const path = join(root, manifest.actions![id].entry);
      await mkdir(dirname(path), { recursive: true });
      const file = await open(path, "wx");
      created.push(path);
      try {
        await file.writeFile(source);
      } finally {
        await file.close();
      }
    }
    if (hadTypes) {
      await rename(typePath, backup);
      backedUp = true;
    }
    await rename(staged, typePath);
    replaced = true;
    if (readFileSync(join(root, MANIFEST_FILE_NAME), "utf8") !== original) {
      throw new ExecutionError("Project manifest changed during import. Preview the batch again.");
    }
    signal?.throwIfAborted();
    saveManifest(root, manifest);
  } catch (error) {
    const cleanup = await Promise.allSettled([
      ...created.map(path => rm(path, { force: true })),
      rm(staged, { force: true }),
      ...(backedUp ? [rename(backup, typePath)] : replaced ? [rm(typePath, { force: true })] : []),
    ]);
    const failed = cleanup.filter(r => r.status === "rejected");
    if (failed.length) throw new ExecutionError(`Import failed: ${error}. Rollback incomplete: ${failed.map(r => r.reason).join(", ")}`);
    throw error;
  }
  if (backedUp) await rm(backup);
}

export async function importActions(
  root: string, input: unknown, { dryRun, operations, signal }: { dryRun: boolean; operations?: string[]; signal?: AbortSignal },
) {
  let batch: Batch;
  try {
    batch = planImport(input, operations);
  } catch (error) {
    throw new ArgumentError((error as Error).message, undefined, "INVALID_ARGUMENT",
      "Review the action mappings and schemas. Use 'ad action import <file> --dry-run' to preview changes.");
  }
  signal?.throwIfAborted();
  const path = join(root, MANIFEST_FILE_NAME);
  assertPathWithinRoot(root, GENERATED_TYPES_REL_PATH, "generated types");
  if (!lstatSync(path).isFile()) throw new ArgumentError("Expected a regular actiondock.json file");
  assertPathWithinRoot(root, ".actiondock/project.lock", "project lock");
  const typeStat = lstatSync(join(root, GENERATED_TYPES_REL_PATH), { throwIfNoEntry: false });
  if (typeStat && !typeStat.isFile()) throw new ArgumentError("Expected a regular generated types file");
  const unlock = dryRun ? undefined : acquireProjectLock(root);
  try {
    await ensureNoPendingTransactions(root, { allowInstall: false, signal });
    const original = readFileSync(path, "utf8");
    const manifest = loadManifest(root);
    if (!manifest) throw notInProjectError();
    try {
      parseJsonWithoutDuplicates(original);
    } catch {
      throw new ArgumentError("Resolve duplicate actiondock.json keys before importing");
    }
    const { actions, secrets, types } = prepare(root, manifest, batch);
    if (!dryRun) await publish(root, batch, manifest, original, types, signal);
    return {
      dryRun, packageId: manifest.id, actions, secrets,
      warning: "Package-wide grants include new actions. Review authorization and targets before sharing.",
    };
  } finally {
    unlock?.();
  }
}
