/**
 * 共享执行目标的单一事实源。
 *
 * 职责：
 * - 定义共享执行能力标记（`/health` 的 `capabilities.sharedExecution`）；
 * - 提供注册来源摘要与共享目标的唯一计算实现，CLI 与回环共享服务共用同一函数，
 *   禁止任何一侧自行拼装摘要；
 * - 严格解析请求中的 `sharedTarget` 对象：字段齐全、类型合法、拒绝附加字段。
 */
import { ActionDockError, INVALID_ARGUMENT } from "../errors";
import type { ProjectConfig } from "../project/types";
import { computeDigest, computeManifestDigest } from "../project/digest";
import { safeRealPath } from "../registry/package-conflict";
import { assertValidPackageId } from "../utils";
import type { RunOrigin } from "@actiondock/sdk";
import type { SharedExecutionTarget } from "./types";

/** `/health` 响应中共享执行能力等级的键名。 */
export const SHARED_EXECUTION_CAPABILITY_KEY = "sharedExecution";

/**
 * 共享执行能力标记首版值。
 * 仅在支持完整目标校验、使用默认数据目录的回环本机共享服务上发布。
 */
export const SHARED_EXECUTION_CAPABILITY = 1;

const DIGEST_PATTERN = /^sha256-[0-9a-f]{64}$/;

const SHARED_TARGET_FIELDS = [
  "instanceId",
  "packageId",
  "version",
  "manifestDigest",
  "sourceDigest",
] as const;

/**
 * 解析清单版本：缺省按包加载规则采用 0.1.0。
 * CLI 与服务端共用同一规则，保证双方摘要与版本可比。
 */
export function resolveManifestVersion(manifest: { version?: string }): string {
  return manifest.version || "0.1.0";
}

/**
 * 对包根路径的规范真实形计算来源摘要。
 * 调用方传入的可能是符号链接或 Windows 8.3 短名等别名，摘要必须建立在规范形上，
 * 否则同一目录会因路径写法不同被当成不同来源。仅用于同机来源比对，不是授权凭据，也不替代注册表校验。
 */
export function computeSourceDigest(realPath: string): string {
  return computeDigest({ realPath: safeRealPath(realPath) });
}

/**
 * 读取健康体中的共享执行能力等级。
 * 协议首版只支持精确值 1：缺失、类型不符或未知未来等级一律返回 undefined，
 * 消费方必须在发送业务请求前据此拒绝，不得按大小推断协议支持。
 */
