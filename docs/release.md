# 版本发布与分发规范 - ActionDock 2.x

- **发布触发**。GitHub Release 的发布事件触发 npm 发布。本地发版脚本同步版本号、创建发布提交、推送分支并创建 GitHub Release。标签指向发布提交。
- **分发渠道**。正式版本使用 `latest`。预发布版本使用 `beta`、`alpha` 等独立标签。
- **版本命名**。正式版本使用语义化版本号，例如 `2.8.0`。预发布版本附加标记，例如 `2.8.1-beta.0`。
- **多包版本对齐**。发版时统一更新各包、示例和模板的版本引用，避免分发时加载旧版本。
- **发布完成判定**。六个包的目标版本全部在 npm registry 可见后，发布才算结束。GitHub Release 创建与 Publish 工作流成功都只表示受理，见「发布后的 npm 可见性」。

## 变更日志

- 仓库根目录的 `CHANGELOG.md` 保存最近五个版本，按发布时间倒序。每个版本使用 `## vX.Y.Z (YYYY-MM-DD)` 标题。更早的说明可在 [GitHub Releases](https://github.com/team4u/actiondock/releases) 查阅。
- 发版前审阅用户可见的变化与迁移步骤。可以将审阅稿预先写入目标版本小节，也可以用 `--overview-file <路径>` 提交 Markdown 正文。目标小节已存在时，直接复用该小节。通过参数传入正文时，脚本生成版本标题和日期。
- 发版脚本使用目标版本小节的正文创建发布提交和 GitHub Release。构建把 `CHANGELOG.md` 复制进 `@actiondock/cli`。已安装的 CLI 可用 `ad changelog` 离线查看。

## 发布验证

- 用 `npm run release -- <版本> --overview-file <路径> --dry-run` 预览本次发布正文。使用已登记的小节时可以省略 `--overview-file`。
- 正式发布前通过 `npm run typecheck`、`npm test` 与 `npm run test:pack`。打包烟测安装本地 npm 压缩包，检查 `ad changelog` 的默认版本与 `ad --version` 一致。
- 发布提交标题写作 `chore(release): release <version>`。GitHub Actions 按包依赖顺序执行 npm 发布。
- 发版脚本以「GitHub Release 创建成功」收尾只表示流水线已触发。发布结束前须完成「发布后的 npm 可见性」中的核对，在此之前不报告发布完成，也不引导使用方升级。
- 需要提前告知使用方的未发布接口变化，登记在 [变更登记说明](/release-notes.md)。随版本发布后移除相应登记。

## 发布后的 npm 可见性

- Publish 工作流成功只代表 registry **已接受**各包（作业日志出现 `+ @actiondock/<pkg>@<版本>`），不代表 registry **已可见**：npmjs.com 对新版本有发布后校验队列，`npm view` 要等校验放行才返回新版本，`dist-tags.latest` 同时翻转。v2.23.0（2026-12-22）的一次观测（按 registry `time` 字段计）：`sdk`、`testing`、`builder`、`mcp` 约 1 分钟多，`cli` 约 2 分钟，`core` 约 4 分钟，仅是一次观测，不是预期值。因此 GitHub Release 的创建早于 registry 可见；此时 `npm view` 仍是旧版本属正常，不是发布失败。
- npm 没有内建的 publish watch，只能轮询。精确版本查询在版本不存在时非零退出，可直接做条件；`--prefer-online` 让本机查询每次向 registry 重新确认，避免本地 npm 缓存在排队之上再叠加延迟。下游 `npm install -g @actiondock/cli` 默认解析 `latest`，须等六个包的 `latest` 都翻转后再执行或引导升级。
- 等待期间不要重跑 Publish 工作流或改发新版本：已受理但尚不可见的版本在远端检查中视为不存在，重跑会再次上传并被 registry 以 E403 拒绝。

```bash
for p in sdk core mcp builder testing cli; do until npm view "@actiondock/$p@<版本>" version --prefer-online >/dev/null 2>&1; do sleep 30; done; done
```

发布结束前的核对：

- `gh run watch <运行 ID> --exit-status` 确认 Publish 工作流在 Ubuntu 与 Windows 的复验以及发布作业全部成功。
- 上面的轮询通过后，用 `npm view @actiondock/<pkg> dist-tags.latest --prefer-online` 核对六个包的 `latest` 都指向目标版本。
- 从 registry 安装后核对 `ad --version` 与 `ad changelog` 的默认版本。
- 主仓工作区干净，本轮拉起的工作树、服务与临时目录已清理。
