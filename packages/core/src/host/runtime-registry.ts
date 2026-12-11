/**
 * 宿主运行时注册表：包运行时的登记、身份路由与包依赖图重建。
 *
 * 从 DefaultActionDockHost 迁出的注册职责单一事实源：
 * - 运行时表、外部目标表、作用域表与公开包标识集合的唯一持有者；
 * - 注册（显式绑定校验、远程绑定目标解析）、绑定装配与图目录重建；
 * - Host 仅保留生命周期编排与端口装配，通过本协作对象完成全部注册读写。
 */
import type { ActionBindings } from "../invocation/bindings";
import type { ActionInvoker } from "../execution/types";
import type { InvocationPolicy } from "../invocation/policy";
import {
  DefaultActionCatalog,
  DefaultPackageGraph,
  PackageGraphBuilder,
  type ActionCatalog,
  type DiscoveredPackage,
  type PackageGraph,
} from "../catalog";
import type { PackageRuntime, HostManagedPackageRuntime } from "../package/types";
import { resolveTarget } from "../profile/manager";
import { ActionDockError, INVALID_ACTION_REF, INVALID_ARGUMENT, PACKAGE_ID_CONFLICT } from "../errors";
import type { RemoteServiceOptions } from "../service/types";

/** 注册表构造选项：宿主注入的装配依赖。 */
export interface HostRuntimeRegistryOptions {
  /** 宿主级自定义主目录（远程绑定 Profile 解析使用）。 */
  customHome?: string;
  /** 宿主级显式绑定声明（按包标识覆盖绑定文件读取）。 */
  explicitActionBindings?: Record<string, unknown>;
  /** 调用链鉴权策略（图重建后同步可见性上下文）。 */
  policy: InvocationPolicy;
  /** 宿主提供的调用链构造器：绑定装配时为运行时注入 ActionInvoker。 */
  createInvoker: (runtime: PackageRuntime) => ActionInvoker;
}

/** 路由可见性上下文（公开包集合与包依赖图）。 */
export interface HostVisibilityContext {
  hostPublicPackageIds: ReadonlySet<string>;
  graph: PackageGraph;
}

/**
 * 宿主运行时注册表。
 * 全部方法为同步装配操作：注册阶段只建立身份与路由，不触发存储打开。
 */
export class HostRuntimeRegistry {
  private readonly runtimes = new Map<string, PackageRuntime>();
  private readonly extraRuntimes = new Set<PackageRuntime>();
  private readonly extraRuntimeScopes = new Map<PackageRuntime, string>();
  private hostPublicPackageIds = new Set<string>();
  private readonly actionBindings = new Map<string, ActionBindings>();
  private readonly remoteTargets = new Map<string, RemoteServiceOptions>();
  private graph: PackageGraph;
  private catalog: ActionCatalog;
  private readonly options: HostRuntimeRegistryOptions;
  /** 串行化异步动态替换与卸载队列，避免并发图重建覆写最新快照。 */
  private mutationQueue: Promise<void> = Promise.resolve();

  constructor(options: HostRuntimeRegistryOptions) {
    this.options = options;
    this.graph = new DefaultPackageGraph(new Map());
    this.catalog = new DefaultActionCatalog(this.graph);
  }

  getRuntime(packageId: string): PackageRuntime | undefined {
    return this.runtimes.get(packageId);
  }

  listRuntimes(): PackageRuntime[] {
    return Array.from(this.runtimes.values());
  }

  hasRuntime(packageId: string): boolean {
    return this.runtimes.has(packageId);
  }

  /** 当前包依赖图（注册与重建后的最新视图）。 */
  get currentGraph(): PackageGraph {
    return this.graph;
  }

  /** 当前动作目录（注册与重建后的最新视图）。 */
  get currentCatalog(): ActionCatalog {
    return this.catalog;
  }

  /** 指定包的绑定声明（未注册返回空对象）。 */
  bindingsOf(packageId: string): ActionBindings {
    return this.actionBindings.get(packageId) ?? ({} as ActionBindings);
  }

  /** 远程绑定目标配置（Profile 名到传输参数的冻结映射）。 */
  remoteTargetOf(profile: string): RemoteServiceOptions | undefined {
    return this.remoteTargets.get(profile);
  }

