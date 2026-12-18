import type { RunRecord } from "@actiondock/sdk";
import type { PackageRunQueryOptions } from "../package/types";
import type { RunsQueryFilterOptions } from "../storage/types";

export type { RunsQueryFilterOptions };

/**
 * 运行记录内存过滤链的单一事实源。
 *
 * channel/view/since/until/rootRunId/parentRunId（及可选的 actionId/status）
 * 全部在此集中实现，供宿主聚合层与包运行时共同消费；
 * 任何过滤条件变更只需修改本函数。
 */
export function applyRunFilters<T extends RunRecord>(
  records: T[],
  query: RunsQueryFilterOptions & { actionId?: string; status?: string }
): T[] {
  let filtered = records;
  if (query.actionId) filtered = filtered.filter((r) => r.actionId === query.actionId);
  if (query.actionIds !== undefined) {
    const allowedActionIds = new Set(query.actionIds);
    filtered = filtered.filter((r) => allowedActionIds.has(r.actionId));
  }
  if (query.status) filtered = filtered.filter((r) => r.status === query.status);
  if (query.channel) filtered = filtered.filter((r) => r.origin?.channel === query.channel);
  if (query.view) filtered = filtered.filter((r) => r.origin?.viewName === query.view);
  if (query.unownedOnly) filtered = filtered.filter((r) => r.origin?.serviceId === undefined);
  if (query.serviceId !== undefined) {
    filtered = filtered.filter((r) => r.origin?.serviceId === query.serviceId ||
      (query.includeUnowned && r.origin?.serviceId === undefined));
  }
  if (query.tokenId !== undefined) filtered = filtered.filter((r) => r.origin?.tokenId === query.tokenId);
  if (query.viewId !== undefined) filtered = filtered.filter((r) => r.origin?.viewId === query.viewId);
  if (query.since) filtered = filtered.filter((r) => r.startedAt >= query.since!);
  if (query.until) filtered = filtered.filter((r) => r.startedAt <= query.until!);
  if (query.rootRunId) filtered = filtered.filter((r) => r.rootRunId === query.rootRunId);
  if (query.parentRunId) filtered = filtered.filter((r) => r.parentRunId === query.parentRunId);
  return filtered;
}

/** 运行记录按开始时间倒序排序的统一比较器 */
export function compareRunsByStartedAtDesc(a: RunRecord, b: RunRecord): number {
  return new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime();
}

/**
 * 运行记录分批拉取工具：从单个运行时按固定批大小迭代读取，
 * 每批先做 packageId 归一化，再应用统一内存过滤链。
 * rawCount 为过滤前的原始批大小（供游标推进），done 为 true 表示该运行时已无更多批次。
 */
export async function fetchRunsBatch(
  runtime: {
    packageId: string;
    listRuns(query?: PackageRunQueryOptions): Promise<RunRecord[]>;
  },
  query: PackageRunQueryOptions,
  batchOffset: number,
  batchSize: number,
  signal?: AbortSignal
): Promise<{ records: RunRecord[]; rawCount: number; done: boolean }> {
  const batch = await runtime.listRuns({
    actionId: query.actionId,
    actionIds: query.actionIds,
    status: query.status,
    channel: query.channel,
    view: query.view,
    serviceId: query.serviceId,
    tokenId: query.tokenId,
    viewId: query.viewId,
    includeUnowned: query.includeUnowned,
    unownedOnly: query.unownedOnly,
    since: query.since,
    until: query.until,
    rootRunId: query.rootRunId,
    parentRunId: query.parentRunId,
    requestIds: query.requestIds,
    limit: batchSize,
    offset: batchOffset,
    signal,
  });
  const normalized = batch.map((r) => ({
    ...r,
    packageId: (r as any).packageId || runtime.packageId,
  }));
  return {
    records: applyRunFilters(normalized, query),
    rawCount: batch.length,
    done: batch.length < batchSize,
  };
}
