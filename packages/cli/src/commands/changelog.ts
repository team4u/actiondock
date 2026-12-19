import { readFile } from "node:fs/promises";
import type { Command } from "commander";
import { ArgumentError, CHANGELOG_UNAVAILABLE, ExecutionError } from "../errors";
import { createSuccessEnvelope, renderResult } from "../renderer";
import type { CliContext } from "../types";
import {
  CHANGELOG_RELEASE_LIMIT,
  RELEASES_URL,
  parseChangelog,
  parseChangelogVersion,
  renderChangelogRelease,
  type ChangelogRelease,
} from "../utils/changelog";
import { CLI_VERSION } from "./index";

const changelogUrl = new URL("../../dist/CHANGELOG.md", import.meta.url);
const releasesHint = `See GitHub Releases: ${RELEASES_URL}`;

export function registerChangelogCommand(program: Command, context?: CliContext): void {
  program
    .command("changelog [version]")
    .description("Show release notes shipped with this ActionDock CLI")
    .option("--limit <count>", `Show up to ${CHANGELOG_RELEASE_LIMIT} recent releases, newest first`)
    .action(async (versionArg: string | undefined, options: { limit?: string }, command: Command) => {
      const { limit } = options;
      if (versionArg !== undefined && limit !== undefined) {
        throw new ArgumentError("Specify either a version or --limit.");
      }
      const version = versionArg === undefined ? CLI_VERSION : parseChangelogVersion(versionArg);
      if (!version) throw new ArgumentError(`Invalid release version: ${versionArg}`);
      const count = limit === undefined ? 1 : Number(limit);
      if (limit !== undefined && (!/^[1-9]\d*$/.test(limit) || !Number.isSafeInteger(count))) {
        throw new ArgumentError("--limit must be a positive integer.");
      }

      let releases: ChangelogRelease[];
      try {
        releases = parseChangelog(await readFile(changelogUrl, "utf8"));
      } catch (error) {
        throw new ExecutionError("Could not read the changelog shipped with this CLI.", {
          reason: error instanceof Error ? error.message : String(error),
        }, CHANGELOG_UNAVAILABLE, `Reinstall or rebuild ActionDock. ${releasesHint}`);
      }

      const current = releases.findIndex((entry) => entry.version === CLI_VERSION);
      if (current === -1) {
        throw new ExecutionError(`The bundled changelog has no entry for installed version ${CLI_VERSION}.`,
          { version: CLI_VERSION }, CHANGELOG_UNAVAILABLE, releasesHint);
      }
      const available = releases.slice(current, current + CHANGELOG_RELEASE_LIMIT);
      const selected = limit === undefined ? available.filter((entry) => entry.version === version) : available.slice(0, count);
      if (selected.length === 0) {
        throw new ArgumentError(`Version ${version} is outside the bundled release history.`, { version }, "NOT_FOUND", releasesHint);
      }

      renderResult(createSuccessEnvelope({ version: CLI_VERSION, releases: selected }), {
        json: command.optsWithGlobals<{ json?: boolean }>().json,
        humanFormatter: () => selected.map(renderChangelogRelease).join("\n\n"),
        context,
      });
    });
}
