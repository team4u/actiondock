import { isDeepStrictEqual } from "node:util";
import type { ActionDockService, ConfigValueView } from "@actiondock/core";
import { isSecretConfigKey, resolveConfigDeclaration, type ConfigItemDefinition, type ConfigValueType } from "@actiondock/core/project";
import { ArgumentError } from "../../errors";
import type { BrowserConfigField } from "../../services/browser-secret-input";

type PackageInfo = Awaited<ReturnType<ActionDockService["discovery"]["listPackages"]>>[number];

export function getConfigDeclarations(packages: readonly PackageInfo[], key: string) {
  return packages.flatMap((pkg) => {
    const item = resolveConfigDeclaration(pkg.config, key)?.item;
    return item ? [{ packageId: pkg.id, item }] : [];
  });
}

export function getConfigFieldType(key: string, items: readonly ConfigItemDefinition[]): ConfigValueType {
  const types = new Set(items.flatMap((item) => [item.type, item.schema?.type])
    .filter((type) => type !== undefined).map((type) => type === "integer" ? "number" : type));
  if (types.size > 1) throw new ArgumentError(`Configuration '${key}' has conflicting declared types in the selected scope.`);
  return types.values().next().value ?? "string";
}

export function describeBrowserConfigField(
  view: ConfigValueView, key: string, type: ConfigValueType, items: readonly ConfigItemDefinition[], required: boolean,
): BrowserConfigField {
  const declaredSecret = items.some((item) => isSecretConfigKey(key, item));
  const secret = view.secret || declaredSecret;
  const schema = items[0]?.schema;
  const sharedSchema = schema !== undefined && items.every((item) =>
    item.secret !== true && isDeepStrictEqual(item.schema, schema));
  return {
    key,
    type,
    ...(type === "string" && secret && { multiline: true }),
    description: items.find((item) => item.description)?.description,
    secret,
    required,
    configured: view.configured,
    source: view.source,
    ...(!secret && view.value !== undefined && { value: view.value }),
    ...(type === "object" && sharedSchema && (!view.secret || declaredSecret) && { schema }),
  };
}
