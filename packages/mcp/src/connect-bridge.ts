import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { ActionDockError, INVALID_ARGUMENT, NOT_FOUND } from "@actiondock/core";
import { normalizeServerUrl } from "@actiondock/core/profile";
import {
  INSECURE_TRANSPORT,
  SERVICE_CLOSED,
  SERVICE_RESULT_UNKNOWN,
  UPSTREAM_UNAVAILABLE,
} from "@actiondock/core/upstream";
import {
  applyTransportOptions,
  buildSharedServerLaunchEnv,
  ensureServerStartedWithLock,
  isLoopbackHost,
  LOCAL_SHARED_SERVER_NAME,
  probeSharedServer,
  sharedServerBlockedError,
  type CheckServerLivenessOptions,
  type ServerRegistryRecord,
  type ServerStartupLockOptions,
  type SharedServerProbe,
} from "@actiondock/core/server";
import type { McpExposureMode } from "./types";

const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const DEFAULT_STARTUP_POLL_MS = 100;
const DEFAULT_DELETE_TIMEOUT_MS = 500;
const LIST_CHANGED_NOTIFICATIONS = [
  "notifications/tools/list_changed",
  "notifications/resources/list_changed",
  "notifications/prompts/list_changed",
] as const;

/** 桥接器生命周期事件（供诊断与确定性测试观测） */
export type McpConnectBridgeEvent =
  | { type: "connected"; record?: ServerRegistryRecord; targetUrl: string; reused: boolean }
  | { type: "stream_opened"; era: "legacy" | "modern"; sessionId?: string }
  | { type: "stream_closed"; reason: string }
  | { type: "reconnected"; record?: ServerRegistryRecord; targetUrl: string; sessionId?: string }
  | { type: "closed" };

/**
 * `startMcpConnectBridge` 配置选项。
 *
 * 支持两种清晰模式：
 * - 本地共享模式（`serverName`，默认 `"local-shared"`）：通过 `probeSharedServer` + `ensureServerStartedWithLock` 发现或按需拉起本机共享实例，
 *   或由宿主注入 `resolveTarget` 回调接管整条发现/对齐/启动流程；
 * - 静态远端目标模式（`serverUrl`）：跳过本地注册表文件与启动锁/自动拉起，直连目标 HTTP/HTTPS 端点（含 `/views/<view>` 虚拟视图路径）。
 */
export interface McpConnectBridgeOptions {
  /** 目标共享实例名（本地共享模式，默认 `"local-shared"`；传入 `serverUrl` 时忽略） */
  serverName?: string;
  /** 静态远端服务端基础 URL（如 `https://host:5177` 或 `https://host:5177/views/team-a`） */
  serverUrl?: string;
  /** 静态远端目标模式下的 Bearer Token 鉴权令牌 */
  token?: string;
  /** 静态远端目标模式下是否跳过服务端 TLS 证书校验（仅自签名环境使用） */
  insecure?: boolean;
  /** 静态远端目标模式下是否显式允许非回环明文 `http://`（默认 false，未显式允许时抛出 `INSECURE_TRANSPORT`） */
  allowInsecureHttp?: boolean;
  /** 自定义家目录（本地共享模式解析 `<customHome>/.actiondock/servers/<name>.json` 与启动锁） */
  customHome?: string;
  /** 目标工具暴露模式（`flat` -> `/mcp/flat`，`gateway` -> `/mcp/gateway`，省略 -> `/mcp`） */
  exposure?: McpExposureMode;
  /** 前端 IDE STDIO 输入流（默认 `process.stdin`，测试可注入内存流） */
  stdin?: NodeJS.ReadableStream;
  /** 前端 IDE STDIO 输出流（默认 `process.stdout`，测试可注入内存流） */
  stdout?: NodeJS.WritableStream;
  /** 诊断日志输出流（默认 `process.stderr`） */
  stderr?: NodeJS.WritableStream;
  /**
   * 自定义后台启动函数（仅本地共享模式由 `ensureServerStartedWithLock` 在持锁二次探测仍未就绪时调用）。
   * 未提供时默认通过后台脱离终端方式拉起 `ad serve --shared`。回调必须在有限时间内自行结束，不依赖调用方取消。
   */
  startServer?: () => Promise<ServerRegistryRecord>;
  /**
   * 注入的本地共享目标解析回调（由宿主 CLI 提供统一发现、对齐与启动流程）。
   * 提供后桥接器不再自行探测、持锁或拉起，`serverName` / `startServer` / `lockOptions` 仅作标签。
   */
  resolveTarget?: () => Promise<{ record: ServerRegistryRecord; reused: boolean }>;
  /** 取消信号：只结束本次发现或启动等待，不影响其他等待者与已拉起的实例 */
  signal?: AbortSignal;
  /** 默认后台拉起器使用的 CLI 入口脚本或可执行命令（省略时自动探测当前 CLI 或 `ad`） */
  cliExecutable?: string;
  /** 默认后台拉起器附加参数前缀（例如 `[cliEntryPath]`） */
  cliPrefixArgs?: string[];
  /** 自动拉起等待 `/health` 就绪的最长等待时间（毫秒，默认 30000） */
  startupTimeoutMs?: number;
  /** 自定义 fetch 实现 */
  fetchImpl?: typeof fetch;
  /** 自定义验活选项（仅本地共享模式） */
  liveness?: CheckServerLivenessOptions;
  /** 自定义启动锁选项（仅本地共享模式） */
  lockOptions?: Omit<ServerStartupLockOptions, "customHome">;
  /** 是否注册 `SIGINT` / `SIGTERM` 进程退出钩子（默认仅在使用真实 `process.stdin` 时开启） */
  handleProcessSignals?: boolean;
  /** 可选生命周期事件回调 */
  onEvent?: (event: McpConnectBridgeEvent) => void;
}

/**
 * 瘦 STDIO 桥接器运行句柄。
 */
export interface McpConnectBridgeHandle {
  /** 当前已绑定的本地共享服务端运行态记录（静态远端模式下为 undefined） */
  getRecord: () => ServerRegistryRecord | undefined;
  /** 当前目标 MCP 端点完整 URL（含 `/mcp`、`/mcp/flat` 或 `/mcp/gateway`） */
  getTargetUrl: () => string | undefined;
  /** 当前 2025 会话 ID（若处于 2025 会话模式） */
  getSessionId: () => string | undefined;
  /** 当前持久通知流是否处于打开态 */
  isNotificationStreamOpen: () => boolean;
  /** 主动关闭桥接器、断开通知长流并清理会话 */
  close: () => Promise<void>;
}

