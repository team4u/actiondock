import { spawn, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { ActionDockError, PROTOCOL_UNSUPPORTED } from "@actiondock/core";
import {
  buildSharedServerLaunchEnv,
  DEFAULT_SERVER_LOCK_TIMEOUT_MS,
  ensureServerStartedWithLock,
  LOCAL_SHARED_SERVER_NAME,
  probeSharedServer,
  readSharedExecutionCapability,
  type SharedServerBlockReason,
  resolveServerLogPath,
  sharedServerBlockedError,
  type CheckServerLivenessOptions,
  type EnsureServerStartedResult,
  type ServerRegistryRecord,
  type ServerStartupLockOptions,
  type SharedServerProbe,
} from "@actiondock/core/server";
import { SERVICE_CLOSED, SERVICE_RESULT_UNKNOWN, UPSTREAM_UNAVAILABLE } from "@actiondock/core/upstream";
import { CLI_VERSION } from "../commands/index";
import { alignSharedServer, resolveCliEntrypoint } from "./server-restart";

/**
 * 共享服务目标入口模式：
 * - `probe`：仅探测，返回可区分的发现结果，不启动、不对齐、不抛业务错误；
 * - `connect`：仅连接已有就绪实例，不启动、不升级；排空时在剩余预算内等待替换实例；
 * - `ensure`：探测、按规则申请版本对齐，缺席或原进程已死时持锁冷启动。
 */
export type SharedServerMode = "probe" | "connect" | "ensure";

/** 冷启动子进程参数。 */
export interface SharedServerLaunchOptions {
  /** 显式数据目录；共享执行要求默认数据目录，由调用方在调用前拒绝冲突 */
  dataDir?: string;
  /** 等待子进程登记并就绪的最长时间（毫秒，默认 30000） */
  startupTimeoutMs?: number;
}

export interface SharedServerRequest {
  mode: SharedServerMode;
  customHome?: string;
  /** 冷启动子进程参数（仅 `ensure` 拉起时使用） */
  launch?: SharedServerLaunchOptions;
  /** 取消信号：只结束本次等待，不影响其他等待者与已拉起的实例 */
  signal?: AbortSignal;
  /** 所有等待共用的截止时间（epoch 毫秒） */
  deadline?: number;
  /** 是否要求实例发布共享执行能力；缺失时在发送业务请求前拒绝 */
  requireSharedExecution?: boolean;
  /** 是否允许申请版本对齐（仅 `ensure` 生效；默认允许） */
  allowAlign?: boolean;
  /** 非错误提示（升级提示、延期切换等） */
  onNotice?: (message: string) => void;
  liveness?: CheckServerLivenessOptions;
  lockOptions?: Omit<ServerStartupLockOptions, "customHome">;
}

/** 已确认就绪的共享实例连接目标。 */
export interface SharedServerConnection {
  /** 连接目标（地址与注册令牌） */
  record: ServerRegistryRecord;
  /** 就绪时最后一次 `/health` 响应体（含 version、capabilities） */
  health: Record<string, unknown>;
  /** true 表示复用了已就绪实例，false 表示本次拉起 */
  reused: boolean;
  /** true 表示本次完成了版本对齐并切换到替换实例 */
  aligned: boolean;
}

type ReadyProbe = Extract<SharedServerProbe, { state: "ready" }>;
type BlockedProbe = Extract<SharedServerProbe, { state: "blocked" }>;

export const DEFAULT_SHARED_STARTUP_TIMEOUT_MS = 30_000;
/** 未给截止时间时等待排空替换实例的最长时间。 */
const DEFAULT_DRAIN_WAIT_MS = 35_000;
const PROBE_POLL_MS = 100;

function remainingMs(deadline: number | undefined, fallbackMs: number): number {
  return deadline === undefined ? fallbackMs : Math.max(0, deadline - Date.now());
}

function probeOptions(request: Pick<SharedServerRequest, "customHome" | "liveness">) {
  return { customHome: request.customHome, liveness: request.liveness };
}

/**
 * 构造后台 `ad serve --shared --auto-idle` 启动器：仅使用当前 Node 可执行文件与已安装 CLI 入口，
 * 不经过 shell；子进程自行登记记录，启动器只等待其就绪。回调必须在有限时间内自行结束，不绑定调用方取消信号。
 * 超时且子进程始终未登记时终止自己拉起的子进程，避免稍后登记成为第二个实例。
 */
export function createSharedServerLauncher(
  options: SharedServerLaunchOptions & { serverName?: string; customHome?: string }
): () => Promise<ServerRegistryRecord> {
  const serverName = options.serverName ?? LOCAL_SHARED_SERVER_NAME;
  const startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_SHARED_STARTUP_TIMEOUT_MS;

  return async () => {
    const cliEntry = resolveCliEntrypoint();
    const logPath = resolveServerLogPath(serverName, options.customHome);
    const serveArgs: string[] = [cliEntry, "serve", "--shared", "--auto-idle", "--log-file", logPath];
    if (serverName !== LOCAL_SHARED_SERVER_NAME) {
      serveArgs.push("--name", serverName);
    }
    if (options.dataDir) {
      serveArgs.push("--data-dir", options.dataDir);
    }

    let spawnError: Error | undefined;
    let exitedCode: number | null | undefined;
    const child: ChildProcess = spawn(process.execPath, serveArgs, {
      detached: true,
      stdio: "ignore",
      env: buildSharedServerLaunchEnv(process.env, { customHome: options.customHome }),
    });
    child.on("error", (err) => {
      spawnError = err;
    });
    child.on("exit", (code) => {
      exitedCode = code;
    });
    child.unref();

    const deadline = Date.now() + startupTimeoutMs;
    let lastBlocked: BlockedProbe | undefined;
    while (true) {
      if (spawnError) {
        throw new ActionDockError(
          UPSTREAM_UNAVAILABLE,
          `Failed to spawn shared server '${serverName}': ${spawnError.message}`
        );
      }
      const probe = await probeSharedServer(serverName, { customHome: options.customHome });
      if (probe.state === "ready") {
        return probe.record;
      }
      if (probe.state === "blocked") {
        lastBlocked = probe;
      }
      if (exitedCode !== undefined && exitedCode !== null && exitedCode !== 0) {
        throw new ActionDockError(
          UPSTREAM_UNAVAILABLE,
          `Shared server '${serverName}' exited prematurely with code ${exitedCode}`
        );
      }
      if (Date.now() >= deadline) {
        if (lastBlocked) {
          throw sharedServerBlockedError(serverName, lastBlocked);
        }
        if (probe.state === "absent" && child.exitCode === null && child.signalCode === null) {
          child.kill("SIGTERM");
        }
        throw new ActionDockError(
          UPSTREAM_UNAVAILABLE,
          `Timed out waiting for shared server '${serverName}' to become healthy. Run 'ad serve logs ${serverName}'.`
        );
      }
      await delay(PROBE_POLL_MS);
    }
  };
}

/** 能力校验：需要共享执行时缺失即在业务请求前拒绝；仅桥接时提示升级并照常复用。 */
function assertSharedExecutionCapability(
  name: string,
  health: Record<string, unknown>,
  request: Pick<SharedServerRequest, "requireSharedExecution" | "onNotice">
): void {
  if (readSharedExecutionCapability(health) !== undefined) {
    return;
  }
  const version = typeof health.version === "string" ? health.version : "unknown";
  const label = `Shared server '${name}' (version ${version}) does not advertise shared execution capability`;
  // 已是当前安装版本却缺能力：不是升级问题，通常是自定义数据目录或关闭了包换代
  const hint = version === CLI_VERSION
    ? `The instance runs the installed CLI but does not serve shared execution, usually because it was started with a custom data directory (ad mcp --data-dir) or '--reload off'. Stop it with 'ad serve stop ${name}' and let it start again with the default data directory.`
    : `Upgrade the CLI and run 'ad serve restart ${name}', or stop the instance so it starts again with the installed version and the default data directory.`;
  if (request.requireSharedExecution) {
    throw new ActionDockError(
      PROTOCOL_UNSUPPORTED,
      `${label}; the request was not sent`,
      {
        name,
        instanceId: health.instanceId,
        version,
        reason: "capability_missing",
        phase: "control",
      },
      undefined,
      hint
    );
  }
  request.onNotice?.(
    `${label}; 'ad run --shared' requests will be refused until it runs the installed CLI with the default data directory.`
  );
}

function notRunningError(name: string, probe: Exclude<SharedServerProbe, ReadyProbe | BlockedProbe>): ActionDockError {
  const dead = probe.state === "dead" ? probe : undefined;
  return new ActionDockError(
    UPSTREAM_UNAVAILABLE,
    dead
      ? `Shared server '${name}' is not running (${dead.detail})`
      : `Shared server '${name}' is not running`,
    { name, reason: probe.state, instanceId: dead?.record.instanceId, pid: dead?.record.pid, phase: "control" },
    undefined,
    "This command only connects to an existing instance. Start it with 'ad serve --shared' or rerun a command that starts it on demand."
  );
}

function isDrainingBlock(err: unknown): boolean {
  return err instanceof ActionDockError && err.code === SERVICE_CLOSED &&
    (err.details as { reason?: string } | undefined)?.reason === "draining";
}

/** 切换进行中的瞬时探测结果：旧实例退出中拒绝连接、新实例尚未就绪，都应继续在预算内等待。 */
const TRANSIENT_SWITCH_BLOCK_REASONS: ReadonlySet<SharedServerBlockReason> = new Set<SharedServerBlockReason>([
  "pid_alive_unverified",
  "health_status",
  "not_ready",
]);

/**
 * 在剩余预算内等待排空中的实例被替换就绪。
 * 期间记录短暂缺失、原进程退出以及瞬时的连接拒绝或未就绪都视为切换进行中，继续等待；
 * 只有记录损坏、禁止复用、非回环地址、实例不符这类策略性阻塞才提前结束并带回该探测结果，预算耗尽返回 undefined。
 */
async function waitForDrainingReplacement(
  name: string,
  request: Pick<SharedServerRequest, "customHome" | "liveness" | "signal">,
  budgetMs: number
): Promise<ReadyProbe | BlockedProbe | undefined> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    await delay(PROBE_POLL_MS, undefined, { signal: request.signal });
    const probe = await probeSharedServer(name, probeOptions(request));
    // 验活会把探测期间的中止吞成"不可达"；调用方信号（如命令截止时间）已触发时以中止原因结束等待，
    // 否则慢机器上会被误报成排空超时（SERVICE_CLOSED），而不是调用方自己的 ACTION_TIMEOUT
    request.signal?.throwIfAborted();
    if (probe.state === "ready") {
      return probe;
    }
    if (probe.state === "blocked" && probe.reason !== "draining" && !TRANSIENT_SWITCH_BLOCK_REASONS.has(probe.reason)) {
      return probe;
    }
  }
  return undefined;
}

