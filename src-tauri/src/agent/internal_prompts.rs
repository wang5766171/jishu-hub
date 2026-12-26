//! 内部提示词统一管理（v0.9.5 重构）：注入标记对、话术版本登记、回放剥离
//! 的唯一真相源——标记与剥离链只在这一处定义，别处复用、不复制。
//!
//! 六类会话注入块（标记对包裹，agent 可见、展示面剥离；注入形态为用户消息的
//! **后缀**追加）：
//! - `<JISHU-TOOL-PLUGINS>`   工具插件说明（v0.8.1 需求7）
//! - `<JISHU-MCP-HINT>`       MCP 解析服务提示（v0.9.1 需求12）
//! - `<JISHU-IMAGE-DISPATCH>` 图片识图路由（v0.9.5 需求2/T9）
//! - `<JISHU-EQUIP-CATALOG>`  装备目录（v0.9.8 需求5）
//! - `<JISHU-SESSION-PINNED>` 会话钉住（对话记忆，v0.10.0 需求1）
//! - `<JISHU-MEMORY-GUIDE>`   用户记忆与指令引导（v0.10.0 需求1，殿后最后）
//!
//! 另有标记对走同一条后缀链、但不属这六类的：`<JISHU-WORKTREE-NOTICE>`（Worktree 模式
//! 每回合的告知，v0.10.2 需求16）、`<JISHU-AGENT-HANDOFF>`（切换智能体的接力说明）、
//! `<JISHU-TASK-TALK>`（主智能体会话的任务现状块）。
//!
//! 另有一类**已退役**的注入块（v0.10.0 随现有任务实现清除，不再注入）：
//! - `<JISHU-EXEC-CONTRACT>`  原任务节点 permission_scope 硬契约。话术文件与
//!   版本登记已删，标记对与剥离分支保留——清除之前落盘的会话日志里仍有这种
//!   块，回放时必须照常剥净（见 [`strip_exec_contract_block`]）。
//!
//! 标记命名规范（用户裁决 2026-09-30）：`JISHU-` 前缀 + 大写横线，尖括号
//! 标签形态；**不做历史格式兼容**（旧小写连字符标记与 legacy 纯行/配对块
//! 前缀不剥，版本级裁决）。
//!
//! 话术正文存 `resources/prompts/`（一文件一话术，`{{占位符}}` 由注入方填充），
//! 版本登记于下方 `PROMPT_*` 常量，变更台账见该目录 `CHANGELOG.md`。注入标记对
//! 不随话术版本变化——回放剥离按标记匹配，全部历史版本一并剥净。
//!
//! 剥离消费方（消息载荷面，全经本模块、无第二条剥离路径）：commands/sessions.rs
//! （get_session_messages 统一剥离）、session.rs（manifest agent 会话与摘要）、
//! jishu_self/session_title.rs（标题派生）、pi_session.rs（会话列表摘要）。

// ---------------------------------------------------------------------------
// 注入标记对（agent 可见、展示面剥离；JISHU- 大写横线规范）
// ---------------------------------------------------------------------------

pub const TOOL_BLOCK_OPEN: &str = "<JISHU-TOOL-PLUGINS>";
pub const TOOL_BLOCK_CLOSE: &str = "</JISHU-TOOL-PLUGINS>";
pub const MCP_HINT_OPEN: &str = "<JISHU-MCP-HINT>";
pub const MCP_HINT_CLOSE: &str = "</JISHU-MCP-HINT>";
pub const IMAGE_DISPATCH_OPEN: &str = "<JISHU-IMAGE-DISPATCH>";
pub const IMAGE_DISPATCH_CLOSE: &str = "</JISHU-IMAGE-DISPATCH>";
/// 已退役的注入块标记（v0.10.0）：不再注入，只为剥离历史会话日志而保留。
pub const EXEC_CONTRACT_OPEN: &str = "<JISHU-EXEC-CONTRACT>";
pub const EXEC_CONTRACT_CLOSE: &str = "</JISHU-EXEC-CONTRACT>";
/// 需求5（v0.9.8 合并版）：装备目录注入块（用户消息后缀；agent 侧装备
/// 推荐的信息供给）。注意：agent 回复中的 `<JISHU-EQUIP-RECOMMEND>` 块
/// 是 **UI 渲染指令**（前端解析成推荐卡），**不在剥离链**——两码事。
pub const EQUIP_CATALOG_OPEN: &str = "<JISHU-EQUIP-CATALOG>";
pub const EQUIP_CATALOG_CLOSE: &str = "</JISHU-EQUIP-CATALOG>";
/// v0.10.0 需求1（记忆与指令体系）：会话钉住（对话记忆）注入块——用户从本对话
/// 钉入的重点上下文，全文携带；生命周期跟会话走，独立于持久记忆引导块。
pub const SESSION_PINNED_OPEN: &str = "<JISHU-SESSION-PINNED>";
pub const SESSION_PINNED_CLOSE: &str = "</JISHU-SESSION-PINNED>";
/// v0.10.0 需求1：用户记忆与指令引导块（两层记忆概览 + 使用规则 + 全局指令）。
/// 后缀顺序里殿后最后（记忆是背景层），会话钉住块在它之前；回放时两个块
/// 最先剥（见 [`strip_internal_prompts`]）。
pub const MEMORY_GUIDE_OPEN: &str = "<JISHU-MEMORY-GUIDE>";
pub const MEMORY_GUIDE_CLOSE: &str = "</JISHU-MEMORY-GUIDE>";

/// v0.10.0 公司实测反馈轮（装包后第二轮）：人在常规会话页里和分派者（主智能体）说话时，用户
/// 消息后面附的「任务现状 + 能做的三件事 + 回答格式」（`command_center/talk.rs`）。回放时剥掉，
/// 界面上只有人打的那句。
pub const TASK_TALK_OPEN: &str = "<JISHU-TASK-TALK>";
pub const TASK_TALK_CLOSE: &str = "</JISHU-TASK-TALK>";
/// 引擎自己问分派者的那一轮，用户消息开头带这个标记（读会话时整轮不给人看；不剥——靠它认）。
pub const LEAD_TURN_OPEN: &str = "<JISHU-LEAD-TURN";
pub const LEAD_TURN_CLOSE: &str = "</JISHU-LEAD-TURN>";
/// v0.10.1 需求6（跨智能体会话共享）：会话里切换智能体时，附在**新一段第一条发出的消息**后面的那段
/// 内部提示词——到那一刻为止用户说过的话、上一个智能体回答的摘要、接手之前各段原会话记录的路径
/// （取材与裁剪在 `session_handoff/prompt.rs`，登记与取走在 `session_handoff`）。只挂这一条；回放时剥掉，
/// 会话里不渲染——想看发了什么，点那条消息上方的「智能体切换说明卡」。
pub const HANDOFF_OPEN: &str = "<JISHU-AGENT-HANDOFF>";
pub const HANDOFF_CLOSE: &str = "</JISHU-AGENT-HANDOFF>";
/// v0.10.2 需求16 第二步：开了 Worktree 模式的会话**每一回合**的告知（模式已开、此刻在哪、怎么换，
/// 02 第 1.2 节 / E29）。和别的注入块一样追加在用户消息**后面**（架构文档「注入与标记的硬边界」：
/// 消息在前、块在后，不做前缀）；回放时照标记剥掉。
pub const WORKTREE_NOTICE_OPEN: &str = "<JISHU-WORKTREE-NOTICE>";
pub const WORKTREE_NOTICE_CLOSE: &str = "</JISHU-WORKTREE-NOTICE>";
/// v0.10.2 需求15 批次08（批次11 起为现行形态）：任务完成后请主会话汇报的话术块
/// （command_center/completion.rs）。hub 落进主会话的那条普通消息（「用户在主会话里说话」的
/// send_lead_messages 路径，不走引擎轮次标记）：话术正文整段包在这一对标记里走在消息的后缀位
/// （不做前缀）；回放剥掉后用户气泡只剩引子【任务简报】…，主会话的回答是普通助手消息。
pub const TASK_COMPLETION_OPEN: &str = "<JISHU-TASK-COMPLETION-REPORT>";
pub const TASK_COMPLETION_CLOSE: &str = "</JISHU-TASK-COMPLETION-REPORT>";
/// v0.10.2 需求15 批次08 第 4 件：任务停下等人时，hub 替用户在主会话里落一句转告，话术正文包在
/// 这一对标记里走在消息的**后缀**位（回放剥掉，用户气泡只留引子句）；主会话回答的那一轮是普通
/// 轮次（不走引擎轮次标记），它的话自然可见——停下等人的情况改由主会话在对话里反馈，不再飘在
/// 胶囊上方（用户 2026-12-20 夜的截图反馈，逐字见批次08 的 01）。
pub const TASK_STOPPED_REPORT_OPEN: &str = "<JISHU-TASK-STOPPED-REPORT>";
pub const TASK_STOPPED_REPORT_CLOSE: &str = "</JISHU-TASK-STOPPED-REPORT>";
/// v0.10.3 需求3 批次05：调整方案校验没过时，引擎把原因交回主会话请它改了再交（自动重试）的话术块
/// （command_center/talk.rs 的 `replan_retry_message`，经 send_lead_messages 按「用户在主会话里说话」
/// 的正常路径送进主会话）。话术正文包在这一对标记里走在消息的后缀位（回放剥掉），用户气泡只留引子
/// （「调整方案没有成功（第 R/N 次自动重试）：原因」）；主会话的回答是一轮普通轮次，改对了它自己
/// 会重新交 jishu_action 的 replan。
pub const TASK_REPLAN_RETRY_OPEN: &str = "<JISHU-TASK-REPLAN-RETRY>";
pub const TASK_REPLAN_RETRY_CLOSE: &str = "</JISHU-TASK-REPLAN-RETRY>";

// ---------------------------------------------------------------------------
// 话术版本登记（resources/prompts/，台账见该目录 CHANGELOG.md）
// ---------------------------------------------------------------------------

/// 单条内部提示词：body 为标记对内的正文（不含标记本身），占位符由注入方填充。
pub struct VersionedPrompt {
    pub id: &'static str,
    pub version: u32,
    body: &'static str,
}

impl VersionedPrompt {
    /// 正文（尾随空白与 CRLF 归一——include_str! 原样嵌入文件字节，跨平台
    /// checkout 差异在此抹平）。
    pub fn body(&self) -> String {
        self.body.trim_end().replace("\r\n", "\n")
    }

    /// 正文（只做 CRLF 归一，**不裁尾随空白**）。给「段尾换行是语义」的模板用：
    /// 指挥台的话术按段拼装，每段以换行收尾、段与段之间有没有空行都是内容的一部分，
    /// `body()` 的 `trim_end()` 会把末段的换行吃掉。取用方是 `command_center::prompt_render`。
    pub(crate) fn body_raw(&self) -> String {
        self.body.replace("\r\n", "\n")
    }
}

/// MCP 解析服务提示正文（v2：注册名描述如实化——各运行时前缀不同，以
/// hub_mcp_list 返回名为准，不引导拼接 `插件id__` 前缀；v1 该句在 pi 侧
/// 与实际注册名 `mcp__jishu-hub__插件id__工具` 不符，实测诱发 Tool not found；
/// pi 1.1.0 原生 MCP 命名规律，需求11 adapter 退役后统一）。
pub const PROMPT_MCP_HINT: VersionedPrompt = VersionedPrompt {
    id: "mcp-hint",
    version: 2,
    body: include_str!("../../resources/prompts/mcp-hint.md"),
};

/// 图片识图路由默认话术（v1）。占位符由 chat::image_dispatch 里的 compose_image_dispatch_hint
/// 按路由解析结果填充：`{{mcp_clause}}`（识图工具指引）、
/// `{{subagent_model_note}}`（识图模型参数说明，可为空）。
/// 自定义话术（识图路由插件 session.image-dispatch 配置）为用户数据，不入登记。
pub const PROMPT_IMAGE_DISPATCH: VersionedPrompt = VersionedPrompt {
    id: "image-dispatch",
    // v2（需求11 三轮后）：路由判定准则显式化（客观转述→MCP/理解推理→
    // subagent，拿不准倾向分析）——收紧「单图但要求分析」被误判简单识别
    // 走 MCP 的模糊带（用户口径对齐）。
    version: 2,
    body: include_str!("../../resources/prompts/image-dispatch.md"),
};

/// 工具插件注入块头部说明（v1）——各工具小节由 tool_plugin::render_tool_block
/// 按会话启用清单动态渲染。
pub const PROMPT_TOOL_HEADER: VersionedPrompt = VersionedPrompt {
    id: "tool-header",
    version: 1,
    body: include_str!("../../resources/prompts/tool-header.md"),
};

/// 工具块内 MCP 服务小节正文（v1）。占位符由 tool_plugin::render_tool_block
/// 按选中插件填充：`{{display_name}}` / `{{plugin_id}}`。三轮评审 C15：
/// 自 f1a960e 起内联于代码，按话术三件套纪律迁入文件（同批修正「为名干」
/// 笔误 → 「名字以 `{}__` 为前缀的」）。
pub const PROMPT_MCP_SECTION: VersionedPrompt = VersionedPrompt {
    id: "mcp-section",
    version: 1,
    body: include_str!("../../resources/prompts/mcp-section.md"),
};

/// 插件目录注入块正文（需求5 合并版）。占位符由 `agent::equip_catalog` 填充：
/// `{{turn_note}}`（这一轮为什么附目录）、`{{project_tags}}`（当前项目标签行）、
/// `{{catalog_lines}}`（逐行候选）、`{{cli_path_note}}`（找不到 jishu-cli 命令时
/// 的兜底写法）；另含裁剪片段标记 `{{#project}}…{{/project}}`（只对「真项目」
/// 成立的打标引导，默认空间整段去掉）。
/// v4（v0.10.1 需求5，2026-12-05 用户裁决 Z1/Z2=A + 宁缺毋滥）：目录只含按
/// 「当前项目标签 + 这条消息」匹配出来的候选；新会话第一条消息明确要求评估一次；
/// 「自己去联网查技能市场网站」改成运行 `jishu-cli equip search`；「一次 3~6 件
/// 为宜」改成「有几件推几件」；带一句打标引导（连 `jishu-cli project tags add`
/// 的写法）。
/// v3（2026-11-22 用户实测追问）：目录之外**可现查第三方**（SkillHub/
/// 扩展生态，ref 用 skillhub:\<slug\> / pi:\<源\>）——v2 只推目录内清单，
/// agent 被框死在官方 31 件，第三方海量库永远进不了推荐（用户「未装的
/// 扩展也可以推荐」诉求）；v2 话术装备→插件；v1 初版。
pub const PROMPT_EQUIP_CATALOG: VersionedPrompt = VersionedPrompt {
    id: "equip-catalog",
    version: 4,
    body: include_str!("../../resources/prompts/equip-catalog.md"),
};

