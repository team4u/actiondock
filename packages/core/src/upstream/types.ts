import { createHash } from "node:crypto";
import type { JsonSchema, JsonValue } from "@actiondock/sdk";
import {
  ActionDockError,
  INSECURE_TRANSPORT,
  INVALID_ARGUMENT,
  INVALID_PACKAGE_ID,
} from "../errors";
import { assertValidPackageId, isLoopbackHost } from "../utils";
import { computeDigest } from "../project/digest";

/** 声明式上游配置文件版本号 */
export const UPSTREAMS_CONFIG_VERSION = "1" as const;

/** 工具快照缓存文件版本号 */
export const UPSTREAM_SNAPSHOT_VERSION = "1" as const;

/** 外部 MCP 上游虚拟包统一前缀 */
export const UPSTREAM_PACKAGE_PREFIX = "mcp." as const;

/** 工具归一化注解命名空间键 */
export const UPSTREAM_MCP_ANNOTATION_KEY = "actiondock.mcp" as const;

/** 出口适配层识别上游原生多模态内容透传的载荷标记键 */
export const UPSTREAM_MCP_RESULT_MARKER = "__actiondockMcpContent" as const;

/** 默认单个二进制内容块落盘裁剪阈值（64 KiB） */
export const DEFAULT_MAX_BINARY_BLOCK_BYTES = 64 * 1024;

/** 合法上游名称正则（与 mcp.<name> 包标识规则严格对齐，禁止路径穿越与下划线） */
export const UPSTREAM_NAME_REGEX = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

/** 外部 MCP 传输协议类型 */
export type UpstreamTransportKind = "http" | "stdio";

/** 允许向上游或前端桥接的双向能力枚举 */
export type UpstreamBridgeCapability = "progress" | "elicitation" | "sampling" | "roots";

/** 默认桥接白名单（仅放行 progress，严禁默认放行高危反向请求） */
export const DEFAULT_UPSTREAM_ALLOW_BRIDGE: readonly UpstreamBridgeCapability[] = ["progress"];

/** 合法桥接能力集合 */
export const VALID_UPSTREAM_BRIDGE_CAPABILITIES: ReadonlySet<string> = new Set<UpstreamBridgeCapability>([
  "progress",
  "elicitation",
  "sampling",
  "roots",
]);

/** 工具过滤规则（deny 优先于 allow） */
export interface UpstreamToolFilter {
  /** 允许暴露的工具名模式列表（匹配归一化动作 ID 或原始工具名，支持 * 通配） */
  allow?: string[];
  /** 禁止暴露的工具名模式列表（匹配归一化动作 ID 或原始工具名，支持 * 通配） */
  deny?: string[];
}

/** 上游服务端通用声明字段（纯声明式，严禁包含同步缓存字段与明文密钥） */
export interface UpstreamServerBaseConfig {
  /** 是否启用该上游，默认 true */
  enabled?: boolean;
  /** 允许桥接的能力白名单，默认 ["progress"] */
  allowBridge?: UpstreamBridgeCapability[];
  /** 单次工具调用默认超时时间（毫秒） */
  timeoutMs?: number;
  /** 空闲长连接回收超时时间（毫秒） */
  idleTimeoutMs?: number;
  /** 工具过滤规则 */
  toolFilter?: UpstreamToolFilter;
  /** 可选人类可读描述 */
  description?: string;
}

/** 远端 Streamable HTTP 外部 MCP 配置 */
export interface HttpUpstreamServerConfig extends UpstreamServerBaseConfig {
  /** 远端 MCP HTTP(S) 端点地址 */
  url: string;
  /** 非敏感静态请求头 */
  headers?: Record<string, string>;
  /** 敏感请求头映射：{ HeaderName: PackageConfigKey } */
  secretHeaders?: Record<string, string>;
  /** 非回环地址是否显式允许明文 HTTP（默认 false） */
  allowInsecureHttp?: boolean;
  command?: never;
  args?: never;
  cwd?: never;
  env?: never;
  secretEnv?: never;
}

/** 本机 STDIO 外部 MCP 配置 */
export interface StdioUpstreamServerConfig extends UpstreamServerBaseConfig {
  /** 启动子进程的可执行命令 */
  command: string;
  /** 命令行参数列表 */
  args?: string[];
  /** 子进程工作目录 */
  cwd?: string;
  /** 非敏感静态环境变量 */
  env?: Record<string, string>;
  /** 敏感环境变量映射：{ EnvVarName: PackageConfigKey } */
  secretEnv?: Record<string, string>;
  url?: never;
  headers?: never;
  secretHeaders?: never;
  allowInsecureHttp?: never;
}

