import { ActionDockError, CAPABILITY_UNAVAILABLE, CONFIG_VALUE_INVALID, type ActionDockService, type ConfigPort } from "@actiondock/core";
import {
  assertConcreteConfigKey, isConfigTemplate, isSecretConfigKey, parseJsonWithoutDuplicates, parseValueLiteral,
  readStdinBounded, resolveConfigDeclaration, type ConfigItemDefinition, type ConfigValueType,
} from "@actiondock/core/project";
import type { JsonValue } from "@actiondock/sdk";
import type { Command } from "commander";
import { ArgumentError } from "../../errors";
import { resolveConfigValueInput } from "../../prompt";
import { writeStdout } from "../../renderer";
import { promptBrowserConfig } from "../../services/browser-secret-input";
import type { CliContext } from "../../types";
import { applyTargetOptions, getEffectiveOptions, withService } from "../../utils";
import { resolveLocalConfigScope } from "./local-scope";

type Declaration = { packageId: string; item: ConfigItemDefinition };
type ConfigValues = Record<string, JsonValue>;
type PackageInfo = Awaited<ReturnType<ActionDockService["discovery"]["listPackages"]>>[number];
type Field = Parameters<typeof promptBrowserConfig>[0]["fields"][number];

function assertSetupKeys(keys: readonly string[]): void {
  if (new Set(keys).size !== keys.length) throw new ArgumentError("Configuration keys must be unique.");
  for (const key of keys) assertConcreteConfigKey(key);
}

function getDeclarations(packages: readonly PackageInfo[], key: string): Declaration[] {
  const declarations = packages.flatMap((pkg) => {
    const item = resolveConfigDeclaration(pkg.config, key)?.item;
    return item ? [{ packageId: pkg.id, item }] : [];
  });
  if (declarations.length === 0) throw new ArgumentError(`Configuration '${key}' is not declared in the selected scope.`);
  return declarations;
}

function getFieldType(key: string, declarations: readonly Declaration[]): ConfigValueType {
  const types = new Set(declarations.flatMap(({ item }) => [item.type, item.schema?.type])
    .filter((type) => type !== undefined).map((type) => type === "integer" ? "number" : type));
  if (types.size > 1) throw new ArgumentError(`Configuration '${key}' has conflicting declared types in the selected scope.`);
  return types.values().next().value ?? "string";
}

async function getSetupField(
  config: ConfigPort, packageId: string, key: string, declarations: readonly Declaration[],
): Promise<Field> {
  const view = await config.get(packageId, key);
  const requiredBy = declarations.filter(({ item }) => item.required);
  const missing = packageId === "global" && view.source === null
    ? (await Promise.all(requiredBy.map((entry) => config.get(entry.packageId, key)))).some(({ source }) => source === null)
    : requiredBy.length > 0 && view.source === null;
  const secret = view.secret || declarations.some(({ item }) => isSecretConfigKey(key, item));
  const type = getFieldType(key, declarations);
  return {
    key,
    type,
    ...(type === "string" && secret && { multiline: true }),
    description: declarations.find(({ item }) => item.description)?.item.description,
    secret,
    required: missing,
    configured: view.configured,
    source: view.source,
    ...(!secret && view.value !== undefined && { value: view.value }),
  };
}

function assertSetupType(key: string, value: JsonValue, type: ConfigValueType): void {
  const valid = type === "array" ? Array.isArray(value)
    : type === "object" ? value !== null && typeof value === "object" && !Array.isArray(value)
    : typeof value === type;
  if (!valid) throw new ActionDockError(CONFIG_VALUE_INVALID, `Configuration '${key}' requires a ${type} value.`, { key });
}

async function readSetupStdin(context?: CliContext): Promise<ConfigValues> {
  const text = await readStdinBounded(context?.stdin ?? process.stdin, { signal: context?.control?.signal });
  const parsed = parseValueLiteral(text, { sanitizeInputErrors: true });
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) || Object.keys(parsed).length === 0) {
    throw new ArgumentError("Provide a non-empty JSON object on standard input.");
  }
  try {
    parseJsonWithoutDuplicates(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new ArgumentError("Configuration JSON contains duplicate keys.");
  }
  assertSetupKeys(Object.keys(parsed));
  return parsed;
}

