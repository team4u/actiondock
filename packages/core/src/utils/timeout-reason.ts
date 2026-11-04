import { ACTION_TIMEOUT } from "../errors";

/**
 * 超时归因单一谓词：基于错误码（code / details.code）判定中止原因是否为动作超时。
 *
 * 供宿主分发层与执行引擎共同消费，消除基于消息字符串匹配的分歧实现。
 */
export function isActionTimeoutReason(reason: unknown): boolean {
  if (!reason) return false;
  if (typeof reason === "string") {
    return reason.includes("exceeded timeout");
  }
  const code = (reason as any)?.code;
  if (code === ACTION_TIMEOUT) return true;
  if ((reason as any)?.details?.code === ACTION_TIMEOUT) return true;
  return false;
}
