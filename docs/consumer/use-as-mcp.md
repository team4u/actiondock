# 接入集成开发环境 MCP 服务

ActionDock 原生支持 Model Context Protocol 双代次规范（2026 协议与 2025 协议）。
系统既可将本机 Action Package、源码型 Skill 与接管的外部 MCP 统一汇聚至本机共享聚合服务供多客户端复用，也支持直接以独立 STDIO 进程或远程 HTTP 视图端点挂载。
Cursor、Windsurf 或 Claude Code 藉此获得实时进度推送、日志转发、热换代目录同步与检索网关能力。

---

## 快速配置

在对应工具的配置文件中添加服务定义。
配置文件可使用 `~/.cursor/mcp.json` 或 Claude Desktop 的 `claude_desktop_config.json`。

### 本机共享聚合服务统一接入（默认，多客户端推荐）

在多 IDE 与多客户端并存的本机开发环境中，所有客户端直接配置默认命令 `ad mcp` 即可。
只要未传入远端参数（`-p`/`-s`）与本地独立参数（`-d`/`-P`/`--all`/`--standalone`），无论当前工作目录为何，`ad mcp` 均作为瘦 STDIO 桥接自动发现或按需拉起本机唯一的共享聚合服务 `local-shared`（绑定 `127.0.0.1:0`，运行态文件 `~/.actiondock/servers/local-shared.json` 权限为 `0600`），并维持持久通知长流：

```json
{
  "mcpServers": {
    "actiondock": {
      "command": "ad",
      "args": ["mcp"]
    }
  }
}
```

当接管的 Skill 与外部 MCP 工具数量较多时，推荐开启 `--exposure gateway` 四元工具检索网关模式，避免海量工具 Schema 撑爆模型上下文。多个客户端可通过 `/mcp/flat` 与 `/mcp/gateway` 同时接入同一 `local-shared` 实例，互不覆盖：

```json
{
  "mcpServers": {
    "actiondock-gateway": {
      "command": "ad",
      "args": ["mcp", "--exposure", "gateway"]
    }
  }
}
```

- 按需空闲退出：由默认 `ad mcp` 自动拉起的共享服务在所有通知流与在途任务归零后，经默认 60 秒防抖宽限期自动优雅退出；显式执行 `ad serve --shared` 启动的共享服务默认不自动退出。桥接拉起时固定使用默认宽限期，需要更长或更短时先手动执行 `ad serve --shared --auto-idle <duration>` 启动共享服务，桥接会直接复用已在线实例。
- 安全重连与副作用红线：本地源码包热换代时单宿主不重启，桥接直接透传 `list_changed` 通知；若后端意外重启导致端口与令牌变化，桥接仅对尚未发出的新请求自动重连、重放缓存的 `initialize` 与 `logging/setLevel` 并向客户端补发 `list_changed` 通知；任何已发出在途的 `tools/call` 遭遇断链时立即返回 `SERVICE_RESULT_UNKNOWN`，严禁重放。

### 桥接远端微服务或专属虚拟视图

当目标能力部署在远端 `ad serve`（含 `/views/<view>` 专属虚拟视图）而客户端仅支持本机 STDIO 时，可直接使用全仓统一目标参数 `-p, --profile` 或 `-s, --server` 建立远端桥接：

```json
{
  "mcpServers": {
    "remote-agent-view": {
      "command": "ad",
      "args": ["mcp", "-p", "prod", "--exposure", "gateway"]
    }
  }
}
```

也可以直接指定远端虚拟视图地址与认证参数：

```bash
ad mcp -s https://actiondock.example.com:5177/views/agent -t "$AGENT_TOKEN" --exposure gateway
```

- 远端桥接跳过本机 `servers/<name>.json` 与启动锁，并自动按 `--exposure` 拼接 `/mcp`、`/mcp/flat` 或 `/mcp/gateway`（自动避免重复 `/mcp`）。
- 安全与校验边界：严禁将 `-p`/`-s` 与 `-d`/`-P`/`--all`/`--standalone`/`--data-dir` 混用；非回环明文 `http://` 默认触发 `INSECURE_TRANSPORT` 拦截（仅显式 `--allow-insecure-http` 豁免，内网自签名证书支持 `-k, --insecure`）；若目标服务端不支持 `/mcp/gateway` 返回 404，桥接立即显式报错退出，绝不静默降级至 `flat`；在途 `tools/call` 断链同样严格返回 `SERVICE_RESULT_UNKNOWN` 且绝不重放。

### 挂载本地独立隔离进程（不接入 `local-shared`）

若需要启动与当前客户端生命周期绑定的独立隔离 STDIO 进程（不接入 `local-shared`），须显式传入 `-d, --dir`、`-P, --package`、`--all` 或 `--standalone`（不可与 `-p`/`-s`/`-t`/`-k`/`--allow-insecure-http` 混用）。

#### 挂载当前项目工程及其已锁定依赖

