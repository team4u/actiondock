import { decodeStateKey } from "../../storage";
import {
  AMBIGUOUS_STATE_KEY,
  CAPABILITY_UNAVAILABLE,
  UNAUTHORIZED,
  INVALID_ARGUMENT,
  INVALID_PACKAGE_ID,
  PACKAGE_NOT_FOUND,
  PATH_TRAVERSAL,
  STATE_CLEAR_ERROR,
  STATE_KEY_ERROR,
  STATE_KEY_NOT_FOUND,
  STATE_LIST_ERROR,
} from "../../errors";
import { readJsonBody, readOptionalJsonBody, RequestTooLargeError } from "../body";
import {
  getSubPath,
  isManagementAllowedByPolicy,
  isPackageNotAllowedError,
  jsonResponse,
  packageNotAllowedResponse,
  resolveTargetPackageId,
  type RouteContext,
} from "./common";

const CLIENT_STATE_ERROR_CODES = new Set<string>([
  PACKAGE_NOT_FOUND,
  INVALID_PACKAGE_ID,
  PATH_TRAVERSAL,
  AMBIGUOUS_STATE_KEY,
  INVALID_ARGUMENT,
]);

function errorResponse(code: string, message: string, status: number, corsHeaders: Record<string, string>): Response {
  return jsonResponse({ ok: false, error: { code, message } }, status, corsHeaders);
}

/** 状态路由统一错误映射：包鉴权 403、客户端错误 400、其余按 fallbackCode 返回 500。 */
function stateErrorResponse(err: any, corsHeaders: Record<string, string>, fallbackCode: string): Response {
  if (isPackageNotAllowedError(err)) {
    return packageNotAllowedResponse(err, corsHeaders);
  }
  const isClient = CLIENT_STATE_ERROR_CODES.has(err?.code) || err?.status === 400 || err?.status === 404;
  return errorResponse(isClient ? INVALID_ARGUMENT : fallbackCode, err.message, isClient ? 400 : 500, corsHeaders);
}

/** 解析目标包：优先 query 参数，其次 body 提供的 package 标识。 */
async function resolveStateTargetPackage(ctx: RouteContext, bodyPackage?: string): Promise<string> {
  const pkgParam =
    ctx.url.searchParams.get("package") ||
    ctx.url.searchParams.get("packageId") ||
    bodyPackage ||
    undefined;
  const pkgs = await ctx.service.discovery.listPackages();
  return resolveTargetPackageId(pkgs, pkgParam, ctx.activePolicy);
}

/** 提取 action 作用域参数，保留显式空串语义。 */
function resolveActionParam(url: URL, body?: Record<string, any>): string | undefined {
  return (
    url.searchParams.get("action") ??
    url.searchParams.get("actionId") ??
    body?.action ??
    body?.actionId ??
    undefined
  );
}

/** 未显式指定 action 或 namespace 时，按转义规则从复合键拆解命名空间。 */
function resolveScopedStateKey(
  key: string,
  action: string | undefined,
  namespace: string | undefined
): { key: string; namespace: string | undefined } {
  return action === undefined && namespace === undefined ? decodeStateKey(key) : { key, namespace };
}

/** State List: GET /state */
async function handleStateList(ctx: RouteContext): Promise<Response> {
  const { url, corsHeaders, service } = ctx;
  try {
    const actionParam = resolveActionParam(url);
    const nsParam = url.searchParams.get("namespace") ?? undefined;
    const prefix = url.searchParams.get("prefix") || "";
    const targetPackageId = await resolveStateTargetPackage(ctx);

    const keys = await service.management!.state.list(targetPackageId, actionParam, {
      namespace: nsParam,
      prefix,
    });
    return jsonResponse({ ok: true, packageId: targetPackageId, keys }, 200, corsHeaders);
  } catch (err: any) {
    return stateErrorResponse(err, corsHeaders, STATE_LIST_ERROR);
  }
}

/** State Clear: POST /state/clear */
async function handleStateClear(ctx: RouteContext): Promise<Response> {
  const { req, url, corsHeaders, options, service } = ctx;
  try {
    const parsed = await readOptionalJsonBody(req, { maxBytes: options.maxBodyBytes });
    if (!parsed.ok && ctx.isAccessCurrent) {
      const status = parsed.error instanceof RequestTooLargeError ? 413 : 400;
      return errorResponse(parsed.error.code, parsed.error.message, status, corsHeaders);
    }
    const body = parsed.ok ? parsed.body : {};
    const actionParam = resolveActionParam(url, body);
    const baseNs = body.namespace ?? url.searchParams.get("namespace") ?? undefined;
    const targetPackageId = await resolveStateTargetPackage(ctx, body.package);

    if (ctx.isAccessCurrent && !ctx.isAccessCurrent()) {
      return errorResponse(UNAUTHORIZED, "Managed access has changed", 401, corsHeaders);
    }
    const clearedCount = await service.management!.state.clear(targetPackageId, actionParam, {
      namespace: baseNs,
      all: Boolean(body.all ?? url.searchParams.get("all") === "true"),
      prefix: body.prefix ?? (url.searchParams.get("prefix") || undefined),
    });
    return jsonResponse({ ok: true, packageId: targetPackageId, clearedCount }, 200, corsHeaders);
  } catch (err: any) {
    return stateErrorResponse(err, corsHeaders, STATE_CLEAR_ERROR);
  }
}

