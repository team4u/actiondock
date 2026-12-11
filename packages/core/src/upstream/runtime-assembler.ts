import type { ActionContext, ActionDefinition, ExecutionResult, JsonValue } from "@actiondock/sdk";
import {
  ActionDockError,
  INVOCATION_UNSUPPORTED,
  UPSTREAM_SNAPSHOT_MISSING,
  UPSTREAM_TOOL_ERROR,
  UPSTREAM_UNAVAILABLE,
} from "../errors";
import type { ExecutionTicket, LocalActionResolver } from "../execution/types";
import {
  createRootInvocationContext,
  type InvocationContext,
  type RunOptions,
} from "../invocation/types";
import { DefaultPackageRuntime } from "../package/runtime";
import type { PackageRuntimeInternalOptions } from "../package/types";
import type { ActionManifestEntry, ProjectConfig } from "../project/types";
import { createPackageIdConflictError } from "../registry/package-conflict";
import { snapshotRunOrigin } from "../runtime/run-origin";
import { buildUpstreamSecretConfigDeclarations } from "./import";
import { matchesUpstreamToolFilter } from "./normalize";
import { getUpstreamsConfigPath, listUpstreamEntries } from "./registry";
import { loadUpstreamSnapshot } from "./snapshot";
import {
  DEFAULT_MAX_BINARY_BLOCK_BYTES,
  extractUpstreamToolErrorMessage,
  formatUpstreamToolResult,
  resolveDefaultUpstreamAuth,
  truncateUpstreamContentForStorage,
  type ResolvedUpstreamEntry,
  type UpstreamAuthContext,
  type UpstreamMcpConnector,
  type UpstreamNormalizedTool,
  type UpstreamSnapshot,
} from "./types";

/** 单个上游合成 PackageRuntime 装配选项 */
export interface CreateUpstreamPackageRuntimeOptions {
  /** 已解析的上游条目 */
  entry: ResolvedUpstreamEntry;
  /** 该上游的工具元数据快照（允许缺省以支持 --no-sync 后先录入加密配置） */
  snapshot?: UpstreamSnapshot;
  /** 外部 MCP 连接器端口实例（执行期按需调用；仅静态发现时可缺省） */
  connector?: UpstreamMcpConnector;
  /** 若快照缺失时是否在构造期直接抛出 UPSTREAM_SNAPSHOT_MISSING（默认 false） */
  requireSnapshot?: boolean;
  /** 二进制内容块落盘裁剪字节阈值（默认 64 KiB） */
  maxBinaryBytes?: number;
  /** 透传给 DefaultPackageRuntime 的存储、平台与运行控制选项 */
  runtimeOptions?: Omit<
    PackageRuntimeInternalOptions,
    "packageRoot" | "projectConfig" | "actions" | "actionResolver"
  >;
}

/** 批量加载全部已登记上游运行时选项 */
export interface LoadUpstreamPackageRuntimesOptions {
  /** 自定义家目录（解析 ~/.actiondock/upstreams.json、snapshots 与 runtime.db） */
  customHome?: string;
  /** 自定义数据存储根目录（覆盖 ~/.actiondock/data） */
  dataDir?: string;
  /** 共享外部 MCP 连接器实例 */
  connector?: UpstreamMcpConnector;
  /** 是否包含 enabled: false 的上游（默认 false） */
  includeDisabled?: boolean;
  /** 快照缺失时是否直接抛错（默认 false，缺快照上游仍声明 config 供先录入凭据） */
  requireSnapshot?: boolean;
  /** 已有本地或链接包 ID 集合/路径映射，用于严格执行 PACKAGE_ID_CONFLICT 保护 */
  existingPackages?: ReadonlySet<string> | ReadonlyMap<string, string>;
  /** 二进制内容块落盘裁剪字节阈值 */
  maxBinaryBytes?: number;
  /** 透传给每个 DefaultPackageRuntime 的通用内部选项 */
  runtimeOptions?: Omit<
    PackageRuntimeInternalOptions,
    "packageRoot" | "projectConfig" | "actions" | "actionResolver" | "customHome" | "dataDir"
  >;
}

/** 批量加载上游运行时结果 */
export interface LoadUpstreamPackageRuntimesResult {
  runtimes: DefaultPackageRuntime[];
  entries: ResolvedUpstreamEntry[];
  missingSnapshots: string[];
}

