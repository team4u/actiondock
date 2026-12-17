# 参考手册：共享执行、任务追踪与包升级

本参考手册面向装载了源码型技能的智能体与开发者。它说明三种调用形态各自的执行位置、显式共享调用的命令契约、后台任务追踪、执行策略声明、实例复用与按包升级的处理方式。会话类资源（浏览器等跨调用保持的对象）不在当前交付范围内，相关用法待该能力就绪后再补充。

---

## 三种调用形态与执行位置

| 调用形态 | 典型入口 | 执行位置 | 是否产生后台进程 |
| :--- | :--- | :--- | :--- |
| 普通源码调用 | `ad run <pkg>/<action>` | 当前进程前台原地执行 | 否 |
| 服务动作 | `ad serve` 的 HTTP、MCP 端点，或 `--profile`、`--server` 远端目标 | 已选定的那个宿主 | 由该宿主自身生命周期决定 |
| 显式共享调用 | `ad run <pkg>/<action> --shared` 与 `ad runs ... --shared` | 当前用户环境的 `local-shared` | 实例缺席时由 `ad run --shared` 按需拉起 |

- 普通源码调用保持前台零后台残留承诺。本地目标仍拒绝单独使用 `--async`，需要异步提交时显式追加 `--shared` 或指定远端目标。
- 服务动作在已选定宿主内校验并执行，不再向本机寻找第二个服务。显式远端目标不读取本机清单，也不启动本机服务。
- 显式共享调用只接受当前 `ACTIONDOCK_HOME` 下已登记的唯一包来源。普通工程目录、临时路径、同名包或客户端提供的文件路径都不能动态注入服务。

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

## 显式共享调用命令契约

```bash
# 同步调用，保持现有输出与退出码
ad run mysql/query --shared -- sql='SELECT 1'

# 异步提交，受理后返回票据
ad run downloader/download --shared --async --request-id job-42 -- url=https://example.org/file

# 查询、等待与取消只连接已有实例
ad runs watch --shared --request-id job-42
ad runs show "$RUN_ID" --shared
ad runs cancel "$RUN_ID" --shared
```

- 互斥关系：`--shared` 与 `--profile`、`--server`、`--token`、`--insecure`、`--allow-insecure-http` 及 `--data-dir` 互斥。冲突在启动服务、安装依赖与发送业务请求之前以退出码 2 拒绝。显式 `--shared` 优先于目标地址环境变量及当前默认 Profile。
- 自定义数据目录禁止自动复用默认实例。需要独立数据目录时显式执行 `ad serve --data-dir <path>`，再用 `--profile <name>` 或 `--server <url>` 选择。共享端也要证明自己使用默认数据目录，不能只依据服务名称推断。
- 引用必须能定位到包：使用 `<packageId>/<actionId>` 或 `-P <package-id>`。未登记的包返回 `PACKAGE_NOT_FOUND`，提示执行 `ad link`，不会把当前目录自动登记。`mcp.*` 虚拟包不是已登记的源码包，直接去掉 `--shared` 调用。
- 能力放行：`/health` 的 `capabilities.sharedExecution` 必须精确为 `1`。该标记仅在以 `--shared` 启动、使用默认数据目录且热换代未关闭的实例上发布。缺失或为未知等级时，CLI 在发送业务请求前以 `PROTOCOL_UNSUPPORTED` 拒绝，不改投本地。实例已是当前安装版本却缺能力时只能升级安装；旧版本实例按提示执行 `ad serve restart local-shared` 或停启一次。
- 时间预算：从解析共享目标开始建立截止时间，等待启动锁、确认版本、来源核对、请求发送与同步等待共用剩余预算。预算在业务提交前耗尽时返回 `ACTION_TIMEOUT`，`details.phase` 为 `control`，动作没有提交。
- 异步票据：终端正常退出不取消任务。`--json` 输出 `ok`、`runId`、`status` 与非敏感的 `target`（`name`、`instanceId`、`packageId`）。受理不等于业务成功。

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
| `prefer` | 两条路径下权限、数据来源和业务结果一致时优先复用兼容的共享实例；确认缺席才前台执行 | `ad run <pkg>/<action>` 正常调用；显式追加 `--shared` 时复用或按需启动共享实例，并支持异步提交 |
| `required` | 必须由具备共享执行能力的宿主执行，任何入口都不能绕过 | `ad run <pkg>/<action> --shared`，可追加 `--async --request-id <id>` |

