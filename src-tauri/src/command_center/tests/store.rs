//! 档案库：建库与迁移保护、各表的增删改查、状态重算。

use rusqlite::Connection;

use super::support::{now, sample_request, sample_step, sample_task, temp_db, PROJECT_A};
use crate::command_center::model::*;
use crate::command_center::schema::SCHEMA_VERSION;
use crate::command_center::store::Store;

#[test]
fn open_creates_schema_and_stamps_version() {
    let (store, path, _dir) = temp_db();
    let conn = Connection::open(&path).unwrap();
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, SCHEMA_VERSION);
    for table in [
        "tasks",
        "steps",
        "events",
        "requests",
        "settings",
        "dispatcher_turns",
        "batches",
        "lead_sessions",
        "session_marks",
        // v0.10.2 需求15：方案修订记录、停下的说明。
        "plan_revisions",
        "step_stops",
        // v0.10.2 需求16：活实例（一个步骤一个执行者）。
        "live_instances",
        // v0.10.3 需求19：任务分组。
        "task_groups",
        // v0.10.3 需求2 前半：主智能体与执行者的往来记录。
        "interactions",
    ] {
        let n: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
                [&table],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(n, 1, "缺表 {table}");
    }
    // 重复打开无事发生。
    assert_eq!(store.list_tasks().unwrap().len(), 0);
    drop(conn);
    Store::open(&path).unwrap();
}

#[test]
fn migration_from_older_version_keeps_existing_data() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("cc.db");
    {
        let conn = Connection::open(&path).unwrap();
        // 模拟一个更老的库：有一张别的表、版本号 0。
        conn.execute_batch("CREATE TABLE legacy (id TEXT); INSERT INTO legacy VALUES ('keep me');")
            .unwrap();
    }
    Store::open(&path).unwrap();
    let conn = Connection::open(&path).unwrap();
    let kept: String = conn
        .query_row("SELECT id FROM legacy", [], |r| r.get(0))
        .unwrap();
    assert_eq!(kept, "keep me", "迁移不得 DROP 既有数据");
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, SCHEMA_VERSION);
}

#[test]
fn newer_schema_is_rejected_without_touching_data() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("cc.db");
    {
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch("CREATE TABLE future_only (id TEXT); PRAGMA user_version = 99;")
            .unwrap();
    }
    let err = Store::open(&path).unwrap_err();
    assert!(err.contains("高于当前程序支持的版本"), "{err}");
    // 没有被改坏。
    let conn = Connection::open(&path).unwrap();
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, 99);
    let n: i64 = conn
        .query_row("SELECT COUNT(*) FROM future_only", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 0);
}

/// 收口批评审 R-A P1-1：一级迁移做到一半失败，这一级的改动一句都不留（连版本号），下次启动从
/// 这一级重来；原因修好后再开一次能成功。此前每句各自生效，中途失败一次之后再启动会撞上
/// 「上一次已经加过的列」，指挥台再也打不开。
#[test]
fn a_migration_that_fails_halfway_leaves_nothing_behind_and_the_next_open_succeeds() {
    let (store, path, _dir) = temp_db();
    store
        .insert_task(
            &sample_task("t1", TaskStatus::Active),
            &TaskContext::default(),
        )
        .unwrap();
    store
        .insert_step(&sample_step("t1-s1", "t1", StepStatus::Running))
        .unwrap();
    let user_version = |conn: &Connection| -> i64 {
        conn.query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap()
    };
    let table_exists = |conn: &Connection, table: &str| -> bool {
        let n: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
                [table],
                |r| r.get(0),
            )
            .unwrap();
        n > 0
    };
    // 退回 v2 的样子（v8 加的「方案确认过没有」、v9 加的会话标记表和「已归档」也去掉）。
    {
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "ALTER TABLE steps DROP COLUMN batch_no;
             DROP TABLE batches;
             ALTER TABLE tasks DROP COLUMN plan_confirmed;
             ALTER TABLE tasks DROP COLUMN auto_run;
             ALTER TABLE tasks DROP COLUMN executor_model;
             ALTER TABLE tasks DROP COLUMN executor_provider;
             ALTER TABLE tasks DROP COLUMN executor_mode;
             DROP TABLE session_marks;
             ALTER TABLE tasks DROP COLUMN archived;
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
        assert!(!table_exists(&conn, "batches"));
    }
    // 让 v2 → v3 这一级的第二句失败：这一级第一句刚建了批次表，第二句要给步骤表加批次号，
    // 这里让步骤表「已经有一列」撞上它。
    Connection::open(&path)
        .unwrap()
        .execute_batch("ALTER TABLE steps ADD COLUMN batch_no INTEGER NOT NULL DEFAULT 7;")
        .unwrap();

    let error = Store::open(&path).unwrap_err();
    assert!(error.contains("升级任务档案库到 v3 失败"), "{error}");
    {
        let conn = Connection::open(&path).unwrap();
        assert_eq!(user_version(&conn), 2, "版本号没动");
        assert!(
            !table_exists(&conn, "batches"),
            "建表那一句也回滚了，不留半截"
        );
    }

    // 原因修好（去掉那一列），再开一次：从 v2 一路升到最新，数据都在。
    Connection::open(&path)
        .unwrap()
        .execute_batch("ALTER TABLE steps DROP COLUMN batch_no;")
        .unwrap();
    let store = Store::open(&path).unwrap();
    let conn = Connection::open(&path).unwrap();
    assert_eq!(user_version(&conn), SCHEMA_VERSION);
    assert!(table_exists(&conn, "batches"));
    let back = store.get_step("t1-s1").unwrap();
    assert_eq!(
        back.batch_no, 1,
        "存量步骤归第 1 批（不是撞车那一列留下的 7）"
    );
    assert_eq!(store.list_tasks().unwrap().len(), 1, "任务都在");
}

/// 评审遗留第 16 条：`add_known_projects` 的读、合并、写回要在同一个拿写锁的事务里——
/// 两个任务同时把目录记成已知项目，后写的不能把先写的覆盖掉。钉法：另一条连接先拿住
/// 写锁（BEGIN IMMEDIATE）改这一列但不提交；被测的那一路这时进来，修前它的读不等锁、
/// 拿的是提交前的旧份，写回把人家那条吞了；修后它整个裹在拿写锁的事务里，先等锁、读到
/// 的是提交后的新份，只往上加。
#[test]
fn concurrent_known_project_registrations_both_land() {
    let (store, path, _dir) = temp_db();
    store
        .insert_task(
            &sample_task("t1", TaskStatus::Active),
            &TaskContext::default(),
        )
        .unwrap();

    // 另一路：拿住写锁，把 p2 记进去，先不提交。
    let other = Connection::open(&path).unwrap();
    other
        .busy_timeout(std::time::Duration::from_secs(5))
        .unwrap();
    other.execute_batch("BEGIN IMMEDIATE;").unwrap();
    let p2 = r#"[{"path":"D:/work/beta","name":"beta"}]"#;
    other
        .execute(
            "UPDATE tasks SET known_projects = ?2 WHERE id = ?1",
            rusqlite::params!["t1", p2],
        )
        .unwrap();

    // 被测的那一路在写锁被占着时进来登记 p1（读到旧份也好、等锁也好，都在这一拍）。
    let registrar = store.clone();
    let in_flight = std::thread::spawn(move || {
        registrar.add_known_projects(
            "t1",
            &[KnownProject {
                path: "D:/work/alpha".into(),
                name: "alpha".into(),
            }],
        )
    });
    std::thread::sleep(std::time::Duration::from_millis(300));
    other.execute_batch("COMMIT;").unwrap();
    in_flight.join().unwrap().unwrap();

    let landed: Vec<String> = store
        .load_task_context("t1")
        .unwrap()
        .known_projects
        .into_iter()
        .map(|p| p.path)
        .collect();
    assert_eq!(
        landed,
        vec!["D:/work/beta".to_string(), "D:/work/alpha".to_string()],
        "两条登记都在（修前后写的把先写的覆盖掉）"
    );
}

