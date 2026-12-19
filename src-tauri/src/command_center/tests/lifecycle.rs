//! 场景：取消任务、启动恢复、只读查询、设置、重新分派。

use super::support::*;
use crate::command_center::model::*;
use crate::command_center::prompts::FollowUpSource;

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

#[tokio::test]
async fn cancel_task_aborts_running_steps_and_voids_requests() {
    let h = Harness::new();
    let task = h.create(Tier::ManualReview).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "干活", PROJECT_A, &[]),
            ("s2", "另一件", PROJECT_B, &[]),
            ("s3", "后一步", PROJECT_A, &["s1"]),
        ]),
    )
    .await;
    h.tick().await;
    let s1 = h.step(&task.id, "干活");
    let k1 = h.step_key(&s1).await;
    let k2 = h.step_key(&h.step(&task.id, "另一件")).await;

    // 一个挂着等用户答复的请求。
    h.push(&k1, vec![approval_event("req-1")]);
    h.tick_now().await;
    h.dispatcher_key(2).await;
    h.dispatcher_reply(2, r#"{"summary": "s", "suggestion": "approve"}"#)
        .await;
    assert_eq!(h.request(0).state, "escalated");

    h.svc.cancel_task(&task.id).await.unwrap();
    let mut aborts = h.launcher.aborts();
    aborts.sort();
    let mut expected = vec![k1.clone(), k2.clone()];
    expected.sort();
    assert_eq!(aborts, expected, "执行中的回合都被中止");
    for title in ["干活", "另一件", "后一步"] {
        let step = h.step(&task.id, title);
        assert_eq!(step.status, StepStatus::Cancelled, "{title}");
        assert_eq!(step.attention, Attention::None);
        assert!(step.finished_at.is_some() && step.lease_token.is_none());
    }
    let cancelled = h.task(&task.id);
    assert_eq!(cancelled.status, TaskStatus::Cancelled);
    assert!(cancelled.finished_at.is_some());
    assert!(h.has_event("任务已取消，执行中的步骤已中止"));
    let rec = h.request(0);
    assert_eq!(rec.state, "failed");
    assert_eq!(rec.final_answer.as_deref(), Some("任务已取消，请求作废"));
    assert!(!h.svc.is_tracked(&k1) && !h.svc.is_tracked(&k2));

    // 之后什么都不再发生。
    let sends = h.launcher.sends().len();
    h.tick().await;
    h.tick().await;
    assert_eq!(h.launcher.sends().len(), sends);
    assert_eq!(h.svc.attention_count().unwrap(), 0);
    assert_eq!(h.svc.list_tasks().unwrap()[0].1.running_steps, 0);

    // 再取消一次是无害的；别的动作被拒绝。
    h.svc.cancel_task(&task.id).await.unwrap();
    assert!(h
        .svc
        .replan_task(&task.id, "再来")
        .await
        .unwrap_err()
        .contains("已取消"));
    assert!(h.svc.set_tier(&task.id, Tier::FullAuto).is_err());
    assert!(h.svc.cancel_task("no-such-task").await.is_err());
}

/// 托盘悬停提示要的是「需要你处理」的任务标题，最近的在前，条数和角标同一个口径（v0.10.1 需求1 C-5）。
#[test]
fn attention_titles_are_what_the_attention_count_counts_newest_first() {
    let h = Harness::new();
    for (i, status, updated) in [
        (1, TaskStatus::Attention, BASE_MS + 10),
        (2, TaskStatus::Active, BASE_MS + 90),
        (3, TaskStatus::Attention, BASE_MS + 50),
        (4, TaskStatus::Done, BASE_MS + 70),
    ] {
        let mut task = sample_task(&format!("t{i}"), status);
        task.title = format!("标题 {i}");
        task.updated_at = updated;
        h.store.insert_task(&task, &TaskContext::default()).unwrap();
    }
    let titles = h.svc.attention_titles().unwrap();
    assert_eq!(
        titles,
        vec!["标题 3".to_string(), "标题 1".to_string()],
        "只要「需要你处理」的，最近更新的在前"
    );
    assert_eq!(titles.len(), h.svc.attention_count().unwrap());
    assert_eq!(h.svc.attention_tasks().unwrap(), vec!["t3", "t1"]);
}

/// 一页纸批注第 7 条（用户 2026-12-04：「改成自动重试」）：应用重启时还在执行的步骤自动重新
/// 执行——重新排队，下一轮巡检接着**原来的会话**发指令，指令里带「被重启打断、先确认做到哪了」。
#[tokio::test]
async fn startup_recovery_automatically_reruns_running_steps() {
    let first = Harness::new();
    let task = first.create(Tier::FullAuto).await;
    first
        .dispatch_plan(
            &task.id,
            &plan(&[
                ("s1", "干活", PROJECT_A, &[]),
                ("s2", "另一件", PROJECT_B, &[]),
            ]),
        )
        .await;
    first.tick().await;
    assert_eq!(first.step(&task.id, "干活").status, StepStatus::Running);
    // 两步的会话号都已经记到步骤上（真实运行里事件门会把会话号落盘）。
    for (title, native) in [("干活", "native-1"), ("另一件", "native-2")] {
        let key = first.step_key(&first.step(&task.id, title)).await;
        first.push(
            &key,
            vec![TapEvent::SessionResolved {
                native_id: native.into(),
            }],
        );
    }
    first.tick().await;
    let before: Vec<(String, Option<String>)> = first
        .steps(&task.id)
        .into_iter()
        .map(|s| (s.title.clone(), s.session_id.clone()))
        .collect();
    assert!(before.iter().all(|(_, id)| id.is_some()), "{before:?}");

    // 应用重启：同一份档案库，新的引擎实例，内存里什么都没有。
    let second = first.reopen();
    second.svc.recover().await.unwrap();
    for (title, session_id) in &before {
        let step = second.step(&task.id, title);
        assert_eq!(step.status, StepStatus::Ready, "{title}：重新排队");
        assert_eq!(step.attention, Attention::None, "{title}：不进处理面板");
        assert!(step.lease_token.is_none(), "{title}：旧租约作废");
        assert!(step.error.is_none());
        assert_eq!(step.attempt, 0, "{title}：尝试次数从头数");
        assert_eq!(
            &step.session_id, session_id,
            "{title}：会话号不动，接着原来的会话做"
        );
    }
    assert!(second
        .store
        .list_events(&task.id, None)
        .unwrap()
        .iter()
        .any(|e| e
            .text
            .contains("应用重启时步骤被中断，已自动重新执行（接着原来的会话，先确认做到哪了）")));
    assert_eq!(second.task(&task.id).status, TaskStatus::Active);
    assert_eq!(second.svc.attention_count().unwrap(), 0, "没有要人处理的事");

    // 下一轮巡检就重新执行：发回原来的会话，指令带「被重启打断」的说明。
    second.tick().await;
    assert_eq!(second.step(&task.id, "干活").status, StepStatus::Running);
    let sends = second.executor_sends();
    assert_eq!(sends.len(), 2, "两步都重新发起");
    for sent in &sends {
        assert!(sent.session_id.is_some(), "发回原来的会话：{sent:?}");
        assert!(
            sent.message.contains("上一轮执行被应用重启打断"),
            "{:?}",
            sent.message
        );
        assert!(sent.message.contains("接着这个会话做"));
        assert!(sent.message.contains("已经完成的部分不要重做"));
        assert!(
            sent.message.contains("STEP_RESULT"),
            "照旧要求以结束标记收尾"
        );
    }
    // 说明只给重启后的第一轮：人打断再重试，新一轮不带它。
    let rerun = second.step(&task.id, "干活");
    let after = second.svc.interrupt_step(&rerun.id).await.unwrap();
    assert_eq!(after.status, StepStatus::Interrupted);
    let retried = second.svc.retry_step(&rerun.id).await.unwrap();
    assert_eq!(retried.status, StepStatus::Running);
    // 发指令是巡检里另起的后台任务：等它落地。
    until(|| second.executor_sends().len() == 3).await;
    let later = second.executor_sends();
    assert_eq!(later.len(), 3, "打断不另起一轮；重试另起一轮");
    assert!(
        !later[2].message.contains("上一轮执行被应用重启打断"),
        "人重试的不带自动重试的说明"
    );
}

