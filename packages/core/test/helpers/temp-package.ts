import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { initProject } from "../../src/project/init";

const ROOT_NODE_MODULES = resolve(import.meta.dirname, "../../../../node_modules");

export function createTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function removeDir(dir?: string): void {
  if (dir && existsSync(dir)) {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function linkRootNodeModules(targetDir: string): void {
  const linkPath = join(targetDir, "node_modules");
  if (existsSync(ROOT_NODE_MODULES) && !existsSync(linkPath)) {
    symlinkSync(ROOT_NODE_MODULES, linkPath, "junction");
  }
}

export interface DiskActionSpec {
  entry?: string;
  source: string;
  description?: string;
  uses?: string[];
}

export interface DiskPlaybookSpec {
  entry?: string;
  content: string;
  description?: string;
  actions?: string[];
}

export interface DiskPackageSpec {
  id: string;
  name?: string;
  linkNodeModules?: boolean;
  actions?: Record<string, DiskActionSpec>;
  playbooks?: Record<string, DiskPlaybookSpec>;
}

export function updatePackageManifest(
  packageDir: string,
  updater: (manifest: Record<string, any>) => void
): void {
  const cfgPath = join(packageDir, "actiondock.json");
  const manifest = JSON.parse(readFileSync(cfgPath, "utf-8"));
  updater(manifest);
  writeFileSync(cfgPath, JSON.stringify(manifest, null, 2) + "\n");
}

export function createFixturePackage(dir: string, spec: DiskPackageSpec): string {
  mkdirSync(dir, { recursive: true });
  initProject(dir, { id: spec.id, name: spec.name ?? spec.id });
  if (spec.linkNodeModules !== false) {
    linkRootNodeModules(dir);
  }
  if (spec.actions || spec.playbooks) {
    updatePackageManifest(dir, (manifest) => {
      if (spec.actions) {
        manifest.actions = {};
        for (const [actionId, actionSpec] of Object.entries(spec.actions)) {
          const entry = actionSpec.entry ?? `actions/${actionId}.ts`;
          const fullPath = join(dir, entry);
          mkdirSync(dirname(fullPath), { recursive: true });
          writeFileSync(fullPath, actionSpec.source);
          manifest.actions[actionId] = {
            entry,
            ...(actionSpec.description ? { description: actionSpec.description } : {}),
            ...(actionSpec.uses ? { uses: actionSpec.uses } : {}),
          };
        }
      }
      if (spec.playbooks) {
        manifest.playbooks = {};
        for (const [pbId, pbSpec] of Object.entries(spec.playbooks)) {
          const entry = pbSpec.entry ?? `playbooks/${pbId}.md`;
          const fullPath = join(dir, entry);
          mkdirSync(dirname(fullPath), { recursive: true });
          writeFileSync(fullPath, pbSpec.content);
          manifest.playbooks[pbId] = {
            entry,
            ...(pbSpec.description ? { description: pbSpec.description } : {}),
            ...(pbSpec.actions ? { actions: pbSpec.actions } : {}),
          };
        }
      }
    });
  }
  return dir;
}
