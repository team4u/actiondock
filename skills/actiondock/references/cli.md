# 参考手册：CLI 命令行速查

`ad` 是 ActionDock 2.x 的统一命令行门面工具。工具用于驱动 Action 与 Skill 的生成。它支持能力检索、本地执行与依赖管理。它支持状态管理、测试调度、目录构建、打包分发与技能导出。

---

## 退出码规范

ActionDock CLI 遵循确定性的退出码规范。宿主环境、脚本与智能体可据此识别执行状态：

- 退出码 0：执行成功。业务操作正常完成，或正常展示帮助与版本信息。
- 退出码 1：执行失败。包括业务逻辑执行抛出错误、超时中止、目标服务不可达等错误。
- 退出码 2：命令行参数或选项校验失败。包括缺少必填参数、参数格式非法或存在未知选项。
- 退出码 130：进程接收外部中断信号退出。包括用户中断操作或接收系统终止信号。

---

## 全局通用选项与输出信封

绝大多数子命令均支持以下通用控制选项：

- `-v, -V, --version`：打印 CLI 工具版本号并退出。
- `-h, --help`：打印命令帮助说明并退出。
- `--json`：以标准 JSON 格式输出结果。
- `--data-dir <path>`：指定运行时数据库保存目录。此选项覆盖默认的 `.actiondock/data/` 路径，仅隔离包级与全局 SQLite 数据库。
- `ACTIONDOCK_HOME=<path>`（环境变量）：重定向 ActionDock 用户根目录基准。用于彻底隔离全局环境配置（`profiles.json`）、包注册表（`registry.json`）、外部上游配置与快照（`upstreams.json`、`upstream-snapshots/`）、常驻服务运行态与日志（`servers/`）以及安全证书（`certs/`）。

---

## 全量子命令速查

### 发布记录

- 用 `ad changelog` 离线查看当前安装版本的发布说明。用 `ad changelog --limit 5` 查看最近五个随包版本，用 `ad changelog <version>` 查看指定版本。指定版本与 `--limit` 互斥。
- `--json` 返回标准信封。`data.version` 是安装版本，`data.releases` 包含每个版本的 `version`、`date` 与 `markdown`。找不到指定版本时，`NOT_FOUND` 会指引对应的 GitHub 发布记录。随包文件缺失或损坏时返回 `CHANGELOG_UNAVAILABLE`，请重新安装 CLI 或重新构建源码。

### 工程脚手架与意图检索

- 项目初始化 (`ad init`)：
  ```bash
  ad init [directory] [--id <package-id>] [--name <name>] [--desc <description>]
  ```
  初始化生成包含 `actiondock.json`、`actions/`、`playbooks/` 与 `tests/` 的标准工程。

- 生成 Action 模板代码 (`ad action create`)：
  ```bash
  ad action create <id> [-d, --desc <description>] [-f, --file <filePath>] [-i, --input <fields...>] [-o, --output <fields...>]
  ```
  在当前工程中生成新 Action 模板源码。在 `actiondock.json` 中自动注册契约并生成类型。
  - 参数说明：
    - `-d, --desc <description>`：Action 功能描述。
    - `-f, --file <filePath>`：指定源码文件相对于 actions 目录的相对路径。
    - `-i, --input <fields...>`：输入模式简写字段列表，格式如 `name:string, count?:number`。
    - `-o, --output <fields...>`：输出模式简写字段列表，格式如 `message:string, success:boolean`。
  - 简写语法与边界说明：
    - 支持的基础类型包括 `string`、`number`（或 `int`、`integer`）、`boolean`（或 `bool`）、`array`（或 `list`）、`object`（或 `json`）。
    - 字段名以 `?` 结尾表示该字段为可选。
    - 命令行简写仅用于快速初始化代码骨架。
    - 深层嵌套属性、字段说明、枚举取值、正则校验、数值范围等复杂语义规范，需在 `actiondock.json` 中扩展标准 JSON Schema。
    - 扩展后执行 `ad generate types` 刷新类型。

- 转换已有 CLI 和 HTTP API（`ad action import`）

  ```bash
  ad action import <file> [--operation <ids...>] [--dry-run] [--json]
  ```

  在当前工程中导入 JSON 动作映射或 OpenAPI 3 JSON 文档。文件位置用 `-` 表示从标准输入读取。`--operation` 仅用于按 OpenAPI 操作 ID 筛选。`--dry-run` 校验并预览动作、目标和凭据键。执行导入时生成原生 Action 和类型声明，并更新清单。映射规范见 [转换指南](action-import.md)。

- 生成 Playbook 规程模板 (`ad playbook create`)：
  ```bash
  ad playbook create <id> [-d, --desc <description>] [-a, --actions <actions...>] [-f, --file <filePath>]
  ```
  在当前工程中生成新 Playbook 规程 Markdown 文件，并在 `actiondock.json` 中自动注册。

- 能力检索与意图发现 (`ad info`)：
  ```bash
  ad info [patterns...] [-i, --intent <pattern>] [--tree] [--fallback] [--no-fallback] [-P, --package <id>] [--profile <name>] [--server <url>] [--token <token>] [--data-dir <path>] [--json]
  ```
  能力发现的首选入口。支持模糊意图过滤。支持通过 `--tree` 打印层级挂载依赖树。

- 环境诊断与体检 (`ad doctor`)：
  ```bash
  ad doctor [-P, --package <id>] [-p, --profile <name>] [-s, --server <url>] [-t, --token <token>] [--data-dir <path>] [--json]
  ```
  校验运行时环境、底层 SQLite 保存状态、配置就绪度及全局链接有效性。
  `registry.duplicates` 校验诊断范围内的包 ID 是否对应多个真实目录。
  发现首个冲突即报告 `status: error`，命令以退出码 1 结束。
  冲突不阻止生成诊断报告。
  `doctor` 授权范围只控制报告对象，默认不扩大对外授权。
  已链接依赖在白名单外不等于缺失。依赖按完整引用定向确认，无关包冲突不干扰。
  失效路径与损坏清单不作为有效身份参与冲突。
  失效来源保留清理诊断。
  损坏来源（含新扫描出的无缓存坏清单）通过宿主告警与 `registry.global` 报告。
  受限诊断不能确认归属时不暴露未授权物理路径。
  本地体检同时校验 `~/.actiondock/upstreams.json` 与 `~/.actiondock/upstream-snapshots/<name>.json` 的一致性，缺失或损坏快照时给出 `ad upstream sync` 修复提示；并扫描当前工程 `actiondock.json` 中指向 `mcp.<name>/*` 的 `uses` 依赖，在缺失对应上游时提示执行 `ad upstream add <name>`。

---

### Action 开发、校验与执行

- 列出 Action 清单 (`ad list` / `ad action list`)：
  ```bash
  ad list [patterns...] [-i, --intent <pattern>] [--fallback] [--no-fallback] [-P, --package <id>] [-p, --profile <name>] [-s, --server <url>] [-t, --token <token>] [--data-dir <path>] [--json]
  ```
  检索并列出当前包、工作区、已同步外部 MCP 虚拟包（`mcp.<name>`）或远端服务中已注册的 Action 清单。针对 `mcp.<name>` 的 `ad list`、`ad describe`、`ad info` 与 `ad config -P mcp.<name>` 均基于静态快照离线运行，不发起网络握手或拉起外部进程。

- 查看 Action 详情与模式规范 (`ad describe` / `ad action describe`)：
  ```bash
  ad describe <id> [-P, --package <id>] [-p, --profile <name>] [-s, --server <url>] [-t, --token <token>] [--data-dir <path>] [--json]
  ```
  调阅指定 Action 的详细信息。不仅展示描述与依赖，还包含以下内容：
  - 执行策略：第三版清单声明 `execution` 时展示 `Execution` 行，例如 `Execution: required (declared on package)` 或 `Execution: direct (default)`；`--json` 载荷携带 `execution` 与 `executionSource`（`action`、`package`、`default`）。旧清单与外部虚拟包缺省为 `direct`。查询不启动共享服务，也不导入实现。
  - 会话角色：第三版清单动作项声明 `session` 时展示 `Session` 行（`open (creates a session)`、`use (continues an existing session)`、`close (releases an existing session)`），`--json` 载荷携带 `session`。该行只描述清单角色，不承诺当前宿主具备会话能力；旧清单、内存注入动作与外部虚拟包不带该字段。
  - 输入模式字段明细：字段名、类型、是否必填与字段描述。
  - Flat 编码指引：字符串赋值格式（`path=value`）、JSON 标量与结构赋值格式（`path:=json`）与数组元素赋值格式（`path.0=...`）。
  - 建议赋值样例展示：基于 `inputSchema` 声明类型提供无副作用的赋值示例数据。
  - 输出选择契约说明：展示默认正文字段与通道语义。展示 `--json` 完整信封读取方式与 `--text-field <field>` 显式改选正文方式。说明仅适用于同步执行的边界。普通 CLI 未声明默认正文时解释通用输出规则，不嗅探私有字段。目录型入口如实描述现有 `content`、`text`、`message` 提取规则，不宣传其不支持的 `--text-field` 选项。

  错误分流：查询未命中（动作或包不存在）以退出码 2 退出并提示 `ad list` 探索可用动作；网络不可达、鉴权失败等真实失败透传原始错误码与消息并以退出码 1 退出。目录型入口（`node ./entry.mjs describe`）同样遵循此分流。

