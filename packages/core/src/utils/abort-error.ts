/**
 * 标准 AbortError 构造工具单一事实源。
 *
 * 该能力不依赖任何 IPC 状态，独立成模块供各分层（包运行时、远端服务、
 * 宿主查询、服务端口、HTTP 路由与 IPC 通道）统一引用，
 * 避免无关层为构造中止错误而反向耦合 IPC 服务模块。
 * ipc/service.ts 出于既有导入路径兼容在此转引再导出。
 */

/**
 * 创建标准 AbortError 异常对象。
 */
export function createAbortError(reason?: unknown): Error {
  const message =
    reason instanceof Error
      ? (reason.message || "The operation was aborted")
      : reason !== undefined
        ? String(reason)
        : "The operation was aborted";
  const err = new Error(message, reason !== undefined ? { cause: reason } : undefined);
  err.name = "AbortError";
  return err;
}
