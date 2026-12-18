# HTTP 微服务与 API 调度

`ad serve` 是 ActionDock 唯一的 HTTP 与 MCP 服务端命令。
外部智能体、流水线、MCP 客户端或前端系统可通过网络调度服务。

服务端基于 Node.js 模块构建。
服务提供自省、同步调用、异步任务管理、实时事件流推送以及双代次双向 MCP 协议端点（传入 `--mcp-only` 可仅开放 `/health`、`/ready`、回环 `/_control/*` 与 `/mcp*` 而禁用 `/api/v2/*`）。
部署后可通过 RESTful API 远程调用、通过本地 Profile 统一管控，或经 `ad mcp -p <profile>` / `ad mcp -s <url>` 桥接为本地 STDIO。

---

## 启动服务

### 单工程项目模式（推荐）

在包含 `actiondock.json` 的工程目录中启动。
服务端会自动加载当前项目及其锁定的全部 Action 依赖：

```bash
# 生产与远程微服务（监听所有网卡，使用令牌鉴权并显式开放当前宿主的全部包）
ad serve --host 0.0.0.0 --port 5177 --token "sk-actiondock-secret" -P '*'

# 本地单机调试（默认绑定 127.0.0.1 本地回环）
ad serve --port 5177 --token "sk-actiondock-secret" -P '*'
```

### 内置管理控制台

`ad serve` 在同一端口提供 `/console/`。声明式服务和本机共享服务提供只读的管理视图，受管服务提供角色和凭据写入。本机运行 `ad console --server http://127.0.0.1:5177` 打开当前服务并登录。`ad console` 打开或按需启动本机共享服务。已登记的受管服务也可通过 `ad console <name>` 打开。控制台默认只接受回环连接。`--no-console` 和 `--mcp-only` 会关闭页面及其管理接口。

```bash
ad serve --managed team --public-url http://127.0.0.1:5177
ad console team
```

在「角色视图」配置一次权限，再在「访问令牌」粘贴名单批量签发。每人使用一枚独立令牌，客户端通过服务根地址接入。角色变更无需更新 Profile，旧会话可能需要重新建立。整包授权会覆盖今后新增动作。控制台可再次获取令牌并提供 Profile、MCP 和智能体接入配置，提示词默认引用凭据环境变量。通过可信渠道交付令牌后，在使用方环境中设置对应变量。管理员可以在「服务设置」调整接入地址和操作审计保留期，显式传入 `--public-url` 时，由启动参数指定接入地址。

- **部署**采用 `--managed <name>` 和独立管理库。服务重启后保留角色、凭据和审计。受管授权来自管理库。请移除 `server.views`、`--views-file`、`--views`、`-P`、`-A`、`--management`、`--token` 和 `ACTIONDOCK_TOKEN` 等静态授权来源，使用 `-d` 选择服务装载的目录。管理库默认位于 `~/.actiondock/services/<name>/management.db`，指定 `--data-dir` 时使用该目录下的 `management.db`。迁移时在控制台预览并导入具名视图的授权，默认视图跳过，凭据须按使用者重新签发。
- **远程管理**需设定独立的 `ACTIONDOCK_CONSOLE_TOKEN`，使用 `--https`（或显式 TLS 证书）、`--console-remote` 和准确的 HTTPS `--public-url`。管理接口校验本机来源或该 HTTPS 来源。业务令牌与配置、状态管理权限均无法签发凭据。
- **运行记录**保存动作输入、输出、错误以及调用时的令牌名称和角色。受管客户端只能访问本服务下由自己的令牌发起且当前角色允许的运行。管理员可点开本服务的运行记录，以可复制的 JSON 查看输入、输出或错误。本机控制台可以显式纳入未标记服务的历史记录。旧记录可能没有令牌名称。受管凭据停用、过期或重置后，后续请求拒绝访问。
- **操作审计**记录控制台登录、退出、角色与令牌变更、凭据查看及服务设置修改。成功认证后的记录保存登录方式和会话关联标识。采用共享管理凭据时，可追溯到会话。角色变更包含修改前后的授权规则。业务配置与状态 API 的调用不在该日志范围内。
- **备份与回退**应在停机时备份管理库，并单独备份对应密钥。使用外部密钥时应保存 `ACTIONDOCK_ENCRYPTION_KEY` 的原值。旧版服务只读取声明式配置，受管令牌无法用于旧版。回退时可恢复备份的声明式授权和凭据，原管理库留待恢复受管服务。启用管理员会话审计后，已有管理库首次打开时会自动升级到结构版本 2。只支持版本 1 的程序回退时须恢复升级前的备份。
- **本机敏感配置**继续使用 `ad config set <key> --browser`。该命令通过进程内临时回环页面接收写入，无需预先启动任何 `ad serve`。

