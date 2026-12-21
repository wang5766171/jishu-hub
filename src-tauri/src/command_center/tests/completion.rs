//! 任务完成后的主会话汇报（v0.10.2 需求15 批次08，02 的 25 节；批次11 评审修复 R2 改形态）：
//! 任务**首次**进入 Done、至少跑过一个步骤、完成时刻不早于上线时点（D28 甲）时触发一次——
//! hub 把「任务已完成」连同保底摘要的事实行作为一条普通消息经正常说话路径送进主会话
//! （引子 + 后缀话术块，回放剥离后用户气泡只剩引子），主会话用它正常的回话汇报一次；
//! 没回成（超时窗过去）时把保底摘要作为一条普通消息落进对话（按时间线事件去重一次）。

use super::support::*;
use crate::command_center::completion::{
    completion_report_message, completion_summary_of, lead_reply_after_brief,
    stopped_report_message, COMPLETION_BRIEF_MARK, COMPLETION_REPORTED_EVENT,
    COMPLETION_SETTLED_EVENT, STOP_REPORTED_EVENT,
};
use crate::command_center::model::*;

const DONE: &str = r#"{"verdict": "done", "note": "建好了"}"#;
const LEAD_REPORT: &str = "任务做完啦：两个步骤都成功，产物在项目里；没有跳过或失败的步骤。";

/// 执行者说做完了、复核通过：任务「已完成」。分派者用掉两次调用（拆步、复核）。
async fn done_task(h: &Harness) -> (Task, String, usize) {
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    let n = h.dispatcher_calls() + 1;
    h.push(&key, vec![text_event("建好了\nSTEP_RESULT: done"), complete_event()]);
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
    // 主会话号落库（真实链路里由轮次收场事件异步落库；夹具直接写，兜底判定读主会话要用它）。
    h.store
        .set_task_dispatcher_session(&task.id, "lead-fixture")
        .expect("落主会话号");
    // 主会话对引子回话（用例排的；不排就是不回，兜底场景另测）。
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
    assert!(!stripped.contains("JISHU-TASK-COMPLETION-REPORT"), "{stripped}");
    assert!(!stripped.contains("大白话"), "{stripped}");
    assert!(stripped.contains(COMPLETION_BRIEF_MARK), "{stripped}");
    // 假主会话里：引子（用户）+ 主会话的回话（助手）——对话流里就是两条普通消息。
    let session = h.lead_session_messages();
    assert_eq!(session.len(), 2, "引子 + 回话都落进主会话：{}", session.len());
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
    assert!(data["summary"]["task_title"].is_string(), "摘要键是 snake_case");
    assert!(data["summary"]["batch_count"].is_number());
    assert!(data["summary"]["steps"][0]["started_at"].is_i64());
    assert!(
        event.text.contains("已请主会话汇报"),
        "时间线写一句人话：{}",
        event.text
    );

    // 主会话回话了：超时窗过去巡检判定「已收场」（不再判定），不落兜底。
    h.clock.advance_secs(61);
    h.tick().await;
    assert_eq!(h.lead_messages().len(), 1, "回话成了不落兜底");
    let settled = h
        .events
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .find(|ev| ev.kind == COMPLETION_SETTLED_EVENT)
        .cloned()
        .expect("收场事件写了（回话成了也算收场，巡检不再判定）");
    assert_eq!(
        settled.data.as_ref().expect("data")["replied"],
        serde_json::Value::Bool(true)
    );

    // 之后巡检再跑、重启再读库：不再汇报（引子不再新增）。
    h.tick().await;
    assert_eq!(h.lead_messages().len(), 1, "再巡检不再发起汇报");
    let again = h.reopen();
    again.tick().await;
    assert_eq!(again.lead_messages().len(), 0, "重启后不再触发");
    assert!(
        again
            .store
            .completion_report_candidates(COMPLETION_REPORTED_EVENT, BASE_MS)
            .unwrap()
            .is_empty(),
        "候选判定为空"
    );
}

