import { existsSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import {
  ActionDockError,
  ACTION_NOT_FOUND,
  PACKAGE_NOT_FOUND,
  UNDECLARED_ACTION_DEPENDENCY,
  loadProjectConfig,
} from "@actiondock/core";
import {
  assertPathWithinRoot,
  traverseDirectory,
  type ActionDockManifest,
  type ActionManifestEntry,
  type ActionExecutionPolicy,
  loadManifest,
  loadPlaybooks,
  validateManifest,
  resolveExecutionPolicy,
  loadActionBindings,
  hasRemoteActionBinding,
  validateCanonicalActionRef,
} from "@actiondock/core/project";
import {
  DefaultActionCatalog,
  PackageGraphBuilder,
  resolveAction,
  type ActionCatalog,
  type PackageGraph,
} from "@actiondock/core/graph";
import { PlannerError } from "./errors";
import { assertRelativeDependenciesIntegrity } from "./dependency-check";
import type {
  ActionDependency,
  AssetDependency,
  BuildPlanDependencies,
  PlaybookPlanEntry,
  SelectionPlan,
  SelectionPlannerOptions,
} from "./types";
import type { ProjectConfigWithDeclarations } from "./types";
import { computeLockfileInfo } from "./lockfile-resolver";
import { extractExternalDependencies, isIgnoredPath, isRuntimeConfigFile } from "./dependency-resolver";

/**
 * 递归扫描指定目录下的文件，返回绝对路径列表。
 * 目录遍历统一复用 core 的 traverseDirectory 单一事实源，
 * 自带软链接越界防护与循环拦截。
 */
function walkDirectory(dir: string): string[] {
  return traverseDirectory(dir).map((entry) => entry.fullPath);
}

/**
 * 判断动作引用是否为完全限定标识符（包含包命名空间与动作名，且不含通配符与非法字符）。
 * 统一复用 core 的 validateCanonicalActionRef 单一事实源。
 */
function isFullyQualifiedActionRef(ref: string): boolean {
  try {
    validateCanonicalActionRef(ref);
    return true;
  } catch {
    return false;
  }
}

/**
 * 构造备用清单映射，仅读取文件系统条目与配置声明，杜绝 AST 源码分析与动态代码执行。
 */
function generateFallbackManifest(
  projectRoot: string,
  actionsDir = "actions",
  config?: ProjectConfigWithDeclarations
): ActionDockManifest {
  const dir = join(projectRoot, actionsDir);
  const actions: Record<string, ActionManifestEntry> = {};

  // 若 actiondock.json 中声明了 actions 字典，读取显式声明
  const configActions = config?.actions;
  if (configActions && typeof configActions === "object") {
    for (const [id, rawEntry] of Object.entries(configActions)) {
      if (typeof rawEntry === "object" && rawEntry !== null) {
        const entry = rawEntry as Partial<ActionManifestEntry>;
        actions[id] = {
          entry: entry.entry || join(actionsDir, `${id}.ts`).replace(/\\/g, "/"),
          description: entry.description || `Action ${id}`,
          uses: Array.isArray(entry.uses) ? entry.uses : [],
          inputSchema: entry.inputSchema,
          outputSchema: entry.outputSchema,
          tags: entry.tags,
          annotations: entry.annotations,
        };
      }
    }
  }

  // 若 actions 目录存在，基于文件名建立默认映射（过滤规则与 isIgnoredPath 保持同一口径）
  if (existsSync(dir)) {
    const files = walkDirectory(dir).filter((f) => {
      const rel = relative(projectRoot, f).replace(/\\/g, "/");
      return (
        (f.endsWith(".ts") || f.endsWith(".js")) &&
        !isIgnoredPath(rel)
      );
    });

    for (const file of files) {
      const relPath = relative(projectRoot, file).replace(/\\/g, "/");
      const filename = basename(file);
      const actionId = filename.replace(/\.(ts|js)$/, "");
      if (!actions[actionId]) {
        actions[actionId] = {
          entry: relPath,
          description: `Action ${actionId}`,
          uses: [],
        };
      }
    }
  }

  return {
    schemaVersion: 2,
    id: config?.id || basename(projectRoot),
    actions,
  };
}

/**
 * 依赖闭包解析的中间产物。
 */
interface ClosureResult {
  /** 闭包内全部 Action ID（按解析顺序） */
  resolvedActionIds: Set<string>;
  /** 来自外部已链接包的 Action 根目录映射 */
  externalActionRoots: Map<string, string>;
  /** 来自外部已链接包的 Action 清单条目映射 */
  externalActionEntries: Map<string, ActionManifestEntry>;
  /** 外部 Action 所属包的清单版本与包级 execution 声明（有效策略按其所属包求值） */
  externalPackagePolicies: Map<
    string,
    { schemaVersion?: number; execution?: ActionExecutionPolicy }
  >;
  /** 经由远端绑定解析的完全限定 Action 引用集合 */
  remoteActionRefs: Set<string>;
}

/** 声明文件与资产收集的中间产物 */
interface DeclaredFilesResult {
  modulesAndAssets: AssetDependency[];
  assets: string[];
  files: string[];
}

/** 收集声明路径类型：files 声明块、assets 声明块与默认 assets 目录共用同一套收集流程。 */
type DeclaredPathKind = "files" | "assets";

/**
 * 将扫描结果过滤断言后推送至收集集：
 * 过滤 isIgnoredPath 与运行时配置文件，按相对路径去重，
 * 再经排除谓词節选（files 声明用它排除已收录的 Action 入口），
 * 最后追加至 modulesAndAssets（type 按声明类型区分）。
 */
function pushWalkedEntries(
  root: string,
  walkedFiles: string[],
  kind: DeclaredPathKind,
  modulesAndAssets: AssetDependency[],
  seenPaths: Set<string>,
  isExcluded: (absPath: string) => boolean = () => false
): void {
  const type = kind === "files" ? "module" : "asset";
  for (const file of walkedFiles) {
    const rel = relative(root, file).replace(/\\/g, "/");
    if (
      isIgnoredPath(rel) ||
      isRuntimeConfigFile(rel) ||
      isExcluded(file) ||
      seenPaths.has(rel)
    ) {
      continue;
    }
    seenPaths.add(rel);
    modulesAndAssets.push({ path: rel, resolvedPath: file, type });
  }
}

/**
 * 解析单条声明路径并收录（目录递归展开，文件直收）：
 * 拒绝运行时配置文件、越界路径与不存在路径，错误码与提示按声明类型区分。
 */
function collectDeclaredPath(
  root: string,
  declaredRel: string,
  kind: DeclaredPathKind,
  modulesAndAssets: AssetDependency[],
  seenPaths: Set<string>,
  isExcluded: (absPath: string) => boolean = () => false
): void {
  const label = kind === "files" ? "files" : "assets";
  if (isRuntimeConfigFile(declaredRel)) {
    throw new PlannerError(
      `Runtime configuration file '${declaredRel}' cannot be explicitly declared as build asset or file`,
      "RESTRICTED_CONFIG_ASSET"
    );
  }
  const resolvedPath = resolve(root, declaredRel);
  assertPathWithinRoot(root, resolvedPath, label);
  if (!existsSync(resolvedPath)) {
    throw new PlannerError(
      kind === "files"
        ? `File or directory declared in 'files' not found: ${declaredRel}`
        : `Asset declared in 'assets' not found: ${declaredRel}`,
      kind === "files" ? "FILE_NOT_FOUND" : "ASSET_NOT_FOUND"
    );
  }
  const stat = statSync(resolvedPath);
  const walked = stat.isDirectory() ? walkDirectory(resolvedPath) : [resolvedPath];
  pushWalkedEntries(root, walked, kind, modulesAndAssets, seenPaths, isExcluded);
}

/**
 * 声明式选择集与构建规划器 (SelectionPlanner)。
 * 仅读取 actiondock.json、锁文件与显式构建参数，彻底移除 TypeScript AST 源码扫描。
 */
/**
 * 宽松加载外部包工程配置：损坏时回退为最小可用声明，不中断闭包规划。
 */
function loadExternalConfigLoose(
  extRoot: string,
  resolvedPkgId: string
): ProjectConfigWithDeclarations {
  try {
    return loadProjectConfig(extRoot) as ProjectConfigWithDeclarations;
  } catch {
    return {
      id: resolvedPkgId,
      name: resolvedPkgId,
      version: "0.1.0",
    };
  }
}

export class SelectionPlanner {
  private projectRoot: string;

  constructor(options?: { projectRoot?: string }) {
    this.projectRoot = resolve(options?.projectRoot || process.cwd());
  }

  /**
   * 解析项目配置：优先使用传入对象，缺失则读取 actiondock.json。
   */
  private resolveConfig(root: string, options?: SelectionPlannerOptions): ProjectConfigWithDeclarations {
    if (options?.config) {
      return options.config;
    }
    try {
      return loadProjectConfig(root) as ProjectConfigWithDeclarations;
    } catch (err: any) {
      // 核心错误模型原样透出（如 MANIFEST_INVALID、UNSUPPORTED_MANIFEST_SCHEMA），保留错误码与字段路径诊断
      if (err instanceof ActionDockError) {
        throw err;
      }
      throw new PlannerError(
        `Failed to load project config: ${err.message}`,
        "CONFIG_LOAD_ERROR"
      );
    }
  }

  /**
   * 解析声明式清单：优先使用传入清单，缺失则读取 actiondock.json，仍未提供则采用安全备用清单。
   */
  private resolveManifest(
    root: string,
    config: ProjectConfigWithDeclarations,
    manifest?: ActionDockManifest
  ): ActionDockManifest {
    if (manifest) {
      return manifest;
    }
    const loaded = loadManifest(root);
    if (loaded) {
      return loaded;
    }
    return generateFallbackManifest(root, config.actionsDir || "actions", config);
  }

  /**
   * 收集 Playbook 规程定义（统一复用 core 的 loadPlaybooks，清单为唯一事实源）。
   */
  private collectPlaybooks(
    root: string,
    config: ProjectConfigWithDeclarations,
    manifest: ActionDockManifest
  ): Map<string, PlaybookPlanEntry> {
    const effectiveManifest = {
      ...(config || {}),
      ...(manifest || {}),
      playbooks: {
        ...(config?.playbooks || {}),
        ...(manifest?.playbooks || {}),
      },
    } as ActionDockManifest;

    const playbooksDefinitions = loadPlaybooks(
      root,
      config.playbooksDir || manifest?.playbooksDir || "playbooks",
      effectiveManifest
    );
    const playbooksMap = new Map<string, PlaybookPlanEntry>();
    for (const [id, def] of playbooksDefinitions.entries()) {
      playbooksMap.set(id, {
        id: def.id,
        filePath: def.filePath,
        actions: def.actions,
        description: def.description,
      });
    }
    return playbooksMap;
  }

  /**
   * 计算初始 Action 与 Playbook 集合（显式声明过滤、uses 顶层依赖与默认全集）。
   */
  private resolveInitialSelection(
    options: SelectionPlannerOptions | undefined,
    manifest: ActionDockManifest,
    config: ProjectConfigWithDeclarations,
    playbooksMap: Map<string, PlaybookPlanEntry>
  ): { initialActionIds: Set<string>; selectedPlaybooks: PlaybookPlanEntry[] } {
    const initialActionIds = new Set<string>();
    let selectedPlaybooks: PlaybookPlanEntry[] = [];

    // 若指定了 Playbook 列表，进行过滤并提取关联 Action
    if (options?.playbooks && options.playbooks.length > 0) {
      for (const pbId of options.playbooks) {
        const pb = playbooksMap.get(pbId);
        if (!pb) {
          throw new PlannerError(
            `Playbook '${pbId}' specified in build options was not found in project`,
            "PLAYBOOK_NOT_FOUND"
          );
        }
        selectedPlaybooks.push(pb);
        if (pb.actions && pb.actions.length > 0) {
          for (const act of pb.actions) {
            initialActionIds.add(act);
          }
        }
      }
    } else {
      selectedPlaybooks = Array.from(playbooksMap.values());
    }

    const manifestActions = manifest.actions || {};

    // 若显式指定了 Action 列表，加入集合
    if (options?.actions && options.actions.length > 0) {
      for (const actId of options.actions) {
        if (!manifestActions[actId]) {
          throw new PlannerError(
            `Action '${actId}' specified in build options was not found in manifest`,
            "ACTION_NOT_FOUND"
          );
        }
        initialActionIds.add(actId);
      }
    }

    // 若均未显式指定，默认包含清单中的全部 Action
    if ((!options?.actions || options.actions.length === 0) && (!options?.playbooks || options.playbooks.length === 0)) {
      for (const actId of Object.keys(manifestActions)) {
        initialActionIds.add(actId);
      }
    }

    // 当前包在 actiondock.json 中声明的顶层 uses 直接依赖
    const currentPkgUses = config?.uses;
    if (Array.isArray(currentPkgUses)) {
      for (const depId of currentPkgUses) {
        if (typeof depId === "string" && depId.trim()) {
          initialActionIds.add(depId.trim());
        }
      }
    }

    return { initialActionIds, selectedPlaybooks };
  }

  /**
   * 阶段函数：解析条目的外部包来源（本地未命中时经图与目录消歧）。
   *
   * 三路解析：本地清单/配置 → 包图 resolveAction → 外部包清单与配置声明合并；
   * 外部包配置损坏时回退为最小可用声明（loadExternalConfigLoose 语义）。
   * 返回命中条目、条目根目录、目标包标识、命中动作短标识与解析错误；命中外部包时同步展开其传递 uses。
   */
  private resolveExternalEntry(args: {
    currentId: string;
    currentCallerPkgId?: string;
    root: string;
    config?: ProjectConfigWithDeclarations;
    graph: PackageGraph;
    catalog: ActionCatalog;
    enqueueDependency: (ref: string, callerRoot: string, callerPkgId?: string) => void;
  }): {
    entry?: ActionManifestEntry;
    entryRoot: string;
    targetPkgId?: string;
    /** 解析命中的动作短标识，用于把命中引用归一到闭包内的规范标识（本包短标识或外部完全限定标识） */
    resolvedActionId?: string;
    packagePolicy?: { schemaVersion?: number; execution?: ActionExecutionPolicy };
    resolveError: any;
  } {
    const { currentId, currentCallerPkgId, config, graph, catalog, enqueueDependency } = args;
    let entry: ActionManifestEntry | undefined;
    let entryRoot = "";
    let targetPkgId: string | undefined;
    let resolvedActionId: string | undefined;
    let packagePolicy: { schemaVersion?: number; execution?: ActionExecutionPolicy } | undefined;
    let resolveError: any = null;

    let localResolved: any = null;
    try {
      localResolved = resolveAction(currentId, {
        graph,
        catalog,
        caller: currentCallerPkgId || config?.id,
      });
    } catch (err: any) {
      resolveError = err;
    }

    if (localResolved) {
      const resolvedPkgId = localResolved.package.id;
      const hitActionId = localResolved.ref.actionId;

      const extNode = graph.packages.get(resolvedPkgId);
      if (extNode && existsSync(extNode.root)) {
        const extRoot = extNode.root;
        // 外部包清单加载损坏回退：保持闭包可继续，不因单包配置损坏中断整体规划
        const extConfig = loadExternalConfigLoose(extRoot, resolvedPkgId);
        const externalManifest = loadManifest(extRoot);
        const externalEntry =
          externalManifest?.actions?.[hitActionId] ||
          extConfig?.actions?.[hitActionId];
        if (!externalEntry) {
          resolveError = new ActionDockError(
            UNDECLARED_ACTION_DEPENDENCY,
            `UNDECLARED_ACTION_DEPENDENCY: Action '${hitActionId}' is not declared in package '${resolvedPkgId}' manifest`
          );
        } else {
          entry = externalEntry;
          entryRoot = extRoot;
          targetPkgId = resolvedPkgId;
          resolvedActionId = hitActionId;
          // 外部动作的有效策略按其所属包的清单版本与包级声明求值，不继承当前包默认值
          const policySource = externalManifest || extConfig;
          packagePolicy = {
            schemaVersion: policySource?.schemaVersion,
            execution: policySource?.execution,
          };

          // 依赖包 actiondock.json 中声明的传递依赖闭包（按外部包自身作用域入队，不继承根配置）
          const extPkgUses = extConfig?.uses;
          if (Array.isArray(extPkgUses)) {
            for (const u of extPkgUses) {
              const trimmedUse = typeof u === "string" ? u.trim() : "";
              if (trimmedUse) {
                enqueueDependency(trimmedUse, extRoot, resolvedPkgId);
              }
            }
          }
        }
      }
    }

    return { entry, entryRoot, targetPkgId, resolvedActionId, packagePolicy, resolveError };
  }

  /**
   * 进行依赖闭包（uses）解析计算，自动处理环形依赖与传递依赖（支持当前清单与已链接外部包）。
   */
  private resolveClosure(
    root: string,
    manifest: ActionDockManifest,
    config: ProjectConfigWithDeclarations,
    initialActionIds: Set<string>
  ): ClosureResult {
    const resolvedActionIds = new Set<string>();
    const remoteActionRefs = new Set<string>();
    const visitedEdges = new Set<string>();
    const queuedEdges = new Set<string>();

    interface ClosureQueueItem {
      ref: string;
      callerRoot: string;
      callerPkgId?: string;
    }
    const queue: ClosureQueueItem[] = [];

    const enqueueDependency = (ref: string, callerRoot: string, callerPkgId?: string) => {
      const edgeKey = `${callerRoot}:::${ref}`;
      if (!visitedEdges.has(edgeKey) && !queuedEdges.has(edgeKey)) {
        queuedEdges.add(edgeKey);
        queue.push({ ref, callerRoot, callerPkgId });
      }
    };

    for (const id of initialActionIds) {
      enqueueDependency(id, root, config?.id);
    }

    const externalActionRoots = new Map<string, string>();
    const externalActionEntries = new Map<string, ActionManifestEntry>();
    const externalPackagePolicies = new Map<
      string,
      { schemaVersion?: number; execution?: ActionExecutionPolicy }
    >();
    const manifestActions = manifest.actions || {};

    const graph = new PackageGraphBuilder({ root, allowDevLinks: true }).buildSync();
    const catalog = new DefaultActionCatalog(graph);

    while (queue.length > 0) {
      const currentItem = queue.shift()!;
      let currentId = currentItem.ref;
      const currentCallerRoot = currentItem.callerRoot;
      const currentCallerPkgId = currentItem.callerPkgId;
      const currentEdgeKey = `${currentCallerRoot}:::${currentId}`;
      queuedEdges.delete(currentEdgeKey);
      visitedEdges.add(currentEdgeKey);

      let entry =
        currentCallerRoot === root
          ? (manifestActions[currentId] || config?.actions?.[currentId])
          : undefined;
      let entryRoot = currentCallerRoot;
      let targetPkgId: string | undefined = currentCallerRoot === root ? config?.id : undefined;
      let externalPackagePolicy:
        | { schemaVersion?: number; execution?: ActionExecutionPolicy }
        | undefined;

      if (!entry) {
        const externalResolved = this.resolveExternalEntry({
          currentId,
          currentCallerPkgId,
          root,
          config,
          graph,
          catalog,
          enqueueDependency,
        });
        entry = externalResolved.entry;
        if (entry) {
          entryRoot = externalResolved.entryRoot;
          targetPkgId = externalResolved.targetPkgId;
          externalPackagePolicy = externalResolved.packagePolicy;
          const hitActionId = externalResolved.resolvedActionId;
          if (hitActionId && targetPkgId) {
            if (targetPkgId === config?.id && entryRoot === root) {
              // 本包动作以完全限定引用出现在 uses 时按同包目标解析：归一到动作短标识后
              // 与短引用走同一条本地路径，不登记为外部动作，也不继承外部包策略
              currentId = hitActionId;
              externalPackagePolicy = undefined;
            } else {
              // 外部包的短引用按调用方所属包解析后归一到完全限定标识，
              // 避免与同名本包动作或其他包的同名动作在闭包内互相覆盖
              currentId = `${targetPkgId}/${hitActionId}`;
            }
          }
        }
        const resolveError = externalResolved.resolveError;

        if (!entry) {
          // 仅在明确为包未找到或动作未找到时允许回退至远端绑定检查；严禁掩盖损坏清单、无效引用或版本冲突等非缺失异常
          const isMissing =
            !resolveError ||
            (resolveError instanceof ActionDockError &&
              (resolveError.code === PACKAGE_NOT_FOUND ||
                resolveError.code === ACTION_NOT_FOUND));

          if (!isMissing) {
            throw resolveError;
          }

          // 仅对完全限定依赖（pkg/action），且发起调用的当前包根目录绑定配置中包含精确 remote 条目时，识别为远端依赖
          if (isFullyQualifiedActionRef(currentId)) {
            const bindings = loadActionBindings(currentCallerRoot);
            if (hasRemoteActionBinding(bindings, currentId)) {
              remoteActionRefs.add(currentId);
              continue;
            }
          }

          if (resolveError) {
            throw resolveError;
          }

          throw new ActionDockError(
            ACTION_NOT_FOUND,
            `Action '${currentId}' referenced in dependency closure (uses) was not found in manifest or linked packages`
          );
        }
      }

      // 验证本地 entry 文件物理存在，不得跳过本地 entry 缺失
      const resolvedPath = resolve(entryRoot, entry.entry);
      if (!existsSync(resolvedPath)) {
        throw new PlannerError(
          `Action '${currentId}' entry file not found on disk: ${entry.entry}`,
          "ENTRY_FILE_NOT_FOUND"
        );
      }

      if (entryRoot !== root) {
        externalActionRoots.set(currentId, entryRoot);
        externalActionEntries.set(currentId, entry);
        if (targetPkgId) {
          externalPackagePolicies.set(currentId, externalPackagePolicy || {});
        }
      }

      // 物化 action 按既有唯一集合去重，若已物化则跳过重复 uses 展开
      if (resolvedActionIds.has(currentId)) {
        continue;
      }
      resolvedActionIds.add(currentId);

      if (entry.uses && Array.isArray(entry.uses)) {
        for (const depId of entry.uses) {
          const trimmedDep = typeof depId === "string" ? depId.trim() : "";
          if (trimmedDep) {
            enqueueDependency(trimmedDep, entryRoot, targetPkgId || currentCallerPkgId);
          }
        }
      }
    }

    return {
      resolvedActionIds,
      externalActionRoots,
      externalActionEntries,
      externalPackagePolicies,
      remoteActionRefs,
    };
  }

  /**
   * 构造 Action 依赖结构（闭包结果物化为 ActionDependency 列表）。
   */
  private buildActionDependencies(
    root: string,
    closure: ClosureResult,
    manifest: ActionDockManifest
  ): ActionDependency[] {
    const manifestActions = manifest.actions || {};
    const actionDependencies: ActionDependency[] = [];
    for (const actId of closure.resolvedActionIds) {
      const entry = manifestActions[actId] || closure.externalActionEntries.get(actId);
      const entryRoot = closure.externalActionRoots.get(actId) || root;
      if (!entry) {
        throw new PlannerError(
          `Action '${actId}' entry not found`,
          "ENTRY_FILE_NOT_FOUND"
        );
      }
      const resolvedPath = resolve(entryRoot, entry.entry);
      if (!existsSync(resolvedPath)) {
        throw new PlannerError(
          `Action '${actId}' entry file not found on disk: ${entry.entry}`,
          "ENTRY_FILE_NOT_FOUND"
        );
      }
      const isExternal = closure.externalActionRoots.has(actId) || actId.includes("/");
      // 有效策略按动作所属包求值：外部动作沿用其所属包的清单版本与包级声明，不继承当前包默认值
      const policyScope = closure.externalActionRoots.has(actId)
        ? { ...(closure.externalPackagePolicies.get(actId) || {}), actions: { [actId]: entry } }
        : manifest;
      const policy = resolveExecutionPolicy(policyScope, actId);
      actionDependencies.push({
        id: actId,
        entry: entry.entry,
        resolvedPath,
        isExternal,
        uses: entry.uses || [],
        description: entry.description,
        inputSchema: entry.inputSchema,
        outputSchema: entry.outputSchema,
        tags: entry.tags,
        annotations: entry.annotations,
        execution: policy.execution,
        executionSource: policy.source,
        ...(entry.execution !== undefined ? { declaredExecution: entry.execution } : {}),
        ...(entry.session !== undefined ? { declaredSession: entry.session } : {}),
      });
    }
    return actionDependencies;
  }

  /**
   * 收集声明式文件与资产依赖结构（仅依据显式声明，杜绝 AST 依赖扫描与未声明模块猜测）。
   */
  private collectDeclaredFilesAndAssets(
    root: string,
    options: SelectionPlannerOptions | undefined,
    manifest: ActionDockManifest,
    config: ProjectConfigWithDeclarations,
    actionDependencies: ActionDependency[],
    selectedPlaybooks: PlaybookPlanEntry[]
  ): DeclaredFilesResult {
    const modulesAndAssets: AssetDependency[] = [];
    const assetPathSet = new Set<string>();
    const filePathSet = new Set<string>();
    const actionPathSet = new Set(actionDependencies.map((a) => a.resolvedPath));

    // 收集 files 声明（来源：options.files、manifest.files、config.files）
    const declaredFiles = new Set<string>();
    if (options?.files && Array.isArray(options.files)) {
      for (const f of options.files) declaredFiles.add(f);
    }
    if (manifest?.files && Array.isArray(manifest.files)) {
      for (const f of manifest.files) declaredFiles.add(f);
    }
    if (config?.files && Array.isArray(config.files)) {
      for (const f of config.files) declaredFiles.add(f);
    }

    for (const declaredRel of declaredFiles) {
      // files 声明额外排除已收录的 Action 入口（按物理绝对路径比对），去重与收集流程与 assets 声明同源
      collectDeclaredPath(
        root,
        declaredRel,
        "files",
        modulesAndAssets,
        filePathSet,
        (absPath) => actionPathSet.has(absPath)
      );
    }

    // 收集 assets 声明（来源：options.assets、manifest.assets、config.assets）
    const declaredAssets = new Set<string>();
    if (options?.assets && Array.isArray(options.assets)) {
      for (const a of options.assets) declaredAssets.add(a);
    }
    if (manifest.assets && Array.isArray(manifest.assets)) {
      for (const a of manifest.assets) declaredAssets.add(a);
    }
    if (config?.assets && Array.isArray(config.assets)) {
      for (const a of config.assets) declaredAssets.add(a);
    }

    for (const declaredRel of declaredAssets) {
      collectDeclaredPath(root, declaredRel, "assets", modulesAndAssets, assetPathSet);
    }

    // 默认 assets 目录扫描
    const defaultAssetsDir = join(root, "assets");
    if (existsSync(defaultAssetsDir)) {
      pushWalkedEntries(root, walkDirectory(defaultAssetsDir), "assets", modulesAndAssets, assetPathSet);
    }

    // Playbook 规程文档依赖
    for (const pb of selectedPlaybooks) {
      const rel = relative(root, pb.filePath).replace(/\\/g, "/");
      modulesAndAssets.push({
        path: rel,
        resolvedPath: pb.filePath,
        type: "playbook",
      });
    }

    // 项目核心配置文件
    const configPath = join(root, "actiondock.json");
    if (existsSync(configPath)) {
      modulesAndAssets.push({
        path: "actiondock.json",
        resolvedPath: configPath,
        type: "config",
      });
    }

    return {
      modulesAndAssets,
      assets: Array.from(assetPathSet),
      files: Array.from(filePathSet),
    };
  }

  /**
   * 执行依赖闭包裁剪与构建规划。
   * 主流程仅做编排，各阶段职责由私有方法承担。
   *
   * @param options 规划参数
   * @returns 完整的 SelectionPlan / BuildPlan 结构
   */
  public plan(options?: SelectionPlannerOptions): SelectionPlan {
    const root = resolve(options?.projectRoot || this.projectRoot);

    // 解析项目配置与声明式清单
    const config = this.resolveConfig(root, options);
    const manifest = this.resolveManifest(root, config, options?.manifest);

    const validation = validateManifest(manifest, { projectRoot: root });
    if (!validation.valid) {
      throw new PlannerError(
        `Invalid actiondock.json: ${(validation.errors || []).join("; ")}`,
        "INVALID_MANIFEST"
      );
    }

    // 读取 Playbook 规程定义并计算初始选择集
    const playbooksMap = this.collectPlaybooks(root, config, manifest);
    const { initialActionIds, selectedPlaybooks } = this.resolveInitialSelection(
      options,
      manifest,
      config,
      playbooksMap
    );

    // 依赖闭包解析与 Action 依赖结构物化
    const closure = this.resolveClosure(root, manifest, config, initialActionIds);
    let finalPlaybooks = selectedPlaybooks;

    // 若指定了 Action 但未指定 Playbook，反向裁剪排除无法满足依赖的 Playbook
    if (options?.actions && options.actions.length > 0 && (!options.playbooks || options.playbooks.length === 0)) {
      finalPlaybooks = selectedPlaybooks.filter((pb) => {
        if (!pb.actions || pb.actions.length === 0) return true;
        return pb.actions.every(
          (a) => closure.resolvedActionIds.has(a) || closure.remoteActionRefs.has(a)
        );
      });
    }

    const actionDependencies = this.buildActionDependencies(root, closure, manifest);

    // 收集锁文件信息并执行校验
    const lockfileInfo = computeLockfileInfo(root, options?.lockfile);
    if (options?.expectedLockfileDigest) {
      if (!lockfileInfo) {
        throw new PlannerError(
          `Lockfile not found in project but expected digest was specified: ${options.expectedLockfileDigest}`,
          "LOCKFILE_NOT_FOUND"
        );
      }
      if (lockfileInfo.sha256 !== options.expectedLockfileDigest) {
        throw new PlannerError(
          `Lockfile digest mismatch: expected ${options.expectedLockfileDigest} but got ${lockfileInfo.sha256}`,
          "LOCKFILE_DIGEST_MISMATCH"
        );
      }
    }

    // 收集声明式文件与资产依赖
    const declaredFiles = this.collectDeclaredFilesAndAssets(
      root,
      options,
      manifest,
      config,
      actionDependencies,
      finalPlaybooks
    );

    // 外部 npm 依赖解析与最终规划产物组装
    const externalDependencies = extractExternalDependencies(root);

    const dependencies: BuildPlanDependencies = {
      actions: actionDependencies,
      modulesAndAssets: declaredFiles.modulesAndAssets,
      external: externalDependencies,
    };

    const externalRoots = Array.from(new Set(closure.externalActionRoots.values()));

    const planResult: SelectionPlan = {
      packageId: config.id,
      packageName: config.name || config.id,
      version: config.version || "0.1.0",
      description: config.description,
      projectRoot: root,
      actionsDir: config.actionsDir || "actions",
      playbooksDir: config.playbooksDir || "playbooks",
      actions: actionDependencies,
      playbooks: finalPlaybooks,
      dependencies,
      assets: declaredFiles.assets,
      files: declaredFiles.files,
      configDefs: config.config,
      lockfile: lockfileInfo,
      // 导出清单保留源清单版本与包级声明：第三版原样保留，旧版维持第二版导出，不升降级
      manifestSchemaVersion: manifest.schemaVersion === 3 ? 3 : 2,
      execution: manifest.schemaVersion === 3 ? manifest.execution : undefined,
      externalProjectRoots: externalRoots,
      remoteActionRefs: Array.from(closure.remoteActionRefs || []).sort(),
      metadata: {
        plannedAt: new Date().toISOString(),
        schemaVersion: 2,
        actionCount: actionDependencies.length,
        playbookCount: finalPlaybooks.length,
        lockfileDigest: lockfileInfo?.sha256,
      },
    };

    if (!options?.skipDependencyValidation) {
      assertRelativeDependenciesIntegrity(root, planResult);
    }

    return planResult;
  }

  /**
   * 静态辅助调用方法。
   */
  public static plan(options: SelectionPlannerOptions): SelectionPlan {
    const planner = new SelectionPlanner({ projectRoot: options.projectRoot });
    return planner.plan(options);
  }
}
