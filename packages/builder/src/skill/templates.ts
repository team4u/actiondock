import { basename } from "node:path";
import type { ActionSpec, ProjectConfig } from "@actiondock/core";
import type { ActionExecutionPolicy, ActionSessionRole, PlaybookDefinition } from "@actiondock/core/project";
import type {
  CompositeCustomSlot,
  CompositeCustomSection,
} from "./custom-parser";

export type SkillActionItem = (
  | ActionSpec
  | { id: string; description?: string; inputSchema?: any; outputSchema?: any; annotations?: any }
) & {
  execution?: ActionExecutionPolicy;
  /** 目录投影的会话角色（ActionSpec）或规划闭包保留的清单声明（ActionDependency.declaredSession） */
  session?: ActionSessionRole;
  declaredSession?: ActionSessionRole;
};

export type SkillPlaybookItem =
  | PlaybookDefinition
  | { id: string; filePath: string; name?: string; description?: string; actions?: string[] };

function getCleanSkillMetadata(config: ProjectConfig, descriptionOverride?: string) {
  const cleanName = config.id.replace(/[^a-zA-Z0-9-_]/g, "-").toLowerCase();
  const desc = descriptionOverride || config.description || `AI Agent skill for ${config.name} (${config.id})`;
  return { cleanName, desc };
}

/**
 * 选中动作的执行策略汇总：只有出现 prefer 或 required 时才生成执行指引。
 */
export interface ExecutionPolicySummary {
  /** 是否包含有效策略为 prefer 的动作 */
  prefer: boolean;
  /** 是否包含有效策略为 required 的动作 */
  required: boolean;
  /** 是否包含会话动作 */
  hasSessionActions?: boolean;
}

/** 读取动作的会话角色：目录投影字段优先，其次规划闭包保留的清单声明。 */
function readSessionRole(
  action: { session?: ActionSessionRole; declaredSession?: ActionSessionRole }
): ActionSessionRole | undefined {
  return action.session ?? action.declaredSession;
}

/**
 * 汇总一组动作的执行策略（按最终选中的动作计算，裁剪后不保留被裁掉动作的指引）。
 * 同时汇总会话角色，供运行参考追加恢复边界。
 */
export function summarizeExecutionPolicies(
  actions: ReadonlyArray<{ execution?: ActionExecutionPolicy; session?: ActionSessionRole; declaredSession?: ActionSessionRole }>
): ExecutionPolicySummary {
  return {
    prefer: actions.some((a) => a.execution === "prefer"),
    required: actions.some((a) => a.execution === "required"),
    ...(actions.some(readSessionRole) ? { hasSessionActions: true } : {}),
  };
}

function hasExecutionGuidance(summary: ExecutionPolicySummary): boolean {
  return summary.prefer || summary.required;
}

/**
 * 渲染主说明中的「执行要求」：按最终选中动作出现的策略生成，仅描述当前已交付的共享执行能力。
 * singleExecution 为单次执行交付（Node 目录型），其闭包不会包含 required 动作。
 */
function renderExecutionRequirementSection(
  summary: ExecutionPolicySummary,
  options: { packageId: string; singleExecution: boolean }
): string {
  if (!hasExecutionGuidance(summary)) {
    return "";
  }
  if (options.singleExecution) {
    return `## 执行要求

本目录为单次执行入口：\`prefer\` 动作在当前进程内直接执行，不复用共享服务，业务结果一致。需要复用共享服务或异步提交时，先按运行参考链接本目录，再通过 \`ad run <action-id>\` 调用（已登记且存在合格共享实例时复用，需要异步提交时追加 \`--shared\`）。`;
  }
  const lines: string[] = [];
  if (summary.required) {
    lines.push(
      `- \`required\` 动作必须由具备共享执行能力的宿主执行：先完成上述注册链接与依赖准备，并确认运行环境的 \`ad\` 支持第三版清单与共享执行。\`ad run <action-id>\` 调用时按策略自动复用或按需启动本机共享服务（显式 \`--shared\` 同样可用），未注册时按提示执行 \`ad link\`，不要把当前目录自动登记；指定自定义数据目录时在启动前拒绝。可直接追加 \`--async --request-id <id>\` 异步提交，再用 \`ad runs watch --shared --request-id <id>\` 跟踪，\`ad runs cancel <runId> --shared\` 取消。`
    );
  }
  if (summary.prefer) {
    lines.push(
      "- \`prefer\` 动作正常调用即可：已登记且存在合格共享实例时复用，确认缺席时在前台执行且不启动服务，未登记时同样前台执行；实例状态不明或拒绝访问时明确报错而不改投本地。需要异步提交时显式追加 \`--shared\`。"
    );
  }
  lines.push(
    "- 上述动作不要求在每次调用前运行 \`ps\`、\`doctor\` 或 \`restart\`；禁止为清理本次任务而停止共享实例。"
  );
  return `## 执行要求\n\n本技能包含声明了执行策略的动作，\`ad describe ${options.packageId}/<action-id> --json\` 的 \`execution\` 与 \`executionSource\` 给出有效策略与来源：\n\n${lines.join("\n")}`;
}

