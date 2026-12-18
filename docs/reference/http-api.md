# HTTP API 接口契约

ActionDock 微服务模式通过 `ad serve` 启动。该模式提供 RESTful API，用于能力自省、动作调度与任务管理。

---

## 协议约定与鉴权模型

### 路由前缀

- 标准 API 根路由：统一采用 `/api/v2` 前缀。例如 `GET /api/v2/actions`。启动 `ad serve --mcp-only` 时，仅保留 `/health`、`/ready`、`OPTIONS`、回环 `/_control/*` 与 `/mcp*` 路由，所有 `/api/v2/*` 路由（含 `/api/v2/health` 与 `/views/:viewName/api/v2/*`）统一返回 404。
- 虚拟投影视图命名空间路由：统一采用 `/views/:viewName/api/v2/*` 前缀。
  - 视图端点隔离：带有前缀的端点激活指定视图的安全策略。策略包含独立令牌、白名单与管理权限。
  - 视图专属 MCP 协议端点：挂载在 `/views/:viewName/mcp`、`/views/:viewName/mcp/flat` 与 `/views/:viewName/mcp/gateway` 路径下。工具集合限定在视图权限内。
  - 子路径规范化防穿透：服务端解析子路径时消除多斜杠与相对跳转。该机制防范目录穿透。
  - 视图未找到拦截：若请求的 `:viewName` 未注册，返回 404 与 `NOT_FOUND` 错误。
- 根路径向后兼容与视图匹配：
  - 传统根路径路由自动映射至对等的 `/api/v2/*` 端点。既有调用无需修改路径。
  - 智能令牌视图匹配：客户端请求根路径路由时，服务端提取 Bearer 令牌并遍历视图。若命中则激活对应视图策略。未提供令牌或未命中时回退至默认视图。

### 身份鉴权机制

服务端监听在非回环地址时，授予访问权限的视图须独立配置鉴权令牌。可通过启动参数 `--token` 或环境变量 `ACTIONDOCK_TOKEN` 注入。受保护端点支持以下认证方式：

- **HTTP 请求头鉴权**：
  ```text
  Authorization: Bearer <token>
  ```
- **URL 查询参数鉴权**：
  ```text
  ?token=<token>
  ```
  > [!IMPORTANT]
  > **安全策略提示**：URL 查询参数鉴权默认关闭。该设计防范 Token 泄露至日志。仅在显式开启 `--allow-query-token` 时允许该参数。生产环境建议仅使用请求头鉴权。

- **虚拟投影视图独立令牌**：每个虚拟视图可声明独立的鉴权令牌。访问命名空间端点必须提供匹配的令牌。访问根路径端点时，服务端自动识别令牌归属的视图。
- **防时序侧信道攻击**：令牌校验采用常数时间比对算法（`crypto.timingSafeEqual`）。系统遍历已注册视图执行比对，防范时序侧信道攻击。
- **未授权拦截**：配置了令牌但客户端未提供凭据时，服务端拒绝请求。服务端返回 401 与 `UNAUTHORIZED` 错误。
- **回环防 DNS Rebinding 与 MCP CORS 头**：当服务端监听回环地址（`127.0.0.1`、`localhost`、`::1`）时，自动校验请求 `Host` 与非空 `Origin`（拒绝非回环 `Host`、畸形 `Origin` 与 `null` 来源，放行回环来源及显式 `corsOrigins` 白名单），同时覆盖 REST 路由与 `/mcp*` 端点。CORS 响应头放行 `Mcp-Session-Id` 与 `MCP-Protocol-Version`，并设置 `Access-Control-Expose-Headers: Mcp-Session-Id`。`local-shared` 模式强制禁用查询参数令牌。

### 视图授权语义

- 视图以 `packageAllowlist` 与 `actionAllowlist` 声明范围。两份白名单取并集。整包授权包含未来新增动作。单动作引用必须为全限定格式，不支持通配符。
- 白名单省略表示不增加授权。两份白名单均无授权时，清单为空，服务端拒绝执行请求。`packageAllowlist: ["*"]` 显式开放全部，但不开启管理接口。
- 单动作授权包仅返回必要身份元数据与授权动作，不展开其他内容。动作列表、详情与执行记录按同一策略判断。规程与管理端点需要整包授权。受限授权下 `package=global` 不能绕过授权。

### HTTP 状态码映射标准

