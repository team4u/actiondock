# Agent 开发协作指引 - ActionDock 2.x

- **核心定位**：ActionDock 2.x 是面向智能体 Action 与 Skill 的开发、测试、构建与分发工具链。
- **运行时与引擎**：默认运行时为 Node.js（版本大于等于 24.12.0，基于 `node:sqlite`、`node:http`、`node:worker_threads` 与类型擦除提供原生驱动）。

## 环境、Worktree 隔离与合入纪律（最高优先级）

- **主仓保护与独立工作树**：主仓位于 `/root/code/action-dock`。除纯文档例外（仅改动 `AGENTS.md`、`docs/`、`README.md`、`skills/`）外，**严禁在主仓目录直接修改代码，禁用临时目录** `/tmp` 作为开发目录；所有代码修改与集成合入必须在独立 Git worktree 中完成，开工前先显式 `cd` 至当前工作树。
- **原生隔离优先、禁手工绕过**：宿主提供原生 worktree 隔离（如子代理或协作组独立工作区、`.helmx-worktrees/`）时必须直接使用，严禁先手工 `git worktree add` 绕过托管分配；派工时不猜写未分配的绝对路径。
- **归属确认与分类回收**：未获显式目录分配时，动工前须核实 `pwd`、`git rev-parse --path-format=absolute --git-common-dir` 与 `git worktree list --porcelain`，归属不明即停写询问。
  - **宿主受管工作树**（如 `.helmx-worktrees/` 或协作组托管目录）：仅按宿主受管接口或结单流程回收，严禁裸 `rm -rf` 或手工 `git worktree remove`。
  - **手工兜底工作树**（仅人工或无原生隔离时使用，统一置于 `/root/code/action-dock-worktrees/<name>`，分支采用 `feature/*`、`fix/*` 或 `refactor/*`，禁用 `helmx/spawn-*` 与 `helmx/wf-*`）：合入后执行 `git worktree remove` 与 `git branch -d` 回收。
- **新建工作树准备**：新建 worktree 后若缺少依赖或产物，先确认依赖就绪并按需执行 `npm run build` 再运行跨包测试。
- **合入主干规范**：
  - 单分支须在自身 worktree 内合入最新 `master` 并通过全量验证后再合回 `master`。
  - 多并行分支**严禁逐个盲合进主分支**，须在独立集成 worktree 中一次性合并全部分支与最新 `master`、跑通全量验证后再一步合回 `master`。
  - 合入完成后及时停止本轮自启服务、清理临时数据目录、回收 worktree，并确认主仓工作区干净。
- **所有权与提交规范**：已有未提交改动默认归属他人，严禁覆盖或从变动中的 `HEAD` 盲目回滚；提交信息统一采用中文 Conventional Commits，**严禁附加共同作者标记** `Co-Authored-By`；未经用户明确要求，不得推送至远端仓库。

## 代码库分层与单向包依赖

- **严格单向依赖**：遵循 `@actiondock/sdk` -> `@actiondock/core` -> `@actiondock/mcp` / `@actiondock/builder` / `@actiondock/testing` -> `@actiondock/cli` 的单向依赖链。**严禁核心包引入协议适配依赖**（`@actiondock/core` 不得引入任何 `@modelcontextprotocol/*` 依赖或导入）；生产源码禁止通过相对路径跨包或直接导入他包 `src`；新增依赖必须显式声明且无环。
- **各包职责边界**：
  - `packages/sdk`：`@actiondock/sdk`。极简公共 SDK：`defineAction`、`ActionContext`、`Config`、`StateStore`、`ActionInvoker`、`Logger`、`ProcessAPI`。
  - `packages/core`：`@actiondock/core`。Node 原生运行时与核心领域。提供服务门面 `createActionDock` 与 `connectActionDock`、标准服务端口（`DiscoveryPort`、`ExecutionPort`、`RunsPort`、`EventsPort`、`ConfigPort`、`StatePort`）、统一错误模型 `ActionDockError`、平台装配 `createNodePlatform`、服务启动 `startActionDockServer`、单宿主线程代次隔离执行器与热换代重载器、本机服务注册与启动锁、工程辅助 `initProject`、包图模型 `PackageGraph` 以及外部 MCP 虚拟包注册表与快照装配。支持子路径导出：`server`、`project`、`registry`、`profile`、`graph`、`package`、`upstream`。
  - `packages/builder`：`@actiondock/builder`。依赖规划与分发构建：`SelectionPlanner`、`SkillExporter`、Skill 模板生成与导出、目录型构建与 npm 打包。
  - `packages/testing`：`@actiondock/testing`。确定性测试工具框架：`createTestRuntime`、`FakeClock`、`FakeProcessDriver`、`MockProcessExecutor`、`MockActionInvoker`、`MemoryStorage`、`FakeUpstreamMcpConnector`。
  - `packages/mcp`：`@actiondock/mcp`。Model Context Protocol 适配器：STDIO 与双代次 HTTP 传输、Tool/Resource/Prompt 映射与实时对账、检索网关模式、外部 MCP 客户端连接池与瘦桥接。
  - `packages/cli`：`@actiondock/cli`。CLI 工具链与独立执行分发器：`init`、`info`、`list`、`describe`、`run`、`validate`、`config`、`state`、`runs`、`serve`、`mcp`、`upstream`、`build`、`test`、`add`、`remove`、`pack`、`doctor`、`link`、`unlink`、`export skill`。
  - `examples/*`：官方示例 Action Packages。

