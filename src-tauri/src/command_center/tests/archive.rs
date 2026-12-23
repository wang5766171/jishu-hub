//! 归档标记（v0.10.1 需求11 会话列表优化）：会话标记的读写、任务行上的归档列、「需要你处理」不算归档的、
//! 任务进入「需要你处理」时自动去掉归档（D35 甲）、档案库从第 8 版升到第 9 版。

use rusqlite::Connection;

use super::support::{now, sample_step, sample_task, temp_db, Harness, BASE_MS};
use crate::command_center::archive::SessionMark;
use crate::command_center::model::*;
use crate::command_center::schema::SCHEMA_VERSION;
use crate::command_center::store::{refresh_task_status, Store};

fn marked(store: &Store, mark: SessionMark, ids: &[&str], marked: bool) -> usize {
    store
        .set_session_marks(mark, ids.iter().copied(), marked, now())
        .unwrap()
}

fn archived_tasks(store: &Store) -> Vec<String> {
    let mut ids: Vec<String> = store.archived_task_ids().unwrap().into_iter().collect();
    ids.sort();
    ids
}

/// 把一条已落库的任务改成 `status` 再整行写回去：走任务状态唯一的写点（`update_task_row`），和引擎落地
/// 同一个路子。写完核对状态确实落库了（任务此刻不在 `expected` 里就没写）。
fn move_to(store: &Store, id: &str, status: TaskStatus, expected: &[TaskStatus]) {
    let mut task = store.get_task(id).unwrap();
    task.status = status;
    task.updated_at += 1;
    store.transition_task(&task, expected, None).unwrap();
    assert_eq!(
        store.task_status(id).unwrap(),
        Some(status),
        "{id} 没写上（它此刻不在 {expected:?} 里）"
    );
}

fn insert(store: &Store, id: &str, status: TaskStatus) {
    store
        .insert_task(&sample_task(id, status), &TaskContext::default())
        .unwrap();
}

fn table_exists(conn: &Connection, table: &str) -> bool {
    let n: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
            [table],
            |r| r.get(0),
        )
        .unwrap();
    n > 0
}

fn column_exists(conn: &Connection, table: &str, column: &str) -> bool {
    let mut stmt = conn
        .prepare(&format!("PRAGMA table_info({table})"))
        .unwrap();
    let names = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .unwrap()
        .map(|name| name.unwrap())
        .collect::<Vec<_>>();
    names.iter().any(|name| name == column)
}

fn rows(conn: &Connection, table: &str) -> i64 {
    conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
        .unwrap()
}

// ── 会话标记 ─────────────────────────────────────────────────────────────

