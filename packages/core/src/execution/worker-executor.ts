import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { MessageChannel, Worker, type MessagePort } from "node:worker_threads";
import type {
  ActionContext,
  ActionContract,
  ActionDefinition,
  Config,
  RuntimeError,
  StateStore,
} from "@actiondock/sdk";
import {
  ACTION_LOAD_FAILED,
  ACTION_NOT_FOUND,
  ACTION_TIMEOUT,
  ActionDockError,
  CAPABILITY_UNAVAILABLE,
  EXECUTION_FAILED,
  INVALID_ARGUMENT,
  ProcessError,
  SERVICE_CLOSED,
  isConfigEncryptionError,
  type ErrorCode,
} from "../errors";
import { isConfigTemplate } from "../project/config-declarations";
import { loadProjectConfigAsync } from "../project/loader";
import type { ActionManifestEntry, ProjectConfig } from "../project/types";
import { RuntimeConfig } from "../runtime/context";
import type { RuntimeStorage } from "../storage/types";
import { pathExistsAsync } from "../utils";
import type { LocalActionLoadResult, LocalActionLoader } from "./local-action-loader";
import type { LocalActionResolver } from "./types";
import {
  createWorkerRunStart,
  sideEffectRuns,
  sideEffectInterruptedError,
  stopPendingWorkerRun,
  type WorkerRunStart,
} from "./side-effect-run";
import type {
  MainToWorkerMessage,
  SerializedWorkerError,
  WorkerBootstrapData,
  WorkerConfigSnapshot,
  WorkerRuntimeSession,
  WorkerToMainMessage,
} from "./worker-bootstrap";

export type { SerializedWorkerError, WorkerConfigSnapshot, WorkerRuntimeSession } from "./worker-bootstrap";

/** 默认 Worker 连续崩溃熔断阈值（达到后停止拉起并立即返回明确诊断）。 */
export const DEFAULT_WORKER_MAX_CONSECUTIVE_CRASHES = 3;

/** 默认旧代次 Worker 排水宽限期（毫秒）。 */
export const DEFAULT_WORKER_DRAIN_GRACE_MS = 30_000;

/** 单个包代次 Worker 执行器构造选项。 */
export interface WorkerGenerationOptions {
  /** 包逻辑标识 */
  packageId: string;
  /** 包根目录物理绝对路径 */
  packageRoot: string;
  /** 代次唯一标识（缺省自动生成） */
  generationId?: string;
  /** 已加载的工程配置快照（可选；缺省时由 Worker 自行读取 actiondock.json） */
  projectConfig?: ProjectConfig;
  /** 连续崩溃熔断阈值（默认 3） */
  maxConsecutiveCrashes?: number;
  /** 排水宽限期（毫秒，默认 30000） */
  drainGraceMs?: number;
  /** 自定义配置快照提取器（可选，默认从 ActionContext.config 自动提取） */
  snapshotConfig?: (ctx: ActionContext) => WorkerConfigSnapshot;
  /** Worker 异常崩溃回调（供宿主记录诊断与观测日志） */
  onWorkerCrash?: (info: WorkerCrashInfo) => void;
  /**
   * 闲置回收后再次使用前的守卫（可选）：休眠代次收到调用时先经此复核再唤醒线程。
   * 由宿主在重新加载链内核对真实路径与实际磁盘清单，清单已变化时走换代替换并抛出，
   * 保证未发布的清单变更绝不落在旧登记身份下。未提供守卫的代次不允许闲置回收。
   */
  beforeReactivate?: () => Promise<void>;
  /** 闲置起点使用的时钟（毫秒，缺省 Date.now）；宿主注入自身时钟以便与巡检宽限同一时间源 */
  now?: () => number;
}

/** Worker 异常崩溃诊断信息。 */
export interface WorkerCrashInfo {
  packageId: string;
  generationId: string;
  exitCode: number | null;
  reason: string;
  consecutiveCrashes: number;
  circuitBreakerOpen: boolean;
}

/** 预检结果（校验包入口语法与导出合法性，失败时可拒绝换代以保留旧代次）。 */
export type WorkerPreflightResult =
  | { ok: true; actionIds: string[] }
  | { ok: false; error: RuntimeError };

/**
 * 解析 Worker 引导脚本 URL：
 * 源码开发态（.ts）优先加载 worker-bootstrap.ts，编译分发态（.js）优先加载 worker-bootstrap.js。
 */
export function resolveWorkerBootstrapUrl(): URL {
  const isTsRuntime = import.meta.url.endsWith(".ts") || import.meta.url.endsWith(".mts");
  const candidates = isTsRuntime
    ? ["./worker-bootstrap.ts", "./worker-bootstrap.js", "./worker-bootstrap.mjs"]
    : ["./worker-bootstrap.js", "./worker-bootstrap.ts", "./worker-bootstrap.mjs"];

  for (const rel of candidates) {
    const candidate = new URL(rel, import.meta.url);
    if (existsSync(fileURLToPath(candidate))) {
      return candidate;
    }
  }
  return new URL("./worker-bootstrap.js", import.meta.url);
}

/** 将任意值收敛为可通过 MessagePort 结构化克隆的安全形态。 */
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

