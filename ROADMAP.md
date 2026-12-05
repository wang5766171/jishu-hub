# Roadmap / 路线图

> 仓库内摘录版（中英双语）——完整版见产品文档《产品路线图》，发版时人工同步。

## Now · v0.10.0 Task Command Center & Memory

- Task command center: an independent top-level area for multi-step tasks — each step names its own project (steps can span projects); a dispatcher model of your choosing breaks the goal into steps and reviews the results; executors work in ordinary sessions; three approval tiers (full auto / smart review / manual review) decide who answers an executor's questions. Start a task with one sentence in the conversation tab or from the form in the board tab; the plan stays in the conversation as a card you can adjust; “Needs your attention” gathers everything waiting on you; a step with no progress for a while is reported as “possibly stuck”, and a troubled step is first judged by the dispatcher (up to a configurable cap) before it comes to you; steps interrupted by an app restart resume on their own
- Task batches: once a batch of steps has run, plan the next batch on top of what already happened — the dispatcher proposes, you confirm the reconciliation, and new steps carry the earlier context
- Memory & instructions: long-term memory as Markdown files in a global layer and a per-project layer, with the layer overviews injected into conversations; personalized instructions that apply every turn; pinning important passages within a session; and `jishu-cli memo` for scripts and agents to read and write memory from the command line
- Session page: long command cards fold to three lines (expand for the full command; the choice is remembered); a git branch badge for switching, creating and pulling (held back while a turn is running in that project); a “+” at the end of the tab bar to switch to a project or open a new folder
- Thinking level is per session, and its default is set per model; extensions can be turned off — bundled ones included (only the agent core itself cannot)
- Close to tray: the first close asks what to do and can remember the answer (change it later in settings); quit protection lists what is still running before you quit
- Agent engine merged with pi upstream v1.7.0 (fork 1.5.0-15 → 1.7.0-15)

### Released · v0.9.8 Installation Experience & Market Guidance

- Post-install guide card and GUI adaptation entry for plugins (one card across all three sources: what you installed, how to start using it)
- One-click scene bundles (starter bundles for coding and video production — fine-tune the checklist and install in one go)
- Background pre-fetch of market data at startup (no blank page on a slow network)
- Plugin recommendations driven by the task at hand — in the conversation, above the input box, and in the market
- Unified “+” reference menu and slash command panel; context compaction without an arbitrary time limit
- Session search that keeps up with long conversations: only matching messages are shown with hits highlighted; double-click a result to open the full conversation
- Fix batch from hands-on testing (final state of retried commands, concurrent installs, first-run detection state, …)
- Post-release fix batch: an extension that fails to load is disabled automatically instead of taking every conversation down

## Next · v0.10.1 UI Standards & Workspace Shape

- Design tokens (color, type, spacing, radius, shadow, motion — dark and light) and a first UI spec; new components draw from the scale only
- Component library alignment with complete states (default / hover / focus / disabled / loading / empty / error); refresh of the high-frequency surfaces — session page, command center, memory pages, capability center, market and plugin center
- Key information always visible: context usage ring, usage and cost widget (cache-warming cost listed separately), command-center badge, approval requests
- Custom appearance v1: theme color editor, three density levels, two message-bubble styles
- Information architecture review and keyboard reachability (Esc closes every menu and dialog, sane Tab order, a shortcut list in one page)
- Full i18n audit — no Chinese left in the English interface and no English left in the Chinese interface
- pi 1.7.0 runtime capabilities made visible: cache-warming cost, retry / rate-limit notices, reason when full output could not be saved

## Later

- v0.10.2 — command-center persistence and guardrails: system notifications, resume after a restart, budget circuit breaker, unattended approval policy
- v0.11.0 — automation and memory consolidation: scheduled tasks, folder watchers, triggers
- v0.11.1 — isolation and review: one worktree per task, diff review before merge
- Scene bundle catalogue expansion pending review (office / education / data / content); provider configuration packs and domestic-API templates
- Declarative panels and agent-generated adaptation templates (deeper GUI adaptation)
- macOS support (Windows first)
- Growing the plugin ecosystem together (SkillHub and the extension ecosystem communities)

