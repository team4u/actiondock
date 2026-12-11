import { ActionDockError, INVALID_ARGUMENT, INVALID_JSON } from "../errors";
import type { ConfigItemDefinition } from "../project/types";
import { createStorage } from "../storage";
import {
  DEFAULT_UPSTREAM_ALLOW_BRIDGE,
  UPSTREAM_NAME_REGEX,
  VALID_UPSTREAM_BRIDGE_CAPABILITIES,
  formatUpstreamPackageId,
  type HttpUpstreamServerConfig,
  type StdioUpstreamServerConfig,
  type UpstreamBridgeCapability,
  type UpstreamServerConfig,
  type UpstreamTransportKind,
} from "./types";
import { upsertUpstreamServer, validateUpstreamServerConfig } from "./registry";

/** 需迁移至包级加密库的敏感凭据项 */
export interface ImportedSecretMigration {
  /** 目标虚拟包 ID（mcp.<name>） */
  packageId: string;
  /** 目标包级配置键名 */
  configKey: string;
  /** 敏感值来源类型 */
  sourceKind: "header" | "env";
  /** 原始 Header 名称或环境变量名 */
  sourceName: string;
  /** 提取出的明文值（导入落盘时写入加密库；dry-run 展示时应脱敏） */
  value: string;
  /** 是否为未展开的环境变量占位符（如 ${GITHUB_TOKEN}）；占位符默认不直接写入密文 */
  isPlaceholder: boolean;
}

/** 单个上游的导入计划条目 */
export interface ImportedUpstreamPlanItem {
  originalName: string;
  upstreamName: string;
  packageId: string;
  transport: UpstreamTransportKind;
  action: "create" | "update" | "skip";
  /** 已剥离明文密钥的纯声明式配置 */
  config: UpstreamServerConfig;
  /** 自动识别出的需迁入加密库的敏感项 */
  secrets: ImportedSecretMigration[];
  warnings: string[];
}

/** 批量导入解析计划结果 */
export interface McpServersImportPlan {
  dryRun: boolean;
  items: ImportedUpstreamPlanItem[];
  skipped: Array<{ originalName: string; reason: string }>;
  warnings: string[];
}

/** 解析 mcpServers JSON 的选项 */
export interface ParseMcpServersImportOptions {
  /** 已存在的上游名称集合（用于判定 create / update / skip） */
  existingUpstreams?: ReadonlySet<string> | readonly string[];
  /** 是否覆盖已存在的同名上游（默认 false，同名时标记 skip） */
  overwrite?: boolean;
  /** 预览模式标记（不执行任何写入副作用） */
  dryRun?: boolean;
}

/** 常见敏感 HTTP Header 名称匹配（不区分大小写） */
const SENSITIVE_HEADER_NAME_REGEX =
  /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|apikey|x-auth-token|x-access-token|x-secret-key|x-session-token|x-csrf-token)$|(?:^|[-_])(?:auth|authorization|token|secret|key|password|passwd|credential|credentials|bearer|cookie|session|signature|private)(?:$|[-_])/i;

/** 常见敏感环境变量名称匹配（按词边界识别，避免 NODE_ENV / PWD 等误报） */
const SENSITIVE_ENV_KEY_REGEX =
  /(?:^|_)(?:TOKEN|SECRET|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|SECRET_?KEY|KEY|PASSWORD|PASSWD|AUTH|CREDENTIAL|CREDENTIALS|BEARER|COOKIE|PAT|SIGNING|CLIENT_SECRET|DSN|CONNECTION_STRING|WEBHOOK_SECRET)(?:$|_)/i;

/** 非敏感白名单环境变量名 */
const NON_SENSITIVE_ENV_ALLOWLIST = new Set([
  "NODE_ENV",
  "PATH",
  "HOME",
  "PWD",
  "LANG",
  "LC_ALL",
  "TZ",
  "DEBUG",
  "LOG_LEVEL",
  "PORT",
  "HOST",
  "SHELL",
  "TERM",
  "USER",
  "TMPDIR",
  "TEMP",
  "TMP",
]);

/** 常见敏感凭据值特征 */
const SENSITIVE_VALUE_PREFIX_REGEX =
  /^(?:Bearer\s+|Basic\s+|Token\s+|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|sk-|sk_|xox[baprs]-|AIza[0-9A-Za-z_-]|AKIA[0-9A-Z]{16}|glpat-)/;

/** 带内嵌口令的 URL 连接串特征（如 postgres://user:pass@host） */
const CREDENTIAL_IN_URL_REGEX = /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i;

