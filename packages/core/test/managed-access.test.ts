import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openManagedAccess, parseManagedView, type ManagedAccessChange } from "../src/index";
import { NodeSqliteDriver } from "../src/storage/sqlite-driver";

function fixture(t: TestContext) {
  const customHome = mkdtempSync(join(tmpdir(), "ad-managed-access-"));
  const name = "managed-service";
  const serviceDir = join(customHome, ".actiondock", "services", name);
  const cleanups: Array<() => void> = [];
  t.after(() => {
    try {
      for (const cleanup of cleanups.reverse()) cleanup();
    } finally {
      rmSync(customHome, { force: true, recursive: true });
    }
  });
  return {
    options: { customHome, name },
    serviceDir,
    dbPath: join(serviceDir, "management.db"),
    defer(cleanup: () => void) { cleanups.push(cleanup); },
  };
}

function invalidField(field: string) {
  return { code: "INVALID_ARGUMENT", details: { field } };
}

const originalPolicy = { name: "operators", packageAllowlist: ["pkg.tools"], actionAllowlist: ["pkg.notes/read"] };

test("预览和写入共用白名单校验并定位输入行", async (t) => {
  const { options, defer } = fixture(t);
  const access = await openManagedAccess(options);
  defer(() => access.close());

  assert.deepEqual(parseManagedView(originalPolicy), {
    ...originalPolicy, enabled: true, enableMcp: true, enableManagement: false,
  });
  assert.deepEqual(parseManagedView({ name: "viewer" }).packageAllowlist, []);
  assert.deepEqual(parseManagedView({ name: "full", packageAllowlist: ["*"] }).packageAllowlist, ["*"]);
  for (const name of ["default", "DEFAULT", "../escape", "view/name", "view%2Fname", " view "]) {
    assert.throws(() => access.createView({ name }), { code: "INVALID_ARGUMENT" });
  }
  assert.throws(() => parseManagedView({ ...originalPolicy, enableMcp: "false" }), invalidField("enableMcp"));
  assert.throws(() => access.createView({ ...originalPolicy, packageAllowlist: ["pkg.tools", "pkg.*"] }), invalidField("packageAllowlist[1]"));
  assert.throws(() => access.createView({ ...originalPolicy, actionAllowlist: ["pkg.tools/read", "read"] }), invalidField("actionAllowlist[1]"));
  assert.throws(() => access.createView({ ...originalPolicy, actionAllowlist: ["pkg.tools/%2f"] }), invalidField("actionAllowlist[0]"));
  assert.throws(() => access.createView({ ...originalPolicy, packageAllowlist: ["pkg.tools", "pkg.tools"] }), invalidField("packageAllowlist[1]"));
  assert.throws(() => access.createView({ ...originalPolicy, token: "unexpected" }), invalidField("input"));
  assert.throws(() => access.deleteView("invalid-id"), invalidField("id"));
  assert.deepEqual(access.listViews(), []);
  assert.deepEqual(access.listAudit(20, 0), { items: [], hasMore: false });
});

