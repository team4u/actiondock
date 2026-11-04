import { randomUUID } from "node:crypto";
import { fork, type ChildProcess } from "node:child_process";
import type {
  ActionRef,
  ExecutionResult,
  JsonValue,
  RunRecord,
} from "@actiondock/sdk";
import type {
  ActionSpec,
  ActionSummary,
  ListActionsOptions,
  PackageInfo,
  PlaybookSpec,
  PlaybookSummary,
} from "../package/types";
import type {
  CancelResult,
  ExecutionTicket,
} from "../execution/types";
import type { RunOptions } from "../invocation/types";
import { DiagnosticForwarder } from "./diagnostic";
import {
  ActionDockError,
  type ErrorCode,
  CAPABILITY_UNAVAILABLE,
  EXECUTION_ABORTED,
  HOST_PROCESS_EXITED,
  INVALID_ARGUMENT,
  IPC_ERROR,
  SERVICE_CLOSED,
} from "../errors";
import type {
  ActionDockService,
  ConfigPort,
  ConfigValueView,
  DiscoveryPort,
  ExecutionPort,
  ListRunsOptions,
  RunReadOptions,
  RunsPort,
  StatePort,
  StateScopeOptions,
} from "../service/types";
import type { StateEntry } from "../storage/types";
import type {
  IpcAbortMessage,
  IpcCallMessage,
  IpcResponseMessage,
  IpcServiceOptions,
} from "./types";

/**
 * 创建标准 AbortError 异常对象。
 */
export function createAbortError(reason?: unknown): Error {
  const message =
    reason instanceof Error
      ? (reason.message || "The operation was aborted")
      : reason !== undefined
        ? String(reason)
        : "The operation was aborted";
  const err = new Error(message, reason !== undefined ? { cause: reason } : undefined);
  err.name = "AbortError";
  return err;
}

/**
 * 跨进程取消信号占位标记字段名。
 * AbortSignal 不可序列化，序列化 options 时把 signal 字段替换为该标记，
 * 宿主侧识别后重建 AbortController 并接入 abort 消息通知链路。
 */
export const IPC_SIGNAL_MARKER = "__ipcSignal";

/**
 * 判断执行选项中是否携带跨进程取消信号占位标记。
 */
export function hasIpcSignalMarker(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<string, unknown>)[IPC_SIGNAL_MARKER] === true
  );
}

/**
 * 安全收敛可跨进程传递的数据值，过滤函数、undefined、Symbol、BigInt 并防御循环引用。
 */
function sanitizeIpcValue(value: unknown, ancestors: Set<object>): unknown {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "undefined" || typeof value === "function" || typeof value === "symbol" || typeof value === "bigint") {
    return undefined;
  }
  if (typeof value === "object") {
    if (ancestors.has(value)) {
      return undefined;
    }
    ancestors.add(value);

    try {
      if (Array.isArray(value)) {
        const result: unknown[] = [];
        for (const item of value) {
          const sanitized = sanitizeIpcValue(item, ancestors);
          if (sanitized !== undefined) {
            result.push(sanitized);
          }
        }
        return result;
      }

      const result: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(value)) {
        const sanitized = sanitizeIpcValue(val, ancestors);
        if (sanitized !== undefined) {
          result[key] = sanitized;
        }
      }
      return result;
    } finally {
      ancestors.delete(value);
    }
  }
  return undefined;
}

/**
 * 序列化执行选项与查询选项的边界收敛函数。
 *
 * 序列化边界决策：
 * - 剥离不可序列化对象：AbortSignal 无法通过 Node IPC 通道传递，在此转换为 IPC_SIGNAL_MARKER 占位标记，由远端宿主根据标记重建 AbortController 接入取消链路。
 * - 过滤非安全值：全面剔除函数、undefined、Symbol 与 BigInt 等无法安全跨进程传递的值，防止 IPC 序列化异常或意外的远端反射。
 * - 循环引用防御：递归遍历嵌套对象（如 config 配置项或 filter 筛选条件）时基于调用栈祖先集合进行环检测，阻断循环引用进入 IPC 通道，且不误伤跨字段复用的合法对象。
 * - 支持跨进程选项透传：安全保留 RunOptions 与 RunReadOptions、ListRunsOptions 中的合法字段（包含 timeoutMs、config、requestId、limit、offset、packageId、action、status、since、until、requestIds、filter 等）。
 */
export function markIpcSignal<T extends Record<string, any>>(
  options?: T
): Record<string, unknown> | undefined {
  if (!options || typeof options !== "object") return undefined;
  const ancestors = new Set<object>();
  ancestors.add(options);

  try {
    const clean: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(options)) {
      if (key === "signal") {
        if (value) {
          clean[IPC_SIGNAL_MARKER] = true;
        }
        continue;
      }
      const sanitized = sanitizeIpcValue(value, ancestors);
      if (sanitized !== undefined) {
        clean[key] = sanitized;
      }
    }
    return clean;
  } finally {
    ancestors.delete(options);
  }
}

