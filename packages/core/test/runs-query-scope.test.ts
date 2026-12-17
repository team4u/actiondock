import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { RunRecord } from "@actiondock/sdk";
import { createActionDockHost } from "../src/host";
import type { ActionDockHost } from "../src/host/types";
import { createPackageRuntime } from "../src/package";
import type { PackageRuntimeInternalOptions } from "../src/package/types";
import { handleRunsRoutes } from "../src/server/routes/runs";
import type { EffectiveServerPolicy } from "../src/server/types";
import type { ActionDockService, RunsPort } from "../src/service/types";
import { SqliteRuntimeStorage } from "../src/storage/sqlite";

const wholePackage = "pkg.whole";
const actionsPackage = "pkg.actions";
const hiddenPackage = "pkg.hidden";
const policy: EffectiveServerPolicy = {
  packageAllowlist: [wholePackage],
  actionAllowlist: [`${actionsPackage}/read`, `${actionsPackage}/audit`, `${wholePackage}/read`],
};
const referenceTime = Date.now() - 1_000_000;

function createRun(packageId: string, actionId: string, id: string, position: number): RunRecord {
  return {
    id,
    packageId,
    actionId,
    rootRunId: id,
    packageInstanceId: packageId,
    generationId: "1",
    ownerId: "test",
    status: "success",
    startedAt: new Date(referenceTime + position * 1000).toISOString(),
  };
}

async function queryPage(runs: RunsPort, query: string) {
  const req = new Request(`http://127.0.0.1/api/v2/runs?${query}`);
  const url = new URL(req.url);
  const response = await handleRunsRoutes({
    req,
    url,
    pathname: url.pathname,
    corsHeaders: {},
    projectRoot: null,
    service: { runs } as ActionDockService,
    options: {},
    activePolicy: policy,
  });
  assert.ok(response);
  assert.equal(response.status, 200, await response.clone().text());
  return await response.json() as { items: RunRecord[]; total: number };
}

