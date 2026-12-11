import type { JsonSchema, JsonValue } from "@actiondock/sdk";
import {
  ACCESS_DENIED,
  ActionDockError,
} from "@actiondock/core";
import {
  DEFAULT_UPSTREAM_ALLOW_BRIDGE,
  SERVICE_CLOSED,
  SERVICE_RESULT_UNKNOWN,
  UPSTREAM_NOT_FOUND,
  UPSTREAM_UNAVAILABLE,
  type ErrorCode,
  type UpstreamAuthResolver,
  type UpstreamBridgeCapability,
  type UpstreamCallToolOptions,
  type UpstreamCallToolResult,
  type UpstreamListToolsOptions,
  type UpstreamListToolsResult,
  type UpstreamLogNotification,
  type UpstreamMcpConnector,
  type UpstreamProgressNotification,
  type UpstreamRawTool,
  type UpstreamReverseRequest,
  type UpstreamReverseResponse,
  type UpstreamServerInfo,
} from "@actiondock/core/upstream";

/** 模拟工具处理器上下文 */
export interface FakeUpstreamToolHandlerContext {
  call: UpstreamCallToolOptions;
  emitProgress: (progress: number, total?: number, message?: string) => void;
  emitLog: (
    level: UpstreamLogNotification["level"],
    message: string,
    data?: JsonValue,
    logger?: string
  ) => void;
  sendReverseRequest: (request: UpstreamReverseRequest) => Promise<UpstreamReverseResponse>;
}

/** 模拟工具自定义执行函数 */
export type FakeUpstreamToolHandler = (
  args: Record<string, unknown>,
  ctx: FakeUpstreamToolHandlerContext
) => Promise<UpstreamCallToolResult> | UpstreamCallToolResult;

/** 模拟上游单个工具定义 */
export interface FakeUpstreamToolSpec {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: JsonSchema;
  outputSchema?: JsonSchema;
  annotations?: Record<string, JsonValue>;
  /** 静态返回结果（未提供 handler 时使用） */
  result?: UpstreamCallToolResult;
  /** 动态工具处理器 */
  handler?: FakeUpstreamToolHandler;
  /** 模拟执行耗时（毫秒，响应 AbortSignal 中止） */
  delayMs?: number;
  /** 调用期间依次发射的进度通知 */
  progress?: UpstreamProgressNotification[];
  /** 调用期间依次发射的日志通知 */
  logs?: UpstreamLogNotification[];
  /** 调用期间依次发起的上游反向请求（受 allowBridge 白名单约束） */
  reverseRequests?: UpstreamReverseRequest[];
  /** 模拟请求发出后断链（抛出 SERVICE_RESULT_UNKNOWN，严禁自动重试） */
  disconnectAfterDispatch?: boolean;
  /** 模拟抛出指定错误 */
  failWith?: Error | { code: ErrorCode; message: string; details?: unknown };
}

/** 模拟上游服务端配置 */
export interface FakeUpstreamServerDefinition {
  serverInfo?: UpstreamServerInfo;
  tools: FakeUpstreamToolSpec[];
  /** 上游是否可用（默认 true；false 时抛出 UPSTREAM_UNAVAILABLE） */
  available?: boolean;
  /** 自定义 listTools 失败异常 */
  listToolsError?: Error;
  /** 当调用方未注入 onReverseRequest 时的默认前端反向请求处理器 */
  reverseRequestHandler?: (
    request: UpstreamReverseRequest,
    call: UpstreamCallToolOptions
  ) => Promise<UpstreamReverseResponse> | UpstreamReverseResponse;
}

/** 记录单次反向请求审计条目 */
export interface FakeReverseRequestRecord {
  upstreamName: string;
  toolName: string;
  requestId?: string;
  runId: string;
  request: UpstreamReverseRequest;
  requiredCapability: UpstreamBridgeCapability;
  allowed: boolean;
  response?: UpstreamReverseResponse;
  error?: string;
}

/** 记录单次 callTool 调用快照 */
export interface FakeUpstreamCallRecord {
  upstreamName: string;
  packageId: string;
  toolName: string;
  actionId?: string;
  arguments: Record<string, unknown>;
  requestId?: string;
  runId: string;
  rootRunId: string;
  timeoutMs?: number;
  credentialDigest?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  aborted: boolean;
  disconnected: boolean;
  reverseRequests: FakeReverseRequestRecord[];
}

/** 记录单次 listTools 调用快照 */
export interface FakeUpstreamListToolsRecord {
  upstreamName: string;
  packageId: string;
  credentialDigest?: string;
  timeoutMs?: number;
}

