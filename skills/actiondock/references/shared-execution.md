# 参考手册：共享执行、任务追踪与包升级

本参考手册面向装载了源码型技能的智能体与开发者。它说明三种调用形态各自的执行位置、按清单策略路由与显式共享调用的命令契约、后台任务追踪、执行策略声明、实例复用与按包升级的处理方式，以及已交付的会话引用传输契约。会话指南说明如何在同一宿主中创建、续用和关闭受管进程。

---

## 三种调用形态与执行位置

| 调用形态 | 典型入口 | 执行位置 | 是否产生后台进程 |
| :--- | :--- | :--- | :--- |
| 普通源码调用 | `ad run <pkg>/<action>`，动作为 `direct` 或旧清单 | 当前进程前台原地执行 | 否 |
| 服务动作 | `ad serve` 的 HTTP、MCP 端点，或 `--profile`、`--server` 远端目标 | 已选定的那个宿主 | 由该宿主自身生命周期决定 |
| 共享调用 | `ad run <pkg>/<action>`（动作为 `prefer` 或 `required`，按策略路由）与显式 `--shared`，以及 `ad runs ... --shared` | 当前用户环境的 `local-shared` | `required` 或显式 `--shared` 在实例缺席时按需拉起；`prefer` 不启动 |

- 普通源码调用保持前台零后台残留承诺。`direct` 与旧清单不探测共享服务，实例在线也不会访问健康端点。本地最终在前台执行时仍拒绝单独使用 `--async`，提示显式选择常驻目标。
- 服务动作在已选定宿主内校验并执行，不再向本机寻找第二个服务。显式远端目标与 `mcp.*` 不读取本机清单，也不启动本机服务。
- 共享调用只接受当前 `ACTIONDOCK_HOME` 下已登记的唯一包来源。普通工程目录、临时路径、同名包或客户端提供的文件路径都不能动态注入服务。

### 一次调用如何选择宿主

先确定用户指定的环境，再只对本地拓扑求值 `resolveExecutionPolicy`（来源依次为 `-P`、当前工程、注册表中的唯一包）。决策先于依赖安装、数据库写入与业务请求，且只读取清单元数据与注册表。

| 输入或有效策略 | 有合格的共享实例 | 确认没有实例 | 实例状态不明或拒绝访问 |
| :--- | :--- | :--- | :--- |
| 已解析为远端目标 | 在原目标执行 | 在原目标执行 | 报告原目标错误 |
| 本地 `direct` 或旧清单 | 前台执行，不探测共享服务 | 前台执行 | 前台执行 |
| 本地 `prefer` | 复用共享服务，不对齐、不替换 | 前台执行，不启动服务 | 报错，保留诊断 |
| 本地 `required` | 复用共享服务 | 启动后执行 | 报错，不改投本地 |
| 本地显式 `--shared` | 复用共享服务 | 启动后执行 | 报错，不改投本地 |

- `prefer` 在自定义数据目录或包未登记（且无身份冲突）时直接前台执行；已登记时严格探测，实例在线且能力恰为 `1` 才复用，缺席前台且不启动，记录损坏、不可复用、实例不符等阻塞按诊断报错，排空时在剩余预算内等待替换实例，超时按控制阶段 `ACTION_TIMEOUT` 报告。
- `required` 在自定义数据目录下于启动前以 `INVALID_ARGUMENT` 拒绝，提示改用独立服务；未登记返回 `PACKAGE_NOT_FOUND` 并提示 `ad link`，不自动登记也不启动；已登记时复用、对齐或冷启动，并可直接追加 `--async --request-id <id>`，无须 `--shared`。
- 显式 `--shared` 优先于清单策略与默认 Profile。已选定服务后，鉴权失败、版本不符、包不可见、连接中断均不改投其他宿主，一笔写入只向一个目标提交一次。
- 控制阶段错误自带结构化提示，`details` 含 `packageId`、`actionId`、`execution`、`executionSource` 与可用的 `instanceId`，`phase` 为 `control`，错误引导优先采用抛出方提示，不把令牌或动态地址写进可复制命令。

