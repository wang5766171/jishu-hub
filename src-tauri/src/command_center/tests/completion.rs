//! 任务完成后的主会话汇报（v0.10.2 需求15 批次08，02 的 25 节）：任务**首次**进入 Done 且
//! 至少跑过一个步骤时触发一次——hub 先生成保底摘要，再问主会话一回合，把结果（它的话或
//! 失败说明）连摘要写进时间线事件；「已汇报」记事件、不升档案库版本；重开应用不再触发。

use super::support::*;
use crate::command_center::completion::{
    completion_report_prompt, completion_summary_of, report_text_of, COMPLETION_REPORTED_EVENT,
    COMPLETION_TURN_KIND, FAILED_NOTE,
};
use crate::command_center::model::*;

const DONE: &str = r#"{"verdict": "done", "note": "建好了"}"#;
const REPORT_TEXT: &str = "任务做完啦：两个步骤都成功，产物在项目里；没有跳过或失败的步骤。";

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

/// 等汇报那一轮被发起（任务完成之后巡检起的后台任务），返回它是分派者的第几次调用。
async fn await_report_call(h: &Harness, after: usize) -> usize {
    until(|| h.dispatcher_calls() > after).await;
    let n = h.dispatcher_calls();
    h.await_dispatcher(n).await;
    n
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
    let (task, _, review) = done_task(&h).await;
    // 任务完成的这一刻巡检就该请主会话汇报（不再有人为操作）。
    h.tick_now().await;
    let n = await_report_call(&h, review).await;
    h.dispatcher_reply(n, REPORT_TEXT).await;
    h.settle().await;

    // 汇报轮记进 dispatcher_turns 的是 completion_report；话术考卷带标记对、保底摘要与汇报要求。
    let prompt = h.dispatcher_send(n).message;
    assert!(prompt.contains(COMPLETION_TURN_KIND), "轮次标记带种类：{}", prompt);
    assert!(prompt.contains("<JISHU-TASK-COMPLETION-REPORT>"), "话术走标记对的后缀块");
    assert!(!prompt.starts_with("<JISHU-TASK-COMPLETION-REPORT>"), "轮次标记在前（LEAD_TURN 由 launcher 统一加），话术块在后缀位——不做前缀注入");
    assert!(prompt.contains("大白话"), "话术要求大白话汇报");
    assert!(prompt.contains("不要安排下一批"), "话术写明不许开新批次");
    assert!(prompt.contains("「干活」"), "摘要里有每步标题");

    // 事件：ok=true、report 是主会话的话（剥掉动作块）、data 是 snake_case。
    let event = reported_event(&h, &task.id);
    let data = event.data.expect("汇报事件带 data");
    assert_eq!(data["ok"], serde_json::Value::Bool(true));
    assert_eq!(data["report"], REPORT_TEXT);
    assert!(data["summary"].is_object());
    assert!(data.get("reportText").is_none(), "跨端键是 snake_case");
    assert!(data["summary"]["task_title"].is_string(), "摘要键是 snake_case");
    assert!(data["summary"]["batch_count"].is_number());
    assert!(data["summary"]["steps"][0]["started_at"].is_i64());
    assert!(event.text.contains("主会话汇报："), "时间线写一句人话：{}", event.text);

    // 之后巡检再跑、重启再读库：不再汇报（dispatcher_calls 不再涨）。
    let calls = h.dispatcher_calls();
    h.tick().await;
    assert_eq!(h.dispatcher_calls(), calls);
    let again = h.reopen();
    again.tick().await;
    assert_eq!(again.dispatcher_calls(), 0, "重启后不再触发");
    assert!(
        again
            .store
            .completion_report_candidates(COMPLETION_REPORTED_EVENT)
            .unwrap()
            .is_empty(),
        "候选判定为空"
    );
}

