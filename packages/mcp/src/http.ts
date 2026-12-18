import { AsyncLocalStorage } from "node:async_hooks";
import {
  isPackageAllowedByPolicy,
  ManagedAccessStreams,
  type EffectiveServerPolicy,
  type ManagedAccessFilter,
  type McpDelegateContext,
} from "@actiondock/core/server";
import {
  createMcpHandler,
  InMemoryServerEventBus,
  isJsonContentType,
  isLegacyRequest,
  type AuthInfo,
  type McpHttpHandler,
  type PerRequestResponseMode,
  type ServerEventBus,
  type ServerNotifier,
} from "@modelcontextprotocol/server";
import type { ActionDockMcpServer } from "./adapter";
import {
  DEFAULT_LEGACY_KEEP_ALIVE_MS,
  LegacyMcpSessionPool,
} from "./session-pool";
import type { McpExposureMode } from "./types";

/**
 * 双代次 HTTP MCP 处理器配置选项。
 */
export interface DualEraMcpHttpHandlerOptions {
  /** 按视图名称、协议时代与工具暴露模式创建独立 ActionDockMcpServer 的工厂函数 */
  serverFactory: (context: {
    viewName: string;
    era: "modern" | "legacy";
    exposure: McpExposureMode;
    authInfo?: AuthInfo;
    policy?: EffectiveServerPolicy;
    getAccessCheck?: () => (() => boolean) | undefined;
  }) => Promise<ActionDockMcpServer>;
  /** 默认工具暴露模式（当请求上下文未显式指定 exposure 时回退，默认 "flat"） */
  defaultExposure?: McpExposureMode;
  /** 可选共享事件总线（缺省自动创建单个 InMemoryServerEventBus 供双代次与双暴露模式共享） */
  bus?: ServerEventBus;
  /** 2026 现代协议响应形态（默认 "auto"） */
  responseMode?: PerRequestResponseMode;
  /** SSE 保活心跳间隔（默认 15000ms） */
  keepAliveMs?: number;
  /** 2025 有状态会话空闲超时（默认 30 分钟） */
  idleTimeoutMs?: number;
  /** 2025 有状态会话最大并发上限（默认 256） */
  maxSessions?: number;
  /** 2026 subscriptions/listen 最大订阅流上限 */
  maxSubscriptions?: number;
  /** 可注入时钟（测试用） */
  now?: () => number;
  /** 错误上报回调 */
  onerror?: (error: Error) => void;
}

/**
 * 双代次 HTTP MCP 处理器实例。
 */
export interface DualEraMcpHttpHandler {
  /** 统一入口：复用单次解析后的 parsedBody、viewName 与 exposure 分流至 2026 modern 或 2025 legacy */
  fetch: (
    req: Request,
    context?: McpDelegateContext & { authInfo?: AuthInfo }
  ) => Promise<Response>;
  /** 全部协议时代与暴露模式共享的唯一事件总线 */
  bus: ServerEventBus;
  /** 统一目录变更广播门面（同时推送 2026 订阅流并触发 2025 活跃会话全量句柄对账） */
  notify: ServerNotifier;
  /** 2025 有状态会话池实例 */
  sessionPool: LegacyMcpSessionPool;
  /** 按受管身份退役相关长流与旧协议会话。 */
  revoke: (filter: ManagedAccessFilter) => Promise<void>;
  /** 关闭全部 2026 在途交换与 2025 活跃会话 */
  close: () => Promise<void>;
}

function jsonRpcErrorResponse(
  status: number,
  code: number,
  message: string,
  corsHeaders?: Record<string, string>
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
        ...(corsHeaders ?? {}),
      },
    }
  );
}

/**
 * 创建双代次 HTTP MCP 协议处理器（挂载至 `startActionDockServer`）。
 *
 * - 全量视图与 `flat` / `gateway` 暴露模式共享同一 `InMemoryServerEventBus` 实例；
 * - 使用 SDK 原生 `isLegacyRequest(req, parsedBody)` 执行协议时代分流，消除重复解析与 clone；
 * - modern 分支为每个请求构造协议服务器，由入口提供当前策略，再委托 `createMcpHandler(..., { legacy: "reject", bus, responseMode: "auto", keepAliveMs: 15000 })`；
 * - legacy 分支委托绑定视图、暴露模式及受管身份版本的 `WebStandardStreamableHTTPServerTransport` 有状态会话池。
 */
