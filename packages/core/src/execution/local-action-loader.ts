/**
 * 工程磁盘 Action 装载器：执行引擎的兑底装载职责单一事实源。
 *
 * 从执行引擎迁出的「包加载」职责：
 * - 工程根目录存在性探测、工程配置读取（actiondock.json）与
 *   Action 源文件模块加载（loadActions）全部收敛于此；
 * - 失败统一经 describeActionLoadFailure 转译为结构化 resolveError，
 *   执行引擎只消费解析结果，不再内嵌工程装载细节；
 * - 目录探测与配置读取走 fs/promises，不阻塞事件循环。
 */
import type { ActionDefinition } from "@actiondock/sdk";
import { loadActions, loadProjectConfigAsync } from "../project/loader";
import type { ProjectConfig } from "../project/types";
import type { ModuleLoader } from "../platform/module-loader";
import { describeActionLoadFailure } from "../errors";
import { ACTION_NOT_FOUND } from "../errors";
import { pathExistsAsync } from "../utils";
import { SIDE_EFFECTS_ANNOTATION } from "./side-effect-run";

/** 工程磁盘装载结果：命中 Action 或结构化解析错误（二者互斥）。 */
export interface LocalActionLoadResult {
  action?: ActionDefinition;
  resolveError?: {
    code: string;
    message: string;
    details?: unknown;
    hint?: string;
  };
}

/** 工程磁盘装载器端口：执行引擎兑底装载的委托契约。 */
export type LocalActionLoader = (
  targetPackageId: string,
  actionId: string
) => Promise<LocalActionLoadResult>;

/** 工程磁盘装载器依赖（由包运行时装配时注入）。 */
export interface LocalActionLoaderOptions {
  /** 工程根目录（缺省或目录不存在时按未命中处理） */
  projectRoot?: string;
  /** 已加载的工程配置（存在时免重复读盘） */
  projectConfig?: ProjectConfig;
  /** 可选注入的模块加载器 */
  moduleLoader?: ModuleLoader;
  /** 装载结果归属的包标识（错误转译上下文） */
  packageId: string;
}

/**
 * 创建工程磁盘 Action 装载器。
 *
 * 契约：首跳未命中注册表与注入解析器时由执行引擎兑底调用；
 * 未命中返回带 ACTION_NOT_FOUND 的 resolveError；工程配置或
 * Action 模块加载失败返回 describeActionLoadFailure 转译的结构化错误。
 */
export function createLocalActionLoader(
  options: LocalActionLoaderOptions
): (targetPackageId: string, actionId: string) => Promise<LocalActionLoadResult> {
  const { projectRoot, projectConfig, moduleLoader, packageId } = options;
  return async function loadFromProjectDisk(
    targetPackageId: string,
    targetActionId: string
  ): Promise<LocalActionLoadResult> {
    if (!projectRoot || !(await pathExistsAsync(projectRoot))) {
      return {
        action: undefined,
        resolveError: {
          code: ACTION_NOT_FOUND,
          message: `Action '${targetActionId}' not found in package '${targetPackageId}'`,
        },
      };
    }

    let config: ProjectConfig;
    try {
      config = projectConfig || (await loadProjectConfigAsync(projectRoot));
    } catch (err: any) {
      const resolveError = describeActionLoadFailure(err, {
        actionId: targetActionId,
        packageId,
        projectRoot,
      });
      return { action: undefined, resolveError };
    }

    let actionsMap: Map<string, ActionDefinition>;
    try {
      actionsMap = await loadActions(projectRoot, config.actionsDir, {
        loader: moduleLoader,
      });
    } catch (err: any) {
      const resolveError = describeActionLoadFailure(err, {
        actionId: targetActionId,
        packageId,
        projectRoot,
      });
      return { action: undefined, resolveError };
    }

    const matched = actionsMap.get(targetActionId);
    if (matched) {
      if (config.actions?.[targetActionId]?.annotations?.[SIDE_EFFECTS_ANNOTATION] === true) {
        matched.annotations = { ...matched.annotations, [SIDE_EFFECTS_ANNOTATION]: true };
      }
      return { action: matched };
    }

    return {
      action: undefined,
      resolveError: {
        code: ACTION_NOT_FOUND,
        message: `Action '${targetActionId}' not found in package '${targetPackageId}'`,
      },
    };
  };
}
