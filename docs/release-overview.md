本版本让需要长期运行或跨调用保留资源的 Action 共用本机宿主，并把 HTTP 与 MCP 服务收敛到统一入口。新增清单执行策略与资源会话、外部 MCP 统一接管与检索网关、内置 Web 控制台、配置批量录入、现有工具转换与离线发布记录。升级前请先阅读升级需知。

### 升级需知

- MCP 启动入口调整：用 `ad serve --mcp-only` 启动纯 MCP HTTP 服务。原先在项目目录直接运行 `ad mcp` 的配置，请改用 `ad mcp -d .` 保持独立 STDIO 模式；裸 `ad mcp` 现在作为瘦桥接连接或按需启动本机共享实例，不再读取当前目录。
- 第三版清单需要新版运行时：使用 `execution` 或 `session` 声明的包须声明 `schemaVersion: 3`。旧运行时读取第三版清单报 `UNSUPPORTED_MANIFEST_SCHEMA`，旧版清单携带新字段报 `MANIFEST_INVALID`；未使用新声明的项目保持原版本，不需要改写。
- `required` 动作只能由持久宿主执行：本地前台调用、独立 STDIO、目录型入口与测试宿主在业务代码运行前以 `CAPABILITY_UNAVAILABLE` 拒绝，`ad build` 与 `ad export skill --mode node`、`--standalone` 在创建任何产物前拒绝。需要持久宿主的动作改用源码型 Skill 或常驻服务交付；源码型导出与 `ad pack` 原样保留声明。
- 受管服务切换授权来源：`ad serve --managed <name>` 的授权来自独立管理库，需移除 `server.views`、`--views-file`、`--views`、`-P`、`-A`、`--management`、`--token` 与 `ACTIONDOCK_TOKEN` 等静态授权来源，改用 `-d` 选择装载目录。迁移时在控制台预览并导入具名视图的授权，凭据须按使用者重新签发。
- SDK 调用方检查包图字段：`@actiondock/core` 删除 `PackageGraph` 与 `DefaultPackageGraph` 的公共字段 `visiblePlaybooks`。该字段在仓内外均无读取方，如有外部代码使用，请改由包清单的 `playbooks` 声明读取规程。

### 共享执行与资源会话

- 按动作选择执行位置：第三版清单支持包级与动作级 `execution` 声明，取值 `direct`、`prefer`、`required`，有效值依次取动作声明、包声明与 `direct`。`ad run` 据此在前台执行、复用在线实例或按需启动本机共享实例；`ad describe` 展示 `Execution` 行与来源。显式 `--shared` 优先于清单策略与默认 Profile，已选定服务后鉴权失败、版本不符或连接中断均不改投其他宿主。
- 共享实例按需加载、按包换代：`ad serve --shared` 启动 `local-shared`，启动与发现只读清单元数据，首次获准执行时只加载目标包；新版预检通过后切换，旧代次继续完成在途任务。活动归零后经默认 60 秒宽限自退，闲置包释放 Worker 后可在下次调用时重新激活。
- 跨调用保留资源：动作可声明 `session` 角色 `open`、`use` 或 `close`（须同时声明 `required`），常驻宿主通过租约管理浏览器、交互进程等资源。CLI 用 `--session <id>` 续用，HTTP 与 MCP 同样支持；有效租约推迟对应包的换代，`ad serve restart` 在有租约时以 `STORAGE_BUSY` 拒绝并列出受影响包。
- 长任务可离开终端：`ad run --shared --async --request-id <id>` 在服务受理后返回运行编号，`ad runs watch --shared --follow` 跟随日志和进度；`ad runs list`、`show`、`watch`、`cancel` 追加 `--shared` 后只连接已有实例。写操作提交后断链或超时返回 `SERVICE_RESULT_UNKNOWN`，按请求编号在原目标核实，不自动重试。
- 管理常驻服务：`ad serve ps`、`status`、`reload`、`restart`、`stop`、`logs` 查看实例、待装载包、待更新包、租约与换代诊断；`reload -P <package-id>` 只重载目标包；安装新版 CLI 后 `restart` 切换命名服务。
- 策略静态诊断：`ad validate` 对 `direct` 或 `prefer` 动作经 `uses` 到达 `required` 子动作的调用链输出警告并给出三种修复，不改变退出码。

### 统一服务入口与 MCP 网关