test("持久化服务身份和加密凭据，独占同名服务及物理数据库", async (t) => {
  const { options, serviceDir, dbPath, defer } = fixture(t);
  const result = await Promise.allSettled([openManagedAccess(options), openManagedAccess(options)]);
  const winner = result.find((entry) => entry.status === "fulfilled");
  assert.ok(winner && winner.status === "fulfilled");
  const access = winner.value;
  defer(() => access.close());
  const rejected = result.find((entry) => entry.status === "rejected");
  assert.equal(rejected?.reason.code, "DATA_DIR_IN_USE");
  const dataDir = join(options.customHome, "custom");
  await assert.rejects(openManagedAccess({ ...options, dataDir }), { code: "DATA_DIR_IN_USE" });
  await assert.rejects(openManagedAccess({ ...options, dataDir: serviceDir, name: "another" }), { code: "DATA_DIR_IN_USE" });

  const other = await openManagedAccess({ ...options, name: "another" });
  defer(() => other.close());
  const view = access.createView(originalPolicy);
  const [issued] = access.createTokens({ names: ["operator credential"], viewId: view.id });
  assert.match(issued.token, new RegExp(`^ad_${issued.id}_[A-Za-z0-9_-]{43}$`));
  assert.notEqual(access.serviceId, other.serviceId);
  assert.equal(other.authenticate(issued.token), null);
  assert.deepEqual(other.listViews(), []);
  assert.deepEqual(access.revealToken(issued.id), { token: issued.token });
  assert.equal(access.listAudit(1, 0).items[0].operation, "token.reveal");
  access.close();
  other.close();
  assert.ok(existsSync(dbPath));
  assert.ok(existsSync(join(serviceDir, ".management", "keys", "config.key.id")));
  assert.equal(existsSync(join(options.customHome, ".actiondock", "keys", "config.key.id")), false);
  assert.ok(!readFileSync(dbPath).includes(issued.token));
  assert.ok(!readFileSync(dbPath).includes(issued.token.slice(-43)));
  await assert.rejects(openManagedAccess({ ...options, dataDir: serviceDir, name: "another" }), { code: "REQUEST_CONFLICT" });

  const reopened = await openManagedAccess(options);
  defer(() => reopened.close());
  assert.equal(reopened.serviceId, access.serviceId);
  assert.equal(reopened.authenticate(issued.token)?.view.id, view.id);
  assert.equal(reopened.authenticate(issued.token, "default"), null);
  assert.equal(reopened.authenticate(`${issued.token}\n`), null);
  const tampered = issued.token.slice(0, -43) + (issued.token.at(-43) === "a" ? "b" : "a") + issued.token.slice(-42);
  assert.equal(reopened.authenticate(tampered), null);
  assert.equal(reopened.listViews()[0].tokenCount, 1);
  const [listed] = reopened.listTokens();
  assert.equal(listed.id, issued.id);
  assert.match(listed.lastUsedAt ?? "", /Z$/);
  assert.equal("token" in listed, false);
  reopened.close();

  // 用已有数据库身份校验隔离密钥来源，并验证失败后锁会释放。
  const keys = join(serviceDir, ".management", "keys");
  rmSync(keys, { recursive: true });
  const saved = process.env.ACTIONDOCK_ENCRYPTION_KEY;
  process.env.ACTIONDOCK_ENCRYPTION_KEY = (saved?.toLowerCase() === "aa".repeat(32) ? "bb" : "aa").repeat(32);
  try {
    await assert.rejects(openManagedAccess(options), { code: "CONFIG_ENCRYPTION_ERROR" });
    const custom = await openManagedAccess({ ...options, dataDir });
    defer(() => custom.close());
    assert.ok(existsSync(join(dataDir, "management.db")));
    assert.notEqual(custom.serviceId, access.serviceId);
    assert.equal(custom.authenticate(issued.token), null);
  } finally {
    if (saved === undefined) delete process.env.ACTIONDOCK_ENCRYPTION_KEY;
    else process.env.ACTIONDOCK_ENCRYPTION_KEY = saved;
  }
});

test("视图与凭据变更即时生效，通知准确指向已失效的旧版本", async (t) => {
  const { options, defer } = fixture(t);
  const changes: ManagedAccessChange[] = [];
  const access = await openManagedAccess({ ...options, onChange: (change) => { changes.push(change); } });
  defer(() => access.close());
  const first = access.createView({ ...originalPolicy, description: "测试描述" });
  const second = access.createView({ name: "readers" });
  const [alpha, beta] = access.createTokens({ names: ["alpha", "beta"], viewId: first.id });
  const tokenChange = (tokenId: string, credentialVersion: number) => ({ serviceId: access.serviceId, tokenId, credentialVersion });
  const viewChange = (viewRevision: number) => ({ serviceId: access.serviceId, viewId: first.id, viewRevision });

  assert.equal(access.authenticate(alpha.token, first.name)?.credentialVersion, 1);
  access.updateToken(alpha.id, { name: "renamed" });
  assert.equal(access.authenticate(alpha.token)?.credentialVersion, 1);
  assert.deepEqual(changes, []);
  access.updateTokens({ ids: [alpha.id, beta.id], enabled: false });
  assert.equal(access.authenticate(alpha.token), null);
  assert.equal(access.authenticate(beta.token), null);
  access.updateTokens({ ids: [alpha.id, beta.id], enabled: true });
  assert.equal(access.authenticate(alpha.token)?.credentialVersion, 3);
  assert.deepEqual(changes.splice(0), [tokenChange(alpha.id, 1), tokenChange(beta.id, 1), tokenChange(alpha.id, 2), tokenChange(beta.id, 2)]);

  access.updateToken(alpha.id, { viewId: second.id });
  assert.equal(access.authenticate(alpha.token, first.name), null);
  assert.equal(access.authenticate(alpha.token, second.name)?.credentialVersion, 4);
  access.updateToken(alpha.id, { viewId: first.id });
  assert.equal(access.authenticate(alpha.token, first.name)?.credentialVersion, 5);
  const past = "2001-01-01T01:00:00+01:00";
  assert.equal(access.updateToken(alpha.id, { expiresAt: past }).expiresAt, "2001-01-01T00:00:00.000Z");
  assert.equal(access.authenticate(alpha.token), null);
  access.updateToken(alpha.id, { expiresAt: null });
  assert.equal(access.authenticate(alpha.token)?.credentialVersion, 7);
  const reset = access.resetToken(alpha.id);
  assert.equal(reset.id, alpha.id);
  assert.notEqual(reset.token, alpha.token);
  assert.equal(access.authenticate(alpha.token), null);
  assert.equal(access.authenticate(reset.token)?.credentialVersion, 8);
  assert.deepEqual(access.revealToken(reset.id), { token: reset.token });
  assert.deepEqual(changes.splice(0), [3, 4, 5, 6, 7].map((version) => tokenChange(alpha.id, version)));

  const disabled = access.updateView(first.id, { revision: 1, enabled: false, description: null });
  assert.equal(disabled.description, undefined);
  assert.equal(disabled.tokenCount, 2);
  assert.equal(access.authenticate(reset.token), null);
  assert.throws(() => access.updateView(first.id, { revision: 1, enabled: true }), { code: "REQUEST_CONFLICT" });
  const updated = access.updateView(first.id, { revision: 2, enabled: true, enableManagement: true, packageAllowlist: [] });
  assert.equal(updated.revision, 3);
  assert.deepEqual(access.authenticate(reset.token)?.view, updated);
  assert.equal(access.updateView(first.id, { revision: 3, enabled: true }).revision, 3);
  assert.deepEqual(changes.splice(0), [viewChange(1), viewChange(2)]);
  access.deleteToken(beta.id);
  assert.equal(access.authenticate(beta.token), null);
  assert.equal(access.listViews().find((view) => view.id === first.id)?.tokenCount, 1);
  access.deleteView(first.id);
  assert.deepEqual(changes, [tokenChange(beta.id, 3), viewChange(3)]);
  assert.equal(access.authenticate(reset.token), null);
  assert.deepEqual(access.listTokens(), []);
  assert.throws(() => access.revealToken(reset.id), { code: "NOT_FOUND" });
  assert.ok(access.listAudit(100, 0).items.some((entry) => entry.operation === "token.reset" && entry.target === alpha.id));
});

