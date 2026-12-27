//! 场景：步骤执行中的一路——复核、返工、受阻、出错恢复、超时、看护，以及人
//! 的介入（打断 / 推进 / 重试 / 跳过）。

use std::sync::Arc;

use super::support::*;
use crate::command_center::model::*;
use crate::command_center::prompts::FollowUpSource;

const DONE: &str = r#"{"verdict": "done", "note": "做得不错"}"#;

/// 执行者说做完了，等巡检把这一轮交给分派者复核；返回这次复核是分派者的
/// 第几次调用。
async fn finish_turn(h: &Harness, key: &str, text: &str) -> usize {
    // 序号要在巡检之前取：巡检返回前复核可能已经发出了调用。
    let n = h.dispatcher_calls() + 1;
    h.push(key, vec![text_event(text), complete_event()]);
    h.tick_now().await;
    n
}

#[tokio::test]
async fn review_pass_completes_the_step() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    let n = finish_turn(&h, &key, "干完了\nSTEP_RESULT: done").await;
    h.dispatcher_reply(n, DONE).await;
    let done = h.step(&task.id, "干活");
    assert_eq!(done.status, StepStatus::Completed);
    assert_eq!(done.result_summary.as_deref(), Some("做得不错"));
    assert_eq!(done.attention, Attention::None);
    let landed = h.task(&task.id);
    assert_eq!(landed.status, TaskStatus::Done);
    assert!(landed.finished_at.is_some());
    assert_eq!(h.svc.attention_count().unwrap(), 0);
    // 步骤完成后它的会话不再归指挥台管。
    assert!(!h.svc.is_tracked(&key));
}

#[tokio::test]
async fn review_pass_without_a_note_summarizes_the_executor() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    let n = finish_turn(&h, &key, "写了接口，测试通过\nSTEP_RESULT: done").await;
    h.dispatcher_reply(n, r#"{"verdict": "done"}"#).await;
    let done = h.step(&task.id, "干活");
    assert_eq!(done.status, StepStatus::Completed);
    assert_eq!(
        done.result_summary.as_deref(),
        Some("写了接口，测试通过"),
        "分派者没写结论时用执行者的话（去掉结束标记）"
    );
}

#[tokio::test]
async fn max_tokens_counts_as_a_finished_turn() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    h.push(
        &key,
        vec![
            text_event("写了一点"),
            TapEvent::TurnComplete {
                end: TurnEnd::MaxTokens,
            },
        ],
    );
    h.tick_now().await;
    let n = h.dispatcher_calls() + 1;
    h.dispatcher_reply(n, DONE).await;
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Completed);
}

#[tokio::test]
async fn rework_rounds_are_capped_at_two() {
    let h = Harness::new();
    let (task, _step, key) = h.start_single(Tier::FullAuto).await;
    resolve(&h, &task.id, &key, "native-1").await;
    let rework = r#"{"verdict": "rework", "note": "缺测试", "rework_instruction": "补上接口测试"}"#;

    for round in 1..=2 {
        let n = finish_turn(&h, "native-1", "写完了").await;
        h.dispatcher_reply(n, rework).await;
        let current = h.step(&task.id, "干活");
        assert_eq!(current.status, StepStatus::Running, "返工期间步骤仍在执行");
        assert_eq!(current.rework_rounds, round);
        assert!(h.has_event(&format!("需要返工（第 {round}/2 轮）：补上接口测试")));
        let resent = h.executor_sends().last().cloned().expect("返工消息");
        assert_eq!(
            resent.session_id.as_deref(),
            Some("native-1"),
            "返工发回同一会话"
        );
        assert!(resent.message.contains("补上接口测试"));
        assert!(resent.message.contains("需要返工"));
    }

    let n = finish_turn(&h, "native-1", "又写完了").await;
    h.dispatcher_reply(n, rework).await;
    let failed = h.step(&task.id, "干活");
    assert_eq!(failed.status, StepStatus::Failed);
    assert_eq!(failed.attention, Attention::Failed);
    assert_eq!(failed.rework_rounds, 2);
    assert!(h.has_event("返工 2 轮后分派者仍认为没有完成：缺测试"));
    assert_eq!(h.task(&task.id).status, TaskStatus::Attention);
    assert_eq!(h.executor_sends().len(), 3, "首轮 + 两轮返工");
    h.tick().await;
    assert_eq!(h.executor_sends().len(), 3);
}

/// 执行者的临时键解析成真实会话号；巡检一次让引擎把它记到步骤上。
async fn resolve(h: &Harness, task_id: &str, pending_key: &str, native_id: &str) {
    h.push(
        pending_key,
        vec![TapEvent::SessionResolved {
            native_id: native_id.to_string(),
        }],
    );
    h.tick().await;
    assert_eq!(
        h.step(task_id, "干活").session_id.as_deref(),
        Some(native_id),
        "真实会话号应记到步骤上"
    );
}

/// 出事那一串里「说了一半的话」之后的部分（v0.10.0 装包后第七轮反馈第 5 条，公司机实测）：执行者的
/// 引擎中途被外部结束。运行时在出错收场时，会把手里的键（新会话就是临时键）原样再报一遍
/// `SessionResolved`——那不是解析结果。步骤的会话号要还是真实号，之后重新发起才接得回原来的会话。
fn engine_death_events(key: &str) -> Vec<TapEvent> {
    vec![
        TapEvent::SessionResolved {
            native_id: key.to_string(),
        },
        TapEvent::Error {
            message: format!("智能体引擎意外退出（会话 {key}），请查看日志后重试。"),
            recoverable: false,
        },
        TapEvent::TurnComplete {
            end: TurnEnd::Error,
        },
    ]
}

/// 让 `key` 这一会话按「引擎中途被结束」收场（`said` 是出事前说过的话），等到步骤标了失败、
/// 后台任务跑完，返回失败后的步骤。
async fn die_mid_run(h: &Harness, task_id: &str, key: &str, said: &str) -> Step {
    let mut events = vec![text_event(said)];
    events.extend(engine_death_events(key));
    let count = events.len();
    let passed = h.push(key, events);
    assert_eq!(passed.len(), count, "事件照常放行给界面");
    h.tick_now().await;
    let failed = h
        .wait_step_status(task_id, "干活", StepStatus::Failed)
        .await;
    h.settle().await;
    failed
}

#[tokio::test]
async fn an_engine_death_mid_run_keeps_the_real_session_on_the_step() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    resolve(&h, &task.id, &key, "native-1").await;

    let failed = die_mid_run(&h, &task.id, &key, "改到一半").await;
    assert_eq!(
        failed.session_id.as_deref(),
        Some("native-1"),
        "临时键不能盖掉步骤的会话号"
    );
}

/// 同一条的后半：重试一个有会话的步骤——发回原来的会话，并说清上一轮没做完、接着做。
#[tokio::test]
async fn retrying_a_step_with_a_session_resumes_it_and_says_so() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    resolve(&h, &task.id, &key, "native-1").await;
    assert!(
        !h.executor_sends()[0].message.contains("上一轮执行没有做完"),
        "第一次发起（新会话）不带这句"
    );

    let failed = die_mid_run(&h, &task.id, &key, "改到一半").await;
    h.svc.retry_step(&failed.id).await.expect("重试");
    until(|| h.executor_sends().len() == 2).await;
    let again = h.executor_sends().pop().expect("重新执行的消息");
    assert_eq!(
        again.session_id.as_deref(),
        Some("native-1"),
        "发回原来的会话，不开新会话"
    );
    assert!(again.pending_key.is_none());
    assert!(
        again
            .message
            .contains("上一轮执行没有做完就停了，这一轮是重新执行：接着这个会话做"),
        "{}",
        again.message
    );
}

/// 步骤还没有会话号就出了事：重试照旧开新会话，不说「接着这个会话做」。
#[tokio::test]
async fn retrying_a_step_without_a_session_starts_a_fresh_one() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    // 会话号还没记下来就有产出地出错收场：失败，但步骤没有会话号。
    let failed = die_mid_run(&h, &task.id, &key, "刚开始").await;
    assert_eq!(failed.session_id, None);

    h.svc.retry_step(&failed.id).await.expect("重试");
    until(|| h.executor_sends().len() == 2).await;
    let again = h.executor_sends().pop().expect("重新执行的消息");
    assert_eq!(again.session_id, None, "没有会话可接：开新会话");
    assert!(again.pending_key.is_some());
    assert!(
        !again.message.contains("接着这个会话做"),
        "{}",
        again.message
    );
}

/// 修复之前出过事的任务：步骤的会话号已经被写成了临时键。重新发起时不能拿临时键去续会话。
#[tokio::test]
async fn a_pending_key_stored_as_the_session_is_not_resumed() {
    let h = Harness::new();
    let (task, step, key) = h.start_single(Tier::FullAuto).await;
    let failed = die_mid_run(&h, &task.id, &key, "刚开始").await;
    let step_id = step.id.clone();
    h.svc
        .db(move |s| s.set_step_session(&step_id, "pending-already-broken"))
        .await
        .unwrap();

    h.svc.retry_step(&failed.id).await.expect("重试");
    until(|| h.executor_sends().len() == 2).await;
    let again = h.executor_sends().pop().expect("重新执行的消息");
    assert_eq!(again.session_id, None, "临时键不是会话：开新会话");
    assert!(again.pending_key.is_some());
}

#[tokio::test]
async fn blocked_verdict_parks_the_step_for_a_human() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    let n = finish_turn(&h, &key, "不知道用哪种认证").await;
    h.dispatcher_reply(
        n,
        r#"{"verdict": "blocked", "note": "需要定认证方案", "question": "用 JWT 还是 session？"}"#,
    )
    .await;
    let blocked = h.step(&task.id, "干活");
    assert_eq!(blocked.status, StepStatus::Blocked);
    assert_eq!(blocked.attention, Attention::Blocked);
    assert!(blocked.finished_at.is_none());
    assert!(blocked.lease_token.is_none());
    assert!(h.has_event("步骤 1「干活」受阻，需要你决定：用 JWT 还是 session？"));
    assert_eq!(h.task(&task.id).status, TaskStatus::Attention);
    assert_eq!(h.svc.attention_count().unwrap(), 1);
    assert!(!h.svc.is_tracked(&key), "回合已结束，会话不再归指挥台管");
    h.tick().await;
    assert_eq!(h.executor_sends().len(), 1, "受阻的步骤等人，不再自动发起");
}

