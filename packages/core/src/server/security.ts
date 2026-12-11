import { timingSafeEqual } from "node:crypto";
import { isLoopbackHost } from "../utils";

// isLoopbackHost 已上移至 utils（通用谓词单一事实源），此处仅保留 re-export 兼容旧引用路径
export { isLoopbackHost };

/**
 * 恒定时间字符串比较（Constant-time comparison）。
 * 使用底层的 `crypto.timingSafeEqual` 防范时序攻击（Timing Attack）。
 * 
 * @param a 字符串 A
 * @param b 字符串 B
 * @returns 两个字符串内容是否完全一致
 */
export function safeEqual(a: string, b: string): boolean {
  const aa = Buffer.from(a);
  const bb = Buffer.from(b);

  if (aa.length !== bb.length) {
    // 长度不等时对自身做一次恒定时间比较，消除因长度不等提前退出带来的时序差
    timingSafeEqual(aa, aa);
    return false;
  }

  return timingSafeEqual(aa, bb);
}

/**
 * 校验 HTTP 请求中的鉴权令牌选项。
 */
export interface VerifyBearerTokenOptions {
  /** 是否允许通过 URL 查询参数携带 Token（默认 false） */
  allowQueryToken?: boolean;
}

/**
 * 从 HTTP 请求中提取 Bearer Token。
 * 
 * 默认仅接受 HTTP 请求头: `Authorization: Bearer <token>`。
 * 仅当 allowQueryToken 为 true 时才允许解析 URL 查询参数 `?token=<token>`。
 * 
 * @param req 传入的 HTTP Request 对象
 * @param allowQueryToken 是否允许从 URL 查询参数解析 Token
 * @returns 提取出的 Token 字符串，若未携带则返回 null
 */
export function extractBearerToken(req: Request, allowQueryToken?: boolean): string | null {
  // 1. 请求头 Authorization: Bearer <token>
  const authHeader = req.headers.get("authorization");
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }

  // 2. URL 查询参数: ?token=<token>（仅当显式开启 allowQueryToken 时允许）
  if (allowQueryToken) {
    try {
      const url = new URL(req.url);
      const tokenParam = url.searchParams.get("token");
      if (tokenParam && tokenParam.trim()) {
        return tokenParam.trim();
      }
    } catch {
      // 畸形 URL 忽略
    }
  }

  return null;
}

/**
 * 校验 HTTP 请求中的鉴权令牌是否有效。
 * 
 * 默认仅接受 HTTP 请求头: `Authorization: Bearer <token>`。
 * 仅当 options.allowQueryToken 为 true 时才允许解析 URL 查询参数 `?token=<token>`。
 * 
 * @param req 传入的 HTTP Request 对象
 * @param expectedToken 服务端预期的正确 Token（若未配置 Token 则默认放行）
 * @param options 校验选项或布尔值 allowQueryToken 开关
 * @returns 是否鉴权成功
 */
export function verifyBearerToken(
  req: Request,
  expectedToken?: string,
  options?: VerifyBearerTokenOptions | boolean
): boolean {
  if (!expectedToken || !expectedToken.trim()) {
    return true;
  }

  const allowQuery =
    typeof options === "boolean" ? options : options?.allowQueryToken === true;
  const token = extractBearerToken(req, allowQuery);
  if (!token) {
    return false;
  }

  return safeEqual(token, expectedToken.trim());
}

const CORS_ALLOW_METHODS = "GET, POST, PUT, DELETE, OPTIONS";
const CORS_ALLOW_HEADERS =
  "Content-Type, Authorization, Idempotency-Key, X-Request-Id, Last-Event-ID, Mcp-Session-Id, MCP-Protocol-Version";
const CORS_EXPOSE_HEADERS = "Mcp-Session-Id";

/**
 * 回环 Host 头校验结果。
 */
export type LoopbackHostValidationResult =
  | { ok: true; hostname: string }
  | {
      ok: false;
      code: "missing_host" | "invalid_host_header" | "invalid_host";
      message: string;
      hostHeader?: string;
      hostname?: string;
    };

