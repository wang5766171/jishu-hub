use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct InteractionOption {
    pub option_id: String,
    pub label: String,
    pub description: Option<String>,
}

/// Which transport surfaced a structured interaction. Drives delivery routing
/// (see `agent::interaction::delivery_hint_for`). Defaults to `Unspecified` so
/// legacy/persisted events (without the field) deserialize safely.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum InteractionTransport {
    #[default]
    Unspecified,
    PiRpc,
    AcpPreferred,
    CodexAppServer,
    Cli,
    Embedded,
}

impl InteractionTransport {
    pub fn from_surface(surface: super::TransportSurface) -> Self {
        match surface {
            super::TransportSurface::PiRpc => Self::PiRpc,
            super::TransportSurface::AcpPreferred => Self::AcpPreferred,
            super::TransportSurface::CodexAppServer => Self::CodexAppServer,
            super::TransportSurface::Cli => Self::Cli,
            super::TransportSurface::Embedded => Self::Embedded,
        }
    }
}

/// The protocol channel that produced an interaction. Determines whether the
/// answer can be written back as a true mid-turn pause-resume or must fall back
/// to a follow-up message.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum InteractionOrigin {
    /// Generic text tool call / unverified channel — safe default, follow-up.
    #[default]
    Text,
    /// Pi `extension_ui_request` (production mid-turn baseline).
    ExtensionUi,
    /// ACP unstable `elicitation/create` (claude_code, capability-gated).
    AcpElicitation,
    /// codex EXPERIMENTAL `item/tool/requestUserInput` business question.
    CodexToolRequestUserInput,
    /// codex `item/tool/requestUserInput` carrying an MCP/connector side-effect
    /// approval (Accept/Decline/Cancel) — routes to the approval path.
    CodexMcpApproval,
    /// codex `item/*/requestApproval` (command/file/permission).
    CodexApproval,
}

/// Expected write-back semantics for an interaction. The frontend uses this as a
/// *hint* only; the authoritative decision is the `InteractionDelivery` returned
/// by `respond_chat_interaction` (design R6 — never assume mid-turn from the
/// event alone).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum InteractionDeliveryHint {
    #[default]
    FollowUp,
    MidTurn,
}