| HTTP 状态码 | 含义与产生场景 | 对应错误码 |
| :--- | :--- | :--- |
| `200 OK` | 同步操作执行成功，返回结果数据 | - |
| `202 Accepted` | 异步任务已接受并在后台启动执行，返回任务票据与事件流地址 | - |
| `400 Bad Request` | 请求体 JSON 格式非法、输入参数校验失败或不可操作状态 | `INVALID_JSON`, `INPUT_VALIDATION_FAILED` |
| `401 Unauthorized` | 缺少鉴权令牌或令牌比对未通过 | `UNAUTHORIZED` |
| `403 Forbidden` | 目标包或动作未列入允许白名单，或未开启管理功能端点 | `PACKAGE_NOT_ALLOWED`, `ACTION_FORBIDDEN`, `PACKAGE_FORBIDDEN`, `CAPABILITY_UNAVAILABLE` |
| `404 Not Found` | 请求的 Action、Package、Playbook、Run 记录或指定虚拟视图不存在 | `ACTION_NOT_FOUND`, `PACKAGE_NOT_FOUND`, `PLAYBOOK_NOT_FOUND`, `RUN_NOT_FOUND`, `NOT_FOUND` |
| `409 Conflict` | 携带相同幂等标识发起了冲突请求，或取消已处终态的任务 | `IDEMPOTENCY_CONFLICT`, `RUN_ALREADY_FINISHED` |
| `410 Gone` | SSE 事件流断点续传游标在服务端已过期清理 | `EVENT_CURSOR_EXPIRED` |
| `413 Payload Too Large` | 请求体体积超过服务端配置的安全上限（默认 1MB） | `REQUEST_TOO_LARGE` |
| `429 Too Many Requests` | 目标包或宿主并发已满 | `EXECUTION_CONCURRENCY_LIMIT` |
| `503 Service Unavailable` | 服务正在排空或目录不可用 | `SERVICE_CLOSED`, `SERVICE_ERROR` |
| `504 Gateway Timeout` | Action 执行超时，超过了配置或请求指定的时限 | `ACTION_TIMEOUT` |
| `500 Internal Server Error` | Action 内部抛出未捕获错误或服务端底层错误 | `ACTION_EXECUTION_ERROR`, `ACTION_START_FAILED` |

---

### 受管服务令牌

`ad serve --managed <name>` 要求所有业务 HTTP 和 MCP 请求携带 `Authorization: Bearer <token>`。服务通过有效令牌确定角色，根路径无需指定视图。使用 `/views/<viewName>` 时，服务还校验令牌所属视图。无效、停用、过期或已重置的令牌返回 401。受管请求只能读取和控制该服务内本令牌创建且当前权限仍覆盖的运行记录。根 `/health` 可匿名获取基础实例状态。

### 控制台运行详情与操作审计

以下接口使用控制台管理员会话。

- `GET /console/api/runs` 返回运行摘要。`actionId` 接受短动作名或 `<packageId>/<actionId>`。`since` 和 `until` 接受带时区的 ISO 8601 时间，按开始时间作闭区间筛选。`status` 接受 `RunStatus` 枚举值。无效筛选返回 400。
- `GET /console/api/runs/:runId` 按运行记录字段名返回详情，包括 `rootRunId`、`parentRunId`、`input`、`output`、`error` 和完成时间。不存在或属于其他服务的记录返回 404。详情与列表均按服务隔离。受管服务仅允许本机控制台使用 `includeUnowned=true` 显式纳入未归属记录。声明式服务仅显示未归属记录。新受管记录在 `origin` 中保存调用时的 `tokenName` 和 `viewName`，旧记录中的 `tokenName` 可缺省。
- `GET /console/api/audit` 可按 `operation`、`target`、`result`、`actorKind`、`sessionId`、`since` 和 `until` 筛选。`actor` 可缺省，存在时包含 `kind` 和 `sessionId`。`kind` 可为 `local-admin` 或 `remote-admin`，根据成功认证所用的凭据区分。`sessionId` 是关联审计记录的非秘密标识。`detail` 返回结构化 JSON 或旧记录的文本。

`/console/` 与 `/console/api/*` 使用独立的管理员会话。浏览器写请求须来自同源，携带会话对应的 `X-CSRF-Token` 及每次操作唯一的 `X-Request-Id`。重复写入请求返回 409 `SERVICE_RESULT_UNKNOWN`，需要查询确认当前状态。本机登录使用 `ad console` 申请的一次性票据，显式开启的远程管理使用独立管理员令牌。业务配置与状态管理接口继续使用各视图的 `enableManagement` 门禁。

## 系统与运维端点

### 系统健康探针 (`GET /api/v2/health`)

用于检查服务存活。`GET /health` 在纯 MCP 模式下也可用。健康响应的 `capabilities.rest` 和 `capabilities.mcp` 表示当前视图的协议入口是否开放。`capabilities.sharedExecution` 表示服务具备共享执行目标的完整校验入口，首版取值为数字 `1`，仅在以 `--shared` 启动、使用默认数据目录且热换代未关闭的回环共享服务上发布。`ad run --shared` 只以该字段的精确等级 `1` 放行业务请求，缺失或未知等级在发送前以 `PROTOCOL_UNSUPPORTED` 拒绝，不按版本大小推断。`capabilities.sessionLeases` 表示宿主已接线会话租约表，同样只在明确装配后发布，取值为数字 `1`，不能由 `sharedExecution` 推断；客户端在发送带 `sessionId` 的请求前先核对该字段，`redirect: "manual"` 不跟随重定向，仅 404 回退 `/api/v2/health`。

