import type { JsonValue } from "@actiondock/sdk";
import {
  ActionDockError,
  INVALID_ACTION_ID,
  UPSTREAM_TOOL_CONFLICT,
} from "../errors";
import {
  UPSTREAM_MCP_ANNOTATION_KEY,
  formatUpstreamPackageId,
  type UpstreamNormalizedTool,
  type UpstreamRawTool,
  type UpstreamToolFilter,
  type UpstreamToolMcpAnnotation,
} from "./types";

/** 归一化后工具名必须严格满足无点号且符合大模型与 ActionDock 双重命名约束 */
export const NORMALIZED_UPSTREAM_TOOL_ID_REGEX = /^[a-z0-9][a-z0-9_-]*$/;

/**
 * 缩写感知的确定性工具名归一化。
 *
 * 规则：
 * - 按词边界拆分驼峰与连续大写缩写：
 *   - `getHTMLContent` -> `get_html_content`
 *   - `createPR` -> `create_pr`
 *   - `XMLHttpRequest` -> `xml_http_request`
 *   - `v2.listFiles` -> `v2_list_files`
 * - 统一转小写；
 * - 将点号 `.` 及所有 `[^a-z0-9_-]` 字符替换为 `_`；
 * - 折叠连续下划线并去除首尾 `_` 与 `-`；
 * - 校验结果非空且匹配 `^[a-z0-9][a-z0-9_-]*$`。
 */
export function normalizeUpstreamToolName(rawName: string): string {
  if (typeof rawName !== "string") {
    throw new ActionDockError(
      INVALID_ACTION_ID,
      `Upstream tool name must be a string, received ${typeof rawName}`
    );
  }

  const trimmed = rawName.trim();
  if (!trimmed) {
    throw new ActionDockError(
      INVALID_ACTION_ID,
      "Upstream tool name cannot be empty"
    );
  }

  const normalized = trimmed
    // 连续大写缩写后接普通大写开头词：HTMLContent -> HTML_Content
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    // 小写字母或数字后接大写字母：createPR -> create_PR, listFiles -> list_Files
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    // 点号及非 [a-z0-9_-] 字符全部替换为下划线
    .replace(/[^a-z0-9_-]/g, "_")
    // 折叠连续下划线
    .replace(/_+/g, "_")
    // 去除首尾分隔符（确保首字符为 [a-z0-9]，尾部不残留悬空下划线/连字符）
    .replace(/^[_-]+/, "")
    .replace(/[_-]+$/, "");

  if (!normalized || !NORMALIZED_UPSTREAM_TOOL_ID_REGEX.test(normalized)) {
    throw new ActionDockError(
      INVALID_ACTION_ID,
      `Upstream tool name '${rawName}' cannot be normalized into a valid action ID (got '${normalized}')`
    );
  }

  return normalized;
}

/** 将简单通配符模式（支持 *）编译为锚定正则 */
function matchesFilterPattern(candidate: string, pattern: string): boolean {
  if (pattern === "*") {
    return true;
  }
  if (!pattern.includes("*")) {
    return candidate === pattern;
  }
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(candidate);
}

/**
 * 判定指定工具是否通过 toolFilter 过滤规则。
 *
 * 规则：
 * - 同时尝试匹配归一化后的 actionId 与原始 originalToolName；
 * - deny 规则优先级高于 allow；
 * - 指定 allow 数组时必须至少命中一条 allow 规则。
 */
export function matchesUpstreamToolFilter(
  tool: { actionId?: string; originalToolName: string },
  filter?: UpstreamToolFilter
): boolean {
  if (!filter) {
    return true;
  }
  const candidates = tool.actionId && tool.actionId !== tool.originalToolName
    ? [tool.actionId, tool.originalToolName]
    : [tool.originalToolName];

  if (Array.isArray(filter.deny) && filter.deny.length > 0) {
    for (const pattern of filter.deny) {
      if (candidates.some((c) => matchesFilterPattern(c, pattern))) {
        return false;
      }
    }
  }

  if (Array.isArray(filter.allow)) {
    if (filter.allow.length === 0) {
      return false;
    }
    return filter.allow.some((pattern) =>
      candidates.some((c) => matchesFilterPattern(c, pattern))
    );
  }

  return true;
}

