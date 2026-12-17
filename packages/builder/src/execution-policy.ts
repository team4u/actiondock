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

/**
 * 每个 `required` 动作最多列出的调用链数。
 * 调用链只用于诊断展示，判定本身只看闭包内是否存在 `required` 动作；
 * 稠密依赖图的简单路径数会指数展开，按链数封顶同时限制遍历规模，不丢任何必拒绝动作。
 */
export const PERSISTENT_HOST_REQUIREMENT_CHAIN_LIMIT = 10;

type PlannedAction = SelectionPlan["actions"][number];

/** 闭包内要求持久宿主的动作 */
export interface PersistentHostRequirement {
  /** 动作标识（自有动作为短标识，外部动作为完全限定标识） */
  actionId: string;
  /** 有效策略来源：动作声明或包声明 */
  executionSource: "action" | "package";
  /** 从闭包内顶层动作到该动作的调用链；被直接选中时仅含自身，环路在不重复节点处截断 */
  chains: string[];
  /** 调用链超过上限被截断时出现 */
  chainsTruncated?: true;
}

/** 判断动作是否为当前包的自有动作（短标识；外部动作为完全限定标识） */
function isOwnAction(action: PlannedAction): boolean {
  return !action.id.includes("/");
}

function shortIdOf(action: PlannedAction): string {
  return isOwnAction(action) ? action.id : action.id.slice(action.id.lastIndexOf("/") + 1);
}

function packageOf(action: PlannedAction, plan: SelectionPlan): string {
  return isOwnAction(action) ? plan.packageId : action.id.slice(0, action.id.lastIndexOf("/"));
}

/**
 * 判断调用方的 `uses` 引用是否指向目标动作。
 * 短引用只在调用方所属包内解析（外部包动作的同名短引用不指向本包动作），跨包引用必须完全限定。
 */
function refersToAction(
  caller: PlannedAction,
  ref: string,
  target: PlannedAction,
  plan: SelectionPlan
): boolean {
  if (ref.includes("/")) {
    return ref === target.id || (isOwnAction(target) && ref === `${plan.packageId}/${target.id}`);
  }
  return packageOf(caller, plan) === packageOf(target, plan) && ref === shortIdOf(target);
}

/**
 * 列出闭包内有效策略为 `required` 的动作，不做调用链遍历。
 * 供只需要判定与计数的诊断（如 `ad validate`）复用，避免为取集合先展开全量调用链。
 */
export function listPersistentHostRequirements(
  plan: SelectionPlan
): Array<Pick<PersistentHostRequirement, "actionId" | "executionSource">> {
  return plan.actions
    .filter((action) => action.execution === "required")
    .map((action) => ({
      actionId: action.id,
      executionSource: action.executionSource === "action" ? "action" : "package",
    }));
}

/**
 * 收集规划闭包内有效策略为 `required` 的动作及调用链。
 * 调用链按 `uses` 静态可达关系从 `required` 动作反向推导到顶层动作，
 * 仅供诊断提示，不改变执行位置；每个动作最多列出 `maxChains` 条并标记截断。
 */
export function collectPersistentHostRequirements(
  plan: SelectionPlan,
  options: { maxChains?: number } = {}
): PersistentHostRequirement[] {
  const maxChains = options.maxChains ?? PERSISTENT_HOST_REQUIREMENT_CHAIN_LIMIT;
  const byId = new Map(plan.actions.map((action) => [action.id, action]));
  const callersOf = (target: PlannedAction): PlannedAction[] =>
    plan.actions.filter(
      (candidate) =>
        candidate.id !== target.id &&
        (candidate.uses || []).some((ref) => refersToAction(candidate, ref, target, plan))
    );

  return listPersistentHostRequirements(plan).map((requirement) => {
    const chains: string[] = [];
    let truncated = false;
    // 反向遍历只走简单路径：已在本条路径上的调用方不再展开，环路在成环处收口为一条链
    const walk = (currentId: string, suffix: string[], onPath: Set<string>): void => {
      if (chains.length >= maxChains) {
        truncated = true;
        return;
      }
      const callers = callersOf(byId.get(currentId)!).filter((caller) => !onPath.has(caller.id));
      if (callers.length === 0) {
        chains.push([currentId, ...suffix].join(" -> "));
        return;
      }
      for (const caller of callers) {
        walk(caller.id, [currentId, ...suffix], new Set(onPath).add(currentId));
      }
    };
    walk(requirement.actionId, [], new Set([requirement.actionId]));
    return {
      ...requirement,
      chains,
      ...(truncated ? { chainsTruncated: true as const } : {}),
    };
  });
}

/** 单次执行交付拒绝的机器可读详情 */
export interface PersistentHostRequirementDetails {
  /** 失败发生在构建阶段，尚未派发任何业务请求 */
  phase: "build";
  /** 包标识 */
  packageId: string;
  /** 交付形态：Node 目录型交付或 Node 目录型技能导出 */
  delivery: SingleExecutionDelivery;
  /** 要求持久宿主的动作、声明位置与调用链（链数超上限时截断并标记） */
  actions: Array<{
    actionId: string;
    executionSource: "action" | "package";
    chains: string[];
    chainsTruncated?: true;
  }>;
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
      ...(requirement.chainsTruncated ? { chainsTruncated: true as const } : {}),
    })),
  };
  const actionLines = requirements
    .map((requirement) => {
      const declaredOn =
        requirement.executionSource === "action" ? "declared on the action" : "declared on the package";
      const chains = requirement.chains.map((chain) => `'${chain}'`).join(", ");
      const omitted = requirement.chainsTruncated ? " (more chains omitted)" : "";
      return `- '${requirement.actionId}' (execution 'required', ${declaredOn}); call chains: ${chains}${omitted}`;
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