test("批量操作和审计提交保持原子性，审计失败时不返回明文或发布撤销", async (t) => {
  const { options, dbPath, defer } = fixture(t);
  const changes: ManagedAccessChange[] = [];
  const access = await openManagedAccess({ ...options, onChange: (change) => { changes.push(change); } });
  defer(() => access.close());
  const first = access.createView(originalPolicy);
  const second = access.createView({ name: "other" });
  const [issued] = access.createTokens({ names: ["taken"], viewId: first.id });
  const before = access.listAudit(50, 0);

  assert.throws(() => access.createTokens({ names: ["new", "taken"], viewId: second.id }), {
    code: "REQUEST_CONFLICT", details: { field: "names[1]" },
  });
  assert.throws(() => access.createTokens({ names: ["new", "new"], viewId: second.id }), invalidField("names[1]"));
  assert.throws(() => access.createTokens({ names: ["new"], viewId: second.id, expiresAt: "2030-02-30T12:00:00Z" }), invalidField("expiresAt"));
  assert.throws(() => access.updateTokens({ ids: [issued.id, randomUUID()], viewId: second.id }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /ids\[1\]/);
    return true;
  });
  assert.equal(access.listTokens().length, 1);
  assert.deepEqual(access.listAudit(50, 0), before);

  // 独立连接仅用于注入 SQLite 持久化故障。
  const raw = new NodeSqliteDriver(dbPath);
  defer(() => raw.close());
  raw.exec(`
    CREATE TRIGGER fail_audit BEFORE INSERT ON management_audit
    BEGIN SELECT RAISE(ABORT, 'audit write failed'); END;
  `);
  for (const attempt of [
    () => access.revealToken(issued.id),
    () => access.resetToken(issued.id),
    () => access.updateToken(issued.id, { enabled: false }),
    () => access.updateView(first.id, { revision: 1, enabled: false }),
    () => access.deleteView(first.id),
    () => access.createTokens({ names: ["uncommitted"], viewId: first.id }),
  ]) {
    assert.throws(attempt, /audit write failed/);
  }
  assert.deepEqual(access.listAudit(50, 0), before);
  assert.deepEqual(changes, []);
  assert.equal(access.authenticate(issued.token)?.credentialVersion, 1);
  assert.equal(access.authenticate(issued.token)?.view.revision, 1);
  assert.equal(access.listTokens().length, 1);

  raw.exec(`
    DROP TRIGGER fail_audit;
    CREATE TRIGGER skip_audit BEFORE INSERT ON management_audit
    BEGIN SELECT RAISE(IGNORE); END;
  `);
  assert.throws(() => access.revealToken(issued.id), { code: "SERVER_ERROR" });
  assert.deepEqual(access.listAudit(50, 0), before);
  raw.exec("DROP TRIGGER skip_audit");
  access.recordAudit("external.operation", "target", "failure", `secret=${issued.token}`);
  const page = access.listAudit(1, 0);
  assert.equal(page.hasMore, true);
  assert.equal(page.items[0].detail, "secret=[REDACTED]");
  assert.deepEqual(access.listAudit(50, 1), before);
  assert.deepEqual(access.listAudit(1, 0, {
    operation: "external.operation", target: "target", result: "failure",
    since: page.items[0].at, until: page.items[0].at,
  }), { items: page.items, hasMore: false });
  assert.deepEqual(access.listAudit(1, 1, { target: "target", result: undefined }), { items: [], hasMore: false });
  assert.deepEqual(access.listAudit(1, 0, { operation: "external" }), { items: [], hasMore: false });
  assert.throws(() => access.listAudit(1, 0, { since: "2025-02-31T00:00:00Z" }), invalidField("since"));
  assert.throws(() => access.listAudit(1, 0, { since: "2030-01-01T00:00:00Z", until: "2025-01-01T00:00:00Z" }), invalidField("since"));
  assert.throws(() => access.listAudit(0, 0), invalidField("limit"));
  assert.throws(() => access.listAudit(1, -1), invalidField("offset"));

  raw.exec(`
    WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < 10000)
    INSERT INTO management_audit (at, operation, target, result)
    SELECT '2000-01-01T00:00:00.000Z', 'seed', '', 'success' FROM seq;
  `);
  access.recordAudit("last", "", "success");
  assert.equal(access.listAudit(1, 0).items[0].operation, "last");
  assert.equal(access.listAudit(5, 9999).items.length, 1);
  assert.equal(access.listAudit(5, 9999).hasMore, false);
  assert.deepEqual(access.listAudit(5, 10000), { items: [], hasMore: false });
});

