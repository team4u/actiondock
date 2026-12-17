import { randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, open, readdir, readFile, rename, rm, stat, type FileHandle } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  ActionDockError,
  INVALID_ARGUMENT,
  SERVER_ERROR,
  SERVICE_CLOSED,
  STORAGE_BUSY,
  UNAUTHORIZED,
  type ErrorCode,
} from "../errors";
import { writeJsonAtomic } from "../storage/atomic-json";
import { type Clock, SystemClock } from "../storage/clock";
import {
  acquireFileLock,
  DEFAULT_FILE_LOCK_HEARTBEAT_MS,
  DEFAULT_FILE_LOCK_STALE_MS,
  type FileLockHandle,
} from "../storage/file-lock";
import { assertPathWithinRoot, getActionDockHome, isLoopbackHost, isProcessAlive } from "../utils";

/** 本机共享聚合服务默认实例名。 */
export const LOCAL_SHARED_SERVER_NAME = "local-shared";

/** 运行态记录文件 Schema 版本。 */
export const SERVER_REGISTRY_VERSION = "1" as const;

/** 启动锁默认最长等待时间（60 秒）。 */
export const DEFAULT_SERVER_LOCK_TIMEOUT_MS = 60_000;

/** `/health` 短超时验活默认时限（毫秒）。 */
export const DEFAULT_HEALTH_CHECK_TIMEOUT_MS = 1_500;

// 共享执行能力键名与读取函数由 service/shared-target 统一定义，health 路由按同一常量发布；
// 此处只转导出，探测、连接与服务端共用同一事实源。
export { SHARED_EXECUTION_CAPABILITY_KEY, readSharedExecutionCapability } from "../service/shared-target";

/** 有界双文件轮转日志单文件体积上限（5 MiB）。 */
export const DEFAULT_ROTATING_LOG_MAX_BYTES = 5 * 1024 * 1024;

/** 按需拉起共享实例活跃计数归零后的默认防抖宽限期（60 秒）。 */
export const DEFAULT_SERVER_IDLE_GRACE_MS = 60_000;

const SERVER_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

/**
 * 本机常驻服务运行态注册记录（`<customHome>/.actiondock/servers/<name>.json`）。
 */
export interface ServerRegistryRecord {
  version: "1";
  name: string;
  instanceId: string;
  pid: number;
  url: string;
  token: string;
  reusable: boolean;
  startedAt: string;
}

/** 构造运行态记录的入参。 */
export interface CreateServerRecordInput {
  name: string;
  url: string;
  instanceId?: string;
  pid?: number;
  token?: string;
  /** 是否允许被本机共享发现机制复用（默认 false，严格贯彻公网与临时服务默认隔离）。 */
  reusable?: boolean;
  startedAt?: string;
}

/** 服务验活结果。 */
export type ServerLivenessResult =
  | {
      alive: true;
      record: ServerRegistryRecord;
      health: Record<string, unknown>;
    }
  | {
      alive: false;
      record?: ServerRegistryRecord;
      reason:
        | "not_found"
        | "not_reusable"
        | "pid_dead"
        | "health_unreachable"
        | "health_status"
        | "instance_mismatch";
      detail?: string;
      statusCode?: number;
      observedInstanceId?: unknown;
    };

/** 验活选项。 */
export interface CheckServerLivenessOptions {
  /** `/health` HTTP 请求超时（毫秒，默认 1500）。 */
  timeoutMs?: number;
  /** 自定义 fetch 实现（便于确定性测试）。 */
  fetchImpl?: typeof fetch;
  /** 自定义 PID 存活探测函数（便于确定性测试）。 */
  isPidAlive?: (pid: number) => boolean;
}

/** 启动锁选项。 */
export interface ServerStartupLockOptions {
  customHome?: string;
  /** 心跳自动续期间隔（毫秒，默认 3000）。 */
  heartbeatMs?: number;
  /** 获取启动锁最长等待时间（毫秒，默认 60000）。 */
  acquireTimeoutMs?: number;
  /** 陈旧锁判定时长（毫秒，默认 10000）。 */
  staleMs?: number;
  retryDelayMs?: number;
  clock?: Clock;
  /**
   * 取消信号：只结束本次对启动锁的等待并停止重试，不影响持有者与其他等待者；
   * 中止恰逢获取成功时立即释放。
   */
  signal?: AbortSignal;
}

/** 并发防重拉启动编排结果：`health` 为最近一次验活或 `/ready` 核对通过的 `/health` 响应体，未核对时缺省。 */
export interface EnsureServerStartedResult {
  record: ServerRegistryRecord;
  /** true 表示复用了已就绪实例（含启动期间被并发替换的实例），false 表示本次拉起 */
  reused: boolean;
  health?: Record<string, unknown>;
}

/** 并发防重拉启动编排选项。 */
export interface EnsureServerStartedOptions extends ServerStartupLockOptions {
  name?: string;
  /** 是否仅复用标记 `reusable: true` 的实例（默认 true）；false 时允许复用非共享实例。 */
  requireReusable?: boolean;
  liveness?: CheckServerLivenessOptions;
  /**
   * 仅在持锁且二次探测仍未就绪时调用，用于实际拉起服务并返回运行态记录。
   * 回调必须在有限时间内自行结束（含内部超时），不得依赖调用方的取消信号；
   * `shared` 模式下返回的记录若尚未登记则由编排写入，磁盘已有记录时绝不覆盖。
   */
  startServer: () => Promise<ServerRegistryRecord>;
  /**
   * 写入运行态记录后是否做一次验活核对，失败时移除本次写入的记录并报错（默认 false）。
   * 仅历史模式生效；`shared` 模式始终确认启动身份与存活。
   */
  verifyAfterStart?: boolean;
  /**
   * 取消信号：结束本次对启动锁（停止重试）或启动结果的等待，不影响其他等待者；
   * 持锁期间取消时，锁保留至启动任务自行结束。
   */
  signal?: AbortSignal;
  /**
   * 共享启动严格模式（本机 `local-shared` 按需拉起）：记录损坏、进程存活但无法确认、实例不符、
   * 禁止复用或排空中一律拒绝，死记录只按原 `instanceId` 清理，由真实子进程登记，父进程不覆盖记录。
   * 缺省沿用历史行为（非共享外部调用）：损坏、不可复用或无法验活的记录视为未命中，按 `startServer` 返回值覆盖写入。
   */
  shared?: boolean;
}

