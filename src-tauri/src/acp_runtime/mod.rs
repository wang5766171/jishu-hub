//! Tauri-internal ACP runtime: manages agent subprocess lifecycle within the
//! desktop app. Uses mpsc channels for in-process communication between the
//! Tauri webview and spawned agent CLIs.
//!
//! This is distinct from `acp/` which implements the stdio JSON-RPC 2.0
//! **external** protocol that editors (Zed, JetBrains) speak. This module is
//! the **internal** consumer that spawns agents and relays their
//! NormalizedEvent streams to the GUI.

use serde_json::json;
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tauri::Emitter;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::ChildStdin;
use tokio::sync::Mutex as TokioMutex;

use crate::agent::normalized::{
    interaction_requests_from_tool_call, is_elicitation_only_tool, InteractionCorrelation,
    InteractionDeliveryHint, InteractionOption, InteractionOrigin, InteractionTransport,
    NormalizedEvent, TurnEndReason, UsageStats,
};
use crate::cli_runtime::AgentStreamChunk;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/// 一条待发送的用户 prompt（[`AcpCommand::Prompt`] 的载荷）。
#[derive(Clone)]
pub struct PromptPayload {
    pub message: String,
    /// 发送入口防丢账的身份（v0.9.8 评审修复轮 R1-1）：声明「落盘回执可
    /// 对账」能力的通道在 prompt 真正落地时按它结算入口账；其余通道忽略。
    pub pending_entries: Vec<crate::pending_messages::PendingEntryRef>,
    /// 用户原文（未经 hub 消息组装——没有工具说明块、会话注入这些给模型看的
    /// 后缀）。v0.9.8 评审修复轮 R2（C1）：扩展命令必须按原文交给引擎——
    /// 引擎靠「`/名字` + 首个空格」识别命令，后面跟着注入块就认不出来，而且
    /// 命令根本不进模型，那些后缀对它没有意义。None = `message` 本身就是
    /// 用户原文（编排器、重建派发等不经过消息组装的出口）。
    pub user_text: Option<String>,
}

impl From<String> for PromptPayload {
    fn from(message: String) -> Self {
        Self {
            message,
            pending_entries: Vec::new(),
            user_text: None,
        }
    }
}

impl PromptPayload {
    /// hub 消息组装之后的发送：`message` 是组装后文本，`user_text` 是用户
    /// 在输入框里写的那一段。
    pub fn composed(
        message: String,
        user_text: String,
        pending_entries: Vec<crate::pending_messages::PendingEntryRef>,
    ) -> Self {
        Self {
            message,
            pending_entries,
            user_text: Some(user_text),
        }
    }

    /// 用户原文：带了的用它，没带的就是 `message` 本身。
    pub fn user_text(&self) -> &str {
        self.user_text.as_deref().unwrap_or(&self.message)
    }
}

/// Commands sent to the persistent ACP connection task.
pub enum AcpCommand {
    Prompt(PromptPayload),
    /// Steer (mid-turn text injection). Pi RPC: sends {"type":"steer","message":...}.
    /// ACP: sends a follow_up prompt after the current turn.
    Steer(String),
    /// Set the agent's thinking level (v0.7.4 需求1 A7). Only the Pi RPC
    /// runtime translates this (native `set_thinking_level`); the ACP loop
    /// logs-and-drops it — the IPC layer capability-gates the entry for
    /// agents without thinking levels, so it never arrives in practice.
    SetThinkingLevel(String),
    /// Manually compact the session context (v0.7.4 需求1 A3). Only the Pi
    /// RPC runtime implements this (native `compact`, optional custom
    /// summary instructions); the oneshot resolves with the compact result.
    Compact {
        instructions: Option<String>,
        response: tokio::sync::oneshot::Sender<Result<serde_json::Value, String>>,
    },
    /// Toggle/adjust the agent's auto-compaction (v0.7.4 需求1 A3；v0.8.0
    /// 需求9 收尾：两字段均可选——只推送出现的字段，避免热推阈值时误覆盖
    /// enabled 开关）。Pi RPC native `set_auto_compaction`; fire-and-forget.
    SetAutoCompaction {
        enabled: Option<bool>,
        threshold_percent: Option<u32>,
    },
    /// Fork the live session at its current end (v0.8.0 需求1 A5). Only the
    /// Pi RPC runtime implements this (native `clone` RPC: copies the session
    /// tree to a branch file and rebinds the process to it); the oneshot
    /// resolves with `{ "new_session_id": ... }` once the forked id is known.
    ForkSession {
        response: tokio::sync::oneshot::Sender<Result<serde_json::Value, String>>,
    },
    Cancel,
    /// Respond to a structured interaction answer. Routed by the connection loop
    /// to the transport's mid-turn write-back channel:
    /// - PiRpc → `extension_ui_response` (production mid-turn baseline).
    /// - ACP   → a pending `elicitation/create` (claude_code, capability-gated;
    ///   populated in Phase 3). ACP agents without an elicitation channel
    ///   (opencode) have no mid-turn business path and must be answered
    ///   as a follow-up message (handled by the frontend, not here).
    ///
    /// `id` is the interaction request id; `value` is the user's choice/input.
    /// `response` carries the write-back outcome so the caller reports an
    /// authoritative `InteractionDelivery` (design R6).
    RespondToInput {
        id: String,
        value: String,
        response: tokio::sync::oneshot::Sender<Result<(), String>>,
    },
    ResolvePermission {
        request_id: String,
        approved: bool,
        response: tokio::sync::oneshot::Sender<Result<(), String>>,
    },
    Shutdown,
}

/// Handle stored in `ChatProcess.acp` for communicating with the connection task.
#[derive(Clone)]
pub struct AcpControl {
    pub(crate) tx: tokio::sync::mpsc::Sender<AcpCommand>,
    pub(crate) acp_session_id: Arc<std::sync::Mutex<Option<String>>>,
    pub(crate) supports_interaction_mid_turn: Arc<AtomicBool>,
    /// v0.8.0 需求7：该会话是否有进行中的回合（prompt/turn-start 已发出、
    /// TurnComplete 尚未到达）。连接循环每轮头部与 LoopState 同步，循环退出
    /// 时清零。GUI 的 agent-event 监听随 chat 页卸载移除，卸载期间结束的
    /// 回合其 turn_complete 无法送达前端（streamStore 永远停在 isStreaming），
    /// 前端重挂载时经 `chat_turn_active` 以此标志对账。
    pub(crate) turn_active: Arc<AtomicBool>,
    /// 这个进程里最近一条开始回答的助手消息用的渠道 / 模型（连接循环在引擎报 `message_start(assistant)`
    /// 时记下；进程换了一个就是新的一份）。会话头右上角只读的模型名在页面接上一条进行中的回合时
    /// 问它（`chat_turn_model`）——页面来晚了一步，没赶上那条 `reply_model` 事件。
    pub(crate) reply_model: Arc<std::sync::Mutex<Option<(String, String)>>>,
    /// v0.9.6 需求6 F4：连接循环收尾信号（watch，true = 已收尾：进程退出、
    /// 清理完成）。漂移回收路径在重拉进程前有限等待，防新旧进程并发写同一
    /// 会话文件（shutdown 是 fire-and-forget，不等收尾即重拉是竞态根源）。
    pub(crate) finished: Arc<tokio::sync::watch::Sender<bool>>,
}

/// 一条回复用的渠道和模型（`chat_turn_model` 的回答；字段名和事件 `reply_model` 的一样）。
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct ReplyModelPair {
    pub provider: String,
    pub model: String,
}

impl From<(String, String)> for ReplyModelPair {
    fn from((provider, model): (String, String)) -> Self {
        Self { provider, model }
    }
}

impl AcpControl {
    pub async fn send_prompt(&self, payload: PromptPayload) -> Result<(), String> {
        self.tx
            .send(AcpCommand::Prompt(payload))
            .await
            .map_err(|_| "ACP connection closed".to_string())
    }

