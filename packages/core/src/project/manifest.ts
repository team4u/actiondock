import { existsSync, readFileSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import type { ActionDockManifest } from "./types";
import { writeJsonAtomicSync } from "../storage/atomic-json";
import { assertValidConfigDeclarations, validateConfigDeclarations } from "./config-declarations";
import { isPathOutsideBoundary, PACKAGE_ID_REGEX } from "../utils";
import {
  ActionDockError,
  MANIFEST_CORRUPTED,
  MANIFEST_INVALID,
  MANIFEST_READ_FAILED,
  UNSUPPORTED_MANIFEST_SCHEMA,
} from "../errors";

export const MANIFEST_FILE_NAME = "actiondock.json";

export const ACTION_ID_REGEX = /^[a-z0-9][a-z0-9._-]*$/;
export const PLAYBOOK_ID_REGEX = /^[a-z0-9][a-z0-9._-]*$/;

/**
 * 读取并解析项目的声明式清单文件（actiondock.json 为唯一事实源）。
 * 若文件不存在则返回 null。
 */
export function loadManifest(projectRoot: string): ActionDockManifest | null {
  const filePath = join(projectRoot, MANIFEST_FILE_NAME);
  if (!existsSync(filePath)) {
    return null;
  }
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf-8");
  } catch (err: any) {
    throw createManifestReadFailedError(filePath, err);
  }
  return parseManifestContent(raw, filePath, projectRoot);
}

/**
 * 读取并解析项目的声明式清单文件（异步版）。
 * 异步建图等宿主初始化链路专用，磁盘读取走 fs/promises 不阻塞事件循环；
 * 若文件不存在则返回 null，校验语义与同步版完全一致（共用同一解析单一事实源）。
 */
export async function loadManifestAsync(projectRoot: string): Promise<ActionDockManifest | null> {
  const filePath = join(projectRoot, MANIFEST_FILE_NAME);
  let raw: string;
  try {
    raw = await readFile(filePath, "utf-8");
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      return null;
    }
    throw createManifestReadFailedError(filePath, err);
  }
  return parseManifestContent(raw, filePath, projectRoot);
}

/** 构造清单读取失败错误（同步与异步分支共用）。 */
function createManifestReadFailedError(filePath: string, err: any): ActionDockError {
  return new ActionDockError(
    MANIFEST_READ_FAILED,
    `Failed to read manifest at ${filePath}: ${err.message}`
  );
}

/**
 * 解析并校验清单文本内容（同步与异步读取分支共用的单一事实源）。
 */
function parseManifestContent(raw: string, filePath: string, projectRoot: string): ActionDockManifest {
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch (err: any) {
    throw new ActionDockError(
      MANIFEST_CORRUPTED,
      `Corrupted JSON in manifest at ${filePath}: ${err.message}`
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ActionDockError(
      MANIFEST_INVALID,
      `Invalid manifest format in ${filePath}: expected a JSON object`
    );
  }

  if (
    parsed.schemaVersion !== undefined &&
    (typeof parsed.schemaVersion !== "number" || parsed.schemaVersion < 1 || parsed.schemaVersion > 2)
  ) {
    throw new ActionDockError(
      UNSUPPORTED_MANIFEST_SCHEMA,
      `Unsupported manifest schemaVersion in ${filePath}: received '${parsed.schemaVersion}', expected 2`
    );
  }

  if (!parsed.id) {
    parsed.id = basename(projectRoot);
  }

  if (parsed.config !== undefined) {
    assertValidConfigDeclarations(parsed.config);
  }

  return parsed as ActionDockManifest;
}

/**
 * 保存声明式清单文件至项目根目录（actiondock.json）。
 */
export function saveManifest(projectRoot: string, manifest: ActionDockManifest): void {
  const filePath = join(projectRoot, MANIFEST_FILE_NAME);
  writeJsonAtomicSync(filePath, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o644 });
}

/**
 * 校验相对 entry 路径的静态安全性：绝对路径、穿越段与工程根越界。
 * 返回首个命中的错误消息，安全时返回 undefined。
 */
