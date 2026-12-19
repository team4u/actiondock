export const CHANGELOG_RELEASE_LIMIT = 5;
export const RELEASES_URL = "https://github.com/team4u/actiondock/releases";

export interface ChangelogRelease {
  version: string;
  date: string;
  markdown: string;
}

const VERSION = String.raw`(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?`;
const VERSION_PATTERN = new RegExp(`^${VERSION}$`);
const HEADING_PATTERN = new RegExp(`^## v(${VERSION}) \\((\\d{4}-\\d{2}-\\d{2})\\)[ \\t]*$`);

export function parseChangelogVersion(value: string): string | undefined {
  const version = value.replace(/^v/, "");
  return VERSION_PATTERN.test(version) ? version : undefined;
}

export function parseChangelog(markdown: string): ChangelogRelease[] {
  const lines = markdown.split(/\r?\n/);
  const releases: ChangelogRelease[] = [];
  const seen = new Set<string>();
  let start = 0;
  let release: ChangelogRelease | undefined;

  for (const [index, line] of lines.entries()) {
    if (!/^## v\d/.test(line)) continue;
    const match = HEADING_PATTERN.exec(line);
    if (!match) throw new Error(`Invalid changelog heading: ${line}`);
    if (release) release.markdown = lines.slice(start, index).join("\n").trim();

    const [, version, date] = match;
    const utcDate = new Date(`${date}T00:00:00Z`);
    if (!Number.isFinite(utcDate.getTime()) || utcDate.toISOString().slice(0, 10) !== date) {
      throw new Error(`Invalid changelog date for v${version}: ${date}`);
    }
    if (seen.has(version)) throw new Error(`Duplicate changelog entry for v${version}`);
    seen.add(version);
    release = { version, date, markdown: "" };
    releases.push(release);
    start = index + 1;
  }

  if (release) release.markdown = lines.slice(start).join("\n").trim();
  if (!releases.length) throw new Error("No changelog versions found");
  const empty = releases.find((entry) => !entry.markdown);
  if (empty) throw new Error(`Empty changelog entry for v${empty.version}`);
  return releases;
}

export function renderChangelogRelease({ version, date, markdown }: ChangelogRelease): string {
  return `## v${version} (${date})\n\n${markdown}`;
}
