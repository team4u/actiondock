import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { TestContext } from "node:test";

/**
 * 假共享实例夹具：按注册记录的地址与令牌响应 `/health`、`/ready`、执行与运行记录端点，
 * 记录每个到达的请求供断言「业务请求至多提交一次」与「前台路径不探测共享服务」。
 */
export const FAKE_SHARED_TOKEN = "shared-secret-token";
export const FAKE_SHARED_INSTANCE_ID = "11111111-2222-4333-8444-555555555555";

export const SHARED_EXECUTION_CAPABLE_HEALTH = {
  ok: true,
  status: "healthy",
  version: "2.22.0",
  instanceId: FAKE_SHARED_INSTANCE_ID,
  capabilities: { rest: true, mcp: true, sharedExecution: 1 },
};

export interface RecordedRequest {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: any;
}

export interface FakeSharedInstance {
  url: string;
  requests: RecordedRequest[];
  /** 当前 /health 响应体；测试可随时改写以模拟能力缺失或实例替换 */
  health: Record<string, unknown>;
  /** `/ready` 的应答状态；默认 200，503 模拟排空 */
  readyStatus: number;
  /** 业务与查询请求的应答函数；默认返回成功结果 */
  reply: (req: RecordedRequest, res: ServerResponse, raw: IncomingMessage) => void;
}

async function readBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : undefined;
}

export async function startFakeSharedInstance(
  t: TestContext,
  options: { health?: Record<string, unknown> } = {}
): Promise<FakeSharedInstance> {
  const instance: FakeSharedInstance = {
    url: "",
    requests: [],
    health: options.health ?? { ...SHARED_EXECUTION_CAPABLE_HEALTH },
    readyStatus: 200,
    reply: (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, runId: "run-fake-1", data: { converted: true } }));
    },
  };
  const server: Server = createServer(async (req, res) => {
    const body = req.method === "POST" ? await readBody(req) : undefined;
    const record: RecordedRequest = {
      method: req.method ?? "",
      path: req.url ?? "",
      headers: req.headers,
      body,
    };
    instance.requests.push(record);
    if (record.path === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(instance.health));
      return;
    }
    if (record.path === "/ready") {
      if (instance.readyStatus === 503) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: { code: "SERVICE_CLOSED", message: "Server is draining" } }));
        return;
      }
      res.writeHead(200).end(JSON.stringify({ ok: true, status: "ready" }));
      return;
    }
    instance.reply(record, res, req);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  instance.url = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  return instance;
}

export function postsTo(instance: FakeSharedInstance): RecordedRequest[] {
  return instance.requests.filter((r) => r.method === "POST" && r.path.includes("/actions/"));
}