/** 占位符模板特征（如 ${TOKEN}、$TOKEN、<YOUR_TOKEN>） */
const PLACEHOLDER_VALUE_REGEX =
  /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$|^\$[A-Za-z_][A-Za-z0-9_]*$|^<[^<>]+>$|^YOUR_[A-Z0-9_]+$/;

/** 判断 HTTP Header 名称或值是否包含敏感凭据 */
export function isSensitiveHeader(headerName: string, value?: string): boolean {
  if (SENSITIVE_HEADER_NAME_REGEX.test(headerName.trim())) {
    return true;
  }
  if (typeof value === "string" && isSensitiveSecretValue(value)) {
    return true;
  }
  return false;
}

/** 判断环境变量名或值是否包含敏感凭据 */
export function isSensitiveEnvVar(envName: string, value?: string): boolean {
  const normalized = envName.trim().toUpperCase();
  if (NON_SENSITIVE_ENV_ALLOWLIST.has(normalized)) {
    return false;
  }
  if (SENSITIVE_ENV_KEY_REGEX.test(normalized)) {
    return true;
  }
  if (typeof value === "string" && isSensitiveSecretValue(value)) {
    return true;
  }
  return false;
}

/** 判断字符串值是否命中常见凭据值模式 */
export function isSensitiveSecretValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) {
    return false;
  }
  return SENSITIVE_VALUE_PREFIX_REGEX.test(trimmed) || CREDENTIAL_IN_URL_REGEX.test(trimmed);
}

/** 判断值是否为未展开的环境变量占位符 */
export function isSecretPlaceholderValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) {
    return true;
  }
  if (PLACEHOLDER_VALUE_REGEX.test(trimmed)) {
    return true;
  }
  // 形如 "Bearer ${GITHUB_TOKEN}" 或 "Bearer $TOKEN"
  if (/^(?:Bearer|Basic|Token)\s+(?:\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*|<[^<>]+>)$/i.test(trimmed)) {
    return true;
  }
  return false;
}

/** 将外部配置中的上游名称归一化为合法的 ActionDock 上游短名 */
export function normalizeImportedUpstreamName(rawName: string): string {
  const normalized = rawName
    .trim()
    .toLowerCase()
    .replace(/^@+/, "")
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/-{2,}/g, "-")
    .replace(/^[.-]+/, "")
    .replace(/[.-]+$/, "")
    .replace(/\.-|-\./g, "-");

  if (!normalized || !UPSTREAM_NAME_REGEX.test(normalized)) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      `Cannot normalize imported MCP server name '${rawName}' into a valid upstream name`
    );
  }
  return normalized;
}

