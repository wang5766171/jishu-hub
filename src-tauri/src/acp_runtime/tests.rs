use super::*;

#[test]
fn normalizes_agent_message_chunk() {
    let params = json!({
        "sessionId": "ses_1",
        "update": {
            "sessionUpdate": "agent_message_chunk",
            "messageId": "msg_1",
            "content": { "type": "text", "text": "Hello" }
        }
    });
    let mut usage = None;
    let events = normalize_acp_update(&params, &mut usage);
    assert_eq!(
        events,
        vec![NormalizedEvent::TextDelta {
            delta: "Hello".to_string()
        }]
    );
}

#[test]
fn normalizes_agent_thought_chunk() {
    let params = json!({
        "sessionId": "ses_1",
        "update": {
            "sessionUpdate": "agent_thought_chunk",
            "messageId": "msg_1",
            "content": { "type": "text", "text": "thinking..." }
        }
    });
    let mut usage = None;
    let events = normalize_acp_update(&params, &mut usage);
    assert_eq!(
        events,
        vec![NormalizedEvent::Thinking {
            delta: "thinking...".to_string()
        }]
    );
}

#[test]
fn normalizes_tool_call() {
    let params = json!({
        "sessionId": "ses_1",
        "update": {
            "sessionUpdate": "tool_call",
            "toolCallId": "call_001",
            "title": "Reading file",
            "kind": "other",
            "status": "pending"
        }
    });
    let mut usage = None;
    let events = normalize_acp_update(&params, &mut usage);
    // v0.9.0 需求4：title 兜底名 "Reading file" 不再经 contains("read")
    // 模糊命中（模糊项已删）——自然语言标题按 other；真实工具名走精确表。
    assert_eq!(
        events,
        vec![NormalizedEvent::ToolUseStart {
            call_id: "call_001".to_string(),
            tool: "Reading file".to_string(),
            input: serde_json::Value::Null,
            view: Some(crate::agent::tool_view::ToolView {
                kind: crate::agent::tool_view::ToolViewKind::Other,
                locations: vec![],
            }),
        }]
    );
}

#[test]
fn normalizes_structured_interaction_tool_call() {
    let params = json!({
        "sessionId": "ses_1",
        "update": {
            "sessionUpdate": "tool_call",
            "toolCallId": "call_002",
            "toolName": "request_user_input",
            "rawInput": {
                "prompt": "请选择权限模型",
                "options": [
                    { "id": "rbac", "label": "RBAC" },
                    { "id": "abac", "label": "ABAC" }
                ]
            },
            "status": "pending"
        }
    });
    let mut usage = None;
    let events = normalize_acp_update(&params, &mut usage);

    assert!(matches!(
        events.as_slice(),
        [NormalizedEvent::InteractionRequest {
            request_id,
            prompt,
            ..
        }] if request_id == "call_002:1" && prompt == "请选择权限模型"
    ));
}

#[test]
fn normalizes_tool_call_update_completed() {
    let params = json!({
        "sessionId": "ses_1",
        "update": {
            "sessionUpdate": "tool_call_update",
            "toolCallId": "call_001",
            "status": "completed",
            "content": [{
                "type": "content",
                "content": { "type": "text", "text": "file contents here" }
            }]
        }
    });
    let mut usage = None;
    let events = normalize_acp_update(&params, &mut usage);
    assert_eq!(
        events,
        vec![NormalizedEvent::ToolUseResult {
            call_id: "call_001".to_string(),
            output: json!("file contents here"),
            is_error: false,
            details: None,
        }]
    );
}

#[test]
fn ask_user_question_tool_call_is_suppressed() {
    // Regression: Claude Code's AskUserQuestion creates a phantom "Tool"
    // card stuck in "running" because the tool_use_result only arrives
    // after the elicitation is answered. The tool_call must be suppressed
    // since the UI is rendered by the elicitation/create channel instead.
    let params = json!({
        "sessionId": "ses_1",
        "update": {
            "sessionUpdate": "tool_call",
            "toolCallId": "call_010",
            "toolName": "AskUserQuestion",
            "rawInput": {
                "questions": [{ "question": "Pick one", "options": ["A", "B"] }]
            },
            "status": "pending"
        }
    });
    let mut usage = None;
    let events = normalize_acp_update(&params, &mut usage);
    assert!(
        events.is_empty(),
        "AskUserQuestion tool_call must be suppressed, got {events:?}"
    );
}

