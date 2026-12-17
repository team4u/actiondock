# 参考手册：Action SDK API

[`@actiondock/sdk`](../../packages/sdk/README.md) 是编写 ActionDock Action 的基础核心包，提供 Action 定义方法、契约接口与运行时上下文环境。

---

## `defineAction` 动作定义方法

用于声明 Action 业务执行处理函数：

```ts
import { defineAction, type ActionDefinition, type ActionHandler } from "@actiondock/sdk";

// 直接传入处理函数
export default defineAction<TInput, TOutput>(async (input, ctx) => {
  return { ... };
});

// 传入包含 run 方法的定义对象
export default defineAction<TInput, TOutput>({
  async run(input, ctx) {
    return { ... };
  },
});
```

### ActionDefinition 契约规范

在 ActionDock 2.x 中，`actiondock.json` 是元数据的权威事实源。`ActionDefinition` 仍保留代码内元数据字段用于兼容和编程式调用场景，新项目推荐将元数据统一声明在清单中：

```ts
export interface ActionDefinition<I = unknown, O = unknown> {
  /**
   * Action 核心业务逻辑执行函数
   * @param input 符合输入模式约束的入参数据
   * @param ctx 运行时上下文对象
   */
  run(input: I, ctx: ActionContext): Promise<O> | O;
  /** Action 唯一标识 */
  id?: string;
  /** Action 功能描述 */
  description?: string;
  /** 输入参数模式规范 */
  inputSchema?: JsonSchema;
  /** 输出结果模式规范 */
  outputSchema?: JsonSchema;
  /** 静态 Action 依赖列表 */
  uses?: string[];
  /** 检索与分类标签 */
  tags?: string[];
  /** 协议注解元数据 */
  annotations?: Record<string, JsonValue>;
}
```

---

## `ActionContext` 运行时上下文

每次执行 Action 时，底层运行时引擎均向 `run` 方法传入全新的 `ActionContext` 实例：

```ts
export interface ActionContext {
  /** 配置读取接口，遵循多级回退策略 */
  config: Config;
  /** 状态持久化存储接口，具备命名空间与存活时间支持 */
  state: StateStore;
  /** Action 相互调用接口，内置调用栈深度与环路保护 */
  actions: ActionInvoker;
  /** 统一受管外部进程操作接口 */
  process: ProcessAPI;
  /** 跨调用资源租约接口；仅持久宿主在验明身份后装配，缺省时属性不存在 */
  runtime?: RuntimeAPI;
  /** 结构化日志接口，输出至标准错误流以实现通道隔离 */
  log: Logger;
  /** 执行进度报告接口 */
  progress: ProgressReporter;
  /** 协作式取消信号，透传 AbortSignal */
  signal: AbortSignal;
  /** 当前执行链路的唯一标识与元数据 */
  run: {
    /** 本次 Action 执行的唯一标识 */
    id: string;
    /** 根任务执行标识，跨嵌套调用链路保持一致 */
    rootId: string;
    /** 直接父级 Action 执行标识（若存在） */
    parentId?: string;
  };
}
```

---

## 核心子接口详解

### 配置读取接口 `Config`

支持多级回退机制（单次调用覆盖 > 包级持久存储 > 环境变量 `process.env` > 清单默认声明 > 内联默认值）：

```ts
export interface Config {
  /**
   * 读取指定键的配置值，若未配置则返回 undefined
   * @param key 配置键名
   */
  get<T = unknown>(key: string): T | undefined;

  /**
   * 读取指定键的配置值，若未配置则返回指定的默认值
   * @param key 配置键名
   * @param defaultValue 回退默认值
   */
  get<T = unknown>(key: string, defaultValue: T): T;

  /**
   * 检查指定键名是否存在有效配置
   * @param key 配置键名
   */
  has(key: string): boolean;
}
```

---

### 状态持久化存储接口 `StateStore`

基于包级独立的 SQLite 存储引擎，支持存活时间自动失效与命名空间隔离：

