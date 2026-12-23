//! 任务分组（v0.10.3 需求19）：档案库 v12 的分组表与任务上的分组列、建 / 改名 / 删除 / 上下限、
//! 任务进出分组（一个任务只在一个分组里）、删除分组不删任务、整行覆盖不冲掉分组、
//! 关掉重开与备份副本里的分组，以及「从 v11 升上来」的迁移。

use std::collections::HashMap;

use rusqlite::Connection;

use super::support::{now, sample_task, temp_db, Harness};
use crate::command_center::model::*;
use crate::command_center::schema::SCHEMA_VERSION;
use crate::command_center::store::Store;
use crate::command_center::task_groups::{ERR_GROUP_LIMIT, TASK_GROUP_LIMIT};

fn insert(store: &Store, id: &str, status: TaskStatus) {
    store
        .insert_task(&sample_task(id, status), &TaskContext::default())
        .unwrap();
}

fn group_ids(store: &Store) -> Vec<String> {
    store
        .list_task_groups()
        .unwrap()
        .into_iter()
        .map(|g| g.id)
        .collect()
}

fn groups_of(store: &Store) -> Vec<(String, String)> {
    store
        .task_group_ids()
        .unwrap()
        .into_iter()
        .collect::<Vec<_>>()
        .into_iter()
        .map(|(task, group)| (task, group))
        .collect()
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

// ── 分组表：建、排、上限、改名 ──────────────────────────────────────────

/// 建了按建的先后排（同毫秒按落库先后）；空白名字存不了；超长截到 40；建满 5 个再建报上限。
#[test]
fn groups_round_trip_in_creation_order_with_blank_and_limit_rules() {
    assert_eq!(TASK_GROUP_LIMIT, 5, "上限就是你定的 5 个");
    let (store, _, _dir) = temp_db();
    let g1 = store.create_task_group("第一组", now()).unwrap();
    let g2 = store.create_task_group("第二组", now()).unwrap();
    // 同一毫秒建的也按落库先后排。
    assert_eq!(group_ids(&store), vec![g1.id.clone(), g2.id.clone()]);

    assert!(
        store.create_task_group("   ", now()).is_err(),
        "空白名字存不了"
    );
    let long = store.create_task_group(&"长".repeat(50), now()).unwrap();
    assert_eq!(long.name.chars().count(), 40, "超长截到 40");

    for n in 4..=5 {
        store.create_task_group(&format!("第{n}组"), now()).unwrap();
    }
    assert_eq!(group_ids(&store).len(), TASK_GROUP_LIMIT);
    let error = store.create_task_group("第六组", now()).unwrap_err();
    assert!(error.starts_with(ERR_GROUP_LIMIT), "第 6 个报上限：{error}");

    let renamed = store.rename_task_group(&g1.id, "改过的名字").unwrap();
    assert_eq!(renamed.name, "改过的名字");
    let listed = store.list_task_groups().unwrap();
    assert_eq!(listed[0].name, "改过的名字", "改的名字读回来");
    assert_eq!(listed[0].created_at, g1.created_at, "改名不动建的先后");
    assert!(store.rename_task_group("not-there", "没有的组").is_err());
}

// ── 任务进出分组 ────────────────────────────────────────────────────────

/// 加入、挪走、移出；清单行带上分组号（摊平的，和归档标记同一层）；分组不存在 / 任务不存在报错。
#[test]
fn tasks_join_move_and_leave_groups_and_the_list_row_carries_it() {
    let h = Harness::new();
    insert(&h.store, "t1", TaskStatus::Active);
    insert(&h.store, "t2", TaskStatus::Done);
    let g1 = h.store.create_task_group("甲组", now()).unwrap();
    let g2 = h.store.create_task_group("乙组", now()).unwrap();

    h.store.set_task_group("t1", Some(&g1.id)).unwrap();
    let mut ids: HashMap<String, String> = h.store.task_group_ids().unwrap();
    assert_eq!(ids.get("t1").map(String::as_str), Some(g1.id.as_str()));
    assert!(!ids.contains_key("t2"), "没进分组的任务没有分组列的值");

    // 清单行摊平带上分组号；线上层没有嵌套的 task。
    let wire = serde_json::to_value(h.svc.task_list_items().unwrap().remove(0)).unwrap();
    assert!(
        wire.get("group_id").is_some(),
        "group_id 和任务字段在同一层"
    );
    assert!(wire.get("task").is_none());

    // 挪到另一个分组：从原来的里出来、进了新的（一个任务只在一个分组里）。
    h.store.set_task_group("t1", Some(&g2.id)).unwrap();
    ids = h.store.task_group_ids().unwrap();
    assert_eq!(ids.len(), 1, "只在一个分组里");
    assert_eq!(ids.get("t1").map(String::as_str), Some(g2.id.as_str()));

    // 移出分组。
    h.store.set_task_group("t1", None).unwrap();
    assert!(h.store.task_group_ids().unwrap().is_empty());

    assert!(
        h.store.set_task_group("t1", Some("not-there")).is_err(),
        "分组不存在"
    );
    assert!(
        h.store.set_task_group("not-there", Some(&g1.id)).is_err(),
        "任务不存在"
    );
    assert!(h.store.set_task_group("not-there", None).is_err());
}

/// 删除分组不删任务：任务回到普通列表（分组列清空），任务行原样。
#[test]
fn deleting_a_group_releases_its_tasks_without_touching_them() {
    let (store, _, _dir) = temp_db();
    insert(&store, "t1", TaskStatus::Active);
    let g = store.create_task_group("要删的组", now()).unwrap();
    store.set_task_group("t1", Some(&g.id)).unwrap();

    store.delete_task_group(&g.id).unwrap();
    assert!(group_ids(&store).is_empty());
    assert!(groups_of(&store).is_empty(), "任务回到普通列表");
    assert_eq!(
        store.get_task("t1").unwrap(),
        sample_task("t1", TaskStatus::Active),
        "任务一个字没动"
    );
    assert!(
        store.delete_task_group(&g.id).is_err(),
        "再删一次报「分组不在了」"
    );
    assert!(store.delete_task_group("not-there").is_err());
}

// ── 不被别的写入冲掉 ────────────────────────────────────────────────────

/// 整行覆盖（状态变化的唯一写点）手里多半是更早读出来的快照：照着写回去不冲掉人刚设的分组。
#[test]
fn overwriting_the_whole_row_from_an_older_snapshot_keeps_the_group() {
    let (store, _, _dir) = temp_db();
    insert(&store, "t", TaskStatus::Active);
    let stale = store.get_task("t").unwrap();
    let g = store.create_task_group("常看", now()).unwrap();
    store.set_task_group("t", Some(&g.id)).unwrap();

    let mut stale = stale;
    stale.status = TaskStatus::Done;
    stale.updated_at += 1;
    store
        .transition_task(&stale, &[TaskStatus::Active], None)
        .unwrap();
    assert_eq!(
        store.task_status("t").unwrap(),
        Some(TaskStatus::Done),
        "状态照写"
    );
    assert_eq!(
        store.task_group_ids().unwrap().get("t").map(String::as_str),
        Some(g.id.as_str()),
        "分组没被旧快照冲掉"
    );
}

// ── 关掉重开、备份副本 ──────────────────────────────────────────────────

/// 关掉重开：分组、先后顺序、任务归属都还在；把库文件复制一份（备份 / 恢复的口径），副本打开也在。
#[test]
fn groups_survive_reopen_and_a_backup_copy() {
    let (store, path, _dir) = temp_db();
    insert(&store, "t1", TaskStatus::Active);
    let _g1 = store.create_task_group("先建的", now()).unwrap();
    let g2 = store.create_task_group("后建的", now()).unwrap();
    store.set_task_group("t1", Some(&g2.id)).unwrap();
    let expected_groups: Vec<(String, String)> = store
        .list_task_groups()
        .unwrap()
        .into_iter()
        .map(|g| (g.id, g.name))
        .collect();
    drop(store);

    let reopened = Store::open(&path).unwrap();
    let got: Vec<(String, String)> = reopened
        .list_task_groups()
        .unwrap()
        .into_iter()
        .map(|g| (g.id, g.name))
        .collect();
    assert_eq!(got, expected_groups, "重开后分组与先后顺序都在");
    assert_eq!(
        reopened
            .task_group_ids()
            .unwrap()
            .get("t1")
            .map(String::as_str),
        Some(g2.id.as_str()),
        "任务的归属还在"
    );

    // 备份 / 恢复：把库文件整个复制一份，副本打开照读。
    let backup = path.with_extension("backup.db");
    std::fs::copy(&path, &backup).unwrap();
    let restored = Store::open(&backup).unwrap();
    let restored_groups: Vec<(String, String)> = restored
        .list_task_groups()
        .unwrap()
        .into_iter()
        .map(|g| (g.id, g.name))
        .collect();
    assert_eq!(restored_groups, expected_groups, "备份副本里分组都在");
    assert_eq!(
        restored
            .task_group_ids()
            .unwrap()
            .get("t1")
            .map(String::as_str),
        Some(g2.id.as_str()),
        "备份副本里任务的归属也在"
    );
}

// ── 档案库从第 11 版升到第 12 版 ────────────────────────────────────────

/// 升级：加一张分组表、任务表原地加「属于哪个分组」一列。存量任务、步骤、时间线一条不少；
/// 存量任务都不在分组里；升级之后建的分组，再开一次还在。
#[test]
fn upgrading_from_v11_adds_the_table_and_the_column_without_touching_existing_rows() {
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
        store.set_task_dispatcher_session("t1", "lead-1").unwrap();
        // 退回 v11 的样子：没有分组表、任务表没有「属于哪个分组」这一列。
        Connection::open(&path)
            .unwrap()
            .execute_batch(
                "ALTER TABLE tasks DROP COLUMN group_id;
                 ALTER TABLE steps DROP COLUMN session_from;
                 DROP TABLE task_groups;
             ALTER TABLE steps DROP COLUMN role_tag;
             DROP TABLE IF EXISTS agent_task_records;
             DROP TABLE IF EXISTS agent_tags;
                 PRAGMA user_version = 11;",
            )
            .unwrap();
    }
    let before: Vec<(String, String, String)> = {
        let conn = Connection::open(&path).unwrap();
        let mut stmt = conn
            .prepare("SELECT id, title, status FROM tasks ORDER BY id")
            .unwrap();
        stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .unwrap()
            .map(|r| r.unwrap())
            .collect()
    };

    let store = Store::open(&path).unwrap();
    let conn = Connection::open(&path).unwrap();
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, SCHEMA_VERSION);
    assert!(table_exists(&conn, "task_groups"), "分组表");
    assert!(column_exists(&conn, "tasks", "group_id"), "任务表的分组列");
    let after: Vec<(String, String, String)> = {
        let conn = Connection::open(&path).unwrap();
        let mut stmt = conn
            .prepare("SELECT id, title, status FROM tasks ORDER BY id")
            .unwrap();
        stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .unwrap()
            .map(|r| r.unwrap())
            .collect()
    };
    assert_eq!(after, before, "任务行逐行不变");
    assert!(store.list_task_groups().unwrap().is_empty(), "存量没有分组");
    assert!(
        store.task_group_ids().unwrap().is_empty(),
        "存量任务都不在分组里"
    );
    assert!(
        store.is_marked_lead_session("lead-1").unwrap(),
        "主任务会话的标记还在"
    );

    // 升级之后建的分组与归属，再开一次还在。
    let g = store.create_task_group("升级后建的", now()).unwrap();
    store.set_task_group("t3", Some(&g.id)).unwrap();
    drop(conn);
    drop(store);
    let again = Store::open(&path).unwrap();
    assert_eq!(
        again.list_task_groups().unwrap()[0].name,
        "升级后建的",
        "再开一次不多不少"
    );
    assert_eq!(
        again
            .task_group_ids()
            .unwrap()
            .get("t3")
            .map(String::as_str),
        Some(g.id.as_str())
    );
}