function drainingTimeoutError(name: string, budgetMs: number, cause?: BlockedProbe): ActionDockError {
  // 等待被策略性阻塞提前结束时带上原因，排空中的实例本身不作为诊断重点
  const blocked = cause && cause.reason !== "draining" ? ` (blocked: ${cause.reason}${cause.detail ? `: ${cause.detail}` : ""})` : "";
  return new ActionDockError(
    SERVICE_CLOSED,
    `Shared server '${name}' is draining or switching versions and no ready replacement appeared within ${budgetMs}ms${blocked}`,
    { name, reason: "draining", instanceId: cause?.record?.instanceId, pid: cause?.record?.pid, phase: "control" },
    undefined,
    "Check 'ad serve ps' and 'ad serve status'; in-flight requests are not replayed"
  );
}

/** 确认对齐后的替换实例已登记且就绪；否则控制阶段结果未知，禁止改投其他实例。 */
async function confirmAlignedReplacement(
  name: string,
  replacement: ServerRegistryRecord,
  request: Pick<SharedServerRequest, "customHome" | "liveness">
): Promise<ReadyProbe> {
  const probe = await probeSharedServer(name, probeOptions(request));
  if (probe.state !== "ready" || probe.record.instanceId !== replacement.instanceId) {
    throw new ActionDockError(
      SERVICE_RESULT_UNKNOWN,
      `Could not confirm the shared server switch to the replacement instance '${replacement.instanceId}'`,
      { name, reason: "alignment_unconfirmed", instanceId: replacement.instanceId, pid: replacement.pid, phase: "control" },
      undefined,
      `Check 'ad serve ps' and 'ad serve logs ${name}'`
    );
  }
  return probe;
}

