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

// ── 2026-12-26 批次06 反馈：调整方案落地前的影响面回执与确认门 ───────────────

fn turn_kinds(h: &Harness, task_id: &str) -> Vec<String> {
    h.svc
        .dispatcher_transcript(task_id)
        .unwrap()
        .into_iter()
        .map(|t| t.kind)
        .collect()
}

/// 影响面回执 + 确认门（验收 5 / 6）：会停掉在跑步骤的调整，校验通过后时间线先出 `replan_impact`
/// （四个计数），分派者被再问一轮 `replan_confirm`（考卷写明要停掉的那一步），答 land 才落地；
/// 改前校验一过直接落地、没有第二轮。
#[tokio::test]
async fn a_replan_that_stops_running_steps_asks_the_lead_to_confirm_first() {
    let h = Harness::new();
    let (task, step, key) = h.start_single(Tier::FullAuto).await;
    assert_eq!(step.status, StepStatus::Running);

    let replan = spawn_replan(&h, &task.id, "这一步不做了，换个做法");
    h.await_dispatcher(2).await;
    // 新方案只留一个新步骤：在跑的「干活」被丢弃 → 将停掉 1 个在跑的步骤。
    h.dispatcher_reply(2, &plan(&[("s9", "换个做法", PROJECT_A, &[])]))
        .await;
    h.await_dispatcher(3).await;
    assert!(
        h.has_event("落地前的影响面：将停掉 1 个在跑的步骤（第 1 步「干活」）、新建 1 个、跳过 1 个、原地改 0 个"),
        "{:?}",
        h.texts()
    );
    assert!(h.kinds().contains(&"replan_impact".to_string()));
    // 确认门那一轮：种类 replan_confirm，考卷带影响面与要停掉的那一步。
    assert_eq!(h.dispatcher_calls(), 3, "校验通过后又问了一轮");
    let confirm = h.dispatcher_prompts()[2].clone();
    assert!(confirm.contains("这一步不做了，换个做法"), "{confirm}");
    assert!(
        confirm.contains("将停掉 1 个在跑的步骤（第 1 步「干活」）"),
        "{confirm}"
    );
    assert!(confirm.contains("【将停掉的在跑步骤】"));
    assert!(
        confirm.contains(r#"{"decision": "land"}"#) && confirm.contains(r#"{"decision": "drop"}"#)
    );
    assert_eq!(
        h.task(&task.id).status,
        TaskStatus::Dispatching,
        "确认之前不落地"
    );
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Running);

    h.dispatcher_reply(3, r#"{"decision": "land"}"#).await;
    let landed = replan.await.unwrap().unwrap();
    assert_eq!(landed.status, TaskStatus::Active);
    assert_eq!(
        turn_kinds(&h, &task.id),
        vec!["dispatch", "replan", "replan_confirm"],
        "分派者对话里看得到确认门那一轮"
    );
    let dropped = h.step(&task.id, "干活");
    assert_eq!(dropped.status, StepStatus::Skipped, "确认后按跳过收口");
    assert!(
        h.step(&task.id, "换个做法").id.ends_with("-s9"),
        "新步骤落了"
    );
    let applied = h
        .texts()
        .into_iter()
        .find(|t| t.starts_with("方案已调整"))
        .unwrap();
    assert!(
        applied.contains("新增 1 步") && applied.contains("不再保留 1 步"),
        "{applied}"
    );
    assert!(
        h.texts()
            .iter()
            .any(|t| t.contains("第 1 步「干活」正在执行，已停掉——已有产出保留")),
        "被丢弃的在跑步骤点名：{:?}",
        h.texts()
    );
    assert!(h.has_event("正在执行，新方案不再包含它：已停掉"));
    assert!(!h.has_event("原因没有报上来"));
    assert_eq!(h.launcher.aborts().len(), 1, "在跑的那一轮被中止");
    // 追踪留到那一轮收场（不再当场撕）：中止的收场到了，按引擎要的中止处理——不写「被系统中止：
    // 原因没有报上来」，步骤仍是跳过；收场后巡检清扫撤掉追踪。
    assert!(
        h.svc.tracked_key_for_step(&step.id).is_some(),
        "中止送出后追踪还留着等收场"
    );
    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    h.tick_now().await;
    h.settle().await;
    assert!(!h.has_event("原因没有报上来"), "{:?}", h.texts());
    assert!(!h.has_event("被系统中止"));
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Skipped);
    assert!(
        h.svc.tracked_key_for_step(&step.id).is_none(),
        "收场后清扫撤掉追踪"
    );
    // 落地成功：之前的方案问题清掉。
    assert!(h
        .svc
        .get_task(&task.id)
        .unwrap()
        .task
        .last_plan_issue
        .is_none());
}