function renderSessionSection(entries: ReadonlyArray<{ ref: string; role: ActionSessionRole }>): string {
  if (entries.length === 0) return "";

  const commands = entries.map(({ ref, role }) => {
    if (role === "open") {
      return `- 创建会话（\`open\`）使用 \`ad run ${ref} --json\`。从成功结果中保存 \`data.sessionId\` 及动作返回的续用参数。`;
    }
    const command = `ad run ${ref} --session "$SESSION_ID"`;
    return role === "close"
      ? `- 关闭会话（\`close\`）使用 \`${command}\`。按动作结果确认资源已经释放。`
      : `- 续用会话（\`use\`）使用 \`${command}\`，按动作契约传入业务参数。`;
  });
  return `## 会话操作

按规程使用同一包的配套动作。先用 \`ad describe\` 查看参数契约。将创建动作返回的会话引用保存到 \`SESSION_ID\`，并始终在原宿主使用创建时的视图与凭据。

${commands.join("\n")}

\`--session\` 只连接持有会话的在线实例，不冷启动、不对齐。实例重启、会话到期或资源故障后，先核实上次操作结果，再创建会话。禁止自动重放提交类操作或将后续操作自动转发到新会话。任务结束时释放自己创建的会话，由宿主管理共享实例的空闲退出与升级。`;
}

function sessionRunOption(role?: ActionSessionRole): string {
  return role === "use" || role === "close" ? ' --session "$SESSION_ID"' : "";
}

/** 执行策略标注行：仅非缺省策略需要提示，direct 不额外标注 */
function renderExecutionAnnotation(execution: ActionExecutionPolicy | undefined): string | undefined {
  if (execution === "required") {
    return "执行要求: 必须由具备共享执行能力的宿主执行（required）";
  }
  if (execution === "prefer") {
    return "执行策略: 优先复用兼容的共享实例，确认缺席才前台执行（prefer）";
  }
  return undefined;
}

/** 会话角色标注行：描述清单声明的角色与对应的调用方式 */
function renderSessionAnnotation(role: ActionSessionRole | undefined): string | undefined {
  if (role === "open") {
    return "会话角色: 创建会话（open），调用时不要传会话引用，从结果保存会话标识";
  }
  if (role === "use") {
    return "会话角色: 续用已有会话（use），须以 --session 传入 open 返回的会话标识";
  }
  if (role === "close") {
    return "会话角色: 关闭已有会话（close），须以 --session 传入会话标识";
  }
  return undefined;
}

/**
 * 动作摘要列表渲染：只承载能力路由信息（标识、原始业务描述、只读或破坏性标注），
 * 不展开完整输入输出 Schema；完整契约由 describe 命令按需调阅。
 */
function renderActionListMarkdown(
  actions: SkillActionItem[],
  options: { packageId?: string } = {}
): string {
  return actions
    .map((a) => {
      const aDesc = a.description ? ` - ${a.description}` : "";
      const idLabel = options.packageId
        ? `\`${options.packageId}/${a.id}\` (或 \`${a.id}\`)`
        : `\`${a.id}\``;

      const lines: string[] = [`- ${idLabel}${aDesc}`];

      // 标注元数据解析（安全标注不得从主说明移走）
      if (a.annotations && typeof a.annotations === "object") {
        const annoList: string[] = [];
        if ((a.annotations as any).readOnly === true) {
          annoList.push("只读操作");
        }
        if ((a.annotations as any).destructive === true) {
          annoList.push("破坏性操作（执行前须向用户确认）");
        }
        if (annoList.length > 0) {
          lines.push(`  - 属性标注: ${annoList.join(", ")}`);
        }
      }

      // 执行策略标注
      const executionNote = renderExecutionAnnotation(a.execution);
      if (executionNote) {
        lines.push(`  - ${executionNote}`);
      }
      const sessionNote = renderSessionAnnotation(readSessionRole(a));
      if (sessionNote) {
        lines.push(`  - ${sessionNote}`);
      }

      return lines.join("\n");
    })
    .join("\n\n");
}

