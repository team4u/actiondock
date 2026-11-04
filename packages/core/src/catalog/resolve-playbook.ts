import { existsSync } from "node:fs";
import { aggregatePackagePlaybooks } from "../project/loader";
import type { PlaybookDefinition } from "../project/types";
import { getPackageSlug } from "../utils";
import { ActionDockError, INVALID_ACTION_REF, NOT_FOUND, PACKAGE_NOT_FOUND } from "../errors";
import type { PackageGraph, PackageNode } from "./graph";

function getNodePlaybooks(node: PackageNode): Map<string, PlaybookDefinition> {
  return aggregatePackagePlaybooks(
    node.root && existsSync(node.root) ? node.root : undefined,
    node.manifest?.playbooks as Record<string, any> | undefined,
    { playbooksDir: node.manifest?.playbooksDir, warnLabel: `package '${node.identity.id}'` }
  );
}

/**
 * Playbook 解析结果。
 */
export interface ResolvedPlaybook {
  /** 所属包标识 */
  readonly packageId: string;
  /** 项目物理根目录绝对路径 */
  readonly projectRoot: string;
  /** 规程标识 */
  readonly playbookId: string;
  /** 规程定义实体 */
  readonly playbook: PlaybookDefinition;
}

export interface ResolvePlaybookContext {
  /** 包拓扑图单一事实源 */
  readonly graph: PackageGraph;
  /** 调用方所在包标识（可选） */
  readonly caller?: string;
}

/**
 * 纯领域规程解析函数 resolvePlaybook。
 * 基于 PackageGraph 替代原 registry 内部的 resolvePlaybookProject 启发式搜索。
 */
export function resolvePlaybook(
  identifier: string,
  context: ResolvePlaybookContext
): ResolvedPlaybook {
  const str = identifier.trim();

  // 1. scoped 形式解析：<package-id>/<playbook-id>
  if (str.includes("/")) {
    const lastSlashIndex = str.lastIndexOf("/");
    const targetPackage = str.slice(0, lastSlashIndex);
    const playbookId = str.slice(lastSlashIndex + 1);

    const node =
      context.graph.packages.get(targetPackage) ||
      Array.from(context.graph.packages.values()).find(
        (n) => getPackageSlug(n.identity.id) === targetPackage
      );

    if (!node) {
      throw new ActionDockError(PACKAGE_NOT_FOUND, `Package '${targetPackage}' not found`);
    }

    const playbooks = getNodePlaybooks(node);
    const playbook = playbooks.get(playbookId);
    if (!playbook) {
      throw new ActionDockError(
        NOT_FOUND,
        `Playbook '${playbookId}' not found in package '${node.identity.id}' (${node.root})`
      );
    }

    return {
      packageId: node.identity.id,
      projectRoot: node.root,
      playbookId,
      playbook,
    };
  }

  // 2. 优先在 caller 调用方包中匹配
  if (context.caller) {
    const callerNode = context.graph.packages.get(context.caller);
    if (callerNode) {
      const playbooks = getNodePlaybooks(callerNode);
      const pb = playbooks.get(str);
      if (pb) {
        return {
          packageId: callerNode.identity.id,
          projectRoot: callerNode.root,
          playbookId: str,
          playbook: pb,
        };
      }
    }
  }

  // 3. 全局搜索
  const matches: Array<{
    packageId: string;
    projectRoot: string;
    playbookId: string;
    playbook: PlaybookDefinition;
  }> = [];

  for (const node of context.graph.packages.values()) {
    try {
      const playbooks = getNodePlaybooks(node);
      const pb = playbooks.get(str);
      if (pb) {
        matches.push({
          packageId: node.identity.id,
          projectRoot: node.root,
          playbookId: str,
          playbook: pb,
        });
      }
    } catch {
      // 忽略单个包加载异常
    }
  }

  if (matches.length === 1) {
    return matches[0];
  }

  if (matches.length > 1) {
    const pkgList = matches.map((m) => `'${m.packageId}'`).join(", ");
    throw new ActionDockError(
      INVALID_ACTION_REF,
      `Playbook '${str}' is provided by multiple linked packages: ${pkgList}. Please specify using '<package-id>/${str}'.`
    );
  }

  throw new ActionDockError(NOT_FOUND, `Playbook '${str}' not found in any registered package`);
}
