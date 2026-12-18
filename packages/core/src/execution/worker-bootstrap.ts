import { existsSync } from "node:fs";
import { register } from "node:module";
import { fileURLToPath } from "node:url";
import { workerData, type MessagePort } from "node:worker_threads";
import type {
  ActionContext,
  ActionDefinition,
  ActionInvokeOptions,
  ActionInvoker,
  ActionRef,
  CallOptions,
  LeaseAcquireInput,
  LeaseReleaseInput,
  LeaseRenewInput,
  LeaseReleaseResult,
  LeaseRenewResult,
  LeaseView,
  Logger,
  ProcessAPI,
  ProcessControlInput,
  ProcessListInput,
  ProcessReadInput,
  ProcessRunInput,
  ProcessStartInput,
  ProcessStopInput,
  ProcessWriteInput,
  ProgressReporter,
  RuntimeAPI,
  StateStore,
} from "@actiondock/sdk";
import type { ProjectConfig } from "../project/types";
import type { RuntimeStorage } from "../storage/types";
import type { WorkerRunStart } from "./side-effect-run";

/**
 * 传输至 Worker 线程的只读配置快照。
 * 由主线程在派发执行前一次性提取，Worker 内零 SQLite 打开即可完整复用 RuntimeConfig 五层解析链。
 */
export interface WorkerConfigSnapshot {
  overrides: Record<string, unknown>;
  packageConfig: Record<string, unknown>;
  globalConfig?: Record<string, unknown>;
  projectConfig?: ProjectConfig;
}

/**
 * 主线程下发的只读会话引用（可结构化克隆的 LeaseSession）。
 * 仅 use 与 close 调用携带；open 与普通调用的 ctx.runtime 没有 session。
 */
export interface WorkerRuntimeSession {
  leaseId: string;
  processId: string;
  expiresAt: string;
}

/** 跨线程结构化错误载荷。 */
export interface SerializedWorkerError {
  kind: "ActionDockError" | "ProcessError" | "Error" | "Unknown";
  name?: string;
  code?: string;
  message: string;
  details?: unknown;
  hint?: string;
  stack?: string;
}

export interface WorkerBootstrapData {
  port: MessagePort;
  packageId: string;
  packageRoot: string;
  generationId: string;
  projectConfig?: ProjectConfig;
}

export type MainToWorkerMessage =
  | {
      type: "preflight";
      callId: string;
    }
  | {
      type: "execute";
      callId: string;
      actionId: string;
      input: unknown;
      configSnapshot: WorkerConfigSnapshot;
      workerStart?: WorkerRunStart;
      runInfo: {
        id: string;
        rootId: string;
        parentId?: string;
      };
      /** 仅主线程 ctx.runtime 存在时下发；缺省时 Worker 内 ctx.runtime 为 undefined */
      runtime?: {
        session?: WorkerRuntimeSession;
      };
      aborted: boolean;
      abortReason?: SerializedWorkerError;
    }
  | {
      type: "abort";
      callId: string;
      reason?: SerializedWorkerError;
    }
  | {
      type: "rpc_result";
      rpcId: string;
      ok: true;
      value: unknown;
    }
  | {
      type: "rpc_result";
      rpcId: string;
      ok: false;
      error: SerializedWorkerError;
    };

export type WorkerToMainMessage =
  | {
      type: "preflight_result";
      callId: string;
      ok: true;
      actionIds: string[];
    }
  | {
      type: "preflight_result";
      callId: string;
      ok: false;
      error: SerializedWorkerError;
    }
  | {
      type: "execute_result";
      callId: string;
      ok: true;
      value: unknown;
    }
  | {
      type: "execute_result";
      callId: string;
      ok: false;
      error: SerializedWorkerError;
    }
  | {
      type: "log";
      callId: string;
      level: "debug" | "info" | "warn" | "error";
      message: string;
      data?: unknown;
    }
  | {
      type: "progress";
      callId: string;
      current: number;
      total?: number;
      message?: string;
    }
  | {
      type: "rpc";
      callId: string;
      rpcId: string;
      domain: "state" | "actions" | "process" | "runtime";
      method: string;
      namespacePath?: string[];
      args: unknown[];
      hasSignal?: boolean;
      signalAborted?: boolean;
      signalReason?: SerializedWorkerError;
    }
  | {
      type: "rpc_abort";
      callId: string;
      rpcId: string;
      reason?: SerializedWorkerError;
    };

