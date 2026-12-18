import { parseActionRef } from "../catalog/resolve-action";
import { ActionDockError, INVALID_ARGUMENT } from "../errors";
import { ACTION_ID_REGEX } from "../project/manifest";
import { assertServerPolicyValid } from "../server/policy";
import { assertValidServerName } from "../server/registry";
import { isLoopbackHost } from "../utils";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DATE_TIME = /^(\d{4}-\d{2}-\d{2})T((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?)(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const VIEW_FIELDS = ["description", "packageAllowlist", "actionAllowlist", "enableMcp", "enableManagement", "enabled"];

export interface ManagedViewInput {
  name: string;
  description?: string;
  packageAllowlist: string[];
  actionAllowlist: string[];
  enableMcp: boolean;
  enableManagement: boolean;
  enabled: boolean;
}

export interface ManagedAuditActor {
  kind: "local-admin" | "remote-admin";
  sessionId: string;
}

export interface ManagedAuditFilters {
  operation?: string;
  target?: string;
  result?: string;
  actorKind?: ManagedAuditActor["kind"];
  sessionId?: string;
  since?: string;
  until?: string;
}

export interface ManagedSettings {
  publicUrl: string | null;
  auditRetentionDays: number | null;
}

export function parseSettingsUpdate(input: unknown): Partial<ManagedSettings> {
  const values = fields(input, ["publicUrl", "auditRetentionDays"]);
  if (!Object.keys(values).length) invalidArgument("settings", "expected at least one setting");
  const patch: Partial<ManagedSettings> = {};
  if (values.publicUrl !== undefined) {
    if (values.publicUrl === null) patch.publicUrl = null;
    else {
      const text = parseText(values.publicUrl, "publicUrl", 2048);
      const url = URL.parse(text);
      if (!url || url.username || url.password || url.search || url.hash ||
          !(url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname)))) {
        invalidArgument("publicUrl", "expected an HTTPS URL or a loopback HTTP URL without credentials, query or fragment");
      }
      patch.publicUrl = url.href;
    }
  }
  if (values.auditRetentionDays !== undefined) {
    const days = values.auditRetentionDays;
    if (days !== null && (typeof days !== "number" || !Number.isSafeInteger(days) || days < 1 || days > 3650)) {
      invalidArgument("auditRetentionDays", "expected null or an integer from 1 to 3650");
    }
    patch.auditRetentionDays = days;
  }
  return patch;
}

type ViewPatch = Partial<Omit<ManagedViewInput, "name" | "description">> & { description?: string | null };

interface TokenAssignment {
  viewId?: string;
  enabled?: boolean;
}

interface TokenPatch extends TokenAssignment {
  name?: string;
  expiresAt?: string | null;
}

export function invalidArgument(field: string, reason: string): never {
  throw new ActionDockError(INVALID_ARGUMENT, `Invalid ${field}: ${reason}`, { field }, 400);
}

function fields(input: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (input === null || typeof input !== "object") invalidArgument("input", "expected an object");
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== null && prototype !== Object.prototype) invalidArgument("input", "expected a plain object");
  const result: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== "string" || !allowed.includes(key)) invalidArgument("input", "contains an unexpected field");
    const property = Object.getOwnPropertyDescriptor(input, key)!;
    if (!property.enumerable || !("value" in property)) invalidArgument(key, "expected a JSON field");
    result[key] = property.value;
  }
  return result;
}

export function isManagedId(value: unknown): value is string {
  return typeof value === "string" && value.length === 36 && UUID_V4.test(value);
}

export function parseManagedId(value: unknown, field: string): string {
  if (!isManagedId(value)) invalidArgument(field, "expected a lowercase UUID v4");
  return value;
}

export function parseText(value: unknown, field: string, max: number, allowEmpty = false): string {
  if (typeof value !== "string" || value.length > max || (!allowEmpty && !value.trim()) || value.includes("\0")) {
    invalidArgument(field, `expected a ${allowEmpty ? "" : "non-empty "}string of at most ${max} characters`);
  }
  return value;
}

function parseName(value: unknown, field: string): string {
  const name = parseText(value, field, 128);
  if (name !== name.trim() || /\p{Cc}/u.test(name)) invalidArgument(field, "unexpected whitespace or control character");
  return name;
}

