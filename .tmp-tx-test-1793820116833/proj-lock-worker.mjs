
import { acquireProjectLock } from "file:///root/code/action-dock/packages/core/src/project/transactions.ts";
import readline from "node:readline";

const projectDir = process.argv[2];
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
let release = null;

process.stdout.write("READY\n");

rl.on("line", (cmd) => {
  const action = cmd.trim();
  if (action === "START") {
    try {
      release = acquireProjectLock(projectDir);
      process.stdout.write("RESULT:SUCCESS\n");
    } catch (err) {
      process.stdout.write("RESULT:" + (err?.code || "LOCK_FAILED") + "\n");
      process.exit(0);
    }
  } else if (action === "RELEASE") {
    if (release) {
      release();
    }
    process.exit(0);
  }
});
