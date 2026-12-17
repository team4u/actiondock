import type { ActionDefinition } from "@actiondock/sdk";
import type { ConfigItemDefinition } from "@actiondock/core/project";
import type { InvocationControl } from "@actiondock/core/server";
import {
  ExitCode as CoreExitCode,
} from "@actiondock/core/server";

export type { InvocationControl };

/**
 * 统一退出码定义（事实源位于 core 包 StandaloneDispatcher，此处仅 re-export 维持既有导入路径兼容）。
 * - SUCCESS: 执行成功（0）
 * - FAILURE: 业务或框架执行失败（1）
 * - INVALID_ARGUMENT: 命令行参数或选项错误（2）
 * - SIGINT: 进程接收中断信号退出（130）
 */
export const ExitCode = CoreExitCode;

export type ExitCodeValue = (typeof ExitCode)[keyof typeof ExitCode];

/**
 * 标准执行与数据信封接口。
 */
export interface Envelope<T = unknown> {
  ok: boolean;
  data?: T;
  error?: {
    code: string;
    message: string;
    details?: unknown;
  };
  hint?: string;
  meta?: Record<string, unknown>;
}

/**
 * 独立二进制运行模式声明。
 */
export interface StandaloneOptions {
  /** 所属 Package ID */
  packageId: string;
  /** 版本号 */
  version: string;
  /** 描述信息 */
  description?: string;
  /** 声明的配置依赖字典 */
  configDefs?: Record<string, ConfigItemDefinition>;
  /** 内置动作定义映射或数组 */
  actions:
    | Map<string, ActionDefinition>
    | Array<{ id: string; action: ActionDefinition } | (ActionDefinition & { id: string })>
    | Record<string, ActionDefinition>;
  /** 自定义数据目录 */
  dataDir?: string;
  /** 自定义 ActionDock 用户家目录 */
  customHome?: string;
  /** 自定义标准输出写入函数 */
  stdout?: (msg: string) => void;
  /** 自定义标准错误写入函数 */
  stderr?: (msg: string) => void;
  /** 是否采用纯内存运行模式 */
  inMemory?: boolean;
}

/**
 * CLI 上下文环境。
 */
export interface CliContext {
  /** 独立运行模式配置 */
  standalone?: StandaloneOptions;
  /** 自定义数据目录 */
  dataDir?: string;
  /** 自定义 ActionDock 用户家目录（用于测试隔离与多租户环境） */
  customHome?: string;
  /** 自定义标准输出写入函数 */
  stdout?: (msg: string) => void;
  /** 自定义标准错误写入函数 */
  stderr?: (msg: string) => void;
  /** 自定义标准输入流 */
  stdin?: NodeJS.ReadableStream;
  /** 自定义交互式输入提示函数（用于测试或外部调用重定向） */
  promptInput?: (promptText: string, options?: { secret?: boolean; mask?: string }) => Promise<string>;
  /** 可选的中断与取消控制契约 */
  control?: InvocationControl;
  /** 进程入口的命令参数，供常驻服务在内存中准备重启。 */
  processArgs?: readonly string[];
  /** 退出码收集器（避免污染全局 process.exitCode） */
  exitCode?: number;
}

/**
 * 工程自省详情信息结构。
 */
export interface ProjectDetailInfo {
  id: string;
  name: string;
  version: string;
  description?: string;
  projectRoot: string;
  actionsDir: string;
  playbooksDir: string;
  actionsCount: number;
  playbooksCount: number;
  actions: string[];
  playbooks: string[];
  configDeclared: string[];
  configDef?: Record<string, ConfigItemDefinition>;
  actionsMap?: Map<string, { id?: string; description?: string }>;
  playbooksMap?: Map<string, any>;
}

/**
 * 机器视图工程配置声明条目。
 */
export interface ProjectDetailConfigItem {
  description?: string;
  default?: unknown;
  secret: boolean;
}

/**
 * 机器视图规程条目。
 */
export interface ProjectDetailPlaybookItem {
  id: string;
  description?: string;
}

/**
 * 机器视图动作条目。
 */
export interface ProjectDetailActionItem {
  id: string;
  description?: string;
}

/**
 * 机器模式工程详情输出结构。
 */
export interface ProjectDetailJson {
  id: string;
  name: string;
  version: string;
  description?: string;
  root: string;
  config: Record<string, ProjectDetailConfigItem>;
  playbooks: ProjectDetailPlaybookItem[];
  actions: ProjectDetailActionItem[];
  hints?: string[];
}

/**
 * 聚合 Package 信息结构。
 */
export interface AggregatedPackage {
  id: string;
  name: string;
  version: string;
  description?: string;
  path: string;
  actionsCount: number;
  playbooksCount: number;
  actions: string[];
  playbooks: string[];
  configDeclared: string[];
}

/**
 * 环境变量满足率检测项。
 */
export interface EnvCheckItem {
  key: string;
  required: boolean;
  satisfied: boolean;
  matchedEnv: string | null;
  hasDefault: boolean;
  secret: boolean;
}