---

## 登记范围与视图权限

`ad link` 登记源码位置，HTTP 与 MCP 视图决定客户端能看到和调用哪些动作，执行策略决定调用落在哪个宿主。三者分别检查，任何一项都不能替代另一项的授权。

- 单包登记：`ad link "<skill_root>"`。适合从任意工作目录复用的单个技能。
- 工作区登记：`ad link "<trusted-workspace>" --workspace`。仅在工作区内所有包都可信、且允许按现有共享视图暴露时使用。解除整个工作区会影响其中所有包。
- 共享调用只认登记来源。当前工程与已登记包同 ID 不同源时返回 `PACKAGE_ID_CONFLICT`，不回退到当前目录执行。短名命中多个包时要求使用完整包 ID。
- 登记不等于可见。`local-shared` 默认视图在未缩窄授权时允许全部已加载包；若通过 `server.views` 或 `-P`、`-A` 缩窄了授权，未授权的包或动作在共享调用时返回 `PACKAGE_NOT_ALLOWED` 或 `ACTION_FORBIDDEN`。修正授权属于服务配置，不能靠重新登记解决。
- `--shared` 只使用共享实例的登记凭据，忽略 `ACTIONDOCK_TOKEN`、`ACTIONDOCK_SERVER_URL` 与默认 Profile 等远端目标环境变量。不要把令牌或动态端口写进可复制的命令。
- 需要独立凭据、不同权限或不同数据目录的工作负载，使用独立用户环境或显式部署并绑定 Profile。只更改服务名称不能隔离数据和凭据。

---

## 共享调用命令契约

```bash
# 按清单策略路由：required 复用或按需启动共享实例，可直接异步提交
ad run downloader/download --async --request-id job-42 -- url=https://example.org/file

# 显式选择共享实例，同步调用保持现有输出与退出码
ad run mysql/query --shared -- sql='SELECT 1'

# 查询、等待与取消只连接已有实例
ad runs watch --shared --request-id job-42
ad runs show "$RUN_ID" --shared
ad runs cancel "$RUN_ID" --shared
```

- 互斥关系：`--shared` 与 `--profile`、`--server`、`--token`、`--insecure`、`--allow-insecure-http` 及 `--data-dir` 互斥。冲突在启动服务、安装依赖与发送业务请求之前以退出码 2 拒绝。`--shared` 配合 `-P` 只接受已登记的包 ID，不接受路径。显式 `--shared` 优先于目标地址环境变量及当前默认 Profile。
- 自定义数据目录禁止自动复用默认实例。需要独立数据目录时显式执行 `ad serve --data-dir <path>`，再用 `--profile <name>` 或 `--server <url>` 选择。共享端也要证明自己使用默认数据目录，不能只依据服务名称推断。
- 引用必须能定位到包：使用 `<packageId>/<actionId>` 或 `-P <package-id>`。未登记的包返回 `PACKAGE_NOT_FOUND`，提示执行 `ad link`，不会把当前目录自动登记。`mcp.*` 虚拟包不是已登记的源码包，按既有连接器调用，去掉 `--shared`。
- 能力放行：`/health` 的 `capabilities.sharedExecution` 必须精确为 `1`。该标记仅在以 `--shared` 启动、使用默认数据目录且热换代未关闭的实例上发布。缺失或为未知等级时，CLI 在发送业务请求前以 `PROTOCOL_UNSUPPORTED` 拒绝，不改投本地。实例已是当前安装版本却缺能力时只能升级安装；旧版本实例按提示执行 `ad serve restart local-shared` 或停启一次。
- 时间预算：从解析共享目标开始建立截止时间，等待启动锁、确认版本、来源核对、请求发送与同步等待共用剩余预算。预算在业务提交前耗尽时返回 `ACTION_TIMEOUT`，`details.phase` 为 `control` 并注明动作未提交。
- 异步票据：终端正常退出不取消任务。`--json` 输出 `ok`、`runId`、`status` 与非敏感的 `target`（`name`、`instanceId`、`packageId`）。受理不等于业务成功。
- 发现阶段只有注册记录缺失或确认原进程已失效才允许按需拉起。记录损坏、非回环地址、进程存活但验活超时、实例不符或标记为不可复用时一律拒绝而不视为缺席，不覆盖记录、不启动第二个实例，错误码为 `SERVER_ERROR`、`STORAGE_BUSY` 或 `UNAUTHORIZED`，`details.reason` 区分原因。

