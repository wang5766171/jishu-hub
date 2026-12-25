//! v0.10.3 需求2 批次06：主会话出的提问卡要真的**过事件门**到达界面（合版前走查 · 修复轮新发现-1）。
//!
//! 以前事件门对引擎私下问主会话的三种轮次（relay / ask / handle）整轮 `Hidden => Vec::new()`，
//! `InteractionRequest` 也在其中——卡在界面上一张都看不到，用户只能在引擎超时窗口过后被当成「没答」；
//! B1 的单测直接往引擎塞 TapEvent、再手工往登记簿记一条，绕过了门。这里的用例一律走真实的门
//! （[`Harness::push_through_gate`]：过门 → 发界面的那份照 `tauri_event_emitter` 记进登记簿）。

use super::support::*;
use crate::agent::normalized::{NormalizedEvent, TurnEndReason};
use crate::command_center::model::*;
use crate::command_center::EngineTurnView;

/// 搭一个「处置轮正等着主会话回话」的现场（人工审核档）：步骤受阻 → 分派者复核判 blocked → 引擎请分派者处置。
/// 返回处置轮的会话键。处置轮不排回话（主会话「正在想」）。
async fn handle_turn_waiting_for_the_lead() -> (Harness, String) {
    let h = Harness::new();
    h.launcher.script_handle(vec![None]);
    let (_task, _, key) = h.start_single(Tier::ManualReview).await;
    let review = super::auto_handle::block_step(&h, &key).await;
    let review_key = h.dispatcher_key(review).await;
    h.push(
        &review_key,
        vec![
            text_event(super::auto_handle::BLOCKED_VERDICT),
            complete_event(),
        ],
    );
    until(|| h.handle_sends().len() == 1).await;
    let handle_key = h.handle_key(1).await;
    assert_eq!(
        h.svc.engine_turn_view(&handle_key),
        EngineTurnView::Hidden,
        "处置轮是藏着的轮次"
    );
    (h, handle_key)
}

/// R2F-1（验收 1、2）：处置轮里主会话出的提问卡到达界面；同一轮的思考 / 文字 / 工具流水照旧一条都不刷；
/// 出过卡的那一轮收场时，收场也到达界面（界面靠它关掉卡起的那条流）、登记簿随之销掉这一场会话的卡；
/// 引擎这边照常收到全部事件（门只管发不发界面）。
#[tokio::test]
async fn the_lead_question_card_reaches_the_page_through_the_gate_in_a_hidden_engine_turn() {
    let (h, handle_key) = handle_turn_waiting_for_the_lead().await;

    // 这一批像真实运行时：先思考、调工具、再出卡。
    let reached = h.push_through_gate(
        &handle_key,
        vec![
            thinking_delta(),
            text_delta("{\"action\": "),
            tool_use_start("read"),
            question_card("ask-1", "这步要个口令，你定", &[("go", "按建议做")]),
        ],
    );
    assert_eq!(
        event_kinds(&reached),
        ["interaction_request"],
        "只有提问卡到达界面：思考 / 文字 / 工具流水照旧藏着"
    );
    // 登记簿记上了这一张（引擎「等用户」看的就是它）——不再是用例手工塞的。
    let pending = crate::acp_runtime::pending_prompts::list(&handle_key);
    assert_eq!(pending.len(), 1, "登记簿记上了到达界面的那张卡");
    assert_eq!(pending[0].event.event_type(), "interaction_request");
    assert!(h.svc.lead_turn_asked(&handle_key), "这一轮出过卡");
    assert!(
        !h.svc.ui_followable_turn(&handle_key, true),
        "界面仍不接这条流（没有可看的中间事件）"
    );

    // 用户答了：答复写回进行中的那一轮（`chat::respond_chat_interaction` 那条路做的事）。
    h.svc.note_interaction_answered(&handle_key, "ask-1");
    crate::acp_runtime::pending_prompts::remove(&handle_key, "ask-1");

    // 主会话回话、收场：收场到达界面，写给引擎的文字照旧不刷；登记簿随收场销掉这一场会话的卡。
    let reached = h.push_through_gate(
        &handle_key,
        vec![
            text_delta("{\"action\": \"instruct\"}"),
            turn_complete(TurnEndReason::Complete),
        ],
    );
    assert_eq!(
        event_kinds(&reached),
        ["turn_complete"],
        "出过卡的那一轮：收场到达界面，文字照旧不刷"
    );
    assert!(crate::acp_runtime::pending_prompts::list(&handle_key).is_empty());
    h.settle().await;
}

