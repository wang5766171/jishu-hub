//! v0.10.0 任务批次（多批次共享上下文；原登记为「需求3」，2026-12-02 按用户裁决并入需求2）：
//! 档案库迁移、安排下一批的全流程、封存、走不通的路、上下文共享。用例编号
//! 为 BU 系列。

use rusqlite::Connection;
use tokio::task::JoinHandle;

use super::support::*;
use crate::command_center::batch_prompts::prior_context;
use crate::command_center::batches::{
    batch_status_of, insert_batch_row, task_status_of, Batch, BatchRecord,
};
use crate::command_center::model::*;
use crate::command_center::schema::SCHEMA_VERSION;
use crate::command_center::store::Store;

const DONE: &str = r#"{"verdict": "done", "note": "创建了 a.txt 与 b.txt"}"#;

/// 执行者说做完了，等巡检把这一轮交给分派者复核；返回这次复核是分派者的第几次调用。
async fn finish_turn(h: &Harness, key: &str, text: &str) -> usize {
    let n = h.dispatcher_calls() + 1;
    h.push(key, vec![text_event(text), complete_event()]);
    h.tick_now().await;
    n
}

/// 新建任务、出单步方案、跑完并复核通过：任务「已完成」。分派者用掉两次调用
/// （拆步、复核）。
async fn done_task(h: &Harness) -> Task {
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    let n = finish_turn(&h, &key, "建好了\nSTEP_RESULT: done").await;
    h.dispatcher_reply(n, DONE).await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Done);
    task
}

/// 把任务里所有执行中的步骤做完（复核一律通过），直到没有执行中的步骤。
async fn finish_running(h: &Harness, task_id: &str) {
    for _ in 0..20 {
        h.tick().await; // 方案刚落地的步骤要先巡检一次才会开始执行
        let running: Vec<Step> = h
            .steps(task_id)
            .into_iter()
            .filter(|s| s.status == StepStatus::Running)
            .collect();
        if running.is_empty() {
            return;
        }
        for step in running {
            let key = h.step_key(&step).await;
            let n = finish_turn(h, &key, "做完了\nSTEP_RESULT: done").await;
            h.dispatcher_reply(n, DONE).await;
        }
    }
    panic!("步骤一直做不完");
}

/// 在后台发起「安排下一批」（它要等分派者回话）。
fn spawn_add_batch(
    h: &Harness,
    task_id: &str,
    instruction: &str,
) -> JoinHandle<Result<(), String>> {
    let me = h.svc.clone();
    let task_id = task_id.to_string();
    let instruction = instruction.to_string();
    tokio::spawn(async move { me.add_batch(&task_id, &instruction).await })
}

fn spawn_replan(h: &Harness, task_id: &str, instruction: &str) -> JoinHandle<Result<Task, String>> {
    let me = h.svc.clone();
    let task_id = task_id.to_string();
    let instruction = instruction.to_string();
    tokio::spawn(async move { me.replan_task(&task_id, &instruction).await })
}

fn context_of() -> TaskContext {
    let req = request(Tier::FullAuto);
    TaskContext {
        known_projects: req.known_projects,
        known_agents: req.known_agents,
    }
}

fn batches(h: &Harness, task_id: &str) -> Vec<Batch> {
    h.store.list_batches(task_id).expect("读批次")
}

fn statuses(h: &Harness, task_id: &str) -> Vec<TaskStatus> {
    batches(h, task_id).into_iter().map(|b| b.status).collect()
}

// ── BU-1 / BU-2：档案库 ──────────────────────────────────────────────────

/// BU-1：v2 的库原地升到 v3，存量任务回填成第 1 批，数据一个不少。
#[test]
fn schema_v2_upgrades_in_place_and_backfills_the_first_batch() {
    let (store, path, _dir) = temp_db();
    let mut done = sample_task("t-done", TaskStatus::Done);
    done.finished_at = Some(BASE_MS + 5);
    store.insert_task(&done, &TaskContext::default()).unwrap();
    let mut step = sample_step("t-done-s1", "t-done", StepStatus::Completed);
    step.result_summary = Some("做完了".into());
    store.insert_step(&step).unwrap();
    let cancelled = sample_task("t-cancel", TaskStatus::Cancelled);
    store
        .insert_task(&cancelled, &TaskContext::default())
        .unwrap();
    store
        .add_event(&NewEvent::new(
            "t-done",
            None,
            "task_created",
            "任务已创建".into(),
            None,
            BASE_MS,
        ))
        .unwrap()
        .expect("写进去了");
    // 退回 v2 的样子：去掉 v3 加的批次表与步骤的批次号、v4 加的任务「自动执行」、v8 加的「方案确认过没有」、
    // v9 加的会话标记表与任务「已归档」，版本号改回 2。
    {
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "ALTER TABLE steps DROP COLUMN batch_no;
             DROP TABLE batches;
             ALTER TABLE tasks DROP COLUMN plan_confirmed;
             DROP TABLE session_marks;
             ALTER TABLE tasks DROP COLUMN archived;
             ALTER TABLE tasks DROP COLUMN auto_run;
             ALTER TABLE tasks DROP COLUMN executor_model;
             ALTER TABLE tasks DROP COLUMN executor_provider;
             ALTER TABLE tasks DROP COLUMN executor_mode;
             DROP TABLE plan_revisions;
             DROP TABLE step_stops;
             ALTER TABLE tasks DROP COLUMN plan_revision;
             ALTER TABLE tasks DROP COLUMN lead_seen_at;
             ALTER TABLE steps DROP COLUMN provider;
             ALTER TABLE steps DROP COLUMN model;
             ALTER TABLE tasks DROP COLUMN worktree_mode;
             ALTER TABLE tasks DROP COLUMN integration_branch;
             ALTER TABLE steps DROP COLUMN worktree_path;
             ALTER TABLE steps DROP COLUMN worktree_branch;
             ALTER TABLE steps DROP COLUMN base_commit;
             ALTER TABLE steps DROP COLUMN worktree_group;
             ALTER TABLE steps DROP COLUMN lease_owner;
             ALTER TABLE steps DROP COLUMN session_from;
             DROP TABLE live_instances;
             DROP TABLE IF EXISTS task_groups;

             DROP TABLE IF EXISTS interactions;
             ALTER TABLE tasks DROP COLUMN group_id;
             ALTER TABLE steps DROP COLUMN role_tag;
             DROP TABLE IF EXISTS agent_task_records;
             DROP TABLE IF EXISTS agent_tags;
             PRAGMA user_version = 2;",
        )
        .unwrap();
    }
    assert_eq!(SCHEMA_VERSION, 15, "当前程序支持的是 v15");

    let store = Store::open(&path).unwrap();
    let conn = Connection::open(&path).unwrap();
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, SCHEMA_VERSION);
    assert_eq!(store.list_tasks().unwrap().len(), 2, "任务都在");
    let back = store.get_step("t-done-s1").unwrap();
    assert_eq!(back.result_summary.as_deref(), Some("做完了"));
    assert_eq!(back.batch_no, 1, "存量步骤归第 1 批");
    assert_eq!(back, step, "存量步骤其余字段原样");
    assert_eq!(
        store.list_events("t-done", None).unwrap().len(),
        1,
        "时间线还在"
    );
    let first = store.list_batches("t-done").unwrap();
    assert_eq!(first.len(), 1);
    assert_eq!(
        first[0],
        Batch {
            task_id: "t-done".into(),
            no: 1,
            instruction: None,
            status: TaskStatus::Done,
            created_at: done.created_at,
        },
        "存量任务回填成第 1 批：没有单独的要求，状态取任务此刻的状态"
    );
    let cancelled_batches = store.list_batches("t-cancel").unwrap();
    assert_eq!(cancelled_batches[0].status, TaskStatus::Cancelled);
    drop(conn);
    // 再开一次无事发生。
    let again = Store::open(&path).unwrap();
    assert_eq!(again.list_batches("t-done").unwrap(), first);
    assert_eq!(
        again.get_step("t-done-s1").unwrap(),
        store.get_step("t-done-s1").unwrap()
    );
}

