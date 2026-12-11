import { existsSync, readFileSync } from "node:fs";
import fsp from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  ActionDockError,
  ACTION_PACKAGE_VERSION_CONFLICT,
  MANIFEST_DIGEST_MISMATCH,
  MANIFEST_NOT_FOUND,
  MANIFEST_READ_FAILED,
  PACKAGE_ID_CONFLICT,
  PACKAGE_NOT_FOUND,
  UNDECLARED_ACTION_DEPENDENCY,
} from "../errors";
import { computeManifestDigest, parseJsonWithoutDuplicates } from "../project/digest";
import { loadLockfile, loadLockfileAsync, type ActionDockLockfile } from "../project/lockfile";
import { loadPlaybooks, loadPlaybooksAsync, loadProjectConfig, loadProjectConfigAsync } from "../project/loader";
import { loadManifest, loadManifestAsync, MANIFEST_FILE_NAME } from "../project/manifest";
import type { ActionDockManifest, PlaybookDefinition } from "../project/types";
import { getEffectiveLinkedPackages } from "../registry/linked-packages";
import { loadRegistry, loadRegistryAsync } from "../registry/registry";
import { createPackageIdConflictError, isSameRealPath } from "../registry/package-conflict";
import { createPackageIdentity, type PackageIdentity } from "../runtime/identity";
import { parseSemVer, pathExistsAsync, type SemVer } from "../utils";
import { PackageDiscovery, type DiscoveredPackage, type PackageDiscoveryOptions } from "./discovery";

// 维持既有对外导出面：SemVer 与 parseSemVer 的单一事实源已上移 utils，此处转引保持兼容。
export type { SemVer };
export { parseSemVer };

/**
 * 校验两个语义化版本范围是否兼容并能收敛为单一解析版本。
 * 遵循设计规范：直接或传递版本范围无法收敛时拒绝并抛出 ACTION_PACKAGE_VERSION_CONFLICT。
 */
export function areVersionsCompatible(v1: string, v2: string): boolean {
  if (v1 === v2 || v1 === "*" || v2 === "*" || !v1 || !v2) {
    return true;
  }

  const clean1 = v1.trim().replace(/^[\^~=]/, "");
  const clean2 = v2.trim().replace(/^[\^~=]/, "");

  const sem1 = parseSemVer(clean1);
  const sem2 = parseSemVer(clean2);

  if (!sem1 || !sem2) {
    return v1 === v2;
  }

  if (sem1.major !== sem2.major) {
    return false;
  }

  if (v1.startsWith("~") || v2.startsWith("~")) {
    if (sem1.minor !== sem2.minor) {
      return false;
    }
  }

  return true;
}

/**
 * 版本冲突错误。
 */
export class ActionPackageVersionConflictError extends ActionDockError {
  readonly packageId: string;
  readonly conflicts: Array<{ requester: string; rangeOrVersion: string }>;

  constructor(packageId: string, conflicts: Array<{ requester: string; rangeOrVersion: string }>) {
    const details = conflicts.map((c) => `'${c.requester}' requires '${c.rangeOrVersion}'`).join(", ");
    super(
      ACTION_PACKAGE_VERSION_CONFLICT,
      `ACTION_PACKAGE_VERSION_CONFLICT: Package '${packageId}' has irreconcilable version conflicts: ${details}`
    );
    this.name = "ActionPackageVersionConflictError";
    this.packageId = packageId;
    this.conflicts = conflicts;
    Object.setPrototypeOf(this, ActionPackageVersionConflictError.prototype);
  }
}

/**
 * 未声明依赖调用拦截错误。
 */
export class UndeclaredActionDependencyError extends ActionDockError {
  readonly targetRef: string;
  readonly caller?: string;

  constructor(targetRef: string, caller?: string, reason?: string) {
    const hint = caller
      ? `Hint: Add '${targetRef}' to the 'uses' array of action '${caller}' in actiondock.json, then run 'ad validate'.`
      : undefined;
    const msg = caller
      ? `UNDECLARED_ACTION_DEPENDENCY: Action '${caller}' has not declared cross-package dependency on '${targetRef}' in 'uses'${hint ? `\n${hint}` : ""}`
      : `UNDECLARED_ACTION_DEPENDENCY: Root invocation of action '${targetRef}' was rejected: target package is neither a direct dependency in actiondock.json nor delegated by a visible Playbook${reason ? ` (${reason})` : ""}`;
    super(UNDECLARED_ACTION_DEPENDENCY, msg, hint ? { hint } : undefined, undefined, hint);
    this.name = "UndeclaredActionDependencyError";
    this.targetRef = targetRef;
    this.caller = caller;
    Object.setPrototypeOf(this, UndeclaredActionDependencyError.prototype);
  }
}

/**
 * 判定单一 uses 声明项是否命中目标 Action（跨包调用授权单一事实源）。
 *
 * 匹配语义（安全铁律，逐字不变）：
 * - 完全限定名：`<targetPackageId>/<targetActionId>`；
 * - 包级通配符：`<targetPackageId>/*`；
 * - 裸包名：`<targetPackageId>`。
 *
 * DefaultPackageGraph.canCascadeCall 与 InvocationPolicy.checkUsesAuthorization
 * 必须统一经由本谓词判定，禁止在调用点另建重复表达式分叉。
 */