#[tokio::test]
async fn unparseable_review_is_asked_once_more() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    let n = finish_turn(&h, &key, "STEP_RESULT: done").await;
    h.dispatcher_reply(n, "我觉得挺好的").await;
    h.dispatcher_reply(n + 1, DONE).await;
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Completed);
    let transcript = h.svc.dispatcher_transcript(&task.id).unwrap();
    assert_eq!(kinds(&transcript), vec!["dispatch", "review", "review"]);
    assert!(transcript[2]
        .prompt
        .contains("上一次回复不是要求的 JSON 对象"));
}

fn kinds(turns: &[DispatcherTurn]) -> Vec<&str> {
    turns.iter().map(|t| t.kind.as_str()).collect()
}

#[tokio::test]
async fn review_falls_back_to_the_executor_marker_when_the_dispatcher_fails() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    let n = finish_turn(&h, &key, "接口写好了\nSTEP_RESULT: done").await;
    h.dispatcher_end(n, "", TurnEnd::Error).await;
    assert!(h.has_event("分派者复核没有完成"));
    let done = h.step(&task.id, "干活");
    assert_eq!(done.status, StepStatus::Completed);
    assert_eq!(done.result_summary.as_deref(), Some("接口写好了"));
    assert!(h.has_event("已完成（分派者复核没有结论，按执行者自己的说明判定）"));
}

#[tokio::test]
async fn review_fallback_reads_a_blocked_marker_and_requires_a_marker() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    let n = finish_turn(&h, &key, "卡住了\nSTEP_RESULT: blocked — 需要确认认证方式").await;
    h.dispatcher_end(n, "", TurnEnd::Aborted).await;
    let blocked = h.step(&task.id, "干活");
    assert_eq!(blocked.status, StepStatus::Blocked);
    assert_eq!(blocked.attention, Attention::Blocked);
    assert!(h.has_event("受阻，需要你决定：需要确认认证方式"));

    // 第二个任务：执行者没留标记，分派者也给不出结论 → 交给人判断。
    let h2 = Harness::new();
    let (task2, _, key2) = h2.start_single(Tier::FullAuto).await;
    let n = finish_turn(&h2, &key2, "我做到一半，还在调").await;
    h2.dispatcher_end(n, "", TurnEnd::Error).await;
    let parked = h2.step(&task2.id, "干活");
    assert_eq!(parked.status, StepStatus::Blocked);
    assert_eq!(parked.attention, Attention::ManualReview);
    assert!(h2.has_event("需要你判断。执行者最后的回复：我做到一半，还在调"));
    assert_eq!(h2.task(&task2.id).status, TaskStatus::Attention);
}

// ── 分派者自己决定要不要复核（v0.10.0 一页纸批注第 4 条）──────────────────────────
//
// 用户 2026-12-04：「改成分派者智能体自行决定是否需要复核，给他足够的自由度，不用过多约束，
// 不要强制让其复核或不复核」。它回「不复核」时，引擎按执行者自己的结束标记收场。

const SKIP: &str = r#"{"verdict": "skip", "note": "简单的一步，不必复核"}"#;

/// 不复核 + 执行者以 done 收尾 → 已完成，产出摘要取执行者的话。
#[tokio::test]
async fn the_dispatcher_may_decline_to_review_and_trust_the_executor_marker() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    let n = finish_turn(&h, &key, "接口写好了\nSTEP_RESULT: done").await;
    h.dispatcher_reply(n, SKIP).await;
    let done = h.step(&task.id, "干活");
    assert_eq!(done.status, StepStatus::Completed);
    assert_eq!(done.attention, Attention::None);
    assert_eq!(done.result_summary.as_deref(), Some("接口写好了"));
    assert!(h.has_event("已完成（分派者没有复核这一步，按执行者自己的说明判定）"));
    assert_eq!(h.task(&task.id).status, TaskStatus::Done);
    // 只问了这一次：没有追问、没有返工。
    assert_eq!(
        kinds(&h.svc.dispatcher_transcript(&task.id).unwrap()),
        vec!["dispatch", "review"]
    );
    assert_eq!(h.executor_sends().len(), 1);
}

/// 不复核 + 执行者以 blocked 收尾 → 受阻，照旧请分派者看一眼能不能替人处置。
#[tokio::test]
async fn declining_to_review_reads_a_blocked_marker_and_still_asks_the_dispatcher_to_handle_it() {
    let h = Harness::new();
    h.launcher.script_handle(vec![Some(
        r#"{"action": "instruct", "instruction": "用示例配置，不需要真实口令", "reason": "测试环境"}"#.to_string(),
    )]);
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    let n = finish_turn(&h, &key, "卡住了\nSTEP_RESULT: blocked — 需要口令").await;
    h.dispatcher_reply(n, SKIP).await;
    assert!(
        h.has_event("受阻，需要你决定：需要口令（分派者没有复核这一步，按执行者自己的说明判定）")
    );
    until(|| h.step(&task.id, "干活").status == StepStatus::Running).await;
    assert_eq!(h.handle_sends().len(), 1, "受阻照旧请分派者处置");
    h.settle().await;
}

/// 不复核，但执行者没留结束标记——没法采信：追问一次要结论，按结论走。
#[tokio::test]
async fn declining_to_review_without_an_executor_marker_is_asked_for_a_real_verdict() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    let n = finish_turn(&h, &key, "我做到一半，还在调").await;
    h.dispatcher_reply(n, SKIP).await;
    h.dispatcher_reply(
        n + 1,
        r#"{"verdict": "rework", "note": "没做完", "rework_instruction": "接着调通再收尾"}"#,
    )
    .await;
    until(|| h.step(&task.id, "干活").rework_rounds == 1).await;
    let transcript = h.svc.dispatcher_transcript(&task.id).unwrap();
    let reviews: Vec<&DispatcherTurn> = transcript
        .iter()
        .filter(|t| t.kind == DispatcherTurn::REVIEW)
        .collect();
    assert_eq!(reviews.len(), 2, "追问一次");
    assert!(reviews[1]
        .prompt
        .contains("没有 STEP_RESULT 结束标记，没法直接采信"));
    assert!(h.has_event("需要返工（第 1/2 轮）：接着调通再收尾"));
}

/// 不复核、执行者又没留标记、追问后仍不给结论 → 交给人（和复核不了同一条路）。
#[tokio::test]
async fn declining_to_review_twice_without_a_marker_leaves_the_step_to_the_user() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    let n = finish_turn(&h, &key, "我做到一半，还在调").await;
    h.dispatcher_reply(n, SKIP).await;
    h.dispatcher_reply(n + 1, SKIP).await;
    let parked = h.step(&task.id, "干活");
    assert_eq!(parked.status, StepStatus::Blocked);
    assert_eq!(parked.attention, Attention::ManualReview);
    assert!(h.has_event("需要你判断。执行者最后的回复：我做到一半，还在调"));
    assert_eq!(h.dispatcher_calls(), 3, "出方案 + 两次复核，不再问第三次");
}

// ── 执行者经 jishu_step_result 工具上报结果（2026-12-10 反馈第 5 条）────────────────
//
// 用户裁决：只有内置 jishu agent 用内部工具上报（提示词按智能体选措辞，见 prompts 的用例），
// 其它智能体照旧明文；引擎两边都认，工具上报优先，明文兜底解析保留。

/// 回合里调了上报工具（正文没有标记行）：不复核也按上报收场，产出摘要取回复正文。
#[tokio::test]
async fn tool_reported_result_settles_the_step_without_a_marker() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    h.svc
        .record_step_tool_result(&key, serde_json::json!({ "status": "done" }))
        .unwrap();
    let n = finish_turn(&h, &key, "接口写好了，测试通过").await;
    h.dispatcher_reply(n, SKIP).await;
    let done = h.step(&task.id, "干活");
    assert_eq!(done.status, StepStatus::Completed);
    assert_eq!(
        done.result_summary.as_deref(),
        Some("接口写好了，测试通过"),
        "报数不带正文：做了什么在回复里，照旧给人看"
    );
    assert!(h.has_event("已完成（分派者没有复核这一步，按执行者自己的说明判定）"));
}

/// 工具上报的受阻：转受阻、带原因，照旧请分派者看一眼能不能替人处置。
#[tokio::test]
async fn tool_reported_blocked_parks_the_step_with_the_reason() {
    let h = Harness::new();
    h.launcher.script_handle(vec![Some(
        r#"{"action": "instruct", "instruction": "用示例配置，不需要真实口令", "reason": "测试环境"}"#.to_string(),
    )]);
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    h.svc
        .record_step_tool_result(
            &key,
            serde_json::json!({ "status": "blocked", "reason": "需要确认认证方式" }),
        )
        .unwrap();
    let n = finish_turn(&h, &key, "卡住了").await;
    h.dispatcher_reply(n, SKIP).await;
    assert!(h.has_event("受阻，需要你决定：需要确认认证方式"));
    // 全托管档：处置的建议直接执行（补一句话），这一步接着跑。
    until(|| h.step(&task.id, "干活").status == StepStatus::Running).await;
    h.settle().await;
}

/// 同一轮里工具上报和明文标记都在：按工具的算（工具上报优先，明文是兜底）。
#[tokio::test]
async fn tool_report_beats_a_text_marker() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    h.svc
        .record_step_tool_result(
            &key,
            serde_json::json!({ "status": "blocked", "reason": "工具说受阻" }),
        )
        .unwrap();
    let n = finish_turn(&h, &key, "正文\nSTEP_RESULT: done").await;
    h.dispatcher_reply(n, SKIP).await;
    let step = h.step(&task.id, "干活");
    assert_eq!(step.status, StepStatus::Blocked);
    assert!(h.has_event("受阻，需要你决定：工具说受阻"));
}

/// 执行者经工具上报的结果不在回复文字里（在工具的参数里）：复核的分派者也要读到这一句——
/// 明文标记那一轮，它读到的回复末尾本来就带着。
#[tokio::test]
async fn the_reviewer_is_told_what_the_executor_reported_through_the_tool() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    h.svc
        .record_step_tool_result(
            &key,
            serde_json::json!({ "status": "blocked", "reason": "要你定用哪种登录方式" }),
        )
        .unwrap();
    let n = finish_turn(&h, &key, "登录页写到一半").await;
    h.dispatcher_reply(n, DONE).await;
    let transcript = h.svc.dispatcher_transcript(&task.id).unwrap();
    let review = transcript
        .iter()
        .find(|t| t.kind == DispatcherTurn::REVIEW)
        .expect("这一轮的复核");
    assert!(
        review.prompt.contains("登录页写到一半"),
        "{}",
        review.prompt
    );
    assert!(
        review
            .prompt
            .contains("执行者经结果工具上报的结果：blocked — 要你定用哪种登录方式"),
        "{}",
        review.prompt
    );
}