/** 将 Header 名或环境变量名转换为安全的包级加密配置键名 */
function deriveSecretConfigKey(
  rawKey: string,
  usedKeys: Set<string>,
  prefix: string
): string {
  let base = rawKey
    .trim()
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();

  if (!base) {
    base = prefix;
  }

  let candidate = base;
  let counter = 2;
  while (usedKeys.has(candidate)) {
    candidate = `${base}_${counter++}`;
  }
  usedKeys.add(candidate);
  return candidate;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeOptionalAllowBridge(raw: unknown): UpstreamBridgeCapability[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const result: UpstreamBridgeCapability[] = [];
  for (const item of raw) {
    if (typeof item === "string" && VALID_UPSTREAM_BRIDGE_CAPABILITIES.has(item)) {
      if (!result.includes(item as UpstreamBridgeCapability)) {
        result.push(item as UpstreamBridgeCapability);
      }
    }
  }
  return result.length > 0 ? result : undefined;
}

/**
 * 解析主流客户端的 mcpServers JSON（兼容 Claude Desktop / Cursor / Windsurf 的 `mcpServers`
 * 与 VS Code 的 `servers`），执行敏感 Header 与环境变量自动识别脱敏，生成纯声明式导入计划。
 *
 * 本函数为纯函数，绝不触碰磁盘或 SQLite，天然支持 `--dry-run`。
 */
export function parseMcpServersImport(
  input: string | Record<string, unknown>,
  options: ParseMcpServersImportOptions = {}
): McpServersImportPlan {
  let parsed: unknown;
  if (typeof input === "string") {
    try {
      parsed = JSON.parse(input);
    } catch (err: any) {
      throw new ActionDockError(
        INVALID_JSON,
        `Failed to parse mcpServers import JSON: ${err?.message || String(err)}`
      );
    }
  } else {
    parsed = input;
  }

  if (!isPlainObject(parsed)) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      "Import JSON must be a top-level object containing 'mcpServers' (or 'servers')"
    );
  }

  const rawServers = isPlainObject(parsed.mcpServers)
    ? parsed.mcpServers
    : isPlainObject(parsed.servers)
    ? parsed.servers
    : undefined;

  if (!rawServers) {
    throw new ActionDockError(
      INVALID_ARGUMENT,
      "Import JSON must contain an object property 'mcpServers' (or 'servers')"
    );
  }

  const existingSet = new Set<string>(
    options.existingUpstreams ? Array.from(options.existingUpstreams) : []
  );
  const overwrite = options.overwrite === true;
  const dryRun = options.dryRun === true;

  const items: ImportedUpstreamPlanItem[] = [];
  const skipped: Array<{ originalName: string; reason: string }> = [];
  const globalWarnings: string[] = [];
  const seenNormalizedNames = new Map<string, string>();

  for (const [originalName, rawEntry] of Object.entries(rawServers)) {
    if (!isPlainObject(rawEntry)) {
      skipped.push({
        originalName,
        reason: "Server entry is not a JSON object",
      });
      continue;
    }

    let upstreamName: string;
    try {
      upstreamName = normalizeImportedUpstreamName(originalName);
    } catch (err: any) {
      skipped.push({
        originalName,
        reason: err?.message || "Invalid server name",
      });
      continue;
    }

    const duplicateOf = seenNormalizedNames.get(upstreamName);
    if (duplicateOf !== undefined) {
      throw new ActionDockError(
        INVALID_ARGUMENT,
        `Duplicate normalized upstream name '${upstreamName}' in import file (from '${duplicateOf}' and '${originalName}')`
      );
    }
    seenNormalizedNames.set(upstreamName, originalName);

    const warnings: string[] = [];
    if (upstreamName !== originalName) {
      warnings.push(`Renamed server '${originalName}' to valid upstream name '${upstreamName}'`);
    }

    const packageId = formatUpstreamPackageId(upstreamName);
    const usedSecretConfigKeys = new Set<string>();
    const secrets: ImportedSecretMigration[] = [];

    // 兼容主流客户端 URL 别名（url / serverUrl / httpUrl）
    const rawUrl =
      typeof rawEntry.url === "string" && rawEntry.url.trim()
        ? rawEntry.url.trim()
        : typeof rawEntry.serverUrl === "string" && rawEntry.serverUrl.trim()
        ? rawEntry.serverUrl.trim()
        : typeof rawEntry.httpUrl === "string" && rawEntry.httpUrl.trim()
        ? rawEntry.httpUrl.trim()
        : undefined;

    const rawCommand =
      typeof rawEntry.command === "string" && rawEntry.command.trim()
        ? rawEntry.command.trim()
        : undefined;

    if (!rawUrl && !rawCommand) {
      skipped.push({
        originalName,
        reason: "Missing both 'url' (http) and 'command' (stdio)",
      });
      continue;
    }
    if (rawUrl && rawCommand) {
      skipped.push({
        originalName,
        reason: "Cannot specify both 'url' and 'command'",
      });
      continue;
    }

    const allowBridge = sanitizeOptionalAllowBridge(rawEntry.allowBridge) ?? [
      ...DEFAULT_UPSTREAM_ALLOW_BRIDGE,
    ];
    const enabled =
      typeof rawEntry.enabled === "boolean"
        ? rawEntry.enabled
        : typeof rawEntry.disabled === "boolean"
        ? !rawEntry.disabled
        : undefined;

    const commonFields = {
      ...(enabled !== undefined ? { enabled } : {}),
      allowBridge,
      ...(typeof rawEntry.timeoutMs === "number" && Number.isFinite(rawEntry.timeoutMs) && rawEntry.timeoutMs > 0
        ? { timeoutMs: rawEntry.timeoutMs }
        : {}),
      ...(typeof rawEntry.idleTimeoutMs === "number" &&
      Number.isFinite(rawEntry.idleTimeoutMs) &&
      rawEntry.idleTimeoutMs > 0
        ? { idleTimeoutMs: rawEntry.idleTimeoutMs }
        : {}),
      ...(isPlainObject(rawEntry.toolFilter) ? { toolFilter: rawEntry.toolFilter as any } : {}),
      ...(typeof rawEntry.description === "string" ? { description: rawEntry.description } : {}),
    };

    let config: UpstreamServerConfig;
    let transport: UpstreamTransportKind;

    if (rawUrl) {
      transport = "http";
      const plainHeaders: Record<string, string> = {};
      const secretHeaders: Record<string, string> = {};

      if (isPlainObject(rawEntry.secretHeaders)) {
        for (const [headerName, configKey] of Object.entries(rawEntry.secretHeaders)) {
          if (typeof configKey === "string" && configKey.trim()) {
            secretHeaders[headerName] = configKey.trim();
            usedSecretConfigKeys.add(configKey.trim());
          }
        }
      }

      if (isPlainObject(rawEntry.headers)) {
        for (const [headerName, rawVal] of Object.entries(rawEntry.headers)) {
          if (rawVal === undefined || rawVal === null) continue;
          const valStr = String(rawVal);
          if (Object.prototype.hasOwnProperty.call(secretHeaders, headerName)) {
            warnings.push(
              `Header '${headerName}' already mapped in secretHeaders; skipping plaintext duplicate`
            );
            continue;
          }
          if (isSensitiveHeader(headerName, valStr)) {
            const configKey = deriveSecretConfigKey(headerName, usedSecretConfigKeys, "SECRET_HEADER");
            secretHeaders[headerName] = configKey;
            const isPlaceholder = isSecretPlaceholderValue(valStr);
            secrets.push({
              packageId,
              configKey,
              sourceKind: "header",
              sourceName: headerName,
              value: valStr,
              isPlaceholder,
            });
            if (isPlaceholder) {
              warnings.push(
                `Sensitive header '${headerName}' uses placeholder value; configure via 'ad config set ${configKey} -P ${packageId} --stdin'`
              );
            }
          } else {
            plainHeaders[headerName] = valStr;
          }
        }
      }

      const httpConfig: HttpUpstreamServerConfig = {
        url: rawUrl,
        ...(Object.keys(plainHeaders).length > 0 ? { headers: plainHeaders } : {}),
        ...(Object.keys(secretHeaders).length > 0 ? { secretHeaders } : {}),
        ...(typeof rawEntry.allowInsecureHttp === "boolean"
          ? { allowInsecureHttp: rawEntry.allowInsecureHttp }
          : {}),
        ...commonFields,
      };
      config = validateUpstreamServerConfig(upstreamName, httpConfig);
    } else {
      transport = "stdio";
      const plainEnv: Record<string, string> = {};
      const secretEnv: Record<string, string> = {};

      if (isPlainObject(rawEntry.secretEnv)) {
        for (const [envName, configKey] of Object.entries(rawEntry.secretEnv)) {
          if (typeof configKey === "string" && configKey.trim()) {
            secretEnv[envName] = configKey.trim();
            usedSecretConfigKeys.add(configKey.trim());
          }
        }
      }

      if (isPlainObject(rawEntry.env)) {
        for (const [envName, rawVal] of Object.entries(rawEntry.env)) {
          if (rawVal === undefined || rawVal === null) continue;
          const valStr = String(rawVal);
          if (Object.prototype.hasOwnProperty.call(secretEnv, envName)) {
            warnings.push(
              `Env var '${envName}' already mapped in secretEnv; skipping plaintext duplicate`
            );
            continue;
          }
          if (isSensitiveEnvVar(envName, valStr)) {
            const configKey = deriveSecretConfigKey(envName, usedSecretConfigKeys, "SECRET_ENV");
            secretEnv[envName] = configKey;
            const isPlaceholder = isSecretPlaceholderValue(valStr);
            secrets.push({
              packageId,
              configKey,
              sourceKind: "env",
              sourceName: envName,
              value: valStr,
              isPlaceholder,
            });
            if (isPlaceholder) {
              warnings.push(
                `Sensitive env var '${envName}' uses placeholder value; configure via 'ad config set ${configKey} -P ${packageId} --stdin'`
              );
            }
          } else {
            plainEnv[envName] = valStr;
          }
        }
      }

      const args = Array.isArray(rawEntry.args)
        ? rawEntry.args.map((a) => String(a))
        : undefined;
      const cwd =
        typeof rawEntry.cwd === "string" && rawEntry.cwd.trim()
          ? rawEntry.cwd.trim()
          : undefined;

      const stdioConfig: StdioUpstreamServerConfig = {
        command: rawCommand!,
        ...(args !== undefined ? { args } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
        ...(Object.keys(plainEnv).length > 0 ? { env: plainEnv } : {}),
        ...(Object.keys(secretEnv).length > 0 ? { secretEnv } : {}),
        ...commonFields,
      };
      config = validateUpstreamServerConfig(upstreamName, stdioConfig);
    }

    const exists = existingSet.has(upstreamName);
    const action: "create" | "update" | "skip" = exists
      ? overwrite
        ? "update"
        : "skip"
      : "create";

    if (action === "skip") {
      skipped.push({
        originalName,
        reason: `Upstream '${upstreamName}' already exists (pass overwrite: true to update)`,
      });
    }

    items.push({
      originalName,
      upstreamName,
      packageId,
      transport,
      action,
      config,
      secrets,
      warnings,
    });
  }

  return {
    dryRun,
    items,
    skipped,
    warnings: globalWarnings,
  };
}

