import type {
  ActionRef,
  ExecutionEvent,
  ExecutionResult,
  JsonValue,
  Logger,
  ProcessAPI,
  RunOrigin,
  RunRecord,
} from "@actiondock/sdk";
import type {
  PackageInfo,
  PackageRuntime,
  PackageRuntimeOptions,
  ActionSpec,
  ActionSummary,
  ListActionsOptions,
  PlaybookSpec,
  PlaybookSummary,
} from "../package/types";
import type {
  CancelResult,
  ExecutionTicket,
} from "../execution/types";
import type { LocalPackagePreparer, RunOptions } from "../invocation/types";
import type { Clock } from "../storage/clock";
import type { EventSink } from "../runtime/events";
import type { RuntimePlatform } from "../platform/types";
import type {
  ActionDockService,
  ConfigValueView,
  EventsPort,
  ListRunsOptions,
  StateScopeOptions,
} from "../service/types";
import type { StateEntry } from "../storage/types";
import type { ActionBindings } from "../invocation/bindings";
import type { UpstreamMcpConnector } from "../upstream/types";
import type { WorkerPackageExecutor } from "../execution/worker-executor";
import type { ProcessOwner } from "../process/process-manager";
import type { SessionLeaseRegistry } from "../process/session-leases";

/**
 * 宿主外部 MCP 上游热重载结果（同时兼容 PackagesReloader CatalogChangeFlags）。
 */
export interface ReloadUpstreamsResult {
  added: string[];
  reloaded: string[];
  removed: string[];
  missingSnapshots: string[];
  tools: boolean;
  resources: boolean;
  prompts: boolean;
  packageIds: string[];
}

/**
 * 宿主事件服务端口（既作为独立方法调用，又满足 EventsPort 规范）。
 */
export interface HostEventsPort extends EventsPort {
  (
    runId: string,
    options?: { after?: number | string; signal?: AbortSignal; maxQueueSize?: number }
  ): AsyncIterable<ExecutionEvent>;
}

/**
 * ActionDock 宿主容器初始化配置选项。
 */
export interface ActionDockHostOptions {
  /** 按调用方包覆盖运行时命名绑定；未覆盖的包读取其 .actiondock/bindings.json。 */
  actionBindings?: Readonly<Record<string, ActionBindings>>;
  /** 显式预注册的包列表（PackageRuntime 实例、PackageRuntimeOptions 配置或包目录物理路径）。Host 统一管理其生命周期，关闭时统一释放。 */
  packages?: Array<PackageRuntime | PackageRuntimeOptions | string>;
  /** 当前工程根目录绝对物理路径 */
  projectRoot?: string;
  /** 是否自动加载当前工程（默认为 true） */
  autoLoadCurrentProject?: boolean;
  /** 是否扫描已软链接的外部包（通过 listLinkedPackages，默认为 false） */
  scanLinkedPackages?: boolean;
  /**
   * 是否以数据目录持有者身份打开包存储：true 时内部创建的 Runtime 存储在打开阶段
   * 收割遗留非终态运行记录。默认 true（Host 本身即持有者）；
   * CLI 查询命令创建旁观 Host 时显式置 false，避免误收割并发 serve 进程的在途运行。
   */
  recoverOrphans?: boolean;
  /** 显式注入的运行时平台适配 */
  platform?: RuntimePlatform;
  /** 全局调用嵌套深度限制（默认 16） */
  maxCallDepth?: number;
  /** 全局子任务数限制（默认 64） */
  maxSubRuns?: number;
  /** 同时接纳的宿主根任务上限，包含执行前准备 */
  maxConcurrentRuns?: number;
  /** 宿主创建的包运行时各自拥有的并发上限 */
  maxActiveRunsPerPackage?: number;
  /** 根任务执行预算的默认值和上限，单位为毫秒 */
  maxExecutionTimeMs?: number;
  /** 宿主在途根任务数变化时调用 */
  onActiveRunsChange?: (active: number) => void;
  /** 日志记录器 */
  logger?: Logger;
  /** 时钟源 */
  clock?: Clock;
  /** 进程执行器 */
  process?: ProcessAPI;
  /** 数据持久化存储目录 */
  dataDir?: string;
  /** 自定义 ActionDock 家目录 */
  customHome?: string;
  /** 是否采用纯内存运行模式 */
  inMemory?: boolean;
  /** 事件接收器 */
  eventSink?: EventSink;
  /** 是否开启配置与状态管理端口（默认 true） */
  enableManagement?: boolean;
  /**
   * 是否允许执行依赖自动安装（主要控制启动与事务恢复中的依赖安装；
   * 本地包运行期准备由 prepareLocalPackage 注入器根据自身配置决定，Host 不约束外部注入函数副作用）。
   */
  allowInstall?: boolean;
  /** 本地包准备协调器回调，在 Action 执行前准备本地包环境 */
  prepareLocalPackage?: LocalPackagePreparer;
  /** 外部 MCP 连接器端口实例（传入时默认加载 ~/.actiondock/upstreams.json 中启用的 mcp.<name> 虚拟包） */
  upstreamConnector?: UpstreamMcpConnector;
  /** 是否加载外部 MCP 上游虚拟包（缺省在传入 upstreamConnector 时为 true） */
  loadUpstreams?: boolean;
  /** Worker 线程包代次隔离执行器（传入时磁盘加载的本地包自动切入 Worker 沙箱，内存 options.actions 保持主线程执行） */
  workerExecutor?: WorkerPackageExecutor;
  /** 显式工程或工作区目录列表（经 resolveDirectoryPackagesAsync 展开并校验 PACKAGE_ID_CONFLICT） */
  projectDirs?: string[];
  /**
   * 是否以持久宿主身份承载动作：宿主在当前调用结束后继续承载后续请求。
   * 可信开关，只由装配宿主的代码按真实生命周期注入，不接受请求方自报；缺省为 false，即一次性执行入口。
   * 有效执行策略为 required 的动作只能由持久宿主执行，一次性宿主在依赖准备与业务代码之前
   * 以 CAPABILITY_UNAVAILABLE 拒绝；direct 与 prefer 不受影响。
   */
  persistentHost?: boolean;
  /**
   * 会话租约表的宿主侧能力（由装配代码注入真实租约表的结构子集）。
   * 缺省不承载会话：带会话角色或会话引用的调用在依赖准备与业务代码之前以 CAPABILITY_UNAVAILABLE 拒绝。
   */
  sessionLeases?: HostSessionLeasePort;
  /**
   * 从已验证的运行来源解析租约主体标识：服务在鉴权边界按视图与真实凭据派生，
   * 不记录凭据、不进入运行记录，也不接受请求方自报；无法区分身份时返回 undefined。
   */
  resolvePrincipal?: (origin: RunOrigin) => string | undefined;
}

