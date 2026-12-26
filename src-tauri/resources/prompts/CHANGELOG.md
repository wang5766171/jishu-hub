# 内部提示词版本台账

话术正文存放本目录（一文件一话术，`{{占位符}}` 由注入方代码填充），版本登记在
`src-tauri/src/agent/internal_prompts.rs` 的 `PROMPT_*` 常量。

**改话术的流程**：改文件 + 版本号 +1 + 此处追加一行变更记录。
注入标记对（`<JISHU-TOOL-PLUGINS>` / `<JISHU-MCP-HINT>` / `<JISHU-IMAGE-DISPATCH>` / `<JISHU-EXEC-CONTRACT>` /
`<JISHU-EQUIP-CATALOG>` / `<JISHU-SESSION-PINNED>` / `<JISHU-MEMORY-GUIDE>` / `<JISHU-TASK-TALK>`，v0.9.5 起统一大写横线规范）不随话术版本变化——回放剥离按标记匹配，全部
历史版本一并剥净，无需为旧版本保留剥离分支。

## 台账

- 2026-12-26 v0.10.3 需求3 批次07 反馈（复核结论里的 release 写数字被整份拒掉、暂缓步骤没放出来）：
  task-review v4（release 的例子改成字符串数组 `"release": ["17"]`、写明「序号或 id，字符串或数字都认」，
  只教一种写法——与解析口径对齐：`VerdictDoc.release` 改用 depends_on 同一个 `string_or_vec`，数字 /
  字符串 / 单值都认；结论解析失败时追问带字段原因（serde 原话）并打一行带任务号的日志）。
- 2026-12-26 v0.10.3 收口并版（需求3 批次05 + 批次06 两支各把 task-replan 升到 v7，合入时并成 v8）：
  task-replan v8（两边的 v7 规则全部保留：规则 7 session 四种写法与「没开跑的不能沿用 → depends_on +
  开新会话」来自批次05；规则 2「保留的步骤 id 写方案 id」、规则 3「在跑默认不打断 / restart」、规则 5
  删「或完整 id」来自批次06；正文逐字不变，只并版登记）；对照样本四张按并版后渲染重出。
- 2026-12-26 v0.10.3 需求3 批次06 反馈（调整方案落地：认完整 id、对不上退回、在跑默认续跑、影响面先确认）：
  task-replan v7（【当前方案】每步列方案 id（代码填）；调整规则 2 写「保留的步骤 id 写它的方案 id」、
  规则 3 写「在跑的内容变了默认不打断、要停下重来写 restart」、规则 5 删掉「或完整 id」；输出格式
  样例带 restart）；新增 task-replan-confirm v1（落地前影响面确认考卷：四个计数 + 要停掉的在跑步骤，
  答 land / drop）。
- 2026-12-25 v0.10.3 需求3 批次05 反馈（调整方案失败的处理：只进会话卡、自动重试、退回原因给建议）：
  task-replan v7（调整规则 7 写全 session 的四种写法——序号 / 方案 id / 批内方案 id / 完整 id，
  并写明「没开跑的不能沿用 → 依赖进 depends_on、自己开新会话」）；task-reasons v3（沿用族退回原因
  各带「建议改成什么」：沿用 → depends_on 接在它后面 + session 写 "new" 开新会话、项目 / 执行者不符
  → 换源头或开新会话、认不出 → 四种写法各给例）；新增 task-replan-retry v1（调整没成时交回主会话
  请它改了再交的说明，`{{reason}}`，话术包 `<JISHU-TASK-REPLAN-RETRY>` 标记对）。
- 2026-12-24 v0.10.3 需求3 批次02 反馈（方案步骤的 model / provider 要么生效要么报错）：
  task-split-rules v4（拆分要求加第 7 条：provider / model 成对写、没点名不写、写错退回；
  划树顺延第 8 条）；task-plan-format v3（样例带 provider / model 两个字段）；task-batch v5
  （安排要求加第 8 条 + 样例带字段）；task-replan v6（调整规则加第 8 条 + 样例带字段 +
  括注「没点名就不要写」）。
- 2026-12-24 v0.10.3 需求2 后半（「问」的工具接提问卡）：task-escalate v3（不再「转述 + 放处理面板」
  ——主智能体自己用提问工具出卡、带建议，拿到用户答复后回 `decision` 决定格式；新增裁剪片段
  `{{#high_risk}}`（全托管高风险说明 + `{{category}}`），高风险同卷）；task-handle v4（加「把事带到
  用户面前」的问人规矩与人工审核档说明片段 `{{#manual_review}}`）；新增 task-rule-ask v1
  （判定规则·先问用户，三种情形各引用一次）。
- 2026-09-30 v1 全量建立（mcp-hint / image-dispatch / tool-header / exec-contract）
  ——话术自 chat.rs / tool_plugin.rs / orchestrator execute.rs 代码内迁出，内容
  逐字不变（exec-contract 同格式换标：[JISHU-PROMT:开始/结束] 配对块前缀 →
  <JISHU-EXEC-CONTRACT> 后缀块）。同日注入位置由用户消息前缀改为后缀追加
  （用户裁决）。
- 2026-09-30 标记格式统一为 `JISHU-` 大写横线（`<JISHU-TOOL-PLUGINS>` /
  `<JISHU-MCP-HINT>` / `<JISHU-IMAGE-DISPATCH>` / `<JISHU-EXEC-CONTRACT>`，与
  `[JISHU-TASK:` 同族）；历史格式（小写连字符标记、legacy 纯行/配对块）剥离
  兼容按用户裁决整体移除。
- 2026-10-01 mcp-section v1 全量建立（三轮评审 C15）：工具块内 MCP 服务小节
  正文自 tool_plugin.rs 代码内迁出（内容随迁修正「为名干」笔误 →「名字以
  `{}__` 为前缀的」）；占位符 {{display_name}}/{{plugin_id}}。
- 2026-09-30 mcp-hint v2：注册名描述如实化（「已注册的 `插件id__` 前缀工具
  可直接调用」在 pi 侧与实际注册名 `jishu-hub_插件id__工具` 不符——同日识图
  实测 Tool not found 即此因；改为「以 hub_mcp_list 返回的名称为准，不要
  自行拼接猜测」）。同日识图路由配套：点名的识图工具改用 pi 可见名并内联
  参数 schema（image-dispatch 模板骨架未动，仍 v1——子句在 chat.rs 代码侧
  合成）。
- 2026-09-30 识图路由默认不点名（用户裁决）：「mcp 识图工具」配置为空 →
  空集，发现交给 agent 经 mcp 搜索 / hub_mcp_list 列表自选；插件 manifest
  的 vision_tools 声明降级为显式配置的短名补全字典，不再自动全量点名
  （原「声明全集」回退 = 隐性绑定具体识图插件，其他用户未必使用）。
- 2026-10-11 image-dispatch v2：路由判定准则显式化——客观转述走 MCP、理解
  推理走 subagent，拿不准倾向分析；话术一标注客观转述类、话术二标注理解
  推理类（含单图分析场景）。收紧「单图但要求分析」被误判成简单识别而走
  MCP 的模糊带。