interface BridgeTarget {
  readonly endpointUrl: string;
  readonly token?: string;
  readonly record?: ServerRegistryRecord;
  readonly label: string;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isJsonRpcRequest(msg: JsonRpcMessage): boolean {
  return typeof msg.method === "string" && msg.id !== undefined && msg.id !== null;
}

function isJsonRpcNotification(msg: JsonRpcMessage): boolean {
  return typeof msg.method === "string" && (msg.id === undefined || msg.id === null);
}

function isJsonRpcResponse(msg: JsonRpcMessage): boolean {
  return (
    msg.method === undefined &&
    msg.id !== undefined &&
    msg.id !== null &&
    ("result" in msg || "error" in msg)
  );
}

function isModernEnvelopeRequest(msg: JsonRpcMessage): boolean {
  if (msg.method === "server/discover" || msg.method === "subscriptions/listen") {
    return true;
  }
  const meta = isPlainObject(msg.params?._meta)
    ? (msg.params!._meta as Record<string, unknown>)
    : undefined;
  if (!meta) return false;
  return typeof meta["mcp/protocolVersion"] === "string";
}

/**
 * 仅当底层网络错误明确表明连接在请求送达前即被拒绝（TCP ECONNREFUSED）时返回 true。
 * 任何连接建立后的断链（ECONNRESET / UND_ERR_SOCKET / 流中断 / 超时等）一律返回 false，
 * 严守已发出调用绝不重放的副作用红线。
 */
function isBeforeDispatchNetworkError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  const causeCode = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
  return code === "ECONNREFUSED" || causeCode === "ECONNREFUSED";
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sanitizeUrlLabel(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return rawUrl;
  }
}

/**
 * 根据服务端基础 URL 与可选 `exposure` 构造最终 MCP 端点 URL：
 * - 支持根地址（`https://host:5177`）与虚拟视图地址（`https://host:5177/views/team-a`）；
 * - 当 `exposure` 为 `"flat"` / `"gateway"` 时输出 `.../mcp/flat` 或 `.../mcp/gateway`；
 * - 当 `exposure` 省略时输出 `.../mcp`（若原路径已指向 `/mcp` 或 `/mcp/<exposure>` 则避免重复拼接）；
 * - 正确保留名为 `mcp` 的视图路径（`/views/mcp` -> `/views/mcp/mcp`）。
 */
export function buildMcpEndpointUrl(
  baseUrl: string,
  exposure?: McpExposureMode
): string {
  const parsed = new URL(baseUrl);
  const rawPath = parsed.pathname.replace(/\/+$/, "");
  const mcpSuffixPattern = /(?<!\/views)\/mcp(?:\/(?:flat|gateway))?$/i;

  if (exposure) {
    const stripped = rawPath.replace(mcpSuffixPattern, "");
    parsed.pathname = `${stripped}/mcp/${exposure}`;
  } else if (mcpSuffixPattern.test(rawPath)) {
    parsed.pathname = rawPath;
  } else {
    parsed.pathname = `${rawPath}/mcp`;
  }

  return parsed.toString();
}

/**
 * 校验并解析静态远端目标配置：
 * - 强制要求合法 `http://` 或 `https://` URL；
 * - 对非回环地址的明文 `http://` 严格抛出 `INSECURE_TRANSPORT`（除非显式设置 `allowInsecureHttp: true`）。
 */
function resolveStaticRemoteTarget(options: McpConnectBridgeOptions): BridgeTarget {
  const raw = options.serverUrl?.trim();
  if (!raw) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      "Static remote MCP connect bridge requires a non-empty serverUrl"
    );
  }

  const normalized = normalizeServerUrl(raw);
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch (err) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      `Invalid remote MCP serverUrl '${sanitizeUrlLabel(raw)}': ${formatError(err)}`
    );
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      `Unsupported remote MCP serverUrl protocol '${parsed.protocol}': only 'https:' and 'http:' are allowed`
    );
  }

  if (
    parsed.protocol === "http:" &&
    !isLoopbackHost(parsed.hostname) &&
    options.allowInsecureHttp !== true
  ) {
    throw new ActionDockError(
      INSECURE_TRANSPORT,
      `Refusing plaintext HTTP connection to non-loopback MCP server '${parsed.hostname}'. Use HTTPS or pass allowInsecureHttp: true (--allow-insecure-http) to override.`,
      {
        host: parsed.hostname,
        protocol: parsed.protocol,
      }
    );
  }

  const endpointUrl = buildMcpEndpointUrl(normalized, options.exposure);
  const token = options.token?.trim() || undefined;

  return {
    endpointUrl,
    token,
    label: sanitizeUrlLabel(endpointUrl),
  };
}

/**
 * 增量 SSE 帧解析器：支持跨 chunk 拆包、`\r\n` 与 `\n` 换行及多行 `data:` 字段拼接。
 */
class IncrementalSseParser {
  private buffer = "";
  private readonly decoder = new TextDecoder();

  feed(chunk: Uint8Array, onData: (data: string) => void): void {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    this.drain(onData);
  }

  flush(onData: (data: string) => void): void {
    this.buffer += this.decoder.decode();
    if (this.buffer.trim().length > 0) {
      this.buffer += "\n\n";
      this.drain(onData);
    }
  }

  private drain(onData: (data: string) => void): void {
    while (true) {
      const match = /\r?\n\r?\n/.exec(this.buffer);
      if (!match) {
        break;
      }
      const frame = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      const dataLines: string[] = [];
      for (const line of frame.split(/\r?\n/)) {
        if (line.startsWith(":")) continue; // SSE 注释心跳帧
        if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length > 0) {
        onData(dataLines.join("\n"));
      }
    }
  }
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * 默认后台拉起 `ad serve --shared` 启动器。
 * 脱离终端启动并轮询 `probeSharedServer` 直至记录就绪；由子进程登记记录，启动器不写入。
 * 启动任务不绑定调用方取消信号，由 `ensureServerStartedWithLock` 在持锁期间等待其自行结束。
 */
function createDefaultSharedServerLauncher(
  options: McpConnectBridgeOptions,
  serverName: string
): () => Promise<ServerRegistryRecord> {
  return async () => {
    const cliExec = options.cliExecutable ?? process.execPath;
    const prefixArgs =
      options.cliPrefixArgs ??
      (options.cliExecutable ? [] : process.argv[1] ? [process.argv[1]] : []);

    const serveArgs = [...prefixArgs, "serve", "--shared"];
    if (serverName !== LOCAL_SHARED_SERVER_NAME) {
      serveArgs.push("--name", serverName);
    }
    if (options.exposure) {
      serveArgs.push("--exposure", options.exposure);
    }

    const env = buildSharedServerLaunchEnv(process.env, { customHome: options.customHome });

    let spawnError: Error | undefined;
    let exitedCode: number | null | undefined;

    const child = spawn(cliExec, serveArgs, {
      detached: true,
      stdio: "ignore",
      env,
    });
    child.on("error", (err) => {
      spawnError = err;
    });
    child.on("exit", (code) => {
      exitedCode = code;
    });
    child.unref();

    const liveness: CheckServerLivenessOptions | undefined = options.liveness
      ? { fetchImpl: options.fetchImpl, ...options.liveness }
      : options.fetchImpl
        ? { fetchImpl: options.fetchImpl }
        : undefined;
    const deadline = Date.now() + (options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS);
    let lastBlocked: Extract<SharedServerProbe, { state: "blocked" }> | undefined;
    while (true) {
      if (spawnError) {
        throw new ActionDockError(
          UPSTREAM_UNAVAILABLE,
          `Failed to spawn shared server '${serverName}': ${spawnError.message}`
        );
      }
      const probe = await probeSharedServer(serverName, { customHome: options.customHome, liveness });
      if (probe.state === "ready") {
        return probe.record;
      }
      if (probe.state === "blocked") {
        lastBlocked = probe;
      }
      if (exitedCode !== undefined && exitedCode !== null && exitedCode !== 0) {
        throw new ActionDockError(
          UPSTREAM_UNAVAILABLE,
          `Shared server '${serverName}' exited prematurely with code ${exitedCode}`
        );
      }
      if (Date.now() >= deadline) {
        if (lastBlocked) {
          throw sharedServerBlockedError(serverName, lastBlocked);
        }
        throw new ActionDockError(
          UPSTREAM_UNAVAILABLE,
          `Timed out waiting for shared server '${serverName}' to become healthy`
        );
      }
      await waitMs(DEFAULT_STARTUP_POLL_MS);
    }
  };
}

class McpStdioHttpConnectBridge {
  private readonly staticTarget?: BridgeTarget;
  private readonly serverName: string;
  private readonly customHome?: string;
  private readonly exposure?: McpExposureMode;
  private readonly insecure: boolean;
  private readonly stdin: NodeJS.ReadableStream;
  private readonly stdout: NodeJS.WritableStream;
  private readonly stderr: NodeJS.WritableStream;
  private readonly fetchImpl: typeof fetch;
  private readonly liveness?: CheckServerLivenessOptions;
  private readonly lockOptions?: Omit<ServerStartupLockOptions, "customHome">;
  private readonly startServerFn?: () => Promise<ServerRegistryRecord>;
  private readonly resolveTargetFn?: () => Promise<{ record: ServerRegistryRecord; reused: boolean }>;
  private readonly onEvent?: (event: McpConnectBridgeEvent) => void;
  /** 关闭桥接器时中止本地发现/启动等待；不传给启动器，锁保留至启动任务自行结束 */
  private readonly closeAbort = new AbortController();

