import { randomUUID } from "node:crypto";
import {
  matchesManagedAccess,
  sameManagedAccess,
  type EffectiveServerPolicy,
  type ManagedAccessFilter,
  type ManagedAccessIdentity,
} from "@actiondock/core/server";
import {
  isInitializeRequest,
  WebStandardStreamableHTTPServerTransport,
  type AuthInfo,
  type RegisteredPrompt,
  type RegisteredResource,
  type RegisteredTool,
  type ServerEvent,
  type ServerEventBus,
} from "@modelcontextprotocol/server";
import type { ActionDockMcpServer, McpReconcileCategories } from "./adapter";
import type { McpExposureMode } from "./types";

/** 默认 2025 有状态会话空闲超时：30 分钟 */
export const DEFAULT_LEGACY_SESSION_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
/** 默认 2025 有状态会话最大并发上限 */
export const DEFAULT_LEGACY_MAX_SESSIONS = 256;
/** 默认 SSE 保活心跳间隔：15 秒 */
export const DEFAULT_LEGACY_KEEP_ALIVE_MS = 15_000;

/**
 * 2025 有状态 MCP 会话记录。
 * 强绑定 viewName 与 exposure，并保留工具/资源/提示词注册句柄引用以支持热变更全量对账。
 */
export interface LegacySessionRecord {
  readonly sessionId: string;
  readonly viewName: string;
  readonly exposure: McpExposureMode;
  readonly identity?: ManagedAccessIdentity;
  readonly server: ActionDockMcpServer;
  readonly transport: WebStandardStreamableHTTPServerTransport;
  readonly toolHandles: ReadonlyMap<string, RegisteredTool>;
  readonly resourceHandles: ReadonlyMap<string, RegisteredResource>;
  readonly promptHandles: ReadonlyMap<string, RegisteredPrompt>;
  readonly createdAt: number;
  lastActiveAt: number;
  closed: boolean;
}

/**
 * 2025 有状态会话池配置选项。
 */
export interface LegacyMcpSessionPoolOptions {
  /** 按视图名称与暴露模式构造独立 ActionDockMcpServer 实例的工厂 */
  serverFactory: (viewName: string, exposure: McpExposureMode, policy?: EffectiveServerPolicy) => Promise<ActionDockMcpServer>;
  /** 默认工具暴露模式（当请求上下文未显式指定时回退，默认 "flat"） */
  defaultExposure?: McpExposureMode;
  /** 共享事件总线，用于接收目录变更并驱动所有活跃会话全量句柄对账 */
  bus: ServerEventBus;
  /** 空闲会话超时毫秒数（默认 30 分钟） */
  idleTimeoutMs?: number;
  /** 最大并发活跃会话数（默认 256） */
  maxSessions?: number;
  /** SSE 保活心跳间隔毫秒数（默认 15000） */
  keepAliveMs?: number;
  /** 空闲扫描定时器间隔毫秒数 */
  cleanupIntervalMs?: number;
  /** 可注入时钟（单元测试确定性控制用） */
  now?: () => number;
  /** 异步错误汇报回调 */
  onerror?: (error: Error) => void;
}

/**
 * 单次请求路由上下文选项。
 */
export interface LegacySessionRequestOptions {
  /** 鉴权命中的视图名称（默认 "default"） */
  viewName?: string;
  /** 路由路径显式指定的工具暴露模式（缺省回退至会话池 defaultExposure） */
  exposure?: McpExposureMode;
  /** 由前置中间件单次解析得到的 JSON 请求体 */
  parsedBody?: unknown;
  /** 可选认证信息透传 */
  authInfo?: AuthInfo;
  policy?: EffectiveServerPolicy;
  isAccessCurrent?: () => boolean;
}

function createJsonRpcErrorResponse(
  status: number,
  code: number,
  message: string
): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code, message },
      id: null,
    }),
    {
      status,
      headers: {
        "Content-Type": "application/json",
      },
    }
  );
}

