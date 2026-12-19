本次更新让需要长期运行或跨调用保留资源的 Action 可以共用本机宿主。普通脚本仍可直接在前台运行。有现成的 MCP 服务、CLI 或 HTTP API 时，可以通过统一的 Action 入口提供给调用方。

### 升级需知

- **MCP 启动入口调整。** 用 `ad serve --mcp-only` 启动纯 MCP HTTP 服务。原先在项目目录运行 `ad mcp` 的配置，请改用 `ad mcp -d .` 保持独立 STDIO 模式。裸 `ad mcp` 现在连接或按需启动本机共享实例。
- **第三版清单需要新版运行时。** 使用 `execution` 或 `session` 的包需声明 `schemaVersion: 3`。需要持久宿主的 `required` 动作可通过源码型 Skill 或常驻服务交付。一次性入口会在执行前拒绝这类动作。
- **SDK 调用方检查包图字段。** `@actiondock/core` 删除 `PackageGraph.visiblePlaybooks`。若使用了该字段，请从包清单的 `playbooks` 声明读取规程。

### 共享执行与资源会话

- **按动作选择执行位置。** 清单支持 `direct`、`prefer` 和 `required`。`ad run` 据此选择前台执行、复用在线实例或按需启动本机共享实例。用 `ad link <path>` 登记包后，也可以通过 `ad run <action> --shared` 显式选用共享执行。
- **下次调用可以接着操作同一资源。** 动作声明 `open`、`use` 或 `close`，常驻宿主通过租约管理浏览器、交互进程等资源。CLI 通过 `--session` 传递会话引用，HTTP 与 MCP 也可续用。有效租约会推迟对应包的换代。
- **按需加载、按包换代。** 共享实例在首次获准执行时加载目标包。新版预检通过后切换，旧代次继续完成在途任务。用 `ad serve status`、`reload`、`restart` 或 `logs` 查看和管理运行情况。
- **长任务可离开终端。** `ad run --shared --async` 在服务受理后返回运行编号。用 `ad runs watch --shared --follow` 跟随日志和进度。写操作提交后若中断且结果无法确认，系统返回 `SERVICE_RESULT_UNKNOWN`，可用请求编号在原目标核实。

### MCP 接入与工具检索

- **集中管理外部 MCP。** `ad upstream` 支持登记或导入 HTTP 与 STDIO 服务、加密保存凭据，以及同步工具清单。外部工具以 `mcp.<name>` 虚拟包出现，调用方可用 `ad describe` 查看契约，用 `ad run` 执行。
- **按需检索工具。** `ad serve` 同时提供可平铺工具的 `/mcp/flat` 和按需查找的 `/mcp/gateway`。网关提供检索、详情、执行和规程读取四个入口。HTTP MCP 支持 2025 和 2026 协议，并可推送进度、日志和目录变化。

### 服务管理与配置录入

- **在浏览器管理接入。** `ad console` 打开服务控制台。`ad serve --managed <name>` 可按角色授权，为成员签发独立令牌，复制 Profile 和 MCP 接入配置，并查看操作审计。
- **一次录入多个配置键。** `ad config setup --browser` 提供批量表单，`--missing` 筛选必填缺失项，也可以用 `--stdin` 原子写入一批配置。`ad config set <key> --browser` 可录入对象，按清单展示字段及相应控件。

### 现有工具转换与版本查询

- **把已有工具转成原生 Action。** `ad action import` 从 CLI 或 HTTP 映射、cURL 模板、受支持的 OpenAPI 3 JSON 操作生成可编辑的 TypeScript，并更新清单和类型。先用 `--dry-run` 查看目标、凭据键和待生成的动作。
- **离线查看发布说明。** `ad changelog` 显示当前安装版本的说明，`ad changelog --limit 5` 查看随包携带的近五版记录。
