import type {
  ActionDefinition,
  ExecutionEvent,
  ExecutionResult,
  JsonValue,
  Logger,
  ProcessAPI,
  RunRecord,
} from "@actiondock/sdk";
import type {
  ActionInvoker,
  CancelResult,
  ExecutionTicket,
  LocalActionResolver,
} from "../execution/types";
import type { InvocationContext, RunOptions } from "../invocation/types";
import type {
  ActionExecutionPolicy,
  ActionExecutionPolicySource,
  ActionSessionRole,
  ConfigItemDefinition,
  ProjectConfig,
} from "../project/types";
import type { EventSink } from "../runtime/events";
import type { RuntimePlatform, StorageFactory, StorageFactoryOptions } from "../platform/types";
import type { RunsClearOptions, RunsQueryFilterOptions, RunsRetentionPolicy, RuntimeStorage, ScopedRunCleanup, StateEntry } from "../storage/types";
import type { Clock } from "../storage/clock";
import type { ConfigValueView, ListRunsOptions, StateScopeOptions } from "../service/types";

import type { PackageIdentity } from "../runtime/identity";

export type { ConfigValueView, ListRunsOptions, PackageIdentity, RuntimePlatform, StateScopeOptions, StorageFactory, StorageFactoryOptions };

/**
 * 宏包信息契约。
 */
export interface PackageInfo {
  /** 包唯一标识 */
  id: string;
  /** 包名称 */
  name: string;
  /** 包语义化版本号 */
  version: string;
  /** 包描述信息 */
  description?: string;
  /** 包根目录绝对物理路径 */
  packageRoot?: string;
  /** Action 脚本文件目录 */
  actionsDir?: string;
  /** Playbook SOP 文档目录 */
  playbooksDir?: string;
  /** 声明的项目依赖配置项清单 */
  config?: Record<string, ConfigItemDefinition>;
  /** 动作总数统计 */
  actionsCount?: number;
  /** 规程总数统计 */
  playbooksCount?: number;
  /** 动作标识符列表 */
  actions?: string[];
  /** 规程标识符列表 */
  playbooks?: string[];
}

/**
 * Action 简要摘要条目。
 */
export interface ActionSummary {
  /** Action 唯一标识 */
  id: string;
  /** 所属包唯一标识 */
  packageId?: string;
  /** Action 描述信息 */
  description?: string;
  /** 标签列表 */
  tags?: string[];
  /** 入口文件相对路径 */
  entry?: string;
  /** 协议注解元数据 */
  annotations?: Record<string, unknown>;
  /** 静态依赖的 Action 列表 */
  uses?: string[];
  /** 输入模式规范 */
  inputSchema?: Record<string, unknown> | boolean;
  /** 输出模式规范 */
  outputSchema?: Record<string, unknown> | boolean;
  /**
   * 有效执行策略（动作声明、包声明、direct 依次求值）。
   * 本地包与外部虚拟包始终携带；旧远端未转发该字段时缺省，消费方按 direct 处理。
   */
  execution?: ActionExecutionPolicy;
  /** 有效执行策略的来源 */
  executionSource?: ActionExecutionPolicySource;
  /**
   * 清单动作项声明的会话入口角色（仅第三版清单，有效 execution 为 required）。
   * 只描述配置，不承诺当前宿主具备会话能力；旧清单、外部虚拟包与旧远端不带该字段。
   */
  session?: ActionSessionRole;
}

/**
 * Action 完整规范说明契约。
 */
export interface ActionSpec {
  /** Action 唯一标识 */
  id: string;
  /** 所属包唯一标识 */
  packageId?: string;
  /** Action 描述信息 */
  description?: string;
  /** 输入模式规范 */
  inputSchema?: Record<string, unknown> | boolean;
  /** 输出模式规范 */
  outputSchema?: Record<string, unknown> | boolean;
  /** 标签列表 */
  tags?: string[];
  /** 协议注解元数据 */
  annotations?: Record<string, unknown>;
  /** 静态依赖的 Action 列表 */
  uses?: string[];
  /** 入口文件相对路径 */
  entry?: string;
  /** 入口文件物理绝对路径 */
  filePath?: string;
  /**
   * 有效执行策略（动作声明、包声明、direct 依次求值）。
   * 本地包与外部虚拟包始终携带；旧远端未转发该字段时缺省，消费方按 direct 处理。
   */
  execution?: ActionExecutionPolicy;
  /** 有效执行策略的来源 */
  executionSource?: ActionExecutionPolicySource;
  /**
   * 清单动作项声明的会话入口角色（仅第三版清单，有效 execution 为 required）。
   * 只描述配置，不承诺当前宿主具备会话能力；旧清单、外部虚拟包与旧远端不带该字段。
   */
  session?: ActionSessionRole;
}