/// 用户记忆与指令引导块正文（v0.10.0 需求1）。占位符由
/// memory_inject::render_memory_guide 按四种裁剪形态填充：
/// `{{global_overview}}` / `{{project_name}}` / `{{project_overview}}` /
/// `{{global_root}}` / `{{project_root}}` / `{{instructions}}`。
/// 文件里的 `{{#overview}}…{{/overview}}` 是**裁剪片段标记**（不是占位符）：
/// 包住的文字只对「有记忆」成立，「无记忆只有指令」形态整段去掉，其余形态
/// 原样保留——话术一个字不回迁代码。`{{#global_empty}}` / `{{#project_empty}}`
/// 包住的「（还没有）」只对「另一层有记忆、这一层还空着」成立：空着的这一层
/// 行照样给、根目录也照给，agent 才知道往哪建这一层的第一条记忆。
pub const PROMPT_MEMORY_GUIDE: VersionedPrompt = VersionedPrompt {
    id: "memory-guide",
    version: 2,
    body: include_str!("../../resources/prompts/memory-guide.md"),
};

/// 会话钉住（对话记忆）块正文（v0.10.0 需求1，v1）。占位符
/// `{{pinned_items}}` 由 memory_inject::render_session_pinned 填成编号的
/// 钉住条目全文。
pub const PROMPT_SESSION_PINNED: VersionedPrompt = VersionedPrompt {
    id: "session-pinned",
    version: 1,
    body: include_str!("../../resources/prompts/session-pinned.md"),
};

/// 记忆引导块**补发形态**的块首状态行：过线 / 压缩后补发时
/// 置于块首，让 agent 知道这是周期性刷新而非新指令；两次注入之间用户改过的
/// 记忆 / 指令以补发版为准。无占位符，memory_inject 经 [`prompt_body`] 整行取用。
pub const PROMPT_MEMORY_GUIDE_RESEND: VersionedPrompt = VersionedPrompt {
    id: "memory-guide-resend",
    version: 1,
    body: include_str!("../../resources/prompts/memory-guide-resend.md"),
};

/// 会话钉住块**补发形态**的块首状态行。无占位符。
pub const PROMPT_SESSION_PINNED_RESEND: VersionedPrompt = VersionedPrompt {
    id: "session-pinned-resend",
    version: 1,
    body: include_str!("../../resources/prompts/session-pinned-resend.md"),
};

/// 记忆引导块「无记忆只有指令」形态的一行说明：两层记忆都空
/// （新用户）时替代概览段，告诉 agent 现在没有记忆、但可以按规则创建。
/// 无占位符。
pub const PROMPT_MEMORY_GUIDE_EMPTY_NOTE: VersionedPrompt = VersionedPrompt {
    id: "memory-guide-empty-note",
    version: 1,
    body: include_str!("../../resources/prompts/memory-guide-empty-note.md"),
};

// ---- 任务指挥台：人和主智能体（分派者）商量时附在用户消息后面的说明块（`<JISHU-TASK-TALK>`）----
//
// 这些话术原内联在 `command_center/talk.rs` 里、没登记也没台账，本批改了它两次
// 台账零记录。按话术文件化纪律（内部提示词正文只存话术目录，一文件一话术，
// 禁止话术回迁代码内联）迁入本目录，内容逐字不变（两种措辞 × 三种任务状态
// 渲染出来的整块各有一份对照，见 `command_center/tests/fixtures/task-talk/`）。拼装方是
// `command_center::talk::talk_context_block_with`：任务目标、任务现状、步骤清单是代码按档案算的，
// 这里只管措辞。动作怎么交有两种措辞（调 jishu_action 工具 / 回复最后写动作块），由接入层的判定选。

/// 说明块的第一句（告诉分派者它现在的身份：只分派、不执行）+【自你上次看过以后】那一段的读法
/// （v0.10.2 需求15 批次02，02 的 14.1）。无占位符。
pub const PROMPT_TASK_TALK_OPENING: VersionedPrompt = VersionedPrompt {
    id: "task-talk-opening",
    version: 2,
    body: include_str!("../../resources/prompts/task-talk-opening.md"),
};

/// 【怎么回答】——动作怎么交有两种措辞，住在同一份里：裁剪片段 `{{#tool}}`（调用 jishu_action 工具）
/// / `{{#text}}`（回复最后写动作块），由接入层的判定二选一。v0.10.2 需求15 批次02（02 的 15.1 ~ 15.3）
/// 加了九个调度动作的写法和「什么情况用哪个」：小调度当场做、大调整照旧 replan、先看再动手；
/// `look` 只有带工具的主会话能用，那一行包在 `{{#tool}}` 里。v0.10.2 需求15（决策清单 E59）：给某一步
/// 带一句话 / 让它接着做统一指 `continue`——那句引导与随包扩展 `jishu-lead-action.ts` 的工具描述是
/// 同一句，`command_center::tests::talk` 的对照用例钉着两处字面一致。
pub const PROMPT_TASK_TALK_HOW_TO_ANSWER: VersionedPrompt = VersionedPrompt {
    id: "task-talk-how-to-answer",
    version: 5,
    body: include_str!("../../resources/prompts/task-talk-how-to-answer.md"),
};

/// 【现在要做的事】——任务还没有方案时的起手规则（当轮交出**完整方案**：只问一次、没说的细节自己定）。
/// 占位符 `{{plan_step}}`（第 2 条）、`{{after_answer_step}}`（第 5 条）、
/// `{{plan_brief}}`（出方案要用的材料和要求，`command_center::talk::plan_brief_block` 拼）由
/// `command_center::talk::talk_context_block_with` 填。
pub const PROMPT_TASK_TALK_START: VersionedPrompt = VersionedPrompt {
    id: "task-talk-start",
    version: 2,
    body: include_str!("../../resources/prompts/task-talk-start.md"),
};

/// 起手规则第 2 条（定得下来这一轮就把完整方案交出来）。裁剪片段 `{{#tool}}` / `{{#text}}` 同上。
pub const PROMPT_TASK_TALK_PLAN_STEP: VersionedPrompt = VersionedPrompt {
    id: "task-talk-plan-step",
    version: 1,
    body: include_str!("../../resources/prompts/task-talk-plan-step.md"),
};

/// 起手规则第 5 条（人答完不再问第二个，直接交完整方案）。裁剪片段 `{{#tool}}` / `{{#text}}` 同上。
pub const PROMPT_TASK_TALK_ASKED: VersionedPrompt = VersionedPrompt {
    id: "task-talk-asked",
    version: 1,
    body: include_str!("../../resources/prompts/task-talk-asked.md"),
};

/// v0.10.3 需求1：说明块里的【执行者方式】改成「执行者由你自己配」（四级顺序 + tag 动作的约定）。
/// v2 起没有统一 / 分步指定的两分支；占位符 `{{default}}`（默认执行者）。
pub const PROMPT_TASK_TALK_EXECUTORS: VersionedPrompt = VersionedPrompt {
    id: "task-talk-executors",
    version: 2,
    body: include_str!("../../resources/prompts/task-talk-executors.md"),
};

/// v0.10.3 需求1：公共段【执行者推荐】（智能体任务数据集算出来的按角色排序）。占位符
/// `{{recommendation_lines}}`（代码拼好的数据行）；裁剪片段 `{{#has_recommendations}}`
/// （没有可推荐的整段不出）。
pub const PROMPT_TASK_AGENT_RECOMMENDATIONS: VersionedPrompt = VersionedPrompt {
    id: "task-agent-recommendations",
    version: 1,
    body: include_str!("../../resources/prompts/task-agent-recommendations.md"),
};

// ---- 任务指挥台：引擎请模型做事的轮次话术（`task-*`，D54 第一步「原样搬」）----
//
// 引擎问分派者 / 执行者的那些轮次（出方案、调整方案、安排下一批、复核、处置、三档
// 审批、步骤指令、返工 / 推进 / 续跑）的正文原先内联在 `command_center/{prompts,
// batch_prompts,handle,engine,handoff}.rs` 里，拼装散在三十多个函数与常量中。按
// 话术文件化纪律迁入本目录，**内容逐字不变**（每种轮次 × 分支组合渲染出的整段各留
// 一份对照，`command_center/tests/fixtures/task-prompts/`，逐字节有用例守）。拼装方是
// `command_center::{prompt_render,prompts}`：统一的「先裁剪片段、后填占位符」渲染，
// 代码侧只构造槽位与动态数据行。整卷模板的段尾换行是内容的一部分，取用时走
// `VersionedPrompt::body_raw`（不裁尾随空白，见 `prompt_render` 模块说明）。

/// 分派者·首次出方案考卷。占位符 `{{json_only}}`、`{{goal}}`、`{{projects}}`、
/// `{{agents}}`、`{{worktree}}`（开了 Worktree 模式的任务带，v0.10.2 需求16；没开填空）、
/// `{{split_rules}}`、`{{plan_format}}`（公共段子模板的渲染结果）；
/// 裁剪片段 `{{#corrective}}`（上一次输出被退回时的纠正说明，内含 `{{reason}}`）。
pub const PROMPT_TASK_DISPATCH: VersionedPrompt = VersionedPrompt {
    id: "task-dispatch",
    version: 2,
    body: include_str!("../../resources/prompts/task-dispatch.md"),
};

/// 公共段：【Worktree 模式】那一段（v0.10.2 需求16，02 第 2.4 节，E30）——任务开了 Worktree 模式时
/// 给主智能体的每一份话术（三种考卷、人在主会话里说话的说明块）都带。占位符 `{{integration_branch}}`。
pub const PROMPT_TASK_WORKTREE: VersionedPrompt = VersionedPrompt {
    id: "task-worktree",
    version: 2,
    body: include_str!("../../resources/prompts/task-worktree.md"),
};

/// 分派者·调整方案考卷。占位符同上（`{{split_rules}}` 换成 `{{instruction}}` 与
/// `{{current_plan}}`，输出格式样例含 redo 字段、内联在正文里）；裁剪片段
/// `{{#corrective}}`、`{{#no_steps}}`（还没有任何步骤）、`{{#worktree_format}}` /
/// `{{#plain_format}}`（输出格式样例二选一：开了 Worktree 模式的任务带 `worktree` 字段）。
/// v0.10.3 需求3 批次05（v7）：规则 7 写全 session 的四种写法（序号 / 方案 id / 批内方案 id /
/// 完整 id），并写明「没开跑的不能沿用 → 依赖进 depends_on、自己开新会话」。
pub const PROMPT_TASK_REPLAN: VersionedPrompt = VersionedPrompt {
    id: "task-replan",
    // v5（v0.10.3 需求3 第 2 件）：depends_on 也认任务里已有步骤的显示序号 / 方案 id /
    // 完整 id（【当前方案】的步骤行带上了序号），调整规则同步。
    // v6（2026-12-24 批次02 反馈）：调整规则加第 8 条（provider / model 成对写、没点名
    // 不写、写错退回），输出格式样例带上这两个字段。
    // v7（2026-12-25 批次05 反馈）：规则 7 写全 session 的四种写法（序号 / 方案 id /
    // 批内方案 id / 完整 id），写明「没开跑的不能沿用 → 依赖进 depends_on、自己开新会话」。
    // v7（2026-12-26 批次06 反馈）：【当前方案】每步列方案 id（短 id，由代码填）；调整规则写清
    // 「保留的步骤 id 写它的方案 id」、在跑的内容变了默认不打断（要停下重来写 restart）、删掉
    // 「或完整 id」；输出格式样例带 restart。
    // v8（2026-12-26 收口并版）：批次05 与批次06 各自的 v7 合入同一条集成分支，两边的规则
    // 全部保留（正文逐字不变，合并时已自动并好），只并版登记，对照样本按并版后重出。
    version: 8,
    body: include_str!("../../resources/prompts/task-replan.md"),
};

/// 分派者·调整方案落地前的影响面确认考卷（v0.10.3 需求3 批次06 反馈）：校验通过的调整方案会停掉
/// 正在执行的步骤时，落地前先让分派者核对影响面、答 land / drop（审批档同款的确认门）。占位符
/// `{{json_only}}`、`{{instruction}}`、`{{impact}}`（四个计数那一句）；裁剪片段 `{{#stop_running}}`
/// （有要停掉的在跑步骤时带名单与一句说明，填 `{{stop_running}}`）。
pub const PROMPT_TASK_REPLAN_CONFIRM: VersionedPrompt = VersionedPrompt {
    id: "task-replan-confirm",
    version: 1,
    body: include_str!("../../resources/prompts/task-replan-confirm.md"),
};

/// 分派者·安排下一批考卷。占位符 `{{json_only}}`、`{{goal}}`、`{{instruction}}`、
/// `{{history}}`（前面的批次，抬头句在正文里）、`{{projects}}`、`{{agents}}`、`{{worktree}}`；
/// 裁剪片段 `{{#corrective}}`、`{{#worktree_format}}` / `{{#plain_format}}`（同上）。
pub const PROMPT_TASK_BATCH: VersionedPrompt = VersionedPrompt {
    id: "task-batch",
    // v5（2026-12-24 批次02 反馈）：【安排要求】加第 8 条（provider / model 成对写、没点名
    // 不写、写错退回），输出格式样例带上这两个字段。
    version: 5,
    body: include_str!("../../resources/prompts/task-batch.md"),
};