- 请求方式：`GET`
- 鉴权说明：服务端配置令牌时需要通过鉴权校验。未配置令牌时可公开访问。
- 响应状态码：200
- 响应数据结构：
  ```json
  {
    "ok": true,
    "status": "healthy",
    "version": "2.8.0",
    "instanceId": "8f2a9c10-...",
    "timestamp": "2026-09-12T10:00:00.000Z",
    "uptime": 3600.5,
    "capabilities": { "rest": true, "mcp": true, "sharedExecution": 1, "sessionLeases": 1 }
  }
  ```
  配置实例标识时返回 `instanceId`，供本机共享服务发现流程结合 `PID` 做防复用验活（若服务端启动时开启了 `--expose-debug-info`，响应中额外包含 `projectRoot` 字段）。

### 就绪探针

`GET /ready` 校验当前视图的令牌。服务可读取包目录且处于运行状态时返回 200。服务开始排空或包目录不可读时返回 503。探针不调用 Action 或连接外部上游。

### 本机运维控制端点

本机控制面供 `ad serve status`、`ad serve reload`、`ad serve restart`、`ad serve stop` 与 `ad upstream sync` 使用。

- 状态查询使用 `GET /_control/status`，返回实例、服务版本、运行状态、任务与连接数及重载诊断。`pendingUpdates` 列出待生效包及版本，`leases` 返回 `active`、`closing`、按包和代次统计的 `packages` 与可用的 `lastCleanupFailure`。共享服务另含 `pendingPackages`（尚待装载的包 ID）与 `idleReleasedPackages`（启用闲置回收时列出线程已释放但目录仍可查询的包 ID）、`sharedExecution`（发布时的共享执行能力等级）与 `reloadFailures`（按包的换代诊断）。
- 支持重启的服务在健康响应中提供 `restart.automatic`。该值为 `true` 时允许新版共享桥接申请自动切换。
- 重启使用 `POST /_control/restart`。请求体包含当前 `instanceId`、目标 `expectedVersion` 和可选的 `automatic`。返回 202、替换实例的 `instanceId` 和 `deferred`，表示重启已受理。控制客户端通过注册表及新版实例的 `/health` 和 `/ready` 确认重启完成。有有效或清理中租约时，手动重启以 `STORAGE_BUSY` 拒绝并附 `affectedPackages`，自动升级延期。
- 请求方式：`POST /_control/reload`（触发热换代与外部上游刷新）与 `POST /_control/stop`（触发优雅排空停机）。
- 安全边界：仅允许回环来源访问，强制校验管理级 Bearer 令牌，拒绝查询参数令牌、受限视图令牌以及 `/views/:viewName/_control/*` 路径。

### 环境体检诊断 (`GET /api/v2/doctor`)

获取服务端所在宿主环境的体检诊断报告：

- 请求方式：`GET`
- 鉴权说明：需要有效 Bearer 令牌。
- 查询参数：
  - `package` 或 `packageId`（可选）：指定针对特定 Action Package 执行体检。
- 响应状态码：200
- 响应数据结构：
  ```json
  {
    "ok": true,
    "report": {
      "cwd": "/workspace/my-project",
      "healthy": true,
      "checks": [
        { "name": "sqlite_driver", "status": "pass" },
        { "name": "process_execution", "status": "pass" }
      ]
    }
  }
  ```

---

## 能力自省端点

### 全局能力大纲自省 (`GET /api/v2/info`)

返回当前服务加载的 Package、Action 与规程摘要：

- 请求方式：`GET`
- 鉴权说明：需要有效 Bearer 令牌。
- 查询参数：
  - `intent`（可选）：按关键词过滤能力。
  - `package` 或 `packageId`（可选）：下钻查看指定包的完整详情。
  - `tree=true`（可选）：返回工作区层级树结构。
- 响应数据结构（平铺于顶层，非嵌套于 `data` 下）：
  - 默认多包列表形态（`type: "package_list"`）：
    ```json
    {
      "ok": true,
      "type": "package_list",
      "version": "2.8.0",
      "packages": [
        {
          "id": "example-tools",
          "name": "example-tools",
          "version": "1.0.0",
          "description": "Example Tools Package"
        }
      ]
    }
    ```
  - 单包或指定包详情形态（`type: "package_detail"`）：
    ```json
    {
      "ok": true,
      "type": "package_detail",
      "id": "example-tools",
      "name": "example-tools",
      "version": "1.0.0",
      "description": "Example Tools Package",
      "actions": [
        {
          "id": "sample.greet",
          "description": "输出打招呼问候语"
        }
      ],
      "playbooks": []
    }
    ```
  - 树形图谱形态（`type: "tree"`）：
    ```json
    {
      "ok": true,
      "type": "tree",
      "packages": []
    }
    ```

### 已加载包清单 (`GET /api/v2/packages`)

列出当前服务端已加载的所有 Action Package 清单：

- 请求方式：`GET`
- 鉴权说明：需要有效 Bearer 令牌。
- 查询参数：
  - `package` 或 `packageId`（可选）：仅返回匹配的指定包。