#[test]
fn ask_user_question_tool_call_update_is_suppressed() {
    // The completion event for a suppressed elicitation-only tool must
    // also be suppressed to avoid an orphan tool_use_result.
    let params = json!({
        "sessionId": "ses_1",
        "update": {
            "sessionUpdate": "tool_call_update",
            "toolCallId": "call_010",
            "toolName": "AskUserQuestion",
            "status": "completed",
            "content": [{ "type": "content", "content": { "type": "text", "text": "A" } }]
        }
    });
    let mut usage = None;
    let events = normalize_acp_update(&params, &mut usage);
    assert!(
        events.is_empty(),
        "AskUserQuestion tool_call_update must be suppressed, got {events:?}"
    );
}

#[test]
fn normalizes_usage_update() {
    let params = json!({
        "sessionId": "ses_1",
        "update": {
            "sessionUpdate": "usage_update",
            "used": 5000,
            "size": 200000,
            "cost": { "amount": 0.01, "currency": "USD" }
        }
    });
    let mut usage = None;
    let events = normalize_acp_update(&params, &mut usage);
    assert!(events.is_empty());
    assert_eq!(usage.as_ref().unwrap().context_remaining, Some(195000));
    assert_eq!(usage.as_ref().unwrap().context_window_total, Some(200_000));
    assert_eq!(usage.as_ref().unwrap().total_cost, Some(0.01));
}

#[test]
fn ignores_unknown_update_types() {
    let params = json!({
        "sessionId": "ses_1",
        "update": {
            "sessionUpdate": "available_commands_update",
            "availableCommands": []
        }
    });
    let mut usage = None;
    let events = normalize_acp_update(&params, &mut usage);
    assert!(events.is_empty());
}

#[test]
fn selects_permission_options_by_kind_or_id() {
    let params = json!({
        "options": [
            { "optionId": "reject-once", "kind": "reject_once" },
            { "optionId": "allow-once", "kind": "allow_once" }
        ]
    });

    assert_eq!(
        permission_option_id(&params, true).as_deref(),
        Some("allow-once")
    );
    assert_eq!(
        permission_option_id(&params, false).as_deref(),
        Some("reject-once")
    );
}

#[test]
fn never_treats_an_unknown_permission_option_as_approval() {
    let params = json!({
        "options": [
            { "optionId": "custom", "kind": "custom" }
        ]
    });

    assert_eq!(permission_option_id(&params, true), None);
    assert_eq!(permission_option_id(&params, false), None);
}

#[test]
fn initialize_payload_advertises_form_elicitation_as_object_capability() {
    let params = acp_initialize_params();
    assert_eq!(
        params["clientCapabilities"]["elicitation"]["form"],
        json!({})
    );
}

#[test]
fn eof_while_prompting_reports_unexpected_exit() {
    let state = LoopState::Prompting { prompt_id: 42 };
    let message = acp_unexpected_eof_error(&state, "ses-dead", "bridge stacktrace")
        .expect("prompting EOF should be surfaced as an error");

    assert!(message.contains("ACP process exited unexpectedly"));
    assert!(message.contains("ses-dead"));
    assert!(message.contains("bridge stacktrace"));
}

// ── D29（2026-12-11）：起不来 / 断开的界面文案 ──

/// 真实故障形状：握手错误串经 enrich_handshake_error 富化后**内嵌** stderr
/// 摘录（英文堆栈 + 本机路径）——这条 Err 就是退出任务拿到的 err 本体。
const POISONED_HANDSHAKE_ERR: &str = "ACP process closed before response\n--- agent stderr ---\n    at defaultResolveImplForCJSLoading (node:internal/modules/cjs/loader:1071:27) {\n  code: 'MODULE_NOT_FOUND', requireStack: [],\n  path: 'C:\\\\Users\\\\someone\\\\npm'\n}\nNode.js v24.16.0";

/// 判型映射：循环里每个代码侧错误标记 → 预期情形。撤掉/改乱
/// acp_failure_kind 的任何一个分支，对应断言必红。
#[test]
fn acp_failure_kind_maps_loop_error_markers() {
    use super::normalize::acp_failure_kind;
    use crate::agent::third_party_error::ThirdPartyFailureKind as K;
    // 以下均为「会话已建立」（handshake_completed = Some(true)）的对照。
    assert_eq!(
        acp_failure_kind(
            "ACP process exited unexpectedly (session ses-dead). Check stderr for details.",
            Some(true)
        ),
        K::Disconnected
    );
    assert_eq!(
        acp_failure_kind("ACP process closed before response", Some(true)),
        K::ExitedDuringStartup
    );
    assert_eq!(
        acp_failure_kind("ACP handshake timeout (30s)", Some(true)),
        K::StartupTimedOut
    );
    assert_eq!(
        acp_failure_kind("ACP session creation did not return sessionId", Some(true)),
        K::HandshakeFailed
    );
    assert_eq!(
        acp_failure_kind("ACP error: boom", Some(true)),
        K::EngineRejected
    );
    assert_eq!(acp_failure_kind("什么都不是", Some(true)), K::Unknown);
}