/**
 * 为上游配置中的 secretHeaders 与 secretEnv 构造顶层 secret: true 配置声明。
 * 供加密存储写入与合成 ProjectConfig 共享单一事实源。
 */
export function buildUpstreamSecretConfigDeclarations(
  config: UpstreamServerConfig
): Record<string, ConfigItemDefinition> {
  const declarations: Record<string, ConfigItemDefinition> = {};
  const httpCfg = config as HttpUpstreamServerConfig;
  const stdioCfg = config as StdioUpstreamServerConfig;

  if (httpCfg.secretHeaders) {
    for (const [headerName, configKey] of Object.entries(httpCfg.secretHeaders)) {
      declarations[configKey] = {
        type: "string",
        secret: true,
        description: `Secret value for HTTP header '${headerName}'`,
      };
    }
  }

  if (stdioCfg.secretEnv) {
    for (const [envName, configKey] of Object.entries(stdioCfg.secretEnv)) {
      declarations[configKey] = {
        type: "string",
        secret: true,
        description: `Secret value for STDIO environment variable '${envName}'`,
      };
    }
  }

  return declarations;
}

/** 批量导入执行结果 */
export interface ApplyMcpServersImportResult {
  dryRun: boolean;
  appliedUpstreams: string[];
  skippedUpstreams: string[];
  migratedSecretsCount: number;
  skippedPlaceholderSecretsCount: number;
}