/// 执行者怎么报结果由接入层告诉引擎（`set_step_result_tool_probe`：能力位 + 随包扩展开没开），
/// 引擎自己不按身份认任何一家智能体（同主智能体交动作，只问能力位不问身份）：说带工具，发给执行者的
/// 指令就是「调工具上报」；没告诉过、或说不带（用户关了那个扩展）就是明文 STEP_RESULT 行——
/// 不给执行者一套调不通的工具叫它去试。
#[tokio::test]
async fn the_executor_prompt_follows_what_the_access_layer_says_about_the_tool() {
    const HEAD: &str = "你正在执行一个多步骤任务中的一个步骤";
    let h = Harness::new();
    h.svc.set_step_result_tool_probe(Arc::new(|_: &str| true));
    h.start_single(Tier::FullAuto).await;
    let tool = h.executor_message(HEAD);
    assert!(tool.contains("jishu_step_result"), "{tool}");
    // 2026-12-14 公司体验反馈第 3 条：两条路（调工具；不通重试一次，仍不成就写 STEP_RESULT 行），不带开发过程的说法。
    assert!(
        tool.contains("工具报错时重试一次") && !tool.contains("老办法"),
        "{tool}"
    );

    let h = Harness::new();
    h.svc.set_step_result_tool_probe(Arc::new(|_: &str| false));
    h.start_single(Tier::FullAuto).await;
    let text = h.executor_message(HEAD);
    assert!(!text.contains("jishu_step_result"), "{text}");
    assert!(text.contains("回复的最后一行必须是下面两行之一"), "{text}");

    // 没告诉过：同上，一律明文。
    let h = Harness::new();
    h.start_single(Tier::FullAuto).await;
    let text = h.executor_message(HEAD);
    assert!(!text.contains("jishu_step_result"), "{text}");
}

/// 上一轮的工具报数不带进下一轮：报了数的那一轮分派者判了返工，返工的新一轮没有报数、
/// 正文也没有标记时，不能按上一轮的「完成」收场。
#[tokio::test]
async fn a_tool_report_does_not_leak_into_the_next_turn() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    resolve(&h, &task.id, &key, "native-1").await;
    h.svc
        .record_step_tool_result("native-1", serde_json::json!({ "status": "done" }))
        .unwrap();
    let n = finish_turn(&h, "native-1", "第一轮写完了").await;
    h.dispatcher_reply(
        n,
        r#"{"verdict": "rework", "note": "缺测试", "rework_instruction": "补上测试"}"#,
    )
    .await;
    until(|| h.step(&task.id, "干活").rework_rounds == 1).await;
    // 返工的新一轮：没有工具上报、正文没有标记；不复核 → 没法采信（追问，而不是按上一轮的报数收场）。
    let n2 = h.dispatcher_calls() + 1;
    h.push(
        "native-1",
        vec![text_event("第二轮在补测试"), complete_event()],
    );
    h.tick_now().await;
    h.dispatcher_reply(n2, SKIP).await;
    // 不复核 + 两个来处都没有：追问一次要结论；追问后给结论（返工），步骤不按上一轮的报数收场。
    h.dispatcher_reply(n2 + 1, r#"{"verdict": "rework", "note": "补完再算"}"#)
        .await;
    let transcript = h.svc.dispatcher_transcript(&task.id).unwrap();
    let reviews: Vec<&DispatcherTurn> = transcript
        .iter()
        .filter(|t| t.kind == DispatcherTurn::REVIEW)
        .collect();
    let last = reviews.last().expect("第二轮的复核");
    assert!(
        last.prompt.contains("既没有用结果工具上报"),
        "新一轮没有上一轮的报数，追问里说明两个来处都没有：{}",
        last.prompt
    );
    assert_ne!(h.step(&task.id, "干活").status, StepStatus::Completed);
}

/// 不是步骤会话的会话调上报工具：不按报错处理，回一句「不需要上报」，什么都不记。
/// 内置 jishu agent 在项目里的普通对话也看得到这个工具（标记按进程给，分不出哪条会话是步骤）：按报错
/// 处理，它会去重试、甚至照指令里的收尾办法把明文标记写进普通对话——正是反馈第 5 条要去掉的东西。
#[tokio::test]
async fn step_result_tool_tells_a_session_that_is_not_a_step_to_carry_on() {
    use crate::command_center::launcher::Role;
    let h = Harness::new();
    let reply = h
        .svc
        .record_step_tool_result("no-such-session", serde_json::json!({ "status": "done" }))
        .unwrap();
    assert!(reply.contains("不需要上报"), "{reply}");
    assert!(reply.contains("不用重试"), "{reply}");
    assert!(reply.contains("照常回答用户"), "{reply}");
    // 回话里不提那个明文标记的名字：提了，普通对话里的模型就照着写了。
    assert!(!reply.contains("STEP_RESULT"), "{reply}");
    // 在册、但不是步骤的会话（分派者的会话）一样；参数不全也不挑它的参数——挑了它就会再来一次。
    h.svc.track("lead-1", "t1", None, Role::Dispatcher, false);
    let reply = h
        .svc
        .record_step_tool_result("lead-1", serde_json::json!({ "status": "maybe" }))
        .unwrap();
    assert!(reply.contains("不需要上报"), "{reply}");
    let rt = h.svc.lock_rt();
    assert!(rt.sessions["lead-1"].step_result_tool.is_none());
}

/// status 认不出：回一句它好改的话；那一轮还在跑，改报一个认得的结果照常收下。
#[tokio::test]
async fn step_result_tool_rejects_an_unknown_status() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    let err = h
        .svc
        .record_step_tool_result(&key, serde_json::json!({ "status": "maybe" }))
        .unwrap_err();
    assert!(err.contains("status 认不出"), "{err}");
    // 那一轮还在跑：改报一个认得的结果照常收下。
    h.svc
        .record_step_tool_result(&key, serde_json::json!({ "status": "done" }))
        .unwrap();
    let n = finish_turn(&h, &key, "写完了").await;
    // 不复核直接采信。
    h.dispatcher_reply(n, SKIP).await;
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Completed);
}

#[tokio::test]
async fn error_without_output_retries_twice_then_fails() {
    let h = Harness::new();
    let (task, step, mut key) = h.start_single(Tier::FullAuto).await;

    fail_turn(&h, &key, "进程崩溃");
    h.tick_now().await;
    until(|| h.step(&task.id, "干活").attempt == 2).await;
    let first = h.step(&task.id, "干活");
    assert_eq!(
        first.status,
        StepStatus::Running,
        "自动重试期间步骤仍是执行中"
    );
    assert_eq!(first.error.as_deref(), Some("进程崩溃"));
    h.wait_event("这次没有跑起来（进程崩溃），10 秒后自动重试（第 1/2 次）")
        .await;
    assert_eq!(h.executor_sends().len(), 1);

    h.clock.advance_secs(9);
    yield_a_few().await;
    assert_eq!(h.executor_sends().len(), 1, "退避时间没到不重发");
    h.clock.advance_secs(1);
    until(|| h.executor_sends().len() == 2).await;
    assert!(h.executor_sends()[1].message.contains("这是一次自动重试"));
    assert!(
        h.executor_sends()[1].session_id.is_none(),
        "会话还没解析出来，重试开新会话"
    );
    key = h.step_key(&step).await;

    fail_turn(&h, &key, "进程又崩溃");
    h.tick_now().await;
    until(|| h.step(&task.id, "干活").attempt == 3).await;
    h.wait_event("30 秒后自动重试（第 2/2 次）").await;
    h.clock.advance_secs(30);
    until(|| h.executor_sends().len() == 3).await;
    key = h.step_key(&step).await;

    fail_turn(&h, &key, "进程还是崩溃");
    h.tick_now().await;
    let failed = h
        .wait_step_status(&task.id, "干活", StepStatus::Failed)
        .await;
    assert_eq!(failed.attention, Attention::Failed);
    assert_eq!(failed.attempt, 3);
    h.wait_event("已标记为失败：连续 3 次都没有跑起来：进程还是崩溃")
        .await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Attention);
    h.clock.advance_secs(120);
    yield_a_few().await;
    assert_eq!(h.executor_sends().len(), 3, "重试用尽后不再自动发起");
    h.settle().await;
    // 连续没跑起来：全托管、智能审核先问一次主会话（v0.10.2 需求15 批次02 改的规矩；测试里它
    // 默认回「交给人」）。考卷写明连续几次没跑起来、带这一步最近的动态。
    until(|| h.handle_sends().len() == 1).await;
    let exam = h.handle_sends()[0].message.clone();
    let exam = crate::command_center::tests::support::strip_lead_marker(&exam);
    assert!(exam.contains("连续没有跑起来"), "{exam}");
    assert!(
        exam.contains("连续 3 次都没有跑起来：进程还是崩溃"),
        "{exam}"
    );
    assert!(exam.contains("【这一步最近的动态】"), "{exam}");
    assert!(exam.contains("10 秒后自动重试（第 1/2 次）"), "{exam}");
    h.settle().await;
    assert!(h.has_event("连续没跑起来后分派者看过，认为需要你来决定"));
}

#[tokio::test]
async fn error_after_output_fails_without_retry() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    h.push(&key, vec![text_event("做了一半")]);
    fail_turn(&h, &key, "上下文太长");
    h.tick().await;
    let failed = h.step(&task.id, "干活");
    assert_eq!(failed.status, StepStatus::Failed);
    assert_eq!(failed.attempt, 1, "已经有产出的失败不自动重试");
    assert!(h.has_event("已标记为失败：执行中途出错：上下文太长"));
    assert_eq!(h.executor_sends().len(), 1);
}

#[tokio::test]
async fn handled_message_follows_the_retry_rule() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Handled,
        }],
    );
    h.tick_now().await;
    until(|| h.step(&task.id, "干活").attempt == 2).await;
    h.wait_event("这条消息被智能体的扩展命令直接处理了").await;
    h.clock.advance_secs(10);
    until(|| h.executor_sends().len() == 2).await;
}