function renderPlaybookSectionMarkdown(
  playbooks: SkillPlaybookItem[],
  playbooksDir = "playbooks"
): string {
  if (playbooks.length === 0) return "";
  const normalizedDir = playbooksDir.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  const list = playbooks
    .map((p) => {
      const rel = `./${normalizedDir}/${basename(p.filePath)}`;
      return `- **${p.id}** (\`${rel}\`): ${p.description || "业务操作指南"}`;
    })
    .join("\n");
  return `
## 业务操作规程

> [!IMPORTANT]
> **规程优先准则**：当处理复合业务任务时，智能体必须优先检查是否存在匹配场景的 Playbook。若存在规程，必须优先查阅并严格遵循规程界定的步骤时序与校验逻辑推进，严禁无序拼凑调用底层 Action。

Playbook SOPs 为复杂业务任务提供逐步指导规程。详细规程请查阅对应文档：

${list}
`;
}

/**
 * 渲染「执行 Action」调用指引正文：三处生成器共用同一决策原则，
 * 承载输入模式选择（扁平赋值与 --input-file）与输出模式选择（默认原始输出与按需 --json）。
 */
function renderInvocationGuidance(describeCmd: string, runCmd: string): string {
  return `推荐在执行前调用 describe 命令调阅确切参数契约：

\`\`\`bash
# 调阅参数契约与建议赋值样例
${describeCmd}

# 调用语法格式（其中 ASSIGNMENT 根据 describe 查阅的参数契约提供）
${runCmd} -- ASSIGNMENT...

# 管道原始文本绑定（FIELD 为 describe 查阅的字符串字段名）
printf '整段原始文本' | ${runCmd} --stdin-field FIELD
\`\`\`

输入模式选择（原有三种输入方式严格互斥，仅选其一；\`--stdin-field\` 原始文本绑定可与扁平赋值组合）：

- 扁平赋值为默认首选：参数项少且结构简单时，直接以 \`-- key="value" count:=10\` 形式内联传递。
- 文件输入用于复杂参数：当参数含深层嵌套结构、大段文本或内容易被终端引号转义破坏时，将完整 JSON 写入文件并通过 \`--input-file input.json\` 传递。
- 管道原始文本绑定：当只需向单个字符串字段（如 text、content、csv、diff）传入整段原始文本时，使用 \`--stdin-field <field>\` 绑定 stdin 正文，正文保持原样不解析类型，可与扁平赋值补充其他字段。

输出模式选择（避免浪费上下文 token）：

- 默认不加 \`--json\`：stdout 直接输出业务返回正文，保留原生格式与真实换行，绝大多数调用直接阅读正文即可推进后续步骤。
- 仅在需要结构化提取时才追加 \`--json\`：如需按 \`error.code\` 判定自愈策略、以 \`runId\` 关联追踪或程序化消费完整字段时，才使用 JSON 信封输出（格式见下节）。`;
}

/**
 * JSON 信封段落变体：source 与 composite 使用「信封」表述，standalone 使用「结果」表述。
 */
type JsonEnvelopeWording = "envelope" | "result";

/**
 * 渲染「结构化响应解析」小节：三处生成器共用同一 JSON 信封代码块，
 * 仅首行名词与 stdout/stderr 描述行随变体分化。
 */
function renderJsonEnvelopeSection(wording: JsonEnvelopeWording, options?: { withDescriptions?: boolean }): string {
  const noun = wording === "envelope" ? "信封" : "结果";
  const stdoutLine =
    wording === "envelope"
      ? "- `stdout`：标准 JSON 信封结果。当 `ok` 为 `true` 时，从 `data` 提取业务返回值推进后续步骤；当 `ok` 为 `false` 时，从 `error` 提取错误码与信息以判定自愈策略或上报。"
      : "- `stdout`：标准 JSON 结果信封。当 `ok` 为 `true` 时，从 `data` 提取业务数据；当 `ok` 为 `false` 时，从 `error` 读取错误原因以处理异常。";
  const stderrTail = wording === "envelope" ? "跟踪" : "";
  const descriptionBlock =
    options?.withDescriptions === false
      ? ""
      : `\n\n${stdoutLine}\n- \`stderr\`：执行日志与诊断${stderrTail}信息。`;
  return `### 结构化响应解析（--json 模式）

仅当调用时显式追加 \`--json\` 选项，\`stdout\` 才输出标准 JSON ${noun}；默认不加该选项时直接输出业务正文：

\`\`\`json
// 执行成功响应 (ok 为 true)
{
  "ok": true,
  "runId": "01J...",
  "data": { ... }
}

// 执行失败响应 (ok 为 false)
{
  "ok": false,
  "runId": "01J...",
  "error": {
    "code": "ACTION_EXECUTION_FAILED",
    "message": "错误详细描述信息"
  }
}
\`\`\`${descriptionBlock}`;
}

/**
 * 渲染完整「运行时环境参考」正文：写入导出目录 references/actiondock-runtime.md，
 * 由主说明按需链接调阅，不在每个技能正文重复展开整套安装与框架管理教程。
 */