/// R2F-2（验收 2、3）：没出卡的处置轮一条都不发界面——**连收场也不发**（界面没有为它起过流，发了只会给
/// 每一次引擎私下问主会话都记一笔「回复完成」）；登记簿空；处置照常消化。
#[tokio::test]
async fn a_hidden_engine_turn_without_a_card_sends_nothing_to_the_page_including_its_end() {
    let h = Harness::new();
    h.launcher.script_handle(vec![None]);
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    let review = super::auto_handle::block_step(&h, &key).await;
    let review_key = h.dispatcher_key(review).await;
    h.push(
        &review_key,
        vec![
            text_event(super::auto_handle::BLOCKED_VERDICT),
            complete_event(),
        ],
    );
    until(|| h.handle_sends().len() == 1).await;
    let handle_key = h.handle_key(1).await;
    assert_eq!(h.svc.engine_turn_view(&handle_key), EngineTurnView::Hidden);

    let reached = h.push_through_gate(
        &handle_key,
        vec![
            thinking_delta(),
            text_delta(super::auto_handle::INSTRUCT),
            turn_complete(TurnEndReason::Complete),
        ],
    );
    assert!(reached.is_empty(), "没出卡的处置轮：连收场都不发界面");
    assert!(!h.svc.lead_turn_asked(&handle_key));
    assert!(crate::acp_runtime::pending_prompts::list(&handle_key).is_empty());
    h.settle().await;
    // 引擎这边照常消化了回话：全托管下按答复补了一句话、步骤接着跑。
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Running);
    assert!(h.executor_sends().len() > 1);
}

/// R2F-5：卡和这一轮的收场落在同一批里（比如刚出卡就被停掉）——两张都到达界面：收场发不发要看**这一批里**
/// 的卡，不能在卡记进追踪之前就判「没出过」。登记簿先记卡、随收场销掉，最后是空的（引擎下一轮不会误以为
/// 卡还挂着）。
#[tokio::test]
async fn a_card_and_its_turn_end_in_the_same_batch_both_reach_the_page() {
    let (h, handle_key) = handle_turn_waiting_for_the_lead().await;
    let reached = h.push_through_gate(
        &handle_key,
        vec![
            question_card("ask-1", "这步要个口令，你定", &[]),
            turn_complete(TurnEndReason::Aborted),
        ],
    );
    assert_eq!(
        event_kinds(&reached),
        ["interaction_request", "turn_complete"],
        "卡和它的收场都到达界面，顺序不变"
    );
    assert!(
        crate::acp_runtime::pending_prompts::list(&handle_key).is_empty(),
        "收场销掉这场会话的卡"
    );
    h.settle().await;
}

/// R2F-3：放行口径的单一来源——三种轮次 × 各类事件的对照表（事件门只调它）。
#[test]
fn engine_turn_view_decides_what_reaches_the_page() {
    let text = text_delta("x");
    let thinking = thinking_delta();
    let tool = tool_use_start("read");
    let card = question_card("q", "用哪个", &[]);
    let complete = turn_complete(TurnEndReason::Complete);
    let aborted = turn_complete(TurnEndReason::Aborted);
    let approval = NormalizedEvent::ApprovalRequest {
        request_id: "a".into(),
        approval_kind: crate::agent::normalized::ApprovalKind::Command,
        payload: serde_json::Value::Null,
    };

    // 不是引擎的轮次：一切照常。
    for (asked, event) in [
        (false, &text),
        (false, &card),
        (true, &complete),
        (false, &approval),
    ] {
        assert!(
            EngineTurnView::NotEngine.event_reaches_ui(asked, event),
            "人在说话的轮次放行 {event:?}"
        );
    }
    // 出方案的轮次：思考、工具、回合起落发界面；写给引擎的文字不发；卡照常到界面。
    for event in [&thinking, &tool, &complete, &card, &approval] {
        assert!(
            EngineTurnView::PlanVisible.event_reaches_ui(false, event),
            "出方案轮次放行 {event:?}"
        );
    }
    assert!(!EngineTurnView::PlanVisible.event_reaches_ui(false, &text));
    assert!(!EngineTurnView::PlanVisible
        .event_reaches_ui(false, &NormalizedEvent::Message { content: vec![] }));

    // 藏着的轮次（复核 / 裁决 / 转述 / 处置）：中间事件一条都不刷；审批卡也不放行（那是主会话自己的工具
    // 要权限，不是它把事带到你面前，B1 的口径）。
    for event in [&text, &thinking, &tool, &approval] {
        assert!(
            !EngineTurnView::Hidden.event_reaches_ui(false, event),
            "藏着的轮次不刷 {event:?}"
        );
        assert!(!EngineTurnView::Hidden.event_reaches_ui(true, event));
    }
    // 提问卡：出没出过卡都放行。
    assert!(EngineTurnView::Hidden.event_reaches_ui(false, &card));
    assert!(EngineTurnView::Hidden.event_reaches_ui(true, &card));
    // 收场：只有出过卡的轮次才发。
    assert!(
        !EngineTurnView::Hidden.event_reaches_ui(false, &complete),
        "没出卡的轮次连收场都不发"
    );
    assert!(!EngineTurnView::Hidden.event_reaches_ui(false, &aborted));
    assert!(EngineTurnView::Hidden.event_reaches_ui(true, &complete));
    assert!(EngineTurnView::Hidden.event_reaches_ui(true, &aborted));
}

