
import type { ActionRef } from "@actiondock/sdk";
import { parseActionRef } from "../../catalog/resolve-action";
import { filterByIntent } from "../../utils/intent";
import {
  ACTION_EXECUTION_ERROR,
  ACTION_NOT_FOUND,
  ACTION_START_FAILED,
  ACTION_TIMEOUT,
  ACTIONS_LIST_ERROR,
  IDEMPOTENCY_CONFLICT,
  INPUT_VALIDATION_FAILED,
  INVALID_JSON,
  PACKAGE_FORBIDDEN,
  PACKAGE_NOT_FOUND,
  REQUEST_TOO_LARGE,
} from "../../errors";
import { InvalidJsonError, readJsonBody, RequestTooLargeError } from "../body";
import { createServerRunOrigin } from "../policy";
import {
  actionForbiddenResponse,
  filterActionsByPolicy,
  getSubPath,
  isActionAllowedByPolicy,
  isPackageVisibleByPolicy,
  jsonResponse,
  packageForbiddenResponse,
  type RouteContext,
} from "./common";

/**
 * 处理 Action 相关的 HTTP 路由（列表、规范查询、同步执行与异步启动）。
 * 按子路径分派到独立的路由处理函数。
 */
export async function handleActionsRoutes(ctx: RouteContext): Promise<Response | null> {
  const { req, pathname } = ctx;
  const subpath = getSubPath(pathname);

  // 1. Actions List: GET /api/v2/actions, GET /actions
  if (subpath === "/actions" && req.method === "GET") {
    return handleActionsList(ctx);
  }

  // 2. Multi-package Action Show: GET /api/v2/packages/:packageId/actions/:actionId
  const pkgActionShowMatch = subpath.match(/^\/packages\/([^/]+)\/actions\/([^/]+)$/);
  if (pkgActionShowMatch && req.method === "GET") {
    return handlePackageActionShow(
      ctx,
      decodeURIComponent(pkgActionShowMatch[1]),
      decodeURIComponent(pkgActionShowMatch[2])
    );
  }

  // 3. Short Action Show: GET /api/v2/actions/:actionId, GET /actions/:actionId
  const actionShowMatch = subpath.match(/^\/actions\/(.+)$/);
  if (actionShowMatch && req.method === "GET") {
    return handleShortActionShow(ctx, decodeURIComponent(actionShowMatch[1]));
  }

  // 4. Execution Routes (Run & Start)
  // Match patterns:
  // - /packages/:packageId/actions/:actionId/run
  // - /packages/:packageId/actions/:actionId/start
  // - /actions/:actionId/run
  // - /actions/:actionId/start
  const pkgRunMatch = subpath.match(/^\/packages\/([^/]+)\/actions\/([^/]+)\/(run|start)$/);
  const shortRunMatch = subpath.match(/^\/actions\/(.+)\/(run|start)$/);

  if ((pkgRunMatch || shortRunMatch) && req.method === "POST") {
    if (pkgRunMatch) {
      return handleActionExecution(
        ctx,
        `${decodeURIComponent(pkgRunMatch[1])}/${decodeURIComponent(pkgRunMatch[2])}`,
        pkgRunMatch[3] as "run" | "start"
      );
    }
    return handleActionExecution(
      ctx,
      decodeURIComponent(shortRunMatch![1]),
      shortRunMatch![2] as "run" | "start"
    );
  }

  return null;
}