/// Native correlation scope carried with an interaction so the backend can
/// locate the exact pending server request to write back (design R3 — must
/// include `request_kind` to avoid approval/user-input registry collisions).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct InteractionCorrelation {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_request_id: Option<String>,
    /// Raw JSON-RPC id (may be number or string) of the originating request.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jsonrpc_id: Option<serde_json::Value>,
    /// Disambiguates business/approval/elicitation pending entries sharing scope.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_kind: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum NormalizedEvent {
    TextDelta {
        delta: String,
    },
    Message {
        content: Vec<ContentBlock>,
    },
    ToolUseStart {
        call_id: String,
        tool: String,
        input: serde_json::Value,
        /// v0.8.0 需求2 Phase 1：渲染意图（分类 + 位置），归一化层产出；
        /// UI 只做「意图→组件」映射。旧事件反序列化得 None，兼容。
        #[serde(default, skip_serializing_if = "Option::is_none")]
        view: Option<crate::agent::tool_view::ToolView>,
    },
    ToolUseResult {
        call_id: String,
        output: serde_json::Value,
        is_error: bool,
        /// v0.9.5 需求12 测试期二轮（实时链）：pi 工具结果的结构化 details
        ///（如 rpiv-todo 全量任务快照）——实时事件流透传（此前仅回放链有：
        /// message_end 被实时归一化忽略，待办面板重启才更新的根因）。
        #[serde(default, skip_serializing_if = "Option::is_none")]
        details: Option<serde_json::Value>,
    },
    /// v0.9.4 需求8：工具执行中间进度（pi `tool_execution_update`，bash 类
    /// 长时工具的流式输出快照）。partial_output 为归一化层提取后的纯文本
    ///（pi 形状 content[].text，兑底 output 字段）；仅供流式渲染面消费。
    ToolUseProgress {
        call_id: String,
        partial_output: String,
    },
    Thinking {
        delta: String,
    },
    ApprovalRequest {
        request_id: String,
        approval_kind: ApprovalKind,
        payload: serde_json::Value,
    },
    InteractionRequest {
        request_id: String,
        prompt: String,
        options: Vec<InteractionOption>,
        allow_multiple: bool,
        allow_custom_text: bool,
        required: bool,
        /// Transport that surfaced this interaction. Drives answer routing.
        #[serde(default)]
        transport: InteractionTransport,
        /// Protocol channel / origin. Disambiguates business question vs.
        /// approval vs. elicitation (design R8: same `tool/requestUserInput`
        /// channel carries two semantics — split by payload).
        #[serde(default)]
        origin: InteractionOrigin,
        /// Expected write-back semantics — *hint only*. The authoritative
        /// decision is the `InteractionDelivery` returned by
        /// `respond_chat_interaction` (design R6).
        #[serde(default)]
        delivery_hint: InteractionDeliveryHint,
        /// Native correlation scope for locating the pending server request to
        /// write back (design R3 — includes `request_kind` to prevent registry
        /// collisions between approval and business pending entries).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        correlation: Option<InteractionCorrelation>,
    },
    SessionResolved {
        session_id: String,
    },
    /// Thinking level changed (v0.7.4 需求1 A7). `level` is the *effective*
    /// value after the agent clamps the request to what the current model
    /// supports (pi semantics), so the UI should display this, not the
    /// requested value.
    ThinkingLevelChanged {
        level: String,
    },
    /// 这一刻开始回答的模型：引擎在每条助手消息开始时随 `message_start` 报的 `provider` / `model`
    /// （第一个字还没出来就到了）。会话头右上角只读的模型名跟它走——输入框里换了模型但还没发出去，
    /// 名字不变；发了、这一轮开始回答了才换。
    ReplyModel {
        provider: String,
        model: String,
    },
    /// A steering user message was injected mid-turn. Pi emits a
    /// `message_start`/`message_end` pair with `role=user` for the queued
    /// steer at a tool-call gap. Carries the steer text so the frontend can
    /// split the accumulated assistant content at the injection point and
    /// interleave the steer between the two assistant segments — matching the
    /// order Pi persists to the session JSONL.
    SteerInjected {
        content: String,
    },
    /// v0.10.0 流式消息消失修复（原「需求4」）（公司实测反馈：流式输出阶段用户消息消失）：一条用户消息进了
    /// 会话历史。`content` 是用户看得到的那一段（已剥掉注入块），与回放读出来的一致。
    ///
    /// 界面直播区的用户气泡以它为准：输入框发送时前端自己记的草稿只是它到达前的临时
    /// 显示；不是从输入框发出的回合（指挥台派发、返工、推进）只有它。pi 在引擎回报
    /// 「用户消息已落盘」时发（`message_end(role=user)`，与落地账销账同一个位置）；没有
    /// 落盘回报能力的通道（ACP、codex）在把消息交给引擎时发。
    UserMessage {
        content: String,
    },
    TurnComplete {
        reason: TurnEndReason,
        usage: Option<UsageStats>,
    },
    /// v0.10.2 需求15 批次02：运行时**自己**中止了滞留的一轮（Prompting 态收到新提示词、或
    /// 「already processing」状态失同步自愈）。不是用户点的停止，也不是引擎要求的中止——指挥台
    /// 靠它把这一轮的收场记成「被系统中止」（`command_center` 的 `AbortSource::System`）。
    /// `resent`：刚发的那句话被运行时缓冲、旧一轮收场之后会重发（Prompting 态撞车）——这一份
    /// 「中止」属于没人再追踪的旧一轮，是个幽灵收场，指挥台要把它吞掉，不能当成新一轮的结局；
    /// 为假 = 那句话被引擎拒收、没有发出去（状态失同步），新一轮真的没了。
    /// 只给事件门上的消费者看，门会把它摘下，不发往界面。
    RuntimeTurnAbort {
        reason: String,
        resent: bool,
    },
    Error {
        message: String,
        recoverable: bool,
    },
    SubAgentDispatch {
        run_id: String,
        step_id: String,
        target_agent: String,
        sub_run_id: Option<String>,
        request: serde_json::Value,
    },
    Raw {
        agent: String,
        raw: serde_json::Value,
    },
    /// Phase divider — a divider line in the content stream (context compaction).
    /// Rendered as a centered divider line in the chat content area.
    PhaseDivider {
        phase: String,
        title: String,
    },
    /// v0.10.1 需求1 D11 甲：一行「花费 / 损失」提示（缓存未命中 / 保温花费 / 压缩花费 / 推理丢失），
    /// 接在它所属的内容后面：助手回复之后、压缩分隔线之后、保温条目到达时。判定在支持该能力的
    /// 适配器里（经适配器契约接进通道），和重开会话时读会话文件是同一段；开关关着的类不发。
    Notice {
        notice: crate::session::SessionNotice,
    },
    /// v0.8.0 需求10：上下文压缩状态（pi compaction_start / compaction_end）。
    /// active=true 进行中（GUI 在会话区显示「压缩中」指示）；false 结束——
    /// 归一化层随同下发 phase_divider(compaction) 在内容流中呈现分隔线。
    CompactionStatus {
        active: bool,
        reason: String,
    },
    /// v0.9.1 需求3 #1：停止时 pi 队列被清空的排队文本（steering/follow-up
    /// 合并，保持到达序）。pi 的 abort 会继续执行残留队列（rpc.md），hub 停止
    /// 语义为「作废」——先 clear_queue 再 abort，被清空的文本经此事件回传
    /// GUI，不打字丢失。
    /// v0.9.4 需求7：分组回传——`texts`=steering（用户明示引导，前端自动
    /// 重发为真实消息）；`follow_up_texts`=followUp（普通排队消息，前端
    /// 回填输入框由用户决定）。`texts` 语义保持「全部被清文本」不变
    /// （wire 兼容：旧消费者读 texts 仍得全集），仅新增分组字段。
    SteerQueueCleared {
        texts: Vec<String>,
        #[serde(default)]
        follow_up_texts: Vec<String>,
    },
    /// v0.9.1 需求14：自动重试状态（pi auto_retry_start / auto_retry_end，
    /// agent-session _prepareRetry 经 RPC 原样透传）。active=true：第
    /// attempt/max_attempts 次重试中（error_message 为本次失败原因，
    /// delay_ms 退避等待）；active=false：重试结束——success=true 后续调用
    /// 成功（GUI 清除指示），success=false 重试耗尽（final_error 最终失败
    /// 原因，GUI 显性展示）。轮内多次 start 后者覆盖。
    AutoRetryStatus {
        active: bool,
        attempt: u32,
        max_attempts: u32,
        delay_ms: u64,
        error_message: String,
        success: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        final_error: Option<String>,
    },
}

