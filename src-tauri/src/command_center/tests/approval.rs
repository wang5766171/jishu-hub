//! 场景：三档审批路由——事件门摘下执行者请求、全托管自动答复、智能审核由
//! 分派者裁决、人工审核转述给用户再转达，以及失败重试与改档。

use super::support::*;
use crate::command_center::approval::{auto_decision, resolve_action, ResolveAction};
use crate::command_center::interactions::InteractionDirection;
use crate::command_center::launcher::{InteractionValue, RequestMeta};
use crate::command_center::model::*;

const AUTO_TEXT: &str = "（全托管）请按你的建议自行决定并继续推进";
const DENY_TEXT: &str = "用户不同意这项请求，请不要执行，并说明你的替代做法。";

#[tokio::test]
async fn events_of_unknown_sessions_pass_through_untouched() {
    let h = Harness::new();
    let events = vec![
        text_event("你好"),
        approval_event("r1"),
        interaction_event("r2", &[("a", "甲")]),
        TapEvent::Thinking,
        complete_event(),
    ];
    let passed = h.push("someone-else", events.clone());
    assert_eq!(passed, events);
    assert!(!h.svc.is_tracked("someone-else"));
    assert!(h.push("", vec![approval_event("r3")]).len() == 1);
    h.tick().await;
    assert!(h.store.list_open_requests(None).unwrap().is_empty());
    assert!(h.launcher.calls().is_empty());
}

#[tokio::test]
async fn full_auto_approves_tool_requests_and_hides_the_card() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    let passed = h.push(&key, vec![text_event("要跑测试"), approval_event("req-1")]);
    assert_eq!(passed.len(), 1, "审批请求被摘下，不进会话页的审批卡");
    assert!(matches!(passed[0], TapEvent::Text { .. }));
    // 入库之前，执行者的请求还什么都没发生。
    assert!(h.launcher.approvals().is_empty());

    h.tick().await;
    assert_eq!(
        h.launcher.approvals(),
        vec![(key.clone(), "req-1".to_string(), true)]
    );
    assert_eq!(h.dispatcher_calls(), 1, "全托管不劳烦分派者");
    assert!(h.has_event("执行者请求确认一项操作：bash"));
    assert!(h.has_event("已按全托管自动处理：允许"));
    let rec = h.request(0);
    assert_eq!(rec.state, "resolved");
    assert_eq!(rec.tier, Tier::FullAuto);
    assert_eq!(rec.kind, "approval");
    assert_eq!(rec.session_key, key);
    assert_eq!(rec.dispatcher_suggestion.as_deref(), Some("approve"));
    assert_eq!(rec.final_answer.as_deref(), Some("允许"));
    // 落库的是给界面的规范形状，不是运行时的原始内容。
    assert_eq!(
        rec.payload,
        serde_json::json!({"tool": "bash", "summary": "运行测试", "approval_kind": "command"})
    );
    assert!(rec.resolved_at.is_some());
    assert!(h.svc.get_task(&task.id).unwrap().open_requests.is_empty());
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Running);
    assert_eq!(h.step(&task.id, "干活").attention, Attention::None);
}

#[tokio::test]
async fn full_auto_answers_questions_with_the_recommended_option() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    h.push(
        &key,
        vec![interaction_event(
            "q-recommended",
            &[("a", "方案甲"), ("b", "方案乙 (recommended)")],
        )],
    );
    h.push(
        &key,
        vec![interaction_event(
            "q-first",
            &[("a", "方案甲"), ("b", "方案乙")],
        )],
    );
    h.push(&key, vec![interaction_event("q-free", &[])]);
    h.tick().await;
    let mut answered = h.launcher.interactions();
    answered.sort_by(|a, b| a.1.cmp(&b.1));
    assert_eq!(
        answered,
        vec![
            (
                key.clone(),
                "q-first".to_string(),
                InteractionValue::Option("a".into())
            ),
            (
                key.clone(),
                "q-free".to_string(),
                InteractionValue::Text(AUTO_TEXT.to_string())
            ),
            (
                key,
                "q-recommended".to_string(),
                InteractionValue::Option("b".into())
            ),
        ]
    );
    assert!(h.has_event("已按全托管自动处理：选择「方案乙 (recommended)」"));
    assert!(h.has_event("已按全托管自动处理：选择「方案甲」"));
    assert!(h.has_event(&format!("已按全托管自动处理：自由答复：{AUTO_TEXT}")));
    assert!(h.has_event("执行者提出询问：用哪个方案？"));
    assert_eq!(h.svc.get_task(&task.id).unwrap().open_requests.len(), 0);
    assert_eq!(h.dispatcher_calls(), 1);
}

