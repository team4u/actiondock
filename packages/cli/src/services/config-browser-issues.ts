import type { ConfigValueSchema } from "@actiondock/core/project";

export type BrowserConfigIssue = { path: string; keyword: string };

const visibleKeywords = new Set(["required", "additionalProperties", "type", "enum", "format", "minimum", "maximum",
  "minLength", "maxLength", "timezone", "range"]);

export function getBrowserConfigIssues(schema: ConfigValueSchema | undefined, issues: unknown): BrowserConfigIssue[] {
  if (!schema || !Array.isArray(issues)) return [];
  const output: BrowserConfigIssue[] = [];
  for (const issue of issues.slice(0, 100)) {
    if (typeof issue?.path !== "string" || typeof issue.keyword !== "string" || !visibleKeywords.has(issue.keyword)) continue;
    if (!issue.path.startsWith("/")) {
      if (issue.path === "") output.push({ path: "", keyword: issue.keyword });
      continue;
    }
    let path = "";
    let current = schema;
    for (const segment of issue.path.slice(1).split("/")) {
      if (current.secret) break;
      const key = segment.replaceAll("~1", "/").replaceAll("~0", "~");
      const child = Object.hasOwn(current.properties ?? {}, key) ? current.properties?.[key]
        : current.items && /^(0|[1-9][0-9]{0,5})$/.test(key) ? current.items : undefined;
      if (!child) break;
      path += `/${segment}`;
      current = child;
    }
    output.push({ path, keyword: issue.keyword });
  }
  return output;
}