export function renderRuntimeReferenceContent(options: {
  /** 依赖安装步骤标题：source 为安装技能源码依赖，composite 为安装复合技能聚合依赖 */
  dependencyStepLabel: string;
  /** 重新链接步骤标题 */
  relinkStepLabel: string;
  /** 是否在重新链接步骤末尾附加复合链接语义说明 */
  compositeLinkNote?: boolean;
  /** 调用方式说明：源码型与 Node 目录型分化（如是否需要全局 ad） */
  invocationStyle: "global-ad" | "node-entry";
  /** Node 目录型的入口相对路径（invocationStyle 为 node-entry 时使用） */
  entryRelPath?: string;
  /** 选中动作的执行策略汇总；出现 prefer 或 required 时追加共享执行排查段落 */
  executionPolicies?: ExecutionPolicySummary;
}): string {
  const relinkNote = options.compositeLinkNote
    ? `\`ad link\` 会自动识别并注册工作区下的所有子包，使其中的 Action 随时可以通过完全限定标识调用。`
    : "";
  const invocationSection =
    options.invocationStyle === "node-entry"
      ? `本技能为 Node 目录型交付，可直接使用自身入口执行，不要求全局安装 \`ad\` 命令行工具：

\`\`\`bash
${options.entryRelPath || "node ./entry.mjs"} list
${options.entryRelPath || "node ./entry.mjs"} describe <action-id>
${options.entryRelPath || "node ./entry.mjs"} run <action-id> -- ASSIGNMENT...
\`\`\`

若宿主环境已全局安装 \`ad\`，亦可将其链接后统一调度。`
      : `本技能为源码型交付，通过全局安装的 \`ad\` 命令行工具执行。`;
  const isNodeEntry = options.invocationStyle === "node-entry";
  const probePrinciple = isNodeEntry
    ? `默认宿主环境中已预置 Node.js 运行环境。本目录型交付直接使用自身入口执行，不依赖全局 \`ad\`；正常执行流程直接调用上述 Action 即可，严禁在任务启动前盲目进行前置环境检查或体检；仅在入口报错提示模块缺失（如 \`Cannot find package\`）或 Node.js 版本不满足时，方可按本文指引修复。`
    : `默认宿主环境中已预置 \`ad\` 命令行工具与 Node.js 运行环境。正常执行流程直接调用上述 Action 即可，严禁在任务启动前盲目进行前置环境检查或体检；仅在终端明确报错提示命令不存在（如 \`ad: command not found\`）或提示依赖缺失时，方可按本文指引安装初始化。`;
  const cliInstallSection = isNodeEntry
    ? `- **Node.js 环境要求**：Node.js 版本大于等于 24.12.0（执行 \`node -v\` 确认）。目录型交付不需要全局安装 \`ad\`；若需要接入全局调度，可另行安装：
  \`\`\`bash
  npm install -g @actiondock/cli
  \`\`\``
    : `- **环境要求**：Node.js 版本大于等于 24.12.0（执行 \`node -v\` 确认）。
- **全局安装 ActionDock 命令行工具**：
  \`\`\`bash
  npm install -g @actiondock/cli
  \`\`\``;
  return `# ActionDock 运行时环境参考

> 本文件为技能主说明的按需参考，仅在环境未就绪或报错时查阅；正常执行流程无需阅读本文。

## 调用方式

${invocationSection}

## 按需排查原则

${probePrinciple}

## 环境依赖未就绪时的安装指引

若宿主环境依赖缺失，请依次按如下步骤完成安装：

${cliInstallSection}
- **${options.dependencyStepLabel}**：
  若在技能目录内调用时提示模块缺失，在 \`<skill_root>\` 目录下安装生产依赖：
  \`\`\`bash
  cd "<skill_root>" && npm install --omit=dev
  \`\`\`
- **验证就绪**：
  ${isNodeEntry ? `${options.entryRelPath || "node ./entry.mjs"} list` : "ad --version"}
- **环境诊断与体检**（仅全局接入 \`ad\` 后适用）：
  安装完成后若仍遇到异常，执行体检命令排查：
  \`\`\`bash
  ad doctor
  \`\`\`
- **${options.relinkStepLabel}**：
  \`\`\`bash
  ad link "<skill_root>"
  \`\`\`
${relinkNote ? `  ${relinkNote}\n` : ""}${renderSharedExecutionTroubleshooting(options.executionPolicies)}`;
}

/**
 * 渲染运行参考中的「共享执行排查」：仅在选中动作声明了执行策略时出现，
 * 说明服务状态不明、权限或环境不一致、首次启动失败、旧版不支持与包冲突的处理方式。
 */
