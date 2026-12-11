import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  ActionDockError,
  INVALID_ARGUMENT,
  INVALID_JSON,
  UPSTREAM_NOT_FOUND,
} from "../errors";
import { assertConcreteConfigKey } from "../project/config-declarations";
import { writeJsonAtomic } from "../storage/atomic-json";
import { withFileLock, type FileLockOptions } from "../storage/file-lock";
import { getActionDockHome } from "../utils";
import {
  DEFAULT_UPSTREAM_ALLOW_BRIDGE,
  UPSTREAMS_CONFIG_VERSION,
  VALID_UPSTREAM_BRIDGE_CAPABILITIES,
  assertValidUpstreamName,
  formatUpstreamPackageId,
  inferUpstreamTransport,
  type HttpUpstreamServerConfig,
  type ResolvedUpstreamEntry,
  type StdioUpstreamServerConfig,
  type UpstreamBridgeCapability,
  type UpstreamServerConfig,
  type UpstreamToolFilter,
  type UpstreamsConfigFile,
} from "./types";

/** 严禁写入声明式 upstreams.json 的易变同步缓存字段 */
const FORBIDDEN_DECLARATIVE_FIELDS = [
  "syncedAt",
  "snapshotDigest",
  "serverInfo",
  "tools",
] as const;

const UPSTREAM_LOCK_OPTIONS: FileLockOptions = {
  staleMs: 10_000,
  acquireTimeoutMs: 15_000,
  retryDelayMs: 25,
  heartbeatMs: 3_000,
  mtimeFirst: true,
};

/**
 * 解析声明式上游配置文件绝对路径（<customHome>/.actiondock/upstreams.json）。
 */
export function getUpstreamsConfigPath(customHome?: string): string {
  return join(getActionDockHome(customHome), ".actiondock", "upstreams.json");
}

/** 构造空声明式上游配置对象 */
export function emptyUpstreamsConfig(): UpstreamsConfigFile {
  return {
    version: UPSTREAMS_CONFIG_VERSION,
    mcpServers: {},
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateStringRecord(
  upstreamName: string,
  fieldName: string,
  raw: unknown,
  options: { concreteConfigKeys?: boolean } = {}
): Record<string, string> | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isPlainObject(raw)) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      `Upstream '${upstreamName}' field '${fieldName}' must be a JSON object of string key/value pairs`
    );
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!k || typeof k !== "string") {
      throw new ActionDockError(
        INVALID_ARGUMENT,
        `Upstream '${upstreamName}' field '${fieldName}' contains an empty key`
      );
    }
    if (typeof v !== "string") {
      throw new ActionDockError(
        INVALID_ARGUMENT,
        `Upstream '${upstreamName}' field '${fieldName}.${k}' must be a string`
      );
    }
    if (options.concreteConfigKeys) {
      assertConcreteConfigKey(v);
    }
    out[k] = v;
  }
  return out;
}

function validateToolFilter(
  upstreamName: string,
  raw: unknown
): UpstreamToolFilter | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isPlainObject(raw)) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      `Upstream '${upstreamName}' field 'toolFilter' must be an object`
    );
  }
  const filter: UpstreamToolFilter = {};
  for (const field of ["allow", "deny"] as const) {
    if (raw[field] !== undefined) {
      if (!Array.isArray(raw[field]) || raw[field].some((item) => typeof item !== "string" || item.trim() === "")) {
        throw new ActionDockError(
          INVALID_ARGUMENT,
          `Upstream '${upstreamName}' field 'toolFilter.${field}' must be an array of non-empty strings`
        );
      }
      filter[field] = [...raw[field]];
    }
  }
  return filter;
}