function parseViewName(value: unknown): string {
  const name = parseName(value, "name");
  if (name.toLowerCase() === "default") invalidArgument("name", "'default' is reserved");
  try {
    return assertValidServerName(name);
  } catch (error) {
    if (!(error instanceof ActionDockError) || error.code !== INVALID_ARGUMENT) throw error;
    invalidArgument("name", error.message);
  }
}

function parseBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") invalidArgument(field, "expected a boolean");
  return value;
}

function parseList<T>(input: unknown, field: string, max: number, parse: (value: unknown, path: string) => T, min = 0): T[] {
  if (!Array.isArray(input) || input.length < min || input.length > max) {
    invalidArgument(field, `expected an array with ${min} to ${max} entries`);
  }
  const result: T[] = [];
  const seen = new Set<T>();
  for (let index = 0; index < input.length; index++) {
    const path = `${field}[${index}]`;
    const property = Object.getOwnPropertyDescriptor(input, index);
    if (!property || !("value" in property)) invalidArgument(path, "expected a value");
    const value = parse(property.value, path);
    if (seen.has(value)) invalidArgument(path, "duplicate entry");
    result.push(value);
    seen.add(value);
  }
  return result;
}

function parseAllowlist(input: unknown, field: "packageAllowlist" | "actionAllowlist"): string[] {
  return parseList(input, field, 4096, (value, path) => {
    const entry = parseText(value, path, 512);
    if (/\s/u.test(entry)) invalidArgument(path, "unexpected whitespace");
    try {
      assertServerPolicyValid({ [field]: [entry] }, "view");
    } catch (error) {
      if (!(error instanceof ActionDockError) || error.code !== INVALID_ARGUMENT) throw error;
      invalidArgument(path, error.message);
    }
    const ref = field === "actionAllowlist" ? parseActionRef(entry) : undefined;
    const packageId = ref?.packageId ?? entry;
    if (packageId === "__global__" || packageId === ":memory:") invalidArgument(path, "expected an action package identifier");
    if (ref && !ACTION_ID_REGEX.test(ref.actionId)) invalidArgument(path, "invalid action identifier");
    return entry;
  });
}

function parseViewPatch(input: Record<string, unknown>): ViewPatch {
  const result: ViewPatch = {};
  if (input.description !== undefined) {
    result.description = input.description === null ? null : parseText(input.description, "description", 4096, true);
  }
  for (const field of ["packageAllowlist", "actionAllowlist"] as const) {
    if (input[field] !== undefined) result[field] = parseAllowlist(input[field], field);
  }
  for (const field of ["enableMcp", "enableManagement", "enabled"] as const) {
    if (input[field] !== undefined) result[field] = parseBoolean(input[field], field);
  }
  return result;
}

/** 供创建视图和预览共用的策略解析。白名单按现有服务授权规则校验。 */
export function parseManagedView(input: unknown): ManagedViewInput {
  const values = fields(input, ["name", ...VIEW_FIELDS]);
  const name = parseViewName(values.name);
  const patch = parseViewPatch(values);
  if (patch.description === null) invalidArgument("description", "expected a string");
  return {
    name,
    ...(patch.description === undefined ? {} : { description: patch.description }),
    packageAllowlist: patch.packageAllowlist ?? [],
    actionAllowlist: patch.actionAllowlist ?? [],
    enableMcp: patch.enableMcp ?? true,
    enableManagement: patch.enableManagement ?? false,
    enabled: patch.enabled ?? true,
  };
}

export function parseViewImport(input: unknown): ManagedViewInput[] {
  return parseList(input, "views", 500, (item, path) => {
    try {
      return parseManagedView(item);
    } catch (error) {
      if (!(error instanceof ActionDockError) || error.code !== INVALID_ARGUMENT) throw error;
      const field = error.details?.field;
      invalidArgument(field && field !== "input" ? `${path}.${field}` : path, error.message);
    }
  }, 1);
}

export function parseViewUpdate(input: unknown): ViewPatch & { revision: number } {
  const values = fields(input, ["revision", ...VIEW_FIELDS]);
  const { revision } = values;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) {
    invalidArgument("revision", "expected a positive integer");
  }
  return { ...parseViewPatch(values), revision };
}

