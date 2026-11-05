import { existsSync } from "node:fs";
import { loadProjectConfig, loadProjectConfigAsync } from "../project/loader";
import { pathExistsAsync } from "../utils";
import { runAsync, runSync } from "../storage/file-lock";
import { discoverProjects, discoverProjectsAsync } from "./scan";
import type { GlobalRegistryData, LinkedPackageEntry } from "./types";
import { buildLinkedPackageEntry } from "./scan";
import {
  createPackageIdConflictError,
  isSameRealPath,
  isSameRealPathAsync,
  safeRealPath,
  safeRealPathAsync,
} from "./package-conflict";

/**
 * 链接包有效性收集选项。
 */
export interface EffectiveLinkedPackagesOptions {
  /** 受限白名单过滤（仅收集和校验白名单范围内的包标识） */
  allowlist?: Set<string> | string[];
}

/**
 * 损坏的来源诊断元数据。
 */
export interface CorruptedSourceInfo {
  path: string;
  id?: string;
  workspaceRoot?: string;
  error: any;
}

/**
 * 链接包条目与诊断收集结果。
 */
export interface LinkedPackagesCollectionResult {
  packages: LinkedPackageEntry[];
  corrupted: CorruptedSourceInfo[];
  stale: LinkedPackageEntry[];
}

/**
 * 链接包收集文件系统驱动：同步与异步两个变体共用同一份收集状态机，
 * 仅在外层注入不同的探测、清单加载与工作区扫描实现。
 */
export interface LinkedPackagesScanDriver {
  pathExists(path: string): boolean | Promise<boolean>;
  loadConfig(path: string): ReturnType<typeof loadProjectConfig> | Promise<ReturnType<typeof loadProjectConfig>>;
  discoverWorkspaceChildren(dir: string): string[] | Promise<string[]>;
  realPath(path: string): string | Promise<string>;
  sameRealPath(pathA: string, pathB: string): boolean | Promise<boolean>;
}

/** 同步驱动：直连既有同步实现（CLI 与诊断路径保持既有行为） */
export const linkedPackagesSyncDriver: LinkedPackagesScanDriver = {
  pathExists: (path) => existsSync(path),
  loadConfig: (path) => loadProjectConfig(path),
  discoverWorkspaceChildren: (dir) => discoverProjects(dir),
  realPath: (path) => safeRealPath(path),
  sameRealPath: (pathA, pathB) => isSameRealPath(pathA, pathB),
};

/** 异步驱动：探测、清单加载与工作区扫描均走 fs/promises 不阻塞事件循环 */
export const linkedPackagesAsyncDriver: LinkedPackagesScanDriver = {
  pathExists: (path) => pathExistsAsync(path),
  loadConfig: (path) => loadProjectConfigAsync(path),
  discoverWorkspaceChildren: (dir) => discoverProjectsAsync(dir),
  realPath: (path) => safeRealPathAsync(path),
  sameRealPath: (pathA, pathB) => isSameRealPathAsync(pathA, pathB),
};

/**
 * 从已加载的注册表数据中提取有效链接包列表与损坏/陈旧诊断信息（收集状态机，单一事实源）。
 *
 * 合并 registry.packages 与动态扫描的存活工作区子包：
 * - 动态扫描的存活工作区子包是唯一事实源；仍登记的存活工作区派生 packages 缓存跳过，杜绝改 ID / 切分支时的陈旧索引误报；
 * - 独立包在路径存在且配置合法时优先读取当前实际清单 ID，避免使用过时索引 ID 冒充当前身份；
 * - 损坏的清单不作为有效包身份进入集合，不触发身份冲突，但保留诊断记录供宿主与体检工具暴露；
 * - 支持按白名单提前过滤待检查来源，避免扫描未授权工作区子包与泄露未授权路径；
 * - 在合并前按底层真实目录执行唯一性检查：同 ID 同真实目录去重，不同物理路径抛 ActionDockError(PACKAGE_ID_CONFLICT)；
 * - 磁盘失效路径安全保留为陈旧条目，保证清理与体检诊断可用；但存活有效身份优先接纳，陈旧条目不阻碍有效条目。
 *
 * 状态机产出待执行的探测/操作回调，由 runSync/runAsync 注入同步或异步驱动推进，
 * 语义在两个变体间严格保持一致。
 *
 * @param registry 注册表数据
 * @param options 可选白名单过滤配置
 */
