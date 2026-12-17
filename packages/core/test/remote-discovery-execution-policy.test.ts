import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import { afterEach, describe, it, type TestContext } from "node:test";
import { defineAction } from "@actiondock/sdk";
import { startActionDockServer, type ActionDockServerInstance } from "../src/server";
import { connectActionDock, createActionDock } from "../src/service";
import type { ActionDockService } from "../src/service/types";
import { ActionDockError, PROTOCOL_UNSUPPORTED } from "../src/errors";
import type { PackageRuntimeOptions } from "../src/package/types";

/**
 * 远端发现端口的执行策略与会话角色元数据转发：
 * - 新远端在 show 与 list 中成对携带 execution 与 executionSource 并声明 session 时经边界校验入口原样转发；
 * - 旧远端缺字段时不出现该字段（消费方按 direct 且无会话角色处理）；
 * - 残缺或非法取值抛 PROTOCOL_UNSUPPORTED，不让未校验的值进入宿主能力检查。
 */

async function listen(t: TestContext, listener: RequestListener): Promise<string> {
  const server = createServer(listener);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    if (!server.listening) return;
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

function json(res: import("node:http").ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

describe("远端发现端口的执行策略与会话角色元数据转发", () => {
  it("新远端 show 与 list 成对携带策略字段并声明 session 时原样转发", async (t) => {
    const url = await listen(t, (req, res) => {
      // 客户端对动作引用整体编码后置于路径，这里还原为可读引用再匹配
      const path = decodeURIComponent(req.url ?? "");
      if (path.startsWith("/api/v2/actions?") || path === "/api/v2/actions") {
        return json(res, 200, [
          { id: "browser/open", description: "open", packageId: "browser", execution: "required", executionSource: "package", session: "open" },
          { id: "browser/click", description: "click", packageId: "browser", execution: "required", executionSource: "package", session: "use" },
          { id: "browser/parse-html", description: "parse", packageId: "browser", execution: "direct", executionSource: "action" },
        ]);
      }
      if (path === "/api/v2/actions/browser/fetch") {
        return json(res, 200, {
          id: "fetch",
          description: "fetch",
          packageId: "browser",
          inputSchema: { type: "object" },
          uses: ["browser/open"],
          execution: "prefer",
          executionSource: "action",
        });
      }
      if (path === "/api/v2/actions/browser/close") {
        return json(res, 200, { id: "close", description: "close", packageId: "browser", execution: "required", executionSource: "action", session: "close" });
      }
      return json(res, 404, { error: { code: "ACTION_NOT_FOUND", message: `unexpected ${path}` } });
    });

    const service = await connectActionDock(url, { allowInsecureHttp: true });
    try {
      const spec = await service.discovery.describeAction("browser/fetch");
      assert.equal(spec.id, "fetch");
      assert.equal(spec.packageId, "browser");
      assert.equal(spec.execution, "prefer");
      assert.equal(spec.executionSource, "action");
      assert.equal(spec.session, undefined);
      assert.equal("session" in spec, false);

      const close = await service.discovery.describeAction("browser/close");
      assert.equal(close.execution, "required");
      assert.equal(close.session, "close");

      const summaries = await service.discovery.listActions();
      assert.deepEqual(
        summaries.map((s) => [s.id, s.execution, s.executionSource, s.session]),
        [
          ["browser/open", "required", "package", "open"],
          ["browser/click", "required", "package", "use"],
          ["browser/parse-html", "direct", "action", undefined],
        ]
      );
    } finally {
      await service.close();
    }
  });

  it("旧远端缺字段时描述与列表均不出现策略与会话字段", async (t) => {
    const url = await listen(t, (_req, res) => {
      if ((_req.url ?? "").startsWith("/api/v2/actions?") || _req.url === "/api/v2/actions") {
        return json(res, 200, [{ id: "browser/open", description: "open", packageId: "browser" }]);
      }
      return json(res, 200, { id: "open", description: "open", packageId: "browser", uses: [] });
    });
    const service = await connectActionDock(url, { allowInsecureHttp: true });
    try {
      const spec = await service.discovery.describeAction("browser/open");
      assert.equal(spec.execution, undefined);
      assert.equal(spec.executionSource, undefined);
      assert.equal(spec.session, undefined);
      assert.equal("execution" in spec, false);
      assert.equal("executionSource" in spec, false);
      assert.equal("session" in spec, false);
      const [summary] = await service.discovery.listActions();
      assert.equal("execution" in summary, false);
      assert.equal("executionSource" in summary, false);
      assert.equal("session" in summary, false);
    } finally {
      await service.close();
    }
  });

  it("残缺或非法取值抛 PROTOCOL_UNSUPPORTED 并定位字段与动作引用", async (t) => {
    const url = await listen(t, (req, res) => {
      const path = decodeURIComponent(req.url ?? "");
      if (path === "/api/v2/actions/browser/only-execution") {
        return json(res, 200, { id: "only-execution", packageId: "browser", execution: "required" });
      }
      if (path === "/api/v2/actions/browser/bad-source") {
        return json(res, 200, { id: "bad-source", packageId: "browser", execution: "required", executionSource: "manifest" });
      }
      if (path === "/api/v2/actions/browser/bad-session") {
        return json(res, 200, { id: "bad-session", packageId: "browser", execution: "required", executionSource: "package", session: "resume" });
      }
      if (path === "/api/v2/actions/browser/null-session") {
        return json(res, 200, { id: "null-session", packageId: "browser", execution: "required", executionSource: "package", session: null });
      }
      if (path.startsWith("/api/v2/actions?") || path === "/api/v2/actions") {
        return json(res, 200, [{ id: "browser/open", packageId: "browser", execution: "sometimes" }]);
      }
      return json(res, 404, { error: { code: "ACTION_NOT_FOUND", message: "unexpected" } });
    });
    const service = await connectActionDock(url, { allowInsecureHttp: true });
    try {
      await assert.rejects(
        () => service.discovery.describeAction("browser/only-execution"),
        (err: unknown) =>
          err instanceof ActionDockError &&
          err.code === PROTOCOL_UNSUPPORTED &&
          err.details.field === "executionSource" &&
          err.details.actionRef === "browser/only-execution"
      );
      await assert.rejects(
        () => service.discovery.describeAction("browser/bad-source"),
        (err: unknown) =>
          err instanceof ActionDockError &&
          err.code === PROTOCOL_UNSUPPORTED &&
          err.details.field === "executionSource"
      );
      await assert.rejects(
        () => service.discovery.describeAction("browser/bad-session"),
        (err: unknown) =>
          err instanceof ActionDockError &&
          err.code === PROTOCOL_UNSUPPORTED &&
          err.details.field === "session" &&
          err.details.actionRef === "browser/bad-session",
        "会话角色非法时不把未校验的值当作有效元数据"
      );
      await assert.rejects(
        () => service.discovery.describeAction("browser/null-session"),
        (err: unknown) =>
          err instanceof ActionDockError && err.code === PROTOCOL_UNSUPPORTED && err.details.field === "session",
        "显式 null 不视为缺省"
      );
      await assert.rejects(
        () => service.discovery.listActions(),
        (err: unknown) =>
          err instanceof ActionDockError &&
          err.code === PROTOCOL_UNSUPPORTED &&
          err.details.field === "execution" &&
          err.details.actionRef === "browser/open",
        "列表条目同样经边界校验，不以短名绕过"
      );
    } finally {
      await service.close();
    }
  });
});

describe("真实 HTTP 服务的执行策略端到端转发", () => {
  let server: ActionDockServerInstance | undefined;
  let service: ActionDockService | undefined;
  let client: ActionDockService | undefined;

  afterEach(async () => {
    await client?.close().catch(() => {});
    if (server) await Promise.resolve(server.stop()).catch(() => {});
    await service?.close().catch(() => {});
    server = undefined;
    service = undefined;
    client = undefined;
  });

  it("第三版清单经 HTTP describe 与 list 转发后保留有效策略、来源与会话角色", async () => {
    const pkg: PackageRuntimeOptions = {
      projectConfig: {
        schemaVersion: 3,
        id: "test.browser",
        name: "Browser",
        version: "1.1.0",
        execution: "required",
        actions: {
          open: { entry: "actions/open.ts", session: "open" },
          "parse-html": { entry: "actions/parse-html.ts", execution: "direct" },
        },
      },
      actions: {
        open: defineAction({ async run() { return { ok: true }; } }),
        "parse-html": defineAction({ async run() { return { ok: true }; } }),
      },
      inMemory: true,
    };
    service = await createActionDock({ runtimeOptions: pkg, inMemory: true });
    server = await startActionDockServer({
      service,
      port: 0,
      hostname: "127.0.0.1",
      enableManagement: false,
      packageAllowlist: ["*"],
    });
    client = await connectActionDock(server.url);

    const spec = await client.discovery.describeAction("test.browser/open");
    assert.equal(spec.execution, "required");
    assert.equal(spec.executionSource, "package");
    const direct = await client.discovery.describeAction("test.browser/parse-html");
    assert.equal(direct.execution, "direct");
    assert.equal(direct.executionSource, "action");
    assert.deepEqual(
      // 单包服务的列表条目沿用短名，所属包由 packageId 标识
      (await client.discovery.listActions()).map((s) => [s.id, s.packageId, s.execution, s.executionSource]).sort(),
      [
        ["open", "test.browser", "required", "package"],
        ["parse-html", "test.browser", "direct", "action"],
      ]
    );
  });
});
