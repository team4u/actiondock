# Helmx 界面组件

本目录从 Helmx 提交 `5cf0d118503543afa9cd2e49c80a68d05075ca93` 同步控制台使用的界面原语、设计变量、样式及其依赖。`ui/` 对应 Helmx 的 `packages/ui/src/`，`protocol/` 对应 `packages/protocol/src/`。文件按原路径保留，末尾空行按 ActionDock 的格式检查整理。许可证随 CLI 的网页产物分发。

更新时按路径从同一个 Helmx 提交同步，核对依赖闭包和引用，然后执行 ActionDock 的构建、类型校验和安装验证。`src/ui/index.ts` 声明页面使用的入口。Vite 通过 `src/helmx-protocol.ts` 解析界面所需的协议模块。两个网页在 ActionDock 内独立构建。
