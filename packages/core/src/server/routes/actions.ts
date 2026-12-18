
import type { ActionRef } from "@actiondock/sdk";
import { parseActionRef } from "../../catalog/resolve-action";
import { filterByIntent } from "../../utils/intent";
import { isLoopbackHost } from "../../utils";
import {
  ACTION_PACKAGE_VERSION_CONFLICT,
  ACCESS_DENIED,
  ActionDockError,
  ACTION_CANCELLED,
  CAPABILITY_UNAVAILABLE,
  ACTION_EXECUTION_ERROR,
  ACTION_LOAD_FAILED,
  ACTION_NOT_FOUND,
  ACTION_START_FAILED,
  ACTION_TIMEOUT,
  ACTIONS_LIST_ERROR,
  DEPENDENCIES_NOT_READY,
  EXECUTION_CONCURRENCY_LIMIT,
  IDEMPOTENCY_CONFLICT,
  INVALID_ARGUMENT,
  INVALID_STATE,
  INPUT_VALIDATION_FAILED,
  INVALID_JSON,
  PACKAGE_FORBIDDEN,
  PACKAGE_ID_CONFLICT,
  NOT_FOUND,
  PACKAGE_NOT_FOUND,
  PROJECT_RECOVERY_REQUIRED,
  PROTOCOL_UNSUPPORTED,
  REQUEST_TOO_LARGE,
  SERVICE_CLOSED,
} from "../../errors";
import { parseSessionId } from "../../service/session-lease";
import { parseSharedExecutionTarget } from "../../service/shared-target";
import type { SharedExecutionAcceptance, SharedExecutionRequest } from "../types";
import { readOptionalJsonBody } from "../body";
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

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** 执行结果错误码到 HTTP 状态码的映射表。 */
const EXECUTION_ERROR_HTTP_STATUS: Record<string, number> = {
  [INPUT_VALIDATION_FAILED]: 400,
  [IDEMPOTENCY_CONFLICT]: 409,
  [ACTION_NOT_FOUND]: 404,
  [PACKAGE_NOT_FOUND]: 404,
  [INVALID_ARGUMENT]: 400,
  [INVALID_JSON]: 400,
  [REQUEST_TOO_LARGE]: 413,
  [EXECUTION_CONCURRENCY_LIMIT]: 429,
  [SERVICE_CLOSED]: 503,
  [ACTION_TIMEOUT]: 504,
  // 客户端在派发前取消：沿用“客户端已关闭请求”的非标准状态码，便于日志与代理识别
  [ACTION_CANCELLED]: 499,
  [PACKAGE_FORBIDDEN]: 403,
  [ACCESS_DENIED]: 403,
  [INVALID_STATE]: 409,
  [NOT_FOUND]: 404,
  [PROTOCOL_UNSUPPORTED]: 501,
  // 已选宿主缺少承载能力（持久宿主、会话租约等）：业务未执行，按“失败依赖”语义返回
  [CAPABILITY_UNAVAILABLE]: 424,
  [PACKAGE_ID_CONFLICT]: 409,
  [ACTION_PACKAGE_VERSION_CONFLICT]: 409,
  [DEPENDENCIES_NOT_READY]: 409,
  [PROJECT_RECOVERY_REQUIRED]: 409,
  [ACTION_LOAD_FAILED]: 500,
};

function executionHttpStatus(code?: string): number {
  return code && Object.hasOwn(EXECUTION_ERROR_HTTP_STATUS, code) ? EXECUTION_ERROR_HTTP_STATUS[code] : 500;
}

