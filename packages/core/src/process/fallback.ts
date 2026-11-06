import type { ProcessAPI } from "@actiondock/sdk";
import { MemoryProcessDriver } from "./driver";
import { ProcessManager, type ProcessOwner } from "./process-manager";

/**
 * 构造未注入进程接口时的隔离兜底实例（内存驱动，无法派生真实系统进程）。
 *
 * 由进程平台层统一提供该兜底，领域上下文装配函数不得直接实例化平台设施。
 * 生产链路（Runtime / DefaultExecutionService）始终解析
 * options.process ?? platform.process，本兜底仅覆盖无平台注入的
 * 直接装配场景，保证 ctx.process 契约始终可用。
 */
export function createMemoryBackedProcessApi(
  owner: ProcessOwner,
  runId: string,
  signal?: AbortSignal
): ProcessAPI {
  return new ProcessManager({ driver: new MemoryProcessDriver() }).forOwner(
    owner,
    runId,
    signal
  );
}
