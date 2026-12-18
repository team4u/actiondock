import {
  isConfigTemplate,
  isSecretConfigKey,
  redactConfigValue,
  resolveConfigDeclaration,
} from "@actiondock/core/project";
import {
  buildUpstreamProjectConfig,
  getUpstreamsConfigPath,
} from "@actiondock/core/upstream";
import type { ConfigSource } from "@actiondock/core";
import type { Command } from "commander";
import { notInProjectError } from "../../errors";
import { renderConfigSchema, renderResult } from "../../renderer";
import {
  buildMergedConfigEntries,
  buildMergedConfigEntriesForConfig,
} from "../../services/config-merge";
import type { CliContext } from "../../types";
import {
  applyTargetOptions,
  getEffectiveOptions,
  requirePackageRoot,
  resolveUpstreamPackageEntry,
  withService,
} from "../../utils";

/**
 * 注册 config schema 子命令：检查声明配置的解析状态。
 *
 * 状态推导复用跨作用域合并视图：
 * - 模板通配声明单独展示状态 TEMPLATE，并统计已存储匹配具体键数量，不参与 missing 统计；
 * - 非模板项以 configured 显式来源判定为 SET；
 * - 携带声明默认值时判定为 DEFAULT，且对外安全视图中敏感 defaultValue 严格脱敏；
 * - 其余缺失项判定为 MISSING。
 *
 * @param configCmd config 命令实例
 * @param context CLI 上下文
 */
export function registerConfigSchemaCommand(configCmd: Command, context?: CliContext): void {
  applyTargetOptions(
    configCmd
      .command("schema [identifier]")
      .alias("check")
      .description("Inspect declared configuration requirements and check resolution status")
      .option("-P, --package <id>", "Target package ID or path")
  )
    .option("--data-dir <path>", "Custom database storage directory")
    .option("--json", "Output as JSON")
    .action(async (identifier: string | undefined, rawOptions: any, cmd: any) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      const targetPkg = identifier || options.package;
      const upstreamEntry = targetPkg
        ? resolveUpstreamPackageEntry(targetPkg, context?.customHome)
        : undefined;
      const resolvedScope = upstreamEntry
        ? {
            root: `${getUpstreamsConfigPath(context?.customHome)}#${upstreamEntry.name}`,
            projConfig: buildUpstreamProjectConfig(upstreamEntry),
          }
        : requirePackageRoot(targetPkg, {
            loadConfig: true,
            hint: "Usage: ad config schema [package-id] or cd into a project directory.",
          });
      const { root, projConfig } = resolvedScope;

      const declared = projConfig.config || {};

      // 远端目标显式拒绝
      if (options.profile || options.server) {
        throw notInProjectError(
          "'ad config schema' only supports local projects. Remote targets are not supported for schema inspection."
        );
      }

      await withService(
        options,
        context,
        async (service) => {
          const merged = upstreamEntry
            ? await buildMergedConfigEntriesForConfig(projConfig, service)
            : await buildMergedConfigEntries(root, service);
          const mergedByKey = new Map(merged.map((entry) => [entry.key, entry]));

          const projectConfigList = (await service.management?.config.list(projConfig.id)) ?? [];
          const globalConfigList = (await service.management?.config.list("global")) ?? [];
          const allStoredKeys = new Set([
            ...projectConfigList.filter((c) => c.configured).map((c) => c.key),
            ...globalConfigList.filter((c) => c.configured).map((c) => c.key),
          ]);

          const items = Object.keys(declared).map((key) => {
            const itemDef = declared[key];
            const isSecret = isSecretConfigKey(key, itemDef);

            if (isConfigTemplate(key)) {
              let matchCount = 0;
              for (const storedKey of allStoredKeys) {
                const resolved = resolveConfigDeclaration(declared, storedKey);
                if (resolved?.template === key) {
                  matchCount++;
                }
              }

              return {
                key,
                required: false,
                secret: isSecret,
                status: "TEMPLATE",
                // 模板不是生效来源，source null；模板语义由 status TEMPLATE 表达
                source: null as ConfigSource | null,
                description: itemDef.description || "",
                matchCount,
              };
            }

            const mergedEntry = mergedByKey.get(key);
            const isConfigured = Boolean(mergedEntry?.configured);

            let status: "SET" | "DEFAULT" | "MISSING" = "MISSING";
            let source: ConfigSource | null = null;

            if (isConfigured && mergedEntry?.source && mergedEntry.source !== "default") {
              status = "SET";
              source = mergedEntry.source;
            } else if (itemDef.default !== undefined) {
              status = "DEFAULT";
              source = "default";
            }
            // 缺失项 source null，语义由 status MISSING 表达

            // 严禁泄露敏感项默认值明文，统一采用核心脱敏视图
            const sanitizedDefault =
              itemDef.default !== undefined
                ? redactConfigValue(itemDef.default, itemDef).value
                : undefined;

            return {
              key,
              required: Boolean(itemDef.required),
              secret: isSecret,
              status,
              source,
              description: itemDef.description || "",
              ...(sanitizedDefault !== undefined ? { defaultValue: sanitizedDefault } : {}),
              hasValue: isConfigured || itemDef.default !== undefined,
            };
          });

          // 模板项不参与 missing/required 统计
          const missingRequired = items.filter(
            (i) => i.status !== "TEMPLATE" && i.required && i.status === "MISSING"
          );
          const ok = missingRequired.length === 0;

          const result = {
            packageId: projConfig.id,
            projectRoot: root,
            ok,
            missingCount: missingRequired.length,
            configs: items,
            ...(!ok
              ? {
                  hints: [
                    `Tip: Run 'ad config setup -P ${projConfig.id} --missing --browser' to configure required settings.`,
                  ],
                }
              : {}),
          };

          renderResult(result, {
            json: options.json,
            humanFormatter: () => renderConfigSchema(items, projConfig.id, root) + "\n",
            context,
          });

          if (!ok) {
            if (context) {
              context.exitCode = 1;
            }
            process.exitCode = 1;
          }
        },
        { localRoot: upstreamEntry ? undefined : root }
      );
    });
}
