import { randomUUID } from "node:crypto";
import {
  validateActionInputValue,
  mapInputValidationFailure,
  ensureProjectDependencies,
  createLocalPackagePreparer,
  loadManifest,
  ensureNoPendingTransactions,
  isAutoInstallAllowed,
} from "@actiondock/core/project";
import type { ResolvedTarget } from "@actiondock/core/profile";
import {
  discoverReusableServer,
  LOCAL_SHARED_SERVER_NAME,
  parseSessionId,
  readSessionLeaseCapability,
  type InvocationControl,
  type SharedExecutionTarget,
} from "@actiondock/core/server";
import { parseActionRef } from "@actiondock/core/graph";
import {
  isUpstreamMcpPassthroughPayload,
  isUpstreamPackageId,
  SERVICE_RESULT_UNKNOWN,
  UPSTREAM_NOT_FOUND,
  type ErrorCode,
  type UpstreamCallToolOptions,
  type UpstreamCallToolResult,
  type UpstreamListToolsOptions,
  type UpstreamListToolsResult,
  type UpstreamMcpConnector,
} from "@actiondock/core/upstream";
import {
  ACTION_CANCELLED,
  ACTION_NOT_FOUND,
  ACTION_TIMEOUT,
  ActionDockError,
  PROTOCOL_UNSUPPORTED,
  NOT_FOUND,
  connectActionDock,
  findProjectRoot,
  renderExecutionFailure,
  resolveExecutionHint,
  type ActionDockService,
  type LocalPackagePreparer,
} from "@actiondock/core";
import type { ExecutionResult, JsonValue } from "@actiondock/sdk";
import { Command } from "commander";
import { ArgumentError, ExecutionError, SigintError, packageNotFoundError } from "../errors";
import { createDeadline, toControlPhaseTimeout, type CommandDeadline } from "./runs/shared";
import { resolveLocalExecutionDecision } from "../services/execution-routing";
import {
  assertSessionRoleCompatible,
  assertSharedExecutionCapability,
  resolveSharedPackageIdentity,
  toSharedExecutionTarget,
  type SharedPackageIdentity,
} from "../services/shared-run";
import type { SharedServerConnection } from "../services/shared-server";
import {
  extractTextFieldPayload,
  resolveActionDefaultTextField,
  writeStderr,
  writeStdout,
} from "../renderer";
import type { CliContext } from "../types";
import {
  applyTargetOptions,
  assertSharedCredentialOptions,
  assertSharedTargetOptions,
  getEffectiveOptions,
  resolveInput,
  resolveLocalPackageRoot,
  resolveSharedTargetFromOptions,
  resolveTargetFromOptions,
  resolveTimeoutMs,
  resolveUpstreamPackageEntry,
  parseConfigOverrideAssignment,
  toResolvedSharedTarget,
  withService,
  type ResolvedSharedTarget,
} from "../utils";

type ExecutionFailure = Extract<ExecutionResult, { ok: false }>;
type RemoteRunTarget = Omit<ResolvedTarget, "type">;

/**
 * 运行追踪目标：远端目标沿用 Profile 或地址拼装反查命令；
 * 共享实例只用 `--shared` 与请求标识，不把动态地址或令牌写进可复制命令。
 */
type RunTracking =
  | { kind: "remote"; target: RemoteRunTarget }
  | { kind: "shared"; name: string; instanceId: string; packageId: string };

function quoteShellArgument(value: string): string {
  return /^[A-Za-z0-9_./:@%+=-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\"'\"'")}'`;
}

/** 以中止错误包装取消原因，不改动共享的 reason 实例（宿主仍按原 reason 结算）。 */
function toAbortError(reason: unknown): Error {
  const error = new Error(reason instanceof Error ? reason.message : "Aborted");
  error.name = "AbortError";
  (error as Error & { cause?: unknown }).cause = reason;
  return error;
}

/** 让不接收取消信号的查询受命令截止时间约束：到期前未完成即按中止拒绝。 */
async function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) {
    return await promise;
  }
  if (signal.aborted) {
    throw toAbortError(signal.reason);
  }
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(toAbortError(signal.reason));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function withRunTracking(
  result: ExecutionFailure,
  requestId: string,
  tracking: RunTracking
): ExecutionFailure {
  const { error } = result;
  const rawDetails = error.details;
  const targetDetails = tracking.kind === "shared"
    ? { target: { name: tracking.name, instanceId: tracking.instanceId, packageId: tracking.packageId } }
    : {};
  const details = rawDetails && typeof rawDetails === "object" && !Array.isArray(rawDetails)
    ? { ...rawDetails, ...targetDetails, requestId }
    : { ...(rawDetails === undefined ? {} : { remoteDetails: rawDetails }), ...targetDetails, requestId };
  if (error.code !== SERVICE_RESULT_UNKNOWN) {
    return { ...result, error: { ...error, details } };
  }

  let watch: string;
  let auth = "";
  let where: string;
  if (tracking.kind === "shared") {
    watch = `ad runs watch --shared --request-id ${quoteShellArgument(requestId)}`;
    where = "shared instance";
  } else {
    const target = tracking.target;
    let targetArgs: string;
    if (target.profileName) {
      targetArgs = `--profile ${quoteShellArgument(target.profileName)}`;
    } else {
      const url = new URL(target.serverUrl!);
      url.search = url.hash = url.username = url.password = "";
      targetArgs = `--server ${quoteShellArgument(url.href)}`;
    }
    const transportArgs = [target.insecure && "--insecure", target.allowInsecureHttp && "--allow-insecure-http"]
      .filter(Boolean).join(" ");
    watch = ["ad runs watch", targetArgs, transportArgs, `--request-id ${quoteShellArgument(requestId)}`]
      .filter(Boolean).join(" ");
    auth = target.token ? " Use the same authentication settings." : "";
    where = "target";
  }
  const hint = `Tip: Check the run on the same ${where} with \`${watch}\`.${auth} Do not retry while the result is unknown.`;
  return { ...result, error: { code: error.code, message: error.message, details: { ...details, hint } } };
}

