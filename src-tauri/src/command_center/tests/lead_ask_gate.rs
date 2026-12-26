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

// ── v0.10.3 需求2 批次07：机枢代送的回合（完成汇报 / 停下转告 / 排队话 / 交回重试）开始 / 结束各发一条
// 显式事件，界面据此接流 / 补读（2026-12-26 08:37 完成汇报那一轮在开着的页面上看不见：页面不在那条会话上，
// `agent-event` 整串落地即丢，回来看到的是旧缓存）────────────────────────────────────────────────

// `HubTurnEnd` 不在 `command_center` 的转出表里（非测试构建没有使用者，cargo check 报 unused_imports——收口M 对账）；
// 测试从 service 直接取，与 per_step / steer_queue / support 取 service 其它类型的写法一致。
use crate::command_center::service::HubTurnEnd;
use crate::command_center::LeadMessageKind;

/// 把分派者的临时键解析成真实会话号（与 `steer_queue` 同款）。
async fn resolve_lead(h: &Harness, pending: &str, real: &str) {
    h.push(
        pending,
        vec![TapEvent::SessionResolved {
            native_id: real.to_string(),
        }],
    );
    h.tick_now().await;
    assert!(h.svc.is_tracked(real), "真实会话号也认得");
}

/// 搭一个「引擎正问着分派者出方案」的现场，返回 (夹具, 任务号)（排队话 / 登记用例用）。
async fn lead_waiting_for_a_plan_turn(lead: &str) -> (Harness, String) {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    let pending = h.dispatcher_key(1).await;
    resolve_lead(&h, &pending, lead).await;
    (h, task.id)
}