/// BU-2：建任务即有第 1 批，状态跟着任务走；步骤落在第 1 批。
#[tokio::test]
async fn creating_a_task_creates_its_first_batch() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    assert_eq!(statuses(&h, &task.id), vec![TaskStatus::Dispatching]);
    h.dispatch_plan(&task.id, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    assert_eq!(statuses(&h, &task.id), vec![TaskStatus::Active]);
    assert_eq!(h.steps(&task.id)[0].batch_no, 1);
    let task_id = task.id.clone();
    finish_running(&h, &task_id).await;
    assert_eq!(statuses(&h, &task.id), vec![TaskStatus::Done]);
}

// ── BU-3：校验 ──────────────────────────────────────────────────────────

/// BU-3：进行中的任务、没有方案的任务、不存在的任务、空要求——都报人话，档案不动。
#[tokio::test]
async fn adding_a_batch_validates_before_touching_anything() {
    let h = Harness::new();
    let (task, _, _key) = h.start_single(Tier::FullAuto).await;
    let before = h.steps(&task.id);
    let err = h.svc.add_batch(&task.id, "再来一批").await.unwrap_err();
    assert!(err.starts_with(ERR_TASK_NOT_SETTLED), "{err}");
    assert!(err.contains("等这一批结束后"), "{err}");
    assert_eq!(h.task(&task.id).status, TaskStatus::Active);
    assert_eq!(h.steps(&task.id), before, "档案没有被动过");
    assert_eq!(batches(&h, &task.id).len(), 1);

    // 空要求。
    let err = h.svc.add_batch(&task.id, "   ").await.unwrap_err();
    assert!(err.contains("写一句"), "{err}");

    // 不存在的任务。
    let err = h
        .svc
        .add_batch("no-such-task", "再来一批")
        .await
        .unwrap_err();
    assert!(err.contains("没有找到这个任务"), "{err}");

    // 需要你处理、但还没有方案的任务（出方案失败的那种）：先让它出方案。
    let bare = sample_task("bare", TaskStatus::Attention);
    h.store.insert_task(&bare, &context_of()).unwrap();
    let err = h.store.begin_batch("bare", "再来一批", now()).unwrap_err();
    assert!(err.contains("还没有方案"), "{err}");
    assert_eq!(batches(&h, "bare").len(), 1, "没有建出新批次");
}

// ── BU-4 ~ BU-7：做完一批再安排一批，上下文接着走 ───────────────────────

/// BU-4：已完成的任务安排第 2 批——任务转分派中、新批次带着要求、第 1 批冻结在已完成；
/// 分派者收到的提示词带着前面每一步的标题、状态、产出；记一轮「安排批次」；同一个会话。
#[tokio::test]
async fn adding_a_batch_to_a_done_task_briefs_the_dispatcher_with_everything_before() {
    let h = Harness::new();
    let task = done_task(&h).await;
    let first_steps = h.steps(&task.id);
    let title_before = h.task(&task.id).title.clone();
    assert_eq!(
        title_before, "登录功能",
        "建任务时标题取方案里的标题（既有行为）"
    );
    let adding = spawn_add_batch(&h, &task.id, "把上一批的两个文件合并成 all.txt");
    h.await_dispatcher(3).await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Dispatching);
    let batches = batches(&h, &task.id);
    assert_eq!(batches.len(), 2);
    assert_eq!(batches[0].status, TaskStatus::Done, "第 1 批冻结在已完成");
    assert_eq!(batches[1].no, 2);
    assert_eq!(
        batches[1].instruction.as_deref(),
        Some("把上一批的两个文件合并成 all.txt")
    );
    assert_eq!(batches[1].status, TaskStatus::Dispatching);
    assert!(h.has_kind("batch_requested"));
    assert!(h.has_event("已要求安排第 2 批：把上一批的两个文件合并成 all.txt"));

    let prompt = h.dispatcher_prompts()[2].clone();
    assert!(prompt.contains("【前面的批次】"));
    assert!(prompt.contains("第 1 批"));
    assert!(prompt.contains("干活"), "前面每一步的标题");
    assert!(prompt.contains("已完成"), "前面每一步的状态");
    assert!(
        prompt.contains("创建了 a.txt 与 b.txt"),
        "前面每一步的产出摘要：{prompt}"
    );
    assert!(prompt.contains("【用户对这一批的要求】"));
    assert!(prompt.contains("把上一批的两个文件合并成 all.txt"));
    assert!(prompt.contains("不要重复前面已经完成的步骤"));
    assert_eq!(
        h.dispatcher_send(2).session_id,
        h.dispatcher_send(3).session_id,
        "安排批次接着同一个分派者会话"
    );
    assert_eq!(h.steps(&task.id), first_steps, "方案还没到，第 1 批原样");

    // BU-5：方案落地——新步骤落进第 2 批，序号接着排，id 带批次前缀，第 1 批一个字段都没变。
    h.dispatcher_reply(
        3,
        &plan(&[
            ("s1", "合并文件", PROJECT_A, &[]),
            ("s2", "检查结果", PROJECT_A, &["s1"]),
        ]),
    )
    .await;
    adding.await.unwrap().unwrap();
    let after = h.steps(&task.id);
    assert_eq!(after.len(), 3);
    assert_eq!(after[0], first_steps[0], "第 1 批的步骤原样");
    let (merged, check) = (after[1].clone(), after[2].clone());
    assert_eq!((merged.batch_no, check.batch_no), (2, 2));
    assert_eq!(
        (merged.position, check.position),
        (2, 3),
        "序号接着第 1 批往下排"
    );
    assert_eq!(
        merged.id,
        format!("{}-b2-s1", task.id),
        "第 2 批的 id 带批次前缀"
    );
    assert_ne!(merged.id, first_steps[0].id);
    assert_eq!(merged.status, StepStatus::Queued);
    assert_eq!(h.task(&task.id).title, title_before, "任务标题不变");
    assert!(h
        .task(&task.id)
        .plan_summary
        .as_deref()
        .unwrap()
        .contains("合并文件"));
    assert_eq!(
        h.task(&task.id).status,
        TaskStatus::Confirming,
        "新批次一律停「方案待确认」（v0.10.3 集中测试 P-3 修复；auto_run 只管第一次出方案）"
    );
    assert_eq!(
        statuses(&h, &task.id),
        vec![TaskStatus::Done, TaskStatus::Confirming]
    );
    assert!(h.has_event("第 2 批方案已出，共 2 步，确认后才会开始执行"));
    let turns = h.svc.dispatcher_transcript(&task.id).unwrap();
    assert_eq!(
        turns.iter().map(|t| t.kind.as_str()).collect::<Vec<_>>(),
        vec!["dispatch", "review", "batch"]
    );

    // BU-6 / BU-7：人确认后跑起来，执行者拿得到前情。
    h.svc.start_task(&task.id).await.unwrap();
    h.tick().await;
    let _key = h.step_key(&merged).await;
    let message = h.executor_message("合并文件");
    assert!(
        message.contains("【前情】"),
        "第 2 批的执行者带前情：{message}"
    );
    assert!(message.contains("第 1 批"));
    assert!(message.contains("干活"), "前面步骤的标题");
    assert!(message.contains("已完成"));
    assert!(
        message.contains("创建了 a.txt 与 b.txt"),
        "前面步骤的产出摘要"
    );
    let first_message = h.executor_sends()[0].message.clone();
    assert!(!first_message.contains("前情"), "第 1 批的执行者不带前情");
    finish_running(&h, &task.id).await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Done);
    assert_eq!(
        statuses(&h, &task.id),
        vec![TaskStatus::Done, TaskStatus::Done]
    );
    assert_eq!(h.task(&task.id).finished_at, Some(h.clock.now()));
    assert_eq!(
        h.steps(&task.id)[0],
        first_steps[0],
        "第 1 批自始至终没被碰"
    );
}