```ts
export interface StateStore {
  /**
   * 读取指定键的状态值；若该键已超时失效则返回 undefined
   * @param key 状态键名
   */
  get<T = unknown>(key: string): Promise<T | undefined>;

  /**
   * 写入状态键值对，可选指定存活时间
   * @param key 状态键名
   * @param value 需存储的数据对象
   * @param ttl 存活秒数；不传或小于等于 0 表示永久有效
   */
  set<T = unknown>(key: string, value: T, ttl?: number): Promise<void>;

  /**
   * 删除指定键的状态数据
   * @param key 状态键名
   */
  delete(key: string): Promise<boolean>;

  /**
   * 清空当前命名空间下的状态数据，支持按前缀过滤
   * @param prefix 可选的键名前缀过滤项
   */
  clear(prefix?: string): Promise<number>;

  /**
   * 列出当前命名空间下所有匹配前缀的键名列表
   * @param prefix 可选的键名前缀过滤项
   */
  keys(prefix?: string): Promise<string[]>;

  /**
   * 派生具有独立命名空间隔离的子 StateStore 实例
   * @param namespace 命名空间名称
   */
  scope(namespace: string): StateStore;
}
```

---

### Action 互调接口 `ActionInvoker`

支持 Action 之间的安全调用，运行时自动校验依赖声明并维护调用栈深度与环路保护：

```ts
export interface ActionInvokeOptions {
  /** 调用方配置中的命名绑定，不指定时查找 default，未配置则保持本地调用。 */
  binding?: string;
}

export interface ActionInvoker {
  /**
   * 直接调用指定的 Action
   * @param ref 目标 Action 引用或标识符
   * @param input 传递给目标 Action 的输入参数
   */
  (ref: string | ActionRef, input?: unknown, options?: ActionInvokeOptions): Promise<unknown>;

  /**
   * 调用指定的 Action 并传入参数，返回其执行结果
   * @param action 目标 Action 引用或标识符
   * @param input 传递给目标 Action 的输入参数
   */
  invoke<I = unknown, O = unknown>(
    action: ActionRef | string,
    input?: I,
    options?: ActionInvokeOptions
  ): Promise<O>;
}

export interface ActionRef {
  /** 所属包标识（可选） */
  packageId?: string;
  /** Action 动作标识 */
  actionId: string;
}
```

#### 调用参数约束与禁止事项
- 仅接受标识符与引用：`ctx.actions.invoke` 仅接受动作标识符字符串或 `ActionRef` 引用对象。支持短标识符与跨包限定标识符。
- 禁止传入动作定义对象：严禁将动作定义对象或裸函数传入 `ctx.actions.invoke`。传入定义对象将绕过清单校验与子执行链路记录。执行引擎将抛出 `INVALID_ACTION_REF` 错误。
- 依赖权限：跨包调用以及跨执行目标的调用必须显式声明 `uses`。未声明时报 `UNDECLARED_ACTION_DEPENDENCY`。当前宿主内的同包调用保持豁免。
- 命名绑定：第三参数仅接受可选的 `binding`。不接受 Profile、地址或凭证。指定不存在的绑定时报 `NOT_FOUND`，不会自动回退。参见[动作命名绑定与远端调用](/developer/action-bindings.md)。
- 循环调用防护：检测到相互调用成环时，执行引擎抛出 `ACTION_CALL_CYCLE` 错误。

---

### 统一受管进程接口 ProcessAPI

ActionDock 2.x 提供受管进程接口 ProcessAPI。该接口统一管理短时外部命令与长期交互式进程。支持进程启动、增量读取、结构化控制与优雅终止：