const SSE_PRIMING_COMMENT = new TextEncoder().encode(": connected\n\n");

/**
 * 为 2025 GET /mcp 独立 SSE 推送流前置一条标准注释帧（": connected\n\n"）。
 * Node.js http.ServerResponse 在未写入首字节前不会刷出响应头，前置注释帧可确保
 * 客户端立即收到 200 text/event-stream 响应头而不必苦等首个 keep-alive 周期。
 */
function withImmediateSseFlush(response: Response): Response {
  const contentType = response.headers.get("content-type") ?? "";
  if (!response.body || !contentType.includes("text/event-stream")) {
    return response;
  }
  const reader = response.body.getReader();
  let primed = false;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!primed) {
        primed = true;
        controller.enqueue(SSE_PRIMING_COMMENT);
        return;
      }
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        controller.error(err);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } catch {
        // 忽略底层流重复取消异常
      }
    },
  });
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function isInitializePayload(body: unknown): boolean {
  if (Array.isArray(body)) {
    return body.some((item) => isInitializeRequest(item));
  }
  return isInitializeRequest(body);
}

/**
 * 2025 协议有状态流式 HTTP 会话池。
 *
 * 职责边界：
 * - 为每个 initialize 握手分配唯一 Mcp-Session-Id 并强绑定至当前 viewName；
 * - 拒绝跨视图携带他人 Mcp-Session-Id 的请求（返回 403），拒绝未知/过期会话（返回 404）；
 * - 订阅共享 ServerEventBus，目录变化时全量对账每个活跃会话的 Tool/Resource/Prompt 句柄；
 * - 强制执行 30 分钟空闲超时回收与最大并发会话上限，并在 DELETE 或流断开时及时释放资源；
 * - 兼容无 Mcp-Session-Id 的传统无状态 POST 请求（单次临时传输执行后立即释放）。
 */
export class LegacyMcpSessionPool {
  private readonly sessions = new Map<string, LegacySessionRecord>();
  private readonly serverFactory: (
    viewName: string,
    exposure: McpExposureMode,
    policy?: EffectiveServerPolicy,
  ) => Promise<ActionDockMcpServer>;
  private readonly defaultExposure: McpExposureMode;
  private readonly idleTimeoutMs: number;
  private readonly maxSessions: number;
  private readonly keepAliveMs: number;
  private readonly now: () => number;
  private readonly onerror?: (error: Error) => void;
  private readonly unsubscribeBus: () => void;
  private cleanupTimer?: ReturnType<typeof setInterval>;
  private closed = false;
  private pendingBusReconcile: Promise<void> = Promise.resolve();
  private initializing = 0;

  constructor(options: LegacyMcpSessionPoolOptions) {
    this.serverFactory = options.serverFactory;
    this.defaultExposure = options.defaultExposure ?? "flat";
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_LEGACY_SESSION_IDLE_TIMEOUT_MS;
    this.maxSessions = options.maxSessions ?? DEFAULT_LEGACY_MAX_SESSIONS;
    this.keepAliveMs = options.keepAliveMs ?? DEFAULT_LEGACY_KEEP_ALIVE_MS;
    this.now = options.now ?? (() => Date.now());
    this.onerror = options.onerror;

    this.unsubscribeBus = options.bus.subscribe((event) => {
      const task = this.pendingBusReconcile.then(
        () => this.handleBusEvent(event),
        () => this.handleBusEvent(event)
      );
      this.pendingBusReconcile = task.catch((err) => {
        this.reportError(err);
      });
    });

    const sweepIntervalMs =
      options.cleanupIntervalMs ?? Math.max(1000, Math.min(Math.floor(this.idleTimeoutMs / 2), 60_000));
    this.cleanupTimer = setInterval(() => {
      void this.evictIdleSessions();
    }, sweepIntervalMs);
    this.cleanupTimer.unref?.();
  }

