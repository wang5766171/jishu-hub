//! 以运行时为准（v0.10.2 需求15 批次12）：「这一步的会话里还有没有一轮在跑」不再只看引擎自己的追踪表。
//!
//! 2026-12-21 公司机：模型接口连报两次 429，运行时把第一次的出错收场发给了指挥台，步骤被记成失败、
//! 追踪撕了，执行者却在退避重试之后接着跑；主会话每「让它接着做」一次，运行时就先把正在跑的那一轮
//! 停掉，停掉的收场又被记成「被系统中止」——4 分钟烧完 10 次自动处置。取消任务时也没人通知那条
//! 不再追踪的会话停下。这组用例钉住引擎这一侧的四处：出错 / 重发的收场先问运行时（[`Harness::push`]
//! 之后步骤还在执行中）；推进一句话插进正在跑的那一轮、不另起一轮；发新话之前先问运行时；取消 / 跳过
//! 按档案里的会话号把不追踪的会话也停掉。运行时那一侧（重试中的出错不算收场、重发只发一条收场）在
//! `pi_rpc_runtime` 的用例里。

use super::support::*;
use crate::command_center::model::*;
use crate::command_center::prompts::FollowUpSource;

const DONE: &str = r#"{"verdict": "done", "note": "做得不错"}"#;

fn step_of(h: &Harness, task: &Task) -> Step {
    h.step(&task.id, "干活")
}

/// 执行者发了一条命令之后还在干活（这一轮有产出）。
fn ran_a_command(h: &Harness, key: &str) {
    h.push(
        key,
        vec![TapEvent::ToolStart {
            name: "bash".into(),
        }],
    );
}

/// 新会话一起就解析出真实会话号并落档（真实路径里就是这样）：后面按档案里的会话号才找得到它。
fn resolve_real_session(h: &Harness, key: &str) {
    h.push(
        key,
        vec![TapEvent::SessionResolved {
            native_id: "real-1".into(),
        }],
    );
}

/// 这一步被系统中止（运行时自愈那种，不是重发）：步骤转已打断、追踪撤掉、请了一次主会话（假分派者
/// 默认回「交给人」）。返回停下之后的步骤。
async fn interrupted_by_system(h: &Harness, task: &Task, key: &str) -> Step {
    ran_a_command(h, key);
    h.svc.note_runtime_abort(
        &key,
        "智能体仍在执行上一任务，系统把滞留的那一轮停掉了",
        false,
    );
    h.push(
        key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    h.tick().await;
    let step = step_of(h, task);
    assert_eq!(step.status, StepStatus::Interrupted);
    assert!(
        h.svc.tracked_key_for_step(&step.id).is_none(),
        "已打断：追踪撤了（引擎的账上这一步没有在跑的一轮）"
    );
    step
}

// ── 收场先问运行时 ─────────────────────────────────────────────────────────

/// 模型接口出错、引擎在退避重试：出错收场到达时运行时说这一轮还在跑——这份收场不作数，步骤照旧
/// 执行中、不标失败、不请主会话；重试成功后这一轮照常跑完、照常复核。
#[tokio::test]
async fn a_retrying_provider_error_does_not_fail_the_step_while_the_turn_is_alive() {
    let h = Harness::new();
    let (task, _step, key) = h.start_single(Tier::FullAuto).await;
    resolve_real_session(&h, &key);
    ran_a_command(&h, &key);
    // 运行时：这一轮还在跑（pi 在退避重试）。
    h.launcher.mark_running(&key);

    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Error,
        }],
    );
    h.tick().await;
    let step = step_of(&h, &task);
    assert_eq!(step.status, StepStatus::Running, "出错收场没有当成结束");
    assert!(!h.has_event("已标记为失败"), "不写「失败」");
    assert!(h.handle_sends().is_empty(), "不请主会话处置");
    assert!(
        h.launcher.turn_running_calls().contains(&key),
        "收场处理前问了运行时"
    );

    // 重试成功、这一轮跑完：照常复核。
    h.push(
        &key,
        vec![text_event("做完了\nSTEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.dispatcher_reply(2, DONE).await;
    until(|| step_of(&h, &task).status == StepStatus::Completed).await;
    h.settle().await;
}

/// 真收场在「这份不作数收场已被巡检交出去」和收场 job 实跑的间隙里到达：rearm 核对发现追踪里的
/// 收场已经不是那份出错收场——不清它，只复位「已处理」，下一轮快照把真收场照常交出去；这一轮
/// 照常复核收场，步骤不挂在「执行中」等看护来救。
#[tokio::test]
async fn a_true_settlement_arriving_inside_the_rearm_window_is_not_cleared() {
    let h = Harness::new();
    let (task, step, key) = h.start_single(Tier::FullAuto).await;
    resolve_real_session(&h, &key);
    ran_a_command(&h, &key);
    h.launcher.mark_running(&key);

    // 出错收场先到、被快照交出去处理（这一步只走到巡检的「已处理」置位，job 还没实跑）。
    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Error,
        }],
    );
    h.svc.mark_end_handled(&step.id);
    // 真收场在窗口里到达，覆盖了那份出错收场（同轮：轮号不变，判别从 Error 变 Complete）。
    h.push(
        &key,
        vec![text_event("做完了\nSTEP_RESULT: done"), complete_event()],
    );
    // 收场 job 实跑到「不作数」分支：核对后不清真收场。
    h.svc.rearm_turn(&step.id, TurnEnd::Error, h.svc.now());
    let outcome = h
        .svc
        .tracker_snapshot()
        .get(&step.id)
        .and_then(|info| info.outcome.as_ref().map(|o| o.end));
    assert_eq!(
        outcome,
        Some(TurnEnd::Complete),
        "真收场还在、会被下一轮快照交出去"
    );
    // 下一轮巡检把它交出去：照常复核、照常收场（不等结算，先把复核的答复给上）。
    h.tick_now().await;
    h.dispatcher_reply(2, DONE).await;
    until(|| step_of(&h, &task).status == StepStatus::Completed).await;
    h.settle().await;
}

