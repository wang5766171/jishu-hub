use super::*;

fn extract_chunk_text(update: &serde_json::Value) -> &str {
    if let Some(content) = update.get("content") {
        if let Some(s) = content.get("text").and_then(|v| v.as_str()) {
            return s;
        }
        if let Some(s) = content.as_str() {
            return s;
        }
    }
    update
        .get("text")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
}

pub(crate) fn normalize_acp_update(
    params: &serde_json::Value,
    usage_acc: &mut Option<UsageStats>,
) -> Vec<NormalizedEvent> {
    let update = match params.get("update") {
        Some(u) => u,
        None => return vec![],
    };

    // Discriminator: Zed's ACP spec uses `update.type`, but earlier code read
    // `update.sessionUpdate`. Accept BOTH so a server using either shape is
    // parsed (the wrong one previously dropped 100% of opencode content).
    let update_type = update
        .get("type")
        .or_else(|| update.get("sessionUpdate"))
        .and_then(|v| v.as_str())
        .unwrap_or_default();

    match update_type {
        "agent_message_chunk" => {
            let text = extract_chunk_text(update);
            if text.is_empty() {
                vec![]
            } else {
                vec![NormalizedEvent::TextDelta {
                    delta: text.to_string(),
                }]
            }
        }
        "agent_thought_chunk" => {
            let text = extract_chunk_text(update);
            if text.is_empty() {
                vec![]
            } else {
                vec![NormalizedEvent::Thinking {
                    delta: text.to_string(),
                }]
            }
        }
        "tool_call" => {
            let call_id = update
                .get("toolCallId")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let tool = update
                .get("toolName")
                .or_else(|| update.get("name"))
                .or_else(|| update.get("title"))
                .and_then(|v| v.as_str())
                .unwrap_or("tool")
                .to_string();
            let input = update
                .get("rawInput")
                .or_else(|| update.get("input"))
                .cloned()
                .unwrap_or(serde_json::Value::Null);
            if call_id.is_empty() || is_elicitation_only_tool(&tool) {
                vec![]
            } else {
                let interactions = interaction_requests_from_tool_call(&call_id, &tool, &input);
                if interactions.is_empty() {
                    let view = crate::agent::tool_view::classify_tool_view(&tool, &input);
                    vec![NormalizedEvent::ToolUseStart {
                        call_id,
                        tool,
                        input,
                        view: Some(view),
                    }]
                } else {
                    interactions
                }
            }
        }
        "tool_call_update" => {
            let call_id = update
                .get("toolCallId")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let status = update
                .get("status")
                .and_then(|v| v.as_str())
                .unwrap_or_default();

            if call_id.is_empty() || status != "completed" {
                return vec![];
            }

            // Suppress the result for elicitation-only tools whose start was
            // also suppressed (see the tool_call branch above). Without a
            // matching ToolUseStart the frontend has no card to update, and
            // the orphan tool_use_result would be silently ignored.
            let tool = update
                .get("toolName")
                .or_else(|| update.get("name"))
                .and_then(|v| v.as_str())
                .unwrap_or_default();
            if is_elicitation_only_tool(tool) {
                return vec![];
            }

            let output = update
                .get("content")
                .and_then(|c| {
                    if let Some(arr) = c.as_array() {
                        arr.first()
                            .and_then(|item| item.get("content"))
                            .and_then(|inner| inner.get("text"))
                            .cloned()
                    } else {
                        c.get("text").cloned()
                    }
                })
                .unwrap_or(serde_json::Value::Null);

            vec![NormalizedEvent::ToolUseResult {
                call_id,
                output,
                is_error: false,
                details: None,
            }]
        }
        "usage_update" => {
            *usage_acc = Some(UsageStats {
                input_tokens: None,
                output_tokens: None,
                total_cost: update
                    .get("cost")
                    .and_then(|c| c.get("amount"))
                    .and_then(|v| v.as_f64()),
                context_remaining: update
                    .get("size")
                    .and_then(|v| v.as_u64())
                    .zip(update.get("used").and_then(|v| v.as_u64()))
                    .map(|(size, used)| size.saturating_sub(used)),
                // usage_update 自带上下文总量（size），转发给 GUI 做水位百分比
                context_window_total: update.get("size").and_then(|v| v.as_u64()),
            });
            vec![]
        }
        _ => vec![],
    }
}

