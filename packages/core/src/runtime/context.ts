import type {
  ActionContext,
  ActionInvoker,
  ActionInvokeOptions,
  ActionRef,
  Config,
  Logger,
  ProcessAPI,
  ProgressReporter,
  RuntimeAPI,
  StateStore,
} from "@actiondock/sdk";
import type { ProjectConfig } from "../project/types";
import type { ConfigItemDefinition } from "../project/types";
import { assertConcreteConfigKey, assertValidConfigDeclarations, resolveConfigDeclaration, validateConfigValue } from "../project/config-declarations";
import type { RuntimeStorage } from "../storage/types";
import { readConfigWithProtection } from "../storage";
import { createMemoryBackedProcessApi, ProcessManager, type ProcessOwner } from "../process";
import { createDefaultProcessOwner } from "../invocation/types";
import { resolveEnvValue } from "./env";
import {
  ActionDockError,
  isConfigEncryptionError,
  INVALID_ACTION_REF,
  INVALID_ARGUMENT,
  INVALID_STATE,
} from "../errors";
import type { ConfigSource } from "../service/types";

/**
 * 生产级配置解析器实现。
 * 严格践行 5 层配置解析优先级链：
 * - CLI 临时参数覆写 (Overrides)
 * - 包级持久化存储 (Package SQLite: ~/.actiondock/data/<package-id>/runtime.db)
 * - 全局共享持久化存储 (Global SQLite: ~/.actiondock/global.db)
 * - 操作系统环境变量 (process.env: 显式绑定 / 包名前缀 / SNAKE_CASE / 类型转换)
 * - 项目默认配置 (actiondock.json 中的 default 字段)
 * - 代码级默认回退值 (fallback)
 */
export class RuntimeConfig implements Config {
  private overrides: Map<string, unknown>;
  private storage: RuntimeStorage;
  private projectConfig?: ProjectConfig;
  private globalStorage?: RuntimeStorage;

  constructor(
    storage: RuntimeStorage,
    overrides: Record<string, unknown> = {},
    projectConfig?: ProjectConfig,
    globalStorage?: RuntimeStorage
  ) {
    this.storage = storage;
    this.overrides = new Map(Object.entries(overrides));
    assertValidConfigDeclarations(projectConfig?.config);
    this.projectConfig = projectConfig;
    this.globalStorage = globalStorage;
  }

  get<T = unknown>(key: string): T | undefined;
  get<T = unknown>(key: string, defaultValue: T): T;
  get<T = unknown>(key: string, defaultValue?: T): T | undefined {
    // 委托 describe 五层解析链唯一事实源：整链未命中（source 为 null 且无值）时回退调用方默认值
    const resolved = this.describe<T>(key);
    if (resolved.source === null && resolved.value === undefined) {
      return defaultValue;
    }
    const resolvedDecl = resolveConfigDeclaration(this.projectConfig?.config, key);
    validateConfigValue(key, resolved.value, resolvedDecl?.item);
    return resolved.value;
  }

  has(key: string): boolean {
    // 委托 describe 五层解析链唯一事实源：来源 null 且无值即视为未配置
    const resolved = this.describe(key);
    return !(resolved.source === null && resolved.value === undefined);
  }