/// 运行时说这一轮已经不在跑了（答 `None` / `Some(false)`）：出错收场照旧处理——有产出后出错，
/// 标失败、请主会话（原有行为不变）。
#[tokio::test]
async fn an_error_settlement_still_fails_the_step_when_the_runtime_says_the_turn_is_over() {
    let h = Harness::new();
    let (task, _step, key) = h.start_single(Tier::FullAuto).await;
    resolve_real_session(&h, &key);
    ran_a_command(&h, &key);
    // 不标在跑：假运行时对这条会话答 None（进程表里没有）。
    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Error,
        }],
    );
    h.tick().await;
    let step = step_of(&h, &task);
    assert_eq!(
        step.status,
        StepStatus::Failed,
        "重试用尽真的出错：照旧标失败"
    );
    assert_eq!(h.handle_sends().len(), 1, "照旧请主会话处置");
    h.settle().await;
}

/// 旧一轮的出错收场先落在新一轮的追踪上把 `end` 占了、带「重发」标记的中止随后才到（2026-12-21
/// 公司机上运行时发两条收场时的顺序）：引擎认「重发」标记 + 运行时说在跑，这份收场照样不作数——
/// 步骤不被记成「被系统中止」、不请主会话；新一轮照常跑、照常复核。
#[tokio::test]
async fn a_resend_abort_behind_a_stale_error_does_not_interrupt_the_step() {
    let h = Harness::new();
    let (task, _step, key) = h.start_single(Tier::FullAuto).await;
    resolve_real_session(&h, &key);
    ran_a_command(&h, &key);
    h.launcher.mark_running(&key);
    // 运行时「停旧一轮重发」：标记在前，两条收场（旧的出错 + 中止）紧跟着到，巡检还没来得及跑。
    h.svc.note_runtime_abort(
        &key,
        "发新话时上一轮还没停下来，系统先把旧的一轮停掉了",
        true,
    );
    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Error,
        }],
    );
    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    h.tick().await;
    let step = step_of(&h, &task);
    assert_eq!(step.status, StepStatus::Running, "重发带来的收场不作数");
    assert!(!h.has_event("被系统中止"));
    assert!(h.handle_sends().is_empty(), "不请主会话处置");

    h.push(
        &key,
        vec![
            text_event("按分派者的话做完了\nSTEP_RESULT: done"),
            complete_event(),
        ],
    );
    h.tick_now().await;
    h.dispatcher_reply(2, DONE).await;
    until(|| step_of(&h, &task).status == StepStatus::Completed).await;
    h.settle().await;
}