#[tokio::test]
async fn interrupt_aborts_the_turn_and_keeps_the_step_resumable() {
    let h = Harness::new();
    let (task, step, key) = h.start_single(Tier::FullAuto).await;
    h.push(&key, vec![text_event("做了一半")]);
    let after = h.svc.interrupt_step(&step.id).await.unwrap();
    assert_eq!(after.status, StepStatus::Interrupted);
    assert_eq!(
        after.attention,
        Attention::None,
        "用户自己打断的，不再标注意"
    );
    assert!(after.lease_token.is_none() && after.finished_at.is_none());
    assert_eq!(h.launcher.aborts(), vec![key.clone()]);
    assert!(h.has_event("步骤 1「干活」被打断了，已有产出保留，可推进或重试"));
    assert_eq!(
        h.task(&task.id).status,
        TaskStatus::Attention,
        "最后一步被打断、没人能再推进 → 需要处理"
    );

    // 之后到达的回合结束原样放行，引擎不再处理。
    let passed = h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    assert_eq!(passed.len(), 1);
    h.tick().await;
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Interrupted);
    assert_eq!(h.executor_sends().len(), 1);
    assert_eq!(h.launcher.aborts().len(), 1);

    // 不是执行中的步骤不能打断。
    let err = h.svc.interrupt_step(&step.id).await.unwrap_err();
    assert!(err.contains("只有执行中的步骤可以打断"));
}

#[tokio::test]
async fn interrupt_still_lands_when_the_runtime_cannot_be_notified() {
    let h = Harness::new();
    let (task, step, key) = h.start_single(Tier::FullAuto).await;
    // 这一轮已经在跑：中止立刻送，但送不到。
    h.push(&key, vec![text_event("还在跑")]);
    h.launcher.fail_abort("会话已关闭");
    let after = h.svc.interrupt_step(&step.id).await.unwrap();
    assert_eq!(after.status, StepStatus::Interrupted);
    assert!(h.has_event("没能通知执行者停下"));
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Interrupted);
}

#[tokio::test]
async fn abort_from_outside_marks_the_step_interrupted() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    // 人在步骤的会话页里点了停止：`abort_chat` 会先打「人停的」标记再发取消（v0.10.2 需求15 批次02）。
    h.svc.note_user_abort(&key);
    h.push(
        &key,
        vec![
            text_event("做了一半"),
            TapEvent::TurnComplete {
                end: TurnEnd::Aborted,
            },
        ],
    );
    h.tick().await;
    let step = h.step(&task.id, "干活");
    assert_eq!(step.status, StepStatus::Interrupted);
    assert_eq!(step.attention, Attention::None, "人停的不标注意");
    assert!(h.has_event("步骤 1「干活」被打断了（你在会话里点了停止），已有产出保留，可推进或重试"));
    assert!(h.launcher.aborts().is_empty(), "引擎自己没有发起中止");
    assert!(h.handle_sends().is_empty(), "人停的不请主会话处置");
}

#[tokio::test]
async fn advance_on_an_interrupted_step_starts_a_new_turn_in_the_same_session() {
    let h = Harness::new();
    let (task, step, key) = h.start_single(Tier::FullAuto).await;
    let old_lease = step.lease_token.clone();
    h.push(
        &key,
        vec![TapEvent::SessionResolved {
            native_id: "native-1".into(),
        }],
    );
    h.tick().await;
    assert_eq!(
        h.step(&task.id, "干活").session_id.as_deref(),
        Some("native-1"),
        "真实会话号记到步骤上"
    );
    h.svc.interrupt_step(&step.id).await.unwrap();

    let advanced = h
        .svc
        .advance_step(&step.id, "  继续，先补上测试  ", FollowUpSource::User)
        .await
        .unwrap();
    assert_eq!(advanced.status, StepStatus::Running);
    assert_eq!(advanced.attention, Attention::None);
    assert_eq!(advanced.attempt, 1, "推进不改尝试次数");
    assert!(advanced.lease_token.is_some() && advanced.lease_token != old_lease);
    assert_eq!(advanced.session_id.as_deref(), Some("native-1"));
    let resent = h.executor_sends().last().cloned().expect("推进消息");
    assert_eq!(
        resent.session_id.as_deref(),
        Some("native-1"),
        "推进沿用原会话"
    );
    assert_eq!(resent.agent_id, EXECUTOR);
    assert!(resent.message.contains("继续，先补上测试"));
    // 人在界面上点的「推进」：第一行照旧写「用户」（B2-R3）。
    assert!(resent
        .message
        .contains("用户对「干活」这一步补充了下面的话"));
    assert!(resent.message.contains("STEP_RESULT"));
    assert!(h.has_event("已推进步骤 1「干活」：继续，先补上测试"));
    assert_eq!(h.task(&task.id).status, TaskStatus::Active);

    // 新一轮结束后照常复核。
    let new_key = h.step_key(&advanced).await;
    assert_eq!(new_key, "native-1", "按真实会话号追踪");
    let n = finish_turn(&h, &new_key, "补好了\nSTEP_RESULT: done").await;
    h.dispatcher_reply(n, DONE).await;
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Completed);
}

/// v0.10.0 公司实测反馈第 9 条（CU-F2）：进程被关停时运行时会补一个「已中止」的回合结束
/// （此前静默退出、不发，指挥台内存里这一步永远「在跑」，之后点推进报「会话连接已不在」）。
/// 收到之后：步骤转已打断、不再被追踪；这时点「推进」走「新一轮发送」，不再去给一个已经
/// 不存在的进程插话。
#[tokio::test]
async fn a_turn_cut_by_a_shutdown_settles_and_advancing_no_longer_steers() {
    let h = Harness::new();
    let (task, step, key) = h.start_single(Tier::FullAuto).await;
    h.push(
        &key,
        vec![
            text_event("做了一半"),
            TapEvent::TurnComplete {
                end: TurnEnd::Aborted,
            },
        ],
    );
    h.tick().await;
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Interrupted);
    assert!(
        !h.svc.is_tracked(&key),
        "这一步的回合已经收场，指挥台不再认为它在跑"
    );

    let advanced = h
        .svc
        .advance_step(&step.id, "接着做", FollowUpSource::User)
        .await
        .unwrap();
    assert_eq!(advanced.status, StepStatus::Running);
    assert!(
        h.launcher.steers().is_empty(),
        "不再插话——那个进程已经不在了"
    );
    assert_eq!(h.executor_sends().len(), 2, "作为新一轮发出去");
    assert!(h.executor_message("接着做").contains("STEP_RESULT"));
}

/// v0.10.0 公司实测反馈第 9 条（CU-F5）：步骤停下之后，人在它的会话里发了消息——这一步
/// 继续执行（等于人在会话页里点了「推进」），这一轮重新归指挥台管，结束时照常复核。
#[tokio::test]
async fn a_user_message_in_a_stopped_step_session_resumes_the_step() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    h.push(
        &key,
        vec![TapEvent::SessionResolved {
            native_id: "native-1".into(),
        }],
    );
    h.tick().await;
    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    h.tick().await;
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Interrupted);
    assert!(!h.svc.is_tracked("native-1"));

    // 人在会话页里发了一句：运行时报「用户消息进会话」，事件门登记，巡检查档案。
    h.svc.note_user_message("native-1");
    h.tick().await;
    let resumed = h.step(&task.id, "干活");
    assert_eq!(resumed.status, StepStatus::Running);
    assert_eq!(resumed.attention, Attention::None);
    assert!(resumed.lease_token.is_some());
    assert_eq!(resumed.session_id.as_deref(), Some("native-1"));
    assert!(h.svc.is_tracked("native-1"), "这一轮的事件重新归指挥台管");
    assert!(h.has_event("你在步骤 1「干活」的会话里发了消息，这一步继续执行"));
    assert_eq!(
        h.executor_sends().len(),
        1,
        "话是人在会话页说的，引擎不另发"
    );
    assert!(h.launcher.steers().is_empty());

    // 同一条消息被登记两次：第二次什么都不做（步骤已经在跑）。
    h.svc.note_user_message("native-1");
    h.tick().await;
    assert_eq!(
        h.kinds()
            .iter()
            .filter(|kind| kind.as_str() == "step_resumed")
            .count(),
        1
    );

    // 这一轮结束照常复核。
    let n = finish_turn(&h, "native-1", "接着做完了\nSTEP_RESULT: done").await;
    h.dispatcher_reply(n, DONE).await;
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Completed);
}

/// CU-F5 的反面：不属于任何步骤的会话、或步骤并不是「已停下」——人在里面发消息，指挥台不动。
#[tokio::test]
async fn a_user_message_resumes_nothing_unless_a_stopped_step_owns_the_session() {
    let h = Harness::new();
    // 用户自己的会话：查不到步骤。
    h.svc.note_user_message("my-own-session");
    h.tick().await;
    assert!(!h.svc.is_tracked("my-own-session"));
    assert!(!h.has_kind("step_resumed"));

    // 已完成的步骤：人在它的会话里继续说话，步骤不回到执行中。
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    h.push(
        &key,
        vec![TapEvent::SessionResolved {
            native_id: "native-1".into(),
        }],
    );
    h.tick().await;
    let n = finish_turn(&h, &key, "干完了\nSTEP_RESULT: done").await;
    h.dispatcher_reply(n, DONE).await;
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Completed);
    h.svc.note_user_message("native-1");
    h.tick().await;
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Completed);
    assert!(!h.svc.is_tracked("native-1"));
    assert!(!h.has_kind("step_resumed"));
}

#[tokio::test]
async fn advance_during_a_running_turn_steers() {
    let h = Harness::new();
    let (task, step, key) = h.start_single(Tier::FullAuto).await;
    h.clock.advance_secs(120);
    let advanced = h
        .svc
        .advance_step(&step.id, "别动数据库", FollowUpSource::User)
        .await
        .unwrap();
    assert_eq!(advanced.status, StepStatus::Running);
    assert_eq!(
        h.launcher.steers(),
        vec![(key.clone(), "别动数据库".to_string())]
    );
    assert_eq!(h.executor_sends().len(), 1, "回合进行中：不另起一轮");
    assert!(h.has_event("已向执行中的步骤 1「干活」补了一句话：别动数据库"));
    assert_eq!(
        h.step(&task.id, "干活").last_progress_at,
        Some(h.clock.now())
    );

    let err = h
        .svc
        .advance_step(&step.id, "   ", FollowUpSource::User)
        .await
        .unwrap_err();
    assert_eq!(err, "推进时要写一句话");
    h.launcher.fail_steer("会话已关闭");
    assert!(h
        .svc
        .advance_step(&step.id, "再来一句", FollowUpSource::User)
        .await
        .is_err());
}

