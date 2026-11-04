import {
  createActionDock,
  ActionDockError,
  ACTION_FAILED,
  INVALID_ARGUMENT,
  type ActionDockService,
  type RunOptions,
  type ProjectConfig,
} from "@actiondock/core";
import {
  SystemClock,
  createNonClosingStorageView,
  type Clock,
  type EventSink,
  type RuntimePlatform,
} from "@actiondock/core/package";
import type {
  ActionDefinition,
  Config,
  ExecutionEvent,
  ExecutionResult,
  JsonValue,
  Logger,
  StateStore,
} from "@actiondock/sdk";
import { ActionRuntimeError, defineAction } from "@actiondock/sdk";
import { FakeClock } from "./clock";
import { MockProcessExecutor } from "./process";
import { MemoryStorage } from "./storage";
import { createTestPlatform } from "./platform";
import { parseActionRef } from "@actiondock/core/graph";
import { assertConcreteConfigKey, assertValidConfigDeclarations, isConfigTemplate, resolveConfigDeclaration, validateConfigValue } from "@actiondock/core/project";
import { MockActionInvoker } from "./actions";

export { ActionRuntimeError };

/**
 * 基于内存存储的状态存储实现，支持命名空间隔离与 TTL 自动失效，专供单元测试使用。
 *
 * 内部委托 MemoryStorage（内存 SQLite），与生产存储层同源：
 * TTL 判定、命名空间隔离与 JSON 序列化语义均与运行时完全一致。
 * 读取严格限定当前命名空间（根作用域即空命名空间），不做跨命名空间隐式回扫。
 */
export class MemoryStateStore implements StateStore {
  private storage: MemoryStorage;
  private namespace: string;
  private clock: Clock;

  constructor(
    _shared?: Map<string, any>,
    namespace = "",
    clock?: Clock,
    /** 可选注入的共享存储实例（scope 派生时内部传递） */
    sharedStorage?: MemoryStorage
  ) {
    // 注入的共享 Map 仅保留参数位兼容旧签名，实际存储统一落在内存 SQLite；
    // scope 派生实例共享同一 storage 与 clock，保持与旧版共享 Map 等价的可见性语义
    this.clock = clock ?? new SystemClock();
    this.storage = sharedStorage ?? new MemoryStorage({ clock: this.clock });
    this.namespace = namespace;
  }

  async get<T = unknown>(key: string): Promise<T | undefined> {
    return this.storage.getState<T>(this.namespace, key);
  }

  async set<T = unknown>(
    key: string,
    value: T,
    ttlSeconds?: number
  ): Promise<void> {
    return this.storage.setState<T>(this.namespace, key, value, ttlSeconds);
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
    return this.storage.listStateKeys(this.namespace, prefix || undefined);
  }

  async list(prefix = ""): Promise<string[]> {
    return this.keys(prefix);
  }

  scope(namespace: string): StateStore {
    const nextNs = this.namespace
      ? `${this.namespace}:${namespace}`
      : namespace;
    return new MemoryStateStore(undefined, nextNs, this.clock, this.storage);
  }
}

/**
 * 内存日志记录器实现，将所有日志记录在数组中以便在测试断言中检索。
 */
export class MemoryLogger implements Logger {
  public logs: Array<{ level: string; message: string; data?: unknown }> = [];

  debug(message: string, data?: unknown): void {
    this.logs.push({ level: "debug", message, data });
  }

  info(message: string, data?: unknown): void {
    this.logs.push({ level: "info", message, data });
  }

  warn(message: string, data?: unknown): void {
    this.logs.push({ level: "warn", message, data });
  }

  error(message: string, data?: unknown): void {
    this.logs.push({ level: "error", message, data });
  }
}

/**
 * 带有写入和调试能力的配置接口。
 */
export interface TestConfig extends Config {
  /** 写入配置键值 */
  set(key: string, value: unknown): void;
  /** 删除指定配置键 */
  delete(key: string): boolean;
  /** 列出所有已存储配置项 */
  list(): Record<string, unknown>;
}

/**
 * 测试配置管理器实现。
 */
export class TestConfigStore implements TestConfig {
  private storage: MemoryStorage;
  private overrides: Record<string, unknown>;
  private projectConfig?: ProjectConfig;