- 响应数据结构：
  ```json
  {
    "ok": true,
    "packages": [
      {
        "id": "example-tools",
        "name": "example-tools",
        "version": "1.0.0",
        "description": "Example Tools Package"
      }
    ]
  }
  ```

---

## Action 契约与执行调度

### Action 发现与契约调阅

#### 列出所有可用 Action (`GET /api/v2/actions`)
- 请求方式：`GET`
- 鉴权说明：需要有效 Bearer 令牌。
- 查询参数：
  - `intent` 或 `query`（可选）：意图模糊检索。
  - `package` 或 `packageId`（可选）：按所属包筛选。
  - `prefix`（可选）：按 Action 标识前缀筛选。
  - `tag`（可选，可重复）：按标注标签筛选。
- 白名单过滤：若服务端配置了 `-P, --package` 或 `-A, --action` 白名单，列表中仅返回满足白名单条件的 Action。
- 响应结构：直接返回 Action 规范对象数组：
  ```json
  [
    {
      "id": "sample.greet",
      "packageId": "example-tools",
      "description": "输出打招呼问候语",
      "inputSchema": {
        "type": "object",
        "properties": {
          "name": { "type": "string" }
        },
        "required": ["name"]
      },
      "outputSchema": {
        "type": "object",
        "properties": {
          "message": { "type": "string" }
        }
      },
      "execution": "direct",
      "executionSource": "default"
    }
  ]
  ```
  第三版清单声明的动作额外携带 `execution` 与 `executionSource`（`action`、`package`、`default`，两者成对出现），声明会话角色的动作还携带 `session`（`open`、`use`、`close`）。旧清单与外部虚拟包恒为 `direct`、`default`，不带 `session`。远端发现经 `connectActionDock` 转发这三类字段时校验其形态：旧服务缺省全部字段时按 `direct` 处理，成对残缺或取值非法（含显式 `null`）抛 `PROTOCOL_UNSUPPORTED` 并定位字段与动作引用。

#### 查询特定 Action 契约模式
- 请求端点：
  - 简短模式：`GET /api/v2/actions/:actionId`
  - 多包模式：`GET /api/v2/packages/:packageId/actions/:actionId`
- 响应结构：直接返回单个 `ActionSpec` 规范对象。若 Action 不存在返回 404 与 `ACTION_NOT_FOUND`。目标包未在白名单中返回 403 与 `PACKAGE_NOT_ALLOWED`。目标动作未在白名单中返回 403 与 `ACTION_FORBIDDEN`。

---

### Action 执行调度

#### 同步阻塞执行 (`POST /api/v2/actions/:actionId/run`)

直接同步执行目标 Action，等待其执行结束并返回最终结果信封：

- 请求端点：
  - 简短模式：`POST /api/v2/actions/:actionId/run`
  - 多包模式：`POST /api/v2/packages/:packageId/actions/:actionId/run`
- 白名单约束：服务端拦截未列入白名单的请求。服务端分别返回 403 与 `PACKAGE_NOT_ALLOWED` 或 `ACTION_FORBIDDEN`。两份白名单取并集。
- 请求头支持：
  - `Authorization: Bearer <token>`
  - `Content-Type: application/json`
  - `Idempotency-Key` 或 `X-Request-Id`（可选）：指定幂等请求标识，防范网络重发导致的重复执行。
- 请求体：
  ```json
  {
    "input": {
      "name": "ActionDock"
    },
    "config": {
      "CUSTOM_FLAG": "value"
    },
    "execution": {
      "timeoutMs": 10000
    },
    "sharedTarget": {
      "instanceId": "8f2a9c10-...",
      "packageId": "sample",
      "version": "1.0.0",
      "manifestDigest": "sha256-...",
      "sourceDigest": "sha256-..."
    }
  }
  ```
- 会话引用（`sessionId`，可选）：请求体顶层的字符串，格式为 1 到 128 个字符、以字母或数字开头，允许 `.`、`_`、`:` 与 `-`。服务端在令牌、视图与白名单鉴权之后受理：未接线租约能力的服务返回 501 `PROTOCOL_UNSUPPORTED`（`details.phase` 为 `control`），非法形态返回 400 且响应不回显原值，嵌套在 `execution` 内显式返回 400 以免静默忽略。同步 `run`、异步 `start` 与共享 `sharedTarget` 路径都原样透传到宿主执行入口，宿主在首个 `await` 前校验并快照。会话引用只负责定位，不构成授权，归属、角色与代次由宿主校验。
  例如续用 `POST /api/v2/packages/browser/actions/click/run` 时，请求体为 `{"input":{"selector":"#details"},"sessionId":"lease-abc123"}`。示例值应替换为同一实例上创建动作返回的会话引用，并沿用原视图与凭据。创建动作和普通动作的请求体省略该字段。`connectActionDock` 的 `execution.run` 与 `execution.start` 通过第三个参数 `RunOptions.sessionId` 传入。