function executionErrorResponse(ctx: RouteContext, err: unknown, fallbackCode: string): Response {
  const code = err instanceof ActionDockError ? err.code : fallbackCode;
  const message = err instanceof Error ? err.message : String(err);
  return jsonResponse({
    ok: false, runId: "", error: { code, message, ...(err instanceof ActionDockError && {
      details: err.details,
      hint: err.hint,
    }) },
  }, executionHttpStatus(code), ctx.corsHeaders);
}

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
  if (ctx.draining?.()) {
    return executionErrorResponse(ctx, new ActionDockError(SERVICE_CLOSED, "Server is draining"), ACTION_START_FAILED);
  }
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

  const parsed = await readOptionalJsonBody(req, { maxBytes: options.maxBodyBytes });
  if (ctx.isAccessCurrent && !ctx.isAccessCurrent()) {
    return executionErrorResponse(ctx, new ActionDockError(ACCESS_DENIED, "Managed execution access has changed"), ACTION_START_FAILED);
  }
  if (!parsed.ok) return executionErrorResponse(ctx, parsed.error, INVALID_JSON);
  const body = parsed.body;
  const invalid = (message: string) => executionErrorResponse(
    ctx, new ActionDockError(INVALID_ARGUMENT, message), ACTION_START_FAILED
  );
  if (!isObject(body)) return invalid("Expected a JSON object for action execution");
  if (body.execution !== undefined && !isObject(body.execution)) return invalid("execution must be an object");
  if (body.config !== undefined && !isObject(body.config)) return invalid("config must be an object");
  if (body.async !== undefined && typeof body.async !== "boolean") return invalid("async must be a boolean");
  // 会话引用只接受顶层 sessionId；嵌套形态会被静默忽略，显式拒绝以免会话动作在无会话语义下执行
  if (body.execution && typeof body.execution === "object" && "sessionId" in body.execution) {
    return invalid("sessionId must be a top-level field, not inside execution");
  }

  const execution = body.execution as Record<string, unknown> | undefined;
  const mode = execution?.mode;
  if (mode !== undefined && mode !== "sync" && mode !== "async") return invalid("execution.mode must be sync or async");
  const isAsync = endpointMode === "start" || mode === "async" || body.async === true;
  const timeoutMs = execution?.timeoutMs;
  if (timeoutMs !== undefined && (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)) {
    return invalid("execution.timeoutMs must be a positive safe integer");
  }

  // 会话引用：服务端只在宿主明确接线租约能力时受理，否则按协议不支持拒绝；
  // 校验失败只回字段与原因，不回显会话标识；宿主自行按已保存的租约与代次校验，不信任客户端声称的代次
  let sessionId: string | undefined;
  if (body.sessionId !== undefined) {
    try {
      sessionId = parseSessionId(body.sessionId);
    } catch (err) {
      return executionErrorResponse(ctx, err, ACTION_START_FAILED);
    }
    if (!options.sessionLeases) {
      return executionErrorResponse(ctx, new ActionDockError(
        PROTOCOL_UNSUPPORTED,
        "This service does not support session leases; upgrade the service or run the action without a session reference",
        { phase: "control", ...(pkgId ? { packageId: pkgId } : {}) }
      ), ACTION_START_FAILED);
    }
  }

  // 共享执行目标：仅在服务装配了完整校验入口、请求来自回环连接且包标识与动作引用一致时受理；
  // 请求对象不能改变包来源、执行策略或授权。会话引用只随请求附带，入口仍照常核对实例与来源。
  let sharedRequest: SharedExecutionRequest | undefined;
  if (body.sharedTarget !== undefined) {
    let target;
    try {
      target = parseSharedExecutionTarget(body.sharedTarget);
    } catch (err) {
      return executionErrorResponse(ctx, err, ACTION_START_FAILED);
    }
    if (!options.sharedExecution) {
      return executionErrorResponse(ctx, new ActionDockError(
        PROTOCOL_UNSUPPORTED,
        "This service does not validate shared execution targets; upgrade the shared service or run without --shared",
        { phase: "control", packageId: target.packageId }
      ), ACTION_START_FAILED);
    }
    const peer = ctx.peerAddress?.replace(/^::ffff:/i, "");
    if (!peer || !isLoopbackHost(peer)) {
      return executionErrorResponse(ctx, new ActionDockError(
        PROTOCOL_UNSUPPORTED,
        "Shared execution targets are only accepted from loopback connections",
        { phase: "control", packageId: target.packageId }
      ), ACTION_START_FAILED);
    }
    if (target.packageId !== pkgId) {
      return invalid(`sharedTarget.packageId '${target.packageId}' does not match the requested action '${actionRef}'`);
    }
    // 运行来源由服务端按已验证视图构造：待换代续用的宿主前置校验据此派生主体，不接受请求方自报
    sharedRequest = {
      target,
      packageId: pkgId!,
      actionId: actId!,
      signal: req.signal,
      ...(sessionId !== undefined ? { sessionId } : {}),
      origin: createServerRunOrigin(policy, "http"),
    };
  }

  const input = "input" in body ? body.input : {};
  const configOverrides = body.config as Record<string, unknown> | undefined;
  const requestId = req.headers.get("Idempotency-Key") || req.headers.get("X-Request-Id") ||
    (body.requestId ?? execution?.requestId);
  if (requestId !== undefined && (typeof requestId !== "string" || requestId.trim() === "")) {
    return invalid("requestId must be a non-empty string");
  }

  let actionRefObj: ActionRef;
  try {
    actionRefObj = parseActionRef(actionRef);
  } catch {
    actionRefObj = { actionId: actionRef };
  }

  if (ctx.draining?.()) {
    return executionErrorResponse(ctx, new ActionDockError(SERVICE_CLOSED, "Server is draining"), ACTION_START_FAILED);
  }
  if (isAsync) {
    return executeAsyncStart(ctx, actionRefObj, { input, timeoutMs, configOverrides, requestId, sessionId, sharedRequest });
  }
  return executeSyncRun(ctx, actionRefObj, { input, configOverrides, timeoutMs, requestId, sessionId, sharedRequest });
}