- 2026-11-22 equip-catalog v1：初版——「可装装备目录」注入块随消息后缀
  追加（标记 `<JISHU-EQUIP-CATALOG>`，登记进回放剥离链），正文只推目录内
  清单，并给出推荐块 `<JISHU-EQUIP-RECOMMEND>` 的输出格式与自律原则。
- 2026-11-22 equip-catalog v2：话术用词「装备」改「插件」（与插件中心、插件
  市场的叫法一致），标题改为「可装插件目录」。
- 2026-11-22 equip-catalog v3：目录之外可以现查第三方——任务需要而目录里
  没有的能力，可联网查技能市场与扩展生态，确认后写进推荐块（技能用
  `skillhub:<slug>`，扩展用 `pi:<源>`，理由里注明来源）；只做必要确认、
  不逐一试用，信不过的不推。
- 2026-11-29 exec-contract 退役（v0.10.0）：任务节点执行契约话术随现有任务
  实现（含执行引擎）整体清除——话术文件 `exec-contract.md` 删除、版本登记
  移除，不再注入。注入标记对 `<JISHU-EXEC-CONTRACT>` 与回放剥离分支
  **保留**：清除之前落盘的会话日志里仍有这种块，回放必须照常剥净。
- 2026-11-29 记忆与指令体系话术 v1 全量建立（v0.10.0 需求1）：
  memory-guide（记忆引导块，标记 `<JISHU-MEMORY-GUIDE>`，四种裁剪形态由
  memory_inject 按占位符与 `{{#overview}}…{{/overview}}` 裁剪片段拼装）、
  session-pinned（会话钉住块，标记 `<JISHU-SESSION-PINNED>`）。两条补发状态行
  （memory-guide-resend / session-pinned-resend）与「无记忆只有指令」形态的
  说明行（memory-guide-empty-note）原为 memory_inject.rs 里的代码常量，按
  话术文件化纪律（DEVELOP_READ §7.5）迁入本目录并各自登记——改措辞走「改
  文件 + 版本号 +1 + 本台账追加一行」，不再动代码。两个新标记对同步登记进
  回放剥离链。同批修正「无记忆只有指令」形态：此前只留说明行、丢掉使用规则，
  「可按上述规则创建」没有指代对象；现改为 小节标题 → 说明行 → 使用规则五条
  （第 1 条去掉只对概览成立的片段、两个根都给）→ 用户指令。
- 2026-12-05 任务指挥台「和主智能体商量」话术 v1 全量建立（v0.10.0 终审
  Z-P1-8）：人在常规会话页里和分派者（主智能体）说话时，用户消息后面附一段
  说明块（标记 `<JISHU-TASK-TALK>`，v0.10.0 公司实测反馈轮引入）。它的措辞
  原先内联在 `command_center/talk.rs` 里，没登记也没台账（本版改了两次、这里
  零记录）。按话术文件化纪律（DEVELOP_READ §7.5）迁入本目录，**内容逐字不变**：
  task-talk-opening（第一句）、task-talk-how-to-answer / task-talk-how-to-answer-tool
  （【怎么回答】两种措辞：回复最后写动作块 / 调用 jishu_action 工具）、
  task-talk-start（任务还没有方案时的起手规则，第 2、5 条留两个占位符）、
  task-talk-plan-step-text / -tool（第 2 条）、task-talk-asked-text / -tool
  （第 5 条）。两种措辞 × 三种任务状态渲染出来的整块各留一份对照
  （`command_center/tests/fixtures/task-talk/`），拼回去一字不差有用例守。
- 2026-12-11 task-talk 五件 v2（v0.10.1「出方案改成一段」第三段）：方案改成主智能体在
  对话里一轮直接交**完整方案**（引擎当场校验、落地），起手规则随之改写——
  task-talk-start（第 2 条改为「一次交齐 acceptance + title + steps」、第 5 条同步、
  去掉「不带动作块」改「不交动作」、末尾新增占位符 `{{plan_brief}}`：出方案要用的
  材料和要求，由 `command_center::talk::plan_brief_block` 拼装——【可用项目】【拆分要求】
  【每一步怎么写】与考卷提示词同一份内容）、task-talk-plan-step-text / -tool（第 2 条
  改写：先写给用户看的话，再交完整方案，校验不过照原因改好重交）、task-talk-asked-text /
  -tool（第 5 条改写：答完直接交完整方案）。任务时间线第一句同步改为「任务已创建，主智能体
  正在准备方案」。
  两种措辞由接入层判定（这家智能体的运行时带不带工具），不随任务变。
- 2026-12-09 任务指挥台「和主智能体商量」话术补两条（v0.10.1 需求4「按步骤指定
  执行智能体」）：说明块里多一节【执行者方式】，按任务的执行者方式二选一——
  task-talk-executors-unified（统一执行者：用户要换某一步的执行者时怎么答、不动方案，
  占位符 `{{default}}`）、task-talk-executors-per-step（分步指定：用户叫它换它就换、
  没要求的不写、已指定的原样写回，占位符 `{{default}}`）。拼装方同上
  （`command_center::talk::talk_context_block_with`），六份对照随之一并更新。
- 2026-12-09 跨智能体会话共享话术 v1 全量建立（v0.10.1 需求6）：会话里切换智能体
  时，新一段的**第一条发出的消息**后面附一段内部提示词（标记
  `<JISHU-AGENT-HANDOFF>`，同步登记进回放剥离链）——到那一刻为止用户说过的话、
  上一个智能体回答的摘要、过程要点、会话记录文件的路径与规模。两种情形各一份：
  agent-handoff（接手别的智能体做过的会话；任务里某一步换人重做也用它，多出任务目标 /
  这一步的指令 / 用户不满意的地方 / 产出摘要那一段）、agent-handoff-return（切回自己
  之前做过的会话，说的是「它不在的这段时间里」的事）。取材、裁剪（E31）、按情形裁掉
  不出的片段都在 `session_handoff::prompt::render`；切回之前用过的智能体用第二份。
- 2026-12-09 equip-catalog v4（v0.10.1 需求5「插件推荐逻辑优化」，用户裁决
  Z1 / Z2 = A + 宁缺毋滥、项目打标）：① 目录不再恒附——只含按「当前项目标签 +
  这条消息」匹配出来的候选，块首多一行当前项目标签；新会话第一条消息明确要求
  对照项目评估一次（`{{turn_note}}`），之后只在有本会话没推过、没看过的新候选时
  才附；② 「自己去联网查技能市场网站」改成运行 `jishu-cli equip search <关键词…>
  --json`（hub 一次查完两处），并给找不到命令时的兜底写法（`{{cli_path_note}}`）；
  ③ 「一次 3~6 件为宜」改成「有几件推几件」，推荐要求第一条改成「只推贴合当前
  项目和这条任务的；拿不准或没有就不提，不为凑数」；④ 新增打标引导（片段标记
  `{{#project}}…{{/project}}`，只在真项目里成立、默认空间整段去掉），连
  `jishu-cli project tags add` 的写法一起给。拼装与判定都在 `agent::equip_catalog`。