#[test]
fn task_roundtrip_keeps_context_across_updates() {
    let (store, _, _dir) = temp_db();
    let mut task = sample_task("t1", TaskStatus::Active);
    task.dispatcher_provider = Some("p".into());
    task.dispatcher_model = Some("m".into());
    task.project_scope = vec!["/a".into(), "/b".into()];
    let context = TaskContext {
        known_projects: vec![KnownProject {
            path: "/a".into(),
            name: "A".into(),
        }],
        known_agents: vec!["agent".into()],
    };
    store.insert_task(&task, &context).unwrap();
    assert_eq!(store.get_task("t1").unwrap(), task);
    assert_eq!(store.load_task_context("t1").unwrap(), context);

    // 名字不在整行覆盖里（v0.10.3 需求20）：手里改了 title，写回去库里的名字不动。
    task.title = "改名".into();
    task.status = TaskStatus::Done;
    task.finished_at = Some(now() + 5);
    task.plan_summary = Some("两步".into());
    store
        .transition_task(&task, &[TaskStatus::Active], None)
        .unwrap();
    task.title = "任务 t1".into();
    assert_eq!(
        store.get_task("t1").unwrap(),
        task,
        "除了名字以外的列照写，名字保持旧值"
    );
    // 整行覆盖不动建任务时解析的清单。
    assert_eq!(store.load_task_context("t1").unwrap(), context);
    // 分派者会话号只由定向写点落盘，整行覆盖不碰它（talk.rs 的 overwriting_a_task_row_…）。
    assert!(store.set_task_dispatcher_session("t1", "sess-1").unwrap());
    task.dispatcher_session_id = Some("sess-1".into());
    assert_eq!(store.get_task("t1").unwrap(), task);
    assert!(!store.set_task_dispatcher_session("nope", "sess-1").unwrap());
    assert!(store.get_task("nope").is_err());
}

#[test]
fn list_tasks_is_newest_first_and_counts_by_status() {
    let (store, _, _dir) = temp_db();
    for (i, status) in [
        (1, TaskStatus::Active),
        (3, TaskStatus::Attention),
        (2, TaskStatus::Attention),
    ] {
        let mut task = sample_task(&format!("t{i}"), status);
        task.created_at = 1000 * i;
        store.insert_task(&task, &TaskContext::default()).unwrap();
    }
    let listed: Vec<String> = store
        .list_tasks()
        .unwrap()
        .into_iter()
        .map(|t| t.id)
        .collect();
    assert_eq!(listed, vec!["t3", "t2", "t1"]);
    assert_eq!(
        store
            .count_unarchived_tasks_with_status(TaskStatus::Attention)
            .unwrap(),
        2
    );
    assert_eq!(
        store
            .count_unarchived_tasks_with_status(TaskStatus::Done)
            .unwrap(),
        0
    );
}

/// 托盘悬停提示要的是「需要你处理」的任务标题，最近的在前，别的状态不进来（v0.10.1 需求1 C-5）。
#[test]
fn listing_tasks_with_a_status_gives_whole_rows_newest_updated_first() {
    let (store, _, _dir) = temp_db();
    for (i, status, updated) in [
        (1, TaskStatus::Attention, 3000),
        (2, TaskStatus::Done, 9000),
        (3, TaskStatus::Attention, 5000),
    ] {
        let mut task = sample_task(&format!("t{i}"), status);
        task.title = format!("标题 {i}");
        task.updated_at = updated;
        store.insert_task(&task, &TaskContext::default()).unwrap();
    }
    let listed = store
        .list_unarchived_tasks_with_status(TaskStatus::Attention)
        .unwrap();
    assert_eq!(
        listed.iter().map(|t| t.title.as_str()).collect::<Vec<_>>(),
        vec!["标题 3", "标题 1"],
        "最近更新的在前；已完成的那个更新得更晚也不算"
    );
    assert_eq!(
        listed,
        vec![store.get_task("t3").unwrap(), store.get_task("t1").unwrap()],
        "要的是整行"
    );
    assert_eq!(
        listed.iter().map(|t| t.id.clone()).collect::<Vec<_>>(),
        store
            .unarchived_task_ids_with_status(TaskStatus::Attention)
            .unwrap(),
        "和角标点进去的顺序一致"
    );
    assert!(store
        .list_unarchived_tasks_with_status(TaskStatus::Cancelled)
        .unwrap()
        .is_empty());
}

#[test]
fn step_roundtrip_full_row() {
    let (store, _, _dir) = temp_db();
    store
        .insert_task(
            &sample_task("t1", TaskStatus::Active),
            &TaskContext::default(),
        )
        .unwrap();
    let mut step = sample_step("t1-s1", "t1", StepStatus::Queued);
    step.depends_on = vec!["t1-s0".into()];
    step.agent_id = Some("other".into());
    store.insert_step(&step).unwrap();
    assert_eq!(store.get_step("t1-s1").unwrap(), step);
    assert_eq!(store.list_steps("t1").unwrap(), vec![step.clone()]);

    step.status = StepStatus::Running;
    step.attempt = 2;
    step.rework_rounds = 1;
    step.session_id = Some("sess".into());
    step.error = Some("boom".into());
    step.attention = Attention::Stuck;
    step.suspected_stuck = true;
    step.stuck_since = Some(7);
    step.lease_token = Some("lease".into());
    step.lease_at = Some(8);
    step.last_progress_at = Some(9);
    step.started_at = Some(10);
    step.result_summary = Some("做了".into());
    store.update_step(&step).unwrap();
    assert_eq!(store.get_step("t1-s1").unwrap(), step);

    assert!(store
        .update_step(&sample_step("ghost", "t1", StepStatus::Queued))
        .is_err());
}