/** 单个上游服务端配置联合类型 */
export type UpstreamServerConfig = HttpUpstreamServerConfig | StdioUpstreamServerConfig;

/** ~/.actiondock/upstreams.json 顶层声明式配置结构 */
export interface UpstreamsConfigFile {
  version: typeof UPSTREAMS_CONFIG_VERSION;
  mcpServers: Record<string, UpstreamServerConfig>;
}

/** 归一化解析后的上游条目视图 */
export interface ResolvedUpstreamEntry {
  /** 上游短名称（不含 mcp. 前缀） */
  name: string;
  /** 对应的虚拟包标识（mcp.<name>） */
  packageId: string;
  /** 推断出的传输协议类型 */
  transport: UpstreamTransportKind;
  /** 生效启用状态（默认 true） */
  enabled: boolean;
  /** 生效桥接能力白名单（默认 ["progress"]） */
  allowBridge: UpstreamBridgeCapability[];
  /** 原始声明式配置 */
  config: UpstreamServerConfig;
}

/** 外部 MCP 服务端握手信息摘要 */
export interface UpstreamServerInfo {
  name?: string;
  version?: string;
  title?: string;
  protocolVersion?: string;
  capabilities?: Record<string, JsonValue>;
}

/** 外部 MCP 上游返回的原始工具描述（传输中立，零 MCP SDK 依赖） */
export interface UpstreamRawTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: JsonSchema;
  outputSchema?: JsonSchema;
  annotations?: Record<string, JsonValue>;
}

/** 存入 annotations["actiondock.mcp"] 的上游工具溯源元数据 */
export interface UpstreamToolMcpAnnotation {
  upstreamName: string;
  packageId: string;
  originalToolName: string;
  title?: string;
}

/** 归一化后的工具元数据（持久化至快照缓存） */
export interface UpstreamNormalizedTool {
  /** 归一化后的 ActionDock 动作短 ID */
  actionId: string;
  /** 外部上游声明的原始工具名 */
  originalToolName: string;
  /** 工具功能描述 */
  description?: string;
  /** 输入参数 JSON Schema */
  inputSchema?: JsonSchema;
  /** 输出结果 JSON Schema */
  outputSchema?: JsonSchema;
  /** 协议注解元数据（必含 annotations["actiondock.mcp"]） */
  annotations: Record<string, JsonValue>;
}

/** ~/.actiondock/upstream-snapshots/<name>.json 快照缓存结构 */
export interface UpstreamSnapshot {
  version: typeof UPSTREAM_SNAPSHOT_VERSION;
  upstreamName: string;
  packageId: string;
  syncedAt: string;
  snapshotDigest: string;
  serverInfo?: UpstreamServerInfo;
  tools: UpstreamNormalizedTool[];
}

/** 传输中立的 MCP 内容块定义 */
export type UpstreamMcpContentBlock =
  | {
      type: "text";
      text: string;
      annotations?: Record<string, JsonValue>;
    }
  | {
      type: "image";
      data: string;
      mimeType: string;
      annotations?: Record<string, JsonValue>;
    }
  | {
      type: "audio";
      data: string;
      mimeType: string;
      annotations?: Record<string, JsonValue>;
    }
  | {
      type: "resource";
      resource: {
        uri: string;
        mimeType?: string;
        text?: string;
        blob?: string;
      };
      annotations?: Record<string, JsonValue>;
    }
  | {
      type: "resource_link";
      uri: string;
      name?: string;
      description?: string;
      mimeType?: string;
      annotations?: Record<string, JsonValue>;
    }
  | {
      type: "binary_summary";
      originalType: "image" | "audio" | "resource";
      mimeType?: string;
      uri?: string;
      byteLength: number;
      sha256: string;
      truncated: true;
    }
  | {
      type: string;
      [key: string]: JsonValue | undefined;
    };

/** 带有原生透传标记的上游非结构化工具结果载荷 */
export interface UpstreamMcpPassthroughPayload {
  [UPSTREAM_MCP_RESULT_MARKER]: true;
  content: UpstreamMcpContentBlock[];
  truncated?: boolean;
}