/** 校验并规范化服务实例名，防止路径穿越。 */
export function assertValidServerName(name: string): string {
  if (!name || typeof name !== "string" || !SERVER_NAME_REGEX.test(name) || name.includes("..")) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      `Invalid server name '${name}': must match ${SERVER_NAME_REGEX} and not contain '..'`
    );
  }
  return name;
}

/** 解析运行态注册目录：`<customHome>/.actiondock/servers`。 */
export function resolveServersDir(customHome?: string): string {
  return resolve(join(getActionDockHome(customHome), ".actiondock", "servers"));
}

/** 解析指定服务实例的运行态 JSON 文件路径。 */
export function resolveServerRecordPath(name: string, customHome?: string): string {
  const safeName = assertValidServerName(name);
  const dir = resolveServersDir(customHome);
  const target = resolve(dir, `${safeName}.json`);
  assertPathWithinRoot(dir, target, "server registry file");
  return target;
}

/** 解析指定服务实例的启动锁路径：`<customHome>/.actiondock/servers/<name>.lock`。 */
export function resolveServerLockPath(name: string, customHome?: string): string {
  const safeName = assertValidServerName(name);
  const dir = resolveServersDir(customHome);
  const target = resolve(dir, `${safeName}.lock`);
  assertPathWithinRoot(dir, target, "server lock path");
  return target;
}

/** 解析指定服务实例的轮转日志主文件路径：`<customHome>/.actiondock/servers/<name>.log`。 */
export function resolveServerLogPath(name: string, customHome?: string): string {
  const safeName = assertValidServerName(name);
  const dir = resolveServersDir(customHome);
  const target = resolve(dir, `${safeName}.log`);
  assertPathWithinRoot(dir, target, "server log path");
  return target;
}

/** 生成规范的运行态记录对象（默认 `reusable: false`，令牌为 256 位高熵随机十六进制串）。 */
export function createServerRegistryRecord(input: CreateServerRecordInput): ServerRegistryRecord {
  const safeName = assertValidServerName(input.name);
  return {
    version: SERVER_REGISTRY_VERSION,
    name: safeName,
    instanceId: input.instanceId || randomUUID(),
    pid: input.pid ?? process.pid,
    url: input.url,
    token: input.token ?? randomBytes(32).toString("hex"),
    reusable: Boolean(input.reusable),
    startedAt: input.startedAt || new Date().toISOString(),
  };
}

function isValidServerRegistryRecord(raw: unknown): raw is ServerRegistryRecord {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return false;
  }
  const obj = raw as Record<string, unknown>;
  return (
    obj.version === "1" &&
    typeof obj.name === "string" &&
    SERVER_NAME_REGEX.test(obj.name) &&
    typeof obj.instanceId === "string" &&
    obj.instanceId.length > 0 &&
    typeof obj.pid === "number" &&
    Number.isInteger(obj.pid) &&
    obj.pid > 0 &&
    typeof obj.url === "string" &&
    obj.url.length > 0 &&
    typeof obj.token === "string" &&
    typeof obj.reusable === "boolean" &&
    typeof obj.startedAt === "string" &&
    obj.startedAt.length > 0
  );
}

/**
 * 原子写入服务运行态记录：
 * - Unix 平台目录采用 `0700`、文件采用 `0600` 原子写入（并显式 `chmod 0600` 抵消进程 umask 偏差）；
 * - Windows 平台落于当前用户私有主目录 `.actiondock/servers/` 下。
 */
export async function writeServerRecord(
  record: ServerRegistryRecord,
  options?: { customHome?: string }
): Promise<string> {
  if (!isValidServerRegistryRecord(record)) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      "Invalid server registry record: missing or malformed required fields"
    );
  }
  const filePath = resolveServerRecordPath(record.name, options?.customHome);
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const payload = JSON.stringify(record, null, 2) + "\n";
  await writeJsonAtomic(filePath, payload, { mode: 0o600 });
  if (process.platform !== "win32") {
    try {
      await chmod(filePath, 0o600);
    } catch {
      // 特殊文件系统不支持 chmod 时忽略，writeJsonAtomic 已传 mode: 0o600
    }
  }
  return filePath;
}

/** 注册记录读取结果：区分缺失与损坏，供启动决策与诊断使用。 */
export type ServerRecordInspection =
  | { status: "found"; record: ServerRegistryRecord }
  | { status: "missing" }
  | { status: "corrupt"; detail: string };

/**
 * 读取并校验指定服务实例的运行态记录，区分「文件不存在」与「内容损坏」。
 * 文件读取失败（非 ENOENT）原样抛出。
 */
export async function inspectServerRecord(
  name: string,
  options?: { customHome?: string }
): Promise<ServerRecordInspection> {
  const filePath = resolveServerRecordPath(name, options?.customHome);
  let raw: string;
  try {
    raw = await readFile(filePath, "utf-8");
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      return { status: "missing" };
    }
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: any) {
    return { status: "corrupt", detail: `invalid JSON: ${err?.message || String(err)}` };
  }
  if (!isValidServerRegistryRecord(parsed)) {
    return { status: "corrupt", detail: "missing or malformed required fields" };
  }
  return { status: "found", record: parsed };
}

/**
 * 读取指定服务实例的运行态记录；文件不存在或内容损坏时返回 undefined。
 * 需要区分缺失与损坏的启动决策请使用 `inspectServerRecord`。
 */