#[tokio::test]
async fn a_report_round_that_never_replies_leaves_the_fallback() {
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
    assert!(!h.has_kind(COMPLETION_SETTLED_EVENT), "超时窗内不判定");

    // 超时窗（用例拨到校验下限 60 秒）过去，巡检兜底：保底摘要作为一条普通消息
    // 落进对话（不固定、不飘；归属以「任务简报」开头自标识）。
    h.clock.advance_secs(61);
    h.tick().await;
    let msgs = h.lead_messages();
    assert_eq!(msgs.len(), 2, "兜底消息已落：{msgs:?}");
    assert!(msgs[1].contains("没回成"), "兜底说明主会话没回成：{}", msgs[1]);
    assert!(msgs[1].contains("「干活」"), "兜底带保底摘要事实行：{}", msgs[1]);
    assert!(msgs[1].starts_with(COMPLETION_BRIEF_MARK), "兜底归属自标识：{}", msgs[1]);
    assert!(
        !msgs[1].contains("JISHU-TASK-COMPLETION-REPORT"),
        "兜底不再要求主会话做事"
    );
    let settled = h
        .events
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .find(|ev| ev.kind == COMPLETION_SETTLED_EVENT)
        .cloned()
        .expect("收场事件写了");
    assert_eq!(
        settled.data.as_ref().expect("data")["replied"],
        serde_json::Value::Bool(false)
    );
    assert!(settled.text.contains("没回成"), "{}", settled.text);

    // 同一笔汇报只兜底一次（收场事件按发起时刻去重）：巡检再跑、重启再读库都不再重落。
    h.clock.advance_secs(600);
    h.tick().await;
    assert_eq!(h.lead_messages().len(), 2, "不重落");
    let again = h.reopen();
    again.clock.advance_secs(600);
    again.tick().await;
    assert_eq!(again.lead_messages().len(), 0, "重启后也不重落（收场事件在库里）");
    // 事件已写：再巡检也不重试到死。
    let calls = h.dispatcher_calls();
    h.tick().await;
    assert_eq!(h.dispatcher_calls(), calls);
}

/// 主会话回话成了的汇报：超时窗过去巡检只写收场事件，不落兜底（引子 + 回话都已在对话里）。
/// 与上一条用例合起来钉住兜底判定的两个分支。
#[tokio::test]
async fn a_replied_report_never_falls_back() {
    let h = Harness::new();
    h.set_dispatch_timeout(60);
    let (_task, _, _) = done_task(&h).await;
    h.store
        .set_task_dispatcher_session(&_task.id, "lead-fixture")
        .expect("落主会话号");
    h.script_lead_replies(vec![Some(LEAD_REPORT)]);
    h.tick_now().await;
    h.settle().await;
    h.clock.advance_secs(61);
    h.tick().await;
    assert_eq!(h.lead_messages().len(), 1, "回话成了：对话里只有引子 + 回话");
}

/// 兜底判定的事实（纯函数）：最后一条「任务简报」引子之后有没有助手说过话；引子不在算没回。
#[test]
fn fallback_decision_follows_the_brief() {
    let brief = format!("{COMPLETION_BRIEF_MARK}任务「t」已完成：\n- 步骤 1");
    let user = lead_message("user", &brief);
    // 回话了。
    let mut session = vec![user.clone(), lead_message("assistant", LEAD_REPORT)];
    assert!(lead_reply_after_brief(&session));
    // 只回了一句空白（空文本不算回话）。
    session[1] = lead_message("assistant", "  ");
    assert!(!lead_reply_after_brief(&session));
    // 引子之前的话不算（旧轮次的助手消息在引子前面）。
    session = vec![lead_message("assistant", "早先的对话"), user];
    assert!(!lead_reply_after_brief(&session));
    // 引子不在（发送失败）算没回。
    assert!(!lead_reply_after_brief(&[lead_message("assistant", LEAD_REPORT)]));
}