  constructor(
    storage: MemoryStorage,
    projectConfig?: ProjectConfig,
    overrides?: Record<string, unknown>
  ) {
    assertValidConfigDeclarations(projectConfig?.config);
    this.storage = storage;
    this.projectConfig = projectConfig;
    this.overrides = overrides ? { ...overrides } : {};
  }

  get<T = unknown>(key: string): T | undefined;
  get<T = unknown>(key: string, defaultValue: T): T;
  get<T = unknown>(key: string, defaultValue?: T): T | undefined {
    assertConcreteConfigKey(key);
    const item = resolveConfigDeclaration(this.projectConfig?.config, key)?.item;
    // undefined 统一视为未命中：覆盖值为 undefined 时继续向存储/默认值解析，与 RuntimeConfig 一致
    const overridden = Object.hasOwn(this.overrides, key) && this.overrides[key] !== undefined;
    let value = overridden ? this.overrides[key] : this.storage.getConfig(key);
    if (value === undefined) value = item?.default;
    validateConfigValue(key, value, item);
    return (value === undefined && !overridden ? defaultValue : value) as T | undefined;
  }

  has(key: string): boolean {
    assertConcreteConfigKey(key);
    // undefined 覆盖不构成已配置；null/false/0/空串等 falsy 值均为真实值
    if (Object.hasOwn(this.overrides, key) && this.overrides[key] !== undefined) return true;
    if (this.storage.getConfig(key) !== undefined) return true;
    if (resolveConfigDeclaration(this.projectConfig?.config, key)?.item.default !== undefined) return true;
    return false;
  }

  set(key: string, value: unknown): void {
    assertConcreteConfigKey(key);
    validateConfigValue(key, value, resolveConfigDeclaration(this.projectConfig?.config, key)?.item);
    this.storage.setConfig(key, value);
  }

  delete(key: string): boolean {
    assertConcreteConfigKey(key);
    const res = this.storage.deleteConfig(key);
    return typeof res === "boolean" ? res : true;
  }

  list(): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    if (this.projectConfig?.config) {
      for (const [k, v] of Object.entries(this.projectConfig.config)) {
        if (!isConfigTemplate(k) && v?.default !== undefined) result[k] = v.default;
      }
    }
    const stored = this.storage.listConfig();
    Object.assign(result, stored);
    // undefined 覆盖不得盖掉存储/默认真实值；null/false/0/空串照常生效
    for (const [k, v] of Object.entries(this.overrides)) {
      if (v !== undefined) result[k] = v;
    }
    return result;
  }
}

/**
 * 测试状态存储实现：直接复用 MemoryStateStore 的 MemoryStorage 委托实现，
 * 与导出的公共状态存储保持单一事实源。
 */
class TestStateStore extends MemoryStateStore {
  constructor(storage: MemoryStorage, namespace = "") {
    super(undefined, namespace, undefined, storage);
  }
}

/**
 * 测试事件接收器实现。
 * 记录执行期间产生的所有事件并支持历史检索。
 */
export class TestEventSink implements EventSink {
  private allEvents: ExecutionEvent[] = [];
  private sequenceCounter = 0;

  /** 获取下一个单调自增序号 */
  nextSequence(): number {
    return this.sequenceCounter++;
  }

  emit(event: ExecutionEvent): void {
    this.allEvents.push(event);
  }

  async *subscribe(
    runId: string,
    _options?: { after?: number | string; signal?: AbortSignal; maxQueueSize?: number }
  ): AsyncIterable<ExecutionEvent> {
    for (const e of this.allEvents) {
      if (e.runId === runId) {
        yield e;
      }
    }
  }

  clear(runId: string): void {
    this.allEvents = this.allEvents.filter((e) => e.runId !== runId);
  }

  /**
   * 检索历史事件列表。
   *
   * @param runId 可选运行标识筛选
   */
  getEvents(runId?: string): ExecutionEvent[] {
    if (runId) {
      return this.allEvents.filter((e) => e.runId === runId);
    }
    return [...this.allEvents];
  }

  /**
   * 清理所有捕获的事件记录。
   */
  clearAll(): void {
    this.allEvents = [];
    this.sequenceCounter = 0;
  }
}

/**
 * 测试运行时初始化选项。
 */