/// BU-5 的另一半：第 2 批过确认门。v0.10.2 需求15（02 第 4 节的规则表）起看审批档：人工审核的任务
/// 第 2 批照旧先停在「方案待确认」，点了开始执行才跑（全托管 / 智能审核的不再回，另有用例钉着）。
#[tokio::test]
async fn a_new_batch_passes_through_the_confirmation_gate_like_the_first() {
    let h = Harness::new();
    let task = h.create_gated(Tier::ManualReview).await;
    h.dispatch_plan(&task.id, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Confirming);
    h.svc.start_task(&task.id).await.unwrap();
    finish_running(&h, &task.id).await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Done);

    let adding = spawn_add_batch(&h, &task.id, "合并文件");
    h.await_dispatcher(3).await;
    h.dispatcher_reply(3, &plan(&[("s1", "合并文件", PROJECT_A, &[])]))
        .await;
    adding.await.unwrap().unwrap();
    assert_eq!(h.task(&task.id).status, TaskStatus::Confirming);
    assert!(h.has_event("第 2 批方案已出，共 1 步，确认后才会开始执行"));
    assert_eq!(
        h.steps(&task.id)[1].status,
        StepStatus::Queued,
        "确认之前不跑"
    );
    let started = h.svc.start_task(&task.id).await.unwrap();
    assert_eq!(started.status, TaskStatus::Active);
    assert!(h.has_event("已确认第 2 批方案，开始执行（1 步待开始）"));
    finish_running(&h, &task.id).await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Done);
}

// ── BU-8 / BU-15：历史里的失败不拖住任务 ─────────────────────────────────

/// 第 1 批：一步失败、一步排队等它 → 任务「需要你处理」。
async fn attention_task(h: &Harness, id: &str) -> Task {
    let mut task = sample_task(id, TaskStatus::Active);
    task.title = "登录功能".into();
    // 这些用例后面会安排下一批并等它自动做完：任务要勾着「自动执行」。
    task.auto_run = true;
    h.store.insert_task(&task, &context_of()).unwrap();
    let mut failed = sample_step(&format!("{id}-s1"), id, StepStatus::Failed);
    failed.title = "写接口".into();
    failed.attention = Attention::Failed;
    failed.error = Some("测试没过".into());
    let mut waiting = sample_step(&format!("{id}-s2"), id, StepStatus::Queued);
    waiting.title = "接登录页".into();
    waiting.position = 2;
    waiting.depends_on = vec![failed.id.clone()];
    waiting.attention = Attention::Blocked;
    let mut independent = sample_step(&format!("{id}-s3"), id, StepStatus::Queued);
    independent.title = "写文档".into();
    independent.position = 3;
    for step in [&failed, &waiting, &independent] {
        h.store.insert_step(step).unwrap();
    }
    let landed = h.task(id);
    assert_eq!(landed.status, TaskStatus::Attention);
    landed
}

/// BU-8 / BU-15：需要你处理的任务安排下一批——排队等待的转已取消、失败的保持失败；
/// 第 2 批做完后任务是「已完成」；列表的计数只看最新批次。
#[tokio::test]
async fn failures_in_earlier_batches_do_not_hold_the_task_after_a_new_batch() {
    let h = Harness::new();
    let task = attention_task(&h, "t-attn").await;
    let adding = spawn_add_batch(&h, &task.id, "换个思路把登录做完");
    h.await_dispatcher(1).await;
    let sealed = h.steps(&task.id);
    assert_eq!(
        sealed[1].status,
        StepStatus::Cancelled,
        "排队等待的不再执行"
    );
    assert_eq!(sealed[1].attention, Attention::None);
    assert_eq!(
        sealed[2].status,
        StepStatus::Cancelled,
        "还没开始的同样不再执行"
    );
    assert_eq!(sealed[0].status, StepStatus::Failed, "失败的原样保留");
    assert_eq!(sealed[0].attention, Attention::Failed);
    assert!(h.has_kind("batch_sealed"));
    assert!(h.has_event("上一批里还没开始的 2 步不再执行"));
    assert!(h.has_event("步骤 2「接登录页」") && h.has_event("步骤 3「写文档」"));
    let prompt = h.dispatcher_prompts()[0].clone();
    assert!(prompt.contains("写接口") && prompt.contains("失败") && prompt.contains("测试没过"));
    assert!(
        prompt.contains("接登录页") && prompt.contains("已取消"),
        "没执行的在提示词里标成已取消"
    );
    assert_eq!(h.task(&task.id).status, TaskStatus::Dispatching);
    assert_eq!(
        statuses(&h, &task.id),
        vec![TaskStatus::Attention, TaskStatus::Dispatching]
    );

    h.dispatcher_reply(1, &plan(&[("s1", "重写登录", PROJECT_A, &[])]))
        .await;
    adding.await.unwrap().unwrap();
    let new_step = h.steps(&task.id)[3].clone();
    assert_eq!((new_step.batch_no, new_step.position), (2, 4));
    assert_eq!(new_step.id, format!("{}-b2-s1", task.id));
    assert_eq!(
        h.task(&task.id).status,
        TaskStatus::Confirming,
        "新批次停待确认（P-3）：人确认后才接着跑"
    );
    h.svc.start_task(&task.id).await.unwrap();
    finish_running(&h, &task.id).await;
    let landed = h.task(&task.id);
    assert_eq!(
        landed.status,
        TaskStatus::Done,
        "第 1 批的失败不再把任务按在需要你处理"
    );
    assert_eq!(
        statuses(&h, &task.id),
        vec![TaskStatus::Attention, TaskStatus::Done]
    );
    assert_eq!(h.svc.attention_count().unwrap(), 0);

    // BU-15：计数。
    let item = h
        .svc
        .task_list_items()
        .unwrap()
        .into_iter()
        .find(|i| i.task.id == task.id)
        .unwrap();
    assert_eq!(
        item.counters.attention_steps, 0,
        "第 1 批的失败不计入需要处理"
    );
    assert_eq!(item.batch_count, 2);
    assert_eq!(item.counters.total_steps, 4, "总数按全部步骤");
    assert_eq!(item.counters.completed_steps, 1);
    assert_eq!(h.svc.attention_tasks().unwrap().len(), 0);

    // BU-16：详情里的批次。
    let detail = h.svc.get_task(&task.id).unwrap();
    assert_eq!(detail.batches.len(), 2);
    assert_eq!(detail.batches[0].no, 1);
    assert_eq!(detail.batches[0].instruction, None);
    assert_eq!(
        detail.batches[0].status,
        TaskStatus::Attention,
        "历史批次冻结"
    );
    assert_eq!(detail.batches[1].no, 2);
    assert_eq!(
        detail.batches[1].instruction.as_deref(),
        Some("换个思路把登录做完")
    );
    assert_eq!(
        detail.batches[1].status,
        TaskStatus::Done,
        "最新批次 = 任务状态"
    );
    assert_eq!(
        detail
            .steps
            .iter()
            .map(|s| (s.position, s.batch_no))
            .collect::<Vec<_>>(),
        vec![(1, 1), (2, 1), (3, 1), (4, 2)]
    );
}

// ── BU-9：已取消的任务接着做 ────────────────────────────────────────────