## 核心工程设计原则与诚实性红线

- **第一性原理最简实现**：回归事物本质与根本定位推导，方案变笨重时先怀疑设计本身，禁止靠层层打补丁掩盖架构问题；坚持简洁够用，拒绝为假想需求提前堆砌抽象；命名自解释，注释只写原因而非复述代码。
- **机制与策略分离**：核心运行时只提供通用正交机制，具体业务规则与暴露策略留在适配层或声明式配置中。
- **解耦优先**：核心业务与外部环境及底层实现解耦，保持平台中立。
- **单一职责**：模块职责单一明确，杜绝逻辑混杂与过度膨胀。
- **单一事实源**：拒绝重复实现与逻辑拷贝，关键模型、路径计算与通用能力保持唯一事实来源。
- **非阻塞异步**：执行链路保持非阻塞异步，确保系统高吞吐与灵敏响应。
- **边界强校验与诚实性红线**：外部输入在边界入口做类型与 Schema 校验，非法即拒；能力不支持、上游不可达或校验失败必须显式报错并附诊断指引，严禁静默吞错、隐式回退或编造假数据；有副作用调用在已发出后断链或超时只返回 `SERVICE_RESULT_UNKNOWN`，严禁自动重试或静默重放。

## 验证命令、测试与进程纪律

- **常用验证命令**：
  - 全量构建：`npm run build`
  - 全量类型校验：`npm run typecheck`
  - 全量单元与集成测试：`npm test`
  - 定向运行指定测试文件：`node ./scripts/run-tests.ts <file...>`
  - **文档改动免测准则**：改动仅涉及文档、说明书或注释时，严禁执行全量测试与构建命令，直接完成文档编辑与格式校验即可。
- **前台执行与测试卫生**：
  - 长耗时构建与测试一律前台运行，严禁丢进后台后通过 `sleep` 轮询；并行分支迭代优先跑目标包测试，全量 `npm test` 留到集成合入阶段统一跑一次避免并发踩踏。
  - 禁止无理由跳过测试，禁止用长 `sleep` 替代事件或状态等待，禁止保留已删功能的墓碑测试。
  - 测试文件子进程没有文件级超时：用例拉起的子进程必须在同一个 `after` 钩子里关闭 stdin 并等待退出（共享实例还要等记录中的 PID 真正退出后再删临时目录），优先复用 `packages/cli/test/helpers/serve-harness.ts` 的 `cleanupSharedFixture`、`stopSharedServer`、`terminateChildTree`；遗留句柄导致进程不退出时，`scripts/test-preload.ts` 的退出看门狗会转储活动资源并以非零码结束该文件，而不是无限挂起。
- **进程清理红线**：清理测试或调试进程时，只终止自己启动且持有 PID 或句柄的子进程（POSIX 使用 `kill(-pid)`，Windows 使用 `taskkill /PID <pid> /T /F`）；**严禁按名称批量误杀或猜测进程号**（禁用 `pkill -f`、`pgrep | xargs kill`、`taskkill /IM`）。

## 联动同步与文档输出规范

- **跨包与技能文档优先同步**：改动跨包类型或导出时先改源包再全仓核对；公开接口、CLI 命令、配置、依赖调用或错误语义发生变更时，必须同步更新 `errors.ts` / `guidance.ts`、`skills/actiondock/SKILL.md` 与对应 `references/`，禁止仅更新 `docs/`。技能目录是智能体使用指南的优先交付入口，安装后应能独立说明用法与安全边界。
- **文档与输出风格规范**：
  - **禁止使用数字序号**：排版一律采用无序列表符号（`- `），不得使用数字列表（严禁 `1.`、`2.`、`3.`）。
  - **严禁使用表情符号**：严禁在文档或输出中添加任何表情符号与图标。
  - **杜绝中英文夹杂**：标题、括号及正文中不得添加非必要的英文翻译和短语，仅保留必要的类名、方法名、包名、命令与专有名词。
  - **严禁粗体嵌套行内代码**：严禁在 Markdown 粗体标签内部嵌套行内代码反引号。反引号会导致解析引擎破坏粗体闭合标签，直接渲染出原始双星号。行内代码必须独立于粗体之外书写。
  - **规范术语表述**：严禁使用「制品」等生硬词汇，统一表述为「框架」、「产物」或「资产」等规范清晰术语。
- **版本发布与分发规范**：统一遵循 `docs/release.md`。