function renderSharedExecutionTroubleshooting(summary?: ExecutionPolicySummary): string {
  if (!summary || !hasExecutionGuidance(summary)) {
    return "";
  }
  const lines: string[] = [];
  if (summary.prefer) {
    lines.push(
      "- \`prefer\` 动作经 \`ad run\` 调用时，实例状态不明、不可复用或拒绝访问会明确报错而不改投本地：先执行 \`ad serve ps\` 与 \`ad serve status\` 核对实例来源、版本与数据目录；权限或环境不一致时用 \`ad doctor\` 核对注册来源与当前用户环境。"
    );
  }
  if (summary.required) {
    lines.push(
      "- \`required\` 动作首次启动失败时用 \`ad serve logs\` 查看原因；报 \`PACKAGE_NOT_FOUND\` 表示包未登记，按提示执行 \`ad link\`；报 \`DEPENDENCIES_NOT_READY\` 表示依赖未就绪，在本技能目录安装生产依赖后重试，不做全局安装；报 \`UNSUPPORTED_MANIFEST_SCHEMA\` 或 \`PROTOCOL_UNSUPPORTED\` 表示当前 \`ad\` 或共享服务版本过旧，升级后重试；报 \`CAPABILITY_UNAVAILABLE\` 表示当前入口为一次性宿主（如 Node 目录型入口或独立 STDIO），改用 \`ad run <action-id>\` 经共享服务执行；报 \`PACKAGE_ID_CONFLICT\` 表示当前工程与已登记包同 ID 不同源，用 \`ad doctor\` 核对后解除多余登记；报 \`ACTION_PACKAGE_VERSION_CONFLICT\` 表示包版本或清单已变更，等待版本巡检或执行 \`ad serve reload -P <package-id>\` 后重试。"
    );
  }
  if (summary.hasSessionActions) {
    lines.push(
      "- 会话续用返回 \`UPSTREAM_UNAVAILABLE\` 表示持有会话的实例已不在：会话不跨实例重启或替换存活，核实上次操作结果后重新执行创建动作。历史记录只用于查明执行结果。"
    );
    lines.push(
      "- 会话返回 \`NOT_FOUND\`（\`session-not-found\`）或 \`INVALID_STATE\`（如 \`released\`、\`expired\`、\`generation-retired\`）表示会话已不可用：先核实上次操作结果，再重新创建；禁止自动重放提交类操作。\`generation-retired\` 时仍可用关闭动作释放。\`ACCESS_DENIED\`（\`principal-unavailable\`）表示宿主无法识别已认证的主体，用创建时的同一视图与凭据续用。"
    );
    lines.push(
      "- \`CAPABILITY_UNAVAILABLE\`（\`session-leases-unavailable\`）表示当前宿主不持有会话租约，改用 \`ad run <action> --shared\`；\`PROTOCOL_UNSUPPORTED\`（\`session_leases_unsupported\`）表示目标未发布租约能力，检查原宿主的能力和版本。\`ad serve restart\` 报 \`STORAGE_BUSY\` 并列出受影响包时先关闭会话或等待到期；换代因会话延期时 \`ad serve status --json\` 的 \`pendingUpdates\` 给出待生效版本。"
    );
  }
  lines.push(
    "- 服务升级与换代由宿主管理，禁止为清理本次任务而停止共享实例；结果未知（\`SERVICE_RESULT_UNKNOWN\`）时先用原请求标识查询，禁止重复提交。"
  );
  return `
## 共享执行排查（仅适用于声明了执行策略的动作）

${lines.join("\n")}`;
}

/**
 * 渲染主说明中的「故障排查」精简入口：仅保留按需排查原则与参考文件链接。
 */
function renderTroubleshootingSection(referenceRelPath: string): string {
  return `---

## 故障排查与环境安装指引（按需查阅）

> [!NOTE]
> **按需排查原则**：默认宿主环境中已预置运行环境与依赖，正常执行流程直接调用上述 Action 即可，严禁在任务启动前盲目进行前置环境检查或体检。

仅在报错提示命令不存在或依赖缺失时，按需查阅完整安装与自愈指引：[${referenceRelPath}](${referenceRelPath})`;
}

/** 运行时参考文件的导出目录内相对路径（单一事实源） */
export const RUNTIME_REFERENCE_REL_PATH = "references/actiondock-runtime.md";

/**
 * 组装技能文档槽位文本为最终 SKILL.md 正文（单一事实源）。
 * 自定义段落按文件顺序倒序插入到对应槽位之后，保证同槽位多段保持先后；
 * 空白段落过滤后以空行拼接收尾。
 */
