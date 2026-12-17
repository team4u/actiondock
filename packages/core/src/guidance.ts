/**
 * 执行失败自愈指引与终态渲染单一事实源。
 *
 * 从 errors.ts 迁出的呈现层职责：
 * - 错误码与错误类型留在 errors.ts（错误模型单一事实源）；
 * - 本模块承载面向调用方的提示文案生成（describeActionLoadFailure /
 *   resolveExecutionHint）与失败终态渲染（renderExecutionFailure），
 *   避免 MCP、HTTP 等非 CLI 消费方被迫拖着 CLI 呈现语义。
 * errors.ts 转引再导出维持既有导入路径兼容。
 */
import {
  ACTION_LOAD_FAILED,
  ACTION_NOT_FOUND,
  ACTION_TIMEOUT,
  DEPENDENCIES_NOT_READY,
  DEPENDENCY_INSTALL_FAILED,
  EXECUTION_CONCURRENCY_LIMIT,
  INPUT_VALIDATION_FAILED,
  SERVICE_CLOSED,
  SERVICE_RESULT_UNKNOWN,
  UPSTREAM_NOT_FOUND,
  UPSTREAM_SNAPSHOT_MISSING,
  UPSTREAM_TOOL_CONFLICT,
  UPSTREAM_TOOL_ERROR,
  UPSTREAM_UNAVAILABLE,
  isMissingModuleError,
} from "./errors";

/**
 * Action 加载失败的上下文信息。
 */
export interface ActionLoadFailureContext {
  /** 加载失败的 Action 标识 */
  actionId: string;
  /** 所属包标识 */
  packageId: string;
  /** 包项目根目录绝对路径 */
  projectRoot: string;
}

/**
 * 统一构造 ACTION_LOAD_FAILED 结构化错误描述。
 * 作为 Runner 与执行服务两处加载失败错误构造的单一事实源。
 */
export function describeActionLoadFailure(
  err: unknown,
  context: ActionLoadFailureContext
): {
  code: typeof ACTION_LOAD_FAILED;
  message: string;
  details: {
    packageId: string;
    projectRoot: string;
    rootCause: string;
    hint: string | undefined;
  };
} {
  const rootCause = err instanceof Error ? err.message : String(err ?? "");
  const isMissingModule = isMissingModuleError(rootCause);
  const hint = isMissingModule
    ? `Project dependencies are missing. Run 'npm install --omit=dev' in '${context.projectRoot}' and try again.`
    : undefined;

  return {
    code: ACTION_LOAD_FAILED,
    message: `Failed to load action '${context.actionId}' from package '${context.packageId}' (${context.projectRoot}): ${rootCause}`,
    details: {
      packageId: context.packageId,
      projectRoot: context.projectRoot,
      rootCause,
      hint,
    },
  };
}

/**
 * 根据 Action 执行失败错误解析自愈指引提示文案。
 *
 * 作为 CLI 与独立分发器（StandaloneDispatcher）执行失败时提示解析的单一事实源。
 *
 * @param targetRef 目标 Action 引用标识（如 "greet" 或 "pkg/greet"）
 * @param error 执行失败错误对象
 */
export function resolveExecutionHint(
  targetRef: string,
  error?: { code?: string; details?: unknown; hint?: string }
): string | undefined {
  if (!error) return undefined;
  if (error.code === INPUT_VALIDATION_FAILED) {
    return `Tip: Run 'ad describe ${targetRef}' to inspect schema and syntax examples.`;
  }
  if (error.code === ACTION_NOT_FOUND) {
    return "Tip: Run 'ad list' to discover available actions, or 'ad info' to inspect packages.";
  }
  if (error.code === EXECUTION_CONCURRENCY_LIMIT) {
    return "Tip: Check active runs with 'ad runs list' and submit when a slot becomes available.";
  }
  if (error.code === SERVICE_CLOSED) {
    return "Tip: Check the local instance with 'ad serve status' or the remote target with 'ad profile test'.";
  }
  if (error.code === ACTION_TIMEOUT) {
    return "Tip: Increase timeout via '--timeout <duration>', or run in background via '--async' and track with 'ad runs show <runId>'.";
  }
  if (error.code === DEPENDENCIES_NOT_READY) {
    return error.hint || (error.details as any)?.hint || "Tip: Install missing dependencies using 'npm install' or 'bun install'.";
  }
  if (error.code === DEPENDENCY_INSTALL_FAILED) {
    return error.hint || (error.details as any)?.hint || "Tip: Check error output above and try running the package manager manually.";
  }
  if (error.code === UPSTREAM_NOT_FOUND) {
    return (
      error.hint ||
      (error.details as any)?.hint ||
      "Tip: Run 'ad upstream add <name> ...' to register the upstream MCP server, or 'ad upstream list' to inspect configured upstreams."
    );
  }
  if (error.code === UPSTREAM_SNAPSHOT_MISSING) {
    return (
      error.hint ||
      (error.details as any)?.hint ||
      "Tip: Run 'ad upstream sync' (or 'ad upstream sync <name>') to fetch and cache upstream tool metadata."
    );
  }
  if (error.code === UPSTREAM_TOOL_CONFLICT) {
    return (
      error.hint ||
      (error.details as any)?.hint ||
      "Tip: Adjust 'toolFilter' rules in '~/.actiondock/upstreams.json' to exclude conflicting upstream tool names, then re-run 'ad upstream sync'."
    );
  }
  if (error.code === UPSTREAM_UNAVAILABLE) {
    return (
      error.hint ||
      (error.details as any)?.hint ||
      "Tip: Check the upstream URL, command, network connectivity, and credentials ('ad upstream list' / 'ad config list -P mcp.<name>'), then retry."
    );
  }
  if (error.code === UPSTREAM_TOOL_ERROR) {
    return (
      error.hint ||
      (error.details as any)?.hint ||
      "Tip: Inspect the upstream tool error message and input schema ('ad describe <action>'). Do not blindly retry side-effecting calls."
    );
  }
  if (error.code === SERVICE_RESULT_UNKNOWN) {
    return (
      error.hint ||
      (error.details as any)?.hint ||
      "Tip: The call was already dispatched before disconnection or timeout, so the remote outcome is unknown. Verify remote state before retrying manually; never auto-retry side-effecting calls."
    );
  }
  if (error.hint && typeof error.hint === "string") {
    return error.hint;
  }
  if (
    error.details &&
    typeof error.details === "object" &&
    typeof (error.details as any).hint === "string"
  ) {
    return (error.details as any).hint;
  }
  return undefined;
}

/**
 * 渲染执行失败终态结果至指定输出通道（CLI 与独立分发器的单一事实源）。
 *
 * 输出契约：`Error [code]: message`、details 二态输出（字符串原样 / 对象 JSON）
 * 与 resolveExecutionHint 自愈提示，三段顺序固定，禁止任一消费方另行拷贝。
 *
 * @param targetRef 目标 Action 引用标识
 * @param result 失败终态结果
 * @param write 输出通道回调（调用方注入 stderr 或带上下文的写出函数）
 */
export function renderExecutionFailure(
  targetRef: string,
  result: { ok: false; error?: { code?: string; message?: string; details?: unknown } },
  write: (message: string) => void
): void {
  const errorObj = (result as any).error;
  write(`Error [${errorObj.code}]: ${errorObj.message}`);
  if (errorObj.details) {
    write(
      typeof errorObj.details === "string"
        ? errorObj.details
        : JSON.stringify(errorObj.details, null, 2)
    );
  }
  const hint = resolveExecutionHint(targetRef, errorObj);
  if (hint) {
    write(hint);
  }
}
