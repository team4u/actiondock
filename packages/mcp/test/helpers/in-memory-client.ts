import { InMemoryTransport } from "@modelcontextprotocol/server";
import type { createActionDockMcpServer } from "../../src/adapter";

export interface ConnectMcpInMemoryOptions {
  protocolVersion?: string;
  capabilities?: Record<string, unknown>;
  clientName?: string;
  clientVersion?: string;
  timeoutMs?: number;
}

export interface InMemoryMcpClient {
  initResult: any;
  notifications: any[];
  client: InMemoryTransport;
  request: (method: string, params?: Record<string, unknown>) => Promise<any>;
  startRequest: (method: string, params?: Record<string, unknown>) => Promise<number>;
  notify: (method: string, params?: Record<string, unknown>) => Promise<void>;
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

  client.onmessage = (msg: any) => {
    if (msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id)!(msg);
    } else if (msg.method) {
      notifications.push(msg);
    }
  };

  await server.connect(transport);

  const request = (method: string, params: Record<string, unknown> = {}): Promise<any> => {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request timed out: ${method}`));
      }, timeoutMs);
      timer.unref?.();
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

  const startRequest = async (method: string, params: Record<string, unknown> = {}): Promise<number> => {
    const id = ++seq;
    await client.send({ jsonrpc: "2.0", id, method, params });
    return id;
  };

  const notify = async (method: string, params?: Record<string, unknown>): Promise<void> => {
    await client.send(params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params });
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

  return { initResult, notifications, client, request, startRequest, notify };
}