- 2026-12-10 agent-handoff v2 / agent-handoff-return v2（v0.10.1 需求6，决策 D16 乙，
  用户原话「只写接力说明那份摘要，不写全文……接力内容得包含原会话文件路径，接手的智能体
  可以自行进行阅读」）：hub 不再把整段对话另抄成会话记录文件，`【会话记录文件】`一段
  （`{{record_path}}` / `{{record_chars}}` / 片段 `{{#record}}`）换成 `【原会话文件】`
  ——接手之前每一段是哪家智能体做的、它自己的会话记录在磁盘的什么地方、怎么读
  （`{{source_records}}` / 片段 `{{#records}}`）。各家的存法由适配器答
  （`SessionAdapter::session_record_location`：一个会话一个文件，或所有会话在一个
  SQLite 库里）；一段都答不出来时这一段整段去掉。其余几处「全文在会话记录文件里」
  一并改成「原会话文件」。
- 2026-12-14 memory-guide v2：两层里有一层还没有记忆时，这一层的行照样给、概览处写
  「（还没有）」（新增两个裁剪片段 `{{#global_empty}}`、`{{#project_empty}}`），两层的
  根目录也都给——以前空着的那一行整行去掉、根目录也不给，agent 手里只有另一层的路径，
  这一层的第一条记忆永远建不出来（公司实测：说了「当前这个项目」，还是写进了全局记忆）。
  使用规则第 4 条补一句：用户点名了「当前这个项目」的、或内容只对这一个项目成立的，一律
  写项目层，不要追加进全局层已有的主题文件。

- 2026-12-14 任务指挥台「引擎请模型做事」话术 v1 全量建立（30 件，内容逐字不变）：
  分派者轮次（考卷三合一：task-dispatch / task-replan / task-batch，复核 task-review，
  处置 task-handle，三档审批 task-decide / task-escalate / task-relay）、执行者轮次
  （task-executor 步骤指令、task-rework / task-follow-up / task-resume 短轮）、公共段
  （task-json-only、task-goal、task-projects、task-agents、task-split-rules、
  task-plan-format、task-completion-text / -tool、task-reminder-text / -tool、
  task-request、task-plan-brief）与步骤指令附注（task-note-retry / -restart-session /
  -restart-fresh / -resume / -redo / -redo-no-reason）。这些正文原先内联在
  `command_center/{prompts,batch_prompts,handle,engine,handoff}.rs` 的三十多个函数与
  常量里，按话术文件化纪律（DEVELOP_READ §7.5）迁入本目录；拼装收敛为
  `command_center::prompt_render::render` 一个实现（先裁剪片段、后填占位符，整卷模板
  不裁尾随空白——段尾换行是内容的一部分）加几个薄入口。每种轮次 × 分支组合各留一份
  搬前对照（`command_center/tests/fixtures/task-prompts/`，46 份逐字节有用例守）。
- 2026-12-14 task-completion-tool v2、task-reminder-tool v2：执行者的收尾约定只讲两条路——
  默认调 jishu_step_result 工具上报；工具报错重试一次，仍不成就改在回复的最后一行写
  STEP_RESULT 行。去掉「不要在回复里写 STEP_RESULT 行」（本来没提的事）和「老办法」
  （开发过程的说法）——用户 2026-12-14 公司体验反馈第 3 条；随包扩展 jishu-step-result
  的工具描述同句同改。对应的 9 份搬前对照按新话术更新（其余 37 份不变）。
- 2026-12-14 主智能体经 jishu_action 交来「给某一步补一句话」的回执 v1（3 件新增：
  task-receipt-instruct / -missing / -failed）：补的话改成当场就送给执行者、回执照
  实际结果说——以前先回「已交给引擎」、这一轮结束才去做，做不成（那一步已经做完）时
  原因只进任务的时间线，主智能体接着说「已经转给执行者了」（用户 2026-12-14 公司体验
  反馈第 7 条）。做成了的那句前面拼 `LEAD_ACTION_ACCEPTED`（读会话按这个开头认）。
- 2026-12-15 话术模板化第二步·去重（渲染结果逐字节不变，46 份搬前对照原样通过）：task-handle v2、
  task-executor v2；新增 4 个公共段 v1（task-rule-interrupt / task-rule-escalate / task-rule-instruct /
  task-executor-reply）。处置考卷里判定规则三变体重复的「打断」「交给人」「补一句话」三条、受阻与
  失败两种状况各画一遍的「执行者最后的回复」，执行者考卷里智能审核与人工审核只差四个字的一句，
  都改成引用公共段。只改模板与取料，不改任何一句的意思。
- 2026-12-15 话术模板化第三步·同族话术并成一份（渲染结果逐字节不变：46 份整卷对照、6 份说明块对照原样通过）：
  成对 / 成组的变体并进同一份话术、各留一个裁剪片段——task-talk-how-to-answer v2（并入
  task-talk-how-to-answer-tool）、task-talk-plan-step v1（并入 task-talk-plan-step-text / -tool）、
  task-talk-asked v1（并入 task-talk-asked-text / -tool）、task-talk-executors v1（并入
  task-talk-executors-unified / -per-step）、task-completion v1（并入 task-completion-text / -tool）、
  task-reminder v1（并入 task-reminder-text / -tool）、task-notes v1（并入 task-note-retry /
  -restart-session / -restart-fresh / -resume / -redo / -redo-no-reason）、task-receipt-instruct v2
  （并入 -missing / -failed）。新增公共段 task-choice-values v1（裁决与转述两份考卷里逐字相同的四个
  选项值），task-decide v2、task-escalate v2 引用它；task-request v2 里四个逐行占位符并成一个
  `{{approval_lines}}`。说明块（`<JISHU-TASK-TALK>`）的拼装也改走 `prompt_render::render`，不再对正文
  做字符串替换；模型回话的解析与方案校验从 `prompts.rs` 挪到 `reply_parse.rs`（名字按原路径转出）。
  另新增公共段 task-reasons v1（方案校验回给分派者的原因：步骤的项目不在可用项目清单里，任务限定 / 没限定
  项目范围两种说法各一个片段；原先内联在校验代码里）。只改模板与取料，不改任何一句的意思。话术文件 47 → 36。
- 2026-12-18 v0.10.2 需求15「任务指挥台逻辑优化」大调整提速（02 第 7 节）：
  task-projects v2（没限定范围时考卷里的项目清单带上限——任务已经用到的 + 最近用过的 30 个，
  没列出来的末尾一句「另有 M 个项目没有列出；要用别的目录直接写完整路径」）、task-replan v2
  （没改的步骤可以只写 `{"id": "s1"}`，解析时按当前方案展开）、task-talk-how-to-answer v3
  （交 replan 时 instruction 只写要点，不把整份方案抄进去；动作说明里的回执口径跟着第一笔的
  审批档规则走）。对照样本：task-prompts 三份 replan 整卷重出 + 新增 dispatch-unified-capped-projects
  一份，task-talk 六份说明块手工同步。

- 2026-12-19 v0.10.2 需求15 批次02「主会话的总控能力」：task-receipt-schedule v1 新增
  （九个调度动作的回执，做成 / 没做成各一句；`look` 的回执就是内容，不走这一份）。