  /** 当前活跃会话数量 */
  get size(): number {
    return this.sessions.size;
  }

  /** 按会话 ID 查询只读会话记录（供观测与测试断言） */
  getSession(sessionId: string): LegacySessionRecord | undefined {
    return this.sessions.get(sessionId);
  }

  /** 等待所有已入队的事件总线对账任务完成 */
  async flushReconciliations(): Promise<void> {
    await this.pendingBusReconcile;
  }

  /**
   * 主动对所有活跃会话执行一次全量或分类句柄对账。
   */
  async reconcileAll(categories?: McpReconcileCategories): Promise<void> {
    const activeSessions = Array.from(this.sessions.values()).filter((s) => !s.closed);
    await Promise.all(
      activeSessions.map(async (session) => {
        try {
          await session.server.reconcile(categories);
        } catch (err) {
          this.reportError(err);
        }
      })
    );
  }

  /**
   * 扫描并清理已超过 idleTimeoutMs 未活跃的空闲会话。
   */
  async evictIdleSessions(): Promise<number> {
    const current = this.now();
    const expired: LegacySessionRecord[] = [];
    for (const record of this.sessions.values()) {
      if (record.closed || current - record.lastActiveAt >= this.idleTimeoutMs) {
        expired.push(record);
      }
    }
    await Promise.all(expired.map((record) => this.disposeSession(record)));
    return expired.length;
  }

  /**
   * 处理单次 2025 时代 HTTP MCP 请求（POST / GET / DELETE）。
   */
  async handleRequest(
    req: Request,
    options: LegacySessionRequestOptions = {}
  ): Promise<Response> {
    if (this.closed) {
      return createJsonRpcErrorResponse(503, -32000, "MCP session pool is closed");
    }

    if (options.policy?.identity && !options.isAccessCurrent?.()) {
      return createJsonRpcErrorResponse(401, -32000, "Managed MCP access has changed");
    }

    const viewName = options.viewName ?? "default";
    const exposure: McpExposureMode = options.exposure ?? this.defaultExposure;
    const sessionId = req.headers.get("mcp-session-id")?.trim();

    if (sessionId) {
      return this.handleExistingSessionRequest(req, sessionId, viewName, exposure, options);
    }

    if (req.method !== "POST") {
      return createJsonRpcErrorResponse(
        400,
        -32000,
        "Bad Request: Mcp-Session-Id header is required"
      );
    }

    let parsedBody = options.parsedBody;
    if (parsedBody === undefined) {
      try {
        parsedBody = await req.clone().json();
      } catch {
        return createJsonRpcErrorResponse(400, -32700, "Parse error: Invalid JSON");
      }
    }

    if (isInitializePayload(parsedBody)) {
      return this.handleInitializeRequest(req, viewName, exposure, { ...options, parsedBody });
    }

    return this.handleStatelessFallbackPost(req, viewName, exposure, { ...options, parsedBody });
  }

  async revoke(filter: ManagedAccessFilter): Promise<void> {
    const targets = [...this.sessions.values()].filter((record) => record.identity && matchesManagedAccess(record.identity, filter));
    await Promise.all(targets.map((record) => this.disposeSession(record)));
  }

