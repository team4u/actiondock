import {
  connectActionDock,
  createActionDock,
  createNodePlatform,
  findProjectRoot,
  type ActionDockService,
  type LocalPackagePreparer,
} from "@actiondock/core";
import {
  resolvePackageRoot,
} from "@actiondock/core/registry";
import {
  resolveTarget,
  type ResolvedTarget,
} from "@actiondock/core/profile";
import type { ServerRegistryRecord } from "@actiondock/core/server";
import {
  resolveSharedRunTarget,
  type SharedServerConnection,
  type SharedServerMode,
} from "../services/shared-run";
import {
  getUpstreamEntry,
  isUpstreamPackageId,
  parseUpstreamNameFromPackageId,
  type ResolvedUpstreamEntry,
  type UpstreamMcpConnector,
} from "@actiondock/core/upstream";
import type { Command } from "commander";
import { ArgumentError } from "../errors";
import type { CliContext } from "../types";
import { remoteTargetSuffix } from "./utils";

/**
 * 统一为 Commander 命令节点挂载目标环境解析相关选项（单一事实源）。
 * 包括：-p/--profile, -s/--server, -t/--token, -k/--insecure, --allow-insecure-http。
 *
 * @param command 目标 Commander 命令节点
 * @returns 挂载选项后的命令节点
 */
export function applyTargetOptions(command: Command): Command {
  return command
    .option("-p, --profile <name>", "Query or execute against a specific profile")
    .option("-s, --server <url>", "Remote server URL")
    .option("-t, --token <token>", "Auth token for remote server")
    .option("-k, --insecure", "Allow insecure server connections (skip TLS certificate validation)")
    .option("--allow-insecure-http", "Allow sending auth token over unencrypted HTTP to non-loopback hosts");
}

/**
 * 目标解析与 Service 创建所需的统一选项视图。
 * 与既有命令内联解析逻辑保持逐字段一致，作为唯一事实源供各命令复用。
 */
export interface TargetResolutionOptions {
  /** 显式指定的包标识或路径（对应 -P, --package） */
  package?: string;
  /** 远端 Profile 名称（对应 -p, --profile） */
  profile?: string;
  /** 远端服务地址（对应 -s, --server） */
  server?: string;
  /** 远端鉴权 Token（对应 -t, --token） */
  token?: string;
  /** 自定义数据目录（对应 --data-dir） */
  dataDir?: string;
  /** 是否跳过 TLS 证书合法性校验（对应 -k, --insecure） */
  insecure?: boolean;
  /** 是否允许向非回环地址发送明文 HTTP 请求（对应 --allow-insecure-http） */
  allowInsecureHttp?: boolean;
  /** 是否允许自动安装依赖（对应 --no-install 反向开关） */
  install?: boolean;
  /**
   * 显式选择当前用户环境的本机共享实例 `local-shared`（对应 --shared）。
   * 与 --profile、--server、远端凭据与传输选项、--data-dir 互斥，并优先于目标地址
   * 环境变量与当前默认 Profile；发现实例后只使用其注册凭据。
   */
  shared?: boolean;
}

/**
 * 目标拓扑解析单一入口：从命令选项视图解析远端/本地目标拓扑信息。
 *
 * 收拢全部解析字段（profile/server/token/insecure/allowInsecureHttp），
 * 消除命令间逐字段内联复制导致的漂移（如漏传 allowInsecureHttp）。
 *
 * @param options 命令选项视图（支持直接传入 Commander 解析后的 options 对象）
 * @param context CLI 上下文
 * @returns 解析后的目标拓扑信息（仅信息解析，不创建 Service 实例）
 */
export function resolveTargetFromOptions(
  options: TargetResolutionOptions,
  context?: CliContext
): ResolvedTarget {
  return resolveTarget(
    {
      profile: options.profile,
      server: options.server,
      token: options.token,
      insecure: options.insecure,
      allowInsecureHttp: options.allowInsecureHttp,
    },
    context?.customHome
  );
}

