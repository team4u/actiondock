import type { PackageInfo } from "../../package/types";
import { assertValidPackageId } from "../../utils";
import {
  ACTION_FORBIDDEN,
  ActionDockError,
  CAPABILITY_UNAVAILABLE,
  INVALID_ARGUMENT,
  INVALID_PACKAGE_ID,
  PACKAGE_FORBIDDEN,
  PACKAGE_NOT_ALLOWED,
  PACKAGE_NOT_FOUND,
  PATH_TRAVERSAL,
} from "../../errors";
import type { EffectiveServerPolicy, RouteContext, ServerOptions } from "../types";
import {
  assertActionAllowedByPolicy,
  assertPackageAllowedByPolicy,
  isFullAccessGranted,
  isPackageAllowedByPolicy,
  isPackageVisibleByPolicy,
  PackageNotAllowedError,
} from "../policy";

export type { RouteContext };
export {
  ActionForbiddenError,
  filterActionsByPolicy,
  filterPackagesByPolicy,
  isActionAllowed,
  isActionAllowedByPolicy,
  isManagementAllowedByPolicy,
  requiresMinimalPackageProjection,
} from "../policy";
export {
  PackageNotAllowedError,
  isFullAccessGranted,
  isPackageAllowedByPolicy,
  isPackageVisibleByPolicy,
  assertActionAllowedByPolicy,
  assertPackageAllowedByPolicy,
};

const BASE_CLIENT_ERROR_CODES = new Set<string>([
  PACKAGE_NOT_FOUND,
  INVALID_PACKAGE_ID,
  PATH_TRAVERSAL,
  INVALID_ARGUMENT,
]);

export function jsonResponse(data: unknown, status = 200, corsHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders },
  });
}

export function errorResponse(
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

export function getSubPath(pathname: string): string {
  return pathname.startsWith("/api/v2/") ? pathname.slice(7) : pathname;
}

/** 构造包级鉴权 403 响应（单一事实源，供 runs 与 actions 路由共用）。 */
export function packageForbiddenResponse(
  packageId: string | undefined,
  corsHeaders: Record<string, string>
): Response {
  return errorResponse(
    PACKAGE_FORBIDDEN,
    `Package '${packageId || "unknown"}' is not in the allowed package list`,
    403,
    corsHeaders
  );
}

/**
 * 构造动作级鉴权 403 响应（单一事实源，供 runs 与 actions 路由共用）。
 * extraBody 字段（如执行路由的 runId 占位）由调用方展开合并。
 */
export function actionForbiddenResponse(
  ref: { packageId?: string; actionId: string },
  corsHeaders: Record<string, string>,
  extraBody?: Record<string, unknown>
): Response {
  const qualified = ref.packageId ? `${ref.packageId}/${ref.actionId}` : ref.actionId;
  return jsonResponse(
    {
      ok: false,
      ...(extraBody || {}),
      error: {
        code: ACTION_FORBIDDEN,
        message: `Action '${qualified}' is not in the allowed action list`,
      },
    },
    403,
    corsHeaders
  );
}

/** 判定错误是否为包级鉴权拒绝（PACKAGE_NOT_ALLOWED 或任一 403）。 */
export function isPackageNotAllowedError(err: any): boolean {
  return err?.code === PACKAGE_NOT_ALLOWED || err?.status === 403;
}

/** 构造包不在允许清单的 403 响应（单一事实源，供各管理路由共用）。 */
export function packageNotAllowedResponse(err: any, corsHeaders: Record<string, string>): Response {
  return errorResponse(
    PACKAGE_NOT_ALLOWED,
    err.message || "Package is not in the allowed package list",
    403,
    corsHeaders
  );
}

/** 构造管理接口未开启时的 403 响应（供 config 与 state 路由共用）。 */
export function managementDisabledResponse(corsHeaders: Record<string, string>): Response {
  return errorResponse(
    CAPABILITY_UNAVAILABLE,
    "Management APIs are not enabled on this server. Set enableManagement: true to enable.",
    403,
    corsHeaders
  );
}

/** 判定管理路由异常是否为客户端参数/目标错误。 */
export function isClientRouteError(err: any, extraCode?: string): boolean {
  return (
    BASE_CLIENT_ERROR_CODES.has(err?.code) ||
    (extraCode !== undefined && err?.code === extraCode) ||
    err?.status === 400 ||
    err?.status === 404
  );
}

export function assertActionAllowed(
  action: { actionId?: string; id?: string; packageId?: string } | string,
  options?: ServerOptions | EffectiveServerPolicy
): void {
  assertActionAllowedByPolicy(action, options);
}

export function assertPackageAllowed(packageId: string, options?: ServerOptions | EffectiveServerPolicy): void {
  assertPackageAllowedByPolicy(packageId, options);
}

/** 包发现可见性与整包能力分开判断，不能因单动作授权开放包级管理。 */
export function assertPackageVisible(packageId: string, options?: ServerOptions | EffectiveServerPolicy): void {
  if (!isPackageVisibleByPolicy(packageId, options)) throw new PackageNotAllowedError(packageId);
}

/** 管理接口只能选取整包授权目标；全局管理必须显式拥有全部授权。 */
export function resolveTargetPackageId(
  packages: PackageInfo[],
  requestedPackageId?: string,
  options?: ServerOptions | EffectiveServerPolicy
): string {
  if (requestedPackageId) {
    if (requestedPackageId === "global") {
      if (options && !isFullAccessGranted(options)) {
        throw new ActionDockError(PACKAGE_NOT_ALLOWED, "Global management requires explicit full package authorization");
      }
      return "global";
    }
    assertValidPackageId(requestedPackageId);
    assertPackageAllowed(requestedPackageId, options);
    const matched = packages.find((pkg) => pkg.id === requestedPackageId || pkg.packageRoot === requestedPackageId);
    if (!matched) {
      throw new ActionDockError(PACKAGE_NOT_FOUND, `Unknown or unregistered package: '${requestedPackageId}'`);
    }
    return matched.id;
  }
  if (packages.length === 0) throw new ActionDockError(PACKAGE_NOT_FOUND, "No registered package found in service");
  const target = packages.find((pkg) => isPackageAllowedByPolicy(pkg.id, options));
  if (!target) throw new PackageNotAllowedError("No fully authorized package available for management");
  return target.id;
}

/** 从请求查询参数与可选请求体解析管理路由目标包。 */
export async function resolveRouteTargetPackage(
  ctx: RouteContext,
  bodyPackage?: string
): Promise<{ targetPackageId: string; pkg: PackageInfo | undefined }> {
  const pkgParam =
    ctx.url.searchParams.get("package") ||
    ctx.url.searchParams.get("packageId") ||
    bodyPackage ||
    undefined;
  const pkgs = await ctx.service.discovery.listPackages();
  const targetPackageId = resolveTargetPackageId(pkgs, pkgParam, ctx.activePolicy);
  return { targetPackageId, pkg: pkgs.find((p) => p.id === targetPackageId) };
}
