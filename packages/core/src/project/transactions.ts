import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { join } from "node:path";
import {
  acquireFileLock,
  acquireFileLockSync,
  isLockHeld,
  isLockHeldAsync,
  runAsync,
  runSync,
  type FileLockOptions,
} from "../storage/file-lock";
import { isProcessAlive, pathExistsAsync } from "../utils";
import {
  detectLockfilesAsync,
  isAutoInstallAllowed,
  type LockfilePresence,
} from "./dependencies";
import { ActionDockError, PROJECT_BUSY, PROJECT_RECOVERY_REQUIRED } from "../errors";
import { LOCKFILE_NAME } from "./lockfile";
import { MANIFEST_FILE_NAME } from "./manifest";
import { runPackageManager } from "./package-manager";

export const SNAPSHOT_TRACKED_FILES = [
  "package.json",
  MANIFEST_FILE_NAME,
  LOCKFILE_NAME,
  "package-lock.json",
  "npm-shrinkwrap.json",
  "bun.lock",
  "bun.lockb",
  "pnpm-lock.yaml",
  "yarn.lock",
] as const;

const LOCK_DIR_NAME = "project.lock";

export interface TransactionFileRecord {
  name: string;
  existed: boolean;
}

export interface TransactionMetadata {
  id: string;
  status: "pending" | "committed" | "rolled_back";
  createdAt: number;
  description?: string;
  files: TransactionFileRecord[];
}

export interface ProjectTransaction {
  id: string;
  projectRoot: string;
  description?: string;
  commit(): Promise<void>;
  rollback(options?: { frozenInstall?: boolean }): Promise<void>;
  releaseLock(): void;
}

/**
 * 检查项目修改锁 .actiondock/project.lock 是否存在且持有者 PID 处于存活状态。
 *
 * @param projectRoot 项目根目录
 * @param excludeSelf 是否排除当前进程本身（默认为 true，即仅当其他活跃进程持锁时判定为锁被占用）
 */
export function isProjectLockHeld(projectRoot: string, excludeSelf = true): boolean {
  return isLockHeld(join(projectRoot, ".actiondock", LOCK_DIR_NAME), excludeSelf);
}

/**
 * 检查项目修改锁是否被其他活跃进程持有（异步入口，不阻塞事件循环）。
 */
export async function isProjectLockHeldAsync(projectRoot: string, excludeSelf = true): Promise<boolean> {
  return isLockHeldAsync(join(projectRoot, ".actiondock", LOCK_DIR_NAME), excludeSelf);
}

function createProjectLockConfig(
  projectRoot: string,
  options: { sessionToken?: string; acquireTimeoutMs?: number } = {}
): { metaDir: string; lockPath: string; lockOptions: FileLockOptions } {
  const metaDir = join(projectRoot, ".actiondock");
  return {
    metaDir,
    lockPath: join(metaDir, LOCK_DIR_NAME),
    lockOptions: {
      metadata: {
        pid: process.pid,
        sessionToken: options.sessionToken || randomUUID(),
        lockToken: randomUUID(),
        createdAt: Date.now(),
      },
      createLockError() {
        return new ActionDockError(
          PROJECT_BUSY,
          `PROJECT_BUSY: Project modification lock is held by another process. Another command is running in ${projectRoot}.`
        );
      },
      assertHolderReclaimable(info) {
        const holderPid = info.pid as number | undefined;
        if (holderPid && isProcessAlive(holderPid)) {
          throw new ActionDockError(
            PROJECT_BUSY,
            `PROJECT_BUSY: Project modification lock is held by PID ${holderPid}. Another command is running in ${projectRoot}.`
          );
        }
      },
    },
  };
}

/**
 * 获取工程修改排他锁（.actiondock/project.lock）。
 */
export function acquireProjectLock(
  projectRoot: string,
  options: { sessionToken?: string; acquireTimeoutMs?: number } = {}
): () => void {
  const { metaDir, lockPath, lockOptions } = createProjectLockConfig(projectRoot, options);
  if (!existsSync(metaDir)) {
    mkdirSync(metaDir, { recursive: true });
  }
  const handle = acquireFileLockSync(lockPath, lockOptions);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    handle.release();
  };
}

/**
 * 获取工程修改排他锁的异步变体（不阻塞事件循环，锁语义与同步版一致）。
 */
export async function acquireProjectLockAsync(
  projectRoot: string,
  options: { sessionToken?: string; acquireTimeoutMs?: number } = {}
): Promise<() => Promise<void>> {
  const { metaDir, lockPath, lockOptions } = createProjectLockConfig(projectRoot, options);
  await fsPromises.mkdir(metaDir, { recursive: true });
  const handle = await acquireFileLock(lockPath, lockOptions);
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    await handle.release();
  };
}