  private readonly startSignal?: AbortSignal;
  private target?: BridgeTarget;
  private sessionId?: string;
  private protocolVersion?: string;
  private era: "legacy" | "modern" = "legacy";
  private connectionStale = false;
  private closed = false;

  // 缓存握手与日志级别，供后端重启换端口/令牌/会话失效后对未发送请求执行透明重连重放
  private cachedInitializeParams?: Record<string, unknown>;
  private hasSentInitialized = false;
  private cachedLoggingLevel?: string;
  private cachedModernMeta?: Record<string, unknown>;

  // 持久通知长流控制
  private notificationStreamAbort?: AbortController;
  private notificationStreamOpen = false;
  private notificationStreamTask?: Promise<void>;
  private activeListenRequestId?: string;

  // 重连串行化防抖，避免并发新请求触发多次重复重握手
  private reconnectPromise?: Promise<void>;

  // 跟踪由后端推送到 IDE 的反向请求 ID（等待 IDE 回复后 POST 回后端）
  private readonly pendingServerRequests = new Set<string>();
  // 跟踪当前在途 HTTP 请求的中止控制器
  private readonly activeRequestAborts = new Set<AbortController>();
  // 顺序缓冲 stdin 文本行
  private stdinBuffer = "";
  private readonly onStdinDataBound: (chunk: Buffer | string) => void;
  private readonly onStdinEndBound: () => void;

  constructor(options: McpConnectBridgeOptions) {
    if (
      options.exposure !== undefined &&
      options.exposure !== "flat" &&
      options.exposure !== "gateway"
    ) {
      throw new ActionDockError(
        INVALID_ARGUMENT,
        `Invalid MCP connect bridge exposure '${String(options.exposure)}': expected 'flat' or 'gateway'`
      );
    }

    this.exposure = options.exposure;
    this.insecure = options.insecure === true;
    this.serverName = options.serverName ?? LOCAL_SHARED_SERVER_NAME;
    this.customHome = options.customHome;
    this.stdin = options.stdin ?? process.stdin;
    this.stdout = options.stdout ?? process.stdout;
    this.stderr = options.stderr ?? process.stderr;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.onEvent = options.onEvent;

    if (options.serverUrl !== undefined) {
      // 静态远端目标模式：立即校验 URL 与 INSECURE_TRANSPORT，不涉及任何本地注册表或启动锁
      this.staticTarget = resolveStaticRemoteTarget(options);
    } else {
      this.liveness = options.liveness
        ? { fetchImpl: this.fetchImpl, ...options.liveness }
        : { fetchImpl: this.fetchImpl };
      this.lockOptions = options.lockOptions;
      this.startServerFn =
        options.startServer ?? createDefaultSharedServerLauncher(options, this.serverName);
      this.resolveTargetFn = options.resolveTarget;
      this.startSignal = options.signal
        ? AbortSignal.any([options.signal, this.closeAbort.signal])
        : this.closeAbort.signal;
    }

    this.onStdinDataBound = (chunk) => this.handleStdinChunk(chunk);
    this.onStdinEndBound = () => {
      void this.close();
    };
  }

  getRecord(): ServerRegistryRecord | undefined {
    return this.target?.record;
  }

  getTargetUrl(): string | undefined {
    return this.target?.endpointUrl ?? this.staticTarget?.endpointUrl;
  }

  getSessionId(): string | undefined {
    return this.sessionId;
  }

  isNotificationStreamOpen(): boolean {
    return this.notificationStreamOpen;
  }

  async start(): Promise<void> {
    const resolved = await this.resolveTarget();
    this.target = resolved.target;
    this.connectionStale = false;
    this.onEvent?.({
      type: "connected",
      record: resolved.target.record,
      targetUrl: resolved.target.endpointUrl,
      reused: resolved.reused,
    });

    this.stdin.on("data", this.onStdinDataBound);
    this.stdin.once("end", this.onStdinEndBound);
    this.stdin.once("close", this.onStdinEndBound);
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.closeAbort.abort(new Error("Bridge closed"));

    this.stdin.off("data", this.onStdinDataBound);
    this.stdin.off("end", this.onStdinEndBound);
    this.stdin.off("close", this.onStdinEndBound);

    this.stopNotificationStream("bridge_closed");

    for (const ac of this.activeRequestAborts) {
      ac.abort(new Error("Bridge closed"));
    }
    this.activeRequestAborts.clear();

    // 最佳努力向 2025 后端发送 DELETE 显式释放会话
    const target = this.target;
    const sessionId = this.sessionId;
    if (target && sessionId && this.era === "legacy") {
      await this.terminateRemoteSessionBestEffort(target, sessionId);
    }

    if (this.notificationStreamTask) {
      await this.notificationStreamTask.catch(() => {});
    }

    this.onEvent?.({ type: "closed" });
  }

  private targetLabel(target?: BridgeTarget): string {
    return target?.label ?? this.staticTarget?.label ?? this.serverName;
  }

