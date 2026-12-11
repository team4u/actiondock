import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type {
  ActionInvokeOptions,
  ActionRef,
  ExecutionEvent,
  ExecutionResult,
  JsonValue,
  RunRecord,
  RuntimeError,
} from "@actiondock/sdk";
import { DefaultPackageRuntime } from "../package/runtime";
import { applyActionSummaryFilters } from "../package/types";
import type {
  PackageInfo,
  PackageRuntime,
  ActionSpec,
  ActionSummary,
  ListActionsOptions,
  PlaybookSpec,
  PlaybookSummary,
} from "../package/types";
import type {
  ActionInvoker,
  CancelResult,
  ExecutionTicket,
  LocalActionResolver,
} from "../execution/types";
import { WorkerGenerationRunner } from "../execution/worker-executor";
import {
  createRootInvocationContext,
  type InvocationContext,
  type LocalPackagePreparer,
  type RunOptions,
} from "../invocation/types";
import { InMemoryEventSink, type EventSink } from "../runtime/events";
import { createPackageIdentity, type PackageIdentity } from "../runtime/identity";
import { snapshotRunOrigin } from "../runtime/run-origin";
import {
  ActionDockError,
  ACTION_CANCELLED,
  ACTION_NOT_FOUND,
  ACTION_TIMEOUT,
  EXECUTION_FAILED,
  INVALID_ACTION_REF,
  PACKAGE_NOT_FOUND,
  SERVICE_CLOSED,
  UNDECLARED_ACTION_DEPENDENCY,
  type ErrorCode,
} from "../errors";
import { InvocationPolicy } from "../invocation/policy";
import {
  loadActionBindings,
  loadActionBindingsAsync,
  validateActionBindings,
  type ActionBindings,
} from "../invocation/bindings";
import { RemoteInvocationExecutor } from "../invocation/remote";
import { DataDirLock } from "../storage/data-dir-lock";
import {
  resolveAction,
  type ResolvedAction,
} from "../catalog";
import {
  buildRuntimeError,
  collectPackageInfos,
  describeActionAcrossRuntimes,
  describeVisiblePlaybook,
  isRootCallVisible,
  listVisiblePlaybooks,
  packageNotFoundMessage,
  parseRefLoose,
} from "./routing";
import type { ActionDockHost, ActionDockHostOptions, HostEventsPort, ReloadUpstreamsResult } from "./types";
import { HostRuntimeRegistry } from "./runtime-registry";
import { HostProjectLoader, type HostProjectLoaderOptions } from "./project-loader";
import { HostInvocationAuthorizer } from "./invocation-authorizer";
import { resolveDirectoryPackagesAsync } from "./packages-reloader";
import { loadUpstreamPackageRuntimes, parseUpstreamNameFromPackageId } from "../upstream";
import { loadProjectConfig } from "../project/loader";
import { computeDigest } from "../project/digest";
import {
  createDiscoveryPort,
  createEventsPort,
  createExecutionPort,
  createManagementPort,
  createRunsPort,
  type HostPortTarget,
} from "./ports";
import * as configState from "./config-state";
import * as runQuery from "./run-query";
import type {
  ConfigPort,
  ConfigValueView,
  DiscoveryPort,
  ExecutionPort,
  ListRunsOptions,
  RunEventSubscriptionOptions,
  RunsPort,
  StatePort,
  StateScopeOptions,
} from "../service/types";
import { createGlobalStorage, redactConfigValueAtPaths, redactConfigValueForDeclarations } from "../storage";
import type { RuntimeStorage, StateEntry } from "../storage/types";
import type { ConfigItemDefinition } from "../project/types";
import { filterByIntent } from "../utils/intent";
import { isActionTimeoutReason } from "../utils/timeout-reason";
import { resolveConfigDeclaration } from "../project/config-declarations";

function isPackageRuntime(item: unknown): item is PackageRuntime {
  return (
    typeof item === "object" &&
    item !== null &&
    "info" in item &&
    typeof (item as PackageRuntime).info === "function" &&
    "runAction" in item &&
    typeof (item as PackageRuntime).runAction === "function"
  );
}

function hasProgrammaticActions(actions: unknown): boolean {
  if (!actions) return false;
  if (actions instanceof Map) return actions.size > 0;
  if (Array.isArray(actions)) return actions.length > 0;
  if (typeof actions === "object") return Object.keys(actions as Record<string, unknown>).length > 0;
  return false;
}

/** 并发解析运行记录归属包（公共端口查询，不新建执行服务） */
async function findRunOwnerRuntime(
  runtimes: readonly PackageRuntime[],
  runId: string
): Promise<PackageRuntime | undefined> {
  const results = await Promise.all(
    runtimes.map(async (rt) => ({ rt, record: await rt.getRun(runId).catch(() => undefined) }))
  );
  return results.find((r) => r.record !== undefined)?.rt;
}

/** 统一失败票据构造：本地调度链各阶段的失败早退共用同一组装口径。 */
function failTicket(
  runId: string,
  code: ErrorCode,
  message: string,
  details?: Record<string, unknown>
): ExecutionTicket {
  return {
    runId,
    status: "failed",
    result: Promise.resolve({
      ok: false,
      runId,
      error: buildRuntimeError(code, message, details),
    }),
  };
}

/** 将准备阶段异常归类为统一错误码与消息（超时/关闭/外部取消/透传原始错误码四级判定）。 */
function classifyPrepareError(args: {
  err: any;
  initialTimeoutMs: number | undefined;
  fallbackTimeoutMs: number | undefined;
  timeoutAborted: boolean;
  externalCancelled: boolean;
  externalCancelReason: unknown;
  hostClosed: boolean;
}): { code: ErrorCode; message: string } {
  const { err, initialTimeoutMs, fallbackTimeoutMs, timeoutAborted, externalCancelled, externalCancelReason, hostClosed } = args;
  const errCode = err?.code;
  const isTimeout =
    timeoutAborted ||
    isActionTimeoutReason(externalCancelReason) ||
    errCode === ACTION_TIMEOUT ||
    (err?.details && (err.details as any).code === ACTION_TIMEOUT);

  if (isTimeout) {
    return {
      code: ACTION_TIMEOUT,
      message:
        err?.message && err.message.includes("exceeded timeout")
          ? err.message
          : `Action exceeded timeout of ${initialTimeoutMs ?? fallbackTimeoutMs}ms`,
    };
  }
  if (err instanceof ActionDockError) {
    return { code: err.code, message: err.message || "Package preparation failed" };
  }
  if (hostClosed) {
    return { code: SERVICE_CLOSED, message: "ActionDockHost is closed: new tasks rejected" };
  }
  if (externalCancelled) {
    return { code: ACTION_CANCELLED, message: "Action execution was cancelled" };
  }
  if (err?.code && typeof err.code === "string") {
    return { code: err.code as ErrorCode, message: err?.message || "Package preparation failed" };
  }
  return { code: EXECUTION_FAILED, message: err?.message || "Package preparation failed" };
}

export class DefaultActionDockHost implements ActionDockHost {
  public readonly hostSessionId: string;
  public readonly options: ActionDockHostOptions;
  public readonly allowInstall?: boolean;
  public readonly policy: InvocationPolicy;
  /** 运行时注册表：包登记、身份路由与图目录重建的单一事实源 */
  private readonly registry: HostRuntimeRegistry;
  /** 工程加载器：显式包、工程闭包与链接包三路装配的单一事实源 */
  private readonly projectLoader: HostProjectLoader;
  /** 调用链鉴权器：目标解析与三重校验的单一事实源 */
  private readonly authorizer: HostInvocationAuthorizer;
  private maxCallDepth: number;
  private maxSubRuns: number;
  private eventSink: EventSink;
  private isClosed = false;
  private readonly prepareLocalPackage?: LocalPackagePreparer;
  private readonly closeController = new AbortController();
  private readonly activePreparations = new Set<Promise<void>>();
  private closePromise?: Promise<void>;
  private dataDirLock?: DataDirLock;
  private failedLinkedPackages = new Map<string, { path: string; error: string }>();
  private failedAutoLoad?: { projectRoot: string; error: string };
  private readonly managedUpstreamPackageIds = new Set<string>();
  private readonly managedUpstreamConfigDigests = new Map<string, string>();
  private readonly managedUpstreamRuntimeDigests = new Map<string, string>();
  private upstreamReloadTail: Promise<unknown> = Promise.resolve();
  private readonly workerManagedPackageIds = new Set<string>();
  /** 透传给内部创建 Runtime 的存储收割开关（Host 默认持有者身份，显式可关） */
  private recoverOrphans: boolean;
  private globalStorage?: RuntimeStorage;
  private initPromise?: Promise<void>;
  private isInitialized = false;
  private readonly remoteInvoker: RemoteInvocationExecutor;