/**
 * 构造前景 `ad run` 专用的智能外部 MCP 连接器：
 * - 严禁拉起任何后台守护进程（严格遵守前台命令零残留原则）；
 * - 若本机 `local-shared` 已在线且验活通过，顺路经 `connectActionDock` 复用其热连接池；
 * - 否则在当前进程内懒加载 `DefaultUpstreamMcpConnector` 直连执行，并在命令退出时干净关闭。
 */
function createSmartRunUpstreamConnector(options: {
  customHome?: string;
  allowSharedReuse: boolean;
}): UpstreamMcpConnector {
  let inProcessConnector: UpstreamMcpConnector | undefined;

  const getInProcessConnector = async (): Promise<UpstreamMcpConnector> => {
    if (!inProcessConnector) {
      const { DefaultUpstreamMcpConnector } = await import("@actiondock/mcp");
      inProcessConnector = new DefaultUpstreamMcpConnector({
        customHome: options.customHome,
      });
    }
    return inProcessConnector;
  };

  return {
    async listTools(opts: UpstreamListToolsOptions): Promise<UpstreamListToolsResult> {
      const conn = await getInProcessConnector();
      return await conn.listTools(opts);
    },

    async callTool(opts: UpstreamCallToolOptions): Promise<UpstreamCallToolResult> {
      if (options.allowSharedReuse) {
        const shared = await discoverReusableServer(LOCAL_SHARED_SERVER_NAME, {
          customHome: options.customHome,
        });
        if (shared.alive) {
          const target = { serverUrl: shared.record.url, token: shared.record.token };
          const requestId = opts.requestId ?? randomUUID();
          const remote = await connectActionDock(target);
          try {
            const res = await remote.execution.run(
              `${opts.packageId}/${opts.actionId}`,
              opts.arguments ?? {},
              {
                signal: opts.signal,
                timeoutMs: opts.timeoutMs,
                requestId,
              }
            );
            if (!res.ok) {
              const { error } = withRunTracking(res, requestId, { kind: "remote", target });
              throw new ActionDockError(error.code as ErrorCode, error.message, error.details);
            }
            if (isUpstreamMcpPassthroughPayload(res.data)) {
              return { content: res.data.content };
            }
            return { structuredContent: res.data };
          } finally {
            await remote.close();
          }
        }
      }

      const conn = await getInProcessConnector();
      return await conn.callTool(opts);
    },

    async evict(upstreamName: string): Promise<void> {
      await inProcessConnector?.evict?.(upstreamName);
    },

    async close(): Promise<void> {
      if (inProcessConnector) {
        const toClose = inProcessConnector;
        inProcessConnector = undefined;
        await toClose.close();
      }
    },
  };
}

function resolveTargetPackageIdFromRef(ref: string): string | undefined {
  try {
    return parseActionRef(ref).packageId;
  } catch {
    return undefined;
  }
}

export interface RawExecutionRenderOptions {
  textField?: string;
}

/**
 * 以原始纯文本形式渲染 Action 执行终态结果（默认纯文本模式）。
 *
 * 设计契约：
 * - 通用纯文本透传：标量直接输出，结构化对象按标准规范呈现，杜绝私有业务字段嗅探。
 * - 显式或声明式正文输出：指定 textField 时仅输出该自有字符串字段至 stdout，剩余字段以 JSON 对象形式输出至 stderr。
 * - 标准输出仅承载业务有效载荷，保持原生排版与真实换行，供用户调阅或下游管道消费。
 */
export function renderRawExecutionResult(
  targetRef: string,
  result: ExecutionResult,
  context?: CliContext,
  options?: RawExecutionRenderOptions
): void {
  if (result.ok) {
    if (options?.textField !== undefined) {
      const { text, metadata } = extractTextFieldPayload(result.data, options.textField);
      writeStdout(text, context);
      if (metadata) {
        writeStderr(JSON.stringify(metadata, null, 2), context);
      }
      return;
    }

    const data: any = result.data;
    let rawText: string;

    if (typeof data === "string") {
      rawText = data;
    } else if (data !== null && typeof data === "object") {
      rawText = JSON.stringify(data, null, 2);
    } else if (data !== undefined) {
      rawText = String(data);
    } else {
      rawText = "";
    }

    writeStdout(rawText, context);
  } else {
    renderExecutionFailure(targetRef, result, (msg) => writeStderr(msg, context));
    if (context) {
      context.exitCode = 1;
    }
    if (!context?.control) {
      process.exitCode = 1;
    }
  }
}