#[tokio::test]
async fn a_task_that_never_ran_is_not_reported() {
    // 全跳过的任务（没有任何步骤真的跑过）：不汇报。直接在档案库上验证候选判定。
    let (store, _dir, _keep) = temp_db();
    let since = store.completion_report_since(BASE_MS).unwrap();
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

/// D28 甲（批次11，用户裁决 2026-12-21 早「只汇报升级后完成的任务」）：候选加「任务完成
/// 时刻 ≥ 上线时点」的界。上线时点（settings 键 `completion_report_since`）首次取的时候
/// 写一次、之后不变；升级前就已 Done 的存量（完成时刻早于时点）一律不补发，升级后完成的
/// 照常汇报。
#[test]
fn only_tasks_finished_after_the_feature_landed_are_candidates() {
    let (store, _dir, _keep) = temp_db();
    // 上线时点：首次取 = 当下的钟；再取（钟推过了也一样）不变——写一次。
    let since = store.completion_report_since(BASE_MS).unwrap();
    assert_eq!(since, BASE_MS, "首次取时点 = 当下");
    assert_eq!(
        store.completion_report_since(BASE_MS + 100_000).unwrap(),
        since,
        "再取不变（写一次）"
    );
    // 升级前就已 Done 的存量（完成时刻早于时点）：不在候选里。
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
        "升级前已完成的存量不补发"
    );
    // 升级后完成的（完成时刻 ≥ 时点）：在候选里。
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
    let summary = completion_summary_of(&task, &[done.clone(), failed.clone(), skipped], BASE_MS + 5_000);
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
    assert!(lines.contains("前置材料没准备好"), "跳过说明进摘要：{lines}");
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
    assert_eq!(got, want.replace("\r\n", "\n"), "话术或摘要拼法变了：快照要跟着重出");
    assert!(!got.contains("{{"), "渲染结果残留占位符");
    assert!(
        got.starts_with(&format!("{COMPLETION_BRIEF_MARK}任务「{}」已完成：", task.title)),
        "引子带简报标识与任务名"
    );
    assert!(got.contains("<JISHU-TASK-COMPLETION-REPORT>\n"), "话术块整段包标记对（后缀块形态）");
    assert!(got.ends_with("</JISHU-TASK-COMPLETION-REPORT>"), "标记对收尾");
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
    assert!(!stripped.contains("JISHU-TASK-COMPLETION-REPORT"), "{stripped}");
    assert!(!stripped.contains("里面的话术"));
    assert!(stripped.contains(COMPLETION_BRIEF_MARK), "引子留下：{stripped}");
    // 与引擎轮次标记叠加（引擎问分派者的历史轮次里也带过话术块）同样剥得净。
    let layered = format!(
        "<JISHU-LEAD-TURN kind=\"handle\">\n</JISHU-LEAD-TURN>\n{}", message
    );
    let stripped = crate::agent::internal_prompts::strip_internal_prompts(&layered);
    assert!(!stripped.contains("JISHU-LEAD-TURN"), "轮次标记也剥净：{stripped}");
    assert!(!stripped.contains("JISHU-TASK-COMPLETION-REPORT"), "{stripped}");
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
    for bad in ["taskId", "taskTitle", "batchCount", "agentId", "agentModel", "durationSecs"] {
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

/// 兜底候选判定（store 级）：汇报事件发起超过超时窗、没写收场事件的才在候选里；
/// 收场事件（按发起时刻对上）写了就不再候选；未超时的不在候选。
#[test]
fn fallback_candidates_follow_the_conditions() {
    let (store, _dir, _keep) = temp_db();
    let mut task = sample_task("t-fb", TaskStatus::Done);
    task.finished_at = Some(BASE_MS);
    store.insert_task(&task, &TaskContext::default()).unwrap();
    let mut step = sample_step("t-fb-s1", "t-fb", StepStatus::Completed);
    step.started_at = Some(BASE_MS);
    store.insert_step(&step).unwrap();
    // 汇报事件（发起时刻 BASE_MS）。
    store
        .add_event(&NewEvent::new(
            "t-fb",
            None,
            COMPLETION_REPORTED_EVENT,
            "任务已完成，已请主会话汇报".to_string(),
            None,
            BASE_MS,
        ))
        .unwrap();
    // 未超时（发起 + 120_000 > now）：不在候选。
    assert!(store
        .completion_fallback_candidates(COMPLETION_REPORTED_EVENT, COMPLETION_SETTLED_EVENT, 120_000, BASE_MS + 119_999)
        .unwrap()
        .is_empty());
    // 超时了：在候选里，带发起时刻。
    assert_eq!(
        store
            .completion_fallback_candidates(COMPLETION_REPORTED_EVENT, COMPLETION_SETTLED_EVENT, 120_000, BASE_MS + 120_000)
            .unwrap(),
        vec![("t-fb".to_string(), BASE_MS)]
    );
    // 收场事件（按发起时刻去重）写了：不再候选。
    store
        .add_event(&NewEvent::new(
            "t-fb",
            None,
            COMPLETION_SETTLED_EVENT,
            "完成汇报已收场".to_string(),
            Some(serde_json::json!({ "reported_at": BASE_MS, "replied": false })),
            BASE_MS + 121_000,
        ))
        .unwrap();
    assert!(store
        .completion_fallback_candidates(COMPLETION_REPORTED_EVENT, COMPLETION_SETTLED_EVENT, 120_000, BASE_MS + 130_000)
        .unwrap()
        .is_empty());
}

/// 候选判定只认「时间线里有没有汇报事件」：事件写进去之前任务一直在候选里——写入失败
/// （档案库这一刻写不了）时 `run_completion_report` 清掉内存标记、不动库，下一轮巡检还会
/// 选中它重试（不会因为失败一次就永远沉默）。
#[test]
fn candidates_persist_until_the_event_is_written() {
    let (store, _dir, _keep) = temp_db();
    let since = store.completion_report_since(BASE_MS).unwrap();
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
    assert!(message.starts_with("步骤 16 在等「需求19」，它失败了。\n\n"), "引子句就是说明文本：{message}");
    assert!(message.contains("<JISHU-TASK-STOPPED-REPORT>"), "话术走标记对的后缀块：{message}");
    assert!(message.contains("步骤 16「集成、二轮抽查与回写（主检出）」"), "考卷里带上停的步骤：{message}");
    assert!(message.contains("等「需求19」重新执行"), "系统建议供参考：{message}");
    assert!(message.contains("说明为主"), "话术要求说明为主：{message}");
    // 回放剥离：只剩引子句（用户气泡上人看得到的）。
    let stripped = crate::agent::internal_prompts::strip_internal_prompts(&message);
    assert_eq!(stripped, note.text);
    // 没有建议时考卷不带建议段。
    let bare = StopNote { suggestion: None, ..note };
    let message = stopped_report_message(16, "集成、二轮抽查与回写（主检出）", &bare);
    assert!(!message.contains("系统给的建议"), "{message}");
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
    h.push(&key, vec![text_event("卡住了\nSTEP_RESULT: blocked — 需要口令"), complete_event()]);
    h.tick_now().await;
    h.dispatcher_reply(n, r#"{"verdict": "blocked", "note": "执行者要一个口令", "rework_instruction": "", "question": "用哪个口令"}"#).await;
    // 处置轮（handle 轮不计入 dispatcher_calls）：按它的会话键回「交给人」。
    let handle_key = h.handle_key(1).await;
    h.push(&handle_key, vec![text_event(r#"{"action": "escalate", "reason": "要用户给口令"}"#), complete_event()]);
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
    let count = h.kinds().iter().filter(|k| **k == STOP_REPORTED_EVENT).count();
    h.tick().await;
    assert_eq!(
        h.kinds().iter().filter(|k| **k == STOP_REPORTED_EVENT).count(),
        count,
        "同一个停住事件只问一次"
    );
    let again = h.reopen();
    again.tick().await;
    assert_eq!(
        again.kinds().iter().filter(|k| **k == STOP_REPORTED_EVENT).count(),
        0,
        "重启后去重事件在库里，不再重新问"
    );
}

/// 候选判定：任务在跑的步骤（别的步还在推进）不问；人自己停的说明不问；
/// 说明解决（步骤重新开跑）后不再问。
#[test]
fn stop_report_candidates_follow_the_conditions() {
    let (store, _dir, _keep) = temp_db();
    // ① 任务停在「需要你处理」、步骤挂着系统落的说明：在候选里。
    let task = sample_task("t-stop", TaskStatus::Attention);
    store.insert_task(&task, &TaskContext::default()).unwrap();
    let step = sample_step("t-stop-s1", "t-stop", StepStatus::Interrupted);
    store.insert_step(&step).unwrap();
    store
        .add_step_stop("t-stop", "t-stop-s1", StopKind::SystemAbort, "被系统中止", Some("重试"), StopBy::System, BASE_MS, None)
        .unwrap();
    assert_eq!(store.stop_report_candidates(STOP_REPORTED_EVENT).unwrap().len(), 1, "系统停的在候选里");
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
    assert!(store.stop_report_candidates(STOP_REPORTED_EVENT).unwrap().is_empty(), "问过的不再问");
    // ③ 人自己停的不问。
    let task = sample_task("t-user", TaskStatus::Attention);
    store.insert_task(&task, &TaskContext::default()).unwrap();
    let step = sample_step("t-user-s1", "t-user", StepStatus::Interrupted);
    store.insert_step(&step).unwrap();
    store
        .add_step_stop("t-user", "t-user-s1", StopKind::UserInterrupt, "你打断了这一步", None, StopBy::User, BASE_MS, None)
        .unwrap();
    let ids: Vec<String> = store
        .stop_report_candidates(STOP_REPORTED_EVENT)
        .unwrap()
        .into_iter()
        .map(|(id, ..)| id)
        .collect();
    assert!(!ids.contains(&"t-user".to_string()), "人停的不问：{ids:?}");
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
        .add_step_stop("t-run", "t-run-s1", StopKind::TurnError, "出错", None, StopBy::System, BASE_MS, None)
        .unwrap();
    let ids: Vec<String> = store
        .stop_report_candidates(STOP_REPORTED_EVENT)
        .unwrap()
        .into_iter()
        .map(|(id, ..)| id)
        .collect();
    assert!(!ids.contains(&"t-run".to_string()), "任务还在跑不问：{ids:?}");
}
