import { ActionDockError, findProjectRoot, INVALID_ARGUMENT, PACKAGE_NOT_FOUND, loadProjectConfig } from "@actiondock/core";
import { parseActionRef } from "@actiondock/core/graph";
import { resolveExecutionPolicy, type EffectiveExecutionPolicy } from "@actiondock/core/project";
import { getPackageSlug, listLinkedPackages } from "@actiondock/core/registry";
import {
  LOCAL_SHARED_SERVER_NAME,
  sharedServerBlockedError,
  type SharedServerProbe,
} from "@actiondock/core/server";
import { isUpstreamPackageId } from "@actiondock/core/upstream";
import { resolveLocalPackageRoot } from "../utils/target";
import {
  assertSessionRoleCompatible,
  resolveSharedPackageIdentity,
  resolveSharedRunTarget,
  type SharedPackageIdentity,
} from "./shared-run";
import { resolveSharedServer, type SharedServerConnection } from "./shared-server";

/**
 * 清单执行策略的 CLI 根调用路由（阶段二）。
 *
 * 只对本地拓扑求值：远端目标在原目标执行、不读本机清单；`mcp.*` 走既有连接器。
 * 决策先于依赖安装、数据库写入与业务请求，且只读取清单元数据与注册表。
 *
 * | 有效策略 | 实例在线且能力齐全 | 确认缺席 | 状态不明或拒绝访问 |
 * | --- | --- | --- | --- |
 * | direct 或旧清单 | 前台，不探测 | 前台 | 前台 |
 * | prefer | 复用共享服务 | 前台，不启动 | 报错保留诊断 |
 * | required | 复用共享服务 | 启动后执行 | 报错，不改投本地 |
 */
export type LocalExecutionDecision =
  | { kind: "local"; policy: EffectiveExecutionPolicy }
  | {
      kind: "shared";
      policy: EffectiveExecutionPolicy;
      connection: SharedServerConnection;
      identity: SharedPackageIdentity;
    };

export interface LocalExecutionDecisionArgs {
  targetRef: string;
  /** 显式包标识或路径（对应 -P） */
  packageOption?: string;
  customHome?: string;
  /** 调用方指定了自定义数据目录：禁止自动复用默认实例 */
  hasCustomDataDir: boolean;
  signal?: AbortSignal;
  deadline?: number;
  onNotice?: (message: string) => void;
  /** 路由上下文已知时回传（包、动作、策略来源），供调用方为控制阶段超时补齐诊断 */
  onRoutingContext?: (context: Record<string, unknown>) => void;
  /** 续用已有会话：只连接已有实例，不触发冷启动或版本对齐 */
  sessionId?: string;
  /** 显式 --async：direct 与 prefer 的异步提交必须显式 --shared，不因实例在线状态改变受理 */
  asyncSubmission?: boolean;
  /** 引用解析出的动作 ID，供会话角色前置校验 */
  actionId?: string;
  /** 隐式选中共享实例前的凭据互斥校验（required 在 ensure 之前，prefer 在 connect 之前） */
  assertImplicitSharedSelection?: () => void;
}

const DIRECT: EffectiveExecutionPolicy = { execution: "direct", source: "default" };

/** 为路由阶段抛出的结构化错误补齐包、动作与策略来源；错误自带的详情优先，控制阶段默认标注。 */
function withRoutingDetails(err: unknown, context: Record<string, unknown>): unknown {
  if (!(err instanceof ActionDockError)) {
    return err;
  }
  const details = err.details && typeof err.details === "object" && !Array.isArray(err.details)
    ? (err.details as Record<string, unknown>)
    : {};
  const added = Object.entries(context).filter(([key, value]) => details[key] === undefined && value !== undefined);
  if (added.length === 0 && details.phase !== undefined) {
    return err;
  }
  return new ActionDockError(
    err.code,
    err.message,
    { ...context, ...details, phase: details.phase ?? "control" },
    err.status,
    err.hint
  );
}

function isConfirmedAbsence(err: unknown): boolean {
  const reason = (err as { details?: { reason?: string } })?.details?.reason;
  return reason === "absent" || reason === "dead";
}

/**
 * 解析引用对应的本地包来源（仅元数据）：显式 -P 优先，其次当前工程，再次注册表中的唯一包。
 * 解析不到时返回 undefined，交由前台流程按原规则报告。
 */
function resolveLocalPackageSource(args: {
  packageId?: string;
  packageOption?: string;
  customHome?: string;
}): string | undefined {
  if (args.packageOption) {
    return resolveLocalPackageRoot(args.packageOption, args.customHome) ?? undefined;
  }
  const currentRoot = findProjectRoot();
  let currentId: string | undefined;
  if (currentRoot) {
    try {
      currentId = loadProjectConfig(currentRoot).id;
    } catch {
      // 当前工程清单损坏：交由前台流程按原规则报告
    }
  }
  if (!args.packageId || currentId === args.packageId) {
    return currentRoot ?? undefined;
  }
  const registered = listLinkedPackages(args.customHome);
  const candidate = registered.find((entry) => entry.id === args.packageId) ??
    registered.find((entry) => getPackageSlug(entry.id) === args.packageId);
  return candidate?.path;
}

/**
 * 按清单有效策略决定本地根调用的执行宿主。
 *
 * - `direct`（含旧清单、未声明动作、无法解析来源的包）保持前台，不探测共享服务；
 * - `prefer` 在自定义数据目录或未登记时前台执行；已登记则严格探测，在线且能力齐全才复用，
 *   缺席前台且不启动，状态不明、排空超时或能力缺失报错保留诊断；
 * - `required` 在自定义数据目录下启动前拒绝，未登记提示 `ad link` 不自动登记，已登记复用或冷启动。
 */
