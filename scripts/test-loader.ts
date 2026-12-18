import { existsSync, statSync } from "node:fs";
import type { ResolveHookSync } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const rootDir = path.resolve(import.meta.dirname, "..");

export const resolveTestImport: ResolveHookSync = (specifier, context, nextResolve) => {
  try {
    return nextResolve(specifier, context);
  } catch (err) {
    if (context.conditions.includes("require")) throw err;

    // Check relative ESM imports
    if (specifier.startsWith(".") && context.parentURL && context.parentURL.startsWith("file:")) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const targetBase = path.resolve(parentDir, specifier);
      for (const ext of [".ts", ".js", ".mjs", "/index.ts", "/index.js", "/index.mjs"]) {
        const candidate = targetBase + ext;
        if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
          return nextResolve(pathToFileURL(candidate).href, context);
        }
      }
    }

    // Check @actiondock/* workspace aliases and subpaths
    if (specifier.startsWith("@actiondock/")) {
      const sub = specifier.slice("@actiondock/".length);
      const parts = sub.split("/");
      const pkg = parts[0];
      const rest = parts.slice(1).join("/");
      const candidates = rest
        ? [
            path.join(rootDir, "packages", pkg, "src", rest, "index.ts"),
            path.join(rootDir, "packages", pkg, "src", rest + ".ts"),
            path.join(rootDir, "packages", pkg, "dist", rest, "index.js"),
            path.join(rootDir, "packages", pkg, "dist", rest + ".js"),
          ]
        : [
            path.join(rootDir, "packages", pkg, "src", "index.ts"),
            path.join(rootDir, "packages", pkg, "dist", "index.js"),
          ];
      for (const candidate of candidates) {
        if (existsSync(candidate)) {
          return nextResolve(pathToFileURL(candidate).href, context);
        }
      }
    }

    throw err;
  }
};
