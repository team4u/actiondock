import {
  ProcessManager,
  SessionLeaseRegistry,
  type LeaseCallOptions,
  type LeaseOperation,
  type LeaseUseHandle,
  type ProcessOwner,
} from "@actiondock/core/package";
import type { LaunchSpec, Limits, ProcessStartResult } from "@actiondock/sdk";
import { FakeClock } from "./clock";
import { FakeProcessDriver } from "./process-driver";

export { FakeClock, FakeProcessDriver };

/**
 * 租约测试台选项。
 */
export interface LeaseTestHarnessOptions {
  /** 可控时钟，缺省新建 */
  clock?: FakeClock;
  /** 模拟进程驱动，缺省新建 */
  driver?: FakeProcessDriver;
  /** 进程管理器默认限额覆盖（如缩短空闲与寿命） */
  defaultLimits?: Partial<Limits>;
  /** 租约表选项覆盖（如等待上限、配额、变更回调） */
  registry?: Partial<Omit<ConstructorParameters<typeof SessionLeaseRegistry>[0], "processManager" | "clock">>;
}

/**
 * 租约测试台：可控时钟、模拟驱动、进程管理器与租约表的最小装配。
 * 供核心与各包测试以确定性方式验证期限、持有、清理与撤销行为。
 */
export interface LeaseTestHarness {
  readonly clock: FakeClock;
  readonly driver: FakeProcessDriver;
  readonly processManager: ProcessManager;
  readonly registry: SessionLeaseRegistry;
  /**
   * 以指定所有者经运行级上下文派生进程，等价于动作内 ctx.process.start。
   */
  startProcess(
    owner: ProcessOwner,
    runId: string,
    spec?: LaunchSpec,
    limits?: Partial<Limits>
  ): Promise<ProcessStartResult>;
  /**
   * 构造宿主验明的调用身份。
   */
  identity(
    owner: ProcessOwner,
    runId: string,
    operation: LeaseOperation,
    use?: LeaseUseHandle
  ): LeaseCallOptions;
  /** 关闭租约表并停止全部受管进程 */
  close(): Promise<void>;
}

const DEFAULT_SPEC: LaunchSpec = {
  executable: "fake-browser",
  args: ["--headless"],
  io: { mode: "pipe" },
};

let requestCounter = 0;

/**
 * 创建租约测试台。
 * 时钟同时作为时间源与可取消调度器注入租约表，推进时钟即可确定性地触发到期清理与等待上限。
 */
export function createLeaseTestHarness(options: LeaseTestHarnessOptions = {}): LeaseTestHarness {
  const clock = options.clock ?? new FakeClock();
  const driver = options.driver ?? new FakeProcessDriver();
  const processManager = new ProcessManager({ driver, defaultLimits: options.defaultLimits });
  const registry = new SessionLeaseRegistry({
    processManager,
    clock,
    scheduler: clock,
    ...options.registry,
  });

  return {
    clock,
    driver,
    processManager,
    registry,
    async startProcess(owner, runId, spec = DEFAULT_SPEC, limits) {
      return processManager.forOwner(owner, runId).start({
        requestId: `start-${++requestCounter}`,
        spec,
        ...(limits ? { limits } : {}),
      });
    },
    identity(owner, runId, operation, use) {
      return {
        owner,
        viewName: "default",
        runId,
        operation,
        ...(use ? { use } : {}),
      };
    },
    async close() {
      await registry.close();
      await processManager.shutdown();
    },
  };
}