/// R2F-4 读源码守卫：① 事件门对藏着的轮次不再自己写分支——发不发界面只问
/// `EngineTurnView::event_reaches_ui`（单一来源），门里不得再出现 `EngineTurnView::Hidden`；
/// ② 运行时发界面的入口（`tauri_event_emitter`）照旧先过门、再把**门放行的那份**记进登记簿；
/// ③ 测试里镜像这一步的 `Harness::push_through_gate` 与 ② 同一个顺序——两边不能各自漂（漂了，
/// 「单测绕过门」就会悄悄回来）。
#[test]
fn the_gate_asks_the_single_source_and_the_emitter_records_what_the_gate_lets_through() {
    fn body_of<'a>(source: &'a str, signature: &str) -> &'a str {
        let start = source
            .find(signature)
            .unwrap_or_else(|| panic!("源码里找不到 {signature}"));
        let end = start + source[start..].find("\n}\n").expect("函数的收尾");
        &source[start..end]
    }

    // ① 门
    let gate_src = include_str!("../../commands/command_center_launcher.rs").replace("\r\n", "\n");
    let gate = body_of(&gate_src, "pub(crate) fn command_center_gate(");
    assert!(
        gate.contains("let asked = svc.lead_turn_asked(session_key)"),
        "门要在交给引擎之前看这一轮出没出过卡"
    );
    assert!(
        gate.contains("engine_view.event_reaches_ui(asked, event)"),
        "门发不发界面只问 EngineTurnView::event_reaches_ui"
    );
    assert!(
        !gate.contains("EngineTurnView::Hidden"),
        "门不得再对藏着的轮次自己写分支（以前是 `Hidden => Vec::new()`，提问卡就是这么被藏掉的）"
    );
    assert!(
        gate.find("let asked =").unwrap() < gate.find("svc.on_events(").unwrap(),
        "「出没出过卡」要在交给引擎之前判：引擎收到收场可能当场换新一轮的追踪"
    );

    // ② 运行时发界面的入口
    let runtime_src = include_str!("../../acp_runtime/mod.rs").replace("\r\n", "\n");
    let emitter = body_of(&runtime_src, "pub fn tauri_event_emitter(");
    let gate_at = emitter
        .find("pass_event_gate(events, session_id)")
        .expect("发界面之前先过门");
    let observe_at = emitter
        .find("pending_prompts::observe(&agent_id, session_id, &kept)")
        .expect("把门放行的那份记进登记簿");
    assert!(gate_at < observe_at, "先过门、再记登记簿");

    // ③ 测试里镜像的同一步
    let support_src = include_str!("support.rs").replace("\r\n", "\n");
    let harness = body_of(&support_src, "pub fn push_through_gate(");
    let gate_at = harness
        .find("(self.gate)(&events, session_key)")
        .expect("先过真实的门");
    let observe_at = harness
        .find("pending_prompts::observe(\"dispatcher-agent\", session_key, &kept)")
        .expect("再记登记簿");
    assert!(gate_at < observe_at, "镜像与运行时同一个顺序");
}