async function readSetupTerminal(fields: readonly Field[], context?: CliContext): Promise<ConfigValues> {
  const values: ConfigValues = Object.create(null);
  for (const field of fields) {
    context?.control?.signal?.throwIfAborted();
    const { key, type, secret, required, description } = field;
    const label = `${key}${description ? ` (${description})` : ""}`;
    const suffix = required ? `${type}, required` : `${type}, Enter to keep`;
    const raw = await resolveConfigValueInput({ promptText: `Enter ${label} [${suffix}]: `, secret, context, interactiveOnly: true });
    if (raw === "") {
      if (!required) continue;
      throw new ArgumentError(`Configuration '${key}' is required. Use --stdin to explicitly supply an empty string.`);
    }
    const value = type === "string" ? raw : parseValueLiteral(raw, { sanitizeInputErrors: true });
    assertSetupType(key, value, type);
    values[key] = value;
  }
  return values;
}

export function registerConfigSetupCommand(
  configCmd: Command,
  context?: CliContext,
  promptBrowser: typeof promptBrowserConfig = promptBrowserConfig,
): void {
  applyTargetOptions(configCmd.command("setup [keys...]")
    .description("Configure declared keys in one local transaction")
    .option("-P, --package <id>", "Target package ID or path")
    .option("-g, --global", "Write to the global configuration store"))
    .option("--data-dir <path>", "Custom database storage directory")
    .option("--browser", "Open one local browser form")
    .option("--stdin", "Read a JSON object with keys and values from standard input")
    .option("--missing", "Only show required keys with no effective value")
    .addHelpText("after", "\nExamples:\n  ad config setup DB_USERNAME DB_PASSWORD -P my-pkg --browser\n  ad config setup -P my-pkg --missing --browser\n  ad config setup -P my-pkg --stdin < config.json")
    .action(async (keys: string[], rawOptions, cmd: Command) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      if (options.global && options.package) throw new ArgumentError("'--global' and '--package' are mutually exclusive for config setup.");
      if (options.stdin && (options.browser || options.missing || keys.length)) {
        throw new ArgumentError("'--stdin' supplies the keys and values and cannot be combined with positional keys, '--browser', or '--missing'.");
      }
      assertSetupKeys(keys);
      const { scopeId, root, resolvedTarget, targetLabel } = resolveLocalConfigScope(options, context, "ad config setup");
      await withService(options, context, async (service) => {
        const config = service.management?.config;
        if (!config?.setMany) throw new ActionDockError(CAPABILITY_UNAVAILABLE, "Atomic configuration setup is unavailable for this target.");
        const packages = (await service.discovery.listPackages()).filter((pkg) => scopeId === "global" || pkg.id === scopeId);
        const setMany = config.setMany.bind(config);
        let count = 0;
        const save = async (values: ConfigValues) => {
          const size = Object.keys(values).length;
          if (size) await setMany(scopeId, values);
          count = size;
        };
        if (options.stdin) {
          const values = await readSetupStdin(context);
          for (const [key, value] of Object.entries(values)) {
            assertSetupType(key, value, getFieldType(key, getDeclarations(packages, key)));
          }
          context?.control?.signal?.throwIfAborted();
          await save(values);
        } else {
          const candidates = keys.length ? keys : [...new Set(packages.flatMap((pkg) =>
            Object.keys(pkg.config ?? {}).filter((key) => !isConfigTemplate(key))))];
          const fields: Field[] = [];
          for (const key of candidates) {
            const declarations = getDeclarations(packages, key);
            if (options.missing && !declarations.some(({ item }) => item.required)) continue;
            const field = await getSetupField(config, scopeId, key, declarations);
            if (!options.missing || field.required) fields.push(field);
          }
          if (!fields.length) {
            writeStdout(options.missing ? "[OK] No required configuration is missing." : "[OK] No concrete configuration keys are declared.", context);
            return;
          }
          if (options.browser) {
            await promptBrowser({ targetLabel, fields, signal: context?.control?.signal, context, onSubmit: save });
          } else {
            const values = await readSetupTerminal(fields, context);
            context?.control?.signal?.throwIfAborted();
            await save(values);
          }
        }
        writeStdout(count ? `[OK] Updated ${count} configuration item(s) for ${scopeId}.` : "[OK] No configuration changes.", context);
      }, { localRoot: root, resolvedTarget });
    });
}
