/**
 * runs 命令集合入口的稳定引用垫层。
 *
 * 实际实现按子命令拆分至 commands/runs/ 目录：
 * list、show、watch、cancel、clear 与共享辅助（requestId 归一化等）。
 * 本文件仅保留原模块路径的再导出，避免既有相对导入路径失效。
 */
export { registerRunsCommands, normalizeRequestIds } from "./runs/index";