```ts
export interface ProcessAPI {
  /** 一次性运行外部命令，等待其结束并收集有限输出 */
  run(input: ProcessRunInput, call?: CallOptions): Promise<ProcessRunResult>;

  /** 创建长期受管进程资源并返回可寻址元数据与初始输出游标 */
  start(input: ProcessStartInput, call?: CallOptions): Promise<ProcessStartResult>;

  /** 查看指定受管进程资源的当前最新状态 */
  inspect(id: string, call?: CallOptions): Promise<ProcessInfo>;

  /** 列出当前作用域内可见的受管进程资源 */
  list(input: ProcessListInput, call?: CallOptions): Promise<ProcessListResult>;

  /** 申请指定受管进程的独占控制令牌 */

  /** 延长当前有效控制令牌的存活时间 */

  /** 显式释放控制令牌，允许后续控制者申请 */

  /** 向受管进程输入流写入原始字节数据 */
  write(id: string, input: ProcessWriteInput, call?: CallOptions): Promise<OperationReceipt>;

  /** 查询指定请求标识的输入或控制操作执行收据 */
  operation(id: string, requestId: string, call?: CallOptions): Promise<OperationReceipt>;

  /** 按游标读取受管进程的有界原始字节输出流 */
  read(id: string, input: ProcessReadInput, call?: CallOptions): Promise<ReadResult>;

  /** 向受管进程发送结构化控制指令 */
  control(id: string, input: ProcessControlInput, call?: CallOptions): Promise<OperationReceipt>;

  /** 终止指定的受管进程资源 */
  stop(id: string, input: ProcessStopInput, call?: CallOptions): Promise<ProcessInfo>;
}
```

#### 核心输入与返回类型定义

一次性执行类型：

```ts
export interface ProcessRunInput {
  /** 启动规范配置 */
  spec: LaunchSpec;
  /** 超时时限（毫秒） */
  timeoutMs: number;
  /** 收集输出的最大字节数 */
  maxOutputBytes: number;
}

export interface ProcessRunResult {
  /** 进程退出状态 */
  exit: { code: number | null; signal: string | null };
  /** 收集到的输出数据块列表 */
  chunks: OutputChunk[];
  /** 输出是否因达到上限被截断 */
  truncated: boolean;
}
```

启动与元数据类型：

```ts
export interface LaunchSpec {
  /** 可执行文件路径或名称 */
  executable: string;
  /** 启动参数列表 */
  args: string[];
  /** 工作目录 */
  cwd?: string;
  /** 环境变量配置 */
  env?: {
    inherit: "none" | "allowlisted";
    set?: Record<string, string>;
    unset?: string[];
  };
  /** 输入输出模式与终端配置 */
  io: { mode: "pipe" } | { mode: "pty"; cols: number; rows: number; term: string };
}

export interface Limits {
  /** 空闲超时上限（毫秒） */
  idleMs?: number;
  /** 存活时长上限（毫秒） */
  lifetimeMs?: number;
  /** 输出缓冲区容量字节上限 */
  outputBufferBytes?: number;
}

export interface ProcessInfo {
  id: string;
  hostEpoch: string;
  state: "starting" | "running" | "stopping" | "exited" | "failed" | "lost";
  control: "free" | "held" | "quarantined" | "closed";
  io: LaunchSpec["io"];
  capabilities: Capabilities;
  createdAt: string;
  exit?: { code: number | null; signal: string | null };
  endReason?: "natural" | "requested" | "idle" | "lifetime" | "revoked" | "input-failure" | "host-lost" | "spawn-failure";
  outputClosed: boolean;
  outputEndReason?: "natural" | "drain-timeout" | "host-lost";
  effectiveLimits: Required<Limits>;
}
```

独占控制与读写交互类型：

#### SDK 辅助函数与工具库

SDK 导出了针对受管进程交互与状态键编解码的高阶工具函数：

- `createStreamDecoder()`（别名 `createIncrementalTextDecoder()`）：创建逐流增量 UTF-8 解码器。该解码器针对不同输出流独立缓存多字节字符，防止乱码与跨流污染。
- `encodeText(text)` 与 `encodeBytes(data)`：将纯文本或二进制数据编码为标准的 Base64 `Bytes` 结构。
- `decodeText(bytesOrChunks)` 与 `decodeBytes(bytes)`：将 `Bytes` 结构或 `OutputChunk` 数组快速转换为 UTF-8 文本或二进制数组。
- `encodeStateKey(namespace, key)`：将命名空间与键编码为无歧义的复合状态键（`namespace:key` 形态，特殊字符自动转义）。`namespace` 为空时返回裸键。
- `decodeStateKey(fullKey)`：严格解析复合状态键。键含多个未转义冒号存在歧义时抛出携带 `AMBIGUOUS_STATE_KEY` 错误码的 `ActionRuntimeError`。
- `decodeStateKeyLoose(fullKey, onAmbiguous?)`：宽松解析复合状态键。语义与严格版一致，仅在解码失败（多冒号歧义）时不抛错，回退为整串裸键处理（`namespace` 为空、`key` 为原串）。可选 `onAmbiguous` 回调在回退前收到原始键串，供调用方注入告警通道。包运行时、独立命令与 CLI 状态命令的「失败按裸键处理」回退统一由该函数提供。
- `escapeStateSegment(segment)` 与 `unescapeStateSegment(segment)`：单个键分段的反斜杠与冒号转义、反转义。

