/**
 * 发版编排脚本（本地发起入口）。
 *
 * 与 GitHub Actions 流水线的职责边界：
 * - 本脚本：登记审阅过的发布说明、同步版本号、创建规范提交并推送分支，随后创建
 *   GitHub Release；发布触发事实源始终是 GitHub Release 事件本身。
 * - 流水线（.github/workflows/publish.yml）：监听 Release 发布事件，重新校验、
 *   解析版本类型决定分发标签并执行 npm 发布；本脚本不直接触碰 npm。
 * 两层各司其职，正式发布以 GitHub Release 为唯一触发事实源。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { bumpSemver } from "./lib/semver.ts";
import { createCommandRunner } from "./lib/run-command.ts";
import {
  CHANGELOG_RELEASE_LIMIT,
  RELEASES_URL,
  parseChangelog,
  parseChangelogVersion,
  renderChangelogRelease,
} from "../packages/cli/src/utils/changelog.ts";

const rootDir = resolve(import.meta.dirname, "..");
const runCmd = createCommandRunner(rootDir);
const changelogPath = join(rootDir, "CHANGELOG.md");

interface ReleaseOptions {
  version?: string;
  bumpType?: "patch" | "minor" | "major" | "prerelease";
  preId?: string;
  dryRun: boolean;
  skipVerify: boolean;
  push: boolean;
  allowDirty: boolean;
  customNotes?: string;
  overview?: string;
  overviewFile?: string;
}

function getCurrentVersion(): string {
  const rootPkg = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8"));
  return rootPkg.version;
}

function prepareChangelog(targetVersion: string, options: ReleaseOptions) {
  const sources = [options.overview, options.overviewFile, options.customNotes].filter((value) => value !== undefined);
  if (sources.length > 1) {
    throw new Error("--overview、--overview-file 与 --notes 只能指定一项。");
  }

  const existing = parseChangelog(readFileSync(changelogPath, "utf8"));
  let release = existing.find(({ version }) => version === targetVersion);
  if (release && sources.length) {
    throw new Error(`CHANGELOG.md 已有 v${targetVersion} 小节，请直接复用该小节或移除后再传入草稿。`);
  }
  if (!release) {
    const markdown = (options.overviewFile !== undefined
      ? readFileSync(resolve(process.cwd(), options.overviewFile), "utf8")
      : options.overview ?? options.customNotes ?? "").replace(/\r\n/g, "\n").trim();
    if (!markdown) {
      throw new Error(`请先审阅 v${targetVersion} 的发布说明，并写入 CHANGELOG.md 或使用 --overview-file。`);
    }
    const entry = { version: targetVersion, date: new Date().toISOString().slice(0, 10), markdown };
    if (parseChangelog(renderChangelogRelease(entry)).length !== 1) {
      throw new Error("发布说明应只包含正文，版本标题由发版脚本生成。");
    }
    release = entry;
  }

  const releases = [release, ...existing.filter(({ version }) => version !== targetVersion)]
    .slice(0, CHANGELOG_RELEASE_LIMIT);
  const intro = `本文件保留最近 ${CHANGELOG_RELEASE_LIMIT} 个版本。更早的变更请查阅 [GitHub Releases](${RELEASES_URL})。`;
  const changelog = ["# Changelog", intro, ...releases.map(renderChangelogRelease)].join("\n\n") + "\n";
  return { changelog, notes: release.markdown };
}

function printHelp(): void {
  console.log(`
用法: node scripts/release.ts [版本号] [选项]

参数选项:
  --patch                自增修订号补丁版本 (x.y.Z)
  --minor                自增次版本号 (x.Y.0)
  --major                自增主版本号 (X.0.0)
  --prerelease [preId]   自增预发布版本号 (如 beta, alpha)
  --overview <text>      审阅后的发布说明正文（支持多行文本）
  --overview-file <path> 审阅后的 Markdown 正文路径（版本标题自动生成）
  --notes <text>         发布说明正文（等同于 --overview）
  --dry-run              预览发布说明（不修改文件、不运行质量检验）
  --skip-verify          跳过发布前质量检验套件（类型检查、测试与打包烟雾测试）
  --push                 发布提交后推送到远程仓库
  --allow-dirty          允许工作区存在未提交的更改
  --help, -h             查看使用帮助
`);
}

function parseCliArgs(): ReleaseOptions {
  const args = process.argv.slice(2);
  const options: ReleaseOptions = {
    dryRun: false,
    skipVerify: false,
    push: false,
    allowDirty: false,
  };

  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--skip-verify") {
      options.skipVerify = true;
    } else if (arg === "--push") {
      options.push = true;
    } else if (arg === "--allow-dirty") {
      options.allowDirty = true;
    } else if (arg === "--patch") {
      options.bumpType = "patch";
    } else if (arg === "--minor") {
      options.bumpType = "minor";
    } else if (arg === "--major") {
      options.bumpType = "major";
    } else if (arg === "--prerelease") {
      options.bumpType = "prerelease";
      if (args[i + 1] && !args[i + 1].startsWith("--")) {
        options.preId = args[i + 1];
        i++;
      }
    } else if (arg === "--notes" || arg === "--overview" || arg === "--overview-file") {
      const value = args[i + 1];
      if (!value || value.startsWith("--")) throw new Error(`${arg} 缺少参数值。`);
      if (arg === "--notes") options.customNotes = value;
      else if (arg === "--overview") options.overview = value;
      else options.overviewFile = value;
      i++;
    } else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    } else if (!arg.startsWith("--") && !options.version) {
      options.version = arg;
    }
    i++;
  }

  return options;
}

function isGhCliAvailable(): boolean {
  const res = spawnSync("gh", ["--version"], {
    encoding: "utf8",
    stdio: "ignore",
    shell: process.platform === "win32",
  });
  return res.status === 0;
}

function isGhAuthenticated(): boolean {
  if (process.env.GH_TOKEN || process.env.GITHUB_TOKEN) {
    return true;
  }
  const res = spawnSync("gh", ["auth", "status"], {
    encoding: "utf8",
    stdio: "ignore",
    shell: process.platform === "win32",
  });
  return res.status === 0;
}

async function main() {
  const options = parseCliArgs();
  const currentVersion = getCurrentVersion();

  const requested = options.version ?? bumpSemver(currentVersion, options.bumpType ?? "patch", options.preId ?? "beta");
  const targetVersion = parseChangelogVersion(requested);
  if (!targetVersion) throw new Error(`非法的语义化版本号: '${requested}'`);

  const isPrerelease = targetVersion.includes("-");

  console.log("=== ActionDock 自动化发版流程 (GitHub Release 模式) ===");
  console.log(`当前版本: ${currentVersion}`);
  console.log(`目标版本: ${targetVersion} (预发布: ${isPrerelease ? "是" : "否"})`);
  console.log(`模拟运行模式: ${options.dryRun ? "是" : "否"}`);

  if (!options.allowDirty) {
    const statusRes = runCmd("git", ["status", "--porcelain"], { captureOutput: true });
    if (statusRes.stdout.trim()) {
      throw new Error("Git 工作区存在未提交的更改，请先提交或贮藏后再执行发版！");
    }
  }

  const branchRes = runCmd("git", ["rev-parse", "--abbrev-ref", "HEAD"], { captureOutput: true });
  const currentBranch = branchRes.stdout.trim();
  console.log(`当前分支: ${currentBranch}`);

  const localTags = runCmd("git", ["tag", "--list", targetVersion, `v${targetVersion}`], { captureOutput: true });
  if (localTags.stdout.trim()) throw new Error(`v${targetVersion} 已有 Git 标签。`);

  const { changelog, notes } = prepareChangelog(targetVersion, options);
  console.log("\n发布说明:\n");
  console.log(notes);
  if (options.dryRun) {
    console.log(`\n[模拟运行] 将更新 CHANGELOG.md，并以同一份正文创建 ${targetVersion} 的发布提交与 GitHub Release。`);
    return;
  }

  if (options.skipVerify) {
    console.log("提示: 已指定 --skip-verify，跳过质量检验套件。");
  } else {
    console.log("执行全量质量检验套件...");
    console.log("- 执行 TypeScript 类型检查...");
    runCmd("npm", ["run", "typecheck"]);

    console.log("- 执行单元与集成测试...");
    runCmd("npm", ["test"]);

    console.log("- 执行打包烟雾测试...");
    runCmd("npm", ["run", "test:pack"]);
    console.log("质量检验全部通过。\n");
  }

  // 版本同步会重新构建 CLI，先写入将随包分发的变更记录。
  writeFileSync(changelogPath, changelog, "utf8");
  console.log(`同步 Monorepo 版本号至 ${targetVersion}...`);
  runCmd("node", [join(rootDir, "scripts", "bump-version.ts"), targetVersion]);

  console.log("创建发版提交...");
  runCmd("git", ["add", "-A"]);
  const commitMsg = `chore(release): release ${targetVersion}\n\n${notes}\n`;
  runCmd("git", ["commit", "--cleanup=verbatim", "-F", "-"], { input: commitMsg });
  const releaseCommit = runCmd("git", ["rev-parse", "HEAD"], { captureOutput: true }).stdout.trim();

  console.log(`推送分支代码至远程仓库...`);
  runCmd("git", ["push", "origin", currentBranch]);

  if (isGhCliAvailable() && isGhAuthenticated()) {
    console.log(`正在通过 GitHub CLI 创建 GitHub Release ${targetVersion}...`);
    const ghArgs = [
      "release",
      "create",
      targetVersion,
      "--title",
      `Release ${targetVersion}`,
      "--target",
      releaseCommit,
      "--notes-file",
      "-",
    ];
    if (isPrerelease) {
      ghArgs.push("--prerelease");
    }
    runCmd("gh", ghArgs, { input: notes });
    console.log(`GitHub Release 创建成功！已自动触发流水线发布至 npm。`);
  } else {
    console.log(`\n代码与发版提交已成功推送至远程 ${currentBranch} 分支。`);
    console.log("请使用发布提交的正文创建 GitHub Release，流水线将自动发布至 npm。");
    console.log(`  git show -s --format=%b ${releaseCommit} | gh release create ${targetVersion} --target ${releaseCommit} --title "Release ${targetVersion}" --notes-file -${isPrerelease ? " --prerelease" : ""}`);
  }
}

main().catch((err) => {
  console.error("\n发版流程终止:", err.message || err);
  process.exit(1);
});
