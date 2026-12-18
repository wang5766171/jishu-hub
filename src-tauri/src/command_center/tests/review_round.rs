//! v0.10.0 评审修复轮的用例：R1（方案先确认）、R5（全托管分两类）、R2（分派者理由）、
//! R3（最近进展）、S5（打断不丢）、S7 / S8 / S6 与跨端契约新增项。
//!
//! 引擎默认「方案先确认再执行」，但测试装配统一关掉了确认门（见 `support.rs`），
//! 所以存量用例仍按「出方案立刻执行」跑；确认门的用例在这里显式打开。

use serde_json::json;

use super::support::*;
use crate::command_center::model::*;

/// 一条会被判成高风险的工具审批：`git push --force`。
fn dangerous_push(request_key: &str) -> TapEvent {
    TapEvent::ApprovalRequest {
        request_key: request_key.to_string(),
        approval_kind: "command".to_string(),
        tool: Some("bash".to_string()),
        summary: Some("git push --force origin main".to_string()),
        payload: json!({"tool": "bash", "summary": "git push --force origin main", "mode": "command", "origin": "jishu-tool-approval"}),
    }
}

// ── R5：全托管下高风险操作转给用户 ───────────────────────────────────────

#[tokio::test]
async fn full_auto_high_risk_approval_goes_to_the_user_instead_of_auto_approving() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    h.push(&key, vec![dangerous_push("req-1")]);
    h.tick().await;

    // 不自动放行：进「需要你处理」。
    let shown = h.svc.get_task(&task.id).unwrap().open_requests;
    assert_eq!(shown.len(), 1, "高风险请求要留在处理面板里");
    assert_eq!(shown[0].state, "escalated");
    assert_eq!(shown[0].risk, "high");
    assert_eq!(
        shown[0].escalated_reason.as_deref(),
        Some(ESCALATED_HIGH_RISK)
    );
    assert!(h.launcher.approvals().is_empty(), "高风险操作不能自动放行");
    assert_eq!(h.step(&task.id, "干活").attention, Attention::ManualReview);
    assert_eq!(h.task(&task.id).status, TaskStatus::Attention);
    assert!(h.has_kind("request_escalated_high_risk"));
    assert!(
        h.texts()
            .iter()
            .any(|t| t.contains("全托管下这属于高风险操作（推送或改写版本记录）")),
        "时间线要说清是哪一类高风险：{:?}",
        h.texts()
    );
    assert!(
        h.texts()
            .iter()
            .any(|t| t.contains("已转给你确认：bash：git push --force origin main")),
        "带上请求本身：{:?}",
        h.texts()
    );

    // 用户答复直接送达执行者，不经分派者。
    let dispatcher_calls = h.dispatcher_calls();
    h.svc
        .answer_request(&shown[0].id, AnswerValue::Approve)
        .await
        .unwrap();
    h.settle().await;
    assert_eq!(
        h.launcher.approvals(),
        vec![(key, "req-1".to_string(), true)]
    );
    assert_eq!(h.dispatcher_calls(), dispatcher_calls);
    assert_eq!(h.step(&task.id, "干活").attention, Attention::None);
}

// ── R1：方案先确认再执行 ────────────────────────────────────────────────

