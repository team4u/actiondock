import {
  createActionDock,
  ActionDockError,
  ACTION_FAILED,
  type ActionDockService,
  type ProjectConfig,
} from "@actiondock/core";
import type { EventSink, RuntimePlatform, RuntimeStorage } from "@actiondock/core/package";
import { parseActionRef } from "@actiondock/core/graph";
import type { ActionDefinition, Logger } from "@actiondock/sdk";
import { defineAction } from "@actiondock/sdk";
import type { MockActionInvoker, MockActionContract } from "./actions";

/**
 * 测试包构建上下文：包结构组装所需的全部依赖输入。
 */
export interface TestPackageBuildContext {
  /** 根包标识 */
  packageId: string;
  /** 外部注入的项目静态配置元数据 */
  projectConfig?: ProjectConfig;
  /** 根包运行时配置覆写字典 */
  configOverrides?: Record<string, unknown>;
  /** 已注册的 Action 动作映射（含短引用与规范化引用） */
  actionsMap: ReadonlyMap<string, ActionDefinition>;
  /** Action 调用模拟器（提供已登记的包元数据与默认规则） */
  actionsMock: MockActionInvoker;
  /** 跨包共享的运行时存储（非接管视图） */
  sharedStorage: RuntimeStorage;
  /** 跨包共享的日志记录器 */
  logger: Logger;
}

/**
 * 组装后的测试包结构：根包与依赖包描述列表及参与绑定的包标识集合。
 */
export interface BuiltTestPackages {
  /** 传给 createActionDock 的包描述列表 */
  packagesList: Record<string, unknown>[];
  /** 参与调用方绑定隔离的包标识（含根包） */
  boundPackageIds: string[];
}

/**
 * 测试包结构装配纯函数。
 *
 * 将已注册 Action 映射与 Mock 登记元数据组装为 createActionDock 所需的包描述列表：
 * - 根包动作合并 projectConfig 声明的 uses 元数据
 * - actionsMock 中登记的动作按 default 规则或缺席补位生成替身 Action
 * - 依赖包按根包依赖占位描述承接替身动作
 *
 * 不产生副作用，重复调用返回全新结构。
 */
export function buildTestPackages(ctx: TestPackageBuildContext): BuiltTestPackages {
  const { packageId, actionsMock, sharedStorage, logger } = ctx;

  const packageActionsMap = new Map<string, Record<string, ActionDefinition>>();
  packageActionsMap.set(packageId, {});

  for (const [k, v] of ctx.actionsMap) {
    if (k.includes("/")) {
      const parsed = parseActionRef(k);
      const pkg = parsed.packageId!;
      const actId = parsed.actionId;
      if (pkg !== packageId && !packageActionsMap.has(pkg)) {
        packageActionsMap.set(pkg, {});
      }
      packageActionsMap.get(pkg === packageId ? packageId : pkg)![actId] = v;
    } else {
      packageActionsMap.get(packageId)![k] = v;
    }
  }

  // 将 actionsMock 中已登记的元数据与默认规则替身纳入包结构，
  // 使未绑定 default 模拟优先复用真实注册的替身 Action，且短引用走既有 resolveAction 消歧
  for (const [canonicalRef, spec] of actionsMock.getActionSpecs()) {
    const pkg = spec.packageId;
    const actId = spec.actionId;
    if (!packageActionsMap.has(pkg)) {
      packageActionsMap.set(pkg, {});
    }
    const pkgMap = packageActionsMap.get(pkg)!;
    const hasDefaultRule = actionsMock.hasRule(canonicalRef, "default");
    const existingAct = pkgMap[actId];

    if (hasDefaultRule) {
      const existingContract = existingAct
        ? {
            inputSchema: (existingAct as any).inputSchema ?? (existingAct as any).contract?.inputSchema,
            outputSchema: (existingAct as any).outputSchema ?? (existingAct as any).contract?.outputSchema,
          }
        : undefined;
      const explicit = actionsMock.getContract(canonicalRef, "default");
      const contract = {
        inputSchema: explicit?.inputSchema ?? existingContract?.inputSchema,
        outputSchema: explicit?.outputSchema ?? existingContract?.outputSchema,
        uses: explicit?.uses ?? existingAct?.uses,
      };
      pkgMap[actId] = defineAction({
        id: actId,
        inputSchema: contract?.inputSchema,
        outputSchema: contract?.outputSchema,
        uses: contract?.uses,
        run: async (inVal, execCtx) => {
          return actionsMock.handleInvocation(canonicalRef, "default", inVal, execCtx);
        },
      });
    } else if (!existingAct) {
      // 仅注册了具名 Mock（如 primary/fallback），生成契约占位替身 Action，
      // 使该包纳入 graph 与 catalog；若直接以 default 调用则明确失败
      const contract = spec.contract;
      pkgMap[actId] = defineAction({
        id: actId,
        inputSchema: contract?.inputSchema,
        outputSchema: contract?.outputSchema,
        run: async () => {
          throw new ActionDockError(
            ACTION_FAILED,
            `Action '${canonicalRef}' only has named mock bindings registered, default binding is not available`
          );
        },
      });
    }
  }

  const depPackages = Array.from(packageActionsMap.keys()).filter((p) => p !== packageId);
  const rootDeps: Record<string, string> = {};
  for (const dep of depPackages) {
    rootDeps[dep] = "*";
  }

  const packageActionSpecs: Record<string, { entry: string; uses?: string[] }> = {
    ...(ctx.projectConfig?.actions as any),
  };
  for (const [actId, actDef] of Object.entries(packageActionsMap.get(packageId) || {})) {
    const existing = packageActionSpecs[actId] || { entry: actId };
    const explicitUses = (actDef as any)?.uses || (actDef as any)?.contract?.uses || [];
    const uses = existing.uses ? [...existing.uses] : [...explicitUses];
    packageActionSpecs[actId] = {
      ...existing,
      uses,
    };
  }

  const packagesList: Record<string, unknown>[] = [
    {
      projectConfig: {
        id: packageId,
        name: ctx.projectConfig?.name || packageId,
        version: ctx.projectConfig?.version || "1.0.0",
        description: ctx.projectConfig?.description || "",
        actions: packageActionSpecs,
        config: ctx.projectConfig?.config,
        dependencies: {
          ...ctx.projectConfig?.dependencies,
          ...rootDeps,
        },
      },
      actions: packageActionsMap.get(packageId) || {},
      storage: sharedStorage,
      inMemory: true,
      configOverrides: ctx.configOverrides,
      logger,
    },
  ];

  for (const depPkg of depPackages) {
    packagesList.push({
      projectConfig: {
        id: depPkg,
        name: depPkg,
        version: "1.0.0",
      },
      actions: packageActionsMap.get(depPkg) || {},
      storage: sharedStorage,
      inMemory: true,
      logger,
    });
  }

  return {
    packagesList,
    boundPackageIds: Array.from(packageActionsMap.keys()),
  };
}

