import type { JsonValue } from "@actiondock/sdk";
import { randomUUID } from "node:crypto";
import { ActionDockError, NOT_FOUND, REQUEST_CONFLICT, SERVER_ERROR } from "../errors";
import { redactManagedCredentials } from "../security/redact-managed-credentials";
import { createStatementCache } from "../storage/statement-cache";
import type { SqliteDriver } from "../storage/types";
import { ManagedCredentials, matchesDigest, tokenIdFromCredential } from "./credentials";
import { openManagedDatabase } from "./database";
import {
  type ManagedAuditActor,
  type ManagedAuditFilters,
  type ManagedSettings,
  type ManagedViewInput,
  invalidArgument,
  parseAuditActor,
  parseAuditFilters,
  parseManagedId,
  parseManagedView,
  parseSettingsUpdate,
  parseText,
  parseTokenBatchUpdate,
  parseTokenCreation,
  parseTokenUpdate,
  parseViewImport,
  parseViewUpdate,
} from "./parse";

export interface ManagedView extends ManagedViewInput {
  id: string;
  revision: number;
  tokenCount: number;
}

export interface ManagedToken {
  id: string;
  name: string;
  viewId: string;
  enabled: boolean;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  lastUsedAt?: string;
}

export interface IssuedManagedToken extends ManagedToken {
  token: string;
}

export interface ManagedAuditEntry {
  id: number;
  at: string;
  operation: string;
  target: string;
  result: string;
  detail?: JsonValue;
  actor?: ManagedAuditActor;
}

export interface ManagedAuthentication {
  view: ManagedView;
  tokenId: string;
  tokenName: string;
  credentialVersion: number;
  expiresAt: string | null;
}

/** 精确标识已经失效的会话版本。每项变更在事务提交后单独通知。 */
export type ManagedAccessChange = { serviceId: string } & (
  | { viewId: string; viewRevision: number; tokenId?: never; credentialVersion?: never }
  | { tokenId: string; credentialVersion: number; viewId?: never; viewRevision?: never }
);

export interface OpenManagedAccessOptions {
  name: string;
  customHome?: string;
  dataDir?: string;
  onChange?: (change: ManagedAccessChange) => void | Promise<void>;
}

export interface ManagedAccessStore {
  readonly serviceId: string;
  close(): void;
  authenticate(token: string, viewName?: string): ManagedAuthentication | null;
  listViews(): ManagedView[];
  createView(input: unknown, actor?: ManagedAuditActor): ManagedView;
  importViews(input: unknown, actor?: ManagedAuditActor): { views: ManagedView[]; requiresTokenReissue: true };
  updateView(id: string, input: unknown, actor?: ManagedAuditActor): ManagedView;
  deleteView(id: string, actor?: ManagedAuditActor): void;
  listTokens(): ManagedToken[];
  createTokens(input: unknown, actor?: ManagedAuditActor): IssuedManagedToken[];
  updateTokens(input: unknown, actor?: ManagedAuditActor): ManagedToken[];
  updateToken(id: string, input: unknown, actor?: ManagedAuditActor): ManagedToken;
  deleteToken(id: string, actor?: ManagedAuditActor): void;
  resetToken(id: string, actor?: ManagedAuditActor): IssuedManagedToken;
  revealToken(id: string, purpose?: "agent-prompt", actor?: ManagedAuditActor): { token: string };
  getSettings(): ManagedSettings;
  updateSettings(input: unknown, actor?: ManagedAuditActor): ManagedSettings;
  listAudit(limit: number, offset: number, filters?: ManagedAuditFilters): { items: ManagedAuditEntry[]; hasMore: boolean };
  recordAudit(operation: string, target: string, result: string, detail?: JsonValue, actor?: ManagedAuditActor): void;
}

const AUDIT_RETENTION = 10_000n;
const LAST_USED_INTERVAL_MS = 60_000;