/**
 * 阶段函数：装配执行输入与临时配置覆盖。
 *
 * 单一职责：解析输入（含扁平参数与 stdin 绑定）、校验 JSON 合法性、
 * 解析超时时长与 `-c` 配置覆盖赋值，不涉及目标拓扑与本地环境准备。
 */
async function prepareRunInput(
  id: string,
  options: any,
  context: CliContext | undefined,
  flatArgs: string[] | undefined,
  effectiveSignal: AbortSignal | undefined
): Promise<{ input: JsonValue; timeoutMs: number | undefined; configOverrides: Record<string, JsonValue> }> {
  const effectiveFlatArgs = flatArgs ?? options.flatArgs;
  const input = await resolveInput({
    input: options.input,
    inputFile: options.inputFile,
    flatArgs: effectiveFlatArgs && effectiveFlatArgs.length > 0 ? effectiveFlatArgs : undefined,
    stdinField: options.stdinField,
    stdin: context?.stdin,
    signal: effectiveSignal,
  });

  const check = validateActionInputValue(input);
  if (!check.valid) {
    throw mapInputValidationFailure("cli-pre-target", check);
  }

  const timeoutMs = resolveTimeoutMs(options.timeout);

  const configOverrides: Record<string, JsonValue> = {};
  if (options.config) {
    const list = Array.isArray(options.config) ? options.config : [options.config];
    for (const item of list) {
      const { key, value } = parseConfigOverrideAssignment(item);
      Object.defineProperty(configOverrides, key, { value: value as JsonValue, enumerable: true, writable: true, configurable: true });
    }
  }

  return { input: input as JsonValue, timeoutMs, configOverrides };
}

/**
 * 阶段函数：本地执行分支的目标包寻址、依赖准备与事务恢复。
 *
 * 单一职责：解析本地包根、待定事务恢复、依赖就绪检查与本地包准备器构造；
 * 超时定时器与外部取消信号的合并装配也收敛于此（仅本地分支需要本地超时守护）。
 */
async function resolveLocalExecutionScope(args: {
  options: any;
  context: CliContext | undefined;
  effectiveSignal: AbortSignal | undefined;
  effectiveControl: InvocationControl | undefined;
  timeoutMs: number | undefined;
  allowInstall: boolean;
}): Promise<{
  targetPackageRoot: string | undefined;
  prepareLocalPackage: LocalPackagePreparer | undefined;
  timer: NodeJS.Timeout | undefined;
  executionSignal: AbortSignal | undefined;
}> {
  const { options, context, effectiveSignal, effectiveControl, timeoutMs, allowInstall } = args;

  let timer: NodeJS.Timeout | undefined;
  let timeoutController: AbortController | undefined;

  if (timeoutMs !== undefined) {
    timeoutController = new AbortController();
    const timeoutReason = new ActionDockError(
      ACTION_TIMEOUT,
      `Action execution timed out after ${timeoutMs}ms.`
    );
    timer = setTimeout(() => {
      timeoutController?.abort(timeoutReason);
    }, timeoutMs);
    timer.unref?.();
  }

  const signals: AbortSignal[] = [];
  if (effectiveSignal) signals.push(effectiveSignal);
  if (timeoutController) signals.push(timeoutController.signal);
  const executionSignal = signals.length > 1
    ? AbortSignal.any(signals)
    : signals.length === 1
      ? signals[0]
      : undefined;

  let targetPackageRoot: string | undefined;
  let prepareLocalPackage: LocalPackagePreparer | undefined;

  try {
    const resolvedRoot = resolveLocalPackageRoot(options.package, context?.customHome);
    const upstreamEntry =
      options.package && !resolvedRoot
        ? resolveUpstreamPackageEntry(options.package, context?.customHome)
        : undefined;
    if (options.package && !resolvedRoot && !upstreamEntry) {
      if (isUpstreamPackageId(options.package)) {
        throw new ActionDockError(
          UPSTREAM_NOT_FOUND,
          `Upstream MCP package '${options.package}' is not registered`,
          { packageId: options.package }
        );
      }
      throw packageNotFoundError(options.package);
    }
    targetPackageRoot = resolvedRoot || undefined;

    const currentRoot = targetPackageRoot || findProjectRoot() || undefined;
    if (currentRoot) {
      // 待定事务检查与恢复统一入口：禁装时抛 PROJECT_RECOVERY_REQUIRED，否则执行恢复
      await ensureNoPendingTransactions(currentRoot, {
        allowInstall,
        frozenInstall: true,
        signal: executionSignal,
      });

      const manifest = loadManifest(currentRoot);
      const hasActionDependencies = Object.keys(manifest?.dependencies ?? {}).length > 0;
      if (hasActionDependencies) {
        await ensureProjectDependencies(currentRoot, {
          install: allowInstall,
          signal: executionSignal,
          onProgress: (msg) => writeStderr(msg, context),
        });
      }
    }

    prepareLocalPackage = createLocalPackagePreparer({
      install: allowInstall,
      onProgress: (msg) => writeStderr(msg, context),
    });

    if (timeoutController?.signal.aborted) {
      throw timeoutController.signal.reason;
    }
  } catch (err: any) {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    const isSigint =
      effectiveControl?.cancellationSource === "sigint" ||
      err?.code === "SIGINT_INTERRUPTED" ||
      err instanceof SigintError;
    if (isSigint) {
      throw new SigintError();
    }
    const signalReason = executionSignal?.reason;
    if (
      (signalReason as any)?.code === ACTION_TIMEOUT ||
      (signalReason as any)?.details?.code === ACTION_TIMEOUT
    ) {
      throw signalReason;
    }
    throw err;
  }

  return { targetPackageRoot, prepareLocalPackage, timer, executionSignal };
}

