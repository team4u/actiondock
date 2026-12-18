import { createHash, randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import type { ActionBindings } from "../invocation/bindings";
import { loadActionBindingsAsync } from "../invocation/bindings";
import { DefaultPackageRuntime } from "../package/runtime";
import type { PackageRuntime } from "../package/types";
import { assertPackageDependenciesReady } from "../execution/package-readiness";
import type { LocalActionLoader } from "../execution/local-action-loader";
import type { LocalActionResolver } from "../execution/types";
import { WorkerPackageExecutor, type WorkerGenerationRunner } from "../execution/worker-executor";
import { computeManifestDigest } from "../project/digest";
import { loadProjectConfigAsync } from "../project/loader";
import type { ProjectConfig } from "../project/types";
import { createPackageIdentity, type PackageIdentity } from "../runtime/identity";
import { collectLinkedPackageEntriesAsync } from "../registry/linked-packages";
import { createPackageIdConflictError, isSameRealPathAsync, safeRealPath, safeRealPathAsync } from "../registry/package-conflict";
import { loadRegistryAsync } from "../registry/registry";
import { discoverProjectsAsync } from "../registry/scan";
import { computeSourceDigest } from "../service/shared-target";
import type {
  SharedExecutionAcceptance,
  SharedExecutionGate,
  SharedExecutionRequest,
} from "../service/shared-target";
import { type Clock, SystemClock } from "../storage/clock";
import {
  ActionDockError,
  ACTION_CANCELLED,
  ACTION_LOAD_FAILED,
  ACTION_NOT_FOUND,
  ACTION_PACKAGE_VERSION_CONFLICT,
  CAPABILITY_UNAVAILABLE,
  INVALID_ARGUMENT,
  MANIFEST_NOT_FOUND,
  NOT_FOUND,
  PACKAGE_ID_CONFLICT,
  PACKAGE_NOT_FOUND,
  PROJECT_ROOT_NOT_FOUND,
  SERVICE_CLOSED,
} from "../errors";
import { getActionDockHome, pathExistsAsync } from "../utils";
import type { HostRuntimeRegistry } from "./runtime-registry";
import type { ActionDockHost } from "./types";

/** 支持的热换代触发模式。 */
export type ReloadMode = "dev" | "version" | "off";

/** `dev` 模式与上游监听的默认防抖时长（毫秒）。 */
export const DEFAULT_RELOAD_DEBOUNCE_MS = 300;

/** `version` 模式清单巡检的最小节流间隔（毫秒，设计基线不低于 2 秒）。 */
export const MIN_VERSION_CHECK_THROTTLE_MS = 2000;

/** 单个被解析发现的合法 Action Package 目录描述。 */
export interface DiscoveredPackageDir {
  packageId: string;
  packageRoot: string;
  realPath: string;
  sourceDir: string;
  sourceKind: "dir" | "linked";
  projectConfig: ProjectConfig;
  version: string;
  manifestDigest: string;
  actionsDigest: string;
  playbooksDigest: string;
  hasActions: boolean;
  hasPlaybooks: boolean;
}

/** 单包故障隔离诊断条目。 */
export interface PackageDiagnostic {
  /** 包标识（若清单尚未解析出合法 id 则可能缺省） */
  packageId?: string;
  /** 出错包目录物理路径 */
  path: string;
  /** 失败阶段 */
  stage: "manifest" | "preflight" | "load" | "conflict";
  /** 结构化错误码 */
  code: string;
  /** 人类可读错误详情 */
  message: string;
  /** 诊断记录时间（ISO 8601） */
  timestamp: string;
}

/** 目录包解析结果。 */
export interface DirectoryPackagesResult {
  packages: DiscoveredPackageDir[];
  diagnostics: PackageDiagnostic[];
  conflicts: ActionDockError[];
}

/** 显式目录解析选项。 */
export interface ResolveDirectoryPackagesOptions {
  /**
   * 重复 packageId 指向不同物理路径时的处理策略：
   * - `"throw"`（默认）：立即抛出 `PACKAGE_ID_CONFLICT`；
   * - `"record"`：记录冲突错误并保留首个/已有位置，禁止静默覆盖。
   */
  onConflict?: "throw" | "record";
  /**
   * 宿主内已由其他来源注册的 `packageId -> realPath` 映射，
   * 用于检测跨源同名冲突。
   */
  existingPackagePaths?: ReadonlyMap<string, string>;
  /** 可选时钟源（便于确定性测试）。 */
  clock?: Clock;
}

/** 面向 MCP 事件总线的结构化目录变更通知。 */
export interface CatalogChangeEvent {
  tools: boolean;
  resources: boolean;
  prompts: boolean;
  reason: "package-added" | "package-reloaded" | "package-removed" | "upstream-changed";
  packageIds: string[];
  timestamp: string;
}

/** 上游变更回调返回的可选目录变更标记。 */
export interface CatalogChangeFlags {
  tools?: boolean;
  resources?: boolean;
  prompts?: boolean;
  packageIds?: string[];
}

/** 自定义运行时工厂参数。 */
export interface ReloaderRuntimeFactoryArgs {
  packageId: string;
  packageRoot: string;
  projectConfig: ProjectConfig;
  /** 当前登记身份的代次标识；按需加载包在首次执行前尚无 Worker 代次 */
  generationId: string;
  /** 预检完成的 Worker 代次；按需加载包首次登记时缺省，执行经 actionResolver 触发加载 */
  generation?: WorkerGenerationRunner;
  actionResolver: LocalActionResolver;
  localActionLoader: LocalActionLoader;
}

/** 多包热换代器配置选项。 */
export interface PackagesReloaderOptions {
  /** 显式临时目录列表（对应 `-d, --dir <path>`，可重复传入）。 */
  dirs?: string[];
  /** 是否自动扫描与监听 `registry.workspaces` 与已链接包（`local-shared` 模式默认开启）。 */
  scanLinkedPackages?: boolean;
  /** 自定义主目录（用于定位 `registry.json`、`upstreams.json` 与 `upstream-snapshots/`）。 */
  customHome?: string;
  /** 宿主运行时注册表。 */
  registry: HostRuntimeRegistry;
  /** Worker 代次隔离执行管理器。 */
  workerExecutor: WorkerPackageExecutor;
  /** 运行时实例构造器（缺省使用 DefaultPackageRuntime + Worker actionResolver）。 */
  createRuntime?: (args: ReloaderRuntimeFactoryArgs) => PackageRuntime;
  /** 绑定声明异步读取器（缺省经 loadActionBindingsAsync 读取）。 */
  loadBindings?: (runtime: PackageRuntime) => Promise<ActionBindings> | ActionBindings;
  /** 触发模式：`"dev"` | `"version"` | `"off"`（默认 `"version"`）。 */
  reloadMode?: ReloadMode;
  /** `dev` 与上游监听防抖时长（毫秒，默认 300）。 */
  debounceMs?: number;
  /** `version` 模式节流巡检最小间隔（毫秒，默认 2000，强制不低于 2000）。 */
  versionCheckThrottleMs?: number;
  /** 旧代次 Worker 排水宽限期（毫秒）。 */
  drainGraceMs?: number;
  /** 换代前是否在独立 Worker 中预检入口语法（默认 true）。 */
  preflight?: boolean;
  /**
   * 完整声明包按需加载：登记与目录查询只建静态元数据，不启动 Worker、不预检、不导入模块；
   * 首次授权执行时按包与代次合并并发加载，失败只影响该包并保留诊断。
   */
  lazyLoad?: boolean;
  /** 仅回收已按需装载的 Worker。受理与准备须计入宿主同步活动计数。 */
  workerIdle?: { graceMs: number; hasActiveRuns: () => boolean };
  /** 按需加载前的依赖与事务就绪检查（不安装依赖）；缺省使用 assertPackageDependenciesReady。 */
  checkPackageReadiness?: (packageRoot: string, options?: { signal?: AbortSignal }) => Promise<void>;
  /**
   * 租约生命周期能力：存在有效或清理中租约的已加载代次不换代，只记录待更新版本并封禁新增租约；
   * 换代替换后撤销退役代次，包移除立即撤销。缺省不启用租约保护。
   */
  leases?: PackagesReloaderLeasePort;
  /** 启动及显式重载遇到重复 packageId 冲突时的策略（默认 `"throw"`）。 */
  conflictPolicy?: "throw" | "isolate";
  /** 是否开启对 `upstreams.json` 与 `upstream-snapshots/` 的防抖监听。 */
  watchUpstreams?: boolean;
  /** 上游文件变动回调（由宿主/MCP 刷新 `mcp.*` 运行时与连接池）。 */
  onUpstreamsChanged?: () => Promise<CatalogChangeFlags | void> | CatalogChangeFlags | void;
  /** 目录变更事件回调（供 MCP 层转发至 InMemoryServerEventBus）。 */
  onCatalogChange?: (event: CatalogChangeEvent) => void;
  /** 异步错误观测回调（后台监听路径不静默吞错也不抛出未捕获拒绝）。 */
  onError?: (error: Error, context?: { packageId?: string; path?: string }) => void;
  /** 自定义时钟源（测试用）。 */
  clock?: Clock;
  /** 透传给默认 DefaultPackageRuntime 的存储选项。 */
  dataDir?: string;
  inMemory?: boolean;
}

/**
 * 换代器依赖的租约生命周期能力（宿主注入租约表的结构子集）。
 * 换代器只在唯一替换点同步封禁新增租约、等待有效租约归零并撤销退役代次，不持有租约细节。
 */
export interface PackagesReloaderLeasePort {
  /** 按包实例与代次聚合的租约计数；active 与 closing 都阻塞换代 */
  summary(): {
    packages: Array<{ packageInstanceId: string; generationId: string; active: number; closing: number; suspension?: unknown }>;
  };
  /** 同步封禁目标代次的新增租约；已有会话的续用、续期与关闭不受影响 */
  suspendAcquisition(target: { packageInstanceId: string; generationId: string }, reason: string): void;
  /** 解除封禁 */
  resumeAcquisition(target: { packageInstanceId: string; generationId: string }): void;
  /** 撤销匹配的活跃租约并等待清理结束 */
  revoke(
    filter: { packageInstanceId: string; generationId?: string },
    reason: string,
    graceMs?: number
  ): Promise<unknown>;
}

/** 租约表按包实例与代次聚合的计数视图。 */
export type LeaseSummaryView = ReturnType<PackagesReloaderLeasePort["summary"]>;

/** 待更新包的已登记信息（有租约时换代延期，供状态输出与诊断使用）。 */
export interface PendingPackageUpdate {
  packageId: string;
  /** 磁盘上等待生效的版本与清单摘要 */
  version: string;
  manifestDigest: string;
}

/** 单次重载汇总结果。 */
export interface ReloadSummary {
  added: string[];
  reloaded: string[];
  removed: string[];
  unchanged: string[];
  /** 因有效或清理中的租约而延期换代的包（仍以当前代次服务，待租约归零后自动重试） */
  deferred: string[];
  failed: PackageDiagnostic[];
  skippedByThrottle?: boolean;
}

/**
 * 共享校验入口的宿主侧可信前置校验。
 * 待换代期间的续用只有经宿主按真实主体、视图与角色验证原代次上的会话可用后，才允许按已加载快照受理。
 */
export interface SharedExecutionGateHooks {
  /** 使用宿主的会话入口校验，拒绝后不加载或唤醒 Worker。 */
  validateSessionBeforeLoad?: ActionDockHost["validateSessionBeforeLoad"];
  /** 无副作用校验会话在原代次上可被该调用方续用或关闭；不通过时抛出结构化错误，不回显会话标识 */
  validateSessionContinuation?(args: {
    sessionId: string;
    packageId: string;
    actionId: string;
    origin?: SharedExecutionRequest["origin"];
  }): Promise<void> | void;
}

/** 换代替换点的结果：成功、失败诊断或因租约延期。 */
type ActivateResult = { ok: true } | { ok: false; diagnostic: PackageDiagnostic } | { ok: false; deferred: true };

interface ManagedPackageState {
  packageId: string;
  packageRoot: string;
  realPath: string;
  /** 运行时登记身份的实例标识（租约归属四字段之一） */
  packageInstanceId: string;
  /** 运行时登记身份的代次标识（与运行记录 generationId、受管进程归属一致）；Worker 代次以 workerExecutor 为准 */
  generationId: string;
  /** 当前运行时绑定的 Worker 代次标识；按需加载包在首次加载前缺省 */
  workerGenerationId?: string;
  /** 按需加载包尚未完成首次加载（无 Worker 代次） */
  pendingLoad: boolean;
  /** 由静态登记按需装载，且可按清单严格恢复。 */
  idleEligible: boolean;
  /** 有租约时延期换代的待更新信息；租约归零后自动重试 */
  pendingUpdate?: Pick<DiscoveredPackageDir, "version" | "manifestDigest" | "playbooksDigest" | "realPath"> & {
    retryOnLeaseRelease: boolean;
    failed?: true;
  };
  /** 登记时读取的清单快照（按需加载时预检使用） */
  projectConfig: ProjectConfig;
  version: string;
  manifestDigest: string;
  actionsDigest: string;
  playbooksDigest: string;
  hasActions: boolean;
  hasPlaybooks: boolean;
  actionsDir: string;
  playbooksDir: string;
  watchers: FSWatcher[];
}

function isIgnoredDirName(name: string): boolean {
  return name === "node_modules" || name.startsWith(".");
}

/**
 * 判定包是否完整声明：清单显式声明了至少一个动作且每个动作都带入口文件。
 * 只有完整声明的包才能在不导入模块的前提下构建可查询目录，从而按需加载；
 * 未完整声明的旧包沿用启动即装载的发现规则。
 */
export function isFullyDeclaredPackage(projectConfig: ProjectConfig): boolean {
  const actions = projectConfig.actions;
  if (!actions || typeof actions !== "object") return false;
  const entries = Object.values(actions as Record<string, { entry?: unknown }>);
  return entries.length > 0 && entries.every((item) => typeof item?.entry === "string" && item.entry.length > 0);
}

/**
 * 把按需加载阶段的异常统一补齐包标识与阶段，保留原错误码、消息与修复指引。
 */
function withPackageLoadScope(packageId: string, err: unknown): unknown {
  if (err instanceof ActionDockError) {
    return new ActionDockError(
      err.code,
      err.message,
      { ...(err.details || {}), packageId, phase: "load" },
      undefined,
      err.hint
    );
  }
  return err;
}

/**
 * 计算包内 Playbook 集合的轻量内容摘要（文件名、排序与正文哈希），
 * 用于精准判定 `resources` / `prompts` 是否真实变化。
 */
async function computePlaybooksDigest(
  packageRoot: string,
  playbooksDir = "playbooks"
): Promise<{ digest: string; hasPlaybooks: boolean }> {
  const fullDir = resolve(packageRoot, playbooksDir);
  if (!(await pathExistsAsync(fullDir))) {
    return { digest: "empty", hasPlaybooks: false };
  }

  const files: string[] = [];
  const visited = new Set<string>();

  async function walk(dir: string): Promise<void> {
    const real = await safeRealPathAsync(dir);
    if (visited.has(real)) return;
    visited.add(real);

    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (isIgnoredDirName(entry.name)) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        files.push(fullPath);
      }
    }
  }

  await walk(fullDir);
  if (files.length === 0) {
    return { digest: "empty", hasPlaybooks: false };
  }

  const hash = createHash("sha256");
  for (const file of files) {
    const rel = relative(fullDir, file).split("\\").join("/");
    hash.update(`file:${rel}\n`);
    try {
      const content = await readFile(file);
      hash.update(content);
      hash.update("\n");
    } catch {
      // 文件并发删除时按空内容处理，下次巡检会捕获
    }
  }
  return {
    digest: `sha256-${hash.digest("hex")}`,
    hasPlaybooks: true,
  };
}