/** 上游进度通知结构 */
export interface UpstreamProgressNotification {
  progress: number;
  total?: number;
  message?: string;
}

/** 上游日志通知结构 */
export interface UpstreamLogNotification {
  level: "debug" | "info" | "warn" | "error";
  message: string;
  logger?: string;
  data?: JsonValue;
}

/** 上游反向请求契约（传输中立，供连接器与桥接层协同） */
export type UpstreamReverseRequest =
  | {
      method: "elicitation/create";
      params: Record<string, JsonValue>;
    }
  | {
      method: "sampling/createMessage";
      params: Record<string, JsonValue>;
    }
  | {
      method: "roots/list";
      params?: Record<string, JsonValue>;
    };

/** 上游反向请求响应契约 */
export type UpstreamReverseResponse = Record<string, JsonValue>;

/** 异步鉴权解析上下文 */
export interface UpstreamAuthContext {
  upstreamName: string;
  packageId: string;
  config: UpstreamServerConfig;
  /** 从五层配置链读取解密后的配置值 */
  getConfigValue: (key: string) => unknown;
  /** 可选回写配置值（为 OAuth 令牌刷新回写预留） */
  setConfigValue?: (key: string, value: JsonValue) => Promise<void>;
}

/** 异步鉴权解析结果 */
export interface UpstreamResolvedAuth {
  /** HTTP 最终请求头（合并静态 headers 与解密后的 secretHeaders） */
  headers?: Record<string, string>;
  /** STDIO 最终环境变量（合并静态 env 与解密后的 secretEnv） */
  env?: Record<string, string>;
  /** 用于连接池凭据热失效驱逐的确定性摘要 */
  credentialDigest: string;
}

/** 异步鉴权解析钩子函数类型 */
export type UpstreamAuthResolver = (
  context: UpstreamAuthContext
) => Promise<UpstreamResolvedAuth> | UpstreamResolvedAuth;