#[tokio::test]
async fn confirm_plan_keeps_every_step_queued_across_ticks_until_start_task() {
    let h = Harness::new();
    let task = h.create_gated(Tier::FullAuto).await;
    let steps = h
        .dispatch_plan(
            &task.id,
            &plan(&[
                ("s1", "写接口", PROJECT_A, &[]),
                ("s2", "写测试", PROJECT_A, &["s1"]),
                ("s3", "写文档", PROJECT_B, &[]),
            ]),
        )
        .await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Confirming);
    assert!(h.has_event("方案已出，共 3 步，确认后才会开始执行"));
    assert_eq!(h.svc.attention_count().unwrap(), 0, "等人确认不算需要处理");

    // 巡检再多轮：每一步都停在排队中，没有人被拉起。
    for _ in 0..5 {
        h.tick().await;
    }
    assert!(steps.iter().all(|s| s.status == StepStatus::Queued));
    assert!(
        h.steps(&task.id)
            .iter()
            .all(|s| s.status == StepStatus::Queued),
        "没有确认，任何一步都不能开始"
    );
    assert!(h.executor_sends().is_empty(), "执行者一次都没被叫起");
    assert_eq!(h.task(&task.id).status, TaskStatus::Confirming);

    // 不在等确认的任务不能「开始执行」（另一个任务还在分派中）。
    let other = h.create_gated(Tier::FullAuto).await;
    let error = h.svc.start_task(&other.id).await.unwrap_err();
    assert!(error.starts_with(ERR_TASK_NOT_CONFIRMABLE), "{error}");
    // 把那个任务的分派做完（确认门开着，它也停在「方案待确认」）。
    h.dispatcher_reply(2, &plan(&[("s1", "a", PROJECT_A, &[])]))
        .await;
    assert_eq!(h.task(&other.id).status, TaskStatus::Confirming);

    // 确认：立刻开始推进。
    let started = h.svc.start_task(&task.id).await.unwrap();
    h.settle().await;
    assert_eq!(started.status, TaskStatus::Active);
    assert!(h.has_event("已确认方案，开始执行"));
    assert_eq!(h.executor_sends().len(), 2, "s1、s3 并行开始，s2 等 s1");
    assert_eq!(h.step(&task.id, "写测试").status, StepStatus::Queued);
    assert!(h
        .svc
        .get_task(&task.id)
        .unwrap()
        .events
        .iter()
        .any(|e| e.kind == "plan_confirmed"));

    // 再点一次「开始执行」没有意义，报同样的前缀。
    let again = h.svc.start_task(&task.id).await.unwrap_err();
    assert!(again.starts_with(ERR_TASK_NOT_CONFIRMABLE), "{again}");
}

/// 确认门用例的装配（确认门按任务记：这套用例里建的任务走 `create_gated`）。
fn gated() -> Harness {
    Harness::new()
}

/// 复核通过的那句话。
const DONE: &str = r#"{"verdict": "done", "note": "做得不错"}"#;

/// 在后台发起重新分派（它要等分派者回话），返回可等待的句柄。
fn spawn_replan(
    h: &Harness,
    task_id: &str,
    instruction: &str,
) -> tokio::task::JoinHandle<Result<Task, String>> {
    let me = h.svc.clone();
    let task_id = task_id.to_string();
    let instruction = instruction.to_string();
    tokio::spawn(async move { me.replan_task(&task_id, &instruction).await })
}

fn snippet_kinds(snippets: &[ProgressSnippet]) -> Vec<&str> {
    snippets.iter().map(|s| s.kind.as_str()).collect()
}

/// 某张表里属于一个任务的行数（查级联删除用）。
fn rows_for(h: &Harness, table: &str, task_id: &str) -> i64 {
    let conn = rusqlite::Connection::open(h.store.db_path()).expect("打开档案库");
    let column = if table == "tasks" { "id" } else { "task_id" };
    conn.query_row(
        &format!("SELECT COUNT(*) FROM {table} WHERE {column} = ?1"),
        [&task_id],
        |r| r.get(0),
    )
    .expect("数行")
}

// ── R1（续）：重新分派、取消、重启 ────────────────────────────────────────

