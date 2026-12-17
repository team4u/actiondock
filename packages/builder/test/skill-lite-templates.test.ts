import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, beforeEach, afterEach } from "node:test";
import {
  generateSourceSkillMd,
  generateStandaloneSkillMd,
  generateCompositeSkillMd,
  RUNTIME_REFERENCE_REL_PATH,
  renderRuntimeReferenceContent,
  summarizeExecutionPolicies,
} from "../src/skill/templates";
import type { ProjectConfig } from "@actiondock/core";

/**
 * 技能说明轻量化验证：
 * - 三种自动模板不展开完整 Schema（formatInputSchema/formatOutputSchema 字段明细）；
 * - 只读与破坏性标注、业务描述与 Playbook 指引保留；
 * - 运行参考文件内容完整且路径单一事实源；
 * - 复合插槽名称与相对位置兼容。
 */

const complexInputSchema = {
  type: "object",
  properties: {
    target: { type: "string", description: "目标主机名" },
    replicas: { type: "number", minimum: 1, maximum: 100 },
    nested: {
      type: "object",
      properties: {
        inner: { type: "array", items: { type: "string" } },
      },
    },
  },
  required: ["target"],
};

const complexOutputSchema = {
  type: "object",
  properties: {
    status: { type: "string", enum: ["ok", "failed"] },
    details: { type: "object", properties: { code: { type: "number" } } },
  },
};

const baseConfig: ProjectConfig = {
  id: "pkg.skill-lite",
  name: "Skill Lite",
  version: "1.0.0",
  description: "轻量化技能样本",
  playbooksDir: "playbooks",
} as ProjectConfig;

const actions = [
  {
    id: "deploy",
    description: "部署服务到目标环境",
    inputSchema: complexInputSchema,
    outputSchema: complexOutputSchema,
    annotations: { readOnly: false, destructive: true },
  },
  {
    id: "inspect",
    description: "只读巡检目标状态",
    inputSchema: complexInputSchema,
    annotations: { readOnly: true },
  },
];

const playbooks = [
  {
    id: "release-flow",
    filePath: "playbooks/release.md",
    name: "发布流程",
    description: "标准发布操作规程",
  },
];