#[tokio::test]
async fn a_cancelled_task_can_be_continued_with_a_new_batch() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "写接口", PROJECT_A, &[]),
            ("s2", "写测试", PROJECT_A, &["s1"]),
        ]),
    )
    .await;
    h.tick().await;
    let s1 = h.step(&task.id, "写接口");
    let k1 = h.step_key(&s1).await;
    let n = finish_turn(&h, &k1, "接口写好了\nSTEP_RESULT: done").await;
    h.dispatcher_reply(n, DONE).await;
    h.tick().await;
    assert_eq!(h.step(&task.id, "写测试").status, StepStatus::Running);
    h.svc.cancel_task(&task.id).await.unwrap();
    assert_eq!(h.task(&task.id).status, TaskStatus::Cancelled);
    assert_eq!(statuses(&h, &task.id), vec![TaskStatus::Cancelled]);
    let done_before = h.step(&task.id, "写接口");

    let adding = spawn_add_batch(&h, &task.id, "写一份使用说明");
    h.await_dispatcher(3).await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Dispatching);
    assert_eq!(h.task(&task.id).finished_at, None, "重新出发：完成时刻清掉");
    h.dispatcher_reply(3, &plan(&[("s1", "写使用说明", PROJECT_B, &[])]))
        .await;
    adding.await.unwrap().unwrap();
    assert_eq!(
        statuses(&h, &task.id),
        vec![TaskStatus::Cancelled, TaskStatus::Confirming],
        "新批次停待确认（P-3）"
    );
    h.svc.start_task(&task.id).await.unwrap();
    finish_running(&h, &task.id).await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Done);
    assert_eq!(
        statuses(&h, &task.id),
        vec![TaskStatus::Cancelled, TaskStatus::Done],
        "第 1 批保持已取消"
    );
    assert_eq!(
        h.step(&task.id, "写接口"),
        done_before,
        "已完成步骤的产出还在"
    );
    assert_eq!(h.step(&task.id, "写测试").status, StepStatus::Cancelled);
    let message = h.executor_message("写使用说明");
    assert!(
        message.contains("写测试") && message.contains("已取消"),
        "被取消的步骤也进前情：{message}"
    );
}

// ── BU-10 / BU-11 / BU-13：走不通的路 ───────────────────────────────────

/// BU-10：分派者连续三次给不出方案——第 2 批撤掉，任务回到已完成，批次号收回来。
#[tokio::test]
async fn giving_up_on_a_new_batch_withdraws_it_and_restores_the_task() {
    let h = Harness::new();
    let task = done_task(&h).await;
    let adding = spawn_add_batch(&h, &task.id, "合并文件");
    h.await_dispatcher(3).await;
    h.dispatcher_reply(3, "不是 JSON").await;
    h.dispatcher_reply(4, "{\"steps\": []}").await;
    h.dispatcher_reply(5, "还是不行").await;
    let err = adding.await.unwrap().unwrap_err();
    assert!(err.contains("输出里没有 JSON 对象"), "{err}");
    assert_eq!(batches(&h, &task.id).len(), 1, "空批次撤掉");
    let landed = h.task(&task.id);
    assert_eq!(landed.status, TaskStatus::Done);
    assert_eq!(landed.finished_at, Some(h.clock.now()));
    assert!(h.has_event("没能安排第 2 批"));
    assert_eq!(h.steps(&task.id).len(), 1);

    // 再安排一次：批次号还是 2。
    let again = spawn_add_batch(&h, &task.id, "合并文件");
    h.await_dispatcher(6).await;
    h.dispatcher_reply(6, &plan(&[("s1", "合并文件", PROJECT_A, &[])]))
        .await;
    again.await.unwrap().unwrap();
    assert_eq!(
        statuses(&h, &task.id),
        vec![TaskStatus::Done, TaskStatus::Confirming],
        "新批次停待确认（P-3）：批次号收回后重排仍是第 2 批"
    );
    assert_eq!(h.steps(&task.id)[1].batch_no, 2);
}

/// BU-11：安排过程中取消任务——任务已取消、空批次撤掉、第 1 批仍是已完成、迟到的方案不落地。
#[tokio::test]
async fn cancelling_while_a_batch_is_being_arranged_keeps_the_earlier_batch_untouched() {
    let h = Harness::new();
    let task = done_task(&h).await;
    let adding = spawn_add_batch(&h, &task.id, "合并文件");
    let dispatcher_key = h.dispatcher_key(3).await;
    assert_eq!(batches(&h, &task.id).len(), 2);
    h.svc.cancel_task(&task.id).await.unwrap();
    assert!(
        !h.svc.is_tracked(&dispatcher_key),
        "取消后分派者会话不再归指挥台管"
    );
    assert_eq!(h.task(&task.id).status, TaskStatus::Cancelled);
    assert_eq!(
        statuses(&h, &task.id),
        vec![TaskStatus::Done],
        "第 1 批仍是已完成，空批次撤掉"
    );
    let emitted_at_cancel = h.texts().len();
    h.push(
        &dispatcher_key,
        vec![
            text_event(&plan(&[("s1", "合并文件", PROJECT_A, &[])])),
            complete_event(),
        ],
    );
    assert!(adding.await.unwrap().is_err(), "迟到的方案被挡下");
    assert_eq!(h.steps(&task.id).len(), 1, "没有第 2 批的步骤");
    assert_eq!(batches(&h, &task.id).len(), 1);
    assert_eq!(
        h.texts().len(),
        emitted_at_cancel,
        "取消之后不再有新的时间线"
    );
}

/// BU-13：安排过程中应用重启——撤掉空批次，任务回到已完成。
#[tokio::test]
async fn restarting_while_a_batch_is_being_arranged_withdraws_it() {
    let h = Harness::new();
    let task = done_task(&h).await;
    let _adding = spawn_add_batch(&h, &task.id, "合并文件");
    h.await_dispatcher(3).await;
    let reopened = h.reopen();
    reopened.svc.recover().await.unwrap();
    let landed = reopened.task(&task.id);
    assert_eq!(landed.status, TaskStatus::Done);
    assert_eq!(
        statuses(&reopened, &task.id),
        vec![TaskStatus::Done],
        "空批次撤掉、第 1 批不变"
    );
    assert_eq!(landed.finished_at, Some(reopened.clock.now()));
    let kinds = reopened
        .store
        .list_events(&task.id, None)
        .unwrap()
        .into_iter()
        .map(|e| e.kind)
        .collect::<Vec<_>>();
    assert_eq!(kinds.last().unwrap(), "dispatch_gave_up");
    assert!(reopened
        .store
        .list_events(&task.id, None)
        .unwrap()
        .last()
        .unwrap()
        .text
        .contains("应用重启时第 2 批没有安排完成"));
}

// ── BU-12：删除 ─────────────────────────────────────────────────────────

