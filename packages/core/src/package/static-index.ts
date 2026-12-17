import type { ActionDefinition } from "@actiondock/sdk";
import { resolve } from "node:path";
import { ActionDockError, PROTOCOL_UNSUPPORTED } from "../errors";
import {
  ACTION_EXECUTION_POLICIES,
  ACTION_SESSION_ROLES,
  isActionExecutionPolicy,
  isActionSessionRole,
  resolveExecutionPolicy,
} from "../project/manifest";
import { aggregatePackagePlaybooks } from "../project/playbook-aggregate";
import type { ActionExecutionPolicySource, ProjectConfig } from "../project/types";
import type { ActionSpec, PlaybookSpec } from "./types";

/**
 * 静态清单索引构建入参：同一包的全部静态事实来源。
 * 入参不可变（同实例内复用解析结果的前提），字段与 App 实例的运行时只读状态一一对应。
 */
export interface StaticIndexInput {
  /** 包根目录（缺省时仅聚合配置与内存注入来源） */
  packageRoot?: string;
  /** 包唯一标识 */
  packageId: string;
  /** 项目配置（规范化清单配置快照，单一事实源） */
  projectConfig: ProjectConfig;
}

/** Action 索引构建入参：静态事实来源之上叠加内存注入的 Action 定义集合 */
export interface StaticActionIndexInput extends StaticIndexInput {
  /** 内存显式注入的 Action 定义集合 */
  actionsMap: ReadonlyMap<string, ActionDefinition>;
}

/**
 * 清单对指定动作的有效执行策略投影。
 * 求值委托 project/manifest 的唯一 resolveExecutionPolicy（动作声明、包声明、direct），
 * 非法声明在此显式抛出 MANIFEST_INVALID，严禁静默回落为 direct。
 */
function projectExecutionPolicy(
  projectConfig: ProjectConfig,
  actionId: string
): Pick<ActionSpec, "execution" | "executionSource"> {
  const { execution, source } = resolveExecutionPolicy(projectConfig, actionId);
  return { execution, executionSource: source };
}

/** 有效执行策略来源的合法取值（与 project/types 的 ActionExecutionPolicySource 对齐） */
const EXECUTION_POLICY_SOURCES: readonly ActionExecutionPolicySource[] = ["action", "package", "default"];

/** 远端 Action 投影中与执行策略和会话角色相关的原始字段 */
export interface RemoteActionMetadataFields {
  execution?: unknown;
  executionSource?: unknown;
  session?: unknown;
}

/**
 * 读取远端 Action 投影携带的执行策略与会话角色字段（远端端口的单一调用入口）。
 *
 * 旧服务未携带这些字段时返回空投影，消费方按 direct 且无会话角色处理；
 * 新服务总是成对携带 execution 与 executionSource，只携带其一或取值非法时抛 PROTOCOL_UNSUPPORTED；
 * session 存在时必须是合法的会话角色。不把未校验的值当作有效元数据向宿主能力检查传播。
 */
export function readRemoteActionMetadata(
  raw: RemoteActionMetadataFields,
  actionRef: string
): Pick<ActionSpec, "execution" | "executionSource" | "session"> {
  const { execution, executionSource, session } = raw;
  if (execution === undefined && executionSource === undefined && session === undefined) {
    return {};
  }

  if (execution !== undefined || executionSource !== undefined) {
    if (!isActionExecutionPolicy(execution)) {
      throw new ActionDockError(
        PROTOCOL_UNSUPPORTED,
        `Remote action '${actionRef}' declares an invalid 'execution' policy: received '${String(execution)}', expected ${ACTION_EXECUTION_POLICIES.map((p) => `'${p}'`).join(", ")}`,
        { field: "execution", actionRef }
      );
    }
    if (!EXECUTION_POLICY_SOURCES.includes(executionSource as ActionExecutionPolicySource)) {
      throw new ActionDockError(
        PROTOCOL_UNSUPPORTED,
        `Remote action '${actionRef}' declares an invalid 'executionSource': received '${String(executionSource)}', expected ${EXECUTION_POLICY_SOURCES.map((s) => `'${s}'`).join(", ")}`,
        { field: "executionSource", actionRef }
      );
    }
  }

  if (session !== undefined && !isActionSessionRole(session)) {
    throw new ActionDockError(
      PROTOCOL_UNSUPPORTED,
      `Remote action '${actionRef}' declares an invalid 'session' role: received '${String(session)}', expected ${ACTION_SESSION_ROLES.map((r) => `'${r}'`).join(", ")}`,
      { field: "session", actionRef }
    );
  }

  return {
    ...(execution !== undefined
      ? { execution, executionSource: executionSource as ActionExecutionPolicySource }
      : {}),
    ...(session !== undefined ? { session } : {}),
  };
}