export async function readServerRecord(
  name: string,
  options?: { customHome?: string }
): Promise<ServerRegistryRecord | undefined> {
  const inspection = await inspectServerRecord(name, options);
  return inspection.status === "found" ? inspection.record : undefined;
}

/**
 * 移除指定服务实例的运行态记录。
 * 传入 `expectedInstanceId` 时仅在文件内容匹配该实例标识时才删除，防止旧实例误删新实例记录。
 */
export async function removeServerRecord(
  name: string,
  options?: { customHome?: string; expectedInstanceId?: string }
): Promise<boolean> {
  const filePath = resolveServerRecordPath(name, options?.customHome);
  if (options?.expectedInstanceId) {
    const current = await readServerRecord(name, options);
    if (!current || current.instanceId !== options.expectedInstanceId) {
      return false;
    }
  }
  try {
    await rm(filePath, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * 列出 `<customHome>/.actiondock/servers/` 下全部合法的运行态记录（供 `ad serve ps` 使用）。
 */
export async function listServerRecords(options?: {
  customHome?: string;
}): Promise<ServerRegistryRecord[]> {
  const dir = resolveServersDir(options?.customHome);
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      return [];
    }
    throw err;
  }

  const records: ServerRegistryRecord[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    if (entry.name.includes(".tmp.")) continue;
    const name = entry.name.slice(0, -".json".length);
    if (!SERVER_NAME_REGEX.test(name)) continue;
    const rec = await readServerRecord(name, options);
    if (rec) {
      records.push(rec);
    }
  }
  records.sort((a, b) => a.name.localeCompare(b.name));
  return records;
}

/**
 * 核验目标服务运行态记录是否真实存活：
 * - 第一步：探测 `record.pid` 进程存活；
 * - 第二步：向 `<record.url>/health` 发起短超时 HTTP GET（禁止跟随重定向），校验响应 200 且返回体 `instanceId` 与记录一致（防 OS PID 复用误判）。
 */
export async function checkServerLiveness(
  record: ServerRegistryRecord,
  options: CheckServerLivenessOptions = {}
): Promise<ServerLivenessResult> {
  const pidAliveFn = options.isPidAlive ?? isProcessAlive;
  if (!pidAliveFn(record.pid)) {
    return {
      alive: false,
      record,
      reason: "pid_dead",
      detail: `Process ${record.pid} is not alive`,
    };
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_HEALTH_CHECK_TIMEOUT_MS;
  const fetchFn = options.fetchImpl ?? fetch;
  const baseUrl = record.url.replace(/\/+$/, "");
  const healthUrl = `${baseUrl}/health`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("Health check timed out")), timeoutMs);
  timer.unref?.();

  try {
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (record.token) {
      headers.Authorization = `Bearer ${record.token}`;
    }

    const res = await fetchFn(healthUrl, {
      method: "GET",
      headers,
      redirect: "manual",
      signal: controller.signal,
    });

    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return {
        alive: false,
        record,
        reason: "health_status",
        statusCode: res.status,
        detail: `Health endpoint returned HTTP ${res.status}`,
      };
    }

    const body = (await res.json()) as Record<string, unknown>;
    if (!body || typeof body !== "object" || body.instanceId !== record.instanceId) {
      return {
        alive: false,
        record,
        reason: "instance_mismatch",
        observedInstanceId: body?.instanceId,
        detail: `Health instanceId '${String(body?.instanceId)}' does not match expected '${record.instanceId}'`,
      };
    }

    return {
      alive: true,
      record,
      health: body,
    };
  } catch (err: any) {
    return {
      alive: false,
      record,
      reason: "health_unreachable",
      detail: err?.message || String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 探测并验活本机可复用共享服务（要求 `reusable === true` 且 PID + `/health` `instanceId` 匹配）。
 * 仅回答「是否存活」，不区分记录损坏与缺失，也不检查就绪状态；启动决策请使用 `probeSharedServer`。
 */
export async function discoverReusableServer(
  name: string = LOCAL_SHARED_SERVER_NAME,
  options?: { customHome?: string; liveness?: CheckServerLivenessOptions }
): Promise<ServerLivenessResult> {
  const record = await readServerRecord(name, { customHome: options?.customHome });
  if (!record) {
    return { alive: false, reason: "not_found" };
  }
  if (!record.reusable) {
    return {
      alive: false,
      record,
      reason: "not_reusable",
      detail: `Server '${name}' is marked reusable=false and cannot be shared`,
    };
  }
  return checkServerLiveness(record, options?.liveness);
}

/** 本机共享服务无法直接使用的阻塞原因。 */
export type SharedServerBlockReason =
  /** 注册记录内容损坏 */
  | "record_corrupt"
  /** 同名实例标记为不可复用 */
  | "not_reusable"
  /** 记录地址不是可安全发送令牌的回环 HTTP(S) 地址 */
  | "not_loopback"
  /** 进程存活但 `/health` 不可达或验活超时 */
  | "pid_alive_unverified"
  /** `/health` 返回非 200（含令牌不符与重定向） */
  | "health_status"
  /** `/health` 返回的实例标识与记录不一致 */
  | "instance_mismatch"
  /** 进程存活但 `/ready` 未就绪 */
  | "not_ready"
  /** 已进入排空或版本切换 */
  | "draining";

/**
 * 本机共享服务探测结果：
 * - `ready`：记录有效、进程存活、身份一致且就绪，可直接复用；
 * - `absent`：注册记录不存在，允许进入启动锁；
 * - `dead`：记录有效但原进程已失效，只按原 `instanceId` 清理后允许启动；
 * - `blocked`：记录损坏、进程存活但无法确认、实例不一致或禁止复用，不得覆盖记录或启动第二个实例。
 */
export type SharedServerProbe =
  | { state: "ready"; record: ServerRegistryRecord; health: Record<string, unknown> }
  | { state: "absent" }
  | { state: "dead"; record: ServerRegistryRecord; detail: string }
  | {
      state: "blocked";
      reason: SharedServerBlockReason;
      record?: ServerRegistryRecord;
      detail: string;
      statusCode?: number;
      observedInstanceId?: unknown;
      health?: Record<string, unknown>;
    };

/** 校验记录地址是否为回环 HTTP(S) 地址；不合法时不发送任何请求与令牌。 */
function parseLoopbackServerUrl(
  record: ServerRegistryRecord
): { ok: true; baseUrl: string } | { ok: false; detail: string } {
  let parsed: URL;
  try {
    parsed = new URL(record.url);
  } catch {
    return { ok: false, detail: "an invalid URL" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, detail: `unsupported protocol '${parsed.protocol}'` };
  }
  if (!isLoopbackHost(parsed.hostname)) {
    return { ok: false, detail: `non-loopback host '${parsed.hostname}'` };
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { ok: false, detail: "embedded credentials, query or fragment" };
  }
  return { ok: true, baseUrl: `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}` };
}

type ReadinessResult =
  | { ok: true }
  | { ok: false; reason: "draining" | "not_ready"; detail: string; statusCode?: number };

/** 以短超时请求 `/ready`；旧服务无该端点（404）时视为就绪，排空中返回 `draining`。 */
async function checkServerReadiness(
  record: ServerRegistryRecord,
  baseUrl: string,
  liveness?: CheckServerLivenessOptions
): Promise<ReadinessResult> {
  const fetchFn = liveness?.fetchImpl ?? fetch;
  const timeoutMs = liveness?.timeoutMs ?? DEFAULT_HEALTH_CHECK_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("Readiness check timed out")), timeoutMs);
  timer.unref?.();
  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (record.token) {
      headers.Authorization = `Bearer ${record.token}`;
    }
    const res = await fetchFn(`${baseUrl}/ready`, {
      method: "GET",
      headers,
      redirect: "manual",
      signal: controller.signal,
    });
    if (res.ok || res.status === 404) {
      await res.body?.cancel().catch(() => {});
      return { ok: true };
    }
    let body: { error?: { code?: unknown } } | undefined;
    try {
      body = (await res.json()) as { error?: { code?: unknown } };
    } catch {
      body = undefined;
    }
    const code = typeof body?.error?.code === "string" ? body.error.code : undefined;
    if (res.status === 503 && code === SERVICE_CLOSED) {
      return { ok: false, reason: "draining", detail: "Readiness endpoint is draining (HTTP 503)", statusCode: 503 };
    }
    return {
      ok: false,
      reason: "not_ready",
      detail: `Readiness endpoint returned HTTP ${res.status}${code ? ` (${code})` : ""}`,
      statusCode: res.status,
    };
  } catch (err: any) {
    return { ok: false, reason: "not_ready", detail: err?.message || String(err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 探测本机共享服务的可复用状态（仅读取与短超时请求，不持锁、不启动、不写入）：
 * 记录缺失 → `absent`；原进程已死 → `dead`；记录损坏、禁止复用、非回环地址、验活失败或实例不符 → `blocked`；
 * 存活后再核对 `/ready`，排空中 → `blocked(draining)`，其余 → `ready`。
 */
export async function probeSharedServer(
  name: string = LOCAL_SHARED_SERVER_NAME,
  options?: { customHome?: string; liveness?: CheckServerLivenessOptions }
): Promise<SharedServerProbe> {
  const safeName = assertValidServerName(name);
  const inspection = await inspectServerRecord(safeName, { customHome: options?.customHome });
  if (inspection.status === "missing") {
    return { state: "absent" };
  }
  if (inspection.status === "corrupt") {
    return { state: "blocked", reason: "record_corrupt", detail: inspection.detail };
  }
  const record = inspection.record;

  const pidAliveFn = options?.liveness?.isPidAlive ?? isProcessAlive;
  if (!pidAliveFn(record.pid)) {
    return { state: "dead", record, detail: `Process ${record.pid} is not alive` };
  }
  if (!record.reusable) {
    return {
      state: "blocked",
      reason: "not_reusable",
      record,
      detail: `Server '${safeName}' is marked reusable=false and cannot be shared`,
    };
  }
  const address = parseLoopbackServerUrl(record);
  if (!address.ok) {
    return {
      state: "blocked",
      reason: "not_loopback",
      record,
      detail: `Registry record for '${safeName}' points to ${address.detail}`,
    };
  }

  const live = await checkServerLiveness(record, options?.liveness);
  if (!live.alive) {
    const detail = live.detail ?? live.reason;
    if (live.reason === "health_unreachable") {
      return { state: "blocked", reason: "pid_alive_unverified", record, detail };
    }
    if (live.reason === "health_status") {
      return { state: "blocked", reason: "health_status", record, detail, statusCode: live.statusCode };
    }
    return {
      state: "blocked",
      reason: "instance_mismatch",
      record,
      detail,
      observedInstanceId: live.observedInstanceId,
    };
  }

  const readiness = await checkServerReadiness(record, address.baseUrl, options?.liveness);
  if (!readiness.ok) {
    return {
      state: "blocked",
      reason: readiness.reason,
      record: live.record,
      detail: readiness.detail,
      statusCode: readiness.statusCode,
      health: live.health,
    };
  }
  return { state: "ready", record: live.record, health: live.health };
}

/**
 * 历史兼容判定（非共享外部调用）：损坏、不可复用或无法验活的记录一律视为未命中，
 * 仅确认原进程已死时返回 `dead` 以便按原 `instanceId` 清理，随后允许覆盖写入。
 */
async function probeLegacyServer(
  name: string,
  options: { customHome?: string; liveness?: CheckServerLivenessOptions; requireReusable: boolean }
): Promise<SharedServerProbe> {
  const record = await readServerRecord(name, { customHome: options.customHome });
  if (!record) {
    return { state: "absent" };
  }
  if (options.requireReusable && !record.reusable) {
    return { state: "absent" };
  }
  const live = await checkServerLiveness(record, options.liveness);
  if (live.alive) {
    return { state: "ready", record: live.record, health: live.health };
  }
  if (live.reason === "pid_dead") {
    return { state: "dead", record, detail: live.detail ?? live.reason };
  }
  return { state: "absent" };
}

/** 探测结果中的阻塞原因转换为结构化诊断错误；调用方不得据此覆盖记录或启动第二个实例。 */
export function sharedServerBlockedError(
  name: string,
  probe: Extract<SharedServerProbe, { state: "blocked" }>
): ActionDockError {
  const record = probe.record;
  const details: Record<string, unknown> = { name, reason: probe.reason };
  if (record) {
    details.instanceId = record.instanceId;
    details.pid = record.pid;
  }
  if (probe.statusCode !== undefined) details.statusCode = probe.statusCode;
  if (probe.observedInstanceId !== undefined) details.observedInstanceId = probe.observedInstanceId;
  const psHint = "Inspect the instance with 'ad serve ps'";
  const logsHint = `Check 'ad serve ps' and 'ad serve logs ${name}'`;

  switch (probe.reason) {
    case "record_corrupt":
      return new ActionDockError(
        SERVER_ERROR,
        `Registry record for server '${name}' is corrupt (${probe.detail}); refusing to overwrite it or start a second instance`,
        details,
        undefined,
        `${psHint}; confirm no instance is running, then remove or repair '${name}.json' under ACTIONDOCK_HOME/.actiondock/servers`
      );
    case "not_reusable":
      return new ActionDockError(
        STORAGE_BUSY,
        `Server '${name}' (pid ${record?.pid}) is registered as a non-shared instance (reusable=false); refusing to start a shared instance with the same name`,
        details,
        undefined,
        `Stop it with 'ad serve stop ${name}' or use a different instance name`
      );
    case "not_loopback":
      return new ActionDockError(
        SERVER_ERROR,
        `Registry record for server '${name}' points to ${probe.detail}; refusing to send credentials`,
        details,
        undefined,
        `${psHint}; confirm the process at pid ${record?.pid} before removing the record`
      );
    case "pid_alive_unverified":
      return new ActionDockError(
        STORAGE_BUSY,
        `Process ${record?.pid} registered as server '${name}' is alive but could not be verified (${probe.detail}); refusing to start a second instance`,
        details,
        undefined,
        logsHint
      );
    case "health_status":
      return new ActionDockError(
        probe.statusCode === 401 || probe.statusCode === 403 ? UNAUTHORIZED : STORAGE_BUSY,
        `Server '${name}' (pid ${record?.pid}) rejected the health check (${probe.detail}); the registered token or address no longer matches`,
        details,
        undefined,
        `${psHint}; if the process is unrelated, stop it before retrying`
      );
    case "instance_mismatch":
      return new ActionDockError(
        STORAGE_BUSY,
        `Process ${record?.pid} registered as server '${name}' reports instance '${String(probe.observedInstanceId)}' instead of '${record?.instanceId}'; refusing to overwrite the record`,
        details,
        undefined,
        `${psHint}; the record will not be replaced automatically`
      );
    case "not_ready":
      return new ActionDockError(
        STORAGE_BUSY,
        `Server '${name}' (pid ${record?.pid}) is running but not ready (${probe.detail})`,
        details,
        undefined,
        `Check 'ad serve status ${name}'`
      );
    case "draining":
      return new ActionDockError(
        SERVICE_CLOSED,
        `Server '${name}' (pid ${record?.pid}) is draining or switching versions`,
        details,
        undefined,
        `Wait for the replacement instance or check 'ad serve status ${name}'; in-flight requests are not replayed`
      );
  }
}

/** 等待 Promise 或取消信号；取消只结束本次等待，被放弃的 Promise 继续自行结束。 */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

/** 后台拉起共享实例时必须剔除的调用方作用域变量：远端目标、一次性凭据、传输放宽与重启交接。 */
const CALLER_SCOPED_ENV_PATTERNS = [
  /^ACTIONDOCK_(PROFILE|SERVER_URL|TOKEN|RESTART_HANDOFF|ALLOW_INSECURE_HTTP|INSECURE|MCP_OPTIONS)$/,
  /^ACTIONDOCK_[A-Z0-9_]+_TOKEN$/,
];

/**
 * 构造后台共享实例的启动环境：保留宿主运行所需的系统与运行时配置（PATH、代理、Node 选项、安装策略等），
 * 剔除首个调用者的远端目标、凭据与一次性交接数据，避免带给其他技能。
 */
export function buildSharedServerLaunchEnv(
  baseEnv: NodeJS.ProcessEnv,
  options?: { customHome?: string }
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined || CALLER_SCOPED_ENV_PATTERNS.some((pattern) => pattern.test(key))) {
      continue;
    }
    env[key] = value;
  }
  env.ACTIONDOCK_SHARED_AUTO_STARTED = "1";
  if (options?.customHome) {
    env.ACTIONDOCK_HOME = options.customHome;
  }
  return env;
}

/**
 * 获取带心跳自动续期的异步服务启动锁（默认等待上限 60 秒）。
 */
export async function acquireServerStartupLock(
  name: string = LOCAL_SHARED_SERVER_NAME,
  options: ServerStartupLockOptions = {}
): Promise<FileLockHandle> {
  const lockPath = resolveServerLockPath(name, options.customHome);
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });

  return acquireFileLock(lockPath, {
    heartbeatMs: options.heartbeatMs ?? DEFAULT_FILE_LOCK_HEARTBEAT_MS,
    acquireTimeoutMs: options.acquireTimeoutMs ?? DEFAULT_SERVER_LOCK_TIMEOUT_MS,
    staleMs: options.staleMs ?? DEFAULT_FILE_LOCK_STALE_MS,
    retryDelayMs: options.retryDelayMs,
    // 优先依据 mtime 判定陈旧性，避免同进程多并发争用释放间隙误判为同 PID 残留锁并触发 STORAGE_BUSY
    mtimeFirst: true,
    clock: options.clock,
    signal: options.signal,
    metadata: {
      serverName: name,
    },
  });
}