/**
 * 构建单个已发现包目录的元数据快照（清单摘要、动作摘要与规程摘要）。
 */
async function buildDiscoveredPackageDir(args: {
  packageRoot: string;
  sourceDir: string;
  sourceKind: "dir" | "linked";
  projectConfig: ProjectConfig;
}): Promise<DiscoveredPackageDir> {
  const { packageRoot, sourceDir, sourceKind, projectConfig } = args;
  const realPath = await safeRealPathAsync(packageRoot);
  const manifestDigest = computeManifestDigest(projectConfig);
  const actionsObj = projectConfig.actions ?? {};
  const actionsDigest = computeManifestDigest(actionsObj);
  const hasActions = Object.keys(actionsObj).length > 0;
  const playbooksInfo = await computePlaybooksDigest(
    packageRoot,
    projectConfig.playbooksDir || "playbooks"
  );

  return {
    packageId: projectConfig.id,
    packageRoot: resolve(packageRoot),
    realPath,
    sourceDir,
    sourceKind,
    projectConfig,
    version: projectConfig.version || "0.1.0",
    manifestDigest,
    actionsDigest,
    playbooksDigest: playbooksInfo.digest,
    hasActions,
    hasPlaybooks: playbooksInfo.hasPlaybooks,
  };
}

/**
 * 解析显式临时目录列表（`-d, --dir <path>`）对应的 Action Package 集合：
 * - 复用 `registry/scan.ts` 的 `discoverProjectsAsync` 作为唯一目录扫描事实源；
 * - 若 `<dir>/actiondock.json` 存在，则将该目录视为单包根目录；
 * - 否则调用 `discoverProjectsAsync(<dir>)` 发现子包（自动在包根止步、跳过 `node_modules`/`dist`/`.git`，同时支持源码型 Skill 与普通 Action Package）；
 * - 若 `<dir>` 不存在或非目录，立即抛出 `PROJECT_ROOT_NOT_FOUND`；若既无 `actiondock.json` 也未发现任何子包，立即抛出 `MANIFEST_NOT_FOUND`（严禁向上回退 `findProjectRoot` 或静默加载 0 个包）；
 * - 若不同物理路径声明相同 `packageId`，严格拒绝并抛出 `PACKAGE_ID_CONFLICT`。
 */
export async function resolveDirectoryPackagesAsync(
  dirs: readonly string[],
  options: ResolveDirectoryPackagesOptions = {}
): Promise<DirectoryPackagesResult> {
  const onConflict = options.onConflict ?? "throw";
  const clock = options.clock ?? new SystemClock();

  const candidateRoots: Array<{ root: string; sourceDir: string }> = [];

  for (const rawDir of dirs) {
    const absDir = resolve(rawDir);
    let dirStat;
    try {
      dirStat = await stat(absDir);
    } catch {
      throw new ActionDockError(
        PROJECT_ROOT_NOT_FOUND,
        `Directory does not exist: '${absDir}'`
      );
    }
    if (!dirStat.isDirectory()) {
      throw new ActionDockError(
        PROJECT_ROOT_NOT_FOUND,
        `Path is not a directory: '${absDir}'`
      );
    }

    if (await pathExistsAsync(join(absDir, "actiondock.json"))) {
      candidateRoots.push({ root: absDir, sourceDir: absDir });
    } else {
      const discovered = await discoverProjectsAsync(absDir);
      if (discovered.length === 0) {
        throw new ActionDockError(
          MANIFEST_NOT_FOUND,
          `No ActionDock package found in directory '${absDir}' (actiondock.json not found in directory or its subdirectories)`
        );
      }
      discovered.sort();
      for (const root of discovered) {
        candidateRoots.push({ root: resolve(root), sourceDir: absDir });
      }
    }
  }

  return parseAndValidatePackageRoots(
    candidateRoots.map((c) => ({ ...c, sourceKind: "dir" as const })),
    { onConflict, existingPackagePaths: options.existingPackagePaths, clock }
  );
}

/**
 * 解析并校验候选包根目录列表：处理单包故障隔离与 `PACKAGE_ID_CONFLICT` 唯一性约束。
 */
async function parseAndValidatePackageRoots(
  candidates: ReadonlyArray<{ root: string; sourceDir: string; sourceKind: "dir" | "linked" }>,
  options: {
    onConflict: "throw" | "record";
    existingPackagePaths?: ReadonlyMap<string, string>;
    clock: Clock;
  }
): Promise<DirectoryPackagesResult> {
  const { onConflict, existingPackagePaths, clock } = options;
  const packages: DiscoveredPackageDir[] = [];
  const diagnostics: PackageDiagnostic[] = [];
  const conflicts: ActionDockError[] = [];

  const seenById = new Map<string, { path: string; realPath: string }>();
  if (existingPackagePaths) {
    for (const [pkgId, existingPath] of existingPackagePaths) {
      if (!existingPath) continue;
      seenById.set(pkgId, {
        path: existingPath,
        realPath: await safeRealPathAsync(existingPath),
      });
    }
  }

  for (const candidate of candidates) {
    let projectConfig: ProjectConfig;
    try {
      projectConfig = await loadProjectConfigAsync(candidate.root);
    } catch (err: any) {
      diagnostics.push({
        path: candidate.root,
        stage: "manifest",
        code: err?.code || "MANIFEST_LOAD_FAILED",
        message: err?.message || String(err),
        timestamp: clock.now().toISOString(),
      });
      continue;
    }

    const packageId = projectConfig.id;
    const realPath = await safeRealPathAsync(candidate.root);
    const existing = seenById.get(packageId);

    if (existing) {
      const sameLocation =
        existing.realPath === realPath ||
        (await isSameRealPathAsync(existing.path, candidate.root));
      if (sameLocation) {
        continue;
      }

      const conflictError = createPackageIdConflictError(
        { id: packageId, path: existing.path },
        { id: packageId, path: candidate.root }
      );
      if (onConflict === "throw") {
        throw conflictError;
      }
      conflicts.push(conflictError);
      diagnostics.push({
        packageId,
        path: candidate.root,
        stage: "conflict",
        code: PACKAGE_ID_CONFLICT,
        message: conflictError.message,
        timestamp: clock.now().toISOString(),
      });
      continue;
    }

    seenById.set(packageId, { path: candidate.root, realPath });
    packages.push(
      await buildDiscoveredPackageDir({
        packageRoot: candidate.root,
        sourceDir: candidate.sourceDir,
        sourceKind: candidate.sourceKind,
        projectConfig,
      })
    );
  }

  return { packages, diagnostics, conflicts };
}

