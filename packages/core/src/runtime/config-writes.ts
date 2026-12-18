import type { JsonValue } from "@actiondock/sdk";
import { ActionDockError, CAPABILITY_UNAVAILABLE, CONFIG_VALUE_INVALID, INVALID_ARGUMENT } from "../errors";
import { assertConcreteConfigKey } from "../project/config-declarations";
import type { ConfigWriteEntry, ConfigWriteOptions, RuntimeStorage } from "../storage/types";
import { validateJsonValue } from "../value-validator";

type ConfigEntry = readonly [string, JsonValue];

/** 在跨异步边界前固定本次写入的键和值。 */
function snapshotConfigBatch(entries: Record<string, JsonValue>): ConfigEntry[] {
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
    throw new ActionDockError(INVALID_ARGUMENT, "Expected a configuration object");
  }
  const prototype = Object.getPrototypeOf(entries);
  const keys = Reflect.ownKeys(entries);
  if ((prototype !== null && prototype !== Object.prototype) || keys.length === 0) {
    throw new ActionDockError(INVALID_ARGUMENT, "Expected a non-empty plain configuration object");
  }
  return keys.map((key) => {
    if (typeof key !== "string") throw new ActionDockError(INVALID_ARGUMENT, "Configuration keys must be strings");
    assertConcreteConfigKey(key);
    const property = Object.getOwnPropertyDescriptor(entries, key);
    if (!property?.enumerable || !("value" in property)) {
      throw new ActionDockError(CONFIG_VALUE_INVALID, `Configuration '${key}' must be a JSON field`, { key });
    }
    if (!validateJsonValue(property.value).valid) {
      throw new ActionDockError(CONFIG_VALUE_INVALID, `Configuration '${key}' must be a valid JSON value`, { key });
    }
    try {
      return [key, structuredClone(property.value)];
    } catch {
      throw new ActionDockError(CONFIG_VALUE_INVALID, `Configuration '${key}' could not be copied as JSON`, { key });
    }
  });
}

export function prepareConfigBatch(
  entries: Record<string, JsonValue>,
  validate: (key: string, value: JsonValue) => ConfigWriteOptions | undefined
): ConfigWriteEntry[] {
  return snapshotConfigBatch(entries).map(([key, value]) => {
    try {
      return { key, value, ...validate(key, value) };
    } catch (error) {
      if (!(error instanceof ActionDockError) || error.code !== CONFIG_VALUE_INVALID) throw error;
      // 模式诊断中的实例路径可能包含用户输入的动态属性名。
      throw new ActionDockError(CONFIG_VALUE_INVALID, `Configuration '${key}' failed schema validation`, { key });
    }
  });
}

export async function writeConfigBatch(storage: RuntimeStorage, entries: readonly ConfigWriteEntry[]): Promise<void> {
  if (!storage.setConfigs) {
    throw new ActionDockError(CAPABILITY_UNAVAILABLE, "The storage adapter does not support atomic configuration writes");
  }
  await storage.setConfigs(entries);
}