/**
 * 显式共享目标：以远端拓扑连接本机共享实例 `local-shared`，附带非敏感的实例身份。
 * 执行、渲染、错误引导与追踪示例都必须复用同一份已解析目标，不再二次读取默认 Profile。
 */
export interface ResolvedSharedTarget extends ResolvedTarget {
  type: "remote";
  serverUrl: string;
  token: string;
  shared: {
    name: string;
    instanceId: string;
    version: string;
    health: Record<string, unknown>;
    record: ServerRegistryRecord;
    /** 是否由本次命令冷启动（false 表示复用了已有实例） */
    started: boolean;
    /** 是否经本次命令完成版本对齐并切换到替换实例 */
    aligned: boolean;
  };
}

export function isSharedResolvedTarget(resolved: ResolvedTarget): resolved is ResolvedSharedTarget {
  return resolved.type === "remote" && typeof (resolved as ResolvedSharedTarget).shared === "object" &&
    (resolved as ResolvedSharedTarget).shared !== null;
}

/** 目标标题后缀的共享感知版本：共享实例不暴露动态地址与令牌。 */
export function resolvedTargetSuffix(resolved: ResolvedTarget): string {
  return isSharedResolvedTarget(resolved)
    ? `on shared instance '${resolved.shared.name}'`
    : remoteTargetSuffix(resolved);
}

/**
 * 校验共享目标与其他显式目标、传输选项的互斥（只看显式选项，环境变量由共享目标覆盖）。
 *
 * 显式 `--shared` 与清单策略隐式选中共享实例同口径：远端凭据与传输选项不能与只使用
 * 注册凭据的共享调用混用，任何冲突都在启动服务、安装依赖与发送业务请求之前拒绝。
 *
 * @param selection 冲突措辞：显式 --shared 或策略隐式选中
 */
export function assertSharedCredentialOptions(
  options: TargetResolutionOptions,
  selection: "explicit" | "implicit"
): void {
  const conflicts: string[] = [];
  if (selection === "explicit") {
    if (hasText(options.profile)) conflicts.push("--profile");
    if (hasText(options.server)) conflicts.push("--server");
  }
  if (hasText(options.token)) conflicts.push("--token");
  if (options.insecure === true) conflicts.push("--insecure");
  if (options.allowInsecureHttp === true) conflicts.push("--allow-insecure-http");
  if (conflicts.length === 0) {
    return;
  }
  if (selection === "explicit") {
    throw new ArgumentError(
      `Conflicting options: --shared cannot be combined with ${conflicts.join(", ")}. ` +
        "Explicit --shared overrides target environment variables and the current default profile, and uses only the registered credentials of the shared instance.",
      undefined,
      "INVALID_ARGUMENT",
      "Drop --shared to target the explicit profile or server, or drop the conflicting options to use the shared instance."
    );
  }
  throw new ArgumentError(
    `Conflicting options: ${conflicts.join(", ")} cannot be combined with the shared instance selected by the action's execution policy. ` +
      "Shared calls override target environment variables and the current default profile, and use only the registered credentials of the shared instance.",
    undefined,
    "INVALID_ARGUMENT",
    "Drop the conflicting options to use the registered credentials of the shared instance, or select a target explicitly with --profile or --server."
  );
}

/**
 * 校验 `--shared` 与其他目标选项的互斥关系（只看显式选项，环境变量由 --shared 覆盖）。
 * 任何冲突都在启动服务、安装依赖与发送业务请求之前拒绝。
 */
export function assertSharedTargetOptions(
  options: TargetResolutionOptions,
  context?: CliContext
): void {
  if (!options.shared) {
    return;
  }
  assertSharedCredentialOptions(options, "explicit");
  if (hasText(options.dataDir) || hasText(context?.dataDir)) {
    throw new ArgumentError(
      "Conflicting options: --shared cannot be combined with a custom --data-dir. " +
        "Shared execution only reuses the default instance of the current user environment, and a custom data directory requires an independent service.",
      undefined,
      "INVALID_ARGUMENT",
      "Start an independent server with 'ad serve --data-dir <path>' and select it with --profile <name> or --server <url>."
    );
  }
}

