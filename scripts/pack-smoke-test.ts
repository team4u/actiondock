import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { discoverWorkspacePackages } from "./lib/discover-workspace-packages.ts";

const rootDir = resolve(import.meta.dirname, "..");
const rootPkg = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8"));
const currentVersion = rootPkg.version;

const packages = discoverWorkspacePackages(rootDir).map((pkg) => pkg.shortName);

console.log("[START] Starting ActionDock Pack Smoke Test...");

const skipBuild =
  process.argv.includes("--no-build") ||
  process.argv.includes("--skip-build") ||
  process.env.ACTIONDOCK_SMOKE_NO_BUILD === "1";

if (skipBuild) {
  console.log("[BUILD] Skipping pre-pack build (--no-build specified), verifying existing dist outputs...");
  for (const pkg of packages) {
    const entry = join(rootDir, "packages", pkg, "dist", "index.js");
    if (!existsSync(entry)) {
      throw new Error(`Pre-pack build skipped but missing build output for @actiondock/${pkg} at: ${entry}`);
    }
  }
} else {
  // Build all packages before packaging
  console.log("[BUILD] Building all packages via build script...");
  const preBuild = spawnSync(process.execPath, [join(rootDir, "scripts", "build.ts")], {
    cwd: rootDir,
    stdio: "inherit",
  });
  if (preBuild.status !== 0) {
    throw new Error("Pre-pack build failed with non-zero exit code");
  }
}

const tarballPaths: Record<string, string> = {};
const npmExecPath = process.env.npm_execpath;
if (!npmExecPath) {
  throw new Error("npm_execpath is unavailable; run this script via npm run test:pack");
}

function runNpm(args: string[], cwd: string) {
  return spawnSync(process.execPath, [npmExecPath!, ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      // 剥离 npm lifecycle 注入的用户级 allow-scripts 白名单：npm 12 起项目级安装
      // 遇到该 CLI 层配置会抛 EALLOWSCRIPTS，破坏烟雾测试环境隔离
      npm_config_allow_scripts: undefined,
      NPM_CONFIG_ALLOW_SCRIPTS: undefined,
    } as NodeJS.ProcessEnv,
  });
}