/// 设置里关掉「重启后自动重试」（插件中心「任务指挥台」卡）：回到原先的做法——标「已打断」
/// 进处理面板，不自动续跑，等人推进或重试。
#[tokio::test]
async fn with_automatic_retry_switched_off_running_steps_stay_interrupted() {
    let first = Harness::new();
    let task = first.create(Tier::FullAuto).await;
    first
        .dispatch_plan(
            &task.id,
            &plan(&[
                ("s1", "干活", PROJECT_A, &[]),
                ("s2", "另一件", PROJECT_B, &[]),
            ]),
        )
        .await;
    first.tick().await;
    assert_eq!(first.step(&task.id, "干活").status, StepStatus::Running);

    let second = first.reopen();
    second
        .svc
        .set_settings(CcSettings {
            auto_retry_after_restart: false,
            ..CcSettings::default()
        })
        .unwrap();
    second.svc.recover().await.unwrap();
    for title in ["干活", "另一件"] {
        let step = second.step(&task.id, title);
        assert_eq!(step.status, StepStatus::Interrupted, "{title}");
        assert_eq!(step.attention, Attention::Blocked, "{title}：进入处理面板");
        assert_eq!(step.error.as_deref(), Some("应用重启时步骤被中断"));
        assert!(step.lease_token.is_none());
        assert!(step.finished_at.is_none());
    }
    assert_eq!(second.task(&task.id).status, TaskStatus::Attention);
    assert_eq!(second.svc.attention_count().unwrap(), 1);
    assert!(second
        .svc
        .get_task(&task.id)
        .unwrap()
        .events
        .iter()
        .any(|e| e
            .text
            .contains("应用重启时步骤被中断，已有产出保留，可推进或重试")));
    // 重启标下的「已打断」按「被系统中止」处理（v0.10.2 需求15 批次02）：全托管下两个步骤各请
    // 主会话看一次（测试里它默认回「交给人」），步骤不动、还是「已打断」。
    until(|| second.handle_sends().len() == 2).await;
    second.settle().await;
    for title in ["干活", "另一件"] {
        assert_eq!(
            second.step(&task.id, title).status,
            StepStatus::Interrupted,
            "{title}"
        );
    }
    assert!(second.has_event("被系统中止后分派者看过，认为需要你来决定"));

    // 不自动续跑；人推进之后才继续。
    second.tick().await;
    assert!(second.executor_sends().is_empty());
    assert_eq!(
        second.step(&task.id, "干活").status,
        StepStatus::Interrupted
    );
    let advanced = second
        .svc
        .advance_step(
            &second.step(&task.id, "干活").id,
            "接着做",
            FollowUpSource::User,
        )
        .await
        .unwrap();
    assert_eq!(advanced.status, StepStatus::Running);
    assert_eq!(second.executor_sends().len(), 1);
    assert!(second.executor_message("接着做").contains("接着做"));
    assert!(
        !second
            .executor_message("接着做")
            .contains("上一轮执行被应用重启打断"),
        "人推进的不带自动重试的说明"
    );
}

/// 「重启后自动重试」开着也只重新排队「执行中」的步骤：重启前人已经打断 / 跳过的步骤保持
/// 原样，不会因为一次重启被自作主张地再做一遍。
#[tokio::test]
async fn steps_a_human_already_stopped_stay_stopped_after_a_restart() {
    let first = Harness::new();
    let task = first.create(Tier::FullAuto).await;
    first
        .dispatch_plan(
            &task.id,
            &plan(&[
                ("s1", "干活", PROJECT_A, &[]),
                ("s2", "另一件", PROJECT_B, &[]),
                ("s3", "第三件", PROJECT_B, &[]),
            ]),
        )
        .await;
    first.tick().await;
    let stopped = first
        .svc
        .interrupt_step(&first.step(&task.id, "干活").id)
        .await
        .unwrap();
    assert_eq!(stopped.status, StepStatus::Interrupted);
    first
        .svc
        .skip_step(&first.step(&task.id, "另一件").id)
        .await
        .unwrap();
    assert_eq!(first.step(&task.id, "另一件").status, StepStatus::Skipped);
    assert_eq!(first.step(&task.id, "第三件").status, StepStatus::Running);

    let second = first.reopen();
    second.svc.recover().await.unwrap();
    assert_eq!(
        second.step(&task.id, "干活").status,
        StepStatus::Interrupted
    );
    assert_eq!(second.step(&task.id, "另一件").status, StepStatus::Skipped);
    assert_eq!(second.step(&task.id, "第三件").status, StepStatus::Ready);

    second.tick().await;
    let sends = second.executor_sends();
    assert_eq!(sends.len(), 1, "只有重启时还在执行的那一步重新发起");
    assert_eq!(
        second.step(&task.id, "干活").status,
        StepStatus::Interrupted
    );
    assert_eq!(second.step(&task.id, "另一件").status, StepStatus::Skipped);
    assert!(!second
        .store
        .list_events(&task.id, None)
        .unwrap()
        .iter()
        .any(
            |e| e.step_id.as_deref() == Some(second.step(&task.id, "干活").id.as_str())
                && e.text.contains("应用重启时步骤被中断，已自动重新执行")
        ));
}

