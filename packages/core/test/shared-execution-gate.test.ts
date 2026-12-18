import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { defineAction } from "@actiondock/sdk";
import { ActionDockError } from "../src/errors";
import { connectActionDock } from "../src/service/factory";
import {
  buildSharedExecutionTarget,
  computeSourceDigest,
  parseSharedExecutionTarget,
  readSharedExecutionCapability,
  resolveManifestVersion,
  SHARED_EXECUTION_CAPABILITY,
} from "../src/service/shared-target";
import { computeDigest } from "../src/project/digest";
import { safeRealPath } from "../src/registry/package-conflict";
import { loadProjectConfig } from "../src/project/loader";
import { createMemoryHost, startTestHttpServer } from "./helpers/runtime-fixtures";
import { createFixturePackage, createTempDir, removeDir } from "./helpers/temp-package";
import { handleActionsRoutes } from "../src/server/routes";
import type {
  ActionDockServerInstance,
  RouteContext,
  SharedExecutionAcceptance,
  SharedExecutionGate,
  SharedExecutionRequest,
} from "../src/server";

interface GateCall {
  request: SharedExecutionRequest;
  acceptance: SharedExecutionAcceptance | undefined;
}

function createRecordingGate(options: {
  generationId?: string;
  fail?: (request: SharedExecutionRequest) => Error;
} = {}): { gate: SharedExecutionGate; calls: GateCall[] } {
  const calls: GateCall[] = [];
  const gate: SharedExecutionGate = {
    async accept<T>(request: SharedExecutionRequest, dispatch: (acceptance: SharedExecutionAcceptance) => Promise<T>) {
      if (options.fail) throw options.fail(request);
      const acceptance: SharedExecutionAcceptance = {
        generationId: options.generationId ?? "gen-test",
        version: request.target.version,
        manifestDigest: request.target.manifestDigest,
      };
      const result = await dispatch(acceptance);
      calls.push({ request, acceptance });
      return result;
    },
  };
  return { gate, calls };
}

describe("共享执行目标单一事实源", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) removeDir(tempDirs.pop());
  });

  it("按加载后的清单与真实路径构造目标，版本缺省采用 0.1.0，来源摘要等于 computeDigest({ realPath })", () => {
    const dir = createFixturePackage(createTempDir("ad-shared-target-"), {
      id: "pkg.shared",
      linkNodeModules: false,
      actions: { ping: { source: "export default { async run() { return { ok: true }; } };" } },
    });
    tempDirs.push(dir);
    // 清单缺省版本：移除 version 字段后经加载器补 0.1.0
    const manifestPath = join(dir, "actiondock.json");
    const raw = JSON.parse(readFileSync(manifestPath, "utf-8"));
    delete raw.version;
    writeFileSync(manifestPath, JSON.stringify(raw, null, 2));

    const config = loadProjectConfig(dir);
    assert.equal(resolveManifestVersion(config), "0.1.0");
    const target = buildSharedExecutionTarget({ instanceId: "inst-1", manifest: config, realPath: dir });
    assert.deepEqual(target, {
      instanceId: "inst-1",
      packageId: "pkg.shared",
      version: "0.1.0",
      manifestDigest: computeDigest(config),
      // 来源摘要建立在规范真实路径上（Windows 8.3 短名等别名不改变身份）
      sourceDigest: computeDigest({ realPath: safeRealPath(dir) }),
    });
    assert.equal(computeSourceDigest(dir), computeDigest({ realPath: safeRealPath(dir) }));
    assert.equal(computeSourceDigest(join(dir, "..", basename(dir))), computeSourceDigest(dir), "别名路径得到同一来源摘要");
  });

  it("能力读取只认精确等级 1：缺失、字符串、未知未来等级都返回 undefined", () => {
    assert.equal(readSharedExecutionCapability({ capabilities: { sharedExecution: 1 } }), 1);
    assert.equal(readSharedExecutionCapability({ capabilities: { sharedExecution: 2 } }), undefined);
    assert.equal(readSharedExecutionCapability({ capabilities: { sharedExecution: "1" } }), undefined);
    assert.equal(readSharedExecutionCapability({ capabilities: {} }), undefined);
    assert.equal(readSharedExecutionCapability({}), undefined);
    assert.equal(readSharedExecutionCapability(undefined), undefined);
  });

  it("严格解析 sharedTarget：拒绝缺失、错类型、非法摘要与附加字段", () => {
    const valid = {
      instanceId: "inst-1",
      packageId: "pkg.shared",
      version: "1.0.0",
      manifestDigest: `sha256-${"a".repeat(64)}`,
      sourceDigest: `sha256-${"b".repeat(64)}`,
    };
    assert.deepEqual(parseSharedExecutionTarget(valid), valid);

    const cases: Array<[unknown, string]> = [
      [undefined, "must be a JSON object"],
      [{ ...valid, packageId: 1 }, "sharedTarget.packageId must be a non-empty string"],
      [{ ...valid, instanceId: "" }, "sharedTarget.instanceId must be a non-empty string"],
      [{ ...valid, manifestDigest: "abc" }, "sharedTarget.manifestDigest must be a sha256 digest"],
      [{ ...valid, sourceDigest: `md5-${"b".repeat(32)}` }, "sharedTarget.sourceDigest must be a sha256 digest"],
      [{ ...valid, packageRoot: "/tmp/pkg" }, "rejects unsupported field(s): packageRoot"],
      [{ ...valid, extra: true }, "rejects unsupported field(s): extra"],
      [{ ...valid, packageId: "../escape" }, "sharedTarget.packageId is invalid"],
    ];
    for (const [value, fragment] of cases) {
      assert.throws(
        () => parseSharedExecutionTarget(value),
        (err: any) => err?.code === "INVALID_ARGUMENT" && String(err.message).includes(fragment),
        JSON.stringify(value)
      );
    }
  });
});