/** Actions List: GET /api/v2/actions, GET /actions */
async function handleActionsList(ctx: RouteContext): Promise<Response> {
  const { url, corsHeaders, service, activePolicy: policy } = ctx;
  try {
    const intent = url.searchParams.get("intent") || undefined;
    const query = url.searchParams.get("query") || intent;
    const targetPkg = url.searchParams.get("package") || url.searchParams.get("packageId") || undefined;
    const prefix = url.searchParams.get("prefix") || undefined;
    const tags = url.searchParams.getAll("tag");

    let actions = await service.discovery.listActions({
      query,
      prefix,
      tags: tags.length > 0 ? tags : undefined,
    });

    if (targetPkg) {
      actions = actions.filter(
        (a) => a.packageId === targetPkg || a.id.startsWith(`${targetPkg}/`)
      );
    }

    actions = filterActionsByPolicy(actions, policy);

    if (intent) {
      actions = filterByIntent(
        actions,
        intent,
        [(a) => a.id, (a) => a.description || "", (a) => a.packageId || ""],
        false
      );
    }

    return jsonResponse(actions, 200, corsHeaders);
  } catch (err: any) {
    return jsonResponse(
      {
        ok: false,
        error: { code: ACTIONS_LIST_ERROR, message: err.message },
      },
      500,
      corsHeaders
    );
  }
}

/** Multi-package Action Show: GET /api/v2/packages/:packageId/actions/:actionId */
async function handlePackageActionShow(
  ctx: RouteContext,
  packageId: string,
  actionId: string
): Promise<Response> {
  const { corsHeaders, service, activePolicy: policy } = ctx;
  // 先按包可见性拦截完全无关包，再按实际完整引用判定动作授权，
  // 保证仅持有单动作授权（如 B/read）时 B/read 可见可用
  if (!isPackageVisibleByPolicy(packageId, policy)) {
    return packageForbiddenResponse(packageId, corsHeaders);
  }
  if (!isActionAllowedByPolicy({ packageId, actionId }, policy)) {
    return actionForbiddenResponse({ packageId, actionId }, corsHeaders);
  }
  const ref = `${packageId}/${actionId}`;
  try {
    const spec = await service.discovery.describeAction(ref);
    return jsonResponse(spec, 200, corsHeaders);
  } catch (err: any) {
    return jsonResponse(
      {
        ok: false,
        error: {
          code: ACTION_NOT_FOUND,
          message: err.message || `Action '${actionId}' not found in package '${packageId}'`,
        },
      },
      404,
      corsHeaders
    );
  }
}

/** Short Action Show: GET /api/v2/actions/:actionId */
async function handleShortActionShow(ctx: RouteContext, actionId: string): Promise<Response> {
  const { corsHeaders, service, activePolicy: policy } = ctx;
  // 预检：全限定引用在调阅前先完成鉴权拦截（解析失败回退到 describe 后的二次鉴权）
  try {
    const parsed = parseActionRef(actionId);
    if (parsed.packageId) {
      if (!isPackageVisibleByPolicy(parsed.packageId, policy)) {
        return packageForbiddenResponse(parsed.packageId, corsHeaders);
      }
      if (!isActionAllowedByPolicy({ packageId: parsed.packageId, actionId: parsed.actionId }, policy)) {
        return actionForbiddenResponse({ actionId }, corsHeaders);
      }
    }
  } catch {}

  try {
    const spec = await service.discovery.describeAction(actionId);
    if (!isPackageVisibleByPolicy(spec.packageId, policy)) {
      return packageForbiddenResponse(spec.packageId, corsHeaders);
    }
    if (!isActionAllowedByPolicy({ packageId: spec.packageId, actionId: spec.id }, policy)) {
      return actionForbiddenResponse({ packageId: spec.packageId, actionId: spec.id }, corsHeaders);
    }
    return jsonResponse(spec, 200, corsHeaders);
  } catch (err: any) {
    return jsonResponse(
      {
        ok: false,
        error: {
          code: ACTION_NOT_FOUND,
          message: err.message || `Action '${actionId}' not found`,
        },
      },
      404,
      corsHeaders
    );
  }
}

/** 执行结果错误码到 HTTP 状态码的映射表（单一事实源）。 */
const EXECUTION_ERROR_HTTP_STATUS: Record<string, number> = {
  [INPUT_VALIDATION_FAILED]: 400,
  [IDEMPOTENCY_CONFLICT]: 409,
  [ACTION_NOT_FOUND]: 404,
  [PACKAGE_NOT_FOUND]: 404,
};

