/**
 * ActionDock 核心引擎公共 API 统一收口与出口定义。
 *
 * 遵循架构设计规范铁律：收窄为 Minimal 核心门面，非必要内部工程辅助函数、
 * 平台大对象驱动与解析器工具移至特定子路径导出（./server, ./project, ./registry,
 * ./profile, ./graph, ./package），严格杜绝在根导出泄露内部执行与平台上下文机制。
 */

// 1. 核心版本号单一事实源
export { ACTIONDOCK_VERSION } from "./version";

// 2. 统一服务门面与聚合契约接口
export {
  createActionDock,
  connectActionDock,
} from "./service/factory";
export type {
  ActionDockService,
  ActionDockService as ActionDock,
  DiscoveryPort,
  ExecutionPort,
  RunsPort,
  EventsPort,
  RunEventSubscriptionOptions,
  ConfigPort,
  StatePort,
  CreateActionDockOptions,
  ConnectActionDockOptions,
  RemoteServiceOptions,
  ConfigValueView,
  ConfigSource,
  ListRunsOptions,
  RunReadOptions,
  StateScopeOptions,
} from "./service/types";
export {
  isTerminalRunStatus,
  DEFAULT_RUNS_RETENTION_MS,
  DEFAULT_MAX_RUNS_PER_PACKAGE,
  DEFAULT_MIN_RETAIN_RUNS,
} from "./storage/types";
export { isRunHostDead } from "./storage/run-liveness";
export type { TerminalRunStatus } from "./storage/types";
export { parseDuration } from "./utils";
export { toSnakeUpperCase, resolveEnvValue } from "./runtime/env";
export type { ResolvedEnv } from "./runtime/env";
export { normalizeActionCollection } from "./runtime/action-collection";
export type { NormalizedActionCollection } from "./runtime/action-collection";
export { ActionRegistry } from "./runtime/action-registry";

// 3. 执行配置与结果模型（转引 SDK 规范类型与核心执行契约）
export type {
  ActionInvokeOptions,
  ActionRef,
  ResolvedActionRef,
  ExecutionResult,
  RunRecord,
  RunOrigin,
  ExecutionEvent,
} from "@actiondock/sdk";
export type {
  RunOptions,
  ExecutionTicket,
  CancelResult,
} from "./execution/types";

export type { ActionBindings, ActionBindingTarget } from "./invocation/bindings";
export type {
  LocalPackagePreparationTarget,
  LocalPackagePreparationContext,
  LocalPackagePreparer,
} from "./invocation/types";

// 4. 动作与包描述模型
export type {
  ActionSpec,
  ActionSummary,
  PlaybookSpec,
  PlaybookSummary,
  PackageInfo,
  ListActionsOptions,
} from "./package/types";

// 5. 原生平台装配与服务启动
export {
  createNodePlatform,
  createNodeProcessManager,
} from "./platform/node";
export type { NodeProcessManagerOptions } from "./platform/node";
export {
  startActionDockServer,
} from "./server/server";
export type {
  ServerOptions,
  ServerOptions as ActionDockServerOptions,
  ActionDockServerInstance,
} from "./server/types";

// 6. 核心工程辅助
export { initProject } from "./project/init";
export {
  loadProjectConfig,
  findProjectRoot,
} from "./project/loader";
export {
  ensureProjectDependencies,
} from "./project/dependencies";
export type {
  EnsureProjectDependenciesOptions,
  EnsureProjectDependenciesResult,
} from "./project/dependencies";
export type {
  ProjectConfig,
} from "./project/types";

// 7. 包图抽象契约
export type {
  PackageGraph,
} from "./catalog/graph";