describe("技能说明轻量化", () => {
  it("源码型模板不展开完整 Schema，保留标注与业务描述", () => {
    const md = generateSourceSkillMd(baseConfig, actions as any, playbooks as any);

    // 不出现完整字段展开明细（Schema 字段级渲染标记）
    assert.ok(!md.includes("- 输入参数:"));
    assert.ok(!md.includes("- 输出字段:"));
    // 不出现 Schema 内部字段描述文本
    assert.ok(!md.includes("目标主机名"));

    // 能力路由信息保留
    assert.ok(md.includes("pkg.skill-lite/deploy"));
    assert.ok(md.includes("部署服务到目标环境"));
    // 安全标注保留
    assert.ok(md.includes("破坏性操作（执行前须向用户确认）"));
    assert.ok(md.includes("只读操作"));
    // 规程摘要与相对路径保留
    assert.ok(md.includes("release-flow"));
    assert.ok(md.includes("./playbooks/release.md"));
    // describe 调用示例保留
    assert.ok(md.includes("ad describe"));
    // 结果信封说明保留（仅 --json 模式生效）
    assert.ok(md.includes("### 结构化响应解析"));
    // 调用决策指引：输入模式与输出模式选择原则保留
    assert.ok(md.includes("扁平赋值为默认首选"));
    assert.ok(md.includes("文件输入用于复杂参数"));
    assert.ok(md.includes("仅在需要结构化提取时才追加"));
    // 默认调用示例不再无条件携带 --json
    assert.ok(!md.includes("--json -- ASSIGNMENT"));
    assert.ok(!md.includes("--json --input-file"));

    // 源码型标准流程：先 link，默认 ad run 首装，手动预装为可选说明
    assert.ok(md.includes("npm install --omit=dev"));
    assert.ok(md.includes("ad link"));
    const idxInstall = md.indexOf("npm install --omit=dev");
    const idxLink = md.indexOf("ad link");
    assert.ok(idxInstall > 0);
    assert.ok(idxLink > 0);
    assert.ok(idxInstall > idxLink);
  });

  it("独立运行型模板不展开完整 Schema", () => {
    const md = generateStandaloneSkillMd(baseConfig, actions as any, playbooks as any, "node ./entry.mjs");

    assert.ok(!md.includes("- 输入参数:"));
    assert.ok(!md.includes("- 输出字段:"));
    assert.ok(!md.includes("目标主机名"));
    assert.ok(md.includes("node ./entry.mjs describe"));
    assert.ok(md.includes("破坏性操作（执行前须向用户确认）"));
    assert.ok(md.includes("扁平赋值为默认首选"));
    assert.ok(md.includes("仅在需要结构化提取时才追加"));
    assert.ok(!md.includes("--json -- ASSIGNMENT"));
  });

  it("复合模板不展开完整 Schema 且插槽名称兼容", () => {
    const md = generateCompositeSkillMd(
      "Lite Suite",
      "复合轻量化套件",
      [
        {
          config: baseConfig,
          actions: actions.map((a) => ({ id: a.id, description: a.description })),
          playbooks: playbooks as any,
          packageDir: "lite",
        },
      ],
      {
        customSections: [{ slot: "after-actions", content: "## 自定义段落\n\n用户自定义内容。" }],
      }
    );

    assert.ok(!md.includes("- 输入参数:"));
    assert.ok(!md.includes("- 输出字段:"));
    // 调用决策指引保留且默认示例不携带 --json
    assert.ok(md.includes("扁平赋值为默认首选"));
    assert.ok(md.includes("仅在需要结构化提取时才追加"));
    assert.ok(!md.includes("--json -- ASSIGNMENT"));
    assert.ok(!md.includes("--json --input-file"));
    // 复合模板槽位内容正确插入 after-actions 位置
    const actionsIdx = md.indexOf("## 可用 Action 工具清单");
    const customIdx = md.indexOf("## 自定义段落");
    assert.ok(actionsIdx > 0);
    assert.ok(customIdx > actionsIdx);

    // 标准初始化流程：先安装依赖再 link
    assert.ok(md.includes("npm install --omit=dev"));
    assert.ok(md.includes("ad link"));
    const idxInstall = md.indexOf("npm install --omit=dev");
    const idxLink = md.indexOf("ad link");
    assert.ok(idxInstall > 0);
    assert.ok(idxLink > idxInstall);
  });

  it("运行参考内容承载完整安装指引与按需排查原则", () => {
    const ref = renderRuntimeReferenceContent({
      dependencyStepLabel: "安装技能源码依赖",
      relinkStepLabel: "完成安装后重新链接本技能",
      invocationStyle: "global-ad",
    });

    assert.ok(ref.includes("npm install -g @actiondock/cli"));
    assert.ok(ref.includes("npm install --omit=dev"));
    assert.ok(ref.includes("ad doctor"));
    assert.ok(ref.includes("ad link"));
    assert.ok(ref.includes("按需排查原则"));
  });

  it("Node 目录型参考使用自身入口，不要求全局安装 ad", () => {
    const ref = renderRuntimeReferenceContent({
      dependencyStepLabel: "安装技能运行目录依赖",
      relinkStepLabel: "完成安装后重新链接本技能",
      invocationStyle: "node-entry",
      entryRelPath: "node ./entry.mjs",
    });

    assert.ok(ref.includes("node ./entry.mjs list"));
    assert.ok(ref.includes("不要求全局安装"));
    // 运行参考中的调用示例不再无条件携带 --json
    assert.ok(ref.includes("run <action-id> -- ASSIGNMENT"));
    assert.ok(!ref.includes("--json --input-file"));
  });

  it("参考文件路径常量为单一事实源相对路径", () => {
    assert.strictEqual(RUNTIME_REFERENCE_REL_PATH, "references/actiondock-runtime.md");
  });
});

