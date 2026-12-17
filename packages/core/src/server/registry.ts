import { randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, open, readdir, readFile, rename, rm, stat, type FileHandle } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { ActionDockError, INVALID_ARGUMENT } from "../errors";
import { writeJsonAtomic } from "../storage/atomic-json";
import { type Clock, SystemClock } from "../storage/clock";
import {
  acquireFileLock,
  DEFAULT_FILE_LOCK_HEARTBEAT_MS,
  DEFAULT_FILE_LOCK_STALE_MS,
  type FileLockHandle,
} from "../storage/file-lock";
import { assertPathWithinRoot, getActionDockHome, isProcessAlive } from "../utils";

/** 本机共享聚合服务默认实例名。 */
export const LOCAL_SHARED_SERVER_NAME = "local-shared";

/** 运行态记录文件 Schema 版本。 */
export const SERVER_REGISTRY_VERSION = "1" as const;

/** 启动锁默认最长等待时间（60 秒）。 */
export const DEFAULT_SERVER_LOCK_TIMEOUT_MS = 60_000;

/** `/health` 短超时验活默认时限（毫秒）。 */
export const DEFAULT_HEALTH_CHECK_TIMEOUT_MS = 1_500;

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
}

/** 并发防重拉启动编排选项。 */
export interface EnsureServerStartedOptions extends ServerStartupLockOptions {
  name?: string;
  /** 是否仅复用标记 `reusable: true` 的实例（默认 true）。 */
  requireReusable?: boolean;
  liveness?: CheckServerLivenessOptions;
  /** 仅在持锁且二次验活仍未存活时调用，用于实际拉起服务并返回运行态记录。 */
  startServer: () => Promise<ServerRegistryRecord>;
  /** 写入运行态记录后是否立即做一次验活核对（默认 false，由调用方或 startServer 保证就绪）。 */
  verifyAfterStart?: boolean;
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

/**
 * 读取指定服务实例的运行态记录；文件不存在或内容损坏时返回 undefined。
 */
export async function readServerRecord(
  name: string,
  options?: { customHome?: string }
): Promise<ServerRegistryRecord | undefined> {
  const filePath = resolveServerRecordPath(name, options?.customHome);
  let raw: string;
  try {
    raw = await readFile(filePath, "utf-8");
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      return undefined;
    }
    throw err;
  }

  try {
    const parsed = JSON.parse(raw);
    return isValidServerRegistryRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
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
 * - 第二步：向 `<record.url>/health` 发起短超时 HTTP GET，校验响应 200 且返回体 `instanceId` 与记录一致（防 OS PID 复用误判）。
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
      signal: controller.signal,
    });

    if (!res.ok) {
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
    metadata: {
      serverName: name,
    },
  });
}

/**
 * 原子并发防重拉启动序列：
 * - 无锁快路径探测并验活；
 * - 未存活时获取带心跳续期的 `local-shared.lock`（默认等待上限 60 秒）；
 * - 持锁后二次验活（防止多客户端并发拉起重复实例）；
 * - 仍未存活时执行 `startServer()` 并原子落盘 `<name>.json`；
 * - 始终在 `finally` 中释放启动锁。
 */
export async function ensureServerStartedWithLock(
  options: EnsureServerStartedOptions
): Promise<{ record: ServerRegistryRecord; reused: boolean }> {
  const name = assertValidServerName(options.name ?? LOCAL_SHARED_SERVER_NAME);
  const requireReusable = options.requireReusable !== false;

  const tryReuseExisting = async (): Promise<ServerRegistryRecord | undefined> => {
    const existing = await readServerRecord(name, { customHome: options.customHome });
    if (!existing) return undefined;
    if (requireReusable && !existing.reusable) return undefined;
    const live = await checkServerLiveness(existing, options.liveness);
    return live.alive ? live.record : undefined;
  };

  // 1. 无锁快路径
  const fastHit = await tryReuseExisting();
  if (fastHit) {
    return { record: fastHit, reused: true };
  }

  // 2. 获取带心跳续期的异步启动锁
  const lock = await acquireServerStartupLock(name, options);
  try {
    // 3. 持锁后二次验活
    const secondHit = await tryReuseExisting();
    if (secondHit) {
      return { record: secondHit, reused: true };
    }

    // 4. 拉起实例并原子落盘
    const startedRecord = await options.startServer();
    if (startedRecord.name !== name) {
      throw new ActionDockError(
        INVALID_ARGUMENT,
        `Started server record name '${startedRecord.name}' does not match lock target '${name}'`
      );
    }
    await writeServerRecord(startedRecord, { customHome: options.customHome });

    if (options.verifyAfterStart) {
      const check = await checkServerLiveness(startedRecord, options.liveness);
      if (!check.alive) {
        await removeServerRecord(name, {
          customHome: options.customHome,
          expectedInstanceId: startedRecord.instanceId,
        });
        throw new ActionDockError(
          "SERVER_ERROR",
          `Newly started server '${name}' failed post-start health verification (${check.reason}): ${check.detail || ""}`
        );
      }
    }

    return { record: startedRecord, reused: false };
  } finally {
    await lock.release();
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