function parseDateTime(value: unknown, field: string): string {
  const match = typeof value === "string" && value.length <= 29 ? DATE_TIME.exec(value) : null;
  if (!match) invalidArgument(field, "expected an ISO 8601 timestamp with timezone");
  const [, date, time, zone] = match;
  // Date.parse 会将不存在的日期归一化到下一月，所以先以 UTC 校验日历日期。
  const utc = new Date(`${date}T${time}Z`);
  if (!Number.isFinite(utc.getTime()) || !utc.toISOString().startsWith(`${date}T`)) {
    invalidArgument(field, "invalid calendar date");
  }
  const normalized = new Date(`${date}T${time}${zone}`).toISOString();
  if (normalized.length !== 24) invalidArgument(field, "year outside the supported range");
  return normalized;
}

export function parseDateRange(since?: unknown, until?: unknown): { since?: string; until?: string } {
  const start = since === undefined ? undefined : parseDateTime(since, "since");
  const end = until === undefined ? undefined : parseDateTime(until, "until");
  if (start !== undefined && end !== undefined && start > end) {
    invalidArgument("since", "must be at or before until");
  }
  return { since: start, until: end };
}

function parseActorKind(value: unknown): ManagedAuditActor["kind"] {
  if (value !== "local-admin" && value !== "remote-admin") {
    invalidArgument("actorKind", "expected local-admin or remote-admin");
  }
  return value;
}

export function parseAuditActor(input: unknown): ManagedAuditActor {
  const { kind, sessionId } = fields(input, ["kind", "sessionId"]);
  return { kind: parseActorKind(kind), sessionId: parseManagedId(sessionId, "sessionId") };
}

export function parseAuditFilters(input: unknown): ManagedAuditFilters {
  const values = fields(input, ["operation", "target", "result", "actorKind", "sessionId", "since", "until"]);
  const filters: ManagedAuditFilters = parseDateRange(values.since, values.until);
  if (values.operation !== undefined) filters.operation = parseText(values.operation, "operation", 128);
  if (values.target !== undefined) filters.target = parseText(values.target, "target", 1024, true);
  if (values.result !== undefined) filters.result = parseText(values.result, "result", 128);
  if (values.actorKind !== undefined) filters.actorKind = parseActorKind(values.actorKind);
  if (values.sessionId !== undefined) filters.sessionId = parseManagedId(values.sessionId, "sessionId");
  return filters;
}

function parseExpiration(value: unknown): string | null {
  return value === null ? null : parseDateTime(value, "expiresAt");
}

export function parseTokenCreation(input: unknown): { names: string[]; viewId: string; expiresAt: string | null } {
  const values = fields(input, ["names", "viewId", "expiresAt"]);
  return {
    names: parseList(values.names, "names", 500, parseName, 1),
    viewId: parseManagedId(values.viewId, "viewId"),
    expiresAt: values.expiresAt === undefined ? null : parseExpiration(values.expiresAt),
  };
}

function parseAssignment(input: Record<string, unknown>): TokenAssignment {
  const result: TokenAssignment = {};
  if (input.viewId !== undefined) result.viewId = parseManagedId(input.viewId, "viewId");
  if (input.enabled !== undefined) result.enabled = parseBoolean(input.enabled, "enabled");
  return result;
}

export function parseTokenBatchUpdate(input: unknown): TokenAssignment & { ids: string[] } {
  const values = fields(input, ["ids", "viewId", "enabled"]);
  const assignment = parseAssignment(values);
  if (Object.keys(assignment).length === 0) invalidArgument("input", "expected viewId or enabled");
  return { ...assignment, ids: parseList(values.ids, "ids", 500, parseManagedId, 1) };
}

export function parseTokenUpdate(input: unknown): TokenPatch {
  const values = fields(input, ["name", "viewId", "enabled", "expiresAt"]);
  const patch: TokenPatch = parseAssignment(values);
  if (values.name !== undefined) patch.name = parseName(values.name, "name");
  if (values.expiresAt !== undefined) patch.expiresAt = parseExpiration(values.expiresAt);
  return patch;
}