  /**
   * 关闭会话池、取消总线订阅、停止巡检定时器并销毁所有活跃会话。
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribeBus();
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
    const all = Array.from(this.sessions.values());
    this.sessions.clear();
    await Promise.all(all.map((record) => this.disposeSession(record)));
  }

  private async handleExistingSessionRequest(
    req: Request,
    sessionId: string,
    viewName: string,
    exposure: McpExposureMode,
    options: LegacySessionRequestOptions
  ): Promise<Response> {
    const record = this.sessions.get(sessionId);
    if (!record || record.closed) {
      return createJsonRpcErrorResponse(404, -32001, "Session not found");
    }

    // 视图与暴露模式强绑定检查：严禁跨视图或跨暴露模式复用或劫持会话
    if (record.viewName !== viewName || !sameManagedAccess(record.identity, options.policy?.identity)) {
      return createJsonRpcErrorResponse(
        403,
        -32003,
        "Forbidden: Mcp-Session-Id does not belong to the current authorization"
      );
    }
    if (record.exposure !== exposure) {
      return createJsonRpcErrorResponse(
        403,
        -32003,
        "Forbidden: Mcp-Session-Id does not match the requested exposure mode"
      );
    }

    if (this.now() - record.lastActiveAt >= this.idleTimeoutMs) {
      await this.disposeSession(record);
      return createJsonRpcErrorResponse(404, -32001, "Session expired");
    }

    record.lastActiveAt = this.now();

    if (req.method === "GET" && req.signal) {
      const onAbort = () => {
        try {
          record.transport.closeStandaloneSSEStream();
        } catch {
          // 忽略已关闭流的重复清理
        }
      };
      if (req.signal.aborted) {
        onAbort();
      } else {
        req.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const response = await record.transport.handleRequest(req, {
      parsedBody: options.parsedBody,
      authInfo: options.authInfo,
    });
    if (req.method === "GET") {
      return withImmediateSseFlush(response);
    }
    return response;
  }

  private async handleInitializeRequest(
    req: Request,
    viewName: string,
    exposure: McpExposureMode,
    options: LegacySessionRequestOptions,
  ): Promise<Response> {
    await this.evictIdleSessions();
    if (this.sessions.size + this.initializing >= this.maxSessions) {
      return createJsonRpcErrorResponse(
        503,
        -32000,
        "Service Unavailable: Maximum active MCP sessions reached"
      );
    }

    this.initializing++;
    try {
      return await this.initializeSession(req, viewName, exposure, options);
    } finally {
      this.initializing--;
    }
  }

  private async initializeSession(
    req: Request,
    viewName: string,
    exposure: McpExposureMode,
    { parsedBody, authInfo, policy, isAccessCurrent }: LegacySessionRequestOptions,
  ): Promise<Response> {
    const server = await this.serverFactory(viewName, exposure, policy);
    let record: LegacySessionRecord | undefined;

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      keepAliveMs: this.keepAliveMs,
      onsessioninitialized: (newSessionId) => {
        const ts = this.now();
        record = {
          sessionId: newSessionId,
          viewName,
          exposure,
          identity: policy?.identity,
          server,
          transport,
          toolHandles: server.toolHandles,
          resourceHandles: server.resourceHandles,
          promptHandles: server.promptHandles,
          createdAt: ts,
          lastActiveAt: ts,
          closed: false,
        };
        this.sessions.set(newSessionId, record);
      },
      onsessionclosed: async (closedSessionId) => {
        const existing = this.sessions.get(closedSessionId) ?? record;
        if (existing) {
          await this.disposeSession(existing, true);
        }
      },
    });

    transport.onclose = () => {
      if (record && !record.closed) {
        void this.disposeSession(record, true);
      }
    };
    transport.onerror = (err) => {
      this.reportError(err);
    };

    try {
      await server.connect(transport);
      if (this.closed || (isAccessCurrent && !isAccessCurrent())) {
        await this.safeClosePair(transport, server);
        return this.closed
          ? createJsonRpcErrorResponse(503, -32000, "MCP session pool is closed")
          : createJsonRpcErrorResponse(401, -32000, "Managed MCP access has changed");
      }
      const response = await transport.handleRequest(req, {
        parsedBody,
        authInfo,
      });

      if (this.closed || (isAccessCurrent && !isAccessCurrent())) {
        if (record) await this.disposeSession(record);
        else await this.safeClosePair(transport, server);
        return this.closed
          ? createJsonRpcErrorResponse(503, -32000, "MCP session pool is closed")
          : createJsonRpcErrorResponse(401, -32000, "Managed MCP access has changed");
      }
      if (!transport.sessionId || response.status >= 400) {
        if (record) {
          await this.disposeSession(record);
        } else {
          await this.safeClosePair(transport, server);
        }
      }

      return response;
    } catch (err) {
      if (record) {
        await this.disposeSession(record);
      } else {
        await this.safeClosePair(transport, server);
      }
      throw err;
    }
  }

  /**
   * 兼容既有无状态 2025 HTTP 客户端：未携带 Mcp-Session-Id 且非 initialize 的 POST 请求，
   * 采用单次无状态传输执行并随响应完成自动释放资源。
   */
  private async handleStatelessFallbackPost(
    req: Request,
    viewName: string,
    exposure: McpExposureMode,
    options: LegacySessionRequestOptions,
  ): Promise<Response> {
    const { parsedBody, authInfo, policy, isAccessCurrent } = options;
    const server = await this.serverFactory(viewName, exposure, policy);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      keepAliveMs: this.keepAliveMs,
    });
    transport.onerror = (err) => {
      this.reportError(err);
    };

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      void this.safeClosePair(transport, server);
    };

    try {
      await server.connect(transport);
      if (this.closed || (isAccessCurrent && !isAccessCurrent())) {
        cleanup();
        return createJsonRpcErrorResponse(401, -32000, "Managed MCP access has changed");
      }
      const response = await transport.handleRequest(req, {
        parsedBody,
        authInfo,
      });

      const contentType = response.headers.get("content-type") ?? "";
      if (!response.body || !contentType.includes("text/event-stream")) {
        cleanup();
        return response;
      }

      // SSE 流式响应：包装 ReadableStream，在读完或取消后立即回收临时实例
      const reader = response.body.getReader();
      const wrappedBody = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) {
              controller.close();
              cleanup();
              return;
            }
            controller.enqueue(value);
          } catch (err) {
            cleanup();
            controller.error(err);
          }
        },
        async cancel(reason) {
          try {
            await reader.cancel(reason);
          } finally {
            cleanup();
          }
        },
      });

      return new Response(wrappedBody, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    } catch (err) {
      cleanup();
      throw err;
    }
  }

  private async handleBusEvent(event: ServerEvent): Promise<void> {
    if (this.closed) return;
    switch (event.kind) {
      case "tools_list_changed":
        await this.reconcileAll({ tools: true, resources: false, prompts: false });
        break;
      case "resources_list_changed":
        await this.reconcileAll({ tools: false, resources: true, prompts: false });
        break;
      case "prompts_list_changed":
        await this.reconcileAll({ tools: false, resources: false, prompts: true });
        break;
      case "resource_updated": {
        const activeSessions = Array.from(this.sessions.values()).filter((s) => !s.closed);
        await Promise.all(
          activeSessions.map(async (session) => {
            if (!session.resourceHandles.has(event.uri)) return;
            try {
              if (session.server.isConnected()) {
                await session.server.server.sendResourceUpdated({ uri: event.uri });
              }
            } catch (err) {
              this.reportError(err);
            }
          })
        );
        break;
      }
    }
  }

  private async disposeSession(
    record: LegacySessionRecord,
    skipTransportClose = false
  ): Promise<void> {
    if (record.closed) return;
    record.closed = true;
    this.sessions.delete(record.sessionId);
    if (!skipTransportClose) {
      try {
        await record.transport.close();
      } catch {
        // 忽略重复关闭错误
      }
    }
    try {
      await record.server.close();
    } catch {
      // 忽略关闭错误
    }
  }

  private async safeClosePair(
    transport: WebStandardStreamableHTTPServerTransport,
    server: ActionDockMcpServer
  ): Promise<void> {
    try {
      await transport.close();
    } catch {
      // 忽略关闭错误
    }
    try {
      await server.close();
    } catch {
      // 忽略关闭错误
    }
  }

  private reportError(err: unknown): void {
    const error = err instanceof Error ? err : new Error(String(err));
    this.onerror?.(error);
  }
}