#[tokio::test]
async fn advance_is_rejected_for_steps_that_never_ran_and_re_runs_a_finished_one() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "干活", PROJECT_A, &[]),
            ("s2", "后一步", PROJECT_A, &["s1"]),
        ]),
    )
    .await;
    let queued = h.step(&task.id, "后一步");
    assert!(h
        .svc
        .advance_step(&queued.id, "快点", FollowUpSource::User)
        .await
        .unwrap_err()
        .contains("还没开始执行"));

    let (_, step, key) = {
        h.tick().await;
        let step = h.step(&task.id, "干活");
        let key = h.step_key(&step).await;
        (task.clone(), step, key)
    };
    let n = finish_turn(&h, &key, "STEP_RESULT: done").await;
    h.dispatcher_reply(n, DONE).await;
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Completed);
    // 已经做完的步骤也能补话（2026-12-14 公司体验反馈第 7 条）：带着这句话再跑一轮，步骤回到运行中。
    // 以前这里直接拒绝（「这个步骤已经完成，不能再推进」），人让主智能体转给执行者的话就没人接。
    let sends_before = h.executor_sends().len();
    let again = h
        .svc
        .advance_step(&step.id, "再来", FollowUpSource::User)
        .await
        .expect("做完的步骤也能推进");
    assert_eq!(again.status, StepStatus::Running);
    let sends = h.executor_sends();
    assert_eq!(sends.len(), sends_before + 1, "作为新一轮发给执行者");
    let last = &sends[sends.len() - 1].message;
    assert!(last.contains("再来"), "{last}");
    assert!(h.has_event("已推进步骤 1「干活」：再来"));
}

#[tokio::test]
async fn a_running_step_is_never_aborted_by_the_engine_however_long_it_takes() {
    // 打断与推进由人决定：引擎不设单轮时间上限，再久也只标「疑似卡住」。
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    for _ in 0..12 {
        h.clock.advance_secs(3600);
        h.tick().await;
    }
    let step = h.step(&task.id, "干活");
    assert_eq!(step.status, StepStatus::Running, "十二个小时后仍在执行");
    assert!(step.suspected_stuck, "只是被看护标成疑似卡住");
    assert!(step.lease_token.is_some(), "租约还在：这一轮仍然算数");
    assert!(h.launcher.aborts().is_empty(), "引擎从不替人中止");
    assert!(!h.has_event("已停止并标记为失败"));
    assert_eq!(h.task(&task.id).status, TaskStatus::Attention);

    // 人来打断才会停（这一轮已经有动静，中止立刻送到）。
    h.push(&key, vec![text_event("还在跑")]);
    h.svc.interrupt_step(&step.id).await.unwrap();
    assert_eq!(h.launcher.aborts(), vec![key.clone()]);
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Interrupted);
}

#[tokio::test]
async fn retry_requeues_with_a_fresh_budget() {
    let h = Harness::new();
    let (task, step, key) = h.start_single(Tier::FullAuto).await;
    h.push(&key, vec![text_event("做了一半")]);
    fail_turn(&h, &key, "上下文太长");
    h.tick().await;
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Failed);

    let retried = h.svc.retry_step(&step.id).await.unwrap();
    assert_eq!(retried.status, StepStatus::Running, "重试后马上重新开始");
    assert_eq!(retried.attempt, 1);
    assert_eq!(retried.rework_rounds, 0);
    assert_eq!(retried.error, None);
    assert!(retried.lease_token.is_some());
    assert!(h.has_event("已重新排队步骤 1「干活」，马上重新执行"));
    until(|| h.executor_sends().len() == 2).await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Active);

    let running = h.step(&task.id, "干活");
    let err = h.svc.retry_step(&running.id).await.unwrap_err();
    assert!(err.contains("只有失败、已打断或受阻的步骤可以重试"));
}

#[tokio::test]
async fn skip_flags_the_steps_that_depended_on_it() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "干活", PROJECT_A, &[]),
            ("s2", "后一步", PROJECT_A, &["s1"]),
        ]),
    )
    .await;
    h.tick().await;
    let s1 = h.step(&task.id, "干活");
    let key = h.step_key(&s1).await;

    let skipped = h.svc.skip_step(&s1.id).await.unwrap();
    assert_eq!(skipped.status, StepStatus::Skipped);
    assert!(skipped.finished_at.is_some());
    assert_eq!(h.launcher.aborts(), vec![key]);
    assert!(h.has_event("已跳过步骤 1「干活」"));

    h.tick().await;
    let s2 = h.step(&task.id, "后一步");
    assert_eq!(s2.status, StepStatus::Queued);
    assert_eq!(s2.attention, Attention::Blocked);
    assert!(h.has_event("步骤 2「后一步」无法开始：它依赖的「干活」被跳过了"));
    assert_eq!(h.task(&task.id).status, TaskStatus::Attention);
    assert_eq!(h.executor_sends().len(), 1);

    let err = h.svc.skip_step(&s1.id).await.unwrap_err();
    assert!(err.contains("不能再跳过"));
}

#[tokio::test]
async fn session_resolution_is_remembered_for_both_roles() {
    let h = Harness::new();
    let (task, step, key) = h.start_single(Tier::FullAuto).await;
    let dispatcher_key = h.launcher.key_of_send(1).unwrap();

    // 会话解析事件按发起时的键到达；之后两种键指向同一份追踪。
    let passed = h.push(
        &key,
        vec![
            text_event("用临时键说了一句"),
            TapEvent::SessionResolved {
                native_id: "native-1".into(),
            },
        ],
    );
    assert_eq!(passed.len(), 2, "会话解析事件照常放行");
    assert_eq!(
        h.push("native-1", vec![text_event("用真实会话号说了一句")])
            .len(),
        1
    );
    h.push(
        &dispatcher_key,
        vec![TapEvent::SessionResolved {
            native_id: "disp-1".into(),
        }],
    );

    let info = h
        .svc
        .step_for_session("native-1")
        .unwrap()
        .expect("按真实会话号能找到步骤");
    assert_eq!(info.step_id, step.id);
    assert_eq!(info.task_title, "登录功能");
    assert_eq!(info.step_title, "干活");
    assert_eq!(info.step_status, StepStatus::Running);
    assert_eq!(info.project_path, PROJECT_A);
    assert_eq!(info.steps.len(), 1);
    assert_eq!(
        h.svc.step_for_session(&key).unwrap().map(|i| i.step_id),
        Some(step.id.clone()),
        "临时键也认"
    );
    assert!(h.svc.step_for_session("someone-else").unwrap().is_none());
    assert!(
        h.svc.step_for_session(&dispatcher_key).unwrap().is_none(),
        "分派者会话不属于任何步骤"
    );

    h.tick().await;
    assert_eq!(
        h.step(&task.id, "干活").session_id.as_deref(),
        Some("native-1")
    );
    assert_eq!(
        h.task(&task.id).dispatcher_session_id.as_deref(),
        Some("disp-1")
    );
    // 侧边面板的步骤简报带着会话号：别的步骤也能从这里打开。
    let briefs = h.svc.step_for_session("native-1").unwrap().unwrap().steps;
    assert_eq!(briefs.len(), 1);
    assert_eq!(briefs[0].id, step.id);
    assert_eq!(briefs[0].session_id.as_deref(), Some("native-1"));
    assert_eq!(briefs[0].title, "干活");
    assert_eq!(
        h.svc
            .step_for_session("native-1")
            .unwrap()
            .unwrap()
            .session_id
            .as_deref(),
        Some("native-1")
    );

    // 步骤还在跑的时候重新分派：分派者沿用同一个真实会话。
    let me = h.svc.clone();
    let (task_id, title) = (task.id.clone(), step.title.clone());
    let replan = tokio::spawn(async move { me.replan_task(&task_id, "再加一步").await });
    h.await_dispatcher(2).await;
    let last = h.dispatcher_send(2);
    assert_eq!(last.agent_id, DISPATCHER);
    assert_eq!(last.session_id.as_deref(), Some("disp-1"));
    assert!(last.message.contains("再加一步"));
    h.dispatcher_reply(2, &plan(&[("s1", &title, PROJECT_A, &[])]))
        .await;
    assert_eq!(replan.await.unwrap().unwrap().status, TaskStatus::Active);

    // 两句话都进了同一份追踪：复核时执行者的话是完整的。
    h.push("native-1", vec![complete_event()]);
    h.tick_now().await;
    h.await_dispatcher(3).await;
    let review_prompt = h.dispatcher_prompts()[2].clone();
    assert!(review_prompt.contains("用临时键说了一句"));
    assert!(review_prompt.contains("用真实会话号说了一句"));
    h.dispatcher_reply(3, DONE).await;
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Completed);

    // 已完成的任务关上了（S7）：不能重新分派，也不能取消。
    let error = h.svc.replan_task(&task.id, "再来").await.unwrap_err();
    assert!(error.starts_with(ERR_TASK_DONE), "{error}");
    let error = h.svc.cancel_task(&task.id).await.unwrap_err();
    assert!(error.starts_with(ERR_TASK_DONE), "{error}");
    assert_eq!(h.task(&task.id).status, TaskStatus::Done, "状态没被改动");
    assert_eq!(h.dispatcher_calls(), 3, "没有再调分派者");
}

/// 步骤的会话号落库之后要告诉界面「这个任务有变化」（v0.10.0 需求2 装包后第九轮反馈，用户：
/// 「步骤变成执行中，状态会变成执行中，但是进入会话的按钮没有实时出现」）：步骤卡上的「进入会话」
/// 靠会话号画，而这一步不写时间线——不通知的话要等这个任务下一次写时间线才出现。
#[tokio::test]
async fn a_bound_step_session_tells_the_ui_its_task_changed() {
    let h = Harness::new();
    let (task, step, key) = h.start_single(Tier::FullAuto).await;
    assert!(
        h.notices().is_empty(),
        "步骤转「执行中」写的是时间线，不走这个出口"
    );

    h.push(
        &key,
        vec![TapEvent::SessionResolved {
            native_id: "native-1".into(),
        }],
    );
    assert!(h.notices().is_empty(), "事件门里只记下要落库：通知留给巡检");
    h.tick().await;

    // 先落库、后通知：通知那一刻会话号已经读得到；带的是这个任务号。
    assert_eq!(
        h.notices(),
        vec![ChangeNotice {
            task_id: task.id.clone(),
            bound: vec![(step.id.clone(), "native-1".to_string())],
        }]
    );
}

/// 同一个会话号又写了一遍：库不用动，界面也不用再通知。
#[tokio::test]
async fn the_same_session_bound_again_does_not_tell_the_ui_twice() {
    let h = Harness::new();
    let (task, step, key) = h.start_single(Tier::FullAuto).await;
    h.push(
        &key,
        vec![TapEvent::SessionResolved {
            native_id: "native-1".into(),
        }],
    );
    h.tick().await;
    assert_eq!(h.notices().len(), 1);

    let step_id = step.id.clone();
    let written = h
        .svc
        .db(move |s| s.set_step_session(&step_id, "native-1"))
        .await
        .unwrap();
    assert!(!written, "会话号没变：没写");
    assert_eq!(
        h.step(&task.id, "干活").session_id.as_deref(),
        Some("native-1"),
        "原来的号还在"
    );
    assert_eq!(h.notices().len(), 1, "没有第二次通知");
}

