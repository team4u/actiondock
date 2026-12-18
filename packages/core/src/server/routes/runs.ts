import {
  ACCESS_DENIED,
  ActionDockError,
  CAPABILITY_UNAVAILABLE,
  EVENT_BACKPRESSURE_LIMIT,
  EVENT_CURSOR_EXPIRED,
  EXECUTION_FAILED,
  INVALID_ARGUMENT,
  INVALID_JSON,
  PACKAGE_FORBIDDEN,
  REQUEST_TOO_LARGE,
  RUN_ALREADY_FINISHED,
  RUN_INTERRUPTED,
  RUN_NOT_FOUND,
  RUNS_CLEAR_ERROR,
  RUNS_LIST_ERROR,
  SERVER_ERROR,
} from "../../errors";
import { isTerminalRunStatus, type ScopedRunCleanup } from "../../storage/types";
import type { ExecutionEvent, RunRecord } from "@actiondock/sdk";
import type { ListRunsOptions } from "../../service/types";
import { getScopedRunsQuery, type RunScopePredicate } from "../../host/run-query";
import { createAbortError } from "../../utils/abort-error";
import { parseDuration } from "../../utils";
import { readOptionalJsonBody } from "../body";
import { parseActionRef } from "../../catalog/resolve-action";
import {
  actionForbiddenResponse,
  getSubPath,
  isActionAllowedByPolicy,
  isFullAccessGranted,
  isPackageAllowedByPolicy,
  isPackageVisibleByPolicy,
  jsonResponse,
  packageForbiddenResponse,
  type RouteContext,
} from "./common";
import type { EffectiveServerPolicy } from "../types";

function errorResponse(
  code: string,
  message: string,
  status: number,
  corsHeaders?: Record<string, string>,
  extraError?: Record<string, unknown>
): Response {
  return jsonResponse(
    { ok: false, error: extraError ? { code, message, ...extraError } : { code, message } },
    status,
    corsHeaders
  );
}

/** 校验单条运行记录的包可见性与动作级访问权限。 */
function authorizeRunAccess(
  run: RunRecord,
  policy: EffectiveServerPolicy,
  corsHeaders: Record<string, string>
): Response | null {
  if (!ownsRun(run, policy)) {
    return errorResponse(RUN_NOT_FOUND, `Run '${run.id}' not found`, 404, corsHeaders);
  }
  if (!isPackageVisibleByPolicy(run.packageId, policy)) {
    return packageForbiddenResponse(run.packageId, corsHeaders);
  }
  if (!isActionAllowedByPolicy({ packageId: run.packageId, actionId: run.actionId }, policy)) {
    return actionForbiddenResponse({ packageId: run.packageId, actionId: run.actionId }, corsHeaders);
  }
  return null;
}

function ownsRun(run: RunRecord, policy: EffectiveServerPolicy): boolean {
  const identity = policy.identity;
  return identity
    ? run.origin?.serviceId === identity.serviceId && run.origin.tokenId === identity.tokenId
    : run.origin?.serviceId === undefined;
}

function cleanupScope(ctx: RouteContext): ScopedRunCleanup | undefined {
  if (!ctx.activePolicy.identity) return { filter: { unownedOnly: true } };
  if (!ctx.isAccessCurrent) return undefined;
  const { serviceId, tokenId } = ctx.activePolicy.identity;
  return { filter: { serviceId, tokenId }, isAccessCurrent: ctx.isAccessCurrent };
}

function cleanupError(err: unknown, ctx: RouteContext): Response {
  const code = err instanceof ActionDockError ? err.code : RUNS_CLEAR_ERROR;
  const status = code === CAPABILITY_UNAVAILABLE ? 501 : code === ACCESS_DENIED ? 403 : 500;
  return errorResponse(code, err instanceof Error ? err.message : String(err), status, ctx.corsHeaders);
}