function validateAllowBridge(
  upstreamName: string,
  raw: unknown
): UpstreamBridgeCapability[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      `Upstream '${upstreamName}' field 'allowBridge' must be an array`
    );
  }
  const deduped: UpstreamBridgeCapability[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || !VALID_UPSTREAM_BRIDGE_CAPABILITIES.has(item)) {
      throw new ActionDockError(
        INVALID_ARGUMENT,
        `Upstream '${upstreamName}' contains unsupported allowBridge capability '${String(item)}'. Allowed values: progress, elicitation, sampling, roots`
      );
    }
    if (!seen.has(item)) {
      seen.add(item);
      deduped.push(item as UpstreamBridgeCapability);
    }
  }
  return deduped;
}

function validatePositiveMs(
  upstreamName: string,
  fieldName: string,
  raw: unknown
): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      `Upstream '${upstreamName}' field '${fieldName}' must be a positive finite number`
    );
  }
  return raw;
}

/**
 * 校验并净化单个上游服务端配置对象，严格隔离声明式配置与同步缓存边界。
 */
export function validateUpstreamServerConfig(
  name: string,
  rawConfig: unknown
): UpstreamServerConfig {
  assertValidUpstreamName(name);
  if (!isPlainObject(rawConfig)) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      `Upstream '${name}' configuration must be a JSON object`
    );
  }

  for (const forbidden of FORBIDDEN_DECLARATIVE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(rawConfig, forbidden)) {
      throw new ActionDockError(
        INVALID_ARGUMENT,
        `Upstream '${name}' cannot store volatile sync cache field '${forbidden}' in upstreams.json; sync metadata belongs exclusively in upstream-snapshots/<name>.json`
      );
    }
  }

  const transport = inferUpstreamTransport(rawConfig as unknown as UpstreamServerConfig);

  if (rawConfig.enabled !== undefined && typeof rawConfig.enabled !== "boolean") {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      `Upstream '${name}' field 'enabled' must be a boolean`
    );
  }
  if (rawConfig.description !== undefined && typeof rawConfig.description !== "string") {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      `Upstream '${name}' field 'description' must be a string`
    );
  }

  const allowBridge = validateAllowBridge(name, rawConfig.allowBridge);
  const timeoutMs = validatePositiveMs(name, "timeoutMs", rawConfig.timeoutMs);
  const idleTimeoutMs = validatePositiveMs(name, "idleTimeoutMs", rawConfig.idleTimeoutMs);
  const toolFilter = validateToolFilter(name, rawConfig.toolFilter);

  const base = {
    ...(rawConfig.enabled !== undefined ? { enabled: rawConfig.enabled } : {}),
    ...(allowBridge !== undefined ? { allowBridge } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
    ...(toolFilter !== undefined ? { toolFilter } : {}),
    ...(rawConfig.description !== undefined ? { description: rawConfig.description } : {}),
  };

  if (transport === "http") {
    const url = String(rawConfig.url).trim();
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      throw new ActionDockError(
        INVALID_ARGUMENT,
        `Upstream '${name}' has invalid URL: '${url}'`
      );
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new ActionDockError(
        INVALID_ARGUMENT,
        `Upstream '${name}' URL must use 'http:' or 'https:' protocol (received '${parsedUrl.protocol}')`
      );
    }
    if (rawConfig.allowInsecureHttp !== undefined && typeof rawConfig.allowInsecureHttp !== "boolean") {
      throw new ActionDockError(
        INVALID_ARGUMENT,
        `Upstream '${name}' field 'allowInsecureHttp' must be a boolean`
      );
    }
    const headers = validateStringRecord(name, "headers", rawConfig.headers);
    const secretHeaders = validateStringRecord(name, "secretHeaders", rawConfig.secretHeaders, {
      concreteConfigKeys: true,
    });
    if (headers && secretHeaders) {
      const lowerHeaders = new Set(Object.keys(headers).map((h) => h.toLowerCase()));
      for (const secretHeaderName of Object.keys(secretHeaders)) {
        if (lowerHeaders.has(secretHeaderName.toLowerCase())) {
          throw new ActionDockError(
            INVALID_ARGUMENT,
            `Upstream '${name}' declares header '${secretHeaderName}' in both 'headers' and 'secretHeaders'; move sensitive headers exclusively to 'secretHeaders'`
          );
        }
      }
    }
    const sanitized: HttpUpstreamServerConfig = {
      url,
      ...(headers !== undefined ? { headers } : {}),
      ...(secretHeaders !== undefined ? { secretHeaders } : {}),
      ...(rawConfig.allowInsecureHttp !== undefined
        ? { allowInsecureHttp: rawConfig.allowInsecureHttp }
        : {}),
      ...base,
    };
    return sanitized;
  }

  // STDIO
  const command = String(rawConfig.command).trim();
  if (rawConfig.args !== undefined) {
    if (!Array.isArray(rawConfig.args) || rawConfig.args.some((arg) => typeof arg !== "string")) {
      throw new ActionDockError(
        INVALID_ARGUMENT,
        `Upstream '${name}' field 'args' must be an array of strings`
      );
    }
  }
  if (rawConfig.cwd !== undefined && (typeof rawConfig.cwd !== "string" || rawConfig.cwd.trim() === "")) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      `Upstream '${name}' field 'cwd' must be a non-empty string`
    );
  }
  const env = validateStringRecord(name, "env", rawConfig.env);
  const secretEnv = validateStringRecord(name, "secretEnv", rawConfig.secretEnv, {
    concreteConfigKeys: true,
  });
  if (env && secretEnv) {
    for (const secretEnvName of Object.keys(secretEnv)) {
      if (Object.prototype.hasOwnProperty.call(env, secretEnvName)) {
        throw new ActionDockError(
          INVALID_ARGUMENT,
          `Upstream '${name}' declares env var '${secretEnvName}' in both 'env' and 'secretEnv'; move sensitive variables exclusively to 'secretEnv'`
        );
      }
    }
  }

  const sanitized: StdioUpstreamServerConfig = {
    command,
    ...(rawConfig.args !== undefined ? { args: [...rawConfig.args] } : {}),
    ...(rawConfig.cwd !== undefined ? { cwd: rawConfig.cwd } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(secretEnv !== undefined ? { secretEnv } : {}),
    ...base,
  };
  return sanitized;
}