/**
 * 解析同仓 ESM 路径重映射钩子 URL：
 * 源码开发态（.ts）优先加载 loader-hook.ts，构建分发态（.js）优先加载 loader-hook.js。
 */
function resolveWorkerLoaderHookUrl(): string {
  const isTsRuntime = import.meta.url.endsWith(".ts") || import.meta.url.endsWith(".mts");
  const candidates = isTsRuntime
    ? ["../platform/loader-hook.ts", "../platform/loader-hook.js", "../platform/loader-hook.mjs"]
    : ["../platform/loader-hook.js", "../platform/loader-hook.ts", "../platform/loader-hook.mjs"];

  for (const rel of candidates) {
    const candidateUrl = new URL(rel, import.meta.url);
    if (existsSync(fileURLToPath(candidateUrl))) {
      return candidateUrl.href;
    }
  }
  return new URL("../platform/loader-hook.js", import.meta.url).href;
}

/**
 * 将任意值收敛为可通过 MessagePort 结构化克隆传输的安全形态。
 */
function toCloneSafe(value: unknown, seen = new WeakSet<object>()): unknown {
  if (
    value === null ||
    value === undefined ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  ) {
    return value;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value === "function" || typeof value === "symbol") {
    return String(value);
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      stack: value.stack,
      ...("code" in value ? { code: (value as any).code } : {}),
    };
  }
  if (value instanceof Uint8Array) {
    return value;
  }
  if (typeof value === "object") {
    if (seen.has(value)) {
      return "[Circular]";
    }
    seen.add(value);
    if (Array.isArray(value)) {
      return value.map((item) => toCloneSafe(item, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v === "function" || typeof v === "symbol") continue;
      out[k] = toCloneSafe(v, seen);
    }
    return out;
  }
  return String(value);
}

function postSafe(port: MessagePort, message: WorkerToMainMessage): void {
  try {
    port.postMessage(message);
  } catch {
    port.postMessage(toCloneSafe(message));
  }
}

/**
 * 构造只读内存快照存储适配器，供 Worker 内 RuntimeConfig 零 SQLite 实例化使用。
 */
function createReadOnlySnapshotStorage(values: Record<string, unknown>): RuntimeStorage {
  const entries = new Map<string, unknown>(Object.entries(values));
  return {
    isOpen: true,
    closed: false,
    getConfig<T = unknown>(key: string): T | undefined {
      return entries.get(key) as T | undefined;
    },
    getConfigSnapshot(key: string) {
      if (!entries.has(key)) {
        return undefined;
      }
      return { value: entries.get(key) };
    },
    listConfig(): Record<string, unknown> {
      return Object.fromEntries(entries.entries());
    },
  } as unknown as RuntimeStorage;
}

interface BootstrapDeps {
  RuntimeConfig: typeof import("../runtime/context").RuntimeConfig;
  loadActions: typeof import("../project/loader").loadActions;
  loadProjectConfigAsync: typeof import("../project/loader").loadProjectConfigAsync;
  NodeModuleLoader: typeof import("../platform/module-loader").NodeModuleLoader;
  ActionDockError: typeof import("../errors").ActionDockError;
  ProcessError: typeof import("../errors").ProcessError;
  ACTION_NOT_FOUND: typeof import("../errors").ACTION_NOT_FOUND;
  describeActionLoadFailure: typeof import("../errors").describeActionLoadFailure;
  enterWorkerRun: typeof import("./side-effect-run").enterWorkerRun;
}