---

## 任务追踪与结果边界

- `ad runs list`、`show`、`watch`、`cancel` 追加 `--shared` 后只连接已有实例，不触发启动、升级或重发。实例已退出时返回 `UPSTREAM_UNAVAILABLE`。
- 已持久化的历史记录仍可按本机环境读取：包已登记且使用默认数据目录时，执行 `ad runs show <runId> --profile local -P <package-id>`。取消只能发送给持有任务的在线实例。清理历史记录沿用现有管理权限。
- 实例处于排空或版本切换时，命令在剩余预算内等待已知替换实例；超时返回 `SERVICE_CLOSED`。不能确认替换实例时返回诊断，禁止抢占端口。
- 实例已被替换时，可在同一数据目录核对持久化记录，不能把新实例视为原任务仍在运行的证明。

| 边界 | 可确定的事实 | 处理 |
| :--- | :--- | :--- |
| 业务请求尚未派发 | 本次动作没有提交 | 返回具体的参数、就绪、取消或超时错误，可修正后重试 |
| 收到可信拒绝或终态 | 目标已明确返回结果 | 原样保留错误码、标识和修复提示 |
| 已发送，断链、超时或回执不可验证 | 不能判定是否产生副作用 | 返回 `SERVICE_RESULT_UNKNOWN`，按提示执行 `ad runs watch --shared --request-id <id>` 查询，禁止重发或本地补跑 |
| 异步票据已返回 | 服务已受理 | 按原目标查询、等待或取消，禁止把受理当作业务成功 |

- 错误详情区分失败阶段：`details.phase` 为 `control` 表示业务请求尚未派发，`load` 表示包加载或依赖准备失败，业务阶段沿用原有错误码。控制阶段失败时不引导反查一个不存在的业务任务。
- 查询等待超时不等于任务取消。中断 `ad runs watch` 只关闭订阅。

---

## 按需加载与依赖准备

- 共享服务先读清单、规程和授权范围，构建可查询的目录。启动、`ad list`、`ad describe` 与 MCP 工具发现不导入业务模块。`ad serve status --json` 的 `pendingPackages` 列出已登记但尚未首次加载的包。
- 首次获准执行时只加载目标包：按包和代次合并并发加载，准备 Worker、预检源码、建立运行时，然后发布可执行代次。并发首次调用同一目标包只初始化一个代次。未声明完整元数据的旧包沿用原有发现规则。
- 首次加载失败只影响该包，诊断保留在 `ad serve status` 的 `reloadFailures` 与 `ad serve logs`，修复后可直接重试。已激活包升级时先预检新代次，成功才切换，失败保留旧代次及诊断。
- 服务端执行默认要求依赖已就绪。共享调用路径不修改源码目录，也不向调用方开放触发安装的能力。新技能接入时，在获得安装授权后于技能目录按项目锁文件与包管理器手动准备依赖，例如 `cd "<skill_root>" && npm install --omit=dev`。
- 缺依赖或有未恢复事务时，在业务代码运行前返回 `DEPENDENCIES_NOT_READY` 或 `PROJECT_RECOVERY_REQUIRED`，`details.phase` 为 `load`，并指明包与修复指引。`--no-install` 与 `ACTIONDOCK_AUTO_INSTALL=false` 的禁装限制对智能体保持有效，不得为了安装依赖先在本地执行一次业务动作。
- 技能升级不触发全局 npm 安装。服务读取自己的环境与配置，请求仅携带允许的业务配置覆盖，不转发调用终端的整份环境。

