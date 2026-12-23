//! 巡检的纯计算：依赖、租约、回合结束交接、超时，以及看护的标 / 摘。

use std::collections::{HashMap, HashSet};

use super::support::{sample_step, BASE_MS};
use crate::command_center::caretaker::{self, CaretakerAction};
use crate::command_center::engine::{plan_tick, TickPlan, TrackedInfo, TurnOutcome};
use crate::command_center::model::*;

const TASK: &str = "t";
const NOW: i64 = BASE_MS + 100_000;

fn with_position(mut step: Step, position: u32) -> Step {
    step.position = position;
    step
}

fn queued(id: &str, position: u32, deps: &[&str]) -> Step {
    let mut step = with_position(sample_step(id, TASK, StepStatus::Queued), position);
    step.depends_on = deps.iter().map(|d| d.to_string()).collect();
    step
}

fn ready(id: &str, position: u32) -> Step {
    with_position(sample_step(id, TASK, StepStatus::Ready), position)
}

fn running(id: &str, lease: &str) -> Step {
    let mut step = with_position(sample_step(id, TASK, StepStatus::Running), 1);
    step.lease_token = Some(lease.to_string());
    step.lease_at = Some(BASE_MS);
    step.started_at = Some(BASE_MS);
    step.last_progress_at = Some(BASE_MS);
    step.attempt = 1;
    step
}

fn completed(id: &str) -> Step {
    let mut step = with_position(sample_step(id, TASK, StepStatus::Completed), 1);
    step.finished_at = Some(BASE_MS);
    step
}

fn outcome(end: TurnEnd, text: &str, had_output: bool) -> TurnOutcome {
    TurnOutcome {
        end,
        // 纯计算的用例不经过收场处理，轮号随便给一个。
        turn_seq: 0,
        text: text.to_string(),
        had_output,
        errors: Vec::new(),
        abort_requested: false,
        external_abort: None,
        step_result: None,
    }
}

fn tracked(step_id: &str, last_event_at: i64) -> (String, TrackedInfo) {
    (
        step_id.to_string(),
        TrackedInfo {
            last_event_at,
            outcome: None,
            retrying: false,
            in_tool: false,
        },
    )
}

fn track(infos: &mut HashMap<String, TrackedInfo>, step_id: &str, last_event_at: i64) {
    let (key, info) = tracked(step_id, last_event_at);
    infos.insert(key, info);
}

fn run_plan(
    all: &[Step],
    settings: &CcSettings,
    infos: HashMap<String, TrackedInfo>,
    open: &[&str],
) -> TickPlan {
    let open: HashSet<String> = open.iter().map(|s| s.to_string()).collect();
    plan_tick(
        all,
        settings,
        &infos,
        &open,
        &HashSet::new(),
        "inst",
        &HashSet::new(),
        NOW,
    )
}

/// 方案还没被人确认的任务（R1）：巡检不推进它的任何步骤。
#[test]
fn a_task_awaiting_plan_confirmation_is_never_advanced() {
    let settings = CcSettings::default();
    let all = vec![running("r", "l1"), queued("s1", 2, &[]), ready("s2", 3)];
    let plan = plan_tick(
        &all,
        &settings,
        &HashMap::new(),
        &HashSet::new(),
        &HashSet::from(["t".to_string()]),
        "inst",
        &HashSet::new(),
        NOW,
    );
    assert!(plan.leases.is_empty(), "就绪的步骤不领租约");
    assert!(find(&plan, "s1").is_none(), "排队的不变就绪");
    assert!(find(&plan, "s2").is_none() && find(&plan, "r").is_none());
    assert!(plan.events.is_empty());

    // 确认之后同一份快照就照常推进（并行上限 2：在跑的 r 占一个名额）。
    let settings = CcSettings {
        max_parallel_steps: 2,
        ..CcSettings::default()
    };
    let plan = run_plan(&all, &settings, HashMap::new(), &[]);
    assert_eq!(plan.leases.len(), 1, "剩下的一个名额给了排在前面的 s1");
    assert_eq!(find(&plan, "s1").expect("s1").status, StepStatus::Running);
    assert!(find(&plan, "s2").is_none(), "名额用完，s2 原样就绪");
}

