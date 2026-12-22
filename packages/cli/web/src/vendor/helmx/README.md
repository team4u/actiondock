# Helmx 界面组件

本目录从 Helmx 提交 `5cf0d118503543afa9cd2e49c80a68d05075ca93` 同步控制台使用的界面原语、设计变量、样式及其依赖。`ui/` 对应 Helmx 的 `packages/ui/src/`，`protocol/` 对应 `packages/protocol/src/`。文件按原路径保留，末尾空行按 ActionDock 的格式检查整理。许可证随 CLI 的网页产物分发。`Select.tsx` 为 Radix 的内联样式传递当前页面的随机值，以满足 ActionDock 的内容安全策略。更新此文件时保留这处适配。

更新时按路径从同一个 Helmx 提交同步，核对依赖闭包和引用，然后执行 ActionDock 的构建、类型校验和安装验证。`src/ui/index.ts` 声明页面使用的入口。Vite 通过 `src/helmx-protocol.ts` 解析界面所需的协议模块。两个网页在 ActionDock 内独立构建。

对象录入页沿用 `SchemaForm` 在 Helmx 提交 `e44a1f4f540f2f87f3943fe60e73d616f780971e` 中的递归分组方式，直接使用本目录同步的 `ScreenSection`、`Field`、`Input`、`Textarea` 和 `Select`。对象字段按 ActionDock 清单解析，录入页和控制台共用样式随机值的注入逻辑。

列表、多选、时区、时长及带偏移量的日期时间沿用 Helmx 提交 `f8880ec0967c1e00a01a55e39b9ac7459e226735` 的共享表单交互。路径弹窗使用已同步的 Helmx 对话框和按钮，目录数据来自 ActionDock 本机录入会话。

控制台的业务详情与表单弹窗沿用 Helmx 提交 `d64f19de50036e8f6a9b5ba48e4fbf552499293d` 的 `ModalDialog` 及其依赖闭包（`Dialog`、`DialogFrame`、`close-watcher`、`window-viewport` 与 `modal-window-model`），按同一提交同步。详情抽屉原语已随上游废弃移除，`tokens.css` 只同步弹窗遮罩依赖的窗口变量，不再保留抽屉专属变量。
