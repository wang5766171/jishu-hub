//! 【自你上次看过以后】（v0.10.2 需求15 批次02，02 的 14.1 / 14.3，E41 / E42 / E44）：
//! 给主会话的考卷和现状块带的那一段——种类、按时间、最多 12 条、下一次不带已经带过的；
//! 处置考卷带上这一步最近 10 条时间线；第三方主会话的现状块里每个没结束的步骤自带两行动态。

use super::support::*;
use crate::command_center::lead_view;
use crate::command_center::model::*;
use crate::command_center::NewEvent;

fn event(kind: &str, at: i64) -> TaskEvent {
    TaskEvent {
        seq: 0,
        task_id: "t1".into(),
        step_id: None,
        at,
        kind: kind.to_string(),
        text: format!("{kind} 的事"),
        data: None,
    }
}

#[test]
fn failed_talk_actions_reach_the_lead_s_next_round() {
    // v0.10.3 需求2（02 文末「补充」）：异步失败的补告知——`talk_action_failed` 进「自你上次看过
    // 以后」，主智能体下一轮的现状块里看得见，它才好决定换路、重试还是转告用户；不许只沉在
    // 任务时间线里。
    let events = vec![event("talk_action_failed", 10), event("step_started", 11)];
    let picked = lead_view::since_seen_lines(&events, None, 10_000);
    assert_eq!(picked.len(), 2, "失败那条要带上：{picked:?}");
    assert!(picked[0].contains("talk_action_failed"), "{picked:?}");
}

#[test]
fn since_seen_picks_the_kinds_in_order_and_caps_at_twelve() {
    let mut events: Vec<TaskEvent> = Vec::new();
    for (i, kind) in [
        "task_created",
        "plan_confirmed",
        "request_held",
        "step_started",
        "step_stuck",
        "step_progress_resumed",
        "step_retry",
        "step_requeued",
        "step_interrupted",
        "step_failed",
        "step_blocked",
        "deps_blocked",
        "step_completed",
        "step_auto_wait",
        "step_auto_instruct",
        "plan_revision",
        "plan_issue",
        "step_agent_changed",
        "step_advanced",
        "step_skipped",
    ]
    .iter()
    .enumerate()
    {
        events.push(event(kind, i as i64));
    }
    let picked = lead_view::since_seen_lines(&events, None, 10_000);
    assert_eq!(picked.len(), 12, "最多 12 条（E41）");
    assert!(
        picked[0].contains("step_interrupted"),
        "旧的在前（17 条里挑最旧的应该是第 9 个）：{}",
        picked[0]
    );
    assert!(picked.last().unwrap().contains("step_skipped"), "新的在后");
    assert!(
        !picked.iter().any(|line| line.contains("task_created")),
        "过程性的事件不带"
    );
    // 截点之后的才带；此刻之后的（未来的钟）不带。
    let picked = lead_view::since_seen_lines(&events, Some(17), 10_000);
    assert_eq!(picked.len(), 2, "只带 18、19 两条：{picked:?}");
    let picked = lead_view::since_seen_lines(&events, None, 5);
    assert!(picked.iter().all(|line| !line.contains("step_retry")));
}

#[tokio::test]
async fn the_talk_block_carries_what_happened_since_the_lead_last_looked() {
    let h = Harness::new();
    let (task, _step, _key) = h.start_single(Tier::FullAuto).await;
    let pending = h.dispatcher_key(1).await;
    resolve_lead(&h, &pending, LEAD).await;
    // 出方案那一轮结束（lead_seen_at 写在那一刻）之后又发生了一件事：标了一次疑似卡住。
    let step = h.step(&task.id, "干活");
    h.store
        .add_event(&NewEvent::new(
            &task.id,
            Some(&step.id),
            "step_stuck",
            "步骤 1「干活」疑似卡住".to_string(),
            None,
            BASE_MS + 5_000,
        ))
        .unwrap();
    h.clock.advance_secs(10);
    // 第一次看：带【自你上次看过以后】，刚发生的那条在里面。（开头那句只是教它怎么读这一段，
    // 段落本身出不出现看这一段的抬头在不在。）
    let started = h
        .svc
        .begin_lead_turn(LEAD)
        .await
        .expect("分派者会话：拿到说明块");
    assert!(
        started
            .block
            .contains("【自你上次看过以后】（这个任务里值得知道的事，按时间）"),
        "{}",
        started.block
    );
    assert!(
        started.block.contains("步骤 1「干活」疑似卡住"),
        "{}",
        started.block
    );
    // 人这一轮说完、主会话答完（没有任何新事件）：下一次不带已经带过的。
    h.push(
        LEAD,
        vec![text_event("在第 1 步，还要一会儿。"), complete_event()],
    );
    h.tick_now().await;
    let again = h.svc.begin_lead_turn(LEAD).await.expect("分派者会话");
    assert!(
        !again
            .block
            .contains("【自你上次看过以后】（这个任务里值得知道的事，按时间）"),
        "没有新的事就整段不出：{}",
        again.block
    );
    let _ = task;
}

