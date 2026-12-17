import { spawn } from "node:child_process";
import { realpath } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import {
  ActionDockError,
  CAPABILITY_UNAVAILABLE,
  findProjectRoot,
  INVALID_ARGUMENT,
  loadProjectConfig,
  PACKAGE_ID_CONFLICT,
  PACKAGE_NOT_FOUND,
  SERVER_ERROR,
  toSnakeUpperCase,
  UNAUTHORIZED,
} from "@actiondock/core";
import { parseActionRef } from "@actiondock/core/graph";
import type { ProjectConfig } from "@actiondock/core/project";
import { listProfiles } from "@actiondock/core/profile";
import { getPackageSlug, listLinkedPackages } from "@actiondock/core/registry";
import { isUpstreamPackageId, SERVICE_CLOSED, type ErrorCode } from "@actiondock/core/upstream";
import {
  acquireServerStartupLock,
  buildSharedExecutionTarget,
  discoverReusableServer,
  isLoopbackHost,
  LOCAL_SHARED_SERVER_NAME,
  readServerRecord,
  removeServerRecord,
  resolveServerLogPath,
  SHARED_EXECUTION_CAPABILITY,
  type ServerLivenessResult,
  type ServerRegistryRecord,
  type SharedExecutionTarget,
} from "@actiondock/core/server";
import { CLI_VERSION } from "../commands/index";
import { alignSharedServer, resolveCliEntrypoint } from "./server-restart";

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

/** 一次共享服务连接结果：存活记录、健康体与是否由本次调用冷启动。 */
export interface SharedServerConnection {
  record: ServerRegistryRecord;
  health: Record<string, unknown>;
  started: boolean;
}

/** 共享目标解析模式：`ensure` 允许对齐与冷启动，`probe` 只连接已有实例。 */
export type SharedTargetMode = "ensure" | "probe";

const STARTUP_TIMEOUT_MS = 30_000;
const STARTUP_POLL_MS = 100;

/** 核心错误码 `PROTOCOL_UNSUPPORTED` 尚未从公共入口导出，按同一字面值引用。 */
const PROTOCOL_UNSUPPORTED = "PROTOCOL_UNSUPPORTED" as ErrorCode;

type DeadServer = Exclude<ServerLivenessResult, { alive: true }>;

function controlDetails(extra: Record<string, unknown>): Record<string, unknown> {
  return { phase: "control", ...extra };
}

/**
 * 把验活失败翻译成可区分的诊断：只有业务请求派发前的控制阶段失败，
 * 因此一律不引导用户反查业务任务。
 */
function sharedServerUnavailable(live: DeadServer, mode: SharedTargetMode): ActionDockError {
  const name = live.record?.name ?? LOCAL_SHARED_SERVER_NAME;
  const base = { name, ...(live.record ? { instanceId: live.record.instanceId } : {}) };
  if (mode === "probe") {
    const cause = live.reason === "pid_dead"
      ? `process ${live.record!.pid} is not alive`
      : live.reason === "not_found"
        ? "no registry record"
        : live.reason === "not_reusable"
          ? "the registered instance is marked reusable=false"
          : live.detail ?? live.reason;
    return new ActionDockError(
      SERVICE_CLOSED,
      `Shared instance '${name}' is not available (${cause}). Commands with --shared only connect to an existing instance and never start or upgrade one.`,
      controlDetails(base),
      undefined,
      "Check 'ad serve ps'. Persisted run records of a registered package on the default data directory can be read with 'ad runs show <runId> --profile local -P <package-id>'; cancel must be sent to the online instance holding the run."
    );
  }
  const code = live.reason === "health_status" && live.statusCode === 401
    ? UNAUTHORIZED
    : live.reason === "not_reusable"
      ? CAPABILITY_UNAVAILABLE
      : SERVER_ERROR;
  const cause = live.reason === "not_reusable"
    ? "the registered instance is marked reusable=false and cannot be shared"
    : live.reason === "instance_mismatch"
      ? live.detail ?? "the health instanceId does not match the registry record"
      : live.reason === "health_status"
        ? `health endpoint returned HTTP ${live.statusCode}`
        : live.detail ?? live.reason;
  return new ActionDockError(
    code,
    `Cannot reuse shared instance '${name}': ${cause}. The registry record was left untouched and no second instance was started.`,
    controlDetails({ ...base, reason: live.reason }),
    undefined,
    `Check 'ad serve ps' and 'ad serve logs ${name}', then stop or restart the instance with the installed CLI.`
  );
}

