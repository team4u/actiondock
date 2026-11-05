import type { RunRecord } from "@actiondock/sdk";
import type { RunsQueryFilterOptions } from "./types";

/**
 * 运行记录内存过滤的单一事实源。
 *
 * 统一收敛 channel/view/since/until/rootRunId/parentRunId 六个维度的内存过滤语义，
 * host 跨包批处理路径与 package runtime 的 requestIds 反查、listRuns 回退路径共用本函数；
 * 新增查询过滤维度时仅需在此扩展，杜绝跨包查询语义分叉。
 *
 * @param records 待过滤的运行记录集合
 * @param query 过滤条件（缺省维度不过滤）
 * @returns 满足全部已声明维度的记录子集
 */
export function applyRunRecordFilters(
  records: RunRecord[],
  query?: Pick<
    RunsQueryFilterOptions,
    "channel" | "view" | "since" | "until" | "rootRunId" | "parentRunId"
  >
): RunRecord[] {
  let filtered = records;
  if (query?.channel) filtered = filtered.filter((r) => r.origin?.channel === query.channel);
  if (query?.view) filtered = filtered.filter((r) => r.origin?.viewName === query.view);
  if (query?.since) filtered = filtered.filter((r) => r.startedAt >= query.since!);
  if (query?.until) filtered = filtered.filter((r) => r.startedAt <= query.until!);
  if (query?.rootRunId) filtered = filtered.filter((r) => r.rootRunId === query.rootRunId);
  if (query?.parentRunId) filtered = filtered.filter((r) => r.parentRunId === query.parentRunId);
  return filtered;
}