function serializeMainError(err: unknown): SerializedWorkerError {
  if (err instanceof ActionDockError) {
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
  if (err instanceof ProcessError) {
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

function deserializeMainError(err: SerializedWorkerError | undefined): Error {
  if (!err) {
    return new Error("Unknown worker error");
  }
  if (err.kind === "ActionDockError" && err.code) {
    const instance = new ActionDockError(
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
    const instance = new ProcessError(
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

function postMainSafe(port: MessagePort, msg: MainToWorkerMessage): void {
  try {
    port.postMessage(msg);
  } catch {
    if (msg.type === "execute" && msg.workerStart) {
      const { workerStart, ...rest } = msg;
      port.postMessage({ ...(toCloneSafe(rest) as typeof rest), workerStart });
    } else {
      port.postMessage(toCloneSafe(msg));
    }
  }
}

/**
 * 在主线程一次性提取当前执行的只读配置快照，供 Worker 内零 SQLite 实例化 RuntimeConfig。
 */
export function extractWorkerConfigSnapshot(
  config: Config,
  fallbackProjectConfig?: ProjectConfig
): WorkerConfigSnapshot {
  const anyCfg = config as any;
  if (
    config instanceof RuntimeConfig ||
    (anyCfg &&
      typeof anyCfg === "object" &&
      anyCfg.storage &&
      typeof anyCfg.storage.listConfig === "function")
  ) {
    const overridesMap = anyCfg.overrides instanceof Map ? anyCfg.overrides : new Map<string, unknown>();
    const overrides = Object.fromEntries(overridesMap.entries());
    const storage = anyCfg.storage as RuntimeStorage;
    const globalStorage = anyCfg.globalStorage as RuntimeStorage | undefined;
    const projectConfig = (anyCfg.projectConfig as ProjectConfig | undefined) ?? fallbackProjectConfig;

    const packageConfig = storage.listConfig();
    let globalConfig: Record<string, unknown> | undefined;
    if (globalStorage) {
      try {
        globalConfig = globalStorage.listConfig();
      } catch (err) {
        if (isConfigEncryptionError(err)) {
          throw err;
        }
        console.warn(
          `[actiondock] global config snapshot failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    return {
      overrides: toCloneSafe(overrides) as Record<string, unknown>,
      packageConfig: toCloneSafe(packageConfig) as Record<string, unknown>,
      ...(globalConfig ? { globalConfig: toCloneSafe(globalConfig) as Record<string, unknown> } : {}),
      ...(projectConfig ? { projectConfig: toCloneSafe(projectConfig) as ProjectConfig } : {}),
    };
  }

  // 回退路径：非 RuntimeConfig 的自定义测试 Config 实现，按清单声明的具体键抓取快照
  const overrides: Record<string, unknown> = {};
  if (fallbackProjectConfig?.config) {
    for (const key of Object.keys(fallbackProjectConfig.config)) {
      if (isConfigTemplate(key)) continue;
      if (config.has(key)) {
        overrides[key] = config.get(key);
      }
    }
  }
  return {
    overrides: toCloneSafe(overrides) as Record<string, unknown>,
    packageConfig: {},
    ...(fallbackProjectConfig ? { projectConfig: toCloneSafe(fallbackProjectConfig) as ProjectConfig } : {}),
  };
}

interface ActiveWorkerCall {
  callId: string;
  actionId: string;
  ctx: ActionContext;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
  cleanupSignal?: () => void;
  workerStart?: WorkerRunStart;
  rpcControllers: Map<string, AbortController>;
}

interface PendingPreflight {
  callId: string;
  resolve: (result: WorkerPreflightResult) => void;
}

const ALLOWED_STATE_METHODS = new Set(["get", "set", "delete", "clear", "keys"]);
const ALLOWED_PROCESS_METHODS = new Set([
  "run",
  "start",
  "inspect",
  "list",
  "write",
  "operation",
  "read",
  "control",
  "stop",
]);

/** 租约运行时 RPC 白名单：仅三个 SDK 方法，不开放任何身份或会话字段 */
const ALLOWED_RUNTIME_METHODS = new Set(["acquireLease", "renewLease", "releaseLease"]);

/** 各租约方法允许的输入键；owner、session、use 等身份字段一律不得由 Worker 自报 */
const RUNTIME_RPC_INPUT_KEYS: Record<string, readonly string[]> = {
  acquireLease: ["processId", "ttl"],
  renewLease: ["leaseId", "ttl"],
  releaseLease: ["leaseId", "graceMs"],
};

/**
 * 校验 Worker 发起的租约 RPC 入参：必须是单个普通对象且只含该方法允许的输入键。
 * 身份、会话与调用标识只能来自主线程已验明的调用上下文，Worker 自报即拒绝。
 */
export function assertRuntimeRpcInput(method: string, args: unknown[]): void {
  const allowedKeys = RUNTIME_RPC_INPUT_KEYS[method];
  if (!ALLOWED_RUNTIME_METHODS.has(method) || !allowedKeys) {
    throw new ActionDockError(INVALID_ARGUMENT, `Unsupported runtime RPC method '${method}'`);
  }
  const [input, ...rest] = args;
  if (
    rest.length > 0 ||
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)
  ) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      `Runtime RPC '${method}' accepts a single plain input object with keys ${allowedKeys.join(", ")}`
    );
  }
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== "string" || !allowedKeys.includes(key)) {
      throw new ActionDockError(
        INVALID_ARGUMENT,
        `Runtime RPC '${method}' rejects field '${String(key)}': only ${allowedKeys.join(", ")} are accepted; identity and session references cannot be supplied by the Worker`
      );
    }
  }
}

/**
 * 单包单代次 Worker 线程执行器。
 *
 * 每个实例持有单一包代次对应的独立 `node:worker_threads` 线程与单通道 `MessagePort`，
 * 完整隔离 V8 / ESM 模块缓存，支持：
 * - `ctx.config` 只读快照实例化（Worker 内零 SQLite 打开）；
 * - `ctx.state`、`ctx.actions.invoke`、`ctx.process` 经 `MessagePort` 结构化异步 RPC 委派主线程；
 * - `ctx.log`、`ctx.progress` 单向消息直通主线程；
 * - `ctx.signal` 中止消息驱动线程内 `AbortController`；
 * - 无阻塞排水收尾与连续崩溃熔断（默认上限 3 次）。
 */
export class WorkerGenerationRunner {
  public readonly packageId: string;
  public readonly packageRoot: string;
  public readonly generationId: string;
  public readonly projectConfig?: ProjectConfig;

  private readonly maxConsecutiveCrashes: number;
  private readonly defaultDrainGraceMs: number;
  private readonly snapshotConfig?: (ctx: ActionContext) => WorkerConfigSnapshot;
  private readonly onWorkerCrash?: (info: WorkerCrashInfo) => void;
  private readonly beforeReactivate?: () => Promise<void>;
  private readonly now: () => number;

  private worker?: Worker;
  private port?: MessagePort;
  private readonly activeCalls = new Map<string, ActiveWorkerCall>();
  private readonly pendingPreflights = new Map<string, PendingPreflight>();

  private draining = false;
  private terminated = false;
  private consecutiveCrashes = 0;
  private circuitBroken = false;
  private lastCrashReason?: string;

  /** 自上次在途调用与预检归零起的闲置起点；有线程且无在途工作时才有值 */
  private idleSinceMs?: number;
  /** 闲置回收进行中：线程正在有意释放，新调用不再投向旧线程 */
  private hibernating = false;
  /** 已闲置回收：线程已释放，代次对象与登记身份保留，再次使用前必须经守卫重新激活 */
  private hibernated = false;
  private hibernatePromise?: Promise<void>;
  private wakePromise?: Promise<void>;

  private drainPromise?: Promise<void>;
  private resolveDrain?: () => void;
  private drainTimer?: NodeJS.Timeout;

  constructor(options: WorkerGenerationOptions) {
    this.packageId = options.packageId;
    this.packageRoot = options.packageRoot;
    this.generationId = options.generationId || `gen-${randomUUID().slice(0, 8)}`;
    this.projectConfig = options.projectConfig;
    this.maxConsecutiveCrashes = Math.max(
      1,
      options.maxConsecutiveCrashes ?? DEFAULT_WORKER_MAX_CONSECUTIVE_CRASHES
    );
    this.defaultDrainGraceMs = options.drainGraceMs ?? DEFAULT_WORKER_DRAIN_GRACE_MS;
    this.snapshotConfig = options.snapshotConfig;
    this.onWorkerCrash = options.onWorkerCrash;
    this.beforeReactivate = options.beforeReactivate;
    this.now = options.now ?? Date.now;
  }

  get activeCallsCount(): number {
    return this.activeCalls.size;
  }

  get isDraining(): boolean {
    return this.draining;
  }

  get isTerminated(): boolean {
    return this.terminated;
  }

  get isWorkerAlive(): boolean {
    return this.worker !== undefined;
  }

  get isCircuitBroken(): boolean {
    return this.circuitBroken;
  }

  get crashCount(): number {
    return this.consecutiveCrashes;
  }

  get crashReason(): string | undefined {
    return this.lastCrashReason;
  }

  /** 闲置起点（毫秒时间戳）；线程存活且无在途调用与预检时才有值，忙碌、排水或休眠期间为 undefined */
  get idleSince(): number | undefined {
    return this.idleSinceMs;
  }

  /** 是否处于闲置状态：线程存活且无在途调用与预检 */
  get isIdle(): boolean {
    return this.idleSinceMs !== undefined;
  }

  /** 是否已被闲置回收（线程已释放，代次对象与登记身份保留） */
  get isHibernated(): boolean {
    return this.hibernated || this.hibernating;
  }

  /**
   * 闲置回收：线程存活且无在途调用与预检时立即释放 Worker 线程，保留代次对象、登记身份与静态目录。
   * 与新受理互斥：标记后到达的调用不再投向旧线程，而是等待重新激活；已登记的在途调用不会被中断。
   * 只有提供重新激活守卫的代次才允许回收，保证唤醒前必经宿主的来源与清单复核。
   * 返回是否处于已回收状态；忙碌、排水、已终止或缺少守卫时返回 false 且不改变任何状态。
   */
  async hibernate(): Promise<boolean> {
    if (this.terminated || this.draining || this.wakePromise) return false;
    if (this.hibernated) {
      return true;
    }
    if (
      this.hibernating ||
      this.worker === undefined ||
      this.activeCalls.size > 0 ||
      this.pendingPreflights.size > 0 ||
      this.beforeReactivate === undefined
    ) {
      return false;
    }
    this.hibernating = true;
    this.idleSinceMs = undefined;
    this.consecutiveCrashes = 0;
    this.hibernatePromise = this.releaseWorkerThread()
      .finally(() => {
        this.hibernating = false;
        this.hibernated = !this.terminated;
        this.hibernatePromise = undefined;
      });
    await this.hibernatePromise;
    return this.hibernated;
  }

  /**
   * 显式重新激活已回收的代次：调用方已在重新加载链内完成来源与清单复核，
   * 这里直接唤醒线程并按配置预检；预检失败时重新释放线程回到已回收状态并透传加载错误。
   * 并发调用合并到同一在途唤醒；已唤醒时为空操作；排水或已终止时拒绝。
   */
  async reactivate(options?: { preflight?: boolean }): Promise<void> {
    await this.wakeInternal(options);
  }

  /**
   * 在隔离 Worker 内预检加载当前代次的全部 Action 入口，验证语法与导出合法性。
   * 已回收的代次必须先经重新加载链显式重新激活，不允许绕过守卫直接拉起线程。
   */
  async preflight(): Promise<WorkerPreflightResult> {
    if (this.isHibernated || this.wakePromise) {
      return {
        ok: false,
        error: {
          code: SERVICE_CLOSED,
          message: `Worker generation '${this.generationId}' for package '${this.packageId}' is hibernated; reactivate it through the host reload chain before preflight`,
        },
      };
    }
    return this.runPreflight();
  }

  private async runPreflight(): Promise<WorkerPreflightResult> {
    if (this.terminated || this.draining) {
      return {
        ok: false,
        error: {
          code: SERVICE_CLOSED,
          message: `Worker generation '${this.generationId}' for package '${this.packageId}' is closed`,
        },
      };
    }
    if (this.circuitBroken) {
      return {
        ok: false,
        error: {
          code: EXECUTION_FAILED,
          message: this.buildCircuitBreakerMessage(),
          details: {
            packageId: this.packageId,
            generationId: this.generationId,
            consecutiveCrashes: this.consecutiveCrashes,
            circuitBreakerOpen: true,
          },
        },
      };
    }

    const port = this.ensureWorker();
    const callId = `preflight-${randomUUID()}`;
    this.markBusy();

    return new Promise<WorkerPreflightResult>((resolve) => {
      this.pendingPreflights.set(callId, { callId, resolve });
      postMainSafe(port, {
        type: "preflight",
        callId,
      });
    });
  }

  /**
   * 在当前代次 Worker 线程中执行指定 Action。
   * 已回收的代次先经守卫重新激活：守卫由宿主复核来源与清单，清单已变化时抛出而不在旧身份下加载实现。
   */
  async execute(actionId: string, input: unknown, ctx: ActionContext): Promise<unknown> {
    const trackedRun = sideEffectRuns.get(ctx);
    const workerStart = trackedRun ? createWorkerRunStart() : undefined;
    if (trackedRun) trackedRun.workerStart = workerStart;
    if (this.terminated || this.draining) {
      throw new ActionDockError(
        SERVICE_CLOSED,
        `Worker generation '${this.generationId}' for package '${this.packageId}' is no longer accepting new calls`
      );
    }
    if (this.hibernated || this.hibernating || this.wakePromise) {
      await this.reactivateImplicitly();
      if (this.terminated || this.draining) {
        throw new ActionDockError(
          SERVICE_CLOSED,
          `Worker generation '${this.generationId}' for package '${this.packageId}' is no longer accepting new calls`
        );
      }
    }
    if (this.circuitBroken) {
      throw new ActionDockError(
        EXECUTION_FAILED,
        this.buildCircuitBreakerMessage(),
        {
          packageId: this.packageId,
          generationId: this.generationId,
          consecutiveCrashes: this.consecutiveCrashes,
          circuitBreakerOpen: true,
          lastCrashReason: this.lastCrashReason,
        }
      );
    }

    const configSnapshot = this.snapshotConfig
      ? this.snapshotConfig(ctx)
      : extractWorkerConfigSnapshot(ctx.config, this.projectConfig);

    if (workerStart) ctx.signal.throwIfAborted();
    const port = this.ensureWorker();
    const callId = `call-${randomUUID()}`;

    return new Promise<unknown>((resolve, reject) => {
      const activeCall: ActiveWorkerCall = {
        callId,
        actionId,
        ctx,
        resolve,
        reject,
        workerStart,
        rpcControllers: new Map(),
      };

      const signal = ctx.signal;
      if (signal && !signal.aborted) {
        const onAbort = () => {
          if (this.port) {
            postMainSafe(this.port, {
              type: "abort",
              callId,
              reason:
                signal.reason !== undefined ? serializeMainError(signal.reason) : undefined,
            });
          }
          for (const rpcCtrl of activeCall.rpcControllers.values()) {
            if (!rpcCtrl.signal.aborted) {
              rpcCtrl.abort(signal.reason);
            }
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
        activeCall.cleanupSignal = () => signal.removeEventListener("abort", onAbort);
      }

      this.activeCalls.set(callId, activeCall);
      this.markBusy();

      postMainSafe(port, {
        type: "execute",
        callId,
        actionId,
        input,
        configSnapshot,
        ...(workerStart ? { workerStart } : {}),
        runInfo: {
          id: ctx.run.id,
          rootId: ctx.run.rootId,
          ...(ctx.run.parentId !== undefined ? { parentId: ctx.run.parentId } : {}),
        },
        // 仅宿主已注入运行时能力时下发：Worker 内 ctx.runtime 由只读 session 与 RPC 代理组成
        ...(ctx.runtime
          ? {
              runtime: {
                ...(ctx.runtime.session
                  ? { session: toCloneSafe({ ...ctx.runtime.session }) as WorkerRuntimeSession }
                  : {}),
              },
            }
          : {}),
        aborted: Boolean(signal?.aborted),
        abortReason:
          signal?.aborted && signal.reason !== undefined
            ? serializeMainError(signal.reason)
            : undefined,
      });
    });
  }

  /**
   * 构造绑定到当前代次 Worker 的隔离 ActionDefinition 包装对象。
   */
  createActionDefinition(
    actionId: string,
    contract?: Partial<ActionContract> | ActionManifestEntry
  ): ActionDefinition {
    const entry = contract ?? this.projectConfig?.actions?.[actionId];
    return {
      id: actionId,
      ...(entry?.description !== undefined ? { description: entry.description } : {}),
      ...(entry?.inputSchema !== undefined ? { inputSchema: entry.inputSchema } : {}),
      ...(entry?.outputSchema !== undefined ? { outputSchema: entry.outputSchema } : {}),
      ...(entry?.uses !== undefined ? { uses: [...entry.uses] } : {}),
      ...(entry?.tags !== undefined ? { tags: [...entry.tags] } : {}),
      ...(entry?.annotations !== undefined ? { annotations: entry.annotations as any } : {}),
      run: (input: unknown, ctx: ActionContext) => this.execute(actionId, input, ctx),
    };
  }

  /**
   * 创建绑定到当前代次的 LocalActionResolver（供 DefaultPackageRuntime 使用）。
   */
  createActionResolver(): LocalActionResolver {
    return async (actionId: string): Promise<ActionDefinition | undefined> => {
      const cfg = this.projectConfig ?? (await this.tryLoadProjectConfig());
      const manifestEntry = cfg?.actions?.[actionId];
      if (!manifestEntry) {
        return undefined;
      }
      return this.createActionDefinition(actionId, manifestEntry);
    };
  }

  /**
   * 创建绑定到当前代次的 LocalActionLoader（实现标准工程装载器端口）。
   */
  createLocalActionLoader(): LocalActionLoader {
    return async (
      targetPackageId: string,
      targetActionId: string
    ): Promise<LocalActionLoadResult> => {
      if (!this.packageRoot || !(await pathExistsAsync(this.packageRoot))) {
        return {
          action: undefined,
          resolveError: {
            code: ACTION_NOT_FOUND,
            message: `Action '${targetActionId}' not found in package '${targetPackageId}'`,
          },
        };
      }

      let cfg: ProjectConfig;
      try {
        cfg = this.projectConfig ?? (await loadProjectConfigAsync(this.packageRoot));
      } catch (err: any) {
        return {
          action: undefined,
          resolveError: {
            code: err?.code || ACTION_LOAD_FAILED,
            message: err?.message || String(err),
            details: err?.details,
            hint: err?.hint,
          },
        };
      }

      const manifestEntry = cfg.actions?.[targetActionId];
      if (!manifestEntry) {
        return {
          action: undefined,
          resolveError: {
            code: ACTION_NOT_FOUND,
            message: `Action '${targetActionId}' not found in package '${targetPackageId}'`,
          },
        };
      }

      return {
        action: this.createActionDefinition(targetActionId, manifestEntry),
      };
    };
  }

  /**
   * 退役当前代次：拒绝新调用，等待在途调用排空（或宽限超时）后立即 terminate 线程彻底释放内存。
   */
  retire(options?: { graceMs?: number }): Promise<void> {
    if (this.terminated) {
      return Promise.resolve();
    }
    this.draining = true;
    this.idleSinceMs = undefined;

    if (this.drainPromise) {
      return this.drainPromise;
    }

    if (this.activeCalls.size === 0 && this.pendingPreflights.size === 0) {
      this.drainPromise = this.terminateWorkerNow();
      return this.drainPromise;
    }

    const graceMs = options?.graceMs ?? this.defaultDrainGraceMs;
    this.drainPromise = new Promise<void>((resolve) => {
      this.resolveDrain = resolve;
      if (graceMs > 0) {
        this.drainTimer = setTimeout(() => {
          this.drainTimer = undefined;
          const timeoutErr = new ActionDockError(
            ACTION_TIMEOUT,
            `Worker generation '${this.generationId}' for package '${this.packageId}' exceeded drain grace period (${graceMs}ms)`
          );
          this.rejectAllPending(timeoutErr);
          void this.terminateWorkerNow().finally(() => {
            const done = this.resolveDrain;
            this.resolveDrain = undefined;
            done?.();
          });
        }, graceMs);
        this.drainTimer.unref?.();
      }
    });

    return this.drainPromise;
  }

  /**
   * 立即强制终止 Worker 线程并拒绝全部在途调用。
   */
  async terminateNow(): Promise<void> {
    this.draining = true;
    this.clearDrainTimer();
    const closedErr = new ActionDockError(
      SERVICE_CLOSED,
      `Worker generation '${this.generationId}' for package '${this.packageId}' was terminated`
    );
    this.rejectAllPending(closedErr);
    await this.terminateWorkerNow();
    const done = this.resolveDrain;
    this.resolveDrain = undefined;
    done?.();
  }

  private async tryLoadProjectConfig(): Promise<ProjectConfig | undefined> {
    if (!this.packageRoot || !(await pathExistsAsync(this.packageRoot))) {
      return undefined;
    }
    return loadProjectConfigAsync(this.packageRoot);
  }

  private buildCircuitBreakerMessage(): string {
    return (
      `Worker circuit breaker open for package '${this.packageId}' ` +
      `(generation '${this.generationId}') after ${this.consecutiveCrashes} consecutive crashes` +
      (this.lastCrashReason ? `: ${this.lastCrashReason}` : "")
    );
  }

  private ensureWorker(): MessagePort {
    if (this.worker && this.port) {
      return this.port;
    }

    const { port1, port2 } = new MessageChannel();
    const bootstrapUrl = resolveWorkerBootstrapUrl();
    const workerData: WorkerBootstrapData = {
      port: port2,
      packageId: this.packageId,
      packageRoot: this.packageRoot,
      generationId: this.generationId,
      ...(this.projectConfig ? { projectConfig: toCloneSafe(this.projectConfig) as ProjectConfig } : {}),
    };

    const worker = new Worker(bootstrapUrl, {
      workerData,
      transferList: [port2],
      // 避免继承主进程 CLI / 测试运行器参数（如 --test）干扰 Worker 引导
      execArgv: [],
    });

    this.worker = worker;
    this.port = port1;

    let pendingErrorMessage: string | undefined;
    let crashHandled = false;

    port1.on("message", (msg: WorkerToMainMessage) => {
      if (this.port === port1) this.handleWorkerMessage(msg);
    });

    worker.on("error", (err: Error) => {
      pendingErrorMessage = err?.message || String(err);
    });

    worker.on("exit", (code: number) => {
      // 有意释放先解除线程绑定，旧线程的退出不影响当前代次。
      if (this.worker !== worker) return;
      this.worker = undefined;
      this.idleSinceMs = undefined;
      this.port = undefined;
      port1.close();

      if (crashHandled) {
        return;
      }
      crashHandled = true;

      this.consecutiveCrashes += 1;
      const reason =
        pendingErrorMessage ?? `Worker exited unexpectedly with exit code ${code}`;
      this.lastCrashReason = reason;
      if (this.consecutiveCrashes >= this.maxConsecutiveCrashes) {
        this.circuitBroken = true;
      }

      const crashErr = new ActionDockError(
        EXECUTION_FAILED,
        `Worker for package '${this.packageId}' (generation '${this.generationId}') exited unexpectedly (code=${code}): ${reason}`,
        {
          packageId: this.packageId,
          generationId: this.generationId,
          exitCode: code,
          reason,
          workerCrash: true,
          consecutiveCrashes: this.consecutiveCrashes,
          circuitBreakerOpen: this.circuitBroken,
        }
      );

      this.rejectAllPending(crashErr);

      this.onWorkerCrash?.({
        packageId: this.packageId,
        generationId: this.generationId,
        exitCode: code,
        reason,
        consecutiveCrashes: this.consecutiveCrashes,
        circuitBreakerOpen: this.circuitBroken,
      });

      this.maybeFinishDrain();
    });

    return port1;
  }

  private handleWorkerMessage(msg: WorkerToMainMessage): void {
    if (msg.type === "preflight_result") {
      const pending = this.pendingPreflights.get(msg.callId);
      if (!pending) return;
      this.pendingPreflights.delete(msg.callId);
      if (msg.ok) {
        this.consecutiveCrashes = 0;
        pending.resolve({ ok: true, actionIds: msg.actionIds });
      } else {
        this.consecutiveCrashes = 0;
        pending.resolve({
          ok: false,
          error: {
            code: msg.error.code || ACTION_LOAD_FAILED,
            message: msg.error.message,
            details: msg.error.details,
          },
        });
      }
      this.maybeMarkIdle();
      this.maybeFinishDrain();
      return;
    }

    if (msg.type === "execute_result") {
      const call = this.activeCalls.get(msg.callId);
      if (!call) return;
      this.activeCalls.delete(msg.callId);
      call.cleanupSignal?.();
      call.rpcControllers.clear();
      this.consecutiveCrashes = 0;

      if (msg.ok) {
        call.resolve(msg.value);
      } else {
        call.reject(deserializeMainError(msg.error));
      }
      this.maybeMarkIdle();
      this.maybeFinishDrain();
      return;
    }

    if (msg.type === "log") {
      const call = this.activeCalls.get(msg.callId);
      if (!call) return;
      try {
        call.ctx.log[msg.level]?.(msg.message, msg.data);
      } catch {
        // 日志侧回调异常不中断在途任务
      }
      return;
    }

    if (msg.type === "progress") {
      const call = this.activeCalls.get(msg.callId);
      if (!call) return;
      try {
        call.ctx.progress.report(msg.current, msg.total, msg.message);
      } catch {
        // 进度侧回调异常不中断在途任务
      }
      return;
    }

    if (msg.type === "rpc_abort") {
      const call = this.activeCalls.get(msg.callId);
      const ctrl = call?.rpcControllers.get(msg.rpcId);
      if (ctrl && !ctrl.signal.aborted) {
        ctrl.abort(
          msg.reason ? deserializeMainError(msg.reason) : new Error("RPC cancelled")
        );
      }
      return;
    }

    if (msg.type === "rpc") {
      void this.handleRpcMessage(msg);
    }
  }

  private async handleRpcMessage(
    msg: Extract<WorkerToMainMessage, { type: "rpc" }>
  ): Promise<void> {
    const call = this.activeCalls.get(msg.callId);
    const port = this.port;
    if (!call || !port) {
      return;
    }

    let rpcController: AbortController | undefined;
    try {
      let result: unknown;
      if (msg.domain === "state") {
        if (!ALLOWED_STATE_METHODS.has(msg.method)) {
          throw new ActionDockError(
            INVALID_ARGUMENT,
            `Unsupported state RPC method '${msg.method}'`
          );
        }
        let store: StateStore = call.ctx.state;
        if (msg.namespacePath && msg.namespacePath.length > 0) {
          for (const ns of msg.namespacePath) {
            store = store.scope(ns);
          }
        }
        result = await (store as any)[msg.method](...(msg.args || []));
      } else if (msg.domain === "actions") {
        if (msg.method !== "invoke") {
          throw new ActionDockError(
            INVALID_ARGUMENT,
            `Unsupported actions RPC method '${msg.method}'`
          );
        }
        const [actionRef, actionInput, invokeOpts] = msg.args || [];
        result = await call.ctx.actions.invoke(actionRef as any, actionInput, invokeOpts as any);
      } else if (msg.domain === "runtime") {
        // 身份只来自主线程已验明的 call.ctx.runtime；入参形状先于调用校验，Worker 不能自报 owner 或 session
        assertRuntimeRpcInput(msg.method, msg.args || []);
        const runtime = call.ctx.runtime;
        if (!runtime) {
          throw new ActionDockError(
            CAPABILITY_UNAVAILABLE,
            `Runtime lease capability is not available for this call: '${msg.method}' rejected`,
            { domain: "runtime", method: msg.method }
          );
        }
        // 取消由调用级 signal 驱动（装配 runtime 时已交给宿主），不接受 Worker 单独传入的 RPC 信号
        result = await (runtime as any)[msg.method](msg.args![0]);
      } else if (msg.domain === "process") {
        if (!ALLOWED_PROCESS_METHODS.has(msg.method)) {
          throw new ActionDockError(
            INVALID_ARGUMENT,
            `Unsupported process RPC method '${msg.method}'`
          );
        }
        const callArgs = [...(msg.args || [])];
        if (msg.hasSignal || call.ctx.signal) {
          rpcController = new AbortController();
          if (msg.signalAborted) {
            rpcController.abort(
              msg.signalReason
                ? deserializeMainError(msg.signalReason)
                : new Error("Process call cancelled")
            );
          } else if (call.ctx.signal?.aborted) {
            rpcController.abort(call.ctx.signal.reason);
          }
          call.rpcControllers.set(msg.rpcId, rpcController);
          callArgs.push({ signal: rpcController.signal });
        }
        result = await (call.ctx.process as any)[msg.method](...callArgs);
      } else {
        throw new ActionDockError(
          INVALID_ARGUMENT,
          `Unsupported RPC domain '${String((msg as any).domain)}'`
        );
      }

      if (this.port === port) {
        postMainSafe(port, {
          type: "rpc_result",
          rpcId: msg.rpcId,
          ok: true,
          value: result,
        });
      }
    } catch (err) {
      if (this.port === port) {
        postMainSafe(port, {
          type: "rpc_result",
          rpcId: msg.rpcId,
          ok: false,
          error: serializeMainError(err),
        });
      }
    } finally {
      if (rpcController) {
        call.rpcControllers.delete(msg.rpcId);
      }
    }
  }

  private rejectAllPending(err: Error): void {
    const timedOut = err instanceof ActionDockError && err.code === ACTION_TIMEOUT;
    for (const [callId, call] of this.activeCalls) {
      this.activeCalls.delete(callId);
      call.cleanupSignal?.();
      const started = call.workerStart && stopPendingWorkerRun(call.workerStart);
      for (const ctrl of call.rpcControllers.values()) {
        if (!ctrl.signal.aborted) {
          ctrl.abort(err);
        }
      }
      call.rpcControllers.clear();
      call.reject(started ? sideEffectInterruptedError(timedOut ? "timed out" : "lost its worker") : err);
    }

    for (const [callId, pending] of this.pendingPreflights) {
      this.pendingPreflights.delete(callId);
      pending.resolve({
        ok: false,
        error: {
          code: err instanceof ActionDockError ? err.code : EXECUTION_FAILED,
          message: err.message,
          details: err instanceof ActionDockError ? err.details : undefined,
        },
      });
    }
    this.maybeMarkIdle();
  }

  private clearDrainTimer(): void {
    if (this.drainTimer) {
      clearTimeout(this.drainTimer);
      this.drainTimer = undefined;
    }
  }

  private maybeFinishDrain(): void {
    if (!this.draining) {
      return;
    }
    if (this.activeCalls.size > 0 || this.pendingPreflights.size > 0) {
      return;
    }
    this.clearDrainTimer();
    void this.terminateWorkerNow().finally(() => {
      const done = this.resolveDrain;
      this.resolveDrain = undefined;
      done?.();
    });
  }

  private async terminateWorkerNow(): Promise<void> {
    this.terminated = true;
    this.idleSinceMs = undefined;
    // 已终止的代次不再保留可唤醒状态，即使此前处于闲置回收
    this.hibernated = false;
    await this.releaseWorkerThread();
    await this.hibernatePromise;
  }

  /** 有意释放当前线程（退役或闲置回收共用）：关闭端口、终止线程，退出不按崩溃处理。 */
  private async releaseWorkerThread(): Promise<void> {
    const worker = this.worker;
    const port = this.port;
    this.worker = undefined;
    this.port = undefined;
    if (port) {
      try {
        port.close();
      } catch {}
    }
    if (worker) {
      try {
        await worker.terminate();
      } catch {}
    }
  }

  /** 登记新调用或预检时清除闲置起点。 */
  private markBusy(): void {
    this.idleSinceMs = undefined;
  }

  /** 在途调用与预检归零后记录闲置起点；无线程、排水或休眠期间不记。 */
  private maybeMarkIdle(): void {
    if (this.idleSinceMs !== undefined) return;
    if (this.terminated || this.draining || this.hibernating || this.hibernated) return;
    if (!this.worker || this.activeCalls.size > 0 || this.pendingPreflights.size > 0) return;
    this.idleSinceMs = this.now();
  }

  /**
   * 隐式重新激活：已回收代次收到调用时先经守卫（每个调用方各自复核，宿主负责合并），
   * 再合并到同一在途唤醒。守卫抛出时保持已回收状态，调用以守卫错误失败。
   */
  private async reactivateImplicitly(): Promise<void> {
    if (!this.wakePromise && this.beforeReactivate) {
      await this.beforeReactivate();
    }
    await this.wakeInternal();
  }

  /**
   * 唤醒已回收的代次：等待在途释放完成后拉起新线程并按配置预检；并发唤醒合并到首个发起方的在途任务与预检配置。
   * 预检失败时重新释放线程回到已回收状态并透传加载错误，下次调用可重试。
   */
  private wakeInternal(options?: { preflight?: boolean }): Promise<void> {
    if (this.terminated || this.draining) {
      return Promise.reject(
        new ActionDockError(
          SERVICE_CLOSED,
          `Worker generation '${this.generationId}' for package '${this.packageId}' is closed`
        )
      );
    }
    if (this.wakePromise) {
      return this.wakePromise;
    }
    if (!this.isHibernated) {
      return Promise.resolve();
    }
    this.wakePromise = (async () => {
      if (this.hibernatePromise) {
        await this.hibernatePromise;
      }
      if (this.terminated || this.draining) {
        throw new ActionDockError(
          SERVICE_CLOSED,
          `Worker generation '${this.generationId}' for package '${this.packageId}' is closed`
        );
      }
      // 拉起失败时保持已回收状态，下次调用可重试
      this.ensureWorker();
      if (options?.preflight !== false) {
        const check = await this.runPreflight();
        if (!check.ok) {
          await this.releaseWorkerThread();
          throw new ActionDockError(
            check.error.code as ErrorCode,
            check.error.message,
            check.error.details
          );
        }
      }
      this.hibernated = false;
      this.maybeMarkIdle();
    })().finally(() => {
      this.wakePromise = undefined;
    });
    return this.wakePromise;
  }
}

/** 激活/切换代次的选项。 */
export interface ActivateGenerationOptions extends WorkerGenerationOptions {
  /** 是否在切换前执行 Worker 预检（默认 false；热换代推荐开启以在语法错误时保留旧代次） */
  preflight?: boolean;
}

/** 激活/切换代次结果。 */
export interface ActivateGenerationResult {
  generation: WorkerGenerationRunner;
  previous?: WorkerGenerationRunner;
  /** 旧代次异步排水与 terminate 的完成句柄（不阻塞新代次接管） */
  drainPromise?: Promise<void>;
}

/** 多包代次 Worker 执行管理器选项。 */
export interface WorkerPackageExecutorOptions {
  maxConsecutiveCrashes?: number;
  drainGraceMs?: number;
  onWorkerCrash?: (info: WorkerCrashInfo) => void;
}

/**
 * 单宿主多包代次 Worker 管理器。
 *
 * 管理每个本地源码包的当前活跃代次与后台排水中的旧代次：
 * - 换代零阻塞：新调用立刻路由至 `Worker(Gen N+1)`，旧 `Worker(Gen N)` 在后台排空在途调用后立即 `terminate()`；
 * - 预检失败保护：新代次语法或入口损坏时立刻终止新 Worker，保留旧健康代次不受影响；
 * - 提供标准 `createLocalActionLoader(packageId)` 与 `createActionResolver(packageId)` 端口供执行引擎直接接入。
 */
export class WorkerPackageExecutor {
  private readonly activeGenerations = new Map<string, WorkerGenerationRunner>();
  private readonly drainingGenerations = new Set<WorkerGenerationRunner>();
  private readonly drainingPromises = new Map<WorkerGenerationRunner, Promise<void>>();
  private readonly defaults: WorkerPackageExecutorOptions;

  constructor(options: WorkerPackageExecutorOptions = {}) {
    this.defaults = options;
  }

  getGeneration(packageId: string): WorkerGenerationRunner | undefined {
    return this.activeGenerations.get(packageId);
  }

  listActivePackageIds(): string[] {
    return Array.from(this.activeGenerations.keys());
  }

  listDrainingGenerations(packageId?: string): WorkerGenerationRunner[] {
    const all = Array.from(this.drainingGenerations);
    return packageId ? all.filter((g) => g.packageId === packageId) : all;
  }

  /**
   * 阶段一（预备）：创建新代次 Worker 并可选执行预检，但暂不替换当前活跃代次也不退役旧代次。
   * 供热换代在完成运行时构造、绑定加载与注册表原子替换后再提交，避免外层步骤失败误伤旧代次。
   */
  async prepareGeneration(
    options: ActivateGenerationOptions
  ): Promise<WorkerGenerationRunner> {
    const nextGen = new WorkerGenerationRunner({
      maxConsecutiveCrashes: this.defaults.maxConsecutiveCrashes,
      drainGraceMs: this.defaults.drainGraceMs,
      onWorkerCrash: this.defaults.onWorkerCrash,
      ...options,
    });

    if (options.preflight) {
      const check = await nextGen.preflight();
      if (!check.ok) {
        await nextGen.terminateNow();
        throw new ActionDockError(
          (check.error.code || ACTION_LOAD_FAILED) as any,
          check.error.message,
          check.error.details
        );
      }
    }

    return nextGen;
  }

  /**
   * 阶段二（提交）：原子切换活跃代次并在后台非阻塞排水退役旧代次。
   */
  commitGeneration(
    nextGen: WorkerGenerationRunner,
    options?: { drainGraceMs?: number }
  ): ActivateGenerationResult {
    const previous = this.activeGenerations.get(nextGen.packageId);
    this.activeGenerations.set(nextGen.packageId, nextGen);

    let drainPromise: Promise<void> | undefined;
    if (previous && previous !== nextGen) {
      drainPromise = this.retireGenerationInBackground(
        previous,
        options?.drainGraceMs ?? this.defaults.drainGraceMs
      );
    }

    return {
      generation: nextGen,
      previous: previous === nextGen ? undefined : previous,
      drainPromise,
    };
  }

  /**
   * 创建并激活目标包的新代次 Worker。
   * 若开启 `preflight: true` 且预检失败，立刻销毁新 Worker 并抛出异常，旧代次保持完全不受影响。
   */
  async activateGeneration(
    options: ActivateGenerationOptions
  ): Promise<ActivateGenerationResult> {
    const nextGen = await this.prepareGeneration(options);
    return this.commitGeneration(nextGen, {
      drainGraceMs: options.drainGraceMs,
    });
  }

  /**
   * 移除目标包的活跃代次并在后台排空终止其 Worker。
   */
  removePackage(packageId: string, options?: { graceMs?: number }): Promise<void> {
    const existing = this.activeGenerations.get(packageId);
    if (!existing) {
      return Promise.resolve();
    }
    this.activeGenerations.delete(packageId);
    return this.retireGenerationInBackground(existing, options?.graceMs ?? this.defaults.drainGraceMs);
  }

  /**
   * 路由单次执行至目标包当前最新活跃代次 Worker。
   */
  async execute(
    packageId: string,
    actionId: string,
    input: unknown,
    ctx: ActionContext
  ): Promise<unknown> {
    const generation = this.activeGenerations.get(packageId);
    if (!generation) {
      throw new ActionDockError(
        SERVICE_CLOSED,
        `No active worker generation registered for package '${packageId}'`
      );
    }
    return generation.execute(actionId, input, ctx);
  }

  /**
   * 为指定包创建动态路由到最新代次的 LocalActionResolver。
   * 每次执行自动解析最新活跃代次，实现零阻塞换代。
   */
  createActionResolver(packageId: string): LocalActionResolver {
    return async (actionId: string): Promise<ActionDefinition | undefined> => {
      const gen = this.activeGenerations.get(packageId);
      if (!gen) return undefined;
      const resolved = await gen.createActionResolver()(actionId);
      if (!resolved) return undefined;
      return {
        ...resolved,
        run: (input: unknown, ctx: ActionContext) =>
          this.execute(packageId, actionId, input, ctx),
      };
    };
  }

  /**
   * 为指定包创建实现标准 LocalActionLoader 端口的动态装载器。
   */
  createLocalActionLoader(packageId: string): LocalActionLoader {
    return async (
      targetPackageId: string,
      targetActionId: string
    ): Promise<LocalActionLoadResult> => {
      const gen = this.activeGenerations.get(packageId);
      if (!gen) {
        return {
          action: undefined,
          resolveError: {
            code: ACTION_NOT_FOUND,
            message: `Action '${targetActionId}' not found in package '${targetPackageId}'`,
          },
        };
      }
      const loaded = await gen.createLocalActionLoader()(targetPackageId, targetActionId);
      if (!loaded.action) {
        return loaded;
      }
      return {
        action: {
          ...loaded.action,
          run: (input: unknown, ctx: ActionContext) =>
            this.execute(packageId, targetActionId, input, ctx),
        },
      };
    };
  }

  /**
   * 优雅关闭全部活跃与排水中的 Worker 代次。
   */
  async close(options?: { graceMs?: number }): Promise<void> {
    const graceMs = options?.graceMs ?? this.defaults.drainGraceMs;
    const activeList = Array.from(this.activeGenerations.values());
    this.activeGenerations.clear();
    for (const gen of activeList) {
      this.retireGenerationInBackground(gen, graceMs);
    }
    const pending = Array.from(this.drainingPromises.values());
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
  }

  private retireGenerationInBackground(
    generation: WorkerGenerationRunner,
    graceMs?: number
  ): Promise<void> {
    this.drainingGenerations.add(generation);
    const p = generation
      .retire({ graceMs })
      .catch(() => {})
      .finally(() => {
        this.drainingGenerations.delete(generation);
        this.drainingPromises.delete(generation);
      });
    this.drainingPromises.set(generation, p);
    return p;
  }
}