/** 拉取上游工具列表参数 */
export interface UpstreamListToolsOptions {
  upstreamName: string;
  packageId: string;
  config: UpstreamServerConfig;
  auth?: UpstreamResolvedAuth;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** 拉取上游工具列表结果 */
export interface UpstreamListToolsResult {
  serverInfo?: UpstreamServerInfo;
  tools: UpstreamRawTool[];
}

/** 调用上游工具参数（显式透传 requestId/runId/rootRunId/signal/timeoutMs 与回调） */
export interface UpstreamCallToolOptions {
  upstreamName: string;
  packageId: string;
  config: UpstreamServerConfig;
  /** 外部上游声明的原始工具名 */
  toolName: string;
  /** 归一化后的 ActionDock 动作短 ID */
  actionId?: string;
  /** 工具输入参数 */
  arguments: Record<string, unknown>;
  /** 显式关联前端桥接会话的请求标识（零 AsyncLocalStorage 隐式侧信道） */
  requestId?: string;
  /** 当前执行运行标识 */
  runId: string;
  /** 根调用运行标识 */
  rootRunId: string;
  /** 取消信号 */
  signal?: AbortSignal;
  /** 本次调用超时上限（毫秒） */
  timeoutMs?: number;
  /** 预解析的鉴权凭据与摘要 */
  auth?: UpstreamResolvedAuth;
  /** 上游进度通知转发回调 */
  onProgress?: (notification: UpstreamProgressNotification) => void;
  /** 上游日志通知转发回调 */
  onLog?: (notification: UpstreamLogNotification) => void;
  /** 可选上游反向请求回调（主要用于测试或进程内桥接） */
  onReverseRequest?: (request: UpstreamReverseRequest) => Promise<UpstreamReverseResponse>;
}

/** 调用上游工具返回结构 */
export interface UpstreamCallToolResult {
  content?: UpstreamMcpContentBlock[];
  structuredContent?: JsonValue;
  isError?: boolean;
  _meta?: Record<string, JsonValue>;
}

/**
 * 外部 MCP 连接器传输中立端口契约。
 *
 * `@actiondock/core` 仅依赖本接口，保持零 `@modelcontextprotocol/*` 依赖；
 * 生产实现由 `@actiondock/mcp` 的 `DefaultUpstreamMcpConnector` 提供，
 * 确定性单测由 `@actiondock/testing` 的 `FakeUpstreamMcpConnector` 提供。
 */
export interface UpstreamMcpConnector {
  /** 可选异步鉴权解析钩子（覆盖默认包级配置解密解析） */
  resolveAuth?: UpstreamAuthResolver;
  /** 连接上游并拉取最新工具元数据（仅在显式同步时触发） */
  listTools(options: UpstreamListToolsOptions): Promise<UpstreamListToolsResult>;
  /** 发起单次工具调用 */
  callTool(options: UpstreamCallToolOptions): Promise<UpstreamCallToolResult>;
  /** 驱逐指定上游的现有长连接（配置变更或移除上游时触发） */
  evict?(upstreamName: string): Promise<void> | void;
  /** 关闭全部连接并释放底层资源 */
  close(): Promise<void> | void;
}

/** 根据上游短名生成固定虚拟包 ID（mcp.<name>） */
export function formatUpstreamPackageId(upstreamName: string): string {
  assertValidUpstreamName(upstreamName);
  return `${UPSTREAM_PACKAGE_PREFIX}${upstreamName}`;
}

/** 判断包 ID 是否为外部 MCP 虚拟包 ID */
export function isUpstreamPackageId(packageId: string): boolean {
  return typeof packageId === "string" && packageId.startsWith(UPSTREAM_PACKAGE_PREFIX) && packageId.length > UPSTREAM_PACKAGE_PREFIX.length;
}

/** 从 mcp.<name> 提取上游短名，非上游包 ID 返回 undefined */
export function parseUpstreamNameFromPackageId(packageId: string): string | undefined {
  if (!isUpstreamPackageId(packageId)) {
    return undefined;
  }
  const name = packageId.slice(UPSTREAM_PACKAGE_PREFIX.length);
  if (!UPSTREAM_NAME_REGEX.test(name) || name.includes("..")) {
    return undefined;
  }
  return name;
}

/** 校验上游短名合法性（确保 mcp.<name> 满足包 ID 与安全文件名约束） */
export function assertValidUpstreamName(name: string): void {
  if (
    typeof name !== "string" ||
    name.length === 0 ||
    name.includes("..") ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("\0") ||
    !UPSTREAM_NAME_REGEX.test(name)
  ) {
    throw new ActionDockError(
      INVALID_PACKAGE_ID,
      `Invalid upstream name '${name}': must match ${UPSTREAM_NAME_REGEX} (lowercase alphanumeric, hyphens, or non-consecutive dots)`
    );
  }
  assertValidPackageId(`${UPSTREAM_PACKAGE_PREFIX}${name}`);
}

/** 判断配置是否为 HTTP 上游 */
export function isHttpUpstreamConfig(config: UpstreamServerConfig): config is HttpUpstreamServerConfig {
  return typeof (config as HttpUpstreamServerConfig).url === "string" && (config as HttpUpstreamServerConfig).url.length > 0;
}

/** 判断配置是否为 STDIO 上游 */
export function isStdioUpstreamConfig(config: UpstreamServerConfig): config is StdioUpstreamServerConfig {
  return typeof (config as StdioUpstreamServerConfig).command === "string" && (config as StdioUpstreamServerConfig).command.length > 0;
}

/** 根据声明字段自动推断上游传输协议 */
export function inferUpstreamTransport(config: UpstreamServerConfig): UpstreamTransportKind {
  const hasUrl = typeof (config as HttpUpstreamServerConfig).url === "string" && (config as HttpUpstreamServerConfig).url.trim().length > 0;
  const hasCommand = typeof (config as StdioUpstreamServerConfig).command === "string" && (config as StdioUpstreamServerConfig).command.trim().length > 0;
  if (hasUrl && hasCommand) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      "Upstream server config cannot specify both 'url' (http) and 'command' (stdio)"
    );
  }
  if (hasUrl) {
    return "http";
  }
  if (hasCommand) {
    return "stdio";
  }
  throw new ActionDockError(
    INVALID_ARGUMENT,
    "Upstream server config must specify either 'url' (http) or 'command' (stdio)"
  );
}

/**
 * 校验 HTTP 上游传输安全边界：
 * 非回环地址默认禁止明文 HTTP，未显式设置 allowInsecureHttp: true 时抛出 INSECURE_TRANSPORT。
 */