/// 分派者·复核一步。占位符 `{{json_only}}`、`{{goal}}`、`{{step_title}}`、
/// `{{step_instruction}}`、`{{executor_output}}`；裁剪片段 `{{#empty_output}}`
/// （执行者这一轮没有任何文字回复时的兜底句）。
pub const PROMPT_TASK_REVIEW: VersionedPrompt = VersionedPrompt {
    id: "task-review",
    // v3（v0.10.3 需求3 第 3 件）：「受阻」的口径改为「这一步停下来、由分派者处置」
    // （不再写成「必须由用户决定」；非人工审核档不指向问人）；结论可带可选的 release
    // 数组（复核轮的放行出口，乙方向）。
    // v4（v0.10.3 需求3 批次07）：release 的例子改成字符串数组 `"release": ["17"]`、写明「序号或 id，
    // 字符串或数字都认」，只教一种写法——与解析口径对齐（`VerdictDoc.release` 改用 `string_or_vec`）。
    // 2026-12-26 收口LM 复核时旧例子 `[17]` 被只认字符串的解析整份拒掉，暂缓的收口步骤没放出来。
    version: 4,
    body: include_str!("../../resources/prompts/task-review.md"),
};

/// 分派者·处置出状况的步骤。占位符 `{{json_only}}`、`{{goal}}`、`{{step_title}}`、
/// `{{step_instruction}}`、四种状况各自的动态内容（`{{idle_secs}}`、`{{threshold_secs}}`、
/// `{{progress_lines}}`、`{{since_secs}}`、`{{question}}`、`{{reason}}`、`{{executor_reply}}`、
/// `{{dep_title}}`、`{{happened}}`）、`{{dependents}}`、`{{corrective_tail}}`；裁剪片段
/// `{{#stuck}}` / `{{#blocked}}` / `{{#failed}}` / `{{#deps_blocked}}`（出了什么事四选一）、
/// `{{#no_progress}}` / `{{#has_progress}}`、`{{#empty_output}}` / `{{#has_output}}`、
/// `{{#has_dependents}}`、`{{#can_wait}}` 等五个菜单行、`{{#rules_stuck_last}}` /
/// `{{#rules_stuck}}` / `{{#rules_other}}`（判定规则三选一）。
pub const PROMPT_TASK_HANDLE: VersionedPrompt = VersionedPrompt {
    id: "task-handle",
    // v4（v0.10.3 需求2 后半）：加「把事带到用户面前」的问人规矩——必须用户定的事先用提问工具
    // 问用户（带建议）、按答复选动作，问不了 / 没人答才 escalate（task-rule-ask 公共段）；
    // 人工审核档多一段「要用户亲自审核」的说明（先问、有答复才按动作执行）。
    version: 4,
    body: include_str!("../../resources/prompts/task-handle.md"),
};

/// 分派者·智能裁决。占位符 `{{json_only}}`、`{{goal}}`、`{{step}}`、`{{request}}`、
/// `{{risk}}`、`{{choice_values}}`（四个选项值的公共段）。
pub const PROMPT_TASK_DECIDE: VersionedPrompt = VersionedPrompt {
    id: "task-decide",
    version: 2,
    body: include_str!("../../resources/prompts/task-decide.md"),
};

/// 分派者·人工审核的请求交给用户（v0.10.3 需求2 后半：主智能体自己出提问卡、带建议，
/// 用户答复后回决定；全托管高风险同卷，多高风险说明片段）。占位符 `{{json_only}}`、`{{goal}}`、
/// `{{step}}`、`{{request}}`、`{{choice_values}}`；裁剪片段 `{{#high_risk}}`（高风险说明 + `{{category}}`）。
pub const PROMPT_TASK_ESCALATE: VersionedPrompt = VersionedPrompt {
    id: "task-escalate",
    version: 3,
    body: include_str!("../../resources/prompts/task-escalate.md"),
};

/// 公共段：裁决 / 转述两份考卷里逐字相同的四个选项值（approve / deny / option / text）。
/// 不带尾换行，拼在整卷的行里。
pub const PROMPT_TASK_CHOICE_VALUES: VersionedPrompt = VersionedPrompt {
    id: "task-choice-values",
    version: 1,
    body: include_str!("../../resources/prompts/task-choice-values.md"),
};

/// 公共段：方案校验没过时回给分派者（人直接调整时报给用户）的原因。占位符 `{{id}}`、`{{name}}`；
/// 裁剪片段 `{{#project_locked}}`（任务限定了项目范围）/ `{{#project_open}}`（没限定）。
/// v0.10.3 需求10 起加沿用会话这一族的十二个片段（占位符 `{{target_label}}`、`{{source_label}}`、
/// `{{raw}}`、`{{position}}`、`{{target_project}}`、`{{source_project}}`、`{{target_agent}}`、
/// `{{source_agent}}`、`{{status}}`、`{{a}}`、`{{b}}`）：`{{#session_cycle}}`（沿用链成环）、
/// `{{#session_kept_no_session}}` / `{{#session_new_step}}`（要沿用的本方案步骤没有会话——已有步骤
/// 没开跑过 / 新步骤）、`{{#session_no_position}}`（序号在任务里不存在）、`{{#session_unknown}}`
/// （session 写法认不出）、`{{#inherit_no_session}}` / `{{#inherit_project}}` / `{{#inherit_agent}}` /
/// `{{#inherit_running}}` / `{{#inherit_status}}`（确认45 的五个条件各一句）、`{{#session_same_no_deps}}`
/// （同一批两步共用一个会话却没有先后依赖）。填进考卷的纠正说明（`{{reason}}`），所以也是话术。
/// v3（v0.10.3 需求3 批次05）：沿用族的退回原因各带「建议改成什么」（沿用 → depends_on 接在
/// 它后面 + session 写 "new" 开新会话；项目 / 执行者不符 → 换源头或开新会话；认不出 → 四种
/// 写法各给例），让模型一轮就能改对。
pub const PROMPT_TASK_REASONS: VersionedPrompt = VersionedPrompt {
    id: "task-reasons",
    version: 3,
    body: include_str!("../../resources/prompts/task-reasons.md"),
};

/// 考卷里步骤行的「太长」提示（v0.10.3 需求10，确认44）：一个步骤的会话轮数过了超长线，在
/// 「已跑 N 轮」后面添这一句——提示不强制，照常允许沿用。无占位符、无裁剪片段，单行不带尾换行
/// （超长线在 `command_center::batch_prompts::LONG_SESSION_TURNS`）。
pub const PROMPT_TASK_LONG_SESSION: VersionedPrompt = VersionedPrompt {
    id: "task-long-session",
    version: 1,
    body: include_str!("../../resources/prompts/task-long-session.md"),
};

/// 调整方案校验没过时交回主会话的说明（v0.10.3 需求3 批次05）：主智能体经 jishu_action 交的
/// 调整没过校验，引擎不再只把失败挂在卡片上——把原因连着改法建议交回给它（`send_lead_messages`
/// 的正常说话路径），让它自己把要求改对再交，最多交回 [`crate::command_center::dispatch::MAX_REPLAN_RETRIES`]
/// 轮，仍不过才停下等人。占位符 `{{reason}}`（校验退回的原因，含改法建议）。
pub const PROMPT_TASK_REPLAN_RETRY: VersionedPrompt = VersionedPrompt {
    id: "task-replan-retry",
    version: 1,
    body: include_str!("../../resources/prompts/task-replan-retry.md"),
};

/// 分派者·把用户的答复转达给执行者。占位符 `{{json_only}}`、`{{step}}`、`{{request}}`、
/// `{{user_answer}}`。
pub const PROMPT_TASK_RELAY: VersionedPrompt = VersionedPrompt {
    id: "task-relay",
    version: 1,
    body: include_str!("../../resources/prompts/task-relay.md"),
};

/// 分派者·任务完成后的汇报要求（v0.10.2 需求15 批次11，D28 甲同批：用户 2026-12-21 早裁决
/// 「主会话的汇报要和普通会话一样发给我」）：hub 把「任务已完成」连同保底摘要的事实行作为
/// 一条普通消息经正常说话路径送进主会话（`command_center/completion.rs` 的
/// `completion_report_message`），这份话术（汇报要求）包在 `<JISHU-TASK-COMPLETION-REPORT>`
/// 标记对里附在消息的后缀位，主会话的回话就是对话流里一条普通的助手消息。v2 起话术不再
/// 带占位符——事实已在同一条消息的引子里，这里只写汇报要求。
pub const PROMPT_TASK_COMPLETION_REPORT: VersionedPrompt = VersionedPrompt {
    id: "task-completion-report",
    version: 2,
    body: include_str!("../../resources/prompts/task-completion-report.md"),
};

/// 分派者·停下等人时向用户说明情况的考卷（v0.10.2 需求15 批次08 第 4 件）：hub 替用户在主会话
/// 里落一句转告，话术（说明要求）包在 `<JISHU-TASK-STOPPED-REPORT>` 标记对里附在后面，主会话
/// 按它用自己的话向用户说明为什么停、建议怎么办。占位符 `{{step_position}}`、`{{step_title}}`、
/// `{{stop_text}}`；裁剪片段 `{{#has_suggestion}}`（系统给的建议，有则带）。
pub const PROMPT_TASK_STOPPED_REPORT: VersionedPrompt = VersionedPrompt {
    id: "task-stopped-report",
    version: 1,
    body: include_str!("../../resources/prompts/task-stopped-report.md"),
};

/// 执行者·步骤指令（第 1 批与后续批同一个模板）。占位符 `{{goal}}`、`{{prior_lines}}`、
/// `{{position}}`、`{{title}}`、`{{instruction}}`、`{{note}}`、`{{completion}}`、
/// `{{worktree_path}}` / `{{worktree_branch}}` / `{{integration_branch}}`（v0.10.2 需求16 的工作地点
/// 前缀）；裁剪片段 `{{#has_prior}}`、`{{#has_note}}`、`{{#tier_auto}}` / `{{#tier_smart}}` /
/// `{{#tier_manual}}`（审核档三选一）、`{{#in_worktree}}`（这一步在自己的树里执行时的工作地点段）。
pub const PROMPT_TASK_EXECUTOR: VersionedPrompt = VersionedPrompt {
    id: "task-executor",
    // v4（v0.10.3 需求3 第 4 件）：【执行要求】加防呆规矩——长命令带超时或日志落盘、
    // 测试用跑完就退出的方式、提交带说明；不再靠主智能体在处置里现教。
    version: 4,
    body: include_str!("../../resources/prompts/task-executor.md"),
};

/// 【前情】的首句（批次之间共享上下文的抬头，`batch_prompts::prior_context` 用）：后面每批每步的
/// 数据行由代码按档案拼（那些是数据行，不入话术目录）。
pub const PROMPT_TASK_PRIOR: VersionedPrompt = VersionedPrompt {
    id: "task-prior",
    version: 1,
    body: include_str!("../../resources/prompts/task-prior.md"),
};

/// 三档审批考卷共用的「正在执行的步骤」块（`prompts::step_seg` 用）：块头是成句话术；
/// `{{title}}`、`{{instruction}}` 是数据行（截断在代码里做）。
pub const PROMPT_TASK_STEP: VersionedPrompt = VersionedPrompt {
    id: "task-step",
    version: 1,
    body: include_str!("../../resources/prompts/task-step.md"),
};

/// 执行者·返工。占位符 `{{title}}`、`{{note}}`、`{{rework_instruction}}`、`{{reminder}}`；
/// 裁剪片段 `{{#has_note}}`。
pub const PROMPT_TASK_REWORK: VersionedPrompt = VersionedPrompt {
    id: "task-rework",
    version: 1,
    body: include_str!("../../resources/prompts/task-rework.md"),
};

/// 执行者·推进（用户补一句话）。占位符 `{{title}}`、`{{message}}`、`{{reminder}}`。
pub const PROMPT_TASK_FOLLOW_UP: VersionedPrompt = VersionedPrompt {
    id: "task-follow-up",
    version: 1,
    body: include_str!("../../resources/prompts/task-follow-up.md"),
};

/// 执行者·打断续跑。占位符 `{{title}}`、`{{idle_secs}}`、`{{instruction}}`、`{{reminder}}`。
pub const PROMPT_TASK_RESUME: VersionedPrompt = VersionedPrompt {
    id: "task-resume",
    version: 1,
    body: include_str!("../../resources/prompts/task-resume.md"),
};

/// 公共段：「只输出一个 JSON 对象」那一句（分派者各轮开头）。无占位符。
pub const PROMPT_TASK_JSON_ONLY: VersionedPrompt = VersionedPrompt {
    id: "task-json-only",
    version: 1,
    body: include_str!("../../resources/prompts/task-json-only.md"),
};

/// 公共段：【任务目标】【验收标准】块。占位符 `{{goal}}`、`{{acceptance}}`；裁剪片段
/// `{{#filled}}` / `{{#blank}}`（验收标准填了 / 未填，互斥）。
pub const PROMPT_TASK_GOAL: VersionedPrompt = VersionedPrompt {
    id: "task-goal",
    version: 1,
    body: include_str!("../../resources/prompts/task-goal.md"),
};

/// 公共段：【可用项目】块。占位符 `{{project_lines}}`；裁剪片段 `{{#locked}}` /
/// `{{#unlocked}}`（两种标题句互斥）、`{{#auto_register}}`（未限定范围才说的自动登记句）。
pub const PROMPT_TASK_PROJECTS: VersionedPrompt = VersionedPrompt {
    id: "task-projects",
    version: 2,
    body: include_str!("../../resources/prompts/task-projects.md"),
};

/// 公共段：【执行智能体】块。v2（v0.10.3 需求1）：「统一 / 分步指定」两段合成一段「你自己配」，
/// 写明四级顺序（你点名的 → 你以前说的 → 按推荐 → 默认）。占位符 `{{default_executor}}`、
/// `{{others}}`；裁剪片段 `{{#has_others}}` / `{{#no_others}}`。
pub const PROMPT_TASK_AGENTS: VersionedPrompt = VersionedPrompt {
    id: "task-agents",
    version: 2,
    body: include_str!("../../resources/prompts/task-agents.md"),
};

/// 公共段：【拆分要求】（考卷与对话里出方案的材料共用）。裁剪片段 `{{#worktree}}`
/// （v0.10.2 需求16：开了 Worktree 模式的任务多一条「划树」的规则；没开的一字不减）。
pub const PROMPT_TASK_SPLIT_RULES: VersionedPrompt = VersionedPrompt {
    id: "task-split-rules",
    // v4（2026-12-24 批次02 反馈）：加第 7 条（provider / model 成对写、没点名不写、
    // 写错退回）；划树那条顺延为第 8 条。
    version: 4,
    body: include_str!("../../resources/prompts/task-split-rules.md"),
};

