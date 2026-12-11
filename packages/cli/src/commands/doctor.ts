import {
  loadProjectConfig,
} from "@actiondock/core";
import {
  fetchRemoteDoctor,
} from "@actiondock/core/profile";
import {
  runDoctorChecks,
} from "@actiondock/core/project";
import {
  formatUpstreamPackageId,
  isUpstreamPackageId,
  listUpstreamEntries,
  loadUpstreamsConfig,
  loadUpstreamSnapshot,
  parseUpstreamNameFromPackageId,
  type ResolvedUpstreamEntry,
  type UpstreamSnapshot,
} from "@actiondock/core/upstream";
import { Command } from "commander";
import { wrapAsExecutionError } from "../errors";
import { renderResult } from "../renderer";
import type { CliContext } from "../types";
import { applyTargetOptions, getEffectiveOptions, resolveTargetFromOptions } from "../utils";

type LocalDoctorReport = Awaited<ReturnType<typeof runDoctorChecks>>;
type LocalDoctorCheckItem = LocalDoctorReport["checks"][number];

/**
 * 收集外部 MCP 上游与工程 `mcp.*` uses 依赖的本地诊断条目：
 * - 校验 `~/.actiondock/upstreams.json` 与 `upstream-snapshots/<name>.json` 一致性（缺快照/损坏时提示 `ad upstream sync`）；
 * - 扫描本地工程 `actiondock.json` 中指向 `mcp.<name>/*` 的 `uses` 声明，缺失上游时提示 `ad upstream add <name>`。
 */
