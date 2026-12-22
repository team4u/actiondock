# Changelog

本文件保留最近 5 个版本。更早的变更请查阅 [GitHub Releases](https://github.com/team4u/actiondock/releases)。

## v2.23.0 (2026-12-22)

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

## v2.22.0 (2026-10-29)

### 本版核心：强制包身份唯一性，冲突不再静默选择

### 设计背景

此前当一个包 ID 同时对应多个真实目录（例如开发仓与安装版同时 `ad link`，或工作区动态新增同 ID 子包）时，框架会在当前工程、注册表登记顺序之间静默选择一个实现继续执行。这种「看起来能跑」的行为掩盖了身份歧义：用户调用的可能并不是自己以为的那份代码，排查时也无从得知还存在另一份同 ID 来源。身份是路由与授权的根基，歧义应当显式暴露而不是被悄悄裁决。

### 核心能力

- 同一完整包 ID 对应多个真实目录时，链接、发现、建图与宿主装载统一以 `PACKAGE_ID_CONFLICT` 拒绝，退出码为 1，错误信息包含两侧目录与所属工作区，并给出可复制的 `ad unlink` 恢复指引；不提供强制覆盖，不按目录、顺序或版本号自动选择。
- 同一真实目录的路径别名（符号链接、junction）自动去重；失效路径与损坏清单不作为有效身份参与冲突判定，避免误报。
- 独立包修改清单 ID 后查询即时生效；注册表在锁内统一同步索引，连续改名、交换 ID 不再覆盖其他有效来源；`ad unlink` 支持按当前完整 ID 或物理路径解除，并清除同来源的全部旧别名，删除后旧记录不复活。
- 包解析完整 ID 精确匹配优先于短名称；同短名不同完整 ID 不构成冲突，无参数与显式路径解析不受无关全局冲突干扰。
- `ad doctor` 新增 `registry.duplicates` 检查：冲突状态下诊断仍可运行并生成报告；损坏清单（含工作区新扫描出的无缓存坏清单）通过宿主告警与 `registry.global` 显式报告，不再静默消失。
- 受限授权诊断（如 `ad serve` 视图白名单）只控制报告对象：白名单外的已链接依赖不再被误报缺失，同时报告不泄漏未授权来源的物理路径。

### 用户收益

- 执行结果可预期：同一包 ID 只有一个有效实现，杜绝「调错代码而不自知」。
- 冲突可自愈：错误信息与 `ad doctor` 直接指出冲突两侧来源，按提示解除多余来源即可恢复；`ad unlink` 在冲突状态下仍可按路径执行。
- 常见运维场景更稳健：切换分支改 ID、工作区动态增删子包、开发仓与安装版并存等场景不再产生幽灵记录或无声丢包。

### 升级需知

- 行为变更：此前「当前工程静默优先」的同 ID 多目录场景，现在会显式报错。升级后如遇 `PACKAGE_ID_CONFLICT`，运行 `ad doctor` 查看 `registry.duplicates`，按指引 `ad unlink` 多余的工作区根目录或独立包目录后重新链接。
- 若重复 ID 位于同一工作区内部，需修正子包清单 ID 或移出多余目录；仅解除并重新链接同一工作区无法消除内部重复。
- 常驻 `serve`、MCP 宿主在修复冲突来源后需重启，以装载修复后的包集合。

## v2.21.0 (2026-10-29)

本版本围绕本地运行依赖自动化与敏感配置安全两条主线演进，同步修复了并发与恢复链路的多个深层缺陷。

### 本地运行依赖自动化

`ad run` 本地链路具备完整的依赖自举能力，无需手工预装即可直接执行：

- 本地 run 支持生产依赖按需冷首装：首次执行时自动定位实际安装根（独立包、workspace 声明归属或链接包），遵循既有锁文件与 packageManager 声明完成生产依赖安装；已有 node_modules 缺包时明确报错不重建，避免破坏现场。
- 新增 `--no-install` 显式禁装开关：禁装时待恢复事务返回 PROJECT_RECOVERY_REQUIRED 且不修改任何文件，适合受控环境。
- 本地动作调用链执行前按需准备依赖：主动作与本地子动作统一准备入口，按根调用合并同一安装目录的在途任务，安装失败与取消信号全程透传，已开始的业务动作不重跑。
- 统一工程包管理器无 Shell 执行底座：原生程序直接执行，npm 标准批处理布局转由 Node 直接加载 npm-cli.js，杜绝 shell 拼接与 DEP0190；依赖冷首装、事务恢复安装、包管理器探测、ad add/remove、ad pack 与 ad test 共享同一执行底座。
- Windows 兼容显著增强：PATH 与 PATHEXT 大小写键按字典序去重，候选路径优先返回小写拼写以匹配磁盘实际，支持项目内 node_modules/.bin/npm.cmd 标准垫片布局。

### 敏感配置安全

- `ad config set <key> --browser` 新增本地页面录入通道：凭据经仅监听 127.0.0.1 随机端口的临时页面录入，不经命令参数与模型对话传递；页面无外部资源、不回填旧值并启用 CSP，严格校验 Host、Origin 与一次性凭据。支持多行凭据与安全显隐，请求体超限后可重试或取消。
- 存储层引入版本迁移框架：旧库的全部历史知识（补列、建表、敏感明文转密文）隔离为可整体删除的迁移文件，包级与全局库首次打开时自动完成结构补齐与敏感明文整键加密，一经加密永不降级；迁移在 BEGIN IMMEDIATE 事务内执行，任何失败整体回滚保持旧库可重试。

### 稳定性与并发修复

- 修复陈旧锁回收时的双重持有：引入所有权仲裁，回收者未亲自创建主锁时不写任何元数据，六子进程真实竞争连续 80 次零失败。
- 修复事务恢复叠加：核心事务入口拒绝叠加未恢复事务，防止旧快照撤销后续已提交的依赖变更。
- `ad run --timeout` 预算统一覆盖建图前事务恢复、冷首装、目标包准备与动作执行全程，准备超时先取消安装并等待清理后返回 ACTION_TIMEOUT。
- ad add 与 ad remove 透传取消信号：Ctrl-C 终止安装进程树、释放工程排他锁并保留 pending 事务，交由下一次允许安装的命令恢复。
- 受管进程终止统一等待收尾并透传清理错误，一次性工程命令等待真实输出关闭，排空超时不再误报成功或遗留后台进程。

### 迁移需知

- `ad config encrypt` 手工迁移命令移除，敏感配置加密在存储首次打开时按声明自动完成，无需人工介入。
- 本地 run 在无任何依赖目录且必需生产依赖未物化时自动触发首装；受控环境请显式携带 `--no-install`。

## v2.20.0 (2026-10-22)

本版本围绕服务授权、配置安全与依赖灵活性三个主题演进，包含一处授权模型破坏性调整。

### 授权模型重构（破坏性变更）

服务端与 MCP 入口的授权语义从「交集 + 短名」统一为「并集 + 全限定名」，并以安全收紧为默认取向：

- 空白名单不再默认全开：`ad serve` 未携带 `-P` 或 `-A` 时不再隐式放行全部动作，需要全量开放时显式传入 `-P '*'`。
- `-P`（包白名单）与 `-A`（动作白名单）从取交集改为取并集，避免两表叠加时意外缩小可用范围。
- `-A` 仅接受 `packageId/actionId` 全限定名，旧脚本中的动作短名将直接报错。
- 单动作授权的包仅返回最小元数据，不再隐式推导规程、doctor 与管理能力，`runs/clear` 清理范围同步收紧。
- `ad mcp` 改为在命令入口即完成授权决策，全量开放需显式 `--all`。

升级前请复查全部 `-P`、`-A` 与 views 授权声明，确认新默认行为符合预期。

### 配置与状态写入增强

`ad config set` 与 `ad state set` 支持扁平赋值与标准输入字段绑定：`--` 后的 `path=value` 写入字符串，`path:=json` 严格按 JSON 解析；`--stdin` 读取完整值，`--stdin-field` 将管道原文绑定到指定顶层字段。密码可引用环境变量、正文可先取自文件再补充字段，明文不再进入命令历史。`state set` 首次支持 `--stdin`，独立运行入口行为与主链一致。

### 配置声明与脱敏视图

配置声明支持单星号通配模板（如 `MYSQL_*`），一条声明即可覆盖多实例；脱敏粒度细化到字段级，`ad config get` 与 `ad config list` 对敏感对象局部掩码并返回 `redactedPaths` 标记；schema 视图为模板单列 TEMPLATE 列；`ad run -c KEY:=json` 支持严格 JSON 覆盖。同时移除 `ad config get/list` 的 `--reveal` 与 `--show-secrets` 参数（它们此前也从不回显明文，仅输出提示），需要原值请在 Action 内通过 `ctx.config.get` 读取；`ad profile` 的 token 查看属本地凭证通道，保持不变。

### 动作命名绑定

动作命名绑定支持同一次运行内混排本地与远端依赖：在 `.actiondock/bindings.json` 中声明 primary、fallback、default 等绑定，业务代码通过 `ctx.actions.invoke(ref, input, { binding })` 显式选择目标，源码与 `uses` 声明保持不变；绑定缺失直接报错，不做隐式回退。测试侧新增 `MockActionInvoker` 供依赖注入模拟。

### 配置来源契约统一

配置 `source` 字段收窄为 override、package、global、env、default 五值加 null，移除 project 与 remote 别名，消费 `--json` 输出的脚本需适配；远端配置协议仅接受 configViewVersion 1，旧服务端响应将报 `PROTOCOL_UNSUPPORTED`，涉及远端连接的场景需两端同步升级。

### 迁移需知

- 复查所有 `ad serve` 与 `ad mcp` 的授权参数，空白名单场景需显式补齐 `-P '*'` 或具体授权项。
- `-A` 参数迁移为 `packageId/actionId` 全限定名。
- 校验配置 `source` 相关的脚本兼容性。
- 远端配置场景确保客户端与服务端同步升级。

## v2.19.0 (2026-10-14)

### 核心特性与业务背景

本版本重点增强了任务运行记录的管理端可观测性与精细化检索能力，面向管理控制台、监控看板以及长期任务审计等高频查询场景，提供了开箱即用的多维过滤与分页总数元数据能力：

- 来源通道精准过滤：ad runs list 新增 --channel 原生选项，支持精准按 http 或 mcp 等入口通道筛选任务执行记录，本地命令行无来源记录保持干净隔离。
- 状态与时间区间检索：新增 --status（如 success、failed、running）以及 --since、--until 时间区间检索，直击线上故障排查与在途任务监控诉求。
- 分页游标与总数元数据：新增 --offset 配合 -n, --limit 补齐表格翻页能力；新增 --with-total 选项，在 --json 机器模式下输出包含总记录数、当前页条目、偏移与限额的结构化分页信封，且未传该参数时保持纯数组输出向下兼容。
- 树状调用追踪与视图隔离：新增 --root-run-id 与 --parent-run-id 支持快速检索复杂长任务级联执行树；新增 --view 协同服务端虚拟视图提供租户视角隔离。
- 核心引擎全链路下推：SQLite 存储层利用原生 json_extract 函数实现条件过滤与总数统计下推，贯通 PackageRuntime、ActionDockHost、HTTP 路由 /api/v2/runs 与 fetchRemoteRuns 远端客户端，避免大批量历史记录加载到内存造成的性能损耗。