/**
 * IPC 远端调用函数签名：方法名与参数列表映射到子进程远端调用。
 */
export type IpcCallRemote = <T>(method: string, args: unknown[], signal?: AbortSignal) => Promise<T>;

/**
 * 生成 IPC 服务端口集合（发现、执行、运行记录与管理）。
 * 端口方法全部转发到 callRemote，方法名与参数列表即唯一事实源。
 */
export function createIpcPorts(callRemote: IpcCallRemote): {
  discovery: DiscoveryPort;
  execution: ExecutionPort;
  runs: RunsPort;
  management?: { config: ConfigPort; state: StatePort };
} {
  /**
   * 生成方法级端口转发器：把端口方法调用映射为 callRemote 远端调用。
   * 方法名与参数列表的对应关系即唯一事实源，杜绝手写转发样板膨胀。
   */
  const forward = <T>(method: string, args: unknown[], signal?: AbortSignal): Promise<T> =>
    callRemote<T>(method, args, signal);

  const discovery: DiscoveryPort = {
    async listPackages(): Promise<PackageInfo[]> {
      return forward<PackageInfo[]>("listPackages", []);
    },

    async listActions(opts?: ListActionsOptions): Promise<ActionSummary[]> {
      return forward<ActionSummary[]>("listActions", [opts]);
    },

    async describeAction(ref: ActionRef | string): Promise<ActionSpec> {
      return forward<ActionSpec>("describeAction", [ref]);
    },

    async listPlaybooks(opts?: { intent?: string; package?: string }): Promise<PlaybookSummary[]> {
      return forward<PlaybookSummary[]>("listPlaybooks", [opts]);
    },

    async describePlaybook(id: string): Promise<PlaybookSpec> {
      return forward<PlaybookSpec>("describePlaybook", [id]);
    },
  };

  const execution: ExecutionPort = {
    async run(
      ref: ActionRef | string,
      input?: unknown,
      opts?: RunOptions
    ): Promise<ExecutionResult> {
      if (opts?.signal?.aborted) {
        return {
          ok: false,
          runId: randomUUID(),
          error: {
            code: EXECUTION_ABORTED,
            message: "Execution was aborted before starting",
          },
        };
      }
      const serializableOptions = markIpcSignal(opts);
      return callRemote<ExecutionResult>("runAction", [ref, input ?? {}, serializableOptions], opts?.signal);
    },

    async start(
      ref: ActionRef | string,
      input?: unknown,
      opts?: RunOptions
    ): Promise<ExecutionTicket> {
      if (opts?.signal?.aborted) {
        throw new ActionDockError(EXECUTION_ABORTED, "Execution was aborted before starting");
      }
      const serializableOptions = markIpcSignal(opts);
      return callRemote<ExecutionTicket>("startAction", [ref, input ?? {}, serializableOptions], opts?.signal);
    },
  };

  const runs: RunsPort = {
    async list(query?: ListRunsOptions, options?: RunReadOptions): Promise<RunRecord[]> {
      const signal = options?.signal ?? query?.signal;
      if (signal?.aborted) {
        throw createAbortError(signal.reason);
      }
      const serializableQuery = markIpcSignal(query);
      const serializableOptions = markIpcSignal(options);
      const args =
        serializableOptions !== undefined
          ? [serializableQuery ?? {}, serializableOptions]
          : [serializableQuery];
      return forward<RunRecord[]>("listRuns", args, signal);
    },

    async count(query?: ListRunsOptions, options?: RunReadOptions): Promise<number> {
      const signal = options?.signal ?? query?.signal;
      if (signal?.aborted) {
        throw createAbortError(signal.reason);
      }
      const serializableQuery = markIpcSignal(query);
      const serializableOptions = markIpcSignal(options);
      const args =
        serializableOptions !== undefined
          ? [serializableQuery ?? {}, serializableOptions]
          : [serializableQuery];
      return forward<number>("countRuns", args, signal);
    },

    async get(runId: string, options?: RunReadOptions): Promise<RunRecord | undefined> {
      const signal = options?.signal ?? (options as any)?.query?.signal;
      if (signal?.aborted) {
        throw createAbortError(signal.reason);
      }
      const serializableOptions = markIpcSignal(options);
      const args = serializableOptions !== undefined ? [runId, serializableOptions] : [runId];
      const res = await forward<RunRecord | null | undefined>("getRun", args, signal);
      return res ?? undefined;
    },

    async cancel(runId: string, reason?: string): Promise<CancelResult> {
      return forward<CancelResult>("cancelRun", [runId, reason]);
    },

    async clear(opts?: { packageId?: string; actionId?: string; status?: string; olderThanMs?: number; keep?: number }): Promise<number> {
      return forward<number>("clearRuns", [opts]);
    },

    async cleanExpired(policy?: import("../storage/types").RunsRetentionPolicy): Promise<number> {
      return forward<number>("cleanExpiredRuns", [policy]);
    },
  };

  const management = {
    config: {
      async get(packageId: string, key: string): Promise<ConfigValueView> {
        return forward<ConfigValueView>("getConfig", [packageId, key]);
      },

      async set(packageId: string, key: string, value: JsonValue): Promise<void> {
        return forward<void>("setConfig", [packageId, key, value]);
      },

      async delete(packageId: string, key: string): Promise<boolean> {
        return forward<boolean>("deleteConfig", [packageId, key]);
      },

      async list(packageId: string): Promise<ConfigValueView[]> {
        return forward<ConfigValueView[]>("listConfig", [packageId]);
      },
    },

    state: {
      async get<T extends JsonValue = JsonValue>(
        packageId: string,
        actionId: string,
        key: string,
        opts?: StateScopeOptions
      ): Promise<T | undefined> {
        return forward<T | undefined>("getState", [packageId, actionId, key, opts]);
      },

      async set<T extends JsonValue = JsonValue>(
        packageId: string,
        actionId: string,
        key: string,
        value: T,
        opts?: StateScopeOptions
      ): Promise<void> {
        return forward<void>("setState", [packageId, actionId, key, value, opts]);
      },

      async delete(
        packageId: string,
        actionId: string,
        key: string,
        opts?: StateScopeOptions
      ): Promise<boolean> {
        return forward<boolean>("deleteState", [packageId, actionId, key, opts]);
      },

      async list(
        packageId: string,
        actionId?: string,
        opts?: StateScopeOptions
      ): Promise<string[]> {
        return forward<string[]>("listStateKeys", [packageId, actionId, opts]);
      },

      async clear(
        packageId: string,
        actionId?: string,
        opts?: StateScopeOptions
      ): Promise<number> {
        return forward<number>("clearState", [packageId, actionId, opts]);
      },

      async listEntries(
        packageId: string,
        opts?: any
      ): Promise<StateEntry[]> {
        return forward<StateEntry[]>("listStateEntries", [packageId, opts]);
      },
    },
  };

  return { discovery, execution, runs, management };
}

