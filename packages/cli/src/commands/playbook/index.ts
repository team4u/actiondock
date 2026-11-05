import { Command } from "commander";
import type { CliContext } from "../../types";
import { registerPlaybookCreateCommand } from "./create";
import { registerPlaybookListCommand } from "./list";
import { registerPlaybookShowCommand } from "./show";
import { registerPlaybookValidateCommand } from "./validate";

export { handlePlaybookCreate } from "./create";

/**
 * 注册 Playbook 命令集合（list、show、validate、create）。
 *
 * @param program Commander 根程序对象
 * @param context 命令行上下文
 */
export function registerPlaybookCommands(program: Command, context?: CliContext): void {
  const pbCmd = program
    .command("playbook")
    .description("Manage task Playbooks (Task SOPs for AI Agents)");

  registerPlaybookListCommand(pbCmd, context);
  registerPlaybookShowCommand(pbCmd, context);
  registerPlaybookValidateCommand(pbCmd, context);
  registerPlaybookCreateCommand(pbCmd, context);
}
