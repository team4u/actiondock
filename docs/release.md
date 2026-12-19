# 版本发布与分发规范 - ActionDock 2.x

- **发布触发**。GitHub Release 的发布事件触发 npm 发布。本地发版脚本同步版本号、创建发布提交、推送分支并创建 GitHub Release。标签指向发布提交。
- **分发渠道**。正式版本使用 `latest`。预发布版本使用 `beta`、`alpha` 等独立标签。
- **版本命名**。正式版本使用语义化版本号，例如 `2.8.0`。预发布版本附加标记，例如 `2.8.1-beta.0`。
- **多包版本对齐**。发版时统一更新各包、示例和模板的版本引用，避免分发时加载旧版本。

## 变更日志

- 仓库根目录的 `CHANGELOG.md` 保存最近五个版本，按发布时间倒序。每个版本使用 `## vX.Y.Z (YYYY-MM-DD)` 标题。更早的说明可在 [GitHub Releases](https://github.com/team4u/actiondock/releases) 查阅。
- 发版前审阅用户可见的变化与迁移步骤。可以将审阅稿预先写入目标版本小节，也可以用 `--overview-file <路径>` 提交 Markdown 正文。目标小节已存在时，直接复用该小节。通过参数传入正文时，脚本生成版本标题和日期。
- 发版脚本使用目标版本小节的正文创建发布提交和 GitHub Release。构建把 `CHANGELOG.md` 复制进 `@actiondock/cli`。已安装的 CLI 可用 `ad changelog` 离线查看。

## 发布验证

- 用 `npm run release -- <版本> --overview-file <路径> --dry-run` 预览本次发布正文。使用已登记的小节时可以省略 `--overview-file`。
- 正式发布前通过 `npm run typecheck`、`npm test` 与 `npm run test:pack`。打包烟测安装本地 npm 压缩包，检查 `ad changelog` 的默认版本与 `ad --version` 一致。
- 发布提交标题写作 `chore(release): release <version>`。GitHub Actions 按包依赖顺序执行 npm 发布。
- 需要提前告知使用方的未发布接口变化，登记在 [变更登记说明](/release-notes.md)。随版本发布后移除相应登记。