  public readonly discovery: DiscoveryPort;
  public readonly execution: ExecutionPort;
  public readonly runs: RunsPort;
  public readonly events: HostEventsPort;
  public readonly management?: {
    config: ConfigPort;
    state: StatePort;
  };

  /** 自引用 host 属性，向后兼容服务实例字段访问 */
  public get host(): ActionDockHost {
    return this;
  }

  /**
   * @deprecated 直接使用 new DefaultActionDockHost() 构造已弃用，请迁移至 createActionDockHost() 异步工厂函数以完成完整的生命周期初始化。
   */
  constructor(options: ActionDockHostOptions = {}, internalOptions?: { fromFactory?: boolean }) {
    if (!internalOptions?.fromFactory) {
      const warnMsg =
        "[Host] Direct instantiation via new DefaultActionDockHost() is @deprecated and only performs minimal object assembly. Use createActionDockHost() for full lifecycle initialization.";
      if (options.logger?.warn) {
        options.logger.warn(warnMsg);
      } else {
        console.warn(warnMsg);
      }
    }

    this.hostSessionId = randomUUID();
    this.options = options;
    this.allowInstall = options.allowInstall;
    this.prepareLocalPackage = options.prepareLocalPackage;
    this.remoteInvoker = new RemoteInvocationExecutor({ logger: options.logger });
    this.maxCallDepth = options.maxCallDepth ?? 16;
    this.maxSubRuns = options.maxSubRuns ?? 64;
    this.policy = new InvocationPolicy({
      maxCallDepth: this.maxCallDepth,
      maxSubRuns: this.maxSubRuns,
    });
    this.eventSink = options.eventSink ?? options.platform?.eventSink ?? new InMemoryEventSink();
    // Host 默认声明数据目录持有者身份；查询旁观方（CLI 查询命令）显式置 false
    this.recoverOrphans = options.recoverOrphans !== false;

    // 协作对象装配：注册表、工程加载器与调用链鉴权器（Host 仅保留生命周期编排与端口装配）
    this.registry = new HostRuntimeRegistry({
      customHome: options.customHome,
      explicitActionBindings: options.actionBindings as Record<string, unknown> | undefined,
      policy: this.policy,
      createInvoker: (runtime) => this.createActionInvoker(runtime),
    });
    this.projectLoader = new HostProjectLoader({
      hostOptions: options as HostProjectLoaderOptions["hostOptions"],
      registry: this.registry,
      createHostRuntime: (args) => this.createHostRuntime(args),
      registerRuntimeAsync: (runtime, isPublic) => this.registerRuntimeInternalAsync(runtime, isPublic),
      failedLinkedPackages: this.failedLinkedPackages,
      recoverOrphans: this.recoverOrphans,
      allowInstall: this.allowInstall,
    });
    this.projectLoader.onAutoLoadFailed((failure) => {
      this.failedAutoLoad = failure;
    });
    this.authorizer = new HostInvocationAuthorizer({
      policy: this.policy,
      registry: this.registry,
      resolveInvocationTargetOverride: (actionRef, invokeOptions, context) =>
        options.platform?.invocationTargets?.resolve(actionRef, invokeOptions, context),
      failedLinkedPackages: this.failedLinkedPackages,
    });

    const self: HostPortTarget = {
      portReady: () => this.ensureInitialized(),
      portEvents: (runId, options) => this.subscribeEvents(runId, options),
      info: ( ) => this.info(),
      listActions: (options) => this.listActions(options),
      describeAction: (ref) => this.describeAction(ref),
      listPlaybooks: (options) => this.listPlaybooks(options),
      describePlaybook: (id) => this.describePlaybook(id),
      runAction: (ref, input, options) => this.runAction(ref, input, options),
      startAction: (ref, input, options) => this.startAction(ref, input, options),
      listRuns: (query, signal) => this.listRuns(query, signal),
      countRuns: (query, signal) => this.countRuns(query, signal),
      getRun: (runId, signal) => this.getRun(runId, signal),
      cancelRun: (runId, reason) => this.cancelRun(runId, reason),
      clearRuns: (options) => this.clearRuns(options),
      cleanExpiredRuns: (policy) => this.cleanExpiredRuns(policy),
      getConfig: (packageId, key) => this.getConfig(packageId, key),
      setConfig: (packageId, key, value) => this.setConfig(packageId, key, value),
      deleteConfig: (packageId, key) => this.deleteConfig(packageId, key),
      listConfig: (packageId) => this.listConfig(packageId),
      getState: (packageId, actionId, key, opts) => this.getState(packageId, actionId, key, opts),
      setState: (packageId, actionId, key, value, opts) => this.setState(packageId, actionId, key, value, opts),
      deleteState: (packageId, actionId, key, opts) => this.deleteState(packageId, actionId, key, opts),
      listStateKeys: (packageId, actionId, opts) => this.listStateKeys(packageId, actionId, opts),
      clearState: (packageId, actionId, opts) => this.clearState(packageId, actionId, opts),
      listStateEntries: (packageId, options) => this.listStateEntries(packageId, options),
    };

    this.discovery = createDiscoveryPort(self);
    this.execution = createExecutionPort(self);
    this.runs = createRunsPort(self);
    this.events = createEventsPort(self);

    if (options.enableManagement !== false) {
      this.management = createManagementPort(self);
    }

  }

  /**
   * 静态工厂方法：创建并初始化 ActionDockHost 宿主容器。
   */
  public static async create(
    options: ActionDockHostOptions = {}
  ): Promise<ActionDockHost> {
    let createdHost: DefaultActionDockHost | undefined;
    try {
      createdHost = new DefaultActionDockHost(options, { fromFactory: true });
      await createdHost.ensureInitialized();
      return createdHost;
    } catch (err) {
      if (createdHost) {
        try {
          await createdHost.rollbackInitialization();
        } catch {
          // 忽略宿主回滚异常，确保抛出原始异常
        }
      }
      throw err;
    }
  }

  /**
   * 确保宿主容器已完成异步生命周期初始化。
   * 当通过 ActionDockHost.create() / createActionDockHost() 创建时在工厂阶段预先就绪；
   * 当直接通过 new DefaultActionDockHost() 构造时，在首次异步调用时惰性触发加载。
   */
  private async ensureInitialized(): Promise<void> {
    if (this.isInitialized) {
      return;
    }
    if (this.isClosed) {
      throw new ActionDockError(SERVICE_CLOSED, "ActionDockHost is closed");
    }
    if (!this.initPromise) {
      this.initPromise = this.performInitialization();
    }
    await this.initPromise;
  }

