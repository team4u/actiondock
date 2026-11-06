import fsp from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { SelectionPlan } from "./types";

/**
 * 物化锁定生产依赖到产物 node_modules 目录（vendorDeps 开启时）。
 *
 * 构建主链异步入口：目录递归与文件拷贝全部走 fs/promises，不阻塞事件循环。
 */
export async function vendorDependencies(
  root: string,
  stagingDir: string,
  plan: SelectionPlan
): Promise<void> {
  const destNodeModules = join(stagingDir, "node_modules");
  await fsp.mkdir(destNodeModules, { recursive: true });

  // 尝试复制本地已解析的生产依赖
  const sourceCandidates = [
    join(root, "node_modules"),
    resolve(import.meta.dirname, "../../../node_modules"),
  ];

  // 嵌套 node_modules 不再跳过：多版本共存时传递依赖必须完整物化，
  // 否则产物运行时 Cannot find module 且构建阶段无任何警告；
  // 保留 .git、.bin 等目录排除（.bin 为平台相关的命令行 shim，不参与运行时模块解析）
  const copyVendorPackage = async (srcDir: string, destDir: string): Promise<void> => {
    await fsp.mkdir(destDir, { recursive: true });
    const entries = await fsp.readdir(srcDir);
    for (const entry of entries) {
      if (
        entry === ".git" ||
        entry === ".actiondock" ||
        entry === ".bin" ||
        entry === "test" ||
        entry === "tests"
      ) {
        continue;
      }
      const srcPath = join(srcDir, entry);
      const destPath = join(destDir, entry);
      try {
        const stat = await fsp.lstat(srcPath);
        if (stat.isSymbolicLink()) {
          // 软链接不进行递归物理穿越，避免链接环路死锁
          continue;
        }
        if (stat.isDirectory()) {
          await copyVendorPackage(srcPath, destPath);
        } else if (stat.isFile()) {
          await fsp.copyFile(srcPath, destPath);
        }
      } catch (err) {
        // 防御与透明：记录系统读取异常日志
        console.warn(
          `[actiondock] Warning: Failed to vendor file ${srcPath}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  };

  for (const dep of plan.dependencies.external) {
    if (dep.isDev) continue;
    for (const baseModules of sourceCandidates) {
      const srcDep = join(baseModules, dep.name);
      if (existsSync(srcDep)) {
        const targetDep = join(destNodeModules, dep.name);
        await fsp.mkdir(dirname(targetDep), { recursive: true });
        await copyVendorPackage(srcDep, targetDep);
        break;
      }
    }
  }

  // 复制 ActionDock 内部依赖
  for (const internalPkg of ["@actiondock/core", "@actiondock/sdk"]) {
    for (const baseModules of sourceCandidates) {
      const srcDep = join(baseModules, internalPkg);
      if (existsSync(srcDep)) {
        const targetDep = join(destNodeModules, internalPkg);
        await fsp.mkdir(dirname(targetDep), { recursive: true });
        await copyVendorPackage(srcDep, targetDep);
        break;
      }
    }
  }
}