/**
 * 启动后确认登记身份：磁盘无记录时写入 `startServer` 返回的记录（兼容自行返回记录的回调）；
 * 子进程已登记同一实例时不覆盖；记录已被其他进程变更时不得用过时快照覆盖，仅在其可复用时直接返回。
 */
async function confirmStartedRecord(
  name: string,
  startedRecord: ServerRegistryRecord,
  options: EnsureServerStartedOptions
): Promise<EnsureServerStartedResult> {
  const customHome = options.customHome;
  const current = await inspectServerRecord(name, { customHome });
  let record: ServerRegistryRecord;
  let wroteRecord = false;
  if (current.status === "missing") {
    await writeServerRecord(startedRecord, { customHome });
    record = startedRecord;
    wroteRecord = true;
  } else if (current.status === "corrupt") {
    throw new ActionDockError(
      SERVER_ERROR,
      `Registry record for server '${name}' became corrupt during startup (${current.detail}); the started instance '${startedRecord.instanceId}' (pid ${startedRecord.pid}) is left untouched`,
      { name, reason: "record_corrupt", instanceId: startedRecord.instanceId, pid: startedRecord.pid },
      undefined,
      "Inspect the record under ACTIONDOCK_HOME/.actiondock/servers and 'ad serve ps'"
    );
  } else if (current.record.instanceId === startedRecord.instanceId) {
    record = current.record;
  } else {
    // 先核对地址再决定是否发送该记录自带的令牌，与探测路径的口径一致
    const address = parseLoopbackServerUrl(current.record);
    const live = address.ok ? await checkServerLiveness(current.record, options.liveness) : undefined;
    if (live?.alive && current.record.reusable) {
      return { record: live.record, reused: true, health: live.health };
    }
    throw new ActionDockError(
      STORAGE_BUSY,
      `Registry record for server '${name}' changed to instance '${current.record.instanceId}' during startup` +
        `${address.ok ? "" : ` (points to ${address.detail})`}; refusing to overwrite it with '${startedRecord.instanceId}'`,
      {
        name,
        reason: address.ok ? "instance_mismatch" : "not_loopback",
        instanceId: current.record.instanceId,
        startedInstanceId: startedRecord.instanceId,
      },
      undefined,
      "Inspect the instance with 'ad serve ps'"
    );
  }

  const check = await checkServerLiveness(record, options.liveness);
  if (!check.alive) {
    if (wroteRecord) {
      await removeServerRecord(name, { customHome, expectedInstanceId: record.instanceId }).catch(() => {});
    }
    throw new ActionDockError(
      SERVER_ERROR,
      `Newly started server '${name}' failed post-start health verification (${check.reason}): ${check.detail || ""}`
    );
  }
  return { record: check.record, reused: false, health: check.health };
}

