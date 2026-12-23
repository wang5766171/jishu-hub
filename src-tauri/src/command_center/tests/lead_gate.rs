//! 「请主会话」通道的全局同时在跑上限（v0.10.3 需求2 并入第 6 件）。
//!
//! 两个场景：
//! - 名额原语本身（[`CommandCenterService::acquire_lead_slot`]）：满了排队、空出名额排队的拿到。
//! - 引擎的问接上了闸：六个任务同时请主会话（复核），同时在跑的不超过 [`LEAD_TURN_LIMIT`]，
//!   超出的排队；一轮收场空出名额，排队的接着发起。每个任务自己的锁（同一任务同一时刻
//!   只做一件）是既有行为，[`super::live_turn`] 那一组照旧守着，这里不重复。

use super::support::*;
use crate::command_center::model::*;
use crate::command_center::LEAD_TURN_LIMIT;

const DONE: &str = r#"{"verdict": "done", "note": "做得不错"}"#;

/// 没满立刻拿到：限额之内不排队（平时复核 / 裁决的常态）。
#[tokio::test]
async fn lead_slots_are_handed_out_up_to_the_limit() {
    let h = Harness::new();
    let mut held = Vec::new();
    for i in 0..LEAD_TURN_LIMIT {
        held.push(h.svc.acquire_lead_slot(&format!("t{i}"), "test").await);
    }
    assert_eq!(held.len(), LEAD_TURN_LIMIT, "上限之内各拿各的，互不阻塞");
}

/// 占满之后下一个排队；空出一个名额，排队的拿到。
#[tokio::test]
async fn lead_slot_queue_waits_until_a_slot_frees() {
    let h = Harness::new();
    let mut held = Vec::new();
    for i in 0..LEAD_TURN_LIMIT {
        held.push(h.svc.acquire_lead_slot(&format!("t{i}"), "test").await);
    }
    // 上限占满：下一个还在排队（等一小段真实时间也不 ready）。
    let mut queued = std::pin::pin!(h.svc.acquire_lead_slot("t-queued", "test"));
    for _ in 0..20 {
        tokio::task::yield_now().await;
    }
    let probe = tokio::time::timeout(std::time::Duration::from_millis(0), queued.as_mut()).await;
    assert!(probe.is_err(), "名额占满时后来的应该还在排队");
    // 还回去一个：排队的立刻拿到。
    drop(held.remove(0));
    let permit = tokio::time::timeout(std::time::Duration::from_secs(5), queued.as_mut())
        .await
        .expect("空出名额后排队的那一个应该拿到");
    drop(permit);
    drop(held);
}

/// 六个任务同时请主会话（复核）：同时在跑的不超过上限，超出的排队；一轮收场、
/// 空出名额，排队的接着发起；六个步骤最终都复核完成。
#[tokio::test]
async fn dispatcher_asks_queue_behind_the_global_limit_and_drain() {
    let h = Harness::new();
    let mut tasks = Vec::new();
    let mut keys = Vec::new();
    for _ in 0..(LEAD_TURN_LIMIT + 2) {
        let (task, _, key) = h.start_single(Tier::FullAuto).await;
        tasks.push(task);
        keys.push(key);
    }
    // 建六个任务各发过一次出方案，这是分派者调用的基线；后面数的是复核。
    let baseline = h.dispatcher_calls();
    // 六个执行者都「说做完了」，巡检把它们交给分派者复核——六路同时请主会话。
    for key in &keys {
        h.push(
            key,
            vec![text_event("干完了\nSTEP_RESULT: done"), complete_event()],
        );
    }
    h.tick_now().await;
    // 同时在跑的只到上限：上限个发出去了，剩下两个还在排队。
    until(|| h.dispatcher_calls() >= baseline + LEAD_TURN_LIMIT).await;
    // 给一点真实时间：没闸的话六个复核在这段时间里全都会发出去；有闸就永远停在基线+上限。
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    assert_eq!(
        h.dispatcher_calls(),
        baseline + LEAD_TURN_LIMIT,
        "超出的请主会话必须排队，不能一起发起"
    );
    // 一轮收场（分派者复核通过）空出名额，排队的接着发起：先到上限+1 个，再收一轮到全部。
    h.dispatcher_reply(baseline + 1, DONE).await;
    until(|| h.dispatcher_calls() >= baseline + LEAD_TURN_LIMIT + 1).await;
    h.dispatcher_reply(baseline + 2, DONE).await;
    until(|| h.dispatcher_calls() >= baseline + LEAD_TURN_LIMIT + 2).await;
    // 剩下的照常答完：六个步骤都复核完成。
    for i in 3..=LEAD_TURN_LIMIT + 2 {
        h.dispatcher_reply(baseline + i, DONE).await;
    }
    for task in &tasks {
        until(|| h.step(&task.id, "干活").status == StepStatus::Completed).await;
    }
    assert!(
        h.svc.last_tick_error().is_none(),
        "引擎报了内部错误：{:?}",
        h.svc.last_tick_error()
    );
}
