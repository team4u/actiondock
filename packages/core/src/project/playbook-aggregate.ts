import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadPlaybooks } from "./loader";
import type { ActionDockManifest, PlaybookDefinition } from "./types";

/**
 * 按包节点聚合 Playbook 规范的入参。
 *
 * 事实来源与优先级（后者覆盖前者同键条目，缺省字段回退前者）：
 * - 磁盘规程扫描：以包根目录 actiondock.json 声明为事实源读取规程文件；
 * - 内存清单声明合并：manifest.playbooks 声明覆盖磁盘扫描同键结果，
 *   正文缺失时按声明 entry 回退读盘。
 */
export interface AggregatePlaybooksInput {
  /** 包根目录绝对路径（缺省时仅聚合内存清单声明来源） */
  projectRoot?: string;
  /** 包清单（或规范化项目配置快照） */
  manifest?: ActionDockManifest | null;
  /** 诊断告警中的包标识描述（缺省回退 projectRoot） */
  warnLabel?: string;
}

/**
 * 按包节点聚合 Playbook 规范（磁盘扫描 + 声明合并 + 内容回退读盘）。
 *
 * 单一事实源：包目录级 Playbook 聚合（resolve-playbook 图解析视图与
 * static-index 静态索引视图共用），调用方只做各自的可见性包装。
 * 损坏场景（清单解析失败、规程文件读取失败等）输出可观测告警后跳过
 * 对应部分并保持其余结果可用，不向上抛出。
 */
export function aggregatePackagePlaybooks(input: AggregatePlaybooksInput): Map<string, PlaybookDefinition> {
  const { projectRoot, manifest, warnLabel } = input;
  const label = warnLabel ?? projectRoot ?? "unknown-package";
  const map = new Map<string, PlaybookDefinition>();

  if (projectRoot && existsSync(projectRoot)) {
    try {
      const diskPlaybooks = loadPlaybooks(projectRoot);
      for (const [id, def] of diskPlaybooks) {
        map.set(id, def);
      }
    } catch (err: any) {
      // 规程加载失败（声明非法、规程文件损坏等）输出告警并跳过磁盘部分，保持其余结果可用
      console.warn(
        `[actiondock] Failed to load playbooks for package '${label}' from '${projectRoot}': ${err?.message || String(err)}`
      );
    }
  }

  const declared = manifest?.playbooks;
  if (declared && typeof declared === "object") {
    for (const [id, item] of Object.entries(declared as Record<string, any>)) {
      const existing = map.get(id);
      let content = item.content ?? existing?.content ?? "";
      const filePath =
        item.entry && projectRoot
          ? resolve(projectRoot, item.entry)
          : existing?.filePath;

      if (!content && filePath && existsSync(filePath)) {
        try {
          content = readFileSync(filePath, "utf-8");
        } catch (err: any) {
          // 读取失败（权限、IO 错误等）输出告警并保持空正文，不再无声吞没
          console.warn(
            `[actiondock] Failed to read playbook '${id}' content from '${filePath}' in package '${label}': ${err?.message || String(err)}`
          );
        }
      }

      map.set(id, {
        id,
        name: item.name ?? existing?.name,
        description: item.description ?? existing?.description,
        actions: item.actions ?? existing?.actions ?? [],
        content,
        filePath: filePath || "",
      });
    }
  }

  return map;
}