export function isUsesDeclared(
  use: string,
  targetPackageId: string,
  targetActionId: string
): boolean {
  return (
    use === `${targetPackageId}/${targetActionId}` ||
    use === `${targetPackageId}/*` ||
    use === targetPackageId
  );
}

/**
 * 判定单条 Action 或 Playbook 引用（uses / actions 项）是否指向目标包
 * （反向依赖检查的单一事实源）。
 *
 * 基于引用的三种合法形态统一推导：裸包名、包级通配符与包内任意子路径
 * （`<targetPackageId>/<任意子路径>`，涵盖具体 Action 与 Playbook 引用）。
 * ad remove 的 uses 反向依赖检查与任何后续调用点必须统一消费本谓词，
 * 禁止在调用点另建前缀匹配表达式分叉。
 */
export function isRefScopedToPackage(ref: string, targetPackageId: string): boolean {
  return (
    ref === targetPackageId ||
    ref === `${targetPackageId}/*` ||
    ref.startsWith(`${targetPackageId}/`)
  );
}

/**
 * 包图拓扑节点定义。
 */
export interface PackageNode {
  /** 包唯一身份标识值对象 */
  readonly identity: PackageIdentity;
  /** 逻辑包唯一标识符（等同于 identity.id） */
  readonly packageId: string;
  /** 包根目录绝对物理路径 */
  readonly root: string;
  /** 包清单规范 */
  readonly manifest: ActionDockManifest;
  /** 包清单摘要哈希 */
  readonly manifestDigest: string;
  /** 包版本号 */
  readonly version: string;
  /** npm 包名或引用规格 */
  readonly npmPackage: string;
  /** 直接依赖包标识集合 */
  readonly directDependencies: Set<string>;
  /** 传递依赖闭包标识集合 */
  readonly transitiveDependencies: Set<string>;
  /** 是否为直接依赖 */
  readonly isDirect?: boolean;
  /** 是否为当前工程根包 */
  readonly isRoot?: boolean;
}

/**
 * 完整包依赖拓扑图 PackageGraph 契约。
 */
export interface PackageGraph {
  /** 当前工程根包身份（若存在） */
  readonly root?: PackageIdentity;
  /** 根包标识（快捷访问） */
  readonly rootPackageId?: string;
  /** 全局或当前工程全部包节点映射（按 packageId 索引） */
  readonly packages: Map<string, PackageNode>;
  /** 根包直接依赖包标识集合 */
  readonly directDependencyIds: ReadonlySet<string>;
  /** 根包传递依赖闭包标识集合 */
  readonly transitiveDependencyIds: ReadonlySet<string>;
  /** 可见 Playbook 委托点名的 Action 集合 */
  readonly delegatedActions: ReadonlySet<string>;

  /**
   * 按包标识获取指定节点。
   */
  getPackage(id: string): PackageNode | undefined;

  /**
   * 按包标识获取指定节点（统一契约）。
   */
  getNode(id: string): PackageNode | undefined;

  /**
   * 判定是否存在指定包节点。
   */
  hasPackage(id: string): boolean;

  /**
   * 判定目标 Action 是否允许作为根调用发起。
   */
  canRootCall(targetPackageId: string, targetActionId: string): boolean;

  /**
   * 校验根调用权限，不合法时抛出 UndeclaredActionDependencyError。
   */
  assertRootCallAllowed(targetPackageId: string, targetActionId: string): void;

  /**
   * 判定跨包级联调用是否合法。
   */
  canCascadeCall(
    callerPackageId: string,
    callerActionId: string,
    targetPackageId: string,
    targetActionId: string
  ): boolean;

  /**
   * 校验跨包级联调用权限，不合法时抛出 UndeclaredActionDependencyError。
   */
  assertCascadeCallAllowed(
    callerPackageId: string,
    callerActionId: string,
    targetPackageId: string,
    targetActionId: string
  ): void;
}

/**
 * 默认包依赖图实现。
 */
export class DefaultPackageGraph implements PackageGraph {
  readonly packages: Map<string, PackageNode>;
  readonly root?: PackageIdentity;
  readonly delegatedActions: ReadonlySet<string>;

  constructor(
    packages: Map<string, PackageNode>,
    root?: PackageIdentity,
    delegatedActions?: ReadonlySet<string>
  ) {
    this.packages = packages;
    this.root = root;
    this.delegatedActions = delegatedActions ?? new Set();
  }

  get rootPackageId(): string | undefined {
    return this.root?.id;
  }

  get directDependencyIds(): ReadonlySet<string> {
    if (!this.root) return new Set();
    const rootNode = this.packages.get(this.root.id);
    return rootNode ? rootNode.directDependencies : new Set();
  }

  get transitiveDependencyIds(): ReadonlySet<string> {
    if (!this.root) return new Set();
    const rootNode = this.packages.get(this.root.id);
    return rootNode ? rootNode.transitiveDependencies : new Set();
  }

