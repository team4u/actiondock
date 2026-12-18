import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
// Windows 下端到端流程会多次冷启动子进程，默认 5s 超时不够

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cleanDirWithRetry,
  createCliWorkspace,
  linkRootNodeModules,
  type CliWorkspace,
} from "./helpers/temp-workspace";
import { startServeProcess } from "./helpers/serve-harness";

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
    assert.equal((await ws.runInproc(["init", "--id", "cloud.remote-node", "."])).exitCode, 0);

    // 2. Start HTTP server process via 'ad serve'
    const SECRET = "auth-token-xyz-987";
    const serverHome = mkdtempSync(join(tmpdir(), "actiondock-server-home-"));
    const clientHome = mkdtempSync(join(tmpdir(), "actiondock-client-home-"));
    const env = { ACTIONDOCK_HOME: clientHome };
    const runClient = (args: string[], extraEnv?: Record<string, string>) =>
      ws.runInproc(args, { cwd: tmpdir(), env: { ...env, ...extraEnv } });

    const serve = await startServeProcess({
      args: ["--token", SECRET, "-P", "*"],
      cwd: ws.dir,
      env: { ACTIONDOCK_HOME: serverHome },
      healthToken: SECRET,
    }).catch(async (error) => {
      await cleanDirWithRetry(serverHome);
      await cleanDirWithRetry(clientHome);
      throw error;
    });
    const serverUrl = serve.url;
    try {
      // 3. Profile management commands
      const addProfileProc = await runClient([
        "profile", "add", "cloud-aliyun", "--server", serverUrl, "--token", SECRET, "--desc", "Aliyun Node 1",
      ]);
      assert.strictEqual(addProfileProc.exitCode, 0);
      assert.ok((addProfileProc.stdout.toString()).includes("[OK] Profile 'cloud-aliyun' configured"));

      // Add profile with --token-env
      const addTokenEnvProc = await runClient([
        "profile", "add", "cloud-token-env", "--server", serverUrl, "--token-env", "REMOTE_TEST_TOKEN", "--desc", "Token Env Node",
      ]);
      assert.strictEqual(addTokenEnvProc.exitCode, 0);
      assert.ok((addTokenEnvProc.stdout.toString()).includes("[OK] Profile 'cloud-token-env' configured"));

      const showProfileProc = await runClient(["profile", "show", "cloud-aliyun", "--json"]);
      assert.strictEqual(showProfileProc.exitCode, 0);
      const profileData = JSON.parse(showProfileProc.stdout.toString());
      assert.strictEqual(profileData.name, "cloud-aliyun");
      assert.strictEqual(profileData.serverUrl, serverUrl);
      assert.strictEqual(profileData.tokenConfigured, true);
      assert.strictEqual(profileData.tokenSource, "profile");
      assert.strictEqual(profileData.token, "********");

      const showRevealProc = await runClient(["profile", "show", "cloud-aliyun", "--reveal", "--json"]);
      assert.strictEqual(showRevealProc.exitCode, 0);
      const revealData = JSON.parse(showRevealProc.stdout.toString());
      assert.strictEqual(revealData.token, SECRET);

      const showTokenEnvProc = await runClient(
        ["profile", "show", "cloud-token-env", "--reveal", "--json"],
        { REMOTE_TEST_TOKEN: SECRET }
      );
      assert.strictEqual(showTokenEnvProc.exitCode, 0);
      const tokenEnvData = JSON.parse(showTokenEnvProc.stdout.toString());
      assert.strictEqual(tokenEnvData.tokenSource, "tokenEnv");
      assert.strictEqual(tokenEnvData.token, SECRET);

      const listProfileProc = await runClient(["profile", "list", "--json"]);
      assert.strictEqual(listProfileProc.exitCode, 0);
      const listProfilesData = JSON.parse(listProfileProc.stdout.toString());
      assert.strictEqual(listProfilesData.some((p: any) => p.name === "cloud-aliyun"), true);
      assert.strictEqual(listProfilesData.some((p: any) => p.name === "cloud-token-env"), true);

      const listProfileIntent = await runClient(["profile", "list", "--intent", "aliyun|tencent", "--json"]);
      assert.strictEqual(listProfileIntent.exitCode, 0);
      assert.strictEqual(JSON.parse(listProfileIntent.stdout.toString()).some((p: any) => p.name === "cloud-aliyun"), true);

      // 4. Test connection via ad profile test
      const testProc = await runClient(["profile", "test", "cloud-aliyun", "--json"]);
      assert.strictEqual(testProc.exitCode, 0);
      const testResult = JSON.parse(testProc.stdout.toString());
      assert.strictEqual(testResult.ok, true);
      assert.ok((["ok", "healthy"]).includes(testResult.status));

      // 5. Query remote actions and info via --profile
      const remoteInfoProc = await runClient(["info", "--profile", "cloud-aliyun", "--json"]);
      assert.strictEqual(remoteInfoProc.exitCode, 0);
      const remoteInfo = JSON.parse(remoteInfoProc.stdout.toString());
      assert.strictEqual(remoteInfo.id, "cloud.remote-node");

      const remoteListProc = await runClient(["list", "--profile", "cloud-aliyun", "--json"]);
      assert.strictEqual(remoteListProc.exitCode, 0);
      const remoteActions = JSON.parse(remoteListProc.stdout.toString());
      assert.strictEqual(remoteActions.items.some((a: any) => a.id === "sample.greet"), true);

      const remoteListIntentProc = await runClient(["list", "--profile", "cloud-aliyun", "--intent", "sample.greet", "--json"]);
      assert.strictEqual(remoteListIntentProc.exitCode, 0);
      assert.strictEqual(JSON.parse(remoteListIntentProc.stdout.toString()).items.length, 1);

      // 机器模式（--json）无匹配且未显式 --fallback 时不回退：返回空集
      const remoteListNoMatchProc = await runClient(["list", "--profile", "cloud-aliyun", "--intent", "nomatch-xyz", "--json"]);
      assert.strictEqual(remoteListNoMatchProc.exitCode, 0);
      assert.deepStrictEqual(JSON.parse(remoteListNoMatchProc.stdout.toString()).items, []);

      // 6. Execute action on remote server via ad run --profile
      const remoteRunProc = ws.runSubprocess([
        "run",
        "sample.greet",
        "--profile",
        "cloud-aliyun",
        "--input",
        '{"name": "RemoteAgent"}',
        "--config",
        "SAMPLE_GREETING=Greetings from Cloud",
        "--json",
      ], { cwd: tmpdir(), env });
      assert.strictEqual(remoteRunProc.exitCode, 0);
      const runResult = JSON.parse(remoteRunProc.stdout.toString());
      assert.strictEqual(runResult.ok, true);
      assert.notStrictEqual(runResult.runId, undefined);
      assert.strictEqual(runResult.data.message, "Greetings from Cloud, RemoteAgent!");

      // 6b. Remote Async Run & Remote Runs Show & Remote Runs Cancel
      const remoteAsyncProc = await runClient([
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
      const remoteShowProc = await runClient(["runs", "show", asyncRunResult.runId, "--profile", "cloud-aliyun", "--json"]);
      assert.strictEqual(remoteShowProc.exitCode, 0);
      const remoteRunRecord = JSON.parse(remoteShowProc.stdout.toString());
      assert.strictEqual(remoteRunRecord.id, asyncRunResult.runId);

      // Cancel remote run via ad runs cancel --profile
      const remoteCancelProc = await runClient(["runs", "cancel", asyncRunResult.runId, "--profile", "cloud-aliyun", "--json"]);
      // It might be 0 if cancelled or 1 if already finished by the time CLI ran
      assert.ok(([0, 1]).includes(remoteCancelProc.exitCode));

      // 7. Remove profile
      const rmProc = await runClient(["profile", "rm", "cloud-aliyun"]);
      assert.strictEqual(rmProc.exitCode, 0);
      assert.ok((rmProc.stdout.toString()).includes("[OK] Profile 'cloud-aliyun' removed"));

    } finally {
      await serve.stop();
      await cleanDirWithRetry(serverHome);
      await cleanDirWithRetry(clientHome);
    }
  });

  it("links workspace directory and unlinks via CLI", async () => {
    const wsHome = mkdtempSync(join(tmpdir(), "actiondock-link-home-"));
    const wsDir = mkdtempSync(join(tmpdir(), "actiondock-ws-"));
    const env = { ACTIONDOCK_HOME: wsHome, HOME: wsHome };
    const runWs = (args: string[], cwd = tmpdir()) => ws.runInproc(args, { cwd, env });

    try {
      const sub1 = join(wsDir, "packages", "pkg1");
      const sub2 = join(wsDir, "packages", "pkg2");

      const init1 = await runWs(["init", "--id", "team.link-sub1", "--name", "Sub 1", sub1], wsDir);
      assert.strictEqual(init1.exitCode, 0);
      const init2 = await runWs(["init", "--id", "team.link-sub2", "--name", "Sub 2", sub2], wsDir);
      assert.strictEqual(init2.exitCode, 0);

      linkRootNodeModules(sub1);
      linkRootNodeModules(sub2);

      // Link the workspace root
      const linkProc = ws.runSubprocess(["link", wsDir], { cwd: tmpdir(), env });
      assert.strictEqual(linkProc.exitCode, 0);
      const linkOut = linkProc.stdout.toString();
      assert.ok((linkOut).includes("Linked workspace"));
      assert.ok((linkOut).includes("team.link-sub1"));
      assert.ok((linkOut).includes("team.link-sub2"));

      // Test ad info (default behavior maintains summary list)
      const infoProc = await runWs(["info"]);
      assert.strictEqual(infoProc.exitCode, 0);
      assert.ok((infoProc.stdout.toString()).includes("ActionDock Linked Packages"));
      assert.ok((infoProc.stdout.toString()).includes("team.link-sub1"));

      // Test ad info --tree (hierarchical tree view)
      const treeProc = await runWs(["info", "--tree"]);
      assert.strictEqual(treeProc.exitCode, 0);
      assert.ok((treeProc.stdout.toString()).includes("ActionDock Workspace & Package Tree"));
      assert.ok((treeProc.stdout.toString()).includes("team.link-sub1"));
      assert.ok((treeProc.stdout.toString()).includes("Workspaces:"));

      // Test ad info --tree --json
      const treeJsonProc = await runWs(["info", "--tree", "--json"]);
      assert.strictEqual(treeJsonProc.exitCode, 0);
      const treeJson = JSON.parse(treeJsonProc.stdout.toString());
      assert.strictEqual(treeJson.workspaces.length, 1);
      assert.strictEqual(treeJson.totalPackagesCount, 2);

      // Test ad doctor --json
      const doctorProc = await runWs(["doctor", "--json"], sub1);
      assert.strictEqual(doctorProc.exitCode, 0);
      const doctorData = JSON.parse(doctorProc.stdout.toString());
      assert.strictEqual(doctorData.ok, true);
      assert.strictEqual(doctorData.hasProject, true);
      assert.strictEqual(doctorData.packageId, "team.link-sub1");

      // Delete sub2 directory to simulate stale link and test prune
      rmSync(sub2, { recursive: true, force: true });
      const pruneProc = await runWs(["unlink", "--prune"]);
      assert.strictEqual(pruneProc.exitCode, 0);
      assert.ok((pruneProc.stdout.toString()).includes("[OK]"));

      // Unlink workspace
      const unlinkProc = await runWs(["unlink", wsDir]);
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
