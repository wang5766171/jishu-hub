# Roadmap / 路线图

> 仓库内摘录版（中英双语）——完整版见产品文档《产品路线图》，发版时人工同步。

## Now · v0.10.3 Dispatcher as the Unified Control Hub

- The task command center reworked around one idea: the dispatcher is your control hub — you talk only to it, it picks an executor for every step (the one you named → what you said before → recommendations from past records → default), tags agents as it goes and learns who is good at what; every exchange with executors is visible, and anything that needs your decision comes to you as a question card. Plus a round of post-install fixes (sessions, settings, floating window, plugin market, the to-do and memory plugins) and a deletion safety baseline
- Dispatcher and executors: the “unified / per-step” setting is gone — every step says “Executor: X” and can be switched before it starts; exchanges (dispatch, results, reviews, rework, blocked, your answers, plan adjustments, next-batch planning) become collapsed cards in the dispatcher conversation and on the board's activity feed; the right-hand “Needs your attention” panel is replaced by a badge that lands in the task's dispatcher conversation
- Steps and task list: a later step can reuse an earlier step's session (or be cloned from it); task list right-click gains “Floating window”, “Add to group” (up to 5 groups, shown at the top of the list) and “Rename” in place
- Mid-run plan adjustment is safer: only changed steps are touched, a running step is never torn down, rejected adjustments go back to the dispatcher (up to two rounds) and the impact is confirmed before landing; the watchdog tells “still running” from “stuck”, an interrupted step is “stopped” rather than “failed”, and every completion — also after adding a batch — gets a briefing; the plan card, task card and board share one look (completed batches fold, running steps breathe); a global cap on simultaneous dispatcher requests prevents rate-limit storms
- Sessions: switching a project tab shows the list first; a folder you add counts as a project right away; long-conversation navigation measures real heights and “scroll to bottom” keeps following; compaction keeps its divider; loading draws skeletons and startup is one continuous loading page; drafts include attachments; a new session inherits the last thinking level
- Plugins: a switched-off extension is really off; the to-do panel opens by itself with sub-agent to-dos and a right sidebar to watch a sub-agent; the plugin market reads Jishu Hub's own registry (Gitee → GitHub → local cache → bundled snapshot) sorted by weekly downloads; skill deployment no longer reverts your updates or deletes copies you placed yourself; external links open in the side web panel as an independent browser window; bundled extensions are pinned to engine-compatible versions, “Check for updates” stays within the allowed range, and “Uninstall update” restores the bundled version
- Memory, settings & UI: a “Memory trace” block and a per-session injection log that jumps to the session; the session header's top-right keeps three buttons and moves the rest into a “…” menu; saved themes can be edited and duplicated; the settings sidebar fits 16 items at 1440×900 with a full-width content area; every context-menu item has an icon; section headers keep their action next to the title; the floating window follows the theme and shows the latest line while thinking
- Deletion safety baseline: recursive deletes go through one gate — only inside declared roots, links never followed, over a threshold it asks first, and by default to the Recycle Bin

### Released · v0.10.2 Refinements & Task Mode Rework

