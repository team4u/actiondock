import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ActionDockError, renderExecutionFailure, resolveExecutionHint } from "@actiondock/core";

/**
 * 共享调用与持久宿主要求相关的自愈指引：
 * - 宿主因 `required` 拒绝执行（details 标注 capability: sharedExecution）时给出共享执行入口与子调用修复方式；
 * - 协议不支持、包身份冲突、包版本冲突与目标忙分别给出排查入口，且不覆盖错误自带的更具体 hint；
 * - 指引只引用命令与标识，不拼入令牌等凭据。
 */
describe("共享调用与持久宿主要求的自愈指引", () => {
  const sharedRequirement = new ActionDockError(
    "CAPABILITY_UNAVAILABLE",
    "This host cannot run 'browser/open' because it requires shared execution",
    { capability: "sharedExecution", phase: "execution", packageId: "browser", actionId: "open" }
  );

  it("宿主因 required 拒绝执行时指引说明失败原因、目标与三种修复方式", () => {
    const hint = resolveExecutionHint("browser/open", sharedRequirement)!;
    assert.ok(hint.includes("'browser/open' requires a host with shared execution capability"));
    assert.ok(hint.includes("ad run browser/open --shared"));
    assert.ok(hint.includes("ad link <path>"));
    assert.ok(
      hint.includes("declare that calling action as 'required' or bind the dependency to an explicit remote profile")
    );
    assert.ok(hint.includes("do not re-run it blindly"));
  });

  it("其他 CAPABILITY_UNAVAILABLE 不附带共享执行指引，错误自带的 hint 始终优先", () => {
    const unrelated = new ActionDockError("CAPABILITY_UNAVAILABLE", "listStateEntries is not supported");
    assert.strictEqual(resolveExecutionHint("pkg/query", unrelated), undefined);

    const ownHint = new ActionDockError(
      "CAPABILITY_UNAVAILABLE",
      "Rejected",
      { capability: "sharedExecution" },
      undefined,
      "Export a source skill instead"
    );
    assert.strictEqual(resolveExecutionHint("pkg/open", ownHint), "Export a source skill instead");

    const detailsHint = new ActionDockError("CAPABILITY_UNAVAILABLE", "Rejected", {
      capability: "sharedExecution",
      hint: "From details",
    });
    assert.strictEqual(resolveExecutionHint("pkg/open", detailsHint), "From details");
  });

  it("协议不支持、包身份冲突、包版本冲突与目标忙分别给出排查入口且不覆盖自带 hint", () => {
    const protocol = resolveExecutionHint("pkg/a", { code: "PROTOCOL_UNSUPPORTED" })!;
    assert.ok(protocol.includes("does not support the shared execution protocol"));
    assert.ok(protocol.includes("ad serve status") && protocol.includes("ad profile test <profile>"));

    const identity = resolveExecutionHint("pkg/a", { code: "PACKAGE_ID_CONFLICT" })!;
    assert.ok(identity.includes("ad doctor") && identity.includes("ad unlink <path>'") && identity.includes("ad link <path>'"));

    const version = resolveExecutionHint("pkg/a", { code: "ACTION_PACKAGE_VERSION_CONFLICT" })!;
    assert.ok(version.includes("Bump the package version") && version.includes("ad serve reload --package <package-id>"));

    const busy = resolveExecutionHint("pkg/a", { code: "STORAGE_BUSY" })!;
    assert.ok(busy.includes("ad serve status") && busy.includes("do not replay side-effecting calls"));

    assert.strictEqual(resolveExecutionHint("pkg/a", { code: "STORAGE_BUSY", hint: "Wait for the restart" }), "Wait for the restart");
    assert.strictEqual(resolveExecutionHint("pkg/a", { code: "PROTOCOL_UNSUPPORTED", details: { hint: "Upgrade first" } }), "Upgrade first");
  });

  it("SERVICE_CLOSED 保留抛出方更具体的排空指引", () => {
    assert.strictEqual(
      resolveExecutionHint("pkg/a", { code: "SERVICE_CLOSED", hint: "Check 'ad serve ps'; in-flight requests are not replayed" }),
      "Check 'ad serve ps'; in-flight requests are not replayed"
    );
    assert.ok(resolveExecutionHint("pkg/a", { code: "SERVICE_CLOSED" })!.includes("ad serve status"));
  });

  it("共享调用指引只引用命令与标识，不拼入令牌", () => {
    const hints = [
      resolveExecutionHint("browser/open", sharedRequirement),
      resolveExecutionHint("pkg/a", { code: "PROTOCOL_UNSUPPORTED" }),
      resolveExecutionHint("pkg/a", { code: "PACKAGE_ID_CONFLICT" }),
      resolveExecutionHint("pkg/a", { code: "ACTION_PACKAGE_VERSION_CONFLICT" }),
      resolveExecutionHint("pkg/a", { code: "STORAGE_BUSY" }),
    ];
    for (const hint of hints) {
      assert.ok(hint && hint.startsWith("Tip: "));
      assert.strictEqual(/token/i.test(hint), false);
    }
  });

  it("失败终态渲染按固定三段输出并附带共享执行指引", () => {
    const lines: string[] = [];
    renderExecutionFailure(
      "browser/open",
      {
        ok: false,
        error: {
          code: "CAPABILITY_UNAVAILABLE",
          message: "This host cannot run 'browser/open'",
          details: { capability: "sharedExecution", packageId: "browser", actionId: "open" },
        },
      },
      (message) => lines.push(message)
    );
    assert.strictEqual(lines[0], "Error [CAPABILITY_UNAVAILABLE]: This host cannot run 'browser/open'");
    assert.strictEqual(lines[1], JSON.stringify({ capability: "sharedExecution", packageId: "browser", actionId: "open" }, null, 2));
    assert.strictEqual(lines[2], resolveExecutionHint("browser/open", sharedRequirement));
    assert.ok(lines[2].includes("ad run browser/open --shared"));
  });
});