/** 读取可选 JSON 请求体；失败时返回与 actions 路由对齐的 413/400 结构化错误信封。 */
async function readRunsOptionalBody(
  ctx: RouteContext,
  shouldRead = true
): Promise<{ ok: true; body: any } | { ok: false; response: Response }> {
  if (!shouldRead) {
    return { ok: true, body: {} };
  }
  const readResult = await readOptionalJsonBody(ctx.req, { maxBytes: ctx.options.maxBodyBytes });
  if (readResult.ok) {
    return { ok: true, body: readResult.body };
  }
  const err = readResult.error as any;
  const isTooLarge = err?.name === "RequestTooLargeError" || err?.code === "REQUEST_TOO_LARGE";
  return {
    ok: false,
    response: errorResponse(
      isTooLarge ? REQUEST_TOO_LARGE : INVALID_JSON,
      err.message,
      isTooLarge ? 413 : 400,
      ctx.corsHeaders
    ),
  };
}

/** 清理范围必须落在整包或精确动作授权内，全局清理必须显式拥有全部授权。 */
function resolveRunCleanupScope(
  packageId: string | undefined,
  actionId: string | undefined,
  policy: EffectiveServerPolicy
): { ok: true; filter: { packageId?: string; actionId?: string } } | { ok: false; reason: string } {
  if (isFullAccessGranted(policy)) {
    if (packageId && !isPackageVisibleByPolicy(packageId, policy)) {
      return {
        ok: false,
        reason: `Package '${packageId}' is not in the allowed package list`,
      };
    }
    return { ok: true, filter: { packageId, actionId } };
  }

  // 单动作清理必须解析出完整身份，避免鉴权与实际清理范围不一致。
  if (actionId) {
    let parsed: { packageId?: string; actionId: string };
    try {
      parsed = parseActionRef(actionId);
    } catch {
      return { ok: false, reason: `Invalid action reference '${actionId}'` };
    }
    // 全限定引用与显式 packageId 归一化后不一致必须拒绝，防止鉴权与过滤范围错位
    if (parsed.packageId && packageId && parsed.packageId !== packageId) {
      return {
        ok: false,
        reason: `Action reference '${parsed.packageId}/${parsed.actionId}' does not match the requested package scope '${packageId}'`,
      };
    }
    const targetPkgId = parsed.packageId || packageId;
    if (!targetPkgId) {
      return {
        ok: false,
        reason: "Restricted access policy requires a fully qualified 'packageId/actionId' action reference for run cleanup",
      };
    }
    if (!isActionAllowedByPolicy({ packageId: targetPkgId, actionId: parsed.actionId }, policy)) {
      return {
        ok: false,
        reason: `Action '${targetPkgId}/${parsed.actionId}' is not in the allowed action list`,
      };
    }
    // 以归一化完整引用传递，确保底层过滤范围与鉴权引用一致且不扩大
    return { ok: true, filter: { packageId: targetPkgId, actionId: parsed.actionId } };
  }

  // 无 actionId：必须有明确包范围，且该范围必须是整包授权
  if (!packageId) {
    return {
      ok: false,
      reason: "Restricted access policy requires an explicit 'packageId' or fully qualified 'actionId' scope for run cleanup",
    };
  }
  if (!isPackageAllowedByPolicy(packageId, policy)) {
    return {
      ok: false,
      reason: `Package '${packageId}' is not fully granted; run cleanup requires a fully granted package or an explicitly granted 'packageId/actionId' reference`,
    };
  }
  return { ok: true, filter: { packageId } };
}

/**
 * 处理历史运行记录查询、清理、详情及 SSE 流式日志接口。
 * 按子路径分派到独立的路由处理函数。
 */
