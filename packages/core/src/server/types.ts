import type { ManagedAccessFilter, ManagedAccessIdentity } from "../runtime/managed-identity";
import type { ActionDockService } from "../service/types";
import type { SharedExecutionGate } from "../service/shared-target";
import type { McpDelegateContext } from "./mcp-endpoint";
import type { ServerIdleTracker } from "./registry";

export type {
  SharedExecutionAcceptance,
  SharedExecutionGate,
  SharedExecutionRequest,
} from "../service/shared-target";

export interface CoreHttpServerInstance {
  port: number;
  stop: (closeActiveConnections?: boolean, graceMs?: number) => void | Promise<void>;
  ready?: Promise<void>;
}

export interface ServerTlsOptions {
  /** TLS 证书内容（PEM 格式字符串或 Buffer） */
  cert?: string | Buffer;
  /** TLS 私钥内容（PEM 格式字符串或 Buffer） */
  key?: string | Buffer;
  /** TLS 证书文件绝对或相对路径 */
  certPath?: string;
  /** TLS 私钥文件绝对或相对路径 */
  keyPath?: string;
  /** CA 根证书或证书链内容/路径 */
  ca?: string | Buffer | Array<string | Buffer>;
  /** 私钥密码口令（若私钥被密码加密） */
  passphrase?: string;
}

/**
 * 单个虚拟投影视图（Virtual View）的配置选项。
 */
export interface ServerViewOptions {
  /** 视图唯一标识名称（若在 views 对象中配置则键名作为默认名称） */
  name?: string;
  /** 该视图独立的 Bearer Token 鉴权令牌 */
  token?: string;
  /** 启动时读取 Bearer Token 的环境变量名，与 token 互斥 */
  tokenEnv?: string;
  /** 整包授权列表，与动作授权取并集；空列表不授予权限，独立 * 显式授权全部 */
  packageAllowlist?: string[];
  /** 全限定 packageId/actionId 精确动作授权列表；空列表不授予权限 */
  actionAllowlist?: string[];
  /** 该视图是否开启配置与状态管理路由能力（默认关闭） */
  enableManagement?: boolean;
  /** 该视图是否启用一体化 MCP 协议支持（默认开启） */
  enableMcp?: boolean;
  /** 该视图自定义的 MCP 请求处理器钩子（可选，支持请求处理函数或接收视图策略的工厂函数） */
  mcpHandler?:
    | ((
        req: Request,
        view?: EffectiveServerPolicy,
        context?: McpDelegateContext
      ) => Promise<Response | null | undefined> | Response | null | undefined)
    | ((
        view: EffectiveServerPolicy
      ) => (
        req: Request,
        context?: McpDelegateContext
      ) => Promise<Response | null | undefined> | Response | null | undefined);
}

/**
 * 当前请求上下文生效的统一服务端安全策略。
 */
export interface EffectiveServerPolicy {
  /** 当前生效的视图名称（默认视图为 "default"） */
  viewName?: string;
  /** 受管模式下经鉴权的凭据与视图快照 */
  identity?: ManagedAccessIdentity;
  /** 受管令牌的显示名称。仅用于运行记录。 */
  tokenName?: string;
  /** 静态模式下当前生效的 Bearer Token 鉴权令牌 */
  token?: string;
  /** 当前生效的整包授权列表，独立 * 代表全部 */
  packageAllowlist?: string[];
  /** 当前生效的全限定精确动作授权列表，与整包授权取并集 */
  actionAllowlist?: string[];
  /** 当前生效的管理能力开关 */
  enableManagement?: boolean;
}

export interface ServerRestartRequest {
  instanceId: string;
  expectedVersion: string;
  automatic: boolean;
}

export interface ServerRestartPlan {
  instanceId: string;
  deferred: boolean;
  activate(): void;
}