/// 决策清单 D29 补充轮裁定：错误发生时会话号还没置上（握手没完成）=
/// 启动阶段，此时的「进程退出」应判「启动后立刻退出」，不是「连接断开」
/// （引擎起不来，重发消息救不了）。锁毒化（None = 不知道）退回不看握手。
#[test]
fn handshake_never_completed_turns_process_exits_into_exited_during_startup() {
    use super::normalize::acp_failure_kind;
    use crate::agent::third_party_error::ThirdPartyFailureKind as K;
    assert_eq!(
        acp_failure_kind(
            "ACP process exited unexpectedly (session ses-dead). Check stderr for details.",
            Some(false)
        ),
        K::ExitedDuringStartup,
        "握手没完成的进程退出应判「启动后立刻退出」"
    );
    // 握手完成之后再退出：仍是「连接断开」。
    assert_eq!(
        acp_failure_kind(
            "ACP process exited unexpectedly (session ses-dead). Check stderr for details.",
            Some(true)
        ),
        K::Disconnected,
        "握手完成后的进程退出仍是「连接断开」"
    );
    // 锁毒化（None = 不知道）：退回原判型，不 panic。
    assert_eq!(
        acp_failure_kind(
            "ACP process exited unexpectedly (session ses-dead). Check stderr for details.",
            None
        ),
        K::Disconnected
    );
}

/// 守卫（决策清单 D29 主张）：退出任务拿到的 err 本体可能内嵌 stderr 摘录（上方
/// POISONED 形状——握手路径经 enrich_handshake_error）。发往界面的消息必须
/// **没有**堆栈特征串（at defaultResolveImplForCJSLoading / MODULE_NOT_FOUND /
/// C:\Users\），**有**显示名和「怎么办」+ 日志指引。撤掉退出任务里「界面只发
/// user_message」的接线（改回直发 err.clone()），判型/句子单测仍绿——该接线
/// 由构造保证（退出任务唯一一处 Error 事件，message 变量来自 user_message），
/// 与内置那边（需求15-F1）同口径；此项在交接文件里注明为「接线无自动化守卫」。
#[test]
fn poisoned_handshake_error_never_reaches_the_user_message() {
    use super::normalize::acp_failure_kind;
    // 按真实故障场景判：握手没完成（会话号从未置上）。
    let message = crate::agent::third_party_error::user_message(
        acp_failure_kind(POISONED_HANDSHAKE_ERR, Some(false)),
        "Zed",
    );
    assert!(
        acp_failure_kind(POISONED_HANDSHAKE_ERR, Some(false))
            == crate::agent::third_party_error::ThirdPartyFailureKind::ExitedDuringStartup,
        "握手期退出应判「启动后立刻退出」"
    );
    assert!(message.contains("Zed"), "{message}");
    assert!(message.contains("请"), "{message}");
    assert!(message.contains("日志中心"), "{message}");
    for marker in [
        "at defaultResolveImplForCJSLoading",
        "MODULE_NOT_FOUND",
        "C:\\Users\\",
        "agent stderr",
    ] {
        assert!(!message.contains(marker), "混入原文 {marker}：{message}");
    }
}

// ---- M1.4 Phase 2: characterize the event-production units that Phase 1
// rerouted through the callback emitter.
// NOTE: the emitter is an `Arc<dyn Fn>` (not an enum-with-a-channel-variant)
// because constructing that enum variant in the test binary triggered a
// Windows load-time entry-point failure; a plain closure capturing a channel
// does not.

#[tokio::test]
async fn callback_emitter_pushes_events_to_channel() {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<NormalizedEvent>();
    let emit: AcpEventEmit = Arc::new(move |events: &[NormalizedEvent], _session_id: &str| {
        for event in events {
            let _ = tx.send(event.clone());
        }
    });
    emit(&[NormalizedEvent::TextDelta { delta: "a".into() }], "ses-1");
    drop(emit);
    let mut collected = Vec::new();
    while let Some(event) = rx.recv().await {
        collected.push(event);
    }
    assert_eq!(collected.len(), 1);
    assert!(matches!(
        &collected[0],
        NormalizedEvent::TextDelta { delta } if delta == "a"
    ));
}

