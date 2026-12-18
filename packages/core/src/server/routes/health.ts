import { ACTIONDOCK_VERSION } from "../../version";
import { SERVICE_CLOSED, SERVICE_ERROR, UNAUTHORIZED } from "../../errors";
import { SESSION_LEASE_CAPABILITY, SESSION_LEASE_CAPABILITY_KEY } from "../../service/session-lease";
import { SHARED_EXECUTION_CAPABILITY, SHARED_EXECUTION_CAPABILITY_KEY } from "../../service/shared-target";
import { verifyBearerToken } from "../security";
import { type RouteContext, jsonResponse } from "./common";

/**
 * 处理健康检查与就绪状态接口（支持 /api/v2/health 与 /health）。
 */
export async function handleHealthRoute(ctx: RouteContext): Promise<Response | null> {
  const { req, pathname, corsHeaders, options, projectRoot, activePolicy: policy } = ctx;

  if (
    pathname !== "/api/v2/health" &&
    pathname !== "/health" &&
    pathname !== "/ready"
  ) {
    return null;
  }

  if (!policy.identity && !verifyBearerToken(req, policy.token, policy.token && options.managedAccess ? false : options)) {
    return jsonResponse(
      {
        ok: false,
        error: {
          code: UNAUTHORIZED,
          message: "Invalid or missing Bearer token",
        },
      },
      401,
      corsHeaders
    );
  }

  if (pathname === "/ready") {
    try {
      if (!ctx.draining?.()) await ctx.service.discovery.listPackages();
      if (ctx.draining?.()) {
        return jsonResponse({ ok: false, error: { code: SERVICE_CLOSED, message: "Server is draining" } }, 503, corsHeaders);
      }
      return jsonResponse({ ok: true, status: "ready" }, 200, corsHeaders);
    } catch {
      return jsonResponse({ ok: false, error: { code: SERVICE_ERROR, message: "Package catalog is unavailable" } }, 503, corsHeaders);
    }
  }

  const healthData: Record<string, unknown> = {
    ok: true,
    status: "healthy",
    version: options.serverVersion ?? ACTIONDOCK_VERSION,
    ...(options.onRestart && { restart: { automatic: options.autoRestart === true } }),
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    // 共享执行能力标记仅在装配了完整目标校验入口时发布，供 CLI 在发送业务请求前判定
    capabilities: {
      rest: !options.mcpOnly,
      mcp: ctx.mcpAvailable === true,
      ...(options.sharedExecution ? { [SHARED_EXECUTION_CAPABILITY_KEY]: SHARED_EXECUTION_CAPABILITY } : {}),
      // 会话租约能力标记仅在宿主运行时明确接线后发布，不能由 sharedExecution 推断
      ...(options.sessionLeases === true ? { [SESSION_LEASE_CAPABILITY_KEY]: SESSION_LEASE_CAPABILITY } : {}),
    },
  };

  if (options.instanceId) {
    healthData.instanceId = options.instanceId;
  }

  if (options.exposeDebugInfo && projectRoot) {
    healthData.projectRoot = projectRoot;
  }

  return jsonResponse(healthData, 200, corsHeaders);
}