export interface TestRuntimeOptions {
  /** 绑定的 Package 标识 */
  packageId?: string;
  /** 初始注入的配置键值映射 */
  config?: Record<string, unknown>;
  /** 运行级别临时配置覆写字典 */
  configOverrides?: Record<string, unknown>;
  /** 初始注入的状态键值映射 */
  state?: Record<string, unknown>;
  /** 可选注入的模拟时钟实例 */
  clock?: FakeClock;
  /** 可选注入的模拟进程执行器 */
  process?: MockProcessExecutor;
  /**
   * 可选注入的日志记录器，仅接受 MemoryLogger 实例（默认新建）。
   */
  logger?: MemoryLogger;
  /** 可选注入的底层存储实例 */
  storage?: MemoryStorage;
  /** 项目静态配置元数据 */
  projectConfig?: ProjectConfig;
  /** 预注册的 Action 动作列表 */
  actions?:
    | Array<{ id: string; action: ActionDefinition } | (ActionDefinition & { id: string })>
    | Record<string, ActionDefinition>
    | Map<string, ActionDefinition>;
  /** 可选注入的标准运行时平台实例 */
  platform?: RuntimePlatform;
  /** 可选注入的 Action 调用模拟器实例（复用测试状态） */
  actionsMock?: MockActionInvoker;
}

/**
 * 测试运行时接口。
 */
export interface TestRuntime {
  /** 调试配置接口 */
  config: TestConfig;
  /** 调试状态持久化接口 */
  state: StateStore;
  /** 调试模拟时钟接口 */
  clock: FakeClock;
  /** 调试模拟进程执行接口 */
  process: MockProcessExecutor;
  /** 调试执行事件捕获接口 */
  events: TestEventSink;
  /** 调试日志记录捕获接口 */
  logger: MemoryLogger;
  /** 底层存储引擎 */
  storage: MemoryStorage;
  /** Action 调用模拟器接口 */
  actions: MockActionInvoker;
  /** 注册 Action 动作定义 */
  registerAction(id: string, action: ActionDefinition): void;
  registerAction(action: ({ id: string; action?: ActionDefinition } & Partial<ActionDefinition>) | ActionDefinition): void;
  /** 获取已注册的 Action 动作定义 */
  getAction(id: string): ActionDefinition | undefined;
  /** 列出已注册的所有 Action 动作定义 */
  listActions(): ActionDefinition[];
  /**
   * 执行 Action 并直接返回业务结果数据，失败时抛出 ActionRuntimeError 规范化异常。
   *
   * @param action Action 动作定义或已注册标识
   * @param input 输入参数数据
   */
  run<I = unknown, O = unknown>(
    action: ActionDefinition<I, O> | string,
    input?: I
  ): Promise<O>;
  /**
   * 执行 Action 并返回完整的 ExecutionResult 信封结构。
   *
   * @param action Action 动作定义或已注册标识
   * @param input 输入参数数据
   * @param options 可选执行控制参数
   */
  execute<I = unknown, O = unknown>(
    action: ActionDefinition<I, O> | string,
    input?: I,
    options?: RunOptions
  ): Promise<ExecutionResult<O>>;
}

/**
 * 归一化三形态的 actions 输入（Map、数组、对象）为统一映射，
 * 并为短名键补写全限定双写键（`pkg/id` 形态）。
 */
export function normalizeActionsInput(
  actions: TestRuntimeOptions["actions"],
  packageId: string
): Map<string, ActionDefinition> {
  const actionsMap = new Map<string, ActionDefinition>();
  if (!actions) {
    return actionsMap;
  }
  if (actions instanceof Map) {
    for (const [k, v] of actions) {
      actionsMap.set(k, v);
    }
  } else if (Array.isArray(actions)) {
    for (const item of actions) {
      const id = (item as any).id;
      const act = (item as any).action ?? item;
      if (id) actionsMap.set(id, act);
    }
  } else if (typeof actions === "object") {
    for (const [k, v] of Object.entries(actions)) {
      actionsMap.set(k, v as ActionDefinition);
    }
  }
  for (const [id, act] of [...actionsMap]) {
    if (!id.includes("/")) {
      actionsMap.set(`${packageId}/${id}`, act);
    }
  }
  return actionsMap;
}

/**
 * 测试动作注册表：登记、获取、列举与修订号跟踪，供懒加载服务与
 * 修订号同步检测其享。
 */
export class TestActionRegistry {
  private readonly actionsMap = new Map<string, ActionDefinition>();
  /** 每次成功写入递增，供服务懒加载检测注册表变更 */
  public revision = 0;