describe("本地宿主对 sharedTarget 的边界", () => {
  it("本地执行无法核对来源，携带 sharedTarget 时显式拒绝而不静默忽略", async () => {
    const host = await createMemoryHost([{ id: "pkg.shared", actions: { ping: defineAction({ run: () => ({ ok: true }) }) } }]);
    try {
      await assert.rejects(
        () => host.execution.run("pkg.shared/ping", {}, { sharedTarget: {
          instanceId: "inst-1",
          packageId: "pkg.shared",
          version: "1.0.0",
          manifestDigest: `sha256-${"a".repeat(64)}`,
          sourceDigest: `sha256-${"b".repeat(64)}`,
        } }),
        (err: any) => err?.code === "INVALID_ARGUMENT" && /only accepted by the remote shared service/.test(err.message)
      );
      await assert.rejects(
        () => host.execution.start("pkg.shared/ping", {}, { sharedTarget: {
          instanceId: "inst-1",
          packageId: "pkg.shared",
          version: "1.0.0",
          manifestDigest: `sha256-${"a".repeat(64)}`,
          sourceDigest: `sha256-${"b".repeat(64)}`,
        } }),
        (err: any) => err?.code === "INVALID_ARGUMENT"
      );
    } finally {
      await host.close();
    }
  });
});

