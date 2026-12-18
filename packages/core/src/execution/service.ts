import { createActionCallKey } from "../invocation/policy";
import type {
  ActionContext,
  ActionDefinition,
  ActionInvokeOptions,
  ActionRef,
  ExecutionEvent,
  ExecutionResult,
  JsonValue,
  Logger,
  ProcessAPI,
  ProgressReporter,
  RunRecord,
  RunStatus,
  RuntimeError,
} from "@actiondock/sdk";
import { parseActionRefLoose } from "../catalog/resolve-action";
import { computeDigest } from "../project/digest";
import { createLocalActionLoader, type LocalActionLoader } from "./local-action-loader";
import type { ProjectConfig } from "../project/types";
import { type Clock, SystemClock } from "../storage/clock";
import { type EventSink, InMemoryEventSink } from "../runtime/events";
import {
  ActionDockError,
  ACCESS_DENIED,
  ACTION_CANCELLED,
  ACTION_FAILED,
  ACTION_NOT_FOUND,
  ACTION_TIMEOUT,
  EXECUTION_CONCURRENCY_LIMIT,
  EXECUTION_FAILED,
  IDEMPOTENCY_CONFLICT,
  INVALID_ARGUMENT,
  INVOCATION_UNSUPPORTED,
  OUTPUT_NOT_JSON,
  SERVICE_CLOSED,
  SERVICE_RESULT_UNKNOWN,
  UNHANDLED_EXECUTION_ERROR,
} from "../errors";
import { resultStatusToRunStatus, type RuntimeStorage } from "../storage/types";
import { type PackageIdentity } from "../runtime/identity";
import type {
  ActionInvoker,
  CancelResult,
  ExecutionHandle,
  ExecutionService,
  ExecutionServiceOptions,
  ExecutionTicket,
  LocalActionResolver,
  SessionCallBinding,
  SessionRunOutcome,
} from "./types";
import {
  type InvocationContext,
  type RunOptions,
  createDefaultProcessOwner,
} from "../invocation/types";
import { snapshotRunOrigin } from "../runtime/run-origin";
import { managedIdempotencyOwner } from "../runtime/managed-identity";
import {
  ActionRegistry,
  isActionDefinitionObject,
  resolveAnonymousActionId,
} from "../runtime/action-registry";
import {
  buildInitialRunRecord,
  createRunFinalizer,
  createRunOrThrow,
  tryCreateRun,
  type InitialRunRecordInput,
  type RunFinalizer,
} from "../runtime/run-persistence";
import { createActionContext } from "../runtime/context";
import type { ProcessOwner } from "../process";
import {
  buildInputValidationError,
  checkActionInputSchema,
  checkActionOutputSchema,
  validateActionInputValue,
  validateJsonValue,
} from "./input-validation";
import { ActiveRunRegistry, type ActiveRun } from "./active-run-registry";
import { isActionTimeoutReason } from "../utils/timeout-reason";
import { SIDE_EFFECTS_ANNOTATION, sideEffectRuns, sideEffectInterruptedError, stopPendingWorkerRun } from "./side-effect-run";

export type { ExecutionServiceOptions };
export { RUN_HEARTBEAT_INTERVAL_MS } from "./active-run-registry";

type ExecutionEventPayload =
  | { type: "log"; level: "debug" | "info" | "warn" | "error"; message: string; data?: JsonValue }
  | { type: "progress"; current?: number; total?: number; message?: string }
  | { type: "status"; status: RunStatus }
  | { type: "finish"; result: ExecutionResult };

/**
 * 执行事件桥：单次执行的事件发射、进度报告器与双写日志适配器集合。
 */
interface ExecutionEventBridge {
  /** 发射单条执行生命周期事件（自动分配递增序号与时间戳） */
  emitEvent(payload: ExecutionEventPayload): void;
  /** 进度报告器（转发外部进度并发射 progress 事件） */
  progressReporter: ProgressReporter;
  /** 双写日志适配器（同时写入外部 logger 与事件流） */
  executionLogger: Logger;
}

/**
 * 执行事件桥工厂纯函数（事件发射、进度报告器与双写日志适配器装配）：
 * 依赖全部参数化注入，不携带实例状态。
 */
function createExecutionEventBridge(deps: {
  runId: string;
  context: InvocationContext;
  effectiveClock?: Clock;
  clock: Clock;
  eventSink: EventSink;
  logger?: Logger;
}): ExecutionEventBridge {
  const { runId, context, effectiveClock, clock, eventSink, logger } = deps;
  let sequence = 0;

  const emitEvent = (payload: ExecutionEventPayload) => {
    const evt: ExecutionEvent = {
      ...payload,
      runId,
      rootRunId: context.rootRunId || context.parentRunId || runId,
      sequence: sequence++,
      timestamp: (effectiveClock?.now() ?? clock.now()).toISOString(),
    };
    eventSink.emit(evt);
  };

  const progressReporter: ProgressReporter = {
    report(current: number, total?: number, message?: string) {
      context.progress?.report(current, total, message);
      emitEvent({
        type: "progress",
        current,
        total,
        message,
      });
    },
  };

  const mkLevelLogger =
    (level: "debug" | "info" | "warn" | "error") =>
    (message: string, data?: unknown) => {
      logger?.[level]?.(message, data);
      context.logger?.[level]?.(message, data);
      emitEvent({
        type: "log",
        level,
        message,
        data: data as JsonValue | undefined,
      });
    };

  const executionLogger: Logger = {
    debug: mkLevelLogger("debug"),
    info: mkLevelLogger("info"),
    warn: mkLevelLogger("warn"),
    error: mkLevelLogger("error"),
  };

  return { emitEvent, progressReporter, executionLogger };
}

