import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ActionDockError,
  INSECURE_TRANSPORT,
  INVALID_ARGUMENT,
  UPSTREAM_NOT_FOUND,
  UPSTREAM_SNAPSHOT_MISSING,
  UPSTREAM_TOOL_CONFLICT,
} from "../src/errors";
import {
  assertUpstreamTransportSecurity,
  buildUpstreamSnapshot,
  deleteUpstreamSnapshot,
  diffUpstreamSnapshots,
  getUpstreamEntry,
  getUpstreamSnapshotPath,
  getUpstreamsConfigPath,
  listUpstreamEntries,
  loadUpstreamSnapshot,
  loadUpstreamsConfig,
  removeUpstreamServer,
  requireUpstreamEntry,
  requireUpstreamSnapshot,
  setUpstreamEnabled,
  syncUpstreamSnapshot,
  upsertUpstreamServer,
  validateUpstreamServerConfig,
  type UpstreamMcpConnector,
} from "../src/upstream";

describe("Upstream declarative registry & snapshot cache separation", () => {
  let fakeHome: string;

  beforeEach(() => {
    fakeHome = mkdtempSync(join(tmpdir(), "actiondock-upstream-home-"));
  });

  afterEach(() => {
    rmSync(fakeHome, { recursive: true, force: true });
  });

  it("writes pure declarative upstreams.json with inferred transports and safe defaults", async () => {
    const httpEntry = await upsertUpstreamServer(
      "github",
      {
        url: "https://api.githubcopilot.com/mcp/",
        headers: { "X-Client": "actiondock" },
        secretHeaders: { Authorization: "AUTH_HEADER" },
        timeoutMs: 30000,
        toolFilter: { deny: ["delete_repository"] },
      },
      fakeHome
    );

    const stdioEntry = await upsertUpstreamServer(
      "filesystem",
      {
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-filesystem", "/workspace"],
        cwd: "/workspace",
        env: { NODE_ENV: "production" },
        secretEnv: { API_TOKEN: "FS_API_TOKEN" },
        idleTimeoutMs: 600000,
      },
      fakeHome
    );

    assert.equal(httpEntry.transport, "http");
    assert.equal(httpEntry.packageId, "mcp.github");
    assert.equal(httpEntry.enabled, true);
    assert.deepEqual(httpEntry.allowBridge, ["progress"]);

    assert.equal(stdioEntry.transport, "stdio");
    assert.equal(stdioEntry.packageId, "mcp.filesystem");
    assert.equal(stdioEntry.enabled, true);
    assert.deepEqual(stdioEntry.allowBridge, ["progress"]);

    const rawFile = readFileSync(getUpstreamsConfigPath(fakeHome), "utf-8");
    const parsed = JSON.parse(rawFile);
    assert.equal(parsed.version, "1");
    assert.equal(parsed.mcpServers.github.syncedAt, undefined);
    assert.equal(parsed.mcpServers.github.snapshotDigest, undefined);
    assert.equal(parsed.mcpServers.github.tools, undefined);

    const loaded = loadUpstreamsConfig(fakeHome);
    assert.deepEqual(Object.keys(loaded.mcpServers).sort(), ["filesystem", "github"]);

    const toggled = await setUpstreamEnabled("github", false, fakeHome);
    assert.equal(toggled.enabled, false);
    assert.equal(listUpstreamEntries(fakeHome, { includeDisabled: false }).length, 1);
    assert.equal(listUpstreamEntries(fakeHome, { includeDisabled: true }).length, 2);

    const removed = await removeUpstreamServer("github", fakeHome);
    assert.equal(removed.removed, true);
    assert.equal(getUpstreamEntry("github", fakeHome), undefined);
    assert.throws(
      () => requireUpstreamEntry("github", fakeHome),
      (err: unknown) => err instanceof ActionDockError && err.code === UPSTREAM_NOT_FOUND
    );
  });

  it("rejects volatile cache fields, mixed transports, and overlapping secret keys in upstreams.json", () => {
    assert.throws(
      () =>
        validateUpstreamServerConfig("bad-cache", {
          url: "https://example.com/mcp",
          syncedAt: "2026-12-11T00:00:00.000Z",
        }),
      (err: unknown) => err instanceof ActionDockError && err.code === INVALID_ARGUMENT
    );

    assert.throws(
      () =>
        validateUpstreamServerConfig("bad-digest", {
          url: "https://example.com/mcp",
          snapshotDigest: "sha256-abc",
        }),
      (err: unknown) => err instanceof ActionDockError && err.code === INVALID_ARGUMENT
    );

    assert.throws(
      () =>
        validateUpstreamServerConfig("both-transports", {
          url: "https://example.com/mcp",
          command: "npx",
        }),
      (err: unknown) => err instanceof ActionDockError && err.code === INVALID_ARGUMENT
    );

    assert.throws(
      () =>
        validateUpstreamServerConfig("overlap-header", {
          url: "https://example.com/mcp",
          headers: { authorization: "plaintext" },
          secretHeaders: { Authorization: "AUTH_TOKEN" },
        }),
      (err: unknown) => err instanceof ActionDockError && err.code === INVALID_ARGUMENT
    );

    assert.throws(
      () =>
        validateUpstreamServerConfig("overlap-env", {
          command: "node",
          env: { API_TOKEN: "plaintext" },
          secretEnv: { API_TOKEN: "API_TOKEN" },
        }),
      (err: unknown) => err instanceof ActionDockError && err.code === INVALID_ARGUMENT
    );

    assert.throws(
      () =>
        validateUpstreamServerConfig("wildcard-key", {
          url: "https://example.com/mcp",
          secretHeaders: { Authorization: "AUTH_*" },
        }),
      (err: unknown) => err instanceof ActionDockError && err.code === INVALID_ARGUMENT
    );
  });

  it("enforces HTTP transport security (rejecting non-loopback plaintext HTTP unless allowInsecureHttp)", () => {
    assert.doesNotThrow(() =>
      assertUpstreamTransportSecurity("local", { url: "http://127.0.0.1:8080/mcp" })
    );
    assert.doesNotThrow(() =>
      assertUpstreamTransportSecurity("local-v6", { url: "http://[::1]:8080/mcp" })
    );
    assert.doesNotThrow(() =>
      assertUpstreamTransportSecurity("secure", { url: "https://mcp.example.com/mcp" })
    );
    assert.throws(
      () => assertUpstreamTransportSecurity("remote-http", { url: "http://mcp.example.com/mcp" }),
      (err: unknown) => err instanceof ActionDockError && err.code === INSECURE_TRANSPORT
    );
    assert.doesNotThrow(() =>
      assertUpstreamTransportSecurity("remote-http-opt-in", {
        url: "http://mcp.example.com/mcp",
        allowInsecureHttp: true,
      })
    );
  });

  it("syncs tool snapshots to upstream-snapshots/<name>.json without touching upstreams.json", async () => {
    const entry = await upsertUpstreamServer(
      "github",
      { url: "https://api.githubcopilot.com/mcp/" },
      fakeHome
    );
    const configPath = getUpstreamsConfigPath(fakeHome);
    const configBefore = readFileSync(configPath, "utf-8");

    let remoteTools = [
      { name: "createPR", description: "Create pull request" },
      { name: "getHTMLContent", description: "Fetch HTML" },
    ];

    const connector: UpstreamMcpConnector = {
      async listTools() {
        return {
          serverInfo: { name: "github-mcp", version: "1.2.0" },
          tools: remoteTools,
        };
      },
      async callTool() {
        throw new Error("not used");
      },
      close() {},
    };

    const sync1 = await syncUpstreamSnapshot({
      upstreamName: "github",
      config: entry.config,
      connector,
      customHome: fakeHome,
    });

    assert.equal(existsSync(sync1.snapshotPath), true);
    assert.equal(sync1.snapshotPath, getUpstreamSnapshotPath("github", fakeHome));
    assert.deepEqual(sync1.diff.added, ["create_pr", "get_html_content"]);
    assert.equal(sync1.diff.digestChanged, true);

    // upstreams.json must remain byte-for-byte identical
    assert.equal(readFileSync(configPath, "utf-8"), configBefore);

    // Re-syncing identical tools at a later timestamp preserves snapshotDigest
    const snapLater = buildUpstreamSnapshot({
      upstreamName: "github",
      rawTools: [...remoteTools].reverse(),
      serverInfo: { name: "github-mcp", version: "1.2.0" },
      syncedAt: "2099-01-01T00:00:00.000Z",
    });
    assert.equal(snapLater.snapshotDigest, sync1.snapshot.snapshotDigest);

    // Update remote tools and re-sync
    remoteTools = [
      { name: "createPR", description: "Create pull request (v2)" },
      { name: "v2.listFiles", description: "List files" },
    ];
    const sync2 = await syncUpstreamSnapshot({
      upstreamName: "github",
      config: entry.config,
      connector,
      customHome: fakeHome,
    });
    assert.deepEqual(sync2.diff.added, ["v2_list_files"]);
    assert.deepEqual(sync2.diff.removed, ["get_html_content"]);
    assert.deepEqual(sync2.diff.changed, ["create_pr"]);
    assert.equal(sync2.diff.digestChanged, true);

    const manualDiff = diffUpstreamSnapshots(sync1.snapshot, sync2.snapshot);
    assert.deepEqual(manualDiff, sync2.diff);

    const loaded = requireUpstreamSnapshot("github", fakeHome);
    assert.equal(loaded.snapshotDigest, sync2.snapshot.snapshotDigest);

    assert.equal(await deleteUpstreamSnapshot("github", fakeHome), true);
    assert.equal(loadUpstreamSnapshot("github", fakeHome), undefined);
    assert.throws(
      () => requireUpstreamSnapshot("github", fakeHome),
      (err: unknown) => err instanceof ActionDockError && err.code === UPSTREAM_SNAPSHOT_MISSING
    );
  });

  it("refuses to write snapshot on normalization collision and detects corrupted snapshot files", async () => {
    const collidingConnector: UpstreamMcpConnector = {
      async listTools() {
        return {
          tools: [{ name: "createPR" }, { name: "create_pr" }],
        };
      },
      async callTool() {
        throw new Error("not used");
      },
      close() {},
    };

    await assert.rejects(
      () =>
        syncUpstreamSnapshot({
          upstreamName: "collide",
          config: { url: "https://example.com/mcp" },
          connector: collidingConnector,
          customHome: fakeHome,
        }),
      (err: unknown) => err instanceof ActionDockError && err.code === UPSTREAM_TOOL_CONFLICT
    );
    assert.equal(existsSync(getUpstreamSnapshotPath("collide", fakeHome)), false);

    // Corrupt snapshot file detection
    const snapPath = getUpstreamSnapshotPath("corrupt", fakeHome);
    const { mkdirSync } = await import("node:fs");
    const { dirname } = await import("node:path");
    mkdirSync(dirname(snapPath), { recursive: true });
    writeFileSync(snapPath, "{ broken json", "utf-8");

    assert.throws(
      () => loadUpstreamSnapshot("corrupt", fakeHome),
      (err: unknown) => err instanceof ActionDockError && err.code === UPSTREAM_SNAPSHOT_MISSING
    );
  });
});