/**
 * 经共享执行校验入口受理执行：校验目标、必要时定向刷新、固定代次与受理在同一次宿主调度中完成。
 * 只把受理（取得票据）放入调度，同步等待终态在调度之外进行，避免阻塞换代。
 */
async function acceptThroughSharedGate<T>(
  ctx: RouteContext,
  sharedRequest: SharedExecutionRequest | undefined,
  dispatch: () => Promise<T>
): Promise<T> {
  if (!sharedRequest) return dispatch();
  const gate = ctx.options.sharedExecution!;
  return gate.accept(sharedRequest, (_acceptance: SharedExecutionAcceptance) => dispatch());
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
    sessionId: string | undefined;
    sharedRequest?: SharedExecutionRequest;
  }
): Promise<Response> {
  const { corsHeaders, service, activePolicy: policy } = ctx;
  try {
    const origin = createServerRunOrigin(policy, "http");
    const ticket = await acceptThroughSharedGate(ctx, args.sharedRequest, () =>
      service.execution.start(actionRefObj, args.input, {
        timeoutMs: args.timeoutMs,
        config: args.configOverrides,
        requestId: args.requestId,
        sessionId: args.sessionId,
        origin,
        isAccessCurrent: ctx.isAccessCurrent,
      }));

    if (ticket.status === "failed") {
      const res = await ticket.result!;
      return jsonResponse(res, res.ok ? 200 : executionHttpStatus(res.error?.code), corsHeaders);
    }

    return jsonResponse(
      {
        ok: true,
        runId: ticket.runId,
        status: ticket.status || "running",
        streamUrl: `${ctx.viewPrefix ?? ""}/api/v2/runs/${encodeURIComponent(ticket.runId)}/events`,
      },
      202,
      corsHeaders
    );
  } catch (err) {
    return executionErrorResponse(ctx, err, ACTION_START_FAILED);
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
    sessionId: string | undefined;
    sharedRequest?: SharedExecutionRequest;
  }
): Promise<Response> {
  const { req, corsHeaders, service, activePolicy: policy } = ctx;
  try {
    const origin = createServerRunOrigin(policy, "http");
    const options = {
      signal: req.signal,
      timeoutMs: args.timeoutMs,
      config: args.configOverrides,
      requestId: args.requestId,
      sessionId: args.sessionId,
      origin,
      isAccessCurrent: ctx.isAccessCurrent,
    };
    // 共享路径先经校验入口取得票据（固定代次），再在调度之外等待终态；普通路径保持原同步调用
    if (!args.sharedRequest) {
      const result = await service.execution.run(actionRefObj, args.input, options);
      return jsonResponse(result, result.ok ? 200 : executionHttpStatus(result.error?.code), corsHeaders);
    }
    const ticket = await acceptThroughSharedGate(ctx, args.sharedRequest, () =>
      service.execution.start(actionRefObj, args.input, options));
    if (!ticket.result) {
      return executionErrorResponse(ctx, new ActionDockError(
        ACTION_EXECUTION_ERROR,
        `Execution ticket for run '${ticket.runId}' has no result Promise`
      ), ACTION_EXECUTION_ERROR);
    }
    const sharedResult = await ticket.result;
    return jsonResponse(sharedResult, sharedResult.ok ? 200 : executionHttpStatus(sharedResult.error?.code), corsHeaders);
  } catch (err) {
    return executionErrorResponse(ctx, err, ACTION_EXECUTION_ERROR);
  }
}