/// 主会话（分派者的会话）认得出属于哪个任务（v0.10.0 需求2 装包后第九轮反馈，用户：「主会话和步骤
/// 会话均能识别到当前任务情况」）：给的是任务 + 全部步骤，没有「本步骤」。按会话号认：这一刻追踪着
/// 但还没落库的号、任务记着的号、标记表里的旧号（换了会话号之后）都行；执行者的会话不是任何任务的
/// 主会话。
#[tokio::test]
async fn a_lead_session_is_recognized_as_its_task() {
    let h = Harness::new();
    let (task, step, key) = h.start_single(Tier::FullAuto).await;
    let dispatcher_key = h.launcher.key_of_send(1).unwrap();

    // 主会话不是任何一步；追踪里认得出它属于这个任务。
    assert!(
        h.svc.step_for_session(&dispatcher_key).unwrap().is_none(),
        "主会话不属于任何一步"
    );
    let info = h
        .svc
        .lead_task_for_session(&dispatcher_key)
        .unwrap()
        .expect("追踪着的主会话认得出");
    assert_eq!(info.task_id, task.id);
    assert_eq!(info.task_title, "登录功能");
    assert!(
        info.steps.iter().any(|brief| brief.id == step.id),
        "任务的全部步骤在"
    );

    // 真实会话号解析出来、落库之后：按它也认得出。
    h.push(
        &dispatcher_key,
        vec![TapEvent::SessionResolved {
            native_id: "disp-1".into(),
        }],
    );
    h.tick().await;
    assert_eq!(
        h.svc
            .lead_task_for_session("disp-1")
            .unwrap()
            .map(|info| info.task_id),
        Some(task.id.clone()),
        "任务记着的主会话号认得出"
    );

    // 重启之后内存里没有追踪：按档案认。
    let h = h.reopen();
    assert_eq!(
        h.svc
            .lead_task_for_session("disp-1")
            .unwrap()
            .map(|info| info.task_id),
        Some(task.id.clone()),
        "落了库的主会话号认得出"
    );
    // 换了会话号：旧号只在标记里，照样认得出。
    assert!(h
        .store
        .set_task_dispatcher_session(&task.id, "disp-2")
        .unwrap());
    for session in ["disp-1", "disp-2"] {
        assert_eq!(
            h.svc
                .lead_task_for_session(session)
                .unwrap()
                .map(|info| info.task_id),
            Some(task.id.clone()),
            "会话 {session} 认得出"
        );
    }
    // 打了标、任务却已经不在了：认不出。
    assert!(!h
        .store
        .set_task_dispatcher_session("no-such-task", "lead-x")
        .unwrap());
    assert!(h.svc.lead_task_for_session("lead-x").unwrap().is_none());

    // 执行者的会话不是任何任务的主会话；无关会话也不是。
    assert!(h.svc.lead_task_for_session(&key).unwrap().is_none());
    assert!(h
        .svc
        .lead_task_for_session("someone-else")
        .unwrap()
        .is_none());
}

/// 侧边任务面板打开某一步要带上执行智能体（v0.10.0 终审 Z-P1-4）：步骤简报带这一步自己的执行者，
/// 答复里带任务定格的那家——步骤没记执行者（旧步骤）时界面用它。
#[tokio::test]
async fn step_briefs_carry_the_executing_agent_and_the_answer_carries_the_task_default() {
    let h = Harness::new();
    let (_task, mut step, key) = h.start_single(Tier::FullAuto).await;
    assert_eq!(step.agent_id, None, "方案里没指定执行者：这一步自己不记");
    let step_info = h.svc.step_for_session(&key).unwrap().expect("步骤会话");
    assert_eq!(
        step_info.executor_agent_id.as_deref(),
        Some(EXECUTOR),
        "任务定格的执行智能体"
    );
    assert_eq!(step_info.steps[0].agent_id, None);

    // 这一步自己记了执行者（和任务定格的不是同一家）：简报带它自己的。
    step.agent_id = Some("claude-code".into());
    h.store.update_step(&step).expect("记下步骤的执行者");
    let briefs = h
        .svc
        .step_for_session(&key)
        .unwrap()
        .expect("步骤会话")
        .steps;
    assert_eq!(briefs[0].agent_id.as_deref(), Some("claude-code"));

    // 主会话里的面板读到的是同一份规则。
    let dispatcher_key = h.launcher.key_of_send(1).unwrap();
    let lead_info = h
        .svc
        .lead_task_for_session(&dispatcher_key)
        .unwrap()
        .expect("主会话认得出");
    assert_eq!(lead_info.executor_agent_id.as_deref(), Some(EXECUTOR));
    assert_eq!(lead_info.steps[0].agent_id.as_deref(), Some("claude-code"));
}

#[tokio::test]
async fn caretaker_marks_stuck_then_clears_on_progress() {
    let h = Harness::new();
    h.svc
        .set_settings(CcSettings {
            stuck_threshold_secs: 60,
            ..confirm_off()
        })
        .unwrap();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;

    h.clock.advance_secs(60);
    h.tick().await;
    assert!(!h.step(&task.id, "干活").suspected_stuck, "刚好到线不算");

    h.clock.advance_secs(60);
    h.tick().await;
    let stuck = h.step(&task.id, "干活");
    assert!(stuck.suspected_stuck);
    assert_eq!(stuck.stuck_since, Some(h.clock.now()));
    assert_eq!(stuck.attention, Attention::Stuck);
    assert_eq!(stuck.status, StepStatus::Running, "看护只标记，不处置");
    assert!(h.has_event("步骤 1「干活」疑似卡住：2 分钟没有新进展，可打断或推进"));
    assert_eq!(h.task(&task.id).status, TaskStatus::Attention);
    assert_eq!(h.svc.attention_count().unwrap(), 1);
    // 标了之后引擎请分派者看了一眼（v0.10.0 公司实测反馈轮第 9 条后半）；假的分派者默认回「交给人」。
    assert_eq!(h.handle_sends().len(), 1, "被标卡住后请分派者处置了一次");
    assert!(h.handle_sends()[0].message.contains("120 秒没有新进展"));
    assert!(h.has_event("被标疑似卡住后分派者看过，认为需要你来决定"));

    // 没有新进展：不重复写（只数看护自己那一条「疑似卡住：」）。
    h.clock.advance_secs(60);
    h.tick().await;
    assert_eq!(
        h.texts()
            .iter()
            .filter(|t| t.contains("疑似卡住："))
            .count(),
        1
    );
    assert_eq!(h.handle_sends().len(), 1, "同一个标记只请一次");

    h.push(&key, vec![TapEvent::Thinking]);
    h.tick().await;
    let resumed = h.step(&task.id, "干活");
    assert!(!resumed.suspected_stuck && resumed.stuck_since.is_none());
    assert_eq!(resumed.attention, Attention::None);
    assert!(h.has_event("步骤 1「干活」已恢复进展"));
    assert_eq!(h.task(&task.id).status, TaskStatus::Active);
    assert!(h.launcher.aborts().is_empty());
}

#[tokio::test]
async fn caretaker_never_aborts_no_matter_how_long() {
    let h = Harness::new();
    h.svc
        .set_settings(CcSettings {
            stuck_threshold_secs: 60,
            ..confirm_off()
        })
        .unwrap();
    let (task, _, _) = h.start_single(Tier::FullAuto).await;
    for _ in 0..6 {
        h.clock.advance_secs(600);
        h.tick().await;
    }
    let step = h.step(&task.id, "干活");
    assert_eq!(step.status, StepStatus::Running);
    assert!(step.suspected_stuck);
    assert!(h.launcher.aborts().is_empty(), "看护从不替人中止");
    assert_eq!(h.executor_sends().len(), 1);
}

#[tokio::test]
async fn a_scheduled_retry_is_abandoned_when_the_user_steps_in() {
    let h = Harness::new();
    let (task, step, key) = h.start_single(Tier::FullAuto).await;
    fail_turn(&h, &key, "进程崩溃");
    h.tick_now().await;
    until(|| h.step(&task.id, "干活").attempt == 2).await;

    h.svc.interrupt_step(&step.id).await.unwrap();
    h.clock.advance_secs(60);
    yield_a_few().await;
    assert_eq!(
        h.executor_sends().len(),
        1,
        "人已经打断：排定的自动重试作废"
    );
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Interrupted);
}

#[tokio::test]
async fn a_step_that_is_waiting_for_an_answer_is_not_flagged() {
    let h = Harness::new();
    h.svc
        .set_settings(CcSettings {
            stuck_threshold_secs: 60,
            ..confirm_off()
        })
        .unwrap();
    // 让答复送不到执行者，请求就一直挂着。
    h.launcher.fail_resolve("会话正忙");
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    h.push(&key, vec![approval_event("req-1")]);
    h.tick().await;
    assert_eq!(h.store.list_open_requests(Some(&task.id)).unwrap().len(), 1);

    h.clock.advance_secs(3600);
    h.tick().await;
    let step = h.step(&task.id, "干活");
    assert_eq!(step.status, StepStatus::Running, "等答复的步骤仍在执行");
    assert!(!step.suspected_stuck, "等答复是正常停顿，不算卡住");
    assert!(h.launcher.aborts().is_empty());
}

// ── 发起与事件的竞态 ──────────────────────────────────────────────────────
//
// 真实运行时里，新会话的进程一起来就开始发事件，可能早于「发起」返回。引擎因此
// 先登记会话键再发起（`SendRequest::pending_key`），下面的用例让事件在 `send`
// 被调用期间（返回之前）就到达。

/// 竞态守卫（执行者）：发起期间到达的整轮回复不丢——复核看得到它，步骤照常
/// 走完。
#[tokio::test]
async fn events_arriving_during_send_are_not_lost_for_the_executor() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(&task.id, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    {
        let svc = h.svc.clone();
        h.launcher.on_send(Arc::new(move |req| {
            let Some(key) = req.pending_key.clone() else {
                return;
            };
            if req.agent_id != EXECUTOR {
                return;
            }
            assert!(req.session_id.is_none(), "第一轮是新会话");
            // 发起还没返回：键已经登记，事件才有人接。
            assert!(svc.is_tracked(&key), "发起之前键就必须登记好");
            let passed = svc.on_events(
                &key,
                vec![
                    text_event("接口写好了\nSTEP_RESULT: done"),
                    complete_event(),
                ],
            );
            assert_eq!(passed.len(), 2, "非请求事件照常放行给界面");
        }));
    }
    // 领租约 + 拉起：拉起期间到达的事件已经记进这一轮。
    h.tick().await;
    let step = h.step(&task.id, "干活");
    assert_eq!(step.status, StepStatus::Running);
    // 下一次巡检看到回合结束，交给分派者复核。
    h.tick_now().await;
    h.await_dispatcher(2).await;
    assert!(
        h.dispatcher_prompts()[1].contains("接口写好了"),
        "发起期间到达的执行者回复没有丢：{:?}",
        h.dispatcher_prompts()[1]
    );
    h.dispatcher_reply(2, DONE).await;
    let done = h.step(&task.id, "干活");
    assert_eq!(done.status, StepStatus::Completed);
    assert_eq!(done.result_summary.as_deref(), Some("做得不错"));
    assert_eq!(h.executor_sends().len(), 1, "没有重复发起");
}

