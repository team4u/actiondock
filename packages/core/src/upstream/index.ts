/**
 * ActionDock 外部 MCP 上游统一接管核心契约与装配入口（零 @modelcontextprotocol/* 依赖）。
 */

export {
  UPSTREAMS_CONFIG_VERSION,
  UPSTREAM_SNAPSHOT_VERSION,
  UPSTREAM_PACKAGE_PREFIX,
  UPSTREAM_MCP_ANNOTATION_KEY,
  UPSTREAM_MCP_RESULT_MARKER,
  DEFAULT_MAX_BINARY_BLOCK_BYTES,
  UPSTREAM_NAME_REGEX,
  DEFAULT_UPSTREAM_ALLOW_BRIDGE,
  VALID_UPSTREAM_BRIDGE_CAPABILITIES,
  formatUpstreamPackageId,
  isUpstreamPackageId,
  parseUpstreamNameFromPackageId,
  assertValidUpstreamName,
  isHttpUpstreamConfig,
  isStdioUpstreamConfig,
  inferUpstreamTransport,
  assertUpstreamTransportSecurity,
  resolveDefaultUpstreamAuth,
  isUpstreamMcpPassthroughPayload,
  truncateUpstreamContentForStorage,
  formatUpstreamToolResult,
  toNativeMcpContent,
  extractUpstreamToolErrorMessage,
} from "./types";

export type {
  UpstreamTransportKind,
  UpstreamBridgeCapability,
  UpstreamToolFilter,
  UpstreamServerBaseConfig,
  HttpUpstreamServerConfig,
  StdioUpstreamServerConfig,
  UpstreamServerConfig,
  UpstreamsConfigFile,
  ResolvedUpstreamEntry,
  UpstreamServerInfo,
  UpstreamRawTool,
  UpstreamToolMcpAnnotation,
  UpstreamNormalizedTool,
  UpstreamSnapshot,
  UpstreamMcpContentBlock,
  UpstreamMcpPassthroughPayload,
  UpstreamProgressNotification,
  UpstreamLogNotification,
  UpstreamReverseRequest,
  UpstreamReverseResponse,
  UpstreamAuthContext,
  UpstreamResolvedAuth,
  UpstreamAuthResolver,
  UpstreamListToolsOptions,
  UpstreamListToolsResult,
  UpstreamCallToolOptions,
  UpstreamCallToolResult,
  UpstreamMcpConnector,
} from "./types";

export {
  NORMALIZED_UPSTREAM_TOOL_ID_REGEX,
  normalizeUpstreamToolName,
  matchesUpstreamToolFilter,
  normalizeUpstreamTools,
  getOriginalUpstreamToolName,
} from "./normalize";

export {
  getUpstreamsConfigPath,
  emptyUpstreamsConfig,
  validateUpstreamServerConfig,
  parseUpstreamsConfigContent,
  resolveUpstreamEntry,
  loadUpstreamsConfig,
  loadUpstreamsConfigAsync,
  saveUpstreamsConfig,
  listUpstreamEntries,
  listUpstreamEntriesAsync,
  getUpstreamEntry,
  getUpstreamEntryAsync,
  requireUpstreamEntry,
  upsertUpstreamServer,
  removeUpstreamServer,
  setUpstreamEnabled,
} from "./registry";

export {
  getUpstreamSnapshotsDir,
  getUpstreamSnapshotPath,
  computeUpstreamSnapshotDigest,
  buildUpstreamSnapshot,
  diffUpstreamSnapshots,
  parseUpstreamSnapshotContent,
  loadUpstreamSnapshot,
  loadUpstreamSnapshotAsync,
  requireUpstreamSnapshot,
  requireUpstreamSnapshotAsync,
  saveUpstreamSnapshot,
  deleteUpstreamSnapshot,
  syncUpstreamSnapshot,
} from "./snapshot";

export type {
  UpstreamSnapshotDiff,
  SyncUpstreamSnapshotOptions,
} from "./snapshot";

export {
  isSensitiveHeader,
  isSensitiveEnvVar,
  isSensitiveSecretValue,
  isSecretPlaceholderValue,
  normalizeImportedUpstreamName,
  parseMcpServersImport,
  buildUpstreamSecretConfigDeclarations,
  applyMcpServersImport,
} from "./import";

export type {
  ImportedSecretMigration,
  ImportedUpstreamPlanItem,
  McpServersImportPlan,
  ParseMcpServersImportOptions,
  ApplyMcpServersImportResult,
} from "./import";

export {
  buildUpstreamProjectConfig,
  createUpstreamPackageRuntime,
  loadUpstreamPackageRuntimes,
} from "./runtime-assembler";

export type {
  CreateUpstreamPackageRuntimeOptions,
  LoadUpstreamPackageRuntimesOptions,
  LoadUpstreamPackageRuntimesResult,
} from "./runtime-assembler";

// 便捷转引上游错误码（单一事实源位于 ../errors）
export {
  UPSTREAM_NOT_FOUND,
  UPSTREAM_SNAPSHOT_MISSING,
  UPSTREAM_TOOL_CONFLICT,
  UPSTREAM_UNAVAILABLE,
  UPSTREAM_TOOL_ERROR,
  SERVICE_RESULT_UNKNOWN,
  SERVICE_CLOSED,
  INSECURE_TRANSPORT,
  PACKAGE_ID_CONFLICT,
} from "../errors";
export type { ErrorCode } from "../errors";