/**
 * 解析并校验 upstreams.json 文本内容（同步与异步读取共用单一事实源）。
 */
export function parseUpstreamsConfigContent(
  raw: string,
  filePath = "upstreams.json"
): UpstreamsConfigFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: any) {
    throw new ActionDockError(
      INVALID_JSON,
      `Invalid JSON in upstream config '${filePath}': ${err?.message || String(err)}`
    );
  }

  if (!isPlainObject(parsed)) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      `Invalid upstream config '${filePath}': top-level value must be a JSON object`
    );
  }

  if (parsed.version !== UPSTREAMS_CONFIG_VERSION) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      `Unsupported upstream config version in '${filePath}': received '${String(parsed.version)}', expected '${UPSTREAMS_CONFIG_VERSION}'`
    );
  }

  if (!isPlainObject(parsed.mcpServers)) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      `Invalid upstream config '${filePath}': 'mcpServers' must be a JSON object`
    );
  }

  const sanitizedServers: Record<string, UpstreamServerConfig> = {};
  for (const [name, entry] of Object.entries(parsed.mcpServers)) {
    sanitizedServers[name] = validateUpstreamServerConfig(name, entry);
  }

  return {
    version: UPSTREAMS_CONFIG_VERSION,
    mcpServers: sanitizedServers,
  };
}

/** 将声明式配置条目规范化为带默认值与推断传输类型的解析视图 */
export function resolveUpstreamEntry(
  name: string,
  config: UpstreamServerConfig
): ResolvedUpstreamEntry {
  const validated = validateUpstreamServerConfig(name, config);
  const transport = inferUpstreamTransport(validated);
  return {
    name,
    packageId: formatUpstreamPackageId(name),
    transport,
    enabled: validated.enabled !== false,
    allowBridge: validated.allowBridge
      ? [...validated.allowBridge]
      : [...DEFAULT_UPSTREAM_ALLOW_BRIDGE],
    config: validated,
  };
}