/**
 * 清洗并拷贝注解对象，避免共享外部可变引用或携带 undefined。
 */
function cloneAnnotations(
  rawAnnotations?: Record<string, JsonValue>
): Record<string, JsonValue> {
  if (!rawAnnotations || typeof rawAnnotations !== "object" || Array.isArray(rawAnnotations)) {
    return {};
  }
  const copy: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(rawAnnotations)) {
    if (value !== undefined) {
      copy[key] = structuredClone(value);
    }
  }
  return copy;
}

/**
 * 将单个上游的全部原始工具列表执行确定性归一化、过滤、溯源注解写入与碰撞检测。
 *
 * 同一上游内归一化后若出现重名碰撞，立即拒绝并抛出 UPSTREAM_TOOL_CONFLICT。
 */
export function normalizeUpstreamTools(
  upstreamName: string,
  rawTools: readonly UpstreamRawTool[],
  options: { toolFilter?: UpstreamToolFilter } = {}
): UpstreamNormalizedTool[] {
  const packageId = formatUpstreamPackageId(upstreamName);
  const seen = new Map<string, string>();
  const normalizedList: UpstreamNormalizedTool[] = [];

  for (const rawTool of rawTools) {
    if (!rawTool || typeof rawTool !== "object" || typeof rawTool.name !== "string") {
      throw new ActionDockError(
        INVALID_ACTION_ID,
        `Invalid tool entry received from upstream '${upstreamName}': missing string 'name'`
      );
    }

    const actionId = normalizeUpstreamToolName(rawTool.name);

    if (
      options.toolFilter &&
      !matchesUpstreamToolFilter(
        { actionId, originalToolName: rawTool.name },
        options.toolFilter
      )
    ) {
      continue;
    }

    const existingOriginal = seen.get(actionId);
    if (existingOriginal !== undefined) {
      throw new ActionDockError(
        UPSTREAM_TOOL_CONFLICT,
        `Upstream '${upstreamName}' has colliding tool names after normalization: '${existingOriginal}' and '${rawTool.name}' both normalize to '${actionId}'`,
        {
          upstreamName,
          packageId,
          actionId,
          conflictingTools: [existingOriginal, rawTool.name],
        }
      );
    }
    seen.set(actionId, rawTool.name);

    const mcpAnnotation: UpstreamToolMcpAnnotation = {
      upstreamName,
      packageId,
      originalToolName: rawTool.name,
      ...(rawTool.title ? { title: rawTool.title } : {}),
    };

    const annotations = cloneAnnotations(rawTool.annotations);
    annotations[UPSTREAM_MCP_ANNOTATION_KEY] = mcpAnnotation as unknown as JsonValue;

    normalizedList.push({
      actionId,
      originalToolName: rawTool.name,
      ...(rawTool.description !== undefined ? { description: rawTool.description } : {}),
      ...(rawTool.inputSchema !== undefined ? { inputSchema: structuredClone(rawTool.inputSchema) } : {}),
      ...(rawTool.outputSchema !== undefined ? { outputSchema: structuredClone(rawTool.outputSchema) } : {}),
      annotations,
    });
  }

  // 确定性排序：保证快照与摘要不随上游返回顺序漂移
  normalizedList.sort((a, b) => (a.actionId < b.actionId ? -1 : a.actionId > b.actionId ? 1 : 0));

  return normalizedList;
}

/** 从 Action 注解中读取上游原始工具名 */
export function getOriginalUpstreamToolName(
  annotations?: Record<string, unknown>
): string | undefined {
  if (!annotations || typeof annotations !== "object") {
    return undefined;
  }
  const mcpMeta = annotations[UPSTREAM_MCP_ANNOTATION_KEY];
  if (!mcpMeta || typeof mcpMeta !== "object") {
    return undefined;
  }
  const orig = (mcpMeta as Record<string, unknown>).originalToolName;
  return typeof orig === "string" && orig.length > 0 ? orig : undefined;
}