/**
 * 统一执行 Action 核心逻辑（使用 ActionDockService 服务端口）。
 *
 * @param id 目标 Action 标识
 * @param options 执行选项（由 Command 统一构造）
 */
/**
 * 阶段函数：选项互斥校验。
 *
 * 单一职责：--text-field / --stdin-field 选项校验，不涉及输入解析、
 * 目标拓扑与环境准备。
 */
function validateRunOptions(id: string, options: any, context?: CliContext): void {
  if (!id) {
    throw new ArgumentError("Action ID is required for run");
  }

  // 显式 --shared 与其他目标、传输与数据目录选项互斥，失败时尚未占用任何资源
  assertSharedTargetOptions(options, context);

  // 会话引用在解析目标与冷启动之前校验；非法值不触发任何控制流程，也不在诊断中回显
  if (options.session !== undefined) {
    parseSessionId(options.session);
  }

  if (options.textField !== undefined) {
    if (typeof options.textField !== "string" || options.textField.trim() === "") {
      throw new ArgumentError("The --text-field option requires a non-empty field name.");
    }
    if (options.json) {
      throw new ArgumentError("Cannot specify both --text-field and --json.");
    }
    if (options.async) {
      throw new ArgumentError("Cannot specify both --text-field and --async.");
    }
  }

  // --stdin-field 与 --text-field 分属输入绑定与输出选择，可同时使用；
  // 与完整 JSON 输入来源的互斥由共享 resolver 统一裁决（INPUT_CONFLICT）
  if (options.stdinField !== undefined) {
    if (typeof options.stdinField !== "string") {
      throw new ArgumentError("The --stdin-field option requires a field name.");
    }
  }
}

/**
 * 阶段函数：目标拓扑解析与目标引用拼装。
 *
 * 单一职责：解析目标拓扑并按 --package 拼装目标引用，不涉及输入与环境准备。
 * 显式 --shared 不读取默认 Profile 与目标地址环境变量；本地 --async 的拒绝
 * 延后到清单策略路由之后（required 动作可隐式进入共享实例）。
 */
function resolveExecutionTargetRef(
  id: string,
  options: any,
  context?: CliContext
): { resolvedTopologyType: "local" | "remote" | "shared"; targetRef: string } {
  // 显式 --shared 不读取默认 Profile 与目标地址环境变量；--async 的本地拒绝延后到策略路由之后
  const resolvedTopology = options.shared
    ? ({ type: "local" } as ResolvedTarget)
    : resolveTargetFromOptions(options, context);

  let targetRef = id;
  if (options.package && !id.includes("/")) {
    targetRef = `${options.package}/${id}`;
  }

  return { resolvedTopologyType: options.shared ? "shared" : resolvedTopology.type, targetRef };
}

/**
 * 阶段函数：执行结果渲染（异步票据与同步结果的双格式输出）。
 *
 * 单一职责：--async 票据输出（machine/human 双格式）、同步执行的
 * textField 探测回退、双格式结果渲染与失败退出码设置；
 * sigint 归并与超时清理由主链统一包装。
 */
