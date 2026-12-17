import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  discoverReusableServer,
  LOCAL_SHARED_SERVER_NAME,
  resolveServerLogPath,
} from "@actiondock/core/server";

/**
 * 第三阶段验收：真实共享实例上的 MCP 会话（宿主锚点 1cd0a0b8、CLI 锚点 9af28e03）。
 *
 * 场景：
 * - 默认视图的 MCP 客户端经 flat 工具 open 创建会话（真实受管 Node 进程，不访问网络，可安全回收）；
 * - 同一服务上 REST 与 CLI `--session` 续用同一会话，计数递增且 pid 不变；
 * - 包有新版本时租约阻止换代，续用仍落在原代次；
 * - 另一命名视图与匿名调用被拒绝且无副作用：异属会话与不存在的会话经 REST 与 MCP 返回完全相同的
 *   NOT_FOUND 防枚举，匿名由鉴权先拒绝，错误可定位且不回显会话标识；
 * - 关闭后会话不能续用，进程真实退出。
 */

const cliPath = resolve(import.meta.dirname, "../../cli/bin/ad.js");
const fixtureDir = resolve(import.meta.dirname, "fixtures/session-node");
const rootNodeModules = resolve(import.meta.dirname, "../../../node_modules");
const PACKAGE_ID = "session.node";
const OTHER_VIEW = { name: "ops", token: "ops-view-token-3f9a7c2e" };

interface ToolResult {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
}

interface ExecutionEnvelope {
  ok: boolean;
  runId?: string;
  data?: Record<string, unknown>;
  error?: { code: string; message: string; details?: Record<string, unknown>; hint?: string };
}

function runCli(args: string[], options: { cwd: string; customHome: string }) {
  return new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolveRun) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: options.cwd,
      env: { ...process.env, ACTIONDOCK_HOME: options.customHome },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("close", (code) =>
      resolveRun({ exitCode: code ?? 1, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") })
    );
    child.on("error", (err) => {
      stderr.push(Buffer.from(`[spawn error] ${err.message}`));
      resolveRun({ exitCode: 1, stdout: "", stderr: Buffer.concat(stderr).toString("utf8") });
    });
  });
}

async function waitForSharedAlive(customHome: string, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await discoverReusableServer(LOCAL_SHARED_SERVER_NAME, { customHome });
    if (found.alive) return found.record;
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error("Timed out waiting for local-shared to become alive");
}

function parseSseMessages(rawText: string): unknown[] {
  const messages: unknown[] = [];
  for (const block of rawText.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("\n");
    if (!data) continue;
    try {
      messages.push(JSON.parse(data));
    } catch {
      // 忽略非 JSON 的 SSE 帧
    }
  }
  return messages;
}

/** 最小 MCP 2025-11-25 HTTP 客户端：initialize 取得会话标识后以 POST 发送请求，兼容 JSON 与 SSE 响应 */
class McpHttpClient {
  private nextId = 0;
  private mcpSessionId?: string;
  private readonly endpoint: string;
  private readonly token?: string;