- 执行 Action (`ad run` / `ad action run`)：
  ```bash
  ad run <id> [control-options] [-- <assignments...>]
  # 或使用互斥的输入选项：
  # ad run <id> [-i, --input <json> | -f, --input-file <path|->] [control-options]
  # 原始文本管道绑定（可与扁平赋值组合）：
  # printf '正文' | ad run <id> --stdin-field <field> [-- <assignments...>]
  ```
  本地或远程执行指定 Action，支持 `--async` 异步启动。
  - 清单策略路由：本地目标按动作有效 `execution` 选择宿主，只读清单元数据与注册表，决策先于依赖安装、数据库写入与业务请求。`direct` 与旧清单前台执行且不探测共享服务；`prefer` 在自定义数据目录或未登记时前台执行，已登记时严格探测，实例在线且能力恰为 `1` 才复用（不对齐、不替换），确认缺席时前台执行且不启动，状态不明或拒绝访问时明确报错而不改投本地；`required` 在自定义数据目录下启动前以 `INVALID_ARGUMENT` 拒绝，未登记返回 `PACKAGE_NOT_FOUND` 并提示 `ad link`，已登记时复用、对齐或冷启动，并可直接追加 `--async --request-id <id>`。本地 `direct` 与 `prefer` 要异步提交须显式追加 `--shared`，即使共享实例在线也一样。隐式选中共享时，显式 `--token`、`--insecure` 或 `--allow-insecure-http` 会在业务提交前被拒绝。显式 `--shared` 优先于清单策略与默认 Profile。远端目标与 `mcp.*` 不读本机清单、不探测。
  - 会话引用（`--session <id>`）用在 `use` 与 `close` 动作。把同一宿主的 `open` 成功结果 `data.sessionId` 传入，并沿用创建时的授权视图与凭据。`open` 与普通动作不接收该选项。CLI 能从本地清单确定角色时会提前拒绝缺失或多余的引用，远端由宿主校验。
    - 会话续用只连接已在线的实例。`--session` 不启动、不对齐版本、不改投前台。实例缺席时返回 `UPSTREAM_UNAVAILABLE`，历史运行记录无法恢复会话。可以组合 `--async`，并照常使用原目标追踪任务。
    - 引用允许 1 到 128 个字符，以 ASCII 字母或数字开头，其余可含 `.`、`_`、`:` 与 `-`。非法值在连接前以 `INVALID_ARGUMENT` 拒绝。服务必须发布 `capabilities.sessionLeases: 1`，否则客户端在派发前以 `PROTOCOL_UNSUPPORTED` 拒绝。
  - 显式共享执行（`--shared`）：选择当前用户环境的 `local-shared`，只接受当前 `ACTIONDOCK_HOME` 下已登记的唯一源码包。同步调用保持现有输出与退出码；`--shared --async` 在受理后返回票据，`--json` 输出 `ok`、`runId`、`status` 与非敏感的 `target`（`name`、`instanceId`、`packageId`）。终端退出不取消任务。
    - 互斥关系：与 `--profile`、`--server`、`--token`、`--insecure`、`--allow-insecure-http` 及 `--data-dir` 互斥，冲突在启动服务、安装依赖与发送业务请求前以退出码 2 拒绝。`--shared` 配合 `-P` 只接受已登记的包 ID，不接受路径。显式 `--shared` 优先于目标地址环境变量与当前默认 Profile，只使用共享实例的登记凭据。自定义数据目录需要独立服务，改用 `ad serve --data-dir <path>` 并以 `--profile` 或 `--server` 选择。
    - 来源解析：引用必须能定位到包（`<packageId>/<actionId>` 或 `-P <package-id>`）。未登记返回 `PACKAGE_NOT_FOUND` 并提示 `ad link`，不把当前目录自动登记。当前工程与已登记包同 ID 不同源返回 `PACKAGE_ID_CONFLICT`。短名命中多个包时使用完整包 ID。`mcp.*` 虚拟包不是源码包，按既有连接器调用，去掉 `--shared`。
    - 能力放行：`/health` 的 `capabilities.sharedExecution` 必须精确为 `1`。缺失或未知等级时在发送业务请求前以 `PROTOCOL_UNSUPPORTED` 拒绝，不改投本地。
    - 时间预算：从解析共享目标起建立截止时间，等待启动锁、确认版本、来源核对、请求发送与同步等待共用剩余预算。预算在业务提交前耗尽返回 `ACTION_TIMEOUT`，`details.phase` 为 `control`。
    - 追踪提示：错误引导使用 `ad runs watch --shared --request-id <id>`，不把动态端口或令牌写进可复制命令。错误详情区分 `details.phase` 为 `control`（业务请求尚未派发）、`load`（包加载或依赖准备失败）与业务阶段。
    - 完整契约见 [shared-execution.md](shared-execution.md)。
  - 远端调用默认生成一次 `requestId`，可用 `--request-id` 指定。异步受理失败会保留服务端错误。若未取得票据而执行结果无法确认，`--async --json` 输出 `status: "unknown"` 与 `SERVICE_RESULT_UNKNOWN`。使用错误详情中的 `requestId` 在原服务或视图反查。
  - 协议边界：`--` 分隔符是控制平面与数据平面的协议边界。控制平面包含 ActionDock 选项（如 `--text-field`、`--json`、`--config`、`--data-dir`、`--profile`、`--timeout` 等）。数据平面包含 Action 入参。
  - 两种赋值操作符：
    - `path=value`：严格保留为字符串，不执行 JSON 解析与类型猜测。
    - `path:=json`：严格解析为 JSON 值，递归校验所有数值为有限数（`Number.isFinite`）。
  - 路径语法规则：
    - 命名段（`^[A-Za-z_][A-Za-z0-9_-]*$`）表示对象属性。
    - 纯数字段（`^(0|[1-9][0-9]*)$`）表示数组索引。数组索引必须从 0 开始连续编号，拒绝稀疏数组。
    - 根节点始终物化为对象。
    - 路径冲突（叶节点与容器冲突、对象与数组冲突、重复赋值）严格拒绝（`INPUT_PATH_CONFLICT`）。
    - 拦截原型污染敏感属性（`__proto__`、`constructor`、`prototype`）。
  - 三种输入模式互斥：扁平参数、`--input` 与 `--input-file` 严格互斥，不可混用（`INPUT_CONFLICT`）。未指定任何输入参数时，默认传入空对象 `{}`。
  - 原始文本输入：`--stdin-field <field>` 将 stdin 正文原样绑定为入参字符串值。此选项适合管道传入 Markdown、CSV、补丁等原始文本。下例假定 `summarize` 与 `render` 具有相应字符串入参：
    ```bash
    printf '这是一段正文' | ad run summarize --stdin-field text -- style=brief
    cat report.md | ad run render --stdin-field content
    ```
    - 正文严格保持字符串，不猜测 JSON、数字或布尔。不剥离 BOM，不修剪首尾空白。保留 CRLF、引号、反斜杠与 Unicode。空 stdin 绑定为空字符串，是否允许由 `inputSchema` 裁决。
    - 可与 `--` 后扁平赋值组合。与 `--input`、`--input-file`（含 `-`）互斥。flat 重复占用同名或子路径抛出 `INPUT_PATH_CONFLICT`。非法字段名抛出 `INVALID_FLAT_ARGUMENT`。这些均在读取与执行前校验。
    - stdin 源字节与最终入参序列化结果各自受默认 10MiB 上限约束。分别超限抛出 `INPUT_LIMIT_EXCEEDED` 与 `FLAT_INPUT_LIMIT_EXCEEDED`。合并字段及 JSON 转义放大也计入最终大小。非法 UTF-8 报告读取失败而非 JSON 解析失败。等待 stdin 时 Ctrl-C 可退出。
    - 管道非事务：`pipefail` 只能反映失败，不能阻止下游已写入。高风险写入建议先完整生成并校验再执行。
  - 依赖按需准备与 `--no-install`：
    - 本地 `direct` 与旧清单动作默认在前台执行。`prefer` 可以复用合格的在线实例，已登记的 `required` 或显式 `--shared` 调用可以按需启动实例。调用 `mcp.*` 时沿用上游连接器，复用现有共享连接或在前台直连并在退出时关闭。
    - 仅本地 `ad run` 默认按需准备依赖。主动作与宿主包图快照中的本地子动作均支持此特性。子动作在授权后、实际首次执行调用前按需准备依赖。
    - 工程在 `actiondock.json.dependencies` 声明依赖时，CLI 先准备工程依赖并固定宿主快照。此步骤同样遵守禁装策略。仅普通 npm 依赖缺失时，未知动作不触发安装。
    - 未注入准备回调时，SDK、`ad serve`、`ad mcp` 不新增按需首装行为。既有事务崩溃恢复安装仍受 `allowInstall` 及 `ACTIONDOCK_AUTO_INSTALL` 环境变量控制。
    - 命令行指定 `--no-install` 或环境变量 `ACTIONDOCK_AUTO_INSTALL=false` 时，整条调用链均禁止自动首装与恢复安装。系统仍会校验依赖是否就绪，智能体严禁绕过。
    - `uses` 仅为调用权限授权，不能作为安装清单。未实际调用的已登记包不会单独触发准备。一次安装的范围仍由安装根的 `package.json` 与工作区配置决定。
    - 远端子动作通过对应 Profile 在远端执行，绝不在本机执行依赖查找或安装（即使本机存在同名包）。
    - 运行时不会动态扩大宿主包图快照，新 Action 包不会在运行时自动加入宿主。
    - 子动作依赖准备失败不会撤销父动作此前已产生的副作用，框架也绝不自动重跑父动作。
    - 依赖判定以必需直接生产依赖元数据是否物化为依据。系统不执行业务代码，不承诺完整依赖健康校验，`optionalDependencies` 缺失不视为必须安装。
    - 若安装根已存在 `node_modules` 但必需生产依赖缺失或损坏，严禁自动重建。系统将抛出 `DEPENDENCIES_NOT_READY` 并提示手动修复。目标原始路径或真实路径位于 `node_modules` 时均跳过首装，不沿符号链接进入外部源码目录安装。
    - 依赖安装进度输出至 stderr，机器输出 stdout 保持协议完整。安装失败、超时或取消时不启动对应 Action，且不自动重试。
    - 本地调用指定 `--timeout` 时，同一预算覆盖建图前事务恢复、冷首装、目标包准备与动作执行。前置或准备阶段耗尽预算抛出 `ACTION_TIMEOUT` 且不启动动作。SIGINT 中断仍归并为退出码 130。幂等摘要使用用户声明的原始时限，不受准备耗时影响。修改原始时限仍会触发幂等冲突。
    - 当前工程存在待恢复事务时，CLI 在读取清单与建图前先完成事务恢复（快照回滚与冻结安装）。禁装策略下在任何文件修改前直接报告 `PROJECT_RECOVERY_REQUIRED`。
  - 机器输出模式：仅在需要结构化提取时使用 `--json`。输出标准 JSON 结果信封并忽略默认正文注解。参数解析出错时输出标准错误信封并以退出码 2 退出。业务执行成功输出成功信封，业务执行失败以退出码 1 退出。
  - 纯文本输出模式：
    - 默认模式：未指定 `--text-field` 且无声明式注解时，标量直接输出。结构化对象以标准 JSON 格式输出到 stdout。系统不执行私有业务字段自动嗅探。
    - 显式正文输出：传入 `--text-field <field>` 时，仅提取指定顶层字符串字段至 stdout。此模式保留真实换行且无 JSON 转义。其余字段以格式化 JSON 输出至 stderr（元数据为空时不输出）。
    - 声明式默认正文：Action 清单中声明 `annotations["actiondock.cli"] = { "textField": "<field>" }` 时，未指定 `--text-field` 的同步执行自动应用该正文与元数据输出行为。显式 `--text-field` 优先于默认注解。
    - 严格校验：正文字段缺失、非字符串或返回数据非对象时，明确输出错误并以退出码 1 退出。`--text-field` 与 `--json`、`--async` 严格互斥并在执行前以退出码 2 退出。
  - 单次调用配置覆盖：`-c, --config <assignment>` 支持临时配置覆盖：
    - `-c KEY=value`：保留为纯字符串，不执行 JSON 猜测。
    - `-c KEY:=json`：按严格 JSON 解析且递归要求数值为有限数（`Number.isFinite`）。不物化路径，语法或解析出错时立即以退出码 2 退出。独立执行分发入口同语义。
  - 传统输入选项：
    - 简单输入：使用 `-i, --input <json>` 传递内联 JSON 字符串。
    - 文件输入：使用 `-f, --input-file <path>` 从 JSON 文件读取内容并解析。
    - 标准输入：使用 `-f, --input-file -` 从标准输入读取全部内容并解析。
    - 转义安全：复杂对象或多行长文本推荐使用 `--input-file` 传递，避开终端引号转义问题。JSON 文件及 stdin JSON 在解析前剔除 UTF-8 BOM，默认大小上限为 10MiB。改用文件不会解除限制。`--stdin-field` 保留正文 BOM。