async function renderExecutionOutcome(args: {
  service: ActionDockService;
  targetRef: string;
  input: JsonValue;
  options: any;
  context?: CliContext;
  executionSignal: AbortSignal | undefined;
  timeoutMs: number | undefined;
  configOverrides: Record<string, JsonValue>;
  /** 追踪目标：远端 Profile 或显式共享实例；存在时在派发前固定 requestId */
  tracking?: RunTracking;
  /** 共享执行身份：随业务请求一并提交，由服务端核对来源与目标代次 */
  sharedTarget?: SharedExecutionTarget;
  /** 续用已有会话的引用：随请求顶层传输，由传输层核对租约能力、宿主校验角色与代次 */
  sessionId?: string;
  isSigintCancellation: boolean;
}): Promise<void> {
  const {
    service,
    targetRef,
    input,
    options,
    context,
    executionSignal,
    timeoutMs,
    configOverrides,
    tracking,
    sharedTarget,
    sessionId,
    isSigintCancellation,
  } = args;
  const isMachine = Boolean(options.json);

  const requestId = options.requestId ?? (tracking ? randomUUID() : undefined);
  if (tracking && !requestId?.trim()) {
    throw new ArgumentError("The --request-id option requires a non-empty ID.");
  }
  const runOptions: Parameters<ActionDockService["execution"]["run"]>[2] = {
    signal: executionSignal,
    timeoutMs,
    config: configOverrides,
    requestId,
    ...(sharedTarget ? { sharedTarget } : {}),
    ...(sessionId ? { sessionId } : {}),
  };
  let effectiveTextField: string | undefined = options.textField;
  let result: ExecutionResult;
  if (options.async) {
    const ticket = await service.execution.start(targetRef, input, runOptions);
    if (ticket.status !== "failed" && ticket.runId) {
      if (isMachine) {
        const target = tracking?.kind === "shared"
          ? { name: tracking.name, instanceId: tracking.instanceId, packageId: tracking.packageId }
          : undefined;
        writeStdout(
          JSON.stringify({ ok: true, runId: ticket.runId, status: ticket.status, ...(target ? { target } : {}) }, null, 2),
          context
        );
      } else {
        writeStderr(`[${ticket.status}] runId: ${ticket.runId}`, context);
        writeStdout(ticket.runId, context);
      }
      return;
    }

    const failure = await ticket.result;
    result = failure && !failure.ok ? failure : {
      ok: false,
      runId: "",
      error: {
        code: SERVICE_RESULT_UNKNOWN,
        message: "Remote submission did not return a valid execution ticket",
      },
    };
  } else {
    if (!isMachine && effectiveTextField === undefined) {
      try {
        // 探测默认文本字段也受执行信号约束，挂起的服务不能让 --timeout 失效
        const spec = await raceAbort(service.discovery.describeAction(targetRef), executionSignal);
        effectiveTextField = resolveActionDefaultTextField(spec.annotations);
      } catch (err: any) {
        if (executionSignal?.aborted && tracking?.kind === "shared") {
          // 共享路径的截止时间在探测期间到期：业务请求尚未派发，按控制阶段超时报告
          throw executionSignal.reason;
        }
        if (executionSignal?.aborted) {
          // 本地与远端路径沿用原语义：交由执行入口按已中止的信号返回超时或取消结果
        } else if (err?.code !== ACTION_NOT_FOUND && err?.code !== NOT_FOUND) {
          throw err;
        }
      }
    }
    result = await service.execution.run(targetRef, input, runOptions);
  }

  if (!result.ok) {
    if (isSigintCancellation && (executionSignal?.aborted || result.error.code === ACTION_CANCELLED) &&
        result.error.code !== SERVICE_RESULT_UNKNOWN) {
      throw new SigintError();
    }
    if (tracking && requestId) {
      result = withRunTracking(result, requestId, tracking);
    }
    if (context) {
      context.exitCode = 1;
    }
  } else if (isSigintCancellation && executionSignal?.aborted) {
    throw new SigintError();
  }

  if (isMachine) {
    const hint = result.ok ? undefined : resolveExecutionHint(targetRef, result.error);
    const resultUnknown = !result.ok && !result.runId && result.error.code === SERVICE_RESULT_UNKNOWN;
    const status = options.async ? { status: resultUnknown ? "unknown" : "failed" } : undefined;
    writeStdout(JSON.stringify({ ...result, ...status, ...(hint === undefined ? {} : { hint }) }, null, 2), context);
  } else {
    renderRawExecutionResult(targetRef, result, context, { textField: effectiveTextField });
  }
}

/**
 * 统一执行 Action 核心逻辑（使用 ActionDockService 服务端口）。
 *
 * @param id 目标 Action 标识
 * @param options 执行选项（由 Command 统一构造）
 */
