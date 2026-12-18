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

/**
 * 按已解析清单中的会话角色核对 `--session`：use/close 必须带会话引用，open 与未声明角色的动作
 * 不得携带。只在本地清单可读时提前报告，避免先启动实例再失败；动态解析的未声明动作交由宿主最终校验。
 */
export function assertSessionRoleCompatible(args: {
  manifest: ProjectConfig;
  actionId: string;
  sessionId: string | undefined;
}): void {
  const entry = args.manifest.actions?.[args.actionId];
  const role = entry && typeof entry === "object" ? entry.session : undefined;
  if (role === undefined) {
    return;
  }
  const ref = `${args.manifest.id}/${args.actionId}`;
  if ((role === "use" || role === "close") && !args.sessionId) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      `Action '${ref}' continues an existing session (session: ${role}) and requires --session <id>. Pass the session ID returned by the package's open action.`,
      controlDetails({ packageId: args.manifest.id, actionId: args.actionId, sessionRole: role }),
      undefined,
      "Run the open action first and pass its sessionId with --session; sessions are never resumed implicitly."
    );
  }
  if (role === "open" && args.sessionId) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      `Action '${ref}' creates a session (session: open) and cannot be called with --session.`,
      controlDetails({ packageId: args.manifest.id, actionId: args.actionId, sessionRole: role }),
      undefined,
      "Run the open action without --session and keep the sessionId it returns for later use and close calls."
    );
  }
}

/** 仅连接模式的缺实例提示：持久化历史仍可按本地 Profile 读取，取消只能发给在线实例。 */
const OFFLINE_INSTANCE_HINT =
  "Persisted run records of a registered package on the default data directory can still be read with " +
  "'ad runs show <runId> --profile local -P <package-id>'; cancellation must be sent to the online instance holding the run.";