- `ad serve` 是全仓唯一的 HTTP 与 MCP 服务端：同一端口提供 `/api/v2/*`、`/mcp`、`/mcp/flat`、`/mcp/gateway` 与 `/views/<view>/mcp*`，支持双代次双向 MCP（2025 与 2026 协议）并推送进度、日志和目录变化；`--mcp-only` 只保留协议端点。`--exposure flat|gateway` 选择默认暴露模式，网关仅注册 `search_actions`、`describe_action`、`run_action` 与 `read_playbook` 四个元工具，按需检索而不必平铺全部工具。
- `ad mcp` 收敛为唯一 STDIO 入口：默认桥接 `local-shared`，`-p`、`-s` 桥接远端服务（含 `/views/<view>`），`-d`、`-P`、`--all`、`--standalone` 启动独立隔离进程，三路互斥、不猜测目标。后端换端口时只重连尚未发出的请求并补发 `list_changed`，在途 `tools/call` 断链返回 `SERVICE_RESULT_UNKNOWN`，不重放。
- 外部 MCP 统一接管 `ad upstream`：`add`、`import`、`sync`、`list`、`remove` 登记 HTTP 与 STDIO 上游，兼容主流客户端的 `mcpServers` 结构并把敏感请求头与环境变量迁入加密配置。外部工具以 `mcp.<name>` 虚拟包出现，可用 `ad describe` 查看契约、用 `ad run` 执行；工具名经确定性归一化，冲突报 `UPSTREAM_TOOL_CONFLICT`。
- 服务运行治理：`--max-execution-time`、`--max-concurrent-runs` 与 `--max-concurrent-runs-per-package` 限制根调用时限与并发，`--shutdown-grace` 控制排空宽限，`--access-log` 输出访问日志；视图支持环境凭据并校验 Profile 可用范围。

### 内置 Web 控制台与受管访问

- `ad serve` 在同一端口提供 `/console/`：`ad console [name]` 打开指定服务的控制台，省略名称时按需启动或复用 `local-shared`；`--no-console` 关闭页面与管理接口，`--console-remote --https --public-url <url>` 以独立 `ACTIONDOCK_CONSOLE_TOKEN` 开启远程管理员访问。
- `ad serve --managed <name>` 以独立管理库提供角色、独立令牌、批量授权、Profile 与 MCP 接入配置复制及操作审计，重启后保留。运行记录保存调用时的令牌名称与角色，受管客户端只能访问自己发起且当前角色允许的运行。
- 控制台复用 Helmx 组件，提供服务状态、运行详情与管理员审计页面。

### 配置批量录入

- `ad config setup` 一次录入多个配置键：`--browser` 在临时回环页面批量录入，`--missing` 只列必填缺失项，终端模式按清单顺序输入并遮罩敏感字段，`--stdin` 从 JSON 对象原子写入一批配置。
- `ad config set <key> --browser` 支持对象与数组录入：有明确字段时按清单声明生成表单与控件，缺少字段模式时用 JSON 录入；已有敏感值不回填。

### 现有工具转换与发布记录

- `ad action import <file>` 把 CLI 或 HTTP 映射、cURL 模板与 OpenAPI 3 JSON 操作转换为可编辑的 TypeScript 原生 Action，登记清单并刷新类型声明。`--dry-run` 预览目标、凭据键与副作用，`--operation` 按 `operationId` 筛选，凭据只引用配置键。
- `ad changelog` 离线显示当前安装版本的发布说明，`--limit` 查看随包保留的近五个版本，`ad changelog <version>` 查看指定版本。

### SDK 与扩展点

- `@actiondock/sdk` 新增 `ctx.runtime` 租约能力类型 `RuntimeAPI`（`acquireLease`、`renewLease`、`releaseLease` 与只读 `session`），并公开导出 `decodeStateKeyLoose`；`@actiondock/core` 的 `RunOptions` 新增 `sessionId`。
- `@actiondock/core` 新增 `upstream` 子路径导出，公开 `SessionLeaseRegistry`、`openManagedAccess` 与 `createNodeProcessManager` 等装配入口；`@actiondock/mcp` 公开上游连接器、连接池与瘦桥接器；`@actiondock/testing` 新增 `FakeUpstreamMcpConnector` 与租约测试替身。

### 稳定性与内部重构

- 宿主按职责拆分为独立协作者，初始化、建图、事务与执行链路迁移异步 IO，状态键解码、错误渲染与运行过滤等收敛为单一事实源；全量文档按受控中文改写。
- 修复有副作用动作超时后未保留未知结果、陈旧锁被其他等待者接管后误报冲突、排空等待提前结束、文件监视与来源摘要的路径规范形不一致等问题；Windows 上测试进程不退出导致 CI 挂死的问题已修复，CLI 冷启动与全量测试耗时下降。