export async function handleRunsRoutes(ctx: RouteContext): Promise<Response | null> {
  const { req, pathname } = ctx;
  const subpath = getSubPath(pathname);

  if (subpath === "/runs" && req.method === "GET") {
    return handleRunsList(ctx);
  }
  if ((subpath === "/runs/clear" && req.method === "POST") || (subpath === "/runs" && req.method === "DELETE")) {
    return handleRunsClear(ctx);
  }
  if (subpath === "/runs/clean-expired" && req.method === "POST") {
    return handleRunsCleanExpired(ctx);
  }

  const runEventsMatch = subpath.match(/^\/runs\/([^/]+)\/(events|stream)$/);
  if (runEventsMatch && req.method === "GET") {
    return handleRunEvents(ctx, decodeURIComponent(runEventsMatch[1]));
  }
  const runShowMatch = subpath.match(/^\/runs\/([^/]+)$/);
  if (runShowMatch && req.method === "GET") {
    return handleRunShow(ctx, decodeURIComponent(runShowMatch[1]));
  }
  const runCancelMatch = subpath.match(/^\/runs\/([^/]+)\/cancel$/);
  if (runCancelMatch && req.method === "POST") {
    return handleRunCancel(ctx, decodeURIComponent(runCancelMatch[1]));
  }

  return null;
}

/** 按策略顺序收集整包授权及精确动作所属包。 */
function resolveVisiblePackageIds(policy: EffectiveServerPolicy): string[] {
  return [
    ...(policy.packageAllowlist || []).filter((id) => id !== "*"),
    ...(policy.actionAllowlist || []).map((ref) => parseActionRef(ref).packageId!),
  ];
}

/** 受限策略先鉴权再分页。旧端口仅通过列表接口逐批计算可见记录与总数。 */
async function pageRunsWithPolicy(
  ctx: RouteContext,
  policy: EffectiveServerPolicy,
  queryOptions: ListRunsOptions,
  offset: number,
  limit: number
): Promise<{ runs: RunRecord[]; total: number }> {
  const { req, service } = ctx;
  const allows: RunScopePredicate = (run) =>
    isPackageVisibleByPolicy(run.packageId, policy) &&
    isActionAllowedByPolicy({ packageId: run.packageId, actionId: run.actionId }, policy);
  const queryScoped = getScopedRunsQuery(service.runs);
  const page = queryScoped && await queryScoped({ ...queryOptions, offset, limit }, allows);
  if (page) {
    if (req.signal?.aborted) throw createAbortError(req.signal.reason);
    if (page.runs.some((run) => !allows(run) || !ownsRun(run, policy))) {
      throw new Error("Scoped run query returned records outside the allowed scope");
    }
    return page;
  }

  const BATCH_SIZE = 100;
  let cursorOffset = 0;
  let matchedCount = 0;
  const pagedRuns: RunRecord[] = [];

  while (true) {
    if (req.signal?.aborted) {
      throw createAbortError(req.signal.reason);
    }

    const batch = await service.runs.list(
      { ...queryOptions, limit: BATCH_SIZE, offset: cursorOffset, signal: req.signal },
      { signal: req.signal }
    );

    if (req.signal?.aborted) {
      throw createAbortError(req.signal.reason);
    }
    if (batch.length === 0) break;

    for (const run of batch) {
      if (allows(run) && ownsRun(run, policy)) {
        if (matchedCount >= offset && pagedRuns.length < limit) {
          pagedRuns.push(run);
        }
        matchedCount++;
      }
    }

    cursorOffset += batch.length;
    if (batch.length < BATCH_SIZE) break;
  }

  return { runs: pagedRuns, total: matchedCount };
}

/** 全量授权下 total 的兜底推算：优先 count 接口，其次由页内记录数推断。 */
async function resolveRunsTotal(
  ctx: RouteContext,
  queryOptions: ListRunsOptions,
  runs: RunRecord[],
  offset: number,
  limit: number
): Promise<number | undefined> {
  const { req, service } = ctx;
  if (typeof service.runs.count === "function") {
    return await service.runs.count({ ...queryOptions, signal: req.signal }, { signal: req.signal });
  }
  if (runs.length === 0 && offset === 0) return 0;
  if (runs.length > 0 && runs.length < limit) return offset + runs.length;
  return undefined;
}