type ViewPolicy = Omit<ManagedViewInput, "name">;
type ViewRow = Omit<ManagedView, keyof ViewPolicy> & { policy: string };
type TokenRow = Omit<ManagedToken, "lastUsedAt" | "enabled"> & {
  enabled: number;
  lastUsedAt: string | null;
  credentialVersion: number;
  digest: Uint8Array;
  ciphertext: string;
};
type AuditRow = Omit<ManagedAuditEntry, "detail" | "actor"> & {
  detail: string | null;
  actor_kind: ManagedAuditActor["kind"] | null;
  actor_session_id: string | null;
};
type TokenPatch = ReturnType<typeof parseTokenUpdate>;

const SELECT_VIEWS = `
  SELECT v.*, (SELECT count(*) FROM managed_tokens WHERE view_id = v.id) AS tokenCount
  FROM managed_views v`;
const TOKEN_COLUMNS = `id, name, view_id AS viewId, enabled, expires_at AS expiresAt,
  created_at AS createdAt, updated_at AS updatedAt, last_used_at AS lastUsedAt`;

function toView(row: ViewRow): ManagedView {
  const { policy, ...metadata } = row;
  return { ...JSON.parse(policy) as ViewPolicy, ...metadata };
}

function toToken(row: Omit<TokenRow, "credentialVersion" | "digest" | "ciphertext">): ManagedToken {
  const { id, name, viewId, enabled, expiresAt, createdAt, updatedAt, lastUsedAt } = row;
  return { id, name, viewId, enabled: enabled === 1, expiresAt, createdAt, updatedAt, ...(lastUsedAt === null ? {} : { lastUsedAt }) };
}

function auditPolicy({ packageAllowlist, actionAllowlist, enabled, enableMcp, enableManagement }: ViewPolicy) {
  return { packageAllowlist, actionAllowlist, enabled, enableMcp, enableManagement };
}

function parseAuditDetail(detail: string): JsonValue {
  try { return JSON.parse(detail) as JsonValue; }
  catch { return detail; }
}

function tokenAuditDetail(row: Pick<TokenRow, "name" | "viewId" | "credentialVersion" | "enabled" | "expiresAt">) {
  return { name: row.name, viewId: row.viewId, credentialVersion: row.credentialVersion, enabled: row.enabled === 1, expiresAt: row.expiresAt };
}

/** 打开并独占指定服务的受管访问库。除打开外，读写和关闭均同步完成。 */
export async function openManagedAccess(options: OpenManagedAccessOptions): Promise<ManagedAccessStore> {
  if (options === null || typeof options !== "object") invalidArgument("options", "expected an object");
  const { onChange } = options;
  if (onChange !== undefined && typeof onChange !== "function") invalidArgument("onChange", "expected a function");
  const db = await openManagedDatabase(options);
  return new SqliteManagedAccessStore(db.driver, new ManagedCredentials(db.serviceId, db.key), db.serviceId, db.close, onChange);
}

class SqliteManagedAccessStore implements ManagedAccessStore {
  readonly serviceId: string;
  private readonly statements;
  private readonly driver: SqliteDriver;
  private readonly credentials: ManagedCredentials;
  private readonly closeDatabase: () => void;
  private readonly onChange?: OpenManagedAccessOptions["onChange"];

  constructor(
    driver: SqliteDriver,
    credentials: ManagedCredentials,
    serviceId: string,
    closeDatabase: () => void,
    onChange?: OpenManagedAccessOptions["onChange"],
  ) {
    this.driver = driver;
    this.credentials = credentials;
    this.serviceId = serviceId;
    this.closeDatabase = closeDatabase;
    this.onChange = onChange;
    this.statements = createStatementCache(driver);
  }

  close(): void {
    this.statements.clear();
    this.closeDatabase();
  }

  authenticate(token: string, viewName?: string): ManagedAuthentication | null {
    const id = tokenIdFromCredential(token);
    if (!id) return null;
    const row = this.getToken(id);
    if (!matchesDigest(token, row?.digest) || !row || row.enabled !== 1) return null;
    const now = new Date();
    const at = now.toISOString();
    if (row.expiresAt !== null && row.expiresAt <= at) return null;
    const view = toView(this.requireView(row.viewId));
    if (!view.enabled || (viewName !== undefined && viewName !== view.name)) return null;
    // 认证频繁发生，同一凭据每分钟最多更新一次使用时间。
    if (row.lastUsedAt === null || now.getTime() - Date.parse(row.lastUsedAt) >= LAST_USED_INTERVAL_MS) {
      this.statements.get("UPDATE managed_tokens SET last_used_at = ? WHERE id = ?").run(at, id);
    }
    return { view, tokenId: id, tokenName: redactManagedCredentials(row.name), credentialVersion: row.credentialVersion, expiresAt: row.expiresAt };
  }