/// 竞态守卫（分派者）：发起期间到达的整段方案不丢，照常落地。
#[tokio::test]
async fn events_arriving_during_send_are_not_lost_for_the_dispatcher() {
    let h = Harness::new();
    {
        let svc = h.svc.clone();
        let reply = plan(&[("s1", "干活", PROJECT_A, &[])]);
        h.launcher.on_send(Arc::new(move |req| {
            let Some(key) = req.pending_key.clone() else {
                return;
            };
            if req.agent_id != DISPATCHER {
                return;
            }
            assert!(svc.is_tracked(&key), "发起之前键就必须登记好");
            svc.on_events(&key, vec![text_event(&reply), complete_event()]);
        }));
    }
    let task = h.create(Tier::FullAuto).await;
    h.settle().await;
    assert_eq!(h.steps(&task.id).len(), 1, "发起期间到达的方案没有丢");
    assert_eq!(h.task(&task.id).status, TaskStatus::Active);
    assert_eq!(h.dispatcher_calls(), 1, "回音只等来一次，不重出方案");
}

/// 新会话用引擎预分配的临时键；续聊已有会话时带真实会话号、不带临时键。
#[tokio::test]
async fn new_sessions_carry_the_engine_assigned_pending_key() {
    let h = Harness::new();
    let (task, step, key) = h.start_single(Tier::FullAuto).await;
    let first = h.executor_sends()[0].clone();
    assert!(first.session_id.is_none());
    assert_eq!(first.pending_key.as_deref(), Some(key.as_str()));
    assert!(key.starts_with("pending-"));
    resolve(&h, &task.id, &key, "native-1").await;

    h.svc.interrupt_step(&step.id).await.unwrap();
    h.svc
        .advance_step(&step.id, "接着做", FollowUpSource::User)
        .await
        .unwrap();
    h.settle().await;
    let again = h.executor_sends()[1].clone();
    assert_eq!(
        again.session_id.as_deref(),
        Some("native-1"),
        "续聊真实会话"
    );
    assert_eq!(again.pending_key, None, "已有会话不再预分配临时键");
}

/// 工具的中间进度（长命令的流式输出）算进展：长命令一直在出东西就不会被
/// 看护标成「疑似卡住」。
#[tokio::test]
async fn tool_progress_counts_as_progress_for_the_caretaker() {
    let h = Harness::new();
    h.svc
        .set_settings(CcSettings {
            stuck_threshold_secs: 60,
            ..confirm_off()
        })
        .unwrap();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    h.push(
        &key,
        vec![
            TapEvent::ToolStart {
                name: "bash".into(),
            },
            TapEvent::ToolProgress {
                name: "bash".into(),
            },
        ],
    );
    // 一条跑了三段、每段都有输出的长命令（单段间隔小于阈值，总时长远超）。
    for _ in 0..3 {
        h.clock.advance_secs(50);
        h.push(
            &key,
            vec![TapEvent::ToolProgress {
                name: "bash".into(),
            }],
        );
        h.tick().await;
    }
    let step = h.step(&task.id, "干活");
    assert!(!step.suspected_stuck, "持续有输出的长命令不算卡住");
    assert_eq!(step.attention, Attention::None);
    assert_eq!(step.status, StepStatus::Running);
    assert!(h.launcher.aborts().is_empty());
}

// ── 沿用会话的接回与首轮说明（v0.10.3 需求10，确认42 / 46 / 47）─────────────

/// 一个任务：批次 1 的第 1 步真流程做完（真实会话号 native-done-1、任务已完成），再安排
/// 批次 2：第 2 步写 "session": 1 沿用第 1 步的会话（方案落地抄会话与来源，依赖已满足）。
async fn task_with_inheriting_step(h: &Harness) -> (Task, Step) {
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    // 真实会话号落库（沿用那步抄的就是它）。
    resolve(&h, &task.id, &key, "native-done-1").await;
    let n = finish_turn(&h, &key, "装好了\nSTEP_RESULT: done").await;
    h.dispatcher_reply(n, DONE).await; // 复核通过，任务「已完成」
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Completed);
    assert_eq!(
        h.step(&task.id, "干活").session_id.as_deref(),
        Some("native-done-1")
    );

    // 安排批次 2：分派者的批次方案里第 2 步写 "session": 1。
    let me = std::sync::Arc::clone(&h.svc);
    let id = task.id.clone();
    let adding = tokio::spawn(async move { me.add_batch(&id, "接着前面的做").await });
    h.await_dispatcher(3).await;
    let plan_json = format!(
        "{{\"title\": \"登录功能\", \"steps\": [{{\"id\": \"s2\", \"title\": \"接着改\", \"instruction\": \"执行：接着改\", \"project\": \"{PROJECT_A}\", \"depends_on\": [], \"session\": 1}}]}}"
    );
    h.dispatcher_reply(3, &plan_json).await;
    let _ = adding.await;
    let step = h.step(&task.id, "接着改");
    let first = h.step(&task.id, "干活");
    assert_eq!(
        step.session_from.as_deref(),
        Some(first.id.as_str()),
        "落地记下沿用来源"
    );
    assert_eq!(
        step.session_id.as_deref(),
        first.session_id.as_deref(),
        "会话号抄被沿用那步的"
    );
    // 新批次停待确认（v0.10.3 集中测试 P-3）：要不要「开始执行」由调用方按自己的场景定。
    (task, step)
}

/// 第一轮按会话号接回（不开新会话），指令附「这个会话之前做的是第 N 步」；日志与时间线对得上。
#[tokio::test]
async fn an_inheriting_step_resumes_the_copied_session_with_the_inherit_note() {
    let h = Harness::new();
    let (task, step) = task_with_inheriting_step(&h).await;
    // 新批次停待确认（P-3）：人确认后才接着跑。
    h.svc.start_task(&task.id).await.unwrap();
    h.tick().await;
    until(|| h.executor_sends().len() >= 2).await;
    let sends = h.executor_sends();
    let sent = sends.last().expect("沿用那步的发送");
    assert_eq!(
        sent.session_id.as_deref(),
        Some("native-done-1"),
        "第一轮按抄来的会话号接回（同一条会话往下记），不开新会话"
    );
    assert!(sent.pending_key.is_none());
    assert!(
        sent.message.contains("这个会话之前做的是第 1 步「干活」"),
        "首轮说明写明沿的是谁：{}",
        sent.message
    );
    assert!(
        sent.message.contains("现在是新的一步「接着改」"),
        "{}",
        sent.message
    );
    assert!(
        !sent.message.contains("上一轮执行没有做完"),
        "不是「重新执行」那句"
    );
    // 时间线的开头一句（应用日志那一行走 log::info!，测试环境不落盘，不在这里断言）。
    let texts = h.texts();
    assert!(
        texts
            .iter()
            .any(|t| t.contains("沿用第 1 步「干活」的会话")),
        "时间线有这一句：{texts:?}"
    );
    let _ = task;
    let _ = step;
}

/// 被沿用那一步还在跑：这一步等它停下才开始（验收 6）；停下来之后下一轮巡检照常领租约。
#[tokio::test]
async fn an_inheriting_step_waits_until_the_source_session_is_free() {
    let h = Harness::new();
    let (task, _) = task_with_inheriting_step(&h).await;
    // 第 1 步「还在跑」（有人点了重试）：沿用那步不领租约。先摆好再确认开跑——
    // 新批次停待确认（P-3），人点「开始执行」巡检才推进。
    let mut running = h.step(&task.id, "干活");
    running.status = StepStatus::Running;
    running.lease_token = Some("lease-src".into());
    running.lease_at = Some(BASE_MS);
    running.started_at = Some(BASE_MS);
    running.last_progress_at = Some(BASE_MS);
    h.write_step(&running);
    h.svc.start_task(&task.id).await.unwrap();
    h.tick().await;
    let waiting = h.step(&task.id, "接着改");
    assert_eq!(
        waiting.status,
        StepStatus::Ready,
        "依赖满足但不领租约：被沿用的会话还有一轮在跑"
    );
    assert_eq!(
        h.executor_sends().len(),
        1,
        "没有新的一轮（第 1 条是批次 1 的）"
    );

    // 跑完停了：下一轮巡检照常派。
    let mut stopped = running;
    stopped.status = StepStatus::Completed;
    stopped.lease_token = None;
    stopped.lease_at = None;
    stopped.finished_at = Some(2_000);
    h.write_step(&stopped);
    h.tick().await;
    let started = h.step(&task.id, "接着改");
    assert_eq!(started.status, StepStatus::Running, "等到了，开始");
    until(|| h.executor_sends().len() >= 2).await;
    assert_eq!(
        h.executor_sends().last().unwrap().session_id.as_deref(),
        Some("native-done-1")
    );
}

/// 人在会话页发话算给最新的那一步（确认47）：同一条会话上第 2 步（最新）停着，续的是第 2 步。
#[tokio::test]
async fn user_speech_on_a_shared_session_belongs_to_the_latest_step() {
    let h = Harness::new();
    let (task, _) = task_with_inheriting_step(&h).await;
    // 沿用那步也摆成「已打断」（停着）：同一条会话上它是最新的一步。
    let mut interrupted = h.step(&task.id, "接着改");
    interrupted.status = StepStatus::Interrupted;
    interrupted.session_id = Some("native-done-1".into());
    h.write_step(&interrupted);
    // 发话归属：查会话归谁（resume_step_on_user_message 的同一条查询）。
    let found = h
        .store
        .find_step_by_session("native-done-1")
        .unwrap()
        .unwrap();
    assert_eq!(found.id, interrupted.id, "算给最新的那一步，不是第 1 步");
    // 续跑路径：人在会话页发话，第 2 步继续执行（第 1 步的记录不动）。
    let key = "native-done-1".to_string();
    h.svc.resume_step_on_user_message(key).await.unwrap();
    let resumed = h.step(&task.id, "接着改");
    assert_eq!(
        resumed.status,
        StepStatus::Running,
        "发话让最新停着的一步继续"
    );
    assert_eq!(
        h.step(&task.id, "干活").status,
        StepStatus::Completed,
        "第 1 步的记录不动"
    );
}