  private async resolveTarget(): Promise<{
    target: BridgeTarget;
    reused: boolean;
  }> {
    if (this.staticTarget) {
      return { target: this.staticTarget, reused: true };
    }

    if (this.resolveTargetFn) {
      const resolved = await this.resolveTargetFn();
      return { target: this.recordToTarget(resolved.record), reused: resolved.reused };
    }

    const fast = await probeSharedServer(this.serverName, {
      customHome: this.customHome,
      liveness: this.liveness,
    });
    if (fast.state === "ready") {
      return { target: this.recordToTarget(fast.record), reused: true };
    }
    if (fast.state === "blocked") {
      throw sharedServerBlockedError(this.serverName, fast);
    }

    // 缺失或原进程已死：持锁二次探测后拉起，记录损坏/无法确认/禁止复用/排空中一律拒绝
    const started = await ensureServerStartedWithLock({
      name: this.serverName,
      customHome: this.customHome,
      shared: true,
      liveness: this.liveness,
      signal: this.startSignal,
      ...this.lockOptions,
      startServer: this.startServerFn!,
    });
    return {
      target: this.recordToTarget(started.record),
      reused: started.reused,
    };
  }

  private recordToTarget(record: ServerRegistryRecord): BridgeTarget {
    return {
      endpointUrl: buildMcpEndpointUrl(record.url, this.exposure),
      token: record.token || undefined,
      record,
      label: this.serverName,
    };
  }

  /**
   * 判定 HTTP 状态码是否属于派发前前置拒绝且允许透明重连一次：
   * - 401：仅本地共享模式允许重连（可能因本机重启轮换随机令牌）；静态远端令牌固定，直接失败；
   * - 404：仅在请求携带既有 `Mcp-Session-Id` 时代表旧会话失效（允许重握手）；
   *   未携带会话 ID 时的 404 代表目标端点（如 `/mcp/gateway`）不存在，严禁重试或静默降级！
   */
  private isPreDispatchRetryableHttpStatus(
    status: number,
    sentSessionId: boolean
  ): boolean {
    if (status === 401) {
      return !this.staticTarget;
    }
    if (status === 404) {
      return sentSessionId;
    }
    return false;
  }

  private formatEndpointNotFoundMessage(target: BridgeTarget, detail?: string): string {
    const cleanUrl = sanitizeUrlLabel(target.endpointUrl);
    const trimmedDetail = detail?.trim();
    const suffix = trimmedDetail ? `: ${trimmedDetail}` : "";
    if (this.exposure) {
      return `MCP endpoint '${cleanUrl}' returned HTTP 404 (requested exposure '${this.exposure}' is not supported by target server; refusing to fall back)${suffix}`;
    }
    return `MCP endpoint '${cleanUrl}' returned HTTP 404${suffix}`;
  }

  private writeToIde(message: JsonRpcMessage): void {
    if (this.closed) return;
    try {
      this.stdout.write(`${JSON.stringify(message)}\n`);
    } catch (err) {
      this.logDiag(`Failed to write message to IDE stdout: ${formatError(err)}`);
    }
  }

  private logDiag(message: string): void {
    try {
      this.stderr.write(`[actiondock-mcp-bridge] ${message}\n`);
    } catch {
      // 忽略诊断流写入失败
    }
  }

  private handleStdinChunk(chunk: Buffer | string): void {
    if (this.closed) return;
    this.stdinBuffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");

    while (true) {
      const nlIndex = this.stdinBuffer.indexOf("\n");
      if (nlIndex === -1) break;
      const line = this.stdinBuffer.slice(0, nlIndex).replace(/\r$/, "").trim();
      this.stdinBuffer = this.stdinBuffer.slice(nlIndex + 1);
      if (!line) continue;

      let parsed: JsonRpcMessage;
      try {
        parsed = JSON.parse(line) as JsonRpcMessage;
      } catch (err) {
        this.writeToIde({
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32700,
            message: `Parse error: ${formatError(err)}`,
          },
        });
        continue;
      }

      void this.handleIdeMessage(parsed);
    }
  }

  private async handleIdeMessage(msg: JsonRpcMessage): Promise<void> {
    if (this.closed) return;

    // 1. IDE 回复后端发来的反向请求（elicitation / sampling / roots）
    if (isJsonRpcResponse(msg)) {
      const key = String(msg.id);
      this.pendingServerRequests.delete(key);
      if (!this.target || this.connectionStale) {
        return;
      }
      try {
        await this.postRaw(this.target, msg, { includeSession: true });
      } catch (err) {
        this.logDiag(`Failed to forward IDE reverse response: ${formatError(err)}`);
      }
      return;
    }

    // 2. 记录 2025/2026 握手与日志级别状态（供后端重启后透明重放）
    if (msg.method === "initialize" && isJsonRpcRequest(msg)) {
      this.era = "legacy";
      this.cachedInitializeParams = isPlainObject(msg.params)
        ? structuredClone(msg.params)
        : {};
      await this.handleInitializeRequest(msg);
      return;
    }

    if (msg.method === "notifications/initialized" && isJsonRpcNotification(msg)) {
      this.hasSentInitialized = true;
      await this.forwardNotificationWithReconnect(msg);
      if (this.target && this.sessionId && !this.notificationStreamAbort) {
        this.startLegacyNotificationStream(this.target, this.sessionId);
      }
      return;
    }

    if (msg.method === "server/discover" && isJsonRpcRequest(msg)) {
      this.era = "modern";
      if (isPlainObject(msg.params?._meta)) {
        this.cachedModernMeta = structuredClone(msg.params!._meta as Record<string, unknown>);
      }
      const ok = await this.forwardRequest(msg);
      if (ok && this.target && !this.notificationStreamAbort) {
        this.startModernListenStream(this.target);
      }
      return;
    }

    if (isModernEnvelopeRequest(msg)) {
      this.era = "modern";
      if (isPlainObject(msg.params?._meta)) {
        this.cachedModernMeta = structuredClone(msg.params!._meta as Record<string, unknown>);
      }
    }

    if (msg.method === "logging/setLevel" && isPlainObject(msg.params)) {
      if (typeof msg.params.level === "string") {
        this.cachedLoggingLevel = msg.params.level;
      }
    }

    // 3. 普通通知
    if (isJsonRpcNotification(msg)) {
      await this.forwardNotificationWithReconnect(msg);
      return;
    }

    // 4. 请求（含 tools/call 严格副作用红线保护）
    if (isJsonRpcRequest(msg)) {
      await this.forwardRequest(msg);
    }
  }

