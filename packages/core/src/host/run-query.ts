import type { RunRecord } from "@actiondock/sdk";
import type { CancelResult } from "../execution/types";
import type { ListRunsOptions } from "../service/types";
import type { PackageRuntime } from "../package/types";
import { createAbortError } from "../utils/abort-error";
import { filterByIntent } from "../utils/intent";
import { applyRunFilters, compareRunsByStartedAtDesc, fetchRunsBatch } from "../utils/run-filter";

/**
 * 运行记录聚合查询服务的宿主最小视图。
 */
export interface HostRunQueryTarget {
  ensureInitialized(): Promise<void>;
  getRuntime(packageId: string): PackageRuntime | undefined;
  listRuntimes(): PackageRuntime[];
}

/** 查询指定运行标识的记录详情（逐包探测首个命中）。 */
export async function getRun(
  self: HostRunQueryTarget,
  runId: string,
  signal?: AbortSignal
): Promise<RunRecord | undefined> {
  await self.ensureInitialized();
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }
  for (const runtime of self.listRuntimes()) {
    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }
    const record = await runtime.getRun(runId);
    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }
    if (record) return record;
  }
  return undefined;
}

/** 跨包联合查询运行记录：intent 场景分批扫描后内存过滤分页，其余下推或合并排序。 */
export async function listRuns(
  self: HostRunQueryTarget,
  query?: ListRunsOptions,
  signal?: AbortSignal
): Promise<RunRecord[]> {
  await self.ensureInitialized();
  const effectiveSignal = signal ?? query?.signal;
  if (effectiveSignal?.aborted) {
    throw createAbortError(effectiveSignal.reason);
  }
  const runtimes = resolveQueryRuntimes(self, query);

  // 当存在 intent 过滤时：分批读取并在内存中累积命中记录，先过滤后分页
  if (query?.intent) {
    const intentStr = query.intent;
    const matchedRecords: RunRecord[] = [];
    const BATCH_SIZE = 100;
    const targetLimit = query.limit;
    const targetOffset = query.offset ?? 0;
    const neededCount = targetLimit !== undefined ? targetOffset + targetLimit : Infinity;
    const singleRuntime = runtimes.length === 1;

    for (const runtime of runtimes) {
      let batchOffset = 0;
      let reachedNeeded = false;
      while (true) {
        if (effectiveSignal?.aborted) {
          throw createAbortError(effectiveSignal.reason);
        }
        const { records: filtered, rawCount, done } = await fetchRunsBatch(
          runtime,
          query,
          batchOffset,
          BATCH_SIZE,
          effectiveSignal
        );
        if (effectiveSignal?.aborted) {
          throw createAbortError(effectiveSignal.reason);
        }
        if (rawCount === 0) break;
        batchOffset += rawCount;

        const intentMatched = filterByIntent(
          filtered,
          intentStr,
          [(r) => r.id, (r) => r.actionId, (r) => r.status, (r) => r.packageId],
          false
        );
        matchedRecords.push(...intentMatched);

        if (matchedRecords.length >= neededCount) {
          reachedNeeded = true;
          break;
        }
        if (done) {
          break;
        }
      }
      if (reachedNeeded && singleRuntime) break;
    }
    matchedRecords.sort(compareRunsByStartedAtDesc);

    const end = targetLimit !== undefined ? targetOffset + targetLimit : undefined;
    return matchedRecords.slice(targetOffset, end);
  }

  // 当不存在 intent 过滤时：
  if (runtimes.length === 1) {
    if (effectiveSignal?.aborted) {
      throw createAbortError(effectiveSignal.reason);
    }
    const runtime = runtimes[0];
    const recs = await runtime.listRuns(query ? { ...query, signal: effectiveSignal } : { signal: effectiveSignal });
    if (effectiveSignal?.aborted) {
      throw createAbortError(effectiveSignal.reason);
    }
    return recs.map((r) => ({
      ...r,
      packageId: (r as any).packageId || runtime.packageId,
    }));
  }

  // 跨包联合查询：下推 limit/offset 或合并排序
  const records: RunRecord[] = [];
  const fetchLimit = query?.limit !== undefined
    ? (query.offset ?? 0) + query.limit
    : undefined;
  for (const runtime of runtimes) {
    if (effectiveSignal?.aborted) {
      throw createAbortError(effectiveSignal.reason);
    }
    const recs = await runtime.listRuns({
      ...query,
      offset: 0,
      limit: fetchLimit,
      signal: effectiveSignal,
    });
    if (effectiveSignal?.aborted) {
      throw createAbortError(effectiveSignal.reason);
    }
    for (const r of recs) {
      records.push({
        ...r,
        packageId: (r as any).packageId || runtime.packageId,
      });
    }
  }
  records.sort(compareRunsByStartedAtDesc);
  const start = query?.offset ?? 0;
  const end = query?.limit !== undefined ? start + query.limit : undefined;
  return records.slice(start, end);
}