export function assertUpstreamTransportSecurity(
  upstreamName: string,
  config: UpstreamServerConfig
): void {
  if (!isHttpUpstreamConfig(config)) {
    return;
  }
  let parsed: URL;
  try {
    parsed = new URL(config.url);
  } catch {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      `Invalid URL for upstream '${upstreamName}': '${config.url}'`
    );
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      `Unsupported URL protocol '${parsed.protocol}' for upstream '${upstreamName}': only 'https:' and 'http:' are allowed`
    );
  }
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname) && config.allowInsecureHttp !== true) {
    throw new ActionDockError(
      INSECURE_TRANSPORT,
      `Refusing plaintext HTTP connection to non-loopback upstream '${upstreamName}' (${parsed.hostname}). Use HTTPS or set 'allowInsecureHttp: true' explicitly.`,
      {
        upstreamName,
        host: parsed.hostname,
        protocol: parsed.protocol,
      }
    );
  }
}

/**
 * 默认异步鉴权解析实现：
 * 从包级五层配置链读取解密后的 secretHeaders / secretEnv，与静态项合并，
 * 并计算用于连接池凭据热失效驱逐的确定性 SHA-256 摘要。
 */
export async function resolveDefaultUpstreamAuth(
  context: UpstreamAuthContext
): Promise<UpstreamResolvedAuth> {
  const { upstreamName, config, getConfigValue } = context;
  const transport = inferUpstreamTransport(config);

  if (transport === "http") {
    const httpCfg = config as HttpUpstreamServerConfig;
    assertUpstreamTransportSecurity(upstreamName, httpCfg);
    const headers: Record<string, string> = { ...(httpCfg.headers ?? {}) };
    if (httpCfg.secretHeaders) {
      for (const [headerName, configKey] of Object.entries(httpCfg.secretHeaders)) {
        const raw = getConfigValue(configKey);
        if (raw !== undefined && raw !== null && String(raw) !== "") {
          headers[headerName] = String(raw);
        }
      }
    }
    const credentialDigest = computeDigest({
      transport: "http",
      url: httpCfg.url,
      allowInsecureHttp: Boolean(httpCfg.allowInsecureHttp),
      headers,
    });
    return { headers, credentialDigest };
  }

  const stdioCfg = config as StdioUpstreamServerConfig;
  const env: Record<string, string> = { ...(stdioCfg.env ?? {}) };
  if (stdioCfg.secretEnv) {
    for (const [envVar, configKey] of Object.entries(stdioCfg.secretEnv)) {
      const raw = getConfigValue(configKey);
      if (raw !== undefined && raw !== null && String(raw) !== "") {
        env[envVar] = String(raw);
      }
    }
  }
  const credentialDigest = computeDigest({
    transport: "stdio",
    command: stdioCfg.command,
    args: stdioCfg.args ?? [],
    cwd: stdioCfg.cwd ?? null,
    env,
  });
  return { env, credentialDigest };
}

/** 判定给定值是否为携带上游原生内容透传标记的对象 */
export function isUpstreamMcpPassthroughPayload(
  value: unknown
): value is UpstreamMcpPassthroughPayload {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>)[UPSTREAM_MCP_RESULT_MARKER] === true &&
    Array.isArray((value as Record<string, unknown>).content)
  );
}

/** 清洗 JSON 对象（剥离 undefined 键，确保满足 JsonValue 校验与 SQLite 落盘要求） */
function sanitizeJsonValue(value: unknown): JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item));
  }
  if (typeof value === "object") {
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = sanitizeJsonValue(v);
      }
    }
    return out;
  }
  return String(value);
}

function summarizeBinaryBase64(
  base64Data: string,
  originalType: "image" | "audio" | "resource",
  meta: { mimeType?: string; uri?: string }
): {
  type: "binary_summary";
  originalType: "image" | "audio" | "resource";
  mimeType?: string;
  uri?: string;
  byteLength: number;
  sha256: string;
  truncated: true;
} {
  const buf = Buffer.from(base64Data, "base64");
  const digest = createHash("sha256").update(buf).digest("hex");
  return {
    type: "binary_summary",
    originalType,
    ...(meta.mimeType !== undefined ? { mimeType: meta.mimeType } : {}),
    ...(meta.uri !== undefined ? { uri: meta.uri } : {}),
    byteLength: buf.byteLength,
    sha256: `sha256-${digest}`,
    truncated: true,
  };
}

/**
 * 裁剪超过体积阈值的二进制内容块为元数据摘要（保留媒体类型、字节数与 SHA-256 哈希），
 * 防止大体积 Base64 多模态块撑爆 SQLite runs.output_json。
 */