/**
 * 基于 Node IPC 监督进程通信通道的 ActionDockService 实现。
 * 遵循标准 Service Ports 体系，隔离子进程生命周期并暴露结构化服务端口。
 */
export class IpcActionDockService implements ActionDockService {
  private child: ChildProcess;
  private forwarder: DiagnosticForwarder;
  private pendingCalls = new Map<
    string,
    {
      resolve: (val: any) => void;
      reject: (err: any) => void;
      method: string;
    }
  >();
  private isClosed = false;
  private exitError?: Error;
  private readyPromise: Promise<void>;

  public readonly discovery: DiscoveryPort;
  public readonly execution: ExecutionPort;
  public readonly runs: RunsPort;
  public readonly management?: {
    config: ConfigPort;
    state: StatePort;
  };

  constructor(options: IpcServiceOptions) {
    this.forwarder = new DiagnosticForwarder({
      target: options.diagnosticTarget,
    });

    if (options.childProcess) {
      this.child = options.childProcess;
    } else if (options.scriptPath) {
      this.child = fork(options.scriptPath, options.scriptArgs || [], {
        cwd: options.cwd || process.cwd(),
        env: options.env || process.env,
        stdio: ["pipe", "pipe", "pipe", "ipc"],
      });
    } else {
      throw new ActionDockError(INVALID_ARGUMENT, "IpcActionDockService requires either 'childProcess' or 'scriptPath'");
    }

    if (this.child.stdout) {
      this.forwarder.attach(this.child.stdout, "stdout");
    }
    if (this.child.stderr) {
      this.forwarder.attach(this.child.stderr, "stderr");
    }

    let resolveReady: () => void;
    this.readyPromise = new Promise<void>((r) => {
      resolveReady = r;
    });

    this.child.on("message", (msg: any) => {
      if (!msg || typeof msg !== "object") return;

      if (msg.type === "ready") {
        resolveReady();
      } else if (msg.type === "response") {
        const resp = msg as IpcResponseMessage;
        const pending = this.pendingCalls.get(resp.id);
        if (pending) {
          this.pendingCalls.delete(resp.id);
          if (resp.ok) {
            pending.resolve(resp.data);
          } else {
            const isAbort =
              resp.error?.code === "EXECUTION_ABORTED" ||
              resp.error?.code === "OPERATION_ABORTED" ||
              resp.error?.code === "ABORT_ERR" ||
              (resp.error?.details as any)?.name === "AbortError";
            const err = isAbort
              ? createAbortError(resp.error?.message)
              : new ActionDockError(
                  (resp.error?.code as ErrorCode) || IPC_ERROR,
                  resp.error?.message || "IPC Service call failed",
                  resp.error?.details as Record<string, unknown> | undefined
                );
            pending.reject(err);
          }
        }
      }
    });

    this.child.on("exit", (code, signal) => {
      const exitMsg = `Host process exited prematurely with code ${code ?? signal ?? "unknown"}`;
      const err = new ActionDockError(HOST_PROCESS_EXITED, exitMsg);
      this.exitError = err;
      this.isClosed = true;

      // 快速失败所有待处理调用
      for (const pending of this.pendingCalls.values()) {
        if (pending.method === "runAction") {
          pending.resolve({
            ok: false,
            runId: randomUUID(),
            error: {
              code: HOST_PROCESS_EXITED,
              message: exitMsg,
            },
          });
        } else {
          pending.reject(err);
        }
      }
      this.pendingCalls.clear();
      this.forwarder.detachAll();
      resolveReady();
    });

    const ports = createIpcPorts(<T>(method: string, args: unknown[], signal?: AbortSignal) =>
      this.callRemote<T>(method, args, signal)
    );
    this.discovery = ports.discovery;
    this.execution = ports.execution;
    this.runs = ports.runs;
    if (options.enableManagement !== false) {
      this.management = ports.management;
    }
  }

