/**
 * 宿主调用链鉴权器：子调用目标解析与调用链授权的单一事实源。
 *
 * 从 DefaultActionDockHost 迁出的鉴权职责：
 * - 目标解析（裸引用消歧、绑定覆盖、远程绑定三路装配）；
 * - 跨包 uses 依赖声明校验与调用深度、环路、子运行配额三重校验；
 * Host 执行主链仅保留编排与本地/远程双路径分发。
 */
import type { ActionInvokeOptions, ActionRef } from "@actiondock/sdk";
import type { PackageRuntime } from "../package/types";
import type { InvocationContext } from "../invocation/types";
import type { InvocationPolicy } from "../invocation/policy";
import { resolveActionBinding, type ActionBindings } from "../invocation/bindings";
import { parseActionRef } from "../catalog/resolve-action";
import { resolveAction } from "../catalog";
import type { ActionCatalog, PackageGraph } from "../catalog";
import type { HostRuntimeRegistry } from "./runtime-registry";
import { packageNotFoundMessage } from "./routing";
import {
  ActionDockError,
  ACTION_SUBRUN_LIMIT,
  INVALID_ACTION_REF,
  PACKAGE_NOT_FOUND,
} from "../errors";

/** 鉴权器构造选项：宿主注入的装配依赖。 */
export interface HostInvocationAuthorizerOptions {
  /** 调用链鉴权策略（深度、环路、配额与 uses 授权单一事实源）。 */
  policy: InvocationPolicy;
  /** 运行时注册表（目标解析与外部目标装配）。 */
  registry: HostRuntimeRegistry;
  /** 平台调用目标解析钩子（绑定覆盖装配，可选）。 */
  resolveInvocationTargetOverride?: (
    actionRef: { packageId: string; actionId: string },
    options: ActionInvokeOptions | undefined,
    context: { packageId: string; actionId: string | undefined }
  ) => { runtime: PackageRuntime; scope?: string; requiresExplicitUses?: boolean } | undefined;
  /** 加载失败链接包诊断（包未找到错误消息透传）。 */
  failedLinkedPackages: ReadonlyMap<string, { path: string; error: string }>;
}

/** 目标解析结果：规范化目标标识、目标运行时与远程配置上下文。 */
export interface ResolvedInvocationTarget {
  targetPackageId: string;
  targetActionId: string;
  targetRuntime: PackageRuntime | undefined;
  targetScope: string | undefined;
  isRemote: boolean;
  remoteProfile: string | undefined;
  requiresExplicitUses: boolean;
}

/**
 * 宿主调用链鉴权器。
 * 全部方法为纯装配与校验操作，不触发网络与执行调用链。
 */
export class HostInvocationAuthorizer {
  private readonly options: HostInvocationAuthorizerOptions;

  constructor(options: HostInvocationAuthorizerOptions) {
    this.options = options;
  }

  /**
   * 阶段函数：解析子调用目标（裸引用消歧、绑定覆盖、远程绑定三路装配）。
   * 返回规范化目标标识、目标运行时（本地路径）、远程配置与可见性上下文。
   */
  resolveTarget(args: {
    callerRuntime: PackageRuntime;
    childAction: ActionRef | string;
    context: InvocationContext;
    options?: ActionInvokeOptions;
    graph: PackageGraph;
    catalog: ActionCatalog;
  }): ResolvedInvocationTarget {
    const { callerRuntime, childAction, context, options, graph, catalog } = args;
    const registry = this.options.registry;
    const parsed = parseActionRef(childAction);
    // 裸引用仍由既有解析器消歧；远端专属依赖须使用完全限定引用。
    const localResolved = parsed.packageId ? undefined : resolveAction(childAction, {
      caller: callerRuntime.packageId,
      graph,
      catalog,
    });
    const targetPackageId = parsed.packageId ?? localResolved!.package.id;
    const targetActionId = parsed.actionId;
    const canonicalRef = `${targetPackageId}/${targetActionId}`;
    const canonicalActionRef = { packageId: targetPackageId, actionId: targetActionId };
    const callerBindings = registry.bindingsOf(callerRuntime.packageId);
    const isNamedTarget = Boolean(options?.binding && options.binding !== "default");

    // 目标装配是同步解析，不在此引入另一条执行或网络调用链。
    const targetOverride = this.options.resolveInvocationTargetOverride?.(
      canonicalActionRef,
      options,
      {
        packageId: callerRuntime.packageId,
        actionId: context.caller?.actionId,
      }
    );

    let targetRuntime: PackageRuntime | undefined;
    let targetScope: string | undefined;
    let isRemote = false;
    let remoteProfile: string | undefined;

    if (targetOverride) {
      if (targetOverride.runtime.packageId !== targetPackageId) {
        throw new ActionDockError(
          INVALID_ACTION_REF,
          `Invocation target packageId mismatch: expected '${targetPackageId}', got '${targetOverride.runtime.packageId}'`
        );
      }
      targetRuntime = targetOverride.runtime;
      targetScope = targetOverride.scope ?? (isNamedTarget ? `binding:${options?.binding}` : undefined);
      registry.registerExtraRuntime(targetRuntime, targetScope);
    } else {
      // 没有绑定的旧调用不引入额外的清单命名约束，保持编程式 Runtime 兼容。
      const binding = this.resolveCallerBinding(callerBindings, canonicalRef, options);
      if (binding?.type === "remote") {
        isRemote = true;
        remoteProfile = binding.profile;
        targetScope = `profile:${binding.profile}`;
      } else {
        isRemote = false;
        if (!localResolved) {
          resolveAction(childAction, { caller: callerRuntime.packageId, graph, catalog });
        }
        const isLogicalSamePackage = targetPackageId === callerRuntime.packageId;
        targetRuntime = isLogicalSamePackage ? callerRuntime : registry.getRuntime(targetPackageId);
        if (targetRuntime) targetScope = registry.scopeOf(targetRuntime);
        if (!targetRuntime) {
          throw new ActionDockError(PACKAGE_NOT_FOUND, packageNotFoundMessage(targetPackageId, this.options.failedLinkedPackages));
        }
      }
    }

    const requiresExplicitUses = Boolean(
      isRemote ||
      targetOverride?.requiresExplicitUses ||
      (isNamedTarget && targetOverride !== undefined)
    );

    return { targetPackageId, targetActionId, targetRuntime, targetScope, isRemote, remoteProfile, requiresExplicitUses };
  }

