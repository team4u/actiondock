import { existsSync } from "node:fs";
import { loadProjectConfig } from "@actiondock/core";
import type { ActionDockManifest } from "@actiondock/core/project";
import { listLinkedPackages, type LinkedPackageEntry } from "@actiondock/core/registry";
import { writeStderr } from "../renderer";
import type { CliContext } from "../types";

/**
 * 可用的链接包源视图（注册表条目与该目录成功加载的工程配置）。
 */
export interface LinkedPackageSource {
  /** 链接注册表中的原始条目（含 id、name、path 等展示字段） */
  entry: LinkedPackageEntry;
  /** 该包目录成功加载的工程配置 */
  config: ActionDockManifest;
}

/**
 * 聚合链接包装载结果（扫描-跳过-聚合策略的单一事实源）。
 *
 * 逐包执行 existsSync 物理检查与 loadProjectConfig 清单加载，
 * 任一环节失败（磁盘失效、清单损坏或装载回调抛错）时跳过该包
 * 继续聚合其余包，不阻断整体命令；跳过必须可观测：向 stderr 输出
 * 包路径与原因告警留痕，避免键列表与规程列表静默缺失无从排查。
 * 固定透传 context.customHome 寻址链接注册表，保证各命令的注册表口径一致。
 *
 * @param context 命令行上下文（提供 customHome 寻址链接注册表与告警输出通道）
 * @param load 单包装载回调（如加载 Playbook、读取状态键）
 * @returns 各可用链接包装载成功的结果列表（保持注册表顺序）
 */
export async function collectLinkedPackageSummaries<T>(
  context: CliContext | undefined,
  load: (source: LinkedPackageSource) => T | Promise<T>
): Promise<T[]> {
  const linked = listLinkedPackages(context?.customHome);
  const summaries: T[] = [];
  for (const entry of linked) {
    if (!existsSync(entry.path)) continue;
    try {
      const config = loadProjectConfig(entry.path);
      summaries.push(await load({ entry, config }));
    } catch (err: any) {
      // 单个链接包清单损坏或装载回调失败时跳过，继续聚合其余包；
      // 跳过必须可观测：输出告警留痕，避免列表静默缺失无从排查
      writeStderr(
        `[actiondock] Warning: Skipped linked package at '${entry.path}' while collecting linked package summaries: ${err?.message || String(err)}`,
        context
      );
    }
  }
  return summaries;
}