#[test]
fn handle_prompt_response_produces_turn_complete_on_success() {
    let mut buf: Vec<NormalizedEvent> = Vec::new();
    let mut usage = None;
    let msg = json!({ "result": { "stopReason": "end_turn", "usage": { "inputTokens": 5, "outputTokens": 7 } } });
    handle_prompt_response(&msg, &mut usage, &mut buf);
    // handle_prompt_response moves usage into the TurnComplete event (via
    // .take()), so the `usage` local is None afterward — check the event.
    assert_eq!(buf.len(), 1);
    match &buf[0] {
        NormalizedEvent::TurnComplete {
            reason: TurnEndReason::Complete,
            usage: Some(used),
        } => {
            assert_eq!(used.input_tokens, Some(5));
            assert_eq!(used.output_tokens, Some(7));
        }
        other => panic!("expected TurnComplete(Complete) with usage, got {other:?}"),
    }
}

#[test]
fn handle_prompt_response_produces_error_then_failed_turn_on_error() {
    let mut buf: Vec<NormalizedEvent> = Vec::new();
    let mut usage: Option<UsageStats> = None;
    let msg = json!({ "error": { "message": "boom" } });
    handle_prompt_response(&msg, &mut usage, &mut buf);
    assert_eq!(buf.len(), 2);
    assert!(matches!(&buf[0], NormalizedEvent::Error { .. }));
    assert!(matches!(
        &buf[1],
        NormalizedEvent::TurnComplete {
            reason: TurnEndReason::Error,
            ..
        }
    ));
}

// ---- Phase 1 (R7 / R3): ACP interaction routing + 分表隔离 ----

#[test]
fn acp_steer_queues_follow_up_while_prompting() {
    let mut queued = std::collections::VecDeque::new();
    let state = LoopState::Prompting { prompt_id: 7 };

    let action = queue_acp_steer_follow_up(&state, &mut queued, "guide me".to_string());

    assert_eq!(action, AcpSteerAction::Queued);
    assert_eq!(queued.pop_front().as_deref(), Some("guide me"));
}

#[test]
fn acp_follow_up_queue_drains_fifo_after_prompt_response() {
    let mut queued =
        std::collections::VecDeque::from(["first guide".to_string(), "second guide".to_string()]);

    assert_eq!(
        pop_next_acp_follow_up(&mut queued).as_deref(),
        Some("first guide")
    );
    assert_eq!(
        pop_next_acp_follow_up(&mut queued).as_deref(),
        Some("second guide")
    );
    assert!(pop_next_acp_follow_up(&mut queued).is_none());
}

#[test]
fn routes_interaction_answer_to_pending_elicitation_as_accept() {
    let mut pending = HashMap::new();
    pending.insert(
        "req-1".to_string(),
        PendingElicitation {
            rpc_id: json!(42),
            questions: vec![AcpQuestion {
                field_name: "f0".to_string(),
                prompt: "prompt".to_string(),
                options: vec![],
                is_multi_select: false,
            }],
            current_index: 0,
            answers: serde_json::Map::new(),
        },
    );

    match route_acp_interaction_response(&mut pending, "req-1_0", "A") {
        AcpInteractionRoute::Elicit {
            rpc_id,
            action,
            content,
        } => {
            assert_eq!(rpc_id, json!(42));
            assert_eq!(action, ElicitAction::Accept);
            assert_eq!(content, json!({ "f0": "A" }));
        }
        _ => panic!("expected Elicit route"),
    }
}

#[test]
fn routes_interaction_answer_to_no_channel_when_no_pending_elicitation() {
    // No pending elicitations at all → opencode-style agent with no mid-turn
    // business channel. The answer must be delivered as a follow-up message.
    let mut pending: HashMap<String, PendingElicitation> = HashMap::new();
    assert!(matches!(
        route_acp_interaction_response(&mut pending, "missing_0", "A"),
        AcpInteractionRoute::NoChannel
    ));
}

#[test]
fn interaction_routing_never_consults_the_permission_table() {
    // R3 分表: a pending request_permission for the SAME request id must NOT
    // be matched by the interaction router. The router only takes the
    // elicitations table (proven by its signature), so even an approval
    // sharing the id resolves to NoChannel rather than consuming the
    // permission. This guards against business/permission cross-consumption.
    let mut pending_elicitations: HashMap<String, PendingElicitation> = HashMap::new();
    let mut pending_permissions: HashMap<String, PendingPermission> = HashMap::new();
    pending_permissions.insert(
        "shared-id".to_string(),
        PendingPermission {
            rpc_id: json!(7),
            allow_option_id: Some("allow".to_string()),
            reject_option_id: Some("reject".to_string()),
        },
    );

    // The interaction router cannot see pending_permissions; the approval
    // remains untouched.
    assert!(matches!(
        route_acp_interaction_response(&mut pending_elicitations, "shared-id_0", "A"),
        AcpInteractionRoute::NoChannel
    ));
    assert!(pending_permissions.contains_key("shared-id"));
}

