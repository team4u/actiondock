import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  ActionDockError,
  UPSTREAM_SNAPSHOT_MISSING,
} from "../errors";
import { computeDigest } from "../project/digest";
import { writeJsonAtomic } from "../storage/atomic-json";
import { type Clock, SystemClock } from "../storage/clock";
import { withFileLock, type FileLockOptions } from "../storage/file-lock";
import { assertPathWithinRoot, getActionDockHome } from "../utils";
import { normalizeUpstreamTools } from "./normalize";
import {
  UPSTREAM_SNAPSHOT_VERSION,
  assertValidUpstreamName,
  formatUpstreamPackageId,
  type UpstreamMcpConnector,
  type UpstreamNormalizedTool,
  type UpstreamRawTool,
  type UpstreamResolvedAuth,
  type UpstreamServerConfig,
  type UpstreamServerInfo,
  type UpstreamSnapshot,
  type UpstreamToolFilter,
} from "./types";

const SNAPSHOT_LOCK_OPTIONS: FileLockOptions = {
  staleMs: 10_000,
  acquireTimeoutMs: 15_000,
  retryDelayMs: 25,
  heartbeatMs: 3_000,
  mtimeFirst: true,
};

const defaultClock: Clock = new SystemClock();

/** 工具快照变更差异摘要 */
export interface UpstreamSnapshotDiff {
  added: string[];
  removed: string[];
  changed: string[];
  unchanged: string[];
  digestChanged: boolean;
}

/** 解析工具快照缓存根目录（<customHome>/.actiondock/upstream-snapshots） */
export function getUpstreamSnapshotsDir(customHome?: string): string {
  return join(getActionDockHome(customHome), ".actiondock", "upstream-snapshots");
}

/** 解析指定上游工具快照缓存文件路径（<customHome>/.actiondock/upstream-snapshots/<name>.json） */
export function getUpstreamSnapshotPath(upstreamName: string, customHome?: string): string {
  assertValidUpstreamName(upstreamName);
  const dir = getUpstreamSnapshotsDir(customHome);
  const filePath = join(dir, `${upstreamName}.json`);
  assertPathWithinRoot(dir, filePath, "upstream snapshot path");
  return filePath;
}

/**
 * 计算快照内容确定性 SHA-256 摘要（刻意排除易变时间戳 syncedAt）。
 * 相同的服务端信息与标准化工具集合永远产生相同摘要。
 */
export function computeUpstreamSnapshotDigest(input: {
  upstreamName: string;
  packageId: string;
  serverInfo?: UpstreamServerInfo;
  tools: readonly UpstreamNormalizedTool[];
}): string {
  return computeDigest({
    version: UPSTREAM_SNAPSHOT_VERSION,
    upstreamName: input.upstreamName,
    packageId: input.packageId,
    serverInfo: input.serverInfo ?? null,
    tools: input.tools,
  });
}

/**
 * 基于外部上游返回的原始工具列表构建标准化快照对象。
 * 同上游归一化命名碰撞时在此阶段抛出 UPSTREAM_TOOL_CONFLICT。
 */
export function buildUpstreamSnapshot(input: {
  upstreamName: string;
  rawTools: readonly UpstreamRawTool[];
  serverInfo?: UpstreamServerInfo;
  toolFilter?: UpstreamToolFilter;
  syncedAt?: string;
}): UpstreamSnapshot {
  assertValidUpstreamName(input.upstreamName);
  const packageId = formatUpstreamPackageId(input.upstreamName);
  const tools = normalizeUpstreamTools(input.upstreamName, input.rawTools, {
    toolFilter: input.toolFilter,
  });
  const snapshotDigest = computeUpstreamSnapshotDigest({
    upstreamName: input.upstreamName,
    packageId,
    serverInfo: input.serverInfo,
    tools,
  });

  return {
    version: UPSTREAM_SNAPSHOT_VERSION,
    upstreamName: input.upstreamName,
    packageId,
    syncedAt: input.syncedAt ?? defaultClock.now().toISOString(),
    snapshotDigest,
    ...(input.serverInfo !== undefined ? { serverInfo: structuredClone(input.serverInfo) } : {}),
    tools,
  };
}

/**
 * 对比前后两份快照的工具增删改差异。
 */
export function diffUpstreamSnapshots(
  previous: UpstreamSnapshot | undefined,
  next: UpstreamSnapshot
): UpstreamSnapshotDiff {
  const prevMap = new Map<string, UpstreamNormalizedTool>(
    (previous?.tools ?? []).map((t) => [t.actionId, t])
  );
  const nextMap = new Map<string, UpstreamNormalizedTool>(
    next.tools.map((t) => [t.actionId, t])
  );

  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  const unchanged: string[] = [];

  for (const [actionId, nextTool] of nextMap) {
    const prevTool = prevMap.get(actionId);
    if (!prevTool) {
      added.push(actionId);
    } else if (computeDigest(prevTool) !== computeDigest(nextTool)) {
      changed.push(actionId);
    } else {
      unchanged.push(actionId);
    }
  }

  for (const actionId of prevMap.keys()) {
    if (!nextMap.has(actionId)) {
      removed.push(actionId);
    }
  }

  added.sort();
  removed.sort();
  changed.sort();
  unchanged.sort();

  return {
    added,
    removed,
    changed,
    unchanged,
    digestChanged: previous?.snapshotDigest !== next.snapshotDigest,
  };
}