/** 会话续用的缺实例提示：会话不跨实例重启或替换存活，只能重新打开，没有可反查的持久化记录。 */
const OFFLINE_SESSION_HINT =
  "Session continuation requires the online instance that holds the session; sessions do not survive an instance restart or replacement. " +
  "Start the instance (for example 'ad serve --shared') and open a new session before continuing.";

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
  /** 续用会话时缺席提示改为重新打开会话，不引导反查持久化运行记录 */
  sessionId?: string;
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
    const failure = err as { details?: { reason?: string } };
    const reason = failure?.details?.reason;
    if (args.mode === "connect" && (reason === "absent" || reason === "dead")) {
      const original = err as ActionDockError;
      throw new ActionDockError(
        original.code,
        original.message,
        original.details,
        undefined,
        `${original.hint || "This command only connects to an existing instance."} ${args.sessionId ? OFFLINE_SESSION_HINT : OFFLINE_INSTANCE_HINT}`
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
  // 统一入口已处理能力缺失的指引；这里只剩未知等级，按原运行配置停启到默认数据目录或升级后切换
  throw new ActionDockError(
    PROTOCOL_UNSUPPORTED,
    `Shared instance '${record.name}' (${version}) does not support verified shared execution (capabilities.sharedExecution must be ${SHARED_EXECUTION_CAPABILITY}, received ${level ?? "none"}). No action was submitted.`,
    controlDetails({ name: record.name, instanceId: record.instanceId, reason: "capability_unsupported" }),
    undefined,
    `Upgrade ActionDock and switch the instance with 'ad serve restart ${record.name}', or stop it with 'ad serve stop ${record.name}' and let it start again with the installed CLI and the default data directory.`
  );
}

/** 判断引用中的包片段是否形如文件系统路径（共享执行只接受已登记的包 ID）。 */
function looksLikePath(packageId: string): boolean {
  return packageId.startsWith(".") || packageId.startsWith("/") || packageId.startsWith("~") ||
    packageId.includes("\\") || packageId.split("/").some((segment) => segment === "..");
}

/**
 * 解析共享执行身份：以当前用户环境下已登记的唯一包为来源，核对真实路径与清单。
 *
 * - 未给 `sourceRoot` 时按引用在注册表中查找唯一包（短名多候选要求完整 ID）；
 * - 给定 `sourceRoot`（显式共享调用或清单策略路由已解析的本地来源）时，来源必须是
 *   已登记包本身：未登记提示 `ad link`，与已登记来源同 ID 异源返回 `PACKAGE_ID_CONFLICT`。
 * - 只读取注册表与清单元数据，不走当前工程的依赖恢复与安装。
 */
export async function resolveSharedPackageIdentity(args: {
  ref: string;
  customHome?: string;
  /** 调用方已解析的本地来源根目录（当前工程或已登记条目） */
  sourceRoot?: string;
}): Promise<SharedPackageIdentity> {
  let packageId: string | undefined;
  let refError: unknown;
  try {
    packageId = parseActionRef(args.ref).packageId;
  } catch (err) {
    refError = err;
  }
  if (refError !== undefined && !args.sourceRoot) {
    throw refError instanceof ActionDockError ? refError : new ActionDockError(INVALID_ARGUMENT, String(refError));
  }
  if (!packageId && !args.sourceRoot) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      `Action reference '${args.ref}' must name its package for shared execution: use '<packageId>/<actionId>' or '-P <package-id>'.`
    );
  }
  if (packageId && isUpstreamPackageId(packageId)) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      `Upstream MCP package '${packageId}' is not a registered source package. Run it without --shared.`
    );
  }

  let sourceRoot: string;
  if (args.sourceRoot) {
    sourceRoot = args.sourceRoot;
  } else {
    const registered = listLinkedPackages(args.customHome);
    const exact = registered.filter((entry) => entry.id === packageId);
    const candidates = exact.length > 0
      ? exact
      : registered.filter((entry) => getPackageSlug(entry.id) === packageId);
    if (candidates.length === 0) {
      const pathHint = looksLikePath(packageId!)
        ? ` '${packageId}' looks like a filesystem path; register it with 'ad link <path>' and reference its package ID.`
        : "";
      throw new ActionDockError(
        PACKAGE_NOT_FOUND,
        `Package '${packageId}' is not registered in the current user environment. Shared execution accepts only registered source packages; paths and unregistered projects cannot be injected.${pathHint}`,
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
    sourceRoot = candidates[0].path;
  }

  let realPath: string;
  try {
    realPath = await realpath(sourceRoot);
  } catch (err) {
    throw new ActionDockError(
      PACKAGE_NOT_FOUND,
      `Source path of package '${packageId ?? args.ref}' is no longer readable: ${(err as Error).message}`,
      controlDetails({ packageId }),
      undefined,
      "Run 'ad doctor' to inspect the registry, then 'ad unlink' and 'ad link' the package again."
    );
  }

  let manifest: ProjectConfig;
  try {
    manifest = loadProjectConfig(realPath);
  } catch (err) {
    throw new ActionDockError(
      ((err as { code?: string })?.code ?? "MANIFEST_INVALID") as ErrorCode,
      `Cannot read the manifest of package '${packageId ?? args.ref}' at the registered source: ${(err as Error).message}`,
      controlDetails({ packageId })
    );
  }
  const resolvedId = manifest.id;

  // 当前工程与来源同 ID 不同源时拒绝：共享调用只认已登记的唯一来源
  const currentRoot = findProjectRoot();
  if (currentRoot) {
    let current: ProjectConfig | undefined;
    try {
      current = loadProjectConfig(currentRoot);
    } catch {
      // 当前工程清单损坏时不参与来源比对，由已登记包继续解析
    }
    let sameSource = false;
    let currentRealPath: string | undefined;
    if (current?.id === resolvedId) {
      try {
        // 诊断字段与来源比对统一用规范真实路径，避免短名别名与长名并列出现
        currentRealPath = await realpath(currentRoot);
        sameSource = currentRealPath === realPath;
      } catch {
        sameSource = false;
      }
    }
    if (current?.id === resolvedId && !sameSource) {
      throw new ActionDockError(
        PACKAGE_ID_CONFLICT,
        `PACKAGE_ID_CONFLICT: Package ID '${resolvedId}' is declared by two different sources: '${realPath}' and the current project '${currentRealPath ?? currentRoot}'. Shared execution only accepts the registered source.`,
        controlDetails({
          packageId: resolvedId,
          existingPath: realPath,
          incomingPath: currentRealPath ?? currentRoot,
          incomingIsCurrentProject: true,
        }),
        undefined,
        "Run the command from the registered directory, or unlink one source with 'ad unlink <path>' before linking the other."
      );
    }
  }

  // 来源必须是已登记包：未登记不自动登记，同 ID 异源拒绝
  const registered = listLinkedPackages(args.customHome);
  const entry = registered.find((item) => item.id === resolvedId);
  if (!entry) {
    throw new ActionDockError(
      PACKAGE_NOT_FOUND,
      `Package '${resolvedId}' is not registered in the current user environment. Shared execution accepts only registered source packages; the current directory is never registered implicitly.`,
      controlDetails({ packageId: resolvedId }),
      undefined,
      "Run 'ad link <path>' to register the package, then retry."
    );
  }
  let registeredPath: string;
  try {
    registeredPath = await realpath(entry.path);
  } catch {
    registeredPath = entry.path;
  }
  if (registeredPath !== realPath) {
    throw new ActionDockError(
      PACKAGE_ID_CONFLICT,
      `PACKAGE_ID_CONFLICT: Package ID '${resolvedId}' is registered from '${entry.path}' but the requested source is '${realPath}'. Shared execution only accepts the registered source.`,
      controlDetails({
        packageId: resolvedId,
        existingPath: entry.path,
        incomingPath: realPath,
      }),
      undefined,
      "Run the command from the registered directory, or unlink one source with 'ad unlink <path>' before linking the other."
    );
  }

  return { packageId: resolvedId, realPath, manifest };
}
