import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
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
import { listLinkedPackages, listLinkedPackagesAsync } from "../registry/registry";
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
  /** 可见 Playbook 映射 */
  readonly visiblePlaybooks: Map<string, PlaybookDefinition>;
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
  readonly visiblePlaybooks: Map<string, PlaybookDefinition>;
  readonly delegatedActions: ReadonlySet<string>;

  constructor(
    packages: Map<string, PackageNode>,
    root?: PackageIdentity,
    visiblePlaybooks?: Map<string, PlaybookDefinition>,
    delegatedActions?: ReadonlySet<string>
  ) {
    this.packages = packages;
    this.root = root;
    this.visiblePlaybooks = visiblePlaybooks ?? new Map();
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
}

/**
 * 构建包节点公共字段（单一事实源：模式 A/B/C 共用，避免节点构造字面量三处拷贝）。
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
}): {
  identity: PackageIdentity;
  packageId: string;
  root: string;
  manifest: ActionDockManifest;
  manifestDigest: string;
  version: string;
  npmPackage: string;
  directDependencies: Set<string>;
  transitiveDependencies: Set<string>;
  isDirect: boolean;
  isRoot: boolean;
} {
  const digest = computeManifestDigest(params.manifest);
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
    manifestDigest: digest,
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
 * 聚合根包与其直接依赖包的可见 Playbook 及委托点名的 Action（单一事实源）。
 */