/** 跨包统计符合条件的运行记录总数：intent 场景分批扫描，其余优先下推 countRuns。 */
export async function countRuns(
  self: HostRunQueryTarget,
  query?: ListRunsOptions,
  signal?: AbortSignal
): Promise<number> {
  await self.ensureInitialized();
  const effectiveSignal = signal ?? query?.signal;
  if (effectiveSignal?.aborted) {
    throw createAbortError(effectiveSignal.reason);
  }
  const runtimes = resolveQueryRuntimes(self, query);

  if (query?.intent) {
    const intentStr = query.intent;
    let count = 0;
    const BATCH_SIZE = 100;
    for (const runtime of runtimes) {
      if (effectiveSignal?.aborted) {
        throw createAbortError(effectiveSignal.reason);
      }
      let batchOffset = 0;
      while (true) {
        if (effectiveSignal?.aborted) {
          throw createAbortError(effectiveSignal.reason);
        }
        const { records: filtered, rawCount, done } = await fetchRunsBatch(
          runtime,
          query,
          batchOffset,
          BATCH_SIZE,
          effectiveSignal
        );
        if (effectiveSignal?.aborted) {
          throw createAbortError(effectiveSignal.reason);
        }
        if (rawCount === 0) break;
        batchOffset += rawCount;

        const intentMatched = filterByIntent(
          filtered,
          intentStr,
          [(r) => r.id, (r) => r.actionId, (r) => r.status, (r) => r.packageId],
          false
        );
        count += intentMatched.length;

        if (done) {
          break;
        }
      }
    }
    return count;
  }

  let total = 0;
  for (const runtime of runtimes) {
    if (effectiveSignal?.aborted) {
      throw createAbortError(effectiveSignal.reason);
    }
    if (typeof runtime.countRuns === "function") {
      total += await runtime.countRuns(query ? { ...query, signal: effectiveSignal } : { signal: effectiveSignal });
    } else {
      const all = await runtime.listRuns({
        actionId: query?.actionId,
        status: query?.status,
        channel: query?.channel,
        view: query?.view,
        since: query?.since,
        until: query?.until,
        rootRunId: query?.rootRunId,
        parentRunId: query?.parentRunId,
        requestIds: query?.requestIds,
        limit: 100_000,
        signal: effectiveSignal,
      });
      if (effectiveSignal?.aborted) {
        throw createAbortError(effectiveSignal.reason);
      }
      total += applyRunFilters(all, query ?? {}).length;
    }
  }
  return total;
}

/** 按条件清空历史运行记录（可选包范围）。 */
export async function clearRuns(
  self: HostRunQueryTarget,
  options?: {
    packageId?: string;
    actionId?: string;
    status?: string;
    olderThanMs?: number;
    keep?: number;
  }
): Promise<number> {
  await self.ensureInitialized();
  const runtimes = options?.packageId
    ? [self.getRuntime(options.packageId)].filter(Boolean) as PackageRuntime[]
    : self.listRuntimes();
  let total = 0;
  for (const runtime of runtimes) {
    const res = await runtime.clearRuns(options);
    total += res;
  }
  return total;
}

/** 按保留策略清理过期及超额的终态运行记录。 */
export async function cleanExpiredRuns(
  self: HostRunQueryTarget,
  policy?: import("../storage/types").RunsRetentionPolicy
): Promise<number> {
  await self.ensureInitialized();
  let total = 0;
  for (const runtime of self.listRuntimes()) {
    if (typeof runtime.cleanExpiredRuns === "function") {
      const res = await runtime.cleanExpiredRuns(policy);
      total += res;
    }
  }
  return total;
}

/** 取消指定在运行的任务（逐包探测首个命中）。 */
export async function cancelRun(
  self: HostRunQueryTarget,
  runId: string,
  reason?: string
): Promise<CancelResult> {
  await self.ensureInitialized();
  for (const runtime of self.listRuntimes()) {
    const res = await runtime.cancelRun(runId, reason);
    if (res.outcome !== "not_found") {
      return res;
    }
  }
  return { outcome: "not_found", runId };
}

/** 解析查询目标运行时集合：单包限定、白名单过滤或全部已注册包。 */
function resolveQueryRuntimes(
  self: HostRunQueryTarget,
  query?: ListRunsOptions
): PackageRuntime[] {
  return query?.packageId
    ? ([self.getRuntime(query.packageId)].filter(Boolean) as PackageRuntime[])
    : query?.packageAllowlist && query.packageAllowlist.length > 0
      ? (query.packageAllowlist.map((id) => self.getRuntime(id)).filter(Boolean) as PackageRuntime[])
      : self.listRuntimes();
}
