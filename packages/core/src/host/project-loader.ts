/**
 * 宿主工程加载器：显式包、当前工程闭包与链接包三路注册的单一事实源。
 *
 * 从 DefaultActionDockHost 迁出的工程装配职责：
 * - 显式 packages 列表注册（PackageRuntimeOptions 配置或包目录物理路径）；
 * - 当前工程依赖闭包自动加载（含待恢复事务检查与失败语义区分）；
 * - 全局注册表链接包扫描（损坏诊断与身份冲突透传）；
 * Host 仅保留生命周期编排，通过本协作对象完成全部工程装配。
 */
import { basename } from "node:path";
import { DefaultPackageRuntime } from "../package/runtime";
import type {
  PackageRuntime,
  PackageRuntimeOptions,
} from "../package/types";
import { findProjectRoot, loadProjectConfigAsync } from "../project/loader";
import { ensureNoPendingTransactions, hasPendingTransactionsAsync, isProjectLockHeld } from "../project/transactions";
import { loadRegistryAsync } from "../registry/registry";
import { collectLinkedPackageEntries } from "../registry/linked-packages";
import { createPackageIdConflictError, isSameRealPath } from "../registry/package-conflict";
import { PackageGraphBuilder } from "../catalog";
import { pathExistsAsync } from "../utils";
import {
  ActionDockError,
  ACTION_PACKAGE_VERSION_CONFLICT,
  PACKAGE_ID_CONFLICT,
  PROJECT_BUSY,
  PROJECT_RECOVERY_REQUIRED,
} from "../errors";
import type { HostRuntimeRegistry } from "./runtime-registry";
import { resolveProjectRoot } from "./routing";

/** 加载器构造选项：宿主注入的装配依赖。 */
export interface HostProjectLoaderOptions {
  /** 宿主原始选项视图（包列表、平台与存储参数透传）。 */
  hostOptions: {
    packages?: unknown[];
    projectRoot?: string;
    customHome?: string;
    dataDir?: string;
    inMemory?: boolean;
    autoLoadCurrentProject?: boolean;
    scanLinkedPackages?: boolean;
    platform?: any;
    clock?: any;
    process?: any;
    logger?: any;
  };
  /** 运行时注册表（装配完成后的登记入口）。 */
  registry: HostRuntimeRegistry;
  /** 运行时统一装配工厂（宿主级公共参数合并的单一事实源）。 */
  createHostRuntime: (args: {
    packageRoot: string;
    projectConfig?: any;
    platform?: unknown;
    inMemory?: boolean;
    customHome?: string;
    dataDir?: string;
    clock?: unknown;
    process?: unknown;
    logger?: any;
    overrides?: Record<string, unknown>;
  }) => DefaultPackageRuntime;
  /** 异步注册入口（绑定文件走 fs/promises 读取）。 */
  registerRuntimeAsync: (runtime: PackageRuntime, isPublic: boolean) => Promise<void>;
  /** 链接包加载失败诊断表（宿主持久的失败记录）。 */
  failedLinkedPackages: Map<string, { path: string; error: string }>;
  /** 旁观身份标记（不自动恢复待恢复事务）。 */
  recoverOrphans: boolean;
  /** 是否允许自动安装（待恢复事务恢复入口使用）。 */
  allowInstall?: boolean;
}

/**
 * 宿主工程加载器。
 * 三路注册全部走异步 IO（清单、注册表与绑定读取不阻塞事件循环）。
 */
export class HostProjectLoader {
  private readonly options: HostProjectLoaderOptions;

  constructor(options: HostProjectLoaderOptions) {
    this.options = options;
  }

