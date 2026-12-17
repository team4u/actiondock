import {
  addProfile,
  checkRemoteHealth,
  getProfile,
  listProfiles,
  loadProfiles,
  removeProfile,
  resolveProfileToken,
  resolveTarget,
  updateProfile,
  useProfile,
} from "@actiondock/core/profile";
import { toSnakeUpperCase } from "@actiondock/core";
import {
  filterWithFallbackInfo,
  maskSecretValue,
} from "@actiondock/core/project";
import { Command } from "commander";
import {
  ArgumentError,
  ExecutionError,
  wrapAsExecutionError,
} from "../errors";
import { renderResult, writeStderr, writeStdout } from "../renderer";
import { getEffectiveOptions, resolveFallbackStrategy, resolveIntent } from "../utils";

export function registerProfileCommands(program: Command): void {
  const profileCmd = program
    .command("profile")
    .description("Manage multi-cloud and remote execution profiles");

  registerProfileListCommand(profileCmd);
  registerProfileAddCommand(profileCmd);
  registerProfileUpdateCommand(profileCmd);
  registerProfileUseCommand(profileCmd);
  registerProfileShowCommand(profileCmd);
  registerProfileRemoveCommand(profileCmd);
  registerProfileTestCommand(profileCmd);
}

/** Token 的掩码或明文展示：reveal 开关决定是否透出真实值。 */
function renderTokenDisplay(token: string | undefined, reveal: boolean): string | undefined {
  if (token === undefined) return undefined;
  return reveal ? token : maskSecretValue(token);
}

/** 明文 Token 存储的弃用告警（add 与 update 共用）。 */
function warnPlainTokenDeprecated(): void {
  writeStderr(
    "Warning: storing tokens directly in profiles.json is deprecated. Use --token-env or standard environment variables (e.g. ACTIONDOCK_<PROFILE>_TOKEN) instead."
  );
}

/** ad profile list [patterns...] */
function registerProfileListCommand(profileCmd: Command): void {
  profileCmd
    .command("list [patterns...]")
    .description("List all configured profiles")
    .option("-i, --intent <pattern>", "Regex or fuzzy intent filter; falls back to full list when no match")
    .option("--reveal, --show-secrets", "Reveal plain text values for tokens")
    .option("--fallback", "Enable fallback to full list when no items match intent")
    .option("--no-fallback", "Disable fallback to full list when no items match intent")
    .option("--json", "Output as JSON")
    .action((patterns, rawOptions, cmd) => {
      try {
        const options = getEffectiveOptions(rawOptions, cmd);
        const effectiveIntent = resolveIntent(options.intent, patterns);
        const { isMachine, shouldFallback } = resolveFallbackStrategy(options);
        const reveal = Boolean(options.reveal || options.showSecrets);

        const list = listProfiles();
        const enriched = list.map((p) => {
          const resolved = resolveProfileToken(p.name, p.entry);
          return {
            name: p.name,
            isCurrent: p.isCurrent,
            serverUrl: p.entry.serverUrl,
            description: p.entry.description || "",
            tokenEnv: p.entry.tokenEnv,
            tokenConfigured: resolved.source !== "none",
            tokenSource: resolved.source,
            token: renderTokenDisplay(resolved.token, reveal),
            insecure: Boolean(p.entry.insecure),
          };
        });

        const filterRes = filterWithFallbackInfo(
          enriched,
          effectiveIntent,
          [(p) => p.name, (p) => p.serverUrl, (p) => p.description, (p) => p.tokenSource, (p) => (p.insecure ? "insecure" : "")],
          shouldFallback
        );

        if (filterRes.isFallback && isMachine) {
          renderResult(
            { items: filterRes.items, isFallback: true, matchedCount: 0 },
            { json: options.json }
          );
          return;
        }

        renderResult(filterRes.items, {
          json: options.json,
          humanFormatter: () => {
            const lines = ["ActionDock Execution Profiles:\n"];
            if (filterRes.isFallback && effectiveIntent) {
              lines.push(`(No profiles matched intent '${effectiveIntent}', showing all profiles)\n`);
            }
            for (const item of filterRes.items) {
              const currentMarker = item.isCurrent ? "* " : "  ";
              let tokenInfo = "";
              if (item.tokenSource === "tokenEnv") {
                tokenInfo = ` [token: env(${item.tokenEnv})]`;
              } else if (item.tokenSource === "profileEnv") {
                tokenInfo = ` [token: env(ACTIONDOCK_${toSnakeUpperCase(item.name)}_TOKEN)]`;
              } else if (item.tokenSource === "profile") {
                tokenInfo = ` [token: stored in profile]`;
              } else if (item.tokenSource === "globalEnv") {
                tokenInfo = ` [token: env(ACTIONDOCK_TOKEN)]`;
              }

              if (reveal && item.token) {
                tokenInfo += ` = ${item.token}`;
              }

              const insecureTag = item.insecure ? " [insecure]" : "";
              const desc = item.description ? ` - ${item.description}` : "";
              lines.push(
                `${currentMarker}${item.name.padEnd(20)} ${item.serverUrl}${tokenInfo}${insecureTag}${desc}`
              );
            }
            lines.push(
              "\nUse 'ad profile use <name>' to switch or 'ad run <action> --profile <name>' to execute on a specific target."
            );
            return lines.join("\n");
          },
        });
      } catch (err: any) {
        throw wrapAsExecutionError(err);
      }
    });
}

