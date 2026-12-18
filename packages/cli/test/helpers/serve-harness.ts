import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { linkPackage } from "@actiondock/core/registry";

export const CLI_PATH = resolve(import.meta.dirname, "../../bin/ad.js");
const ROOT_NODE_MODULES = resolve(import.meta.dirname, "../../../../node_modules");

export interface StartServeOptions {
  args: string[];
  cwd: string;
  env?: Record<string, string | undefined>;
  host?: string;
  port?: number;
  healthToken?: string;
  healthPath?: string;
  readyWhen?: (stdout: string, stderr: string) => boolean;
  timeoutMs?: number;
}

export interface ServeHandle {
  url: string;
  port: number;
  proc: ChildProcess;
  stdout: () => string;
  stderr: () => string;
  stop: () => Promise<void>;
}

export interface McpHttpResponse {
  status: number;
  data: any;
  sessionId: string | null;
  rawText: string;
}

export interface ServeActionFixture {
  entry?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  source?: string;
  run?: string;
}

export interface ServePlaybookFixture {
  entry?: string;
  description?: string;
  content: string;
}

export interface ServePackageSpec {
  id: string;
  name?: string;
  version?: string;
  actions?: Record<string, ServeActionFixture>;
  playbooks?: Record<string, ServePlaybookFixture>;
  config?: Record<string, unknown>;
  server?: Record<string, unknown>;
  linkToHome?: string;
}

export function getAvailablePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close((err) => (err ? reject(err) : resolvePort(port)));
    });
    server.on("error", reject);
  });
}

export async function stopChildProcess(proc?: ChildProcess, killAfterMs = 500): Promise<void> {
  if (!proc || !proc.pid || proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise<void>((resolveExit) => {
    let settled = false;
    let killTimer: NodeJS.Timeout | null = null;
    let finalTimer: NodeJS.Timeout | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      if (finalTimer) clearTimeout(finalTimer);
      proc.off("exit", finish);
      proc.off("error", finish);
      resolveExit();
    };
    proc.once("exit", finish);
    proc.once("error", finish);
    try {
      proc.kill("SIGTERM");
    } catch {
      finish();
      return;
    }
    killTimer = setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) {
        try {
          proc.kill("SIGKILL");
        } catch {
          finish();
          return;
        }
      }
      finalTimer = setTimeout(finish, 1000);
    }, killAfterMs);
  });
}

export async function startServeProcess(options: StartServeOptions): Promise<ServeHandle> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? (await getAvailablePort());
  const url = `http://${host}:${port}`;
  const timeoutMs = options.timeoutMs ?? 15_000;

  const env: NodeJS.ProcessEnv = { ...process.env };
  if (options.env) {
    for (const [key, value] of Object.entries(options.env)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
  }

  const proc = spawn(
    process.execPath,
    [CLI_PATH, "serve", "--port", String(port), "--host", host, ...options.args],
    { cwd: options.cwd, env, stdio: ["ignore", "pipe", "pipe"] }
  );

  let stdoutBuf = "";
  let stderrBuf = "";
  const state: { exited: boolean; exitInfo: string; spawnErr: Error | null } = {
    exited: false,
    exitInfo: "",
    spawnErr: null,
  };

  proc.stdout?.on("data", (chunk) => {
    stdoutBuf += chunk.toString();
  });
  proc.stderr?.on("data", (chunk) => {
    stderrBuf += chunk.toString();
  });
  proc.once("exit", (code, signal) => {
    state.exited = true;
    state.exitInfo = `code=${code} signal=${signal}`;
  });
  proc.once("error", (err) => {
    state.spawnErr = err;
  });

  let stopPromise: Promise<void> | undefined;
  const stop = () => (stopPromise ??= stopChildProcess(proc));

  const headers: Record<string, string> = options.healthToken
    ? { Authorization: `Bearer ${options.healthToken}` }
    : {};
  const deadline = Date.now() + timeoutMs;
  let lastStatus = 0;

  while (Date.now() < deadline) {
    if (state.spawnErr) {
      await stop();
      throw new Error(`ad serve failed to spawn: ${state.spawnErr.message}`);
    }
    if (state.exited) {
      await new Promise((r) => setTimeout(r, 50));
      throw new Error(
        `ad serve exited before ready (${state.exitInfo}).\nstdout: ${stdoutBuf.slice(-800)}\nstderr: ${stderrBuf.slice(-800)}`
      );
    }
    let healthStatus = 0;
    try {
      const remaining = Math.max(500, deadline - Date.now());
      const res = await fetch(`${url}${options.healthPath ?? "/api/v2/health"}`, {
        headers,
        signal: AbortSignal.timeout(Math.min(2000, remaining)),
      });
      healthStatus = res.status;
      lastStatus = healthStatus;
      await res.body?.cancel().catch(() => {});
    } catch {
      // 服务尚未就绪，继续轮询
    }
    if (healthStatus === 200) {
      try {
        if (!options.readyWhen || options.readyWhen(stdoutBuf, stderrBuf)) {
          return { url, port, proc, stdout: () => stdoutBuf, stderr: () => stderrBuf, stop };
        }
      } catch (err) {
        await stop();
        throw err;
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  await stop();
  throw new Error(
    `ad serve not ready within ${timeoutMs}ms (last health status=${lastStatus}).\nstdout: ${stdoutBuf.slice(-800)}\nstderr: ${stderrBuf.slice(-800)}`
  );
}

export function parseMcpSsePayload(rawText: string): any {
  const trimmed = rawText.trim();
  if (
    trimmed.startsWith("event:") ||
    trimmed.startsWith("data:") ||
    trimmed.startsWith("id:") ||
    trimmed.startsWith(":")
  ) {
    const dataLine = trimmed
      .split(/\r?\n/)
      .find((line) => line.startsWith("data:") && line.slice(5).trim().length > 0);
    if (dataLine) return JSON.parse(dataLine.slice(5).trim());
  }
  return JSON.parse(trimmed);
}

export async function sendMcpHttpRequest(
  url: string,
  token: string,
  payload: unknown,
  sessionId?: string | null
): Promise<McpHttpResponse> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;

  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(payload) });
  const nextSessionId = res.headers.get("mcp-session-id") || sessionId || null;
  const rawText = await res.text();
  let data: any = null;
  try {
    data = parseMcpSsePayload(rawText);
  } catch {
    // 非 JSON 或空白响应由调用方按 status/rawText 断言
  }
  return { status: res.status, data, sessionId: nextSessionId, rawText };
}

