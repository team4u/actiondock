import { randomUUID } from "node:crypto";
import {
  ACTIONDOCK_VERSION,
  ACCESS_DENIED,
  ACTION_FORBIDDEN,
  ActionDockError,
  INVALID_ARGUMENT,
  NOT_FOUND,
  PACKAGE_NOT_ALLOWED,
  type ActionDockService,
  type RunOptions,
} from "@actiondock/core";
import { parseActionRef } from "@actiondock/core/graph";
import {
  assertServerPolicyValid,
  isActionAllowedByPolicy,
  isPackageAllowedByPolicy,
  isPackageVisibleByPolicy,
  type ActionDockHost,
  type EffectiveServerPolicy,
} from "@actiondock/core/server";
import type { ActionSummary, PackageRuntime, PlaybookSummary } from "@actiondock/core/package";
import type { ExecutionResult, JsonValue } from "@actiondock/sdk";
import {
  LOG_LEVEL_META_KEY,
  McpServer,
  type CallToolResult,
  type ContentBlock,
  type LoggingLevel,
  type RegisteredPrompt,
  type RegisteredResource,
  type RegisteredTool,
  type ServerContext,
} from "@modelcontextprotocol/server";
import {
  activeBridgeSessions,
  bridgeSessionRegistry,
  BridgeSessionRegistry,
  type BridgeProtocolEra,
  type BridgeSession,
} from "./bridge-registry";
import { resolveExecutionTimeout } from "./execution-mode";
import { toMcpSchema } from "./schemas";
import { resolveService } from "./service-resolver";
import {
  describeSessionArgument,
  flatToolInputSchema,
  readActionSessionRole,
  resolveFlatSessionBinding,
  resolveGatewaySessionArgument,
  sessionRoleSignature,
  splitSessionArgument,
  type AdapterRejection,
  type FlatSessionBinding,
  type SessionRoleRead,
} from "./session-argument";
import { mapAndFilterActions, splitActionRef } from "./tool-mapper";
import type { ActionDockMcpOptions, McpExposureMode } from "./types";

export { resolveService };
export {
  activeBridgeSessions,
  bridgeSessionRegistry,
  BridgeSessionRegistry,
  type BridgeProtocolEra,
  type BridgeSession,
};

/** 上游多模态原生 MCP 内容透传标记键名（与 @actiondock/core/upstream 单一事实源对齐） */
export const UPSTREAM_MCP_RESULT_MARKER = "__actiondockMcpContent" as const;

const GATEWAY_DEFAULT_SEARCH_LIMIT = 20;
const GATEWAY_MAX_SEARCH_LIMIT = 50;
const EVENT_DRAIN_GRACE_MS = 250;

const DEBOUNCED_LIST_CHANGED_METHODS = [
  "notifications/tools/list_changed",
  "notifications/resources/list_changed",
  "notifications/prompts/list_changed",
] as const;

/**
 * MCP 工具回调上下文形状（兼容 SDK 2.0.0 ServerContext 与最小测试替身）。
 */
interface ToolCallbackContext {
  sessionId?: string;
  mcpReq?: {
    signal?: AbortSignal;
    _meta?: Record<string, unknown>;
    envelope?: Record<string, unknown>;
    notify?: (notification: { method: string; params?: Record<string, unknown> }) => Promise<void>;
    log?: (level: LoggingLevel, data: unknown, logger?: string) => Promise<void>;
    elicitInput?: ServerContext["mcpReq"]["elicitInput"];
    requestSampling?: ServerContext["mcpReq"]["requestSampling"];
    send?: ServerContext["mcpReq"]["send"];
  };
  timeoutMs?: number;
}

/** 形状缺失告警是否已输出过（每个进程仅告警一次，避免逐请求噪声） */
let cancelSignalDegradationWarned = false;

/**
 * 从 MCP 工具回调上下文提取请求级取消信号。
 */
function extractCancelSignal(ctx: ToolCallbackContext | undefined): AbortSignal | undefined {
  const signal = ctx?.mcpReq?.signal;
  if (!signal && !cancelSignalDegradationWarned) {
    cancelSignalDegradationWarned = true;
    process.stderr.write(
      "[actiondock-mcp] Tool cancel signal unavailable: MCP SDK callback context does not expose mcpReq.signal; per-request cancellation is degraded for this server instance.\n"
    );
  }
  return signal;
}

/**
 * 判断目标值是否为普通对象（Plain Object）。
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export interface BinarySummaryBlock {
  type: "binary_summary";
  originalType?: string;
  mimeType?: string;
  uri?: string;
  byteLength?: number;
  sha256?: string;
  truncated?: boolean;
}

export interface UpstreamPassthroughPayload {
  [UPSTREAM_MCP_RESULT_MARKER]: true;
  content: Array<ContentBlock | BinarySummaryBlock>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  truncated?: boolean;
}

function isUpstreamPassthroughPayload(value: unknown): value is UpstreamPassthroughPayload {
  return (
    isPlainObject(value) &&
    value[UPSTREAM_MCP_RESULT_MARKER] === true &&
    Array.isArray(value.content)
  );
}

function isBinarySummaryBlock(block: unknown): block is BinarySummaryBlock {
  return isPlainObject(block) && block.type === "binary_summary";
}

function normalizePassthroughContentBlocks(
  blocks: Array<ContentBlock | BinarySummaryBlock>
): ContentBlock[] {
  return blocks.map((block): ContentBlock => {
    if (isBinarySummaryBlock(block)) {
      const parts = [
        `type=${block.originalType ?? "binary"}`,
        block.mimeType ? `mimeType=${block.mimeType}` : undefined,
        block.uri ? `uri=${block.uri}` : undefined,
        typeof block.byteLength === "number" ? `bytes=${block.byteLength}` : undefined,
        block.sha256 ? `sha256=${block.sha256}` : undefined,
      ].filter(Boolean);
      return {
        type: "text",
        text: `[Truncated binary content: ${parts.join(", ")}]`,
      };
    }
    return block;
  });
}

/**
 * 将 ActionDock 标准的 ExecutionResult 信封结构转换为 MCP 协议规范的 Tool Call 返回结果。
 * 识别上游多模态透传标记（__actiondockMcpContent），直接还原原生 MCP content 数组，
 * 避免对图片、音频或嵌入资源做二次 JSON.stringify 劣化。
 */