/** 构造 FakeUpstreamMcpConnector 的选项 */
export interface FakeUpstreamMcpConnectorOptions {
  upstreams?: Record<string, FakeUpstreamServerDefinition>;
  resolveAuth?: UpstreamAuthResolver;
}

function reverseRequestMethodToCapability(
  method: UpstreamReverseRequest["method"]
): UpstreamBridgeCapability {
  switch (method) {
    case "elicitation/create":
      return "elicitation";
    case "sampling/createMessage":
      return "sampling";
    case "roots/list":
      return "roots";
  }
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      cleanup();
      reject(signal?.reason ?? new Error("Aborted"));
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 纯内存确定性外部 MCP 连接器测试替身（FakeUpstreamMcpConnector）。
 *
 * 完整实现 `@actiondock/core/upstream` 的 `UpstreamMcpConnector` 端口契约，支持：
 * - 确定性工具发现与执行（含结构化与多模态内容返回）；
 * - 实时进度（onProgress）与日志（onLog）发射；
 * - 业务错误（isError: true）、建连不可用（UPSTREAM_UNAVAILABLE）与请求已发出后断链（SERVICE_RESULT_UNKNOWN）；
 * - 凭据摘要变化感知（连接重建计数）与显式驱逐（evict）；
 * - 上游反向请求（elicitation / sampling / roots）白名单门禁校验与审计记录。
 */
export class FakeUpstreamMcpConnector implements UpstreamMcpConnector {
  public resolveAuth?: UpstreamAuthResolver;

  private readonly upstreams = new Map<string, FakeUpstreamServerDefinition>();
  private readonly disconnectNextSet = new Set<string>();
  private readonly activeCredentialDigests = new Map<string, string>();
  private readonly connectionCounts = new Map<string, number>();
  private readonly evictionCounts = new Map<string, number>();
  private readonly callHistory: FakeUpstreamCallRecord[] = [];
  private readonly listToolsHistory: FakeUpstreamListToolsRecord[] = [];
  private readonly reverseRequestHistory: FakeReverseRequestRecord[] = [];
  private closed = false;

  constructor(options: FakeUpstreamMcpConnectorOptions = {}) {
    this.resolveAuth = options.resolveAuth;
    if (options.upstreams) {
      for (const [name, def] of Object.entries(options.upstreams)) {
        this.registerUpstream(name, def);
      }
    }
  }

  /** 注册或替换模拟上游定义 */
  public registerUpstream(
    upstreamName: string,
    definition: FakeUpstreamServerDefinition
  ): this {
    this.upstreams.set(upstreamName, {
      ...definition,
      available: definition.available !== false,
      tools: [...definition.tools],
    });
    return this;
  }

  /** 动态更新指定上游的工具列表 */
  public setTools(upstreamName: string, tools: FakeUpstreamToolSpec[]): this {
    const existing = this.upstreams.get(upstreamName);
    if (!existing) {
      throw new ActionDockError(
        UPSTREAM_NOT_FOUND,
        `Fake upstream '${upstreamName}' is not registered`
      );
    }
    existing.tools = [...tools];
    return this;
  }

  /** 动态切换指定上游的可用状态 */
  public setAvailable(upstreamName: string, available: boolean): this {
    const existing = this.upstreams.get(upstreamName);
    if (!existing) {
      throw new ActionDockError(
        UPSTREAM_NOT_FOUND,
        `Fake upstream '${upstreamName}' is not registered`
      );
    }
    existing.available = available;
    return this;
  }

  /**
   * 标记指定上游在下一次 callTool 发出后模拟断链（抛出 SERVICE_RESULT_UNKNOWN）。
   */
  public simulateDisconnect(upstreamName: string, enabled = true): this {
    if (enabled) {
      this.disconnectNextSet.add(upstreamName);
    } else {
      this.disconnectNextSet.delete(upstreamName);
    }
    return this;
  }

  /** 是否已关闭 */
  public get isClosed(): boolean {
    return this.closed;
  }

  /** 查询 callTool 调用记录 */
  public getCalls(upstreamName?: string): FakeUpstreamCallRecord[] {
    return upstreamName
      ? this.callHistory.filter((c) => c.upstreamName === upstreamName)
      : [...this.callHistory];
  }

  /** 查询 listTools 调用记录 */
  public getListToolsCalls(upstreamName?: string): FakeUpstreamListToolsRecord[] {
    return upstreamName
      ? this.listToolsHistory.filter((c) => c.upstreamName === upstreamName)
      : [...this.listToolsHistory];
  }

  /** 查询反向请求审计记录 */
  public getReverseRequests(upstreamName?: string): FakeReverseRequestRecord[] {
    return upstreamName
      ? this.reverseRequestHistory.filter((r) => r.upstreamName === upstreamName)
      : [...this.reverseRequestHistory];
  }

  /** 获取指定上游累计建立（含凭据轮换重建）的连接次数 */
  public getConnectionCount(upstreamName: string): number {
    return this.connectionCounts.get(upstreamName) ?? 0;
  }

  /** 获取指定上游累计被显式驱逐的次数 */
  public getEvictionCount(upstreamName: string): number {
    return this.evictionCounts.get(upstreamName) ?? 0;
  }

  /** 清空调用与审计历史（保留已注册上游定义） */
  public resetHistory(): void {
    this.callHistory.length = 0;
    this.listToolsHistory.length = 0;
    this.reverseRequestHistory.length = 0;
    this.connectionCounts.clear();
    this.evictionCounts.clear();
    this.activeCredentialDigests.clear();
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new ActionDockError(
        SERVICE_CLOSED,
        "FakeUpstreamMcpConnector is closed"
      );
    }
  }

  private trackConnection(upstreamName: string, credentialDigest?: string): void {
    const key = credentialDigest ?? "__default__";
    const current = this.activeCredentialDigests.get(upstreamName);
    if (current !== key) {
      this.activeCredentialDigests.set(upstreamName, key);
      this.connectionCounts.set(upstreamName, (this.connectionCounts.get(upstreamName) ?? 0) + 1);
    }
  }

  public async listTools(options: UpstreamListToolsOptions): Promise<UpstreamListToolsResult> {
    this.assertOpen();
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new Error("Upstream listTools aborted");
    }

    this.listToolsHistory.push({
      upstreamName: options.upstreamName,
      packageId: options.packageId,
      credentialDigest: options.auth?.credentialDigest,
      timeoutMs: options.timeoutMs,
    });

    const server = this.upstreams.get(options.upstreamName);
    if (!server) {
      throw new ActionDockError(
        UPSTREAM_UNAVAILABLE,
        `Fake upstream '${options.upstreamName}' is not registered`,
        { upstreamName: options.upstreamName }
      );
    }
    if (server.listToolsError) {
      throw server.listToolsError;
    }
    if (server.available === false) {
      throw new ActionDockError(
        UPSTREAM_UNAVAILABLE,
        `Upstream '${options.upstreamName}' is unavailable`,
        { upstreamName: options.upstreamName }
      );
    }

    this.trackConnection(options.upstreamName, options.auth?.credentialDigest);

    const tools: UpstreamRawTool[] = server.tools.map((t) => ({
      name: t.name,
      ...(t.title !== undefined ? { title: t.title } : {}),
      ...(t.description !== undefined ? { description: t.description } : {}),
      ...(t.inputSchema !== undefined ? { inputSchema: structuredClone(t.inputSchema) } : {}),
      ...(t.outputSchema !== undefined ? { outputSchema: structuredClone(t.outputSchema) } : {}),
      ...(t.annotations !== undefined ? { annotations: structuredClone(t.annotations) } : {}),
    }));

    return {
      ...(server.serverInfo ? { serverInfo: structuredClone(server.serverInfo) } : {}),
      tools,
    };
  }

  public async callTool(options: UpstreamCallToolOptions): Promise<UpstreamCallToolResult> {
    this.assertOpen();
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new Error("Upstream callTool aborted");
    }

    const server = this.upstreams.get(options.upstreamName);
    if (!server || server.available === false) {
      throw new ActionDockError(
        UPSTREAM_UNAVAILABLE,
        `Upstream '${options.upstreamName}' is unavailable`,
        { upstreamName: options.upstreamName, toolName: options.toolName }
      );
    }

    this.trackConnection(options.upstreamName, options.auth?.credentialDigest);

    const callRecord: FakeUpstreamCallRecord = {
      upstreamName: options.upstreamName,
      packageId: options.packageId,
      toolName: options.toolName,
      actionId: options.actionId,
      arguments: structuredClone(options.arguments),
      requestId: options.requestId,
      runId: options.runId,
      rootRunId: options.rootRunId,
      timeoutMs: options.timeoutMs,
      credentialDigest: options.auth?.credentialDigest,
      headers: options.auth?.headers ? { ...options.auth.headers } : undefined,
      env: options.auth?.env ? { ...options.auth.env } : undefined,
      aborted: false,
      disconnected: false,
      reverseRequests: [],
    };
    this.callHistory.push(callRecord);

    const tool = server.tools.find((t) => t.name === options.toolName);
    if (!tool) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Unknown tool '${options.toolName}' on fake upstream '${options.upstreamName}'`,
          },
        ],
      };
    }

    const allowBridge = new Set<UpstreamBridgeCapability>(
      options.config.allowBridge ?? [...DEFAULT_UPSTREAM_ALLOW_BRIDGE]
    );

    const sendReverseRequest = async (
      request: UpstreamReverseRequest
    ): Promise<UpstreamReverseResponse> => {
      const requiredCapability = reverseRequestMethodToCapability(request.method);
      if (!allowBridge.has(requiredCapability)) {
        const deniedMsg = `Reverse request '${request.method}' denied: upstream '${options.upstreamName}' allowBridge does not permit '${requiredCapability}'`;
        const audit: FakeReverseRequestRecord = {
          upstreamName: options.upstreamName,
          toolName: options.toolName,
          requestId: options.requestId,
          runId: options.runId,
          request: structuredClone(request),
          requiredCapability,
          allowed: false,
          error: deniedMsg,
        };
        callRecord.reverseRequests.push(audit);
        this.reverseRequestHistory.push(audit);
        throw new ActionDockError(ACCESS_DENIED, deniedMsg, {
          upstreamName: options.upstreamName,
          method: request.method,
          requiredCapability,
        });
      }

      const handler = options.onReverseRequest ?? (server.reverseRequestHandler
        ? (req: UpstreamReverseRequest) => server.reverseRequestHandler!(req, options)
        : undefined);

      if (!handler) {
        const noHandlerMsg = `Reverse request '${request.method}' failed: no active bridge session handler for requestId '${options.requestId ?? "<none>"}'`;
        const audit: FakeReverseRequestRecord = {
          upstreamName: options.upstreamName,
          toolName: options.toolName,
          requestId: options.requestId,
          runId: options.runId,
          request: structuredClone(request),
          requiredCapability,
          allowed: false,
          error: noHandlerMsg,
        };
        callRecord.reverseRequests.push(audit);
        this.reverseRequestHistory.push(audit);
        throw new ActionDockError(ACCESS_DENIED, noHandlerMsg, {
          upstreamName: options.upstreamName,
          method: request.method,
          requestId: options.requestId,
        });
      }

      const response = await handler(request);
      const audit: FakeReverseRequestRecord = {
        upstreamName: options.upstreamName,
        toolName: options.toolName,
        requestId: options.requestId,
        runId: options.runId,
        request: structuredClone(request),
        requiredCapability,
        allowed: true,
        response: structuredClone(response),
      };
      callRecord.reverseRequests.push(audit);
      this.reverseRequestHistory.push(audit);
      return response;
    };

    const emitProgress = (progress: number, total?: number, message?: string) => {
      if (allowBridge.has("progress")) {
        options.onProgress?.({ progress, total, message });
      }
    };

    const emitLog = (
      level: UpstreamLogNotification["level"],
      message: string,
      data?: JsonValue,
      logger?: string
    ) => {
      options.onLog?.({ level, message, data, logger });
    };

    try {
      if (tool.logs) {
        for (const log of tool.logs) {
          emitLog(log.level, log.message, log.data, log.logger);
        }
      }

      if (tool.progress) {
        for (const p of tool.progress) {
          emitProgress(p.progress, p.total, p.message);
        }
      }

      if (tool.delayMs && tool.delayMs > 0) {
        await sleepWithAbort(tool.delayMs, options.signal);
      }

      if (tool.reverseRequests) {
        for (const req of tool.reverseRequests) {
          await sendReverseRequest(req);
        }
      }

      const shouldDisconnect =
        tool.disconnectAfterDispatch === true ||
        this.disconnectNextSet.delete(options.upstreamName);

      if (shouldDisconnect) {
        callRecord.disconnected = true;
        throw new ActionDockError(
          SERVICE_RESULT_UNKNOWN,
          `Upstream '${options.upstreamName}' disconnected after tool '${options.toolName}' was dispatched; remote execution outcome is unknown`,
          {
            upstreamName: options.upstreamName,
            toolName: options.toolName,
            runId: options.runId,
          }
        );
      }

      if (tool.failWith) {
        if (tool.failWith instanceof Error) {
          throw tool.failWith;
        }
        throw new ActionDockError(
          tool.failWith.code,
          tool.failWith.message,
          tool.failWith.details
        );
      }

      if (tool.handler) {
        return await tool.handler(options.arguments, {
          call: options,
          emitProgress,
          emitLog,
          sendReverseRequest,
        });
      }

      if (tool.result) {
        return structuredClone(tool.result);
      }

      return {
        content: [{ type: "text", text: "ok" }],
      };
    } catch (err) {
      if (options.signal?.aborted) {
        callRecord.aborted = true;
      }
      throw err;
    }
  }

  public evict(upstreamName: string): void {
    this.activeCredentialDigests.delete(upstreamName);
    this.evictionCounts.set(upstreamName, (this.evictionCounts.get(upstreamName) ?? 0) + 1);
  }

  public close(): void {
    this.closed = true;
    this.activeCredentialDigests.clear();
  }
}