  private async performInitialization(): Promise<void> {
    try {
      // 当指定非内存 dataDir 且以持有者身份打开时获取排他目录锁，防止并发冲突；
      // 旁观 Host（recoverOrphans: false）不获取执行宿主的排他锁，也不创建数据目录
      if (
        this.options.dataDir &&
        !this.options.inMemory &&
        this.recoverOrphans &&
        !this.dataDirLock
      ) {
        this.dataDirLock = DataDirLock.acquire(this.options.dataDir, {
          hostSessionId: this.hostSessionId,
        });
      }

      // 阶段一：注册显式传入的 packages 列表（仅建立身份与路由，不打开资源）
      await this.projectLoader.registerExplicitPackages();

      // 阶段二：自动加载当前工程（若发现工程根目录且未显式禁用）
      if (this.options.autoLoadCurrentProject !== false) {
        await this.projectLoader.loadCurrentProject();
      }

      // 阶段二乙：展开并注册显式 projectDirs（单包或工作区多目录）
      if (this.options.projectDirs && this.options.projectDirs.length > 0) {
        await this.loadProjectDirsInternal(this.options.projectDirs);
      }

      // 阶段三：扫描已软链接的外部包并注册至 Host（仅建立身份与路由）
      if (this.options.scanLinkedPackages) {
        await this.projectLoader.registerLinkedPackages();
      }

      // 阶段三乙：加载启用的外部 MCP 上游虚拟包（mcp.<name>）
      if (this.shouldLoadUpstreams()) {
        await this.loadUpstreamsInternal();
      }

      // 图目录重建走异步委托收集（fs/promises），与初始化链路的非阻塞语义保持一致
      await this.registry.rebuildGraphAndCatalogAsync();

      // 阶段四：持有者身份在工厂返回前显式预热全部内部包的存储与运行记录恢复；
      // 旁观身份（recoverOrphans: false）跳过预热，首次持久化调用时才按需打开
      if (this.recoverOrphans) {
        await this.prewarmManagedRuntimes();
      }

      this.isInitialized = true;
    } catch (err) {
      this.initPromise = undefined;
      try {
        await this.rollbackInitialization();
      } catch {
        // 吞没回滚自身的副错误以确保向上抛出原始的初始化异常
      }
      throw err;
    }
  }

  /**
   * 持有者预热：等待内部创建的全部包完成存储准备（含运行记录恢复），
   * 并打开共享全局存储。预热的是存储，不是执行服务、进程接口或业务模块；
   * 任一包准备失败按既有初始化失败时机整体回滚。
   * 外部注入的 Runtime 保持既有生命周期约定，不在此预热。
   */
  private async prewarmManagedRuntimes(): Promise<void> {
    const managed = this.registry.listRuntimes().filter(
      (rt) => rt instanceof DefaultPackageRuntime
    ) as DefaultPackageRuntime[];
    if (managed.length === 0) {
      return;
    }
    await Promise.all(managed.map((rt) => rt.prepareResources()));
    // 持有者在返回前打开共享全局存储，保留对全局库存储错误的提前发现能力
    this.getGlobalStorage();
  }

  /** 关闭外部调用目标运行时与平台调用目标端口（清理结果由资源善后统一归集）。 */
  private async closeInvocationTargets(extras: PackageRuntime[]): Promise<unknown[]> {
    const results = await Promise.allSettled(extras.map((runtime) => runtime.close()));
    const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    try {
      await this.options.platform?.invocationTargets?.close?.();
    } catch (error) {
      errors.push(error);
    }
    return errors;
  }

  /**
   * 资源善后单一事实源：关闭全部 Runtime、调用目标、远程执行器、
   * 全局存储与数据目录锁，并清理身份路由表。close 与 rollbackInitialization 共用。
   */
  private async teardownResources(options?: { timeoutMs?: number; graceMs?: number }): Promise<void> {
    // 单次清理注册表：获取待关闭集合后立即清空登记，防止清理期间新装配残留
    const { extraRuntimes, allRuntimes } = this.registry.drainForTeardown();
    this.managedUpstreamPackageIds.clear();
    this.managedUpstreamConfigDigests.clear();
    this.managedUpstreamRuntimeDigests.clear();
    await Promise.all(
      allRuntimes.map(async (runtime) => {
        try {
          await runtime.close(options);
        } catch {
          // 忽略 Runtime 关闭异常，确保全部安全释放
        }
      })
    );
    if (this.options.workerExecutor && this.workerManagedPackageIds.size > 0) {
      const workerPkgIds = Array.from(this.workerManagedPackageIds);
      this.workerManagedPackageIds.clear();
      await Promise.allSettled(
        workerPkgIds.map((pkgId) =>
          this.options.workerExecutor!.removePackage(pkgId, { graceMs: options?.graceMs })
        )
      );
    }
    const invocationCloseErrors = await this.closeInvocationTargets(extraRuntimes);
    await this.remoteInvoker.close();

    try {
      this.globalStorage?.close();
    } catch {
      // 忽略全局存储关闭异常
    }
    this.globalStorage = undefined;

    try {
      this.dataDirLock?.release();
    } catch {
      // 忽略目录排他锁释放异常
    }
    this.dataDirLock = undefined;
    if (invocationCloseErrors.length) throw new AggregateError(invocationCloseErrors, "Invocation target cleanup failed");
  }

  /**
   * 异步安全回滚初始化失败时所占用的资源。
   */
  public async rollbackInitialization(): Promise<void> {
    this.isInitialized = false;
    this.initPromise = undefined;
    await this.teardownResources();
    this.isClosed = true;
  }

  /**
   * 统一装配宿主级参数创建包运行时（单一事实源：注册显式包/工程闭包/链接包三路共用）。
   * 只接收各调用点的差异项，宿主级公共参数在此统一合并。
   */
  private createHostRuntime(args: {
    packageRoot: string;
    projectConfig?: any;
    identity?: PackageIdentity;
    platform?: unknown;
    inMemory?: boolean;
    customHome?: string;
    dataDir?: string;
    clock?: unknown;
    process?: unknown;
    logger?: any;
    overrides?: Record<string, unknown>;
  }): DefaultPackageRuntime {
    const overrides = args.overrides || {};
    let resolvedProjectConfig = args.projectConfig ?? (overrides as any).projectConfig;
    let resolvedIdentity = args.identity ?? (overrides as any).identity;
    let workerActionResolver: LocalActionResolver | undefined;

    const workerExecutor = this.options.workerExecutor;
    const isDiskLocalPackage =
      Boolean(workerExecutor) &&
      Boolean(args.packageRoot) &&
      !hasProgrammaticActions((overrides as any).actions) &&
      !(overrides as any).actionResolver;

    if (isDiskLocalPackage && workerExecutor) {
      if (!resolvedProjectConfig && existsSync(join(args.packageRoot, "actiondock.json"))) {
        resolvedProjectConfig = loadProjectConfig(args.packageRoot);
      }
      if (resolvedProjectConfig?.id) {
        const pkgId: string = resolvedProjectConfig.id;
        resolvedIdentity =
          resolvedIdentity ||
          createPackageIdentity({
            id: pkgId,
            instanceId:
              (overrides as any).packageInstanceId || (resolvedProjectConfig as any).packageInstanceId,
            generation:
              (overrides as any).generationId || (resolvedProjectConfig as any).generationId,
          });
        const existingGen = workerExecutor.getGeneration(pkgId);
        if (
          !existingGen ||
          existingGen.packageRoot !== args.packageRoot ||
          existingGen.generationId !== resolvedIdentity.generation
        ) {
          const generation = new WorkerGenerationRunner({
            packageId: pkgId,
            packageRoot: args.packageRoot,
            generationId: resolvedIdentity.generation,
            projectConfig: resolvedProjectConfig,
          });
          workerExecutor.commitGeneration(generation);
        }
        this.workerManagedPackageIds.add(pkgId);
        const workerLoader = workerExecutor.createLocalActionLoader(pkgId);
        workerActionResolver = async (actionId: string) => {
          const loaded = await workerLoader(pkgId, actionId);
          if (loaded.action) {
            return loaded.action;
          }
          if (loaded.resolveError && loaded.resolveError.code !== ACTION_NOT_FOUND) {
            throw new ActionDockError(
              loaded.resolveError.code as ErrorCode,
              loaded.resolveError.message,
              loaded.resolveError.details,
              undefined,
              loaded.resolveError.hint
            );
          }
          return undefined;
        };
      }
    }

    return new DefaultPackageRuntime({
      packageRoot: args.packageRoot,
      projectConfig: resolvedProjectConfig,
      identity: resolvedIdentity,
      hostSessionId: this.hostSessionId,
      globalStorageProvider: () => this.getGlobalStorage(),
      platform: args.platform as any,
      inMemory: args.inMemory,
      customHome: args.customHome,
      dataDir: args.dataDir,
      clock: args.clock as any,
      process: args.process as any,
      logger: args.logger,
      eventSink: this.eventSink,
      maxCallDepth: this.maxCallDepth,
      maxSubRuns: this.maxSubRuns,
      recoverOrphans: this.recoverOrphans,
      ...overrides,
      ...(resolvedProjectConfig ? { projectConfig: resolvedProjectConfig } : {}),
      ...(resolvedIdentity ? { identity: resolvedIdentity } : {}),
      ...(workerActionResolver ? { actionResolver: workerActionResolver } : {}),
    } as any);
  }

