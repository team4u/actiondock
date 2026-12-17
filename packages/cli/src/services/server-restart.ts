import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { ActionDockError, CAPABILITY_UNAVAILABLE, SERVER_ERROR, STORAGE_BUSY } from "@actiondock/core";
import {
  acquireServerStartupLock,
  checkServerLiveness,
  parseSemVer,
  readServerRecord,
  type ServerRegistryRecord,
  type ServerRestartPlan,
  type ServerRestartRequest,
} from "@actiondock/core/server";
import { SERVICE_CLOSED, SERVICE_RESULT_UNKNOWN } from "@actiondock/core/upstream";
import { CLI_VERSION } from "../commands/index";
import { isObject, requestServerControl } from "./server-control";

const RESTART_ENV = "ACTIONDOCK_RESTART_HANDOFF";

type RestartHandoff = { instanceId: string; port: number; version: string };

/** Consume the process handoff before serving traffic or opening persistent storage. */
export function takeRestartHandoff(): RestartHandoff | undefined {
  const raw = process.env[RESTART_ENV];
  delete process.env[RESTART_ENV];
  if (raw === undefined) return;
  let handoff: RestartHandoff;
  try {
    handoff = JSON.parse(raw);
  } catch {
    throw new ActionDockError(SERVER_ERROR, "Invalid server restart handoff");
  }
  if (!handoff || typeof handoff.instanceId !== "string" || !/^[a-f0-9-]{36}$/.test(handoff.instanceId) ||
      !Number.isInteger(handoff.port) || handoff.port < 1 || handoff.port > 65535 || handoff.version !== CLI_VERSION) {
    throw new ActionDockError(SERVER_ERROR, "Invalid server restart handoff or unexpected installed CLI version");
  }
  return handoff;
}
const RESTART_STARTUP_TIMEOUT_MS = 30_000;
const runFile = promisify(execFile);

/** Use the installation that owns the running CLI. A control request supplies no executable path. */
export function resolveCliEntrypoint(): string {
  for (const relative of ["../../bin/ad.js", "../index.js", "../index.ts"]) {
    const path = resolve(import.meta.dirname, relative);
    if (existsSync(path)) return path;
  }
  throw new ActionDockError(CAPABILITY_UNAVAILABLE, "Cannot locate the installed ActionDock CLI entrypoint");
}

export function isNewerStableVersion(candidate: string, current: unknown): boolean {
  const next = parseSemVer(candidate);
  const running = typeof current === "string" ? parseSemVer(current) : null;
  return Boolean(next && running && !next.prerelease && !running.prerelease && next.major === running.major &&
    (next.minor > running.minor || (next.minor === running.minor && next.patch > running.patch)));
}

export async function requestRestart(
  record: ServerRegistryRecord, automatic: boolean, signal?: AbortSignal
): Promise<{ instanceId: string; deferred: boolean }> {
  const result = await requestServerControl(record, "restart", {
    instanceId: record.instanceId, expectedVersion: CLI_VERSION, automatic,
  }, signal);
  if (typeof result.instanceId !== "string" || !result.instanceId || result.instanceId === record.instanceId ||
      typeof result.deferred !== "boolean") {
    throw new ActionDockError(SERVICE_RESULT_UNKNOWN, `Invalid restart acknowledgement for '${record.name}'`);
  }
  return { instanceId: result.instanceId, deferred: result.deferred };
}

export async function waitForReplacement(
  name: string,
  instanceId: string,
  customHome: string | undefined,
  signal: AbortSignal,
  child?: ChildProcess,
  expectedVersion = CLI_VERSION,
): Promise<ServerRegistryRecord> {
  while (true) {
    signal.throwIfAborted();
    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      throw new ActionDockError(SERVER_ERROR, `Replacement exited before becoming ready. Run 'ad serve logs ${name}'.`);
    }
    const record = await readServerRecord(name, { customHome });
    if (record?.instanceId === instanceId) {
      const live = await checkServerLiveness(record);
      if (live.alive && live.health.version === expectedVersion) {
        const headers = record.token ? { Authorization: `Bearer ${record.token}` } : undefined;
        const ready = await fetch(`${record.url}/ready`, {
          headers, redirect: "manual", signal: AbortSignal.any([signal, AbortSignal.timeout(1_500)]),
        }).catch(() => undefined);
        if (ready) {
          await ready.body?.cancel();
          if (ready.ok) return record;
        }
      }
    }
    await delay(100, undefined, { signal });
  }
}

export interface SharedServerAlignmentOptions {
  record: ServerRegistryRecord;
  health: Record<string, unknown>;
  customHome?: string;
  signal?: AbortSignal;
  /** 等待替换实例就绪的截止时间（epoch 毫秒）；缺省 35 秒 */
  deadline?: number;
  onNotice?: (message: string) => void;
}

