import { createHash, randomUUID } from "node:crypto";
import {
  ACTION_CANCELLED,
  ACTIONDOCK_VERSION,
  ActionDockError,
} from "@actiondock/core";
import {
  assertUpstreamTransportSecurity,
  DEFAULT_UPSTREAM_ALLOW_BRIDGE,
  inferUpstreamTransport,
  isHttpUpstreamConfig,
  requireUpstreamEntry,
  resolveDefaultUpstreamAuth,
  SERVICE_CLOSED,
  SERVICE_RESULT_UNKNOWN,
  syncUpstreamSnapshot,
  UPSTREAM_TOOL_ERROR,
  UPSTREAM_UNAVAILABLE,
  type HttpUpstreamServerConfig,
  type StdioUpstreamServerConfig,
  type SyncUpstreamSnapshotOptions,
  type UpstreamAuthContext,
  type UpstreamAuthResolver,
  type UpstreamBridgeCapability,
  type UpstreamCallToolOptions,
  type UpstreamCallToolResult,
  type UpstreamListToolsOptions,
  type UpstreamListToolsResult,
  type UpstreamLogNotification,
  type UpstreamMcpConnector,
  type UpstreamMcpContentBlock,
  type UpstreamRawTool,
  type UpstreamResolvedAuth,
  type UpstreamReverseRequest,
  type UpstreamReverseResponse,
  type UpstreamServerConfig,
  type UpstreamServerInfo,
  type UpstreamSnapshot,
  type UpstreamSnapshotDiff,
  type UpstreamTransportKind,
} from "@actiondock/core/upstream";
import {
  Client,
  getSupportedElicitationModes,
  ProtocolError,
  ProtocolErrorCode,
  SdkError,
  SdkErrorCode,
  StreamableHTTPClientTransport,
  type CallToolResult,
  type ClientCapabilities,
  type CreateMessageRequest,
  type ElicitRequestFormParams,
  type ElicitRequestURLParams,
  type FetchLike,
  type Implementation,
  type RequestOptions,
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  bridgeSessionRegistry,
  type BridgeSession,
  type BridgeSessionRegistry,
} from "./bridge-registry";

/** 默认单次工具调用超时（30 秒） */
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 30_000;
/** 默认空闲长连接回收超时（10 分钟） */
export const DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS = 600_000;

const POSIX_MINIMAL_ENV_KEYS = ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL"] as const;
const WIN32_MINIMAL_ENV_KEYS = [
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "COMSPEC",
  "WINDIR",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
] as const;

const INTERACTIVE_BRIDGE_CAPABILITIES: ReadonlySet<UpstreamBridgeCapability> = new Set([
  "elicitation",
  "sampling",
  "roots",
]);

/**
 * 构造 STDIO 外部上游子进程的最小隔离环境变量表：
 * 仅保留基础系统路径与运行必需项，叠加显式声明的 `env` 与解密后的 `secretEnv`，
 * 严禁透传宿主完整 `process.env`，防止泄露本机无关密钥。
 */
export function buildMinimalStdioEnv(
  explicitEnv?: Readonly<Record<string, string>>,
  baseEnv: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const result: Record<string, string> = {};
  const allowedKeys =
    process.platform === "win32" ? WIN32_MINIMAL_ENV_KEYS : POSIX_MINIMAL_ENV_KEYS;

  for (const key of allowedKeys) {
    const val = baseEnv[key];
    if (typeof val === "string" && !val.startsWith("()")) {
      result[key] = val;
    }
  }

  if (process.platform !== "win32" && !result.PATH) {
    result.PATH = "/usr/local/bin:/usr/bin:/bin";
  }

  if (explicitEnv) {
    for (const [key, val] of Object.entries(explicitEnv)) {
      if (typeof val === "string" && !val.startsWith("()")) {
        result[key] = val;
      }
    }
  }

  return result;
}

/**
 * `DefaultUpstreamMcpConnector` 构造选项。
 */
export interface DefaultUpstreamMcpConnectorOptions {
  /** 可选自定义家目录（供 `syncUpstream` 读取配置与写入快照） */
  customHome?: string;
  /** 客户端身份信息（默认 `actiondock-upstream-client`） */
  clientInfo?: Implementation;
  /** 显式 `Map<requestId, BridgeSession>` 注册表（默认全局单例 `bridgeSessionRegistry`） */
  bridgeRegistry?: BridgeSessionRegistry;
  /** 可选自定义异步鉴权解析钩子 */
  resolveAuth?: UpstreamAuthResolver;
  /** 默认单次调用超时时间（毫秒，默认 30000） */
  defaultTimeoutMs?: number;
  /** 默认空闲连接回收超时时间（毫秒，默认 600000） */
  defaultIdleTimeoutMs?: number;
  /** 可选自定义 HTTP fetch 实现 */
  fetch?: FetchLike;
  /** 可选 STDIO 子进程 stderr 诊断回调（默认静默排空避免阻塞子进程管道） */
  onStdioStderr?: (upstreamName: string, chunk: string) => void;
}