/**
 * 依据锁文件归属推导恢复安装的包管理器与安装参数（探测单一事实源：dependencies）。
 * 无锁文件时回退 npm 普通安装；bun 锁走冻结安装，npm 锁走 ci；
 * pnpm/yarn 锁在恢复链路无自动安装语义，与历史行为一致按无锁回退 npm 普通安装。
 */
function resolveRecoveryInstallPlan(locks: LockfilePresence): { pm: "npm" | "bun"; args: string[] } {
  if (locks.bun) {
    return { pm: "bun", args: ["install", "--frozen-lockfile", "--ignore-scripts"] };
  }
  if (locks.npm) {
    return { pm: "npm", args: ["ci", "--ignore-scripts"] };
  }
  return { pm: "npm", args: ["install", "--ignore-scripts"] };
}

/**
 * 依据恢复后的锁文件异步执行禁用安装脚本的冻结安装，使 node_modules 与声明重新一致。
 * 锁文件归属判定委托 dependencies 的探测单一事实源，不再内联重复锁文件决策。
 */
export async function runFrozenInstall(
  projectRoot: string,
  options?: { signal?: AbortSignal } | AbortSignal
): Promise<void> {
  const signal = options instanceof AbortSignal ? options : options?.signal;
  signal?.throwIfAborted();

  if (!isAutoInstallAllowed()) {
    return;
  }

  const pkgJsonPath = join(projectRoot, "package.json");
  if (!(await pathExistsAsync(pkgJsonPath))) {
    return;
  }

  const { pm, args } = resolveRecoveryInstallPlan(await detectLockfilesAsync(projectRoot));

  const env: Record<string, string | undefined> = {
    ...process.env,
    npm_config_allow_scripts: "",
    NPM_CONFIG_ALLOW_SCRIPTS: "",
    npm_config_ignore_scripts: "true",
    NPM_CONFIG_IGNORE_SCRIPTS: "true",
  };

  let proc;
  try {
    proc = await runPackageManager(pm, args, {
      cwd: projectRoot,
      env,
      signal,
    });
  } catch (err: any) {
    if (signal?.aborted || err?.name === "AbortError") {
      throw err;
    }
    const errorMsg = err?.message || "Unknown error";
    throw new ActionDockError(
      PROJECT_RECOVERY_REQUIRED,
      `PROJECT_RECOVERY_REQUIRED: Frozen install failed during recovery in ${projectRoot}: ${errorMsg}`,
      { stage: "recovery-install", projectRoot, manager: pm, cause: err }
    );
  }

  if (proc.status !== 0) {
    const errorMsg = (proc.stderr || proc.stdout || "Unknown error").trim();
    throw new ActionDockError(
      PROJECT_RECOVERY_REQUIRED,
      `PROJECT_RECOVERY_REQUIRED: Frozen install failed during recovery in ${projectRoot}: ${errorMsg}`,
      { stage: "recovery-install", projectRoot, manager: pm, status: proc.status, stderr: proc.stderr, stdout: proc.stdout }
    );
  }
}

/**
 * 判定事务元数据的悬空状态：pending 返回 true，损坏元数据按无事务处理。
 */
function isPendingTransactionMeta(raw: string): boolean {
  let meta: any;
  try {
    meta = JSON.parse(raw);
  } catch {
    // 损坏的元数据按无事务处理：无法判定状态的事务不触发恢复链路
    return false;
  }
  return meta?.status === "pending";
}

interface PendingTxIOAdapter {
  isLockHeld(projectRoot: string): any;
  readdir(dir: string): any;
  exists(path: string): any;
  readFile(path: string): any;
}

const syncPendingTxIO: PendingTxIOAdapter = {
  isLockHeld: (projectRoot) => isProjectLockHeld(projectRoot),
  readdir: (dir) => readdirSync(dir),
  exists: (path) => existsSync(path),
  readFile: (path) => readFileSync(path, "utf-8"),
};

const asyncPendingTxIO: PendingTxIOAdapter = {
  isLockHeld: (projectRoot) => isProjectLockHeldAsync(projectRoot),
  readdir: (dir) => fsPromises.readdir(dir),
  exists: (path) => pathExistsAsync(path),
  readFile: (path) => fsPromises.readFile(path, "utf-8"),
};

/**
 * 悬空事务探测状态机（同步与异步入口共用单一事实源）。
 * 目录 ENOENT 视为无事务，损坏元数据按无事务处理，其余读取异常告警并保守返回 true。
 */
