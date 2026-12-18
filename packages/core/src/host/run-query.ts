import { ActionDockError, CAPABILITY_UNAVAILABLE } from "../errors";
import { assertRunOriginFilter, type RunsClearOptions, type RunsRetentionPolicy, type ScopedRunCleanup } from "../storage/types";
import type { RunRecord } from "@actiondock/sdk";
import type { CancelResult } from "../execution/types";
import type { ListRunsOptions, RunsPort } from "../service/types";
import type { PackageRunQueryOptions, PackageRuntime } from "../package/types";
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

export type RunScopePredicate = (run: Pick<RunRecord, "packageId" | "actionId">) => boolean;

type ScopedRunsPage = { runs: RunRecord[]; total: number };
type ScopedRunsQuery = (query: ListRunsOptions, allows: RunScopePredicate) => Promise<ScopedRunsPage | undefined>;
const scopedRunsQueries = new WeakMap<RunsPort, ScopedRunsQuery>();

/** 仅为原始宿主端口绑定下推能力，确保外层替换列表时仍能实施自己的约束。 */
export function bindScopedRunsQuery(port: RunsPort, page: ScopedRunsQuery): void {
  const { list, count } = port;
  scopedRunsQueries.set(port, async (query, allows) => {
    if (port.list === list && port.count === count) return page(query, allows);
    return undefined;
  });
}

export function getScopedRunsQuery(port: RunsPort): ScopedRunsQuery | undefined {
  return scopedRunsQueries.get(port);
}

/**
 * 统一中止检查：信号已中止时抛出标准中止错误。
 * 收敛本模块十余处成对 if (signal?.aborted) 防御块。
 */
function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }
}

/** packageId 归一化单点：记录缺少包标识时回退到所属运行时。 */
function normalizeRunRecord(runtime: PackageRuntime, r: RunRecord): RunRecord {
  return {
    ...r,
    packageId: (r as any).packageId || runtime.packageId,
  };
}

/** 运行记录分批扫描的批大小。 */
const RUN_SCAN_BATCH_SIZE = 100;

/**
 * intent 分批扫描生成器（listRuns 与 countRuns 的共享单一事实源）：
 * 逐运行时按固定批大小拉取并应用 intent 内存过滤，每批产出命中记录；
 * 到达运行时末尾自动推进，目标条数上界与提前停止由消费方控制。
 */
async function* scanRunsWithIntent(
  runtimes: PackageRuntime[],
  query: PackageRunQueryOptions,
  intentStr: string,
  signal: AbortSignal | undefined
): AsyncGenerator<RunRecord[], void, unknown> {
  for (const runtime of runtimes) {
    assertNotAborted(signal);
    let batchOffset = 0;
    while (true) {
      assertNotAborted(signal);
      const { records: filtered, rawCount, done } = await fetchRunsBatch(
        runtime,
        query,
        batchOffset,
        RUN_SCAN_BATCH_SIZE,
        signal
      );
      assertNotAborted(signal);
      if (rawCount === 0) break;
      batchOffset += rawCount;

      const intentMatched = filterByIntent(
        filtered,
        intentStr,
        [(r) => r.id, (r) => r.actionId, (r) => r.status, (r) => r.packageId],
        false
      );
      yield intentMatched;

      if (done) {
        break;
      }
    }
  }
}

/** 查询指定运行标识的记录详情（逐包探测首个命中）。 */
export async function getRun(
  self: HostRunQueryTarget,
  runId: string,
  signal?: AbortSignal
): Promise<RunRecord | undefined> {
  await self.ensureInitialized();
  assertNotAborted(signal);
  for (const runtime of self.listRuntimes()) {
    assertNotAborted(signal);
    const record = await runtime.getRun(runId);
    assertNotAborted(signal);
    if (record) return record;
  }
  return undefined;
}