async function connectReadyInstance(
  name: string,
  ready: ReadyProbe,
  request: SharedServerRequest,
  allowAlign: boolean
): Promise<SharedServerConnection> {
  let current = ready;
  let aligned = false;
  if (allowAlign) {
    // 版本对齐不持有启动锁：旧实例切换时需要获取同一把锁
    const replacement = await alignSharedServer({
      record: ready.record,
      health: ready.health,
      customHome: request.customHome,
      signal: request.signal,
      deadline: request.deadline,
      onNotice: request.onNotice,
    });
    if (replacement) {
      current = await confirmAlignedReplacement(name, replacement, request);
      aligned = true;
    }
  }
  assertSharedExecutionCapability(name, current.health, request);
  return { record: current.record, health: current.health, reused: true, aligned };
}

function toConnection(result: EnsureServerStartedResult, name: string, request: SharedServerRequest): SharedServerConnection {
  // 共享模式始终确认启动身份与存活，health 缺失只可能来自未经核对的旧式回调：按能力缺失处理
  const health = result.health ?? {};
  assertSharedExecutionCapability(name, health, request);
  return { record: result.record, health, reused: result.reused, aligned: false };
}

/**
 * 统一的共享服务目标入口（默认实例 `local-shared`）：
 * - `probe`：返回发现结果，供 `prefer` 等策略在前台执行前决策；
 * - `connect`：只连接已有实例，排空时在剩余预算内等待替换，否则返回明确诊断；
 * - `ensure`：先复用就绪实例（可申请版本对齐），缺席或原进程已死时持锁冷启动，记录损坏、进程存活但无法确认、
 *   实例不符、禁止复用时按设计拒绝，不覆盖记录、不启动第二个实例。
 */