#[test]
fn conditional_update_only_writes_with_matching_lease() {
    let (store, _, _dir) = temp_db();
    store
        .insert_task(
            &sample_task("t1", TaskStatus::Active),
            &TaskContext::default(),
        )
        .unwrap();
    let mut step = sample_step("s1", "t1", StepStatus::Running);
    step.lease_token = Some("lease-1".into());
    store.insert_step(&step).unwrap();

    let mut stale = step.clone();
    stale.status = StepStatus::Failed;
    assert!(!store
        .update_step_with_lease(&stale, Some("old-lease"))
        .unwrap());
    assert_eq!(store.get_step("s1").unwrap().status, StepStatus::Running);

    let mut fresh = step.clone();
    fresh.status = StepStatus::Completed;
    fresh.lease_token = None;
    assert!(store
        .update_step_with_lease(&fresh, Some("lease-1"))
        .unwrap());
    assert_eq!(store.get_step("s1").unwrap().status, StepStatus::Completed);
    assert_eq!(store.get_task("t1").unwrap().status, TaskStatus::Done);
}

#[test]
fn writing_a_step_rederives_the_task_status() {
    let (store, _, _dir) = temp_db();
    store
        .insert_task(
            &sample_task("t1", TaskStatus::Pending),
            &TaskContext::default(),
        )
        .unwrap();
    for (id, status) in [("a", StepStatus::Queued), ("b", StepStatus::Queued)] {
        let mut step = sample_step(id, "t1", status);
        step.position = if id == "a" { 1 } else { 2 };
        store.insert_step(&step).unwrap();
    }
    assert_eq!(store.get_task("t1").unwrap().status, TaskStatus::Active);

    let mut a = store.get_step("a").unwrap();
    a.status = StepStatus::Failed;
    a.attention = Attention::Failed;
    store.update_step(&a).unwrap();
    assert_eq!(store.get_task("t1").unwrap().status, TaskStatus::Attention);

    a.status = StepStatus::Completed;
    a.attention = Attention::None;
    store.update_step(&a).unwrap();
    let mut b = store.get_step("b").unwrap();
    b.status = StepStatus::Completed;
    store.update_step(&b).unwrap();
    let task = store.get_task("t1").unwrap();
    assert_eq!(task.status, TaskStatus::Done);
    assert!(task.finished_at.is_some());
}

#[test]
fn dispatching_and_cancelled_tasks_are_not_rederived() {
    let (store, _, _dir) = temp_db();
    for (id, status) in [("d", TaskStatus::Dispatching), ("c", TaskStatus::Cancelled)] {
        store
            .insert_task(&sample_task(id, status), &TaskContext::default())
            .unwrap();
        let mut step = sample_step(&format!("{id}-s"), id, StepStatus::Queued);
        store.insert_step(&step).unwrap();
        step.status = StepStatus::Failed;
        store.update_step(&step).unwrap();
        assert_eq!(store.get_task(id).unwrap().status, status);
    }
}

#[test]
fn step_queries_scope_session_and_nonterminal() {
    let (store, _, _dir) = temp_db();
    for id in ["t1", "t2"] {
        store
            .insert_task(
                &sample_task(id, TaskStatus::Active),
                &TaskContext::default(),
            )
            .unwrap();
    }
    let mut a = sample_step("a", "t1", StepStatus::Completed);
    a.session_id = Some("native-1".into());
    store.insert_step(&a).unwrap();
    let mut b = sample_step("b", "t1", StepStatus::Ready);
    b.position = 2;
    store.insert_step(&b).unwrap();
    store
        .insert_step(&sample_step("c", "t2", StepStatus::Running))
        .unwrap();

    store.set_step_session("b", "native-2").unwrap();
    assert_eq!(
        store.get_step("b").unwrap().session_id.as_deref(),
        Some("native-2")
    );
    assert_eq!(
        store
            .find_step_by_session("native-2")
            .unwrap()
            .map(|s| s.id),
        Some("b".into())
    );
    assert!(store.find_step_by_session("nope").unwrap().is_none());

    let nonterminal: Vec<String> = store
        .list_all_nonterminal_steps()
        .unwrap()
        .into_iter()
        .map(|s| s.id)
        .collect();
    let mut nonterminal = nonterminal;
    nonterminal.sort();
    assert_eq!(
        nonterminal,
        vec!["b", "c"],
        "跨任务，排队中 / 就绪 / 执行中都在"
    );

    let of_tasks: Vec<String> = store
        .list_steps_of_tasks(&["t1".to_string()])
        .unwrap()
        .into_iter()
        .map(|s| s.id)
        .collect();
    assert_eq!(of_tasks, vec!["a", "b"]);
    assert!(store.list_steps_of_tasks(&[]).unwrap().is_empty());
}

#[test]
fn events_are_append_only_with_increasing_seq() {
    let (store, _, _dir) = temp_db();
    for id in ["t1", "t2"] {
        store
            .insert_task(
                &sample_task(id, TaskStatus::Active),
                &TaskContext::default(),
            )
            .unwrap();
    }
    let first = store
        .add_event(&NewEvent::new("t1", None, "k1", "一".into(), None, now()))
        .unwrap()
        .expect("写进去了");
    let second = store
        .add_event(&NewEvent::new(
            "t1",
            Some("s1"),
            "k2",
            "二".into(),
            Some(serde_json::json!({"a": 1})),
            now(),
        ))
        .unwrap()
        .expect("写进去了");
    store
        .add_event(&NewEvent::new(
            "t2",
            None,
            "k3",
            "别的任务".into(),
            None,
            now(),
        ))
        .unwrap()
        .expect("写进去了");
    assert!(second.seq > first.seq);
    let all = store.list_events("t1", None).unwrap();
    assert_eq!(all.len(), 2);
    assert_eq!(all[0].text, "一");
    assert_eq!(all[1].data, Some(serde_json::json!({"a": 1})));
    let newer = store.list_events("t1", Some(first.seq)).unwrap();
    assert_eq!(newer.len(), 1);
    assert_eq!(newer[0].kind, "k2");
    assert_eq!(
        store.list_events("t2", Some(second.seq)).unwrap().len(),
        1,
        "t2 的事件排在后面：取得到"
    );
    assert!(store.list_events("t2", Some(i64::MAX)).unwrap().is_empty());
}

#[test]
fn request_roundtrip_and_open_filter() {
    let (store, _, _dir) = temp_db();
    store
        .insert_task(
            &sample_task("t1", TaskStatus::Active),
            &TaskContext::default(),
        )
        .unwrap();
    store
        .insert_task(
            &sample_task("t2", TaskStatus::Active),
            &TaskContext::default(),
        )
        .unwrap();
    let mut held = sample_request("r1", "t1", "held");
    store.insert_request(&held).unwrap();
    assert_eq!(store.get_request("r1").unwrap(), held);

    held.state = "decided".into();
    held.dispatcher_summary = Some("转述".into());
    held.dispatcher_suggestion = Some("option:b".into());
    held.final_answer = Some("选择「乙」".into());
    store.update_request(&held).unwrap();
    assert_eq!(store.get_request("r1").unwrap(), held);

    store
        .insert_request(&sample_request("r2", "t2", "escalated"))
        .unwrap();
    store
        .insert_request(&sample_request("r3", "t1", "resolved"))
        .unwrap();
    store
        .insert_request(&sample_request("r4", "t1", "failed"))
        .unwrap();

    let open_ids: Vec<String> = store
        .list_open_requests(None)
        .unwrap()
        .into_iter()
        .map(|r| r.id)
        .collect();
    assert_eq!(open_ids, vec!["r1", "r2"]);
    let of_task: Vec<String> = store
        .list_open_requests(Some("t1"))
        .unwrap()
        .into_iter()
        .map(|r| r.id)
        .collect();
    assert_eq!(of_task, vec!["r1"]);
    // 界面用的那份把处理失败的也带上（仍可直接答复），已答复的不带。
    let shown: Vec<String> = store
        .list_unsettled_requests(Some("t1"))
        .unwrap()
        .into_iter()
        .map(|r| r.id)
        .collect();
    assert_eq!(shown, vec!["r1", "r4"]);
    let shown_all: Vec<String> = store
        .list_unsettled_requests(None)
        .unwrap()
        .into_iter()
        .map(|r| r.id)
        .collect();
    assert_eq!(shown_all, vec!["r1", "r2", "r4"]);
    assert!(store.get_request("nope").is_err());
}