impl NormalizedEvent {
    pub fn event_type(&self) -> &'static str {
        match self {
            NormalizedEvent::TextDelta { .. } => "text_delta",
            NormalizedEvent::Message { .. } => "message",
            NormalizedEvent::ToolUseStart { .. } => "tool_use_start",
            NormalizedEvent::ToolUseResult { .. } => "tool_use_result",
            NormalizedEvent::ToolUseProgress { .. } => "tool_use_progress",
            NormalizedEvent::Thinking { .. } => "thinking",
            NormalizedEvent::ApprovalRequest { .. } => "approval_request",
            NormalizedEvent::InteractionRequest { .. } => "interaction_request",
            NormalizedEvent::SessionResolved { .. } => "session_resolved",
            NormalizedEvent::ThinkingLevelChanged { .. } => "thinking_level_changed",
            NormalizedEvent::ReplyModel { .. } => "reply_model",
            NormalizedEvent::SteerInjected { .. } => "steer_injected",
            NormalizedEvent::UserMessage { .. } => "user_message",
            NormalizedEvent::TurnComplete { .. } => "turn_complete",
            NormalizedEvent::RuntimeTurnAbort { .. } => "runtime_turn_abort",
            NormalizedEvent::Error { .. } => "error",
            NormalizedEvent::SubAgentDispatch { .. } => "sub_agent_dispatch",
            NormalizedEvent::Raw { .. } => "raw",
            NormalizedEvent::PhaseDivider { .. } => "phase_divider",
            NormalizedEvent::Notice { .. } => "notice",
            NormalizedEvent::CompactionStatus { .. } => "compaction_status",
            NormalizedEvent::SteerQueueCleared { .. } => "steer_queue_cleared",
            NormalizedEvent::AutoRetryStatus { .. } => "auto_retry_status",
        }
    }

    /// 一条用户消息里「用户看得到的那一段」成了事件；全是注入块（用户什么都没写）
    /// 时没有事件。剥离用的是回放的同一个函数，直播与刷新后看到的文字一致。
    ///
    /// 引擎问分派者的轮次（开头带 `<JISHU-LEAD-TURN` 标记）没有事件：这种消息回放时整轮不给人看，
    /// 直播时也不该有「用户」气泡（ST-G10）。
    pub fn user_message(text: &str) -> Option<NormalizedEvent> {
        if crate::agent::internal_prompts::is_engine_turn(text) {
            return None;
        }
        let (visible, _) = crate::agent::internal_prompts::extract_tool_snapshot(text);
        (!visible.trim().is_empty()).then(|| NormalizedEvent::UserMessage { content: visible })
    }

    /// v0.10.1 需求1 D11 甲：判定得出的提示做成事件——开关开着的才发，关着的只是不发。
    /// 纯共享类型之间的映射（提示类型与开关都在 session.rs），不认识任何具体适配器。
    pub fn notice_events(
        notices: Vec<crate::session::SessionNotice>,
        switches: crate::session::NoticeSwitches,
    ) -> Vec<NormalizedEvent> {
        notices
            .into_iter()
            .filter(|notice| switches.is_on(notice.kind))
            .map(|notice| NormalizedEvent::Notice { notice })
            .collect()
    }
}

