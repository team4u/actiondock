import { ActionDockError, ACTION_TIMEOUT, loadProjectConfig, parseDuration } from "@actiondock/core";
import { ArgumentError } from "../../errors";
import { requirePackageRoot, resolveLocalPackageRoot } from "../../utils";

/**
 * 解析本地目标包根目录与工程配置（仅在 local 分支调用）。
 * 显式指定包且寻址失败时抛出参数错误；工程清单损坏时降级为链接包视图。
 */
export function resolveLocalRunScope(packageOption?: string): {
  targetPackageRoot: string | undefined;
  projConfig: any;
} {
  const root = packageOption
    ? requirePackageRoot(packageOption).root
    : resolveLocalPackageRoot();
  if (!root) {
    return { targetPackageRoot: undefined, projConfig: null };
  }
  try {
    return { targetPackageRoot: root, projConfig: loadProjectConfig(root) };
  } catch {
    // 工程清单损坏时降级为链接包作用域视图
    return { targetPackageRoot: root, projConfig: null };
  }
}

/**
 * 解析 watch 命令的正时长选项值（毫秒）。
 * 格式非法或非正值时抛参数错误（退出码 2）。
 */
export function parsePositiveDuration(raw: string | undefined, flagName: string): number {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    throw new ArgumentError(`Invalid ${flagName} argument: value is required`);
  }
  let ms: number | undefined;
  try {
    ms = parseDuration(String(raw));
  } catch (err: any) {
    throw new ArgumentError(`Invalid ${flagName} argument: ${err.message}`);
  }
  if (ms === undefined || ms <= 0) {
    throw new ArgumentError(
      `Invalid ${flagName} argument: must be a positive duration (e.g. 500ms, 2s)`
    );
  }
  return ms;
}

/**
 * Commander 可重复选项收集函数：同一选项多次出现时按原样累积为数组（不拆分逗号）。
 */
export function collectRepeatableOption(value: string, previous: string[] = []): string[] {
  return previous.concat([value]);
}

/**
 * 归一化 requestId 选项值为去重后的非空原样字符串数组。
 * 将 requestId 作为不作解释的原样字符串，不拆分逗号、不剔除首尾空白，只做非空有效字符串检查与去重。
 */
export function normalizeRequestIds(raw: unknown): string[] {
  const items = Array.isArray(raw) ? raw : raw !== undefined && raw !== null ? [raw] : [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    if (typeof item === "string" && item.length > 0) {
      if (!seen.has(item)) {
        seen.add(item);
        result.push(item);
      }
    }
  }
  return result;
}

/**
 * 命令级时间预算：从建立截止时间起，等待启动、确认版本、请求发送与同步等待共用剩余时间。
 */
export interface CommandDeadline {
  /** 绝对截止时间戳（毫秒）；未设置超时时为 undefined */
  readonly deadline: number | undefined;
  /** 截止到达时触发的取消控制器；未设置超时时为 undefined */
  readonly timeoutController: AbortController | undefined;
  /** 合并外部取消与超时取消后的信号 */
  readonly signal: AbortSignal | undefined;
  /** 截止时间剩余毫秒（已钳位到 0）；未设置超时时为 undefined */
  remainingMs(): number | undefined;
  /** 释放内部计时器（幂等） */
  dispose(): void;
}

/**
 * 创建命令总时间预算：在 timeoutMs 到期时触发超时取消信号，
 * 并与外部取消信号合并。
 *
 * - 外部信号与超时信号同时存在时合并为 AbortSignal.any；
 * - 仅存在其一时直接透传该信号；
 * - 均不存在时为 undefined。
 *
 * @param timeoutMs 总超时预算（毫秒）；undefined 表示不设总超时
 * @param externalSignal 外部取消信号（如交互控制器的取消信号）
 */
export function createDeadline(
  timeoutMs: number | undefined,
  externalSignal: AbortSignal | undefined
): CommandDeadline {
  if (timeoutMs === undefined) {
    return {
      deadline: undefined,
      timeoutController: undefined,
      signal: externalSignal,
      remainingMs: () => undefined,
      dispose: () => {},
    };
  }

  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const timeoutController = new AbortController();
  const timer = setTimeout(() => {
    timeoutController.abort();
  }, Math.max(0, deadline - startedAt));
  if (timer.unref) timer.unref();

  const signal =
    externalSignal && timeoutController
      ? AbortSignal.any([externalSignal, timeoutController.signal])
      : externalSignal ?? timeoutController.signal;

  let disposed = false;
  return {
    deadline,
    timeoutController,
    signal,
    remainingMs: () => Math.max(0, deadline - Date.now()),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      clearTimeout(timer);
    },
  };
}

/**
 * 控制阶段预算到期诊断：仅当命令自身的截止时间触发（外部 SIGINT 保持原路径）且错误是
 * 等待被中止时，转为带 `phase: "control"` 的 ACTION_TIMEOUT，明确动作尚未提交。
 * 业务请求已发出后的超时由客户端以 SERVICE_RESULT_UNKNOWN 结果返回，不会进入这里。
 *
 * @param err 捕获的原始错误
 * @param deadline 命令时间预算
 * @param externalSignal 外部取消信号（如交互控制器的取消信号）
 * @param timeoutMs 命令声明的总超时预算（毫秒）
 * @param details 附带的控制阶段诊断字段（包、实例、引用）
 */
export function toControlPhaseTimeout(
  err: unknown,
  deadline: CommandDeadline,
  externalSignal: AbortSignal | undefined,
  timeoutMs: number | undefined,
  details: Record<string, unknown>
): unknown {
  if (!deadline.timeoutController?.signal.aborted || externalSignal?.aborted) {
    return err;
  }
  if ((err as { name?: string } | null)?.name !== "AbortError") {
    return err;
  }
  return new ActionDockError(
    ACTION_TIMEOUT,
    `Command timed out after ${timeoutMs}ms before the action was submitted.`,
    { phase: "control", ...details }
  );
}