  constructor(entries?: Map<string, ActionDefinition>) {
    if (entries) {
      for (const [k, v] of entries) {
        this.actionsMap.set(k, v);
      }
    }
  }

  /** 以规范键与本地短键双写登记动作（同一对象重复登记免计修订号）。 */
  setAction(id: string, act: ActionDefinition, packageId: string): void {
    const parsed = parseActionRef(id);
    const canonical = `${parsed.packageId ?? packageId}/${parsed.actionId}`;
    const local = !parsed.packageId || parsed.packageId === packageId;
    if (this.actionsMap.get(canonical) === act && (!local || this.actionsMap.get(parsed.actionId) === act)) return;
    this.actionsMap.set(canonical, act);
    if (local) this.actionsMap.set(parsed.actionId, act);
    this.revision++;
  }

  get(id: string): ActionDefinition | undefined {
    return this.actionsMap.get(id);
  }

  get size(): number {
    return this.actionsMap.size;
  }

  entries(): IterableIterator<[string, ActionDefinition]> {
    return this.actionsMap.entries();
  }

  values(): IterableIterator<ActionDefinition> {
    return this.actionsMap.values();
  }

  /** 按短名或全限定名查找动作定义。 */
  find(id: string, packageId: string): ActionDefinition | undefined {
    return this.actionsMap.get(id) || this.actionsMap.get(`${packageId}/${id}`);
  }

  /** 内部映射的 live 引用（注册表唯一事实源，供懒加载装配直接迭代）。 */
  getAll(): Map<string, ActionDefinition> {
    return this.actionsMap;
  }
}

/**
 * 创建全功能测试运行时实例。
 * 基于统一 createActionDock 服务门面协调执行全生命周期，并暴露配置、状态、时钟、进程与事件等调试接口。
 *
 * @param options 测试运行时选项
 */