/// 公共段：方案 JSON 样例那一行（考卷【输出格式】与材料【每一步怎么写】共用）。裁剪片段
/// `{{#worktree}}` / `{{#plain}}`（v0.10.2 需求16：开了 Worktree 模式的任务，样例里多一个
/// `worktree` 字段；没开的和从前逐字相同）。
pub const PROMPT_TASK_PLAN_FORMAT: VersionedPrompt = VersionedPrompt {
    id: "task-plan-format",
    // v3（2026-12-24 批次02 反馈）：样例带上 provider / model 两个字段（空串 = 没点名）。
    version: 3,
    body: include_str!("../../resources/prompts/task-plan-format.md"),
};

/// 公共段：执行者收尾约定——调 `jishu_step_result` 工具上报（`{{#tool}}`，含报不成时回明文的兜底）
/// / 回复最后一行写 STEP_RESULT 行（`{{#text}}`），按收尾方式二选一。占位符 `{{tool}}`。
/// v2 是并档口径（话术台账「并档的版本号从并入内容的历史最高版本起步」）：并入的
/// `task-completion-tool` 此前改过一版措辞（历史最高 v2），新 id 从 v2 起数。
pub const PROMPT_TASK_COMPLETION: VersionedPrompt = VersionedPrompt {
    id: "task-completion",
    version: 2,
    body: include_str!("../../resources/prompts/task-completion.md"),
};

/// 公共段：一轮结尾的提醒，同样 `{{#tool}}` / `{{#text}}` 二选一（渲染后去掉尾换行，拼进短轮模板的最后一行）。
/// v2 是并档口径（同上）：并入的 `task-reminder-tool` 历史最高 v2，新 id 从 v2 起数。
pub const PROMPT_TASK_REMINDER: VersionedPrompt = VersionedPrompt {
    id: "task-reminder",
    version: 2,
    body: include_str!("../../resources/prompts/task-reminder.md"),
};

/// 公共段：三档审批共用的请求块（工具审批 / 执行者提问两种形态）。占位符
/// `{{approval_lines}}`、`{{question}}`、`{{options_block}}`、`{{custom}}`（代码拼好的数据行）；
/// 裁剪片段 `{{#approval}}` / `{{#interaction}}`。
pub const PROMPT_TASK_REQUEST: VersionedPrompt = VersionedPrompt {
    id: "task-request",
    version: 2,
    body: include_str!("../../resources/prompts/task-request.md"),
};

/// 公共段：对话里【出方案的要求】起的整段（填进 task-talk-start 的 `{{plan_brief}}`）。
/// v3（v0.10.3 需求1）：`agent` 字段那句改成「你自己配」、多了 `{{recommendations}}`
/// （【执行者推荐】整段，公共段 `task-agent-recommendations` 渲染好了填进来）。占位符
/// `{{projects}}`、`{{split_rules}}`、`{{plan_format}}`、`{{recommendations}}`、`{{others}}`；
/// 裁剪片段 `{{#agent_no_others}}` / `{{#agent_others}}`（`agent` 字段两变体）。
pub const PROMPT_TASK_PLAN_BRIEF: VersionedPrompt = VersionedPrompt {
    id: "task-plan-brief",
    version: 3,
    body: include_str!("../../resources/prompts/task-plan-brief.md"),
};

/// 执行者步骤指令的附注，五种情形住同一份、按情形留一个裁剪片段：`{{#retry}}`（发送失败自动重试）、
/// `{{#resume}}`（重新执行）、`{{#inherit}}`（沿用会话的第一轮，v0.10.3 需求10：占位符
/// `{{prev_position}}`、`{{prev_title}}`、`{{title}}`）、`{{#redo}}` / `{{#redo_no_reason}}`（换执行者重做，
/// 用户说了 / 没说不满意哪里）。另有 `{{#dirty_tree}}`（v0.10.2 需求16：工作树里有上一次留下的没提交的
/// 改动）——它和前几种情形**叠着用**（重派 / 恢复 / 重试的附注后面单独再接这一句）。占位符 `{{reason}}`
/// （只有 redo 用）。
pub const PROMPT_TASK_NOTES: VersionedPrompt = VersionedPrompt {
    id: "task-notes",
    version: 4,
    body: include_str!("../../resources/prompts/task-notes.md"),
};

// ---- 主智能体经 `jishu_action` 交来「给某一步补一句话」时回给它的回执（v0.10.1 需求4，2026-12-14
// 公司体验反馈第 7 条：回执照实际结果说）。做成了的那句前面拼 `talk::LEAD_ACTION_ACCEPTED`；另两句是做不成的原因。
// 填充方：`command_center::talk::land_handed_instruct_tool`。

/// 补话回执，三种结果住同一份、留一个裁剪片段：`{{#ok}}`（占位符 `{{position}}`、`{{title}}`）、
/// `{{#missing}}`（`{{step}}`、`{{steps}}`：现有的步骤各是第几步、叫什么）、
/// `{{#failed}}`（`{{position}}`、`{{title}}`、`{{reason}}`）。
pub const PROMPT_TASK_RECEIPT_INSTRUCT: VersionedPrompt = VersionedPrompt {
    id: "task-receipt-instruct",
    version: 2,
    body: include_str!("../../resources/prompts/task-receipt-instruct.md"),
};

/// 【自你上次看过以后】那一段的抬头（v0.10.2 需求15 批次02，02 的 14.1）：给主会话的每张考卷
/// 和人在主会话里说话时附的现状块都带；占位符 `{{lines}}` 是代码按时间线挑好的「- 」行。
/// 段落整体（含前后的换行）由代码拼，这一份只管抬头句。
pub const PROMPT_TASK_SINCE_SEEN: VersionedPrompt = VersionedPrompt {
    id: "task-since-seen",
    version: 1,
    body: include_str!("../../resources/prompts/task-since-seen.md"),
};

/// 九个调度动作的回执（v0.10.2 需求15 批次02，02 的 15.3）：做成 / 没做成两种结果住同一份、
/// 留一个裁剪片段：`{{#ok}}`（`{{result}}`：执行体按动作拼的结果句）、`{{#failed}}`（`{{reason}}`）。
/// `look` 的回执就是它的内容，不走这一份。
pub const PROMPT_TASK_RECEIPT_SCHEDULE: VersionedPrompt = VersionedPrompt {
    id: "task-receipt-schedule",
    version: 1,
    body: include_str!("../../resources/prompts/task-receipt-schedule.md"),
};

// ---- 任务指挥台「引擎请模型做事」话术的公共段（第二步去重）：几份整卷模板里逐字相同的段落只住在这里，
// 谁用谁渲染后填进自己的占位符。四份都是单行 / 片段，文件**不带尾换行**（拼在整卷的行里）。----

/// 处置判定规则里「打断」那一条（疑似卡住的两种情形各用一次）。无占位符。
pub const PROMPT_TASK_RULE_INTERRUPT: VersionedPrompt = VersionedPrompt {
    id: "task-rule-interrupt",
    version: 1,
    body: include_str!("../../resources/prompts/task-rule-interrupt.md"),
};

/// 处置判定规则里「交给人」那一条（三种情形各用一次）。无占位符。
pub const PROMPT_TASK_RULE_ESCALATE: VersionedPrompt = VersionedPrompt {
    id: "task-rule-escalate",
    version: 1,
    body: include_str!("../../resources/prompts/task-rule-escalate.md"),
};

/// 处置判定规则里「先问用户」那一条（v0.10.3 需求2 后半：三种情形各用一次）——必须用户定的事
/// 先用提问工具问用户（带建议），按答复选动作；问不了 / 没人答才 escalate。无占位符。
pub const PROMPT_TASK_RULE_ASK: VersionedPrompt = VersionedPrompt {
    id: "task-rule-ask",
    version: 1,
    body: include_str!("../../resources/prompts/task-rule-ask.md"),
};

/// 处置判定规则里「补一句话」那一条。裁剪片段 `{{#can_hear}}`：这一步还在执行、它还收得到话
/// （疑似卡住）时多出「，而它还收得到话」。
pub const PROMPT_TASK_RULE_INSTRUCT: VersionedPrompt = VersionedPrompt {
    id: "task-rule-instruct",
    version: 1,
    body: include_str!("../../resources/prompts/task-rule-instruct.md"),
};

/// 【出了什么事】里执行者最后的回复那一小块（受阻 / 失败两种状况各用一次）。占位符 `{{executor_reply}}`；
/// 裁剪片段 `{{#empty_output}}`（这一轮没有任何文字回复）、`{{#has_output}}`（有回复）。
pub const PROMPT_TASK_EXECUTOR_REPLY: VersionedPrompt = VersionedPrompt {
    id: "task-executor-reply",
    version: 1,
    body: include_str!("../../resources/prompts/task-executor-reply.md"),
};

// ---- v0.10.1 需求6：切换智能体时给接手的智能体的那段内部提示词（`<JISHU-AGENT-HANDOFF>`）----
//
// 两种情形各一份：接手别的智能体做过的会话、切回自己之前做过的会话（说的是「它不在的这段时间里」的事）。
// 任务里某一步换人重做用第一份（多出任务目标 / 这一步的指令 / 不满意的地方 / 产出摘要那一段）。
// 占位符与裁剪片段由 `session_handoff::prompt::render` 填。

/// 接手时的那段内部提示词。占位符：`{{from_agent}}`、`{{task_goal}}`、`{{step_instruction}}`、
/// `{{dissatisfaction}}`、`{{output_summary}}`、`{{user_messages}}`、`{{answer_summaries}}`、
/// `{{process_notes}}`、`{{attachments}}`、`{{source_records}}`（接手之前各段的原会话文件在哪，D16 乙）、
/// `{{unreadable}}`；按情形才出的裁剪片段 `{{#task}}`、`{{#dissatisfaction}}`、`{{#output}}`、`{{#process}}`、
/// `{{#attachments}}`、`{{#records}}`、`{{#unreadable}}`。
pub const PROMPT_AGENT_HANDOFF: VersionedPrompt = VersionedPrompt {
    id: "agent-handoff",
    version: 2,
    body: include_str!("../../resources/prompts/agent-handoff.md"),
};

/// 切回之前用过的智能体时的那段内部提示词。占位符同上（没有任务那几段）。
pub const PROMPT_AGENT_HANDOFF_RETURN: VersionedPrompt = VersionedPrompt {
    id: "agent-handoff-return",
    version: 2,
    body: include_str!("../../resources/prompts/agent-handoff-return.md"),
};

/// 开了 Worktree 模式的会话每一回合的告知（v0.10.2 需求16 第二步，02 第 1.2 节 / E29）。
/// 占位符由 `chat.rs worktree_notice_block` 填：`{{dir}}`（此刻在哪）、`{{branch}}`、`{{base}}`
/// （树从哪拉的，`{{#has_base}}` 知道才说）、`{{merge_back}}`（做完合回哪条）、`{{root}}` /
/// `{{short}}`（第三方的约定：树的根目录和命名规矩）、`{{next}}`（回合进行中插话时换树的目的地）；
/// 裁剪片段 `{{#in_main}}` / `{{#in_tree}}`（还在主目录 / 进了树，互斥）、`{{#tool}}` / `{{#cli}}`
/// （内置智能体的工具 / 命令行约定，互斥——02 第 4 节；随包扩展「工作树工具」被关掉时也走
/// `{{#cli}}`）、`{{#has_base}}`、`{{#switching}}`（「进入」记了新树、这一句还在旧目录里跑时
/// 多带的那句）。注入形态是用户消息的**后缀**（见 [`WORKTREE_NOTICE_OPEN`]）。
/// v2：改回后缀注入（v1 误做成前缀，违反架构文档「注入与标记的硬边界」）；加 `{{#switching}}`
/// 那一句（回合进行中插话的告知按引擎真实的目录说）。
pub const PROMPT_WORKTREE_TURN_NOTICE: VersionedPrompt = VersionedPrompt {
    id: "worktree-turn-notice",
    version: 2,
    body: include_str!("../../resources/prompts/worktree-turn-notice.md"),
};

// ---- 工作树工具（jishu_worktree）各动作回给智能体的话（回话与考卷同理：给模型看的正文入话术目录；
//      动态的数据行——列出来的一行一棵——由代码拼，不入目录）----

/// create 的回话：建好了、从哪拉、还没进去（进去用 enter，本轮要干就 cd）。
/// 占位符 `{{path}}`、`{{branch}}`、`{{base}}`。
pub const PROMPT_WORKTREE_TOOL_CREATED: VersionedPrompt = VersionedPrompt {
    id: "worktree-tool-created",
    version: 1,
    body: include_str!("../../resources/prompts/worktree-tool-created.md"),
};

/// list 的回话：一行一棵的清单由代码拼成 `{{lines}}`（数据行）；一棵都没有时是另一句
/// （裁剪片段 `{{#has}}` / `{{#empty}}` 互斥）。
pub const PROMPT_WORKTREE_TOOL_LISTED: VersionedPrompt = VersionedPrompt {
    id: "worktree-tool-listed",
    version: 1,
    body: include_str!("../../resources/prompts/worktree-tool-listed.md"),
};

/// enter 的回话：下一回合起在那棵树里，本轮还在原目录（本轮要干就 cd）。占位符 `{{path}}`、
/// `{{branch}}`、`{{base}}`（`{{#has_base}}` 知道从哪拉才说那半句）。
pub const PROMPT_WORKTREE_TOOL_ENTERED: VersionedPrompt = VersionedPrompt {
    id: "worktree-tool-entered",
    version: 1,
    body: include_str!("../../resources/prompts/worktree-tool-entered.md"),
};

/// delete 的回话：删掉了（分支留着）、几个会话回了主目录。占位符 `{{released}}`。
pub const PROMPT_WORKTREE_TOOL_REMOVED: VersionedPrompt = VersionedPrompt {
    id: "worktree-tool-removed",
    version: 1,
    body: include_str!("../../resources/prompts/worktree-tool-removed.md"),
};