    pub fn resolved_session_id(&self) -> Option<String> {
        self.acp_session_id
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn supports_interaction_mid_turn(&self) -> bool {
        self.supports_interaction_mid_turn.load(Ordering::Relaxed)
    }

    /// 回合是否进行中。无 `AcpControl` 的 CLI 会话（进程即回合，回合结束
    /// 进程即退出）由 `chat_turn_active` 以「进程条目存在」等价判定。
    pub fn turn_active(&self) -> bool {
        self.turn_active.load(Ordering::Relaxed)
    }

    /// 这个进程里最近一条开始回答的助手消息用的渠道 / 模型；还没答过就是 None。
    pub fn reply_model(&self) -> Option<(String, String)> {
        self.reply_model
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub async fn send_cancel(&self) {
        let _ = self.tx.send(AcpCommand::Cancel).await;
    }

    /// Steer the in-flight turn (mid-turn text injection). For Pi RPC this
    /// sends the native `steer` command; the agent incorporates the text
    /// while continuing the same turn.
    pub async fn steer(&self, message: String) -> Result<(), String> {
        self.tx
            .send(AcpCommand::Steer(message))
            .await
            .map_err(|_| "ACP connection closed".to_string())
    }

    /// Set the session's thinking level (v0.7.4 需求1 A7). Translated by the
    /// Pi RPC runtime; no-op (logged) on transports without the concept.
    pub async fn set_thinking_level(&self, level: String) -> Result<(), String> {
        self.tx
            .send(AcpCommand::SetThinkingLevel(level))
            .await
            .map_err(|_| "ACP connection closed".to_string())
    }

    /// Manually compact the session context (v0.7.4 需求1 A3). Resolves when
    /// the agent finishes compaction (or with its structured error).
    pub async fn compact(&self, instructions: Option<String>) -> Result<serde_json::Value, String> {
        let (response, receiver) = tokio::sync::oneshot::channel();
        self.tx
            .send(AcpCommand::Compact {
                instructions,
                response,
            })
            .await
            .map_err(|_| "会话连接已关闭，无法压缩上下文".to_string())?;
        // v0.9.8 评审修复轮 R2：引擎进程在压缩完成前退出时，回填通道随连接
        // 循环一起被丢弃——此前这里给调用方的是内部英文报错。
        receiver
            .await
            .map_err(|_| "压缩请求没有得到引擎回应（会话进程可能已重启）".to_string())?
    }

    /// Toggle auto-compaction for the session (v0.7.4 需求1 A3).
    pub async fn set_auto_compaction(
        &self,
        enabled: Option<bool>,
        threshold_percent: Option<u32>,
    ) -> Result<(), String> {
        self.tx
            .send(AcpCommand::SetAutoCompaction {
                enabled,
                threshold_percent,
            })
            .await
            .map_err(|_| "ACP connection closed".to_string())
    }

    /// Fork the live session at its current end (v0.8.0 需求1 A5). Resolves
    /// with `{ "new_session_id": ... }` once the Pi RPC runtime has cloned
    /// the session tree and learned the branch id.
    pub async fn fork_session(&self) -> Result<serde_json::Value, String> {
        let (response, receiver) = tokio::sync::oneshot::channel();
        self.tx
            .send(AcpCommand::ForkSession { response })
            .await
            .map_err(|_| "ACP connection closed".to_string())?;
        receiver
            .await
            .map_err(|_| "ACP fork response channel closed".to_string())?
    }

    /// Respond to a structured interaction answer (PiRpc `extension_ui`, or ACP
    /// `elicitation/create` for claude_code). Returns the write-back outcome so
    /// the caller can take the authoritative delivery decision (design R6).
    pub async fn respond_to_input(&self, id: String, value: String) -> Result<(), String> {
        let (response, receiver) = tokio::sync::oneshot::channel();
        self.tx
            .send(AcpCommand::RespondToInput {
                id,
                value,
                response,
            })
            .await
            .map_err(|_| "ACP connection closed".to_string())?;
        receiver
            .await
            .map_err(|_| "ACP interaction response channel closed".to_string())?
    }

    pub async fn resolve_permission(
        &self,
        request_id: String,
        approved: bool,
    ) -> Result<(), String> {
        let (response, receiver) = tokio::sync::oneshot::channel();
        self.tx
            .send(AcpCommand::ResolvePermission {
                request_id,
                approved,
                response,
            })
            .await
            .map_err(|_| "ACP connection closed".to_string())?;
        receiver
            .await
            .map_err(|_| "ACP permission response channel closed".to_string())?
    }

    pub async fn shutdown(&self) {
        let _ = self.tx.send(AcpCommand::Shutdown).await;
    }

    /// v0.9.6 需求6 F4：等待连接循环收尾（进程退出 + 清理完成）。
    /// 已收尾立即返回；未收尾挂起至信号（调用方用 timeout 限幅）。
    pub async fn wait_finished(&self) {
        let mut rx = self.finished.subscribe();
        if *rx.borrow() {
            return;
        }
        let _ = rx.changed().await;
    }
}

/// Where the ACP connection loop sends its normalized events. A callback (not an
/// enum) decouples the loop from `tauri::AppHandle`: the GUI/chat path supplies a
/// closure that emits Tauri `agent-event` chunks; tests supply a closure that
/// pushes into a channel.
/// A callback is used instead of an enum-with-a-channel-variant because
/// constructing that enum variant in the test binary triggered a Windows
/// toolchain load-time entry-point failure (STATUS_ENTRYPOINT_NOT_FOUND); a
/// plain closure capturing a channel does not.
pub type AcpEventEmit = Arc<dyn Fn(&[NormalizedEvent], &str) + Send + Sync>;

/// 连接结束时要不要给**还没结束的回合**收场（v0.10.0 公司实测反馈第 9 条）。
///
/// 回合还在进行连接就收了——关停请求、命令通道关闭、进程 EOF——这个回合不可能再有自己的
/// 结束事件。所有等「回合结束」的地方（界面的直播流、指挥台的回合账、会话列表的动效）
/// 都靠它收场：不补这一个，「正在输出」就永远挂着，指挥台也会一直以为这一步还在跑，
/// 之后点「推进」报「会话连接已不在」。
///
/// 只在回合未结束时给（`turn_unfinished`）：空闲会话被回收不发，不凭空造出一次回合。
/// 出错退出（`Prompting` 中进程 EOF / 致命错误）由调用方走 `Err` 路径、发 Error +
/// TurnComplete，不经这里；自己已经发过终结的退出路径要先把循环状态归位，避免双发。
/// 三个运行时（pi RPC / ACP / codex app-server）的连接循环出口共用这一个判定。
pub(crate) fn settle_on_connection_exit(turn_unfinished: bool) -> Option<NormalizedEvent> {
    turn_unfinished.then(|| NormalizedEvent::TurnComplete {
        reason: TurnEndReason::Aborted,
        usage: None,
    })
}

/// 事件门（v0.10.0 需求2）：会话事件发往界面**之前**经过的可选过滤钩子。
///
/// 输入是一批归一化事件和它们所属的会话键；返回值是继续发往界面的那批事件
/// （原样返回 = 全部放行；返回空 = 全部摘下）。运行时层只知道「可能有门」，
/// 不知道装门的是谁、为什么摘——装门的模块自己观察事件、决定哪些不该进界面
/// （例：某些会话的某类请求改走别的处理路径，不进界面的审批卡）。
///
/// 对装门方的约束：门在连接循环的事件通路上被**同步**调用，必须立刻返回、
/// 不做 IO、不阻塞、不 panic。放行的事件请返回原对象（不要经 JSON 往返），
/// 界面拿到的必须是运行时产出的那一份。
///
/// 对运行时的保证（[`pass_event_gate`]）：没有门时零开销；门 panic 时这一批
/// 按「没有门」放行——界面不能因为门出错而收不到事件。
pub type EventGate = Arc<dyn Fn(&[NormalizedEvent], &str) -> Vec<NormalizedEvent> + Send + Sync>;

static EVENT_GATE: RwLock<Option<EventGate>> = RwLock::new(None);

/// 安装 / 替换事件门；`None` = 卸下。进程级只有一道门，后装的为准。
pub fn set_event_gate(gate: Option<EventGate>) {
    *EVENT_GATE.write().unwrap_or_else(|e| e.into_inner()) = gate;
}

/// 让一批事件过门，返回继续发往界面的那部分。没有门时借用原切片（不拷贝）；
/// 门出错时原样放行并记一条日志（只丢这一次过滤，不丢事件）。
fn pass_event_gate<'a>(
    events: &'a [NormalizedEvent],
    session_id: &str,
) -> std::borrow::Cow<'a, [NormalizedEvent]> {
    // 先把门取出来再调用：不持锁调外部代码。
    let gate = EVENT_GATE.read().unwrap_or_else(|e| e.into_inner()).clone();
    let Some(gate) = gate else {
        return std::borrow::Cow::Borrowed(events);
    };
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| gate(events, session_id)))
        .map(std::borrow::Cow::Owned)
        .unwrap_or_else(|_| {
            log::error!(
                "event gate panicked for session {session_id}; passing the batch through unfiltered"
            );
            std::borrow::Cow::Borrowed(events)
        })
}

