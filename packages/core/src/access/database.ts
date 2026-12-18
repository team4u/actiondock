import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  ActionDockError,
  CONFIG_ENCRYPTION_ERROR,
  DATA_DIR_IN_USE,
  REQUEST_CONFLICT,
  STORAGE_INIT_FAILED,
  UNSUPPORTED_STORAGE_SCHEMA,
} from "../errors";
import type { ConfigEncryptionKey } from "../security/config-cipher";
import { createConfigKeyProvider } from "../security/config-key";
import { assertValidServerName } from "../server/registry";
import { acquireFileLockSync, type FileLockHandle } from "../storage/file-lock";
import { NodeSqliteDriver } from "../storage/sqlite-driver";
import { getActionDockHome, isProcessAlive } from "../utils";
import { invalidArgument, isManagedId, parseText } from "./parse";

interface ManagementMetadata {
  serviceId: string;
  serviceName: string;
  keyId: string;
}

interface ManagedDatabase {
  driver: NodeSqliteDriver;
  serviceId: string;
  key: ConfigEncryptionKey;
  close(): void;
}

const SCHEMA = `
  CREATE TABLE management_metadata (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    service_id TEXT NOT NULL,
    service_name TEXT NOT NULL,
    key_id TEXT NOT NULL
  ) STRICT;

  CREATE TABLE management_settings (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    public_url TEXT,
    audit_retention_days INTEGER CHECK (audit_retention_days > 0)
  ) STRICT;
  INSERT INTO management_settings VALUES (1, NULL, NULL);

  CREATE TABLE managed_views (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    policy TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision > 0)
  ) STRICT;

  CREATE TABLE managed_tokens (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    view_id TEXT NOT NULL REFERENCES managed_views(id) ON DELETE CASCADE,
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    expires_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_used_at TEXT,
    credential_version INTEGER NOT NULL CHECK (credential_version > 0),
    digest BLOB NOT NULL CHECK (length(digest) = 32),
    ciphertext TEXT NOT NULL
  ) STRICT;
  CREATE INDEX managed_tokens_view_id ON managed_tokens(view_id);

  CREATE TABLE management_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    operation TEXT NOT NULL,
    target TEXT NOT NULL,
    result TEXT NOT NULL,
    detail TEXT,
    actor_kind TEXT,
    actor_session_id TEXT
  ) STRICT;

  PRAGMA user_version = 2;
`;

function initialize(driver: NodeSqliteDriver, name: string, dir: string): Omit<ManagedDatabase, "driver" | "close"> {
  const getKey = createConfigKeyProvider({ dataDir: join(dir, ".management") });
  driver.exec("PRAGMA foreign_keys = ON");
  const state = driver.transaction(() => {
    const version = driver.prepare("PRAGMA user_version").get<{ user_version: number }>()?.user_version;
    const empty = version === 0 && !driver.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get();
    if (empty) {
      const serviceId = randomUUID();
      const key = getKey(true);
      driver.exec(SCHEMA);
      driver.prepare("INSERT INTO management_metadata VALUES (1, ?, ?, ?)").run(serviceId, name, key.id);
      return { serviceId, key };
    }
    if (version !== 1 && version !== 2) {
      throw new ActionDockError(UNSUPPORTED_STORAGE_SCHEMA, `Unsupported management database schema in '${dir}'`, { version });
    }
    const meta = driver.prepare(`
      SELECT service_id AS serviceId, service_name AS serviceName, key_id AS keyId
      FROM management_metadata WHERE singleton = 1
    `).get<ManagementMetadata>();
    if (!meta || !isManagedId(meta.serviceId)) {
      throw new ActionDockError(STORAGE_INIT_FAILED, `Invalid service identity in management database '${dir}'`);
    }
    if (meta.serviceName !== name) {
      throw new ActionDockError(REQUEST_CONFLICT, "Management database belongs to another service name", {
        serviceName: meta.serviceName,
        requestedName: name,
      }, 409);
    }
    const key = getKey(false);
    if (key.id !== meta.keyId) {
      throw new ActionDockError(CONFIG_ENCRYPTION_ERROR, `The key for management database '${dir}' does not match its recorded identity`);
    }
    if (version === 1) {
      driver.exec(`
        ALTER TABLE management_audit ADD COLUMN actor_kind TEXT;
        ALTER TABLE management_audit ADD COLUMN actor_session_id TEXT;
        PRAGMA user_version = 2;
      `);
    }
    return { serviceId: meta.serviceId, key };
  }, "immediate");
  driver.exec("PRAGMA journal_mode = WAL");
  return state;
}

async function ensurePrivateDbFile(path: string): Promise<void> {
  try {
    const file = await open(path, "wx", 0o600);
    await file.close();
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || (process.platform !== "win32" && (stat.mode & 0o077) !== 0)) {
    throw new ActionDockError(STORAGE_INIT_FAILED, `Management database '${path}' must be a regular, private file with one link (0600 on POSIX)`);
  }
}

export async function openManagedDatabase(options: { name: string; customHome?: string; dataDir?: string }): Promise<ManagedDatabase> {
  const { name, customHome, dataDir } = options;
  const serviceName = assertValidServerName(parseText(name, "name", 128));
  if (/\s/u.test(serviceName) || serviceName.endsWith(".") || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(serviceName)) {
    invalidArgument("name", "expected a portable service directory name");
  }
  if (customHome !== undefined) parseText(customHome, "customHome", 4096);
  if (dataDir !== undefined) parseText(dataDir, "dataDir", 4096);
  const defaultDir = resolve(getActionDockHome(customHome), ".actiondock", "services", serviceName);
  const requestedDir = dataDir === undefined ? defaultDir : resolve(dataDir);
  await mkdir(defaultDir, { mode: 0o700, recursive: true });
  if (dataDir !== undefined) await mkdir(requestedDir, { mode: 0o700, recursive: true });
  const [serviceDir, dir] = await Promise.all([realpath(defaultDir), realpath(requestedDir)]);
  const dbPath = join(dir, "management.db");
  const locks: FileLockHandle[] = [];
  let driver: NodeSqliteDriver | undefined;

  const close = () => {
    try {
      driver?.close();
    } finally {
      while (locks.length > 0) locks.pop()!.release();
    }
  };

  try {
    // 服务名锁覆盖自定义目录切换，物理目录锁覆盖共享目录和符号链接别名。
    for (const lockDir of new Set([serviceDir, dir])) {
      const busy = () => new ActionDockError(DATA_DIR_IN_USE, `Management database for '${serviceName}' is already locked in '${lockDir}'`, { serviceName }, 409);
      locks.push(acquireFileLockSync(join(lockDir, "management.lock"), {
        createLockError: busy,
        assertHolderReclaimable: ({ pid }) => {
          // Worker 线程共享 PID，但各自拥有独立的 file-lock 模块实例。
          if (Number.isSafeInteger(pid) && pid > 0 && isProcessAlive(pid)) throw busy();
        },
      }));
    }
    await ensurePrivateDbFile(dbPath);
    driver = new NodeSqliteDriver(dbPath);
    return { driver, ...initialize(driver, serviceName, dir), close };
  } catch (error) {
    close();
    throw error;
  }
}