#[tokio::test]
async fn smart_review_lets_the_dispatcher_decide() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::SmartReview).await;
    h.push(&key, vec![approval_event("req-1")]);
    h.tick_now().await;
    h.await_dispatcher(2).await;
    let prompt = h.dispatcher_prompts()[1].clone();
    assert!(prompt.contains("需要你决定怎么处理"));
    assert!(prompt.contains("工具：bash"));
    assert!(prompt.contains("cargo test"), "请求参数带给分派者");
    assert!(prompt.contains("风险可控就同意"));

    // 分派者裁决之前：请求挂着，执行者在等。
    let open = h.store.list_open_requests(Some(&task.id)).unwrap();
    assert_eq!(open.len(), 1);
    assert_eq!(open[0].state, "held");
    assert_eq!(open[0].tier, Tier::SmartReview, "档位记在请求上");
    assert_eq!(open[0].request_key, "req-1");
    assert!(h.launcher.approvals().is_empty());
    assert_eq!(
        h.svc.get_task(&task.id).unwrap().open_requests.len(),
        1,
        "处理面板能看到挂着的请求"
    );

    h.dispatcher_reply(2, r#"{"decision": "deny", "reply": "风险太大"}"#)
        .await;
    assert_eq!(
        h.launcher.approvals(),
        vec![(key, "req-1".to_string(), false)]
    );
    let rec = h.request(0);
    assert_eq!(rec.state, "resolved");
    assert_eq!(rec.final_answer.as_deref(), Some("拒绝"));
    assert_eq!(rec.dispatcher_suggestion.as_deref(), Some("deny"));
    assert!(h.has_event("分派者已审核执行者的请求：拒绝（分派者说明：风险太大）"));
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Running);
    assert_eq!(h.task(&task.id).status, TaskStatus::Active);
    assert_eq!(
        kinds(&h.svc.dispatcher_transcript(&task.id).unwrap()),
        vec!["dispatch", "decide"]
    );
}

fn kinds(turns: &[DispatcherTurn]) -> Vec<&str> {
    turns.iter().map(|t| t.kind.as_str()).collect()
}

