import type { SchemaDateRangeWidget, SchemaTemporalFormat } from "./config-temporal";

/**
 * 配置项的值类型枚举。用于自动类型推断与环境变量自动转换。
 */
export type ConfigValueType = "string" | "number" | "boolean" | "object" | "array";

/**
 * 配置值受限模式定义契约。
 * 仅允许受支持的纯受限关键字集合，禁止动态计算或高级条件指令。
 */
export interface ConfigFormPresentation {
  widget?: "timezone" | "duration" | "directory" | "file" | "workspace" | SchemaDateRangeWidget;
  unit?: "ms" | "s" | "min" | "h";
}

export interface ConfigValueSchema {
  title?: string;
  description?: string;
  format?: SchemaTemporalFormat;
  "x-actiondock"?: ConfigFormPresentation;
  /** 节点数据类型 */
  type?: "object" | "array" | "string" | "integer" | "number" | "boolean";
  /** 对象属性字段子模式映射 */
  properties?: Record<string, ConfigValueSchema>;
  /** 必填属性字段列表 */
  required?: string[];
  /** 额外属性放行策略（布尔开关或子模式） */
  additionalProperties?: boolean | ConfigValueSchema;
  /** 数组元素子模式 */
  items?: ConfigValueSchema;
  /** 枚举有效值列表 */
  enum?: unknown[];
  /** 字符串最小字符长度 */
  minLength?: number;
  /** 字符串最大字符长度 */
  maxLength?: number;
  /** 数值最小值约束 */
  minimum?: number;
  /** 数值最大值约束 */
  maximum?: number;
  /** 是否为敏感字段（仅可在模式节点中扩展指定） */
  secret?: boolean;
}

/**
 * 在 actiondock.json 中声明的单项配置定义。
 */
export interface ConfigItemDefinition {
  /** 配置项的功能描述，展示在 CLI 配置提示与帮助文档中 */
  description?: string;
  /** 默认回退值。若未配置任何自定义值或环境变量，将使用此默认值 */
  default?: unknown;
  /** 是否为敏感信息（如 API Key, Password）。若为 true，在日志与 CLI 输出中默认脱敏 */
  secret?: boolean;
  /** 期望的目标数据类型，从 process.env 读取字符串时将自动尝试强转为此类型 */
  type?: ConfigValueType;
  /** 显式绑定的外部环境变量名（支持单个或优先级数组） */
  env?: string | string[];
  /** 是否为必填项 */
  required?: boolean;
  /** 是否允许单次调用覆盖 */
  allowInvocationOverride?: boolean;
  /** 配置值验证与字段级脱敏所绑定的受限模式定义 */
  schema?: ConfigValueSchema;
}

/**
 * Action 执行策略枚举（第三版清单起可用）。
 *
 * - direct：本地命令默认前台执行；
 * - prefer：优先复用已在线的兼容共享实例，确认缺席才前台执行；
 * - required：必须由具备共享执行能力的宿主承载，任何入口都不得改投本地。
 */
export type ActionExecutionPolicy = "direct" | "prefer" | "required";

/**
 * 有效执行策略的来源：动作声明、包声明或缺省值。
 */
export type ActionExecutionPolicySource = "action" | "package" | "default";

/**
 * 求值后的有效执行策略及其来源。
 */
export interface EffectiveExecutionPolicy {
  /** 有效执行策略 */
  execution: ActionExecutionPolicy;
  /** 有效策略的来源 */
  source: ActionExecutionPolicySource;
}

/**
 * 会话入口角色（第三版清单动作项可选声明，仅允许有效 execution 为 required 的动作）：
 *
 * - open：创建会话资源，业务数据返回 sessionId；
 * - use：续用既有会话，经 --session 或 MCP 独立参数接收 sessionId；
 * - close：关闭会话并释放资源，经 --session 或 MCP 独立参数接收 sessionId。
 */
export type ActionSessionRole = "open" | "use" | "close";