  listViews(): ManagedView[] {
    return this.statements.get(`${SELECT_VIEWS} ORDER BY v.name`).all<ViewRow>().map(toView);
  }

  createView(input: unknown, actor?: ManagedAuditActor): ManagedView {
    const view = parseManagedView(input);
    return this.driver.transaction(() => this.insertView(view, "name", "view.create", actor), "immediate");
  }

  importViews(input: unknown, actor?: ManagedAuditActor): { views: ManagedView[]; requiresTokenReissue: true } {
    const policies = parseViewImport(input);
    const views = this.driver.transaction(() => policies.map((policy, index) =>
      this.insertView(policy, `views[${index}].name`, "view.import", actor)
    ), "immediate");
    return { views, requiresTokenReissue: true };
  }

  updateView(id: string, input: unknown, actor?: ManagedAuditActor): ManagedView {
    parseManagedId(id, "id");
    const { revision, description, ...patch } = parseViewUpdate(input);
    let change: ManagedAccessChange | undefined;
    const updated = this.driver.transaction(() => {
      const row = this.requireView(id);
      if (revision !== row.revision) {
        throw new ActionDockError(REQUEST_CONFLICT, "Managed view revision has changed", {
          field: "revision", id, revision: row.revision, expectedRevision: revision,
        }, 409);
      }
      const { tokenCount, name } = row;
      const before = JSON.parse(row.policy) as ViewPolicy;
      const policy: ViewPolicy = { ...before, ...patch };
      if (description === null) delete policy.description;
      else if (description !== undefined) policy.description = description;
      const json = JSON.stringify(policy);
      if (json === row.policy) return toView(row);
      const nextRevision = revision + 1;
      this.statements.get("UPDATE managed_views SET policy = ?, revision = ? WHERE id = ?").run(json, nextRevision, id);
      this.writeAudit("view.update", id, "success", {
        name, previousRevision: revision, revision: nextRevision, before: auditPolicy(before), after: auditPolicy(policy),
      }, actor);
      change = { serviceId: this.serviceId, viewId: id, viewRevision: revision };
      return { id, name, ...policy, revision: nextRevision, tokenCount };
    }, "immediate");
    if (change) this.notify(change);
    return updated;
  }

  deleteView(id: string, actor?: ManagedAuditActor): void {
    parseManagedId(id, "id");
    const { revision } = this.driver.transaction(() => {
      const row = this.requireView(id);
      this.statements.get("DELETE FROM managed_views WHERE id = ?").run(id);
      this.writeAudit("view.delete", id, "success", { name: row.name, revision: row.revision, tokenCount: row.tokenCount }, actor);
      return row;
    }, "immediate");
    this.notify({ serviceId: this.serviceId, viewId: id, viewRevision: revision });
  }

  listTokens(): ManagedToken[] {
    return this.statements.get(`SELECT ${TOKEN_COLUMNS} FROM managed_tokens ORDER BY name`)
      .all<Omit<TokenRow, "credentialVersion" | "digest" | "ciphertext">>().map(toToken);
  }

  createTokens(input: unknown, actor?: ManagedAuditActor): IssuedManagedToken[] {
    const { names, viewId, expiresAt } = parseTokenCreation(input);
    return this.driver.transaction(() => {
      this.requireView(viewId, "viewId");
      const at = new Date().toISOString();
      return names.map((name, index) => {
        this.requireAvailableTokenName(name, `names[${index}]`);
        const id = randomUUID();
        const { token, digest, ciphertext } = this.credentials.issue(id);
        this.statements.get(`
          INSERT INTO managed_tokens
            (id, name, view_id, enabled, expires_at, created_at, updated_at, credential_version, digest, ciphertext)
          VALUES (?, ?, ?, 1, ?, ?, ?, 1, ?, ?)
        `).run(id, name, viewId, expiresAt, at, at, digest, ciphertext);
        this.writeAudit("token.create", id, "success", tokenAuditDetail({ name, viewId, expiresAt, credentialVersion: 1, enabled: 1 }), actor);
        return { id, name, viewId, enabled: true, expiresAt, createdAt: at, updatedAt: at, token };
      });
    }, "immediate");
  }

