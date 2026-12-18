//! v0.10.2 需求15（02 第 7 条）：方案修订记录（`plan_revisions` 表）。
//!
//! - 三个写入点（初次出方案、主智能体调整、安排下一批）各写一行，和 `plan_adopted`
//!   在同一个事务里；任务上的 `plan_revision` 指向最新一版；
//! - 点「开始执行」把任务上的设置整份存进当前这一版的 `settings_json`（02 第 9 条第 3 点）；
//! - 删任务时连 `plan_revisions`、`step_stops` 一起删（`admin.rs`）。
//!
//! 断言直接读档案库（`Connection::open(h.store.db_path())`）：修订记录是落库结果本身，
//! 不经任何读接口——接口（`command_center_plan_revisions` 等）另有自己的用例。

use rusqlite::Connection;

use super::support::*;
use crate::command_center::model::*;

/// 一个任务此刻的修订行：(revision, source, actor, reason, summary)，旧前新后。
fn revisions_of(h: &Harness, task_id: &str) -> Vec<(i64, String, String, Option<String>, String)> {
    let conn = Connection::open(h.store.db_path()).unwrap();
    let mut stmt = conn
        .prepare(
            "SELECT revision, source, actor, reason, summary FROM plan_revisions \
             WHERE task_id = ?1 ORDER BY revision",
        )
        .unwrap();
    stmt.query_map([task_id], |r| {
        Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
    })
    .unwrap()
    .collect::<Result<_, _>>()
    .unwrap()
}

/// 任务行上的「当前是第几版」。
fn task_revision(h: &Harness, task_id: &str) -> i64 {
    let conn = Connection::open(h.store.db_path()).unwrap();
    conn.query_row(
        "SELECT plan_revision FROM tasks WHERE id = ?1",
        [task_id],
        |r| r.get(0),
    )
    .unwrap()
}

/// 当前这一版修订的 `settings_json`（还没有 = `None`）。
fn settings_of(h: &Harness, task_id: &str) -> Option<String> {
    let conn = Connection::open(h.store.db_path()).unwrap();
    conn.query_row(
        "SELECT settings_json FROM plan_revisions \
         WHERE task_id = ?1 AND revision = (SELECT plan_revision FROM tasks WHERE id = ?1)",
        [task_id],
        |r| r.get(0),
    )
    .unwrap()
}

/// 某一版快照里全部步骤的 (id, position)。
fn snapshot_positions(h: &Harness, task_id: &str, revision: i64) -> Vec<(String, i64)> {
    let conn = Connection::open(h.store.db_path()).unwrap();
    let plan_json: String = conn
        .query_row(
            "SELECT plan_json FROM plan_revisions WHERE task_id = ?1 AND revision = ?2",
            rusqlite::params![task_id, revision],
            |r| r.get(0),
        )
        .unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&plan_json).unwrap();
    parsed["steps"]
        .as_array()
        .unwrap()
        .iter()
        .map(|step| {
            (
                step["id"].as_str().unwrap().to_string(),
                step["position"].as_i64().unwrap(),
            )
        })
        .collect()
}

