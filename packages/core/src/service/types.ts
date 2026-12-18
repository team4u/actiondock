import type {
  ActionRef,
  ExecutionEvent,
  ExecutionResult,
  JsonValue,
  RunOrigin,
  RunRecord,
} from "@actiondock/sdk";
import type {
  ActionSpec,
  ActionSummary,
  ListActionsOptions,
  PackageInfo,
  PackageRuntime,
  PackageRuntimeOptions,
  PlaybookSpec,
  PlaybookSummary,
} from "../package/types";
import type {
  CancelResult,
  ExecutionTicket,
} from "../execution/types";
import type { ActionDockHostOptions } from "../host/types";
import type { LocalPackagePreparer } from "../invocation/types";
import type { EventSinkSubscribeOptions } from "../runtime/events";
import type { RuntimePlatform } from "../platform/types";
import type { RunOriginFilter, RunsClearOptions, RunsRetentionPolicy, ScopedRunCleanup, StateEntry } from "../storage/types";
import type { ActionBindings } from "../invocation/bindings";
import {
  PROTOCOL_UNSUPPORTED,
  SERVICE_RESULT_UNKNOWN,
  SERVICE_CLOSED,
} from "../errors";

/**
 * 共享执行目标身份。
 *
 * 由 CLI 依据本机注册表中的唯一包来源与本地清单计算，随 `run` / `start` 请求
 * 交给回环共享服务；服务端在受理前核对实例、注册来源、版本与摘要。
 * 请求不传明文路径，`sourceDigest` 只用于同机来源比对，不是授权凭据。
 */
export interface SharedExecutionTarget {
  /** 调用方验活通过的服务实例标识 */
  instanceId: string;
  /** 目标包唯一标识 */
  packageId: string;
  /** 本地清单版本（缺省按包加载规则采用 0.1.0） */
  version: string;
  /** 本地清单摘要（computeManifestDigest） */
  manifestDigest: string;
  /** 已登记包真实根路径摘要（computeSourceDigest） */
  sourceDigest: string;
}

/**
 * 公开运行控制选项（RunOptions）。
 * 面向外部调用方的公开契约，彻底剥离内部 Lineage 字段，严禁污染内部运行时状态。
 */
export interface RunOptions {
  /** 外部传入的 AbortSignal 取消信号 */
  signal?: AbortSignal;
  /** 最大超时时间（毫秒） */
  timeoutMs?: number;
  /** 执行级临时配置覆盖字典 */
  config?: Record<string, JsonValue>;
  /** 幂等请求标识 */
  requestId?: string;
  /** 运行来源追踪快照 */
  origin?: RunOrigin;
  /** 受信任的入口在入队前核对访问版本，执行中仅用于新的租约操作。 */
  isAccessCurrent?: () => boolean;
  /**
   * 共享执行目标校验结构。仅由远端连接端口随请求发送给回环共享服务的 REST 入口，
   * 本地宿主执行不消费该字段；普通调用保持原行为。
   */
  sharedTarget?: SharedExecutionTarget;
  /**
   * 会话引用：续用或关闭已存在的会话租约，只允许续用已有实例。
   * 由会话入口在鉴权后透传，宿主按自身保存的租约与原代次校验，不按客户端声称的代次分派；
   * 远端客户端发送前必须确认目标发布独立的会话租约能力，旧服务不会被静默忽略。
   */
  sessionId?: string;
}

/**
 * 统一协议版本常量。
 */
export const ACTIONDOCK_PROTOCOL_VERSION = "2.0";

/**
 * 服务端/通信协议错误码常量（单一事实源引用自 errors.ts）。
 */
export { PROTOCOL_UNSUPPORTED, SERVICE_RESULT_UNKNOWN, SERVICE_CLOSED };

/**
 * 配置来源契约（单一事实源）。
 * 仅表达当前生效配置值的实际来源，不混入传输方式或作用域显示别名：
 * override 为运行时固定覆盖或单次调用覆盖，package 为包级持久化，global 为全局持久化，
 * env 为环境变量命中，default 为清单声明且真实生效的默认值。
 * 无任何生效值时为 null，不得用 default 伪装。
 */
export const CONFIG_SOURCES = ["override", "package", "global", "env", "default"] as const;