  getPackage(id: string): PackageNode | undefined {
    return this.packages.get(id);
  }

  getNode(id: string): PackageNode | undefined {
    return this.packages.get(id);
  }

  hasPackage(id: string): boolean {
    return this.packages.has(id);
  }

  canRootCall(targetPackageId: string, targetActionId: string): boolean {
    if (this.root && targetPackageId === this.root.id) {
      return true;
    }
    if (this.directDependencyIds.has(targetPackageId)) {
      return true;
    }
    const qualifiedRef = `${targetPackageId}/${targetActionId}`;
    if (this.delegatedActions.has(qualifiedRef)) {
      return true;
    }
    return false;
  }

  assertRootCallAllowed(targetPackageId: string, targetActionId: string): void {
    if (!this.canRootCall(targetPackageId, targetActionId)) {
      throw new UndeclaredActionDependencyError(`${targetPackageId}/${targetActionId}`);
    }
  }

  canCascadeCall(
    callerPackageId: string,
    callerActionId: string,
    targetPackageId: string,
    targetActionId: string
  ): boolean {
    if (callerPackageId === targetPackageId) {
      return true;
    }

    const callerPkg = this.packages.get(callerPackageId);
    if (!callerPkg) {
      return false;
    }

    const callerActionEntry = callerPkg.manifest.actions?.[callerActionId];
    const usesList = callerActionEntry?.uses || [];

    return usesList.some((u) => isUsesDeclared(u, targetPackageId, targetActionId));
  }

  assertCascadeCallAllowed(
    callerPackageId: string,
    callerActionId: string,
    targetPackageId: string,
    targetActionId: string
  ): void {
    if (!this.canCascadeCall(callerPackageId, callerActionId, targetPackageId, targetActionId)) {
      throw new UndeclaredActionDependencyError(
        `${targetPackageId}/${targetActionId}`,
        `${callerPackageId}/${callerActionId}`
      );
    }
  }
}

/**
 * 包图构建器配置选项。
 */
export interface PackageGraphBuilderOptions {
  /** 预先发现的包集合，若未提供则通过 PackageDiscovery 自动发现 */
  packages?: DiscoveredPackage[];
  /** 根工程根目录或根包标识（与 projectRoot 互为别名） */
  root?: string;
  /** 当前工程根目录绝对或相对物理路径 */
  projectRoot?: string;
  /** 显式根清单 */
  manifest?: ActionDockManifest;
  /** 锁文件规范对象（若未显式提供且 projectRoot 存在，则尝试自动读取 actiondock.lock.json） */
  lockfile?: ActionDockLockfile;
  /** 是否允许扫描与链接开发软链接包（默认根据 discoveryOptions 判定） */
  allowDevLinks?: boolean;
  /** 自定义 ActionDock 主目录路径（用于定位全局链接注册表） */
  customHome?: string;
  /** 显式包根目录映射字典或数组 */
  packageRoots?: Record<string, string> | string[];
  /** 包发现配置（构建器内部调用 PackageDiscovery 时生效） */
  discoveryOptions?: PackageDiscoveryOptions;
  /** 快照代次唯一标识（可选，默认生成 UUID） */
  generationId?: string;
  /**
   * 可注入的降级告警通道（可选，缺省回退 console.warn）。
   * 注册表扫描失败、清单解析失败、规程加载失败等降级路径统一经此上报，
   * 避免内嵌运行时（如 MCP STDIO Host）中 console 输出污染协议流。
   */
  logger?: { warn?(message: string): void };
}

/**
 * 闭包构建 IO 适配驱动：决策循环（队列推进、devLink 合并、委托收集）以
 * generator 状态机写成单一事实源，同步与异步构建仅替换驱动实现，
 * 模式与 storage/file-lock.ts 的 LockDriver 注入一致。
 */
export interface GraphIoDriver<T> {
  pathExists(p: string): T;
  readFile(p: string): T;
  loadPlaybooks(root: string, manifest: ActionDockManifest): T;
  loadRegistry(customHome?: string): T;
  loadRootManifest(absProjectRoot: string): T;
  loadLockfile(absProjectRoot: string): T;
  resolvePackageDir(absProjectRoot: string, candidateNames: string[]): T;
}

/** 图构建状态机中的 IO 请求：接收驱动并返回结果。 */
type GraphIoStep<T> = (driver: GraphIoDriver<T>) => unknown;

/** 告警通道解析：优先注入的 logger.warn，缺省回退 console.warn。 */
function resolveWarnChannel(options: PackageGraphBuilderOptions): (message: string) => void {
  return options.logger?.warn
    ? (message: string) => options.logger!.warn!(message)
    : (message: string) => console.warn(message);
}