// 8. 统一错误模型与核心标准错误码常量
export {
  ActionDockError,
  ProcessError,
  PACKAGE_NOT_FOUND,
  ACTION_PACKAGE_VERSION_CONFLICT,
  ACTION_NOT_FOUND,
  ACTION_LOAD_FAILED,
  ACTION_FAILED,
  ACTION_TIMEOUT,
  ACTION_CANCELLED,
  CONFIG_VALUE_INVALID,
  INPUT_VALIDATION_FAILED,
  OUTPUT_VALIDATION_FAILED,
  INPUT_NOT_JSON,
  OUTPUT_NOT_JSON,
  ACTION_SUBRUN_LIMIT,
  ACTION_CALL_CYCLE,
  UNDECLARED_ACTION_DEPENDENCY,
  INVALID_ACTION_REF,
  IDEMPOTENCY_CONFLICT,
  EXECUTION_FAILED,
  UNHANDLED_EXECUTION_ERROR,
  RUN_REPOSITORY_UNAVAILABLE,
  RUN_PERSISTENCE_FAILED,
  STANDALONE_ASYNC_UNSUPPORTED,
  HOST_PROCESS_EXITED,
  EXECUTION_ABORTED,
  TIMEOUT,
  NETWORK_ERROR,
  CAPABILITY_UNAVAILABLE,
  STATE_KEY_NOT_FOUND,
  STORAGE_BUSY,
  DEPENDENCIES_NOT_READY,
  DEPENDENCY_INSTALL_FAILED,
  PROJECT_BUSY,
  PROJECT_RECOVERY_REQUIRED,
  EVENT_BACKPRESSURE_LIMIT,
  EVENT_CURSOR_EXPIRED,
  PROCESS_OUTPUT_LIMIT,
  PROCESS_SPAWN_ERROR,
  PROCESS_CANCELLED,
  PROCESS_TIMEOUT,
  UNAUTHORIZED,
  CONFIG_ENCRYPTION_ERROR,
  CONFIG_DECRYPT_FAILED,
  NOT_FOUND,
  SERVER_ERROR,
  PACKAGE_FORBIDDEN,
  ACTION_FORBIDDEN,
  PLAYBOOK_NOT_FOUND,
  REQUEST_TOO_LARGE,
  ACTION_START_FAILED,
  ACTION_EXECUTION_ERROR,
  DATA_DIR_IN_USE,
  DATA_DIR_RECOVERY_REQUIRED,
  PROCESS_FAILED,
  MCP_TOOL_NAME_COLLISION,
  ACCESS_DENIED,
  PROTOCOL_UNSUPPORTED,
  INVALID_FLAT_ARGUMENT,
  INVALID_JSON,
  INVALID_JSON_LITERAL,
  INPUT_PATH_CONFLICT,
  FLAT_INPUT_LIMIT_EXCEEDED,
  INPUT_LIMIT_EXCEEDED,
  INPUT_POLICY_VIOLATION,
  INPUT_CONFLICT,
  INPUT_FILE_NOT_FOUND,
  INPUT_FILE_READ_FAILED,
  INVALID_ARGUMENT,
  PACKAGE_ID_CONFLICT,
  PACKAGE_NOT_ALLOWED,
  INVALID_PACKAGE_ID,
  PATH_TRAVERSAL,
  AMBIGUOUS_STATE_KEY,
  RUN_NOT_FOUND,
  RUN_ALREADY_FINISHED,
  PROJECT_ROOT_NOT_FOUND,
  describeActionLoadFailure,
  createErrorEnvelope,
  resolveExecutionHint,
  renderExecutionFailure,
} from "./errors";

// 一次性工程命令执行工具
export { executeCommand } from "./process/command-executor";
export type {
  ExecuteCommandOptions,
  CommandExecutionResult,
} from "./process/command-executor";

// 跨调用受管进程租约表：宿主按已验明身份创建、续期、释放租约并接入空闲与换代保护
export { SessionLeaseRegistry, createSystemLeaseScheduler } from "./process/session-leases";
export type {
  LeaseCallIdentity,
  LeaseCallOptions,
  LeaseCaller,
  LeaseCleanupFailure,
  LeaseFilter,
  LeaseGenerationKey,
  LeaseOperation,
  LeasePackageSummary,
  LeaseRevocationReason,
  LeaseRunSettlement,
  LeaseScheduler,
  LeaseSnapshot,
  LeaseState,
  LeaseSummary,
  LeaseSuspension,
  LeaseUseHandle,
  SessionLeaseRegistryOptions,
} from "./process/session-leases";
export type {
  ProcessEndedEvent,
  ProcessManagerListeners,
  ProcessStopOptions,
  ProcessTerminationReason,
  RunDisposeOutcome,
} from "./process/process-manager";

// 敏感配置静态加密：公开密钥注入能力（提供器与密钥材料类型）；
// 加解密原语为内部实现，验证明文请通过真实存储读取
export type {
  ConfigEncryptionKey,
  ConfigKeyProvider,
} from "./security/config-cipher";
export { createConfigKeyProvider } from "./security/config-key";

// 服务受管视图、凭据与操作审计
export { openManagedAccess } from "./access/store";
export { parseDateRange, parseManagedView } from "./access/parse";
export type { ManagedAuditActor, ManagedAuditFilters, ManagedViewInput } from "./access/parse";
export type {
  IssuedManagedToken,
  ManagedAccessChange,
  ManagedAccessStore,
  ManagedAuditEntry,
  ManagedAuthentication,
  ManagedToken,
  ManagedView,
  OpenManagedAccessOptions,
} from "./access/store";