/** 同步读取 ~/.actiondock/upstreams.json（文件不存在时返回空配置） */
export function loadUpstreamsConfig(customHome?: string): UpstreamsConfigFile {
  const filePath = getUpstreamsConfigPath(customHome);
  if (!existsSync(filePath)) {
    return emptyUpstreamsConfig();
  }
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf-8");
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      return emptyUpstreamsConfig();
    }
    throw err;
  }
  return parseUpstreamsConfigContent(raw, filePath);
}

/** 异步读取 ~/.actiondock/upstreams.json（文件不存在时返回空配置） */
export async function loadUpstreamsConfigAsync(customHome?: string): Promise<UpstreamsConfigFile> {
  const filePath = getUpstreamsConfigPath(customHome);
  let raw: string;
  try {
    raw = await readFile(filePath, "utf-8");
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      return emptyUpstreamsConfig();
    }
    throw err;
  }
  return parseUpstreamsConfigContent(raw, filePath);
}

/** 在已持锁状态下原子写入 upstreams.json */
async function writeUpstreamsConfigLocked(
  config: UpstreamsConfigFile,
  filePath: string
): Promise<void> {
  const sanitizedServers: Record<string, UpstreamServerConfig> = {};
  for (const [name, entry] of Object.entries(config.mcpServers)) {
    sanitizedServers[name] = validateUpstreamServerConfig(name, entry);
  }
  const normalized: UpstreamsConfigFile = {
    version: UPSTREAMS_CONFIG_VERSION,
    mcpServers: sanitizedServers,
  };
  await mkdir(dirname(filePath), { recursive: true });
  const payload = JSON.stringify(normalized, null, 2) + "\n";
  await writeJsonAtomic(filePath, payload, { mode: 0o644 });
}

/**
 * 持锁原子保存完整 upstreams.json。
 * 全链路经 file-lock + atomic-json 落盘，严禁写入同步缓存字段或明文密钥。
 */
export async function saveUpstreamsConfig(
  config: UpstreamsConfigFile,
  customHome?: string
): Promise<void> {
  const filePath = getUpstreamsConfigPath(customHome);
  if (!existsSync(dirname(filePath))) {
    mkdirSync(dirname(filePath), { recursive: true });
  }
  await withFileLock(
    `${filePath}.lock`,
    () => writeUpstreamsConfigLocked(config, filePath),
    UPSTREAM_LOCK_OPTIONS
  );
}