- A polish release: no new headline features — existing features completed and daily friction removed
- Task command center reworked around the dispatcher as the controller: the plan folds into a floating capsule that expands above it; every step is a card showing its executor and model, and small changes (add / edit / reorder / delete a step, swap a step's agent or model) are made right on the card — no re-clicking “execute” afterwards; plan revisions are kept as versions with continuous step numbering; tell the dispatcher to continue, hold, skip or redo a step; when a task finishes, the dispatcher session receives a briefing; plans are no longer capped at six steps, independent steps run in parallel, and task sessions no longer offer the read-only access tier
- On startup the command center no longer runs anything on its own: steps that were executing at shutdown are marked “Interrupted” with a red dot and wait for you to advance or retry them; the “retry after restart” setting is gone
- Model selection simplified: the model picked in the input box is used for this conversation and becomes the default for new ones — the “default model” setting is gone; provider setup is pick a provider → paste the key → Apply; thinking levels follow each model's own capabilities
- Worktree rebuilt as a mode: turning it on no longer creates and locks one tree — the agent creates, switches and removes working trees itself, and in tasks the dispatcher assigns a tree to each step
- Plugin installs visible and self-healing: an “Installing” line with elapsed time and the current stage; installs of the same package are serialized; the bundled extensions are checked at every startup, and a corrupted one is reinstalled
- Session page: a copy button on code blocks; file-change rows carry Review / Open plus a dropdown (open, reveal in Explorer, copy absolute / relative path); export the raw session files or reveal them in Explorer; a tab-bar right-click menu; long user messages open their full text from anywhere on the bubble
- Lists and memory: the session list updates in place; project memory can be added straight from “Memory & Evolution” with a searchable project picker; input drafts survive project switches
- Fix batch: launching a task no longer flashes a second “on its way” state and the first message no longer disappears; launch-form settings survive tab switches; the project-scope search ranks name matches first; two floating panels no longer show at once; deleting a task that just finished no longer errors

### Released · v0.10.1 UI Standards & Workspace Shape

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

## Next · v0.10.4 (planned candidates, not yet opened)

- Agent engine upgrade to pi upstream v1.12.0 (research done: the hub's lifelines show zero diff, the fork's own additions are not replaced upstream; includes the evaluation of pi-subagents 0.91.0's nine-tool shape); target version and ordering are pending
- Built-in extensions × engine compatibility management: a compatibility matrix, a checklist to run on every engine upgrade, and pin linkage so bundled extension versions move in step with the engine
- A per-task engine channel for the dispatcher: the dispatcher's exchanges with the engine (reviews, reasoning, tool traces) move into a dedicated channel per task and the main session keeps only your conversation and a summary card; three decisions pending (channel visibility, plan-card / batch-card form, migration of existing tasks)
- Long conversations return to where you left: switching away and back restores the exact scroll position
- Engine launch errors surfaced in plain language (launch failures and model-config validation errors are no longer swallowed)
- Test-coverage gaps from the v0.10.3 full run to be closed in the v0.10.4 full run (long-command data setup, GUI verification of the extension toggle, floating-window error states)
- Project management moves to GitHub issues (one per requirement, milestone = version, commits reference issues)

## Next · v0.11.x Connection Layer (Onboarding Capability)

- v0.11.0 — stability foundation: the first of the connection-layer series; the goal of this one is that connections stop dropping, messages aren't lost and nothing executes twice — a spawned agent's identity is recorded and “dead” is only ever declared from hard evidence, a proper stop ladder, bounded framing with real backpressure, a unified handshake timeout, a persisted receipt for the first message, idle sessions hibernate instead of being silently recycled, errors are classified into types, and a send result of “unknown” never auto-resends; exit criteria: the four agents behave identically across line drops, killed processes, long idle and hub restarts
- v0.11.1 — declarative onboarding & first presets (onboard an agent with one declaration; the first three presets)
- v0.11.2 — full onboarding (adapter-code plugins, agent-written adapters, registry one-click)
- v0.11.3 — persistence & convergence (sessions survive hub restarts; the four agents converge on one abstraction)

## Later

- Command-center persistence & guardrails as its own version right after the v0.11.x series: task-progress system notifications, resume-after-restart UX, budget circuit breaker, unattended approval policy
- v0.12.0 — automation and memory consolidation: scheduled tasks, folder watchers, triggers
- v0.12.1 — isolation, review and customization: one worktree per task, diff review before merge, declarative panels, deeper GUI adaptation
- Scene bundle catalogue expansion pending review (office / education / data / content); provider configuration packs and domestic-API templates
- macOS support (Windows first)
- Growing the plugin ecosystem together (SkillHub and the extension ecosystem communities)

---

# 路线图（中文）

## 进行中 · v0.10.3 主智能体作为统一控制中枢

- 任务指挥台围绕一个想法重做：分派者就是你的控制中枢——你只和它打交道，它给每一步配执行者（你点名的 → 你以前说过的 → 按过往记录推荐 → 默认）、顺手给智能体贴标签、越用越知道谁适合干什么；它和执行者的每一次往来你都看得到，需要你拿主意的事以提问卡交到你面前。另收进一批装包后的体验修正（会话、设置、悬浮窗、插件市场、待办与记忆两个内置插件）和一条删除安全基线
- 分派者与执行者：「统一执行 / 分步指定」设置去掉——每一步直接写「执行：X」，没开始就能换；往来（派活、结果、复核、返工、受阻、你的答复、调整方案、安排下一批）在主会话和看板动态里成折叠卡片；右侧「需要你处理」面板换成角标、点进去落任务的主会话
- 步骤与任务列表：后面的步骤可以沿用前面某一步的会话（或从它克隆）；任务列表右键加「悬浮窗口」「加入分组」（最多 5 组、列表最上方）和原地「重命名」
- 执行中调整方案更稳：只动改了的步骤、在跑的不拆、没过的退回分派者改（最多两轮）、影响面先确认；看护分清「还在跑」和「卡死」，打断是「停住」不是「失败」；每一次完成（包括加批后再完成）都有汇报；方案卡、任务卡、看板三处同一套（已完成批次折叠、进行中步骤呼吸点）；请主智能体的请求有全局上限，不再限流风暴
- 会话：切项目标签先出列表；新加的目录立即算项目；长会话导航先量真实高度、「滚到底」贴底跟随；压缩保留分隔线；加载画骨架、启动只有一个连续加载页；草稿含附件；新会话继承最近选的思考等级
- 插件：关闭是真的关；待办面板自动弹开、子智能体的待办进面板、右侧侧边栏看它的过程；插件市场读机枢自己的清单（Gitee → GitHub → 本地缓存 → 随包快照）按周下载量排；技能分发不再冲回你的更新、不删你自己放的副本；会话里的外站链接在侧边网页面板里以独立浏览器窗口正常显示；内置扩展钉在引擎兼容的版本上，「检查更新」只到允许范围，「卸载更新」装回随包版本
- 记忆、设置与界面：「记忆追踪」块与按会话的注入记录（点行进会话）；会话页右上角只留三个按钮、其余收进「…」菜单；自己存的主题可编辑、可复制；设置页左栏 1440×900 下 16 项全看得见、内容区全宽；右键菜单每项带图标；区块标题行的操作紧跟标题；悬浮窗跟主题走、思考时显示最新一行
- 删除安全基线：递归删除只走一个入口——只删声明范围内的、链接不进入、超阈值先问、默认进回收站

### 已发布 · v0.10.2 体验打磨与任务模式重做

- 小版本，不加新的大功能：把已有的功能完善好、把日常用着硌手的地方理顺
- 任务指挥台按「分派者是总控」重做：方案收成一颗悬浮胶囊，点开在胶囊上方展开；每一步是一张卡，写着这一步的执行智能体和模型，加一步、删一步、挪顺序、换智能体或模型直接在卡上改，改完不用再点「执行」；方案按一版一版留记录，步骤编号连续；可以吩咐分派者让某一步接着做、先放一放、跳过、重跑；任务做完，分派者的会话里收到一份简报；拆方案不再限六步，没有先后关系的步骤同时执行；任务的会话不再提供「只读」这一档
- 应用启动后指挥台不再自动执行任何事：停机时还在执行的步骤标「已打断」、带红点，等你推进或重试；「重启后自动重试」这个设置去掉了
- 模型选择简化：输入框里选的就是这一次用的，也是以后新会话的默认——不再有「默认模型」设置项；配渠道是 选供应商 → 贴密钥 → 应用；思考等级跟着模型自己的能力走
- Worktree 改成「工作树模式」：打开不再建一棵树锁死，建几棵树、在哪棵里干活由智能体自己定；任务里分派者给每一步分好树
- 插件安装看得见、会自愈：安装中显示已用时和走到哪一步；同一个包同时只装一个；内置的扩展包每次启动都核对，装坏了自动装回
- 会话页：代码框有「复制」按钮；文件改动清单每一行带「审查」「打开」和下拉菜单（打开、在资源管理器中定位、复制绝对路径、复制相对路径）；能导出会话原始文件、定位原始目录；项目标签有右键菜单；超长消息整条可点开、按原文显示
- 清单与记忆：会话列表就地刷新；「记忆与进化」里直接给项目添加记忆，选项目能搜索；切项目草稿不丢
- 一批修复：发起任务不再先闪一种「发起中」的样子、那句话不再消失；发起页的设置切页签不丢；项目范围搜索名字对得上的排最前；右上角不再同时挂两个小功能；删恰好刚结束的任务不再报错

### 已发布 · v0.10.1 UI 规范与工作台形态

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

## 近期 · v0.10.4（候选，未开版）

- 智能体引擎升 pi 上游 v1.12.0（调研已完成：机枢生命线零差异、fork 自研面官方均不能替代；含 pi-subagents 0.91.0 九工具形态评估）；目标版本与排法待定
- 内置扩展 × 引擎兼容性管理：兼容矩阵、每次升引擎要跑的检查清单、钉版联动——升引擎时内置扩展钉的版本跟着核
- 每任务一条引擎通道：分派者与引擎的往来（复核、思考、工具流水）旁路到任务专属通道，主会话只留对话与摘要卡；三件待裁（通道可见性、方案卡 / 批次卡形态、老任务迁移策略）
- 长会话返回位置恢复：在哪离开的，回来就回到哪
- 引擎起不来的报错用人话透出（拉起失败与模型配置校验失败不再被吞）
- v0.10.3 版本全量留下的测试覆盖缺口在 v0.10.4 版本全量补齐（长命令造数、扩展开关的界面验证、悬浮窗出错态）
- 产品管理方式落到 GitHub issue（一需求一票、milestone = 版本、提交关联 issue）

## 近期 · v0.11.x 底层接入系列

- v0.11.0 —— 底座与稳定性：底层接入系列的第一版，目标是连接不再断、不丢消息、不重复执行——拉起的智能体身份落盘、「已死」只认硬证据、像样的停止阶梯、有界分帧与真背压、握手超时统一口径、首条消息有落盘回执、空闲会话改休眠而不是被悄悄回收、错误按类型分、发送结果「未知」绝不自动重发；出口：四家智能体在断线 / 进程被杀 / 长时间空闲 / 应用重启四类场景下行为一致
- v0.11.1 —— 声明化与首批预置（一份声明接一个智能体；首批三家预置）
- v0.11.2 —— 全量接入（代码适配器插件、智能体对话产出适配器、注册表一键接入）
- v0.11.3 —— 持久与收敛（应用重启后会话可恢复；四家收敛到统一抽象）

## 远期

- 指挥台持久化与护栏（紧跟 v0.11.x 系列之后单独一版）：任务进度系统通知、重启后的续跑体验、预算熔断、无人值守审批策略
- v0.12.0 —— 自动化与记忆沉淀：定时任务、文件夹监听、触发器
- v0.12.1 —— 隔离、审阅与定制深化：一个任务一个 worktree、合并前先审 diff、声明式面板、GUI 适配深化
- 场景套装清单扩列待审定（办公 / 教育 / 数据 / 内容）；供应商配置包与国产 API 模板
- macOS 支持（Windows 先行）
- 插件生态共建（SkillHub / 扩展生态双源社区）