/** 配置来源类型；由来源元组派生，枚举值单一事实源。 */
export type ConfigSource = (typeof CONFIG_SOURCES)[number];

/**
 * 配置项安全视图契约。
 * 屏蔽敏感配置原文，仅暴露是否已配置、是否为秘密及实际解析来源。
 */
export interface ConfigValueView {
  /** 配置项键名 */
  key: string;
  /** 是否来自显式来源（override/package/global/env）；default 与未配置（source null）均为 false */
  configured: boolean;
  /** 声明含敏感字段或实际发生保守隐藏；不代表整个值不可见 */
  secret: boolean;
  /** 配置值实际解析来源；无任何生效值时为 null */
  source: ConfigSource | null;
  /** 管理侧安全值；顶层敏感时不提供原值 */
  value?: JsonValue;
  /** 标准 JSON Pointer 隐藏路径；根为 ""，未发生隐藏时为空 */
  redactedPaths: string[];
}

/**
 * 状态作用域与筛选控制选项。
 */
export interface StateScopeOptions {
  /** 显式绑定的 Action 标识 */
  actionId?: string;
  /** 显式子命名空间（相对于 Action 根命名空间） */
  namespace?: string;
  /** 存活有效期（秒），仅在写入状态时生效 */
  ttl?: number;
  /** 键名前缀过滤匹配 */
  prefix?: string;
  /** 是否清空所有条目 */
  all?: boolean;
  /** 是否返回完整条目详情 */
  detail?: boolean;
}

/**
 * 任务运行记录列表查询选项。
 */
export interface ListRunsOptions extends RunOriginFilter {
  /** 目标包唯一标识 */
  packageId?: string;
  /** Action 动作唯一标识 */
  actionId?: string;
  /** 运行终态状态筛选 */
  status?: string;
  /** 运行通道筛选（如 http、mcp） */
  channel?: string;
  /** 服务视图名称筛选（如 default、admin） */
  view?: string;
  /** 起始时间筛选（UTC ISO 8601 或时间戳字符串，匹配 startedAt >= since） */
  since?: string;
  /** 截止时间筛选（UTC ISO 8601 或时间戳字符串，匹配 startedAt <= until） */
  until?: string;
  /** 根运行标识筛选 */
  rootRunId?: string;
  /** 父运行标识筛选 */
  parentRunId?: string;
  /** 模糊意图检索模式 */
  intent?: string;
  /** 幂等请求标识集合（经 idempotency_keys 反查关联运行记录） */
  requestIds?: string[];
  /** 偏移游标条数（跳过的记录数） */
  offset?: number;
  /** 最大返回记录条数限制 */
  limit?: number;
  /** 是否需要附带总数统计 */
  withTotal?: boolean;
  /** 取消信号，用于中止读取请求 */
  signal?: AbortSignal;
  /** 包白名单过滤集合（可选） */
  packageAllowlist?: string[];
}

/**
 * 运行记录读取控制选项。
 */
export interface RunReadOptions {
  /** 取消信号，用于中止读取请求 */
  signal?: AbortSignal;
}

/**
 * 远程服务连接配置选项。
 */
export interface RemoteServiceOptions {
  /** 远端 ActionDock 服务 HTTP 根地址 */
  serverUrl: string;
  /** 鉴权 Bearer Token（可选） */
  token?: string;
  /** 是否允许向非回环地址发送明文 HTTP 请求（默认 false） */
  allowInsecureHttp?: boolean;
  /** 是否跳过 TLS 证书合法性校验（用于局域网自签证书） */
  insecure?: boolean;
  /** 自定义底层 HTTP 调度器（平台中立） */
  dispatcher?: unknown;
  /** 请求超时时间（毫秒） */
  timeoutMs?: number;
  /** 轮询等待基准底线超时时间（毫秒，默认 60000ms） */
  baseTimeoutMs?: number;
  /** 是否启用配置与状态管理端口（默认 true） */
  enableManagement?: boolean;
}

/**
 * 资产与元数据发现服务端口。
 */