describe("REST 共享执行目标受理", () => {
  let executions: number;
  let host: any;
  let server: ActionDockServerInstance | undefined;

  afterEach(async () => {
    if (server) {
      await server.stop();
      server = undefined;
    }
    host = undefined;
  });

  async function boot(gate?: SharedExecutionGate): Promise<string> {
    executions = 0;
    const ping = defineAction({
      run: () => {
        executions += 1;
        return { ok: true };
      },
    });
    host = await createMemoryHost([
      { id: "pkg.shared", actions: { ping } },
      { id: "pkg.other", actions: { ping } },
    ]);
    server = await startTestHttpServer(host, {
      instanceId: "inst-server",
      packageAllowlist: ["*"],
      sharedExecution: gate,
    });
    return server.url;
  }

  const targetFor = (packageId: string) => ({
    instanceId: "inst-server",
    packageId,
    version: "1.0.0",
    manifestDigest: `sha256-${"a".repeat(64)}`,
    sourceDigest: `sha256-${"b".repeat(64)}`,
  });

  it("未装配校验入口的服务不发布 sharedExecution，携带 sharedTarget 的请求按协议不支持拒绝且不执行动作", async () => {
    const url = await boot();
    const health = await (await fetch(`${url}/api/v2/health`)).json();
    assert.equal(health.ok, true);
    assert.equal("sharedExecution" in health.capabilities, false);

    const res = await fetch(`${url}/api/v2/actions/pkg.shared/ping/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ input: {}, sharedTarget: targetFor("pkg.shared") }),
    });
    assert.equal(res.status, 501);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, "PROTOCOL_UNSUPPORTED");
    assert.equal(body.error.details.phase, "control");
    assert.equal(executions, 0);
  });

  it("装配校验入口后 health 标记 sharedExecution:1，同步 run 与异步 start 都经入口受理并固定代次", async () => {
    const { gate, calls } = createRecordingGate({ generationId: "gen-fixed" });
    const url = await boot(gate);

    const health = await (await fetch(`${url}/api/v2/health`)).json();
    assert.equal(health.capabilities.sharedExecution, SHARED_EXECUTION_CAPABILITY);

    const syncRes = await fetch(`${url}/api/v2/actions/pkg.shared/ping/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ input: {}, sharedTarget: targetFor("pkg.shared") }),
    });
    assert.equal(syncRes.status, 200);
    const syncBody = await syncRes.json();
    assert.equal(syncBody.ok, true);
    assert.deepEqual(syncBody.data, { ok: true });

    const asyncRes = await fetch(`${url}/api/v2/actions/pkg.shared/ping/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ input: {}, sharedTarget: targetFor("pkg.shared") }),
    });
    assert.equal(asyncRes.status, 202);
    const asyncBody = await asyncRes.json();
    assert.equal(asyncBody.ok, true);
    assert.ok(asyncBody.runId);

    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].request.target, targetFor("pkg.shared"));
    assert.equal(calls[0].request.packageId, "pkg.shared");
    assert.equal(calls[0].request.actionId, "ping");
    assert.equal(calls[0].acceptance?.generationId, "gen-fixed");
    assert.equal(executions, 2);
  });

  it("共享目标只接受回环对端：非回环连接在解析入口前按协议不支持拒绝，IPv4 映射 IPv6 回环放行", async () => {
    const { gate, calls } = createRecordingGate();
    await boot(gate);
    const target = targetFor("pkg.shared");
    const invoke = async (peerAddress: string | undefined) => {
      const req = new Request("http://127.0.0.1/api/v2/actions/pkg.shared/ping/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input: {}, sharedTarget: target }),
      });
      const ctx: RouteContext = {
        req,
        url: new URL(req.url),
        pathname: new URL(req.url).pathname,
        corsHeaders: {},
        projectRoot: null,
        service: host,
        options: { sharedExecution: gate },
        activePolicy: { packageAllowlist: ["*"] },
        peerAddress,
      };
      const res = (await handleActionsRoutes(ctx))!;
      return { status: res.status, body: await res.json() };
    };

    const remote = await invoke("10.1.2.3");
    assert.equal(remote.status, 501);
    assert.equal(remote.body.error.code, "PROTOCOL_UNSUPPORTED");
    assert.match(remote.body.error.message, /loopback/);
    assert.equal(calls.length, 0);

    const mapped = await invoke("::ffff:127.0.0.1");
    assert.equal(mapped.status, 200);
    assert.equal(mapped.body.ok, true);
    assert.equal(calls.length, 1);
  });

  it("非法字段、包标识不符与入口拒绝都在业务执行前返回结构化错误", async () => {
    const { gate, calls } = createRecordingGate({
      fail: (request) =>
        new ActionDockError(
          "PACKAGE_ID_CONFLICT",
          `source mismatch for ${request.packageId}`,
          { packageId: request.packageId, phase: "control" },
          undefined,
          "核对包来源"
        ),
    });
    const url = await boot(gate);

    const post = (body: unknown, ref = "pkg.shared/ping") =>
      fetch(`${url}/api/v2/actions/${ref}/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    const extra = await post({ input: {}, sharedTarget: { ...targetFor("pkg.shared"), packageRoot: "/x" } });
    assert.equal(extra.status, 400);
    assert.equal((await extra.json()).error.code, "INVALID_ARGUMENT");

    const badDigest = await post({ input: {}, sharedTarget: { ...targetFor("pkg.shared"), sourceDigest: "nope" } });
    assert.equal(badDigest.status, 400);

    // 包标识与动作引用不一致：拒绝，入口未被调用
    const mismatch = await post({ input: {}, sharedTarget: targetFor("pkg.other") });
    assert.equal(mismatch.status, 400);
    assert.match((await mismatch.json()).error.message, /does not match the requested action/);
    assert.equal(calls.length, 0);
    assert.equal(executions, 0);

    // 入口拒绝：保留错误码、标识与修复提示
    const rejected = await post({ input: {}, sharedTarget: targetFor("pkg.shared") });
    assert.equal(rejected.status, 409);
    const rejectedBody = await rejected.json();
    assert.equal(rejectedBody.ok, false);
    assert.equal(rejectedBody.runId, "");
    assert.equal(rejectedBody.error.code, "PACKAGE_ID_CONFLICT");
    assert.equal(rejectedBody.error.details.phase, "control");
    assert.equal(rejectedBody.error.hint, "核对包来源");
    assert.equal(executions, 0);

    // 未携带 sharedTarget 的普通调用不受影响
    const plain = await post({ input: {} });
    assert.equal(plain.status, 200);
    assert.equal((await plain.json()).data.ok, true);
    assert.equal(executions, 1);
  });

  it("connectActionDock 的 execution.run/start 原样传递 sharedTarget，普通调用不附带该字段", async () => {
    const { gate, calls } = createRecordingGate();
    const url = await boot(gate);
    const service = await connectActionDock(url);

    const result = await service.execution.run("pkg.shared/ping", {}, { sharedTarget: targetFor("pkg.shared") });
    assert.equal(result.ok, true, JSON.stringify(result));
    const ticket = await service.execution.start("pkg.shared/ping", {}, { sharedTarget: targetFor("pkg.shared") });
    assert.equal(ticket.status, "running");
    assert.equal((await ticket.result!)?.ok, true);
    assert.equal(calls.length, 2);

    const plain = await service.execution.run("pkg.shared/ping", {});
    assert.equal(plain.ok, true);
    assert.equal(calls.length, 2, "普通调用不经过共享入口");
    await service.close();
  });
});
