import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defineAction } from "@actiondock/sdk";
import { createActionDockHost } from "@actiondock/core/server";
import { createPackageRuntime } from "@actiondock/core/package";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import {
  createActionDockMcpServer,
  toMcpResult,
  UPSTREAM_MCP_RESULT_MARKER,
} from "../src/adapter";

async function connectInMemory(
  server: Awaited<ReturnType<typeof createActionDockMcpServer>>
) {
  const [client, transport] = InMemoryTransport.createLinkedPair();
  let seq = 0;
  const pending = new Map<number, (msg: any) => void>();
  const notifications: any[] = [];

  client.onmessage = (msg: any) => {
    if (msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id)!(msg);
    } else if (msg.method) {
      notifications.push(msg);
    }
  };

  await server.connect(transport);

  const request = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<any>((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}`));
      }, 3000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        pending.delete(id);
        resolve(msg);
      });
      void client.send({ jsonrpc: "2.0", id, method, params });
    });

  await request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "gateway-test", version: "1.0.0" },
  });
  await client.send({ jsonrpc: "2.0", method: "notifications/initialized" });

  return { request, notifications };
}

describe("MCP --exposure gateway mode", () => {
  it("exposes exactly 4 orthogonal meta-tools with cursor pagination (default 20 / max 50), policy isolation, progress/log streaming, and native multimodal content passthrough", async () => {
    const createBulkPackage = async (pkgId: string, count: number) => {
      const actionsManifest: Record<string, any> = {};
      const actionsImpl: Record<string, any> = {};
      for (let i = 1; i <= count; i++) {
        const actionId = `tool_${String(i).padStart(2, "0")}`;
        actionsManifest[actionId] = {
          entry: "",
          description: `${pkgId} action ${i}`,
          inputSchema: {
            type: "object",
            properties: {
              value: { type: "string" },
            },
          },
        };
        actionsImpl[actionId] = defineAction({
          id: actionId,
          async run(input: any, ctx) {
            if (pkgId === "pkg.one" && actionId === "tool_01") {
              ctx.progress.report(1, 2, "rendering image");
              ctx.log.warn("image warning");
              return {
                [UPSTREAM_MCP_RESULT_MARKER]: true,
                content: [
                  { type: "text", text: "rendered chart" },
                  { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
                  {
                    type: "binary_summary",
                    originalType: "audio",
                    mimeType: "audio/mpeg",
                    byteLength: 131072,
                    sha256: "abc123",
                    truncated: true,
                  },
                ],
              } as any;
            }
            return { pkgId, actionId, echo: input?.value ?? null };
          },
        });
      }

      return createPackageRuntime({
        projectConfig: {
          id: pkgId,
          name: `Package ${pkgId}`,
          version: "1.0.0",
          description: `Description for ${pkgId}`,
          actions: actionsManifest,
          playbooks: {
            [`${pkgId}.sop`]: {
              description: `SOP for ${pkgId}`,
              actions: ["tool_01"],
              content: `# ${pkgId} SOP\nFollow instructions.`,
            },
          } as any,
        },
        actions: actionsImpl,
        inMemory: true,
      });
    };

    let forbiddenCalled = false;
    const forbiddenPkg = await createPackageRuntime({
      projectConfig: {
        id: "pkg.secret",
        name: "Secret Pkg",
        version: "1.0.0",
        actions: {
          allowed_op: { entry: "", description: "Single allowed action" },
          forbidden_op: { entry: "", description: "Hidden secret action" },
        },
        playbooks: {
          "secret.sop": {
            description: "Secret SOP",
            actions: ["allowed_op"],
            content: "# TOP SECRET",
          },
        } as any,
      },
      actions: {
        allowed_op: defineAction({ run: () => ({ secretAllowed: true }) }),
        forbidden_op: defineAction({
          run: () => {
            forbiddenCalled = true;
            return { leaked: true };
          },
        }),
      },
      inMemory: true,
    });

    const host = await createActionDockHost({
      packages: [
        await createBulkPackage("pkg.one", 20),
        await createBulkPackage("pkg.two", 20),
        await createBulkPackage("pkg.three", 20),
        forbiddenPkg,
      ],
      autoLoadCurrentProject: false,
      inMemory: true,
    });

    const server = await createActionDockMcpServer({
      service: host,
      exposure: "gateway",
      packageAllowlist: ["pkg.one", "pkg.two", "pkg.three"],
      actionAllowlist: ["pkg.secret/allowed_op"],
    });

    try {
      const { request, notifications } = await connectInMemory(server);

      // 1. tools/list has strictly 4 orthogonal meta-tools
      const toolsRes = await request("tools/list");
      const toolNames = toolsRes.result.tools.map((t: any) => t.name).sort();
      assert.deepStrictEqual(toolNames, [
        "describe_action",
        "read_playbook",
        "run_action",
        "search_actions",
      ]);

      // 2. Empty search_actions({}) returns package overview + default 20 actions + nextCursor
      const page1Res = await request("tools/call", {
        name: "search_actions",
        arguments: {},
      });
      assert.notStrictEqual(page1Res.result?.isError, true);
      const page1 = page1Res.result.structuredContent;
      assert.strictEqual(page1.total, 61);
      assert.strictEqual(page1.limit, 20);
      assert.strictEqual(page1.actions.length, 20);
      assert.ok(page1.nextCursor, "Expected nextCursor for remaining pages");
      assert.ok(page1.packages.some((p: any) => p.id === "pkg.one" && p.actionCount === 20));
      // Unauthorized action & playbook must not appear
      assert.ok(page1.playbooks.every((pb: any) => pb.id !== "secret.sop"));

      // 3. Walk pagination cursor to collect all 61 unique actions without duplicates
      const collected = new Set<string>(page1.actions.map((a: any) => a.action));
      let cursor = page1.nextCursor;
      while (cursor) {
        const nextRes = await request("tools/call", {
          name: "search_actions",
          arguments: { cursor, limit: 25 },
        });
        const page = nextRes.result.structuredContent;
        for (const item of page.actions) {
          assert.strictEqual(collected.has(item.action), false, `Duplicate action ${item.action}`);
          collected.add(item.action);
        }
        cursor = page.nextCursor;
      }
      assert.strictEqual(collected.size, 61);
      assert.strictEqual(collected.has("pkg.secret/allowed_op"), true);
      assert.strictEqual(collected.has("pkg.secret/forbidden_op"), false);

      // 4. Max limit 50 enforced (exceeding rejected by schema or clamped)
      const maxRes = await request("tools/call", {
        name: "search_actions",
        arguments: { limit: 50 },
      });
      assert.strictEqual(maxRes.result.structuredContent.actions.length, 50);

      // 5. Query + packageId filter narrows results
      const filteredRes = await request("tools/call", {
        name: "search_actions",
        arguments: { packageId: "pkg.two", query: "action 15" },
      });
      assert.strictEqual(filteredRes.result.structuredContent.total, 1);
      assert.strictEqual(
        filteredRes.result.structuredContent.actions[0].action,
        "pkg.two/tool_15"
      );

      // 6. describe_action returns schema for allowed action and blocks unauthorized action
      const descOk = await request("tools/call", {
        name: "describe_action",
        arguments: { action: "pkg.one/tool_01" },
      });
      assert.notStrictEqual(descOk.result?.isError, true);
      assert.strictEqual(descOk.result.structuredContent.inputSchema.properties.value.type, "string");

      const descForbidden = await request("tools/call", {
        name: "describe_action",
        arguments: { action: "pkg.secret/forbidden_op" },
      });
      assert.strictEqual(descForbidden.result?.isError, true);

      // 7. run_action streams progress & logs AND passes native multimodal image content verbatim
      await request("logging/setLevel", { level: "warning" });
      notifications.length = 0;

      const multimodalRes = await request("tools/call", {
        name: "run_action",
        arguments: { action: "pkg.one/tool_01", input: { value: "chart" } },
        _meta: { progressToken: "gw-prog-1" },
      });
      assert.notStrictEqual(multimodalRes.result?.isError, true);
      assert.deepStrictEqual(multimodalRes.result.content[0], {
        type: "text",
        text: "rendered chart",
      });
      assert.deepStrictEqual(multimodalRes.result.content[1], {
        type: "image",
        data: "iVBORw0KGgo=",
        mimeType: "image/png",
      });
      assert.strictEqual(multimodalRes.result.content[2].type, "text");
      assert.ok(multimodalRes.result.content[2].text.includes("Truncated binary content"));
      assert.ok(multimodalRes.result.content[2].text.includes("sha256=abc123"));

      assert.ok(
        notifications.some(
          (n) =>
            n.method === "notifications/progress" &&
            n.params?.progressToken === "gw-prog-1" &&
            n.params?.progress === 1
        )
      );
      assert.ok(
        notifications.some(
          (n) =>
            n.method === "notifications/message" &&
            n.params?.level === "warning" &&
            n.params?.data === "image warning"
        )
      );

      // 8. run_action blocks unauthorized action without invoking underlying handler
      const runForbidden = await request("tools/call", {
        name: "run_action",
        arguments: { action: "pkg.secret/forbidden_op", input: {} },
      });
      assert.strictEqual(runForbidden.result?.isError, true);
      assert.strictEqual(forbiddenCalled, false);

      // 9. read_playbook reads whole-package-allowed playbook and blocks single-action-only package playbook
      const pbOk = await request("tools/call", {
        name: "read_playbook",
        arguments: { playbook: "pkg.one.sop" },
      });
      assert.notStrictEqual(pbOk.result?.isError, true);
      assert.ok(pbOk.result.content[0].text.includes("pkg.one SOP"));

      const pbForbidden = await request("tools/call", {
        name: "read_playbook",
        arguments: { playbook: "secret.sop" },
      });
      assert.strictEqual(pbForbidden.result?.isError, true);
    } finally {
      await server.close();
      await host.close();
    }
  });

  it("toMcpResult restores native multimodal content blocks verbatim when __actiondockMcpContent marker is present", () => {
    const res = toMcpResult({
      ok: true,
      runId: "run-mm",
      data: {
        [UPSTREAM_MCP_RESULT_MARKER]: true,
        content: [
          { type: "image", data: "AAAA", mimeType: "image/jpeg" },
          { type: "text", text: "caption" },
        ],
      },
    });
    assert.strictEqual(res.isError, undefined);
    assert.deepStrictEqual(res.content, [
      { type: "image", data: "AAAA", mimeType: "image/jpeg" },
      { type: "text", text: "caption" },
    ]);
  });
});
