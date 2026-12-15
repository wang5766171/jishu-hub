# Roadmap / 路线图

> 仓库内摘录版（中英双语）——完整版见产品文档《产品路线图》，发版时人工同步。

## Now · v0.10.1 UI Standards & Workspace Shape

- One design system across the app: tokens for color, type, spacing, radius and shadow; every high-frequency surface refreshed on a compact-workbench scale — sidebar, input area, message bubbles, tool cards, tab bar, command center, memory pages, capability center, market and plugin center; the title bar merged into the window frame, and the top-left corner rearranged (Manage renamed Settings; Appearance folded into the settings page, now five grouped sections)
- Session & task lists: archive (mark-only; archived items tucked into a collapsed “Archived” group) and multi-select with one-click archive / unarchive / delete; unfinished tasks can be deleted directly (cancelled first); the outer “Regular sessions” heading removed; sessions can be pinned
- Switch agents in place: one click on the session header hands the same session to another agent — earlier segments fold into per-agent groups, a switch card shows what was handed over (with the original session-record path), and a task step can be redone by a different executor
- Command center: the plan streams out in a single pass like an ordinary chat (board and chat launches share one backend path); executors unified or picked per step, visible on session cards and the task popup; the chat-tab launch page aligned with the board (execution settings, multi-select project scope, thinking level); the session header shows the model currently answering
- Decision info always visible: a per-turn cost widget by the input box with cache-warming cost listed separately; a “warming cost” tile in the usage board; four cost/loss notices (cache miss / warming / compaction / reasoning loss, off by default); retry countdowns and truncation reasons; tray tooltip and red badge for “Needs your attention”; approval requests surfaced wherever the session appears
- Custom appearance v1: theme wizard (accent, tint, light/dark — saved as your own theme), three interface-density levels, a Typography page for font size, scrim color
- Plugin recommendations rebuilt: off by default; project profiles (tech stack recognized from files, agent-supplied tags, editable in settings); startup pre-fetch for recent projects; recommendations matched to the project, with download counts shown instead of star ratings
- Session page: git Worktree per conversation (commands run in an isolated worktree, the main directory untouched); long messages fold with a full-message popover; external links open in the side web panel instead of hijacking the window
- Information architecture & keyboard: settings in five groups, a one-page shortcut list, Esc closes every menu and dialog, focus outlines only for keyboard users
- Agent engine merged with pi upstream v1.8.0 (fork 1.7.0-15 → 1.8.0-15); engine process renamed jishu-engine.exe so “kill all node” no longer takes it down
- Fix batch from dogfooding: guiding messages lost or swallowed, whole-window freeze entering the command center, text typed right after sending being wiped, question cards unanswerable after switching pages, project memory written to the wrong layer, currency symbols on usage amounts, removed projects not coming back, project tabs pointing at deleted sessions, …

### Released · v0.10.0 Task Command Center & Memory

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

## Next · v0.10.2 Command Center Persistence & Guardrails

- Task progress system notifications: done / needs your attention / possibly stuck / failed — system notifications with the window hidden or in the foreground; click through to the task; per-task do-not-disturb
- Restart recovery & resume: restore the last-viewed task and tabs after a restart; interrupted steps resume with one click, carrying prior context (no full-auto resume by default)
- Honest “stops when the machine stops”: warn before quitting with tasks running; after wake-from-sleep a self-check marks interrupted steps
- Budget circuit breaker: per-task token / cost / time limits; on breach, auto-pause and report for resume-or-stop; the cost basis includes cache-warming spend
- Lightweight task templates: goal + project scope + approval tier saved as “common tasks” and brought into new tasks in one click
- Unattended approval policy: default tier and safety fallback when nobody is at the keyboard (high-risk operations denied by default)
- Watchdog proactive notices: approval timeouts, budget near threshold, possibly-stuck steps
- Tech foundation batch 2 (desktop shell)

## Later

- v0.11.0 — automation and memory consolidation: scheduled tasks, folder watchers, triggers
- v0.11.1 — isolation and review: one worktree per task, diff review before merge
- Scene bundle catalogue expansion pending review (office / education / data / content); provider configuration packs and domestic-API templates
- Declarative panels and agent-generated adaptation templates (deeper GUI adaptation)
- macOS support (Windows first)
- Growing the plugin ecosystem together (SkillHub and the extension ecosystem communities)

---

# 路线图（中文）