/**
 * 单个 Action 在 actiondock.json 清单中的声明项。
 */
export interface ActionManifestEntry {
  /** Action 入口文件相对路径（如 "actions/greet.ts"） */
  entry: string;
  /** Action 功能描述 */
  description?: string;
  /** 动作级执行策略声明，覆盖包级 execution（仅 schemaVersion 3 可用） */
  execution?: ActionExecutionPolicy;
  /** 会话入口角色声明（仅 schemaVersion 3 可用，且有效 execution 必须为 required） */
  session?: ActionSessionRole;
  /** 输入参数模式规范 */
  inputSchema?: Record<string, unknown> | boolean;
  /** 输出结果模式规范 */
  outputSchema?: Record<string, unknown> | boolean;
  /** 静态依赖的 Action 列表 */
  uses?: string[];
  /** 标签列表 */
  tags?: string[];
  /** 协议注解元数据 */
  annotations?: Record<string, unknown>;
}

/**
 * 单个 Playbook 在 actiondock.json 清单中的声明项。
 */
export interface PlaybookManifestEntry {
  /** Playbook Markdown 入口文件相对路径（如 "playbooks/greet-user.md"） */
  entry: string;
  /** Playbook 展示名称，缺省回落文件名派生 */
  name?: string;
  /** Playbook 任务描述 */
  description?: string;
  /** 该 Playbook 所依赖/调用的 Action ID 列表 */
  actions?: string[];
}

/**
 * ActionDock 声明式元数据清单契约（actiondock.json 为唯一事实源）。
 */
export interface ActionDockManifest {
  /** JSON Schema 声明 URL */
  $schema?: string;
  /** 清单规范版本号（默认 2；第三版起支持 execution 声明） */
  schemaVersion?: number;
  /** 项目全局唯一逻辑 ID（例如 "team4u.github-tools"） */
  id: string;
  /** 项目展示名称（例如 "GitHub Tools"） */
  name?: string;
  /** 项目版本号（如 "1.0.0"） */
  version?: string;
  /** 项目描述信息 */
  description?: string;
  /** 包级默认执行策略，作为包内动作的缺省值（仅 schemaVersion 3 可用） */
  execution?: ActionExecutionPolicy;
  /** 声明的项目依赖配置项清单 */
  config?: Record<string, ConfigItemDefinition>;
  /** 声明的 Actions 集合（唯一事实源） */
  actions?: Record<string, ActionManifestEntry>;
  /** 声明的 Playbooks 集合（唯一事实源） */
  playbooks?: Record<string, PlaybookManifestEntry>;
  /** 跨包外部依赖映射（逻辑包 ID 到 npm 包名） */
  dependencies?: Record<string, string>;
  /** 框架导出与分发边界文件列表 */
  files?: string[];
  /** 静态资产列表 */
  assets?: string[];
  /** Action 源码存放目录（向后兼容过渡配置） */
  actionsDir?: string;
  /** Playbook 规程文档存放目录（向后兼容过渡配置） */
  playbooksDir?: string;
  /** 服务端高级配置（如虚拟投影视图 views 等） */
  server?: {
    views?: import("../server/types").ServerOptions["views"];
    [key: string]: unknown;
  };
}

/**
 * ActionDock 项目根配置文件契约（等同于 ActionDockManifest，actiondock.json 为单一事实源）。
 */
export type ProjectConfig = ActionDockManifest;

/**
 * 解析后的完整 Playbook 定义对象。
 */
export interface PlaybookDefinition {
  /** Playbook 唯一标识符（例如 "review-pr"） */
  id: string;
  /** Playbook 显示名称 */
  name?: string;
  /** Playbook 任务描述 */
  description?: string;
  /** 该 Playbook 所依赖/调用的 Action ID 列表 */
  actions: string[];
  /** Markdown 正文内容（纯 Markdown 规程内容） */
  content: string;
  /** Playbook 源文件的绝对物理路径 */
  filePath: string;
}