/** 同步 IO 驱动（CLI 同步诊断路径专用）。 */
const syncGraphIoDriver: GraphIoDriver<unknown> = {
  pathExists: (p) => existsSync(p),
  readFile: (p) => readFileSync(p, "utf-8"),
  loadPlaybooks: (root, manifest) => loadPlaybooks(root, undefined, manifest),
  loadRegistry: (customHome) => loadRegistry(customHome),
  loadRootManifest: (absProjectRoot) => loadManifest(absProjectRoot) || loadProjectConfig(absProjectRoot),
  loadLockfile: (absProjectRoot) => loadLockfile(absProjectRoot),
  resolvePackageDir: (absProjectRoot, candidateNames) =>
    resolvePackageDir(absProjectRoot, candidateNames),
};

/** 异步 IO 驱动（宿主初始化与运行期注册的优先路径）。 */
const asyncGraphIoDriver: GraphIoDriver<Promise<unknown>> = {
  pathExists: (p) => pathExistsAsync(p),
  readFile: (p) => fsp.readFile(p, "utf-8"),
  loadPlaybooks: (root, manifest) => loadPlaybooksAsync(root, manifest),
  loadRegistry: (customHome) => loadRegistryAsync(customHome),
  loadRootManifest: async (absProjectRoot) =>
    (await loadManifestAsync(absProjectRoot)) || (await loadProjectConfigAsync(absProjectRoot)),
  loadLockfile: (absProjectRoot) => loadLockfileAsync(absProjectRoot),
  resolvePackageDir: (absProjectRoot, candidateNames) =>
    resolvePackageDirAsyncImpl(absProjectRoot, candidateNames),
};

/** 同步执行状态机：驱动即时返回值，逐步推进 generator。 */
function runGraphSync<T>(machine: Generator<GraphIoStep<any>, T, any>): T {
  let result = machine.next();
  while (!result.done) {
    result = machine.next(result.value(syncGraphIoDriver));
  }
  return result.value;
}

/** 异步执行状态机：逐步 await 驱动返回的 Promise。 */
async function runGraphAsync<T>(machine: Generator<GraphIoStep<any>, T, any>): Promise<T> {
  let result = machine.next();
  while (!result.done) {
    result = machine.next(await result.value(asyncGraphIoDriver));
  }
  return result.value;
}

/** 状态机内发起一次 IO 的 yield 指令。 */
function io<T>(op: (driver: GraphIoDriver<any>) => T): GraphIoStep<unknown> {
  return op as GraphIoStep<unknown>;
}

