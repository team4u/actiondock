import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { mkdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isProcessAlive } from "../utils";
import { type Clock, SystemClock } from "./clock";
import { ActionDockError, STORAGE_BUSY, TIMEOUT } from "../errors";

const defaultClock: Clock = new SystemClock();

export const DEFAULT_FILE_LOCK_STALE_MS = 10000;
export const DEFAULT_FILE_LOCK_ACQUIRE_TIMEOUT_MS = 15000;
export const DEFAULT_FILE_LOCK_RETRY_DELAY_MS = 25;
export const DEFAULT_FILE_LOCK_HEARTBEAT_MS = 3000;

/**
 * 心跳连续失败释放阈值：达到该次数后持有者主动停止续期并释放锁，
 * 避免能被感知的故障退化为不可诊断的静默破锁。
 */
const HEARTBEAT_FAILURE_RELEASE_THRESHOLD = 3;

export const LOCK_METADATA_FILE = "metadata.json";

/**
 * 锁元数据临时文件路径：文件名含进程号与随机片段，
 * 确保同进程内多次写入及跨进程并发写入互不冲突。
 * 临时文件固定生成在锁目录内，与目标文件同文件系统，保证 rename 原子性。
 */
function lockTempPathFor(metaPath: string): string {
  return join(dirname(metaPath), `meta.tmp.${process.pid}.${randomUUID().slice(0, 8)}`);
}

export interface FileLockMetadata {
  pid: number;
  token: string;
  createdAt: string;
  sessionToken?: string;
  lockToken?: string;
  [key: string]: unknown;
}

export interface FileLockOptions {
  staleMs?: number;
  acquireTimeoutMs?: number;
  retryDelayMs?: number;
  heartbeatMs?: number;
  metadata?: Record<string, unknown>;
  mtimeFirst?: boolean;
  createLockError?: (message: string) => Error;
  assertHolderReclaimable?: (metadata: FileLockMetadata) => void;
  clock?: Clock;
}

export interface FileLockHandle {
  lockPath: string;
  metadata: FileLockMetadata;
  release(): void | Promise<void>;
}

const activeLockPaths = new Set<string>();

export interface LockDriver<T> {
  mkdir(path: string, options?: { mode?: number; recursive?: boolean }): T;
  rmdir(path: string, options?: { recursive?: boolean; force?: boolean }): T;
  readFile(path: string, encoding: "utf-8"): T;
  writeFile(path: string, data: string, options?: { mode?: number }): T;
  rename(oldPath: string, newPath: string): T;
  stat(path: string): T;
  unlink(path: string): T;
  delay(ms: number): T;
  timeExceeded(deadline: number): boolean;
  setInterval?(fn: () => void, ms: number): NodeJS.Timeout;
}

export const syncLockDriver: LockDriver<any> = {
  mkdir: (path, opts) => mkdirSync(path, opts),
  rmdir: (path, opts) => rmSync(path, opts as any),
  readFile: (path, enc) => readFileSync(path, enc),
  writeFile: (path, data, opts) => writeFileSync(path, data, opts),
  rename: (oldPath, newPath) => renameSync(oldPath, newPath),
  stat: (path) => statSync(path),
  unlink: (path) => rmSync(path, { force: true }),
  delay: () => {},
  timeExceeded: () => false,
};

export const asyncLockDriver: LockDriver<Promise<any>> = {
  mkdir: (path, opts) => mkdir(path, opts),
  rmdir: (path, opts) => rm(path, opts as any),
  readFile: (path, enc) => readFile(path, enc),
  writeFile: (path, data, opts) => writeFile(path, data, opts),
  rename: (oldPath, newPath) => rename(oldPath, newPath),
  stat: (path) => stat(path),
  unlink: (path) => rm(path, { force: true }),
  delay: (ms) => new Promise(resolve => setTimeout(resolve, ms)),
  timeExceeded: (deadline) => Date.now() >= deadline,
  setInterval: (fn, ms) => setInterval(fn, ms),
};

/**
 * 状态机运行器（同步）：注入任意 fs 操作驱动，逐个执行机器产出的探测/操作回调。
 * 驱动类型不作约束，供 file-lock 及其余模块（链接包收集、包图构建等）
 * 以同一份状态机产出同步与异步两个变体。
 */
export function runSync<T>(driver: unknown, machine: Generator<any, T, any>): T {
  let result = machine.next();
  while (!result.done) {
    try {
      const value = result.value(driver);
      result = machine.next(value);
    } catch (err) {
      result = machine.throw(err);
    }
  }
  return result.value;
}