/** 租约归属四字段（与受管进程所有者同构）。 */
export type HostSessionLeaseOwner = ProcessOwner;

/** 租约只读视图（续用早拒绝用，不含进程句柄与凭据）。 */
export interface HostSessionLeaseView {
  leaseId: string;
  state: "active" | "closing" | "closed";
  owner: HostSessionLeaseOwner;
  viewName: string;
  processId: string;
}

/**
 * 宿主依赖的会话租约能力：真实租约表的结构子集。
 * `get` 只读、`validateUse` 无副作用校验，用于在任何延迟包初始化之前早拒绝；
 * `beginUse`/`forCall`/`settleRun` 由执行阶段的授权工厂在确定运行身份后原子登记、装配运行时并收尾。
 */
export type HostSessionLeasePort = Pick<
  SessionLeaseRegistry,
  "get" | "validateUse" | "beginUse" | "forCall" | "settleRun"
>;

/**
 * ActionDock 多包宿主容器领域契约。
 * 作为多包环境下的全局协调中枢，负责多包生命周期、完全限定引用路由、依赖校验与配额管理。
 * 同时作为本地默认 ActionDockService 实现，直接挂载 discovery/execution/runs/management 服务端口。
 */
export interface ActionDockHost extends ActionDockService {
  /** 宿主容器初始化配置项（只读） */
  readonly options?: ActionDockHostOptions;

  /** 是否允许依赖安装（主要控制启动与事务恢复） */
  readonly allowInstall?: boolean;

  /** 正在准备或等待结果结算的根任务数 */
  readonly activeRunsCount: number;

  /** 立即停止接纳新根任务，等待已接纳的根任务结算 */
  beginDrain(): Promise<void>;

  /** 在共享入口装载 Worker 之前校验会话角色、引用与已验证身份。 */
  validateSessionBeforeLoad?(args: {
    packageId: string;
    actionId: string;
    origin?: RunOrigin;
  }): Promise<void>;

  /**
   * 待换代期间续用的可信前置校验：按清单角色、真实主体、视图与当前活动代次无副作用验证
   * 会话可被该调用方续用或关闭；不通过时抛出结构化错误且不回显会话标识。
   * 通过不代表已取得使用权，执行阶段仍原子 beginUse。
   */
  validateSessionContinuation(args: {
    sessionId: string;
    packageId: string;
    actionId: string;
    origin?: RunOrigin;
  }): Promise<void>;

  /** 统一事件订阅端口（兼作原生订阅函数与事件服务端口） */
  readonly events: HostEventsPort;

  /** 获取所有已注册包的元数据信息列表 */
  info(): Promise<PackageInfo[]>;

  /** 静态列出所有已注册包中可用的 Action 摘要 */
  listActions(options?: ListActionsOptions): Promise<ActionSummary[]>;

  /** 静态查询并返回指定 Action 的规范结构与模式定义 */
  describeAction(ref: ActionRef | string): Promise<ActionSpec>;