- 共享执行目标（`sharedTarget`，可选）：由 `ad run --shared` 经 `connectActionDock().execution.run` 原样放入请求体顶层，字段由核心包统一定义。`instanceId` 为目标实例，`packageId` 必须与请求的包标识一致，`version` 为清单版本（缺省按 `0.1.0`），`manifestDigest` 为清单摘要，`sourceDigest` 对规范化真实包根路径计算，仅用于同机来源比对。请求不传明文路径，不把摘要当作授权凭据。服务端先按令牌、视图及动作白名单鉴权，再校验目标与字段，并在同一次宿主调度中完成定向刷新、代次固定与受理。请求对象不能改变包来源、执行策略或授权。普通调用不附带该字段。
- 共享路径拒绝（均在业务执行前，`details.phase` 为 `control` 或 `load`，含 `packageId` 与 `hint`）：
  - `501 PROTOCOL_UNSUPPORTED`：服务未装配共享校验入口、请求来自非回环连接。
  - `400 INVALID_ARGUMENT`：`sharedTarget` 字段非法或含附加字段，或 `packageId` 与动作引用不符。
  - `404 PACKAGE_NOT_FOUND`：包未登记。
  - `409 PACKAGE_ID_CONFLICT`：登记来源摘要不同；`409 ACTION_PACKAGE_VERSION_CONFLICT`：刷新后版本或摘要仍不符，`details` 含 `requested` 与 `loaded`。
  - `409 DEPENDENCIES_NOT_READY` 与 `PROJECT_RECOVERY_REQUIRED`：依赖或事务未就绪，不安装；`500 ACTION_LOAD_FAILED`：首次加载预检失败。
  - `503 SERVICE_CLOSED`：实例已替换、排空或关停。
- 响应状态码与响应体：
  - 执行成功（200 OK）：
    ```json
    {
      "ok": true,
      "runId": "01JMB394...",
      "data": {
        "message": "Hello, ActionDock!"
      }
    }
    ```
  - 输入参数校验失败（400 Bad Request）：
    ```json
    {
      "ok": false,
      "runId": "01JMB394...",
      "error": {
        "code": "INPUT_VALIDATION_FAILED",
        "message": "Input validation failed for action 'sample.greet'",
        "details": [
          { "path": "/name", "message": "is required" }
        ]
      }
    }
    ```
  - 幂等冲突（409 Conflict）：携带相同 `Idempotency-Key` 但传入了不同的 `input` 时返回 `IDEMPOTENCY_CONFLICT`。
  - 执行超时（504 Gateway Timeout）：超过指定 `timeoutMs` 时返回 `ACTION_TIMEOUT`。

#### 异步启动执行 (`POST /api/v2/actions/:actionId/start`)

针对耗时较长的后台任务，服务端立即登记执行票据并返回 202 Accepted：

- 请求端点：
  - 简短模式：`POST /api/v2/actions/:actionId/start`
  - 多包模式：`POST /api/v2/packages/:packageId/actions/:actionId/start`
- 请求体与请求头参数与同步模式完全一致，`sharedTarget` 的语义与拒绝码也相同；受理后由服务独立管理任务，客户端退出不取消任务。
- 白名单约束：与同步模式一致。服务端拦截未列入白名单的请求，分别返回 403 与 `PACKAGE_NOT_ALLOWED` 或 `ACTION_FORBIDDEN`。
- 响应状态码：202 Accepted
- 响应数据结构：
  ```json
  {
    "ok": true,
    "runId": "01JMB394XYZ...",
    "status": "running",
    "streamUrl": "/api/v2/runs/01JMB394XYZ.../events"
  }
  ```

---

## 执行历史、取消与事件流端点

### 查询执行历史记录 (`GET /api/v2/runs`)

- 请求方式：`GET`
- 鉴权说明：需要有效 Bearer 令牌。
- 白名单过滤：配置白名单时，返回的历史记录仅包含符合条件的记录。
- 查询参数：
  - `limit`（可选）：最大返回记录数，默认值为 50，夹紧在 1 至 500 区间。
  - `offset`（可选）：偏移游标条数（跳过的记录数），缺省为 0，与 `limit` 组合实现分页遍历。
  - `status`（可选）：按执行状态筛选。状态包含进行中状态（`pending`、`running`）以及终态（`success`、`failed`、`cancelled`、`timed_out`、`interrupted`）。
  - `actionId`（可选）：按动作标识筛选。
  - `packageId`（可选）：按包标识筛选。
  - `intent`（可选）：按关键词意图筛选。
  - `requestIds`（可选）：按幂等请求标识反查关联记录。支持重复参数形式传递多个标识。每个标识保留原样字符串。仅命中当前包范围内的已登记记录。
- 响应数据结构：
  ```json
  {
    "ok": true,
    "total": 1,
    "items": [
      {
        "id": "01JMB394XYZ...",
        "actionId": "sample.greet",
        "packageId": "example-tools",
        "status": "success",
        "requestId": "client-req-001",
        "startedAt": "2026-09-12T10:00:00.000Z",
        "finishedAt": "2026-09-12T10:00:00.050Z",
        "input": { "name": "ActionDock" },
        "output": { "message": "Hello, ActionDock!" }
      }
    ]
  }
  ```
  执行时携带幂等标识的记录在返回体中携带 `requestId` 字段。无幂等登记的记录不包含该字段。