  /** 运行时的外部装配作用域（绑定覆盖装配时登记）。 */
  scopeOf(runtime: PackageRuntime): string | undefined {
    return this.extraRuntimeScopes.get(runtime);
  }

  /** 登记外部调用目标运行时（绑定覆盖装配路径）。 */
  registerExtraRuntime(runtime: PackageRuntime, scope: string | undefined): void {
    this.extraRuntimes.add(runtime);
    this.bindRuntime(runtime);
    if (scope) this.extraRuntimeScopes.set(runtime, scope);
  }

  /** 公开包标识登记（工程闭包、链接包与显式注册路径共用）。 */
  markPublic(packageId: string): void {
    this.hostPublicPackageIds.add(packageId);
  }

  /** 判定包是否公开可见。 */
  isPublic(packageId: string): boolean {
    return this.hostPublicPackageIds.has(packageId);
  }

  /** 路由可见性上下文（公开包集合与包依赖图）。 */
  visibility(): HostVisibilityContext {
    return {
      hostPublicPackageIds: this.hostPublicPackageIds as ReadonlySet<string>,
      graph: this.graph,
    };
  }

  /**
   * 显式测试钩子：公开包标识集合的可变视图。
   * 仅供架构契约测试经 Host 兼容访问器驱动根可见性场景（变更后须再重建图目录）；
   * 运行时代码必须经 visibility() / markPublic() / isPublic() 公共面访问。
   */
  hostPublicPackageIdsForTest(): Set<string> {
    return this.hostPublicPackageIds;
  }

  /**
   * 显式测试钩子：整体替换公开包标识集合（替换后须再重建图目录）。
   */
  replaceHostPublicPackageIdsForTest(ids: Iterable<string>): void {
    this.hostPublicPackageIds = new Set(ids);
  }

  /**
   * 注册共用装配主体：绑定校验后的登记、远程目标解析与路由重建（异步链路专用，
   * 图重建走异步 IO 不阻塞事件循环）。
   */
  async registerWithBindingsAsync(runtime: PackageRuntime, isPublic: boolean, bindings: ActionBindings): Promise<void> {
    this.adoptRegistration(runtime, isPublic, bindings);
    await this.rebuildGraphAndCatalogAsync();
    // 注册阶段只建立身份与路由；运行记录恢复收敛到包存储准备路径（持有者工厂预热时统一执行），
    // 旁观 Host 注册不触碰其他进程的在途记录
  }

  /**
   * 注册共用装配主体：绑定校验后的登记、远程目标解析与路由重建。
   * 同步注册（registerRuntime 公共端口）与异步初始化链路共用同一事实源。
   */
  registerWithBindings(runtime: PackageRuntime, isPublic: boolean, bindings: ActionBindings): void {
    this.adoptRegistration(runtime, isPublic, bindings);
    this.rebuildGraphAndCatalog();
    // 注册阶段只建立身份与路由；运行记录恢复收敛到包存储准备路径（持有者工厂预热时统一执行），
    // 旁观 Host 注册不触碰其他进程的在途记录
  }