---

# 路线图（中文）

## 进行中 · v0.10.0 任务指挥台与记忆指令

- 任务指挥台：与项目、会话并列的独立顶级区域，承载多步骤任务——每一步各自指定项目（可跨项目）；由你选的分派模型拆步并复核结果；执行者在常规会话里干活；三档审批（全托管 / 智能审核 / 人工审核）决定谁来答复执行者的询问。在「会话」页签用一句话发起，或在「看板」页签填表单；方案以卡片留在会话里、可以调整；「需要你处理」集中放着等你拿主意的事；很久没有进展的步骤标为「疑似卡住」并呈报，出状况的步骤先由分派者判断怎么处置（次数有上限），拿不定的才转给你；应用重启后被打断的步骤自动接着跑
- 任务批次：做完一批，在已经发生的事情之上安排下一批——分派者出方案、你确认对账、新步骤带着前情
- 记忆与指令：长期记忆是 Markdown 文件，分全局层与项目层，各层概览注入对话；个性化指令每轮生效；会话内可钉住重要片段；脚本与智能体可用 `jishu-cli memo` 在命令行读写记忆
- 会话页：长命令卡默认折成三行（展开看完整命令，选择会记住）；git 分支徽标，切换 / 新建 / 拉取（本项目有回合在跑时先不放开）；标签栏末尾的「+」切到某个项目或打开新目录
- 思考等级按会话隔离，默认值按模型设；扩展可以关掉，随包的也能关（只有智能体本体不能关）
- 关闭到托盘：首次关闭先问、可以记住（以后在设置里改）；退出保护在退出前列出还在跑的东西
- 智能体引擎合并 pi 上游 v1.7.0（fork 从 1.5.0-15 升到 1.7.0-15）

### 已发布 · v0.9.8 安装体验与市场引导

- 插件装后引导卡与 GUI 适配入口（三源统一：装了什么、怎么开始用，一卡看全）
- 场景套装一键安装（编程、视频制作两个起步套装，勾选微调一次装齐）
- 插件市场数据启动即后台预拉取（弱网首开不空白）
- 按任务推荐插件——会话内、输入框上方、市场里三处触达
- + 号引用菜单与斜杠命令面板统一；上下文压缩不再受固定时限约束
- 会话搜索适配长对话：只显示命中的消息并高亮，双击结果即可进入完整会话
- 体验实测修复批（命令重试的最终呈现、并发安装、首启检测状态等）
- 发版后修复批：装载失败的扩展自动停用，不再让所有对话「连接中断」

## 近期 · v0.10.1 UI 规范与工作台形态

- 设计令牌（色板、字号、间距、圆角、阴影、动效，暗亮双主题）与第一版 UI 规范；新组件只引用阶
- 组件库对齐、状态补齐（默认 / 悬停 / 聚焦 / 禁用 / 加载 / 空态 / 出错）；高频面刷新——会话页、指挥台、记忆两页、能力中心、市场与插件中心
- 关键信息常驻：上下文水位环、用量与成本挂件（缓存保温花费单列）、指挥台角标、审批请求
- 自定义外观一版：主题色编辑器、三档界面密度、两档消息气泡样式
- 信息架构重审与键盘可达（Esc 关掉所有菜单与弹窗、Tab 顺序合理、快捷键一页可查）
- i18n 全量审计——英文界面不剩中文、中文界面不剩英文
- pi 1.7.0 的运行时能力露出来：缓存保温花费、重试 / 限流提示、完整输出没存下来的原因

## 远期

- v0.10.2 —— 指挥台持久化与护栏：系统通知、重启后续跑、预算熔断、无人值守审批策略
- v0.11.0 —— 自动化与记忆沉淀：定时任务、文件夹监听、触发器
- v0.11.1 —— 隔离与审阅：一个任务一个 worktree、合并前先审 diff
- 场景套装清单扩列待审定（办公 / 教育 / 数据 / 内容）；供应商配置包与国产 API 模板
- 声明式面板与 agent 自动生成适配模板（GUI 适配深化版）
- macOS 支持（Windows 先行）
- 插件生态共建（SkillHub / 扩展生态双源社区）