  /**
   * 阶段函数：注册显式传入的 packages 列表（PackageRuntimeOptions 配置或包目录物理路径）。
   * 初始化链路专用：绑定文件读取走 fs/promises，不阻塞事件循环。
   */
  async registerExplicitPackages(): Promise<void> {
    const options = this.options.hostOptions;
    if (!options.packages || !Array.isArray(options.packages)) {
      return;
    }
    for (const item of options.packages) {
      if (isPackageRuntime(item)) {
        await this.options.registerRuntimeAsync(item, true);
      } else {
        const packageOptions: PackageRuntimeOptions =
          typeof item === "string" ? { packageRoot: item } : (item as PackageRuntimeOptions);
        const runtime = this.options.createHostRuntime({
          packageRoot: packageOptions.packageRoot!,
          projectConfig: (packageOptions as any).projectConfig,
          platform: packageOptions.platform ?? options.platform,
          inMemory: packageOptions.inMemory ?? options.inMemory,
          customHome: packageOptions.customHome ?? options.customHome,
          dataDir: packageOptions.dataDir ?? options.dataDir,
          clock: packageOptions.clock ?? options.clock,
          process: packageOptions.process ?? options.process,
          logger: packageOptions.logger ?? options.logger,
          overrides: {
            ...(packageOptions as any),
          },
        });
        await this.options.registerRuntimeAsync(runtime, true);
      }
    }
  }

  /**
   * 阶段函数：自动加载当前工程并注册依赖闭包内的全部包。
   *
   * 失败语义区分场景：
   * - 显式传入 projectRoot 时，任何解析失败（损坏 actiondock.json、文件系统错误等）
   *   必须向上抛出，由调用方感知，严禁吞没；
   * - 自动探测场景（未传 projectRoot，由 findProjectRoot 发现）失败时记录实例诊断
   *   failedAutoLoad 并在创建时输出单行告警，保持宿主其余能力可用但绝不无声。
   */
  async loadCurrentProject(): Promise<void> {
    const options = this.options.hostOptions;
    const explicitRoot = options.projectRoot;
    const root = resolveProjectRoot(options as any, () => findProjectRoot());
    if (!root) {
      return;
    }

    if (isProjectLockHeld(root)) {
      throw new ActionDockError(
        PROJECT_BUSY,
        "PROJECT_BUSY: Project directory is locked by another active process holding project.lock"
      );
    }
    if (await hasPendingTransactionsAsync(root)) {
      // 旁观路径（recoverOrphans: false）不自动恢复待恢复事务：
      // 不触发依赖安装或清单回滚，直接报告恢复需求，由持有者入口完成恢复
      if (!this.options.recoverOrphans) {
        throw new ActionDockError(
          PROJECT_RECOVERY_REQUIRED,
          `PROJECT_RECOVERY_REQUIRED: Project at '${root}' has pending transactions requiring recovery. Run an owner command (e.g. 'ad add' or 'ad run') to complete recovery before querying.`
        );
      }
      // 待定事务检查与恢复统一入口：禁装时抛 PROJECT_RECOVERY_REQUIRED，否则执行恢复
      await ensureNoPendingTransactions(root, { frozenInstall: true, allowInstall: this.options.allowInstall });
    }

    try {
      const config = await loadProjectConfigAsync(root);
      const builder = new PackageGraphBuilder({
        projectRoot: root,
        manifest: config,
        allowDevLinks: options.scanLinkedPackages,
        customHome: options.customHome,
      });

      const graph = await builder.buildAsync();
      if (graph.rootPackageId) {
        this.options.registry.markPublic(graph.rootPackageId);
      }
      for (const depId of graph.directDependencyIds) {
        this.options.registry.markPublic(depId);
      }

      for (const pkg of graph.packages.values()) {
        if (!this.options.registry.hasRuntime(pkg.packageId)) {
          const isDirectOrRoot = this.options.registry.isPublic(pkg.packageId);
          const runtime = this.options.createHostRuntime({
            packageRoot: pkg.root,
            projectConfig: pkg.manifest,
            platform: options.platform,
            inMemory: options.inMemory,
            customHome: options.customHome,
            dataDir: options.dataDir,
            clock: options.clock,
            process: options.process,
            logger: options.logger,
          });
          await this.options.registerRuntimeAsync(runtime, isDirectOrRoot);
        }
      }
    } catch (err: any) {
      if (
        err?.code === ACTION_PACKAGE_VERSION_CONFLICT ||
        err?.code === PROJECT_RECOVERY_REQUIRED ||
        err?.code === PROJECT_BUSY ||
        err?.code === PACKAGE_ID_CONFLICT
      ) {
        throw err;
      }
      if (explicitRoot) {
        // 显式指定的工程根目录解析失败必须抛出：调用方明确指定了位置，损坏配置不允许被吞没
        throw err;
      }
      // 自动探测场景：记录实例诊断并输出单行告警，避免损坏工程被无声跳过
      const detail = err?.message || String(err);
      this.onAutoLoadFailure(root, detail);
    }
  }

