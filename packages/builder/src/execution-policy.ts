import { ActionDockError, CAPABILITY_UNAVAILABLE } from "@actiondock/core";
import type { SelectionPlan } from "./types";

/**
 * 单次执行交付的执行要求判定。
 *
 * Node 目录型交付（`ad build`、Node 模式技能导出）只有一次性宿主，
 * 无法承载有效策略为 `required` 的动作，也无法在运行中满足对 `required`
 * 子调用的宿主要求；构建阶段即拒绝并列出调用链，避免安装后才发现无法使用。
 * 经显式远端绑定解析的依赖不在本地闭包内，按原绑定执行，不受本判定影响。
 */

/** 单次执行交付形态（错误 details 标明交付形式） */
export type SingleExecutionDelivery = "node-directory" | "node-skill";

/** 闭包内要求持久宿主的动作及其调用链 */
export interface PersistentHostRequirement {
  /** 动作标识（自有动作为短标识，外部动作为完全限定标识） */
  actionId: string;
  /** 有效策略来源：动作声明或包声明 */
  executionSource: "action" | "package";
  /** 从闭包内顶层动作到该动作的调用链；被直接选中时仅含自身 */
  chains: string[];
}

/** 判断 uses 引用是否指向目标动作（短标识或当前包前缀的完全限定标识） */
function refersToAction(ref: string, actionId: string, packageId: string): boolean {
  return ref === actionId || ref === packageId + "/" + actionId;
}

/**
 * 收集规划闭包内有效策略为 `required` 的动作及调用链。
 * 调用链按 `uses` 静态可达关系推导，仅供诊断提示，不改变执行位置。
 */
export function collectPersistentHostRequirements(plan: SelectionPlan): PersistentHostRequirement[] {
  const actions = plan.actions;
  const callersOf = (actionId: string): string[] =>
    actions
      .filter((candidate) => (candidate.uses || []).some((ref) => refersToAction(ref, actionId, plan.packageId)))
      .map((candidate) => candidate.id);

  const buildChains = (actionId: string, visited: Set<string>): string[] => {
    const callers = callersOf(actionId);
    if (callers.length === 0) {
      return [actionId];
    }
    const chains: string[] = [];
    for (const caller of callers) {
      if (visited.has(actionId)) {
        chains.push(`${caller} -> ${actionId}`);
        continue;
      }
      for (const prefix of buildChains(caller, new Set([...visited, actionId]))) {
        chains.push(`${prefix} -> ${actionId}`);
      }
    }
    return chains;
  };

  const requirements: PersistentHostRequirement[] = [];
  for (const action of actions) {
    if (action.execution !== "required") {
      continue;
    }
    requirements.push({
      actionId: action.id,
      executionSource: action.executionSource === "action" ? "action" : "package",
      chains: buildChains(action.id, new Set()),
    });
  }
  return requirements;
}

/** 单次执行交付拒绝的机器可读详情 */
export interface PersistentHostRequirementDetails {
  /** 失败发生在构建阶段，尚未派发任何业务请求 */
  phase: "build";
  /** 包标识 */
  packageId: string;
  /** 交付形态：Node 目录型交付或 Node 目录型技能导出 */
  delivery: SingleExecutionDelivery;
  /** 要求持久宿主的动作、声明位置与调用链 */
  actions: Array<{ actionId: string; executionSource: "action" | "package"; chains: string[] }>;
}

/**
 * 断言单次执行交付的闭包不含 `required` 动作，否则在创建任何产物前拒绝。
 * 复用宿主能力错误码 CAPABILITY_UNAVAILABLE，details 标明动作与交付形式。
 */
export function assertSingleExecutionDeliverable(
  plan: SelectionPlan,
  options: { delivery: SingleExecutionDelivery }
): void {
  const requirements = collectPersistentHostRequirements(plan);
  if (requirements.length === 0) {
    return;
  }
  const details: PersistentHostRequirementDetails = {
    phase: "build",
    packageId: plan.packageId,
    delivery: options.delivery,
    actions: requirements.map((requirement) => ({
      actionId: requirement.actionId,
      executionSource: requirement.executionSource,
      chains: requirement.chains,
    })),
  };
  const actionLines = requirements
    .map((requirement) => {
      const declaredOn =
        requirement.executionSource === "action" ? "declared on the action" : "declared on the package";
      const chains = requirement.chains.map((chain) => `'${chain}'`).join(", ");
      return `- '${requirement.actionId}' (execution 'required', ${declaredOn}); call chains: ${chains}`;
    })
    .join("\n");
  const deliveryLabel =
    options.delivery === "node-skill" ? "Node directory skill export" : "Node directory build";
  throw new ActionDockError(
    CAPABILITY_UNAVAILABLE,
    `Single-execution host cannot host actions that require a persistent shared host (${deliveryLabel} of '${plan.packageId}'):\n${actionLines}`,
    details,
    undefined,
    "Export a source skill (ad export skill) to keep the execution policy, or run these actions through a host that supports shared execution (ad run <action> --shared). A 'required' dependency reached through a sub-call must be bound to an explicit remote profile, or its caller must also run on a shared-capable host."
  );
}