- 执行来源追踪属性（可选 `origin` 字段）：
  - 结构定义：`origin` 包含 `channel`、`viewName` 与 `authenticated`。
  - 来源可信：服务端根据实际生效视图生成来源，不接受请求体声明。未配置令牌的视图记为 `authenticated: false`。
  - 凭据安全：服务端不存储令牌原文或摘要。视图名仅关联访问配置。
  - 调用继承：嵌套子调用继承根调用来源。执行关系由 `rootRunId` 与 `parentRunId` 描述。
  - 历史兼容：存量旧记录与本地 CLI 或 STDIO 执行缺省 `origin` 字段。
  - 幂等语义：重复提交幂等请求命中既有记录时，返回首次执行来源，不覆盖旧来源。来源追踪不记录未生成执行的访问尝试。

### 查询单次执行详情 (`GET /api/v2/runs/:runId`)

- 请求方式：`GET`
- 响应结构：直接返回单个 `RunRecord` 实体对象。若任务不存在返回 404 与 `RUN_NOT_FOUND`。若任务所属包或动作未在允许白名单中，返回 403 与 `PACKAGE_NOT_ALLOWED` 或 `ACTION_FORBIDDEN`。

### 取消正在执行的任务 (`POST /api/v2/runs/:runId/cancel`)

向指定任务广播取消信号并回收受管子进程树：

- 请求方式：`POST`
- 请求体（可选）：
  ```json
  {
    "reason": "用户主动取消操作"
  }
  ```
- 响应状态码与响应体：
  - 成功发送取消信号（200 OK）：
    ```json
    {
      "ok": true,
      "runId": "01JMB394XYZ...",
      "status": "cancelled"
    }
    ```
  - 任务已处于终态（409 Conflict）：
    ```json
    {
      "ok": false,
      "error": {
        "code": "RUN_ALREADY_FINISHED",
        "message": "Run '01JMB394XYZ...' has already finished with status 'success'",
        "status": "success"
      }
    }
    ```
  - 任务未列入白名单（403 Forbidden）：若任务所属包或动作未在允许白名单中，返回 `PACKAGE_NOT_ALLOWED` 或 `ACTION_FORBIDDEN`。
  - 任务未找到（404 Not Found）：返回 `RUN_NOT_FOUND`。

### 清理执行历史记录 (`POST /api/v2/runs/clear` 或 `DELETE /api/v2/runs`)

批量清理历史执行记录：

- 授权范围：受限授权下，必须显式指定已获整包授权的包或精确到已授权动作。未指定范围或请求未授权动作均返回 403。`packageAllowlist: ["*"]` 保留全局清理能力。
- 请求参数（支持查询参数或 JSON 请求体）：
  - `packageId`：按目标包标识过滤
  - `actionId`：按目标动作标识过滤
  - `status`：按状态过滤（如 `success`、`failed`、`cancelled`、`timed_out`、`interrupted`）
  - `olderThan` 或 `olderThanMs`：仅清理早于指定时间跨度的记录（支持 `14d`、`7d`、`24h`、`30m` 或毫秒数值）
  - `keep`：保底保留的最新记录条数
- 响应样例：
  ```json
  {
    "ok": true,
    "clearedCount": 12
  }
  ```

### 按保留策略自动清理历史记录 (`POST /api/v2/runs/clean-expired`)

基于时间与数量双重保留策略，清理过期的终态执行记录：

- 授权范围：该接口不支持按包与动作限定范围。受限授权返回 403。仅全量授权（`packageAllowlist: ["*"]`）可以调用。
- 请求方式：`POST`
- 请求参数（JSON 请求体，可选覆盖默认策略）：
  - `maxAgeMs`：最大保留时长（毫秒，默认 14 天）
  - `maxRuns`：单包最大保留条数（默认 5000 条，超出按最旧先淘汰）
  - `minRetainRuns`：最小保底保留条数（默认 50 条，防止低频调用场景全部清空）
- 响应样例：
  ```json
  {
    "ok": true,
    "cleanedCount": 5
  }
  ```

### 订阅实时事件流 (`GET /api/v2/runs/:runId/events`)

采用标准 Server-Sent Events（SSE）协议向客户端推送实时日志与状态流：