#[test]
fn elicit_result_payload_shapes_three_state_protocol_response() {
    let content = json!({ "f0": "B" });
    assert_eq!(
        elicit_result_payload(ElicitAction::Accept, content.clone()),
        json!({ "action": "accept", "content": { "f0": "B" } })
    );
    assert_eq!(
        elicit_result_payload(ElicitAction::Decline, content.clone()),
        json!({ "action": "decline" })
    );
    assert_eq!(
        elicit_result_payload(ElicitAction::Cancel, json!(null)),
        json!({ "action": "cancel" })
    );
}

// --- elicitation/create parsing (claude-agent-acp AskUserQuestion) --------

#[test]
fn parses_single_choice_elicitation() {
    // Shape produced by claude-agent-acp elicitation.ts for one question:
    // message carries the prompt; question_0 is a titled oneOf whose `const`
    // is the option label; question_0_custom is the free-text "Other" box.
    let params = json!({
        "mode": "form",
        "message": "Which approach do you prefer?",
        "requestedSchema": {
            "type": "object",
            "properties": {
                "question_0": {
                    "type": "string",
                    "oneOf": [
                        { "const": "Refactor", "title": "Refactor — rewrite in place" },
                        { "const": "Rewrite", "title": "Rewrite" }
                    ]
                },
                "question_0_custom": {
                    "type": "string",
                    "title": "Other",
                    "description": "Type your own answer."
                }
            }
        }
    });
    let elic = parse_acp_elicitation(&params, &None).expect("single-choice form is parseable");
    assert_eq!(elic.questions.len(), 1);
    let q = &elic.questions[0];
    assert_eq!(q.prompt, "Which approach do you prefer?");
    assert_eq!(q.field_name, "question_0");
    assert_eq!(q.options.len(), 2);
    // const == label == option_id: the frontend submits the label and we
    // write it back as content[content_field] for the enum match.
    assert_eq!(q.options[0].option_id, "Refactor");
    assert_eq!(q.options[0].label, "Refactor");
    // Description folds out of the flattened "label — description" title.
    assert_eq!(
        q.options[0].description.as_deref(),
        Some("rewrite in place")
    );
    assert_eq!(q.options[1].description, None);
}

#[test]
fn parses_multi_question_elicitation_with_real_prompts() {
    // AskUserQuestion with multiple questions: each question_<n> field
    // has a `description` containing the actual question text. The generic
    // `message` is "Please answer the following questions." and should
    // NOT be used as the prompt.
    let params = json!({
        "mode": "form",
        "message": "Please answer the following questions.",
        "requestedSchema": {
            "type": "object",
            "properties": {
                "question_1": {
                    "type": "string",
                    "description": "What deployment target?",
                    "oneOf": [
                        { "const": "K8s", "title": "Kubernetes" },
                        { "const": "VM", "title": "Virtual Machine" }
                    ]
                },
                "question_2": {
                    "type": "string",
                    "description": "What scaling strategy?",
                    "oneOf": [
                        { "const": "Auto", "title": "Auto-scaling" },
                        { "const": "Manual", "title": "Manual" }
                    ]
                }
            }
        }
    });
    let elic = parse_acp_elicitation(&params, &None).expect("multi-question form is parseable");
    assert_eq!(elic.questions.len(), 2);
    assert_eq!(elic.questions[0].prompt, "What deployment target?");
    assert_eq!(elic.questions[0].field_name, "question_1");
    assert_eq!(elic.questions[0].options.len(), 2);
    assert_eq!(elic.questions[0].options[0].option_id, "K8s");
    assert_eq!(elic.questions[1].prompt, "What scaling strategy?");
    assert_eq!(elic.questions[1].field_name, "question_2");
}

#[test]
fn parses_multi_question_elicitation_with_stored_prompts() {
    let params = json!({
        "mode": "form",
        "message": "Please answer the following questions.",
        "requestedSchema": {
            "type": "object",
            "properties": {
                "question_1": {
                    "type": "string",
                    "title": "问题1",
                    "oneOf": [{ "const": "A" }]
                },
                "question_2": {
                    "type": "string",
                    "title": "问题2",
                    "oneOf": [{ "const": "B" }]
                }
            }
        }
    });
    let stored_prompts = Some(vec![
        "你系统部署的方式是什么".to_string(),
        "你要部署到 K8s 的工作负载是什么类型？".to_string(),
    ]);
    let elic =
        parse_acp_elicitation(&params, &stored_prompts).expect("multi-question form is parseable");
    assert_eq!(elic.questions.len(), 2);
    assert_eq!(elic.questions[0].prompt, "你系统部署的方式是什么");
    assert_eq!(
        elic.questions[1].prompt,
        "你要部署到 K8s 的工作负载是什么类型？"
    );
}

