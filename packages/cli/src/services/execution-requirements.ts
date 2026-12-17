import { collectPersistentHostRequirements, type SelectionPlan } from "@actiondock/builder";
import { hasRemoteActionBinding, loadActionBindings } from "@actiondock/core/project";

/**
 * 单次执行宿主可达的持久宿主要求（`ad validate` 静态诊断）。
 *
 * 只依据规划闭包内的 `uses` 声明做静态可达推导：有效策略不是 `required` 的本包动作都可能
 * 作为根调用在单次宿主前台执行（`direct` 默认前台，`prefer` 在确认没有共享实例时前台），
 * 其经 `uses` 到达的首个 `required` 动作在该宿主会被拒绝。可达不代表运行时必然执行，
 * 因此只产出 warning，不改变校验结论，也不导入动作模块、不安装依赖、不启动服务。
 *
 * 调用链在本地重新推导而不复用构建器的链路：校验需要的是「每个可单次执行的本包动作」
 * 到 `required` 动作的可达关系（构建器给的是闭包顶层到 `required` 的链路），
 * 并且要排除显式远端绑定的边、跳过已由 `required` 中间动作拦截的链路。
 */

type PlannedAction = SelectionPlan["actions"][number];

/** 单次执行宿主可达的 `required` 子动作 */
export interface OneShotHostRequirement {
  /** 可能在单次宿主执行的本包动作（调用链起点） */
  actionId: string;
  /** 起点的有效策略：direct 默认前台，prefer 在确认没有共享实例时前台 */
  execution: "direct" | "prefer";
  /** 经 `uses` 到达的 `required` 动作及其静态调用链 */
  required: Array<{
    actionId: string;
    executionSource: "action" | "package";
    chains: string[];
  }>;
}

/** 每个起点对同一 `required` 动作最多列出的调用链数，避免稠密依赖图撑爆提示 */
const MAX_CHAINS_PER_REQUIREMENT = 10;

/**
 * 收集闭包内每个可能单次执行的本包动作可达的 `required` 子动作。
 *
 * - `required` 集合复用构建器的 `collectPersistentHostRequirements`；
 * - 短引用只在调用方所属包内解析，跨包引用必须完全限定，与规划器解析规则一致；
 * - 调用方为本包且绑定文件中对该目标声明了远端绑定的边不计入（按原绑定执行）；
 * - 到达 `required` 动作后不再延伸：单次宿主在该处已被拒绝。
 */
export function collectOneShotHostRequirements(plan: SelectionPlan): OneShotHostRequirement[] {
  const requiredIds = new Set(
    collectPersistentHostRequirements(plan).map((requirement) => requirement.actionId)
  );
  if (requiredIds.size === 0) {
    return [];
  }

  const isLocal = (action: PlannedAction): boolean => !action.id.includes("/");
  const shortId = (action: PlannedAction): string =>
    isLocal(action) ? action.id : action.id.slice(action.id.lastIndexOf("/") + 1);
  const packageOf = (action: PlannedAction): string =>
    isLocal(action) ? plan.packageId : action.id.slice(0, action.id.lastIndexOf("/"));

  /** 判断调用方的 `uses` 引用是否指向目标动作 */
  const refersTo = (caller: PlannedAction, ref: string, target: PlannedAction): boolean => {
    if (ref.includes("/")) {
      return ref === target.id || (isLocal(target) && ref === `${plan.packageId}/${target.id}`);
    }
    return packageOf(caller) === packageOf(target) && ref === shortId(target);
  };

  /** 解析调用方 `uses` 中落在闭包内的目标动作（按动作去重）；远端绑定等不在闭包内的引用自然被跳过 */
  const targetsOf = (caller: PlannedAction): PlannedAction[] => {
    const targets: PlannedAction[] = [];
    const seen = new Set<string>();
    for (const ref of caller.uses || []) {
      const target = plan.actions.find(
        (candidate) => candidate.id !== caller.id && refersTo(caller, ref, candidate)
      );
      if (target && !seen.has(target.id)) {
        seen.add(target.id);
        targets.push(target);
      }
    }
    return targets;
  };

  // 绑定文件按需读取：只有存在 `required` 动作且需要判断本包调用边时才触碰绑定配置
  let bindings: ReturnType<typeof loadActionBindings> | undefined;
  const boundToRemote = (caller: PlannedAction, target: PlannedAction): boolean => {
    if (!isLocal(caller)) {
      return false;
    }
    bindings ??= loadActionBindings(plan.projectRoot);
    return hasRemoteActionBinding(
      bindings,
      isLocal(target) ? `${plan.packageId}/${target.id}` : target.id
    );
  };

  const results: OneShotHostRequirement[] = [];
  for (const start of plan.actions) {
    if (!isLocal(start) || requiredIds.has(start.id)) {
      continue;
    }
    const found = new Map<string, { executionSource: "action" | "package"; chains: string[] }>();
    const walk = (node: PlannedAction, path: string[], onPath: Set<string>): void => {
      for (const target of targetsOf(node)) {
        if (onPath.has(target.id) || boundToRemote(node, target)) {
          continue;
        }
        if (requiredIds.has(target.id)) {
          let entry = found.get(target.id);
          if (!entry) {
            entry = {
              executionSource: target.executionSource === "action" ? "action" : "package",
              chains: [],
            };
            found.set(target.id, entry);
          }
          if (entry.chains.length < MAX_CHAINS_PER_REQUIREMENT) {
            entry.chains.push([...path, target.id].map((id) => `'${id}'`).join(" -> "));
          }
          continue;
        }
        walk(target, [...path, target.id], new Set(onPath).add(target.id));
      }
    };
    walk(start, [start.id], new Set([start.id]));
    if (found.size > 0) {
      results.push({
        actionId: start.id,
        execution: start.execution === "prefer" ? "prefer" : "direct",
        required: Array.from(found, ([actionId, requirement]) => ({ actionId, ...requirement })),
      });
    }
  }
  return results;
}

/**
 * 渲染单条 validate warning：失败原因、涉及的 `required` 动作与调用链、可执行的修复方式。
 */
export function formatOneShotHostRequirementWarning(requirement: OneShotHostRequirement): string {
  const targets = requirement.required
    .map((item) => {
      const declaredOn =
        item.executionSource === "action" ? "declared on the action" : "declared on the package";
      return `'${item.actionId}' (execution 'required', ${declaredOn}); call chain: ${item.chains.join(", ")}`;
    })
    .join("; ");
  const when =
    requirement.execution === "prefer"
      ? "when run on a single-execution host (no shared instance available)"
      : "when run on a single-execution host";
  return (
    `Static uses reachability: '${requirement.actionId}' may call actions that require a persistent shared host ` +
    `${when}: ${targets}. Declare '${requirement.actionId}' as 'required', ` +
    `bind the dependency to an explicit remote profile, or run it with 'ad run ${requirement.actionId} --shared'; ` +
    `otherwise the sub-call is rejected with CAPABILITY_UNAVAILABLE.`
  );
}
