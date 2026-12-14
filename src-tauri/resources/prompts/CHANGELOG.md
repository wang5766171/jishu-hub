# 内部提示词版本台账

话术正文存放本目录（一文件一话术，`{{占位符}}` 由注入方代码填充），版本登记在
`src-tauri/src/agent/internal_prompts.rs` 的 `PROMPT_*` 常量。

**改话术的流程**：改文件 + 版本号 +1 + 此处追加一行变更记录。
注入标记对（`<JISHU-TOOL-PLUGINS>` / `<JISHU-MCP-HINT>` / `<JISHU-IMAGE-DISPATCH>` / `<JISHU-EXEC-CONTRACT>` /
`<JISHU-EQUIP-CATALOG>` / `<JISHU-SESSION-PINNED>` / `<JISHU-MEMORY-GUIDE>` / `<JISHU-TASK-TALK>`，v0.9.5 起统一大写横线规范）不随话术版本变化——回放剥离按标记匹配，全部
历史版本一并剥净，无需为旧版本保留剥离分支。

## 台账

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
| task-talk-opening | 1 | （无） | command_center::talk::talk_context_block_with（说明块第一句） |
| task-talk-how-to-answer | 1 | （无） | 同上（【怎么回答】：回复最后写动作块） |
| task-talk-how-to-answer-tool | 1 | （无） | 同上（【怎么回答】：调用 jishu_action 工具） |
| task-talk-start | 2 | `{{plan_step}}`、`{{after_answer_step}}`、`{{plan_brief}}` | 同上（任务还没有方案时的起手规则：一轮交出完整方案；前两个占位符按交动作的措辞选，`{{plan_brief}}` 由 `command_center::talk::plan_brief_block` 拼——【可用项目】【拆分要求】【每一步怎么写】，与考卷提示词同一份内容） |
| task-talk-plan-step-text | 2 | （无） | 同上（起手规则第 2 条：这一轮把完整方案写在回复最后的动作块里，校验不过带批注重问） |
| task-talk-plan-step-tool | 2 | （无） | 同上（起手规则第 2 条：这一轮把完整方案用 jishu_action 工具交齐，校验结果回给主智能体） |
| task-talk-asked-text | 2 | （无） | 同上（起手规则第 5 条：答完直接交完整方案，写动作块） |
| task-talk-asked-tool | 2 | （无） | 同上（起手规则第 5 条：答完直接交完整方案，调工具） |
| task-talk-executors-unified | 1 | `{{default}}` | 同上（【执行者方式】：统一执行者的任务，v0.10.1 需求4） |
| task-talk-executors-per-step | 1 | `{{default}}` | 同上（【执行者方式】：分步指定的任务，v0.10.1 需求4） |
| agent-handoff | 2 | `{{from_agent}}`、`{{task_goal}}`、`{{step_instruction}}`、`{{dissatisfaction}}`、`{{output_summary}}`、`{{user_messages}}`、`{{answer_summaries}}`、`{{process_notes}}`、`{{attachments}}`、`{{source_records}}`、`{{unreadable}}`；另含裁剪片段标记 `{{#task}}`、`{{#dissatisfaction}}`、`{{#output}}`、`{{#process}}`、`{{#attachments}}`、`{{#records}}`、`{{#unreadable}}`（按情形才出的文字，不出时整段去掉） | session_handoff::prompt::render（切换智能体时给接手的智能体的那段内部提示词，v0.10.1 需求6） |
| agent-handoff-return | 2 | `{{from_agent}}`、`{{user_messages}}`、`{{answer_summaries}}`、`{{process_notes}}`、`{{attachments}}`、`{{source_records}}`、`{{unreadable}}`；裁剪片段标记 `{{#process}}`、`{{#attachments}}`、`{{#records}}`、`{{#unreadable}}` | 同上（切回之前用过的智能体：说的是它不在的这段时间里的事） |

> image-dispatch 的自定义话术（识图路由插件 `session.image-dispatch` 配置）为
> 用户数据，不入本台账。
