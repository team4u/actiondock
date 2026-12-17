import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ActionDockError, renderExecutionFailure, resolveExecutionHint } from "@actiondock/core";

/**
 * 共享调用与持久宿主要求相关的自愈指引：
 * - 宿主因 `required` 拒绝执行（details 标注 capability: sharedExecution）时给出共享执行入口与子调用修复方式；
 * - 协议不支持、包身份冲突、包版本冲突与目标忙只在共享控制阶段（details.phase = control）补全排查入口，
 *   且不覆盖错误自带的更具体 hint；同一错误码的旧服务错误保持原有显示；
 * - SERVICE_CLOSED 只在共享控制阶段（details.phase = control）保留抛出方的结构化提示，旧服务错误维持固定提示；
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

  it("共享控制阶段的协议不支持、包身份冲突、包版本冲突与目标忙分别给出排查入口且不覆盖自带 hint", () => {
    const control = { phase: "control" };
    const protocol = resolveExecutionHint("pkg/a", { code: "PROTOCOL_UNSUPPORTED", details: { ...control, reason: "capability_missing" } })!;
    assert.ok(protocol.includes("does not support the shared execution protocol"));
    assert.ok(protocol.includes("ad serve status") && protocol.includes("ad profile test <profile>"));

    const identity = resolveExecutionHint("pkg/a", { code: "PACKAGE_ID_CONFLICT", details: control })!;
    assert.ok(identity.includes("ad doctor") && identity.includes("ad unlink <path>'") && identity.includes("ad link <path>'"));

    const version = resolveExecutionHint("pkg/a", { code: "ACTION_PACKAGE_VERSION_CONFLICT", details: control })!;
    assert.ok(version.includes("Bump the package version") && version.includes("ad serve reload --package <package-id>"));

    const busy = resolveExecutionHint("pkg/a", { code: "STORAGE_BUSY", details: control })!;
    assert.ok(busy.includes("ad serve status") && busy.includes("do not replay side-effecting calls"));

    assert.strictEqual(resolveExecutionHint("pkg/a", { code: "STORAGE_BUSY", details: control, hint: "Wait for the restart" }), "Wait for the restart");
    assert.strictEqual(resolveExecutionHint("pkg/a", { code: "PROTOCOL_UNSUPPORTED", details: { ...control, hint: "Upgrade first" } }), "Upgrade first");
  });

  it("同一错误码的旧服务错误保持原有显示：无控制阶段标记时不补全指引，自带 hint 照旧透出", () => {
    for (const code of ["PROTOCOL_UNSUPPORTED", "PACKAGE_ID_CONFLICT", "ACTION_PACKAGE_VERSION_CONFLICT", "STORAGE_BUSY"]) {
      assert.strictEqual(resolveExecutionHint("pkg/a", { code }), undefined, code);
      assert.strictEqual(resolveExecutionHint("pkg/a", { code, details: { phase: "load" } }), undefined, code);
      assert.strictEqual(resolveExecutionHint("pkg/a", { code, hint: "Legacy hint" }), "Legacy hint", code);
    }
  });

  it("SERVICE_CLOSED 只在共享控制阶段保留抛出方的结构化提示，旧服务错误维持固定提示", () => {
    // 实例已被替换：任务未提交，服务端附带的结构化提示不得被通用提示覆盖
    const replaced = resolveExecutionHint("pkg/a", {
      code: "SERVICE_CLOSED",
      details: { phase: "control", instanceId: "inst-new", requestedInstanceId: "inst-old", packageId: "pkg" },
      hint: "The task was not submitted. Check 'ad serve ps' and retry against the current instance; do not replay writes blindly.",
    });
    assert.strictEqual(
      replaced,
      "The task was not submitted. Check 'ad serve ps' and retry against the current instance; do not replay writes blindly."
    );
    // 控制阶段但没有自带提示时回落到通用提示
    const draining = resolveExecutionHint("pkg/a", {
      code: "SERVICE_CLOSED",
      details: { phase: "control", reason: "draining" },
    })!;
    assert.ok(draining.includes("ad serve status"));
    // 旧服务错误（宿主关闭、排空）即便带有 hint 也保持原有固定提示，不改变显示优先级
    const legacy = resolveExecutionHint("pkg/a", { code: "SERVICE_CLOSED", hint: "Legacy hint" })!;
    assert.strictEqual(
      legacy,
      "Tip: Check the local instance with 'ad serve status' or the remote target with 'ad profile test'."
    );
  });

  it("共享调用指引只引用命令与标识，不拼入令牌", () => {
    const control = { phase: "control" };
    const hints = [
      resolveExecutionHint("browser/open", sharedRequirement),
      resolveExecutionHint("pkg/a", { code: "PROTOCOL_UNSUPPORTED", details: control }),
      resolveExecutionHint("pkg/a", { code: "PACKAGE_ID_CONFLICT", details: control }),
      resolveExecutionHint("pkg/a", { code: "ACTION_PACKAGE_VERSION_CONFLICT", details: control }),
      resolveExecutionHint("pkg/a", { code: "STORAGE_BUSY", details: control }),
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