export function truncateUpstreamContentForStorage(
  content: readonly UpstreamMcpContentBlock[],
  options: { maxBinaryBytes?: number } = {}
): { content: UpstreamMcpContentBlock[]; truncated: boolean } {
  const maxBinaryBytes = options.maxBinaryBytes ?? DEFAULT_MAX_BINARY_BLOCK_BYTES;
  let truncated = false;
  const sanitized: UpstreamMcpContentBlock[] = [];

  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    if ((block.type === "image" || block.type === "audio") && typeof (block as any).data === "string") {
      const dataStr = (block as any).data as string;
      const byteLength = Buffer.from(dataStr, "base64").byteLength;
      if (byteLength > maxBinaryBytes) {
        truncated = true;
        sanitized.push(
          summarizeBinaryBase64(dataStr, block.type, {
            mimeType: typeof (block as any).mimeType === "string" ? (block as any).mimeType : undefined,
          })
        );
        continue;
      }
    }
    if (
      block.type === "resource" &&
      typeof (block as any).resource === "object" &&
      (block as any).resource !== null &&
      typeof (block as any).resource.blob === "string"
    ) {
      const res = (block as any).resource as { uri?: string; mimeType?: string; blob: string };
      const byteLength = Buffer.from(res.blob, "base64").byteLength;
      if (byteLength > maxBinaryBytes) {
        truncated = true;
        sanitized.push(
          summarizeBinaryBase64(res.blob, "resource", {
            mimeType: typeof res.mimeType === "string" ? res.mimeType : undefined,
            uri: typeof res.uri === "string" ? res.uri : undefined,
          })
        );
        continue;
      }
    }
    sanitized.push(sanitizeJsonValue(block) as UpstreamMcpContentBlock);
  }

  return { content: sanitized, truncated };
}

/**
 * 将上游工具调用结果转换为可落盘 SQLite 且可由出口适配层识别透传的 ExecutionResult.data：
 * - 上游返回 structuredContent 时直接作为结构化数据返回；
 * - 否则对超阈值二进制块做元数据摘要裁剪，并附带原生透传标记供 @actiondock/mcp 还原原生 content 数组。
 */
export function formatUpstreamToolResult(
  result: UpstreamCallToolResult,
  options: { maxBinaryBytes?: number } = {}
): JsonValue {
  if (result.structuredContent !== undefined) {
    return sanitizeJsonValue(result.structuredContent);
  }
  const { content, truncated } = truncateUpstreamContentForStorage(result.content ?? [], options);
  const payload: UpstreamMcpPassthroughPayload = {
    [UPSTREAM_MCP_RESULT_MARKER]: true,
    content,
    ...(truncated ? { truncated: true } : {}),
  };
  return payload as unknown as JsonValue;
}

/**
 * 将透传载荷还原为可直接发送给下游 MCP 客户端的原生 content 数组。
 * 对落盘阶段被裁剪的 binary_summary 块降级为可读 text 摘要块，避免违反 MCP image/audio schema。
 */
export function toNativeMcpContent(
  payload: UpstreamMcpPassthroughPayload
): UpstreamMcpContentBlock[] {
  return payload.content.map((block) => {
    if (block.type === "binary_summary") {
      const summary = block as Extract<UpstreamMcpContentBlock, { type: "binary_summary" }>;
      const parts = [
        `type=${summary.originalType}`,
        ...(summary.mimeType ? [`mimeType=${summary.mimeType}`] : []),
        ...(summary.uri ? [`uri=${summary.uri}`] : []),
        `bytes=${summary.byteLength}`,
        `digest=${summary.sha256}`,
      ];
      return {
        type: "text" as const,
        text: `[Truncated binary content: ${parts.join(", ")}]`,
      };
    }
    return block;
  });
}

/** 从上游 isError: true 的 content 数组中提取人类可读业务错误文本 */
export function extractUpstreamToolErrorMessage(
  result: UpstreamCallToolResult,
  fallbackToolName: string
): string {
  if (Array.isArray(result.content)) {
    const texts: string[] = [];
    for (const block of result.content) {
      if (block && block.type === "text" && typeof (block as any).text === "string" && (block as any).text.trim()) {
        texts.push((block as any).text.trim());
      }
    }
    if (texts.length > 0) {
      return texts.join("\n");
    }
  }
  return `Upstream tool '${fallbackToolName}' returned an error result (isError: true)`;
}