// 指挥台设置不再存档案库（v0.10.0 一页纸批注第 5 条起改存插件配置面）：读写的用例在
// `settings.rs` 末尾；旧库 `settings` 表里留下的行原样留着、不再读。

#[test]
fn dispatcher_turns_keep_order() {
    let (store, _, _dir) = temp_db();
    for id in ["t1", "t2"] {
        store
            .insert_task(
                &sample_task(id, TaskStatus::Active),
                &TaskContext::default(),
            )
            .unwrap();
    }
    let turn = |kind: &str, prompt: &str, ok| DispatcherTurn {
        at: 1,
        kind: kind.into(),
        step_id: None,
        prompt: prompt.into(),
        output: None,
        ok,
    };
    store
        .add_dispatcher_turn("t1", &turn("dispatch", "一", true))
        .unwrap();
    store
        .add_dispatcher_turn("t1", &turn("review", "二", false))
        .unwrap();
    store
        .add_dispatcher_turn("t2", &turn("decide", "别的", true))
        .unwrap();
    let prompts: Vec<String> = store
        .list_dispatcher_turns("t1")
        .unwrap()
        .into_iter()
        .map(|t| t.prompt)
        .collect();
    assert_eq!(prompts, vec!["一", "二"]);
    assert!(store.list_dispatcher_turns("t9").unwrap().is_empty());
}

#[test]
fn counters_summarise_steps_per_task() {
    let (store, _, _dir) = temp_db();
    store
        .insert_task(
            &sample_task("t1", TaskStatus::Active),
            &TaskContext::default(),
        )
        .unwrap();
    store
        .insert_task(
            &sample_task("t0", TaskStatus::Pending),
            &TaskContext::default(),
        )
        .unwrap();
    let mut stuck = sample_step("a", "t1", StepStatus::Running);
    stuck.attention = Attention::Stuck;
    store.insert_step(&stuck).unwrap();
    store
        .insert_step(&sample_step("b", "t1", StepStatus::Completed))
        .unwrap();
    store
        .insert_step(&sample_step("c", "t1", StepStatus::Failed))
        .unwrap();
    let mut failed = store.get_step("c").unwrap();
    failed.attention = Attention::Failed;
    store.update_step(&failed).unwrap();

    let counters = store.task_counters().unwrap();
    assert_eq!(
        counters.get("t1"),
        Some(&TaskSummaryCounters {
            total_steps: 3,
            completed_steps: 1,
            running_steps: 1,
            attention_steps: 2,
        })
    );
    assert!(!counters.contains_key("t0"));
}

#[test]
fn batch_and_plan_writes_are_atomic_units() {
    let (store, _, _dir) = temp_db();
    store
        .insert_task(
            &sample_task("t1", TaskStatus::Dispatching),
            &TaskContext::default(),
        )
        .unwrap();
    store
        .insert_task(
            &sample_task("t2", TaskStatus::Active),
            &TaskContext::default(),
        )
        .unwrap();
    let mut running = sample_step("old", "t2", StepStatus::Running);
    running.lease_token = Some("l".into());
    store.insert_step(&running).unwrap();
    let mut queued = sample_step("q", "t2", StepStatus::Queued);
    queued.position = 2;
    store.insert_step(&queued).unwrap();

    // tick 的落盘：步骤 + 最近进展 + 时间线。
    let mut done = running.clone();
    done.status = StepStatus::Completed;
    done.lease_token = None;
    let mut ready = queued.clone();
    ready.status = StepStatus::Ready;
    let written = store
        .apply_step_batch(
            &[done.clone(), ready.clone()],
            &[("q".into(), 42)],
            &[NewEvent::new(
                "t2",
                Some("old"),
                "step_completed",
                "完成".into(),
                None,
                now(),
            )],
            &[],
        )
        .unwrap();
    assert_eq!(written.len(), 1);
    assert_eq!(store.get_step("old").unwrap(), done);
    assert_eq!(store.get_step("q").unwrap().last_progress_at, Some(42));
    assert_eq!(store.get_task("t2").unwrap().status, TaskStatus::Active);

    // 方案落地：删除、插入、覆盖、任务行、时间线。
    let mut fresh = sample_step("fresh", "t2", StepStatus::Queued);
    fresh.position = 3;
    let mut skipped = running.clone();
    skipped.status = StepStatus::Skipped;
    skipped.lease_token = None;
    let mut task = store.get_task("t1").unwrap();
    task.status = TaskStatus::Active;
    let written = store
        .apply_plan(
            &task,
            &[fresh.clone()],
            &["q".into()],
            &[skipped.clone()],
            &[NewEvent::new(
                "t1",
                None,
                "plan_ready",
                "方案".into(),
                None,
                now(),
            )],
            &[],
            None,
            &[TaskStatus::Dispatching],
            None,
        )
        .unwrap()
        .expect("还在分派中的任务照常落地");
    assert_eq!(written.len(), 1);
    assert_eq!(store.get_task("t1").unwrap().status, TaskStatus::Active);
    assert!(store.get_step("q").is_err());
    assert_eq!(store.get_step("fresh").unwrap(), fresh);
    assert_eq!(store.get_step("old").unwrap().status, StepStatus::Skipped);
}

// ── v0.10.0 评审修复轮：档案库 v2 ────────────────────────────────────────