/**
 * 解析并校验快照文件内容，损坏或字段非法时抛出 UPSTREAM_SNAPSHOT_MISSING。
 */
export function parseUpstreamSnapshotContent(
  raw: string,
  expectedUpstreamName?: string,
  filePath = "upstream-snapshot.json"
): UpstreamSnapshot {
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch (err: any) {
    throw new ActionDockError(
      UPSTREAM_SNAPSHOT_MISSING,
      `Corrupted upstream snapshot '${filePath}': ${err?.message || String(err)}`,
      { upstreamName: expectedUpstreamName, filePath }
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ActionDockError(
      UPSTREAM_SNAPSHOT_MISSING,
      `Invalid upstream snapshot '${filePath}': expected a JSON object`,
      { upstreamName: expectedUpstreamName, filePath }
    );
  }

  if (parsed.version !== UPSTREAM_SNAPSHOT_VERSION) {
    throw new ActionDockError(
      UPSTREAM_SNAPSHOT_MISSING,
      `Unsupported upstream snapshot version in '${filePath}': received '${String(parsed.version)}'`,
      { upstreamName: expectedUpstreamName, filePath }
    );
  }

  if (typeof parsed.upstreamName !== "string" || !parsed.upstreamName) {
    throw new ActionDockError(
      UPSTREAM_SNAPSHOT_MISSING,
      `Invalid upstream snapshot '${filePath}': missing 'upstreamName'`,
      { upstreamName: expectedUpstreamName, filePath }
    );
  }
  assertValidUpstreamName(parsed.upstreamName);

  if (expectedUpstreamName && parsed.upstreamName !== expectedUpstreamName) {
    throw new ActionDockError(
      UPSTREAM_SNAPSHOT_MISSING,
      `Upstream snapshot mismatch in '${filePath}': expected '${expectedUpstreamName}', got '${parsed.upstreamName}'`,
      { upstreamName: expectedUpstreamName, actualUpstreamName: parsed.upstreamName, filePath }
    );
  }

  const expectedPkgId = formatUpstreamPackageId(parsed.upstreamName);
  if (parsed.packageId !== expectedPkgId) {
    throw new ActionDockError(
      UPSTREAM_SNAPSHOT_MISSING,
      `Upstream snapshot '${filePath}' has invalid packageId '${String(parsed.packageId)}' (expected '${expectedPkgId}')`,
      { upstreamName: parsed.upstreamName, filePath }
    );
  }

  if (typeof parsed.syncedAt !== "string" || typeof parsed.snapshotDigest !== "string" || !Array.isArray(parsed.tools)) {
    throw new ActionDockError(
      UPSTREAM_SNAPSHOT_MISSING,
      `Invalid upstream snapshot '${filePath}': missing 'syncedAt', 'snapshotDigest', or 'tools' array`,
      { upstreamName: parsed.upstreamName, filePath }
    );
  }

  for (const tool of parsed.tools) {
    if (
      !tool ||
      typeof tool !== "object" ||
      typeof tool.actionId !== "string" ||
      !tool.actionId ||
      typeof tool.originalToolName !== "string" ||
      !tool.originalToolName
    ) {
      throw new ActionDockError(
        UPSTREAM_SNAPSHOT_MISSING,
        `Invalid tool entry in upstream snapshot '${filePath}'`,
        { upstreamName: parsed.upstreamName, filePath }
      );
    }
  }

  return parsed as UpstreamSnapshot;
}

/** 同步读取指定上游快照缓存（文件不存在返回 undefined，文件损坏抛出 UPSTREAM_SNAPSHOT_MISSING） */
export function loadUpstreamSnapshot(
  upstreamName: string,
  customHome?: string
): UpstreamSnapshot | undefined {
  const filePath = getUpstreamSnapshotPath(upstreamName, customHome);
  if (!existsSync(filePath)) {
    return undefined;
  }
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf-8");
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      return undefined;
    }
    throw err;
  }
  return parseUpstreamSnapshotContent(raw, upstreamName, filePath);
}

/** 异步读取指定上游快照缓存（文件不存在返回 undefined，文件损坏抛出 UPSTREAM_SNAPSHOT_MISSING） */
export async function loadUpstreamSnapshotAsync(
  upstreamName: string,
  customHome?: string
): Promise<UpstreamSnapshot | undefined> {
  const filePath = getUpstreamSnapshotPath(upstreamName, customHome);
  let raw: string;
  try {
    raw = await readFile(filePath, "utf-8");
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      return undefined;
    }
    throw err;
  }
  return parseUpstreamSnapshotContent(raw, upstreamName, filePath);
}