/// 打标、读回、去标；空白会话号不是一条会话，重复的只算一次；已经是那样了再设不改行。
#[test]
fn session_marks_round_trip_and_skip_blank_or_repeated_ids() {
    let (store, path, _dir) = temp_db();
    assert!(store
        .session_ids_marked(SessionMark::Archived)
        .unwrap()
        .is_empty());
    assert_eq!(
        marked(
            &store,
            SessionMark::Archived,
            &["s1", " s2 ", "", "s1"],
            true
        ),
        2,
        "空白的不算，重复的只算一次"
    );
    let ids = store.session_ids_marked(SessionMark::Archived).unwrap();
    assert_eq!(
        ids,
        ["s1", "s2"]
            .into_iter()
            .map(String::from)
            .collect::<std::collections::HashSet<_>>()
    );
    assert_eq!(
        marked(&store, SessionMark::Archived, &["s1"], true),
        0,
        "已经打了的再打，不改行"
    );
    // 存进去的会话号是去掉首尾空白之后的；一行只有一种标记
    let conn = Connection::open(&path).unwrap();
    let stored: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM session_marks WHERE session_id = 's2' AND kind = 'archived' AND marked_at > 0",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(stored, 1);
    assert_eq!(
        conn.query_row("SELECT COUNT(*) FROM session_marks", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        2
    );

    assert_eq!(
        marked(&store, SessionMark::Archived, &["s1", "not-marked"], false),
        1,
        "去掉一个改一行；没打过的不算"
    );
    assert_eq!(
        store.session_ids_marked(SessionMark::Archived).unwrap(),
        ["s2"]
            .into_iter()
            .map(String::from)
            .collect::<std::collections::HashSet<_>>()
    );
}

/// 这是一张「有标记的会话表」：同一个会话可以带着别的标记。去掉归档不动它身上的别的标记，
/// 读归档也读不到别的标记（以后会话上再加标记，就往这张表里加一种）。
#[test]
fn removing_the_archive_mark_leaves_other_marks_of_the_same_session_alone() {
    let (store, path, _dir) = temp_db();
    marked(&store, SessionMark::Archived, &["s1"], true);
    let conn = Connection::open(&path).unwrap();
    conn.execute(
        "INSERT INTO session_marks (session_id, kind, marked_at) VALUES ('s1', 'some-future-mark', 1)",
        [],
    )
    .unwrap();
    assert_eq!(
        store
            .session_ids_marked(SessionMark::Archived)
            .unwrap()
            .len(),
        1,
        "别的标记不混进归档里"
    );

    marked(&store, SessionMark::Archived, &["s1"], false);
    let left: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM session_marks WHERE session_id = 's1' AND kind = 'some-future-mark'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(left, 1, "去掉归档只去归档那一种");
}

// ── 任务行上的归档列 ─────────────────────────────────────────────────────

#[test]
fn task_archive_round_trip_without_touching_any_other_column() {
    let (store, _, _dir) = temp_db();
    for (id, status) in [
        ("t1", TaskStatus::Attention),
        ("t2", TaskStatus::Active),
        ("t3", TaskStatus::Done),
    ] {
        insert(&store, id, status);
    }
    assert!(archived_tasks(&store).is_empty(), "新任务都是没归档");

    assert_eq!(
        store
            .set_tasks_archived(["t1", "t3", "not-there"], true)
            .unwrap(),
        2,
        "任务不在了的那一条什么都不做"
    );
    assert_eq!(archived_tasks(&store), vec!["t1", "t3"]);
    assert_eq!(
        store.set_tasks_archived(["t1"], true).unwrap(),
        0,
        "已经归档的再归档不改行"
    );
    assert_eq!(
        store.set_tasks_archived(["t1", "t2"], false).unwrap(),
        1,
        "没归档的去归档不改行"
    );
    assert_eq!(archived_tasks(&store), vec!["t3"]);

    for (id, status) in [
        ("t1", TaskStatus::Attention),
        ("t2", TaskStatus::Active),
        ("t3", TaskStatus::Done),
    ] {
        assert_eq!(
            store.get_task(id).unwrap(),
            sample_task(id, status),
            "{id}：除了归档列，别的列一个字没动"
        );
    }
}

/// D35 甲：归档的任务不催人——「需要你处理」的数字、角标点进去的顺序、托盘的标题都不算它；
/// 这个数因此永远等于清单里那一组的行数。
#[test]
fn archived_tasks_do_not_count_as_attention() {
    let h = Harness::new();
    for (id, status) in [
        ("t1", TaskStatus::Attention),
        ("t2", TaskStatus::Attention),
        ("t3", TaskStatus::Active),
    ] {
        insert(&h.store, id, status);
    }
    assert_eq!(h.svc.attention_count().unwrap(), 2);
    assert_eq!(h.store.set_tasks_archived(["t1"], true).unwrap(), 1);
    assert_eq!(h.svc.attention_count().unwrap(), 1, "归档的不算");
    assert_eq!(h.svc.attention_tasks().unwrap(), vec!["t2".to_string()]);
    assert_eq!(
        h.svc.attention_titles().unwrap(),
        vec!["任务 t2".to_string()]
    );
    assert_eq!(
        h.store
            .count_unarchived_tasks_with_status(TaskStatus::Active)
            .unwrap(),
        1,
        "别的状态不受影响"
    );
    assert_eq!(h.store.set_tasks_archived(["t1"], false).unwrap(), 1);
    assert_eq!(h.svc.attention_count().unwrap(), 2, "取消归档就回来");
}

/// 任务清单照常列出归档的任务，每条带上归档了没有（界面据此收进「已归档」一组）。
#[test]
fn task_list_items_carry_the_archive_mark() {
    let h = Harness::new();
    for (id, status) in [
        ("t1", TaskStatus::Done),
        ("t2", TaskStatus::Active),
        ("t3", TaskStatus::Done),
    ] {
        insert(&h.store, id, status);
    }
    h.store.set_tasks_archived(["t1", "t3"], true).unwrap();
    let mut flags: Vec<(String, bool)> = h
        .svc
        .task_list_items()
        .unwrap()
        .into_iter()
        .map(|item| (item.task.id.clone(), item.archived))
        .collect();
    flags.sort();
    assert_eq!(
        flags,
        vec![
            ("t1".to_string(), true),
            ("t2".to_string(), false),
            ("t3".to_string(), true),
        ]
    );
    // 线上是摊平的：归档标记和任务字段在同一层
    let wire = serde_json::to_value(h.svc.task_list_items().unwrap().remove(0)).unwrap();
    assert!(
        wire.get("archived").is_some(),
        "archived 和任务字段在同一层"
    );
    assert!(wire.get("task").is_none());
}

// ── 进入「需要你处理」时自动去掉归档（D35 甲） ────────────────────────────

/// 任务从别的状态进入「需要你处理」：归档标记自动去掉，它自己回到「需要你处理」那一组。
/// 在别的状态之间改（包括改成已完成）：标记留着。
#[test]
fn entering_attention_clears_the_archive_mark() {
    let (store, _, _dir) = temp_db();
    for id in ["a", "b", "c"] {
        insert(&store, id, TaskStatus::Active);
    }
    store.set_tasks_archived(["a", "b", "c"], true).unwrap();

    move_to(&store, "a", TaskStatus::Attention, &[TaskStatus::Active]);
    assert_eq!(
        archived_tasks(&store),
        vec!["b", "c"],
        "进入「需要你处理」的清掉了"
    );

    move_to(&store, "b", TaskStatus::Done, &[TaskStatus::Active]);
    move_to(&store, "c", TaskStatus::Cancelled, &[TaskStatus::Active]);
    assert_eq!(
        archived_tasks(&store),
        vec!["b", "c"],
        "别的状态之间改，标记留着"
    );

    assert_eq!(
        store
            .count_unarchived_tasks_with_status(TaskStatus::Attention)
            .unwrap(),
        1,
        "回来的那个重新算进「需要你处理」"
    );
}

/// 归档的时候它已经在等人处理：留在归档里、不催人。人处理完它回到进行中，还在归档里；
/// 之后又需要人处理时，自己回来。
#[test]
fn archiving_a_task_that_already_needs_you_keeps_it_archived_until_it_needs_you_again() {
    let (store, _, _dir) = temp_db();
    insert(&store, "t", TaskStatus::Attention);
    store.set_tasks_archived(["t"], true).unwrap();

    // 还在「需要你处理」时再写这一行（别的字段变了、状态没变）：不清。手里这份带着改过的
    // 标题（v0.10.3 需求20 起整行覆盖不写名字）：状态照写，名字不被旧值冲掉。
    let mut task = store.get_task("t").unwrap();
    task.title = "改了标题".to_string();
    task.updated_at += 1;
    store
        .transition_task(&task, &[TaskStatus::Attention], None)
        .unwrap();
    assert_eq!(
        store.task_status("t").unwrap(),
        Some(TaskStatus::Attention),
        "这一行写上了"
    );
    assert_ne!(task.title, "任务 t", "手里的确是别的标题");
    assert_eq!(
        store.get_task("t").unwrap().title,
        "任务 t",
        "整行覆盖不碰名字（需求20）"
    );
    assert_eq!(archived_tasks(&store), vec!["t"], "状态没变，不清");
    assert_eq!(
        store
            .count_unarchived_tasks_with_status(TaskStatus::Attention)
            .unwrap(),
        0,
        "不催人"
    );

    // 人处理了：回到进行中，还在归档里
    move_to(&store, "t", TaskStatus::Active, &[TaskStatus::Attention]);
    assert_eq!(
        archived_tasks(&store),
        vec!["t"],
        "离开「需要你处理」不清归档"
    );

    // 之后又需要人处理：自己回来
    move_to(&store, "t", TaskStatus::Attention, &[TaskStatus::Active]);
    assert!(
        archived_tasks(&store).is_empty(),
        "又一次进入「需要你处理」，清掉了"
    );
}

/// 整行覆盖时手里的任务多半是更早读出来的（归档之前读的）：照着它写回去不会把人刚归档的冲掉，
/// 也不会把人刚改的新名字冲掉（v0.10.3 需求20 起名字不在整行覆盖里）。
#[test]
fn overwriting_the_whole_row_from_an_older_snapshot_keeps_the_archive_mark() {
    let (store, _, _dir) = temp_db();
    insert(&store, "t", TaskStatus::Active);
    let stale = store.get_task("t").unwrap();

    store.set_tasks_archived(["t"], true).unwrap();

    let mut stale = stale;
    stale.title = "按旧快照改的标题".to_string();
    stale.updated_at += 1;
    store
        .transition_task(&stale, &[TaskStatus::Active], None)
        .unwrap();
    assert_eq!(
        store.get_task("t").unwrap().title,
        "任务 t",
        "名字不照旧快照写（需求20）"
    );
    assert_eq!(archived_tasks(&store), vec!["t"], "归档没被旧快照冲掉");
}

/// 步骤带着注意标记落地、任务状态按步骤重算的那条路（巡检里最常走的一条）：同样清掉归档。
#[test]
fn a_task_that_needs_you_because_of_a_step_comes_back_from_the_archive() {
    let (store, path, _dir) = temp_db();
    insert(&store, "t", TaskStatus::Active);
    store
        .insert_step(&sample_step("t-s1", "t", StepStatus::Running))
        .unwrap();
    store.set_tasks_archived(["t"], true).unwrap();

    let mut step = store.get_step("t-s1").unwrap();
    step.attention = Attention::Blocked;
    store.update_step(&step).unwrap();
    let conn = Connection::open(&path).unwrap();
    refresh_task_status(&conn, "t", BASE_MS + 5).unwrap();

    assert_eq!(store.get_task("t").unwrap().status, TaskStatus::Attention);
    assert!(
        archived_tasks(&store).is_empty(),
        "按步骤重算出来「需要你处理」，归档清掉了"
    );

    // 步骤上的注意标记撤了、任务回到进行中：不再动归档（这时已经没有归档了，再归档一次看它留不留）
    store.set_tasks_archived(["t"], true).unwrap();
    let mut step = store.get_step("t-s1").unwrap();
    step.attention = Attention::None;
    step.updated_at = BASE_MS + 6;
    store.update_step(&step).unwrap();
    refresh_task_status(&conn, "t", BASE_MS + 7).unwrap();
    assert_eq!(store.get_task("t").unwrap().status, TaskStatus::Active);
    assert_eq!(archived_tasks(&store), vec!["t"], "回到进行中，归档留着");
}

// ── 档案库从第 8 版升到第 9 版 ──────────────────────────────────────────

fn table_counts(path: &std::path::Path) -> Vec<(&'static str, i64)> {
    let conn = Connection::open(path).unwrap();
    [
        "tasks",
        "steps",
        "events",
        "requests",
        "settings",
        "dispatcher_turns",
        "batches",
        "lead_sessions",
    ]
    .into_iter()
    .map(|table| (table, rows(&conn, table)))
    .collect()
}

/// 升级前后逐行对照任务行（不看新加的那一列）：号、标题、状态、几个时间列一个字不变。
fn task_rows(path: &std::path::Path) -> Vec<(String, String, String, i64, i64, Option<i64>)> {
    let conn = Connection::open(path).unwrap();
    let mut stmt = conn
        .prepare(
            "SELECT id, title, status, created_at, updated_at, finished_at FROM tasks ORDER BY id",
        )
        .unwrap();
    stmt.query_map([], |row| {
        Ok((
            row.get(0)?,
            row.get(1)?,
            row.get(2)?,
            row.get(3)?,
            row.get(4)?,
            row.get(5)?,
        ))
    })
    .unwrap()
    .map(|row| row.unwrap())
    .collect()
}

/// 升级：加一张有标记的会话表、任务表加「已归档」一列。存量任务、步骤、时间线、主任务会话的标记
/// 一条不少；存量任务都是「没归档」。再开一次不多不少。
#[test]
fn upgrading_from_v8_adds_the_table_and_the_column_without_touching_existing_rows() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("cc.db");
    {
        let store = Store::open(&path).unwrap();
        for (id, status) in [
            ("t1", TaskStatus::Attention),
            ("t2", TaskStatus::Done),
            ("t3", TaskStatus::Active),
        ] {
            insert(&store, id, status);
        }
        for id in ["t3-s1", "t3-s2"] {
            store
                .insert_step(&sample_step(id, "t3", StepStatus::Running))
                .unwrap();
        }
        store.set_task_dispatcher_session("t1", "lead-1").unwrap();
        // 退回 v8 的样子：没有有标记的会话表、任务表没有「已归档」这一列。
        Connection::open(&path)
            .unwrap()
            .execute_batch(
                "ALTER TABLE tasks DROP COLUMN archived;
                 DROP TABLE session_marks;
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
                 PRAGMA user_version = 8;",
            )
            .unwrap();
    }
    let before = table_counts(&path);
    let rows_before = task_rows(&path);
    assert!(
        before.iter().any(|(table, n)| *table == "tasks" && *n == 3),
        "升级前有三个任务"
    );
    assert!(
        rows_before
            .iter()
            .any(|(id, _, status, ..)| id == "t1" && status == "attention"),
        "升级前 t1 停在「需要你处理」（下面要核对升级没改它）"
    );

    let store = Store::open(&path).unwrap();
    let conn = Connection::open(&path).unwrap();
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, SCHEMA_VERSION);
    assert!(table_exists(&conn, "session_marks"), "有标记的会话表");
    assert!(
        column_exists(&conn, "tasks", "archived"),
        "任务表的「已归档」一列"
    );
    assert_eq!(table_counts(&path), before, "逐表行数不变");
    assert_eq!(task_rows(&path), rows_before, "任务行逐行不变");
    assert!(archived_tasks(&store).is_empty(), "存量任务都是没归档");
    assert!(store
        .session_ids_marked(SessionMark::Archived)
        .unwrap()
        .is_empty());
    assert_eq!(
        store
            .count_unarchived_tasks_with_status(TaskStatus::Attention)
            .unwrap(),
        1
    );
    assert!(
        store.is_marked_lead_session("lead-1").unwrap(),
        "主任务会话的标记还在"
    );
    assert_eq!(
        store.get_task("t2").unwrap(),
        sample_task("t2", TaskStatus::Done),
        "任务行原样"
    );

    // 升级之后打的标记，再开一次还在
    store.set_tasks_archived(["t2"], true).unwrap();
    marked(&store, SessionMark::Archived, &["lead-1"], true);
    drop(conn);
    drop(store);
    let again = Store::open(&path).unwrap();
    assert_eq!(archived_tasks(&again), vec!["t2"]);
    assert_eq!(
        again
            .session_ids_marked(SessionMark::Archived)
            .unwrap()
            .len(),
        1,
        "再开一次不多不少"
    );
}

