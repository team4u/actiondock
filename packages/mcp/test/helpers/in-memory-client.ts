import { InMemoryTransport } from "@modelcontextprotocol/server";
import type { createActionDockMcpServer } from "../../src/adapter";

export interface ConnectMcpInMemoryOptions {
  protocolVersion?: string;
  capabilities?: Record<string, unknown>;
  clientName?: string;
  clientVersion?: string;
  timeoutMs?: number;
  onServerRequest?: (msg: any, client: InMemoryTransport) => void;
}

export interface StartedMcpRequest {
  id: number;
  response: Promise<any>;
  waitForStart: (started: Promise<void>, timeoutMs?: number) => Promise<void>;
  cancel: (reason?: string) => Promise<void>;
  dispose: () => void;
}

export interface InMemoryMcpClient {
  initResult: any;
  notifications: any[];
  serverRequests: any[];
  client: InMemoryTransport;
  request: (method: string, params?: Record<string, unknown>) => Promise<any>;
  startRequest: (method: string, params?: Record<string, unknown>) => Promise<StartedMcpRequest>;
  notify: (method: string, params?: Record<string, unknown>) => Promise<void>;
}

export async function waitWithTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function connectMcpInMemory(
  server: Awaited<ReturnType<typeof createActionDockMcpServer>>,
  options: ConnectMcpInMemoryOptions = {}
): Promise<InMemoryMcpClient> {
  const [client, transport] = InMemoryTransport.createLinkedPair();
  const timeoutMs = options.timeoutMs ?? 3000;
  let seq = 0;
  const pending = new Map<number, (msg: any) => void>();
  const notifications: any[] = [];
  const serverRequests: any[] = [];

  client.onmessage = (msg: any) => {
    if (!msg || typeof msg !== "object") return;
    // 仅消费无 method 且含 result/error 的 JSON-RPC 响应，避免服务端反向 request（同 id）被误当作响应
    if (msg.method === undefined && msg.id !== undefined && ("result" in msg || "error" in msg)) {
      pending.get(msg.id)?.(msg);
      return;
    }
    if (typeof msg.method === "string") {
      if (msg.id !== undefined) {
        serverRequests.push(msg);
        options.onServerRequest?.(msg, client);
      } else {
        notifications.push(msg);
      }
    }
  };

  await server.connect(transport);

  const notify = async (method: string, params?: Record<string, unknown>): Promise<void> => {
    await client.send(params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params });
  };

  const request = (method: string, params: Record<string, unknown> = {}): Promise<any> => {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request timed out: ${method}`));
      }, timeoutMs);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        pending.delete(id);
        resolve(msg);
      });
      Promise.resolve(client.send({ jsonrpc: "2.0", id, method, params })).catch((err) => {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      });
    });
  };

  const startRequest = async (method: string, params: Record<string, unknown> = {}): Promise<StartedMcpRequest> => {
    const id = ++seq;
    let resolveResponse!: (msg: any) => void;
    const response = new Promise<any>((resolve) => {
      resolveResponse = resolve;
    });
    pending.set(id, (msg) => {
      pending.delete(id);
      resolveResponse(msg);
    });
    try {
      await client.send({ jsonrpc: "2.0", id, method, params });
    } catch (err) {
      pending.delete(id);
      throw err;
    }
    return {
      id,
      response,
      waitForStart: async (started: Promise<void>, waitMs = timeoutMs) => {
        let settled = false;
        try {
          await waitWithTimeout(
            Promise.race([
              started.then(() => {
                settled = true;
              }),
              response.then((msg) => {
                if (!settled) {
                  throw new Error(
                    `Expected ${method} to start before responding, got: ${JSON.stringify(msg)}`
                  );
                }
              }),
            ]),
            waitMs,
            `${method} to start`
          );
        } finally {
          settled = true;
        }
      },
      cancel: (reason?: string) =>
        notify("notifications/cancelled", reason === undefined ? { requestId: id } : { requestId: id, reason }),
      dispose: () => {
        pending.delete(id);
      },
    };
  };

  const initResult = await request("initialize", {
    protocolVersion: options.protocolVersion ?? "2026-07-28",
    capabilities: options.capabilities ?? {},
    clientInfo: {
      name: options.clientName ?? "test-client",
      version: options.clientVersion ?? "1.0.0",
    },
  });
  await notify("notifications/initialized");

  return { initResult, notifications, serverRequests, client, request, startRequest, notify };
}
