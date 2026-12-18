import { findProjectRoot } from "@actiondock/core";
import { decodeUtf8Strict, parseJsonWithoutDuplicates, readRegularFileBounded, readStdinBounded } from "@actiondock/core/project";
import type { Command } from "commander";
import { ArgumentError, notInProjectError } from "../../errors";
import { renderResult } from "../../renderer";
import type { CliContext } from "../../types";
import { getEffectiveOptions } from "../../utils";

export function registerActionImport(action: Command, context?: CliContext): void {
  action.command("import <file>")
    .description("Generate native Actions from a JSON batch or OpenAPI document (use - for stdin)")
    .option("--dry-run", "Preview actions, target programs or origins and secret keys without writing files")
    .option("--operation <ids...>", "Select OpenAPI operation IDs")
    .action(async (file: string, raw, cmd) => {
      const options = getEffectiveOptions(raw, cmd);
      const root = findProjectRoot();
      if (!root) throw notInProjectError();
      const signal = context?.control?.signal;
      const text = file === "-"
        ? await readStdinBounded(context?.stdin, { signal })
        : decodeUtf8Strict(await readRegularFileBounded(file, { signal }));
      let input: unknown;
      try {
        input = parseJsonWithoutDuplicates(text);
      } catch {
        throw new ArgumentError("Expected a JSON document with unique keys", undefined, "INVALID_JSON");
      }
      signal?.throwIfAborted();
      const { importActions } = await import("../../services/action-import/project");
      const report = await importActions(root, input, { dryRun: !!options.dryRun, operations: options.operation, signal });
      renderResult(report, {
        json: options.json,
        context,
        humanFormatter: () => [
          `${report.dryRun ? "Preview" : "Imported"} ${report.actions.length} action(s) in ${report.packageId}`,
          ...report.actions.map(a => `${a.id} (${a.target}) -> ${a.entry}${a.sideEffects ? " [side effects]" : ""}`),
          ...(report.secrets.length ? [`Secret configuration keys: ${report.secrets.join(", ")}`] : []),
          report.warning,
        ].join("\n"),
      });
    });
}
