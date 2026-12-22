# Agent 开发协作指引 - ActionDock 2.x

ActionDock 2.x 是面向智能体 Action 与 Skill 的开发、测试、构建与分发工具链。默认运行时为 Node.js，版本大于等于 24.12.0，基于 `node:sqlite`、`node:http`、`node:worker_threads` 与类型擦除提供原生驱动。

## 工作树隔离与合入纪律（最高优先级）

主仓位于 `/root/code/action-dock`，除纯说明文档外严禁在主仓目录直接修改代码，禁用 `/tmp` 作为开发目录。所有代码修改与集成合入必须在独立 Git 工作树中完成，开工前先显式 `cd` 至当前工作树。

纯说明文件可在主仓直接编辑，包括根 `AGENTS.md`、README 系列（`README.md`、`README.zh-CN.md` 与各包 `README.md`）、`GLOSSARY.md`、`docs/` 以及 `skills/` 中的纯说明，`skills/` 内的脚本不豁免。普通源码注释仍须在工作树中修改，验证时免测。`CHANGELOG.md` 属于交付输入，构建会把它复制进 `@actiondock/cli`，是否豁免按其记录的行为与分发影响判定。

宿主提供原生工作树隔离（如子代理或协作组独立工作区、`.helmx-worktrees/`）时必须直接使用，严禁先手工 `git worktree add` 绕过托管分配，派工时不猜写未分配的绝对路径。未获显式目录分配时，动工前须核实 `pwd`、`git rev-parse --path-format=absolute --git-common-dir` 与 `git worktree list --porcelain`，归属不明即停写询问。

宿主受管工作树（如 `.helmx-worktrees/` 或协作组托管目录）仅按宿主受管接口或结单流程回收，严禁裸 `rm -rf` 或手工 `git worktree remove`。手工兜底工作树仅在人工操作或无原生隔离时使用，统一置于 `/root/code/action-dock-worktrees/<name>`，分支采用 `feature/*`、`fix/*` 或 `refactor/*`，禁用 `helmx/spawn-*` 与 `helmx/wf-*`，合入后执行 `git worktree remove` 与 `git branch -d` 回收。新建工作树后若缺少依赖或产物，先确认依赖就绪并按需执行 `npm run build` 再运行跨包测试。

单分支合入主干前须在自身工作树内合入最新 `master` 并通过验证矩阵的全量验证后再合回 `master`。多并行分支严禁逐个盲合，须在独立集成工作树中一次性合并全部分支与最新 `master`，通过全量验证后再一步合回 `master`。仅涉及纯说明文档或普通源码注释的改动即使经分支合入也免测，混合改动按实际影响叠加验证。合入完成后及时停止本轮自启服务、清理本轮临时数据目录并回收本轮工作树，确认主仓只含原有改动且无本轮遗留的未提交内容，不清理他人资源。

已有未提交改动默认归属他人，严禁覆盖或从变动中的 `HEAD` 盲目回滚。提交信息统一采用中文 Conventional Commits，严禁附加共同作者标记 `Co-Authored-By`，未经用户明确要求不得推送至远端仓库。

## 包职责与依赖

目录 `packages/<name>` 对应包名 `@actiondock/<name>`，各包导出以 `package.json` 与入口源码为准，CLI 命令清单见 `packages/cli/src/commands/index.ts`，领域术语见 `GLOSSARY.md`。下表是生产依赖的唯一依据，新增依赖必须显式声明且无环，开发与测试依赖不受此限（如 `packages/sdk` 的开发依赖 `@actiondock/testing` 仅供其测试使用）。严禁核心包引入协议适配依赖，`@actiondock/core` 不得引入任何 `@modelcontextprotocol/*` 依赖或导入，生产源码禁止通过相对路径跨包或直接导入他包 `src`。