export async function resolveLocalExecutionDecision(
  args: LocalExecutionDecisionArgs
): Promise<LocalExecutionDecision> {
  let packageId: string | undefined;
  let actionId: string;
  try {
    const parsed = parseActionRef(args.targetRef);
    packageId = parsed.packageId;
    actionId = parsed.actionId;
  } catch {
    return { kind: "local", policy: DIRECT };
  }
  if (isUpstreamPackageId(packageId ?? "")) {
    return { kind: "local", policy: DIRECT };
  }
  const sourceRoot = resolveLocalPackageSource({ packageId, packageOption: args.packageOption, customHome: args.customHome });
  if (!sourceRoot) {
    return { kind: "local", policy: DIRECT };
  }
  let policy: EffectiveExecutionPolicy;
  try {
    policy = resolveExecutionPolicy(loadProjectConfig(sourceRoot), actionId);
  } catch (err) {
    if ((err as { code?: string })?.code === "MANIFEST_INVALID") {
      throw err;
    }
    // 清单不可读：交由前台流程按原规则报告
    return { kind: "local", policy: DIRECT };
  }
  if (policy.execution === "direct") {
    return { kind: "local", policy };
  }

  // 异步提交保持确定性：prefer 不因实例在线而隐式进入共享实例，必须显式 --shared
  if (policy.execution === "prefer" && args.asyncSubmission) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      `Action '${args.targetRef}' runs in the foreground by default (execution: prefer${policy.source === "package" ? ", declared on the package" : ""}). Asynchronous submission requires an explicit persistent host.`,
      { phase: "control", packageId, actionId, execution: policy.execution, executionSource: policy.source },
      undefined,
      "Add --shared to submit on the shared instance, or select a server with --profile <name> or --server <url>."
    );
  }

  if (args.hasCustomDataDir) {
    if (policy.execution === "prefer") {
      return { kind: "local", policy };
    }
    throw new ActionDockError(
      INVALID_ARGUMENT,
      `Action '${args.targetRef}' requires a persistent host (execution: required${policy.source === "package" ? ", declared on the package" : ""}) and cannot run with a custom --data-dir. Shared execution only reuses the default instance of the current user environment.`,
      { phase: "control", packageId, actionId, execution: policy.execution, executionSource: policy.source },
      undefined,
      "Start an independent server with 'ad serve --data-dir <path>' and select it with --profile <name> or --server <url>."
    );
  }

  const routingContext: Record<string, unknown> = {
    actionId,
    execution: policy.execution,
    executionSource: policy.source,
    ...(packageId ? { packageId } : {}),
  };
  args.onRoutingContext?.({ ...routingContext });
  try {
    let identity: SharedPackageIdentity;
    try {
      identity = await resolveSharedPackageIdentity({
        ref: args.targetRef,
        customHome: args.customHome,
        sourceRoot,
      });
    } catch (err) {
      // 未注册且无身份冲突的 prefer 动作只在本地执行；其余来源错误补齐路由诊断后报告
      if (policy.execution === "prefer" && (err as { code?: string })?.code === PACKAGE_NOT_FOUND) {
        return { kind: "local", policy };
      }
      throw err;
    }
    routingContext.packageId = identity.packageId;
    args.onRoutingContext?.({ ...routingContext });
    if (args.actionId) {
      assertSessionRoleCompatible({ manifest: identity.manifest, actionId: args.actionId, sessionId: args.sessionId });
    }

    if (policy.execution === "required") {
      // 隐式选中共享实例：显式远端凭据在 ensure/启动之前按显式 --shared 同口径拒绝
      args.assertImplicitSharedSelection?.();
      // 会话续用只连接已有实例：缺席由 connect 报告，不冷启动也不对齐
      const connection = await resolveSharedRunTarget({
        mode: args.sessionId ? "connect" : "ensure",
        customHome: args.customHome,
        signal: args.signal,
        deadline: args.deadline,
        onNotice: args.onNotice,
        sessionId: args.sessionId,
      });
      return { kind: "shared", policy, connection, identity };
    }

    // prefer：严格探测，不启动、不对齐、不替换
    const probe: SharedServerProbe = await resolveSharedServer({ mode: "probe", customHome: args.customHome });
    if (probe.state === "absent" || probe.state === "dead") {
      return { kind: "local", policy };
    }
    if (probe.state === "blocked" && probe.reason !== "draining") {
      if (probe.record) {
        routingContext.instanceId = probe.record.instanceId;
        args.onRoutingContext?.({ ...routingContext });
      }
      throw sharedServerBlockedError(LOCAL_SHARED_SERVER_NAME, probe);
    }
    try {
      // 隐式选中共享实例：显式远端凭据在 connect 之前按显式 --shared 同口径拒绝
      args.assertImplicitSharedSelection?.();
      // connect 不对齐：就绪实例直接复用，排空时在剩余预算内等待替换实例，能力缺失在发送前拒绝
      const connection = await resolveSharedRunTarget({
        mode: "connect",
        customHome: args.customHome,
        signal: args.signal,
        deadline: args.deadline,
        sessionId: args.sessionId,
      });
      return { kind: "shared", policy, connection, identity };
    } catch (err) {
      // 探测与连接之间确认实例已缺席：仍按缺席选择前台执行
      if (isConfirmedAbsence(err)) {
        return { kind: "local", policy };
      }
      throw err;
    }
  } catch (err) {
    throw withRoutingDetails(err, routingContext);
  }
}