/** 跨包联合查询运行记录：intent 场景经 scanRunsWithIntent 分批扫描后内存过滤分页，其余下推或合并排序。 */
export async function listRuns(
  self: HostRunQueryTarget,
  query?: ListRunsOptions,
  signal?: AbortSignal
): Promise<RunRecord[]> {
  await self.ensureInitialized();
  assertRunOriginFilter(query);
  const effectiveSignal = signal ?? query?.signal;
  assertNotAborted(effectiveSignal);
  const runtimes = resolveQueryRuntimes(self, query);

  // 当存在 intent 过滤时：分批扫描并在内存中累积命中记录，先过滤后分页
  if (query?.intent) {
    const targetLimit = query.limit;
    const targetOffset = query.offset ?? 0;
    const neededCount = targetLimit !== undefined ? targetOffset + targetLimit : Infinity;
    const matchedRecords: RunRecord[] = [];
    const singleRuntime = runtimes.length === 1;

    for await (const batch of scanRunsWithIntent(runtimes, query, query.intent, effectiveSignal)) {
      matchedRecords.push(...batch);
      if (singleRuntime && matchedRecords.length >= neededCount) break;
    }
    matchedRecords.sort(compareRunsByStartedAtDesc);

    const end = targetLimit !== undefined ? targetOffset + targetLimit : undefined;
    return matchedRecords.slice(targetOffset, end);
  }

  // 当不存在 intent 过滤时：
  if (runtimes.length === 1) {
    assertNotAborted(effectiveSignal);
    const runtime = runtimes[0];
    const recs = await runtime.listRuns(query ? { ...query, signal: effectiveSignal } : { signal: effectiveSignal });
    assertNotAborted(effectiveSignal);
    return recs.map((r) => normalizeRunRecord(runtime, r));
  }

  // 跨包联合查询：下推 limit/offset 或合并排序
  const records: RunRecord[] = [];
  const fetchLimit = query?.limit !== undefined
    ? (query.offset ?? 0) + query.limit
    : undefined;
  for (const runtime of runtimes) {
    assertNotAborted(effectiveSignal);
    const recs = await runtime.listRuns({
      ...query,
      offset: 0,
      limit: fetchLimit,
      signal: effectiveSignal,
    });
    assertNotAborted(effectiveSignal);
    for (const r of recs) {
      records.push(normalizeRunRecord(runtime, r));
    }
  }
  records.sort(compareRunsByStartedAtDesc);
  const start = query?.offset ?? 0;
  const end = query?.limit !== undefined ? start + query.limit : undefined;
  return records.slice(start, end);
}

/** 跨包统计符合条件的运行记录总数：intent 场景经 scanRunsWithIntent 分批扫描，其余优先下推 countRuns。 */
export async function countRuns(
  self: HostRunQueryTarget,
  query?: ListRunsOptions,
  signal?: AbortSignal
): Promise<number> {
  await self.ensureInitialized();
  assertRunOriginFilter(query);
  const effectiveSignal = signal ?? query?.signal;
  assertNotAborted(effectiveSignal);
  const runtimes = resolveQueryRuntimes(self, query);

  if (query?.intent) {
    let count = 0;
    for await (const batch of scanRunsWithIntent(runtimes, query, query.intent, effectiveSignal)) {
      count += batch.length;
    }
    return count;
  }

  let total = 0;
  for (const runtime of runtimes) {
    assertNotAborted(effectiveSignal);
    if (typeof runtime.countRuns === "function") {
      total += await runtime.countRuns(query ? { ...query, signal: effectiveSignal } : { signal: effectiveSignal });
    } else {
      const all = await runtime.listRuns({
        actionId: query?.actionId,
        status: query?.status,
        channel: query?.channel,
        view: query?.view,
        serviceId: query?.serviceId,
        tokenId: query?.tokenId,
        viewId: query?.viewId,
        includeUnowned: query?.includeUnowned,
        unownedOnly: query?.unownedOnly,
        since: query?.since,
        until: query?.until,
        rootRunId: query?.rootRunId,
        parentRunId: query?.parentRunId,
        requestIds: query?.requestIds,
        limit: 100_000,
        signal: effectiveSignal,
      });
      assertNotAborted(effectiveSignal);
      total += applyRunFilters(all, query ?? {}).length;
    }
  }
  return total;
}