---

## 执行策略声明

源码包在 `actiondock.json` 中声明执行要求。只有使用新声明的包才采用 `schemaVersion: 3`，未使用声明的项目保持原版本，不批量改写。

```json
{
  "schemaVersion": 3,
  "id": "browser",
  "name": "浏览器自动化",
  "version": "1.1.0",
  "execution": "required",
  "actions": {
    "open": { "entry": "actions/open.ts", "description": "创建浏览器会话" },
    "parse-html": {
      "entry": "actions/parse-html.ts",
      "description": "解析已有 HTML",
      "execution": "direct"
    }
  }
}
```

| 有效策略 | 含义 | 调用方式 |
| :--- | :--- | :--- |
| `direct` | 默认值。本地 CLI 前台执行，仍可由已获授权的 HTTP 或 MCP 宿主执行 | `ad run <pkg>/<action>` |
| `prefer` | 两条路径下权限、数据来源和业务结果一致时优先复用兼容的共享实例；确认缺席才前台执行 | `ad run <pkg>/<action>` 正常调用即按策略路由；需要异步提交时显式追加 `--shared` |
| `required` | 必须由具备共享执行能力的宿主执行，任何入口都不能绕过 | `ad run <pkg>/<action>` 按策略自动复用或按需启动共享服务，可追加 `--async --request-id <id>`；显式 `--shared` 同样可用 |

- 有效值依次取动作声明、包声明、`direct`。`ad describe <pkg>/<action>` 展示 `Execution` 行，例如 `Execution: required (declared on package)`；`--json` 载荷携带 `execution` 与 `executionSource`（`action`、`package`、`default`）。查询不启动服务，也不导入实现。
- 包级与动作级使用同一个可选枚举。显式无效值、空值、错误类型或旧版清单携带新字段均报 `MANIFEST_INVALID` 并定位字段路径；旧运行时读取第三版清单报 `UNSUPPORTED_MANIFEST_SCHEMA`，不导入动作。
- `prefer` 适用于权限、数据来源和业务结果一致的动作。依赖调用终端当前目录、临时环境变量或进程内状态的动作不适合该策略。服务状态不明或拒绝访问时明确报错，不改投本地。
- `required` 在一次性宿主中于业务代码执行前以 `CAPABILITY_UNAVAILABLE` 拒绝，`details.reason` 为 `persistent-host-required`，`capability` 为 `sharedExecution`，并附 `callChain` 与修复指引。一次性宿主包括本地最终为前台的调用、独立 STDIO、Node 目录型入口与测试宿主。持久宿主指能在当前调用结束后继续承载后续请求的服务，`ad serve` 常驻服务注入该能力，不接受请求方自报。
- 宿主内子调用遵循同一规则：一次性父动作通过 `ctx.actions.invoke` 调用 `required` 子动作时在派发前拒绝，父动作已产生的副作用不回滚也不重跑。作者应把父动作一并声明为 `required`，或为该依赖配置明确的远端绑定。显式绑定到远端的子调用继续经原绑定执行，由远端独立校验。
- `ad validate` 对可静态确定的本地依赖给出 warning：有效策略为 `direct` 或 `prefer` 的本包动作经 `uses` 到达 `required` 子动作时，在既有 `results[].warnings` 中输出最短调用链、声明位置与三种修复（父动作声明 `required`、绑定远端 Profile、以 `ad run <id> --shared` 运行）。`prefer` 起点注明仅在无共享实例时前台。warning 不改变退出码；`required` 起点与 `required` 之后的链路不提示；针对 `ad validate <id>` 只报告该动作。可达不代表运行时必然执行。校验不导入动作、不安装依赖、不启动服务，旧版清单与无 `required` 的项目零变化。
- 构建器在单次执行交付中拒绝承载 `required` 动作：`ad build`、`ad export skill --mode node` 与 `--standalone` 在创建任何产物前报 `CAPABILITY_UNAVAILABLE`，`details.phase` 为 `build`，并列出动作、声明位置与调用链（每个动作最多 10 条，超出标记 `chainsTruncated`）。`ad build` 与 `ad export skill` 原样透出该结构化错误信封，规划期的 `ActionDockError` 按既有映射以退出码 2 结束，`BuilderError` 保留原错误码并加前缀。源码型导出与 `ad pack` 保留原声明，不升级旧版清单，也不降级第三版。导出模板只在最终选中动作包含 `prefer` 或 `required` 时输出「执行要求」。