/**
 * 按执行结果判定会话收尾结果：业务成功为 succeeded，取消为 cancelled，
 * 承载 Worker 崩溃为 crashed，其余（含超时与业务失败）为 failed。
 */
/** 会话幂等指纹合法性：非空字符串即可，内容为宿主摘要，不回显 */
function isValidSessionFingerprint(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function sessionOutcomeOf(result: ExecutionResult): SessionRunOutcome {
  if (result.ok) {
    return "succeeded";
  }
  if ((result.error?.details as any)?.workerCrash === true) {
    return "crashed";
  }
  if (result.error?.code === ACTION_CANCELLED) {
    return "cancelled";
  }
  return "failed";
}

/**
 * 统一执行引擎（融合原协调服务与运行器）。
 * 消除双层 AbortController 与重复参数透传，收敛唯一生命周期与存储落库。
 */
export class DefaultExecutionService implements ExecutionService {
  public readonly identity: PackageIdentity;
  public readonly packageId: string;
  public readonly packageInstanceId: string;
  public readonly generationId: string;
  public hostSessionId?: string;
  /** 宿主进程标识：落库到运行记录供跨进程存活判定（并发打开同一数据目录时不误收割） */
  public readonly hostPid: number;
  public readonly eventSink: EventSink;

  private storage: RuntimeStorage;
  private globalStorage?: RuntimeStorage;
  private projectConfig?: ProjectConfig;
  private configOverrides: Record<string, unknown>;
  private maxActiveRuns: number;
  private ownerId: string;
  private actionResolver?: LocalActionResolver;
  private localActionLoader: LocalActionLoader;
  private logger?: Logger;
  private clock: Clock;
  private process?: ProcessAPI;
  private actionInvoker?: ActionInvoker;
  private registry: ActionRegistry;
  /** 在途运行登记表：在途表、并发预留票据与心跳定时器的统一生命周期管理者 */
  private activeRunRegistry: ActiveRunRegistry;
  private isClosing = false;

  constructor(options: ExecutionServiceOptions) {
    if (!options.identity) {
      throw new ActionDockError(INVALID_ARGUMENT, "DefaultExecutionService requires 'identity' PackageIdentity option");
    }
    if (!options.storage) {
      throw new ActionDockError(INVALID_ARGUMENT, "DefaultExecutionService requires 'storage' option");
    }
    this.identity = options.identity;
    this.packageId = this.identity.id;
    this.packageInstanceId = this.identity.instanceId;
    this.generationId = this.identity.generation;
    this.hostSessionId = options.hostSessionId;
    this.hostPid = process.pid;
    this.projectConfig = options.projectConfig;
    this.configOverrides = options.configOverrides || {};
    this.eventSink = options.eventSink || new InMemoryEventSink();
    this.maxActiveRuns = options.maxActiveRuns || 32;
    this.ownerId = options.ownerId || `host-${crypto.randomUUID().slice(0, 8)}`;
    this.actionResolver = options.actionResolver;
    this.logger = options.logger;
    this.actionInvoker = options.actionInvoker;
    this.storage = options.storage;
    this.globalStorage = options.globalStorage;
    this.clock = options.clock ?? new SystemClock();
    this.process = options.process;
    this.registry = new ActionRegistry(options.actions);
    this.activeRunRegistry = new ActiveRunRegistry({
      storage: this.storage,
      logger: this.logger,
    });
    // 工程磁盘兑底装载委托独立装载器（构造选项未显式注入时按既有行为
    // 以自身工程上下文构造默认装载器，保持直接构造路径行为不变）
    this.localActionLoader =
      options.localActionLoader ??
      createLocalActionLoader({
        projectRoot: options.projectRoot,
        projectConfig: options.projectConfig,
        moduleLoader: options.moduleLoader,
        packageId: this.packageId,
      });
  }

  /** 获取运行底层存储实例 */
  public getStorage(): RuntimeStorage {
    return this.storage;
  }

  /** 兼容性引用，执行引擎即执行器自身 */
  public get _runner(): this {
    return this;
  }

  public get activeRunsCount(): number {
    return this.activeRunRegistry.size;
  }

  public setActionInvoker(invoker?: ActionInvoker): void {
    this.actionInvoker = invoker;
  }

  public registerAction(id: string, action: ActionDefinition): void;
  public registerAction(
    action: ({ id: string; action?: ActionDefinition } & Partial<ActionDefinition>) | ActionDefinition
  ): void;
  public registerAction(
    idOrAction: string | (({ id: string; action?: ActionDefinition } & Partial<ActionDefinition>) | ActionDefinition),
    actionDef?: ActionDefinition
  ): void {
    if (typeof idOrAction === "string") {
      this.registry.registerAction(idOrAction, actionDef!);
    } else {
      this.registry.registerAction(idOrAction as any);
    }
  }

  public getAction(id: string): ActionDefinition | undefined {
    return this.registry.getAction(id);
  }

  public getActiveHandle(runId: string): ExecutionHandle | undefined {
    return this.activeRunRegistry.get(runId)?.ticket;
  }

  public async execute(
    ref: ActionDefinition | ActionRef | string,
    input: unknown = {},
    contextOrOptions?: InvocationContext | RunOptions | Record<string, unknown>
  ): Promise<ExecutionResult> {
    const ticket = await this.start(ref, input, contextOrOptions);
    if (!ticket.result) {
      throw new ActionDockError(EXECUTION_FAILED, `Execution ticket for run '${ticket.runId}' has no result Promise`);
    }
    return ticket.result;
  }

  public async start(
    ref: ActionDefinition | ActionRef | string,
    input: unknown = {},
    contextOrOptions?: InvocationContext | RunOptions | Record<string, unknown>
  ): Promise<ExecutionTicket & ExecutionHandle> {
    if (this.isClosing) {
      throw new ActionDockError(SERVICE_CLOSED, "ExecutionService is closing: new tasks rejected");
    }

    const currentTotal = this.activeRunRegistry.size;
    if (currentTotal >= this.maxActiveRuns) {
      throw new ActionDockError(
        EXECUTION_CONCURRENCY_LIMIT,
        `Concurrency limit reached: ${currentTotal}/${this.maxActiveRuns} active runs`,
        { scope: "package", limit: this.maxActiveRuns, active: currentTotal, packageId: this.packageId }
      );
    }

    // 并发槽预占与释放：预占后全部出口（幂等回放、失败票据、成功票据、异常）
    // 统一经 finally 单点释放，杜绝任一出口遗漏释放泄漏并发槽
    const releaseSlot = this.activeRunRegistry.reserveSlot();

    try {
      let parsedRef: ActionRef;
      let targetActionDef: ActionDefinition | undefined;

      if (isActionDefinitionObject(ref)) {
        targetActionDef = ref;
        const actObj = ref as any;
        const targetActionId = actObj.id || resolveAnonymousActionId(this.registry.map, ref);
        this.registry.registerAction(targetActionId, ref);
        parsedRef = { packageId: this.packageId, actionId: targetActionId };
      } else {
        parsedRef = parseActionRefLoose(ref);
      }

      const targetActionId = parsedRef.actionId;
      const targetPackageId = parsedRef.packageId || this.packageId;
      const actionRef = `${targetPackageId}/${targetActionId}`;
      const effectiveClock = this.clock;

      const context = this.normalizeContext(contextOrOptions);

      // 会话调用的幂等指纹必须就位：缺失会让同一 requestId 换会话时误复用原运行
      if (context.session && !isValidSessionFingerprint(context.session.fingerprint)) {
        throw new ActionDockError(
          INVALID_ARGUMENT,
          "Session call authorizer requires a non-empty 'fingerprint' digest for idempotency"
        );
      }

      const target = targetActionDef
        ? { action: targetActionDef }
        : await this.resolveExecutionTarget(targetPackageId, targetActionId);

      if (this.isClosing) {
        throw new ActionDockError(SERVICE_CLOSED, "ExecutionService is closing: new tasks rejected");
      }

      if (context.isAccessCurrent && !context.isAccessCurrent()) {
        throw new ActionDockError(ACCESS_DENIED, "Managed execution access has changed");
      }

      // 幂等登记与运行记录创建之间不能让出执行权，否则并发调用可能重建同一登记。
      const gateResult = this.checkIdempotencyGate(input as JsonValue, context, actionRef, effectiveClock);
      if (gateResult.ticket) {
        return gateResult.ticket;
      }
      const designatedRunId = gateResult.designatedRunId;

      if (!target.action) {
        return this.failTicketForMissingAction({
          target,
          input,
          context,
          targetPackageId,
          targetActionId,
          designatedRunId,
          effectiveClock,
        });
      }

      const currentAction = target.action;

      const runId = designatedRunId || context.runId || crypto.randomUUID();
      const rootRunId = context.rootRunId || context.parentRunId || runId;
      const bridge = createExecutionEventBridge({
        runId,
        context,
        effectiveClock,
        clock: this.clock,
        eventSink: this.eventSink,
        logger: this.logger,
      });

      const persistenceInput = () =>
        this.buildPersistenceInput({
          runId,
          rootRunId,
          context,
          targetPackageId,
          targetActionId,
          input,
          effectiveClock,
        });

      // 输入参数 JSON 格式与合法性校验
      const inputCheck = validateActionInputValue(input);
      if (!inputCheck.valid) {
        releaseSlot();
        const error = buildInputValidationError(targetActionId, inputCheck);
        return this.failFastTicket({ error, persistenceInput, bridge, runId });
      }

      // 输入 Schema 校验
      const schemaError = checkActionInputSchema(currentAction, targetActionId, input, this.projectConfig);
      if (schemaError) {
        releaseSlot();
        return this.failFastTicket({ error: schemaError, persistenceInput, bridge, runId });
      }

      // 持久化 running 初始记录
      createRunOrThrow(this.storage, buildInitialRunRecord(persistenceInput(), "running"));
      const finalizer = createRunFinalizer(this.storage, runId);

      // 调用栈快照跟踪
      const callStack = context.callStack ? [...context.callStack] : [];
      const callKey = createActionCallKey(targetActionId, targetPackageId, context.targetScope);
      const lastStackItem = callStack[callStack.length - 1];
      const isAlreadyAtTop =
        lastStackItem === callKey ||
        (targetActionId && lastStackItem === targetActionId) ||
        (targetPackageId && lastStackItem === `${targetPackageId}/${targetActionId}`);
      if (!isAlreadyAtTop) {
        callStack.push(callKey);
      }

      // 单一 AbortController 控制器：信号桥接与超时启动统一装配
      const { controller, onAbort } = this.assembleExecutionController(context, finalizer);

      const effectiveOwner: ProcessOwner =
        context.owner ||
        createDefaultProcessOwner({
          tenantId: context.tenantId,
          principalId: context.principalId,
          packageInstanceId: this.packageInstanceId,
          generationId: this.generationId,
        });

      const effectiveProcess = context.process || this.process;

      // 宿主已验明的会话调用：实际 owner、runId 与单一 signal 确定后装配恰好一次；
      // 此前的快速失败与幂等回放不会登记任何在用标记。工厂拒绝时尚未派发业务，直接结算为失败
      let sessionBinding: SessionCallBinding | undefined;
      if (context.session) {
        try {
          sessionBinding = context.session({
            identity: this.identity,
            owner: effectiveOwner,
            runId,
            rootRunId,
            signal: controller.signal,
          });
        } catch (err: any) {
          const error: RuntimeError = {
            code: err?.code || ACTION_FAILED,
            message: err?.message || String(err),
            details: err?.details,
          };
          finalizer.finalize("failed", undefined, error);
          bridge.emitEvent({ type: "status", status: "failed" });
          bridge.emitEvent({ type: "finish", result: { ok: false, runId, error: finalizer.persistError || error } });
          return this.#createFailedTicket(runId, error);
        }
      }

      let actionCtx: ActionContext;
      try {
        actionCtx = createActionContext({
          actionId: targetActionId,
          storage: this.storage,
          globalStorage: this.globalStorage,
          overrides: { ...this.configOverrides, ...(context.config || {}) },
          projectConfig: this.projectConfig,
          runId,
          rootRunId,
          parentRunId: context.parentRunId,
          signal: controller.signal,
          process: effectiveProcess,
          owner: effectiveOwner,
          progress: bridge.progressReporter,
          logger: bridge.executionLogger,
          ...(sessionBinding ? { runtime: sessionBinding.runtime } : {}),
          onActionInvoke: (childAction, childInput, parentRunId, options) =>
            this.invokeChildAction({
              controller,
              rootRunId,
              childAction,
              childInput,
              parentRunId: parentRunId || runId,
              currentActionId: targetActionId,
              currentAction,
              callStack,
              context,
              effectiveProcess,
              effectiveOwner,
              logger: bridge.executionLogger,
              options,
            }),
        });
      } catch (err) {
        // 上下文装配失败时尚未派发业务：先结算会话再抛出，在用标记不泄漏
        try {
          await sessionBinding?.settle("failed");
        } catch (settleErr: any) {
          bridge.emitEvent({
            type: "log",
            level: "error",
            message: `Session settlement failed for run '${runId}': ${settleErr?.message || String(settleErr)}`,
          });
        }
        throw err;
      }

      const executionPromise = this.raceExecution({
        currentAction,
        targetActionId,
        input,
        actionCtx,
        controller,
        finalizer,
        runId,
        context,
      });

      const cancelFn = (reason?: string): boolean => {
        if (finalizer.finalized || controller.signal.aborted) {
          return false;
        }
        if (context.signal && onAbort) {
          context.signal.removeEventListener("abort", onAbort);
          finalizer.onAbort = undefined;
        }
        controller.abort(new Error(reason || "Action execution was cancelled"));
        return true;
      };

      const ticket: ExecutionTicket & ExecutionHandle = {
        runId,
        status: "running",
        result: executionPromise,
        cancel: cancelFn,
      };

      const activeItem: ActiveRun = {
        runId,
        controller,
        status: "running",
        startedAt: (effectiveClock?.now() ?? this.clock.now()).toISOString(),
        signal: context.signal,
        onAbort,
        ticket,
      };

      this.activeRunRegistry.register(activeItem);
      releaseSlot();
      bridge.emitEvent({ type: "status", status: "running" });

      // 会话收尾结果：在 then 与 catch 中先于 finally 确定，finally 按顺序结算会话再释放进程归属
      let sessionOutcome: SessionRunOutcome | undefined;

      executionPromise
        .then((result) => {
          sessionOutcome = sessionOutcomeOf(result);
          const finalStatus = resultStatusToRunStatus(
            result.ok,
            result.ok ? undefined : result.error?.code
          );
          activeItem.status = finalStatus;
          bridge.emitEvent({ type: "status", status: finalStatus });
          bridge.emitEvent({ type: "finish", result });
        })
        .catch((err: any) => {
          sessionOutcome = "failed";
          activeItem.status = "failed";
          bridge.emitEvent({ type: "status", status: "failed" });
          bridge.emitEvent({
            type: "finish",
            result: {
              ok: false,
              runId,
              error: {
                code: UNHANDLED_EXECUTION_ERROR,
                message: err?.message || String(err),
              },
            },
          });
        })
        .finally(async () => {
          if (activeItem.signal && activeItem.onAbort) {
            activeItem.signal.removeEventListener("abort", activeItem.onAbort);
            activeItem.onAbort = undefined;
          }
          this.activeRunRegistry.remove(runId);
          // 收尾失败只记录诊断，不改写已返回的业务结果
          if (sessionBinding) {
            try {
              await sessionBinding.settle(sessionOutcome ?? "failed");
            } catch (err: any) {
              bridge.emitEvent({
                type: "log",
                level: "error",
                message: `Session settlement failed for run '${runId}': ${err?.message || String(err)}`,
              });
            }
          }
          if (
            actionCtx &&
            (actionCtx as any).process?.runScoped === true &&
            typeof (actionCtx as any).process.dispose === "function"
          ) {
            try {
              // 真实交付结果传给进程归属释放：成功的运行保留已交付租约，其余按失败收尾
              await (actionCtx as any).process.dispose(sessionOutcome === "succeeded" ? "succeeded" : "failed");
            } catch (err: any) {
              bridge.emitEvent({
                type: "log",
                level: "error",
                message: `Process ownership release failed for run '${runId}': ${err?.message || String(err)}`,
              });
            }
          }
        });

      return ticket;
    } finally {
      releaseSlot();
    }
  }

  #createFailedTicket(runId: string, error: RuntimeError): ExecutionTicket & ExecutionHandle {
    return {
      runId,
      status: "failed",
      result: Promise.resolve({ ok: false, runId, error }),
      cancel: () => false,
    };
  }

  /**
   * 校验失败快速票据：落库失败记录、发射 status/finish 事件并返回失败票据。
   *
   * 输入 JSON 校验与输入 Schema 校验两条失败路径的统一模板，行为保持一致。
   */
  private failFastTicket(args: {
    error: RuntimeError;
    persistenceInput: () => InitialRunRecordInput;
    bridge: ExecutionEventBridge;
    runId: string;
  }): ExecutionTicket & ExecutionHandle {
    const { error, persistenceInput, bridge, runId } = args;
    tryCreateRun(
      this.storage,
      buildInitialRunRecord(persistenceInput(), "failed", error)
    );
    bridge.emitEvent({ type: "status", status: "failed" });
    bridge.emitEvent({ type: "finish", result: { ok: false, runId, error } });
    return this.#createFailedTicket(runId, error);
  }

  /**
   * 装配单一 AbortController：外部信号桥接与超时启动。
   *
   * 返回控制器与外部信号的中止监听器（供票据取消函数与活跃登记注销）。
   */
  private assembleExecutionController(
    context: InvocationContext,
    finalizer: RunFinalizer
  ): { controller: AbortController; onAbort: (() => void) | undefined } {
    const controller = new AbortController();
    let onAbort: (() => void) | undefined;
    if (context.signal) {
      if (context.signal.aborted) {
        controller.abort(context.signal.reason);
      } else {
        onAbort = () => controller.abort(context.signal?.reason);
        context.signal.addEventListener("abort", onAbort, { once: true });
        finalizer.signal = context.signal;
        finalizer.onAbort = onAbort;
      }
    }

    if (!controller.signal.aborted) {
      if (context.deadline !== undefined) {
        const remainingMs = Math.max(0, context.deadline - Date.now());
        if (remainingMs <= 0) {
          controller.abort(
            new ActionDockError(
              ACTION_TIMEOUT,
              `Action exceeded timeout of ${context.initialTimeoutMs ?? context.timeoutMs}ms`,
              { timeoutMs: context.initialTimeoutMs ?? context.timeoutMs }
            )
          );
        } else {
          finalizer.startTimeout(controller, remainingMs, context.initialTimeoutMs ?? context.timeoutMs);
        }
      } else if (typeof context.timeoutMs === "number" && context.timeoutMs > 0) {
        finalizer.startTimeout(controller, context.timeoutMs, context.initialTimeoutMs);
      }
    }

    return { controller, onAbort };
  }

  private normalizeContext(
    contextOrOptions?: InvocationContext | RunOptions | Record<string, unknown>
  ): InvocationContext {
    if (contextOrOptions && (contextOrOptions as InvocationContext).package) {
      return contextOrOptions as InvocationContext;
    }
    const opts = (contextOrOptions || {}) as any;
    return {
      runId: opts.runId,
      rootRunId: opts.rootRunId,
      parentRunId: opts.parentRunId,
      callStack: opts.callStack ? [...opts.callStack] : [],
      package: opts.package || this.identity,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
      initialTimeoutMs: opts.initialTimeoutMs,
      deadline: opts.deadline,
      maxCallDepth: opts.maxCallDepth,
      config: opts.config || opts.configOverrides,
      tenantId: opts.tenantId || opts.owner?.tenantId,
      principalId: opts.principalId || opts.ownerId || opts.owner?.principalId,
      hostSessionId: opts.hostSessionId || this.hostSessionId,
      logger: opts.logger,
      progress: opts.progress,
      process: opts.process || this.process,
      owner: opts.owner,
      requestId: opts.requestId,
      origin: snapshotRunOrigin(opts.origin),
      isAccessCurrent: opts.isAccessCurrent,
    };
  }

  private async raceExecution(args: {
    currentAction: ActionDefinition;
    targetActionId: string;
    input: unknown;
    actionCtx: ActionContext;
    controller: AbortController;
    finalizer: RunFinalizer;
    runId: string;
    context: InvocationContext;
  }): Promise<ExecutionResult> {
    const { currentAction, targetActionId, input, actionCtx, controller, finalizer, runId, context } = args;

    const sideEffects = (
      this.projectConfig?.actions?.[targetActionId]?.annotations?.[SIDE_EFFECTS_ANNOTATION] ??
      currentAction.annotations?.[SIDE_EFFECTS_ANNOTATION]
    ) === true;
    let sideEffectsStarted = false;
    const abortPromise = new Promise<never>((_, reject) => {
      const rejectWithReason = () => {
        const trackedRun = sideEffectRuns.get(actionCtx);
        if (trackedRun) {
          sideEffectsStarted = !trackedRun.workerStart || stopPendingWorkerRun(trackedRun.workerStart);
        }
        reject(controller.signal.reason || new Error("Action execution was cancelled"));
      };
      if (controller.signal.aborted) {
        rejectWithReason();
      } else {
        controller.signal.addEventListener("abort", rejectWithReason, { once: true });
        finalizer.raceListenerRemovers.push(() => {
          controller.signal.removeEventListener("abort", rejectWithReason);
        });
      }
    });

    try {
      const rawOutput = await Promise.race([
        Promise.resolve().then(() => {
          controller.signal.throwIfAborted();
          if (sideEffects) sideEffectRuns.set(actionCtx, {});
          return currentAction.run(input, actionCtx);
        }),
        abortPromise,
      ]);

      const outputCheck = validateJsonValue(rawOutput);
      if (!outputCheck.valid) {
        const error: RuntimeError = {
          code: OUTPUT_NOT_JSON,
          message: `Output validation failed for action '${targetActionId}': ${outputCheck.reason}`,
        };
        finalizer.finalize("failed", undefined, error);
        return { ok: false, runId, error };
      }

      const outputSchemaError = checkActionOutputSchema(currentAction, targetActionId, rawOutput, this.projectConfig);
      if (outputSchemaError) {
        finalizer.finalize("failed", undefined, outputSchemaError);
        return { ok: false, runId, error: outputSchemaError };
      }

      finalizer.finalize("success", rawOutput);
      if (finalizer.persistError) {
        return { ok: false, runId, error: finalizer.persistError };
      }
      return {
        ok: true,
        runId,
        data: rawOutput as JsonValue,
      };
    } catch (err: any) {
      return this.classifyExecutionError(err, runId, context, controller, finalizer, sideEffectsStarted);
    } finally {
      if (sideEffects) sideEffectRuns.delete(actionCtx);
    }
  }

  private classifyExecutionError(
    err: any,
    runId: string,
    context: InvocationContext,
    controller: AbortController,
    finalizer: RunFinalizer,
    sideEffectsStarted: boolean
  ): ExecutionResult {
    const reason = controller.signal.reason;
    const timeoutBudget = context.initialTimeoutMs ?? context.timeoutMs;
    if (finalizer.isTimeout || (controller.signal.aborted && isActionTimeoutReason(reason))) {
      if (sideEffectsStarted) {
        const failure = err?.code === SERVICE_RESULT_UNKNOWN ? err : sideEffectInterruptedError("timed out");
        const error: RuntimeError = {
          code: SERVICE_RESULT_UNKNOWN,
          message: failure.message,
          ...(failure.details !== undefined ? { details: failure.details } : {}),
        };
        finalizer.finalize("failed", undefined, error);
        return { ok: false, runId, error: finalizer.persistError || error };
      }
      const error: RuntimeError = {
        code: ACTION_TIMEOUT,
        message: !finalizer.isTimeout && reason instanceof Error
          ? reason.message
          : `Action exceeded timeout of ${timeoutBudget}ms`,
      };
      finalizer.finalize("timed_out", undefined, error);
      return { ok: false, runId, error: finalizer.persistError || error };
    }

    if (controller.signal.aborted) {
      const reasonMsg =
        reason instanceof Error
          ? reason.message
          : typeof reason === "string"
          ? reason
          : undefined;
      const error: RuntimeError = {
        code: ACTION_CANCELLED,
        message: "Action execution was cancelled",
        details: reasonMsg ? { reason: reasonMsg } : undefined,
      };
      finalizer.finalize("cancelled", undefined, error);
      return { ok: false, runId, error: finalizer.persistError || error };
    }

    const error: RuntimeError = {
      code: err?.code || ACTION_FAILED,
      message: err?.message || String(err),
      details: err?.details,
    };
    finalizer.finalize("failed", undefined, error);
    return {
      ok: false,
      runId,
      error: finalizer.persistError || error,
    };
  }

  private async invokeChildAction(args: {
    controller: AbortController;
    rootRunId: string;
    childAction: ActionRef | string;
    childInput: unknown;
    parentRunId: string;
    currentActionId: string;
    currentAction: ActionDefinition;
    callStack: string[];
    context: InvocationContext;
    effectiveProcess: ProcessAPI | undefined;
    effectiveOwner: ProcessOwner;
    logger?: Logger;
    options?: ActionInvokeOptions;
  }): Promise<unknown> {
    const {
      controller,
      rootRunId,
      childAction,
      childInput,
      parentRunId,
      currentActionId,
      currentAction,
      callStack,
      context,
      effectiveProcess,
      effectiveOwner,
      logger,
      options,
    } = args;

    const invoker = this.actionInvoker;
    if (!invoker) {
      throw new ActionDockError(
        INVOCATION_UNSUPPORTED,
        "Nested action invocation requires a Host ActionInvoker"
      );
    }

    const childRunId = crypto.randomUUID();
    const invocationContext: InvocationContext = {
      runId: childRunId,
      rootRunId,
      parentRunId,
      caller: {
        packageId: this.packageId,
        actionId: currentActionId,
        runId: parentRunId,
        declaredUses:
          (currentAction as any)?.uses ||
          this.projectConfig?.actions?.[currentActionId]?.uses,
      },
      callStack: [...callStack],
      package: this.identity,
      signal: controller.signal,
      timeoutMs: context.timeoutMs,
      initialTimeoutMs: context.initialTimeoutMs,
      deadline: context.deadline,
      maxCallDepth: context.maxCallDepth,
      config: context.config,
      requestId: context.requestId,
      tenantId: effectiveOwner.tenantId,
      principalId: effectiveOwner.principalId,
      hostSessionId: context.hostSessionId || this.hostSessionId,
      logger: logger ?? context.logger,
      progress: context.progress,
      process: effectiveProcess,
      owner: effectiveOwner,
      origin: context.origin,
      // 会话授权工厂不继承：子调用不凭隐式回退获得操作当前会话的能力
    };
    return await invoker(childAction, childInput, invocationContext, options);
  }

  private checkIdempotencyGate(
    input: JsonValue,
    context: InvocationContext,
    actionRef: string,
    effectiveClock?: Clock
  ): { ticket?: ExecutionTicket & ExecutionHandle; designatedRunId?: string } {
    // 幂等去重仅适用于顶层根调用；嵌套子调用携带根 requestId 仅用于跨链路关联（如外部 MCP 反向请求桥接），
    // 禁止对同一次根调用内多次发起的子调用误触发 IDEMPOTENCY_CONFLICT 或错误复用前次子调用结果。
    if (!context.requestId || context.caller) {
      return {};
    }

    const digestPayload = {
      input,
      config: context.config,
      timeoutMs: context.initialTimeoutMs ?? context.timeoutMs,
      // 会话调用把已授权会话的摘要指纹纳入幂等身份：同一 requestId 换会话不得复用原运行
      ...(context.session ? { session: context.session.fingerprint } : {}),
    };
    const inputDigest = computeDigest(digestPayload);
    const provisionalRunId = context.runId || crypto.randomUUID();

    if (!this.storage.checkAndRecordIdempotency) {
      return {};
    }

    const idemp = this.storage.checkAndRecordIdempotency({
      ownerId: managedIdempotencyOwner(context.origin, this.ownerId),
      actionRef,
      requestId: context.requestId,
      inputDigest,
      runId: provisionalRunId,
      createdAt: (effectiveClock?.now() ?? this.clock.now()).toISOString(),
    });

    if (idemp.outcome === "conflict") {
      throw new ActionDockError(
        IDEMPOTENCY_CONFLICT,
        `Idempotency conflict for requestId '${context.requestId}': input parameters digest mismatch`,
        {
          requestId: context.requestId,
          actionRef,
          expectedDigest: idemp.existingDigest,
          actualDigest: inputDigest,
        }
      );
    }

    if (idemp.outcome === "duplicate") {
      const existingRunId = idemp.runId;
      const active = this.activeRunRegistry.get(existingRunId);
      if (active) {
        return {
          ticket: active.ticket,
        };
      }
      const record = this.storage.getRun(existingRunId);
      if (record) {
        const execRes: ExecutionResult =
          record.status === "success"
            ? { ok: true, runId: existingRunId, data: record.output ?? null }
            : {
                ok: false,
                runId: existingRunId,
                error: record.error || {
                  code: EXECUTION_FAILED,
                  message: `Run terminated with status '${record.status}'`,
                },
              };
        return {
          ticket: {
            runId: existingRunId,
            status: record.status,
            result: Promise.resolve(execRes),
            cancel: () => false,
          },
        };
      }
    }

    return { designatedRunId: provisionalRunId };
  }

  private async resolveExecutionTarget(
    targetPackageId: string,
    targetActionId: string
  ): Promise<{ action?: ActionDefinition; resolveError?: RuntimeError }> {
    if (targetPackageId && targetPackageId !== this.packageId) {
      const resolveError: RuntimeError = {
        code: ACTION_NOT_FOUND,
        message: `Package '${this.packageId}' cannot execute action for external package '${targetPackageId}'`,
        details: {
          reason: `Cross-package action '${targetPackageId}/${targetActionId}' cannot be resolved by ActionRunner of package '${this.packageId}'`,
        },
      };
      return { action: undefined, resolveError };
    }

    let action: ActionDefinition | undefined =
      this.registry.getAction(targetActionId) ||
      this.registry.getAction(`${targetPackageId}/${targetActionId}`);

    if (action) {
      return { action };
    }

    if (this.actionResolver) {
      try {
        const customResolved = await this.actionResolver(targetActionId);
        if (customResolved) {
          this.registry.registerAction(targetActionId, customResolved);
          if (this.packageId) {
            this.registry.registerAction(`${this.packageId}/${targetActionId}`, customResolved);
          }
          return { action: customResolved };
        }
      } catch (err: any) {
        if (err instanceof ActionDockError) {
          return {
            action: undefined,
            resolveError: {
              code: err.code,
              message: err.message,
              ...(err.details !== undefined ? { details: err.details } : {}),
              ...(err.hint !== undefined ? { hint: err.hint } : {}),
            },
          };
        }
        return {
          action: undefined,
          resolveError: {
            code: ACTION_NOT_FOUND,
            message: `Action '${targetActionId}' not found in package '${targetPackageId}'`,
            details: { reason: err.message },
          },
        };
      }
    }

    return this.resolveFromProjectDisk(targetPackageId, targetActionId);
  }

  /**
   * 阶段函数：工程磁盘兑底加载。
   *
   * 首跳未命中 registry 与注入解析器时，委托注入的工程装载器
   * （LocalActionLoader 端口）完成工程配置与 Action 源文件加载；
   * 命中后回填 registry 缓存。执行引擎不内嵌包装载细节。
   */
  private async resolveFromProjectDisk(
    targetPackageId: string,
    targetActionId: string
  ): Promise<{ action?: ActionDefinition; resolveError?: RuntimeError }> {
    const loaded = await this.localActionLoader(targetPackageId, targetActionId);
    if (loaded.action) {
      this.registry.registerAction(targetActionId, loaded.action);
    }
    return loaded;
  }

  private failTicketForMissingAction(args: {
    target: { action?: ActionDefinition; resolveError?: RuntimeError };
    input: unknown;
    context: InvocationContext;
    targetPackageId: string;
    targetActionId: string;
    designatedRunId?: string;
    effectiveClock?: Clock;
  }): ExecutionTicket & ExecutionHandle {
    const { target, input, context, targetPackageId, targetActionId, designatedRunId, effectiveClock } = args;
    const runId = designatedRunId || context.runId || crypto.randomUUID();
    const now = (effectiveClock?.now() ?? this.clock.now()).toISOString();
    const error: RuntimeError = target.resolveError || {
      code: ACTION_NOT_FOUND,
      message: `Action '${targetActionId}' not found in package '${targetPackageId}'`,
    };
    const rootRunId = context.rootRunId || context.parentRunId || runId;
    const origin = snapshotRunOrigin(context.origin);
    createRunOrThrow(this.storage, {
      id: runId,
      ...(origin !== undefined ? { origin } : {}),
      rootRunId,
      parentRunId: context.parentRunId,
      packageId: targetPackageId,
      packageInstanceId: context.package?.instanceId || this.packageInstanceId,
      actionId: targetActionId,
      generationId: context.package?.generation || this.generationId,
      ownerId: this.ownerId,
      hostSessionId: context.hostSessionId || this.hostSessionId,
      hostPid: this.hostPid,
      status: "failed",
      input: input as JsonValue,
      error,
      startedAt: now,
      finishedAt: now,
    });

    const result: ExecutionResult = { ok: false, runId, error };
    this.eventSink.emit({ runId, rootRunId, sequence: 0, timestamp: now, type: "status", status: "failed" });
    this.eventSink.emit({ runId, rootRunId, sequence: 1, timestamp: now, type: "finish", result });
    return this.#createFailedTicket(runId, error);
  }

  private buildPersistenceInput(args: {
    runId: string;
    rootRunId: string;
    context: InvocationContext;
    targetPackageId: string;
    targetActionId: string;
    input: unknown;
    effectiveClock?: Clock;
  }): InitialRunRecordInput {
    const { runId, rootRunId, context, targetPackageId, targetActionId, input, effectiveClock } = args;
    const startedAt =
      effectiveClock?.now().toISOString() ||
      (typeof (this.storage as any).clock?.now === "function"
        ? (this.storage as any).clock.now().toISOString()
        : this.clock.now().toISOString());

    return {
      runId,
      rootRunId,
      parentRunId: context.parentRunId,
      origin: context.origin,
      ownerId: context.principalId || context.tenantId || this.ownerId,
      hostSessionId: context.hostSessionId || this.hostSessionId,
      hostPid: this.hostPid,
      packageInstanceId: context.package?.instanceId || this.packageInstanceId,
      generationId: context.package?.generation || this.generationId,
      targetPackageId,
      targetActionId,
      startedAt,
      input,
      runnerPackageId: this.packageId,
      runnerPackageInstanceId: this.packageInstanceId,
      runnerGenerationId: this.generationId,
      runnerHostSessionId: this.hostSessionId,
    };
  }

  public async get(runId: string): Promise<RunRecord | undefined> {
    return this.storage.getRun(runId) ?? undefined;
  }

  public async cancel(runId: string, reason?: string): Promise<CancelResult> {
    const active = this.activeRunRegistry.get(runId);
    if (!active) {
      const record = await this.get(runId);
      if (record) {
        return { outcome: "already_terminal", runId, status: record.status };
      }
      return { outcome: "not_found", runId };
    }

    if (active.signal && active.onAbort) {
      active.signal.removeEventListener("abort", active.onAbort);
      active.onAbort = undefined;
    }
    active.controller.abort(new Error(reason || "Execution cancelled"));
    return { outcome: "requested", runId };
  }

  public events(
    runId: string,
    options: { after?: number | string; signal?: AbortSignal; maxQueueSize?: number } = {}
  ): AsyncIterable<ExecutionEvent> {
    return this.eventSink.subscribe(runId, options);
  }

  public async close(options: { graceMs?: number; drain?: boolean } = {}): Promise<void> {
    this.isClosing = true;
    const graceMs = options.graceMs ?? 5000;
    const activeSnapshot = options.drain
      ? this.activeRunRegistry.beginDrain()
      : this.activeRunRegistry.beginClose();

    if (activeSnapshot.length > 0) {
      const waitPromise = Promise.all(
        activeSnapshot.map((a) => a.ticket.result?.catch(() => {}))
      );
      // 此处优雅关闭竞速保留原生 setTimeout 与 clearTimeout 的取舍说明：
      // Clock 接口仅提供 sleep 异步等待能力，未提供注销或取消计划中休眠的句柄；
      // 若直接使用 clock.sleep 与 waitPromise 竞速，在任务提早完成时未触发的休眠 Promise 将在后台悬挂直至超时；
      // 保留原生定时器并在 finally 中即时清理，可确保优雅关闭在任何分支下均不产生定时器泄漏；
      // 且此处仅为服务终结阶段的兜底防护，对确定性测试执行链路无负面干扰。
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise((resolve) => {
        timeoutTimer = setTimeout(resolve, graceMs);
        timeoutTimer.unref?.();
      });
      try {
        await Promise.race([waitPromise, timeoutPromise]);
      } finally {
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer);
        }
      }
    }

    if (options.drain) {
      // 排水宽限结束或全部在途任务已结算后，停止心跳并中止任何超时残留任务
      const remaining = this.activeRunRegistry.beginClose();
      if (remaining.length > 0) {
        await Promise.allSettled(remaining.map((a) => a.ticket.result));
      }
    }

    this.activeRunRegistry.clear();
  }
}
