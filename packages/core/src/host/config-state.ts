import type { JsonValue } from "@actiondock/sdk";
import type { DefaultActionDockHost } from "./host";
import type { ConfigValueView, StateScopeOptions } from "../service/types";
import type { StateEntry } from "../storage/types";
import type { PackageRuntime } from "../package/types";
import type { ConfigItemDefinition } from "../project/types";
import { ActionDockError, CAPABILITY_UNAVAILABLE, PACKAGE_NOT_FOUND } from "../errors";
import {
  redactConfigValueAtPaths,
  redactConfigValueForDeclarations,
  readConfigWithProtection,
  redactConfigValueWithProtection,
} from "../storage";
import {
  assertConcreteConfigKey,
  isConfigTemplate,
  resolveConfigDeclaration,
  validateConfigValue,
} from "../project/config-declarations";

/** 汇集全部已加载包对指定配置键解析出的有效声明并集 */
export function findAllDeclaredConfigItems(
  host: DefaultActionDockHost,
  key: string
): ConfigItemDefinition[] {
  const items: ConfigItemDefinition[] = [];
  for (const runtime of host.listRuntimes()) {
    const decl = resolveConfigDeclaration(runtime.projectConfig?.config, key);
    if (decl?.item) {
      items.push(decl.item);
    }
  }
  return items;
}

/** 对包运行时返回的全局库视图追加声明级脱敏加强（只加强，不换读 Host 的库） */
export function protectGlobalConfigView(
  host: DefaultActionDockHost,
  view: ConfigValueView
): ConfigValueView {
  if (view.source !== "global") return view;
  const items = findAllDeclaredConfigItems(host, view.key);
  if (items.length === 0) return view;
  // 外部注入的运行时可能持有独立全局库；只能加强它返回的安全值，不能换读 Host 的库。
  const merged = redactConfigValueForDeclarations(view.value, items);
  const safe = redactConfigValueAtPaths(merged.value, [...view.redactedPaths, ...merged.redactedPaths]);
  return { ...view, ...safe, secret: view.secret || merged.secret };
}

/** 解析目标包运行时：未指定包标识时仅在宿主内恰有一个包的情况下消歧 */
export function resolveRuntime(
  host: DefaultActionDockHost,
  packageId?: string
): PackageRuntime | undefined {
  if (packageId) {
    return host.getRuntime(packageId);
  }
  const runtimes = host.listRuntimes();
  return runtimes.length === 1 ? runtimes[0] : undefined;
}

/**
 * 解析目标包运行时：未命中时抛出统一的包未找到错误。
 */
export function requireRuntime(host: DefaultActionDockHost, packageId: string): PackageRuntime {
  const runtime = resolveRuntime(host, packageId);
  if (!runtime) {
    throw new ActionDockError(PACKAGE_NOT_FOUND, `Package '${packageId}' not found in host`);
  }
  return runtime;
}

export async function getConfig(
  host: DefaultActionDockHost,
  packageId: string,
  key: string
): Promise<ConfigValueView> {
  await host.ensureInitialized();
  assertConcreteConfigKey(key);
  if (packageId === "global") {
    const globalStorage = host.getGlobalStorage();
    // 原子快照配对读取值与历史保护声明，消除并发删除造成的值与规则错配
    const snapshot = readConfigWithProtection(globalStorage, key);
    const configured = snapshot !== undefined;
    const items = findAllDeclaredConfigItems(host, key);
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
  return protectGlobalConfigView(host, await requireRuntime(host, packageId).getConfig(key));
}

export async function setConfig(
  host: DefaultActionDockHost,
  packageId: string,
  key: string,
  value: JsonValue
): Promise<void> {
  await host.ensureInitialized();
  assertConcreteConfigKey(key);
  if (packageId === "global") {
    const items = findAllDeclaredConfigItems(host, key);
    for (const item of items) {
      validateConfigValue(key, value, item);
    }
    // 传递全部已加载包各自解析出的有效声明并集（各包内具体键优先于模板），
    // 由存储统一判定整键加密并合并历史保护
    await host.getGlobalStorage().setConfig(
      key,
      value,
      items.length > 0 ? { declarations: items } : undefined
    );
    return;
  }
  await requireRuntime(host, packageId).setConfig(key, value);
}

export async function deleteConfig(
  host: DefaultActionDockHost,
  packageId: string,
  key: string
): Promise<boolean> {
  await host.ensureInitialized();
  assertConcreteConfigKey(key);
  if (packageId === "global") {
    return await host.getGlobalStorage().deleteConfig(key);
  }
  return await requireRuntime(host, packageId).deleteConfig(key);
}

export async function listConfig(
  host: DefaultActionDockHost,
  packageId: string
): Promise<ConfigValueView[]> {
  await host.ensureInitialized();
  if (packageId === "global") {
    const globalStorage = host.getGlobalStorage();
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
      const items = findAllDeclaredConfigItems(host, key);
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
  const views = await requireRuntime(host, packageId).listConfig();
  return views.map((view) => protectGlobalConfigView(host, view));
}

export async function getState<T extends JsonValue = JsonValue>(
  host: DefaultActionDockHost,
  packageId: string,
  actionId: string,
  key: string,
  options?: StateScopeOptions
): Promise<T | undefined> {
  await host.ensureInitialized();
  return requireRuntime(host, packageId).getState<T>(actionId, key, options);
}

export async function setState<T extends JsonValue = JsonValue>(
  host: DefaultActionDockHost,
  packageId: string,
  actionId: string,
  key: string,
  value: T,
  options?: StateScopeOptions
): Promise<void> {
  await host.ensureInitialized();
  const runtime = requireRuntime(host, packageId);
  if (actionId !== undefined) {
    await runtime.setActionState<T>(actionId, key, value, options);
  } else {
    await runtime.setState<T>(key, value, options);
  }
}

export async function deleteState(
  host: DefaultActionDockHost,
  packageId: string,
  actionId: string,
  key: string,
  options?: StateScopeOptions
): Promise<boolean> {
  await host.ensureInitialized();
  return requireRuntime(host, packageId).deleteState(actionId, key, options);
}

export async function listStateKeys(
  host: DefaultActionDockHost,
  packageId: string,
  actionId?: string,
  options?: StateScopeOptions
): Promise<string[]> {
  await host.ensureInitialized();
  return requireRuntime(host, packageId).listStateKeys(actionId, options);
}

export async function clearState(
  host: DefaultActionDockHost,
  packageId: string,
  actionId?: string,
  options?: StateScopeOptions
): Promise<number> {
  await host.ensureInitialized();
  return requireRuntime(host, packageId).clearState(actionId, options);
}

export async function listStateEntries(
  host: DefaultActionDockHost,
  packageId: string,
  options?: any
): Promise<StateEntry[]> {
  await host.ensureInitialized();
  const runtime = resolveRuntime(host, packageId);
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
