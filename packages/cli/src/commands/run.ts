import {
  validateActionInputValue,
  mapInputValidationFailure,
  ensureProjectDependencies,
  createLocalPackagePreparer,
  loadManifest,
  hasPendingTransactions,
  recoverPendingTransactions,
} from "@actiondock/core/project";
import {
  resolveTarget,
} from "@actiondock/core/profile";
import {
  type InvocationControl,
} from "@actiondock/core/server";
import {
  ACTION_NOT_FOUND,
  ACTION_TIMEOUT,
  PROJECT_RECOVERY_REQUIRED,
  ActionDockError,
  NOT_FOUND,
  findProjectRoot,
  resolveExecutionHint,
  type LocalPackagePreparer,
  type ActionDockService,
} from "@actiondock/core";
import type { ExecutionResult, JsonValue } from "@actiondock/sdk";
import { Command } from "commander";
import { ArgumentError, ExecutionError, SigintError, packageNotFoundError } from "../errors";
import {
  extractTextFieldPayload,
  resolveActionDefaultTextField,
  writeStderr,
  writeStdout,
} from "../renderer";
import type { CliContext } from "../types";
import {
  applyTargetOptions,
  getEffectiveOptions,
  resolveInput,
  resolveLocalPackageRoot,
  resolveTimeoutMs,
  parseConfigOverrideAssignment,
  withService,
} from "../utils";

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
    writeStderr(`Error [${result.error.code}]: ${result.error.message}`, context);
    if (result.error.details) {
      writeStderr(
        typeof result.error.details === "string"
          ? result.error.details
          : JSON.stringify(result.error.details, null, 2),
        context
      );
    }
    const hint = resolveExecutionHint(targetRef, result.error);
    if (hint) {
      writeStderr(hint, context);
    }
    if (context) {
      context.exitCode = 1;
    }
    if (!context?.control) {
      process.exitCode = 1;
    }
  }
}

/**
 * 本地执行准备结果：包寻址、依赖环境、执行信号与超时预算的统一装配产物。
 */
interface LocalExecutionPreparation {
  /** 解析出的全限定目标动作引用（-P 前缀归一） */
  targetRef: string;
  /** 本地目标包根目录（未寻址到时为 undefined） */
  targetPackageRoot: string | undefined;
  /** 本地包预处理器（依赖安装与装载准备） */
  prepareLocalPackage: LocalPackagePreparer | undefined;
  /** 合并外部取消与超时取消后的执行信号 */
  executionSignal: AbortSignal | undefined;
  /** 是否允许自动安装缺失依赖 */
  allowInstall: boolean;
  /** 释放超时计时器（不触发取消，幂等） */
  dispose(): void;
}

/**
 * 校验执行选项的自洽性（textField 与 stdinField 的互斥与形态约束）。
 *
 * @param options 执行选项
 */
