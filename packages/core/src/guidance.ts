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
  ACTION_PACKAGE_VERSION_CONFLICT,
  ACTION_TIMEOUT,
  CAPABILITY_UNAVAILABLE,
  DEPENDENCIES_NOT_READY,
  DEPENDENCY_INSTALL_FAILED,
  EXECUTION_CONCURRENCY_LIMIT,
  INPUT_VALIDATION_FAILED,
  PACKAGE_ID_CONFLICT,
  PROTOCOL_UNSUPPORTED,
  SERVICE_CLOSED,
  SERVICE_RESULT_UNKNOWN,
  STORAGE_BUSY,
  UPSTREAM_NOT_FOUND,
  UPSTREAM_SNAPSHOT_MISSING,
  UPSTREAM_TOOL_CONFLICT,
  UPSTREAM_TOOL_ERROR,
  UPSTREAM_UNAVAILABLE,
  isMissingModuleError,
} from "./errors";

/**
 * 共享执行能力在错误详情中的标识，与 `/health` 的 `capabilities.sharedExecution` 同名。
 *
 * 宿主因动作有效策略为 `required` 而拒绝执行（单次宿主无法承载持久宿主要求）时，
 * 在 details 中标注 `capability: "sharedExecution"`，resolveExecutionHint 据此给出共享执行指引；
 * 其他 CAPABILITY_UNAVAILABLE（如存储不支持某查询）不受影响。错误自带的 hint 始终优先。
 */
const SHARED_EXECUTION_CAPABILITY = "sharedExecution";

/** 判断错误详情是否标明缺失共享执行能力。 */
function requiresSharedExecution(details: unknown): boolean {
  return (
    !!details &&
    typeof details === "object" &&
    (details as { capability?: unknown }).capability === SHARED_EXECUTION_CAPABILITY
  );
}

/**
 * 判断错误详情是否属于共享控制阶段（启动、对齐、实例替换、排空）。
 * 控制阶段的拒绝尚未派发业务请求，抛出方会附带结构化提示（如任务未提交、禁止重放）。
 */
function isSharedControlPhase(details: unknown): boolean {
  return (
    !!details &&
    typeof details === "object" &&
    (details as { phase?: unknown }).phase === "control"
  );
}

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
 * 共享调用相关错误码（能力缺失、协议不支持、包身份与版本冲突、目标忙）给出对应的排查入口，
 * 既有错误码只对共享控制阶段（details.phase = control，尚未派发业务请求）的拒绝补全；
 * 这类指引与错误自带的 hint 二选一时以抛出方为准，旧服务错误的显示保持不变，提示中不得拼入令牌等凭据。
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
    // 共享控制阶段（实例已替换、排空等）任务尚未提交，抛出方的结构化提示（含不重放说明）优先于通用提示；
    // 旧服务错误保持原有固定提示，不改变其显示优先级
    const generic = "Tip: Check the local instance with 'ad serve status' or the remote target with 'ad profile test'.";
    if (isSharedControlPhase(error.details)) {
      return error.hint || (error.details as any)?.hint || generic;
    }
    return generic;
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
  // 共享执行与持久宿主要求：仅当抛出方未自带 hint 时代为补全指引，不覆盖更具体的诊断；
  // 既有错误码只对共享控制阶段（尚未派发业务请求）的拒绝补全，旧服务错误保持原有显示
  const ownHint = error.hint || (error.details as any)?.hint;
  if (error.code === CAPABILITY_UNAVAILABLE && requiresSharedExecution(error.details)) {
    return (
      ownHint ||
      `Tip: '${targetRef}' requires a host with shared execution capability. Run it on a shared-capable host with 'ad run ${targetRef} --shared' (register the package with 'ad link <path>' first if it is not registered). If a 'required' dependency is reached from an action running on a single-execution host, declare that calling action as 'required' or bind the dependency to an explicit remote profile; the caller may already have side effects, do not re-run it blindly.`
    );
  }
  if (isSharedControlPhase(error.details)) {
    if (error.code === PROTOCOL_UNSUPPORTED) {
      return (
        ownHint ||
        "Tip: The target service does not support the shared execution protocol. Check its version and capabilities with 'ad serve status' (or 'ad profile test <profile>' for a remote target), upgrade the host CLI and restart the instance, then retry."
      );
    }
    if (error.code === PACKAGE_ID_CONFLICT) {
      return (
        ownHint ||
        "Tip: A registered package with the same ID resolves to a different source. Run 'ad doctor' to inspect registered sources, remove the stale registration with 'ad unlink <path>', then 'ad link <path>' the intended one."
      );
    }
    if (error.code === ACTION_PACKAGE_VERSION_CONFLICT) {
      return (
        ownHint ||
        "Tip: The loaded package version differs from the requested one. Bump the package version after changing its sources, then reload the target package with 'ad serve reload --package <package-id>' or restart the target service before retrying."
      );
    }
    if (error.code === STORAGE_BUSY) {
      return (
        ownHint ||
        "Tip: The target is busy with in-flight work, a version switch, or a pending transaction. Check 'ad serve status' and retry once it settles; do not replay side-effecting calls while the previous result is unknown."
      );
    }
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
