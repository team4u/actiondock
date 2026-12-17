import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempDisposable } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  createServerRegistryRecord,
  readServerRecord,
  writeServerRecord,
} from "@actiondock/core/server";
import { CLI_VERSION, main } from "../src/index";

function sendJson(response: ServerResponse, payload: object, status = 200): void {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(payload));
}

async function setup(
  t: TestContext,
  handle: (request: IncomingMessage, response: ServerResponse) => void,
  name = "local-shared"
) {
  const home = await mkdtempDisposable(join(tmpdir(), "actiondock-serve-management-"));
  const server = createServer(handle);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await home.remove();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const record = createServerRegistryRecord({ name, url: `http://127.0.0.1:${address.port}`, token: "control-test-token" });
  const registryOptions = { customHome: home.path };
  await writeServerRecord(record, registryOptions);

  return {
    record,
    readRecord: () => readServerRecord(name, registryOptions),
    async run(...args: string[]) {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const exitCode = await main(["serve", ...args], undefined, {
        ...registryOptions,
        stdout: (message) => stdout.push(message),
        stderr: (message) => stderr.push(message),
      });
      return { exitCode, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
    },
  };
}

const changes = { added: [], reloaded: ["demo.pkg"], removed: [], unchanged: [] };

test("serve status reads and renders the control snapshot during draining", async (t) => {
  let status = {
    ok: true,
    instanceId: "",
    state: "draining",
    version: "2.0.0",
    uptime: 45.5,
    packages: 3,
    actions: 8,
    activeRuns: 2,
    activeRequests: 4,
    activeStreams: 1,
    mcpSessions: 5,
    reloadMode: "version",
    lastReloadAt: "2026-01-01T00:00:00.000Z",
    reloadFailures: [{ packageId: "demo.pkg", message: "could not load action" }, { message: "invalid manifest" }],
    idleGraceMs: 60_000,
    idleSince: Date.now(),
  };
  const requests: unknown[] = [];
  const fixture = await setup(t, (req, res) => {
    requests.push([req.method, req.url, req.headers.authorization]);
    if (req.url === "/_control/status") sendJson(res, status);
    else sendJson(res, { ok: false }, 503);
  });
  status.instanceId = fixture.record.instanceId;
  const json = await fixture.run("status", "--json");
  assert.equal(json.exitCode, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), { ...status, cliVersion: CLI_VERSION, versionMismatch: status.version !== CLI_VERSION });
  assert.deepEqual(requests, [["GET", "/_control/status", `Bearer ${fixture.record.token}`]]);

  const human = await fixture.run("status", "local-shared");
  assert.equal(human.exitCode, 0, human.stderr);
  assert.match(human.stdout, /local-shared.*draining/);
  assert.match(human.stdout, /Active runs: 2, requests: 4, streams: 1, MCP sessions: 5/);
  assert.match(human.stdout, /demo\.pkg: could not load action/);
  assert.match(human.stdout, /invalid manifest/);
  assert.match(human.stdout, /60000ms grace, \d+ms remaining/);

  status = { ...status, instanceId: "another-instance" };
  const mismatch = await fixture.run("status", "--json");
  assert.equal(mismatch.exitCode, 1);
  assert.match(JSON.parse(mismatch.stdout).error.message, /different server instance/);
});

test("serve reload reports partial failures and unavailable package reloads", async (t) => {
  const upstreams = { ...changes, missingSnapshots: [] };
  const partial = {
    ok: true,
    packages: { ...changes, failed: [{ packageId: "broken.pkg", message: "bad action" }] },
    upstreams,
  };
  let reply: object = partial;
  const bodies: string[] = [];
  const fixture = await setup(t, (req, res) => {
    if (req.url === "/health") {
      sendJson(res, { instanceId: fixture.record.instanceId });
      return;
    }
    assert.equal(req.url, "/_control/reload");
    assert.equal(req.method, "POST");
    let body = "";
    req.setEncoding("utf8").on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      bodies.push(body);
      sendJson(res, reply);
    });
  }, "dev-server");

  const broken = await fixture.run("reload", "dev-server", "--json");
  assert.equal(broken.exitCode, 1);
  const brokenJson = JSON.parse(broken.stdout);
  assert.equal(brokenJson.ok, false);
  assert.match(brokenJson.error.message, /broken\.pkg: bad action/);
  assert.deepEqual(brokenJson.error.details, partial);
  assert.deepEqual(bodies, ["{}"]);

  reply = { ok: true, upstreams };
  const unavailable = await fixture.run("reload", "dev-server", "-P", "demo.pkg", "--json");
  assert.equal(unavailable.exitCode, 1);
  assert.equal(JSON.parse(unavailable.stdout).error.code, "CAPABILITY_UNAVAILABLE");
  assert.deepEqual(JSON.parse(bodies[1]), { packageId: "demo.pkg" });

  reply = { ok: true, packages: { ...changes, failed: [] }, upstreams };
  const reloaded = await fixture.run("reload", "dev-server", "-P", "demo.pkg", "--json");
  assert.equal(reloaded.exitCode, 0, reloaded.stderr);
  assert.deepEqual(JSON.parse(reloaded.stdout), { ...reply, name: "dev-server", url: fixture.record.url });

  const unsupportedPackage = await fixture.run("reload", "dev-server", "-P", "static.pkg", "--json");
  assert.equal(unsupportedPackage.exitCode, 1);
  assert.match(JSON.parse(unsupportedPackage.stdout).error.message, /static\.pkg.*not handled/);

  reply = { ok: true, packages: { ...changes, failed: [] }, upstreams: { ...upstreams, missingSnapshots: ["example"] } };
  const missingSnapshot = await fixture.run("reload", "dev-server", "--json");
  assert.equal(missingSnapshot.exitCode, 1);
  assert.equal(JSON.parse(missingSnapshot.stdout).error.code, "UPSTREAM_SNAPSHOT_MISSING");
});