interface ActiveRunMeta {
  requestId?: string;
  timeoutMs?: number;
}

/**
 * 依据上游声明配置与工具快照构造内存态 ProjectConfig（单一事实源）。
 *
 * - `id` 固定为 `mcp.<name>`；
 * - `actions` 按快照与当前生效 `toolFilter` 生成标准动作契约；
 * - `config` 将 `secretHeaders` 与 `secretEnv` 引用的全部键声明为顶层 `secret: true` 字符串项。
 */
export function buildUpstreamProjectConfig(
  entry: ResolvedUpstreamEntry,
  snapshot?: UpstreamSnapshot
): ProjectConfig {
  const configDecls = buildUpstreamSecretConfigDeclarations(entry.config);
  const actions: Record<string, ActionManifestEntry> = {};

  if (snapshot) {
    for (const tool of snapshot.tools) {
      if (!matchesUpstreamToolFilter(tool, entry.config.toolFilter)) {
        continue;
      }
      actions[tool.actionId] = {
        entry: `upstream://${entry.name}/${tool.originalToolName}`,
        ...(tool.description !== undefined ? { description: tool.description } : {}),
        ...(tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema } : {}),
        ...(tool.outputSchema !== undefined ? { outputSchema: tool.outputSchema } : {}),
        tags: ["mcp", "upstream", entry.name],
        annotations: tool.annotations,
      };
    }
  }

  return {
    schemaVersion: 2,
    id: entry.packageId,
    name: snapshot?.serverInfo?.title || snapshot?.serverInfo?.name || entry.packageId,
    version: snapshot?.serverInfo?.version || "0.0.0",
    description:
      entry.config.description ||
      `External MCP upstream '${entry.name}' (${entry.transport})`,
    ...(Object.keys(configDecls).length > 0 ? { config: configDecls } : {}),
    actions,
  };
}

/**
 * 轻量继承 DefaultPackageRuntime 的上游虚拟包适配器：
 * 完全复用 DefaultPackageRuntime 的存储、AES-256-GCM 加密配置、执行引擎、幂等门禁与事件流，
 * 仅在入口显式捕获并关联 runId -> { requestId, timeoutMs } 供 actionResolver 透传给 UpstreamMcpConnector。
 */
class UpstreamSyntheticPackageRuntime extends DefaultPackageRuntime {
  private readonly upstreamEntry: ResolvedUpstreamEntry;
  private readonly hasSnapshot: boolean;
  private readonly runMetaMap: Map<string, ActiveRunMeta>;
  private readonly requestTimeoutMap: Map<string, number>;
  private readonly runtimeOpts: PackageRuntimeInternalOptions;
  private closed = false;

  constructor(
    entry: ResolvedUpstreamEntry,
    hasSnapshot: boolean,
    options: PackageRuntimeInternalOptions,
    runMetaMap: Map<string, ActiveRunMeta>,
    requestTimeoutMap: Map<string, number>
  ) {
    super(options);
    this.upstreamEntry = entry;
    this.hasSnapshot = hasSnapshot;
    this.runMetaMap = runMetaMap;
    this.requestTimeoutMap = requestTimeoutMap;
    this.runtimeOpts = options;
  }

  override async close(options?: { graceMs?: number; drain?: boolean }): Promise<void> {
    this.closed = true;
    await super.close(options);
  }

  private normalizeLocalActionId(id: string): string {
    if (!id.includes("/")) {
      return id;
    }
    if (id.startsWith(`${this.packageId}/`)) {
      return id.slice(this.packageId.length + 1);
    }
    throw new ActionDockError(
      INVOCATION_UNSUPPORTED,
      `PackageRuntime only accepts local action short ID '${id}'. Cross-package invocations must be dispatched via Host invoker.`
    );
  }

