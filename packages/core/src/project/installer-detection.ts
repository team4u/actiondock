import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * 自动安装支持的包管理器白名单（单一事实源）。
 *
 * loader 的宽松探测路径（getInstallCommand）与依赖规划器
 * （resolvePackageManagerPlan）共用同一白名单与锁文件探测表，
 * 杜绝同一决策域内两处口径各自漂移。
 */
export const ALLOWED_INSTALLERS = new Set(["npm", "bun"]);

/**
 * 包管理器锁文件归属探测表（单一事实源，按探测优先级排序）。
 *
 * 仅覆盖自动安装域支持的 npm 与 bun；pnpm 与 yarn 工程由依赖规划器
 * 显式引导手动准备依赖，不参与自动探测决策。
 */
export const INSTALLER_LOCKFILES: readonly {
  installer: "npm" | "bun";
  lockFiles: readonly string[];
}[] = [
  { installer: "bun", lockFiles: ["bun.lockb", "bun.lock"] },
  { installer: "npm", lockFiles: ["package-lock.json", "npm-shrinkwrap.json"] },
];

/**
 * 判断安装根是否存在指定包管理器归属的锁文件。
 */
export function hasInstallerLockfile(installRoot: string, installer: "npm" | "bun"): boolean {
  const entry = INSTALLER_LOCKFILES.find((item) => item.installer === installer);
  return entry ? entry.lockFiles.some((lockFile) => existsSync(join(installRoot, lockFile))) : false;
}

/**
 * 按探测表优先级返回安装根下首个命中锁文件的包管理器。
 */
export function detectLockfileInstaller(installRoot?: string): "npm" | "bun" | undefined {
  if (!installRoot) return undefined;
  return INSTALLER_LOCKFILES.find(({ installer }) => hasInstallerLockfile(installRoot, installer))
    ?.installer;
}