/// 三个写入点各写一行、`revision` 递增、来源与摘要对得上；快照是落地后的真实步骤行。
#[tokio::test]
async fn each_plan_landing_writes_one_revision_row() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    // 初次出方案。
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "写接口", PROJECT_A, &[]),
            ("s2", "写测试", PROJECT_A, &["s1"]),
        ]),
    )
    .await;
    assert_eq!(
        revisions_of(&h, &task.id),
        vec![(
            1,
            "initial".into(),
            "lead".into(),
            None,
            "初次出方案，共 2 步".into()
        )],
        "初次出方案记第 1 版"
    );
    assert_eq!(task_revision(&h, &task.id), 1);
    let landed = h.steps(&task.id);
    assert_eq!(
        snapshot_positions(&h, &task.id, 1),
        vec![(landed[0].id.clone(), 1), (landed[1].id.clone(), 2),],
        "快照是落地后的真实步骤（id、连续编号）"
    );

    // 主智能体调整：记第 2 版，reason 是这次的调整要求。
    let replan = tokio::spawn({
        let me = h.svc.clone();
        let id = task.id.clone();
        async move { me.replan_task(&id, "测试合并进接口").await }
    });
    h.await_dispatcher(2).await;
    h.dispatcher_reply(
        2,
        &plan(&[
            ("s1", "写接口", PROJECT_A, &[]),
            ("s2", "接口测试", PROJECT_A, &["s1"]),
        ]),
    )
    .await;
    replan.await.unwrap().unwrap();
    assert_eq!(
        revisions_of(&h, &task.id)[1],
        (
            2,
            "lead_replan".into(),
            "lead".into(),
            Some("测试合并进接口".into()),
            "方案已调整：新增 0 步，改写 1 步".into()
        )
    );
    assert_eq!(task_revision(&h, &task.id), 2);

    // 步骤全部做完 → 安排下一批：记第 3 版，reason 是人对这一批的要求。
    // 分派者的调用序号：1 = 出方案，2 = 调整，3 / 4 = 两步的复核，5 = 安排下一批。
    h.tick().await;
    for (i, title) in ["写接口", "接口测试"].iter().enumerate() {
        let step = h.step(&task.id, title);
        let key = h.step_key(&step).await;
        h.push(
            &key,
            vec![text_event("STEP_RESULT: done"), complete_event()],
        );
        h.tick_now().await;
        let n = 3 + i;
        h.dispatcher_key(n).await;
        h.dispatcher_reply(n, r#"{"verdict": "done"}"#).await;
        h.tick().await;
    }
    assert_eq!(h.task(&task.id).status, TaskStatus::Done);
    let adding = tokio::spawn({
        let me = h.svc.clone();
        let id = task.id.clone();
        async move { me.add_batch(&id, "再写一份文档").await }
    });
    h.await_dispatcher(5).await;
    h.dispatcher_reply(5, &plan(&[("s1", "写文档", PROJECT_A, &[])]))
        .await;
    adding.await.unwrap().unwrap();
    assert_eq!(
        revisions_of(&h, &task.id)[2],
        (
            3,
            "batch".into(),
            "lead".into(),
            Some("再写一份文档".into()),
            "第 2 批，共 1 步".into()
        )
    );
    assert_eq!(task_revision(&h, &task.id), 3);
}

/// 点「开始执行」那一刻，把任务上的设置整份存进当前这一版的 `settings_json`；
/// 不新增一版（还是第 1 版），升级前就没有修订记录的任务不写。
#[tokio::test]
async fn start_task_stores_the_task_settings_into_the_current_revision() {
    let h = Harness::new();
    let task = h.create_gated(Tier::FullAuto).await;
    h.dispatch_plan(&task.id, &plan(&[("s1", "写接口", PROJECT_A, &[])]))
        .await;
    assert_eq!(settings_of(&h, &task.id), None, "方案落地时不写设置");
    h.svc.start_task(&task.id).await.unwrap();
    let settings = settings_of(&h, &task.id).expect("点开始执行写了设置快照");
    let parsed: serde_json::Value = serde_json::from_str(&settings).unwrap();
    assert_eq!(
        parsed["executor_agent_id"].as_str(),
        Some(EXECUTOR),
        "开启任务时的那份设置"
    );
    assert_eq!(parsed["auto_run"].as_bool(), Some(false));
    assert_eq!(parsed["tier"].as_str(), Some("full_auto"));
    assert_eq!(parsed["executor_mode"].as_str(), Some("unified"));
    assert_eq!(task_revision(&h, &task.id), 1, "存设置不算新的一版");
}

