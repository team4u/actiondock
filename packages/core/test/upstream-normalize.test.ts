import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ActionDockError,
  INVALID_ACTION_ID,
  SERVICE_RESULT_UNKNOWN,
  UPSTREAM_NOT_FOUND,
  UPSTREAM_SNAPSHOT_MISSING,
  UPSTREAM_TOOL_CONFLICT,
  UPSTREAM_TOOL_ERROR,
  UPSTREAM_UNAVAILABLE,
  resolveExecutionHint,
} from "../src/errors";
import {
  UPSTREAM_MCP_ANNOTATION_KEY,
  getOriginalUpstreamToolName,
  matchesUpstreamToolFilter,
  normalizeUpstreamToolName,
  normalizeUpstreamTools,
} from "../src/upstream";

describe("Upstream tool normalization & error guidance", () => {
  describe("normalizeUpstreamToolName", () => {
    it("splits camelCase and consecutive uppercase acronyms deterministically", () => {
      assert.equal(normalizeUpstreamToolName("getHTMLContent"), "get_html_content");
      assert.equal(normalizeUpstreamToolName("createPR"), "create_pr");
      assert.equal(normalizeUpstreamToolName("createIssue"), "create_issue");
      assert.equal(normalizeUpstreamToolName("XMLHttpRequest"), "xml_http_request");
      assert.equal(normalizeUpstreamToolName("HTTPSConnection"), "https_connection");
      assert.equal(normalizeUpstreamToolName("getURL2JSON"), "get_url2_json");
    });

    it("replaces dots and unsupported chars with underscores, collapses underscores, and trims edges", () => {
      assert.equal(normalizeUpstreamToolName("v2.listFiles"), "v2_list_files");
      assert.equal(normalizeUpstreamToolName("api.v2.getHTTPResponse"), "api_v2_get_http_response");
      assert.equal(normalizeUpstreamToolName("list-pull-requests"), "list-pull-requests");
      assert.equal(normalizeUpstreamToolName("__private..Tool!!__"), "private_tool");
      assert.equal(normalizeUpstreamToolName("---foo/bar:baz---"), "foo_bar_baz");
      assert.equal(normalizeUpstreamToolName("123Tool"), "123_tool");
    });

    it("rejects empty or unnormalizable tool names with INVALID_ACTION_ID", () => {
      assert.throws(
        () => normalizeUpstreamToolName(""),
        (err: unknown) => err instanceof ActionDockError && err.code === INVALID_ACTION_ID
      );
      assert.throws(
        () => normalizeUpstreamToolName("___!!!---"),
        (err: unknown) => err instanceof ActionDockError && err.code === INVALID_ACTION_ID
      );
    });
  });

  describe("normalizeUpstreamTools", () => {
    it("preserves originalToolName in annotations['actiondock.mcp'] and sorts deterministically", () => {
      const normalized = normalizeUpstreamTools("github", [
        {
          name: "v2.listFiles",
          title: "List Files",
          description: "Lists repository files",
          inputSchema: { type: "object", properties: { path: { type: "string" } } },
          annotations: { readOnlyHint: true },
        },
        {
          name: "createPR",
          description: "Creates a pull request",
        },
      ]);

      assert.deepEqual(
        normalized.map((t) => t.actionId),
        ["create_pr", "v2_list_files"]
      );

      const listFiles = normalized[1];
      assert.equal(listFiles.originalToolName, "v2.listFiles");
      assert.equal(getOriginalUpstreamToolName(listFiles.annotations), "v2.listFiles");
      assert.deepEqual(listFiles.annotations[UPSTREAM_MCP_ANNOTATION_KEY], {
        upstreamName: "github",
        packageId: "mcp.github",
        originalToolName: "v2.listFiles",
        title: "List Files",
      });
      assert.equal(listFiles.annotations.readOnlyHint, true);
    });

    it("throws UPSTREAM_TOOL_CONFLICT when two tools collide after normalization within the same upstream", () => {
      assert.throws(
        () =>
          normalizeUpstreamTools("github", [
            { name: "createPR" },
            { name: "create_pr" },
          ]),
        (err: unknown) => {
          assert.ok(err instanceof ActionDockError);
          assert.equal(err.code, UPSTREAM_TOOL_CONFLICT);
          assert.equal((err.details as any).actionId, "create_pr");
          assert.deepEqual((err.details as any).conflictingTools, ["createPR", "create_pr"]);
          return true;
        }
      );
    });

    it("allows resolving collisions via toolFilter deny rules", () => {
      const normalized = normalizeUpstreamTools(
        "github",
        [{ name: "createPR" }, { name: "create_pr" }, { name: "deleteRepo" }],
        {
          toolFilter: {
            deny: ["create_pr", "delete_*"],
          },
        }
      );
      // Note: deny "create_pr" matches normalized actionId of both createPR and create_pr;
      // denying by raw original name "create_pr" vs keeping another tool:
      assert.equal(normalized.length, 0);

      const kept = normalizeUpstreamTools(
        "github",
        [{ name: "v1.getData" }, { name: "v1_getData" }],
        {
          toolFilter: {
            deny: ["v1.getData"],
          },
        }
      );
      assert.equal(kept.length, 1);
      assert.equal(kept[0].originalToolName, "v1_getData");
      assert.equal(kept[0].actionId, "v1_get_data");
    });

    it("applies allow and deny toolFilter precedence properly", () => {
      assert.equal(
        matchesUpstreamToolFilter(
          { actionId: "get_html_content", originalToolName: "getHTMLContent" },
          { allow: ["get_*"], deny: ["get_html_*"] }
        ),
        false
      );
      assert.equal(
        matchesUpstreamToolFilter(
          { actionId: "get_html_content", originalToolName: "getHTMLContent" },
          { allow: ["getHTML*"] }
        ),
        true
      );
      assert.equal(
        matchesUpstreamToolFilter(
          { actionId: "create_pr", originalToolName: "createPR" },
          { allow: ["get_*"] }
        ),
        false
      );
    });
  });

  describe("Upstream error codes & self-healing guidance", () => {
    it("provides actionable guidance for every upstream error code and SERVICE_RESULT_UNKNOWN", () => {
      const codes = [
        UPSTREAM_NOT_FOUND,
        UPSTREAM_SNAPSHOT_MISSING,
        UPSTREAM_TOOL_CONFLICT,
        UPSTREAM_UNAVAILABLE,
        UPSTREAM_TOOL_ERROR,
        SERVICE_RESULT_UNKNOWN,
      ];

      for (const code of codes) {
        const hint = resolveExecutionHint("mcp.github/create_pr", { code });
        assert.ok(hint && hint.startsWith("Tip:"), `Expected guidance tip for ${code}, got ${hint}`);
      }

      assert.ok(
        resolveExecutionHint("mcp.github/create_pr", { code: UPSTREAM_NOT_FOUND })!.includes(
          "ad upstream add"
        )
      );
      assert.ok(
        resolveExecutionHint("mcp.github/create_pr", { code: UPSTREAM_SNAPSHOT_MISSING })!.includes(
          "ad upstream sync"
        )
      );
      assert.ok(
        resolveExecutionHint("mcp.github/create_pr", { code: SERVICE_RESULT_UNKNOWN })!.includes(
          "never auto-retry"
        )
      );
    });
  });
});
