import { startCommand } from "../../../scripts/lib/spawn-helper.mjs";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
// Windows 下端到端流程会多次冷启动子进程，默认 5s 超时不够

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLI_BIN_PATH,
  cleanDirWithRetry,
  createCliWorkspace,
  linkRootNodeModules,
  type CliWorkspace,
} from "./helpers/temp-workspace";

describe("CLI End-to-End", () => {
  let ws: CliWorkspace;

  beforeEach(() => {
    ws = createCliWorkspace({
      prefix: "actiondock-cli-e2e-",
      withHome: true,
      linkNodeModules: true,
    });
  });

  afterEach(async () => {
    await ws.cleanup();
  });

  it("manages execution profiles and dispatches remote runs via ad serve", { timeout: 120000 }, async () => {
    // 1. Initialize project in workspace dir
    ws.runSubprocess(["init", "--id", "cloud.remote-node", "."]);

    // 2. Start HTTP server process via 'ad serve'
    const SECRET = "auth-token-xyz-987";
    const port = 5199;
    const serverUrl = `http://127.0.0.1:${port}`;
    const serverHome = mkdtempSync(join(tmpdir(), "actiondock-server-home-"));

    const serveProc = startCommand(
      [process.execPath, CLI_BIN_PATH, "serve", "--port", String(port), "--host", "127.0.0.1", "--token", SECRET, "-P", "*"],
      {
        cwd: ws.dir,
        env: {
          ...process.env,
          ACTIONDOCK_HOME: serverHome,
        },
        stdout: "pipe",
        stderr: "pipe",
      }
    );

    // Give server 150ms to bind port
    await new Promise((r) => setTimeout(r, 150));

    const clientHome = mkdtempSync(join(tmpdir(), "actiondock-client-home-"));
    const env = { ACTIONDOCK_HOME: clientHome };
    const runClient = (args: string[], extraEnv?: Record<string, string>) =>
      ws.runSubprocess(args, { cwd: tmpdir(), env: extraEnv ? { ...env, ...extraEnv } : env });

    try {
      // 3. Profile management commands
      const addProfileProc = runClient([
        "profile", "add", "cloud-aliyun", "--server", serverUrl, "--token", SECRET, "--desc", "Aliyun Node 1",
      ]);
      assert.strictEqual(addProfileProc.exitCode, 0);
      assert.ok((addProfileProc.stdout.toString()).includes("[OK] Profile 'cloud-aliyun' configured"));

      // Add profile with --token-env
      const addTokenEnvProc = runClient([
        "profile", "add", "cloud-token-env", "--server", serverUrl, "--token-env", "REMOTE_TEST_TOKEN", "--desc", "Token Env Node",
      ]);
      assert.strictEqual(addTokenEnvProc.exitCode, 0);
      assert.ok((addTokenEnvProc.stdout.toString()).includes("[OK] Profile 'cloud-token-env' configured"));

      const showProfileProc = runClient(["profile", "show", "cloud-aliyun", "--json"]);
      assert.strictEqual(showProfileProc.exitCode, 0);
      const profileData = JSON.parse(showProfileProc.stdout.toString());
      assert.strictEqual(profileData.name, "cloud-aliyun");
      assert.strictEqual(profileData.serverUrl, serverUrl);
      assert.strictEqual(profileData.tokenConfigured, true);
      assert.strictEqual(profileData.tokenSource, "profile");
      assert.strictEqual(profileData.token, "********");

      const showRevealProc = runClient(["profile", "show", "cloud-aliyun", "--reveal", "--json"]);
      assert.strictEqual(showRevealProc.exitCode, 0);
      const revealData = JSON.parse(showRevealProc.stdout.toString());
      assert.strictEqual(revealData.token, SECRET);

      const showTokenEnvProc = runClient(
        ["profile", "show", "cloud-token-env", "--reveal", "--json"],
        { REMOTE_TEST_TOKEN: SECRET }
      );
      assert.strictEqual(showTokenEnvProc.exitCode, 0);
      const tokenEnvData = JSON.parse(showTokenEnvProc.stdout.toString());
      assert.strictEqual(tokenEnvData.tokenSource, "tokenEnv");
      assert.strictEqual(tokenEnvData.token, SECRET);

      const listProfileProc = runClient(["profile", "list", "--json"]);
      assert.strictEqual(listProfileProc.exitCode, 0);
      const listProfilesData = JSON.parse(listProfileProc.stdout.toString());
      assert.strictEqual(listProfilesData.some((p: any) => p.name === "cloud-aliyun"), true);
      assert.strictEqual(listProfilesData.some((p: any) => p.name === "cloud-token-env"), true);

      const listProfileIntent = runClient(["profile", "list", "--intent", "aliyun|tencent", "--json"]);
      assert.strictEqual(listProfileIntent.exitCode, 0);
      assert.strictEqual(JSON.parse(listProfileIntent.stdout.toString()).some((p: any) => p.name === "cloud-aliyun"), true);

      // 4. Test connection via ad profile test
      const testProc = runClient(["profile", "test", "cloud-aliyun", "--json"]);
      assert.strictEqual(testProc.exitCode, 0);
      const testResult = JSON.parse(testProc.stdout.toString());
      assert.strictEqual(testResult.ok, true);
      assert.ok((["ok", "healthy"]).includes(testResult.status));

      // 5. Query remote actions and info via --profile
      const remoteInfoProc = runClient(["info", "--profile", "cloud-aliyun", "--json"]);
      assert.strictEqual(remoteInfoProc.exitCode, 0);
      const remoteInfo = JSON.parse(remoteInfoProc.stdout.toString());
      assert.strictEqual(remoteInfo.id, "cloud.remote-node");

      const remoteListProc = runClient(["list", "--profile", "cloud-aliyun", "--json"]);
      assert.strictEqual(remoteListProc.exitCode, 0);
      const remoteActions = JSON.parse(remoteListProc.stdout.toString());
      assert.strictEqual(remoteActions.items.some((a: any) => a.id === "sample.greet"), true);

      const remoteListIntentProc = runClient(["list", "--profile", "cloud-aliyun", "--intent", "sample.greet", "--json"]);
      assert.strictEqual(remoteListIntentProc.exitCode, 0);
      assert.strictEqual(JSON.parse(remoteListIntentProc.stdout.toString()).items.length, 1);

      // 机器模式（--json）无匹配且未显式 --fallback 时不回退：返回空集
      const remoteListNoMatchProc = runClient(["list", "--profile", "cloud-aliyun", "--intent", "nomatch-xyz", "--json"]);
      assert.strictEqual(remoteListNoMatchProc.exitCode, 0);
      assert.deepStrictEqual(JSON.parse(remoteListNoMatchProc.stdout.toString()).items, []);

      // 6. Execute action on remote server via ad run --profile
      const remoteRunProc = runClient([
        "run",
        "sample.greet",
        "--profile",
        "cloud-aliyun",
        "--input",
        '{"name": "RemoteAgent"}',
        "--config",
        "SAMPLE_GREETING=Greetings from Cloud",
        "--json",
      ]);
      assert.strictEqual(remoteRunProc.exitCode, 0);
      const runResult = JSON.parse(remoteRunProc.stdout.toString());
      assert.strictEqual(runResult.ok, true);
      assert.notStrictEqual(runResult.runId, undefined);
      assert.strictEqual(runResult.data.message, "Greetings from Cloud, RemoteAgent!");

      // 6b. Remote Async Run & Remote Runs Show & Remote Runs Cancel
      const remoteAsyncProc = runClient([
        "run",
        "sample.greet",
        "--profile",
        "cloud-aliyun",
        "--input",
        '{"name": "AsyncAgent"}',
        "--async",
        "--json",
      ]);
      assert.strictEqual(remoteAsyncProc.exitCode, 0);
      const asyncRunResult = JSON.parse(remoteAsyncProc.stdout.toString());
      assert.strictEqual(asyncRunResult.ok, true);
      assert.notStrictEqual(asyncRunResult.runId, undefined);
      assert.strictEqual(asyncRunResult.status, "running");

      // Query remote run via ad runs show --profile
      const remoteShowProc = runClient(["runs", "show", asyncRunResult.runId, "--profile", "cloud-aliyun", "--json"]);
      assert.strictEqual(remoteShowProc.exitCode, 0);
      const remoteRunRecord = JSON.parse(remoteShowProc.stdout.toString());
      assert.strictEqual(remoteRunRecord.id, asyncRunResult.runId);

      // Cancel remote run via ad runs cancel --profile
      const remoteCancelProc = runClient(["runs", "cancel", asyncRunResult.runId, "--profile", "cloud-aliyun", "--json"]);
      // It might be 0 if cancelled or 1 if already finished by the time CLI ran
      assert.ok(([0, 1]).includes(remoteCancelProc.exitCode));

      // 7. Remove profile
      const rmProc = runClient(["profile", "rm", "cloud-aliyun"]);
      assert.strictEqual(rmProc.exitCode, 0);
      assert.ok((rmProc.stdout.toString()).includes("[OK] Profile 'cloud-aliyun' removed"));

    } finally {
      try {
        serveProc.kill("SIGKILL");
      } catch {}
      await serveProc.exited.catch(() => {});
      await cleanDirWithRetry(serverHome);
      await cleanDirWithRetry(clientHome);
    }
  });

  it("links workspace directory and unlinks via CLI", () => {
    const wsHome = mkdtempSync(join(tmpdir(), "actiondock-link-home-"));
    const wsDir = mkdtempSync(join(tmpdir(), "actiondock-ws-"));
    const env = { ACTIONDOCK_HOME: wsHome, HOME: wsHome };
    const runWs = (args: string[], cwd = tmpdir()) => ws.runSubprocess(args, { cwd, env });

    try {
      const sub1 = join(wsDir, "packages", "pkg1");
      const sub2 = join(wsDir, "packages", "pkg2");

      const init1 = runWs(["init", "--id", "team.link-sub1", "--name", "Sub 1", sub1], wsDir);
      assert.strictEqual(init1.exitCode, 0);
      const init2 = runWs(["init", "--id", "team.link-sub2", "--name", "Sub 2", sub2], wsDir);
      assert.strictEqual(init2.exitCode, 0);

      linkRootNodeModules(sub1);
      linkRootNodeModules(sub2);

      // Link the workspace root
      const linkProc = runWs(["link", wsDir]);
      assert.strictEqual(linkProc.exitCode, 0);
      const linkOut = linkProc.stdout.toString();
      assert.ok((linkOut).includes("Linked workspace"));
      assert.ok((linkOut).includes("team.link-sub1"));
      assert.ok((linkOut).includes("team.link-sub2"));

      // Test ad info (default behavior maintains summary list)
      const infoProc = runWs(["info"]);
      assert.strictEqual(infoProc.exitCode, 0);
      assert.ok((infoProc.stdout.toString()).includes("ActionDock Linked Packages"));
      assert.ok((infoProc.stdout.toString()).includes("team.link-sub1"));

      // Test ad info --tree (hierarchical tree view)
      const treeProc = runWs(["info", "--tree"]);
      assert.strictEqual(treeProc.exitCode, 0);
      assert.ok((treeProc.stdout.toString()).includes("ActionDock Workspace & Package Tree"));
      assert.ok((treeProc.stdout.toString()).includes("team.link-sub1"));
      assert.ok((treeProc.stdout.toString()).includes("Workspaces:"));

      // Test ad info --tree --json
      const treeJsonProc = runWs(["info", "--tree", "--json"]);
      assert.strictEqual(treeJsonProc.exitCode, 0);
      const treeJson = JSON.parse(treeJsonProc.stdout.toString());
      assert.strictEqual(treeJson.workspaces.length, 1);
      assert.strictEqual(treeJson.totalPackagesCount, 2);

      // Test ad doctor --json
      const doctorProc = runWs(["doctor", "--json"], sub1);
      assert.strictEqual(doctorProc.exitCode, 0);
      const doctorData = JSON.parse(doctorProc.stdout.toString());
      assert.strictEqual(doctorData.ok, true);
      assert.strictEqual(doctorData.hasProject, true);
      assert.strictEqual(doctorData.packageId, "team.link-sub1");

      // Delete sub2 directory to simulate stale link and test prune
      rmSync(sub2, { recursive: true, force: true });
      const pruneProc = runWs(["unlink", "--prune"]);
      assert.strictEqual(pruneProc.exitCode, 0);
      assert.ok((pruneProc.stdout.toString()).includes("[OK]"));

      // Unlink workspace
      const unlinkProc = runWs(["unlink", wsDir]);
      assert.strictEqual(unlinkProc.exitCode, 0);
      assert.ok((unlinkProc.stdout.toString()).includes("Unlinked workspace"));

    } finally {
      if (existsSync(wsHome)) {
        rmSync(wsHome, { recursive: true, force: true });
      }
      if (existsSync(wsDir)) {
        rmSync(wsDir, { recursive: true, force: true });
      }
    }
  });
});
