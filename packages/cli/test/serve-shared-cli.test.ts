import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  discoverReusableServer,
  LOCAL_SHARED_SERVER_NAME,
  readServerRecord,
  resolveServerLogPath,
  resolveServerRecordPath,
} from "@actiondock/core/server";
const cliPath = resolve(import.meta.dirname, "../bin/ad.js");

function runCli(
  args: string[],
  options: { cwd: string; customHome: string; env?: Record<string, string> }
): Promise<{
  exitCode: number;
  stdout: Buffer;
  stderr: Buffer;
  signalCode: NodeJS.Signals | null;
}> {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: options.cwd,
      env: {
        ...process.env,
        ACTIONDOCK_HOME: options.customHome,
        ...(options.env || {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    const finish = (exitCode: number, signalCode: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      resolveRun({
        exitCode,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
        signalCode,
      });
    };
    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", (err) => {
      stderrChunks.push(Buffer.from(`\n[spawn Error]: ${err.stack || err.message}\n`));
      finish(1, null);
    });
    child.on("close", (code, signal) => {
      finish(code ?? (signal ? 1 : 0), signal);
    });
  });
}

function writeSamplePackage(
  pkgDir: string,
  opts: { id: string; version: string; returnValue: string }
): void {
  mkdirSync(join(pkgDir, "actions"), { recursive: true });
  const rootNodeModules = resolve(import.meta.dirname, "../../../node_modules");
  const nmLink = join(pkgDir, "node_modules");
  if (existsSync(rootNodeModules) && !existsSync(nmLink)) {
    symlinkSync(rootNodeModules, nmLink, "junction");
  }
  writeFileSync(
    join(pkgDir, "actiondock.json"),
    JSON.stringify(
      {
        schemaVersion: 2,
        id: opts.id,
        name: opts.id,
        version: opts.version,
        actions: {
          ping: {
            entry: "actions/ping.mjs",
            description: `Ping action for ${opts.id}`,
            inputSchema: { type: "object", properties: {} },
          },
        },
      },
      null,
      2
    ),
    "utf8"
  );
  writeFileSync(
    join(pkgDir, "actions", "ping.mjs"),
    `export default { id: "ping", async run() { return { value: ${JSON.stringify(opts.returnValue)}, version: ${JSON.stringify(opts.version)} }; } };\n`,
    "utf8"
  );
}

function createCounterStdioMcpServerScript(dir: string): string {
  const scriptPath = join(dir, "counter-stdio-mcp.mjs");
  writeFileSync(
    scriptPath,
    `
import readline from "node:readline";

let callCount = 0;
const serverPid = process.pid;

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion || "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "counter-mcp", version: "1.0.0" },
      },
    });
    return;
  }
  if (msg.method === "notifications/initialized") return;
  if (msg.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          {
            name: "tick",
            description: "Increment and return call counter and server PID",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      },
    });
    return;
  }
  if (msg.method === "tools/call" && msg.params?.name === "tick") {
    callCount += 1;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        structuredContent: { count: callCount, serverPid },
        content: [{ type: "text", text: JSON.stringify({ count: callCount, serverPid }) }],
      },
    });
  }
});
`,
    "utf8"
  );
  return scriptPath;
}