describe("共享执行指引按清单策略隐式路由与显式 --shared 契约生成", () => {
  const config = { id: "pkg.shared", name: "Shared", version: "1.0.0" } as any;

  it("required 动作指引按策略自动路由，保留显式 --shared、异步与追踪选项，未声明会话时无会话段落", () => {
    const md = generateSourceSkillMd(
      config,
      [
        { id: "open", description: "打开", execution: "required" },
        { id: "plain", description: "一次性" },
      ] as any,
      []
    );
    const section = md.slice(md.indexOf("## 执行要求"), md.indexOf("## Action 目录"));
    assert.ok(section.includes("`required` 动作必须由具备共享执行能力的宿主执行"));
    assert.ok(section.includes("`ad run <action-id>` 调用时按策略自动复用或按需启动本机共享服务（显式 `--shared` 同样可用）"));
    assert.ok(section.includes("未注册时按提示执行 `ad link`，不要把当前目录自动登记"));
    assert.ok(section.includes("指定自定义数据目录时在启动前拒绝"));
    assert.ok(section.includes("`--async --request-id <id>`"));
    assert.ok(section.includes("`ad runs watch --shared --request-id <id>`"));
    assert.ok(section.includes("`ad runs cancel <runId> --shared`"));
    assert.ok(section.includes("禁止为清理本次任务而停止共享实例"));
    assert.strictEqual(md.includes("## 会话操作"), false);
    assert.strictEqual(md.includes("--session"), false);
  });

  it("清单声明会话角色时生成创建、续用、关闭步骤与失效边界，目录逐项标注角色", () => {
    const md = generateSourceSkillMd(
      config,
      [
        { id: "open", description: "打开", execution: "required", declaredSession: "open" },
        { id: "click", description: "点击", execution: "required", declaredSession: "use" },
        { id: "close", description: "关闭", execution: "required", declaredSession: "close" },
        { id: "parse", description: "解析", execution: "direct" },
      ] as any,
      []
    );
    const section = md.slice(md.indexOf("## 会话操作"), md.indexOf("## Action 目录"));
    assert.ok(section.includes("ad run pkg.shared/open --json"));
    assert.ok(section.includes('ad run pkg.shared/click --session "$SESSION_ID"'));
    assert.ok(section.includes('ad run pkg.shared/close --session "$SESSION_ID"'));
    assert.ok(section.includes("从成功结果中保存 `data.sessionId`"));
    assert.ok(section.includes("创建时的视图与凭据"));
    assert.ok(section.includes("`--session` 只连接持有会话的在线实例，不冷启动、不对齐"));
    assert.ok(section.includes("按动作结果确认资源已经释放"));
    assert.ok(section.includes("禁止自动重放提交类操作"));
    assert.ok(section.includes("任务结束时释放自己创建的会话"));
    // 动作目录的角色标注
    assert.ok(md.includes("会话角色: 创建会话（open），调用时不要传会话引用，从结果保存会话标识"));
    assert.ok(md.includes("会话角色: 续用已有会话（use），须以 --session 传入 open 返回的会话标识"));
    assert.ok(md.includes("会话角色: 关闭已有会话（close），须以 --session 传入会话标识"));
    // 执行要求仍按 required 生成，会话段落位于其后
    assert.ok(md.indexOf("## 执行要求") < md.indexOf("## 会话操作"));
  });

  it("运行参考在选中动作声明会话时追加会话失效、能力缺失与重启排队的排查", () => {
    const base = {
      dependencyStepLabel: "安装技能源码依赖",
      relinkStepLabel: "完成安装后重新链接本技能",
      invocationStyle: "global-ad" as const,
    };
    const withSession = renderRuntimeReferenceContent({
      ...base,
      executionPolicies: summarizeExecutionPolicies([
        { execution: "required", declaredSession: "open" },
        { execution: "required", declaredSession: "use" },
      ]),
    });
    const troubleshooting = withSession.slice(withSession.indexOf("## 共享执行排查"));
    assert.ok(troubleshooting.includes("会话续用返回 `UPSTREAM_UNAVAILABLE`"));
    assert.ok(troubleshooting.includes("`generation-retired` 时仍可用关闭动作释放"));
    assert.ok(troubleshooting.includes("`session-leases-unavailable`"));
    assert.ok(troubleshooting.includes("`pendingUpdates`"));
    const withoutSession = renderRuntimeReferenceContent({
      ...base,
      executionPolicies: summarizeExecutionPolicies([{ execution: "required" }]),
    });
    assert.strictEqual(withoutSession.includes("会话续用返回"), false);
  });

  it("复合模板按子包动作声明生成会话步骤并标注角色", () => {
    const md = generateCompositeSkillMd("Suite", "复合套件", [
      {
        config: { ...config, id: "pkg.a", name: "A" } as any,
        actions: [
          { id: "open", description: "打开", execution: "required", session: "open" as const },
          { id: "click", description: "点击", execution: "required", session: "use" as const },
        ],
        playbooks: [],
        packageDir: "a",
      },
    ]);
    assert.ok(md.includes("## 会话操作"));
    assert.ok(md.includes("ad run pkg.a/open --json"));
    assert.ok(md.includes('ad run pkg.a/click --session "$SESSION_ID"'));
    assert.ok(md.includes("会话角色: 创建会话（open）"));
    assert.ok(md.includes("会话角色: 续用已有会话（use）"));
  });

  it("prefer 动作只在确认缺席时前台执行，异步提交显式追加 --shared", () => {
    const md = generateSourceSkillMd(
      config,
      [{ id: "query", description: "查询", execution: "prefer" }] as any,
      []
    );
    assert.ok(md.includes("`prefer` 动作正常调用即可：已登记且存在合格共享实例时复用，确认缺席时在前台执行且不启动服务，未登记时同样前台执行"));
    assert.ok(md.includes("实例状态不明或拒绝访问时明确报错而不改投本地。需要异步提交时显式追加 `--shared`。"));
    assert.strictEqual(md.includes("ad runs cancel <runId> --shared"), false);
  });

  it("运行参考的共享执行排查覆盖登记、依赖、一次性宿主、版本冲突与定向重载，不引导全局安装", () => {
    const ref = renderRuntimeReferenceContent({
      dependencyStepLabel: "安装技能源码依赖",
      relinkStepLabel: "完成安装后重新链接本技能",
      invocationStyle: "global-ad",
      executionPolicies: { prefer: true, required: true },
    });
    const troubleshooting = ref.slice(ref.indexOf("## 共享执行排查"));
    assert.ok(troubleshooting.includes("`prefer` 动作经 `ad run` 调用时"));
    assert.ok(troubleshooting.includes("`required` 动作首次启动失败"));
    assert.ok(troubleshooting.includes("`PACKAGE_NOT_FOUND`"));
    assert.ok(troubleshooting.includes("`DEPENDENCIES_NOT_READY`"));
    assert.ok(troubleshooting.includes("在本技能目录安装生产依赖后重试，不做全局安装"));
    assert.ok(troubleshooting.includes("当前入口为一次性宿主"));
    assert.ok(troubleshooting.includes("改用 `ad run <action-id>` 经共享服务执行"));
    assert.ok(troubleshooting.includes("`ACTION_PACKAGE_VERSION_CONFLICT`"));
    assert.ok(troubleshooting.includes("`ad serve reload -P <package-id>`"));
    assert.ok(troubleshooting.includes("`SERVICE_RESULT_UNKNOWN`"));
    assert.strictEqual(troubleshooting.includes("npm install -g"), false);
    assert.strictEqual(troubleshooting.includes("ad serve restart"), false);
  });

  it("复合模板对 required 子包动作输出按策略自动路由的指引", () => {
    const md = generateCompositeSkillMd("Suite", "复合套件", [
      {
        config: { ...config, id: "pkg.a", name: "A" } as any,
        actions: [{ id: "open", description: "打开", execution: "required" }],
        playbooks: [],
        packageDir: "a",
      },
    ]);
    assert.ok(md.includes("`ad run <action-id>` 调用时按策略自动复用或按需启动本机共享服务"));
    assert.ok(md.includes("`ad runs watch --shared --request-id <id>`"));
  });
});

