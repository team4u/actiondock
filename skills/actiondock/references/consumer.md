# 参考手册：Agent Skill 消费与使用指南

本参考手册面向智能体宿主环境。它规范技能资产安装与客户端装载路径。它规定 Agent 在缺依赖时的自举步骤。它引导智能体正确调度与执行技能。

---

## 技能资产架构

导出的 Agent Skill 资产具备标准化、自包含的目录结构：

```text
               ┌─ SKILL.md                 # 智能体技能说明与规程索引
               ├─ playbooks/               # 领域标准操作规程
Agent Skill ───┼─ actions/                 # 原子能力契约与业务实现
               └─ dist/ 或 node_modules/   # 编译产物与物化依赖
```

---

## 技能获取与安装途径

### 从 GitHub 一键安装技能

通过技能管理工具直接从 GitHub 开源仓库发现与安装技能：

```bash
# 全局安装官方技能（供当前机器所有智能体使用）
npx skills add team4u/actiondock -g -y

# 全局安装第三方仓库技能
npx skills add <owner/repo> -g -y

# 查看与维护已安装技能
npx skills list -g
npx skills update
npx skills remove <skill-name>
```

- 常用参数：
  - `-g, --global`：全局安装至当前用户目录。
  - `-y, --yes`：跳过交互式确认，适用于自动化脚本与智能体自治安装。
  - `--copy`：强制独立拷贝文件而非生成符号链接。

---

## Agent 按需自举工序（环境未就绪或缺依赖时）

用户获取或安装技能后，智能体直接调用即可。本地 `ad run` 默认支持在无 `node_modules` 时自动完成源码包缺失直接生产依赖冷首装。若遇到命令不存在（如 `ad: command not found`）或依赖损坏错误，智能体在目标环境中按以下步骤排查自愈：

