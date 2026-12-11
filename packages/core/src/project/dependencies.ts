import { existsSync, globSync, readFileSync, realpathSync } from "node:fs";
import fsp from "node:fs/promises";
import { findPackageJSON } from "node:module";
import { dirname, join, matchesGlob, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  ActionDockError,
  ACTION_CANCELLED,
  DEPENDENCIES_NOT_READY,
  DEPENDENCY_INSTALL_FAILED,
  PROJECT_RECOVERY_REQUIRED,
} from "../errors";
import type { ProcessDriver } from "../process/driver";
import type { CommandExecutionResult } from "../process/command-executor";
import { runAsync, runSync } from "../storage/file-lock";
import { pathExistsAsync } from "../utils";
import { INSTALLER_LOCKFILES } from "./installer-detection";
import { runPackageManager } from "./package-manager";
import { acquireProjectLock, hasPendingTransactions } from "./transactions";

export interface EnsureProjectDependenciesOptions {
  /** 是否允许自动安装（默认依据 process.env.ACTIONDOCK_AUTO_INSTALL !== "false"） */
  install?: boolean;
  /** 取消信号 */
  signal?: AbortSignal;
  /** 进度输出回调，默认输出至 process.stderr */
  onProgress?: (message: string) => void;
  /** 自定义安装超时（毫秒），默认 5 分钟 (300,000 ms) */
  timeoutMs?: number;
  /** 可选注入的底层进程驱动（用于确定性测试） */
  processDriver?: ProcessDriver;
}

export interface EnsureProjectDependenciesResult {
  /** 是否触发并完成了安装 */
  installed: boolean;
  /** 实际安装根目录 */
  installRoot?: string;
  /** 使用的包管理器（若进行了安装） */
  packageManager?: "npm" | "bun";
}

function packageDirectoryResolveError(path: string, error: any): ActionDockError {
  return new ActionDockError(
    DEPENDENCIES_NOT_READY,
    `Cannot resolve project directory '${path}': ${error?.message || String(error)}`,
    { path, cause: error }
  );
}

function resolvePackageDirectory(packageRoot: string): string {
  const path = resolve(packageRoot);
  try {
    return realpathSync(path);
  } catch (error: any) {
    throw packageDirectoryResolveError(path, error);
  }
}

async function resolvePackageDirectoryAsync(packageRoot: string): Promise<string> {
  const path = resolve(packageRoot);
  try {
    return await fsp.realpath(path);
  } catch (error: any) {
    throw packageDirectoryResolveError(path, error);
  }
}

function readWorkspacePatterns(pkg: Record<string, any>, path: string): string[] {
  if (pkg.workspaces === undefined) return [];
  const patterns = Array.isArray(pkg.workspaces) ? pkg.workspaces : pkg.workspaces?.packages;
  if (!Array.isArray(patterns) || patterns.some((pattern) => typeof pattern !== "string" || pattern.length === 0)) {
    throw new ActionDockError(
      DEPENDENCIES_NOT_READY,
      `Invalid workspaces field in '${path}': expected an array of non-empty patterns or an object with a packages array.`,
      { path }
    );
  }
  return patterns;
}

/**
 * 自动安装策略单一判定源：显式关闭优先，其次 ACTIONDOCK_AUTO_INSTALL 环境变量。
 * 接受 install 与 allowInstall 两种历史字段名（语义等价：均为显式禁用开关）。
 * core 与 cli 各调用点统一引用本函数，策略口径变化只改一处。
 */
export function isAutoInstallAllowed(
  options?: { install?: boolean; allowInstall?: boolean }
): boolean {
  if (options?.install === false || options?.allowInstall === false) return false;
  return process.env.ACTIONDOCK_AUTO_INSTALL !== "false";
}

function normalizeWorkspacePattern(raw: string): string {
  let p = raw.replace(/\\/g, "/").trim();
  if (p.startsWith("./")) p = p.slice(2);
  if (p.endsWith("/")) p = p.slice(0, -1);
  return p;
}

/**
 * 校验指定相对路径是否匹配 npm workspaces 通配符规则。
 */