/**
 * 状态机运行器（异步）：注入异步 fs 操作驱动，逐个 await 机器产出的探测/操作回调。
 */
export async function runAsync<T>(driver: unknown, machine: Generator<any, T, any>): Promise<T> {
  let result = machine.next();
  while (!result.done) {
    try {
      const value = await result.value(driver);
      result = machine.next(value);
    } catch (err) {
      result = machine.throw(err);
    }
  }
  return result.value;
}

function* readLockMetadataMachine(lockPath: string): Generator<any, FileLockMetadata | undefined, any> {
  let isDir = false;
  try {
    const s = yield (d: LockDriver<any>) => d.stat(lockPath);
    isDir = s.isDirectory();
  } catch {
    return undefined;
  }
  const targetFile = isDir ? join(lockPath, LOCK_METADATA_FILE) : lockPath;
  try {
    const raw = yield (d: LockDriver<any>) => d.readFile(targetFile, "utf-8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      return parsed as FileLockMetadata;
    }
  } catch {
    // 忽略异常
  }
  return undefined;
}

export async function readLockMetadata(lockPath: string): Promise<FileLockMetadata | undefined> {
  return runAsync(asyncLockDriver, readLockMetadataMachine(lockPath));
}

export function readLockMetadataSync(lockPath: string): FileLockMetadata | undefined {
  return runSync(syncLockDriver, readLockMetadataMachine(lockPath));
}

function* checkIsStaleLock(lockPath: string, staleMs: number, options: FileLockOptions | undefined, clock: Clock): Generator<any, boolean, any> {
  const effectiveClock = options?.clock ?? clock;
  let lockAgeMs: number;
  try {
    const s = yield (d: LockDriver<any>) => d.stat(lockPath);
    lockAgeMs = effectiveClock.now().getTime() - s.mtimeMs;
  } catch (err: any) {
    throw err;
  }

  if (options?.mtimeFirst && lockAgeMs <= staleMs) {
    return false;
  }

  const metadata = yield* readLockMetadataMachine(lockPath);

  if (options?.assertHolderReclaimable && metadata) {
    options.assertHolderReclaimable(metadata);
  }

  if (metadata === undefined) {
    if (lockAgeMs <= staleMs) {
      return false;
    }
    return true;
  }

  if (typeof metadata.pid === "number") {
    if (metadata.pid === process.pid) {
      return !activeLockPaths.has(resolve(lockPath));
    }
    return !isProcessAlive(metadata.pid);
  }

  return lockAgeMs > staleMs;
}

export async function isStaleLock(
  lockPath: string,
  staleMs: number = DEFAULT_FILE_LOCK_STALE_MS,
  options?: FileLockOptions,
  clock?: Clock
): Promise<boolean> {
  return runAsync(asyncLockDriver, checkIsStaleLock(lockPath, staleMs, options, clock ?? defaultClock));
}

export function isStaleLockSync(
  lockPath: string,
  staleMs: number = DEFAULT_FILE_LOCK_STALE_MS,
  options?: FileLockOptions,
  clock?: Clock
): boolean {
  return runSync(syncLockDriver, checkIsStaleLock(lockPath, staleMs, options, clock ?? defaultClock));
}

export function isLockHeld(lockPath: string, excludeSelf = true, clock?: Clock): boolean {
  if (!existsSync(lockPath)) return false;
  const effectiveClock = clock ?? defaultClock;
  try {
    const meta = readLockMetadataSync(lockPath);
    if (meta && typeof meta.pid === "number") {
      if (excludeSelf && meta.pid === process.pid) {
        return false;
      }
      return isProcessAlive(meta.pid);
    }
    const stat = statSync(lockPath);
    return effectiveClock.now().getTime() - stat.mtimeMs < DEFAULT_FILE_LOCK_STALE_MS;
  } catch {
    return false;
  }
}

/**
 * 判定锁是否被其他活跃进程持有（异步版，决策语义与同步版完全一致）。
 * 元数据读取与状态探测走驱动异步实现，不阻塞事件循环。
 */
export async function isLockHeldAsync(
  lockPath: string,
  excludeSelf = true,
  clock?: Clock
): Promise<boolean> {
  const effectiveClock = clock ?? defaultClock;
  try {
    const meta = await readLockMetadata(lockPath);
    if (meta && typeof meta.pid === "number") {
      if (excludeSelf && meta.pid === process.pid) {
        return false;
      }
      return isProcessAlive(meta.pid);
    }
    const s = await stat(lockPath);
    return effectiveClock.now().getTime() - s.mtimeMs < DEFAULT_FILE_LOCK_STALE_MS;
  } catch {
    return false;
  }
}