function assembleSkillParts(
  parts: Array<{ slot: CompositeCustomSlot; text: string }>,
  customSections: CompositeCustomSection[]
): string {
  for (const section of [...customSections].reverse()) {
    const anchorIndex = parts.findIndex((p) => p.slot === section.slot);
    parts.splice(anchorIndex + 1, 0, { slot: section.slot, text: section.content });
  }

  return (
    parts
      .filter((p) => p.text.trim().length > 0)
      .map((p) => p.text.trim())
      .join("\n\n") + "\n"
  );
}

export function generateSourceSkillMd(
  config: ProjectConfig,
  actions: SkillActionItem[],
  playbooks: SkillPlaybookItem[],
  options?: {
    customSections?: CompositeCustomSection[];
    description?: string;
  }
): string {
  const { cleanName, desc } = getCleanSkillMetadata(config, options?.description);
  const pkgId = config.id;
  const sampleAction = actions.find((action) => !readSessionRole(action)) ?? actions[0];
  const firstAction = sampleAction?.id || "sample.greet";

  const playbookSection = renderPlaybookSectionMarkdown(playbooks, config.playbooksDir || "playbooks");
  const actionListMd = renderActionListMarkdown(actions, { packageId: pkgId });

  const sIntro = `---
name: ${cleanName}
description: ${desc}
---

# ${config.name} (${config.id})

${desc}`;

  const sInit = `## ActionDock 运行时

本技能为 ActionDock 源码型技能包。智能体可直接通过宿主环境中已安装的 ActionDock 命令行工具 \`ad\` 执行其中的 Action。

### 注册链接至全局路由表

本技能面向全局挂载使用。在初次调用或初始化时，将包含本 \`SKILL.md\` 的目录解析为 \`<skill_root>\`。标准流程为执行注册链接，将其登记至全局路由表：

\`\`\`bash
# 注册并链接到 ActionDock
ad link "<skill_root>"
\`\`\`

> 登记后，在任意工作目录通过完全限定 ID 本地调用 \`ad run\` 时，主动作与宿主快照中已有的本地子动作均会在实际调用前按需准备依赖。\`ad link\` 天然具备幂等性，可安全重复调用。

### 显式手动预装依赖（可选）

使用者明确要求预先准备环境或修复已有依赖时，按项目实际使用的包管理器手动安装生产依赖。若本次调用指定了 \`--no-install\` 或 \`ACTIONDOCK_AUTO_INSTALL=false\`，整条调用链均保持禁装策略并报告依赖未就绪，智能体不能擅自执行安装命令绕过策略。以下为 npm 项目的预装示例：

\`\`\`bash
cd "<skill_root>" && npm install --omit=dev
\`\`\``;

  const sDescribe = `### 动作参数契约按需调阅

在调用未知参数的 Action 前，可在终端执行命令查阅该 Action 的输入输出模式与详细说明：

\`\`\`bash
ad describe ${pkgId}/${firstAction}
\`\`\``;

  const sInvoke = `### 执行 Action

为避免多技能之间的 Action ID 命名冲突，建议统一使用带有 Package 前缀的完全限定 ID。

${renderInvocationGuidance(`ad describe ${pkgId}/${firstAction}`, `ad run ${pkgId}/${firstAction}${sessionRunOption(sampleAction && readSessionRole(sampleAction))}`)}

${renderJsonEnvelopeSection("envelope")}`;

  // 执行要求按最终选中的动作生成：仅一次性动作时不输出本段
  const sExecution = renderExecutionRequirementSection(summarizeExecutionPolicies(actions), {
    packageId: pkgId,
    singleExecution: false,
  });
  // 会话操作按最终选中动作声明的会话角色生成：无声明时不输出本段
  const sSession = renderSessionSection(
    actions.flatMap((a) => {
      const role = readSessionRole(a);
      return role ? [{ ref: `${pkgId}/${a.id}`, role }] : [];
    })
  );

  const sPlaybooks = playbookSection.trim();

  const sActions = `---

## Action 目录

${actionListMd}

---

## 运行时配置与持久化状态

如需检查或配置该 Package 的运行时参数与持久化数据：

\`\`\`bash
# 查看与设置配置项
ad config list --package ${pkgId}
ad config set KEY VALUE --package ${pkgId}

# 查看与检索状态数据
ad state list --package ${pkgId}
ad state get KEY --package ${pkgId}
\`\`\``;

  const sTroubleshooting = renderTroubleshootingSection(RUNTIME_REFERENCE_REL_PATH);

  const parts: Array<{ slot: CompositeCustomSlot; text: string }> = [
    { slot: "intro", text: sIntro },
    { slot: "after-init", text: sInit },
    { slot: "after-describe", text: sDescribe },
    { slot: "after-invoke", text: sInvoke },
    { slot: "after-invoke", text: sExecution },
    { slot: "after-invoke", text: sSession },
    { slot: "after-playbooks", text: sPlaybooks },
    { slot: "after-actions", text: sActions },
    { slot: "append", text: sTroubleshooting },
  ];

  return assembleSkillParts(parts, options?.customSections ?? []);
}