#[tokio::test]
async fn deleting_a_task_deletes_its_batches() {
    let h = Harness::new();
    let task = attention_task(&h, "t-del").await;
    let mut done = h.store.get_task(&task.id).unwrap();
    done.status = TaskStatus::Done;
    h.store
        .transition_task(&done, &[TaskStatus::Attention], None)
        .unwrap();
    let mut second = Batch {
        task_id: task.id.clone(),
        no: 2,
        instruction: Some("再来".into()),
        status: TaskStatus::Done,
        created_at: now(),
    };
    let conn = Connection::open(h.store.db_path()).unwrap();
    insert_batch_row(&conn, &second).unwrap();
    second.no = 3;
    insert_batch_row(&conn, &second).unwrap();
    assert_eq!(batches(&h, &task.id).len(), 3);
    h.svc.delete_task(&task.id).unwrap();
    let n: i64 = Connection::open(h.store.db_path())
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM batches WHERE task_id = ?1",
            [&task.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(n, 0);
}

// ── BU-14：重新分派只动最新批次 ─────────────────────────────────────────

#[tokio::test]
async fn replanning_only_touches_the_latest_batch() {
    let h = Harness::new();
    let task = done_task(&h).await;
    let adding = spawn_add_batch(&h, &task.id, "合并文件并检查");
    h.await_dispatcher(3).await;
    h.dispatcher_reply(
        3,
        &plan(&[
            ("s1", "合并文件", PROJECT_A, &[]),
            ("s2", "检查结果", PROJECT_A, &["s1"]),
        ]),
    )
    .await;
    adding.await.unwrap().unwrap();
    // 新批次停待确认（P-3）：人确认后继续——调整方案（replan）的口径不变（D1：落地就接着跑）。
    h.svc.start_task(&task.id).await.unwrap();
    let before = h.steps(&task.id);
    let first = before[0].clone();

    let replan = spawn_replan(&h, &task.id, "检查不用了，改成写文档");
    h.await_dispatcher(4).await;
    let prompt = h.dispatcher_prompts()[3].clone();
    let current = prompt.split("【当前方案】").nth(1).unwrap().to_string();
    assert!(
        current.contains("合并文件") && current.contains("检查结果"),
        "当前方案 = 第 2 批：{current}"
    );
    assert!(
        !current.contains("干活"),
        "第 1 批的步骤不在当前方案里：{current}"
    );
    h.dispatcher_reply(
        4,
        &plan(&[
            ("s1", "合并文件", PROJECT_A, &[]),
            ("s3", "写文档", PROJECT_A, &["s1"]),
        ]),
    )
    .await;
    let after_task = replan.await.unwrap().unwrap();
    assert_eq!(after_task.status, TaskStatus::Active);

    let after = h.steps(&task.id);
    assert_eq!(after.len(), 3, "检查被删、写文档新增");
    assert_eq!(after[0], first, "第 1 批的步骤一个字段都没变");
    let doc = after.iter().find(|s| s.title == "写文档").unwrap();
    // 没改的步骤行不动（v0.10.2 需求15：按内容比，合并文件原样保留、编号不变）；被删的
    // 「检查结果」空出一位，新增的（写文档）补上，全表连续 1 … N。
    assert_eq!((doc.batch_no, doc.position), (2, 3), "编号连续");
    assert_eq!(doc.id, format!("{}-b2-s3", task.id));
    assert!(!h.has_event("新方案不再包含这些步骤"), "没有步骤被标跳过");
}

// ── BU-17：上一批的步骤重试 ─────────────────────────────────────────────

#[tokio::test]
async fn retrying_a_step_of_an_earlier_batch_keeps_the_task_status_consistent() {
    let h = Harness::new();
    let task = attention_task(&h, "t-retry").await;
    let adding = spawn_add_batch(&h, &task.id, "重写登录");
    h.await_dispatcher(1).await;
    h.dispatcher_reply(1, &plan(&[("s1", "重写登录", PROJECT_A, &[])]))
        .await;
    adding.await.unwrap().unwrap();
    assert_eq!(
        h.task(&task.id).status,
        TaskStatus::Confirming,
        "新批次停待确认（P-3）"
    );
    h.svc.start_task(&task.id).await.unwrap();
    finish_running(&h, &task.id).await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Done);

    // 第 1 批里失败的那一步重试：任务进行中；做完回到已完成；它仍在第 1 批。
    let failed = h.steps(&task.id)[0].clone();
    let retried = h.svc.retry_step(&failed.id).await.unwrap();
    assert_eq!(retried.status, StepStatus::Running);
    assert_eq!(retried.batch_no, 1);
    assert_eq!(
        h.task(&task.id).status,
        TaskStatus::Active,
        "上一批的步骤在跑，任务是进行中"
    );
    assert_eq!(
        statuses(&h, &task.id),
        vec![TaskStatus::Active, TaskStatus::Done]
    );
    finish_running(&h, &task.id).await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Done);
    assert_eq!(
        statuses(&h, &task.id),
        vec![TaskStatus::Done, TaskStatus::Done],
        "第 1 批里的步骤补齐后它也成了已完成"
    );
    assert_eq!(h.steps(&task.id)[0].batch_no, 1);
    assert_eq!(h.steps(&task.id)[0].status, StepStatus::Completed);
}

// ── BU-20：需要处理且还有步骤在跑时安排下一批 ────────────────────────────

#[tokio::test]
async fn adding_a_batch_seals_a_step_that_is_waiting_for_the_user() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::ManualReview).await;
    h.push(&key, vec![approval_event("rk-1")]);
    // 人工审核：执行者的请求先请分派者转述给用户（第 2 次调用），转述完才轮到用户答复。
    h.tick_now().await;
    h.await_dispatcher(2).await;
    h.dispatcher_reply(
        2,
        r#"{"summary": "执行者要运行测试", "suggestion": "approve", "reason": "在任务范围内"}"#,
    )
    .await;
    h.settle().await;
    assert_eq!(
        h.task(&task.id).status,
        TaskStatus::Attention,
        "等用户答复时任务是需要你处理"
    );
    assert_eq!(
        h.step(&task.id, "干活").status,
        StepStatus::Running,
        "步骤还在执行（等答复）"
    );
    let request = h.request(0);
    assert_eq!(request.state, "escalated");

    assert_eq!(h.dispatcher_calls(), 2, "拆步一次、转述一次");
    let adding = spawn_add_batch(&h, &task.id, "换个做法");
    // 落库之后事件才发出来：等事件，再读档案。
    h.wait_event("不再执行").await;
    let sealed = h.step(&task.id, "干活");
    assert_eq!(sealed.status, StepStatus::Cancelled);
    assert_eq!(sealed.attention, Attention::None);
    assert!(h.has_event("上一批里没结束的 1 步已停下、不再执行"));
    assert!(h.launcher.aborts().contains(&key), "还在执行的那一步被中止");
    let after = h.store.get_request(&request.id).unwrap();
    assert_eq!(after.state, "failed", "未完结的请求作废");
    assert_eq!(h.task(&task.id).status, TaskStatus::Dispatching);
    h.await_dispatcher(3).await;
    h.dispatcher_reply(3, &plan(&[("s1", "换个做法", PROJECT_A, &[])]))
        .await;
    adding.await.unwrap().unwrap();
    assert_eq!(
        h.store.get_request(&request.id).unwrap().state,
        "failed",
        "作废的请求不会被转述那一轮复活"
    );
    // v0.10.2 需求15（02 第 4 节的规则表）：人工审核的任务新一批照旧回「方案待确认」，
    // 人点了「开始执行」新一批才开始。
    assert_eq!(h.task(&task.id).status, TaskStatus::Confirming);
    assert_eq!(
        h.steps(&task.id)[1].status,
        StepStatus::Queued,
        "确认之前不跑"
    );
    h.svc.start_task(&task.id).await.unwrap();
    finish_running(&h, &task.id).await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Done);
}

// ── BU-18 / BU-19：提示词 ───────────────────────────────────────────────

fn record<'a>(no: u32, instruction: Option<&'a str>, steps: &'a [Step]) -> BatchRecord<'a> {
    BatchRecord {
        no,
        instruction,
        steps,
    }
}