---

## 会话操作与资源租约

跨调用保持的资源（浏览器、交互式进程）通过租约固定在共享服务的当前包代次上。动作在第三版清单中声明会话角色，宿主在业务代码执行前校验角色、身份与租约，CLI 与 MCP 只负责传入会话引用。

### 清单声明与元数据

- 清单声明：仅 `schemaVersion: 3` 的动作项可声明 `session: "open" | "use" | "close"`，声明时有效 `execution` 必须为 `required`，否则报 `MANIFEST_INVALID`。`use` 与 `close` 的业务 `inputSchema` 不得在根 `properties` 或 `required` 中占用 `sessionId`，该名称保留给 MCP 对外参数。包级不声明 `session`。源码导出、复合导出、裁剪与 `ad pack` 原样保留该字段。
- 元数据：`ad describe` 对已声明动作展示 `Session` 行（`open (creates a session)`、`use (continues an existing session)`、`close (releases an existing session)`），`--json` 载荷携带 `session`。旧清单、内存注入动作与外部 `mcp.*` 虚拟包不带该字段。字段只描述清单角色，宿主是否具备会话能力以 `capabilities.sessionLeases` 为准。
- 能力协商：`/health` 的 `capabilities.sessionLeases` 必须精确为 `1`，仅在宿主持有会话租约表时发布，不能由 `sharedExecution` 推断。客户端在发送带会话引用的请求前先核对 `/health`（不跟随重定向），缺失或未知等级以 `PROTOCOL_UNSUPPORTED` 在控制阶段拒绝（`details.reason` 为 `session_leases_unsupported`），不发送业务请求。

### 创建、续用与关闭

```bash
# 创建会话：从成功结果保存 data.sessionId
ad run browser/open --json

# 续用同一会话
ad run browser/click --session "$SESSION_ID" -- selector='#details'

# 任务结束后关闭
ad run browser/close --session "$SESSION_ID"
```

- `open` 不接收会话引用。动作经 `ctx.process.start` 创建受管进程后调用 `ctx.runtime.acquireLease` 取得租约，把 `leaseId` 作为业务会话标识（通常为 `sessionId`）返回；宿主在运行收尾时清理本次运行创建且未交付的进程，失败交付同时释放未交付的租约，交付结果未知由期限兜底。
- `use` 与 `close` 必须以 `--session <id>` 传入 `open` 返回的会话引用。CLI 在解析目标与冷启动之前校验引用格式（1 到 128 个字符，以字母或数字开头，允许 `.`、`_`、`:` 与 `-`），并按本地清单角色前置校验：`use`、`close` 缺少 `--session`，或 `open` 携带 `--session`，在连接或启动之前以 `INVALID_ARGUMENT`（`details.sessionRole`）拒绝。显式 `--shared` 与按策略进入共享实例的调用共用同一校验。
- 续用只连接已有实例：带 `--session` 的调用不冷启动、不对齐。实例缺席时返回 `UPSTREAM_UNAVAILABLE`，需要重新创建会话，会话不跨实例重启或替换存活。最终为前台一次性进程的目标在执行前以 `INVALID_ARGUMENT` 拒绝，提示 `--shared`、`--profile` 或 `--server`；显式远端目标由传输层核对能力并把引用随请求顶层传输。`--async` 可与 `--session` 组合。框架的诊断与错误详情不会回显会话引用。
- 续用时宿主校验：角色来自已校验清单；主体由服务按已鉴权视图与真实凭据派生，同视图的 HTTP 与 MCP 同值、不同视图隔离、匿名拒绝；`use` 必须命中当前活动代次，`close` 可以关闭已退役代次上的会话。校验通过后在同一固定代次内原子登记在用并注入只读 `ctx.runtime.session`，执行工厂再次核验归属。续用命中尚未首次加载的包时按 `NOT_FOUND`（`generation-not-active`）拒绝且不触发按包加载。