- 请求方式：`GET`
- 响应头：`Content-Type: text/event-stream`
- 白名单校验：若任务所属包或动作未在允许白名单中，服务端拒绝推送并返回 403 与 `PACKAGE_NOT_ALLOWED` 或 `ACTION_FORBIDDEN`。
- 断点续传支持：
  - `Last-Event-ID` 使用服务端发出的完整 SSE `id`。即使标识全为数字，也按事件标识比较。
  - `?after=` 的数值表示单次运行内的 `sequence`，其他值表示事件标识。请求头优先于查询参数。
  - 服务端从指定游标之后恢复推送。游标过期时返回 410 与 `EVENT_CURSOR_EXPIRED`。有保留历史时，错误详情包含可恢复范围。
  - 未提供游标且历史已截断时，首条保留事件附 `historyTruncated`。缓冲之外的日志可能无法取回。终态任务可从运行记录读取结果。
  - 连接建立时及静默期间发送 SSE 注释帧，心跳间隔为 15 秒。
- 背压控制：
  - 客户端消费过慢导致队列超限时，服务端推送包含 `EVENT_BACKPRESSURE_LIMIT` 错误码的终止事件并关闭连接。

---

## Playbook 规程端点

### 查询规程清单 (`GET /api/v2/playbooks`)

- 请求方式：`GET`
- 查询参数：`intent`、`package` / `packageId`
- 响应结构：直接返回规程摘要对象数组 `PlaybookSummary[]`。

### 查询规程详情

- 请求端点：
  - 简短模式：`GET /api/v2/playbooks/:id`
  - 多包模式：`GET /api/v2/packages/:packageId/playbooks/:playbookId`
- 响应结构：返回规程定义对象。未找到时返回 404 与 `PLAYBOOK_NOT_FOUND`。

---

## 管理类端点（配置与持久化状态）

> [!IMPORTANT]
> **管理接口开启门禁**：配置与状态管理路由默认禁用。服务端启动时须传入 `--management` 参数，或在视图中配置 `enableManagement: true`。否则返回 403 与 `CAPABILITY_UNAVAILABLE` 错误。

### 配置安全列表查询 (`GET /api/v2/config`)

获取当前包或全局配置的安全脱敏视图：

- 请求方式：`GET`
- 查询参数：`package` 或 `packageId`（可选，缺省为默认包或全局）。传入 `key` 时改为单键查询，返回下面单项接口的 `item` 结构。
- 响应数据结构：
  ```json
  {
    "ok": true,
    "packageId": "example-tools",
    "configViewVersion": 1,
    "items": [
      {
        "key": "GITHUB_TOKEN",
        "configured": true,
        "secret": true,
        "source": "package",
        "redactedPaths": [""]
      },
      {
        "key": "MYSQL_191",
        "configured": true,
        "secret": true,
        "source": "package",
        "value": {
          "host": "127.0.0.1",
          "username": "root",
          "password": "********"
        },
        "redactedPaths": ["/password"]
      }
    ],
    "masked": {
      "GITHUB_TOKEN": [""],
      "MYSQL_191": ["/password"]
    },
    "values": {
      "GITHUB_TOKEN": "********",
      "MYSQL_191": {
        "host": "127.0.0.1",
        "username": "root",
        "password": "********"
      }
    }
  }
  ```
- 兼容性与安全说明：
  - 响应保留 `values` 字典作为安全投影。顶层敏感整项替换为 `********`。对象内部敏感字段局部掩码。
  - `configViewVersion: 1` 标识协议版本，为必选字段。缺失时客户端拒绝响应。
  - `items` 数组提供 `ConfigValueView` 对象列表，表达配置状态与脱敏路径。
  - `masked` 字典提供敏感键到脱敏路径的映射。

### 单项配置安全调阅 (`GET /api/v2/config/:key`)

调阅指定配置键的安全视图：

- 请求方式：`GET`
- 路径参数：`:key` 为具体配置键名（拒绝 `*` 通配符）
- 查询参数：`package` 或 `packageId`（可选）
- 客户端使用 `GET /api/v2/config?key=<编码键名>` 避免路由冲突。服务端须返回同键完整视图。无匹配项返回 `source: null` 视图。客户端拒绝不支持 `key` 参数的旧服务端。
- 响应数据结构：
  ```json
  {
    "ok": true,
    "packageId": "example-tools",
    "configViewVersion": 1,
    "item": {
      "key": "GITHUB_TOKEN",
      "configured": true,
      "secret": true,
      "source": "package",
      "redactedPaths": [""]
    }
  }
  ```

### 客户端归一化与协议契约规范

ActionDock 核心客户端对远端配置响应执行统一归一化处理：

- 本地与远端脱敏并集：客户端结合本地与服务端声明，取保护规则并集。本地声明只能加强远端保护。整项隐藏省略 `value` 时必须携带根隐藏路径。
- 协议版本门槛：客户端仅接受 `configViewVersion: 1` 的响应。缺失该字段时抛出 `PROTOCOL_UNSUPPORTED` 协议错误。
- 来源与状态自洽校验：`source` 必须为合法的 `ConfigSource` 值。该值必须与 `configured` 状态自洽。校验失败时抛出 `PROTOCOL_UNSUPPORTED`。客户端不猜测来源。
- 单项查询严格契约：单项查询要求服务端返回对应键的单项视图。无匹配项时服务端返回 `source: null` 视图。客户端拒绝列表响应，不用空列表伪装单项未命中。

