import {
  CONFIG_DELETE_ERROR,
  CONFIG_ENV_ERROR,
  CONFIG_LIST_ERROR,
  CONFIG_SET_ERROR,
  CONFIG_VALUE_INVALID,
  INVALID_ARGUMENT,
  isConfigEncryptionError,
} from "../../errors";
import { sanitizeConfigDefinitions, SECRET_MASK } from "../../storage";
import { assertConcreteConfigKey } from "../../project/config-declarations";
import { buildConfigEnvChecks } from "../../project/config-env";
import { readJsonBody } from "../body";
import {
  errorResponse,
  getSubPath,
  isClientRouteError,
  isManagementAllowedByPolicy,
  isPackageNotAllowedError,
  jsonResponse,
  managementDisabledResponse,
  packageNotAllowedResponse,
  resolveRouteTargetPackage,
  type RouteContext,
} from "./common";

/** 配置路由统一错误映射：包鉴权 403、加密错误原样透传、客户端错误 400、其余按 fallbackCode 返回 500。 */
function configErrorResponse(
  err: any,
  corsHeaders: Record<string, string>,
  fallbackCode: string,
  preserveValidation = false
): Response {
  if (isPackageNotAllowedError(err)) {
    return packageNotAllowedResponse(err, corsHeaders);
  }
  if (isConfigEncryptionError(err)) {
    return errorResponse(err.code, err.message, 500, corsHeaders, { details: err.details });
  }
  const isClient = isClientRouteError(err, CONFIG_VALUE_INVALID);
  const code =
    preserveValidation && err?.code === CONFIG_VALUE_INVALID
      ? CONFIG_VALUE_INVALID
      : isClient
      ? INVALID_ARGUMENT
      : fallbackCode;
  return errorResponse(
    code,
    err.message,
    isClient ? 400 : 500,
    corsHeaders,
    preserveValidation ? { details: err.details } : undefined
  );
}

/** Config Env Check: GET /config/env */
async function handleConfigEnvCheck(ctx: RouteContext): Promise<Response> {
  const { corsHeaders } = ctx;
  try {
    const { targetPackageId, pkg } = await resolveRouteTargetPackage(ctx);
    const envChecks = buildConfigEnvChecks(pkg?.config || {}, targetPackageId);
    return jsonResponse({ ok: true, packageId: targetPackageId, envChecks }, 200, corsHeaders);
  } catch (err: any) {
    return configErrorResponse(err, corsHeaders, CONFIG_ENV_ERROR);
  }
}

/** Config Query: GET /config */
async function handleConfigQuery(ctx: RouteContext): Promise<Response> {
  const { url, corsHeaders, service } = ctx;
  const configPort = service.management!.config;
  try {
    const { targetPackageId, pkg } = await resolveRouteTargetPackage(ctx);
    const declared = sanitizeConfigDefinitions(pkg?.config) || {};
    const queryKey = url.searchParams.get("key");
    if (queryKey !== null) {
      assertConcreteConfigKey(queryKey);
      const item = await configPort.get(targetPackageId, queryKey);
      return jsonResponse({ ok: true, configViewVersion: 1, packageId: targetPackageId, declared, item }, 200, corsHeaders);
    }
    const views = await configPort.list(targetPackageId);
    const maskedValues: Record<string, any> = Object.create(null);
    const maskedPaths: Record<string, string[]> = Object.create(null);
    for (const v of views) {
      maskedPaths[v.key] = v.redactedPaths || [];
      maskedValues[v.key] =
        v.secret && v.value === undefined
          ? v.redactedPaths && v.redactedPaths.length > 0
            ? SECRET_MASK
            : undefined
          : v.value;
    }
    return jsonResponse(
      {
        ok: true,
        configViewVersion: 1,
        packageId: targetPackageId,
        declared,
        values: maskedValues,
        items: views,
        masked: maskedPaths,
      },
      200,
      corsHeaders
    );
  } catch (err: any) {
    return configErrorResponse(err, corsHeaders, CONFIG_LIST_ERROR);
  }
}

/** Config Update: PUT / POST /config */
async function handleConfigUpdate(ctx: RouteContext): Promise<Response> {
  const { req, corsHeaders, options, service } = ctx;
  try {
    const body = await readJsonBody(req, { maxBytes: options.maxBodyBytes });
    const { targetPackageId } = await resolveRouteTargetPackage(ctx, body.package);
    const key = body.key;
    if (!key) {
      return errorResponse(INVALID_ARGUMENT, "Config 'key' is required", 400, corsHeaders);
    }
    assertConcreteConfigKey(key);
    await service.management!.config.set(targetPackageId, key, body.value);
    return jsonResponse({ ok: true, packageId: targetPackageId, key, message: "updated" }, 200, corsHeaders);
  } catch (err: any) {
    return configErrorResponse(err, corsHeaders, CONFIG_SET_ERROR, true);
  }
}

/** Config Item Get: GET /config/:key */
async function handleConfigItemGet(ctx: RouteContext, key: string): Promise<Response> {
  const { corsHeaders, service } = ctx;
  try {
    assertConcreteConfigKey(key);
    const { targetPackageId, pkg } = await resolveRouteTargetPackage(ctx);
    const item = await service.management!.config.get(targetPackageId, key);
    const declared = sanitizeConfigDefinitions(pkg?.config) || {};
    return jsonResponse({ ok: true, configViewVersion: 1, packageId: targetPackageId, declared, item }, 200, corsHeaders);
  } catch (err: any) {
    return configErrorResponse(err, corsHeaders, CONFIG_LIST_ERROR);
  }
}

/** Config Item Delete: DELETE /config/:key */
async function handleConfigItemDelete(ctx: RouteContext, key: string): Promise<Response> {
  const { corsHeaders, service } = ctx;
  try {
    assertConcreteConfigKey(key);
    const { targetPackageId } = await resolveRouteTargetPackage(ctx);
    const deleted = await service.management!.config.delete(targetPackageId, key);
    return jsonResponse({ ok: true, packageId: targetPackageId, key, deleted }, 200, corsHeaders);
  } catch (err: any) {
    return configErrorResponse(err, corsHeaders, CONFIG_DELETE_ERROR);
  }
}

/**
 * 处理配置元数据与当前值读取、更新及删除接口。
 * 在未显式开启管理功能时返回 403 拒绝；具体逻辑分派到独立子路由处理函数。
 */
export async function handleConfigRoutes(ctx: RouteContext): Promise<Response | null> {
  const { req, pathname, corsHeaders, service, activePolicy: policy } = ctx;
  const subpath = getSubPath(pathname);

  if (subpath !== "/config" && !subpath.startsWith("/config/") && !subpath.startsWith("/management/config")) {
    return null;
  }

  if (!isManagementAllowedByPolicy(policy) || !service.management?.config) {
    return managementDisabledResponse(corsHeaders);
  }

  if (subpath === "/config/env" && req.method === "GET") {
    return handleConfigEnvCheck(ctx);
  }
  if (subpath === "/config" && req.method === "GET") {
    return handleConfigQuery(ctx);
  }
  if (subpath === "/config" && (req.method === "PUT" || req.method === "POST")) {
    return handleConfigUpdate(ctx);
  }

  const configKeyMatch = subpath.match(/^\/config\/([^/]+)$/);
  if (configKeyMatch && req.method === "GET") {
    return handleConfigItemGet(ctx, decodeURIComponent(configKeyMatch[1]));
  }
  if (configKeyMatch && req.method === "DELETE") {
    return handleConfigItemDelete(ctx, decodeURIComponent(configKeyMatch[1]));
  }

  return null;
}