export async function resolveSharedServer(request: SharedServerRequest & { mode: "probe" }): Promise<SharedServerProbe>;
export async function resolveSharedServer(
  request: SharedServerRequest & { mode: "connect" | "ensure" }
): Promise<SharedServerConnection>;
export async function resolveSharedServer(request: SharedServerRequest): Promise<SharedServerProbe | SharedServerConnection> {
  const name = LOCAL_SHARED_SERVER_NAME;
  request.signal?.throwIfAborted();

  let probe = await probeSharedServer(name, probeOptions(request));
  if (request.mode === "probe") {
    return probe;
  }

  // 已进入排空或版本切换：在调用剩余预算内等待已知替换实例，不抢占端口
  const drainBudgetMs = remainingMs(request.deadline, DEFAULT_DRAIN_WAIT_MS);
  if (probe.state === "blocked" && probe.reason === "draining") {
    const drainCause = probe;
    const replaced = await waitForDrainingReplacement(name, request, drainBudgetMs);
    if (replaced?.state !== "ready") {
      throw drainingTimeoutError(name, drainBudgetMs, replaced?.state === "blocked" ? replaced : drainCause);
    }
    probe = replaced;
  }

  if (probe.state === "ready") {
    return await connectReadyInstance(name, probe, request, request.mode === "ensure" && request.allowAlign !== false);
  }
  if (probe.state === "blocked") {
    throw sharedServerBlockedError(name, probe);
  }
  if (request.mode === "connect") {
    throw notRunningError(name, probe);
  }

  // 缺失或原进程已死：持锁冷启动，由子进程登记
  const lockTimeout = remainingMs(
    request.deadline,
    request.lockOptions?.acquireTimeoutMs ?? DEFAULT_SERVER_LOCK_TIMEOUT_MS
  );
  try {
    const started = await ensureServerStartedWithLock({
      name,
      customHome: request.customHome,
      shared: true,
      liveness: request.liveness,
      ...request.lockOptions,
      ...(request.deadline !== undefined ? { acquireTimeoutMs: lockTimeout } : {}),
      signal: request.signal,
      startServer: createSharedServerLauncher({
        serverName: name,
        customHome: request.customHome,
        dataDir: request.launch?.dataDir,
        startupTimeoutMs: remainingMs(request.deadline, request.launch?.startupTimeoutMs ?? DEFAULT_SHARED_STARTUP_TIMEOUT_MS),
      }),
    });
    return toConnection(started, name, request);
  } catch (err) {
    // 排空发生在持锁检查时：锁已释放，在剩余预算内等待替换实例
    if (!isDrainingBlock(err)) {
      throw err;
    }
    const replaced = await waitForDrainingReplacement(name, request, drainBudgetMs);
    if (replaced?.state !== "ready") {
      throw drainingTimeoutError(name, drainBudgetMs, replaced?.state === "blocked" ? replaced : undefined);
    }
    return toConnection(
      { record: replaced.record, reused: true, health: replaced.health },
      name,
      request
    );
  }
}

/** 由连接目标构造 `connectActionDock` 所需的远端目标（只使用实例注册凭据）。 */
export function sharedServerRemoteTarget(connection: SharedServerConnection): { serverUrl: string; token: string } {
  return { serverUrl: connection.record.url, token: connection.record.token };
}