  updateTokens(input: unknown, actor?: ManagedAuditActor): ManagedToken[] {
    const { ids, ...patch } = parseTokenBatchUpdate(input);
    // 先定位全部凭据，也为失效的批量输入提供目标行号。
    const updates = this.driver.transaction(() => {
      if (patch.viewId !== undefined) this.requireView(patch.viewId, "viewId");
      const rows = ids.map((id, index) => this.requireToken(id, `ids[${index}]`));
      const at = new Date().toISOString();
      return rows.map((row) => this.applyTokenUpdate(row, patch, at, actor));
    }, "immediate");
    for (const { change } of updates) if (change) this.notify(change);
    return updates.map(({ token }) => token);
  }

  updateToken(id: string, input: unknown, actor?: ManagedAuditActor): ManagedToken {
    parseManagedId(id, "id");
    const patch = parseTokenUpdate(input);
    const { token, change } = this.driver.transaction(() => {
      if (patch.viewId !== undefined) this.requireView(patch.viewId, "viewId");
      return this.applyTokenUpdate(this.requireToken(id), patch, new Date().toISOString(), actor);
    }, "immediate");
    if (change) this.notify(change);
    return token;
  }

  deleteToken(id: string, actor?: ManagedAuditActor): void {
    parseManagedId(id, "id");
    const previous = this.driver.transaction(() => {
      const row = this.requireToken(id);
      this.statements.get("DELETE FROM managed_tokens WHERE id = ?").run(id);
      this.writeAudit("token.delete", id, "success", tokenAuditDetail(row), actor);
      return row;
    }, "immediate");
    this.notifyTokenChange(previous);
  }

  resetToken(id: string, actor?: ManagedAuditActor): IssuedManagedToken {
    parseManagedId(id, "id");
    const { previous, issued } = this.driver.transaction(() => {
      const row = this.requireToken(id);
      const { token, digest, ciphertext } = this.credentials.issue(id);
      const updatedAt = new Date().toISOString();
      const credentialVersion = row.credentialVersion + 1;
      this.statements.get(`
        UPDATE managed_tokens SET digest = ?, ciphertext = ?, credential_version = ?, updated_at = ? WHERE id = ?
      `).run(digest, ciphertext, credentialVersion, updatedAt, id);
      this.writeAudit("token.reset", id, "success", { ...tokenAuditDetail(row), nextCredentialVersion: credentialVersion }, actor);
      return { previous: row, issued: { ...toToken({ ...row, updatedAt }), token } };
    }, "immediate");
    this.notifyTokenChange(previous);
    return issued;
  }

  revealToken(id: string, purpose?: "agent-prompt", actor?: ManagedAuditActor): { token: string } {
    parseManagedId(id, "id");
    if (purpose !== undefined && purpose !== "agent-prompt") invalidArgument("purpose", "unsupported credential export purpose");
    return this.driver.transaction(() => {
      const row = this.requireToken(id);
      const token = this.credentials.reveal(row.id, row.ciphertext, row.digest);
      this.writeAudit(purpose === "agent-prompt" ? "token.exportPrompt" : "token.reveal", id, "success", tokenAuditDetail(row), actor);
      return { token };
    }, "immediate");
  }

  getSettings(): ManagedSettings {
    const row = this.statements.get(`SELECT public_url AS publicUrl, audit_retention_days AS auditRetentionDays
      FROM management_settings WHERE singleton = 1`).get<ManagedSettings>();
    if (!row) throw new ActionDockError(SERVER_ERROR, "Management settings are missing");
    return row;
  }

