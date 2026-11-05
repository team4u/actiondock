import {
  PACKAGE_ID_CONFLICT,
} from "@actiondock/core";
import {
  PackageGraphBuilder,
  resolvePlaybook,
} from "@actiondock/core/graph";
import {
  fetchRemotePlaybookShow,
} from "@actiondock/core/profile";
import { Command } from "commander";
import {
  ArgumentError,
} from "../../errors";
import {
  renderPlaybookDetail,
  renderResult,
} from "../../renderer";
import type { CliContext } from "../../types";
import {
  applyTargetOptions,
  getEffectiveOptions,
  requirePackageRoot,
  resolveLocalPackageRoot,
  resolveTargetFromOptions,
} from "../../utils";

/**
 * 注册 playbook show 子命令：查看 Playbook 内容与元数据。
 *
 * 远端分支经 HTTP 拉取详情；本地分支经包图解析（含 dev links）定位。
 *
 * @param pbCmd playbook 父命令节点
 * @param context 命令行上下文
 */
export function registerPlaybookShowCommand(pbCmd: Command, context?: CliContext): void {
  applyTargetOptions(
    pbCmd
      .command("show <id>")
      .description("Show playbook content and metadata")
      .option("-P, --package <id>", "Target package ID or path")
  )
    .option("--json", "Output as JSON")
    .action(async (id: string, rawOptions: any, cmd: any) => {
      const options = getEffectiveOptions(rawOptions, cmd);
      if (!id) {
        throw new ArgumentError("Playbook ID is required for show");
      }

      // 1. 远端服务分支
      const target = resolveTargetFromOptions(options, context);

      if (target.type === "remote") {
        try {
          const detail = await fetchRemotePlaybookShow(target.serverUrl!, id, target.token, {
            allowInsecureHttp: Boolean(options.allowInsecureHttp),
            insecure: target.insecure,
          });
          renderResult(detail, {
            json: options.json,
            humanFormatter: () => renderPlaybookDetail(detail),
            context,
          });
          return;
        } catch (err: any) {
          if (err?.code === PACKAGE_ID_CONFLICT) {
            throw err;
          }
          const hint = "Tip: Run 'ad playbook list' to discover available playbooks.";
          throw new ArgumentError(`${err.message}\n${hint}`, err?.details, err?.code, hint);
        }
      }

      // 2. 本地项目模式
      let showTarget = id;
      if (options.package && !id.includes("/")) {
        requirePackageRoot(options.package);
        showTarget = `${options.package}/${id}`;
      }

      let resolved;
      try {
        const graph = new PackageGraphBuilder({
          root: resolveLocalPackageRoot() || undefined,
          customHome: context?.customHome,
          allowDevLinks: true,
        }).buildSync();
        resolved = resolvePlaybook(showTarget, { graph });
      } catch (err: any) {
        if (err?.code === PACKAGE_ID_CONFLICT) {
          throw err;
        }
        const hint = "Tip: Run 'ad playbook list' to discover available playbooks.";
        throw new ArgumentError(`${err.message}\n${hint}`, err?.details, err?.code, hint);
      }

      const pb = resolved.playbook;
      const hints = [
        "Tip: Follow steps sequentially. Invoke constituent actions using 'ad run <action> [options] -- <assignments...>'.",
      ];
      const detail = {
        id: pb.id,
        packageId: resolved.packageId,
        description: pb.description,
        actions: pb.actions,
        filePath: pb.filePath,
        content: pb.content,
        hints,
      };

      renderResult(detail, {
        json: options.json,
        humanFormatter: () => renderPlaybookDetail(detail),
        context,
      });
    });
}