/**
 * 新版本 CLI 对自动拉起的同主版本旧稳定版申请对齐，返回已就绪的替换实例记录；
 * 无需对齐、手动实例、跨主版本、预发布版、延期切换或旧协议时返回 undefined，继续使用原实例。
 * 不得在持有启动锁时调用：旧实例切换时需要获取同一把锁。
 */
export async function alignSharedServer(options: SharedServerAlignmentOptions): Promise<ServerRegistryRecord | undefined> {
  const { record, health, customHome } = options;
  const runningVersion = typeof health.version === "string" ? health.version : undefined;
  if (!runningVersion || !isNewerStableVersion(CLI_VERSION, runningVersion)) return;
  const restart = health.restart;
  if (!isObject(restart)) {
    options.onNotice?.(`Shared server ${runningVersion} needs a one-time stop to switch to ${CLI_VERSION}.`);
    return;
  }
  if (restart.automatic !== true) return;
  let plan: Awaited<ReturnType<typeof requestRestart>>;
  try {
    plan = await requestRestart(record, true, options.signal);
  } catch (err) {
    if ((err as { code?: string })?.code !== CAPABILITY_UNAVAILABLE) throw err;
    options.onNotice?.(`Shared server ${runningVersion} could not switch to ${CLI_VERSION}: ${String(err)}`);
    return;
  }
  if (plan.deferred) {
    options.onNotice?.(`Shared server will switch to ${CLI_VERSION} after active runs finish.`);
    return;
  }
  const budgetMs = options.deadline === undefined
    ? RESTART_STARTUP_TIMEOUT_MS + 5_000
    : Math.max(0, options.deadline - Date.now());
  const timeout = AbortSignal.timeout(budgetMs);
  try {
    return await waitForReplacement(record.name, plan.instanceId, customHome,
      options.signal ? AbortSignal.any([options.signal, timeout]) : timeout, undefined, CLI_VERSION);
  } catch {
    options.signal?.throwIfAborted();
    throw new ActionDockError(SERVICE_RESULT_UNKNOWN, `Could not confirm the shared server switch to ${CLI_VERSION}. Run 'ad serve ps'.`, undefined, undefined,
      `Check 'ad serve logs ${record.name}' for the startup result.`);
  }
}

/** 仍被会话租约持有的包：有效与清理中的租约都阻止服务切换。 */
export interface RestartLeaseBlock {
  packageId: string;
  active: number;
  closing: number;
}

interface RestartOwner {
  name: string;
  customHome?: string;
  auto: boolean;
  activeRuns(): number;
  /** 当前被租约持有的包计数；缺省视为无租约（未接线租约表的实例） */
  leaseBlocks?(): RestartLeaseBlock[];
  isStopping(): boolean;
  shutdown(): Promise<boolean>;
  launchArgs(): string[];
  launchEnv: NodeJS.ProcessEnv;
  port(): number;
  log(message: string): void | Promise<void>;
  complete(ok: boolean): Promise<void>;
}

type PendingRestart = ServerRestartPlan & Pick<ServerRestartRequest, "automatic" | "expectedVersion"> & {
  currentInstanceId: string;
  activated: boolean;
};