function hasText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** 由统一入口的连接结果构造共享目标（远端拓扑，附带非敏感实例身份）。 */
export function toResolvedSharedTarget(connection: SharedServerConnection): ResolvedSharedTarget {
  const { record, health } = connection;
  return {
    type: "remote",
    serverUrl: record.url,
    token: record.token,
    shared: {
      name: record.name,
      instanceId: record.instanceId,
      version: typeof health.version === "string" ? health.version : "",
      health,
      record,
      started: !connection.reused,
      aligned: connection.aligned,
    },
  };
}

/**
 * 解析显式共享目标：`ensure` 模式允许版本对齐与冷启动（仅 `ad run --shared`），
 * `connect` 模式只连接已有实例（`ad runs * --shared`，不启动、不升级、不重发）。
 * 解析失败一律是控制阶段诊断，业务请求尚未派发。
 */
export async function resolveSharedTargetFromOptions(
  options: TargetResolutionOptions,
  context: CliContext | undefined,
  mode: Exclude<SharedServerMode, "probe">,
  args: { signal?: AbortSignal; deadline?: number; onNotice?: (message: string) => void; sessionId?: string } = {}
): Promise<ResolvedSharedTarget> {
  assertSharedTargetOptions(options, context);
  const connection = await resolveSharedRunTarget({
    mode,
    customHome: context?.customHome,
    signal: args.signal,
    deadline: args.deadline,
    onNotice: args.onNotice,
    sessionId: args.sessionId,
  });
  return toResolvedSharedTarget(connection);
}

/**
 * 高阶服务执行辅助：统一封装「目标解析 → Service 创建 → 业务回调 → try/finally close」样板。
 *
 * 回调获得创建好的 service 与解析后的目标拓扑信息；无论回调成功或抛出，
 * 都保证 service 资源被正确释放，业务异常原样透传。
 *
 * 默认旁观打开：内部创建的本地 Host 以非收割模式打开存储（显式指定 recoverOrphans: false），
 * 供 ad state / ad runs / ad config 等查询命令与运行中的 serve 进程并发访问同一库；
 * 需要持有者语义的执行命令通过 localOptions.ownDataDir 显式声明启用收割。
 *
 * @param options 命令选项视图（profile/server/token/package/dataDir/insecure/allowInsecureHttp）
 * @param context CLI 上下文
 * @param fn 业务回调（service 为已创建的服务端口实例，resolved 为拓扑解析结果）
 * @param localOptions 本地分支附加选项（如 scanLinkedPackages）与 localRoot 回退策略
 */