/// v1 的库（请求表没有 v2 加的三列）原地升级：数据都在，新列取默认值，表还是
/// 原来那张（不是删了重建）。
#[test]
fn schema_v1_upgrades_in_place_and_keeps_requests() {
    let (store, path, _dir) = temp_db();
    store
        .insert_task(
            &sample_task("t1", TaskStatus::Attention),
            &TaskContext::default(),
        )
        .unwrap();
    let mut rec = sample_request("r1", "t1", "escalated");
    rec.dispatcher_summary = Some("执行者想知道用哪个方案".into());
    rec.dispatcher_suggestion = Some("option:b".into());
    store.insert_request(&rec).unwrap();
    store
        .add_event(&NewEvent::new(
            "t1",
            None,
            "request_escalated",
            "需要你答复".into(),
            None,
            now(),
        ))
        .unwrap()
        .expect("写进去了");

    // 退回 v1 的样子：去掉 v2 加的三列，版本号改回 1（v3 加的批次表与步骤的批次号、
    // v4 加的任务「自动执行」、v8 加的「方案确认过没有」、v9 加的会话标记表与任务「已归档」也一并去掉——
    // 它们是更晚的版本才有的）。
    {
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "ALTER TABLE requests DROP COLUMN risk;
             ALTER TABLE requests DROP COLUMN escalated_reason;
             ALTER TABLE requests DROP COLUMN dispatcher_reason;
             ALTER TABLE steps DROP COLUMN batch_no;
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
             PRAGMA user_version = 1;",
        )
        .unwrap();
        let created: String = conn
            .query_row(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'requests'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(!created.contains("dispatcher_reason"), "确实是 v1 的表");
    }

    // 重新打开：原地加列。
    let store = Store::open(&path).unwrap();
    let conn = Connection::open(&path).unwrap();
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, SCHEMA_VERSION);
    let mut columns: Vec<String> = conn
        .prepare("SELECT name FROM pragma_table_info('requests')")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    columns.sort();
    for column in ["risk", "escalated_reason", "dispatcher_reason"] {
        assert!(columns.iter().any(|c| c == column), "缺列 {column}");
    }
    let mut back = store.get_request("r1").unwrap();
    assert_eq!(back.state, "escalated");
    assert_eq!(
        back.dispatcher_summary.as_deref(),
        Some("执行者想知道用哪个方案")
    );
    assert_eq!(back.dispatcher_suggestion.as_deref(), Some("option:b"));
    assert_eq!(back.risk, "normal", "老请求按普通操作处理");
    assert_eq!(back.escalated_reason, None);
    assert_eq!(back.dispatcher_reason, None);
    assert_eq!(
        store.list_events("t1", None).unwrap().len(),
        1,
        "时间线还在"
    );

    // 升级后新列照常读写。
    back.risk = "high".into();
    back.escalated_reason = Some("high_risk".into());
    back.dispatcher_reason = Some("乙更稳妥".into());
    store.update_request(&back).unwrap();
    assert_eq!(store.get_request("r1").unwrap(), back);
    // 再开一次无事发生。
    drop(conn);
    Store::open(&path).unwrap();
    assert_eq!(store.get_request("r1").unwrap(), back);
}

/// 档案库 v7 → v8（任务表加「方案确认过没有」，2026-12-10 真机回归）：存量任务按此刻的状态和时间线回填。
/// 停在「方案待确认」的、停在「分派中」有方案而人没确认过的（调整方案调到一半应用就关了）是「没确认」；
/// 确认过之后在跑的方案再调整、已经开跑过的、勾了自动执行的不用确认，都算确认过——升级前后行为不变。
/// 还没有方案的、已经关上的（已取消 / 已完成）不动。
#[test]
fn upgrading_the_archive_from_v7_backfills_whether_the_plan_was_confirmed() {
    let (store, path, _dir) = temp_db();
    let note = |task: &str, kind: &str| NewEvent::new(task, None, kind, kind.into(), None, now());
    for (id, status, timeline, has_plan) in [
        (
            "t-waiting",
            TaskStatus::Confirming,
            vec!["plan_awaiting_confirmation"],
            true,
        ),
        (
            "t-adjusting-unconfirmed",
            TaskStatus::Dispatching,
            vec!["plan_awaiting_confirmation", "replan_requested"],
            true,
        ),
        (
            "t-adjusting-confirmed",
            TaskStatus::Dispatching,
            vec![
                "plan_awaiting_confirmation",
                "plan_confirmed",
                "replan_requested",
            ],
            true,
        ),
        (
            "t-running",
            TaskStatus::Active,
            vec!["plan_awaiting_confirmation", "plan_confirmed"],
            true,
        ),
        ("t-auto", TaskStatus::Active, vec!["plan_adopted"], true),
        (
            "t-no-plan",
            TaskStatus::Dispatching,
            vec!["task_created"],
            false,
        ),
        (
            "t-cancelled-waiting",
            TaskStatus::Cancelled,
            vec!["plan_awaiting_confirmation"],
            true,
        ),
        (
            "t-done",
            TaskStatus::Done,
            vec!["plan_awaiting_confirmation", "plan_confirmed"],
            true,
        ),
    ] {
        // 关上的任务不再接时间线：已取消的那个先活着把时间线写完，再关上。
        let born = if status == TaskStatus::Cancelled {
            TaskStatus::Active
        } else {
            status
        };
        store
            .insert_task(&sample_task(id, born), &TaskContext::default())
            .unwrap();
        for kind in timeline {
            store.add_event(&note(id, kind)).unwrap().expect("写进去了");
        }
        if has_plan {
            store
                .insert_step(&sample_step(&format!("{id}-s1"), id, StepStatus::Queued))
                .unwrap();
        }
        if born != status {
            let mut task = store.get_task(id).unwrap();
            task.status = status;
            task.finished_at = Some(now());
            store.transition_task(&task, &[born], None).unwrap();
        }
    }

    // 退回 v7 的样子：没有「方案确认过没有」这一列（v9 加的会话标记表和任务「已归档」也还没有）。
    Connection::open(&path)
        .unwrap()
        .execute_batch(
            "ALTER TABLE tasks DROP COLUMN plan_confirmed;
             DROP TABLE session_marks;
             ALTER TABLE tasks DROP COLUMN archived;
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
             PRAGMA user_version = 7;",
        )
        .unwrap();

    let upgraded = Store::open(&path).unwrap();
    let version: i64 = Connection::open(&path)
        .unwrap()
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, SCHEMA_VERSION);
    for (id, confirmed) in [
        ("t-waiting", false),
        ("t-adjusting-unconfirmed", false),
        ("t-adjusting-confirmed", true),
        ("t-running", true),
        ("t-auto", true),
        ("t-no-plan", true),
        ("t-cancelled-waiting", true),
        ("t-done", true),
    ] {
        assert_eq!(
            upgraded.get_task(id).unwrap().plan_confirmed,
            confirmed,
            "{id}：回填的「方案确认过没有」不对"
        );
    }
    let mut held = upgraded.unconfirmed_plan_task_ids().unwrap();
    held.sort();
    assert_eq!(
        held,
        vec!["t-adjusting-unconfirmed", "t-waiting"],
        "巡检按住的只有这两个"
    );
    // 再开一次无事发生。
    drop(upgraded);
    let again = Store::open(&path).unwrap();
    assert!(!again.get_task("t-waiting").unwrap().plan_confirmed);
}

