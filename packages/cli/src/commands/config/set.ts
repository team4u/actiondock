import { loadProjectConfig } from "@actiondock/core";
import { assertConcreteConfigKey } from "@actiondock/core/project";
import { resolvePackageRoot } from "@actiondock/core/registry";
import type { Command } from "commander";
import { ArgumentError, ExecutionError, packageNotFoundError } from "../../errors";
import { writeStdout } from "../../renderer";
import type { CliContext } from "../../types";
import {
  applyTargetOptions,
  getEffectiveOptions,
  resolveUpstreamPackageEntry,
  withService,
} from "../../utils";
import { addStoredValueOptions, splitStoredValueArgs } from "../../utils/value-input";
import { hasStoredValueInput, resolveStoredValue } from "../../services/value-input";
import { promptBrowserConfig, promptBrowserSecret } from "../../services/browser-secret-input";
import { resolveConfigValueInput } from "../../prompt";
import { describeBrowserConfigField, getConfigDeclarations, getConfigFieldType } from "./declared-fields";
import { resolveLocalConfigScope } from "./local-scope";
import { resolveRemoteConfigScope } from "./remote-helper";

/** 输入先组装为完整值，声明校验和整键替换仍委托核心服务。 */
export function registerConfigSetCommand(
  configCmd: Command,
  context?: CliContext,
  promptBrowser: typeof promptBrowserSecret = promptBrowserSecret,
  promptConfig: typeof promptBrowserConfig = promptBrowserConfig,
): void {
  addStoredValueOptions(applyTargetOptions(
    configCmd.command("set <key> [values...]")
      .description("Replace configuration using a complete value, stdin, or flat assignments after '--'")
      .option("-P, --package <id>", "Target package ID or path")
      .option("-g, --global", "Set in global configuration")
  ))
    .option("--data-dir <path>", "Custom database storage directory")
    .option("--browser", "Enter structured or annotated configuration or a secret string via a local browser page")
    .addHelpText("after", "\nExamples:\n  ad config set KEY '{\"value\":1}'\n  ad config set KEY -- host=localhost port:=3306\n  ad config set KEY --stdin-field password -- host=localhost < password.txt\n  ad config set DB_CONNECTION -P my-pkg --browser\n  ad config set GITHUB_TOKEN -P my-pkg --browser\n  ad config set GITHUB_TOKEN --global --browser\n\nEach command replaces the complete value; existing fields are not merged.")
    .action(async (key: string, values: string[], rawOptions: any, cmd: Command) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      assertConcreteConfigKey(key);
      const input = {
        ...splitStoredValueArgs(cmd, values),
        fromStdin: Boolean(options.stdin),
        stdinField: options.stdinField,
      };

      if (options.browser) {
        if (
          Boolean(options.stdin) ||
          options.stdinField !== undefined ||
          input.value !== undefined ||
          input.flatArgs !== undefined
        ) {
          throw new ArgumentError(
            "'--browser' is mutually exclusive with positional values, '--stdin', '--stdin-field', and structured assignments after '--'."
          );
        }

        const { scopeId, root, resolvedTarget, targetLabel } = resolveLocalConfigScope(options, context, "--browser");
        const isGlobal = scopeId === "global";
        const scopeDesc = isGlobal ? "global scope" : `package '${scopeId}'`;

        await withService(options, context, async (service) => {
          const configApi = service.management?.config;
          if (!configApi) {
            throw new ExecutionError("Configuration management service is unavailable.");
          }

          const packages = (await service.discovery.listPackages()).filter((pkg) => isGlobal || pkg.id === scopeId);
          const items = getConfigDeclarations(packages, key).map(({ item }) => item);
          const type = getConfigFieldType(key, items);
          const browserOptions = { targetLabel, signal: context?.control?.signal, context };
          if (type === "object" || type === "array" || items.some(({ schema }) => schema?.format || schema?.["x-actiondock"])) {
            const view = await configApi.get(scopeId, key);
            await promptConfig({
              ...browserOptions,
              fields: [describeBrowserConfigField(view, key, type, items, true)],
              browseDirectory: root ?? process.cwd(),
              onSubmit: async (entries) => configApi.set(scopeId, key, entries[key]),
            });
          } else {
            if (type !== "string" || !items.some((item) => item.secret === true)) {
              throw new ArgumentError(
                `Configuration '${key}' must have a declared object, array, formatted field, or top-level secret string for '--browser'.`
              );
            }
            await promptBrowser({
              ...browserOptions,
              key,
              onSubmit: async (value) => configApi.set(scopeId, key, value),
            });
          }

          writeStdout(`[OK] Configuration '${key}' updated for ${scopeDesc}`, context);
        }, { localRoot: root, resolvedTarget });
        return;
      }

      const explicit = hasStoredValueInput(input);
      const decoded = explicit ? await resolveStoredValue(input, context) : undefined;
      const root = !options.global && !options.profile && !options.server
        ? resolvePackageRoot(options.package, undefined, context?.customHome) : null;
      const upstreamEntry = !options.global && !options.profile && !options.server && !root && options.package
        ? resolveUpstreamPackageEntry(options.package, context?.customHome)
        : undefined;
      await withService(options, context, async (service, target) => {
        if (target.type !== "remote" && !options.global && options.package && !root && !upstreamEntry) {
          throw packageNotFoundError(options.package);
        }
        const packageId = target.type === "remote"
          ? resolveRemoteConfigScope(options).packageId || ""
          : options.global
            ? "global"
            : upstreamEntry
              ? upstreamEntry.packageId
              : !root
                ? "global"
                : loadProjectConfig(root).id;
        let value = decoded;
        if (!explicit) {
          value = await resolveStoredValue(input, context, async () => {
            const secret = Boolean((await service.management?.config.get(packageId, key))?.secret);
            return resolveConfigValueInput({
              promptText: `Enter value for '${key}'${secret ? " (secret)" : ""}: `,
              secret,
              context,
            });
          });
        }
        if (value === undefined) throw new ArgumentError("A configuration value is required.");
        context?.control?.signal?.throwIfAborted();
        await service.management?.config.set(packageId, key, value);
        const scope = target.type === "remote" ? "remote server"
          : packageId === "global" ? "global scope" : `package '${packageId}'`;
        writeStdout(`[OK] Configuration '${key}' updated for ${scope}`, context);
      }, { localRoot: root || undefined });
    });
}