/// 重启后重新执行的第一轮没发出去：「被重启打断」的标记不能跟着丢——自动重试的那一轮还得
/// 带这句说明（标记要到那一轮真的跑过才取走）。
#[tokio::test]
async fn a_failed_launch_keeps_the_restart_note_for_the_automatic_retry() {
    let first = Harness::new();
    let task = first.create(Tier::FullAuto).await;
    first
        .dispatch_plan(&task.id, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    first.tick().await;
    assert_eq!(first.step(&task.id, "干活").status, StepStatus::Running);
    let key = first.step_key(&first.step(&task.id, "干活")).await;
    first.push(
        &key,
        vec![TapEvent::SessionResolved {
            native_id: "native-1".into(),
        }],
    );
    first.tick().await;
    assert_eq!(
        first.step(&task.id, "干活").session_id.as_deref(),
        Some("native-1")
    );

    let second = first.reopen();
    second.launcher.fail_send(1, "引擎没起来");
    second.svc.recover().await.unwrap();
    // 不等后台任务清零：排定的自动重试在睡，`tick()` 会一直等它。
    second.tick_now().await;
    until(|| second.step(&task.id, "干活").attempt == 2).await;
    second
        .wait_event("这次没有跑起来（引擎没起来），10 秒后自动重试（第 1/2 次）")
        .await;

    second.clock.advance_secs(10);
    until(|| second.executor_sends().len() == 2).await;
    let sends = second.executor_sends();
    assert!(sends[0].message.contains("上一轮执行被应用重启打断"));
    assert!(
        sends[1].message.contains("上一轮执行被应用重启打断"),
        "第一轮没发出去，自动重试的那一轮仍带「被重启打断」的说明：{}",
        sends[1].message
    );
    assert!(
        sends[1].message.contains("接着这个会话做"),
        "会话号在：接着原来的会话"
    );
    assert_eq!(sends[1].session_id.as_deref(), Some("native-1"));

    // 只是发出去了还不算「跑过」（上一次就是发出去之前失败的）：标记还在。
    let rerun = second.step(&task.id, "干活");
    assert!(
        second.svc.is_restart_retry(&rerun.id),
        "重试的那一轮发出去了、还没跑：标记得留着"
    );

    // 这一轮真的跑过了（说了话、正常收场）：标记取走，复核照常进行。
    let key = second.step_key(&rerun).await;
    second.push(
        &key,
        vec![text_event("STEP_RESULT: done"), complete_event()],
    );
    second.tick_now().await;
    until(|| !second.svc.is_restart_retry(&rerun.id)).await;
    second.await_dispatcher(1).await;
    second.dispatcher_reply(1, r#"{"verdict": "done"}"#).await;
    second.tick().await;
    assert_eq!(second.step(&task.id, "干活").status, StepStatus::Completed);
}

/// 重启后重新执行的那一轮发出去就死了、什么都没产出：不算「跑过」——标记留着，
/// 自动重试的那一轮仍带「被重启打断」的说明。
#[tokio::test]
async fn a_restart_rerun_that_died_without_output_keeps_the_note_for_the_retry() {
    let first = Harness::new();
    let task = first.create(Tier::FullAuto).await;
    first
        .dispatch_plan(&task.id, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    first.tick().await;
    let key = first.step_key(&first.step(&task.id, "干活")).await;
    first.push(
        &key,
        vec![TapEvent::SessionResolved {
            native_id: "native-1".into(),
        }],
    );
    first.tick().await;

    let second = first.reopen();
    second.svc.recover().await.unwrap();
    second.tick().await;
    assert_eq!(second.executor_sends().len(), 1, "重启后自动重新执行");
    let step = second.step(&task.id, "干活");
    assert!(second.svc.is_restart_retry(&step.id));
    let key = second.step_key(&step).await;
    fail_turn(&second, &key, "模型进程崩了");
    second.tick_now().await;
    // 重启恢复把尝试次数清零了：重新执行那一次算第 1 次发起，这次是第 1 次自动重试、隔 10 秒。
    until(|| second.step(&task.id, "干活").attempt == 2).await;
    second
        .wait_event("这次没有跑起来（模型进程崩了），10 秒后自动重试（第 1/2 次）")
        .await;
    assert!(
        second.svc.is_restart_retry(&step.id),
        "没产出就死了：标记还在"
    );

    second.clock.advance_secs(10);
    until(|| second.executor_sends().len() == 2).await;
    let sends = second.executor_sends();
    assert!(
        sends[1].message.contains("上一轮执行被应用重启打断"),
        "{}",
        sends[1].message
    );
}

/// 步骤还没有会话号就被重启打断（重启发生在这一轮刚发出、会话号还没记下来的时候）：
/// 重新执行会开新会话，说明不能让人「接着这个会话做」。
#[tokio::test]
async fn a_step_without_a_session_restarts_from_scratch() {
    let first = Harness::new();
    let task = first.create(Tier::FullAuto).await;
    first
        .dispatch_plan(&task.id, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    first.tick().await;
    assert!(first.step(&task.id, "干活").session_id.is_none());

    let second = first.reopen();
    second.svc.recover().await.unwrap();
    // 启动恢复写的时间线只进档案库（不走事件出口）。
    assert!(second
        .store
        .list_events(&task.id, None)
        .unwrap()
        .iter()
        .any(|e| e
            .text
            .contains("应用重启时步骤被中断，已自动重新执行（原来的会话没记下来，从头执行）")));
    second.tick().await;
    let sends = second.executor_sends();
    assert_eq!(sends.len(), 1);
    assert!(sends[0].session_id.is_none(), "没有会话号可接：开新会话");
    assert!(sends[0].pending_key.is_some());
    assert!(
        sends[0].message.contains("原来的会话接不上了"),
        "{}",
        sends[0].message
    );
    assert!(!sends[0].message.contains("接着这个会话做"));
}

/// 任务停在「方案待确认」时，它名下还在执行的步骤被重启打断：照常重新排队，但这种任务要等人
/// 确认方案（巡检不推进），时间线上不能写「已自动重新执行」；确认之后才接着跑。
/// v0.10.2 需求15 起这个场景用人工审核的任务（调整后的方案照旧回「方案待确认」，02 第 4 节的
/// 规则表）；全托管 / 智能审核的不再回，另有用例钉着。
#[tokio::test]
async fn a_running_step_of_a_task_awaiting_confirmation_is_requeued_but_waits() {
    let first = Harness::new();
    let task = first.create_gated(Tier::ManualReview).await;
    first
        .dispatch_plan(&task.id, &plan(&[("s1", "写接口", PROJECT_A, &[])]))
        .await;
    first.svc.start_task(&task.id).await.unwrap();
    first.settle().await;
    let key = first.step_key(&first.step(&task.id, "写接口")).await;
    first.push(
        &key,
        vec![TapEvent::SessionResolved {
            native_id: "native-1".into(),
        }],
    );
    // 会话号要巡检一次才落到步骤上（重启发生在那之前就按「会话没记下来」处理，另有用例）。
    first.tick_now().await;
    assert_eq!(
        first.step(&task.id, "写接口").session_id.as_deref(),
        Some("native-1")
    );
    first.push(&key, vec![text_event("接口写了一半")]);
    // 在跑的时候改方案，新方案多了一步没开始的：任务回到「方案待确认」，在跑的照常跑。
    let replan = spawn_replan(&first, &task.id, "接口写完后加一步评审");
    first.await_dispatcher(2).await;
    first
        .dispatcher_reply(
            2,
            &plan(&[
                ("s1", "写接口", PROJECT_A, &[]),
                ("s2", "代码评审", PROJECT_A, &["s1"]),
            ]),
        )
        .await;
    assert_eq!(
        replan.await.unwrap().unwrap().status,
        TaskStatus::Confirming
    );
    assert_eq!(first.step(&task.id, "写接口").status, StepStatus::Running);

    let second = first.reopen();
    second.svc.recover().await.unwrap();
    assert_eq!(
        second.task(&task.id).status,
        TaskStatus::Confirming,
        "任务还在等确认"
    );
    assert_eq!(second.step(&task.id, "写接口").status, StepStatus::Ready);
    let texts: Vec<String> = second
        .store
        .list_events(&task.id, None)
        .unwrap()
        .into_iter()
        .map(|e| e.text)
        .collect();
    assert!(
        texts.iter().any(|t| t.contains(
            "已重新排队，等你确认方案后执行（接着原来的会话，先确认做到哪了）"
        )),
        "{texts:?}"
    );
    assert!(
        !texts.iter().any(|t| t.contains("已自动重新执行")),
        "没确认不会自己开始，不能这么说：{texts:?}"
    );
    second.tick().await;
    assert!(second.executor_sends().is_empty(), "没确认不开始");

    // 确认之后才接着跑，带的还是「被重启打断」的那句说明。
    second.svc.start_task(&task.id).await.unwrap();
    second.settle().await;
    let sends = second.executor_sends();
    assert_eq!(sends.len(), 1);
    assert_eq!(sends[0].session_id.as_deref(), Some("native-1"));
    assert!(
        sends[0].message.contains("上一轮执行被应用重启打断"),
        "{}",
        sends[0].message
    );
}

/// v0.10.2 需求15（02 第 4 节的规则表，D1）：第一次出方案看「自动执行」开关（不变）；**之后**的调整看
/// 审批档——全托管、智能审核的任务，主智能体重出方案落地后不回「方案待确认」，接着跑，也不清
/// 「方案确认过没有」；新步骤依赖一满足就自动开跑。方案从没被人确认过的任务（第一次的确认还欠着）
/// 不论审批档都照旧等人确认——上面 CQ-11 那一组钉着。
#[tokio::test]
async fn a_replan_of_a_confirmed_full_auto_or_smart_task_lands_and_keeps_running() {
    for tier in [Tier::FullAuto, Tier::SmartReview] {
        // 不勾「自动执行」（第一次的确认门关着），人点了「开始执行」之后方案才跑起来。
        let h = Harness::new();
        let task = h.create_gated(tier).await;
        h.dispatch_plan(
            &task.id,
            &plan(&[
                ("s1", "写接口", PROJECT_A, &[]),
                ("s2", "写测试", PROJECT_A, &["s1"]),
            ]),
        )
        .await;
        h.svc.start_task(&task.id).await.unwrap();
        h.settle().await;
        assert_eq!(h.step(&task.id, "写接口").status, StepStatus::Running);

        // 在跑的时候调整方案：改写还没开始的「写测试」。落地不回「方案待确认」。
        let awaiting_before = h
            .kinds()
            .into_iter()
            .filter(|k| k == "plan_awaiting_confirmation")
            .count();
        let replan = spawn_replan(&h, &task.id, "测试换成只写接口测试");
        h.await_dispatcher(2).await;
        h.dispatcher_reply(
            2,
            &plan(&[
                ("s1", "写接口", PROJECT_A, &[]),
                ("s2", "接口测试", PROJECT_A, &["s1"]),
            ]),
        )
        .await;
        let landed = replan.await.unwrap().unwrap();
        assert_eq!(
            landed.status,
            TaskStatus::Active,
            "{tier:?}：调整后的方案落地就接着跑"
        );
        assert_eq!(h.step(&task.id, "写接口").status, StepStatus::Running);
        assert!(h.task(&task.id).plan_confirmed, "{tier:?}：确认标记不清");
        assert_eq!(
            h.kinds()
                .into_iter()
                .filter(|k| k == "plan_awaiting_confirmation")
                .count(),
            awaiting_before,
            "{tier:?}：落地后不再写「等人确认」（第一次方案等确认的那条还在）"
        );

        // 写接口做完，改写后的测试不用人点「开始执行」就自己开跑。
        let key = h.step_key(&h.step(&task.id, "写接口")).await;
        h.push(
            &key,
            vec![text_event("STEP_RESULT: done"), complete_event()],
        );
        h.tick_now().await;
        h.dispatcher_key(3).await;
        h.dispatcher_reply(3, r#"{"verdict": "done"}"#).await;
        h.tick().await;
        assert_eq!(
            h.step(&task.id, "接口测试").status,
            StepStatus::Running,
            "{tier:?}：依赖一满足就自动开跑"
        );
    }
}

/// 同上（02 第 4 节的规则表）：人工审核的任务照旧回「方案待确认」、清掉「方案确认过没有」，
/// 人点了「开始执行」才接着跑——哪怕它勾着「自动执行」（调整后的规则看审批档，不看这个开关）。
#[tokio::test]
async fn a_replan_of_a_confirmed_manual_review_task_goes_back_to_awaiting() {
    let h = Harness::new();
    // 勾着「自动执行」的统一执行者任务：第一次出方案直接开跑（开关只管第一次）。
    let task = h.create(Tier::ManualReview).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "写接口", PROJECT_A, &[]),
            ("s2", "写测试", PROJECT_A, &["s1"]),
        ]),
    )
    .await;
    h.tick().await;
    assert_eq!(h.step(&task.id, "写接口").status, StepStatus::Running);

    let replan = spawn_replan(&h, &task.id, "测试换成只写接口测试");
    h.await_dispatcher(2).await;
    h.dispatcher_reply(
        2,
        &plan(&[
            ("s1", "写接口", PROJECT_A, &[]),
            ("s2", "接口测试", PROJECT_A, &["s1"]),
        ]),
    )
    .await;
    let landed = replan.await.unwrap().unwrap();
    assert_eq!(
        landed.status,
        TaskStatus::Confirming,
        "人工审核：调整后的方案要再点一次「开始执行」"
    );
    assert!(!h.task(&task.id).plan_confirmed, "等确认：清掉确认标记");
    assert!(h.has_kind("plan_awaiting_confirmation"));
    assert!(h.has_event("方案已调整，其中 1 步还没开始，确认后才会开始执行"));
    // 在跑的照常跑；人点了「开始执行」，改写后的测试接着跑。
    assert_eq!(h.step(&task.id, "写接口").status, StepStatus::Running);
    h.svc.start_task(&task.id).await.unwrap();
    h.settle().await;
    assert_eq!(h.step(&task.id, "接口测试").status, StepStatus::Queued);
    let key = h.step_key(&h.step(&task.id, "写接口")).await;
    h.push(
        &key,
        vec![text_event("STEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.dispatcher_key(3).await;
    h.dispatcher_reply(3, r#"{"verdict": "done"}"#).await;
    h.tick().await;
    assert_eq!(h.step(&task.id, "接口测试").status, StepStatus::Running);
}

#[tokio::test]
async fn startup_recovery_voids_open_requests_and_unfinished_dispatches() {
    let first = Harness::new();
    let task = first.create(Tier::ManualReview).await;
    let (_, step, key) = {
        first
            .dispatch_plan(&task.id, &plan(&[("s1", "干活", PROJECT_A, &[])]))
            .await;
        first.tick().await;
        let step = first.step(&task.id, "干活");
        let key = first.step_key(&step).await;
        (task.clone(), step, key)
    };
    first.push(&key, vec![approval_event("req-1")]);
    first.tick_now().await;
    first.dispatcher_key(2).await;
    first
        .dispatcher_reply(2, r#"{"summary": "s", "suggestion": "approve"}"#)
        .await;
    // 另一个任务卡在分派中（分派者还没回话）。
    let stuck = first.create(Tier::FullAuto).await;
    first.dispatcher_key(3).await;

    let second = first.reopen();
    second.svc.recover().await.unwrap();

    let rec = second.store.get_request(&first.request(0).id).unwrap();
    assert_eq!(rec.state, "failed");
    assert!(rec.final_answer.as_deref().unwrap().contains("应用重启"));
    let recovered = second.step(&task.id, "干活");
    assert_eq!(
        recovered.status,
        StepStatus::Ready,
        "所在步骤自动重新排队（一页纸批注第 7 条），不再标「需你答复」"
    );
    assert_eq!(recovered.attention, Attention::None);
    let detail = second.svc.get_task(&task.id).unwrap();
    // 处理失败的请求仍回到界面（带答复控件）。
    assert_eq!(detail.open_requests.len(), 1);
    assert_eq!(detail.open_requests[0].state, "failed");
    assert!(detail.events.iter().any(|e| e
        .text
        .contains("应用重启时执行者的请求没能处理完，已作废；所在步骤会自动重新执行")));

    let pending = second.task(&stuck.id);
    assert_eq!(pending.status, TaskStatus::Attention);
    assert!(second
        .svc
        .get_task(&stuck.id)
        .unwrap()
        .events
        .iter()
        .any(|e| e.text.contains("应用重启时分派没有完成，请重新分派")));
    assert_eq!(
        second.svc.attention_count().unwrap(),
        1,
        "只有分派没完成的那个任务要人处理"
    );
    let _ = step;
}

#[tokio::test]
async fn start_runs_recovery_before_ticking() {
    let first = Harness::new();
    let task = first.create(Tier::FullAuto).await;
    first
        .dispatch_plan(&task.id, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    first.tick().await;
    assert_eq!(first.step(&task.id, "干活").status, StepStatus::Running);

    // 关掉「重启后自动重试」：恢复的落点才是「已打断」，才看得出恢复先于巡检
    // （开着的话巡检一跑步骤就重新执行了）。
    let second = first.reopen();
    second
        .svc
        .set_settings(CcSettings {
            auto_retry_after_restart: false,
            ..CcSettings::default()
        })
        .unwrap();
    let loop_handle = second.svc.clone().start();
    until(|| second.step(&task.id, "干活").status == StepStatus::Interrupted).await;
    assert_eq!(second.task(&task.id).status, TaskStatus::Attention);
    // 恢复按「被系统中止」处理（v0.10.2 需求15 批次02）：全托管下先请主会话看一次（默认回「交给人」）。
    until(|| second.handle_sends().len() == 1).await;
    second.settle().await;
    // 巡检循环在跑：推进这一步后，它会在下一轮被领取。
    second
        .svc
        .advance_step(
            &second.step(&task.id, "干活").id,
            "接着做",
            FollowUpSource::User,
        )
        .await
        .unwrap();
    assert_eq!(second.executor_sends().len(), 1, "推进本身立刻发出");
    loop_handle.abort();
}

#[tokio::test]
async fn settings_validation_and_effect() {
    // 设置的来源是插件配置面（`settings.rs`）；这里直接给一份（`set_settings` 只在测试里有）。
    let h = Harness::new();
    let fresh = CcSettings::default();
    assert_eq!(h.svc.settings(), fresh);

    let err = h
        .svc
        .set_settings(CcSettings {
            max_parallel_steps: 9,
            ..CcSettings::default()
        })
        .unwrap_err();
    assert_eq!(err, "同时执行的步骤数需在 1 到 8 之间");
    assert_eq!(h.svc.settings(), fresh, "越界不换");

    let good = CcSettings {
        stuck_threshold_secs: 90,
        max_parallel_steps: 2,
        dispatch_timeout_secs: 120,
        ..CcSettings::default()
    };
    assert_eq!(h.svc.set_settings(good).unwrap(), good);
    assert_eq!(h.svc.settings(), good);

    // 设置生效：并行上限 2。
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "a", PROJECT_A, &[]),
            ("s2", "b", PROJECT_A, &[]),
            ("s3", "c", PROJECT_A, &[]),
        ]),
    )
    .await;
    h.tick().await;
    let running = h
        .steps(&task.id)
        .into_iter()
        .filter(|s| s.status == StepStatus::Running)
        .count();
    assert_eq!(running, 2);
}

#[tokio::test]
async fn create_task_rejects_bad_requests_without_side_effects() {
    let h = Harness::new();
    let mut req = request(Tier::FullAuto);
    req.goal = "   ".into();
    assert_eq!(
        h.svc.create_task(req).await.unwrap_err(),
        "任务目标不能为空"
    );
    let mut req = request(Tier::FullAuto);
    req.project_scope = vec!["/somewhere/else".into()];
    assert!(h
        .svc
        .create_task(req)
        .await
        .unwrap_err()
        .contains("没有可用的项目"));
    assert!(h.svc.list_tasks().unwrap().is_empty());
    assert!(h.launcher.calls().is_empty());
}

#[tokio::test]
async fn queries_return_the_shapes_the_ui_needs() {
    let h = Harness::new();
    // 先让一个任务的三次分派都联系不上分派者：它转「需要处理」，没有任何步骤。
    for n in 1..=3 {
        h.launcher.fail_send(n, "分派者不可用");
    }
    let older = h.create(Tier::FullAuto).await;
    until(|| h.task(&older.id).status == TaskStatus::Attention).await;
    h.settle().await;
    h.clock.advance_secs(1);
    let newer = h.create(Tier::SmartReview).await;
    h.dispatch_plan(
        &newer.id,
        &plan(&[
            ("s1", "干活", PROJECT_A, &[]),
            ("s2", "b", PROJECT_A, &["s1"]),
        ]),
    )
    .await;
    h.tick().await;

    let listed = h.svc.list_tasks().unwrap();
    assert_eq!(listed.len(), 2);
    assert_eq!(listed[0].0.id, newer.id, "新的在前");
    assert_eq!(listed[1].0.id, older.id);
    assert_eq!(listed[0].1.total_steps, 2);
    assert_eq!(listed[0].1.running_steps, 1);
    assert_eq!(listed[0].1.completed_steps, 0);
    assert_eq!(listed[1].1, TaskSummaryCounters::default());
    assert_eq!(
        h.svc.attention_count().unwrap(),
        1,
        "只有分派失败的那个任务需要处理"
    );

    let detail = h.svc.get_task(&newer.id).unwrap();
    assert_eq!(detail.task.id, newer.id);
    assert_eq!(detail.steps.len(), 2);
    assert_eq!(detail.steps[0].position, 1);
    assert!(detail.steps[0].status == StepStatus::Running);
    assert_eq!(detail.open_requests.len(), 0);
    assert!(detail.events.len() >= 3);
    assert!(
        detail.events.windows(2).all(|w| w[0].seq < w[1].seq),
        "时间线旧的在前"
    );
    assert!(detail.events.iter().all(|e| e.task_id == newer.id));
    assert!(detail.events.iter().any(|e| e.kind == "plan_ready"));
    assert!(detail
        .events
        .iter()
        .any(|e| e.kind == "step_started" && e.step_id.is_some()));
    assert!(h.svc.get_task("no-such-task").is_err());

    // 没有任何步骤的任务也查得到。
    let empty = h.svc.get_task(&older.id).unwrap();
    assert!(empty.steps.is_empty());
    let failed_turns = h.svc.dispatcher_transcript(&older.id).unwrap();
    assert_eq!(
        failed_turns.len(),
        3,
        "三次没联系上的调用都记在分派者对话里"
    );
    assert!(failed_turns.iter().all(|t| !t.ok && t.output.is_none()));
    assert!(h.svc.dispatcher_transcript("no-such-task").is_err());
    // 发出去的事件与档案里的一致。
    let emitted = h.events.lock().unwrap().clone();
    assert_eq!(emitted.len(), detail.events.len() + empty.events.len());
}

#[tokio::test]
async fn replan_keeps_running_and_completed_replaces_queued_drops_omitted() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "写接口", PROJECT_A, &[]),
            ("s2", "写测试", PROJECT_A, &["s1"]),
            ("s3", "写文档", PROJECT_A, &[]),
            ("s4", "部署", PROJECT_B, &["s3"]),
        ]),
    )
    .await;
    h.tick().await;
    let s1 = h.step(&task.id, "写接口");
    let k1 = h.step_key(&s1).await;
    h.push(&k1, vec![text_event("STEP_RESULT: done"), complete_event()]);
    h.tick_now().await;
    h.dispatcher_key(2).await;
    h.dispatcher_reply(2, r#"{"verdict": "done"}"#).await;
    h.tick().await;
    let before = h.steps(&task.id);
    let by_title = |title: &str| before.iter().find(|s| s.title == title).cloned().unwrap();
    assert_eq!(by_title("写接口").status, StepStatus::Completed);
    assert_eq!(by_title("写测试").status, StepStatus::Running);
    assert_eq!(by_title("写文档").status, StepStatus::Running);
    assert_eq!(by_title("部署").status, StepStatus::Queued);
    let k3 = h.step_key(&by_title("写文档")).await;
    let k4 = h.step_key(&by_title("写测试")).await;

    // 用户：测试与文档照旧（都在跑），部署不要了，加一步评审。
    let replan = spawn_replan(&h, &task.id, "部署先不做，加一步代码评审");
    h.await_dispatcher(3).await;
    let prompt = h.dispatcher_prompts()[2].clone();
    assert!(prompt.contains("部署先不做，加一步代码评审"));
    assert!(prompt.contains("已完成"), "当前方案及其状态带给分派者");
    assert!(prompt.contains("执行中"));
    assert!(prompt.contains("排队中"));
    h.dispatcher_reply(
        3,
        &plan(&[
            ("s1", "写接口", PROJECT_A, &[]),
            ("s2", "写测试", PROJECT_A, &["s1"]),
            ("s3", "写文档", PROJECT_A, &[]),
            ("s5", "代码评审", PROJECT_A, &["s3"]),
        ]),
    )
    .await;
    let after_task = replan.await.unwrap().unwrap();
    assert_eq!(after_task.status, TaskStatus::Active);

    let after = h.steps(&task.id);
    let get = |title: &str| {
        after
            .iter()
            .find(|s| s.title == title)
            .cloned()
            .unwrap_or_else(|| panic!("缺步骤 {title}"))
    };
    assert_eq!(after.len(), 4);
    assert_eq!(get("写接口"), by_title("写接口"), "已完成的步骤原样保留");
    assert_eq!(get("写测试").id, by_title("写测试").id);
    assert_eq!(
        get("写测试").status,
        StepStatus::Running,
        "执行中的步骤原样保留"
    );
    assert_eq!(get("写文档").id, by_title("写文档").id);
    assert_eq!(get("写文档").status, StepStatus::Running);
    assert!(
        after.iter().all(|s| s.title != "部署"),
        "没再出现的未开始步骤被删除"
    );
    let review = get("代码评审");
    assert_eq!(review.status, StepStatus::Queued);
    assert_eq!(review.depends_on, vec![by_title("写文档").id]);
    // 部署被删、评审补上空位：编号连续（v0.10.2 需求15 的重排）。
    assert_eq!(review.position, 4);
    assert_eq!(
        h.task(&task.id).plan_summary.as_deref(),
        Some("1. 写接口；2. 写测试；3. 写文档；4. 代码评审")
    );
    assert!(h.has_event("方案已调整：新增 1 步，改写 0 步，移除 1 个尚未开始的旧步骤"));
    assert!(h.launcher.aborts().is_empty(), "留下的步骤不受影响");
    assert!(
        h.svc.is_tracked(&k3) && h.svc.is_tracked(&k4),
        "执行中的会话继续被追踪"
    );
    assert_eq!(
        kinds(&h.svc.dispatcher_transcript(&task.id).unwrap()),
        vec!["dispatch", "review", "replan"]
    );

    // 排着的新步骤等文档写完；被删掉的部署不再出现。
    h.tick().await;
    assert_eq!(h.step(&task.id, "代码评审").status, StepStatus::Queued);
    assert_eq!(h.steps(&task.id).len(), 4);
}