#[test]
fn parses_multi_select_anyof_enum() {
    let params = json!({
        "mode": "form",
        "message": "Pick all that apply",
        "requestedSchema": {
            "type": "object",
            "properties": {
                "question_0": {
                    "type": "array",
                    "items": {
                        "anyOf": [
                            { "const": "A", "title": "A" },
                            { "const": "B", "title": "B" }
                        ]
                    }
                }
            }
        }
    });
    let elic = parse_acp_elicitation(&params, &None).expect("array/anyOf is parseable");
    assert_eq!(elic.questions.len(), 1);
    let q = &elic.questions[0];
    assert_eq!(q.options.len(), 2);
    assert_eq!(
        q.options.iter().map(|o| &o.label).collect::<Vec<_>>(),
        ["A", "B"]
    );
}

#[test]
fn url_mode_elicitation_is_not_renderable() {
    let params = json!({ "mode": "url", "url": "https://example/auth", "message": "Sign in" });
    assert!(parse_acp_elicitation(&params, &None).is_none());
}

#[test]
fn elicitation_without_enum_is_not_renderable() {
    // Arbitrary MCP form schema (no oneOf/anyOf) cannot become A/B/C options.
    let params = json!({
        "mode": "form",
        "message": "Name?",
        "requestedSchema": {
            "type": "object",
            "properties": { "question_0": { "type": "string", "title": "Name" } }
        }
    });
    assert!(parse_acp_elicitation(&params, &None).is_none());
}

#[test]
fn elicitation_prefers_structured_description_over_flattened_title() {
    let params = json!({
        "mode": "form",
        "message": "q",
        "requestedSchema": {
            "type": "object",
            "properties": {
                "question_0": {
                    "type": "string",
                    "oneOf": [{
                        "const": "A",
                        "title": "A — flattened desc",
                        "_meta": { "_claude/askUserQuestionOption": { "description": "structured desc", "preview": "p" } }
                    }]
                }
            }
        }
    });
    let elic = parse_acp_elicitation(&params, &None).unwrap();
    assert_eq!(elic.questions.len(), 1);
    assert_eq!(
        elic.questions[0].options[0].description.as_deref(),
        Some("structured desc")
    );
}

#[test]
fn question_field_discriminator_skips_custom_companion() {
    assert!(is_question_field("question_0"));
    assert!(is_question_field("question_12"));
    assert!(!is_question_field("question_0_custom"));
    assert!(!is_question_field("question_"));
    assert!(!is_question_field("question_abc"));
    assert!(!is_question_field("other"));
}

#[test]
fn server_request_with_colliding_id_is_not_a_prompt_response() {
    // Regression: a server-initiated REQUEST (e.g. elicitation/create) whose
    // `id` happens to equal the client's current prompt_id must NOT be
    // misrouted as a prompt response. JSON-RPC responses have `result` or
    // `error` and NO `method`; requests have a `method` field.
    let prompt_id: i64 = 3;

    // A legitimate prompt response (no method, has result) → should match.
    let response =
        json!({ "jsonrpc": "2.0", "id": prompt_id, "result": { "stopReason": "end_turn" } });
    let is_response = response.get("method").is_none();
    assert!(
        is_response,
        "prompt response must be classified as response"
    );

    // An elicitation/create request with the SAME id → must NOT match.
    let elicitation = json!({
        "jsonrpc": "2.0",
        "id": prompt_id,
        "method": "elicitation/create",
        "params": {
            "mode": "form",
            "message": "Pick one",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "question_0": {
                        "type": "string",
                        "oneOf": [
                            { "const": "A", "title": "A" },
                            { "const": "B", "title": "B" }
                        ]
                    }
                }
            }
        }
    });
    let is_response = elicitation.get("method").is_none();
    assert!(
        !is_response,
        "elicitation/create request must NOT be classified as response"
    );

    // Verify the elicitation is still parseable even when its id collides.
    let params = elicitation.get("params").unwrap();
    let elic = parse_acp_elicitation(params, &None).expect("elicitation should be parseable");
    assert_eq!(elic.questions.len(), 1);
    assert_eq!(elic.questions[0].options.len(), 2);
}

