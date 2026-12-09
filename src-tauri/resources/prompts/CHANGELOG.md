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
  两种措辞由接入层判定（这家智能体的运行时带不带工具），不随任务变。

## 各话术占位符

| 话术 | 版本 | 占位符 | 填充方 |
| --- | --- | --- | --- |
| mcp-hint | 2 | （无） | tool_plugin::render_hub_mcp_resolver_hint |
| image-dispatch | 2 | `{{mcp_clause}}`、`{{subagent_model_note}}` | chat.rs compose_image_dispatch_hint（按识图路由解析结果） |
| tool-header | 1 | （无） | tool_plugin::render_tool_block（各工具小节动态渲染） |
| exec-contract（已退役 2026-11-29，话术文件已删除） | 1 | —（原 `{{read_files}}`、`{{write_files}}`、`{{run_commands}}`、`{{access_network}}`、`{{deploy}}`） | 原任务编排器引擎按节点 permission_scope 填充（已清除）；标记对与回放剥离保留 |
| mcp-section | 1 | `{{display_name}}`、`{{plugin_id}}` | tool_plugin::render_tool_block（选中 MCP 插件小节，三轮评审 C15 迁入） |
| equip-catalog | 4 | `{{turn_note}}`、`{{project_tags}}`、`{{catalog_lines}}`、`{{cli_path_note}}`；另含裁剪片段标记 `{{#project}}…{{/project}}`（只对「真项目」成立的打标引导，默认空间整段去掉） | agent::equip_catalog（逐行候选、项目标签行、这一轮的说明；判定与预检索都在那一边） |
| memory-guide | 1 | `{{global_overview}}`、`{{project_name}}`、`{{project_overview}}`、`{{global_root}}`、`{{project_root}}`、`{{instructions}}`；另含裁剪片段标记 `{{#overview}}…{{/overview}}`（只对「有记忆」成立的文字，无记忆形态整段去掉） | memory_inject::render_memory_guide（按四种裁剪形态填充） |
| session-pinned | 1 | `{{pinned_items}}` | memory_inject::render_session_pinned（钉住条目全文，编号拼接） |
| memory-guide-resend | 1 | （无） | memory_inject::render_memory_guide（补发形态的块首状态行） |
| session-pinned-resend | 1 | （无） | memory_inject::render_session_pinned（补发形态的块首状态行） |
| memory-guide-empty-note | 1 | （无） | memory_inject::render_memory_guide（「无记忆只有指令」形态的说明行） |
| task-talk-opening | 1 | （无） | command_center::talk::talk_context_block_with（说明块第一句） |
| task-talk-how-to-answer | 1 | （无） | 同上（【怎么回答】：回复最后写动作块） |
| task-talk-how-to-answer-tool | 1 | （无） | 同上（【怎么回答】：调用 jishu_action 工具） |
| task-talk-start | 1 | `{{plan_step}}`、`{{after_answer_step}}` | 同上（任务还没有方案时的起手规则；两个占位符填下面四条之一，按交动作的措辞选） |
| task-talk-plan-step-text | 1 | （无） | 同上（起手规则第 2 条：写动作块） |
| task-talk-plan-step-tool | 1 | （无） | 同上（起手规则第 2 条：调工具） |
| task-talk-asked-text | 1 | （无） | 同上（起手规则第 5 条：写动作块） |
| task-talk-asked-tool | 1 | （无） | 同上（起手规则第 5 条：调工具） |

> image-dispatch 的自定义话术（识图路由插件 `session.image-dispatch` 配置）为
> 用户数据，不入本台账。
