//! 任务完成后的主会话汇报（v0.10.2 需求15 批次08，02 的 25 节；批次11 评审修复 R2 改形态；
//! v0.10.3 需求24 改口径）：任务**每一次**进入 Done、至少跑过一个步骤、是这次运行里完成的
//! （完成时刻不早于这次运行接管档案的时刻，批次13）时各触发**一次**——加批重开再完成也再汇报
//! （用户 2026-12-24「为何第一批发了，后面的就没发」）；同一次完成不重报——
//! hub 把「任务已完成」连同保底摘要的事实行作为一条普通消息经正常说话路径送进主会话
//! （引子 + 后缀话术块，回放剥离后用户气泡只剩引子），主会话用它正常的回话汇报一次；
//! 主会话没回成时不另落小结（引子自带，批次13）。只汇报**这次运行里**完成的任务（批次13：
//! 应用启动以后不自动去问主会话）。

use super::support::*;
use crate::command_center::completion::{
    completion_report_message, completion_summary_of, stopped_report_message,
    COMPLETION_BRIEF_MARK, COMPLETION_REPORTED_EVENT, STOP_REPORTED_EVENT,
};
use crate::command_center::model::*;
use crate::command_center::LeadMessageKind;

const DONE: &str = r#"{"verdict": "done", "note": "建好了"}"#;
const LEAD_REPORT: &str = "任务做完啦：两个步骤都成功，产物在项目里；没有跳过或失败的步骤。";