#### 使用示例

一次性命令执行：

```ts
import { defineAction, decodeText } from "@actiondock/sdk";

export default defineAction(async (_input, ctx) => {
  const res = await ctx.process.run(
    {
      spec: {
        executable: "git",
        args: ["log", "-1", "--format=%H %s"],
        io: { mode: "pipe" },
      },
      timeoutMs: 5000,
      maxOutputBytes: 1024 * 1024,
    },
    { signal: ctx.signal }
  );

  if (res.exit.code !== 0) {
    ctx.log.error(`Git 执行失败，退出码: ${res.exit.code}`);
    return { commit: null };
  }

  return { commit: decodeText(res.chunks).trim() };
});
```

长期进程交互：

```ts
import { defineAction, encodeText, createStreamDecoder } from "@actiondock/sdk";

export default defineAction(async (input: { command: string }, ctx) => {
  const started = await ctx.process.start({
    requestId: `start-${ctx.run.id}`,
    spec: { executable: "bash", args: ["--norc"], io: { mode: "pipe" } },
  });

  const decoder = createStreamDecoder();

  await ctx.process.write(started.process.id, {
    requestId: `write-${ctx.run.id}`,
    data: encodeText(`${input.command}\n`),
  });

  const res = await ctx.process.read(started.process.id, {
    cursor: started.initialCursor,
    maxBytes: 32 * 1024,
    waitMs: 1000,
    onGap: "skip",
  });

  return { output: decoder.decodeChunks(res.chunks) };
});
```

---

### 跨调用资源租约接口 `RuntimeAPI`

持久宿主（`ad serve` 常驻服务）在验明调用身份后为动作装配 `ctx.runtime`，用于把本次调用创建的受管进程固定为跨调用保持的会话资源。一次性宿主、独立 STDIO 与未注入能力的测试宿主不提供该属性，动作应先判断 `ctx.runtime` 是否存在。动作只能经此接口取得、续期与释放租约，归属与视图由宿主从已验明的调用上下文取，绝不来自输入。

```ts
export interface RuntimeAPI {
  /** 当前调用续用的会话；创建会话的调用没有该引用 */
  readonly session?: Readonly<LeaseSession>;
  /** 为当前调用创建的运行态受管进程取得租约 */
  acquireLease(input: { processId: string; ttl: string }): Promise<LeaseView>;
  /** 续期有效租约，不突破资源寿命硬上限 */
  renewLease(input: { leaseId?: string; ttl: string }): Promise<LeaseRenewResult>;
  /** 释放租约并清理资源，重复释放只清理一次 */
  releaseLease(input: { leaseId: string; graceMs?: number }): Promise<LeaseReleaseResult>;
}

export interface LeaseView {
  leaseId: string;          // 不可预测的租约标识，由动作作为业务会话标识返回
  processId: string;        // 租约绑定的受管进程标识
  createdAt: string;        // UTC ISO 8601
  expiresAt: string;        // 不晚于资源寿命硬上限
  lifetimeDeadline?: string; // 资源寿命硬上限到期时间，无上限时缺省
}

export interface LeaseRenewResult extends LeaseView {
  cappedByLifetime: boolean; // 续期被寿命硬上限截断
}

export interface LeaseReleaseResult {
  leaseId: string;
  reason: "released" | "expired" | "process-exited" | "process-failed" | "revoked" | "host-shutdown";
  released: boolean;         // 资源真实到达终态才为 true，停止失败时诊断由宿主保留
}

export interface LeaseSession {
  readonly leaseId: string;
  readonly processId: string;
  readonly expiresAt: string;
}
```

使用规则：