/**
 * 惰性共享服务工厂选项。
 */
export interface SharedTestServiceFactoryOptions {
  /** 根包标识 */
  packageId: string;
  /** 外部注入的项目静态配置元数据 */
  projectConfig?: ProjectConfig;
  /** 根包运行时配置覆写字典 */
  configOverrides?: Record<string, unknown>;
  /** 已注册的 Action 动作映射（含短引用与规范化引用） */
  actionsMap: ReadonlyMap<string, ActionDefinition>;
  /** registerAction 修订号读取函数（惰性求值以反映后续变更） */
  actionsRevision: () => number;
  /** Action 调用模拟器 */
  actionsMock: MockActionInvoker;
  /** 跨包共享的运行时存储（非接管视图） */
  sharedStorage: RuntimeStorage;
  /** 运行时平台实例 */
  platform: RuntimePlatform;
  /** 跨包共享的日志记录器 */
  logger: Logger;
  /** 平台事件接收器（缺省时回退工厂内置实例） */
  eventSink: EventSink;
  /** 契约回退查询函数（短引用动作缺省契约时使用） */
  getContractFallback: (fullRef: string) => MockActionContract | undefined;
}

/**
 * 惰性共享服务工厂。
 *
 * 首次调用时装配 createActionDock 服务；此后若配置修订（actionsMap 尺寸、
 * registerAction 修订号、actionsMock 修订号任一变化）则关闭旧服务并在下次
 * 调用时重建。语义与内联实现完全一致：服务仅在显式使用时创建，
 * 修订变化触发惰性重建，重建失败不缓存错误。
 */
export function createSharedTestServiceFactory(
  options: SharedTestServiceFactoryOptions
): {
  /** 获取当前有效的共享服务（按需惰性创建或重建） */
  (): Promise<ActionDockService>;
  /** 读取当前修订快照（不触发创建） */
  peekRevisions(): { actionsSize: number; actionsRevision: number; mockRevision: number };
} {
  let servicePromise: Promise<ActionDockService> | undefined;
  let lastActionsSize = -1;
  let lastActionsRevision = -1;
  let lastMockRevision = -1;

  const factory = async (): Promise<ActionDockService> => {
    if (
      servicePromise &&
      (lastActionsSize !== options.actionsMap.size ||
        lastActionsRevision !== options.actionsRevision() ||
        lastMockRevision !== options.actionsMock.revision)
    ) {
      const oldService = await servicePromise;
      await oldService.close();
      servicePromise = undefined;
    }

    if (!servicePromise) {
      lastActionsSize = options.actionsMap.size;
      lastActionsRevision = options.actionsRevision();
      lastMockRevision = options.actionsMock.revision;

      const { packagesList, boundPackageIds } = buildTestPackages({
        packageId: options.packageId,
        projectConfig: options.projectConfig,
        configOverrides: options.configOverrides,
        actionsMap: options.actionsMap,
        actionsMock: options.actionsMock,
        sharedStorage: options.sharedStorage,
        logger: options.logger,
      });

      const invocationTargets = options.actionsMock.createInvocationTargetResolver({
        clock: options.platform.clock ?? undefined,
        storage: options.sharedStorage,
        logger: options.logger,
        eventSink: options.platform.eventSink ?? options.eventSink,
        getContractFallback: options.getContractFallback,
      });
      servicePromise = createActionDock({
        packages: packagesList as any,
        platform: { ...options.platform, invocationTargets },
        inMemory: true,
        // 按调用方包显式隔离磁盘配置；空外层字典不代表覆盖每个包。
        actionBindings: Object.fromEntries(boundPackageIds.map((id) => [id, {}])),
        autoLoadCurrentProject: false,
        scanLinkedPackages: false,
      });
    }

    return await servicePromise;
  };

  factory.peekRevisions = () => ({
    actionsSize: options.actionsMap.size,
    actionsRevision: options.actionsRevision(),
    mockRevision: options.actionsMock.revision,
  });

  return factory;
}
