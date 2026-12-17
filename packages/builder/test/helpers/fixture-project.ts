import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const ROOT_NODE_MODULES = resolve(import.meta.dirname, "../../../../node_modules");
const deferredCleanupDirs = new Set<string>();

/** 同步移除目录，保留调用方原有重试参数与显式失败语义 */
export function removeDir(
  targetDir?: string,
  options?: { maxRetries?: number; retryDelay?: number }
): void {
  if (!targetDir || !existsSync(targetDir)) return;
  rmSync(targetDir, { recursive: true, force: true, ...options });
}

/** 快速非阻塞清理目录，遇到 Windows 短暂句柄占用时安全捕获并推迟回收 */
export function safeCleanDir(targetDir?: string): void {
  if (!targetDir || !existsSync(targetDir)) return;
  try {
    rmSync(targetDir, { recursive: true, force: true, maxRetries: 1, retryDelay: 10 });
  } catch {
    deferredCleanupDirs.add(targetDir);
  }
}

export function flushDeferredCleanup(): void {
  for (const dir of deferredCleanupDirs) {
    if (existsSync(dir)) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {}
    }
  }
  deferredCleanupDirs.clear();
}

export function linkRootNodeModules(targetDir: string, options?: { ignoreErrors?: boolean }): void {
  if (!existsSync(ROOT_NODE_MODULES)) return;
  try {
    symlinkSync(ROOT_NODE_MODULES, join(targetDir, "node_modules"), "junction");
  } catch (err) {
    if (!options?.ignoreErrors) throw err;
  }
}

export function writeJson(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(value, null, 2) + "\n", "utf-8");
}

export interface FixturePackageSpec {
  id: string;
  name?: string;
  version?: string;
  description?: string;
  actions: Record<
    string,
    {
      entry?: string;
      description?: string;
      uses?: string[];
      inputSchema?: Record<string, unknown>;
      source?: string;
      /** 动作级执行策略声明（需配合 schemaVersion 3） */
      execution?: string;
      /** 会话入口角色声明（有效 execution 需为 required） */
      session?: string;
    }
  >;
  playbooks?: Record<string, { entry?: string; description?: string; actions?: string[]; content?: string }>;
  dependencies?: Record<string, string>;
  files?: string[];
  assets?: string[];
  actionsDir?: string;
  playbooksDir?: string;
  /** 清单规范版本（默认 2） */
  schemaVersion?: number;
  /** 包级执行策略声明（需配合 schemaVersion 3） */
  execution?: string;
  packageJson?: Record<string, unknown>;
  bindings?: Record<string, unknown>;
  profiles?: Record<string, unknown>;
}

export function writeFixturePackage(pkgDir: string, spec: FixturePackageSpec): string {
  const actions: Record<string, unknown> = {};
  for (const [id, action] of Object.entries(spec.actions)) {
    const entry = action.entry ?? `actions/${id}.js`;
    actions[id] = {
      entry,
      description: action.description,
      uses: action.uses,
      inputSchema: action.inputSchema,
      ...(action.execution !== undefined ? { execution: action.execution } : {}),
      ...(action.session !== undefined ? { session: action.session } : {}),
    };
    const actionPath = join(pkgDir, entry);
    mkdirSync(dirname(actionPath), { recursive: true });
    writeFileSync(actionPath, action.source ?? "export default { run: async () => ({ ok: true }) };\n", "utf-8");
  }

  let playbooks: Record<string, unknown> | undefined;
  if (spec.playbooks) {
    playbooks = {};
    for (const [id, pb] of Object.entries(spec.playbooks)) {
      const entry = pb.entry ?? `playbooks/${id}.md`;
      playbooks[id] = { entry, description: pb.description, actions: pb.actions };
      const pbPath = join(pkgDir, entry);
      mkdirSync(dirname(pbPath), { recursive: true });
      writeFileSync(pbPath, pb.content ?? `# ${id}\n`, "utf-8");
    }
  }

  writeJson(join(pkgDir, "actiondock.json"), {
    schemaVersion: spec.schemaVersion ?? 2,
    id: spec.id,
    name: spec.name,
    version: spec.version ?? "1.0.0",
    description: spec.description,
    ...(spec.execution !== undefined ? { execution: spec.execution } : {}),
    actionsDir: spec.actionsDir,
    playbooksDir: spec.playbooksDir,
    dependencies: spec.dependencies,
    files: spec.files,
    assets: spec.assets,
    actions,
    playbooks,
  });

  if (spec.packageJson) writeJson(join(pkgDir, "package.json"), spec.packageJson);
  if (spec.bindings) writeJson(join(pkgDir, ".actiondock", "bindings.json"), { bindings: spec.bindings });
  if (spec.profiles) writeJson(join(pkgDir, ".actiondock", "profiles.json"), { profiles: spec.profiles });
  return pkgDir;
}
