import type {
  ClientCapabilities,
  CreateMessageRequest,
  CreateMessageResult,
  CreateMessageResultWithTools,
  ElicitRequestFormParams,
  ElicitRequestURLParams,
  ElicitResult,
  ListRootsResult,
  RequestOptions,
} from "@modelcontextprotocol/server";

/**
 * 桥接会话对应的 MCP 协议时代标识。
 * - modern：2026 无状态单次交换（不支持服务端主动反问/采样/根目录查询）；
 * - legacy：2025 有状态流式 HTTP 会话（按客户端能力支持反向请求）；
 * - stdio：STDIO 长连接会话（按客户端能力支持反向请求）；
 * - unknown：未声明时代的嵌入式/内存连接。
 */
export type BridgeProtocolEra = "modern" | "legacy" | "stdio" | "unknown";

/**
 * 前端 MCP 工具调用期间登记的显式反向请求桥接会话。
 *
 * 通过 RunOptions.requestId 显式关联到当前前端会话句柄，
 * 不依赖隐式异步上下文传播，确保 @actiondock/core 保持零 MCP 依赖。
 */
export interface BridgeSession {
  /** 本次工具调用生成的唯一请求标识（透传至 RunOptions.requestId） */
  readonly requestId: string;
  /** 前端有状态会话标识（2025 HTTP 有状态会话存在） */
  readonly sessionId?: string;
  /** 当前请求所属协议时代 */
  readonly era: BridgeProtocolEra;
  /** 前端客户端握手阶段声明的能力集合 */
  readonly clientCapabilities?: ClientCapabilities;
  /** 当前工具调用的取消信号 */
  readonly signal?: AbortSignal;
  /** 反向请求：向前端发起用户输入征询（elicitation/create） */
  readonly elicitInput?: (
    params: ElicitRequestFormParams | ElicitRequestURLParams,
    options?: RequestOptions
  ) => Promise<ElicitResult>;
  /** 反向请求：向前端发起模型采样（sampling/createMessage） */
  readonly requestSampling?: (
    params: CreateMessageRequest["params"],
    options?: RequestOptions
  ) => Promise<CreateMessageResult | CreateMessageResultWithTools>;
  /** 反向请求：向前端查询根目录列表（roots/list） */
  readonly listRoots?: (options?: RequestOptions) => Promise<ListRootsResult>;
}

/**
 * 显式 requestId -> BridgeSession 桥接注册表。
 *
 * 所有登记均应通过 withSession 或 register 返回的释放函数在 finally 中注销，
 * 防止请求结束后残留悬空会话句柄。
 */
export class BridgeSessionRegistry {
  /** 底层显式映射表（供二阶段上游连接器直接查阅） */
  readonly sessions = new Map<string, BridgeSession>();

  /** 登记一条桥接会话，返回幂等注销函数 */
  register(session: BridgeSession): () => void {
    this.sessions.set(session.requestId, session);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      if (this.sessions.get(session.requestId) === session) {
        this.sessions.delete(session.requestId);
      }
    };
  }

  /** 按 requestId 查询当前在途的桥接会话 */
  get(requestId: string): BridgeSession | undefined {
    return this.sessions.get(requestId);
  }

  /** 检查指定 requestId 是否已登记 */
  has(requestId: string): boolean {
    return this.sessions.has(requestId);
  }

  /** 显式移除指定 requestId 的桥接会话 */
  delete(requestId: string): boolean {
    return this.sessions.delete(requestId);
  }

  /** 当前活跃登记数 */
  get size(): number {
    return this.sessions.size;
  }

  /** 清空全部登记项 */
  clear(): void {
    this.sessions.clear();
  }

  /**
   * 在显式作用域内登记桥接会话，无论回调成功或抛错均在 finally 中自动注销。
   */
  async withSession<T>(session: BridgeSession, fn: () => Promise<T>): Promise<T> {
    const dispose = this.register(session);
    try {
      return await fn();
    } finally {
      dispose();
    }
  }
}

/** 同进程默认显式桥接注册表单例 */
export const bridgeSessionRegistry = new BridgeSessionRegistry();

/** 同进程显式 Map<requestId, BridgeSession> 视图（指向默认单例底层表） */
export const activeBridgeSessions: Map<string, BridgeSession> = bridgeSessionRegistry.sessions;