/**
 * 执行批量导入计划：
 * - `plan.dryRun === true` 时严格零磁盘/数据库副作用，直接返回预览统计；
 * - 否则原子写入脱敏配置至 upstreams.json，并将非占位符敏感值加密写入各包的 runtime.db。
 */
export async function applyMcpServersImport(
  plan: McpServersImportPlan,
  options: {
    customHome?: string;
    dataDir?: string;
    secretWriter?: (params: {
      packageId: string;
      configKey: string;
      value: string;
      declaration: ConfigItemDefinition;
      allDeclarations: Record<string, ConfigItemDefinition>;
    }) => Promise<void> | void;
  } = {}
): Promise<ApplyMcpServersImportResult> {
  if (plan.dryRun) {
    return {
      dryRun: true,
      appliedUpstreams: [],
      skippedUpstreams: plan.items.filter((i) => i.action === "skip").map((i) => i.upstreamName),
      migratedSecretsCount: 0,
      skippedPlaceholderSecretsCount: plan.items.reduce(
        (acc, item) => acc + item.secrets.filter((s) => s.isPlaceholder).length,
        0
      ),
    };
  }

  const appliedUpstreams: string[] = [];
  const skippedUpstreams: string[] = [];
  let migratedSecretsCount = 0;
  let skippedPlaceholderSecretsCount = 0;

  for (const item of plan.items) {
    if (item.action === "skip") {
      skippedUpstreams.push(item.upstreamName);
      continue;
    }

    await upsertUpstreamServer(item.upstreamName, item.config, options.customHome);
    appliedUpstreams.push(item.upstreamName);

    const declarations = buildUpstreamSecretConfigDeclarations(item.config);
    const concreteSecrets = item.secrets.filter((s) => !s.isPlaceholder);
    skippedPlaceholderSecretsCount += item.secrets.length - concreteSecrets.length;

    if (concreteSecrets.length > 0) {
      if (options.secretWriter) {
        for (const secret of concreteSecrets) {
          await options.secretWriter({
            packageId: item.packageId,
            configKey: secret.configKey,
            value: secret.value,
            declaration: declarations[secret.configKey] ?? { type: "string", secret: true },
            allDeclarations: declarations,
          });
          migratedSecretsCount++;
        }
      } else {
        const storage = createStorage(item.packageId, {
          customHome: options.customHome,
          dataDir: options.dataDir,
          recoverOrphans: false,
          configDeclarations: [declarations],
        });
        try {
          if (typeof storage.ensureInitialized === "function") {
            await storage.ensureInitialized();
          }
          for (const secret of concreteSecrets) {
            const decl = declarations[secret.configKey] ?? { type: "string", secret: true };
            storage.setConfig(secret.configKey, secret.value, {
              declarations: [decl],
            });
            migratedSecretsCount++;
          }
        } finally {
          await storage.close();
        }
      }
    }
  }

  return {
    dryRun: false,
    appliedUpstreams,
    skippedUpstreams,
    migratedSecretsCount,
    skippedPlaceholderSecretsCount,
  };
}
