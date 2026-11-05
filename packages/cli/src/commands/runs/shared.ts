import { loadProjectConfig, parseDuration } from "@actiondock/core";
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
  if (packageOption) {
    const { root } = requirePackageRoot(packageOption);
    try {
      return { targetPackageRoot: root, projConfig: loadProjectConfig(root) };
    } catch {
      // 工程清单损坏时降级为链接包作用域视图
      return { targetPackageRoot: root, projConfig: null };
    }
  }

  const root = resolveLocalPackageRoot();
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
 * Commander 可重复选项收集函数：同一选项多次出现时累积为数组。
 */
export function collectRepeatableOption(value: string, previous: string[]): string[] {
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