/// Build the GUI/chat event emitter: emits `agent-event` chunks to the webview.
/// 事件先过事件门（[`set_event_gate`]），只有门放行的那部分进界面；事件名与
/// 数据包形状不因门而变。
pub fn tauri_event_emitter(app: tauri::AppHandle, agent_id: String) -> AcpEventEmit {
    Arc::new(move |events: &[NormalizedEvent], session_id: &str| {
        let kept = pass_event_gate(events, session_id);
        // 发往页面的提问 / 审批记进登记簿，回合结束的那一条把它销掉：页面卸掉再回来时据此把活卡补回来。
        pending_prompts::observe(&agent_id, session_id, &kept);
        let chunks: Vec<AgentStreamChunk> = kept
            .iter()
            .filter_map(|event| {
                let data = serde_json::to_value(event).ok()?;
                Some(AgentStreamChunk {
                    agent_id: agent_id.clone(),
                    session_id: session_id.to_string(),
                    event_type: event.event_type().to_string(),
                    data,
                })
            })
            .collect();
        if !chunks.is_empty() {
            let _ = app.emit("agent-event", &chunks);
        }
    })
}

// ---------------------------------------------------------------------------
// Internal: JSON-RPC writer
// ---------------------------------------------------------------------------

// ACP runtime 按职责拆分（v0.7.3 需求1-M4）：连接循环与 LoopState 状态机整体保留在
// mod.rs；协议帧 I/O、审批/提问交互路由、elicitation 解析、事件归一化分属子模块。
mod elicitation;
mod interaction;
mod normalize;
/// 等人回答的请求（提问 / 审批）登记簿：发往页面的事件在这里记一笔，页面回来时问得到。
pub(crate) mod pending_prompts;
mod protocol;

pub(crate) use self::interaction::{permission_option_id, write_permission_response};
pub(crate) use self::pending_prompts::PendingPrompt;
pub(crate) use self::protocol::acp_initialize_params;
pub use self::protocol::{handle_acp_response_line, write_jsonrpc_request, AcpResponse};

use self::elicitation::{extract_ask_user_prompts, parse_acp_elicitation};
use self::interaction::{
    cancel_pending_elicitations, elicit_result_payload, parse_sub_request_id,
    permission_request_key, reject_pending_permissions, route_acp_interaction_response,
    AcpInteractionRoute, ElicitAction, PendingElicitation, PendingPermission, KIND_ELICITATION,
};
use self::normalize::{
    acp_failure_kind, acp_unexpected_eof_error, emit_events, flush_buf, is_content_event,
    normalize_acp_update,
};
use self::protocol::{
    enrich_handshake_error, handle_prompt_response, stdout_reader, wait_for_response, AcpWriter,
};

enum LoopState {
    Idle,
    Prompting {
        prompt_id: i64,
    },
    CancelPending {
        old_prompt_id: i64,
        // The JSON-RPC id of the session/cancel request we issued, so the
        // stdout loop can detect when the agent rejects cancel (some ACP
        // servers, e.g. opencode, do not implement session/cancel and reply
        // with an error). Cleared once the cancel is acknowledged.
        cancel_request_id: Option<i64>,
        pending_prompt: Option<String>,
    },
}

#[derive(Debug, PartialEq, Eq)]
enum AcpSteerAction {
    SendNow(String),
    Queued,
}

fn queue_acp_steer_follow_up(
    state: &LoopState,
    pending_follow_ups: &mut VecDeque<String>,
    message: String,
) -> AcpSteerAction {
    match state {
        LoopState::Idle => AcpSteerAction::SendNow(message),
        LoopState::Prompting { .. } | LoopState::CancelPending { .. } => {
            pending_follow_ups.push_back(message);
            AcpSteerAction::Queued
        }
    }
}

fn pop_next_acp_follow_up(pending_follow_ups: &mut VecDeque<String>) -> Option<String> {
    pending_follow_ups.pop_front()
}

const IDLE_TIMEOUT: Duration = Duration::from_secs(600);

// 连接循环的启动参数按协议固定传递，参数面无法再收窄。
#[allow(clippy::too_many_arguments)]
pub fn spawn_acp_session(
    app: tauri::AppHandle,
    agent_id: String,
    pending_session_id: String,
    child: tokio::process::Child,
    project_path: String,
    requested_session_id: Option<String>,
    first_message: String,
    on_finish: impl FnOnce() + Send + 'static,
    on_session_resolved: impl Fn(&str) + Send + Sync + 'static,
) -> AcpControl {
    let policy = crate::agent::policy::for_interactive_session(&pending_session_id);
    spawn_acp_session_with_policy(
        app,
        agent_id,
        pending_session_id,
        child,
        project_path,
        requested_session_id,
        first_message,
        policy,
        on_finish,
        on_session_resolved,
    )
}

