import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStorage, resolveDatabasePath } from "../src/storage";
import { NodeSqliteDriver } from "../src/storage/sqlite-driver";
import {
  applyMcpServersImport,
  getUpstreamsConfigPath,
  isSensitiveEnvVar,
  isSensitiveHeader,
  loadUpstreamsConfig,
  parseMcpServersImport,
} from "../src/upstream";

describe("Upstream mcpServers JSON batch importer", () => {
  let fakeHome: string;

  beforeEach(() => {
    fakeHome = mkdtempSync(join(tmpdir(), "actiondock-upstream-import-"));
  });

  afterEach(() => {
    rmSync(fakeHome, { recursive: true, force: true });
  });

  it("detects sensitive headers and env vars while keeping non-sensitive fields intact", () => {
    assert.equal(isSensitiveHeader("Authorization", "Bearer abc"), true);
    assert.equal(isSensitiveHeader("X-Api-Key", "12345"), true);
    assert.equal(isSensitiveHeader("X-Custom", "ghp_1234567890"), true);
    assert.equal(isSensitiveHeader("X-Client", "actiondock"), false);

    assert.equal(isSensitiveEnvVar("GITHUB_TOKEN", "ghp_secret"), true);
    assert.equal(isSensitiveEnvVar("DATABASE_URL", "postgres://admin:secret@db.internal/app"), true);
    assert.equal(isSensitiveEnvVar("NODE_ENV", "production"), false);
    assert.equal(isSensitiveEnvVar("LOG_LEVEL", "info"), false);
  });

  it("parses mcpServers JSON, strips plaintext secrets to secretHeaders/secretEnv, and respects dryRun", async () => {
    const rawImport = JSON.stringify({
      mcpServers: {
        GitHub_Enterprise: {
          url: "https://api.githubcopilot.com/mcp/",
          headers: {
            "X-Client": "cursor",
            Authorization: "Bearer ghp_realSecretToken123",
            "X-Api-Key": "${GITHUB_API_KEY}",
          },
        },
        filesystem: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem", "/workspace"],
          env: {
            NODE_ENV: "production",
            FS_API_TOKEN: "sk-live-secret-999",
          },
        },
      },
    });

    const dryPlan = parseMcpServersImport(rawImport, { dryRun: true });
    assert.equal(dryPlan.dryRun, true);
    assert.equal(dryPlan.items.length, 2);

    const ghItem = dryPlan.items.find((i) => i.upstreamName === "github-enterprise")!;
    assert.ok(ghItem);
    assert.equal(ghItem.packageId, "mcp.github-enterprise");
    assert.equal(ghItem.transport, "http");
    assert.deepEqual((ghItem.config as any).headers, { "X-Client": "cursor" });
    assert.deepEqual((ghItem.config as any).secretHeaders, {
      Authorization: "AUTHORIZATION",
      "X-Api-Key": "X_API_KEY",
    });
    assert.equal(ghItem.secrets.length, 2);
    assert.equal(ghItem.secrets.find((s) => s.configKey === "AUTHORIZATION")?.isPlaceholder, false);
    assert.equal(ghItem.secrets.find((s) => s.configKey === "X_API_KEY")?.isPlaceholder, true);

    // Dry run must NOT touch disk or SQLite
    const dryRes = await applyMcpServersImport(dryPlan, { customHome: fakeHome });
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.appliedUpstreams.length, 0);
    assert.equal(dryRes.migratedSecretsCount, 0);
    assert.equal(existsSync(getUpstreamsConfigPath(fakeHome)), false);

    // Real import writes pure declarative upstreams.json AND encrypts secrets in package SQLite
    const realPlan = parseMcpServersImport(rawImport, { dryRun: false });
    const applyRes = await applyMcpServersImport(realPlan, { customHome: fakeHome });
    assert.equal(applyRes.dryRun, false);
    assert.deepEqual(applyRes.appliedUpstreams.sort(), ["filesystem", "github-enterprise"]);
    assert.equal(applyRes.migratedSecretsCount, 2);
    assert.equal(applyRes.skippedPlaceholderSecretsCount, 1);

    // Verify upstreams.json contains ZERO plaintext secrets
    const rawConfigText = readFileSync(getUpstreamsConfigPath(fakeHome), "utf-8");
    assert.equal(rawConfigText.includes("ghp_realSecretToken123"), false);
    assert.equal(rawConfigText.includes("sk-live-secret-999"), false);

    const loaded = loadUpstreamsConfig(fakeHome);
    assert.ok(loaded.mcpServers["github-enterprise"]);
    assert.ok(loaded.mcpServers["filesystem"]);

    // Verify encrypted storage at ~/.actiondock/data/mcp.<name>/runtime.db
    const ghDbPath = resolveDatabasePath("mcp.github-enterprise", { customHome: fakeHome });
    assert.equal(existsSync(ghDbPath), true);

    const rawDriver = new NodeSqliteDriver(ghDbPath);
    try {
      const row = rawDriver
        .prepare("SELECT value_json FROM config WHERE key = ?")
        .get<{ value_json: string }>("AUTHORIZATION");
      assert.ok(row, "Expected AUTHORIZATION row in package SQLite");
      assert.ok(row.value_json.startsWith("adenc:"), "Expected AES-256-GCM encrypted ciphertext envelope");
      assert.equal(row.value_json.includes("ghp_realSecretToken123"), false);
    } finally {
      rawDriver.close();
    }

    // Verify transparent decryption through RuntimeStorage
    const ghStorage = createStorage("mcp.github-enterprise", { customHome: fakeHome });
    try {
      assert.equal(ghStorage.getConfig("AUTHORIZATION"), "Bearer ghp_realSecretToken123");
      // Placeholder secret was NOT written as a bogus literal
      assert.equal(ghStorage.getConfig("X_API_KEY"), undefined);
    } finally {
      await ghStorage.close();
    }
  });

  it("supports VS Code 'servers' schema and skips existing upstreams unless overwrite is true", () => {
    const vscodeConfig = {
      servers: {
        docs: {
          url: "https://docs.example.com/mcp",
        },
      },
    };

    const planSkip = parseMcpServersImport(vscodeConfig, {
      existingUpstreams: ["docs"],
      overwrite: false,
    });
    assert.equal(planSkip.items[0].action, "skip");
    assert.equal(planSkip.skipped.length, 1);

    const planUpdate = parseMcpServersImport(vscodeConfig, {
      existingUpstreams: ["docs"],
      overwrite: true,
    });
    assert.equal(planUpdate.items[0].action, "update");
    assert.equal(planUpdate.skipped.length, 0);
  });
});
