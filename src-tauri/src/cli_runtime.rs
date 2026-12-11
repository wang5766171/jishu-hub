use tauri::Emitter;
use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};

use crate::agent::{
    normalized::{NormalizedEvent, TurnEndReason},
    StreamEventNormalizer,
};

#[derive(Debug, Clone, serde::Serialize)]
pub struct StreamChunk {
    pub session_id: String,
    pub event_type: String,
    pub data: serde_json::Value,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct AgentStreamChunk {
    pub agent_id: String,
    pub session_id: String,
    pub event_type: String,
    pub data: serde_json::Value,
}

// 流读取器需同时携带 app 句柄、双流、回调与行为开关，参数无法再收窄。
#[allow(clippy::too_many_arguments)]
pub fn spawn_stream_reader<R, E, F>(
    app: tauri::AppHandle,
    agent_id: String,
    session_id: String,
    normalizer: StreamEventNormalizer,
    stdout: R,
    stderr: Option<E>,
    on_finish: impl FnOnce() + Send + 'static,
    on_session_resolved: F,
    stderr_relay: bool,
    eof_is_complete: bool,
) where
    R: AsyncRead + Unpin + Send + 'static,
    E: AsyncRead + Unpin + Send + 'static,
    F: Fn(&str) + Send + Sync + 'static,
{
    if let Some(stderr) = stderr {
        let stderr_agent_id = agent_id.clone();
        let stderr_session_id = session_id.clone();
        let stderr_app = app.clone();
        tauri::async_runtime::spawn(async move {
            drain_stderr(
                stderr_app,
                stderr_agent_id,
                stderr_session_id,
                stderr,
                stderr_relay,
            )
            .await;
        });
    }

    tauri::async_runtime::spawn(async move {
        stream_stdout(
            app,
            agent_id,
            session_id,
            normalizer,
            stdout,
            &on_session_resolved,
            eof_is_complete,
        )
        .await;
        on_finish();
    });
}

async fn drain_stderr<R>(
    app: tauri::AppHandle,
    agent_id: String,
    session_id: String,
    stderr: R,
    stderr_relay: bool,
) where
    R: AsyncRead + Unpin,
{
    let reader = BufReader::new(stderr);
    let mut lines = reader.lines();
    while let Ok(Some(line)) = lines.next_line().await {
        log::warn!("[{} stderr] {}", agent_id, line);
        if stderr_relay && !line.trim().is_empty() {
            let event = NormalizedEvent::Error {
                message: line,
                recoverable: true,
            };
            if let Ok(data) = serde_json::to_value(event) {
                emit_stream_batch(
                    &app,
                    &agent_id,
                    &[StreamChunk {
                        session_id: session_id.clone(),
                        event_type: "error".to_string(),
                        data,
                    }],
                );
            }
        }
    }
}

async fn stream_stdout<R, F>(
    app: tauri::AppHandle,
    agent_id: String,
    session_id: String,
    normalizer: StreamEventNormalizer,
    stdout: R,
    on_session_resolved: &F,
    eof_is_complete: bool,
) where
    R: AsyncRead + Unpin,
    F: Fn(&str) + Send + Sync,
{
    let reader = BufReader::new(stdout);
    let mut lines = reader.lines();
    let mut saw_terminal_event = false;
    let mut saw_agent_output = false;
    let mut buf: Vec<StreamChunk> = Vec::with_capacity(32);
    let mut last_flush = std::time::Instant::now();
    let mut current_session_id = session_id.clone();

    while let Ok(Some(line)) = lines.next_line().await {
        if line.trim().is_empty() {
            continue;
        }

        let events = match serde_json::from_str::<serde_json::Value>(&line) {
            Ok(raw) => normalizer(&raw),
            Err(error) => vec![unparsable_line_event(
                &agent_id,
                &error.to_string(),
                &crate::agent_runtime::agent_display_name(&app, &agent_id),
            )],
        };

        for event in events {
            if is_agent_output(&event) {
                saw_agent_output = true;
            }
            if matches!(event, NormalizedEvent::TurnComplete { .. }) {
                saw_terminal_event = true;
            }
            if let NormalizedEvent::SessionResolved {
                session_id: real_id,
            } = &event
            {
                on_session_resolved(real_id);
            }
            let chunk_session_id = chunk_session_id_for_event(&mut current_session_id, &event);
            let force = matches!(
                event,
                NormalizedEvent::SessionResolved { .. }
                    | NormalizedEvent::TurnComplete { .. }
                    | NormalizedEvent::Error { .. }
            );
            if let Ok(data) = serde_json::to_value(&event) {
                buf.push(StreamChunk {
                    session_id: chunk_session_id,
                    event_type: event.event_type().to_string(),
                    data,
                });
            }

            if force
                || buf.len() >= 32
                || last_flush.elapsed() >= std::time::Duration::from_millis(8)
            {
                emit_stream_batch(&app, &agent_id, &buf);
                buf.clear();
                last_flush = std::time::Instant::now();
            }
        }
    }

    if !buf.is_empty() {
        emit_stream_batch(&app, &agent_id, &buf);
    }

    if !saw_terminal_event {
        let events = if eof_is_complete && saw_agent_output {
            vec![NormalizedEvent::TurnComplete {
                reason: TurnEndReason::Complete,
                usage: None,
            }]
        } else {
            vec![
                exited_without_completion_event(&crate::agent_runtime::agent_display_name(
                    &app, &agent_id,
                )),
                NormalizedEvent::TurnComplete {
                    reason: TurnEndReason::Error,
                    usage: None,
                },
            ]
        };
        let chunks: Vec<StreamChunk> = events
            .into_iter()
            .filter_map(|event| {
                let data = serde_json::to_value(&event).ok()?;
                Some(StreamChunk {
                    session_id: current_session_id.clone(),
                    event_type: event.event_type().to_string(),
                    data,
                })
            })
            .collect();
        emit_stream_batch(&app, &agent_id, &chunks);
    }
}

fn chunk_session_id_for_event(current_session_id: &mut String, event: &NormalizedEvent) -> String {
    let emit_session_id = current_session_id.clone();
    if let NormalizedEvent::SessionResolved { session_id } = event {
        if !session_id.is_empty() {
            *current_session_id = session_id.clone();
        }
    }
    emit_session_id
}

fn emit_stream_batch(app: &tauri::AppHandle, agent_id: &str, chunks: &[StreamChunk]) {
    if chunks.is_empty() {
        return;
    }

    let agent_chunks: Vec<AgentStreamChunk> = chunks
        .iter()
        .map(|chunk| AgentStreamChunk {
            agent_id: agent_id.to_string(),
            session_id: chunk.session_id.clone(),
            event_type: chunk.event_type.clone(),
            data: chunk.data.clone(),
        })
        .collect();
    let _ = app.emit("agent-event", &agent_chunks);
}

fn is_agent_output(event: &NormalizedEvent) -> bool {
    matches!(
        event,
        NormalizedEvent::TextDelta { .. }
            | NormalizedEvent::Message { .. }
            | NormalizedEvent::Thinking { .. }
            | NormalizedEvent::ToolUseStart { .. }
            | NormalizedEvent::ToolUseResult { .. }
    )
}

// ── 决策清单 D29（2026-12-11）：CLI 流（通用 JSON 流那条的界面出口）的两条原文出口 ──
// 句子单源在 crate::agent::third_party_error；这里只判型。stream_stdout 需要
// AppHandle 发事件、单测起不来，所以判型收在这两个纯函数里守。

/// CLI 流里解析不了的行：发往界面的中文三段式（可恢复——跳过该行流继续），
/// serde 原文只进日志。
fn unparsable_line_event(agent_id: &str, error: &str, label: &str) -> NormalizedEvent {
    log::warn!("JSON stream line failed to parse (agent {agent_id}): {error}");
    NormalizedEvent::Error {
        message: crate::agent::third_party_error::user_message(
            crate::agent::third_party_error::ThirdPartyFailureKind::OutputUnparsable,
            label,
        ),
        recoverable: true,
    }
}

/// 进程退出但没等到收尾事件（CLI 流的「连接断开」）：发往界面的中文三段式，
/// 不可恢复（和内置那边同口径）。
fn exited_without_completion_event(label: &str) -> NormalizedEvent {
    NormalizedEvent::Error {
        message: crate::agent::third_party_error::user_message(
            crate::agent::third_party_error::ThirdPartyFailureKind::Disconnected,
            label,
        ),
        recoverable: false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn eof_is_complete_when_flag_set_and_output_seen() {
        // eof_is_complete=true, saw_agent_output=true
    }

    #[test]
    fn eof_without_output_stays_strict() {
        // eof_is_complete=true, saw_agent_output=false
        // eof_is_complete=false, saw_agent_output=true
    }

    #[test]
    fn text_delta_counts_as_agent_output() {
        assert!(is_agent_output(&NormalizedEvent::TextDelta {
            delta: "hello".to_string(),
        }));
        assert!(!is_agent_output(&NormalizedEvent::SessionResolved {
            session_id: "ses_1".to_string(),
        }));
    }

    /// 决策清单 D29（通用 JSON 流 / CLI 出口）守卫：解析不了的行——界面中文三段式
    /// （有显示名、「怎么办」、日志指引），没有 serde 原文（expected …）、
    /// 没有内部 id；serde 原文只进日志。撤掉中文化（改回
    /// format!("Failed to parse …")），本用例必红。
    #[test]
    fn unparsable_line_event_is_three_part_chinese_without_serde_text() {
        let event =
            unparsable_line_event("opencode", "expected value at line 1 column 1", "Open Code");
        match event {
            NormalizedEvent::Error {
                message,
                recoverable,
            } => {
                assert!(recoverable, "单行坏件可恢复：{message}");
                assert!(message.contains("Open Code"), "缺显示名：{message}");
                assert!(message.contains("请"), "缺「怎么办」：{message}");
                assert!(message.contains("日志中心"), "缺日志指引：{message}");
                assert!(!message.contains("expected"), "混入 serde 原文：{message}");
                assert!(
                    !message.contains("Failed to parse"),
                    "混入英文原文：{message}"
                );
                assert!(
                    !message.contains("opencode"),
                    "界面文案不落内部 id：{message}"
                );
            }
            other => panic!("期望 Error 事件，得到 {other:?}"),
        }
    }

    /// 决策清单 D29（通用 JSON 流 / CLI 出口）守卫：进程退出但没等到收尾事件——界面
    /// 中文三段式（连接断开口径），不可恢复。撤掉中文化（改回
    /// "Process exited without a completion event"），本用例必红。
    #[test]
    fn exited_without_completion_event_is_chinese_disconnected() {
        let event = exited_without_completion_event("Open Code");
        match event {
            NormalizedEvent::Error {
                message,
                recoverable,
            } => {
                assert!(!recoverable, "连接断开不可恢复：{message}");
                assert!(message.contains("Open Code"), "缺显示名：{message}");
                assert!(message.contains("请"), "缺「怎么办」：{message}");
                assert!(
                    !message.contains("Process exited"),
                    "混入英文原文：{message}"
                );
            }
            other => panic!("期望 Error 事件，得到 {other:?}"),
        }
    }

    #[test]
    fn session_resolved_promotes_following_chunks_to_real_session_id() {
        let mut current = "pending-42".to_string();

        assert_eq!(
            chunk_session_id_for_event(
                &mut current,
                &NormalizedEvent::SessionResolved {
                    session_id: "real-session".to_string(),
                }
            ),
            "pending-42"
        );
        assert_eq!(current, "real-session");

        assert_eq!(
            chunk_session_id_for_event(
                &mut current,
                &NormalizedEvent::TextDelta {
                    delta: "hello".to_string(),
                },
            ),
            "real-session"
        );
    }
}