/// BU-18：批次提示词的内容。
#[test]
fn batch_prompt_carries_the_goal_the_request_and_every_earlier_batch() {
    let mut completed = sample_step("t-s1", "t", StepStatus::Completed);
    completed.title = "写接口".into();
    completed.result_summary = Some("POST /api/login 已加测试".into());
    let mut failed = sample_step("t-s2", "t", StepStatus::Failed);
    failed.title = "写文档".into();
    failed.position = 2;
    failed.error = Some("测试没过".into());
    let mut cancelled = sample_step("t-s3", "t", StepStatus::Cancelled);
    cancelled.title = "部署".into();
    cancelled.position = 3;
    let first = vec![completed, failed, cancelled];
    let mut second_step = sample_step("t-b2-s1", "t", StepStatus::Completed);
    second_step.title = "修测试".into();
    second_step.batch_no = 2;
    second_step.position = 4;
    second_step.result_summary = Some("测试通过".into());
    let second = vec![second_step];
    let history = [
        record(1, None, &first),
        record(2, Some("修好测试"), &second),
    ];
    let projects = vec![KnownProject {
        path: PROJECT_A.into(),
        name: "alpha".into(),
    }];
    // 分步指定的任务：可选的执行智能体列给分派者（统一执行者的不列，v0.10.1 需求4 T1）。
    let agents = [EXECUTOR.to_string(), "other-agent".to_string()];
    let prompt = crate::command_center::prompts::dispatcher_exam(
        crate::command_center::prompts::ExamKind::Batch,
        &crate::command_center::prompts::ExamArgs {
            task_id: "t",
            goal: "给 alpha 项目补上登录功能",
            acceptance: Some("登录接口有测试"),
            instruction: "把登录页也做成深色模式",
            current: &[],
            history: &history,
            projects: &projects,
            projects_locked: false,
            projects_omitted: 0,
            default_executor: EXECUTOR,
            recommendations: "",
            known_agents: &agents,
            corrective: None,
            since_seen: "",
            worktree: false,
            integration_branch: "",
        },
    );
    for needle in [
        "【任务目标】",
        "给 alpha 项目补上登录功能",
        "登录接口有测试",
        "【用户对这一批的要求】",
        "把登录页也做成深色模式",
        "【前面的批次】",
        "第 1 批（没有单独的要求，按任务目标安排）",
        "第 2 批（要求：修好测试）",
        "步骤 1「写接口」",
        "已完成",
        "产出：POST /api/login 已加测试",
        "步骤 2「写文档」",
        "失败",
        "原因：测试没过",
        "步骤 3「部署」",
        "已取消",
        "步骤 4「修测试」",
        "产出：测试通过",
        "【可用项目】",
        "【执行智能体】",
        "other-agent",
        "只输出一个 JSON 对象",
    ] {
        assert!(
            prompt.contains(needle),
            "批次提示词缺「{needle}」：\n{prompt}"
        );
    }
    let alone = [EXECUTOR.to_string()];
    let corrected = crate::command_center::prompts::dispatcher_exam(
        crate::command_center::prompts::ExamKind::Batch,
        &crate::command_center::prompts::ExamArgs {
            task_id: "t",
            goal: "目标",
            acceptance: None,
            instruction: "要求",
            current: &[],
            history: &history,
            projects: &projects,
            projects_locked: false,
            projects_omitted: 0,
            default_executor: EXECUTOR,
            recommendations: "",
            known_agents: &alone,
            corrective: Some("步骤「s9」的项目不在可用项目清单里"),
            since_seen: "",
            worktree: false,
            integration_branch: "",
        },
    );
    assert!(corrected.contains("上一次的输出有问题：步骤「s9」的项目不在可用项目清单里"));
}

/// BU-19：前情摘要的上限——每步 ≤200 字，总量有上限，超了从最早的省起并注明；没有前面的批次就不带。
#[test]
fn prior_context_is_bounded_and_drops_the_oldest_first() {
    assert_eq!(prior_context(&[]), "", "没有前面的批次：不带前情");

    let long = "很长".repeat(300);
    let mut a = sample_step("t-s1", "t", StepStatus::Completed);
    a.title = "甲".into();
    a.result_summary = Some(long.clone());
    let one = vec![a];
    let text = prior_context(&[record(1, None, &one)]);
    assert!(text.contains("【前情】") && text.contains("步骤 1「甲」") && text.contains("已完成"));
    let kept: String = text
        .split("产出：")
        .nth(1)
        .unwrap()
        .lines()
        .next()
        .unwrap()
        .to_string();
    assert!(
        kept.chars().count() <= 201,
        "每步摘要 ≤200 字（加省略号）：{}",
        kept.chars().count()
    );
    assert!(kept.ends_with('…'));

    // 很多批、每批都很长：总量有上限，最早的被省掉并注明。
    let steps_store: Vec<Vec<Step>> = (1..=20u32)
        .map(|no| {
            let mut s = sample_step(&format!("t-s{no}"), "t", StepStatus::Completed);
            s.title = format!("第{no}步");
            s.batch_no = no;
            s.position = no;
            s.result_summary = Some(long.clone());
            vec![s]
        })
        .collect();
    let refs: Vec<BatchRecord<'_>> = steps_store
        .iter()
        .enumerate()
        .map(|(i, steps)| record(i as u32 + 1, Some("要求"), steps))
        .collect();
    let text = prior_context(&refs);
    let head: String = text.chars().take(160).collect();
    assert!(text.contains("已省略"), "超了要注明：\n{head}");
    assert!(!text.contains("步骤 1「第1步」"), "最早的一批被省掉");
    assert!(text.contains("步骤 20「第20步」"), "最新的一批留着");
    assert!(!text.contains("步骤 2「第2步」"), "更早的也省掉了");
    assert!(
        text.chars().count() < 3600,
        "总量有上限：{}",
        text.chars().count()
    );
}

// ── 纯函数 ──────────────────────────────────────────────────────────────

#[test]
fn task_status_only_looks_at_the_latest_batch_and_live_steps() {
    let mut old_failed = sample_step("t-s1", "t", StepStatus::Failed);
    old_failed.attention = Attention::Failed;
    let mut new_done = sample_step("t-b2-s1", "t", StepStatus::Completed);
    new_done.batch_no = 2;
    assert_eq!(task_status_of(&[]), TaskStatus::Pending);
    assert_eq!(task_status_of(&[old_failed.clone()]), TaskStatus::Attention);
    assert_eq!(
        task_status_of(&[old_failed.clone(), new_done.clone()]),
        TaskStatus::Done,
        "历史里的失败不算"
    );
    let mut old_retrying = old_failed.clone();
    old_retrying.status = StepStatus::Running;
    old_retrying.attention = Attention::None;
    assert_eq!(
        task_status_of(&[old_retrying, new_done.clone()]),
        TaskStatus::Active,
        "上一批里重新执行的步骤在跑：进行中"
    );
    assert_eq!(
        batch_status_of(&[old_failed.clone()], TaskStatus::Attention),
        TaskStatus::Attention
    );
    old_failed.status = StepStatus::Completed;
    old_failed.attention = Attention::None;
    assert_eq!(
        batch_status_of(&[old_failed.clone()], TaskStatus::Attention),
        TaskStatus::Done,
        "补齐后历史批次也成了已完成"
    );
    let mut cancelled = sample_step("t-s9", "t", StepStatus::Cancelled);
    assert_eq!(
        batch_status_of(&[cancelled.clone()], TaskStatus::Cancelled),
        TaskStatus::Cancelled,
        "被取消的那一批保持已取消"
    );
    cancelled.status = StepStatus::Interrupted;
    assert_eq!(
        batch_status_of(&[cancelled], TaskStatus::Done),
        TaskStatus::Attention
    );
}

// ── v0.10.0 公司实测反馈轮第 1 条：方案确认门按任务记（`tasks.auto_run`）──────────

/// CU-H4：v3 的档案库原地升到 v4——任务表多出「自动执行」，旧任务都是「不自动」，原有数据一行不丢。
#[test]
fn schema_v3_upgrades_in_place_and_old_tasks_are_not_auto_run() {
    let (store, path, _dir) = temp_db();
    let mut done = sample_task("t-done", TaskStatus::Done);
    done.finished_at = Some(BASE_MS + 5);
    store.insert_task(&done, &TaskContext::default()).unwrap();
    let step = sample_step("t-done-s1", "t-done", StepStatus::Completed);
    store.insert_step(&step).unwrap();
    // 退回 v3 的样子：去掉 v4 加的「自动执行」（以及更晚的版本加的几列），版本号改回 3。
    {
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "ALTER TABLE tasks DROP COLUMN plan_confirmed;
             DROP TABLE session_marks;
             ALTER TABLE tasks DROP COLUMN archived;
             ALTER TABLE tasks DROP COLUMN auto_run;
             ALTER TABLE tasks DROP COLUMN executor_model;
             ALTER TABLE tasks DROP COLUMN executor_provider;
             ALTER TABLE tasks DROP COLUMN executor_mode;
             DROP TABLE plan_revisions;
             DROP TABLE step_stops;
             ALTER TABLE tasks DROP COLUMN plan_revision;
             ALTER TABLE tasks DROP COLUMN lead_seen_at;
             ALTER TABLE steps DROP COLUMN provider;
             ALTER TABLE steps DROP COLUMN model;
             ALTER TABLE tasks DROP COLUMN worktree_mode;
             ALTER TABLE tasks DROP COLUMN integration_branch;
             ALTER TABLE steps DROP COLUMN worktree_path;
             ALTER TABLE steps DROP COLUMN worktree_branch;
             ALTER TABLE steps DROP COLUMN base_commit;
             ALTER TABLE steps DROP COLUMN worktree_group;
             ALTER TABLE steps DROP COLUMN lease_owner;
             ALTER TABLE steps DROP COLUMN session_from;
             DROP TABLE live_instances;
             DROP TABLE IF EXISTS task_groups;

             DROP TABLE IF EXISTS interactions;
             ALTER TABLE tasks DROP COLUMN group_id;
             ALTER TABLE steps DROP COLUMN role_tag;
             DROP TABLE IF EXISTS agent_task_records;
             DROP TABLE IF EXISTS agent_tags;
             PRAGMA user_version = 3;",
        )
        .unwrap();
    }

    let store = Store::open(&path).unwrap();
    let conn = Connection::open(&path).unwrap();
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, SCHEMA_VERSION);
    let has_auto_run: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM pragma_table_info('tasks') WHERE name = 'auto_run'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(has_auto_run, 1, "任务表多出「自动执行」一列");
    let stored: i64 = conn
        .query_row("SELECT auto_run FROM tasks WHERE id = 't-done'", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(stored, 0, "旧任务都是「不自动」");
    assert_eq!(store.get_task("t-done").unwrap(), done, "原有数据一行不丢");
    assert_eq!(store.get_step("t-done-s1").unwrap(), step);
    // 再打开一次：幂等。
    let _again = Store::open(&path).unwrap();
}