  private async handleInitializeRequest(msg: JsonRpcMessage): Promise<void> {
    if (!this.target || this.connectionStale) {
      try {
        const resolved = await this.resolveTarget();
        this.target = resolved.target;
        this.connectionStale = false;
      } catch (err) {
        this.writeToIde({
          jsonrpc: "2.0",
          id: msg.id ?? null,
          error: {
            code: -32000,
            message: `Failed to connect to MCP server '${this.targetLabel()}': ${formatError(err)}`,
          },
        });
        return;
      }
    }

    const sendInit = async (
      target: BridgeTarget
    ): Promise<{ res: Response; ok: true } | { retryable: true } | { error: unknown }> => {
      try {
        const res = await this.postRaw(target, msg, { includeSession: false });
        if (this.isPreDispatchRetryableHttpStatus(res.status, false)) {
          await res.body?.cancel().catch(() => {});
          return { retryable: true };
        }
        return { res, ok: true };
      } catch (err) {
        if (!this.staticTarget && isBeforeDispatchNetworkError(err)) {
          return { retryable: true };
        }
        return { error: err };
      }
    };

    let attempt = await sendInit(this.target);
    if ("retryable" in attempt) {
      try {
        const refreshed = await this.resolveTarget();
        this.target = refreshed.target;
        this.connectionStale = false;
        attempt = await sendInit(this.target);
      } catch (err) {
        this.writeToIde({
          jsonrpc: "2.0",
          id: msg.id ?? null,
          error: {
            code: -32000,
            message: `Failed to reconnect to MCP server '${this.targetLabel()}': ${formatError(err)}`,
          },
        });
        return;
      }
    }

    if ("error" in attempt || "retryable" in attempt) {
      const reason =
        "error" in attempt ? formatError(attempt.error) : "Backend rejected initialize";
      this.writeToIde({
        jsonrpc: "2.0",
        id: msg.id ?? null,
        error: {
          code: -32000,
          message: `Initialize failed: ${reason}`,
        },
      });
      return;
    }

    const res = attempt.res;
    if (!res.ok) {
      const detail = await res.text().catch(() => `HTTP ${res.status}`);
      if (res.status === 404) {
        const notFoundMsg = this.formatEndpointNotFoundMessage(this.target, detail);
        this.logDiag(notFoundMsg);
        this.writeToIde({
          jsonrpc: "2.0",
          id: msg.id ?? null,
          error: {
            code: -32000,
            message: notFoundMsg,
            data: {
              code: NOT_FOUND,
              status: 404,
              url: sanitizeUrlLabel(this.target.endpointUrl),
              ...(this.exposure ? { exposure: this.exposure } : {}),
            },
          },
        });
        return;
      }

      this.writeToIde({
        jsonrpc: "2.0",
        id: msg.id ?? null,
        error: {
          code: -32000,
          message: `Initialize failed with HTTP ${res.status}: ${detail}`,
          data: { status: res.status },
        },
      });
      return;
    }

    const newSessionId = res.headers.get("mcp-session-id") ?? undefined;
    if (newSessionId) {
      this.sessionId = newSessionId;
    }

    const delivered = await this.consumeHttpResponseToIde(res, msg.id!, (responseMsg) => {
      if (
        isPlainObject(responseMsg.result) &&
        typeof responseMsg.result.protocolVersion === "string"
      ) {
        this.protocolVersion = responseMsg.result.protocolVersion;
      }
    });

    if (!delivered) {
      this.writeToIde({
        jsonrpc: "2.0",
        id: msg.id ?? null,
        error: {
          code: -32000,
          message: `MCP server '${this.targetLabel(this.target)}' closed connection before completing initialize`,
        },
      });
      return;
    }

    // 2025 会话初始化成功后立即建立持久 GET SSE 通知长流（确保服务端追踪活跃桥接数）
    if (this.target && this.sessionId) {
      this.startLegacyNotificationStream(this.target, this.sessionId);
    }
  }

  private async forwardNotificationWithReconnect(msg: JsonRpcMessage): Promise<void> {
    if (this.connectionStale || !this.target) {
      try {
        await this.reconnectBackend();
      } catch (err) {
        this.logDiag(
          `Reconnect failed before forwarding notification '${msg.method}': ${formatError(err)}`
        );
        return;
      }
    }

    if (!this.target) return;
    const sentSessionId = Boolean(this.sessionId && this.era === "legacy");
    try {
      const res = await this.postRaw(this.target, msg, { includeSession: true });
      if (this.isPreDispatchRetryableHttpStatus(res.status, sentSessionId)) {
        await res.body?.cancel().catch(() => {});
        await this.reconnectBackend();
        if (this.target) {
          const retryRes = await this.postRaw(this.target, msg, { includeSession: true });
          await retryRes.body?.cancel().catch(() => {});
        }
        return;
      }
      await res.body?.cancel().catch(() => {});
    } catch (err) {
      if (isBeforeDispatchNetworkError(err)) {
        try {
          await this.reconnectBackend();
          if (this.target) {
            const retryRes = await this.postRaw(this.target, msg, { includeSession: true });
            await retryRes.body?.cancel().catch(() => {});
          }
        } catch (reErr) {
          this.logDiag(`Notification retry after reconnect failed: ${formatError(reErr)}`);
        }
      } else {
        this.markConnectionStale(`notification_error:${formatError(err)}`);
      }
    }
  }