try {
  // Pack each package
  for (const pkg of packages) {
    const pkgDir = join(rootDir, "packages", pkg);
    console.log(`[PACK] Packing @actiondock/${pkg}...`);

    const packProc = runNpm(["pack"], pkgDir);

    if (packProc.status !== 0) {
      throw new Error(
        `Failed to pack @actiondock/${pkg}: ${packProc.error?.message ?? packProc.stderr ?? "unknown error"}`
      );
    }

    const lines = packProc.stdout.trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const tgzFilename = lines[lines.length - 1];
    const tgzPath = join(pkgDir, tgzFilename);

    if (!existsSync(tgzPath)) {
      throw new Error(`Expected tarball not found at: ${tgzPath}`);
    }

    tarballPaths[pkg] = tgzPath;
    console.log(`[OK] Created ${tgzFilename}`);
  }

  // Verify that built packages do not embed other packages/*/src
  console.log("[VERIFY] Checking dist files for embedded workspace source boundaries...");
  for (const pkg of packages) {
    if (pkg === "core") continue;
    const pkgDist = join(rootDir, "packages", pkg, "dist");
    if (existsSync(pkgDist)) {
      const scanFiles = (dir: string): string[] => {
        const list: string[] = [];
        for (const e of readdirSync(dir)) {
          const full = join(dir, e);
          if (statSync(full).isDirectory()) list.push(...scanFiles(full));
          else if (full.endsWith(".js")) list.push(full);
        }
        return list;
      };
      for (const jsFile of scanFiles(pkgDist)) {
        const text = readFileSync(jsFile, "utf-8");
        if (text.includes("packages/core/src")) {
          throw new Error(`Package boundary failure: @actiondock/${pkg} embeds packages/core/src in ${jsFile}`);
        }
      }
    }
  }
  console.log("[OK] Package boundaries verified: no dist embeds packages/*/src");

  // Create clean temporary directory
  const testDir = mkdtempSync(join(tmpdir(), "actiondock-pack-smoke-"));
  console.log(`[TEST] Testing in isolated temporary environment: ${testDir}`);

  // Write test package.json with dependencies and overrides pointing to packed tgz files
  const toFileDep = (p: string) => `file:${p.replace(/\\/g, "/")}`;
  const testPkgJson = {
    name: "actiondock-pack-smoke-test",
    version: "1.0.0",
    type: "module",
    dependencies: {
      "@actiondock/sdk": toFileDep(tarballPaths.sdk),
      "@actiondock/core": toFileDep(tarballPaths.core),
      "@actiondock/mcp": toFileDep(tarballPaths.mcp),
      "@actiondock/builder": toFileDep(tarballPaths.builder),
      "@actiondock/cli": toFileDep(tarballPaths.cli),
      "@actiondock/testing": toFileDep(tarballPaths.testing),
    },
    overrides: {
      "@actiondock/sdk": toFileDep(tarballPaths.sdk),
      "@actiondock/core": toFileDep(tarballPaths.core),
      "@actiondock/mcp": toFileDep(tarballPaths.mcp),
      "@actiondock/builder": toFileDep(tarballPaths.builder),
      "@actiondock/cli": toFileDep(tarballPaths.cli),
      "@actiondock/testing": toFileDep(tarballPaths.testing),
    },
  };

  writeFileSync(join(testDir, "package.json"), JSON.stringify(testPkgJson, null, 2));

  // Install packed tarballs into test environment
  console.log("[INSTALL] Installing packed tarballs into test environment...");
  const installProc = runNpm(["install", "--no-audit", "--no-fund"], testDir);

  if (installProc.status !== 0) {
    throw new Error(
      `Dependency installation failed: ${installProc.error?.message ?? installProc.stderr ?? "unknown error"}`
    );
  }
  console.log("[OK] Dependencies installed cleanly");

  // Write Node.js test script covering all 6 packages
  console.log("[TEST] Testing module imports and runtime execution via native Node.js...");
  const testScriptContent = `
import { defineAction } from "@actiondock/sdk";
import { createActionDock, connectActionDock, ACTIONDOCK_VERSION, createNodePlatform, startActionDockServer } from "@actiondock/core";
import { readServerRecord } from "@actiondock/core/server";
import { createActionDockMcpServer, toMcpResult } from "@actiondock/mcp";
import { SelectionPlanner, SkillExporter, buildProject, exportSkill } from "@actiondock/builder";
import { main, createCliProgram, formatError, runStandaloneCli } from "@actiondock/cli";
import { FakeClock, MemoryStorage, createTestRuntime } from "@actiondock/testing";

// Verify SDK
const greetAction = defineAction({
  id: "test.greet",
  description: "Test action in packed tgz",
  inputSchema: {
    type: "object",
    properties: { name: { type: "string" } },
    required: ["name"],
  },
  async run(input, ctx) {
    const greeting = ctx.config.get("GREETING", "Hello");
    const count = ((await ctx.state.get("count")) || 0) + 1;
    await ctx.state.set("count", count);
    return { message: greeting + ", " + input.name + "!", count };
  },
});

const runtime = createTestRuntime({
  config: { GREETING: "Welcome" },
  state: { count: 41 },
});

const res = await runtime.run(greetAction, { name: "ActionDock" });
if (res.message !== "Welcome, ActionDock!" || res.count !== 42) {
  throw new Error("SDK action run failed: " + JSON.stringify(res));
}
if ((await runtime.state.get("count")) !== 42) {
  throw new Error("State store update failed");
}
console.log("[OK] SDK defineAction and createTestRuntime verified");

// Verify Core
if (typeof createActionDock !== "function" || typeof connectActionDock !== "function") {
  throw new Error("Core exports missing createActionDock or connectActionDock");
}
if (ACTIONDOCK_VERSION !== "${currentVersion}") {
  throw new Error("Core ACTIONDOCK_VERSION mismatch: " + ACTIONDOCK_VERSION);
}
console.log("[OK] Core createActionDock, connectActionDock, and version verified");

// Verify MCP
if (typeof createActionDockMcpServer !== "function" || typeof toMcpResult !== "function") {
  throw new Error("MCP exports missing createActionDockMcpServer or toMcpResult");
}
console.log("[OK] MCP createActionDockMcpServer and toMcpResult verified");

// Verify Builder
if (typeof SelectionPlanner?.plan !== "function" || typeof SkillExporter?.prototype?.export !== "function" || typeof exportSkill !== "function" || typeof buildProject !== "function") {
  throw new Error("Builder exports missing SelectionPlanner, SkillExporter, exportSkill, or buildProject");
}
console.log("[OK] Builder SelectionPlanner, SkillExporter, exportSkill, and buildProject verified");

// Verify Runtime Node
if (typeof createNodePlatform !== "function" || typeof startActionDockServer !== "function") {
  throw new Error("Runtime Node exports missing createNodePlatform or startActionDockServer");
}
console.log("[OK] Core createNodePlatform and startActionDockServer verified");

// Verify CLI
if (typeof main !== "function" || typeof createCliProgram !== "function" || typeof formatError !== "function" || typeof runStandaloneCli !== "function") {
  throw new Error("CLI exports missing main, createCliProgram, formatError, or runStandaloneCli");
}
console.log("[OK] CLI main, createCliProgram, formatError, and runStandaloneCli verified");

// Verify Testing
if (typeof FakeClock !== "function" || typeof MemoryStorage !== "function" || typeof createTestRuntime !== "function") {
  throw new Error("Testing exports missing FakeClock, MemoryStorage, or createTestRuntime");
}
console.log("[OK] Testing FakeClock, MemoryStorage, and createTestRuntime verified");

// Verify Core createActionDock execution with Node Platform
const service = await createActionDock({
  packages: [
    {
      projectConfig: { id: "smoke-test-pkg", name: "smoke-test-pkg", version: "1.0.0" },
      actions: {
        "smoke.action": {
          run: async () => ({ result: "node-execution-success" }),
        },
      },
      inMemory: true,
    },
  ],
  autoLoadCurrentProject: false,
  scanLinkedPackages: false,
  inMemory: true,
});

const execResult = await service.execution.run("smoke.action", {});
if (!execResult.ok || execResult.data?.result !== "node-execution-success") {
  throw new Error("Native Node execution service run failed: " + JSON.stringify(execResult));
}
await service.close();
console.log("[OK] Core createActionDock executed and verified");

async function verifyWebEntry(url) {
  const response = await fetch(url);
  const html = await response.text();
  if (!response.ok || !html.includes('type="module"')) throw new Error("Web entry was not served: " + response.status);
  const resources = Array.from(html.matchAll(/(?:src|href)="(\\.\\/assets\\/[^"]+)"/g), (match) => match[1]);
  if (resources.length < 2) throw new Error("Web entry does not reference bundled assets");
  for (const resource of resources) {
    const asset = await fetch(new URL(resource, url));
    if (!asset.ok) throw new Error("Bundled asset unavailable: " + resource + " (" + asset.status + ")");
    await asset.arrayBuffer();
  }
}

const privateCliModule = new URL("services/browser-secret-input.js", import.meta.resolve("@actiondock/cli"));
const { promptBrowserSecret } = await import(privateCliModule.href);
let entered;
let verifyBrowser;
await promptBrowserSecret({
  targetLabel: "Pack smoke test", key: "DEMO", timeoutMs: 5000,
  onSubmit: async (value) => { entered = value; },
  openBrowser(url) {
    verifyBrowser = (async () => {
      const page = new URL(url);
      const ticket = new URLSearchParams(page.hash.slice(1)).get("ticket");
      page.hash = "";
      await verifyWebEntry(page);
      const response = await fetch(new URL("submit", page), {
        method: "POST", headers: { Origin: page.origin, "Content-Type": "application/json" },
        body: JSON.stringify({ ticket, value: "smoke-fixture" }),
      });
      if (!response.ok) throw new Error("Browser input submit failed: " + response.status);
      await response.text();
    })();
    void verifyBrowser.catch(() => {});
    return true;
  },
}).catch(async (error) => { if (verifyBrowser) await verifyBrowser; throw error; });
await verifyBrowser;
if (entered !== "smoke-fixture") throw new Error("Browser input did not reach the installed CLI");

const customHome = process.cwd();
const exit = await main(["serve", "--name", "pack-smoke", "--port", "0"], undefined, { customHome });
if (exit !== 0) throw new Error("Installed CLI could not start with Web console");
const record = await readServerRecord("pack-smoke", { customHome });
try {
  await verifyWebEntry(new URL("/console/", record.url));
  console.log("[OK] Both installed Web entry points served local assets and accepted requests");
} catch (error) {
  console.error(error);
  process.exit(1);
}
const stopped = await fetch(record.url + "/_control/stop", {
  method: "POST", headers: record.token ? { Authorization: "Bearer " + record.token } : {},
});
if (!stopped.ok) throw new Error("Packed CLI could not stop its smoke-test service");
`;

  writeFileSync(join(testDir, "test-runtime.mjs"), testScriptContent);

  // Execute test-runtime.mjs with native Node
  const nodeProc = spawnSync(process.execPath, ["test-runtime.mjs"], {
    cwd: testDir,
    encoding: "utf8",
    timeout: 60000,
  });

  if (nodeProc.status !== 0) {
    throw new Error(
      `Native Node smoke test script failed:\n${nodeProc.error?.message ?? nodeProc.stderr ?? ""}\n${nodeProc.stdout ?? ""}`
    );
  }
  console.log(nodeProc.stdout.trimEnd());

  // Test CLI executable in node_modules/.bin via platform shim
  console.log("[TEST] Testing CLI executable in node_modules/.bin via platform shim...");
  const isWindows = process.platform === "win32";
  const cliShim = join(testDir, "node_modules", ".bin", isWindows ? "ad.cmd" : "ad");
  if (!existsSync(cliShim)) {
    throw new Error(`CLI executable shim not found at: ${cliShim}`);
  }

  const runCli = (args: string[]) => {
    if (isWindows) {
      return spawnSync(cliShim, args, { cwd: testDir, encoding: "utf8", shell: true });
    }
    return spawnSync(process.execPath, [cliShim, ...args], { cwd: testDir, encoding: "utf8" });
  };

  // ad --version
  const verProc = runCli(["--version"]);
  if (verProc.status !== 0 || !verProc.stdout?.includes(currentVersion)) {
    throw new Error(
      `'ad --version' failed: ${verProc.error?.message ?? verProc.stderr ?? "unknown error"} (output: ${verProc.stdout ?? ""})`
    );
  }
  console.log(`[OK] node ad --version returned ${currentVersion}`);

  const changelogProc = runCli(["changelog"]);
  if (changelogProc.status !== 0 || !changelogProc.stdout?.startsWith(`## v${currentVersion} (`)) {
    throw new Error(
      `'ad changelog' failed to read the installed version's release notes: ${changelogProc.stderr ?? ""}\n${changelogProc.stdout ?? ""}`
    );
  }
  const historyProc = runCli(["changelog", "--limit", "5", "--json"]);
  if (historyProc.status !== 0) throw new Error(`'ad changelog --limit 5 --json' failed: ${historyProc.stderr}`);
  const history = JSON.parse(historyProc.stdout);
  const releases = history.data?.releases;
  if (history.data?.version !== currentVersion || !Array.isArray(releases) || releases.length < 1 || releases.length > 5 ||
    releases[0]?.version !== currentVersion || !releases[0]?.markdown) {
    throw new Error(`Unexpected bundled changelog: ${historyProc.stdout}`);
  }
  const previous = releases.at(-1);
  const previousProc = runCli(["changelog", previous.version]);
  if (previousProc.status !== 0 || previousProc.stdout?.trim() !== `## v${previous.version} (${previous.date})\n\n${previous.markdown}`) {
    throw new Error(`'ad changelog ${previous.version}' did not return the requested release: ${previousProc.stderr}`);
  }
  console.log(`[OK] ad changelog verified default, history and exact version in the installed package`);

  // ad --help
  const helpProc = runCli(["--help"]);
  if (helpProc.status !== 0 || !helpProc.stdout?.includes("ActionDock (ad) 2.0")) {
    throw new Error(
      `'ad --help' failed: ${helpProc.error?.message ?? helpProc.stderr ?? "unknown error"}`
    );
  }
  console.log("[OK] node ad --help verified");

  // ad doctor --json
  const docProc = runCli(["doctor", "--json"]);
  if (docProc.status !== 0) {
    throw new Error(
      `'ad doctor --json' failed: ${docProc.error?.message ?? docProc.stderr ?? "unknown error"}`
    );
  }
  const docJson = JSON.parse(docProc.stdout);
  if (!docJson.summary || docJson.summary.errorCount > 0) {
    throw new Error(`'ad doctor' reported unexpected errors: ${JSON.stringify(docJson.summary)}`);
  }
  console.log("[OK] node ad doctor passed with 0 errors");

  // Cleanup testDir
  rmSync(testDir, { recursive: true, force: true });
  console.log("[CLEANUP] Cleaned up temporary test environment");

  console.log(`\n[SUCCESS] All Pack Smoke Tests Passed Successfully Across All ${packages.length} Packages!`);
} finally {
  // Always remove generated tarball files
  for (const tgz of Object.values(tarballPaths)) {
    if (existsSync(tgz)) {
      rmSync(tgz, { force: true });
    }
  }
}
