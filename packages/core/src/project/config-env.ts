import { resolveEnvValue } from "../runtime/env";
import { isSecretConfigKey } from "../storage/mask";
import { isConfigTemplate } from "./config-declarations";

/**
 * 单条配置环境诊断结果。
 */
export interface ConfigEnvCheckItem {
  /** 配置键名 */
  key: string;
  /** 是否为必填项 */
  required: boolean;
  /** 当前是否已满足（环境变量命中或存在默认值） */
  satisfied: boolean;
  /** 命中的环境变量键名（未命中为 null） */
  matchedEnv: string | null;
  /** 是否声明了默认回退值 */
  hasDefault: boolean;
  /** 是否为敏感配置 */
  secret: boolean;
}

/**
 * 计算声明配置的环境满足率诊断清单（HTTP 路由与 CLI 共同消费的单一事实源）。
 *
 * required 以清单显式声明为准；未显式声明 required 且无默认值的配置
 * 同样视为必填，避免只声明 default 缺失 required 的配置被误判为可选。
 */
export function buildConfigEnvChecks(
  declared: Record<string, any> | undefined,
  packageId: string
): ConfigEnvCheckItem[] {
  const envChecks: ConfigEnvCheckItem[] = [];
  for (const [key, def] of Object.entries(declared || {})) {
    // 通配模板项跳过环境诊断，不计入满足率统计
    if (isConfigTemplate(key)) {
      continue;
    }
    const itemDef = (def || {}) as Record<string, any>;
    const resolved = resolveEnvValue(key, itemDef, packageId);
    const hasDefault = itemDef.default !== undefined;
    envChecks.push({
      key,
      required: Boolean(itemDef.required) || itemDef.default === undefined,
      satisfied: Boolean(resolved !== undefined || hasDefault),
      matchedEnv: resolved ? resolved.matchedKey : null,
      hasDefault,
      secret: isSecretConfigKey(key, itemDef),
    });
  }
  return envChecks;
}