/**
 * 原子并发防重拉启动序列：
 * - 无锁快路径探测，已就绪直接复用；
 * - 未就绪时获取带心跳续期的 `<name>.lock`（等待上限默认 60 秒，取消即停止重试；中止恰逢获取成功时立即释放）；
 * - 持锁后二次探测：`shared` 模式使用与无锁路径相同的严格判断（坏记录/无法确认/禁止复用/排空中拒绝，
 *   死记录只按原 `instanceId` 清理）；历史模式把不可复用、损坏或无法验活的记录视为未命中；
 * - 执行 `startServer()`：`shared` 模式由真实子进程登记，本函数只在磁盘无记录时写入并确认启动身份；
 *   历史模式按返回值覆盖写入，`verifyAfterStart` 时验活并在失败时移除本次写入的记录；
 * - 调用方取消只结束自身等待：启动锁保留至启动任务自行结束，避免其他等待者在实例登记前拉起第二个实例。
 */
export async function ensureServerStartedWithLock(
  options: EnsureServerStartedOptions
): Promise<EnsureServerStartedResult> {
  const name = assertValidServerName(options.name ?? LOCAL_SHARED_SERVER_NAME);
  const signal = options.signal;
  signal?.throwIfAborted();
  const requireReusable = options.requireReusable !== false;
  const probe = (): Promise<SharedServerProbe> =>
    options.shared
      ? probeSharedServer(name, { customHome: options.customHome, liveness: options.liveness })
      : probeLegacyServer(name, { customHome: options.customHome, liveness: options.liveness, requireReusable });

  // 1. 无锁快路径
  const fast = await probe();
  if (fast.state === "ready") {
    return { record: fast.record, reused: true, health: fast.health };
  }

  // 2. 获取带心跳续期的异步启动锁
  const lockPromise = acquireServerStartupLock(name, options);
  let lock: FileLockHandle;
  try {
    lock = await raceAbort(lockPromise, signal);
  } catch (err) {
    // 被放弃的获取请求若稍后成功必须立即释放，不留残锁
    void lockPromise.then((handle) => handle.release()).catch(() => {});
    throw err;
  }

  let startTask: Promise<ServerRegistryRecord> | undefined;
  let startSettled = false;
  try {
    // 3. 持锁后二次探测
    const second = await probe();
    if (second.state === "ready") {
      return { record: second.record, reused: true, health: second.health };
    }
    if (second.state === "blocked") {
      throw sharedServerBlockedError(name, second);
    }
    if (second.state === "dead") {
      await removeServerRecord(name, {
        customHome: options.customHome,
        expectedInstanceId: second.record.instanceId,
      }).catch(() => {});
    }

    // 4. 拉起实例；启动任务不绑定调用方信号，必须在有限时间内自行结束
    startTask = Promise.resolve().then(() => options.startServer());
    const tracked = startTask.then(
      (result) => {
        startSettled = true;
        return result;
      },
      (err) => {
        startSettled = true;
        throw err;
      }
    );
    const startedRecord = await raceAbort(tracked, signal);
    if (startedRecord.name !== name) {
      throw new ActionDockError(
        INVALID_ARGUMENT,
        `Started server record name '${startedRecord.name}' does not match lock target '${name}'`
      );
    }
    if (options.shared) {
      return await confirmStartedRecord(name, startedRecord, options);
    }

    // 历史模式：按返回值覆盖写入；verifyAfterStart 时验活，失败移除本次写入的记录
    await writeServerRecord(startedRecord, { customHome: options.customHome });
    if (!options.verifyAfterStart) {
      return { record: startedRecord, reused: false };
    }
    const check = await checkServerLiveness(startedRecord, options.liveness);
    if (!check.alive) {
      await removeServerRecord(name, {
        customHome: options.customHome,
        expectedInstanceId: startedRecord.instanceId,
      }).catch(() => {});
      throw new ActionDockError(
        SERVER_ERROR,
        `Newly started server '${name}' failed post-start health verification (${check.reason}): ${check.detail || ""}`
      );
    }
    return { record: check.record, reused: false, health: check.health };
  } finally {
    if (startTask && !startSettled) {
      void startTask
        .catch(() => {})
        .then(() => lock.release())
        .catch(() => {});
    } else {
      await lock.release();
    }
  }
}

