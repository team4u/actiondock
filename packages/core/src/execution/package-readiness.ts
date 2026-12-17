/**
 * 服务端执行前的包就绪检查。
 *
 * 共享服务不安装依赖、不恢复事务、不修改源码目录：仅在业务代码运行前确认
 * 依赖已物化且无悬空事务，未就绪时显式报告包与修复指引。
 */
import {
  ActionDockError,
  ACTION_CANCELLED,
  PROJECT_RECOVERY_REQUIRED,
} from "../errors";
import { ensureProjectDependencies, resolveInstallRootAsync } from "../project/dependencies";
import { hasPendingTransactionsAsync } from "../project/transactions";

export interface PackageReadinessOptions {
  /** 取消信号 */
  signal?: AbortSignal;
}

/**
 * 断言包已具备执行条件：存在安装根时先检查悬空事务，再以禁装模式确认依赖就绪。
 * 任何缺口都抛出结构化错误并附修复指引，不触发安装、恢复或任何写入。
 */
export async function assertPackageDependenciesReady(
  packageRoot: string,
  options: PackageReadinessOptions = {}
): Promise<void> {
  if (options.signal?.aborted) {
    throw new ActionDockError(ACTION_CANCELLED, "Package readiness check was cancelled before execution");
  }
  // 悬空事务记录在包根或安装根的 .actiondock/transactions，与是否存在 package.json 无关
  const resolution = await resolveInstallRootAsync(packageRoot);
  const installRoot = resolution.skip ? undefined : resolution.installRoot;
  for (const root of installRoot && installRoot !== packageRoot ? [packageRoot, installRoot] : [packageRoot]) {
    if (await hasPendingTransactionsAsync(root)) {
      const hint = `Complete the interrupted transaction first: run 'ad doctor' or an owner command such as 'ad add' in '${root}', then retry the shared call.`;
      throw new ActionDockError(
        PROJECT_RECOVERY_REQUIRED,
        `Project at '${root}' has pending transactions requiring recovery before executing package '${packageRoot}'.`,
        { stage: "pre-execution-check", transactionRoot: root, packageRoot, hint },
        undefined,
        hint
      );
    }
  }
  if (!installRoot) {
    return;
  }
  await ensureProjectDependencies(packageRoot, { signal: options.signal, install: false });
}