- 2026-12-19 v0.10.2 需求15 批次02【自你上次看过以后】（02 的 14.1）：task-since-seen v1
  新增（那一段的抬头句，`{{lines}}` 是代码按时间线挑好的「- 」行）；task-replan v3、
  task-batch v2、task-review v2、task-handle v3 各加一个 `{{since_seen}}` 占位符——空着时
  渲染结果和上一版一字不差，task-prompts 的对照样本照 `rewrite_snapshot_fixtures` 重出。
  处置考卷（task-handle）同时把【这一步最近的动态】放开到每一种触发都带（14.3）。

- 2026-12-19 v0.10.2 需求15 批次02「主会话的总控能力」（02 的 15.1 / 14.1）：
  task-talk-how-to-answer v4（【怎么回答】加九个调度动作的写法与「什么情况用哪个」——
  小调度当场做、改任务方向大批重排照旧 replan、先看再动手；`look` 那一行只在带
  jishu_action 工具的措辞里，包在裁剪片段 `{{#tool}}` 中，文字路径明说做不到一问一答）、
  task-talk-opening v2（第一句后加【自你上次看过以后】那一段的读法：先读它再回答，
  里面说清的事不要再问用户一遍）。task-talk 六份说明块对照样本手工同步。

- 2026-12-19 v0.10.2 需求16「Worktree 模式」（02 第 2.4 节，D7 甲 / E30）：task-worktree v1
  新增（【Worktree 模式】那一段——开了模式的任务给主智能体的每一份话术都带：出方案时给每一步标
  worktree、树由引擎准备、合并留给集成的步骤、不要在 instruction 里写建工作树的命令）。
  task-dispatch v2、task-replan v4、task-batch v3 各加 `{{worktree}}` 占位符（没开填空，
  渲染结果和上一版一字不差）；task-split-rules v2 加 `{{#worktree}}`（划树那条规则）、
  task-plan-format v2 加 `{{#worktree}}`/`{{#plain}}`（样例行二选一）、task-replan / task-batch
  的输出格式样例同样二选一。task-executor v3 加 `{{#in_worktree}}` 工作地点前缀（在哪个树、
  哪条分支、从哪拉的）。task-notes v2 加 `{{#dirty_tree}}`（树里有上一次留下的没提交的改动，
  与六种情形的附注叠着用）。task-prompts 对照样本照 `rewrite_snapshot_fixtures` 重出，另加
  Worktree 模式开着的新样本。 task-plan-brief v2 加 `{{worktree}}` 占位符：主会话说明块里的
  【出方案的要求】与考卷带同一份 Worktree 材料（没开填空，渲染结果与上一版一字不差）。

- 2026-12-19 v0.10.2 需求15（决策清单 E59，真机 OT-7：主会话把「转一句话给执行者」答成了
  add_batch）：task-talk-how-to-answer v5——`continue` 那一项的说明里加「什么时候用哪一个」的
  引导句（给某一步带一句话 / 让它接着做，包括已做完再补一件事，都指 continue，正向描述、
  不写禁令），【规则】里对应那条同步改指 continue；同一句也写进随包扩展 jishu-lead-action.ts
  的工具描述（两处字面一致有对照用例钉着）。task-talk 六份说明块对照样本手工同步。

- 2026-12-19 v0.10.2 需求5（评审遗留·内部卫生）：成句的两处迁进模板——task-prior v1 新增
  （给执行者的【前情】首句，`batch_prompts::prior_context` 用）、task-step v1 新增（三档审批
  考卷共用的【正在执行的步骤】块头，标题与指令两行数据仍在代码里截断拼装）。渲染结果与迁前
  逐字节相同，task-prompts 的对照样本原样通过。同批记「数据行不迁」的口径：话术目录只收成句的
  固定文字；随档案变化的单行数据（「没有 XX」的兜底句、批次抬头、每步一行的摘要等）留在代码里
  拼，不入台账——它们不是话术，改它们不是改措辞。
- 2026-12-19 v0.10.2 需求5（评审遗留·内部卫生）：并档的版本号口径——几份话术并成一份、换了新
  id 时，新 id 的版本号**从并入内容的历史最高版本起步**，不从 v1 重新数（查版本锚点日志时能看出
  它带着以前的措辞变更）。照这一口径补账：task-completion 抬到 v2（并入的 task-completion-tool
  历史最高 v2）、task-reminder 抬到 v2（并入的 task-reminder-tool 历史最高 v2）。正文未动。
- 2026-12-19 v0.10.2 需求5（评审遗留·内部卫生）：task-talk 说明块补「分步指定」的整块对照两份
  （pending-perstep-text / -tool：分步指定 + 可选执行智能体 codex、opencode）——【执行者方式】的
  per_step 措辞和【出方案的要求】里「原样写这些 id 之一」那一行原先只有「包含某句」的断言，
  现在整块逐字节钉住；「除默认的之外没有别的可用执行智能体」那一形没有对照样本，改为整句钉死。
- 2026-12-19 v0.10.2 需求16（1.9 真机走查 WTM-1~3 全红：主智能体给每一步写了 `worktree: ""`，
  模式整个被空转）：task-worktree v2——`""` 那一项写明只给确实该在主检出做的那一步用（如最后的
  集成、合并与整体测试），不要因为目标里提到项目目录就给各步都选它；随包扩展
  jishu-lead-action.ts 的 steps 参数表补上 `worktree` 字段（不写或 "own" 独占、"share:<名字>"
  共用、"" 留给主检出做的那一步；旧 hub 的引擎对步骤里多出来的字段不报错，互配不炸）。
  task-prompts 的 Worktree 对照样本照 `rewrite_snapshot_fixtures` 重出。
- 2026-12-20 v0.10.2 需求16 第二步（02 第 1.2 / 1.3 节，D6 / E29）：worktree-turn-notice v1
  新增——开了 Worktree 模式的会话**每一回合**的告知（模式已开、此刻在哪、怎么换；标记对
  `<JISHU-WORKTREE-NOTICE>` 进回放剥离链，注入形态是用户消息的**前缀**，和别的块都不同）。
  还在主目录 / 进了树两种措辞（`{{#in_main}}` / `{{#in_tree}}`）；内置智能体指工具
  （`{{#tool}}`），第三方智能体给命令行的约定（`{{#cli}}`，02 第 4 节）；进树那句的「从哪拉」
  知道才说（`{{#has_base}}`）。
- 2026-12-20 v0.10.2 需求16（只审不改的评审 P0-1 / P1-2）：worktree-turn-notice v2——注入形态
  改回用户消息的**后缀**（v1 误做成前缀，违反架构文档「注入与标记的硬边界」；剥离按标记匹配，
  v1 时期落盘的前缀形态照样剥得掉）；加 `{{#switching}}`（占位符 `{{next}}`）——回合进行中
  插进来的那句告知照引擎此刻真实的目录说，换树的目的地只作为「下一回合起在工作树 X」带一句。
  措辞选版（`{{#tool}}` / `{{#cli}}`）在代码侧同时加了随包扩展启用状态的判定，话术本身不变。