/**
 * 优雅停机清理：在关闭监听前按 `expectedInstanceId` 精准移除运行态文件，避免残留失效地址。
 */
export async function cleanupServerRuntimeFiles(
  name: string,
  options?: { customHome?: string; expectedInstanceId?: string }
): Promise<boolean> {
  return removeServerRecord(name, options);
}

/** 有界双文件轮转日志配置选项。 */
export interface RotatingFileLogWriterOptions {
  /** 主日志文件路径（备份文件固定为 `${filePath}.1`）。 */
  filePath: string;
  /** 单文件最大字节数（默认 5 MiB；双文件总磁盘上限不超过 2 * maxFileBytes）。 */
  maxFileBytes?: number;
}

/**
 * 有界双文件轮转日志写入器（`<name>.log` + `<name>.log.1`，默认单文件上限 5 MiB）。
 * 专为后台脱离终端运行的 `local-shared` 实例提供受控日志落盘，杜绝磁盘无限膨胀。
 */
export class RotatingFileLogWriter {
  public readonly filePath: string;
  public readonly backupPath: string;
  public readonly maxFileBytes: number;

  private handle?: FileHandle;
  private currentBytes = 0;
  private initialized = false;
  private closed = false;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: RotatingFileLogWriterOptions) {
    this.filePath = resolve(options.filePath);
    this.backupPath = `${this.filePath}.1`;
    this.maxFileBytes = Math.max(1, options.maxFileBytes ?? DEFAULT_ROTATING_LOG_MAX_BYTES);
  }

  /** 按服务名构造默认路径的轮转日志写入器。 */
  static forServer(
    name: string = LOCAL_SHARED_SERVER_NAME,
    options?: { customHome?: string; maxFileBytes?: number }
  ): RotatingFileLogWriter {
    return new RotatingFileLogWriter({
      filePath: resolveServerLogPath(name, options?.customHome),
      maxFileBytes: options?.maxFileBytes,
    });
  }

  /** 异步追加原始文本内容（串行入队，自动按单文件上限执行轮转）。 */
  write(text: string): Promise<void> {
    if (this.closed) {
      return Promise.resolve();
    }
    const rawBuf = Buffer.from(text, "utf8");
    const next = this.writeQueue.then(() => this.appendChunk(rawBuf));
    this.writeQueue = next.catch(() => {});
    return next;
  }

  /** 异步追加单行日志（自动补齐换行符）。 */
  writeLine(line: string): Promise<void> {
    return this.write(line.endsWith("\n") ? line : `${line}\n`);
  }

  /** 等待全部已入队日志落盘。 */
  async flush(): Promise<void> {
    await this.writeQueue;
  }

  /** 关闭文件句柄并等待在途写入完成。 */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.writeQueue.catch(() => {});
    await this.closeHandle();
  }

  private async ensureOpened(): Promise<void> {
    if (this.handle) return;
    const dir = dirname(this.filePath);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (!this.initialized) {
      try {
        const s = await stat(this.filePath);
        this.currentBytes = s.size;
      } catch {
        this.currentBytes = 0;
      }
      this.initialized = true;
    }
    this.handle = await open(this.filePath, "a", 0o600);
  }

  private async closeHandle(): Promise<void> {
    const h = this.handle;
    this.handle = undefined;
    if (h) {
      try {
        await h.close();
      } catch {}
    }
  }

  private async rotate(): Promise<void> {
    await this.closeHandle();
    try {
      await rename(this.filePath, this.backupPath);
    } catch (err: any) {
      if (err?.code === "EEXIST" || err?.code === "EPERM" || err?.code === "EACCES") {
        await rm(this.backupPath, { force: true });
        await rename(this.filePath, this.backupPath);
      } else if (err?.code !== "ENOENT") {
        throw err;
      }
    }
    this.currentBytes = 0;
    this.handle = await open(this.filePath, "a", 0o600);
  }

  private async appendChunk(chunk: Buffer): Promise<void> {
    if (chunk.byteLength === 0) return;
    await this.ensureOpened();

    // 若单条写入本身大于单文件上限，截取尾部 maxFileBytes 保证任何单文件永不越界
    const bounded =
      chunk.byteLength > this.maxFileBytes
        ? chunk.subarray(chunk.byteLength - this.maxFileBytes)
        : chunk;

    if (this.currentBytes > 0 && this.currentBytes + bounded.byteLength > this.maxFileBytes) {
      await this.rotate();
    }

    await this.handle!.write(bounded, 0, bounded.byteLength);
    this.currentBytes += bounded.byteLength;
  }
}