/**
 * 回环 Origin 头校验结果。
 */
export type LoopbackOriginValidationResult =
  | { ok: true; origin?: string; hostname?: string }
  | {
      ok: false;
      code: "invalid_origin_header" | "invalid_origin";
      message: string;
      originHeader?: string;
      hostname?: string;
    };

/**
 * 回环防 DNS Rebinding 综合校验结果。
 */
export type LoopbackRequestValidationResult =
  | { ok: true }
  | {
      ok: false;
      status: 403;
      code:
        | "missing_host"
        | "invalid_host_header"
        | "invalid_host"
        | "invalid_origin_header"
        | "invalid_origin";
      message: string;
    };

function isValidPortString(portStr: string): boolean {
  if (!/^\d{1,5}$/.test(portStr)) return false;
  const port = Number(portStr);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * 零依赖回环 Host 请求头校验（防 DNS Rebinding）。
 *
 * 仅允许指向本机回环地址（localhost、127.0.0.1、[::1]）的合法 Host 头（端口无关），
 * 拒绝缺失 Host、畸形主机/端口以及任意非回环域名或地址。
 */
export function validateLoopbackHostHeader(
  hostHeader: string | null | undefined
): LoopbackHostValidationResult {
  if (typeof hostHeader !== "string" || !hostHeader.trim()) {
    return {
      ok: false,
      code: "missing_host",
      message: "Missing Host header",
    };
  }

  const trimmed = hostHeader.trim();
  if (/[\s/\\@?#\u0000-\u001f\u007f]/.test(trimmed)) {
    return {
      ok: false,
      code: "invalid_host_header",
      message: `Malformed Host header: '${trimmed}'`,
      hostHeader: trimmed,
    };
  }

  let hostname: string;
  if (trimmed.startsWith("[")) {
    const match = trimmed.match(/^\[([^\]]+)\](?::([^:]+))?$/);
    if (!match) {
      return {
        ok: false,
        code: "invalid_host_header",
        message: `Malformed IPv6 Host header: '${trimmed}'`,
        hostHeader: trimmed,
      };
    }
    const [, bracketedHost, portStr] = match;
    if (portStr !== undefined && !isValidPortString(portStr)) {
      return {
        ok: false,
        code: "invalid_host_header",
        message: `Invalid port in Host header: '${trimmed}'`,
        hostHeader: trimmed,
      };
    }
    hostname = `[${bracketedHost.toLowerCase()}]`;
  } else {
    if (trimmed.includes("[") || trimmed.includes("]")) {
      return {
        ok: false,
        code: "invalid_host_header",
        message: `Malformed Host header: '${trimmed}'`,
        hostHeader: trimmed,
      };
    }
    const colonIndex = trimmed.indexOf(":");
    if (colonIndex !== -1) {
      if (trimmed.indexOf(":", colonIndex + 1) !== -1) {
        return {
          ok: false,
          code: "invalid_host_header",
          message: `Malformed Host header: '${trimmed}'`,
          hostHeader: trimmed,
        };
      }
      const hostPart = trimmed.slice(0, colonIndex);
      const portStr = trimmed.slice(colonIndex + 1);
      if (!hostPart || !isValidPortString(portStr)) {
        return {
          ok: false,
          code: "invalid_host_header",
          message: `Invalid host or port in Host header: '${trimmed}'`,
          hostHeader: trimmed,
        };
      }
      hostname = hostPart.toLowerCase();
    } else {
      hostname = trimmed.toLowerCase();
    }
  }

  if (!isLoopbackHost(hostname)) {
    return {
      ok: false,
      code: "invalid_host",
      message: `Host '${hostname}' is not allowed for loopback server`,
      hostHeader: trimmed,
      hostname,
    };
  }

  return { ok: true, hostname };
}

/**
 * 零依赖回环 Origin 请求头校验（防跨站请求与 DNS Rebinding）。
 *
 * - 未携带 Origin 头时直接放行（非浏览器客户端不发送 Origin）。
 * - 携带非空 Origin 时，拒绝畸形值、不透明 "null" 来源及非 http/https 协议。
 * - 仅放行回环来源（localhost、127.0.0.1、[::1]）或显式配置在 allowedOrigins 中的白名单来源。
 */
export function validateLoopbackOriginHeader(
  originHeader: string | null | undefined,
  allowedOrigins?: string[]
): LoopbackOriginValidationResult {
  if (originHeader === null || originHeader === undefined) {
    return { ok: true };
  }

  const trimmed = originHeader.trim();
  if (!trimmed || trimmed.toLowerCase() === "null" || /[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    return {
      ok: false,
      code: "invalid_origin_header",
      message: `Malformed or opaque Origin header: '${originHeader}'`,
      originHeader,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      code: "invalid_origin_header",
      message: `Malformed Origin header: '${trimmed}'`,
      originHeader: trimmed,
    };
  }

  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    trimmed.endsWith("/")
  ) {
    return {
      ok: false,
      code: "invalid_origin_header",
      message: `Malformed Origin header: '${trimmed}'`,
      originHeader: trimmed,
    };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (isLoopbackHost(hostname)) {
    return { ok: true, origin: parsed.origin, hostname };
  }

  if (
    allowedOrigins &&
    allowedOrigins.length > 0 &&
    (allowedOrigins.includes("*") ||
      allowedOrigins.includes(parsed.origin) ||
      allowedOrigins.includes(trimmed))
  ) {
    return { ok: true, origin: parsed.origin, hostname };
  }

  return {
    ok: false,
    code: "invalid_origin",
    message: `Origin '${trimmed}' is not allowed for loopback server`,
    originHeader: trimmed,
    hostname,
  };
}

/**
 * 针对监听回环地址的 HTTP 请求执行综合 Host 与 Origin 防 DNS Rebinding 校验。
 */
export function validateLoopbackRequest(
  req: Request,
  options?: { corsOrigins?: string[] }
): LoopbackRequestValidationResult {
  const hostResult = validateLoopbackHostHeader(req.headers.get("host"));
  if (!hostResult.ok) {
    return {
      ok: false,
      status: 403,
      code: hostResult.code,
      message: hostResult.message,
    };
  }

  const originResult = validateLoopbackOriginHeader(
    req.headers.get("origin"),
    options?.corsOrigins
  );
  if (!originResult.ok) {
    return {
      ok: false,
      status: 403,
      code: originResult.code,
      message: originResult.message,
    };
  }

  return { ok: true };
}

/**
 * 根据配置的 CORS 白名单解析并返回跨域响应头。
 * 默认情况下若未配置 corsOrigins，返回空对象（即默认关闭跨域访问，防范 CSRF）。
 * 
 * @param origin 请求头中的 Origin 字段
 * @param allowedOrigins 允许跨域的白名单来源数组
 * @returns 包含 Access-Control-* 的响应头对象
 */
export function resolveCorsHeaders(
  origin: string | null,
  allowedOrigins?: string[]
): Record<string, string> {
  if (!allowedOrigins || allowedOrigins.length === 0) {
    return {};
  }

  const hasWildcard = allowedOrigins.includes("*");
  if (hasWildcard) {
    return {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": CORS_ALLOW_METHODS,
      "Access-Control-Allow-Headers": CORS_ALLOW_HEADERS,
      "Access-Control-Expose-Headers": CORS_EXPOSE_HEADERS,
      Vary: "Origin",
    };
  }

  if (origin && allowedOrigins.includes(origin)) {
    return {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": CORS_ALLOW_METHODS,
      "Access-Control-Allow-Headers": CORS_ALLOW_HEADERS,
      "Access-Control-Expose-Headers": CORS_EXPOSE_HEADERS,
      Vary: "Origin",
    };
  }

  return {};
}