/** ad profile add <name> */
function registerProfileAddCommand(profileCmd: Command): void {
  profileCmd
    .command("add <name>")
    .description("Add or update a remote execution profile")
    .requiredOption("-s, --server <url>", "Remote ActionDock server URL (e.g. http://1.2.3.4:5177)")
    .option("-t, --token <token>", "Authentication token for the remote server (deprecated; prefer --token-env)")
    .option("--token-env <env>", "Environment variable name containing the authentication token")
    .option("-d, --desc <description>", "Description of this profile/machine")
    .option("-k, --insecure", "Allow insecure server connections (skip TLS certificate validation)")
    .action((name, options) => {
      try {
        if (options.token) {
          warnPlainTokenDeprecated();
        }
        addProfile(name, {
          serverUrl: options.server,
          token: options.token,
          tokenEnv: options.tokenEnv,
          description: options.desc,
          insecure: options.insecure ? true : undefined,
        });
        writeStdout(`[OK] Profile '${name}' configured for server: ${options.server}${options.insecure ? " (insecure: true)" : ""}`);
      } catch (err: any) {
        throw wrapAsExecutionError(err);
      }
    });
}

/** ad profile update <name> */
function registerProfileUpdateCommand(profileCmd: Command): void {
  profileCmd
    .command("update <name>")
    .description("Update an existing remote execution profile")
    .option("-s, --server <url>", "Remote ActionDock server URL (e.g. http://1.2.3.4:5177)")
    .option("-t, --token <token>", "Authentication token for the remote server (deprecated; prefer --token-env)")
    .option("--token-env <env>", "Environment variable name containing the authentication token")
    .option("-d, --desc <description>", "Description of this profile/machine")
    .option("-k, --insecure", "Allow insecure server connections (skip TLS certificate validation)")
    .option("--no-insecure", "Enforce strict TLS certificate validation")
    .action((name, options) => {
      try {
        if (options.token) {
          warnPlainTokenDeprecated();
        }
        let insecure: boolean | undefined;
        if (options.insecure === true) {
          insecure = true;
        } else if (options.insecure === false) {
          insecure = false;
        }

        updateProfile(name, {
          serverUrl: options.server,
          token: options.token,
          tokenEnv: options.tokenEnv,
          description: options.desc,
          insecure,
        });
        writeStdout(`[OK] Profile '${name}' updated`);
      } catch (err: any) {
        throw wrapAsExecutionError(err);
      }
    });
}

/** ad profile use <name> */
function registerProfileUseCommand(profileCmd: Command): void {
  profileCmd
    .command("use <name>")
    .description("Switch active default profile")
    .action((name) => {
      try {
        useProfile(name);
        writeStdout(`[OK] Active profile switched to '${name}'`);
      } catch (err: any) {
        throw wrapAsExecutionError(err);
      }
    });
}