function* safeReleaseMachine(lockPath: string, expectedToken?: string, expectedSessionToken?: string): Generator<any, void, any> {
  try {
    const meta = yield* readLockMetadataMachine(lockPath);
    if (meta) {
      if (expectedSessionToken && meta.sessionToken && meta.sessionToken !== expectedSessionToken) return;
      if (expectedToken && meta.token && meta.token !== expectedToken) return;
    }
    yield (d: LockDriver<any>) => d.rmdir(lockPath, { recursive: true, force: true });
  } catch {
    // 忽略释放异常
  }
}

export async function safeReleaseFileLock(
  lockPath: string,
  expectedToken?: string,
  expectedSessionToken?: string
): Promise<void> {
  return runAsync(asyncLockDriver, safeReleaseMachine(lockPath, expectedToken, expectedSessionToken));
}

export function safeReleaseFileLockSync(
  lockPath: string,
  expectedToken?: string,
  expectedSessionToken?: string
): void {
  return runSync(syncLockDriver, safeReleaseMachine(lockPath, expectedToken, expectedSessionToken));
}

function* checkIsReclaimGuardActive(reclaimPath: string, staleMs: number, clock: Clock): Generator<any, boolean, any> {
  try {
    const raw = yield (d: LockDriver<any>) => d.readFile(join(reclaimPath, "reclaim.json"), "utf-8");
    const meta = JSON.parse(raw);
    if (typeof meta.pid === "number") {
      const age = clock.now().getTime() - (meta.createdAt ?? 0);
      if (age < staleMs && isProcessAlive(meta.pid)) return true;
    }
  } catch {}
  try {
    const s = yield (d: LockDriver<any>) => d.stat(reclaimPath);
    return clock.now().getTime() - s.mtimeMs < staleMs;
  } catch {
    return false;
  }
}

