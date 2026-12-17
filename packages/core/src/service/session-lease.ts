/**
 * 会话租约传输契约的单一事实源。
 *
 * 职责：
 * - 定义会话租约能力标记（`/health` 的 `capabilities.sessionLeases`）与精确版本读取；
 * - 严格校验请求中的 `sessionId`：有界、无控制字符与空白，错误细节只含字段与原因，不携带会话标识；
 * - 客户端前置校验、服务端受理与宿主执行入口共用同一实现，禁止各处自行拼装判断。
 */
import { ActionDockError, INVALID_ARGUMENT } from "../errors";

/** `/health` 响应中会话租约能力等级的键名。 */
export const SESSION_LEASE_CAPABILITY_KEY = "sessionLeases";

/**
 * 会话租约能力标记首版值。
 * 仅在宿主运行时明确接线租约表后发布；不能由 sharedExecution 推断。
 */
export const SESSION_LEASE_CAPABILITY = 1;

/** 会话标识的最大长度（字符数）。 */
export const SESSION_ID_MAX_LENGTH = 128;

/** 会话标识的合法形态：字母或数字开头，后续允许字母、数字、点、下划线、冒号与短横线。 */
const SESSION_ID_PATTERN = new RegExp(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,${SESSION_ID_MAX_LENGTH - 1}}$`);

const SESSION_ID_RULE = `sessionId must be a 1-${SESSION_ID_MAX_LENGTH} character string starting with a letter or digit and containing only letters, digits, '.', '_', ':' or '-'`;

/**
 * 读取健康体中的会话租约能力等级。
 * 协议首版只支持精确值 1：缺失、类型不符或未知未来等级一律返回 undefined，
 * 消费方必须在发送会话业务请求前据此拒绝，不得按大小推断协议支持。
 */
export function readSessionLeaseCapability(health: unknown): number | undefined {
  if (!health || typeof health !== "object" || Array.isArray(health)) return undefined;
  const capabilities = (health as Record<string, unknown>).capabilities;
  if (!capabilities || typeof capabilities !== "object" || Array.isArray(capabilities)) return undefined;
  const level = (capabilities as Record<string, unknown>)[SESSION_LEASE_CAPABILITY_KEY];
  return level === SESSION_LEASE_CAPABILITY ? SESSION_LEASE_CAPABILITY : undefined;
}

/**
 * 严格校验会话标识并返回规范值。
 * 非法即拒：类型错误、空白、控制字符、超长均抛 INVALID_ARGUMENT，细节只含字段与原因，严禁回显原值。
 */
export function parseSessionId(value: unknown): string {
  if (typeof value !== "string" || !SESSION_ID_PATTERN.test(value)) {
    throw new ActionDockError(INVALID_ARGUMENT, SESSION_ID_RULE, {
      field: "sessionId",
      reason: typeof value === "string" ? "format" : "type",
    });
  }
  return value;
}
