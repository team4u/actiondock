import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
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
import { runCliAsync } from "./helpers/run-cli";
import { cleanupSharedFixture, stopChildProcess } from "./helpers/serve-harness";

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

function createFixture(t: TestContext) {
  const tempDir = mkdtempSync(join(tmpdir(), "actiondock-serve-shared-cli-"));
  const fakeHome = join(tempDir, "home");
  const spawnedProcs: ChildProcess[] = [];
  t.after(() => cleanupSharedFixture(tempDir, fakeHome, spawnedProcs));
  mkdirSync(fakeHome, { recursive: true });
  return { tempDir, fakeHome, spawnedProcs };
}

describe("Unified CLI: ad serve (--shared / --mcp-only / -d workspaces / ps/reload/stop/logs) and ad mcp (shared / remote / standalone)", { concurrency: 3 }, () => {
  it("rejects missing or empty explicit -d directories loudly without upward fallback", async (t) => {
    const { tempDir, fakeHome } = createFixture(t);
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

  it("supports ad serve --shared with workspace -d, ps, reload, warm-pool ad run reuse, logs, and stop", async (t) => {
    const { tempDir, fakeHome, spawnedProcs } = createFixture(t);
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

  it("writes foreground ad serve --shared logs strictly to stdout/stderr without creating rotating log files", async (t) => {
    const { tempDir, fakeHome, spawnedProcs } = createFixture(t);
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

  it("supports default ad mcp (no --connect) and concurrent --exposure gateway + --exposure flat sharing the same local-shared instance", async (t) => {
    const { tempDir, fakeHome, spawnedProcs } = createFixture(t);
    // Pre-link a package so auto-started local-shared exposes it
    const pkgDir = join(tempDir, "linked-skill");
    writeSamplePackage(pkgDir, { id: "team.linked-skill", version: "1.0.0", returnValue: "linked-pong" });
    const linkRes = await runCli(["link", pkgDir], { cwd: tempDir, customHome: fakeHome });
    assert.equal(linkRes.exitCode, 0, linkRes.stderr.toString());

    // Create an unlinked project in cwd to prove bare `ad mcp` NEVER guesses from process.cwd()
    const unlinkedCwdPkg = join(tempDir, "cwd-unlinked-pkg");
    writeSamplePackage(unlinkedCwdPkg, { id: "local.cwd-only", version: "1.0.0", returnValue: "cwd-only" });

    const spawnMcpClient = (args: string[], cwd: string) => {
      const proc = spawn(process.execPath, [cliPath, ...args], {
        cwd,
        env: { ...process.env, ACTIONDOCK_HOME: fakeHome },
        stdio: ["pipe", "pipe", "pipe"],
      });
      spawnedProcs.push(proc);

      const responses: any[] = [];
      let stdoutBuf = "";
      let stderrBuf = "";
      proc.stdout!.setEncoding("utf8");
      proc.stderr!.setEncoding("utf8");
      proc.stderr!.on("data", (chunk: string) => {
        stderrBuf += chunk;
      });
      proc.stdout!.on("data", (chunk: string) => {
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

      const sendRpc = (msg: Record<string, unknown>) => {
        proc.stdin!.write(JSON.stringify(msg) + "\n");
      };

      const waitForResponse = async (id: string | number, timeoutMs = 20_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const found = responses.find((m) => m.id === id);
          if (found) return found;
          await new Promise((r) => setTimeout(r, 50));
        }
        throw new Error(`Timed out waiting for JSON-RPC response id=${id}; stderr=${stderrBuf}`);
      };

      const close = async () => {
        proc.stdin!.end();
        await new Promise<void>((resolveExit) => {
          if (proc.exitCode !== null || proc.signalCode !== null) return resolveExit();
          const t = setTimeout(resolveExit, 3000);
          proc.once("exit", () => {
            clearTimeout(t);
            resolveExit();
          });
        });
      };

      return { proc, sendRpc, waitForResponse, close };
    };

    // 1. Start gateway client inside unlinkedCwdPkg (local-shared is NOT running yet!)
    const gatewayClient = spawnMcpClient(["mcp", "--exposure", "gateway"], unlinkedCwdPkg);

    // Wait until local-shared is auto-started and registered
    const record1 = await waitForSharedAlive(fakeHome, 20_000);
    assert.equal(record1.reusable, true);

    gatewayClient.sendRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "ide-gateway", version: "1.0.0" },
      },
    });
    const gwInit = await gatewayClient.waitForResponse(1);
    assert.equal(gwInit.error, undefined);
    assert.ok(gwInit.result?.serverInfo);
    gatewayClient.sendRpc({ jsonrpc: "2.0", method: "notifications/initialized" });

    // Gateway client sees strictly the 4 gateway meta-tools
    gatewayClient.sendRpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const gwList = await gatewayClient.waitForResponse(2);
    assert.equal(gwList.error, undefined);
    assert.deepEqual(
      (gwList.result.tools || []).map((t: any) => t.name).sort(),
      ["describe_action", "read_playbook", "run_action", "search_actions"]
    );

    // 2. Concurrently start flat client AND bare default client inside unlinkedCwdPkg
    const flatClient = spawnMcpClient(["mcp", "--exposure", "flat"], unlinkedCwdPkg);
    const defaultClient = spawnMcpClient(["mcp"], unlinkedCwdPkg);

    for (const [idx, client] of [flatClient, defaultClient].entries()) {
      client.sendRpc({
        jsonrpc: "2.0",
        id: 10 + idx,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: `ide-flat-${idx}`, version: "1.0.0" },
        },
      });
      const initResp = await client.waitForResponse(10 + idx);
      assert.equal(initResp.error, undefined);
      client.sendRpc({ jsonrpc: "2.0", method: "notifications/initialized" });

      client.sendRpc({ jsonrpc: "2.0", id: 20 + idx, method: "tools/list", params: {} });
      const listResp = await client.waitForResponse(20 + idx);
      assert.equal(listResp.error, undefined);
      const names: string[] = (listResp.result.tools || []).map((t: any) => t.name);
      // Must expose linked package from local-shared, NOT unlinked cwd package
      assert.ok(
        names.some((n) => n.includes("ping")),
        `expected flat tool from linked-skill, got: ${JSON.stringify(names)}`
      );
      assert.ok(
        !names.includes("run_action"),
        `flat/default client must not be overwritten by gateway client: ${JSON.stringify(names)}`
      );
      assert.ok(
        !names.some((n) => n.includes("cwd-only")),
        `bare ad mcp must connect to local-shared instead of cwd project`
      );
    }

    // Verify all clients share the exact same local-shared instance (same PID and instanceId)
    const record2 = await waitForSharedAlive(fakeHome, 5_000);
    assert.equal(record2.pid, record1.pid);
    assert.equal(record2.instanceId, record1.instanceId);

    // Execute via gateway AND flat concurrently on the same local-shared server
    gatewayClient.sendRpc({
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
    const gwCall = await gatewayClient.waitForResponse(3);
    assert.equal(gwCall.error, undefined);
    assert.ok(!gwCall.result.isError);
    assert.ok(gwCall.result.content[0].text.includes("linked-pong"));

    flatClient.sendRpc({
      jsonrpc: "2.0",
      id: 30,
      method: "tools/call",
      params: {
        name: "ping",
        arguments: {},
      },
    });
    const flatCall = await flatClient.waitForResponse(30);
    assert.equal(flatCall.error, undefined);
    assert.ok(!flatCall.result.isError);
    assert.ok(flatCall.result.content[0].text.includes("linked-pong"));

    await Promise.all([gatewayClient.close(), flatClient.close(), defaultClient.close()]);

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

  it("supports ad serve --mcp-only (404 on /api/v2/*, /health + /mcp* active) and rejects --mcp-only with --shared or --no-mcp", async (t) => {
    const { tempDir, fakeHome, spawnedProcs } = createFixture(t);
    // 1. Mutual exclusion: --mcp-only + --shared must throw ArgumentError (exit code 2)
    const sharedConflict = await runCliAsync(["serve", "--mcp-only", "--shared"], tempDir, { ACTIONDOCK_HOME: fakeHome });
    assert.equal(sharedConflict.exitCode, 2);
    assert.match(sharedConflict.stderr.toString(), /--mcp-only.*--shared|local-shared/i);

    // 2. Mutual exclusion: --mcp-only + --no-mcp must throw ArgumentError (exit code 2)
    const noMcpConflict = await runCliAsync(["serve", "--mcp-only", "--no-mcp"], tempDir, { ACTIONDOCK_HOME: fakeHome });
    assert.equal(noMcpConflict.exitCode, 2);
    assert.match(noMcpConflict.stderr.toString(), /--mcp-only.*--no-mcp/i);

    // 3. Launch ad serve --mcp-only with workspace packages and a named virtual view
    const workspaceDir = join(tempDir, "mcp-only-ws");
    writeSamplePackage(join(workspaceDir, "alpha"), { id: "team.alpha", version: "1.0.0", returnValue: "alpha-ok" });
    writeSamplePackage(join(workspaceDir, "beta"), { id: "team.beta", version: "1.0.0", returnValue: "beta-ok" });

    const viewsJson = JSON.stringify({
      alphaOnly: {
        token: "view-alpha-token",
        packageAllowlist: ["team.alpha"],
      },
    });

    const serveProc = spawn(
      process.execPath,
      [
        cliPath,
        "serve",
        "--mcp-only",
        "--port",
        "0",
        "--token",
        "root-mcp-token",
        "-d",
        workspaceDir,
        "-P",
        "*",
        "--views",
        viewsJson,
      ],
      {
        cwd: tempDir,
        env: { ...process.env, ACTIONDOCK_HOME: fakeHome },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    spawnedProcs.push(serveProc);

    let banner = "";
    let stderrBuf = "";
    serveProc.stdout!.on("data", (d) => {
      banner += d.toString();
    });
    serveProc.stderr!.on("data", (d) => {
      stderrBuf += d.toString();
    });

    const serverUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
      const deadline = Date.now() + 15_000;
      const poll = setInterval(() => {
        const match = banner.match(/Listening on:\s+(http:\/\/127\.0\.0\.1:\d+)/);
        if (match && banner.includes("Server is ready")) {
          clearInterval(poll);
          resolveUrl(match[1]);
        } else if (Date.now() > deadline) {
          clearInterval(poll);
          rejectUrl(new Error(`Timed out waiting for mcp-only banner; stdout=${banner}; stderr=${stderrBuf}`));
        }
      }, 50);
    });

    // Verify banner displays MCP Only, /health, /mcp, /mcp/flat, /mcp/gateway
    assert.match(banner, /MCP Only/);
    assert.match(banner, /\/health/);
    assert.match(banner, /\/mcp\/flat/);
    assert.match(banner, /\/mcp\/gateway/);

    // /health works (200), while /api/v2/health and /api/v2/info return 404
    const healthRes = await fetch(`${serverUrl}/health`, {
      headers: { Authorization: "Bearer root-mcp-token", Connection: "close" },
    });
    assert.equal(healthRes.status, 200);
    await healthRes.arrayBuffer();

    for (const restPath of ["/api/v2/health", "/api/v2/info", "/api/v2/actions"]) {
      const res = await fetch(`${serverUrl}${restPath}`, {
        headers: { Authorization: "Bearer root-mcp-token", Connection: "close" },
      });
      assert.equal(res.status, 404, `mcp-only mode must return 404 on ${restPath}`);
      await res.arrayBuffer();
    }

    // 4. Bridge to ad serve --mcp-only via `ad mcp -s <url> -t <token> --exposure gateway`
    const runBridgeRpc = async (
      mcpArgs: string[],
      requests: Array<Record<string, unknown>>
    ): Promise<any[]> => {
      const proc = spawn(process.execPath, [cliPath, ...mcpArgs], {
        cwd: tempDir,
        env: { ...process.env, ACTIONDOCK_HOME: fakeHome },
        stdio: ["pipe", "pipe", "pipe"],
      });
      spawnedProcs.push(proc);

      const responses: any[] = [];
      let buf = "";
      let errOut = "";
      proc.stdout!.setEncoding("utf8");
      proc.stderr!.setEncoding("utf8");
      proc.stderr!.on("data", (c: string) => {
        errOut += c;
      });
      proc.stdout!.on("data", (c: string) => {
        buf += c;
        while (true) {
          const nl = buf.indexOf("\n");
          if (nl === -1) break;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          try {
            responses.push(JSON.parse(line));
          } catch {}
        }
      });

      const waitId = async (id: number) => {
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          const hit = responses.find((m) => m.id === id);
          if (hit) return hit;
          await new Promise((r) => setTimeout(r, 40));
        }
        throw new Error(`Timeout waiting for response id=${id}; stderr=${errOut}`);
      };

      const out: any[] = [];
      for (const req of requests) {
        proc.stdin!.write(JSON.stringify(req) + "\n");
        if (typeof req.id === "number") {
          out.push(await waitId(req.id));
        }
      }

      proc.stdin!.end();
      await new Promise<void>((resolveExit) => {
        if (proc.exitCode !== null || proc.signalCode !== null) return resolveExit();
        const t = setTimeout(resolveExit, 3000);
        proc.once("exit", () => {
          clearTimeout(t);
          resolveExit();
        });
      });
      return out;
    };

    const gwResps = await runBridgeRpc(
      ["mcp", "-s", serverUrl, "-t", "root-mcp-token", "--exposure", "gateway"],
      [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "remote-gw", version: "1.0.0" },
          },
        },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      ]
    );
    assert.equal(gwResps[0].error, undefined);
    assert.deepEqual(
      (gwResps[1].result.tools || []).map((t: any) => t.name).sort(),
      ["describe_action", "read_playbook", "run_action", "search_actions"]
    );

    // 5. Configure a profile pointing to virtual view `/views/alphaOnly` and connect via `ad mcp -p alpha-view`
    const addProfileRes = await runCli(
      [
        "profile",
        "add",
        "alpha-view",
        "--server",
        `${serverUrl}/views/alphaOnly`,
        "--token",
        "view-alpha-token",
      ],
      { cwd: tempDir, customHome: fakeHome }
    );
    assert.equal(addProfileRes.exitCode, 0, addProfileRes.stderr.toString());

    const viewResps = await runBridgeRpc(
      ["mcp", "-p", "alpha-view"],
      [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "remote-view", version: "1.0.0" },
          },
        },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "ping", arguments: {} },
        },
      ]
    );
    assert.equal(viewResps[0].error, undefined);
    const viewTools = viewResps[1].result.tools || [];
    assert.equal(viewTools.length, 1, `alphaOnly view should expose only 1 tool, got: ${JSON.stringify(viewTools)}`);
    assert.equal(viewResps[2].error, undefined);
    assert.ok(viewResps[2].result.content[0].text.includes("alpha-ok"));

    // Confirm no local-shared server was ever started during remote bridge tests
    assert.equal(await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: fakeHome }), undefined);
    await stopChildProcess(serveProc);
  });

  it("enforces strict flag conflict errors and rejects removed --connect / mcp serve loudly", async (t) => {
    const { tempDir, fakeHome } = createFixture(t);
    const conflictCases: Array<{ args: string[]; pattern: RegExp }> = [
      // Removed flags / subcommands
      { args: ["mcp", "--connect", "local-shared"], pattern: /unknown option.*--connect/i },
      { args: ["mcp", "serve"], pattern: /too many arguments/i },
      // Remote target combined with local standalone flags or --data-dir
      { args: ["mcp", "-p", "prod", "-d", tempDir], pattern: /Conflicting options/i },
      { args: ["mcp", "-s", "http://127.0.0.1:5177", "-P", "team.alpha"], pattern: /Conflicting options/i },
      { args: ["mcp", "-s", "http://127.0.0.1:5177", "--all"], pattern: /Conflicting options/i },
      { args: ["mcp", "-p", "prod", "--standalone"], pattern: /Conflicting options/i },
      { args: ["mcp", "-s", "http://127.0.0.1:5177", "--data-dir", join(tempDir, "d")], pattern: /Conflicting options.*--data-dir/i },
      // Local standalone combined with remote transport flags
      { args: ["mcp", "-d", tempDir, "-t", "secret"], pattern: /Conflicting options/i },
      { args: ["mcp", "--standalone", "-k"], pattern: /Conflicting options/i },
      { args: ["mcp", "--all", "--allow-insecure-http"], pattern: /Conflicting options/i },
      // Remote transport flags without -p/-s
      { args: ["mcp", "-t", "secret"], pattern: /require -p\/--profile or -s\/--server/i },
    ];

    for (const tc of conflictCases) {
      const res = await runCliAsync(tc.args, tempDir, { ACTIONDOCK_HOME: fakeHome });
      assert.equal(
        res.exitCode,
        2,
        `Expected exitCode 2 for 'ad ${tc.args.join(" ")}', got ${res.exitCode}; stderr=${res.stderr.toString()}`
      );
      assert.match(
        res.stderr.toString(),
        tc.pattern,
        `Unexpected stderr for 'ad ${tc.args.join(" ")}': ${res.stderr.toString()}`
      );
    }
  });

  it("runs ad mcp --standalone and ad mcp -d . as isolated STDIO without touching local-shared", async (t) => {
    const { tempDir, fakeHome, spawnedProcs } = createFixture(t);
    const pkgDir = join(tempDir, "standalone-pkg");
    writeSamplePackage(pkgDir, { id: "team.standalone", version: "1.0.0", returnValue: "isolated-ok" });

    for (const args of [["mcp", "--standalone"], ["mcp", "-d", "."]]) {
      const proc = spawn(process.execPath, [cliPath, ...args], {
        cwd: pkgDir,
        env: { ...process.env, ACTIONDOCK_HOME: fakeHome },
        stdio: ["pipe", "pipe", "pipe"],
      });
      spawnedProcs.push(proc);

      const responses: any[] = [];
      let buf = "";
      let errOut = "";
      proc.stdout!.setEncoding("utf8");
      proc.stderr!.setEncoding("utf8");
      proc.stderr!.on("data", (c: string) => {
        errOut += c;
      });
      proc.stdout!.on("data", (c: string) => {
        buf += c;
        while (true) {
          const nl = buf.indexOf("\n");
          if (nl === -1) break;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          try {
            responses.push(JSON.parse(line));
          } catch {}
        }
      });

      const waitId = async (id: number) => {
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          const hit = responses.find((m) => m.id === id);
          if (hit) return hit;
          await new Promise((r) => setTimeout(r, 40));
        }
        throw new Error(`Timeout waiting for id=${id} (${args.join(" ")}); stderr=${errOut}`);
      };

      proc.stdin!.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "standalone-test", version: "1.0.0" },
          },
        }) + "\n"
      );
      const initResp = await waitId(1);
      assert.equal(initResp.error, undefined);
      proc.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

      proc.stdin!.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "ping", arguments: {} },
        }) + "\n"
      );
      const callResp = await waitId(2);
      assert.equal(callResp.error, undefined);
      assert.ok(callResp.result.content[0].text.includes("isolated-ok"));

      proc.stdin!.end();
      await new Promise<void>((resolveExit) => {
        if (proc.exitCode !== null || proc.signalCode !== null) return resolveExit();
        const t = setTimeout(resolveExit, 5000);
        proc.once("exit", () => {
          clearTimeout(t);
          resolveExit();
        });
      });

      // Isolated STDIO must NEVER touch or start local-shared
      assert.equal(await readServerRecord(LOCAL_SHARED_SERVER_NAME, { customHome: fakeHome }), undefined);
    }
  });
});