  /**
   * 转发 JSON-RPC 请求至目标 MCP 端点：
   * - 未发送前若检测到连接陈旧，先重连、重放 `initialize` + `logging/setLevel` 并向 IDE 补发 `list_changed`，再发送该请求；
   * - 若因 `ECONNREFUSED` / 可恢复的 `401`（本地共享令牌轮换）/ 携会话 `404`（旧会话失效）在派发前即被拒绝，允许安全重连一次后发送；
   * - 若目标路径本身返回 `404`（无会话 ID，例如远端不支持 `/mcp/gateway`），显式报错且永不静默降级至 `flat`；
   * - 副作用红线：一旦 `tools/call` 已发往存活实例并在途中失联，立即返回 `SERVICE_RESULT_UNKNOWN` 工具错误，严禁在新实例上重放！
   */
  private async forwardRequest(
    msg: JsonRpcMessage,
    allowPreDispatchReconnect = true
  ): Promise<boolean> {
    const isToolCall = msg.method === "tools/call";

    // 若在发送前已知后端断连/失效，先对未发送请求执行透明重连与目录刷新通知
    if (this.connectionStale || !this.target) {
      try {
        await this.reconnectBackend();
      } catch (err) {
        const code = err instanceof ActionDockError ? err.code : UPSTREAM_UNAVAILABLE;
        this.replyRequestFailure(msg, isToolCall, code, formatError(err));
        return false;
      }
      // 重连成功后本次请求将在新实例上首次发送，若新实例再次失联不得二次重试
      allowPreDispatchReconnect = false;
    }

    const currentTarget = this.target;
    if (!currentTarget) {
      this.replyRequestFailure(
        msg,
        isToolCall,
        UPSTREAM_UNAVAILABLE,
        `No active MCP server '${this.targetLabel()}'`
      );
      return false;
    }

    const sentSessionId = Boolean(this.sessionId && this.era === "legacy");
    let res: Response;
    try {
      res = await this.postRaw(currentTarget, msg, { includeSession: true });
    } catch (err) {
      // TCP ECONNREFUSED：目标端口未监听，请求从未送达服务端 -> 属于未发送请求，允许透明重连
      if (allowPreDispatchReconnect && isBeforeDispatchNetworkError(err)) {
        this.markConnectionStale("econnrefused");
        return await this.forwardRequest(msg, false);
      }

      // 其余网络/连接重置错误均视为在途失联：严禁重放，立即返回 SERVICE_RESULT_UNKNOWN
      this.markConnectionStale(`in_flight_disconnect:${formatError(err)}`);
      this.replyInFlightUnknown(
        msg,
        isToolCall,
        `Lost connection to MCP server '${this.targetLabel(currentTarget)}' while request '${msg.method}' was in flight: ${formatError(err)}`
      );
      return false;
    }

    // 派发前可恢复拒绝（本地共享 401 令牌轮换或携会话 404 会话过期）-> 允许透明重连后发送一次
    if (
      allowPreDispatchReconnect &&
      this.isPreDispatchRetryableHttpStatus(res.status, sentSessionId)
    ) {
      await res.body?.cancel().catch(() => {});
      this.markConnectionStale(`http_${res.status}`);
      return await this.forwardRequest(msg, false);
    }

    if (!res.ok) {
      const errorText = await res.text().catch(() => `HTTP ${res.status}`);
      if (res.status === 404) {
        const notFoundMsg = this.formatEndpointNotFoundMessage(currentTarget, errorText);
        this.logDiag(notFoundMsg);
        this.replyRequestFailure(msg, isToolCall, NOT_FOUND, notFoundMsg);
        return false;
      }
      if (res.status >= 500) {
        this.replyInFlightUnknown(
          msg,
          isToolCall,
          `MCP server '${this.targetLabel(currentTarget)}' returned HTTP ${res.status} for '${msg.method}': ${errorText}`
        );
      } else {
        this.writeToIde({
          jsonrpc: "2.0",
          id: msg.id ?? null,
          error: {
            code: -32000,
            message: `HTTP ${res.status}: ${errorText}`,
            data: { status: res.status },
          },
        });
      }
      return false;
    }

    let delivered = false;
    try {
      delivered = await this.consumeHttpResponseToIde(res, msg.id!);
    } catch (err) {
      // SSE/HTTP 响应流在读取过程中断：请求已发往服务端 -> 严禁重放，立即返回 SERVICE_RESULT_UNKNOWN
      this.markConnectionStale(`stream_read_error:${formatError(err)}`);
      this.replyInFlightUnknown(
        msg,
        isToolCall,
        `Connection dropped mid-response from MCP server '${this.targetLabel(currentTarget)}' for '${msg.method}': ${formatError(err)}`
      );
      return false;
    }

    if (!delivered) {
      // 响应流在收到最终 JSON-RPC 应答前即 EOF -> 严禁重放，立即返回 SERVICE_RESULT_UNKNOWN
      this.markConnectionStale("premature_eof");
      this.replyInFlightUnknown(
        msg,
        isToolCall,
        `MCP server '${this.targetLabel(currentTarget)}' closed response stream before completing '${msg.method}'`
      );
      return false;
    }

    return true;
  }