#[tokio::test]
async fn smart_review_maps_every_decision_form() {
    // 选某选项。
    let h = Harness::new();
    let (_, _, key) = h.start_single(Tier::SmartReview).await;
    h.push(
        &key,
        vec![interaction_event(
            "q-opt",
            &[("a", "方案甲"), ("b", "方案乙")],
        )],
    );
    h.tick_now().await;
    h.await_dispatcher(2).await;
    h.dispatcher_reply(2, r#"{"decision": "option:b", "reply": "乙更稳"}"#)
        .await;
    assert_eq!(
        h.launcher.interactions(),
        vec![(
            key,
            "q-opt".to_string(),
            InteractionValue::Option("b".into())
        )]
    );
    assert!(h.has_event("分派者已审核执行者的请求：选择「方案乙」（分派者说明：乙更稳）"));

    // 自由回答。
    let h = Harness::new();
    let (_, _, key) = h.start_single(Tier::SmartReview).await;
    h.push(&key, vec![interaction_event("q-text", &[("a", "甲")])]);
    h.tick_now().await;
    h.await_dispatcher(2).await;
    h.dispatcher_reply(2, r#"{"decision": "text: 先写测试再动手"}"#)
        .await;
    assert_eq!(
        h.launcher.interactions(),
        vec![(
            key,
            "q-text".to_string(),
            InteractionValue::Text("先写测试再动手".into())
        )]
    );

    // 对工具审批给了自由文字：没法「有条件同意」，于是拒绝并把话补进会话。
    let h = Harness::new();
    let (task, step, key) = h.start_single(Tier::SmartReview).await;
    h.push(&key, vec![approval_event("req-note")]);
    h.tick_now().await;
    h.await_dispatcher(2).await;
    h.dispatcher_reply(2, r#"{"decision": "text: 先备份再删"}"#)
        .await;
    assert_eq!(
        h.launcher.approvals(),
        vec![(key.clone(), "req-note".to_string(), false)]
    );
    assert_eq!(h.launcher.steers(), vec![(key, "先备份再删".to_string())]);
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Running);
    let _ = step;
}

#[tokio::test]
async fn manual_review_escalates_then_the_user_answer_goes_straight_through() {
    let h = Harness::new();
    let (task, step, key) = h.start_single(Tier::ManualReview).await;
    h.push(
        &key,
        vec![interaction_event(
            "q-1",
            &[("a", "方案甲"), ("b", "方案乙")],
        )],
    );
    h.tick_now().await;
    h.await_dispatcher(2).await;
    // v0.10.3 需求2 后半：考卷让主智能体用提问工具出卡（带建议），拿到答复回决定。
    let prompt = h.dispatcher_prompts()[1].clone();
    assert!(prompt.contains("提问工具"), "考卷教它用提问工具：{prompt}");
    assert!(prompt.contains("decision"), "回决定格式：{prompt}");
    // 出卡等你的时候（回答还没来）请求已经标「已转给你」：角标与停下说明已在。
    assert_eq!(h.request(0).state, "escalated");
    assert_eq!(h.step(&task.id, "干活").attention, Attention::ManualReview);
    assert_eq!(h.task(&task.id).status, TaskStatus::Attention);
    assert!(h.has_event("执行者有询问，需要你答复"));
    // 主智能体出卡、用户选了方案乙：决定直接记、转达执行者。
    h.dispatcher_reply(2, r#"{"decision": "option:b"}"#).await;
    h.settle().await;

    let open = h.store.list_open_requests(Some(&task.id)).unwrap();
    assert!(
        open.is_empty(),
        "已到终态，不再挂在「需要你处理」里：{:?}",
        open
    );
    let rec = h.request(0);
    assert_eq!(rec.state, "resolved");
    assert_eq!(rec.dispatcher_suggestion.as_deref(), Some("option:b"));
    assert_eq!(rec.final_answer.as_deref(), Some("选择「方案乙」"));
    assert_eq!(rec.tier, Tier::ManualReview);
    assert_eq!(
        h.launcher.interactions(),
        vec![(key, "q-1".to_string(), InteractionValue::Option("b".into()))]
    );
    assert!(h.has_event("你已答复执行者的请求：选择「方案乙」，正在转达"));
    assert!(h.has_event("已把答复转达执行者"));
    let after = h.step(&task.id, "干活");
    assert_eq!(after.attention, Attention::None, "答复后摘掉「需你答复」");
    assert_eq!(h.task(&task.id).status, TaskStatus::Active);
    assert_eq!(
        kinds(&h.svc.dispatcher_transcript(&task.id).unwrap()),
        vec!["dispatch", "relay"]
    );
    // 转达卡在往来记录里（后半：主会话与看板读同一份）。
    let relayed = h
        .store
        .list_interactions(&task.id)
        .unwrap()
        .into_iter()
        .find(|row| row.detail == "relay")
        .expect("转达卡要落库");
    assert_eq!(relayed.direction, InteractionDirection::ToExecutor);
    assert_eq!(relayed.content, "选择「方案乙」");
    let _ = step;

    // 已经答复过的不能再答。
    let id = rec.id;
    let err = h
        .svc
        .answer_request(&id, AnswerValue::Deny)
        .await
        .unwrap_err();
    assert_eq!(err, "这个请求已经答复过了");
    assert!(h
        .svc
        .answer_request("no-such-request", AnswerValue::Deny)
        .await
        .is_err());
}

#[tokio::test]
async fn manual_review_relays_free_text_through_the_dispatcher() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::ManualReview).await;
    h.push(&key, vec![interaction_event("q-1", &[("a", "方案甲")])]);
    h.tick_now().await;
    h.dispatcher_key(2).await;
    h.dispatcher_reply(
        2,
        r#"{"summary": "用哪个方案", "suggestion": "option:a", "reason": ""}"#,
    )
    .await;

    let id = h.request(0).id;
    let dispatcher_calls = h.dispatcher_calls();
    h.svc
        .answer_request(&id, AnswerValue::Text("用方案乙，但先备份".into()))
        .await
        .unwrap();
    h.await_dispatcher(dispatcher_calls + 1).await;
    let relay_prompt = h.dispatcher_prompts()[dispatcher_calls].clone();
    assert!(
        relay_prompt.contains("用方案乙，但先备份"),
        "用户的原话带给分派者"
    );
    assert!(relay_prompt.contains("转达给执行者"));
    assert!(h.launcher.interactions().is_empty(), "等分派者转述");
    assert_eq!(h.store.get_request(&id).unwrap().state, "answered");

    h.dispatcher_reply(
        dispatcher_calls + 1,
        r#"{"reply": "用方案乙，动手前先做备份"}"#,
    )
    .await;
    assert_eq!(
        h.launcher.interactions(),
        vec![(
            key,
            "q-1".to_string(),
            InteractionValue::Text("用方案乙，动手前先做备份".into())
        )]
    );
    let rec = h.store.get_request(&id).unwrap();
    assert_eq!(rec.state, "resolved");
    assert_eq!(
        rec.final_answer.as_deref(),
        Some("自由答复：用方案乙，但先备份")
    );
    assert_eq!(h.task(&task.id).status, TaskStatus::Active);
}

#[tokio::test]
async fn manual_review_free_text_falls_back_to_the_users_words() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::ManualReview).await;
    h.push(&key, vec![interaction_event("q-1", &[])]);
    h.tick_now().await;
    h.dispatcher_key(2).await;
    h.dispatcher_reply(2, r#"{"summary": "s", "suggestion": "approve"}"#)
        .await;
    let id = h.request(0).id;
    let dispatcher_calls = h.dispatcher_calls();
    h.svc
        .answer_request(&id, AnswerValue::Text("就按你说的办".into()))
        .await
        .unwrap();
    // 分派者转述失败：不让用户的决定卡在分派者身上。
    h.dispatcher_end(dispatcher_calls + 1, "", TurnEnd::Error)
        .await;
    assert_eq!(
        h.launcher.interactions(),
        vec![(
            key,
            "q-1".to_string(),
            InteractionValue::Text("就按你说的办".into())
        )]
    );
    assert!(h.has_event("分派者没能把你的答复转述出来，已直接把你的原话转达执行者"));
    assert_eq!(h.store.get_request(&id).unwrap().state, "resolved");
    assert_eq!(h.task(&task.id).status, TaskStatus::Active);
}