fn kinds(turns: &[DispatcherTurn]) -> Vec<&str> {
    turns.iter().map(|t| t.kind.as_str()).collect()
}

/// v0.10.2 需求15（02 第 4 条第 6 点、第 5 条）：重出方案按内容比——没改的步骤行不动（id、编号、
/// 执行者都在），改了的原地更新（还是这一行），不再有的删掉；编号重排成连续的 1 … N，删掉一位
/// 后面的补上空位。分步指定的任务（能点执行者）验证点过的执行者不丢。
#[tokio::test]
async fn replan_keeps_unchanged_rows_in_place_and_renumbers_contiguously() {
    let h = Harness::new();
    // 分步指定 + 不勾自动执行：方案落地停在「方案待确认」，步骤都还是排队中。
    let mut req = request(Tier::FullAuto);
    req.executor_mode = ExecutorMode::PerStep;
    req.auto_run = false;
    let task = h.create_with(req).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "写接口", PROJECT_A, &[]),
            ("s2", "写测试", PROJECT_A, &["s1"]),
            ("s3", "写文档", PROJECT_B, &[]),
            ("s4", "部署", PROJECT_B, &["s3"]),
        ]),
    )
    .await;
    // 你给第 3 步点过执行者：重出方案不能丢。
    let s3 = h.step(&task.id, "写文档");
    h.svc
        .set_step_agent(&s3.id, Some("other-agent"), None)
        .await
        .unwrap();
    let before = h.steps(&task.id);
    let old = |title: &str| before.iter().find(|s| s.title == title).cloned().unwrap();

    // 新方案：s1 原样；s2 改了内容；s3 原样（新方案没写执行者，沿用点过的）；s4 不要了；s5 新增。
    let replan = spawn_replan(&h, &task.id, "测试只改内容，部署不要，加一步评审");
    h.await_dispatcher(2).await;
    h.dispatcher_reply(
        2,
        &plan(&[
            ("s1", "写接口", PROJECT_A, &[]),
            ("s2", "接口测试", PROJECT_A, &["s1"]),
            ("s3", "写文档", PROJECT_B, &[]),
            ("s5", "代码评审", PROJECT_A, &["s3"]),
        ]),
    )
    .await;
    replan.await.unwrap().unwrap();

    let after = h.steps(&task.id);
    assert_eq!(after.len(), 4, "部署被删、评审新增");
    let get = |title: &str| after.iter().find(|s| s.title == title).cloned().unwrap();
    // 没改的行一个字段都没动：id、编号、点过的执行者、更新时刻。
    assert_eq!(get("写接口"), old("写接口"), "s1 原样：行不动");
    let doc = get("写文档");
    assert_eq!(doc.id, old("写文档").id, "s3 原样：行不动");
    assert_eq!(doc.position, 3);
    assert_eq!(
        doc.agent_id.as_deref(),
        Some("other-agent"),
        "点过的执行者不丢"
    );
    assert_eq!(doc.updated_at, old("写文档").updated_at, "没改的行不重写");
    // 改了内容的：还是原来那一行（id 不变），原地更新，编号不动。
    let test = get("接口测试");
    assert_eq!(test.id, old("写测试").id, "被改写的步骤还是原来那一行");
    assert_eq!(test.title, "接口测试");
    assert_eq!(test.position, 2);
    // 删掉 s4 之后编号连续：新增的评审补在第 4 位。
    let review = get("代码评审");
    assert_eq!(review.position, 4);
    assert_eq!(
        after.iter().map(|s| s.position).collect::<Vec<_>>(),
        vec![1, 2, 3, 4],
        "编号连续 1 … N"
    );
    assert_eq!(
        h.task(&task.id).plan_summary.as_deref(),
        Some("1. 写接口；2. 接口测试；3. 写文档；4. 代码评审")
    );
}

