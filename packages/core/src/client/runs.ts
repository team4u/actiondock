import type { RunRecord } from "@actiondock/sdk";
import type { RemoteClientRequestOptions } from "./transport";
import { buildQueryString, fetchRemoteJson } from "./transport";

/** 远端运行记录域端点。 */

/** 拉取单条远端运行记录。 */
export async function fetchRemoteRun(
  serverUrl: string,
  runId: string,
  token?: string,
  options?: RemoteClientRequestOptions
): Promise<RunRecord> {
  return fetchRemoteJson<RunRecord>(serverUrl, `/api/v2/runs/${encodeURIComponent(runId)}`, token, {
    ...options,
    errorPrefix: `Failed to fetch remote run '${runId}'`,
  });
}

/** 取消远端运行。 */
export async function cancelRemoteRun(
  serverUrl: string,
  runId: string,
  token?: string,
  reason?: string,
  options?: RemoteClientRequestOptions
): Promise<{ ok: boolean; runId: string; status: string }> {
  return fetchRemoteJson(serverUrl, `/api/v2/runs/${encodeURIComponent(runId)}/cancel`, token, {
    ...options,
    method: "POST",
    body: { reason },
    errorPrefix: `Failed to cancel remote run '${runId}'`,
  });
}

/** 分页查询远端运行记录列表。 */
export async function fetchRemoteRuns(
  serverUrl: string,
  token?: string,
  options?: {
    status?: string;
    actionId?: string;
    packageId?: string;
    channel?: string;
    view?: string;
    since?: string;
    until?: string;
    rootRunId?: string;
    parentRunId?: string;
    withTotal?: boolean;
    intent?: string;
    limit?: number;
    offset?: number;
    requestIds?: string[];
  } & RemoteClientRequestOptions
): Promise<{ ok: boolean; total?: number; items: RunRecord[]; limit?: number; offset?: number }> {
  return fetchRemoteJson(
    serverUrl,
    `/api/v2/runs${buildQueryString({
      status: options?.status,
      actionId: options?.actionId,
      packageId: options?.packageId,
      channel: options?.channel,
      view: options?.view,
      since: options?.since,
      until: options?.until,
      rootRunId: options?.rootRunId,
      parentRunId: options?.parentRunId,
      withTotal: options?.withTotal ? true : undefined,
      intent: options?.intent,
      limit: options?.limit,
      offset: options?.offset,
      requestIds: options?.requestIds && options.requestIds.length > 0 ? options.requestIds : undefined,
    })}`,
    token,
    { ...options, errorPrefix: "Failed to fetch remote runs" }
  );
}

/** 清空远端运行记录（可按包、Action、状态、保留时长、保留数量过滤清除范围）。 */
export async function clearRemoteRuns(
  serverUrl: string,
  token?: string,
  options?: {
    packageId?: string;
    actionId?: string;
    status?: string;
    olderThanMs?: number;
    keep?: number;
  } & RemoteClientRequestOptions
): Promise<{ ok: boolean; clearedCount: number }> {
  return fetchRemoteJson(serverUrl, "/api/v2/runs/clear", token, {
    ...options,
    method: "POST",
    body: options || {},
    errorPrefix: "Failed to clear remote runs",
  });
}

/** 按保留策略清理远端过期及超额运行记录。 */
export async function cleanExpiredRemoteRuns(
  serverUrl: string,
  token?: string,
  options?: import("../storage/types").RunsRetentionPolicy & RemoteClientRequestOptions
): Promise<{ ok: boolean; cleanedCount: number }> {
  return fetchRemoteJson(serverUrl, "/api/v2/runs/clean-expired", token, {
    ...options,
    method: "POST",
    body: options || {},
    errorPrefix: "Failed to clean expired remote runs",
  });
}
