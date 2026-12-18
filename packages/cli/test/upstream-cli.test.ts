import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  getUpstreamSnapshotPath,
  getUpstreamsConfigPath,
  loadUpstreamsConfig,
} from "@actiondock/core/upstream";
import { createStorage, resolveDatabasePath } from "@actiondock/core/package";
import { listServerRecords, resolveServerRecordPath, LOCAL_SHARED_SERVER_NAME } from "@actiondock/core/server";
import { runCliAsync } from "./helpers/run-cli";
import { runCommandSync } from "../../../scripts/lib/spawn-helper.mjs";

const cliPath = resolve(import.meta.dirname, "../bin/ad.js");

function runCliSubprocess(
  args: string[],
  options: { cwd: string; customHome: string; env?: Record<string, string> }
) {
  return runCommandSync([process.execPath, cliPath, ...args], {
    cwd: options.cwd,
    env: {
      ...process.env,
      ACTIONDOCK_HOME: options.customHome,
      ...(options.env || {}),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
}

function runCli(args: string[], options: { cwd: string; customHome: string; env?: Record<string, string> }) {
  return runCliAsync(args, options.cwd, { ACTIONDOCK_HOME: options.customHome, ...options.env });
}

/**
 * 创建一个轻量的真实 STDIO MCP Server 脚本（遵循 JSON-RPC 2.0 换行分隔帧）。
 * 通过环境变量 `FAKE_MCP_MODE` 控制工具列表版本（v1 / v2），以便测试 `ad upstream sync` 差异输出。
 */
function createFakeStdioMcpServerScript(dir: string): string {
  const scriptPath = join(dir, "fake-stdio-mcp.mjs");
  writeFileSync(
    scriptPath,
    `
import readline from "node:readline";

const mode = process.env.FAKE_MCP_MODE || "v1";
const expectedSecret = process.env.MY_API_KEY || "";

const toolsV1 = [
  {
    name: "echoText",
    description: "Echo input text back with optional secret verification",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Text to echo" },
      },
      required: ["text"],
    },
  },
  {
    name: "deleteRepo",
    description: "Dangerous delete operation",
    inputSchema: { type: "object", properties: { name: { type: "string" } } },
  },
];

const toolsV2 = [
  {
    name: "echoText",
    description: "Echo input text back (v2 updated description)",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Updated text field" },
      },
      required: ["text"],
    },
  },
  {
    name: "createPR",
    description: "Create a pull request",
    inputSchema: {
      type: "object",
      properties: { title: { type: "string" } },
      required: ["title"],
    },
  },
];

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
        serverInfo: { name: "fake-stdio-mcp", version: mode === "v2" ? "2.0.0" : "1.0.0" },
      },
    });
    return;
  }

  if (msg.method === "notifications/initialized") {
    return;
  }

  if (msg.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { tools: mode === "v2" ? toolsV2 : toolsV1 },
    });
    return;
  }

  if (msg.method === "tools/call") {
    const name = msg.params?.name;
    const args = msg.params?.arguments || {};
    if (name === "echoText") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          structuredContent: {
            echoed: String(args.text || ""),
            hasSecret: expectedSecret === "super-secret-token-123",
            pid: process.pid,
          },
          content: [{ type: "text", text: String(args.text || "") }],
        },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        isError: true,
        content: [{ type: "text", text: "Unknown tool: " + String(name) }],
      },
    });
    return;
  }

  if (msg.id !== undefined) {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: "Method not found: " + String(msg.method) },
    });
  }
});
`,
    "utf8"
  );
  return scriptPath;
}

describe("Wave 3A CLI: ad upstream lifecycle, offline mcp.* commands, and zero-daemon ad run", () => {
  let tempDir: string;
  let fakeHome: string;
  let fakeMcpScript: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "actiondock-upstream-cli-"));
    fakeHome = join(tempDir, "home");
    mkdirSync(fakeHome, { recursive: true });
    fakeMcpScript = createFakeStdioMcpServerScript(tempDir);
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("supports ad upstream add/list/sync/remove, offline list/describe/info/config -P mcp.<name>, and keeps upstreams.json declarative", async () => {
    // 1. Register STDIO upstream with --deny-tool, --secret-env, and immediate sync
    const addRes = await runCli(
      [
        "upstream",
        "add",
        "demo",
        "--command",
        process.execPath,
        "--args",
        fakeMcpScript,
        "--env",
        "FAKE_MCP_MODE=v1",
        "--secret-env",
        "MY_API_KEY=DEMO_API_KEY",
        "--deny-tool",
        "delete_repo",
        "--allow-bridge",
        "progress",
        "--timeout",
        "15s",
        "--idle-timeout",
        "5m",
        "--json",
      ],
      { cwd: tempDir, customHome: fakeHome }
    );
    assert.equal(addRes.exitCode, 0, addRes.stderr.toString());
    const addJson = JSON.parse(addRes.stdout.toString());
    assert.equal(addJson.ok, true);
    assert.equal(addJson.name, "demo");
    assert.equal(addJson.packageId, "mcp.demo");
    assert.equal(addJson.transport, "stdio");
    assert.equal(addJson.sync.synced, true);
    assert.equal(addJson.sync.toolCount, 1); // deleteRepo filtered out by --deny-tool delete_repo

    // Verify upstreams.json is pure declarative (no syncedAt / snapshotDigest / tools)
    const upstreamsRaw = JSON.parse(readFileSync(getUpstreamsConfigPath(fakeHome), "utf8"));
    assert.equal(upstreamsRaw.version, "1");
    assert.ok(upstreamsRaw.mcpServers.demo);
    assert.equal(upstreamsRaw.mcpServers.demo.syncedAt, undefined);
    assert.equal(upstreamsRaw.mcpServers.demo.snapshotDigest, undefined);
    assert.equal(upstreamsRaw.mcpServers.demo.tools, undefined);
    assert.deepEqual(upstreamsRaw.mcpServers.demo.secretEnv, { MY_API_KEY: "DEMO_API_KEY" });
    assert.ok(existsSync(getUpstreamSnapshotPath("demo", fakeHome)));

    // 2. HTTP INSECURE_TRANSPORT guard on non-loopback plaintext HTTP without --allow-insecure-http
    const insecureRes = await runCli(
      ["upstream", "add", "bad-http", "--url", "http://api.example.com/mcp", "--no-sync"],
      { cwd: tempDir, customHome: fakeHome }
    );
    assert.notEqual(insecureRes.exitCode, 0);
    assert.match(insecureRes.stderr.toString(), /INSECURE_TRANSPORT|plaintext HTTP/i);

    // HTTP with --allow-insecure-http and --no-sync succeeds without network
    const httpAddRes = await runCli(
      [
        "upstream",
        "add",
        "remote-http",
        "--url",
        "http://api.example.com/mcp",
        "--header",
        "X-Client=actiondock",
        "--secret-header",
        "Authorization=REMOTE_AUTH",
        "--allow-insecure-http",
        "--no-sync",
        "--json",
      ],
      { cwd: tempDir, customHome: fakeHome }
    );
    assert.equal(httpAddRes.exitCode, 0, httpAddRes.stderr.toString());
    const httpAddJson = JSON.parse(httpAddRes.stdout.toString());
    assert.equal(httpAddJson.sync.synced, false);

    // 3. Offline ad upstream list & list <name>
    const listAllRes = await runCli(["upstream", "list", "--json"], {
      cwd: tempDir,
      customHome: fakeHome,
    });
    assert.equal(listAllRes.exitCode, 0, listAllRes.stderr.toString());
    const listAllJson = JSON.parse(listAllRes.stdout.toString());
    assert.equal(listAllJson.upstreams.length, 2);

    const listOneRes = await runCli(["upstream", "list", "demo", "--json"], {
      cwd: tempDir,
      customHome: fakeHome,
    });
    assert.equal(listOneRes.exitCode, 0, listOneRes.stderr.toString());
    const listOneJson = JSON.parse(listOneRes.stdout.toString());
    assert.equal(listOneJson.packageId, "mcp.demo");
    assert.equal(listOneJson.snapshot.status, "synced");
    assert.equal(listOneJson.snapshot.toolCount, 1);
    assert.equal(listOneJson.snapshot.tools[0].actionId, "echo_text");
    assert.equal(listOneJson.snapshot.tools[0].originalToolName, "echoText");

    // 4. Offline ad list, ad describe mcp.demo/echo_text, ad info -P mcp.demo
    const adListRes = await runCli(["list", "--json"], { cwd: tempDir, customHome: fakeHome });
    assert.equal(adListRes.exitCode, 0, adListRes.stderr.toString());
    const adListJson = JSON.parse(adListRes.stdout.toString());
    assert.ok(adListJson.items.some((i: any) => i.id === "mcp.demo/echo_text"));

    const adListPkgRes = await runCli(["list", "-P", "mcp.demo", "--json"], {
      cwd: tempDir,
      customHome: fakeHome,
    });
    assert.equal(adListPkgRes.exitCode, 0, adListPkgRes.stderr.toString());
    const adListPkgJson = JSON.parse(adListPkgRes.stdout.toString());
    assert.equal(adListPkgJson.items.length, 1);
    assert.equal(adListPkgJson.items[0].id, "echo_text");

    const describeRes = await runCli(["describe", "mcp.demo/echo_text", "--json"], {
      cwd: tempDir,
      customHome: fakeHome,
    });
    assert.equal(describeRes.exitCode, 0, describeRes.stderr.toString());
    const describeJson = JSON.parse(describeRes.stdout.toString());
    assert.equal(describeJson.id, "echo_text");
    assert.ok(describeJson.inputSchema?.properties?.text);

    const infoPkgRes = await runCli(["info", "-P", "mcp.demo", "--json"], {
      cwd: tempDir,
      customHome: fakeHome,
    });
    assert.equal(infoPkgRes.exitCode, 0, infoPkgRes.stderr.toString());
    const infoPkgJson = JSON.parse(infoPkgRes.stdout.toString());
    assert.equal(infoPkgJson.id, "mcp.demo");
    assert.ok(infoPkgJson.config.DEMO_API_KEY?.secret === true);

    // 5. Offline ad config set / get / list -P mcp.demo (encrypted & redacted)
    const setCfgRes = await runCli(
      ["config", "set", "DEMO_API_KEY", "super-secret-token-123", "-P", "mcp.demo"],
      { cwd: tempDir, customHome: fakeHome }
    );
    assert.equal(setCfgRes.exitCode, 0, setCfgRes.stderr.toString());

    const getCfgRes = await runCli(["config", "get", "DEMO_API_KEY", "-P", "mcp.demo", "--json"], {
      cwd: tempDir,
      customHome: fakeHome,
    });
    assert.equal(getCfgRes.exitCode, 0, getCfgRes.stderr.toString());
    const getCfgJson = JSON.parse(getCfgRes.stdout.toString());
    assert.equal(getCfgJson.configured, true);
    assert.equal(getCfgJson.secret, true);
    assert.equal(getCfgJson.source, "package");
    assert.equal(getCfgJson.value, undefined); // Top-level secret redacted

    const listCfgRes = await runCli(["config", "list", "-P", "mcp.demo", "--json"], {
      cwd: tempDir,
      customHome: fakeHome,
    });
    assert.equal(listCfgRes.exitCode, 0, listCfgRes.stderr.toString());
    const listCfgJson = JSON.parse(listCfgRes.stdout.toString());
    const demoKeyItem = listCfgJson.find((c: any) => c.key === "DEMO_API_KEY");
    assert.ok(demoKeyItem);
    assert.equal(demoKeyItem.secret, true);
    assert.equal(demoKeyItem.configured, true);
    assert.equal(demoKeyItem.value, undefined);

    // 6. Foreground ad run mcp.demo/echo_text — verifies decrypted secret injection & ZERO daemon spawned!
    const runRes = runCliSubprocess(
      ["run", "mcp.demo/echo_text", "--input", '{"text":"hello-upstream"}', "--json"],
      { cwd: tempDir, customHome: fakeHome }
    );
    assert.equal(runRes.exitCode, 0, runRes.stderr.toString());
    const runJson = JSON.parse(runRes.stdout.toString());
    assert.equal(runJson.ok, true);
    assert.equal(runJson.data.echoed, "hello-upstream");
    assert.equal(runJson.data.hasSecret, true);

    // Zero-daemon guarantee: no local-shared.json created by foreground ad run
    assert.equal(existsSync(resolveServerRecordPath(LOCAL_SHARED_SERVER_NAME, fakeHome)), false);
    assert.deepEqual(await listServerRecords({ customHome: fakeHome }), []);

    // 7. ad upstream sync demo with updated tool catalog (v2) prints diff
    // Update env to v2 in upstreams.json
    const cfg = loadUpstreamsConfig(fakeHome);
    (cfg.mcpServers.demo as any).env = { FAKE_MCP_MODE: "v2" };
    writeFileSync(getUpstreamsConfigPath(fakeHome), JSON.stringify(cfg, null, 2) + "\n", "utf8");

    const syncRes = await runCli(["upstream", "sync", "demo", "--json"], {
      cwd: tempDir,
      customHome: fakeHome,
    });
    assert.equal(syncRes.exitCode, 0, syncRes.stderr.toString());
    const syncJson = JSON.parse(syncRes.stdout.toString());
    assert.equal(syncJson.ok, true);
    assert.equal(syncJson.results[0].toolCount, 2);
    assert.deepEqual(syncJson.results[0].diff.added, ["create_pr"]);
    assert.deepEqual(syncJson.results[0].diff.changed, ["echo_text"]);

    // 8. ad upstream remove demo cleans up upstreams.json, snapshot, and encrypted DB entries
    const removeRes = await runCli(["upstream", "remove", "demo", "--json"], {
      cwd: tempDir,
      customHome: fakeHome,
    });
    assert.equal(removeRes.exitCode, 0, removeRes.stderr.toString());
    const removeJson = JSON.parse(removeRes.stdout.toString());
    assert.equal(removeJson.removed, true);
    assert.equal(removeJson.snapshotDeleted, true);
    assert.equal(removeJson.deletedConfigCount, 1);

    assert.equal(existsSync(getUpstreamSnapshotPath("demo", fakeHome)), false);
    assert.equal(loadUpstreamsConfig(fakeHome).mcpServers.demo, undefined);

    const dbPath = resolveDatabasePath("mcp.demo", { customHome: fakeHome });
    if (existsSync(dbPath)) {
      const storage = createStorage("mcp.demo", { customHome: fakeHome, recoverOrphans: false });
      try {
        assert.deepEqual(storage.listConfig(), {});
      } finally {
        await storage.close();
      }
    }
  });

  it("supports ad upstream import --dry-run and real secret migration into encrypted SQLite DB", async () => {
    const importFile = join(tempDir, "claude_desktop_config.json");
    const secretVal = "ghp_secretTokenValueForImportTest999";
    writeFileSync(
      importFile,
      JSON.stringify(
        {
          mcpServers: {
            GitHub: {
              url: "https://api.githubcopilot.com/mcp/",
              headers: {
                "X-Client": "claude",
                Authorization: `Bearer ${secretVal}`,
              },
            },
            localTool: {
              command: process.execPath,
              args: [fakeMcpScript],
              env: {
                NODE_ENV: "production",
                MY_API_KEY: "super-secret-token-123",
              },
            },
          },
        },
        null,
        2
      ),
      "utf8"
    );

    // 1. --dry-run makes zero disk/DB writes and never leaks plaintext secret
    const dryRes = await runCli(["upstream", "import", importFile, "--dry-run", "--json"], {
      cwd: tempDir,
      customHome: fakeHome,
    });
    assert.equal(dryRes.exitCode, 0, dryRes.stderr.toString());
    const dryOut = dryRes.stdout.toString();
    assert.ok(!dryOut.includes(secretVal), "dry-run JSON must not expose plaintext secret");
    assert.ok(!dryOut.includes("super-secret-token-123"), "dry-run JSON must not expose plaintext env secret");
    const dryJson = JSON.parse(dryOut);
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.items.length, 2);
    assert.equal(existsSync(getUpstreamsConfigPath(fakeHome)), false);

    // 2. Real import with --no-sync writes declarative upstreams.json and encrypts secrets into runtime.db
    const importRes = await runCli(["upstream", "import", importFile, "--no-sync", "--json"], {
      cwd: tempDir,
      customHome: fakeHome,
    });
    assert.equal(importRes.exitCode, 0, importRes.stderr.toString());
    const importJson = JSON.parse(importRes.stdout.toString());
    assert.equal(importJson.dryRun, false);
    assert.equal(importJson.migratedSecretsCount, 2);

    const upstreamsText = readFileSync(getUpstreamsConfigPath(fakeHome), "utf8");
    assert.ok(!upstreamsText.includes(secretVal), "upstreams.json must not contain plaintext header secret");
    assert.ok(!upstreamsText.includes("super-secret-token-123"), "upstreams.json must not contain plaintext env secret");

    // Verify encrypted DB stores decrypted secret cleanly
    const ghStorage = createStorage("mcp.github", { customHome: fakeHome, recoverOrphans: false });
    try {
      assert.equal(ghStorage.getConfig("AUTHORIZATION"), `Bearer ${secretVal}`);
    } finally {
      await ghStorage.close();
    }

    // 3. Re-import without --overwrite skips existing; with --overwrite updates
    const skipRes = await runCli(["upstream", "import", importFile, "--no-sync", "--json"], {
      cwd: tempDir,
      customHome: fakeHome,
    });
    assert.equal(skipRes.exitCode, 0, skipRes.stderr.toString());
    const skipJson = JSON.parse(skipRes.stdout.toString());
    assert.equal(skipJson.appliedUpstreams.length, 0);
    assert.equal(skipJson.skippedUpstreams.length, 2);

    const overwriteRes = await runCli(
      ["upstream", "import", importFile, "--no-sync", "--overwrite", "--json"],
      { cwd: tempDir, customHome: fakeHome }
    );
    assert.equal(overwriteRes.exitCode, 0, overwriteRes.stderr.toString());
    const overwriteJson = JSON.parse(overwriteRes.stdout.toString());
    assert.equal(overwriteJson.appliedUpstreams.length, 2);
  });

  it("allows local package action to call ctx.actions.invoke('mcp.*') in-process via ad run without spawning any daemon", async () => {
    const addRes = await runCli(
      [
        "upstream",
        "add",
        "echo-up",
        "--command",
        process.execPath,
        "--args",
        fakeMcpScript,
        "--env",
        "FAKE_MCP_MODE=v1",
        "--json",
      ],
      { cwd: tempDir, customHome: fakeHome }
    );
    assert.equal(addRes.exitCode, 0, addRes.stderr.toString());

    const pkgDir = join(tempDir, "caller-pkg");
    mkdirSync(join(pkgDir, "actions"), { recursive: true });
    const rootNodeModules = resolve(import.meta.dirname, "../../../node_modules");
    if (existsSync(rootNodeModules)) {
      symlinkSync(rootNodeModules, join(pkgDir, "node_modules"), "junction");
    }

    writeFileSync(
      join(pkgDir, "actiondock.json"),
      JSON.stringify(
        {
          schemaVersion: 2,
          id: "test.caller-pkg",
          name: "Caller Package",
          version: "1.0.0",
          actions: {
            "call-upstream": {
              entry: "actions/call-upstream.ts",
              description: "Calls mcp.echo-up/echo_text",
              uses: ["mcp.echo-up/echo_text"],
              inputSchema: {
                type: "object",
                properties: { msg: { type: "string" } },
                required: ["msg"],
              },
            },
          },
        },
        null,
        2
      ),
      "utf8"
    );
    writeFileSync(
      join(pkgDir, "actions", "call-upstream.ts"),
      `
import { defineAction } from "@actiondock/sdk";
export default defineAction({
  id: "call-upstream",
  async run(input: { msg: string }, ctx) {
    const res = await ctx.actions.invoke("mcp.echo-up/echo_text", { text: input.msg });
    return { bridged: true, upstream: res };
  },
});
`,
      "utf8"
    );

    const runRes = runCliSubprocess(
      ["run", "call-upstream", "--input", '{"msg":"nested-ok"}', "--json"],
      { cwd: pkgDir, customHome: fakeHome }
    );
    assert.equal(runRes.exitCode, 0, runRes.stderr.toString());
    const runJson = JSON.parse(runRes.stdout.toString());
    assert.equal(runJson.ok, true);
    assert.equal(runJson.data.bridged, true);
    assert.equal(runJson.data.upstream.echoed, "nested-ok");

    // Zero-daemon guarantee
    assert.equal(existsSync(resolveServerRecordPath(LOCAL_SHARED_SERVER_NAME, fakeHome)), false);
  });
});