/**
 * 解析执行目标的实际包与动作身份。
 * 解析次序：全限定引用解析、发现层补查、宽松回退。
 * describeAction 失败时保留原因供后续错误诊断，禁止静默丢弃。
 */
async function resolveActionIdentity(
  service: RouteContext["service"],
  actionRef: string
): Promise<{ pkgId?: string; actId?: string; describeFailure?: string }> {
  let pkgId: string | undefined;
  let actId: string | undefined;

  try {
    const parsed = parseActionRef(actionRef);
    pkgId = parsed.packageId;
    actId = parsed.actionId;
  } catch {}

  // 查询实际包与动作身份，短名请求不能绕过全限定授权判断。
  let describeFailure: string | undefined;
  if (!pkgId || !actId) {
    try {
      const spec = await service.discovery.describeAction(actionRef);
      pkgId = pkgId || spec?.packageId;
      actId = actId || spec?.id;
    } catch (err: any) {
      describeFailure = err?.message || String(err);
    }
  }

  if (!actId) {
    try {
      const parsed = parseActionRef(actionRef);
      actId = parsed.actionId;
      pkgId = pkgId || parsed.packageId;
    } catch {
      actId = actionRef;
    }
  }

  return { pkgId, actId, describeFailure };
}

/** Action Execution: POST /api/v2/{packages/:pkg/actions/:action,actions/:action}/{run,start} */
async function handleActionExecution(
  ctx: RouteContext,
  actionRef: string,
  endpointMode: "run" | "start"
): Promise<Response> {
  const { req, corsHeaders, options, service, activePolicy: policy } = ctx;
  const identity = await resolveActionIdentity(service, actionRef);
  const { pkgId, actId } = identity;

  // 单动作授权只要求其所属包可见，不能用整包能力门禁将其拦截。
  if (!isPackageVisibleByPolicy(pkgId, policy)) {
    return jsonResponse(
      {
        ok: false,
        runId: "",
        error: {
          code: PACKAGE_FORBIDDEN,
          message: pkgId
            ? `Package '${pkgId}' is not in the allowed package list`
            : `Action '${actionRef}' does not belong to any allowed package${
                identity.describeFailure ? `: ${identity.describeFailure}` : ""
              }`,
        },
      },
      403,
      corsHeaders
    );
  }

  // 校验 Action 允许白名单
  if (!isActionAllowedByPolicy({ packageId: pkgId, actionId: actId }, policy)) {
    return actionForbiddenResponse({ actionId: actionRef }, corsHeaders, { runId: "" });
  }

  let body: any = {};
  try {
    body = await readJsonBody(req, { maxBytes: options.maxBodyBytes });
  } catch (err: any) {
    if (err instanceof RequestTooLargeError) {
      return jsonResponse(
        {
          ok: false,
          runId: "",
          error: { code: REQUEST_TOO_LARGE, message: err.message },
        },
        413,
        corsHeaders
      );
    }
    if (err instanceof InvalidJsonError) {
      return jsonResponse(
        {
          ok: false,
          runId: "",
          error: { code: INVALID_JSON, message: err.message },
        },
        400,
        corsHeaders
      );
    }
    return jsonResponse(
      {
        ok: false,
        runId: "",
        error: { code: INVALID_JSON, message: `Failed to parse request body: ${err.message}` },
      },
      400,
      corsHeaders
    );
  }

  const isAsync =
    endpointMode === "start" ||
    body?.execution?.mode === "async" ||
    body?.async === true;

  const timeoutMs =
    typeof body?.execution?.timeoutMs === "number" && body.execution.timeoutMs > 0
      ? body.execution.timeoutMs
      : undefined;

  const input = body && "input" in body ? body.input : {};
  const configOverrides = body?.config;

  const requestId =
    req.headers.get("Idempotency-Key") ||
    req.headers.get("idempotency-key") ||
    req.headers.get("X-Request-Id") ||
    req.headers.get("x-request-id") ||
    body?.requestId ||
    body?.execution?.requestId ||
    undefined;

  let actionRefObj: ActionRef;
  try {
    actionRefObj = parseActionRef(actionRef);
  } catch {
    actionRefObj = { actionId: actionRef };
  }

  if (isAsync) {
    return executeAsyncStart(ctx, actionRefObj, { input, timeoutMs, configOverrides, requestId });
  }
  return executeSyncRun(ctx, actionRefObj, { input, configOverrides, timeoutMs, requestId });
}