/** `syncUpstream` 同步选项 */
export interface SyncUpstreamOptions {
  upstreamName: string;
  /** 可选显式上游配置；省略时从 `upstreams.json` 读取 */
  config?: UpstreamServerConfig;
  /** 可选预解析凭据 */
  auth?: UpstreamResolvedAuth;
  /** 可选自定义家目录（覆盖连接器默认 `customHome`） */
  customHome?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  clock?: SyncUpstreamSnapshotOptions["clock"];
}

/** `syncUpstream` 同步结果 */
export interface SyncUpstreamResult {
  snapshot: UpstreamSnapshot;
  previousSnapshot?: UpstreamSnapshot;
  diff: UpstreamSnapshotDiff;
  snapshotPath: string;
}

interface ActiveCallContext {
  readonly callKey: string;
  readonly requestId?: string;
  readonly runId: string;
  readonly onLog?: (notification: UpstreamLogNotification) => void;
  readonly onReverseRequest?: (
    request: UpstreamReverseRequest
  ) => Promise<UpstreamReverseResponse>;
}

interface PooledUpstreamConnection {
  readonly upstreamName: string;
  readonly transportKind: UpstreamTransportKind;
  readonly digest: string;
  readonly allowBridge: readonly UpstreamBridgeCapability[];
  readonly idleTimeoutMs: number;
  readonly client: Client;
  readonly transport: StreamableHTTPClientTransport | StdioClientTransport;
  readonly activeCalls: Map<string, ActiveCallContext>;
  inFlight: number;
  retired: boolean;
  closed: boolean;
  closingPromise?: Promise<void>;
  idleTimer?: ReturnType<typeof setTimeout>;
}

/**
 * 简单 FIFO 异步互斥锁，支持排队期间响应 `AbortSignal` 立即退出。
 * 用于启用交互式反向桥接的 STDIO 上游串行门禁（并发度 = 1）。
 */
class AbortableAsyncMutex {
  private locked = false;
  private readonly waiters: Array<{
    resolve: () => void;
    reject: (err: unknown) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }> = [];

  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      throw new ActionDockError(
        ACTION_CANCELLED,
        "Upstream tool invocation was cancelled before acquiring interactive lock"
      );
    }

    if (!this.locked) {
      this.locked = true;
      return this.createRelease();
    }

    await new Promise<void>((resolve, reject) => {
      const waiter: {
        resolve: () => void;
        reject: (err: unknown) => void;
        signal?: AbortSignal;
        onAbort?: () => void;
      } = { resolve, reject, signal };

      if (signal) {
        const onAbort = () => {
          const idx = this.waiters.indexOf(waiter);
          if (idx !== -1) {
            this.waiters.splice(idx, 1);
            reject(
              new ActionDockError(
                ACTION_CANCELLED,
                "Upstream tool invocation was cancelled while waiting for interactive lock"
              )
            );
          }
        };
        waiter.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.waiters.push(waiter);
    });

    return this.createRelease();
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) {
        if (next.signal && next.onAbort) {
          next.signal.removeEventListener("abort", next.onAbort);
        }
        next.resolve();
      } else {
        this.locked = false;
      }
    };
  }
}

function normalizeAllowBridge(
  raw: readonly UpstreamBridgeCapability[] | undefined
): UpstreamBridgeCapability[] {
  if (!raw) {
    return [...DEFAULT_UPSTREAM_ALLOW_BRIDGE];
  }
  const seen = new Set<UpstreamBridgeCapability>();
  const out: UpstreamBridgeCapability[] = [];
  for (const cap of raw) {
    if (!seen.has(cap)) {
      seen.add(cap);
      out.push(cap);
    }
  }
  return out;
}

function hasInteractiveBridge(allowBridge: readonly UpstreamBridgeCapability[]): boolean {
  return allowBridge.some((cap) => INTERACTIVE_BRIDGE_CAPABILITIES.has(cap));
}