- 2026-12-20 v0.10.2 需求16（prompt-inline 守卫分流）：工作树工具（jishu_worktree）各动作回给
  智能体的话从代码内联迁入话术目录——worktree-tool-created / worktree-tool-listed /
  worktree-tool-entered / worktree-tool-removed 各 v1，内容逐字不变（list 的一行一棵数据行
  仍由代码拼，`{{lines}}` 填充）。
- 2026-12-20 v0.10.2 需求15 批次08：task-completion-report v1 初版——任务完成后请主会话汇报的
  考卷（02 的 25 节）：引擎生成保底摘要作事实基底，请主会话用大白话向用户汇报；写明这一轮只是
  汇报、不许开新批次 / 调整方案 / 补话。注入形态：整段包在 `<JISHU-TASK-COMPLETION-REPORT>`
  标记对里走在引擎轮次消息的后缀位（不做前缀——架构文档「注入与标记的硬边界」），标记对与
  剥离分支已登记进 internal_prompts；逐字节快照对照用例同批落地（fixtures/task-prompts/）。
- 2026-12-21 v0.10.2 需求15 批次11（评审修复 R2，D28 甲同批；用户裁决：「主会话的汇报这个
  需求完成不对，我是要其和普通会话一样发给我，而不是现在固定在下面一大块」）：
  task-completion-report v2——汇报不再是引擎问主会话的独立考卷轮：hub 把「任务已完成」连同
  保底摘要的事实行作为一条普通消息经正常说话路径送进主会话（引子在用户气泡里，回放剥离链
  剥掉话术块），这份话术只写汇报要求、包在 `<JISHU-TASK-COMPLETION-REPORT>` 标记对里附在
  同一条消息的后缀位（仍是后缀、不做前缀），主会话的回话就是对话流里一条普通的助手消息。
  v2 起不带占位符——任务名与事实已在同一条消息的引子里；标记对与剥离分支不变（v1 时期
  落盘的历史消息照样剥得净）。
- 2026-12-20 v0.10.2 需求15 批次08 第 4 件：task-stopped-report v1 初版——停下等人时向用户
  说明情况的考卷（用户截图反馈：胶囊上方的停住浮条去掉，情况改由主会话在对话里反馈）：hub
  替用户在主会话里落一句转告（引子句 = stop_note 文本，不带建议句式），话术包在
  `<JISHU-TASK-STOPPED-REPORT>` 标记对里附在后面（后缀位、不做前缀，回放剥掉），主会话
  按它用自己的话向用户说明为什么停、给一条建议；说明为主、不直接交跳过 / 重试这类操作。
  标记对与剥离分支已登记进 internal_prompts。
- 2026-12-20 v0.10.2 需求15 批次10（用后反馈，用户 2026-12-20 夜裁决「不应该限制步骤数量」）：
  task-split-rules v3（【拆分要求】第 1 条「拆成 2 到 6 个步骤」去掉步数上限——「步骤数不设
  上限，按工作单元拆」，保留「每个步骤要能由一个执行者在一次对话里独立做完」，并把「互相没有
  先后关系的步骤会同时执行，拆的时候把文件域互斥考虑进去」提前到第 1 条说清；第 2~6 条不动）、
  task-batch v4（【安排要求】第 1 条同裁决：「步骤数不设上限，只安排这一批要做的步骤，按工作
  单元拆」，原则句与同时执行的事实同上；第 2~6 条不动）。引擎侧本无总步数校验（model.rs 的
  PARALLEL_RANGE 限的是同时执行的步骤数，不动）；考卷与材料同源（split_rules_seg），
  task-dispatch / task-replan 不另升版（引用公共段，正文未动）。
- 2026-12-21 v0.10.2 需求15 批次13（启动时不自动重跑）task-notes v2 → v3：去掉 `{{#restart_session}}` / `{{#restart_fresh}}` 两个裁剪片段——应用重启后不再自动重新执行步骤，标「已打断」等人推进 / 重试（用户 2026-12-21：「启动没完成的任务、失败的任务不要重新执行了，只是用红点标记下就行，需要人去手动触发」）；其余四种情形的正文未动。
- 2026-12-23 v0.10.3 需求10（步骤沿用会话）task-notes v3 → v4：加 `{{#inherit}}` 裁剪片段——沿用会话的步骤第一轮的附注「这个会话之前做的是第 {{prev_position}} 步「{{prev_title}}」，已经停了。现在是新的一步「{{title}}」，接着前面往下做：前面确认过的东西不用重新查」（占位符 {{prev_position}} / {{prev_title}} / {{title}}，填充方 command_center::prompts::inherit_note_seg）；其余情形的正文未动。
- 2026-12-23 v0.10.3 需求10（步骤沿用会话）task-reasons v1 → v2：加沿用会话这一族的十二个片段（session_cycle / session_kept_no_session / session_new_step / session_no_position / session_unknown 五句是方案里 session 写法与解析的问题；inherit_no_session / inherit_project / inherit_agent / inherit_running / inherit_status 五句是确认45 的条件各一句；session_same_no_deps 是同批两步共用一个会话却没有先后依赖），占位符 {{target_label}} / {{source_label}} / {{raw}} / {{position}} / {{target_project}} / {{source_project}} / {{target_agent}} / {{source_agent}} / {{status}} / {{a}} / {{b}}；方案校验退回与人直接调整共用同一份措辞（command_center::prompts::reason_session），原有两个项目片段的正文未动。同日新增 task-long-session v1（考卷步骤行的「太长」提示一句，确认44 的数超线才添，提示不强制）。


## 各话术占位符