### 本机共享聚合服务、热换代与运维控制

ActionDock 区分「默认隔离的公网或临时服务」与「本机共享聚合服务 `local-shared`」：

- 默认隔离语义：凡未显式传入 `--shared` 的 `ad serve` 默认标记 `reusable: false`，绝不被本机共享发现机制复用；公网固定服务仅配置精确 `actionAllowlist` 并关闭默认视图与管理接口。
- 纯 MCP 模式（`--mcp-only`）：仅保留 `/health`、`/ready`、`OPTIONS`、回环 `/_control/*` 与全部 `/mcp*` 端点（根路径及 `/views/<view>/mcp*`），所有 `/api/v2/*` 路由统一返回 404。`--mcp-only` 与 `--shared` 严格互斥（因 `local-shared` 同时承接 `ad run mcp.*` REST 复用委托）。
- 本机共享模式（`--shared`）：显式执行 `ad serve --shared`（或由默认 `ad mcp` 按需拉起）时，未指定 `--port` 则强制绑定 `127.0.0.1:0`（内核分配空闲端口），自动生成高熵随机令牌并强制关闭查询参数令牌，将 `reusable: true` 原子写入 `~/.actiondock/servers/local-shared.json`（Unix 权限 `0600`）。
- 共享执行能力与按包懒加载：未指定 `--data-dir` 且热换代未关闭时，`/health` 发布 `capabilities.sharedExecution: 1`，`ad run --shared` 以该精确等级放行业务请求，缺失时在发送前以 `PROTOCOL_UNSUPPORTED` 拒绝。共享服务先读清单、规程与授权范围构建可查询目录，启动、`ad list`、`ad describe` 与 MCP 工具发现不导入业务模块；首次获准执行时只加载目标包，并发首次调用同一目标包只初始化一个代次，首次加载失败只影响该包并保留诊断。共享路径要求依赖已就绪，缺依赖或有未恢复事务时在业务代码运行前返回 `DEPENDENCIES_NOT_READY` 或 `PROJECT_RECOVERY_REQUIRED`，不安装依赖、不修改源码目录。默认视图未缩窄授权时允许全部已加载包，缩窄后未授权的包或动作返回 `PACKAGE_NOT_ALLOWED` 或 `ACTION_FORBIDDEN`。登记范围、共享调用命令契约与任务追踪见 [共享执行与任务追踪](shared-execution.md)。
- 空闲自退（`--auto-idle <duration>`）：开启后，通知长流连接与在途请求、运行任务全部归零即开始计时，期间再来活动则重新计时，持续归零满宽限期后优雅退出。取值支持纯毫秒数或带单位时长（`500ms`、`30s`、`5m`、`1h`、`2d`），不带数值时为默认 60 秒。手动执行 `ad serve --shared` 默认不开启；由默认 `ad mcp` 按需拉起的实例固定使用默认 60 秒，需要调整时先手动执行 `ad serve --shared --auto-idle <duration>` 启动，桥接会复用已在线实例。
- 单宿主 Worker 线程热换代（`--reload dev|version|off`）：开启 `dev`（默认 300 毫秒防抖监听源码目录）或 `version`（`--shared` 默认，REST 目录与执行入口以及 MCP 请求节流巡检版本摘要与目录增删，并监听 `upstreams.json` 与 `upstream-snapshots/`）时，主线程保持唯一 `ActionDockHost` 与 SQLite 持有者，仅将本地源码包执行下沉至按包代次隔离的 `node:worker_threads`。换代不中断监听端口、MCP 会话与外部 MCP 长连接，旧代次排空在途调用后立即终止回收内存。
- 多目录展开与多暴露模式：`-d, --dir <path>` 支持重复传入单包或工作区目录（同时加载源码型 Skill 与普通 Action 包），路径不存在或未发现任何包时立即报错退出；`--exposure gateway|flat` 配置 `/mcp` 根路径的默认暴露模式，服务端同时开放 `/mcp/flat` 与 `/mcp/gateway`（及 `/views/<view>/mcp*`）并共享同一 `InMemoryServerEventBus`，允许不同客户端并发混用两种模式。
- 日志与控制子命令：前台 `ad serve` 仅向 stdout 与 stderr 输出日志；仅后台脱离终端的 `local-shared` 写入有界双文件轮转日志（单文件上限 5 MiB）。日常运维可通过以下子命令控制：