  /** 自动探测失败诊断回调（由构造注入决定记录去向）。 */
  private onAutoLoadFailure(root: string, detail: string): void {
    this.autoLoadFailureListener?.({ projectRoot: root, error: detail });
    console.warn(`[Host] Failed to auto-load project at '${root}': ${detail}`);
  }

  private autoLoadFailureListener?: (failure: { projectRoot: string; error: string }) => void;

  /** 注册自动探测失败诊断监听（宿主持久化 failedAutoLoad）。 */
  onAutoLoadFailed(listener: (failure: { projectRoot: string; error: string }) => void): void {
    this.autoLoadFailureListener = listener;
  }

  /**
   * 阶段函数：扫描全局注册表中已软链接的外部包并注册至 Host。
   * 初始化链路专用：注册表读取走 loadRegistryAsync，路径探测走 fs/promises，
   * 全链路无同步磁盘 IO，不阻塞事件循环。
   * 加载失败的链接包记录至 failedLinkedPackages 诊断并在调阅时透传精准失败原因。
   */
  async registerLinkedPackages(): Promise<void> {
    const options = this.options.hostOptions;
    const reg = await loadRegistryAsync(options.customHome);
    const { packages, corrupted } = collectLinkedPackageEntries(reg);

    for (const item of corrupted) {
      const errDetail = item.error instanceof Error ? item.error.message : String(item.error);
      const pkgId = item.id || basename(item.path);
      this.options.failedLinkedPackages.set(pkgId, { path: item.path, error: errDetail });
      options.logger?.warn?.(
        `[Host] Failed to load linked package '${pkgId}' from '${item.path}': ${errDetail}`
      );
    }

    for (const linked of packages) {
      if (!(await pathExistsAsync(linked.path))) {
        const err = `Linked package '${linked.id}' path does not exist on disk: '${linked.path}'`;
        this.options.failedLinkedPackages.set(linked.id, { path: linked.path, error: err });
        options.logger?.warn?.(`[Host] ${err}`);
        continue;
      }
      if (this.options.registry.hasRuntime(linked.id)) {
        const existing = this.options.registry.getRuntime(linked.id)!;
        const existingPath = existing.packageRoot;
        if (!existingPath || !isSameRealPath(existingPath, linked.path)) {
          throw createPackageIdConflictError(
            { id: linked.id, path: existingPath || linked.id, isCurrentProject: true },
            { id: linked.id, path: linked.path, workspaceRoot: linked.workspaceRoot }
          );
        }
        continue;
      }
      try {
        const config = await loadProjectConfigAsync(linked.path);
        this.options.registry.markPublic(linked.id);
        const runtime = this.options.createHostRuntime({
          packageRoot: linked.path,
          projectConfig: config,
          platform: options.platform,
          inMemory: options.inMemory,
          customHome: options.customHome,
          dataDir: options.dataDir,
          clock: options.clock,
          process: options.process,
          logger: options.logger,
        });
        await this.options.registerRuntimeAsync(runtime, true);
      } catch (err: any) {
        if (err?.code === PACKAGE_ID_CONFLICT) {
          throw err;
        }
        const errDetail = err?.message || String(err);
        this.options.failedLinkedPackages.set(linked.id, { path: linked.path, error: errDetail });
        options.logger?.warn?.(
          `[Host] Failed to load linked package '${linked.id}' from '${linked.path}': ${errDetail}`
        );
      }
    }
  }
}

/** 判定显式包列表项是否为已构造的运行时实例。 */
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