  updateSettings(input: unknown, actor?: ManagedAuditActor): ManagedSettings {
    const patch = parseSettingsUpdate(input);
    return this.driver.transaction(() => {
      const current = this.getSettings();
      const next = { ...current, ...patch };
      if (next.publicUrl === current.publicUrl && next.auditRetentionDays === current.auditRetentionDays) return current;
      this.statements.get("UPDATE management_settings SET public_url = ?, audit_retention_days = ? WHERE singleton = 1")
        .run(next.publicUrl, next.auditRetentionDays);
      this.writeAudit("settings.update", this.serviceId, "success", { previous: { ...current }, current: { ...next } }, actor);
      return next;
    }, "immediate");
  }

  listAudit(limit: number, offset: number, filters: ManagedAuditFilters = {}): { items: ManagedAuditEntry[]; hasMore: boolean } {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) invalidArgument("limit", "expected an integer from 1 to 1000");
    if (!Number.isSafeInteger(offset) || offset < 0) invalidArgument("offset", "expected a non-negative integer");
    const { operation = null, target = null, result = null, actorKind = null, sessionId = null,
      since = null, until = null } = parseAuditFilters(filters);
    const cutoff = this.auditCutoff();
    const rows = this.statements.get(`
      SELECT * FROM management_audit
      WHERE ($cutoff IS NULL OR at >= $cutoff)
        AND ($operation IS NULL OR operation = $operation)
        AND ($target IS NULL OR target = $target)
        AND ($result IS NULL OR result = $result)
        AND ($actorKind IS NULL OR actor_kind = $actorKind)
        AND ($sessionId IS NULL OR actor_session_id = $sessionId)
        AND ($since IS NULL OR at >= $since)
        AND ($until IS NULL OR at <= $until)
      ORDER BY id DESC LIMIT $limit OFFSET $offset
    `).all<AuditRow>({ cutoff, operation, target, result, actorKind, sessionId, since, until, limit: limit + 1, offset });
    return {
      items: rows.slice(0, limit).map(({ detail, actor_kind, actor_session_id, ...row }) => ({
        ...row,
        ...(detail !== null && { detail: parseAuditDetail(detail) }),
        ...(actor_kind !== null && actor_session_id !== null && { actor: { kind: actor_kind, sessionId: actor_session_id } }),
      })),
      hasMore: rows.length > limit,
    };
  }

  recordAudit(operation: string, target: string, result: string, detail?: JsonValue, actor?: ManagedAuditActor): void {
    parseText(operation, "operation", 128);
    parseText(target, "target", 1024, true);
    parseText(result, "result", 128);
    if (typeof detail === "string") parseText(detail, "detail", 8192, true);
    this.driver.transaction(() => this.writeAudit(operation, target, result, detail, actor), "immediate");
  }

  private insertView(input: ManagedViewInput, field: string, operation: string, actor?: ManagedAuditActor): ManagedView {
    const { name, ...policy } = input;
    if (this.statements.get("SELECT id FROM managed_views WHERE name = ?").get(name)) {
      throw new ActionDockError(REQUEST_CONFLICT, `Managed view name at ${field} already exists`, { field, name }, 409);
    }
    const id = randomUUID();
    this.statements.get("INSERT INTO managed_views (id, name, policy, revision) VALUES (?, ?, ?, 1)")
      .run(id, name, JSON.stringify(policy));
    this.writeAudit(operation, id, "success", { name, revision: 1, ...auditPolicy(policy) }, actor);
    return { id, name, ...policy, revision: 1, tokenCount: 0 };
  }

  private requireView(id: string, field = "id"): ViewRow {
    const row = this.statements.get(`${SELECT_VIEWS} WHERE v.id = ?`).get<ViewRow>(id);
    if (!row) throw new ActionDockError(NOT_FOUND, `Managed view at ${field} does not exist`, { field, id }, 404);
    return row;
  }

  private getToken(id: string): TokenRow | undefined {
    return this.statements.get(`SELECT ${TOKEN_COLUMNS}, credential_version AS credentialVersion, digest, ciphertext FROM managed_tokens WHERE id = ?`)
      .get<TokenRow>(id);
  }

  private requireToken(id: string, field = "id"): TokenRow {
    const row = this.getToken(id);
    if (!row) throw new ActionDockError(NOT_FOUND, `Managed token at ${field} does not exist`, { field, id }, 404);
    return row;
  }

  private requireAvailableTokenName(name: string, field: string, tokenId?: string): void {
    const existing = this.statements.get("SELECT id FROM managed_tokens WHERE name = ?").get<{ id: string }>(name);
    if (existing && existing.id !== tokenId) {
      throw new ActionDockError(REQUEST_CONFLICT, `Managed token name at ${field} already exists`, { field }, 409);
    }
  }

  private applyTokenUpdate(row: TokenRow, patch: TokenPatch, at: string, actor?: ManagedAuditActor): { token: ManagedToken; change?: ManagedAccessChange } {
    const { id } = row;
    const name = patch.name ?? row.name;
    const viewId = patch.viewId ?? row.viewId;
    const enabled = patch.enabled === undefined ? row.enabled : Number(patch.enabled);
    const expiresAt = patch.expiresAt === undefined ? row.expiresAt : patch.expiresAt;
    const invalidates = viewId !== row.viewId || enabled !== row.enabled || expiresAt !== row.expiresAt;
    if (!invalidates && name === row.name) return { token: toToken(row) };

    this.requireAvailableTokenName(name, "name", id);
    const credentialVersion = row.credentialVersion + Number(invalidates);
    const next = { ...row, name, viewId, enabled, expiresAt, updatedAt: at, credentialVersion };
    this.statements.get(`
      UPDATE managed_tokens SET name = ?, view_id = ?, enabled = ?, expires_at = ?, updated_at = ?, credential_version = ? WHERE id = ?
    `).run(name, viewId, enabled, expiresAt, at, credentialVersion, id);
    this.writeAudit("token.update", id, "success", { before: tokenAuditDetail(row), after: tokenAuditDetail(next) }, actor);
    return {
      token: toToken(next),
      change: invalidates ? { serviceId: this.serviceId, tokenId: id, credentialVersion: row.credentialVersion } : undefined,
    };
  }

  private writeAudit(operation: string, target: string, result: string, detail?: JsonValue, actor?: ManagedAuditActor): void {
    const verifiedActor = actor === undefined ? undefined : parseAuditActor(actor);
    const { changes } = this.statements.get(`
      INSERT INTO management_audit (at, operation, target, result, detail, actor_kind, actor_session_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      new Date().toISOString(), redactManagedCredentials(operation), redactManagedCredentials(target), redactManagedCredentials(result),
      detail === undefined ? null : redactManagedCredentials(JSON.stringify(detail)),
      verifiedActor?.kind ?? null, verifiedActor?.sessionId ?? null,
    );
    if (changes !== 1) throw new ActionDockError(SERVER_ERROR, "Management audit record was not written");
    this.statements.get("DELETE FROM management_audit WHERE id <= last_insert_rowid() - ?").run(AUDIT_RETENTION);
    const cutoff = this.auditCutoff();
    if (cutoff) this.statements.get("DELETE FROM management_audit WHERE at < ?").run(cutoff);
  }

  private auditCutoff(): string | null {
    const { auditRetentionDays } = this.getSettings();
    return auditRetentionDays === null ? null : new Date(Date.now() - auditRetentionDays * 86_400_000).toISOString();
  }

  private notifyTokenChange(row: TokenRow): void {
    this.notify({ serviceId: this.serviceId, tokenId: row.id, credentialVersion: row.credentialVersion });
  }

  private notify(change: ManagedAccessChange): void {
    if (!this.onChange) return;
    const report = (error: unknown) => {
      const reason = redactManagedCredentials(error instanceof Error ? error.message : String(error));
      process.emitWarning(`Managed access change listener failed after commit (${change.tokenId ?? change.viewId}): ${reason}`);
    };
    try {
      const delivery = this.onChange(change);
      if (delivery !== undefined) void Promise.resolve(delivery).catch(report);
    } catch (error) {
      report(error);
    }
  }
}
