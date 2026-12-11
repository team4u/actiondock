import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  listLinkedPackages,
  listLinkedWorkspaces,
} from "@actiondock/core/registry";
import {
  buildUpstreamSnapshot,
  getUpstreamSnapshotPath,
  saveUpstreamSnapshot,
  upsertUpstreamServer,
} from "@actiondock/core/upstream";
import { runCommandSync } from "../../../scripts/lib/spawn-helper.mjs";
import { collectLocalUpstreamDoctorChecks } from "../src/commands/doctor";

const cliPath = resolve(import.meta.dirname, "../bin/ad.js");

function runCli(args: string[], cwd: string, customHome: string) {
  return runCommandSync([process.execPath, cliPath, ...args], {
    cwd,
    env: {
      ...process.env,
      ACTIONDOCK_HOME: customHome,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
}

describe("Wave 2B CLI: ad link --workspace & ad doctor upstream diagnostics", () => {
  let tempDir: string;
  let fakeHome: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "actiondock-cli-link-doctor-"));
    fakeHome = join(tempDir, "home");
    mkdirSync(fakeHome, { recursive: true });
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe("ad link --workspace (-w)", () => {
    it("pre-links an empty directory as a workspace and discovers packages added later", () => {
      const emptyWs = join(tempDir, "empty-workspace");
      mkdirSync(emptyWs, { recursive: true });

      // Without --workspace, linking an empty directory fails
      const failRes = runCli(["link", emptyWs], tempDir, fakeHome);
      assert.notEqual(failRes.exitCode, 0);

      // With --workspace, pre-linking succeeds with 0 packages
      const okRes = runCli(["link", "--workspace", emptyWs], tempDir, fakeHome);
      assert.equal(okRes.exitCode, 0, okRes.stderr.toString());
      const out = okRes.stdout.toString();
      assert.ok(out.includes("Linked workspace"), `unexpected stdout: ${out}`);
      assert.ok(out.includes("(0 packages)"), `unexpected stdout: ${out}`);

      const workspaces = listLinkedWorkspaces(fakeHome);
      assert.equal(workspaces.length, 1);
      assert.equal(resolve(workspaces[0].path), resolve(emptyWs));

      // Add a new package later inside the pre-linked workspace
      const addedPkg = join(emptyWs, "late-skill");
      mkdirSync(addedPkg, { recursive: true });
      writeFileSync(
        join(addedPkg, "actiondock.json"),
        JSON.stringify({
          schemaVersion: 2,
          id: "team.late-skill",
          name: "Late Skill",
          version: "0.2.0",
          actions: {},
        }),
        "utf8"
      );

      const linked = listLinkedPackages(fakeHome);
      assert.ok(linked.some((p) => p.id === "team.late-skill"));
    });

    it("supports short flag -w for pre-linking an empty workspace", () => {
      const emptyWs = join(tempDir, "short-flag-ws");
      mkdirSync(emptyWs, { recursive: true });

      const okRes = runCli(["link", "-w", emptyWs], tempDir, fakeHome);
      assert.equal(okRes.exitCode, 0, okRes.stderr.toString());
      assert.ok(okRes.stdout.toString().includes("Linked workspace"));
      assert.equal(listLinkedWorkspaces(fakeHome).length, 1);
    });
  });

  describe("ad doctor upstream diagnostics", () => {
    it("reports missing and corrupted upstream snapshots with ad upstream sync hints", async () => {
      await upsertUpstreamServer(
        "github",
        { url: "https://api.githubcopilot.com/mcp/" },
        fakeHome
      );
      await saveUpstreamSnapshot(
        buildUpstreamSnapshot({
          upstreamName: "github",
          rawTools: [{ name: "listIssues", description: "List issues" }],
        }),
        fakeHome
      );

      await upsertUpstreamServer(
        "unsynced",
        { url: "https://unsynced.example.com/mcp" },
        fakeHome
      );

      await upsertUpstreamServer(
        "broken",
        { url: "https://broken.example.com/mcp" },
        fakeHome
      );
      const brokenSnapPath = getUpstreamSnapshotPath("broken", fakeHome);
      mkdirSync(resolve(brokenSnapPath, ".."), { recursive: true });
      writeFileSync(brokenSnapPath, "{not valid json", "utf8");

      const checks = collectLocalUpstreamDoctorChecks({ customHome: fakeHome });
      const githubCheck = checks.find((c) => c.id === "upstream.snapshot.github");
      const unsyncedCheck = checks.find((c) => c.id === "upstream.snapshot.unsynced");
      const brokenCheck = checks.find((c) => c.id === "upstream.snapshot.broken");

      assert.equal(githubCheck?.status, "ok");
      assert.equal(unsyncedCheck?.status, "warn");
      assert.ok(unsyncedCheck?.fix?.includes("ad upstream sync unsynced"));
      assert.equal(brokenCheck?.status, "error");
      assert.ok(brokenCheck?.fix?.includes("ad upstream sync broken"));

      // CLI end-to-end --json check
      const cliRes = runCli(["doctor", "--json"], tempDir, fakeHome);
      assert.equal(cliRes.exitCode, 1);
      const report = JSON.parse(cliRes.stdout.toString());
      assert.equal(report.ok, false);
      assert.ok(
        report.checks.some(
          (c: any) =>
            c.id === "upstream.snapshot.unsynced" &&
            c.status === "warn" &&
            String(c.fix).includes("ad upstream sync")
        )
      );
      assert.ok(
        report.checks.some(
          (c: any) =>
            c.id === "upstream.snapshot.broken" &&
            c.status === "error" &&
            String(c.fix).includes("ad upstream sync")
        )
      );
    });

    it("scans local project actiondock.json uses for mcp.<name>/* and reports missing upstreams with ad upstream add guidance", async () => {
      await upsertUpstreamServer(
        "github",
        { url: "https://api.githubcopilot.com/mcp/" },
        fakeHome
      );
      await saveUpstreamSnapshot(
        buildUpstreamSnapshot({
          upstreamName: "github",
          rawTools: [{ name: "createPR", description: "Create PR" }],
        }),
        fakeHome
      );

      const projectDir = join(tempDir, "my-skill");
      mkdirSync(join(projectDir, "actions"), { recursive: true });
      writeFileSync(
        join(projectDir, "actions", "deploy.mjs"),
        `export default { id: "deploy", async run() { return { ok: true }; } };\n`,
        "utf8"
      );
      writeFileSync(
        join(projectDir, "actiondock.json"),
        JSON.stringify(
          {
            schemaVersion: 2,
            id: "team.my-skill",
            name: "My Skill",
            version: "1.0.0",
            actions: {
              deploy: {
                entry: "actions/deploy.mjs",
                uses: ["mcp.github/create_pr", "mcp.slack/post_message"],
              },
            },
          },
          null,
          2
        ),
        "utf8"
      );

      // Direct JSON check via CLI
      const jsonRes = runCli(["doctor", "--json"], projectDir, fakeHome);
      assert.equal(jsonRes.exitCode, 1);
      const report = JSON.parse(jsonRes.stdout.toString());
      assert.equal(report.ok, false);
      assert.equal(report.hasProject, true);

      const githubDep = report.checks.find((c: any) => c.id === "project.upstream.github");
      const slackDep = report.checks.find((c: any) => c.id === "project.upstream.slack");
      assert.equal(githubDep?.status, "ok");
      assert.equal(slackDep?.status, "error");
      assert.ok(String(slackDep?.fix).includes("ad upstream add slack"));

      // Human-readable output also displays explicit self-healing guidance
      const humanRes = runCli(["doctor"], projectDir, fakeHome);
      assert.equal(humanRes.exitCode, 1);
      const humanOut = humanRes.stdout.toString();
      assert.ok(humanOut.includes("ad upstream add slack"), `unexpected human output:\n${humanOut}`);
      assert.ok(existsSync(join(projectDir, "actiondock.json")));
    });
  });
});