  private buildSyntheticRootContext(actionId: string, options?: RunOptions): InvocationContext {
    const origin = snapshotRunOrigin(options?.origin);
    const effectiveTimeoutMs = options?.timeoutMs ?? this.upstreamEntry.config.timeoutMs;
    const rootKey = `${this.packageId}/${actionId}`;
    return createRootInvocationContext({
      targetPackage: this.identity,
      callStack: [rootKey],
      signal: options?.signal,
      timeoutMs: effectiveTimeoutMs,
      config: options?.config,
      requestId: options?.requestId,
      hostSessionId: this.runtimeOpts.hostSessionId,
      maxCallDepth: this.runtimeOpts.maxCallDepth,
      logger: this.runtimeOpts.logger,
      process: this.runtimeOpts.process,
      origin,
    });
  }

  override async runAction(
    id: string,
    input: JsonValue,
    options?: RunOptions
  ): Promise<ExecutionResult> {
    const ticket = await this.startAction(id, input, options);
    if (!ticket.result) {
      throw new ActionDockError(
        UPSTREAM_UNAVAILABLE,
        `Execution ticket for upstream action '${this.packageId}/${id}' did not produce a result promise`
      );
    }
    return await ticket.result;
  }

  override async startAction(
    id: string,
    input: JsonValue,
    options?: RunOptions
  ): Promise<ExecutionTicket> {
    const actionId = this.normalizeLocalActionId(id);
    const context = this.buildSyntheticRootContext(actionId, options);
    return await this.startInvocation(actionId, input, context);
  }

  override async startInvocation(
    actionId: string,
    input: JsonValue,
    context: InvocationContext
  ): Promise<ExecutionTicket> {
    if (this.closed) {
      return await super.startInvocation(actionId, input, context);
    }

    const effectiveRunId = context.runId || crypto.randomUUID();
    if (!this.hasSnapshot) {
      const error = {
        code: UPSTREAM_SNAPSHOT_MISSING,
        message: `Tool metadata snapshot for upstream '${this.upstreamEntry.name}' is missing. Run 'ad upstream sync ${this.upstreamEntry.name}' first.`,
        details: {
          upstreamName: this.upstreamEntry.name,
          packageId: this.upstreamEntry.packageId,
          actionId,
        },
      };
      return {
        runId: effectiveRunId,
        status: "failed",
        result: Promise.resolve({
          ok: false,
          runId: effectiveRunId,
          error,
        }),
        cancel: () => false,
      };
    }

    const effectiveTimeoutMs = context.timeoutMs ?? this.upstreamEntry.config.timeoutMs;
    const enrichedContext: InvocationContext = {
      ...context,
      runId: effectiveRunId,
      ...(effectiveTimeoutMs !== undefined ? { timeoutMs: effectiveTimeoutMs } : {}),
    };

    const meta: ActiveRunMeta = {
      requestId: enrichedContext.requestId,
      timeoutMs: effectiveTimeoutMs,
    };
    this.runMetaMap.set(effectiveRunId, meta);
    if (enrichedContext.requestId && effectiveTimeoutMs !== undefined) {
      this.requestTimeoutMap.set(enrichedContext.requestId, effectiveTimeoutMs);
    }

    const cleanup = () => {
      this.runMetaMap.delete(effectiveRunId);
      if (enrichedContext.requestId) {
        this.requestTimeoutMap.delete(enrichedContext.requestId);
      }
    };

    try {
      const ticket = await super.startInvocation(actionId, input, enrichedContext);
      if (ticket.runId !== effectiveRunId) {
        this.runMetaMap.set(ticket.runId, meta);
      }
      const cleanupAll = () => {
        cleanup();
        this.runMetaMap.delete(ticket.runId);
      };
      if (ticket.result) {
        ticket.result.then(cleanupAll, cleanupAll);
      } else {
        cleanupAll();
      }
      return ticket;
    } catch (err) {
      cleanup();
      throw err;
    }
  }
}

/**
 * 为单个已登记外部 MCP 上游构造合成 DefaultPackageRuntime。
 *
 * - 静态发现（info / listActions / describeAction）零网络、零子进程、零 SQLite 打开；
 * - 凭据存储直接复用标准路径 `~/.actiondock/data/mcp.<name>/runtime.db` 与 AES-256-GCM 静态加密；
 * - 执行期经 actionResolver 委托至同进程 UpstreamMcpConnector，显式透传 requestId/runId/rootRunId/signal/timeoutMs 与进度/日志回调。
 */
