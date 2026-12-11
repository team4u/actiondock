import { existsSync } from "node:fs";
import {
  findProjectRoot,
  loadProjectConfig,
} from "@actiondock/core";
import {
  listLinkedPackages,
  resolvePackageRoot,
} from "@actiondock/core/registry";
import {
  loadManifest,
  loadPlaybooks,
} from "@actiondock/core/project";
import {
  buildUpstreamProjectConfig,
  getUpstreamsConfigPath,
  listUpstreamEntries,
  loadUpstreamSnapshot,
  type ResolvedUpstreamEntry,
  type UpstreamSnapshot,
} from "@actiondock/core/upstream";
import type { AggregatedPackage, CliContext, ProjectDetailInfo } from "../types";

/**
 * 依据静态上游配置与工具快照构造离线 `ProjectDetailInfo`（零网络、零子进程）。
 */
export function getUpstreamPackageDetailInfo(
  entry: ResolvedUpstreamEntry,
  customHome?: string
): ProjectDetailInfo {
  let snapshot: UpstreamSnapshot | undefined;
  try {
    snapshot = loadUpstreamSnapshot(entry.name, customHome);
  } catch {
    snapshot = undefined;
  }
  const config = buildUpstreamProjectConfig(entry, snapshot);
  const actionsMap = new Map<string, { id: string; description?: string }>();
  if (config.actions) {
    for (const [id, item] of Object.entries(config.actions)) {
      actionsMap.set(id, {
        id,
        description: item.description,
      });
    }
  }
  return {
    id: config.id,
    name: config.name || config.id,
    version: config.version || "0.0.0",
    description: config.description,
    projectRoot: `${getUpstreamsConfigPath(customHome)}#${entry.name}`,
    actionsDir: "upstream",
    playbooksDir: "upstream",
    actionsCount: actionsMap.size,
    playbooksCount: 0,
    actions: Array.from(actionsMap.keys()),
    playbooks: [],
    configDeclared: config.config ? Object.keys(config.config) : [],
    configDef: config.config,
    actionsMap,
    playbooksMap: new Map(),
  };
}

/**
 * 依据静态上游配置与工具快照构造离线 `AggregatedPackage` 摘要。
 */
export function getUpstreamPackageSummary(
  entry: ResolvedUpstreamEntry,
  customHome?: string
): AggregatedPackage {
  const detail = getUpstreamPackageDetailInfo(entry, customHome);
  return {
    id: detail.id,
    name: detail.name,
    version: detail.version,
    description: detail.description,
    path: detail.projectRoot,
    actionsCount: detail.actionsCount,
    playbooksCount: 0,
    actions: detail.actions,
    playbooks: [],
    configDeclared: detail.configDeclared,
  };
}

/**
 * 装配单个工程的详情自省信息（清单、动作映射与 Playbook 映射）。
 *
 * @param root 工程根目录
 */
export async function getProjectDetailInfo(root: string): Promise<ProjectDetailInfo> {
  const config = loadProjectConfig(root);
  const manifest = loadManifest(root);
  const actionsMap = new Map<string, { id: string; description?: string }>();
  if (manifest?.actions) {
    for (const [id, item] of Object.entries(manifest.actions)) {
      actionsMap.set(id, {
        id,
        description: item.description,
      });
    }
  }
  const playbooks = loadPlaybooks(root, config.playbooksDir);

  return {
    id: config.id,
    name: config.name || config.id,
    version: config.version || "0.0.0",
    description: config.description,
    projectRoot: root,
    actionsDir: config.actionsDir || "actions",
    playbooksDir: config.playbooksDir || "playbooks",
    actionsCount: actionsMap.size,
    playbooksCount: playbooks.size,
    actions: Array.from(actionsMap.keys()),
    playbooks: Array.from(playbooks.keys()),
    configDeclared: config.config ? Object.keys(config.config) : [],
    configDef: config.config,
    actionsMap,
    playbooksMap: playbooks,
  };
}

