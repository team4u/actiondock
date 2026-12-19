# 参考手册：Action 与规程开发指南

本参考手册面向 ActionDock 工具开发者。内容涵盖清单契约定义与业务代码实现。它阐述运行时上下文、级联调度规则与单元测试规范。

## 内容索引

- [清单契约](#清单契约定义-actiondockjson)
- [类型生成](#自动生成-typescript-类型声明)
- [上下文接口](#运行时上下文-api-速查)
- [状态键编解码](#状态键编解码辅助函数)
- [级联调用与依赖](#动作级联调用与跨包依赖声明)
- [本地包执行前准备](#本地包执行前准备)
- [命名绑定与远端调用](#动作命名绑定与远端调用)
- [单宿主 Worker 线程热换代与开发调试](#单宿主-worker-线程热换代与开发调试)
- [受管进程](#受管进程与系统命令治理)
- [规程编写](#playbook-任务规程编写规范)
- [测试规范](#单元测试与沙箱验证规范)

---

## 清单契约定义 (`actiondock.json`)

Action 包的元数据与契约在 `actiondock.json` 中声明。规范版本号为 2；声明 `execution` 执行策略时使用版本 3，未使用声明的项目保持原版本，不批量改写。该文件是包运行时的唯一事实源。

```json
{
  "$schema": "https://actiondock.dev/schema/v2/actiondock.json",
  "schemaVersion": 2,
  "id": "team4u.github-tools",
  "name": "GitHub Tools",
  "version": "2.3.0",
  "description": "GitHub 运维与仓库交互工具集",
  "config": {
    "GITHUB_TOKEN": {
      "type": "string",
      "description": "GitHub 个人访问令牌",
      "secret": true,
      "required": true,
      "env": "GITHUB_TOKEN"
    },
    "MYSQL_*": {
      "type": "object",
      "description": "动态 MySQL 连接配置模板",
      "schema": {
        "type": "object",
        "properties": {
          "host": { "type": "string" },
          "username": { "type": "string" },
          "password": { "type": "string", "secret": true }
        },
        "required": ["host", "username", "password"],
        "additionalProperties": false
      }
    }
  },
  "actions": {
    "list-issues": {
      "entry": "actions/list-issues.ts",
      "description": "获取指定 GitHub 仓库的 Issues 清单",
      "inputSchema": {
        "type": "object",
        "properties": {
          "repo": {
            "type": "string",
            "description": "仓库标识",
            "examples": ["team4u/actiondock"]
          },
          "maxCount": {
            "type": "number",
            "default": 10,
            "examples": [10, 50]
          }
        },
        "required": ["repo"],
        "examples": [
          { "repo": "team4u/actiondock", "maxCount": 20 }
        ]
      },
      "outputSchema": {
        "type": "object",
        "properties": {
          "items": { "type": "array" },
          "total": { "type": "number", "examples": [1] }
        },
        "required": ["items", "total"]
      },
      "uses": ["validate-token"]
    },
    "validate-token": {
      "entry": "actions/validate-token.ts",
      "description": "校验当前访问令牌有效性",
      "inputSchema": {
        "type": "object",
        "properties": {}
      },
      "outputSchema": {
        "type": "object",
        "properties": {
          "valid": { "type": "boolean" }
        },
        "required": ["valid"]
      }
    }
  },
  "files": [
    "src"
  ]
}
```

- 配置声明规则：
  - 单个 `*` 匹配一个或更多 `[A-Za-z0-9_.-]` 字符。具体键优先，再按模板最长字面前缀与后缀匹配。模板不允许 `required`、`default` 与 `env`。模板不能作为 `get`、`set`、`delete` 的实键。
  - 配置 `schema` 仅支持特定关键字：`type`、`properties`、`required`、`additionalProperties`、`items`、`enum`、`minLength`、`maxLength`、`minimum`、`maximum` 以及 `title`、`description`、日期时间 `format`、`x-actiondock` 和扩展 `secret`。配置不支持 `$ref`、组合、条件或模式节点中的 `default`。外层 `type` 与根 `schema.type` 保持一致，外层 `number` 可配合 `integer`。
  - 顶层 `secret: true` 隐藏整项。模式中的 `secret: true` 隐藏对应节点。未知字段和类型不符的节点保守隐藏。整节点隐藏时不要求 `items` 或 `additionalProperties`。
  - Action 的 `ctx.config.get` 对最终生效值执行模式校验。校验失败抛出 `CONFIG_VALUE_INVALID`。错误只包含键名、路径和原因。没有配置时返回 `undefined` 或调用方默认值。外层 `required` 只参与诊断。
  - 管理视图不会修改执行原值，也不提供明文读取能力。全局管理脱敏合并各包保护范围。全局写入须通过所有匹配模式。开发者避免将凭据放进清单默认值或枚举约束。对外声明会清理这些敏感内容。
  - `ad config set` 先组装完整值，再按模式校验并整键替换。它不做部分更新或对象合并。缺少密码等必填字段时抛出 `CONFIG_VALUE_INVALID` 并保留旧值。字段绑定不意味着保留其他旧字段。输入规则见 [cli.md](cli.md#运行时配置与状态持久化-ad-config-ad-state)。
  - 上述声明同时驱动静态加密。声明判定敏感的配置键持久化时整键加密（AES-256-GCM）。操作无需迁移命令。升级后首次打开旧版明文库时，系统自动加密存量明文并升级结构（v3）。密钥优先取 `ACTIONDOCK_ENCRYPTION_KEY` 环境变量。若未提供，使用 `~/.actiondock/keys/config.key`（或 `<dataDir>/keys/config.key`）。旧版本程序拒绝打开 v3 库。状态保存不加密。开发者不要把配置原值转存到状态并假定其受保护。
  - 包用户可用 `ad config setup -P <package> --missing --browser` 在同一页面录入多个配置键。表单由现有声明生成。明确字段的对象、带 `items` 的数组和带值模式的动态对象都支持逐项编辑，也可使用 JSON。`ad config set <key> --browser` 可使用同一编辑器录入单个配置项。`ConfigPort.setMany` 为本地可选能力，在同一作用域完成全批校验与原子持久化。不提供批量能力的存储返回 `CAPABILITY_UNAVAILABLE`。
  - 底层保存集成：配置管理端口统一解析清单并传递敏感声明。调用 `RuntimeStorage.setConfig(key, value, { declarations })` 时传入有效声明。未传声明的新键按普通配置保存。已加密键保留加密与保护。`SqliteRuntimeStorage` 支持可选 `configDeclarations` 供迁移使用。`createNodePlatform({ configKeyProvider })` 可注入密钥提供器。测试时注入固定 32 字节测试密钥，数据库与密钥文件均放临时目录。


### 浏览器配置表单

在 `actiondock.json` 的 `config.<KEY>.schema` 声明字段。`title` 是表单标签，`description` 是字段说明。`ad config set <KEY> --browser` 与 `ad config setup --browser` 共用这些控件。

| 声明 | 表单与保存值 |
| --- | --- |
| `type: "array"`，`items.type: "string"` | 逐条编辑字符串。`items.enum` 为标量枚举时可多选。保存数组。 |
| `type: "array"`，`items.type: "object"` 且声明 `items.properties` | 每行展开为对象字段，可以添加、移动或移除。保存对象数组。 |
| `type: "object"`，`additionalProperties` 为值模式，省略 `properties` | 逐条编辑键和值。保存对象。 |
| `type: "string"`，`format: "date"` | 日期选择器。保存 `YYYY-MM-DD`。 |
| `type: "string"`，`format: "time"` 或 `"date-time"` | 时间或日期时间控件，附独立偏移量输入。保存含 `Z` 或 `+08:00` 等偏移量的字符串。 |
| `type: "object"`，`"x-actiondock": { "widget": "date-range" }` | 并排显示 `start` 和 `end`。两属性均声明 `type: "string"` 和 `format: "date"`。`time-range` 和 `date-time-range` 分别使用 `time` 和 `date-time`。结束值必须大于或等于开始值，时间范围按同一天比较。 |
| `type: "string"`，`"x-actiondock": { "widget": "timezone" }` | 搜索并选择 IANA 时区。保存时区名称，例如 `Asia/Shanghai`。 |
| `type: "number"` 或 `"integer"`，`"x-actiondock": { "widget": "duration", "unit": "ms" }` | 可以按 `ms`、`s`、`min`、`h` 输入。保存时换算为声明单位。省略 `unit` 时使用 `ms`。 |
| `type: "string"`，`"x-actiondock": { "widget": "file" }` | 浏览 CLI 所在机器的文件并保存路径字符串。 |
| `type: "string"`，`"x-actiondock": { "widget": "directory" }` 或 `"workspace"` | 浏览 CLI 所在机器的目录。工作区选择同样保存目录路径。 |

路径浏览可从包根目录或当前目录开始。提交时，日期时间、时区、范围和字段约束统一由核心服务校验。服务端会向表单返回可定位的声明路径和错误类别。复杂值仍可用 JSON 录入，敏感值继续遵循整键加密与录入页遮罩规则。

- 清单字段说明：
  - `schemaVersion`：清单规范版本。读取入口共用同一校验：版本超界报 `UNSUPPORTED_MANIFEST_SCHEMA`；`execution` 声明非法或旧版与缺省版本携带该字段报 `MANIFEST_INVALID` 并定位字段路径。旧运行时读取第三版清单时拒绝且不导入动作，新运行时继续读取旧清单。
  - `execution`：可选执行策略，取值 `direct`、`prefer` 或 `required`，仅第三版清单可用。包级声明作为包内动作的默认值，动作级声明覆盖包级，有效值依次取动作声明、包声明、`direct`。`direct` 为本地 CLI 前台执行，仍可由已获授权的 HTTP 或 MCP 宿主执行；`prefer` 适用于两条路径下权限、数据来源和业务结果一致的动作，确认没有兼容实例才前台执行；`required` 必须由具备共享执行能力的宿主执行，本机 `ad run` 按策略自动复用或按需启动共享服务（显式 `--shared` 同样可用），任何入口都不能绕过；`prefer` 已登记且存在合格共享实例时复用，确认缺席才前台执行。`ad describe` 展示 `Execution` 行与来源，`--json` 载荷携带 `execution` 与 `executionSource`。`ad validate` 对单次宿主可达 `required` 子动作的 `direct`/`prefer` 起点输出 warning，不改变退出码。一次性宿主在业务代码前以 `CAPABILITY_UNAVAILABLE` 拒绝 `required`（`details.reason` 为 `persistent-host-required`，`capability` 为 `sharedExecution`）；父动作通过 `ctx.actions.invoke` 调用 `required` 子动作时，应把父动作一并声明为 `required`，或为该依赖配置明确的远端绑定。`ad build` 与 `ad export skill --mode node` 在创建产物前拒绝承载 `required` 动作；源码型导出与 `ad pack` 原样保留声明。完整说明见 [shared-execution.md](shared-execution.md)。
  - `session`：可选会话角色，取值 `open`、`use` 或 `close`，仅第三版清单动作项可用，声明时有效 `execution` 必须为 `required`，否则报 `MANIFEST_INVALID`。`use` 与 `close` 的业务 `inputSchema` 不得占用根 `sessionId`（MCP 对外参数），`open` 不接收会话引用。`ad describe` 展示 `Session` 行，导出与 `ad pack` 原样保留。该字段只描述清单角色，不承诺当前宿主具备会话能力；会话仅在持有它的宿主实例内有效。详见 [shared-execution.md](shared-execution.md#会话操作与资源租约)。
  - `actions`：声明 Action 标识符、源码入口、描述与契约。`inputSchema` 与 `outputSchema` 遵循标准 JSON Schema 规范。推荐添加 `examples` 示例数组以增强识别精度。
  - `annotations`：可选协议注解元数据。`"actiondock.cli": { "textField": "<field>" }` 指定普通 CLI 默认同步正文。它将结果的顶层字符串字段输出至 stdout，其余字段输出至 stderr。推荐在 `outputSchema` 中明确声明根对象和必填字符串字段。`ad describe` 展示选择方式。`ad validate` 拦截矛盾并报告警告。`--json` 保留完整结果。显式 `--text-field` 覆盖默认声明。目录型入口当前忽略该注解，保持原有输出规则。
  - `files`：声明需要随包构建与导出的本地源码或目录（如 `src`、`lib` 或辅助模块）。Action 相对路径引用包内公共模块时，必须在此字段声明。未声明的文件在 `ad validate` 与 `ad export skill` 时触发校验并阻断执行。

---

## 自动生成 TypeScript 类型声明

在 `actiondock.json` 中声明输入输出模式后，通过命令行工具编译生成类型声明文件：

```bash
ad generate types
```

- 契约编译产物：命令在 `.actiondock/generated/actions.d.ts` 生成对应 Action 的类型声明。产物包含 `ActionInput<T>` 与 `ActionOutput<T>` 泛型工具类型。
- 已有 CLI 或 HTTP API 可以批量生成原生 Action。准备动作映射、cURL 模板或 OpenAPI 文档后，先预览再导入。详见 [转换指南](action-import.md)。
- 脚手架快速起步：使用 `ad action create <id> -i "name:string, count?:number" -o "message:string"` 生成动作时，脚手架会自动完成模式登记并刷新类型文件。
- 复杂模式深化：命令行 `--input` 与 `--output` 仅支持基础标量类型的扁平简写。若需添加字段描述、枚举约束（`enum`）、嵌套结构（`properties`）或数值区间（`minimum`、`maximum`），直接在 `actiondock.json` 中扩展标准 JSON Schema。随后执行 `ad generate types` 刷新类型。

---

## Action 业务实现标准

Action 业务代码必须通过 `defineAction` 默认导出，直接导入并消费生成类型，实现端到端强类型约束：

```typescript
import { defineAction } from "@actiondock/sdk";
import type { ActionInput, ActionOutput } from "../.actiondock/generated/actions.d.ts";

export type Input = ActionInput<"list-issues">;
export type Output = ActionOutput<"list-issues">;

export default defineAction<Input, Output>(async (input, ctx) => {
  // 配置读取：自动遵循多级优先级解析
  const token = ctx.config.get<string>("GITHUB_TOKEN");

  // 持久化状态：跨生命周期持久化保存（支持秒级过期 TTL）
  const lastSync = await ctx.state.get<string>("last_sync");
  await ctx.state.set("last_sync", new Date().toISOString(), 3600);

  // 结构化日志：强制定向至标准错误流，严禁使用 console.log 污染标准输出
  ctx.log.info(`正在抓取仓库数据: ${input.repo}`);

  // 进度报告：向上层调用者汇报执行百分比
  ctx.progress.report(1, 10, "正在连接服务接口");

  // 响应式取消：检测超时中断与调用方取消信号
  if (ctx.signal.aborted) {
    throw new Error("任务已被调用方中止");
  }

  // 动作级联调用：严格仅接受动作标识符或 ActionRef，严禁传入动作定义对象
  await ctx.actions.invoke("validate-token", {});

  return {
    items: [],
    total: 0,
  };
});
```

---

## 运行时上下文 API 速查

传递给 Action 执行函数的 `ActionContext` 包含以下环境模块：

| 模块名称 | 核心方法签名 | 职责说明 |
| :--- | :--- | :--- |
| `ctx.config` | `get<T>(key: string, defaultValue?: T): T` | 读取配置，遵循 6 级优先级解析。Action 内部始终返回未脱敏的原值。若有模式则在最终生效值上执行校验。 |
| | `has(key: string): boolean` | 校验指定配置项是否存在 |
| `ctx.state` | `get<T>(key: string): Promise<T \| undefined>` | 读取持久化状态数据 |
| | `set<T>(key: string, value: T, ttl?: number): Promise<void>` | 写入状态数据，`ttl` 单位为秒 |
| | `delete(key: string): Promise<boolean>` | 移除指定状态键 |
| | `clear(prefix?: string): Promise<number>` | 清空命名空间或指定前缀下的所有状态 |
| | `keys(prefix?: string): Promise<string[]>` | 列出指定前缀下的所有状态键 |
| | `scope(namespace: string): StateStore` | 派生出隔离命名的子状态保存 |
| `ctx.process` | `run(input: ProcessRunInput, call?: CallOptions): Promise<ProcessRunResult>` | 一次性执行外部命令，超时终止并收集有限输出（详见 [process-execution.md](process-execution.md)） |
| | `start(input: ProcessStartInput, call?: CallOptions): Promise<ProcessStartResult>` | 生成长期受管进程，返回资源元数据与初始游标 |
| | `read(id: string, input: ProcessReadInput, call?: CallOptions): Promise<ReadResult>` | 基于游标读取有界原始输出日志，支持长轮询与断层跳跃 |
| | `write(id: string, input: ProcessWriteInput, call?: CallOptions): Promise<OperationReceipt>` | 向受管进程输入流写入原始字节数据，需持有有效控制令牌 |
| | `stop(id: string, input: ProcessStopInput, call?: CallOptions): Promise<ProcessInfo>` | 终止受管进程并执行跨平台进程树清理 |
| `ctx.actions` | `invoke<I, O>(action: ActionRef \| string, input?: I, options?: ActionInvokeOptions): Promise<O>` | 首参数为字符串或 ActionRef。第三参数可通过 `binding` 选择本地或远端执行目标。 |
| `ctx.log` | `info / warn / error / debug(msg: string, data?: unknown): void` | 结构化诊断日志，CLI 强制定向至标准错误流；经由 MCP 调用时自动按会话 `logging/setLevel` 经 `ctx.mcpReq.log` 实时推送 |
| `ctx.progress` | `report(current: number, total?: number, message?: string): void` | 汇报当前执行进度；经由 MCP 调用且客户端提供 `_meta.progressToken` 时自动实时转发为 `notifications/progress` |
| `ctx.signal` | `signal: AbortSignal` | 协作式中断信号，用于长操作与耗时循环终止 |
| `ctx.runtime`（可选） | `acquireLease({ processId, ttl }): Promise<LeaseView>` | 为本次调用经 `ctx.process.start` 创建的运行态进程取得租约，`leaseId` 作为业务会话标识返回。仅持久宿主装配，缺省时属性不存在 |
| | `renewLease({ leaseId?, ttl }): Promise<LeaseRenewResult>` | 续期有效租约，不突破资源寿命硬上限；省略 `leaseId` 取当前会话 |
| | `releaseLease({ leaseId, graceMs? }): Promise<LeaseReleaseResult>` | 释放租约并清理资源，重复释放只清理一次；`released` 为 `true` 表示资源已真实终止 |
| | `readonly session?: LeaseSession` | `use` 与 `close` 调用续用的只读会话引用（`leaseId`、`processId`、`expiresAt`），`open` 没有该引用 |
| `ctx.run` | `{ id: string; rootId: string; parentId?: string }` | 当前执行任务追踪标识与调用链路快照 |

- 输入解析复用：核心 `resolveInput` 与 `resolveValueInput` 共用解码能力。这供 `run`、配置、状态及独立入口复用，不由各命令复制扁平规则。`set` 保留完整位置值的 JSON 或字符串解码。扁平赋值仅在 `--` 后生效。原始字段绑定保留全部文本，沿用管道大小上限与取消语义。已知模式冲突、赋值解析与路径错误在读取 stdin 或实际写入前以退出码 2 拒绝。
- 状态边界：`ad state set` 共用配置写入的输入方式。保留 `-a`、`-n`、`ns:key` 与 `--ttl` 规则。状态仍为整键替换而非合并。`--stdin-field` 只改变输入渠道，不自动加密或脱敏状态。状态读取可能展示原文。不要将配置原值转存到状态并假定其受保护。

### 状态键编解码辅助函数

`@actiondock/sdk` 公开导出状态键编解码函数，供需要自行拆解或重构状态键的工具代码使用：

- `encodeStateKey(namespace, key)`：将命名空间与键编码为无歧义的复合状态键（`namespace:key` 形态，特殊字符自动转义）。`namespace` 为空时返回裸键。
- `decodeStateKey(fullKey)`：严格解析复合状态键。键含多个未转义冒号存在歧义时抛出携带 `AMBIGUOUS_STATE_KEY` 错误码的 `ActionRuntimeError`。
- `decodeStateKeyLoose(fullKey, onAmbiguous?)`：宽松解析复合状态键。语义与严格版一致，仅在解码失败（多冒号歧义）时不抛错，回退为整串裸键处理（`namespace` 为空、`key` 为原串）。可选 `onAmbiguous` 回调在回退前收到原始键串，供调用方注入告警通道（如 CLI 的 stderr 提示）。包运行时、独立命令与 CLI 状态命令的「失败按裸键处理」回退统一由该函数提供。
- `escapeStateSegment(segment)` 与 `unescapeStateSegment(segment)`：单个键分段的反斜杠与冒号转义、反转义。

---

## 动作级联调用与跨包依赖声明

Action 之间的相互调度必须通过 `ctx.actions.invoke` 执行，严禁通过物理相对路径直接导入其他 Action 源码：

- 当前宿主内的同包 Action 调用：
  - 默认豁免 `uses`。出于说明或构建裁剪需要显式声明时，使用短标识符，如 `"uses": ["validate-token"]`。
  - 源码短标识符调度：`await ctx.actions.invoke("validate-token", {})`。同包名但跨执行目标的调用不适用此豁免。

- 本机注册表包的使用与跨包引用：
  - 资产挂载与全局共享：在源码模式下，外部 Action 包分发至宿主后，在对应包根目录执行 `ad link .`。命令将其登记至本机全局路由表（`~/.actiondock/registry.json`）。当前机器即可全局共享该包。
  - 依赖拓扑并入：启用全局链接扫描的宿主可将有效本地注册包纳入依赖图。正式工程的本地实现依赖应使用 `ad add` 安装并锁定。开发者不以本机注册表代替可重现的依赖声明。远端依赖遵循命名绑定规则。
  - 清单权限显式声明：目标包在全局注册表中可见时，发起调用的 Action 仍须在 `actiondock.json` 中声明权限。未声明即调用时，系统会拦截并抛出 `UNDECLARED_ACTION_DEPENDENCY` 错误。
  - 清单 `uses` 字段的三种授权语法：
    - 完全限定形式（推荐）：`"<package-id>/<action-id>"`，精准授权指定动作（如 `"team4u.deploy-tools/health-check"`）。
    - 包级通配形式：`"<package-id>/*"`，授权目标包下的全部动作（如 `"team4u.deploy-tools/*"`）。
    - 裸包名形式：`"<package-id>"`，等效于授权该包下的全部动作（如 `"team4u.deploy-tools"`）。
  - 源码逻辑调度语法：
    ```typescript
    // 方式一：字符串完全限定标识符（推荐）
    const res = await ctx.actions.invoke("team4u.deploy-tools/health-check", { env: "prod" });

    // 方式二：结构化 ActionRef 对象
    const res = await ctx.actions.invoke({
      packageId: "team4u.deploy-tools",
      actionId: "health-check",
    }, { env: "prod" });
    ```
  - 终端直接调用：任意终端目录下均可直接调用已注册的全局动作：
    ```bash
    ad run team4u.deploy-tools/health-check -- env=prod
    ```

- 正式工程的本地依赖：
  - 在工程根目录执行 `ad add <package>` 安装本地实现并锁定版本。信息写入 `actiondock.lock.json`。此机制同样适用于本地备用实现。
  - 权限声明与源码调度规则与上述跨包语法完全保持一致。

- 调用外部 MCP 虚拟包 (`mcp.<name>`)：
  - 已通过 `ad upstream add` 或 `ad upstream import` 接管的外部 MCP 服务以 `mcp.<name>` 虚拟包形式并入宿主包图。
  - 跨包调用时同样必须在 `actiondock.json` 的 `uses` 中显式声明，例如 `"uses": ["mcp.github/create_issue"]` 或 `"uses": ["mcp.github/*"]`。
  - 源码中使用归一化后的动作标识调度：`await ctx.actions.invoke("mcp.github/create_issue", input)`（外部上游原始工具名如 `createIssue` 由快照注解自动映射）。
  - 执行 `ad doctor` 时会自动扫描工程 `uses` 中指向 `mcp.<name>/*` 的声明，若当前机器缺失对应上游或快照将提示执行 `ad upstream add <name>` 或 `ad upstream sync`。
  - 根调用的 `requestId` 会沿 `InvocationContext` 透明透传至嵌套的 `ctx.actions.invoke("mcp.*")` 子调用（含 Worker 线程跨消息通道场景），供连接器按显式 `Map<requestId, BridgeSession>` 校验 `allowBridge` 白名单，不引入 `AsyncLocalStorage` 隐式状态。
  - 外部上游返回非结构化多模态内容块（图片、音频或嵌入资源）时，落盘至 SQLite 前会对超出体积阈值的二进制块自动裁剪为元数据摘要，而经由 `@actiondock/mcp` 对外暴露（`flat` 与 `gateway` 模式的 `run_action`）时原生还原 MCP `content` 数组。

- 复合包与多包工作区内部引用规范：
  - 工程结构与全局注册：多包套件包含多个子包目录（如 `packages/*`）。每个子包拥有独立的 `actiondock.json`。在聚合根目录执行 `ad link . -r`（或 `ad link .`）可批量将所有子包登记至全局路由表。
  - 复合包同子包内调用：使用短标识符。清单声明 `"uses": ["local-action"]`。源码调度 `await ctx.actions.invoke("local-action", input)`。
  - 复合包跨子包调用：不同子包具有不同的 `id`。跨子包调用属于标准跨包调度。调用方必须在 `uses` 中声明动作限定名或包名通配符。例如 `"uses": ["sub-pkg-b/worker", "sub-pkg-c/*"]`。源码中必须使用完全限定标识符 `await ctx.actions.invoke("sub-pkg-b/worker", input)`。
  - 严禁物理穿越导入：各子包即使处于同一工作区相邻目录，也严禁相对路径直接 `import` 其他子包源码。调用必须通过 `ctx.actions.invoke` 经由运行时分发调度。这确保调用链追踪（`rootId`、`parentId`）与取消信号（`ctx.signal`）完整传递。

- 级联调用红线与边界约束：
  - 显式声明原则：跨包或跨目标调用未声明 `uses` 时，系统拦截并抛出 `UNDECLARED_ACTION_DEPENDENCY`。当前宿主内的同包调用保持豁免。
  - 传递依赖隔离原则：目标包属于间接传递依赖时，系统拦截直接调用。直接依赖包可见的 Playbook 显式委托时除外。
  - 纯粹引用原则：`ctx.actions.invoke` 严格仅接受字符串标识符或 `ActionRef` 对象。严禁传入 Action 定义对象或裸函数。违规抛出 `INVALID_ACTION_REF` 错误。
  - 环路死锁保护：系统内置环路检测与递归配额保护。调用链成环时抛出 `ACTION_CALL_CYCLE`。派生任务超额时抛出 `ACTION_SUBRUN_LIMIT`。

---

## 本地包执行前准备

本地 `ad run` 为主动作与已发现的本地子动作启用执行前准备。目标授权、环路与配额校验通过后，在首次导入业务模块前校验依赖。`uses` 仅用于授权，未调用的包不会单独触发准备。一次安装仍按安装根的 `package.json` 与工作区配置执行。

工程声明了正式 Action 包依赖时，CLI 会在生成宿主前准备工程依赖。执行前准备不会修改已组装的宿主快照。安装过程中出现的新 Action 包不会自动注册。已有 `node_modules` 但缺少必需依赖时抛出 `DEPENDENCIES_NOT_READY`，系统不会自动重建。目标原始路径或真实路径位于 `node_modules` 时，均跳过首装，不进入外部源码目录安装。

SDK、`ad serve`、`ad mcp` 默认不新增执行前首装。编程式宿主需要该能力时，在保证包元数据可读的前提下，显式传入 `prepareLocalPackage`：

```ts
import { createActionDock } from "@actiondock/core";
import { createLocalPackagePreparer } from "@actiondock/core/project";

const allowInstall = process.env.ACTIONDOCK_AUTO_INSTALL !== "false";
const service = await createActionDock({
  projectRoot: process.cwd(),
  allowInstall,
  prepareLocalPackage: createLocalPackagePreparer({ install: allowInstall }),
});
try {
  const result = await service.execution.run("demo/greet", { name: "Alice" });
  console.log(result);
} finally {
  await service.close();
}
```

- `allowInstall` 控制事务恢复安装。准备器的 `install` 控制执行前首装。两者应使用同一个策略值。`install: false` 仍执行就绪校验。
- 根调用指定 `timeoutMs` 时，准备阶段与后续动作执行共享同一预算。准备超时会先取消安装并等待清理完成，再返回 `ACTION_TIMEOUT` 且不启动业务处理函数。准备只消耗部分预算时，动作仅获得剩余预算，不会重新获得完整时限。幂等摘要使用调用者声明的原始时限。同一 `requestId` 的相同请求不会因耗时不同而冲突。修改输入、配置或原始时限仍会报告 `IDEMPOTENCY_CONFLICT`。外部取消与宿主关闭语义不受影响。
- 准备回调接收目标 `identity`、`packageRoot`，以及包含 `signal`、`rootRunId` 的上下文。无物理根目录的运行时与远端目标不会触发回调。
- `createLocalPackagePreparer` 按包实例与快照缓存就绪结果。它按根执行与真实安装目录合并在途任务。共享安装成功后，每个包仍须独立校验自身的依赖。共享失败会传给所有等待者，系统不自动重试或永久缓存失败。
- 一个等待者取消不影响其他等待者。最后一个等待者取消时中止安装，等到底层清理完成才释放工程锁。自定义回调必须响应 `signal` 并等待清理结束。宿主关闭会等待在途准备完成。
- 子包准备失败不会重跑父动作，也不会撤销父动作此前的副作用。`--no-install` 与 `ACTIONDOCK_AUTO_INSTALL=false` 贯穿 CLI 本地调用链，智能体不得绕过禁装策略手动安装。

---

## 动作命名绑定与远端调用

Action 内混合调用本地与远端依赖，或将同一动作分别调用到多个目标时，保持 `uses` 中的逻辑引用不变。在调用方项目 `.actiondock/bindings.json` 中配置命名绑定：

```ts
await ctx.actions.invoke("pricing/quote", input, { binding: "primary" });
await ctx.actions.invoke("pricing/quote", input, { binding: "fallback" });
```

- SDK 的 `ActionInvokeOptions` 仅包含可选 `binding`。可调用形式 `ctx.actions(ref, input, options)` 同样支持。入参不传入 Profile、地址或凭证。
- 不指定绑定仅查找 `default`。未配置则保持本地。指定不存在的绑定直接抛出 `NOT_FOUND`，不自动回退。
- 绑定和 Profile 在执行调用方 Action 的宿主装配时生成快照。`local` 指该宿主，不固定指发起 CLI 的电脑。
- 纯远端依赖不要求安装本地源码。需要本地备用实现时再安装或装载对应包。跨目标调用即使同包名，也必须声明 `uses`。
- 降级由业务显式实现，不能吞掉取消、权限和契约错误。断链后结果可能未知，不能重跑写操作。

完整配置、编程式装配、只读降级示例与边界说明见 [action-bindings.md](action-bindings.md)。

---

## 单宿主 Worker 线程热换代与开发调试

在 `ad serve --reload dev` 或 `ad serve --shared`（默认 `--reload version`）模式下，服务端保持单进程、单 `ActionDockHost` 与单 SQLite 持有者，仅将本地源码包的加载与执行隔离在按包代次划分的 `node:worker_threads` 工作线程中，彻底解决 Node.js ESM 模块缓存不可卸载问题：

- **开发期与分发期双模式触发**：
  - 开发调试时可使用 `ad serve -d <dir> --reload dev`（`-d` 可重复指定单包或工作区目录；仅需 MCP 协议面时可加 `--mcp-only` 关闭 `/api/v2/*`），对 `actiondock.json`、`actions/`、`playbooks/` 与 `package.json` 启用防抖监听（默认 300 毫秒），保存源码即触发目标包热换代，无需递增版本号。需要独立隔离的 STDIO 调试进程时使用 `ad mcp -d .` 或 `ad mcp --standalone`（不带目标参数的 `ad mcp` 默认桥接至 `local-shared`）。
  - 分发运行期使用 `--reload version`（`local-shared` 默认），通过 `ad link <dir> --workspace` 登记源码型 Skill 或普通 Action 包工作区，仅在请求节流巡检（默认不小于 2 秒）检测到版本或清单摘要变动、目录增删或收到 `ad serve reload`（`-P, --package <package-id>` 只重载目标包）时换代，同时监听 `upstreams.json` 与 `upstream-snapshots/` 热更新 `mcp.*`。发布源码技能要提升包版本：仅修改实现文件而不变更清单时摘要不变。待换代期间带新清单摘要的共享请求不会命中旧实现，服务在受理前对目标包做一次串行刷新，仍不匹配时以 `ACTION_PACKAGE_VERSION_CONFLICT` 拒绝。
  - `--shared` 服务按包懒加载：启动、目录查询与 MCP 工具发现只读清单元数据，不导入业务模块；首次获准执行时只加载目标包，并发首次调用同一目标包只初始化一个代次。`ad serve status --json` 的 `pendingPackages` 列出尚未首次加载的包。共享路径要求依赖已就绪，缺依赖时报 `DEPENDENCIES_NOT_READY`，不安装依赖、不修改源码目录。
  - 编程式挂载 HTTP MCP 统一使用 `@actiondock/core/server` 的 `startActionDockServer`（可配置 `mcpOnly: true`）配合 `@actiondock/mcp` 导出的 `createDualEraMcpHttpHandler`，单实例在根路径及 `/views/<view>` 下同时提供 `/mcp`、`/mcp/flat` 与 `/mcp/gateway` 并共享同一 `InMemoryServerEventBus`。
- **单包零阻塞换代与故障隔离**：
  - 换代仅影响发生变化的包，监听端口、MCP 会话、外部 MCP 长连接池与其余健康包均不中断；新请求路由至新代次 `Worker`，旧代次 `Worker` 在排空在途慢任务后调用 `worker.terminate()` 释放 V8 与 ESM 内存，同时向 MCP 客户端推送工具、资源与提示词变更通知。
  - 若某包在更新时出现 `actiondock.json` 损坏或语法错误，新代次预检失败后自动保留旧健康代次继续服务；同一包连续 `Worker` 崩溃达到阈值（默认 3 次）后进入熔断态并暴露明确诊断。
- **Worker 线程编写约束**：
  - Node.js 在 `Worker` 内天然禁止 `process.chdir()`，Action 业务代码读写文件或调用 `ctx.process` 时必须使用显式路径与 `cwd`，不得依赖修改全局工作目录。
  - Action 代码误调 `process.exit()` 仅会终止该包的 `Worker` 线程而不会击垮主宿主，但应始终通过抛出结构化错误结束异常流程。
  - `ctx.config` 在派发时由主线程传入只读内存快照（保持同步语义且 Worker 内零 SQLite 打开）；`ctx.state`、`ctx.actions.invoke`、`ctx.process`、`ctx.log`、`ctx.progress` 与 `ctx.signal` 均经单通道 `MessagePort` 自动桥接至主宿主；`ctx.runtime` 同样经 RPC 桥接，Worker 内只拿到冻结的只读 `session` 与三个租约方法，跨线程只传可序列化的标识与期限，自报归属或会话即 `INVALID_ARGUMENT`。内存注入的编程式测试包（`options.actions`）继续在当前线程原地执行。

---

## 受管进程与系统命令治理

Action 调用系统命令或与外部进程交互时，严禁使用 Node.js 原生 `node:child_process`。必须使用 `ctx.process` 统一接口。核心规则如下（详见 [process-execution.md](process-execution.md)）：

- 一次性执行 `run`：适用于短时有界命令。系统自动收集输出并提供超时阻断与缓冲区截断保护。配合 SDK 导出的 `decodeText` 安全解码。
- 长期交互进程 `start`：对于交互式会话（如 REPL 或终端交互），通过 `start` 启动后调用 `write` 提交指令。输出通过游标 `read` 长轮询获取。配合 `createStreamDecoder` 增量多字节解码避免跨分块乱码。
- 确定性测试红线：单元测试中严禁唤起操作系统真实子进程。必须使用 `@actiondock/testing` 提供的 `FakeProcessDriver` 执行确定性全流程模拟。

---

## Playbook 任务规程编写规范

Playbook 用于将分散的原子 Action 编排为针对业务场景的标准作业流程。规程模板通过 `ad playbook create <id>` 生成，包含清单声明与 Markdown 文件两部分：

```markdown
# 业务部署流水线标准规程

本文档规范生产环境服务部署的标准操作步骤。

## 前置环境校验
调用健康校验动作确认集群可用性：
- 目标 Action：`team4u.deploy-tools/health-check`

## 执行构建部署
执行打包产物发布：
- 目标 Action：`team4u.deploy-tools/release`

## 验证与回滚预案
校验应用健康状态并在错误时自动回滚。
```

规程引用的 Action 标识符必须在 `actiondock.json` 的 `playbooks.<id>.actions` 中完整登记。执行 `ad playbook validate` 确保引用真实存在。

---

## 单元测试与沙箱验证规范

ActionDock 提供了纯内存测试沙箱 `createTestRuntime`。测试执行无需真实网络或外部数据库。针对下游动作依赖与多目标命名绑定，通过 `runtime.actions`（`MockActionInvoker` 实例）进行细粒度模拟、错误注入与调用断言。完整指南参见 [testing.md](testing.md)。

- 内存状态与配置驱动执行：

```typescript
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTestRuntime } from "@actiondock/testing";
import listIssuesAction from "../actions/list-issues.ts";

describe("team4u.github-tools/list-issues", () => {
  it("使用模拟配置与内存状态执行成功", async () => {
    const runtime = createTestRuntime({
      config: { GITHUB_TOKEN: "mock-token-value" },
      state: { last_sync: "2026-01-01T00:00:00Z" },
    });

    const result = await runtime.run(listIssuesAction, {
      repo: "team4u/actiondock",
    });

    assert.equal(result.total, 0);
  });
});
```

- 下游动作多目标绑定与显式降级模拟：

```typescript
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ActionDockError } from "@actiondock/core";
import { createTestRuntime } from "@actiondock/testing";
import { defineAction } from "@actiondock/sdk";

const orderAction = defineAction({
  uses: ["pricing/quote"],
  run: async (input: { sku: string }, ctx) => {
    try {
      return await ctx.actions.invoke(
        "pricing/quote",
        { sku: input.sku },
        { binding: "primary" }
      );
    } catch (error: any) {
      if (
        ctx.signal.aborted ||
        !["SERVICE_RESULT_UNKNOWN", "NETWORK_ERROR"].includes(error?.code)
      ) {
        throw error;
      }
      return await ctx.actions.invoke(
        "pricing/quote",
        { sku: input.sku },
        { binding: "fallback" }
      );
    }
  },
});

describe("多目标绑定降级模拟", () => {
  it("主服务异常时降级至本地备用报价并验证调用历史", async () => {
    const runtime = createTestRuntime({ packageId: "order-pkg" });

    // 主服务注入指定可用性故障
    runtime.actions.register(
      "pricing/quote",
      () => {
        throw new ActionDockError(
          "SERVICE_RESULT_UNKNOWN",
          "Primary pricing cluster unavailable"
        );
      },
      { binding: "primary" }
    );

    // 备用服务返回静态结果
    runtime.actions.register(
      "pricing/quote",
      { price: 88, currency: "CNY" },
      { binding: "fallback" }
    );

    const result = await runtime.run(orderAction, { sku: "SKU-99" });
    assert.deepStrictEqual(result, { price: 88, currency: "CNY" });

    // 断言调用历史与参数快照
    const calls = runtime.actions.calls;
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(calls[0].binding, "primary");
    assert.strictEqual(calls[1].binding, "fallback");
  });
});
```

- 受管子进程事件驱动模拟：针对涉及系统命令与子进程调用的 Action，严禁唤起真实进程。必须使用 `FakeProcessDriver` 进行确定性事件模拟：

```typescript
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTestRuntime, FakeProcessDriver } from "@actiondock/testing";
import gitStatusAction from "../actions/git-status.ts";

describe("受管进程执行测试", () => {
  it("使用 FakeProcessDriver 模拟进程输出与退出", async () => {
    const fakeDriver = new FakeProcessDriver();

    fakeDriver.onSpawn = (handle) => {
      handle.emitOutput("stdout", "## main...origin/main\n");
      handle.emitExit({ code: 0, signal: null });
      handle.emitOutputClosed("natural");
    };

    const runtime = createTestRuntime({
      platform: {
        processDriver: fakeDriver,
      } as any,
    });

    const result = await runtime.run(gitStatusAction, {
      workingDirectory: "/workspace",
    });

    assert.equal(result.branch, "main...origin/main");
    assert.equal(fakeDriver.spawnCalls.length, 1);
  });
});
```

- 外部 MCP 上游确定性模拟：`@actiondock/testing` 额外导出纯内存替身 `FakeUpstreamMcpConnector`，用于在单元测试与集成测试中确定性模拟外部 MCP 工具列表、执行结果、进度与日志推送、业务错误（`UPSTREAM_TOOL_ERROR`）、建连失败（`UPSTREAM_UNAVAILABLE`）、在途断链（`SERVICE_RESULT_UNKNOWN`）以及反向请求桥接校验，无需依赖真实网络或外部子进程。