  private shouldLoadUpstreams(): boolean {
    if (this.options.loadUpstreams !== undefined) {
      return this.options.loadUpstreams;
    }
    return Boolean(this.options.upstreamConnector);
  }

  private buildUpstreamRuntimeOptions() {
    return {
      hostSessionId: this.hostSessionId,
      globalStorageProvider: () => this.getGlobalStorage(),
      platform: this.options.platform,
      inMemory: this.options.inMemory,
      clock: this.options.clock,
      process: this.options.process,
      logger: this.options.logger,
      eventSink: this.eventSink,
      maxCallDepth: this.maxCallDepth,
      maxSubRuns: this.maxSubRuns,
      recoverOrphans: this.recoverOrphans,
    };
  }

  private async loadProjectDirsInternal(dirs: readonly string[]): Promise<void> {
    const existingPackagePaths = new Map<string, string>();
    for (const rt of this.registry.listRuntimes()) {
      existingPackagePaths.set(rt.packageId, rt.packageRoot || `<runtime:${rt.packageId}>`);
    }

    const result = await resolveDirectoryPackagesAsync(dirs, {
      onConflict: "throw",
      existingPackagePaths,
      clock: this.options.clock,
    });

    for (const diag of result.diagnostics) {
      const key = diag.packageId || diag.path;
      this.failedLinkedPackages.set(key, { path: diag.path, error: diag.message });
      this.options.logger?.warn?.(
        `[Host] Failed to load package from projectDirs '${diag.path}': ${diag.message}`
      );
    }

    for (const pkg of result.packages) {
      if (this.registry.hasRuntime(pkg.packageId)) {
        continue;
      }
      const runtime = this.createHostRuntime({
        packageRoot: pkg.packageRoot,
        projectConfig: pkg.projectConfig,
        platform: this.options.platform,
        inMemory: this.options.inMemory,
        customHome: this.options.customHome,
        dataDir: this.options.dataDir,
        clock: this.options.clock,
        process: this.options.process,
        logger: this.options.logger,
      });
      await this.registerRuntimeInternalAsync(runtime, true);
    }
  }

  private computeUpstreamRuntimeDigest(
    config: unknown,
    runtime: DefaultPackageRuntime,
    hasSnapshot: boolean
  ): string {
    return computeDigest({
      config,
      projectConfig: runtime.projectConfig,
      hasSnapshot,
    });
  }

  private async loadUpstreamsInternal(): Promise<void> {
    const existingPackages = new Map<string, string>();
    for (const rt of this.registry.listRuntimes()) {
      existingPackages.set(rt.packageId, rt.packageRoot || `<runtime:${rt.packageId}>`);
    }

    const loaded = loadUpstreamPackageRuntimes({
      customHome: this.options.customHome,
      dataDir: this.options.dataDir,
      connector: this.options.upstreamConnector,
      existingPackages,
      runtimeOptions: this.buildUpstreamRuntimeOptions(),
    });

    const entryByPkgId = new Map(loaded.entries.map((entry) => [entry.packageId, entry]));
    const missingSnapshotSet = new Set(loaded.missingSnapshots);

    for (const runtime of loaded.runtimes) {
      await this.registerRuntimeInternalAsync(runtime, true);
      this.managedUpstreamPackageIds.add(runtime.packageId);
      const entry = entryByPkgId.get(runtime.packageId);
      if (entry) {
        this.managedUpstreamConfigDigests.set(runtime.packageId, computeDigest(entry.config));
        this.managedUpstreamRuntimeDigests.set(
          runtime.packageId,
          this.computeUpstreamRuntimeDigest(entry.config, runtime, !missingSnapshotSet.has(entry.name))
        );
      }
    }
  }

  /**
   * 阶段函数：注册显式传入的 packages 列表（PackageRuntimeOptions 配置或包目录物理路径）。
   * 初始化链路专用：绑定文件读取走 fs/promises，不阻塞事件循环。
   */
  /**
   * 阶段函数：自动加载当前工程并注册依赖闭包内的全部包。
   *
   * 失败语义区分场景：
   * - 显式传入 projectRoot 时，任何解析失败（损坏 actiondock.json、文件系统错误等）
   *   必须向上抛出，由调用方感知，严禁吞没；
   * - 自动探测场景（未传 projectRoot，由 findProjectRoot 发现）失败时记录实例诊断
   *   failedAutoLoad 并在创建时输出单行告警，保持宿主其余能力可用但绝不无声。
   */
  /**
   * 阶段函数：扫描全局注册表中已软链接的外部包并注册至 Host。
   * 初始化链路专用：注册表读取走 loadRegistryAsync，路径探测走 fs/promises，
   * 全链路无同步磁盘 IO，不阻塞事件循环。
   * 加载失败的链接包记录至 failedLinkedPackages 诊断并在调阅时透传精准失败原因。
   */
  /**
   * 阶段函数：解析子调用目标（裸引用消歧、绑定覆盖、远程绑定三路装配）。
   * 返回规范化目标标识、目标运行时（本地路径）、远程配置与可见性上下文。
   */
  /**
   * 阶段函数：跨包 uses 依赖声明校验（统一委托 InvocationPolicy 单一事实源）。
   */
  /**
   * 阶段函数：调用深度、环路死锁与子运行配额三重校验（统一委托 InvocationPolicy）。
   * 返回环路检测给出的下一个调用栈键。
   */
  /**
   * 构造应用专属动作调用委托器。
   * 铁律 2：跨包调用改走 ActionInvoker 回到 Host 执行主链，经由唯一的 InvocationPolicy 授权后调用目标 Package 的 ExecutionService。
   * 主闭包仅保留阶段编排与本地/远程双路径分发。
   */
  private createActionInvoker(
    callerRuntime: PackageRuntime
  ): ActionInvoker {
    return async (
      childAction: ActionRef | string,
      childInput: unknown,
      context: InvocationContext,
      options?: ActionInvokeOptions
    ): Promise<unknown> => {
      if (this.isClosed) throw new ActionDockError(SERVICE_CLOSED, "ActionDockHost is closed");
      if (context.signal.aborted) throw new ActionDockError(ACTION_CANCELLED, "Caller invocation is cancelled");

      const resolved = this.authorizer.resolveTarget({
        callerRuntime,
        childAction,
        context,
        options,
        graph: this.registry.currentGraph,
        catalog: this.registry.currentCatalog,
      });
      const { targetPackageId, targetActionId, targetRuntime, targetScope, isRemote, remoteProfile, requiresExplicitUses } = resolved;

      const isLogicalSamePackage = targetPackageId === callerRuntime.packageId;
      const isPhysicalSameRuntime = Boolean(targetRuntime && targetRuntime === callerRuntime);

      // 跨包 uses 依赖声明校验
      await this.authorizer.authorizeUsesDeclaration({
        callerRuntime,
        context,
        targetPackageId,
        targetActionId,
        requiresExplicitUses,
        isLogicalSamePackage,
      });

      const rootRunId = context.rootRunId;
      const callKey = this.authorizer.authorizeCallChainAndAcquireQuota({
        callerRuntime,
        context,
        targetPackageId,
        targetActionId,
        targetScope,
      });

      try {
        const nextCallStack = [...context.callStack, callKey];
        if (isRemote) {
          const candidate = this.registry.currentCatalog.find({ packageId: targetPackageId, actionId: targetActionId })[0];
          return await this.remoteInvoker.invoke(
            this.registry.remoteTargetOf(remoteProfile!)!,
            { packageId: targetPackageId, actionId: targetActionId },
            childInput,
            { ...context, callStack: nextCallStack },
            { binding: options?.binding ?? "default", profile: remoteProfile! },
            candidate?.contract
          );
        }
        const targetOwner = context.owner
          ? {
              tenantId: context.owner.tenantId,
              principalId: context.owner.principalId,
              packageInstanceId: isPhysicalSameRuntime
                ? (context.owner.packageInstanceId || callerRuntime.identity.instanceId)
                : targetRuntime!.identity.instanceId,
              generationId: isPhysicalSameRuntime
                ? (context.owner.generationId || callerRuntime.identity.generation)
                : targetRuntime!.identity.generation,
            }
          : undefined;

        const subInvocationContext: InvocationContext = {
          runId: context.runId,
          rootRunId: context.rootRunId,
          parentRunId: context.parentRunId,
          caller: context.caller,
          callStack: nextCallStack,
          targetScope,
          package: targetRuntime!.identity,
          signal: context.signal,
          timeoutMs: context.timeoutMs,
          config: context.config,
          requestId: context.requestId,
          tenantId: context.tenantId,
          principalId: context.principalId,
          hostSessionId: context.hostSessionId || this.hostSessionId,
          maxCallDepth: context.maxCallDepth ?? this.maxCallDepth,
          logger: context.logger,
          progress: context.progress,
          process: context.process,
          owner: targetOwner,
          origin: context.origin,
        };

        const ticket = await this.dispatchLocalInvocation(
          targetRuntime!,
          targetActionId,
          childInput,
          subInvocationContext
        );
        if (!ticket.result) {
          throw new ActionDockError(EXECUTION_FAILED, `Execution ticket for run '${ticket.runId}' has no result Promise`);
        }
        const result = await ticket.result;
        if (!result.ok) {
          throw new ActionDockError(result.error.code as ErrorCode, result.error.message, result.error.details);
        }
        return result.data;
      } finally {
        this.policy.releaseSubRun(rootRunId);
      }
    };
  }

