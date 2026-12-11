import type { ActionDefinition } from "@actiondock/sdk";
import { DefaultExecutionService } from "../../src/execution/service";
import type { ExecutionServiceOptions } from "../../src/execution/types";
import { createActionDockHost, type ActionDockHost, type ActionDockHostOptions } from "../../src/host";
import type { PackageRuntime, PackageRuntimeOptions } from "../../src/package/types";
import { addProfile } from "../../src/profile/manager";
import type { ProjectConfig } from "../../src/project/types";
import { createPackageIdentity } from "../../src/runtime/identity";
import { startActionDockServer, type ActionDockServerInstance, type ServerOptions } from "../../src/server";
import { createActionDock, type ActionDockService } from "../../src/service";
import { SqliteRuntimeStorage } from "../../src/storage/sqlite";
import type { RuntimeStorage } from "../../src/storage/types";

export interface MemoryPackageSpec {
  id: string;
  name?: string;
  version?: string;
  packageRoot?: string;
  config?: ProjectConfig["config"];
  manifestActions?: ProjectConfig["actions"];
  actions?: PackageRuntimeOptions["actions"];
}

export function makeMemoryPackage(spec: MemoryPackageSpec): PackageRuntimeOptions {
  return {
    ...(spec.packageRoot !== undefined ? { packageRoot: spec.packageRoot } : {}),
    projectConfig: {
      id: spec.id,
      name: spec.name ?? spec.id,
      version: spec.version ?? "1.0.0",
      ...(spec.manifestActions ? { actions: spec.manifestActions } : {}),
      ...(spec.config ? { config: spec.config } : {}),
    },
    ...(spec.actions !== undefined ? { actions: spec.actions } : {}),
    inMemory: true,
  };
}

export async function createMemoryHost(
  packages: Array<MemoryPackageSpec | PackageRuntime | PackageRuntimeOptions>,
  options: Omit<ActionDockHostOptions, "packages"> = {}
): Promise<ActionDockHost> {
  return createActionDockHost({
    autoLoadCurrentProject: false,
    inMemory: true,
    ...options,
    packages: packages.map((pkg) =>
      typeof (pkg as MemoryPackageSpec).id === "string"
        ? makeMemoryPackage(pkg as MemoryPackageSpec)
        : (pkg as PackageRuntime | PackageRuntimeOptions)
    ),
  });
}

/**
 * 在本地回环地址随机端口启动真实 HTTP 测试服务端。
 * 安全相关配置（token、packageAllowlist、actionAllowlist、enableManagement、views 等）
 * 必须由调用方显式传入，此处不设任何隐式放权默认值。
 */
export async function startTestHttpServer(
  service: ActionDockService,
  options: Omit<ServerOptions, "service"> = {}
): Promise<ActionDockServerInstance> {
  return startActionDockServer({
    port: 0,
    ...(options.hostname === undefined && options.host === undefined ? { hostname: "127.0.0.1" } : {}),
    ...options,
    service,
  });
}

export interface RemoteProfileServerOptions {
  remotePackage: MemoryPackageSpec;
  server: Omit<ServerOptions, "service">;
  profile?: {
    name: string;
    customHome: string;
    token?: string;
  };
  customHome?: string;
}

export async function startRemoteProfileServer(
  options: RemoteProfileServerOptions
): Promise<{ server: ActionDockServerInstance; service: ActionDockService }> {
  const service = await createActionDock({
    ...(options.customHome !== undefined ? { customHome: options.customHome, inMemory: true } : {}),
    runtimeOptions: makeMemoryPackage(options.remotePackage),
  });
  let server: ActionDockServerInstance | undefined;
  try {
    server = await startTestHttpServer(service, options.server);
    if (options.profile) {
      addProfile(
        options.profile.name,
        {
          serverUrl: server.url,
          token: options.profile.token ?? options.server.token,
        },
        options.profile.customHome
      );
    }
    return { server, service };
  } catch (err) {
    if (server) {
      try {
        await server.stop();
      } catch {}
    } else {
      try {
        await service.close();
      } catch {}
    }
    throw err;
  }
}

export interface MemoryRunnerOptions
  extends Omit<ExecutionServiceOptions, "identity" | "storage" | "actions"> {
  packageId?: string;
  instanceId?: string;
  generation?: string;
  storage?: RuntimeStorage;
  actions?: Record<string, ActionDefinition<any, any>> | Map<string, ActionDefinition<any, any>>;
  initialConfig?: Record<string, unknown>;
}

export function createMemoryRunner(options: MemoryRunnerOptions = {}) {
  const {
    packageId = "test-pkg",
    instanceId,
    generation,
    storage: customStorage,
    actions,
    initialConfig,
    ...rest
  } = options;
  const storage = customStorage ?? new SqliteRuntimeStorage({ packageId, dbPath: ":memory:" });
  if (initialConfig) {
    for (const [key, value] of Object.entries(initialConfig)) {
      storage.setConfig(key, value as any);
    }
  }
  const identity = createPackageIdentity({
    id: packageId,
    ...(instanceId !== undefined ? { instanceId } : {}),
    ...(generation !== undefined ? { generation } : {}),
  });
  const actionMap =
    actions instanceof Map
      ? actions
      : actions
        ? new Map<string, ActionDefinition>(Object.entries(actions))
        : undefined;
  const runner = new DefaultExecutionService({
    identity,
    storage,
    ...(actionMap ? { actions: actionMap } : {}),
    ...rest,
  });
  return { runner, storage, identity };
}

export function parseMcpPayload(rawText: string): any {
  const trimmed = rawText.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return JSON.parse(trimmed);
  }
  const dataLine = rawText.split("\n").find((line) => line.startsWith("data:"));
  return JSON.parse(dataLine ? dataLine.slice(5).trim() : rawText);
}

export async function sendMcpHttpRequest(
  url: string,
  token: string,
  payload: unknown,
  options: { sessionId?: string | null; signal?: AbortSignal } = {}
): Promise<{ status: number; data: any; sessionId: string | null; rawText: string }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (options.sessionId) {
    headers["mcp-session-id"] = options.sessionId;
  }
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal: options.signal ?? AbortSignal.timeout(10_000),
  });
  const sessionId = res.headers.get("mcp-session-id") || options.sessionId || null;
  const rawText = await res.text();
  let data: any = null;
  try {
    data = parseMcpPayload(rawText);
  } catch {}
  return { status: res.status, data, sessionId, rawText };
}