/** 启动 ActionDock HTTP Runner 服务端的配置选项。 */
export interface ServerOptions {
  /** 受管服务的业务鉴权入口，每次请求使用当前凭据与视图。 */
  managedAccess?: {
    resolve(req: Request, viewName?: string): { policy: EffectiveServerPolicy; enableMcp: boolean } | null;
  };
  /** 根 /console 路径处理器，使用原始请求并独立实施安全校验。 */
  webHandler?: (req: Request) => Promise<Response | null>;
  /** 监听端口号（默认 5177） */
  port?: number;
  /** 绑定监听的主机地址（默认 "127.0.0.1"） */
  hostname?: string;
  /** 绑定监听的主机地址（hostname 的字符串别名） */
  host?: string;
  /** 关联的标准 ActionDockService 服务端口实例 */
  service?: ActionDockService;
  /** 用于 HTTP Bearer Token 鉴权的密钥令牌 */
  token?: string;
  /** 是否允许通过 URL 查询参数携带 Token 进行鉴权（默认 false，关闭以防泄露） */
  allowQueryToken?: boolean;
  /** 服务的项目根目录（可选，若未指定则自动向上查找或进入全局 Registry 模式） */
  projectRoot?: string;
  /** 自定义 ActionDock 用户家目录 */
  customHome?: string;
  /** 数据持久化存储目录 */
  dataDir?: string;
  /** 是否采用纯内存运行模式 */
  inMemory?: boolean;
  /** 是否允许非回环地址（如 0.0.0.0）在未配置 Token 的情况下启动（不安全） */
  allowInsecureNoAuth?: boolean;
  /** 是否启用回环 Host/Origin 防 DNS Rebinding 保护（监听回环地址时默认开启） */
  enforceLoopbackProtection?: boolean;
  /** 允许跨域请求的 CORS Origin 白名单列表 */
  corsOrigins?: string[];
  /** 整包授权列表，与动作授权取并集；空列表不授予权限，独立 * 显式授权全部 */
  packageAllowlist?: string[];
  /** 全限定 packageId/actionId 精确动作授权列表；空列表不授予权限 */
  actionAllowlist?: string[];
  /** 最大允许的请求体字节限制（默认 1MB，防 DoS） */
  maxBodyBytes?: number;
  /** 是否在 health 和 info 接口中透传本地 projectRoot 等调试路径 */
  exposeDebugInfo?: boolean;
  /** 是否启用一体化 MCP 协议支持（默认开启） */
  enableMcp?: boolean;
  /** 是否仅保留 MCP 协议、健康检查与运维控制路由（开启时所有 /api/v2/* REST 路由返回 404，默认 false） */
  mcpOnly?: boolean;
  /** 自定义 MCP 请求处理器钩子（若挂载则 /mcp 路由交由其处理，支持处理函数或接收视图策略的工厂函数） */
  mcpHandler?:
    | ((
        req: Request,
        view?: EffectiveServerPolicy,
        context?: McpDelegateContext
      ) => Promise<Response | null | undefined> | Response | null | undefined)
    | ((
        view: EffectiveServerPolicy
      ) => (
        req: Request,
        context?: McpDelegateContext
      ) => Promise<Response | null | undefined> | Response | null | undefined);
  /** 自定义 MCP 处理器工厂函数（可选，为每个视图创建独立处理器） */
  mcpHandlerFactory?: (
    view: EffectiveServerPolicy
  ) => (
    req: Request,
    context?: McpDelegateContext
  ) => Promise<Response | null | undefined> | Response | null | undefined;
  /** 可选注入的统一运行时底层平台 */
  platform?: import("../platform/types").RuntimePlatform;
  /** 是否显式开启配置与状态管理路由能力（默认关闭，关闭时返回 403） */
  enableManagement?: boolean;
  /** 是否扫描并加载外部链接包（默认在未指定 projectRoot 时为 true，指定时为 false） */
  scanLinkedPackages?: boolean;
  /** 服务端 TLS/HTTPS 安全传输选项 */
  tls?: ServerTlsOptions;
  /** 服务实例唯一标识（透传至 /health 响应供 PID + instanceId 验活防 PID 复用误判） */
  instanceId?: string;
  /** 活跃 HTTP 请求与 SSE 长流空闲追踪器（按需拉起共享实例空闲自退） */
  idleTracker?: ServerIdleTracker;
  /** 在已鉴权的业务请求进入 REST 或 MCP 前执行，例如检查包版本。 */
  beforeDispatch?: () => Promise<void>;
  /** 共享执行目标校验入口；缺省不发布共享执行能力，携带 sharedTarget 的请求按协议不支持拒绝。 */
  sharedExecution?: SharedExecutionGate;
  /**
   * 会话租约能力：仅在宿主运行时明确接线租约表后置为 true，`/health` 才发布 capabilities.sessionLeases，
   * REST 才受理 sessionId；缺省携带 sessionId 的请求按协议不支持拒绝，不被静默忽略。
   */
  sessionLeases?: boolean;
  /** HTTP 处理结果元数据，不包含 URL、请求头或请求体。 */
  onRequestComplete?: (entry: { method: string; status: number; durationMs: number }) => void;
  /** 额外的本机服务状态，经 GET /_control/status 返回。 */
  onStatus?: () => Promise<Record<string, unknown>>;
  /** 连接关闭后、宿主释放前收尾协议适配器和监听器。 */
  onClose?: () => Promise<void>;
  /** 控制路由 POST /_control/reload 触发的热重载回调 */
  onReload?: (
    payload?: Record<string, unknown>
  ) => Promise<Record<string, unknown> | void> | Record<string, unknown> | void;
  /** 控制路由 POST /_control/stop 触发的优雅停机回调 */
  onStop?: () => Promise<void> | void;
  /** 服务的命令行版本。嵌入式服务缺省报告核心版本。 */
  serverVersion?: string;
  /** 是否允许由新版的本机共享桥接触发自动切换。 */
  autoRestart?: boolean;
  /** 准备本机重启。确认接受请求后激活切换。 */
  onRestart?: (request: ServerRestartRequest) => Promise<ServerRestartPlan>;
  /**
   * 虚拟投影视图配置。
   * 支持对象字典形式 Record<string, ServerViewOptions> 或数组形式 ServerViewOptions[]。
   * 单端口上支持多视图独立隔离 Token、白名单与管理权限。
   */
  views?: Record<string, ServerViewOptions> | ServerViewOptions[];
}