/// 读接口（`command_center_plan_revisions` / `command_center_plan_revision_plan` 背后的
/// 服务方法）：摘要旧前新后、某一版的完整方案和当时落地的步骤对得上；没有的版本和任务报人话。
#[tokio::test]
async fn the_revision_read_api_lists_summaries_and_returns_a_whole_plan() {
    let h = Harness::new();
    let task = h.create_gated(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "写接口", PROJECT_A, &[]),
            ("s2", "写测试", PROJECT_A, &["s1"]),
        ]),
    )
    .await;
    let summaries = h.svc.plan_revisions(&task.id).unwrap();
    assert_eq!(summaries.len(), 1);
    assert_eq!(summaries[0].revision, 1);
    assert_eq!(summaries[0].source, "initial");
    assert_eq!(summaries[0].actor, "lead");
    assert_eq!(summaries[0].reason, None);
    assert_eq!(summaries[0].summary, "初次出方案，共 2 步");
    // 摘要是 camelCase（前后端约定 contract.md）。
    let wire = serde_json::to_value(&summaries).unwrap();
    assert_eq!(
        wire[0].get("createdAt").and_then(|v| v.as_i64()),
        Some(summaries[0].created_at)
    );
    assert!(wire[0].get("created_at").is_none(), "不走 snake_case");

    // 某一版的完整方案 = 当时落地的步骤（id、编号、依赖都是真实值）。
    let snapshot = h.svc.plan_revision_plan(&task.id, 1).unwrap();
    let landed = h.steps(&task.id);
    assert_eq!(snapshot.len(), 2);
    assert_eq!(snapshot[0].id, landed[0].id);
    assert_eq!(snapshot[0].position, 1);
    assert_eq!(snapshot[1].depends_on, vec![landed[0].id.clone()]);
    assert_eq!(snapshot[1].agent_id, None);
    assert_eq!(snapshot[1].provider, None);
    let plan_wire = serde_json::to_value(&snapshot).unwrap();
    assert!(plan_wire[1].get("dependsOn").is_some(), "camelCase");
    // 可选字段（contract.md 的 agentId? / provider? / model?）：没有就不出现在线上。
    assert!(plan_wire[1].get("agentId").is_none());
    assert!(plan_wire[1].get("provider").is_none());
    assert!(plan_wire[1].get("model").is_none());

    // 没有的版本 / 还没有方案 / 任务不在了：一句给人看的原因。
    assert!(h
        .svc
        .plan_revision_plan(&task.id, 2)
        .unwrap_err()
        .contains("没有第 2 版方案"));
    assert!(h
        .svc
        .plan_revision_plan(&task.id, 0)
        .unwrap_err()
        .contains("还没有方案"));
    assert!(h.svc.plan_revisions("no-such-task").is_err());
    assert!(h.svc.plan_revision_plan("no-such-task", 1).is_err());
}

/// 删任务时连 `plan_revisions`、`step_stops` 一起删（`admin.rs` 的表清单）。
#[tokio::test]
async fn deleting_a_task_removes_plan_revisions_and_step_stops() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(&task.id, &plan(&[("s1", "写接口", PROJECT_A, &[])]))
        .await;
    // 停下的说明这一步还没有引擎写点：直接铺一行（表结构与列名是迁移定下的）。
    let conn = Connection::open(h.store.db_path()).unwrap();
    conn.execute(
        "INSERT INTO step_stops (task_id, step_id, at, kind, text, suggestion, by, resolved_at) \
         VALUES (?1, ?2, ?3, 'stuck', '疑似卡住', NULL, 'system', NULL)",
        rusqlite::params![task.id, h.steps(&task.id)[0].id, now()],
    )
    .unwrap();
    // 任务走完才能删。分派者的调用序号：1 = 出方案，2 = 复核。
    h.tick().await;
    let step = h.steps(&task.id)[0].clone();
    let key = h.step_key(&step).await;
    h.push(
        &key,
        vec![text_event("STEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.dispatcher_key(2).await;
    h.dispatcher_reply(2, r#"{"verdict": "done"}"#).await;
    h.tick().await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Done);
    h.svc.delete_task(&task.id).unwrap();
    let count = |table: &str| -> i64 {
        Connection::open(h.store.db_path())
            .unwrap()
            .query_row(
                &format!("SELECT COUNT(*) FROM {table} WHERE task_id = ?1"),
                [&task.id],
                |r| r.get(0),
            )
            .unwrap()
    };
    assert_eq!(count("plan_revisions"), 0, "修订记录随任务删");
    assert_eq!(count("step_stops"), 0, "停下的说明随任务删");
}
