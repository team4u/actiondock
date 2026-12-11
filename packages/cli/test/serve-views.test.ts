import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeServerViews } from "@actiondock/core/server";
import {
  extractNamespacedViews,
  loadViewsFromFile,
  mergeServerViews,
  printServerBanner,
} from "../src/utils";
import {
  cleanupTempDirs,
  createTempDir,
  initMcpHttp,
  sendMcpRpc,
  startServeProcess,
  writeServePackage,
  type ServeHandle,
} from "./helpers/serve-harness";

describe("单端口多视图（Virtual Views）单元逻辑验证", () => {
  it("loadViewsFromFile: 正确加载并解析对象字典、数组与包裹格式", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "actiondock-views-test-"));
    try {
      // 1. 直接对象字典
      const dictPath = join(tempDir, "dict.json");
      writeFileSync(dictPath, JSON.stringify({ admin: { token: "token-a" } }));
      const dictViews = loadViewsFromFile(dictPath);
      assert.deepStrictEqual(dictViews, { admin: { token: "token-a" } });

      // 2. 数组形式
      const arrayPath = join(tempDir, "array.json");
      writeFileSync(arrayPath, JSON.stringify([{ name: "worker", token: "token-w" }]));
      const arrayViews = loadViewsFromFile(arrayPath);
      assert.deepStrictEqual(arrayViews, [{ name: "worker", token: "token-w" }]);

      // 3. { views: ... } 嵌套形态
      const nestedPath = join(tempDir, "nested.json");
      writeFileSync(nestedPath, JSON.stringify({ views: { guest: { token: "token-g" } } }));
      const nestedViews = loadViewsFromFile(nestedPath);
      assert.deepStrictEqual(nestedViews, { guest: { token: "token-g" } });

      // 4. { server: { views: ... } } 嵌套形态
      const serverPath = join(tempDir, "server.json");
      writeFileSync(serverPath, JSON.stringify({ server: { views: { svc: { token: "token-s" } } } }));
      const serverViews = loadViewsFromFile(serverPath);
      assert.deepStrictEqual(serverViews, { svc: { token: "token-s" } });

      // 5. 文件不存在时抛出 ArgumentError
      assert.throws(() => loadViewsFromFile(join(tempDir, "missing.json")), /Views file not found/);

      // 6. JSON 非法时抛出 ArgumentError
      const invalidPath = join(tempDir, "invalid.json");
      writeFileSync(invalidPath, "not-valid-json");
      assert.throws(() => loadViewsFromFile(invalidPath), /Failed to read views file/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("mergeServerViews: 正确合并项目配置与文件视图，文件定义优先覆盖", () => {
    // 两个字典合并
    const baseDict = {
      shared: { token: "base-token", packageAllowlist: ["pkg-1"] },
      baseOnly: { token: "base-only-token" },
    };
    const overrideDict = {
      shared: { token: "override-token", packageAllowlist: ["pkg-2"] },
      overrideOnly: { token: "override-only-token" },
    };

    const merged = mergeServerViews(baseDict, overrideDict) as Record<string, any>;
    assert.strictEqual(merged.shared.token, "override-token");
    assert.deepStrictEqual(merged.shared.packageAllowlist, ["pkg-2"]);
    assert.strictEqual(merged.baseOnly.token, "base-only-token");
    assert.strictEqual(merged.overrideOnly.token, "override-only-token");

    // 仅有其一时回退对应配置
    assert.deepStrictEqual(mergeServerViews(undefined, overrideDict), overrideDict);
    assert.deepStrictEqual(mergeServerViews(baseDict, undefined), baseDict);
    assert.strictEqual(mergeServerViews(undefined, undefined), undefined);
  });

  for (const baseIsArray of [false, true]) {
    for (const overrideIsArray of [false, true]) {
      it(`mergeServerViews: 规范名称合并保持两份授权，数组形态 ${baseIsArray}/${overrideIsArray}`, () => {
        const original = {
          name: " agent ",
          token: "old",
          packageAllowlist: ["pkg.a"],
          actionAllowlist: ["pkg.b/read"],
          enableManagement: false,
        };
        const base = baseIsArray ? [original] : { alias: original };
        const override = overrideIsArray ? [{ name: "agent", token: "new" }] : { agent: { token: "new" } };
        const merged = mergeServerViews(base, override);
        assert.deepEqual(Object.keys(merged!), ["agent"]);
        const { views } = normalizeServerViews({ views: merged });
        assert.equal(views.size, 2);
        const policy = views.get("agent")!.policy;
        assert.equal(policy.token, "new");
        assert.deepEqual(policy.packageAllowlist, ["pkg.a"]);
        assert.deepEqual(policy.actionAllowlist, ["pkg.b/read"]);
        assert.equal(policy.enableManagement, false);
      });
    }
  }

  it("mergeServerViews: 显式白名单整项替换，未提供的另一维度保留", () => {
    const base = { agent: { token: "old", packageAllowlist: ["pkg.a", "pkg.extra"], actionAllowlist: ["pkg.b/read"] } };
    const override = { agent: { token: "new", packageAllowlist: ["pkg.c"] } };
    const merged = mergeServerViews(base, override) as Record<string, any>;
    assert.deepEqual(merged.agent.packageAllowlist, ["pkg.c"]);
    assert.deepEqual(merged.agent.actionAllowlist, ["pkg.b/read"]);
    const cleared = mergeServerViews(merged, { agent: { packageAllowlist: [], actionAllowlist: [] } }) as Record<string, any>;
    assert.deepEqual(cleared.agent.packageAllowlist, []);
    assert.deepEqual(cleared.agent.actionAllowlist, []);
  });

  it("extractNamespacedViews: 提取命名空间视图并过滤 default 默认视图", () => {
    const views = {
      default: { token: "master-token" },
      admin: { token: "admin-token", enableMcp: true },
      readonly: { token: "ro-token", enableMcp: false },
    };
    const extracted = extractNamespacedViews(views);
    assert.strictEqual(extracted.length, 2);
    assert.deepStrictEqual(extracted.map((v) => v.name), ["admin", "readonly"]);
    assert.strictEqual(extracted.find((v) => v.name === "admin")?.enableMcp, true);
    assert.strictEqual(extracted.find((v) => v.name === "readonly")?.enableMcp, false);
  });

  it("printServerBanner: 包含命名空间视图时正确渲染名称、专属 MCP 端点与 HTTP 根路径", () => {
    let output = "";
    const fakeContext: any = {
      stdout: (str: string) => {
        output += str + "\n";
      },
    };

    printServerBanner("Test Server", "http", "127.0.0.1", 5177, fakeContext, {
      views: {
        admin: { token: "admin-token" },
        worker: { token: "worker-token", enableMcp: false },
      },
      endpointHost: "127.0.0.1",
      enableMcp: true,
    });

    assert.ok(output.includes("* Listening on:    http://127.0.0.1:5177"));
    assert.ok(output.includes("* Views:"));
    assert.ok(output.includes("- admin:"));
    assert.ok(output.includes("- HTTP Root:    http://127.0.0.1:5177/views/admin"));
    assert.ok(output.includes("- MCP Endpoint: http://127.0.0.1:5177/views/admin/mcp"));
    assert.ok(output.includes("- worker:"));
    assert.ok(output.includes("- HTTP Root:    http://127.0.0.1:5177/views/worker"));
    assert.ok(output.includes("- MCP Endpoint: Disabled"));
  });

  it("printServerBanner: 无视图配置时保持向后兼容，不输出 Views 段落", () => {
    let output = "";
    const fakeContext: any = {
      stdout: (str: string) => {
        output += str + "\n";
      },
    };

    printServerBanner("Legacy Server", "http", "127.0.0.1", 5177, fakeContext);

    assert.ok(output.includes("* Listening on:    http://127.0.0.1:5177"));
    assert.ok(!output.includes("* Views:"));
  });
});

describe("ad serve 单端口多视图（Virtual Views）端到端集成验证", () => {
  let tempDirs: string[];
  let tempHome: string;
  let tempDataDir: string;
  let projectDir: string;
  let serve: ServeHandle | undefined;

  beforeEach(async () => {
    tempDirs = [];
    tempHome = createTempDir("actiondock-views-home-", tempDirs);
    tempDataDir = createTempDir("actiondock-views-data-", tempDirs);
    projectDir = createTempDir("actiondock-views-proj-", tempDirs);
    const pkgMathDir = createTempDir("actiondock-pkg-math-", tempDirs);
    const pkgAdminDir = createTempDir("actiondock-pkg-admin-", tempDirs);

    await writeServePackage(pkgMathDir, {
      id: "pkg.math",
      name: "Math Package",
      actions: {
        calc: {
          description: "Calculate numbers",
          inputSchema: { type: "object", properties: { num: { type: "number" } } },
          run: `async run(input: { num?: number }) { return { result: (input.num || 0) * 2 }; }`,
        },
      },
      linkToHome: tempHome,
    });

    await writeServePackage(pkgAdminDir, {
      id: "pkg.admin",
      name: "Admin Package",
      actions: {
        manage: {
          description: "Admin manage action",
          run: `async run() { return { status: "admin-ok" }; }`,
        },
      },
      linkToHome: tempHome,
    });
  });

  afterEach(async () => {
    await serve?.stop();
    serve = undefined;
    cleanupTempDirs(tempDirs);
    tempDirs = [];
  });

  it("通过 actiondock.json 的 server.views 配置视图，校验启动横幅、命名空间 HTTP 路由及 MCP 工具隔离", async () => {
    const MASTER_TOKEN = "master-token-123";
    const MATH_TOKEN = "math-secret-token";
    const ADMIN_TOKEN = "admin-secret-token";
    const NO_MCP_TOKEN = "no-mcp-secret-token";

    // 在项目配置文件中声明 server.views
    await writeServePackage(projectDir, {
      id: "test.views-project",
      name: "Views Test Project",
      server: {
        views: {
          admin: {
            token: ADMIN_TOKEN,
            packageAllowlist: ["*"],
            enableManagement: true,
          },
          "math-only": {
            token: MATH_TOKEN,
            actionAllowlist: ["pkg.math/calc"],
            enableManagement: false,
          },
          "no-mcp": {
            token: NO_MCP_TOKEN,
            enableMcp: false,
          },
        },
      },
    });

    serve = await startServeProcess({
      args: ["--dir", projectDir, "--token", MASTER_TOKEN, "--data-dir", tempDataDir],
      cwd: projectDir,
      env: { ACTIONDOCK_HOME: tempHome },
      healthToken: MASTER_TOKEN,
      readyWhen: (stdout) => stdout.includes("* Views:"),
    });
    const { url: serverUrl, port } = serve;
    const bannerOutput = serve.stdout();

    // 1. 验证启动横幅（banner）中清晰输出了命名空间视图列表
    assert.ok(bannerOutput.includes("* Views:"));
    assert.ok(bannerOutput.includes("- admin:"));
    assert.ok(bannerOutput.includes(`- HTTP Root:    http://127.0.0.1:${port}/views/admin`));
    assert.ok(bannerOutput.includes(`- MCP Endpoint: http://127.0.0.1:${port}/views/admin/mcp`));
    assert.ok(bannerOutput.includes("- math-only:"));
    assert.ok(bannerOutput.includes(`- HTTP Root:    http://127.0.0.1:${port}/views/math-only`));
    assert.ok(bannerOutput.includes(`- MCP Endpoint: http://127.0.0.1:${port}/views/math-only/mcp`));
    assert.ok(bannerOutput.includes("- no-mcp:"));
    assert.ok(bannerOutput.includes(`- HTTP Root:    http://127.0.0.1:${port}/views/no-mcp`));
    assert.ok(bannerOutput.includes("- MCP Endpoint: Disabled"));

    // 2. 验证命名空间 HTTP API 隔离：math-only 视图仅返回 pkg.math 动作
    const mathActionsRes = await fetch(`${serverUrl}/views/math-only/api/v2/actions`, {
      headers: { Authorization: `Bearer ${MATH_TOKEN}` },
    });
    assert.strictEqual(mathActionsRes.status, 200);
    const mathActionIds = ((await mathActionsRes.json()) as any[]).map((a: any) => a.id);
    assert.strictEqual(mathActionIds.some((id: string) => id.includes("calc")), true);
    assert.strictEqual(mathActionIds.some((id: string) => id.includes("manage")), false);

    // 3. 验证命名空间 HTTP API 执行：math-only 视图执行 calc 成功，执行 manage 返回 403
    const calcRunRes = await fetch(`${serverUrl}/views/math-only/api/v2/actions/calc/run`, {
      method: "POST",
      headers: { Authorization: `Bearer ${MATH_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ input: { num: 21 } }),
    });
    assert.strictEqual(calcRunRes.status, 200);
    assert.strictEqual(((await calcRunRes.json()) as any).data.result, 42);

    const manageRunRes = await fetch(`${serverUrl}/views/math-only/api/v2/actions/manage/run`, {
      method: "POST",
      headers: { Authorization: `Bearer ${MATH_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ input: {} }),
    });
    assert.strictEqual(manageRunRes.status, 403);

    // 4. 验证 admin 视图可执行 manage
    const adminManageRes = await fetch(`${serverUrl}/views/admin/api/v2/actions/manage/run`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ input: {} }),
    });
    assert.strictEqual(adminManageRes.status, 200);
    assert.strictEqual(((await adminManageRes.json()) as any).data.status, "admin-ok");

    // 5. 验证 MCP 端点工具隔离：math-only MCP 服务 tools/list 仅包含 calc
    const mathInit = await initMcpHttp(`${serverUrl}/views/math-only/mcp`, MATH_TOKEN, {
      id: "init-math",
      clientName: "math-client",
    });
    assert.strictEqual(mathInit.status, 200);

    const mathList = await sendMcpRpc(
      `${serverUrl}/views/math-only/mcp`,
      MATH_TOKEN,
      "tools/list",
      {},
      mathInit.sessionId,
      "list-math-tools"
    );
    assert.strictEqual(mathList.status, 200);
    const mathToolNames = mathList.data.result.tools.map((t: any) => t.name);
    assert.strictEqual(mathToolNames.some((n: string) => n.includes("calc")), true);
    assert.strictEqual(mathToolNames.some((n: string) => n.includes("manage")), false);

    // 6. 验证 admin 视图 MCP 包含所有工具
    const adminInit = await initMcpHttp(`${serverUrl}/views/admin/mcp`, ADMIN_TOKEN, {
      id: "init-admin",
      clientName: "admin-client",
    });
    assert.strictEqual(adminInit.status, 200);

    const adminList = await sendMcpRpc(
      `${serverUrl}/views/admin/mcp`,
      ADMIN_TOKEN,
      "tools/list",
      {},
      adminInit.sessionId,
      "list-admin-tools"
    );
    assert.strictEqual(adminList.status, 200);
    const adminToolNames = adminList.data.result.tools.map((t: any) => t.name);
    assert.strictEqual(adminToolNames.some((n: string) => n.includes("calc")), true);
    assert.strictEqual(adminToolNames.some((n: string) => n.includes("manage")), true);

    // 7. 验证禁用 MCP 的视图返回 404
    const noMcpRes = await initMcpHttp(`${serverUrl}/views/no-mcp/mcp`, NO_MCP_TOKEN, {
      id: "init-no-mcp",
    });
    assert.strictEqual(noMcpRes.status, 404);
  });

  it("通过 --views-file 选项加载外部视图文件，且外部视图优先覆盖 actiondock.json 中的同名视图", async () => {
    // 1. 项目自带基础视图
    await writeServePackage(projectDir, {
      id: "test.views-override",
      name: "Override Test Project",
      server: {
        views: {
          shared: { token: "base-token", actionAllowlist: ["pkg.admin/manage"] },
          baseOnly: { token: "base-only-token" },
        },
      },
    });

    // 2. 外部独立视图文件，覆盖 shared 视图为只允许 pkg.math/calc
    const externalViewsPath = join(projectDir, "external-views.json");
    writeFileSync(
      externalViewsPath,
      JSON.stringify(
        {
          views: {
            shared: { token: "file-override-token", actionAllowlist: ["pkg.math/calc"] },
            fileOnly: { token: "file-only-token" },
          },
        },
        null,
        2
      )
    );

    serve = await startServeProcess({
      args: ["--dir", projectDir, "--token", "master-key", "--views-file", externalViewsPath, "--data-dir", tempDataDir],
      cwd: projectDir,
      env: { ACTIONDOCK_HOME: tempHome },
      healthToken: "master-key",
      readyWhen: (stdout) => stdout.includes("- fileOnly:"),
    });
    const serverUrl = serve.url;
    const bannerOutput = serve.stdout();

    // 启动横幅中包含合并后的全部视图
    assert.ok(bannerOutput.includes("- shared:"));
    assert.ok(bannerOutput.includes("- baseOnly:"));
    assert.ok(bannerOutput.includes("- fileOnly:"));

    // shared 视图已被覆盖：使用 file-override-token 鉴权成功，且仅能执行 pkg.math/calc
    const runRes = await fetch(`${serverUrl}/views/shared/api/v2/actions/calc/run`, {
      method: "POST",
      headers: { Authorization: "Bearer file-override-token", "Content-Type": "application/json" },
      body: JSON.stringify({ input: { num: 10 } }),
    });
    assert.strictEqual(runRes.status, 200);

    // 旧 base-token 鉴权失败
    const unauthorizedRes = await fetch(`${serverUrl}/views/shared/api/v2/actions/calc/run`, {
      method: "POST",
      headers: { Authorization: "Bearer base-token", "Content-Type": "application/json" },
      body: JSON.stringify({ input: { num: 10 } }),
    });
    assert.strictEqual(unauthorizedRes.status, 401);
  });
});