export interface DiscoveryPort {
  /** 列出已注册的所有宏包元数据 */
  listPackages(): Promise<PackageInfo[]>;
  /** 列出所有可用的 Action 摘要 */
  listActions(options?: ListActionsOptions): Promise<ActionSummary[]>;
  /** 查询指定 Action 的规范结构与模式定义 */
  describeAction(ref: ActionRef | string): Promise<ActionSpec>;
  /** 列出可用的 Playbook 规程摘要 */
  listPlaybooks(options?: { intent?: string; package?: string }): Promise<PlaybookSummary[]>;
  /** 查询指定 Playbook 的规范内容与操作指南 */
  describePlaybook(id: string): Promise<PlaybookSpec>;
}

/**
 * Action 执行调用服务端口。
 */
export interface ExecutionPort {
  /** 同步执行指定 Action 并等待终态结果 */
  run(
    ref: ActionRef | string,
    input?: unknown,
    options?: RunOptions
  ): Promise<ExecutionResult>;
  /** 异步启动指定 Action 并立即返回任务执行票据 */
  start(
    ref: ActionRef | string,
    input?: unknown,
    options?: RunOptions
  ): Promise<ExecutionTicket>;
}

/**
 * 运行事件订阅控制选项。
 */
export interface RunEventSubscriptionOptions extends EventSinkSubscribeOptions {}

/**
 * 任务执行事件流服务端口。
 */
export interface EventsPort {
  /** 订阅指定运行的事件流 */
  events(runId: string, options?: RunEventSubscriptionOptions): AsyncIterable<ExecutionEvent>;
}

/**
 * 任务运行记录管理服务端口。
 */
export interface RunsPort {
  /** 查询任务执行记录列表 */
  list(query?: ListRunsOptions, options?: RunReadOptions): Promise<RunRecord[]>;
  /** 统计符合条件的任务执行记录总数 */
  count?(query?: ListRunsOptions, options?: RunReadOptions): Promise<number>;
  /** 查询指定运行标识的记录详情 */
  get(runId: string, options?: RunReadOptions): Promise<RunRecord | undefined>;
  /** 取消指定在运行的任务 */
  cancel(runId: string, reason?: string): Promise<CancelResult>;
  /** 清空历史任务运行记录 */
  clear?(options?: {
    packageId?: string;
    actionId?: string;
    status?: string;
    olderThanMs?: number;
    keep?: number;
  }): Promise<number>;
  /** 按保留策略清理过期及超额的终态运行记录（基于时间与数量策略） */
  cleanExpired?(policy?: RunsRetentionPolicy): Promise<number>;
  /** 网络服务清理必须通过能在存储层核对归属的端口。 */
  clearScoped?(options: RunsClearOptions & { packageId?: string }, scope: ScopedRunCleanup): Promise<number>;
  cleanExpiredScoped?(policy: RunsRetentionPolicy, scope: ScopedRunCleanup): Promise<number>;
}

/**
 * 配置项管理服务端口。
 */
export interface ConfigPort {
  /** 获取指定包的单项配置安全视图 */
  get(packageId: string, key: string): Promise<ConfigValueView>;
  /** 写入或覆盖指定包的配置项 */
  set(packageId: string, key: string, value: JsonValue): Promise<void>;
  /** 在同一作用域内原子替换多个配置项。仅由支持原子批量写入的服务实现。 */
  setMany?(packageId: string, entries: Record<string, JsonValue>): Promise<void>;
  /** 删除指定包的指定配置项 */
  delete(packageId: string, key: string): Promise<boolean>;
  /** 列出指定包所有配置项的安全视图列表 */
  list(packageId: string): Promise<ConfigValueView[]>;
}

/**
 * 状态存储管理服务端口。
 */