  getRuntime(packageId: string): PackageRuntime | undefined {
    return this.registry.getRuntime(packageId);
  }

  /**
   * 兼容访问器：公开包标识集合（委托注册表测试钩子；内部诊断与契约测试的既有访问面）。
   * 读写均直接作用于注册表持有的集合，保持单一事实源。
   */
  private get hostPublicPackageIds(): Set<string> {
    return this.registry.hostPublicPackageIdsForTest();
  }

  private set hostPublicPackageIds(value: Set<string>) {
    this.registry.replaceHostPublicPackageIdsForTest(value);
  }

  /** 兼容入口：重建包依赖图与动作目录（委托注册表单一事实源）。 */
  private rebuildGraphAndCatalog(): void {
    this.registry.rebuildGraphAndCatalog();
  }

  listRuntimes(): PackageRuntime[] {
    return this.registry.listRuntimes();
  }

  /** 异步注册：初始化链路专用，绑定文件走 fs/promises 读取不阻塞事件循环。 */
  private async registerRuntimeInternalAsync(runtime: PackageRuntime, isPublic: boolean): Promise<void> {
    const explicitBindings = this.options.actionBindings;
    const bindings = explicitBindings && Object.hasOwn(explicitBindings, runtime.packageId)
      ? validateActionBindings(explicitBindings[runtime.packageId])
      : runtime.packageRoot ? await loadActionBindingsAsync(runtime.packageRoot) : validateActionBindings({});
    await this.registry.registerWithBindingsAsync(runtime, isPublic, bindings);
  }

  registerRuntime(runtime: PackageRuntime): void {
    // 同步公共端口：绑定文件走同步读取（与异步初始化链路共用注册单一事实源）
    const explicitBindings = this.options.actionBindings;
    const bindings = explicitBindings && Object.hasOwn(explicitBindings, runtime.packageId)
      ? validateActionBindings(explicitBindings[runtime.packageId])
      : runtime.packageRoot ? loadActionBindings(runtime.packageRoot) : validateActionBindings({});
    this.registry.registerWithBindings(runtime, true, bindings);
  }

  async registerRuntimeAsync(runtime: PackageRuntime): Promise<void> {
    // 异步公共端口：复用异步注册链，绑定文件读取与图重建走异步 IO 不阻塞事件循环
    await this.registerRuntimeInternalAsync(runtime, true);
  }

  /**
   * 原子替换或注册指定包的运行时并异步重建包依赖图与动作目录。
   * 返回被替换的旧运行时实例供调用方排水关闭。
   */
  async replaceRuntimeAsync(
    packageId: string,
    nextRuntime: PackageRuntime,
    isPublic = true,
    bindings?: ActionBindings
  ): Promise<PackageRuntime | undefined> {
    await this.ensureInitialized();
    if (this.isClosed) {
      throw new ActionDockError(SERVICE_CLOSED, "ActionDockHost is closed");
    }
    const explicitBindings = this.options.actionBindings;
    const resolvedBindings =
      bindings !== undefined
        ? validateActionBindings(bindings)
        : explicitBindings && Object.hasOwn(explicitBindings, packageId)
        ? validateActionBindings(explicitBindings[packageId])
        : nextRuntime.packageRoot
        ? await loadActionBindingsAsync(nextRuntime.packageRoot)
        : validateActionBindings({});
    return this.registry.replaceRuntimeAsync(packageId, nextRuntime, isPublic, resolvedBindings);
  }

  /**
   * 原子注销指定包的运行时并异步重建包依赖图与动作目录。
   * 返回被卸载的运行时实例供调用方排水关闭。
   */
  async unregisterRuntimeAsync(packageId: string): Promise<PackageRuntime | undefined> {
    await this.ensureInitialized();
    if (this.isClosed) {
      throw new ActionDockError(SERVICE_CLOSED, "ActionDockHost is closed");
    }
    const removed = await this.registry.unregisterRuntimeAsync(packageId);
    if (removed) {
      this.managedUpstreamPackageIds.delete(packageId);
      this.managedUpstreamConfigDigests.delete(packageId);
      this.managedUpstreamRuntimeDigests.delete(packageId);
    }
    return removed;
  }

  /**
   * 热重载 ~/.actiondock/upstreams.json 与工具快照对应的全部 mcp.* 虚拟包运行时，
   * 原子更新注册表与包图/动作目录，并对移除或配置变更的上游驱逐旧连接。
   * 串行排队执行并跳过配置与快照均未变化的运行时，防止重复热重载中断在途调用。
   */
  async reloadUpstreamsAsync(): Promise<ReloadUpstreamsResult> {
    const run = () => this.reloadUpstreamsInternalAsync();
    const next = this.upstreamReloadTail.then(run, run);
    this.upstreamReloadTail = next.catch(() => undefined);
    return next;
  }