function serializeWorkerError(err: unknown, deps: BootstrapDeps): SerializedWorkerError {
  if (err instanceof deps.ActionDockError) {
    return {
      kind: "ActionDockError",
      name: err.name,
      code: err.code,
      message: err.message,
      details: err.details !== undefined ? toCloneSafe(err.details) : undefined,
      hint: err.hint,
      stack: err.stack,
    };
  }
  if (err instanceof deps.ProcessError) {
    return {
      kind: "ProcessError",
      name: err.name,
      code: err.code,
      message: err.message,
      details: err.details !== undefined ? toCloneSafe(err.details) : undefined,
      stack: err.stack,
    };
  }
  if (err instanceof Error) {
    const anyErr = err as any;
    return {
      kind: "Error",
      name: err.name,
      code: typeof anyErr.code === "string" ? anyErr.code : undefined,
      message: err.message,
      details: anyErr.details !== undefined ? toCloneSafe(anyErr.details) : undefined,
      hint: typeof anyErr.hint === "string" ? anyErr.hint : undefined,
      stack: err.stack,
    };
  }
  return {
    kind: "Unknown",
    message: String(err),
  };
}

function deserializeWorkerError(err: SerializedWorkerError | undefined, deps: BootstrapDeps): Error {
  if (!err) {
    return new Error("Unknown worker error");
  }
  if (err.kind === "ActionDockError" && err.code) {
    const instance = new deps.ActionDockError(
      err.code as any,
      err.message,
      err.details,
      undefined,
      err.hint
    );
    if (err.stack) instance.stack = err.stack;
    return instance;
  }
  if (err.kind === "ProcessError" && err.code) {
    const instance = new deps.ProcessError(
      err.code as any,
      err.message,
      err.details as Record<string, unknown> | undefined
    );
    if (err.stack) instance.stack = err.stack;
    return instance;
  }
  const instance = new Error(err.message);
  if (err.name) instance.name = err.name;
  if (err.code) (instance as any).code = err.code;
  if (err.details !== undefined) (instance as any).details = err.details;
  if (err.hint) (instance as any).hint = err.hint;
  if (err.stack) instance.stack = err.stack;
  return instance;
}

// 仅在真正作为 Worker 线程入口启动时执行消息循环（允许主线程仅按类型导入）
const bootstrapData = workerData as WorkerBootstrapData | null | undefined;

