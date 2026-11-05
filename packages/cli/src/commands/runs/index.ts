import { Command } from "commander";
import type { CliContext } from "../../types";
import { registerRunsCancelCommand } from "./cancel";
import { registerRunsClearCommand } from "./clear";
import { registerRunsListCommand } from "./list";
import { registerRunsShowCommand } from "./show";
import { registerRunsWatchCommand } from "./watch";

export { normalizeRequestIds } from "./shared";

/**
 * 注册 runs 动作执行历史管理命令（list、show、watch、cancel、clear）。
 *
 * @param program Commander 实例
 * @param context 命令行上下文
 */
export function registerRunsCommands(program: Command, context?: CliContext): void {
  const runsCmd = program
    .command("runs")
    .description("Inspect action execution history");

  registerRunsListCommand(runsCmd, context);
  registerRunsShowCommand(runsCmd, context);
  registerRunsWatchCommand(runsCmd, context);
  registerRunsCancelCommand(runsCmd, context);
  registerRunsClearCommand(runsCmd, context);
}