  private async callRemote<T>(method: string, args: unknown[], signal?: AbortSignal): Promise<T> {
    if (this.isClosed || this.exitError) {
      if (method === "runAction") {
        return {
          ok: false,
          runId: randomUUID(),
          error: {
            code: HOST_PROCESS_EXITED,
            message: this.exitError?.message || "Host process is already closed",
          },
        } as unknown as T;
      }
      throw this.exitError || new ActionDockError(SERVICE_CLOSED, `IpcActionDockService is closed: cannot call '${method}'`);
    }

    await this.readyPromise;

    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }

    const id = randomUUID();
    const message: IpcCallMessage = {
      id,
      type: "call",
      method,
      args,
    };

    let onAbort: (() => void) | undefined;
    if (signal && !signal.aborted) {
      onAbort = () => {
        this.sendAbort(id);
        if (method !== "runAction") {
          const pending = this.pendingCalls.get(id);
          if (pending) {
            this.pendingCalls.delete(id);
            pending.reject(createAbortError(signal.reason));
          }
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }

    return new Promise<T>((resolve, reject) => {
      this.pendingCalls.set(id, { resolve, reject, method });

      try {
        if (!this.child.send) {
          throw new ActionDockError(CAPABILITY_UNAVAILABLE, "ChildProcess IPC channel is not available");
        }
        this.child.send(message, (err) => {
          if (err) {
            this.pendingCalls.delete(id);
            reject(err);
          }
        });
      } catch (err) {
        this.pendingCalls.delete(id);
        reject(err);
      }
    }).finally(() => {
      if (onAbort && signal) {
        signal.removeEventListener("abort", onAbort);
      }
    });
  }

  private sendAbort(id: string): void {
    if (this.isClosed) return;
    try {
      const abortMsg: IpcAbortMessage = { id, type: "abort" };
      if (this.child.send) {
        this.child.send(abortMsg);
      }
    } catch (err) {
      process.stderr.write(
        `[IPC Service] Failed to send abort for call '${id}': ${
          err instanceof Error ? err.message : String(err)
        }\n`
      );
    }
  }

  async info(): Promise<PackageInfo[]> {
    return this.discovery.listPackages();
  }

  get process(): ChildProcess {
    return this.child;
  }

  async waitReady(): Promise<void> {
    return this.readyPromise;
  }

  async close(): Promise<void> {
    if (this.isClosed) return;
    if (this.child.exitCode !== null) {
      this.forwarder.detachAll();
      return;
    }

    const exitPromise = new Promise<void>((resolve) => {
      this.child.once("exit", () => resolve());
    });

    try {
      if (this.child.connected) {
        this.child.send({ type: "close" });
      }
    } catch {
      // 忽略发送关闭消息异常
    }

    const termTimer = setTimeout(() => {
      if (this.child.exitCode === null) {
        try {
          this.child.kill("SIGTERM");
        } catch {}
      }
    }, 1500);

    const killTimer = setTimeout(() => {
      if (this.child.exitCode === null) {
        try {
          this.child.kill("SIGKILL");
        } catch {}
      }
    }, 3000);

    try {
      await exitPromise;
    } finally {
      clearTimeout(termTimer);
      clearTimeout(killTimer);
      this.forwarder.detachAll();
    }
  }
}