fn find<'a>(plan: &'a TickPlan, id: &str) -> Option<&'a Step> {
    plan.updates.iter().find(|s| s.id == id)
}

fn kinds(plan: &TickPlan) -> Vec<&str> {
    plan.events.iter().map(|e| e.kind.as_str()).collect()
}

#[test]
fn queued_becomes_ready_once_every_dependency_completed() {
    let settings = CcSettings::default();
    let all = vec![completed("s1"), queued("s2", 2, &["s1"])];
    let plan = run_plan(&all, &settings, HashMap::new(), &[]);
    let s2 = find(&plan, "s2").expect("s2 应该被调度");
    assert_eq!(
        s2.status,
        StepStatus::Running,
        "依赖已满足：同一轮里变就绪并领到租约"
    );
    assert_eq!(s2.attempt, 1);
    assert_eq!(plan.leases.len(), 1);
    assert_eq!(kinds(&plan), vec!["step_started"], "变就绪本身不写时间线");
    assert_eq!(plan.updates.len(), 1, "同一步骤只留最后一条状态");

    // 依赖还在执行：保持排队。
    let all = vec![running("s1", "l1"), queued("s2", 2, &["s1"])];
    let plan = run_plan(&all, &settings, HashMap::new(), &[]);
    assert!(find(&plan, "s2").is_none());
}

#[test]
fn dead_end_dependency_flags_the_waiter_once() {
    let settings = CcSettings::default();
    let mut failed = sample_step("s1", TASK, StepStatus::Failed);
    failed.attention = Attention::Failed;
    let all = vec![
        failed.clone(),
        queued("s2", 2, &["s1"]),
        queued("s3", 3, &["s2"]),
    ];
    let plan = run_plan(&all, &settings, HashMap::new(), &[]);
    let s2 = find(&plan, "s2").expect("s2 应被标受阻");
    assert_eq!(s2.attention, Attention::Blocked);
    assert_eq!(s2.status, StepStatus::Queued, "步骤本身仍在排队");
    assert_eq!(kinds(&plan), vec!["deps_blocked"]);
    assert!(plan.events[0].text.contains("无法开始"));
    assert!(plan.events[0].text.contains("失败了"));
    // s3 等的是 s2（还没到死路）：不动。
    assert!(find(&plan, "s3").is_none());

    // 再巡检一次：不重复写。
    let mut already = queued("s2", 2, &["s1"]);
    already.attention = Attention::Blocked;
    let all = vec![failed.clone(), already];
    let plan = run_plan(&all, &settings, HashMap::new(), &[]);
    assert!(plan.updates.is_empty() && plan.events.is_empty());
}

#[test]
fn blocked_flag_clears_when_the_dependency_is_restarted() {
    let settings = CcSettings::default();
    let mut waiter = queued("s2", 2, &["s1"]);
    waiter.attention = Attention::Blocked;
    let all = vec![ready("s1", 1), waiter];
    let plan = run_plan(&all, &settings, HashMap::new(), &[]);
    assert_eq!(find(&plan, "s2").expect("s2").attention, Attention::None);
    assert_eq!(find(&plan, "s2").expect("s2").status, StepStatus::Queued);
    assert_eq!(
        kinds(&plan),
        vec!["deps_unblocked", "step_started"],
        "重新就绪的 s1 顺带领到租约"
    );
}