export function createUpstreamPackageRuntime(
  options: CreateUpstreamPackageRuntimeOptions
): DefaultPackageRuntime {
  const {
    entry,
    snapshot,
    connector,
    requireSnapshot = false,
    maxBinaryBytes = DEFAULT_MAX_BINARY_BLOCK_BYTES,
    runtimeOptions = {},
  } = options;

  if (!snapshot && requireSnapshot) {
    throw new ActionDockError(
      UPSTREAM_SNAPSHOT_MISSING,
      `Tool metadata snapshot for upstream '${entry.name}' is missing. Run 'ad upstream sync ${entry.name}' first.`,
      {
        upstreamName: entry.name,
        packageId: entry.packageId,
      }
    );
  }

  const projectConfig = buildUpstreamProjectConfig(entry, snapshot);

  const visibleToolsByActionId = new Map<string, UpstreamNormalizedTool>();
  if (snapshot) {
    for (const tool of snapshot.tools) {
      if (matchesUpstreamToolFilter(tool, entry.config.toolFilter)) {
        visibleToolsByActionId.set(tool.actionId, tool);
      }
    }
  }

  const runMetaMap = new Map<string, ActiveRunMeta>();
  const requestTimeoutMap = new Map<string, number>();
  let runtimeRef: DefaultPackageRuntime | undefined;

  const allowProgress = entry.allowBridge.includes("progress");

  const actionResolver: LocalActionResolver = (actionId: string): ActionDefinition | undefined => {
    if (!snapshot) {
      throw new ActionDockError(
        UPSTREAM_SNAPSHOT_MISSING,
        `Tool metadata snapshot for upstream '${entry.name}' is missing. Run 'ad upstream sync ${entry.name}' first.`,
        {
          upstreamName: entry.name,
          packageId: entry.packageId,
          actionId,
        }
      );
    }

    const tool = visibleToolsByActionId.get(actionId);
    if (!tool) {
      return undefined;
    }

    return {
      id: tool.actionId,
      description: tool.description,
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema,
      tags: ["mcp", "upstream", entry.name],
      annotations: tool.annotations,
      run: async (input: unknown, ctx: ActionContext) => {
        if (!connector) {
          throw new ActionDockError(
            UPSTREAM_UNAVAILABLE,
            `No UpstreamMcpConnector configured to invoke '${entry.packageId}/${tool.actionId}'`,
            {
              upstreamName: entry.name,
              packageId: entry.packageId,
              actionId: tool.actionId,
              originalToolName: tool.originalToolName,
            }
          );
        }

        const authContext: UpstreamAuthContext = {
          upstreamName: entry.name,
          packageId: entry.packageId,
          config: entry.config,
          getConfigValue: (key: string) => ctx.config.get(key),
          setConfigValue: runtimeRef
            ? async (key: string, value: JsonValue) => {
                await runtimeRef!.setConfig(key, value);
              }
            : undefined,
        };

        const auth = connector.resolveAuth
          ? await connector.resolveAuth(authContext)
          : await resolveDefaultUpstreamAuth(authContext);

        const activeMeta = runMetaMap.get(ctx.run.id);
        let requestId = activeMeta?.requestId;
        if (requestId === undefined && runtimeRef) {
          try {
            const record = await runtimeRef.getRun(ctx.run.id);
            requestId = record?.requestId;
          } catch {
            // 读取关联 requestId 失败不阻断调用主路径
          }
        }

        const timeoutMs =
          activeMeta?.timeoutMs ??
          (requestId ? requestTimeoutMap.get(requestId) : undefined) ??
          entry.config.timeoutMs;

        const argsRecord: Record<string, unknown> =
          input && typeof input === "object" && !Array.isArray(input)
            ? (input as Record<string, unknown>)
            : {};

        const result = await connector.callTool({
          upstreamName: entry.name,
          packageId: entry.packageId,
          config: entry.config,
          toolName: tool.originalToolName,
          actionId: tool.actionId,
          arguments: argsRecord,
          requestId,
          runId: ctx.run.id,
          rootRunId: ctx.run.rootId,
          signal: ctx.signal,
          timeoutMs,
          auth,
          onProgress: allowProgress
            ? (progress) => {
                ctx.progress.report(progress.progress, progress.total, progress.message);
              }
            : undefined,
          onLog: (log) => {
            const payload =
              log.data !== undefined
                ? log.data
                : log.logger
                ? { logger: log.logger }
                : undefined;
            ctx.log[log.level](log.message, payload);
          },
        });

        if (result.isError) {
          const message = extractUpstreamToolErrorMessage(result, tool.originalToolName);
          const summarizedContent = truncateUpstreamContentForStorage(result.content ?? [], {
            maxBinaryBytes,
          }).content;
          throw new ActionDockError(UPSTREAM_TOOL_ERROR, message, {
            upstreamName: entry.name,
            packageId: entry.packageId,
            actionId: tool.actionId,
            originalToolName: tool.originalToolName,
            content: summarizedContent,
          });
        }

        return formatUpstreamToolResult(result, { maxBinaryBytes });
      },
    };
  };

  const internalOptions: PackageRuntimeInternalOptions = {
    ...runtimeOptions,
    packageRoot: undefined,
    projectConfig,
    actionResolver,
  };

  const runtime = new UpstreamSyntheticPackageRuntime(
    entry,
    Boolean(snapshot),
    internalOptions,
    runMetaMap,
    requestTimeoutMap
  );
  runtimeRef = runtime;
  return runtime;
}

