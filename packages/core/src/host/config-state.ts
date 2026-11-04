import type { JsonValue } from "@actiondock/sdk";
import type { ConfigValueView } from "../service/types";
import type { StateScopeOptions } from "../service/types";
import type { RuntimeStorage, StateEntry } from "../storage/types";
import type { ConfigItemDefinition } from "../project/types";
import type { PackageRuntime } from "../package/types";
import {
  ActionDockError,
  CAPABILITY_UNAVAILABLE,
} from "../errors";
import {
  readConfigWithProtection,
  redactConfigValueWithProtection,
} from "../storage";
import {
  assertConcreteConfigKey,
  isConfigTemplate,
  validateConfigValue,
} from "../project/config-declarations";

/**
 * 配置与状态服务依赖的宿主最小视图。
 * 服务函数仅依赖该接口，不感知具体宿主类。
 */
export interface HostConfigStateTarget {
  ensureInitialized(): Promise<void>;
  getGlobalStorage(): RuntimeStorage;
  findAllDeclaredConfigItems(key: string): ConfigItemDefinition[];
  protectGlobalConfigView(view: ConfigValueView): ConfigValueView;
  requireRuntime(packageId: string): PackageRuntime;
  resolveRuntime(packageId?: string): PackageRuntime | undefined;
}

/** 读取指定包（或全局库）的配置项视图。 */
export async function getConfig(
  self: HostConfigStateTarget,
  packageId: string,
  key: string
): Promise<ConfigValueView> {
  await self.ensureInitialized();
  assertConcreteConfigKey(key);
  if (packageId === "global") {
    const globalStorage = self.getGlobalStorage();
    // 原子快照配对读取值与历史保护声明，消除并发删除造成的值与规则错配
    const snapshot = readConfigWithProtection(globalStorage, key);
    const configured = snapshot !== undefined;
    const items = self.findAllDeclaredConfigItems(key);
    const redacted = redactConfigValueWithProtection(
      snapshot?.value,
      items,
      snapshot?.protection
    );
    return {
      key,
      configured,
      secret: redacted.secret,
      source: configured ? "global" : null,
      value: redacted.value,
      redactedPaths: redacted.redactedPaths,
    };
  }
  return self.protectGlobalConfigView(await self.requireRuntime(packageId).getConfig(key));
}

/** 写入指定包（或全局库）的配置项。 */
export async function setConfig(
  self: HostConfigStateTarget,
  packageId: string,
  key: string,
  value: JsonValue
): Promise<void> {
  await self.ensureInitialized();
  assertConcreteConfigKey(key);
  if (packageId === "global") {
    const items = self.findAllDeclaredConfigItems(key);
    for (const item of items) {
      validateConfigValue(key, value, item);
    }
    // 传递全部已加载包各自解析出的有效声明并集（各包内具体键优先于模板），
    // 由存储统一判定整键加密并合并历史保护
    await self.getGlobalStorage().setConfig(
      key,
      value,
      items.length > 0 ? { declarations: items } : undefined
    );
    return;
  }
  await self.requireRuntime(packageId).setConfig(key, value);
}

/** 删除指定包（或全局库）的配置项。 */
export async function deleteConfig(
  self: HostConfigStateTarget,
  packageId: string,
  key: string
): Promise<boolean> {
  await self.ensureInitialized();
  assertConcreteConfigKey(key);
  if (packageId === "global") {
    return await self.getGlobalStorage().deleteConfig(key);
  }
  return await self.requireRuntime(packageId).deleteConfig(key);
}

/** 列出指定包（或全局库）的全部配置项视图。 */
export async function listConfig(
  self: HostConfigStateTarget,
  packageId: string
): Promise<ConfigValueView[]> {
  await self.ensureInitialized();
  if (packageId === "global") {
    const globalStorage = self.getGlobalStorage();
    const all = globalStorage.listConfig();
    const views: ConfigValueView[] = [];
    for (const key of Object.keys(all)) {
      if (isConfigTemplate(key)) {
        continue;
      }
      // 同源原子重读：值与历史保护声明取自同一次读取；
      // 行在列键之后又被并发删除时跳过该项，不回退旧值
      const snapshot = readConfigWithProtection(globalStorage, key);
      if (snapshot === undefined) {
        continue;
      }
      const items = self.findAllDeclaredConfigItems(key);
      const redacted = redactConfigValueWithProtection(
        snapshot.value,
        items,
        snapshot.protection
      );
      views.push({
        key,
        configured: true,
        secret: redacted.secret,
        source: "global",
        value: redacted.value,
        redactedPaths: redacted.redactedPaths,
      });
    }
    return views;
  }
  const views = await self.requireRuntime(packageId).listConfig();
  return views.map((view) => self.protectGlobalConfigView(view));
}

/** 读取指定包动作的状态值。 */
export async function getState<T extends JsonValue = JsonValue>(
  self: HostConfigStateTarget,
  packageId: string,
  actionId: string,
  key: string,
  options?: StateScopeOptions
): Promise<T | undefined> {
  await self.ensureInitialized();
  return self.requireRuntime(packageId).getState<T>(actionId, key, options);
}

/** 写入指定包动作的状态值。 */
export async function setState<T extends JsonValue = JsonValue>(
  self: HostConfigStateTarget,
  packageId: string,
  actionId: string,
  key: string,
  value: T,
  options?: StateScopeOptions
): Promise<void> {
  await self.ensureInitialized();
  const runtime = self.requireRuntime(packageId);
  if (actionId !== undefined) {
    await runtime.setActionState<T>(actionId, key, value, options);
  } else {
    await runtime.setState<T>(key, value, options);
  }
}

/** 删除指定包动作的状态值。 */
export async function deleteState(
  self: HostConfigStateTarget,
  packageId: string,
  actionId: string,
  key: string,
  options?: StateScopeOptions
): Promise<boolean> {
  await self.ensureInitialized();
  return self.requireRuntime(packageId).deleteState(actionId, key, options);
}

/** 列出指定包动作的状态键。 */
export async function listStateKeys(
  self: HostConfigStateTarget,
  packageId: string,
  actionId?: string,
  options?: StateScopeOptions
): Promise<string[]> {
  await self.ensureInitialized();
  return self.requireRuntime(packageId).listStateKeys(actionId, options);
}

/** 清空指定包动作的状态。 */
export async function clearState(
  self: HostConfigStateTarget,
  packageId: string,
  actionId?: string,
  options?: StateScopeOptions
): Promise<number> {
  await self.ensureInitialized();
  return self.requireRuntime(packageId).clearState(actionId, options);
}

/** 列出指定包的状态条目。 */
export async function listStateEntries(
  self: HostConfigStateTarget,
  packageId: string,
  options?: any
): Promise<StateEntry[]> {
  await self.ensureInitialized();
  const runtime = self.resolveRuntime(packageId);
  if (!runtime) {
    throw new ActionDockError(
      CAPABILITY_UNAVAILABLE,
      `CAPABILITY_UNAVAILABLE: Package '${packageId}' not found in host`
    );
  }
  if (!runtime.listStateEntries) {
    return [];
  }
  return runtime.listStateEntries(options);
}