if (bootstrapData && bootstrapData.port) {
  const { port, packageId, packageRoot, projectConfig: initialProjectConfig } = bootstrapData;

  // 在 Worker 线程加载任何内部模块或用户源码之前先注册 ESM 路径重映射钩子
  try {
    register(resolveWorkerLoaderHookUrl());
  } catch {
    // 受限环境降级继续
  }

  let deps: BootstrapDeps | undefined;
  let cachedActions: Map<string, ActionDefinition> | undefined;
  let loadingActionsPromise: Promise<Map<string, ActionDefinition>> | undefined;
  let rpcSeq = 0;

  const pendingRpcs = new Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (reason: unknown) => void;
      cleanup?: () => void;
    }
  >();
  const callAbortControllers = new Map<string, AbortController>();
  const earlyQueue: MainToWorkerMessage[] = [];
  let ready = false;

  const initPromise = (async (): Promise<BootstrapDeps> => {
    const [contextMod, loaderMod, moduleLoaderMod, errorsMod, sideEffectRunMod] = await Promise.all([
      import("../runtime/context"),
      import("../project/loader"),
      import("../platform/module-loader"),
      import("../errors"),
      import("./side-effect-run"),
    ]);
    return {
      RuntimeConfig: contextMod.RuntimeConfig,
      loadActions: loaderMod.loadActions,
      loadProjectConfigAsync: loaderMod.loadProjectConfigAsync,
      NodeModuleLoader: moduleLoaderMod.NodeModuleLoader,
      ActionDockError: errorsMod.ActionDockError,
      ProcessError: errorsMod.ProcessError,
      ACTION_NOT_FOUND: errorsMod.ACTION_NOT_FOUND,
      describeActionLoadFailure: errorsMod.describeActionLoadFailure,
      enterWorkerRun: sideEffectRunMod.enterWorkerRun,
    };
  })();

  function sendRpc(
    callId: string,
    domain: "state" | "actions" | "process" | "runtime",
    method: string,
    args: unknown[],
    options?: {
      namespacePath?: string[];
      signal?: AbortSignal;
    }
  ): Promise<unknown> {
    const currentDeps = deps!;
    const rpcId = `${callId}:${++rpcSeq}`;
    return new Promise((resolve, reject) => {
      let cleanup: (() => void) | undefined;
      const sig = options?.signal;
      if (sig) {
        if (!sig.aborted) {
          const onAbort = () => {
            postSafe(port, {
              type: "rpc_abort",
              callId,
              rpcId,
              reason: sig.reason !== undefined ? serializeWorkerError(sig.reason, currentDeps) : undefined,
            });
          };
          sig.addEventListener("abort", onAbort, { once: true });
          cleanup = () => sig.removeEventListener("abort", onAbort);
        }
      }

      pendingRpcs.set(rpcId, { resolve, reject, cleanup });
      postSafe(port, {
        type: "rpc",
        callId,
        rpcId,
        domain,
        method,
        namespacePath: options?.namespacePath,
        args,
        hasSignal: Boolean(sig),
        signalAborted: sig?.aborted ?? false,
        signalReason:
          sig?.aborted && sig.reason !== undefined
            ? serializeWorkerError(sig.reason, currentDeps)
            : undefined,
      });
    });
  }

  function createWorkerStateStore(callId: string, namespacePath: string[] = []): StateStore {
    return {
      get<T = unknown>(key: string): Promise<T | undefined> {
        return sendRpc(callId, "state", "get", [key], { namespacePath }) as Promise<T | undefined>;
      },
      set<T = unknown>(key: string, value: T, ttl?: number): Promise<void> {
        return sendRpc(callId, "state", "set", [key, value, ttl], { namespacePath }) as Promise<void>;
      },
      delete(key: string): Promise<boolean> {
        return sendRpc(callId, "state", "delete", [key], { namespacePath }) as Promise<boolean>;
      },
      clear(prefix?: string): Promise<number> {
        return sendRpc(callId, "state", "clear", [prefix], { namespacePath }) as Promise<number>;
      },
      keys(prefix?: string): Promise<string[]> {
        return sendRpc(callId, "state", "keys", [prefix], { namespacePath }) as Promise<string[]>;
      },
      scope(namespace: string): StateStore {
        return createWorkerStateStore(callId, [...namespacePath, namespace]);
      },
    };
  }

  function createWorkerActionInvoker(callId: string): ActionInvoker {
    const invoke = async <I = unknown, O = unknown>(
      action: ActionRef | string,
      input?: I,
      options?: ActionInvokeOptions
    ): Promise<O> => {
      return (await sendRpc(callId, "actions", "invoke", [action, input, options])) as O;
    };
    const fn = (ref: string | ActionRef, input?: unknown, options?: ActionInvokeOptions) =>
      invoke(ref, input, options);
    return Object.assign(fn, { invoke });
  }

  function createWorkerProcessApi(callId: string): ProcessAPI {
    return {
      run(input: ProcessRunInput, call?: CallOptions) {
        return sendRpc(callId, "process", "run", [input], { signal: call?.signal }) as ReturnType<ProcessAPI["run"]>;
      },
      start(input: ProcessStartInput, call?: CallOptions) {
        return sendRpc(callId, "process", "start", [input], { signal: call?.signal }) as ReturnType<ProcessAPI["start"]>;
      },
      inspect(id: string, call?: CallOptions) {
        return sendRpc(callId, "process", "inspect", [id], { signal: call?.signal }) as ReturnType<ProcessAPI["inspect"]>;
      },
      list(input: ProcessListInput, call?: CallOptions) {
        return sendRpc(callId, "process", "list", [input], { signal: call?.signal }) as ReturnType<ProcessAPI["list"]>;
      },
      write(id: string, input: ProcessWriteInput, call?: CallOptions) {
        return sendRpc(callId, "process", "write", [id, input], { signal: call?.signal }) as ReturnType<ProcessAPI["write"]>;
      },
      operation(id: string, requestId: string, call?: CallOptions) {
        return sendRpc(callId, "process", "operation", [id, requestId], { signal: call?.signal }) as ReturnType<ProcessAPI["operation"]>;
      },
      read(id: string, input: ProcessReadInput, call?: CallOptions) {
        return sendRpc(callId, "process", "read", [id, input], { signal: call?.signal }) as ReturnType<ProcessAPI["read"]>;
      },
      control(id: string, input: ProcessControlInput, call?: CallOptions) {
        return sendRpc(callId, "process", "control", [id, input], { signal: call?.signal }) as ReturnType<ProcessAPI["control"]>;
      },
      stop(id: string, input: ProcessStopInput, call?: CallOptions) {
        return sendRpc(callId, "process", "stop", [id, input], { signal: call?.signal }) as ReturnType<ProcessAPI["stop"]>;
      },
    };
  }

  /**
   * 构造租约运行时 RPC 代理：只读 session 由主线程验明后下发，三个方法经 RPC 委派主线程，
   * Worker 不持有也不传递任何身份或会话字段；取消跟随本次调用的信号。
   */
  function createWorkerRuntimeApi(
    callId: string,
    session: WorkerRuntimeSession | undefined,
    signal: AbortSignal
  ): RuntimeAPI {
    const call = <T>(method: "acquireLease" | "renewLease" | "releaseLease", input: unknown): Promise<T> =>
      sendRpc(callId, "runtime", method, [input], { signal }) as Promise<T>;
    return {
      ...(session ? { session: Object.freeze({ ...session }) } : {}),
      acquireLease: (input: LeaseAcquireInput) => call<LeaseView>("acquireLease", input),
      renewLease: (input: LeaseRenewInput) => call<LeaseRenewResult>("renewLease", input),
      releaseLease: (input: LeaseReleaseInput) => call<LeaseReleaseResult>("releaseLease", input),
    };
  }

  function createWorkerLogger(callId: string): Logger {
    const emit =
      (level: "debug" | "info" | "warn" | "error") =>
      (message: string, data?: unknown): void => {
        postSafe(port, {
          type: "log",
          callId,
          level,
          message,
          ...(data !== undefined ? { data } : {}),
        });
      };
    return {
      debug: emit("debug"),
      info: emit("info"),
      warn: emit("warn"),
      error: emit("error"),
    };
  }

  function createWorkerProgress(callId: string): ProgressReporter {
    return {
      report(current: number, total?: number, message?: string): void {
        postSafe(port, {
          type: "progress",
          callId,
          current,
          ...(total !== undefined ? { total } : {}),
          ...(message !== undefined ? { message } : {}),
        });
      },
    };
  }

  async function ensureActionsLoaded(currentDeps: BootstrapDeps): Promise<Map<string, ActionDefinition>> {
    if (cachedActions) {
      return cachedActions;
    }
    if (!loadingActionsPromise) {
      loadingActionsPromise = (async () => {
        const cfg = initialProjectConfig || (await currentDeps.loadProjectConfigAsync(packageRoot));
        const loader = new currentDeps.NodeModuleLoader();
        const loaded = await currentDeps.loadActions(packageRoot, cfg.actionsDir, { loader });
        cachedActions = loaded;
        return loaded;
      })().catch((err) => {
        loadingActionsPromise = undefined;
        throw err;
      });
    }
    return loadingActionsPromise;
  }

  async function handleMessage(msg: MainToWorkerMessage): Promise<void> {
    const currentDeps = deps!;

    if (msg.type === "rpc_result") {
      const pending = pendingRpcs.get(msg.rpcId);
      if (!pending) return;
      pendingRpcs.delete(msg.rpcId);
      pending.cleanup?.();
      if (msg.ok) {
        pending.resolve(msg.value);
      } else {
        pending.reject(deserializeWorkerError(msg.error, currentDeps));
      }
      return;
    }

    if (msg.type === "abort") {
      const controller = callAbortControllers.get(msg.callId);
      if (controller && !controller.signal.aborted) {
        controller.abort(
          msg.reason
            ? deserializeWorkerError(msg.reason, currentDeps)
            : new Error("Action execution was cancelled")
        );
      }
      return;
    }

    if (msg.type === "preflight") {
      try {
        const loaded = await ensureActionsLoaded(currentDeps);
        postSafe(port, {
          type: "preflight_result",
          callId: msg.callId,
          ok: true,
          actionIds: Array.from(loaded.keys()),
        });
      } catch (err) {
        postSafe(port, {
          type: "preflight_result",
          callId: msg.callId,
          ok: false,
          error: serializeWorkerError(err, currentDeps),
        });
      }
      return;
    }

    if (msg.type === "execute") {
      const controller = new AbortController();
      if (msg.aborted) {
        controller.abort(
          msg.abortReason
            ? deserializeWorkerError(msg.abortReason, currentDeps)
            : new Error("Action execution was cancelled")
        );
      }
      callAbortControllers.set(msg.callId, controller);

      try {
        let loaded: Map<string, ActionDefinition>;
        try {
          loaded = await ensureActionsLoaded(currentDeps);
        } catch (err: any) {
          if (err instanceof currentDeps.ActionDockError) {
            throw err;
          }
          const failure = currentDeps.describeActionLoadFailure(err, {
            actionId: msg.actionId,
            packageId,
            projectRoot: packageRoot,
          });
          throw new currentDeps.ActionDockError(
            failure.code as any,
            failure.message,
            failure.details,
            undefined,
            failure.details.hint
          );
        }

        const action = loaded.get(msg.actionId);
        if (!action) {
          throw new currentDeps.ActionDockError(
            currentDeps.ACTION_NOT_FOUND,
            `Action '${msg.actionId}' not found in package '${packageId}'`
          );
        }

        const pkgStorage = createReadOnlySnapshotStorage(msg.configSnapshot.packageConfig);
        const globalStorage = msg.configSnapshot.globalConfig
          ? createReadOnlySnapshotStorage(msg.configSnapshot.globalConfig)
          : undefined;
        const runtimeConfig = new currentDeps.RuntimeConfig(
          pkgStorage,
          msg.configSnapshot.overrides,
          msg.configSnapshot.projectConfig ?? initialProjectConfig,
          globalStorage
        );

        const ctx: ActionContext = {
          config: runtimeConfig,
          state: createWorkerStateStore(msg.callId),
          actions: createWorkerActionInvoker(msg.callId),
          process: createWorkerProcessApi(msg.callId),
          log: createWorkerLogger(msg.callId),
          progress: createWorkerProgress(msg.callId),
          signal: controller.signal,
          run: Object.freeze({ ...msg.runInfo }),
          // 仅主线程显式下发时装配：未注入能力的宿主内 ctx.runtime 保持 undefined
          ...(msg.runtime
            ? { runtime: createWorkerRuntimeApi(msg.callId, msg.runtime.session, controller.signal) }
            : {}),
        };

        if (msg.workerStart) {
          controller.signal.throwIfAborted();
          if (!currentDeps.enterWorkerRun(msg.workerStart)) {
            throw new Error("Action execution was stopped before entering run");
          }
        }
        const value = await action.run(msg.input, ctx);
        postSafe(port, {
          type: "execute_result",
          callId: msg.callId,
          ok: true,
          value,
        });
      } catch (err) {
        postSafe(port, {
          type: "execute_result",
          callId: msg.callId,
          ok: false,
          error: serializeWorkerError(err, currentDeps),
        });
      } finally {
        callAbortControllers.delete(msg.callId);
      }
    }
  }

  port.on("message", (msg: MainToWorkerMessage) => {
    if (!ready) {
      earlyQueue.push(msg);
      return;
    }
    void handleMessage(msg);
  });

  initPromise
    .then((loadedDeps) => {
      deps = loadedDeps;
      ready = true;
      while (earlyQueue.length > 0) {
        const next = earlyQueue.shift()!;
        void handleMessage(next);
      }
    })
    .catch((err) => {
      // 引导初始化失败时直接抛出未捕获错误，由主线程 Worker error/exit 监听器接管与熔断
      setImmediate(() => {
        throw err;
      });
    });
}