  constructor(endpoint: string, token?: string) {
    this.endpoint = endpoint;
    this.token = token;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
      ...(this.mcpSessionId ? { "Mcp-Session-Id": this.mcpSessionId } : {}),
      ...extra,
    };
  }

  private async post(body: Record<string, unknown>) {
    const res = await fetch(this.endpoint, { method: "POST", headers: this.headers(), body: JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, mcpSessionId: res.headers.get("mcp-session-id"), text };
  }

  private parse(text: string): any {
    const messages = parseSseMessages(text);
    if (messages.length > 0) return messages[messages.length - 1];
    return text ? JSON.parse(text) : null;
  }

  async initialize() {
    const init = await this.post({
      jsonrpc: "2.0",
      id: ++this.nextId,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "session-acceptance", version: "1.0" } },
    });
    assert.equal(init.status, 200, `MCP initialize failed: ${init.status} ${init.text}`);
    this.mcpSessionId = init.mcpSessionId ?? undefined;
    assert.ok(this.mcpSessionId, "initialize must issue Mcp-Session-Id");
    const initialized = await this.post({ jsonrpc: "2.0", method: "notifications/initialized" });
    assert.ok(initialized.status < 300, `notifications/initialized failed: ${initialized.status}`);
  }

  async request(method: string, params: Record<string, unknown> = {}): Promise<any> {
    assert.ok(this.mcpSessionId, "call initialize() first");
    const response = await this.post({ jsonrpc: "2.0", id: ++this.nextId, method, params });
    assert.equal(response.status, 200, `${method} failed: ${response.status} ${response.text}`);
    const message = this.parse(response.text);
    assert.ok(message, `${method} returned no JSON-RPC message`);
    assert.strictEqual(message.error, undefined, `${method} returned a JSON-RPC error: ${JSON.stringify(message.error)}`);
    return message.result;
  }
}

function parseToolResult(result: ToolResult): ExecutionEnvelope {
  assert.ok(result.content[0]?.text, "tool result must carry text content");
  return JSON.parse(result.content[0].text);
}

