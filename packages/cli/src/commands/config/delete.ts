import {
  loadProjectConfig,
} from "@actiondock/core";
import {
  assertConcreteConfigKey,
} from "@actiondock/core/project";
import {
  resolvePackageRoot,
} from "@actiondock/core/registry";
import type { Command } from "commander";
import { ArgumentError, packageNotFoundError } from "../../errors";
import { writeStdout } from "../../renderer";
import type { CliContext } from "../../types";
import { applyTargetOptions, getEffectiveOptions, resolveUpstreamPackageEntry, withService } from "../../utils";
import { resolveRemoteConfigScope } from "./remote-helper";

/**
 * 注册 config delete 子命令：删除配置项。
 *
 * @param configCmd config 命令实例
 * @param context 命令行上下文
 */
export function registerConfigDeleteCommand(configCmd: Command, context?: CliContext): void {
  applyTargetOptions(
    configCmd
      .command("delete <key>")
      .alias("rm")
      .description("Delete configuration entry")
      .option("-P, --package <id>", "Target package ID or path")
      .option("-g, --global", "Delete from global configuration")
  )
    .option("--data-dir <path>", "Custom database storage directory")
    .action(async (key: string, rawOptions: any, cmd: any) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      if (!key) {
        throw new ArgumentError("Configuration key is required");
      }
      assertConcreteConfigKey(key);

      const root = resolvePackageRoot(options.package, undefined, context?.customHome);
      const upstreamEntry =
        !options.global && !root && options.package
          ? resolveUpstreamPackageEntry(options.package, context?.customHome)
          : undefined;

      await withService(
        options,
        context,
        async (service, resolved) => {
          let scopeId: string;
          let message: string;
          if (resolved.type === "remote") {
            scopeId = resolveRemoteConfigScope(options).packageId || "";
            message = `[OK] Configuration '${key}' deleted from remote server`;
          } else if (options.global) {
            scopeId = "global";
            message = `[OK] Global configuration '${key}' deleted`;
          } else if (upstreamEntry) {
            scopeId = upstreamEntry.packageId;
            message = `[OK] Configuration '${key}' deleted for package '${scopeId}'`;
          } else if (!root) {
            if (options.package) {
              throw packageNotFoundError(options.package);
            }
            scopeId = "global";
            message = `[OK] Global configuration '${key}' deleted`;
          } else {
            scopeId = loadProjectConfig(root).id;
            message = `[OK] Configuration '${key}' deleted for package '${scopeId}'`;
          }
          await service.management?.config.delete(scopeId, key);
          writeStdout(message, context);
        },
        { localRoot: root || undefined }
      );
    });
}