/// 在跑的时候重新分派，新方案里还有没开始的步骤：v0.10.2 需求15（02 第 4 节的规则表）起这个
/// 「再问一次」是人工审核任务的事（全托管 / 智能审核的落地就接着跑，另有用例钉着）。
#[tokio::test]
async fn replanning_while_steps_are_still_queued_asks_again() {
    let h = gated();
    let task = h.create_gated(Tier::ManualReview).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "写接口", PROJECT_A, &[]),
            ("s2", "写测试", PROJECT_A, &["s1"]),
            ("s3", "写文档", PROJECT_B, &[]),
        ]),
    )
    .await;
    h.svc.start_task(&task.id).await.unwrap();
    h.settle().await;
    assert_eq!(h.executor_sends().len(), 2, "s1、s3 开始，s2 等 s1");
    let k1 = h.step_key(&h.step(&task.id, "写接口")).await;
    let k3 = h.step_key(&h.step(&task.id, "写文档")).await;

    // 在跑的时候重新分派，新方案里还有没开始的步骤：再问一次。
    h.push(&k3, vec![text_event("文档写了一半")]);
    let replan = spawn_replan(&h, &task.id, "接口写完后加一步评审");
    h.await_dispatcher(2).await;
    h.dispatcher_reply(
        2,
        &plan(&[
            ("s1", "写接口", PROJECT_A, &[]),
            ("s2", "写测试", PROJECT_A, &["s1"]),
            ("s3", "写文档", PROJECT_B, &[]),
            ("s4", "代码评审", PROJECT_A, &["s3"]),
        ]),
    )
    .await;
    assert_eq!(
        replan.await.unwrap().unwrap().status,
        TaskStatus::Confirming
    );
    assert!(h.has_event("方案已调整，其中 2 步还没开始，确认后才会开始执行"));
    assert_eq!(h.step(&task.id, "代码评审").status, StepStatus::Queued);

    // 已经在跑的照常：事件照收、回合结束照常复核。没开始的不动，任务也不自己变回执行中。
    h.push(&k1, vec![text_event("接口写完了"), complete_event()]);
    h.tick_now().await;
    h.await_dispatcher(3).await;
    h.dispatcher_reply(3, DONE).await;
    h.settle().await;
    assert_eq!(h.step(&task.id, "写接口").status, StepStatus::Completed);
    assert_eq!(
        h.step(&task.id, "写测试").status,
        StepStatus::Queued,
        "没确认不开始"
    );
    assert!(h.svc.is_tracked(&k3), "在跑的会话继续被追踪");
    assert_eq!(h.task(&task.id).status, TaskStatus::Confirming);
    assert_eq!(h.executor_sends().len(), 2);

    // 确认：接着跑。
    h.svc.start_task(&task.id).await.unwrap();
    h.settle().await;
    assert_eq!(h.executor_sends().len(), 3, "写测试开始，评审等文档写完");
    assert_eq!(h.task(&task.id).status, TaskStatus::Active);
}

#[tokio::test]
async fn replanning_with_nothing_left_to_start_does_not_ask_again() {
    let h = gated();
    let task = h.create_gated(Tier::FullAuto).await;
    h.dispatch_plan(&task.id, &plan(&[("s1", "写接口", PROJECT_A, &[])]))
        .await;
    h.svc.start_task(&task.id).await.unwrap();
    h.settle().await;
    let step = h.step(&task.id, "写接口");
    let k1 = h.step_key(&step).await;
    h.push(&k1, vec![text_event("在看代码")]);

    // 唯一的一步在跑，新方案没有要开始的步骤：不用再问。
    let emitted = h.kinds().len();
    let replan = spawn_replan(&h, &task.id, "接口记得写注释");
    h.await_dispatcher(2).await;
    h.dispatcher_reply(2, &plan(&[("s1", "写接口", PROJECT_A, &[])]))
        .await;
    assert_eq!(replan.await.unwrap().unwrap().status, TaskStatus::Active);
    assert!(
        !h.kinds()[emitted..]
            .iter()
            .any(|k| k == "plan_awaiting_confirmation"),
        "没有再问一次：{:?}",
        &h.kinds()[emitted..]
    );
    assert!(h.svc.is_tracked(&k1), "在跑的会话继续被追踪");
    assert!(h.launcher.aborts().is_empty());
}

#[tokio::test]
async fn a_task_awaiting_confirmation_can_still_be_cancelled() {
    let h = gated();
    let task = h.create_gated(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "写接口", PROJECT_A, &[]),
            ("s2", "写测试", PROJECT_A, &["s1"]),
        ]),
    )
    .await;

    h.svc.cancel_task(&task.id).await.unwrap();
    let cancelled = h.task(&task.id);
    assert_eq!(cancelled.status, TaskStatus::Cancelled);
    assert!(cancelled.finished_at.is_some());
    for step in h.steps(&task.id) {
        assert_eq!(step.status, StepStatus::Cancelled);
        assert_eq!(step.attention, Attention::None);
    }
    assert!(h.has_event("任务已取消"));
    assert!(h.executor_sends().is_empty(), "取消后什么都不会被拉起");
    assert_eq!(h.svc.attention_count().unwrap(), 0);

    // 取消了的不能再「开始执行」。
    let error = h.svc.start_task(&task.id).await.unwrap_err();
    assert!(error.starts_with(ERR_TASK_NOT_CONFIRMABLE), "{error}");
    h.tick().await;
    assert!(h.executor_sends().is_empty());
}