/// v0.8.0 需求2 Phase 2 挂载点 1：调用方装配策略链——chat 用
/// for_interactive_session。
#[allow(clippy::too_many_arguments)]
pub fn spawn_acp_session_with_policy(
    app: tauri::AppHandle,
    agent_id: String,
    pending_session_id: String,
    mut child: tokio::process::Child,
    project_path: String,
    requested_session_id: Option<String>,
    first_message: String,
    policy: crate::agent::policy::PolicyChain,
    on_finish: impl FnOnce() + Send + 'static,
    on_session_resolved: impl Fn(&str) + Send + Sync + 'static,
) -> AcpControl {
    let stdin = child.stdin.take().expect("ACP process must have stdin");
    let stdout = child.stdout.take().expect("ACP process must have stdout");
    let stderr = child.stderr.take();

    let stdin_arc = Arc::new(TokioMutex::new(stdin));
    let acp_session_id = Arc::new(std::sync::Mutex::new(None::<String>));
    let stderr_buf = Arc::new(TokioMutex::new(String::new()));

    if let Some(stderr_stream) = stderr {
        let stderr_buf_clone = stderr_buf.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stderr_stream).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                log::warn!("[acp stderr] {}", line);
                let mut buf = stderr_buf_clone.lock().await;
                buf.push_str(&line);
                buf.push('\n');
            }
        });
    }

    let (cmd_tx, cmd_rx) = tokio::sync::mpsc::channel(8);

    // v0.9.6 需求6 F4：收尾信号（true = 循环退出、进程已清理）。
    let (finished_tx, _) = tokio::sync::watch::channel(false);

    // stdout reader + event sink are constructed here so the connection loop can
    // run against a synthetic line stream / channel sink (tests).
    let (stdout_tx, stdout_rx) = tokio::sync::mpsc::channel(64);
    tokio::spawn(stdout_reader(stdout, stdout_tx));
    let emit = tauri_event_emitter(app.clone(), agent_id.clone());
    // 决策清单 D29：退出路径的界面文案要用显示名——登记簿取法（先例
    // crate::agent_runtime::agent_display_name），app 移入退出任务前先取。
    let agent_label = crate::agent_runtime::agent_display_name(&app, &agent_id);
    // 决策清单 D29 补充轮：错误出口要区分「握手没完成」与「会话已建立」——
    // 会话号在握手拿到 sessionId 时才置上，错误发生时仍是 None = 启动阶段。
    let acp_session_id_for_exit = acp_session_id.clone();

    let control = AcpControl {
        tx: cmd_tx,
        acp_session_id: acp_session_id.clone(),
        supports_interaction_mid_turn: Arc::new(AtomicBool::new(true)),
        // 首回合 prompt 在连接初始化后立即发出，构造时即为 true。
        turn_active: Arc::new(AtomicBool::new(true)),
        reply_model: Arc::new(std::sync::Mutex::new(None)),
        finished: Arc::new(finished_tx),
    };
    let control_clone = control.clone();
    let turn_active_for_loop = control.turn_active.clone();
    let turn_active_for_exit = control.turn_active.clone();
    // v0.9.6 需求6 F4：退出路径发收尾信号（watch sender 克隆进清理任务）。
    let finished_for_exit = control.finished.clone();

    tauri::async_runtime::spawn(async move {
        let result = acp_connection_loop(
            emit,
            pending_session_id.clone(),
            stdin_arc.clone(),
            acp_session_id,
            stdout_rx,
            project_path,
            requested_session_id,
            stderr_buf,
            cmd_rx,
            first_message,
            policy,
            turn_active_for_loop,
            &on_session_resolved,
        )
        .await;
        // stdin_arc is dropped here along with AcpWriter inside the loop.

        if let Err(err) = &result {
            // 日志侧保留原文（握手错误串里已带 stderr 摘录，stderr 读取任务另
            // 有逐行 warn）；界面只发中文三段式主文案——决策清单 D29：
            // stderr/堆栈/系统码不进会话。判型见 normalize::acp_failure_kind，
            // 句子单源见 crate::agent::third_party_error。先例：pi 需求15-F1。
            log::warn!("ACP connection loop exited with error: {}", err);
            // 会话号已置 = 握手完成过；None = 会话从没建立起来（启动阶段）。
            // 锁毒化按「不知道」处理（None），判型退回不看握手。
            let handshake_completed = acp_session_id_for_exit
                .lock()
                .ok()
                .map(|guard| guard.is_some());
            let user_message = crate::agent::third_party_error::user_message(
                acp_failure_kind(err, handshake_completed),
                &agent_label,
            );
            let events = vec![
                NormalizedEvent::Error {
                    message: user_message,
                    recoverable: false,
                },
                NormalizedEvent::TurnComplete {
                    reason: TurnEndReason::Error,
                    usage: None,
                },
            ];
            // 退出路径的事件直接发界面（不经 `emit` 闭包），所以在这里单独过一次
            // 事件门——与循环内的事件同一道门、同一会话键。
            let kept = pass_event_gate(&events, &pending_session_id);
            emit_events(&app, &agent_id, &pending_session_id, &kept);
        } else {
            log::info!(
                "ACP connection loop exited normally for session {}",
                pending_session_id
            );
        }

        // Ensure child exits: stdin is already closed (AcpWriter dropped).
        // Wait up to 5s, then force-kill.
        match tokio::time::timeout(Duration::from_secs(5), child.wait()).await {
            Ok(Ok(status)) => log::info!("ACP child exited with status: {}", status),
            Ok(Err(e)) => log::warn!("ACP child wait error: {}", e),
            Err(_) => {
                log::warn!("ACP child did not exit in 5s, force-killing");
                let pid = child.id().unwrap_or(0);
                let _ = crate::process_control::terminate_process_tree(pid);
            }
        }

        // v0.8.0 需求7：循环已退出（正常或出错），回合必然不再进行。
        turn_active_for_exit.store(false, Ordering::Relaxed);

        // v0.9.6 需求6 F4：通知等待方（漂移回收）收尾完成。
        let _ = finished_for_exit.send(true);

        on_finish();
    });

    control_clone
}

// ---------------------------------------------------------------------------
// Internal: persistent connection loop
// ---------------------------------------------------------------------------