/** 核对回环地址后才允许发送注册令牌；非回环记录一律拒绝且不覆盖。 */
function assertLoopbackRecord(record: ServerRegistryRecord): void {
  let hostname: string;
  try {
    hostname = new URL(record.url).hostname;
  } catch {
    hostname = "";
  }
  if (!isLoopbackHost(hostname)) {
    throw new ActionDockError(
      SERVER_ERROR,
      `Shared instance '${record.name}' registered a non-loopback address. Refusing to send its credentials.`,
      controlDetails({ name: record.name, instanceId: record.instanceId }),
      undefined,
      "Check 'ad serve ps' and restart the instance with the installed CLI."
    );
  }
}

/** 先核对记录地址再验活：任何请求（含携带令牌的 /health）都只发往回环实例。 */
async function discoverSharedInstance(name: string, customHome?: string): Promise<ServerLivenessResult> {
  const record = await readServerRecord(name, { customHome });
  if (record) {
    assertLoopbackRecord(record);
  }
  return discoverReusableServer(name, { customHome });
}

/** 仅探测并验活已有共享实例；缺失、失效或不可复用均抛出诊断。 */
export async function probeLocalSharedServer(args: { customHome?: string; signal?: AbortSignal } = {}): Promise<SharedServerConnection> {
  args.signal?.throwIfAborted();
  const live = await discoverSharedInstance(LOCAL_SHARED_SERVER_NAME, args.customHome);
  if (live.alive) {
    return { record: live.record, health: live.health, started: false };
  }
  throw sharedServerUnavailable(live, "probe");
}

/**
 * 后台启动仅携带宿主运行所需环境：剔除首个调用者的远端目标、Profile 令牌与重启交接信息，
 * 避免把一次性凭据与临时目标带给共享实例中的其他技能。
 */
function buildLaunchEnv(customHome?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ACTIONDOCK_SHARED_AUTO_STARTED: "1" };
  delete env.ACTIONDOCK_SERVER_URL;
  delete env.ACTIONDOCK_PROFILE;
  delete env.ACTIONDOCK_TOKEN;
  delete env.ACTIONDOCK_RESTART_HANDOFF;
  for (const profile of listProfiles(customHome)) {
    if (profile.name === "local") continue;
    const snake = toSnakeUpperCase(profile.name);
    delete env[`ACTIONDOCK_${snake}_TOKEN`];
    delete env[`${snake}_TOKEN`];
  }
  if (customHome) {
    env.ACTIONDOCK_HOME = customHome;
  }
  return env;
}

interface LaunchWaitArgs {
  customHome?: string;
  signal?: AbortSignal;
  deadline: number;
}

/** 派生 `ad serve --shared --auto-idle` 并等待子进程自行登记且验活通过；父进程从不写记录。 */
async function launchAndWait(args: LaunchWaitArgs): Promise<SharedServerConnection> {
  const name = LOCAL_SHARED_SERVER_NAME;
  const entry = resolveCliEntrypoint();
  const logPath = resolveServerLogPath(name, args.customHome);
  let spawnError: Error | undefined;
  let exitCode: number | null | undefined;
  const child = spawn(
    process.execPath,
    [entry, "serve", "--shared", "--auto-idle", "--log-file", logPath],
    { detached: true, stdio: "ignore", env: buildLaunchEnv(args.customHome) }
  );
  child.once("error", (err) => { spawnError = err; });
  child.once("exit", (code) => { exitCode = code; });
  child.unref();

  const checkBudget = () => {
    args.signal?.throwIfAborted();
    if (Date.now() >= args.deadline) {
      throw new ActionDockError(
        SERVER_ERROR,
        `Timed out waiting for shared instance '${name}' to become healthy. No action was submitted.`,
        controlDetails({ name }),
        undefined,
        `Check 'ad serve ps' and 'ad serve logs ${name}'.`
      );
    }
  };

  while (true) {
    checkBudget();
    if (spawnError) {
      throw new ActionDockError(
        SERVER_ERROR,
        `Failed to start shared instance '${name}': ${spawnError.message}. No action was submitted.`,
        controlDetails({ name })
      );
    }
    const live = await discoverSharedInstance(name, args.customHome);
    if (live.alive) {
      return { record: live.record, health: live.health, started: true };
    }
    if (exitCode !== undefined && exitCode !== null && exitCode !== 0) {
      throw new ActionDockError(
        SERVER_ERROR,
        `Shared instance '${name}' exited before becoming ready (code ${exitCode}). No action was submitted.`,
        controlDetails({ name }),
        undefined,
        `Check 'ad serve logs ${name}'.`
      );
    }
    try {
      await delay(STARTUP_POLL_MS, undefined, { signal: args.signal });
    } catch (err) {
      args.signal?.throwIfAborted();
      throw err;
    }
  }
}