describe("运行参考文件物化与冲突保护", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "actiondock-ref-file-"));
  });

  afterEach(() => {
    if (existsSync(tempDir)) {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {}
    }
  });

  it("写出参考文件到 references 子目录且可读取", async () => {
    const { writeRuntimeReferenceFile } = await import("../src/export-source");
    writeRuntimeReferenceFile(tempDir, {
      dependencyStepLabel: "安装技能源码依赖",
      relinkStepLabel: "完成安装后重新链接本技能",
      invocationStyle: "global-ad",
    });

    const refPath = join(tempDir, RUNTIME_REFERENCE_REL_PATH);
    assert.strictEqual(existsSync(refPath), true);
    const content = readFileSync(refPath, "utf-8");
    assert.ok(content.includes("npm install -g @actiondock/cli"));
  });

  it("与已有声明资产同路径冲突时报错不覆盖", async () => {
    const { writeRuntimeReferenceFile } = await import("../src/export-source");
    const refPath = join(tempDir, RUNTIME_REFERENCE_REL_PATH);
    mkdirSync(join(tempDir, "references"), { recursive: true });
    writeFileSync(refPath, "用户声明资产内容", "utf-8");

    assert.throws(
      () =>
        writeRuntimeReferenceFile(tempDir, {
          dependencyStepLabel: "安装技能源码依赖",
          relinkStepLabel: "完成安装后重新链接本技能",
          invocationStyle: "global-ad",
        }),
      /conflict|already exists|Refusing/i
    );

    // 用户文件未被覆盖
    assert.strictEqual(readFileSync(refPath, "utf-8"), "用户声明资产内容");
  });
});