  /**
   * 含历史保护声明的配置解析结果视图。
   */
  describeWithProtection<T = unknown>(
    key: string
  ): ConfigResolutionWithProtection<T> {
    assertConcreteConfigKey(key);
    // 1. 运行时固定覆盖与单次调用覆盖（值为 undefined 视为未命中，继续解析链）
    if (this.overrides.has(key)) {
      const overrideValue = this.overrides.get(key);
      if (overrideValue !== undefined) {
        return { source: "override", value: overrideValue as T };
      }
    }

    // 2. 包级持久化存储：原子快照配对读取值与历史保护声明；
    //    加密错误直接透传，绝不降级继续解析链（旧版库已在打开时自动迁移）
    const resolvedDecl = resolveConfigDeclaration(this.projectConfig?.config, key);
    const packageSnapshot = readConfigWithProtection(this.storage, key);
    if (packageSnapshot !== undefined) {
      return {
        source: "package",
        value: packageSnapshot.value as T,
        ...(packageSnapshot.protection !== undefined
          ? { protection: packageSnapshot.protection }
          : {}),
      };
    }

    // 3. 全局持久化存储（一般读取异常降级继续解析链并告警；
    //    加密错误严禁回退，必须原样透传）
    if (this.globalStorage) {
      try {
        const globalSnapshot = readConfigWithProtection(this.globalStorage, key);
        if (globalSnapshot !== undefined) {
          return {
            source: "global",
            value: globalSnapshot.value as T,
            ...(globalSnapshot.protection !== undefined
              ? { protection: globalSnapshot.protection }
              : {}),
          };
        }
      } catch (err) {
        if (isConfigEncryptionError(err)) {
          throw err;
        }
        console.warn(
          `[actiondock] global config read failed for ${key}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    // 4. 环境变量
    const itemDef = resolvedDecl?.item;
    const envResolved = resolveEnvValue(key, itemDef, this.projectConfig?.id);
    if (envResolved !== undefined) {
      return { source: "env", value: envResolved.value as T };
    }

    // 5. 项目声明的默认值；仅存在真实生效的 default 值才报 default，整链未命中为 null
    if (itemDef?.default !== undefined) {
      return { source: "default", value: itemDef.default as T | undefined };
    }
    return { source: null, value: undefined };
  }

  /**
   * 结构化解析指定配置项的来源与取值视图。
   *
   * 委托 describeWithProtection 五层优先级链单一事实源，剥出既有公开契约视图，
   * 避免双实现漂移；历史保护声明仅由管理视图消费。
   * source 仅表达实际生效值来源；undefined 统一视为未命中并继续向低优先级解析，
   * null/false/0/空串均为真实值；整链未命中时 source 为 null。
   */
  describe<T = unknown>(
    key: string
  ): { source: ConfigSource | null; value: T | undefined } {
    const resolved = this.describeWithProtection<T>(key);
    return { source: resolved.source, value: resolved.value };
  }
}

/**
 * 含历史保护声明的配置解析结果视图。
 */
export interface ConfigResolutionWithProtection<T = unknown> {
  /** 实际生效值来源；整链未命中为 null */
  source: ConfigSource | null;
  /** 实际生效值 */
  value: T | undefined;
  /**
   * 值来源存储持久化的历史保护声明（仅 package/global 来源可能存在）。
   * 与值取自同一次原子读取，避免并发删除造成值与规则错配。
   */
  protection?: readonly ConfigItemDefinition[];
}

/**
 * 生产级状态存储实现，将状态持久化到 SQLite 中，完整支持命名空间分段隔离与 TTL。
 *
 * 读取严格限定当前命名空间（根作用域即空命名空间），不做跨命名空间隐式回扫；
 * 跨命名空间模糊检索由 RuntimeStorage.findState 显式公共 API 承担。
 */
export class RuntimeStateStore implements StateStore {
  private storage: RuntimeStorage;
  private namespace: string;

  constructor(storage: RuntimeStorage, namespace = "") {
    this.storage = storage;
    this.namespace = namespace;
  }

  async get<T = unknown>(key: string): Promise<T | undefined> {
    // 读取严格限定当前命名空间（根作用域即空命名空间），不做跨命名空间隐式回扫；
    // 跨命名空间检索需求由 RuntimeStorage.findState 显式公共 API 承担
    return this.storage.getState<T>(this.namespace, key);
  }

  async set<T = unknown>(
    key: string,
    value: T,
    ttl?: number
  ): Promise<void> {
    return this.storage.setState<T>(this.namespace, key, value, ttl);
  }

  async delete(key: string): Promise<boolean> {
    return this.storage.deleteState(this.namespace, key);
  }

  async clear(prefix = ""): Promise<number> {
    return this.storage.clearState({
      namespace: this.namespace,
      prefix: prefix || undefined,
    });
  }

  async keys(prefix = ""): Promise<string[]> {
    return this.storage.listStateKeys(this.namespace, prefix);
  }

  scope(namespace: string): StateStore {
    const nextNs = this.namespace
      ? `${this.namespace}:${namespace}`
      : namespace;
    return new RuntimeStateStore(this.storage, nextNs);
  }
}

/**
 * 标准 Stderr 日志记录器实现。
 * 遵循 Unix 哲学：所有诊断与追踪日志输出至 stderr，确保 stdout 纯净保留 JSON 信封。
 */
export class StderrLogger implements Logger {
  private prefix: string;

  constructor(prefix = "") {
    this.prefix = prefix ? `[${prefix}] ` : "";
  }

  private format(level: string, message: string, data?: unknown): string {
    const time = new Date().toISOString().slice(11, 19);
    const base = `[${time}] [${level.toUpperCase()}] ${this.prefix}${message}`;
    if (data !== undefined) {
      let formattedData: string;
      try {
        formattedData = typeof data === "object" && data !== null ? JSON.stringify(data) : String(data);
      } catch {
        try {
          formattedData = String(data);
        } catch {
          formattedData = "[Unserializable Data]";
        }
      }
      return `${base} ${formattedData}`;
    }
    return base;
  }

  debug(message: string, data?: unknown): void {
    process.stderr.write(this.format("debug", message, data) + "\n");
  }

  info(message: string, data?: unknown): void {
    process.stderr.write(this.format("info", message, data) + "\n");
  }

  warn(message: string, data?: unknown): void {
    process.stderr.write(this.format("warn", message, data) + "\n");
  }

  error(message: string, data?: unknown): void {
    process.stderr.write(this.format("error", message, data) + "\n");
  }
}

/**
 * 创建 ActionContext 上下文所需的选项集合。
 */
export interface ContextOptions {
  actionId?: string;
  storage: RuntimeStorage;
  globalStorage?: RuntimeStorage;
  overrides?: Record<string, unknown>;
  projectConfig?: ProjectConfig;
  parentRunId?: string;
  runId?: string;
  rootRunId?: string;
  callStack?: string[];
  signal?: AbortSignal;
  process?: ProcessAPI;
  processManager?: ProcessManager;
  owner?: ProcessOwner;
  progress?: ProgressReporter;
  logger?: Logger;
  /**
   * 跨调用资源运行时能力；仅宿主已验明的会话调用由 ExecutionService 注入，
   * 未提供时不挂载该属性，动作侧 `ctx.runtime` 保持 undefined。
   */
  runtime?: RuntimeAPI;
  onActionInvoke?: (
    action: ActionRef | string,
    input: unknown,
    parentRunId?: string,
    options?: ActionInvokeOptions
  ) => Promise<unknown>;
}

/**
 * 校验并规范化 ActionInvokeOptions 调用选项。
 *
 * 针对第三参数运行时检查：
 * - 必须为普通对象或 undefined（2 参数兼容）
 * - 严禁未知字段（如 profile、server、token 等）
 * - binding 若存在必须为非空且非全空白字符串
 */
function validateActionInvokeOptions(options?: unknown): ActionInvokeOptions | undefined {
  if (options === undefined) {
    return undefined;
  }
  if (
    typeof options !== "object" ||
    options === null ||
    Array.isArray(options) ||
    (Object.getPrototypeOf(options) !== Object.prototype && Object.getPrototypeOf(options) !== null)
  ) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      "INVALID_ARGUMENT: ActionInvokeOptions must be a plain object"
    );
  }

  const allowedKeys = new Set(["binding"]);
  for (const key of Reflect.ownKeys(options)) {
    if (typeof key !== "string" || !allowedKeys.has(key)) {
      throw new ActionDockError(
        INVALID_ARGUMENT,
        `INVALID_ARGUMENT: Unknown option '${String(key)}' in ActionInvokeOptions. Only 'binding' is allowed.`
      );
    }
  }

  const rawBinding = (options as ActionInvokeOptions).binding;
  if (rawBinding !== undefined) {
    if (typeof rawBinding !== "string" || rawBinding.trim() === "") {
      throw new ActionDockError(
        INVALID_ARGUMENT,
        "INVALID_ARGUMENT: 'binding' option must be a non-empty string"
      );
    }
  }

  return options as ActionInvokeOptions;
}

/**
 * 构建并装配传递给 Action 的完整 ActionContext 运行时上下文。
 * 
 * @param options 上下文构建参数
 * @returns 组装完毕的 ActionContext 实例
 */
export function createActionContext(options: ContextOptions): ActionContext {
  const config = new RuntimeConfig(
    options.storage,
    options.overrides,
    options.projectConfig,
    options.globalStorage
  );
  const state = new RuntimeStateStore(options.storage);
  const log = options.logger || new StderrLogger();
  const signal = options.signal ?? new AbortController().signal;
  const currentRunId = options.runId || crypto.randomUUID();
  const currentRootRunId = options.rootRunId || options.parentRunId || currentRunId;

  const invoke = async <I, O>(
    action: ActionRef | string,
    input?: I,
    rawOptions?: ActionInvokeOptions
  ): Promise<O> => {
    if (
      typeof action !== "string" &&
      (!action || typeof action !== "object" || typeof (action as any).run === "function" || !("actionId" in action))
    ) {
      throw new ActionDockError(
        INVALID_ACTION_REF,
        "INVALID_ACTION_REF: ctx.actions.invoke strictly accepts only ActionRef or string, passing ActionDefinition or function is prohibited"
      );
    }
    const validatedOptions = validateActionInvokeOptions(rawOptions);
    if (options.onActionInvoke) {
      return (await options.onActionInvoke(
        action,
        input,
        currentRunId,
        validatedOptions
      )) as O;
    }
    throw new ActionDockError(INVALID_STATE, "ActionInvoker not configured with an invocation delegate");
  };

  const invokerFn = (
    ref: string | ActionRef,
    input?: unknown,
    invokeOpts?: ActionInvokeOptions
  ) => invoke(ref, input, invokeOpts);
  const invoker: ActionInvoker = Object.assign(invokerFn, { invoke });

  const defaultOwner: ProcessOwner = createDefaultProcessOwner();
  const effectiveOwner: ProcessOwner = options.owner || defaultOwner;

  // 外部注入的可能是平台级共享 ContextProcessAPI（未绑定 runId），直接复用会让
  // 多个 run 共享同一隔离与回收状态；此处派生 run 级实例保证隔离与自动回收均以 run 为单位
  const injectedProcess = options.process as any;
  const isSharedContextProcessApi =
    injectedProcess &&
    typeof injectedProcess === "object" &&
    typeof injectedProcess.forOwner !== "function" &&
    injectedProcess.manager &&
    typeof injectedProcess.manager.forOwner === "function" &&
    injectedProcess.runScoped !== true;

  const processApi =
    injectedProcess && typeof injectedProcess.forOwner === "function"
      ? injectedProcess.forOwner(effectiveOwner, currentRunId, signal)
      : isSharedContextProcessApi
      ? injectedProcess.manager.forOwner(effectiveOwner, currentRunId, signal)
      : options.process
      ? options.process
      : options.processManager
      ? options.processManager.forOwner(effectiveOwner, currentRunId, signal)
      : // 未注入进程接口时的隔离兜底：内存驱动（无法派生真实系统进程），
        // 由进程平台层统一提供，生产链路经 platform.process 已解析真实驱动，不会落到此分支
        createMemoryBackedProcessApi(effectiveOwner, currentRunId, signal);
  const progressApi: ProgressReporter = options.progress || {
    report() {},
  };

  return {
    config,
    state,
    actions: invoker,
    process: processApi,
    log,
    progress: progressApi,
    signal,
    run: {
      id: currentRunId,
      rootId: currentRootRunId,
      parentId: options.parentRunId,
    },
    ...(options.runtime ? { runtime: options.runtime } : {}),
  };
}
