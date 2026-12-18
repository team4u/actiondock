import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createCliWorkspace,
  flushDeferredCleanup,
  safeCleanDir,
  type CliWorkspace,
} from "./helpers/temp-workspace";

describe("CLI Workflow - Core Lifecycle", () => {
  let suiteBaseDir: string;
  let ws: CliWorkspace;

  before(() => {
    suiteBaseDir = mkdtempSync(join(tmpdir(), "actiondock-cli-core-suite-"));
  });

  after(() => {
    safeCleanDir(suiteBaseDir);
    flushDeferredCleanup();
  });

  beforeEach(() => {
    ws = createCliWorkspace({
      prefix: "case-",
      parentDir: suiteBaseDir,
      withHome: true,
      linkNodeModules: true,
      cleanupMode: "deferred",
    });
  });

  afterEach(async () => {
    await ws.cleanup();
  });

  it("covers project initial lifecycle: init, info, list, describe, validate, run, and playbook", { timeout: 120000 }, async () => {
    // 1. init
    const initProc = ws.runSubprocess(["init", "--id", "team.github-ops", "--name", "GitHub Ops", "."]);
    assert.strictEqual(initProc.exitCode, 0);

    // 2. info
    const infoProc = await ws.runInproc(["info", "--json"]);
    assert.strictEqual(infoProc.exitCode, 0);
    const info = JSON.parse(infoProc.stdout.toString());
    assert.strictEqual(info.id, "team.github-ops");
    assert.strictEqual(info.actions.some((a: any) => a.id === "sample.greet"), true);

    // 3. list & describe & validate (including intent fuzzy search and fallback)
    const listProc = await ws.runInproc(["list", "--json"]);
    assert.strictEqual(listProc.exitCode, 0);
    const actionsList = JSON.parse(listProc.stdout.toString());
    assert.strictEqual(actionsList.items.length, 1);
    assert.strictEqual(actionsList.items[0].id, "sample.greet");

    // 3b. Test list with --intent and positional fuzzy search
    const listIntentProc = await ws.runInproc(["list", "--intent", "greet|hello", "--json"]);
    assert.strictEqual(listIntentProc.exitCode, 0);
    assert.strictEqual(JSON.parse(listIntentProc.stdout.toString()).items.length, 1);

    const listPositionalProc = await ws.runInproc(["list", "greet", "--json"]);
    assert.strictEqual(listPositionalProc.exitCode, 0);
    assert.strictEqual(JSON.parse(listPositionalProc.stdout.toString()).items.length, 1);

    // In machine mode (--json), no fallback by default when no match: returns empty array
    const listNoMatchProc = await ws.runInproc(["list", "--intent", "nomatch", "--json"]);
    assert.strictEqual(listNoMatchProc.exitCode, 0);
    assert.strictEqual(JSON.parse(listNoMatchProc.stdout.toString()).items.length, 0);

    // Fallback only when explicitly requested via --fallback in machine mode
    const listFallbackProc = await ws.runInproc(["list", "--intent", "nomatch", "--fallback", "--json"]);
    assert.strictEqual(listFallbackProc.exitCode, 0);
    const fallbackRes = JSON.parse(listFallbackProc.stdout.toString());
    assert.strictEqual(fallbackRes.isFallback, true);
    assert.strictEqual(fallbackRes.items.length, 1);

    // No fallback when --no-fallback is specified
    const listNoFallbackProc = await ws.runInproc(["list", "--intent", "nomatch", "--no-fallback", "--json"]);
    assert.strictEqual(listNoFallbackProc.exitCode, 0);
    assert.strictEqual(JSON.parse(listNoFallbackProc.stdout.toString()).items.length, 0);

    const showProc = await ws.runInproc(["describe", "sample.greet", "--json"]);
    assert.strictEqual(showProc.exitCode, 0);
    const show = JSON.parse(showProc.stdout.toString());
    assert.strictEqual(show.id, "sample.greet");
    assert.notStrictEqual(show.inputSchema, undefined);

    const valProc = await ws.runInproc(["validate", "--json"]);
    assert.strictEqual(valProc.exitCode, 0);
    const val = JSON.parse(valProc.stdout.toString());
    assert.strictEqual(val.valid, true);

    // 4. run
    const runProc = ws.runSubprocess([
      "run", "sample.greet", "--input", '{"name": "Developer"}', "--timeout", "5s", "--json",
    ]);
    assert.strictEqual(runProc.exitCode, 0);
    const runRes = JSON.parse(runProc.stdout.toString());
    assert.strictEqual(runRes.ok, true);
    assert.strictEqual(runRes.data.message, "Hello, Developer!");

    // Local async is rejected
    const localAsyncProc = await ws.runInproc([
      "run", "sample.greet", "--input", '{"name": "Developer"}', "--async",
    ]);
    assert.strictEqual(localAsyncProc.exitCode, 1);
    assert.ok((localAsyncProc.stderr.toString()).includes("Async execution requires a long-running ActionDock server"));

    // 5. playbook list & show & validate
    const pbListProc = await ws.runInproc(["playbook", "list", "--json"]);
    assert.strictEqual(pbListProc.exitCode, 0);
    const pbList = JSON.parse(pbListProc.stdout.toString());
    assert.strictEqual(pbList.items.length, 1);

    const pbListIntent = await ws.runInproc(["playbook", "list", "greet", "--json"]);
    assert.strictEqual(pbListIntent.exitCode, 0);
    assert.strictEqual(JSON.parse(pbListIntent.stdout.toString()).items.length, 1);

    const pbListStrict = await ws.runInproc(["playbook", "list", "nomatch", "--no-fallback", "--json"]);
    assert.strictEqual(pbListStrict.exitCode, 0);
    assert.strictEqual(JSON.parse(pbListStrict.stdout.toString()).items.length, 0);

    const pbShowProc = await ws.runInproc(["playbook", "show", "greet-user", "--json"]);
    assert.strictEqual(pbShowProc.exitCode, 0);
    const pbShow = JSON.parse(pbShowProc.stdout.toString());
    assert.strictEqual(pbShow.id, "greet-user");

    const pbValProc = await ws.runInproc(["playbook", "validate", "--json"]);
    assert.strictEqual(pbValProc.exitCode, 0);
  });
});