  /** 静态列出所有已注册包中可用的 Playbook 规程摘要 */
  listPlaybooks(options?: { intent?: string; package?: string }): Promise<PlaybookSummary[]>;

  /** 静态查询并返回指定 Playbook 的规范内容与操作指南 */
  describePlaybook(id: string): Promise<PlaybookSpec>;

  /** 同步执行指定 Action 并等待终态结果 */
  runAction(
    ref: ActionRef | string,
    input: JsonValue,
    options?: RunOptions
  ): Promise<ExecutionResult>;

  /** 异步启动指定 Action 并立即返回任务执行票据 */
  startAction(
    ref: ActionRef | string,
    input: JsonValue,
    options?: RunOptions
  ): Promise<ExecutionTicket>;

  /** 查询指定运行标识的记录详情 */
  getRun(runId: string, signal?: AbortSignal): Promise<RunRecord | undefined>;

  /** 列出运行记录 */
  listRuns(query?: ListRunsOptions, signal?: AbortSignal): Promise<RunRecord[]>;

  /** 统计符合条件的运行记录总数 */
  countRuns(query?: ListRunsOptions, signal?: AbortSignal): Promise<number>;

  /** 清理运行记录 */
  clearRuns(options?: {
    packageId?: string;
    actionId?: string;
    status?: string;
    olderThanMs?: number;
    keep?: number;
  }): Promise<number>;

  /** 按保留策略清理所有运行时中的过期及超额终态运行记录 */
  cleanExpiredRuns(policy?: import("../storage/types").RunsRetentionPolicy): Promise<number>;

  /** 取消指定在运行的任务 */
  cancelRun(runId: string, reason?: string): Promise<CancelResult>;

  /** 获取配置项视图 */
  getConfig(packageId: string, key: string): Promise<ConfigValueView>;

  /** 设置配置项 */
  setConfig(packageId: string, key: string, value: JsonValue): Promise<void>;

  /** 原子写入同一作用域的多个配置项 */
  setConfigs(packageId: string, entries: Record<string, JsonValue>): Promise<void>;

  /** 删除配置项 */
  deleteConfig(packageId: string, key: string): Promise<boolean>;

  /** 列出指定包（或 global）的全部配置项视图 */
  listConfig(packageId: string): Promise<ConfigValueView[]>;

  /** 获取状态项 */
  getState<T extends JsonValue = JsonValue>(
    packageId: string,
    actionId: string,
    key: string,
    options?: StateScopeOptions
  ): Promise<T | undefined>;

  /** 设置状态项 */
  setState<T extends JsonValue = JsonValue>(
    packageId: string,
    actionId: string,
    key: string,
    value: T,
    options?: StateScopeOptions
  ): Promise<void>;

  /** 删除状态项 */
  deleteState(
    packageId: string,
    actionId: string,
    key: string,
    options?: StateScopeOptions
  ): Promise<boolean>;

  /** 列出状态项键名 */
  listStateKeys(
    packageId: string,
    actionId?: string,
    options?: StateScopeOptions
  ): Promise<string[]>;

  /** 清理状态项 */
  clearState(
    packageId: string,
    actionId?: string,
    options?: StateScopeOptions
  ): Promise<number>;

  /** 列出状态项明细 */
  listStateEntries(
    packageId: string,
    options?: any
  ): Promise<StateEntry[]>;

  /** 根据包唯一标识获取指定 Runtime 实例 */
  getRuntime(packageId: string): PackageRuntime | undefined;

  /** 获取所有当前已注册的 Runtime 实例列表 */
  listRuntimes(): PackageRuntime[];

  /** 注册新的 Runtime 实例至当前宿主容器（同步公共端口，绑定文件走同步读取） */
  registerRuntime(runtime: PackageRuntime): void;

  /** 注册新的 Runtime 实例至当前宿主容器（异步变体，绑定文件读取与图重建走异步 IO 不阻塞事件循环） */
  registerRuntimeAsync(runtime: PackageRuntime): Promise<void>;

  /** 原子替换或注册指定包的运行时并异步重建包依赖图与动作目录，返回被替换的旧运行时供排水关闭 */
  replaceRuntimeAsync(
    packageId: string,
    nextRuntime: PackageRuntime,
    isPublic?: boolean,
    bindings?: ActionBindings
  ): Promise<PackageRuntime | undefined>;

  /** 原子注销指定包的运行时并异步重建包依赖图与动作目录，返回被卸载的运行时供排水关闭 */
  unregisterRuntimeAsync(packageId: string): Promise<PackageRuntime | undefined>;

  /** 热重载 ~/.actiondock/upstreams.json 与工具快照对应的全部 mcp.* 虚拟包运行时并重建图目录 */
  reloadUpstreamsAsync(): Promise<ReloadUpstreamsResult>;

  /** 优雅关闭宿主容器。统一完整关闭所管理的所有 Runtime 实例并安全释放底层资源。 */
  close(options?: { timeoutMs?: number; graceMs?: number }): Promise<void>;
}