#[tokio::test]
async fn manual_review_text_on_an_approval_denies_and_explains() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::ManualReview).await;
    h.push(&key, vec![approval_event("req-1")]);
    h.tick_now().await;
    h.dispatcher_key(2).await;
    h.dispatcher_reply(
        2,
        r#"{"summary": "执行者想删掉旧表", "suggestion": "deny", "reason": "数据不可再生"}"#,
    )
    .await;
    let id = h.request(0).id;
    let dispatcher_calls = h.dispatcher_calls();
    h.svc
        .answer_request(&id, AnswerValue::Text("可以，但先备份".into()))
        .await
        .unwrap();
    h.await_dispatcher(dispatcher_calls + 1).await;
    h.dispatcher_reply(dispatcher_calls + 1, r#"{"reply": "可以删，先做备份"}"#)
        .await;
    // 审批没法附带条件：不批准，然后把分派者转述的话补进执行者会话。
    assert_eq!(
        h.launcher.approvals(),
        vec![(key.clone(), "req-1".to_string(), false)]
    );
    assert_eq!(
        h.launcher.steers(),
        vec![(key, "可以删，先做备份".to_string())]
    );
    assert_eq!(h.store.get_request(&id).unwrap().state, "resolved");
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Running);
}

#[tokio::test]
async fn dispatcher_failure_is_retried_on_later_ticks_then_needs_a_human() {
    let h = Harness::new();
    let (task, step, key) = h.start_single(Tier::SmartReview).await;
    h.push(&key, vec![approval_event("req-1")]);
    for attempt in 1..=3 {
        h.tick_now().await;
        h.await_dispatcher(attempt + 1).await;
        h.dispatcher_end(attempt + 1, "", TurnEnd::Error).await;
        if attempt < 3 {
            assert_eq!(h.request(0).state, "held", "没到上限：等下一次巡检再试");
            assert!(h.has_event(&format!(
                "分派者暂时没能处理执行者的请求（第 {attempt}/3 次）：分派者这一轮没有正常结束（出错），稍后会再试"
            )));
        }
    }
    let failed = h.request(0);
    assert_eq!(failed.state, "failed");
    assert!(h.has_event("分派者连续 3 次都没能处理执行者的请求，需要你直接答复"));
    assert_eq!(h.step(&task.id, "干活").attention, Attention::ManualReview);
    assert_eq!(h.task(&task.id).status, TaskStatus::Attention);
    assert!(h.launcher.approvals().is_empty());
    // 处理失败的请求仍要回到界面：那里显示答复控件。
    let shown = h.svc.get_task(&task.id).unwrap().open_requests;
    assert_eq!(shown.len(), 1);
    assert_eq!(shown[0].id, failed.id);
    assert_eq!(shown[0].state, "failed");
    assert_eq!(shown[0].dispatcher_suggestion, failed.dispatcher_summary);
    let calls = h.dispatcher_calls();
    h.tick().await;
    assert_eq!(h.dispatcher_calls(), calls, "到上限后不再找分派者");

    // 用户直接答复。
    h.svc
        .answer_request(&failed.id, AnswerValue::Approve)
        .await
        .unwrap();
    h.settle().await;
    assert_eq!(
        h.launcher.approvals(),
        vec![(key, "req-1".to_string(), true)]
    );
    assert_eq!(h.store.get_request(&failed.id).unwrap().state, "resolved");
    assert!(
        h.svc.get_task(&task.id).unwrap().open_requests.is_empty(),
        "答复完就不再显示"
    );
    assert_eq!(h.step(&task.id, "干活").attention, Attention::None);
    assert_eq!(
        h.dispatcher_calls(),
        calls,
        "智能审核下用户直接答复不经分派者"
    );
    let _ = step;
}