### 会话失效与恢复边界

| 情况 | 错误 | 处理 |
| :--- | :--- | :--- |
| 持有会话的实例不在 | `UPSTREAM_UNAVAILABLE` | 核实上次操作后，重新执行 `open` |
| 会话不存在，或归属、视图不符 | `NOT_FOUND`（`session-not-found`） | 核对是否使用原视图与凭据。原会话已丢失时创建新会话 |
| 已关闭、过期、进程退出或失败、正在关闭 | `INVALID_STATE`（如 `released`、`expired`、`process-exited`、`process-failed`、`closing`） | 正在关闭时等待结算。会话已失效时先核实上次操作结果，再创建 |
| 原代次已退役 | `INVALID_STATE`（`generation-retired`） | 同一主体仍可用配套 `close` 动作尝试释放资源 |
| 匿名或身份不可区分 | `ACCESS_DENIED`（`principal-unavailable`） | 用创建会话时的同一视图与凭据续用 |
| 宿主非持久或未持有租约 | `CAPABILITY_UNAVAILABLE`（`session-leases-unavailable`，HTTP 424） | 改用 `ad run <action> --shared` 或部署常驻服务 |
| 实例版本过旧 | `PROTOCOL_UNSUPPORTED`（`session_leases_unsupported`，HTTP 501） | 升级后切换实例 |

- 同一 `requestId` 更换会话引用返回 `IDEMPOTENCY_CONFLICT`；命中回放返回原票据，不会第二次拉起资源。进程或宿主崩溃后不能凭持久化标识复原句柄，持久化运行记录不能重建会话。显式停止允许终止会话，不保证跨重启恢复。禁止把后续点击、提交等动作自动转发到新会话。

### 换代、升级与运维

- 有效或清理中的租约计入空闲统计，归零后才重新计时。同包发布新版时保留当前代次并记录待更新版本（`ad serve status --json` 的 `pendingUpdates`），允许原会话续用与关闭，拒绝创建新租约。带新摘要的普通调用返回 `ACTION_PACKAGE_VERSION_CONFLICT` 并附待更新信息；续用请求只有在请求版本与摘要恰等于已记录的待更新版、来源一致且宿主验明会话后，才按原代次受理。最后一份租约释放后再预检和切换，其他包照常更新。
- `ad serve restart` 在有租约时以 `STORAGE_BUSY` 拒绝并列出受影响包的活跃与清理中计数，提示先关闭会话；自动升级在运行、准备中任务或租约任一未结算时延期，归零后复核切换。停机先封闸排空、清理租约与受管进程再退出；Worker 崩溃按包的实际运行代次撤销租约。
- `ad serve status --json` 的 `leases` 给出按包实例与代次聚合的 `active`、`closing`、`suspension` 与 `lastCleanupFailure`，不含会话标识与凭据。释放结果 `released` 为 `false` 表示停止失败，诊断由宿主保留，不虚报已释放。

### REST 与 MCP 传输入口