/** Runs List: GET /api/v2/runs, GET /runs */
async function handleRunsList(ctx: RouteContext): Promise<Response> {
  const { req, url, corsHeaders, service, activePolicy: policy } = ctx;
  try {
    const q = (name: string) => url.searchParams.get(name) || undefined;
    const actionId = q("actionId");
    const packageId = q("packageId");
    // requestId 反查：支持 requestId 与 requestIds 重复查询参数，将每一个参数值作为原样字符串保存
    const requestIds = [
      ...url.searchParams.getAll("requestId"),
      ...url.searchParams.getAll("requestIds"),
    ].filter((id) => id.length > 0);

    // offset 校验：非负安全整数，默认为 0，上限 100000 防止滥用
    const rawOffset = url.searchParams.get("offset");
    let offset = 0;
    if (rawOffset !== null && rawOffset !== "") {
      const parsedOffset = Number(rawOffset);
      if (!Number.isSafeInteger(parsedOffset) || parsedOffset < 0 || parsedOffset > 100_000) {
        return errorResponse(
          INVALID_ARGUMENT,
          `Invalid offset '${rawOffset}': must be a non-negative safe integer <= 100000`,
          400,
          corsHeaders
        );
      }
      offset = parsedOffset;
    }

    // limit 边界防护：未提供保持默认值 50，提供则夹紧在 1 至 500 区间
    const rawLimit = url.searchParams.get("limit");
    let limit = 50;
    if (rawLimit !== null) {
      const parsedLimit = parseInt(rawLimit, 10);
      if (Number.isFinite(parsedLimit)) {
        limit = Math.min(Math.max(parsedLimit, 1), 500);
      }
    }

    if (packageId && !isPackageVisibleByPolicy(packageId, policy)) {
      return packageForbiddenResponse(packageId, corsHeaders);
    }
    if (actionId && (packageId || actionId.includes("/")) && !isActionAllowedByPolicy({ packageId, actionId }, policy)) {
      return actionForbiddenResponse({ packageId, actionId }, corsHeaders);
    }

    const hasPolicyFilter = !isFullAccessGranted(policy);
    const backendPackageFilter = hasPolicyFilter ? [...new Set(resolveVisiblePackageIds(policy))] : undefined;
    if (backendPackageFilter?.length === 0) {
      return jsonResponse({ ok: true, items: [], total: 0, limit, offset }, 200, corsHeaders);
    }

    const queryOptions: ListRunsOptions = {
      actionId,
      status: q("status"),
      packageId,
      channel: q("channel"),
      view: q("view"),
      since: q("since"),
      until: q("until"),
      rootRunId: q("rootRunId"),
      parentRunId: q("parentRunId"),
      withTotal: url.searchParams.get("withTotal") === "true",
      intent: q("intent"),
      requestIds: requestIds.length > 0 ? requestIds : undefined,
      signal: req.signal,
      packageAllowlist: backendPackageFilter,
      serviceId: policy.identity?.serviceId,
      tokenId: policy.identity?.tokenId,
      unownedOnly: !policy.identity,
    };

    let runs: RunRecord[];
    let total: number | undefined;

    if (hasPolicyFilter || policy.identity) {
      const paged = await pageRunsWithPolicy(ctx, policy, queryOptions, offset, limit);
      runs = paged.runs;
      total = paged.total;
    } else {
      // 全量授权时下推 limit 与 offset 到底层查询
      if (req.signal?.aborted) {
        throw createAbortError(req.signal.reason);
      }
      runs = await service.runs.list({ ...queryOptions, limit, offset, signal: req.signal }, { signal: req.signal });
      if (req.signal?.aborted) {
        throw createAbortError(req.signal.reason);
      }
      if (runs.some((run) => !ownsRun(run, policy))) {
        const page = await pageRunsWithPolicy(ctx, policy, queryOptions, offset, limit);
        runs = page.runs;
        total = page.total;
      } else {
        total = await resolveRunsTotal(ctx, queryOptions, runs, offset, limit);
      }
    }

    const responseData: { ok: true; items: RunRecord[]; total?: number; limit: number; offset: number } = {
      ok: true,
      items: runs,
      limit,
      offset,
    };
    if (typeof total === "number") {
      responseData.total = total;
    }

    return jsonResponse(responseData, 200, corsHeaders);
  } catch (err: any) {
    if (req.signal?.aborted || err?.name === "AbortError") {
      throw err;
    }
    return errorResponse(RUNS_LIST_ERROR, err.message, 500, corsHeaders);
  }
}