#[tokio::test]
async fn unparseable_dispatcher_decisions_also_count_as_failed_attempts() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::SmartReview).await;
    h.push(&key, vec![approval_event("req-1")]);
    h.tick_now().await;
    h.dispatcher_key(2).await;
    h.dispatcher_reply(2, "我觉得可以").await;
    assert_eq!(h.request(0).state, "held");
    assert!(h.has_event("第 1/3 次）：分派者的裁决无法识别"));
    // 下一次巡检再问一遍；这次分派者给了能用的裁决。
    h.tick_now().await;
    h.await_dispatcher(3).await;
    h.dispatcher_reply(3, r#"{"decision": "approve"}"#).await;
    assert_eq!(
        h.launcher.approvals(),
        vec![(key, "req-1".to_string(), true)]
    );
    assert_eq!(h.task(&task.id).status, TaskStatus::Active);
}

#[tokio::test]
async fn resolve_failure_is_retried_next_tick() {
    let h = Harness::new();
    h.launcher.fail_resolve("会话正忙");
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    h.push(&key, vec![approval_event("req-1")]);
    h.tick().await;
    assert_eq!(h.request(0).state, "auto", "答复已定，只是没送到");
    assert!(h.has_event("答复没有送到执行者：会话正忙，稍后会再试"));
    assert_eq!(h.svc.get_task(&task.id).unwrap().open_requests.len(), 1);

    h.launcher.clear_failures();
    h.tick().await;
    assert_eq!(h.launcher.approvals().len(), 2, "下一轮巡检重试送达");
    assert_eq!(h.request(0).state, "resolved");
    assert_eq!(
        h.texts()
            .iter()
            .filter(|t| t.contains("稍后会再试"))
            .count(),
        1,
        "同一个请求的送达失败只记一次"
    );
}