export interface StatePort {
  /** 获取指定包指定动作的作用域状态值 */
  get<T extends JsonValue = JsonValue>(
    packageId: string,
    actionId: string,
    key: string,
    options?: StateScopeOptions
  ): Promise<T | undefined>;
  /** 写入指定包指定动作的作用域状态值 */
  set<T extends JsonValue = JsonValue>(
    packageId: string,
    actionId: string,
    key: string,
    value: T,
    options?: StateScopeOptions
  ): Promise<void>;
  /** 删除指定包指定动作的作用域状态项 */
  delete(
    packageId: string,
    actionId: string,
    key: string,
    options?: StateScopeOptions
  ): Promise<boolean>;
  /** 列出指定包指定动作在存储中的状态键名列表 */
  list(
    packageId: string,
    actionId?: string,
    options?: StateScopeOptions
  ): Promise<string[]>;
  /** 清空指定包指定动作在存储中的状态条目 */
  clear(
    packageId: string,
    actionId?: string,
    options?: StateScopeOptions
  ): Promise<number>;
  /** 列出指定包在存储中的状态条目（含完整元数据） */
  listEntries?(packageId: string, options?: any): Promise<StateEntry[]>;
}

/**
 * ActionDock 统一聚合服务端口契约。
 */
export interface ActionDockService {
  /** 获取所有包的基础信息概览 */
  info(): Promise<PackageInfo[]>;
  /** 发现服务端口 */
  discovery: DiscoveryPort;
  /** 执行服务端口 */
  execution: ExecutionPort;
  /** 运行记录服务端口 */
  runs: RunsPort;
  /** 执行事件流服务端口（可选，若通道不支持流式事件则为 undefined） */
  events?: EventsPort;
  /** 管理服务端口（可选，若服务端未开启管理能力则为 undefined） */
  management?: {
    config: ConfigPort;
    state: StatePort;
  };
  /** 关闭服务并释放底层关联资源 */
  close(options?: { timeoutMs?: number; graceMs?: number }): Promise<void>;
}

/**
 * 创建 ActionDock 本地服务选项。
 */
export interface CreateActionDockOptions {
  /** 按调用方包覆盖运行时命名绑定，不改变动作引用与 uses 声明。 */
  actionBindings?: Readonly<Record<string, ActionBindings>>;
  /** 模式类型（可选） */
  type?: "local";
  /** 单包 PackageRuntime 初始化配置 */
  runtimeOptions?: PackageRuntimeOptions;
  /** 宿主 Host 初始化配置 */
  hostOptions?: ActionDockHostOptions;
  /** 当前工程根目录绝对路径 */
  projectRoot?: string;
  /** 是否自动加载当前工程（默认为 true） */
  autoLoadCurrentProject?: boolean;
  /** 预注册包配置列表（PackageRuntime 实例、PackageRuntimeOptions 配置或包目录绝对物理路径） */
  packages?: Array<PackageRuntime | PackageRuntimeOptions | string>;
  /** 自定义 ActionDock 家目录 */
  customHome?: string;
  /** 是否采用纯内存运行模式 */
  inMemory?: boolean;
  /** 自定义全局数据存储目录 */
  dataDir?: string;
  /** 是否扫描已软链接的外部包 */
  scanLinkedPackages?: boolean;
  /** 运行时平台适配 */
  platform?: RuntimePlatform;
  /** 是否以数据目录持有者身份打开本地存储 */
  recoverOrphans?: boolean;
  /** 是否开启管理端口（默认 true） */
  enableManagement?: boolean;
  /**
   * 是否允许执行依赖自动安装（主要控制启动与事务恢复中的依赖安装；
   * 本地包运行期准备由 prepareLocalPackage 注入器根据自身配置决定）。
   */
  allowInstall?: boolean;
  /** 本地包准备协调器回调 */
  prepareLocalPackage?: LocalPackagePreparer;
  /**
   * 是否以持久宿主身份承载动作（与 hostOptions.persistentHost 同义，便于直接传给工厂）。
   * 只应由真实的常驻服务装配注入；缺省为一次性执行入口，required 动作在业务代码前被拒绝。
   */
  persistentHost?: boolean;
}

/**
 * 连接 ActionDock 远程服务选项。
 *
 * 与 RemoteServiceOptions 字段同源：远程服务连接配置为单一事实源，
 * 此处仅放宽 serverUrl 必选性并补充独立家目录差异字段，公开形状不变。
 */
export interface ConnectActionDockOptions extends Omit<RemoteServiceOptions, "serverUrl"> {
  /** 远端 ActionDock 服务 HTTP 根地址（连接入口负责解析，此处可缺省） */
  serverUrl?: string;
  /** 自定义 ActionDock 家目录（用于读取自定义位置 profiles.json） */
  customHome?: string;
}