// ── 推进：执行者还在跑就插话，不另起一轮 ────────────────────────────────────

/// 步骤的记录是「已打断」、追踪撤了，运行时却说执行者的会话里还有一轮在跑：主会话 / 人让它接着做，
/// 这句话插进正在跑的那一轮（引导插话），不往会话发新话（发了就把正在跑的那一轮杀了）；步骤回到
/// 执行中、追踪重新挂上；之后那一轮自己的收场照常复核。整条路上没有「被系统中止」。
#[tokio::test]
async fn a_continue_on_a_step_whose_turn_is_still_running_steers_instead_of_killing() {
    let h = Harness::new();
    let (task, _step, key) = h.start_single(Tier::FullAuto).await;
    resolve_real_session(&h, &key);
    let step = interrupted_by_system(&h, &task, &key).await;
    let handles_before = h.handle_sends().len();
    let interrupts_before = h
        .texts()
        .iter()
        .filter(|t| t.contains("被系统中止"))
        .count();
    // 运行时：这条会话其实还有一轮在跑。
    h.launcher.mark_running("real-1");

    let next = h
        .svc
        .advance_step(&step.id, "接着收尾，先写记录", FollowUpSource::Lead)
        .await
        .expect("推进成功");
    assert_eq!(next.status, StepStatus::Running, "回到执行中");
    assert_eq!(h.executor_sends().len(), 1, "没有往会话发第二条 prompt");
    assert_eq!(
        h.launcher.steers(),
        vec![("real-1".to_string(), "接着收尾，先写记录".to_string())],
        "这句话插进了正在跑的那一轮"
    );
    assert!(
        h.svc.tracked_key_for_step(&step.id).is_some(),
        "追踪重新挂上"
    );
    until(|| h.has_event("执行者还在跑，这句话插进了正在跑的那一轮：接着收尾，先写记录")).await;
    assert_eq!(h.handle_sends().len(), handles_before, "不另请主会话");

    // 正在跑的那一轮做完了：照常复核、照常收场。
    h.push(
        "real-1",
        vec![text_event("收尾完成\nSTEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.dispatcher_reply(2, DONE).await;
    until(|| step_of(&h, &task).status == StepStatus::Completed).await;
    h.settle().await;
    assert_eq!(
        h.texts()
            .iter()
            .filter(|t| t.contains("被系统中止"))
            .count(),
        interrupts_before,
        "推进之后没有再被系统中止"
    );
}

/// 插话送不进去（运行时拒收引导，E112）：也**不**另起一轮——发了新话就把正在跑的那一轮杀了。步骤照旧
/// 回到执行中、追踪挂上，等它收场；时间线写明这句话没送进去。
#[tokio::test]
async fn a_continue_still_does_not_kill_the_turn_when_the_steer_is_refused() {
    let h = Harness::new();
    let (task, _step, key) = h.start_single(Tier::FullAuto).await;
    resolve_real_session(&h, &key);
    let step = interrupted_by_system(&h, &task, &key).await;
    h.launcher.mark_running("real-1");
    h.launcher.fail_steer("Agent is not streaming");

    let next = h
        .svc
        .advance_step(&step.id, "接着做", FollowUpSource::User)
        .await
        .expect("推进成功");
    assert_eq!(next.status, StepStatus::Running, "回到执行中、等它收场");
    assert_eq!(h.executor_sends().len(), 1, "没有往会话发新话");
    assert!(h.svc.tracked_key_for_step(&step.id).is_some(), "追踪挂着");
    until(|| {
        h.has_event(
            "这句话没能插进正在跑的那一轮（Agent is not streaming）；没有另起一轮，等它收场",
        )
    })
    .await;
    h.settle().await;

    // 那一轮做完了：照常复核。
    h.push(
        "real-1",
        vec![text_event("做完了\nSTEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.dispatcher_reply(2, DONE).await;
    until(|| step_of(&h, &task).status == StepStatus::Completed).await;
    h.settle().await;
}

/// 步骤的记录停了、会话空闲（进程在、没有一轮在跑）：推进**也走引导**——运行时把引导改作一条新消息发出
/// （既有规矩），引擎这边不往会话发 prompt、另起一轮的事交给运行时；步骤回到执行中、追踪挂上。
#[tokio::test]
async fn a_continue_on_an_idle_session_goes_through_steer_and_the_runtime_resentds_it() {
    let h = Harness::new();
    let (task, _step, key) = h.start_single(Tier::FullAuto).await;
    resolve_real_session(&h, &key);
    let step = interrupted_by_system(&h, &task, &key).await;
    // 不标在跑：假运行时答 None（进程表里没有这条会话）。引导照旧送得进去（假的默认成功）。

    let next = h
        .svc
        .advance_step(&step.id, "接着做", FollowUpSource::User)
        .await
        .expect("推进成功");
    assert_eq!(next.status, StepStatus::Running);
    assert_eq!(
        h.launcher.steers(),
        vec![("real-1".to_string(), "接着做".to_string())],
        "走引导，不往会话发 prompt"
    );
    assert_eq!(h.executor_sends().len(), 1, "引擎没有另起一轮");
    assert!(
        h.svc.tracked_key_for_step(&step.id).is_some(),
        "追踪挂着等收场"
    );
    until(|| h.has_event("已推进步骤 1「干活」：接着做")).await;
    h.settle().await;

    // 运行时把引导改作的那一轮做完了：照常复核。
    h.push(
        "real-1",
        vec![text_event("做完了\nSTEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.dispatcher_reply(2, DONE).await;
    until(|| step_of(&h, &task).status == StepStatus::Completed).await;
    h.settle().await;
}

/// 引导送不进去、运行时也不说在跑（进程被回收 / 退出了）：这才作为新一轮拉起——唯一还能续上这条会话的
/// 办法。时间线照旧写「已推进」。
#[tokio::test]
async fn a_continue_launches_a_new_round_only_when_the_session_process_is_gone() {
    let h = Harness::new();
    let (task, _step, key) = h.start_single(Tier::FullAuto).await;
    resolve_real_session(&h, &key);
    let step = interrupted_by_system(&h, &task, &key).await;
    h.launcher.fail_steer("没有正在运行的会话");

    let next = h
        .svc
        .advance_step(&step.id, "接着做", FollowUpSource::User)
        .await
        .expect("推进成功");
    assert_eq!(next.status, StepStatus::Running);
    assert_eq!(h.executor_sends().len(), 2, "引导没处送：作为新一轮发了");
    assert!(
        h.svc.tracked_key_for_step(&step.id).is_some(),
        "新一轮挂上了追踪"
    );
    until(|| h.has_event("已推进步骤 1「干活」：接着做")).await;
    h.settle().await;
}

/// 步骤还在执行中、账上说这一轮不在跑（一份收场刚落到追踪上还没处理）、运行时却在跑：推进也走引导，
/// 不往会话发 prompt；那份带重发标记的收场随后被引擎按「运行时说在跑」丢掉，步骤一直在执行中。
#[tokio::test]
async fn an_advance_on_a_running_step_steers_whenever_the_runtime_says_the_turn_is_alive() {
    let h = Harness::new();
    let (task, _step, key) = h.start_single(Tier::FullAuto).await;
    resolve_real_session(&h, &key);
    ran_a_command(&h, &key);
    // 一份出错收场先落在追踪上（账上说不在跑了），巡检还没处理；运行时说这一轮其实在跑。
    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Error,
        }],
    );
    h.launcher.mark_running(&key);

    let next = h
        .svc
        .advance_step(
            &h.step(&task.id, "干活").id,
            "继续收尾",
            FollowUpSource::Lead,
        )
        .await
        .expect("推进成功");
    assert_eq!(next.status, StepStatus::Running);
    assert_eq!(
        h.launcher.steers(),
        vec![(key.clone(), "继续收尾".to_string())],
        "运行时说在跑：走引导"
    );
    assert_eq!(h.executor_sends().len(), 1, "没有往会话发 prompt");
    until(|| h.has_event("已向执行中的步骤 1「干活」补了一句话：继续收尾")).await;
    h.tick().await;
    assert_eq!(
        step_of(&h, &task).status,
        StepStatus::Running,
        "那份收场不作数"
    );

    h.push(
        &key,
        vec![text_event("做完了\nSTEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.dispatcher_reply(2, DONE).await;
    until(|| step_of(&h, &task).status == StepStatus::Completed).await;
    h.settle().await;
}

// ── 发新话之前先问运行时 ───────────────────────────────────────────────────

/// 重试（回队列、由巡检重新拉起）一条「记录停了、运行时还在跑」的步骤：不往会话发新话——追踪重新
/// 挂上，接着等它自己的收场；时间线写明。
#[tokio::test]
async fn a_retry_does_not_send_a_new_prompt_while_the_runtime_turn_is_alive() {
    let h = Harness::new();
    let (task, _step, key) = h.start_single(Tier::FullAuto).await;
    resolve_real_session(&h, &key);
    let step = interrupted_by_system(&h, &task, &key).await;
    h.launcher.mark_running("real-1");

    h.svc.retry_step(&step.id).await.expect("重新排队");
    until(|| h.has_event("执行者的会话里其实还有一轮在跑。接着等它收场")).await;
    until(|| step_of(&h, &task).status == StepStatus::Running).await;
    h.settle().await;
    assert_eq!(h.executor_sends().len(), 1, "没有往会话发第二条 prompt");
    assert!(
        h.svc.tracked_key_for_step(&step.id).is_some(),
        "追踪重新挂上"
    );

    // 那一轮做完了：照常复核。
    h.push(
        "real-1",
        vec![text_event("做完了\nSTEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.dispatcher_reply(2, DONE).await;
    until(|| step_of(&h, &task).status == StepStatus::Completed).await;
    h.settle().await;
}

// ── 取消 / 跳过：不追踪的会话也停 ───────────────────────────────────────────

/// 取消任务：步骤的记录早就停了（已打断）、追踪撤了，执行者那一轮还在跑——按档案里的会话号问运行时，
/// 在跑就中止。2026-12-21 公司机上就是这一步没停。
#[tokio::test]
async fn cancelling_the_task_stops_a_turn_the_engine_no_longer_tracks() {
    let h = Harness::new();
    let (task, _step, key) = h.start_single(Tier::FullAuto).await;
    resolve_real_session(&h, &key);
    interrupted_by_system(&h, &task, &key).await;
    h.launcher.mark_running("real-1");

    h.svc.cancel_task(&task.id).await.expect("取消");
    assert!(
        h.launcher.aborts().contains(&"real-1".to_string()),
        "不追踪的那条会话也被中止了：{:?}",
        h.launcher.aborts()
    );
    assert_eq!(h.task(&task.id).status, TaskStatus::Cancelled);
}

/// 取消任务：不追踪的会话运行时说没在跑——不去中止（进程表里没有，中止也没处送）。
#[tokio::test]
async fn cancelling_the_task_leaves_untracked_sessions_that_are_not_running_alone() {
    let h = Harness::new();
    let (task, _step, key) = h.start_single(Tier::FullAuto).await;
    resolve_real_session(&h, &key);
    interrupted_by_system(&h, &task, &key).await;
    h.svc.cancel_task(&task.id).await.expect("取消");
    assert!(h.launcher.aborts().is_empty(), "{:?}", h.launcher.aborts());
}

/// 跳过一条「记录停了、运行时还在跑」的步骤：同样把它停掉。
#[tokio::test]
async fn skipping_a_step_stops_a_turn_the_engine_no_longer_tracks() {
    let h = Harness::new();
    let (task, _step, key) = h.start_single(Tier::FullAuto).await;
    resolve_real_session(&h, &key);
    let step = interrupted_by_system(&h, &task, &key).await;
    h.launcher.mark_running("real-1");

    let next = h.svc.skip_step(&step.id).await.expect("跳过");
    assert_eq!(next.status, StepStatus::Skipped);
    assert!(
        h.launcher.aborts().contains(&"real-1".to_string()),
        "不追踪的那条会话也被中止了：{:?}",
        h.launcher.aborts()
    );
}