/**
 * 批量读取 ~/.actiondock/upstreams.json 与对应工具快照，装配全部启用上游的合成 DefaultPackageRuntime。
 *
 * - 严格保留 PACKAGE_ID_CONFLICT 保护：若 `mcp.<name>` 与既有本地或链接包 ID 冲突，直接抛错拒绝覆盖；
 * - 默认允许缺失快照的上游装配为空动作合成运行时（保留 secret config 声明以便先执行 ad config set）。
 */
export function loadUpstreamPackageRuntimes(
  options: LoadUpstreamPackageRuntimesOptions = {}
): LoadUpstreamPackageRuntimesResult {
  const {
    customHome,
    dataDir,
    connector,
    includeDisabled = false,
    requireSnapshot = false,
    existingPackages,
    maxBinaryBytes,
    runtimeOptions = {},
  } = options;

  const entries = listUpstreamEntries(customHome, { includeDisabled });
  const upstreamsPath = getUpstreamsConfigPath(customHome);
  const runtimes: DefaultPackageRuntime[] = [];
  const missingSnapshots: string[] = [];
  const seenPackageIds = new Map<string, string>();

  if (existingPackages) {
    if ("get" in existingPackages && typeof existingPackages.get === "function") {
      for (const [pkgId, loc] of (existingPackages as ReadonlyMap<string, string>).entries()) {
        seenPackageIds.set(pkgId, loc);
      }
    } else {
      for (const pkgId of existingPackages as ReadonlySet<string>) {
        seenPackageIds.set(pkgId, `<existing:${pkgId}>`);
      }
    }
  }

  for (const entry of entries) {
    const existingLocation = seenPackageIds.get(entry.packageId);
    if (existingLocation !== undefined) {
      throw createPackageIdConflictError(
        { id: entry.packageId, path: existingLocation },
        { id: entry.packageId, path: `${upstreamsPath}#${entry.name}` }
      );
    }
    seenPackageIds.set(entry.packageId, `${upstreamsPath}#${entry.name}`);

    let snapshot: UpstreamSnapshot | undefined;
    try {
      snapshot = loadUpstreamSnapshot(entry.name, customHome);
    } catch (err) {
      if (requireSnapshot) {
        throw err;
      }
      snapshot = undefined;
    }

    if (!snapshot) {
      missingSnapshots.push(entry.name);
      if (requireSnapshot) {
        throw new ActionDockError(
          UPSTREAM_SNAPSHOT_MISSING,
          `Tool metadata snapshot for upstream '${entry.name}' is missing. Run 'ad upstream sync ${entry.name}' first.`,
          { upstreamName: entry.name, packageId: entry.packageId }
        );
      }
    }

    const runtime = createUpstreamPackageRuntime({
      entry,
      snapshot,
      connector,
      requireSnapshot,
      maxBinaryBytes,
      runtimeOptions: {
        ...runtimeOptions,
        customHome,
        dataDir,
      },
    });
    runtimes.push(runtime);
  }

  return {
    runtimes,
    entries,
    missingSnapshots,
  };
}