#[test]
fn ready_steps_take_leases_in_position_order_up_to_the_limit() {
    let settings = CcSettings {
        max_parallel_steps: 2,
        ..CcSettings::default()
    };
    let all = vec![ready("c", 3), ready("a", 1), ready("b", 2)];
    let plan = run_plan(&all, &settings, HashMap::new(), &[]);
    let a = find(&plan, "a").expect("a");
    let b = find(&plan, "b").expect("b");
    assert_eq!(a.status, StepStatus::Running);
    assert_eq!(b.status, StepStatus::Running);
    assert!(find(&plan, "c").is_none(), "超出并行上限的第三步不动");
    assert_eq!(a.attempt, 1);
    assert_eq!(a.started_at, Some(NOW));
    assert_eq!(a.last_progress_at, Some(NOW));
    assert_eq!(a.lease_at, Some(NOW));
    let lease_a = a.lease_token.clone().expect("租约");
    let lease_b = b.lease_token.clone().expect("租约");
    assert!(!lease_a.is_empty() && lease_a != lease_b);
    assert_eq!(plan.leases.len(), 2);
    assert!(plan
        .leases
        .iter()
        .any(|(id, lease)| id == "a" && lease == &lease_a));
    assert_eq!(kinds(&plan), vec!["step_started", "step_started"]);
    assert!(plan.events.iter().all(|e| e.text.contains("开始执行")));

    // 已经有一个在跑：只剩一个名额。
    let all = vec![running("r", "l0"), ready("a", 2), ready("b", 3)];
    let plan = run_plan(&all, &settings, HashMap::new(), &[]);
    assert_eq!(plan.leases.len(), 1);
    assert_eq!(plan.leases[0].0, "a");
    assert!(find(&plan, "r").is_none());
}

#[test]
fn queued_without_dependencies_is_leased_in_the_same_tick() {
    let settings = CcSettings::default();
    let all = vec![queued("s1", 1, &[]), queued("s2", 2, &["s1"])];
    let plan = run_plan(&all, &settings, HashMap::new(), &[]);
    assert_eq!(find(&plan, "s1").expect("s1").status, StepStatus::Running);
    assert_eq!(plan.leases.len(), 1);
    assert!(find(&plan, "s2").is_none(), "s2 要等 s1 完成");
}

#[test]
fn tasks_are_scheduled_independently() {
    let settings = CcSettings {
        max_parallel_steps: 1,
        ..CcSettings::default()
    };
    let mut other = ready("y", 1);
    other.task_id = "other".into();
    let all = vec![ready("x", 1), other];
    let plan = run_plan(&all, &settings, HashMap::new(), &[]);
    let mut leased: Vec<&str> = plan.leases.iter().map(|(id, _)| id.as_str()).collect();
    leased.sort();
    assert_eq!(leased, vec!["x", "y"]);
}

#[test]
fn a_finished_turn_is_handed_over_without_touching_the_step() {
    let settings = CcSettings::default();
    let all = vec![running("s1", "lease-1")];
    let mut infos = HashMap::new();
    let (key, mut info) = tracked("s1", BASE_MS);
    info.outcome = Some(outcome(TurnEnd::Complete, "做完了", true));
    infos.insert(key, info);
    let plan = run_plan(&all, &settings, infos, &[]);
    assert_eq!(plan.turn_ends.len(), 1);
    assert_eq!(plan.turn_ends[0].step_id, "s1");
    assert_eq!(plan.turn_ends[0].lease.as_deref(), Some("lease-1"));
    assert_eq!(plan.turn_ends[0].outcome.text, "做完了");
    assert!(plan.updates.is_empty(), "怎么收场由复核决定，巡检不改步骤");
    assert!(plan.leases.is_empty());
}

#[test]
fn a_step_may_run_for_as_long_as_it_likes_the_tick_never_ends_it() {
    // 引擎不设单轮时间上限：再久也不失败、不中止，最多由看护标「疑似卡住」。
    let settings = CcSettings::default();
    let mut infos = HashMap::new();
    track(&mut infos, "s1", NOW - 60 * 60 * 1000);
    let plan = run_plan(&[running("s1", "l1")], &settings, infos, &[]);
    let s1 = find(&plan, "s1").expect("只被看护标记");
    assert_eq!(s1.status, StepStatus::Running);
    assert!(s1.suspected_stuck);
    assert!(s1.lease_token.is_some(), "租约还在：这一轮仍然算数");
    assert!(s1.finished_at.is_none());
    assert_eq!(kinds(&plan), vec!["step_stuck"]);
}