  private async reloadUpstreamsInternalAsync(): Promise<ReloadUpstreamsResult> {
    await this.ensureInitialized();
    if (this.isClosed) {
      throw new ActionDockError(SERVICE_CLOSED, "ActionDockHost is closed");
    }

    const existingNonUpstreamPackages = new Map<string, string>();
    for (const rt of this.registry.listRuntimes()) {
      if (this.managedUpstreamPackageIds.has(rt.packageId)) {
        continue;
      }
      existingNonUpstreamPackages.set(rt.packageId, rt.packageRoot || `<runtime:${rt.packageId}>`);
    }

    const loaded = loadUpstreamPackageRuntimes({
      customHome: this.options.customHome,
      dataDir: this.options.dataDir,
      connector: this.options.upstreamConnector,
      existingPackages: existingNonUpstreamPackages,
      runtimeOptions: this.buildUpstreamRuntimeOptions(),
    });

    const nextById = new Map<string, DefaultPackageRuntime>();
    for (const rt of loaded.runtimes) {
      nextById.set(rt.packageId, rt);
    }
    const entryByPkgId = new Map(loaded.entries.map((entry) => [entry.packageId, entry]));
    const missingSnapshotSet = new Set(loaded.missingSnapshots);

    const added: string[] = [];
    const reloaded: string[] = [];
    const removed: string[] = [];

    // 1. 注销已移除或已停用的上游虚拟包
    for (const prevPkgId of Array.from(this.managedUpstreamPackageIds)) {
      if (nextById.has(prevPkgId)) {
        continue;
      }
      const oldRuntime = await this.registry.unregisterRuntimeAsync(prevPkgId);
      this.managedUpstreamPackageIds.delete(prevPkgId);
      this.managedUpstreamConfigDigests.delete(prevPkgId);
      this.managedUpstreamRuntimeDigests.delete(prevPkgId);
      removed.push(prevPkgId);

      if (oldRuntime) {
        void oldRuntime.close({ graceMs: 30_000, drain: true }).catch(() => {});
      }
      const upstreamName = parseUpstreamNameFromPackageId(prevPkgId);
      if (upstreamName && this.options.upstreamConnector?.evict) {
        try {
          await this.options.upstreamConnector.evict(upstreamName);
        } catch {
          // 驱逐旧连接异常不阻断上游重载流程
        }
      }
    }

    // 2. 新增或原子替换已启用的上游虚拟包（未变化者跳过替换以保护在途调用）
    const explicitBindings = this.options.actionBindings;
    for (const [pkgId, nextRuntime] of nextById) {
      const wasManaged = this.managedUpstreamPackageIds.has(pkgId);
      const entry = entryByPkgId.get(pkgId);
      const nextConfigDigest = entry ? computeDigest(entry.config) : undefined;
      const nextRuntimeDigest = entry
        ? this.computeUpstreamRuntimeDigest(entry.config, nextRuntime, !missingSnapshotSet.has(entry.name))
        : undefined;
      const prevRuntimeDigest = this.managedUpstreamRuntimeDigests.get(pkgId);

      if (
        wasManaged &&
        nextRuntimeDigest !== undefined &&
        prevRuntimeDigest === nextRuntimeDigest
      ) {
        void nextRuntime.close().catch(() => {});
        continue;
      }

      const bindings =
        explicitBindings && Object.hasOwn(explicitBindings, pkgId)
          ? validateActionBindings(explicitBindings[pkgId])
          : validateActionBindings({});

      const previousRuntime = await this.registry.replaceRuntimeAsync(pkgId, nextRuntime, true, bindings);
      this.managedUpstreamPackageIds.add(pkgId);

      const prevConfigDigest = this.managedUpstreamConfigDigests.get(pkgId);
      if (nextConfigDigest !== undefined) {
        this.managedUpstreamConfigDigests.set(pkgId, nextConfigDigest);
      }
      if (nextRuntimeDigest !== undefined) {
        this.managedUpstreamRuntimeDigests.set(pkgId, nextRuntimeDigest);
      }

      if (wasManaged) {
        reloaded.push(pkgId);
        if (previousRuntime && previousRuntime !== nextRuntime) {
          void previousRuntime.close({ graceMs: 30_000, drain: true }).catch(() => {});
        }
        if (
          entry &&
          prevConfigDigest !== undefined &&
          prevConfigDigest !== nextConfigDigest &&
          this.options.upstreamConnector?.evict
        ) {
          try {
            await this.options.upstreamConnector.evict(entry.name);
          } catch {
            // 驱逐旧连接异常不阻断上游重载流程
          }
        }
      } else {
        added.push(pkgId);
      }
    }

    const changedPackageIds = [...added, ...reloaded, ...removed];
    return {
      added,
      reloaded,
      removed,
      missingSnapshots: loaded.missingSnapshots,
      tools: changedPackageIds.length > 0,
      resources: false,
      prompts: false,
      packageIds: changedPackageIds,
    };
  }

  async info(): Promise<PackageInfo[]> {
    await this.ensureInitialized();
    return collectPackageInfos(this.listRuntimes());
  }

  async listActions(options?: ListActionsOptions): Promise<ActionSummary[]> {
    await this.ensureInitialized();
    // 外层完成可见性筛选与跨包限定名改写后，统一委托共享过滤函数完成检索
    const results: ActionSummary[] = [];
    const runtimes = this.listRuntimes();
    for (const runtime of runtimes) {
      const runtimeSummaries = await runtime.listActions();
      for (const item of runtimeSummaries) {
        if (!isRootCallVisible(runtime.packageId, item.id, this.registry.visibility().hostPublicPackageIds, this.registry.currentGraph)) {
          continue;
        }
        const qualifiedId =
          runtimes.length > 1 && !item.id.includes("/")
            ? `${runtime.packageId}/${item.id}`
            : item.id;
        results.push({
          ...item,
          id: qualifiedId,
          packageId: runtime.packageId,
        });
      }
    }
    return applyActionSummaryFilters(results, options);
  }

  async describeAction(ref: ActionRef | string): Promise<ActionSpec> {
    await this.ensureInitialized();
    return describeActionAcrossRuntimes(
      ref,
      this.listRuntimes(),
      this.registry.visibility(),
      this.failedLinkedPackages,
      this.registry.currentCatalog,
      this.registry.currentGraph
    );
  }

  async listPlaybooks(options?: { intent?: string; package?: string }): Promise<PlaybookSummary[]> {
    await this.ensureInitialized();
    let pbs = await listVisiblePlaybooks(this.listRuntimes(), this.registry.visibility());
    if (options?.package) {
      pbs = pbs.filter((p) => p.packageId === options.package);
    }
    if (options?.intent) {
      pbs = filterByIntent(
        pbs,
        options.intent,
        [(p) => p.id, (p) => p.description || "", (p) => p.packageId || "", (p) => (p.actions || []).join(" ")],
        false
      );
    }
    return pbs;
  }

  async describePlaybook(id: string): Promise<PlaybookSpec> {
    await this.ensureInitialized();
    return describeVisiblePlaybook(this.listRuntimes(), id, this.registry.visibility());
  }

  async runAction(
    ref: ActionRef | string,
    input: JsonValue,
    options: RunOptions = {}
  ): Promise<ExecutionResult> {
    const origin = snapshotRunOrigin(options.origin);
    const effectiveOptions = { ...options, origin };
    await this.ensureInitialized();
    const ticket = await this.startAction(ref, input, effectiveOptions);
    if (!ticket.result) {
      throw new ActionDockError(EXECUTION_FAILED, `Execution ticket for run '${ticket.runId}' has no result Promise`);
    }
    return ticket.result;
  }

  async startAction(
    ref: ActionRef | string,
    input: JsonValue,
    options: RunOptions = {}
  ): Promise<ExecutionTicket> {
    const origin = snapshotRunOrigin(options.origin);
    const effectiveOptions = { ...options, origin };
    await this.ensureInitialized();
    if (this.isClosed) {
      throw new ActionDockError(SERVICE_CLOSED, "ActionDockHost is closed: new tasks rejected");
    }

    // - 统一基于纯领域 resolveAction 解析目标包与 Action 动作标识
    let resolved: ResolvedAction;
    try {
      resolved = resolveAction(ref, {
        graph: this.registry.currentGraph,
        catalog: this.registry.currentCatalog,
      });
    } catch (err: any) {
      const runId = randomUUID();
      let code = err.code || ACTION_NOT_FOUND;
      let message = err.message || String(err);
      if (code === PACKAGE_NOT_FOUND) {
        code = PACKAGE_NOT_FOUND;
        const parsed = parseRefLoose(ref);
        if (parsed.packageId) {
          message = packageNotFoundMessage(parsed.packageId, this.failedLinkedPackages);
        }
      } else if (code === INVALID_ACTION_REF && err.details?.alias === "AMBIGUOUS_ACTION_REF") {
        return {
          runId,
          status: "failed",
          result: Promise.resolve({
            ok: false,
            runId,
            error: buildRuntimeError(INVALID_ACTION_REF, message, err.details),
          }),
        };
      }
      return {
        runId,
        status: "failed",
        result: Promise.resolve({
          ok: false,
          runId,
          error: buildRuntimeError(code, message),
        }),
      };
    }

    const targetPackageId = resolved.package.id;
    const targetActionId = resolved.ref.actionId;
    const targetRuntime = this.getRuntime(targetPackageId);

    if (!targetRuntime) {
      const runId = randomUUID();
      const error: RuntimeError = buildRuntimeError(
        PACKAGE_NOT_FOUND,
        packageNotFoundMessage(targetPackageId, this.failedLinkedPackages)
      );
      return {
        runId,
        status: "failed",
        result: Promise.resolve({ ok: false, runId, error }),
      };
    }

    // 根调用可见性鉴权（统一委托 InvocationPolicy 单一事实源断言）
    try {
      this.policy.assertRootVisibility(resolved, this.registry.visibility());
    } catch (err: any) {
      const runId = randomUUID();
      return {
        runId,
        status: "failed",
        result: Promise.resolve({
          ok: false,
          runId,
          error: buildRuntimeError(err.code || UNDECLARED_ACTION_DEPENDENCY, err.message, err.details),
        }),
      };
    }

    // 在边界安全组装受信任的根调用上下文（纯 Root Call，无父级血缘）
    const rootKey = `${targetPackageId}/${targetActionId}`;
    const rootContext = createRootInvocationContext({
      targetPackage: targetRuntime.identity,
      callStack: [rootKey],
      signal: effectiveOptions.signal,
      timeoutMs: effectiveOptions.timeoutMs,
      config: effectiveOptions.config,
      requestId: effectiveOptions.requestId,
      hostSessionId: this.hostSessionId,
      maxCallDepth: this.maxCallDepth,
      process: this.options.process,
      origin: effectiveOptions.origin,
    });

    // 调度目标包执行服务（经由本地分发中枢统一准备与复核）
    return this.dispatchLocalInvocation(
      targetRuntime,
      targetActionId,
      input,
      rootContext
    );
  }