#[tokio::test]
async fn replan_rewrites_queued_steps_and_skips_omitted_running_ones() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "写接口", PROJECT_A, &[]),
            ("s2", "写测试", PROJECT_A, &["s1"]),
            ("s3", "写文档", PROJECT_B, &[]),
        ]),
    )
    .await;
    h.tick().await;
    let before = h.steps(&task.id);
    let old = |title: &str| before.iter().find(|s| s.title == title).cloned().unwrap();
    let k1 = h.step_key(&old("写接口")).await;
    let k3 = h.step_key(&old("写文档")).await;

    // 新方案：改写还在排队的「写测试」（沿用 id），写接口照旧（在跑），不再保留「写文档」（在跑 → 跳过）。
    let replan = spawn_replan(&h, &task.id, "文档不用写了，测试改成只写接口测试");
    h.await_dispatcher(2).await;
    h.dispatcher_reply(
        2,
        &plan(&[
            ("s1", "写接口", PROJECT_A, &[]),
            ("s2", "接口测试", PROJECT_B, &["s1"]),
        ]),
    )
    .await;
    replan.await.unwrap().unwrap();

    let after = h.steps(&task.id);
    assert_eq!(after.len(), 3, "被跳过的步骤仍在档案里");
    let kept = after.iter().find(|s| s.title == "写接口").unwrap();
    assert_eq!(kept.id, old("写接口").id);
    assert_eq!(kept.status, StepStatus::Running);
    let rewritten = after
        .iter()
        .find(|s| s.title == "接口测试")
        .expect("改写后的步骤");
    // v0.10.2 需求15（02 第 4 条第 6 点）：改了的原地更新——还是原来那一行（id、编号都在），
    // 不再删掉重插。
    assert_eq!(rewritten.id, old("写测试").id, "被改写的步骤还是原来那一行");
    assert_eq!(rewritten.status, StepStatus::Queued);
    assert_eq!(rewritten.project_path, PROJECT_B);
    assert_eq!(rewritten.depends_on, vec![kept.id.clone()]);
    assert_eq!(rewritten.position, 2, "编号不动");
    let skipped = after
        .iter()
        .find(|s| s.id == old("写文档").id)
        .expect("被跳过的步骤");
    assert_eq!(skipped.status, StepStatus::Skipped);
    assert_eq!(skipped.attention, Attention::None);
    assert_eq!(
        h.task(&task.id).plan_summary.as_deref(),
        Some("1. 写接口；2. 接口测试；3. 写文档")
    );
    assert!(h.has_event("方案已调整：新增 0 步，改写 1 步，不再保留 1 步"));
    assert!(h.has_event("新方案不再包含这些步骤，已标记为跳过：3. 写文档"));
    assert_eq!(
        h.launcher.aborts(),
        vec![k3.clone()],
        "不再保留的执行中步骤先被中止"
    );
    assert!(!h.svc.is_tracked(&k3), "被跳过的步骤不再追踪");
    assert!(h.svc.is_tracked(&k1), "保留的执行中步骤不受影响");
    // 迟到的回合结束不再影响它。
    h.push(&k3, vec![complete_event()]);
    h.tick().await;
    assert_eq!(h.step(&task.id, "写文档").status, StepStatus::Skipped);
    assert_eq!(
        h.step(&task.id, "接口测试").status,
        StepStatus::Queued,
        "等写接口完成"
    );
}