#[tokio::test]
async fn recovery_leaves_a_task_awaiting_confirmation_untouched() {
    let first = gated();
    let task = first.create_gated(Tier::FullAuto).await;
    first
        .dispatch_plan(
            &task.id,
            &plan(&[
                ("s1", "写接口", PROJECT_A, &[]),
                ("s2", "写测试", PROJECT_A, &["s1"]),
            ]),
        )
        .await;
    assert_eq!(first.task(&task.id).status, TaskStatus::Confirming);
    assert!(first.executor_sends().is_empty());

    // 重启：恢复不碰它——步骤还是排队中，不会被标成「已打断」。
    let again = first.reopen();
    again.svc.recover().await.unwrap();
    let task = again.task(&task.id);
    assert_eq!(task.status, TaskStatus::Confirming);
    assert!(again
        .steps(&task.id)
        .iter()
        .all(|s| s.status == StepStatus::Queued && s.attention == Attention::None));
    assert!(again
        .store
        .list_events(&task.id, None)
        .unwrap()
        .iter()
        .all(|e| e.kind != "step_interrupted"));
    assert!(
        !again.task(&task.id).auto_run,
        "「不自动」记在任务上，重开档案库还在"
    );
    again.tick().await;
    assert!(again.executor_sends().is_empty(), "重启后也不会自己开始");
    assert_eq!(again.svc.attention_count().unwrap(), 0);

    // 重启后照样能确认开始。
    again.svc.start_task(&task.id).await.unwrap();
    again.settle().await;
    assert_eq!(again.executor_sends().len(), 1);
    assert_eq!(again.task(&task.id).status, TaskStatus::Active);
}

// ── R2：分派者的理由留在卡上 ─────────────────────────────────────────────

#[tokio::test]
async fn the_dispatcher_reason_stays_on_the_request_card() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::ManualReview).await;
    h.push(
        &key,
        vec![interaction_event(
            "q-1",
            &[("a", "方案甲"), ("b", "方案乙")],
        )],
    );
    h.tick_now().await;
    h.await_dispatcher(2).await;
    h.dispatcher_reply(
        2,
        r#"{"summary": "执行者想知道登录用哪种令牌", "suggestion": "option:b", "reason": "乙不依赖第三方，回滚也简单"}"#,
    )
    .await;

    let shown = h.svc.get_task(&task.id).unwrap().open_requests;
    assert_eq!(shown.len(), 1);
    assert_eq!(shown[0].state, "escalated");
    assert_eq!(
        shown[0].dispatcher_reason.as_deref(),
        Some("乙不依赖第三方，回滚也简单"),
        "卡片直接能拿到分派者的理由"
    );
    assert_eq!(
        h.store.get_request(&shown[0].id).unwrap().dispatcher_reason,
        shown[0].dispatcher_reason,
        "落在档案里，重启后还在"
    );
    // 这一轮不是高风险升级：升级原因留空，风险照实。
    assert_eq!(shown[0].escalated_reason, None);
    assert_eq!(shown[0].risk, RISK_NORMAL);

    // 分派者没给理由：就是空，不编一个。
    let id = shown[0].id.clone();
    h.svc
        .answer_request(&id, AnswerValue::Option("b".into()))
        .await
        .unwrap();
    h.settle().await;
    h.push(
        &key,
        vec![
            interaction_event("q-2", &[("a", "方案甲")]),
            text_event("继续"),
        ],
    );
    h.tick_now().await;
    h.await_dispatcher(3).await;
    h.dispatcher_reply(
        3,
        r#"{"summary": "还想再确认一次", "suggestion": "option:a", "reason": "  "}"#,
    )
    .await;
    let shown = h.svc.get_task(&task.id).unwrap().open_requests;
    assert_eq!(shown.len(), 1);
    assert_eq!(shown[0].dispatcher_reason, None, "空白理由等于没给");
    assert!(shown[0].dispatcher_summary.as_deref() == Some("还想再确认一次"));
}