test("批量导入策略时保留输入顺序和行号，凭据需要重新签发", async (t) => {
  const { options, defer } = fixture(t);
  const access = await openManagedAccess(options);
  defer(() => access.close());
  access.createView(originalPolicy);
  const importable = { name: "readers", actionAllowlist: ["pkg.notes/read"], enabled: false };
  const audit = access.listAudit(10, 0);
  assert.throws(() => access.importViews([importable, { name: "invalid", actionAllowlist: ["read"] }]), invalidField("views[1].actionAllowlist[0]"));
  assert.throws(() => access.importViews([importable, originalPolicy]), {
    code: "REQUEST_CONFLICT", details: { field: "views[1].name", name: originalPolicy.name },
  });
  assert.throws(() => access.importViews([{ ...importable, token: "legacy-token" }]), invalidField("views[0]"));
  assert.equal(access.listViews().length, 1);
  assert.deepEqual(access.listAudit(10, 0), audit);
  const result = access.importViews([importable, { name: "auditors" }]);
  assert.equal(result.requiresTokenReissue, true);
  assert.deepEqual(result.views.map((view) => view.name), ["readers", "auditors"]);
  assert.ok(result.views.every((view) => view.revision === 1 && view.tokenCount === 0));
  assert.deepEqual(access.listTokens(), []);
  assert.deepEqual(access.listAudit(2, 0).items.map((entry) => entry.operation), ["view.import", "view.import"]);
});


test("管理库升级保留旧审计内容并以独立字段写入操作者", async (t) => {
  const { options, dbPath, defer } = fixture(t);
  const first = await openManagedAccess(options);
  first.close();
  const raw = new NodeSqliteDriver(dbPath);
  try {
    raw.exec(`
      ALTER TABLE management_audit DROP COLUMN actor_kind;
      ALTER TABLE management_audit DROP COLUMN actor_session_id;
      PRAGMA user_version = 1;
      INSERT INTO management_audit (at, operation, target, result, detail)
      VALUES ('2025-01-01T00:00:00.000Z', 'external.operation', 'target', 'success', 'legacy text'),
             ('2025-01-01T00:00:00.000Z', 'view.update', 'legacy-id', 'success', '{"name":"legacy"}');
    `);
  } finally {
    raw.close();
  }
  const access = await openManagedAccess(options);
  defer(() => access.close());
  assert.equal(access.serviceId, first.serviceId);
  const old = access.listAudit(10, 0).items;
  assert.deepEqual(old.map(({ detail }) => detail), [{ name: "legacy" }, "legacy text"]);
  assert.ok(old.every((item) => !("actor" in item)));
  const actor = { kind: "remote-admin" as const, sessionId: randomUUID() };
  const view = access.createView(originalPolicy, actor);
  assert.throws(() => access.updateView(view.id, { revision: view.revision, enableMcp: false }, { ...actor, sessionId: "bad" }), invalidField("sessionId"));
  assert.equal(access.listViews()[0].enableMcp, true);
  const entries = access.listAudit(10, 0, { actorKind: "remote-admin", sessionId: actor.sessionId }).items;
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0].actor, actor);
  assert.equal(entries[0].operation, "view.create");
});
