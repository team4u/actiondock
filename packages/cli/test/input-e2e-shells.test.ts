import { whichExecutable } from "../../../scripts/lib/spawn-helper.mjs";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  CLI_BIN_PATH,
  createCliWorkspace,
  ECHO_ACTION_SOURCE,
  type CliWorkspace,
} from "./helpers/temp-workspace";

describe("CLI Action Input Resolution - Shell Pipes and Platforms", () => {
  let ws: CliWorkspace;

  before(() => {
    ws = createCliWorkspace({
      prefix: "ad-cli-input-shells-",
      withHome: true,
      linkNodeModules: true,
      init: { id: "test.input-pkg", name: "Input Pkg" },
      actions: {
        "test.echo": {
          entry: "actions/echo.ts",
          description: "Echo input payload",
          source: ECHO_ACTION_SOURCE,
        },
      },
    });
  });

  after(async () => {
    await ws.cleanup();
  });

  const shellEnv = () => ({ ...process.env, ...(ws.home ? { ACTIONDOCK_HOME: ws.home } : {}) });

  // 15. PowerShell 调用
  it("supports PowerShell pipe invocation when pwsh / powershell is available", () => {
    const pwshBin = whichExecutable("pwsh") || whichExecutable("powershell");
    if (!pwshBin) {
      // If PowerShell is not installed in the environment, test child process piped simulation
      const pipedData = JSON.stringify({ powerShell: true, author: "PowerShellSimulated" });
      const proc = ws.runSubprocess(["run", "test.echo", "--input-file", "-", "--json"], { stdin: pipedData });
      assert.strictEqual(proc.exitCode, 0);
      const res = JSON.parse(proc.stdout.toString());
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.data.received.author, "PowerShellSimulated");
      return;
    }

    const command = `$data = @{ powerShell = $true; author = 'PowerShellUser' }; $data | ConvertTo-Json -Compress | node "${CLI_BIN_PATH}" run test.echo --input-file - --json`;
    const res = spawnSync(pwshBin, ["-NoProfile", "-NonInteractive", "-Command", command], {
      cwd: ws.dir,
      env: shellEnv(),
      encoding: "utf-8",
    });
    assert.strictEqual(res.status, 0);
    const parsed = JSON.parse(res.stdout);
    assert.strictEqual(parsed.ok, true);
    assert.strictEqual(parsed.data.received.author, "PowerShellUser");
  });

  // 16. cmd.exe 调用
  it("supports cmd.exe invocation when cmd is available", () => {
    const cmdBin = whichExecutable("cmd.exe") || whichExecutable("cmd");
    if (!cmdBin || process.platform !== "win32") {
      // If cmd.exe is not available (e.g. on Linux), verify pipe simulation behavior
      const cmdData = JSON.stringify({ cmd: true, author: "CmdSimulated" });
      const proc = ws.runSubprocess(["run", "test.echo", "--input-file", "-", "--json"], { stdin: cmdData });
      assert.strictEqual(proc.exitCode, 0);
      const res = JSON.parse(proc.stdout.toString());
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.data.received.author, "CmdSimulated");
      return;
    }

    const inputPath = join(ws.dir, "cmd-input.json");
    writeFileSync(inputPath, JSON.stringify({ cmd: true, author: "CmdUser" }), "utf-8");
    const cmdCommand = `type "${inputPath}" | node "${CLI_BIN_PATH}" run test.echo --input-file - --json`;
    const res = spawnSync(cmdBin, ["/d", "/s", "/c", `"${cmdCommand}"`], {
      cwd: ws.dir,
      env: shellEnv(),
      encoding: "utf-8",
      windowsVerbatimArguments: true,
    });
    assert.strictEqual(res.status, 0);
    const parsed = JSON.parse(res.stdout);
    assert.strictEqual(parsed.ok, true);
    assert.strictEqual(parsed.data.received.author, "CmdUser");
  });

  // 17. Bash / zsh 调用
  it("supports Bash and zsh pipe and inline JSON invocations", () => {
    const runPipeSimulation = () => {
      const shellData = JSON.stringify({ fromShell: true, simulated: true });
      const proc = ws.runSubprocess(["run", "test.echo", "--input-file", "-", "--json"], { stdin: shellData });
      assert.strictEqual(proc.exitCode, 0);
      const res = JSON.parse(proc.stdout.toString());
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.data.received.fromShell, true);
    };

    if (process.platform === "win32") {
      runPipeSimulation();
      return;
    }

    const shells = (
      [
        ["bash", whichExecutable("bash")],
        ["zsh", whichExecutable("zsh")],
      ] as Array<[string, string | null]>
    ).filter((entry): entry is [string, string] => Boolean(entry[1]));

    if (shells.length === 0) {
      runPipeSimulation();
      return;
    }

    const inputPath = join(ws.dir, "shell-input.json");
    writeFileSync(inputPath, JSON.stringify({ fromShell: true }), "utf-8");

    for (const [label, shellBin] of shells) {
      const inlineCmd = `node "${CLI_BIN_PATH}" run test.echo --input '{"shell":"${label}-inline"}' --json`;
      const inlineRes = spawnSync(shellBin, ["-c", inlineCmd], {
        cwd: ws.dir,
        env: shellEnv(),
        encoding: "utf-8",
      });
      assert.strictEqual(inlineRes.status, 0);
      const parsedInline = JSON.parse(inlineRes.stdout);
      assert.strictEqual(parsedInline.ok, true);
      assert.strictEqual(parsedInline.data.received.shell, `${label}-inline`);

      const pipeCmd = `cat "${inputPath}" | node "${CLI_BIN_PATH}" run test.echo --input-file - --json`;
      const pipeRes = spawnSync(shellBin, ["-c", pipeCmd], {
        cwd: ws.dir,
        env: shellEnv(),
        encoding: "utf-8",
      });
      assert.strictEqual(pipeRes.status, 0);
      const parsedPipe = JSON.parse(pipeRes.stdout);
      assert.strictEqual(parsedPipe.ok, true);
      assert.strictEqual(parsedPipe.data.received.fromShell, true);
    }
  });
});