// ── R3：最近进展 ────────────────────────────────────────────────────────

#[tokio::test]
async fn running_steps_show_their_latest_progress() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    let latest = |h: &Harness| -> Vec<ProgressSnippet> {
        h.svc
            .get_task(&task.id)
            .unwrap()
            .steps
            .remove(0)
            .recent_progress
    };
    assert!(latest(&h).is_empty(), "回合还没出声");

    // 正文与工具各记一条，旧的在前。
    h.push(
        &key,
        vec![
            text_event("我先看一下代码"),
            TapEvent::ToolStart {
                name: "read".into(),
            },
        ],
    );
    let progress = latest(&h);
    assert_eq!(snippet_kinds(&progress), ["text", "tool_start"]);
    assert_eq!(progress[0].text, "我先看一下代码");
    assert_eq!(progress[0].at, h.clock.now());
    assert_eq!(
        serde_json::to_value(&progress[1]).unwrap(),
        json!({ "at": h.clock.now(), "kind": "tool_start", "text": "read" })
    );

    // 正文只有一条，来了新文本原地更新。
    h.clock.advance(1000);
    h.push(&key, vec![text_event("，然后改接口")]);
    let progress = latest(&h);
    assert_eq!(snippet_kinds(&progress), ["text", "tool_start"]);
    assert_eq!(progress[0].text, "我先看一下代码，然后改接口");
    assert_eq!(progress[0].at, h.clock.now(), "时刻跟着更新");

    // 工具一多只留最近 3 条，正文被挤出去。
    h.push(
        &key,
        vec![
            TapEvent::ToolEnd {
                name: "read".into(),
            },
            TapEvent::ToolStart {
                name: "bash".into(),
            },
            TapEvent::ToolEnd {
                name: "bash".into(),
            },
            TapEvent::ToolStart {
                name: "edit".into(),
            },
        ],
    );
    let progress = latest(&h);
    assert_eq!(
        snippet_kinds(&progress),
        ["tool_start", "tool_end", "tool_start"]
    );
    assert_eq!(
        progress.iter().map(|s| s.text.as_str()).collect::<Vec<_>>(),
        ["bash", "bash", "edit"]
    );

    // 很长的正文只留最后 120 个字，连续空白折叠。
    h.push(
        &key,
        vec![text_event(&format!("{}\n\n   收尾", "甲".repeat(300)))],
    );
    let progress = latest(&h);
    assert_eq!(snippet_kinds(&progress), ["tool_end", "tool_start", "text"]);
    let text: String = progress[2].text.chars().collect();
    assert_eq!(text.chars().count(), 120);
    assert!(text.ends_with("收尾") && !text.contains('\n'), "{text}");

    // 思考、中间进度、错误不留条目；回合一结束就清空。
    h.push(
        &key,
        vec![
            TapEvent::Thinking,
            TapEvent::ToolProgress {
                name: "bash".into(),
            },
            TapEvent::Error {
                message: "warning".into(),
                recoverable: true,
            },
        ],
    );
    assert_eq!(latest(&h).len(), 3, "没被这些事件撑大");
    h.push(&key, vec![complete_event()]);
    assert!(latest(&h).is_empty(), "回合结束就没有最近进展了");
}

// ── S5：回合还没出声就点了打断 ──────────────────────────────────────────