/// 分派者放弃（验收 6）：答 drop → 不落地，时间线 `replan_dropped`、任务详情带 `plan_issue`、
/// 任务回原方案该在的状态、步骤行没动、在跑的那一轮没被中止。
#[tokio::test]
async fn a_dropped_confirmation_leaves_the_plan_untouched() {
    let h = Harness::new();
    let (task, step, _key) = h.start_single(Tier::FullAuto).await;
    let replan = spawn_replan(&h, &task.id, "这一步不做了");
    h.await_dispatcher(2).await;
    h.dispatcher_reply(2, &plan(&[("s9", "换个做法", PROJECT_A, &[])]))
        .await;
    h.await_dispatcher(3).await;
    h.dispatcher_reply(3, r#"{"decision": "drop"}"#).await;
    let error = replan.await.unwrap().unwrap_err();
    assert!(error.contains("分派者放弃了这次调整"), "{error}");
    h.settle().await;
    assert!(h.has_event("分派者放弃了这次调整（影响面：将停掉 1 个在跑的步骤"));
    assert_eq!(
        last_issue(&h, &task).as_deref(),
        Some("分派者没有确认落地：分派者放弃了这次调整（影响面：将停掉 1 个在跑的步骤（第 1 步「干活」）、新建 1 个、跳过 1 个、原地改 0 个），方案没有改动")
    );
    assert_eq!(
        h.task(&task.id).status,
        TaskStatus::Active,
        "回原方案该在的状态"
    );
    let running = h.step(&task.id, "干活");
    assert_eq!(running.status, StepStatus::Running, "在跑的没被停");
    assert_eq!(running.instruction, step.instruction, "行上的内容没动");
    assert!(
        h.steps(&task.id)
            .iter()
            .all(|s| s.id != format!("{}-s9", task.id)),
        "新步骤没落"
    );
    assert!(h.launcher.aborts().is_empty(), "没有中止任何一轮");
    assert!(!h.has_kind("replan_applied"));
}

/// 答不出两次按放弃；等待确认超时与出方案失败同样收场（`plan_issue` 带原因）。
#[tokio::test]
async fn an_unanswered_confirmation_counts_as_dropped_and_a_timeout_is_noted() {
    let h = Harness::new();
    let (task, _, _key) = h.start_single(Tier::FullAuto).await;
    let replan = spawn_replan(&h, &task.id, "这一步不做了");
    h.await_dispatcher(2).await;
    h.dispatcher_reply(2, &plan(&[("s9", "换个做法", PROJECT_A, &[])]))
        .await;
    h.await_dispatcher(3).await;
    // 第一次答不出：带着纠正说明再问一次（第四轮考卷带【注意】）。
    h.dispatcher_reply(3, "好的，我看看").await;
    h.await_dispatcher(4).await;
    let again = h.dispatcher_prompts()[3].clone();
    assert!(again.contains("【注意】上一次的输出有问题"), "{again}");
    assert!(again.contains("没有认出你的决定"), "{again}");
    h.dispatcher_reply(4, "还是不答").await;
    let error = replan.await.unwrap().unwrap_err();
    assert!(
        error.contains("连续 2 次没有答出确认还是放弃，按放弃处理"),
        "{error}"
    );
    h.settle().await;
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Running);
    assert!(h.has_kind("plan_issue"));
    assert_eq!(h.task(&task.id).status, TaskStatus::Active);

    // 等确认超时。
    let task = h.task(&task.id);
    let replan = spawn_replan(&h, &task.id, "这一步不做了");
    h.await_dispatcher(5).await;
    h.dispatcher_reply(5, &plan(&[("s9", "换个做法", PROJECT_A, &[])]))
        .await;
    h.await_dispatcher(6).await;
    h.clock.advance_secs(600);
    until(|| h.task(&task.id).status != TaskStatus::Dispatching).await;
    let error = replan.await.unwrap().unwrap_err();
    assert!(error.contains("等待分派者回应超时"), "{error}");
    h.settle().await;
    assert!(h.has_event("等待分派者确认影响面超时，方案没有改动"));
    assert_eq!(
        last_issue(&h, &task).as_deref(),
        Some("等待确认超时：影响面确认超过 600 秒还没拿到")
    );
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Running);
}

