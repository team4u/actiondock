import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutionEvent } from "@actiondock/sdk";
import {
  ActionDockError,
  PACKAGE_ID_CONFLICT,
  SERVICE_RESULT_UNKNOWN,
  UPSTREAM_SNAPSHOT_MISSING,
  UPSTREAM_TOOL_ERROR,
} from "../src/errors";
import { DefaultPackageRuntime } from "../src/package/runtime";
import { resolveDatabasePath } from "../src/storage";
import {
  UPSTREAM_MCP_RESULT_MARKER,
  buildUpstreamSnapshot,
  createUpstreamPackageRuntime,
  isUpstreamMcpPassthroughPayload,
  loadUpstreamPackageRuntimes,
  resolveUpstreamEntry,
  saveUpstreamSnapshot,
  toNativeMcpContent,
  upsertUpstreamServer,
  type UpstreamCallToolOptions,
  type UpstreamMcpConnector,
} from "../src/upstream";

describe("Upstream synthetic DefaultPackageRuntime assembler", () => {
  let fakeHome: string;

  beforeEach(() => {
    fakeHome = mkdtempSync(join(tmpdir(), "actiondock-upstream-runtime-"));
  });

  afterEach(() => {
    rmSync(fakeHome, { recursive: true, force: true });
  });

  it("performs static discovery with zero connector calls and zero SQLite opening", async () => {
    let connectorCalled = false;
    const connector: UpstreamMcpConnector = {
      async listTools() {
        connectorCalled = true;
        return { tools: [] };
      },
      async callTool() {
        connectorCalled = true;
        return { content: [] };
      },
      close() {},
    };

    const entry = resolveUpstreamEntry("github", {
      url: "https://api.githubcopilot.com/mcp/",
      secretHeaders: { Authorization: "AUTH_HEADER" },
      toolFilter: { deny: ["delete_repository"] },
    });

    const snapshot = buildUpstreamSnapshot({
      upstreamName: "github",
      serverInfo: { name: "GitHub MCP", version: "2.1.0" },
      rawTools: [
        {
          name: "createPR",
          description: "Create pull request",
          inputSchema: {
            type: "object",
            properties: { title: { type: "string" } },
            required: ["title"],
          },
        },
        {
          name: "deleteRepository",
          description: "Dangerous delete",
        },
      ],
    });

    const runtime = createUpstreamPackageRuntime({
      entry,
      snapshot,
      connector,
      runtimeOptions: { customHome: fakeHome },
    });

    assert.ok(runtime instanceof DefaultPackageRuntime);
    assert.equal(runtime.packageId, "mcp.github");
    assert.equal(runtime.packageRoot, undefined);

    const info = await runtime.info();
    assert.equal(info.id, "mcp.github");
    assert.equal(info.name, "GitHub MCP");
    assert.equal(info.version, "2.1.0");
    assert.deepEqual(info.actions, ["create_pr"]);
    assert.equal(info.config?.AUTH_HEADER?.secret, true);

    const actions = await runtime.listActions();
    assert.equal(actions.length, 1);
    assert.equal(actions[0].id, "create_pr");

    const spec = await runtime.describeAction("create_pr");
    assert.equal((spec.annotations?.["actiondock.mcp"] as any)?.originalToolName, "createPR");

    assert.equal(connectorCalled, false);
    assert.equal(existsSync(resolveDatabasePath("mcp.github", { customHome: fakeHome })), false);

    await runtime.close();
  });

  it("decrypts secret config, forwards requestId/runId/rootRunId/timeout/progress/log, and handles multimodal truncation", async () => {
    const receivedCalls: UpstreamCallToolOptions[] = [];

    const connector: UpstreamMcpConnector = {
      async listTools() {
        return { tools: [] };
      },
      async callTool(opts) {
        receivedCalls.push(opts);
        opts.onProgress?.({ progress: 1, total: 2, message: "Halfway" });
        opts.onLog?.({ level: "info", message: "Upstream working", data: { step: 1 } });

        if (opts.toolName === "createPR") {
          return {
            structuredContent: { number: 42, url: "https://github.com/org/repo/pull/42" },
          };
        }
        if (opts.toolName === "getScreenshot") {
          const hugeBytes = Buffer.alloc(1024, 0xab).toString("base64");
          return {
            content: [
              { type: "text", text: "Captured screenshot" },
              { type: "image", mimeType: "image/png", data: hugeBytes },
            ],
          };
        }
        if (opts.toolName === "brokenTool") {
          return {
            isError: true,
            content: [{ type: "text", text: "Repository archived" }],
          };
        }
        if (opts.toolName === "dropTool") {
          throw new ActionDockError(SERVICE_RESULT_UNKNOWN, "Connection reset in flight");
        }
        return { content: [{ type: "text", text: "ok" }] };
      },
      close() {},
    };

    const entry = resolveUpstreamEntry("github", {
      url: "https://api.githubcopilot.com/mcp/",
      headers: { "X-Client": "actiondock" },
      secretHeaders: { Authorization: "AUTH_HEADER" },
      timeoutMs: 12000,
    });

    const snapshot = buildUpstreamSnapshot({
      upstreamName: "github",
      rawTools: [
        { name: "createPR" },
        { name: "getScreenshot" },
        { name: "brokenTool" },
        { name: "dropTool" },
      ],
    });

    const runtime = createUpstreamPackageRuntime({
      entry,
      snapshot,
      connector,
      maxBinaryBytes: 256,
      runtimeOptions: { customHome: fakeHome },
    });

    try {
      // Write secret via standard PackageRuntime.setConfig (encrypted in ~/.actiondock/data/mcp.github/runtime.db)
      await runtime.setConfig("AUTH_HEADER", "Bearer secret-abc-123");
      const maskedView = await runtime.getConfig("AUTH_HEADER");
      assert.equal(maskedView.secret, true);
      assert.notEqual(maskedView.value, "Bearer secret-abc-123");

      // Execute structuredContent tool with explicit requestId and subscribe to events
      const ticket = await runtime.startAction(
        "create_pr",
        { title: "Add upstream" },
        { requestId: "req-bridge-001", timeoutMs: 8000 }
      );
      const events: ExecutionEvent[] = [];
      const eventLoop = (async () => {
        for await (const evt of runtime.events(ticket.runId)) {
          events.push(evt);
        }
      })();
      const res = await ticket.result!;
      await eventLoop;

      assert.equal(res.ok, true);
      assert.deepEqual(res.data, { number: 42, url: "https://github.com/org/repo/pull/42" });

      assert.equal(receivedCalls.length, 1);
      const firstCall = receivedCalls[0];
      assert.equal(firstCall.toolName, "createPR");
      assert.equal(firstCall.actionId, "create_pr");
      assert.equal(firstCall.requestId, "req-bridge-001");
      assert.equal(firstCall.runId, ticket.runId);
      assert.ok(typeof firstCall.rootRunId === "string" && firstCall.rootRunId.length > 0);
      assert.equal(firstCall.timeoutMs, 8000);
      assert.equal(firstCall.auth?.headers?.Authorization, "Bearer secret-abc-123");
      assert.equal(firstCall.auth?.headers?.["X-Client"], "actiondock");
      assert.ok(firstCall.auth?.credentialDigest.startsWith("sha256-"));

      assert.ok(events.some((e) => e.type === "progress" && e.current === 1 && e.total === 2));
      assert.ok(events.some((e) => e.type === "log" && e.message === "Upstream working"));

      // Execute multimodal tool: oversized binary truncated for SQLite, passthrough marker preserved
      const screenshotRes = await runtime.runAction("get_screenshot", {});
      assert.equal(screenshotRes.ok, true);
      assert.ok(isUpstreamMcpPassthroughPayload(screenshotRes.data));
      assert.equal((screenshotRes.data as any)[UPSTREAM_MCP_RESULT_MARKER], true);
      assert.equal(screenshotRes.data.truncated, true);
      assert.equal(screenshotRes.data.content[0].type, "text");
      assert.equal(screenshotRes.data.content[1].type, "binary_summary");
      assert.equal((screenshotRes.data.content[1] as any).mimeType, "image/png");
      assert.equal((screenshotRes.data.content[1] as any).byteLength, 1024);
      assert.ok(String((screenshotRes.data.content[1] as any).sha256).startsWith("sha256-"));

      // Native MCP re-export helper converts binary_summary safely to text block
      const nativeContent = toNativeMcpContent(screenshotRes.data);
      assert.equal(nativeContent[0].type, "text");
      assert.equal(nativeContent[1].type, "text");
      assert.ok((nativeContent[1] as any).text.includes("image/png"));

      // Execute isError: true tool -> UPSTREAM_TOOL_ERROR
      const errRes = await runtime.runAction("broken_tool", {});
      assert.equal(errRes.ok, false);
      assert.equal(errRes.error.code, UPSTREAM_TOOL_ERROR);
      assert.equal(errRes.error.message, "Repository archived");

      // Execute disconnect tool -> SERVICE_RESULT_UNKNOWN (no retry: call count increases by 1)
      const beforeDropCount = receivedCalls.length;
      const dropRes = await runtime.runAction("drop_tool", {});
      assert.equal(dropRes.ok, false);
      assert.equal(dropRes.error.code, SERVICE_RESULT_UNKNOWN);
      assert.equal(receivedCalls.length, beforeDropCount + 1);
    } finally {
      await runtime.close();
    }
  });

  it("supports --no-sync credential setup before first snapshot and reports UPSTREAM_SNAPSHOT_MISSING on run", async () => {
    const entry = resolveUpstreamEntry("pending-sync", {
      url: "https://example.com/mcp",
      secretHeaders: { Authorization: "API_TOKEN" },
    });

    const runtime = createUpstreamPackageRuntime({
      entry,
      snapshot: undefined,
      runtimeOptions: { customHome: fakeHome },
    });

    try {
      await runtime.setConfig("API_TOKEN", "secret-before-sync");
      const view = await runtime.getConfig("API_TOKEN");
      assert.equal(view.secret, true);

      const res = await runtime.runAction("any_tool", {});
      assert.equal(res.ok, false);
      assert.equal(res.error.code, UPSTREAM_SNAPSHOT_MISSING);
      assert.ok(res.error.message.includes("ad upstream sync pending-sync"));

      const ticket = await runtime.startAction("any_tool", {});
      assert.equal(ticket.status, "failed");
      const startRes = await ticket.result!;
      assert.equal(startRes.ok, false);
      assert.equal(startRes.error.code, UPSTREAM_SNAPSHOT_MISSING);
    } finally {
      await runtime.close();
    }

    assert.throws(
      () =>
        createUpstreamPackageRuntime({
          entry,
          snapshot: undefined,
          requireSnapshot: true,
        }),
      (err: unknown) => err instanceof ActionDockError && err.code === UPSTREAM_SNAPSHOT_MISSING
    );
  });

  it("loadUpstreamPackageRuntimes skips disabled upstreams and enforces PACKAGE_ID_CONFLICT", async () => {
    await upsertUpstreamServer("alpha", { url: "https://alpha.example.com/mcp" }, fakeHome);
    await upsertUpstreamServer(
      "beta",
      { url: "https://beta.example.com/mcp", enabled: false },
      fakeHome
    );

    const alphaSnap = buildUpstreamSnapshot({
      upstreamName: "alpha",
      rawTools: [{ name: "ping" }],
    });
    await saveUpstreamSnapshot(alphaSnap, fakeHome);

    const loaded = loadUpstreamPackageRuntimes({ customHome: fakeHome });
    assert.equal(loaded.runtimes.length, 1);
    assert.equal(loaded.runtimes[0].packageId, "mcp.alpha");
    assert.deepEqual(loaded.missingSnapshots, []);

    for (const rt of loaded.runtimes) {
      await rt.close();
    }

    // PACKAGE_ID_CONFLICT check when a local package claims mcp.alpha
    assert.throws(
      () =>
        loadUpstreamPackageRuntimes({
          customHome: fakeHome,
          existingPackages: new Map([["mcp.alpha", "/local/path/mcp-alpha"]]),
        }),
      (err: unknown) => err instanceof ActionDockError && err.code === PACKAGE_ID_CONFLICT
    );
  });
});
