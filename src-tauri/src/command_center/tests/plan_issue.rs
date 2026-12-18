//! 「方案调整没成功要让人看见」（v0.10.2 需求15 批次02，02 的 17.3）：主会话交的调整方案
//! 没成功（等待超时 / 被搅了 / 没通过校验）时，时间线记一条 `plan_issue`，任务详情带着它
//! （`Task.last_plan_issue`），之后有方案成功落地时清空。任务不停（现状）。

use super::support::*;
use crate::command_center::model::*;

/// 一个停在「方案待确认」的任务（调整方案失败的用例底座）。
async fn awaiting_plan(h: &Harness) -> Task {
    let task = h.create_gated(Tier::FullAuto).await;
    h.dispatch_plan(&task.id, &plan(&[("s1", "写接口", PROJECT_A, &[])]))
        .await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Confirming);
    task
}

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

fn last_issue(h: &Harness, task: &Task) -> Option<String> {
    h.svc
        .get_task(&task.id)
        .unwrap()
        .task
        .last_plan_issue
        .map(|issue| issue.text)
}

/// 等到时限：`plan_issue` 写明等待超时，任务详情带着它；任务不停（回到原方案该在的状态）。
#[tokio::test]
async fn a_timed_out_replan_leaves_a_plan_issue() {
    let h = Harness::new();
    let task = awaiting_plan(&h).await;

    let replan = spawn_replan(&h, &task.id, "随便改改");
    h.await_dispatcher(2).await;
    h.clock.advance_secs(600);
    until(|| h.task(&task.id).status != TaskStatus::Dispatching).await;
    assert!(replan
        .await
        .unwrap()
        .unwrap_err()
        .contains("等待分派者回应超时"));
    h.settle().await;
    assert!(h.has_kind("plan_issue"));
    assert!(h.has_event("等待超时：出方案超过 600 秒还没拿到"));
    let issue = last_issue(&h, &task).expect("任务详情带着它");
    assert!(issue.contains("等待超时"));
    assert_eq!(
        h.task(&task.id).status,
        TaskStatus::Confirming,
        "任务不停：回到原方案该在的状态"
    );
}

/// 调整那一轮被人点停：`plan_issue` 写明是被你点停的。
#[tokio::test]
async fn a_stopped_replan_leaves_a_plan_issue() {
    let h = Harness::new();
    let task = awaiting_plan(&h).await;

    let replan = spawn_replan(&h, &task.id, "随便改改");
    h.dispatcher_end(2, "", TurnEnd::Aborted).await;
    assert!(replan.await.unwrap().unwrap_err().contains("被中止"));
    h.settle().await;
    assert!(h.has_event("被你点停了，方案没有改动"));
    assert_eq!(
        last_issue(&h, &task).as_deref(),
        Some("被你点停了，方案没有改动")
    );
}

/// 连续三次都没通过校验：`plan_issue` 带上具体原因。
#[tokio::test]
async fn a_replan_failing_validation_leaves_a_plan_issue_with_the_reason() {
    let h = Harness::new();
    let task = awaiting_plan(&h).await;

    let replan = spawn_replan(&h, &task.id, "随便改改");
    for n in 2..=4 {
        h.await_dispatcher(n).await;
        h.dispatcher_reply(n, "我觉得应该先这样再那样，总之你听懂了吧")
            .await;
    }
    assert!(replan
        .await
        .unwrap()
        .unwrap_err()
        .contains("输出里没有 JSON 对象"));
    h.settle().await;
    assert!(h.has_kind("plan_issue"));
    let issue = last_issue(&h, &task).expect("任务详情带着它");
    assert!(
        issue.starts_with("没通过校验："),
        "写明是没通过校验，带上具体原因：{issue}"
    );
}

/// 之后有方案成功落地：`last_plan_issue` 清空。
#[tokio::test]
async fn a_successful_replan_clears_the_issue() {
    let h = Harness::new();
    let task = awaiting_plan(&h).await;

    // 先失败一次（被人点停）。
    let replan = spawn_replan(&h, &task.id, "随便改改");
    h.dispatcher_end(2, "", TurnEnd::Aborted).await;
    assert!(replan.await.unwrap().unwrap_err().contains("被中止"));
    h.settle().await;
    assert!(last_issue(&h, &task).is_some(), "先挂着一条");

    // 再调成：方案成功落地，挂着的说明清空。
    let replan = spawn_replan(&h, &task.id, "把测试并进写接口那一步");
    h.await_dispatcher(3).await;
    h.dispatcher_reply(3, &plan(&[("s1", "写接口", PROJECT_A, &[])]))
        .await;
    assert!(replan.await.unwrap().is_ok());
    h.settle().await;
    assert_eq!(last_issue(&h, &task), None, "方案成功落地：清空");
    assert!(h.has_kind("plan_issue"), "时间线上那一条还在");
}
