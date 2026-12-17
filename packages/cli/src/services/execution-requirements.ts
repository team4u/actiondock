import { listPersistentHostRequirements, type SelectionPlan } from "@actiondock/builder";
import { hasRemoteActionBinding, loadActionBindings } from "@actiondock/core/project";

/**
 * 单次执行宿主可达的持久宿主要求（`ad validate` 静态诊断）。
 *
 * 只依据规划闭包内的 `uses` 声明做静态可达推导：有效策略不是 `required` 的本包动作都可能
 * 作为根调用在单次宿主前台执行（`direct` 默认前台，`prefer` 在确认没有共享实例时前台），
 * 其经 `uses` 到达的首个 `required` 动作在该宿主会被拒绝。可达不代表运行时必然执行，
 * 因此只产出 warning，不改变校验结论，也不导入动作模块、不安装依赖、不启动服务。
 *
 * 可达判定用广度优先遍历（与动作数和 `uses` 边数成线性关系），每个 `required` 目标记录
 * 一条最短调用链；不枚举全部简单路径，稠密依赖图不会指数展开，可达目标也不会漏报。
 */

type PlannedAction = SelectionPlan["actions"][number];

/** 单次执行宿主可达的 `required` 子动作 */
export interface OneShotHostRequirement {
  /** 可能在单次宿主执行的本包动作（调用链起点） */
  actionId: string;
  /** 起点的有效策略：direct 默认前台，prefer 在确认没有共享实例时前台 */
  execution: "direct" | "prefer";
  /** 经 `uses` 到达的 `required` 动作及最短静态调用链 */
  required: Array<{
    actionId: string;
    executionSource: "action" | "package";
    chain: string;
  }>;
}

/**
 * 收集闭包内每个可能单次执行的本包动作可达的 `required` 子动作。
 *
 * - `required` 集合复用构建器的 `listPersistentHostRequirements`（不做调用链遍历）；
 * - 短引用只在调用方所属包内解析，跨包引用必须完全限定，与规划器解析规则一致；
 * - 调用方为本包且绑定文件中对该目标声明了远端绑定的边不计入（按原绑定执行）；
 * - 到达 `required` 动作后不再延伸：单次宿主在该处已被拒绝。
 */
export function collectOneShotHostRequirements(plan: SelectionPlan): OneShotHostRequirement[] {
  const requiredIds = new Set(listPersistentHostRequirements(plan).map((item) => item.actionId));
  if (requiredIds.size === 0) {
    return [];
  }

  const isOwn = (action: PlannedAction): boolean => !action.id.includes("/");
  const shortIdOf = (action: PlannedAction): string =>
    isOwn(action) ? action.id : action.id.slice(action.id.lastIndexOf("/") + 1);
  const packageOf = (action: PlannedAction): string =>
    isOwn(action) ? plan.packageId : action.id.slice(0, action.id.lastIndexOf("/"));

  /** 判断调用方的 `uses` 引用是否指向目标动作 */
  const refersTo = (caller: PlannedAction, ref: string, target: PlannedAction): boolean => {
    if (ref.includes("/")) {
      return ref === target.id || (isOwn(target) && ref === `${plan.packageId}/${target.id}`);
    }
    return packageOf(caller) === packageOf(target) && ref === shortIdOf(target);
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
    if (!isOwn(caller)) {
      return false;
    }
    bindings ??= loadActionBindings(plan.projectRoot);
    return hasRemoteActionBinding(bindings, isOwn(target) ? `${plan.packageId}/${target.id}` : target.id);
  };

  const results: OneShotHostRequirement[] = [];
  for (const start of plan.actions) {
    if (!isOwn(start) || requiredIds.has(start.id)) {
      continue;
    }
    // 广度优先：parent 记录首次到达的中介动作，据此还原到目标的最短调用链
    const parent = new Map<string, PlannedAction>();
    const reached = new Map<string, { executionSource: "action" | "package"; chain: string }>();
    const visited = new Set<string>([start.id]);
    const queue: PlannedAction[] = [start];
    while (queue.length > 0) {
      const node = queue.shift()!;
      const pathToNode: string[] = [];
      for (let cursor: PlannedAction | undefined = node; cursor && cursor.id !== start.id; cursor = parent.get(cursor.id)) {
        pathToNode.unshift(cursor.id);
      }
      for (const target of targetsOf(node)) {
        if (boundToRemote(node, target)) {
          continue;
        }
        if (requiredIds.has(target.id)) {
          if (!reached.has(target.id)) {
            reached.set(target.id, {
              executionSource: target.executionSource === "action" ? "action" : "package",
              chain: [start.id, ...pathToNode, target.id].map((id) => `'${id}'`).join(" -> "),
            });
          }
          continue;
        }
        if (!visited.has(target.id)) {
          visited.add(target.id);
          parent.set(target.id, node);
          queue.push(target);
        }
      }
    }
    if (reached.size > 0) {
      results.push({
        actionId: start.id,
        execution: start.execution === "prefer" ? "prefer" : "direct",
        required: Array.from(reached, ([actionId, item]) => ({ actionId, ...item })),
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
      return `'${item.actionId}' (execution 'required', ${declaredOn}); call chain: ${item.chain}`;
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