function* collectLinkedPackageEntriesMachine(
  registry: GlobalRegistryData,
  options?: EffectiveLinkedPackagesOptions
): Generator<any, LinkedPackagesCollectionResult, any> {
  const result = new Map<string, LinkedPackageEntry>();
  const corrupted: CorruptedSourceInfo[] = [];
  const stale: LinkedPackageEntry[] = [];

  const allowlistSet = options?.allowlist
    ? options.allowlist instanceof Set
      ? options.allowlist
      : new Set(options.allowlist)
    : null;

  // 预建真实路径 -> registry.packages 缓存条目的映射，供后续 O(1) 查缓存
  const cachedPackagesByPath = new Map<string, LinkedPackageEntry>();
  if (registry.packages) {
    for (const pkg of Object.values(registry.packages)) {
      if (pkg && pkg.path) {
        cachedPackagesByPath.set(yield (d: LinkedPackagesScanDriver) => d.realPath(pkg.path), pkg);
      }
    }
  }

  // 1. 动态扫描已挂载的存活 Workspace 目录（动态扫描清单为第一真相）
  const activeWorkspaceRoots = new Set<string>();
  const workspaceClaimedPaths = new Set<string>();

  if (registry.workspaces) {
    for (const ws of Object.values(registry.workspaces)) {
      if (!(yield (d: LinkedPackagesScanDriver) => d.pathExists(ws.path))) continue;
      activeWorkspaceRoots.add(yield (d: LinkedPackagesScanDriver) => d.realPath(ws.path));

      const childRoots: string[] = yield (d: LinkedPackagesScanDriver) => d.discoverWorkspaceChildren(ws.path);
      for (const root of childRoots) {
        if (!(yield (d: LinkedPackagesScanDriver) => d.pathExists(root))) continue;
        const realChildRoot = yield (d: LinkedPackagesScanDriver) => d.realPath(root);
        workspaceClaimedPaths.add(realChildRoot);

        // O(1) 查找 registry.packages 中是否曾登记过该子路径的 ID
        const cachedEntry = cachedPackagesByPath.get(realChildRoot);
        const cachedId = cachedEntry?.id;

        try {
          const config = yield (d: LinkedPackagesScanDriver) => d.loadConfig(root);
          if (allowlistSet && !allowlistSet.has(config.id)) continue;

          const candidate = buildLinkedPackageEntry(config, root, ws.linkedAt, ws.path);
          const existing = result.get(config.id);
          if (existing) {
            if (yield (d: LinkedPackagesScanDriver) => d.pathExists(existing.path)) {
              if (!(yield (d: LinkedPackagesScanDriver) => d.sameRealPath(existing.path, root))) {
                throw createPackageIdConflictError(existing, candidate);
              }
              result.set(config.id, candidate);
            } else {
              // 存活条目覆盖失效陈旧条目
              result.set(config.id, candidate);
            }
          } else {
            result.set(config.id, candidate);
          }
        } catch (err: any) {
          if (err?.code === "PACKAGE_ID_CONFLICT") {
            throw err;
          }
          // 清单损坏：不冒充有效身份，但保留为诊断失败记录
          if (allowlistSet) {
            if (cachedId && allowlistSet.has(cachedId)) {
              corrupted.push({
                path: root,
                id: cachedId,
                workspaceRoot: ws.path,
                error: err,
              });
            }
          } else {
            corrupted.push({
              path: root,
              id: cachedId,
              workspaceRoot: ws.path,
              error: err,
            });
          }
        }
      }
    }
  }

  // 2. 处理已登记的独立包（过滤工作区陈旧缓存，按实际清单获取最新身份）
  if (registry.packages) {
    for (const entry of Object.values(registry.packages)) {
      if (!entry || !entry.path) continue;

      const realEntryPath = yield (d: LinkedPackagesScanDriver) => d.realPath(entry.path);
      // 若条目属于存活工作区，或其物理路径已被存活工作区动态扫描覆盖，属于过时派生缓存，跳过
      const entryWorkspaceRoot = entry.workspaceRoot;
      const realWorkspaceRoot = entryWorkspaceRoot
        ? (yield (d: LinkedPackagesScanDriver) => d.realPath(entryWorkspaceRoot)) as string
        : undefined;
      if (
        (realWorkspaceRoot !== undefined && activeWorkspaceRoots.has(realWorkspaceRoot)) ||
        workspaceClaimedPaths.has(realEntryPath)
      ) {
        continue;
      }

      // 路径不存在时保留为陈旧条目供体检诊断与清理
      if (!(yield (d: LinkedPackagesScanDriver) => d.pathExists(entry.path))) {
        if (allowlistSet && !allowlistSet.has(entry.id)) continue;
        stale.push(entry);
        if (!result.has(entry.id)) {
          result.set(entry.id, entry);
        }
        continue;
      }

      // 路径存在时尝试加载最新清单
      let candidate: LinkedPackageEntry | null = null;
      try {
        const liveConfig = yield (d: LinkedPackagesScanDriver) => d.loadConfig(entry.path);
        const effectiveId = liveConfig.id;
        const effectiveVersion = liveConfig.version || entry.version;
        const effectiveName = liveConfig.name || liveConfig.id;

        if (allowlistSet && !allowlistSet.has(effectiveId)) continue;

        candidate = {
          ...entry,
          id: effectiveId,
          name: effectiveName,
          version: effectiveVersion,
        };
      } catch (err: any) {
        if (err?.code === "PACKAGE_ID_CONFLICT") {
          throw err;
        }
        // 独立包清单损坏：记录为损坏诊断来源，不作为有效身份提供服务
        if (!allowlistSet || allowlistSet.has(entry.id)) {
          corrupted.push({
            path: entry.path,
            id: entry.id,
            workspaceRoot: entry.workspaceRoot,
            error: err,
          });
        }
        continue;
      }

      if (!candidate) continue;

      const existing = result.get(candidate.id);
      if (existing) {
        if (yield (d: LinkedPackagesScanDriver) => d.pathExists(existing.path)) {
          if (!(yield (d: LinkedPackagesScanDriver) => d.sameRealPath(existing.path, candidate.path))) {
            throw createPackageIdConflictError(existing, candidate);
          }
          result.set(candidate.id, candidate);
        } else {
          // 存活条目覆盖失效陈旧条目
          result.set(candidate.id, candidate);
        }
      } else {
        result.set(candidate.id, candidate);
      }
    }
  }

  return {
    packages: Array.from(result.values()),
    corrupted,
    stale,
  };
}