export function createDualEraMcpHttpHandler(
  options: DualEraMcpHttpHandlerOptions
): DualEraMcpHttpHandler {
  const bus: ServerEventBus =
    options.bus ?? new InMemoryServerEventBus(options.onerror);
  const defaultExposure: McpExposureMode = options.defaultExposure ?? "flat";
  const keepAliveMs = options.keepAliveMs ?? DEFAULT_LEGACY_KEEP_ALIVE_MS;
  const responseMode = options.responseMode ?? "auto";

  const modernHandlers = new Map<string, McpHttpHandler>();
  const managedRequest = new AsyncLocalStorage<McpDelegateContext>();
  const streams = new ManagedAccessStreams();
  const getAccessCheck = () => managedRequest.getStore()?.isAccessCurrent;
  const scopedBus: ServerEventBus = {
    publish: (event) => bus.publish(event),
    subscribe: (listener) => {
      const access = managedRequest.getStore();
      return bus.subscribe((event) => {
        if (!access?.isAccessCurrent?.()) return;
        if (event.kind === "resource_updated") {
          const playbookRef = event.uri.startsWith("playbook://") ? event.uri.slice(11) : "";
          const separator = playbookRef.lastIndexOf("/");
          if (separator < 1 || !isPackageAllowedByPolicy(playbookRef.slice(0, separator), access.policy)) return;
        }
        listener(event);
      });
    },
  };

  const getModernHandler = (
    viewName: string,
    exposure: McpExposureMode,
    managed: boolean,
  ): McpHttpHandler => {
    const key = managed ? `managed\0${exposure}` : `static\0${viewName}\0${exposure}`;
    let existing = modernHandlers.get(key);
    if (!existing) {
      existing = createMcpHandler(
        (mcpCtx) =>
          options.serverFactory({
            viewName: managed ? managedRequest.getStore()?.policy?.viewName ?? "default" : viewName,
            era: "modern",
            exposure,
            authInfo: mcpCtx.authInfo,
            policy: managed ? managedRequest.getStore()?.policy : undefined,
            getAccessCheck: managed ? getAccessCheck : undefined,
          }),
        {
          legacy: "reject",
          bus: managed ? scopedBus : bus,
          responseMode,
          keepAliveMs,
          maxSubscriptions: options.maxSubscriptions,
          onerror: options.onerror,
        }
      );
      modernHandlers.set(key, existing);
    }
    return existing;
  };

  const sessionPool = new LegacyMcpSessionPool({
    serverFactory: (viewName, exposure, policy) =>
      options.serverFactory({
        viewName,
        era: "legacy",
        exposure,
        policy,
        getAccessCheck: policy?.identity ? getAccessCheck : undefined,
      }),
    defaultExposure,
    bus,
    idleTimeoutMs: options.idleTimeoutMs,
    maxSessions: options.maxSessions,
    keepAliveMs,
    now: options.now,
    onerror: options.onerror,
  });

  const notify: ServerNotifier = {
    toolsChanged: () => bus.publish({ kind: "tools_list_changed" }),
    promptsChanged: () => bus.publish({ kind: "prompts_list_changed" }),
    resourcesChanged: () => bus.publish({ kind: "resources_list_changed" }),
    resourceUpdated: (uri: string) =>
      bus.publish({ kind: "resource_updated", uri }),
  };

  const fetch = async (
    req: Request,
    context?: McpDelegateContext & { authInfo?: AuthInfo }
  ): Promise<Response> => {
    const viewName = context?.viewName ?? context?.policy?.viewName ?? "default";
    const isAccessCurrent = context?.isAccessCurrent;
    const identity = context?.policy?.identity;
    if (identity && !isAccessCurrent?.()) {
      return jsonRpcErrorResponse(401, -32000, "Managed MCP access has changed");
    }
    const exposure: McpExposureMode = context?.exposure ?? defaultExposure;
    const parsedBody = context?.parsedBody;
    const authInfo = context?.authInfo;

    // 遵循 SDK isLegacyRequest 契约：在分流前统一校验 POST 的 Content-Type（415）
    if (req.method === "POST" && !isJsonContentType(req.headers.get("content-type"))) {
      return jsonRpcErrorResponse(
        415,
        -32000,
        "Unsupported Media Type: Content-Type must be application/json"
      );
    }

    const legacy = Boolean(identity && req.headers.has("mcp-session-id")) || await isLegacyRequest(req, parsedBody);
    const dispatch = () => legacy
      ? sessionPool.handleRequest(req, { viewName, exposure, parsedBody, authInfo, policy: context?.policy, isAccessCurrent })
      : getModernHandler(viewName, exposure, Boolean(identity)).fetch(req, { parsedBody, authInfo });
    if (!context || !identity || !isAccessCurrent) return dispatch();
    if (!isAccessCurrent()) return jsonRpcErrorResponse(401, -32000, "Managed MCP access has changed");
    const response = await managedRequest.run(context, dispatch);
    if (!isAccessCurrent()) {
      void response.body?.cancel().catch(() => {});
      return jsonRpcErrorResponse(401, -32000, "Managed MCP access has changed");
    }
    return streams.track(response, identity, isAccessCurrent, req.signal);
  };

  const close = async (): Promise<void> => {
    const errors: unknown[] = [];
    try {
      await sessionPool.close();
    } catch (err) {
      errors.push(err);
    }
    for (const handler of modernHandlers.values()) {
      try {
        await handler.close();
      } catch (err) {
        errors.push(err);
      }
    }
    modernHandlers.clear();
    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, "Failed to close dual-era MCP HTTP handler");
    }
  };

  return {
    fetch,
    bus,
    notify,
    sessionPool,
    revoke: (filter) => {
      streams.revoke(filter);
      return sessionPool.revoke(filter);
    },
    close,
  };
}