function matchesWorkspacePatterns(patterns: string[], relPath: string): boolean {
  const normRel = relPath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");

  let matched = false;
  for (const raw of patterns) {
    if (typeof raw !== "string") continue;
    const p = normalizeWorkspacePattern(raw);
    const isNeg = p.startsWith("!");
    const cleanPattern = isNeg ? p.slice(1).replace(/^\.\//, "").replace(/\/+$/, "") : p;

    if (matchesGlob(normRel, cleanPattern)) {
      if (isNeg) return false;
      matched = true;
    }
  }

  return matched;
}

/** 依赖探测 IO 适配器：供安装根解析与已有 node_modules 探测共享同步/异步驱动。 */
interface DepIOAdapter {
  exists(path: string): any;
  readOwn(path: string): any;
  readCandidate(path: string): any;
  findWorkspaceNodeModules(installRoot: string, globPattern: string, patterns: string[]): any;
}

const syncDepIO: DepIOAdapter = {
  exists: (path) => existsSync(path),
  readOwn: (path) => readValidatedPackageJsonSync(path),
  readCandidate: (path) => readValidatedPackageJsonSync(path, "workspace package.json"),
  findWorkspaceNodeModules: (installRoot, globPattern, patterns) => {
    for (const match of globSync(globPattern, { cwd: installRoot })) {
      const matchPath = join(installRoot, match);
      const memberRel = dirname(match).replace(/\\/g, "/");
      if (matchesWorkspacePatterns(patterns, memberRel) && existsSync(matchPath)) {
        return matchPath;
      }
    }
    return null;
  },
};

const asyncDepIO: DepIOAdapter = {
  exists: (path) => pathExistsAsync(path),
  readOwn: (path) => readValidatedPackageJsonAsync(path),
  readCandidate: (path) => readValidatedPackageJsonAsync(path),
  findWorkspaceNodeModules: async (installRoot, globPattern, patterns) => {
    for await (const match of fsp.glob(globPattern, { cwd: installRoot })) {
      const matchPath = join(installRoot, match);
      const memberRel = dirname(match).replace(/\\/g, "/");
      if (matchesWorkspacePatterns(patterns, memberRel) && (await pathExistsAsync(matchPath))) {
        return matchPath;
      }
    }
    return null;
  },
};

/**
 * 安装根解析决策内核（同步与异步入口共用的单一事实源，经由 runSync/runAsync 驱动）。
 */
function* resolveInstallRootMachine(
  requestedRoot: string,
  absRoot: string
): Generator<(io: DepIOAdapter) => any, {
  installRoot?: string;
  isWorkspace: boolean;
  skip: boolean;
  reason?: string;
  workspacePatterns?: string[];
}, any> {
  const isInsideNodeModules = (p: string) => p.replace(/\\/g, "/").split("/").includes("node_modules");

  if (isInsideNodeModules(requestedRoot) || isInsideNodeModules(absRoot)) {
    return { isWorkspace: false, skip: true, reason: "Inside node_modules" };
  }

  const pkgJsonPath = join(absRoot, "package.json");
  if (!(yield (io) => io.exists(pkgJsonPath))) {
    return { isWorkspace: false, skip: true, reason: "No package.json" };
  }

  const pkgJson: Record<string, any> = yield (io) => io.readOwn(pkgJsonPath);
  const ownPatterns = readWorkspacePatterns(pkgJson, pkgJsonPath);
  let current = dirname(absRoot);
  while (true) {
    const candidatePkgJson = join(current, "package.json");
    if (yield (io) => io.exists(candidatePkgJson)) {
      const candidateParsed: Record<string, any> = yield (io) => io.readCandidate(candidatePkgJson);
      const patterns = readWorkspacePatterns(candidateParsed, candidatePkgJson);
      if (patterns.length > 0 && matchesWorkspacePatterns(patterns, relative(current, absRoot))) {
        return {
          installRoot: current,
          isWorkspace: true,
          skip: false,
          workspacePatterns: patterns,
        };
      }
    }

    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return { installRoot: absRoot, isWorkspace: ownPatterns.length > 0, skip: false, workspacePatterns: ownPatterns };
}

/**
 * 解析并确定目标工程的实际安装根目录（同步入口）。
 */
export function resolveInstallRoot(packageRoot: string): {
  installRoot?: string;
  isWorkspace: boolean;
  skip: boolean;
  reason?: string;
  workspacePatterns?: string[];
} {
  const requestedRoot = resolve(packageRoot);
  const absRoot = resolvePackageDirectory(requestedRoot);
  return runSync(syncDepIO, resolveInstallRootMachine(requestedRoot, absRoot));
}

function packageJsonReadError(pkgJsonPath: string, err: any, label: string): ActionDockError {
  return new ActionDockError(
    DEPENDENCIES_NOT_READY,
    `Failed to read or parse ${label} at '${pkgJsonPath}': ${err?.message || String(err)}`,
    { path: pkgJsonPath, cause: err }
  );
}

function parseValidatedPackageJson(
  raw: string,
  pkgJsonPath: string,
  label = "package.json"
): Record<string, any> {
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch (err: any) {
    throw packageJsonReadError(pkgJsonPath, err, label);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ActionDockError(
      DEPENDENCIES_NOT_READY,
      `Invalid package.json at '${pkgJsonPath}': root must be a JSON object.`,
      { path: pkgJsonPath }
    );
  }
  return parsed;
}

/** 同步读取并断言 package.json 为对象结构。 */
function readValidatedPackageJsonSync(
  pkgJsonPath: string,
  label = "package.json"
): Record<string, any> {
  let raw: string;
  try {
    raw = readFileSync(pkgJsonPath, "utf-8");
  } catch (err: any) {
    throw packageJsonReadError(pkgJsonPath, err, label);
  }
  return parseValidatedPackageJson(raw, pkgJsonPath, label);
}

/** 异步读取并断言 package.json 为对象结构。 */
async function readValidatedPackageJsonAsync(pkgJsonPath: string): Promise<Record<string, any>> {
  let raw: string;
  try {
    raw = await fsp.readFile(pkgJsonPath, "utf-8");
  } catch (err: any) {
    throw packageJsonReadError(pkgJsonPath, err, "package.json");
  }
  return parseValidatedPackageJson(raw, pkgJsonPath);
}

/**
 * 物化检查决策内核（同步与异步入口共用的单一事实源）。
 *
 * 判定设计契约：
 * - 仅检查 package.json 中的 dependencies 生产依赖；
 * - 校验 dependencies 与 optionalDependencies 的记录对象结构，杜绝数组或无效数据；
 * - 使用 Object.hasOwn 判定可选依赖排除，防止原型属性污染及误判；
 * - optionalDependencies 缺失不视为必须安装；同名条目在 optionalDependencies 中声明时覆盖 dependencies；
 * - 使用 node:module.findPackageJSON 仅探测依赖包元数据是否存在，不代表完整依赖加载健康；
 * - 仅模块未找到（ERR_MODULE_NOT_FOUND）归类为 missing，读取权限与损坏配置等错误必须向外显式抛出；
 * - 无需检查全部传递依赖。
 */
function evaluateDependenciesMaterialized(
  pkgJson: Record<string, any>,
  pkgJsonPath: string
): {
  ready: boolean;
  missing: string[];
  requiredCount: number;
} {
  for (const field of ["dependencies", "optionalDependencies"] as const) {
    const record = pkgJson[field];
    if (record !== undefined && (typeof record !== "object" || record === null || Array.isArray(record))) {
      throw new ActionDockError(
        DEPENDENCIES_NOT_READY,
        `Invalid '${field}' field in '${pkgJsonPath}': expected an object record.`,
        { path: pkgJsonPath }
      );
    }
  }

  const dependencies: Record<string, string> = pkgJson.dependencies ?? {};
  const optionalDependencies: Record<string, string> = pkgJson.optionalDependencies ?? {};
  for (const [field, entries] of [["dependencies", dependencies], ["optionalDependencies", optionalDependencies]] as const) {
    for (const [name, specifier] of Object.entries(entries)) {
      if (typeof specifier !== "string" || specifier.length === 0) {
        throw new ActionDockError(
          DEPENDENCIES_NOT_READY,
          `Invalid '${field}.${name}' in '${pkgJsonPath}': dependency specifier must be a non-empty string.`,
          { path: pkgJsonPath, field, dependency: name }
        );
      }
    }
  }

  const requiredDeps = Object.keys(dependencies).filter(
    (dep) => !Object.hasOwn(optionalDependencies, dep)
  );

  if (requiredDeps.length === 0) {
    return { ready: true, missing: [], requiredCount: 0 };
  }

  const missing: string[] = [];
  const baseHref = pathToFileURL(pkgJsonPath).href;

  for (const dep of requiredDeps) {
    try {
      const found = findPackageJSON(dep, baseHref);
      if (!found) {
        missing.push(dep);
      }
    } catch (err: any) {
      if (err?.code === "ERR_MODULE_NOT_FOUND" || err?.code === "MODULE_NOT_FOUND") {
        missing.push(dep);
      } else {
        throw new ActionDockError(
          DEPENDENCIES_NOT_READY,
          `Failed to resolve dependency '${dep}' from '${pkgJsonPath}': ${err?.message || String(err)}`,
          { dependency: dep, path: pkgJsonPath, cause: err }
        );
      }
    }
  }

  return {
    ready: missing.length === 0,
    missing,
    requiredCount: requiredDeps.length,
  };
}

/**
 * 检查当前包声明的必需直接生产依赖是否已在 node_modules 中物化（同步入口）。
 * 决策内核与异步版共享 evaluateDependenciesMaterialized 单一事实源，
 * 本入口仅提供同步 IO 适配（existsSync/readFileSync/realpathSync）。
 */
export function checkDependenciesMaterialized(packageRoot: string): {
  ready: boolean;
  missing: string[];
  requiredCount: number;
} {
  const absRoot = resolvePackageDirectory(packageRoot);
  const pkgJsonPath = join(absRoot, "package.json");
  if (!existsSync(pkgJsonPath)) {
    return { ready: true, missing: [], requiredCount: 0 };
  }

  const pkgJson = readValidatedPackageJsonSync(pkgJsonPath);
  return evaluateDependenciesMaterialized(pkgJson, pkgJsonPath);
}

/**
 * 已有 node_modules 探测状态机（同步与异步入口共用单一事实源）。
 * 覆盖安装根、packageRoot 到 installRoot 祖先链与声明工作区成员目录。
 */
function* findExistingNodeModulesMachine(
  installRoot: string,
  packageRoot: string,
  isWorkspace: boolean,
  patterns: string[] = []
): Generator<(io: DepIOAdapter) => any, string | null, any> {
  const rootNm = join(installRoot, "node_modules");
  if (yield (io) => io.exists(rootNm)) {
    return rootNm;
  }

  const rootAbs = resolve(installRoot);
  let curr = resolve(packageRoot);
  while (curr.startsWith(rootAbs)) {
    const nm = join(curr, "node_modules");
    if (nm !== rootNm && (yield (io) => io.exists(nm))) {
      return nm;
    }
    if (curr === rootAbs) break;
    const parent = dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }

  if (isWorkspace && patterns.length > 0) {
    for (const raw of patterns) {
      if (typeof raw !== "string") continue;
      const p = normalizeWorkspacePattern(raw);
      if (p.startsWith("!")) continue;

      try {
        const matchPath: string | null = yield (io) =>
          io.findWorkspaceNodeModules(installRoot, `${p}/node_modules`, patterns);
        if (matchPath) {
          return matchPath;
        }
      } catch (error: any) {
        throw new ActionDockError(
          DEPENDENCIES_NOT_READY,
          `Cannot inspect workspace dependency directories in '${installRoot}': ${error?.message || String(error)}`,
          { installRoot, pattern: p, cause: error }
        );
      }
    }
  }

  return null;
}

/**
 * 检查目标工程链、安装根及声明工作区成员中是否存在已有的 node_modules 目录（同步版）。
 * 执行分发链路专用：锁获取到 spawn 同步窗口内使用，无事件循环让出点。
 */
function findExistingNodeModules(
  installRoot: string,
  packageRoot: string,
  isWorkspace: boolean,
  patterns: string[] = []
): string | null {
  return runSync(syncDepIO, findExistingNodeModulesMachine(installRoot, packageRoot, isWorkspace, patterns));
}

/**
 * 检查目标工程链、安装根及声明工作区成员中是否存在已有的 node_modules 目录（异步版）。
 * 工作区成员扫描走 fs/promises glob 迭代器，供长驻异步链路使用。
 */
export async function findExistingNodeModulesAsync(
  installRoot: string,
  packageRoot: string,
  isWorkspace: boolean,
  patterns: string[] = []
): Promise<string | null> {
  return runAsync(asyncDepIO, findExistingNodeModulesMachine(installRoot, packageRoot, isWorkspace, patterns));
}

/**
 * 解析并确定目标工程的实际安装根目录（异步版）。
 */
export async function resolveInstallRootAsync(packageRoot: string): Promise<{
  installRoot?: string;
  isWorkspace: boolean;
  skip: boolean;
  reason?: string;
  workspacePatterns?: string[];
}> {
  const requestedRoot = resolve(packageRoot);
  const absRoot = await resolvePackageDirectoryAsync(requestedRoot);
  return runAsync(asyncDepIO, resolveInstallRootMachine(requestedRoot, absRoot));
}

/**
 * 检查当前包声明的必需直接生产依赖是否已在 node_modules 中物化（异步版）。
 * 决策内核与同步版共享 evaluateDependenciesMaterialized 单一事实源；
 * package.json 读取走 fs/promises，依赖探测仍委托 node:module.findPackageJSON
 * （解析器单一事实源，无异步变体）。
 */
export async function checkDependenciesMaterializedAsync(packageRoot: string): Promise<{
  ready: boolean;
  missing: string[];
  requiredCount: number;
}> {
  const absRoot = await resolvePackageDirectoryAsync(packageRoot);
  const pkgJsonPath = join(absRoot, "package.json");
  if (!(await pathExistsAsync(pkgJsonPath))) {
    return { ready: true, missing: [], requiredCount: 0 };
  }

  const pkgJson = await readValidatedPackageJsonAsync(pkgJsonPath);
  return evaluateDependenciesMaterialized(pkgJson, pkgJsonPath);
}

export interface PackageManagerPlan {
  /** 决策选定的包管理器 */
  manager: "npm" | "bun";
  /** 安装根是否存在该管理器对应的锁文件 */
  hasLock: boolean;
  /** 该管理器在当前锁状态下应执行的安装参数 */
  args: string[];
}

/** 锁文件归属探测结果（各包管理器独立布尔视图） */
export interface LockfilePresence {
  npm: boolean;
  bun: boolean;
  pnpm: boolean;
  yarn: boolean;
}

/** 锁文件到包管理器的归属映射（npm/bun 条目源自 installer-detection 单一事实源）。 */
const LOCKFILE_MANAGER_ENTRIES: ReadonlyArray<{
  file: string;
  manager: keyof LockfilePresence;
}> = [
  ...INSTALLER_LOCKFILES.flatMap(({ installer, lockFiles }) =>
    lockFiles.map((file) => ({ file, manager: installer }))
  ),
  { file: "pnpm-lock.yaml", manager: "pnpm" },
  { file: "yarn.lock", manager: "yarn" },
];

/**
 * 同步探测目录下各包管理器锁文件的存在性（锁文件归属判定单一事实源）。
 * 仅供同步链路使用；异步链路必须改用 detectLockfilesAsync。
 */
export function detectLockfilesSync(installRoot: string): LockfilePresence {
  const result: LockfilePresence = { npm: false, bun: false, pnpm: false, yarn: false };
  for (const { file, manager } of LOCKFILE_MANAGER_ENTRIES) {
    if (!result[manager] && existsSync(join(installRoot, file))) {
      result[manager] = true;
    }
  }
  return result;
}

/** 异步探测目录下各包管理器锁文件的存在性（fs/promises，不阻塞事件循环）。 */
export async function detectLockfilesAsync(installRoot: string): Promise<LockfilePresence> {
  const result: LockfilePresence = { npm: false, bun: false, pnpm: false, yarn: false };
  for (const { file, manager } of LOCKFILE_MANAGER_ENTRIES) {
    if (!result[manager] && (await pathExistsAsync(join(installRoot, file)))) {
      result[manager] = true;
    }
  }
  return result;
}

/**
 * 解析 package.json 的 packageManager 声明字段（同步与异步读取分支共用的解析单一事实源）。
 */
function parseDeclaredPackageManager(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const match = raw.trim().match(/^([a-z0-9_-]+)/i);
  return match ? match[1].toLowerCase() : undefined;
}

function declaredPackageManagerReadError(rootPkgJsonPath: string, error: any): ActionDockError {
  return new ActionDockError(
    DEPENDENCIES_NOT_READY,
    `Cannot read package manager declaration at '${rootPkgJsonPath}': ${error?.message || String(error)}`,
    { path: rootPkgJsonPath, cause: error }
  );
}

/** 同步读取安装根 package.json 的 packageManager 声明。 */
function readDeclaredPackageManagerSync(installRoot: string): string | undefined {
  const rootPkgJsonPath = join(installRoot, "package.json");
  if (!existsSync(rootPkgJsonPath)) return undefined;
  try {
    return parseDeclaredPackageManager(JSON.parse(readFileSync(rootPkgJsonPath, "utf-8"))?.packageManager);
  } catch (error: any) {
    throw declaredPackageManagerReadError(rootPkgJsonPath, error);
  }
}

/** 异步读取安装根 package.json 的 packageManager 声明。 */
async function readDeclaredPackageManagerAsync(installRoot: string): Promise<string | undefined> {
  const rootPkgJsonPath = join(installRoot, "package.json");
  if (!(await pathExistsAsync(rootPkgJsonPath))) return undefined;
  try {
    return parseDeclaredPackageManager(JSON.parse(await fsp.readFile(rootPkgJsonPath, "utf-8"))?.packageManager);
  } catch (error: any) {
    throw declaredPackageManagerReadError(rootPkgJsonPath, error);
  }
}

/**
 * 包管理器安装决策内核（同步与异步入口共用的单一事实源）。
 *
 * 决策契约（优先级从高到低）：
 * - 环境变量 ACTIONDOCK_INSTALLER 显式指定 > package.json packageManager 声明 > 锁文件归属 > 默认 npm；
 * - 多锁文件冲突、声明与环境变量互相冲突、声明或环境变量为不支持的工具时，一律显式拒绝；
 * - 检测到 pnpm 或 yarn 工程时引导手动准备，不自动安装；
 * - 有锁走冻结安装（npm ci / bun --frozen-lockfile），无锁走普通生产安装。
 */
function decidePackageManagerPlan(
  installRoot: string,
  locks: LockfilePresence,
  declaredPm: string | undefined,
  env: Record<string, string | undefined>
): PackageManagerPlan {
  const lockTypes: string[] = [];
  if (locks.npm) lockTypes.push("npm");
  if (locks.bun) lockTypes.push("bun");
  if (locks.pnpm) lockTypes.push("pnpm");
  if (locks.yarn) lockTypes.push("yarn");

  // 检测多锁文件冲突（即便设置 ACTIONDOCK_INSTALLER 也严禁忽略明确锁文件冲突）
  if (lockTypes.length > 1) {
    throw new ActionDockError(
      DEPENDENCY_INSTALL_FAILED,
      `Conflicting lockfiles found in '${installRoot}' (${lockTypes.join(", ")} lockfiles exist). Please clean up conflicting lockfiles.`,
      { stage: "planner", installRoot, conflictingManagers: lockTypes }
    );
  }

  const rootPkgJsonPath = join(installRoot, "package.json");

  if (declaredPm === "pnpm" || (locks.pnpm && lockTypes.length === 1)) {
    throw new ActionDockError(
      DEPENDENCIES_NOT_READY,
      `Detected pnpm project (${locks.pnpm ? "pnpm-lock.yaml found" : `packageManager: '${declaredPm}'`}) in '${installRoot}'. Automatic installation only supports npm and bun. Please install dependencies manually using pnpm.`,
      { stage: "planner", installRoot, manager: "pnpm" }
    );
  }

  if (declaredPm === "yarn" || (locks.yarn && lockTypes.length === 1)) {
    throw new ActionDockError(
      DEPENDENCIES_NOT_READY,
      `Detected yarn project (${locks.yarn ? "yarn.lock found" : `packageManager: '${declaredPm}'`}) in '${installRoot}'. Automatic installation only supports npm and bun. Please install dependencies manually using yarn.`,
      { stage: "planner", installRoot, manager: "yarn" }
    );
  }

  if (declaredPm && declaredPm !== "npm" && declaredPm !== "bun") {
    throw new ActionDockError(
      DEPENDENCY_INSTALL_FAILED,
      `Unsupported packageManager '${declaredPm}' declared in '${rootPkgJsonPath}'. Automatic installation only supports npm and bun.`,
      { stage: "planner", installRoot, manager: declaredPm }
    );
  }

  if (declaredPm && lockTypes.length === 1) {
    const lockPm = lockTypes[0];
    if (declaredPm !== lockPm) {
      throw new ActionDockError(
        DEPENDENCY_INSTALL_FAILED,
        `Declared packageManager '${declaredPm}' conflicts with existing ${lockPm} lockfile in '${installRoot}'.`,
        { stage: "planner", installRoot, declaredManager: declaredPm, lockManager: lockPm }
      );
    }
  }

  const envInstaller = env.ACTIONDOCK_INSTALLER?.trim();
  if (envInstaller) {
    if (envInstaller !== "npm" && envInstaller !== "bun") {
      throw new ActionDockError(
        DEPENDENCY_INSTALL_FAILED,
        `Unsupported ACTIONDOCK_INSTALLER '${envInstaller}'. Allowed values: npm, bun.`
      );
    }
    if (lockTypes.length === 1 && envInstaller !== lockTypes[0]) {
      throw new ActionDockError(
        DEPENDENCY_INSTALL_FAILED,
        `Explicit ACTIONDOCK_INSTALLER '${envInstaller}' conflicts with existing ${lockTypes[0]} lockfile in '${installRoot}'.`,
        { stage: "planner", installRoot, envInstaller, lockManager: lockTypes[0] }
      );
    }
    if (declaredPm && envInstaller !== declaredPm) {
      throw new ActionDockError(
        DEPENDENCY_INSTALL_FAILED,
        `Explicit ACTIONDOCK_INSTALLER '${envInstaller}' conflicts with declared packageManager '${declaredPm}' in '${installRoot}'.`,
        { stage: "planner", installRoot, envInstaller, declaredManager: declaredPm }
      );
    }
  }

  let manager: "npm" | "bun";
  let hasLock = false;

  if (envInstaller) {
    manager = envInstaller as "npm" | "bun";
    hasLock = manager === "npm" ? locks.npm : locks.bun;
  } else if (declaredPm) {
    manager = declaredPm as "npm" | "bun";
    hasLock = manager === "npm" ? locks.npm : locks.bun;
  } else if (locks.bun) {
    manager = "bun";
    hasLock = true;
  } else if (locks.npm) {
    manager = "npm";
    hasLock = true;
  } else {
    manager = "npm";
    hasLock = false;
  }

  let args: string[];
  if (manager === "npm") {
    if (hasLock) {
      args = ["ci", "--omit=dev", "--ignore-scripts"];
    } else {
      args = ["install", "--omit=dev", "--ignore-scripts"];
    }
  } else {
    if (hasLock) {
      args = ["install", "--production", "--frozen-lockfile", "--ignore-scripts"];
    } else {
      args = ["install", "--production", "--ignore-scripts"];
    }
  }

  return { manager, hasLock, args };
}

/**
 * 解析安装根的包管理器安装决策（同步入口）。
 * 决策内核与异步版共享 decidePackageManagerPlan 单一事实源；
 * 锁文件探测与 packageManager 声明读取走同步 IO，仅供同步链路使用。
 *
 * @param installRoot 安装根目录
 * @param env 环境变量视图（默认 process.env，测试可注入确定性环境）
 */
export function resolvePackageManagerPlan(
  installRoot: string,
  env: Record<string, string | undefined> = process.env
): PackageManagerPlan {
  return decidePackageManagerPlan(
    installRoot,
    detectLockfilesSync(installRoot),
    readDeclaredPackageManagerSync(installRoot),
    env
  );
}

/**
 * 解析安装根的包管理器安装决策（异步入口，执行分发链路专用）。
 * 决策内核与同步版共享 decidePackageManagerPlan 单一事实源；
 * 锁文件探测与 packageManager 声明读取走 fs/promises，不阻塞事件循环。
 *
 * @param installRoot 安装根目录
 * @param env 环境变量视图（默认 process.env，测试可注入确定性环境）
 */
export async function resolvePackageManagerPlanAsync(
  installRoot: string,
  env: Record<string, string | undefined> = process.env
): Promise<PackageManagerPlan> {
  return decidePackageManagerPlan(
    installRoot,
    await detectLockfilesAsync(installRoot),
    await readDeclaredPackageManagerAsync(installRoot),
    env
  );
}

/**
 * 阶段函数：安装前的可安装断言（信号、悬空事务），锁前与锁内复用同一单一事实源。
 */
function assertInstallable(args: {
  installRoot: string;
  signal?: AbortSignal;
}): void {
  const { installRoot, signal } = args;
  if (signal?.aborted) {
    throw new ActionDockError(
      ACTION_CANCELLED,
      "Dependency installation was cancelled before starting."
    );
  }

  if (hasPendingTransactions(installRoot)) {
    throw new ActionDockError(
      PROJECT_RECOVERY_REQUIRED,
      `PROJECT_RECOVERY_REQUIRED: Project at '${installRoot}' has pending transactions requiring recovery before installing dependencies.`
    );
  }
}

/**
 * 阶段函数：执行包管理器安装并完成错误码映射（取消/超时/失败统一转译）。
 */
async function executeInstall(args: {
  installRoot: string;
  plan: ReturnType<typeof resolvePackageManagerPlan>;
  options: EnsureProjectDependenciesOptions;
  reportProgress: (msg: string) => void;
}): Promise<void> {
  const { installRoot, plan, options, reportProgress } = args;
  const pm = plan.manager;
  const planArgs = plan.args;

  reportProgress(
    `[actiondock] Installing dependencies in ${installRoot} (${pm} ${planArgs.join(" ")})...\n`
  );

  const timeoutMs = options.timeoutMs ?? 300_000;
  const env: Record<string, string | undefined> = {
    ...process.env,
    npm_config_allow_scripts: "",
    NPM_CONFIG_ALLOW_SCRIPTS: "",
    npm_config_ignore_scripts: "true",
    NPM_CONFIG_IGNORE_SCRIPTS: "true",
  };

  let procResult: CommandExecutionResult;
  try {
    procResult = await runPackageManager(pm, planArgs, {
      cwd: installRoot,
      env,
      timeoutMs,
      signal: options.signal,
      driver: options.processDriver,
      onOutput: (_stream, text) => {
        reportProgress(text);
      },
    });
  } catch (err: any) {
    if (err?.code === "PROCESS_CANCELLED" || err?.name === "AbortError" || options.signal?.aborted) {
      throw new ActionDockError(
        ACTION_CANCELLED,
        `Dependency installation in '${installRoot}' was cancelled by signal.`,
        { stage: "install", manager: pm, cwd: installRoot, cause: err }
      );
    }
    if (err?.code === "PROCESS_TIMEOUT") {
      throw new ActionDockError(
        DEPENDENCY_INSTALL_FAILED,
        `Dependency installation timed out after ${timeoutMs}ms in '${installRoot}'.`,
        { stage: "install", manager: pm, cwd: installRoot, timeoutMs, cause: err }
      );
    }
    if (err instanceof ActionDockError && err.code === DEPENDENCY_INSTALL_FAILED) {
      throw err;
    }
    throw new ActionDockError(
      DEPENDENCY_INSTALL_FAILED,
      `Dependency installation failed in '${installRoot}': ${err?.message || String(err)}`,
      { stage: "install", manager: pm, cwd: installRoot, cause: err }
    );
  }

  if (procResult.status !== 0) {
    if (procResult.status === 130 || procResult.signal === "SIGINT" || options.signal?.aborted) {
      throw new ActionDockError(
        ACTION_CANCELLED,
        `Dependency installation in '${installRoot}' was cancelled by signal.`,
        { stage: "install", manager: pm, cwd: installRoot, status: procResult.status, signal: procResult.signal }
      );
    }
    const errMsg = (procResult.stderr || procResult.stdout || `Exit code ${procResult.status}`).trim();
    throw new ActionDockError(
      DEPENDENCY_INSTALL_FAILED,
      `Dependency installation failed in '${installRoot}':\n${errMsg}`,
      {
        stage: "install",
        installRoot,
        manager: pm,
        status: procResult.status,
        stderr: procResult.stderr,
        stdout: procResult.stdout,
      }
    );
  }
}

/**
 * 阶段函数：安装后检验，必需直接生产依赖元数据已物化。
 */
async function verifyPostInstall(args: {
  installRoot: string;
  packageRoot: string;
}): Promise<void> {
  const { installRoot, packageRoot } = args;
  const postStatus = await checkDependenciesMaterializedAsync(packageRoot);
  if (!postStatus.ready) {
    throw new ActionDockError(
      DEPENDENCY_INSTALL_FAILED,
      `Dependencies in '${packageRoot}' are still not resolvable after installation: ${postStatus.missing.join(", ")}`,
      {
        stage: "post-install-verify",
        installRoot,
        packageRoot,
        missingDependencies: postStatus.missing,
      }
    );
  }
}

/**
 * 确保项目所需生产依赖处于就绪状态。
 *
 * 核心设计原则：
 * - 仅在所需必需生产依赖未物化、且安装根及工作区未探测到已有依赖目录时自动触发首次依赖安装；
 * - 已有 node_modules 但依赖缺失或损坏时不自动重建，抛出 DEPENDENCIES_NOT_READY 并提供修复指引；
 * - 明确禁止安装时（--no-install 或 ACTIONDOCK_AUTO_INSTALL=false），抛出 DEPENDENCIES_NOT_READY；
 * - 存在未恢复的悬空事务时，抛出 PROJECT_RECOVERY_REQUIRED；
 * - 取消信号生效时抛出 ACTION_CANCELLED；
 * - 受工程排他锁保护，并发冲突时抛出 PROJECT_BUSY。
 *
 * @param packageRoot 目标包根目录
 * @param options 执行选项
 */
export async function ensureProjectDependencies(
  requestedPackageRoot: string,
  options: EnsureProjectDependenciesOptions = {}
): Promise<EnsureProjectDependenciesResult> {
  // 执行分发链路：安装根解析与物化检查复用同步实现（决策内核与异步版共享单一事实源）。
  // 关键约束：从工程锁获取到底层 spawn 之间严禁引入事件循环让出点，
  // 保证取消信号只能落在 spawn 之前（锁前拒绝 ACTION_CANCELLED）或 spawn 之后
  // （统一 terminate 清理路径），维持取消清理时序与基线语义完全一致；
  // 异步探测实现保留给宿主初始化与事务恢复等长驻异步链路。
  const rootResolution = resolveInstallRoot(requestedPackageRoot);
  if (rootResolution.skip || !rootResolution.installRoot) {
    return { installed: false };
  }

  const packageRoot = resolvePackageDirectory(requestedPackageRoot);
  const installRoot = rootResolution.installRoot;

  // 1. 快速检查：若必需生产依赖已物化，直接返回无需持锁
  const initialStatus = checkDependenciesMaterialized(packageRoot);
  if (initialStatus.ready) {
    return { installed: false, installRoot };
  }

  // 2. 依赖未就绪场景判定
  const existingNm = findExistingNodeModules(
    installRoot,
    packageRoot,
    rootResolution.isWorkspace,
    rootResolution.workspacePatterns
  );
  const allowInstall = isAutoInstallAllowed(options);

  if (existingNm) {
    throw new ActionDockError(
      DEPENDENCIES_NOT_READY,
      `Dependencies in '${packageRoot}' are not ready. Missing direct production dependencies: ${initialStatus.missing.join(", ")}. Existing node_modules found in '${existingNm}', but required packages are missing or damaged. Please run 'npm install' or 'bun install' manually in '${installRoot}'.`,
      {
        stage: "existing-node-modules-check",
        installRoot,
        packageRoot,
        existingNodeModules: existingNm,
        missingDependencies: initialStatus.missing,
        hint: `Run 'npm install' or 'bun install' manually in '${installRoot}'.`,
      }
    );
  }

  if (!allowInstall) {
    throw new ActionDockError(
      DEPENDENCIES_NOT_READY,
      `Dependencies in '${packageRoot}' are not ready. Missing direct production dependencies: ${initialStatus.missing.join(", ")}. Automatic installation is disabled (--no-install or ACTIONDOCK_AUTO_INSTALL=false). Please run 'npm install' or 'bun install' in '${installRoot}'.`,
      {
        stage: "first-install-check",
        installRoot,
        packageRoot,
        missingDependencies: initialStatus.missing,
        hint: `Run 'npm install' or 'bun install' in '${installRoot}'.`,
      }
    );
  }

  // 3. 检查悬空事务与提前取消（锁前与锁内复用同一断言单一事实源）
  assertInstallable({ installRoot, signal: options.signal });

  // 4. 获取工程排他锁并在锁内复核状态
  const releaseLock = acquireProjectLock(installRoot);

  try {
    assertInstallable({ installRoot, signal: options.signal });

    const lockedStatus = checkDependenciesMaterialized(packageRoot);
    if (lockedStatus.ready) {
      return { installed: false, installRoot };
    }

    const lockedExistingNm = findExistingNodeModules(
      installRoot,
      packageRoot,
      rootResolution.isWorkspace,
      rootResolution.workspacePatterns
    );
    if (lockedExistingNm) {
      throw new ActionDockError(
        DEPENDENCIES_NOT_READY,
        `Dependencies in '${packageRoot}' are not ready. Existing node_modules found in '${lockedExistingNm}' after lock acquisition, but required packages are missing. Run 'npm install' or 'bun install' manually in '${installRoot}'.`,
        {
          stage: "locked-node-modules-check",
          installRoot,
          packageRoot,
          existingNodeModules: lockedExistingNm,
          missingDependencies: lockedStatus.missing,
          hint: `Run 'npm install' or 'bun install' manually in '${installRoot}'.`,
        }
      );
    }

    // 5. 包管理器决策与安装参数规划
    const plan = resolvePackageManagerPlan(installRoot);
    const pm = plan.manager;

    const reportProgress = (msg: string) => {
      try {
        if (options.onProgress) {
          options.onProgress(msg);
        } else {
          process.stderr.write(msg);
        }
      } catch (error: any) {
        throw new ActionDockError(
          DEPENDENCY_INSTALL_FAILED,
          `Cannot report dependency installation progress: ${error?.message || String(error)}`,
          { stage: "progress", installRoot, manager: pm, cause: error }
        );
      }
    };

    // 执行安装（含错误码映射）与安装后检验均委托阶段函数
    await executeInstall({ installRoot, plan, options, reportProgress });
    await verifyPostInstall({ installRoot, packageRoot });

    return { installed: true, installRoot, packageManager: pm };
  } finally {
    releaseLock();
  }
}
