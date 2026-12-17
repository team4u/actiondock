import { join } from "node:path";
import { defineAction } from "@actiondock/sdk";

/**
 * 创建会话：启动一个可安全回收的计数进程并为它取得租约，leaseId 作为业务会话标识返回。
 * 首次读取游标一并返回，后续 use 从该游标继续读取进程输出。
 */
export default defineAction({
  id: "open",
  async run(_input: unknown, ctx) {
    if (!ctx.runtime) {
      throw new Error("Session leases are not available in this host");
    }
    const started = await ctx.process.start({
      requestId: `open-${ctx.run.id}`,
      spec: {
        executable: process.execPath,
        args: [join(import.meta.dirname, "counter-process.mjs")],
        env: { inherit: "none" },
        io: { mode: "pipe" },
      },
      limits: { idleMs: 60_000, lifetimeMs: 5 * 60_000 },
    });
    let lease;
    try {
      lease = await ctx.runtime.acquireLease({ processId: started.process.id, ttl: "3m" });
    } catch (err) {
      // 未取得租约的进程由本调用负责补偿关闭，不留下无主资源
      await ctx.process
        .stop(started.process.id, { requestId: `open-stop-${ctx.run.id}`, graceMs: 1000 })
        .catch(() => undefined);
      throw err;
    }
    return {
      sessionId: lease.leaseId,
      processId: started.process.id,
      cursor: started.initialCursor,
      expiresAt: lease.expiresAt,
    };
  },
});