/// 一级迁移做到一半失败（这一级先建了表、加列时撞上已有的列）：一句都不留，版本号不动；
/// 原因修好再开一次能升上去。
#[test]
fn a_failed_v9_upgrade_leaves_nothing_behind_and_the_next_open_succeeds() {
    let (store, path, _dir) = temp_db();
    insert(&store, "t1", TaskStatus::Active);
    drop(store);
    // 退回 v8，并且让 v9 的第二句撞车：任务表上已经有一列叫 archived。
    Connection::open(&path)
        .unwrap()
        .execute_batch(
            "DROP TABLE session_marks;
             ALTER TABLE tasks DROP COLUMN archived;
             ALTER TABLE tasks ADD COLUMN archived INTEGER NOT NULL DEFAULT 7;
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
             PRAGMA user_version = 8;",
        )
        .unwrap();

    let error = Store::open(&path).unwrap_err();
    assert!(error.contains("升级任务档案库到 v9 失败"), "{error}");
    {
        let conn = Connection::open(&path).unwrap();
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(version, 8, "版本号没动");
        assert!(
            !table_exists(&conn, "session_marks"),
            "建表那一句也回滚了，不留半截"
        );
    }

    // 原因修好（去掉撞车的那一列），再开一次：升到最新，数据都在。
    Connection::open(&path)
        .unwrap()
        .execute_batch("ALTER TABLE tasks DROP COLUMN archived;")
        .unwrap();
    let store = Store::open(&path).unwrap();
    let conn = Connection::open(&path).unwrap();
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, SCHEMA_VERSION);
    assert!(table_exists(&conn, "session_marks"));
    assert!(column_exists(&conn, "tasks", "archived"));
    assert_eq!(
        store.get_task("t1").unwrap(),
        sample_task("t1", TaskStatus::Active),
        "任务在"
    );
    assert!(archived_tasks(&store).is_empty());
}