export async function executeAction(
  id: string,
  options: any,
  context?: CliContext,
  flatArgs?: string[],
  control?: InvocationControl
): Promise<void> {
  // 阶段一：选项互斥校验（失败时未占用任何资源）
  validateRunOptions(id, options, context);

  const effectiveControl = control ?? context?.control;
  const effectiveSignal = effectiveControl?.signal;

  const { input, timeoutMs, configOverrides } = await prepareRunInput(
    id,
    options,
    context,
    flatArgs,
    effectiveSignal
  );

  let timer: NodeJS.Timeout | undefined;

  try {
    // 阶段二：目标拓扑解析（本地模式拒绝 --async）与目标引用拼装
    const { resolvedTopologyType, targetRef } = resolveExecutionTargetRef(id, options, context);

    // 显式共享：目标解析、健康检查与来源核对全部先于业务副作用，且只提交一次业务请求
    if (resolvedTopologyType === "shared") {
      const deadline = createDeadline(timeoutMs, effectiveSignal);
      try {
        await executeSharedAction({
          options,
          context,
          targetRef,
          input: input as JsonValue,
          timeoutMs,
          configOverrides,
          effectiveSignal,
          deadline,
          sessionId: options.session,
          isSigintCancellation: effectiveControl?.cancellationSource === "sigint",
        });
      } finally {
        deadline.dispose();
      }
      return;
    }

    // 清单策略路由：按有效 execution 决定本地根调用的宿主，决策先于依赖安装、数据库写入与业务请求
    if (resolvedTopologyType === "local") {
      const deadline = createDeadline(timeoutMs, effectiveSignal);
      let decision: Awaited<ReturnType<typeof resolveLocalExecutionDecision>>;
      let routedToShared = false;
      const routingDetails: Record<string, unknown> = { targetRef };
      try {
        decision = await resolveLocalExecutionDecision({
          targetRef,
          packageOption: options.package,
          customHome: context?.customHome,
          hasCustomDataDir: Boolean(options.dataDir || context?.dataDir),
          signal: deadline.signal,
          deadline: deadline.deadline,
          sessionId: options.session,
          asyncSubmission: Boolean(options.async),
          actionId: targetRef.includes("/") ? targetRef.slice(targetRef.lastIndexOf("/") + 1) : targetRef,
          assertImplicitSharedSelection: () => assertSharedCredentialOptions(options, "implicit"),
          onRoutingContext: (routingContext) => {
            Object.assign(routingDetails, routingContext);
          },
          onNotice: (message) => {
            if (!options.json) {
              writeStderr(message, context);
            }
          },
        });
        routedToShared = decision.kind === "shared";
      } catch (err) {
        throw toControlPhaseTimeout(err, deadline, effectiveSignal, timeoutMs, routingDetails);
      } finally {
        if (!routedToShared) {
          deadline.dispose();
        }
      }
      if (decision.kind === "shared") {
        try {
          await executeSharedAction({
            options,
            context,
            targetRef,
            input: input as JsonValue,
            timeoutMs,
            configOverrides,
            effectiveSignal,
            deadline,
            connection: decision.connection,
            identity: decision.identity,
            sessionId: options.session,
            isSigintCancellation: effectiveControl?.cancellationSource === "sigint",
          });
        } finally {
          deadline.dispose();
        }
        return;
      }
      // 会话只能续用已有实例：前台一次性进程不能承接，也不因此启动实例
      if (options.session !== undefined) {
        throw new ArgumentError(
          "--session requires an existing persistent host, but this call would run in a one-shot local process. Start or select an instance with --shared, --profile, or --server, or use an action that requires one.",
          { phase: "control", targetRef },
          "INVALID_ARGUMENT",
          "Session continuation never starts or upgrades an instance; run the session's open action on the target first."
        );
      }
      // 最终目标为前台一次性进程：异步提交需要显式选择常驻目标
      if (options.async) {
        throw new ExecutionError(
          "Async execution requires a long-running ActionDock server.\nUse --shared, --profile, --server, or start 'ad serve'."
        );
      }
    }

    const allowInstall = isAutoInstallAllowed(options);

    let targetPackageRoot: string | undefined;
    let prepareLocalPackage: LocalPackagePreparer | undefined;
    let executionSignal: AbortSignal | undefined = effectiveSignal;

    // 仅在 local 本地分支执行当前工程依赖准备与包寻址（remote 分支不进行本机包查找与环境准备）
    const targetRefPkgId = resolveTargetPackageIdFromRef(targetRef);
    const isDirectUpstreamCall = Boolean(
      resolvedTopologyType === "local" && targetRefPkgId && isUpstreamPackageId(targetRefPkgId)
    );

    if (resolvedTopologyType === "local") {
      const localScope = await resolveLocalExecutionScope({
        options,
        context,
        effectiveSignal,
        effectiveControl,
        timeoutMs,
        allowInstall,
      });
      targetPackageRoot = localScope.targetPackageRoot;
      prepareLocalPackage = localScope.prepareLocalPackage;
      timer = localScope.timer;
      executionSignal = localScope.executionSignal;
    }

    const allowSharedReuse = !options.dataDir && !context?.dataDir;

    // 前景 ad run 直接调用 mcp.<name>/<action> 时：
    // 若 local-shared 已在线且验活通过，顺路经 connectActionDock 复用其热连接池（绝不拉起后台守护进程）；
    // 否则回落至当前进程内直连执行并在退出时干净关闭连接。
    if (isDirectUpstreamCall && allowSharedReuse) {
      const shared = await discoverReusableServer(LOCAL_SHARED_SERVER_NAME, {
        customHome: context?.customHome,
      });
      if (shared.alive) {
        const remoteTarget = { serverUrl: shared.record.url, token: shared.record.token };
        const remoteService = await connectActionDock(remoteTarget);
        try {
          await renderExecutionOutcome({
            service: remoteService,
            targetRef,
            input: input as JsonValue,
            options,
            context,
            executionSignal,
            timeoutMs,
            configOverrides,
            tracking: { kind: "remote", target: remoteTarget },
            isSigintCancellation: effectiveControl?.cancellationSource === "sigint",
          });
        } finally {
          await remoteService.close();
        }
        return;
      }
    }

    const smartConnector =
      resolvedTopologyType === "local"
        ? createSmartRunUpstreamConnector({
            customHome: context?.customHome,
            allowSharedReuse,
          })
        : undefined;

    // 通过 Service 统一执行，结果渲染收敛至 renderExecutionOutcome
    try {
      await withService(
        options,
        context,
        async (service, resolved) => {
          await renderExecutionOutcome({
            service,
            targetRef,
            input: input as JsonValue,
            options,
            context,
            executionSignal,
            timeoutMs,
            configOverrides,
            tracking: resolved.type === "remote" ? { kind: "remote", target: resolved } : undefined,
            sessionId: resolved.type === "remote" ? options.session : undefined,
            isSigintCancellation: effectiveControl?.cancellationSource === "sigint",
          });
        },
        {
          localRoot: targetPackageRoot || undefined,
          scanLinkedPackages: true,
          ownDataDir: true,
          allowInstall,
          prepareLocalPackage,
          upstreamConnector: smartConnector,
          loadUpstreams: true,
        }
      );
    } finally {
      await smartConnector?.close();
    }
  } catch (err: any) {
    // sigint 取消源、中断链路特征错误码或 SigintError 本身，均统一归并为 SigintError
    // 原 if 中额外的「cancellationSource 为 sigint 且 AbortError/aborted/ACTION_CANCELLED」
    // 子句被首项 cancellationSource === "sigint" 完全蕴含，等价化简后移除
    const isSigint =
      effectiveControl?.cancellationSource === "sigint" ||
      err?.code === "SIGINT_INTERRUPTED" ||
      err instanceof SigintError;
    if (isSigint) {
      throw new SigintError();
    }
    throw err;
  } finally {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  }
}