async function restRun(
  baseUrl: string,
  token: string | undefined,
  actionId: string,
  body: Record<string, unknown>
): Promise<{ status: number; json: ExecutionEnvelope }> {
  const res = await fetch(`${baseUrl}/api/v2/actions/${encodeURIComponent(actionId)}/run`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Connection: "close",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as ExecutionEnvelope };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function waitProcessExit(pid: number, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  return !isProcessAlive(pid);
}

describe("第三阶段验收：真实共享实例上的 MCP 会话", () => {
  let tempDir: string;
  let fakeHome: string;
  let workspaceDir: string;
  let packageDir: string;
  let serveProc: ChildProcess | undefined;
  let baseUrl = "";
  let defaultToken = "";
  /** 用例中创建的受管进程，收尾时若仍存活按其自身回报的 pid 回收 */
  let spawnedSessionPid: number | undefined;
  /** 仍持有的会话：收尾时先经服务释放租约，由宿主按句柄停止进程 */
  let activeSession: { sessionId: string } | undefined;
  /** 全部失败信封的原文，统一断言不回显会话标识 */
  const errorTexts: string[] = [];

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "actiondock-mcp-session-"));
    fakeHome = join(tempDir, "home");
    workspaceDir = join(tempDir, "workspace");
    packageDir = join(workspaceDir, PACKAGE_ID);
    mkdirSync(fakeHome, { recursive: true });
    // 复制固定夹具到临时工作区：版本提升与换代不影响仓库内文件
    cpSync(fixtureDir, packageDir, { recursive: true });
    if (existsSync(rootNodeModules)) {
      symlinkSync(rootNodeModules, join(packageDir, "node_modules"), "junction");
    }

    // 登记包来源：共享服务默认扫描已链接的包，CLI --shared 也只接受当前环境已登记的唯一来源
    const link = await runCli(["link", packageDir], { cwd: tempDir, customHome: fakeHome });
    assert.strictEqual(link.exitCode, 0, link.stderr);

    // 配置命名视图后默认视图不再隐式放行全部包：显式为默认视图授予会话包并保留共享令牌，
    // 另一命名视图使用独立令牌，用于验证不同主体不能续用他人会话
    const views = JSON.stringify({
      default: { packageAllowlist: [PACKAGE_ID] },
      [OTHER_VIEW.name]: { token: OTHER_VIEW.token, packageAllowlist: [PACKAGE_ID] },
    });
    serveProc = spawn(
      process.execPath,
      [cliPath, "serve", "--shared", "--views", views, "--log-file", resolveServerLogPath(LOCAL_SHARED_SERVER_NAME, fakeHome)],
      { cwd: tempDir, env: { ...process.env, ACTIONDOCK_HOME: fakeHome }, stdio: ["ignore", "pipe", "pipe"] }
    );
    const record = await waitForSharedAlive(fakeHome);
    baseUrl = record.url;
    defaultToken = record.token;
  });

  after(async () => {
    // 用例中途失败时仍可能持有会话：先经服务释放租约，宿主按句柄停止受管进程
    if (activeSession && baseUrl) {
      try {
        await restRun(baseUrl, defaultToken, `${PACKAGE_ID}/close`, { input: {}, sessionId: activeSession.sessionId });
      } catch {
        // 实例可能已退出
      }
    }
    try {
      await runCli(["serve", "stop", LOCAL_SHARED_SERVER_NAME, "--json"], { cwd: tempDir, customHome: fakeHome });
    } catch {
      // 尽力而为：实例可能已退出
    }
    if (serveProc?.pid && !serveProc.killed) {
      serveProc.kill("SIGTERM");
    }
    // 最后兜底：只回收本用例夹具进程自己回报的 pid，不按名称或猜测回收
    if (spawnedSessionPid !== undefined && isProcessAlive(spawnedSessionPid)) {
      try {
        process.kill(spawnedSessionPid, "SIGTERM");
      } catch {
        // 进程可能恰好退出
      }
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 200));
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 3 });
  });

  it("默认视图的 MCP 会话可经 REST 与 CLI 续用，其他视图与匿名被拒绝且无副作用，关闭后不能续用", { timeout: 90_000 }, async () => {
    const health = (await (await fetch(`${baseUrl}/health`, { headers: { Authorization: `Bearer ${defaultToken}` } })).json()) as {
      capabilities?: Record<string, unknown>;
    };
    assert.strictEqual(health.capabilities?.sessionLeases, 1, "shared service must publish sessionLeases: 1");

    // 默认视图的 MCP 客户端：flat 工具按会话角色暴露保留参数
    const mcp = new McpHttpClient(`${baseUrl}/mcp`, defaultToken);
    await mcp.initialize();
    const tools = (await mcp.request("tools/list")).tools as Array<{
      name: string;
      inputSchema: Record<string, unknown>;
    }>;
    const byName = new Map(tools.map((tool) => [tool.name, tool.inputSchema]));
    assert.ok(byName.has("open") && byName.has("use") && byName.has("close"));
    assert.deepStrictEqual((byName.get("use")!.required as string[]).sort(), ["cursor", "line", "sessionId"]);
    assert.deepStrictEqual(byName.get("close")!.required, ["sessionId"]);
    assert.strictEqual((byName.get("open")!.properties as Record<string, unknown>).sessionId, undefined);

    // 创建会话
    const opened = parseToolResult(await mcp.request("tools/call", { name: "open", arguments: {} }));
    assert.strictEqual(opened.ok, true, JSON.stringify(opened));
    const sessionId = opened.data!.sessionId as string;
    assert.ok(typeof sessionId === "string" && sessionId.length > 0);
    activeSession = { sessionId };
    let cursor = opened.data!.cursor as string;
    assert.ok(typeof cursor === "string" && cursor.length > 0);

    // 同一服务的 REST 入口续用：计数递增并返回原进程 pid
    const httpUse = await restRun(baseUrl, defaultToken, `${PACKAGE_ID}/use`, { input: { line: "http", cursor }, sessionId });
    assert.strictEqual(httpUse.status, 200, JSON.stringify(httpUse.json));
    assert.strictEqual(httpUse.json.ok, true, JSON.stringify(httpUse.json));
    assert.strictEqual(httpUse.json.data!.count, 1);
    assert.strictEqual(httpUse.json.data!.echo, "http");
    const sessionPid = httpUse.json.data!.pid as number;
    spawnedSessionPid = sessionPid;
    cursor = httpUse.json.data!.cursor as string;
    assert.ok(isProcessAlive(sessionPid));

    // CLI --session 只连接已有实例续用：计数继续递增，仍是同一进程
    const cliUse = await runCli(
      ["run", `${PACKAGE_ID}/use`, "--session", sessionId, "--shared", "--json", "--input", JSON.stringify({ line: "cli", cursor })],
      { cwd: tempDir, customHome: fakeHome }
    );
    assert.strictEqual(cliUse.exitCode, 0, cliUse.stderr);
    const cliJson = JSON.parse(cliUse.stdout) as ExecutionEnvelope;
    assert.strictEqual(cliJson.ok, true, cliUse.stdout);
    assert.strictEqual(cliJson.data!.count, 2);
    assert.strictEqual(cliJson.data!.pid, sessionPid);
    // CLI 输出不含会话标识本身
    assert.ok(!cliUse.stdout.includes(sessionId) && !cliUse.stderr.includes(sessionId));
    cursor = cliJson.data!.cursor as string;

    // 包有新版本：有效租约阻止换代，续用仍落在原代次与原进程
    const manifestPath = join(packageDir, "actiondock.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, version: "1.1.0" }, null, 2));
    const reload = await runCli(["serve", "reload", LOCAL_SHARED_SERVER_NAME, "--json"], { cwd: tempDir, customHome: fakeHome });
    assert.strictEqual(reload.exitCode, 0, reload.stderr);
    assert.strictEqual((JSON.parse(reload.stdout) as { ok: boolean }).ok, true, reload.stdout);
    const status = JSON.parse((await runCli(["serve", "status", "--json"], { cwd: tempDir, customHome: fakeHome })).stdout) as {
      leases: { active: number };
      pendingUpdates: Array<{ packageId: string }>;
    };
    assert.strictEqual(status.leases.active, 1);
    assert.deepStrictEqual(status.pendingUpdates.map((item) => item.packageId), [PACKAGE_ID], "有效租约把换代记为待更新");

    // 待换代期间：REST 续用与本地已是新版本的 CLI --session 续用都经宿主校验落在原代次与原进程
    const afterReload = await restRun(baseUrl, defaultToken, `${PACKAGE_ID}/use`, { input: { line: "after-reload", cursor }, sessionId });
    assert.strictEqual(afterReload.json.ok, true, JSON.stringify(afterReload.json));
    assert.strictEqual(afterReload.json.data!.count, 3);
    assert.strictEqual(afterReload.json.data!.pid, sessionPid);
    cursor = afterReload.json.data!.cursor as string;
    const cliAfterReload = await runCli(
      ["run", `${PACKAGE_ID}/use`, "--session", sessionId, "--shared", "--json", "--input", JSON.stringify({ line: "cli-after-reload", cursor })],
      { cwd: tempDir, customHome: fakeHome }
    );
    assert.strictEqual(cliAfterReload.exitCode, 0, cliAfterReload.stderr);
    const cliAfterReloadJson = JSON.parse(cliAfterReload.stdout) as ExecutionEnvelope;
    assert.strictEqual(cliAfterReloadJson.ok, true, cliAfterReload.stdout);
    assert.strictEqual(cliAfterReloadJson.data!.count, 4);
    assert.strictEqual(cliAfterReloadJson.data!.pid, sessionPid);
    cursor = cliAfterReloadJson.data!.cursor as string;

    // 另一命名视图持有不同主体：与对当前主体不存在的会话返回完全相同的错误，杜绝按错误差异枚举会话标识
    const otherView = new McpHttpClient(`${baseUrl}/views/${OTHER_VIEW.name}/mcp`, OTHER_VIEW.token);
    await otherView.initialize();
    const otherTools = (await otherView.request("tools/list")).tools as Array<{ name: string }>;
    assert.ok(otherTools.some((tool) => tool.name === "use"), "named view must see the session package");
    const otherUse = parseToolResult(await otherView.request("tools/call", { name: "use", arguments: { line: "ops", cursor, sessionId } }));
    errorTexts.push(JSON.stringify(otherUse));
    assert.strictEqual(otherUse.ok, false);
    assert.strictEqual(otherUse.error!.code, "NOT_FOUND");
    assert.strictEqual(otherUse.error!.details?.reason, "session-not-found");
    assert.strictEqual(otherUse.error!.details?.sessionRole, "use");

    const otherViewRest = await restRun(`${baseUrl}/views/${OTHER_VIEW.name}`, OTHER_VIEW.token, `${PACKAGE_ID}/use`, { input: { line: "ops", cursor }, sessionId });
    errorTexts.push(JSON.stringify(otherViewRest.json));
    assert.strictEqual(otherViewRest.status, 404);
    const bogus = await restRun(baseUrl, defaultToken, `${PACKAGE_ID}/use`, { input: { line: "late", cursor }, sessionId: "lease-bogus-xyz" });
    errorTexts.push(JSON.stringify(bogus.json));
    assert.strictEqual(bogus.json.ok, false);
    assert.strictEqual(bogus.status, 404);
    // 异属会话、不存在的会话与经 MCP 的异属续用：错误码、消息、细节与提示逐字相同
    assert.deepStrictEqual(otherViewRest.json.error, bogus.json.error);
    assert.deepStrictEqual(otherUse.error, bogus.json.error);
    assert.ok(!JSON.stringify([otherViewRest.json, otherUse]).includes(sessionId));
    assert.ok(!JSON.stringify([otherViewRest.json, bogus.json, otherUse]).includes("lease-bogus-xyz"));

    // 匿名调用在鉴权层被拒，到不了会话逻辑
    const anonymous = await restRun(baseUrl, undefined, `${PACKAGE_ID}/use`, { input: { line: "anon", cursor }, sessionId });
    errorTexts.push(JSON.stringify(anonymous.json));
    assert.equal(anonymous.status, 401);

    // 被拒的两次续用没有副作用：计数只前进一次
    const nextUse = await restRun(baseUrl, defaultToken, `${PACKAGE_ID}/use`, { input: { line: "legit", cursor }, sessionId });
    assert.strictEqual(nextUse.json.ok, true, JSON.stringify(nextUse.json));
    assert.strictEqual(nextUse.json.data!.count, 5);
    cursor = nextUse.json.data!.cursor as string;

    // 关闭会话：进程真实停止，之后不能续用
    const closed = parseToolResult(await mcp.request("tools/call", { name: "close", arguments: { sessionId } }));
    assert.strictEqual(closed.ok, true, JSON.stringify(closed));
    assert.strictEqual(closed.data!.released, true);
    assert.strictEqual(closed.data!.reason, "released");
    assert.ok(await waitProcessExit(sessionPid), "session process must exit after close");
    activeSession = undefined;
    spawnedSessionPid = undefined;

    // 延期换代可能在任一入口拒绝续用之前完成。
    const closedSessionReason = /^(released|generation-retired)$/;
    const useAfterClose = await restRun(baseUrl, defaultToken, `${PACKAGE_ID}/use`, { input: { line: "late", cursor }, sessionId });
    errorTexts.push(JSON.stringify(useAfterClose.json));
    assert.strictEqual(useAfterClose.json.ok, false);
    assert.strictEqual(useAfterClose.json.error!.code, "INVALID_STATE");
    assert.match(String(useAfterClose.json.error!.details?.reason), closedSessionReason);

    const mcpUseAfterClose = parseToolResult(await mcp.request("tools/call", { name: "use", arguments: { line: "late", cursor, sessionId } }));
    errorTexts.push(JSON.stringify(mcpUseAfterClose));
    assert.strictEqual(mcpUseAfterClose.ok, false);
    assert.strictEqual(mcpUseAfterClose.error!.code, "INVALID_STATE");
    assert.match(String(mcpUseAfterClose.error!.details?.reason), closedSessionReason);

    for (const text of errorTexts) {
      assert.ok(!text.includes(sessionId), `error payload must not echo the session reference: ${text}`);
    }
  });
});