export function collectLocalUpstreamDoctorChecks(options: {
  customHome?: string;
  projectRoot?: string;
}): LocalDoctorCheckItem[] {
  const { customHome, projectRoot } = options;
  const checks: LocalDoctorCheckItem[] = [];

  const entriesByName = new Map<string, ResolvedUpstreamEntry>();
  const snapshotStatusByName = new Map<
    string,
    { ok: true; snapshot: UpstreamSnapshot } | { ok: false; kind: "missing" | "corrupted"; message?: string }
  >();
  let upstreamsConfigReadable = true;

  // 1. 检查 upstreams.json 与各上游工具快照缓存
  try {
    loadUpstreamsConfig(customHome);
    const entries = listUpstreamEntries(customHome, { includeDisabled: true });

    if (entries.length === 0) {
      checks.push({
        id: "upstream.config",
        category: "registry",
        name: "External MCP Upstreams",
        status: "ok",
        message: "No external MCP upstreams configured",
      });
    } else {
      checks.push({
        id: "upstream.config",
        category: "registry",
        name: "External MCP Upstreams",
        status: "ok",
        message: `${entries.length} external MCP upstream(s) registered in upstreams.json`,
      });

      for (const entry of entries) {
        entriesByName.set(entry.name, entry);
        if (!entry.enabled) {
          checks.push({
            id: `upstream.snapshot.${entry.name}`,
            category: "registry",
            name: `Upstream Snapshot (${entry.name})`,
            status: "ok",
            message: `Upstream '${entry.name}' (${entry.packageId}) is disabled`,
          });
          continue;
        }

        try {
          const snapshot = loadUpstreamSnapshot(entry.name, customHome);
          if (!snapshot) {
            snapshotStatusByName.set(entry.name, { ok: false, kind: "missing" });
            checks.push({
              id: `upstream.snapshot.${entry.name}`,
              category: "registry",
              name: `Upstream Snapshot (${entry.name})`,
              status: "warn",
              message: `Tool metadata snapshot missing for upstream '${entry.name}' (${entry.packageId})`,
              fix: `Run 'ad upstream sync ${entry.name}' to fetch the tool metadata snapshot`,
            });
          } else {
            snapshotStatusByName.set(entry.name, { ok: true, snapshot });
            checks.push({
              id: `upstream.snapshot.${entry.name}`,
              category: "registry",
              name: `Upstream Snapshot (${entry.name})`,
              status: "ok",
              message: `Upstream '${entry.name}' (${entry.packageId}, ${entry.transport}) snapshot ready (${snapshot.tools.length} tool(s))`,
            });
          }
        } catch (err: any) {
          const errMsg = err?.message || String(err);
          snapshotStatusByName.set(entry.name, { ok: false, kind: "corrupted", message: errMsg });
          checks.push({
            id: `upstream.snapshot.${entry.name}`,
            category: "registry",
            name: `Upstream Snapshot (${entry.name})`,
            status: "error",
            message: `Tool metadata snapshot corrupted for upstream '${entry.name}' (${entry.packageId}): ${errMsg}`,
            fix: `Run 'ad upstream sync ${entry.name}' to rebuild the tool metadata snapshot`,
          });
        }
      }
    }
  } catch (err: any) {
    upstreamsConfigReadable = false;
    checks.push({
      id: "upstream.config",
      category: "registry",
      name: "External MCP Upstreams",
      status: "error",
      message: `Failed to read upstreams.json: ${err?.message || String(err)}`,
      fix: "Fix the invalid JSON/schema in upstreams.json or re-register upstreams with 'ad upstream add'",
    });
  }

  // 2. 扫描当前工程 actiondock.json 中引用 mcp.<name>/* 的 uses 依赖
  if (projectRoot) {
    try {
      const config = loadProjectConfig(projectRoot);
      const referencedByUpstream = new Map<string, Set<string>>();

      for (const [actionId, actionEntry] of Object.entries(config.actions || {})) {
        if (!Array.isArray(actionEntry?.uses)) continue;
        for (const rawRef of actionEntry.uses) {
          if (typeof rawRef !== "string") continue;
          const trimmed = rawRef.trim();
          if (!trimmed) continue;
          const slashIdx = trimmed.indexOf("/");
          const pkgId = slashIdx === -1 ? trimmed : trimmed.slice(0, slashIdx);
          if (!isUpstreamPackageId(pkgId)) continue;
          const upstreamName = parseUpstreamNameFromPackageId(pkgId);
          if (!upstreamName) continue;
          let refs = referencedByUpstream.get(upstreamName);
          if (!refs) {
            refs = new Set<string>();
            referencedByUpstream.set(upstreamName, refs);
          }
          refs.add(`${actionId} -> ${trimmed}`);
        }
      }

      if (referencedByUpstream.size > 0 && upstreamsConfigReadable) {
        for (const [upstreamName, refSet] of referencedByUpstream) {
          const packageId = formatUpstreamPackageId(upstreamName);
          const refsLabel = Array.from(refSet).join(", ");
          const entry = entriesByName.get(upstreamName);

          if (!entry) {
            checks.push({
              id: `project.upstream.${upstreamName}`,
              category: "project",
              name: `Upstream Dependency (${packageId})`,
              status: "error",
              message: `Project action uses reference '${packageId}' (${refsLabel}), but upstream '${upstreamName}' is not registered`,
              fix: `Run 'ad upstream add ${upstreamName} --url <url>' or 'ad upstream add ${upstreamName} --command <cmd>' to register this upstream`,
            });
            continue;
          }

          if (!entry.enabled) {
            checks.push({
              id: `project.upstream.${upstreamName}`,
              category: "project",
              name: `Upstream Dependency (${packageId})`,
              status: "warn",
              message: `Project action uses reference '${packageId}' (${refsLabel}), but upstream '${upstreamName}' is disabled`,
              fix: `Enable '${upstreamName}' in upstreams.json and run 'ad upstream sync ${upstreamName}'`,
            });
            continue;
          }

          const snapStatus = snapshotStatusByName.get(upstreamName);
          if (!snapStatus || !snapStatus.ok) {
            const isCorrupted = snapStatus && !snapStatus.ok && snapStatus.kind === "corrupted";
            checks.push({
              id: `project.upstream.${upstreamName}`,
              category: "project",
              name: `Upstream Dependency (${packageId})`,
              status: isCorrupted ? "error" : "warn",
              message: `Upstream '${upstreamName}' (${packageId}) referenced by project uses (${refsLabel}) has a ${isCorrupted ? "corrupted" : "missing"} snapshot`,
              fix: `Run 'ad upstream sync ${upstreamName}' to sync tool metadata`,
            });
            continue;
          }

          checks.push({
            id: `project.upstream.${upstreamName}`,
            category: "project",
            name: `Upstream Dependency (${packageId})`,
            status: "ok",
            message: `Upstream '${upstreamName}' (${packageId}) referenced by project uses is registered and synced`,
          });
        }
      }
    } catch {
      // 损坏的 actiondock.json 已由 core project.config 检查项报告
    }
  }

  return checks;
}