/**
 * 单宿主多包热换代协调器。
 *
 * 复用仓内既有单一事实源：
 * - 持久化多包目录与链接包复用 `registry.workspaces` + `collectLinkedPackageEntriesAsync`（`scanLinkedPackages: true`）；
 * - 显式临时目录（`-d, --dir <path>`）复用 `resolveDirectoryPackagesAsync` + `discoverProjectsAsync`；
 * - 单包故障隔离：损坏 `actiondock.json` 或入口语法错误只记入诊断表，不影响其余健康包，且换代失败保留旧代次继续服务；
 * - 支持三类触发器：`dev` 防抖监听（默认 300ms）、`version` 节流巡检（>=2s）+ 显式 `reload()`、`upstreams.json` / `upstream-snapshots/` 防抖监听；
 * - 发射结构化 `CatalogChangeEvent`（`tools` / `resources` / `prompts`）供 MCP 层推送 `list_changed`。
 */
export class PackagesReloader {
  private readonly dirs: string[];
  private readonly scanLinkedPackages: boolean;
  private readonly registry: HostRuntimeRegistry;
  private readonly workerExecutor: WorkerPackageExecutor;
  private readonly reloadMode: ReloadMode;
  private readonly debounceMs: number;
  private readonly versionCheckThrottleMs: number;
  private readonly drainGraceMs?: number;
  private readonly preflight: boolean;
  private readonly lazyLoad: boolean;
  private readonly workerIdle?: PackagesReloaderOptions["workerIdle"];
  private workerIdleTimer?: NodeJS.Timeout;
  private idleSweep?: Promise<void>;
  private readonly checkPackageReadiness: (packageRoot: string, options?: { signal?: AbortSignal }) => Promise<void>;
  private readonly leases?: PackagesReloaderLeasePort;
  private readonly conflictPolicy: "throw" | "isolate";
  private readonly customHome?: string;
  private readonly watchUpstreams: boolean;
  private readonly clock: Clock;
  private readonly options: PackagesReloaderOptions;

  private readonly managed = new Map<string, ManagedPackageState>();
  private readonly diagnostics = new Map<string, PackageDiagnostic>();
  private readonly listeners = new Set<(event: CatalogChangeEvent) => void>();

  private readonly dirWatchers: FSWatcher[] = [];
  private readonly linkedWorkspaceWatchers = new Map<string, FSWatcher>();
  private readonly registryWatchers: FSWatcher[] = [];
  private readonly upstreamWatchers: FSWatcher[] = [];
  private upstreamSnapshotsWatcher?: FSWatcher;
  private readonly packageDebounceTimers = new Map<string, NodeJS.Timeout>();
  private dirScanDebounceTimer?: NodeJS.Timeout;
  private upstreamDebounceTimer?: NodeJS.Timeout;

  private lastVersionCheckMonotonic = -Infinity;
  private versionCheckInFlight?: Promise<ReloadSummary>;
  /** 按包合并的首次加载在途任务：并发首次执行共享同一次预检与代次发布 */
  private readonly pendingLoads = new Map<string, Promise<WorkerGenerationRunner>>();
  private opQueue: Promise<void> = Promise.resolve();
  private started = false;
  private closed = false;

  constructor(options: PackagesReloaderOptions) {
    this.options = options;
    this.dirs = (options.dirs ?? []).map((dir) => resolve(dir));
    this.scanLinkedPackages = Boolean(options.scanLinkedPackages);
    this.registry = options.registry;
    this.workerExecutor = options.workerExecutor;
    this.reloadMode = options.reloadMode ?? "version";
    this.debounceMs = options.debounceMs ?? DEFAULT_RELOAD_DEBOUNCE_MS;
    this.versionCheckThrottleMs = Math.max(
      MIN_VERSION_CHECK_THROTTLE_MS,
      options.versionCheckThrottleMs ?? MIN_VERSION_CHECK_THROTTLE_MS
    );
    this.drainGraceMs = options.drainGraceMs;
    this.preflight = options.preflight !== false;
    this.lazyLoad = Boolean(options.lazyLoad);
    this.workerIdle = this.lazyLoad ? options.workerIdle : undefined;
    this.checkPackageReadiness = options.checkPackageReadiness ?? assertPackageDependenciesReady;
    this.leases = options.leases;
    this.conflictPolicy = options.conflictPolicy ?? "throw";
    this.customHome = options.customHome;
    this.watchUpstreams = Boolean(options.watchUpstreams || options.onUpstreamsChanged);
    this.clock = options.clock ?? new SystemClock();

    if (options.onCatalogChange) {
      this.listeners.add(options.onCatalogChange);
    }
  }