  /** 解析调用方绑定目标（显式 binding 名或 default；无绑定历史时返回 undefined）。 */
  private resolveCallerBinding(
    callerBindings: ActionBindings,
    canonicalRef: string,
    options: ActionInvokeOptions | undefined
  ): { type: "local" } | { type: "remote"; profile: string } | undefined {
    if (options?.binding !== undefined || Object.hasOwn(callerBindings, canonicalRef)) {
      return resolveActionBinding(callerBindings, canonicalRef, options?.binding);
    }
    return undefined;
  }

  /**
   * 阶段函数：跨包 uses 依赖声明校验（统一委托 InvocationPolicy 单一事实源）。
   */
  async authorizeUsesDeclaration(args: {
    callerRuntime: PackageRuntime;
    context: InvocationContext;
    targetPackageId: string;
    targetActionId: string;
    requiresExplicitUses: boolean;
    isLogicalSamePackage: boolean;
  }): Promise<void> {
    const { callerRuntime, context, targetPackageId, targetActionId, requiresExplicitUses, isLogicalSamePackage } = args;
    if (isLogicalSamePackage && !requiresExplicitUses) {
      return;
    }
    let declaredUses = context.caller?.declaredUses;
    if (!declaredUses) {
      try {
        const callerSpec = await callerRuntime.describeAction(context.caller?.actionId || "");
        declaredUses = callerSpec.uses;
      } catch {
        // 忽略规范提取异常
      }
    }
    const authErr = this.options.policy.checkUsesAuthorization(
      {
        packageId: callerRuntime.packageId,
        actionId: context.caller?.actionId || "",
        declaredUses,
      },
      {
        packageId: targetPackageId,
        actionId: targetActionId,
        requiresExplicitUses,
      },
      this.options.registry.currentGraph
    );
    if (authErr) {
      const hint = (authErr.details as any)?.hint;
      const msg = hint ? `${authErr.message}\n${hint}` : authErr.message;
      throw new ActionDockError(authErr.code, msg, authErr.details, undefined, hint);
    }
  }

  /**
   * 阶段函数：调用深度、环路死锁与子运行配额三重校验（统一委托 InvocationPolicy）。
   * 返回环路检测给出的下一个调用栈键。
   */
  authorizeCallChainAndAcquireQuota(args: {
    callerRuntime: PackageRuntime;
    context: InvocationContext;
    targetPackageId: string;
    targetActionId: string;
    targetScope: string | undefined;
  }): string {
    const { callerRuntime, context, targetPackageId, targetActionId, targetScope } = args;
    // 调用嵌套深度限制校验
    const depthErr = this.options.policy.checkCallDepth(
      context.callStack,
      targetActionId,
      context.maxCallDepth
    );
    if (depthErr) {
      throw new ActionDockError(depthErr.code, depthErr.message, depthErr.details);
    }

    // 调用链环路死锁检测
    const cycle = this.options.policy.checkCycle(
      context.callStack,
      targetActionId,
      targetPackageId,
      callerRuntime.packageId,
      targetScope
    );
    if (cycle.error) {
      throw new ActionDockError(cycle.error.code, cycle.error.message, cycle.error.details);
    }

    // 针对根运行的并发子任务配额校验与申请
    const rootRunId = context.rootRunId;
    const quotaErr = this.options.policy.checkSubRunQuota(rootRunId);
    if (quotaErr) {
      throw new ActionDockError(quotaErr.code, quotaErr.message, quotaErr.details);
    }
    if (!this.options.policy.acquireSubRun(rootRunId)) {
      throw new ActionDockError(
        ACTION_SUBRUN_LIMIT,
        `Maximum concurrent sub-runs (${this.options.policy.maxSubRuns}) reached`,
        { limit: this.options.policy.maxSubRuns }
      );
    }
    return cycle.callKey;
  }
}