export function registerDoctorCommand(program: Command, context?: CliContext): void {
  const cmd = program
    .command("doctor")
    .description("Check ActionDock environment, registry health, and project diagnostics")
    .option("-P, --package <id|path>", "Target package ID or directory path for project diagnostics");

  applyTargetOptions(cmd)
    .option("--json", "Output diagnostics report in JSON format")
    .action(async (rawOptions, cmd) => {
      try {
        const options = getEffectiveOptions(rawOptions, cmd);
        const target = resolveTargetFromOptions(options, context);

        let report;
        if (target.type === "remote") {
          const remoteRes = await fetchRemoteDoctor(target.serverUrl!, target.token, options.package, {
            allowInsecureHttp: Boolean(options.allowInsecureHttp),
            insecure: target.insecure,
          });
          report = remoteRes.report || remoteRes;
        } else {
          report = await runDoctorChecks({
            packageIdOrPath: options.package,
            customHome: context?.customHome,
          });
          const upstreamChecks = collectLocalUpstreamDoctorChecks({
            customHome: context?.customHome,
            projectRoot: report.projectRoot,
          });
          if (upstreamChecks.length > 0) {
            const mergedChecks = [...(report.checks || []), ...upstreamChecks];
            const okCount = mergedChecks.filter((c) => c.status === "ok").length;
            const warnCount = mergedChecks.filter((c) => c.status === "warn").length;
            const errorCount = mergedChecks.filter((c) => c.status === "error").length;
            report = {
              ...report,
              ok: errorCount === 0,
              checks: mergedChecks,
              summary: {
                total: mergedChecks.length,
                ok: okCount,
                warn: warnCount,
                error: errorCount,
              },
            };
          }
        }

        renderResult(report, {
          json: options.json,
          humanFormatter: () => {
            const lines: string[] = [];
            const title = target.type === "remote"
              ? `[DOCTOR] Remote ActionDock Server Diagnostics (${target.serverUrl}${target.profileName ? ` - Profile: ${target.profileName}` : ""})\n`
              : "[DOCTOR] ActionDock System & Project Diagnostics\n";
            lines.push(title);

            // 1. Runtime & Environment Group
            lines.push("[Runtime & Environment]");
            const envChecks = (report.checks || []).filter((c: any) => c.category === "runtime" || c.category === "storage" || c.category === "registry");
            for (const c of envChecks) {
              const tag = c.status === "ok" ? "[OK]" : c.status === "warn" ? "[WARN]" : "[ERROR]";
              lines.push(`  ${tag} ${c.name}: ${c.message}`);
              if (c.fix) {
                lines.push(`       Fix: ${c.fix}`);
              }
            }

            // 2. Project Group
            if (report.hasProject) {
              lines.push(`\n[Project: ${report.packageId || "unknown"}] (${report.projectRoot})`);
              const projChecks = (report.checks || []).filter((c: any) => c.category === "project");
              for (const c of projChecks) {
                const tag = c.status === "ok" ? "[OK]" : c.status === "warn" ? "[WARN]" : "[ERROR]";
                lines.push(`  ${tag} ${c.name}: ${c.message}`);
                if (c.fix) {
                  lines.push(`       Fix: ${c.fix}`);
                }
              }
            } else {
              lines.push("\n[Project Context]");
              lines.push("  [INFO] Not inside an ActionDock project directory (skipped project checks)");
            }

            // 3. Summary
            lines.push(`\n[Summary] ${report.summary.ok} passed, ${report.summary.warn} warning(s), ${report.summary.error} error(s)`);
            return lines.join("\n");
          },
        });

        if (!report.ok) {
          process.exitCode = 1;
        }
      } catch (err: any) {
        throw wrapAsExecutionError(err, "Doctor failed to run diagnostics: ");
      }
    });
}