/// 执行者说做完了、复核通过：任务「已完成」。分派者用掉两次调用（拆步、复核）。
async fn done_task(h: &Harness) -> (Task, String, usize) {
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    let n = h.dispatcher_calls() + 1;
    h.push(
        &key,
        vec![text_event("建好了\nSTEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.dispatcher_reply(n, DONE).await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Done);
    (task, key, n)
}

fn reported_event(h: &Harness, task_id: &str) -> TaskEvent {
    h.events
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .find(|ev| ev.task_id == task_id && ev.kind == COMPLETION_REPORTED_EVENT)
        .cloned()
        .unwrap_or_else(|| panic!("时间线里没有汇报事件"))
}

#[tokio::test]
async fn a_finished_task_reports_once_and_never_again() {
    let h = Harness::new();
    h.set_dispatch_timeout(60);
    let (task, _, _review) = done_task(&h).await;
    // 主会话号落库（真实链路里由轮次收场事件异步落库；夹具直接写）。
    h.store
        .set_task_dispatcher_session(&task.id, "lead-fixture")
        .expect("落主会话号");
    // 主会话对引子回话（用例排的；不排就是不回，另有用例）。
    h.script_lead_replies(vec![Some(LEAD_REPORT)]);
    // 任务完成的这一刻巡检就把引子送进主会话（不再有人为操作）。
    h.tick_now().await;
    h.settle().await;
    let msgs = h.lead_messages();
    assert_eq!(msgs.len(), 1, "只发起一次汇报：{msgs:?}");

    // 引子消息：以「任务简报」开头（归属自标识）、带保底摘要事实行，话术包标记对走在
    // 后缀位（不做前缀注入——架构文档「注入与标记的硬边界」）。
    let message = &msgs[0];
    assert!(
        message.starts_with(&format!(
            "{COMPLETION_BRIEF_MARK}任务「{}」已完成：",
            h.task(&task.id).title
        )),
        "引子带简报标识与任务名：{message}"
    );
    assert!(message.contains("「干活」"), "摘要里有每步标题：{message}");
    assert!(
        message.contains("<JISHU-TASK-COMPLETION-REPORT>"),
        "话术走标记对的后缀块"
    );
    assert!(
        !message.starts_with("<JISHU-TASK-COMPLETION-REPORT>"),
        "话术块在后缀位——不做前缀注入"
    );
    assert!(message.contains("大白话"), "话术要求大白话汇报");
    assert!(message.contains("不要安排下一批"), "话术写明不许开新批次");
    assert!(
        message.contains("不要交任何动作"),
        "话术写明不许交动作（正常说话路径的回话走动作执行链）"
    );
    // 回放剥离：用户气泡只剩引子（简报 + 事实行），话术块剥净。
    let stripped = crate::agent::internal_prompts::strip_internal_prompts(message);
    assert!(
        !stripped.contains("JISHU-TASK-COMPLETION-REPORT"),
        "{stripped}"
    );
    assert!(!stripped.contains("大白话"), "{stripped}");
    assert!(stripped.contains(COMPLETION_BRIEF_MARK), "{stripped}");
    // 假主会话里：引子（用户）+ 主会话的回话（助手）——对话流里就是两条普通消息。
    let session = h.lead_session_messages();
    assert_eq!(
        session.len(),
        2,
        "引子 + 回话都落进主会话：{}",
        session.len()
    );
    assert_eq!(session[0].role, "user");
    assert_eq!(session[1].role, "assistant");

    // 事件发送前就写（去重锚）：data 带保底摘要（snake_case），不再有卡片用的 ok / report。
    let event = reported_event(&h, &task.id);
    let data = event.data.expect("汇报事件带 data");
    assert!(data["summary"].is_object());
    assert!(data.get("ok").is_none(), "卡片退役后事件不再带 ok");
    assert!(
        data.get("report").is_none(),
        "回话直接落在对话里，事件不再带 report"
    );
    assert!(
        data["summary"]["task_title"].is_string(),
        "摘要键是 snake_case"
    );
    assert!(data["summary"]["batch_count"].is_number());
    assert!(data["summary"]["steps"][0]["started_at"].is_i64());
    assert!(
        event.text.contains("已请主会话汇报"),
        "时间线写一句人话：{}",
        event.text
    );

    // 超时窗过去：没有任何后续动作（批次13 去掉了兜底，不再判定「收场」）。
    h.clock.advance_secs(61);
    h.tick().await;
    assert_eq!(h.lead_messages().len(), 1, "只发起过一次");

    // 之后巡检再跑、重启再读库：不再汇报（引子不再新增）。
    h.tick().await;
    assert_eq!(h.lead_messages().len(), 1, "再巡检不再发起汇报");
    let again = h.reopen();
    again.tick().await;
    assert_eq!(again.lead_messages().len(), 0, "重启后不再触发");
    // 重启后的引擎：接管档案的时刻晚于任务的完成时刻——上一次运行里完成的不补发（批次13）。
    assert!(
        again
            .store
            .completion_report_candidates(COMPLETION_REPORTED_EVENT, again.clock.now())
            .unwrap()
            .is_empty(),
        "上一次运行里完成的任务不在候选里"
    );
    assert!(
        again
            .store
            .completion_report_candidates(COMPLETION_REPORTED_EVENT, BASE_MS)
            .unwrap()
            .is_empty(),
        "候选判定为空"
    );
}

/// 主会话没回成（超时、出错）：对话里只有引子（它自带小结），不另落「没回成」的兜底小结；
/// 同一笔汇报不重试到死（巡检再跑、重启再读库都不再发起）。批次13 去掉了批次11 的兜底——
/// 2026-12-21 晚它对 74 个旧任务重复发起过 563 条消息。
#[tokio::test]
async fn a_report_round_that_never_replies_leaves_the_brief_and_nothing_else() {
    let h = Harness::new();
    h.set_dispatch_timeout(60);
    let (_task, _, _) = done_task(&h).await;
    h.store
        .set_task_dispatcher_session(&_task.id, "lead-fixture")
        .expect("落主会话号");
    // 不排回话：主会话这一轮没回成。引子照发（发送前先写去重事件）。
    h.tick_now().await;
    h.settle().await;
    assert_eq!(h.lead_messages().len(), 1, "引子已发出");
    assert!(h.has_kind(COMPLETION_REPORTED_EVENT), "去重事件已写");
    assert!(
        h.lead_messages()[0].contains("「干活」"),
        "引子自带小结的事实行"
    );

    // 超时窗过去再巡检：不再落任何消息。
    h.clock.advance_secs(600);
    h.tick().await;
    assert_eq!(
        h.lead_messages().len(),
        1,
        "没回成也不另落小结：{:?}",
        h.lead_messages()
    );
    // 重启再读库：也不再发起。
    let again = h.reopen();
    again.clock.advance_secs(600);
    again.tick().await;
    assert_eq!(again.lead_messages().len(), 0, "重启后不再触发");
    // 事件已写：再巡检也不重试到死。
    let calls = h.dispatcher_calls();
    h.tick().await;
    assert_eq!(h.dispatcher_calls(), calls);
}

#[tokio::test]
async fn a_task_that_never_ran_is_not_reported() {
    // 全跳过的任务（没有任何步骤真的跑过）：不汇报。直接在档案库上验证候选判定。
    let (store, _dir, _keep) = temp_db();
    let since = BASE_MS;
    let mut task = sample_task("t-skip", TaskStatus::Done);
    task.finished_at = Some(BASE_MS);
    store.insert_task(&task, &TaskContext::default()).unwrap();
    let mut step = sample_step("t-skip-s1", "t-skip", StepStatus::Skipped);
    step.started_at = None;
    step.finished_at = Some(BASE_MS + 1_000);
    store.insert_step(&step).unwrap();
    assert!(
        store
            .completion_report_candidates(COMPLETION_REPORTED_EVENT, since)
            .unwrap()
            .is_empty(),
        "全跳过（没跑过）的任务不在候选里"
    );
    // 跑过的（started_at 有值）就在候选里；写一条事件之后就不在了。
    let mut step = sample_step("t-skip-s1", "t-skip", StepStatus::Skipped);
    step.started_at = Some(BASE_MS);
    store.update_step(&step).unwrap();
    assert_eq!(
        store
            .completion_report_candidates(COMPLETION_REPORTED_EVENT, since)
            .unwrap(),
        vec!["t-skip".to_string()]
    );
    store
        .add_event(&NewEvent::new(
            "t-skip",
            None,
            COMPLETION_REPORTED_EVENT,
            "已汇报".to_string(),
            None,
            BASE_MS,
        ))
        .unwrap();
    assert!(
        store
            .completion_report_candidates(COMPLETION_REPORTED_EVENT, since)
            .unwrap()
            .is_empty(),
        "汇报过的不在候选里"
    );
}

/// 批次13（用户 2026-12-21：「启动没完成的任务、失败的任务不要重新执行了」）：候选带「任务
/// 完成时刻 ≥ 这次运行接管档案的时刻」的界。上一次运行里完成的（包括升级前就已 Done 的存量、
/// 发了汇报没回成的）一律不补发——应用启动以后不自动去问主会话；这次运行里完成的照常汇报。
#[test]
fn only_tasks_finished_in_this_run_are_reported() {
    let (store, _dir, _keep) = temp_db();
    let since = BASE_MS;
    // 上一次运行里完成的（完成时刻早于这次运行接管档案的时刻）：不在候选里。
    let mut task = sample_task("t-old", TaskStatus::Done);
    task.finished_at = Some(BASE_MS - 1_000);
    store.insert_task(&task, &TaskContext::default()).unwrap();
    let mut step = sample_step("t-old-s1", "t-old", StepStatus::Completed);
    step.started_at = Some(BASE_MS - 2_000);
    store.insert_step(&step).unwrap();
    assert!(
        store
            .completion_report_candidates(COMPLETION_REPORTED_EVENT, since)
            .unwrap()
            .is_empty(),
        "上一次运行里完成的不补发"
    );
    // 这次运行里完成的（完成时刻 ≥ 接管时刻）：在候选里。
    let mut task = sample_task("t-new", TaskStatus::Done);
    task.finished_at = Some(since);
    store.insert_task(&task, &TaskContext::default()).unwrap();
    let mut step = sample_step("t-new-s1", "t-new", StepStatus::Completed);
    step.started_at = Some(since);
    store.insert_step(&step).unwrap();
    assert_eq!(
        store
            .completion_report_candidates(COMPLETION_REPORTED_EVENT, since)
            .unwrap(),
        vec!["t-new".to_string()]
    );
}

/// 需求24（用户 2026-12-24：「为何第一批发了，后面的就没发」）：汇报过一次的任务不是永远
/// 不再是候选——加批重开、再完成时候选判定要翻回来。v0.10.2 需求15 按任务去重
/// （`NOT EXISTS (… e.kind = ?1)`），把第二次完成挡在了候选之外；改成按每一次完成去重后：
/// 同一次完成（事件 at ≥ finished_at）不重报，下一次完成（新的 finished_at 晚于旧事件）又是
/// 候选，第二次汇报过后又不是。`since` 界原样（应用重启不补发旧完成）。
#[test]
fn a_task_reported_once_becomes_a_candidate_again_after_it_finishes_once_more() {
    let (store, _dir, _keep) = temp_db();
    let since = BASE_MS;
    // 第一次完成：在候选里。
    let mut task = sample_task("t-re", TaskStatus::Done);
    task.finished_at = Some(BASE_MS + 1_000);
    store.insert_task(&task, &TaskContext::default()).unwrap();
    let mut step = sample_step("t-re-s1", "t-re", StepStatus::Completed);
    step.started_at = Some(BASE_MS);
    store.insert_step(&step).unwrap();
    assert_eq!(
        store
            .completion_report_candidates(COMPLETION_REPORTED_EVENT, since)
            .unwrap(),
        vec!["t-re".to_string()]
    );
    // 汇报事件写在完成之后（真实链路里 run_completion_report 发送前先写）：
    // 同一次完成不再重报。
    store
        .add_event(&NewEvent::new(
            "t-re",
            None,
            COMPLETION_REPORTED_EVENT,
            "任务完成，已请主会话汇报".to_string(),
            None,
            BASE_MS + 2_000,
        ))
        .unwrap();
    assert!(
        store
            .completion_report_candidates(COMPLETION_REPORTED_EVENT, since)
            .unwrap()
            .is_empty(),
        "同一次完成（事件 at 晚于 finished_at）不重报"
    );
    // 加批重开：第 2 批的步骤落地（排队中）——insert_step 顺手的 refresh_task_status 把任务
    // 带回「进行中」、finished_at 清空（add_batch 落地后的真实口径，store.rs insert_step 链路）。
    let mut step2 = sample_step("t-re-b2-s1", "t-re", StepStatus::Queued);
    step2.batch_no = 2;
    step2.updated_at = BASE_MS + 3_000;
    store.insert_step(&step2).unwrap();
    let reopened = store.get_task("t-re").unwrap();
    assert_eq!(reopened.status, TaskStatus::Active, "加批落地，任务重开");
    assert_eq!(reopened.finished_at, None, "非完成态 finished_at 清空");

    // 第 2 批的步骤跑完（真实链路里 update_step 落行并重算任务状态）：任务再转完成，
    // finished_at 写新时刻（store.rs refresh_task_status）。
    let mut done2 = sample_step("t-re-b2-s1", "t-re", StepStatus::Completed);
    done2.batch_no = 2;
    done2.started_at = Some(BASE_MS + 4_000);
    done2.finished_at = Some(BASE_MS + 5_000);
    done2.updated_at = BASE_MS + 5_000;
    store.update_step(&done2).unwrap();
    let refinished = store.get_task("t-re").unwrap();
    assert_eq!(refinished.status, TaskStatus::Done, "第二次完成");
    assert_eq!(refinished.finished_at, Some(BASE_MS + 5_000));
    assert_eq!(
        store
            .completion_report_candidates(COMPLETION_REPORTED_EVENT, since)
            .unwrap(),
        vec!["t-re".to_string()],
        "加批再完成（新 finished_at 晚于上次汇报事件）又是候选——按任务去重时这里是空"
    );
    // 第二次汇报发起：事件 at 恰等于 finished_at（同毫秒退化局面）也算「这次完成已汇报」
    // ——>= 的方向（再晚更是）；这个方向的另一面（事件更早）上面第 2 步已盖。
    store
        .add_event(&NewEvent::new(
            "t-re",
            None,
            COMPLETION_REPORTED_EVENT,
            "任务完成，已请主会话汇报".to_string(),
            None,
            BASE_MS + 5_000,
        ))
        .unwrap();
    assert!(
        store
            .completion_report_candidates(COMPLETION_REPORTED_EVENT, since)
            .unwrap()
            .is_empty(),
        "第二次完成汇报过后也不再是候选"
    );
    // `since` 界原样：接管时刻晚于完成时刻的不补发。
    assert!(
        store
            .completion_report_candidates(COMPLETION_REPORTED_EVENT, BASE_MS + 10_000)
            .unwrap()
            .is_empty(),
        "应用重启不补发旧完成（批次13 的界不动）"
    );
}

/// 批次13：被应用重启打断、人还没处理的任务，巡检不推进——判定的查询。
#[test]
fn restart_interrupted_tasks_are_held_until_a_human_handles_the_step() {
    let (store, _dir, _keep) = temp_db();
    let task = sample_task("t-r", TaskStatus::Attention);
    store.insert_task(&task, &TaskContext::default()).unwrap();
    let step = sample_step("t-r-s1", "t-r", StepStatus::Interrupted);
    store.insert_step(&step).unwrap();
    assert!(
        store.restart_interrupted_task_ids().unwrap().is_empty(),
        "没有「重启打断」那行说明的不算"
    );
    store
        .add_step_stop(
            "t-r",
            "t-r-s1",
            StopKind::Restart,
            "步骤 1在应用重启时被中断。已经做到的部分都还在",
            Some("要继续，点「推进」或「重试」"),
            StopBy::System,
            BASE_MS,
            None,
        )
        .unwrap();
    assert_eq!(
        store.restart_interrupted_task_ids().unwrap(),
        vec!["t-r".to_string()]
    );
    // 人重试了这一步：它回到就绪、还没开跑（那行说明要到它重新开跑时才标解决）——这期间任务不再
    // 停着，巡检才派得出它。
    let mut queued = sample_step("t-r-s1", "t-r", StepStatus::Ready);
    queued.started_at = Some(BASE_MS + 1);
    store.update_step(&queued).unwrap();
    assert!(
        store.restart_interrupted_task_ids().unwrap().is_empty(),
        "人处理过了（重试回就绪）：不再停着"
    );
    // 重新开跑：那行说明标成已解决。
    let mut running = sample_step("t-r-s1", "t-r", StepStatus::Running);
    running.started_at = Some(BASE_MS + 2);
    store.update_step(&running).unwrap();
    assert!(
        store.open_stop_of("t-r-s1").unwrap().is_none(),
        "重新开跑以后那行说明不再挂着"
    );
    assert!(store.restart_interrupted_task_ids().unwrap().is_empty());
    // 和重启无关的打断（人打断的，说明是 user_interrupt）：不算。
    let mut again = sample_step("t-r-s1", "t-r", StepStatus::Interrupted);
    again.started_at = None;
    store.update_step(&again).unwrap();
    store
        .add_step_stop(
            "t-r",
            "t-r-s1",
            StopKind::UserInterrupt,
            "你打断了这一步",
            None,
            StopBy::User,
            BASE_MS + 2,
            None,
        )
        .unwrap();
    assert!(
        store.restart_interrupted_task_ids().unwrap().is_empty(),
        "人打断的不把任务停住"
    );
}

/// 摘要行：每步标题、执行者与模型、状态（产品的词）、耗时、失败 / 跳过说明、共几批。
#[test]
fn summary_covers_every_step_shape() {
    let task = sample_task("t1", TaskStatus::Done);
    let mut done = sample_step("t1-s1", "t1", StepStatus::Completed);
    done.position = 1;
    done.started_at = Some(BASE_MS);
    done.finished_at = Some(BASE_MS + 95_000);
    let mut failed = sample_step("t1-s2", "t1", StepStatus::Failed);
    failed.position = 2;
    failed.title = "会失败的一步".into();
    failed.error = Some("命令退出码 1：找不到配置".into());
    failed.started_at = Some(BASE_MS);
    failed.finished_at = Some(BASE_MS + 1_000);
    let mut skipped = sample_step("t1-s3", "t1", StepStatus::Skipped);
    skipped.position = 3;
    skipped.title = "被跳过的一步".into();
    skipped.agent_id = Some("other-agent".into());
    skipped.executor_model = Some(ModelRef {
        provider: "glm".into(),
        model: "glm-5".into(),
    });
    skipped.stop_note = Some(StopNote {
        kind: StopKind::UserSkip,
        text: "主会话决定跳过：前置材料没准备好".into(),
        suggestion: None,
        by: StopBy::Lead,
        at: BASE_MS,
    });
    let summary = completion_summary_of(
        &task,
        &[done.clone(), failed.clone(), skipped],
        BASE_MS + 5_000,
    );
    assert_eq!(summary.batch_count, 1);
    assert_eq!(summary.steps.len(), 3);
    let lines = crate::command_center::completion::summary_lines_of(&summary);
    assert!(lines.contains("步骤 1「步骤 t1-s1」"), "{lines}");
    assert!(lines.contains("已完成"), "状态用产品的词：{lines}");
    assert!(lines.contains("用时 1 分 35 秒"), "耗时人话：{lines}");
    assert!(lines.contains("会失败的一步"), "{lines}");
    assert!(lines.contains("失败"), "{lines}");
    assert!(lines.contains("找不到配置"), "失败说明进摘要：{lines}");
    assert!(lines.contains("other-agent"), "指定了的执行者写上：{lines}");
    assert!(lines.contains("glm-5"), "模型写上：{lines}");
    assert!(lines.contains("已跳过"), "{lines}");
    assert!(
        lines.contains("前置材料没准备好"),
        "跳过说明进摘要：{lines}"
    );
    assert!(lines.contains("共 1 批。"), "{lines}");
    // 多批：批次号取最大。
    let mut second_batch = sample_step("t1-s4", "t1", StepStatus::Completed);
    second_batch.batch_no = 2;
    let summary = completion_summary_of(&task, &[done, second_batch], BASE_MS);
    assert_eq!(summary.batch_count, 2);
}

/// 引子消息：逐字节快照对照（fixtures/completion-report/）+ 渲染结果不残留占位符。
#[test]
fn completion_report_message_matches_the_registered_snapshot() {
    let task = sample_task("t-snap", TaskStatus::Done);
    let mut step = sample_step("t-snap-s1", "t-snap", StepStatus::Completed);
    step.position = 1;
    step.started_at = Some(BASE_MS);
    step.finished_at = Some(BASE_MS + 30_000);
    let summary = completion_summary_of(&task, &[step], BASE_MS + 60_000);
    let got = completion_report_message(&summary);
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("src/command_center/tests/fixtures/completion-report");
    let want = std::fs::read_to_string(dir.join("normal.txt")).expect("读快照夹具");
    assert_eq!(
        got,
        want.replace("\r\n", "\n"),
        "话术或摘要拼法变了：快照要跟着重出"
    );
    assert!(!got.contains("{{"), "渲染结果残留占位符");
    assert!(
        got.starts_with(&format!(
            "{COMPLETION_BRIEF_MARK}任务「{}」已完成：",
            task.title
        )),
        "引子带简报标识与任务名"
    );
    assert!(
        got.contains("<JISHU-TASK-COMPLETION-REPORT>\n"),
        "话术块整段包标记对（后缀块形态）"
    );
    assert!(
        got.ends_with("</JISHU-TASK-COMPLETION-REPORT>"),
        "标记对收尾"
    );
}

/// 剥离链：话术块照标记剥净（回放后用户气泡只剩引子）；与引擎问分派者的轮次标记叠加时
/// 两个标记都剥净；剥离是幂等的。
#[test]
fn the_report_block_is_stripped_by_the_chain() {
    let message = format!(
        "{COMPLETION_BRIEF_MARK}任务「t」已完成：\n事实行\n{}\n里面的话术\n{}",
        crate::agent::internal_prompts::TASK_COMPLETION_OPEN,
        crate::agent::internal_prompts::TASK_COMPLETION_CLOSE
    );
    let stripped = crate::agent::internal_prompts::strip_internal_prompts(&message);
    assert!(
        !stripped.contains("JISHU-TASK-COMPLETION-REPORT"),
        "{stripped}"
    );
    assert!(!stripped.contains("里面的话术"));
    assert!(
        stripped.contains(COMPLETION_BRIEF_MARK),
        "引子留下：{stripped}"
    );
    // 与引擎轮次标记叠加（引擎问分派者的历史轮次里也带过话术块）同样剥得净。
    let layered = format!(
        "<JISHU-LEAD-TURN kind=\"handle\">\n</JISHU-LEAD-TURN>\n{}",
        message
    );
    let stripped = crate::agent::internal_prompts::strip_internal_prompts(&layered);
    assert!(
        !stripped.contains("JISHU-LEAD-TURN"),
        "轮次标记也剥净：{stripped}"
    );
    assert!(
        !stripped.contains("JISHU-TASK-COMPLETION-REPORT"),
        "{stripped}"
    );
    // 这一轮的判定不靠剥：engine_turn_rest 认得出它是引擎问分派者的轮次。
    assert!(crate::agent::internal_prompts::engine_turn_rest(layered.trim_start()).is_some());
    // 剥离是幂等的。
    assert_eq!(
        crate::agent::internal_prompts::strip_internal_prompts(&stripped),
        stripped
    );
}

/// 事件 `data` 里的保底摘要序列化键是 snake_case（前端不再镜像消费——卡片退役后只作排查凭据，
/// 批次11——但键的口径还是跨端冻结的 snake_case）。
#[test]
fn report_data_serializes_snake_case() {
    let task = sample_task("t-json", TaskStatus::Done);
    let mut step = sample_step("t-json-s1", "t-json", StepStatus::Completed);
    step.started_at = Some(BASE_MS);
    step.finished_at = Some(BASE_MS + 1_000);
    let summary = completion_summary_of(&task, &[step], BASE_MS);
    let json = serde_json::to_value(&summary).unwrap();
    for key in [
        "task_id",
        "task_title",
        "goal",
        "batch_count",
        "finished_at",
        "steps",
    ] {
        assert!(json.get(key).is_some(), "缺键 {key}");
    }
    let step_json = &json["steps"][0];
    for key in [
        "position",
        "title",
        "agent_id",
        "agent_model",
        "status",
        "started_at",
        "finished_at",
        "duration_secs",
        "commit",
        "note",
    ] {
        assert!(step_json.get(key).is_some(), "step 缺键 {key}");
    }
    for bad in [
        "taskId",
        "taskTitle",
        "batchCount",
        "agentId",
        "agentModel",
        "durationSecs",
    ] {
        assert!(
            json.get(bad).is_none() && step_json.get(bad).is_none(),
            "出现了 camelCase 键 {bad}"
        );
    }
}

/// `cargo test --manifest-path src-tauri/Cargo.toml --lib rewrite_completion_report_snapshot -- --ignored`
#[test]
#[ignore]
fn rewrite_completion_report_snapshot() {
    let task = sample_task("t-snap", TaskStatus::Done);
    let mut step = sample_step("t-snap-s1", "t-snap", StepStatus::Completed);
    step.position = 1;
    step.started_at = Some(BASE_MS);
    step.finished_at = Some(BASE_MS + 30_000);
    let summary = completion_summary_of(&task, &[step], BASE_MS + 60_000);
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("src/command_center/tests/fixtures/completion-report");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("normal.txt"), completion_report_message(&summary)).unwrap();
}

/// 候选判定只认「时间线里有没有汇报事件」：事件写进去之前任务一直在候选里——写入失败
/// （档案库这一刻写不了）时 `run_completion_report` 清掉内存标记、不动库，下一轮巡检还会
/// 选中它重试（不会因为失败一次就永远沉默）。
#[test]
fn candidates_persist_until_the_event_is_written() {
    let (store, _dir, _keep) = temp_db();
    let since = BASE_MS;
    let mut task = sample_task("t-retry", TaskStatus::Done);
    task.finished_at = Some(BASE_MS);
    store.insert_task(&task, &TaskContext::default()).unwrap();
    let mut step = sample_step("t-retry-s1", "t-retry", StepStatus::Completed);
    step.started_at = Some(BASE_MS);
    store.insert_step(&step).unwrap();
    assert_eq!(
        store
            .completion_report_candidates(COMPLETION_REPORTED_EVENT, since)
            .unwrap(),
        vec!["t-retry".to_string()]
    );
}

// ── 停下等人时的主会话说明（批次08 第 4 件）──────────────────────────────

/// 转告消息：引子句是 stop_note 文本（不带建议句式），话术整段包标记对走在后缀位
///（回放剥掉后用户气泡只剩引子句）；话术要求说明为主、不直接交跳过 / 重试。
#[test]
fn stopped_report_message_carries_the_note_and_the_registered_prompt() {
    let note = StopNote {
        kind: StopKind::TurnError,
        text: "步骤 16 在等「需求19」，它失败了。".to_string(),
        suggestion: Some("等「需求19」重新执行，或跳过步骤 16".to_string()),
        by: StopBy::Lead,
        at: BASE_MS,
    };
    let message = stopped_report_message(16, "集成、二轮抽查与回写（主检出）", &note);
    assert!(
        message.starts_with("步骤 16 在等「需求19」，它失败了。\n\n"),
        "引子句就是说明文本：{message}"
    );
    assert!(
        message.contains("<JISHU-TASK-STOPPED-REPORT>"),
        "话术走标记对的后缀块：{message}"
    );
    assert!(
        message.contains("步骤 16「集成、二轮抽查与回写（主检出）」"),
        "考卷里带上停的步骤：{message}"
    );
    assert!(
        message.contains("等「需求19」重新执行"),
        "系统建议供参考：{message}"
    );
    assert!(message.contains("说明为主"), "话术要求说明为主：{message}");
    // 回放剥离：只剩引子句（用户气泡上人看得到的）。
    let stripped = crate::agent::internal_prompts::strip_internal_prompts(&message);
    assert_eq!(stripped, note.text);
    // 没有建议时考卷不带建议段。
    let bare = StopNote {
        suggestion: None,
        ..note
    };
    let message = stopped_report_message(16, "集成、二轮抽查与回写（主检出）", &bare);
    assert!(!message.contains("系统给的建议"), "{message}");
}

/// 场景（v0.10.3 集中测试 P-1 修复）：停住的转告先于处置轮送出。修复前：处置轮先抢到主会话
/// 的发言权，分派者出提问卡等人（「等用户」一片一片延长到几十分钟），转告的送话排在它后面
/// 抢不到发言权，主会话几分钟内看不到「为什么停」（2026-12-26 集中测试 LR-2：停下等人
/// 2 分钟，主会话落盘里没有转告）。修后：处置编排先把转告送出再发处置考卷。
#[tokio::test]
async fn the_stop_report_is_sent_before_the_handle_round_asks() {
    let h = Harness::new();
    let (task, _step, key) = h.start_single(Tier::FullAuto).await;
    // 处置编排按任务的主会话号拿发言权送转告：夹具先落主会话号。
    h.store
        .set_task_dispatcher_session(&task.id, "lead-p1")
        .expect("落主会话号");
    // 处置这次先不答（挂着）：修复前转告的送话就排在它后面等发言权。
    h.launcher.script_handle(vec![None]);
    // 执行者受阻 → 复核判 blocked → 处置编排（转告先送）+ 处置考卷发起（挂着）。
    // 复核回音手动给（dispatcher_reply 的 digested 会等处置轮收场，而它这次故意挂着）。
    let n = h.dispatcher_calls() + 1;
    h.push(
        &key,
        vec![
            text_event("卡住了\nSTEP_RESULT: blocked — 需要口令"),
            complete_event(),
        ],
    );
    h.tick_now().await;
    let reply_key = h.dispatcher_key(n).await;
    h.push(
        &reply_key,
        vec![
            text_event(r#"{"verdict": "blocked", "note": "执行者要一个口令", "rework_instruction": "", "question": "用哪个口令"}"#),
            complete_event(),
        ],
    );
    // 处置编排先把转告送出（等它发生）。
    until(|| !h.lead_message_kinds().is_empty()).await;
    // 转告的说明回合（真实环境里主会话自己答、答完放发言权）在假发送下没有真实回合：
    // 手动给它一个收场——发言权放回去，处置考卷的「上一轮没收场就不发」的等待靠它放行。
    h.push(
        "lead-p1",
        vec![
            text_event("停住了：执行者在等一个口令，我先说明情况"),
            complete_event(),
        ],
    );
    until(|| !h.handle_sends().is_empty()).await;
    // 处置考卷已发起，而转告已经在它前面送出：
    assert_eq!(
        h.lead_message_kinds(),
        vec![LeadMessageKind::StopReport],
        "处置轮挂着，转告已经先送出（P-1）"
    );
    assert!(!h.handle_send_lead_counts().is_empty(), "处置考卷发起过了");
    assert!(
        h.handle_send_lead_counts().iter().all(|&seen| seen >= 1),
        "处置考卷发起那一刻转告已在送话名单上（先转告、后处置）：{:?}",
        h.handle_send_lead_counts()
    );
    // 转告去重事件恰好一条（处置编排与巡检先到先得，不双发）。
    assert_eq!(
        h.kinds()
            .iter()
            .filter(|k| **k == STOP_REPORTED_EVENT)
            .count(),
        1,
        "同一个停住只认领一次"
    );
    let _ = task;
    let _ = n;
}

/// 单元（v0.10.3 收尾01 评审 B-33-3）：预拿的锁与名额一次性放手——组装为空的分支与看门狗
/// 共用这一条路，放手 = 预拿标记清掉 + `lead_turns` 里这个任务的锁与名额一起 Drop；
/// 没有标记时不动（重复放会把别人刚拿的发言权拆掉）。「认领成功但组装为空」在同步测试里
/// 造不出来（认领的候选源 step_stops 与组装读的任务详情同源，变化只能来自并发写），
/// 这里钉放手的语义本身；接线的完整性靠调用点只有两处 + 看门狗既有用例。
#[tokio::test]
async fn drop_preclaimed_turn_releases_lock_and_quota_together() {
    let h = Harness::new();
    let mut task = sample_task("t-b33", TaskStatus::Attention);
    task.dispatcher_session_id = Some("lead-b33".into());
    h.store.insert_task(&task, &TaskContext::default()).unwrap();
    // 真发起一轮：`lead_turns` 里有了这个任务的锁与名额（与预拿同形状）。
    h.svc
        .begin_lead_turn_gated("lead-b33")
        .await
        .expect("发起一轮拿发言权");
    h.svc.lock_rt().lead_turns_preclaimed.insert("t-b33".into());
    assert!(h.svc.drop_preclaimed_turn("t-b33"), "有预拿标记 → 放手");
    assert!(h.svc.lock_rt().lead_turns_preclaimed.is_empty(), "预拿标记清掉");
    assert!(
        h.svc.lock_rt().lead_turns.get("t-b33").is_none(),
        "锁与名额一起放（随 Drop 归还）"
    );
    assert!(!h.svc.drop_preclaimed_turn("t-b33"), "没有标记 → 不动（不重复放）");
}

/// 场景：任务停下等人（步骤挂着系统 / 主会话落的说明、没有在跑的步骤）→ 巡检请主会话说明；
/// 同一个停住事件只问一次；人自己停的不问。
#[tokio::test]
async fn a_stopped_task_is_reported_by_the_lead_once_and_never_again() {
    let h = Harness::new();
    let (task, _step, key) = h.start_single(Tier::FullAuto).await;
    // 执行者受阻（STEP_RESULT: blocked）→ 分派者复核判 blocked → 处置轮答「交给人」（StopBy::Lead
    // 的说明落到步骤上，任务停在「需要你处理」）。
    let n = h.dispatcher_calls() + 1;
    h.push(
        &key,
        vec![
            text_event("卡住了\nSTEP_RESULT: blocked — 需要口令"),
            complete_event(),
        ],
    );
    h.tick_now().await;
    eprintln!("[dbg-p1] before_reply kinds={:?}", h.lead_message_kinds());
    h.dispatcher_reply(n, r#"{"verdict": "blocked", "note": "执行者要一个口令", "rework_instruction": "", "question": "用哪个口令"}"#).await;
    // 处置轮（handle 轮不计入 dispatcher_calls）：按它的会话键回「交给人」。
    let handle_key = h.handle_key(1).await;
    h.push(
        &handle_key,
        vec![
            text_event(r#"{"action": "escalate", "reason": "要用户给口令"}"#),
            complete_event(),
        ],
    );
    h.settle().await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Attention);
    // 停下的说明在任务详情里补（list_steps 不补）。
    let detail = h.svc.get_task(&task.id).expect("读任务详情");
    assert!(
        detail.steps.iter().any(|s| s.stop_note.is_some()),
        "处置转人写了停下的说明"
    );

    // 巡检：hub 替用户在主会话里落一句转告（走 lead_pending → send_lead_messages 的发送路径，
    // 假接入层没交发送办法时只记日志）+ 时间线里写「已请主会话说明」。
    h.tick().await;
    assert!(h.has_kind(STOP_REPORTED_EVENT), "时间线写了转告事件");

    // 同一个停住事件不再问（巡检再跑、重启再读库都不再触发新事件）。
    let count = h
        .kinds()
        .iter()
        .filter(|k| **k == STOP_REPORTED_EVENT)
        .count();
    h.tick().await;
    assert_eq!(
        h.kinds()
            .iter()
            .filter(|k| **k == STOP_REPORTED_EVENT)
            .count(),
        count,
        "同一个停住事件只问一次"
    );
    let again = h.reopen();
    again.tick().await;
    assert_eq!(
        again
            .kinds()
            .iter()
            .filter(|k| **k == STOP_REPORTED_EVENT)
            .count(),
        0,
        "重启后去重事件在库里，不再重新问"
    );
}

/// 候选判定：任务在跑的步骤（别的步还在推进）不问；人自己停的说明不问；应用重启打断的不问；
/// 上一次运行里停下的不问（批次13）；同一个停住事件问过的不再问。
#[test]
fn stop_report_candidates_follow_the_conditions() {
    let (store, _dir, _keep) = temp_db();
    // 这次运行接管档案的时刻取在所有说明之前（说明都记在 BASE_MS）：先看「运行里新停下的」照常问。
    let since = BASE_MS - 1;
    // ① 任务停在「需要你处理」、步骤挂着系统落的说明：在候选里。
    let task = sample_task("t-stop", TaskStatus::Attention);
    store.insert_task(&task, &TaskContext::default()).unwrap();
    let step = sample_step("t-stop-s1", "t-stop", StepStatus::Interrupted);
    store.insert_step(&step).unwrap();
    store
        .add_step_stop(
            "t-stop",
            "t-stop-s1",
            StopKind::SystemAbort,
            "被系统中止",
            Some("重试"),
            StopBy::System,
            BASE_MS,
            None,
        )
        .unwrap();
    assert_eq!(
        store
            .stop_report_candidates(STOP_REPORTED_EVENT, since)
            .unwrap()
            .len(),
        1,
        "系统停的在候选里"
    );
    // ② 同一个停住事件写过事件后不再在候选里（按停下时刻去重）。
    store
        .add_event(&NewEvent::new(
            "t-stop",
            Some("t-stop-s1"),
            STOP_REPORTED_EVENT,
            "已请主会话说明".to_string(),
            Some(serde_json::json!({ "step_at": BASE_MS })),
            BASE_MS,
        ))
        .unwrap();
    assert!(
        store
            .stop_report_candidates(STOP_REPORTED_EVENT, since)
            .unwrap()
            .is_empty(),
        "问过的不再问"
    );
    // ③ 人自己停的不问。
    let task = sample_task("t-user", TaskStatus::Attention);
    store.insert_task(&task, &TaskContext::default()).unwrap();
    let step = sample_step("t-user-s1", "t-user", StepStatus::Interrupted);
    store.insert_step(&step).unwrap();
    store
        .add_step_stop(
            "t-user",
            "t-user-s1",
            StopKind::UserInterrupt,
            "你打断了这一步",
            None,
            StopBy::User,
            BASE_MS,
            None,
        )
        .unwrap();
    let ids: Vec<String> = store
        .stop_report_candidates(STOP_REPORTED_EVENT, since)
        .unwrap()
        .into_iter()
        .map(|(id, ..)| id)
        .collect();
    assert!(!ids.contains(&"t-user".to_string()), "人停的不问：{ids:?}");
    // ⑤ 应用重启打断的不问（批次13：启动以后只标红点）。
    let task = sample_task("t-restart", TaskStatus::Attention);
    store.insert_task(&task, &TaskContext::default()).unwrap();
    let step = sample_step("t-restart-s1", "t-restart", StepStatus::Interrupted);
    store.insert_step(&step).unwrap();
    store
        .add_step_stop(
            "t-restart",
            "t-restart-s1",
            StopKind::Restart,
            "在应用重启时被中断",
            Some("要继续，点「推进」或「重试」"),
            StopBy::System,
            BASE_MS,
            None,
        )
        .unwrap();
    let ids: Vec<String> = store
        .stop_report_candidates(STOP_REPORTED_EVENT, since)
        .unwrap()
        .into_iter()
        .map(|(id, ..)| id)
        .collect();
    assert!(
        !ids.contains(&"t-restart".to_string()),
        "重启打断的不问：{ids:?}"
    );
    // ⑥ 上一次运行里停下的不问：单独造一个「系统停的、没问过」的任务——上面那几个各有别的原因不在
    // 候选里，分不出时间界。接管时刻（since）在它之后它就不在候选里；在上面的 since（它之前）才在。
    let task = sample_task("t-old-stop", TaskStatus::Attention);
    store.insert_task(&task, &TaskContext::default()).unwrap();
    let step = sample_step("t-old-stop-s1", "t-old-stop", StepStatus::Interrupted);
    store.insert_step(&step).unwrap();
    store
        .add_step_stop(
            "t-old-stop",
            "t-old-stop-s1",
            StopKind::TurnError,
            "出错了",
            None,
            StopBy::System,
            BASE_MS,
            None,
        )
        .unwrap();
    let ids: Vec<String> = store
        .stop_report_candidates(STOP_REPORTED_EVENT, since)
        .unwrap()
        .into_iter()
        .map(|(id, ..)| id)
        .collect();
    assert!(
        ids.contains(&"t-old-stop".to_string()),
        "这次运行里停下的在候选里：{ids:?}"
    );
    let later: Vec<String> = store
        .stop_report_candidates(STOP_REPORTED_EVENT, BASE_MS + 1)
        .unwrap()
        .into_iter()
        .map(|(id, ..)| id)
        .collect();
    assert!(
        later.is_empty(),
        "接管时刻取在所有说明之后：一个候选都没有：{later:?}"
    );
    // ④ 任务里有在跑的步骤（还在推进）不问。
    let task = sample_task("t-run", TaskStatus::Attention);
    store.insert_task(&task, &TaskContext::default()).unwrap();
    let mut stopped = sample_step("t-run-s1", "t-run", StepStatus::Interrupted);
    stopped.position = 1;
    store.insert_step(&stopped).unwrap();
    let mut running = sample_step("t-run-s2", "t-run", StepStatus::Running);
    running.position = 2;
    store.insert_step(&running).unwrap();
    store
        .add_step_stop(
            "t-run",
            "t-run-s1",
            StopKind::TurnError,
            "出错",
            None,
            StopBy::System,
            BASE_MS,
            None,
        )
        .unwrap();
    let ids: Vec<String> = store
        .stop_report_candidates(STOP_REPORTED_EVENT, since)
        .unwrap()
        .into_iter()
        .map(|(id, ..)| id)
        .collect();
    assert!(
        !ids.contains(&"t-run".to_string()),
        "任务还在跑不问：{ids:?}"
    );
}

/// 上一次运行里完成 / 停下的任务，重启以后一条都不补（v0.10.2 需求15 批次13）：完成汇报、停住说明
/// 只对这次运行里发生的事发起，界是「这次运行接管档案的时刻」（启动恢复记下的 `resumed_at`）。
/// 2026-12-21 晚的启动风暴就是这个形态——启动时档案里有 74 个「已完成、发起过汇报没收场」的旧任务，
/// 每一轮巡检把它们全选中。这次运行里新完成 / 新停下的照常。
#[tokio::test]
async fn nothing_from_a_previous_run_is_reported_after_a_restart() {
    let first = Harness::new();
    // 上一次运行里留下的：一个任务做完了（没来得及汇报），一个任务停下等人（系统落的说明）。
    let mut done = sample_task("t-prev-done", TaskStatus::Done);
    done.finished_at = Some(BASE_MS);
    first
        .store
        .insert_task(&done, &TaskContext::default())
        .unwrap();
    let mut ran = sample_step("t-prev-done-s1", "t-prev-done", StepStatus::Completed);
    ran.started_at = Some(BASE_MS);
    first.store.insert_step(&ran).unwrap();
    let stopped = sample_task("t-prev-stop", TaskStatus::Attention);
    first
        .store
        .insert_task(&stopped, &TaskContext::default())
        .unwrap();
    let step = sample_step("t-prev-stop-s1", "t-prev-stop", StepStatus::Interrupted);
    first.store.insert_step(&step).unwrap();
    first
        .store
        .add_step_stop(
            "t-prev-stop",
            "t-prev-stop-s1",
            StopKind::TurnError,
            "出错了",
            None,
            StopBy::System,
            BASE_MS,
            None,
        )
        .unwrap();

    // 过一阵应用重启：上一次运行里的事都在这次接管之前。
    let again = first.reopen();
    again.clock.advance_secs(3600);
    again.svc.recover().await.unwrap();
    again.tick().await;
    again.settle().await;
    assert!(
        again.lead_messages().is_empty(),
        "上一次运行里完成 / 停下的，重启后一条都不补：{:?}",
        again.lead_messages()
    );
    assert!(!again.has_kind(COMPLETION_REPORTED_EVENT), "没发起完成汇报");
    assert!(!again.has_kind(STOP_REPORTED_EVENT), "没发起停住说明");

    // 这次运行里新完成 / 新停下的：照常各发起一次。
    let now = again.clock.now();
    let mut fresh = sample_task("t-fresh-done", TaskStatus::Done);
    fresh.finished_at = Some(now);
    again
        .store
        .insert_task(&fresh, &TaskContext::default())
        .unwrap();
    let mut ran = sample_step("t-fresh-done-s1", "t-fresh-done", StepStatus::Completed);
    ran.started_at = Some(now);
    again.store.insert_step(&ran).unwrap();
    let fresh_stop = sample_task("t-fresh-stop", TaskStatus::Attention);
    again
        .store
        .insert_task(&fresh_stop, &TaskContext::default())
        .unwrap();
    let step = sample_step("t-fresh-stop-s1", "t-fresh-stop", StepStatus::Interrupted);
    again.store.insert_step(&step).unwrap();
    again
        .store
        .add_step_stop(
            "t-fresh-stop",
            "t-fresh-stop-s1",
            StopKind::TurnError,
            "出错了",
            None,
            StopBy::System,
            now,
            None,
        )
        .unwrap();
    again.tick().await;
    again.settle().await;
    assert_eq!(
        again.lead_messages().len(),
        2,
        "这次运行里完成的汇报一次、停下的说明一次：{:?}",
        again.lead_messages()
    );
    assert!(again.has_kind(COMPLETION_REPORTED_EVENT));
    assert!(again.has_kind(STOP_REPORTED_EVENT));
}

/// 需求24（用户 2026-12-24：「为何第一批发了，后面的就没发」）：settled 任务加批、新一批
/// 跑完再完成——巡检再一次发起汇报，第一次的汇报不挡第二次（造法参考 batches.rs BU-4 ~
/// BU-6：加批 → 方案落地 → 跑完复核 → 任务再 done）。
#[tokio::test]
async fn a_reopened_task_reports_again_when_the_next_batch_finishes() {
    let h = Harness::new();
    // 第一次完成（分派者用掉两次调用：拆步、复核），汇报照发。
    let (task, _key, _review) = done_task(&h).await;
    h.store
        .set_task_dispatcher_session(&task.id, "lead-fixture")
        .expect("落主会话号");
    h.script_lead_replies(vec![Some(LEAD_REPORT), Some(LEAD_REPORT)]);
    h.tick_now().await;
    h.settle().await;
    assert_eq!(h.lead_messages().len(), 1, "第一次完成的汇报已发起");

    // 安排第 2 批（分派者第 3 次调用出方案）：落地后新步骤排队、任务回「进行中」。
    let adding = {
        let me = h.svc.clone();
        let id = task.id.clone();
        tokio::spawn(async move { me.add_batch(&id, "把成果整理成说明").await })
    };
    h.await_dispatcher(3).await;
    h.dispatcher_reply(3, &plan(&[("s2", "写说明", PROJECT_A, &[])]))
        .await;
    adding.await.unwrap().unwrap();
    assert_eq!(
        h.task(&task.id).status,
        TaskStatus::Confirming,
        "加批落地，新批次停待确认（P-3）"
    );
    // 人确认后新批次才开跑（「开始执行」）。
    h.svc.start_task(&task.id).await.unwrap();
    assert_eq!(h.task(&task.id).status, TaskStatus::Active);
    // 夹具时钟不自动走：把它拨过第一次汇报事件的时刻，第二次完成的 finished_at 才晚于旧事件
    // （真实链路里这两件事隔着整个加批流程；同毫秒的退化局面由 R24-1 的界断言另盖）。
    h.clock.advance_secs(60);
    let second_step = h
        .steps(&task.id)
        .into_iter()
        .find(|s| s.title == "写说明")
        .expect("第 2 批的步骤落地");

    // 新步骤跑完、复核通过：任务第二次转完成。
    h.tick().await;
    let key = h.step_key(&second_step).await;
    let n = h.dispatcher_calls() + 1;
    h.push(
        &key,
        vec![text_event("写完了\nSTEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.dispatcher_reply(n, DONE).await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Done, "第二次完成");

    // 巡检再一次发起汇报：第一条汇报不挡第二条。
    h.tick_now().await;
    h.settle().await;
    let msgs = h.lead_messages();
    assert_eq!(msgs.len(), 2, "每完成一次汇报一次：{:?}", msgs);
    assert!(
        msgs[1].contains("写说明"),
        "第二条引子带第二次完成的步骤：{}",
        msgs[1]
    );
    let reported = h
        .events
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .filter(|ev| ev.task_id == task.id && ev.kind == COMPLETION_REPORTED_EVENT)
        .count();
    assert_eq!(reported, 2, "时间线两条汇报事件");
    // 巡检再跑：同一次完成不重发。
    h.tick().await;
    h.settle().await;
    assert_eq!(h.lead_messages().len(), 2, "不重复汇报");
}