/** 同步要求快照必须存在且完整，否则抛出 UPSTREAM_SNAPSHOT_MISSING */
export function requireUpstreamSnapshot(
  upstreamName: string,
  customHome?: string
): UpstreamSnapshot {
  const snapshot = loadUpstreamSnapshot(upstreamName, customHome);
  if (!snapshot) {
    throw new ActionDockError(
      UPSTREAM_SNAPSHOT_MISSING,
      `Tool metadata snapshot for upstream '${upstreamName}' is missing. Run 'ad upstream sync ${upstreamName}' first.`,
      {
        upstreamName,
        packageId: formatUpstreamPackageId(upstreamName),
        snapshotPath: getUpstreamSnapshotPath(upstreamName, customHome),
      }
    );
  }
  return snapshot;
}

/** 异步要求快照必须存在且完整，否则抛出 UPSTREAM_SNAPSHOT_MISSING */
export async function requireUpstreamSnapshotAsync(
  upstreamName: string,
  customHome?: string
): Promise<UpstreamSnapshot> {
  const snapshot = await loadUpstreamSnapshotAsync(upstreamName, customHome);
  if (!snapshot) {
    throw new ActionDockError(
      UPSTREAM_SNAPSHOT_MISSING,
      `Tool metadata snapshot for upstream '${upstreamName}' is missing. Run 'ad upstream sync ${upstreamName}' first.`,
      {
        upstreamName,
        packageId: formatUpstreamPackageId(upstreamName),
        snapshotPath: getUpstreamSnapshotPath(upstreamName, customHome),
      }
    );
  }
  return snapshot;
}

/**
 * 持独立快照锁原子写入 ~/.actiondock/upstream-snapshots/<name>.json。
 * 全程不触碰 upstreams.json，彻底消除同步与用户手工编辑的锁竞争。
 */
export async function saveUpstreamSnapshot(
  snapshot: UpstreamSnapshot,
  customHome?: string
): Promise<string> {
  assertValidUpstreamName(snapshot.upstreamName);
  const filePath = getUpstreamSnapshotPath(snapshot.upstreamName, customHome);
  const dir = getUpstreamSnapshotsDir(customHome);
  await mkdir(dir, { recursive: true });

  await withFileLock(
    `${filePath}.lock`,
    async () => {
      const payload = JSON.stringify(snapshot, null, 2) + "\n";
      await writeJsonAtomic(filePath, payload, { mode: 0o644 });
    },
    SNAPSHOT_LOCK_OPTIONS
  );

  return filePath;
}

/** 删除指定上游的快照缓存文件（不存在时返回 false） */
export async function deleteUpstreamSnapshot(
  upstreamName: string,
  customHome?: string
): Promise<boolean> {
  const filePath = getUpstreamSnapshotPath(upstreamName, customHome);
  if (!existsSync(filePath)) {
    return false;
  }
  await rm(filePath, { force: true });
  return true;
}

/** 同步上游工具快照选项 */
export interface SyncUpstreamSnapshotOptions {
  upstreamName: string;
  config: UpstreamServerConfig;
  connector: UpstreamMcpConnector;
  auth?: UpstreamResolvedAuth;
  customHome?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  clock?: Clock;
}

/**
 * 连接指定外部上游拉取最新工具元数据，执行确定性归一化与碰撞拦截，
 * 仅重写 ~/.actiondock/upstream-snapshots/<name>.json 并返回变更差异。
 */
export async function syncUpstreamSnapshot(
  options: SyncUpstreamSnapshotOptions
): Promise<{
  snapshot: UpstreamSnapshot;
  previousSnapshot?: UpstreamSnapshot;
  diff: UpstreamSnapshotDiff;
  snapshotPath: string;
}> {
  const { upstreamName, config, connector, auth, customHome, signal, timeoutMs, clock } = options;
  assertValidUpstreamName(upstreamName);
  const packageId = formatUpstreamPackageId(upstreamName);

  let previousSnapshot: UpstreamSnapshot | undefined;
  try {
    previousSnapshot = await loadUpstreamSnapshotAsync(upstreamName, customHome);
  } catch {
    // 既有快照损坏时允许本次同步重建覆盖
    previousSnapshot = undefined;
  }

  const listed = await connector.listTools({
    upstreamName,
    packageId,
    config,
    auth,
    signal,
    timeoutMs: timeoutMs ?? config.timeoutMs,
  });

  const snapshot = buildUpstreamSnapshot({
    upstreamName,
    rawTools: listed.tools,
    serverInfo: listed.serverInfo,
    toolFilter: config.toolFilter,
    syncedAt: (clock ?? defaultClock).now().toISOString(),
  });

  const snapshotPath = await saveUpstreamSnapshot(snapshot, customHome);
  const diff = diffUpstreamSnapshots(previousSnapshot, snapshot);

  return {
    snapshot,
    previousSnapshot,
    diff,
    snapshotPath,
  };
}
