import { existsSync, readFileSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import type { ActionDockManifest } from "./types";
import { writeJsonAtomicSync } from "../storage/atomic-json";
import { assertValidConfigDeclarations, validateConfigDeclarations } from "./config-declarations";
import { isPathOutsideBoundary, PACKAGE_ID_REGEX } from "../utils";
import { assertServerViewsValid } from "../server/policy";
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
  } catch {
    throw new ActionDockError(MANIFEST_CORRUPTED, `Corrupted JSON in manifest at ${filePath}`);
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
 * 校验相对路径的静态安全性：绝对路径、穿越段与工程根越界。
 * 返回首个命中的错误消息，安全时返回 undefined。
 */
function checkEntryPathBoundary(
  entry: string,
  projectRoot: string | undefined,
  subject: string,
  traversalParts: readonly string[] = ["..", "\\.."]
): string | undefined {
  if (isAbsolute(entry)) {
    return `${subject} cannot be an absolute path: ${entry}`;
  }
  if (entry.split("/").some((part) => traversalParts.includes(part))) {
    return `${subject} cannot contain path traversal: ${entry}`;
  }
  if (projectRoot) {
    const resolvedPath = resolve(projectRoot, entry);
    if (isPathOutsideBoundary(relative(projectRoot, resolvedPath))) {
      return `${subject} escapes project root: ${entry}`;
    }
  }
  return undefined;
}

/**
 * 可选的符号链接越界磁盘探测：目标存在时以 realpath 二次校验。
 */
function checkSymlinkBoundary(
  entry: string,
  projectRoot: string,
  outsideMessage: string,
  errorSubject: string
): string | undefined {
  const resolvedPath = resolve(projectRoot, entry);
  if (!existsSync(resolvedPath)) {
    return undefined;
  }
  try {
    const relReal = relative(realpathSync(projectRoot), realpathSync(resolvedPath));
    if (isPathOutsideBoundary(relReal)) {
      return outsideMessage;
    }
  } catch (err: any) {
    return `Failed to resolve real path for ${errorSubject}: ${err.message}`;
  }
  return undefined;
}

/**
 * 校验单个 Action / Playbook 声明项：id 正则、entry 存在与路径安全及数组字段类型。
 */
function validateDeclaredEntry(
  kind: "Action" | "Playbook",
  id: string,
  item: unknown,
  idRegex: RegExp,
  arrayFields: readonly string[],
  options?: { projectRoot?: string }
): string[] {
  const errors: string[] = [];
  if (!idRegex.test(id)) {
    errors.push(`Invalid ${kind.toLowerCase()} ID '${id}' in manifest. ${kind} IDs must match ${idRegex}`);
  }
  if (!item || typeof item !== "object") {
    errors.push(`${kind} entry '${id}' must be an object`);
    return errors;
  }
  const entry = (item as any).entry;
  if (!entry || typeof entry !== "string") {
    errors.push(`${kind} '${id}' must specify string 'entry'`);
  } else {
    const boundaryErr = checkEntryPathBoundary(entry, options?.projectRoot, `${kind} '${id}' entry`);
    if (boundaryErr) {
      errors.push(boundaryErr);
    } else if (options?.projectRoot) {
      const symlinkErr = checkSymlinkBoundary(
        entry,
        options.projectRoot,
        `${kind} '${id}' entry symlink resolves outside project root: ${entry}`,
        `${kind} '${id}'`
      );
      if (symlinkErr) errors.push(symlinkErr);
    }
  }
  for (const field of arrayFields) {
    if ((item as any)[field] && !Array.isArray((item as any)[field])) {
      errors.push(`${kind} '${id}' property '${field}' must be an array`);
    }
  }
  return errors;
}

/**
 * 校验单个资产路径：字符串类型、静态边界与符号链接越界探测。
 */
function validateAssetEntry(asset: unknown, options?: { projectRoot?: string }): string[] {
  if (typeof asset !== "string") {
    return ["Asset entry must be a string"];
  }
  const boundaryErr = checkEntryPathBoundary(asset, options?.projectRoot, "Asset path", ["..", "\\\\.."]);
  if (boundaryErr) {
    return [boundaryErr];
  }
  if (!options?.projectRoot) {
    return [];
  }
  const symlinkErr = checkSymlinkBoundary(
    asset,
    options.projectRoot,
    `Asset symlink resolves outside project root: ${asset}`,
    `asset '${asset}'`
  );
  return symlinkErr ? [symlinkErr] : [];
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

  try {
    assertServerViewsValid(m.server?.views, "server.views");
  } catch (err) {
    if (!(err instanceof ActionDockError)) throw err;
    errors.push(err.message);
  }

  if (m.actions !== undefined) {
    if (!m.actions || typeof m.actions !== "object" || Array.isArray(m.actions)) {
      errors.push("Manifest 'actions' must be an object");
    } else {
      for (const [actionId, item] of Object.entries(m.actions)) {
        errors.push(...validateDeclaredEntry("Action", actionId, item, ACTION_ID_REGEX, ["uses", "tags"], options));
      }
    }
  }

  if (m.playbooks !== undefined) {
    if (!m.playbooks || typeof m.playbooks !== "object" || Array.isArray(m.playbooks)) {
      errors.push("Manifest 'playbooks' must be an object");
    } else {
      for (const [playbookId, item] of Object.entries(m.playbooks)) {
        errors.push(...validateDeclaredEntry("Playbook", playbookId, item, PLAYBOOK_ID_REGEX, ["actions"], options));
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