  /**
   * 私有本地 Action 调度中枢。
   * 统一处理本地已授权目标的准备（若已注入 prepareLocalPackage 且存在物理包根路径）、
   * 中断与关闭复核，并分发至目标 Runtime 的 startInvocation。
   */
  private async dispatchLocalInvocation(
    targetRuntime: PackageRuntime,
    targetActionId: string,
    input: unknown,
    context: InvocationContext
  ): Promise<ExecutionTicket> {
    if (this.isClosed) {
      return failTicket(context.runId, SERVICE_CLOSED, "ActionDockHost is closed: new tasks rejected", {
        package: targetRuntime.packageId,
        action: targetActionId,
        phase: "dispatch",
      });
    }

    const isRootCall = !context.caller;
    const initialTimeoutMs = context.initialTimeoutMs ?? (typeof context.timeoutMs === "number" && context.timeoutMs > 0 ? context.timeoutMs : undefined);
    const deadline = context.deadline ?? (initialTimeoutMs !== undefined ? Date.now() + initialTimeoutMs : undefined);

    if (context.signal.aborted) {
      const isTimeout = isActionTimeoutReason(context.signal.reason);
      return failTicket(
        context.runId,
        isTimeout ? ACTION_TIMEOUT : ACTION_CANCELLED,
        isTimeout
          ? `Action exceeded timeout of ${initialTimeoutMs ?? context.timeoutMs}ms`
          : "Action execution was cancelled before starting",
        { package: targetRuntime.packageId, action: targetActionId, phase: "dispatch" }
      );
    }

    let timeoutController: AbortController | undefined;
    let prepTimeoutTimer: NodeJS.Timeout | undefined;

    if (isRootCall && typeof context.timeoutMs === "number" && context.timeoutMs > 0) {
      timeoutController = new AbortController();
      const remaining = deadline ? Math.max(0, deadline - Date.now()) : context.timeoutMs;
      const timeoutReason = new ActionDockError(
        ACTION_TIMEOUT,
        `Action exceeded timeout of ${initialTimeoutMs ?? context.timeoutMs}ms`,
        { package: targetRuntime.packageId, action: targetActionId, phase: "preparation" }
      );
      if (remaining <= 0) {
        timeoutController.abort(timeoutReason);
      } else {
        prepTimeoutTimer = setTimeout(() => {
          timeoutController?.abort(timeoutReason);
        }, remaining);
      }
    }

    const signalSources: AbortSignal[] = [context.signal, this.closeController.signal];
    if (timeoutController) {
      signalSources.push(timeoutController.signal);
    }
    const mergedSignal = AbortSignal.any(signalSources);

    if (this.prepareLocalPackage && targetRuntime.packageRoot) {
      const prepPromise = Promise.resolve().then(() =>
        this.prepareLocalPackage!(
          {
            identity: targetRuntime.identity,
            packageRoot: targetRuntime.packageRoot!,
          },
          {
            signal: mergedSignal,
            rootRunId: context.rootRunId,
          }
        )
      );

      this.activePreparations.add(prepPromise);
      try {
        await prepPromise;
      } catch (err: any) {
        if (prepTimeoutTimer !== undefined) {
          clearTimeout(prepTimeoutTimer);
          prepTimeoutTimer = undefined;
        }

        const { code, message } = classifyPrepareError({
          err,
          initialTimeoutMs,
          fallbackTimeoutMs: context.timeoutMs,
          timeoutAborted: Boolean(timeoutController?.signal.aborted),
          externalCancelled: context.signal.aborted,
          externalCancelReason: context.signal.reason,
          hostClosed: this.closeController.signal.aborted,
        });

        const hint = err?.details?.hint ?? (err as any)?.hint;
        return failTicket(context.runId, code, message, {
          ...(err?.details || {}),
          package: targetRuntime.packageId,
          action: targetActionId,
          phase: "preparation",
          ...(hint ? { hint } : {}),
        });
      } finally {
        this.activePreparations.delete(prepPromise);
      }
    }

    if (prepTimeoutTimer !== undefined) {
      clearTimeout(prepTimeoutTimer);
      prepTimeoutTimer = undefined;
    }

    // 准备后再次复核取消与 Host 关闭状态
    if (this.isClosed || this.closeController.signal.aborted) {
      return failTicket(context.runId, SERVICE_CLOSED, "ActionDockHost is closed: new tasks rejected", {
        package: targetRuntime.packageId,
        action: targetActionId,
        phase: "post-preparation",
      });
    }

    if (context.signal.aborted) {
      const isTimeout = isActionTimeoutReason(context.signal.reason);
      return failTicket(
        context.runId,
        isTimeout ? ACTION_TIMEOUT : ACTION_CANCELLED,
        isTimeout
          ? `Action exceeded timeout of ${initialTimeoutMs ?? context.timeoutMs}ms`
          : "Action execution was cancelled after preparation",
        { package: targetRuntime.packageId, action: targetActionId, phase: "post-preparation" }
      );
    }

    const remainingBudget = deadline !== undefined
      ? Math.max(0, deadline - Date.now())
      : context.timeoutMs;
    if (deadline !== undefined && typeof remainingBudget === "number" && remainingBudget <= 0) {
      return failTicket(
        context.runId,
        ACTION_TIMEOUT,
        `Action exceeded timeout of ${initialTimeoutMs ?? context.timeoutMs}ms`,
        { package: targetRuntime.packageId, action: targetActionId, phase: "post-preparation" }
      );
    }

    const effectiveContext: InvocationContext = {
      ...context,
      signal: mergedSignal,
      initialTimeoutMs,
      deadline,
      timeoutMs: remainingBudget,
    };

    const ticket = await targetRuntime.startInvocation(
      targetActionId,
      input as JsonValue,
      effectiveContext
    );

    if (ticket.result) {
      ticket.result.finally(() => {
        if (prepTimeoutTimer !== undefined) {
          clearTimeout(prepTimeoutTimer);
        }
      });
    }

    return ticket;
  }

  async getRun(runId: string, signal?: AbortSignal): Promise<RunRecord | undefined> {
    return runQuery.getRun(this.runQueryTarget(), runId, signal);
  }

  async listRuns(query?: ListRunsOptions, signal?: AbortSignal): Promise<RunRecord[]> {
    return runQuery.listRuns(this.runQueryTarget(), query, signal);
  }

  async countRuns(query?: ListRunsOptions, signal?: AbortSignal): Promise<number> {
    return runQuery.countRuns(this.runQueryTarget(), query, signal);
  }

  async clearRuns(options?: {
    packageId?: string;
    actionId?: string;
    status?: string;
    olderThanMs?: number;
    keep?: number;
  }): Promise<number> {
    return runQuery.clearRuns(this.runQueryTarget(), options);
  }