/**
 * 装配单个包的摘要聚合信息（不含动作与 Playbook 明细映射）。
 *
 * @param root 包根目录
 */
export function getPackageSummary(root: string): AggregatedPackage {
  const config = loadProjectConfig(root);
  const manifest = loadManifest(root);
  const manifestActionIds = manifest?.actions ? Object.keys(manifest.actions) : [];
  const playbooks = loadPlaybooks(root, config.playbooksDir);

  return {
    id: config.id,
    name: config.name || config.id,
    version: config.version || "0.0.0",
    description: config.description,
    path: root,
    actionsCount: manifestActionIds.length,
    playbooksCount: playbooks.size,
    actions: manifestActionIds,
    playbooks: Array.from(playbooks.keys()),
    configDeclared: config.config ? Object.keys(config.config) : [],
  };
}

/**
 * 扫描本地候选包集合（当前工程根目录优先，叠加全局已链接包，按物理路径去重）。
 * 清单损坏或磁盘失效的候选项跳过，不影响其余条目聚合。
 *
 * @param context CLI 上下文（提供 customHome 定位全局注册表）
 */
export function scanLocalAggregatedPackages(context?: CliContext): {
  currentRoot: string | null;
  aggregated: AggregatedPackage[];
} {
  const currentRoot = findProjectRoot();
  const linkedList = listLinkedPackages(context?.customHome);
  const aggregated: AggregatedPackage[] = [];
  const seenPaths = new Set<string>();

  let currentPkg: AggregatedPackage | undefined;
  if (currentRoot) {
    try {
      currentPkg = getPackageSummary(currentRoot);
      aggregated.push(currentPkg);
      seenPaths.add(currentRoot);
      // 利用 resolvePackageRoot 检查当前工程与已链接同 ID 来源是否存在冲突
      resolvePackageRoot(currentPkg.id, currentRoot, context?.customHome);
    } catch (err: any) {
      if (err?.code === "PACKAGE_ID_CONFLICT") {
        throw err;
      }
      // 忽略异常工程根目录（清单损坏），但输出告警留痕，避免静默缺失无从排查
      process.stderr.write(
        `[actiondock] Warning: Skipped current project at '${currentRoot}' while aggregating packages: ${err?.message || String(err)}\n`
      );
    }
  }

  for (const pkg of linkedList) {
    if (!existsSync(pkg.path)) continue;
    if (seenPaths.has(pkg.path)) continue;

    if (currentPkg && currentPkg.id === pkg.id) {
      // 同 ID 已由 resolvePackageRoot 检查，若未抛冲突则为同物理路径别名，去重跳过
      continue;
    }

    try {
      aggregated.push(getPackageSummary(pkg.path));
      seenPaths.add(pkg.path);
    } catch (err: any) {
      // 忽略失效链接（清单损坏或磁盘异常），但输出告警留痕，与 ad doctor 的可诊断性对齐
      process.stderr.write(
        `[actiondock] Warning: Skipped linked package at '${pkg.path}' while aggregating packages: ${err?.message || String(err)}\n`
      );
    }
  }

  // 合并已启用的外部 MCP 上游虚拟包（纯静态读取 upstreams.json + upstream-snapshots，零网络零子进程）
  try {
    const seenIds = new Set(aggregated.map((p) => p.id));
    const upstreams = listUpstreamEntries(context?.customHome, { includeDisabled: false });
    for (const entry of upstreams) {
      if (seenIds.has(entry.packageId)) {
        continue;
      }
      aggregated.push(getUpstreamPackageSummary(entry, context?.customHome));
      seenIds.add(entry.packageId);
    }
  } catch (err: any) {
    process.stderr.write(
      `[actiondock] Warning: Skipped external MCP upstreams while aggregating packages: ${err?.message || String(err)}\n`
    );
  }

  return { currentRoot, aggregated };
}