/** 异步启动模式：返回执行票据与事件流地址。 */
async function executeAsyncStart(
  ctx: RouteContext,
  actionRefObj: ActionRef,
  args: {
    input: unknown;
    timeoutMs: number | undefined;
    configOverrides: Record<string, any> | undefined;
    requestId: string | undefined;
  }
): Promise<Response> {
  const { corsHeaders, service, activePolicy: policy } = ctx;
  try {
    const origin = createServerRunOrigin(policy, "http");
    const ticket = await service.execution.start(actionRefObj, args.input, {
      timeoutMs: args.timeoutMs,
      config: args.configOverrides,
      requestId: args.requestId,
      origin,
    });

    if (ticket.status === "failed") {
      const res = await ticket.result!;
      return jsonResponse(res, 400, corsHeaders);
    }

    return jsonResponse(
      {
        ok: true,
        runId: ticket.runId,
        status: ticket.status || "running",
        streamUrl: `/api/v2/runs/${ticket.runId}/events`,
      },
      202,
      corsHeaders
    );
  } catch (err: any) {
    if (err?.code === IDEMPOTENCY_CONFLICT) {
      return jsonResponse(
        {
          ok: false,
          error: {
            code: IDEMPOTENCY_CONFLICT,
            message: err.message,
            details: err.details,
          },
        },
        409,
        corsHeaders
      );
    }
    return jsonResponse(
      {
        ok: false,
        runId: "",
        error: {
          code: ACTION_START_FAILED,
          message: err.message || String(err),
        },
      },
      500,
      corsHeaders
    );
  }
}

/** 同步执行模式：按错误码映射表返回 HTTP 状态。 */
async function executeSyncRun(
  ctx: RouteContext,
  actionRefObj: ActionRef,
  args: {
    input: unknown;
    configOverrides: Record<string, any> | undefined;
    timeoutMs: number | undefined;
    requestId: string | undefined;
  }
): Promise<Response> {
  const { req, corsHeaders, service, activePolicy: policy } = ctx;
  try {
    const origin = createServerRunOrigin(policy, "http");
    const result = await service.execution.run(actionRefObj, args.input, {
      signal: req.signal,
      timeoutMs: args.timeoutMs,
      config: args.configOverrides,
      requestId: args.requestId,
      origin,
    });

    let status = 200;
    if (!result.ok) {
      const code = result.error?.code as string | undefined;
      if (code && Object.hasOwn(EXECUTION_ERROR_HTTP_STATUS, code)) {
        status = EXECUTION_ERROR_HTTP_STATUS[code];
      } else if (code === ACTION_TIMEOUT) {
        status = 504;
      } else {
        status = 500;
      }
    }

    return jsonResponse(result, status, corsHeaders);
  } catch (err: any) {
    if (err?.code === IDEMPOTENCY_CONFLICT) {
      return jsonResponse(
        {
          ok: false,
          error: {
            code: IDEMPOTENCY_CONFLICT,
            message: err.message,
            details: err.details,
          },
        },
        409,
        corsHeaders
      );
    }
    return jsonResponse(
      {
        ok: false,
        runId: "",
        error: {
          code: ACTION_EXECUTION_ERROR,
          message: err.message || String(err),
        },
      },
      500,
      corsHeaders
    );
  }
}