/// 一级迁移做到一半失败（任务表上先有一列叫 group_id 撞车）：一句都不留，版本号不动；
/// 原因修好再开一次能升上去。
#[test]
fn a_failed_v12_upgrade_leaves_nothing_behind_and_the_next_open_succeeds() {
    let (store, path, _dir) = temp_db();
    insert(&store, "t1", TaskStatus::Active);
    drop(store);
    // 退回 v11，并且让 v12 的第二句撞车：任务表上已经有一列叫 group_id。
    Connection::open(&path)
        .unwrap()
        .execute_batch(
            "ALTER TABLE steps DROP COLUMN session_from;
             DROP TABLE task_groups;
             ALTER TABLE tasks DROP COLUMN group_id;
             ALTER TABLE tasks ADD COLUMN group_id TEXT;
             ALTER TABLE steps DROP COLUMN role_tag;
             DROP TABLE IF EXISTS agent_task_records;
             DROP TABLE IF EXISTS agent_tags;
             PRAGMA user_version = 11;",
        )
        .unwrap();

    let error = Store::open(&path).unwrap_err();
    assert!(error.contains("升级任务档案库到 v12 失败"), "{error}");
    {
        let conn = Connection::open(&path).unwrap();
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(version, 11, "版本号没动");
        assert!(
            !table_exists(&conn, "task_groups"),
            "建表那一句也回滚了，不留半截"
        );
    }

    // 原因修好（去掉撞车的那一列），再开一次：升到最新，数据都在。
    Connection::open(&path)
        .unwrap()
        .execute_batch("ALTER TABLE tasks DROP COLUMN group_id;")
        .unwrap();
    let store = Store::open(&path).unwrap();
    let conn = Connection::open(&path).unwrap();
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, SCHEMA_VERSION);
    assert!(table_exists(&conn, "task_groups"));
    assert!(column_exists(&conn, "tasks", "group_id"));
    assert_eq!(
        store.get_task("t1").unwrap(),
        sample_task("t1", TaskStatus::Active),
        "任务在"
    );
    assert!(store.list_task_groups().unwrap().is_empty());
}