#[tokio::test]
async fn interrupting_before_the_turn_speaks_stops_it_once_it_starts() {
    let h = Harness::new();
    let (task, step, key) = h.start_single(Tier::FullAuto).await;
    let sends = h.executor_sends().len();

    // 步骤立刻算打断，但此刻中止还送不到（回合没有任何动静）。
    let after = h.svc.interrupt_step(&step.id).await.unwrap();
    assert_eq!(after.status, StepStatus::Interrupted);
    assert!(h.launcher.aborts().is_empty(), "回合还没开始，中止先记着");
    assert!(h.svc.is_tracked(&key), "追踪留着，等回合出声再送中止");
    assert!(h.has_event("这一轮还在启动，一有动静就会停下"));
    assert_eq!(h.task(&task.id).status, TaskStatus::Attention);

    // 回合出声了：巡检把中止送到，而且只送一次。
    let passed = h.push(&key, vec![text_event("我先看看代码")]);
    assert_eq!(passed.len(), 1, "事件照常放行给界面");
    h.tick().await;
    assert_eq!(h.launcher.aborts(), vec![key.clone()]);
    h.tick().await;
    h.push(
        &key,
        vec![
            text_event("还在跑"),
            TapEvent::ToolStart {
                name: "bash".into(),
            },
        ],
    );
    h.tick().await;
    assert_eq!(h.launcher.aborts().len(), 1, "中止只送一次");
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Interrupted);

    // 回合结束：追踪撤掉，没有在跑的回合留下；之后的事件不再归指挥台管。
    let passed = h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    assert_eq!(passed.len(), 1);
    h.tick().await;
    assert!(!h.svc.is_tracked(&key));
    let passed = h.push(&key, vec![approval_event("late")]);
    assert_eq!(passed.len(), 1, "回合结束后审批卡回到会话页");
    assert_eq!(h.executor_sends().len(), sends, "打断的步骤不会被重新拉起");
    assert_eq!(h.svc.attention_count().unwrap(), 1);
}

#[tokio::test]
async fn interrupting_before_the_turn_speaks_still_stops_a_turn_that_opens_with_a_request() {
    let h = Harness::new();
    let (task, step, key) = h.start_single(Tier::FullAuto).await;
    h.svc.interrupt_step(&step.id).await.unwrap();
    assert!(h.launcher.aborts().is_empty() && h.launcher.approvals().is_empty());

    // 第一个动静是审批请求：同样说明回合开始了——中止送到；这张卡不再由指挥台
    // 接管（步骤已停下），照常放行，也没有被自动放行。
    let passed = h.push(&key, vec![approval_event("req-late")]);
    assert_eq!(passed.len(), 1, "卡放行给会话页，不吞掉");
    h.tick().await;
    assert_eq!(h.launcher.aborts(), vec![key.clone()]);
    assert!(
        h.launcher.approvals().is_empty(),
        "没有自动答复一个正在被停的请求"
    );
    assert!(h
        .store
        .list_open_requests(Some(&task.id))
        .unwrap()
        .is_empty());
}

// ── S7：删除与「需要处理的任务」 ─────────────────────────────────────────

#[tokio::test]
async fn only_finished_tasks_can_be_deleted_and_everything_goes_with_them() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::SmartReview).await;
    h.push(&key, vec![approval_event("req-1")]);
    h.tick_now().await;
    h.await_dispatcher(2).await;
    h.dispatcher_reply(2, r#"{"decision": "approve"}"#).await;
    h.settle().await;
    h.push(&key, vec![complete_event()]);
    h.tick_now().await;
    h.await_dispatcher(3).await;
    h.dispatcher_reply(3, DONE).await;
    h.settle().await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Done);

    // 另一个还在跑的任务：不让删。
    let (live, _, _) = h.start_single(Tier::FullAuto).await;
    let error = h.svc.delete_task(&live.id).unwrap_err();
    assert!(error.starts_with(ERR_TASK_NOT_FINISHED), "{error}");
    assert!(error.contains("进行中"), "{error}");
    assert!(h.store.get_task(&live.id).is_ok(), "没删");

    // 结束的能删：步骤、时间线、请求、分派者对话一并删掉，别的任务不受影响。
    for table in ["steps", "events", "requests", "dispatcher_turns"] {
        assert!(rows_for(&h, table, &task.id) > 0, "{table} 本来有数据");
    }
    h.svc.delete_task(&task.id).unwrap();
    assert!(h.store.get_task(&task.id).is_err());
    for table in ["steps", "events", "requests", "dispatcher_turns"] {
        assert_eq!(rows_for(&h, table, &task.id), 0, "{table}");
    }
    assert_eq!(rows_for(&h, "tasks", &live.id), 1);
    assert_eq!(rows_for(&h, "steps", &live.id), 1);
    // 删掉的任务再也读不到：对话记录也一样。
    assert!(h.svc.dispatcher_transcript(&task.id).is_err());
    assert!(h
        .svc
        .list_tasks()
        .unwrap()
        .iter()
        .all(|(t, _)| t.id != task.id));

    // 之后不再为它发任何事件；旧会话再来的东西原样放行。
    let emitted = h.events.lock().unwrap_or_else(|e| e.into_inner()).len();
    let passed = h.push(&key, vec![approval_event("too-late")]);
    assert_eq!(passed.len(), 1);
    h.tick().await;
    h.tick().await;
    assert_eq!(
        h.events.lock().unwrap_or_else(|e| e.into_inner()).len(),
        emitted,
        "删掉的任务不再产生时间线"
    );
    assert_eq!(
        h.step(&live.id, "干活").status,
        StepStatus::Running,
        "别的任务照常"
    );
    assert!(h.svc.delete_task(&task.id).is_err(), "已经不在了");
}