```bash
# 查看活跃服务实例
ad serve ps [--json]
# 查看服务的当前负载与重载诊断
ad serve status [name] [--json]
# 触发热换代与外部上游刷新（默认 local-shared；-P 只重载目标包）
ad serve reload [name] [-P, --package <package-id>]
# 优雅排空并停止实例（默认 local-shared）
ad serve stop [name]
# 用已安装的版本替换当前命名服务
ad serve restart [name]
# 查看后台共享实例的有界轮转日志（默认 local-shared）
ad serve logs [name] [-n, --lines <count>]
```

普通服务可用 `--name <name>` 注册本机管理名称。`--reload off` 的服务可通过 `ad upstream sync` 刷新上游，本地包更新使用服务重启。

停止服务时，服务先拒绝新的根调用，并允许已接受的任务继续执行。默认等待 5 秒。超过宽限期后，服务关闭连接并向未完成的任务发出协作式取消。使用 `--shutdown-grace <duration>` 调整宽限期。

按需使用 `--max-execution-time <duration>` 限制根调用的执行时长。未声明时长的请求使用服务上限，显式超过上限的请求会被拒绝。使用 `--max-concurrent-runs <count>` 限制宿主的根调用总数，使用 `--max-concurrent-runs-per-package <count>` 调整单包执行上限。并发满载时，HTTP 返回 429 与 `EXECUTION_CONCURRENCY_LIMIT`。

### 更新服务版本

在原安装位置安装新版 `@actiondock/cli` 后，用 `ad serve ps` 查看服务版本。通过 `ad serve status <name>` 对照当前 CLI 和服务版本。命名服务支持 `ad serve restart <name>`，该命令验证替换版本并等待新实例就绪。切换期间客户端会短暂断开，持久化运行记录仍可用，MCP 客户端需要重新握手。

重启复用原启动参数、工作目录、环境和已绑定端口。原参数引用的配置文件会重新读取。替换进程在后台运行，使用原 `--log-file` 或默认的服务轮转日志。重启等待超时后，使用 `ad serve ps` 与 `ad serve logs <name>` 核实切换结果。旧服务缺少重启能力或由外部进程管理器托管时，通过原启动方式完成停止和重启。

新版 `ad mcp` 连接按需创建的 `local-shared` 时，可以将它切换到同主版本的新版稳定 CLI。有任务时，共享实例先保持服务，待在途任务归零后切换。npm 仍负责版本安装，已有 MCP 桥接器通过正常重连流程恢复会话。显式 `ad run --shared` 与按策略进入共享实例的 `required` 调用同样可以申请版本对齐，`prefer` 只探测、不对齐、不替换。手动实例、跨主版本及预发布版保持人工管理；版本不同但能力齐全时允许复用，需要的新能力缺失时在发送业务请求前报错，不按版本大小推断协议支持。

### 会话租约与服务维护

`ad serve status --json` 的 `leases` 包含有效、清理中及按包和代次聚合的租约计数。`pendingUpdates` 记录因会话延期的包及目标版本。服务在有效和清理中的租约全部结算后才开始空闲退出计时，自动升级也会等待。手动 `ad serve restart` 遇到租约时返回 `STORAGE_BUSY` 和受影响的包，先由持有者关闭会话或等待到期。

