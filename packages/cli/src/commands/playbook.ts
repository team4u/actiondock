/**
 * playbook 命令集合入口的稳定引用垫层。
 *
 * 实际实现按子命令拆分至 commands/playbook/ 目录：
 * list、show、validate、create 与共享辅助。
 * 本文件仅保留原模块路径的再导出，避免既有相对导入路径失效。
 */
export { registerPlaybookCommands, handlePlaybookCreate } from "./playbook/index";
