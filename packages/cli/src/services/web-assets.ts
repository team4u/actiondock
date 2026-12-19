import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";

const webRoot = new URL("../../dist/web/", import.meta.url);
const MIME_TYPES: Record<string, string> = {
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
};

export const WEB_SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

export function renderWebPage(template: Buffer) {
  const nonce = randomBytes(16).toString("base64");
  const csp = WEB_SECURITY_HEADERS["Content-Security-Policy"].replace("style-src 'self'", `style-src 'self' 'nonce-${nonce}'`);
  return {
    content: template.toString("utf8").replace("__ACTIONDOCK_STYLE_NONCE__", nonce),
    headers: { ...WEB_SECURITY_HEADERS, "Content-Security-Policy": csp, "Content-Type": "text/html; charset=utf-8" },
  };
}

interface ManifestChunk {
  file: string;
  css?: string[];
  imports?: string[];
  dynamicImports?: string[];
}

async function listSecretAssets(): Promise<Set<string>> {
  const manifest = JSON.parse(await readFile(new URL(".vite/manifest.json", webRoot), "utf8")) as Record<string, ManifestChunk>;
  const assets = new Set<string>();
  const visited = new Set<string>();
  function visit(key: string): void {
    if (visited.has(key)) return;
    visited.add(key);
    const chunk = manifest[key];
    if (!chunk) throw new Error("Incomplete browser asset manifest");
    assets.add(chunk.file);
    for (const css of chunk.css ?? []) assets.add(css);
    for (const dependency of [...(chunk.imports ?? []), ...(chunk.dynamicImports ?? [])]) visit(dependency);
  }
  visit("secret.html");
  return assets;
}

export async function readWebAsset(entry: "console" | "secret", pathname: string): Promise<{
  content: Buffer;
  contentType: string;
} | null> {
  if (pathname === "/") {
    return {
      content: await readFile(new URL(`${entry}.html`, webRoot)),
      contentType: "text/html; charset=utf-8",
    };
  }
  const match = /^\/assets\/[\w-]+\.(css|js)$/.exec(pathname);
  if (!match) return null;
  try {
    if (entry === "secret" && !(await listSecretAssets()).has(pathname.slice(1))) return null;
    return {
      content: await readFile(new URL(pathname.slice(1), webRoot)),
      contentType: MIME_TYPES[match[1]],
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