function checkEntryPathBoundary(
  entry: string,
  projectRoot: string | undefined
): string | undefined {
  if (isAbsolute(entry)) {
    return `entry cannot be an absolute path: ${entry}`;
  }
  if (entry.split("/").some((part) => part === ".." || part === "\\..")) {
    return `entry cannot contain path traversal: ${entry}`;
  }
  if (projectRoot) {
    const resolvedPath = resolve(projectRoot, entry);
    const rel = relative(projectRoot, resolvedPath);
    if (isPathOutsideBoundary(rel)) {
      return `entry escapes project root: ${entry}`;
    }
  }
  return undefined;
}

/**
 * 可选的符号链接越界磁盘探测：目标存在时以 realpath 二次校验，
 * 解析失败或越界时返回对应错误消息，安全时返回 undefined。
 */
function checkSymlinkBoundary(
  kind: string,
  name: string,
  entry: string,
  projectRoot: string
): string | undefined {
  const resolvedPath = resolve(projectRoot, entry);
  if (!existsSync(resolvedPath)) {
    return undefined;
  }
  try {
    const realEntry = realpathSync(resolvedPath);
    const realRoot = realpathSync(projectRoot);
    const relReal = relative(realRoot, realEntry);
    if (isPathOutsideBoundary(relReal)) {
      return `${kind} '${name}' entry symlink resolves outside project root: ${entry}`;
    }
  } catch (err: any) {
    return `Failed to resolve real path for ${kind} '${name}': ${err.message}`;
  }
  return undefined;
}

/**
 * 校验单个 Action 声明项：id 正则、entry 存在与路径安全、uses 与 tags 类型。
 * 返回错误消息数组（安全时为空数组）。
 */
function validateActionEntry(
  actionId: string,
  item: unknown,
  options?: { projectRoot?: string }
): string[] {
  const errors: string[] = [];
  if (!ACTION_ID_REGEX.test(actionId)) {
    errors.push(`Invalid action ID '${actionId}' in manifest. Action IDs must match ${ACTION_ID_REGEX}`);
  }
  if (!item || typeof item !== "object") {
    errors.push(`Action entry '${actionId}' must be an object`);
    return errors;
  }
  const entry = (item as any).entry;
  if (!entry || typeof entry !== "string") {
    errors.push(`Action '${actionId}' must specify string 'entry'`);
  } else {
    const boundaryErr = checkEntryPathBoundary(entry, options?.projectRoot);
    if (boundaryErr) {
      errors.push(`Action '${actionId}' ${boundaryErr}`);
    } else if (options?.projectRoot) {
      const symlinkErr = checkSymlinkBoundary("Action", actionId, entry, options.projectRoot);
      if (symlinkErr) errors.push(symlinkErr);
    }
  }
  if ((item as any).uses && !Array.isArray((item as any).uses)) {
    errors.push(`Action '${actionId}' property 'uses' must be an array`);
  }
  if ((item as any).tags && !Array.isArray((item as any).tags)) {
    errors.push(`Action '${actionId}' property 'tags' must be an array`);
  }
  return errors;
}

/**
 * 校验单个 Playbook 声明项：id 正则、entry 存在与路径安全、actions 类型。
 * 返回错误消息数组（安全时为空数组）。
 */
function validatePlaybookEntry(
  playbookId: string,
  item: unknown,
  options?: { projectRoot?: string }
): string[] {
  const errors: string[] = [];
  if (!PLAYBOOK_ID_REGEX.test(playbookId)) {
    errors.push(`Invalid playbook ID '${playbookId}' in manifest. Playbook IDs must match ${PLAYBOOK_ID_REGEX}`);
  }
  if (!item || typeof item !== "object") {
    errors.push(`Playbook entry '${playbookId}' must be an object`);
    return errors;
  }
  const entry = (item as any).entry;
  if (!entry || typeof entry !== "string") {
    errors.push(`Playbook '${playbookId}' must specify string 'entry'`);
  } else {
    const boundaryErr = checkEntryPathBoundary(entry, options?.projectRoot);
    if (boundaryErr) {
      errors.push(`Playbook '${playbookId}' ${boundaryErr}`);
    } else if (options?.projectRoot) {
      const symlinkErr = checkSymlinkBoundary("Playbook", playbookId, entry, options.projectRoot);
      if (symlinkErr) errors.push(symlinkErr);
    }
  }
  if ((item as any).actions && !Array.isArray((item as any).actions)) {
    errors.push(`Playbook '${playbookId}' property 'actions' must be an array`);
  }
  return errors;
}