| 包 | 职责 | 内部生产依赖 |
| --- | --- | --- |
| sdk | 公共 SDK 契约 | 无 |
| core | 领域模型、运行时、服务端口与基础设施装配 | sdk |
| mcp | MCP 适配器 | sdk、core |
| builder | 依赖规划、构建与分发 | sdk、core |
| testing | 确定性测试框架 | sdk、core |
| cli | CLI 工具链、服务启动与 Web 控制台 | sdk、core、mcp、builder |
| examples/* | 官方示例 Action Packages | 按各示例声明 |

Web 控制台页面源码位于 `packages/cli/web`，构建产物由 `packages/cli/src/services` 服务层提供。界面统一采用 Helmx 风格与交互，复用 `packages/cli/web/src/ui` 与已同步的 `packages/cli/web/src/vendor/helmx` 组件，业务规则由服务层统一提供，页面只承担呈现与交互。

## 设计原则与诚实性红线

回归事物本质推导方案，方案变笨重时先怀疑设计本身，禁止靠层层打补丁掩盖架构问题，坚持简洁够用，拒绝为假想需求提前堆砌抽象。核心运行时只提供通用正交机制，业务规则与暴露策略留在适配层或声明式配置中，并与外部环境及底层实现解耦，保持平台中立。

模块职责单一，杜绝逻辑混杂与过度膨胀。关键模型、路径计算与通用能力保持唯一事实来源，拒绝重复实现与逻辑拷贝，优先复用既有模块、测试辅助函数与同步组件，改动限于任务所需范围。执行链路保持非阻塞异步。命名自解释，注释只写原因。缺陷修复须定位根因并补回归测试，禁止通过放宽断言、跳过用例、盲目加超时或编造数据制造通过。

外部输入在边界入口做类型与 Schema 校验，非法即拒。权限须显式校验，敏感信息须脱敏，令牌、凭据与敏感配置的明文不得进入日志、错误信息与页面。能力不支持、上游不可达或校验失败必须显式报错并附诊断指引，严禁静默吞错、隐式回退或编造假数据。有副作用的调用发出后可能已被接受时，断链或超时后严禁自动重试、重放或隐式切换执行目标，允许按既有机制以请求标识反查运行记录，确定被拒绝或已确认终态时保留真实结果，无法确认终态时才返回 `SERVICE_RESULT_UNKNOWN`。

## 验证矩阵

| 改动范围 | 最低验证 |
| --- | --- |
| 纯说明文档 | 仅格式与引用检查，严禁构建与测试 |
| 普通源码注释 | 仅格式与内容核对，免构建与测试 |
| 单包源码 | 定向运行该包测试 |
| 跨包类型、导出与公共契约 | 类型检查、构建并验证全部调用方包测试 |
| Web 页面 | `npm -w @actiondock/cli run build:web` 与 `npm -w @actiondock/cli run typecheck:web`，并在真实浏览器验证布局与交互 |
| CLI 与共享进程 | 定向运行相关 CLI 测试，确认自启服务与临时目录已清理 |
| 构建、打包与分发 | 先 `npm run build`，再 `npm run test:pack -- --no-build` |
| 最终代码集成 | `npm run typecheck`、`npm run build`、`npm test` |

### 测试执行

定向运行指定测试用 `node ./scripts/run-tests.ts <file...>`，参数可为文件、目录或路径片段。运行器只检查 `packages/sdk/dist/index.js` 是否存在，缺失时自动构建，不自动识别过期产物，跨包变更后先执行 `npm run build`。零命中只输出告警且退出码为 0，须核对输出中的测试文件数。

长耗时构建与测试一律前台运行，严禁丢进后台后通过 `sleep` 轮询，并行分支迭代优先跑目标包测试，全量 `npm test` 留到集成阶段统一跑一次。禁止无理由跳过测试，禁止用长 `sleep` 替代事件或状态等待，禁止保留已删功能的墓碑测试。

### 进程与资源清理

用例拉起的子进程须在同一个 `after` 钩子中关闭 stdin 并等待退出，共享实例须等记录中的 PID 真正退出后再删临时目录，优先复用 `packages/cli/test/helpers/serve-harness.ts` 的 `cleanupSharedFixture`、`stopSharedServer` 与 `terminateChildTree`。遗留句柄导致进程不退出时，由 `scripts/test-preload.ts` 的退出看门狗转储活动资源并以非零码结束该文件。

清理进程只终止本轮自己启动且持有 PID 或句柄的子进程，先经句柄优雅退出并等待，超时后再强制终止。POSIX 仅在确实创建了独立进程组时才用 `kill(-pid)` 向进程组发送信号，Windows 使用 `taskkill /PID <pid> /T /F`。严禁按名称批量误杀或猜测进程号，禁用 `pkill -f`、`pgrep | xargs kill` 与 `taskkill /IM`。

## 联动同步

跨包类型或导出变更先改源包再全仓核对调用方，同步范围按影响面确定，严禁夹带无关文件变更。公开接口、CLI 命令、配置、依赖调用或错误语义变更时，必须同步更新 `skills/actiondock/SKILL.md` 与对应 `references/`，禁止仅更新 `docs/`，技能目录是智能体使用指南的优先交付入口，安装后应能独立说明用法与安全边界。错误码或错误信息变化时同步对应包的 `errors.ts`，自愈指引变化时同步 `packages/core/src/guidance.ts`，领域概念变化时同步 `GLOSSARY.md`。

## 输出与发布

排版只用无序列表，禁止数字序号、表情符号与图标。标题与正文不添加非必要的英文，仅保留必要的类名、方法名、包名、命令与专有名词。行内代码不得写在粗体内部。「制品」等生硬词汇统一改为「框架」、「产物」或「资产」。版本发布与分发遵循 `docs/release.md`，`CHANGELOG.md` 按其约定维护。

交付前检查最终差异只含任务所需文件，并如实报告实际执行的验证、合入状态与已知风险，未执行的验证须说明原因。
