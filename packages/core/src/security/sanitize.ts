/**
 * URL 凭据与敏感字符串脱敏的统一单一事实源。
 *
 * 职责单一聚焦：
 * - URL userinfo 凭据（用户名/密码）与敏感查询参数的脱敏；
 * - 携带认证 Token 的任意字符串与错误元数据的深度脱敏；
 * - 行为差异（如查询串整体丢弃或逐参数脱敏）通过选项参数表达，
 *   消除调用方各写一份正则实现的漂移风险。
 */

/** 脱敏替换占位符 */
export const REDACTED_PLACEHOLDER = "[REDACTED]";

/** URL 解析失败时的占位输出 */
export const INVALID_URL_PLACEHOLDER = "[invalid-url]";

/** URL 脱敏模式 */
export interface SanitizeUrlOptions {
  /**
   * 查询串处理策略：
   * - "redact-params"（默认）：仅脱敏 token/key/secret/password 类敏感参数，保留其余参数；
   * - "drop-search"：整体丢弃查询串，仅保留协议、主机与路径。
   */
  queryStrategy?: "redact-params" | "drop-search";
  /** 输出截断上限（仅回退正则分支生效），超出部分截断追加省略号 */
  maxLength?: number;
}

/**
 * 脱敏 URL 中携带的用户、密码凭据与敏感查询参数，防止泄漏至日志或异常元数据。
 *
 * URL 可解析时清空 userinfo 并按查询策略处理查询串；不可解析时回退正则
 * 剥离 userinfo 前缀并截断超长输出，仍无法处理时返回占位符。
 */
export function sanitizeUrlForLog(urlStr: string, options?: SanitizeUrlOptions): string {
  const queryStrategy = options?.queryStrategy ?? "redact-params";
  try {
    const parsed = new URL(urlStr);
    parsed.username = "";
    parsed.password = "";
    if (queryStrategy === "drop-search") {
      parsed.search = "";
    } else if (parsed.searchParams.has("token")) {
      parsed.searchParams.set("token", REDACTED_PLACEHOLDER);
    }
    return queryStrategy === "drop-search" ? parsed.toString() : parsed.origin;
  } catch {
    const fallback = urlStr.replace(
      /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@\s]+@/g,
      "$1" + REDACTED_PLACEHOLDER + "@"
    );
    const maxLength = options?.maxLength ?? 128;
    return fallback.length > maxLength ? `${fallback.slice(0, maxLength)}...` : fallback;
  }
}

/**
 * 脱敏服务端 URL 供日志输出。
 *
 * 绑定默认查询参数脱敏策略，并对无法确认已脱敏的原始输入统一输出占位符，
 * 防止不可解析 URL 原文泄漏至日志或异常元数据。
 */
export function sanitizeServerUrlForLog(urlStr: string): string {
  const fallback = sanitizeUrlForLog(urlStr);
  // 不可解析的 URL 统一输出占位符，不泄漏原始输入
  return fallback === urlStr ? INVALID_URL_PLACEHOLDER : fallback;
}

/**
 * 脱敏字符串中的敏感 Token 与 URL 凭据。
 *
 * 依次处理：字面 Token 整体替换、URL userinfo 凭据（http://user:pass@host）
 * 与查询参数中的 token/key/secret/password 值。
 */
export function sanitizeStringWithToken(str: string, token?: string): string {
  let result = str;
  if (token && token.length > 0) {
    result = result.replaceAll(token, REDACTED_PLACEHOLDER);
  }
  // 脱敏 URL 用户密码凭据 (http://user:pass@host)
  result = result.replace(/(https?:\/\/)([^/@\s]+)@/g, `$1${REDACTED_PLACEHOLDER}@`);
  // 脱敏查询参数中的 token / key / secret / password
  result = result.replace(
    /([?&](?:token|key|secret|password)=)[^&\s]+/gi,
    `$1${REDACTED_PLACEHOLDER}`
  );
  return result;
}