#[test]
fn parse_then_route_yields_enum_matching_content() {
    // End-to-end shape: an elicitation is parsed, registered, and the user's
    // submitted label is routed back as content[question_0] — exactly the
    // shape claude-agent-acp's applyAskElicitationResponse matches against
    // the oneOf const (= the option label).
    let params = json!({
        "mode": "form",
        "message": "Choose",
        "requestedSchema": {
            "type": "object",
            "properties": {
                "question_0": {
                    "type": "string",
                    "oneOf": [
                        { "const": "A", "title": "A" },
                        { "const": "B", "title": "B" }
                    ]
                }
            }
        }
    });
    let elic = parse_acp_elicitation(&params, &None).unwrap();

    let mut pending: HashMap<String, PendingElicitation> = HashMap::new();
    pending.insert(
        "req_1".to_string(),
        PendingElicitation {
            rpc_id: json!(42),
            questions: elic.questions.clone(),
            current_index: 0,
            answers: serde_json::Map::new(),
        },
    );

    match route_acp_interaction_response(&mut pending, "req_1_0", "B") {
        AcpInteractionRoute::Elicit {
            rpc_id,
            action,
            content,
        } => {
            assert_eq!(rpc_id, json!(42));
            assert_eq!(action, ElicitAction::Accept);
            assert_eq!(content, json!({ "question_0": "B" }));
            assert_eq!(
                elicit_result_payload(action, content),
                json!({ "action": "accept", "content": { "question_0": "B" } })
            );
        }
        _ => panic!("expected Elicit route"),
    }
}

// 拆分后补充：兄弟模块中被测项（原同模块可见）
use super::elicitation::{is_question_field, parse_acp_elicitation, AcpQuestion};
use super::interaction::{
    elicit_result_payload, AcpInteractionRoute, ElicitAction, PendingElicitation, PendingPermission,
};
use super::normalize::acp_unexpected_eof_error;
use super::protocol::handle_prompt_response;

// ── v0.10.0 公司实测反馈轮（第 9 条推进报错 / 流式用户消息消失（原「需求4」））─────────────────

