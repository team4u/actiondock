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
 * 聚合根包与其直接依赖包的可见 Playbook，并推导委托点名的 Action 集合（单一事实源）。
 *
 * 可见 Playbook 仅作为推导 delegatedActions 的中间结果，不落入图字段；
 * 运行时规程调阅走 resolvePlaybook 重新读盘（含声明合并与正文回退）。
 * 单包 Playbook 清单损坏时输出告警后跳过，不中断图构建。
 */
function collectDelegatedActions(
  rootNode: PackageNode | undefined,
  nodes: Map<string, PackageNode>
): ReadonlySet<string> {
  const visiblePlaybooks = new Map<string, PlaybookDefinition>();
  const delegatedActions = new Set<string>();
  if (rootNode && rootNode.root && existsSync(rootNode.root)) {
    try {
      const rootPbs = loadPlaybooks(rootNode.root, undefined, rootNode.manifest);
      for (const [id, pb] of rootPbs.entries()) {
        visiblePlaybooks.set(id, pb);
        visiblePlaybooks.set(`${rootNode.packageId}/${id}`, pb);
      }
    } catch (err: any) {
      console.warn(
        `[PackageGraph] Failed to load playbooks for root package '${rootNode.packageId}' from '${rootNode.root}': ${err?.message || String(err)}`
      );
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
        } catch (err: any) {
          console.warn(
            `[PackageGraph] Failed to load playbooks for dependency package '${depId}' from '${depNode.root}': ${err?.message || String(err)}`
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
 * 聚合根包与其直接依赖包的可见 Playbook 并推导委托点名的 Action 集合（异步版）。
 * 宿主初始化优先入口（buildAsync）专用：目录探测与规程正文读取全部走
 * fs/promises，不阻塞事件循环；决策语义与同步版完全一致。
 */
async function collectDelegatedActionsAsync(
  rootNode: PackageNode | undefined,
  nodes: Map<string, PackageNode>
): Promise<ReadonlySet<string>> {
  const visiblePlaybooks = new Map<string, PlaybookDefinition>();
  const delegatedActions = new Set<string>();
  if (rootNode && rootNode.root && (await pathExistsAsync(rootNode.root))) {
    try {
      const rootPbs = await loadPlaybooksAsync(rootNode.root, undefined, rootNode.manifest);
      for (const [id, pb] of rootPbs.entries()) {
        visiblePlaybooks.set(id, pb);
        visiblePlaybooks.set(`${rootNode.packageId}/${id}`, pb);
      }
    } catch (err: any) {
      console.warn(
        `[PackageGraph] Failed to load playbooks for root package '${rootNode.packageId}' from '${rootNode.root}': ${err?.message || String(err)}`
      );
    }

    for (const depId of rootNode.directDependencies) {
      if (depId === rootNode.packageId) continue;
      const depNode = nodes.get(depId);
      if (depNode && depNode.root && (await pathExistsAsync(depNode.root))) {
        try {
          const depPbs = await loadPlaybooksAsync(depNode.root, undefined, depNode.manifest);
          for (const [id, pb] of depPbs.entries()) {
            visiblePlaybooks.set(`${depId}/${id}`, pb);
          }
        } catch (err: any) {
          console.warn(
            `[PackageGraph] Failed to load playbooks for dependency package '${depId}' from '${depNode.root}': ${err?.message || String(err)}`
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
 * 逐级向上查找 node_modules 定位依赖包目录。
 * 优先锁定 npm 包名，其次原始引用规格与包标识，命中含清单目录即返回。
 */
function resolvePackageDir(
  absProjectRoot: string,
  candidateNames: string[]
): string | null {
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

/**
 * 读取工程根清单：缺失时回退默认清单。
 * 损坏（解析/校验失败）与缺失必须区分：损坏时输出含路径的告警，禁止静默伤装根包。
 */
function loadRootManifestOrDefault(absProjectRoot: string): ActionDockManifest {
  try {
    const manifest = loadManifest(absProjectRoot) || loadProjectConfig(absProjectRoot);
    if (manifest) {
      return manifest;
    }
  } catch (err: any) {
    warnRootManifestFallback(absProjectRoot, err);
  }
  return {
    id: basename(absProjectRoot),
    version: "0.1.0",
  };
}

/**
 * 读取工程根清单（异步版）：缺失时回退默认清单。
 * 宿主初始化优先入口（buildAsync）专用，磁盘读取走 fs/promises 不阻塞事件循环；
 * 容错语义与同步版完全一致（共用同一告警与回退单一事实源）。
 */
async function loadRootManifestOrDefaultAsync(absProjectRoot: string): Promise<ActionDockManifest> {
  try {
    const manifest = (await loadManifestAsync(absProjectRoot)) || (await loadProjectConfigAsync(absProjectRoot));
    if (manifest) {
      return manifest;
    }
  } catch (err: any) {
    warnRootManifestFallback(absProjectRoot, err);
  }
  return {
    id: basename(absProjectRoot),
    version: "0.1.0",
  };
}

/** 根清单损坏时的告警输出（同步与异步分支共用）。 */
function warnRootManifestFallback(absProjectRoot: string, err: any): void {
  if (err?.code !== "PROJECT_CONFIG_NOT_FOUND" && err?.code !== "MANIFEST_NOT_FOUND") {
    console.warn(
      `[PackageGraph] Failed to load manifest at '${absProjectRoot}', falling back to default root package: ${err?.message || String(err)}`
    );
  }
}

/**
 * 校验已解析依赖清单并构建图节点（同步与异步闭包构建共用的纯函数）。
 * 覆盖摘要核验、版本兼容裁决与节点字段装配，两套 IO 适配共用同一决策逻辑。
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
  versionRequirements: Map<string, Array<{ requester: string; rangeOrVersion: string }>>;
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
  const reqs = args.versionRequirements.get(pkgId) || [];
  for (const req of reqs) {
    if (!areVersionsCompatible(req.rangeOrVersion, pkgVersion)) {
      throw new ActionPackageVersionConflictError(pkgId, [
        req,
        { requester: pkgId, rangeOrVersion: pkgVersion },
      ]);
    }
  }

  const identity = createPackageIdentity({
    id: pkgId,
    instanceId: `${pkgId}:${pkgDir}`,
    generation,
  });

  return {
    ...createPackageNodeFields({
      id: pkgId,
      root: pkgDir,
      manifest: depManifest,
      npmPackage,
      isDirect,
      isRoot: false,
      identity,
    }),
  };
}

/**
 * 工程闭包构建共享状态：版本需求登记、队列项与 devLink 合并决策的单一事实源。
 *
 * 同步与异步两套 BFS 驱动仅注入不同的 IO 适配，决策逻辑（版本兼容裁决、
 * PACKAGE_NOT_FOUND / MANIFEST_READ_FAILED 错误映射、devLink 合并）全部收敛
 * 在本模块级函数与共享状态对象中，禁止任一驱动另行拷贝。
 */
interface ProjectClosureState {
  /** 已构建节点映射（与构建器 nodes 同一实例） */
  nodes: Map<string, PackageNode>;
  /** 依赖包标识到版本需求列表的登记表 */
  versionRequirements: Map<string, Array<{ requester: string; rangeOrVersion: string }>>;
  /** 待处理 BFS 队列项 */
  queue: Array<{
    pkgId: string;
    requester: string;
    rangeOrSpec: string;
    isDirect: boolean;
  }>;
}

/** 创建工程闭包共享状态并完成根包初始化（共享初始化）。 */
function createClosureState(
  nodes: Map<string, PackageNode>,
  rootManifest: ActionDockManifest,
  rootPackageId: string,
  rootNode: PackageNode
): ProjectClosureState {
  const state: ProjectClosureState = {
    nodes,
    versionRequirements: new Map(),
    queue: [],
  };
  seedClosureQueue(state, rootManifest, rootPackageId, rootNode);
  return state;
}

/**
 * 登记一次版本需求：与既有需求不可兼容时立即抛出版本冲突错误（共享决策）。
 */
function recordRequirement(
  state: ProjectClosureState,
  pkgId: string,
  requester: string,
  rangeOrVersion: string
): void {
  const existing = state.versionRequirements.get(pkgId) || [];
  for (const req of existing) {
    if (!areVersionsCompatible(req.rangeOrVersion, rangeOrVersion)) {
      throw new ActionPackageVersionConflictError(pkgId, [
        req,
        { requester, rangeOrVersion },
      ]);
    }
  }
  existing.push({ requester, rangeOrVersion });
  state.versionRequirements.set(pkgId, existing);
}

/**
 * 队列项已入图时校验既有节点版本与全部登记需求兼容（共享决策）。
 */
function verifyQueuedNodeVersion(
  state: ProjectClosureState,
  pkgId: string,
  existingNode: PackageNode
): void {
  const pkgVer = existingNode.version || existingNode.manifest.version || "0.1.0";
  const reqs = state.versionRequirements.get(pkgId) || [];
  for (const req of reqs) {
    if (!areVersionsCompatible(req.rangeOrVersion, pkgVer)) {
      throw new ActionPackageVersionConflictError(pkgId, [
        req,
        { requester: pkgId, rangeOrVersion: pkgVer },
      ]);
    }
  }
}

/**
 * 装配根包节点（共享初始化）：同步与异步闭包构建共用。
 */
function createRootNode(
  rootManifest: ActionDockManifest,
  absProjectRoot: string,
  generation: string
): { rootPackageId: string; rootIdentity: PackageIdentity; rootNode: PackageNode } {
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
  return { rootPackageId, rootIdentity, rootNode };
}

/**
 * 构造包目录未命中时的 PACKAGE_NOT_FOUND 错误（共享错误映射）。
 */
function createPackageNotFoundError(
  pkgId: string,
  requester: string,
  rangeOrSpec: string,
  absProjectRoot: string
): ActionDockError {
  return new ActionDockError(
    PACKAGE_NOT_FOUND,
    `PACKAGE_NOT_FOUND: Package '${pkgId}' required by '${requester}' is not installed in ${absProjectRoot}. Please run 'ad add ${rangeOrSpec}'.`
  );
}

/**
 * 构造清单缺失错误（共享错误映射）。
 */
function createManifestNotFoundError(pkgId: string, pkgDir: string): ActionDockError {
  return new ActionDockError(
    MANIFEST_NOT_FOUND,
    `Action package '${pkgId}' at '${pkgDir}' misses required manifest 'actiondock.json'`
  );
}

/**
 * 构造清单读取失败错误（共享错误映射）。
 */
function createManifestReadFailedError(pkgId: string, cause: any): ActionDockError {
  return new ActionDockError(
    MANIFEST_READ_FAILED,
    `Failed to read manifest for '${pkgId}': ${cause.message}`
  );
}

/**
 * 计算依赖包目录查找候选名列表：锁定 npm 包名优先，其次引用规格与包标识。
 */
function buildCandidateNames(lockedNpmPackage: string | undefined, item: {
  rangeOrSpec: string;
  pkgId: string;
}): string[] {
  const candidateNames: string[] = [];
  if (lockedNpmPackage) {
    candidateNames.push(lockedNpmPackage);
  }
  candidateNames.push(item.rangeOrSpec);
  candidateNames.push(item.pkgId);
  return candidateNames;
}

/**
 * 解析依赖包目录：显式 packageRoots 优先，其次 devLink 映射，最后逐级向上查找 node_modules。
 * 目录存在性由调用方的 pathExists 适配器判定（同步/异步双轨仅在此处分野）。
 */
interface PackageDirResolver {
  (
    item: { pkgId: string; requester: string; rangeOrSpec: string },
    locked: { npmPackage?: string; manifestDigest?: string; version?: string } | undefined
  ): string | null;
}

/**
 * 装配 devLink 合并映射：扫描全局链接包并执行根包冲突裁决（共享决策）。
 *
 * 除 PACKAGE_ID_CONFLICT 冲突必须透传外，其余扫描失败输出告警后跳过，
 * 与 PackageDiscovery 的注册表加载失败告警语义对齐，杜绝 devLink 包无声消失。
 */
function collectDevLinkMap(
  options: PackageGraphBuilderOptions,
  rootPackageId: string,
  absProjectRoot: string
): Map<string, string> {
  const devLinkMap = new Map<string, string>();
  const scanLinked = Boolean(
    options.discoveryOptions?.scanLinkedPackages ?? options.allowDevLinks
  );
  if (!scanLinked) {
    return devLinkMap;
  }
  try {
    const registry = loadRegistry(options.customHome);
    const linked = getEffectiveLinkedPackages(registry);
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
    console.warn(
      `[PackageGraph] Failed to scan linked packages (customHome: '${options.customHome ?? "default"}'): ${err?.message || String(err)}`
    );
  }
  return devLinkMap;
}

/**
 * 装配 devLink 合并映射（异步版）：注册表读取与路径探测全部走 fs/promises，
 * 决策语义（扫描开关、冲突裁决、非冲突告警）与同步版完全一致，
 * 供宿主初始化优先入口 buildAsync 的工程闭包路径使用。
 */
async function collectDevLinkMapAsync(
  options: PackageGraphBuilderOptions,
  rootPackageId: string,
  absProjectRoot: string
): Promise<Map<string, string>> {
  const devLinkMap = new Map<string, string>();
  const scanLinked = Boolean(
    options.discoveryOptions?.scanLinkedPackages ?? options.allowDevLinks
  );
  if (!scanLinked) {
    return devLinkMap;
  }
  try {
    const registry = await loadRegistryAsync(options.customHome);
    const linked = getEffectiveLinkedPackages(registry);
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
    console.warn(
      `[PackageGraph] Failed to scan linked packages (customHome: '${options.customHome ?? "default"}'): ${err?.message || String(err)}`
    );
  }
  return devLinkMap;
}

/**
 * 读取根包直接依赖并入队（共享初始化）。
 */
function seedClosureQueue(
  state: ProjectClosureState,
  rootManifest: ActionDockManifest,
  rootPackageId: string,
  rootNode: PackageNode
): void {
  for (const [depId, spec] of Object.entries(rootManifest.dependencies || {})) {
    rootNode.directDependencies.add(depId);
    recordRequirement(state, depId, rootPackageId, spec);
    state.queue.push({
      pkgId: depId,
      requester: rootPackageId,
      rangeOrSpec: spec,
      isDirect: true,
    });
  }
}

/**
 * 解析显式 packageRoots 字典形态（数组形态不参与闭包寻址）。
 */
function resolvePackageRootsRecord(
  options: PackageGraphBuilderOptions
): Record<string, string> | undefined {
  return options.packageRoots && !Array.isArray(options.packageRoots)
    ? (options.packageRoots as Record<string, string>)
    : undefined;
}

/**
 * 将新解析节点的子依赖登记并入队（共享推进决策）。
 */
function enqueueSubDependencies(
  state: ProjectClosureState,
  parentNode: PackageNode
): void {
  for (const [subDepId, subSpec] of Object.entries(parentNode.manifest.dependencies || {})) {
    recordRequirement(state, subDepId, parentNode.packageId, subSpec);
    if (!state.nodes.has(subDepId)) {
      state.queue.push({
        pkgId: subDepId,
        requester: parentNode.packageId,
        rangeOrSpec: subSpec,
        isDirect: false,
      });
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
    const delegatedActions = collectDelegatedActions(effectiveRootNode, nodes);
    return new DefaultPackageGraph(nodes, rootIdentity, delegatedActions);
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
   * 同步构建包依赖拓扑图（模式 B：工程闭包 BFS）。
   *
   * 决策逻辑（版本裁决、错误映射、devLink 合并、队列推进）与异步版共享
   * 模块级单一事实源，本方法仅提供同步 IO 适配（existsSync/readFileSync）。
   */
  private buildFromProjectClosure(
    nodes: Map<string, PackageNode>,
    absProjectRoot: string,
    generation: string
  ): PackageGraph {
    const rootManifest: ActionDockManifest = this.options.manifest || loadRootManifestOrDefault(absProjectRoot);
    const { rootPackageId, rootIdentity, rootNode } = createRootNode(rootManifest, absProjectRoot, generation);
    nodes.set(rootPackageId, rootNode);

    const lockfile =
      this.options.lockfile ?? loadLockfile(absProjectRoot);
    const devLinkMap = collectDevLinkMap(this.options, rootPackageId, absProjectRoot);
    const scanLinked = Boolean(
      this.options.discoveryOptions?.scanLinkedPackages ?? this.options.allowDevLinks
    );

    const state = createClosureState(nodes, rootManifest, rootPackageId, rootNode);
    const packageRootsRecord = resolvePackageRootsRecord(this.options);

    while (state.queue.length > 0) {
      const item = state.queue.shift()!;
      if (state.nodes.has(item.pkgId)) {
        verifyQueuedNodeVersion(state, item.pkgId, state.nodes.get(item.pkgId)!);
        continue;
      }

      const locked = lockfile?.packages?.[item.pkgId];

      let pkgDir: string | null = null;
      if (packageRootsRecord?.[item.pkgId]) {
        pkgDir = packageRootsRecord[item.pkgId];
      } else if (devLinkMap.has(item.pkgId)) {
        pkgDir = devLinkMap.get(item.pkgId)!;
      } else {
        pkgDir = resolvePackageDir(absProjectRoot, buildCandidateNames(locked?.npmPackage, item));
      }

      if (!pkgDir || !existsSync(pkgDir)) {
        throw createPackageNotFoundError(item.pkgId, item.requester, item.rangeOrSpec, absProjectRoot);
      }

      const manifestPath = join(pkgDir, MANIFEST_FILE_NAME);
      if (!existsSync(manifestPath)) {
        throw createManifestNotFoundError(item.pkgId, pkgDir);
      }

      let manifestRaw: string;
      try {
        manifestRaw = readFileSync(manifestPath, "utf-8");
      } catch (err: any) {
        throw createManifestReadFailedError(item.pkgId, err);
      }

      const newNode = this.verifyAndAdoptDependencyNode({
        state,
        pkgId: item.pkgId,
        pkgDir,
        manifestRaw,
        generation,
        isDirect: item.isDirect,
        npmPackage: locked?.npmPackage || item.rangeOrSpec,
        lockedDigest: locked?.manifestDigest,
        lockedVersion: locked?.version,
      });
      enqueueSubDependencies(state, newNode);
    }

    if (scanLinked) {
      for (const [devPkgId, devPkgDir] of devLinkMap.entries()) {
        if (devPkgId !== rootPackageId && !nodes.has(devPkgId) && existsSync(devPkgDir)) {
          const manifestPath = join(devPkgDir, MANIFEST_FILE_NAME);
          if (!existsSync(manifestPath)) continue;
          try {
            const manifestRaw = readFileSync(manifestPath, "utf-8");
            this.adoptLinkedPackageNode(nodes, rootNode, devPkgId, devPkgDir, manifestRaw, generation);
          } catch (err: any) {
            console.warn(
              `[PackageGraph] Failed to parse linked package manifest '${devPkgId}' at '${devPkgDir}': ${err?.message || String(err)}`
            );
          }
        }
      }
    }

    linkDirectDependencies(nodes);
    computeTransitiveDependencies(nodes);

    const delegatedActions = collectDelegatedActions(rootNode, nodes);
    return new DefaultPackageGraph(nodes, rootIdentity, delegatedActions);
  }

  /**
   * 异步构建包依赖拓扑图（宿主初始化与运行期注册的优先入口）。
   *
   * 模式 B（工程闭包）走真实异步 IO：逐级 node_modules 探测与清单读取均不阻塞事件循环，
   * 决策逻辑与同步版共享 verifyAndCreateDependencyNode 单一事实源。
   * 模式 A 与 C 仅内存计算，直接复用同步实现。
   */
  public async buildAsync(): Promise<PackageGraph> {
    const projectRoot = this.options.projectRoot || this.options.root;
    const absProjectRoot = projectRoot ? resolve(projectRoot) : undefined;
    const generation = this.options.generationId || crypto.randomUUID();
    const nodes = new Map<string, PackageNode>();

    if (this.options.packages) {
      return this.buildFromPackages(nodes, generation);
    }

    if (absProjectRoot) {
      return await this.buildFromProjectClosureAsync(nodes, absProjectRoot, generation);
    }

    return this.buildFromGlobalDiscovery(nodes, generation);
  }

  /** 逐级向上异步探测 node_modules 定位依赖包目录（命中含清单目录即返回）。 */
  private async resolvePackageDirAsync(
    absProjectRoot: string,
    candidateNames: string[]
  ): Promise<string | null> {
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
   * 异步构建包依赖拓扑图（模式 B：工程闭包 BFS，全部磁盘访问走 fs/promises）。
   *
   * 决策逻辑与同步版共享模块级单一事实源，本方法仅提供异步 IO 适配
   * （fsp.stat/fsp.readFile）。
   */
  private async buildFromProjectClosureAsync(
    nodes: Map<string, PackageNode>,
    absProjectRoot: string,
    generation: string
  ): Promise<PackageGraph> {
    const rootManifest: ActionDockManifest =
      this.options.manifest || (await loadRootManifestOrDefaultAsync(absProjectRoot));
    const { rootPackageId, rootIdentity, rootNode } = createRootNode(rootManifest, absProjectRoot, generation);
    nodes.set(rootPackageId, rootNode);

    const lockfile = this.options.lockfile ?? (await loadLockfileAsync(absProjectRoot));
    const devLinkMap = await collectDevLinkMapAsync(this.options, rootPackageId, absProjectRoot);
    const scanLinked = Boolean(
      this.options.discoveryOptions?.scanLinkedPackages ?? this.options.allowDevLinks
    );

    const state = createClosureState(nodes, rootManifest, rootPackageId, rootNode);
    const packageRootsRecord = resolvePackageRootsRecord(this.options);

    while (state.queue.length > 0) {
      const item = state.queue.shift()!;
      if (state.nodes.has(item.pkgId)) {
        verifyQueuedNodeVersion(state, item.pkgId, state.nodes.get(item.pkgId)!);
        continue;
      }

      const locked = lockfile?.packages?.[item.pkgId];

      let pkgDir: string | null = null;
      if (packageRootsRecord?.[item.pkgId]) {
        pkgDir = packageRootsRecord[item.pkgId];
      } else if (devLinkMap.has(item.pkgId)) {
        pkgDir = devLinkMap.get(item.pkgId)!;
      } else {
        pkgDir = await this.resolvePackageDirAsync(absProjectRoot, buildCandidateNames(locked?.npmPackage, item));
      }

      if (!pkgDir || !(await pathExistsAsync(pkgDir))) {
        throw createPackageNotFoundError(item.pkgId, item.requester, item.rangeOrSpec, absProjectRoot);
      }

      const manifestPath = join(pkgDir, MANIFEST_FILE_NAME);
      if (!(await pathExistsAsync(manifestPath))) {
        throw createManifestNotFoundError(item.pkgId, pkgDir);
      }

      let manifestRaw: string;
      try {
        manifestRaw = await fsp.readFile(manifestPath, "utf-8");
      } catch (err: any) {
        throw createManifestReadFailedError(item.pkgId, err);
      }

      const newNode = this.verifyAndAdoptDependencyNode({
        state,
        pkgId: item.pkgId,
        pkgDir,
        manifestRaw,
        generation,
        isDirect: item.isDirect,
        npmPackage: locked?.npmPackage || item.rangeOrSpec,
        lockedDigest: locked?.manifestDigest,
        lockedVersion: locked?.version,
      });
      enqueueSubDependencies(state, newNode);
    }

    if (scanLinked) {
      for (const [devPkgId, devPkgDir] of devLinkMap.entries()) {
        if (devPkgId !== rootPackageId && !nodes.has(devPkgId) && (await pathExistsAsync(devPkgDir))) {
          const manifestPath = join(devPkgDir, MANIFEST_FILE_NAME);
          if (!(await pathExistsAsync(manifestPath))) continue;
          try {
            const manifestRaw = await fsp.readFile(manifestPath, "utf-8");
            this.adoptLinkedPackageNode(nodes, rootNode, devPkgId, devPkgDir, manifestRaw, generation);
          } catch (err: any) {
            console.warn(
              `[PackageGraph] Failed to parse linked package manifest '${devPkgId}' at '${devPkgDir}': ${err?.message || String(err)}`
            );
          }
        }
      }
    }

    linkDirectDependencies(nodes);
    computeTransitiveDependencies(nodes);

    const delegatedActions = await collectDelegatedActionsAsync(rootNode, nodes);
    return new DefaultPackageGraph(nodes, rootIdentity, delegatedActions);
  }

  /**
   * 共享决策封装：校验并采纳依赖节点（清单摘要核验、版本裁决与节点装配
   * 委托 verifyAndCreateDependencyNode 单一事实源），随后写入节点表。
   */
  private verifyAndAdoptDependencyNode(args: {
    state: ProjectClosureState;
    pkgId: string;
    pkgDir: string;
    manifestRaw: string;
    generation: string;
    isDirect: boolean;
    npmPackage: string;
    lockedDigest?: string;
    lockedVersion?: string;
  }): PackageNode {
    const { state, ...rest } = args;
    const newNode = verifyAndCreateDependencyNode({
      ...rest,
      versionRequirements: state.versionRequirements,
    });
    state.nodes.set(args.pkgId, newNode);
    return newNode;
  }

  /**
   * 共享决策封装：解析并采纳链接包节点为直接依赖（同步/异步闭包共用）。
   */
  private adoptLinkedPackageNode(
    nodes: Map<string, PackageNode>,
    rootNode: PackageNode,
    devPkgId: string,
    devPkgDir: string,
    manifestRaw: string,
    generation: string
  ): void {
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
  }

  /**
   * 同步构建包依赖拓扑图（纯 CLI 诊断路径优先使用；宿主初始化请走 buildAsync）。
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
      return this.buildFromProjectClosure(nodes, absProjectRoot, generation);
    }

    // 模式 C：全局包发现构建
    return this.buildFromGlobalDiscovery(nodes, generation);
  }
}