#[tokio::test]
async fn resolve_gives_up_after_ten_tries_and_leaves_it_to_the_user() {
    let h = Harness::new();
    h.launcher.fail_resolve("会话已关闭");
    let (task, step, key) = h.start_single(Tier::FullAuto).await;
    h.push(&key, vec![approval_event("req-1")]);
    for _ in 0..12 {
        h.tick().await;
        if h.request(0).state == "failed" {
            break;
        }
    }
    let rec = h.request(0);
    assert_eq!(rec.state, "failed");
    assert_eq!(h.launcher.approvals().len(), 10);
    assert!(h.has_event("已停止自动重试，你可以直接答复，或推进 / 重试所在步骤"));
    assert_eq!(h.step(&task.id, "干活").attention, Attention::ManualReview);
    let calls = h.launcher.approvals().len();
    h.tick().await;
    assert_eq!(h.launcher.approvals().len(), calls, "不再自动重试");

    // 用户直接答复：这次送达成功。
    h.launcher.clear_failures();
    h.svc
        .answer_request(&rec.id, AnswerValue::Approve)
        .await
        .unwrap();
    h.settle().await;
    assert_eq!(h.store.get_request(&rec.id).unwrap().state, "resolved");
    assert_eq!(h.step(&task.id, "干活").attention, Attention::None);
    let _ = step;
}