export function generateStandaloneSkillMd(
  config: ProjectConfig,
  actions: SkillActionItem[],
  playbooks: SkillPlaybookItem[],
  binaryRelPath = "./bin/action-bin",
  options?: {
    customSections?: CompositeCustomSection[];
    description?: string;
  }
): string {
  const { cleanName, desc } = getCleanSkillMetadata(config, options?.description);
  const firstAction = actions[0]?.id || "sample.greet";

  const playbookSection = renderPlaybookSectionMarkdown(playbooks, config.playbooksDir || "playbooks");
  const actionListMd = renderActionListMarkdown(actions);

  const sIntro = `---
name: ${cleanName}
description: ${desc}
---

# ${config.name} (${config.id})

${desc}`;

  const sDescribe = `### 动作参数契约按需调阅

在调用未知参数的 Action 前，可在终端执行命令查阅该 Action 的输入输出模式与详细说明：

\`\`\`bash
${binaryRelPath} describe ${firstAction}
\`\`\``;

  const sInvoke = `### 执行 Action

${renderInvocationGuidance(`${binaryRelPath} describe ${firstAction}`, `${binaryRelPath} run ${firstAction}`)}

${renderJsonEnvelopeSection("result")}`;

  // 单次执行交付：构建阶段已拒绝 required 动作，此处仅可能对 prefer 动作给出说明
  const sExecution = renderExecutionRequirementSection(summarizeExecutionPolicies(actions), {
    packageId: config.id,
    singleExecution: true,
  });

  const sPlaybooks = playbookSection.trim();

  const sActions = `---

## Action 目录

${actionListMd}

---

## 运行时配置与持久化状态

程序会自动管理其 SQLite 数据库。如需检查或配置：

\`\`\`bash
# 查看与设置配置项
${binaryRelPath} config list
${binaryRelPath} config set KEY VALUE

# 查看与检索状态数据
${binaryRelPath} state list
${binaryRelPath} state get KEY
\`\`\``;

  const sTroubleshooting = `---

## 故障排查与依赖自愈指引（按需查阅）

本目录为 Node 目录型交付，直接使用自身入口执行，不要求全局安装 \`ad\` 命令行工具。
若提示模块缺失，在技能根目录下安装生产依赖：

\`\`\`bash
npm install --omit=dev
\`\`\`

完整环境安装与自愈指引按需查阅：[${RUNTIME_REFERENCE_REL_PATH}](${RUNTIME_REFERENCE_REL_PATH})`;

  const parts: Array<{ slot: CompositeCustomSlot; text: string }> = [
    { slot: "intro", text: sIntro },
    { slot: "after-init", text: "" },
    { slot: "after-describe", text: sDescribe },
    { slot: "after-invoke", text: sInvoke },
    { slot: "after-invoke", text: sExecution },
    { slot: "after-playbooks", text: sPlaybooks },
    { slot: "after-actions", text: sActions },
    { slot: "append", text: sTroubleshooting },
  ];

  return assembleSkillParts(parts, options?.customSections ?? []);
}

export interface CompositeSkillPackageInfo {
  config: ProjectConfig;
  /** 选中动作及其有效执行策略与会话角色（按各子包自身清单逐包求值） */
  actions: Array<{ id: string; description?: string; execution?: ActionExecutionPolicy; session?: ActionSessionRole }>;
  playbooks: Array<{ id: string; name?: string; description?: string; filePath: string }>;
  packageDir: string;
}

/**
 * 生成多包聚合的复合模式 SKILL.md 文档。
 */