若已在工程中通过 `ad add` 安装依赖包，使用 `-d <dir>`（或配合 `cwd` 传入 `-d .` / `--standalone`），执行引擎会自动加载该工程及其锁定的跨包能力：

```json
{
  "mcpServers": {
    "my-project-tools": {
      "command": "ad",
      "args": ["mcp", "-d", "/absolute/path/to/my-project"]
    }
  }
}
```

#### 全局挂载所有已链接包

对于通过本地克隆并执行 `ad link` 注册的包，可传入 `--all` 参数。
该参数在独立 STDIO 进程中将开发者全局路由表中的所有包暴露给集成开发环境：

```json
{
  "mcpServers": {
    "actiondock-tools": {
      "command": "ad",
      "args": ["mcp", "--all"]
    }
  }
}
```

#### 指定具体包标识或源码目录挂载

通过 `-P <package-id>` 或 `-d <dir>`（或配合 `cwd` 使用 `--standalone`）在独立进程中挂载特定的工具包：

```json
{
  "mcpServers": {
    "github-tools": {
      "command": "ad",
      "args": ["mcp", "-d", "/absolute/path/to/actiondock/examples/github-tools"]
    }
  }
}
```

---

## 常用工具配置文件路径速查

| 客户端 | 配置文件路径 |
| :--- | :--- |
| **Claude Code** | `~/.claude.json` 或项目根目录 `.claude.json` |
| **Claude Desktop (macOS)** | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| **Claude Desktop (Windows)** | `%APPDATA%\Claude\claude_desktop_config.json` |
| **Cursor** | Cursor 内部的 MCP 配置文件 (`~/.cursor/mcp.json`) |
| **Windsurf** | `~/.codeium/windsurf/mcp_config.json` |

---

## 外部 MCP 统一接管

除本地 Action 包外，ActionDock 还可通过 `ad upstream` 将远端 Streamable HTTP 与本机 STDIO 外部 MCP 统一纳管为 `mcp.<name>` 虚拟包，集中实现凭据加密、工具裁剪与审计：

```bash
# 登记远端 HTTP 上游并通过浏览器安全录入加密凭据
ad upstream add github --url https://api.githubcopilot.com/mcp/ \
  --secret-header Authorization=AUTH_HEADER \
  --deny-tool delete_repository --no-sync
ad config set AUTH_HEADER -P mcp.github --browser
ad upstream sync github

# 或从现有 IDE 的 mcpServers JSON 一键脱敏导入
ad upstream import ./mcp.json --dry-run
ad upstream import ./mcp.json
```

- 配置与缓存分离：声明式配置存放于 `~/.actiondock/upstreams.json`（兼容 `mcpServers` 结构，严禁存放同步时间戳或明文密钥）；同步生成的工具元数据缓存存放于 `~/.actiondock/upstream-snapshots/<name>.json`。
- 离线自省与热重连：`ad list`、`ad describe mcp.<name>/<tool>` 与 `ad config list -P mcp.<name>` 基于静态快照离线运行。修改加密凭据后，连接池按配置与凭据摘要自动退役旧连接并重连，无需重启共享服务。
- 传输与桥接安全边界：HTTP 上游默认拒绝非回环明文地址（抛出 `INSECURE_TRANSPORT`，仅显式配置 `allowInsecureHttp: true` 豁免）；STDIO 上游仅向子进程传递最小基础系统路径与显式声明环境，绝不透传宿主全量环境变量；上游反向请求桥接白名单 `allowBridge` 默认仅放行 `["progress"]`。

---

## 多包聚合、检索网关与热换代

### 检索网关模式 (`--exposure gateway`)

`ad mcp` 与 `ad serve` 支持 `--exposure flat`（默认，平铺全部授权工具）与 `--exposure gateway` 两种模式。`gateway` 模式恒定仅注册四个受当前视图 `EffectiveServerPolicy` 约束的正交元工具：

- `search_actions`：按 `query`、`packageId`、`tag` 检索可见动作与规程摘要，内置游标分页（默认每页 20 条，单次上限 50 条），空查询优先返回包级概览与首页条目。
- `describe_action`：查询指定动作的完整入参出参 Schema 与示例。
- `run_action`：按完全限定引用执行目标动作，支持实时进度、日志推送与上游多模态 `content` 原生透传。
- `read_playbook`：读取整包授权范围内的操作规程正文。

### 会话动作的 `sessionId` 参数

第三版清单动作项声明 `session` 角色（`open`、`use`、`close`）的动作经 MCP 暴露时，适配器把会话引用作为独立工具参数处理，不混入业务输入。先调用 `open`，再从成功结果保存 `sessionId`。在同一宿主、同一授权视图与凭据下，将该引用传给 `use` 或 `close`。

