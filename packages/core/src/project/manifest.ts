import { existsSync, readFileSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import type {
  ActionDockManifest,
  ActionExecutionPolicy,
  ActionSessionRole,
  EffectiveExecutionPolicy,
} from "./types";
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

/** 执行策略与会话声明自第三版清单起可用 */
export const EXECUTION_SCHEMA_VERSION = 3;

/** 当前运行时支持的最高清单规范版本 */
export const MAX_MANIFEST_SCHEMA_VERSION = 3;

/** 执行策略枚举的合法取值（顺序即展示顺序） */
export const ACTION_EXECUTION_POLICIES = ["direct", "prefer", "required"] as const;

/** 会话入口角色的合法取值 */
export const ACTION_SESSION_ROLES = ["open", "use", "close"] as const;

/**
 * 会话引用保留的输入字段名：use 与 close 经 --session 或 MCP 独立参数接收，
 * 业务 inputSchema 不得再声明同名根属性，避免对外 Schema 合并时冲突。
 */
export const RESERVED_SESSION_INPUT_FIELD = "sessionId";

/**
 * 清单规范版本合法性检查（读取与 validate 共用）。
 * 返回错误描述，合法或未声明时返回 undefined。
 */
export function validateManifestSchemaVersion(schemaVersion: unknown): string | undefined {
  if (schemaVersion === undefined) {
    return undefined;
  }
  if (
    typeof schemaVersion !== "number" ||
    schemaVersion < 1 ||
    schemaVersion > MAX_MANIFEST_SCHEMA_VERSION
  ) {
    return `received '${String(schemaVersion)}', supported versions are 1 to ${MAX_MANIFEST_SCHEMA_VERSION}`;
  }
  return undefined;
}

/**
 * 单个执行策略声明的合法性检查：类型、枚举取值与所属清单版本。
 * 返回带字段路径的错误消息，合法或未声明时返回 undefined。
 */
function checkExecutionDeclaration(
  value: unknown,
  schemaVersion: unknown,
  fieldPath: string
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || !(ACTION_EXECUTION_POLICIES as readonly string[]).includes(value)) {
    const expected = ACTION_EXECUTION_POLICIES.map((p) => `'${p}'`).join(", ");
    return `Manifest '${fieldPath}' must be one of ${expected} (received '${String(value)}')`;
  }
  if (schemaVersion !== EXECUTION_SCHEMA_VERSION) {
    return `Manifest '${fieldPath}' requires schemaVersion ${EXECUTION_SCHEMA_VERSION} (received '${String(
      schemaVersion
    )}')`;
  }
  return undefined;
}

function actionsOf(manifest: unknown): Record<string, Record<string, unknown>> {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return {};
  }
  const actions = (manifest as Record<string, unknown>).actions;
  if (!actions || typeof actions !== "object" || Array.isArray(actions)) {
    return {};
  }
  const result: Record<string, Record<string, unknown>> = {};
  for (const [actionId, entry] of Object.entries(actions as Record<string, unknown>)) {
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      result[actionId] = entry as Record<string, unknown>;
    }
  }
  return result;
}

/**
 * 校验包级与动作级 execution 声明（读取与 validate 共用的单一检查）。
 * 旧版清单（含未声明版本）携带新字段、非法枚举、空值或错误类型均报错并定位到字段路径。
 */
export function validateExecutionDeclarations(manifest: unknown): string[] {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return [];
  }
  const m = manifest as Record<string, unknown>;
  const errors: string[] = [];
  const rootError = checkExecutionDeclaration(m.execution, m.schemaVersion, "execution");
  if (rootError) {
    errors.push(rootError);
  }
  for (const [actionId, entry] of Object.entries(actionsOf(m))) {
    const actionError = checkExecutionDeclaration(
      entry.execution,
      m.schemaVersion,
      `actions.${actionId}.execution`
    );
    if (actionError) {
      errors.push(actionError);
    }
  }
  return errors;
}

/** 判断值是否为合法的执行策略枚举 */
export function isActionExecutionPolicy(value: unknown): value is ActionExecutionPolicy {
  return typeof value === "string" && (ACTION_EXECUTION_POLICIES as readonly string[]).includes(value);
}

/** 判断值是否为合法的会话角色枚举 */
export function isActionSessionRole(value: unknown): value is ActionSessionRole {
  return typeof value === "string" && (ACTION_SESSION_ROLES as readonly string[]).includes(value);
}

/**
 * 按执行声明求有效策略的来源描述（不抛错；声明非法时返回 undefined 供调用方跳过依赖检查）。
 */
function describeEffectiveExecution(
  manifest: Record<string, unknown>,
  entry: Record<string, unknown>
): { execution: ActionExecutionPolicy; description: string } | undefined {
  const declared = entry.execution;
  if (declared !== undefined) {
    return isActionExecutionPolicy(declared)
      ? { execution: declared, description: `'${declared}' (declared on the action)` }
      : undefined;
  }
  const packageDefault = manifest.execution;
  if (packageDefault !== undefined) {
    return isActionExecutionPolicy(packageDefault)
      ? { execution: packageDefault, description: `'${packageDefault}' (declared on the package)` }
      : undefined;
  }
  return { execution: "direct", description: "'direct' (no declaration)" };
}