export function toMcpResult(result: {
  ok: true;
  runId: string;
  data: UpstreamPassthroughPayload;
}): CallToolResult;
export function toMcpResult(result: ExecutionResult): {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};
export function toMcpResult(
  result: ExecutionResult | { ok: true; runId: string; data: UpstreamPassthroughPayload }
): any {
  if (result.ok) {
    if (isUpstreamPassthroughPayload(result.data)) {
      const payload = result.data;
      const response: CallToolResult = {
        content: normalizePassthroughContentBlocks(payload.content),
      };
      if (payload.isError === true) {
        response.isError = true;
      }
      if (isPlainObject(payload.structuredContent)) {
        response.structuredContent = payload.structuredContent;
      }
      return response;
    }

    const structuredContent = isPlainObject(result.data)
      ? (result.data as Record<string, unknown>)
      : { value: result.data };

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(result),
        },
      ],
      structuredContent,
    };
  }

  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(result),
      },
    ],
  };
}

function toMcpLoggingLevel(level: "debug" | "info" | "warn" | "error"): LoggingLevel {
  return level === "warn" ? "warning" : level;
}

function isLoggingEnabledForContext(
  server: McpServer,
  ctx: ToolCallbackContext | undefined
): boolean {
  if (ctx?.mcpReq?.envelope && ctx.mcpReq.envelope[LOG_LEVEL_META_KEY] !== undefined) {
    return true;
  }
  const levels = (
    server.server as unknown as {
      _loggingLevels?: Map<string | undefined, unknown>;
    }
  )._loggingLevels;
  if (!levels || levels.size === 0) {
    return false;
  }
  if (ctx?.sessionId !== undefined && levels.has(ctx.sessionId)) {
    return true;
  }
  return levels.has(undefined);
}

function resolveProtocolEra(
  ctx: ToolCallbackContext | undefined,
  configuredEra?: BridgeProtocolEra
): BridgeProtocolEra {
  if (ctx?.mcpReq?.envelope && Object.keys(ctx.mcpReq.envelope).length > 0) {
    return "modern";
  }
  if (configuredEra) {
    return configuredEra;
  }
  return "unknown";
}

function gatewayErrorResult(code: string, message: string): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({
          ok: false,
          error: { code, message },
        }),
      },
    ],
  };
}

/**
 * 适配层拒绝：派发前返回带 phase 与 reason 的结构化错误，无 runId，
 * 与宿主返回的运行错误可辨识区分。
 */
function adapterRejectionResult(rejection: AdapterRejection): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({
          ok: false,
          error: {
            code: rejection.code,
            message: rejection.message,
            details: rejection.details,
            hint: rejection.hint,
          },
        }),
      },
    ],
  };
}

function encodeCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ offset }), "utf8").toString("base64url");
}

function decodeCursor(cursor: unknown): number | null {
  if (cursor === undefined || cursor === null || cursor === "") {
    return 0;
  }
  if (typeof cursor !== "string") {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (
      isPlainObject(parsed) &&
      typeof parsed.offset === "number" &&
      Number.isInteger(parsed.offset) &&
      parsed.offset >= 0
    ) {
      return parsed.offset;
    }
  } catch {
    // 兼容纯数字游标
    if (/^\d+$/.test(cursor)) {
      return Number.parseInt(cursor, 10);
    }
  }
  return null;
}

function resolveActionPackageAndId(action: { id: string; packageId?: string }): {
  packageId?: string;
  actionId: string;
  qualifiedRef: string;
} {
  if (action.id.includes("/")) {
    const parsed = splitActionRef(action.id);
    const packageId = action.packageId || parsed.packageId;
    return {
      packageId,
      actionId: parsed.actionId,
      qualifiedRef: packageId ? `${packageId}/${parsed.actionId}` : action.id,
    };
  }
  return {
    packageId: action.packageId,
    actionId: action.id,
    qualifiedRef: action.packageId ? `${action.packageId}/${action.id}` : action.id,
  };
}