- 租约时长 `ttl` 使用 `parseDuration` 格式（`15m`、`30s`、`500ms` 或纯数字毫秒），必须为正的有限时长；超过宿主上限（默认 24 小时）直接拒绝而不截断。续期不能突破资源自身的寿命硬上限，过期后的续期不能复活资源。
- `acquireLease` 只能为本次调用经 `ctx.process.start` 创建且处于运行态的进程取得租约。`open` 失败时宿主清理本次运行创建、尚未交付的进程与租约。`renewLease` 省略 `leaseId` 时取当前会话，两者皆无报 `INVALID_ARGUMENT`。
- 操作按角色收口：`open` 只能取得、续期与释放本运行创建的租约；`use` 只能续期绑定的会话；`close` 只能释放绑定的会话。越权调用报 `ACCESS_DENIED` 或以 `NOT_FOUND` 同错防枚举。
- 持有租约的进程不参与空闲回收；显式释放、到期、自然退出与宿主撤销共用一次清理，`released` 为 `false` 时不虚报已释放。
- 找不到租约或归属不符时返回相同的 `NOT_FOUND`。过期、已释放或退役代次上的续用返回 `INVALID_STATE`。没有可验证身份时返回 `ACCESS_DENIED`。`details.reason` 给出原因，错误消息与详情不回显会话或租约标识。

下例假定包内的 `worker.mjs` 能持续读取标准输入。把三个动作分别放入对应的入口文件，添加 `export default open`、`export default use` 或 `export default close`。在第三版清单中声明各自的 `session` 角色和 `required` 执行策略。

```ts
import { defineAction, encodeText } from "@actiondock/sdk";
import { join } from "node:path";

// actions/open.ts 中导出 open
const open = defineAction({
  id: "open",
  async run(_input: unknown, ctx) {
    const runtime = ctx.runtime;
    if (!runtime) throw new Error("Session leases are not available in this host");
    const started = await ctx.process.start({
      requestId: `open-${ctx.run.id}`,
      spec: {
        executable: process.execPath,
        args: [join(import.meta.dirname, "worker.mjs")],
        io: { mode: "pipe" },
      },
      limits: { idleMs: 60_000, lifetimeMs: 5 * 60_000 },
    });
    const lease = await runtime.acquireLease({ processId: started.process.id, ttl: "3m" });
    return { sessionId: lease.leaseId, expiresAt: lease.expiresAt };
  },
});

// actions/use.ts 中导出 use
const use = defineAction({
  id: "use",
  async run(input: { line: string }, ctx) {
    const runtime = ctx.runtime;
    if (!runtime?.session) throw new Error("Session is required");
    const lease = await runtime.renewLease({ ttl: "3m" });
    await ctx.process.write(lease.processId, {
      requestId: `write-${ctx.run.id}`,
      data: encodeText(`${input.line}\n`),
    });
    return { expiresAt: lease.expiresAt };
  },
});

// actions/close.ts 中导出 close
const close = defineAction({
  id: "close",
  async run(_input: unknown, ctx) {
    const runtime = ctx.runtime;
    if (!runtime?.session) throw new Error("Session is required");
    const result = await runtime.releaseLease({ leaseId: runtime.session.leaseId });
    return { released: result.released, reason: result.reason };
  },
});
```

调用方式、会话失效的恢复边界与运维说明见 [共享执行与任务追踪](../consumer/shared-execution.md#会话操作与资源租约)。

---

### 结构化日志接口 `Logger`

日志物理定向输出至标准错误流，避免污染标准输出的数据流：

```ts
export interface Logger {
  /** 记录调试级别日志 */
  debug(message: string, data?: unknown): void;
  /** 记录信息级别日志 */
  info(message: string, data?: unknown): void;
  /** 记录警告级别日志 */
  warn(message: string, data?: unknown): void;
  /** 记录错误级别日志 */
  error(message: string, data?: unknown): void;
}
```

---

### 任务进度报告接口 `ProgressReporter`

在耗时任务中向订阅者推送阶段进度：

```ts
export interface ProgressReporter {
  /**
   * 报告当前任务执行进度
   * @param current 当前已完成的工作量数值
   * @param total 任务预期总量数值（可选）
   * @param message 当前步骤阶段的文字说明（可选）
   */
  report(current: number, total?: number, message?: string): void;
}
```
