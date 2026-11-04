import { existsSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { ACTIONDOCK_VERSION } from "@actiondock/core";
import { traverseDirectory } from "@actiondock/core/project";
import { BuilderError } from "./errors";

/**
 * builder 包内共享的文件系统基础设施。
 * 消除 pack / build / exporter 三个业务模块中成体系的重复实现，
 * 保证目录扫描排序与原子移动等关键行为存在单一事实源。
 *
 * 全部目录移动采用 fs/promises 异步 IO（rename 本身原子），
 * 构建大目录搬迁不阻塞事件循环，重试退避保持真实并发语义。
 */

/**
 * 跨文件系统/分区的原子移动目录辅助函数。
 * 优先 rename，遇到瞬时性错误码按指数退避重试，最终回退为递归复制后删除。
 */
const TRANSIENT_MOVE_ERROR_CODES = new Set(["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"]);
const MOVE_RETRY_ATTEMPTS = 5;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function moveDirAtomic(src: string, dest: string): Promise<void> {
  let lastErr: any;
  for (let attempt = 1; attempt <= MOVE_RETRY_ATTEMPTS; attempt++) {
    try {
      await fsPromises.rename(src, dest);
      return;
    } catch (err: any) {
      lastErr = err;
      if (err?.code === "EXDEV") {
        // 跨文件系统/分区，立即转入跨设备原子搬迁流程
        break;
      }
      if (!TRANSIENT_MOVE_ERROR_CODES.has(err?.code)) {
        throw err;
      }
      await sleep(50 * attempt);
    }
  }

  if (lastErr?.code !== "EXDEV") {
    throw lastErr;
  }

  // 跨设备场景：先复制到 dest 同父目录下的临时目录，再同设备 rename 保证 dest 提升的原子性
  const tempDest = `${dest}.tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await fsPromises.cp(src, tempDest, { recursive: true });
    for (let attempt = 1; attempt <= MOVE_RETRY_ATTEMPTS; attempt++) {
      try {
        await fsPromises.rename(tempDest, dest);
        break;
      } catch (err: any) {
        if (attempt === MOVE_RETRY_ATTEMPTS || !TRANSIENT_MOVE_ERROR_CODES.has(err?.code)) {
          throw err;
        }
        await sleep(50 * attempt);
      }
    }
    await fsPromises.rm(src, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (err) {
    if (existsSync(tempDest)) {
      try {
        await fsPromises.rm(tempDest, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // 忽略临时目录清理异常
      }
    }
    throw err;
  }
}

/**
 * 递归收集目录内全部文件的相对路径（正斜杠分隔）。
 * 收集完成后对最终 POSIX 相对路径统一排序，保证跨平台 digest 一致性；
 * 目录遍历统一复用 core 的 traverseDirectory 单一事实源，
 * 自带软链接越界跳过与循环拦截防护。
 */
export function collectRelativeFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return traverseDirectory(dir)
    .map((entry) => entry.relPath)
    .sort();
}

/**
 * 获取内部 @actiondock/* 依赖的版本号规则。
 * 预发布版本采用精确锁定，正式版本采用 ^ 语义范围。
 */
export function getInternalDependencyVersion(version: string = ACTIONDOCK_VERSION): string {
  if (version.includes("-")) {
    return version;
  }
  return `^${version}`;
}

/**
 * 以新目录原子替换已存在的目标目录（含失败回滚保护）。
 * promotion 失败后优先 backup -> target 回滚；只有新 target 完整成功后才能删除 backup。
 */
export async function replaceDirAtomic(stagingDir: string, targetDir: string): Promise<void> {
  if (existsSync(targetDir)) {
    const backupDir = `${targetDir}.old-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    await moveDirAtomic(targetDir, backupDir);

    try {
      await moveDirAtomic(stagingDir, targetDir);
    } catch (promoteErr) {
      // staging 提升失败：清理可能残留的损坏目标目录，并将 backup 恢复至 targetDir
      if (existsSync(targetDir)) {
        try {
          await fsPromises.rm(targetDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        } catch {
          // 忽略清理残余异常
        }
      }
      try {
        await moveDirAtomic(backupDir, targetDir);
      } catch (rollbackErr: any) {
        throw new BuilderError(
          `Failed to promote directory to '${targetDir}' (${promoteErr instanceof Error ? promoteErr.message : String(promoteErr)}), and rollback from backup '${backupDir}' also failed: ${rollbackErr?.message || String(rollbackErr)}`,
          "FS_PROMOTE_FAILED"
        );
      }
      throw promoteErr;
    }

    // 只有新 target 完整成功后才能删除 backup
    await fsPromises.rm(backupDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } else {
    try {
      await moveDirAtomic(stagingDir, targetDir);
    } catch (err) {
      if (existsSync(targetDir)) {
        try {
          await fsPromises.rm(targetDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        } catch {
          // 忽略清理残余异常
        }
      }
      throw err;
    }
  }
}