/// 档案库 v9 → v10（v0.10.2 需求15 任务指挥台逻辑优化，02 第 2、18 节）：加方案修订表（`plan_revisions`）、
/// 停下的说明表（`step_stops`）、任务上的「当前修订号」与「主会话上次看过」、步骤的「服务商 / 模型」两列；
/// 把时间线上已有的 `plan_adopted`（`data` 里是完整方案快照）按先后回填成修订行（第 1 版起，
/// `source` 按原记录推断，`actor` 记主智能体）；同一个迁移里把每个任务的步骤按现有先后（批次、原位置）
/// 重排成连续的 1 … N，重排前的完整编号存进第 1 版的快照。已有的任务、步骤、事件不变。
#[test]
fn upgrading_the_archive_from_v9_backfills_plan_revisions_and_renumbers_steps() {
    let (store, path, _dir) = temp_db();
    store
        .insert_task(
            &sample_task("t1", TaskStatus::Active),
            &TaskContext::default(),
        )
        .unwrap();
    // 三个步骤、两个批次、位置有跳号：1、3、7。
    let mut s1 = sample_step("t1-s1", "t1", StepStatus::Completed);
    s1.position = 1;
    let mut s3 = sample_step("t1-s3", "t1", StepStatus::Queued);
    s3.position = 3;
    let mut b2 = sample_step("t1-b2-s1", "t1", StepStatus::Queued);
    b2.position = 7;
    b2.batch_no = 2;
    for step in [&s1, &s3, &b2] {
        store.insert_step(step).unwrap();
    }
    // 时间线上三条 plan_adopted（record 的形状见 `dispatch.rs` 的 run_dispatch / talk.rs 的 plan_record_event）：
    // 初次（两步）、主智能体调整（一步）、安排第 2 批（一步）。
    let adopted = |data: serde_json::Value| {
        store
            .add_event(&NewEvent::new(
                "t1",
                None,
                "plan_adopted",
                String::new(),
                Some(data),
                now(),
            ))
            .unwrap()
            .expect("写进去了");
    };
    let step_json = |id: &str, title: &str| {
        serde_json::json!({
            "id": id, "title": title, "instruction": "做", "project": PROJECT_A,
            "depends_on": [], "agent": null, "redo": false,
        })
    };
    adopted(serde_json::json!({
        "plan": {"title": "登录", "steps": [step_json("s1", "一步"), step_json("s3", "三步")]},
        "batch_no": 1, "reason": null, "adjusted": false,
    }));
    adopted(serde_json::json!({
        "plan": {"title": "登录", "steps": [step_json("s1", "一步")]},
        "batch_no": 1, "reason": "只留一步", "adjusted": true,
    }));
    adopted(serde_json::json!({
        "plan": {"title": "登录", "steps": [step_json("s1", "新一批")]},
        "batch_no": 2, "reason": "再来一轮", "adjusted": false,
    }));

    // 退回 v9 的样子：v10 加的两张表、四个列去掉，版本号改回 9。
    Connection::open(&path)
        .unwrap()
        .execute_batch(
            "DROP TABLE plan_revisions;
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
             PRAGMA user_version = 9;",
        )
        .unwrap();

    let upgraded = Store::open(&path).unwrap();
    let conn = Connection::open(&path).unwrap();
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, SCHEMA_VERSION);
    // 步骤按现有先后（批次、原位置）重排成连续号；其余列不动。
    let positions: Vec<(String, i64)> = conn
        .prepare("SELECT id, position FROM steps WHERE task_id = 't1' ORDER BY position")
        .unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(
        positions,
        vec![
            ("t1-s1".to_string(), 1),
            ("t1-s3".to_string(), 2),
            ("t1-b2-s1".to_string(), 3),
        ],
        "批次、原位置排序后连续 1 … N"
    );
    assert_eq!(
        upgraded.get_step("t1-s1").unwrap().status,
        StepStatus::Completed,
        "状态等其余列不变"
    );
    // 任务上的当前修订号指向回填出的最新一版。
    let task_revision: i64 = conn
        .query_row("SELECT plan_revision FROM tasks WHERE id = 't1'", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(task_revision, 3);
    // 回填的修订行：第 1 版起、来源按原记录推断、actor 记主智能体。
    let rows: Vec<(i64, String, String, Option<String>, String)> = conn
        .prepare(
            "SELECT revision, source, actor, reason, summary FROM plan_revisions \
             WHERE task_id = 't1' ORDER BY revision",
        )
        .unwrap()
        .query_map([], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        })
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(
        rows,
        vec![
            (1, "initial".into(), "lead".into(), None, "共 2 步".into()),
            (
                2,
                "lead_replan".into(),
                "lead".into(),
                Some("只留一步".into()),
                "共 1 步".into()
            ),
            (
                3,
                "batch".into(),
                "lead".into(),
                Some("再来一轮".into()),
                "共 1 步".into()
            ),
        ]
    );
    // 第 1 版的快照：步骤 id、camelCase 字段；位置是重排前的完整编号（1、3）。
    let first_plan: String = conn
        .query_row(
            "SELECT plan_json FROM plan_revisions WHERE task_id = 't1' AND revision = 1",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&first_plan).unwrap();
    let steps = parsed.get("steps").unwrap().as_array().unwrap();
    assert_eq!(steps.len(), 2);
    assert_eq!(steps[0].get("id").unwrap(), "s1");
    assert_eq!(steps[0].get("position").unwrap(), 1);
    assert_eq!(steps[1].get("id").unwrap(), "s3");
    assert_eq!(steps[1].get("position").unwrap(), 3, "重排前的编号");
    assert_eq!(steps[0].get("dependsOn").unwrap(), &serde_json::json!([]));
    assert_eq!(steps[0].get("agentId").unwrap(), &serde_json::Value::Null);
    // 第 2 版起按方案自身的次序编号（当时的方案顺序）。
    let second_plan: String = conn
        .query_row(
            "SELECT plan_json FROM plan_revisions WHERE task_id = 't1' AND revision = 2",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let second: serde_json::Value = serde_json::from_str(&second_plan).unwrap();
    assert_eq!(
        second["steps"][0]["position"], 1,
        "后续版本按方案次序 1 … N"
    );
    // 已有的任务、事件不变。
    assert_eq!(upgraded.get_task("t1").unwrap().title, "任务 t1");
    assert_eq!(
        upgraded.list_events("t1", None).unwrap().len(),
        3,
        "时间线原样保留"
    );
    // 再开一次无事发生（回填不重复）。
    drop(conn);
    drop(upgraded);
    let again = Store::open(&path).unwrap();
    let n: i64 = Connection::open(&path)
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM plan_revisions WHERE task_id = 't1'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(n, 3);
    assert_eq!(again.get_step("t1-b2-s1").unwrap().position, 3);
}