/// CU-I1（公司实测反馈轮第三批）：v4 的库打开后任务表多出「定格的执行模型」两列，
/// 旧任务两列为空（照旧跟随全局激活模型），原有数据一行不丢。
#[test]
fn schema_v4_upgrades_in_place_and_old_tasks_have_no_frozen_executor_model() {
    let (store, path, _dir) = temp_db();
    let mut done = sample_task("t-done", TaskStatus::Done);
    done.finished_at = Some(BASE_MS + 5);
    store.insert_task(&done, &TaskContext::default()).unwrap();
    let step = sample_step("t-done-s1", "t-done", StepStatus::Completed);
    store.insert_step(&step).unwrap();
    // 退回 v4 的样子：去掉 v5 加的两列（以及更晚的版本加的几列），版本号改回 4。
    {
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "ALTER TABLE tasks DROP COLUMN plan_confirmed;
             DROP TABLE session_marks;
             ALTER TABLE tasks DROP COLUMN archived;
             ALTER TABLE tasks DROP COLUMN executor_model;
             ALTER TABLE tasks DROP COLUMN executor_provider;
             ALTER TABLE tasks DROP COLUMN executor_mode;
             DROP TABLE plan_revisions;
             DROP TABLE step_stops;
             ALTER TABLE tasks DROP COLUMN plan_revision;
             ALTER TABLE tasks DROP COLUMN lead_seen_at;
             ALTER TABLE steps DROP COLUMN provider;
             ALTER TABLE steps DROP COLUMN model;
             ALTER TABLE tasks DROP COLUMN worktree_mode;
             ALTER TABLE tasks DROP COLUMN integration_branch;
             ALTER TABLE steps DROP COLUMN worktree_path;
             ALTER TABLE steps DROP COLUMN worktree_branch;
             ALTER TABLE steps DROP COLUMN base_commit;
             ALTER TABLE steps DROP COLUMN worktree_group;
             ALTER TABLE steps DROP COLUMN lease_owner;
             ALTER TABLE steps DROP COLUMN session_from;
             DROP TABLE live_instances;
             DROP TABLE IF EXISTS task_groups;

             DROP TABLE IF EXISTS interactions;
             ALTER TABLE tasks DROP COLUMN group_id;
             ALTER TABLE steps DROP COLUMN role_tag;
             DROP TABLE IF EXISTS agent_task_records;
             DROP TABLE IF EXISTS agent_tags;
             PRAGMA user_version = 4;",
        )
        .unwrap();
    }

    let store = Store::open(&path).unwrap();
    let conn = Connection::open(&path).unwrap();
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, SCHEMA_VERSION);
    let cols: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM pragma_table_info('tasks') \
             WHERE name IN ('executor_provider', 'executor_model')",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(cols, 2, "任务表多出「定格的执行模型」两列");
    assert_eq!(
        store.get_task("t-done").unwrap(),
        done,
        "旧任务两列为空，原有数据一行不丢"
    );
    assert_eq!(store.get_step("t-done-s1").unwrap(), step);
    // 再打开一次：幂等。
    let _again = Store::open(&path).unwrap();
}

/// （v0.10.3 集中测试 P-3 修复）安排下一批出的新方案一律停「待确认」——勾了「自动执行」也
/// 不例外：「自动执行」开关管的是第一次出方案（`dispatch.rs`），安排下一批是之后每一次
/// 人对新一批的主动安排，口径是「安排下一批 → 出方案 → 停待确认 → 人确认再执行」
/// （2026-12-26 集中测试 SR-1 抓到：勾着自动执行的任务安排第 2 批后任务直接 active）。
#[tokio::test]
async fn a_new_batch_of_an_auto_run_task_stops_at_the_confirmation_gate() {
    let h = Harness::new();
    let task = done_task(&h).await; // `request()` 默认勾着「自动执行」
    let adding = spawn_add_batch(&h, &task.id, "合并文件");
    h.await_dispatcher(3).await;
    h.dispatcher_reply(3, &plan(&[("s1", "合并文件", PROJECT_A, &[])]))
        .await;
    adding.await.unwrap().unwrap();
    assert_eq!(
        h.task(&task.id).status,
        TaskStatus::Confirming,
        "新批次一律停「方案待确认」（auto_run 也不例外，P-3）"
    );
    assert!(!h.task(&task.id).plan_confirmed, "等确认：清掉确认标记");
    assert!(h.has_event("第 2 批方案已出，共 1 步，确认后才会开始执行"));
    assert_eq!(
        h.steps(&task.id)[1].status,
        StepStatus::Queued,
        "确认之前不跑"
    );
    let started = h.svc.start_task(&task.id).await.unwrap();
    assert_eq!(started.status, TaskStatus::Active);
    assert!(h.has_event("已确认第 2 批方案，开始执行（1 步待开始）"));
    finish_running(&h, &task.id).await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Done);
    assert_eq!(
        statuses(&h, &task.id),
        vec![TaskStatus::Done, TaskStatus::Done]
    );
}

/// v0.10.2 需求15（02 第 4 节的规则表，D1）：第一次出方案看「自动执行」开关；**之后**的调整看审批档。
/// 安排下一批不在这条规则里（P-3）：新批次一律停待确认（上一条）。人工审核的任务同口径——
/// 哪怕勾着「自动执行」。
#[tokio::test]
async fn a_new_batch_of_a_manual_review_task_goes_back_to_awaiting() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::ManualReview).await; // `request()` 勾着「自动执行」
    let n = finish_turn(&h, &key, "建好了\nSTEP_RESULT: done").await;
    h.dispatcher_reply(n, DONE).await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Done);

    let adding = spawn_add_batch(&h, &task.id, "合并文件");
    h.await_dispatcher(3).await;
    h.dispatcher_reply(3, &plan(&[("s1", "合并文件", PROJECT_A, &[])]))
        .await;
    adding.await.unwrap().unwrap();
    assert_eq!(
        h.task(&task.id).status,
        TaskStatus::Confirming,
        "人工审核：新一批的方案要再点一次「开始执行」"
    );
    assert!(!h.task(&task.id).plan_confirmed, "等确认：清掉确认标记");
    assert!(h.has_event("第 2 批方案已出，共 1 步，确认后才会开始执行"));
    // 人点了「开始执行」，新一批才开始。
    assert_eq!(
        h.steps(&task.id)[1].status,
        StepStatus::Queued,
        "确认之前不跑"
    );
    h.svc.start_task(&task.id).await.unwrap();
    finish_running(&h, &task.id).await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Done);
}