  /** 注册目录变更订阅，返回取消订阅函数。 */
  onCatalogChange(listener: (event: CatalogChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 获取当前全部单包故障诊断快照。 */
  getDiagnostics(): PackageDiagnostic[] {
    return Array.from(this.diagnostics.values());
  }

  /** 获取指定包标识或路径的诊断信息。 */
  getDiagnostic(key: string): PackageDiagnostic | undefined {
    return this.diagnostics.get(key);
  }

  /** 列出当前已受管加载的包标识。 */
  listManagedPackageIds(): string[] {
    return Array.from(this.managed.keys());
  }

  /** 获取指定受管包的运行时登记身份代次（按需加载包在首次加载前不代表已有 Worker 代次）。 */
  getGenerationId(packageId: string): string | undefined {
    return this.managed.get(packageId)?.generationId;
  }

  /** 列出已登记但尚未首次加载的按需加载包（启动与目录查询不导入其模块）。 */
  listPendingPackageIds(): string[] {
    return Array.from(this.managed.values())
      .filter((state) => state.pendingLoad)
      .map((state) => state.packageId);
  }

  /** 列出静态目录仍保留、但线程已释放的包。 */
  listIdleReleasedPackageIds(): string[] {
    return this.listManagedPackageIds().filter((id) => this.workerExecutor.getGeneration(id)?.isHibernated);
  }

  /** 在换代队列内核对空闲与租约，开始释放前同步标记。 */
  reclaimIdleWorkers(): Promise<void> {
    const idle = this.workerIdle;
    if (!idle || this.closed || idle.hasActiveRuns()) return Promise.resolve();
    return this.idleSweep ??= this.enqueueOp(async () => {
      for (const state of this.managed.values()) {
        if (this.closed || idle.hasActiveRuns()) return;
        if (state.pendingLoad || state.pendingUpdate || this.pendingLoads.has(state.packageId)) continue;
        const runner = this.workerExecutor.getGeneration(state.packageId);
        const since = runner?.idleSince;
        if (!runner || since === undefined || this.clock.monotonic() - since < idle.graceMs) continue;
        const identity = this.identityOf(state);
        const lease = this.leases?.summary().packages.find((item) =>
          item.packageInstanceId === identity.packageInstanceId && item.generationId === identity.generationId
        );
        if (lease && (lease.active + lease.closing > 0 || lease.suspension !== undefined)) continue;
        await runner.hibernate();
      }
    }).finally(() => { this.idleSweep = undefined; });
  }

  /** 在普通调用取得票据前恢复线程。共享入口已在其受理队列内恢复，直接通过。 */
  async prepareIdleWorker(identity: PackageIdentity, signal?: AbortSignal): Promise<void> {
    const state = this.managed.get(identity.id);
    if (state?.idleEligible && state.generationId !== identity.generation) throw this.changedDormantPackage(state);
    if (this.workerExecutor.getGeneration(identity.id)?.isHibernated) {
      await this.ensurePackageLoaded(identity.id, signal, identity.generation);
    }
  }

  /** 列出因有效租约延期换代的包及其待更新版本（不含租约标识与凭据）。 */
  listPendingUpdates(): PendingPackageUpdate[] {
    return Array.from(this.managed.values())
      .filter((state) => state.pendingUpdate !== undefined)
      .map((state) => ({
        packageId: state.packageId,
        version: state.pendingUpdate!.version,
        manifestDigest: state.pendingUpdate!.manifestDigest,
      }));
  }

  /**
   * 只在使换代延期的租约归零时入队一次。租约表也会通知封禁原因变化，这些通知不能重复安排换代。
   */
  onLeasesSettled(summary: LeaseSummaryView): void {
    if (this.closed) return;
    for (const state of this.managed.values()) {
      const update = state.pendingUpdate;
      if (!update?.retryOnLeaseRelease || this.heldLeases(summary, state) > 0) continue;
      update.retryOnLeaseRelease = false;
      const packageId = state.packageId;
      void this.enqueueOp(async () => {
        if (!this.closed && this.managed.get(packageId)?.pendingUpdate === update) {
          await this.reloadSinglePackageInternal(packageId, true);
        }
      }).catch((err) => {
        this.options.onError?.(err instanceof Error ? err : new Error(String(err)), { packageId });
      });
    }
  }

  /**
   * Worker 崩溃后撤销该包当前运行时身份下的租约（受管进程由主线程持有，会话代码已随 Worker 消失）。
   * 崩溃回调携带 Worker 代次标识，按需加载包的运行时身份与之不同，经登记映射解析。
   */
  async revokeLeasesForWorkerCrash(info: { packageId: string; generationId: string }): Promise<void> {
    const state = this.managed.get(info.packageId);
    if (!this.leases || !state || state.pendingLoad || state.workerGenerationId !== info.generationId) return;
    await this.leases.revoke(this.identityOf(state), "worker-crashed");
  }

  /**
   * 确保按需加载包已完成首次加载并返回其活跃代次。
   * 首次调用在换代串行队列中执行依赖就绪检查、Worker 预检与代次发布；并发调用合并到同一在途任务。
   * 合并的加载任务不绑定任何调用方的取消信号：首个调用方取消只结束自身等待，不中断其他仍有效的调用；
   * 调用方自身的取消由后续执行链路按其信号处理。
   * 加载失败只影响该包：保留诊断、保持待加载状态并透传结构化错误，下次调用可重试。
   */
  ensurePackageLoaded(packageId: string, signal?: AbortSignal, expectedGeneration?: string): Promise<WorkerGenerationRunner> {
    if (this.closed) {
      return Promise.reject(new ActionDockError(SERVICE_CLOSED, "PackagesReloader is closed"));
    }
    if (signal?.aborted) {
      return Promise.reject(new ActionDockError(ACTION_CANCELLED, "Package load was cancelled before execution", {
        packageId,
        phase: "load",
      }));
    }
    const state = this.managed.get(packageId);
    if (!state) {
      return Promise.reject(new ActionDockError(PACKAGE_NOT_FOUND, `Package '${packageId}' is not registered on this host`));
    }
    if (expectedGeneration !== undefined && expectedGeneration !== state.generationId) {
      return Promise.reject(this.changedDormantPackage(state));
    }
    if (!state.pendingLoad) {
      const active = this.workerExecutor.getGeneration(packageId);
      if (active && !active.isHibernated) return Promise.resolve(active);
    }
    let inFlight = this.pendingLoads.get(packageId);
    if (!inFlight) {
      inFlight = this.enqueueOp(() => this.loadPendingPackage(packageId, undefined, state))
        .finally(() => this.pendingLoads.delete(packageId));
      this.pendingLoads.set(packageId, inFlight);
    }
    return inFlight;
  }

  /**
   * 构造绑定到当前服务实例的共享执行校验入口。
   * 实例标识由服务启动方提供，用于拒绝验活后已被替换实例的过期身份。
   */
  createSharedExecutionGate(instanceId: string, hooks: SharedExecutionGateHooks = {}): SharedExecutionGate {
    return {
      accept: <T>(request: SharedExecutionRequest, dispatch: (acceptance: SharedExecutionAcceptance) => Promise<T>) =>
        this.acceptSharedExecution(instanceId, request, dispatch, hooks),
    };
  }

  /**
   * 启动热换代器：执行首次扫描加载并按模式建立文件监听。
   */
  async start(): Promise<ReloadSummary> {
    if (this.closed) {
      throw new ActionDockError(SERVICE_CLOSED, "PackagesReloader is already closed");
    }
    if (this.started) {
      return {
        added: [],
        reloaded: [],
        removed: [],
        unchanged: this.listManagedPackageIds(),
        deferred: [],
        failed: this.getDiagnostics(),
      };
    }
    this.started = true;

    const summary = await this.enqueueOp(() =>
      this.syncAllPackages({
        forceReload: false,
        conflictPolicy: this.conflictPolicy,
        onlyIfManifestChanged: false,
        strictExplicitDirs: true,
      })
    );

    if (this.reloadMode === "dev") {
      this.setupExplicitDirWatchers();
      for (const state of this.managed.values()) {
        this.setupPackageWatchers(state);
      }
      if (this.scanLinkedPackages) {
        this.setupRegistryWatcher();
        await this.syncLinkedWorkspaceWatchers();
      }
    }

    if (this.watchUpstreams) {
      this.setupUpstreamWatchers();
    }
    if (this.workerIdle && !this.closed) {
      this.workerIdleTimer = setInterval(() => {
        if (!this.idleSweep) {
          void this.reclaimIdleWorkers().catch((err) => this.options.onError?.(err));
        }
      }, Math.max(10, Math.min(this.workerIdle.graceMs, 1000)));
      this.workerIdleTimer.unref();
    }

    return summary;
  }

  /**
   * `version` 模式节流巡检入口（供请求入口按需调用，两次真实巡检间隔不少于 `versionCheckThrottleMs`，默认 2000ms）。
   * 若在节流窗口内调用直接返回 `skippedByThrottle: true`，零磁盘 IO 开销。
   */
  async checkForUpdates(): Promise<ReloadSummary> {
    if (this.closed) {
      return {
        added: [],
        reloaded: [],
        removed: [],
        unchanged: [],
        deferred: [],
        failed: [],
        skippedByThrottle: true,
      };
    }
    if (this.versionCheckInFlight) return this.versionCheckInFlight;

    const now = this.clock.monotonic();
    if (now - this.lastVersionCheckMonotonic < this.versionCheckThrottleMs) {
      return {
        added: [],
        reloaded: [],
        removed: [],
        unchanged: this.listManagedPackageIds(),
        deferred: [],
        failed: this.getDiagnostics(),
        skippedByThrottle: true,
      };
    }
    this.lastVersionCheckMonotonic = now;

    this.versionCheckInFlight = this.enqueueOp(() =>
      this.syncAllPackages({
        forceReload: false,
        conflictPolicy: "isolate",
        onlyIfManifestChanged: true,
        strictExplicitDirs: false,
      })
    ).finally(() => {
      this.versionCheckInFlight = undefined;
    });
    return this.versionCheckInFlight;
  }

  /**
   * 显式重载入口（供 `ad serve reload` 调用，绕过 `version` 节流，支持单包或全量重载）。
   */
  async reload(packageId?: string): Promise<ReloadSummary> {
    if (this.closed) {
      throw new ActionDockError(SERVICE_CLOSED, "PackagesReloader is already closed");
    }
    this.lastVersionCheckMonotonic = this.clock.monotonic();

    if (packageId) {
      return this.enqueueOp(() => this.reloadSinglePackageInternal(packageId, true));
    }

    return this.enqueueOp(() =>
      this.syncAllPackages({
        forceReload: true,
        conflictPolicy: this.conflictPolicy,
        onlyIfManifestChanged: false,
        strictExplicitDirs: true,
      })
    );
  }

  /**
   * 显式触发一次上游变更刷新（同时供外部命令回调或防抖监听器复用）。
   */
  async triggerUpstreamReload(): Promise<void> {
    if (this.closed) {
      return;
    }
    if (this.watchUpstreams) {
      this.ensureUpstreamSnapshotsWatcher();
    }
    if (!this.options.onUpstreamsChanged) {
      return;
    }
    try {
      const flags = await this.options.onUpstreamsChanged();
      const tools = flags?.tools ?? true;
      const resources = flags?.resources ?? false;
      const prompts = flags?.prompts ?? false;
      if (tools || resources || prompts) {
        this.emitCatalogChange({
          tools,
          resources,
          prompts,
          reason: "upstream-changed",
          packageIds: flags?.packageIds ?? [],
          timestamp: this.clock.now().toISOString(),
        });
      }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.options.onError?.(error);
    }
  }

  /**
   * 停止全部文件监听、清空防抖定时器并释放状态（不强制关闭外部注入的 registry/workerExecutor）。
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.workerIdleTimer);

    if (this.dirScanDebounceTimer) {
      clearTimeout(this.dirScanDebounceTimer);
      this.dirScanDebounceTimer = undefined;
    }
    if (this.upstreamDebounceTimer) {
      clearTimeout(this.upstreamDebounceTimer);
      this.upstreamDebounceTimer = undefined;
    }
    for (const timer of this.packageDebounceTimers.values()) {
      clearTimeout(timer);
    }
    this.packageDebounceTimers.clear();

    for (const watcher of this.dirWatchers) {
      try {
        watcher.close();
      } catch {}
    }
    this.dirWatchers.length = 0;

    for (const watcher of this.linkedWorkspaceWatchers.values()) {
      try {
        watcher.close();
      } catch {}
    }
    this.linkedWorkspaceWatchers.clear();

    for (const watcher of this.registryWatchers) {
      try {
        watcher.close();
      } catch {}
    }
    this.registryWatchers.length = 0;

    for (const watcher of this.upstreamWatchers) {
      try {
        watcher.close();
      } catch {}
    }
    this.upstreamWatchers.length = 0;

    if (this.upstreamSnapshotsWatcher) {
      try {
        this.upstreamSnapshotsWatcher.close();
      } catch {}
      this.upstreamSnapshotsWatcher = undefined;
    }

    for (const state of this.managed.values()) {
      this.closePackageWatchers(state);
    }

    await this.opQueue.catch(() => {});
  }

  private enqueueOp<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opQueue.then(fn, fn);
    this.opQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private collectExternalPackagePaths(): Map<string, string> {
    const external = new Map<string, string>();
    for (const rt of this.registry.listRuntimes()) {
      if (this.managed.has(rt.packageId)) continue;
      if (rt.packageRoot) {
        external.set(rt.packageId, rt.packageRoot);
      }
    }
    return external;
  }

  /**
   * 从显式 `dirs` 与（可选）全局注册表 `registry.workspaces` / 独立链接包聚合最新包集合。
   */
  private async discoverAllConfiguredPackages(args: {
    conflictPolicy: "throw" | "isolate";
    strictExplicitDirs: boolean;
  }): Promise<DirectoryPackagesResult> {
    const onConflict = args.conflictPolicy === "throw" ? "throw" : "record";
    const externalPaths = this.collectExternalPackagePaths();

    const combinedPackages: DiscoveredPackageDir[] = [];
    const combinedDiagnostics: PackageDiagnostic[] = [];
    const combinedConflicts: ActionDockError[] = [];

    const claimedPaths = new Map<string, string>(externalPaths);

    // 1. 显式临时目录（-d, --dir）
    if (this.dirs.length > 0) {
      try {
        const dirResult = await resolveDirectoryPackagesAsync(this.dirs, {
          onConflict,
          existingPackagePaths: claimedPaths,
          clock: this.clock,
        });
        for (const pkg of dirResult.packages) {
          combinedPackages.push(pkg);
          claimedPaths.set(pkg.packageId, pkg.packageRoot);
        }
        combinedDiagnostics.push(...dirResult.diagnostics);
        combinedConflicts.push(...dirResult.conflicts);
      } catch (err: any) {
        if (args.strictExplicitDirs || err?.code === PACKAGE_ID_CONFLICT) {
          throw err;
        }
        const diag: PackageDiagnostic = {
          path: this.dirs[0],
          stage: "manifest",
          code: err?.code || MANIFEST_NOT_FOUND,
          message: err?.message || String(err),
          timestamp: this.clock.now().toISOString(),
        };
        combinedDiagnostics.push(diag);
        this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    }

    // 2. 全局注册表工作区与已链接独立包（reuse registry.workspaces + collectLinkedPackageEntriesAsync）
    if (this.scanLinkedPackages) {
      const regData = await loadRegistryAsync(this.customHome);
      let linkedResult;
      try {
        linkedResult = await collectLinkedPackageEntriesAsync(regData);
      } catch (err: any) {
        if (err?.code === PACKAGE_ID_CONFLICT && onConflict === "record") {
          const conflictErr = err instanceof ActionDockError
            ? err
            : new ActionDockError(PACKAGE_ID_CONFLICT, err?.message || String(err));
          combinedConflicts.push(conflictErr);
          combinedDiagnostics.push({
            packageId: err?.details?.packageId,
            path: err?.details?.incomingPath || "",
            stage: "conflict",
            code: PACKAGE_ID_CONFLICT,
            message: conflictErr.message,
            timestamp: this.clock.now().toISOString(),
          });
          return {
            packages: combinedPackages,
            diagnostics: combinedDiagnostics,
            conflicts: combinedConflicts,
          };
        }
        throw err;
      }

      for (const corrupted of linkedResult.corrupted) {
        const errObj = corrupted.error;
        combinedDiagnostics.push({
          packageId: corrupted.id,
          path: corrupted.path,
          stage: "manifest",
          code: errObj?.code || "MANIFEST_LOAD_FAILED",
          message: errObj instanceof Error ? errObj.message : String(errObj),
          timestamp: this.clock.now().toISOString(),
        });
      }

      const liveLinkedRoots: Array<{ root: string; sourceDir: string; sourceKind: "linked" }> = [];
      for (const entry of linkedResult.packages) {
        if (!entry.path || !(await pathExistsAsync(entry.path))) {
          continue;
        }
        liveLinkedRoots.push({
          root: resolve(entry.path),
          sourceDir: entry.workspaceRoot ? resolve(entry.workspaceRoot) : resolve(entry.path),
          sourceKind: "linked",
        });
      }

      const parsedLinked = await parseAndValidatePackageRoots(liveLinkedRoots, {
        onConflict,
        existingPackagePaths: claimedPaths,
        clock: this.clock,
      });

      combinedPackages.push(...parsedLinked.packages);
      combinedDiagnostics.push(...parsedLinked.diagnostics);
      combinedConflicts.push(...parsedLinked.conflicts);
    }

    return {
      packages: combinedPackages,
      diagnostics: combinedDiagnostics,
      conflicts: combinedConflicts,
    };
  }

  private async syncAllPackages(args: {
    forceReload: boolean;
    conflictPolicy: "throw" | "isolate";
    onlyIfManifestChanged: boolean;
    strictExplicitDirs: boolean;
  }): Promise<ReloadSummary> {
    const summary: ReloadSummary = {
      added: [],
      reloaded: [],
      removed: [],
      unchanged: [],
      deferred: [],
      failed: [],
    };

    const scan = await this.discoverAllConfiguredPackages({
      conflictPolicy: args.conflictPolicy,
      strictExplicitDirs: args.strictExplicitDirs,
    });

    const failedPaths = new Set<string>();
    const failedIds = new Set<string>();
    for (const diag of scan.diagnostics) {
      const key = diag.packageId || diag.path;
      this.diagnostics.set(key, diag);
      failedPaths.add(diag.path);
      if (diag.packageId) failedIds.add(diag.packageId);
      summary.failed.push(diag);
      if (diag.stage === "conflict") {
        const conflictErr = scan.conflicts.find((c) => c.message === diag.message);
        if (conflictErr) {
          this.options.onError?.(conflictErr, { packageId: diag.packageId, path: diag.path });
        }
      }
    }

    const discoveredById = new Map<string, DiscoveredPackageDir>();
    for (const pkg of scan.packages) {
      discoveredById.set(pkg.packageId, pkg);
    }

    // 清理已被修正或物理移除的历史诊断
    for (const [diagKey, diag] of Array.from(this.diagnostics.entries())) {
      if (failedPaths.has(diag.path) || (diag.packageId && failedIds.has(diag.packageId))) {
        continue;
      }
      if (!discoveredById.has(diagKey) && !(await pathExistsAsync(diag.path))) {
        this.diagnostics.delete(diagKey);
      }
    }

    // 1. 移除已消失的受管包（若目录仍存在但清单损坏，则保留旧代次做故障隔离）
    for (const [pkgId, prev] of Array.from(this.managed.entries())) {
      if (discoveredById.has(pkgId)) continue;
      if (failedPaths.has(prev.packageRoot) || failedIds.has(pkgId)) {
        summary.unchanged.push(pkgId);
        continue;
      }

      await this.removeManagedPackage(prev);
      summary.removed.push(pkgId);

      if (prev.hasActions || prev.hasPlaybooks) {
        this.emitCatalogChange({
          tools: prev.hasActions,
          resources: prev.hasPlaybooks,
          prompts: prev.hasPlaybooks,
          reason: "package-removed",
          packageIds: [pkgId],
          timestamp: this.clock.now().toISOString(),
        });
      }
    }

    // 2. 新增或换代已发现的健康包
    for (const pkg of scan.packages) {
      const prev = this.managed.get(pkg.packageId);
      if (!prev) {
        // 首次登记没有可延期的活跃代次，结果只会是成功或失败诊断
        const result = await this.activateAndSwapPackage(pkg, undefined);
        if (result.ok) {
          summary.added.push(pkg.packageId);
        } else if ("deferred" in result) {
          summary.unchanged.push(pkg.packageId);
        } else {
          summary.failed.push(result.diagnostic);
        }
        continue;
      }

      const manifestOrPlaybookChanged =
        prev.version !== pkg.version ||
        prev.manifestDigest !== pkg.manifestDigest ||
        prev.playbooksDigest !== pkg.playbooksDigest ||
        prev.realPath !== pkg.realPath;

      const shouldReload =
        args.forceReload ||
        !args.onlyIfManifestChanged ||
        manifestOrPlaybookChanged;

      if (!shouldReload) {
        // 磁盘清单回到已加载版本时撤销待更新记录并解除封禁
        if (prev.pendingUpdate) this.clearPendingUpdate(prev);
        summary.unchanged.push(pkg.packageId);
        continue;
      }

      if (args.onlyIfManifestChanged && this.isFailedPendingUpdate(prev, pkg)) {
        const diagnostic = this.diagnostics.get(pkg.packageId);
        if (diagnostic) summary.failed.push(diagnostic);
        summary.unchanged.push(pkg.packageId);
        continue;
      }

      const result = await this.activateAndSwapPackage(pkg, prev);
      if (result.ok) {
        summary.reloaded.push(pkg.packageId);
      } else if ("deferred" in result) {
        summary.deferred.push(pkg.packageId);
        summary.unchanged.push(pkg.packageId);
      } else {
        // 失败时保留诊断，待修复后重新发现清单变动或显式重载
        summary.failed.push(result.diagnostic);
        summary.unchanged.push(pkg.packageId);
      }
    }

    if (this.reloadMode === "dev" && this.scanLinkedPackages && !this.closed) {
      await this.syncLinkedWorkspaceWatchers();
    }

    return summary;
  }

  private async reloadSinglePackageInternal(
    packageId: string,
    forceReload: boolean
  ): Promise<ReloadSummary> {
    const summary: ReloadSummary = {
      added: [],
      reloaded: [],
      removed: [],
      unchanged: [],
      deferred: [],
      failed: [],
    };

    const prev = this.managed.get(packageId);
    if (!prev) {
      return this.syncAllPackages({
        forceReload,
        conflictPolicy: this.conflictPolicy,
        onlyIfManifestChanged: false,
        strictExplicitDirs: false,
      });
    }

    if (!(await pathExistsAsync(join(prev.packageRoot, "actiondock.json")))) {
      await this.removeManagedPackage(prev);
      summary.removed.push(packageId);
      if (prev.hasActions || prev.hasPlaybooks) {
        this.emitCatalogChange({
          tools: prev.hasActions,
          resources: prev.hasPlaybooks,
          prompts: prev.hasPlaybooks,
          reason: "package-removed",
          packageIds: [packageId],
          timestamp: this.clock.now().toISOString(),
        });
      }
      return summary;
    }

    let projectConfig: ProjectConfig;
    try {
      projectConfig = await loadProjectConfigAsync(prev.packageRoot);
    } catch (err: any) {
      const diag: PackageDiagnostic = {
        packageId,
        path: prev.packageRoot,
        stage: "manifest",
        code: err?.code || "MANIFEST_LOAD_FAILED",
        message: err?.message || String(err),
        timestamp: this.clock.now().toISOString(),
      };
      this.diagnostics.set(packageId, diag);
      this.options.onError?.(err instanceof Error ? err : new Error(String(err)), {
        packageId,
        path: prev.packageRoot,
      });
      summary.failed.push(diag);
      summary.unchanged.push(packageId);
      return summary;
    }

    if (projectConfig.id !== packageId) {
      return this.syncAllPackages({
        forceReload,
        conflictPolicy: "isolate",
        onlyIfManifestChanged: false,
        strictExplicitDirs: false,
      });
    }

    const pkg = await buildDiscoveredPackageDir({
      packageRoot: prev.packageRoot,
      sourceDir: prev.packageRoot,
      sourceKind: "dir",
      projectConfig,
    });

    const result = await this.activateAndSwapPackage(pkg, prev);
    if (result.ok) {
      summary.reloaded.push(packageId);
    } else if ("deferred" in result) {
      summary.deferred.push(packageId);
      summary.unchanged.push(packageId);
    } else {
      summary.failed.push(result.diagnostic);
      summary.unchanged.push(packageId);
    }
    return summary;
  }

  /**
   * 移除受管包：先封禁并注销运行时阻断新访问，再撤销该代次租约，最后排水关闭 Worker 与运行时。
   */
  private async removeManagedPackage(prev: ManagedPackageState): Promise<void> {
    const pkgId = prev.packageId;
    const identity = this.identityOf(prev);
    this.closePackageWatchers(prev);
    this.managed.delete(pkgId);
    if (this.leases && !prev.pendingLoad) {
      this.leases.suspendAcquisition(identity, "package-removed");
    }
    const removedRuntime = await this.registry.unregisterRuntimeAsync(pkgId);
    if (this.leases && !prev.pendingLoad) {
      await this.leases.revoke(identity, "package-removed", this.drainGraceMs);
    }
    await this.workerExecutor.removePackage(pkgId, { graceMs: this.drainGraceMs });
    if (removedRuntime) {
      void removedRuntime.close({ graceMs: this.drainGraceMs, drain: true }).catch(() => {});
    }
    this.diagnostics.delete(pkgId);
    this.diagnostics.delete(prev.packageRoot);
  }

  private isFailedPendingUpdate(state: ManagedPackageState, pkg: DiscoveredPackageDir): boolean {
    const update = state.pendingUpdate;
    return update?.failed === true && update.manifestDigest === pkg.manifestDigest &&
      update.playbooksDigest === pkg.playbooksDigest && update.realPath === pkg.realPath;
  }

  /** 清除待更新记录并解除对该代次的封禁。 */
  private clearPendingUpdate(state: ManagedPackageState): void {
    if (!state.pendingUpdate) return;
    state.pendingUpdate = undefined;
    this.leases?.resumeAcquisition(this.identityOf(state));
  }

  /**
   * 唯一换代替换点：按需加载的未加载包只替换静态登记；已加载包先做租约保护再预检换代替换。
   * 有有效或清理中租约时不换活跃代次，只记录待更新版本并同步封禁新增租约，待租约归零后由 onLeasesSettled 重试。
   */
  private async activateAndSwapPackage(
    pkg: DiscoveredPackageDir,
    prev: ManagedPackageState | undefined
  ): Promise<ActivateResult> {
    // 尚无线程的完整声明包只更新静态登记，随后的获准调用负责装载。
    const dormant = this.workerExecutor.getGeneration(pkg.packageId)?.isHibernated;
    if (this.lazyLoad && isFullyDeclaredPackage(pkg.projectConfig) && (!prev || prev.pendingLoad || dormant)) {
      const result = await this.registerLazyPackage(pkg, prev);
      if (dormant && result.ok) await this.workerExecutor.removePackage(pkg.packageId);
      return result;
    }

    if (prev && this.leases) {
      const identity = this.identityOf(prev);
      const { version, manifestDigest, playbooksDigest, realPath } = pkg;
      if (this.heldLeases(this.leases.summary(), prev) > 0) {
        // 同步封禁新增租约：旧会话可继续或关闭，待租约归零后再换代
        prev.pendingUpdate = { version, manifestDigest, playbooksDigest, realPath, retryOnLeaseRelease: true };
        this.leases.suspendAcquisition(identity, "package-update-pending");
        return { ok: false, deferred: true };
      }
      // 无租约：预检 await 之前同步封禁，杜绝预检期间新建租约
      this.leases.suspendAcquisition(identity, "package-update");
      const result = await this.swapLoadedGeneration(pkg, prev, identity);
      if (!result.ok && "diagnostic" in result) {
        // 失败的待更新包保持封禁，等待显式重载或磁盘更新。
        if (prev.pendingUpdate) {
          prev.pendingUpdate = { version, manifestDigest, playbooksDigest, realPath, retryOnLeaseRelease: false, failed: true };
          this.leases.suspendAcquisition(identity, "package-update-pending");
        } else {
          this.leases.resumeAcquisition(identity);
        }
      }
      return result;
    }

    return this.swapLoadedGeneration(pkg, prev, prev ? this.identityOf(prev) : undefined);
  }

  /** 当前运行时身份（租约归属的包实例与代次）；运行时已注销时回退到登记快照。 */
  private identityOf(state: ManagedPackageState): { packageInstanceId: string; generationId: string } {
    const runtime = this.registry.getRuntime(state.packageId);
    return {
      packageInstanceId: runtime?.identity.instanceId || state.packageInstanceId || state.packageId,
      generationId: runtime?.identity.generation || state.generationId,
    };
  }

  /** 当前代次上仍有效的租约数（active 与 closing 都阻塞换代）。 */
  private heldLeases(summary: LeaseSummaryView, state: ManagedPackageState): number {
    const identity = this.identityOf(state);
    const entry = summary.packages.find(
      (item) => item.packageInstanceId === identity.packageInstanceId && item.generationId === identity.generationId
    );
    return entry ? entry.active + entry.closing : 0;
  }

  /** 预检新代次并原子替换；成功后撤销退役代次上残留的租约并解除封禁。 */
  private async swapLoadedGeneration(
    pkg: DiscoveredPackageDir,
    prev: ManagedPackageState | undefined,
    retiredIdentity: { packageInstanceId: string; generationId: string } | undefined
  ): Promise<{ ok: true } | { ok: false; diagnostic: PackageDiagnostic }> {
    const generationId = `gen-${randomUUID().slice(0, 8)}`;

    let nextGeneration: WorkerGenerationRunner;
    try {
      nextGeneration = await this.workerExecutor.prepareGeneration({
        packageId: pkg.packageId,
        packageRoot: prev?.idleEligible ? pkg.realPath : pkg.packageRoot,
        generationId,
        projectConfig: pkg.projectConfig,
        ...this.idleWorkerOptions(pkg.packageId, generationId,
          prev?.idleEligible === true && isFullyDeclaredPackage(pkg.projectConfig)),
        preflight: this.preflight,
        drainGraceMs: this.drainGraceMs,
      });
    } catch (err: any) {
      const diag: PackageDiagnostic = {
        packageId: pkg.packageId,
        path: pkg.packageRoot,
        stage: "preflight",
        code: err?.code || "ACTION_LOAD_FAILED",
        message: err?.message || String(err),
        timestamp: this.clock.now().toISOString(),
      };
      this.diagnostics.set(pkg.packageId, diag);
      this.options.onError?.(err instanceof Error ? err : new Error(String(err)), {
        packageId: pkg.packageId,
        path: pkg.packageRoot,
      });
      return { ok: false, diagnostic: diag };
    }

    const actionResolver = nextGeneration.createActionResolver();
    const localActionLoader = nextGeneration.createLocalActionLoader();

    let nextRuntime: PackageRuntime;
    let previousRuntime: PackageRuntime | undefined;
    try {
      nextRuntime = this.options.createRuntime
        ? this.options.createRuntime({
            packageId: pkg.packageId,
            packageRoot: pkg.packageRoot,
            projectConfig: pkg.projectConfig,
            generationId,
            generation: nextGeneration,
            actionResolver,
            localActionLoader,
          })
        : new DefaultPackageRuntime({
            packageRoot: pkg.packageRoot,
            projectConfig: pkg.projectConfig,
            identity: createPackageIdentity({
              id: pkg.packageId,
              generation: generationId,
            }),
            actionResolver,
            customHome: this.customHome,
            dataDir: this.options.dataDir,
            inMemory: this.options.inMemory,
          });

      const bindings = this.options.loadBindings
        ? await this.options.loadBindings(nextRuntime)
        : await loadActionBindingsAsync(pkg.packageRoot);

      previousRuntime = await this.registry.replaceRuntimeAsync(
        pkg.packageId,
        nextRuntime,
        true,
        bindings
      );
    } catch (err: any) {
      // 运行时装配、绑定加载或注册表替换失败：仅销毁新预备 Worker，
      // 旧健康代次在 registry 与 workerExecutor 中均保持未退役、可继续执行状态
      await nextGeneration.terminateNow();
      const diag: PackageDiagnostic = {
        packageId: pkg.packageId,
        path: pkg.packageRoot,
        stage: "load",
        code: err?.code || "ACTION_LOAD_FAILED",
        message: err?.message || String(err),
        timestamp: this.clock.now().toISOString(),
      };
      this.diagnostics.set(pkg.packageId, diag);
      this.options.onError?.(err instanceof Error ? err : new Error(String(err)), {
        packageId: pkg.packageId,
        path: pkg.packageRoot,
      });
      return { ok: false, diagnostic: diag };
    }

    // 注册表原子切换成功后才提交新代次并后台排水退役旧代次 Worker 与旧运行时：
    // 旧运行时按排水语义关闭（在途调用在宽限内结算），与旧代次 Worker 的排水保持一致，保留活跃旧代次
    this.workerExecutor.commitGeneration(nextGeneration, {
      drainGraceMs: this.drainGraceMs,
    });
    if (previousRuntime && previousRuntime !== nextRuntime) {
      void previousRuntime.close({ graceMs: this.drainGraceMs, drain: true }).catch(() => {});
    }
    if (this.leases && retiredIdentity) {
      // 兜底撤销退役代次上残留的租约（正常应为空），再解除对该代次的封禁
      await this.leases.revoke(retiredIdentity, "generation-retired", this.drainGraceMs);
      this.leases.resumeAcquisition(retiredIdentity);
    }

    this.diagnostics.delete(pkg.packageId);
    this.diagnostics.delete(pkg.packageRoot);

    return this.publishManagedPackage(pkg, prev, {
      generationId,
      pendingLoad: false,
      workerGenerationId: nextGeneration.generationId,
    });
  }

  /**
   * 登记按需加载包：发布静态目录与运行时，但不创建 Worker、不预检。
   * 运行时的动作解析器在首次解析时触发按包加载并绑定到加载产生的代次。
   */
  private async registerLazyPackage(
    pkg: DiscoveredPackageDir,
    prev: ManagedPackageState | undefined
  ): Promise<{ ok: true } | { ok: false; diagnostic: PackageDiagnostic }> {
    const generationId = `gen-${randomUUID().slice(0, 8)}`;
    const actionResolver: LocalActionResolver = async (actionId) => {
      const generation = await this.ensurePackageLoaded(pkg.packageId, undefined, this.workerIdle ? generationId : undefined);
      return generation.createActionResolver()(actionId);
    };
    const localActionLoader: LocalActionLoader = async (targetPackageId, targetActionId) => {
      const generation = await this.ensurePackageLoaded(pkg.packageId, undefined, this.workerIdle ? generationId : undefined);
      return generation.createLocalActionLoader()(targetPackageId, targetActionId);
    };

    let nextRuntime: PackageRuntime;
    let previousRuntime: PackageRuntime | undefined;
    try {
      nextRuntime = this.options.createRuntime
        ? this.options.createRuntime({
            packageId: pkg.packageId,
            packageRoot: pkg.packageRoot,
            projectConfig: pkg.projectConfig,
            generationId,
            actionResolver,
            localActionLoader,
          })
        : new DefaultPackageRuntime({
            packageRoot: pkg.packageRoot,
            projectConfig: pkg.projectConfig,
            identity: createPackageIdentity({
              id: pkg.packageId,
              generation: generationId,
            }),
            actionResolver,
            customHome: this.customHome,
            dataDir: this.options.dataDir,
            inMemory: this.options.inMemory,
          });

      const bindings = this.options.loadBindings
        ? await this.options.loadBindings(nextRuntime)
        : await loadActionBindingsAsync(pkg.packageRoot);

      previousRuntime = await this.registry.replaceRuntimeAsync(
        pkg.packageId,
        nextRuntime,
        true,
        bindings
      );
    } catch (err: any) {
      const diag: PackageDiagnostic = {
        packageId: pkg.packageId,
        path: pkg.packageRoot,
        stage: "load",
        code: err?.code || "ACTION_LOAD_FAILED",
        message: err?.message || String(err),
        timestamp: this.clock.now().toISOString(),
      };
      this.diagnostics.set(pkg.packageId, diag);
      this.options.onError?.(err instanceof Error ? err : new Error(String(err)), {
        packageId: pkg.packageId,
        path: pkg.packageRoot,
      });
      return { ok: false, diagnostic: diag };
    }
    if (previousRuntime && previousRuntime !== nextRuntime) {
      void previousRuntime.close({ graceMs: this.drainGraceMs, drain: true }).catch(() => {});
    }

    this.diagnostics.delete(pkg.packageId);
    this.diagnostics.delete(pkg.packageRoot);

    return this.publishManagedPackage(pkg, prev, { generationId, pendingLoad: true, workerGenerationId: undefined });
  }

  /**
   * 登记受管状态、维护文件监听并按目录变化发出事件（预检换代与懒登记共用的发布尾段）。
   */
  private publishManagedPackage(
    pkg: DiscoveredPackageDir,
    prev: ManagedPackageState | undefined,
    identity: { generationId: string; pendingLoad: boolean; workerGenerationId?: string }
  ): { ok: true } {
    const actionsDir = pkg.projectConfig.actionsDir || "actions";
    const playbooksDir = pkg.projectConfig.playbooksDir || "playbooks";
    const watchersReused =
      prev &&
      prev.packageRoot === pkg.packageRoot &&
      prev.actionsDir === actionsDir &&
      prev.playbooksDir === playbooksDir;

    if (prev && !watchersReused) {
      this.closePackageWatchers(prev);
    }

    const nextState: ManagedPackageState = {
      packageId: pkg.packageId,
      packageRoot: pkg.packageRoot,
      realPath: pkg.realPath,
      packageInstanceId: this.registry.getRuntime(pkg.packageId)?.identity.instanceId || pkg.packageId,
      generationId: identity.generationId,
      workerGenerationId: identity.workerGenerationId,
      pendingLoad: identity.pendingLoad,
      idleEligible: Boolean(this.workerIdle && (identity.pendingLoad || prev?.idleEligible) && isFullyDeclaredPackage(pkg.projectConfig)),
      projectConfig: pkg.projectConfig,
      version: pkg.version,
      manifestDigest: pkg.manifestDigest,
      actionsDigest: pkg.actionsDigest,
      playbooksDigest: pkg.playbooksDigest,
      hasActions: pkg.hasActions,
      hasPlaybooks: pkg.hasPlaybooks,
      actionsDir,
      playbooksDir,
      watchers: watchersReused ? prev.watchers : [],
    };
    this.managed.set(pkg.packageId, nextState);

    if (this.reloadMode === "dev" && !watchersReused && !this.closed) {
      this.setupPackageWatchers(nextState);
    }

    const toolsChanged = prev
      ? prev.actionsDigest !== pkg.actionsDigest
      : pkg.hasActions;
    const playbooksChanged = prev
      ? prev.playbooksDigest !== pkg.playbooksDigest
      : pkg.hasPlaybooks;

    if (toolsChanged || playbooksChanged) {
      this.emitCatalogChange({
        tools: toolsChanged,
        resources: playbooksChanged,
        prompts: playbooksChanged,
        reason: prev ? "package-reloaded" : "package-added",
        packageIds: [pkg.packageId],
        timestamp: this.clock.now().toISOString(),
      });
    }

    return { ok: true };
  }

  private idleWorkerOptions(packageId: string, runtimeGeneration: string, eligible: boolean) {
    if (!eligible) return {};
    return {
      now: () => this.clock.monotonic(),
      beforeReactivate: async () => { await this.ensurePackageLoaded(packageId, undefined, runtimeGeneration); },
    };
  }

  private changedDormantPackage(state: ManagedPackageState): ActionDockError {
    return new ActionDockError(
      ACTION_PACKAGE_VERSION_CONFLICT,
      `Manifest for package '${state.packageId}' changed before its Worker could be loaded for this request`,
      { phase: "control", packageId: state.packageId, version: state.version },
      undefined,
      "Inspect the updated action contract before submitting a new request."
    );
  }

  /**
   * 首次加载按需加载包（在换代串行队列内执行）：
   * 依赖与事务就绪检查（不安装）→ Worker 预检 → 发布代次；任一步失败只影响该包并保留诊断。
   */
  private async loadPendingPackage(
    packageId: string,
    signal?: AbortSignal,
    expectedState?: ManagedPackageState,
    manifestChecked = false
  ): Promise<WorkerGenerationRunner> {
    // 队列内再核对登记；已按旧契约授权的调用不能执行新代次。
    const state = this.managed.get(packageId);
    if (!state) {
      throw new ActionDockError(PACKAGE_NOT_FOUND, `Package '${packageId}' is not registered on this host`, {
        packageId,
        phase: "load",
      });
    }
    if (expectedState?.idleEligible && expectedState !== state) throw this.changedDormantPackage(state);
    const active = state.pendingLoad ? undefined : this.workerExecutor.getGeneration(packageId);
    if (active && !active.isHibernated) return active;
    if (this.closed) {
      throw new ActionDockError(SERVICE_CLOSED, "PackagesReloader is closed", { packageId, phase: "load" });
    }
    if (signal?.aborted) {
      throw new ActionDockError(ACTION_CANCELLED, "Package load was cancelled before execution", { packageId, phase: "load" });
    }

    if (state.idleEligible && !manifestChecked && await this.refreshSharedPackage(state, true) !== state) {
      throw this.changedDormantPackage(state);
    }
    try {
      await this.checkPackageReadiness(state.idleEligible ? state.realPath : state.packageRoot, { signal });
    } catch (err) {
      const diag: PackageDiagnostic = {
        packageId,
        path: state.packageRoot,
        stage: "load",
        code: (err as any)?.code || ACTION_LOAD_FAILED,
        message: (err as any)?.message || String(err),
        timestamp: this.clock.now().toISOString(),
      };
      this.diagnostics.set(packageId, diag);
      this.options.onError?.(err instanceof Error ? err : new Error(String(err)), {
        packageId,
        path: state.packageRoot,
      });
      throw withPackageLoadScope(packageId, err);
    }

    // 依赖检查会让出执行权。读取当前清单，防止在此期间发布的清单进入原代次。
    if (state.idleEligible && await this.refreshSharedPackage(state, true) !== state) {
      throw this.changedDormantPackage(state);
    }
    if (this.closed) {
      throw new ActionDockError(SERVICE_CLOSED, "PackagesReloader is closed", { packageId, phase: "load" });
    }
    const generationId = `gen-${randomUUID().slice(0, 8)}`;
    let nextGeneration: WorkerGenerationRunner;
    try {
      if (active) {
        // 共享 gate 已持有换代队列，必须直接唤醒；执行侧守卫会再次请求同一队列。
        await active.reactivate({ preflight: this.preflight });
        nextGeneration = active;
      } else {
        nextGeneration = await this.workerExecutor.prepareGeneration({
          packageId,
          packageRoot: state.idleEligible ? state.realPath : state.packageRoot,
          generationId,
          projectConfig: state.projectConfig,
          ...this.idleWorkerOptions(packageId, state.generationId, state.idleEligible),
          preflight: this.preflight,
          drainGraceMs: this.drainGraceMs,
        });
      }
    } catch (err) {
      const diag: PackageDiagnostic = {
        packageId,
        path: state.packageRoot,
        stage: "preflight",
        code: (err as any)?.code || "ACTION_LOAD_FAILED",
        message: (err as any)?.message || String(err),
        timestamp: this.clock.now().toISOString(),
      };
      this.diagnostics.set(packageId, diag);
      this.options.onError?.(err instanceof Error ? err : new Error(String(err)), {
        packageId,
        path: state.packageRoot,
      });
      throw withPackageLoadScope(packageId, err);
    }

    if (!active) this.workerExecutor.commitGeneration(nextGeneration, { drainGraceMs: this.drainGraceMs });
    // 登记身份代次保持不变：运行记录与受管进程归属沿用运行时身份，Worker 代次以 workerExecutor 为准
    state.pendingLoad = false;
    state.workerGenerationId = nextGeneration.generationId;
    this.diagnostics.delete(packageId);
    this.diagnostics.delete(state.packageRoot);
    return nextGeneration;
  }

  /**
   * 共享执行受理：在同一换代调度内核对实例、注册来源、版本与摘要，必要时定向刷新目标包，
   * 固定本次执行使用的代次（首次执行触发按包加载）后调用 dispatch 受理执行。
   */
  private async acceptSharedExecution<T>(
    instanceId: string,
    request: SharedExecutionRequest,
    dispatch: (acceptance: SharedExecutionAcceptance) => Promise<T>,
    hooks: SharedExecutionGateHooks
  ): Promise<T> {
    if (this.closed) {
      throw new ActionDockError(SERVICE_CLOSED, "PackagesReloader is closed", { phase: "control" });
    }
    return this.enqueueOp(() => this.acceptSharedExecutionInternal(instanceId, request, dispatch, hooks));
  }

  private async acceptSharedExecutionInternal<T>(
    instanceId: string,
    request: SharedExecutionRequest,
    dispatch: (acceptance: SharedExecutionAcceptance) => Promise<T>,
    hooks: SharedExecutionGateHooks
  ): Promise<T> {
    const { target, packageId, actionId, signal } = request;
    if (target.instanceId !== instanceId) {
      throw new ActionDockError(
        SERVICE_CLOSED,
        `Shared service instance '${target.instanceId}' has been replaced by '${instanceId}'; re-resolve the shared service before retrying`,
        { phase: "control", instanceId, requestedInstanceId: target.instanceId, packageId },
        undefined,
        "The task was not submitted. Check 'ad serve ps' and retry against the current instance; do not replay writes blindly."
      );
    }
    if (target.packageId !== packageId) {
      throw new ActionDockError(
        INVALID_ARGUMENT,
        `sharedTarget.packageId '${target.packageId}' does not match the requested action '${packageId}/${actionId}'`,
        { phase: "control", packageId, actionId, sharedPackageId: target.packageId }
      );
    }
    let state = this.managed.get(packageId);
    if (!state) {
      throw new ActionDockError(
        PACKAGE_NOT_FOUND,
        `Package '${packageId}' is not registered on this shared service; link it with 'ad link <package-dir>' and retry`,
        { phase: "control", packageId, actionId },
        undefined,
        "Run 'ad link <package-dir>' to register the package source for the current ACTIONDOCK_HOME, then retry."
      );
    }

    // 注册来源：只接受本机注册表已登记的唯一来源，摘要不同即拒绝，不改投其他目录
    const registeredDigest = computeSourceDigest(state.realPath);
    if (registeredDigest !== target.sourceDigest) {
      // 不回传服务端登记路径（与 /api/v2/info 默认隐藏 packageRoot 的口径一致），只给摘要比对与排查指引
      throw new ActionDockError(
        PACKAGE_ID_CONFLICT,
        `Package '${packageId}' is registered from a different source on this shared service; refusing to execute the requested implementation`,
        {
          phase: "control",
          packageId,
          actionId,
          registeredSourceDigest: registeredDigest,
          requestedSourceDigest: target.sourceDigest,
        },
        undefined,
        "Check 'ad doctor' and 'ad link' for conflicting sources of this package ID, then retry with the registered source."
      );
    }

    // 版本巡检落后时允许一次定向刷新：重新读取目标包清单（已加载的包先预检，失败保留旧代次）
    const dormant = state.idleEligible && (state.pendingLoad || this.workerExecutor.getGeneration(packageId)?.isHibernated);
    if (dormant || state.version !== target.version || state.manifestDigest !== target.manifestDigest) {
      state = await this.refreshSharedPackage(state, Boolean(dormant));
    }

    if (state.version !== target.version || state.manifestDigest !== target.manifestDigest) {
      const pending = state.pendingUpdate;
      // 待换代期间的严格例外：请求摘要恰为已记录的待更新版本、当前代次仍活跃且同源，并携带会话引用时，
      // 由宿主对原代次做真实 lease/role/owner 前置校验，通过后才按已加载快照受理续用；执行阶段仍原子 beginUse。
      // 无效会话、任意错误摘要、其他来源与非会话动作仍按版本冲突拒绝，sessionId 自述不能放行。
      const continuesPendingSession =
        pending !== undefined &&
        !state.pendingLoad &&
        request.sessionId !== undefined &&
        target.version === pending.version &&
        target.manifestDigest === pending.manifestDigest &&
        hooks.validateSessionContinuation !== undefined;
      if (continuesPendingSession) {
        await hooks.validateSessionContinuation!({
          sessionId: request.sessionId!,
          packageId,
          actionId,
          origin: request.origin,
        });
      } else {
        const hint = pending
          ? pending.failed
            ? `Version ${pending.version} failed to load. Check 'ad serve status', then fix the package and run 'ad serve reload --package ${packageId}'.`
            : `Version ${pending.version} is waiting for the active sessions on the loaded generation to close. Retry after the sessions are released, or keep using the loaded version ${state.version}; do not replay side-effecting calls.`
          : "Publishing a source skill requires bumping the package version; for development run 'ad serve reload --package <package-id>' or use a dedicated development service with --reload dev.";
        throw new ActionDockError(
        ACTION_PACKAGE_VERSION_CONFLICT,
        `Package '${packageId}' version ${target.version} (${target.manifestDigest}) does not match the loaded ${state.version} (${state.manifestDigest}); refusing to run a different implementation`,
          {
            phase: "control",
            packageId,
            actionId,
            requested: { version: target.version, manifestDigest: target.manifestDigest },
            loaded: { version: state.version, manifestDigest: state.manifestDigest },
            ...(pending ? { pendingUpdate: { version: pending.version, manifestDigest: pending.manifestDigest } } : {}),
          },
          undefined,
          hint
        );
      }
    }

    // 动作必须在登记清单中存在：不存在的动作不得触发按包加载
    const action = state.projectConfig.actions?.[actionId];
    if (!action) {
      throw new ActionDockError(
        ACTION_NOT_FOUND,
        `Action '${actionId}' not found in package '${packageId}'`,
        { phase: "control", packageId, actionId },
        undefined,
        `Run 'ad describe ${packageId}' to inspect the actions declared by the registered package.`
      );
    }

    // 续用必须已有活动代次：尚未首次加载的包不可能持有有效会话，绝不为过期标识激活未知包
    const needsLoad = state.pendingLoad || this.workerExecutor.getGeneration(packageId)?.isHibernated;
    if (request.sessionId !== undefined && needsLoad) {
      throw new ActionDockError(
        NOT_FOUND,
        `Session reference for '${packageId}/${actionId}' does not match an active generation on this shared service`,
        { phase: "control", packageId, actionId, reason: "generation-not-active" },
        undefined,
        "Open a new session with the action's open role; do not replay side-effecting calls automatically."
      );
    }

    if (needsLoad && action.session !== undefined) {
      if (!hooks.validateSessionBeforeLoad) {
        throw new ActionDockError(CAPABILITY_UNAVAILABLE, "Shared execution requires a host session check before loading this action", {
          phase: "control", packageId, actionId, reason: "session-leases-unavailable",
        });
      }
      await hooks.validateSessionBeforeLoad({ packageId, actionId, origin: request.origin });
    }

    // 首次执行触发按包加载（依赖就绪检查 + 预检 + 发布代次），与受理在同一调度内完成；
    // 受理后 dispatch 内解析到的运行时即当前登记运行时，其动作解析器绑定到刚发布的 Worker 代次
    await this.loadPendingPackage(packageId, signal, state, Boolean(dormant));
    // 预检不可取消：准备期间客户端断开时在派发前拒绝，保证业务请求尚未提交
    if (signal?.aborted) {
      throw new ActionDockError(ACTION_CANCELLED, "Shared execution was cancelled before dispatch", {
        phase: "control",
        packageId,
        actionId,
      });
    }
    return dispatch({
      generationId: state.generationId,
      version: state.version,
      manifestDigest: state.manifestDigest,
    });
  }

  /**
   * 定向刷新共享目标包：仅重新读取该包清单（不扫描整个源码树）。
   * 清单损坏或已移除时保留诊断并拒绝本次执行；未加载的按需包只替换静态登记。
   */
  private async refreshSharedPackage(state: ManagedPackageState, dormant = false): Promise<ManagedPackageState> {
    const packageId = state.packageId;
    const sourceConflict = () => new ActionDockError(
        PACKAGE_ID_CONFLICT,
        `Registered source of package '${packageId}' now resolves to a different real path`,
        { phase: "control", packageId },
        undefined,
        "Check 'ad doctor' for conflicting sources of this package ID."
      );
    if (dormant && await safeRealPathAsync(state.packageRoot) !== state.realPath) throw sourceConflict();
    let projectConfig: ProjectConfig;
    try {
      projectConfig = await loadProjectConfigAsync(dormant ? state.realPath : state.packageRoot);
    } catch (err: any) {
      const diag: PackageDiagnostic = {
        packageId,
        path: state.packageRoot,
        stage: "manifest",
        code: err?.code || "MANIFEST_LOAD_FAILED",
        message: err?.message || String(err),
        timestamp: this.clock.now().toISOString(),
      };
      this.diagnostics.set(packageId, diag);
      this.options.onError?.(err instanceof Error ? err : new Error(String(err)), {
        packageId,
        path: state.packageRoot,
      });
      throw new ActionDockError(
        err?.code || "MANIFEST_LOAD_FAILED",
        `Manifest for package '${packageId}' can no longer be read: ${err?.message || String(err)}`,
        { phase: "control", packageId },
        undefined,
        "Restore a valid actiondock.json or run 'ad serve reload --package <package-id>' after fixing the package."
      );
    }
    if (projectConfig.id !== packageId) {
      throw new ActionDockError(
        PACKAGE_ID_CONFLICT,
        `Manifest at the registered source of '${packageId}' now declares id '${projectConfig.id}'`,
        { phase: "control", packageId, actionId: undefined, declaredId: projectConfig.id },
        undefined,
        "Run 'ad doctor' to inspect registry conflicts, then relink the correct source."
      );
    }
    if (await safeRealPathAsync(state.packageRoot) !== state.realPath) throw sourceConflict();
    if (dormant && computeManifestDigest(projectConfig) === state.manifestDigest) return state;
    if (dormant && !isFullyDeclaredPackage(projectConfig)) {
      throw new ActionDockError(
        ACTION_PACKAGE_VERSION_CONFLICT,
        `Package '${packageId}' no longer declares a complete action catalog`,
        { phase: "control", packageId },
        undefined,
        "Complete the action manifest or explicitly reload the package with 'ad serve reload --package <package-id>'."
      );
    }
    const pkg = await buildDiscoveredPackageDir({
      packageRoot: state.packageRoot,
      sourceDir: state.packageRoot,
      sourceKind: "linked",
      projectConfig,
    });
    if (pkg.realPath !== state.realPath) throw sourceConflict();
    // 刷新失败或因租约延期时已加载的旧代次继续服务；随后按版本摘要比对决定是否拒绝本次执行
    if (!this.isFailedPendingUpdate(state, pkg)) {
      const result = await this.activateAndSwapPackage(pkg, state);
      if (dormant && !result.ok) throw this.changedDormantPackage(state);
    }
    return this.managed.get(packageId) ?? state;
  }

  private emitCatalogChange(event: CatalogChangeEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  private setupExplicitDirWatchers(): void {
    for (const dir of this.dirs) {
      this.tryWatchDir(
        dir,
        false,
        (_eventType, filename) => {
          if (filename && isIgnoredDirName(basename(String(filename)))) {
            return;
          }
          this.scheduleDirectoryRescan();
        },
        this.dirWatchers
      );
    }
  }

  private setupRegistryWatcher(): void {
    const actiondockDir = join(getActionDockHome(this.customHome), ".actiondock");
    this.tryWatchDir(
      actiondockDir,
      false,
      (_eventType, filename) => {
        if (!filename || String(filename) === "registry.json") {
          this.scheduleDirectoryRescan();
        }
      },
      this.registryWatchers
    );
  }

  private async syncLinkedWorkspaceWatchers(): Promise<void> {
    let reg;
    try {
      reg = await loadRegistryAsync(this.customHome);
    } catch {
      return;
    }

    const activeWorkspacePaths = new Set<string>();
    for (const ws of Object.values(reg.workspaces || {})) {
      if (ws?.path && (await pathExistsAsync(ws.path))) {
        activeWorkspacePaths.add(resolve(ws.path));
      }
    }

    // 清理已移除的工作区监听
    for (const [wsPath, watcher] of Array.from(this.linkedWorkspaceWatchers.entries())) {
      if (!activeWorkspacePaths.has(wsPath)) {
        try {
          watcher.close();
        } catch {}
        this.linkedWorkspaceWatchers.delete(wsPath);
      }
    }

    // 为新增工作区（含预链接空目录）建立监听，落入新包时自动触发发现与热加载
    for (const wsPath of activeWorkspacePaths) {
      if (this.linkedWorkspaceWatchers.has(wsPath)) continue;
      const bucket: FSWatcher[] = [];
      this.tryWatchDir(
        wsPath,
        false,
        (_eventType, filename) => {
          if (filename && isIgnoredDirName(basename(String(filename)))) {
            return;
          }
          this.scheduleDirectoryRescan();
        },
        bucket
      );
      if (bucket[0]) {
        this.linkedWorkspaceWatchers.set(wsPath, bucket[0]);
      }
    }
  }

  private setupPackageWatchers(state: ManagedPackageState): void {
    // 1. 监听包根目录，精准响应 actiondock.json 与 package.json（含原子 rename 替换）
    this.tryWatchDir(
      state.packageRoot,
      false,
      (_eventType, filename) => {
        if (!filename) {
          this.schedulePackageReload(state.packageId);
          return;
        }
        const name = String(filename);
        if (
          name === "actiondock.json" ||
          name === "package.json" ||
          name === state.actionsDir ||
          name === state.playbooksDir
        ) {
          this.schedulePackageReload(state.packageId);
        }
      },
      state.watchers
    );

    // 2. 监听 actions/ 与 playbooks/ 子目录
    const actionsPath = resolve(state.packageRoot, state.actionsDir);
    this.tryWatchDir(
      actionsPath,
      true,
      () => this.schedulePackageReload(state.packageId),
      state.watchers
    );

    const playbooksPath = resolve(state.packageRoot, state.playbooksDir);
    this.tryWatchDir(
      playbooksPath,
      true,
      () => this.schedulePackageReload(state.packageId),
      state.watchers
    );
  }

  private setupUpstreamWatchers(): void {
    const actiondockDir = join(getActionDockHome(this.customHome), ".actiondock");

    this.tryWatchDir(
      actiondockDir,
      false,
      (_eventType, filename) => {
        if (!filename) {
          this.ensureUpstreamSnapshotsWatcher();
          this.scheduleUpstreamReload();
          return;
        }
        const name = String(filename);
        if (name === "upstream-snapshots") {
          this.ensureUpstreamSnapshotsWatcher();
          this.scheduleUpstreamReload();
        } else if (name === "upstreams.json") {
          this.scheduleUpstreamReload();
        }
      },
      this.upstreamWatchers
    );

    this.ensureUpstreamSnapshotsWatcher();
  }

  /**
   * 惰性挂载 `upstream-snapshots/` 目录监听器：
   * 若启动时该目录尚未创建，待首次 `ad upstream sync` 创建目录后自动补挂，
   * 确保后续写入 `upstream-snapshots/<name>.json` 持续被监听。
   */
  private ensureUpstreamSnapshotsWatcher(): void {
    if (this.closed || this.upstreamSnapshotsWatcher) {
      return;
    }
    const snapshotsDir = join(getActionDockHome(this.customHome), ".actiondock", "upstream-snapshots");
    try {
      const watcher = watch(safeRealPath(snapshotsDir), { persistent: false }, (_eventType, filename) => {
        if (this.closed) return;
        if (filename && String(filename).includes(".tmp.")) {
          return;
        }
        this.scheduleUpstreamReload();
      });
      watcher.on("error", () => {
        if (this.upstreamSnapshotsWatcher === watcher) {
          this.upstreamSnapshotsWatcher = undefined;
        }
        try {
          watcher.close();
        } catch {}
      });
      this.upstreamSnapshotsWatcher = watcher;
    } catch {
      // 目录尚未创建时等待父目录 .actiondock 事件触发后再次补挂
    }
  }

  private tryWatchDir(
    dirPath: string,
    recursive: boolean,
    handler: (eventType: string, filename: string | Buffer | null) => void,
    bucket: FSWatcher[]
  ): void {
    // 一律监视规范长路径：目录含 8.3 短名（如 Windows 用户目录别名或短路径 %TEMP%）时，
    // libuv 把事件文件名展开成长名后与监视目录比对失败，旧版 Node 会直接断言崩溃
    const canonicalPath = safeRealPath(dirPath);
    try {
      const watcher = watch(canonicalPath, { recursive, persistent: false }, (eventType, filename) => {
        if (this.closed) return;
        handler(eventType, filename);
      });
      watcher.on("error", () => {
        // 目录被移除或平台监听报错时不崩溃主进程
      });
      bucket.push(watcher);
    } catch {
      if (recursive) {
        try {
          const fallback = watch(canonicalPath, { persistent: false }, (eventType, filename) => {
            if (this.closed) return;
            handler(eventType, filename);
          });
          fallback.on("error", () => {});
          bucket.push(fallback);
        } catch {
          // 目录尚未创建时静默跳过，待父目录事件触发重建
        }
      }
    }
  }

  private closePackageWatchers(state: ManagedPackageState): void {
    for (const watcher of state.watchers) {
      try {
        watcher.close();
      } catch {}
    }
    state.watchers.length = 0;
  }

  private schedulePackageReload(packageId: string): void {
    if (this.closed) return;
    const existing = this.packageDebounceTimers.get(packageId);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      this.packageDebounceTimers.delete(packageId);
      if (this.closed) return;
      void this.enqueueOp(() => this.reloadSinglePackageInternal(packageId, true)).catch((err) => {
        this.options.onError?.(err instanceof Error ? err : new Error(String(err)), { packageId });
      });
    }, this.debounceMs);
    timer.unref?.();
    this.packageDebounceTimers.set(packageId, timer);
  }

  private scheduleDirectoryRescan(): void {
    if (this.closed) return;
    if (this.dirScanDebounceTimer) {
      clearTimeout(this.dirScanDebounceTimer);
    }
    this.dirScanDebounceTimer = setTimeout(() => {
      this.dirScanDebounceTimer = undefined;
      if (this.closed) return;
      void this.enqueueOp(() =>
        this.syncAllPackages({
          forceReload: false,
          conflictPolicy: "isolate",
          onlyIfManifestChanged: true,
          strictExplicitDirs: false,
        })
      ).catch((err) => {
        this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
      });
    }, this.debounceMs);
    this.dirScanDebounceTimer.unref?.();
  }

  private scheduleUpstreamReload(): void {
    if (this.closed) return;
    if (this.upstreamDebounceTimer) {
      clearTimeout(this.upstreamDebounceTimer);
    }
    this.upstreamDebounceTimer = setTimeout(() => {
      this.upstreamDebounceTimer = undefined;
      if (this.closed) return;
      void this.triggerUpstreamReload();
    }, this.debounceMs);
    this.upstreamDebounceTimer.unref?.();
  }
}