/// 档案库 v10 → v11（v0.10.2 需求16 Worktree 模式，02 第 5 节）：任务表原地加「Worktree 模式」
/// 「集成分支」两列，步骤表原地加工作树五列（路径、分支、基点、组、租约归属的实例），加「活实例」表
/// （`live_instances`：实例号、启动时间、最后一次心跳）。纯加列加表，不动任何一行存量数据。
#[test]
fn upgrading_the_archive_from_v10_adds_worktree_columns_and_live_instances() {
    let (store, path, _dir) = temp_db();
    store
        .insert_task(
            &sample_task("t1", TaskStatus::Active),
            &TaskContext::default(),
        )
        .unwrap();
    store
        .insert_step(&sample_step("t1-s1", "t1", StepStatus::Running))
        .unwrap();

    // 退回 v10 的样子：v11 加的列和表去掉，版本号改回 10。
    Connection::open(&path)
        .unwrap()
        .execute_batch(
            "ALTER TABLE tasks DROP COLUMN worktree_mode;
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
             PRAGMA user_version = 10;",
        )
        .unwrap();

    let upgraded = Store::open(&path).unwrap();
    let conn = Connection::open(&path).unwrap();
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, SCHEMA_VERSION);
    let columns_of = |table: &str| -> Vec<String> {
        let mut names: Vec<String> = conn
            .prepare(&format!("SELECT name FROM pragma_table_info('{table}')"))
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        names.sort();
        names
    };
    for column in ["worktree_mode", "integration_branch"] {
        assert!(
            columns_of("tasks").iter().any(|c| c == column),
            "tasks 缺列 {column}"
        );
    }
    for column in [
        "worktree_path",
        "worktree_branch",
        "base_commit",
        "worktree_group",
        "lease_owner",
    ] {
        assert!(
            columns_of("steps").iter().any(|c| c == column),
            "steps 缺列 {column}"
        );
    }
    // 存量行取默认值：Worktree 模式关、没有树、没有归属的实例，升级前后行为不变。
    let (mode, branch): (i64, Option<String>) = conn
        .query_row(
            "SELECT worktree_mode, integration_branch FROM tasks WHERE id = 't1'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(mode, 0);
    assert_eq!(branch, None);
    let (path_col, owner): (Option<String>, Option<String>) = conn
        .query_row(
            "SELECT worktree_path, lease_owner FROM steps WHERE id = 't1-s1'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(path_col, None);
    assert_eq!(owner, None);
    assert_eq!(
        upgraded.get_step("t1-s1").unwrap().status,
        StepStatus::Running,
        "存量的步骤行原样保留"
    );
    // 活实例表能写能读（启动登记、心跳、退出删除）。
    conn.execute(
        "INSERT INTO live_instances (instance_id, started_at, heartbeat_at) VALUES ('inst-a', 100, 100)",
        [],
    )
    .unwrap();
    let beat: i64 = conn
        .query_row(
            "SELECT heartbeat_at FROM live_instances WHERE instance_id = 'inst-a'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(beat, 100);
    // 再开一次无事发生。
    drop(conn);
    drop(upgraded);
    Store::open(&path).unwrap();
}

/// 高一级的库被旧程序拒绝打开（迁移保护，照 `newer_schema_is_rejected_without_touching_data` 的写法）。
#[test]
fn a_schema_one_version_ahead_is_rejected() {
    let (_store, path, _dir) = temp_db();
    Connection::open(&path)
        .unwrap()
        .execute_batch(&format!("PRAGMA user_version = {};", SCHEMA_VERSION + 1))
        .unwrap();
    let err = Store::open(&path).unwrap_err();
    assert!(err.contains("高于当前程序支持的版本"), "{err}");
    let version: i64 = Connection::open(&path)
        .unwrap()
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, SCHEMA_VERSION + 1, "版本号没动");
}

/// 删除任务：附属数据一并删，别的任务不动（S7）。是不是该删由服务层判断。
#[test]
fn deleting_a_task_removes_only_its_own_rows() {
    let (store, _, _dir) = temp_db();
    for id in ["t1", "t2"] {
        store
            .insert_task(&sample_task(id, TaskStatus::Done), &TaskContext::default())
            .unwrap();
        store
            .insert_step(&sample_step(&format!("s-{id}"), id, StepStatus::Completed))
            .unwrap();
        store
            .insert_request(&sample_request(&format!("r-{id}"), id, "resolved"))
            .unwrap();
        store
            .add_event(&NewEvent::new(
                id,
                None,
                "plan_ready",
                "方案".into(),
                None,
                now(),
            ))
            .unwrap()
            .expect("写进去了");
        store
            .add_dispatcher_turn(
                id,
                &DispatcherTurn {
                    at: now(),
                    kind: DispatcherTurn::DISPATCH.to_string(),
                    step_id: None,
                    prompt: "出方案".into(),
                    output: Some("方案".into()),
                    ok: true,
                },
            )
            .unwrap();
    }

    store.delete_task("t1").unwrap();
    assert!(store.get_task("t1").is_err());
    assert!(store.get_step("s-t1").is_err());
    assert!(store.get_request("r-t1").is_err());
    assert!(store.list_events("t1", None).unwrap().is_empty());
    assert!(store.list_dispatcher_turns("t1").unwrap().is_empty());
    assert_eq!(store.list_tasks().unwrap().len(), 1);
    assert_eq!(store.get_step("s-t2").unwrap().task_id, "t2");
    assert!(store.get_request("r-t2").is_ok());
    assert_eq!(store.list_events("t2", None).unwrap().len(), 1);
    assert_eq!(store.list_dispatcher_turns("t2").unwrap().len(), 1);
    // 不存在的任务：删了也没事。
    store.delete_task("nope").unwrap();
}

// ── 主智能体会话的标记 ────────────────────
//
// 常规会话区只认这个标记：按会话号记、不看目录；跟任务行分开存，删任务不删它。

/// 标记和「记下真实会话号」是同一笔；删任务、换会话号都不丢；任务已经不在了，晚到的会话号照样打标。
#[test]
fn a_lead_session_mark_is_written_with_the_session_id_and_outlives_the_task() {
    let (store, path, _dir) = temp_db();
    store
        .insert_task(
            &sample_task("t1", TaskStatus::Active),
            &TaskContext::default(),
        )
        .unwrap();
    assert!(!store.is_marked_lead_session("lead-1").unwrap());
    assert!(
        store.set_task_dispatcher_session("t1", "lead-1").unwrap(),
        "任务在，列写上了"
    );
    assert!(
        store.is_marked_lead_session("lead-1").unwrap(),
        "标记和会话号同一笔写"
    );
    assert_eq!(
        store
            .get_task("t1")
            .unwrap()
            .dispatcher_session_id
            .as_deref(),
        Some("lead-1")
    );

    // 编辑重发换了会话号：新号打上标，旧号的标记还在（两个会话文件都在）。
    assert!(store.set_task_dispatcher_session("t1", "lead-1b").unwrap());
    assert!(store.is_marked_lead_session("lead-1").unwrap());
    assert!(store.is_marked_lead_session("lead-1b").unwrap());

    // 删任务：任务行带走，标记留下。
    store.delete_task("t1").unwrap();
    assert!(store.get_task("t1").is_err());
    assert!(
        store.is_marked_lead_session("lead-1").unwrap(),
        "删任务不删标记——会话文件还在"
    );
    assert!(store.is_marked_lead_session("lead-1b").unwrap());

    // 任务已经不在了，晚到的真实会话号：列写不上，标记照样打。
    assert!(
        !store.set_task_dispatcher_session("t1", "lead-1c").unwrap(),
        "任务不在，列没写上"
    );
    assert!(store.is_marked_lead_session("lead-1c").unwrap());

    // 空会话号不是一条会话，不打标；重复打标不出第二行。
    store.set_task_dispatcher_session("t9", "  ").unwrap();
    assert!(!store.is_marked_lead_session("").unwrap());
    assert!(!store.is_marked_lead_session("  ").unwrap());
    store.set_task_dispatcher_session("t9", "lead-1").unwrap();
    assert_eq!(
        store.lead_session_ids().unwrap(),
        ["lead-1", "lead-1b", "lead-1c"]
            .into_iter()
            .map(String::from)
            .collect::<std::collections::HashSet<_>>()
    );
    let conn = Connection::open(&path).unwrap();
    let rows: i64 = conn
        .query_row("SELECT COUNT(*) FROM lead_sessions", [], |r| r.get(0))
        .unwrap();
    assert_eq!(rows, 3);
}

/// 升级到带标记表的这一版：存量任务里记了会话号的原样进标记表；没记的不猜；再开一次不多不少。
#[test]
fn upgrading_the_archive_backfills_lead_marks_from_existing_tasks() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("cc.db");
    {
        let store = Store::open(&path).unwrap();
        for id in ["t1", "t2"] {
            store
                .insert_task(&sample_task(id, TaskStatus::Done), &TaskContext::default())
                .unwrap();
        }
        store.set_task_dispatcher_session("t1", "lead-1").unwrap();
        // 退回 v5 的样子：没有标记表（v7 加的「执行者方式」、v8 加的「方案确认过没有」、
        // v9 加的会话标记表和「已归档」也去掉）。
        Connection::open(&path)
            .unwrap()
            .execute_batch(
                "ALTER TABLE tasks DROP COLUMN plan_confirmed;
                 ALTER TABLE tasks DROP COLUMN executor_mode;
                 DROP TABLE session_marks;
                 ALTER TABLE tasks DROP COLUMN archived;
                 DROP TABLE lead_sessions;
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
                 PRAGMA user_version = 5;",
            )
            .unwrap();
    }
    let store = Store::open(&path).unwrap();
    assert!(
        store.is_marked_lead_session("lead-1").unwrap(),
        "存量任务记着的会话号补上了"
    );
    let ids = store.lead_session_ids().unwrap();
    assert_eq!(
        ids,
        ["lead-1"]
            .into_iter()
            .map(String::from)
            .collect::<std::collections::HashSet<_>>(),
        "没记会话号的 t2 不猜"
    );
    assert_eq!(
        store
            .get_task("t1")
            .unwrap()
            .dispatcher_session_id
            .as_deref(),
        Some("lead-1"),
        "任务行原样"
    );
    let version: i64 = Connection::open(&path)
        .unwrap()
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, SCHEMA_VERSION);
    drop(store);
    let again = Store::open(&path).unwrap();
    assert_eq!(
        again.lead_session_ids().unwrap().len(),
        1,
        "再开一次不多不少"
    );
}

