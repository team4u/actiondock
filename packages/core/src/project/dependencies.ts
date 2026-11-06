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
import { pathExistsAsync } from "../utils";
import {
  runPackageManager,
} from "./package-manager";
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

function resolvePackageDirectory(packageRoot: string): string {
  const path = resolve(packageRoot);
  try {
    return realpathSync(path);
  } catch (error: any) {
    throw new ActionDockError(
      DEPENDENCIES_NOT_READY,
      `Cannot resolve project directory '${path}': ${error?.message || String(error)}`,
      { path, cause: error }
    );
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

/**
 * 校验指定相对路径是否匹配 npm workspaces 通配符规则。
 *
 * 契约：
 * - 支持正向规则与负向排除规则（以 ! 开头）；
 * - 路径与规则统一规范化（去除前导 ./ 与末尾 /）；
 * - 正向规则匹配且未被负向排除时判定为匹配。
 */
function matchesWorkspacePatterns(patterns: string[], relPath: string): boolean {
  const normRel = relPath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");

  let matched = false;
  for (const raw of patterns) {
    if (typeof raw !== "string") continue;
    let p = raw.replace(/\\/g, "/").trim();
    if (p.startsWith("./")) p = p.slice(2);
    if (p.endsWith("/")) p = p.slice(0, -1);

    const isNeg = p.startsWith("!");
    const cleanPattern = isNeg ? p.slice(1).replace(/^\.\//, "").replace(/\/+$/, "") : p;

    if (isNeg) {
      if (matchesGlob(normRel, cleanPattern)) {
        return false;
      }
    } else {
      if (matchesGlob(normRel, cleanPattern)) {
        matched = true;
      }
    }
  }

  return matched;
}

/**
 * 安装根解析 IO 适配器：同步与异步入口仅注入各自的磁盘访问实现，
 * 决策逻辑（node_modules 边界、工作区归属、返回值构造）收敛在共享生成器内核。
 */
interface InstallRootIOAdapter {
  exists(path: string): any;
  readOwn(path: string): any;
  readCandidate(path: string): any;
}

/** 同步 IO 适配器：自身与候选 package.json 错误文案分别保留历史措辞。 */
const syncInstallRootIO: InstallRootIOAdapter = {
  exists: (path) => existsSync(path),
  readOwn: (path) => readValidatedPackageJsonSync(path),
  readCandidate: (path) => readValidatedWorkspacePackageJsonSync(path),
};

/** 异步 IO 适配器：目录探测走 fs/promises，读取共用异步校验单一事实源。 */
const asyncInstallRootIO: InstallRootIOAdapter = {
  exists: (path) => pathExistsAsync(path),
  readOwn: (path) => readValidatedPackageJsonAsync(path),
  readCandidate: (path) => readValidatedPackageJsonAsync(path),
};

/**
 * 安装根解析决策内核（同步与异步入口共用的单一事实源，生成器驱动模式）。
 *
 * 归属规则：
 * - 位于 node_modules 目录内的包（包括经符号链接指向物理 node_modules 的情形），直接跳过（不在其内部再执行安装）；
 * - 无 package.json 的工程，直接跳过（保留无外部依赖合法工程的运行路径）；
 * - 工作区子包：校验上级 package.json.workspaces 归属，确属工作区子包时使用工作区根目录；
 * - 仅接受实际 workspace 声明归属，不因祖先存在锁文件误认工作区根；
 * - 校验 package.json 及 workspaces 声明类型，严禁吞没 JSON 解析与 I/O 异常；
 * - 独立包：使用自身 package.json 所在目录作为安装根。
 *
 * 生成器产出待执行的 IO 操作（接收适配器并返回结果），由同步或异步驱动推进。
 */
function* resolveInstallRootMachine(
  requestedRoot: string,
  absRoot: string
): Generator<(io: InstallRootIOAdapter) => any, {
  installRoot?: string;
  isWorkspace: boolean;
  skip: boolean;
  reason?: string;
  workspacePatterns?: string[];
}, any> {
  const isInsideNodeModules = (p: string) => {
    const parts = p.replace(/\\/g, "/").split("/");
    return parts.includes("node_modules");
  };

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
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return { installRoot: absRoot, isWorkspace: ownPatterns.length > 0, skip: false, workspacePatterns: ownPatterns };
}

/** 同步驱动：逐次以同步适配器推进决策生成器。 */
function driveInstallRootSync(
  machine: Generator<(io: InstallRootIOAdapter) => any, any, any>
): any {
  let result = machine.next();
  while (!result.done) {
    result = machine.next(result.value(syncInstallRootIO));
  }
  return result.value;
}

/** 异步驱动：逐次 await 异步适配器推进决策生成器。 */
async function driveInstallRootAsync(
  machine: Generator<(io: InstallRootIOAdapter) => any, any, any>
): Promise<any> {
  let result = machine.next();
  while (!result.done) {
    result = machine.next(await result.value(asyncInstallRootIO));
  }
  return result.value;
}

/**
 * 解析并确定目标工程的实际安装根目录。
 * 决策内核与异步版共享 resolveInstallRootMachine 单一事实源，
 * 本入口仅提供同步 IO 驱动（错误文案与历史行为完全一致）。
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
  return driveInstallRootSync(resolveInstallRootMachine(requestedRoot, absRoot));
}

/** 同步读取并断言候选 workspace package.json（错误文案与同步版历史行为一致）。 */
function readValidatedWorkspacePackageJsonSync(pkgJsonPath: string): Record<string, any> {
  let candidateParsed: any;
  try {
    const raw = readFileSync(pkgJsonPath, "utf-8");
    candidateParsed = JSON.parse(raw);
  } catch (err: any) {
    throw new ActionDockError(
      DEPENDENCIES_NOT_READY,
      `Failed to read or parse workspace package.json at '${pkgJsonPath}': ${err?.message || String(err)}`,
      { path: pkgJsonPath, cause: err }
    );
  }
  if (
    !candidateParsed ||
    typeof candidateParsed !== "object" ||
    Array.isArray(candidateParsed)
  ) {
    throw new ActionDockError(
      DEPENDENCIES_NOT_READY,
      `Invalid package.json at '${pkgJsonPath}': root must be a JSON object.`,
      { path: pkgJsonPath }
    );
  }
  return candidateParsed;
}

/** 同步读取并断言 package.json 为对象结构（与异步分支共用错误语义）。 */
function readValidatedPackageJsonSync(pkgJsonPath: string): Record<string, any> {
  let pkgJson: Record<string, any>;
  try {
    const raw = readFileSync(pkgJsonPath, "utf-8");
    pkgJson = JSON.parse(raw);
  } catch (err: any) {
    throw new ActionDockError(
      DEPENDENCIES_NOT_READY,
      `Failed to read or parse package.json at '${pkgJsonPath}': ${err?.message || String(err)}`,
      { path: pkgJsonPath, cause: err }
    );
  }
  if (!pkgJson || typeof pkgJson !== "object" || Array.isArray(pkgJson)) {
    throw new ActionDockError(
      DEPENDENCIES_NOT_READY,
      `Invalid package.json at '${pkgJsonPath}': root must be a JSON object.`,
      { path: pkgJsonPath }
    );
  }
  return pkgJson;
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
  if (pkgJson.dependencies !== undefined) {
    if (
      typeof pkgJson.dependencies !== "object" ||
      pkgJson.dependencies === null ||
      Array.isArray(pkgJson.dependencies)
    ) {
      throw new ActionDockError(
        DEPENDENCIES_NOT_READY,
        `Invalid 'dependencies' field in '${pkgJsonPath}': expected an object record.`,
        { path: pkgJsonPath }
      );
    }
  }

  if (pkgJson.optionalDependencies !== undefined) {
    if (
      typeof pkgJson.optionalDependencies !== "object" ||
      pkgJson.optionalDependencies === null ||
      Array.isArray(pkgJson.optionalDependencies)
    ) {
      throw new ActionDockError(
        DEPENDENCIES_NOT_READY,
        `Invalid 'optionalDependencies' field in '${pkgJsonPath}': expected an object record.`,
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

/** 异步解析包目录真实路径（语义与同步版一致：解析失败转译为 DEPENDENCIES_NOT_READY）。 */
async function resolvePackageDirectoryAsync(packageRoot: string): Promise<string> {
  const path = resolve(packageRoot);
  try {
    return await fsp.realpath(path);
  } catch (error: any) {
    throw new ActionDockError(
      DEPENDENCIES_NOT_READY,
      `Cannot resolve project directory '${path}': ${error?.message || String(error)}`,
      { path, cause: error }
    );
  }
}

/**
 * 异步读取并解析 JSON 文件（语义与同步读取分支一致：读取与解析异常统一转译）。
 */
async function readJsonFileAsync(path: string): Promise<any> {
  let raw: string;
  try {
    raw = await fsp.readFile(path, "utf-8");
  } catch (err: any) {
    throw new ActionDockError(
      DEPENDENCIES_NOT_READY,
      `Failed to read or parse package.json at '${path}': ${err?.message || String(err)}`,
      { path, cause: err }
    );
  }
  try {
    return JSON.parse(raw);
  } catch (err: any) {
    throw new ActionDockError(
      DEPENDENCIES_NOT_READY,
      `Failed to read or parse package.json at '${path}': ${err?.message || String(err)}`,
      { path, cause: err }
    );
  }
}

/**
 * 检查目标工程链、安装根及声明工作区成员中是否存在已有的 node_modules 目录（同步版）。
 * 执行分发链路专用：从锁获取到 spawn 的同步原子窗口内使用，杜绝取消信号
 * 落在安装前异步间隙导致取消清理时序偏离基线语义。
 *
 * 契约：
 * - 若安装根或从 packageRoot 到 installRoot 路径链上已存在 node_modules，返回其完整路径；
 * - 若为工作区，检索已声明工作区成员目录下是否已存在 node_modules，避免冷安装（如 npm ci）破坏性清除子包已有依赖；
 * - 若不存在任何已有依赖目录，返回 null。
 */
function findExistingNodeModules(
  installRoot: string,
  packageRoot: string,
  isWorkspace: boolean,
  patterns: string[] = []
): string | null {
  const rootNm = join(installRoot, "node_modules");
  if (existsSync(rootNm)) {
    return rootNm;
  }

  const rootAbs = resolve(installRoot);
  let curr = resolve(packageRoot);
  while (curr.startsWith(rootAbs)) {
    const nm = join(curr, "node_modules");
    if (existsSync(nm)) {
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
      let p = raw.replace(/\\/g, "/").trim();
      if (p.startsWith("./")) p = p.slice(2);
      if (p.endsWith("/")) p = p.slice(0, -1);
      if (p.startsWith("!")) continue;

      try {
        const globPattern = `${p}/node_modules`;
        const matches = globSync(globPattern, { cwd: installRoot });
        for (const match of matches) {
          const matchPath = join(installRoot, match);
          const memberRel = dirname(match).replace(/\\/g, "/");
          if (matchesWorkspacePatterns(patterns, memberRel) && existsSync(matchPath)) {
            return matchPath;
          }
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
 * 检查目标工程链、安装根及声明工作区成员中是否存在已有的 node_modules 目录（异步版）。
 * 工作区成员扫描走 fs/promises glob 迭代器，供长驻异步链路使用。
 */
export async function findExistingNodeModulesAsync(
  installRoot: string,
  packageRoot: string,
  isWorkspace: boolean,
  patterns: string[] = []
): Promise<string | null> {
  const rootNm = join(installRoot, "node_modules");
  if (await pathExistsAsync(rootNm)) {
    return rootNm;
  }

  const rootAbs = resolve(installRoot);
  let curr = resolve(packageRoot);
  while (curr.startsWith(rootAbs)) {
    const nm = join(curr, "node_modules");
    if (await pathExistsAsync(nm)) {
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
      let p = raw.replace(/\\/g, "/").trim();
      if (p.startsWith("./")) p = p.slice(2);
      if (p.endsWith("/")) p = p.slice(0, -1);
      if (p.startsWith("!")) continue;

      try {
        const globPattern = `${p}/node_modules`;
        for await (const match of fsp.glob(globPattern, { cwd: installRoot })) {
          const matchPath = join(installRoot, match);
          const memberRel = dirname(match).replace(/\\/g, "/");
          if (matchesWorkspacePatterns(patterns, memberRel) && (await pathExistsAsync(matchPath))) {
            return matchPath;
          }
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
 * 解析并确定目标工程的实际安装根目录（异步版）。
 * 决策内核与同步版共享 resolveInstallRootMachine 单一事实源；
 * 磁盘读取与目录探测走 fs/promises，供执行分发链路使用。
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
  return await driveInstallRootAsync(resolveInstallRootMachine(requestedRoot, absRoot));
}

/** 异步读取并断言 package.json 为对象结构（与同步分支共用错误语义）。 */
async function readValidatedPackageJsonAsync(pkgJsonPath: string): Promise<Record<string, any>> {
  const parsed = await readJsonFileAsync(pkgJsonPath);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ActionDockError(
      DEPENDENCIES_NOT_READY,
      `Invalid package.json at '${pkgJsonPath}': root must be a JSON object.`,
      { path: pkgJsonPath }
    );
  }
  return parsed;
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

/** 锁文件到包管理器的归属映射单一事实源（探测顺序即优先级顺序）。 */
const LOCKFILE_MANAGER_ENTRIES: ReadonlyArray<{
  file: string;
  manager: keyof LockfilePresence;
}> = [
  { file: "bun.lockb", manager: "bun" },
  { file: "bun.lock", manager: "bun" },
  { file: "package-lock.json", manager: "npm" },
  { file: "npm-shrinkwrap.json", manager: "npm" },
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

/** 同步读取安装根 package.json 的 packageManager 声明（错误语义与历史行为一致）。 */
function readDeclaredPackageManagerSync(installRoot: string): string | undefined {
  const rootPkgJsonPath = join(installRoot, "package.json");
  if (!existsSync(rootPkgJsonPath)) {
    return undefined;
  }
  let rootPkg: any;
  try {
    rootPkg = JSON.parse(readFileSync(rootPkgJsonPath, "utf-8"));
  } catch (error: any) {
    throw new ActionDockError(
      DEPENDENCIES_NOT_READY,
      `Cannot read package manager declaration at '${rootPkgJsonPath}': ${error?.message || String(error)}`,
      { path: rootPkgJsonPath, cause: error }
    );
  }
  return parseDeclaredPackageManager(rootPkg?.packageManager);
}

/** 异步读取安装根 package.json 的 packageManager 声明（错误语义与同步版一致）。 */
async function readDeclaredPackageManagerAsync(installRoot: string): Promise<string | undefined> {
  const rootPkgJsonPath = join(installRoot, "package.json");
  if (!(await pathExistsAsync(rootPkgJsonPath))) {
    return undefined;
  }
  let rootPkg: any;
  try {
    rootPkg = JSON.parse(await fsp.readFile(rootPkgJsonPath, "utf-8"));
  } catch (error: any) {
    throw new ActionDockError(
      DEPENDENCIES_NOT_READY,
      `Cannot read package manager declaration at '${rootPkgJsonPath}': ${error?.message || String(error)}`,
      { path: rootPkgJsonPath, cause: error }
    );
  }
  return parseDeclaredPackageManager(rootPkg?.packageManager);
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
