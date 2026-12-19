import { opendir, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { ConfigValueSchema } from "@actiondock/core/project";

export function hasPathPicker(schema?: ConfigValueSchema): boolean {
  if (!schema || schema.secret) return false;
  const widget = schema["x-actiondock"]?.widget;
  return widget === "file" || widget === "directory" || widget === "workspace" ||
    Object.values(schema.properties ?? {}).some(hasPathPicker) || hasPathPicker(schema.items) ||
    (typeof schema.additionalProperties === "object" && hasPathPicker(schema.additionalProperties));
}

export async function listConfigPaths(base: string, path: string, mode: "file" | "directory") {
  const requested = resolve(base, path || ".");
  const info = await stat(requested);
  const directory = await realpath(info.isFile() ? dirname(requested) : requested);
  const entries: { name: string; path: string; directory: boolean }[] = [];
  let truncated = false;
  let scanned = 0;
  const handle = await opendir(directory);
  for await (const entry of handle) {
    if (++scanned > 5000) { truncated = true; break; }
    const entryPath = join(directory, entry.name);
    const info = entry.isSymbolicLink() ? await stat(entryPath).catch(() => undefined) : entry;
    if (!info || (!info.isDirectory() && (mode === "directory" || !info.isFile()))) continue;
    if (entries.length === 500) { truncated = true; break; }
    entries.push({ name: entry.name, path: entryPath, directory: info.isDirectory() });
  }
  entries.sort((left, right) => Number(right.directory) - Number(left.directory) || left.name.localeCompare(right.name));
  const parent = dirname(directory);
  return { directory, parent: parent === directory ? null : parent, entries, truncated };
}
