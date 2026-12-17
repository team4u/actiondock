import { decodeText, defineAction, encodeText } from "@actiondock/sdk";

/**
 * 续用会话：宿主已验明并注入当前会话引用，这里只向原进程写入一行并读取它的回复。
 * 回复形如「计数 pid 原文」，计数保存在进程内存中，可证明两次调用落在同一进程。
 */
export default defineAction({
  id: "use",
  async run(input: { line: string; cursor: string }, ctx) {
    const session = ctx.runtime?.session;
    if (!session) {
      throw new Error("Session reference was not provided for a use action");
    }
    await ctx.process.write(session.processId, {
      requestId: `write-${ctx.run.id}`,
      data: encodeText(`${input.line}\n`),
    });

    const deadline = Date.now() + 5000;
    let cursor = input.cursor;
    let text = "";
    while (Date.now() < deadline) {
      const res = await ctx.process.read(session.processId, {
        cursor,
        maxBytes: 4096,
        waitMs: 1000,
        onGap: "error",
      });
      cursor = res.nextCursor;
      text += decodeText(res.chunks);
      const lines = text.split("\n");
      if (lines.length > 1) {
        const [count, pid, ...echo] = lines[lines.length - 2].split(" ");
        return { count: Number(count), pid: Number(pid), echo: echo.join(" "), cursor };
      }
      if (res.eof) {
        throw new Error("Session process has exited");
      }
    }
    throw new Error("Session process did not reply in time");
  },
});