/// 登记在册的全部内部提示词。启动时的版本锚点日志、登记健全性测试、台账
/// 对账都从这里取——新增话术只改这一处。
///
/// v0.9.8 评审修复轮 R2：此前锚点日志和健全性测试各手抄一份清单，装备目录
/// 话术（equip-catalog）加进来时两处都漏了：锚点少一项、测试少测一个。
pub fn registered_prompts() -> &'static [&'static VersionedPrompt] {
    &[
        &PROMPT_MCP_HINT,
        &PROMPT_IMAGE_DISPATCH,
        &PROMPT_TOOL_HEADER,
        &PROMPT_MCP_SECTION,
        &PROMPT_EQUIP_CATALOG,
        &PROMPT_MEMORY_GUIDE,
        &PROMPT_SESSION_PINNED,
        &PROMPT_MEMORY_GUIDE_RESEND,
        &PROMPT_SESSION_PINNED_RESEND,
        &PROMPT_MEMORY_GUIDE_EMPTY_NOTE,
        // 任务指挥台：人和主智能体商量时的说明块（v0.10.0 终审 Z-P1-8 迁入）。
        &PROMPT_TASK_TALK_OPENING,
        &PROMPT_TASK_TALK_HOW_TO_ANSWER,
        &PROMPT_TASK_TALK_START,
        &PROMPT_TASK_TALK_PLAN_STEP,
        &PROMPT_TASK_TALK_ASKED,
        // v0.10.1 需求4：说明块里的【执行者方式】（统一 / 分步指定，裁剪片段二选一）。
        &PROMPT_TASK_TALK_EXECUTORS,
        // 引擎请模型做事的轮次话术（D54 第一步「原样搬」：12 整卷 + 公共段 + 附注）。
        &PROMPT_TASK_DISPATCH,
        &PROMPT_TASK_WORKTREE,
        &PROMPT_TASK_REPLAN,
        &PROMPT_TASK_REPLAN_CONFIRM,
        &PROMPT_TASK_BATCH,
        &PROMPT_TASK_REVIEW,
        &PROMPT_TASK_HANDLE,
        &PROMPT_TASK_DECIDE,
        &PROMPT_TASK_ESCALATE,
        &PROMPT_TASK_RELAY,
        // v0.10.2 需求15 批次08：任务完成后请主会话汇报的考卷。
        &PROMPT_TASK_COMPLETION_REPORT,
        // v0.10.2 需求15 批次08 第 4 件：停下等人时向用户说明情况的考卷。
        &PROMPT_TASK_STOPPED_REPORT,
        &PROMPT_TASK_EXECUTOR,
        &PROMPT_TASK_PRIOR,
        &PROMPT_TASK_STEP,
        &PROMPT_TASK_REWORK,
        &PROMPT_TASK_FOLLOW_UP,
        &PROMPT_TASK_RESUME,
        &PROMPT_TASK_JSON_ONLY,
        &PROMPT_TASK_GOAL,
        &PROMPT_TASK_PROJECTS,
        &PROMPT_TASK_AGENTS,
        &PROMPT_TASK_AGENT_RECOMMENDATIONS,
        &PROMPT_TASK_SPLIT_RULES,
        &PROMPT_TASK_PLAN_FORMAT,
        &PROMPT_TASK_COMPLETION,
        &PROMPT_TASK_REMINDER,
        &PROMPT_TASK_REQUEST,
        &PROMPT_TASK_PLAN_BRIEF,
        &PROMPT_TASK_NOTES,
        &PROMPT_TASK_RECEIPT_INSTRUCT,
        &PROMPT_TASK_RECEIPT_SCHEDULE,
        &PROMPT_TASK_SINCE_SEEN,
        &PROMPT_TASK_CHOICE_VALUES,
        &PROMPT_TASK_REASONS,
        &PROMPT_TASK_LONG_SESSION,
        // v0.10.3 需求3 批次05：调整方案没成时交回主会话请它改了再交的说明。
        &PROMPT_TASK_REPLAN_RETRY,
        &PROMPT_TASK_RULE_INTERRUPT,
        &PROMPT_TASK_RULE_ESCALATE,
        &PROMPT_TASK_RULE_ASK,
        &PROMPT_TASK_RULE_INSTRUCT,
        &PROMPT_TASK_EXECUTOR_REPLY,
        // v0.10.1 需求6：切换智能体时给接手的智能体的那段内部提示词（接手 / 切回两种）。
        &PROMPT_AGENT_HANDOFF,
        &PROMPT_AGENT_HANDOFF_RETURN,
        // v0.10.2 需求16 第二步：开了 Worktree 模式的会话每一回合的告知；工作树工具各动作的回话。
        &PROMPT_WORKTREE_TURN_NOTICE,
        &PROMPT_WORKTREE_TOOL_CREATED,
        &PROMPT_WORKTREE_TOOL_LISTED,
        &PROMPT_WORKTREE_TOOL_ENTERED,
        &PROMPT_WORKTREE_TOOL_REMOVED,
    ]
}

/// 按登记 id 取话术正文（归一后的标记内正文）。注入方（memory_inject 等）
/// 一律经这里读话术：每个话术文件只在登记处 `include_str!` 一份，别处不再
/// 出现第二份。未登记 → None（守卫测试兜住登记表，运行时调用方按「这块
/// 话术缺失」降级）。
pub fn prompt_body(id: &str) -> Option<String> {
    registered_prompts()
        .iter()
        .find(|prompt| prompt.id == id)
        .map(|prompt| prompt.body())
}

/// 版本锚点一行（`<id> v<版本>` 逗号分隔）。启动日志打印它；历史会话剥离
/// 异常时，先核对这一行与 `resources/prompts/CHANGELOG.md` 是否对得上账。
pub fn version_anchor_line() -> String {
    registered_prompts()
        .iter()
        .map(|prompt| format!("{} v{}", prompt.id, prompt.version))
        .collect::<Vec<_>>()
        .join(", ")
}

// ---------------------------------------------------------------------------
// 回放剥离链（消息载荷面唯一入口）
// ---------------------------------------------------------------------------

/// 剥离全部内部提示词注入块。无标记时原样返回；幂等。
/// 不做历史格式兼容（用户裁决 2026-09-30）：旧小写连字符标记、legacy
/// `[图片处理]` 行前缀与 `[JISHU-PROMT]` 配对块不再剥。
///
/// 顺序按后缀追加的**逆序**：记忆引导块殿后最后、会话钉住块在它之前，所以
/// 这两个块最先剥（v0.10.0 需求1）；其后依次是装备目录、图片派发、MCP 提示、
/// 工具块。各类块互不嵌套，顺序不改变结果——按逆序写只是让阅读顺序与
/// chat.rs compose_tool_message 的追加顺序一一对应。
pub fn strip_internal_prompts(text: &str) -> String {
    strip_task_replan_retry_block(&strip_task_stopped_report_block(
        &strip_task_completion_report_block(
            &strip_worktree_notice_block(&strip_handoff_block(&strip_lead_turn_marker(
                &strip_task_talk_block(&strip_equip_catalog_block(&strip_image_dispatch_block(
                    &strip_mcp_hint_block(&strip_plugins_block(&strip_exec_contract_block(
                        &strip_session_pinned_block(&strip_memory_guide_block(text)),
                    ))),
                ))),
            ))),
        ),
    ))
}

/// 剥离 <JISHU-TASK-STOPPED-REPORT>…</JISHU-TASK-STOPPED-REPORT>（停下等人时 hub 替用户转告、
/// 附给主会话的说明要求，v0.10.2 需求15 批次08 第 4 件）：回放剥掉，用户气泡只留引子句。
fn strip_task_stopped_report_block(text: &str) -> String {
    strip_block(
        text,
        TASK_STOPPED_REPORT_OPEN,
        TASK_STOPPED_REPORT_CLOSE,
        false,
    )
    .unwrap_or_else(|| text.to_string())
}

/// 剥离 <JISHU-TASK-REPLAN-RETRY>…</JISHU-TASK-REPLAN-RETRY>（调整方案没成时交回主会话、
/// 请它改了再交的说明，v0.10.3 需求3 批次05）：回放剥掉，用户气泡只留引子句。
fn strip_task_replan_retry_block(text: &str) -> String {
    strip_block(text, TASK_REPLAN_RETRY_OPEN, TASK_REPLAN_RETRY_CLOSE, false)
        .unwrap_or_else(|| text.to_string())
}

/// 剥离 <JISHU-TASK-COMPLETION-REPORT>…</JISHU-TASK-COMPLETION-REPORT>（任务完成后请主会话
/// 汇报的话术块，v0.10.2 需求15 批次08）：回放剥掉后用户气泡只剩引子句。
fn strip_task_completion_report_block(text: &str) -> String {
    strip_block(text, TASK_COMPLETION_OPEN, TASK_COMPLETION_CLOSE, false)
        .unwrap_or_else(|| text.to_string())
}

/// 剥离 <JISHU-WORKTREE-NOTICE>…</JISHU-WORKTREE-NOTICE>（Worktree 模式的每回合告知，
/// v0.10.2 需求16）：和别的注入块一样追加在用户消息后面，剥掉后留消息本身（v1 时期它曾是
/// 前缀，历史会话日志里剥的也是同一对标记，两头的形态都剥得掉）。
fn strip_worktree_notice_block(text: &str) -> String {
    strip_block(text, WORKTREE_NOTICE_OPEN, WORKTREE_NOTICE_CLOSE, false)
        .unwrap_or_else(|| text.to_string())
}

/// 剥离 <JISHU-AGENT-HANDOFF>…</JISHU-AGENT-HANDOFF>（切换智能体时附在新一段第一条消息后面的那段
/// 内部提示词，v0.10.1 需求6）：会话里不渲染，只留用户自己打的那句。
fn strip_handoff_block(text: &str) -> String {
    strip_block(text, HANDOFF_OPEN, HANDOFF_CLOSE, false).unwrap_or_else(|| text.to_string())
}

/// 剥离 <JISHU-TASK-TALK>…</JISHU-TASK-TALK>（人和分派者说话时附的任务现状块，
/// v0.10.0 公司实测反馈轮装包后第二轮：回放不可见）。
fn strip_task_talk_block(text: &str) -> String {
    strip_block(text, TASK_TALK_OPEN, TASK_TALK_CLOSE, false).unwrap_or_else(|| text.to_string())
}

/// 剥离引擎轮次的标记对 `<JISHU-LEAD-TURN …></JISHU-LEAD-TURN>`（它独占开头一行，连同后面的换行）。
/// 引擎问分派者的消息本来整轮不给人看（`command_center/talk.rs`）；这里剥它是为了会话标题——
/// 标题取自第一条用户消息，不剥会把标记露在会话页标题栏上。
fn strip_lead_turn_marker(text: &str) -> String {
    let mut rest = text;
    let mut prefix = String::new();
    while let Some(start) = rest.find(LEAD_TURN_OPEN) {
        let after = &rest[start..];
        let Some(end_rel) = after.find(LEAD_TURN_CLOSE) else {
            break;
        };
        let after_close = &after[end_rel + LEAD_TURN_CLOSE.len()..];
        prefix.push_str(&rest[..start]);
        rest = after_close.trim_start_matches('\n');
    }
    prefix.push_str(rest);
    prefix
}

/// 引擎轮次标记之后的部分（这条用户消息不是引擎问分派者的轮次 → `None`）。
/// 认标记的地方只有这一个：读会话时整轮不给人看（`command_center/talk.rs` 的 `engine_turn_kind`）、
/// 直播时不交用户消息（`NormalizedEvent::user_message`）都从这里判。
pub fn engine_turn_rest(text: &str) -> Option<&str> {
    text.trim_start().strip_prefix(LEAD_TURN_OPEN)
}

/// 这条用户消息是不是引擎问分派者的轮次（开头带 `<JISHU-LEAD-TURN` 标记）。
pub fn is_engine_turn(text: &str) -> bool {
    engine_turn_rest(text).is_some()
}

/// 回放派生（v0.9.0 需求3 方案 C）：剥全部注入块 + 从工具块 `## <id> — <desc>`
/// 头提取本条消息的工具 id 快照。注入块随 compose 后 prompt 持久化进各家原生
/// JSONL，是每条消息工具快照的唯一保真来源。无工具块时其余注入块照剥。
///
/// 工具块可能不止一段（引擎取消善期多条缓冲消息拼成一条 prompt，每条各带
/// 一套）：每一段里的工具 id 都取（评审修复轮 R3 / P2-7，此前只看第一段）。
pub fn extract_tool_snapshot(text: &str) -> (String, Vec<String>) {
    let mut ids: Vec<String> = Vec::new();
    let mut rest = text;
    while let Some(start) = rest.find(TOOL_BLOCK_OPEN) {
        let from_open = &rest[start..];
        // 未闭合（异常半写）：后面没有完整的工具块了。
        let Some(end_rel) = from_open.find(TOOL_BLOCK_CLOSE) else {
            break;
        };
        let block = &from_open[..end_rel];
        for line in block.lines() {
            if let Some(rest) = line.strip_prefix("## ") {
                if let Some((id, _)) = rest.split_once(" — ") {
                    let id = id.trim();
                    if !id.is_empty() && !ids.iter().any(|x| x == id) {
                        ids.push(id.to_string());
                    }
                }
            }
        }
        rest = &from_open[end_rel + TOOL_BLOCK_CLOSE.len()..];
    }
    (strip_internal_prompts(text), ids)
}

/// 剥离一对标记之间的注入块（回放不可见的统一实现，七种标记共用）。
///
/// - 块在末尾（后缀注入的常态）：只留标记之前的内容。
/// - 块在中间——引擎取消善期多条缓冲消息拼成一条 prompt，前一条消息的注入块
///   夹在两条消息之间：前后两段之间保留一个空行，它们本来就是两条消息。
///   v0.9.8 评审修复轮 R2：此前把块后面的换行全部吃掉，两段之间只剩下前一段
///   结尾处恰好留下的换行；前一段以单个换行收尾时（图片派发块紧跟消息），
///   剥完两段之间只剩一个换行，回放里连成「第一条第二条」。
/// - 同一种块出现不止一次（同样是缓冲合并的形态，每条消息各带一套后缀）：
///   逐个剥到不再出现（评审修复轮 R3 / P2-7，此前只剥第一个，第二个原样
///   留在回放里）。
/// - 未闭合（异常半写）：丢弃其后内容，保守清理。
///
/// `keep_blank_prefix`：标记之前只有空白时要不要原样保留。工具块自 v0.9.5 起
/// 就是「前缀原样保留」的写法，其余六种一直是不保留；各自既有行为这里不改。
fn strip_block(text: &str, open: &str, close: &str, keep_blank_prefix: bool) -> Option<String> {
    let mut current = text.to_string();
    let mut stripped = false;
    while let Some(next) = strip_first_block(&current, open, close, keep_blank_prefix) {
        current = next;
        stripped = true;
    }
    stripped.then_some(current)
}