  /**
   * 消费单次 POST 的 JSON 或 SSE 响应，将全部中间通知、反向请求与最终应答实时透传给 IDE。
   * 返回是否已收到并转发匹配 `expectedId` 的最终 JSON-RPC 应答。
   */
  private async consumeHttpResponseToIde(
    res: Response,
    expectedId: string | number,
    onMatchingResponse?: (response: JsonRpcMessage) => void
  ): Promise<boolean> {
    const contentType = res.headers.get("content-type") ?? "";
    const expectedKey = String(expectedId);

    if (contentType.includes("text/event-stream")) {
      if (!res.body) {
        return false;
      }
      const reader = res.body.getReader();
      const parser = new IncrementalSseParser();
      let gotMatchingResponse = false;

      const handleData = (rawData: string) => {
        const trimmed = rawData.trim();
        if (!trimmed) return;
        let parsed: JsonRpcMessage | JsonRpcMessage[];
        try {
          parsed = JSON.parse(trimmed) as JsonRpcMessage | JsonRpcMessage[];
        } catch {
          return;
        }
        const items = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of items) {
          if (isJsonRpcResponse(item) && String(item.id) === expectedKey) {
            gotMatchingResponse = true;
            onMatchingResponse?.(item);
            this.writeToIde(item);
          } else {
            this.forwardServerInitiatedMessageToIde(item);
          }
        }
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            parser.feed(value, handleData);
          }
        }
        parser.flush(handleData);
      } finally {
        reader.releaseLock();
      }
      return gotMatchingResponse;
    }

    const rawText = await res.text();
    if (!rawText.trim()) {
      return false;
    }
    const parsed = JSON.parse(rawText) as JsonRpcMessage | JsonRpcMessage[];
    const items = Array.isArray(parsed) ? parsed : [parsed];
    let gotMatchingResponse = false;
    for (const item of items) {
      if (isJsonRpcResponse(item) && String(item.id) === expectedKey) {
        gotMatchingResponse = true;
        onMatchingResponse?.(item);
        this.writeToIde(item);
      } else {
        this.forwardServerInitiatedMessageToIde(item);
      }
    }
    return gotMatchingResponse;
  }

  private forwardServerInitiatedMessageToIde(msg: JsonRpcMessage): void {
    if (isJsonRpcRequest(msg)) {
      this.pendingServerRequests.add(String(msg.id));
      this.writeToIde(msg);
      return;
    }
    if (isJsonRpcNotification(msg)) {
      // 过滤桥接器自身 2026 订阅确认帧，避免干扰 IDE
      if (
        msg.method === "notifications/subscriptions/acknowledged" &&
        this.activeListenRequestId &&
        (msg.params as Record<string, unknown> | undefined)?.subscriptionId ===
          this.activeListenRequestId
      ) {
        return;
      }
      this.writeToIde(msg);
    }
  }

  private replyInFlightUnknown(
    msg: JsonRpcMessage,
    isToolCall: boolean,
    message: string
  ): void {
    this.replyRequestFailure(msg, isToolCall, SERVICE_RESULT_UNKNOWN, message);
  }

  private replyRequestFailure(
    msg: JsonRpcMessage,
    isToolCall: boolean,
    code: string,
    message: string
  ): void {
    if (isToolCall) {
      this.writeToIde({
        jsonrpc: "2.0",
        id: msg.id ?? null,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ok: false,
                error: {
                  code,
                  message,
                },
              }),
            },
          ],
        },
      });
      return;
    }

    this.writeToIde({
      jsonrpc: "2.0",
      id: msg.id ?? null,
      error: {
        code: -32000,
        message: `${code}: ${message}`,
        data: { code },
      },
    });
  }

  private markConnectionStale(reason: string): void {
    this.connectionStale = true;
    this.stopNotificationStream(reason);
  }

  /**
   * 透明重连至目标服务端（仅针对未发送请求）：
   * - 本地共享模式重新读取 `<name>.json` 或按需拉起共享实例（获得新端口与新令牌）；
   * - 静态远端模式复用既有远端 URL 与令牌，不触碰任何本地注册表或启动锁；
   * - 重放缓存的 `initialize` 握手参数、`notifications/initialized` 与 `logging/setLevel`；
   * - 重建持久通知长流（`GET` SSE 或 `subscriptions/listen`）；
   * - 主动向 IDE 补发 `tools` / `resources` / `prompts` 的 `list_changed` 通知。
   */
  private async reconnectBackend(): Promise<void> {
    if (this.closed) {
      throw new ActionDockError(SERVICE_CLOSED, "MCP connect bridge is closed");
    }
    if (this.reconnectPromise) {
      return await this.reconnectPromise;
    }

    const task = (async () => {
      this.stopNotificationStream("reconnecting");
      this.sessionId = undefined;

      const resolved = await this.resolveTarget();
      const nextTarget = resolved.target;
      this.target = nextTarget;

      if (this.era === "legacy") {
        // 重放缓存的 initialize 握手与 notifications/initialized
        if (this.cachedInitializeParams !== undefined) {
          const replayInitId = `bridge-reinit-${randomUUID()}`;
          const initRes = await this.postRaw(
            nextTarget,
            {
              jsonrpc: "2.0",
              id: replayInitId,
              method: "initialize",
              params: this.cachedInitializeParams,
            },
            { includeSession: false }
          );
          if (!initRes.ok) {
            const detail = await initRes.text().catch(() => `HTTP ${initRes.status}`);
            if (initRes.status === 404) {
              throw new ActionDockError(
                NOT_FOUND,
                this.formatEndpointNotFoundMessage(nextTarget, detail)
              );
            }
            throw new ActionDockError(
              UPSTREAM_UNAVAILABLE,
              `Failed to replay initialize on reconnected server '${this.targetLabel(nextTarget)}': HTTP ${initRes.status} ${detail}`
            );
          }
          const nextSessionId = initRes.headers.get("mcp-session-id") ?? undefined;
          if (nextSessionId) {
            this.sessionId = nextSessionId;
          }
          const initBody = await this.readFirstJsonRpcResponse(initRes);
          if (
            initBody &&
            isPlainObject(initBody.result) &&
            typeof initBody.result.protocolVersion === "string"
          ) {
            this.protocolVersion = initBody.result.protocolVersion;
          }

          if (this.hasSentInitialized) {
            const initializedRes = await this.postRaw(
              nextTarget,
              {
                jsonrpc: "2.0",
                method: "notifications/initialized",
              },
              { includeSession: true }
            );
            await initializedRes.body?.cancel().catch(() => {});
          }
        }

        // 重放缓存的 logging/setLevel
        if (this.cachedLoggingLevel) {
          const logRes = await this.postRaw(
            nextTarget,
            {
              jsonrpc: "2.0",
              id: `bridge-loglevel-${randomUUID()}`,
              method: "logging/setLevel",
              params: { level: this.cachedLoggingLevel },
            },
            { includeSession: true }
          );
          await logRes.body?.cancel().catch(() => {});
        }

        if (this.sessionId) {
          this.startLegacyNotificationStream(nextTarget, this.sessionId);
        }
      } else {
        // 2026 modern 协议：重建 subscriptions/listen 通知长流
        this.startModernListenStream(nextTarget);
      }

      this.connectionStale = false;
      this.onEvent?.({
        type: "reconnected",
        record: nextTarget.record,
        targetUrl: nextTarget.endpointUrl,
        sessionId: this.sessionId,
      });

      // 重连并重建会话后立即向 IDE 补发目录变更通知，确保刷新离线期间的目录变更
      for (const method of LIST_CHANGED_NOTIFICATIONS) {
        this.writeToIde({
          jsonrpc: "2.0",
          method,
        });
      }
    })();

    this.reconnectPromise = task;
    try {
      await task;
    } finally {
      if (this.reconnectPromise === task) {
        this.reconnectPromise = undefined;
      }
    }
  }

  private async readFirstJsonRpcResponse(res: Response): Promise<JsonRpcMessage | undefined> {
    const contentType = res.headers.get("content-type") ?? "";
    const text = await res.text();
    if (contentType.includes("text/event-stream")) {
      const blocks = text.split(/\r?\n\r?\n/);
      for (const block of blocks) {
        const dataLines = block
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart());
        if (dataLines.length > 0) {
          try {
            return JSON.parse(dataLines.join("\n")) as JsonRpcMessage;
          } catch {
            // 忽略非 JSON SSE 帧
          }
        }
      }
      return undefined;
    }
    if (!text.trim()) return undefined;
    try {
      return JSON.parse(text) as JsonRpcMessage;
    } catch {
      return undefined;
    }
  }

  private fetchWithTransport(
    url: string,
    init: RequestInit
  ): Promise<Response> {
    const fetchInit: RequestInit & { dispatcher?: unknown } = { ...init };
    if (this.insecure) {
      applyTransportOptions(fetchInit, { insecure: true });
    }
    return this.fetchImpl(url, fetchInit);
  }

  /**
   * 维持 2025 协议的持久 `GET` SSE 通知长流，
   * 使服务端可通过 TCP 长流存活准确感知活跃桥接数量并实时下发目录变更。
   */
  private startLegacyNotificationStream(
    target: BridgeTarget,
    sessionId: string
  ): void {
    this.stopNotificationStream("replacing_stream");
    if (this.closed) return;

    const ac = new AbortController();
    this.notificationStreamAbort = ac;

    const headers: Record<string, string> = {
      Accept: "text/event-stream",
      "Mcp-Session-Id": sessionId,
    };
    if (target.token) {
      headers.Authorization = `Bearer ${target.token}`;
    }
    if (this.protocolVersion) {
      headers["MCP-Protocol-Version"] = this.protocolVersion;
    }

    const task = (async () => {
      try {
        const res = await this.fetchWithTransport(target.endpointUrl, {
          method: "GET",
          headers,
          signal: ac.signal,
        });
        if (!res.ok || !res.body) {
          await res.body?.cancel().catch(() => {});
          if (!ac.signal.aborted && !this.closed) {
            this.connectionStale = true;
            this.onEvent?.({
              type: "stream_closed",
              reason: `http_${res.status}`,
            });
          }
          return;
        }

        this.notificationStreamOpen = true;
        this.onEvent?.({
          type: "stream_opened",
          era: "legacy",
          sessionId,
        });

        await this.pumpSseNotificationStream(res.body, ac.signal);

        if (!ac.signal.aborted && !this.closed) {
          this.connectionStale = true;
          this.onEvent?.({
            type: "stream_closed",
            reason: "eof",
          });
        }
      } catch (err) {
        if (!ac.signal.aborted && !this.closed) {
          this.connectionStale = true;
          this.onEvent?.({
            type: "stream_closed",
            reason: formatError(err),
          });
        }
      } finally {
        if (this.notificationStreamAbort === ac) {
          this.notificationStreamOpen = false;
          this.notificationStreamAbort = undefined;
        }
      }
    })();

    this.notificationStreamTask = task;
  }

  /**
   * 维持 2026 modern 协议的持久 `subscriptions/listen` SSE 通知长流。
   */
  private startModernListenStream(target: BridgeTarget): void {
    this.stopNotificationStream("replacing_stream");
    if (this.closed) return;

    const ac = new AbortController();
    this.notificationStreamAbort = ac;
    const listenId = `bridge-listen-${randomUUID()}`;
    this.activeListenRequestId = listenId;

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "text/event-stream, application/json",
    };
    if (target.token) {
      headers.Authorization = `Bearer ${target.token}`;
    }

    const params: Record<string, unknown> = {
      tools: true,
      resources: true,
      prompts: true,
      ...(this.cachedModernMeta ? { _meta: this.cachedModernMeta } : {}),
    };

    const task = (async () => {
      try {
        const res = await this.fetchWithTransport(target.endpointUrl, {
          method: "POST",
          headers,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: listenId,
            method: "subscriptions/listen",
            params,
          }),
          signal: ac.signal,
        });
        if (!res.ok || !res.body) {
          await res.body?.cancel().catch(() => {});
          if (!ac.signal.aborted && !this.closed) {
            this.connectionStale = true;
            this.onEvent?.({
              type: "stream_closed",
              reason: `http_${res.status}`,
            });
          }
          return;
        }

        this.notificationStreamOpen = true;
        this.onEvent?.({
          type: "stream_opened",
          era: "modern",
        });

        await this.pumpSseNotificationStream(res.body, ac.signal);

        if (!ac.signal.aborted && !this.closed) {
          this.connectionStale = true;
          this.onEvent?.({
            type: "stream_closed",
            reason: "eof",
          });
        }
      } catch (err) {
        if (!ac.signal.aborted && !this.closed) {
          this.connectionStale = true;
          this.onEvent?.({
            type: "stream_closed",
            reason: formatError(err),
          });
        }
      } finally {
        if (this.notificationStreamAbort === ac) {
          this.notificationStreamOpen = false;
          this.notificationStreamAbort = undefined;
          this.activeListenRequestId = undefined;
        }
      }
    })();

    this.notificationStreamTask = task;
  }

  private async pumpSseNotificationStream(
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal
  ): Promise<void> {
    const reader = body.getReader();
    const parser = new IncrementalSseParser();
    const handleData = (rawData: string) => {
      const trimmed = rawData.trim();
      if (!trimmed) return;
      let parsed: JsonRpcMessage | JsonRpcMessage[];
      try {
        parsed = JSON.parse(trimmed) as JsonRpcMessage | JsonRpcMessage[];
      } catch {
        return;
      }
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        this.forwardServerInitiatedMessageToIde(item);
      }
    };

    try {
      while (!signal.aborted && !this.closed) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          parser.feed(value, handleData);
        }
      }
      parser.flush(handleData);
    } finally {
      reader.releaseLock();
    }
  }

  private stopNotificationStream(reason: string): void {
    const ac = this.notificationStreamAbort;
    this.notificationStreamAbort = undefined;
    this.notificationStreamOpen = false;
    this.activeListenRequestId = undefined;
    if (ac && !ac.signal.aborted) {
      ac.abort(new Error(reason));
    }
  }

  private async postRaw(
    target: BridgeTarget,
    message: JsonRpcMessage,
    opts: { includeSession: boolean }
  ): Promise<Response> {
    const ac = new AbortController();
    this.activeRequestAborts.add(ac);

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (target.token) {
      headers.Authorization = `Bearer ${target.token}`;
    }
    if (opts.includeSession && this.sessionId && this.era === "legacy") {
      headers["Mcp-Session-Id"] = this.sessionId;
    }
    if (this.protocolVersion && this.era === "legacy") {
      headers["MCP-Protocol-Version"] = this.protocolVersion;
    }

    try {
      return await this.fetchWithTransport(target.endpointUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(message),
        signal: ac.signal,
      });
    } finally {
      this.activeRequestAborts.delete(ac);
    }
  }

  private async terminateRemoteSessionBestEffort(
    target: BridgeTarget,
    sessionId: string
  ): Promise<void> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), DEFAULT_DELETE_TIMEOUT_MS);
    timer.unref?.();
    try {
      const headers: Record<string, string> = {
        "Mcp-Session-Id": sessionId,
      };
      if (target.token) {
        headers.Authorization = `Bearer ${target.token}`;
      }
      if (this.protocolVersion) {
        headers["MCP-Protocol-Version"] = this.protocolVersion;
      }
      const res = await this.fetchWithTransport(target.endpointUrl, {
        method: "DELETE",
        headers,
        signal: ac.signal,
      });
      await res.body?.cancel().catch(() => {});
    } catch {
      // 停机清理阶段忽略 DELETE 失败
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * 启动薄 STDIO -> HTTP MCP 桥接器（支持本机共享实例与静态远端目标双模式）。
 *
 * - 本地共享模式（`serverName`）：通过 `probeSharedServer` / `ensureServerStartedWithLock` 发现或按需拉起共享实例，
 *   记录损坏、进程存活但无法确认、实例不符、禁止复用或排空中一律拒绝，不覆盖记录也不启动第二个实例；
 *   按 `exposure` 定向访问 `/mcp`、`/mcp/flat` 或 `/mcp/gateway`；
 * - 静态远端模式（`serverUrl`）：跳过本地注册表与文件锁，强制执行 `INSECURE_TRANSPORT` 校验并支持自签名 `insecure` TLS 调度器，
 *   支持根地址与 `/views/<view>` 虚拟视图路径，若目标不支持 `/mcp/gateway`（404）显式报错且不静默降级；
 * - 维持持久通知长流（2025 `GET` SSE 或 2026 `subscriptions/listen`），支持派发前透明重连、重放握手与补发 `list_changed`；
 * - 严格守住副作用红线：在途 `tools/call` 断链立即返回 `SERVICE_RESULT_UNKNOWN`，永不重放。
 */
export async function startMcpConnectBridge(
  options: McpConnectBridgeOptions = {}
): Promise<McpConnectBridgeHandle> {
  const bridge = new McpStdioHttpConnectBridge(options);
  await bridge.start();

  const shouldBindSignals =
    options.handleProcessSignals ??
    (!options.stdin && !options.stdout);

  let sigintHandler: (() => void) | undefined;
  let sigtermHandler: (() => void) | undefined;

  const unbindSignals = () => {
    if (sigintHandler) {
      process.off("SIGINT", sigintHandler);
      sigintHandler = undefined;
    }
    if (sigtermHandler) {
      process.off("SIGTERM", sigtermHandler);
      sigtermHandler = undefined;
    }
  };

  if (shouldBindSignals) {
    const onSignal = () => {
      unbindSignals();
      bridge
        .close()
        .then(() => {
          process.exit(0);
        })
        .catch(() => {
          process.exit(1);
        });
    };
    sigintHandler = onSignal;
    sigtermHandler = onSignal;
    process.once("SIGINT", sigintHandler);
    process.once("SIGTERM", sigtermHandler);
  }

  return {
    getRecord: () => bridge.getRecord(),
    getTargetUrl: () => bridge.getTargetUrl(),
    getSessionId: () => bridge.getSessionId(),
    isNotificationStreamOpen: () => bridge.isNotificationStreamOpen(),
    close: async () => {
      unbindSignals();
      await bridge.close();
    },
  };
}
