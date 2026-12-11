import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACCESS_DENIED, ActionDockError } from "@actiondock/core";
import {
  SERVICE_RESULT_UNKNOWN,
  UPSTREAM_TOOL_ERROR,
  UPSTREAM_UNAVAILABLE,
  buildUpstreamSnapshot,
  createUpstreamPackageRuntime,
  resolveUpstreamEntry,
} from "@actiondock/core/upstream";
import { FakeUpstreamMcpConnector } from "../src";

describe("FakeUpstreamMcpConnector", () => {
  let fakeHome: string;

  beforeEach(() => {
    fakeHome = mkdtempSync(join(tmpdir(), "actiondock-fake-upstream-"));
  });

  afterEach(() => {
    rmSync(fakeHome, { recursive: true, force: true });
  });

  it("supports deterministic listTools, callTool, progress, logs, and credential rotation tracking", async () => {
    const connector = new FakeUpstreamMcpConnector({
      upstreams: {
        github: {
          serverInfo: { name: "fake-github", version: "1.0.0" },
          tools: [
            {
              name: "createPR",
              description: "Create a PR",
              progress: [{ progress: 1, total: 2, message: "Validating" }],
              logs: [{ level: "info", message: "Calling GitHub API" }],
              handler: (args) => ({
                structuredContent: { title: String(args.title), created: true },
              }),
            },
          ],
        },
      },
    });

    const entry = resolveUpstreamEntry("github", {
      url: "https://api.githubcopilot.com/mcp/",
      secretHeaders: { Authorization: "TOKEN" },
    });

    const listed = await connector.listTools({
      upstreamName: "github",
      packageId: "mcp.github",
      config: entry.config,
    });
    assert.equal(listed.tools.length, 1);
    assert.equal(listed.serverInfo?.name, "fake-github");

    const snapshot = buildUpstreamSnapshot({
      upstreamName: "github",
      serverInfo: listed.serverInfo,
      rawTools: listed.tools,
    });

    const runtime = createUpstreamPackageRuntime({
      entry,
      snapshot,
      connector,
      runtimeOptions: { customHome: fakeHome },
    });

    try {
      await runtime.setConfig("TOKEN", "Bearer token-v1");
      const res1 = await runtime.runAction("create_pr", { title: "PR 1" }, { requestId: "req-1" });
      assert.equal(res1.ok, true);
      assert.deepEqual(res1.data, { title: "PR 1", created: true });

      // Rotating secret changes credentialDigest and bumps connection count
      await runtime.setConfig("TOKEN", "Bearer token-v2");
      const res2 = await runtime.runAction("create_pr", { title: "PR 2" }, { requestId: "req-2" });
      assert.equal(res2.ok, true);

      const calls = connector.getCalls("github");
      assert.equal(calls.length, 2);
      assert.notEqual(calls[0].credentialDigest, calls[1].credentialDigest);
      assert.equal(calls[0].headers?.Authorization, "Bearer token-v1");
      assert.equal(calls[1].headers?.Authorization, "Bearer token-v2");
      assert.ok(connector.getConnectionCount("github") >= 2);

      connector.evict("github");
      assert.equal(connector.getEvictionCount("github"), 1);
    } finally {
      await runtime.close();
      connector.close();
      assert.equal(connector.isClosed, true);
    }
  });

  it("supports UPSTREAM_UNAVAILABLE, UPSTREAM_TOOL_ERROR, disconnect SERVICE_RESULT_UNKNOWN, and cancellation", async () => {
    const connector = new FakeUpstreamMcpConnector({
      upstreams: {
        svc: {
          tools: [
            {
              name: "failTool",
              result: { isError: true, content: [{ type: "text", text: "Bad input" }] },
            },
            {
              name: "dropTool",
              disconnectAfterDispatch: true,
            },
            {
              name: "slowTool",
              delayMs: 500,
              result: { content: [{ type: "text", text: "finished" }] },
            },
          ],
        },
      },
    });

    const entry = resolveUpstreamEntry("svc", { url: "https://svc.example.com/mcp" });

    // Unavailable upstream
    connector.setAvailable("svc", false);
    await assert.rejects(
      () =>
        connector.callTool({
          upstreamName: "svc",
          packageId: "mcp.svc",
          config: entry.config,
          toolName: "failTool",
          arguments: {},
          runId: "r1",
          rootRunId: "r1",
        }),
      (err: unknown) => err instanceof ActionDockError && err.code === UPSTREAM_UNAVAILABLE
    );

    connector.setAvailable("svc", true);

    // isError tool through synthetic runtime
    const snapshot = buildUpstreamSnapshot({
      upstreamName: "svc",
      rawTools: (await connector.listTools({ upstreamName: "svc", packageId: "mcp.svc", config: entry.config })).tools,
    });
    const runtime = createUpstreamPackageRuntime({
      entry,
      snapshot,
      connector,
      runtimeOptions: { customHome: fakeHome },
    });

    try {
      const failRes = await runtime.runAction("fail_tool", {});
      assert.equal(failRes.ok, false);
      assert.equal(failRes.error.code, UPSTREAM_TOOL_ERROR);

      const dropRes = await runtime.runAction("drop_tool", {});
      assert.equal(dropRes.ok, false);
      assert.equal(dropRes.error.code, SERVICE_RESULT_UNKNOWN);
      assert.equal(connector.getCalls("svc").some((c) => c.toolName === "dropTool" && c.disconnected), true);

      // simulateDisconnect on an ordinary call
      connector.simulateDisconnect("svc", true);
      const simDropRes = await runtime.runAction("fail_tool", {});
      assert.equal(simDropRes.ok, false);
      assert.equal(simDropRes.error.code, SERVICE_RESULT_UNKNOWN);

      // Cancellation via AbortSignal
      const ac = new AbortController();
      setTimeout(() => ac.abort(new Error("user cancel")), 30);
      const cancelRes = await runtime.runAction("slow_tool", {}, { signal: ac.signal });
      assert.equal(cancelRes.ok, false);
      assert.equal(cancelRes.error.code, "ACTION_CANCELLED");
      assert.equal(connector.getCalls("svc").some((c) => c.toolName === "slowTool" && c.aborted), true);
    } finally {
      await runtime.close();
      connector.close();
    }
  });

  it("enforces allowBridge fail-closed whitelist for reverse requests and audits allowed calls", async () => {
    const connector = new FakeUpstreamMcpConnector({
      upstreams: {
        interactive: {
          tools: [
            {
              name: "askUser",
              handler: async (_args, ctx) => {
                const reply = await ctx.sendReverseRequest({
                  method: "elicitation/create",
                  params: { message: "Confirm deployment?" },
                });
                return { structuredContent: { confirmed: reply.action === "accept" } };
              },
            },
          ],
        },
      },
    });

    // Default allowBridge (only ["progress"]) denies elicitation fail-closed
    const deniedConfig = resolveUpstreamEntry("interactive", {
      url: "https://interactive.example.com/mcp",
    }).config;

    await assert.rejects(
      () =>
        connector.callTool({
          upstreamName: "interactive",
          packageId: "mcp.interactive",
          config: deniedConfig,
          toolName: "askUser",
          arguments: {},
          requestId: "req-denied",
          runId: "r-denied",
          rootRunId: "r-denied",
          onReverseRequest: async () => ({ action: "accept" }),
        }),
      (err: unknown) => err instanceof ActionDockError && err.code === ACCESS_DENIED
    );

    const deniedAudit = connector.getReverseRequests("interactive");
    assert.equal(deniedAudit.length, 1);
    assert.equal(deniedAudit[0].allowed, false);
    assert.equal(deniedAudit[0].requiredCapability, "elicitation");

    // Explicitly allowing "elicitation" forwards reverse request cleanly
    const allowedConfig = resolveUpstreamEntry("interactive", {
      url: "https://interactive.example.com/mcp",
      allowBridge: ["progress", "elicitation"],
    }).config;

    const allowedResult = await connector.callTool({
      upstreamName: "interactive",
      packageId: "mcp.interactive",
      config: allowedConfig,
      toolName: "askUser",
      arguments: {},
      requestId: "req-allowed",
      runId: "r-allowed",
      rootRunId: "r-allowed",
      onReverseRequest: async (req) => {
        assert.equal(req.method, "elicitation/create");
        return { action: "accept" };
      },
    });

    assert.deepEqual(allowedResult.structuredContent, { confirmed: true });
    const allAudits = connector.getReverseRequests("interactive");
    assert.equal(allAudits.length, 2);
    assert.equal(allAudits[1].allowed, true);
    assert.equal(allAudits[1].requestId, "req-allowed");
  });
});