显式停止会排空并清理租约与受管进程。重新启动后仍可在同一数据目录查询持久化运行记录。需要使用受管进程时重新创建会话，并先核实上次操作是否产生了副作用。详见 [会话操作与资源租约](shared-execution.md#会话操作与资源租约)。

共享实例启用 `--auto-idle` 和包换代后，空闲宽限也用于释放闲置包的 Worker。服务仍可保持连接并查询这些包。`ad serve status --json` 的 `idleReleasedPackages` 用于查看已释放线程的包。核对启用条件、保留条件和再次装载行为见 [闲置包的 Worker 释放](shared-execution.md#闲置包的-worker-释放)。

### 包与动作访问白名单

若需向外部暴露特定 Package 或特定动作，可配置授权白名单。
使用 `-P, --package <package-id>` 与 `-A, --action <action-ref>` 传参。
两份白名单取并集。
`-P` 授予所列整包当前与未来全部动作。
`-A` 仅接受 `packageId/actionId` 全限定精确引用，拒绝短名与通配符。
两项参数均支持多次指定或逗号分隔：

```bash
# 启动微服务并授予 github-tools 与 ci-tools 两个整包（逗号分隔，推荐）
ad serve -P github-tools,ci-tools --port 5177 --token "sk-actiondock-secret"

# 限制特定动作授权白名单（仅接受全限定名，多次指定或逗号分隔）
ad serve -A sample-tools/greet,calc-tools/add --port 5177 --token "sk-actiondock-secret"

# 同时指定包与动作白名单（取并集：github-tools 整包 + sample-tools/greet 单动作）
ad serve -P github-tools -A sample-tools/greet --port 5177 --token "sk-actiondock-secret"

# 显式全量访问（不支持其他通配模式，不自动开启管理端点）
ad serve -P '*' --port 5177 --token "sk-actiondock-secret"

# 未声明 -P/-A 时默认视图没有任何授权，服务无动作可用
```

#### 白名单保护与隔离机制

- 启动横幅展示已加载包与动作的数量，以及各视图实际授权的动作数。默认视图没有授权动作时，横幅提示如何指定授权。
- 能力发现与自省过滤：`GET /api/v2/info` 与 `GET /api/v2/actions` 仅返回授权范围内的元数据。单动作授权的包仅返回最小身份元数据与已授权动作。未授权内容在列表中彻底过滤。
- 显式路径与执行阻断：服务端严格阻断未授权包或动作的查询与执行请求。服务端返回 HTTP 403 状态码及错误码 `PACKAGE_NOT_ALLOWED` 或 `ACTION_FORBIDDEN`。动作按实际全限定引用判定，未知包不放行。
- 历史记录与任务治理隔离：`GET /api/v2/runs` 执行记录列表自动过滤未授权内容。未授权包或动作的详情查询、任务取消与事件推送均返回 403 状态码。
- 环境诊断与规程隔离：`GET /api/v2/doctor`、`GET /api/v2/playbooks` 与配置状态接口仅对整包授权开放。单动作授权不开放规程、诊断与管理能力。
- 内嵌 MCP 端点同步受控：服务默认挂载的 `/mcp` 端点继承白名单规则。`tools/list` 仅返回授权工具。调用未授权工具时服务端直接拒绝。MCP 任务扩展同步实施白名单过滤。
- 包与动作解析校验：参数支持工作区工程路径或通过 `ad link` 注册的包标识符。若包标识符无法定位，服务端在启动解析阶段直接报告错误并终止退出。

### 单端口多权限与虚拟投影视图

单个微服务常需同时面向不同权限级别的调用方。
前端只读界面仅需调阅契约与执行历史。
智能体仅允许调度受信任动作。
管理平台需要读写持久化状态与系统配置。

ActionDock 支持在单个端口上划分多个具备独立策略的虚拟视图。
使用者无需为不同权限角色启动多个服务进程。

#### 视图配置声明方式

- 项目配置文件声明：
  在项目根目录 `actiondock.json` 的 `server.views` 字段内配置视图映射：
  ```json
  {
    "name": "my-service",
    "server": {
      "views": {
        "default": {
          "packageAllowlist": [],
          "actionAllowlist": [],
          "enableMcp": false
        },
        "readonly": {
          "token": "sk-readonly-secret",
          "actionAllowlist": ["github-tools/list-prs"],
          "enableManagement": false,
          "enableMcp": true
        },
        "agent": {
          "token": "sk-agent-secret",
          "packageAllowlist": ["github-tools"],
          "actionAllowlist": ["ci-tools/trigger-build"],
          "enableManagement": false,
          "enableMcp": true
        },
        "admin": {
          "token": "sk-admin-secret",
          "packageAllowlist": ["*"],
          "enableManagement": true,
          "enableMcp": false
        }
      }
    }
  }
  ```
- 外部配置文件指定：
  通过 `--views-file <path>` 参数加载外部 JSON 配置文件：
  ```bash
  ad serve --port 5177 --views-file ./config/views.json
  ```
  外部配置文件支持对象字典、对象数组，或包含 `views` 的包装结构。系统也支持通过 `--views <json>` 选项直接传入 JSON 字符串。
- 在视图中使用 `"tokenEnv": "ACTIONDOCK_AGENT_TOKEN"` 从环境变量注入令牌。变量未设置或为空时服务拒绝启动。同一来源的同名视图只可声明一种凭据来源。
- 配置合并优先级：
  命令行 `--views` 优先于 `--views-file`。`--views-file` 优先于 `actiondock.json` 中的声明。同名视图按字段覆盖合并。上层提供的字段整项替换基础值，未提供的字段保留基础值。

#### 视图授权语义与安全边界

- 并集授权：视图通过 `packageAllowlist` 与 `actionAllowlist` 声明授权，两份白名单取并集。
  - `packageAllowlist` 授予整包能力，覆盖当前与未来新增的全部动作。
  - `actionAllowlist` 仅接受 `packageId/actionId` 全限定精确引用，拒绝短名与通配符。
  - 两份白名单取并集。例如包白名单包含 `github-tools`，动作白名单包含 `ci-tools/trigger-build`，则前者整包可用，后者仅单动作可用。
  - 某一白名单为空时不取消另一白名单授权。两份均为空时，服务拒绝执行请求。
  - `packageAllowlist: ["*"]` 为全量访问标记，但不自动开启 `enableManagement`。
- 视图独立性：命名视图不继承默认视图的白名单与令牌。命令行 `-P/-A` 不是所有视图的权限上限。默认视图无授权时不暴露动作。新增命名视图不会关闭默认视图与根路径。建议为默认视图显式配置空白名单，或配置独立令牌。
- 调用边界：视图授权仅约束对外入口。Action 内部调用仍遵循 `uses` 与运行时依赖规则。内部依赖调用不受视图直接拦截。
- 最小发现投影：单动作授权的包在自省接口中仅返回最小元数据与已授权动作。不暴露完整清单与配置。整包授权返回脱敏后的完整结构。历史记录按动作逐条过滤。发现结果仅包含真实注册动作，查询失败时直接返回错误。

#### 视图命名空间路径规范

- HTTP API 命名空间端点：
  多视图统一挂载在 `/views/:viewName/api/v2/*` 路径下：
  - 查询只读视图可用动作：`GET /views/readonly/api/v2/actions`
  - 调度智能体视图授权动作：`POST /views/agent/api/v2/actions/github-tools/list-prs/run`
  - 查询管理员视图配置信息：`GET /views/admin/api/v2/config`
  服务端路由分发前规范化子路径，消除多斜杠与跳转，防范目录穿透。
- 专属 MCP 协议端点：
  专属 MCP 端点挂载在 `/views/:viewName/mcp`、`/views/:viewName/mcp/flat` 与 `/views/:viewName/mcp/gateway` 路径下。外部智能体可通过专属 URL 直接接入，或通过 `ad mcp -s <url>/views/:viewName` 桥接为本地 STDIO，工具集合受限于视图权限声明。
- 视图不存在拦截：
  若请求的 `:viewName` 未注册，服务端直接返回 HTTP 404 与 `NOT_FOUND` 错误。

#### 多维度安全隔离保障

- 包能力授权隔离：`packageAllowlist` 覆盖整包动作。能力发现接口自动过滤未授权包。调用未授权包直接返回 403 `PACKAGE_NOT_ALLOWED`。
- 单动作授权隔离：`actionAllowlist` 精准控制动作权限。执行未授权动作返回 403 `ACTION_FORBIDDEN`。包不可见时返回 `PACKAGE_FORBIDDEN`。单动作授权包不开放其余动作、规程与诊断。
- 并集授权隔离：两份白名单取并集。若两份白名单均无授权，服务拒绝执行请求。`packageAllowlist: ["*"]` 覆盖全部包。
- 管理权限门禁：`enableManagement` 控制配置与状态接口。默认关闭。仅在显式配置为 `true` 的视图开放对应端点，未授权视图返回 403 `CAPABILITY_UNAVAILABLE`。`packageAllowlist: ["*"]` 不自动开启管理能力。
- 历史清理边界：受限授权下，`runs/clear` 须指定整包授权的包或精确动作。越界清理返回 403。`packageAllowlist: ["*"]` 保留全局清理能力。
- 规程与诊断边界：规程与环境诊断仅对整包授权开放。单动作授权不开放规程与诊断，受限授权下全局 doctor 返回拒绝。
- MCP 工具隔离：各视图专属端点根据策略过滤 `tools/list`，调用违规工具时严格拦截。单动作授权不泄露规程提示。若配置 `enableMcp: false` 则关闭该端点并返回 404。

#### 根路径与默认视图

- 传统路由兼容：既有客户端请求根路径（`/api/v2/*` 与 `/mcp`）保持兼容，无需调整路径。
- 令牌视图匹配：客户端请求根路径时，服务端提取 Bearer 令牌。服务端遍历已注册视图进行常数时间匹配。命中后自动激活对应策略。
- 默认视图回退：若未携带令牌或未命中视图，请求降级至默认视图。未声明 `-P/-A` 时默认视图无授权。开放服务需显式声明白名单，全量访问使用 `-P '*'`。

### 原生 HTTPS 传输加密支持

ActionDock 服务端支持 TLS 加密，提供两种证书模式：

- 零配置自签名模式（本地与内网开发）：
  ```bash
  # 自动创建私钥与自签名证书并启动 HTTPS 服务
  ad serve --https --port 5177 --token "sk-actiondock-secret"
  ```
  启用 `--https` 且未提供证书文件时，系统自动签发 X.509 证书与私钥。证书包含 `localhost`、`127.0.0.1`、`::1`、主机名与网卡 IP，支持临期自动重签。
- 生产证书模式（正式部署）：
  ```bash
  # 加载受信任证书机构签发的凭据
  ad serve --host 0.0.0.0 --port 5177 --token "sk-actiondock-secret" \
    --tls-cert /path/to/cert.pem \
    --tls-key /path/to/key.pem \
    --tls-ca /path/to/ca.pem
  ```
  可通过环境变量 `ACTIONDOCK_TLS_CERT` 与 `ACTIONDOCK_TLS_KEY` 注入证书与私钥路径。系统严格保护私钥文件权限。

---

## 安全机制与身份鉴权

- 非回环监听需要鉴权令牌。每个授予包、动作或管理权限的视图都需要配置自己的令牌。默认视图可用 `--token` 或 `ACTIONDOCK_TOKEN` 注入。命名视图可用 `tokenEnv` 引用环境变量。
- 单端口多权限与虚拟视图：支持通过虚拟投影视图定义细粒度策略。各视图独立的令牌与授权由统一策略把关。
- 权限隔离与授权保护：通过 `-P` 与 `-A` 声明白名单（取并集），仅暴露受信任能力。访问未授权包返回 403 `PACKAGE_NOT_ALLOWED`，访问未授权动作返回 403 `ACTION_FORBIDDEN`。
- 常数时间比对防范时序攻击：使用常数时间算法验证请求令牌。系统遍历已注册视图比对全部令牌，防范时序侧信道攻击。
- 请求体上限防御：默认限制单个 JSON 请求体大小为 1MB（可通过 `--max-body 10mb` 调整）。超限自动拦截并返回 413 状态码。
- 鉴权传参方式：受保护接口推荐在请求头携带 `Authorization: Bearer <token>`。若需通过查询参数 `?token=<token>` 传参，需开启 `--allow-query-token` 开关。`local-shared` 共享实例与控制端点强制关闭查询参数令牌。
- 回环防 DNS Rebinding 与 MCP CORS 保护：服务监听回环地址时，默认对 REST 路由与 `/mcp*` 端点执行零依赖 `Host` 与 `Origin` 校验（仅放行回环主机与显式 `corsOrigins` 白名单，拒绝畸形与 `null` 来源）；CORS 响应头自动放行 `Mcp-Session-Id` 与 `MCP-Protocol-Version` 并暴露 `Access-Control-Expose-Headers: Mcp-Session-Id`。
- 2025 有状态 MCP 会话视图与暴露模式强绑定：携带 `Mcp-Session-Id` 的请求完成令牌鉴权后，服务端严格校验会话归属的 `(viewName, exposure)`，跨视图或跨暴露模式（`/mcp/flat` 与 `/mcp/gateway` 之间）复用会话直接返回 403，未知或过期会话返回 404。

---

## 核心调用范式示例

### 同步阻塞执行

适用于耗时较短的即时计算或查询任务，服务端在 Action 执行完毕后直接返回完整的标准 JSON 信封：

```bash
curl -X POST http://localhost:5177/api/v2/actions/list-prs/run \
  -H "Authorization: Bearer sk-actiondock-secret" \
  -H "Content-Type: application/json" \
  -d '{
    "input": { "repo": "team4u/actiondock" }
  }'
```

返回数据：
```json
{
  "ok": true,
  "runId": "01JMB394...",
  "data": {
    "items": [
      {
        "number": 101,
        "title": "feat: optimize http api layout"
      }
    ]
  }
}
```

### 异步启动与任务流

针对长耗时任务，使用异步启动端点。服务端立即响应并返回执行标识（Run ID）与事件流订阅地址：

#### 发起异步执行

```bash
curl -X POST http://localhost:5177/api/v2/actions/build-task/start \
  -H "Authorization: Bearer sk-actiondock-secret" \
  -H "Content-Type: application/json" \
  -d '{
    "input": { "target": "release" }
  }'
```

返回票据：
```json
{
  "ok": true,
  "runId": "01JMB394XYZ...",
  "streamUrl": "/api/v2/runs/01JMB394XYZ.../events"
}
```

#### 订阅实时事件流（Server-Sent Events）

通过标准 SSE 接口监听执行过程中的进度更新与日志：

```bash
curl -N http://localhost:5177/api/v2/runs/01JMB394XYZ.../events \
  -H "Authorization: Bearer sk-actiondock-secret"
```

#### 手动中止任务

若任务需提前取消，可向取消端点发送请求。服务端向底层 Action 发送中断信号并回收子进程树：

```bash
curl -X POST http://localhost:5177/api/v2/runs/01JMB394XYZ.../cancel \
  -H "Authorization: Bearer sk-actiondock-secret" \
  -H "Content-Type: application/json" \
  -d '{ "reason": "主动取消操作" }'
```

---

## 配合 CLI Profile 远程调度与消费

CLI 亦是微服务的客户端。
通过本地 Profile 机制，可在本地终端对远端节点执行调度与任务控制。

### 添加远端服务节点

在本地开发环境中，通过 `ad profile add` 将 HTTP 服务注册为具名环境配置：

```bash
# 添加远端生产节点
ad profile add prod --server https://10.0.0.12:5177 --token "sk-actiondock-secret"

# 添加内网自签名 HTTPS 节点（开启 -k/--insecure 自动跳过证书合法性校验）
ad profile add dev-cluster --server https://192.168.1.100:5177 --token "sk-actiondock-secret" -k

# 或通过环境变量引用令牌（推荐，避免命令历史记录泄露凭据）
ad profile add staging --server https://actiondock.internal.example.com --token-env STAGING_TOKEN
```

### 连通性探测

注册后，可执行连通性校验命令验证网络链路与鉴权令牌：

```bash
ad profile test prod
```

### 跨环境透明调度

执行 Action 时，通过 `-p, --profile` 指定目标节点。CLI 自动将调用转发至远端服务。远程调用支持 Flat 编码规范：

```bash
# 远程同步调用 Action（使用 -- 隔离控制平面与数据平面入参）
ad run list-prs --profile prod -- repo=team4u/actiondock

# 包含数值与 JSON 结构赋值
ad run get-pr --profile prod -- repo=team4u/actiondock prNumber:=101

# 远程异步后台启动（异步执行模式依赖长时间运行的 ad serve 服务端）
ad run heavy-data-sync --profile prod --async -- task=sync

# 复杂或多行参数推荐通过文件传参（与扁平参数严格互斥）
ad run list-prs --profile prod --input-file ./params.json
```

CLI 在本地完成参数解析、有限数校验与物化，然后发送至远端服务端。若参数语法非法或存在路径冲突，本地立即拦截并以退出码 2 退出。

### 远端任务生命周期与日志管理

通过 CLI 可直接追踪远端异步任务并执行取消控制：

```bash
# 查询远端历史任务列表
ad runs list --profile prod

# 查询指定任务终态详情与执行耗时
ad runs show <runId> --profile prod

# 阻塞等待多个远端任务到达终态后聚合退出（超时仅退出等待，不取消任务）
ad runs watch <runId1> <runId2> --profile prod --timeout 10m

# 等待终态时查看实时日志和进度
ad runs watch <runId> --profile prod --follow

# 中止远端正在执行的长任务并级联回收子进程树
ad runs cancel <runId> --profile prod --reason "手动中止任务"
```

当返回 `SERVICE_RESULT_UNKNOWN` 时，在同一目标使用 `ad runs watch --profile prod --request-id <id>` 反查。即使暂时没有查到记录，也应先核实远端状态再决定是否重新提交。CLI 不自动重放执行请求。

### 切换默认执行环境

若需持续操作某个远端服务，可通过 `ad profile use` 将其设为默认目标：

```bash
# 切换默认环境为 prod
ad profile use prod

# 切换后后续命令默认面向远端执行，无需显式附加 --profile 参数
ad run list-prs -- repo=team4u/actiondock
ad info

# 切回本地单机环境
ad profile use local
```

关于更完整的多环境节点配置与 Profile 命令行参数规范，请参阅 [多环境 Profile 远程调度机制](configuration.md#多环境-profile-远程调度机制)。

---

## 端点能力与接口总览

ActionDock HTTP 微服务提供了一整套标准端点：

| 能力分类 | 主要端点 | 核心用途 |
| :--- | :--- | :--- |
| **根健康探针** | `GET /health` | 实例存活探查与 `instanceId` 校验（`--mcp-only` 下同样可用） |
| **就绪探针** | `GET /ready` | 排空期间或目录不可读取时返回 503。复用当前视图鉴权 |
| **系统探针** | `GET /api/v2/health` | 容器健康探查与存活检测（`--mcp-only` 下返回 404；未配置 Token 时免鉴权，配置 Token 后需鉴权） |
| **环境诊断** | `GET /api/v2/doctor` | 查看宿主运行时状态与存储驱动健康度 |
| **全局自省** | `GET /api/v2/info` | 调阅已加载包大纲、Action 列表与意图检索 |
| **Action 清单** | `GET /api/v2/actions` | 列出当前全部可用 Action 摘要 |
| **契约规范** | `GET /api/v2/actions/:id` | 调阅指定 Action 的输入输出模式与依赖规范 |
| **同步执行** | `POST /api/v2/actions/:id/run` | 阻塞调用 Action 并获取最终结果信封 |
| **异步启动** | `POST /api/v2/actions/:id/start` | 启动后台长任务并返回票据与订阅地址 |
| **执行历史** | `GET /api/v2/runs` | 查询历史任务执行记录与状态 |
| **任务详情** | `GET /api/v2/runs/:id` | 获取单次任务终态数据与耗时统计 |
| **任务取消** | `POST /api/v2/runs/:id/cancel` | 中止正在执行的任务并清理子进程树 |
| **事件推送** | `GET /api/v2/runs/:id/events` | 基于 SSE 订阅实时日志与状态流（支持断点续传） |
| **规程查询** | `GET /api/v2/playbooks` | 列出推荐的操作规程与关联 Action |
| **统一 MCP 端点** | `POST / GET / DELETE /mcp`、`/mcp/flat`、`/mcp/gateway` | 内嵌双代次双向 MCP 端点（共享同一 `InMemoryServerEventBus`、2026 `subscriptions/listen` 与自动 SSE 升级、2025 `GET /mcp*` SSE 与 `(viewName, exposure)` 强绑定会话、实时 `ctx.progress`/`ctx.log`），受生效策略白名单约束 |
| **虚拟视图 API** | `ALL /views/:viewName/api/v2/*` | 访问指定虚拟视图下的 HTTP API（`--mcp-only` 下返回 404），实施该视图专属的白名单与管理权限 |
| **虚拟视图 MCP 端点** | `POST / GET / DELETE /views/:viewName/mcp`、`/mcp/flat`、`/mcp/gateway` | 访问指定虚拟视图专属的双代次 MCP 端点，工具列表、调用与 `Mcp-Session-Id` 会话严格隔离在该视图与暴露模式范围内 |
| **本机控制端点** | `GET /_control/status`、`POST /_control/reload`、`POST /_control/restart`、`POST /_control/stop` | 回环保护且 Bearer 鉴权的管理控制端点，供 `ad serve reload`/`stop` 与 `ad upstream sync` 触发实时热换代与优雅停机 |

---

## 完整接口契约与参考指引

关于完整的请求响应 JSON Schema、URL 参数、多包路由模式以及全量错误码定义，请参阅：

- [HTTP API 接口契约](../reference/http-api.md)
- [多环境 Profile 远程调度机制](configuration.md#多环境-profile-远程调度机制)
- [CLI 命令行参考（Profile 管理命令）](../reference/cli.md#多环境与远程-profile-管理)