/**
 * Action 列表检索查询选项。
 */
export interface ListActionsOptions {
  /** 标签筛选过滤列表 */
  tags?: string[];
  /** 模糊检索关键词（匹配标识或描述） */
  query?: string;
  /** 标识前缀过滤 */
  prefix?: string;
}

/**
 * 对 Action 摘要列表应用统一的检索过滤（标签、模糊关键词与标识前缀）。
 *
 * PackageRuntime 与 Host 两级列表查询的单一事实源：
 * 两处过滤块逐字相同，收敛后调用方仅需在外层叠加各自的特有逻辑
 * （Host 版在过滤前额外完成可见性筛选与跨包限定名改写）。
 */
export function applyActionSummaryFilters<
  T extends { id: string; description?: string; tags?: string[] }
>(summaries: readonly T[], options?: ListActionsOptions): T[] {
  let results = summaries as T[];

  if (options?.tags && options.tags.length > 0) {
    results = results.filter((s) =>
      options.tags!.every((t) => s.tags?.includes(t))
    );
  }

  if (options?.query) {
    const q = options.query.toLowerCase();
    results = results.filter(
      (s) =>
        s.id.toLowerCase().includes(q) ||
        (s.description && s.description.toLowerCase().includes(q))
    );
  }

  if (options?.prefix) {
    results = results.filter((s) => s.id.startsWith(options.prefix!));
  }

  return results;
}

/**
 * Playbook 规程简要摘要条目。
 */
export interface PlaybookSummary {
  /** Playbook 唯一标识 */
  id: string;
  /** 所属包唯一标识 */
  packageId?: string;
  /** Playbook 描述信息 */
  description?: string;
  /** 规程所依赖或调用的 Action 列表 */
  actions?: string[];
  /** 物理源文件路径 */
  filePath?: string;
}

/**
 * Playbook 规程完整规范说明契约。
 */
export interface PlaybookSpec {
  /** Playbook 唯一标识 */
  id: string;
  /** 所属包唯一标识 */
  packageId?: string;
  /** Playbook 描述信息 */
  description?: string;
  /** 规程所依赖或调用的 Action 列表 */
  actions?: string[];
  /** Markdown 正文规程操作指南内容 */
  content: string;
  /** 物理源文件路径 */
  filePath?: string;
}

/**
 * 持久化状态读写操作选项。
 */
export interface StateOptions {
  /** 状态隔离命名空间 */
  namespace?: string;
  /** 存活有效期（秒），仅在设置状态时生效 */
  ttl?: number;
}

/**
 * PackageRuntime 初始化公开配置选项（面向用户与外部配置）。
 */
export interface PackageRuntimeOptions {
  /** 项目根目录绝对物理路径 */
  packageRoot?: string;
  /** 项目配置文件 (actiondock.json) 对象 */
  projectConfig?: ProjectConfig;
  /** 数据持久化存储目录 */
  dataDir?: string;
  /** 自定义家目录绝对路径 */
  customHome?: string;
  /** 是否采用纯内存运行模式 */
  inMemory?: boolean;
  /** 显式注入或预注册的 Action 集合 */
  actions?:
    | Map<string, ActionDefinition>
    | Array<{ id: string; action: ActionDefinition } | (ActionDefinition & { id: string })>
    | Record<string, ActionDefinition>;
  /** 仅支持当前包局部 Action 的动态解析委托函数 */
  actionResolver?: LocalActionResolver;
  /**
   * 是否以数据目录持有者身份打开存储：true 时构造阶段收割遗留非终态运行记录。
   * 默认 true（PackageRuntime 主路径即持有者）；外部工具创建旁观视图时置 false。
   */
  recoverOrphans?: boolean;
  /** 临时配置覆写字典 */
  configOverrides?: Record<string, unknown>;
  /** 宿主所有者标识 */
  ownerId?: string;
  /** 最大并发活跃运行数 */
  maxActiveRuns?: number;
  /** 最大调用嵌套深度 */
  maxCallDepth?: number;
  /** 最大子任务数限制 */
  maxSubRuns?: number;
  /** 显式注入的运行时平台适配 */
  platform?: RuntimePlatform;
  /** 日志记录器 */
  logger?: Logger;
  /** 时钟源 */
  clock?: Clock;
  /** 进程执行器 */
  process?: ProcessAPI;
  /** 是否暴露调试与物理路径信息 */
  exposeDebugInfo?: boolean;
}