function sortedRecord(
  rec: Readonly<Record<string, string>> | undefined
): Array<[string, string]> {
  if (!rec) return [];
  return Object.entries(rec).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * 计算包含有效连接参数、凭据摘要与桥接能力白名单的确定性连接指纹。
 * 任一参数或解密后的密钥变更均会触发旧连接退役与新凭据重连。
 */
function computeConnectionDigest(
  config: UpstreamServerConfig,
  auth: UpstreamResolvedAuth,
  allowBridge: readonly UpstreamBridgeCapability[]
): string {
  const transport = inferUpstreamTransport(config);
  const payload =
    transport === "http"
      ? {
          transport,
          url: (config as HttpUpstreamServerConfig).url,
          allowInsecureHttp: Boolean((config as HttpUpstreamServerConfig).allowInsecureHttp),
          headers: sortedRecord(auth.headers),
          allowBridge: [...allowBridge].sort(),
          credentialDigest: auth.credentialDigest,
        }
      : {
          transport,
          command: (config as StdioUpstreamServerConfig).command,
          args: (config as StdioUpstreamServerConfig).args ?? [],
          cwd: (config as StdioUpstreamServerConfig).cwd ?? null,
          env: sortedRecord(auth.env),
          allowBridge: [...allowBridge].sort(),
          credentialDigest: auth.credentialDigest,
        };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function mapMcpLogLevel(level: string): UpstreamLogNotification["level"] {
  switch (level) {
    case "debug":
      return "debug";
    case "info":
    case "notice":
      return "info";
    case "warning":
      return "warn";
    default:
      return "error";
  }
}

function buildClientCapabilities(
  allowBridge: readonly UpstreamBridgeCapability[]
): ClientCapabilities {
  const caps: ClientCapabilities = {};
  if (allowBridge.includes("elicitation")) {
    caps.elicitation = { form: {}, url: {} };
  }
  if (allowBridge.includes("sampling")) {
    caps.sampling = {};
  }
  if (allowBridge.includes("roots")) {
    caps.roots = {};
  }
  return caps;
}

function extractServerInfo(client: Client): UpstreamServerInfo | undefined {
  const version = client.getServerVersion();
  const protocolVersion = client.getNegotiatedProtocolVersion();
  const capabilities = client.getServerCapabilities();
  if (!version && !protocolVersion && !capabilities) {
    return undefined;
  }
  return {
    ...(version?.name ? { name: version.name } : {}),
    ...(version?.version ? { version: version.version } : {}),
    ...(version?.title ? { title: version.title } : {}),
    ...(protocolVersion ? { protocolVersion } : {}),
    ...(capabilities ? { capabilities: capabilities as Record<string, any> } : {}),
  };
}

function toUpstreamCallToolResult(raw: CallToolResult): UpstreamCallToolResult {
  const out: UpstreamCallToolResult = {};
  if (Array.isArray(raw.content)) {
    out.content = raw.content as unknown as UpstreamMcpContentBlock[];
  }
  if (raw.structuredContent !== undefined) {
    out.structuredContent = raw.structuredContent as any;
  }
  if (raw.isError !== undefined) {
    out.isError = Boolean(raw.isError);
  }
  if (raw._meta && typeof raw._meta === "object") {
    out._meta = raw._meta as Record<string, any>;
  }
  return out;
}

function sanitizeUpstreamJsonSchema(schema: unknown): any {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return schema;
  }
  const copy = { ...(schema as Record<string, unknown>) };
  // MCP 2025/2026 服务端（如 Zod v4）常输出 draft 2020-12 的 $schema，
  // 剥离元声明键以兼容核心侧 Ajv draft-07 校验器编译。
  delete copy.$schema;
  return copy;
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

/**
 * 生产级外部 MCP 统一连接器（实现 `@actiondock/core/upstream` 的 `UpstreamMcpConnector` 契约）。
 *
 * 核心保障：
 * - 同时支持 Streamable HTTP（强制 `INSECURE_TRANSPORT` 校验）与受管 STDIO（最小隔离环境变量 + `idleTimeoutMs` 自动回收）；
 * - 每次借用连接前解析异步鉴权并校验凭据摘要：摘要变更时退役旧连接（等待在途调用排空后关闭）并以新凭据建立新连接；
 * - 零 `AsyncLocalStorage`：严格通过显式 `requestId` 在 `activeBridgeSessions` 中查表完成受控反向请求桥接；
 * - `allowBridge` 默认仅放行 `["progress"]`；启用 `elicitation` / `sampling` / `roots` 时，STDIO 施加每上游并发度 1 互斥串行，HTTP 在并发归属不明确（`inFlight > 1`）时 fail-closed 立即拒绝，且对无状态 2026 / `ad run` / 缺失客户端能力立即拒绝；
 * - 副作用红线：建连/握手/拉起失败抛 `UPSTREAM_UNAVAILABLE`；调用发出后断链或超时抛 `SERVICE_RESULT_UNKNOWN` 且零自动重试。
 */
export class DefaultUpstreamMcpConnector implements UpstreamMcpConnector {
  public resolveAuth?: UpstreamAuthResolver;

  private readonly customHome?: string;
  private readonly clientInfo: Implementation;
  private readonly bridgeRegistry: BridgeSessionRegistry;
  private readonly defaultTimeoutMs: number;
  private readonly defaultIdleTimeoutMs: number;
  private readonly fetch?: FetchLike;
  private readonly onStdioStderr?: (upstreamName: string, chunk: string) => void;

  private readonly pool = new Map<string, PooledUpstreamConnection>();
  private readonly retiredConnections = new Set<PooledUpstreamConnection>();
  private readonly pendingConnects = new Map<string, Promise<PooledUpstreamConnection>>();
  private readonly interactiveMutexes = new Map<string, AbortableAsyncMutex>();
  private closed = false;

  constructor(options: DefaultUpstreamMcpConnectorOptions = {}) {
    this.customHome = options.customHome;
    this.clientInfo = options.clientInfo ?? {
      name: "actiondock-upstream-client",
      version: ACTIONDOCK_VERSION,
    };
    this.bridgeRegistry = options.bridgeRegistry ?? bridgeSessionRegistry;
    this.resolveAuth = options.resolveAuth;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
    this.defaultIdleTimeoutMs =
      options.defaultIdleTimeoutMs ?? DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS;
    this.fetch = options.fetch;
    this.onStdioStderr = options.onStdioStderr;
  }

  /**
   * 连接上游并拉取最新工具元数据（仅在显式同步或调用方需要时触发）。
   */
  async listTools(options: UpstreamListToolsOptions): Promise<UpstreamListToolsResult> {
    this.assertNotClosed();
    assertUpstreamTransportSecurity(options.upstreamName, options.config);

    const auth = await this.resolveEffectiveAuth({
      upstreamName: options.upstreamName,
      packageId: options.packageId,
      config: options.config,
      providedAuth: options.auth,
    });

    const timeoutMs =
      options.timeoutMs ?? options.config.timeoutMs ?? this.defaultTimeoutMs;

    const conn = await this.acquireConnection({
      upstreamName: options.upstreamName,
      config: options.config,
      auth,
      signal: options.signal,
      timeoutMs,
    });

    conn.inFlight += 1;
    this.clearIdleTimer(conn);
    try {
      const listed = await conn.client.listTools(undefined, {
        signal: options.signal,
        timeout: timeoutMs,
        maxTotalTimeout: timeoutMs,
        cacheMode: "bypass",
      });

      const tools: UpstreamRawTool[] = listed.tools.map((tool) => ({
        name: tool.name,
        ...(tool.title !== undefined ? { title: tool.title } : {}),
        ...(tool.description !== undefined ? { description: tool.description } : {}),
        ...(tool.inputSchema !== undefined
          ? { inputSchema: sanitizeUpstreamJsonSchema(tool.inputSchema) }
          : {}),
        ...(tool.outputSchema !== undefined
          ? { outputSchema: sanitizeUpstreamJsonSchema(tool.outputSchema) }
          : {}),
        ...(tool.annotations !== undefined
          ? { annotations: tool.annotations as Record<string, any> }
          : {}),
      }));

      return {
        serverInfo: extractServerInfo(conn.client),
        tools,
      };
    } catch (err) {
      if (err instanceof ActionDockError) {
        throw err;
      }
      if (options.signal?.aborted) {
        throw new ActionDockError(
          ACTION_CANCELLED,
          `Listing tools for upstream '${options.upstreamName}' was cancelled`
        );
      }
      if (this.isTransportFailure(err)) {
        this.retireConnection(conn);
      }
      throw new ActionDockError(
        UPSTREAM_UNAVAILABLE,
        `Failed to list tools from upstream '${options.upstreamName}': ${formatErrorMessage(err)}`,
        { upstreamName: options.upstreamName }
      );
    } finally {
      this.releaseConnectionUsage(conn);
    }
  }

  /**
   * 连接上游拉取最新工具元数据，通过 `@actiondock/core/upstream` 归一化并原子写入
   * `upstream-snapshots/<name>.json`（永不触碰 `upstreams.json`）。
   */
  async syncUpstream(options: SyncUpstreamOptions): Promise<SyncUpstreamResult> {
    this.assertNotClosed();
    const effectiveHome = options.customHome ?? this.customHome;
    const config =
      options.config ?? requireUpstreamEntry(options.upstreamName, effectiveHome).config;

    return syncUpstreamSnapshot({
      upstreamName: options.upstreamName,
      config,
      connector: this,
      auth: options.auth,
      customHome: effectiveHome,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      clock: options.clock,
    });
  }

  /**
   * 发起单次上游工具调用：
   * - 建连前完成传输安全校验、异步凭据解析与凭据摘要热驱逐；
   * - 启用交互反向桥接的 STDIO 上游强制互斥串行；
   * - 请求发出后发生断链或超时直接抛 `SERVICE_RESULT_UNKNOWN`，零自动重试。
   */
  async callTool(options: UpstreamCallToolOptions): Promise<UpstreamCallToolResult> {
    this.assertNotClosed();

    if (options.signal?.aborted) {
      throw new ActionDockError(
        ACTION_CANCELLED,
        `Tool call '${options.toolName}' on upstream '${options.upstreamName}' was cancelled before dispatch`
      );
    }

    assertUpstreamTransportSecurity(options.upstreamName, options.config);

    const auth = await this.resolveEffectiveAuth({
      upstreamName: options.upstreamName,
      packageId: options.packageId,
      config: options.config,
      providedAuth: options.auth,
    });

    const transportKind = inferUpstreamTransport(options.config);
    const allowBridge = normalizeAllowBridge(options.config.allowBridge);
    const interactive = hasInteractiveBridge(allowBridge);
    const allowProgress = allowBridge.includes("progress");
    const timeoutMs =
      options.timeoutMs ?? options.config.timeoutMs ?? this.defaultTimeoutMs;

    // 启用了交互式反向请求桥接的 STDIO 上游强制每上游并发度 = 1，防止单管道反向请求跨会话误路由
    let releaseInteractiveLock: (() => void) | undefined;
    if (transportKind === "stdio" && interactive) {
      releaseInteractiveLock = await this.getInteractiveMutex(options.upstreamName).acquire(
        options.signal
      );
    }

    try {
      const conn = await this.acquireConnection({
        upstreamName: options.upstreamName,
        config: options.config,
        auth,
        signal: options.signal,
        timeoutMs,
      });

      if (options.signal?.aborted) {
        throw new ActionDockError(
          ACTION_CANCELLED,
          `Tool call '${options.toolName}' on upstream '${options.upstreamName}' was cancelled before dispatch`
        );
      }

      const callKey = `${options.runId}:${randomUUID()}`;
      const activeCall: ActiveCallContext = {
        callKey,
        requestId: options.requestId,
        runId: options.runId,
        onLog: options.onLog,
        onReverseRequest: options.onReverseRequest,
      };

      conn.inFlight += 1;
      conn.activeCalls.set(callKey, activeCall);
      this.clearIdleTimer(conn);

      // 副作用红线：此后调用已派发至上游，任何断链或超时均严禁自动重试
      let dispatched = false;
      try {
        dispatched = true;
        const rawResult = await conn.client.callTool(
          {
            name: options.toolName,
            arguments: options.arguments ?? {},
          },
          {
            signal: options.signal,
            timeout: timeoutMs,
            maxTotalTimeout: timeoutMs,
            onprogress:
              allowProgress && options.onProgress
                ? (progress) => {
                    try {
                      options.onProgress!({
                        progress: progress.progress,
                        total: progress.total,
                        message: progress.message,
                      });
                    } catch {
                      // 忽略进度回调侧异常，不阻断工具返回
                    }
                  }
                : undefined,
          }
        );

        return toUpstreamCallToolResult(rawResult);
      } catch (err) {
        if (err instanceof ActionDockError) {
          throw err;
        }
        if (options.signal?.aborted) {
          throw new ActionDockError(
            ACTION_CANCELLED,
            `Tool call '${options.toolName}' on upstream '${options.upstreamName}' was cancelled`,
            {
              upstreamName: options.upstreamName,
              toolName: options.toolName,
              runId: options.runId,
            }
          );
        }
        if (ProtocolError.isInstance(err)) {
          throw new ActionDockError(
            UPSTREAM_TOOL_ERROR,
            err.message,
            {
              upstreamName: options.upstreamName,
              packageId: options.packageId,
              toolName: options.toolName,
              jsonRpcCode: err.code,
              data: err.data,
            }
          );
        }

        // 已派发后遇到断链、流提前终止或超时：退役失效连接并立即返回 SERVICE_RESULT_UNKNOWN（零重试）
        this.retireConnection(conn);
        const reason =
          SdkError.isInstance(err) && err.code === SdkErrorCode.RequestTimeout
            ? "timeout"
            : "disconnect";
        throw new ActionDockError(
          SERVICE_RESULT_UNKNOWN,
          `Upstream '${options.upstreamName}' tool '${options.toolName}' outcome is unknown after dispatch (${reason}): ${formatErrorMessage(err)}`,
          {
            upstreamName: options.upstreamName,
            packageId: options.packageId,
            toolName: options.toolName,
            runId: options.runId,
            rootRunId: options.rootRunId,
            dispatched,
            reason,
          }
        );
      } finally {
        conn.activeCalls.delete(callKey);
        this.releaseConnectionUsage(conn);
      }
    } finally {
      releaseInteractiveLock?.();
    }
  }

  /**
   * 驱逐指定上游的当前连接（在途调用排空后自动关闭）。
   */
  async evict(upstreamName: string): Promise<void> {
    const existing = this.pool.get(upstreamName);
    if (!existing) {
      return;
    }
    this.retireConnection(existing);
    if (existing.inFlight === 0) {
      await this.closeConnection(existing);
    }
  }

  /**
   * 查询连接池内部观测快照（供测试与诊断断言）。
   */
  getPoolStats(upstreamName: string): {
    connected: boolean;
    digest?: string;
    inFlight: number;
    retiredCount: number;
  } {
    const current = this.pool.get(upstreamName);
    let retiredCount = 0;
    for (const r of this.retiredConnections) {
      if (r.upstreamName === upstreamName) {
        retiredCount += 1;
      }
    }
    return {
      connected: Boolean(current && !current.closed),
      digest: current?.digest,
      inFlight: current?.inFlight ?? 0,
      retiredCount,
    };
  }

  /**
   * 关闭全部活跃及退役连接并清理空闲定时器。
   */
  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;

    const toClose: PooledUpstreamConnection[] = [
      ...this.pool.values(),
      ...this.retiredConnections.values(),
    ];
    this.pool.clear();
    this.pendingConnects.clear();

    await Promise.allSettled(toClose.map((conn) => this.closeConnection(conn)));
    this.retiredConnections.clear();
  }

  private assertNotClosed(): void {
    if (this.closed) {
      throw new ActionDockError(
        SERVICE_CLOSED,
        "DefaultUpstreamMcpConnector is closed and cannot accept new operations"
      );
    }
  }

  private getInteractiveMutex(upstreamName: string): AbortableAsyncMutex {
    let mutex = this.interactiveMutexes.get(upstreamName);
    if (!mutex) {
      mutex = new AbortableAsyncMutex();
      this.interactiveMutexes.set(upstreamName, mutex);
    }
    return mutex;
  }

  private async resolveEffectiveAuth(args: {
    upstreamName: string;
    packageId: string;
    config: UpstreamServerConfig;
    providedAuth?: UpstreamResolvedAuth;
  }): Promise<UpstreamResolvedAuth> {
    if (args.providedAuth) {
      return args.providedAuth;
    }
    const authContext: UpstreamAuthContext = {
      upstreamName: args.upstreamName,
      packageId: args.packageId,
      config: args.config,
      getConfigValue: () => undefined,
    };
    if (this.resolveAuth) {
      return await this.resolveAuth(authContext);
    }
    return await resolveDefaultUpstreamAuth(authContext);
  }

  private async acquireConnection(args: {
    upstreamName: string;
    config: UpstreamServerConfig;
    auth: UpstreamResolvedAuth;
    signal?: AbortSignal;
    timeoutMs: number;
  }): Promise<PooledUpstreamConnection> {
    const { upstreamName, config, auth, signal, timeoutMs } = args;
    const allowBridge = normalizeAllowBridge(config.allowBridge);
    const digest = computeConnectionDigest(config, auth, allowBridge);

    const existing = this.pool.get(upstreamName);
    if (existing) {
      if (!existing.retired && !existing.closed && existing.digest === digest) {
        this.clearIdleTimer(existing);
        return existing;
      }
      // 凭据摘要或配置变更（或连接已断开）：退役旧连接（排空后自动关闭）并建立新连接
      this.retireConnection(existing);
      if (existing.inFlight === 0) {
        void this.closeConnection(existing);
      }
    }

    const pendingKey = `${upstreamName}:${digest}`;
    const inflightConnect = this.pendingConnects.get(pendingKey);
    if (inflightConnect) {
      return await inflightConnect;
    }

    const connectPromise = this.createAndConnect({
      upstreamName,
      config,
      auth,
      allowBridge,
      digest,
      signal,
      timeoutMs,
    });
    this.pendingConnects.set(pendingKey, connectPromise);

    try {
      const conn = await connectPromise;
      if (this.closed) {
        await this.closeConnection(conn);
        throw new ActionDockError(
          SERVICE_CLOSED,
          "DefaultUpstreamMcpConnector closed during connect"
        );
      }
      const prev = this.pool.get(upstreamName);
      if (prev && prev !== conn) {
        this.retireConnection(prev);
        if (prev.inFlight === 0) {
          void this.closeConnection(prev);
        }
      }
      this.pool.set(upstreamName, conn);
      return conn;
    } finally {
      if (this.pendingConnects.get(pendingKey) === connectPromise) {
        this.pendingConnects.delete(pendingKey);
      }
    }
  }

  private async createAndConnect(args: {
    upstreamName: string;
    config: UpstreamServerConfig;
    auth: UpstreamResolvedAuth;
    allowBridge: UpstreamBridgeCapability[];
    digest: string;
    signal?: AbortSignal;
    timeoutMs: number;
  }): Promise<PooledUpstreamConnection> {
    const { upstreamName, config, auth, allowBridge, digest, signal, timeoutMs } = args;
    const transportKind = inferUpstreamTransport(config);
    const idleTimeoutMs = config.idleTimeoutMs ?? this.defaultIdleTimeoutMs;

    const capabilities = buildClientCapabilities(allowBridge);
    const client = new Client(this.clientInfo, {
      capabilities,
      enforceStrictCapabilities: false,
      versionNegotiation: { mode: "legacy" },
    });

    let transport: StreamableHTTPClientTransport | StdioClientTransport;
    if (isHttpUpstreamConfig(config)) {
      const headers = auth.headers ? { ...auth.headers } : undefined;
      transport = new StreamableHTTPClientTransport(new URL(config.url), {
        requestInit: headers && Object.keys(headers).length > 0 ? { headers } : undefined,
        fetch: this.fetch,
        // 严禁在工具调用链路做隐式传输重试
        reconnectionOptions: {
          maxRetries: 0,
          initialReconnectionDelay: 1000,
          maxReconnectionDelay: 1000,
          reconnectionDelayGrowFactor: 1,
        },
      });
    } else {
      const stdioCfg = config as StdioUpstreamServerConfig;
      const isolatedEnv = buildMinimalStdioEnv(auth.env);
      const stdioTransport = new StdioClientTransport({
        command: stdioCfg.command,
        args: stdioCfg.args,
        cwd: stdioCfg.cwd,
        env: isolatedEnv,
        stderr: "pipe",
      });
      if (stdioTransport.stderr) {
        stdioTransport.stderr.on("data", (chunk: Buffer | string) => {
          if (this.onStdioStderr) {
            this.onStdioStderr(upstreamName, chunk.toString());
          }
        });
      }
      transport = stdioTransport;
    }

    const conn: PooledUpstreamConnection = {
      upstreamName,
      transportKind,
      digest,
      allowBridge,
      idleTimeoutMs,
      client,
      transport,
      activeCalls: new Map(),
      inFlight: 0,
      retired: false,
      closed: false,
    };

    this.wireClientHandlers(conn);

    try {
      await client.connect(transport, {
        signal,
        timeout: timeoutMs,
        maxTotalTimeout: timeoutMs,
      });
    } catch (err) {
      conn.closed = true;
      try {
        await client.close();
      } catch {
        // 忽略建连失败后的清理异常
      }
      try {
        await transport.close();
      } catch {
        // 忽略底层传输关闭异常
      }
      if (err instanceof ActionDockError) {
        throw err;
      }
      if (signal?.aborted) {
        throw new ActionDockError(
          ACTION_CANCELLED,
          `Connection to upstream '${upstreamName}' was cancelled`
        );
      }
      throw new ActionDockError(
        UPSTREAM_UNAVAILABLE,
        `Failed to connect to upstream '${upstreamName}' (${transportKind}): ${formatErrorMessage(err)}`,
        { upstreamName, transport: transportKind }
      );
    }

    const existingOnClose = transport.onclose;
    transport.onclose = () => {
      conn.closed = true;
      this.clearIdleTimer(conn);
      if (this.pool.get(upstreamName) === conn) {
        this.pool.delete(upstreamName);
      }
      existingOnClose?.();
    };

    return conn;
  }

  /**
   * 为连接挂载日志通知与白名单受控反向请求处理器：
   * 仅注册 `allowBridge` 显式放行的反向能力；未放行能力由 SDK 自动拒绝（MethodNotFound）。
   */
  private wireClientHandlers(conn: PooledUpstreamConnection): void {
    conn.client.setNotificationHandler("notifications/message", (notification) => {
      const level = mapMcpLogLevel(notification.params.level);
      const rawData = notification.params.data;
      const message =
        typeof rawData === "string" ? rawData : JSON.stringify(rawData);
      const logPayload: UpstreamLogNotification = {
        level,
        message,
        ...(notification.params.logger
          ? { logger: notification.params.logger }
          : {}),
        ...(typeof rawData !== "string" ? { data: rawData as any } : {}),
      };
      for (const call of conn.activeCalls.values()) {
        if (call.onLog) {
          try {
            call.onLog(logPayload);
          } catch {
            // 忽略单条日志转发异常
          }
        }
      }
    });

    if (conn.allowBridge.includes("elicitation")) {
      conn.client.setRequestHandler("elicitation/create", async (request, ctx) => {
        return await this.handleReverseRequest(
          conn,
          "elicitation",
          {
            method: "elicitation/create",
            params: request.params as unknown as Record<string, any>,
          },
          ctx.mcpReq.signal
        );
      });
    }

    if (conn.allowBridge.includes("sampling")) {
      conn.client.setRequestHandler("sampling/createMessage", async (request, ctx) => {
        return await this.handleReverseRequest(
          conn,
          "sampling",
          {
            method: "sampling/createMessage",
            params: request.params as unknown as Record<string, any>,
          },
          ctx.mcpReq.signal
        );
      });
    }

    if (conn.allowBridge.includes("roots")) {
      conn.client.setRequestHandler("roots/list", async (request, ctx) => {
        return await this.handleReverseRequest(
          conn,
          "roots",
          {
            method: "roots/list",
            params: (request.params ?? {}) as unknown as Record<string, any>,
          },
          ctx.mcpReq.signal
        );
      });
    }
  }

  /**
   * 显式 `requestId` 反向请求门禁与桥接分发（零 `AsyncLocalStorage`）：
   * - 必须命中 `allowBridge` 白名单；
   * - `conn.activeCalls.size !== 1` 时严格 fail-closed 拒绝，严禁跨并发会话盲猜路由；
   * - 通过显式 `requestId` 查询 `activeBridgeSessions`；若无前端会话（如 `ad run`）、
   *   前端为无状态 2026 协议或前端未声明对应能力，立即向上游返回拒绝错误。
   */
  private async handleReverseRequest(
    conn: PooledUpstreamConnection,
    capability: "elicitation" | "sampling" | "roots",
    request: UpstreamReverseRequest,
    upstreamSignal?: AbortSignal
  ): Promise<any> {
    if (!conn.allowBridge.includes(capability)) {
      throw new ProtocolError(
        ProtocolErrorCode.MethodNotFound,
        `Reverse request '${request.method}' is not allowlisted for upstream '${conn.upstreamName}'`
      );
    }

    // 防串会话 fail-closed 门禁：仅当连接上恰好存在 1 个归属明确的在途调用时允许转发
    if (conn.activeCalls.size !== 1) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidRequest,
        `Refusing reverse request '${request.method}' from upstream '${conn.upstreamName}': ambiguous ownership (inFlight=${conn.activeCalls.size})`
      );
    }

    const activeCall = conn.activeCalls.values().next().value as ActiveCallContext;

    // 测试或进程内显式钩子优先路径
    if (activeCall.onReverseRequest) {
      return await activeCall.onReverseRequest(request);
    }

    if (!activeCall.requestId) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidRequest,
        `Reverse request '${request.method}' is not supported outside an interactive MCP session (no requestId)`
      );
    }

    const session: BridgeSession | undefined = this.bridgeRegistry.get(
      activeCall.requestId
    );
    if (!session) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidRequest,
        `Reverse request '${request.method}' rejected: no active frontend MCP bridge session for requestId '${activeCall.requestId}'`
      );
    }

    if (session.era === "modern") {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidRequest,
        `Reverse request '${request.method}' is not supported on stateless 2026 MCP sessions`
      );
    }

    const forwardOptions: RequestOptions = {};
    const effectiveSignal = combineSignals(session.signal, upstreamSignal);
    if (effectiveSignal) {
      forwardOptions.signal = effectiveSignal;
    }

    if (request.method === "elicitation/create") {
      const elicitCaps = session.clientCapabilities?.elicitation;
      if (!session.elicitInput || !elicitCaps) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidRequest,
          "Frontend MCP client does not support elicitation capability"
        );
      }
      const mode =
        typeof request.params?.mode === "string" ? request.params.mode : "form";
      const supported = getSupportedElicitationModes(elicitCaps);
      if (mode === "url" && !supported.supportsUrlMode) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidRequest,
          "Frontend MCP client does not support URL mode elicitation"
        );
      }
      if (mode !== "url" && !supported.supportsFormMode) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidRequest,
          "Frontend MCP client does not support form mode elicitation"
        );
      }
      return await session.elicitInput(
        request.params as unknown as ElicitRequestFormParams | ElicitRequestURLParams,
        forwardOptions
      );
    }

    if (request.method === "sampling/createMessage") {
      if (!session.requestSampling || !session.clientCapabilities?.sampling) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidRequest,
          "Frontend MCP client does not support sampling capability"
        );
      }
      return await session.requestSampling(
        request.params as unknown as CreateMessageRequest["params"],
        forwardOptions
      );
    }

    if (request.method === "roots/list") {
      if (!session.listRoots || !session.clientCapabilities?.roots) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidRequest,
          "Frontend MCP client does not support roots capability"
        );
      }
      return await session.listRoots(forwardOptions);
    }

    throw new ProtocolError(
      ProtocolErrorCode.MethodNotFound,
      `Unsupported reverse request method`
    );
  }

  private retireConnection(conn: PooledUpstreamConnection): void {
    conn.retired = true;
    this.clearIdleTimer(conn);
    if (this.pool.get(conn.upstreamName) === conn) {
      this.pool.delete(conn.upstreamName);
    }
    if (!conn.closed) {
      this.retiredConnections.add(conn);
    }
  }

  private releaseConnectionUsage(conn: PooledUpstreamConnection): void {
    conn.inFlight = Math.max(0, conn.inFlight - 1);
    if (conn.inFlight > 0) {
      return;
    }
    if (conn.retired || conn.closed || this.closed) {
      void this.closeConnection(conn);
      return;
    }
    this.scheduleIdleTimer(conn);
  }

  private scheduleIdleTimer(conn: PooledUpstreamConnection): void {
    this.clearIdleTimer(conn);
    if (conn.closed || conn.retired || this.closed) {
      return;
    }
    if (!Number.isFinite(conn.idleTimeoutMs) || conn.idleTimeoutMs <= 0) {
      return;
    }
    conn.idleTimer = setTimeout(() => {
      conn.idleTimer = undefined;
      if (conn.inFlight === 0 && !conn.closed) {
        this.retireConnection(conn);
        void this.closeConnection(conn);
      }
    }, conn.idleTimeoutMs);
    conn.idleTimer.unref?.();
  }

  private clearIdleTimer(conn: PooledUpstreamConnection): void {
    if (conn.idleTimer) {
      clearTimeout(conn.idleTimer);
      conn.idleTimer = undefined;
    }
  }

  private async closeConnection(conn: PooledUpstreamConnection): Promise<void> {
    if (conn.closingPromise) {
      return await conn.closingPromise;
    }
    this.clearIdleTimer(conn);
    conn.retired = true;
    if (this.pool.get(conn.upstreamName) === conn) {
      this.pool.delete(conn.upstreamName);
    }

    conn.closingPromise = (async () => {
      conn.closed = true;
      try {
        await conn.client.close();
      } catch {
        // 忽略客户端关闭异常
      }
      try {
        await conn.transport.close();
      } catch {
        // 忽略底层传输关闭异常
      }
      this.retiredConnections.delete(conn);
    })();

    return await conn.closingPromise;
  }

  private isTransportFailure(err: unknown): boolean {
    if (SdkError.isInstance(err)) {
      return (
        err.code === SdkErrorCode.ConnectionClosed ||
        err.code === SdkErrorCode.SendFailed ||
        err.code === SdkErrorCode.NotConnected ||
        err.code === SdkErrorCode.RequestTimeout
      );
    }
    return true;
  }
}

function combineSignals(
  a?: AbortSignal,
  b?: AbortSignal
): AbortSignal | undefined {
  if (!a) return b;
  if (!b) return a;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([a, b]);
  }
  const controller = new AbortController();
  const onAbort = (src: AbortSignal) => () => controller.abort(src.reason);
  if (a.aborted) {
    controller.abort(a.reason);
  } else if (b.aborted) {
    controller.abort(b.reason);
  } else {
    a.addEventListener("abort", onAbort(a), { once: true });
    b.addEventListener("abort", onAbort(b), { once: true });
  }
  return controller.signal;
}