export async function withService(
  options: TargetResolutionOptions,
  context: CliContext | undefined,
  fn: (service: ActionDockService, resolved: ResolvedTarget) => Promise<void>,
  localOptions?: {
    /** 本地工程根目录（支持惰性工厂，仅在 local 分支求值）；未提供时按 findProjectRoot 回退 */
    localRoot?: string | (() => string | undefined);
    /** 是否扫描全局链接包（对应 scanLinkedPackages） */
    scanLinkedPackages?: boolean;
    /**
     * 是否以数据目录持有者身份打开本地 Host：true 时 App 存储打开阶段收割遗留孤儿运行。
     * 执行类命令（ad run）应置 true；查询类命令（state/runs/config/list/describe）
     * 保持缺省 false，避免误收割并发 serve 进程的在途运行记录。
     */
    ownDataDir?: boolean;
    /**
     * 是否显式指定孤儿运行收割策略；缺省依据 ownDataDir 决策（仅 ownDataDir 为 true 时启用收割，查询旁观模式显式关闭）
     */
    recoverOrphans?: boolean;
    /**
     * 是否强制要求远端目标：true 时 local 分支直接抛 ArgumentError（如 ad runs cancel），
     * 替代原 withRemoteService 的专用实现。
     */
    requireRemote?: boolean;
    /** 是否允许执行依赖安装（包括事务恢复与按需首装） */
    allowInstall?: boolean;
    /** 本地包按需准备拦截器（仅 local 分支使用，首次 import 前按需触发） */
    prepareLocalPackage?: LocalPackagePreparer;
    /** 可选外部 MCP 上游连接器（用于本地 ad run 在进程内或顺路复用共享池执行 mcp.*） */
    upstreamConnector?: UpstreamMcpConnector;
    /** 是否从静态快照加载已启用的外部 MCP 上游虚拟包（本地分支默认 true，零网络零子进程） */
    loadUpstreams?: boolean;
    /**
     * 调用方在业务副作用之前已解析好的目标（显式 --shared 路径）。
     * 传入后不再读取默认 Profile，保证执行位置与目标解析结果一致。
     */
    resolvedTarget?: ResolvedTarget;
    /** 连接共享实例时附带的取消信号与截止时间（如命令总预算）；仅 --shared 且未传 resolvedTarget 时使用 */
    sharedSignal?: AbortSignal;
    sharedDeadline?: number;
  }
): Promise<void> {
  const resolved = localOptions?.resolvedTarget
    ?? (options.shared
      ? await resolveSharedTargetFromOptions(options, context, "connect", {
          signal: localOptions?.sharedSignal ?? context?.control?.signal,
          deadline: localOptions?.sharedDeadline,
        })
      : resolveTargetFromOptions(options, context));

  if (localOptions?.requireRemote && resolved.type === "local") {
    throw new ArgumentError(
      "'ad runs cancel' is only supported for remote execution targets. Use --profile <name> or --server <url>."
    );
  }

  // localRoot 仅在 local 分支求值，避免远端模式下触发包寻址副作用
  const localRoot =
    resolved.type === "local"
      ? (typeof localOptions?.localRoot === "function" ? localOptions.localRoot() : localOptions?.localRoot) ??
        findProjectRoot() ??
        undefined
      : undefined;

  const recoverOrphans =
    localOptions?.recoverOrphans ?? (localOptions?.ownDataDir === true);

  const service =
    resolved.type === "remote"
      ? await connectActionDock({
          serverUrl: resolved.serverUrl!,
          token: resolved.token,
          insecure: resolved.insecure,
          allowInsecureHttp: resolved.allowInsecureHttp ?? options.allowInsecureHttp,
        })
      : await createActionDock({
          type: "local",
          projectRoot: localRoot,
          customHome: context?.customHome,
          dataDir: options.dataDir || context?.dataDir,
          platform: createNodePlatform({
            customHome: context?.customHome,
            dataDir: options.dataDir || context?.dataDir,
          }),
          ...(localOptions?.scanLinkedPackages !== undefined
            ? { scanLinkedPackages: localOptions.scanLinkedPackages }
            : undefined),
          recoverOrphans,
          allowInstall: localOptions?.allowInstall,
          ...(localOptions?.prepareLocalPackage !== undefined
            ? { prepareLocalPackage: localOptions.prepareLocalPackage }
            : undefined),
          hostOptions: {
            loadUpstreams: localOptions?.loadUpstreams ?? true,
            ...(localOptions?.upstreamConnector
              ? { upstreamConnector: localOptions.upstreamConnector }
              : undefined),
          },
        });

  try {
    await fn(service, resolved);
  } finally {
    await service.close();
  }
}

/**
 * 目标包根目录解析（含 -P 显式寻址与当前工程回退）。
 * 供命令在创建 Target 前统一完成包寻址，返回 null 表示当前目录无工程或目标非磁盘包。
 */
export function resolveLocalPackageRoot(pkgId?: string, customHome?: string): string | null {
  return resolvePackageRoot(pkgId, undefined, customHome);
}

/**
 * 解析外部 MCP 上游虚拟包条目（形如 `mcp.<name>`）。
 * 非上游包标识或未登记时返回 undefined（不触发任何网络或子进程操作）。
 */
export function resolveUpstreamPackageEntry(
  pkgId?: string,
  customHome?: string
): ResolvedUpstreamEntry | undefined {
  if (!pkgId || !isUpstreamPackageId(pkgId)) {
    return undefined;
  }
  const upstreamName = parseUpstreamNameFromPackageId(pkgId);
  if (!upstreamName) {
    return undefined;
  }
  return getUpstreamEntry(upstreamName, customHome);
}