/**
 * 校验单个资产路径：字符串类型、绝对路径、穿越段与工程根越界及符号链接探测。
 */
function validateAssetEntry(asset: unknown, options?: { projectRoot?: string }): string[] {
  const errors: string[] = [];
  if (typeof asset !== "string") {
    errors.push("Asset entry must be a string");
    return errors;
  }
  if (isAbsolute(asset)) {
    errors.push(`Asset path cannot be an absolute path: ${asset}`);
    return errors;
  }
  if (asset.split("/").some((part) => part === ".." || part === "\\\\..")) {
    errors.push(`Asset path cannot contain path traversal: ${asset}`);
    return errors;
  }
  if (!options?.projectRoot) {
    return errors;
  }
  const resolvedPath = resolve(options.projectRoot, asset);
  const rel = relative(options.projectRoot, resolvedPath);
  if (isPathOutsideBoundary(rel)) {
    errors.push(`Asset path escapes project root: ${asset}`);
    return errors;
  }
  if (!existsSync(resolvedPath)) {
    return errors;
  }
  try {
    const realAsset = realpathSync(resolvedPath);
    const realRoot = realpathSync(options.projectRoot);
    const relReal = relative(realRoot, realAsset);
    if (isPathOutsideBoundary(relReal)) {
      errors.push(`Asset symlink resolves outside project root: ${asset}`);
    }
  } catch (err: any) {
    errors.push(`Failed to resolve real path for asset '${asset}': ${err.message}`);
  }
  return errors;
}

/**
 * 校验清单数据结构的合法性与安全性。
 */
export function validateManifest(
  manifest: unknown,
  options?: { projectRoot?: string }
): { valid: boolean; errors?: string[] } {
  if (!manifest || typeof manifest !== "object") {
    return { valid: false, errors: ["Manifest must be an object"] };
  }
  const m = manifest as ActionDockManifest;
  const errors: string[] = [];

  if (
    m.schemaVersion !== undefined &&
    (typeof m.schemaVersion !== "number" || m.schemaVersion < 1 || m.schemaVersion > 2)
  ) {
    errors.push(`Manifest 'schemaVersion' must be 1 or 2 (received '${m.schemaVersion}')`);
  }

  if (m.id !== undefined) {
    if (typeof m.id !== "string" || !PACKAGE_ID_REGEX.test(m.id)) {
      errors.push(`Manifest 'id' is invalid: '${m.id}' (must match ${PACKAGE_ID_REGEX})`);
    }
  }

  if (m.config !== undefined) {
    const configErrors = validateConfigDeclarations(m.config);
    for (const err of configErrors) {
      errors.push(err);
    }
  }

  if (m.actions !== undefined) {
    if (!m.actions || typeof m.actions !== "object" || Array.isArray(m.actions)) {
      errors.push("Manifest 'actions' must be an object");
    } else {
      for (const [actionId, item] of Object.entries(m.actions)) {
        errors.push(...validateActionEntry(actionId, item, options));
      }
    }
  }

  if (m.playbooks !== undefined) {
    if (!m.playbooks || typeof m.playbooks !== "object" || Array.isArray(m.playbooks)) {
      errors.push("Manifest 'playbooks' must be an object");
    } else {
      for (const [playbookId, item] of Object.entries(m.playbooks)) {
        errors.push(...validatePlaybookEntry(playbookId, item, options));
      }
    }
  }

  if (m.dependencies !== undefined) {
    if (!m.dependencies || typeof m.dependencies !== "object" || Array.isArray(m.dependencies)) {
      errors.push("Manifest 'dependencies' must be an object");
    }
  }

  if (m.assets !== undefined) {
    if (!Array.isArray(m.assets)) {
      errors.push("Manifest 'assets' must be an array");
    } else {
      for (const asset of m.assets) {
        errors.push(...validateAssetEntry(asset, options));
      }
    }
  }

  if (m.files !== undefined && !Array.isArray(m.files)) {
    errors.push("Manifest 'files' must be an array");
  }

  return {
    valid: errors.length === 0,
    errors: errors.length > 0 ? errors : undefined,
  };
}


