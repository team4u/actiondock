# @actiondock/mcp

ActionDock 2.x 模型上下文协议适配器。

`@actiondock/mcp` 将原子 Action 映射为标准的模型上下文协议工具，接入主流智能体与宿主环境。
MCP 适配层对接 `@actiondock/core` 导出的服务端口体系，保持工具模式与业务入参契约。

---

## 核心能力

### 双协议传输与统一服务端承载

- STDIO 标准输入输出通道：通过 `startMcpStdio` 为本地客户端提供独立进程通信，或通过 `startMcpConnectBridge` 瘦桥接至本机共享实例与远端 HTTP 服务。
- 统一双代次 HTTP 协议处理器：通过 `createDualEraMcpHttpHandler` 挂载到 `@actiondock/core/server` 的 `startActionDockServer`（支持 `mcpOnly: true` 仅暴露 MCP 与健康控制端点）。
- 单端口双暴露模式：同一服务实例共享唯一 `InMemoryServerEventBus`，同时提供 `/mcp`、`/mcp/flat` 与 `/mcp/gateway`（及 `/views/<view>/mcp*`）路由，严格按视图与暴露模式隔离有状态会话。

### 纯净模式映射与契约忠实

- 原始模式完全保真：工具入参出参模式忠实于 Action 定义，不注入非业务执行包装字段。
- 业务入参纯净传递：工具入参直接透明传递至底层执行引擎，不修改或过滤业务自有的入参字段。
- 命名空间冲突隔离：处理多包聚合下的动作标识冲突，自动使用包命名空间前缀消除歧义。
- 结构化结果转换：执行结果自动封装为包含文本内容块与结构化数据的标准 MCP 信封。

### 规程映射为资源与提示词

- 只读资源映射：将 Playbook 操作规程自动注册为只读 MCP Resource，支持客户端直接读取 Markdown 规程文本。
- 提示词模版映射：将 Playbook 映射为 MCP Prompt，便于智能体快速装配规程指令。

### 协同取消信号向下传播

- 当 MCP 客户端发起取消请求时，适配层自动捕获中断事件。
- 取消信号通过服务端口直接传递至底层执行服务，并联动激活当前任务上下文中的 `ctx.signal`。
- 业务代码可通过监听 `AbortSignal` 安全释放资源或提前终止执行。

### 细粒度权限白名单与安全过滤

MCP 适配层原生支持基于包与动作维度的双层白名单控制，通过 `ActionDockMcpOptions` 配置：

- 包白名单 `packageAllowlist`（别名 `packageIds`）：限制仅暴露指定包内的工具与规程。
- 动作白名单 `actionAllowlist`：限制仅暴露指定的动作，支持全限定名 `packageId/actionId`。
- 联动过滤机制：包白名单与动作白名单取并集，未获授权的动作不会出现在 `tools/list` 工具列表中。

---

## 快速使用

在代码中以 STDIO 通道启动适配层：

```ts
import { startMcpStdio } from "@actiondock/mcp";

await startMcpStdio({
  projectRoot: process.cwd(),
  packageAllowlist: ["system-tools"],
  actionAllowlist: ["system-tools/status"],
});
```

在代码中将 `createDualEraMcpHttpHandler` 挂载到统一 HTTP 服务端 `startActionDockServer`：

```ts
import { createActionDock, startActionDockServer } from "@actiondock/core";
import { createActionDockMcpServer, createDualEraMcpHttpHandler } from "@actiondock/mcp";

const service = await createActionDock({ projectRoot: process.cwd() });
const dualEra = createDualEraMcpHttpHandler({
  serverFactory: ({ era, exposure }) =>
    createActionDockMcpServer({
      service,
      packageAllowlist: ["*"],
      protocolEra: era,
      exposure,
    }),
});

const server = await startActionDockServer({
  service,
  port: 5177,
  mcpOnly: true,
  packageAllowlist: ["*"],
  mcpHandlerFactory: () => (req, context) => dualEra.fetch(req, context),
});
```

---

## 开源协议

本项目采用 Apache-2.0 开源协议。
