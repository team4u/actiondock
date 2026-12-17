import { defineAction } from "@actiondock/sdk";

/** 关闭会话：释放当前会话的租约，宿主负责停止进程；重复关闭只清理一次。 */
export default defineAction({
  id: "close",
  async run(_input: unknown, ctx) {
    const runtime = ctx.runtime;
    if (!runtime?.session) {
      throw new Error("Session reference was not provided for a close action");
    }
    const result = await runtime.releaseLease({ leaseId: runtime.session.leaseId });
    return { released: result.released, reason: result.reason };
  },
});
