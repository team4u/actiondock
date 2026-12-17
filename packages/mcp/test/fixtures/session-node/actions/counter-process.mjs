// 会话验收用的受管进程：按行回显自增计数与自身 pid，证明跨调用复用同一进程及其内存状态。
// 不访问网络；stdin 关闭、收到 quit 或超过十分钟看门狗都自行退出，保证可安全回收。
import readline from "node:readline";

let count = 0;
const pid = process.pid;
setTimeout(() => process.exit(0), 10 * 60 * 1000);

const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line) => {
  if (line === "quit") {
    process.exit(0);
  }
  count += 1;
  process.stdout.write(`${count} ${pid} ${line}\n`);
});
lines.on("close", () => process.exit(0));