export function generateCompositeSkillMd(
  bundleName: string,
  description: string,
  packages: CompositeSkillPackageInfo[],
  options?: {
    customSections?: CompositeCustomSection[];
    /** 规程链接的子包目录前缀：导出布局为 "packages"（默认）；就地生成时传 "." 使用工作区实际目录 */
    packagesBaseDir?: string;
  }
): string {
  const cleanName = bundleName.replace(/[^a-zA-Z0-9-_]/g, "-").toLowerCase();
  const samplePkg = packages.find((pkg) => pkg.actions.some((action) => !readSessionRole(action))) ??
    packages.find((pkg) => pkg.actions.length > 0);
  const sampleAction = samplePkg?.actions.find((action) => !readSessionRole(action)) ?? samplePkg?.actions[0];
  const sampleActionId = samplePkg && sampleAction ? `${samplePkg.config.id}/${sampleAction.id}` : "sample.greet";

  const actionSections = packages
    .map((pkg) => {
      const actList = pkg.actions
        .map((a) => {
          const desc = a.description ? `: ${a.description}` : "";
          const notes = [
            renderExecutionAnnotation(a.execution),
            renderSessionAnnotation(readSessionRole(a)),
          ].filter((note): note is string => Boolean(note));
          return `- \`${pkg.config.id}/${a.id}\`${desc}${notes.map((note) => `\n  - ${note}`).join("")}`;
        })
        .join("\n");
      return `### ${pkg.config.name} (${pkg.config.id})\n${actList || "- 无可用 Action"}`;
    })
    .join("\n\n");

  // 各子包按自身清单逐包求值后的汇总；仅一次性动作时不输出执行要求
  const allActions = packages.flatMap((pkg) => pkg.actions);
  const executionSummary = summarizeExecutionPolicies(allActions);

  const playbookEntries: string[] = [];
  const packagesBaseDir = options?.packagesBaseDir ?? "packages";
  for (const pkg of packages) {
    for (const pb of pkg.playbooks) {
      const relPath =
        packagesBaseDir === "."
          ? `./${pkg.packageDir}/playbooks/${basename(pb.filePath)}`
          : `packages/${pkg.packageDir}/playbooks/${basename(pb.filePath)}`;
      playbookEntries.push(`- [${pb.name || pb.id}](${relPath}): ${pb.description || "标准操作规程"}`);
    }
  }

  const sIntro = `---
name: ${cleanName}
description: ${description}
---

# ${bundleName} 复合技能套件

${description}`;

  const sInit = `## ActionDock 运行时

本技能为 ActionDock 复合技能套件，聚合了多个功能包。智能体可直接通过宿主环境中已安装的 ActionDock 命令行工具 \`ad\` 执行其中的 Action。

### 安装依赖与注册链接

本技能面向全局挂载使用。在初次调用或初始化时，将包含本 \`SKILL.md\` 的目录解析为 \`<skill_root>\`。标准流程为先安装复合套件聚合生产依赖，再执行注册链接，之后可在任意工作目录通过完全限定 ID 全局调用：

\`\`\`bash
# 安装复合套件聚合依赖
cd "<skill_root>" && npm install --omit=dev

# 注册并链接工作区子包到 ActionDock
ad link "<skill_root>"
\`\`\`

> \`ad link\` 会自动识别并注册工作区下的所有子包，使其中的 Action 随时可以通过完全限定标识调用。\`ad link\` 天然具备幂等性，可安全重复调用。若后续依赖发生变更，可重新执行上述安装依赖与链接命令更新环境。`;

  const sDescribe = `## 动作参数契约按需调阅

为节省上下文开销，各 Action 的详细参数结构不静态内嵌在说明书中。在调用未知参数的 Action 前，可在终端执行命令查阅输入输出约束：

\`\`\`bash
ad describe ${sampleActionId}
\`\`\``;

  const sActions = `## 可用 Action 工具清单

${actionSections}

---`;

  const sPlaybooks =
    playbookEntries.length > 0
      ? `## 推荐操作规程

涉及多步骤或业务流程时，优先遵循以下原位规程：

${playbookEntries.join("\n")}

---`
      : "";

  const sInvoke = `## 标准调用命令
 
${renderInvocationGuidance(`ad describe ${sampleActionId}`, `ad run ${sampleActionId}${sessionRunOption(sampleAction && readSessionRole(sampleAction))}`)}

${renderJsonEnvelopeSection("envelope", { withDescriptions: false })}`;

  const sTroubleshooting = renderTroubleshootingSection(RUNTIME_REFERENCE_REL_PATH);

  const sExecution = renderExecutionRequirementSection(executionSummary, {
    packageId: samplePkg ? samplePkg.config.id : "sample",
    singleExecution: false,
  });
  // 会话操作按各子包选中动作声明的会话角色生成：无声明时不输出本段
  const sSession = renderSessionSection(
    packages.flatMap((pkg) =>
      pkg.actions.flatMap((a) => {
        const role = readSessionRole(a);
        return role ? [{ ref: `${pkg.config.id}/${a.id}`, role }] : [];
      })
    )
  );

  const parts: Array<{ slot: CompositeCustomSlot; text: string }> = [
    { slot: "intro", text: sIntro },
    { slot: "after-init", text: sInit },
    { slot: "after-describe", text: sDescribe },
    { slot: "after-actions", text: sActions },
    { slot: "after-playbooks", text: sPlaybooks },
    { slot: "after-invoke", text: sInvoke },
    { slot: "after-invoke", text: sExecution },
    { slot: "after-invoke", text: sSession },
    { slot: "append", text: sTroubleshooting },
  ];

  // 自定义段落插入与正文拼接由 assembleSkillParts 统一完成
  return assembleSkillParts(parts, options?.customSections ?? []);
}