- 有效值依次取动作声明、包声明、`direct`。`ad describe <pkg>/<action>` 展示 `Execution` 行，例如 `Execution: required (declared on package)`；`--json` 载荷携带 `execution` 与 `executionSource`（`action`、`package`、`default`）。查询不启动服务，也不导入实现。
- 包级与动作级使用同一个可选枚举。显式无效值、空值、错误类型或旧版清单携带新字段均报 `MANIFEST_INVALID` 并定位字段路径；旧运行时读取第三版清单报 `UNSUPPORTED_MANIFEST_SCHEMA`，不导入动作。
- `prefer` 适用于权限、数据来源和业务结果一致的动作。依赖调用终端当前目录、临时环境变量或进程内状态的动作不适合该策略。服务状态不明或拒绝访问时明确报错，不改投本地。
- `required` 在一次性宿主中于业务代码执行前以 `CAPABILITY_UNAVAILABLE` 拒绝，并指引改用共享服务。一次性宿主包括未选择共享服务的本地 CLI 前台、独立 STDIO、Node 目录型入口与测试宿主。持久宿主指能在当前调用结束后继续承载后续请求的服务，不接受请求方自报。
- 宿主内子调用遵循同一规则：一次性父动作通过 `ctx.actions.invoke` 调用 `required` 子动作时在派发前拒绝，父动作已产生的副作用不回滚也不重跑。作者应把父动作一并声明为 `required`，或为该依赖配置明确的远端绑定。显式绑定到远端的子调用继续经原绑定执行，由远端独立校验。
- 构建器在单次执行交付中拒绝承载 `required` 动作：`ad build`、`ad export skill --mode node` 与 `--standalone` 在创建任何产物前报 `CAPABILITY_UNAVAILABLE`，`details.phase` 为 `build`，并列出动作、声明位置与调用链。源码型导出与 `ad pack` 保留原声明，不升级旧版清单，也不降级第三版。导出模板只在最终选中动作包含 `prefer` 或 `required` 时输出「执行要求」。

---

## 实例复用与版本对齐

| 发现结果 | `ad run --shared`（允许启动与对齐） | `ad runs ... --shared`（只连接） |
| :--- | :--- | :--- |
| 注册记录不存在，或确认原进程已失效 | 持启动锁重新读取并验活，确认已死的旧记录只按原实例清理后冷启动 | 返回 `UPSTREAM_UNAVAILABLE` |
| 记录有效且可复用 | 核对回环地址、实例身份、服务能力与就绪状态后取得连接 | 取得连接 |
| 记录损坏、进程存活但验活超时、实例不一致、禁止复用 | 拒绝覆盖记录或启动第二个实例，提示检查 `ad serve ps` 与服务日志 | 同左 |
| 已进入排空或版本切换 | 在剩余预算内等待已知替换实例 | 同左，超时返回 `SERVICE_CLOSED` |

- 冷启动沿用 `ad serve --shared --auto-idle`，后台启动只传递宿主运行所需的环境配置，不把首个调用者的远端目标、一次性凭据和临时配置带给其他技能。同一用户环境并发冷启动只产生一个实例，一个等待者取消不影响其余请求。
- 版本对齐只针对自动拉起的同主版本旧稳定版申请升级，在途任务归零后切换。手动实例、跨主版本及预发布版保持人工管理。版本不同但能力齐全时允许复用，需要的新能力缺失时在发送业务请求前报错。
- 默认 `ad mcp` 与显式 `--shared` 可以申请版本对齐。禁止仅凭版本大小推断协议支持，放行依据只有 `capabilities.sharedExecution` 的精确等级。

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

---

## 智能体行动红线

- 不为单个技能启停全局实例。实例的启动、对齐、空闲退出与升级由 CLI 与宿主管理，技能只负责登记、准备依赖与调用。
- 不自动重放。`SERVICE_RESULT_UNKNOWN` 只表示结果未知，先按原请求标识查询并核实业务状态，禁止重发或本地补跑。
- 不做全局 npm 安装。技能依赖在技能目录内按锁文件准备，共享路径缺依赖时按错误指引修复后重试。
- 登记范围最小化。优先登记单个技能目录，只在工作区全部可信时登记整个工作区。登记后核对共享视图是否按预期暴露。
- 不把令牌、动态地址或整份终端环境写进命令、日志或请求。
- 调用前用 `ad describe` 确认执行策略。`required` 动作显式追加 `--shared`；一次性交付形态不承载 `required` 动作，改用源码型技能或共享服务。