export function readSharedExecutionCapability(health: unknown): number | undefined {
  if (!isPlainObject(health) || !isPlainObject(health.capabilities)) return undefined;
  const level = health.capabilities[SHARED_EXECUTION_CAPABILITY_KEY];
  return level === SHARED_EXECUTION_CAPABILITY ? SHARED_EXECUTION_CAPABILITY : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * 依据已加载的清单对象与已登记包真实根路径构造共享执行目标。
 *
 * 清单必须经 `loadProjectConfig` 读取（与服务端同一加载规则），否则摘要不可比。
 */
export function buildSharedExecutionTarget(args: {
  instanceId: string;
  manifest: Pick<ProjectConfig, "id" | "version">;
  realPath: string;
}): SharedExecutionTarget {
  if (!isNonEmptyString(args.instanceId)) {
    throw new ActionDockError(INVALID_ARGUMENT, "instanceId is required to build a shared execution target", {
      field: "instanceId",
    });
  }
  assertValidPackageId(args.manifest.id);
  if (!isNonEmptyString(args.realPath)) {
    throw new ActionDockError(INVALID_ARGUMENT, "realPath is required to build a shared execution target", {
      field: "realPath",
    });
  }
  return {
    instanceId: args.instanceId,
    packageId: args.manifest.id,
    version: resolveManifestVersion(args.manifest),
    manifestDigest: computeManifestDigest(args.manifest),
    sourceDigest: computeSourceDigest(args.realPath),
  };
}

/**
 * 严格校验请求体中的 `sharedTarget` 对象并返回规范结构。
 *
 * 任一字段缺失、类型错误、摘要格式非法或出现未声明字段一律拒绝，
 * 防止请求对象借附加字段改变包来源、执行策略或授权。
 */
export function parseSharedExecutionTarget(value: unknown): SharedExecutionTarget {
  const invalid = (message: string, field?: string): never => {
    throw new ActionDockError(INVALID_ARGUMENT, message, field ? { field } : undefined);
  };
  if (!isPlainObject(value)) {
    return invalid("sharedTarget must be a JSON object with instanceId, packageId, version, manifestDigest and sourceDigest");
  }
  const unknownKeys = Object.keys(value).filter((key) => !(SHARED_TARGET_FIELDS as readonly string[]).includes(key));
  if (unknownKeys.length > 0) {
    return invalid(`sharedTarget rejects unsupported field(s): ${unknownKeys.join(", ")}`, `sharedTarget.${unknownKeys[0]}`);
  }
  for (const field of SHARED_TARGET_FIELDS) {
    if (!isNonEmptyString(value[field])) {
      return invalid(`sharedTarget.${field} must be a non-empty string`, `sharedTarget.${field}`);
    }
  }
  try {
    assertValidPackageId(value.packageId as string);
  } catch (err: any) {
    throw new ActionDockError(INVALID_ARGUMENT, `sharedTarget.packageId is invalid: ${err?.message ?? String(err)}`, {
      field: "sharedTarget.packageId",
    });
  }
  for (const field of ["manifestDigest", "sourceDigest"] as const) {
    if (!DIGEST_PATTERN.test(value[field] as string)) {
      return invalid(`sharedTarget.${field} must be a sha256 digest`, `sharedTarget.${field}`);
    }
  }
  return {
    instanceId: value.instanceId as string,
    packageId: value.packageId as string,
    version: value.version as string,
    manifestDigest: value.manifestDigest as string,
    sourceDigest: value.sourceDigest as string,
  };
}

/**
 * 共享执行受理请求：已通过令牌、视图与动作白名单鉴权后的目标校验入参。
 */
export interface SharedExecutionRequest {
  /** 请求携带的共享目标 */
  target: SharedExecutionTarget;
  /** 按动作引用解析出的实际包标识 */
  packageId: string;
  /** 按动作引用解析出的实际动作标识 */
  actionId: string;
  /** 请求取消信号 */
  signal?: AbortSignal;
  /**
   * 已通过格式校验的会话引用，仅在请求携带时存在，供校验入口识别续用路径。
   * 字段本身不构成授权：实例、来源与代次仍须照常核对，会话归属由宿主校验。
   */
  sessionId?: string;
  /** 服务端按已验证视图构造的运行来源，供宿主在待换代续用的前置校验中派生主体；不接受请求方自报 */
  origin?: RunOrigin;
}

/**
 * 共享执行受理结果：本次执行固定使用的包代次与校验通过的版本、摘要。
 */
export interface SharedExecutionAcceptance {
  /** 本次执行固定使用的运行时登记身份代次（与运行记录的 generationId 一致） */
  generationId: string;
  version: string;
  manifestDigest: string;
}

/**
 * 共享执行校验入口。
 *
 * 仅在回环本机共享服务、默认数据目录且能完成完整校验时装配；装配后
 * `/health` 报告 `capabilities.sharedExecution`，REST `run` / `start` 受理 `sharedTarget`。
 * 校验、必要时定向刷新、固定代次与受理执行必须在同一宿主调度中完成，
 * `dispatch` 返回后旧代次按既有排水规则退役。
 */
export interface SharedExecutionGate {
  accept<T>(
    request: SharedExecutionRequest,
    dispatch: (acceptance: SharedExecutionAcceptance) => Promise<T>
  ): Promise<T>;
}