function collectVisiblePlaybooks(
  rootNode: PackageNode | undefined,
  nodes: Map<string, PackageNode>
): { visiblePlaybooks: Map<string, PlaybookDefinition>; delegatedActions: Set<string> } {
  const visiblePlaybooks = new Map<string, PlaybookDefinition>();
  const delegatedActions = new Set<string>();
  if (rootNode && rootNode.root && existsSync(rootNode.root)) {
    try {
      const rootPbs = loadPlaybooks(rootNode.root, undefined, rootNode.manifest);
      for (const [id, pb] of rootPbs.entries()) {
        visiblePlaybooks.set(id, pb);
        visiblePlaybooks.set(`${rootNode.packageId}/${id}`, pb);
      }
    } catch {
      // 忽略根包 Playbook 加载异常
    }

    for (const depId of rootNode.directDependencies) {
      if (depId === rootNode.packageId) continue;
      const depNode = nodes.get(depId);
      if (depNode && depNode.root && existsSync(depNode.root)) {
        try {
          const depPbs = loadPlaybooks(depNode.root, undefined, depNode.manifest);
          for (const [id, pb] of depPbs.entries()) {
            visiblePlaybooks.set(`${depId}/${id}`, pb);
          }
        } catch {
          // 忽略依赖包 Playbook 加载异常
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

  return { visiblePlaybooks, delegatedActions };
}

/**
 * 聚合根包与其直接依赖包的可见 Playbook 及委托点名的 Action（异步版，语义与同步版一致）。
 * 目录存在性与规程文件读取走 fs/promises，不阻塞事件循环。
 */
async function collectVisiblePlaybooksAsync(
  rootNode: PackageNode | undefined,
  nodes: Map<string, PackageNode>
): Promise<{ visiblePlaybooks: Map<string, PlaybookDefinition>; delegatedActions: Set<string> }> {
  const visiblePlaybooks = new Map<string, PlaybookDefinition>();
  const delegatedActions = new Set<string>();
  if (rootNode && rootNode.root && (await pathExistsAsync(rootNode.root))) {
    try {
      const rootPbs = await loadPlaybooksAsync(rootNode.root, rootNode.manifest);
      for (const [id, pb] of rootPbs.entries()) {
        visiblePlaybooks.set(id, pb);
        visiblePlaybooks.set(`${rootNode.packageId}/${id}`, pb);
      }
    } catch {
      // 忽略根包 Playbook 加载异常（与同步版容错语义一致）
    }

    for (const depId of rootNode.directDependencies) {
      if (depId === rootNode.packageId) continue;
      const depNode = nodes.get(depId);
      if (depNode && depNode.root && (await pathExistsAsync(depNode.root))) {
        try {
          const depPbs = await loadPlaybooksAsync(depNode.root, depNode.manifest);
          for (const [id, pb] of depPbs.entries()) {
            visiblePlaybooks.set(`${depId}/${id}`, pb);
          }
        } catch {
          // 忽略依赖包 Playbook 加载异常（与同步版容错语义一致）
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

  return { visiblePlaybooks, delegatedActions };
}

/** 模式 B 依赖解析队列项 */
interface DependencyQueueItem {
  pkgId: string;
  requester: string;
  rangeOrSpec: string;
  isDirect: boolean;
}

/** 版本需求记录器：直接或传递版本范围无法收敛时抛版本冲突（同步与异步模式 B 共用） */
function createVersionRequirementRecorder() {
  const versionRequirements = new Map<string, Array<{ requester: string; rangeOrVersion: string }>>();
  return {
    record(pkgId: string, requester: string, rangeOrVersion: string): void {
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
    },
    get(pkgId: string): Array<{ requester: string; rangeOrVersion: string }> {
      return versionRequirements.get(pkgId) || [];
    },
  };
}

/** 计算依赖的 node_modules 候选名列表（locked.npmPackage 优先，其次 rangeOrSpec 与 pkgId） */
function buildCandidateNames(item: DependencyQueueItem, lockedNpmPackage?: string): string[] {
  const candidateNames: string[] = [];
  if (lockedNpmPackage) {
    candidateNames.push(lockedNpmPackage);
  }
  candidateNames.push(item.rangeOrSpec);
  candidateNames.push(item.pkgId);
  return candidateNames;
}

/** 校验既有版本需求与实际版本兼容（不兼容抛 ActionPackageVersionConflictError） */
function assertVersionRequirementsSatisfied(
  pkgId: string,
  reqs: Array<{ requester: string; rangeOrVersion: string }>,
  pkgVersion: string
): void {
  for (const req of reqs) {
    if (!areVersionsCompatible(req.rangeOrVersion, pkgVersion)) {
      throw new ActionPackageVersionConflictError(pkgId, [
        req,
        { requester: pkgId, rangeOrVersion: pkgVersion },
      ]);
    }
  }
}

/** 构造缺失清单时的回退根清单 */
function buildFallbackRootManifest(id: string): ActionDockManifest {
  return { id, version: "0.1.0" };
}

/** 解析根包直接依赖并入队（同步与异步模式 B 共用） */
function enqueueRootDependencies(
  rootManifest: ActionDockManifest,
  rootPackageId: string,
  rootNode: PackageNode,
  recorder: ReturnType<typeof createVersionRequirementRecorder>
): DependencyQueueItem[] {
  const queue: DependencyQueueItem[] = [];
  for (const [depId, spec] of Object.entries(rootManifest.dependencies || {})) {
    rootNode.directDependencies.add(depId);
    recorder.record(depId, rootPackageId, spec);
    queue.push({
      pkgId: depId,
      requester: rootPackageId,
      rangeOrSpec: spec,
      isDirect: true,
    });
  }
  return queue;
}

/** 读取 packageRoots 显式映射字典（数组形态不参与映射） */
function resolvePackageRootsRecord(
  packageRoots: PackageGraphBuilderOptions["packageRoots"]
): Record<string, string> | undefined {
  return packageRoots && !Array.isArray(packageRoots)
    ? (packageRoots as Record<string, string>)
    : undefined;
}

/** 依赖目录定位结果：三来源（显式映射 / dev 链接 / node_modules 逐级上溯） */
interface LocatedDependencyDir {
  pkgDir: string | null;
  exists: boolean;
}

/** 依赖包目录三来源定位上下文 */
interface DependencyLocateContext {
  absProjectRoot: string;
  packageRootsRecord?: Record<string, string>;
  devLinkMap: Map<string, string>;
  lockedNpmPackage?: string;
}
/**
 * 依赖包目录三来源定位（同步版，buildSync 模式 B 队列推进专用）。
 *
 * 优先级：packageRoots 显式映射 → devLinkMap 链接 → 自工程根逐级向上
 * 遍历 node_modules（候选名：locked.npmPackage、rangeOrSpec、pkgId）。
 */
function locatePackageDirSync(
  item: DependencyQueueItem,
  ctx: DependencyLocateContext
): LocatedDependencyDir {
  const { absProjectRoot, packageRootsRecord, devLinkMap, lockedNpmPackage } = ctx;

  if (packageRootsRecord?.[item.pkgId]) {
    const dir = packageRootsRecord[item.pkgId];
    return { pkgDir: dir, exists: existsSync(dir) };
  }
  if (devLinkMap.has(item.pkgId)) {
    const dir = devLinkMap.get(item.pkgId)!;
    return { pkgDir: dir, exists: existsSync(dir) };
  }

  const candidateNames = buildCandidateNames(item, lockedNpmPackage);
  let cur = absProjectRoot;
  for (;;) {
    for (const candName of candidateNames) {
      const candPath = join(cur, "node_modules", candName);
      if (existsSync(candPath) && existsSync(join(candPath, MANIFEST_FILE_NAME))) {
        return { pkgDir: candPath, exists: true };
      }
    }
    const parent = dirname(cur);
    if (parent === cur) {
      return { pkgDir: null, exists: false };
    }
    cur = parent;
  }
}

/** 依赖包目录三来源定位（异步版，探测不阻塞事件循环，语义与同步版一致） */
async function locatePackageDirAsync(
  item: DependencyQueueItem,
  ctx: DependencyLocateContext
): Promise<LocatedDependencyDir> {
  const { absProjectRoot, packageRootsRecord, devLinkMap, lockedNpmPackage } = ctx;

  if (packageRootsRecord?.[item.pkgId]) {
    const dir = packageRootsRecord[item.pkgId];
    return { pkgDir: dir, exists: await pathExistsAsync(dir) };
  }
  if (devLinkMap.has(item.pkgId)) {
    const dir = devLinkMap.get(item.pkgId)!;
    return { pkgDir: dir, exists: await pathExistsAsync(dir) };
  }

  const candidateNames = buildCandidateNames(item, lockedNpmPackage);
  let cur = absProjectRoot;
  for (;;) {
    for (const candName of candidateNames) {
      const candPath = join(cur, "node_modules", candName);
      if (
        (await pathExistsAsync(candPath)) &&
        (await pathExistsAsync(join(candPath, MANIFEST_FILE_NAME)))
      ) {
        return { pkgDir: candPath, exists: true };
      }
    }
    const parent = dirname(cur);
    if (parent === cur) {
      return { pkgDir: null, exists: false };
    }
    cur = parent;
  }
}

/** 依赖清单校验上下文：目录、锁定信息与既有版本需求 */
interface ManifestVerifyContext {
  pkgDir: string;
  locked?: { manifestDigest?: string; version?: string };
  versionRequirements: Array<{ requester: string; rangeOrVersion: string }>;
}

/**
 * 读取依赖包清单并校验锁摘要与版本需求（同步版）。
 *
 * 失败链：清单缺失（MANIFEST_NOT_FOUND）→ 读取失败（MANIFEST_READ_FAILED）→
 * 锁摘要不一致（MANIFEST_DIGEST_MISMATCH）→ 既有版本需求不兼容
 * （ActionPackageVersionConflictError）。
 */
function verifyManifestLockSync(
  item: DependencyQueueItem,
  ctx: ManifestVerifyContext
): ActionDockManifest {
  const { pkgDir, locked, versionRequirements } = ctx;
  const manifestPath = join(pkgDir, MANIFEST_FILE_NAME);

  if (!existsSync(manifestPath)) {
    throw new ActionDockError(
      MANIFEST_NOT_FOUND,
      `Action package '${item.pkgId}' at '${pkgDir}' misses required manifest 'actiondock.json'`
    );
  }

  let manifestRaw: string;
  try {
    manifestRaw = readFileSync(manifestPath, "utf-8");
  } catch (err: any) {
    throw new ActionDockError(
      MANIFEST_READ_FAILED,
      `Failed to read manifest for '${item.pkgId}': ${err.message}`
    );
  }

  const depManifest = parseJsonWithoutDuplicates<ActionDockManifest>(manifestRaw);
  assertManifestDigest(item.pkgId, depManifest, locked);
  assertVersionRequirementsSatisfied(
    item.pkgId,
    versionRequirements,
    depManifest.version || locked?.version || "0.1.0"
  );
  return depManifest;
}

/** 读取依赖包清单并校验锁摘要与版本需求（异步版，失败链与同步版一致） */
async function verifyManifestLockAsync(
  item: DependencyQueueItem,
  ctx: ManifestVerifyContext
): Promise<ActionDockManifest> {
  const { pkgDir, locked, versionRequirements } = ctx;
  const manifestPath = join(pkgDir, MANIFEST_FILE_NAME);

  if (!(await pathExistsAsync(manifestPath))) {
    throw new ActionDockError(
      MANIFEST_NOT_FOUND,
      `Action package '${item.pkgId}' at '${pkgDir}' misses required manifest 'actiondock.json'`
    );
  }

  let manifestRaw: string;
  try {
    manifestRaw = await readFile(manifestPath, "utf-8");
  } catch (err: any) {
    throw new ActionDockError(
      MANIFEST_READ_FAILED,
      `Failed to read manifest for '${item.pkgId}': ${err.message}`
    );
  }

  const depManifest = parseJsonWithoutDuplicates<ActionDockManifest>(manifestRaw);
  assertManifestDigest(item.pkgId, depManifest, locked);
  assertVersionRequirementsSatisfied(
    item.pkgId,
    versionRequirements,
    depManifest.version || locked?.version || "0.1.0"
  );
  return depManifest;
}

/** 锁摘要一致性断言（锁定摘要存在且不一致时抛 MANIFEST_DIGEST_MISMATCH） */
function assertManifestDigest(
  pkgId: string,
  manifest: ActionDockManifest,
  locked?: { manifestDigest?: string }
): void {
  const actualDigest = computeManifestDigest(manifest);
  if (locked?.manifestDigest && locked.manifestDigest !== actualDigest) {
    throw new ActionDockError(
      MANIFEST_DIGEST_MISMATCH,
      `Manifest digest mismatch for package '${pkgId}': expected '${locked.manifestDigest}', got '${actualDigest}'. Re-resolution required.`
    );
  }
}

/** 依赖闭包队列推进共享上下文（同步与异步 resolveDependencyClosure 共用） */
interface DependencyClosureContext {
  nodes: Map<string, PackageNode>;
  queue: DependencyQueueItem[];
  recorder: ReturnType<typeof createVersionRequirementRecorder>;
  absProjectRoot: string;
  packageRootsRecord?: Record<string, string>;
  devLinkMap: Map<string, string>;
  lockfile?: ActionDockLockfile | null;
  generation: string;
}

/** 已入图依赖的重复需求断言：实际版本必须兼容全部既有需求 */
function assertExistingNodeVersionSatisfied(
  item: DependencyQueueItem,
  existingNode: PackageNode,
  recorder: ReturnType<typeof createVersionRequirementRecorder>
): void {
  const pkgVer = existingNode.version || existingNode.manifest.version || "0.1.0";
  assertVersionRequirementsSatisfied(item.pkgId, recorder.get(item.pkgId), pkgVer);
}

/** 依赖解析失败：目录未定位或定位结果在磁盘上不存在 */
function throwPackageNotInstalled(item: DependencyQueueItem, absProjectRoot: string): never {
  throw new ActionDockError(
    PACKAGE_NOT_FOUND,
    `PACKAGE_NOT_FOUND: Package '${item.pkgId}' required by '${item.requester}' is not installed in ${absProjectRoot}. Please run 'ad add ${item.rangeOrSpec}'.`
  );
}

/** 依据清单构造依赖节点并入图，随后将子依赖记入版本需求并入队 */
function enqueueDependencyNode(
  item: DependencyQueueItem,
  depManifest: ActionDockManifest,
  pkgDir: string,
  lockedNpmPackage: string | undefined,
  ctx: DependencyClosureContext
): void {
  const { nodes, queue, recorder, generation } = ctx;
  const identity = createPackageIdentity({
    id: item.pkgId,
    instanceId: `${item.pkgId}:${pkgDir}`,
    generation,
  });

  nodes.set(
    item.pkgId,
    createPackageNodeFields({
      id: item.pkgId,
      root: pkgDir,
      manifest: depManifest,
      npmPackage: lockedNpmPackage || item.rangeOrSpec,
      isDirect: item.isDirect,
      isRoot: false,
      identity,
    })
  );

  for (const [subDepId, subSpec] of Object.entries(depManifest.dependencies || {})) {
    recorder.record(subDepId, item.pkgId, subSpec);
    if (!nodes.has(subDepId)) {
      queue.push({
        pkgId: subDepId,
        requester: item.pkgId,
        rangeOrSpec: subSpec,
        isDirect: false,
      });
    }
  }
}

/**
 * 依赖闭包队列推进（同步版，buildSync 模式 B 专用）。
 *
 * 逐项完成：三来源定位 → 清单读取与摘要/版本校验 → 节点构造 → 子依赖入队。
 */
function resolveDependencyClosureSync(ctx: DependencyClosureContext): void {
  const { nodes, queue, recorder, absProjectRoot, packageRootsRecord, devLinkMap, lockfile } = ctx;

  while (queue.length > 0) {
    const item = queue.shift()!;
    const existingNode = nodes.get(item.pkgId);
    if (existingNode) {
      assertExistingNodeVersionSatisfied(item, existingNode, recorder);
      continue;
    }

    const locked = lockfile?.packages?.[item.pkgId];
    const { pkgDir, exists } = locatePackageDirSync(item, {
      absProjectRoot,
      packageRootsRecord,
      devLinkMap,
      lockedNpmPackage: locked?.npmPackage,
    });
    if (!pkgDir || !exists) {
      throwPackageNotInstalled(item, absProjectRoot);
    }

    const depManifest = verifyManifestLockSync(item, {
      pkgDir,
      locked,
      versionRequirements: recorder.get(item.pkgId),
    });
    enqueueDependencyNode(item, depManifest, pkgDir, locked?.npmPackage, ctx);
  }
}

/** 依赖闭包队列推进（异步版，语义与同步版一致，文件系统访问不阻塞事件循环） */
async function resolveDependencyClosureAsync(ctx: DependencyClosureContext): Promise<void> {
  const { nodes, queue, recorder, absProjectRoot, packageRootsRecord, devLinkMap, lockfile } = ctx;

  while (queue.length > 0) {
    const item = queue.shift()!;
    const existingNode = nodes.get(item.pkgId);
    if (existingNode) {
      assertExistingNodeVersionSatisfied(item, existingNode, recorder);
      continue;
    }

    const locked = lockfile?.packages?.[item.pkgId];
    const { pkgDir, exists } = await locatePackageDirAsync(item, {
      absProjectRoot,
      packageRootsRecord,
      devLinkMap,
      lockedNpmPackage: locked?.npmPackage,
    });
    if (!pkgDir || !exists) {
      throwPackageNotInstalled(item, absProjectRoot);
    }

    const depManifest = await verifyManifestLockAsync(item, {
      pkgDir,
      locked,
      versionRequirements: recorder.get(item.pkgId),
    });
    enqueueDependencyNode(item, depManifest, pkgDir, locked?.npmPackage, ctx);
  }
}

/** 收集全局软链接包映射（同步版）：冲突拋 PACKAGE_ID_CONFLICT，其余扫描异常忽略 */
function collectDevLinkMapSync(
  customHome: string | undefined,
  scanLinked: boolean,
  rootPackageId: string,
  absProjectRoot: string
): Map<string, string> {
  const devLinkMap = new Map<string, string>();
  if (!scanLinked) {
    return devLinkMap;
  }
  try {
    const linked = listLinkedPackages(customHome);
    for (const entry of linked) {
      if (existsSync(entry.path)) {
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
    // 忽略扫描外部链接包非冲突异常
  }
  return devLinkMap;
}

/** 收集全局软链接包映射（异步版，容错语义与同步版一致） */
async function collectDevLinkMapAsync(
  customHome: string | undefined,
  scanLinked: boolean,
  rootPackageId: string,
  absProjectRoot: string
): Promise<Map<string, string>> {
  const devLinkMap = new Map<string, string>();
  if (!scanLinked) {
    return devLinkMap;
  }
  try {
    const linked = await listLinkedPackagesAsync(customHome);
    for (const entry of linked) {
      if (await pathExistsAsync(entry.path)) {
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
    // 忽略扫描外部链接包非冲突异常
  }
  return devLinkMap;
}

/** 补录未入图的软链接包为直接依赖节点（同步版，解析失败的链接包忽略） */
function attachRemainingDevLinkNodesSync(
  nodes: Map<string, PackageNode>,
  devLinkMap: Map<string, string>,
  rootPackageId: string,
  rootNode: PackageNode,
  generation: string
): void {
  for (const [devPkgId, devPkgDir] of devLinkMap.entries()) {
    if (devPkgId !== rootPackageId && !nodes.has(devPkgId) && existsSync(devPkgDir)) {
      const manifestPath = join(devPkgDir, MANIFEST_FILE_NAME);
      if (!existsSync(manifestPath)) continue;
      try {
        const manifestRaw = readFileSync(manifestPath, "utf-8");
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
      } catch {
        // 忽略解析失败的链接包
      }
    }
  }
}

/** 补录未入图的软链接包为直接依赖节点（异步版，容错语义与同步版一致） */
async function attachRemainingDevLinkNodesAsync(
  nodes: Map<string, PackageNode>,
  devLinkMap: Map<string, string>,
  rootPackageId: string,
  rootNode: PackageNode,
  generation: string
): Promise<void> {
  for (const [devPkgId, devPkgDir] of devLinkMap.entries()) {
    if (
      devPkgId !== rootPackageId &&
      !nodes.has(devPkgId) &&
      (await pathExistsAsync(devPkgDir))
    ) {
      const manifestPath = join(devPkgDir, MANIFEST_FILE_NAME);
      if (!(await pathExistsAsync(manifestPath))) continue;
      try {
        const manifestRaw = await readFile(manifestPath, "utf-8");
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
      } catch {
        // 忽略解析失败的链接包
      }
    }
  }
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

  /**
   * 同步构建包依赖拓扑图（模式 A：显式包集合）。
   */
  private buildFromPackages(nodes: Map<string, PackageNode>, generation: string): PackageGraph {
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

    const effectiveRootNode = rootIdentity ? nodes.get(rootIdentity.id) : undefined;
    const { visiblePlaybooks, delegatedActions } = collectVisiblePlaybooks(effectiveRootNode, nodes);
    return new DefaultPackageGraph(nodes, rootIdentity, visiblePlaybooks, delegatedActions);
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
      const fields = createPackageNodeFields({
        id: pkg.id,
        root: pkg.root,
        manifest: pkg.manifest,
        npmPackage: pkg.id,
        isDirect: Boolean(pkg.isCurrentProject),
        isRoot: Boolean(pkg.isCurrentProject),
        generation,
      });
      nodes.set(pkg.id, fields);
    }

    return new DefaultPackageGraph(nodes);
  }

  /**
   * 异步构建包依赖拓扑图（模式 C：全局包发现）。
   */
  private async buildFromGlobalDiscoveryAsync(
    nodes: Map<string, PackageNode>,
    generation: string
  ): Promise<PackageGraph> {
    const discOpts: PackageDiscoveryOptions = {
      ...this.options.discoveryOptions,
      customHome: this.options.discoveryOptions?.customHome ?? this.options.customHome,
      scanLinkedPackages:
        this.options.discoveryOptions?.scanLinkedPackages ?? this.options.allowDevLinks ?? true,
    };
    const discovered = await new PackageDiscovery(discOpts).discover();
    for (const pkg of discovered) {
      const fields = createPackageNodeFields({
        id: pkg.id,
        root: pkg.root,
        manifest: pkg.manifest,
        npmPackage: pkg.id,
        isDirect: Boolean(pkg.isCurrentProject),
        isRoot: Boolean(pkg.isCurrentProject),
        generation,
      });
      nodes.set(pkg.id, fields);
    }

    return new DefaultPackageGraph(nodes);
  }

  /**
   * 同步构建包依赖拓扑图。
   * 仅供 CLI 一次性进程使用；事件循环内的持续服务路径应改用 buildAsync。
   */
  public buildSync(): PackageGraph {
    const projectRoot = this.options.projectRoot || this.options.root;
    const absProjectRoot = projectRoot ? resolve(projectRoot) : undefined;
    const generation = this.options.generationId || crypto.randomUUID();
    const nodes = new Map<string, PackageNode>();

    // 模式 A：显式包集合模式（由 Host.rebuildGraphAndCatalog 或测试直接传入已发现包）
    if (this.options.packages) {
      return this.buildFromPackages(nodes, generation);
    }

    // 模式 B：单工程或根目录依赖解析闭包构建
    if (absProjectRoot) {
      let rootManifest: ActionDockManifest | undefined = this.options.manifest;
      if (!rootManifest && existsSync(absProjectRoot)) {
        // 与 package/runtime 对齐的防幽灵包语义：文件存在但解析失败（损坏 JSON、
        // 校验失败）时直接向上抛出；仅当确实不存在清单文件时才允许回退默认清单。
        rootManifest = loadManifest(absProjectRoot) || loadProjectConfig(absProjectRoot);
      }
      if (!rootManifest) {
        rootManifest = buildFallbackRootManifest(basename(absProjectRoot));
      }

      const rootPackageId = rootManifest.id;
      const rootIdentity = createPackageIdentity({
        id: rootPackageId,
        instanceId: `${rootPackageId}:${absProjectRoot}`,
        generation,
      });

      const rootNode: PackageNode = {
        ...createPackageNodeFields({
          id: rootPackageId,
          root: absProjectRoot,
          manifest: rootManifest,
          npmPackage: rootPackageId,
          isDirect: true,
          isRoot: true,
          identity: rootIdentity,
        }),
      };
      nodes.set(rootPackageId, rootNode);

      const lockfile =
        this.options.lockfile ?? loadLockfile(absProjectRoot);

      const scanLinked = Boolean(
        this.options.discoveryOptions?.scanLinkedPackages ?? this.options.allowDevLinks
      );
      const devLinkMap = collectDevLinkMapSync(
        this.options.customHome,
        scanLinked,
        rootPackageId,
        absProjectRoot
      );

      const recorder = createVersionRequirementRecorder();
      const queue = enqueueRootDependencies(rootManifest, rootPackageId, rootNode, recorder);

      resolveDependencyClosureSync({
        nodes,
        queue,
        recorder,
        absProjectRoot,
        packageRootsRecord: resolvePackageRootsRecord(this.options.packageRoots),
        devLinkMap,
        lockfile,
        generation,
      });

      if (scanLinked) {
        attachRemainingDevLinkNodesSync(nodes, devLinkMap, rootPackageId, rootNode, generation);
      }

      linkDirectDependencies(nodes);
      computeTransitiveDependencies(nodes);

      const { visiblePlaybooks, delegatedActions } = collectVisiblePlaybooks(rootNode, nodes);
      return new DefaultPackageGraph(nodes, rootIdentity, visiblePlaybooks, delegatedActions);
    }

    // 模式 C：全局包发现构建
    return this.buildFromGlobalDiscovery(nodes, generation);
  }

  /**
   * 异步构建包依赖拓扑图。
   * node_modules 逐级探测、清单与锁文件读取、链接包扫描均走 fs/promises，
   * 不阻塞事件循环；事件循环内的持续服务路径（Host 初始化等）应优先使用本变体。
   */
  public async buildAsync(): Promise<PackageGraph> {
    const projectRoot = this.options.projectRoot || this.options.root;
    const absProjectRoot = projectRoot ? resolve(projectRoot) : undefined;
    const generation = this.options.generationId || crypto.randomUUID();
    const nodes = new Map<string, PackageNode>();

    // 模式 A：显式包集合模式（无文件系统遍历，直接复用同步装配）
    if (this.options.packages) {
      return this.buildFromPackages(nodes, generation);
    }

    // 模式 B：单工程或根目录依赖解析闭包构建
    if (absProjectRoot) {
      let rootManifest: ActionDockManifest | undefined = this.options.manifest;
      if (!rootManifest && (await pathExistsAsync(absProjectRoot))) {
        // 防幽灵包语义与同步版一致：解析失败直接向上抛出，仅缺失时回退默认清单
        rootManifest = (await loadManifestAsync(absProjectRoot)) || (await loadProjectConfigAsync(absProjectRoot));
      }
      if (!rootManifest) {
        rootManifest = buildFallbackRootManifest(basename(absProjectRoot));
      }

      const rootPackageId = rootManifest.id;
      const rootIdentity = createPackageIdentity({
        id: rootPackageId,
        instanceId: `${rootPackageId}:${absProjectRoot}`,
        generation,
      });

      const rootNode: PackageNode = {
        ...createPackageNodeFields({
          id: rootPackageId,
          root: absProjectRoot,
          manifest: rootManifest,
          npmPackage: rootPackageId,
          isDirect: true,
          isRoot: true,
          identity: rootIdentity,
        }),
      };
      nodes.set(rootPackageId, rootNode);

      const lockfile =
        this.options.lockfile ?? (await loadLockfileAsync(absProjectRoot));

      const scanLinked = Boolean(
        this.options.discoveryOptions?.scanLinkedPackages ?? this.options.allowDevLinks
      );
      const devLinkMap = await collectDevLinkMapAsync(
        this.options.customHome,
        scanLinked,
        rootPackageId,
        absProjectRoot
      );

      const recorder = createVersionRequirementRecorder();
      const queue = enqueueRootDependencies(rootManifest, rootPackageId, rootNode, recorder);

      await resolveDependencyClosureAsync({
        nodes,
        queue,
        recorder,
        absProjectRoot,
        packageRootsRecord: resolvePackageRootsRecord(this.options.packageRoots),
        devLinkMap,
        lockfile,
        generation,
      });

      if (scanLinked) {
        await attachRemainingDevLinkNodesAsync(nodes, devLinkMap, rootPackageId, rootNode, generation);
      }

      linkDirectDependencies(nodes);
      computeTransitiveDependencies(nodes);

      const { visiblePlaybooks, delegatedActions } = await collectVisiblePlaybooksAsync(rootNode, nodes);
      return new DefaultPackageGraph(nodes, rootIdentity, visiblePlaybooks, delegatedActions);
    }

    // 模式 C：全局包发现构建
    return this.buildFromGlobalDiscoveryAsync(nodes, generation);
  }
}