/**
 * 校验动作项 session 声明（读取与 validate 共用的单一检查）：
 * - 仅第三版清单可用，取值限定 open、use、close；
 * - 声明会话角色的动作有效 execution 必须为 required；
 * - use 与 close 的业务 inputSchema 不得占用保留根属性 sessionId（该字段经 --session 或 MCP 独立参数传递）。
 */
export function validateSessionDeclarations(manifest: unknown): string[] {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return [];
  }
  const m = manifest as Record<string, unknown>;
  const errors: string[] = [];
  for (const [actionId, entry] of Object.entries(actionsOf(m))) {
    const role = entry.session;
    if (role === undefined) {
      continue;
    }
    const fieldPath = `actions.${actionId}.session`;
    if (!isActionSessionRole(role)) {
      const expected = ACTION_SESSION_ROLES.map((r) => `'${r}'`).join(", ");
      errors.push(`Manifest '${fieldPath}' must be one of ${expected} (received '${String(role)}')`);
      continue;
    }
    if (m.schemaVersion !== EXECUTION_SCHEMA_VERSION) {
      errors.push(
        `Manifest '${fieldPath}' requires schemaVersion ${EXECUTION_SCHEMA_VERSION} (received '${String(
          m.schemaVersion
        )}')`
      );
      continue;
    }
    const effective = describeEffectiveExecution(m, entry);
    if (effective && effective.execution !== "required") {
      errors.push(
        `Manifest '${fieldPath}' requires execution 'required' but the effective execution is ${effective.description}`
      );
    }
    if (role !== "open" && schemaDeclaresRootProperty(entry.inputSchema, RESERVED_SESSION_INPUT_FIELD)) {
      errors.push(
        `Manifest 'actions.${actionId}.inputSchema' must not declare root property '${RESERVED_SESSION_INPUT_FIELD}': it is reserved for the session reference passed via --session and exposed by MCP as a separate tool parameter`
      );
    }
  }
  return errors;
}

/** 判断对象型 inputSchema 是否在根属性或必填列表中声明了指定字段 */
function schemaDeclaresRootProperty(schema: unknown, field: string): boolean {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return false;
  }
  const properties = (schema as Record<string, unknown>).properties;
  if (properties && typeof properties === "object" && !Array.isArray(properties) && field in properties) {
    return true;
  }
  const required = (schema as Record<string, unknown>).required;
  return Array.isArray(required) && required.includes(field);
}

/**
 * 清单版本与策略声明的共用断言：loadManifest 与 loadProjectConfig 两条读取入口共用，
 * 保证目录查找、前台与 Worker 装载走同一校验路径。
 * 版本不支持抛 UNSUPPORTED_MANIFEST_SCHEMA，声明非法抛 MANIFEST_INVALID。
 */
export function assertManifestDeclarations(parsed: unknown, location: string): void {
  const schemaVersionError = validateManifestSchemaVersion(
    parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>).schemaVersion : undefined
  );
  if (schemaVersionError) {
    throw new ActionDockError(
      UNSUPPORTED_MANIFEST_SCHEMA,
      `Unsupported manifest schemaVersion in ${location}: ${schemaVersionError}`
    );
  }
  const errors = [...validateExecutionDeclarations(parsed), ...validateSessionDeclarations(parsed)];
  if (errors.length > 0) {
    throw new ActionDockError(
      MANIFEST_INVALID,
      `Invalid manifest declarations in ${location}: ${errors.join("; ")}`
    );
  }
}

/**
 * 有效执行策略的单一求值函数：依次取动作声明、包声明、direct。
 *
 * 读取、验证、目录快照、describe、执行与导出全部共用本函数。
 * 遇到非法声明抛出 MANIFEST_INVALID 并定位到字段路径，严禁静默回落为 direct；
 * 调用方应先用 loadManifest、loadProjectConfig 或 validateManifest 完成整单校验。
 */
export function resolveExecutionPolicy(
  manifest: Pick<ActionDockManifest, "schemaVersion" | "execution" | "actions"> | null | undefined,
  actionId: string
): EffectiveExecutionPolicy {
  const schemaVersion = manifest?.schemaVersion;
  const rootError = checkExecutionDeclaration(manifest?.execution, schemaVersion, "execution");
  if (rootError) {
    throw new ActionDockError(MANIFEST_INVALID, rootError);
  }
  const entry = manifest?.actions?.[actionId];
  const declared = entry && typeof entry === "object" ? entry.execution : undefined;
  const actionError = checkExecutionDeclaration(declared, schemaVersion, `actions.${actionId}.execution`);
  if (actionError) {
    throw new ActionDockError(MANIFEST_INVALID, actionError);
  }
  if (declared !== undefined) {
    return { execution: declared, source: "action" };
  }
  if (manifest?.execution !== undefined) {
    return { execution: manifest.execution, source: "package" };
  }
  return { execution: "direct", source: "default" };
}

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

  assertManifestDeclarations(parsed, `manifest at ${filePath}`);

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

  const schemaVersionError = validateManifestSchemaVersion(m.schemaVersion);
  if (schemaVersionError) {
    errors.push(`Manifest 'schemaVersion' is unsupported: ${schemaVersionError}`);
  }

  errors.push(...validateExecutionDeclarations(m), ...validateSessionDeclarations(m));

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


