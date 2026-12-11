import {
  loadProjectConfig,
  type ConfigValueView,
} from "@actiondock/core";
import {
  assertConcreteConfigKey,
} from "@actiondock/core/project";
import {
  resolvePackageRoot,
} from "@actiondock/core/registry";
import {
  buildUpstreamProjectConfig,
} from "@actiondock/core/upstream";
import type { Command } from "commander";
import { ArgumentError, packageNotFoundError } from "../../errors";
import { formatSingleConfigDisplay, renderResult } from "../../renderer";
import { resolveMergedConfigEntry } from "../../services/config-merge";
import type { CliContext } from "../../types";
import {
  applyTargetOptions,
  getEffectiveOptions,
  resolveTargetFromOptions,
  resolveUpstreamPackageEntry,
  withService,
} from "../../utils";
import { fetchRemoteConfigSafe } from "./remote-helper";

function toConfigPayload(
  key: string,
  view?: Omit<Partial<ConfigValueView>, "value"> & { value?: unknown }
) {
  return {
    key: view?.key ?? key,
    value: view?.value,
    source: view?.source ?? null,
    secret: Boolean(view?.secret),
    configured: Boolean(view?.configured),
    redactedPaths: view?.redactedPaths ?? [],
  };
}

/**
 * 注册 config get 子命令：查询指定配置键的生效值。
 *
 * @param configCmd config 命令实例
 * @param context 命令行上下文
 */
export function registerConfigGetCommand(configCmd: Command, context?: CliContext): void {
  applyTargetOptions(
    configCmd
      .command("get <key>")
      .description("Get configuration value for key")
      .option("-P, --package <id>", "Target package ID or path")
      .option("-g, --global", "Get from global configuration")
  )
    .option("--data-dir <path>", "Custom database storage directory")
    .option("--json", "Output as JSON")
    .action(async (key: string, rawOptions: any, cmd: any) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      if (!key) {
        throw new ArgumentError("Configuration key is required");
      }
      assertConcreteConfigKey(key);

      let payload = toConfigPayload(key);

      // 远端服务分支（保留 fetchRemoteConfigSafe 与本地声明安全边界）
      const target = resolveTargetFromOptions(options, context);

      if (target.type === "remote") {
        const { items } = await fetchRemoteConfigSafe(
          {
            serverUrl: target.serverUrl,
            token: target.token,
            insecure: target.insecure,
          },
          { ...options, key }
        );
        payload = toConfigPayload(key, items.find((it) => it.key === key));
      } else {
        // 本地分支（支持磁盘包与 mcp.<name> 外部上游虚拟包）
        const root = resolvePackageRoot(options.package, undefined, context?.customHome);
        const upstreamEntry =
          !options.global && !root && options.package
            ? resolveUpstreamPackageEntry(options.package, context?.customHome)
            : undefined;

        await withService(
          options,
          context,
          async (service) => {
            if (options.global || (!root && !upstreamEntry)) {
              if (!options.global && options.package && !root && !upstreamEntry) {
                throw packageNotFoundError(options.package);
              }
              payload = toConfigPayload(key, await service.management?.config.get("global", key));
              return;
            }

            const projConfig = upstreamEntry
              ? buildUpstreamProjectConfig(upstreamEntry)
              : loadProjectConfig(root!);
            payload = toConfigPayload(
              key,
              await resolveMergedConfigEntry(key, projConfig.id, projConfig.config?.[key], service)
            );
          },
          { localRoot: root || undefined }
        );
      }

      renderResult(payload, {
        json: options.json,
        humanFormatter: () => formatSingleConfigDisplay(payload),
        context,
      });
    });
}