describe("受限运行查询的存储筛选", () => {
  const whole = new SqliteRuntimeStorage({ packageId: wholePackage, dbPath: ":memory:" });
  const actions = new SqliteRuntimeStorage({ packageId: actionsPackage, dbPath: ":memory:" });
  const hidden = new SqliteRuntimeStorage({ packageId: hiddenPackage, dbPath: ":memory:" });
  let host: ActionDockHost;

  before(async () => {
    whole.createRun(createRun(wholePackage, "write", "whole-write", 6));
    whole.createRun(createRun(wholePackage, "read", "whole-read", 4));
    whole.createRun(createRun(wholePackage, `${hiddenPackage}/read`, "invalid-identity", 7));
    actions.createRun(createRun(actionsPackage, `${actionsPackage}/read`, "qualified-read", 4));
    actions.createRun(createRun(actionsPackage, "\tread ", "spaced-read", 2));
    actions.createRun(createRun(actionsPackage, "audit", "action-audit", 1));
    for (let i = 0; i < 120; i++) {
      actions.createRun(createRun(actionsPackage, "write", `blocked-${i}`, 10 + i));
    }
    hidden.createRun(createRun(hiddenPackage, "read", "hidden-read", 9));

    for (const [requestId, runId] of [
      ["first", "qualified-read"], ["second", "qualified-read"], ["blocked", "blocked-0"],
    ]) {
      actions.checkAndRecordIdempotency({
        requestId, runId, ownerId: "test", inputDigest: "input",
        actionRef: `${actionsPackage}/read`,
      });
    }

    const packages = [[hiddenPackage, hidden], [actionsPackage, actions], [wholePackage, whole]] as const;
    const runtimes = await Promise.all(packages.map(([id, storage]) => {
      const options: PackageRuntimeInternalOptions = {
        projectConfig: { id, name: id, version: "1.0.0", actions: {} },
        storage,
      };
      return createPackageRuntime(options);
    }));
    host = await createActionDockHost({ packages: runtimes, autoLoadCurrentProject: false, inMemory: true });
  });

  after(async () => {
    await host?.close();
    whole.close();
    actions.close();
    hidden.close();
  });

  it("将并集筛选传给存储分页和计数，保留跨包同时间记录顺序", async (t) => {
    const wholeList = t.mock.method(whole, "listRuns");
    const actionList = t.mock.method(actions, "listRuns");
    const actionCount = t.mock.method(actions, "countRuns");
    const hiddenQuery = t.mock.method(hidden, "listRunActionIds");
    const { items, total } = await queryPage(host.runs, "offset=1&limit=3&status=success");

    assert.equal(total, 5);
    assert.deepEqual(items.map((run) => run.id), ["whole-read", "qualified-read", "spaced-read"]);
    assert.equal(hiddenQuery.mock.callCount(), 0);
    assert.equal(wholeList.mock.callCount(), 1);
    assert.deepEqual(wholeList.mock.calls[0].arguments[0]?.actionIds, ["read", "write"]);
    assert.equal(actionList.mock.callCount(), 1);
    assert.equal(actionCount.mock.callCount(), 1);
    const [pageOptions] = actionList.mock.calls[0].arguments;
    const [countOptions] = actionCount.mock.calls[0].arguments;
    assert.deepEqual(pageOptions?.actionIds, ["\tread ", "audit", `${actionsPackage}/read`]);
    assert.deepEqual(countOptions?.actionIds, pageOptions?.actionIds);
    assert.equal(pageOptions?.limit, 4);
    assert.equal(countOptions?.limit, undefined);
    assert.equal(countOptions?.offset, undefined);
  });

  it("旧包运行时不参与下推计数，仍能与支持下推的包合并分页", async (t) => {
    const runtime = host.getRuntime(actionsPackage);
    assert.ok(runtime?.listRunActionIds);
    t.mock.method(runtime, "listRunActionIds", async () => undefined, {});
    const actionList = t.mock.method(actions, "listRuns");
    const actionCount = t.mock.method(actions, "countRuns");
    const wholeCount = t.mock.method(whole, "countRuns");

    const { items, total } = await queryPage(host.runs, "offset=2&limit=1");
    assert.deepEqual(items.map((run) => run.id), ["qualified-read"]);
    assert.equal(total, 5);
    assert.equal(actionList.mock.callCount(), 2);
    assert.equal(actionCount.mock.callCount(), 0);
    assert.equal(wholeCount.mock.callCount(), 1);
  });

  it("外部端口覆写列表时保留自定义约束", async () => {
    const wrapped: RunsPort = {
      ...host.runs,
      list: async () => [],
      count: async () => assert.fail("覆写列表的端口应按可见记录计算总数"),
    };
    const { items, total } = await queryPage(wrapped, "limit=1");
    assert.deepEqual(items, []);
    assert.equal(total, 0);
  });

  it("单包意图检索扫描已授权记录，越界页保留真实总数", async (t) => {
    const actionList = t.mock.method(actions, "listRuns");
    const { items, total } = await queryPage(host.runs, `packageId=${actionsPackage}&intent=read&offset=10`);
    assert.deepEqual(items, []);
    assert.equal(total, 2);
    assert.equal(actionList.mock.callCount(), 1);
    assert.deepEqual(actionList.mock.calls[0].arguments[0]?.actionIds, ["\tread ", "audit", `${actionsPackage}/read`]);
  });

  it("请求标识反查仅查询已授权动作并保留多条幂等关联的分页总数", async (t) => {
    const requestLookup = t.mock.method(actions, "listRunsByRequestIds");
    const { items, total } = await queryPage(host.runs, "requestIds=first&requestIds=second&requestIds=blocked&offset=1&limit=1");
    assert.equal(total, 2);
    assert.deepEqual(items.map((run) => run.id), ["qualified-read"]);
    assert.equal(requestLookup.mock.callCount(), 1);
    const [, filters] = requestLookup.mock.calls[0].arguments;
    assert.deepEqual(filters?.actionIds, ["\tread ", "audit", `${actionsPackage}/read`]);
  });
});

it("旧端口忽略范围条件时，逐批检查记录且仅计入已授权条目", async () => {
  const records = Array.from({ length: 102 }, (_, i) => createRun(hiddenPackage, "read", `hidden-${i}`, i));
  records.splice(98, 0, createRun(actionsPackage, "read", "allowed-first", 0));
  records.push(createRun(actionsPackage, "write", "blocked", 0));
  records.push(createRun(wholePackage, "write", "allowed-second", 0));
  const offsets: number[] = [];
  const runs: RunsPort = {
    list: async ({ offset = 0, limit = 100 } = {}) => {
      offsets.push(offset);
      return records.slice(offset, offset + limit);
    },
    count: async () => assert.fail("旧端口的计数不能用于授权分页"),
    get: async () => undefined,
    cancel: async () => assert.fail("查询不应取消任务"),
  };
  const { items, total } = await queryPage(runs, "offset=1&limit=1");
  assert.equal(total, 2);
  assert.deepEqual(items.map((run) => run.id), ["allowed-second"]);
  assert.deepEqual(offsets, [0, 100]);
});
