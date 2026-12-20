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
    // 存进去的键名按 contract.md 的 ExecutionSettings（snake_case，评审修复 D25）；
    // camelCase 时代写库的存量行靠旧键名 alias 读，见下面那条用例。
    assert_eq!(
        parsed["executor_agent_id"].as_str(),
        Some(EXECUTOR),
        "开启任务时的那份设置"
    );
    assert_eq!(parsed["auto_run"].as_bool(), Some(false));
    assert_eq!(parsed["tier"].as_str(), Some("full_auto"));
    assert_eq!(parsed["executor_mode"].as_str(), Some("unified"));
    assert!(parsed.get("executorAgentId").is_none(), "不走 camelCase");
    assert_eq!(task_revision(&h, &task.id), 1, "存设置不算新的一版");
}

/// 只读的「执行设置」面板要的数据（02 第 9 条，contract.md 补充）：`started` 是点「开始执行」
/// 那一刻存进当前一版修订的快照（没点过 / 升级前就开始的 → null），`current` 是任务行上的现值；
/// 后来改了审批档两份就不一样。前一步存进去的还是 snake_case，读的时候换算过来。
#[tokio::test]
async fn the_execution_settings_read_pins_the_started_snapshot() {
    use crate::command_center::plan_revisions::ExecutionSettings;

    let h = Harness::new();
    let task = h.create_gated(Tier::FullAuto).await;
    h.dispatch_plan(&task.id, &plan(&[("s1", "写接口", PROJECT_A, &[])]))
        .await;

    // 还没点「开始执行」：started 为 null；current 是任务行现值。
    let view = h.svc.execution_settings(&task.id).unwrap();
    assert_eq!(view.started, None, "还没点过开始执行");
    assert_eq!(view.current.tier, Tier::FullAuto);
    assert_eq!(view.current.executor_mode, ExecutorMode::Unified);
    assert!(!view.current.auto_run, "没勾自动执行");
    assert_eq!(
        view.current.dispatcher_agent_id.as_deref(),
        Some(DISPATCHER)
    );

    // 点了：存的那份和读出来的是同一份。
    h.svc.start_task(&task.id).await.unwrap();
    let stored = settings_of(&h, &task.id).expect("点开始执行写了设置快照");
    let view = h.svc.execution_settings(&task.id).unwrap();
    let started = view.started.expect("点了开始执行就有快照");
    assert_eq!(
        serde_json::from_str::<ExecutionSettings>(&stored).unwrap(),
        started,
        "存的和读的是同一份"
    );

    // 后来改了审批档：快照停在开启那一刻，current 是现值。
    h.svc.set_tier(&task.id, Tier::ManualReview).unwrap();
    let view = h.svc.execution_settings(&task.id).unwrap();
    assert_eq!(view.started.as_ref().unwrap().tier, Tier::FullAuto);
    assert_eq!(view.current.tier, Tier::ManualReview);

    // 线上的形状：snake_case（contract.md 的补充，评审修复 D25 后的口径）。
    let wire = serde_json::to_value(&view).unwrap();
    assert!(wire["started"].get("executor_mode").is_some(), "snake_case");
    assert!(
        wire["started"].get("executorMode").is_none(),
        "不走 camelCase"
    );
    assert_eq!(wire["started"]["tier"], "full_auto");
    assert_eq!(wire["current"]["executor_mode"], "unified");
    assert!(wire.get("current").is_some() && wire["current"].is_object());

    // 升级前就开始的任务：修订里存的是更早一步的旧形状（snake_case），serde 原始名天然可读。
    let legacy = concat!(
        r#"{"executor_mode":"per_step","executor_agent_id":"other-agent","#,
        r#""executor_provider":null,"executor_model":null,"auto_run":true,"#,
        r#""project_scope":["D:/work/alpha"],"tier":"smart_review","#,
        r#""dispatcher_agent_id":"dispatcher-agent","dispatcher_provider":null,"#,
        r#""dispatcher_model":null}"#
    );
    let conn = Connection::open(h.store.db_path()).unwrap();
    conn.execute(
        "UPDATE plan_revisions SET settings_json = ?2 WHERE task_id = ?1",
        rusqlite::params![task.id, legacy],
    )
    .unwrap();
    let view = h.svc.execution_settings(&task.id).unwrap();
    let legacy = view.started.expect("旧形状也读得出来");
    assert_eq!(
        legacy.executor_mode,
        ExecutorMode::PerStep,
        "旧键名读得出来"
    );
    assert_eq!(legacy.executor_agent_id.as_deref(), Some("other-agent"));
    assert_eq!(legacy.executor_provider, None);
    assert!(legacy.auto_run);
    assert_eq!(legacy.project_scope, vec![PROJECT_A.to_string()]);
    assert_eq!(legacy.tier, Tier::SmartReview);
    assert_eq!(legacy.dispatcher_agent_id.as_deref(), Some(DISPATCHER));

    // camelCase 时代（评审修复 D25 之前）写库的存量快照：多词字段靠旧键名 alias 读得出来。
    let camel_legacy = concat!(
        r#"{"executorMode":"per_step","executorAgentId":"camel-agent","#,
        r#""executorProvider":"zhipu","executorModel":"glm-5.3","autoRun":true,"#,
        r#""projectScope":["D:/work/beta"],"tier":"smart_review","#,
        r#""dispatcherAgentId":"dispatcher-agent","dispatcherProvider":null,"#,
        r#""dispatcherModel":null}"#
    );
    conn.execute(
        "UPDATE plan_revisions SET settings_json = ?2 WHERE task_id = ?1",
        rusqlite::params![task.id, camel_legacy],
    )
    .unwrap();
    let view = h.svc.execution_settings(&task.id).unwrap();
    let camel = view.started.expect("camelCase 存量快照也读得出来");
    assert_eq!(
        camel.executor_mode,
        ExecutorMode::PerStep,
        "旧 camelCase 键换算过来"
    );
    assert_eq!(camel.executor_agent_id.as_deref(), Some("camel-agent"));
    assert_eq!(camel.executor_provider.as_deref(), Some("zhipu"));
    assert_eq!(camel.executor_model.as_deref(), Some("glm-5.3"));
    assert!(camel.auto_run);
    assert_eq!(camel.project_scope, vec!["D:/work/beta".to_string()]);
    assert_eq!(camel.tier, Tier::SmartReview);
    assert_eq!(camel.dispatcher_agent_id.as_deref(), Some(DISPATCHER));

    // 任务不在了：说人话。
    assert!(h
        .svc
        .execution_settings("no-such-task")
        .unwrap_err()
        .contains("没有找到"));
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
    // 摘要是 snake_case（评审修复 D25 后的口径）。
    let wire = serde_json::to_value(&summaries).unwrap();
    assert_eq!(
        wire[0].get("created_at").and_then(|v| v.as_i64()),
        Some(summaries[0].created_at)
    );
    assert!(wire[0].get("createdAt").is_none(), "不走 camelCase");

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
    assert!(plan_wire[1].get("depends_on").is_some(), "snake_case");
    // 可选字段（contract.md 的 agent_id? / provider? / model?）：没有就不出现在线上。
    assert!(plan_wire[1].get("agent_id").is_none());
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

/// 存量 plan_json 是 camelCase 时代写库的（v9→v10 迁移回填行、以及评审修复 D25 之前
/// 的运行时行）：多词字段靠旧键名 alias 读得出来，字段值不丢（评审修复 D25）。
#[tokio::test]
async fn legacy_camel_case_plan_json_rows_still_read() {
    let h = Harness::new();
    let task = h.create_gated(Tier::FullAuto).await;
    h.dispatch_plan(&task.id, &plan(&[("s1", "写接口", PROJECT_A, &[])]))
        .await;
    // 手拼回填 SQL 写出的形状：键 camelCase（dependsOn / agentId），provider / model
    // 那时还没有 → null；agentId 回填的是事件里步骤的 agent 值。
    let legacy = concat!(
        r#"{"steps":[{"id":"s1","position":1,"title":"写接口","instruction":"执行：写接口","#,
        r#""project":"D:/work/alpha","dependsOn":["s0"],"agentId":"camel-agent","#,
        r#""provider":null,"model":null}]}"#
    );
    let conn = Connection::open(h.store.db_path()).unwrap();
    conn.execute(
        "UPDATE plan_revisions SET plan_json = ?2 WHERE task_id = ?1",
        rusqlite::params![task.id, legacy],
    )
    .unwrap();
    let snapshot = h.svc.plan_revision_plan(&task.id, 1).unwrap();

    assert_eq!(snapshot.len(), 1);
    assert_eq!(snapshot[0].id, "s1");
    assert_eq!(
        snapshot[0].depends_on,
        vec!["s0".to_string()],
        "旧 camelCase 键换算过来"
    );
    assert_eq!(snapshot[0].agent_id.as_deref(), Some("camel-agent"));
    assert_eq!(snapshot[0].provider, None);
    assert_eq!(snapshot[0].model, None);
}