/// Returns `true` for normalised events that represent visible agent content
/// (text, thinking, tool calls). Used to detect silent empty turns where the
/// ACP server returns `end_turn` without streaming any content.
pub(super) fn is_content_event(event: &NormalizedEvent) -> bool {
    matches!(
        event,
        NormalizedEvent::TextDelta { .. }
            | NormalizedEvent::Thinking { .. }
            | NormalizedEvent::ToolUseStart { .. }
            | NormalizedEvent::Message { .. }
    )
}

pub(super) fn acp_unexpected_eof_error(
    state: &LoopState,
    session_id: &str,
    stderr: &str,
) -> Option<String> {
    if matches!(state, LoopState::Prompting { .. }) {
        let mut message = format!(
            "ACP {} (session {session_id}). Check stderr for details.",
            crate::agent::third_party_error::MARKER_PROCESS_EXITED_UNEXPECTEDLY
        );
        let stderr = stderr.trim();
        if !stderr.is_empty() {
            message.push_str("\n\nACP stderr:\n");
            message.push_str(stderr);
        }
        Some(message)
    } else {
        None
    }
}

/// v0.10.1 决策清单 D29（第三方启动失败统一中文三段式）：按连接循环的错误串判失败情形（标记常量在 `crate::agent::third_party_error`，
/// 产错的连接循环与这里的判型共用同一份）。唯一消费方是 spawn_acp_session_with_policy
/// 的退出任务；匹配不到归 Unknown（不确定就说不确定，
/// 界面文案永远不转述 err 原文——握手错误串里内嵌的 stderr 摘录也到不了界面）。
/// 判定顺序即优先级：「回合中退出」优先于「启动期关闭」（两者不会同时出现在
/// 同一错误串；先管道断、再握手，最后协议错）。
/// `handshake_completed`（错误发生时会话号是否已置上）补充裁定：会话号从未
/// 置上 = 握手没完成，此时的「进程退出」实为「启动后立刻退出」（引擎起不来），
/// 不是「连接断开」。None = 锁毒化（不知道），退回不看握手。
pub(super) fn acp_failure_kind(
    err: &str,
    handshake_completed: Option<bool>,
) -> crate::agent::third_party_error::ThirdPartyFailureKind {
    use crate::agent::third_party_error as markers;
    use crate::agent::third_party_error::ThirdPartyFailureKind as K;
    let kind = if err.contains(markers::MARKER_PROCESS_EXITED_UNEXPECTEDLY) {
        // 回合进行中 stdout EOF（acp_unexpected_eof_error）。
        K::Disconnected
    } else if err.contains(markers::MARKER_CLOSED_BEFORE_RESPONSE) {
        // 握手期 stdout 先关：引擎起不来。
        K::ExitedDuringStartup
    } else if err.contains(markers::MARKER_HANDSHAKE_TIMEOUT) {
        // 握手等待窗（30s）超时。
        K::StartupTimedOut
    } else if err.contains(markers::MARKER_NO_SESSION_ID) {
        // 进程活着，但 session/new 的响应缺字段——协议对不上。
        K::HandshakeFailed
    } else if err.starts_with(markers::MARKER_ACP_ERROR_PREFIX) {
        // 进程活着，但对握手请求回了 JSON-RPC 错误。
        K::EngineRejected
    } else {
        K::Unknown
    };
    if handshake_completed == Some(false) && kind == K::Disconnected {
        K::ExitedDuringStartup
    } else {
        kind
    }
}

pub(super) fn emit_events(
    app: &tauri::AppHandle,
    agent_id: &str,
    session_id: &str,
    events: &[NormalizedEvent],
) {
    let chunks: Vec<AgentStreamChunk> = events
        .iter()
        .filter_map(|event| {
            let data = serde_json::to_value(event).ok()?;
            Some(AgentStreamChunk {
                agent_id: agent_id.to_string(),
                session_id: session_id.to_string(),
                event_type: event.event_type().to_string(),
                data,
            })
        })
        .collect();
    if !chunks.is_empty() {
        let _ = app.emit("agent-event", &chunks);
    }
}

pub(super) fn flush_buf(emit: &AcpEventEmit, session_id: &str, buf: &mut Vec<NormalizedEvent>) {
    if buf.is_empty() {
        return;
    }
    emit(buf, session_id);
    buf.clear();
}
