import type { RunOrigin } from "@actiondock/sdk";
import { ActionDockError, INVALID_ARGUMENT } from "../errors";
import { redactManagedCredentials } from "../security/redact-managed-credentials";

/**
 * 运行来源快照辅助函数（纯领域无副作用，单一事实源）。
 *
 * 仅提取非秘密来源字段并冻结对象，
 * 严禁携带额外凭证或扩展字段，防范对象后续被篡改。
 * 若入参缺省则返回 undefined；非法来源严格校验报错，杜绝静默吞没。
 */
export function snapshotRunOrigin(origin?: unknown): RunOrigin | undefined {
  if (origin === undefined || origin === null) {
    return undefined;
  }
  if (typeof origin !== "object" || Array.isArray(origin)) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      "Invalid run origin: expected an object"
    );
  }
  const raw = origin as Record<string, unknown>;
  const channel = raw.channel;
  if (channel !== "http" && channel !== "mcp") {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      "Invalid run origin channel: expected 'http' or 'mcp'"
    );
  }
  const viewName = raw.viewName;
  if (typeof viewName !== "string" || viewName.length === 0) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      "Invalid run origin viewName: expected a non-empty string"
    );
  }
  if (typeof raw.authenticated !== "boolean") {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      `Invalid run origin authenticated: expected boolean, got '${typeof raw.authenticated}'`
    );
  }

  const { serviceId, tokenId, tokenName, viewId, viewRevision, credentialVersion } = raw;
  if ([serviceId, tokenId, tokenName, viewId, viewRevision, credentialVersion].some((value) => value !== undefined)) {
    if (raw.authenticated !== true || typeof serviceId !== "string" || !serviceId.trim() ||
        typeof tokenId !== "string" || !tokenId.trim() || typeof viewId !== "string" || !viewId.trim() ||
        (tokenName !== undefined && (typeof tokenName !== "string" || !tokenName.trim() || tokenName.length > 128 || /\p{Cc}/u.test(tokenName))) ||
        (viewRevision !== undefined && (!Number.isSafeInteger(viewRevision) || Number(viewRevision) < 0)) ||
        (credentialVersion !== undefined && (!Number.isSafeInteger(credentialVersion) || Number(credentialVersion) < 0))) {
      throw new ActionDockError(INVALID_ARGUMENT, "Invalid managed run origin identity");
    }
    return Object.freeze({
      channel, viewName, authenticated: true, serviceId, tokenId, viewId,
      ...(typeof tokenName === "string" ? { tokenName: redactManagedCredentials(tokenName) } : {}),
      ...(typeof viewRevision === "number" ? { viewRevision } : {}),
      ...(typeof credentialVersion === "number" ? { credentialVersion } : {}),
    });
  }

  return Object.freeze({
    channel,
    viewName,
    authenticated: raw.authenticated,
  });
}