#[tokio::test]
async fn replan_with_a_bad_plan_is_corrected_and_never_wrecks_the_current_plan() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(&task.id, &plan(&[("s1", "写接口", PROJECT_A, &[])]))
        .await;
    let before = h.steps(&task.id);
    let replan = spawn_replan(&h, &task.id, "随便改改");
    let bad = plan(&[("s1", "写接口", "/nope", &[])]);
    for n in 2..=4 {
        h.dispatcher_key(n).await;
        h.dispatcher_reply(n, &bad).await;
    }
    let err = replan.await.unwrap().unwrap_err();
    assert!(err.contains("不在可用项目清单里"), "{err}");
    assert_eq!(h.steps(&task.id), before, "原方案保持不变");
    assert_eq!(h.task(&task.id).status, TaskStatus::Active);
    assert!(h.has_event("连续 3 次都没能调整方案"));
    assert!(h.dispatcher_prompts()[2].contains("上一次的输出有问题"));
}

#[tokio::test]
async fn replan_rescues_a_task_whose_dispatch_failed() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    let bad = plan(&[("s1", "a", "/nope", &[])]);
    for n in 1..=3 {
        h.dispatcher_key(n).await;
        h.dispatcher_reply(n, &bad).await;
    }
    assert_eq!(h.task(&task.id).status, TaskStatus::Attention);

    let replan = spawn_replan(&h, &task.id, "项目选 alpha");
    h.await_dispatcher(4).await;
    assert!(h.dispatcher_prompts()[3].contains("项目选 alpha"));
    h.dispatcher_reply(4, &plan(&[("s1", "a", PROJECT_A, &[])]))
        .await;
    let rescued = replan.await.unwrap().unwrap();
    assert_eq!(rescued.status, TaskStatus::Active);
    assert_eq!(h.steps(&task.id).len(), 1);
    assert_eq!(h.svc.attention_count().unwrap(), 0);
    // 空的调整要求被拒绝。
    assert!(h
        .svc
        .replan_task(&task.id, "  ")
        .await
        .unwrap_err()
        .contains("写一句调整要求"));
    assert!(h.svc.replan_task("no-such-task", "x").await.is_err());
}