/** Runs Clear: POST /api/v2/runs/clear, DELETE /api/v2/runs */
async function handleRunsClear(ctx: RouteContext): Promise<Response> {
  const { req, url, corsHeaders, service, activePolicy: policy } = ctx;
  try {
    const bodyResult = await readRunsOptionalBody(
      ctx,
      req.method === "POST" || Boolean(req.headers.get("content-type")?.includes("json"))
    );
    if (!bodyResult.ok) return bodyResult.response;
    const body = bodyResult.body;

    const packageId = url.searchParams.get("packageId") || body.packageId || undefined;
    const actionId = url.searchParams.get("actionId") || body.actionId || undefined;
    const status = url.searchParams.get("status") || body.status || undefined;

    const rawOlderThan =
      url.searchParams.get("olderThan") ||
      url.searchParams.get("olderThanMs") ||
      body.olderThan ||
      body.olderThanMs;
    let olderThanMs: number | undefined;
    if (typeof rawOlderThan === "number" && rawOlderThan > 0) {
      olderThanMs = rawOlderThan;
    } else if (typeof rawOlderThan === "string" && rawOlderThan.trim()) {
      try {
        olderThanMs = parseDuration(rawOlderThan);
      } catch (err: any) {
        // 非法时间过滤条件禁止静默丢弃：破坏性清理必须以 400 结构化错误拒绝，与 CLI 对齐
        return errorResponse(
          INVALID_ARGUMENT,
          `Invalid olderThan '${rawOlderThan}': ${err?.message || "unsupported duration format"}`,
          400,
          corsHeaders
        );
      }
    }

    const rawKeep = url.searchParams.get("keep") || body.keep;
    let keep: number | undefined;
    if (typeof rawKeep === "number" && rawKeep >= 0) {
      keep = rawKeep;
    } else if (typeof rawKeep === "string" && rawKeep.trim()) {
      const parsed = parseInt(rawKeep.trim(), 10);
      if (!isNaN(parsed) && parsed >= 0) {
        keep = parsed;
      }
    }

    const scopeCheck = resolveRunCleanupScope(packageId, actionId, policy);
    if (!scopeCheck.ok) {
      return errorResponse(PACKAGE_FORBIDDEN, scopeCheck.reason, 403, corsHeaders);
    }

    const clearOptions = { ...scopeCheck.filter, status, olderThanMs, keep };
    const scope = cleanupScope(ctx);
    if (!scope || (!service.runs.clearScoped && (policy.identity || service.runs.clear))) {
      return errorResponse(CAPABILITY_UNAVAILABLE, "Scoped run cleanup is unavailable", 501, corsHeaders);
    }
    const clearedCount = await service.runs.clearScoped?.(clearOptions, scope) ?? 0;
    return jsonResponse({ ok: true, clearedCount }, 200, corsHeaders);
  } catch (err: any) {
    return cleanupError(err, ctx);
  }
}

/** Runs Clean Expired: POST /api/v2/runs/clean-expired。此操作无法按包或动作收窄范围，只允许显式的全部授权。 */
async function handleRunsCleanExpired(ctx: RouteContext): Promise<Response> {
  const { req, corsHeaders, service, activePolicy: policy } = ctx;
  if (!isFullAccessGranted(policy)) {
    return errorResponse(
      PACKAGE_FORBIDDEN,
      "Expired run cleanup cannot be scoped under a restricted access policy",
      403,
      corsHeaders
    );
  }
  try {
    const bodyResult = await readRunsOptionalBody(ctx, Boolean(req.headers.get("content-type")?.includes("json")));
    if (!bodyResult.ok) return bodyResult.response;
    const scope = cleanupScope(ctx);
    if (!scope || (!service.runs.cleanExpiredScoped && (policy.identity || service.runs.cleanExpired))) {
      return errorResponse(CAPABILITY_UNAVAILABLE, "Scoped expired run cleanup is unavailable", 501, corsHeaders);
    }
    const cleanedCount = await service.runs.cleanExpiredScoped?.(bodyResult.body, scope) ?? 0;
    return jsonResponse({ ok: true, cleanedCount }, 200, corsHeaders);
  } catch (err: any) {
    return cleanupError(err, ctx);
  }
}