function validateExecutionOptions(options: any): void {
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
 * 解析 -c/--config 覆盖项为键值映射。
 *
 * @param options 执行选项
 * @returns 配置覆盖映射（未指定时为空对象）
 */
function resolveConfigOverrides(options: any): Record<string, JsonValue> {
  const configOverrides: Record<string, JsonValue> = {};
  if (options.config) {
    const list = Array.isArray(options.config) ? options.config : [options.config];
    for (const item of list) {
      const { key, value } = parseConfigOverrideAssignment(item);
      Object.defineProperty(configOverrides, key, { value: value as JsonValue, enumerable: true, writable: true, configurable: true });
    }
  }
  return configOverrides;
}

/**
 * 装配本地执行准备：拓扑判定、超时预算与执行信号、事务恢复、
 * 依赖准备与本地包预处理器构造。
 *
 * 远端拓扑仅完成目标引用归一与自动安装开关解析（不做本机包查找
 * 与环境准备）；本地拓扑额外执行待恢复事务与工程依赖准备。
 * 异步执行要求远端目标，本地拓扑直接拒绝。
 *
 * @param id 目标 Action 标识
 * @param options 执行选项
 * @param context 命令行上下文
 * @param effectiveControl 生效的调用控制句柄
 * @param timeoutMs 已解析的执行超时预算（毫秒；undefined 表示不限时）
 * @returns 本地执行准备结果（dispose 释放超时计时器）
 */
async function prepareLocalExecution(
  id: string,
  options: any,
  context: CliContext | undefined,
  effectiveControl: InvocationControl | undefined,
  timeoutMs: number | undefined
): Promise<LocalExecutionPreparation> {
  const effectiveSignal = effectiveControl?.signal;

  // 拓扑判定：异步执行仅支持远端目标，本地模式直接拒绝
  const resolvedTopology = resolveTarget(
    {
      profile: options.profile,
      server: options.server,
      token: options.token,
      insecure: options.insecure,
    },
    context?.customHome
  );
  if (resolvedTopology.type === "local" && options.async) {
    throw new ExecutionError(
      "Async execution requires a long-running ActionDock server.\nUse --profile, --server, or start 'ad serve'."
    );
  }

  let targetRef = id;
  if (options.package && !id.includes("/")) {
    targetRef = `${options.package}/${id}`;
  }

  const allowInstall =
    options.install !== false && process.env.ACTIONDOCK_AUTO_INSTALL !== "false";

  let targetPackageRoot: string | undefined;
  let prepareLocalPackage: LocalPackagePreparer | undefined;
  let executionSignal: AbortSignal | undefined = effectiveSignal;
  let timeoutController: AbortController | undefined;
  let timer: NodeJS.Timeout | undefined;
  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  try {
    // 仅在 local 本地分支执行当前工程依赖准备与包寻址（remote 分支不进行本机包查找与环境准备）
    if (resolvedTopology.type === "local") {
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
    executionSignal = signals.length > 1
      ? AbortSignal.any(signals)
      : signals.length === 1
        ? signals[0]
        : undefined;

    try {
      const resolvedRoot = resolveLocalPackageRoot(options.package);
      if (options.package && !resolvedRoot) {
        throw packageNotFoundError(options.package);
      }
      targetPackageRoot = resolvedRoot || undefined;

      const currentRoot = targetPackageRoot || findProjectRoot() || undefined;
      if (currentRoot) {
        const isInstallDisabled =
          options.install === false || process.env.ACTIONDOCK_AUTO_INSTALL === "false";
        if (isInstallDisabled && hasPendingTransactions(currentRoot)) {
          throw new ActionDockError(
            PROJECT_RECOVERY_REQUIRED,
            `PROJECT_RECOVERY_REQUIRED: Project at '${currentRoot}' has pending transactions requiring recovery install, but installation is disabled (--no-install or ACTIONDOCK_AUTO_INSTALL=false).`
          );
        }

        if (hasPendingTransactions(currentRoot)) {
          await recoverPendingTransactions(currentRoot, {
            frozenInstall: true,
            allowInstall,
            signal: executionSignal,
          });
        }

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
    }

    return {
      targetRef,
      targetPackageRoot,
      prepareLocalPackage,
      executionSignal,
      allowInstall,
      dispose,
    };
  } catch (err) {
    // 准备阶段抛错时同样必须清理已创建的超时计时器，杜绝异常路径泄漏
    dispose();
    throw err;
  }
}

/**
 * 解析人类输出模式下的默认正文输出字段（来自动作注解声明）。
 *
 * 动作未找到时不阻断（交由 execution.run 生成统一结果），其余错误透传。
 */
async function resolveEffectiveTextField(
  service: ActionDockService,
  targetRef: string,
  options: any
): Promise<string | undefined> {
  if (options.textField !== undefined) {
    return options.textField;
  }
  if (options.json) {
    return undefined;
  }
  try {
    const spec = await service.discovery.describeAction(targetRef);
    return resolveActionDefaultTextField(spec.annotations);
  } catch (err: any) {
    if (err?.code === ACTION_NOT_FOUND || err?.code === NOT_FOUND) {
      // 若动作未找到，继续交由 execution.run 生成统一的执行与提示结果
      return undefined;
    }
    throw err;
  }
}

/**
 * 渲染异步执行受理票据（机器 JSON 或人类可读双行输出）并标记失败退出码。
 */
function renderAsyncTicket(
  ticket: { status: string; runId: string },
  options: any,
  context: CliContext | undefined
): void {
  const isMachine = Boolean(options.json);
  if (isMachine) {
    const asyncOutput = {
      ok: ticket.status !== "failed",
      runId: ticket.runId,
      status: ticket.status,
    };
    writeStdout(JSON.stringify(asyncOutput, null, 2), context);
  } else {
    writeStderr(`[${ticket.status}] runId: ${ticket.runId}`, context);
    writeStdout(ticket.runId, context);
  }

  if (ticket.status === "failed") {
    if (context) {
      context.exitCode = 1;
    }
  }
}

/**
 * 渲染同步执行终态结果（机器 JSON 或原始纯文本）并标记失败退出码。
 */
function renderSyncResult(
  result: ExecutionResult,
  targetRef: string,
  effectiveTextField: string | undefined,
  options: any,
  context: CliContext | undefined
): void {
  const isMachine = Boolean(options.json);
  if (isMachine) {
    if (!result.ok) {
      const hint = resolveExecutionHint(targetRef, result.error);
      const machineOutput = hint !== undefined ? { ...result, hint } : result;
      writeStdout(JSON.stringify(machineOutput, null, 2), context);
    } else {
      writeStdout(JSON.stringify(result, null, 2), context);
    }
  } else {
    renderRawExecutionResult(targetRef, result, context, { textField: effectiveTextField });
  }

  if (!result.ok) {
    if (context) {
      context.exitCode = 1;
    }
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
  if (!id) {
    throw new ArgumentError("Action ID is required for run");
  }

  validateExecutionOptions(options);

  const effectiveControl = control ?? context?.control;
  const effectiveSignal = effectiveControl?.signal;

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

  const configOverrides = resolveConfigOverrides(options);
  const timeoutMs = resolveTimeoutMs(options.timeout);

  try {
    const preparation = await prepareLocalExecution(id, options, context, effectiveControl, timeoutMs);
    const { targetRef, executionSignal, allowInstall } = preparation;

    try {
      // 通过 Service 统一执行
      await withService(
        options,
        context,
        async (service) => {
          if (options.async) {
            const ticket = await service.execution.start(targetRef, input as JsonValue, {
              signal: executionSignal,
              timeoutMs,
              config: configOverrides,
              requestId: options.requestId,
            });

            renderAsyncTicket(ticket, options, context);
          } else {
            const effectiveTextField = await resolveEffectiveTextField(service, targetRef, options);

            const result = await service.execution.run(targetRef, input as JsonValue, {
              signal: executionSignal,
              timeoutMs,
              config: configOverrides,
              requestId: options.requestId,
            });

            if (
              effectiveControl?.cancellationSource === "sigint" &&
              (executionSignal?.aborted || (!result.ok && result.error?.code === "ACTION_CANCELLED"))
            ) {
              throw new SigintError();
            }

            renderSyncResult(result, targetRef, effectiveTextField, options, context);
          }
        },
        {
          localRoot: preparation.targetPackageRoot || undefined,
          scanLinkedPackages: true,
          ownDataDir: true,
          allowInstall,
          prepareLocalPackage: preparation.prepareLocalPackage,
        }
      );
    } finally {
      preparation.dispose();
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
    ad run <id> -- paths:='["src","docs"]'

    # Nested object properties
    ad run <id> -- user.name="alice" user.age:=30

  Text Field Output:
    # Extract specific text field to stdout (remaining fields as JSON to stderr)
    ad run <id> --text-field content -- path="README.md"

  Raw Text Input from stdin:
    # Bind entire stdin content as a string to the given input field
    printf 'body text' | ad run <id> --stdin-field text -- style=brief
    cat report.md | ad run <id> --stdin-field content

  Complex or multiline inputs:
    # Pass via JSON file with --input-file to avoid shell escaping issues
    ad run <id> --input-file input.json`;

/**
 * 挂载 run 子命令至指定 Commander 节点。
 * 
 * @param parent 目标 Commander 命令节点
 * @param context 命令行上下文
 */
export function attachRunCommand(parent: Command, context?: CliContext): Command {
  const cmd = parent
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

  return applyTargetOptions(cmd)
    .option("--timeout <duration>", "Execution timeout (e.g. 30s, 5m, 500ms)")
    .option("--request-id <id>", "Idempotency request ID for deduplication")
    .option("--async", "Execute asynchronously in background (requires remote server or profile)")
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

/**
 * 注册顶层统一 run 命令：执行指定 Action。
 * 
 * @param program Commander 根程序对象
 * @param context 命令行上下文
 */
export function registerRunCommand(program: Command, context?: CliContext): void {
  attachRunCommand(program, context);
}