function* hasPendingTransactionsMachine(
  projectRoot: string
): Generator<(io: PendingTxIOAdapter) => any, boolean, any> {
  if (yield (io) => io.isLockHeld(projectRoot)) {
    return false;
  }

  const txBaseDir = join(projectRoot, ".actiondock", "transactions");
  let entries: string[];
  try {
    entries = yield (io) => io.readdir(txBaseDir);
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      return false;
    }
    console.warn(
      `[Transactions] Failed to inspect pending transactions at '${txBaseDir}': ${err?.message || String(err)}`
    );
    return true;
  }

  let sawUnreadableEntry = false;
  for (const entry of entries) {
    const metaPath = join(txBaseDir, entry, "transaction.json");
    if (!(yield (io) => io.exists(metaPath))) {
      continue;
    }
    let raw: string;
    try {
      raw = yield (io) => io.readFile(metaPath);
    } catch (err: any) {
      console.warn(
        `[Transactions] Failed to read transaction metadata at '${metaPath}': ${err?.message || String(err)}`
      );
      sawUnreadableEntry = true;
      continue;
    }
    if (isPendingTransactionMeta(raw)) {
      return true;
    }
  }

  return sawUnreadableEntry;
}

/**
 * 检查项目是否存在未完成提交的悬空事务（同步入口）。
 */
export function hasPendingTransactions(projectRoot: string): boolean {
  return runSync(syncPendingTxIO, hasPendingTransactionsMachine(projectRoot));
}

/**
 * 检查项目是否存在未完成提交的悬空事务（异步入口，走 fs/promises 不阻塞事件循环）。
 */
export async function hasPendingTransactionsAsync(projectRoot: string): Promise<boolean> {
  return runAsync(asyncPendingTxIO, hasPendingTransactionsMachine(projectRoot));
}

function writeTransactionMeta(metaPath: string, meta: TransactionMetadata): Promise<void> {
  return fsPromises.writeFile(metaPath, JSON.stringify(meta, null, 2) + "\n", "utf-8");
}

async function restoreSnapshotFiles(
  projectRoot: string,
  snapshotDir: string,
  files: readonly TransactionFileRecord[]
): Promise<void> {
  for (const rec of files) {
    const targetPath = join(projectRoot, rec.name);
    const snapPath = join(snapshotDir, rec.name);
    if (rec.existed) {
      if (existsSync(snapPath)) {
        await fsPromises.copyFile(snapPath, targetPath);
      }
    } else if (existsSync(targetPath)) {
      await fsPromises.unlink(targetPath);
    }
  }
}

function createRecoveryInstallDisabledError(projectRoot: string): ActionDockError {
  return new ActionDockError(
    PROJECT_RECOVERY_REQUIRED,
    `PROJECT_RECOVERY_REQUIRED: Project at '${projectRoot}' has pending transactions requiring recovery install, but installation is disabled (--no-install or ACTIONDOCK_AUTO_INSTALL=false).`
  );
}

/**
 * 启动新的工程修改事务快照。
 * 捕获 package.json、actiondock.json、actiondock.lock.json 及各包管理器锁文件当前快照。
 */
export async function beginTransaction(
  projectRoot: string,
  description?: string
): Promise<ProjectTransaction> {
  // 锁释放经由公共接口 ProjectTransaction.releaseLock(): void 暴露，
  // 保持同步释放语义不变；获取路径维持同步锁（CLI 写路径，非宿主热路径）。
  const releaseLock = acquireProjectLock(projectRoot);
  try {
    if (hasPendingTransactions(projectRoot)) {
      throw new ActionDockError(
        PROJECT_RECOVERY_REQUIRED,
        `PROJECT_RECOVERY_REQUIRED: Cannot begin transaction in '${projectRoot}': pending transaction exists. Recovery is required.`
      );
    }

    const txId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
    const txDir = join(projectRoot, ".actiondock", "transactions", txId);
    const snapshotDir = join(txDir, "snapshot");

    await fsPromises.mkdir(snapshotDir, { recursive: true });

    const fileRecords: TransactionFileRecord[] = [];

    for (const file of SNAPSHOT_TRACKED_FILES) {
      const srcPath = join(projectRoot, file);
      if (existsSync(srcPath)) {
        const destPath = join(snapshotDir, file);
        await fsPromises.copyFile(srcPath, destPath);
        fileRecords.push({ name: file, existed: true });
      } else {
        fileRecords.push({ name: file, existed: false });
      }
    }

    const meta: TransactionMetadata = {
      id: txId,
      status: "pending",
      createdAt: Date.now(),
      description,
      files: fileRecords,
    };

    const metaPath = join(txDir, "transaction.json");
    await writeTransactionMeta(metaPath, meta);

    let isFinalized = false;

    const commit = async (): Promise<void> => {
      if (isFinalized) return;
      isFinalized = true;

      meta.status = "committed";
      try {
        await writeTransactionMeta(metaPath, meta);
        await fsPromises.rm(txDir, { recursive: true, force: true });
      } finally {
        releaseLock();
      }
    };

    const rollback = async (options?: { frozenInstall?: boolean }): Promise<void> => {
      if (isFinalized) return;
      isFinalized = true;

      try {
        await restoreSnapshotFiles(projectRoot, snapshotDir, fileRecords);

        if (options?.frozenInstall !== false) {
          await runFrozenInstall(projectRoot);
        }

        meta.status = "rolled_back";
        await writeTransactionMeta(metaPath, meta);
        await fsPromises.rm(txDir, { recursive: true, force: true });
      } finally {
        releaseLock();
      }
    };

    return {
      id: txId,
      projectRoot,
      description,
      commit,
      rollback,
      releaseLock,
    };
  } catch (err) {
    releaseLock();
    throw err;
  }
}