- 校验 Action 模式与契约 (`ad validate` / `ad action validate`)：
  ```bash
  ad validate [id] [-P, --package <id>] [--data-dir <path>] [--json]
  ```
  校验清单规范有效性、入参出参模式、输出契约合规性与引用的入口文件物理存在性。
  - 输出契约校验：静态分析 `annotations["actiondock.cli"].textField` 与 `outputSchema` 的兼容性。新增分析自身只读取元数据。整个校验命令的其他校验仍会加载动作定义，但不调用业务 `run`。
  - 确定矛盾拦截：以下情况报告错误并以退出码 1 退出。非法注解或无效正文字段声明。Schema 明确拒绝对象或字符串字段。目标字段未声明且无 `patternProperties` 约束并禁止额外属性。
  - 风险透明诊断：存在不确定约束时给出警告，不误拒合法结果。情形包括类型无法确定、允许非字符串、未标记为 `required`、缺失 Schema、复杂组合或使用 `patternProperties`。`--json` 下诊断结果可包含 `warnings` 数组。
  - 执行要求静态诊断（warning）：有效策略为 `direct` 或 `prefer` 的本包动作经 `uses` 静态到达 `required` 子动作时，在既有 `results[].warnings` 追加一条警告，人类输出沿用 `[OK] <id>: Valid (warnings: ...)`。警告写明运行时失败码 `CAPABILITY_UNAVAILABLE`、涉及的 `required` 动作与声明位置、最短调用链与三种修复：把起点动作声明为 `required`、为依赖绑定远端 Profile、或以 `ad run <id> --shared` 运行起点动作。`prefer` 起点注明仅在无共享实例时前台。`required` 起点与到达 `required` 之后的链路不提示；`ad validate <id>` 只报告该动作。可达不代表运行时必然执行，警告不改变退出码。诊断只读取清单与 `.actiondock/bindings.json`（闭包含 `required` 时），不导入动作、不安装依赖、不启动服务；旧版清单与无 `required` 的项目输出不变。

- 自动生成 TypeScript 类型声明 (`ad generate types`)：
  ```bash
  ad generate types [--json]
  ```
  基于 `actiondock.json` 中声明的 Schema 自动生成类型声明文件（`.actiondock/generated/actions.d.ts`）。

- 执行单元测试 (`ad test`)：
  ```bash
  ad test [pattern]
  ```
  调用配置的测试执行器执行测试套件。

---

### 执行历史与长任务管理 (`ad runs`)

`list`、`show`、`watch` 与 `cancel` 均支持 `--shared`：只连接当前用户环境已有的 `local-shared`，不触发启动、升级或重发。实例不在时返回 `UPSTREAM_UNAVAILABLE`；包已登记且使用默认数据目录时，持久化历史仍可用 `ad runs show <runId> --profile local -P <package-id>` 读取，取消只能发给持有任务的在线实例。排空或版本切换时在剩余预算内等待替换实例，超时返回 `SERVICE_CLOSED`。实例已被替换时可在同一数据目录核对持久化记录，不能把新实例视为原任务仍在运行的证明。`-P` 在共享与远端目标下只作为查询的包过滤条件，不查本机包。

- 列出历史执行记录 (`ad runs list`)：
  ```bash
  ad runs list [patterns...] [-a, --action <actionId>] [--channel <channel>] [--status <status>] [--offset <count>] [--with-total] [--since <time>] [--until <time>] [--root-run-id <id>] [--parent-run-id <id>] [--view <viewName>] [--request-id <id>] [-n, --limit <count>] [-P, --package <id>] [--shared]
  ```
  支持通道、状态、时间区间与分页过滤：`--channel <channel>`（如 `http`、`mcp`）、`--status <status>`、`--offset <count>`、`--since`、`--until`。配合 `--with-total` 在 `--json` 下输出包含 `total`、`items`、`limit`、`offset` 的分页结构体。
  支持按幂等请求标识反查：`--request-id` 可重复传入多个，命中记录携带 `requestId` 字段。

- 查看执行记录详情 (`ad runs show`)：
  ```bash
  ad runs show <id> [-P, --package <id>] [--shared]
  ```
  查看入参快照、返回值、错误堆栈、耗时与事件流。

- 阻塞等待执行终态 (`ad runs watch`)：
  ```bash
  ad runs watch [ids...] [--request-id <id>] [-P, --package <id>] [--timeout <duration>] [--interval <duration>] [--resolve-timeout <duration>] [--follow] [-q, --quiet] [--shared] [--json]
  ```
  - `--follow` 订阅远端日志和进度并输出至 stderr。stdout 保留任务聚合结果。任务终态通过运行记录确认。中断观察只关闭订阅。
  阻塞等待一个或多个执行到达终态后聚合退出。本地 shell 并发启动多个 `ad run` 后台进程后，可使用 watch 命令阻塞至全部终态再收集结果。`--request-id` 适用于后台派工后主控无 runId 的场景，反查带有限重试。`--timeout` 为整体上限，超时或中断仅退出等待，不取消任务。机器模式输出聚合对象，`ok` 仅在全部终态且全部执行成功时为真。

- 取消正在执行的异步长任务 (`ad runs cancel`)：
  ```bash
  ad runs cancel <id> [-r, --reason <reason>] [--shared]
  ```

- 移除历史执行记录 (`ad runs clear`)：
  ```bash
  ad runs clear [-P, --package <id>] [-a, --action <actionId>] [--status <status>] [--older-than <duration>] [--keep <count>]
  ```

---

### 规程管理 (`ad playbook`)

- 列出规程清单 (`ad playbook list`)：
  ```bash
  ad playbook list [patterns...] [-i, --intent <pattern>] [-P, --package <id>]
  ```

- 查看规程完整内容 (`ad playbook show`)：
  ```bash
  ad playbook show <id> [-P, --package <id>]
  ```

- 校验规程合法性 (`ad playbook validate`)：
  ```bash
  ad playbook validate [id] [-P, --package <id>]
  ```
  校验规程引用的所有 Action 是否在本地工程或依赖包中真实存在。

- 生成新规程模板 (`ad playbook create`)：
  ```bash
  ad playbook create <id> [-d, --desc <description>] [-a, --actions <actions...>] [-f, --file <filePath>]
  ```

---

### 依赖安装与包管理 (`ad add`, `ad remove`, `ad pack`)

- 安装并锁定依赖 (`ad add`)：
  ```bash
  ad add <package> [--allow-install-scripts] [-D, --dev] [-P, --package <path>] [--json]
  ```
  安装并锁定 Action 包依赖。此过程受原子事务保护，自动更新锁文件 `actiondock.lock.json`。
  中断取消（如 Ctrl-C）会终止安装进程，等待其退出并释放工程排他锁。
  事务保留 `pending` 状态，交由下一次允许安装的命令恢复。
  系统不会把部分修改伪装成回滚一致，也不会自动重试安装。
  后续 `ad add` 或 `ad remove` 在读取清单、校验依赖与生成新快照前先完成恢复。
  恢复失败或取消时不继续修改。
  核心事务入口拒绝在未恢复事务上叠加新事务。