### 环境变量满足度体检 (`GET /api/v2/config/env`)

校验当前包在宿主环境变量中所需配置的满足情况：

- 请求方式：`GET`
- 查询参数：`package` 或 `packageId`（可选）
- 响应数据示例：
  ```json
  {
    "ok": true,
    "packageId": "example-tools",
    "envChecks": [
      {
        "key": "GITHUB_TOKEN",
        "required": true,
        "satisfied": true,
        "matchedEnv": "GITHUB_TOKEN",
        "hasDefault": false,
        "secret": true
      }
    ]
  }
  ```

### 状态键列表查询 (`GET /api/v2/state`)

- 请求方式：`GET`
- 查询参数：`package`、`action`、`namespace`、`prefix`
- 响应数据结构：
  ```json
  {
    "ok": true,
    "packageId": "example-tools",
    "keys": ["user_pref", "cache_stamp"]
  }
  ```

---

## 模型上下文协议网关端点

`ad serve` 是 ActionDock 唯一的 HTTP 与 MCP 服务端（`@actiondock/mcp` 导出 `createDualEraMcpHttpHandler` 挂载于 `startActionDockServer`），内嵌支持双代次双向 MCP 协议端点，同时兼容 2026 协议与 2025 存量客户端。传入 `--mcp-only` 时仅开放 `/health`、`/ready`、`OPTIONS`、回环 `/_control/*` 与 `/mcp*`（所有 `/api/v2/*` 返回 404，与 `--shared` 严格互斥）：

- **双代次自动分流与共享事件总线**：
  - 2026 协议：支持 `subscriptions/listen` 订阅目录变更与 `responseMode: "auto"` 自动 SSE 升级。
  - 2025 协议：支持 `POST /mcp*` 初始化与调用、`GET /mcp*` SSE 推送长流、`DELETE /mcp*` 主动销毁会话，以及基于 `Mcp-Session-Id` 的有状态会话池与工具/资源/提示词全量句柄对账。
  - 根路径与全部命名视图下的 `/mcp`、`/mcp/flat`、`/mcp/gateway` 共享同一 `InMemoryServerEventBus`，不同暴露模式与不同协议代次的客户端均可实时收到同一份 `list_changed` 变更推送。
- **实时双向推送**：工具执行期间自动将 `ctx.progress` 转发为 `notifications/progress`（客户端提供 `_meta.progressToken` 时），并将 `ctx.log` 经 `ctx.mcpReq.log` 按客户端 `logging/setLevel` 推送。
- **多暴露路径并行服务**：
  - `/mcp`（及 `/views/:viewName/mcp`）：使用服务端默认暴露模式（由 `--exposure flat|gateway` 配置，默认 `flat`）。
  - `/mcp/flat`（及 `/views/:viewName/mcp/flat`）：显式以 `flat` 模式平铺全部授权工具。
  - `/mcp/gateway`（及 `/views/:viewName/mcp/gateway`）：显式以四元工具检索网关模式暴露（`search_actions`、`describe_action`、`run_action`、`read_playbook`），并原生透传外部上游多模态 `content` 数组。
  - 其余未知 `/mcp/*` 子路径统一返回 404。
- **回环保护与 CORS**：回环监听时启用 `Host`/`Origin` 防 DNS Rebinding 校验，并合并输出 `Access-Control-Expose-Headers: Mcp-Session-Id`。

### 统一根 MCP 端点 (`POST / GET / DELETE /mcp`、`/mcp/flat`、`/mcp/gateway`)

- 请求方式：`POST`、`GET`（2025 SSE 推送流）与 `DELETE`（2025 会话销毁）。
- 鉴权说明：需携带当前生效的 Bearer 令牌。
- 会话强绑定：2025 有状态会话 `Mcp-Session-Id` 严格绑定至创建时的 `(viewName, exposure)`；跨暴露模式（如将 `/mcp/flat` 会话用于 `/mcp/gateway`）或跨视图复用直接返回 403，未知或过期会话返回 404。
- 策略约束：继承全局策略或匹配的视图策略。`tools/list` 仅返回授权范围内的工具。`tools/call` 严格校验授权。

### 虚拟视图专属 MCP 端点 (`POST / GET / DELETE /views/:viewName/mcp`、`/views/:viewName/mcp/flat`、`/views/:viewName/mcp/gateway`)

- 请求方式：`POST`、`GET` 与 `DELETE`。
- 鉴权说明：需携带与 `:viewName` 视图匹配的 Bearer 令牌。
- 会话与视图及暴露模式强绑定：携带 `Mcp-Session-Id` 时服务端严格校验会话归属的 `(viewName, exposure)`，跨视图或跨暴露模式复用会话直接返回 403，未知或过期会话返回 404。
- 策略约束：严格限定在视图的授权范围内。单动作授权包的规程不得通过 MCP 资源与提示暴露，未授权工具不可调用。
- 视图禁用状态：若目标视图配置了 `enableMcp: false`，服务端拒绝连接并返回 404 与 `NOT_FOUND` 错误。