/**
 * 从已加载的注册表数据中提取有效链接包列表与损坏/陈旧诊断信息（同步入口）。
 * 语义契约详见收集状态机注释。
 *
 * @param registry 注册表数据
 * @param options 可选白名单过滤配置
 */
export function collectLinkedPackageEntries(
  registry: GlobalRegistryData,
  options?: EffectiveLinkedPackagesOptions
): LinkedPackagesCollectionResult {
  return runSync(linkedPackagesSyncDriver, collectLinkedPackageEntriesMachine(registry, options));
}

/**
 * 从已加载的注册表数据中提取有效链接包列表与损坏/陈旧诊断信息（异步入口）。
 * 决策语义与同步版完全一致，探测、清单加载与工作区扫描走 fs/promises，
 * 不阻塞事件循环，供宿主初始化等长驻异步链路消费。
 *
 * @param registry 注册表数据
 * @param options 可选白名单过滤配置
 */
export function collectLinkedPackageEntriesAsync(
  registry: GlobalRegistryData,
  options?: EffectiveLinkedPackagesOptions
): Promise<LinkedPackagesCollectionResult> {
  return runAsync(linkedPackagesAsyncDriver, collectLinkedPackageEntriesMachine(registry, options));
}

/**
 * 从已加载的注册表数据中提取有效链接包列表（内部共享唯一事实源）。
 *
 * @param registry 注册表数据
 * @param options 可选白名单过滤配置
 */
export function getEffectiveLinkedPackages(
  registry: GlobalRegistryData,
  options?: EffectiveLinkedPackagesOptions
): LinkedPackageEntry[] {
  return collectLinkedPackageEntries(registry, options).packages;
}

/**
 * 从已加载的注册表数据中提取有效链接包列表（异步入口，语义与同步版一致）。
 */
export function getEffectiveLinkedPackagesAsync(
  registry: GlobalRegistryData,
  options?: EffectiveLinkedPackagesOptions
): Promise<LinkedPackageEntry[]> {
  return collectLinkedPackageEntriesAsync(registry, options).then((r) => r.packages);
}