const SSE_HEARTBEAT_MS = 15_000;

/** Run Events SSE: GET /api/v2/runs/:runId/events (and stream alias) */
async function handleRunEvents(ctx: RouteContext, runId: string): Promise<Response> {
  const { req, url, corsHeaders, service, activePolicy: policy } = ctx;
  const run = await service.runs.get(runId, { signal: req.signal });
  if (!run) {
    return errorResponse(RUN_NOT_FOUND, `Run '${runId}' not found`, 404, corsHeaders);
  }
  const denied = authorizeRunAccess(run, policy, corsHeaders);
  if (denied) return denied;
  if (!service.events) {
    return errorResponse(CAPABILITY_UNAVAILABLE, "EventsPort is not supported by this ActionDock service", 501, corsHeaders);
  }

  const lastEventId = req.headers.get("Last-Event-ID") || undefined;
  const queryAfter = url.searchParams.get("after")?.trim() || undefined;
  const after = lastEventId ?? (queryAfter && /^-?\d+$/.test(queryAfter) ? Number(queryAfter) : queryAfter);
  if (typeof after === "number" && !Number.isSafeInteger(after)) {
    return errorResponse(INVALID_ARGUMENT, "Event sequence cursor must be a safe integer", 400, corsHeaders);
  }

  const replayOnly = isTerminalRunStatus(run.status);
  const subscription = new AbortController();
  const signal = AbortSignal.any([req.signal, subscription.signal]);
  const ready = Promise.withResolvers<void>();
  let hasFinish: boolean | undefined;
  let iterator: AsyncIterator<ExecutionEvent>;

  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(heartbeat);
    ready.resolve();
    subscription.abort();
    req.signal.removeEventListener("abort", stop);
    void Promise.resolve().then(() => iterator?.return?.()).catch((err: unknown) => {
      console.warn(`[RunsRoute] Failed to release event subscription for run '${runId}'`, err);
    });
  };
  req.signal.addEventListener("abort", stop, { once: true });

  let firstPull: Promise<IteratorResult<ExecutionEvent>> | undefined;
  try {
    if (signal.aborted) throw createAbortError(signal.reason);
    iterator = service.events.events(runId, {
      after,
      signal,
      replayOnly,
      onReady(history) {
        hasFinish = history.hasFinish;
        ready.resolve();
      },
    })[Symbol.asyncIterator]();
    if (after !== undefined) {
      // 即使游标位于活跃流末尾，也能在提交响应头前校验游标。
      firstPull = Promise.resolve(iterator.next());
      // Older event sources may yield nothing until the next event and lack onReady.
      let probe: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          firstPull,
          ready.promise,
          new Promise<void>((resolve) => { probe = setTimeout(resolve, 250); probe.unref(); }),
        ]);
      } finally {
        clearTimeout(probe);
      }
      if (signal.aborted) throw createAbortError(signal.reason);
    }
  } catch (err) {
    stop();
    if (err && typeof err === "object" && "code" in err && err.code === EVENT_CURSOR_EXPIRED) {
      return errorResponse(
        EVENT_CURSOR_EXPIRED,
        err instanceof Error ? err.message : "Event cursor has expired",
        410,
        corsHeaders,
        { details: "details" in err ? err.details : undefined }
      );
    }
    throw err;
  }

  const encoder = new TextEncoder();
  const encodeEvent = (event: ExecutionEvent): Uint8Array => {
    const id = event.eventId && !/[\r\n\0]/.test(event.eventId) ? `id: ${event.eventId}\n` : "";
    return encoder.encode(`${id}event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  };
  let lastSequence = -1;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(": connected\n\n"));
      heartbeat = setInterval(() => {
        if ((controller.desiredSize ?? 0) > 0) controller.enqueue(encoder.encode(": heartbeat\n\n"));
      }, SSE_HEARTBEAT_MS);
      heartbeat.unref();
    },
    async pull(controller) {
      try {
        const next = await (firstPull ?? iterator.next());
        firstPull = undefined;
        if (stopped) {
          controller.close();
          return;
        }
        if (next.done) {
          if (replayOnly && (hasFinish === false || (hasFinish === undefined && after === undefined))) {
            controller.enqueue(encodeEvent({
              type: "finish",
              runId,
              rootRunId: run.rootRunId,
              sequence: lastSequence + 1,
              timestamp: run.finishedAt || new Date().toISOString(),
              ...(lastSequence < 0 ? { historyTruncated: {} } : {}),
              result: run.status === "success"
                ? { ok: true, runId, data: run.output ?? null }
                : {
                    ok: false, runId,
                    error: run.error || {
                      code: run.status === "interrupted" ? RUN_INTERRUPTED : EXECUTION_FAILED,
                      message: `Run finished with status ${run.status}`,
                    },
                  },
            }));
          }
        } else {
          const event = next.value;
          lastSequence = event.sequence;
          controller.enqueue(encodeEvent(event));
          if (event.type !== "finish" && !(event.type === "error" && event.error.code === EVENT_BACKPRESSURE_LIMIT)) {
            return;
          }
        }
        controller.close();
      } catch (err) {
        if (stopped) return;
        const code = err && typeof err === "object" && "code" in err && typeof err.code === "string"
          ? err.code : SERVER_ERROR;
        controller.enqueue(encodeEvent({
          type: "error", runId, rootRunId: run.rootRunId,
          sequence: lastSequence + 1, timestamp: new Date().toISOString(),
          error: { code, message: err instanceof Error ? err.message : String(err) },
        }));
        controller.close();
      }
      stop();
    },
    cancel: stop,
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      ...corsHeaders,
    },
  });
}

/** Run Show: GET /api/v2/runs/:runId */
async function handleRunShow(ctx: RouteContext, runId: string): Promise<Response> {
  const { req, corsHeaders, service, activePolicy: policy } = ctx;
  const run = await service.runs.get(runId, { signal: req.signal });
  if (!run) {
    return errorResponse(RUN_NOT_FOUND, `Run '${runId}' not found`, 404, corsHeaders);
  }
  const denied = authorizeRunAccess(run, policy, corsHeaders);
  if (denied) return denied;
  return jsonResponse(run, 200, corsHeaders);
}

/** Run Cancel: POST /api/v2/runs/:runId/cancel */
async function handleRunCancel(ctx: RouteContext, runId: string): Promise<Response> {
  const { corsHeaders, service, activePolicy: policy } = ctx;
  const run = await service.runs.get(runId, { signal: ctx.req.signal });
  if (!run && policy.identity) {
    return errorResponse(RUN_NOT_FOUND, `Run '${runId}' not found`, 404, corsHeaders);
  }
  if (run) {
    const denied = authorizeRunAccess(run, policy, corsHeaders);
    if (denied) return denied;
  }
  const bodyResult = await readRunsOptionalBody(ctx);
  if (!bodyResult.ok) return bodyResult.response;

  if (ctx.isAccessCurrent && !ctx.isAccessCurrent()) {
    return errorResponse(ACCESS_DENIED, "Managed run access has changed", 403, corsHeaders);
  }
  const reason = bodyResult.body?.reason || "Cancelled by client request";
  const cancelResult = await service.runs.cancel(runId, reason);

  if (cancelResult.outcome === "not_found") {
    return errorResponse(RUN_NOT_FOUND, `Run '${runId}' not found`, 404, corsHeaders);
  }
  if (cancelResult.outcome === "already_terminal") {
    return errorResponse(
      RUN_ALREADY_FINISHED,
      `Run '${runId}' has already finished with status '${cancelResult.status}'`,
      409,
      corsHeaders,
      { status: cancelResult.status }
    );
  }
  return jsonResponse({ ok: true, runId, status: "cancelled" }, 200, corsHeaders);
}
