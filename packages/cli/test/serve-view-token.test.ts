import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { INVALID_ARGUMENT } from "@actiondock/core";
import { loadManifest, loadProjectConfig, validateManifest } from "@actiondock/core/project";
import { matchViewByToken, normalizeServerViews } from "@actiondock/core/server";
import { loadViewsFromFile, mergeServerViews } from "../src/utils/server-launch";
import { createCliWorkspace } from "./helpers/temp-workspace";

const tokenEnv = "ACTIONDOCK_TEST_VIEW_TOKEN";

it("合并工程、文件及 CLI 视图时支持切换凭据来源并保留独立授权字段", (t) => {
  const workspace = createCliWorkspace({ prefix: "serve-view-token-", parentDir: import.meta.dirname });
  t.after(() => workspace.cleanup());
  const file = join(workspace.dir, "views.json");
  writeFileSync(file, JSON.stringify({ views: [{ name: "agent", tokenEnv, enableMcp: false }] }));
  const project = { alias: { name: " agent ", token: "old-token", packageAllowlist: ["pkg.a"] } };
  const mergedFile = mergeServerViews(project, loadViewsFromFile(file));
  assert.deepEqual(mergedFile, { agent: { name: "agent", tokenEnv, packageAllowlist: ["pkg.a"], enableMcp: false } });

  const views = mergeServerViews(mergedFile, { agent: { token: "new-token", actionAllowlist: ["pkg.b/read"] } });
  const normalized = normalizeServerViews({ views }).views;
  const agent = normalized.get("agent")!;
  assert.equal(matchViewByToken("new-token", normalized.values()), agent);
  assert.equal(agent.rawOptions.tokenEnv, undefined);
  assert.equal(agent.enableMcp, false);
  assert.deepEqual(agent.policy.packageAllowlist, ["pkg.a"]);
  assert.deepEqual(agent.policy.actionAllowlist, ["pkg.b/read"]);
  assert.equal(project.alias.token, "old-token");
});

it("默认和命名视图读取各自环境变量，凭据只进入有效策略", (t) => {
  const previous = process.env[tokenEnv];
  t.after(() => {
    if (previous === undefined) delete process.env[tokenEnv];
    else process.env[tokenEnv] = previous;
  });
  process.env[tokenEnv] = "  env-view-token  ";
  const { defaultView } = normalizeServerViews({ token: "ambient-token", views: { default: { tokenEnv } } });
  assert.equal(defaultView.policy.token, "env-view-token");
  assert.equal(defaultView.rawOptions.token, undefined);

  const { views } = normalizeServerViews({ token: "ambient-token", views: { agent: { tokenEnv } } });
  const agent = views.get("agent")!;
  assert.equal(matchViewByToken("env-view-token", views.values()), agent);
  assert.deepEqual(agent.rawOptions, { tokenEnv });
  assert.equal(views.get("default")?.policy.token, "ambient-token");
});

it("缺失和空白环境值拒绝启动，清单静态校验可在部署前独立运行", (t) => {
  const previous = process.env[tokenEnv];
  t.after(() => {
    if (previous === undefined) delete process.env[tokenEnv];
    else process.env[tokenEnv] = previous;
  });
  const views = { agent: { tokenEnv } };
  delete process.env[tokenEnv];
  assert.equal(validateManifest({ id: "pkg.a", server: { views } }).valid, true);
  for (const value of [undefined, "", "   "]) {
    if (value !== undefined) process.env[tokenEnv] = value;
    assert.throws(() => normalizeServerViews({ token: "fallback-token", views }), {
      code: INVALID_ARGUMENT,
      message: /agent.*tokenEnv.*ACTIONDOCK_TEST_VIEW_TOKEN.*non-empty token/,
    });
  }
  assert.throws(() => normalizeServerViews({ views: { agent: { tokenEnv: "constructor" } } }), {
    code: INVALID_ARGUMENT,
    message: /constructor.*non-empty token/,
  });
});

it("清单与三源合并拒绝非法凭据声明且诊断不包含凭据", () => {
  const secret = "literal-view-credential";
  const conflict = { agent: { token: secret, tokenEnv } };
  const invalid = validateManifest({ id: "pkg.a", server: { views: conflict } });
  assert.equal(invalid.valid, false);
  assert.match(invalid.errors?.join("\n") ?? "", /server\.views\.agent.*token and tokenEnv/);
  assert.ok(!invalid.errors?.some((error) => error.includes(secret)));
  for (const check of [
    () => normalizeServerViews({ views: conflict }),
    () => mergeServerViews(conflict, { agent: { token: "replacement" } }),
    () => mergeServerViews(undefined, { agent: { tokenEnv: " " } }),
    () => normalizeServerViews({ views: { agent: { token: "" } } }),
  ]) {
    assert.throws(check, (error: unknown) => (
      error instanceof Error && "code" in error && error.code === INVALID_ARGUMENT && !error.message.includes(secret)
    ));
  }
});

it("含视图凭据的配置文件 JSON 损坏时避免输出解析器的输入片段", (t) => {
  const workspace = createCliWorkspace({ prefix: "serve-view-token-", parentDir: import.meta.dirname });
  t.after(() => workspace.cleanup());
  const file = join(workspace.dir, "actiondock.json");
  writeFileSync(file, 'literal-view-credential');
  const loaders = [
    () => loadViewsFromFile(file),
    () => loadProjectConfig(workspace.dir),
    () => loadManifest(workspace.dir),
  ];
  for (const load of loaders) {
    assert.throws(load, (error: unknown) => (
      error instanceof Error && /(?:invalid|corrupted) JSON/i.test(error.message) && !error.message.includes("literal-view-credential")
    ));
  }
});