function* tryAcquireReclaimGuard(reclaimPath: string, staleMs: number, clock: Clock): Generator<any, boolean, any> {
  try {
    yield (d: LockDriver<any>) => d.mkdir(reclaimPath, { mode: 0o700 });
    yield (d: LockDriver<any>) => d.writeFile(
      join(reclaimPath, "reclaim.json"),
      JSON.stringify({ pid: process.pid, createdAt: clock.now().getTime() }),
      { mode: 0o600 }
    );
    return true;
  } catch (err: any) {
    if (err.code !== "EEXIST") throw err;
  }

  const active = yield* checkIsReclaimGuardActive(reclaimPath, staleMs, clock);
  if (!active) {
    try {
      yield (d: LockDriver<any>) => d.rmdir(reclaimPath, { recursive: true, force: true });
      yield (d: LockDriver<any>) => d.mkdir(reclaimPath, { mode: 0o700 });
      yield (d: LockDriver<any>) => d.writeFile(
        join(reclaimPath, "reclaim.json"),
        JSON.stringify({ pid: process.pid, createdAt: clock.now().getTime() }),
        { mode: 0o600 }
      );
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

function* acquireLockMachine(
  lockPath: string,
  options: FileLockOptions | undefined,
  isAsync: boolean
): Generator<any, FileLockHandle, any> {
  const clock = options?.clock ?? defaultClock;
  const staleMs = options?.staleMs ?? DEFAULT_FILE_LOCK_STALE_MS;
  const acquireTimeoutMs = options?.acquireTimeoutMs ?? DEFAULT_FILE_LOCK_ACQUIRE_TIMEOUT_MS;
  const retryDelayMs = options?.retryDelayMs ?? DEFAULT_FILE_LOCK_RETRY_DELAY_MS;
  const heartbeatMs = options?.heartbeatMs ?? DEFAULT_FILE_LOCK_HEARTBEAT_MS;
  const deadline = clock.monotonic() + acquireTimeoutMs;

  const resolvedPath = resolve(lockPath);
  const reclaimPath = `${lockPath}.reclaim`;
  const parentDir = dirname(lockPath);

  try {
    yield (d: LockDriver<any>) => d.mkdir(parentDir, { recursive: true });
  } catch {}

  let token = "";
  let metadata: FileLockMetadata | undefined;
  let reclaimMetadataWritten = false;

  let acquired = false;
  while (!acquired) {
    const guardActive = yield* checkIsReclaimGuardActive(reclaimPath, staleMs, clock);
    if (guardActive) {
      if (!isAsync) {
        if (options?.createLockError) {
          throw options.createLockError(`Lock '${lockPath}' is currently being reclaimed by another active process`);
        }
        throw new ActionDockError(STORAGE_BUSY, `Lock '${lockPath}' is currently being reclaimed by another active process`);
      }
    } else {
      try {
        yield (d: LockDriver<any>) => d.mkdir(lockPath, { mode: 0o700 });
        activeLockPaths.add(resolvedPath);
        acquired = true;
      } catch (err: any) {
        if (err.code !== "EEXIST") {
          throw err;
        }
      }
    }

    if (!acquired) {
      let stale = false;
      try {
        stale = yield* checkIsStaleLock(lockPath, staleMs, options, clock);
      } catch (err: any) {
        if (err.code !== "ENOENT") throw err;
      }

      if (stale) {
        const guardAcquired = yield* tryAcquireReclaimGuard(reclaimPath, staleMs, clock);
        if (!guardAcquired) {
          if (!isAsync) {
            if (options?.createLockError) {
              throw options.createLockError(`Lock '${lockPath}' is currently held by another active process`);
            }
            throw new ActionDockError(STORAGE_BUSY, `Lock '${lockPath}' is currently held by another active process`);
          }
        } else {
          try {
            let stillStale = false;
            try {
              stillStale = yield* checkIsStaleLock(lockPath, staleMs, options, clock);
            } catch (err: any) {
              if (err.code === "ENOENT") stillStale = true;
              else throw err;
            }

            if (!stillStale) {
              if (options?.createLockError) {
                throw options.createLockError(`Lock '${lockPath}' is currently held by another active process`);
              }
              throw new ActionDockError(STORAGE_BUSY, `Lock '${lockPath}' is currently held by another active process`);
            }

            let isDir = false;
            try {
              const s = yield (d: LockDriver<any>) => d.stat(lockPath);
              isDir = s.isDirectory();
            } catch {}

            // 所有权仲裁：陈旧目录在守卫独占保护下不可能被他人新建，可直接接管；
            // 陈旧单文件被 unlink 后存在创建间隙，仅当本回收者亲自 mkdir 成功才可宣称所有权，
            // 否则主锁已被他人在守卫外真实创建，严禁覆盖现存元数据或删除赢家
            let mainLockClaimable = isDir;
            if (!isDir) {
              try {
                yield (d: LockDriver<any>) => d.unlink(lockPath);
              } catch {}
              try {
                yield (d: LockDriver<any>) => d.mkdir(lockPath, { mode: 0o700 });
                mainLockClaimable = true;
              } catch (err: any) {
                if (err.code !== "EEXIST") throw err;
              }
              if (!mainLockClaimable && !isAsync) {
                // 同步语义：主锁已被他人真实创建，当轮快速失败，不得向调用方泄露原始 EEXIST
                if (options?.createLockError) {
                  throw options.createLockError(`Lock '${lockPath}' is currently held by another active process`);
                }
                throw new ActionDockError(STORAGE_BUSY, `Lock '${lockPath}' is currently held by another active process`);
              }
            }

            if (mainLockClaimable) {
              // 在接管守卫独占保护下写入并核验元数据，杜绝外部并发读取到残余陈旧元数据
              token = randomUUID();
              metadata = {
                pid: process.pid,
                createdAt: clock.now().toISOString(),
                ...options?.metadata,
                token,
              };

              const metaPath = join(lockPath, LOCK_METADATA_FILE);
              const tmpPath = lockTempPathFor(metaPath);
              yield (d: LockDriver<any>) => d.writeFile(tmpPath, JSON.stringify(metadata, null, 2), { mode: 0o600 });
              yield (d: LockDriver<any>) => d.rename(tmpPath, metaPath);

              const raw = yield (d: LockDriver<any>) => d.readFile(metaPath, "utf-8");
              const verify = JSON.parse(raw);
              if (verify?.token !== token) {
                if (options?.createLockError) {
                  throw options.createLockError(`Failed to verify acquired lock ownership in '${lockPath}'`);
                }
                throw new ActionDockError(STORAGE_BUSY, `Failed to verify acquired lock ownership in '${lockPath}'`);
              }

              activeLockPaths.add(resolvedPath);
              acquired = true;
              reclaimMetadataWritten = true;
            }
          } finally {
            try {
              yield (d: LockDriver<any>) => d.rmdir(reclaimPath, { recursive: true, force: true });
            } catch {}
          }
        }
      }
    }

    if (!acquired) {
      if (isAsync) {
        const exceeded = clock.monotonic() >= deadline;
        if (exceeded) {
          if (options?.createLockError) {
            throw options.createLockError(`Failed to acquire lock '${lockPath}' within ${acquireTimeoutMs}ms`);
          }
          throw new ActionDockError(TIMEOUT, `Failed to acquire lock '${lockPath}' within ${acquireTimeoutMs}ms`);
        }
        yield () => clock.sleep(retryDelayMs);
      } else {
        if (options?.createLockError) {
          throw options.createLockError(`Lock '${lockPath}' is currently held by another active process`);
        }
        throw new ActionDockError(STORAGE_BUSY, `Lock '${lockPath}' is currently held by another active process`);
      }
    }
  }

  if (!reclaimMetadataWritten) {
    token = randomUUID();
    metadata = {
      pid: process.pid,
      createdAt: clock.now().toISOString(),
      ...options?.metadata,
      token,
    };

    const metaPath = join(lockPath, LOCK_METADATA_FILE);
    const tmpPath = lockTempPathFor(metaPath);

    try {
      yield (d: LockDriver<any>) => d.writeFile(tmpPath, JSON.stringify(metadata, null, 2), { mode: 0o600 });
      yield (d: LockDriver<any>) => d.rename(tmpPath, metaPath);

      const raw = yield (d: LockDriver<any>) => d.readFile(metaPath, "utf-8");
      const verify = JSON.parse(raw);
      if (verify?.token !== token) {
        throw new Error("Lock metadata verification failed");
      }
    } catch (err) {
      activeLockPaths.delete(resolvedPath);
      try {
        yield (d: LockDriver<any>) => d.rmdir(lockPath, { recursive: true, force: true });
      } catch {}

      if (options?.createLockError) {
        throw options.createLockError(`Failed to write or verify lock metadata for '${lockPath}'`);
      }
      throw new ActionDockError(STORAGE_BUSY, `Failed to write or verify lock metadata for '${lockPath}'`);
    }
  }

  let released = false;
  let timer: NodeJS.Timeout | undefined;
  const release = () => {
    if (released) return;
    released = true;
    if (timer) {
      clearInterval(timer);
    }
    activeLockPaths.delete(resolvedPath);
  };

  if (isAsync && heartbeatMs > 0) {
    timer = yield (d: LockDriver<any>) => {
      if (d.setInterval) {
        let consecutiveFailures = 0;
        let failureReported = false;
        return d.setInterval(() => {
          const now = clock.now();
          utimes(lockPath, now, now)
            .then(() => {
              consecutiveFailures = 0;
            })
            .catch((err: any) => {
              consecutiveFailures++;
              const reason = err instanceof Error ? err.message : String(err);
              // 心跳失败去重告警：仅首次失败输出诊断原因，避免持续失败刷屏；
              // 磁盘满、权限变化等故障不再零诊断输出
              if (!failureReported) {
                failureReported = true;
                console.warn(
                  `[actiondock] file lock heartbeat failed on '${lockPath}' (holder will release the lock after ${HEARTBEAT_FAILURE_RELEASE_THRESHOLD} consecutive failures): ${reason}`
                );
              }
              // 连续失败超过阈值时主动释放锁：持有者停止续期并可感知故障，
              // 而非静默等待 mtime 停更后被其他进程按陈旧锁回收后并发进入临界区
              if (consecutiveFailures >= HEARTBEAT_FAILURE_RELEASE_THRESHOLD) {
                console.warn(
                  `[actiondock] file lock heartbeat on '${lockPath}' failed ${consecutiveFailures} consecutive times; holder has stopped renewing and released the lock`
                );
                release();
              }
            });
        }, heartbeatMs);
      }
    };
    if (timer?.unref) {
      timer.unref();
    }
  }

  return {
    lockPath,
    metadata: metadata!,
    release,
  };
}

export function acquireFileLockSync(
  lockPath: string,
  options?: FileLockOptions
): FileLockHandle {
  const handle = runSync(syncLockDriver, acquireLockMachine(lockPath, options, false));
  const origRelease = handle.release;
  handle.release = () => {
    origRelease();
    safeReleaseFileLockSync(lockPath, handle.metadata.token, handle.metadata.sessionToken);
  };
  return handle;
}

export async function acquireFileLock(
  lockPath: string,
  options?: FileLockOptions
): Promise<FileLockHandle> {
  const handle = await runAsync(asyncLockDriver, acquireLockMachine(lockPath, options, true));
  const origRelease = handle.release;
  handle.release = async () => {
    origRelease();
    await safeReleaseFileLock(lockPath, handle.metadata.token, handle.metadata.sessionToken);
  };
  return handle;
}

export async function withFileLock<T>(
  lockPath: string,
  fn: () => T | Promise<T>,
  options?: FileLockOptions
): Promise<T> {
  const lock = await acquireFileLock(lockPath, options);
  try {
    return await fn();
  } finally {
    await lock.release();
  }
}
