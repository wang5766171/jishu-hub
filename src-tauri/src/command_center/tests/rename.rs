//! 任务改名（v0.10.3 需求20）：改名命令只写名字这一列；状态变化的整行覆盖（旧快照）
//! 不把新名字冲回去；首版方案落地只在人没改过名时才用方案里的标题；空白的名字存不了、
//! 过长截 40 字。

use super::support::{now, sample_step, sample_task, temp_db};
use crate::command_center::model::*;
use crate::command_center::plan_revisions::NewPlanRevision;
use crate::command_center::store::Store;
use crate::command_center::task_state::sanitize_task_title;

/// 建一条任务，title 就是按 goal 重算的初始标题（和真实建任务一致：建任务时标题从目标
/// 第一行截出来）。返回（任务, 初始标题）。
fn insert_with_initial_title(store: &Store, id: &str, goal: &str) -> (Task, String) {
    let mut task = sample_task(id, TaskStatus::Pending);
    task.goal = goal.to_string();
    task.title = initial_task_title(goal);
    let initial = task.title.clone();
    store.insert_task(&task, &TaskContext::default()).unwrap();
    (task, initial)
}

/// 首版方案落地（引擎 `apply_initial_plan` 的调用形状：一个事务里写步骤 + 任务行 + 方案标题）。
/// `plan_title` 是方案里写的标题；`from` 是「比较后再写」认的此刻状态。
fn land_initial_plan(store: &Store, task: &Task, plan_title: Option<&str>) {
    let step = sample_step(&format!("{}-s1", task.id), &task.id, StepStatus::Queued);
    let revision = NewPlanRevision {
        source: crate::command_center::plan_revisions::SOURCE_INITIAL,
        actor: crate::command_center::plan_revisions::ACTOR_LEAD,
        reason: None,
        summary: "初次出方案，共 1 步".to_string(),
        plan_json: "[]".to_string(),
        settings_json: None,
    };
    let written = store
        .apply_plan(
            task,
            &[step],
            &[],
            &[],
            &[],
            &[],
            Some(&revision),
            &[TaskStatus::Pending],
            plan_title,
        )
        .unwrap();
    assert!(written.is_some(), "方案落地成功（任务还在 Pending）");
}

/// 改名落库：名字变了、别的列都没动；再改回初始标题也不挑（改名的自由）。
#[test]
fn rename_writes_only_the_title_column() {
    let (store, path, _dir) = temp_db();
    let (task, initial) = insert_with_initial_title(&store, "t1", "把报告写完\n第二行不算");
    assert_eq!(initial, "把报告写完", "初始标题取目标第一行");

    store.set_task_title("t1", "改成支架", now() + 1).unwrap();
    let after = store.get_task("t1").unwrap();
    assert_eq!(after.title, "改成支架");
    assert_eq!(after.goal, task.goal, "目标不动");
    assert_eq!(after.status, task.status, "状态不动");
    assert_eq!(after.tier, task.tier, "审批档不动");
    assert_eq!(after.dispatcher_agent_id, task.dispatcher_agent_id);
    assert_eq!(after.plan_confirmed, task.plan_confirmed);
    assert_eq!(after.updated_at, now() + 1, "更新时间跟着动");
    // 落库核对：库里只有 title 这一列变了（对着同一个连接再读一遍原始行）。
    let conn = rusqlite::Connection::open(&path).unwrap();
    let (title, goal, status): (String, String, String) = conn
        .query_row(
            "SELECT title, goal, status FROM tasks WHERE id = 't1'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!(
        (title.as_str(), goal.as_str(), status.as_str()),
        ("改成支架", task.goal.as_str(), task.status.as_str())
    );

    // 任务不在了：什么都不写，返回 false（没有 upsert，删掉的任务不会被写回来）。
    assert!(!store.set_task_title("gone", "名字", now() + 2).unwrap());
}

/// 核心回归（当年审批档 / 会话号被冲的同一片）：改名之后任务接着跑，带旧快照的
/// 状态变化（整行覆盖）不把新名字冲回旧名。
#[test]
fn status_transition_does_not_clobber_renamed_title() {
    let (store, _path, _dir) = temp_db();
    let (task, _initial) = insert_with_initial_title(&store, "t2", "整理归档");
    // 方案落地前（建任务的下一拍）人改了名；引擎手里的还是改名前的快照。
    store.set_task_title("t2", "我改的名字", now() + 1).unwrap();
    let mut stale = store.get_task("t2").unwrap();
    stale.title = task.title.clone(); // 旧快照里的旧名字
    stale.status = TaskStatus::Dispatching;
    stale.updated_at += 1;
    store
        .transition_task(&stale, &[TaskStatus::Pending], None)
        .unwrap();
    assert_eq!(
        store.task_status("t2").unwrap(),
        Some(TaskStatus::Dispatching)
    );
    let after = store.get_task("t2").unwrap();
    assert_eq!(after.title, "我改的名字", "整行覆盖不碰名字这一列");
    assert_eq!(after.status, TaskStatus::Dispatching, "状态照写");
}

/// 首版方案落地：人没改过名的任务用方案里的标题；改过的保留人改的名字。
#[test]
fn initial_plan_titles_untouched_tasks_and_keeps_renamed_ones() {
    let (store, _path, _dir) = temp_db();
    // 没改过名的：方案标题写进去。
    let (fresh, _initial) = insert_with_initial_title(&store, "t3", "写季度总结");
    let mut landing = fresh.clone();
    landing.status = TaskStatus::Confirming;
    landing.updated_at = now() + 1;
    land_initial_plan(&store, &landing, Some("分派者起的方案标题"));
    assert_eq!(
        store.get_task("t3").unwrap().title,
        "分派者起的方案标题",
        "没改过名：方案标题落进去"
    );

    // 改过名的（分派进行中改的——方案落地用的还是改之前的快照）：方案标题不写。
    let (renamed, _initial) = insert_with_initial_title(&store, "t4", "搭脚手架");
    store.set_task_title("t4", "我叫它底座", now() + 1).unwrap();
    let mut landing2 = renamed.clone();
    landing2.status = TaskStatus::Confirming;
    landing2.updated_at = now() + 2;
    land_initial_plan(&store, &landing2, Some("分派者起的方案标题"));
    assert_eq!(
        store.get_task("t4").unwrap().title,
        "我叫它底座",
        "改过名：方案落地不盖"
    );

    // 方案落地同时把状态带过去（同一事务里的整行覆盖照旧工作）。
    assert_eq!(
        store.task_status("t4").unwrap(),
        Some(TaskStatus::Confirming)
    );
}

/// 名字的口径：首尾空白剪掉；剪完空白（或本来就是空）存不了；超过 40 个字截到 40。
#[test]
fn title_sanitize_rejects_blank_and_truncates_to_forty() {
    assert_eq!(sanitize_task_title("  两边空格  ").unwrap(), "两边空格");
    assert!(sanitize_task_title("").is_err(), "空名字存不了");
    assert!(sanitize_task_title("   ").is_err(), "只有空格的名字存不了");
    let long = "字".repeat(50);
    assert_eq!(
        sanitize_task_title(&long).unwrap().chars().count(),
        40,
        "超长截 40"
    );
    assert_eq!(sanitize_task_title("正好").unwrap(), "正好");
}