function matchesSearchText(fields: Array<string | undefined>, query: string): boolean {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return true;
  const tokens = normalizedQuery.split(/\s+/).filter(Boolean);
  const haystack = fields.filter(Boolean).join(" ").toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * 句柄对账类别筛选选项。
 */
export interface McpReconcileCategories {
  tools?: boolean;
  resources?: boolean;
  prompts?: boolean;
}

/**
 * 句柄对账执行结果，仅在对应类别确实发生增删改时为 true。
 */
export interface McpReconcileResult {
  toolsChanged: boolean;
  resourcesChanged: boolean;
  promptsChanged: boolean;
}

export type ActionDockMcpServer = McpServer & {
  close: () => Promise<void>;
  service: ActionDockService;
  host?: ActionDockHost;
  runtime?: PackageRuntime;
  exposure: McpExposureMode;
  toolHandles: ReadonlyMap<string, RegisteredTool>;
  resourceHandles: ReadonlyMap<string, RegisteredResource>;
  promptHandles: ReadonlyMap<string, RegisteredPrompt>;
  reconcile: (categories?: McpReconcileCategories) => Promise<McpReconcileResult>;
  events?: (
    runId: string,
    options?: { after?: number; signal?: AbortSignal }
  ) => AsyncIterable<Record<string, unknown>>;
};

function toolSignature(
  action: ActionSummary,
  description: string | undefined,
  sessionRole: SessionRoleRead
): string {
  return JSON.stringify({
    id: action.id,
    packageId: action.packageId ?? null,
    description: description ?? null,
    inputSchema: action.inputSchema ?? null,
    outputSchema: action.outputSchema ?? null,
    // 会话角色决定保留参数的合并与拆出，变化时必须更新对外 Schema 与回调
    sessionRole: sessionRoleSignature(sessionRole),
  });
}

function playbookSignature(pb: PlaybookSummary): string {
  return JSON.stringify({
    id: pb.id,
    packageId: pb.packageId ?? null,
    description: pb.description ?? null,
    actions: pb.actions ?? null,
  });
}

/**
 * 创建并配置基于 ActionDockService 的 McpServer 适配层实例。
 * 在任何资源创建或包装载之前，先以 core 统一校验入口校验两份白名单声明：
 * 数组结构、非法包标识、动作短名与通配符均 fail closed，违规抛 INVALID_ARGUMENT。
 */
export async function createActionDockMcpServer(
  options: ActionDockMcpOptions = {}
): Promise<ActionDockMcpServer> {
  assertServerPolicyValid(options, "mcp options");

  const exposure: McpExposureMode = options.exposure ?? "flat";
  if (exposure !== "flat" && exposure !== "gateway") {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      `Invalid mcp options.exposure: '${String(exposure)}'. Expected 'flat' or 'gateway'`
    );
  }

  const { service } = await resolveService(options);
  const bridgeRegistry = options.bridgeRegistry ?? bridgeSessionRegistry;

  const policy: EffectiveServerPolicy = {
    packageAllowlist: options.packageAllowlist,
    actionAllowlist: options.actionAllowlist,
  };
  let serverName = "actiondock";
  let serverVersion = ACTIONDOCK_VERSION;

  try {
    let packages = await service.info();
    packages = packages.filter((p) => isPackageAllowedByPolicy(p.id, policy));
    if (packages && packages.length === 1) {
      serverName = packages[0].name || packages[0].id || serverName;
      serverVersion = packages[0].version || serverVersion;
    }
  } catch {
    // 忽略元数据读取失败，使用默认值
  }

  // 完整声明双向能力（listChanged + logging），开启列表变更通知微任务合并防风暴
  const server = new McpServer(
    {
      name: serverName,
      version: serverVersion,
    },
    {
      capabilities: {
        tools: { listChanged: true },
        resources: { listChanged: true },
        prompts: { listChanged: true },
        logging: {},
      },
      debouncedNotificationMethods: [...DEBOUNCED_LIST_CHANGED_METHODS],
    }
  );

  // 实时执行管线：统一处理取消信号、显式 BridgeSession 登记、进度/日志流转发与多模态结果透传
  const executeActionForMcp = async (
    actionRef: string,
    packageId: string | undefined,
    input: unknown,
    ctx: ToolCallbackContext | undefined,
    dispatch: { explicitTimeoutMs?: number; sessionId?: string } = {}
  ): Promise<CallToolResult> => {
    const signal = extractCancelSignal(ctx);
    const isAccessCurrent = options.getAccessCheck?.();
    if (options.origin?.serviceId !== undefined && !isAccessCurrent?.()) {
      return gatewayErrorResult(ACCESS_DENIED, "Managed MCP access has changed");
    }
    const executionController = isAccessCurrent && signal ? new AbortController() : undefined;
    // 撤权关闭传输时停止投递事件，已受理的运行继续结算。
    const onClientAbort = () => {
      if (isAccessCurrent?.()) executionController?.abort(signal?.reason);
    };
    if (executionController && signal) {
      if (signal.aborted) onClientAbort();
      else signal.addEventListener("abort", onClientAbort, { once: true });
    }
    const effectiveTimeoutMs =
      typeof dispatch.explicitTimeoutMs === "number" && dispatch.explicitTimeoutMs > 0
        ? dispatch.explicitTimeoutMs
        : resolveExecutionTimeout(options, ctx);
    const requestId = randomUUID();
    // 会话引用只随执行选项交给宿主定位原代次，不进入业务 input；普通动作不携带该字段
    const executionOptions: RunOptions = {
      signal: executionController?.signal ?? signal,
      isAccessCurrent,
      timeoutMs: effectiveTimeoutMs,
      origin: options.origin,
      requestId,
      ...(dispatch.sessionId !== undefined ? { sessionId: dispatch.sessionId } : {}),
    };

    const bridgeSession: BridgeSession = {
      requestId,
      sessionId: ctx?.sessionId,
      era: resolveProtocolEra(ctx, options.protocolEra),
      clientCapabilities: server.server.getClientCapabilities(),
      signal,
      elicitInput: ctx?.mcpReq?.elicitInput
        ? (params, reqOptions) => ctx.mcpReq!.elicitInput!(params, reqOptions)
        : undefined,
      requestSampling: ctx?.mcpReq?.requestSampling
        ? (params, reqOptions) => ctx.mcpReq!.requestSampling!(params, reqOptions)
        : undefined,
      listRoots: ctx?.mcpReq?.send
        ? (reqOptions) => ctx.mcpReq!.send!({ method: "roots/list" }, reqOptions)
        : undefined,
    };

    return bridgeRegistry.withSession(bridgeSession, async () => {
      const progressToken = ctx?.mcpReq?._meta?.progressToken;
      const hasProgressToken =
        progressToken !== undefined && progressToken !== null;
      const hasLogging = isLoggingEnabledForContext(server, ctx);
      const canStreamEvents = Boolean(
        service.events && typeof service.execution.start === "function"
      );

      if ((hasProgressToken || hasLogging) && canStreamEvents) {
        const ticket = await service.execution.start(actionRef, input as JsonValue, executionOptions);

        const eventAbort = new AbortController();
        const onOuterAbort = () => {
          eventAbort.abort(signal?.reason);
        };
        if (signal) {
          if (signal.aborted) {
            eventAbort.abort(signal.reason);
          } else {
            signal.addEventListener("abort", onOuterAbort, { once: true });
          }
        }

        const loggerName = packageId || actionRef;
        let finishResult: ExecutionResult | undefined;
        const eventLoop = (async () => {
          try {
            for await (const event of service.events!.events(ticket.runId, {
              signal: eventAbort.signal,
            })) {
              if (event.type === "progress" && hasProgressToken && ctx?.mcpReq?.notify) {
                const params: Record<string, unknown> = {
                  progressToken,
                  progress: typeof event.current === "number" ? event.current : 0,
                };
                if (typeof event.total === "number") {
                  params.total = event.total;
                }
                if (typeof event.message === "string") {
                  params.message = event.message;
                }
                try {
                  await ctx.mcpReq.notify({
                    method: "notifications/progress",
                    params,
                  });
                } catch {
                  // 客户端断开时忽略通知投递异常，避免中断运行收尾
                }
              } else if (event.type === "log" && hasLogging && ctx?.mcpReq?.log) {
                const payload =
                  event.data !== undefined
                    ? { message: event.message, data: event.data }
                    : event.message;
                try {
                  await ctx.mcpReq.log(
                    toMcpLoggingLevel(event.level),
                    payload,
                    loggerName
                  );
                } catch {
                  // 客户端断开时忽略日志投递异常
                }
              } else if (event.type === "finish") {
                finishResult = event.result;
                break;
              } else if (event.type === "error") {
                finishResult = {
                  ok: false,
                  runId: ticket.runId,
                  error: event.error,
                };
                break;
              }
            }
          } catch {
            // 订阅中止或通道关闭时正常收敛退出
          }
        })();

        try {
          let result: ExecutionResult | undefined;
          if (ticket.result) {
            result = await ticket.result;
            // 给予极短排空窗口确保终态前已发射的 progress/log 事件送达后再中止订阅
            await Promise.race([eventLoop, waitMs(EVENT_DRAIN_GRACE_MS)]);
          } else {
            await eventLoop;
            result = finishResult;
          }
          if (!result) {
            return gatewayErrorResult(
              "EXECUTION_RESULT_MISSING",
              `Execution '${ticket.runId}' completed without a terminal result`
            );
          }
          return toMcpResult(result);
        } finally {
          eventAbort.abort();
          if (signal) {
            signal.removeEventListener("abort", onOuterAbort);
          }
          await eventLoop;
        }
      }

      const result = await service.execution.run(actionRef, input as JsonValue, executionOptions);
      return toMcpResult(result);
    }).finally(() => signal?.removeEventListener("abort", onClientAbort));
  };

  // 句柄追踪表（供 2025 有状态会话全量句柄对账与调试观测）
  const toolEntries = new Map<string, { handle: RegisteredTool; signature: string }>();
  const resourceEntries = new Map<string, { handle: RegisteredResource; signature: string }>();
  const promptEntries = new Map<string, { handle: RegisteredPrompt; signature: string }>();

  const toolHandleView = new Map<string, RegisteredTool>();
  const resourceHandleView = new Map<string, RegisteredResource>();
  const promptHandleView = new Map<string, RegisteredPrompt>();

  /**
   * flat 工具回调：use 与 close 在业务 input 校验前拆出保留的 sessionId 并随执行选项下发，
   * open 与普通动作不接会话参数；声明非法或 Schema 无法合并时调用即明确拒绝。
   */
  const buildFlatToolCallback = (action: ActionSummary, binding: FlatSessionBinding) => {
    const resolved = resolveActionPackageAndId(action);
    return async (input: unknown, ctx: ServerContext) => {
      if (binding.kind === "rejected") {
        return adapterRejectionResult(binding.rejection);
      }
      if (binding.kind !== "session") {
        return executeActionForMcp(action.id, resolved.packageId, input, ctx as unknown as ToolCallbackContext);
      }
      const split = splitSessionArgument(input, resolved.qualifiedRef, binding.role);
      if (!split.ok) {
        return adapterRejectionResult(split.rejection);
      }
      return executeActionForMcp(
        action.id,
        resolved.packageId,
        split.input,
        ctx as unknown as ToolCallbackContext,
        { sessionId: split.sessionId }
      );
    };
  };

  const registerGatewayMetaTools = () => {
    // 1. search_actions：带分页游标与默认 20 / 上限 50 的动作与规程检索
    const searchHandle = server.registerTool(
      "search_actions",
      {
        description:
          "Search authorized ActionDock actions and playbooks by keyword, packageId, or tag with cursor pagination (default limit 20, max 50). Empty query returns package overview and first page.",
        inputSchema: toMcpSchema({
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "Optional keyword or intent query to match actions and playbooks",
            },
            packageId: {
              type: "string",
              description: "Optional exact package ID filter",
            },
            tag: {
              type: "string",
              description: "Optional tag filter",
            },
            limit: {
              type: "integer",
              minimum: 1,
              maximum: GATEWAY_MAX_SEARCH_LIMIT,
              description: "Page size (default 20, max 50)",
            },
            cursor: {
              type: "string",
              description: "Opaque pagination cursor returned by previous page",
            },
          },
          additionalProperties: false,
        }),
      },
      async (rawInput: unknown) => {
        const input = isPlainObject(rawInput) ? rawInput : {};
        const query = typeof input.query === "string" ? input.query.trim() : "";
        const packageFilter =
          typeof input.packageId === "string" ? input.packageId.trim() : "";
        const tagFilter = typeof input.tag === "string" ? input.tag.trim().toLowerCase() : "";
        const rawLimit =
          typeof input.limit === "number" && Number.isFinite(input.limit)
            ? Math.floor(input.limit)
            : GATEWAY_DEFAULT_SEARCH_LIMIT;
        const limit = Math.min(GATEWAY_MAX_SEARCH_LIMIT, Math.max(1, rawLimit));

        const offset = decodeCursor(input.cursor);
        if (offset === null) {
          return gatewayErrorResult(INVALID_ARGUMENT, "Invalid pagination cursor");
        }

        const rawActions = await service.discovery.listActions();
        const visibleActions = rawActions.filter((act) => {
          const ref = resolveActionPackageAndId(act);
          return isActionAllowedByPolicy(
            { packageId: ref.packageId, actionId: ref.actionId },
            policy
          );
        });

        let visiblePlaybooks: PlaybookSummary[] = [];
        try {
          const allPlaybooks = await service.discovery.listPlaybooks();
          visiblePlaybooks = allPlaybooks.filter((pb) =>
            isPackageAllowedByPolicy(pb.packageId, policy)
          );
        } catch {
          visiblePlaybooks = [];
        }

        const packageInfoMap = new Map<
          string,
          { id: string; name?: string; description?: string; actionCount: number }
        >();
        try {
          const pkgs = await service.info();
          for (const pkg of pkgs) {
            if (isPackageVisibleByPolicy(pkg.id, policy)) {
              packageInfoMap.set(pkg.id, {
                id: pkg.id,
                name: pkg.name,
                description: pkg.description,
                actionCount: 0,
              });
            }
          }
        } catch {
          // 忽略包元数据异常，由可见动作推导包概览
        }

        for (const act of visibleActions) {
          const ref = resolveActionPackageAndId(act);
          if (!ref.packageId) continue;
          const existing = packageInfoMap.get(ref.packageId);
          if (existing) {
            existing.actionCount += 1;
          } else {
            packageInfoMap.set(ref.packageId, {
              id: ref.packageId,
              actionCount: 1,
            });
          }
        }

        const matchedActions = visibleActions.filter((act) => {
          const ref = resolveActionPackageAndId(act);
          if (packageFilter && ref.packageId !== packageFilter) {
            return false;
          }
          const tags = Array.isArray((act as { tags?: unknown }).tags)
            ? ((act as { tags?: unknown[] }).tags as unknown[]).filter(
                (t): t is string => typeof t === "string"
              )
            : [];
          if (tagFilter && !tags.some((t) => t.toLowerCase() === tagFilter)) {
            return false;
          }
          if (query) {
            return matchesSearchText(
              [ref.qualifiedRef, act.id, ref.packageId, act.description, ...tags],
              query
            );
          }
          return true;
        });

        const matchedPlaybooks = visiblePlaybooks.filter((pb) => {
          if (packageFilter && pb.packageId !== packageFilter) {
            return false;
          }
          if (query) {
            return matchesSearchText(
              [pb.id, pb.packageId, pb.description, ...(pb.actions || [])],
              query
            );
          }
          return true;
        });

        const pageActions = matchedActions.slice(offset, offset + limit).map((act) => {
          const ref = resolveActionPackageAndId(act);
          const sessionRole = readActionSessionRole(act);
          return {
            action: ref.qualifiedRef,
            id: act.id,
            ...(ref.packageId ? { packageId: ref.packageId } : {}),
            ...(act.description ? { description: act.description } : {}),
            // 仅有效角色进入检索结果，非法声明由 describe 与 run_action 明确报告
            ...(sessionRole.kind === "role" ? { session: sessionRole.role } : {}),
          };
        });
        const nextCursor =
          offset + pageActions.length < matchedActions.length
            ? encodeCursor(offset + pageActions.length)
            : undefined;

        const hasFilter = Boolean(query || packageFilter || tagFilter);
        const packagesOverview = Array.from(packageInfoMap.values())
          .filter((pkg) => !packageFilter || pkg.id === packageFilter)
          .slice(0, hasFilter ? limit : GATEWAY_MAX_SEARCH_LIMIT);

        const payload: Record<string, unknown> = {
          total: matchedActions.length,
          offset,
          limit,
          ...(nextCursor ? { nextCursor } : {}),
          packages: packagesOverview,
          actions: pageActions,
          playbooks: matchedPlaybooks.slice(0, limit).map((pb) => ({
            id: pb.id,
            ...(pb.packageId ? { packageId: pb.packageId } : {}),
            ...(pb.description ? { description: pb.description } : {}),
          })),
        };

        return {
          content: [{ type: "text", text: JSON.stringify(payload) }],
          structuredContent: payload,
        };
      }
    );

    // 2. describe_action：按策略边界查询单个动作完整契约与示例
    const describeHandle = server.registerTool(
      "describe_action",
      {
        description:
          "Describe the full input/output schema, metadata, and examples for a visible action.",
        inputSchema: toMcpSchema({
          type: "object",
          properties: {
            action: {
              type: "string",
              description: "Fully qualified action reference (packageId/actionId) or visible action ID",
            },
          },
          required: ["action"],
          additionalProperties: false,
        }),
      },
      async (rawInput: unknown) => {
        const input = isPlainObject(rawInput) ? rawInput : {};
        const actionRef = typeof input.action === "string" ? input.action.trim() : "";
        if (!actionRef) {
          return gatewayErrorResult(INVALID_ARGUMENT, "Missing required parameter 'action'");
        }

        const rawActions = await service.discovery.listActions();
        const visibleActions = rawActions.filter((act) => {
          const ref = resolveActionPackageAndId(act);
          return isActionAllowedByPolicy(
            { packageId: ref.packageId, actionId: ref.actionId },
            policy
          );
        });

        const matched = visibleActions.filter((act) => {
          const ref = resolveActionPackageAndId(act);
          return (
            ref.qualifiedRef === actionRef ||
            act.id === actionRef ||
            (!actionRef.includes("/") && ref.actionId === actionRef)
          );
        });

        if (matched.length === 0) {
          return gatewayErrorResult(
            ACTION_FORBIDDEN,
            `Action '${actionRef}' is not found or not allowed by server policy`
          );
        }
        if (matched.length > 1) {
          return gatewayErrorResult(
            INVALID_ARGUMENT,
            `Ambiguous action reference '${actionRef}'; use fully qualified packageId/actionId`
          );
        }

        const target = matched[0];
        const targetRef = resolveActionPackageAndId(target);
        const spec = await service.discovery.describeAction(target.id);
        const specPkgId = spec.packageId || targetRef.packageId;
        if (
          !isActionAllowedByPolicy(
            { packageId: specPkgId, actionId: splitActionRef(spec.id).actionId },
            policy
          )
        ) {
          return gatewayErrorResult(
            ACTION_FORBIDDEN,
            `Action '${actionRef}' is not allowed by server policy`
          );
        }

        // 会话参数用法提示只描述 MCP 调用层如何传递 sessionId，角色本身仍由规范中的声明字段表达
        const sessionHint = describeSessionArgument(readActionSessionRole(target));
        const payload: Record<string, unknown> = {
          ...(spec as unknown as Record<string, unknown>),
          ...(sessionHint ? { sessionArgument: sessionHint } : {}),
        };
        return {
          content: [{ type: "text", text: JSON.stringify(payload) }],
          structuredContent: payload,
        };
      }
    );

    // 3. run_action：按完全限定引用执行目标动作，支持实时进度/日志推送与多模态原生透传；
    //    会话动作经独立 sessionId 参数定位既有会话，业务 input 原样透传
    const runHandle = server.registerTool(
      "run_action",
      {
        description:
          "Execute an authorized action by fully qualified reference (packageId/actionId) with progress, logging, and native multimodal content passthrough. Pass the independent 'sessionId' argument only for actions whose session role is 'use' or 'close'; 'open' and ordinary actions must omit it.",
        inputSchema: toMcpSchema({
          type: "object",
          properties: {
            action: {
              type: "string",
              description: "Fully qualified action reference (packageId/actionId)",
            },
            input: {
              description: "Action input payload (business input only; the session reference is never part of it)",
            },
            sessionId: {
              type: "string",
              description:
                "Session reference for actions with session role 'use' or 'close' (returned as data.sessionId by the open action). Required for them and must be omitted otherwise.",
            },
            timeoutMs: {
              type: "integer",
              minimum: 1,
              description: "Optional execution timeout in milliseconds",
            },
          },
          required: ["action"],
          additionalProperties: false,
        }),
      },
      async (rawInput: unknown, ctx: ServerContext) => {
        const args = isPlainObject(rawInput) ? rawInput : {};
        const requestedAction = typeof args.action === "string" ? args.action.trim() : "";
        if (!requestedAction) {
          return gatewayErrorResult(INVALID_ARGUMENT, "Missing required parameter 'action'");
        }

        const rawActions = await service.discovery.listActions();
        const visibleActions = rawActions.filter((act) => {
          const ref = resolveActionPackageAndId(act);
          return isActionAllowedByPolicy(
            { packageId: ref.packageId, actionId: ref.actionId },
            policy
          );
        });

        let targetAction: ActionSummary | undefined;
        let resolvedPkgId: string | undefined;

        if (requestedAction.includes("/")) {
          let parsed: { packageId?: string; actionId: string };
          try {
            parsed = parseActionRef(requestedAction);
          } catch (err: unknown) {
            return gatewayErrorResult(
              INVALID_ARGUMENT,
              err instanceof Error ? err.message : String(err)
            );
          }
          if (!isActionAllowedByPolicy(parsed, policy)) {
            return gatewayErrorResult(
              ACTION_FORBIDDEN,
              `Action '${requestedAction}' is not in the allowed action list`
            );
          }
          targetAction = visibleActions.find((act) => {
            const ref = resolveActionPackageAndId(act);
            return (
              ref.qualifiedRef === `${parsed.packageId}/${parsed.actionId}` ||
              act.id === requestedAction
            );
          });
          if (!targetAction) {
            return gatewayErrorResult(
              NOT_FOUND,
              `Action '${requestedAction}' not found`
            );
          }
          resolvedPkgId = parsed.packageId;
        } else {
          const matched = visibleActions.filter((act) => {
            const ref = resolveActionPackageAndId(act);
            return act.id === requestedAction || ref.actionId === requestedAction;
          });
          if (matched.length === 0) {
            return gatewayErrorResult(
              ACTION_FORBIDDEN,
              `Action '${requestedAction}' is not found or not allowed by server policy`
            );
          }
          if (matched.length > 1) {
            return gatewayErrorResult(
              INVALID_ARGUMENT,
              `Ambiguous action reference '${requestedAction}'; specify fully qualified packageId/actionId`
            );
          }
          targetAction = matched[0];
          resolvedPkgId = resolveActionPackageAndId(targetAction).packageId;
        }

        const explicitTimeoutMs =
          typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)
            ? args.timeoutMs
            : undefined;

        // 会话参数按目标角色要求或拒绝，在派发前完成；业务 input 不因会话参数而改变
        const sessionArgument = resolveGatewaySessionArgument(
          args,
          resolveActionPackageAndId(targetAction).qualifiedRef,
          readActionSessionRole(targetAction)
        );
        if (!sessionArgument.ok) {
          return adapterRejectionResult(sessionArgument.rejection);
        }

        return executeActionForMcp(
          targetAction.id,
          resolvedPkgId,
          args.input,
          ctx as unknown as ToolCallbackContext,
          { explicitTimeoutMs, sessionId: sessionArgument.sessionId }
        );
      }
    );

    // 4. read_playbook：按整包授权边界读取规程正文
    const readPlaybookHandle = server.registerTool(
      "read_playbook",
      {
        description: "Read the markdown content of an authorized playbook.",
        inputSchema: toMcpSchema({
          type: "object",
          properties: {
            playbook: {
              type: "string",
              description: "Playbook ID to read",
            },
          },
          required: ["playbook"],
          additionalProperties: false,
        }),
      },
      async (rawInput: unknown) => {
        const input = isPlainObject(rawInput) ? rawInput : {};
        const playbookId = typeof input.playbook === "string" ? input.playbook.trim() : "";
        if (!playbookId) {
          return gatewayErrorResult(INVALID_ARGUMENT, "Missing required parameter 'playbook'");
        }

        const allPlaybooks = await service.discovery.listPlaybooks();
        let target = allPlaybooks.find((pb) => pb.id === playbookId);
        if (!target && !playbookId.includes("/")) {
          const suffixMatches = allPlaybooks.filter((pb) =>
            pb.id.endsWith(`/${playbookId}`)
          );
          if (suffixMatches.length === 1) {
            target = suffixMatches[0];
          }
        }
        if (!target) {
          return gatewayErrorResult(NOT_FOUND, `Playbook '${playbookId}' not found`);
        }
        if (!isPackageAllowedByPolicy(target.packageId, policy)) {
          return gatewayErrorResult(
            PACKAGE_NOT_ALLOWED,
            `Playbook '${playbookId}' belongs to package '${target.packageId ?? "unknown"}' which is not allowed by server policy`
          );
        }

        const spec = await service.discovery.describePlaybook(target.id);
        const payload: Record<string, unknown> = {
          id: spec.id,
          ...(spec.packageId ? { packageId: spec.packageId } : {}),
          ...(spec.description ? { description: spec.description } : {}),
          content: spec.content,
        };
        return {
          content: [{ type: "text", text: spec.content }],
          structuredContent: payload,
        };
      }
    );

    for (const [name, handle] of [
      ["search_actions", searchHandle],
      ["describe_action", describeHandle],
      ["run_action", runHandle],
      ["read_playbook", readPlaybookHandle],
    ] as const) {
      toolEntries.set(name, { handle, signature: `gateway:${name}` });
      toolHandleView.set(name, handle);
    }
  };

  const reconcileTools = async (): Promise<boolean> => {
    if (exposure === "gateway") {
      return false;
    }
    const rawActions = await service.discovery.listActions();
    const mappedActions = mapAndFilterActions(rawActions, undefined, undefined, policy);
    const nextByName = new Map(mappedActions.map((item) => [item.toolName, item]));

    let changed = false;

    for (const [toolName, entry] of Array.from(toolEntries.entries())) {
      if (!nextByName.has(toolName)) {
        entry.handle.remove();
        toolEntries.delete(toolName);
        toolHandleView.delete(toolName);
        changed = true;
      }
    }

    for (const [toolName, mapped] of nextByName.entries()) {
      const { action, description } = mapped;
      const sessionRole = readActionSessionRole(action);
      const sig = toolSignature(action, description, sessionRole);
      const existing = toolEntries.get(toolName);
      if (!existing) {
        // 仅 use 与 close 合并保留的 sessionId；其余绑定一律保持业务 Schema 原样
        const binding = resolveFlatSessionBinding(action, sessionRole);
        const handle = server.registerTool(
          toolName,
          {
            description,
            inputSchema: toMcpSchema(flatToolInputSchema(action, binding)),
            outputSchema: action.outputSchema
              ? toMcpSchema(action.outputSchema)
              : undefined,
          },
          buildFlatToolCallback(action, binding)
        );
        toolEntries.set(toolName, { handle, signature: sig });
        toolHandleView.set(toolName, handle);
        changed = true;
      } else if (existing.signature !== sig) {
        const binding = resolveFlatSessionBinding(action, sessionRole);
        // SDK 2.0.0 RegisteredTool.update 入参模式字段名为 paramsSchema（非 inputSchema）
        existing.handle.update({
          description,
          paramsSchema: toMcpSchema(flatToolInputSchema(action, binding)),
          outputSchema: action.outputSchema
            ? toMcpSchema(action.outputSchema)
            : undefined,
          callback: buildFlatToolCallback(action, binding),
        });
        existing.signature = sig;
        changed = true;
      }
    }

    return changed;
  };

  const reconcilePlaybookHandles = async (opts: {
    resources: boolean;
    prompts: boolean;
  }): Promise<{ resourcesChanged: boolean; promptsChanged: boolean }> => {
    let resourcesChanged = false;
    let promptsChanged = false;
    if (!opts.resources && !opts.prompts) {
      return { resourcesChanged, promptsChanged };
    }

    const rawPlaybooks = await service.discovery.listPlaybooks();
    const allowedPlaybooks = rawPlaybooks.filter((pb) =>
      isPackageAllowedByPolicy(pb.packageId, policy)
    );

    if (opts.resources) {
      const nextByUri = new Map<string, PlaybookSummary>();
      for (const pb of allowedPlaybooks) {
        nextByUri.set(`playbook://${pb.id}`, pb);
      }

      for (const [uri, entry] of Array.from(resourceEntries.entries())) {
        if (!nextByUri.has(uri)) {
          entry.handle.remove();
          resourceEntries.delete(uri);
          resourceHandleView.delete(uri);
          resourcesChanged = true;
        }
      }

      for (const [uri, pb] of nextByUri.entries()) {
        const sig = playbookSignature(pb);
        const existing = resourceEntries.get(uri);
        const readCallback = async (targetUri: URL) => {
          const spec = await service.discovery.describePlaybook(pb.id);
          return {
            contents: [
              {
                uri: targetUri.href,
                text: spec.content,
                mimeType: "text/markdown",
              },
            ],
          };
        };

        if (!existing) {
          const handle = server.registerResource(
            pb.id,
            uri,
            {
              title: pb.id,
              description: pb.description,
              mimeType: "text/markdown",
            },
            readCallback
          );
          resourceEntries.set(uri, { handle, signature: sig });
          resourceHandleView.set(uri, handle);
          resourcesChanged = true;
        } else if (existing.signature !== sig) {
          existing.handle.update({
            name: pb.id,
            title: pb.id,
            metadata: {
              description: pb.description,
              mimeType: "text/markdown",
            },
            callback: readCallback,
          });
          existing.signature = sig;
          resourcesChanged = true;
        }
      }
    }

    if (opts.prompts) {
      const nextById = new Map<string, PlaybookSummary>();
      for (const pb of allowedPlaybooks) {
        nextById.set(pb.id, pb);
      }

      for (const [id, entry] of Array.from(promptEntries.entries())) {
        if (!nextById.has(id)) {
          entry.handle.remove();
          promptEntries.delete(id);
          promptHandleView.delete(id);
          promptsChanged = true;
        }
      }

      for (const [id, pb] of nextById.entries()) {
        const sig = playbookSignature(pb);
        const existing = promptEntries.get(id);
        const promptCallback = async () => {
          const spec = await service.discovery.describePlaybook(pb.id);
          return {
            messages: [
              {
                role: "user" as const,
                content: {
                  type: "text" as const,
                  text: spec.content,
                },
              },
            ],
          };
        };

        if (!existing) {
          const handle = server.registerPrompt(
            pb.id,
            {
              title: pb.id,
              description: pb.description,
            },
            promptCallback
          );
          promptEntries.set(id, { handle, signature: sig });
          promptHandleView.set(id, handle);
          promptsChanged = true;
        } else if (existing.signature !== sig) {
          existing.handle.update({
            title: pb.id,
            description: pb.description,
            callback: promptCallback,
          });
          existing.signature = sig;
          promptsChanged = true;
        }
      }
    }

    return { resourcesChanged, promptsChanged };
  };

  // 初始注册：按 exposure 模式注册扁平工具或四元网关工具
  if (exposure === "gateway") {
    registerGatewayMetaTools();
  } else {
    await reconcileTools();
  }

  // 初始注册规程资源与提示词（仅整包授权可见；异常不阻断启动）
  try {
    await reconcilePlaybookHandles({ resources: true, prompts: true });
  } catch (err: unknown) {
    console.error(
      `[actiondock-mcp] Failed to register playbook resources/prompts: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  // 串行化句柄对账队列，避免高频事件并发修改同一 McpServer 句柄表
  let reconcileChain: Promise<void> = Promise.resolve();
  const reconcile = (
    categories: McpReconcileCategories = {}
  ): Promise<McpReconcileResult> => {
    const run = async (): Promise<McpReconcileResult> => {
      const checkTools = categories.tools !== false;
      const checkResources = categories.resources !== false;
      const checkPrompts = categories.prompts !== false;

      const toolsChanged = checkTools ? await reconcileTools() : false;
      const { resourcesChanged, promptsChanged } = await reconcilePlaybookHandles({
        resources: checkResources,
        prompts: checkPrompts,
      });

      return { toolsChanged, resourcesChanged, promptsChanged };
    };

    const next = reconcileChain.then(run, run);
    reconcileChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  };

  const originalClose = server.close.bind(server);
  let isClosed = false;

  const closeFn = async (): Promise<void> => {
    if (isClosed) return;
    isClosed = true;

    let closeError: unknown;
    try {
      await originalClose();
    } catch (err) {
      closeError = err;
    }
    if (options.cascadeServiceClose) {
      try {
        await service.close();
      } catch (err) {
        if (closeError !== undefined) {
          throw new AggregateError([closeError, err], "Failed to close MCP server and service");
        }
        throw err;
      }
    }
    if (closeError !== undefined) {
      throw closeError;
    }
  };

  const decorated = server as ActionDockMcpServer;
  decorated.close = closeFn;
  decorated.service = service;
  decorated.host = options.host;
  decorated.exposure = exposure;
  decorated.toolHandles = toolHandleView;
  decorated.resourceHandles = resourceHandleView;
  decorated.promptHandles = promptHandleView;
  decorated.reconcile = reconcile;
  if (service.events) {
    decorated.events = (runId: string, opts?: { after?: number; signal?: AbortSignal }) =>
      service.events!.events(runId, opts);
  }

  return decorated;
}