/// v0.10.0 公司实测反馈第 9 条（CU-F4）：真的把连接循环跑起来——
/// - 回合还在跑时收到关停请求：必须补一个「已中止」的回合结束。不补，等「回合结束」的
///   地方（界面直播流、指挥台的回合账）永远等不到，指挥台会一直以为这一步还在跑；
/// - 回合已经正常结束（空闲）再关停：不补，不凭空造出第二次回合结束。
/// 顺带验流式消息消失（原「需求4」，CU-G7）：首条用户消息交给引擎时通知了界面，文本是不带注入块的用户原文。
#[tokio::test]
async fn connection_exit_settles_an_unfinished_turn_only() {
    static NOOP: fn(&str) = |_| {};

    for turn_finished_first in [false, true] {
        // 假智能体：只借它一根可写的 stdin，不应答；应答行由测试预先放进 stdout 通道。
        #[cfg(target_os = "windows")]
        let mut command = {
            let mut c = tokio::process::Command::new("cmd");
            c.args(["/C", "ping -n 30 127.0.0.1 >nul"]);
            c
        };
        #[cfg(not(target_os = "windows"))]
        let mut command = {
            let mut c = tokio::process::Command::new("sh");
            c.args(["-c", "sleep 30"]);
            c
        };
        command
            .stdin(std::process::Stdio::piped())
            .kill_on_drop(true);
        let mut child = command.spawn().expect("spawn fake agent");
        let stdin = child.stdin.take().expect("piped stdin");

        let (event_tx, mut event_rx) = tokio::sync::mpsc::unbounded_channel::<NormalizedEvent>();
        let emit: AcpEventEmit = Arc::new(move |events: &[NormalizedEvent], _session_id: &str| {
            for event in events {
                let _ = event_tx.send(event.clone());
            }
        });
        // 握手两步的应答；首条 prompt（id=2）的应答只在「回合先结束」那一种情形里给。
        let (line_tx, stdout_rx) = tokio::sync::mpsc::channel::<String>(16);
        line_tx
            .try_send(
                json!({ "jsonrpc": "2.0", "id": 0, "result": { "protocolVersion": 1, "agentCapabilities": {} } })
                    .to_string(),
            )
            .unwrap();
        line_tx
            .try_send(
                json!({ "jsonrpc": "2.0", "id": 1, "result": { "sessionId": "ses_1", "configOptions": {} } })
                    .to_string(),
            )
            .unwrap();
        if turn_finished_first {
            line_tx
                .try_send(
                    json!({ "jsonrpc": "2.0", "id": 2, "result": { "stopReason": "end_turn" } })
                        .to_string(),
                )
                .unwrap();
        }
        let (cmd_tx, cmd_rx) = tokio::sync::mpsc::channel(8);
        let turn_active = Arc::new(AtomicBool::new(true));
        let acp_session_id = Arc::new(std::sync::Mutex::new(None));
        let mut handle = tokio::spawn(acp_connection_loop(
            emit,
            "pending-test".to_string(),
            Arc::new(TokioMutex::new(stdin)),
            acp_session_id,
            stdout_rx,
            "D:/p".to_string(),
            None,
            Arc::new(TokioMutex::new(String::new())),
            cmd_rx,
            "把登录页的按钮改成蓝色".to_string(),
            Default::default(),
            turn_active,
            &NOOP,
        ));

        // 收事件，直到满足条件；把路上收到的一并带回。连接循环中途就退出（出错）时
        // 立刻带着它的结果失败，不干等超时。
        async fn collect_until(
            rx: &mut tokio::sync::mpsc::UnboundedReceiver<NormalizedEvent>,
            handle: &mut tokio::task::JoinHandle<Result<(), String>>,
            done: impl Fn(&NormalizedEvent) -> bool,
        ) -> Vec<NormalizedEvent> {
            let mut out = Vec::new();
            let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
            loop {
                let event = tokio::select! {
                    event = rx.recv() => match event {
                        Some(event) => event,
                        None => panic!("事件通道提前关闭（已收到 {} 个事件：{:?}）", out.len(), out),
                    },
                    result = &mut *handle => {
                        panic!("连接循环提前结束：{result:?}（已收到 {} 个事件：{:?}）", out.len(), out)
                    }
                    _ = tokio::time::sleep_until(deadline) => {
                        panic!("等事件超时（已收到 {} 个事件：{:?}）", out.len(), out)
                    }
                };
                let hit = done(&event);
                out.push(event);
                if hit {
                    return out;
                }
            }
        }

        let mut events = collect_until(&mut event_rx, &mut handle, |event| {
            matches!(event, NormalizedEvent::SessionResolved { .. })
        })
        .await;
        if turn_finished_first {
            // 等这一轮正常结束，再关停。
            events.extend(
                collect_until(&mut event_rx, &mut handle, |event| {
                    matches!(event, NormalizedEvent::TurnComplete { .. })
                })
                .await,
            );
        }
        cmd_tx.send(AcpCommand::Shutdown).await.unwrap();
        let result = tokio::time::timeout(Duration::from_secs(10), handle)
            .await
            .expect("连接循环没有退出")
            .expect("连接循环任务异常结束");
        assert!(result.is_ok(), "关停不是出错退出：{result:?}");
        while let Ok(event) = event_rx.try_recv() {
            events.push(event);
        }
        drop(line_tx);
        let _ = child.kill().await;

        let completes: Vec<TurnEndReason> = events
            .iter()
            .filter_map(|event| match event {
                NormalizedEvent::TurnComplete { reason, .. } => Some(reason.clone()),
                _ => None,
            })
            .collect();
        if turn_finished_first {
            assert_eq!(
                completes,
                vec![TurnEndReason::Complete],
                "空闲后关停：不补第二次回合结束"
            );
        } else {
            assert_eq!(
                completes,
                vec![TurnEndReason::Aborted],
                "回合还在跑就关停：补一个已中止的回合结束"
            );
        }
        assert!(
            events.iter().any(|event| matches!(
                event,
                NormalizedEvent::UserMessage { content } if content == "把登录页的按钮改成蓝色"
            )),
            "首条用户消息交给引擎时通知了界面"
        );
    }
}

/// CU-F3 / CU-F4 的判定本体：回合未结束才补终结，空闲不补。
#[test]
fn settle_on_connection_exit_only_when_turn_unfinished() {
    let settled = settle_on_connection_exit(true).expect("回合未结束要补终结");
    assert_eq!(
        settled,
        NormalizedEvent::TurnComplete {
            reason: TurnEndReason::Aborted,
            usage: None,
        }
    );
    assert!(
        settle_on_connection_exit(false).is_none(),
        "空闲会话不凭空造回合"
    );
}

/// 流式消息消失（原「需求4」，CU-G7）：用户消息事件的文本是剥掉注入块之后的那一段，与回放读出来的一致；
/// 整条都是注入块（用户什么都没写）时没有事件。
#[test]
fn user_message_event_carries_the_visible_text_only() {
    let event = NormalizedEvent::user_message(
        "帮我看下这个报错\n\n<JISHU-MEMORY-GUIDE>\n全局记忆：……\n</JISHU-MEMORY-GUIDE>",
    )
    .expect("有用户原文");
    assert_eq!(event.event_type(), "user_message");
    match event {
        NormalizedEvent::UserMessage { content } => {
            assert_eq!(content, "帮我看下这个报错");
        }
        other => panic!("unexpected {other:?}"),
    }
    assert!(
        NormalizedEvent::user_message("   \n\t ").is_none(),
        "没有用户原文就没有事件"
    );
}
