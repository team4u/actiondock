import { decodeStateKey } from "../../storage";
import {
  AMBIGUOUS_STATE_KEY,
  CAPABILITY_UNAVAILABLE,
  INVALID_ARGUMENT,
  INVALID_PACKAGE_ID,
  PACKAGE_NOT_FOUND,
  PATH_TRAVERSAL,
  STATE_CLEAR_ERROR,
  STATE_KEY_ERROR,
  STATE_KEY_NOT_FOUND,
  STATE_LIST_ERROR,
} from "../../errors";
import { readJsonBody } from "../body";
import {
  getSubPath,
  isManagementAllowedByPolicy,
  isPackageNotAllowedError,
  jsonResponse,
  packageNotAllowedResponse,
  resolveTargetPackageId,
  type RouteContext,
} from "./common";

function isClientStateError(err: any): boolean {
  return (
    err?.code === PACKAGE_NOT_FOUND ||
    err?.code === INVALID_PACKAGE_ID ||
    err?.code === PATH_TRAVERSAL ||
    err?.code === AMBIGUOUS_STATE_KEY ||
    err?.code === INVALID_ARGUMENT ||
    err?.status === 400 ||
    err?.status === 404
  );
}

/** 状态路由统一错误映射：包鉴权 403、客户端错误 400、其余按 fallbackCode 返回 500。 */
function stateErrorResponse(err: any, corsHeaders: Record<string, string>, fallbackCode: string): Response {
  if (isPackageNotAllowedError(err)) {
    return packageNotAllowedResponse(err, corsHeaders);
  }
  const isClient = isClientStateError(err);
  return jsonResponse(
    { ok: false, error: { code: isClient ? INVALID_ARGUMENT : fallbackCode, message: err.message } },
    isClient ? 400 : 500,
    corsHeaders
  );
}

/** 解析目标包：优先 body 提供的 package 标识，其次 query 参数。 */
async function resolveStateTargetPackage(
  ctx: RouteContext,
  bodyPackage?: string
): Promise<{ packages: Awaited<ReturnType<RouteContext["service"]["discovery"]["listPackages"]>>; targetPackageId: string }> {
  const { url, service, activePolicy: policy } = ctx;
  const pkgParam = url.searchParams.get("package") || url.searchParams.get("packageId") || bodyPackage || undefined;
  const pkgs = await service.discovery.listPackages();
  const targetPackageId = resolveTargetPackageId(pkgs, pkgParam, policy);
  return { packages: pkgs, targetPackageId };
}

/** State List: GET /state */
async function handleStateList(ctx: RouteContext): Promise<Response> {
  const { url, corsHeaders, service } = ctx;
  const statePort = service.management!.state;
  try {
    const rawAction = url.searchParams.get("action") ?? url.searchParams.get("actionId");
    const actionParam = rawAction !== null ? rawAction : undefined;
    const nsParam = url.searchParams.get("namespace") ?? undefined;
    const prefix = url.searchParams.get("prefix") || "";

    const { targetPackageId } = await resolveStateTargetPackage(ctx);

    const keys = await statePort.list(targetPackageId, actionParam, {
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
  const statePort = service.management!.state;
  try {
    const body = await readJsonBody(req, { maxBytes: options.maxBodyBytes }).catch(() => ({}));
    const rawAction =
      url.searchParams.get("action") ??
      url.searchParams.get("actionId") ??
      body.action ??
      body.actionId;
    const actionParam = rawAction !== null && rawAction !== undefined ? rawAction : undefined;
    const rawNs = body.namespace ?? url.searchParams.get("namespace");
    const baseNs = rawNs !== null && rawNs !== undefined ? rawNs : undefined;

    const { targetPackageId } = await resolveStateTargetPackage(ctx, body.package);

    const clearedCount = await statePort.clear(targetPackageId, actionParam, {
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
  const statePort = service.management!.state;
  const { key, targetPackageId, actionParam, nsParam } = args;
  let actualKey = key;
  let ns = nsParam;
  if (actionParam === undefined && nsParam === undefined) {
    const decoded = decodeStateKey(key);
    ns = decoded.namespace;
    actualKey = decoded.key;
  }

  const entry = await statePort.get(targetPackageId, actionParam ?? "", actualKey, {
    namespace: ns,
    detail: true,
  });
  if (!entry || (typeof entry === "object" && (entry as any).value === undefined)) {
    return jsonResponse(
      { ok: false, error: { code: STATE_KEY_NOT_FOUND, message: `State key '${key}' not found` } },
      404,
      corsHeaders
    );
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
  const statePort = service.management!.state;
  const { key, targetPackageId, nsParam } = args;
  const body = await readJsonBody(req, { maxBytes: options.maxBodyBytes });
  const val = body.value !== undefined ? body.value : body;
  const ttl = typeof body.ttl === "number" ? body.ttl : undefined;
  const rawActionFromReq =
    url.searchParams.get("action") ??
    url.searchParams.get("actionId") ??
    body.action ??
    body.actionId;
  const bodyAction = rawActionFromReq !== null && rawActionFromReq !== undefined ? rawActionFromReq : undefined;
  const explicitNs = body.namespace ?? nsParam;

  let actualKey = key;
  let ns = explicitNs;
  if (bodyAction === undefined && explicitNs === undefined) {
    const decoded = decodeStateKey(key);
    ns = decoded.namespace;
    actualKey = decoded.key;
  }

  await statePort.set(targetPackageId, bodyAction ?? "", actualKey, val, {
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
  const statePort = service.management!.state;
  const { key, targetPackageId, actionParam, nsParam } = args;
  let actualKey = key;
  let ns = nsParam;
  if (actionParam === undefined && nsParam === undefined) {
    const decoded = decodeStateKey(key);
    ns = decoded.namespace;
    actualKey = decoded.key;
  }

  const deleted = await statePort.delete(targetPackageId, actionParam ?? "", actualKey, {
    namespace: ns,
  });
  if (!deleted) {
    return jsonResponse(
      { ok: false, error: { code: STATE_KEY_NOT_FOUND, message: `State key '${key}' not found` } },
      404,
      corsHeaders
    );
  }
  return jsonResponse({ ok: true, packageId: targetPackageId, key: actualKey, deleted: true }, 200, corsHeaders);
}

/** State Key CRUD: GET / PUT / POST / DELETE /state/:key */
async function handleStateKeyCrud(ctx: RouteContext, rawKey: string): Promise<Response | null> {
  const { req, url, corsHeaders, service, activePolicy: policy } = ctx;
  try {
    const key = decodeURIComponent(rawKey);
    const pkgParam = url.searchParams.get("package") || url.searchParams.get("packageId") || undefined;
    const rawAction = url.searchParams.get("action") ?? url.searchParams.get("actionId");
    const actionParam = rawAction !== null ? rawAction : undefined;
    const nsParam = url.searchParams.get("namespace") ?? undefined;

    const pkgs = await service.discovery.listPackages();
    const targetPackageId = resolveTargetPackageId(pkgs, pkgParam, policy);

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

  const isStateRoute =
    subpath === "/state" ||
    subpath.startsWith("/state/") ||
    subpath.startsWith("/management/state");

  if (!isStateRoute) {
    return null;
  }

  // 校验管理能力开关
  if (!isManagementAllowedByPolicy(policy) || !service.management?.state) {
    return jsonResponse(
      {
        ok: false,
        error: {
          code: CAPABILITY_UNAVAILABLE,
          message: "Management APIs are not enabled on this server. Set enableManagement: true to enable.",
        },
      },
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
