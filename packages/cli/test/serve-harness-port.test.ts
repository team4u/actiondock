import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  cleanupTempDirs,
  createTempDir,
  readListeningPort,
  startServeProcess,
  writeServePackage,
  type ServeHandle,
} from "./helpers/serve-harness";

describe("ad serve 夹具端口分配", () => {
  let tempDirs: string[];
  let tempHome: string;
  let serves: ServeHandle[];

  beforeEach(async () => {
    tempDirs = [];
    serves = [];
    tempHome = createTempDir("actiondock-serve-port-home-", tempDirs);
    const pkgDir = createTempDir("actiondock-serve-port-pkg-", tempDirs);
    await writeServePackage(pkgDir, {
      id: "test.port",
      name: "Port Package",
      actions: {
        ping: {
          description: "返回固定结果",
          run: `async run() { return { ok: true }; }`,
        },
      },
      linkToHome: tempHome,
    });
  });

  afterEach(async () => {
    for (const serve of serves) await serve.stop();
    serves = [];
    cleanupTempDirs(tempDirs);
  });

  it("未指定端口时由服务在绑定时分配，夹具从启动横幅回读实际端口", async () => {
    const serve = await startServeProcess({
      args: ["--data-dir", createTempDir("actiondock-serve-port-data-", tempDirs)],
      cwd: tempHome,
      env: { ACTIONDOCK_HOME: tempHome },
    });
    serves.push(serve);

    assert.equal(serve.port, readListeningPort(serve.stdout()));
    assert.equal(serve.url, `http://127.0.0.1:${serve.port}`);

    const res = await fetch(`${serve.url}/api/v2/health`);
    assert.equal(res.status, 200);
    await res.body?.cancel();
  });

  it("并发拉起的服务端口互不相同且各自就绪", async () => {
    const results = await Promise.allSettled(
      ["a", "b", "c"].map((suffix) =>
        startServeProcess({
          args: ["--data-dir", createTempDir(`actiondock-serve-port-data-${suffix}-`, tempDirs)],
          cwd: tempHome,
          env: { ACTIONDOCK_HOME: tempHome },
        })
      )
    );
    for (const result of results) {
      if (result.status === "fulfilled") serves.push(result.value);
    }
    const rejected = results.find((result) => result.status === "rejected");
    if (rejected) throw rejected.reason;

    assert.equal(new Set(serves.map((serve) => serve.port)).size, serves.length);
    for (const serve of serves) {
      const res = await fetch(`${serve.url}/api/v2/health`);
      assert.equal(res.status, 200, `${serve.url} 应已就绪`);
      await res.body?.cancel();
    }
  });
});