/// R2G-1（验收 1）：三条路都带着路名经接入层送出——完成汇报 `CompletionReport`、排队话冲队列
/// `QueuedMessage`、停下转告 `StopReport`；接入层按路名登记代送回合、发开始事件（R2G-3 守卫读源码）。
#[tokio::test]
async fn hub_sent_turns_carry_their_path_on_every_route() {
    // ① 完成汇报：任务 Done → 巡检把引子送进主会话。
    let h = Harness::new();
    h.set_dispatch_timeout(60);
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    let n = h.dispatcher_calls() + 1;
    h.push(
        &key,
        vec![text_event("建好了\nSTEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.dispatcher_reply(n, r#"{"verdict": "done", "note": "建好了"}"#)
        .await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Done);
    h.store
        .set_task_dispatcher_session(&task.id, "lead-r2g")
        .expect("落主会话号");
    h.script_lead_replies(vec![Some("任务做完啦")]);
    h.tick_now().await;
    h.settle().await;
    let kinds = h.lead_message_kinds();
    assert_eq!(
        kinds,
        vec![LeadMessageKind::CompletionReport],
        "完成汇报那条路带 CompletionReport：{kinds:?}"
    );

    // ② 排队话冲队列：引擎问着的那一轮收场，人排在主会话里的话按正常路径送出。
    let lead2 = "01a22e2e-lead-r2g-0000-000000000001";
    let (h2, _task2) = lead_waiting_for_a_plan_turn(lead2).await;
    let _ = h2.svc.queue_lead_steer(lead2, "先别跑测试").expect("排队");
    h2.dispatcher_reply(1, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    until(|| !h2.lead_messages().is_empty()).await;
    assert_eq!(
        h2.lead_message_kinds(),
        vec![LeadMessageKind::QueuedMessage],
        "排队话那条路带 QueuedMessage"
    );

    // ③ 停下转告：步骤受阻 → 复核判 blocked → 处置轮「交给人」→ 任务停在「需要你处理」→ 巡检请主会话说明。
    let h3 = Harness::new();
    let (task3, _step, key3) = h3.start_single(Tier::FullAuto).await;
    let n3 = h3.dispatcher_calls() + 1;
    h3.push(
        &key3,
        vec![
            text_event("卡住了\nSTEP_RESULT: blocked — 需要口令"),
            complete_event(),
        ],
    );
    h3.tick_now().await;
    h3.dispatcher_reply(n3, r#"{"verdict": "blocked", "note": "执行者要一个口令", "rework_instruction": "", "question": "用哪个口令"}"#)
        .await;
    let handle_key = h3.handle_key(1).await;
    h3.push(
        &handle_key,
        vec![
            text_event(r#"{"action": "escalate", "reason": "要用户给口令"}"#),
            complete_event(),
        ],
    );
    h3.settle().await;
    assert_eq!(h3.task(&task3.id).status, TaskStatus::Attention);
    h3.store
        .set_task_dispatcher_session(&task3.id, "lead-r2g-3")
        .expect("落主会话号");
    h3.tick_now().await;
    h3.settle().await;
    assert_eq!(
        h3.lead_message_kinds(),
        vec![LeadMessageKind::StopReport],
        "停下转告那条路带 StopReport"
    );
}

/// R2G-2（验收 2）：代送回合登记在主会话上；这一轮的收场过门时（真实的门）登记被取走、交出带「怎么结束的」
/// 的结束事件；不是收场的那一批不交；取过一次就没有了；话没发出去的取消交 `SendFailed`。
#[tokio::test]
async fn a_registered_hub_turn_is_handed_out_when_its_turn_end_passes_the_gate() {
    let lead = "01a22e2e-lead-r2g-0000-000000000002";
    let (h, task_id) = lead_waiting_for_a_plan_turn(lead).await;
    h.dispatcher_reply(1, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    h.settle().await;
    let announce = |events: &[NormalizedEvent]| {
        crate::commands::command_center::hub_turn_end_announcements(&h.svc, events, lead)
    };

    // 登记前：这个会话上没有代送回合，收场过门什么都不交。
    let reached = h.push_through_gate(
        lead,
        vec![
            text_delta("人的一句话"),
            turn_complete(TurnEndReason::Complete),
        ],
    );
    assert_eq!(event_kinds(&reached), ["text_delta", "turn_complete"]);
    assert!(announce(&[turn_complete(TurnEndReason::Complete)]).is_empty());

    let turn = h
        .svc
        .begin_hub_turn(lead, &task_id, LeadMessageKind::CompletionReport);
    assert_eq!(turn.turn_no, 1, "第一个代送回合是 #1");
    assert_eq!(h.svc.active_hub_turn(lead).as_ref(), Some(&turn));
    // 中间事件过门（没有收场）：不交，登记还在。
    let _ = h.push_through_gate(lead, vec![text_delta("简报的回答")]);
    assert!(
        announce(&[text_delta("简报的回答")]).is_empty(),
        "没有收场不交"
    );
    assert_eq!(
        h.svc.active_hub_turn(lead).as_ref(),
        Some(&turn),
        "登记还在"
    );
    // 收场过门（门外层判这一批里有收场）：取走、交出结束事件（同一个回合号）；再交一次就没有了。
    let batch = vec![
        text_delta("简报的回答"),
        turn_complete(TurnEndReason::Complete),
    ];
    let _ = h.push_through_gate(lead, batch.clone());
    let mut ended = announce(&batch);
    assert_eq!(ended.len(), 1, "一批收场交一条结束事件");
    let ended = ended.remove(0);
    assert_eq!(ended.turn, turn);
    assert_eq!(ended.reason, HubTurnEnd::TurnComplete);
    assert!(h.svc.active_hub_turn(lead).is_none(), "取过一次就没有了");
    assert!(announce(&batch).is_empty());

    // 再登记一个、按会话键取消（话没发出去）：交 SendFailed。
    let turn2 = h
        .svc
        .begin_hub_turn(lead, &task_id, LeadMessageKind::QueuedMessage);
    assert_eq!(turn2.turn_no, 2, "回合号只增不减");
    let cancelled = h.svc.cancel_hub_turn(lead).expect("取消交出结束事件");
    assert_eq!(cancelled.turn, turn2);
    assert_eq!(cancelled.reason, HubTurnEnd::SendFailed);
    assert!(h.svc.active_hub_turn(lead).is_none());
}

/// R2G-3（验收 3）：机枢代送回合的事件必到界面——读源码守卫：① 接入层送话那条唯一出口在拿到发言权之后、
/// 送出之前登记并发 `hub-turn-started`，话没发出去时取消并发 `hub-turn-ended`；② 事件门外层在门之后判收场、
/// 发 `hub-turn-ended`（门里没有 app）；③ 四条路都带路名；④ 前端应用级监听两条事件（跨端事件名逐字）。
#[test]
fn the_hub_turn_start_and_end_events_are_emitted_on_the_real_paths() {
    fn body_of<'a>(source: &'a str, signature: &str) -> &'a str {
        let start = source
            .find(signature)
            .unwrap_or_else(|| panic!("源码里找不到 {signature}"));
        let end = start + source[start..].find("\n}\n").expect("函数的收尾");
        &source[start..end]
    }

    // ① 接入层：登记 → 开始事件 → 送话；没发出去 → 取消 → 结束事件
    let lead_talk =
        include_str!("../../commands/command_center/lead_talk.rs").replace("\r\n", "\n");
    let deliver = body_of(
        &lead_talk,
        "pub(crate) async fn deliver_queued_lead_message(",
    );
    let begin_at = deliver
        .find("begin_hub_turn(")
        .expect("拿到发言权后登记代送回合");
    // 只认事件名、不认换行：rustfmt 会把 emit 拆成两行。
    let started_at = deliver.find("HUB_TURN_STARTED_EVENT").expect("发开始事件");
    let send_at = deliver.find("chat::send_message_as(").expect("送话");
    assert!(
        begin_at < started_at && started_at < send_at,
        "登记 → 开始事件 → 送话"
    );
    let err_branch = deliver
        .find("if let Err(error) = sent")
        .expect("送话失败分支");
    let cancel_at = deliver[err_branch..]
        .find("cancel_hub_turn(")
        .expect("没发出去取消登记")
        + err_branch;
    let ended_at = deliver[err_branch..]
        .find("HUB_TURN_ENDED_EVENT")
        .expect("没发出去发结束事件")
        + err_branch;
    assert!(cancel_at < ended_at, "取消 → 结束事件");
    assert!(
        deliver.contains("代送回合开始") && deliver.contains("代送回合结束"),
        "开始 / 结束各一行应用日志（§11）"
    );

    // ② 事件门外层：先过门、再判收场发结束事件
    let commands = include_str!("../../commands/command_center.rs").replace("\r\n", "\n");
    let setup = body_of(&commands, "pub(crate) fn setup(app: &AppHandle)");
    let gate_call = setup
        .find("let out = gate(events, session_key);")
        .expect("先过门");
    let announce = setup
        .find("hub_turn_end_announcements(&svc, events, session_key)")
        .expect("再判收场");
    let emit = setup
        .find("app_for_hub.emit(HUB_TURN_ENDED_EVENT")
        .expect("发结束事件");
    assert!(
        gate_call < announce && announce < emit,
        "过门 → 判收场 → 发结束事件"
    );
    let announcements = body_of(&lead_talk, "pub(crate) fn hub_turn_end_announcements(");
    assert!(
        announcements.contains("svc.hub_turn_ended_by_turn_complete(session_key)"),
        "结束事件只认登记着的代送回合"
    );
    let check = announcements
        .find("NormalizedEvent::TurnComplete { .. })")
        .expect("这一批里找收场");
    let hand_out = announcements
        .find("svc.hub_turn_ended_by_turn_complete(session_key)")
        .expect("交出");
    assert!(
        check < hand_out,
        "没有收场就不交（判在门外的纯函数里，门本身不改）"
    );

    // ③ 四条路都带路名
    let completion = include_str!("../completion.rs").replace("\r\n", "\n");
    assert!(
        completion.contains("LeadMessageKind::CompletionReport, vec![message])"),
        "完成汇报"
    );
    assert!(
        completion.contains("LeadMessageKind::StopReport, vec![message])"),
        "停下转告"
    );
    let lead_queue = include_str!("../service/lead_queue.rs").replace("\r\n", "\n");
    let flush = body_of(
        &lead_queue,
        "pub(in crate::command_center) fn flush_lead_pending(",
    );
    assert!(
        flush.contains("LeadMessageKind::QueuedMessage"),
        "排队话冲队列"
    );
    let talk = include_str!("../talk.rs").replace("\r\n", "\n");
    assert!(
        talk.contains("LeadMessageKind::ReplanRetry, vec![message])"),
        "交回重试"
    );

    // ④ 前端应用级监听（事件名跨端逐字）
    let hub_turns_ts = include_str!("../../../../src/features/session-kernel/kernel/hub-turns.ts")
        .replace("\r\n", "\n");
    assert!(
        hub_turns_ts.contains("\"hub-turn-started\""),
        "前端监听开始事件"
    );
    assert!(
        hub_turns_ts.contains("\"hub-turn-ended\""),
        "前端监听结束事件"
    );
    assert_eq!(
        crate::commands::command_center::HUB_TURN_STARTED_EVENT,
        "hub-turn-started",
        "后端事件名"
    );
    assert_eq!(
        crate::commands::command_center::HUB_TURN_ENDED_EVENT,
        "hub-turn-ended",
        "后端事件名"
    );
}