## 进行中 · v0.10.1 UI 规范与工作台形态

- 一套设计规范贯穿全应用：色板 / 字号 / 间距 / 圆角 / 阴影的令牌层；高频面按「紧凑工作台」重刷——侧栏、输入区、消息气泡、工具卡、标签栏、指挥台、记忆两页、能力中心、市场与插件中心；标题栏与窗口融合，左上角重排（「管理」改名「设置」、「外观」并入设置页，设置归五组）
- 会话列表与任务清单：归档（只打标记，收进清单底部默认收起的「已归档」）与批量选择（一键归档 / 取消归档 / 删除）；没结束的任务可直接删除（先自动取消）；去掉「常规会话」外层标题；会话可置顶
- 会话里直接切换智能体：会话头一键换人，会话还是那一个，上一家的历史折叠成组；切换说明卡可看交接内容（带原会话记录的路径）；任务某一步可「换执行者重做」
- 任务指挥台：出方案像普通对话一样一段说完（看板与会话发起同一条后台路径）；执行者可选统一或分步指定，会话卡片和任务弹窗看得出每一步是谁；会话发起页对齐看板（执行设置、项目范围多选、思考等级）；会话头显示正在回答的模型
- 关键信息常驻：输入框旁的回合花销挂件（保温花费另列一段）；用量看板「保温花费」单列一格；四类花费提示（缓存未命中 / 保温 / 压缩 / 推理丢失，默认关）；重试倒计时与截断原因；托盘悬停提示与红点看「需要你处理」；审批请求多处可见
- 自定义外观一版：主题向导（强调色 / 染色 / 明暗，可存成自己的主题）、界面密度三档、「排版」页字号、遮罩颜色
- 插件推荐重做：默认关闭；项目画像（文件认技术栈、智能体补标签、可查看修改）；启动后替最近项目预取；按项目匹配、宁缺毋滥，显示下载量、不再显示星级
- 会话页：git Worktree（一个对话一个独立工作树，主目录不动）；超长消息折叠 +「完整消息」浮层；外站链接在侧边网页面板打开
- 信息架构与键盘：设置五组、快捷键一页可查、Esc 关所有菜单与弹窗、键盘操作才显示焦点框
- 内置智能体引擎合并 pi 上游 v1.8.0（fork 1.7.0-15 → 1.8.0-15）；引擎进程改名 jishu-engine.exe（「结束所有 node」不再误杀）
- dogfooding 修复批：引导消息丢失、进指挥台整窗卡死、发送后接着打的字被清、提问卡切页后答不了、项目记忆写错层、用量金额符号、移除的项目加不回来、项目标签点到已删会话等

### 已发布 · v0.10.0 任务指挥台与记忆指令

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

## 近期 · v0.10.2 指挥台持久化与护栏

- 任务进度系统通知：完成 / 需要你处理 / 疑似卡住 / 失败——窗口隐藏与前台都发；点击深链到该任务；按任务「不再打扰」
- 重启恢复与续跑：重启后恢复上次看的任务与页签；中断的步骤一键「续跑」（带着前情）；默认不做全自动续跑
- 「关机即停」如实提示与唤醒自检：退出 / 关机前有任务在跑先提示本地运行、关机即停；休眠唤醒后状态自检，断掉的步骤标出来
- 预算熔断：任务级 token / 成本 / 时长预算，超限自动暂停并呈报「续跑 / 终止」；成本口径含缓存保温花费
- 轻量任务模板：「常用任务」保存 目标 + 项目范围 + 审批档，新建任务一键带入
- 无人值守审批策略：人不在场时的默认档与安全兜底（高危操作无人在场默认拒），与三档审批的关系写成矩阵
- 看护主动通知：待审批超时 / 预算接近阈值 / 疑似卡住——主动通知加指挥台角标
- 技术底座升级第二批（桌面外壳）

## 远期

- v0.11.0 —— 自动化与记忆沉淀：定时任务、文件夹监听、触发器
- v0.11.1 —— 隔离与审阅：一个任务一个 worktree、合并前先审 diff
- 场景套装清单扩列待审定（办公 / 教育 / 数据 / 内容）；供应商配置包与国产 API 模板
- 声明式面板与 agent 自动生成适配模板（GUI 适配深化版）
- macOS 支持（Windows 先行）
- 插件生态共建（SkillHub / 扩展生态双源社区）
