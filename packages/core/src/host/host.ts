import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type {
  ActionInvokeOptions,
  ActionRef,
  ExecutionEvent,
  ExecutionResult,
  JsonValue,
  RunOrigin,
  RunRecord,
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
  SessionCallAuthorizer,
  SessionCallBinding,
  SessionCallScope,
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
import { managedPrincipal } from "../runtime/managed-identity";
import {
  ActionDockError,
  ACCESS_DENIED,
  ACTION_CANCELLED,
  ACTION_NOT_FOUND,
  ACTION_TIMEOUT,
  CAPABILITY_UNAVAILABLE,
  EXECUTION_FAILED,
  INVALID_ACTION_REF,
  INVALID_ARGUMENT,
  MANIFEST_INVALID,
  NOT_FOUND,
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
  parseActionRefLoose,
  resolveAction,
  type ResolvedAction,
} from "../catalog";
import {
  describeActionAcrossRuntimes,
  describeVisiblePlaybook,
  isRootCallVisible,
  listVisiblePlaybooks,
  packageNotFoundMessage,
} from "./routing";
import type {
  ActionDockHost,
  ActionDockHostOptions,
  HostEventsPort,
  HostSessionLeaseView,
  ReloadUpstreamsResult,
} from "./types";
import { HostRootRuns } from "./root-runs";
import { HostRuntimeRegistry } from "./runtime-registry";
import { HostProjectLoader, isPackageRuntime } from "./project-loader";
import { HostInvocationAuthorizer } from "./invocation-authorizer";
import { resolveDirectoryPackagesAsync } from "./packages-reloader";
import { loadUpstreamPackageRuntimes, parseUpstreamNameFromPackageId } from "../upstream";
import { loadProjectConfig } from "../project/loader";
import { computeDigest } from "../project/digest";
import { resolveExecutionPolicy } from "../project/manifest";
import type { EffectiveExecutionPolicy } from "../project/types";
import {
  createDiscoveryPort,
  createEventsPort,
  createExecutionPort,
  createManagementPort,
  createRunsPort,
} from "./ports";
import * as configState from "./config-state";
import * as runQuery from "./run-query";
import type {
  ConfigPort,
  ConfigValueView,
  DiscoveryPort,
  ExecutionPort,
  ListRunsOptions,
  RunsPort,
  StatePort,
  StateScopeOptions,
} from "../service/types";
import { createGlobalStorage, redactConfigValueAtPaths, redactConfigValueForDeclarations } from "../storage";
import type { RuntimeStorage, StateEntry } from "../storage/types";
import type { ConfigItemDefinition } from "../project/types";
import { filterByIntent } from "../utils/intent";
import { isActionTimeoutReason } from "../utils/timeout-reason";
import { scheduleDeadline } from "../utils/deadline-timer";
import { resolveConfigDeclaration } from "../project/config-declarations";

function hasProgrammaticActions(actions: unknown): boolean {
  if (!actions) return false;
  if (actions instanceof Map) return actions.size > 0;
  if (Array.isArray(actions)) return actions.length > 0;
  if (typeof actions === "object") return Object.keys(actions as Record<string, unknown>).length > 0;
  return false;
}

/** 根调用会话早拒绝的结论：无会话、按角色放行（续用附带已核对的租约视图）或拒绝票据。 */
type SessionCallResolution =
  | { kind: "none" }
  | { kind: "open"; principalId: string }
  | { kind: "use" | "close"; principalId: string; lease: HostSessionLeaseView }
  | { kind: "rejected"; ticket: ExecutionTicket };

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
      error: details !== undefined ? { code, message, details } : { code, message },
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
  /** 可信宿主能力开关：是否以持久宿主身份承载 required 动作（只由装配代码按真实生命周期注入） */
  public readonly persistentHost: boolean;
  /** 会话租约表能力与主体解析器：只由装配代码注入，不接受请求方自报 */
  private readonly sessionLeases?: ActionDockHostOptions["sessionLeases"];
  private readonly resolvePrincipal?: ActionDockHostOptions["resolvePrincipal"];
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
  private readonly rootRuns: HostRootRuns;
  private readonly maxActiveRunsPerPackage?: number;
  private readonly maxExecutionTimeMs?: number;
  private readonly prepareLocalPackage?: LocalPackagePreparer;
  private readonly closeController = new AbortController();
  private readonly activePreparations = new Set<Promise<void>>();
  private closePromise?: Promise<void>;
  private dataDirLock?: DataDirLock;
  private failedLinkedPackages = new Map<string, { path: string; error: string }>();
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

    for (const key of ["maxConcurrentRuns", "maxActiveRunsPerPackage", "maxExecutionTimeMs"] as const) {
      const value = options[key];
      if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
        throw new ActionDockError(INVALID_ARGUMENT, `${key} must be a positive safe integer`, { option: key });
      }
    }
    if (options.persistentHost !== undefined && typeof options.persistentHost !== "boolean") {
      throw new ActionDockError(INVALID_ARGUMENT, "persistentHost must be a boolean when provided", {
        option: "persistentHost",
      });
    }
    this.persistentHost = options.persistentHost === true;
    this.sessionLeases = options.sessionLeases;
    this.resolvePrincipal = options.resolvePrincipal;
    this.rootRuns = new HostRootRuns(options.maxConcurrentRuns, options.onActiveRunsChange);
    this.maxActiveRunsPerPackage = options.maxActiveRunsPerPackage;
    this.maxExecutionTimeMs = options.maxExecutionTimeMs;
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
      policy: this.policy,
      createInvoker: (runtime) => this.createActionInvoker(runtime),
    });
    this.projectLoader = new HostProjectLoader({
      hostOptions: options,
      registry: this.registry,
      createHostRuntime: (args) => this.createHostRuntime(args),
      registerRuntimeAsync: (runtime, isPublic) => this.registerRuntimeInternalAsync(runtime, isPublic),
      failedLinkedPackages: this.failedLinkedPackages,
      recoverOrphans: this.recoverOrphans,
      allowInstall: this.allowInstall,
    });
    this.authorizer = new HostInvocationAuthorizer({
      policy: this.policy,
      registry: this.registry,
      resolveInvocationTargetOverride: (actionRef, invokeOptions, context) =>
        options.platform?.invocationTargets?.resolve(actionRef, invokeOptions, context),
      failedLinkedPackages: this.failedLinkedPackages,
    });

    const ensureReady = () => this.ensureInitialized();
    this.discovery = createDiscoveryPort(this, ensureReady);
    this.execution = createExecutionPort(this, ensureReady);
    this.runs = createRunsPort(this, ensureReady, () => {
      if (
        this.listRuns === DefaultActionDockHost.prototype.listRuns &&
        this.countRuns === DefaultActionDockHost.prototype.countRuns
      ) {
        return this.runQueryTarget();
      }
      return undefined;
    });
    this.events = createEventsPort(ensureReady, (runId, opts) => this.subscribeEvents(runId, opts));

    if (options.enableManagement !== false) {
      this.management = createManagementPort(this, ensureReady);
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
      platform: (args.platform ?? this.options.platform) as any,
      inMemory: args.inMemory ?? this.options.inMemory,
      customHome: args.customHome ?? this.options.customHome,
      dataDir: args.dataDir ?? this.options.dataDir,
      clock: (args.clock ?? this.options.clock) as any,
      process: (args.process ?? this.options.process) as any,
      logger: args.logger ?? this.options.logger,
      eventSink: this.eventSink,
      maxCallDepth: this.maxCallDepth,
      maxSubRuns: this.maxSubRuns,
      recoverOrphans: this.recoverOrphans,
      ...overrides,
      ...(this.maxActiveRunsPerPackage !== undefined ? { maxActiveRuns: this.maxActiveRunsPerPackage } : {}),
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
      maxActiveRuns: this.maxActiveRunsPerPackage,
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
          initialTimeoutMs: context.initialTimeoutMs,
          deadline: context.deadline,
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
    return Promise.all(this.listRuntimes().map((runtime) => runtime.info()));
  }

  async listActions(options?: ListActionsOptions): Promise<ActionSummary[]> {
    await this.ensureInitialized();
    // 外层完成可见性筛选与跨包限定名改写后，统一委托共享过滤函数完成检索
    const results: ActionSummary[] = [];
    const runtimes = this.listRuntimes();
    for (const runtime of runtimes) {
      const runtimeSummaries = await runtime.listActions();
      const { hostPublicPackageIds, graph } = this.registry.visibility();
      for (const item of runtimeSummaries) {
        if (!isRootCallVisible(runtime.packageId, item.id, hostPublicPackageIds, graph)) {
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

  get activeRunsCount(): number {
    return this.rootRuns.size;
  }

  beginDrain(): Promise<void> {
    return this.rootRuns.beginDrain();
  }

  async runAction(
    ref: ActionRef | string,
    input: JsonValue,
    options: RunOptions = {}
  ): Promise<ExecutionResult> {
    const origin = snapshotRunOrigin(options.origin);
    const effectiveOptions = { ...options, origin };
    // A subclass may override startAction without going through the host's readiness gate.
    this.assertAcceptingRootRuns();
    await this.ensureInitialized();
    this.assertAcceptingRootRuns();
    const ticket = await this.startAction(ref, input, effectiveOptions);
    if (!ticket.result) {
      throw new ActionDockError(EXECUTION_FAILED, `Execution ticket for run '${ticket.runId}' has no result Promise`);
    }
    return ticket.result;
  }

  private assertAcceptingRootRuns(): void {
    if (this.isClosed) {
      throw new ActionDockError(SERVICE_CLOSED, "ActionDockHost is closed: new tasks rejected");
    }
    this.rootRuns.assertAccepting();
  }

  async startAction(
    ref: ActionRef | string,
    input: JsonValue,
    options: RunOptions = {}
  ): Promise<ExecutionTicket> {
    const origin = snapshotRunOrigin(options.origin);
    const effectiveOptions = { ...options, origin };
    this.assertAcceptingRootRuns();
    await this.ensureInitialized();
    this.assertAcceptingRootRuns();

    const timeoutMs = effectiveOptions.timeoutMs;
    const maxTimeoutMs = this.maxExecutionTimeMs;
    if (maxTimeoutMs !== undefined && timeoutMs !== undefined &&
        (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > maxTimeoutMs)) {
      throw new ActionDockError(INVALID_ARGUMENT, `timeoutMs must be a positive safe integer at most ${maxTimeoutMs}`, {
        option: "timeoutMs",
        limit: maxTimeoutMs,
      });
    }

    // - 统一基于纯领域 resolveAction 解析目标包与 Action 动作标识
    let resolved: ResolvedAction;
    try {
      resolved = resolveAction(ref, {
        graph: this.registry.currentGraph,
        catalog: this.registry.currentCatalog,
      });
    } catch (err: any) {
      const code = (err.code || ACTION_NOT_FOUND) as ErrorCode;
      let message = err.message || String(err);
      if (code === PACKAGE_NOT_FOUND) {
        const parsed = parseActionRefLoose(ref);
        if (parsed.packageId) {
          message = packageNotFoundMessage(parsed.packageId, this.failedLinkedPackages);
        }
      }
      const details =
        code === INVALID_ACTION_REF && err.details?.alias === "AMBIGUOUS_ACTION_REF"
          ? err.details
          : undefined;
      return failTicket(randomUUID(), code, message, details);
    }

    const targetPackageId = resolved.package.id;
    const targetActionId = resolved.ref.actionId;
    const targetRuntime = this.getRuntime(targetPackageId);

    if (!targetRuntime) {
      return failTicket(
        randomUUID(),
        PACKAGE_NOT_FOUND,
        packageNotFoundMessage(targetPackageId, this.failedLinkedPackages)
      );
    }

    // 根调用可见性鉴权（统一委托 InvocationPolicy 单一事实源断言）
    try {
      this.policy.assertRootVisibility(resolved, this.registry.visibility());
    } catch (err: any) {
      return failTicket(
        randomUUID(),
        err.code || UNDECLARED_ACTION_DEPENDENCY,
        err.message,
        err.details
      );
    }

    if (effectiveOptions.isAccessCurrent && !effectiveOptions.isAccessCurrent()) {
      return failTicket(randomUUID(), ACCESS_DENIED, "Managed execution access has changed");
    }

    // 会话运行路径在实际模块解析与延迟包初始化之前早拒绝：按真实主体、视图、角色与当前活动代次做无副作用校验
    const sessionCall = this.resolveSessionCall({
      sessionId: effectiveOptions.sessionId,
      targetRuntime,
      targetActionId,
      origin: effectiveOptions.origin,
    });
    if (sessionCall.kind === "rejected") {
      return sessionCall.ticket;
    }

    // 在边界安全组装受信任的根调用上下文（纯 Root Call，无父级血缘）
    const rootKey = `${targetPackageId}/${targetActionId}`;
    const rootContext = createRootInvocationContext({
      targetPackage: targetRuntime.identity,
      callStack: [rootKey],
      signal: effectiveOptions.signal,
      timeoutMs: timeoutMs ?? maxTimeoutMs,
      config: effectiveOptions.config,
      requestId: effectiveOptions.requestId,
      hostSessionId: this.hostSessionId,
      maxCallDepth: this.maxCallDepth,
      process: this.options.process,
      origin: effectiveOptions.origin,
      isAccessCurrent: effectiveOptions.isAccessCurrent,
      principalId: sessionCall.kind === "none" ? managedPrincipal(origin) : sessionCall.principalId,
      // 会话授权工厂只挂在根调用：执行服务在输入校验与幂等回放之后、确定运行身份时恰好调用一次
      ...(sessionCall.kind === "none"
        ? {}
        : {
            session: this.createSessionAuthorizer({
              operation: sessionCall.kind,
              sessionId: effectiveOptions.sessionId,
              viewName: effectiveOptions.origin?.viewName ?? "default",
              isAccessCurrent: effectiveOptions.isAccessCurrent,
            }),
          }),
    });

    // 调度目标包执行服务（经由本地分发中枢统一准备与复核）
    return this.rootRuns.start(() => this.dispatchLocalInvocation(
      targetRuntime,
      targetActionId,
      input,
      rootContext
    ));
  }

  /**
   * 为根调用装配会话授权工厂。
   * 工厂在执行服务确定实际 owner、runId 与取消信号后调用：use 与 close 先原子 beginUse 验明归属，
   * 再经租约表装配本次调用的 ctx.runtime；open 不带会话。close 以租约自身代次验明，允许关闭已退役代次上的会话。
   * 幂等指纹对 operation 与 sessionId 计算摘要，使同一 requestId 换会话不复用原运行。
   * 收尾先释放在用标记再结算：open 显式声明 operation 以补偿未交付进程，use 与 close 只释放在用。
   */
  private createSessionAuthorizer(args: {
    operation: "open" | "use" | "close";
    sessionId: string | undefined;
    viewName: string;
    isAccessCurrent?: () => boolean;
  }): SessionCallAuthorizer {
    const leases = this.sessionLeases!;
    const { operation, sessionId, viewName, isAccessCurrent } = args;
    return Object.assign(
      (scope: SessionCallScope): SessionCallBinding => {
        let use: ReturnType<typeof leases.beginUse> | undefined;
        let runtime: ReturnType<typeof leases.forCall>;
        if (operation === "open") {
          runtime = leases.forCall({ owner: scope.owner, viewName, runId: scope.runId, operation, signal: scope.signal });
        } else {
          const lease = operation === "close" && sessionId !== undefined ? leases.get(sessionId) : undefined;
          const owner = lease ? { ...scope.owner, generationId: lease.owner.generationId } : scope.owner;
          use = leases.beginUse(sessionId!, { owner, viewName, runId: scope.runId });
          runtime = leases.forCall({ owner, viewName, runId: scope.runId, operation, signal: scope.signal, use });
        }
        if (isAccessCurrent) {
          const leaseRuntime = runtime;
          const assertAccess = () => {
            if (!isAccessCurrent()) throw new ActionDockError(ACCESS_DENIED, "Managed lease access has changed");
          };
          runtime = Object.freeze<ReturnType<typeof leases.forCall>>({
            ...leaseRuntime,
            async acquireLease(input) {
              assertAccess();
              return leaseRuntime.acquireLease(input);
            },
            async renewLease(input) {
              assertAccess();
              return leaseRuntime.renewLease(input);
            },
          });
        }
        let settled = false;
        return {
          operation,
          runtime,
          settle: async (outcome) => {
            if (settled) return;
            settled = true;
            use?.end();
            // 租约表只区分成功交付与失败交付：取消与崩溃都按失败交付补偿未交付的进程
            await leases.settleRun(scope.runId, {
              outcome: outcome === "succeeded" ? "succeeded" : "failed",
              ...(operation === "open" ? { operation: "open" as const } : {}),
            });
          },
        };
      },
      { fingerprint: computeDigest({ operation, sessionId: sessionId ?? null }) }
    );
  }

  /**
   * 待换代期间续用的可信前置校验（共享校验入口的例外路径调用）：只接受 use 或 close 角色，
   * 经与根调用相同的无副作用校验；非会话动作与无效会话抛出结构化错误，不回显会话标识。
   */
  async validateSessionContinuation(args: {
    sessionId: string;
    packageId: string;
    actionId: string;
    origin?: RunOrigin;
  }): Promise<void> {
    const kind = await this.validateSessionAdmission(args);
    if (kind !== "use" && kind !== "close") {
      throw new ActionDockError(
        INVALID_ARGUMENT,
        `Action '${args.packageId}/${args.actionId}' does not continue a session; the pending-update continuation only applies to session use or close`,
        { phase: "control", packageId: args.packageId, actionId: args.actionId, reason: "session-continuation-required" }
      );
    }
  }

  async validateSessionBeforeLoad(args: {
    packageId: string;
    actionId: string;
    origin?: RunOrigin;
  }): Promise<void> {
    await this.validateSessionAdmission(args);
  }

  private async validateSessionAdmission(args: {
    sessionId?: string;
    packageId: string;
    actionId: string;
    origin?: RunOrigin;
  }): Promise<Exclude<SessionCallResolution["kind"], "rejected">> {
    await this.ensureInitialized();
    const targetRuntime = this.getRuntime(args.packageId);
    if (!targetRuntime) {
      throw new ActionDockError(PACKAGE_NOT_FOUND, `Package '${args.packageId}' not found in host`, {
        phase: "control",
        packageId: args.packageId,
        actionId: args.actionId,
      });
    }
    const resolution = this.resolveSessionCall({
      sessionId: args.sessionId,
      targetRuntime,
      targetActionId: args.actionId,
      origin: snapshotRunOrigin(args.origin),
    });
    if (resolution.kind === "rejected") {
      const result = await resolution.ticket.result;
      if (!result || result.ok) {
        throw new ActionDockError(EXECUTION_FAILED, "Unexpected successful result for a rejected session call");
      }
      const details = result.error.details as Record<string, unknown> | undefined;
      throw new ActionDockError(
        result.error.code as ErrorCode,
        result.error.message,
        result.error.details,
        undefined,
        typeof details?.hint === "string" ? details.hint : undefined
      );
    }
    return resolution.kind;
  }

  /**
   * 根调用的会话早拒绝：只读取清单角色、运行来源与租约视图，不触发按包加载、不登记使用。
   *
   * - 动作会话角色来自已校验清单；open 创建新会话且不得携带会话引用，use 与 close 必须携带；
   * - 会话只能由持久且持有租约表的宿主承载，缺少任一能力在业务之前以 CAPABILITY_UNAVAILABLE 拒绝；
   * - 主体由服务按视图与真实凭据派生，无法区分身份的匿名调用不得续用或创建会话；
   * - 续用的租约必须仍有效、归属与视图一致，且属于目标包的当前活动代次；close 忽略代次但仍校验归属与视图。
   * 执行阶段的原子 beginUse 由执行服务在确定运行标识后再次核对，这里不做任何登记。
   */
  private resolveSessionCall(args: {
    sessionId: string | undefined;
    targetRuntime: PackageRuntime;
    targetActionId: string;
    origin: ReturnType<typeof snapshotRunOrigin>;
  }): SessionCallResolution {
    const { sessionId, targetRuntime, targetActionId, origin } = args;
    const role = targetRuntime.projectConfig.actions?.[targetActionId]?.session;
    if (sessionId === undefined && role === undefined) {
      return { kind: "none" };
    }
    const runId = randomUUID();
    const actionRef = `${targetRuntime.packageId}/${targetActionId}`;
    const reject = (code: ErrorCode, message: string, details: Record<string, unknown>, hint?: string): SessionCallResolution => ({
      kind: "rejected",
      ticket: failTicket(runId, code, message, {
        phase: "control",
        packageId: targetRuntime.packageId,
        actionId: targetActionId,
        ...details,
        ...(hint ? { hint } : {}),
      }),
    });

    if (role === undefined) {
      return reject(
        INVALID_ARGUMENT,
        `Action '${actionRef}' does not participate in sessions; a session reference cannot be attached`,
        { reason: "session-not-declared" },
        "Run the action without a session reference, or declare 'session' on the action in a schemaVersion 3 manifest."
      );
    }
    if (!this.persistentHost || !this.sessionLeases) {
      return reject(
        CAPABILITY_UNAVAILABLE,
        `Action '${actionRef}' requires a persistent host that holds session leases; this host cannot ${role} a session`,
        { reason: "session-leases-unavailable", sessionRole: role, persistentHost: this.persistentHost },
        "Run the action on the shared service ('ad run <action> --shared') or a deployed service that keeps serving across calls."
      );
    }
    if (role === "open") {
      if (sessionId !== undefined) {
        return reject(
          INVALID_ARGUMENT,
          `Action '${actionRef}' creates a new session and must not receive a session reference`,
          { reason: "open-rejects-session" }
        );
      }
    } else if (sessionId === undefined) {
      return reject(
        INVALID_ARGUMENT,
        `Action '${actionRef}' ${role}s an existing session and requires a session reference`,
        { reason: "session-reference-required", sessionRole: role },
        `Pass the session returned by the open action, for example 'ad run ${actionRef} --session <sessionId>'.`
      );
    }

    // 主体只来自服务在鉴权边界的派生，绝不取自输入；匿名或不可区分身份不能持有会话
    const principalId = origin?.serviceId !== undefined
      ? managedPrincipal(origin)
      : origin ? this.resolvePrincipal?.(origin) : undefined;
    if (!principalId) {
      return reject(
        ACCESS_DENIED,
        `Session ${role} for '${actionRef}' requires an authenticated caller with a distinguishable identity`,
        { reason: "principal-unavailable", authenticated: origin?.authenticated === true }
      );
    }
    if (role === "open" || sessionId === undefined) {
      return { kind: "open", principalId };
    }

    const lease = this.sessionLeases.get(sessionId);
    const viewName = origin?.viewName ?? "default";
    // close 允许关闭已退役代次上的会话：按租约自身的代次校验归属；use 必须属于当前活动代次
    const callerOwner = {
      tenantId: "default",
      principalId,
      packageInstanceId: targetRuntime.identity.instanceId,
      generationId: role === "close" && lease ? lease.owner.generationId : targetRuntime.identity.generation,
    };
    try {
      this.sessionLeases.validateUse(sessionId, { owner: callerOwner, viewName });
    } catch (err: any) {
      // 租约表的判定原码与原因保留，消息由宿主重写：不回显会话标识，只说明角色与修复方式
      const reason = typeof err?.details?.reason === "string" ? err.details.reason : undefined;
      const code = (err?.code ?? NOT_FOUND) as ErrorCode;
      const hintByReason: Record<string, string> = {
        "generation-retired":
          "The session can only be closed now: run the action's close role with the same session reference, then open a new one on the current package version.",
        closing: "The session is being released; wait for the close action to finish or open a new session.",
      };
      const unavailable = "Open a new session with the action's open role; do not replay side-effecting calls automatically.";
      return reject(
        code,
        `Session for '${actionRef}' cannot be ${role === "use" ? "used" : "closed"} on this host (${reason ?? "not available"})`,
        { reason: reason ?? "session-not-found", sessionRole: role },
        hintByReason[reason ?? ""] ?? unavailable
      );
    }
    if (!lease) {
      return reject(NOT_FOUND, `Session for '${actionRef}' is not available on this host`, { reason: "session-not-found", sessionRole: role });
    }
    return { kind: role, principalId, lease };
  }

  /**
   * 本地派发边界的宿主能力校验（根调用与已授权子调用共用）。
   *
   * 有效策略总是经唯一求值函数 resolveExecutionPolicy 求值，非法声明按原错误码拒绝而不回落为 direct；
   * required 只能由持久宿主承载，一次性宿主以 CAPABILITY_UNAVAILABLE 拒绝，附字段、调用链与修复指引。
   * prefer 与 direct 在两种宿主上都不受影响：prefer 在一次性宿主按本地前台执行，不探测共享服务。
   * 显式绑定到远端的子调用不经过这里，由原目标自行校验。
   */
  private checkExecutionHostCapability(
    targetRuntime: PackageRuntime,
    targetActionId: string,
    context: InvocationContext
  ): ExecutionTicket | undefined {
    let policy: EffectiveExecutionPolicy;
    try {
      policy = resolveExecutionPolicy(targetRuntime.projectConfig, targetActionId);
    } catch (err: any) {
      return failTicket(context.runId, err?.code ?? MANIFEST_INVALID, err?.message || String(err), {
        ...(err?.details || {}),
        phase: "control",
        packageId: targetRuntime.packageId,
        actionId: targetActionId,
      });
    }
    if (this.persistentHost || policy.execution !== "required") {
      return undefined;
    }
    const actionRef = `${targetRuntime.packageId}/${targetActionId}`;
    const declaredOn = policy.source === "action" ? "declared on the action" : "declared on the package";
    const caller = context.caller;
    const callerRef = caller ? `${caller.packageId}/${caller.actionId}` : undefined;
    const requirement = `requires a persistent host (execution 'required', ${declaredOn}), but this host is a one-shot execution host`;
    const message = callerRef
      ? `Sub-call '${actionRef}' ${requirement}; caller '${callerRef}' may already have side effects and must not be re-run automatically`
      : `Action '${actionRef}' ${requirement}`;
    const hint = callerRef
      ? `Tip: Declare '${callerRef}' as execution 'required' so the whole call chain runs on a shared-capable host, or bind '${actionRef}' to an explicit remote profile in .actiondock/bindings.json. Do not re-run '${callerRef}' automatically: it may already have produced side effects before this sub-call was rejected.`
      : `Tip: Run '${actionRef}' on a host that keeps serving across calls: 'ad run ${actionRef} --shared' (link the package with 'ad link' first) or a deployed service selected with --profile/--server. Actions with execution 'required' cannot run in a one-shot local process.`;
    return failTicket(context.runId, CAPABILITY_UNAVAILABLE, message, {
      phase: "control",
      reason: "persistent-host-required",
      // 能力判别字段：与 guidance 的 resolveExecutionHint 兜底约定一致，hint 缺失时仍能命中共享执行指引
      capability: "sharedExecution",
      packageId: targetRuntime.packageId,
      actionId: targetActionId,
      execution: policy.execution,
      executionSource: policy.source,
      persistentHost: false,
      callChain: [...context.callStack],
      ...(callerRef ? { caller: callerRef } : {}),
      ...(caller?.runId ? { callerRunId: caller.runId } : {}),
      ...(context.rootRunId ? { rootRunId: context.rootRunId } : {}),
      ...(context.requestId ? { requestId: context.requestId } : {}),
      hint,
    });
  }

  /**
   * 私有本地 Action 调度中枢。
   * 统一处理本地已授权目标的宿主能力校验、准备（若已注入 prepareLocalPackage 且存在物理包根路径）、
   * 中断与关闭复核，并分发至目标 Runtime 的 startInvocation。
   * 根调用与已授权的本地子调用都经过这里，是 required 执行策略在业务代码前的唯一拦截点。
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

    // 执行决策先于依赖准备与业务代码：required 在一次性宿主上到此为止，不安装、不导入、不执行
    const capabilityFailure = this.checkExecutionHostCapability(targetRuntime, targetActionId, context);
    if (capabilityFailure) {
      return capabilityFailure;
    }

    let timeoutController: AbortController | undefined;
    let cancelPrepTimeout: (() => void) | undefined;

    if (isRootCall && deadline !== undefined) {
      timeoutController = new AbortController();
      const timeoutReason = new ActionDockError(
        ACTION_TIMEOUT,
        `Action exceeded timeout of ${initialTimeoutMs ?? context.timeoutMs}ms`,
        { package: targetRuntime.packageId, action: targetActionId, phase: "preparation" }
      );
      if (deadline <= Date.now()) {
        timeoutController.abort(timeoutReason);
      } else {
        cancelPrepTimeout = scheduleDeadline(deadline, () => timeoutController?.abort(timeoutReason));
      }
    }

    const signalSources: AbortSignal[] = [context.signal, this.closeController.signal];
    if (timeoutController) {
      signalSources.push(timeoutController.signal);
    }
    const mergedSignal = AbortSignal.any(signalSources);

    if (this.prepareLocalPackage && targetRuntime.packageRoot) {
      const prepPromise = Promise.resolve().then(() => {
        mergedSignal.throwIfAborted();
        return this.prepareLocalPackage!(
          {
            identity: targetRuntime.identity,
            packageRoot: targetRuntime.packageRoot!,
          },
          {
            signal: mergedSignal,
            rootRunId: context.rootRunId,
          }
        );
      });

      this.activePreparations.add(prepPromise);
      try {
        await prepPromise;
      } catch (err: any) {
        cancelPrepTimeout?.();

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

    cancelPrepTimeout?.();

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

    return targetRuntime.startInvocation(
      targetActionId,
      input as JsonValue,
      effectiveContext
    );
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

  async setConfigs(packageId: string, entries: Record<string, JsonValue>): Promise<void> {
    return configState.setConfigs(this.configStateTarget(), packageId, entries);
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