/** 在包内完成授权过滤后，按宿主既有顺序合并分页。 */
export async function pageScopedRuns(
  self: HostRunQueryTarget,
  query: ListRunsOptions,
  allows: RunScopePredicate
): Promise<ScopedRunsPage> {
  await self.ensureInitialized();
  assertRunOriginFilter(query);
  const { signal, offset = 0, limit = 50 } = query;
  assertNotAborted(signal);
  const runtimes = resolveQueryRuntimes(self, query);
  const fetchLimit = offset + limit;
  const runs: RunRecord[] = [];
  let total = 0;

  for (const runtime of runtimes) {
    assertNotAborted(signal);
    const actionIds = await runtime.listRunActionIds?.(signal);
    assertNotAborted(signal);
    const allowedActionIds = actionIds?.filter((actionId) => allows({ packageId: runtime.packageId, actionId }));
    if (allowedActionIds?.length === 0) continue;
    const filters = { ...query, actionIds: allowedActionIds, offset: undefined, limit: undefined };

    if (query.intent) {
      for await (const batch of scanRunsWithIntent([runtime], filters, query.intent, signal)) {
        const allowed = batch.filter(allows);
        total += allowed.length;
        runs.push(...allowed);
      }
    } else if (allowedActionIds && runtime.countRuns && !query.requestIds?.length) {
      const singleRuntime = runtimes.length === 1;
      const page = await runtime.listRuns({
        ...filters,
        offset: singleRuntime ? offset : 0,
        limit: singleRuntime ? limit : fetchLimit,
      });
      assertNotAborted(signal);
      total += await runtime.countRuns(filters);
      assertNotAborted(signal);
      const normalized = page.map((run) => normalizeRunRecord(runtime, run));
      if (singleRuntime) return { runs: normalized, total };
      for (const run of normalized) runs.push(run);
    } else {
      // 反查按幂等关联计数，保留同一运行的多条关联。旧运行时则按原始记录分批读取。
      const batchSize = allowedActionIds && query.requestIds?.length ? undefined : RUN_SCAN_BATCH_SIZE;
      let batchOffset = 0;
      let matched = 0;
      while (true) {
        const batch = await runtime.listRuns({ ...filters, offset: batchOffset, limit: batchSize });
        assertNotAborted(signal);
        for (const raw of batch) {
          const run = normalizeRunRecord(runtime, raw);
          if (!allows(run) || applyRunFilters([run], filters).length === 0) continue;
          if (matched < fetchLimit) runs.push(run);
          matched++;
        }
        if (batchSize === undefined || batch.length < batchSize) break;
        batchOffset += batch.length;
      }
      total += matched;
    }
  }

  if (query.intent || runtimes.length > 1) runs.sort(compareRunsByStartedAtDesc);
  return { runs: runs.slice(offset, fetchLimit), total };
}

/** 仅使用支持归属隔离的端口执行受管清理。 */
export async function cleanupScopedRuns(
  self: HostRunQueryTarget,
  scope: ScopedRunCleanup,
  operation: { kind: "clear"; options: RunsClearOptions & { packageId?: string } }
    | { kind: "expired"; policy: RunsRetentionPolicy },
): Promise<number> {
  await self.ensureInitialized();
  const targets = resolveQueryRuntimes(self, operation.kind === "clear" ? operation.options : undefined);
  let total = 0;
  for (const runtime of targets) {
    if (operation.kind === "clear" && runtime.clearScopedRuns) {
      total += await runtime.clearScopedRuns(operation.options, scope);
    } else if (operation.kind === "expired" && runtime.cleanExpiredScopedRuns) {
      total += await runtime.cleanExpiredScopedRuns(operation.policy, scope);
    } else {
      throw new ActionDockError(CAPABILITY_UNAVAILABLE, "Package runtime cannot clean runs by owner");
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