#[tokio::test]
async fn attention_tasks_are_listed_most_recently_first() {
    let h = Harness::new();
    let first = h.create(Tier::ManualReview).await;
    h.dispatch_plan(&first.id, &plan(&[("s1", "甲活", PROJECT_A, &[])]))
        .await;
    h.tick().await;
    let k1 = h.step_key(&h.step(&first.id, "甲活")).await;
    let second = h.create(Tier::ManualReview).await;
    h.dispatch_plan(&second.id, &plan(&[("s1", "乙活", PROJECT_B, &[])]))
        .await;
    h.tick().await;
    let k2 = h.step_key(&h.step(&second.id, "乙活")).await;
    assert!(h.svc.attention_tasks().unwrap().is_empty());

    // 先后两个任务各出一件要人答复的事。
    h.push(&k1, vec![interaction_event("q-1", &[("a", "甲")])]);
    h.tick_now().await;
    h.await_dispatcher(3).await;
    h.dispatcher_reply(
        3,
        r#"{"summary": "s", "suggestion": "option:a", "reason": ""}"#,
    )
    .await;
    h.settle().await;
    assert_eq!(h.svc.attention_tasks().unwrap(), vec![first.id.clone()]);
    h.clock.advance(5000);
    h.push(&k2, vec![interaction_event("q-2", &[("a", "乙")])]);
    h.tick_now().await;
    h.await_dispatcher(4).await;
    h.dispatcher_reply(
        4,
        r#"{"summary": "s", "suggestion": "option:a", "reason": ""}"#,
    )
    .await;
    h.settle().await;
    assert_eq!(
        h.svc.attention_tasks().unwrap(),
        vec![second.id.clone(), first.id.clone()],
        "最近有动静的在前"
    );

    // 答复了第二个：它退出列表。
    let open = h.svc.get_task(&second.id).unwrap().open_requests;
    h.svc
        .answer_request(&open[0].id, AnswerValue::Option("a".into()))
        .await
        .unwrap();
    h.settle().await;
    assert_eq!(h.svc.attention_tasks().unwrap(), vec![first.id.clone()]);

    // 等着确认方案的任务不算「需要处理」。
    let waiting = gated_task(&h).await;
    assert_eq!(h.task(&waiting.id).status, TaskStatus::Confirming);
    assert_eq!(h.svc.attention_tasks().unwrap(), vec![first.id.clone()]);
}

/// 在同一套装配里再建一个不勾「自动执行」的任务（按任务记，不影响别的任务）。
async fn gated_task(h: &Harness) -> Task {
    let task = h.create_gated(Tier::FullAuto).await;
    h.dispatch_plan(&task.id, &plan(&[("s1", "等确认", PROJECT_A, &[])]))
        .await;
    task
}

/// v0.10.0 公司实测反馈轮第 1 条（CU-H1）：勾了「自动执行」的任务，方案落地直接开始，不停在
/// 「方案待确认」；同一套装配里没勾的那个照旧先确认——按任务记，互不影响。
#[tokio::test]
async fn an_auto_run_task_starts_without_confirmation() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await; // `request()` 勾着「自动执行」
    h.dispatch_plan(&task.id, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Active);
    assert!(!h.has_event("方案已出，共 1 步，确认后才会开始执行"));

    let other = h.create_gated(Tier::FullAuto).await;
    h.dispatcher_reply(2, &plan(&[("s1", "等确认", PROJECT_A, &[])]))
        .await;
    assert_eq!(h.task(&other.id).status, TaskStatus::Confirming);
    assert_eq!(h.task(&task.id).status, TaskStatus::Active);
}