#[test]
fn steps_waiting_for_a_retry_or_an_answer_are_left_alone() {
    let settings = CcSettings {
        stuck_threshold_secs: 60,
        ..CcSettings::default()
    };
    // 已经很久没有进展的步骤。
    let old = NOW - 10 * 60 * 1000;
    let all = vec![
        running("retry", "l1"),
        running("answer", "l2"),
        running("plain", "l3"),
    ];
    let mut infos = HashMap::new();
    track(&mut infos, "retry", old);
    track(&mut infos, "answer", old);
    track(&mut infos, "plain", old);
    let mut retry_info = infos.get("retry").cloned().expect("info");
    retry_info.retrying = true;
    infos.insert("retry".to_string(), retry_info);
    let plan = run_plan(&all, &settings, infos, &["answer"]);
    assert!(find(&plan, "retry").is_none(), "等自动重试：不看护");
    assert!(find(&plan, "answer").is_none(), "等答复：不看护");
    let plain = find(&plan, "plain").expect("普通步骤按规则处理");
    assert!(plain.suspected_stuck, "长时间没有进展只标疑似卡住");
    assert_eq!(plain.status, StepStatus::Running, "仍在执行，不处置");
    assert_eq!(kinds(&plan), vec!["step_stuck"]);
}

#[test]
fn caretaker_flags_stuck_then_clears_on_progress() {
    let settings = CcSettings {
        stuck_threshold_secs: 120,
        ..CcSettings::default()
    };
    let idle = NOW - 10 * 60 * 1000;
    let all = vec![running("s1", "l1")];
    let mut infos = HashMap::new();
    track(&mut infos, "s1", idle);
    let plan = run_plan(&all, &settings, infos.clone(), &[]);
    let s1 = find(&plan, "s1").expect("应被标疑似卡住");
    assert!(s1.suspected_stuck);
    assert_eq!(s1.stuck_since, Some(NOW));
    assert_eq!(s1.attention, Attention::Stuck);
    assert_eq!(s1.status, StepStatus::Running, "看护不处置");
    assert_eq!(kinds(&plan), vec!["step_stuck"]);
    assert!(plan.events[0].text.contains("疑似卡住"));
    assert!(plan.events[0].text.contains("10 分钟"));

    // 再巡检：没有新进展，不重复写。
    let mut flagged = running("s1", "l1");
    flagged.suspected_stuck = true;
    flagged.stuck_since = Some(NOW);
    flagged.attention = Attention::Stuck;
    let mut infos = HashMap::new();
    track(&mut infos, "s1", idle);
    let plan = run_plan(&[flagged.clone()], &settings, infos, &[]);
    assert!(plan.updates.is_empty() && plan.events.is_empty());

    // 有新进展：摘除。
    let mut infos = HashMap::new();
    track(&mut infos, "s1", NOW + 1000);
    let plan = run_plan(&[flagged], &settings, infos, &[]);
    let s1 = find(&plan, "s1").expect("应摘除标记");
    assert!(!s1.suspected_stuck);
    assert!(s1.stuck_since.is_none());
    assert_eq!(s1.attention, Attention::None);
    assert_eq!(kinds(&plan), vec!["step_progress_resumed"]);
    assert!(plan.events[0].text.contains("已恢复进展"));
}

#[test]
fn caretaker_leaves_steps_with_other_attention_untouched() {
    let settings = CcSettings {
        stuck_threshold_secs: 60,
        ..CcSettings::default()
    };
    let idle = NOW - 120_000;
    let mut waiting = running("s1", "l1");
    waiting.attention = Attention::ManualReview;
    let mut infos = HashMap::new();
    track(&mut infos, "s1", idle);
    let plan = run_plan(&[waiting.clone()], &settings, infos, &[]);
    assert!(find(&plan, "s1").is_none(), "已有别的注意标记：看护不覆盖");

    // 没有别的注意标记时：刚好够阈值不算，超过才算。
    let plain = running("s1", "l1");
    let mut infos = HashMap::new();
    track(&mut infos, "s1", NOW - 60_000);
    let plan = run_plan(&[plain.clone()], &settings, infos, &[]);
    assert!(find(&plan, "s1").is_none());
    let mut infos = HashMap::new();
    track(&mut infos, "s1", NOW - 60_001);
    let plan = run_plan(&[plain], &settings, infos, &[]);
    assert!(find(&plan, "s1").is_some());
}