/** 会话续用要求实例独立发布租约能力（恰为 1），缺失或未知等级在发送前拒绝，不由 sharedExecution 推断。 */
function assertSessionLeaseCapability(shared: ResolvedSharedTarget): void {
  if (readSessionLeaseCapability(shared.shared.health) === 1) {
    return;
  }
  throw new ActionDockError(
    PROTOCOL_UNSUPPORTED,
    `Shared instance '${shared.shared.name}' (${shared.shared.version || "unknown version"}) does not support session leases (capabilities.sessionLeases must be 1). No action was submitted.`,
    { phase: "control", name: shared.shared.name, instanceId: shared.shared.instanceId, reason: "session_leases_unsupported" },
    undefined,
    `Upgrade ActionDock and switch the instance with 'ad serve restart ${shared.shared.name}', or stop it with 'ad serve stop ${shared.shared.name}' and let it start again with the installed CLI and the default data directory.`
  );
}

/**
 * 共享执行：复用或冷启动当前用户环境的 `local-shared`，核对来源身份后提交一次业务请求。
 *
 * - 显式 `--shared` 在此解析实例（ensure），清单策略路由则传入已解析的连接；
 * - 从进入本函数起共用调用方的截止时间，等待启动、确认版本、来源核对、请求发送与同步等待共用剩余预算；
 * - 包身份只读取注册表与清单元数据，不执行当前工程的依赖恢复与安装；
 * - 执行、提示与追踪示例共用同一份已解析目标；鉴权失败、版本不符、断链均不改投本地或重发。
 */
async function executeSharedAction(args: {
  options: any;
  context: CliContext | undefined;
  targetRef: string;
  input: JsonValue;
  timeoutMs: number | undefined;
  configOverrides: Record<string, JsonValue>;
  effectiveSignal: AbortSignal | undefined;
  deadline: CommandDeadline;
  /** 清单策略路由已解析的连接；缺省按显式 --shared 解析实例 */
  connection?: SharedServerConnection;
  /** 清单策略路由已解析的包身份；缺省按引用在注册表中解析 */
  identity?: SharedPackageIdentity;
  /** 续用已有会话：只连接已有实例，不触发冷启动或版本对齐 */
  sessionId?: string;
  isSigintCancellation: boolean;
}): Promise<void> {
  const { options, context, targetRef, deadline, sessionId } = args;
  let identity = args.identity;
  let shared: ResolvedSharedTarget | undefined;
  try {
    // 已登记来源先于实例解析：未注册或同 ID 异源时不冷启动服务
    if (!identity) {
      identity = await resolveSharedPackageIdentity({
        ref: targetRef,
        customHome: context?.customHome,
      });
      const actionId = targetRef.includes("/") ? targetRef.slice(targetRef.lastIndexOf("/") + 1) : targetRef;
      assertSessionRoleCompatible({ manifest: identity.manifest, actionId, sessionId });
    }
    shared = args.connection
      ? toResolvedSharedTarget(args.connection)
      : await resolveSharedTargetFromOptions(options, context, sessionId ? "connect" : "ensure", {
          signal: deadline.signal,
          deadline: deadline.deadline,
          sessionId,
          onNotice: (message) => {
            if (!options.json) {
              writeStderr(message, context);
            }
          },
        });
    assertSharedExecutionCapability({
      record: shared.shared.record,
      health: shared.shared.health,
      reused: !shared.shared.started,
      aligned: shared.shared.aligned,
    });
    if (sessionId) {
      // 租约能力独立于 sharedExecution 协商：用已核对的健康体提前拒绝，不向缺能力的实例发送会话请求
      assertSessionLeaseCapability(shared);
    }
    const sharedTarget = toSharedExecutionTarget(identity, {
      record: shared.shared.record,
      health: shared.shared.health,
      reused: !shared.shared.started,
      aligned: shared.shared.aligned,
    });
    const remainingMs = deadline.remainingMs();
    if (remainingMs !== undefined && remainingMs <= 0) {
      throw new ActionDockError(
        ACTION_TIMEOUT,
        `Shared execution timed out after ${args.timeoutMs}ms before the action was submitted.`,
        { phase: "control", packageId: identity.packageId, instanceId: shared.shared.instanceId }
      );
    }

    await withService(
      options,
      context,
      async (service) => {
        await renderExecutionOutcome({
          service,
          targetRef,
          input: args.input,
          options,
          context,
          executionSignal: deadline.signal,
          timeoutMs: remainingMs,
          configOverrides: args.configOverrides,
          tracking: {
            kind: "shared",
            name: shared!.shared.name,
            instanceId: shared!.shared.instanceId,
            packageId: identity!.packageId,
          },
          sharedTarget,
          sessionId,
          isSigintCancellation: args.isSigintCancellation,
        });
      },
      { resolvedTarget: shared }
    );
  } catch (err) {
    throw toControlPhaseTimeout(err, deadline, args.effectiveSignal, args.timeoutMs, {
      targetRef,
      packageId: identity?.packageId,
      instanceId: shared?.shared.instanceId,
    });
  }
}