/**
 * 读取双文件轮转日志的聚合内容（先 `.log.1` 后 `.log`，支持按行数截尾，供 `ad serve logs` 使用）。
 */
export async function readRotatingServerLogs(
  filePath: string,
  options?: { maxLines?: number }
): Promise<string> {
  const resolved = resolve(filePath);
  const backup = `${resolved}.1`;
  let combined = "";

  try {
    combined += await readFile(backup, "utf-8");
  } catch (err: any) {
    if (err?.code !== "ENOENT") throw err;
  }

  try {
    combined += await readFile(resolved, "utf-8");
  } catch (err: any) {
    if (err?.code !== "ENOENT") throw err;
  }

  if (options?.maxLines !== undefined && options.maxLines >= 0) {
    if (options.maxLines === 0) return "";
    const lines = combined.split("\n");
    const hasTrailingNewline = combined.endsWith("\n");
    const contentLines = hasTrailingNewline ? lines.slice(0, -1) : lines;
    const sliced = contentLines.slice(-options.maxLines);
    return sliced.length > 0 ? sliced.join("\n") + (hasTrailingNewline ? "\n" : "") : "";
  }

  return combined;
}

/** 活跃连接与在途任务空闲追踪器选项。 */
export interface ServerIdleTrackerOptions {
  /** 活跃总数归零后的防抖宽限期（毫秒，默认 60000）。 */
  graceMs?: number;
  /** 是否启用空闲自退（按需拉起实例启用，显式 `ad serve --shared` 默认关闭）。 */
  enabled?: boolean;
  /** 宽限期满且全程活跃数为 0 时触发的优雅停机回调。 */
  onIdleTimeout: () => void | Promise<void>;
  /** 可选时钟源（测试用）。 */
  clock?: Clock;
}