| 话术 | 版本 | 占位符 | 填充方 |
| --- | --- | --- | --- |
| mcp-hint | 2 | （无） | tool_plugin::render_hub_mcp_resolver_hint |
| image-dispatch | 2 | `{{mcp_clause}}`、`{{subagent_model_note}}` | chat.rs compose_image_dispatch_hint（按识图路由解析结果） |
| tool-header | 1 | （无） | tool_plugin::render_tool_block（各工具小节动态渲染） |
| exec-contract（已退役 2026-11-29，话术文件已删除） | 1 | —（原 `{{read_files}}`、`{{write_files}}`、`{{run_commands}}`、`{{access_network}}`、`{{deploy}}`） | 原任务编排器引擎按节点 permission_scope 填充（已清除）；标记对与回放剥离保留 |
| mcp-section | 1 | `{{display_name}}`、`{{plugin_id}}` | tool_plugin::render_tool_block（选中 MCP 插件小节，三轮评审 C15 迁入） |
| equip-catalog | 4 | `{{turn_note}}`、`{{project_tags}}`、`{{catalog_lines}}`、`{{cli_path_note}}`；另含裁剪片段标记 `{{#project}}…{{/project}}`（只对「真项目」成立的打标引导，默认空间整段去掉） | agent::equip_catalog（逐行候选、项目标签行、这一轮的说明；判定与预检索都在那一边） |
| memory-guide | 2 | `{{global_overview}}`、`{{project_name}}`、`{{project_overview}}`、`{{global_root}}`、`{{project_root}}`、`{{instructions}}`；另含裁剪片段标记 `{{#overview}}…{{/overview}}`（只对「有记忆」成立的文字，无记忆形态整段去掉）、`{{#global_empty}}…{{/global_empty}}`、`{{#project_empty}}…{{/project_empty}}`（只对「另一层有记忆、这一层还空着」成立的「（还没有）」） | memory_inject::render_memory_guide（按四种裁剪形态填充；有一层空着时这一行写「（还没有）」、根目录照给） |
| session-pinned | 1 | `{{pinned_items}}` | memory_inject::render_session_pinned（钉住条目全文，编号拼接） |
| memory-guide-resend | 1 | （无） | memory_inject::render_memory_guide（补发形态的块首状态行） |
| session-pinned-resend | 1 | （无） | memory_inject::render_session_pinned（补发形态的块首状态行） |
| memory-guide-empty-note | 1 | （无） | memory_inject::render_memory_guide（「无记忆只有指令」形态的说明行） |
| task-talk-opening | 2 | （无） | command_center::talk::talk_context_block_with（说明块第一句 +【自你上次看过以后】的读法，v0.10.2 需求15 批次02） |
| task-talk-how-to-answer | 5 | （无） | 同上（【怎么回答】；裁剪片段 `{{#tool}}` 调 jishu_action 工具 / `{{#text}}` 回复最后写动作块，由接入层的判定二选一；v3：交 replan 时 instruction 只写要点，回执口径跟着审批档走；v4：九个调度动作的写法与用法，`look` 那行只在 `{{#tool}}` 里；v5：continue 的引导句——带一句话 / 接着做统一指 continue，与随包扩展同一句） |
| task-talk-start | 2 | `{{plan_step}}`、`{{after_answer_step}}`、`{{plan_brief}}` | 同上（任务还没有方案时的起手规则：一轮交出完整方案；前两个是同一份话术按交动作措辞裁出来的那一段，`{{plan_brief}}` 由 `command_center::talk::plan_brief_block` 拼——【可用项目】【拆分要求】【每一步怎么写】，与考卷提示词同一份内容） |
| task-talk-plan-step | 1 | （无） | 同上（起手规则第 2 条；裁剪片段 `{{#tool}}` 用 jishu_action 工具交齐 / `{{#text}}` 写在回复最后的动作块里） |
| task-talk-asked | 1 | （无） | 同上（起手规则第 5 条：答完直接交完整方案；裁剪片段 `{{#tool}}` / `{{#text}}`） |
| task-talk-executors | 2 | `{{default}}` | 同上（【执行者】：执行者由主智能体自己配的四级顺序、遵从要求后贴标签的 tag 动作约定；v0.10.3 需求1——统一 / 分步指定的两分支没了） |
| agent-handoff | 2 | `{{from_agent}}`、`{{task_goal}}`、`{{step_instruction}}`、`{{dissatisfaction}}`、`{{output_summary}}`、`{{user_messages}}`、`{{answer_summaries}}`、`{{process_notes}}`、`{{attachments}}`、`{{source_records}}`、`{{unreadable}}`；另含裁剪片段标记 `{{#task}}`、`{{#dissatisfaction}}`、`{{#output}}`、`{{#process}}`、`{{#attachments}}`、`{{#records}}`、`{{#unreadable}}`（按情形才出的文字，不出时整段去掉） | session_handoff::prompt::render（切换智能体时给接手的智能体的那段内部提示词，v0.10.1 需求6） |
| agent-handoff-return | 2 | `{{from_agent}}`、`{{user_messages}}`、`{{answer_summaries}}`、`{{process_notes}}`、`{{attachments}}`、`{{source_records}}`、`{{unreadable}}`；裁剪片段标记 `{{#process}}`、`{{#attachments}}`、`{{#records}}`、`{{#unreadable}}` | 同上（切回之前用过的智能体：说的是它不在的这段时间里的事） |
| worktree-turn-notice | 2 | `{{dir}}`、`{{branch}}`、`{{base}}`、`{{merge_back}}`、`{{root}}`、`{{short}}`、`{{next}}`；裁剪片段 `{{#in_main}}`/`{{#in_tree}}`（还在主目录 / 进了树，互斥）、`{{#tool}}`/`{{#cli}}`（内置智能体的工具 / 命令行约定，互斥）、`{{#has_base}}`（树从哪拉的，知道才说）、`{{#switching}}`（回合进行中插话、换树已记下时带的那句） | chat.rs worktree_notice_block（每回合的告知，后缀注入；v0.10.2 需求16 第二步） |
| worktree-tool-created | 1 | `{{path}}`、`{{branch}}`、`{{base}}` | commands/git_worktree.rs worktree_tool_action（create 的回话） |
| worktree-tool-listed | 1 | `{{lines}}`（一行一棵的数据行，代码拼）；裁剪片段 `{{#has}}`/`{{#empty}}`（有 / 没有树，互斥） | 同上（list 的回话） |
| worktree-tool-entered | 1 | `{{path}}`、`{{branch}}`、`{{base}}`；裁剪片段 `{{#has_base}}` | 同上（enter 的回话） |
| worktree-tool-removed | 1 | `{{released}}` | 同上（delete 的回话） |