let mcpRequestSeq = 0;

export function sendMcpRpc(
  url: string,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  sessionId?: string | null,
  id = `mcp-${++mcpRequestSeq}`
): Promise<McpHttpResponse> {
  return sendMcpHttpRequest(url, token, { jsonrpc: "2.0", id, method, params }, sessionId);
}

export function initMcpHttp(
  url: string,
  token: string,
  options?: { id?: string; protocolVersion?: string; clientName?: string }
): Promise<McpHttpResponse> {
  return sendMcpRpc(
    url,
    token,
    "initialize",
    {
      protocolVersion: options?.protocolVersion ?? "2026-07-28",
      capabilities: {},
      clientInfo: { name: options?.clientName ?? "test-client", version: "1.0.0" },
    },
    undefined,
    options?.id
  );
}

export function linkRootNodeModules(targetDir: string): void {
  const linkPath = join(targetDir, "node_modules");
  if (existsSync(ROOT_NODE_MODULES) && !existsSync(linkPath)) {
    symlinkSync(ROOT_NODE_MODULES, linkPath, "junction");
  }
}

export function createTempDir(prefix: string, cleanupList?: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupList?.push(dir);
  return dir;
}

export function cleanupTempDirs(dirs: string[]): void {
  for (const dir of dirs) {
    if (dir && existsSync(dir)) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
      } catch {
        // 忽略临时目录清理异常
      }
    }
  }
}

export async function writeServePackage(dir: string, spec: ServePackageSpec): Promise<void> {
  linkRootNodeModules(dir);
  const manifest: Record<string, unknown> = {
    id: spec.id,
    name: spec.name ?? spec.id,
    version: spec.version ?? "1.0.0",
    schemaVersion: 2,
  };

  if (spec.actions) {
    const manifestActions: Record<string, Record<string, unknown>> = {};
    for (const [actionId, action] of Object.entries(spec.actions)) {
      const entry = action.entry ?? `actions/${actionId}.ts`;
      const entryPath = join(dir, entry);
      mkdirSync(dirname(entryPath), { recursive: true });
      const source =
        action.source ??
        `import { defineAction } from "@actiondock/sdk";\nexport default defineAction({\n  id: ${JSON.stringify(actionId)},\n${action.description ? `  description: ${JSON.stringify(action.description)},\n` : ""}  ${action.run ?? "async run() { return {}; }"},\n});\n`;
      writeFileSync(entryPath, source);
      manifestActions[actionId] = {
        entry,
        ...(action.description !== undefined ? { description: action.description } : {}),
        ...(action.inputSchema !== undefined ? { inputSchema: action.inputSchema } : {}),
      };
    }
    manifest.actions = manifestActions;
  }

  if (spec.playbooks) {
    const manifestPlaybooks: Record<string, Record<string, unknown>> = {};
    for (const [playbookId, pb] of Object.entries(spec.playbooks)) {
      const entry = pb.entry ?? `playbooks/${playbookId}.md`;
      const entryPath = join(dir, entry);
      mkdirSync(dirname(entryPath), { recursive: true });
      writeFileSync(entryPath, pb.content);
      manifestPlaybooks[playbookId] = {
        entry,
        ...(pb.description !== undefined ? { description: pb.description } : {}),
      };
    }
    manifest.playbooks = manifestPlaybooks;
  }

  if (spec.config !== undefined) manifest.config = spec.config;
  if (spec.server !== undefined) manifest.server = spec.server;

  writeFileSync(join(dir, "actiondock.json"), JSON.stringify(manifest, null, 2));
  if (spec.linkToHome) {
    await linkPackage(dir, spec.linkToHome);
  }
}