- REST：同步 `run` 与异步 `start` 的请求体顶层 `sessionId` 在令牌、视图与白名单鉴权之后受理。非法形态返回 400 且不回显原值；嵌套在 `execution` 内返回 400 以免静默忽略；无角色动作携带引用返回 400 `INVALID_ARGUMENT`（`session-not-declared`）；未接线租约的服务返回 501。共享 `sharedTarget` 路径同样透传。
- MCP：flat 模式仅为 `use` 与 `close` 工具在对外 Schema 合并必填字符串参数 `sessionId`，回调在业务输入校验前拆出该参数交给执行选项，动作收到的业务输入不含会话引用；`open` 与普通动作保持业务 Schema 原样。gateway 的 `run_action` 提供独立 `sessionId` 参数，`use` 与 `close` 必填，`open` 与普通动作携带该控制参数时会被拒绝。`describe_action` 给出用法提示，`search_actions` 对有效角色标注 `session`。声明与暴露方式冲突或不可表达时，工具仍按业务 Schema 注册但调用即明确拒绝，错误 `details.phase` 为 `mcp-adapter`。
- 宿主返回的会话错误原样透传，不自动重发；MCP 挂载方式见 [consumer.md](consumer.md)，错误码见 [troubleshooting.md](troubleshooting.md)。

### SDK

`ctx.runtime` 由宿主在已验明身份后装配，一次性宿主与未注入能力时该属性不存在。动作只用它取得、续期与释放租约，签名与示例见 [developer.md](developer.md) 与 [process-execution.md](process-execution.md)。

---

## 实例复用与版本对齐

| 发现结果 | 进入共享实例的 `ad run`（`required` 与显式 `--shared` 允许启动与对齐） | `ad runs ... --shared`（只连接） |
| :--- | :--- | :--- |
| 注册记录不存在，或确认原进程已失效 | 持启动锁重新读取并验活，确认已死的旧记录只按原实例清理后冷启动 | 返回 `UPSTREAM_UNAVAILABLE` |
| 记录有效且可复用 | 核对回环地址、实例身份、服务能力与就绪状态后取得连接 | 取得连接 |
| 记录损坏、进程存活但验活超时、实例不一致、禁止复用 | 拒绝覆盖记录或启动第二个实例，提示检查 `ad serve ps` 与服务日志 | 同左 |
| 已进入排空或版本切换 | 在剩余预算内等待已知替换实例 | 同左，超时返回 `SERVICE_CLOSED` |

- `prefer` 只做探测：记录缺失或原进程已失效即前台执行且不启动，记录有效且能力齐全才复用，不申请版本对齐。
- 冷启动沿用 `ad serve --shared --auto-idle`，后台启动只传递宿主运行所需的环境配置，不把首个调用者的远端目标、一次性凭据和临时配置带给其他技能。同一用户环境并发冷启动只产生一个实例，一个等待者取消不影响其余请求。
- 版本对齐只针对自动拉起的同主版本旧稳定版申请升级，在途任务归零后切换。手动实例、跨主版本及预发布版保持人工管理。版本不同但能力齐全时允许复用，需要的新能力缺失时在发送业务请求前报错。
- 默认 `ad mcp`、显式 `--shared` 与按策略进入共享实例的 `required` 调用可以申请版本对齐；`prefer` 只探测，不对齐、不替换。禁止仅凭版本大小推断协议支持，放行依据只有 `capabilities.sharedExecution` 的精确等级。

---

## 按包升级与换代

