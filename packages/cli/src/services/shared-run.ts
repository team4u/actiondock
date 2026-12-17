import { realpath } from "node:fs/promises";
import {
  ActionDockError,
  findProjectRoot,
  INVALID_ARGUMENT,
  loadProjectConfig,
  PACKAGE_ID_CONFLICT,
  PACKAGE_NOT_FOUND,
  PROTOCOL_UNSUPPORTED,
} from "@actiondock/core";
import { parseActionRef } from "@actiondock/core/graph";
import type { ProjectConfig } from "@actiondock/core/project";
import { getPackageSlug, listLinkedPackages } from "@actiondock/core/registry";
import {
  buildSharedExecutionTarget,
  readSharedExecutionCapability,
  SHARED_EXECUTION_CAPABILITY,
  type SharedExecutionTarget,
} from "@actiondock/core/server";
import { isUpstreamPackageId, type ErrorCode } from "@actiondock/core/upstream";
import { CLI_VERSION } from "../commands/index";
import {
  resolveSharedServer,
  type SharedServerConnection,
  type SharedServerMode,
} from "./shared-server";

export type { SharedServerConnection, SharedServerMode };

/**
 * 共享运行辅助：把 CLI 的 `--shared` 目标解析收敛到统一共享服务入口
 * （`services/shared-server.ts`），并在此之上补齐运行命令专属的来源身份与能力判定。
 *
 * 本模块不启动、不对齐、不验活实例：这些只由统一入口完成。
 */

/** 已登记包的来源身份：清单经 `loadProjectConfig` 读取，真实根路径按 `realpath` 规范化。 */
export interface SharedPackageIdentity {
  packageId: string;
  realPath: string;
  manifest: ProjectConfig;
}

/** 组装随业务请求提交的共享执行目标；摘要与版本由核心包单一实现求值。 */
export function toSharedExecutionTarget(
  identity: SharedPackageIdentity,
  connection: SharedServerConnection
): SharedExecutionTarget {
  return buildSharedExecutionTarget({
    instanceId: connection.record.instanceId,
    manifest: identity.manifest,
    realPath: identity.realPath,
  });
}

function controlDetails(extra: Record<string, unknown>): Record<string, unknown> {
  return { phase: "control", ...extra };
}

/** 仅连接模式的缺实例提示：持久化历史仍可按本地 Profile 读取，取消只能发给在线实例。 */
const OFFLINE_INSTANCE_HINT =
  "Persisted run records of a registered package on the default data directory can still be read with " +
  "'ad runs show <runId> --profile local -P <package-id>'; cancellation must be sent to the online instance holding the run.";

/**
 * 解析显式共享目标：`ensure` 允许版本对齐与冷启动（仅 `ad run --shared`），
 * `connect` 只连接已有实例（`ad runs * --shared`，不启动、不升级、不重发）。
 *
 * 统一入口保证：记录损坏、进程存活但无法确认、实例不符或禁止复用一律拒绝并保留诊断；
 * 排空时在剩余预算内等待替换实例；冷启动由子进程登记且只携带宿主运行所需环境。
 */
export async function resolveSharedRunTarget(args: {
  mode: Exclude<SharedServerMode, "probe">;
  customHome?: string;
  signal?: AbortSignal;
  /** 所有等待共用的截止时间（epoch 毫秒） */
  deadline?: number;
  onNotice?: (message: string) => void;
}): Promise<SharedServerConnection> {
  try {
    return await resolveSharedServer({
      mode: args.mode,
      customHome: args.customHome,
      signal: args.signal,
      deadline: args.deadline,
      // 共享业务请求只放行具备完整目标校验能力的实例，缺失时在发送前拒绝
      requireSharedExecution: true,
      onNotice: args.onNotice,
    });
  } catch (err) {
    const failure = err as { code?: string; details?: { reason?: string; version?: unknown }; hint?: string };
    const reason = failure?.details?.reason;
    // 实例已是当前安装版本仍缺能力：重启无济于事，只能升级安装；旧版本实例才引导切换
    if (failure?.code === PROTOCOL_UNSUPPORTED && reason === "capability_missing" && failure.details?.version === CLI_VERSION) {
      throw new ActionDockError(
        PROTOCOL_UNSUPPORTED,
        (err as ActionDockError).message,
        (err as ActionDockError).details,
        undefined,
        "The installed CLI does not publish shared execution for its shared service. Upgrade ActionDock."
      );
    }
    if (args.mode === "connect" && (reason === "absent" || reason === "dead")) {
      const original = err as ActionDockError;
      throw new ActionDockError(
        original.code,
        original.message,
        original.details,
        undefined,
        `${original.hint || "This command only connects to an existing instance."} ${OFFLINE_INSTANCE_HINT}`
      );
    }
    throw err;
  }
}

/**
 * 协议首版只支持确切的能力等级 1；缺失由统一入口在业务请求前拒绝，
 * 未知等级在无兼容声明时同样拒绝，不以版本大小推断协议支持。
 */