/**
 * 探测、对齐并按需冷启动本机共享实例。
 *
 * 只有「记录不存在」或「确认原 PID 已失效」才允许进入启动锁；确认已死的旧记录只按原
 * `instanceId` 清理。记录损坏、进程存活但验活失败、实例不符或禁止复用一律拒绝覆盖记录
 * 或启动第二个实例。持锁后重新验活，由子进程登记，父进程不写过时快照。
 */
export async function ensureLocalSharedServer(args: {
  customHome?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  onProgress?: (message: string) => void;
}): Promise<SharedServerConnection> {
  const { customHome, signal } = args;
  const name = LOCAL_SHARED_SERVER_NAME;
  // 未指定 --timeout 时仍给冷启动一个有界等待，避免无限挂起
  const deadline = Date.now() + Math.min(args.timeoutMs ?? Infinity, STARTUP_TIMEOUT_MS);
  signal?.throwIfAborted();

  let live = await discoverSharedInstance(name, customHome);
  if (live.alive) {
    // 仅对自动拉起的同主版本旧稳定版申请对齐；手动实例与跨主版本保持人工管理
    await alignSharedServer({ customHome, ...(signal ? { control: { signal } } : {}) });
    live = await discoverSharedInstance(name, customHome);
    if (live.alive) {
      return { record: live.record, health: live.health, started: false };
    }
    // 对齐期间旧实例已退出：与冷启动共用同一判定，替换实例由启动锁串行化
  }
  if (live.reason !== "not_found" && live.reason !== "pid_dead") {
    throw sharedServerUnavailable(live, "ensure");
  }
  if (live.reason === "pid_dead" && live.record) {
    await removeServerRecord(name, { customHome, expectedInstanceId: live.record.instanceId });
  }

  const lock = await acquireServerStartupLock(name, {
    customHome,
    acquireTimeoutMs: Math.max(1, deadline - Date.now()),
  });
  try {
    signal?.throwIfAborted();
    live = await discoverSharedInstance(name, customHome);
    if (live.alive) {
      return { record: live.record, health: live.health, started: false };
    }
    args.onProgress?.(`Starting shared instance '${name}'...`);
    return await launchAndWait({ customHome, signal, deadline });
  } finally {
    await lock.release();
  }
}

/** 共享调用能力标记缺失时在业务请求派发前拒绝，不以版本大小推断协议支持。 */
export function assertSharedExecutionCapability(connection: SharedServerConnection): void {
  const { record, health } = connection;
  const capabilities = health.capabilities;
  const supported = typeof capabilities === "object" && capabilities !== null &&
    (capabilities as Record<string, unknown>).sharedExecution === SHARED_EXECUTION_CAPABILITY;
  if (supported) {
    return;
  }
  const version = typeof health.version === "string" ? health.version : "unknown version";
  // 实例已是当前安装版本仍缺能力：重启无济于事，只能升级安装；旧版本实例才引导切换
  const hint = version === CLI_VERSION
    ? "The installed CLI does not publish shared execution for its shared service. Upgrade ActionDock."
    : `Upgrade ActionDock and switch the instance with 'ad serve restart ${record.name}', or stop it and start it again with the installed CLI.`;
  throw new ActionDockError(
    PROTOCOL_UNSUPPORTED,
    `Shared instance '${record.name}' (${version}) does not support verified shared execution (capabilities.sharedExecution must be 1). No action was submitted.`,
    controlDetails({ name: record.name, instanceId: record.instanceId }),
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
    throw err instanceof ActionDockError ? err : new ActionDockError(INVALID_ARGUMENT, String(err), undefined);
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
    let current: ReturnType<typeof loadProjectConfig> | undefined;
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