async function waitForSharedAlive(customHome: string, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await discoverReusableServer(LOCAL_SHARED_SERVER_NAME, { customHome });
    if (res.alive) {
      return res.record;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Timed out waiting for local-shared to become alive");
}

describe("Wave 3A CLI: ad serve --shared, -d workspaces, ps/reload/stop/logs, and ad mcp --connect", () => {
  let tempDir: string;
  let fakeHome: string;
  let spawnedProcs: ChildProcess[] = [];

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "actiondock-serve-shared-cli-"));
    fakeHome = join(tempDir, "home");
    mkdirSync(fakeHome, { recursive: true });
    spawnedProcs = [];
  });

  afterEach(async () => {
    // Best-effort graceful stop of any running local-shared in this temp home
    try {
      const rec = await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: fakeHome });
      if (rec) {
        await runCli(["serve", "stop", LOCAL_SHARED_SERVER_NAME], {
          cwd: tempDir,
          customHome: fakeHome,
        });
      }
    } catch {}

    for (const proc of spawnedProcs) {
      if (proc.pid && !proc.killed) {
        try {
          proc.kill("SIGTERM");
        } catch {}
      }
    }
    await new Promise((r) => setTimeout(r, 150));
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("rejects missing or empty explicit -d directories loudly without upward fallback", async () => {
    // Parent directory has a valid package to prove zero upward fallback
    writeSamplePackage(tempDir, { id: "parent.pkg", version: "1.0.0", returnValue: "parent" });

    const missingDir = join(tempDir, "does-not-exist");
    const missingRes = await runCli(["serve", "-d", missingDir, "--port", "0"], {
      cwd: tempDir,
      customHome: fakeHome,
    });
    assert.notEqual(missingRes.exitCode, 0);
    assert.match(missingRes.stderr.toString(), /does not exist|not found/i);

    const emptyChild = join(tempDir, "empty-subdir");
    mkdirSync(emptyChild, { recursive: true });
    const emptyRes = await runCli(["serve", "-d", emptyChild, "--port", "0"], {
      cwd: tempDir,
      customHome: fakeHome,
    });
    assert.notEqual(emptyRes.exitCode, 0);
    assert.match(emptyRes.stderr.toString(), /No ActionDock package found|actiondock\.json/i);
  });

  it("supports ad serve --shared with workspace -d, ps, reload, warm-pool ad run reuse, logs, and stop", async () => {
    const workspaceDir = join(tempDir, "workspace");
    const pkgADir = join(workspaceDir, "pkg-a");
    const pkgBDir = join(workspaceDir, "pkg-b");
    writeSamplePackage(pkgADir, { id: "ws.pkg-a", version: "1.0.0", returnValue: "a-v1" });
    writeSamplePackage(pkgBDir, { id: "ws.pkg-b", version: "1.0.0", returnValue: "b-v1" });

    const counterMcpScript = createCounterStdioMcpServerScript(tempDir);
    const addUpRes = await runCli(
      [
        "upstream",
        "add",
        "counter",
        "--command",
        process.execPath,
        "--args",
        counterMcpScript,
        "--json",
      ],
      { cwd: tempDir, customHome: fakeHome }
    );
    assert.equal(addUpRes.exitCode, 0, addUpRes.stderr.toString());

    const logFilePath = resolveServerLogPath(LOCAL_SHARED_SERVER_NAME, fakeHome);
    const serveProc = spawn(
      process.execPath,
      [
        cliPath,
        "serve",
        "--shared",
        "-d",
        workspaceDir,
        "--log-file",
        logFilePath,
      ],
      {
        cwd: tempDir,
        env: { ...process.env, ACTIONDOCK_HOME: fakeHome },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    spawnedProcs.push(serveProc);

    const record = await waitForSharedAlive(fakeHome);
    assert.equal(record.reusable, true);
    assert.ok(record.token.length >= 32);
    assert.match(record.url, /^http:\/\/127\.0\.0\.1:\d+$/);

    // On Unix, verify 0600 permissions on local-shared.json
    if (process.platform !== "win32") {
      const mode = statSync(resolveServerRecordPath(LOCAL_SHARED_SERVER_NAME, fakeHome)).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    // Verify allowQueryToken is strictly disabled in --shared mode
    const queryTokenRes = await fetch(`${record.url}/api/v2/health?token=${record.token}`, {
      headers: { Connection: "close" },
    });
    assert.equal(queryTokenRes.status, 401);
    await queryTokenRes.arrayBuffer();

    // 1. ad serve ps --json shows alive local-shared without leaking token
    const psRes = await runCli(["serve", "ps", "--json"], { cwd: tempDir, customHome: fakeHome });
    assert.equal(psRes.exitCode, 0, psRes.stderr.toString());
    const psOut = psRes.stdout.toString();
    assert.ok(!psOut.includes(record.token), "ad serve ps must not leak bearer token");
    const psJson = JSON.parse(psOut);
    assert.equal(psJson.servers.length, 1);
    assert.equal(psJson.servers[0].name, "local-shared");
    assert.equal(psJson.servers[0].status, "alive");
    assert.equal(psJson.servers[0].reusable, true);

    // 2. Verify both workspace packages are served via HTTP
    const callA1 = await fetch(`${record.url}/api/v2/actions/ws.pkg-a/ping/run`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${record.token}`,
        "Content-Type": "application/json",
        Connection: "close",
      },
      body: JSON.stringify({ input: {} }),
    });
    assert.equal(callA1.status, 200);
    const callA1Json: any = await callA1.json();
    assert.equal(callA1Json.data.value, "a-v1");

    // 3. Hot reload workspace package via ad serve reload local-shared (same PID & port!)
    writeSamplePackage(pkgADir, { id: "ws.pkg-a", version: "1.1.0", returnValue: "a-v2" });
    const reloadRes = await runCli(["serve", "reload", "local-shared", "--json"], {
      cwd: tempDir,
      customHome: fakeHome,
    });
    assert.equal(reloadRes.exitCode, 0, reloadRes.stderr.toString());
    const reloadJson = JSON.parse(reloadRes.stdout.toString());
    assert.equal(reloadJson.ok, true);
    assert.ok(reloadJson.packages.reloaded.includes("ws.pkg-a"));

    const callA2 = await fetch(`${record.url}/api/v2/actions/ws.pkg-a/ping/run`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${record.token}`,
        "Content-Type": "application/json",
        Connection: "close",
      },
      body: JSON.stringify({ input: {} }),
    });
    assert.equal(callA2.status, 200);
    const callA2Json: any = await callA2.json();
    assert.equal(callA2Json.data.value, "a-v2");
    assert.equal(callA2Json.data.version, "1.1.0");

    // 4. Foreground ad run mcp.counter/tick opportunistically reuses alive local-shared warm pool!
    const run1 = await runCli(["run", "mcp.counter/tick", "--json"], {
      cwd: tempDir,
      customHome: fakeHome,
    });
    assert.equal(run1.exitCode, 0, run1.stderr.toString());
    const run1Data = JSON.parse(run1.stdout.toString()).data;
    assert.equal(run1Data.count, 1);

    const run2 = await runCli(["run", "mcp.counter/tick", "--json"], {
      cwd: tempDir,
      customHome: fakeHome,
    });
    assert.equal(run2.exitCode, 0, run2.stderr.toString());
    const run2Data = JSON.parse(run2.stdout.toString()).data;
    assert.equal(run2Data.count, 2);
    assert.equal(run2Data.serverPid, run1Data.serverPid, "Second ad run must reuse same warm upstream STDIO process in local-shared");

    // 4b. Local package calling ctx.actions.invoke('mcp.counter/tick') also reuses alive local-shared warm pool!
    const callerPkgDir = join(tempDir, "nested-caller");
    mkdirSync(join(callerPkgDir, "actions"), { recursive: true });
    const rootNodeModules = resolve(import.meta.dirname, "../../../node_modules");
    if (existsSync(rootNodeModules)) {
      symlinkSync(rootNodeModules, join(callerPkgDir, "node_modules"), "junction");
    }
    writeFileSync(
      join(callerPkgDir, "actiondock.json"),
      JSON.stringify({
        schemaVersion: 2,
        id: "ws.nested-caller",
        name: "Nested Caller",
        version: "1.0.0",
        actions: {
          invoke_tick: {
            entry: "actions/invoke_tick.mjs",
            uses: ["mcp.counter/tick"],
            inputSchema: { type: "object", properties: {} },
          },
        },
      }),
      "utf8"
    );
    writeFileSync(
      join(callerPkgDir, "actions", "invoke_tick.mjs"),
      `export default { id: "invoke_tick", async run(_input, ctx) { return await ctx.actions.invoke("mcp.counter/tick", {}); } };\n`,
      "utf8"
    );
    const nestedRun = await runCli(["run", "invoke_tick", "--json"], {
      cwd: callerPkgDir,
      customHome: fakeHome,
    });
    assert.equal(nestedRun.exitCode, 0, nestedRun.stderr.toString());
    const nestedData = JSON.parse(nestedRun.stdout.toString()).data;
    assert.equal(nestedData.count, 3);
    assert.equal(nestedData.serverPid, run1Data.serverPid, "Nested ctx.actions.invoke('mcp.*') must reuse alive local-shared warm pool");

    // 4c. Adding a new upstream while local-shared is running notifies local-shared via POST /_control/reload
    const addSecondRes = await runCli(
      [
        "upstream",
        "add",
        "counter2",
        "--command",
        process.execPath,
        "--args",
        counterMcpScript,
        "--json",
      ],
      { cwd: tempDir, customHome: fakeHome }
    );
    assert.equal(addSecondRes.exitCode, 0, addSecondRes.stderr.toString());
    const addSecondJson = JSON.parse(addSecondRes.stdout.toString());
    assert.equal(addSecondJson.reloadedSharedServer, true);

    const callNewUpstream = await fetch(`${record.url}/api/v2/actions/mcp.counter2/tick/run`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${record.token}`,
        "Content-Type": "application/json",
        Connection: "close",
      },
      body: JSON.stringify({ input: {} }),
    });
    assert.equal(callNewUpstream.status, 200);
    const callNewJson: any = await callNewUpstream.json();
    assert.equal(callNewJson.data.count, 1);

    // 5. ad serve logs reads bounded rotating logs
    const logsRes = await runCli(["serve", "logs", "local-shared", "-n", "10", "--json"], {
      cwd: tempDir,
      customHome: fakeHome,
    });
    assert.equal(logsRes.exitCode, 0, logsRes.stderr.toString());
    const logsJson = JSON.parse(logsRes.stdout.toString());
    assert.equal(logsJson.exists, true);
    assert.ok(logsJson.lineCount >= 1);
    assert.match(logsJson.content, /Started ActionDock server|Reload completed/);

    // 6. ad serve stop local-shared drains, removes local-shared.json, and exits cleanly
    const stopRes = await runCli(["serve", "stop", "local-shared", "--json"], {
      cwd: tempDir,
      customHome: fakeHome,
    });
    assert.equal(stopRes.exitCode, 0, stopRes.stderr.toString());
    const stopJson = JSON.parse(stopRes.stdout.toString());
    assert.equal(stopJson.stopped, true);
    assert.equal(existsSync(resolveServerRecordPath(LOCAL_SHARED_SERVER_NAME, fakeHome)), false);
  });

  it("writes foreground ad serve --shared logs strictly to stdout/stderr without creating rotating log files", async () => {
    const serveProc = spawn(
      process.execPath,
      [cliPath, "serve", "--shared"],
      {
        cwd: tempDir,
        env: { ...process.env, ACTIONDOCK_HOME: fakeHome },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    spawnedProcs.push(serveProc);

    let stdout = "";
    serveProc.stdout!.on("data", (d) => {
      stdout += d.toString();
    });

    await waitForSharedAlive(fakeHome);
    assert.match(stdout, /Shared Local Aggregator/);
    assert.equal(existsSync(resolveServerLogPath(LOCAL_SHARED_SERVER_NAME, fakeHome)), false);

    const stopRes = await runCli(["serve", "stop", "local-shared", "--json"], {
      cwd: tempDir,
      customHome: fakeHome,
    });
    assert.equal(stopRes.exitCode, 0, stopRes.stderr.toString());
  });

  it("supports ad mcp --connect local-shared --exposure gateway auto-starting detached shared server and serving 4 gateway meta-tools", async () => {
    // Pre-link a package so auto-started local-shared exposes it
    const pkgDir = join(tempDir, "linked-skill");
    writeSamplePackage(pkgDir, { id: "team.linked-skill", version: "1.0.0", returnValue: "linked-pong" });
    const linkRes = await runCli(["link", pkgDir], { cwd: tempDir, customHome: fakeHome });
    assert.equal(linkRes.exitCode, 0, linkRes.stderr.toString());

    // Start ad mcp --connect local-shared --exposure gateway (local-shared is NOT running yet!)
    const bridgeProc = spawn(
      process.execPath,
      [cliPath, "mcp", "--connect", "local-shared", "--exposure", "gateway"],
      {
        cwd: tempDir,
        env: { ...process.env, ACTIONDOCK_HOME: fakeHome },
        stdio: ["pipe", "pipe", "pipe"],
      }
    );
    spawnedProcs.push(bridgeProc);

    const responses: any[] = [];
    let stdoutBuf = "";
    bridgeProc.stdout!.setEncoding("utf8");
    bridgeProc.stdout!.on("data", (chunk: string) => {
      stdoutBuf += chunk;
      while (true) {
        const nl = stdoutBuf.indexOf("\n");
        if (nl === -1) break;
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line) continue;
        try {
          responses.push(JSON.parse(line));
        } catch {}
      }
    });

    const waitForResponse = async (id: string | number, timeoutMs = 20_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = responses.find((m) => m.id === id);
        if (found) return found;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`Timed out waiting for JSON-RPC response id=${id}`);
    };

    const sendRpc = (msg: Record<string, unknown>) => {
      bridgeProc.stdin!.write(JSON.stringify(msg) + "\n");
    };

    // Wait until local-shared is auto-started and registered
    const record = await waitForSharedAlive(fakeHome, 20_000);
    assert.equal(record.reusable, true);

    // 1. Initialize handshake over STDIO bridge
    sendRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test-ide", version: "1.0.0" },
      },
    });
    const initResp = await waitForResponse(1);
    assert.equal(initResp.error, undefined);
    assert.ok(initResp.result?.serverInfo);

    sendRpc({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });

    // 2. tools/list must expose strictly the 4 gateway meta-tools
    sendRpc({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });
    const listResp = await waitForResponse(2);
    assert.equal(listResp.error, undefined);
    const toolNames = (listResp.result.tools || []).map((t: any) => t.name).sort();
    assert.deepEqual(toolNames, [
      "describe_action",
      "read_playbook",
      "run_action",
      "search_actions",
    ]);

    // 3. Call run_action via gateway to execute linked skill
    sendRpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "run_action",
        arguments: {
          action: "team.linked-skill/ping",
          input: {},
        },
      },
    });
    const callResp = await waitForResponse(3);
    assert.equal(callResp.error, undefined);
    assert.ok(!callResp.result.isError);
    const text = callResp.result.content[0].text;
    assert.ok(text.includes("linked-pong"), `unexpected gateway run_action output: ${text}`);

    // Close bridge stdin -> bridge exits cleanly
    bridgeProc.stdin!.end();
    await new Promise<void>((resolveExit) => {
      bridgeProc.once("exit", () => resolveExit());
      setTimeout(resolveExit, 3000);
    });

    // Verify detached auto-started local-shared wrote bounded rotating log file
    const logPath = resolveServerLogPath(LOCAL_SHARED_SERVER_NAME, fakeHome);
    assert.equal(existsSync(logPath), true);

    // Cleanly stop local-shared via ad serve stop
    const stopRes = await runCli(["serve", "stop", "local-shared", "--json"], {
      cwd: tempDir,
      customHome: fakeHome,
    });
    assert.equal(stopRes.exitCode, 0, stopRes.stderr.toString());
  });
});