/// 一次性补标：目录里已有的会话号全部打标；只做一次——之后目录里新出现的普通会话不会被标上。
#[test]
fn lead_sessions_that_predate_the_marks_are_marked_once() {
    let (store, _, _dir) = temp_db();
    let legacy = ["old-a", "old-b", "old-c"].map(String::from);
    assert_eq!(store.backfill_lead_marks_once(legacy, now()).unwrap(), 3);
    for id in ["old-a", "old-b", "old-c"] {
        assert!(store.is_marked_lead_session(id).unwrap(), "{id}");
    }
    // 第二次启动：目录里多了一条人的普通会话，不标；旧的也不重复写。
    let again = ["old-a", "old-b", "old-c", "plain-new"].map(String::from);
    assert_eq!(store.backfill_lead_marks_once(again, now()).unwrap(), 0);
    assert!(!store.is_marked_lead_session("plain-new").unwrap());
    assert_eq!(store.lead_session_ids().unwrap().len(), 3);
}

/// 项目扫描那一侧只读读标记：不改档案库（不迁移、不动文件）；库不在、表还没有 → 空集，也不顺手建出东西来。
#[test]
fn reading_lead_marks_for_the_scan_never_writes_to_the_archive() {
    use crate::command_center::schema::marked_lead_sessions_on_disk;
    let (_store, path, dir) = temp_db();
    _store.set_task_dispatcher_session("t1", "lead-1").unwrap();
    _store.set_task_dispatcher_session("t1", "lead-2").unwrap();
    let before = std::fs::metadata(&path).unwrap().modified().unwrap();
    std::thread::sleep(std::time::Duration::from_millis(30));
    let ids = marked_lead_sessions_on_disk(&path);
    assert_eq!(
        ids,
        ["lead-1", "lead-2"]
            .into_iter()
            .map(String::from)
            .collect::<std::collections::HashSet<_>>()
    );
    assert_eq!(
        std::fs::metadata(&path).unwrap().modified().unwrap(),
        before,
        "只读：档案库文件没动"
    );

    // 库不在：空集，不建文件。
    let missing = dir.path().join("nope").join("cc.db");
    assert!(marked_lead_sessions_on_disk(&missing).is_empty());
    assert!(!missing.exists());

    // 旧库（还没有标记表）：空集，不报错，也不去迁移它。
    let old = dir.path().join("old.db");
    {
        let conn = Connection::open(&old).unwrap();
        conn.execute_batch("CREATE TABLE tasks (id TEXT); PRAGMA user_version = 5;")
            .unwrap();
    }
    let old_before = std::fs::metadata(&old).unwrap().modified().unwrap();
    std::thread::sleep(std::time::Duration::from_millis(30));
    assert!(marked_lead_sessions_on_disk(&old).is_empty());
    assert_eq!(
        std::fs::metadata(&old).unwrap().modified().unwrap(),
        old_before
    );
    let version: i64 = Connection::open(&old)
        .unwrap()
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, 5, "没被顺手升级");
}

/// 标记还没落库的那一小段：指挥台追踪着的主智能体会话同样算；执行者的会话、临时号不算。
#[test]
fn lead_session_ids_cover_both_the_archive_and_what_the_engine_is_tracking() {
    use super::support::Harness;
    // v0.10.1 需求4 L5：`Role` 定义在 `launcher`，以前是借 `mod.rs` 里一条私有的 use 才走得到 `command_center::Role`。
    use crate::command_center::launcher::Role;
    let h = Harness::new();
    h.store
        .set_task_dispatcher_session("t-done", "lead-stored")
        .unwrap();
    h.svc
        .track("lead-inflight", "t1", None, Role::Dispatcher, false);
    h.svc
        .track("pending-7b0c", "t1", None, Role::Dispatcher, false);
    h.svc
        .track("step-session", "t1", Some("t1-s1"), Role::Executor, false);

    let ids = h.svc.lead_session_ids();
    assert!(ids.contains("lead-stored"), "档案库里记下的在");
    assert!(ids.contains("lead-inflight"), "追踪着、还没落库的在");
    assert!(!ids.contains("pending-7b0c"), "临时号不是一条会话");
    assert!(
        !ids.contains("step-session"),
        "执行者的会话不是主智能体的会话"
    );
    assert!(h.svc.is_lead_session("lead-inflight"));
    assert!(h.svc.is_lead_session("lead-stored"));
    assert!(!h.svc.is_lead_session("step-session"));
    assert!(!h.svc.is_lead_session("never-seen"));
}