// 连接循环需持有全部通道端点与状态句柄，参数无法再收窄。
#[allow(clippy::too_many_arguments)]
async fn acp_connection_loop(
    emit: AcpEventEmit,
    pending_session_id: String,
    stdin_arc: Arc<TokioMutex<ChildStdin>>,
    acp_session_id: Arc<std::sync::Mutex<Option<String>>>,
    mut stdout_rx: tokio::sync::mpsc::Receiver<String>,
    project_path: String,
    requested_session_id: Option<String>,
    stderr_buf: Arc<TokioMutex<String>>,
    mut command_rx: tokio::sync::mpsc::Receiver<AcpCommand>,
    first_message: String,
    policy: crate::agent::policy::PolicyChain,
    turn_active: Arc<AtomicBool>,
    on_session_resolved: &(dyn Fn(&str) + Send + Sync),
) -> Result<(), String> {
    let mut writer = AcpWriter::new(stdin_arc);

    // stdout reader is spawned by the caller (spawn_acp_session) so the loop can
    // be driven with a synthetic line stream in tests.

    // 2. Handshake: initialize → session/new
    let init_id = writer
        .request("initialize", acp_initialize_params())
        .await?;
    // v0.7.0：握手失败时附带 stderr 内容，帮助诊断 claude-agent-acp 桥为何提前退出。
    if let Err(e) = wait_for_response(&mut stdout_rx, init_id).await {
        return Err(enrich_handshake_error(e, &stderr_buf).await);
    }

    let session_result = if let Some(session_id) = requested_session_id.as_deref() {
        let resume_id = writer
            .request(
                "session/resume",
                json!({
                    "sessionId": session_id,
                    "cwd": project_path,
                    "mcpServers": []
                }),
            )
            .await?;
        match wait_for_response(&mut stdout_rx, resume_id).await {
            Ok(v) => v,
            Err(e) => {
                return Err(enrich_handshake_error(e, &stderr_buf).await);
            }
        }
    } else {
        let new_id = writer
            .request(
                "session/new",
                json!({
                    "cwd": project_path,
                    "mcpServers": []
                }),
            )
            .await?;
        match wait_for_response(&mut stdout_rx, new_id).await {
            Ok(v) => v,
            Err(e) => {
                return Err(enrich_handshake_error(e, &stderr_buf).await);
            }
        }
    };
    // session/new returns { sessionId, configOptions }; session/resume returns
    // only { configOptions } — opencode does not echo the sessionId back on
    // resume (the client already supplied it). Reuse the requested id for
    // resume; only session/new needs the server-minted id from the response.
    let session_id = match requested_session_id.as_deref() {
        Some(req_id) => req_id.to_string(),
        None => session_result
            .get("sessionId")
            .and_then(|v| v.as_str())
            .ok_or_else(|| {
                format!(
                    "ACP session creation {}",
                    crate::agent::third_party_error::MARKER_NO_SESSION_ID
                )
            })?
            .to_string(),
    };

    log::info!(
        "ACP session established: {} (pending: {})",
        session_id,
        pending_session_id
    );

    // Store session id
    {
        let mut guard = acp_session_id.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(session_id.clone());
    }

    // Emit SessionResolved
    emit(
        &[NormalizedEvent::SessionResolved {
            session_id: session_id.clone(),
        }],
        &pending_session_id,
    );
    on_session_resolved(&session_id);

    // 3. Send first message
    // v0.10.0 流式消息消失修复（原「需求4」）：这条用户消息交给引擎 = 它进了会话历史（ACP 没有落盘回报），通知界面。
    let first_user_message = NormalizedEvent::user_message(&first_message);
    let prompt_id = writer
        .request(
            "session/prompt",
            json!({
                "sessionId": session_id,
                "prompt": [{ "type": "text", "text": first_message }]
            }),
        )
        .await?;
    log::debug!("ACP sent first prompt, id={}", prompt_id);
    if let Some(event) = first_user_message {
        emit(&[event], &pending_session_id);
    }

    // 4. Main loop
    let mut state = LoopState::Prompting { prompt_id };
    let mut usage: Option<UsageStats> = None;
    let mut buf: Vec<NormalizedEvent> = Vec::with_capacity(32);
    let mut last_flush = std::time::Instant::now();
    let mut pending_permissions: HashMap<String, PendingPermission> = HashMap::new();
    // Pending ACP elicitation/create (claude_code business questions). Kept in a
    // separate table from pending_permissions (R3 分表); Phase 3 populates it
    // when handling incoming elicitation/create.
    let mut pending_elicitations: HashMap<String, PendingElicitation> = HashMap::new();
    let mut pending_follow_up_prompts: VecDeque<String> = VecDeque::new();
    // Track whether the current prompt turn received any visible content
    // (text, thinking, tool calls). Some ACP servers (e.g. opencode) silently
    // return end_turn with zero content when the underlying model API fails.
    // Detecting this lets us surface a meaningful error instead of a blank turn.
    let mut turn_had_content = false;
    // Track call IDs of elicitation-only tools (AskUserQuestion) whose
    // tool_call_start was suppressed, so the matching tool_call_update
    // (result) can also be suppressed even when the tool name is missing
    // from the update event.
    let mut suppressed_acp_calls: std::collections::HashSet<String> =
        std::collections::HashSet::new();
    let mut last_ask_user_prompts: Option<Vec<String>> = None;

    loop {
        // v0.8.0 需求7：每轮头部把回合真值同步到 AcpControl 共享标志——
        // 状态迁移都发生在 select 分支内，此处统一收口，避免逐点翻转移漏。
        turn_active.store(!matches!(state, LoopState::Idle), Ordering::Relaxed);
        let cmd_future = command_rx.recv();
        let idle_deadline = tokio::time::Instant::now() + IDLE_TIMEOUT;

        let exit = tokio::select! {
            // Command branch
            cmd = cmd_future => {
                match cmd {
                    Some(AcpCommand::Prompt(prompt)) => {
                        log::info!("ACP loop received Prompt command, current state={}", match &state {
                            LoopState::Idle => "Idle",
                            LoopState::Prompting { .. } => "Prompting",
                            LoopState::CancelPending { .. } => "CancelPending",
                        });
                        // v0.10.0 流式消息消失修复（原「需求4」）：用户消息交给引擎时通知界面（取用户原文，不带注入块）。
                        let user_message = NormalizedEvent::user_message(prompt.user_text());
                        let msg = prompt.message;
                        match &mut state {
                            LoopState::Idle => {
                                usage = None;
                                turn_had_content = false;
                                let id = writer.request("session/prompt", json!({
                                    "sessionId": session_id,
                                    "prompt": [{ "type": "text", "text": msg }]
                                })).await?;
                                log::info!("ACP sent prompt to pi, id={}", id);
                                state = LoopState::Prompting { prompt_id: id };
                                if let Some(event) = user_message {
                                    emit(&[event], &pending_session_id);
                                }
                            }
                            LoopState::Prompting { .. } => {
                                log::warn!("ACP prompt ignored: still in Prompting state");
                            }
                            LoopState::CancelPending { pending_prompt, .. } => {
                                if pending_prompt.is_some() {
                                    log::warn!("ACP pending prompt overwritten in CancelPending");
                                }
                                log::info!("ACP prompt buffered: waiting for cancel response");
                                *pending_prompt = Some(msg);
                            }
                        }
                        false
                    }
                    Some(AcpCommand::Cancel) => {
                        reject_pending_permissions(&writer, &mut pending_permissions).await;
                        cancel_pending_elicitations(&writer, &mut pending_elicitations).await;
                        match &state {
                            LoopState::Prompting { prompt_id } => {
                                // Ask the agent to cancel the in-flight prompt.
                                // Some ACP servers (notably opencode) do not
                                // implement session/cancel and reject it with an
                                // error; the stdout loop detects that rejection
                                // and force-terminates the session so output
                                // actually stops. The next message then resumes
                                // the persisted session.
                                let cancel_id = writer
                                    .request(
                                        "session/cancel",
                                        json!({ "sessionId": session_id }),
                                    )
                                    .await
                                    .ok();
                                log::info!(
                                    "ACP cancel sent for prompt_id={} cancel_request_id={:?}",
                                    prompt_id,
                                    cancel_id
                                );
                                state = LoopState::CancelPending {
                                    old_prompt_id: *prompt_id,
                                    cancel_request_id: cancel_id,
                                    pending_prompt: None,
                                };
                            }
                            LoopState::Idle | LoopState::CancelPending { .. } => {}
                        }
                        false
                    }
                    Some(AcpCommand::Steer(msg)) => {
                        match queue_acp_steer_follow_up(
                            &state,
                            &mut pending_follow_up_prompts,
                            msg,
                        ) {
                            AcpSteerAction::SendNow(msg) => {
                                usage = None;
                                turn_had_content = false;
                                // 空闲会话上的引导就是一条新消息：同样通知界面（v0.10.0 流式消息消失修复，原「需求4」）。
                                let user_message = NormalizedEvent::user_message(&msg);
                                let id = writer.request("session/prompt", json!({
                                    "sessionId": session_id,
                                    "prompt": [{ "type": "text", "text": msg }]
                                })).await?;
                                log::info!("ACP sent steer follow-up prompt immediately, id={}", id);
                                state = LoopState::Prompting { prompt_id: id };
                                if let Some(event) = user_message {
                                    emit(&[event], &pending_session_id);
                                }
                            }
                            AcpSteerAction::Queued => {
                                log::info!(
                                    "ACP queued steer follow-up prompt; queue_len={}",
                                    pending_follow_up_prompts.len()
                                );
                            }
                        }
                        false
                    }
                    Some(AcpCommand::SetThinkingLevel(level)) => {
                        // ACP 协议无 thinking 概念；IPC 层已按 adapter capability
                        // 门控，此分支仅为枚举完备性兜底（log-and-drop）。
                        log::warn!("ACP runtime received SetThinkingLevel({level}) — not supported, dropping");
                        false
                    }
                    Some(AcpCommand::Compact { response, .. }) => {
                        // ACP 协议无 compact 概念（文本透传是否被桥解释未验证）。
                        let _ = response.send(Err(
                            "Context compaction is not supported by this agent".to_string(),
                        ));
                        false
                    }
                    Some(AcpCommand::SetAutoCompaction {
                        enabled,
                        threshold_percent,
                    }) => {
                        log::warn!(
                            "ACP runtime received SetAutoCompaction(enabled={enabled:?}, threshold={threshold_percent:?}) — not supported, dropping"
                        );
                        false
                    }
                    Some(AcpCommand::ForkSession { response }) => {
                        // ACP 协议无会话分支概念（Pi JSONL 树原生能力）；
                        // IPC 层已按 SESSION_FORK capability 门控，此分支仅兜底。
                        let _ = response.send(Err(
                            "Session fork is not supported by this agent".to_string(),
                        ));
                        false
                    }
                    Some(AcpCommand::RespondToInput {
                        id,
                        value,
                        response,
                    }) => {
                        // R7: route the business-interaction answer by pending
                        // table. Consults ONLY pending_elicitations (claude_code,
                        // populated in Phase 3) — never pending_permissions (R3
                        // 分表). ACP agents without an elicitation channel
                        // (opencode) have no mid-turn business path: report
                        // NoChannel so the frontend delivers the answer as a
                        // follow-up message instead.
                        let result = match route_acp_interaction_response(
                            &mut pending_elicitations,
                            &id,
                            &value,
                        ) {
                            AcpInteractionRoute::PendingNext { base_id, next_index } => {
                                if let Some(pending) = pending_elicitations.get(&base_id) {
                                    if let Some(next_q) = pending.questions.get(next_index) {
                                        let next_request_id = format!("{}_{}", base_id, next_index);
                                        buf.push(NormalizedEvent::InteractionRequest {
                                            request_id: next_request_id,
                                            prompt: next_q.prompt.clone(),
                                            options: next_q.options.clone(),
                                            allow_multiple: next_q.is_multi_select,
                                            allow_custom_text: true,
                                            required: true,
                                            transport: InteractionTransport::AcpPreferred,
                                            origin: InteractionOrigin::AcpElicitation,
                                            delivery_hint: InteractionDeliveryHint::MidTurn,
                                            correlation: Some(InteractionCorrelation {
                                                session_id: Some(session_id.clone()),
                                                jsonrpc_id: Some(pending.rpc_id.clone()),
                                                request_kind: Some(KIND_ELICITATION.to_string()),
                                                ..Default::default()
                                            }),
                                        });
                                        flush_buf(&emit, &session_id, &mut buf);
                                        last_flush = std::time::Instant::now();
                                    }
                                }
                                Ok(())
                            }
                            AcpInteractionRoute::Elicit {
                                rpc_id,
                                action,
                                content,
                            } => {
                                let base_id = parse_sub_request_id(&id)
                                    .map(|(bid, _)| bid.to_string())
                                    .unwrap_or_else(|| id.clone());
                                pending_elicitations.remove(&base_id);
                                let payload = elicit_result_payload(action, content);
                                writer.respond(&rpc_id, payload).await
                            }
                            AcpInteractionRoute::NoChannel => {
                                log::warn!(
                                    "ACP RespondToInput for {id} has no pending elicitation; \
                                     this ACP agent has no mid-turn business channel"
                                );
                                Err(format!(
                                     "No pending ACP elicitation for interaction {id}; \
                                      this transport cannot answer mid-turn as a business question"
                                ))
                            }
                        };
                        let _ = response.send(result);
                        false
                    }
                    Some(AcpCommand::ResolvePermission {
                        request_id,
                        approved,
                        response,
                    }) => {
                        let result = if let Some(pending) = pending_permissions.remove(&request_id) {
                            let option_id = if approved {
                                pending.allow_option_id
                            } else {
                                pending.reject_option_id
                            };
                            if let Some(option_id) = option_id {
                                writer.respond(
                                    &pending.rpc_id,
                                    json!({
                                        "outcome": {
                                            "outcome": "selected",
                                            "optionId": option_id
                                        }
                                    }),
                                ).await
                            } else {
                                Err(format!(
                                    "ACP permission request {request_id} does not expose a {} option",
                                    if approved { "safe approval" } else { "rejection" }
                                ))
                            }
                        } else {
                            Err(format!("ACP permission request {request_id} is no longer pending"))
                        };
                        let _ = response.send(result);
                        false
                    }
                    Some(AcpCommand::Shutdown) => {
                        reject_pending_permissions(&writer, &mut pending_permissions).await;
                        cancel_pending_elicitations(&writer, &mut pending_elicitations).await;
                        log::info!("ACP shutdown requested for session {}", session_id);
                        true
                    }
                    None => {
                        log::info!("ACP command channel closed for session {}", session_id);
                        true
                    }
                }
            }
            // Stdout branch
            line = stdout_rx.recv() => {
                match line {
                    Some(line) => {
                        if line.trim().is_empty() { continue; }
                        let msg: serde_json::Value = match serde_json::from_str(&line) {
                            Ok(v) => v,
                            Err(_) => continue,
                        };

                        // Check if this matches the current prompt response
                        let current_prompt_id = match &state {
                            LoopState::Prompting { prompt_id } => Some(*prompt_id),
                            LoopState::CancelPending { old_prompt_id, .. } => Some(*old_prompt_id),
                            LoopState::Idle => None,
                        };

                        let mut force_exit = false;

                        if let Some(pid) = current_prompt_id {
                            // Only treat this message as a prompt response if
                            // it is actually a JSON-RPC *response* (has `result`
                            // or `error`, no `method`). Server-initiated REQUESTs
                            // like `elicitation/create` also carry an `id` field,
                            // and the server's id space is independent from ours —
                            // so a collision would misroute the elicitation as a
                            // prompt response, emit a spurious TurnComplete, and
                            // stall the agent waiting for an answer that never
                            // arrives (see issue: third AskUserQuestion hang).
                            let is_jsonrpc_response = msg.get("method").is_none()
                                && (msg.get("result").is_some() || msg.get("error").is_some());

                            if msg.get("id").and_then(|v| v.as_i64()) == Some(pid)
                                && is_jsonrpc_response
                            {
                                log::info!("ACP got prompt response for id={}, state={}", pid, match &state {
                                    LoopState::Idle => "Idle",
                                    LoopState::Prompting { .. } => "Prompting",
                                    LoopState::CancelPending { .. } => "CancelPending",
                                });
                                // Suppress cancel response events when a pending prompt exists
                                // to prevent the TurnComplete from killing the new message's
                                // streamStore state in the frontend.
                                let has_pending = matches!(
                                    &state,
                                    LoopState::CancelPending { pending_prompt: Some(_), .. }
                                );
                                if !has_pending {
                                    // Detect silent empty turns: the ACP server
                                    // returned end_turn but sent no content events
                                    // (text / thinking / tool calls). Surface an
                                    // error so the user doesn't see a blank screen.
                                    let stop_reason = msg.get("result")
                                        .and_then(|r| r.get("stopReason"))
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("end_turn");
                                    if !turn_had_content
                                        && stop_reason != "cancelled"
                                        && msg.get("error").is_none()
                                    {
                                        log::warn!(
                                            "ACP prompt id={} completed with stopReason={:?} but zero content events",
                                            pid, stop_reason
                                        );
                                        buf.push(NormalizedEvent::Error {
                                            message: "智能体本轮未返回任何内容，可能是上游异常。请重试或查看日志。".to_string(),
                                            recoverable: true,
                                        });
                                    }
                                    handle_prompt_response(&msg, &mut usage, &mut buf);
                                    flush_buf(&emit, &session_id, &mut buf);
                                }

                                // State transition
                                let buffered_after_cancel = if let LoopState::CancelPending { pending_prompt, .. } = &mut state {
                                    pending_prompt.take()
                                } else {
                                    None
                                };
                                state = if let Some(msg) = buffered_after_cancel {
                                    usage = None;
                                    turn_had_content = false;
                                    let user_message = NormalizedEvent::user_message(&msg);
                                    let new_id = writer.request("session/prompt", json!({
                                        "sessionId": session_id,
                                        "prompt": [{ "type": "text", "text": msg }]
                                    })).await?;
                                    log::info!("ACP sent buffered prompt after cancel, id={}", new_id);
                                    if let Some(event) = user_message {
                                        emit(&[event], &pending_session_id);
                                    }
                                    LoopState::Prompting { prompt_id: new_id }
                                } else if let Some(msg) = pop_next_acp_follow_up(&mut pending_follow_up_prompts) {
                                    usage = None;
                                    turn_had_content = false;
                                    let user_message = NormalizedEvent::user_message(&msg);
                                    let new_id = writer.request("session/prompt", json!({
                                        "sessionId": session_id,
                                        "prompt": [{ "type": "text", "text": msg }]
                                    })).await?;
                                    log::info!(
                                        "ACP sent queued steer follow-up prompt after turn, id={} queue_len={}",
                                        new_id,
                                        pending_follow_up_prompts.len()
                                    );
                                    if let Some(event) = user_message {
                                        emit(&[event], &pending_session_id);
                                    }
                                    LoopState::Prompting { prompt_id: new_id }
                                } else {
                                    log::info!("ACP state -> Idle after prompt response");
                                    LoopState::Idle
                                };
                                continue;
                            }
                        }

                        // Detect the session/cancel response. Some ACP servers
                        // (notably opencode) do not implement session/cancel and
                        // reject it with an error; the agent then keeps streaming,
                        // so force-terminate the session — output stops, and the
                        // next message resumes the persisted session.
                        if let LoopState::CancelPending {
                            cancel_request_id: Some(cancel_id),
                            ..
                        } = &state
                        {
                            if msg.get("id").and_then(|v| v.as_i64()) == Some(*cancel_id) {
                                if msg.get("error").is_some() {
                                    log::warn!(
                                        "ACP session/cancel rejected by agent ({:?}); force-terminating session {}",
                                        msg.get("error"),
                                        session_id
                                    );
                                    buf.push(NormalizedEvent::TurnComplete {
                                        reason: TurnEndReason::Aborted,
                                        usage: usage.take(),
                                    });
                                    flush_buf(&emit, &session_id, &mut buf);
                                    // 这一回合已经收场：连接随后的退出不能再补一次终结
                                    // （见循环出口的 `settle_on_connection_exit`）。
                                    state = LoopState::Idle;
                                    force_exit = true;
                                } else if let LoopState::CancelPending {
                                    cancel_request_id,
                                    ..
                                } = &mut state
                                {
                                    *cancel_request_id = None;
                                }
                            }
                        }

                        // session/update notifications
                        if msg.get("method").and_then(|v| v.as_str()) == Some("session/update") {
                            if let Some(params) = msg.get("params") {
                                // Track suppressed tool_call IDs for elicitation-only tools.
                                // When tool_call_start produces no events (AskUserQuestion),
                                // record the call ID so we can suppress the result too.
                                if let Some(update) = params.get("update") {
                                    if let Some(update_type) = update.get("type").and_then(|v| v.as_str()) {
                                        if update_type == "tool_call" {
                                            if let Some(call_id) = update.get("toolCallId").and_then(|v| v.as_str()) {
                                                let tool = update.get("toolName")
                                                    .or_else(|| update.get("name"))
                                                    .and_then(|v| v.as_str())
                                                    .unwrap_or_default();
                                                if is_elicitation_only_tool(tool) {
                                                    suppressed_acp_calls.insert(call_id.to_string());
                                                    last_ask_user_prompts = extract_ask_user_prompts(update);
                                                }
                                            }
                                        }
                                    }
                                }

                                let events = normalize_acp_update(params, &mut usage);

                                // Also suppress tool_call_update (result) by call ID tracking,
                                // in case the tool name is missing from the update event.
                                let events: Vec<NormalizedEvent> = if let Some(update) = params.get("update") {
                                    let update_type = update.get("type").and_then(|v| v.as_str()).unwrap_or_default();
                                    if update_type == "tool_call_update" {
                                        if let Some(call_id) = update.get("toolCallId").and_then(|v| v.as_str()) {
                                            if suppressed_acp_calls.remove(call_id) {
                                                vec![] // Suppress by tracked ID
                                            } else {
                                                events
                                            }
                                        } else {
                                            events
                                        }
                                    } else {
                                        events
                                    }
                                } else {
                                    events
                                };

                                for event in &events {
                                    if is_content_event(event) {
                                        turn_had_content = true;
                                    }
                                    buf.push(event.clone());
                                }
                            }
                        } else if msg.get("method").and_then(|v| v.as_str()) == Some("session/request_permission") {
                            let Some(rpc_id) = msg.get("id").cloned() else {
                                log::warn!("ACP permission request ignored because it has no id");
                                continue;
                            };
                            let params = msg.get("params").cloned().unwrap_or_default();
                            // v0.8.0 需求2 Phase 2 挂载点 1：审批到达先过策略
                            // 链——Allow/Deny 直接回写不打扰用户；Delegate 走
                            // 原有弹 UI 流程。动作标识优先取 params.content.type
                            //（协议的动作描述）；options[].kind 是选项语义
                            //（allow_once/reject 等），仅作无 content 时的兜底。
                            let tool_hint = params
                                .get("content")
                                .and_then(|c| c.get("type"))
                                .and_then(serde_json::Value::as_str)
                                .map(str::to_string)
                                .unwrap_or_else(|| {
                                    params
                                        .get("options")
                                        .and_then(serde_json::Value::as_array)
                                        .and_then(|opts| opts.first())
                                        .and_then(|o| o.get("kind"))
                                        .and_then(serde_json::Value::as_str)
                                        .unwrap_or_default()
                                        .to_string()
                                });
                            let approval_ctx = crate::agent::policy::ApprovalContext {
                                kind: crate::agent::policy::ApprovalKindWire::Other,
                                session_id: session_id.clone(),
                                tool: Some(tool_hint),
                                payload: params.clone(),
                            };
                            match policy.evaluate(&approval_ctx) {
                                crate::agent::policy::ChainOutcome::Allow(policy_id) => {
                                    if let Some(option_id) = permission_option_id(&params, true) {
                                        let writer_stdin = writer.stdin.clone();
                                        let mut stdin_guard = writer_stdin.lock().await;
                                        let _ = crate::acp_runtime::write_permission_response(
                                            &mut *stdin_guard,
                                            &rpc_id,
                                            &option_id,
                                        )
                                        .await;
                                    }
                                    log::info!(
                                        "ACP permission auto-allowed by policy {policy_id} (session {session_id})"
                                    );
                                }
                                crate::agent::policy::ChainOutcome::Deny(policy_id) => {
                                    if let Some(option_id) = permission_option_id(&params, false) {
                                        let writer_stdin = writer.stdin.clone();
                                        let mut stdin_guard = writer_stdin.lock().await;
                                        let _ = crate::acp_runtime::write_permission_response(
                                            &mut *stdin_guard,
                                            &rpc_id,
                                            &option_id,
                                        )
                                        .await;
                                    }
                                    log::info!(
                                        "ACP permission auto-denied by policy {policy_id} (session {session_id})"
                                    );
                                }
                                crate::agent::policy::ChainOutcome::Delegate => {
                                    let request_id = permission_request_key(&rpc_id);
                                    // 到达上下文按 request_id 登记——「始终允许」
                                    // 取回同形状回写 Once 记忆（见 chat.rs）。
                                    crate::agent::policy::register_arrival_context(
                                        &request_id,
                                        &approval_ctx,
                                    );
                                    pending_permissions.insert(
                                        request_id.clone(),
                                        PendingPermission {
                                            rpc_id,
                                            allow_option_id: permission_option_id(&params, true),
                                            reject_option_id: permission_option_id(&params, false),
                                        },
                                    );
                                    buf.push(NormalizedEvent::ApprovalRequest {
                                        request_id,
                                        // 审批类型取 params.content.type（ACP 协议的
                                        // 动作描述：command=命令执行、diff=文件写入）。
                                        // 注意 options[].kind 是选项语义（allow_once/
                                        // reject 等），不是动作类型，不能作分类源。
                                        approval_kind: match params
                                            .get("content")
                                            .and_then(|c| c.get("type"))
                                            .and_then(serde_json::Value::as_str)
                                        {
                                            Some("command") => {
                                                crate::agent::normalized::ApprovalKind::Command
                                            }
                                            Some("diff") => {
                                                crate::agent::normalized::ApprovalKind::FileWrite
                                            }
                                            _ => crate::agent::normalized::ApprovalKind::Other,
                                        },
                                        payload: params,
                                    });
                                    flush_buf(&emit, &session_id, &mut buf);
                                    last_flush = std::time::Instant::now();
                                }
                            }
                        } else if msg.get("method").and_then(|v| v.as_str())
                            == Some("elicitation/create")
                        {
                            // claude-agent-acp business question (AskUserQuestion),
                            // capability-gated on the `elicitation.form` we advertised
                            // at initialize. A server REQUEST (carries `id`): we must
                            // eventually write back `{action, content}` or the turn
                            // stalls.
                            let Some(rpc_id) = msg.get("id").cloned() else {
                                log::warn!(
                                    "ACP elicitation/create ignored: no id (cannot reply)"
                                );
                                continue;
                            };
                            let params = msg.get("params").cloned().unwrap_or_default();
                            let prompts = last_ask_user_prompts.take();
                            match parse_acp_elicitation(&params, &prompts) {
                                Some(elic) => {
                                    // Register under the same key the frontend will
                                    // echo back as `request_id`, so RespondToInput's
                                    // route_acp_interaction_response lookup matches
                                    // (R3: kept in the DISTINCT elicitations table).
                                    let base_request_id = permission_request_key(&rpc_id);
                                    pending_elicitations.insert(
                                        base_request_id.clone(),
                                        PendingElicitation {
                                            rpc_id: rpc_id.clone(),
                                            questions: elic.questions.clone(),
                                            current_index: 0,
                                            answers: serde_json::Map::new(),
                                        },
                                    );
                                    if let Some(first_q) = elic.questions.first() {
                                        let request_id = format!("{}_0", base_request_id);
                                        buf.push(NormalizedEvent::InteractionRequest {
                                            request_id,
                                            prompt: first_q.prompt.clone(),
                                            options: first_q.options.clone(),
                                            allow_multiple: first_q.is_multi_select,
                                            allow_custom_text: true,
                                            required: true,
                                            transport: InteractionTransport::AcpPreferred,
                                            origin: InteractionOrigin::AcpElicitation,
                                            delivery_hint: InteractionDeliveryHint::MidTurn,
                                            correlation: Some(InteractionCorrelation {
                                                session_id: Some(session_id.clone()),
                                                jsonrpc_id: Some(rpc_id),
                                                request_kind: Some(KIND_ELICITATION.to_string()),
                                                ..Default::default()
                                            }),
                                        });
                                    }
                                    flush_buf(&emit, &session_id, &mut buf);
                                    last_flush = std::time::Instant::now();
                                }
                                None => {
                                    // Unparsable elicitation (url mode, arbitrary MCP
                                    // schema, or no enum) — we have no UI to render it.
                                    // Reply `cancel` immediately (the protocol's
                                    // terminal answer) so claude-agent-acp does not
                                    // block the turn awaiting an answer that will
                                    // never arrive.
                                    log::warn!(
                                        "ACP elicitation/create (id {:?}) is not a \
                                         renderable single-choice form; replying cancel",
                                        msg.get("id")
                                    );
                                    if let Err(error) = writer
                                        .respond(
                                            &rpc_id,
                                            elicit_result_payload(
                                                ElicitAction::Cancel,
                                                serde_json::Value::Null,
                                            ),
                                        )
                                        .await
                                    {
                                        log::warn!(
                                            "ACP failed to cancel unparsable elicitation: {error}"
                                        );
                                    }
                                }
                            }
                        } else {
                            log::debug!("ACP stdout ignored msg (no matching id, not session/update): method={:?}", msg.get("method"));
                        }

                        // Periodic flush
                        if buf.len() >= 32
                            || last_flush.elapsed() >= Duration::from_millis(8)
                        {
                            flush_buf(&emit, &session_id, &mut buf);
                            last_flush = std::time::Instant::now();
                        }
                        force_exit
                    }
                    None => {
                        log::warn!("ACP stdout EOF for session {}", session_id);
                        let stderr = stderr_buf.lock().await.clone();
                        if let Some(error) =
                            acp_unexpected_eof_error(&state, &session_id, &stderr)
                        {
                            return Err(error);
                        }
                        true
                    }
                }
            }
            // Idle timeout
            _ = tokio::time::sleep_until(idle_deadline) => {
                if matches!(state, LoopState::Idle) {
                    log::info!(
                        "ACP idle timeout ({}s), shutting down session {}",
                        IDLE_TIMEOUT.as_secs(),
                        session_id
                    );
                    true
                } else {
                    false
                }
            }
        };

        if exit {
            break;
        }
    }

    if !buf.is_empty() {
        flush_buf(&emit, &session_id, &mut buf);
    }
    // v0.10.0 公司实测反馈第 9 条：回合还没结束连接就收了（关停请求 / 命令通道关闭 /
    // 进程 EOF）——给这一回合收场，否则等「回合结束」的地方永远等不到。
    if let Some(event) = settle_on_connection_exit(!matches!(state, LoopState::Idle)) {
        emit(&[event], &session_id);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Internal: stdout reader sub-task
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests;

/// 事件门的纯函数面。`tauri_event_emitter` 需要 `AppHandle`，这里只测过门逻辑
/// （发射器本身只是「过门 → 组块 → emit」的直通）。
#[cfg(test)]
mod event_gate_tests {
    use super::*;

    /// 进程级只有一道门：用例之间串行。
    static GATE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// 用例结束（无论成败）都把门卸下，不漏给别的用例。
    struct UninstallOnDrop;

    impl Drop for UninstallOnDrop {
        fn drop(&mut self) {
            set_event_gate(None);
        }
    }

    fn text(delta: &str) -> NormalizedEvent {
        NormalizedEvent::TextDelta {
            delta: delta.to_string(),
        }
    }

    #[test]
    fn without_a_gate_the_original_slice_is_borrowed() {
        let _serial = GATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _uninstall = UninstallOnDrop;
        set_event_gate(None);
        let events = vec![text("a"), text("b")];
        let kept = pass_event_gate(&events, "s1");
        assert!(matches!(kept, std::borrow::Cow::Borrowed(_)));
        assert_eq!(kept.len(), 2);
    }

    #[test]
    fn the_gate_decides_what_reaches_the_gui() {
        let _serial = GATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _uninstall = UninstallOnDrop;
        let seen_session = Arc::new(std::sync::Mutex::new(String::new()));
        set_event_gate({
            let seen_session = Arc::clone(&seen_session);
            Some(Arc::new(move |events, session_id| {
                *seen_session.lock().unwrap_or_else(|e| e.into_inner()) = session_id.to_string();
                // 只放行文本事件。
                events
                    .iter()
                    .filter(|event| matches!(event, NormalizedEvent::TextDelta { .. }))
                    .cloned()
                    .collect()
            }))
        });
        let events = vec![
            text("a"),
            NormalizedEvent::TurnComplete {
                reason: TurnEndReason::Complete,
                usage: None,
            },
            text("b"),
        ];
        let kept = pass_event_gate(&events, "pending-1");
        assert_eq!(
            *seen_session.lock().unwrap_or_else(|e| e.into_inner()),
            "pending-1",
            "门拿到的会话键就是事件所属的键"
        );
        assert_eq!(kept.len(), 2, "回合结束被门摘下，文本放行");
        assert_eq!(kept[0], events[0]);
        assert_eq!(kept[1], events[2]);
    }

    #[test]
    fn a_gate_may_take_everything() {
        let _serial = GATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _uninstall = UninstallOnDrop;
        set_event_gate(Some(Arc::new(|_events, _session_id| Vec::new())));
        let events = vec![text("a"), text("b")];
        assert!(pass_event_gate(&events, "s1").is_empty());
    }

    #[test]
    fn a_panicking_gate_passes_the_batch_through() {
        let _serial = GATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _uninstall = UninstallOnDrop;
        set_event_gate(Some(Arc::new(|_events, _session_id| {
            panic!("a misbehaving gate")
        })));
        let events = vec![text("a")];
        let kept = pass_event_gate(&events, "s1");
        // 门出错只丢这一次的过滤，不丢事件。
        assert!(matches!(kept, std::borrow::Cow::Borrowed(_)));
        assert_eq!(kept.len(), 1);
    }
}