- 移除依赖并更新锁定 (`ad remove`)：
  ```bash
  ad remove <package> [-P, --package <path>] [--json]
  ```
  检测反向引用，安全移除 Action 包依赖，保留数据命名空间。中断取消行为与 `ad add` 一致：终止卸载进程，释放工程锁，保留 `pending` 事务待恢复。

- 打包 npm 分发包 (`ad pack`)：
  ```bash
  ad pack [-P, --package <id>] [-o, --out <path>] [--dry-run] [--json]
  ```
  将 Action 包打包为标准 npm 压缩包（`.tgz`），支持 `--dry-run` 预览打包摘要。

---

### 交付构建与技能导出 (`ad build`, `ad export skill`)

- 构建 Node.js 运行时交付目录 (`ad build`)：
  ```bash
  ad build [-P, --package <id>] [-o, --out <path>] [-a, --actions <actions...>] [-p, --playbooks <playbooks...>] [-z, --archive] [--vendor-deps] [--allow-install-scripts] [--require-reproducible]
  ```
  将 Action 构建为 Node.js 交付目录或归档包。支持通过 `--vendor-deps` 固化生产依赖。

- 导出智能体技能资产 (`ad export skill`)：
  ```bash
  ad export skill [-P, --package <id...>] [--workspace] [--all] [--bundle [name]] [-m, --mode <mode>] [-o, --out <path>] [-p, --playbook <playbooks...>] [-a, --actions <actions...>] [-z, --archive] [--skill-md <path>] [--custom-md <path>] [--skill-md-only] [--vendor-deps] [--allow-install-scripts] [--require-reproducible]
  ```
  导出 Agent Skill 技能目录，支持源码型（默认）与 Node.js 目录型（`--mode node`）。
  复合套件导出（`--bundle`）支持通过 `--custom-md <path>` 注入自定义说明书，并通过 `--skill-md-only` 原位刷新说明书。

---

### 运行时配置与状态持久化 (`ad config`, `ad state`)

`config set` 与 `state set` 共用以下输入规则，独立执行入口也相同：

- 完整位置值：`[value]` 必须在 `--` 前。合法 JSON 自动解码，支持根数组与标量，否则保留为字符串。`ad state set note 'a=b'` 仍写入字符串，不猜为扁平赋值。
- 扁平对象：仅识别 `--` 后的赋值。`path=value` 保留字符串，`path:=json` 严格解析 JSON。点路径、从 0 开始的连续数组、重复或结构冲突及危险键校验均继承 `ad run`。根节点为对象。
- 完整标准输入：`--stdin` 读取全部内容，裁剪末尾 CR/LF，再按 JSON 或普通字符串解码。空输入报参数错误。配置原有语义不变，状态新增相同能力。
- 原始字段绑定：`--stdin-field <field>` 将 stdin 原始文本绑定为指定顶层字段的字符串值。此选项保留 BOM、换行与全部空白，不猜测 JSON，空输入为空字符串。字段名不得为空、含点路径或危险键。该选项可单独使用或与扁平赋值组合。
- 互斥与错误：完整位置值、`--stdin`、结构化模式（扁平赋值及字段绑定）互斥。`--stdin-field` 不与完整值或 `--stdin` 组合。模式冲突、赋值解析与路径错误在读取 stdin 或写入前以退出码 2 拒绝。系统不吞错或部分写入。
- 大小与取消：管道读取沿用默认 10MiB 源字节上限与取消语义。字段绑定后最终对象序列化也受默认 10MiB 上限约束。补充字段与 JSON 转义放大均计入大小。字段绑定只改变输入渠道，不自动加密或脱敏状态。