/** 空闲追踪器状态快照。 */
export interface ServerIdleTrackerSnapshot {
  activeStreams: number;
  activeRequests: number;
  activeRuns: number;
  /** 有效与清理中的租约总数：跨调用资源仍被持有时不进入空闲计时 */
  activeLeases: number;
  totalActive: number;
  idleSince: number | null;
  graceTimerActive: boolean;
  triggered: boolean;
}

/**
 * 基于长连接通知流与在途请求/运行计数的零轮询空闲回收追踪器。
 *
 * 规则：
 * - 统计「活跃通知流连接数 + 在途 HTTP 请求与运行数」；
 * - 只要任一计数大于 0 即取消宽限定时器并保持存活；
 * - 活跃总数归零（或启用后显式调用 `arm()` 且当前为 0）时启动单次防抖宽限期（默认 60 秒）；
 * - 宽限期内持续归零则精确触发一次 `onIdleTimeout` 执行优雅停机。
 */
export class ServerIdleTracker {
  private readonly graceMs: number;
  private readonly enabled: boolean;
  private readonly onIdleTimeout: () => void | Promise<void>;
  private readonly clock: Clock;

  private activeStreams = 0;
  private activeRequests = 0;
  private activeRuns = 0;
  private activeLeases = 0;
  private idleSince: number | null = null;
  private timer?: NodeJS.Timeout;
  private triggered = false;
  private disposed = false;

  constructor(options: ServerIdleTrackerOptions) {
    this.graceMs = Math.max(0, options.graceMs ?? DEFAULT_SERVER_IDLE_GRACE_MS);
    this.enabled = options.enabled !== false;
    this.onIdleTimeout = options.onIdleTimeout;
    this.clock = options.clock ?? new SystemClock();
  }

  /** 登记一条活跃通知长流，返回幂等释放函数（重复调用不发生下溢）。 */
  acquireStream(): () => void {
    this.activeStreams += 1;
    this.cancelGraceTimer();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeStreams = Math.max(0, this.activeStreams - 1);
      this.maybeScheduleIdleTimeout();
    };
  }

  /** 登记一个在途 HTTP 请求，返回幂等释放函数（重复调用不发生下溢）。 */
  acquireRequest(): () => void {
    this.activeRequests += 1;
    this.cancelGraceTimer();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeRequests = Math.max(0, this.activeRequests - 1);
      this.maybeScheduleIdleTimeout();
    };
  }

  /** 从宿主接收活跃根任务数，异步票据响应后仍保留任务的活跃状态。 */
  setActiveRuns(active: number): void {
    this.activeRuns = active;
    this.maybeScheduleIdleTimeout();
  }

  /** 从租约表接收有效与清理中的租约数：两次调用之间仍被持有的资源阻止空闲退出。 */
  setActiveLeases(active: number): void {
    this.activeLeases = Math.max(0, active);
    this.maybeScheduleIdleTimeout();
  }

  private get totalActive(): number {
    return this.activeStreams + this.activeRequests + this.activeRuns + this.activeLeases;
  }

  /** 若当前活跃数为 0 且已启用空闲自退，立即启动宽限期计时。 */
  arm(): void {
    this.maybeScheduleIdleTimeout();
  }

  /** 读取当前活跃连接与计时状态快照。 */
  getSnapshot(): ServerIdleTrackerSnapshot {
    return {
      activeStreams: this.activeStreams,
      activeRequests: this.activeRequests,
      activeRuns: this.activeRuns,
      activeLeases: this.activeLeases,
      totalActive: this.totalActive,
      idleSince: this.idleSince,
      graceTimerActive: this.timer !== undefined,
      triggered: this.triggered,
    };
  }

  /** 销毁追踪器并取消待触发的宽限定时器。 */
  dispose(): void {
    this.disposed = true;
    this.cancelGraceTimer();
  }

  private cancelGraceTimer(): void {
    this.idleSince = null;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private maybeScheduleIdleTimeout(): void {
    if (!this.enabled || this.disposed || this.triggered) {
      return;
    }
    if (this.totalActive > 0) {
      this.cancelGraceTimer();
      return;
    }
    if (this.timer) {
      return;
    }
    this.idleSince = this.clock.now().getTime();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.disposed || this.triggered) return;
      if (this.totalActive > 0) {
        this.idleSince = null;
        return;
      }
      this.triggered = true;
      void Promise.resolve(this.onIdleTimeout()).catch(() => {});
    }, this.graceMs);
    this.timer.unref?.();
  }
}
