import { buildConfigEnvChecks } from "@actiondock/core/project";
import { fetchRemoteConfigEnv } from "@actiondock/core/profile";
import type { Command } from "commander";
import { renderConfigEnv, renderResult } from "../../renderer";
import type { CliContext, EnvCheckItem } from "../../types";
import { applyTargetOptions, getEffectiveOptions, requirePackageRoot, resolveTargetFromOptions } from "../../utils";
import { resolveRemoteConfigScope } from "./remote-helper";

/**
 * 注册 config env 子命令：诊断环境变量对声明配置的满足率。
 *
 * @param configCmd config 命令实例
 * @param context 命令行上下文
 */
export function registerConfigEnvCommand(configCmd: Command, context?: CliContext): void {
  applyTargetOptions(
    configCmd
      .command("env [identifier]")
      .description("Diagnose environment variable satisfaction for declared configuration")
      .option("-P, --package <id>", "Target package ID or path")
  )
    .option("--json", "Output as JSON")
    .action(async (identifier: string | undefined, rawOptions: any, cmd: any) => {
    const options = getEffectiveOptions(rawOptions, cmd);
    const targetPkg = identifier || options.package;
    const target = resolveTargetFromOptions(options, context);

    let payload: unknown;
    let envChecks: EnvCheckItem[];
    let packageId: string | undefined;

    if (target.type === "remote") {
      const scope = resolveRemoteConfigScope({ package: targetPkg });
      const res = await fetchRemoteConfigEnv(target.serverUrl!, target.token, scope.packageId, {
        allowInsecureHttp: Boolean(options.allowInsecureHttp),
        insecure: target.insecure,
      });
      payload = res;
      envChecks = res.envChecks || [];
      packageId = res.packageId;
    } else {
      const { root, projConfig } = requirePackageRoot(targetPkg, {
        loadConfig: true,
        hint: "Usage: ad config env [package-id] or cd into a project directory.",
      });
      envChecks = buildConfigEnvChecks(projConfig.config || {}, projConfig.id);
      packageId = projConfig.id;
      payload = {
        packageId,
        projectRoot: root,
        ok: envChecks.every((c) => !c.required || c.satisfied),
        envChecks,
      };
    }

    renderResult(payload, {
      json: options.json,
      humanFormatter: () => renderConfigEnv(envChecks, packageId),
      context,
    });

    if (!envChecks.every((c: any) => !c.required || c.satisfied)) {
      process.exitCode = 1;
    }
  });
}