/// Returns `true` when the tool's UI rendering is entirely handled by a
/// separate elicitation/interaction channel (e.g. ACP `elicitation/create`),
/// so `normalize_acp_update` must NOT create a `ToolUseStart` card for it.
///
/// Claude Code's `AskUserQuestion` is the canonical example: the ACP bridge
/// sends a `tool_call` session update (which would create a "running" tool
/// card) AND a separate `elicitation/create` RPC request (which creates the
/// actual question UI). The tool card stays in "running" state because the
/// `tool_use_result` only arrives after the user answers — producing a
/// phantom "Tool" card with no useful content.
pub fn is_elicitation_only_tool(tool_name: &str) -> bool {
    // 保留原 3 名**传输特定**语义
    // 不委托 tool_view 的 8 名并集——这 3 个工具在 ACP 传输上由
    // elicitation/create 通道完整渲染 UI，tool_call 镜像事件必须整体抑制，
    // 否则双通道重复渲染（回归测试 ask_user_question_tool_call_is_suppressed
    // 锁定）。渲染语义的权威名单在 tool_view::is_interaction_tool。
    let normalized_name = tool_name
        .rsplit(['/', ':'])
        .next()
        .unwrap_or(tool_name)
        .replace('-', "_")
        .to_ascii_lowercase();
    matches!(
        normalized_name.as_str(),
        "askuserquestion" | "ask_user_question" | "ask_question"
    )
}