/**
 * 静态读取并聚合指定包的 Action 规范索引。
 * 不产生全量模块导入与执行副作用。
 *
 * 聚合优先级（后者覆盖前者同名字段，缺省字段回退前者）：
 * - 项目清单配置快照中声明的 actions（单一事实源）；
 * - 内存显式注入的 Action 定义（保留清单层解析出的 entry 与 filePath）。
 *
 * 每个条目都附带按清单求值的有效 execution 与 executionSource，
 * 旧版或缺省版本清单、内存注入动作与外部虚拟包均得到 direct / default；
 * 仅第三版清单动作项声明的 session 会话角色按原值投影。
 */
export function buildStaticActionMap(input: StaticActionIndexInput): Map<string, ActionSpec> {
  const { packageRoot, packageId, projectConfig, actionsMap } = input;
  const map = new Map<string, ActionSpec>();

  // 读取规范化清单配置快照中声明的 actions
  const rawActions = projectConfig?.actions;
  if (typeof rawActions === "object" && rawActions !== null) {
    for (const [id, item] of Object.entries(rawActions as Record<string, any>)) {
      map.set(id, {
        id,
        packageId,
        description: item.description,
        inputSchema: item.inputSchema,
        outputSchema: item.outputSchema,
        annotations: item.annotations,
        tags: item.tags ? [...item.tags] : [],
        uses: item.uses ? [...item.uses] : [],
        entry: item.entry,
        filePath: item.entry && packageRoot ? resolve(packageRoot, item.entry) : undefined,
        ...projectExecutionPolicy(projectConfig, id),
        // 会话角色只来自动作项声明（无包级缺省），旧清单与内存注入动作不会携带
        ...(item.session !== undefined ? { session: item.session } : {}),
      });
    }
  }

  // 读取内存显式注入的 Action 定义
  for (const [id, act] of actionsMap) {
    // 若为当前包完全限定名别名（例如 "pkgId/actionId"），跳过以防与短名 action 重复
    if (id.startsWith(`${packageId}/`)) {
      const shortId = id.slice(packageId.length + 1);
      if (actionsMap.has(shortId) || map.has(shortId)) {
        continue;
      }
    }
    const base = map.get(id);
    const actObj = act as any;
    map.set(id, {
      id,
      packageId,
      description: actObj.description ?? base?.description,
      inputSchema: actObj.inputSchema ?? base?.inputSchema,
      outputSchema: actObj.outputSchema ?? base?.outputSchema,
      annotations: actObj.annotations ?? base?.annotations,
      tags: actObj.tags ? [...actObj.tags] : base?.tags,
      uses: actObj.uses ? [...actObj.uses] : base?.uses,
      entry: base?.entry,
      filePath: base?.filePath,
      ...projectExecutionPolicy(projectConfig, id),
      ...(base?.session !== undefined ? { session: base.session } : {}),
    });
  }

  return map;
}

/**
 * 静态读取并聚合指定包的 Playbook 规范索引。
 *
 * 聚合逻辑（磁盘规程扫描 + 清单声明合并 + 内容回退读盘）委托
 * project/playbook-aggregate 单一事实源；本函数仅做静态索引视图的
 * 可见性包装（补充 packageId 归属字段）。
 */
export function buildStaticPlaybookMap(input: StaticIndexInput): Map<string, PlaybookSpec> {
  const { packageRoot, packageId, projectConfig } = input;
  const aggregated = aggregatePackagePlaybooks({
    projectRoot: packageRoot,
    manifest: projectConfig,
    warnLabel: packageId,
  });

  const map = new Map<string, PlaybookSpec>();
  for (const [id, def] of aggregated) {
    map.set(id, {
      id: def.id,
      packageId,
      description: def.description,
      actions: def.actions,
      content: def.content,
      filePath: def.filePath,
    });
  }
  return map;
}
