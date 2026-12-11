import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { defineAction } from "@actiondock/sdk";
import { createActionDock } from "@actiondock/core";
import {
  createMcpEndpointHandler,
  resolveCorsHeaders,
  startActionDockServer,
  validateLoopbackHostHeader,
  validateLoopbackOriginHeader,
  validateLoopbackRequest,
  type McpDelegateContext,
} from "@actiondock/core/server";

function rawHttpRequest(options: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: options.port,
        path: options.path,
        method: options.method ?? "GET",
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolveReq({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("error", rejectReq);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

describe("Core zero-dep loopback security and MCP endpoint upgrades", () => {
  it("@actiondock/core maintains zero @modelcontextprotocol/* dependencies", () => {
    const pkgPath = resolve(import.meta.dirname, "../package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    const allDeps = {
      ...(pkg.dependencies ?? {}),
      ...(pkg.devDependencies ?? {}),
      ...(pkg.optionalDependencies ?? {}),
      ...(pkg.peerDependencies ?? {}),
    };
    const mcpDeps = Object.keys(allDeps).filter((k) =>
      k.startsWith("@modelcontextprotocol/")
    );
    assert.deepStrictEqual(mcpDeps, []);
  });

  it("validateLoopbackHostHeader accepts only loopback hosts and rejects malformed or foreign hosts", () => {
    for (const valid of [
      "localhost",
      "localhost:5177",
      "LOCALHOST:80",
      "127.0.0.1",
      "127.0.0.1:5177",
      "[::1]",
      "[::1]:5177",
    ]) {
      const res = validateLoopbackHostHeader(valid);
      assert.strictEqual(res.ok, true, `Expected valid host: ${valid}`);
    }

    for (const invalid of [
      null,
      undefined,
      "",
      "   ",
      "evil.test",
      "evil.test:5177",
      "localhost.evil.test",
      "evil.localhost",
      "localhost.",
      "127.0.0.2",
      "0.0.0.0:5177",
      "localhost:0",
      "localhost:70000",
      "localhost:abc",
      "localhost/path",
      "user@localhost",
      "[::1",
      "::1",
    ]) {
      const res = validateLoopbackHostHeader(invalid);
      assert.strictEqual(res.ok, false, `Expected invalid host: ${String(invalid)}`);
    }
  });

  it("validateLoopbackOriginHeader rejects null/malformed/foreign origins and allows loopback or whitelisted CORS origins", () => {
    assert.strictEqual(validateLoopbackOriginHeader(null).ok, true);
    assert.strictEqual(validateLoopbackOriginHeader(undefined).ok, true);
    assert.strictEqual(validateLoopbackOriginHeader("http://localhost:3000").ok, true);
    assert.strictEqual(validateLoopbackOriginHeader("https://127.0.0.1:8443").ok, true);
    assert.strictEqual(validateLoopbackOriginHeader("http://[::1]:5177").ok, true);
    assert.strictEqual(
      validateLoopbackOriginHeader("https://app.example.com", [
        "https://app.example.com",
      ]).ok,
      true
    );

    for (const bad of [
      "",
      "   ",
      "null",
      "NULL",
      "not-a-url",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "http://localhost:3000/path",
      "http://localhost:3000/",
      "http://user:pass@localhost:3000",
      "https://evil.test",
    ]) {
      const res = validateLoopbackOriginHeader(bad, ["https://app.example.com"]);
      assert.strictEqual(res.ok, false, `Expected invalid origin: ${bad}`);
    }
  });

  it("resolveCorsHeaders allows Mcp-Session-Id & MCP-Protocol-Version and exposes Mcp-Session-Id", () => {
    const exact = resolveCorsHeaders("https://app.example.com", [
      "https://app.example.com",
    ]);
    assert.strictEqual(exact["Access-Control-Allow-Origin"], "https://app.example.com");
    assert.ok(exact["Access-Control-Allow-Headers"]?.includes("Mcp-Session-Id"));
    assert.ok(exact["Access-Control-Allow-Headers"]?.includes("MCP-Protocol-Version"));
    assert.strictEqual(exact["Access-Control-Expose-Headers"], "Mcp-Session-Id");

    const wildcard = resolveCorsHeaders("https://any.example.com", ["*"]);
    assert.strictEqual(wildcard["Access-Control-Allow-Origin"], "*");
    assert.ok(wildcard["Access-Control-Allow-Headers"]?.includes("Mcp-Session-Id"));
    assert.ok(wildcard["Access-Control-Allow-Headers"]?.includes("MCP-Protocol-Version"));
    assert.strictEqual(wildcard["Access-Control-Expose-Headers"], "Mcp-Session-Id");
  });

  it("createMcpEndpointHandler allows bodyless GET & DELETE, parses POST JSON once, enforces allowQueryToken=false and loopback protection", async () => {
    const captured: Array<{ method: string; context?: McpDelegateContext }> = [];
    const handler = createMcpEndpointHandler(
      async (req, context) => {
        captured.push({ method: req.method, context });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Mcp-Session-Id": "sess-1",
          },
        });
      },
      {
        token: "secret-tok",
        allowQueryToken: false,
        enforceLoopbackProtection: true,
        viewName: "admin",
        corsOrigins: ["https://allowed.example"],
        corsApplyMode: "merge",
      }
    );

    // 1. Rejects query token when allowQueryToken is false
    const queryTokRes = await handler(
      new Request("http://127.0.0.1:5177/mcp?token=secret-tok", {
        method: "GET",
        headers: { Host: "127.0.0.1:5177" },
      })
    );
    assert.strictEqual(queryTokRes?.status, 401);

    // 2. Rejects forged Host and malformed/null Origin
    const badHostRes = await handler(
      new Request("http://127.0.0.1:5177/mcp", {
        method: "POST",
        headers: {
          Host: "evil.test",
          Authorization: "Bearer secret-tok",
          "Content-Type": "application/json",
        },
        body: "{}",
      })
    );
    assert.strictEqual(badHostRes?.status, 403);

    const nullOriginRes = await handler(
      new Request("http://127.0.0.1:5177/mcp", {
        method: "POST",
        headers: {
          Host: "127.0.0.1:5177",
          Origin: "null",
          Authorization: "Bearer secret-tok",
          "Content-Type": "application/json",
        },
        body: "{}",
      })
    );
    assert.strictEqual(nullOriginRes?.status, 403);

    // 3. Bodyless GET passes cleanly with viewName and merged CORS headers
    const getRes = await handler(
      new Request("http://127.0.0.1:5177/mcp", {
        method: "GET",
        headers: {
          Host: "127.0.0.1:5177",
          Origin: "https://allowed.example",
          Authorization: "Bearer secret-tok",
        },
      })
    );
    assert.strictEqual(getRes?.status, 200);
    assert.strictEqual(getRes?.headers.get("access-control-allow-origin"), "https://allowed.example");
    assert.strictEqual(getRes?.headers.get("access-control-expose-headers"), "Mcp-Session-Id");
    assert.strictEqual(getRes?.headers.get("mcp-session-id"), "sess-1");

    // 4. Bodyless DELETE passes cleanly
    const delRes = await handler(
      new Request("http://127.0.0.1:5177/mcp", {
        method: "DELETE",
        headers: {
          Host: "127.0.0.1:5177",
          Authorization: "Bearer secret-tok",
        },
      })
    );
    assert.strictEqual(delRes?.status, 200);

    // 5. POST parses JSON body once and passes parsedBody + viewName
    const postRes = await handler(
      new Request("http://127.0.0.1:5177/mcp", {
        method: "POST",
        headers: {
          Host: "127.0.0.1:5177",
          Authorization: "Bearer secret-tok",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      })
    );
    assert.strictEqual(postRes?.status, 200);

    assert.strictEqual(captured.length, 3);
    assert.deepStrictEqual(captured[0], { method: "GET", context: { viewName: "admin" } });
    assert.deepStrictEqual(captured[1], { method: "DELETE", context: { viewName: "admin" } });
    assert.deepStrictEqual(captured[2], {
      method: "POST",
      context: {
        viewName: "admin",
        parsedBody: { jsonrpc: "2.0", id: 1, method: "ping" },
      },
    });
  });

  it("startActionDockServer enforces loopback Host/Origin protection on REST & /mcp and merges MCP CORS headers", async () => {
    const service = await createActionDock({
      runtimeOptions: {
        projectConfig: {
          id: "sec.pkg",
          name: "Sec Pkg",
          version: "1.0.0",
          actions: { ping: { entry: "", description: "ping" } },
        },
        actions: { ping: defineAction({ run: () => ({ pong: true }) }) },
        inMemory: true,
      },
    });

    const receivedMcpCalls: Array<{ method: string; context?: McpDelegateContext }> = [];
    const server = await startActionDockServer({
      service,
      hostname: "127.0.0.1",
      port: 0,
      token: "srv-tok",
      packageAllowlist: ["*"],
      corsOrigins: ["https://ui.example.com"],
      mcpHandlerFactory: () => async (req, context) => {
        receivedMcpCalls.push({ method: req.method, context });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Mcp-Session-Id": "srv-sess-1",
          },
        });
      },
    });

    try {
      // Forged Host header rejected on both REST and /mcp
      const badHostRest = await rawHttpRequest({
        port: server.port,
        path: "/api/v2/packages",
        headers: {
          Host: "evil.test",
          Authorization: "Bearer srv-tok",
        },
      });
      assert.strictEqual(badHostRest.status, 403);

      const badHostMcp = await rawHttpRequest({
        port: server.port,
        path: "/mcp",
        method: "POST",
        headers: {
          Host: "evil.test",
          Authorization: "Bearer srv-tok",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      assert.strictEqual(badHostMcp.status, 403);

      // Foreign Origin rejected on /mcp
      const badOriginMcp = await rawHttpRequest({
        port: server.port,
        path: "/mcp",
        method: "POST",
        headers: {
          Host: `127.0.0.1:${server.port}`,
          Origin: "https://attacker.example",
          Authorization: "Bearer srv-tok",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      assert.strictEqual(badOriginMcp.status, 403);

      // Legitimate whitelisted Origin succeeds on /mcp with merged CORS + Expose-Headers
      const okMcpPost = await rawHttpRequest({
        port: server.port,
        path: "/mcp",
        method: "POST",
        headers: {
          Host: `127.0.0.1:${server.port}`,
          Origin: "https://ui.example.com",
          Authorization: "Bearer srv-tok",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }),
      });
      assert.strictEqual(okMcpPost.status, 200);
      assert.strictEqual(okMcpPost.headers["access-control-allow-origin"], "https://ui.example.com");
      assert.strictEqual(okMcpPost.headers["access-control-expose-headers"], "Mcp-Session-Id");
      assert.strictEqual(okMcpPost.headers["mcp-session-id"], "srv-sess-1");

      // Bodyless DELETE on /mcp passes cleanly
      const okMcpDelete = await rawHttpRequest({
        port: server.port,
        path: "/mcp",
        method: "DELETE",
        headers: {
          Host: `127.0.0.1:${server.port}`,
          Authorization: "Bearer srv-tok",
          "Mcp-Session-Id": "srv-sess-1",
        },
      });
      assert.strictEqual(okMcpDelete.status, 200);

      assert.strictEqual(receivedMcpCalls.length, 2);
      assert.deepStrictEqual(receivedMcpCalls[0], {
        method: "POST",
        context: {
          viewName: "default",
          parsedBody: { jsonrpc: "2.0", id: 9, method: "tools/list" },
        },
      });
      assert.deepStrictEqual(receivedMcpCalls[1], {
        method: "DELETE",
        context: {
          viewName: "default",
        },
      });
    } finally {
      await server.stop();
    }
  });

  it("validateLoopbackRequest validates combined Host and Origin", () => {
    const ok = validateLoopbackRequest(
      new Request("http://localhost:5177/mcp", {
        headers: { Host: "localhost:5177", Origin: "http://localhost:3000" },
      })
    );
    assert.strictEqual(ok.ok, true);

    const bad = validateLoopbackRequest(
      new Request("http://localhost:5177/mcp", {
        headers: { Host: "localhost:5177", Origin: "null" },
      })
    );
    assert.strictEqual(bad.ok, false);
    if (!bad.ok) {
      assert.strictEqual(bad.status, 403);
      assert.strictEqual(bad.code, "invalid_origin_header");
    }
  });

  it("startActionDockServer supports mcpOnly: true and routes /mcp, /mcp/flat, /mcp/gateway (root & views)", async () => {
    const service = await createActionDock({
      runtimeOptions: {
        projectConfig: {
          id: "mcp.only.pkg",
          name: "MCP Only Pkg",
          version: "1.0.0",
          actions: { ping: { entry: "", description: "ping" } },
        },
        actions: { ping: defineAction({ run: () => ({ pong: true }) }) },
        inMemory: true,
      },
    });

    const captured: Array<{ pathname: string; viewName?: string; exposure?: string }> = [];
    let reloadCount = 0;

    const server = await startActionDockServer({
      service,
      hostname: "127.0.0.1",
      port: 0,
      token: "root-tok",
      packageAllowlist: ["*"],
      mcpOnly: true,
      onReload: () => {
        reloadCount += 1;
        return { reloaded: reloadCount };
      },
      views: {
        "team-a": {
          token: "team-a-tok",
          packageAllowlist: ["mcp.only.pkg"],
        },
      },
      mcpHandlerFactory: (view) => async (req, context) => {
        captured.push({
          pathname: new URL(req.url).pathname,
          viewName: context?.viewName ?? view.viewName,
          exposure: context?.exposure,
        });
        return new Response(
          JSON.stringify({
            ok: true,
            viewName: context?.viewName,
            exposure: context?.exposure ?? "default",
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }
        );
      },
    });

    try {
      // 1. /health works with token (and /views/team-a/health works with view token)
      const healthRes = await fetch(`${server.url}/health`, {
        headers: { Authorization: "Bearer root-tok" },
      });
      assert.strictEqual(healthRes.status, 200);
      const healthBody: any = await healthRes.json();
      assert.strictEqual(healthBody.ok, true);

      const viewHealthRes = await fetch(`${server.url}/views/team-a/health`, {
        headers: { Authorization: "Bearer team-a-tok" },
      });
      assert.strictEqual(viewHealthRes.status, 200);

      // 2. OPTIONS preflight works
      const optionsRes = await fetch(`${server.url}/mcp/gateway`, {
        method: "OPTIONS",
      });
      assert.strictEqual(optionsRes.status, 204);

      // 3. Loopback /_control/reload still works when configured
      const reloadRes = await fetch(`${server.url}/_control/reload`, {
        method: "POST",
        headers: {
          Authorization: "Bearer root-tok",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ reason: "test" }),
      });
      assert.strictEqual(reloadRes.status, 200);
      assert.strictEqual(reloadCount, 1);

      // 4. All /api/v2/* REST routes (including /api/v2/health & view REST) return 404 when mcpOnly: true
      for (const restPath of [
        "/api/v2/health",
        "/api/v2/info",
        "/api/v2/packages",
        "/api/v2/actions",
        "/api/v2/playbooks",
        "/api/v2/runs",
        "/api/v2/doctor",
        "/api/v2/state",
        "/api/v2/config",
      ]) {
        const res = await fetch(`${server.url}${restPath}`, {
          headers: { Authorization: "Bearer root-tok" },
        });
        assert.strictEqual(res.status, 404, `Expected 404 for ${restPath} when mcpOnly: true`);
      }

      const viewRestRes = await fetch(`${server.url}/views/team-a/api/v2/actions`, {
        headers: { Authorization: "Bearer team-a-tok" },
      });
      assert.strictEqual(viewRestRes.status, 404);

      // 5. Unknown /mcp/* subpaths return 404 instead of falling back to /mcp
      const bogusMcpRes = await fetch(`${server.url}/mcp/unknown`, {
        method: "POST",
        headers: {
          Authorization: "Bearer root-tok",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      assert.strictEqual(bogusMcpRes.status, 404);

      // 6. /mcp, /mcp/flat, /mcp/gateway (root + /views/team-a) pass exact viewName + exposure
      const targets: Array<{ path: string; token: string; expectedView: string; expectedExposure?: string }> = [
        { path: "/mcp", token: "root-tok", expectedView: "default", expectedExposure: undefined },
        { path: "/mcp/flat", token: "root-tok", expectedView: "default", expectedExposure: "flat" },
        { path: "/mcp/gateway", token: "root-tok", expectedView: "default", expectedExposure: "gateway" },
        { path: "/views/team-a/mcp", token: "team-a-tok", expectedView: "team-a", expectedExposure: undefined },
        { path: "/views/team-a/mcp/flat", token: "team-a-tok", expectedView: "team-a", expectedExposure: "flat" },
        { path: "/views/team-a/mcp/gateway", token: "team-a-tok", expectedView: "team-a", expectedExposure: "gateway" },
      ];

      for (const target of targets) {
        const res = await fetch(`${server.url}${target.path}`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${target.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        });
        assert.strictEqual(res.status, 200, `Expected 200 for ${target.path}`);
        const body: any = await res.json();
        assert.strictEqual(body.viewName, target.expectedView);
        assert.strictEqual(body.exposure, target.expectedExposure ?? "default");
      }

      assert.deepStrictEqual(
        captured.map((c) => ({ viewName: c.viewName, exposure: c.exposure })),
        [
          { viewName: "default", exposure: undefined },
          { viewName: "default", exposure: "flat" },
          { viewName: "default", exposure: "gateway" },
          { viewName: "team-a", exposure: undefined },
          { viewName: "team-a", exposure: "flat" },
          { viewName: "team-a", exposure: "gateway" },
        ]
      );
    } finally {
      await server.stop();
    }
  });
});
