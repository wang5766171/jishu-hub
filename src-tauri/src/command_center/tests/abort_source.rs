//! 分清是谁中止的（v0.10.2 需求15 批次02，02 的 16.2 第 3 点）。
//!
//! 回合以中止收场、又不是引擎自己要求的那几种，要分清来路：
//! - **人停的**（步骤会话页里的停止按钮，`abort_chat` 先打标记）：写「已打断（你在会话里点了停止）」，
//!   停给人，不请主会话；
//! - **系统停的**（运行时自愈 / 重派撞车 / 应用重启不自动重试）：写「被系统中止：<原因>」，全托管、
//!   智能审核请主会话处置一次，人工审核停给人；
//! - 旧一轮的**幽灵收场**（运行时把刚发的那句话缓冲重发）：吞掉，新一轮照常跑。

use super::support::{text_event, until, Harness};
use crate::command_center::model::*;

/// 运行时自愈的中止（那条话被拒收、没有发出去）：全托管下先问主会话，考卷写明是被系统中止的。
#[tokio::test]
async fn a_runtime_self_abort_is_recorded_as_system_and_asks_the_lead() {
    let h = Harness::new();
    let (task, _step, key) = h.start_single(Tier::FullAuto).await;
    h.push(&key, vec![text_event("做了一半")]);
    // 事件门看到运行时的「系统停的」标记（那条话被拒收）。
    h.svc.note_runtime_abort(
        &key,
        "智能体仍在执行上一任务，系统把滞留的那一轮停掉了",
        false,
    );
    let passed = h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    assert_eq!(passed.len(), 1, "回合结束照常放行给界面");
    h.tick().await;
    let after = h.step(&task.id, "干活");
    assert_eq!(after.status, StepStatus::Interrupted);
    assert_eq!(
        after.attention,
        Attention::Blocked,
        "等着处置的，进处理面板"
    );
    assert!(h.has_event(
        "步骤 1「干活」被系统中止：智能体仍在执行上一任务，系统把滞留的那一轮停掉了，已有产出保留"
    ));
    // 全托管：请主会话处置（测试里它默认回「交给人」）。
    until(|| h.handle_sends().len() == 1).await;
    let exam = h.handle_sends()[0].message.clone();
    assert!(
        crate::command_center::tests::support::strip_lead_marker(&exam)
            .contains("这一轮是被系统中止的"),
        "考卷要写明是被系统中止的：{exam}"
    );
    h.settle().await;
    assert!(h.has_event("被系统中止后分派者看过，认为需要你来决定"));
    assert_eq!(h.task(&task.id).status, TaskStatus::Attention);
}

/// 同一种系统中止，人工审核档不问主会话，直接停给人。
#[tokio::test]
async fn a_runtime_self_abort_under_manual_review_stops_for_the_user() {
    let h = Harness::new();
    let (task, _step, key) = h.start_single(Tier::ManualReview).await;
    h.push(&key, vec![text_event("做了一半")]);
    h.svc.note_runtime_abort(
        &key,
        "智能体仍在执行上一任务，系统把滞留的那一轮停掉了",
        false,
    );
    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    h.tick().await;
    h.settle().await;
    let after = h.step(&task.id, "干活");
    assert_eq!(after.status, StepStatus::Interrupted);
    assert_eq!(
        after.attention,
        Attention::Blocked,
        "停给人：步骤带注意标记"
    );
    assert_eq!(
        h.task(&task.id).status,
        TaskStatus::Attention,
        "任务进「需要你处理」"
    );
    assert!(
        h.handle_sends().is_empty(),
        "人工审核不请主会话，直接停给人"
    );
}

/// 没打到标记的外部中止（又冒出一条新的来路）：按系统停的对待，不能悄悄挂成没人管的「已打断」。
#[tokio::test]
async fn an_unmarked_external_abort_falls_back_to_the_system_path() {
    let h = Harness::new();
    let (task, _step, key) = h.start_single(Tier::FullAuto).await;
    h.push(&key, vec![text_event("做了一半")]);
    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    h.tick().await;
    let after = h.step(&task.id, "干活");
    assert_eq!(after.status, StepStatus::Interrupted);
    assert_eq!(after.attention, Attention::Blocked);
    assert!(h.has_event("被系统中止：原因没有报上来"));
    until(|| h.handle_sends().len() == 1).await;
    h.settle().await;
}

/// 旧一轮的幽灵收场：打断后马上重试，重试的新话在运行时排着（旧一轮停掉后会重发）——旧一轮的
/// 「中止」不能再被当成新一轮的结局，新一轮照常跑、照常复核。
#[tokio::test]
async fn a_ghost_abort_of_the_stale_round_is_swallowed_and_the_new_round_runs() {
    let h = Harness::new();
    let (task, step, key) = h.start_single(Tier::FullAuto).await;
    h.push(&key, vec![text_event("做了一半")]);
    // 人打断、马上重试：中止在旧一轮那边收场之前，新一轮已经排进去了。
    h.svc.interrupt_step(&step.id).await.unwrap();
    h.svc.retry_step(&step.id).await.unwrap();
    until(|| h.executor_sends().len() == 2).await;
    let key = h.step_key(&h.step(&task.id, "干活")).await;
    // 旧一轮被运行时停掉：先到「系统停的、那句话会重发」标记，再到旧一轮的中止收场。
    h.svc.note_runtime_abort(
        &key,
        "发新话时上一轮还没停下来，系统先把旧的一轮停掉了",
        true,
    );
    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    h.tick().await;
    h.settle().await;
    let step = h.step(&task.id, "干活");
    assert_eq!(
        step.status,
        StepStatus::Running,
        "幽灵收场被吞掉，新一轮照常跑"
    );
    assert!(
        !h.has_event("被系统中止"),
        "不写「被系统中止」：那不是这一轮的结局"
    );
    assert!(h.handle_sends().is_empty(), "不用请主会话处置");
    // 重发的那一轮正常收场：照常复核（分派者的第 2 次调用）、照常完成。
    h.push(
        &key,
        vec![
            text_event("按重发的那句做完了"),
            TapEvent::TurnComplete {
                end: TurnEnd::Complete,
            },
        ],
    );
    h.tick_now().await;
    h.dispatcher_reply(2, "{\"verdict\": \"done\", \"note\": \"做完了\"}")
        .await;
    until(|| h.step(&task.id, "干活").status == StepStatus::Completed).await;
}

/// 人停的不请主会话（对照：系统停的才问）——用智能审核档再钉一遍。
#[tokio::test]
async fn a_user_stop_never_reaches_the_lead() {
    let h = Harness::new();
    let (task, _step, key) = h.start_single(Tier::SmartReview).await;
    h.push(&key, vec![text_event("做了一半")]);
    h.svc.note_user_abort(&key);
    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    h.tick().await;
    h.settle().await;
    let after = h.step(&task.id, "干活");
    assert_eq!(after.status, StepStatus::Interrupted);
    assert_eq!(after.attention, Attention::None);
    assert!(h.has_event("（你在会话里点了停止），已有产出保留"));
    assert!(h.handle_sends().is_empty(), "人停的不请主会话");
}
