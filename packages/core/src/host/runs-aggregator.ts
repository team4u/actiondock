import type { RunRecord } from "@actiondock/sdk";
import type { PackageRuntime } from "../package/types";
import type { ListRunsOptions } from "../service/types";
import { createAbortError } from "../ipc/service";
import { applyRunRecordFilters } from "../storage/run-filter";
import { filterByIntent } from "../utils/intent";

/** 并发解析运行记录归属包（公共端口查询，不新建执行服务） */
export async function findRunOwnerRuntime(
  runtimes: readonly PackageRuntime[],
  runId: string
): Promise<PackageRuntime | undefined> {
  const results = await Promise.all(
    runtimes.map(async (rt) => ({ rt, record: await rt.getRun(runId).catch(() => undefined) }))
  );
  return results.find((r) => r.record !== undefined)?.rt;
}

/**
 * 包装异步操作以响应 AbortSignal 取消信号。
 * 若信号已中止立即抛出 AbortError，否则挂载一次性中止监听并在操作完成时注销。
 */
export function withAbortSignal<T>(op: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }
  if (!signal) {
    return op();
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(createAbortError(signal.reason));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    op().then(
      (res) => {
        signal.removeEventListener("abort", onAbort);
        resolve(res);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

/**
 * 意图检索的分批拉取异步生成器（单一事实源）。
 *
 * 统一收敛「分批读取 + 归一化 packageId + 六维过滤 + intent 匹配」链路：
 * host 的 listRuns（单包与跨包）与 countRuns 意图分支均委托本生成器，
 * 避免各路径各持一份内存过滤链拷贝。
 *
 * @param runtime 目标包运行时
 * @param query 原始查询（仅下推存储支持的过滤字段）
 * @param intentStr 意图检索模式
 * @param signal 取消信号（批间与批内双重检测）
 */
async function* iterateIntentMatchedRuns(
  runtime: PackageRuntime,
  query: ListRunsOptions,
  intentStr: string,
  signal?: AbortSignal
): AsyncGenerator<RunRecord> {
  const BATCH_SIZE = 100;
  let batchOffset = 0;
  while (true) {
    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }
    const batch = await runtime.listRuns({
      actionId: query.actionId,
      status: query.status,
      channel: query.channel,
      view: query.view,
      since: query.since,
      until: query.until,
      rootRunId: query.rootRunId,
      parentRunId: query.parentRunId,
      requestIds: query.requestIds,
      limit: BATCH_SIZE,
      offset: batchOffset,
      signal,
    });
    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }
    if (batch.length === 0) break;
    batchOffset += batch.length;

    const normalized = batch.map((r) => ({
      ...r,
      packageId: (r as any).packageId || runtime.packageId,
    }));

    const filtered = applyRunRecordFilters(normalized, query);

    const intentMatched = filterByIntent(
      filtered,
      intentStr,
      [(r) => r.id, (r) => r.actionId, (r) => r.status, (r) => r.packageId],
      false
    );
    for (const record of intentMatched) {
      yield record;
    }

    if (batch.length < BATCH_SIZE) {
      break;
    }
  }
}

/**
 * 跨运行时累积意图命中记录（listRuns 与 countRuns 意图分支的单一事实源）。
 *
 * 单 runtime 时按 neededCount 早停（limit + offset 即所需数量）；多 runtime 时
 * 全量拉取后按启动时间降序合并，保证跨包分页切片的全序稳定。
 */
export async function collectIntentMatchedRunsAcrossRuntimes(
  runtimes: readonly PackageRuntime[],
  query: ListRunsOptions,
  intentStr: string,
  signal?: AbortSignal,
  neededCount?: number
): Promise<RunRecord[]> {
  const matchedRecords: RunRecord[] = [];
  const needed = neededCount ?? Infinity;

  if (runtimes.length === 1) {
    for await (const record of iterateIntentMatchedRuns(runtimes[0], query, intentStr, signal)) {
      matchedRecords.push(record);
      if (matchedRecords.length >= needed) {
        break;
      }
    }
    return matchedRecords;
  }

  for (const runtime of runtimes) {
    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }
    for await (const record of iterateIntentMatchedRuns(runtime, query, intentStr, signal)) {
      matchedRecords.push(record);
    }
  }
  matchedRecords.sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());
  return matchedRecords;
}

/** 运行记录降序合并（意图分支与跨包联合查询共用） */
export function sortRunRecordsByStartedAtDesc(records: RunRecord[]): RunRecord[] {
  records.sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());
  return records;
}

/** 运行记录分页切片（limit/offset 纯函数，意图分支与跨包联合查询共用） */
export function sliceRunRecords(records: readonly RunRecord[], limit?: number, offset?: number): RunRecord[] {
  const start = offset ?? 0;
  const end = limit !== undefined ? start + limit : undefined;
  return records.slice(start, end);
}