export function createTestRuntime(options: TestRuntimeOptions = {}): TestRuntime {
  const packageId = options.packageId || "my-pkg";
  const clock =
    options.clock ??
    (options.platform?.clock instanceof FakeClock ? options.platform.clock : new FakeClock());
  const process =
    options.process ??
    (options.platform?.process instanceof MockProcessExecutor
      ? options.platform.process
      : new MockProcessExecutor());
  const rawStorage =
    options.storage ??
    (options.platform?.storage
      ? (options.platform.storage.createStorage(packageId) as MemoryStorage)
      : new MemoryStorage({
          packageId,
          clock,
        }));
  const storage = rawStorage;
  // 外部注入的 storage 生命周期由注入方管理，仅以非接管视图转发读写，
  // 避免 service.close() 级联关闭误伤外部实例（共享 core 单一实现）
  const safeStorage = createNonClosingStorageView(storage);

  // 初始化配置数据
  if (options.config) {
    for (const [key, val] of Object.entries(options.config)) {
      storage.setConfig(key, val);
    }
  }

  // 初始化状态数据
  if (options.state) {
    for (const [key, val] of Object.entries(options.state)) {
      storage.setState("", key, val);
    }
  }

  const events = new TestEventSink();
  const memoryLogger = options.logger ?? new MemoryLogger();

  const registry = new TestActionRegistry(normalizeActionsInput(options.actions, packageId));
  const actionsMap = registry.getAll();

  const actionsMock = options.actionsMock ?? new MockActionInvoker(packageId, clock);
  let lastActionsRevision = -1;
  let lastMockRevision = -1;

  const testConfig = new TestConfigStore(
    storage,
    options.projectConfig,
    options.configOverrides
  );

  const testState = new TestStateStore(storage);

  if (options.platform?.invocationTargets) {
    throw new ActionDockError(INVALID_ARGUMENT,
      "createTestRuntime owns its invocation target resolver; use createActionDock for custom target integration tests");
  }
  const testPlatform = options.platform ?? createTestPlatform({
    clock,
    process,
    storage: safeStorage,
    eventSink: events,
  });
  const getContractFallback = (fullRef: string) => {
    const parsed = parseActionRef(fullRef);
    const act = actionsMap.get(fullRef);
    const declared = parsed.packageId === packageId
      ? options.projectConfig?.actions?.[parsed.actionId] : undefined;
    return {
      inputSchema: act?.inputSchema ?? declared?.inputSchema,
      outputSchema: act?.outputSchema ?? declared?.outputSchema,
      uses: act?.uses ?? declared?.uses,
    };
  };

  const registerAction = (
    idOrAction:
      | string
      | (({ id: string; action?: ActionDefinition } & Partial<ActionDefinition>) | ActionDefinition),
    maybeAction?: ActionDefinition
  ): void => {
    if (typeof idOrAction === "string") {
      if (!maybeAction) {
        throw new Error(
          `registerAction(id, action) requires action definition: id=${idOrAction}`
        );
      }
      registry.setAction(idOrAction, maybeAction, packageId);
      return;
    }

    const actObj = idOrAction as { id?: string; action?: ActionDefinition; run?: unknown };
    const id = actObj.id;
    const act = actObj.action ?? (typeof actObj.run === "function" ? (idOrAction as ActionDefinition) : undefined);
    if (id && act) {
      registry.setAction(id, act, packageId);
    }
  };

  const getAction = (id: string): ActionDefinition | undefined => registry.find(id, packageId);

  const listActions = (): ActionDefinition[] => {
    const seen = new Set<ActionDefinition>();
    const list: ActionDefinition[] = [];
    for (const act of registry.values()) {
      if (!seen.has(act)) {
        seen.add(act);
        list.push(act);
      }
    }
    return list;
  };

  let anonCounter = 0;
  const anonymousActions = new WeakMap<object, string>();

  let sharedServicePromise: Promise<ActionDockService> | undefined;

  let lastActionsSize = -1;

  const execute = async <I = unknown, O = unknown>(
    action: ActionDefinition<I, O> | string,
    input: I = {} as I,
    execOptions: RunOptions = {}
  ): Promise<ExecutionResult<O>> => {
    let actionRef: string;
    if (typeof action === "string") {
      actionRef = action;
    } else {
      let id = (action as any).id;
      if (!id) {
        id = anonymousActions.get(action);
      }
      if (!id) {
        for (const [k, v] of actionsMap) {
          if (v === action) {
            id = k;
            break;
          }
        }
      }
      if (!id) {
        id = `anon_test_action_${++anonCounter}`;
        anonymousActions.set(action, id);
      }
      registerAction(id, action as ActionDefinition);
      actionRef = id;
    }

    const targetRef = actionRef.includes("/") ? actionRef : `${packageId}/${actionRef}`;

    if (
      sharedServicePromise &&
      (lastActionsSize !== registry.size ||
        lastActionsRevision !== registry.revision ||
        lastMockRevision !== actionsMock.revision)
    ) {
      const oldService = await sharedServicePromise;
      await oldService.close();
      sharedServicePromise = undefined;
    }

    if (!sharedServicePromise) {
      lastActionsSize = registry.size;
      lastActionsRevision = registry.revision;
      lastMockRevision = actionsMock.revision;
      const packageActionsMap = new Map<string, Record<string, ActionDefinition>>();
      packageActionsMap.set(packageId, {});

      for (const [k, v] of actionsMap) {
        if (k.includes("/")) {
          const parsed = parseActionRef(k);
          const pkg = parsed.packageId!;
          const actId = parsed.actionId;
          if (pkg === packageId) {
            packageActionsMap.get(packageId)![actId] = v;
          } else {
            if (!packageActionsMap.has(pkg)) {
              packageActionsMap.set(pkg, {});
            }
            packageActionsMap.get(pkg)![actId] = v;
          }
        } else {
          packageActionsMap.get(packageId)![k] = v;
        }
      }

      // 将 actionsMock 中已登记的元数据与默认规则替身纳入包结构，
      // 使未绑定 default 模拟优先复用真实注册的替身 Action，且短引用走既有 resolveAction 消歧
      for (const [canonicalRef, spec] of actionsMock.getActionSpecs()) {
        const pkg = spec.packageId;
        const actId = spec.actionId;
        if (!packageActionsMap.has(pkg)) {
          packageActionsMap.set(pkg, {});
        }
        const pkgMap = packageActionsMap.get(pkg)!;
        const hasDefaultRule = actionsMock.hasRule(canonicalRef, "default");
        const existingAct = pkgMap[actId];

        if (hasDefaultRule) {
          const existingContract = existingAct
            ? {
                inputSchema: (existingAct as any).inputSchema ?? (existingAct as any).contract?.inputSchema,
                outputSchema: (existingAct as any).outputSchema ?? (existingAct as any).contract?.outputSchema,
              }
            : undefined;
          const explicit = actionsMock.getContract(canonicalRef, "default");
          const contract = {
            inputSchema: explicit?.inputSchema ?? existingContract?.inputSchema,
            outputSchema: explicit?.outputSchema ?? existingContract?.outputSchema,
            uses: explicit?.uses ?? existingAct?.uses,
          };
          pkgMap[actId] = defineAction({
            id: actId,
            inputSchema: contract?.inputSchema,
            outputSchema: contract?.outputSchema,
            uses: contract?.uses,
            run: async (inVal, ctx) => {
              return actionsMock.handleInvocation(canonicalRef, "default", inVal, ctx);
            },
          });
        } else if (!existingAct) {
          // 仅注册了具名 Mock（如 primary/fallback），生成契约占位替身 Action，
          // 使该包纳入 graph 与 catalog；若直接以 default 调用则明确失败
          const contract = spec.contract;
          pkgMap[actId] = defineAction({
            id: actId,
            inputSchema: contract?.inputSchema,
            outputSchema: contract?.outputSchema,
            run: async () => {
              throw new ActionDockError(
                ACTION_FAILED,
                `Action '${canonicalRef}' only has named mock bindings registered, default binding is not available`
              );
            },
          });
        }
      }

      const depPackages = Array.from(packageActionsMap.keys()).filter((p) => p !== packageId);
      const rootDeps: Record<string, string> = {};
      for (const dep of depPackages) {
        rootDeps[dep] = "*";
      }

      const packageActionSpecs: Record<string, { entry: string; uses?: string[] }> = {
        ...(options.projectConfig?.actions as any),
      };
      for (const [actId, actDef] of Object.entries(packageActionsMap.get(packageId) || {})) {
        const existing = packageActionSpecs[actId] || { entry: actId };
        const explicitUses = (actDef as any)?.uses || (actDef as any)?.contract?.uses || [];
        const uses = existing.uses ? [...existing.uses] : [...explicitUses];
        packageActionSpecs[actId] = {
          ...existing,
          uses,
        };
      }

      const packagesList: any[] = [
        {
          projectConfig: {
            id: packageId,
            name: options.projectConfig?.name || packageId,
            version: options.projectConfig?.version || "1.0.0",
            description: options.projectConfig?.description || "",
            actions: packageActionSpecs,
            config: options.projectConfig?.config,
            dependencies: {
              ...options.projectConfig?.dependencies,
              ...rootDeps,
            },
          },
          actions: packageActionsMap.get(packageId) || {},
          storage: safeStorage,
          inMemory: true,
          configOverrides: options.configOverrides,
          logger: memoryLogger,
        },
      ];

      for (const depPkg of depPackages) {
        packagesList.push({
          projectConfig: {
            id: depPkg,
            name: depPkg,
            version: "1.0.0",
          },
          actions: packageActionsMap.get(depPkg) || {},
          storage: safeStorage,
          inMemory: true,
          logger: memoryLogger,
        });
      }

      const invocationTargets = actionsMock.createInvocationTargetResolver({
        clock, storage: safeStorage, logger: memoryLogger,
        eventSink: testPlatform.eventSink ?? events, getContractFallback,
      });
      sharedServicePromise = createActionDock({
        packages: packagesList,
        platform: { ...testPlatform, invocationTargets },
        inMemory: true,
        // 按调用方包显式隔离磁盘配置；空外层字典不代表覆盖每个包。
        actionBindings: Object.fromEntries(Array.from(packageActionsMap.keys(), (id) => [id, {}])),
        autoLoadCurrentProject: false,
        scanLinkedPackages: false,
      });
    }

    const service = await sharedServicePromise;

    const ticket = await service.execution.start(targetRef, input as JsonValue, execOptions);
    if (!ticket.result) {
      throw new Error(`Execution ticket for run '${ticket.runId}' has no result Promise`);
    }
    const res = (await ticket.result) as ExecutionResult<O>;
    return res;
  };

  const run = async <I = unknown, O = unknown>(
    action: ActionDefinition<I, O> | string,
    input: I = {} as I
  ): Promise<O> => {
    const result = await execute<I, O>(action, input);
    if (!result.ok) {
      throw new ActionRuntimeError(result.error);
    }
    return result.data;
  };

  return {
    config: testConfig,
    state: testState,
    clock,
    process,
    events,
    logger: memoryLogger,
    storage,
    actions: actionsMock,
    registerAction,
    getAction,
    listActions,
    run,
    execute,
  };
}