/// 剥掉文本里第一个 `open…close` 块；没有起始标记 → None。
fn strip_first_block(
    text: &str,
    open: &str,
    close: &str,
    keep_blank_prefix: bool,
) -> Option<String> {
    let start = text.find(open)?;
    let prefix = &text[..start];
    let mut head = String::new();
    if keep_blank_prefix || !prefix.trim().is_empty() {
        head.push_str(prefix);
    }
    let after = match text[start..].find(close) {
        Some(end_rel) => &text[start + end_rel + close.len()..],
        // 未闭合（异常半写）：丢弃其后内容，保守清理。
        None => "",
    };
    let tail = after.trim_start_matches(['\r', '\n']);
    let result = if tail.is_empty() {
        head
    } else if head.trim().is_empty() {
        if keep_blank_prefix {
            format!("{head}{tail}")
        } else {
            tail.to_string()
        }
    } else if after.starts_with(['\r', '\n']) || head.ends_with(['\r', '\n']) {
        // 块独占一行：前后两段之间保留一个空行。
        format!("{}\n\n{tail}", head.trim_end())
    } else {
        // 块嵌在一行中间（用户手输了标记）：直接拼接。
        format!("{head}{tail}")
    };
    Some(result.trim_end().to_string())
}

/// 剥离 <JISHU-EXEC-CONTRACT>…</JISHU-EXEC-CONTRACT>（已退役的任务节点执行
/// 契约）：标记与契约正文一并移除（机器契约，正文不展示）。只为历史会话
/// 日志的回放保留——清除之前落盘的用户消息里仍可能带这种块。
fn strip_exec_contract_block(text: &str) -> String {
    strip_block(text, EXEC_CONTRACT_OPEN, EXEC_CONTRACT_CLOSE, false)
        .unwrap_or_else(|| text.to_string())
}

/// 剥离 <JISHU-TOOL-PLUGINS>…</JISHU-TOOL-PLUGINS>（工具插件注入块）。
fn strip_plugins_block(text: &str) -> String {
    strip_block(text, TOOL_BLOCK_OPEN, TOOL_BLOCK_CLOSE, true).unwrap_or_else(|| text.to_string())
}

/// 剥离 <JISHU-MCP-HINT>…</JISHU-MCP-HINT>（MCP 解析服务提示，展示面不可见）。
fn strip_mcp_hint_block(text: &str) -> String {
    strip_block(text, MCP_HINT_OPEN, MCP_HINT_CLOSE, false).unwrap_or_else(|| text.to_string())
}

/// 剥离 <JISHU-IMAGE-DISPATCH>…</JISHU-IMAGE-DISPATCH>（图片委派提示，展示面不可见）。
fn strip_image_dispatch_block(text: &str) -> String {
    strip_block(text, IMAGE_DISPATCH_OPEN, IMAGE_DISPATCH_CLOSE, false)
        .unwrap_or_else(|| text.to_string())
}

/// 剥离 <JISHU-EQUIP-CATALOG>…</JISHU-EQUIP-CATALOG>（装备目录注入块，
/// 需求5 合并版：agent 信息供给，展示面不可见）。
fn strip_equip_catalog_block(text: &str) -> String {
    strip_block(text, EQUIP_CATALOG_OPEN, EQUIP_CATALOG_CLOSE, false)
        .unwrap_or_else(|| text.to_string())
}

/// 剥离 <JISHU-MEMORY-GUIDE>…</JISHU-MEMORY-GUIDE>（用户记忆与指令引导块，
/// v0.10.0 需求1：后缀里殿后最后，展示面不可见）。
fn strip_memory_guide_block(text: &str) -> String {
    strip_block(text, MEMORY_GUIDE_OPEN, MEMORY_GUIDE_CLOSE, false)
        .unwrap_or_else(|| text.to_string())
}