/** ad profile show [name] */
function registerProfileShowCommand(profileCmd: Command): void {
  profileCmd
    .command("show [name]")
    .description("Display details of a profile (defaults to active profile)")
    .option("--reveal, --show-secrets", "Reveal plain text values for tokens")
    .option("--json", "Output as JSON")
    .action((name, rawOptions, cmd) => {
      try {
        const options = getEffectiveOptions(rawOptions, cmd);
        const config = loadProfiles();
        const targetName = name || config.currentProfile || "local";
        const entry = getProfile(targetName);
        const reveal = Boolean(options.reveal || options.showSecrets);

        if (!entry && targetName !== "local") {
          throw new ArgumentError(`Profile '${targetName}' not found.`);
        }

        const resolved = resolveProfileToken(targetName, entry);
        const displayToken = renderTokenDisplay(resolved.token, reveal);

        const data = {
          name: targetName,
          isCurrent: config.currentProfile === targetName,
          serverUrl: entry?.serverUrl || "local",
          tokenConfigured: resolved.source !== "none",
          tokenSource: resolved.source,
          tokenEnv: entry?.tokenEnv,
          token: displayToken,
          insecure: Boolean(entry?.insecure),
          description: entry?.description || "",
        };

        renderResult(data, {
          json: options.json,
          humanFormatter: () => {
            const lines: string[] = [];
            lines.push(`Profile:      ${data.name}${data.isCurrent ? " (Active)" : ""}`);
            lines.push(`Server URL:   ${data.serverUrl}`);
            let sourceDetail = "None";
            if (data.tokenSource === "tokenEnv") {
              sourceDetail = `Environment Variable ($${data.tokenEnv})`;
            } else if (data.tokenSource === "profileEnv") {
              sourceDetail = `Profile Environment Variable ($ACTIONDOCK_${toSnakeUpperCase(data.name)}_TOKEN)`;
            } else if (data.tokenSource === "profile") {
              sourceDetail = "Stored in profiles.json (Deprecated)";
            } else if (data.tokenSource === "globalEnv") {
              sourceDetail = "Global Environment Variable ($ACTIONDOCK_TOKEN)";
            }
            lines.push(`Auth Source:  ${sourceDetail}`);
            if (data.tokenConfigured) {
              lines.push(`Token Value:  ${data.token}`);
            }
            if (data.serverUrl !== "local") {
              lines.push(`TLS Verify:   ${data.insecure ? "Disabled (Insecure)" : "Strict (Default)"}`);
            }
            if (data.description) {
              lines.push(`Description:  ${data.description}`);
            }
            return lines.join("\n");
          },
        });
      } catch (err: any) {
        throw wrapAsExecutionError(err);
      }
    });
}

/** ad profile rm / remove <name> */
function registerProfileRemoveCommand(profileCmd: Command): void {
  profileCmd
    .command("rm <name>")
    .alias("remove")
    .description("Remove a profile")
    .action((name) => {
      try {
        if (name === "local") {
          throw new ExecutionError("Cannot remove built-in 'local' profile");
        }
        const removed = removeProfile(name);
        if (!removed) {
          throw new ExecutionError(`Profile '${name}' not found`);
        }
        writeStdout(`[OK] Profile '${name}' removed`);
      } catch (err: any) {
        throw wrapAsExecutionError(err);
      }
    });
}

/** ad profile test [name] */
function registerProfileTestCommand(profileCmd: Command): void {
  profileCmd
    .command("test [name]")
    .description("Test service health and action access for a profile")
    .option("-k, --insecure", "Allow insecure TLS connections (skip TLS certificate validation)")
    .option("--allow-insecure-http", "Allow insecure HTTP connections with auth token")
    .option("--json", "Output as JSON")
    .action(async (name, rawOptions, cmd) => {
      try {
        const options = getEffectiveOptions(rawOptions, cmd);
        const target = resolveTarget({
          profile: name,
          insecure: options.insecure !== undefined ? Boolean(options.insecure) : undefined,
          allowInsecureHttp: options.allowInsecureHttp,
        });
        if (target.type === "local") {
          renderResult(
            { ok: true, type: "local", message: "Local execution" },
            {
              json: options.json,
              humanFormatter: () =>
                `Target profile '${target.profileName || "local"}' is local (runs in local runtime).`,
            }
          );
          return;
        }

        const serverUrl = target.serverUrl!;
        const health = await checkRemoteHealth(serverUrl, target.token, 5000, {
          allowInsecureHttp: target.allowInsecureHttp,
          insecure: target.insecure,
          checkActionAccess: true,
        });
        renderResult(health, {
          json: options.json,
          humanFormatter: () => {
            const url = URL.parse(serverUrl);
            const endpoint = url ? `${url.origin}${url.pathname === "/" ? "" : url.pathname}` : "profile endpoint";
            if (!health.ok) {
              const state = health.alive ? "Service is healthy" : "Connection check failed";
              return `[FAIL] ${state} at ${endpoint} (${health.latencyMs}ms). ${health.error}`;
            }
            const version = health.version ? `, Version: ${health.version}` : "";
            const access = health.actionCount === null
              ? "MCP only, accessible action count unavailable"
              : `REST, ${health.actionCount} accessible action(s)`;
            return `[OK] Connected to ${endpoint} (${health.latencyMs}ms)${version}, Status: ${health.status}. ${access}.`;
          },
        });
        if (!health.ok) {
          process.exitCode = 1;
        }
      } catch (err: any) {
        throw wrapAsExecutionError(err);
      }
    });
}