#[tokio::test]
async fn the_review_exam_carries_the_segment_since_the_lead_last_looked() {
    let h = Harness::new();
    let (task, _step, key) = h.start_single(Tier::FullAuto).await;
    let pending = h.dispatcher_key(1).await;
    resolve_lead(&h, &pending, LEAD).await;
    // 出方案那一轮结束之后又发生了一件事（假时钟里得把时刻写错开：at > 上次看过）。
    let step = h.step(&task.id, "干活");
    h.store
        .add_event(&NewEvent::new(
            &task.id,
            Some(&step.id),
            "step_stuck",
            "步骤 1「干活」疑似卡住又恢复了".to_string(),
            None,
            BASE_MS + 5_000,
        ))
        .unwrap();
    h.clock.advance_secs(10);
    // 第 1 步做完了：复核考卷（分派者下一次被调用）带【自你上次看过以后】。
    let n = finish_turn(&h, &key, "STEP_RESULT: done").await;
    until(|| h.dispatcher_calls() > n).await;
    let review_prompt = strip(&h.dispatcher_prompts()[n]);
    assert!(
        review_prompt.contains("【自你上次看过以后】"),
        "{review_prompt}"
    );
    assert!(
        review_prompt.contains("疑似卡住又恢复了"),
        "{review_prompt}"
    );
}

#[test]
fn the_handle_exam_carries_the_history_and_the_segment_for_every_trigger() {
    // 14.3：处置考卷带上这一步最近 10 条时间线（不只内存里那 3 条进展），【自你上次看过以后】
    // 也在——对每一种触发都一样（这里用「受阻」验，前一半只给被系统中止 / 连续没跑起来带过动态）。
    let task = sample_task("t-handle", TaskStatus::Active);
    let step = sample_step("t-handle-s1", "t-handle", StepStatus::Blocked);
    let prompt = crate::command_center::handle::handle_prompt(
        &task,
        &step,
        &crate::command_center::handle::HandleTrigger::Blocked {
            question: "用哪个口令".into(),
            executor_text: "我卡住了".into(),
        },
        &[],
        600,
        &[],
        None,
        false,
        0,
        &[
            "步骤 1「干活」开始执行".to_string(),
            "步骤 1 疑似卡住".to_string(),
        ],
        "\n【自你上次看过以后】（这个任务里值得知道的事，按时间）\n- 步骤 1「干活」开始执行",
    );
    assert!(
        prompt.contains("【这一步最近的动态】"),
        "受阻的处置考卷也带时间线：{prompt}"
    );
    assert!(prompt.contains("步骤 1 疑似卡住"), "{prompt}");
    assert!(prompt.contains("【自你上次看过以后】"), "{prompt}");
}

/// 剥掉引擎轮次的标记行。
fn strip(message: &str) -> String {
    super::support::strip_lead_marker(message).to_string()
}

const LEAD: &str = "01a22e2e-lead-4c6d-9f10-cccccccccccc";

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

async fn finish_turn(h: &Harness, key: &str, marker: &str) -> usize {
    let n = h.dispatcher_calls();
    h.push(
        key,
        vec![text_event("做完了"), text_event(marker), complete_event()],
    );
    h.tick_now().await;
    n
}

#[test]
fn third_party_blocks_carry_two_recent_lines_per_unfinished_step() {
    // E42：不带工具的第三方主会话，现状块里每个没结束的步骤自带最近两行动态。
    let task = sample_task("t-extra", TaskStatus::Active);
    let mut running = sample_step("t-extra-s1", "t-extra", StepStatus::Running);
    let done = sample_step("t-extra-s2", "t-extra", StepStatus::Completed);
    running.position = 1;
    let steps = vec![running.clone(), done];
    let events = vec![
        event_of("step_started", 1, "t-extra-s1", "步骤 1「干活」开始执行"),
        event_of("step_stuck", 2, "t-extra-s1", "步骤 1 疑似卡住"),
        event_of("step_stuck", 3, "t-extra-s1", "又卡了一次"),
        event_of("step_stuck", 4, "t-extra-s1", "第三次卡住"),
    ];
    let extras = lead_view::lead_extras_of(&steps, &events, None, 10, true);
    let block = crate::command_center::talk::talk_context_block_with(
        &task,
        &steps,
        crate::command_center::talk::LeadHandoff::Text,
        &Default::default(),
        &extras,
    );
    assert!(
        block.contains("1. 「步骤 t-extra-s1」— 执行中（最近：又卡了一次；第三次卡住）"),
        "没结束的步骤带最近两行（更早的不带）：{block}"
    );
    assert!(
        block.contains("【自你上次看过以后】"),
        "那一段也在：{block}"
    );
    // 带工具的主会话不占这两行（它用 look）。
    let tool_block = crate::command_center::talk::talk_context_block_with(
        &task,
        &steps,
        crate::command_center::talk::LeadHandoff::Tool,
        &Default::default(),
        &extras,
    );
    assert!(
        !tool_block.contains("（最近："),
        "带工具的措辞不带每步动态：{tool_block}"
    );
}

fn event_of(kind: &str, at: i64, step_id: &str, text: &str) -> TaskEvent {
    TaskEvent {
        seq: 0,
        task_id: "t-extra".into(),
        step_id: Some(step_id.to_string()),
        at,
        kind: kind.to_string(),
        text: text.to_string(),
        data: None,
    }
}