/// 不停掉在跑步骤的调整（N = 0）不多问一句：分派者轮次数与从前一样，落地照旧。
#[tokio::test]
async fn a_replan_that_stops_nothing_lands_without_asking() {
    let h = Harness::new();
    let (task, step, _key) = h.start_single(Tier::FullAuto).await;
    let replan = spawn_replan(&h, &task.id, "再加一步");
    h.await_dispatcher(2).await;
    h.dispatcher_reply(
        2,
        &plan(&[
            ("s1", &step.title, PROJECT_A, &[]),
            ("s9", "加一步", PROJECT_A, &[]),
        ]),
    )
    .await;
    let landed = replan.await.unwrap().unwrap();
    assert_eq!(landed.status, TaskStatus::Active);
    assert_eq!(h.dispatcher_calls(), 2, "没有确认门那一轮");
    assert_eq!(turn_kinds(&h, &task.id), vec!["dispatch", "replan"]);
    assert!(
        h.has_event("落地前的影响面：不停掉任何在跑的步骤、新建 1 个、跳过 0 个、原地改 0 个"),
        "{:?}",
        h.texts()
    );
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Running);
    assert!(h.step(&task.id, "加一步").id.ends_with("-s9"));
}

/// 依赖对不上任务里的任何一步：出方案的重试循环里就退回、带着点名重出（验收 2）。
#[tokio::test]
async fn a_dependency_on_nothing_is_rejected_by_name_in_the_exam_loop() {
    let h = Harness::new();
    let (task, _, _key) = h.start_single(Tier::FullAuto).await;
    let replan = spawn_replan(&h, &task.id, "再加一步，接在第 3 步后面");
    h.await_dispatcher(2).await;
    // 「ghost」不是任务里的任何一步、也不在方案里：校验层以「不存在」点名是哪一步的哪一条、带着重出
    // （落地事务里 `replan_landing` 还有第二道 `check_replan_refs`，纯函数用例钉住）。
    h.dispatcher_reply(
        2,
        &r#"{"steps": [{"id": "s1", "title": "干活", "instruction": "执行：干活", "project": "D:/work/alpha", "depends_on": []}, {"id": "s9", "title": "加一步", "instruction": "执行：加一步", "project": "D:/work/alpha", "depends_on": ["ghost"]}]}"#,
    )
    .await;
    h.await_dispatcher(3).await;
    let corrected = h.dispatcher_prompts()[2].clone();
    assert!(
        corrected.contains("步骤「s9」依赖的步骤「ghost」不存在"),
        "{corrected}"
    );
    assert!(h.has_kind("dispatch_failed"));
    h.dispatcher_reply(
        3,
        &plan(&[
            ("s9", "加一步", PROJECT_A, &[]),
            ("s1", "干活", PROJECT_A, &[]),
        ]),
    )
    .await;
    let landed = replan.await.unwrap().unwrap();
    assert_eq!(landed.status, TaskStatus::Active);
    assert_eq!(
        h.dispatcher_calls(),
        3,
        "重出一次后落地，没有确认门（不停掉在跑的）"
    );
    assert!(h.step(&task.id, "加一步").id.ends_with("-s9"));
}