  /** 串行执行异步注册表变更，防止并发替换导致包图与目录回退。 */
  private runSerializedMutation<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.mutationQueue.then(fn, fn);
    this.mutationQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  /**
   * 原子替换或注册指定包的运行时并异步重建包依赖图与动作目录。
   *
   * 若远程绑定校验或图重建失败，自动回滚至替换前的健康状态，确保注册表不落入半更新态。
   * 返回被替换的旧运行时实例（若原不存在或为同一实例则返回 undefined），供调用方排水收尾。
   */
  async replaceRuntimeAsync(
    packageId: string,
    nextRuntime: PackageRuntime,
    isPublic: boolean,
    bindings: ActionBindings
  ): Promise<PackageRuntime | undefined> {
    if (!packageId || nextRuntime.packageId !== packageId) {
      throw new ActionDockError(
        INVALID_ARGUMENT,
        `Cannot replace runtime: target packageId '${packageId}' does not match runtime.packageId '${nextRuntime.packageId}'`
      );
    }

    return this.runSerializedMutation(async () => {
      const resolvedNewTargets = this.resolveMissingRemoteTargets(bindings);

      const previousRuntime = this.runtimes.get(packageId);
      const previousBindings = this.actionBindings.get(packageId);
      const hadPreviousBindings = this.actionBindings.has(packageId);
      const wasPublic = this.hostPublicPackageIds.has(packageId);

      for (const [profile, target] of resolvedNewTargets) {
        this.remoteTargets.set(profile, target);
      }
      this.actionBindings.set(packageId, bindings);
      this.runtimes.set(packageId, nextRuntime);
      if (isPublic) {
        this.hostPublicPackageIds.add(packageId);
      } else {
        this.hostPublicPackageIds.delete(packageId);
      }
      if (previousRuntime !== nextRuntime) {
        this.bindRuntime(nextRuntime);
      }

      try {
        await this.rebuildGraphAndCatalogAsync();
      } catch (err) {
        // 图重建失败时完整回滚至替换前快照，保留旧健康代次继续服务
        for (const profile of resolvedNewTargets.keys()) {
          this.remoteTargets.delete(profile);
        }
        if (previousRuntime !== undefined) {
          this.runtimes.set(packageId, previousRuntime);
        } else {
          this.runtimes.delete(packageId);
        }
        if (hadPreviousBindings && previousBindings !== undefined) {
          this.actionBindings.set(packageId, previousBindings);
        } else {
          this.actionBindings.delete(packageId);
        }
        if (wasPublic) {
          this.hostPublicPackageIds.add(packageId);
        } else {
          this.hostPublicPackageIds.delete(packageId);
        }
        throw err;
      }

      return previousRuntime === nextRuntime ? undefined : previousRuntime;
    });
  }

  /**
   * 原子注销指定包的运行时并异步重建包依赖图与动作目录。
   *
   * 若包未登记则返回 undefined；若图重建失败则回滚注销。
   * 返回被卸载的运行时实例供调用方排水关闭。
   */
  async unregisterRuntimeAsync(packageId: string): Promise<PackageRuntime | undefined> {
    return this.runSerializedMutation(async () => {
      const existing = this.runtimes.get(packageId);
      if (!existing) {
        return undefined;
      }

      const previousBindings = this.actionBindings.get(packageId);
      const hadPreviousBindings = this.actionBindings.has(packageId);
      const wasPublic = this.hostPublicPackageIds.has(packageId);

      this.runtimes.delete(packageId);
      this.actionBindings.delete(packageId);
      this.hostPublicPackageIds.delete(packageId);

      try {
        await this.rebuildGraphAndCatalogAsync();
      } catch (err) {
        this.runtimes.set(packageId, existing);
        if (hadPreviousBindings && previousBindings !== undefined) {
          this.actionBindings.set(packageId, previousBindings);
        }
        if (wasPublic) {
          this.hostPublicPackageIds.add(packageId);
        }
        throw err;
      }

      return existing;
    });
  }

  /** 预解析并校验绑定中尚未缓存的远程目标 Profile（不直接写入缓存，便于原子提交与回滚）。 */
  private resolveMissingRemoteTargets(bindings: ActionBindings): Map<string, RemoteServiceOptions> {
    const newlyResolved = new Map<string, RemoteServiceOptions>();
    for (const group of Object.values(bindings)) {
      for (const target of Object.values(group)) {
        if (target.type !== "remote" || this.remoteTargets.has(target.profile) || newlyResolved.has(target.profile)) {
          continue;
        }
        const resolved = resolveTarget({ profile: target.profile }, this.options.customHome);
        if (resolved.type !== "remote" || !resolved.serverUrl) {
          throw new ActionDockError(INVALID_ACTION_REF, `Binding profile '${target.profile}' must identify a remote service`);
        }
        newlyResolved.set(
          target.profile,
          Object.freeze({
            serverUrl: resolved.serverUrl,
            token: resolved.token,
            insecure: resolved.insecure,
            allowInsecureHttp: resolved.allowInsecureHttp,
          })
        );
      }
    }
    return newlyResolved;
  }