- 版本巡检在请求节流下（默认不小于 2 秒）发现包版本或清单摘要变动、挂载目录增删时触发换代。需要立即生效时执行 `ad serve reload -P <package-id>`，只重载目标包；独立开发服务可使用 `--reload dev`。
- 仅修改实现文件而不变更清单时摘要不会变化。发布源码技能要提升包版本。待换代期间，带新清单摘要的请求不会静默命中旧实现：服务在受理前对目标包做一次串行刷新，刷新失败、包已移除或仍不匹配时返回 `ACTION_PACKAGE_VERSION_CONFLICT`（`details` 含 `requested` 与 `loaded`）或 `PACKAGE_ID_CONFLICT`，本次执行不返回旧结果。
- 单包新代次预检失败时保留旧代次并记录诊断，其他包照常更新。修复依赖或恢复匹配的源码与清单后定向重载。新摘要请求不能借旧代次成功。
- 同一路径升级技能：更新源码与依赖后发布新的包版本，由巡检触发换代。路径改变时先用 `ad doctor` 确认冲突来源，按原路径解除多余登记后再链接新目录。
- 日常排查先区分运行的是旧 CLI、旧服务还是旧包：`ad --version` 查 CLI，`ad serve status --json` 查实例、`pendingPackages`、`sharedExecution` 与 `reloadFailures`，`ad serve logs` 补充启动与换代失败原因。

---

## 空闲退出与升级

- 按需拉起的 `local-shared` 在通知长流连接、在途请求与运行任务全部归零后，经默认 60 秒宽限优雅退出。首次包准备计入活跃计数。需要调整宽限期时先手动执行 `ad serve --shared --auto-idle <duration>` 启动，后续调用复用已在线实例。
- 新 CLI 申请自动升级时，在途任务存在则登记延期，任务归零后复核安装版本、实例与启动锁，再关闭旧实例。
- 显式 `ad serve stop` 进入排空状态，拒绝新根调用并等待已有任务在 `--shutdown-grace` 宽限内完成。明确停止允许终止在途工作，不保证跨重启恢复。
- 单个技能只释放自己创建的资源。`SKILL.md` 不要求每次调用前运行 `ad serve ps`、`ad doctor` 或 `ad serve restart`，禁止为清理本次任务而停止共享实例。多技能环境的统一运维说明以本手册与 [troubleshooting.md](troubleshooting.md) 为准。

### 闲置包的 Worker 释放

共享实例同时启用空闲退出和包换代时，会沿用现有空闲宽限释放符合条件的闲置包 Worker。自动按需启动的共享实例默认启用，手动部署可用 `ad serve --shared --auto-idle` 启用。即使 MCP 通知长流仍保持服务在线，闲置包也可以释放线程。宿主有已受理或准备中的调用时暂缓回收。仍有有效或清理中租约、租约获取被封禁、等待换代的包保留原代次。

`ad serve status --json` 的 `idleReleasedPackages` 列出线程已释放、目录仍可查询的包 ID。`pendingPackages` 列出尚待装载的包。查询目录无需重新启动 Worker。下次获准执行时，服务核对真实登记来源和磁盘清单。匹配时重新激活 Worker。清单变更时，服务先更新静态目录，再校验本次请求是否可以执行。只改实现文件时，重新激活会像重启一样加载磁盘上的当前实现。发布新版源码仍应提升清单版本。

---

## 智能体行动红线

- 不为单个技能启停全局实例。实例的启动、对齐、空闲退出与升级由 CLI 与宿主管理，技能只负责登记、准备依赖与调用。
- 不自动重放。`SERVICE_RESULT_UNKNOWN` 只表示结果未知，先按原请求标识查询并核实业务状态，禁止重发或本地补跑。
- 不做全局 npm 安装。技能依赖在技能目录内按锁文件准备，共享路径缺依赖时按错误指引修复后重试。
- 登记范围最小化。优先登记单个技能目录，只在工作区全部可信时登记整个工作区。登记后核对共享视图是否按预期暴露。
- 不把令牌、动态地址或整份终端环境写进命令、日志或请求。
- 调用前用 `ad describe` 确认执行策略。`required` 动作按策略自动复用或按需启动共享服务，显式 `--shared` 同样可用；`prefer` 动作正常调用即可，确认缺席才前台执行，实例状态不明时按诊断排查而不改投本地。一次性交付形态不承载 `required` 动作，改用源码型技能或共享服务。
