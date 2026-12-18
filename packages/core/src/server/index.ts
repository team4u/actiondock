export * from "./types";
export {
  matchesManagedAccess,
  matchesManagedPrincipal,
  sameManagedAccess,
  type ManagedAccessIdentity,
  type ManagedAccessFilter,
} from "../runtime/managed-identity";
export * from "./security";
export * from "./policy";
export * from "./body";
export * from "./routes";
export * from "./server";
export * from "./mcp-endpoint";
export { ManagedAccessStreams } from "./managed-streams";
export * from "./http-server";
export * from "./registry";
export {
  SHARED_EXECUTION_CAPABILITY,
  SHARED_EXECUTION_CAPABILITY_KEY,
  buildSharedExecutionTarget,
  computeSourceDigest,
  parseSharedExecutionTarget,
  readSharedExecutionCapability,
  resolveManifestVersion,
} from "../service/shared-target";
export type { SharedExecutionTarget } from "../service/types";
export {
  parseSessionId,
  readSessionLeaseCapability,
  SESSION_ID_MAX_LENGTH,
  SESSION_LEASE_CAPABILITY,
  SESSION_LEASE_CAPABILITY_KEY,
} from "../service/session-lease";
export * from "../host/packages-reloader";
export * from "../execution/worker-executor";
// 宿主共享的受管进程管理器与租约表：平台工厂单一来源，不直接公开底层驱动
export { createNodeProcessManager, type NodeProcessManagerOptions } from "../platform/node";
export {
  SessionLeaseRegistry,
  createSystemLeaseScheduler,
  type LeaseCallIdentity,
  type LeaseCallOptions,
  type LeaseCaller,
  type LeaseCleanupFailure,
  type LeaseFilter,
  type LeaseGenerationKey,
  type LeaseOperation,
  type LeasePackageSummary,
  type LeaseRevocationReason,
  type LeaseRunSettlement,
  type LeaseScheduler,
  type LeaseSnapshot,
  type LeaseState,
  type LeaseSummary,
  type LeaseSuspension,
  type LeaseUseHandle,
  type LeaseUsePreview,
  type SessionLeaseRegistryOptions,
} from "../process/session-leases";
export { serveParentIpc } from "../ipc/host";
export { IpcActionDockService } from "../ipc/service";
export type { IpcServiceOptions } from "../ipc/types";
export { parseSemVer } from "../utils/semver";
export { parseDuration } from "../utils";
export { applyTransportOptions } from "../client/transport";
export { getInsecureDispatcher } from "../client/dispatcher";

// 宿主容器与服务实现
export type {
  ActionDockHost,
  ActionDockHostOptions,
} from "../host/types";
export {
  createActionDockHost,
  DefaultActionDockHost,
} from "../host/host";
export {
  RemoteActionDockService,
} from "../service/remote";

// 独立进程分发器与退出控制
export {
  ExitCode,
  StandaloneDispatcher,
  type StandaloneDispatcherOptions,
  type InvocationControl,
  runStandaloneProcess,
} from "../runtime/standalone";