- flat 模式：仅 `use` 与 `close` 工具在对外 Schema 合并一个必填字符串参数 `sessionId`，业务根关键字与 `additionalProperties` 约束原样保留。回调在业务输入校验前拆出 `sessionId` 交给执行选项，动作收到的业务输入不含该属性。`open` 与普通动作保持业务 Schema 原样，传入的 `sessionId` 属于业务输入原样透传，不作为会话引用。
- gateway 模式：`run_action` 新增独立 `sessionId` 参数，`use` 与 `close` 必填，`open` 与普通动作携带即拒绝，业务 `input` 原样透传。`describe_action` 对会话动作给出 `sessionId` 用法提示，`search_actions` 对有效角色标注 `session`。
- 例如浏览器动作的平铺工具参数为 `{"selector":"#details","sessionId":"lease-abc123"}`，网关 `run_action` 的参数为 `{"action":"browser/click","input":{"selector":"#details"},"sessionId":"lease-abc123"}`。实际调用使用创建动作的返回值。业务会话引用独立于 MCP 传输的 `Mcp-Session-Id` 请求头。
- 格式：`sessionId` 为 1 到 128 个字符，以字母或数字开头，允许 `.`、`_`、`:` 与 `-`。缺失以 `INVALID_ARGUMENT` 拒绝；非法值在派发前以 `INVALID_ARGUMENT` 拒绝，消息与细节都不回显原值。
- 能力协商：MCP 适配器经远端执行端口转发带 `sessionId` 的请求时，端口先核对目标 `/health` 的 `capabilities.sessionLeases`，必须精确为 `1`。缺失或未知等级以 `PROTOCOL_UNSUPPORTED` 在控制阶段拒绝（`details.reason` 为 `session_leases_unsupported`），健康检查失败为 `NETWORK_ERROR`，两种情况都不发送业务请求，旧服务不会收到有副作用的会话动作。
- 声明与暴露冲突：业务 Schema 已在根层级占用 `sessionId`、Schema 为 `false` 或非对象形态、根层级使用 `$ref` 与组合关键字而无法在 flat 表达时，工具仍按业务 Schema 注册但调用即明确拒绝，错误 `details.phase` 为 `mcp-adapter`，`reason` 细分 `schema-conflict`、`schema-unexpressible`、`role-invalid` 等。MCP SDK 仍先按对外 Schema 校验，宿主继续做业务 Schema 校验。
- 边界：会话引用只负责定位，不构成授权，归属、代次与租约由宿主校验；宿主返回的会话错误原样透传，不自动重发。身份、视图、鉴权、进度与错误信封沿用原契约。完整说明见 [共享执行与任务追踪](shared-execution.md#会话操作与资源租约)。

### 聚合多个目录与持久化工作区

`ad mcp` 与 `ad serve` 的 `-d, --dir <path>` 支持重复传入，每个路径既可指向单个 Action 包目录，也可指向包含多个子包的工作区目录（同时识别源码型 Skill 与普通 Action 包，不要求存在 `SKILL.md`）。显式传入不存在或未发现任何包的路径时立即报错退出，禁止向上回退。重名 Action 会自动附加包名命名空间：

```bash
ad mcp -d ./examples/github-tools -d ./workspace-skills
```

若希望常驻共享服务持续发现并自动热换代某个目录中的源码包，可使用 `ad link <dir> --workspace` 预先登记该工作区目录（即使当前为空目录亦可登记）。

### 挂载全局所有注册包

```bash
ad mcp --all
```

---

## 双代次双向通信与实时推送

ActionDock HTTP 与 MCP 服务端由 `ad serve` 统一承载（仅需暴露 MCP 协议面时可传 `--mcp-only` 关闭 `/api/v2/*`；`@actiondock/mcp` 导出 `createDualEraMcpHttpHandler` 挂载于 `startActionDockServer`），在根路径及 `/views/<view>` 下同时提供 `/mcp`、`/mcp/flat` 与 `/mcp/gateway` 并共享同一 `InMemoryServerEventBus`。适配层基于 `@modelcontextprotocol/server` 同时支持 2026 协议（`subscriptions/listen`、自动 SSE 升级）与 2025 协议（`GET /mcp*` 推送流、与 `(viewName, exposure)` 严格绑定的有状态 `Mcp-Session-Id` 会话池、`DELETE /mcp*` 与工具/资源/提示词全量句柄对账，跨视图或跨暴露模式复用会话返回 403）：

- 实时进度与日志：Action 内部的 `ctx.progress.report(...)` 在客户端提供 `_meta.progressToken` 时自动转发为 `notifications/progress`；`ctx.log.*` 经 `ctx.mcpReq.log` 按会话 `logging/setLevel` 实时推送，业务代码无需改动。
- 动态目录对账：源码包经单宿主 Worker 线程热换代或执行 `ad upstream sync` 后，服务端自动完成句柄对账并推送 `list_changed` 变更通知。
- 长任务与协同取消：客户端发送取消请求时直接触发服务端 `ctx.signal`，中止底层执行与子进程树。