// ── 方案没被人确认时调整方案：一步都不能自己开始（R1）────────────────────

/// 这个任务的步骤一步都没开始：全是排队中、手里没有租约、没给执行者发过指令、时间线上没有「开始执行」。
fn assert_nothing_started(h: &Harness, task_id: &str, when: &str) {
    let steps = h.steps(task_id);
    assert!(
        steps
            .iter()
            .all(|s| s.status == StepStatus::Queued && s.lease_token.is_none()),
        "{when}：有步骤被开跑了：{steps:?}"
    );
    assert!(h.executor_sends().is_empty(), "{when}：给执行者发了指令");
    assert!(
        !h.has_kind("step_started"),
        "{when}：时间线上有「开始执行」：{}",
        h.texts().join(" | ")
    );
}

/// 方案还停在「待确认方案」时，人叫分派者调整方案：任务转「分派中」只是说分派者在想，方案并没有被确认。
/// 从开口到新方案落地这几分钟里，旧方案一步都不能开始；新方案落地后照旧等人确认，人点了「开始执行」才开始。
///
/// 2026-12-10 真机回归（CQ-11）：巡检按住谁，原先只看任务状态是不是「待确认方案」——调整方案把状态改成
/// 「分派中」，这几秒里旧方案的第 1 步就被开跑了，落地时又被标成「已跳过」留在新方案里。
#[tokio::test]
async fn a_replan_requested_while_the_plan_awaits_confirmation_never_starts_a_step() {
    let h = Harness::new();
    let task = h.create_gated(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "写接口", PROJECT_A, &[]),
            ("s2", "写测试", PROJECT_A, &["s1"]),
            ("s3", "写文档", PROJECT_B, &["s2"]),
        ]),
    )
    .await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Confirming);

    // 人在会话里叫分派者调整方案；分派者还在想，这几分钟里巡检转了好几圈。
    let replan = spawn_replan(&h, &task.id, "第 3 步换个项目做");
    h.await_dispatcher(2).await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Dispatching);
    for _ in 0..3 {
        h.tick_now().await;
        yield_a_few().await;
    }
    assert_nothing_started(&h, &task.id, "调整方案期间");

    // 新方案落地：三步都是新的样子，旧方案里没有留下「被开跑过又被跳过」的那一步；还是要等人确认。
    h.dispatcher_reply(
        2,
        &plan(&[
            ("s1", "写接口", PROJECT_A, &[]),
            ("s2", "写测试", PROJECT_A, &["s1"]),
            ("s3", "写文档", PROJECT_A, &["s2"]),
        ]),
    )
    .await;
    let landed = replan.await.unwrap().unwrap();
    assert_eq!(landed.status, TaskStatus::Confirming);
    assert_eq!(h.steps(&task.id).len(), 3, "{:?}", h.steps(&task.id));
    assert!(
        h.steps(&task.id)
            .iter()
            .all(|s| s.status == StepStatus::Queued),
        "新方案里留着旧方案被开跑过的那一步：{:?}",
        h.steps(&task.id)
    );
    h.tick().await;
    assert_nothing_started(&h, &task.id, "新方案落地之后、人确认之前");

    // 人点了「开始执行」才开始。
    h.svc.start_task(&task.id).await.unwrap();
    h.settle().await;
    assert_eq!(h.step(&task.id, "写接口").status, StepStatus::Running);
    assert_eq!(h.executor_sends().len(), 1);
    assert!(h.has_kind("step_started"));
}

async fn awaiting_plan(h: &Harness) -> Task {
    let task = h.create_gated(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "写接口", PROJECT_A, &[]),
            ("s2", "写测试", PROJECT_A, &["s1"]),
        ]),
    )
    .await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Confirming);
    task
}

/// 方案还停在「待确认方案」时调整方案，连续三次都没拿到可执行的方案：方案没有改动，任务回到
/// 「待确认方案」。按步骤推成「进行中」是不对的——那等于没确认的方案被巡检直接开跑。
#[tokio::test]
async fn a_replan_that_fails_while_the_plan_awaits_confirmation_leaves_it_awaiting() {
    let h = Harness::new();
    let task = awaiting_plan(&h).await;
    let before = h.steps(&task.id);

    let replan = spawn_replan(&h, &task.id, "随便改改");
    let bad = plan(&[("s1", "写接口", "/nope", &[])]);
    for n in 2..=4 {
        h.dispatcher_key(n).await;
        h.dispatcher_reply(n, &bad).await;
    }
    assert!(replan
        .await
        .unwrap()
        .unwrap_err()
        .contains("不在可用项目清单里"));
    assert_eq!(
        h.task(&task.id).status,
        TaskStatus::Confirming,
        "方案没有改动：还在等人确认"
    );
    assert_eq!(h.steps(&task.id), before, "原方案保持不变");
    assert!(h.has_event("连续 3 次都没能调整方案"));
    h.tick().await;
    assert_nothing_started(&h, &task.id, "调整方案没成之后");
}