#[tokio::test]
async fn a_report_round_that_never_replies_leaves_the_fallback() {
    let h = Harness::new();
    let (task, _, _review) = done_task(&h).await;
    // 汇报那一轮发不出去（无法联系分派者）：事件照写，ok=false、report 空——卡片给保底摘要加一句说明。
    let fail_at = h.launcher.sends().len() + 1;
    h.launcher.fail_send(fail_at, "分派者不可用");
    h.tick_now().await;
    until(|| h.has_kind(COMPLETION_REPORTED_EVENT)).await;
    h.settle().await;

    let event = reported_event(&h, &task.id);
    let data = event.data.expect("汇报事件带 data");
    assert_eq!(data["ok"], serde_json::Value::Bool(false));
    assert!(data["report"].is_null(), "没回成就没有话");
    assert!(event.text.contains(FAILED_NOTE), "时间线带兜底说明：{}", event.text);
    // 事件已写：再巡检也不重试到死。
    let calls = h.dispatcher_calls();
    h.tick().await;
    assert_eq!(h.dispatcher_calls(), calls);
}

#[tokio::test]
async fn a_task_that_never_ran_is_not_reported() {
    // 全跳过的任务（没有任何步骤真的跑过）：不汇报。直接在档案库上验证候选判定。
    let (store, _dir, _keep) = temp_db();
    let mut task = sample_task("t-skip", TaskStatus::Done);
    task.finished_at = Some(BASE_MS);
    store.insert_task(&task, &TaskContext::default()).unwrap();
    let mut step = sample_step("t-skip-s1", "t-skip", StepStatus::Skipped);
    step.started_at = None;
    step.finished_at = Some(BASE_MS + 1_000);
    store.insert_step(&step).unwrap();
    assert!(
        store
            .completion_report_candidates(COMPLETION_REPORTED_EVENT)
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
            .completion_report_candidates(COMPLETION_REPORTED_EVENT)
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
            .completion_report_candidates(COMPLETION_REPORTED_EVENT)
            .unwrap()
            .is_empty(),
        "汇报过的不在候选里"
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

/// 话术：逐字节快照对照（fixtures/completion-report/）+ 渲染结果不残留占位符。
#[test]
fn completion_report_prompt_matches_the_registered_snapshot() {
    let task = sample_task("t-snap", TaskStatus::Done);
    let mut step = sample_step("t-snap-s1", "t-snap", StepStatus::Completed);
    step.position = 1;
    step.started_at = Some(BASE_MS);
    step.finished_at = Some(BASE_MS + 30_000);
    let summary = completion_summary_of(&task, &[step], BASE_MS + 60_000);
    let got = completion_report_prompt(&summary);
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("src/command_center/tests/fixtures/completion-report");
    let want = std::fs::read_to_string(dir.join("normal.txt")).expect("读快照夹具");
    assert_eq!(got, want.replace("\r\n", "\n"), "话术或摘要拼法变了：快照要跟着重出");
    assert!(!got.contains("{{"), "渲染结果残留占位符");
    assert!(got.starts_with("<JISHU-TASK-COMPLETION-REPORT>\n"), "话术块整段包标记对（后缀块形态）");
    assert!(got.ends_with("</JISHU-TASK-COMPLETION-REPORT>"), "标记对收尾");
}

/// 剥离链：话术块照标记剥净；与 LEAD-TURN 轮次标记叠加时两个标记都剥净（轮次标记也在剥离链里——
/// 剥它是为了会话标题不露标记，见 strip_lead_turn_marker；轮次本身的判定走 engine_turn_rest，
/// 靠标记认、不靠剥）。
#[test]
fn the_report_block_is_stripped_by_the_chain() {
    let text = format!(
        "<JISHU-LEAD-TURN kind=\"{COMPLETION_TURN_KIND}\">\n</JISHU-LEAD-TURN>\n{}\n里面的话术\n{}\n",
        crate::agent::internal_prompts::TASK_COMPLETION_OPEN,
        crate::agent::internal_prompts::TASK_COMPLETION_CLOSE
    );
    let stripped = crate::agent::internal_prompts::strip_internal_prompts(&text);
    assert!(!stripped.contains("JISHU-TASK-COMPLETION-REPORT"), "{stripped}");
    assert!(!stripped.contains("里面的话术"));
    assert!(!stripped.contains("JISHU-LEAD-TURN"), "轮次标记也剥净（标题不露标记）：{stripped}");
    // 这一轮的判定不靠剥：engine_turn_rest 认得出它是引擎问分派者的轮次。
    assert!(crate::agent::internal_prompts::engine_turn_rest(text.trim_start()).is_some());
    // 剥离是幂等的。
    assert_eq!(
        crate::agent::internal_prompts::strip_internal_prompts(&stripped),
        stripped
    );
}

/// 主会话的话：剥掉动作块（它在这轮里交动作不生效，卡片也不端动作块原文给人看），留纯文字。
#[test]
fn report_text_strips_action_blocks() {
    let reply = "任务做完了。\n\n```jishu-action\n{\"type\":\"plan\",\"steps\":[]}\n```\n\n总体顺利。";
    assert_eq!(report_text_of(reply), "任务做完了。\n\n\n\n总体顺利。");
    // 围栏没收尾（写到结尾就停了）也一并弃掉。
    assert_eq!(report_text_of("前半\n```jishu-action\n{\"type\":\"skip\"}"), "前半");
    assert_eq!(report_text_of("  干净的话  "), "干净的话");
}

/// 汇报轮里交的动作不会被执行：引擎自己问的轮次不经动作执行链——这一层保证在
/// `service/absorb.rs`（等回音的轮次直接把回话交给等待者）。这里钉的是数据面：
/// 即便话术被无视、回复里带了动作块，事件里的 report 也只是文字（见
/// `report_text_strips_action_blocks`），引擎不会照它做事——场景级的保证由
/// `absorb` 那边的轮次认领逻辑守住，不在本文件重复装配。

/// 跨端结构：CompletionReportData 序列化键是 snake_case（前端 completion.ts 镜像的契约）。
#[test]
fn report_data_serializes_snake_case() {
    let task = sample_task("t-json", TaskStatus::Done);
    let mut step = sample_step("t-json-s1", "t-json", StepStatus::Completed);
    step.started_at = Some(BASE_MS);
    step.finished_at = Some(BASE_MS + 1_000);
    let summary = completion_summary_of(&task, &[step], BASE_MS);
    let data = crate::command_center::completion::CompletionReportData {
        summary,
        report: Some("好".into()),
        ok: true,
    };
    let json = serde_json::to_value(&data).unwrap();
    for key in [
        "task_id",
        "task_title",
        "goal",
        "batch_count",
        "finished_at",
        "steps",
    ] {
        assert!(json["summary"].get(key).is_some(), "summary 缺键 {key}");
    }
    let step_json = &json["summary"]["steps"][0];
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
        assert!(json["summary"].get(bad).is_none() && step_json.get(bad).is_none(), "出现了 camelCase 键 {bad}");
    }
    assert_eq!(
        json["ok"],
        serde_json::Value::Bool(true)
    );
    assert!(json.get("report").is_some());
}

/// 话术或摘要拼法有意改的时候用它重出快照（改完逐份看 diff）；平时不跑。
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
    std::fs::write(dir.join("normal.txt"), completion_report_prompt(&summary)).unwrap();
}

/// 候选判定只认「时间线里有没有汇报事件」：事件写进去之前任务一直在候选里——写入失败
/// （档案库这一刻写不了）时 `run_completion_report` 清掉内存标记、不动库，下一轮巡检还会
/// 选中它重试（不会因为失败一次就永远沉默）。
#[test]
fn candidates_persist_until_the_event_is_written() {
    let (store, _dir, _keep) = temp_db();
    let mut task = sample_task("t-retry", TaskStatus::Done);
    task.finished_at = Some(BASE_MS);
    store.insert_task(&task, &TaskContext::default()).unwrap();
    let mut step = sample_step("t-retry-s1", "t-retry", StepStatus::Completed);
    step.started_at = Some(BASE_MS);
    store.insert_step(&step).unwrap();
    assert_eq!(
        store
            .completion_report_candidates(COMPLETION_REPORTED_EVENT)
            .unwrap(),
        vec!["t-retry".to_string()]
    );
}