- **级联依赖准备**：本地 `ad run` 在首次调用前准备主动作与宿主快照中已有的本地子动作。`uses` 仅授权。未调用的包不会单独触发准备。远端子调用不准备本机同名包。子包准备失败不重跑父动作，也不撤销此前副作用。
- **安装范围**：正式 Action 包依赖可能在建图前引导准备。一次安装按安装根与工作区清单执行。运行时不扩大宿主包图。SDK、`ad serve`、`ad mcp` 默认不新增按需首装。详见 [developer.md](developer.md#本地包执行前准备)。
- **确认运行时底座**：确保目标机器具备 Node.js 执行环境（建议版本大于等于 24.12.0）。
- **安装命令行工具链**：若终端提示 `ad: command not found`，执行 `npm install -g @actiondock/cli`。若受限无全局权限，亦可通过 `npx @actiondock/cli` 执行。
- **禁止安装策略遵守**：若调用显式指定了 `--no-install` 或环境变量 `ACTIONDOCK_AUTO_INSTALL=false`，代表当前调用明确禁止安装依赖。智能体必须严格遵守该策略并报告依赖未就绪。严禁擅自执行安装命令绕过策略。
- **修复已有损坏依赖或显式预装**：依赖缺失损坏或用户要求预先准备时，进入技能根目录。按项目实际使用的包管理器执行安装：
  ```bash
  # npm 项目
  npm install --omit=dev

  # bun 项目
  bun install --production
  ```
  > 多包复合套件技能在聚合根目录下执行一次安装即可物化所有子包依赖。
- **全局注册挂载**：若未全局注册，在技能根目录执行注册命令：
  ```bash
  ad link .
  ```
  该命令会自动将技能登记至本机全局路由表中（`~/.actiondock/registry.json`），使智能体在任意工作目录下均可直接调用。
- **契约查验与试跑**：
  ```bash
  # 查验 Action 接口契约（编码顾问）
  ad describe <package-id>/<action-id>
  # 试执行调用（扁平参数规范传参，默认自动首装生产依赖）
  ad run <package-id>/<action-id> -- key=value
  ```

  `describe` 查询未命中（动作或包不存在）时以退出码 2 退出并提示 `ad list` 探索可用动作；网络不可达、鉴权失败等真实失败透传原始错误码与消息并以退出码 1 退出。目录型入口（`node ./entry.mjs describe`）同样遵循此分流。智能体应先以退出码区分「标识写错」与「环境故障」，前者修正标识后重试，后者转向环境排查。

---

## 技能包含远端依赖时

- 区分调用宿主与依赖目标：`ad run <pkg>/<action> --profile office` 将主 Action 放到远端执行。Action 内部的本地与远端依赖由该宿主的命名绑定决定。切换 CLI 默认 Profile 不能代替依赖绑定。
- 部署后单独配置：构建或导出的技能不携带开发机的 `.actiondock/bindings.json` 与 Profile 凭据。请在执行调用方 Action 的宿主上配置 Profile、环境变量与绑定。随后重新生成宿主以使其生效。
- 不盲目安装远端源码：纯远端依赖通过 `uses` 与命名绑定使用。用户无需执行 `ad add` 或 `ad link` 把其实现复制到本机。若显式绑定了本地备用实现，该实现才需要在调用方宿主可用。
- 出错后定位正确环境：结合父任务日志及错误详情中的字段定位。字段包括 `profile`、`remoteRunId`、`requestId` 与 `resultUnknown`。在对应远端查询执行记录。不能拿父任务的请求标识代替子调用标识。
- 不把失败等同于未执行：远端超时或断链时，系统不自动重跑有副作用的操作。父任务取消后不启动备用调用。
- 技能依赖外部 MCP 上游时：导出的技能资产与交付产物绝不包含开发机的 `upstreams.json`、工具快照、加密凭据或运行态文件。若目标技能在 `actiondock.json` 的 `uses` 中引用了 `mcp.<name>/*`，运行 `ad doctor` 可直接定位缺失的上游或快照，并按提示在目标机执行 `ad upstream add <name>`、录入加密配置及 `ad upstream sync` 完成恢复。

完整配置与调用示例见 [action-bindings.md](action-bindings.md)。遇到实际错误再查阅 [troubleshooting.md](troubleshooting.md)。

---

## 技能包含共享执行动作时

导出的 `SKILL.md` 只在最终选中动作包含 `prefer` 或 `required` 时输出「执行要求」，动作目录对非缺省策略逐项标注。智能体按下列规则调度，不自行维护端口、令牌或启停脚本：

- 契约查验先行：`ad describe <pkg>/<action>` 的 `Execution` 行给出有效策略与来源（动作声明、包声明或默认）。`direct` 前台执行即可。
- `prefer` 动作正常调用即可：存在兼容的共享实例时复用，确认没有实例时在前台执行，业务结果一致；需要异步提交时显式追加 `--shared`。服务状态不明或拒绝访问时明确报错，不改投本地，按 [shared-execution.md](shared-execution.md) 排查。
- `required` 动作正常调用即按策略复用或按需启动共享服务（显式 `--shared` 同样可用），由具备共享执行能力的宿主执行。初次接入时完成注册链接与依赖准备：`ad link "<skill_root>"`，再在技能目录内按项目锁文件安装生产依赖（如 `npm install --omit=dev`）。未登记时按提示登记，不要把当前目录自动登记。
- 异步提交：`ad run <pkg>/<action> --async --request-id <id>`（`prefer` 动作需显式追加 `--shared`）返回票据后，用 `ad runs watch --shared --request-id <id>` 跟踪，`ad runs cancel <runId> --shared` 取消。查询与取消只连接已有实例，不启动、不升级、不重发。
- 结果未知：返回 `SERVICE_RESULT_UNKNOWN` 时先用原请求标识查询并核实业务状态，禁止重发或本地补跑。实例已退出时，持久化历史可用 `ad runs show <runId> --profile local -P <package-id>` 读取。
- 缺依赖：共享路径不安装依赖、不修改源码目录，报 `DEPENDENCIES_NOT_READY` 时在技能目录内修复后重试。技能升级不触发全局 npm 安装。
- 登记范围：优先登记单个技能目录；只在工作区全部可信时执行 `ad link <dir> --workspace`。登记不等于可见，共享视图未授权时返回 `PACKAGE_NOT_ALLOWED` 或 `ACTION_FORBIDDEN`，修正授权属于服务配置。
- 实例由宿主管理：`SKILL.md` 不要求每次调用前运行 `ad serve ps`、`ad doctor` 或 `ad serve restart`。单个技能只释放自己创建的资源，禁止为清理本次任务而停止共享实例。
- 单次执行交付（Node 目录型）不承载 `required` 动作：`ad build` 与 `ad export skill --mode node` 在创建产物前拒绝并指引改用源码型技能或共享服务；`prefer` 动作在该交付内直接于进程内执行，业务结果一致。安装后可用 `ad validate` 查看单次宿主可达 `required` 子动作的警告。

---

## 外部 MCP 统一接管与前台调用边界

当本机或团队需要统一管理多个外部 Streamable HTTP 或 STDIO MCP 服务时，可通过 `ad upstream` 将其接管为 `mcp.<name>` 虚拟包，集中完成凭据加密、工具裁剪与审计：

- **配置与快照分离**：用户维护的声明式配置位于 `~/.actiondock/upstreams.json`（兼容标准 `mcpServers` 结构，不存同步状态与明文密钥）；机器同步的工具元数据缓存位于 `~/.actiondock/upstream-snapshots/<name>.json`。
- **一键导入与凭据加密**：可通过 `ad upstream import ./mcp.json --dry-run` 预览主流客户端配置导入计划，正式导入时自动剥离明文密钥并迁入 `mcp.<name>` 加密数据库；日常也可通过 `ad upstream add` 登记并配合 `ad config set <KEY> -P mcp.<name> --browser` 或 `--stdin` 录入密钥。凭据更新后，连接池按凭据摘要自动退役旧连接并重连，无需重启服务。
- **离线自省与安全默认**：`ad list`、`ad describe mcp.<name>/<tool>` 与 `ad config list -P mcp.<name>` 基于静态快照离线运行，不会拉起子进程或发起网络请求。HTTP 上游默认阻断非回环明文传输（`INSECURE_TRANSPORT`），STDIO 上游仅传递最小基础环境变量与显式声明环境，`allowBridge` 默认仅放行 `["progress"]`。
- **前台零守护进程承诺**：执行 `ad run` 时，本地源码包始终在当前进程原地直跑，绝不隐式拉起后台守护进程；若直接调用 `mcp.<name>/<tool>` 或本地 Skill 内部 `ctx.actions.invoke("mcp.*")`，命令行会优先探测已在线的 `local-shared` 并顺路复用其热连接池，未在线则在当前进程内直连外部上游并在退出时干净关闭。该承诺的唯一显式例外是 `--shared`：调用方明确选择共享实例后，实例缺席时允许按需拉起，详见 [shared-execution.md](shared-execution.md)。

---

## 主流智能体客户端装载路径

不同客户端在启动时会自动扫描特定目录下的 Skill 并注入模型上下文：

- **Claude Code**：
  - 用户全局生效：`~/.claude/skills/<skill-name>`
  - 当前项目生效：`<project-root>/.claude/skills/<skill-name>`
- **Cursor 与 Windsurf**：
  - 技能文件目录：`<project-root>/.cursor/skills/<skill-name>`
  - MCP 协议原生挂载：多客户端本机推荐在 `mcp.json` 中统一配置 `"command": "ad", "args": ["mcp"]`（工具较多时配置 `["mcp", "--exposure", "gateway"]`）；接入远端服务或专属虚拟视图可使用 `["mcp", "-p", "<profile>"]` 或 `["mcp", "-s", "<url>"]`；独立本地隔离挂载可使用 `["mcp", "-d", "<dir>"]`、`["mcp", "-P", "<pkg>"]`、`["mcp", "--all"]` 或 `["mcp", "--standalone"]`。
- **Antigravity 与 Gemini CLI**：
  - 用户全局生效：`~/.gemini/antigravity-cli/skills/<skill-name>`
  - 工作区生效：`<workspace-root>/.gemini/skills/<skill-name>`
- **自研智能体与通用 SDK**：
  - 将 `SKILL.md` 与目标 Playbook 正文直接注入系统提示词。
  - 动态执行 `ad describe <id> --json` 获取模式契约，精准对接函数调用。

### MCP 协议原生挂载

智能体客户端与开发环境支持 MCP 协议时，可通过本机共享聚合服务、独立本地进程或远程服务接入工具能力：

- **本机共享服务瘦桥接（多 IDE 默认入口）**：所有本机 IDE 统一配置 `"command": "ad", "args": ["mcp"]`（或 `["mcp", "--exposure", "gateway"]`）。未传 `-p`/`-s` 与 `-d`/`-P`/`--all`/`--standalone` 时，无论当前工作目录为何，瘦桥接均自动发现或按需拉起本机唯一的共享聚合服务 `local-shared`（绑定 `127.0.0.1:0`，运行态文件 `~/.actiondock/servers/local-shared.json` 权限为 `0600`），维持持久通知长流并在本地 Skill 热换代或上游同步时实时推送 `list_changed`。不同 IDE 可通过 `/mcp/flat` 与 `/mcp/gateway` 同时复用同一 `local-shared` 实例。按需拉起的 `local-shared` 在全部通知流与在途任务归零后经默认 60 秒宽限期优雅退出（需要调整时先手动执行 `ad serve --shared --auto-idle <duration>` 启动共享服务，桥接会直接复用已在线实例）；后端意外重启时，桥接仅对尚未发出的新请求透明重连并补发 `list_changed`，在途 `tools/call` 断链则立即返回 `SERVICE_RESULT_UNKNOWN` 且绝不重放。
- **远端服务与虚拟视图 STDIO 桥接**：客户端若仅支持 STDIO 而目标部署在远端 `ad serve`（含 `/views/<view>` 专属虚拟视图），可配置 `"command": "ad", "args": ["mcp", "-p", "<profile>"]` 或 `["mcp", "-s", "<url>", "--exposure", "gateway"]`。桥接跳过本机运行态与启动锁，对非回环明文 HTTP 强制拦截（`INSECURE_TRANSPORT`），在远端不支持 `/mcp/gateway` 返回 404 时显式报错不降级，并严禁与 `-d`/`-P`/`--all`/`--standalone`/`--data-dir` 混用。
- **检索网关模式防上下文膨胀**：接管大量外部 MCP 与 Skill 时，可在 `ad mcp` 或 `ad serve` 上追加 `--exposure gateway`（默认 `flat` 平铺）。网关模式恒定仅暴露四个受视图策略约束的正交元工具：`search_actions`（支持关键词、包名、标签过滤与游标分页，默认 20 条、上限 50 条）、`describe_action`、`run_action`（支持实时进度、日志推送与上游多模态 `content` 原生透传）与 `read_playbook`。
- **会话动作的独立参数**：第三版清单声明 `session` 角色（`open`、`use`、`close`）的动作经 MCP 暴露时，适配器把会话引用作为独立工具参数处理，不混入业务输入。flat 模式仅为 `use` 与 `close` 工具合并必填字符串参数 `sessionId`，`open` 与普通动作保持业务 Schema 原样；gateway 的 `run_action` 对 `use` 与 `close` 必填 `sessionId`，`open` 与普通动作携带即拒绝。`sessionId` 为 1 到 128 个字符、以字母或数字开头，允许 `.`、`_`、`:` 与 `-`，非法值在派发前以 `INVALID_ARGUMENT` 拒绝且不回显。发送前核对目标 `/health` 的 `capabilities.sessionLeases` 必须精确为 `1`，缺失以 `PROTOCOL_UNSUPPORTED` 在控制阶段拒绝，不发送业务请求。声明与暴露方式冲突时工具仍注册但调用即明确拒绝（`details.phase` 为 `mcp-adapter`）。租约运行时仍在接线，接线完成前不要依赖上一次调用留下的内存状态。详见 [shared-execution.md](shared-execution.md#会话引用的传输契约)。
- **源码工作区持久化与热换代**：对存放源码型 Skill 或普通 Action 包的目录执行 `ad link <dir> --workspace` 后，`local-shared` 在 `--reload version`（默认）或 `--reload dev` 下通过单宿主按包代次隔离的 `node:worker_threads` 无感换代，端口、MCP 会话与外部长连接不中断。临时启动亦可在 `ad serve` 或 `ad mcp` 中多次传入 `-d <dir>` 加载单包或工作区目录。
- **本地独立隔离 STDIO 挂载**：需要与当前客户端同生共死且不接入 `local-shared` 时，在 `mcp.json` 中显式指定 `["mcp", "-d", "<dir>"]`（或配合 `cwd` 使用 `["mcp", "-d", "."]` / `["mcp", "--standalone"]`）、`["mcp", "-P", "<pkg>"]` 或 `["mcp", "--all"]`。
- **远程 HTTP 直连、纯 MCP 模式与双代次双向通信**：支持远程 HTTP MCP 的客户端可直接接入 `ad serve`（仅需 MCP 时可加 `--mcp-only` 关闭 `/api/v2/*`）的根端点 `/mcp`、`/mcp/flat`、`/mcp/gateway` 或专属视图端点 `/views/:viewName/mcp`、`/views/:viewName/mcp/flat`、`/views/:viewName/mcp/gateway`（请求头携带 `Authorization: Bearer <token>`）。服务端共享同一 `InMemoryServerEventBus`，同时支持 2026 协议（`subscriptions/listen`、自动 SSE 升级）与 2025 协议（`GET /mcp*` SSE、`DELETE /mcp*`、与 `(viewName, exposure)` 严格绑定的有状态 `Mcp-Session-Id` 会话池与工具/资源/提示词全量句柄对账），并将 Action 的 `ctx.progress` 与 `ctx.log` 实时推送给客户端。
- **纯净工具集隔离保障**：专属视图端点在工具发现与执行阶段均由统一策略守卫把关，跨视图或跨暴露模式复用 `Mcp-Session-Id` 直接返回 403，并默认在回环监听时启用 `Host`/`Origin` 防 DNS Rebinding 校验。这杜绝了工具列表抖动与元数据泄露。

---

## 智能体调度与执行生命周期（引导法则）

当智能体装载并使用 ActionDock 技能时，必须遵循以下标准化执行流程：

```text
意图匹配 (SKILL.md) ──► 规程优先决议 ──► 参数契约调阅 ──► 执行调用 (ad run)
                                                                 │
                                                                 ▼
持久化追踪 (ctx.state) ◄── 信封校验与错误处置 ◄────────────────────┘
```

- **第一阶段：意图匹配与技能激活**：
  - 智能体根据系统提示词中的 `SKILL.md` 描述与触发条件，判定任务匹配技能并激活上下文。
- **第二阶段：规程优先决议准则**：
  - 激活技能后，智能体必须首先校验是否存在匹配当前场景的 Playbook 规程。
  - 若存在规程，必须执行 `ad playbook show <id>` 读取规程内容，严格按照规程界定的步骤时序、前置依赖与安全红线推进。
  - **严禁无序拼凑**：严禁在规程存在的情况下，跳过规程直接猜测或无序调用底层 Action。
  - **单点降级调用**：仅当无匹配规程或用户明确指示执行单点操作时，方可直接调用单一 Action。
- **第三阶段：参数契约按需调阅**：
  - 为节省上下文开销，各 Action 的详细参数结构不静态内嵌在说明书中。
  - 在调用未知参数的 Action 前，智能体必须在终端执行 `ad describe <id>` 调阅编码顾问。动态获取该 Action 的输入输出模式、字段明细、Flat 编码指引与建议赋值样例。
  - 杜绝参数猜测与伪造属性，确保传参严格符合 `inputSchema` 约束。
- **第四阶段：确定性执行调用**：
  - 规范调用语法：推荐使用 `ad run <action> [control-options] -- <assignments...>`。
  - 协议边界：`--` 分隔符作为控制平面（ActionDock 选项如 `--json`、`-c/--config`、`--data-dir`、`--profile`）与数据平面（Action 入参）的协议边界。
  - 单次调用配置覆盖：支持通过 `-c KEY=value`（纯字符串）或 `-c KEY:=json` 覆盖配置。严格解析为 JSON 且要求数值为有限数。键名按字面处理，点号不生成嵌套对象，解析失败以退出码 2 退出。
  - 持久化配置：`ad config set <key> [value] [options] [-- <assignments...>]` 支持完整位置值（JSON 或字符串，含根数组与标量）或 `--stdin` 完整值输入。也支持仅 `--` 后的扁平赋值及 `--stdin-field <field>` 原始文本绑定。完整位置值、`--stdin`、结构化模式互斥。字段绑定只能与扁平赋值组合。模式冲突、赋值解析与路径错误在读取 stdin 或写入前以退出码 2 拒绝。安全示例：
    ```bash
    printf '%s' "$MYSQL_PASSWORD" | ad config set MYSQL_191 -P db.tools --stdin-field password -- host=localhost port:=3306 username=root
    ad config set MYSQL_191 --stdin < connection.json
    ```
    - `--stdin` 裁剪末尾 CR/LF，空输入报告错误。字段绑定保留 BOM、换行与全部空白，不猜测 JSON，空输入为空字符串。完整边界及大小与取消规则见 [cli.md](cli.md#运行时配置与状态持久化-ad-config-ad-state)。
    - 所有方式均先组装完整值，再按模式校验并整键替换。缺少密码等必填字段时报 `CONFIG_VALUE_INVALID`，原值不变，不合并旧对象。配置管理返回安全脱敏视图，不提供明文查看参数，拒绝通配符 `*` 实键。
  - 两种赋值操作符：
    - `path=value`：严格保留为字符串，不执行 JSON 解析与类型猜测。
    - `path:=json`：严格解析为 JSON 值，递归校验所有数值为有限数（`Number.isFinite`）。
  - 路径语法规则：
    - 命名段（`^[A-Za-z_][A-Za-z0-9_-]*$`）表示对象属性。
    - 纯数字段（`^(0|[1-9][0-9]*)$`）表示数组索引。数组索引必须从 0 开始连续编号，拒绝稀疏数组。
    - 根节点始终物化为对象。
    - 路径冲突（叶节点与容器冲突、对象与数组冲突、重复赋值）严格拒绝（`INPUT_PATH_CONFLICT`）。
    - 拦截原型污染敏感属性（`__proto__`、`constructor`、`prototype`）。
  - 三种输入模式互斥：扁平参数、`--input` 与 `--input-file` 严格互斥，不可混用（`INPUT_CONFLICT`）。未指定输入时默认为 `{}`。
  - 原始文本管道绑定：`printf '正文' | ad run <action> --stdin-field <field> [-- <assignments...>]` 将 stdin 正文原样绑定为指定顶层字段的字符串值。系统不解析类型，不剥离 BOM，不修剪空白。空输入为空字符串。此选项可与扁平赋值组合，与 `--input` 及 `--input-file` 互斥。stdin 源字节与入参序列化大小受 10MiB 上限约束。非法 UTF-8 报告读取失败。管道非事务，高风险写入先完整生成并校验再执行。
  - 传统文件与管道输入：超长文本或复杂嵌套对象可写入临时 JSON 文件，使用 `--input-file <path>` 传入。也可以通过管道传入 `--input-file -`。读取完整输入后才执行 Action，不是逐行或流式执行。
  - 纯文本正文输出：未指定 `--text-field` 且无声明式注解时，标量直接输出。结构化对象以标准 JSON 输出到 stdout，不执行私有业务字段自动嗅探。显式指定 `--text-field <field>` 或清单声明默认正文字段时，仅输出该顶层字符串正文至 stdout。保留真实换行且无 JSON 转义。其余字段以格式化 JSON 输出至 stderr（元数据为空时不输出）。该模式适合文件查阅、代码阅读与 Unix 管道消费。
  - 机器 JSON 信封输出：需要结构化提取时传入 `--json`。终端输出标准 JSON 信封并忽略默认正文注解。若参数解析出错，输出错误信封并以退出码 2 退出。`--text-field` 与 `--json`、`--async` 严格互斥并在执行前校验。
  - 异步长任务支持：耗时操作添加 `--async` 参数（如 `ad run <action> --async --json -- task=deploy`），获取包含 `runId` 的票据。
- **第五阶段：结果校验与错误处置**：
  - 默认模式：直接消费 stdout 纯文本。若执行失败，stderr 输出错误详情并伴随非 0 退出码。
  - `--json` 模式：解析标准 JSON 信封：
    - `ok: true`：提取 `data` 节点获取业务执行结果。
    - `ok: false`：提取 `error.code` 与 `error.message`。遇到错误时查阅 [troubleshooting.md](troubleshooting.md) 定向自愈。
- **第六阶段：跨生命周期状态与执行追踪**：
  - 异步任务执行 `ad runs show <runId>` 追踪执行进度与事件流。需要中止时执行 `ad runs cancel <runId>` 取消。
  - 多条后台任务用 `ad runs watch [ids...]` 阻塞等待全部终态聚合退出。后台派工无 runId 时以 `--request-id` 反查等待。
  - 共享实例上的任务为上述命令追加 `--shared`，只连接已有实例，不启动、不升级、不重发。`SERVICE_RESULT_UNKNOWN` 时先用 `ad runs watch --shared --request-id <id>` 查询原目标，核实后再决定是否人工重试。
  - Action 持久化状态自动跨多次执行保持，支持通过 `ad state get` 查验上下文延续。`ad state set <key> [value] [options] [-- <assignments...>]` 与配置写入共用上述输入规则。状态仍为整键替换，保留 `-a`、`-n`、`ns:key` 与 `--ttl` 规则。例如 `ad state set article -n drafts --stdin-field content -- title=草稿 tags.0=笔记 < article.md`。字段绑定只改变输入渠道，不自动加密或脱敏状态。状态读取可能显示原文，不具有配置安全视图的保护。