/**
 * PackageRuntime 内部装配选项（框架内部接线与依赖注入）。
 *
 * 普通公开 API 仅暴露 PackageRuntimeOptions，此选项仅在 Host 容器或核心测试装配时使用。
 */
export interface PackageRuntimeInternalOptions extends PackageRuntimeOptions {
  /** 显式注入的包物理与快照身份标识值对象 */
  identity?: PackageIdentity;
  /** 显式注入的项目级运行时存储实例 */
  storage?: RuntimeStorage;
  /** 显式注入的全局运行时存储实例（优先级最高） */
  globalStorage?: RuntimeStorage;
  /**
   * Host 共享全局存储提供函数（同步求值，首次需要时才调用）。
   * 优先级低于显式 globalStorage 注入，高于包自建全局库；
   * 提供函数必须同步，因 RuntimeConfig 与 ctx.config.get() 的读取契约是同步的。
   */
  globalStorageProvider?: () => RuntimeStorage;
  /** 显式注入的事件接收器 */
  eventSink?: EventSink;
  /** 子任务动作调用委托器 */
  actionInvoker?: ActionInvoker;
  /** 执行宿主会话标识 */
  hostSessionId?: string;
}

export type PackageRunQueryOptions = ListRunsOptions & Pick<RunsQueryFilterOptions, "actionIds">;

/**
 * 单个 Action Package 的运行时领域契约（PackageRuntime）。
 *
 * 铁律 1 执行主链核心节点：
 * Host -> Resolution -> PackageRuntime -> ExecutionService -> ActionRunner -> Action
 */
export interface PackageRuntime {
  /** 包唯一物理与快照身份标识值对象（只在创建时生成一次） */
  readonly identity: PackageIdentity;
  /** 包唯一逻辑标识 */
  readonly packageId: string;
  /** 包物理实例标识 */
  readonly packageInstanceId?: string;
  /** 快照代次标识 */
  readonly generationId?: string;
  /** 包根目录绝对物理路径 */
  readonly packageRoot?: string;
  /** 项目配置对象（actiondock.json 解析结果） */
  readonly projectConfig: ProjectConfig;
  /** 是否采用纯内存运行模式 */
  readonly inMemory?: boolean;

  /**
   * 受信任内部调用方法（Host 或子任务执行主链调用入口）。
   * 委托内部 ExecutionService 执行，确保全生命周期指标与事件不发生分裂。
   */
  startInvocation(
    actionId: string,
    input: JsonValue,
    context: InvocationContext
  ): Promise<ExecutionTicket>;

  /** 获取当前包元数据信息 */
  info(options?: { exposeDebugInfo?: boolean }): Promise<PackageInfo>;

  /** 静态列出当前包中所有可用的 Action 摘要 */
  listActions(options?: ListActionsOptions): Promise<ActionSummary[]>;

  /** 静态查询并返回指定 Action 的规范结构与模式定义 */
  describeAction(id: string): Promise<ActionSpec>;

  /** 静态列出当前包中所有可用的 Playbook 摘要 */
  listPlaybooks(): Promise<PlaybookSummary[]>;

  /** 静态查询并返回指定 Playbook 的规范内容与操作指南 */
  describePlaybook(id: string): Promise<PlaybookSpec>;

  /** 同步执行指定 Action 并等待终态结果（仅接受本包短标识） */
  runAction(
    id: string,
    input: JsonValue,
    options?: RunOptions
  ): Promise<ExecutionResult>;

  /** 异步启动指定 Action 并立即返回任务执行票据（仅接受本包短标识） */
  startAction(
    id: string,
    input: JsonValue,
    options?: RunOptions
  ): Promise<ExecutionTicket>;

  /** 返回历史动作标识。undefined 表示存储无法下推 actionIds。 */
  listRunActionIds?(signal?: AbortSignal): Promise<string[] | undefined>;

  /** 查询任务执行记录列表 */
  listRuns(options?: PackageRunQueryOptions): Promise<RunRecord[]>;

  /** 统计符合条件的任务执行记录总数 */
  countRuns?(options?: PackageRunQueryOptions): Promise<number>;