/// 需求3 第 3 件（乙方向，验收 5'）：复核轮里允许交「放出来」这类不改方案的小动作——
/// 结论对象带一个可选的 release 数组（写步骤序号 / id），引擎把暂缓中的步骤放回排队中。
/// 12-20 夜「等它完成我来放行」的承诺从此有兑现的路。
#[tokio::test]
async fn a_review_verdict_can_release_paused_steps() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    // 第二步已暂缓：等第 1 步复核完再放出来。
    let s2 = h
        .svc
        .append_step(
            &task.id,
            &crate::command_center::step_edits::NewStepContent {
                title: "打包".into(),
                instruction: "执行：打包".into(),
                project: PROJECT_A.into(),
                agent_id: None,
                provider: None,
                model: None,
                session_from: None,
            },
            None,
        )
        .await
        .unwrap();
    let paused = h.svc.hold_step(&s2.id).await.unwrap();
    assert_eq!(paused.status, StepStatus::Paused);

    let n = finish_turn(&h, &key, "干完了\nSTEP_RESULT: done").await;
    h.dispatcher_reply(
        n,
        r#"{"verdict": "done", "note": "做得不错", "release": ["2"]}"#,
    )
    .await;
    let done = h.step(&task.id, "干活");
    assert_eq!(done.status, StepStatus::Completed);
    // 放行兑现了：第 2 步回到排队中（带时间线一句），不再永远挂着「已暂缓」。
    let released = h.step(&task.id, "打包");
    assert_eq!(released.status, StepStatus::Queued);
    assert!(h.has_event("放了出来"), "{}", h.texts().join(" | "));
}

/// 需求3 批次07（2026-12-26 收口LM 复核）：分派者照考卷例子写**数字** `"release": [2]`，引擎也要把
/// 暂缓中的步骤放回排队中——旧口径 release 是普通 `Vec<String>`，遇到整数整份解析失败、追问一遍，
/// 暂缓的步骤就一直挂着，要用户提醒才手动放出。数字与字符串同一结果，且不追问。
#[tokio::test]
async fn a_numeric_release_in_the_verdict_releases_paused_steps() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    let s2 = h
        .svc
        .append_step(
            &task.id,
            &crate::command_center::step_edits::NewStepContent {
                title: "打包".into(),
                instruction: "执行：打包".into(),
                project: PROJECT_A.into(),
                agent_id: None,
                provider: None,
                model: None,
                session_from: None,
            },
            None,
        )
        .await
        .unwrap();
    let paused = h.svc.hold_step(&s2.id).await.unwrap();
    assert_eq!(paused.status, StepStatus::Paused);

    let n = finish_turn(&h, &key, "干完了\nSTEP_RESULT: done").await;
    h.dispatcher_reply(
        n,
        r#"{"verdict": "done", "note": "做得不错", "release": [2]}"#,
    )
    .await;
    let done = h.step(&task.id, "干活");
    assert_eq!(done.status, StepStatus::Completed);
    // 放行兑现了：第 2 步回到排队中；一次就认、没有追问（对话里只有 dispatch / review 两轮）。
    let released = h.step(&task.id, "打包");
    assert_eq!(
        released.status,
        StepStatus::Queued,
        "数字 release 没放出来：{}",
        h.texts().join(" | ")
    );
    assert!(h.has_event("放了出来"), "{}", h.texts().join(" | "));
    let transcript = h.svc.dispatcher_transcript(&task.id).unwrap();
    assert_eq!(
        kinds(&transcript),
        vec!["dispatch", "review"],
        "数字 release 照抄考卷就该一次过，不该追问"
    );
}

/// 需求3 批次07：结论 JSON 解析不了时，追问的那张考卷带「哪个字段、什么原因」（serde 的原话、前面点
/// 字段）——不再只说「不是要求的 JSON 对象」让分派者猜。
#[tokio::test]
async fn an_unparseable_review_is_reasked_with_the_field_reason() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    let n = finish_turn(&h, &key, "STEP_RESULT: done").await;
    h.dispatcher_reply(n, r#"{"verdict": "done", "note": 123}"#)
        .await;
    h.dispatcher_reply(n + 1, DONE).await;
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Completed);
    let transcript = h.svc.dispatcher_transcript(&task.id).unwrap();
    assert_eq!(kinds(&transcript), vec!["dispatch", "review", "review"]);
    let corrective = &transcript[2].prompt;
    assert!(
        corrective.contains("上一次回复不是要求的 JSON 对象"),
        "{corrective}"
    );
    assert!(
        corrective.contains("note: invalid type: integer `123`, expected a string"),
        "追问要点名是哪个字段、什么原因：{corrective}"
    );
}

/// 需求3 第 4 件-⑦（验收 8）：引擎自己要求的中止（人打断）以出错收场到达时——
/// 这一步是「停住」不是「失败」，不再记「执行中途出错：未知原因」。
/// 12-20 夜：打断之后步骤被标成「失败：未知原因」，下游被「上游失败」挡住。
#[tokio::test]
async fn an_engine_requested_abort_arriving_as_an_error_stops_not_fails() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    // 引擎自己要求了中止（人打断 / 跳过 / 取消那一刻已标记），收场却以出错到达
    //（运行时把被中止的一轮报成出错）——打断与出错撞在同一个收场里。
    h.push(&key, vec![text_event("做了一半")]);
    h.svc.mark_abort_requested(&key);
    fail_turn(&h, &key, "上下文太长");
    h.tick().await;
    let stopped = h.step(&task.id, "干活");
    assert_eq!(
        stopped.status,
        StepStatus::Interrupted,
        "打断是「停住」，不是「执行中途出错」"
    );
    assert_eq!(stopped.error, None, "不写「未知原因」式的错误");
    assert_eq!(stopped.attention, Attention::None);
    assert!(!h.has_event("执行中途出错"), "{}", h.texts().join(" | "));
    assert!(h.handle_sends().is_empty(), "不请主会话处置");
}

/// 人停的（会话页点了停止）以出错收场到达：同样是「停住」，不标「失败」。
#[tokio::test]
async fn a_user_stop_arriving_as_an_error_stops_not_fails() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    h.push(&key, vec![text_event("做了一半")]);
    h.svc.note_user_abort(&key);
    fail_turn(&h, &key, "上下文太长");
    h.tick().await;
    let stopped = h.step(&task.id, "干活");
    assert_eq!(stopped.status, StepStatus::Interrupted);
    assert!(!h.has_event("已标记为失败"), "{}", h.texts().join(" | "));
}

/// v0.10.3 需求33 (f)：指挥台任务步骤的执行者会话是**引擎直起的常规会话**——步骤发起时
/// 引擎向接缝（[`TurnLauncher`]）要的是一个**新会话**（`session_id` 为空、带预分配的临时键）、
/// 执行者是步骤自己的智能体、消息是步骤指令——与界面发送走同一条装配路径
/// （`commands/command_center_launcher.rs` 的 `HubLauncher::send` → `chat::send_message_as`），
/// 不经 pi-subagents 的后台派生。D5 排查报告的影响面一节曾把 dispatcher 目录下的异步 run 记录当成
/// 「指挥台派发走后台派生」的证据——那是分派者模型自己调 subagent 工具的痕迹，不是步骤
/// 发起路径。隔离复现：假接缝记下每一次发起；指挥台源码里没有任何 subagent / bg_wait 引用。
#[tokio::test]
async fn step_executor_is_launched_as_its_own_session_not_via_subagent() {
    let h = Harness::new();
    let (task, step, key) = h.start_single(Tier::FullAuto).await;
    let sends = h.launcher.sends();
    // 第一次发起 = 分派者出方案（分派者自己的会话）；第二次 = 步骤执行者（新会话）。
    let executor_send = sends
        .iter()
        .find(|r| r.agent_id != DISPATCHER)
        .expect("步骤执行者的发起");
    assert_eq!(executor_send.agent_id, EXECUTOR, "执行者是步骤自己的智能体");
    assert_eq!(
        executor_send.session_id, None,
        "执行者第一轮是新会话，由引擎直起"
    );
    assert!(
        executor_send
            .pending_key
            .as_deref()
            .is_some_and(|k| k.starts_with("pending-")),
        "新会话的临时键由引擎预分配：{:?}",
        executor_send.pending_key
    );
    assert_eq!(executor_send.project_path, PROJECT_A, "落在步骤的项目里");
    assert!(
        executor_send.message.contains("干活"),
        "消息是步骤指令：{}",
        executor_send.message
    );
    assert_eq!(
        key,
        h.launcher.key_of_send(2).unwrap(),
        "步骤会话键 = 这次发起回来的键"
    );
    assert_eq!(step.status, StepStatus::Running);
    let _ = task;

    // 代码路径：指挥台源码与它的运行时适配器里没有 subagent / bg_wait 的影子。
    let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut offending = Vec::new();
    for (rel, is_dir) in [
        ("command_center", true),
        ("commands/command_center_launcher.rs", false),
        ("commands/command_center.rs", false),
    ] {
        let path = src.join(rel);
        let files: Vec<std::path::PathBuf> = if is_dir {
            let mut out = Vec::new();
            collect_rs_files(&path, &mut out);
            out
        } else if path.exists() {
            vec![path]
        } else {
            Vec::new()
        };
        for file in files {
            let text = std::fs::read_to_string(&file).unwrap();
            for (n, line) in text.lines().enumerate() {
                let code = line.trim_start();
                if code.starts_with("//") {
                    continue;
                }
                if code.contains("subagent") || code.contains("bg_wait") {
                    offending.push(format!("{}:{}", file.display(), n + 1));
                }
            }
        }
    }
    assert!(
        offending.is_empty(),
        "指挥台的步骤发起路径不该引用 subagent：{offending:?}"
    );
}

/// 递归收集 .rs 文件，跳过 `tests` 目录（测试代码里允许提到 subagent 这个词）。
fn collect_rs_files(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
    for entry in std::fs::read_dir(dir).unwrap().flatten() {
        let path = entry.path();
        if path.is_dir() {
            if path.file_name().is_some_and(|n| n == "tests") {
                continue;
            }
            collect_rs_files(&path, out);
        } else if path.extension().is_some_and(|e| e == "rs") {
            out.push(path);
        }
    }
}