const RUN_HELP_AFTER_TEXT = `
Introspection & Guidance:
  If uncertain about an action's inputs or schemas:
    ad describe <id>               Inspect action schema, required fields, and assignment examples
  If handling multi-step tasks or complex workflows:
    ad playbook list               List available Standard Operating Procedures (SOPs)
    ad playbook show <id>          View step-by-step procedure and execution rules

Flat Input Syntax & Examples:
  Standard invocation syntax:
    ad run <id> [control-options] [-- <assignments...>]

  Flat parameter assignments:
    # String assignment (= keeps raw string, no type coercion)
    ad run <id> -- key="value" path="src/index.ts"

    # Typed / JSON assignment (:= parses numbers, booleans, arrays, objects)
    ad run <id> -- count:=10 enabled:=true timeoutMs:=5000

    # Sequential array indexing (zero-indexed, consecutive)
    ad run <id> -- paths.0="src" paths.1="docs"
    # Or direct JSON array
    ad run <id> -- paths:='["src", "docs"]'

    # Nested object properties
    ad run <id> -- user.name="alice" user.age:=30

  Text Field Output:
    # Extract specific text field to stdout (remaining fields as JSON to stderr)
    ad run <id> --text-field content -- path="README.md"

  Shared Instance (registered source packages only):
    # Execute on the local shared instance of the current user environment; starts it when absent
    ad run <package-id>/<action> --shared -- key=value
    # Submit in the background, then track or cancel by run ID or request ID on the same instance
    ad run <package-id>/<action> --shared --async --request-id job-1 -- url=https://example.org
    ad runs watch --shared --request-id job-1
    ad runs cancel <runId> --shared

  Raw Text Input from stdin:
    # Bind entire stdin content as a string to the given input field
    printf 'body text' | ad run <id> --stdin-field text -- style=brief
    cat report.md | ad run <id> --stdin-field content

  Complex or multiline inputs:
    # Pass via JSON file with --input-file to avoid shell escaping issues
    ad run <id> --input-file input.json`;

/**
 * 注册顶层统一 run 命令：执行指定 Action。
 *
 * @param program Commander 根程序对象
 * @param context 命令行上下文
 */
export function registerRunCommand(program: Command, context?: CliContext): void {
  const cmd = program
    .command("run <id> [params...]")
    .description("Execute an action (from current project, linked packages, or remote profile)")
    .option("-P, --package <id>", "Target package ID or path")
    .option("-i, --input <json>", "Action input as inline JSON")
    .option("-f, --input-file <path>", "Action input from JSON file, or '-' for stdin")
    .option("-c, --config <key=value|key:=json...>", "Temporary config override (repeatable)")
    .option("--stdin-field <field>", "Bind raw stdin text to a top-level action input field")
    .option("--no-install", "Disable automatic installation of missing dependencies");

  (cmd as any).unknownOption = function (this: Command, flag: string) {
    this.error(
      `unknown option '${flag}'\nHint: Separate action inputs from CLI options using '--', e.g.: ad run <id> [options] -- <param>=<val> or <param>:=<json>.`,
      { code: "commander.unknownOption" }
    );
  };

  applyTargetOptions(cmd)
    .option("--timeout <duration>", "Execution timeout (e.g. 30s, 5m, 500ms)")
    .option("--request-id <id>", "Idempotency request ID for deduplication (generated by default for remote or shared runs)")
    .option("--async", "Execute asynchronously in background (requires remote server, profile, --shared, or an action that requires a persistent host)")
    .option("--shared", "Execute on the local shared instance 'local-shared' of the current user environment (starts it when absent)")
    .option("--session <id>", "Continue an existing session on the same host (never starts or upgrades an instance)")
    .option("--data-dir <path>", "Custom database directory")
    .option("--json", "Output as JSON")
    .option("--text-field <field>", "Extract and output a specific top-level string field as raw text")
    .addHelpText("after", RUN_HELP_AFTER_TEXT)
    .action(async (id: string, params: string[] | any, rawOptions: any, cmd: any) => {
      let flatArgs: string[] | undefined;
      let effectiveRawOptions = rawOptions;
      let effectiveCmd = cmd;
      if (Array.isArray(params)) {
        flatArgs = params.length > 0 ? params : undefined;
      } else {
        effectiveCmd = rawOptions;
        effectiveRawOptions = params;
      }
      const options = getEffectiveOptions(effectiveRawOptions, effectiveCmd);
      await executeAction(id, { ...options, flatArgs }, context, undefined, context?.control);
    });
}