/// 调整方案那一轮被人点了停止：方案没有改动，没确认过的方案还在等人确认。
#[tokio::test]
async fn stopping_a_replan_while_the_plan_awaits_confirmation_leaves_it_awaiting() {
    let h = Harness::new();
    let task = awaiting_plan(&h).await;
    let before = h.steps(&task.id);

    let replan = spawn_replan(&h, &task.id, "随便改改");
    h.dispatcher_end(2, "", TurnEnd::Aborted).await;
    assert!(replan.await.unwrap().unwrap_err().contains("被中止"));
    assert_eq!(
        h.task(&task.id).status,
        TaskStatus::Confirming,
        "方案没有改动：还在等人确认"
    );
    assert_eq!(h.steps(&task.id), before, "原方案保持不变");
    assert!(h.has_event("你点了停止，方案没有改动"));
    assert!(!h.has_event("正在重试"), "人点了停止：引擎不自己重来");
    h.tick().await;
    assert_nothing_started(&h, &task.id, "点了停止之后");
}

/// 调整方案那一轮等到了时限：方案没有改动，没确认过的方案还在等人确认。
#[tokio::test]
async fn a_replan_that_times_out_while_the_plan_awaits_confirmation_leaves_it_awaiting() {
    let h = Harness::new();
    let task = awaiting_plan(&h).await;
    let before = h.steps(&task.id);

    let replan = spawn_replan(&h, &task.id, "随便改改");
    h.await_dispatcher(2).await;
    h.clock.advance_secs(600);
    until(|| h.task(&task.id).status != TaskStatus::Dispatching).await;
    assert!(replan
        .await
        .unwrap()
        .unwrap_err()
        .contains("等待分派者回应超时"));
    assert_eq!(
        h.task(&task.id).status,
        TaskStatus::Confirming,
        "方案没有改动：还在等人确认"
    );
    assert_eq!(h.steps(&task.id), before, "原方案保持不变");
    assert!(h.has_event("等待分派者回应超时，方案没有改动"));
    h.tick().await;
    assert_nothing_started(&h, &task.id, "超时之后");
}

/// 调整方案调到一半应用重启：没确认过的方案回到「待确认方案」，时间线上说一声；巡检不推进，人确认之后才开始。
#[tokio::test]
async fn a_restart_while_an_unconfirmed_plan_is_being_adjusted_leaves_it_awaiting() {
    let first = Harness::new();
    let task = awaiting_plan(&first).await;
    let replan = spawn_replan(&first, &task.id, "随便改改");
    first.await_dispatcher(2).await;
    assert_eq!(first.task(&task.id).status, TaskStatus::Dispatching);
    drop(replan);

    let second = first.reopen();
    second.svc.recover().await.unwrap();
    assert_eq!(
        second.task(&task.id).status,
        TaskStatus::Confirming,
        "没确认过的方案不会因为重启就变成在跑"
    );
    // 启动恢复写的时间线只落库、不经事件出口（界面还没有订阅者）：读档案。
    let texts: Vec<String> = second
        .store
        .list_events(&task.id, None)
        .unwrap()
        .into_iter()
        .map(|e| e.text)
        .collect();
    assert!(
        texts
            .iter()
            .any(|t| t == "应用重启时这次调整方案没有完成，方案没有改动，还在等你确认"),
        "{texts:?}"
    );
    second.tick().await;
    assert_nothing_started(&second, &task.id, "重启之后");

    // 人确认之后照常开始。
    second.svc.start_task(&task.id).await.unwrap();
    second.settle().await;
    assert_eq!(second.step(&task.id, "写接口").status, StepStatus::Running);
    assert_eq!(second.executor_sends().len(), 1);
}

/// 人已经确认过、正在跑的方案再调整，调到一半应用重启：不用再确认一遍（确认过的就是确认过的），
/// 在跑的步骤照旧自动接着跑。
#[tokio::test]
async fn a_restart_while_a_confirmed_plan_is_being_adjusted_does_not_ask_again() {
    let first = Harness::new();
    let task = awaiting_plan(&first).await;
    first.svc.start_task(&task.id).await.unwrap();
    first.settle().await;
    assert_eq!(first.step(&task.id, "写接口").status, StepStatus::Running);
    let key = first.step_key(&first.step(&task.id, "写接口")).await;
    first.push(
        &key,
        vec![TapEvent::SessionResolved {
            native_id: "native-1".into(),
        }],
    );
    first.tick_now().await;

    let replan = spawn_replan(&first, &task.id, "加一步评审");
    first.await_dispatcher(2).await;
    assert_eq!(first.task(&task.id).status, TaskStatus::Dispatching);
    drop(replan);

    let second = first.reopen();
    second.svc.recover().await.unwrap();
    assert_eq!(
        second.task(&task.id).status,
        TaskStatus::Active,
        "确认过的方案不用再确认"
    );
    let texts: Vec<String> = second
        .store
        .list_events(&task.id, None)
        .unwrap()
        .into_iter()
        .map(|e| e.text)
        .collect();
    assert!(
        !texts.iter().any(|t| t.contains("调整方案没有完成")),
        "确认过的方案重起之后不该再问一遍：{texts:?}"
    );
    second.tick().await;
    assert_eq!(
        second.step(&task.id, "写接口").status,
        StepStatus::Running,
        "在跑的步骤自动接着跑"
    );
    assert_eq!(second.executor_sends().len(), 1);
}

/// v0.10.2 需求15（02 第 7 节）：重出方案的输出允许没改的步骤只写 `{"id": "s1"}`——解析时按
/// 当前方案展开再去合并，落地后和写全了没差别：没改的行一个字段都不动（id、编号、点过的
/// 执行者都在），改了的原地更新。
#[tokio::test]
async fn a_replan_can_leave_unchanged_steps_as_bare_ids() {
    let h = Harness::new();
    let mut req = request(Tier::FullAuto);
    req.executor_mode = ExecutorMode::PerStep;
    req.auto_run = false;
    let task = h.create_with(req).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "写接口", PROJECT_A, &[]),
            ("s2", "写测试", PROJECT_A, &["s1"]),
            ("s3", "写文档", PROJECT_B, &[]),
        ]),
    )
    .await;
    // 你给第 2 步点过执行者：简写展开出来还得是它。
    let s2 = h.step(&task.id, "写测试");
    h.svc
        .set_step_agent(&s2.id, Some("other-agent"), None)
        .await
        .unwrap();
    let before = h.steps(&task.id);
    let old = |title: &str| before.iter().find(|s| s.title == title).cloned().unwrap();

    // 新方案：s1、s2 只写 id（原样保留），s3 改内容写全。
    let replan = spawn_replan(&h, &task.id, "文档改成部署说明");
    h.await_dispatcher(2).await;
    h.dispatcher_reply(
        2,
        &format!(
            r#"{{"title": "登录", "steps": [
                {{"id": "s1"}},
                {{"id": "s2"}},
                {{"id": "s3", "title": "部署说明", "instruction": "照说明写", "project": "{PROJECT_B}", "depends_on": []}}
            ]}}"#
        ),
    )
    .await;
    replan.await.unwrap().unwrap();

    let after = h.steps(&task.id);
    assert_eq!(after.len(), 3);
    let get = |title: &str| after.iter().find(|s| s.title == title).cloned().unwrap();
    // 简写展开成的完整一步和原来的行一模一样：不被重写。
    assert_eq!(get("写接口"), old("写接口"), "s1 原样：行不动");
    let kept = get("写测试");
    assert_eq!(kept.id, old("写测试").id);
    assert_eq!(
        kept.agent_id.as_deref(),
        Some("other-agent"),
        "展开带着点过的执行者"
    );
    assert_eq!(
        kept.depends_on,
        old("写测试").depends_on,
        "展开带着原来的依赖"
    );
    assert_eq!(kept.updated_at, old("写测试").updated_at, "没改的行不重写");
    // 改了的照旧原地更新。
    let doc = get("部署说明");
    assert_eq!(doc.id, old("写文档").id, "改写的步骤还是原来那一行");
    assert_eq!(doc.title, "部署说明");
}