test("serve stop retains a live record when the initial health check times out", async (t) => {
  const paths: Array<string | undefined> = [];
  const fixture = await setup(t, (req) => { paths.push(req.url); });
  const result = await fixture.run("stop", "--json");
  assert.equal(result.exitCode, 1);
  assert.equal(JSON.parse(result.stdout).error.details.reason, "health_unreachable");
  assert.deepEqual(paths, ["/health"]);
  assert.deepEqual(await fixture.readRecord(), fixture.record);
});

test("serve stop refuses an instance mismatch without removing the live registry record", async (t) => {
  const paths: Array<string | undefined> = [];
  const fixture = await setup(t, (req, res) => {
    paths.push(req.url);
    sendJson(res, { instanceId: "another-instance" });
  });
  const result = await fixture.run("stop", "--json");
  assert.equal(result.exitCode, 1);
  assert.equal(JSON.parse(result.stdout).error.details.reason, "instance_mismatch");
  assert.deepEqual(paths, ["/health"]);
  assert.deepEqual(await fixture.readRecord(), fixture.record);
});

test("serve stop reports draining while the process lives and health checks fail after acknowledgement", async (t) => {
  let stopRequests = 0;
  const fixture = await setup(t, (req, res) => {
    if (req.url === "/health") {
      if (stopRequests === 0) sendJson(res, { instanceId: fixture.record.instanceId });
      else sendJson(res, { ok: false }, 503);
      return;
    }
    assert.equal(req.url, "/_control/stop");
    assert.equal(req.method, "POST");
    stopRequests += 1;
    sendJson(res, { ok: true, stopping: true });
  });
  const result = await fixture.run("stop", "--json");
  assert.equal(result.exitCode, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    ok: true, name: "local-shared", pid: fixture.record.pid, stopped: false, stopping: true,
  });
  assert.equal(stopRequests, 1);
  assert.deepEqual(await fixture.readRecord(), fixture.record);
});

test("serve stop returns SERVICE_RESULT_UNKNOWN when the control connection drops", async (t) => {
  let stopRequests = 0;
  const fixture = await setup(t, (req, res) => {
    if (req.url === "/health") {
      sendJson(res, { instanceId: fixture.record.instanceId });
      return;
    }
    assert.equal(req.url, "/_control/stop");
    stopRequests += 1;
    req.socket.destroy();
  });
  const result = await fixture.run("stop", "--json");
  assert.equal(result.exitCode, 1);
  assert.equal(JSON.parse(result.stdout).error.code, "SERVICE_RESULT_UNKNOWN");
  assert.equal(stopRequests, 1);
  assert.deepEqual(await fixture.readRecord(), fixture.record);
});

test("serve stop cleans up stale records with a confirmed dead PID", async (t) => {
  const fixture = await setup(t, () => assert.fail("A dead PID must never receive a control request"));
  const kill = process.kill.bind(process);
  t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
    if (pid === fixture.record.pid && signal === 0) {
      throw Object.assign(new Error("Process does not exist"), { code: "ESRCH" });
    }
    return kill(pid, signal);
  });
  const result = await fixture.run("stop", "--json");
  assert.equal(result.exitCode, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    ok: true, name: "local-shared", stopped: true, wasStale: true, reason: "pid_dead",
  });
  assert.equal(await fixture.readRecord(), undefined);
});
