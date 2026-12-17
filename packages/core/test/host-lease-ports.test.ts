import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { MemoryProcessDriver } from "../src/process/driver";
import { ProcessManager } from "../src/process/process-manager";
import { SessionLeaseRegistry } from "../src/process/session-leases";
import type { PackagesReloaderLeasePort } from "../src/host/packages-reloader";
import type { HostSessionLeasePort } from "../src/host/types";

/**
 * 宿主侧两个租约端口与真实租约表的结构兼容性：
 * 换代器只依赖计数、封禁与撤销；会话早拒绝只依赖无副作用读取。
 */
const asReloaderPort = (registry: SessionLeaseRegistry): PackagesReloaderLeasePort => registry;
const asHostPort = (registry: SessionLeaseRegistry): HostSessionLeasePort => registry;

describe("宿主租约端口与 SessionLeaseRegistry 的结构兼容", () => {
  const registries: SessionLeaseRegistry[] = [];
  const managers: ProcessManager[] = [];

  async function boot(): Promise<SessionLeaseRegistry> {
    const manager = new ProcessManager({ driver: new MemoryProcessDriver() });
    const registry = new SessionLeaseRegistry({ processManager: manager });
    managers.push(manager);
    registries.push(registry);
    return registry;
  }

  afterEach(async () => {
    while (registries.length > 0) await registries.pop()!.close();
    while (managers.length > 0) await managers.pop()!.shutdown();
  });

  it("换代器端口读取空计数、对未知代次封禁与解除无副作用、撤销返回空结果", async () => {
    const port = asReloaderPort(await boot());
    assert.deepEqual(port.summary().packages, []);
    const target = { packageInstanceId: "pkg.demo", generationId: "gen-x" };
    port.suspendAcquisition(target, "package-update");
    const registry = port as SessionLeaseRegistry;
    assert.equal(registry.isAcquisitionSuspended(target), true);
    assert.equal(registry.resumeAcquisition(target), true, "解除已存在的封禁");
    assert.equal(registry.resumeAcquisition(target), false, "重复解除无副作用");
    assert.deepEqual(await port.revoke({ packageInstanceId: "pkg.demo", generationId: "gen-x" }, "revoked"), []);
  });

  it("会话早拒绝端口对未知租约返回 undefined", async () => {
    const port = asHostPort(await boot());
    assert.equal(port.get("lease-missing"), undefined);
  });
});