  async cleanExpiredRuns(policy?: import("../storage/types").RunsRetentionPolicy): Promise<number> {
    return runQuery.cleanExpiredRuns(this.runQueryTarget(), policy);
  }

  async cancelRun(runId: string, reason?: string): Promise<CancelResult> {
    return runQuery.cancelRun(this.runQueryTarget(), runId, reason);
  }

  /** 构造运行记录聚合查询服务的宿主视图（桥接私有方法到服务函数） */
  private runQueryTarget(): runQuery.HostRunQueryTarget {
    return {
      ensureInitialized: () => this.ensureInitialized(),
      getRuntime: (packageId) => this.getRuntime(packageId),
      listRuntimes: () => this.listRuntimes(),
    };
  }

  private subscribeEvents(
    runId: string,
    options?: { after?: number | string; signal?: AbortSignal; maxQueueSize?: number }
  ): AsyncIterable<ExecutionEvent> {
    const self = this;
    // 事件订阅可异步解析包归属：逐包并发查询运行记录（公共端口，不新建执行服务），
    // 命中则使用该包事件源，全部未命中回退 Host 事件源
    return (async function* () {
      const runtimes = self.listRuntimes();
      const owner = await findRunOwnerRuntime(runtimes, runId);
      if (owner) {
        yield* owner.events(runId, options);
        return;
      }
      // Host 共享事件源作为统一回退（与执行服务装配使用同一 sink，完成事件不丢失）
      yield* self.eventSink.subscribe(runId, options);
    })();
  }

  private getGlobalStorage(): RuntimeStorage {
    if (!this.globalStorage) {
      const hasInMemoryPackage =
        this.options.packages?.some((item) => {
          if (typeof item === "string") return false;
          if (isPackageRuntime(item)) {
            return Boolean(item.inMemory || (item as any).options?.inMemory);
          }
          return Boolean(item.inMemory);
        }) ||
        this.registry.listRuntimes().some((rt) => Boolean(rt.inMemory || (rt as any).options?.inMemory));
      const inMemory = Boolean(this.options.inMemory || hasInMemoryPackage);
      // 旧版本全局库迁移的声明并集：取首次打开时已加载包的声明字典；
      // 后续 registerRuntime 带来的新声明属当前版本正常写入，不重跑历史迁移
      const configDeclarations = this.listRuntimes()
        .map((runtime) => runtime.projectConfig?.config)
        .filter((config): config is Record<string, ConfigItemDefinition> =>
          Boolean(config && Object.keys(config).length > 0));
      this.globalStorage =
        this.options.platform?.storage?.createGlobalStorage?.({
          dataDir: this.options.dataDir,
          customHome: this.options.customHome,
          ...(inMemory ? { inMemory: true } : {}),
          configDeclarations,
        }) ??
        createGlobalStorage({
          dataDir: this.options.dataDir,
          customHome: this.options.customHome,
          inMemory,
          configDeclarations,
        });
    }
    return this.globalStorage;
  }

  private findAllDeclaredConfigItems(key: string): ConfigItemDefinition[] {
    const items: ConfigItemDefinition[] = [];
    for (const runtime of this.listRuntimes()) {
      const decl = resolveConfigDeclaration(runtime.projectConfig?.config, key);
      if (decl?.item) {
        items.push(decl.item);
      }
    }
    return items;
  }

  private protectGlobalConfigView(view: ConfigValueView): ConfigValueView {
    if (view.source !== "global") return view;
    const items = this.findAllDeclaredConfigItems(view.key);
    if (items.length === 0) return view;
    // 外部注入的运行时可能持有独立全局库；只能加强它返回的安全值，不能换读 Host 的库。
    const merged = redactConfigValueForDeclarations(view.value, items);
    const safe = redactConfigValueAtPaths(merged.value, [...view.redactedPaths, ...merged.redactedPaths]);
    return { ...view, ...safe, secret: view.secret || merged.secret };
  }

  private resolveRuntime(packageId?: string): PackageRuntime | undefined {
    if (packageId) {
      return this.getRuntime(packageId);
    }
    const runtimes = this.listRuntimes();
    return runtimes.length === 1 ? runtimes[0] : undefined;
  }

  /**
   * 解析目标包运行时：未命中时抛出统一的包未找到错误。
   */
  private requireRuntime(packageId: string): PackageRuntime {
    const runtime = this.resolveRuntime(packageId);
    if (!runtime) {
      throw new ActionDockError(PACKAGE_NOT_FOUND, `Package '${packageId}' not found in host`);
    }
    return runtime;
  }

  async getConfig(packageId: string, key: string): Promise<ConfigValueView> {
    return configState.getConfig(this.configStateTarget(), packageId, key);
  }

  async setConfig(packageId: string, key: string, value: JsonValue): Promise<void> {
    return configState.setConfig(this.configStateTarget(), packageId, key, value);
  }

  async deleteConfig(packageId: string, key: string): Promise<boolean> {
    return configState.deleteConfig(this.configStateTarget(), packageId, key);
  }

  async listConfig(packageId: string): Promise<ConfigValueView[]> {
    return configState.listConfig(this.configStateTarget(), packageId);
  }

  async getState<T extends JsonValue = JsonValue>(
    packageId: string,
    actionId: string,
    key: string,
    options?: StateScopeOptions
  ): Promise<T | undefined> {
    return configState.getState<T>(this.configStateTarget(), packageId, actionId, key, options);
  }

  async setState<T extends JsonValue = JsonValue>(
    packageId: string,
    actionId: string,
    key: string,
    value: T,
    options?: StateScopeOptions
  ): Promise<void> {
    return configState.setState<T>(this.configStateTarget(), packageId, actionId, key, value, options);
  }

  async deleteState(
    packageId: string,
    actionId: string,
    key: string,
    options?: StateScopeOptions
  ): Promise<boolean> {
    return configState.deleteState(this.configStateTarget(), packageId, actionId, key, options);
  }

  async listStateKeys(
    packageId: string,
    actionId?: string,
    options?: StateScopeOptions
  ): Promise<string[]> {
    return configState.listStateKeys(this.configStateTarget(), packageId, actionId, options);
  }

  async clearState(
    packageId: string,
    actionId?: string,
    options?: StateScopeOptions
  ): Promise<number> {
    return configState.clearState(this.configStateTarget(), packageId, actionId, options);
  }

  async listStateEntries(
    packageId: string,
    options?: any
  ): Promise<StateEntry[]> {
    return configState.listStateEntries(this.configStateTarget(), packageId, options);
  }

  /** 构造配置与状态服务的宿主视图（桥接私有方法到服务函数） */
  private configStateTarget(): configState.HostConfigStateTarget {
    return {
      ensureInitialized: () => this.ensureInitialized(),
      getGlobalStorage: () => this.getGlobalStorage(),
      findAllDeclaredConfigItems: (key) => this.findAllDeclaredConfigItems(key),
      protectGlobalConfigView: (view) => this.protectGlobalConfigView(view),
      requireRuntime: (packageId) => this.requireRuntime(packageId),
      resolveRuntime: (packageId) => this.resolveRuntime(packageId),
    };
  }

  /**
   * 优雅关闭宿主容器。
   * 仅对内部创建的 Runtime 实例执行 close 并安全释放底层资源；
   * 外部传入借用的 Runtime 实例生命周期完全由调用方负责管理，Host 关闭时仅解绑引用并清理自身内部实例。
   */
  async close(options?: { timeoutMs?: number; graceMs?: number }): Promise<void> {
    if (this.closePromise) return this.closePromise;
    if (this.isClosed) return;

    this.closePromise = (async () => {
      this.isClosed = true;
      this.closeController.abort(new ActionDockError(SERVICE_CLOSED, "ActionDockHost is closing"));

      if (this.activePreparations.size > 0) {
        await Promise.allSettled(Array.from(this.activePreparations));
      }

      await this.teardownResources(options);
    })();

    return this.closePromise;
  }
}

/**
 * 工厂函数：创建并初始化 ActionDockHost 宿主容器。
 */
export async function createActionDockHost(
  options: ActionDockHostOptions = {}
): Promise<ActionDockHost> {
  return DefaultActionDockHost.create(options);
}
