import { loadProjectConfig } from "@actiondock/core";
import { resolvePackageRoot } from "@actiondock/core/registry";
import { ArgumentError, notInProjectError, packageNotFoundError } from "../../errors";
import type { CliContext } from "../../types";
import { resolveTargetFromOptions, resolveUpstreamPackageEntry } from "../../utils";
import type { TargetResolutionOptions } from "../../utils/target";

export function resolveLocalConfigScope(
  options: TargetResolutionOptions & { global?: boolean },
  context: CliContext | undefined,
  command: string,
) {
  const rejectRemote = () => new ArgumentError(`'${command}' is only supported for local targets and cannot be used with remote targets.`);
  if (options.profile || options.server) throw rejectRemote();
  const resolvedTarget = resolveTargetFromOptions(options, context);
  if (resolvedTarget.type !== "local") throw rejectRemote();
  if (options.global) {
    return { scopeId: "global", root: undefined, resolvedTarget, targetLabel: "全局配置（可能影响多个包，同名包级配置优先）" };
  }
  const root = resolvePackageRoot(options.package, undefined, context?.customHome) ?? undefined;
  const upstream = !root && options.package ? resolveUpstreamPackageEntry(options.package, context?.customHome) : undefined;
  const scopeId = upstream?.packageId ?? (root ? loadProjectConfig(root).id : undefined);
  if (!scopeId) {
    if (options.package) throw packageNotFoundError(options.package);
    throw notInProjectError("Please specify -P, --package <id> or cd into a package directory.");
  }
  return { scopeId, root, resolvedTarget, targetLabel: `包：${scopeId}` };
}