| task-dispatch | 2 | `{{json_only}}`、`{{goal}}`、`{{projects}}`、`{{agents}}`、`{{worktree}}`（v0.10.2 需求16：开了 Worktree 模式的任务带【Worktree 模式】段，没开填空）、`{{split_rules}}`、`{{plan_format}}`；裁剪片段 `{{#corrective}}` | command_center::prompts::dispatcher_exam（分派者·首次出方案） |
| task-worktree | 2 | `{{integration_branch}}` | command_center::prompts::worktree_mode_seg（【Worktree 模式】段，v0.10.2 需求16：开了模式的任务给主智能体的每一份话术都带；也填进说明块 `talk::talk_context_block_with`） |
| task-replan | 8 | `{{json_only}}`、`{{goal}}`、`{{instruction}}`、`{{current_plan}}`、`{{since_seen}}`、`{{projects}}`、`{{agents}}`、`{{worktree}}`；裁剪片段 `{{#no_steps}}`、`{{#worktree_format}}`/`{{#plain_format}}`（输出格式样例二选一）、`{{#corrective}}` | 同上（分派者·调整方案）。v5（2026-12-23，需求3 第 2 件）：depends_on 也认任务里已有步骤的序号 / 方案 id / 完整 id（调整规则 5、当前方案行带「第 N 步」）；调整规则 3 同步新口径——在跑且内容变了的停下重来、停着的归位重派。v6（2026-12-24，需求3 批次02 反馈）：调整规则加第 8 条（provider / model 成对写、没点名不写、写错退回），输出格式样例带这两个字段。v7（2026-12-25，需求3 批次05 反馈）：规则 7 写全 session 四种写法（序号 / 方案 id / 批内方案 id / 完整 id），写明没开跑的不能沿用 → depends_on + 开新会话。v7（2026-12-26，需求3 批次06 反馈）：【当前方案】每步列方案 id（短 id，代码填）；规则 2 写「保留的步骤 id 写它的方案 id」、规则 3 写「在跑的内容变了默认不打断、要停下重来写 `restart`」、规则 5 删掉「或完整 id」（引擎两头都认，不再教）；样例带 restart。v8（2026-12-26，收口并版）：批次05 与批次06 两支各升的 v7 合入同一条分支时并版，两边规则全保留、正文逐字不变 |
| task-replan-confirm | 1 | `{{json_only}}`、`{{instruction}}`、`{{impact}}`、`{{stop_running}}`；裁剪片段 `{{#stop_running}}`（有要停掉的在跑步骤时带名单） | 同上（分派者·调整方案落地前的影响面确认，v0.10.3 需求3 批次06 反馈：会停掉在跑步骤的调整先交分派者答 land / drop，确认了才落地） |
| task-batch | 5 | `{{json_only}}`、`{{goal}}`、`{{instruction}}`、`{{history}}`、`{{since_seen}}`、`{{projects}}`、`{{agents}}`、`{{worktree}}`；裁剪片段 `{{#worktree_format}}`/`{{#plain_format}}`、`{{#corrective}}` | 同上（分派者·安排下一批）。v5（2026-12-24，需求3 批次02 反馈）：安排要求加第 8 条（provider / model 成对写、没点名不写、写错退回），输出格式样例带这两个字段 |
| task-review | 4 | `{{json_only}}`、`{{goal}}`、`{{step_title}}`、`{{step_instruction}}`、`{{executor_output}}`；裁剪片段 `{{#empty_output}}` | command_center::prompts::review_prompt（分派者·复核一步）。v3（2026-12-23，需求3 第 3 件）：「受阻」口径改「这一步停下来、由分派者处置」；结论可带可选的 release 数组（复核轮的放行出口）。v4（2026-12-26，需求3 批次07）：release 的例子改成字符串数组 `"release": ["17"]`、写明「序号或 id，字符串或数字都认」，只教一种写法（与解析口径 `string_or_vec` 对齐；旧例子 `[17]` 曾被只认字符串的解析整份拒掉） |
| task-handle | 4 | `{{json_only}}`、`{{goal}}`、`{{step_title}}`、`{{step_instruction}}`、四种状况的动态内容（`{{idle_secs}}`、`{{threshold_secs}}`、`{{progress_lines}}`、`{{since_secs}}`、`{{question}}`、`{{reason}}`、`{{dep_title}}`、`{{happened}}`）、`{{dependents}}`、`{{corrective_tail}}`；公共段填入 `{{executor_reply_block}}`、`{{rule_interrupt}}`、`{{rule_instruct}}`、`{{rule_escalate}}`、`{{rule_ask}}`（v4）；裁剪片段 `{{#stuck}}`/`{{#blocked}}`/`{{#failed}}`/`{{#deps_blocked}}`、`{{#no_progress}}`/`{{#has_progress}}`、`{{#has_dependents}}`、`{{#can_wait}}` 等菜单行、`{{#rules_stuck_last}}`/`{{#rules_stuck}}`/`{{#rules_other}}`、`{{#manual_review}}`（v4） | command_center::handle::handle_prompt（分派者·处置出状况的步骤） |
| task-decide | 2 | `{{json_only}}`、`{{goal}}`、`{{step}}`、`{{request}}`、`{{risk}}`、`{{choice_values}}` | command_center::prompts::approval_prompt（分派者·智能裁决） |
| task-escalate | 3 | `{{json_only}}`、`{{goal}}`、`{{step}}`、`{{request}}`、`{{choice_values}}`；裁剪片段 `{{#high_risk}}`（v3，含 `{{category}}`） | 同上（分派者·把请求带给用户：主智能体自己出提问卡，用户答复后回决定；全托管高风险同卷） |
| task-reasons | 3 | `{{id}}`、`{{name}}`；沿用族占位符 `{{target_label}}` / `{{source_label}}` / `{{raw}}` / `{{position}}` / `{{target_project}}` / `{{source_project}}` / `{{target_agent}}` / `{{source_agent}}` / `{{status}}` / `{{a}}` / `{{b}}`；裁剪片段 `{{#project_locked}}` / `{{#project_open}}` 与沿用族十二个（session_cycle / session_kept_no_session / session_new_step / session_no_position / session_unknown / inherit_no_session / inherit_project / inherit_agent / inherit_running / inherit_status / session_same_no_deps） | command_center::prompts::reason_project_not_listed 与 reason_session（方案校验退回与人直接调整的原因）。v3（2026-12-25，需求3 批次05 反馈）：沿用族退回原因各带「建议改成什么」（沿用 → depends_on + 开新会话、换源头或开新会话、四种写法各给例） |
| task-long-session | 1 | （无） | command_center::prompts::long_session_hint_seg（考卷步骤行的「太长」提示，v0.10.3 需求10） |
| task-replan-retry | 1 | `{{reason}}` | command_center::talk::replan_retry_message（调整没成时交回主会话请它改了再交的说明，v0.10.3 需求3 批次05；话术包 `<JISHU-TASK-REPLAN-RETRY>` 标记对） |
| task-choice-values | 1 | （无；正文不带换行收尾——拼在整卷的行里） | command_center::prompts::approval_prompt（裁决 / 转述两份考卷共用的四个选项值） |
| task-relay | 1 | `{{json_only}}`、`{{step}}`、`{{request}}`、`{{user_answer}}` | 同上（分派者·转达给执行者） |
| task-executor | 4 | `{{goal}}`、`{{prior_lines}}`、`{{position}}`、`{{title}}`、`{{instruction}}`、`{{note}}`、`{{tier_handoff}}`、`{{completion}}`、`{{worktree_path}}`/`{{worktree_branch}}`/`{{integration_branch}}`（v0.10.2 需求16 的工作地点前缀）；裁剪片段 `{{#has_prior}}`、`{{#has_note}}`、`{{#tier_auto}}`/`{{#tier_review}}`、`{{#in_worktree}}` | command_center::prompts::executor_step_prompt（执行者·步骤指令，第 1 批与后续批同一个模板）。v4（2026-12-23，需求3 第 4 件）：【执行要求】加防呆规矩——长命令带超时或日志落盘、测试用跑完就退出的方式、提交带说明 |
| task-prior | 1 | （无；正文以换行收尾，后面的批次 / 步骤数据行由代码按档案拼） | command_center::batch_prompts::prior_context（给执行者的【前情】首句） |
| task-step | 1 | `{{title}}`、`{{instruction}}`（两行数据，截断在代码里做） | command_center::prompts::step_seg（三档审批考卷共用的「正在执行的步骤」块） |
| task-rework | 1 | `{{title}}`、`{{note}}`、`{{rework_instruction}}`、`{{reminder}}`；裁剪片段 `{{#has_note}}` | command_center::prompts::executor_turn_prompt（执行者·返工） |
| task-follow-up | 1 | `{{title}}`、`{{message}}`、`{{reminder}}` | 同上（执行者·推进） |
| task-resume | 1 | `{{title}}`、`{{idle_secs}}`、`{{instruction}}`、`{{reminder}}` | 同上（执行者·打断续跑） |
| task-json-only | 1 | （无） | command_center::prompts（「只输出一个 JSON 对象」那一句，分派者各轮开头） |
| task-goal | 1 | `{{goal}}`、`{{acceptance}}`；裁剪片段 `{{#filled}}`/`{{#blank}}`（验收标准填了 / 未填，互斥） | command_center::prompts::goal_seg（【任务目标】【验收标准】块，各轮共用） |
| task-projects | 2 | `{{project_lines}}`、`{{omitted_count}}`；裁剪片段 `{{#locked}}`/`{{#unlocked}}`（两种标题句互斥）、`{{#auto_register}}`、`{{#capped}}`（没列出来的那句） | command_center::prompts::projects_seg（【可用项目】块，考卷与对话里出方案的材料共用；v2：没限定范围时清单带上限，02 第 7 节） |
| task-agents | 2 | `{{default_executor}}`、`{{others}}`；裁剪片段 `{{#has_others}}`/`{{#no_others}}` | command_center::prompts::agents_seg（【执行智能体】块）。v2（v0.10.3 需求1）：「统一 / 分步指定」两段合成一段「你自己配」，写明四级顺序（你点名的 → 你以前说的 → 按推荐 → 默认）与 role / agent_source 的写法 |
| task-split-rules | 4 | 裁剪片段 `{{#worktree}}`（v0.10.2 需求16：开了 Worktree 模式的任务多一条划树的规则） | command_center::prompts::split_rules_seg（【拆分要求】，考卷与材料共用）。v4（2026-12-24，需求3 批次02 反馈）：加第 7 条（provider / model 成对写、没点名不写、写错退回），划树顺延第 8 条 |
| task-agent-recommendations | 1 | `{{recommendation_lines}}`（代码拼好的数据行）；裁剪片段 `{{#has_recommendations}}`（没有可推荐的整段不出） | command_center::prompts::agent_recommendations_seg（【执行者推荐】段，v0.10.3 需求1：考卷与对话里出方案的材料共用） |
| task-plan-format | 3 | 裁剪片段 `{{#worktree}}`/`{{#plain}}`（开了 Worktree 模式的任务，样例行多一个 `worktree` 字段） | command_center::prompts::plan_format_seg（方案 JSON 样例行，考卷【输出格式】与材料【每一步怎么写】共用）。v3（2026-12-24，需求3 批次02 反馈）：样例带 provider / model 两个字段 |
| task-completion | 2 | `{{tool}}`；裁剪片段 `{{#tool}}`（调 jishu_step_result 工具上报，含报不成回明文的兜底）/ `{{#text}}`（回复最后一行写 STEP_RESULT 行）。v2 = 并档口径补账（见台账），正文未动 | command_center::prompts::completion_seg（执行者收尾约定，按收尾方式二选一） |
| task-reminder | 2 | （无；渲染后不带换行收尾——拼在短轮模板最后一行里）；裁剪片段 `{{#tool}}` / `{{#text}}`。v2 = 并档口径补账（见台账），正文未动 | command_center::prompts::reminder_seg（一轮结尾提醒，同上二选一） |
| task-request | 2 | `{{approval_lines}}`、`{{question}}`、`{{options_block}}`、`{{custom}}`（代码拼好的数据行）；裁剪片段 `{{#approval}}`/`{{#interaction}}` | command_center::prompts::request_seg（三档审批共用的请求块） |
| task-plan-brief | 3 | `{{projects}}`、`{{worktree}}`（v0.10.2 需求16：开了 Worktree 模式带【Worktree 模式】段，没开填空）、`{{split_rules}}`、`{{recommendations}}`（v0.10.3 需求1：【执行者推荐】整段）、`{{plan_format}}`、`{{others}}`；裁剪片段 `{{#agent_no_others}}`/`{{#agent_others}}` | command_center::talk::plan_brief_block（对话里【出方案的要求】整段，填进 task-talk-start 的 `{{plan_brief}}`） |
| task-notes | 4 | `{{reason}}`（只有换人重做用）、`{{prev_position}}` / `{{prev_title}}` / `{{title}}`（只有沿用会话的第一轮用，v0.10.3 需求10）；裁剪片段 `{{#retry}}`、`{{#resume}}`、`{{#inherit}}`、`{{#redo}}`、`{{#redo_no_reason}}`、`{{#dirty_tree}}`（v0.10.2 需求16，与其余情形叠着用） | command_center::prompts::note_seg / note_seg_with / inherit_note_seg / dirty_tree_seg（执行者步骤指令的附注） |
| task-receipt-schedule | 1 | `{{result}}`、`{{reason}}`；裁剪片段 `{{#ok}}` / `{{#failed}}` | command_center::prompts::schedule_receipt（九个调度动作的回执，v0.10.2 需求15 批次02：做成 / 没做成各一句；`look` 的回执就是内容，不走这一份） |
| task-since-seen | 1 | `{{lines}}` | command_center::lead_view::since_seen_segment（【自你上次看过以后】那一段的抬头；段落整体由代码拼） |
| task-receipt-instruct | 2 | `{{position}}`、`{{title}}`、`{{step}}`、`{{steps}}`、`{{reason}}`；裁剪片段 `{{#ok}}` / `{{#missing}}` / `{{#failed}}` | command_center::prompts::instruct_receipt（补的话送到了 / 任务里没有这一步 / 话没送到；做成的那句前面拼「已交给引擎」） |
| task-completion-report | 2 | （无；v2 起事实在同一条消息的引子里，话术只写汇报要求。v1 曾带 `{{task_title}}`、`{{goal}}`、`{{summary}}`） | command_center::completion::completion_report_message（任务完成后 hub 落进主会话的引子 + 汇报要求；话术包 `<JISHU-TASK-COMPLETION-REPORT>` 标记对） |
| task-stopped-report | 1 | `{{step_position}}`、`{{step_title}}`、`{{stop_text}}`；裁剪片段 `{{#has_suggestion}}` | command_center::completion::stopped_report_message（停下等人时 hub 替用户转告的引子 + 说明要求；话术包 `<JISHU-TASK-STOPPED-REPORT>` 标记对） |
| task-rule-interrupt | 1 | （无；单行，不带换行收尾） | command_center::handle::handle_prompt（判定规则·打断，两种疑似卡住的情形各引用一次） |
| task-rule-escalate | 1 | （无；单行，不带换行收尾） | 同上（判定规则·交给人，三种情形各引用一次） |
| task-rule-ask | 1 | （无；单行，不带换行收尾） | 同上（判定规则·先问用户，三种情形各引用一次） |
| task-rule-instruct | 1 | 裁剪片段 `{{#can_hear}}`（单行，不带换行收尾） | 同上（判定规则·补一句话） |
| task-executor-reply | 1 | `{{executor_reply}}`；裁剪片段 `{{#empty_output}}`、`{{#has_output}}`（不带换行收尾） | 同上（【出了什么事】里执行者最后的回复，受阻 / 失败各引用一次） |
> image-dispatch 的自定义话术（识图路由插件 `session.image-dispatch` 配置）为
> 用户数据，不入本台账。