/// 剥离 <JISHU-SESSION-PINNED>…</JISHU-SESSION-PINNED>（会话钉住块，
/// v0.10.0 需求1：钉住的是用户在别处已经看过的内容，回放不再重复展示）。
fn strip_session_pinned_block(text: &str) -> String {
    strip_block(text, SESSION_PINNED_OPEN, SESSION_PINNED_CLOSE, false)
        .unwrap_or_else(|| text.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dispatch(body: &str) -> String {
        format!("{IMAGE_DISPATCH_OPEN}{body}{IMAGE_DISPATCH_CLOSE}")
    }

    fn mcp(body: &str) -> String {
        format!("{MCP_HINT_OPEN}\n{body}\n{MCP_HINT_CLOSE}")
    }

    fn tool_block(ids: &[(&str, &str)]) -> String {
        let mut out = format!("{TOOL_BLOCK_OPEN}\n");
        for (id, desc) in ids {
            out.push_str(&format!("\n## {id} — {desc}\n用法: {id} run\n"));
        }
        out.push_str(TOOL_BLOCK_CLOSE);
        out
    }

    // ── 登记健全性：正文非空、占位符在位、标记不得混入正文 ──

    #[test]
    fn registry_bodies_sane() {
        // v0.9.8 评审修复轮 R2：清单从登记处取（此前手抄一份，漏了 equip-catalog）。
        for prompt in registered_prompts() {
            let body = prompt.body();
            assert!(!body.trim().is_empty(), "{} 正文为空", prompt.id);
            for marker in [
                TOOL_BLOCK_OPEN,
                MCP_HINT_OPEN,
                IMAGE_DISPATCH_OPEN,
                EXEC_CONTRACT_OPEN,
                EQUIP_CATALOG_OPEN,
                MEMORY_GUIDE_OPEN,
                SESSION_PINNED_OPEN,
            ] {
                assert!(
                    !body.contains(marker),
                    "{} 正文混入标记 {}",
                    prompt.id,
                    marker
                );
            }
            assert!(!body.contains("\r"), "{} 正文含 CR（归一失效）", prompt.id);
        }
        let dispatch_body = PROMPT_IMAGE_DISPATCH.body();
        assert!(
            dispatch_body.contains("{{mcp_clause}}"),
            "缺 {{mcp_clause}} 占位符"
        );
        assert!(
            dispatch_body.contains("{{subagent_model_note}}"),
            "缺 {{subagent_model_note}} 占位符"
        );
        assert!(PROMPT_MCP_HINT
            .body()
            .contains("## jishu-hub — MCP 解析服务"));
        let mcp_section = PROMPT_MCP_SECTION.body();
        assert!(
            mcp_section.contains("{{display_name}}"),
            "缺 {{display_name}} 占位符"
        );
        assert!(
            mcp_section.contains("{{plugin_id}}"),
            "缺 {{plugin_id}} 占位符"
        );
    }

    // ── v0.10.0 需求1（MU-5）：记忆引导块 / 会话钉住块登记与剥离 ──

    /// 两个新标记各自成对、互不为对方的前缀（剥离按标记匹配，前缀重叠会误伤）。
    #[test]
    fn memory_markers_are_distinct_pairs() {
        for (open, close) in [
            (MEMORY_GUIDE_OPEN, MEMORY_GUIDE_CLOSE),
            (SESSION_PINNED_OPEN, SESSION_PINNED_CLOSE),
        ] {
            assert!(open.starts_with("<JISHU-") && open.ends_with('>'));
            // 闭合标记 = 起始标记把首个 `<` 换成 `</`
            assert_eq!(close, open.replacen('<', "</", 1));
            assert!(!open.contains(close) && !close.contains(open));
        }
        assert!(!MEMORY_GUIDE_OPEN.contains("SESSION-PINNED"));
        assert!(!SESSION_PINNED_OPEN.contains("MEMORY-GUIDE"));
    }

    /// 按 id 取话术正文：与登记常量同文；未登记 → None。
    #[test]
    fn prompt_body_lookup_matches_registry() {
        for prompt in registered_prompts() {
            assert_eq!(
                prompt_body(prompt.id).as_deref(),
                Some(prompt.body().as_str())
            );
        }
        assert_eq!(
            prompt_body("memory-guide").as_deref(),
            Some(PROMPT_MEMORY_GUIDE.body().as_str())
        );
        assert!(prompt_body("no-such-prompt").is_none());
        // 登记表里 id 不重复（按 id 查才有唯一解）
        let mut ids: Vec<&str> = registered_prompts().iter().map(|p| p.id).collect();
        ids.sort();
        let count = ids.len();
        ids.dedup();
        assert_eq!(ids.len(), count);
    }

    /// 记忆体系五条话术的正文对账（文档 02）：两条补发状态行、一行「无记忆」
    /// 说明都只含说明本身；两个主话术的占位符在位且不混入标记。
    #[test]
    fn memory_prompts_carry_expected_text() {
        assert_eq!(
            PROMPT_MEMORY_GUIDE_RESEND.body(),
            "（定期同步：以下为用户记忆与指令的最新状态，为此前已注入内容的刷新）"
        );
        assert_eq!(
            PROMPT_SESSION_PINNED_RESEND.body(),
            "（定期同步：以下为用户钉入重点上下文的刷新，非新钉入内容）"
        );
        assert_eq!(
            PROMPT_MEMORY_GUIDE_EMPTY_NOTE.body(),
            "（用户尚未建立记忆；用户要求记住信息时可按上述规则创建）"
        );
        for id in [
            PROMPT_MEMORY_GUIDE_RESEND.id,
            PROMPT_SESSION_PINNED_RESEND.id,
            PROMPT_MEMORY_GUIDE_EMPTY_NOTE.id,
        ] {
            assert_eq!(
                prompt_body(id).map(|b| b.lines().count()),
                Some(1),
                "{id} 应是单行话术"
            );
        }
        let guide = PROMPT_MEMORY_GUIDE.body();
        for ph in [
            "{{global_overview}}",
            "{{project_name}}",
            "{{project_overview}}",
            "{{global_root}}",
            "{{project_root}}",
            "{{instructions}}",
        ] {
            assert!(guide.contains(ph), "memory-guide 缺占位符 {ph}");
        }
        assert!(PROMPT_SESSION_PINNED.body().contains("{{pinned_items}}"));
    }

    /// 任务指挥台「引擎请模型做事」那批模板：关键占位符与裁剪片段标记在位——漏一个
    /// 拼装方就填不上，渲染结果的对照另有 `command_center::tests::task_prompts` 钉着。
    #[test]
    fn task_prompt_bodies_carry_their_placeholders() {
        for (prompt, needles) in [
            (
                &PROMPT_TASK_DISPATCH,
                vec![
                    "{{json_only}}",
                    "{{goal}}",
                    "{{projects}}",
                    "{{agents}}",
                    "{{split_rules}}",
                    "{{plan_format}}",
                    "{{#corrective}}",
                    "{{reason}}",
                ],
            ),
            (
                &PROMPT_TASK_REPLAN,
                vec![
                    "{{instruction}}",
                    "{{current_plan}}",
                    "{{#no_steps}}",
                    "{{#corrective}}",
                    "\"redo\": false",
                    // v0.10.2 需求15（02 第 7 节）：没改的步骤只写 id。
                    "{\"id\": \"s1\"}",
                    // v0.10.3 需求3 批次06：默认不打断、要停下重来写 restart。
                    "\"restart\": false",
                ],
            ),
            (
                &PROMPT_TASK_REPLAN_CONFIRM,
                vec![
                    "{{json_only}}",
                    "{{instruction}}",
                    "{{impact}}",
                    "{{#stop_running}}",
                    "{{stop_running}}",
                    "\"decision\": \"land\"",
                    "\"decision\": \"drop\"",
                ],
            ),
            (
                &PROMPT_TASK_BATCH,
                vec!["{{history}}", "【前面的批次】", "{{#corrective}}"],
            ),
            (
                &PROMPT_TASK_REVIEW,
                vec![
                    "{{step_title}}",
                    "{{step_instruction}}",
                    "{{executor_output}}",
                    "{{#empty_output}}",
                    "\"verdict\"",
                    // v0.10.3 需求3 批次07：release 例子只教字符串数组这一种写法，且写明数字也认。
                    "\"release\": [\"17\"]",
                    "字符串或数字都认",
                ],
            ),
            (
                &PROMPT_TASK_HANDLE,
                vec![
                    "{{#stuck}}",
                    "{{#blocked}}",
                    "{{#failed}}",
                    "{{#deps_blocked}}",
                    "{{#can_wait}}",
                    "{{#rules_stuck_last}}",
                    "{{#rules_stuck}}",
                    "{{#rules_other}}",
                    "{{executor_reply_block}}",
                    "{{rule_interrupt}}",
                    "{{rule_instruct}}",
                    "{{rule_escalate}}",
                    // v0.10.3 需求2 后半：问人规矩与人工审核档说明。
                    "{{rule_ask}}",
                    "{{#manual_review}}",
                    "{{corrective_tail}}",
                ],
            ),
            (
                &PROMPT_TASK_DECIDE,
                vec![
                    "{{goal}}",
                    "{{step}}",
                    "{{request}}",
                    "{{risk}}",
                    "{{choice_values}}",
                    "\"decision\"",
                ],
            ),
            (
                &PROMPT_TASK_ESCALATE,
                // v0.10.3 需求2 后半：不再转述（summary/suggestion 退役）——出卡 + 回决定。
                vec![
                    "{{request}}",
                    "{{choice_values}}",
                    "提问工具",
                    "{{#high_risk}}",
                    "{{category}}",
                    "\"decision\"",
                ],
            ),
            (&PROMPT_TASK_RELAY, vec!["{{user_answer}}", "\"reply\""]),
            (
                &PROMPT_TASK_EXECUTOR,
                vec![
                    "{{#has_prior}}",
                    "{{#has_note}}",
                    "{{#tier_auto}}",
                    "{{#tier_review}}",
                    "{{tier_handoff}}",
                    "{{completion}}",
                ],
            ),
            (
                &PROMPT_TASK_REWORK,
                vec!["{{#has_note}}", "{{rework_instruction}}", "{{reminder}}"],
            ),
            (&PROMPT_TASK_FOLLOW_UP, vec!["{{message}}", "{{reminder}}"]),
            (
                &PROMPT_TASK_RESUME,
                vec!["{{idle_secs}}", "{{instruction}}", "{{reminder}}"],
            ),
            (
                &PROMPT_TASK_GOAL,
                vec!["{{goal}}", "{{#filled}}", "{{#blank}}"],
            ),
            (
                &PROMPT_TASK_PROJECTS,
                vec![
                    "{{#locked}}",
                    "{{#unlocked}}",
                    "{{#auto_register}}",
                    "{{project_lines}}",
                    // v0.10.2 需求15（02 第 7 节）：没列出来的个数那句。
                    "{{#capped}}",
                    "{{omitted_count}}",
                ],
            ),
            (
                &PROMPT_TASK_AGENTS,
                vec![
                    "{{#has_others}}",
                    "{{#no_others}}",
                    "{{default_executor}}",
                    "{{others}}",
                ],
            ),
            (
                &PROMPT_TASK_AGENT_RECOMMENDATIONS,
                vec!["{{#has_recommendations}}", "{{recommendation_lines}}"],
            ),
            (
                &PROMPT_TASK_COMPLETION,
                vec!["{{#tool}}", "{{#text}}", "{{tool}}"],
            ),
            (&PROMPT_TASK_REMINDER, vec!["{{#tool}}", "{{#text}}"]),
            (
                &PROMPT_TASK_REQUEST,
                vec![
                    "{{#approval}}",
                    "{{#interaction}}",
                    "{{approval_lines}}",
                    "{{question}}",
                    "{{options_block}}",
                    "{{custom}}",
                ],
            ),
            (
                &PROMPT_TASK_PLAN_BRIEF,
                vec![
                    "{{projects}}",
                    "{{split_rules}}",
                    "{{plan_format}}",
                    "{{recommendations}}",
                    "{{#agent_no_others}}",
                    "{{#agent_others}}",
                ],
            ),
            (
                &PROMPT_TASK_NOTES,
                vec![
                    "{{#retry}}",
                    "{{#resume}}",
                    "{{#redo}}",
                    "{{#redo_no_reason}}",
                    "{{#dirty_tree}}",
                    "{{reason}}",
                ],
            ),
            (
                &PROMPT_TASK_RECEIPT_INSTRUCT,
                vec![
                    "{{#ok}}",
                    "{{#missing}}",
                    "{{#failed}}",
                    "{{position}}",
                    "{{title}}",
                    "{{step}}",
                    "{{steps}}",
                    "{{reason}}",
                ],
            ),
            (
                &PROMPT_TASK_RECEIPT_SCHEDULE,
                vec!["{{#ok}}", "{{#failed}}", "{{result}}", "{{reason}}"],
            ),
            (&PROMPT_TASK_SINCE_SEEN, vec!["{{lines}}"]),
            (
                &PROMPT_TASK_CHOICE_VALUES,
                vec!["\"approve\"", "\"text:<你的回答>\""],
            ),
            (
                &PROMPT_TASK_REASONS,
                vec![
                    "{{#project_locked}}",
                    "{{#project_open}}",
                    "{{id}}",
                    "{{name}}",
                ],
            ),
            // 说明块里按情形二选一的几份：两种措辞住在同一份里，靠片段标记裁。
            (
                &PROMPT_TASK_TALK_HOW_TO_ANSWER,
                vec![
                    "{{#tool}}",
                    "{{#text}}",
                    // v0.10.2 需求15 批次02：九个调度动作的写法（look 那行只在带工具的措辞里）。
                    "\"type\": \"look\"",
                    "\"type\": \"edit_step\"",
                    "照旧走 replan",
                ],
            ),
            (&PROMPT_TASK_TALK_PLAN_STEP, vec!["{{#tool}}", "{{#text}}"]),
            (&PROMPT_TASK_TALK_ASKED, vec!["{{#tool}}", "{{#text}}"]),
            (&PROMPT_TASK_TALK_EXECUTORS, vec!["{{default}}"]),
            (&PROMPT_TASK_RULE_INSTRUCT, vec!["{{#can_hear}}"]),
            (
                &PROMPT_TASK_EXECUTOR_REPLY,
                vec!["{{#empty_output}}", "{{executor_reply}}", "{{#has_output}}"],
            ),
        ] {
            let body = prompt.body();
            for needle in needles {
                assert!(body.contains(needle), "{} 缺 {}", prompt.id, needle);
            }
        }
    }

    /// 真实后缀顺序（chat.rs compose_tool_message）：消息 → 工具块 → 装备目录 →
    /// 会话钉住 → 记忆引导。整体剥净只留消息，工具快照照常取到。
    #[test]
    fn strips_suffix_memory_blocks_appended_last() {
        let equip = format!("{EQUIP_CATALOG_OPEN}\n目录正文\n{EQUIP_CATALOG_CLOSE}");
        let pinned = format!(
            "{SESSION_PINNED_OPEN}\n# 重点上下文（用户从本对话钉入）\n\n1. 端口是 48080\n{SESSION_PINNED_CLOSE}"
        );
        let guide = format!(
            "{MEMORY_GUIDE_OPEN}\n# 用户记忆与指令\n\n- 全局记忆：a.md | 摘要\n\n## 用户指令（每轮生效）\n\n回答用中文\n{MEMORY_GUIDE_CLOSE}"
        );
        let injected = format!(
            "你好\n\n{}\n\n{equip}\n\n{pinned}\n\n{guide}",
            tool_block(&[("gh", "GitHub CLI")])
        );
        assert_eq!(strip_internal_prompts(&injected), "你好");
        let (clean, ids) = extract_tool_snapshot(&injected);
        assert_eq!(clean, "你好");
        assert_eq!(ids, vec!["gh".to_string()]);
        // 只有记忆引导块（补发的常态：常常只有它一块）
        let only_guide = format!("继续\n\n{guide}");
        assert_eq!(strip_internal_prompts(&only_guide), "继续");
        // 只有钉住块
        let only_pinned = format!("继续\n\n{pinned}");
        assert_eq!(strip_internal_prompts(&only_pinned), "继续");
        // 两个块单独出现也幂等
        for text in [only_guide.as_str(), only_pinned.as_str(), injected.as_str()] {
            let once = strip_internal_prompts(text);
            assert_eq!(strip_internal_prompts(&once), once);
        }
    }

    // ── 新后缀注入形态（v0.9.5 起：用户消息在前，注入块追加在后）──

    #[test]
    fn strips_suffix_dispatch_only() {
        let injected = format!("帮我看图\n{}", dispatch("识图路由话术"));
        assert_eq!(strip_internal_prompts(&injected), "帮我看图");
        let (clean, ids) = extract_tool_snapshot(&injected);
        assert_eq!(clean, "帮我看图");
        assert!(ids.is_empty());
    }

    #[test]
    fn strips_suffix_dispatch_then_mcp() {
        // compose_tool_message 真实后缀顺序：消息 → 图片派发 → MCP 提示
        let injected = format!("帮我看图\n{}\n\n{}", dispatch("话术"), mcp("MCP 提示"));
        assert_eq!(strip_internal_prompts(&injected), "帮我看图");
    }

    #[test]
    fn strips_suffix_dispatch_then_tool_block() {
        let block = tool_block(&[("gh", "GitHub CLI")]);
        let injected = format!("帮我看图\n{}\n\n{}", dispatch("话术"), block);
        let (clean, ids) = extract_tool_snapshot(&injected);
        assert_eq!(clean, "帮我看图");
        assert_eq!(ids, vec!["gh".to_string()]);
    }

    #[test]
    fn strips_suffix_mcp_only() {
        let injected = format!("普通消息\n\n{}", mcp("MCP 提示"));
        assert_eq!(strip_internal_prompts(&injected), "普通消息");
    }

    /// 历史会话兼容（v0.10.0）：执行契约块已随任务实现清除、不再注入，但
    /// 清除之前落盘的用户消息里仍带它——回放剥离必须把标记与契约正文一并
    /// 剥净（标记对与剥离分支为此保留）。
    #[test]
    fn strips_suffix_exec_contract_with_body() {
        let injected = format!(
            "实现登录页面\n\n{}Task Orchestrator execution contract:\n- read_files: true\n{}",
            EXEC_CONTRACT_OPEN, EXEC_CONTRACT_CLOSE
        );
        assert_eq!(strip_internal_prompts(&injected), "实现登录页面");
        let (clean, ids) = extract_tool_snapshot(&injected);
        assert_eq!(clean, "实现登录页面");
        assert!(ids.is_empty());
    }

    // ── 旧格式不兼容裁决（用户裁决 2026-09-30）：小写连字符标记与 legacy
    //    纯行/配对块不剥，原样返回 ──

    #[test]
    fn legacy_formats_are_not_stripped() {
        // v0.9.5 重构前的旧小写标记：按版本级裁决不兼容，原样保留。
        let old = "<jishu-image-dispatch>话术</jishu-image-dispatch>\n帮我看图";
        assert_eq!(strip_internal_prompts(old), old);
        // legacy [图片处理] 行 / [JISHU-PROMT] 配对块：同理不剥。
        assert_eq!(
            strip_internal_prompts("[图片处理] 提示\n正文"),
            "[图片处理] 提示\n正文"
        );
        assert_eq!(
            strip_internal_prompts("[JISHU-PROMT:开始]\n契约\n[JISHU-PROMT:结束]\n\n正文"),
            "[JISHU-PROMT:开始]\n契约\n[JISHU-PROMT:结束]\n\n正文"
        );
    }

    // ── 快照派生与通用性质 ──

    #[test]
    fn extract_snapshot_no_block_passthrough() {
        assert_eq!(strip_internal_prompts("普通消息"), "普通消息");
        let (clean, ids) = extract_tool_snapshot("hello");
        assert_eq!(clean, "hello");
        assert!(ids.is_empty());
    }

    #[test]
    fn extract_snapshot_dedup_keeps_order() {
        let block = tool_block(&[("a", "A"), ("b", "B"), ("a", "A 重复")]);
        let (clean, ids) = extract_tool_snapshot(&format!("{block}\n\nmsg"));
        assert_eq!(clean, "msg");
        assert_eq!(ids, vec!["a".to_string(), "b".to_string()]);
    }

    #[test]
    fn extract_snapshot_unclosed_tool_block_drops_tail() {
        let broken = format!("msg\n{TOOL_BLOCK_OPEN}\nbroken");
        assert_eq!(strip_internal_prompts(&broken), "msg");
    }

    #[test]
    fn strip_is_idempotent_and_handles_crlf() {
        let block = tool_block(&[("a", "A")]);
        let suffix = format!("hi\r\n\r\n{block}");
        let once = strip_internal_prompts(&suffix);
        assert_eq!(once, "hi");
        assert_eq!(strip_internal_prompts(&once), once);
    }

    // ── v0.9.8 评审修复轮 R2 ──

    /// 注入块夹在两条消息中间（取消善期多条缓冲消息拼成一条 prompt）：剥离后
    /// 两段之间保留一个空行。修前把块后面的换行全部吃掉，前一段以单个换行
    /// 收尾时两段连成「第一条第二条」。七种标记逐个验，紧凑 / 宽松 / CRLF。
    #[test]
    fn block_between_two_messages_keeps_paragraph_break() {
        let blocks = [
            (TOOL_BLOCK_OPEN, tool_block(&[("gh", "GitHub CLI")])),
            (MCP_HINT_OPEN, mcp("MCP 提示")),
            (IMAGE_DISPATCH_OPEN, dispatch("识图路由话术")),
            (
                EXEC_CONTRACT_OPEN,
                format!("{EXEC_CONTRACT_OPEN}契约正文{EXEC_CONTRACT_CLOSE}"),
            ),
            (
                EQUIP_CATALOG_OPEN,
                format!("{EQUIP_CATALOG_OPEN}目录正文{EQUIP_CATALOG_CLOSE}"),
            ),
            (
                SESSION_PINNED_OPEN,
                format!("{SESSION_PINNED_OPEN}钉住正文{SESSION_PINNED_CLOSE}"),
            ),
            (
                MEMORY_GUIDE_OPEN,
                format!("{MEMORY_GUIDE_OPEN}引导正文{MEMORY_GUIDE_CLOSE}"),
            ),
        ];
        for (open, block) in &blocks {
            let expected = "第一条\n\n第二条";
            let tight = format!("第一条\n{block}\n第二条");
            assert_eq!(
                strip_internal_prompts(&tight),
                expected,
                "块 {open} 夹在中间（紧凑）"
            );
            assert_eq!(extract_tool_snapshot(&tight).0, expected);
            let loose = format!("第一条\n\n{block}\n\n第二条");
            assert_eq!(
                strip_internal_prompts(&loose),
                expected,
                "块 {open} 夹在中间（宽松）"
            );
            let crlf = format!("第一条\r\n{block}\r\n第二条");
            assert_eq!(
                strip_internal_prompts(&crlf),
                expected,
                "块 {open} 夹在中间（CRLF）"
            );
        }
        // 块嵌在一行中间（用户手输了标记）：块本身剥掉、前后直接拼接，不插入空行。
        assert_eq!(
            strip_internal_prompts(&format!("前 {TOOL_BLOCK_OPEN}块{TOOL_BLOCK_CLOSE} 后")),
            "前  后"
        );
    }

    /// 评审修复轮 R3（P2-7）：缓冲合并后每条消息各带一套后缀——同一种块出现
    /// 两次（分别跟在两条消息后面，或挨着排在一起），两处都剥掉，两条消息
    /// 之间保留一个空行。修前只剥第一个，第二个原样留在回放里。
    #[test]
    fn repeated_block_is_stripped_wherever_it_sits() {
        let blocks = [
            (TOOL_BLOCK_OPEN, tool_block(&[("gh", "GitHub CLI")])),
            (MCP_HINT_OPEN, mcp("MCP 提示")),
            (IMAGE_DISPATCH_OPEN, dispatch("识图路由话术")),
            (
                EXEC_CONTRACT_OPEN,
                format!("{EXEC_CONTRACT_OPEN}契约正文{EXEC_CONTRACT_CLOSE}"),
            ),
            (
                EQUIP_CATALOG_OPEN,
                format!("{EQUIP_CATALOG_OPEN}目录正文{EQUIP_CATALOG_CLOSE}"),
            ),
            (
                SESSION_PINNED_OPEN,
                format!("{SESSION_PINNED_OPEN}钉住正文{SESSION_PINNED_CLOSE}"),
            ),
            (
                MEMORY_GUIDE_OPEN,
                format!("{MEMORY_GUIDE_OPEN}引导正文{MEMORY_GUIDE_CLOSE}"),
            ),
        ];
        for (open, block) in &blocks {
            // 真实形态：第一条消息带后缀块，换行，第二条消息带同一个后缀块。
            let merged = format!("第一条\n\n{block}\n第二条\n\n{block}");
            let stripped = strip_internal_prompts(&merged);
            assert_eq!(stripped, "第一条\n\n第二条", "块 {open} 出现两次");
            assert!(!stripped.contains(open), "块 {open} 不留裸露的标记");
            // 两个块挨在一起（两条消息的后缀排到一处）。
            let adjacent = format!("第一条\n\n{block}\n{block}\n\n第二条");
            assert_eq!(
                strip_internal_prompts(&adjacent),
                "第一条\n\n第二条",
                "块 {open} 挨着出现两次"
            );
            assert_eq!(extract_tool_snapshot(&merged).0, "第一条\n\n第二条");
        }
    }

    /// 评审修复轮 R3（P2-7）：缓冲合并的两条消息各带一段工具块——两段里的
    /// 工具 id 都取到（修前只看第一段）。
    #[test]
    fn tool_ids_are_collected_from_every_block() {
        let first = tool_block(&[("gh", "GitHub CLI")]);
        let second = tool_block(&[("gh", "GitHub CLI"), ("npm:ext-b", "乙扩展")]);
        let (text, ids) = extract_tool_snapshot(&format!("第一条\n\n{first}\n第二条\n\n{second}"));
        assert_eq!(text, "第一条\n\n第二条");
        assert_eq!(
            ids,
            vec!["gh".to_string(), "npm:ext-b".to_string()],
            "第二段里的工具也要取到，重复的不多记"
        );
    }

    /// 版本锚点行列出登记在册的每一个话术（装备目录也在——修前漏掉）。
    #[test]
    fn version_anchor_line_lists_every_registered_prompt() {
        let line = version_anchor_line();
        for prompt in registered_prompts() {
            let item = format!("{} v{}", prompt.id, prompt.version);
            assert!(line.contains(&item), "锚点缺 {item}：{line}");
        }
        assert!(line.contains(&format!(
            "{} v{}",
            PROMPT_EQUIP_CATALOG.id, PROMPT_EQUIP_CATALOG.version
        )));
    }

    /// v0.10.1 需求6：切换智能体时附在新一段第一条消息后面的那段内部提示词
    /// （`<JISHU-AGENT-HANDOFF>`）回放时剥净——在后缀、夹在两条消息之间、出现两次都剥；
    /// 工具快照照常取到。
    #[test]
    fn strips_agent_handoff_block() {
        let block = format!("{HANDOFF_OPEN}\n【接力说明】前面的情况\n{HANDOFF_CLOSE}");
        assert_eq!(
            strip_internal_prompts(&format!("继续完成\n\n{block}")),
            "继续完成"
        );
        assert_eq!(
            strip_internal_prompts(&format!("第一条\n{block}\n第二条")),
            "第一条\n\n第二条"
        );
        assert_eq!(
            strip_internal_prompts(&format!("第一条\n\n{block}\n第二条\n\n{block}")),
            "第一条\n\n第二条"
        );
        let (clean, ids) = extract_tool_snapshot(&format!(
            "继续\n\n{}\n\n{block}",
            tool_block(&[("gh", "GitHub CLI")])
        ));
        assert_eq!(clean, "继续");
        assert_eq!(ids, vec!["gh".to_string()]);
        // 标记对成对、与别的标记互不为前缀。
        assert_eq!(HANDOFF_CLOSE, HANDOFF_OPEN.replacen('<', "</", 1));
        assert!(HANDOFF_OPEN.starts_with("<JISHU-") && HANDOFF_OPEN.ends_with('>'));
    }

    /// v0.10.2 需求16 第二步：每回合告知的占位符 / 裁剪片段在位；渲染出四种形态（主目录 / 在树 ×
    /// 工具 / 命令行）各自成句、不漏 `{{`；换树那一句只在 `{{#switching}}` 开时出现；后缀注入
    /// 形态的剥离（v1 时期的前缀形态是历史日志，也要剥得掉）。
    #[test]
    fn worktree_turn_notice_variants_and_stripping() {
        let body = PROMPT_WORKTREE_TURN_NOTICE.body();
        for needle in [
            "{{#in_main}}",
            "{{#in_tree}}",
            "{{#tool}}",
            "{{#cli}}",
            "{{#has_base}}",
            "{{#switching}}",
            "{{dir}}",
            "{{branch}}",
            "{{base}}",
            "{{merge_back}}",
            "{{root}}",
            "{{short}}",
            "{{next}}",
        ] {
            assert!(body.contains(needle), "缺 {needle}");
        }
        let render = |clips: &[(&str, bool)], fills: &[(&str, &str)]| {
            crate::command_center::prompt_render::render(&PROMPT_WORKTREE_TURN_NOTICE, clips, fills)
                .trim()
                .to_string()
        };
        fn fills<'a>(
            dir: &'a str,
            branch: &'a str,
            base: &'a str,
            merge_back: &'a str,
            root: &'a str,
        ) -> Vec<(&'a str, &'a str)> {
            vec![
                ("dir", dir),
                ("branch", branch),
                ("base", base),
                ("merge_back", merge_back),
                ("root", root),
                ("short", "01a2b3c4"),
            ]
        }
        // 主目录 × 工具：说的三件事——模式开着、在主目录哪条分支、先建树再进去。
        let main_tool = render(
            &[
                ("in_main", true),
                ("in_tree", false),
                ("tool", true),
                ("cli", false),
                ("switching", false),
            ],
            &fills(
                "D:/work/app",
                "feature_v0.10.2",
                "",
                "feature_v0.10.2",
                "D:/work/app/.jishu-hub/worktrees",
            ),
        );
        assert!(main_tool.starts_with("Worktree 模式已开。你现在在项目主目录 D:/work/app（分支 feature_v0.10.2），还没有建工作树。"));
        assert!(main_tool.contains("先用工作树工具"));
        assert!(
            !main_tool.contains("git worktree add"),
            "带工具的不给命令行约定"
        );
        assert!(main_tool.ends_with("做完合回 feature_v0.10.2。"));
        // 主目录 × 命令行（第三方）：给根目录和命名规矩（02 第 4 节）。
        let main_cli = render(
            &[
                ("in_main", true),
                ("in_tree", false),
                ("tool", false),
                ("cli", true),
                ("switching", false),
            ],
            &fills(
                "D:/work/app",
                "feature_v0.10.2",
                "",
                "feature_v0.10.2",
                "D:/work/app/.jishu-hub/worktrees",
            ),
        );
        assert!(
            main_cli.contains("wt-01a2b3c4-<序号>"),
            "命名规矩带着会话短号：{main_cli}"
        );
        assert!(
            main_cli.contains("D:/work/app/.jishu-hub/worktrees"),
            "给树的根目录"
        );
        assert!(!main_cli.contains("工作树工具"));
        // 在树 × 工具：说清在哪棵树、哪条分支、从哪拉（不知道「从哪拉」就不说那半句）。
        let tree_tool_known = render(
            &[
                ("in_tree", true),
                ("in_main", false),
                ("tool", true),
                ("cli", false),
                ("has_base", true),
                ("switching", false),
            ],
            &fills(
                "D:/work/app/.jishu-hub/worktrees/wt-01a2b3c4-1",
                "wt-01a2b3c4-1",
                "feature_v0.10.2",
                "feature_v0.10.2",
                "",
            ),
        );
        assert!(tree_tool_known.contains("你现在在工作树 D:/work/app/.jishu-hub/worktrees/wt-01a2b3c4-1（分支 wt-01a2b3c4-1，从 feature_v0.10.2 拉）"), "{tree_tool_known}");
        let tree_tool_unknown = render(
            &[
                ("in_tree", true),
                ("in_main", false),
                ("tool", true),
                ("cli", false),
                ("has_base", false),
                ("switching", false),
            ],
            &fills(
                "D:/work/app/.jishu-hub/worktrees/wt-01a2b3c4-1",
                "wt-01a2b3c4-1",
                "",
                "feature_v0.10.2",
                "",
            ),
        );
        assert!(
            tree_tool_unknown.contains("（分支 wt-01a2b3c4-1）"),
            "不知道从哪拉就不说那半句：{tree_tool_unknown}"
        );
        assert!(!tree_tool_unknown.contains("从  拉"));
        // 四种形态都渲染完整（没有漏填的占位符），没开 `{{#switching}}` 就不带那一句。
        for text in [&main_tool, &main_cli, &tree_tool_known, &tree_tool_unknown] {
            assert!(!text.contains("{{"), "漏填：{text}");
            assert!(
                text.starts_with("Worktree 模式已开。"),
                "三件事的头一件（模式开着）：{text}"
            );
            assert!(!text.contains("下一回合起"), "没换树不多带那一句：{text}");
        }
        // 换树的那一句（回合进行中插话）：照 `{{next}}` 说「下一回合起在工作树 X」。
        let switching = render(
            &[
                ("in_main", true),
                ("in_tree", false),
                ("tool", true),
                ("cli", false),
                ("switching", true),
            ],
            &[
                ("dir", "D:/work/app"),
                ("branch", "feature_v0.10.2"),
                ("base", ""),
                ("merge_back", "feature_v0.10.2"),
                ("root", "D:/work/app/.jishu-hub/worktrees"),
                ("short", "01a2b3c4"),
                ("next", "D:/work/app/.jishu-hub/worktrees/wt-01a2b3c4-2"),
            ],
        );
        assert!(
            switching.contains("下一回合起在工作树 D:/work/app/.jishu-hub/worktrees/wt-01a2b3c4-2"),
            "换树那句要说目的地：{switching}"
        );
        assert!(
            switching.contains("这一句还在原来的目录里"),
            "换树那句要说明这句还在旧目录：{switching}"
        );
        // 后缀注入形态（v2 起）：剥掉标记和正文，只留用户的话（中间、出现两次也剥——缓冲合并的
        // 形态）；v1 时期的前缀形态是历史日志，同样剥得掉。
        let block = |text: &str| format!("{WORKTREE_NOTICE_OPEN}\n{text}\n{WORKTREE_NOTICE_CLOSE}");
        assert_eq!(
            strip_internal_prompts(&format!("用户的话\n\n{}", block(&main_tool))),
            "用户的话"
        );
        assert_eq!(
            strip_internal_prompts(&format!(
                "第一条\n{}\n用户的话\n{}",
                block(&main_tool),
                block(&tree_tool_known)
            )),
            "第一条\n\n用户的话"
        );
        assert_eq!(
            strip_internal_prompts(&format!("{}\n\n用户的话", block(&main_tool))),
            "用户的话",
            "v1 的前缀形态（历史日志）也要剥得掉"
        );
        // 标记对成对、与别的标记互不为前缀。
        assert_eq!(
            WORKTREE_NOTICE_CLOSE,
            WORKTREE_NOTICE_OPEN.replacen('<', "</", 1)
        );
    }

    /// 话术三件套缺一件不算落地：登记在册的每个话术，台账的占位符表里都得有
    /// 「id | 版本」这一行。
    #[test]
    fn registry_matches_prompt_changelog() {
        let changelog = include_str!("../../resources/prompts/CHANGELOG.md");
        for prompt in registered_prompts() {
            let row = format!("| {} | {} |", prompt.id, prompt.version);
            assert!(
                changelog.contains(&row),
                "台账缺行或版本对不上：{row:?}（话术 {}）",
                prompt.id
            );
        }
    }

    /// 工作树工具各动作的回话（从代码内联迁入，内容逐字不变）：四种各渲染一遍——
    /// 关键句在、没有漏填的 `{{`；list 的两种形态（有 / 没有树）都成句。
    #[test]
    fn worktree_tool_replies_render_complete() {
        let created = crate::command_center::prompt_render::render(
            &PROMPT_WORKTREE_TOOL_CREATED,
            &[],
            &[
                ("path", "D:/p/.jishu-hub/worktrees/wt-1-1"),
                ("branch", "wt-1-1"),
                ("base", "main"),
            ],
        );
        assert!(
            created.starts_with(
                "工作树建好了：D:/p/.jishu-hub/worktrees/wt-1-1（分支 wt-1-1，从 main 拉）。"
            ),
            "{created}"
        );
        assert!(created.contains("要进去用 enter"), "{created}");
        let listed_has = crate::command_center::prompt_render::render(
            &PROMPT_WORKTREE_TOOL_LISTED,
            &[("has", true), ("empty", false)],
            &[(
                "lines",
                "- D:/p/.jishu-hub/worktrees/wt-1-1（分支 wt-1-1，本会话在用，干净）",
            )],
        );
        assert!(
            listed_has.starts_with("这个会话名下的工作树：\n- D:/p/"),
            "{listed_has}"
        );
        let listed_empty = crate::command_center::prompt_render::render(
            &PROMPT_WORKTREE_TOOL_LISTED,
            &[("has", false), ("empty", true)],
            &[("lines", "")],
        );
        assert_eq!(listed_empty, "这个会话名下还没有工作树。");
        let entered = crate::command_center::prompt_render::render(
            &PROMPT_WORKTREE_TOOL_ENTERED,
            &[("has_base", true)],
            &[
                ("path", "D:/p/.jishu-hub/worktrees/wt-1-2"),
                ("branch", "wt-1-2"),
                ("base", "main"),
            ],
        );
        assert!(
            entered.starts_with("下一回合起在工作树 D:/p/.jishu-hub/worktrees/wt-1-2（分支 wt-1-2，从 main 拉）里干活；"),
            "{entered}"
        );
        assert!(
            entered.contains("命令前面带 cd D:/p/.jishu-hub/worktrees/wt-1-2。"),
            "{entered}"
        );
        let removed = crate::command_center::prompt_render::render(
            &PROMPT_WORKTREE_TOOL_REMOVED,
            &[],
            &[("released", "2")],
        );
        assert_eq!(removed, "工作树删掉了（分支留着）；2 个会话回到了主目录。");
        for text in [&created, &listed_has, &entered, &removed] {
            assert!(!text.contains("{{"), "漏填：{text}");
        }
    }
}