/** Owns one restart plan per instance. The old process releases its resources before launching the new CLI. */
export function createServerRestarter(owner: RestartOwner) {
  const cwd = process.cwd();
  let pending: PendingRestart | undefined;
  let preparation: { request: ServerRestartRequest; result: Promise<ServerRestartPlan> } | undefined;
  let switching = false;

  /** 在途运行、准备中的任务与仍被租约持有的包都视为未结算。 */
  const busy = (): boolean => owner.activeRuns() > 0 || (owner.leaseBlocks?.().length ?? 0) > 0;

  /** 手动重启遇有效租约直接拒绝并列出受影响包，提示先关闭会话；自动升级只延期不拒绝。 */
  const assertNoLeasesForManualRestart = (): void => {
    const blocks = owner.leaseBlocks?.() ?? [];
    if (blocks.length === 0) return;
    const summary = blocks.map((b) => `${b.packageId}: ${b.active} active, ${b.closing} closing`).join("; ");
    throw new ActionDockError(
      STORAGE_BUSY,
      `Cannot restart '${owner.name}' while sessions hold leases (${summary}); close the sessions first`,
      { affectedPackages: blocks.map((b) => ({ packageId: b.packageId, active: b.active, closing: b.closing })) },
      undefined,
      "Run each session's close action (or wait for the leases to expire) and retry 'ad serve restart'. Persistent sessions are not recovered across restarts."
    );
  };

  async function checkInstalledVersion(entry: string, expectedVersion: string): Promise<void> {
    const { stdout } = await runFile(process.execPath, [...process.execArgv, entry, "--version"], {
      cwd, env: owner.launchEnv, timeout: 5_000, maxBuffer: 8192, windowsHide: true,
    }).catch(() => { throw new ActionDockError(CAPABILITY_UNAVAILABLE, "The installed CLI did not pass its version check"); });
    if (stdout.trim() !== expectedVersion) {
      throw new ActionDockError(CAPABILITY_UNAVAILABLE, "The server's installation does not contain the requested CLI version");
    }
  }

  async function perform(): Promise<void> {
    const plan = pending;
    if (!plan?.activated || switching || owner.isStopping() || (plan.automatic && busy())) return;
    switching = true;
    let lock: Awaited<ReturnType<typeof acquireServerStartupLock>> | undefined;
    let child: ChildProcess | undefined;
    let stopped = false;
    let success = false;
    const log = async (message: string) => {
      try {
        await owner.log(message);
      } catch (err) {
        console.warn(`${message}. Could not write server log: ${String(err)}`);
      }
    };
    try {
      lock = await acquireServerStartupLock(owner.name, { customHome: owner.customHome });
      const record = await readServerRecord(owner.name, { customHome: owner.customHome });
      if (record?.instanceId !== plan.currentInstanceId) {
        throw new ActionDockError(STORAGE_BUSY, "The registered server instance changed before restart");
      }
      if (owner.isStopping() || (plan.automatic && busy())) return;
      const entry = resolveCliEntrypoint();
      if (plan.deferred) await checkInstalledVersion(entry, plan.expectedVersion);
      if (owner.isStopping() || (plan.automatic && busy())) return;
      // 显式重启在停机前的同步段再查一次租约，封住 prepare 通过后到排空前的一拍窗口
      if (!plan.automatic) assertNoLeasesForManualRestart();
      const argv = owner.launchArgs();
      const handoff: RestartHandoff = { instanceId: plan.instanceId, port: owner.port(), version: plan.expectedVersion };
      const env = { ...owner.launchEnv, [RESTART_ENV]: JSON.stringify(handoff) };
      stopped = true;
      if (!await owner.shutdown()) throw new ActionDockError(SERVER_ERROR, "Old server failed to release its resources");
      child = spawn(process.execPath, [...process.execArgv, entry, ...argv], {
        cwd, env, detached: true, stdio: "ignore", windowsHide: true,
      });
      const launched = child;
      const controller = new AbortController();
      launched.once("error", (err) => controller.abort(err));
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(RESTART_STARTUP_TIMEOUT_MS)]);
      await waitForReplacement(owner.name, plan.instanceId, owner.customHome, signal, launched, plan.expectedVersion);
      launched.unref();
      success = true;
    } catch (err) {
      pending = undefined;
      if (child && child.exitCode === null && child.signalCode === null) child.kill();
      // 停机前才发现租约：切换安全取消，未停止任何进程，精确记录原因
      const cancelledBeforeShutdown = !stopped && err instanceof ActionDockError && err.code === STORAGE_BUSY &&
        Array.isArray(err.details?.affectedPackages);
      await log(cancelledBeforeShutdown
        ? `Server restart cancelled before shutdown: ${err.message}`
        : `Server restart failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      try {
        await lock?.release();
      } catch (err) {
        await log(`Could not release server startup lock: ${String(err)}`);
      }
      switching = false;
      if (stopped) await owner.complete(success);
      else if (pending && !owner.isStopping() && !busy()) void perform();
    }
  }

  return {
    onRunsSettled: () => { if (pending?.automatic) void perform(); },
    async prepare(request: ServerRestartRequest): Promise<ServerRestartPlan> {
      if (owner.isStopping()) throw new ActionDockError(SERVICE_CLOSED, "Server is stopping");
      if (request.automatic && (!owner.auto || !isNewerStableVersion(request.expectedVersion, CLI_VERSION))) {
        throw new ActionDockError(CAPABILITY_UNAVAILABLE, "Automatic switching requires a newer stable CLI on the same major version");
      }
      if (pending?.expectedVersion === request.expectedVersion && pending.automatic === request.automatic) return pending;
      if (preparation?.request.expectedVersion === request.expectedVersion &&
          preparation.request.automatic === request.automatic) return preparation.result;
      if (pending || preparation) throw new ActionDockError(STORAGE_BUSY, "A server restart is already pending");
      const result = (async () => {
        // 手动重启在版本核对前后各检查一次租约：两次之间会话可能已被持有或释放
        if (!request.automatic) assertNoLeasesForManualRestart();
        await checkInstalledVersion(resolveCliEntrypoint(), request.expectedVersion);
        if (owner.isStopping()) throw new ActionDockError(SERVICE_CLOSED, "Server is stopping");
        if (!request.automatic) assertNoLeasesForManualRestart();
        const plan: PendingRestart = {
          instanceId: randomUUID(),
          currentInstanceId: request.instanceId,
          deferred: request.automatic && busy(),
          expectedVersion: request.expectedVersion,
          automatic: request.automatic,
          activated: false,
          activate() {
            if (plan.activated) return;
            plan.activated = true;
            void perform();
          },
        };
        pending = plan;
        return plan;
      })();
      preparation = { request, result };
      try {
        return await result;
      } finally {
        preparation = undefined;
      }
    },
  };
}