/** 同步列出全部已登记上游（默认包含所有已启用项，传 includeDisabled: true 返回全部） */
export function listUpstreamEntries(
  customHome?: string,
  options: { includeDisabled?: boolean } = {}
): ResolvedUpstreamEntry[] {
  const config = loadUpstreamsConfig(customHome);
  const includeDisabled = options.includeDisabled ?? true;
  return Object.entries(config.mcpServers)
    .map(([name, serverCfg]) => resolveUpstreamEntry(name, serverCfg))
    .filter((entry) => includeDisabled || entry.enabled)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** 异步列出全部已登记上游 */
export async function listUpstreamEntriesAsync(
  customHome?: string,
  options: { includeDisabled?: boolean } = {}
): Promise<ResolvedUpstreamEntry[]> {
  const config = await loadUpstreamsConfigAsync(customHome);
  const includeDisabled = options.includeDisabled ?? true;
  return Object.entries(config.mcpServers)
    .map(([name, serverCfg]) => resolveUpstreamEntry(name, serverCfg))
    .filter((entry) => includeDisabled || entry.enabled)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** 同步查询指定上游配置 */
export function getUpstreamEntry(
  name: string,
  customHome?: string
): ResolvedUpstreamEntry | undefined {
  assertValidUpstreamName(name);
  const config = loadUpstreamsConfig(customHome);
  const serverCfg = config.mcpServers[name];
  return serverCfg ? resolveUpstreamEntry(name, serverCfg) : undefined;
}

/** 异步查询指定上游配置 */
export async function getUpstreamEntryAsync(
  name: string,
  customHome?: string
): Promise<ResolvedUpstreamEntry | undefined> {
  assertValidUpstreamName(name);
  const config = await loadUpstreamsConfigAsync(customHome);
  const serverCfg = config.mcpServers[name];
  return serverCfg ? resolveUpstreamEntry(name, serverCfg) : undefined;
}

/** 同步查询指定上游，不存在时抛出 UPSTREAM_NOT_FOUND */
export function requireUpstreamEntry(
  name: string,
  customHome?: string
): ResolvedUpstreamEntry {
  const entry = getUpstreamEntry(name, customHome);
  if (!entry) {
    throw new ActionDockError(
      UPSTREAM_NOT_FOUND,
      `Upstream MCP server '${name}' is not registered in '${getUpstreamsConfigPath(customHome)}'`,
      { upstreamName: name, packageId: formatUpstreamPackageId(name) }
    );
  }
  return entry;
}

/** 持锁原子新增或更新单个上游配置 */
export async function upsertUpstreamServer(
  name: string,
  serverConfig: UpstreamServerConfig,
  customHome?: string
): Promise<ResolvedUpstreamEntry> {
  const validated = validateUpstreamServerConfig(name, serverConfig);
  const filePath = getUpstreamsConfigPath(customHome);
  await mkdir(dirname(filePath), { recursive: true });

  return await withFileLock(
    `${filePath}.lock`,
    async () => {
      const current = await loadUpstreamsConfigAsync(customHome);
      current.mcpServers[name] = validated;
      await writeUpstreamsConfigLocked(current, filePath);
      return resolveUpstreamEntry(name, validated);
    },
    UPSTREAM_LOCK_OPTIONS
  );
}

/** 持锁原子移除单个上游配置 */
export async function removeUpstreamServer(
  name: string,
  customHome?: string
): Promise<{ removed: boolean; entry?: ResolvedUpstreamEntry }> {
  assertValidUpstreamName(name);
  const filePath = getUpstreamsConfigPath(customHome);
  await mkdir(dirname(filePath), { recursive: true });

  return await withFileLock(
    `${filePath}.lock`,
    async () => {
      const current = await loadUpstreamsConfigAsync(customHome);
      const existing = current.mcpServers[name];
      if (!existing) {
        return { removed: false };
      }
      const entry = resolveUpstreamEntry(name, existing);
      delete current.mcpServers[name];
      await writeUpstreamsConfigLocked(current, filePath);
      return { removed: true, entry };
    },
    UPSTREAM_LOCK_OPTIONS
  );
}

/** 持锁原子切换上游启用/停用状态（不删除配置也不丢弃快照） */
export async function setUpstreamEnabled(
  name: string,
  enabled: boolean,
  customHome?: string
): Promise<ResolvedUpstreamEntry> {
  assertValidUpstreamName(name);
  const filePath = getUpstreamsConfigPath(customHome);
  await mkdir(dirname(filePath), { recursive: true });

  return await withFileLock(
    `${filePath}.lock`,
    async () => {
      const current = await loadUpstreamsConfigAsync(customHome);
      const existing = current.mcpServers[name];
      if (!existing) {
        throw new ActionDockError(
          UPSTREAM_NOT_FOUND,
          `Upstream MCP server '${name}' is not registered`,
          { upstreamName: name, packageId: formatUpstreamPackageId(name) }
        );
      }
      const updated: UpstreamServerConfig = {
        ...existing,
        enabled,
      };
      current.mcpServers[name] = updated;
      await writeUpstreamsConfigLocked(current, filePath);
      return resolveUpstreamEntry(name, updated);
    },
    UPSTREAM_LOCK_OPTIONS
  );
}