/**
 * 路由处理统一上下文对象。
 */
export interface RouteContext {
  /** 涉及异步读取时在执行前复核受管凭据及其视图版本。 */
  isAccessCurrent?: () => boolean;
  req: Request;
  url: URL;
  pathname: string;
  corsHeaders: Record<string, string>;
  projectRoot: string | null;
  customHome?: string;
  service: ActionDockService;
  options: ServerOptions;
  activePolicy: EffectiveServerPolicy;
  viewPrefix?: string;
  draining?: () => boolean;
  mcpAvailable?: boolean;
  /** 实际到达本请求的对端地址（仅真实连接可得；视图命名空间请求沿用原始连接对端） */
  peerAddress?: string;
}

/**
 * 已启动的 ActionDock HTTP Runner 实例句柄。
 */
export interface ActionDockServerInstance {
  /** 关闭匹配旧凭据或视图版本的 HTTP 运行事件流。 */
  revokeManagedAccess(filter: ManagedAccessFilter): void;
  /** 实际监听的端口号 */
  port: number;
  /** 关联的 ActionDockService 服务端口实例 */
  service: ActionDockService;
  /** 服务端可访问的基础 URL（如 "http://127.0.0.1:5177"） */
  url: string;
  /** 服务就绪 Promise（可等待端口解析与监听建立） */
  ready?: Promise<void>;
  /** 优雅关闭服务端并释放底层资源 */
  stop: (options?: { graceMs?: number }) => Promise<void> | void;
}