// ── 沿用会话的落地（v0.10.3 需求10）：步骤行抄会话与树、开头一句时间线 ──

/// 批次方案落地时，写了 `session` 的新步骤把被沿用那步的会话号与树抩过来；时间线带一句开头。
#[test]
fn batch_landing_copies_session_tree_and_writes_the_inherit_line() {
    use crate::command_center::agent_dataset::DispatchSource;
    use crate::command_center::model::WorktreeUse;
    use crate::command_center::plan_build::{session_inherit_events, steps_from_plan};
    use crate::command_center::reply_parse::{PlannedStep, SessionPlan};

    let mut source = sample_step("t1-s1", "t1", StepStatus::Completed);
    source.position = 1;
    source.title = "装依赖".into();
    source.project_path = PROJECT_A.into();
    source.session_id = Some("native-done-1".into());
    source.worktree_branch = Some("1a2b3c4d-s1".into());
    let inherit = PlannedStep {
        id: "s2".into(),
        title: "接着改".into(),
        instruction: "做".into(),
        project_path: PROJECT_A.into(),
        depends_on: vec!["s1".into()],
        agent_id: None,
        role: None,
        source: DispatchSource::Recommended,
        redo: false,
        restart: false,
        worktree: WorktreeUse::Own,
        session: SessionPlan::Inherit("t1-s1".into()),
        provider: None,
        model: None,
    };
    let steps = steps_from_plan(
        "t1",
        &[inherit.clone()],
        &|plan_id: &str| format!("t1-b2-{plan_id}"),
        2,
        2,
        BASE_MS,
        &[source.clone()],
    );
    assert_eq!(steps.len(), 1);
    assert_eq!(
        steps[0].session_id.as_deref(),
        Some("native-done-1"),
        "会话号抄被沿用那步的"
    );
    assert_eq!(steps[0].session_from.as_deref(), Some("t1-s1"));
    assert_eq!(
        steps[0].worktree_branch.as_deref(),
        Some("1a2b3c4d-s1"),
        "树名也抄过来"
    );
    // 没写 session 的新步骤不受影响。
    let plain = PlannedStep {
        session: SessionPlan::NotWritten,
        ..inherit.clone()
    };
    let steps = steps_from_plan(
        "t1",
        &[plain],
        &|plan_id: &str| format!("t1-b2-{plan_id}"),
        2,
        2,
        BASE_MS,
        &[source.clone()],
    );
    assert_eq!(steps[0].session_id, None);
    assert_eq!(steps[0].session_from, None);

    // 时间线开头一句：给这一行摆上沿用来源再记。
    let mut inherited_row = steps[0].clone();
    inherited_row.session_from = Some("t1-s1".into());
    let events = session_inherit_events(&[inherited_row], &[source]);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].step_id.as_deref(), Some(steps[0].id.as_str()));
    assert!(
        events[0].text.contains("沿用第 1 步「装依赖」的会话"),
        "{}",
        events[0].text
    );
}

/// 【前面的批次】的步骤行带「执行者 / 已跑 N 轮」（v0.10.3 需求10，确认50），超 60 轮提示
/// 「建议新开会话」但不拦——考卷照常列、沿用照常允许。
#[test]
fn history_lines_carry_executor_and_turns_with_the_long_session_hint() {
    use crate::command_center::batch_prompts::{history_lines, LONG_SESSION_TURNS};
    let mut ran = sample_step("t1-s1", "t1", StepStatus::Completed);
    ran.position = 1;
    ran.title = "装依赖".into();
    ran.project_path = PROJECT_A.into();
    ran.session_id = Some("native-1".into());
    ran.result_summary = Some("装好了".into());
    let mut assigned = ran.clone();
    assigned.agent_id = Some("other-agent".into());
    let mut long = ran.clone();
    long.position = 3;
    long.attempt = LONG_SESSION_TURNS;
    let batch = [crate::command_center::batches::BatchRecord {
        no: 1,
        instruction: Some("先做接口"),
        steps: &[ran, assigned, long],
    }];
    let text = history_lines(&batch);
    assert!(
        text.contains("执行者：默认"),
        "没指定执行者的写「默认」：{text}"
    );
    assert!(text.contains("执行者：other-agent"));
    assert!(text.contains("已跑 0 轮"));
    assert!(text.contains(&format!("已跑 {} 轮", LONG_SESSION_TURNS)));
    assert!(
        text.matches("这个会话很长，建议新开会话").count() == 1,
        "只有超线的写长会话提示：{text}"
    );
    // 没开跑过的步骤（没有会话号）不写轮数。
    let mut queued = sample_step("t1-s9", "t1", StepStatus::Queued);
    queued.position = 9;
    queued.session_id = None;
    let batch = [crate::command_center::batches::BatchRecord {
        no: 1,
        instruction: None,
        steps: &[queued],
    }];
    let text = history_lines(&batch);
    assert!(!text.contains("已跑"), "{text}");
    assert_eq!(LONG_SESSION_TURNS, 60, "确认44 的数：先按 60 轮");
}

// ── 2026-12-24 批次02 反馈：批次步骤的 model / provider 要么生效要么报错，不再静默丢 ──

/// 批次步骤 JSON 里写了 provider / model 的：落到步骤行、时间线记「模型用 …」；没写的照旧
/// 默认一个字段都不动；agent / role / agent_source 与模型同批落地互不干扰（R3B-01 / 02 / 08）。
/// 以前 PlanStep 没有这两项，serde 把它们悄悄丢掉——步骤照默认模型跑、时间线什么都没有。
#[tokio::test]
async fn a_batch_step_with_model_lands_on_the_row_and_the_timeline() {
    let h = Harness::new();
    let task = done_task(&h).await;
    let adding = spawn_add_batch(&h, &task.id, "点名一步用别的模型，其余照旧");
    h.await_dispatcher(3).await;
    h.dispatcher_reply(
        3,
        &format!(
            r#"{{"title": "登录功能", "steps": [
                {{"id": "s1", "title": "点名模型的", "instruction": "执行：点名模型的", "project": "{PROJECT_A}", "depends_on": [], "agent": "{EXECUTOR}", "role": "实现", "agent_source": "named", "provider": "zhipu", "model": "glm-5.4"}},
                {{"id": "s2", "title": "默认模型的", "instruction": "执行：默认模型的", "project": "{PROJECT_A}", "depends_on": ["s1"]}}]}}"#
        ),
    )
    .await;
    adding.await.unwrap().unwrap();
    let steps = h.steps(&task.id);
    let named = steps
        .iter()
        .find(|s| s.title == "点名模型的")
        .expect("写了模型的步骤");
    let plain = steps
        .iter()
        .find(|s| s.title == "默认模型的")
        .expect("没写模型的步骤");
    // 行上：写了的带上模型；没写的一个字段都不动（R3B-02）。
    let model = named.own_model_ref().unwrap_or_else(|| {
        panic!(
            "模型没落到步骤行上：{:?}",
            (named.provider.clone(), named.model.clone())
        )
    });
    assert_eq!(
        (model.provider.as_str(), model.model.as_str()),
        ("zhipu", "glm-5.4")
    );
    assert!(plain.own_model_ref().is_none(), "没写的照旧默认");
    assert_eq!(
        named.role_tag.as_deref(),
        Some("实现"),
        "role 同批落地（R3B-08）"
    );
    assert_eq!(named.agent_id.as_deref(), Some(EXECUTOR));
    // 时间线：带模型的各记一句「模型用 …」（R3B-01）；没写的不记。
    assert!(
        h.has_event(&format!(
            "步骤 {}「点名模型的」的模型用「zhipu · glm-5.4」",
            named.position
        )),
        "时间线上要有「模型用 …」：{:?}",
        h.texts()
    );
    assert!(h.has_kind("step_model_set"));
    assert!(
        !h.texts()
            .iter()
            .any(|t| t.contains(&format!("步骤 {}「默认模型的」的模型用", plain.position))),
        "没写模型的不记「模型用 …」"
    );
}