- 运行时配置管理 (`ad config`)：
  ```bash
  # 列出配置项（安全脱敏视图）
  ad config list [patterns...] [-g, --global] [-P, --package <id>] [-i, --intent <pattern>]
  # 读取配置安全视图
  ad config get <key> [-g, --global] [-P, --package <id>]
  # 写入配置键值（全量替换，写前校验）
  ad config set <key> [value] [-g, --global] [-P, --package <id>] [--stdin | --stdin-field <field>] [--browser] [-- <assignments...>]
  # 浏览器交互式录入敏感配置
  ad config set <key> [-g, --global] [-P, --package <id>] --browser
  # 在浏览器或当前终端录入多个配置键
  ad config setup [keys...] [-P, --package <id> | -g, --global] [--missing] [--browser] [--data-dir <path>]
  # 从标准输入读取配置键值对象
  ad config setup [-P, --package <id> | -g, --global] --stdin [--data-dir <path>]
  # 移除配置项
  ad config delete <key> [-g, --global] [-P, --package <id>]
  # 查看包配置模式（通配模板单列 TEMPLATE 并统计 matchCount）
  ad config schema [identifier] [-P, --package <id>]
  # 输出环境导出语句
  ad config env [identifier]
  ```
  - 安全脱敏视图：`ad config list` 与 `ad config get` 始终返回脱敏安全数据。敏感整项展示 `<hidden>`，未配置项展示 `<not configured>`。系统不提供任何明文查看参数，原 `--reveal` 与 `--show-secrets` 已移除。需要原值请在 Action 内通过 `ctx.config.get` 读取。
  - 标准输入注入：敏感字段从环境变量读取。完整对象可从受控文件读取。这避免把真实密码直接写入命令文本：
    ```bash
    printf '%s' "$MYSQL_PASSWORD" | ad config set MYSQL_191 -P db.tools --stdin-field password -- host=localhost port:=3306 username=root
    ad config set MYSQL_191 --stdin < connection.json
    ```
  - 批量录入使用 `ad config setup`。每批只写入一个本地包或全局库。全局键以已加载包的配置声明为准，提交值须符合所有有效声明。命令拒绝显式或隐式远端目标。
    - `ad config setup DB_USERNAME DB_PASSWORD -P db.tools --browser` 在一个临时回环页面中录入多个字段。省略键名时从清单发现具体配置键，跳过通配模板。显式指定匹配模板的具体键可以录入。`--missing` 只显示必填且无生效值的键，已有的包级、全局、环境变量或默认值均可满足包级必填项。全局模式根据声明该键为必填的包判断缺失。
    - 浏览器按声明渲染标量、对象、数组和日期时间等控件。有明确字段的对象、带 `items` 的数组和带值模式的动态对象均可逐项编辑，也可使用 JSON。敏感字段默认遮罩，旧敏感值不进入页面。保存只提交明确选择修改的项。复用单键浏览器录入的票据、64 KiB 请求上限和固定等待期限。提交后断链时先确认结果，禁止自动重试。
    - 终端模式按照键顺序输入，敏感字段遮罩。可保留的项按回车略过。需要显式写入空字符串时通过浏览器或 `--stdin` 提交。提交前中断会放弃本次输入。普通及敏感字符串按原文保存，结构化字段按 JSON 输入。
    - `ad config setup -P db.tools --stdin < config.json` 从非空 JSON 对象读取配置键和值。此时键名来自对象。禁止与位置键、`--missing` 或 `--browser` 同用。脚本可以只提交需要更新的键。
    - 三种渠道共用一套校验和加密机制。每个提交的键整键替换，敏感项按声明加密。任一项校验或持久化失败，整批回滚。
  - 浏览器单项配置录入：`ad config set <key> [-g, --global] [-P, --package <id>] --browser` 通过本地临时页面录入声明为对象、数组、带格式或专用控件的标量以及顶层敏感字符串，不经命令参数或模型对话传递。输入渠道与保存作用域正交，保存后退出，不自动执行 Action。
    - 适用范围与目标：支持本地包级目标与全局配置（`-g/--global`）。拒绝显式远端参数（`--server` 与 `--profile`）以及默认激活 Profile 决议出的隐式远端目标。包级寻址失败时明确报告错误，绝不退回全局作用域。包级需匹配目标包声明。全局需匹配当前宿主所有已加载包声明。同名声明的显式类型须一致。全局配置在多个包同名声明时共享写入，同名包级配置优先生效。
    - 参数互斥约束：`--browser` 与位置参数值、`--stdin`、`--stdin-field` 以及 `--` 分隔符后的结构化赋值严格互斥（包含显式空分隔符 `--`）。冲突时在读取流、启动服务与写库前以退出码 2 退出。
    - 日期时间、时区、时长、列表和本机路径控件由清单声明，详见 [浏览器配置表单](developer.md#浏览器配置表单)。
    - 对象录入可使用 `ad config set DB_CONNECTION -P db.tools --browser`。有明确字段时按声明生成表单，也可用 JSON 录入。缺少可用字段模式时使用 JSON。提交完整对象并整键替换。已有敏感对象不会回填，更新时需重新填写必填的敏感字段。
    - 普通字符串录入要求至少一项匹配声明顶层标记为 `secret: true`。无显式类型时按字符串录入。支持多行和首尾空白，换行统一为 LF。需要保留 CR 或 CRLF 时，通过 `--stdin` 写入带转义的 JSON 字符串。
    - 交互与安全边界：仅监听 `127.0.0.1` 随机端口。严格校验精确 Host、Origin（POST 缺失 Origin 直接拒绝）与一次性凭据。完整 JSON 请求体的 UTF-8 大小最大为 64KiB。超限时明确提示，可缩短内容重试或取消。页面无第三方资源、不回显已有敏感值，使用内容安全策略并禁止缓存。输入等待自生成起最多 5 分钟，校验失败或请求体超限不重置期限。等待时可页面取消或终端中断，一旦进入保存阶段则等待实际写入结果，不再取消或超时打断。
    - 保存与降级说明：声明判定敏感的配置一律整键静态加密落盘。仅非敏感配置保持明文。对象中声明为敏感的字段默认遮罩，保存时整个对象加密。静态加密不构成对已授权 Action 或本机程序的秘密隔离。URL 片段携带临时提交权限，请勿分享链接。无法确认自动打开浏览器成功时，标准错误流提示手动打开链接并继续等待。
  - 敏感配置静态加密：
    - 加密语义：声明判定敏感的配置键写入包级或全局持久化库时自动整键加密。算法采用 AES-256-GCM，密文格式为 `adenc:v1:<密钥指纹>:<密文>`。已加密行后续写入保持加密且保护只能增强，不回退降级为明文。非敏感配置仍为明文 JSON，状态与执行记录不加密。
    - 自动迁移：早期以明文保存的敏感配置无需迁移命令。升级后首次打开旧版（v2）库时，系统执行写事务迁移。迁移按当前声明加密存量敏感明文。具体键优先于通配模板。全局库取已加载包声明并集。系统记录密钥身份并升级为当前结构（v3）。迁移失败时整体回滚并明确报告错误。已是 v3 的库直接使用。新声明判定敏感的存量明文在下一次敏感写入时转为密文。
    - 安全边界：静态加密保证敏感写入与识别出的敏感行以密文保存。系统不承诺擦除数据库旧页、历史 WAL、既有备份或底层介质中的历史明文副本。系统也不自动生成备份。需要回退保障时请在升级前自行备份并妥善保管。数据库版本校验发生在打开连接时，已打开的旧版连接不会因版本变化自动退出。同一数据库的宿主进程应统一升级，迁移前停止旧版宿主，不支持新旧版本并行读写同一库。
    - 密钥与版本：密钥优先取环境变量 `ACTIONDOCK_ENCRYPTION_KEY`（64 位十六进制），否则为密钥文件 `<dataDir>/keys/config.key` 或 `~/.actiondock/keys/config.key`（`ACTIONDOCK_HOME` 可重定向）。首次需要加密时自动生成，没有敏感配置时不加载也不生成密钥。丢失后密文不可恢复，换用另一把有效密钥时系统直接拒绝（`CONFIG_ENCRYPTION_ERROR`），密文非法或认证失败抛出 `CONFIG_DECRYPT_FAILED`。旧版本程序只接受 v2，拒绝打开 v3 库。回退须用自行保留的 v2 备份库恢复（无需密钥）。
  - 写入原子性与写前校验：先组装完整值，再按模式校验并整键替换。缺少密码等必填字段时也报告 `CONFIG_VALUE_INVALID`（错误明细严禁携带实际输入值），原值保持不变。扁平赋值不是局部更新，不支持掩码回写、部分更新与对象合并。
  - 拒绝通配符实键：`get`、`set` 与 `delete` 严格拒绝包含 `*` 的实键操作。
  - 模板诊断支持：通配模板键（如 `MYSQL_*`）单列在模式视图中并不判缺失，环境变量满足度体检自动跳过模板。列表不枚举仅在环境变量中存在的模板实例，但可按具体键执行 `get`。
  - 视图元数据：`--json` 包含 `configured`、`secret`、`source`、`value` 与 `redactedPaths`。`source` 与核心 `ConfigSource` 契约一致，仅取 `override`、`package`、`global`、`env`、`default` 或 `null`。临时覆盖（`ad run -c`）为 `override`，包级持久化为 `package`，全局持久化为 `global`，环境变量为 `env`，真实生效的声明默认值为 `default`，整链未命中为 `null`。`configured` 仅对显式来源为 `true`，`default` 与 `null` 均为 `false`。敏感默认值存在时仍会隐藏。路径使用标准 JSON Pointer，根为 `""`，属性转义采用 `~0` 与 `~1`。
  - 全局与远端保护：全局视图取各包有效声明的保护并集。包范围继承全局值也不能绕过保护，且保留真实 `global` 来源。远端查询要求服务端提供 `configViewVersion: 1` 完整视图，`source` 与 `configured` 状态自洽。单键查询要求服务端返回同键完整单项视图。无匹配项由服务端返回同键 `source: null` 视图。列表响应不能伪装单项未命中。旧服务端响应直接拒绝（`PROTOCOL_UNSUPPORTED`），不猜测来源、不降级、不返回空安全列表。本地声明只能加强远端保护，不能撤销服务端标记。整项隐藏可省略 `value`，但必须携带根隐藏路径。可选敏感字段缺失时，`redactedPaths` 为空列表且 `value` 正常展示。缺明文不等于未配置。
  - 回写与回退：不要把脱敏输出直接回写，`********` 不是保留旧值的指令。服务端回退至不支持该协议的版本后，新客户端配置查询将返回拒绝。用户必须保留协议能力或配套调整客户端版本。回退旧版本前，必须给已存模板实例补充具体键的顶层 `secret: true` 声明。

- 持久化状态管理 (`ad state`)：
  ```bash
  # 列出状态项
  ad state list [prefix] [-P, --package <id>] [-a, --action <actionId>] [-n, --namespace <ns>]
  # 列出状态键名
  ad state keys [prefix] [-P, --package <id>] [-a, --action <actionId>] [-n, --namespace <ns>]
  # 读取状态值
  ad state get <key> [-P, --package <id>] [-a, --action <actionId>] [-n, --namespace <ns>]
  # 写入状态键值（支持秒级过期 TTL）
  ad state set <key> [value] [--ttl <seconds>] [-P, --package <id>] [-a, --action <actionId>] [-n, --namespace <ns>] [--stdin | --stdin-field <field>] [-- <assignments...>]
  # 移除状态项
  ad state delete <key> [-P, --package <id>] [-a, --action <actionId>] [-n, --namespace <ns>]
  # 移除全部状态数据
  ad state clear [prefix] [-P, --package <id>] [-a, --action <actionId>] [-n, --namespace <ns>] [--all]
  ```
  - 状态仍为整键替换，不合并旧对象。`-a` Action 作用域、`-n` 命名空间、`ns:key` 复合键与 `--ttl` 秒级存活时间规则不变。
  - 原始正文可与补充字段组合写入：
    ```bash
    ad state set article -n drafts --stdin-field content -- title=草稿 tags.0=笔记 < article.md
    ```
  - 状态读取可能展示原文，不具有配置安全视图的自动脱敏保障。stdin 不是凭据安全保存机制。

---

### 外部 MCP 统一接管 (`ad upstream`)

ActionDock 将外部 Streamable HTTP 与本机 STDIO MCP 服务纳管为一等虚拟包（命名格式为 `mcp.<name>`），复用 `DefaultPackageRuntime`、AES-256-GCM 凭据加密、多视图白名单与执行审计主链。系统严格分离「声明式配置」与「机器生成的同步缓存」：

- 声明式配置文件：`~/.actiondock/upstreams.json`（受 `ACTIONDOCK_HOME` 重定向），兼容业界通用的 `mcpServers` 结构（含 `url` 推断为 HTTP，含 `command` 推断为 STDIO，默认 `enabled: true`）。该文件严禁写入同步时间戳、哈希或明文密钥，支持手工编辑与命令维护。
- 工具快照缓存：`~/.actiondock/upstream-snapshots/<name>.json`，集中记录 `syncedAt`、`snapshotDigest`、`serverInfo` 与归一化后的工具元数据。`ad upstream sync` 仅重写快照缓存，不修改 `upstreams.json`。
- 工具名确定性归一化：同步时按词边界拆分驼峰与连续大写缩写（如 `getHTMLContent` 转为 `get_html_content`，`createPR` 转为 `create_pr`，`v2.listFiles` 转为 `v2_list_files`），将点号与非法字符替换为 `_` 并折叠边缘下划线；原始名保留在 `annotations["actiondock.mcp"].originalToolName` 中供实际 `tools/call` 使用；同上游归一化重名直接拒绝并抛出 `UPSTREAM_TOOL_CONFLICT`。
- 凭据加密与摘要驱逐：敏感请求头（`secretHeaders`）与敏感环境变量（`secretEnv`）仅在 `upstreams.json` 中声明配置键映射，实际密钥经 `ad config set <KEY> -P mcp.<name> --browser` 或 `--stdin` 写入 `~/.actiondock/data/mcp.<name>/runtime.db` 加密保存。连接池在每次执行前校验当前生效连接参数与解密凭据的摘要，摘要变化时自动将旧连接标为退役（排空在途调用后关闭）并以新凭据重连，无需重启服务。
- 传输与环境安全红线：HTTP 上游对非回环明文 `http://` 默认拒绝并抛出 `INSECURE_TRANSPORT`（仅显式配置 `allowInsecureHttp: true` 时豁免）；STDIO 上游仅向子进程传递最小基础系统路径与显式 `env` / 解密后 `secretEnv`，绝不透传宿主全量环境变量。反向请求桥接白名单 `allowBridge` 默认仅放行 `["progress"]`，严禁默认放行 `elicitation`、`sampling`、`roots`。

- 登记外部 MCP 上游 (`ad upstream add`)：
  ```bash
  # 登记远端 Streamable HTTP 上游（敏感请求头映射为加密配置键）
  ad upstream add github --url https://api.githubcopilot.com/mcp/ \
    --header X-Client=actiondock \
    --secret-header Authorization=AUTH_HEADER \
    --deny-tool delete_repository --no-sync
  ad config set AUTH_HEADER -P mcp.github --browser
  ad upstream sync github

  # 登记本机 STDIO 上游
  ad upstream add filesystem --command npx \
    --args -y,@modelcontextprotocol/server-filesystem,/workspace \
    --cwd /workspace --env NODE_ENV=production \
    --secret-env API_TOKEN=FS_API_TOKEN --idle-timeout 600000
  ```
  支持参数：`--url <url>`、`--header <K=V>`、`--secret-header <Header=ConfigKey>`、`--allow-insecure-http`、`--command <cmd>`、`--args <args...>`、`--cwd <dir>`、`--env <K=V>`、`--secret-env <Env=ConfigKey>`、`--allow-bridge <caps>`、`--timeout <ms>`、`--idle-timeout <ms>`、`--allow-tool <pattern>`、`--deny-tool <pattern>`、`--no-sync`。写盘后默认立即同步快照（传入 `--no-sync` 可跳过以便先录入加密凭据），若 `local-shared` 在线则主动触发刷新。

- 批量脱敏导入 `mcpServers` 配置 (`ad upstream import`)：
  ```bash
  # 先预览导入计划与识别出的敏感凭据
  ad upstream import ./mcp.json --dry-run
  # 正式导入（自动剥离明文密钥并迁入 mcp.<name> 加密库）
  ad upstream import ./mcp.json [--overwrite] [--no-sync]
  ```
  解析主流客户端 `mcpServers` JSON 配置，自动识别敏感请求头与环境变量并迁入对应 `mcp.<name>` 包级加密库，`upstreams.json` 仅保留键名引用。若 `local-shared` 在线则同步触发刷新。

- 同步工具元数据快照 (`ad upstream sync`)：
  ```bash
  ad upstream sync [name]
  ```
  连接指定上游或全部已启用上游拉取最新工具列表，仅重写 `upstream-snapshots/<name>.json` 并输出增删改差异；若 `local-shared` 在线则触发刷新并向客户端推送目录变更通知。

- 查看上游列表与详情 (`ad upstream list`)：
  ```bash
  ad upstream list [name] [--json]
  ```
  不带参数时列出全部上游脱敏摘要；传入 `<name>` 时展示该上游完整脱敏配置、快照同步状态与已同步工具数量。

- 移除外部 MCP 上游 (`ad upstream remove`)：
  ```bash
  ad upstream remove <name>
  ```
  从 `upstreams.json` 移除条目，清理对应快照缓存与包级加密配置，并通知在线的 `local-shared` 驱逐旧连接与虚拟包。

---

### 远程微服务与协议适配 (`ad serve`, `ad mcp`, `ad profile`)

- `ad serve --managed <name>` 启用持久化角色与令牌管理。管理员可在 `/console/` 创建视图，批量签发与停用个人令牌，并查看操作日志。受管模式使用 `-d` 选择服务目录，禁止混用静态视图、根令牌和启动授权参数。使用方以服务根地址创建 Profile，角色调整后无需修改连接地址。
- `ad console [name]` 打开服务控制台，缺省按需连接或启动 `local-shared`。`ad console --server <url>` 打开显式地址的控制台。`--no-console` 和 `--mcp-only` 关闭控制台与管理接口。回环以外的管理访问需 `--console-remote`、原生 HTTPS、`--public-url` 及独立的 `ACTIONDOCK_CONSOLE_TOKEN`。普通业务令牌无法登录控制台。
- 分发前在 `ad serve` 设置 `--public-url <url>`，由控制台生成 Profile 与 MCP 接入配置。将凭据通过可信渠道单独交付，并在目标环境设置对应变量，再运行 `ad profile test <name>` 和 `ad list -p <name>`。断链后先读取业务状态确认修改结果，避免自动重复签发或重置。
- 受管运行记录按服务、令牌和当前角色权限隔离。管理员可查看本服务的动作输入、输出和错误。本机控制台可显式纳入未标记服务的旧记录。新发起的调用记录当时的令牌名称和角色，旧记录可能没有令牌名称。停用、重置、删除凭据或收紧角色后，旧权限的后续访问会被拒绝，受影响的 MCP 会话需重新建立。已受理任务可结束，撤销凭据不等同于取消运行。
- 操作审计记录控制台登录、退出、角色与令牌变更、凭据查看及服务设置修改。成功认证后的记录包含管理员登录方式和会话关联标识。标识可关联同一次登录后的操作。业务配置与状态 API 的调用不在该日志范围内。

- 启动 HTTP/HTTPS 微服务 (`ad serve`)：
  ```bash
  ad serve [-p, --port <port>] [-H, --host <host>] [-t, --token <token>] [-P, --package <package-id>] [-A, --action <action-ref>] [--views-file <path>] [--https] [--tls-cert <path>] [--tls-key <path>] [--tls-ca <path>] [--tls-passphrase <passphrase>] [--allow-insecure-no-auth] [--cors-origin <origin>] [--max-body <size>] [--no-mcp] [--mcp-only] [--reload dev|version|off] [--shared] [--exposure flat|gateway] [--auto-idle <duration>] [--shutdown-grace <duration>] [--max-execution-time <duration>] [--max-concurrent-runs <count>] [--max-concurrent-runs-per-package <count>] [--access-log] [-d, --dir <path>] [--data-dir <path>]
  ```
  `ad serve` 是 ActionDock 唯一的 HTTP 与 MCP 服务端命令（`@actiondock/mcp` 导出 `createDualEraMcpHttpHandler` 挂载于 `startActionDockServer`）。服务支持 REST、SSE 与双代次双向 MCP 接口，并在根路径与各命名视图下同时暴露 `/mcp`（沿用服务端默认暴露模式）、`/mcp/flat` 与 `/mcp/gateway`。支持通过 `-P, --package` 指定包授权白名单。支持通过 `-A, --action` 指定动作授权白名单。两份白名单取并集授权。越权访问返回 403 `ACTION_FORBIDDEN`。服务原生支持 HTTPS 协议。仅传入 `--https` 时自动在本地签发并复用自签名证书。传入 `--tls-cert` 与 `--tls-key` 时加载生产机构证书。
  - 参数说明：
    - `-d, --dir <path>`：指定包目录或包含多个子包的工作区目录，支持多次传入。路径自身含 `actiondock.json` 按单包加载，否则扫描子目录加载全部 Action 包（同时兼容源码型 Skill 与普通 Action 包，不要求存在 `SKILL.md`）。显式传入不存在或未发现任何包的路径时立即报错退出，禁止向上回退或静默加载零个包。
    - `--reload <mode>`：控制单宿主 `node:worker_threads` 按包代次隔离热换代模式，可选 `dev`、`version`、`off`。`--shared` 默认开启 `version`，普通 `ad serve` 默认 `off`：
      - `dev`：对挂载目录中的 `actiondock.json`、`actions/`、`playbooks/` 与 `package.json` 启用防抖监听（默认 300 毫秒），保存源码即触发单包无感换代，端口、MCP 会话与外部 MCP 长连接不中断，旧代次 Worker 排空在途调用后终止并彻底释放 ESM 内存。
      - `version`：不监听零碎源码，仅在请求节流巡检（默认不小于 2 秒）发现包版本或清单摘要变动、挂载目录增删，或执行 `ad serve reload`（可用 `-P, --package <package-id>` 只重载目标包）时触发换代；同时监听 `upstreams.json` 与 `upstream-snapshots/` 热更新 `mcp.*`。待换代期间带新清单摘要的共享请求不会命中旧实现，服务在受理前对目标包做一次串行刷新，仍不匹配时以 `ACTION_PACKAGE_VERSION_CONFLICT` 拒绝。单包预检失败保留旧代次并记录诊断，其他包照常更新。
      - `off`：关闭热换代，保持主线程静态装载。
    - `--shared`：以本机共享聚合模式启动 `local-shared`。未指定 `--port` 时强制绑定 `127.0.0.1:0`（内核分配空闲端口），未指定令牌时自动生成高熵随机令牌，强制关闭查询参数令牌（`allowQueryToken: false`），并将 `reusable: true` 原子写入 `~/.actiondock/servers/local-shared.json`（Unix 权限 `0600`）。凡未显式传入 `--shared` 的普通 `ad serve` 默认标记 `reusable: false`，绝不被本机共享发现机制复用。
    - 共享服务按包懒加载：启动、`ad list`、`ad describe` 与 MCP 工具发现只读清单、规程与授权范围，不导入业务模块；首次获准执行时只加载目标包，并发首次调用同一目标包只初始化一个代次，首次加载失败只影响该包并保留诊断。共享路径要求依赖已就绪，不安装依赖、不修改源码目录，缺依赖或有未恢复事务时在业务代码运行前返回 `DEPENDENCIES_NOT_READY` 或 `PROJECT_RECOVERY_REQUIRED`（`details.phase` 为 `load`）。未指定 `--data-dir` 且热换代未关闭时，`/health` 发布 `capabilities.sharedExecution: 1`，显式 `ad run --shared` 与按策略进入共享实例的调用以该精确等级放行；自定义数据目录不发布该能力。宿主明确接线租约表后另发布 `capabilities.sessionLeases: 1`。
    - `--mcp-only`：纯 MCP 协议服务模式，仅保留 `/health`、`/ready`、`OPTIONS`、回环 `/_control/*` 与全部 `/mcp*` 路由（根路径及 `/views/<view>/mcp*`），对所有 `/api/v2/*` REST 路由返回 404。`--mcp-only` 与 `--shared` 严格互斥（因 `local-shared` 同时承接 `ad run mcp.*` REST 复用委托），混用时立即报参数错误退出。
    - `--exposure <mode>`：配置内嵌 `/mcp` 根端点与 `/views/<view>/mcp` 的默认暴露模式，可选 `flat`（默认，平铺全部授权工具）或 `gateway`（四元工具检索网关模式，恒定仅注册 `search_actions`、`describe_action`、`run_action`、`read_playbook`，均受视图 `EffectiveServerPolicy` 约束）。无论默认值如何，服务端均同时开放显式子路径 `/mcp/flat` 与 `/mcp/gateway`（及视图对应子路径），共享同一 `InMemoryServerEventBus` 供不同客户端并行接入。
    - `--auto-idle <duration>`：开启空闲自退。通知长流连接、在途请求、运行和准备中的任务、有效和清理中的租约全部归零后开始计时，业务请求或长流使计时取消。存活、就绪和本机状态查询不延长空闲计时。活动归零后重新计时；持续归零满宽限期后优雅退出并清理运行态文件。取值支持纯毫秒数或带单位时长（`500ms`、`30s`、`5m`、`1h`、`2d`），不带数值时使用默认 60 秒。手动执行 `ad serve --shared` 时默认不开启，服务常驻；`--auto-idle 0` 表示一归零立即退出而非关闭，关闭的方式是不传该参数。
    - `--shutdown-grace <duration>` 配置停机时允许在途调用自然完成的时长，默认 5 秒。排空期间拒绝新的根调用。
    - `--max-execution-time <duration>` 配置根调用执行时间上限。省略执行时限时采用该上限，显式请求超出上限时返回 `INVALID_ARGUMENT`。
    - `--max-concurrent-runs <count>` 与 `--max-concurrent-runs-per-package <count>` 分别配置宿主根调用及单包运行上限。单包默认上限为 32。
    - `--access-log` 输出 HTTP 方法、状态码与处理耗时。业务日志和进度通过运行事件读取。
    - 日志边界：前台运行的 `ad serve` 严格仅向 stdout 与 stderr 输出日志；仅后台脱离终端的 `local-shared` 写入有界双文件轮转日志（`~/.actiondock/servers/local-shared.log` 与 `.log.1`，单文件上限 5 MiB）。
    - 回环安全与双代次双向 MCP：服务监听回环地址时默认开启零依赖 `Host` 与 `Origin` 防 DNS Rebinding 校验；CORS 自动放行 `Mcp-Session-Id` 与 `MCP-Protocol-Version` 并暴露 `Access-Control-Expose-Headers: Mcp-Session-Id`。MCP 端点同时支持 2026 协议（`subscriptions/listen`、自动 SSE 升级）与 2025 协议（`GET /mcp*` SSE、`DELETE /mcp*`、与 `(viewName, exposure)` 严格绑定的有状态 `Mcp-Session-Id` 会话池及工具/资源/提示词全量句柄对账，跨视图或跨暴露模式复用会话返回 403，未知或过期返回 404），并将 `ctx.progress` 实时转发为 `notifications/progress`、将 `ctx.log` 经 `ctx.mcpReq.log` 按客户端 `logging/setLevel` 推送。
    - `-P, --package <package-id>`：包授权白名单，授予所列整包当前与未来全部动作。可多次指定或使用逗号分隔。`-P '*'` 是显式全量访问标记（不支持其他通配模式），仍不自动开启管理端点。
    - `-A, --action <action-ref>`：动作授权白名单，仅接受 `packageId/actionId` 全限定精确引用。拒绝短名与通配符，可多次指定或使用逗号分隔。只想暴露 `pkg-a/read` 时只写 `-A pkg-a/read`，不要再授权整包。未声明 `-P/-A` 时默认视图没有任何授权，服务无动作可用。
    - `--views-file <path>`：指定包含虚拟投影视图配置的外部 JSON 配置文件路径。支持在单个服务监听端口上划分多个虚拟视图。各视图具备独立权限策略。合并优先级高于 `actiondock.json` 中的 `server.views`。

- 管理本机常驻服务 (`ad serve ps` / `status` / `reload` / `restart` / `stop` / `logs`)：
  ```bash
  # 列出本机活跃服务实例及可复用状态
  ad serve ps [--json]
  ad serve status [name] [--json]
  # 手工触发指定实例的热换代与上游刷新（默认 local-shared；-P 只重载目标包）
  ad serve reload [name] [-P, --package <package-id>]
  ad serve restart [name] [--timeout <duration>] [--json]
  # 优雅排空并停止指定实例（默认 local-shared）
  ad serve stop [name]
  # 查看后台共享实例的有界轮转日志（默认 local-shared）
  ad serve logs [name] [-n, --lines <count>]
  ```
  - `ps` 显示已验活实例的服务版本。`status` 同时显示本机 CLI 版本，JSON 输出包含 `versionMismatch`。`status --json` 另含 `pendingPackages`（尚待装载的包 ID）与 `idleReleasedPackages`（启用闲置回收时列出线程已释放但目录仍可查询的包 ID）、`sharedExecution`（发布时的能力等级）与 `reloadFailures`（按包的换代诊断）。`pendingUpdates` 列出因租约暂缓换代的包和目标版本，`leases` 给出 `active`、`closing`、按包与代次计数及可用的 `suspension`、`lastCleanupFailure`。响应不含会话引用和凭据。
  - 安装新版 CLI 后，使用 `restart` 切换命名服务。旧实例验证自己安装目录中的 CLI 版本，再按启动时配置的停机宽限排空任务。有有效或清理中的租约时，显式重启以 `STORAGE_BUSY` 拒绝，`affectedPackages` 列出阻塞包与计数。由会话持有者关闭资源或等待到期。自动升级也会等租约和在途工作结算。替换进程沿用端口、启动参数、环境和数据目录，在后台运行。显式 `--log-file` 继续生效，未指定时使用服务的默认轮转日志。
  - `--timeout` 默认 60 秒，只控制命令等待新版就绪的时间。若返回 `SERVICE_RESULT_UNKNOWN`，先检查 `ad serve ps` 和服务日志，再决定后续操作。
  - 新版 `ad mcp` 连接按需拉起的 `local-shared` 时，发现同主版本的旧稳定版即可申请切换。在途任务归零后启动新版。手动启动的常驻服务由用户执行 `restart`。当前服务缺少重启能力时，先停止旧服务，再由新版启动。
  `status`、`reload`、`restart` 与 `stop` 经由回环保护且 Bearer 鉴权的控制端点触发，仅接受管理令牌，拒绝查询令牌与受限视图令牌。
  - 单端口多权限与虚拟投影视图：
    - 声明方式：支持在 `actiondock.json` 的 `server.views` 声明多视图配置，或通过 `--views-file <path>` 传入外部配置文件。命令行指定的文件优先级高于清单配置。同名视图按字段覆盖合并。显式提供的字段整项替换基础侧取值。仅覆盖 `token` 等其他字段时，不移除基础视图已有的授权字段。安全字段不会丢失。
    - 视图可用 `tokenEnv` 引用环境变量。令牌变量未设置或为空时启动失败。同一来源的同一视图只能声明 `token` 或 `tokenEnv`。更高优先级的来源可覆盖凭据来源。
    - 权限完全隔离：在单个监听端口下划分出多个虚拟端点视图。各视图具备独立安全策略。这免去了为不同角色启动多个服务的成本。各视图拥有独立的鉴权 Token 与授权策略。系统会拦截越权调用并返回 403。
    - 并集授权语义：每个视图以 `packageAllowlist` 与 `actionAllowlist` 声明授权范围。两份白名单取并集：
      ```json
      {
        "views": {
          "default": {
            "packageAllowlist": [],
            "actionAllowlist": [],
            "enableMcp": false
          },
          "agent": {
            "token": "agent-secret",
            "packageAllowlist": ["github-tools"],
            "actionAllowlist": ["ci-tools/trigger-build"]
          }
        }
      }
      ```
      `packageAllowlist` 中的包获得整包能力授权。这覆盖该包当前与未来新增的全部动作。新增包内动作时无需修改视图配置。评估暴露面时需将其视为该视图的永久授权面。`actionAllowlist` 仅接受 `packageId/actionId` 全限定精确引用。拒绝短名与通配符。只想授权某个包的单动作时只写 `actionAllowlist`，不再授权整包。两份白名单取并集。某一白名单省略或为空数组只表示不增加该项授权。这不会取消另一白名单的有效授权。两份白名单均无授权时，执行请求返回拒绝。`packageAllowlist: ["*"]` 为显式全量访问标记，适用于全开放管理视图，仍不自动开启 `enableManagement`。
    - 视图独立性：命名视图不继承默认视图的白名单与 Token。命令行 `-P/-A` 不是所有视图的共同权限上限。通过 `/views/agent/...` 或对应 Token 请求该视图时，授权声明不会改变执行宿主已装载能力的实际边界。默认视图无授权时不暴露包与动作。管理员全授权视图显式使用 `["*"]`。声明命名视图不会关闭根路径。部署时应为默认视图显式声明 `packageAllowlist: []`、`actionAllowlist: []` 并关闭其 MCP。或者为默认管理视图配置独立 Token 与授权。
    - 调用边界：视图授权限制对外入口，不是 Action 代码沙箱。已授权 Action 内部的 `ctx.actions.invoke` 仍按 `uses` 与运行时依赖规则执行。授权前应评估其实现与依赖。不能将客户端无法直接调用某动作理解为动作内部无法调用它。
    - 历史清理边界：受限授权下，`runs/clear` 必须显式指定已获整包授权的包，或精确到已授权动作。无范围的清理、对单动作授权包的整包清理与全局 `runs/clean-expired` 均返回 403。`packageAllowlist: ["*"]` 保留全局清理能力。
    - 最小发现投影：仅持有单动作授权的包在信息与发现接口中仅返回最小身份元数据。元数据包括 `id`、`name`、`version`、`description` 与已授权动作列表。接口不暴露完整动作清单、规程、配置定义或目录路径。整包授权的包返回安全脱敏后的完整结构。动作清单以真实注册能力为准。缺少包内清单时补查目录。查询失败透明报告错误，不用授权声明伪造发现结果。单动作授权不推导整包能力。目标包的其余动作、规程与 `doctor` 诊断均拒绝。MCP 工具列表与资源提示同样不包含未授权内容。
    - 管理端点门禁：通过 `enableManagement` 精细化控制配置与状态端点（`/api/v2/config` 与 `/api/v2/state`）。端点默认关闭，仅对显式授权的视图开放。`packageAllowlist: ["*"]` 不自动开启管理能力。受限授权下 `package=global` 特殊值不能绕过包级授权。
    - 专属协议端点：各视图提供独立的 MCP 端点 `/views/:viewName/mcp`、`/views/:viewName/mcp/flat`、`/views/:viewName/mcp/gateway` 与 RESTful 端点 `/views/:viewName/api/v2/*`。端点根据授权策略严格暴露纯净工具集，杜绝元数据泄露。

- 启动 Model Context Protocol 协议 STDIO 入口 (`ad mcp`)：
  ```bash
  # 默认本机共享桥接（无论当前目录如何，始终连接或按需拉起 local-shared）
  ad mcp [--exposure flat|gateway]
  # 远端 HTTP/MCP 服务桥接（支持 /views/<view> 虚拟视图地址）
  ad mcp -p <profile> [--exposure flat|gateway]
  ad mcp -s <url> [-t <token>] [-k, --insecure] [--allow-insecure-http] [--exposure flat|gateway]
  # 本地独立隔离 STDIO 进程（与当前客户端同生共死，不接入 local-shared）
  ad mcp [-d, --dir <path>] [-P, --package <package-id>] [--all] [--standalone] [--exposure flat|gateway] [--timeout <duration>] [--data-dir <path>]
  ```
  `ad mcp` 是唯一的 STDIO 入口命令，采用全仓统一目标选项并实施严格三分支分发（参数冲突直接抛出参数错误，绝不按当前目录猜测）：
  - 默认本机共享桥接（未传 `-p`/`-s` 与 `-d`/`-P`/`--all`/`--standalone`）：无论 `process.cwd()` 指向何处，始终作为瘦 STDIO 桥接自动发现已在线的 `local-shared`（校验 PID 与 `GET /health` 的 `instanceId`），未运行时持异步启动锁在后台按需拉起，并在 STDIO 与回环 HTTP `/mcp`、`/mcp/flat` 或 `/mcp/gateway` 之间双向透传请求与持久通知流。多个 IDE 可在同一 `local-shared` 上并发使用 `flat` 与 `gateway` 暴露模式而互不覆盖。由桥接按需拉起的 `local-shared` 在所有通知流与在途任务归零后经默认 60 秒防抖宽限期自动退出（需要自定义宽限期时先手动执行 `ad serve --shared --auto-idle <duration>` 启动共享服务，桥接会直接复用已在线实例）。后端意外重启换端口时，桥接仅对尚未发出的新请求自动重连、重放缓存的 `initialize` 与 `logging/setLevel` 并向客户端补发 `list_changed` 通知；任何已发出在途的 `tools/call` 遭遇断链时立即返回 `SERVICE_RESULT_UNKNOWN`，严禁重放。发现阶段区分记录缺失、确认原进程已失效与阻塞：前两者才允许按需拉起；注册记录损坏、非回环地址、进程存活但验活超时、实例不符或标记为不可复用时一律拒绝而不视为缺席，不覆盖记录、不启动第二个实例，按诊断执行 `ad serve ps`、`ad serve status` 与 `ad serve logs` 排查。
  - 远端服务桥接（传入 `-p, --profile <name>` 或 `-s, --server <url>`）：跳过本机运行态文件与启动锁，将任意远端 `ad serve`（含 `/views/<view>` 虚拟视图 URL）桥接为本机 STDIO；按 `--exposure` 拼接 `/mcp`、`/mcp/flat` 或 `/mcp/gateway`（自动避免重复 `/mcp`）。严禁与 `-d`/`-P`/`--all`/`--standalone`/`--data-dir` 混用；非回环明文 `http://` 默认拦截并抛出 `INSECURE_TRANSPORT`（仅显式 `--allow-insecure-http` 豁免）；支持 `-k, --insecure` 跳过内网自签名证书校验；若远端不支持 `/mcp/gateway` 而返回 404，桥接立即显式报错且绝不静默降级至 `flat`；在途 `tools/call` 断链同样严守 `SERVICE_RESULT_UNKNOWN` 零重放红线。
  - 本地独立隔离 STDIO（显式传入 `-d, --dir <path>`、`-P, --package <package-id>`、`--all` 或 `--standalone`）：拉起与当前客户端同生共死的独立 STDIO 进程，不接入也不影响 `local-shared`。严禁与 `-p`/`-s`/`-t`/`-k`/`--allow-insecure-http` 混用。本地单项目调试请显式传入 `ad mcp -d .` 或 `ad mcp --standalone`。
  - 检索网关模式（`--exposure gateway`）：替代默认的 `flat` 平铺模式，恒定仅注册四个受策略约束的元工具，避免海量工具撑爆模型上下文：
    - `search_actions`：按 `query`、`packageId`、`tag` 检索可见动作与规程摘要，内置游标分页（默认 `limit` 20，上限 50），无过滤条件时优先返回包级概览与首页条目。
    - `describe_action`：查询指定动作的完整入参出参 Schema 与示例。
    - `run_action`：按完全限定引用（`packageId/actionId`）执行动作，支持实时进度、日志推送与上游多模态 `content` 原生透传。
    - `read_playbook`：读取整包授权范围内的操作规程正文。
  - 命令入口即授权边界：本地独立 STDIO 模式的选定执行环境由命令入口显式授权。`-P, --package` 声明整包授权白名单，`--all` 显式授权选定执行环境中的全部包，`-d` / `--standalone` 显式授权当前选定环境。直接调用 MCP 库且未声明白名单时，工具清单为空。入口授权不改变执行宿主已装载能力的实际边界，也不是 Action 代码沙箱。`-d, --dir <path>` 显式指向不存在或不含任何包的目录时立即报错退出。HTTP 形态的 MCP 服务统一由 `ad serve`（或 `ad serve --mcp-only`）提供。

- 管理远端执行环境配置 (`ad profile`)：
  ```bash
  ad profile list
  # 添加环境（内网自签名证书服务支持传入 -k, --insecure 跳过合法性校验）
  ad profile add <name> --server <url> [--token <token>] [--token-env <env>] [-k, --insecure]
  # 更新已有环境属性或切换安全策略
  ad profile update <name> [--server <url>] [--token <token>] [-k, --insecure] [--no-insecure]
  ad profile use <name>
  ad profile show [name]
  ad profile rm <name>
  ad profile test [name]
  ```

- 远程连接目标通用选项：
  所有支持远端调用的命令（`run`、`runs`、`state`、`config`、`doctor`、`info`、`list`、`describe`、`playbook`、`mcp`）均已统一支持目标连接参数：
  `-p, --profile <name>`、`-s, --server <url>`、`-t, --token <token>`、`-k, --insecure`、`--allow-insecure-http`。

- 命令目标与内部依赖绑定的区别：
  - `--profile` 与 `ad profile use` 选择主 Action 所在的执行宿主。这不会把所有 `ctx.actions` 子调用强制改到同一目标。
  - 子调用通过 `ctx.actions.invoke(ref, input, { binding: "primary" })` 选择调用方 `.actiondock/bindings.json` 中的命名绑定。该文件及其引用的 Profile 在执行主 Action 的宿主上解析。
  - 当前没有 `ad run --binding`、`ad link --profile` 或通过 `ad config set` 管理绑定的命令。不要把 SDK 的 `binding` 当成 CLI 参数或业务入参。
  - 已取得远端执行标识时使用 `ad runs show <remoteRunId> --profile <name>`。只有子调用请求标识时使用 `ad runs list --request-id <requestId> --profile <name>` 反查。
  - 完整规则与显式降级示例见 [action-bindings.md](action-bindings.md)。

---

### 本地路由挂载与调试 (`ad link`, `ad unlink`)

- 注册本地包至本机路由表 (`ad link`)：
  ```bash
  ad link [path] [-r, --recursive] [-w, --workspace]
  ```
  面向本地未发布源码开发联调与常驻共享服务目录挂载。命令仅更新本地注册表（`~/.actiondock/registry.json`），不修改项目依赖。工作区是包含多个 ActionDock 子包的父目录（同时支持源码型 Skill 与普通 Action 包），登记后会自动扫描子包并供 `local-shared` 启动与热换代消费。传入 `-w, --workspace` 可预先登记当前尚无子包的空工作区目录，后续落入其中的子包自动被发现。

  身份冲突比较有效完整包 ID 与真实目录。完整 ID 精确匹配优先于短名称。同短名称但不同完整 ID 不构成 `PACKAGE_ID_CONFLICT`。按短名称匹配到当前包时，仍校验该包完整 ID 冲突。失效路径与损坏清单不作为有效身份参与冲突。独立包清单修改 ID 后，查询按当前清单生效。链接在注册表锁内校验已有包、工作区动态子包及本次工作区内部重复。校验通过后统一同步索引。连续重命名或交换 ID 不会覆盖其他有效来源。发生冲突时不覆盖原记录，也不残留本次部分登记。后续查询与执行仍会校验动态冲突。当前工程不能静默覆盖另一份同 ID 链接包。

- 解除本地包注册 (`ad unlink`)：
  ```bash
  ad unlink [id|path]
  ad unlink --prune
  ```
  `ad unlink` 支持当前完整 ID 或物理路径。命令移除同来源旧别名，且不误删其他有效来源。`--prune` 可一键清理物理路径不存在的悬空失效软链。包 ID 冲突时先用 `ad doctor` 查看来源，再执行 `ad unlink "多余工作区根目录"` 或解除多余的独立包目录。之后重新链接所需来源。若重复 ID 来自同一工作区内部，应修正子包清单 ID 或移出多余目录。只解除后再重新链接同一工作区不能消除内部重复。解除工作区会同时解除其中其他包。只解除子包记录不能阻止工作区重新发现该子包。`ad unlink` 不要求包集合先成功加载。存在冲突时按独立包目录或工作区根路径仍可解除。修复后重新启动已有的 `serve`、MCP 等常驻宿主。