pub fn interaction_requests_from_tool_call(
    call_id: &str,
    tool_name: &str,
    input: &serde_json::Value,
) -> Vec<NormalizedEvent> {
    let normalized_name = tool_name
        .rsplit(['/', ':'])
        .next()
        .unwrap_or(tool_name)
        .replace('-', "_")
        .to_ascii_lowercase();
    if !matches!(
        normalized_name.as_str(),
        "request_user_input"
            | "ask_user"
            | "ask_user_input"
            | "ask_question"
            | "askuserquestion"
            | "ask_user_question"
    ) {
        return Vec::new();
    }

    let questions = input
        .get("questions")
        .and_then(serde_json::Value::as_array)
        .cloned()
        .unwrap_or_else(|| vec![input.clone()]);

    questions
        .iter()
        .enumerate()
        .filter_map(|(index, question)| {
            let prompt = question
                .get("question")
                .or_else(|| question.get("prompt"))
                .or_else(|| question.get("header"))
                .and_then(serde_json::Value::as_str)?
                .trim()
                .to_string();
            if prompt.is_empty() {
                return None;
            }
            let question_id = question
                .get("id")
                .or_else(|| question.get("question_id"))
                .and_then(serde_json::Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| (index + 1).to_string());
            let options = question
                .get("options")
                .and_then(serde_json::Value::as_array)
                .map(|values| {
                    values
                        .iter()
                        .enumerate()
                        .filter_map(|(option_index, option)| {
                            if let Some(label) = option.as_str() {
                                return Some(InteractionOption {
                                    option_id: label.to_string(),
                                    label: label.to_string(),
                                    description: None,
                                });
                            }
                            let label = option
                                .get("label")
                                .or_else(|| option.get("title"))
                                .and_then(serde_json::Value::as_str)?
                                .trim()
                                .to_string();
                            if label.is_empty() {
                                return None;
                            }
                            let option_id = option
                                .get("id")
                                .or_else(|| option.get("option_id"))
                                .or_else(|| option.get("value"))
                                .and_then(serde_json::Value::as_str)
                                .filter(|value| !value.trim().is_empty())
                                .map(str::to_string)
                                .unwrap_or_else(|| format!("option_{}", option_index + 1));
                            Some(InteractionOption {
                                option_id,
                                label,
                                description: option
                                    .get("description")
                                    .and_then(serde_json::Value::as_str)
                                    .map(str::to_string),
                            })
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            let allow_multiple = question
                .get("allow_multiple")
                .or_else(|| question.get("multiple"))
                .or_else(|| question.get("is_multi_select"))
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false);
            let allow_custom_text = question
                .get("allow_custom_text")
                .or_else(|| question.get("allow_custom"))
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(options.is_empty());
            let required = question
                .get("required")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(true);

            Some(NormalizedEvent::InteractionRequest {
                request_id: format!("{call_id}:{question_id}"),
                prompt,
                options,
                allow_multiple,
                allow_custom_text,
                required,
                // Generic tool-call path: not a verified mid-turn channel, so
                // it defaults to follow-up. Verified mid-turn paths (Pi
                // `extension_ui`, codex `requestUserInput`, ACP elicit) build
                // events directly with full metadata.
                transport: InteractionTransport::default(),
                origin: InteractionOrigin::default(),
                delivery_hint: InteractionDeliveryHint::default(),
                correlation: None,
            })
        })
        .collect()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum ContentBlock {
    Text {
        text: String,
    },
    ToolUse {
        id: String,
        name: String,
        input: serde_json::Value,
        /// v0.8.0 需求2 Phase 1：随块持久化的渲染意图（直播与回放同源）。
        #[serde(default, skip_serializing_if = "Option::is_none")]
        view: Option<crate::agent::tool_view::ToolView>,
    },
    ToolResult {
        tool_use_id: String,
        content: serde_json::Value,
        is_error: bool,
    },
    Thinking {
        thinking: String,
    },
    Image {
        source: ImageSource,
    },
    /// A persisted interaction (question + answer pair) from an Agent's
    /// structured interaction channel (PiRpc extension_ui, ACP elicitation,
    /// codex requestUserInput, etc.). Embeds both the prompt/options and the
    /// user's answer so the full Q&A context survives session reloads.
    Interaction {
        /// The question text presented to the user.
        prompt: String,
        /// Available options (empty = free-text input only).
        #[serde(default)]
        options: Vec<InteractionOption>,
        /// The user's answer text.
        answer: String,
        /// Selected option IDs (multi-select scenarios).
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        selected_options: Vec<String>,
        /// Origin label for display (e.g. "extension_ui", "acp_elicitation").
        #[serde(default, skip_serializing_if = "Option::is_none")]
        origin: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum TurnEndReason {
    Complete,
    Aborted,
    Error,
    MaxTokens,
    /// v0.9.8 评审修复轮 R2（C1）：这条消息被引擎的扩展命令直接处理了——
    /// 不起回合、不落用户消息（与引擎原生 TUI 一致：命令自己画自己的界面，
    /// 对话里不留用户气泡）。hub 收到引擎的「已处理」回执后合成这一个回合
    /// 结束，让界面把这条消息的流收走。
    Handled,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum ApprovalKind {
    Command,
    FileWrite,
    Other,
}

impl ApprovalKind {
    /// 按工具名映射审批类型（复用 tool_view 渲染分类，单一分类源）：
    /// shell → 命令执行；文件写/改/删 → 文件写入；其余（读/搜/思考/MCP）→ 其他。
    /// 审批弹窗据此显示正确类型，不再恒为 Other。
    pub fn for_tool(tool: &str) -> Self {
        match crate::agent::tool_view::classify_name(tool) {
            crate::agent::tool_view::ToolViewKind::ShellExec => ApprovalKind::Command,
            crate::agent::tool_view::ToolViewKind::FileWrite
            | crate::agent::tool_view::ToolViewKind::FileEdit
            | crate::agent::tool_view::ToolViewKind::FileDelete => ApprovalKind::FileWrite,
            _ => ApprovalKind::Other,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct UsageStats {
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub total_cost: Option<f64>,
    pub context_remaining: Option<u64>,
    /// 上下文总窗口（v0.7.3 需求2：水位百分比的分母；ACP usage_update 的 size /
    /// PiRpc 由 get_state 的 model.contextWindow 提供）。
    pub context_window_total: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ImageSource {
    pub url: Option<String>,
    pub path: Option<String>,
    pub data_base64: Option<String>,
    pub mime: Option<String>,
}
#[cfg(test)]
mod tests_v6 {
    use super::*;

    #[test]
    fn approval_kind_for_tool_classifies_shell_and_file_writes() {
        // Pi 内置工具名（bash/write/edit/read/grep/find/ls）+ 通用方言名。
        assert_eq!(ApprovalKind::for_tool("bash"), ApprovalKind::Command);
        assert_eq!(
            ApprovalKind::for_tool("execute_command"),
            ApprovalKind::Command
        );
        assert_eq!(ApprovalKind::for_tool("write"), ApprovalKind::FileWrite);
        assert_eq!(ApprovalKind::for_tool("edit"), ApprovalKind::FileWrite);
        assert_eq!(
            ApprovalKind::for_tool("apply_patch"),
            ApprovalKind::FileWrite
        );
        // 读/搜/思考与未知（MCP 等）→ Other。
        assert_eq!(ApprovalKind::for_tool("read"), ApprovalKind::Other);
        assert_eq!(ApprovalKind::for_tool("grep"), ApprovalKind::Other);
        assert_eq!(ApprovalKind::for_tool("mcp__x__y"), ApprovalKind::Other);
    }

    #[test]
    fn sub_agent_dispatch_roundtrip() {
        let event = NormalizedEvent::SubAgentDispatch {
            run_id: "r1".into(),
            step_id: "s1".into(),
            target_agent: "codex".into(),
            sub_run_id: None,
            request: serde_json::json!({ "message": "hello" }),
        };
        let json = serde_json::to_string(&event).unwrap();
        let de: NormalizedEvent = serde_json::from_str(&json).unwrap();
        assert_eq!(event, de);
    }

    #[test]
    fn interaction_request_roundtrip() {
        let event = NormalizedEvent::InteractionRequest {
            request_id: "request-1".into(),
            prompt: "Choose a delivery path".into(),
            options: vec![
                InteractionOption {
                    option_id: "frontend".into(),
                    label: "Frontend first".into(),
                    description: None,
                },
                InteractionOption {
                    option_id: "backend".into(),
                    label: "Backend first".into(),
                    description: Some("Build the API contract first".into()),
                },
            ],
            allow_multiple: false,
            allow_custom_text: true,
            required: true,
            transport: InteractionTransport::PiRpc,
            origin: InteractionOrigin::ExtensionUi,
            delivery_hint: InteractionDeliveryHint::MidTurn,
            correlation: None,
        };

        let json = serde_json::to_string(&event).unwrap();
        assert!(json.contains("\"kind\":\"interaction_request\""));
        let decoded: NormalizedEvent = serde_json::from_str(&json).unwrap();
        assert_eq!(decoded, event);
        assert_eq!(event.event_type(), "interaction_request");
    }

    #[test]
    fn interaction_request_legacy_payload_round_trip_keeps_defaults() {
        // Persisted events from before v0.6.0 interaction-generalization do not
        // carry transport/origin/delivery_hint/correlation. They must still
        // deserialize (defaulting) so the persisted history remains readable.
        let legacy = serde_json::json!({
            "kind": "interaction_request",
            "request_id": "legacy-1",
            "prompt": "旧数据里的提问",
            "options": [],
            "allow_multiple": false,
            "allow_custom_text": false,
            "required": true,
        });
        let decoded: NormalizedEvent = serde_json::from_value(legacy).unwrap();
        match decoded {
            NormalizedEvent::InteractionRequest {
                transport,
                origin,
                delivery_hint,
                correlation,
                ..
            } => {
                assert_eq!(transport, InteractionTransport::Unspecified);
                assert_eq!(origin, InteractionOrigin::Text);
                assert_eq!(delivery_hint, InteractionDeliveryHint::FollowUp);
                assert_eq!(correlation, None);
            }
            other => panic!("expected InteractionRequest, got {other:?}"),
        }
    }

    #[test]
    fn recognizes_structured_request_user_input_tool_calls() {
        let events = interaction_requests_from_tool_call(
            "call-1",
            "request_user_input",
            &serde_json::json!({
                "questions": [{
                    "id": "architecture",
                    "question": "请选择架构",
                    "options": [
                        { "label": "A", "description": "单体" },
                        { "label": "B", "description": "前后端分离" }
                    ]
                }]
            }),
        );

        assert_eq!(
            events,
            vec![NormalizedEvent::InteractionRequest {
                request_id: "call-1:architecture".into(),
                prompt: "请选择架构".into(),
                options: vec![
                    InteractionOption {
                        option_id: "option_1".into(),
                        label: "A".into(),
                        description: Some("单体".into()),
                    },
                    InteractionOption {
                        option_id: "option_2".into(),
                        label: "B".into(),
                        description: Some("前后端分离".into()),
                    },
                ],
                allow_multiple: false,
                allow_custom_text: false,
                required: true,
                transport: InteractionTransport::default(),
                origin: InteractionOrigin::default(),
                delivery_hint: InteractionDeliveryHint::default(),
                correlation: None,
            }]
        );
    }

    #[test]
    fn ignores_ordinary_tool_calls() {
        assert!(interaction_requests_from_tool_call(
            "call-1",
            "read_file",
            &serde_json::json!({ "path": "README.md" }),
        )
        .is_empty());
    }

    #[test]
    fn interaction_content_block_roundtrip() {
        let block = ContentBlock::Interaction {
            prompt: "请选择架构方案".into(),
            options: vec![
                InteractionOption {
                    option_id: "a".into(),
                    label: "单体".into(),
                    description: None,
                },
                InteractionOption {
                    option_id: "b".into(),
                    label: "微服务".into(),
                    description: Some("推荐".into()),
                },
            ],
            answer: "微服务".into(),
            selected_options: vec!["b".into()],
            origin: Some("acp_elicitation".into()),
        };

        let json = serde_json::to_string(&block).unwrap();
        assert!(json.contains("interaction"));
        assert!(json.contains("请选择架构方案"));
        let decoded: ContentBlock = serde_json::from_str(&json).unwrap();
        assert_eq!(decoded, block);
    }

    #[test]
    fn interaction_content_block_minimal_fields() {
        // Minimal interaction block (no options, no selected_options, no origin)
        let json = serde_json::json!({
            "interaction": {
                "prompt": "请确认",
                "answer": "是"
            }
        });
        let decoded: ContentBlock = serde_json::from_value(json).unwrap();
        match decoded {
            ContentBlock::Interaction {
                prompt,
                answer,
                options,
                selected_options,
                origin,
            } => {
                assert_eq!(prompt, "请确认");
                assert_eq!(answer, "是");
                assert!(options.is_empty());
                assert!(selected_options.is_empty());
                assert!(origin.is_none());
            }
            other => panic!("Expected Interaction, got {:?}", other),
        }
    }
}

#[cfg(test)]
mod tests_v0_9_4 {
    use super::*;

    /// v0.9.4 需求7：SteerQueueCleared 分组字段序列化往返 + 旧形状
    /// （无 follow_up_texts）反序列化兼容（wire 兼容纪律：新增字段可缺省）。
    #[test]
    fn steer_queue_cleared_roundtrip_and_legacy_compat() {
        let event = NormalizedEvent::SteerQueueCleared {
            texts: vec!["引导A".into(), "排队B".into()],
            follow_up_texts: vec!["排队B".into()],
        };
        let json = serde_json::to_value(&event).unwrap();
        assert_eq!(
            json.get("follow_up_texts")
                .and_then(|v| v.as_array())
                .map(|a| a.len()),
            Some(1),
            "follow_up_texts 应序列化"
        );
        let back: NormalizedEvent = serde_json::from_value(json).unwrap();
        assert_eq!(back, event);

        // 旧事件形状（v0.9.3 及以前）：无 follow_up_texts 字段。
        let legacy = serde_json::json!({
            "kind": "steer_queue_cleared",
            "texts": ["旧文本"],
        });
        let decoded: NormalizedEvent = serde_json::from_value(legacy).unwrap();
        match decoded {
            NormalizedEvent::SteerQueueCleared {
                texts,
                follow_up_texts,
            } => {
                assert_eq!(texts, vec!["旧文本".to_string()]);
                assert!(follow_up_texts.is_empty(), "缺省字段应为空集");
            }
            other => panic!("Expected SteerQueueCleared, got {:?}", other),
        }
    }
}