/**
 * 待定事务检查与恢复的统一入口（禁装策略单一事实源）。
 *
 * 无待定事务时直接返回；存在且禁装（allowInstall === false 或
 * ACTIONDOCK_AUTO_INSTALL=false）时抛 PROJECT_RECOVERY_REQUIRED；
 * 否则执行恢复（含冻结安装）。供 CLI 执行链、宿主初始化链与
 * 依赖安装链共同消费，消除三处各写的分支策略与错误消息模板。
 */
export async function ensureNoPendingTransactions(
  projectRoot: string,
  options?: { allowInstall?: boolean; signal?: AbortSignal; frozenInstall?: boolean }
): Promise<void> {
  if (!(await hasPendingTransactionsAsync(projectRoot))) {
    return;
  }
  if (!isAutoInstallAllowed(options)) {
    throw createRecoveryInstallDisabledError(projectRoot);
  }
  await recoverPendingTransactions(projectRoot, {
    frozenInstall: options?.frozenInstall,
    allowInstall: options?.allowInstall,
    signal: options?.signal,
  });
}

/**
 * 依据事务日志恢复所有待恢复的悬空事务快照，并在成功后执行冻结安装。
 */
export async function recoverPendingTransactions(
  projectRoot: string,
  options?: { frozenInstall?: boolean; allowInstall?: boolean; signal?: AbortSignal }
): Promise<string[]> {
  options?.signal?.throwIfAborted();

  const txBaseDir = join(projectRoot, ".actiondock", "transactions");
  if (!existsSync(txBaseDir)) {
    return [];
  }

  let releaseLock: (() => Promise<void>) | undefined;
  try {
    releaseLock = await acquireProjectLockAsync(projectRoot);
  } catch (err: any) {
    if (err?.code === "PROJECT_BUSY") {
      return [];
    }
    throw err;
  }

  try {
    options?.signal?.throwIfAborted();
    const recoveredIds: string[] = [];
    const entries = await fsPromises.readdir(txBaseDir);

    for (const entry of entries) {
      const txDir = join(txBaseDir, entry);
      const metaPath = join(txDir, "transaction.json");
      if (!existsSync(metaPath)) continue;

      let meta: TransactionMetadata;
      try {
        meta = JSON.parse(await fsPromises.readFile(metaPath, "utf-8"));
      } catch {
        continue;
      }

      if (meta.status === "pending") {
        options?.signal?.throwIfAborted();

        if (options?.frozenInstall !== false && !isAutoInstallAllowed(options)) {
          throw createRecoveryInstallDisabledError(projectRoot);
        }

        await restoreSnapshotFiles(projectRoot, join(txDir, "snapshot"), meta.files);

        if (options?.frozenInstall !== false) {
          await runFrozenInstall(projectRoot, { signal: options?.signal });
        }

        meta.status = "rolled_back";
        try {
          await writeTransactionMeta(metaPath, meta);
        } catch (err: any) {
          // 状态落盘失败不得继续删除事务证据：保留目录并向上抛出，避免目标文件已恢复但元数据丢失导致无法审计
          throw new ActionDockError(
            PROJECT_RECOVERY_REQUIRED,
            `PROJECT_RECOVERY_REQUIRED: Failed to mark transaction '${meta.id}' as rolled_back at '${metaPath}': ${err?.message || String(err)}. Transaction directory is preserved for manual inspection.`
          );
        }
        await fsPromises.rm(txDir, { recursive: true, force: true });
        recoveredIds.push(meta.id);
      }
    }

    return recoveredIds;
  } finally {
    await releaseLock?.();
  }
}