/** State Key Get: GET /state/:key */
async function handleStateKeyGet(
  ctx: RouteContext,
  args: { key: string; targetPackageId: string; actionParam?: string; nsParam?: string }
): Promise<Response> {
  const { corsHeaders, service } = ctx;
  const { key, targetPackageId, actionParam, nsParam } = args;
  const { key: actualKey, namespace: ns } = resolveScopedStateKey(key, actionParam, nsParam);

  const entry = await service.management!.state.get(targetPackageId, actionParam ?? "", actualKey, {
    namespace: ns,
    detail: true,
  });
  if (!entry || (typeof entry === "object" && (entry as any).value === undefined)) {
    return errorResponse(STATE_KEY_NOT_FOUND, `State key '${key}' not found`, 404, corsHeaders);
  }
  const data = typeof entry === "object" && "value" in entry
    ? entry
    : { key: actualKey, namespace: ns ?? "", value: entry, expiresAt: undefined };
  return jsonResponse(
    {
      ok: true,
      packageId: targetPackageId,
      key: (data as any).key ?? actualKey,
      namespace: (data as any).namespace ?? ns ?? "",
      value: (data as any).value,
      expiresAt: (data as any).expiresAt,
    },
    200,
    corsHeaders
  );
}

/** State Key Set: PUT / POST /state/:key */
async function handleStateKeySet(
  ctx: RouteContext,
  args: { key: string; targetPackageId: string; nsParam?: string }
): Promise<Response> {
  const { req, url, corsHeaders, options, service } = ctx;
  const { key, targetPackageId, nsParam } = args;
  const body = await readJsonBody(req, { maxBytes: options.maxBodyBytes });
  const val = body.value !== undefined ? body.value : body;
  const ttl = typeof body.ttl === "number" ? body.ttl : undefined;
  const bodyAction = resolveActionParam(url, body);
  const explicitNs = body.namespace ?? nsParam;
  const { key: actualKey, namespace: ns } = resolveScopedStateKey(key, bodyAction, explicitNs);

  if (ctx.isAccessCurrent && !ctx.isAccessCurrent()) {
    return errorResponse(UNAUTHORIZED, "Managed access has changed", 401, corsHeaders);
  }
  await service.management!.state.set(targetPackageId, bodyAction ?? "", actualKey, val, {
    namespace: ns,
    ttl,
  });
  return jsonResponse(
    { ok: true, packageId: targetPackageId, key: actualKey, namespace: ns ?? bodyAction ?? "", message: "updated" },
    200,
    corsHeaders
  );
}

/** State Key Delete: DELETE /state/:key */
async function handleStateKeyDelete(
  ctx: RouteContext,
  args: { key: string; targetPackageId: string; actionParam?: string; nsParam?: string }
): Promise<Response> {
  const { corsHeaders, service } = ctx;
  const { key, targetPackageId, actionParam, nsParam } = args;
  const { key: actualKey, namespace: ns } = resolveScopedStateKey(key, actionParam, nsParam);

  if (ctx.isAccessCurrent && !ctx.isAccessCurrent()) {
    return errorResponse(UNAUTHORIZED, "Managed access has changed", 401, corsHeaders);
  }
  const deleted = await service.management!.state.delete(targetPackageId, actionParam ?? "", actualKey, {
    namespace: ns,
  });
  if (!deleted) {
    return errorResponse(STATE_KEY_NOT_FOUND, `State key '${key}' not found`, 404, corsHeaders);
  }
  return jsonResponse({ ok: true, packageId: targetPackageId, key: actualKey, deleted: true }, 200, corsHeaders);
}

/** State Key CRUD: GET / PUT / POST / DELETE /state/:key */
async function handleStateKeyCrud(ctx: RouteContext, rawKey: string): Promise<Response | null> {
  const { req, url, corsHeaders } = ctx;
  try {
    const key = decodeURIComponent(rawKey);
    const actionParam = resolveActionParam(url);
    const nsParam = url.searchParams.get("namespace") ?? undefined;
    const targetPackageId = await resolveStateTargetPackage(ctx);

    if (req.method === "GET") {
      return await handleStateKeyGet(ctx, { key, targetPackageId, actionParam, nsParam });
    }
    if (req.method === "PUT" || req.method === "POST") {
      return await handleStateKeySet(ctx, { key, targetPackageId, nsParam });
    }
    if (req.method === "DELETE") {
      return await handleStateKeyDelete(ctx, { key, targetPackageId, actionParam, nsParam });
    }
  } catch (err: any) {
    return stateErrorResponse(err, corsHeaders, STATE_KEY_ERROR);
  }
  return null;
}

/**
 * 处理状态键名列表、读取、写入、删除及清空接口。
 * 在未显式开启管理功能时返回 403 拒绝；具体逻辑分派到独立子路由处理函数。
 */
export async function handleStateRoutes(ctx: RouteContext): Promise<Response | null> {
  const { req, pathname, corsHeaders, service, activePolicy: policy } = ctx;
  const subpath = getSubPath(pathname);

  if (subpath !== "/state" && !subpath.startsWith("/state/") && !subpath.startsWith("/management/state")) {
    return null;
  }

  if (!isManagementAllowedByPolicy(policy) || !service.management?.state) {
    return errorResponse(
      CAPABILITY_UNAVAILABLE,
      "Management APIs are not enabled on this server. Set enableManagement: true to enable.",
      403,
      corsHeaders
    );
  }

  if (subpath === "/state" && req.method === "GET") {
    return handleStateList(ctx);
  }
  if (subpath === "/state/clear" && req.method === "POST") {
    return handleStateClear(ctx);
  }

  const stateKeyMatch = subpath.match(/^\/state\/([^/]+)$/);
  if (stateKeyMatch) {
    return handleStateKeyCrud(ctx, stateKeyMatch[1]);
  }

  return null;
}