export function assertSharedExecutionCapability(connection: SharedServerConnection): void {
  const { record, health } = connection;
  const level = readSharedExecutionCapability(health);
  if (level === SHARED_EXECUTION_CAPABILITY) {
    return;
  }
  const version = typeof health.version === "string" ? health.version : "unknown version";
  // 实例已是当前安装版本仍缺能力：重启无济于事，只能升级安装；旧版本实例才引导切换
  const hint = version === CLI_VERSION
    ? "The installed CLI does not publish shared execution for its shared service. Upgrade ActionDock."
    : `Upgrade ActionDock and switch the instance with 'ad serve restart ${record.name}', or stop it and start it again with the installed CLI.`;
  throw new ActionDockError(
    PROTOCOL_UNSUPPORTED,
    `Shared instance '${record.name}' (${version}) does not support verified shared execution (capabilities.sharedExecution must be ${SHARED_EXECUTION_CAPABILITY}, received ${level ?? "none"}). No action was submitted.`,
    controlDetails({ name: record.name, instanceId: record.instanceId, reason: "capability_missing" }),
    undefined,
    hint
  );
}

/**
 * 把短引用解析为当前用户环境下已登记的唯一包，并求值共享执行身份。
 *
 * 只读取注册表与清单元数据，不走当前工程的依赖恢复与安装；当前工程与已登记包同 ID
 * 不同源时报告 `PACKAGE_ID_CONFLICT`；短名命中多个包时要求完整 ID。
 */
export async function resolveSharedPackageIdentity(args: {
  ref: string;
  customHome?: string;
}): Promise<SharedPackageIdentity> {
  let packageId: string | undefined;
  try {
    packageId = parseActionRef(args.ref).packageId;
  } catch (err) {
    throw err instanceof ActionDockError ? err : new ActionDockError(INVALID_ARGUMENT, String(err));
  }
  if (!packageId) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      `Action reference '${args.ref}' must name its package for shared execution: use '<packageId>/<actionId>' or '-P <package-id>'.`
    );
  }
  if (isUpstreamPackageId(packageId)) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      `Upstream MCP package '${packageId}' is not a registered source package. Run it without --shared.`
    );
  }

  const registered = listLinkedPackages(args.customHome);
  const exact = registered.filter((entry) => entry.id === packageId);
  const candidates = exact.length > 0
    ? exact
    : registered.filter((entry) => getPackageSlug(entry.id) === packageId);
  if (candidates.length === 0) {
    throw new ActionDockError(
      PACKAGE_NOT_FOUND,
      `Package '${packageId}' is not registered in the current user environment. Shared execution accepts only registered source packages; paths and unregistered projects cannot be injected.`,
      controlDetails({ packageId }),
      undefined,
      "Run 'ad link <path>' to register the package, then retry."
    );
  }
  if (candidates.length > 1) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      `'${packageId}' matches several registered packages: ${candidates.map((entry) => entry.id).join(", ")}. Use the full package ID.`,
      controlDetails({ packageId })
    );
  }
  const entry = candidates[0];

  let realPath: string;
  try {
    realPath = await realpath(entry.path);
  } catch (err) {
    throw new ActionDockError(
      PACKAGE_NOT_FOUND,
      `Registered path of package '${entry.id}' is no longer readable: ${(err as Error).message}`,
      controlDetails({ packageId: entry.id }),
      undefined,
      "Run 'ad doctor' to inspect the registry, then 'ad unlink' and 'ad link' the package again."
    );
  }

  // 当前工程与已登记包同 ID 不同源时拒绝：共享调用只认已登记的唯一来源
  const currentRoot = findProjectRoot();
  if (currentRoot) {
    let current: ProjectConfig | undefined;
    try {
      current = loadProjectConfig(currentRoot);
    } catch {
      // 当前工程清单损坏时不参与来源比对，由已登记包继续解析
    }
    let sameSource = false;
    if (current?.id === entry.id) {
      try {
        sameSource = (await realpath(currentRoot)) === realPath;
      } catch {
        sameSource = false;
      }
    }
    if (current?.id === entry.id && !sameSource) {
      throw new ActionDockError(
        PACKAGE_ID_CONFLICT,
        `PACKAGE_ID_CONFLICT: Package ID '${entry.id}' is declared by the registered source '${entry.path}' and by the current project '${currentRoot}'. Shared execution only accepts the registered source.`,
        controlDetails({
          packageId: entry.id,
          existingPath: entry.path,
          incomingPath: currentRoot,
          incomingIsCurrentProject: true,
        }),
        undefined,
        "Run the command from the registered directory, or unlink one source with 'ad unlink <path>' before linking the other."
      );
    }
  }

  let manifest: ProjectConfig;
  try {
    manifest = loadProjectConfig(realPath);
  } catch (err) {
    throw new ActionDockError(
      ((err as { code?: string })?.code ?? "MANIFEST_INVALID") as ErrorCode,
      `Cannot read the manifest of registered package '${entry.id}': ${(err as Error).message}`,
      controlDetails({ packageId: entry.id })
    );
  }

  return { packageId: manifest.id, realPath, manifest };
}