#[test]
fn caretaker_inspect_is_pure_and_only_about_running_steps() {
    let settings = CcSettings::default();
    let _ = settings;
    let mut step = running("s1", "l1");
    assert_eq!(
        caretaker::inspect(&step, NOW - 599_000, NOW, 600, false),
        CaretakerAction::Leave
    );
    assert_eq!(
        caretaker::inspect(&step, NOW - 601_000, NOW, 600, false),
        CaretakerAction::Flag { idle_secs: 601 }
    );
    assert_eq!(
        caretaker::event_text(&step, CaretakerAction::Flag { idle_secs: 601 }),
        Some("步骤 1「步骤 s1」疑似卡住：10 分钟没有新进展，可打断或推进".to_string())
    );
    assert_eq!(
        caretaker::event_text(&step, CaretakerAction::Flag { idle_secs: 30 }),
        Some("步骤 1「步骤 s1」疑似卡住：1 分钟没有新进展，可打断或推进".to_string()),
        "不足一分钟按一分钟说"
    );
    step.suspected_stuck = true;
    step.stuck_since = Some(NOW - 1000);
    assert_eq!(
        caretaker::inspect(&step, NOW - 2000, NOW, 600, false),
        CaretakerAction::Leave,
        "标记之后没有新进展"
    );
    assert_eq!(
        caretaker::inspect(&step, NOW - 500, NOW, 600, false),
        CaretakerAction::Clear
    );
    step.status = StepStatus::Completed;
    assert_eq!(
        caretaker::inspect(&step, 0, NOW, 600, false),
        CaretakerAction::Leave
    );
    assert_eq!(caretaker::event_text(&step, CaretakerAction::Leave), None);
}

#[test]
fn progress_timestamps_are_persisted_lazily() {
    let settings = CcSettings::default();
    let all = vec![running("a", "l1"), running("b", "l2")];
    let mut infos = HashMap::new();
    track(&mut infos, "a", BASE_MS + 10_000);
    track(&mut infos, "b", BASE_MS + 40_000);
    let plan = run_plan(&all, &settings, infos, &[]);
    assert!(plan.updates.is_empty() && plan.events.is_empty());
    assert_eq!(plan.progress, vec![("b".to_string(), BASE_MS + 40_000)]);
}

/// 需求3 第 4 件-⑥（验收 7）：看护分清「还在跑」与「卡死」——这一轮正在跑工具 / 命令
/// 的（整库测试、打包这类长而正常的活），静默线对齐常规时长（30 分钟）；常规时长内
/// 不打扰主智能体，过了线照旧标。不在工具里的轮次照旧用配置的阈值。
#[test]
fn a_running_tool_call_gets_the_regular_duration_silence_line() {
    let mut step = running("s1", "l1");
    // 在跑命令：静默 20 分钟（超过默认阈值 10 分钟、在常规时长内）→ 不标。
    assert_eq!(
        caretaker::inspect(&step, NOW - 20 * 60 * 1000, NOW, 600, true),
        CaretakerAction::Leave,
        "整库测试 / 打包的常规时长内不打扰主智能体"
    );
    // 在跑命令：静默 31 分钟（常规时长之外）→ 照旧标。
    assert!(matches!(
        caretaker::inspect(&step, NOW - 31 * 60 * 1000, NOW, 600, true),
        CaretakerAction::Flag { .. }
    ));
    // 不在命令里：照旧 10 分钟线（真在卡死的照旧报）。
    assert_eq!(
        caretaker::inspect(&step, NOW - 599_000, NOW, 600, false),
        CaretakerAction::Leave
    );
    assert!(matches!(
        caretaker::inspect(&step, NOW - 601_000, NOW, 600, false),
        CaretakerAction::Flag { .. }
    ));
    // 用户把阈值调大过默认值时，在跑命令的线也跟着放大（不倒退回 30 分钟以内）。
    assert_eq!(
        caretaker::inspect(&step, NOW - 40 * 60 * 1000, NOW, 3600, true),
        CaretakerAction::Leave
    );
    let _ = &mut step;
}