  /** 查询指定运行标识的记录详情 */
  getRun(runId: string): Promise<RunRecord | undefined>;

  /** 取消指定在运行的任务 */
  cancelRun(runId: string, reason?: string): Promise<CancelResult>;

  /** 清空历史任务运行记录 */
  clearRuns(options?: {
    actionId?: string;
    status?: string;
    olderThanMs?: number;
    keep?: number;
  }): Promise<number>;

  /** 按保留策略清理过期及超额的终态运行记录（基于时间与数量策略） */
  cleanExpiredRuns?(policy?: RunsRetentionPolicy): Promise<number>;
  clearScopedRuns?(options: RunsClearOptions, scope: ScopedRunCleanup): Promise<number>;
  cleanExpiredScopedRuns?(policy: RunsRetentionPolicy, scope: ScopedRunCleanup): Promise<number>;

  /** 订阅指定运行的事件流 */
  events(
    runId: string,
    options?: { after?: number | string; signal?: AbortSignal; maxQueueSize?: number }
  ): AsyncIterable<ExecutionEvent>;

  /** 列出当前包的所有配置安全视图 */
  listConfig(): Promise<ConfigValueView[]>;

  /** 获取指定配置项的安全视图（按五层优先级链解析） */
  getConfig(key: string): Promise<ConfigValueView>;

  /** 写入持久化配置项 */
  setConfig(key: string, value: JsonValue): Promise<void>;

  /** 原子写入当前包的多个持久化配置项 */
  setConfigs?(entries: Record<string, JsonValue>): Promise<void>;

  /** 删除持久化配置项 */
  deleteConfig(key: string): Promise<boolean>;

  /** 获取指定持久化状态值 */
  getState<T extends JsonValue = JsonValue>(
    key: string,
    options?: StateScopeOptions
  ): Promise<T | undefined>;
  getState<T extends JsonValue = JsonValue>(
    actionId: string,
    key: string,
    options?: StateScopeOptions
  ): Promise<T | undefined>;

  /** 写入指定持久化状态值 */
  setState<T extends JsonValue = JsonValue>(
    key: string,
    value: T,
    options?: StateScopeOptions
  ): Promise<void>;
  setState<T extends JsonValue = JsonValue>(
    actionId: string,
    key: string,
    value: T,
    options?: StateScopeOptions
  ): Promise<void>;

  /** 删除指定持久化状态项 */
  deleteState(
    key: string,
    options?: StateScopeOptions
  ): Promise<boolean>;
  deleteState(
    actionId: string,
    key: string,
    options?: StateScopeOptions
  ): Promise<boolean>;

  /** 显式获取指定 Action 命名空间的状态值 */
  getActionState<T extends JsonValue = JsonValue>(
    actionId: string,
    key: string,
    options?: StateScopeOptions
  ): Promise<T | undefined>;

  /** 显式写入指定 Action 命名空间的状态值 */
  setActionState<T extends JsonValue = JsonValue>(
    actionId: string,
    key: string,
    value: T,
    options?: StateScopeOptions
  ): Promise<void>;

  /** 显式删除指定 Action 命名空间的状态项 */
  deleteActionState(
    actionId: string,
    key: string,
    options?: StateScopeOptions
  ): Promise<boolean>;

  /** 列出所有状态键 */
  listStateKeys(
    options?: StateScopeOptions
  ): Promise<string[]>;
  listStateKeys(
    actionId?: string,
    options?: StateScopeOptions
  ): Promise<string[]>;

  /** 清空指定持久化状态项 */
  clearState(
    options?: StateScopeOptions
  ): Promise<number>;
  clearState(
    actionId?: string,
    options?: StateScopeOptions
  ): Promise<number>;

  /** 列出当前包在存储中的状态条目（含完整元数据） */
  listStateEntries?(options?: any): Promise<StateEntry[]>;

  /** 优雅关闭应用并收尾清理所有底层资源（drain 为 true 时先在宽限期内自然排水，再释放资源） */
  close(options?: { graceMs?: number; drain?: boolean }): Promise<void>;
}

/**
 * 宿主托管专用内部运行时契约。
 */
export interface HostManagedPackageRuntime extends PackageRuntime {
  setActionInvoker(invoker?: ActionInvoker): void;
  /**
   * 内部存储准备入口（Host 持有者路径预热专用）：打开包存储并完成运行记录恢复，
   * 只扩展内部装配契约，不加入公共服务端口。
   */
  prepareResources?(): Promise<void>;
}