  /** 绑定校验、登记与远程目标解析（同步与异步注册共用，不含图重建）。 */
  private adoptRegistration(runtime: PackageRuntime, isPublic: boolean, bindings: ActionBindings): void {
    if (this.runtimes.has(runtime.packageId)) {
      const existing = this.runtimes.get(runtime.packageId)!;
      if (existing === runtime) {
        return;
      }
      throw new ActionDockError(
        PACKAGE_ID_CONFLICT,
        `Package ID conflict: package '${runtime.packageId}' is already registered in host`
      );
    }
    const newlyResolved = this.resolveMissingRemoteTargets(bindings);
    for (const [profile, target] of newlyResolved) {
      this.remoteTargets.set(profile, target);
    }
    this.actionBindings.set(runtime.packageId, bindings);
    this.runtimes.set(runtime.packageId, runtime);
    if (isPublic) {
      this.hostPublicPackageIds.add(runtime.packageId);
    }
    this.bindRuntime(runtime);
  }

  /** 同步注册：仅限同步公共端口 registerRuntime，绑定文件走同步读取。 */
  registerSync(loadBindings: (runtime: PackageRuntime) => ActionBindings, runtime: PackageRuntime, isPublic: boolean): void {
    this.registerWithBindings(runtime, isPublic, loadBindings(runtime));
  }

  /** 清理全部登记与路由（关闭与回滚路径共用）；返回需宿主关闭的外部运行时集合。 */
  drainForTeardown(): { extraRuntimes: PackageRuntime[]; allRuntimes: PackageRuntime[] } {
    const extras = Array.from(this.extraRuntimes).filter(
      (runtime) => this.runtimes.get(runtime.packageId) !== runtime
    );
    const allRuntimes = Array.from(this.runtimes.values());
    this.extraRuntimes.clear();
    this.extraRuntimeScopes.clear();
    this.runtimes.clear();
    this.actionBindings.clear();
    this.remoteTargets.clear();
    return { extraRuntimes: extras, allRuntimes };
  }

  /** 绑定运行时：注入宿主构造的调用链委托器。 */
  private bindRuntime(runtime: PackageRuntime): void {
    const invoker = this.options.createInvoker(runtime);
    if ("setActionInvoker" in runtime && typeof (runtime as HostManagedPackageRuntime).setActionInvoker === "function") {
      (runtime as HostManagedPackageRuntime).setActionInvoker(invoker);
    }
  }

  /** 以当前登记的运行时集合重建包依赖图与动作目录（异步优先：委托收集走 fs/promises 不阻塞事件循环）。 */
  async rebuildGraphAndCatalogAsync(): Promise<void> {
    const graph = await this.buildGraphWithBuilder();
    this.applyGraphAndCatalog(graph);
  }

  /** 以当前登记的运行时集合重建包依赖图与动作目录（同步版：仅限同步公共端口与 CLI 诊断路径）。 */
  rebuildGraphAndCatalog(): void {
    const graph = this.buildGraphWithBuilderSync();
    this.applyGraphAndCatalog(graph);
  }

  /** 构建包依赖图（异步：模式 A 委托收集走异步 IO）。 */
  private async buildGraphWithBuilder(): Promise<PackageGraph> {
    const builder = this.createGraphBuilder();
    return builder.buildAsync();
  }

  /** 构建包依赖图（同步）。 */
  private buildGraphWithBuilderSync(): PackageGraph {
    const builder = this.createGraphBuilder();
    return builder.buildSync();
  }

  /** 以当前登记的运行时集合创建包图构建器。 */
  private createGraphBuilder(): PackageGraphBuilder {
    const discovered: DiscoveredPackage[] = Array.from(this.runtimes.values()).map((runtime) => ({
      id: runtime.packageId,
      root: runtime.packageRoot || "",
      manifest: runtime.projectConfig,
      identity: runtime.identity,
      isCurrentProject: this.hostPublicPackageIds.has(runtime.packageId),
    }));

    const rootRuntime = Array.from(this.runtimes.values()).find((runtime) =>
      this.hostPublicPackageIds.has(runtime.packageId)
    );

    return new PackageGraphBuilder({
      packages: discovered,
      root: rootRuntime?.packageRoot || rootRuntime?.packageId,
    });
  }

  /** 应用图与目录并同步可见性上下文。 */
  private applyGraphAndCatalog(graph: PackageGraph): void {
    this.graph = graph;
    this.catalog = new DefaultActionCatalog(this.graph, (pkgId) => {
      const runtime = this.getRuntime(pkgId);
      if (!runtime) return undefined;
      return new Map<string, any>((runtime as any).actionsMap);
    });
    this.options.policy.setVisibilityContext(this.visibility());
  }
}
