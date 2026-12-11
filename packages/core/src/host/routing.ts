import type { ActionRef } from "@actiondock/sdk";
import type {
  PackageRuntime,
  ActionSpec,
  PlaybookSpec,
  PlaybookSummary,
} from "../package/types";
import {
  parseActionRefLoose,
  resolveAction,
  resolvePlaybook,
  type ActionCatalog,
  type PackageGraph,
  type ResolvedAction,
} from "../catalog";
import { InvocationPolicy } from "../invocation/policy";
import { ActionDockError, PACKAGE_NOT_FOUND, UNDECLARED_ACTION_DEPENDENCY } from "../errors";

type VisibilityScope = { hostPublicPackageIds: ReadonlySet<string>; graph: PackageGraph };

const rootVisibilityPolicy = new InvocationPolicy();

/**
 * 根调用可见性判定：非公开包且存在依赖图时，交由图委托规则裁决。
 */
export function isRootCallVisible(
  packageId: string,
  actionId: string,
  hostPublicPackageIds: ReadonlySet<string>,
  graph?: PackageGraph
): boolean {
  return (
    rootVisibilityPolicy.checkRootVisibility(packageId, actionId, {
      hostPublicPackageIds,
      graph,
    }) === undefined
  );
}

/** 判定包的 Playbook 是否对根调用可见（公开包或根工程直接依赖）。 */
function isPlaybookPackageVisible(packageId: string, visibility: VisibilityScope): boolean {
  if (visibility.hostPublicPackageIds.has(packageId)) {
    return true;
  }
  const rootNode = visibility.graph.root ? visibility.graph.getNode(visibility.graph.root.id) : undefined;
  return Boolean(rootNode?.directDependencies.has(packageId));
}

/**
 * 按包标识构造未找到错误信息：优先透传链接包加载失败的精准诊断。
 */
export function packageNotFoundMessage(
  packageId: string,
  failedLinkedPackages: ReadonlyMap<string, { path: string; error: string }>
): string {
  const failed = failedLinkedPackages.get(packageId);
  if (failed) {
    return `Package '${packageId}' not found in host (failed to load from '${failed.path}': ${failed.error})`;
  }
  return `Package '${packageId}' not found in host`;
}

/**
 * 静态查询并聚合可见包的 Playbook 规程摘要（带包前缀限定）。
 */
export async function listVisiblePlaybooks(
  runtimes: readonly PackageRuntime[],
  visibility: VisibilityScope
): Promise<PlaybookSummary[]> {
  const results: PlaybookSummary[] = [];
  for (const runtime of runtimes) {
    if (!isPlaybookPackageVisible(runtime.packageId, visibility)) {
      continue;
    }
    const runtimePlaybooks = await runtime.listPlaybooks();
    for (const item of runtimePlaybooks) {
      const qualifiedId =
        runtimes.length > 1 && !item.id.includes("/")
          ? `${runtime.packageId}/${item.id}`
          : item.id;
      results.push({
        ...item,
        id: qualifiedId,
        packageId: runtime.packageId,
      });
    }
  }
  return results;
}

/**
 * 静态查询指定 Playbook 规范：基于 resolvePlaybook 统一纯领域解析。
 */
export async function describeVisiblePlaybook(
  runtimes: readonly PackageRuntime[],
  id: string,
  visibility: VisibilityScope
): Promise<PlaybookSpec> {
  const resolved = resolvePlaybook(id, { graph: visibility.graph });
  if (!isPlaybookPackageVisible(resolved.packageId, visibility)) {
    throw new ActionDockError(
      UNDECLARED_ACTION_DEPENDENCY,
      `UNDECLARED_ACTION_DEPENDENCY: Playbook '${id}' belongs to undeclared transitive package '${resolved.packageId}'`
    );
  }

  const runtime = runtimes.find((a) => a.packageId === resolved.packageId);
  if (!runtime) {
    throw new ActionDockError(
      PACKAGE_NOT_FOUND,
      `Package '${resolved.packageId}' not found in host`
    );
  }
  return runtime.describePlaybook(resolved.playbookId);
}

/**
 * 静态查询指定 Action 规范：基于 resolveAction 统一纯领域解析。
 */
export async function describeActionAcrossRuntimes(
  ref: ActionRef | string,
  runtimes: readonly PackageRuntime[],
  visibility: VisibilityScope,
  failedLinkedPackages: ReadonlyMap<string, { path: string; error: string }>,
  catalog: ActionCatalog,
  graph: PackageGraph
): Promise<ActionSpec> {
  const parsed = parseActionRefLoose(ref);
  if (parsed.packageId && failedLinkedPackages.has(parsed.packageId)) {
    throw new ActionDockError(
      PACKAGE_NOT_FOUND,
      packageNotFoundMessage(parsed.packageId, failedLinkedPackages)
    );
  }

  let resolved: ResolvedAction;
  try {
    resolved = resolveAction(ref, { graph, catalog });
  } catch (err: any) {
    if (err.code === PACKAGE_NOT_FOUND && parsed.packageId) {
      throw new ActionDockError(PACKAGE_NOT_FOUND, packageNotFoundMessage(parsed.packageId, failedLinkedPackages));
    }
    throw err;
  }

  if (
    !isRootCallVisible(
      resolved.package.id,
      resolved.ref.actionId,
      visibility.hostPublicPackageIds,
      graph
    )
  ) {
    throw new ActionDockError(
      UNDECLARED_ACTION_DEPENDENCY,
      `UNDECLARED_ACTION_DEPENDENCY: Action '${resolved.package.id}/${resolved.ref.actionId}' is not declared as a direct dependency in actiondock.json and is not delegated by a visible playbook`
    );
  }

  const runtime = runtimes.find((a) => a.packageId === resolved.package.id);
  if (!runtime) {
    throw new ActionDockError(
      PACKAGE_NOT_FOUND,
      packageNotFoundMessage(resolved.package.id, failedLinkedPackages)
    );
  }

  const spec = await runtime.describeAction(resolved.ref.actionId);
  return {
    ...spec,
    packageId: runtime.packageId,
  };
}