#[tokio::test]
async fn set_tier_applies_only_to_requests_arriving_afterwards() {
    let h = Harness::new();
    let (task, step, key) = h.start_single(Tier::ManualReview).await;
    h.push(&key, vec![approval_event("req-1")]);
    h.tick_now().await;
    h.dispatcher_key(2).await;
    // 主智能体出卡、用户答了：按到达时的档位（人工审核）走完。
    h.dispatcher_reply(2, r#"{"decision": "approve"}"#).await;
    h.settle().await;
    let first = h.request(0);
    assert_eq!(first.state, "resolved");
    assert_eq!(first.tier, Tier::ManualReview, "请求记着到达时的档位");

    let changed = h.svc.set_tier(&task.id, Tier::FullAuto).unwrap();
    assert_eq!(changed.tier, Tier::FullAuto);
    assert_eq!(h.task(&task.id).tier, Tier::FullAuto);
    assert!(h.has_event("审批档已从「人工审核」改为「全托管」，对之后到达的执行者请求生效"));

    // 新请求按新档位立刻放行。
    h.push(&key, vec![approval_event("req-2")]);
    h.tick().await;
    assert_eq!(
        h.launcher.approvals(),
        vec![
            (key.clone(), "req-1".to_string(), true),
            (key, "req-2".to_string(), true)
        ]
    );
    let second = h.request(1);
    assert_eq!(second.state, "resolved");
    assert_eq!(second.tier, Tier::FullAuto);

    // 改成一样的档位：什么都不做。
    let same = h.svc.set_tier(&task.id, Tier::FullAuto).unwrap();
    assert_eq!(same.tier, Tier::FullAuto);
    assert!(h.svc.set_tier("no-such-task", Tier::FullAuto).is_err());
    let _ = step;
}

/// v0.10.3 需求2 后半：全托管下的高风险不再绕过主智能体直接等你——它出提问卡问你
/// （带建议），你的答复走同一条送达路径转达执行者。
#[tokio::test]
async fn full_auto_high_risk_goes_through_the_lead_ask() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    h.push(&key, vec![high_risk_approval_event("hr-1")]);
    h.tick_now().await;
    h.await_dispatcher(2).await;
    // 考卷是「问你」那一轮，带高风险说明；请求此刻已标「已转给你」。
    let prompt = h.dispatcher_prompts()[1].clone();
    assert!(prompt.contains("高风险"), "考卷带高风险说明：{prompt}");
    assert!(prompt.contains("提问工具"));
    let rec = h.request(0);
    assert_eq!(rec.state, "escalated");
    assert_eq!(rec.risk, "high");
    assert_eq!(rec.escalated_reason.as_deref(), Some("high_risk"));
    assert!(h.has_event("全托管下这属于高风险操作"));
    assert!(h.has_event("已交给主会话向你确认"));
    // 主智能体出卡、用户不同意：拒绝送达执行者。
    h.dispatcher_reply(2, r#"{"decision": "deny", "reply": "删目录太危险"}"#)
        .await;
    h.settle().await;
    assert_eq!(
        h.launcher.approvals(),
        vec![(key, "hr-1".to_string(), false)]
    );
    let after = h.request(0);
    assert_eq!(after.state, "resolved");
    assert_eq!(after.final_answer.as_deref(), Some("拒绝"));
    assert!(h.has_event("你已答复执行者的请求：拒绝，正在转达"));
    assert_eq!(
        kinds(&h.svc.dispatcher_transcript(&task.id).unwrap()),
        vec!["dispatch", "ask"]
    );
}

#[tokio::test]
async fn request_cards_of_dispatcher_sessions_are_not_intercepted() {
    let h = Harness::new();
    let (task, _, _) = h.start_single(Tier::FullAuto).await;
    let dispatcher_key = h.launcher.key_of_send(1).unwrap();
    let passed = h.push(
        &dispatcher_key,
        vec![approval_event("x"), interaction_event("y", &[])],
    );
    assert_eq!(passed.len(), 2);
    h.tick().await;
    assert!(h
        .store
        .list_open_requests(Some(&task.id))
        .unwrap()
        .is_empty());
    assert!(h.launcher.approvals().is_empty());
}

#[tokio::test]
async fn requests_of_a_step_that_stopped_are_not_admitted() {
    let h = Harness::new();
    let (task, step, key) = h.start_single(Tier::FullAuto).await;

    // 请求到了（这一轮的第一个动静），但还没巡检用户就打断了这一步：请求不再
    // 接管。请求已经说明回合在跑，中止立刻送到（S5），且只送一次。
    h.push(&key, vec![approval_event("req-late")]);
    h.svc.interrupt_step(&step.id).await.unwrap();
    h.tick().await;
    assert!(h
        .store
        .list_open_requests(Some(&task.id))
        .unwrap()
        .is_empty());
    assert!(h.launcher.approvals().is_empty());
    assert_eq!(h.launcher.aborts(), vec![key.clone()]);

    // 步骤停下之后会话不再归指挥台管：审批卡照常回到会话页。
    let passed = h.push(&key, vec![approval_event("req-after")]);
    assert_eq!(passed.len(), 1);
    assert_eq!(h.launcher.aborts().len(), 1, "中止只送一次");
}

#[tokio::test]
async fn interrupting_a_step_retires_its_open_request() {
    let h = Harness::new();
    let (task, step, key) = h.start_single(Tier::ManualReview).await;
    h.push(&key, vec![approval_event("req-1")]);
    h.tick_now().await;
    h.dispatcher_key(2).await;
    h.dispatcher_reply(2, r#"{"summary": "s", "suggestion": "approve"}"#)
        .await;
    assert_eq!(h.request(0).state, "escalated");

    h.svc.interrupt_step(&step.id).await.unwrap();
    let rec = h.request(0);
    assert_eq!(rec.state, "failed");
    assert_eq!(rec.final_answer.as_deref(), Some("步骤被打断了，请求作废"));
    assert_eq!(h.step(&task.id, "干活").attention, Attention::None);
    assert!(
        h.svc
            .answer_request(&rec.id, AnswerValue::Approve)
            .await
            .is_ok(),
        "作废的请求仍可由用户答复，执行者那边收到也无处可用"
    );
}

#[test]
fn auto_decision_picks_approve_recommended_or_text() {
    assert_eq!(
        auto_decision(REQUEST_KIND_APPROVAL, &RequestMeta::default()).as_str(),
        "approve"
    );
    let options = vec![
        TapOption {
            id: "a".into(),
            label: "甲".into(),
            description: None,
        },
        TapOption {
            id: "b".into(),
            label: "乙 (Recommended)".into(),
            description: None,
        },
    ];
    let meta = RequestMeta {
        options: options.clone(),
        ..Default::default()
    };
    assert_eq!(
        auto_decision(REQUEST_KIND_INTERACTION, &meta).as_str(),
        "option:b"
    );
    let plain = RequestMeta {
        options: vec![TapOption {
            id: "a".into(),
            label: "甲".into(),
            description: None,
        }],
        ..Default::default()
    };
    assert_eq!(
        auto_decision(REQUEST_KIND_INTERACTION, &plain).as_str(),
        "option:a"
    );
    assert_eq!(
        auto_decision(REQUEST_KIND_INTERACTION, &RequestMeta::default()).as_str(),
        format!("text:{AUTO_TEXT}")
    );
    assert!(options.len() == 2);
}

#[test]
fn resolve_action_maps_decisions_to_runtime_answers() {
    let none = RequestMeta::default();
    let approve = Decision::approve();
    let deny = Decision::deny();
    assert_eq!(
        resolve_action(REQUEST_KIND_APPROVAL, &none, &approve, None),
        (ResolveAction::Approval(true), None)
    );
    assert_eq!(
        resolve_action(REQUEST_KIND_APPROVAL, &none, &deny, None),
        (ResolveAction::Approval(false), None)
    );
    assert_eq!(
        resolve_action(
            REQUEST_KIND_APPROVAL,
            &none,
            &Decision::text("先备份"),
            None
        ),
        (ResolveAction::Approval(false), Some("先备份".into()))
    );
    assert_eq!(
        resolve_action(
            REQUEST_KIND_APPROVAL,
            &none,
            &Decision::text("先备份"),
            Some("分派者转述的话")
        ),
        (
            ResolveAction::Approval(false),
            Some("分派者转述的话".into())
        )
    );
    assert_eq!(
        resolve_action(REQUEST_KIND_APPROVAL, &none, &Decision::option("b"), None),
        (
            ResolveAction::Approval(false),
            Some("用户没有批准这项操作，而是选择了：b".into())
        )
    );
    assert_eq!(
        resolve_action(
            REQUEST_KIND_INTERACTION,
            &none,
            &Decision::option("b"),
            None
        ),
        (
            ResolveAction::Interaction(InteractionValue::Option("b".into())),
            None
        )
    );
    assert_eq!(
        resolve_action(
            REQUEST_KIND_INTERACTION,
            &none,
            &Decision::text("原话"),
            Some("转述")
        ),
        (
            ResolveAction::Interaction(InteractionValue::Text("转述".into())),
            None
        )
    );
    assert_eq!(
        resolve_action(
            REQUEST_KIND_INTERACTION,
            &none,
            &Decision::text("原话"),
            None
        ),
        (
            ResolveAction::Interaction(InteractionValue::Text("原话".into())),
            None
        )
    );
    let options = RequestMeta {
        options: vec![TapOption {
            id: "b".into(),
            label: "乙 (recommended)".into(),
            description: None,
        }],
        ..Default::default()
    };
    assert_eq!(
        resolve_action(REQUEST_KIND_INTERACTION, &options, &approve, None),
        (
            ResolveAction::Interaction(InteractionValue::Option("b".into())),
            None
        )
    );
    assert_eq!(
        resolve_action(REQUEST_KIND_INTERACTION, &none, &approve, None),
        (
            ResolveAction::Interaction(InteractionValue::Text("同意，请继续。".into())),
            None
        )
    );
    assert_eq!(
        resolve_action(REQUEST_KIND_INTERACTION, &none, &deny, None),
        (
            ResolveAction::Interaction(InteractionValue::Text(DENY_TEXT.to_string())),
            None
        )
    );
}
