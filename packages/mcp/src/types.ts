import type { ActionDockService } from "@actiondock/core";
import type {
  ActionDockHost,
  ServerTlsOptions,
} from "@actiondock/core/server";
import type {
  PackageRuntime,
  RuntimePlatform,
  RuntimeStorage,
} from "@actiondock/core/package";
import type { UpstreamMcpConnector } from "@actiondock/core/upstream";
import type { ActionDefinition, RunOrigin } from "@actiondock/sdk";
import type {
  PerRequestResponseMode,
  ServerEventBus,
  ServerNotifier,
} from "@modelcontextprotocol/server";
import type { BridgeProtocolEra, BridgeSessionRegistry } from "./bridge-registry";

/**
 * MCP 工具暴露模式：
 * - flat（默认）：将视图授权的全部动作直接映射为独立 MCP Tool；
 * - gateway：恒定仅注册 search_actions / describe_action / run_action / read_playbook 四个正交元工具。
 */
export type McpExposureMode = "flat" | "gateway";

/**
 * ActionDock MCP 适配层初始化选项。
 * 统一以 service（及可选 host, runtime）为核心。
 */
export interface ActionDockMcpOptions {
  /** 目标 ActionDockService 标准服务端口实例 */
  service?: ActionDockService;
  /** 目标 ActionDockHost 宿主实例 */
  host?: ActionDockHost;
  /** 目标 PackageRuntime 应用运行时实例 */
  runtime?: PackageRuntime;
  /** 单个目标项目根目录 */
  projectRoot?: string;
  /** 多个项目根目录（用于多包聚合提供） */
  projectRoots?: string[];
  /** 目标 Package ID */
  packageId?: string;
  /** 多个 Package ID 列表 */
  packageIds?: string[];
  /** 整包授权白名单列表；与动作授权取并集，独立 * 显式授予全部，省略或空数组不增加授权 */
  packageAllowlist?: string[];
  /** 全限定 packageId/actionId 精确动作授权白名单列表；与整包授权取并集，省略或空数组不增加授权 */
  actionAllowlist?: string[];
  /** 是否聚合暴露全局 Registry 中的所有 Package */
  all?: boolean;
  /** 自定义家目录路径 */
  customHome?: string;
  /** 自定义全局数据存储目录 */
  dataDir?: string;
  /** 运行时底层平台适配（如提供 NodeProcessDriver 的平台实例） */
  platform?: RuntimePlatform;
  /** 配置动态覆盖项 */
  configOverrides?: Record<string, unknown>;
  /** 单个 Tool 执行超时时间（毫秒） */
  timeoutMs?: number;
  /** 预加载的 Action 集合（单元测试或内存模式使用） */
  actions?:
    | Map<string, ActionDefinition>
    | Array<{ id: string; action: ActionDefinition } | (ActionDefinition & { id: string })>
    | Record<string, ActionDefinition>;
  /** 底层存储实例（单元测试或特定场景注入） */
  storage?: RuntimeStorage;
  /**
   * 是否由适配层接管外部注入 storage 的生命周期。
   * 默认 false：外部注入的 storage 由注入方自行管理，适配层不具备 close 语义；
   * 置为 true 时透传原始实例，随 service.close() 级联关闭。
   */
  ownStorageLifecycle?: boolean;
  /**
   * 实例 close 是否级联关闭 service 门面。
   * 默认 false：适配层产物可能被 SDK 传输层按请求（或按连接）创建与销毁，
   * 级联语义会误杀共享 service，生命周期统一由外层入口的 stop/cleanup 收敛；
   * 仅在调用方自行持有实例并需要一次 close 同时释放 service 时置 true。
   */
  cascadeServiceClose?: boolean;
  /**
   * 运行来源追踪快照（若由受信任的服务端执行绑定）。
   */
  origin?: RunOrigin;
  /**
   * 工具暴露模式（默认 flat，传 gateway 启用四元工具检索网关）。
   */
  exposure?: McpExposureMode;
  /**
   * 当前服务器实例服务的协议时代提示（供反向桥接能力判定使用）。
   */
  protocolEra?: BridgeProtocolEra;
  /**
   * 显式反向桥接会话注册表（默认使用进程单例 bridgeSessionRegistry）。
   */
  bridgeRegistry?: BridgeSessionRegistry;
  /**
   * 可选外部 MCP 上游连接器实例；省略时由 service-resolver 原位构造 DefaultUpstreamMcpConnector
   * （保持 STDIO 双进程物理隔离，避免向 CLI 子进程传入不可序列化内存对象）。
   */
  upstreamConnector?: UpstreamMcpConnector;
  /**
   * 是否装载 `upstreams.json` 中全部已启用的外部 MCP 上游虚拟包。
   * 当 `all: true` 时默认开启；显式通过 `packageId` / `packageIds` / 白名单引用 `mcp.<name>` 时按需自动识别装载。
   */
  loadUpstreams?: boolean;
}

/**
 * HTTP 传输协议安全配置项。
 */
export interface HttpSecurityOptions {
  host?: string;
  port?: number;
  token?: string;
  allowInsecureNoAuth?: boolean;
  allowQueryToken?: boolean;
  allowInsecureHttp?: boolean;
  corsOrigins?: string[];
  maxBodyBytes?: number;
  /** 是否启用回环 Host/Origin 防 DNS Rebinding 校验（回环地址默认开启） */
  enforceLoopbackProtection?: boolean;
  /** 服务端 TLS/HTTPS 安全传输选项 */
  tls?: ServerTlsOptions;
}

export interface ActionDockMcpHttpOptions
  extends Omit<ActionDockMcpOptions, "host">,
    Omit<HttpSecurityOptions, "host"> {
  host?: string | ActionDockHost;
  /** 可选共享事件总线（未传则内部创建 InMemoryServerEventBus 供双代次共享） */
  bus?: ServerEventBus;
  /** 2026 modern 响应模式（默认 auto） */
  responseMode?: PerRequestResponseMode;
  /** SSE 保活心跳间隔（默认 15000ms） */
  keepAliveMs?: number;
  /** 2025 有状态会话空闲超时（默认 30 分钟 = 1800000ms） */
  idleTimeoutMs?: number;
  /** 2025 有状态会话最大并发上限（默认 256） */
  maxSessions?: number;
  /** 2026 subscriptions/listen 最大订阅上限 */
  maxSubscriptions?: number;
}

export interface ActionDockMcpHttpServerInstance {
  port: number;
  host: string;
  url: string;
  service: ActionDockService;
  /** 共享事件总线（同时驱动 2026 订阅与 2025 有状态会话对账） */
  bus?: ServerEventBus;
  /** 目录变更广播门面 */
  notify?: ServerNotifier;
  stop: () => Promise<void>;
}

