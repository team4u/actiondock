import type {
  ActionDefinition,
  ActionInvokeOptions,
  ActionRef,
  ExecutionEvent,
  ExecutionResult,
  JsonValue,
  Logger,
  ProcessAPI,
  RunRecord,
  RunStatus,
  RuntimeAPI,
} from "@actiondock/sdk";
import type { ProjectConfig } from "../project/types";
import type { ProcessOwner } from "../process";
import type { Clock } from "../storage/clock";
import type { EventSink } from "../runtime/events";
import type { RuntimeStorage } from "../storage/types";
import type { ModuleLoader } from "../platform/module-loader";
import type { LocalActionLoader } from "./local-action-loader";
import {
  type PackageIdentity,
  type RunOptions,
  type InvocationContext,
  createInvocationContext,
  createRootInvocationContext,
} from "../invocation/types";

export { createInvocationContext, createRootInvocationContext };
export type { PackageIdentity, RunOptions, InvocationContext, ActionInvokeOptions };

/**
 * 会话调用的收尾结果，供宿主结算租约、释放在用标记并补偿未交付资源。
 * succeeded 表示业务成功返回；cancelled 表示调用被取消；crashed 表示承载线程崩溃。
 */
export type SessionRunOutcome = "succeeded" | "failed" | "cancelled" | "crashed";

/**
 * 宿主已验明的会话调用绑定。
 * 由宿主的授权工厂在 ExecutionService 确定实际 owner、runId 与 signal 后构造。
 */
export interface SessionCallBinding {
  /** 本次调用的会话操作：open 创建会话，use 续用，close 关闭 */
  readonly operation: "open" | "use" | "close";
  /** 本次调用的运行时能力（宿主经租约表按已验明身份装配，含只读 session） */
  readonly runtime: RuntimeAPI;
  /** 运行收尾：释放在用标记并按 operation 与 outcome 结算；重复调用无副作用 */
  settle(outcome: SessionRunOutcome): Promise<void> | void;
}

/**
 * 授权工厂的作用域：ExecutionService 已确定的实际调用身份，不含任何客户端自报字段。
 */
export interface SessionCallScope {
  /** 目标包物理与快照身份 */
  readonly identity: PackageIdentity;
  /** 实际进程归属所有者 */
  readonly owner: ProcessOwner;
  /** 本次运行标识 */
  readonly runId: string;
  /** 根运行标识 */
  readonly rootRunId: string;
  /** 本次运行的单一切换信号 */
  readonly signal: AbortSignal;
}

/**
 * 宿主会话授权工厂：输入校验通过且幂等回放未命中后恰好调用一次。
 * 工厂内部完成 use 与 close 的 beginUse 验明并经租约表装配 ctx.runtime；
 * 普通调用与子调用不携带该工厂。
 *
 * 工厂抛出的错误不经过执行错误分类：其 code、message 与 details 原样写入运行记录并返回失败票据，
 * 宿主应在此处抛出结构化的会话拒绝错误（如 NOT_FOUND、ACCESS_DENIED），而非超时或通用执行错误。
 */
export interface SessionCallAuthorizer {
  /**
   * 已授权会话的幂等指纹：宿主对 operation 与 sessionId 计算的摘要，不含明文。
   * 参与执行幂等身份，使同一 requestId 换用不同会话时不得复用原运行。
   */
  readonly fingerprint: string;
  (scope: SessionCallScope): SessionCallBinding;
}

/**
 * 局部动作解析器委托函数契约（仅限当前包内部动作）。
 */
export type LocalActionResolver = (
  actionId: string
) => ActionDefinition | undefined | Promise<ActionDefinition | undefined>;

/**
 * 异步执行句柄，支持获取执行结果 Promise 与主动取消操作。
 */
export interface ExecutionHandle {
  /** 本次执行生成的全局唯一运行 ID */
  runId: string;
  /** 最终执行结果信封 Promise */
  result: Promise<ExecutionResult>;
  /**
   * 取消当前正在执行的任务
   * @param reason 取消原因
   * @returns 是否成功触发取消
   */
  cancel(reason?: string): boolean;
}

/**
 * 跨包动作调用委托函数。
 */
export type ActionInvoker = (
  childAction: ActionRef | string,
  childInput: unknown,
  context: InvocationContext,
  options?: ActionInvokeOptions
) => Promise<unknown>;

/**
 * 统一执行协调服务配置选项。
 */
export interface ExecutionServiceOptions {
  /** 包物理与快照身份标识值对象（必填单一事实源） */
  identity: PackageIdentity;
  hostSessionId?: string;
  storage: RuntimeStorage;
  globalStorage?: RuntimeStorage;
  projectRoot?: string;
  projectConfig?: ProjectConfig;
  configOverrides?: Record<string, unknown>;
  actions?: Map<string, ActionDefinition>;
  process?: ProcessAPI;
  clock?: Clock;
  logger?: Logger;
  eventSink?: EventSink;
  maxActiveRuns?: number;
  ownerId?: string;
  actionResolver?: LocalActionResolver;
  /** 工程磁盘兑底装载器（未注入时按自身工程上下文构造默认装载器） */
  localActionLoader?: LocalActionLoader;
  moduleLoader?: ModuleLoader;
  actionInvoker?: ActionInvoker;
}

/**
 * 异步任务执行票据。
 */
export interface ExecutionTicket {
  /** 运行标识 */
  runId: string;
  /** 当前状态 */
  status: RunStatus;
  /** 任务终态结果 Promise（用于需要异步等待执行结果的场景） */
  result?: Promise<ExecutionResult>;
  /** 取消执行操作（与 ExecutionHandle 对齐） */
  cancel?: (reason?: string) => boolean;
}

/**
 * 取消操作结果枚举。
 */
export type CancelResult =
  | { outcome: "requested"; runId: string }
  | { outcome: "already_terminal"; runId: string; status: RunStatus }
  | { outcome: "not_found"; runId: string }
  | { outcome: "not_owner"; runId: string };

/**
 * 统一执行协调服务接口。
 */
export interface ExecutionService {
  /** 包物理与快照身份标识值对象 */
  readonly identity: PackageIdentity;

  /** 同步执行 Action 并等待终态结果 */
  execute(
    ref: ActionRef | string,
    input: JsonValue,
    context: InvocationContext
  ): Promise<ExecutionResult>;

  /** 异步启动 Action 并立即返回任务票据 */
  start(
    ref: ActionRef | string,
    input: JsonValue,
    context: InvocationContext
  ): Promise<ExecutionTicket>;

  /** 根据 ID 获取运行记录 */
  get(runId: string): Promise<RunRecord | undefined>;

  /** 取消指定的在运行任务 */
  cancel(runId: string, reason?: string): Promise<CancelResult>;

  /** 订阅执行事件流 */
  events(
    runId: string,
    options?: { after?: number | string; signal?: AbortSignal; maxQueueSize?: number }
  ): AsyncIterable<ExecutionEvent>;

  /** 获取指定运行的活动执行句柄（无活跃执行时返回 undefined） */
  getActiveHandle(runId: string): ExecutionHandle | undefined;

  /** 注册单个 Action 至执行引擎 */
  registerAction(id: string, action: ActionDefinition): void;

  /** 按 ID 检索已注册的 Action 定义 */
  getAction(id: string): ActionDefinition | undefined;

  /** 设置子任务动作调用委托器 */
  setActionInvoker?(invoker?: ActionInvoker): void;

  /** 优雅关闭服务并等待活跃任务收尾（drain 为 true 时先在宽限期内自然排水，超时再中止残留任务） */
  close(options?: { graceMs?: number; drain?: boolean }): Promise<void>;
}