/** 逐级向上同步探测 node_modules 定位依赖包目录（命中含清单目录即返回）。 */
function resolvePackageDir(absProjectRoot: string, candidateNames: string[]): string | null {
  let cur = absProjectRoot;
  while (true) {
    for (const candName of candidateNames) {
      const candPath = join(cur, "node_modules", candName);
      if (existsSync(candPath) && existsSync(join(candPath, MANIFEST_FILE_NAME))) {
        return candPath;
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

/** 逐级向上异步探测 node_modules 定位依赖包目录（命中含清单目录即返回）。 */
async function resolvePackageDirAsyncImpl(absProjectRoot: string, candidateNames: string[]): Promise<string | null> {
  let cur = absProjectRoot;
  while (true) {
    for (const candName of candidateNames) {
      const candPath = join(cur, "node_modules", candName);
      if (await pathExistsAsync(join(candPath, MANIFEST_FILE_NAME))) {
        return candPath;
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

/**
 * 聚合根包与其直接依赖包的可见 Playbook，并推导委托点名的 Action 集合
 * （单一事实源，generator 状态机，同步与异步经驱动注入共用同一决策循环）。
 *
 * 可见 Playbook 仅作为推导 delegatedActions 的中间结果，不落入图字段；
 * 运行时规程调阅走 resolvePlaybook 重新读盘（含声明合并与正文回退）。
 * 单包 Playbook 清单损坏时输出告警后跳过，不中断图构建。
 */
function* collectDelegatedActionsMachine(
  rootNode: PackageNode | undefined,
  nodes: Map<string, PackageNode>,
  warn: (message: string) => void
): Generator<GraphIoStep<unknown>, ReadonlySet<string>, any> {
  const visiblePlaybooks = new Map<string, PlaybookDefinition>();
  const delegatedActions = new Set<string>();
  if (rootNode && rootNode.root && (yield io((d) => d.pathExists(rootNode.root)))) {
    try {
      const rootPbs = (yield io((d) => d.loadPlaybooks(rootNode.root, rootNode.manifest))) as Map<
        string,
        PlaybookDefinition
      >;
      for (const [id, pb] of rootPbs.entries()) {
        visiblePlaybooks.set(id, pb);
        visiblePlaybooks.set(`${rootNode.packageId}/${id}`, pb);
      }
    } catch (err: any) {
      warn(
        `[PackageGraph] Failed to load playbooks for root package ` +
          `'` + rootNode.packageId + `' from '` + rootNode.root + `': ` + (err?.message || String(err))
      );
    }

    for (const depId of rootNode.directDependencies) {
      if (depId === rootNode.packageId) continue;
      const depNode = nodes.get(depId);
      if (depNode && depNode.root && (yield io((d) => d.pathExists(depNode.root)))) {
        try {
          const depPbs = (yield io((d) => d.loadPlaybooks(depNode.root, depNode.manifest))) as Map<
            string,
            PlaybookDefinition
          >;
          for (const [id, pb] of depPbs.entries()) {
            visiblePlaybooks.set(`${depId}/${id}`, pb);
          }
        } catch (err: any) {
          warn(
            `[PackageGraph] Failed to load playbooks for dependency package ` +
              `'` + depId + `' from '` + depNode.root + `': ` + (err?.message || String(err))
          );
        }
      }
    }
  }

  for (const pb of visiblePlaybooks.values()) {
    if (Array.isArray(pb.actions)) {
      for (const actRef of pb.actions) {
        if (typeof actRef === "string" && actRef.trim()) {
          delegatedActions.add(actRef.trim());
        }
      }
    }
  }

  return delegatedActions;
}

/**
 * 装配 devLink 合并映射（单一事实源，generator 状态机，同步与异步共用）。
 * 除 PACKAGE_ID_CONFLICT 冲突必须透传外，其余扫描失败输出告警后跳过，
 * 与 PackageDiscovery 的注册表加载失败告警语义对齐，杜绝 devLink 包无声消失。
 */
function* collectDevLinkMapMachine(
  options: PackageGraphBuilderOptions,
  rootPackageId: string,
  absProjectRoot: string
): Generator<GraphIoStep<unknown>, Map<string, string>, any> {
  const devLinkMap = new Map<string, string>();
  const scanLinked = Boolean(
    options.discoveryOptions?.scanLinkedPackages ?? options.allowDevLinks
  );
  if (!scanLinked) {
    return devLinkMap;
  }
  try {
    const registry = yield io((d) => d.loadRegistry(options.customHome));
    const linked = getEffectiveLinkedPackages(registry as Awaited<ReturnType<typeof loadRegistry>>);
    for (const entry of linked) {
      if (yield io((d) => d.pathExists(entry.path))) {
        if (entry.id === rootPackageId && !isSameRealPath(entry.path, absProjectRoot)) {
          throw createPackageIdConflictError(
            { id: rootPackageId, path: absProjectRoot, isCurrentProject: true },
            { id: entry.id, path: entry.path, workspaceRoot: entry.workspaceRoot }
          );
        }
        devLinkMap.set(entry.id, entry.path);
      }
    }
  } catch (err: any) {
    if (err?.code === PACKAGE_ID_CONFLICT) {
      throw err;
    }
    resolveWarnChannel(options)(
      `[PackageGraph] Failed to scan linked packages (customHome: '` + (options.customHome ?? "default") + `'): ` + (err?.message || String(err))
    );
  }
  return devLinkMap;
}

/**
 * 构建包节点公共字段（单一事实源：模式 A/B/C 共用）。
 */
function createPackageNodeFields(params: {
  id: string;
  root: string;
  manifest: ActionDockManifest;
  npmPackage: string;
  isDirect: boolean;
  isRoot: boolean;
  identity?: PackageIdentity;
  generation?: string;
}): PackageNode {
  const identity =
    params.identity ??
    createPackageIdentity({
      id: params.id,
      instanceId: `${params.id}:${params.root}`,
      generation: params.generation ?? "",
    });
  return {
    identity,
    packageId: params.id,
    root: params.root,
    manifest: params.manifest,
    manifestDigest: computeManifestDigest(params.manifest),
    version: params.manifest.version || "0.1.0",
    npmPackage: params.npmPackage,
    directDependencies: new Set<string>(),
    transitiveDependencies: new Set<string>(),
    isDirect: params.isDirect,
    isRoot: params.isRoot,
  };
}

/**
 * 从各包清单的 dependencies 中补全直接依赖边（仅计入图中已存在的包）。
 */
function linkDirectDependencies(nodes: Map<string, PackageNode>): void {
  for (const node of nodes.values()) {
    if (node.manifest.dependencies && typeof node.manifest.dependencies === "object") {
      for (const depId of Object.keys(node.manifest.dependencies)) {
        if (nodes.has(depId)) {
          node.directDependencies.add(depId);
        }
      }
    }
  }
}

/**
 * 以 BFS 计算每个节点的传递依赖闭包（单一事实源，自带环防护）。
 */
function computeTransitiveDependencies(nodes: Map<string, PackageNode>): void {
  for (const node of nodes.values()) {
    const q = Array.from(node.directDependencies);
    const visited = new Set<string>(node.directDependencies);
    while (q.length > 0) {
      const curr = q.shift()!;
      node.transitiveDependencies.add(curr);
      const depNode = nodes.get(curr);
      if (depNode) {
        for (const next of depNode.directDependencies) {
          if (next !== node.identity.id && !visited.has(next)) {
            visited.add(next);
            q.push(next);
          }
        }
      }
    }
  }
}

/**
 * 读取工程根清单（单一事实源状态机，同步与异步经驱动注入共用）：
 * 缺失时回退默认清单；解析失败时输出告警。
 */
function* loadRootManifestOrDefaultMachine(
  absProjectRoot: string,
  warn: (message: string) => void
): Generator<GraphIoStep<unknown>, ActionDockManifest, any> {
  try {
    const manifest = (yield io((d) => d.loadRootManifest(absProjectRoot))) as ActionDockManifest | undefined;
    if (manifest) {
      return manifest;
    }
  } catch (err: any) {
    if (err?.code !== "PROJECT_CONFIG_NOT_FOUND" && err?.code !== "MANIFEST_NOT_FOUND") {
      warn(
        `[PackageGraph] Failed to load manifest at '${absProjectRoot}', falling back to default root package: ${err?.message || String(err)}`
      );
    }
  }
  return {
    id: basename(absProjectRoot),
    version: "0.1.0",
  };
}

type VersionRequirementsMap = Map<string, Array<{ requester: string; rangeOrVersion: string }>>;

/** 校验目标版本与已登记的全部版本需求兼容（新节点与已入图节点共用）。 */
function assertVersionCompatible(
  versionRequirements: VersionRequirementsMap,
  pkgId: string,
  pkgVersion: string
): void {
  for (const req of versionRequirements.get(pkgId) || []) {
    if (!areVersionsCompatible(req.rangeOrVersion, pkgVersion)) {
      throw new ActionPackageVersionConflictError(pkgId, [
        req,
        { requester: pkgId, rangeOrVersion: pkgVersion },
      ]);
    }
  }
}

/** 登记一次版本需求：与既有需求不兼容时立即抛出版本冲突错误。 */
function recordRequirement(
  versionRequirements: VersionRequirementsMap,
  pkgId: string,
  requester: string,
  rangeOrVersion: string
): void {
  const existing = versionRequirements.get(pkgId) || [];
  for (const req of existing) {
    if (!areVersionsCompatible(req.rangeOrVersion, rangeOrVersion)) {
      throw new ActionPackageVersionConflictError(pkgId, [
        req,
        { requester, rangeOrVersion },
      ]);
    }
  }
  existing.push({ requester, rangeOrVersion });
  versionRequirements.set(pkgId, existing);
}

/**
 * 校验已解析依赖清单并构建图节点（同步与异步闭包构建共用的纯函数）。
 * 覆盖摘要核验、版本兼容裁决与节点字段装配。
 */
function verifyAndCreateDependencyNode(args: {
  pkgId: string;
  pkgDir: string;
  manifestRaw: string;
  generation: string;
  isDirect: boolean;
  npmPackage: string;
  lockedDigest?: string;
  lockedVersion?: string;
  versionRequirements: VersionRequirementsMap;
}): PackageNode {
  const { pkgId, pkgDir, manifestRaw, generation, isDirect, npmPackage, lockedDigest, lockedVersion } = args;
  const depManifest = parseJsonWithoutDuplicates<ActionDockManifest>(manifestRaw);
  const actualDigest = computeManifestDigest(depManifest);

  if (lockedDigest && lockedDigest !== actualDigest) {
    throw new ActionDockError(
      MANIFEST_DIGEST_MISMATCH,
      `Manifest digest mismatch for package '${pkgId}': expected '${lockedDigest}', got '${actualDigest}'. Re-resolution required.`
    );
  }

  const pkgVersion = depManifest.version || lockedVersion || "0.1.0";
  assertVersionCompatible(args.versionRequirements, pkgId, pkgVersion);

  return createPackageNodeFields({
    id: pkgId,
    root: pkgDir,
    manifest: depManifest,
    npmPackage,
    isDirect,
    isRoot: false,
    generation,
  });
}

/**
 * 包依赖拓扑图构建器 PackageGraphBuilder。
 * 输入发现的包集合或工程根目录，统一实施版本冲突检测、lockfile 校验与拓扑图构建。
 */
export class PackageGraphBuilder {
  private readonly options: PackageGraphBuilderOptions;

  constructor(options: PackageGraphBuilderOptions = {}) {
    this.options = options;
  }

  private prepareBuildContext(): {
    absProjectRoot: string | undefined;
    generation: string;
    nodes: Map<string, PackageNode>;
  } {
    const projectRoot = this.options.projectRoot || this.options.root;
    return {
      absProjectRoot: projectRoot ? resolve(projectRoot) : undefined,
      generation: this.options.generationId || crypto.randomUUID(),
      nodes: new Map<string, PackageNode>(),
    };
  }

  /**
   * 模式 A 纯内存装配：节点构建、根身份解析与依赖边链接（不含任何磁盘 IO）。
   */
  private assemblePackagesGraph(
    nodes: Map<string, PackageNode>,
    generation: string
  ): { rootIdentity: PackageIdentity | undefined } {
    for (const pkg of this.options.packages!) {
      const fields = createPackageNodeFields({
        id: pkg.id,
        root: pkg.root,
        manifest: pkg.manifest,
        npmPackage: pkg.id,
        isDirect: Boolean(pkg.isCurrentProject),
        isRoot: Boolean(pkg.isCurrentProject),
        identity: pkg.identity,
        generation,
      });
      nodes.set(pkg.id, fields);
    }

    let rootIdentity: PackageIdentity | undefined;
    if (this.options.root) {
      if (nodes.has(this.options.root)) {
        rootIdentity = nodes.get(this.options.root)!.identity;
      } else {
        const absRoot = resolve(this.options.root);
        for (const node of nodes.values()) {
          if (resolve(node.root) === absRoot) {
            rootIdentity = node.identity;
            break;
          }
        }
      }
    }

    if (!rootIdentity) {
      for (const node of nodes.values()) {
        if (node.isRoot) {
          rootIdentity = node.identity;
          break;
        }
      }
    }

    if (rootIdentity) {
      const rootNode = nodes.get(rootIdentity.id);
      if (rootNode) {
        (rootNode as any).isRoot = true;
        (rootNode as any).isDirect = true;
      }
    }

    linkDirectDependencies(nodes);
    computeTransitiveDependencies(nodes);

    return { rootIdentity };
  }

  /**
   * 同步构建包依赖拓扑图（模式 C：全局包发现）。
   */
  private buildFromGlobalDiscovery(nodes: Map<string, PackageNode>, generation: string): PackageGraph {
    const discOpts: PackageDiscoveryOptions = {
      ...this.options.discoveryOptions,
      customHome: this.options.discoveryOptions?.customHome ?? this.options.customHome,
      scanLinkedPackages:
        this.options.discoveryOptions?.scanLinkedPackages ?? this.options.allowDevLinks ?? true,
    };
    const discovered = new PackageDiscovery(discOpts).discoverSync();
    for (const pkg of discovered) {
      nodes.set(
        pkg.id,
        createPackageNodeFields({
          id: pkg.id,
          root: pkg.root,
          manifest: pkg.manifest,
          npmPackage: pkg.id,
          isDirect: Boolean(pkg.isCurrentProject),
          isRoot: Boolean(pkg.isCurrentProject),
          generation,
        })
      );
    }

    return new DefaultPackageGraph(nodes);
  }

  /**
   * 工程闭包 BFS 构建状态机（同步与异步共用的单一事实源）。
   * 磁盘访问经 GraphIoDriver 注入：同步驱动即时返回，异步驱动返回 Promise。
   */
  private *buildProjectClosureMachine(
    nodes: Map<string, PackageNode>,
    absProjectRoot: string,
    generation: string
  ): Generator<GraphIoStep<unknown>, PackageGraph, any> {
    const warn = resolveWarnChannel(this.options);
    const rootManifest: ActionDockManifest =
      this.options.manifest || (yield* loadRootManifestOrDefaultMachine(absProjectRoot, warn));
    const rootPackageId = rootManifest.id;
    const rootNode = createPackageNodeFields({
      id: rootPackageId,
      root: absProjectRoot,
      manifest: rootManifest,
      npmPackage: rootPackageId,
      isDirect: true,
      isRoot: true,
      generation,
    });
    const rootIdentity = rootNode.identity;
    nodes.set(rootPackageId, rootNode);

    const lockfile =
      this.options.lockfile ??
      ((yield io((d) => d.loadLockfile(absProjectRoot))) as ActionDockLockfile | undefined);
    const devLinkMap = yield* collectDevLinkMapMachine(this.options, rootPackageId, absProjectRoot);
    const scanLinked = Boolean(
      this.options.discoveryOptions?.scanLinkedPackages ?? this.options.allowDevLinks
    );

    const versionRequirements: VersionRequirementsMap = new Map();
    const queue: Array<{
      pkgId: string;
      requester: string;
      rangeOrSpec: string;
      isDirect: boolean;
    }> = [];
    for (const [depId, spec] of Object.entries(rootManifest.dependencies || {})) {
      rootNode.directDependencies.add(depId);
      recordRequirement(versionRequirements, depId, rootPackageId, spec);
      queue.push({ pkgId: depId, requester: rootPackageId, rangeOrSpec: spec, isDirect: true });
    }

    const packageRootsRecord =
      this.options.packageRoots && !Array.isArray(this.options.packageRoots)
        ? (this.options.packageRoots as Record<string, string>)
        : undefined;

    while (queue.length > 0) {
      const item = queue.shift()!;
      const existingNode = nodes.get(item.pkgId);
      if (existingNode) {
        assertVersionCompatible(
          versionRequirements,
          item.pkgId,
          existingNode.version || existingNode.manifest.version || "0.1.0"
        );
        continue;
      }

      const locked = lockfile?.packages?.[item.pkgId];
      let pkgDir: string | null = null;
      if (packageRootsRecord?.[item.pkgId]) {
        pkgDir = packageRootsRecord[item.pkgId];
      } else if (devLinkMap.has(item.pkgId)) {
        pkgDir = devLinkMap.get(item.pkgId)!;
      } else {
        const candidateNames = [
          ...(locked?.npmPackage ? [locked.npmPackage] : []),
          item.rangeOrSpec,
          item.pkgId,
        ];
        pkgDir = (yield io((d) => d.resolvePackageDir(absProjectRoot, candidateNames))) as string | null;
      }

      if (!pkgDir || !(yield io((d) => d.pathExists(pkgDir)))) {
        throw new ActionDockError(
          PACKAGE_NOT_FOUND,
          `PACKAGE_NOT_FOUND: Package '${item.pkgId}' required by '${item.requester}' is not installed in ${absProjectRoot}. Please run 'ad add ${item.rangeOrSpec}'.`
        );
      }

      const manifestPath = join(pkgDir, MANIFEST_FILE_NAME);
      if (!(yield io((d) => d.pathExists(manifestPath)))) {
        throw new ActionDockError(
          MANIFEST_NOT_FOUND,
          `Action package '${item.pkgId}' at '${pkgDir}' misses required manifest 'actiondock.json'`
        );
      }

      let manifestRaw: string;
      try {
        manifestRaw = (yield io((d) => d.readFile(manifestPath))) as string;
      } catch (err: any) {
        throw new ActionDockError(
          MANIFEST_READ_FAILED,
          `Failed to read manifest for '${item.pkgId}': ${err.message}`
        );
      }

      const newNode = verifyAndCreateDependencyNode({
        pkgId: item.pkgId,
        pkgDir,
        manifestRaw,
        generation,
        isDirect: item.isDirect,
        npmPackage: locked?.npmPackage || item.rangeOrSpec,
        lockedDigest: locked?.manifestDigest,
        lockedVersion: locked?.version,
        versionRequirements,
      });
      nodes.set(item.pkgId, newNode);

      for (const [subDepId, subSpec] of Object.entries(newNode.manifest.dependencies || {})) {
        recordRequirement(versionRequirements, subDepId, newNode.packageId, subSpec);
        if (!nodes.has(subDepId)) {
          queue.push({
            pkgId: subDepId,
            requester: newNode.packageId,
            rangeOrSpec: subSpec,
            isDirect: false,
          });
        }
      }
    }

    if (scanLinked) {
      for (const [devPkgId, devPkgDir] of devLinkMap.entries()) {
        if (devPkgId !== rootPackageId && !nodes.has(devPkgId) && (yield io((d) => d.pathExists(devPkgDir)))) {
          const manifestPath = join(devPkgDir, MANIFEST_FILE_NAME);
          if (!(yield io((d) => d.pathExists(manifestPath)))) continue;
          try {
            const manifestRaw = (yield io((d) => d.readFile(manifestPath))) as string;
            const devManifest = parseJsonWithoutDuplicates<ActionDockManifest>(manifestRaw);
            nodes.set(
              devPkgId,
              createPackageNodeFields({
                id: devPkgId,
                root: devPkgDir,
                manifest: devManifest,
                npmPackage: devPkgId,
                isDirect: true,
                isRoot: false,
                generation,
              })
            );
            rootNode.directDependencies.add(devPkgId);
          } catch (err: any) {
            warn(
              `[PackageGraph] Failed to parse linked package manifest '${devPkgId}' at '${devPkgDir}': ${err?.message || String(err)}`
            );
          }
        }
      }
    }

    linkDirectDependencies(nodes);
    computeTransitiveDependencies(nodes);

    const delegatedActions = yield* collectDelegatedActionsMachine(rootNode, nodes, warn);
    return new DefaultPackageGraph(nodes, rootIdentity, delegatedActions);
  }

  /**
   * 异步构建包依赖拓扑图入口（宿主初始化与运行期注册的优先路径，模式 A/B 磁盘 I/O 走 fs/promises）。
   */
  public async buildAsync(): Promise<PackageGraph> {
    const { absProjectRoot, generation, nodes } = this.prepareBuildContext();

    if (this.options.packages) {
      const { rootIdentity } = this.assemblePackagesGraph(nodes, generation);
      const effectiveRootNode = rootIdentity ? nodes.get(rootIdentity.id) : undefined;
      const delegatedActions = await runGraphAsync(
        collectDelegatedActionsMachine(effectiveRootNode, nodes, resolveWarnChannel(this.options))
      );
      return new DefaultPackageGraph(nodes, rootIdentity, delegatedActions);
    }

    if (absProjectRoot) {
      return await runGraphAsync(this.buildProjectClosureMachine(nodes, absProjectRoot, generation));
    }

    return this.buildFromGlobalDiscovery(nodes, generation);
  }

  /**
   * 同步构建包依赖拓扑图（纯 CLI 诊断路径优先使用；宿主初始化请走 buildAsync）。
   */
  public buildSync(): PackageGraph {
    const { absProjectRoot, generation, nodes } = this.prepareBuildContext();

    if (this.options.packages) {
      const { rootIdentity } = this.assemblePackagesGraph(nodes, generation);
      const effectiveRootNode = rootIdentity ? nodes.get(rootIdentity.id) : undefined;
      const delegatedActions = runGraphSync(
        collectDelegatedActionsMachine(effectiveRootNode, nodes, resolveWarnChannel(this.options))
      );
      return new DefaultPackageGraph(nodes, rootIdentity, delegatedActions);
    }

    if (absProjectRoot) {
      return runGraphSync(this.buildProjectClosureMachine(nodes, absProjectRoot, generation));
    }

    return this.buildFromGlobalDiscovery(nodes, generation);
  }
}
