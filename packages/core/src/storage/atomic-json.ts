import { renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { rename, writeFile } from "node:fs/promises";

/**
 * JSON 配置文件安全落盘工具。
 *
 * 单一事实源：「临时文件写入 + rename 原子落盘」的写盘模式在此收敛，
 * 锁元数据（file-lock、data-dir-lock）、全局注册表、profiles、清单与
 * 锁文件等 JSON 配置文件全部经由本工具落盘，杜绝半写状态（进程崩溃、
 * 磁盘满）留下损坏文件被后续读取方误判为损坏数据。
 */

/**
 * 原子落盘选项。
 */
export interface WriteJsonAtomicOptions {
  /** 文件权限位（默认 0o600，锁与敏感配置适用；普通配置可显式传 0o644） */
  mode?: number;
  /** 临时文件写入编码（默认 utf-8） */
  encoding?: BufferEncoding;
}

/**
 * 计算唯一临时文件路径：文件名含进程号与随机片段，
 * 确保同进程内多次保存及跨进程并发保存互不冲突。
 */
function tempPathFor(filePath: string): string {
  return `${filePath}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
}

/**
 * 同步原子写入：临时文件写盘后 rename 到目标路径。
 *
 * rename 在同一文件系统内为原子操作，读者要么看到旧内容、要么看到
 * 完整新内容，永不读到半写状态。
 */
export function writeJsonAtomicSync(
  filePath: string,
  data: string,
  options: WriteJsonAtomicOptions = {}
): void {
  const { mode = 0o600, encoding = "utf-8" } = options;
  const tempPath = tempPathFor(filePath);
  writeFileSync(tempPath, data, { mode, encoding });
  renameSync(tempPath, filePath);
}

/**
 * 异步原子写入：临时文件写盘后 rename 到目标路径。
 */
export async function writeJsonAtomic(
  filePath: string,
  data: string,
  options: WriteJsonAtomicOptions = {}
): Promise<void> {
  const { mode = 0o600, encoding = "utf-8" } = options;
  const tempPath = tempPathFor(filePath);
  await writeFile(tempPath, data, { mode, encoding });
  await rename(tempPath, filePath);
}
