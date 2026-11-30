//! 状态守卫（D1）：异步结果落地的时刻，任务的现状才是准的。
//!
//! 等分派者回话的这几分钟里，人可能取消 / 删除了任务。方案、放弃、重新分派这些
//! 「从异步结果写回任务行」的路径必须先比较任务此刻的状态再写：只有还在分派中的
//! 任务才能接方案；取消了的、删了的，什么都不写。取消之后也不再为它去问分派者、
//! 不写时间线、不留分派者对话。

use std::time::{Duration, Instant};

use super::support::*;
use crate::command_center::model::*;

const ONE_STEP: &str = "写接口";

fn one_step() -> String {
    plan(&[("s1", ONE_STEP, PROJECT_A, &[])])
}

/// 最多等 `ms`：条件成立提前返回，等到头返回 `false`。给「修复前会发生、修复后
/// 不该发生」的事留出时间（比如取消之后引擎又去问了一次分派者）。
async fn up_to(ms: u64, mut cond: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + Duration::from_millis(ms);
    loop {
        if cond() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// 某张表里属于一个任务的行数（查孤儿行用）。
fn rows_for(h: &Harness, table: &str, task_id: &str) -> i64 {
    let conn = rusqlite::Connection::open(h.store.db_path()).expect("打开档案库");
    let column = if table == "tasks" { "id" } else { "task_id" };
    conn.query_row(
        &format!("SELECT COUNT(*) FROM {table} WHERE {column} = ?1"),
        [&task_id],
        |r| r.get(0),
    )
    .expect("数行")
}

fn emitted(h: &Harness) -> usize {
    h.events.lock().unwrap_or_else(|e| e.into_inner()).len()
}

/// 让分派者回一份（可能是垃圾的）话并正常结束；返回放行给界面的事件数。
fn dispatcher_says(h: &Harness, key: &str, text: &str) -> usize {
    h.push(key, vec![text_event(text), complete_event()]).len()
}

// ── 方案落地 ────────────────────────────────────────────────────────────

#[tokio::test]
async fn a_plan_landing_after_the_task_was_cancelled_is_discarded() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    let key = h.dispatcher_key(1).await; // 分派者正在想

    h.svc.cancel_task(&task.id).await.unwrap();
    assert_eq!(h.task(&task.id).status, TaskStatus::Cancelled);
    let emitted_at_cancel = emitted(&h);

    // 方案这才到。修复前：回音没人接（追踪已撤），引擎会再问一次分派者，第二次的
    // 方案落了地——任务被复活。这里顺手把第二次的方案也给了，好让「落地」真的发生。
    dispatcher_says(&h, &key, &one_step());
    let asked_again = up_to(3000, || h.dispatcher_calls() > 1).await;
    if asked_again {
        h.dispatcher_reply(2, &one_step()).await;
    }
    h.settle().await;

    assert_eq!(
        h.task(&task.id).status,
        TaskStatus::Cancelled,
        "取消了的任务不能被方案复活"
    );
    assert!(h.steps(&task.id).is_empty(), "方案没有落地");
    assert!(
        !asked_again,
        "取消之后不再去问分派者（问了 {} 次）",
        h.dispatcher_calls()
    );
    assert!(h.executor_sends().is_empty());
    assert_eq!(emitted(&h), emitted_at_cancel, "取消之后不再为它发事件");
    assert!(
        h.store
            .list_events(&task.id, None)
            .unwrap()
            .iter()
            .all(|e| !e.kind.starts_with("plan_")),
        "时间线里没有方案相关的事件"
    );
}

#[tokio::test]
async fn a_plan_landing_after_the_task_was_deleted_cannot_bring_it_back() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    let key = h.dispatcher_key(1).await;

    h.svc.cancel_task(&task.id).await.unwrap();
    h.svc.delete_task(&task.id).unwrap();
    assert!(h.store.get_task(&task.id).is_err());
    let emitted_at_delete = emitted(&h);

    dispatcher_says(&h, &key, &one_step());
    let asked_again = up_to(3000, || h.dispatcher_calls() > 1).await;
    if asked_again {
        h.dispatcher_reply(2, &one_step()).await;
    }
    h.settle().await;

    assert!(
        h.store.get_task(&task.id).is_err(),
        "删掉的任务不能被方案复活（现在是 {:?}）",
        h.store.get_task(&task.id).map(|t| t.status)
    );
    for table in ["steps", "events", "dispatcher_turns", "requests"] {
        assert_eq!(rows_for(&h, table, &task.id), 0, "{table} 不留孤儿行");
    }
    assert!(!asked_again, "删除之后不再去问分派者");
    assert!(!h.svc.is_tracked(&key), "在途的分派者会话不再归指挥台管");
    assert_eq!(emitted(&h), emitted_at_delete, "删除之后不再为它发事件");
}

// ── 放弃（分派者连续给不出方案） ─────────────────────────────────────────

#[tokio::test]
async fn giving_up_after_the_task_was_deleted_does_not_bring_it_back() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    // 第一次给的不是方案：引擎会带着纠正说明再问（第 2 次）。
    h.dispatcher_reply(1, "这不是方案").await;
    let key = h.dispatcher_key(2).await;

    h.svc.cancel_task(&task.id).await.unwrap();
    h.svc.delete_task(&task.id).unwrap();

    dispatcher_says(&h, &key, "还是不是方案");
    // 修复前引擎还会再问第 3 次；答它，让「放弃」收场真的发生。
    let asked_again = up_to(3000, || h.dispatcher_calls() > 2).await;
    if asked_again {
        h.dispatcher_reply(3, "仍不是方案").await;
    }
    h.settle().await;

    assert!(
        h.store.get_task(&task.id).is_err(),
        "「放弃」收场不能把删掉的任务写回来"
    );
    assert!(!asked_again, "删除之后不再去问分派者");
    for table in ["steps", "events", "dispatcher_turns"] {
        assert_eq!(rows_for(&h, table, &task.id), 0, "{table} 不留孤儿行");
    }
}

#[tokio::test]
async fn giving_up_after_the_task_was_cancelled_leaves_it_cancelled() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatcher_reply(1, "这不是方案").await;
    let key = h.dispatcher_key(2).await;

    h.svc.cancel_task(&task.id).await.unwrap();
    let emitted_at_cancel = emitted(&h);

    dispatcher_says(&h, &key, "还是不是方案");
    let asked_again = up_to(3000, || h.dispatcher_calls() > 2).await;
    if asked_again {
        h.dispatcher_reply(3, "仍不是方案").await;
    }
    h.settle().await;

    let now = h.task(&task.id);
    assert_eq!(now.status, TaskStatus::Cancelled, "不能被改回「需要处理」");
    assert!(now.finished_at.is_some());
    assert_eq!(emitted(&h), emitted_at_cancel, "取消之后不再为它发事件");
}

// ── 重新分派 ────────────────────────────────────────────────────────────

#[tokio::test]
async fn a_replan_landing_after_the_task_was_cancelled_is_discarded() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(&task.id, &one_step()).await;
    h.tick().await;
    assert_eq!(h.step(&task.id, ONE_STEP).status, StepStatus::Running);
    let replan = spawn_replan(&h, &task.id, "接口写完后加一步评审");
    let key = h.dispatcher_key(2).await;

    h.svc.cancel_task(&task.id).await.unwrap();
    let emitted_at_cancel = emitted(&h);

    let new_plan = plan(&[
        ("s1", ONE_STEP, PROJECT_A, &[]),
        ("s2", "代码评审", PROJECT_A, &["s1"]),
    ]);
    dispatcher_says(&h, &key, &new_plan);
    let asked_again = up_to(3000, || h.dispatcher_calls() > 2).await;
    if asked_again {
        h.dispatcher_reply(3, &new_plan).await;
    }
    let _ = replan.await;
    h.settle().await;

    let now = h.task(&task.id);
    assert_eq!(
        now.status,
        TaskStatus::Cancelled,
        "取消了的任务不能被改写方案复活"
    );
    assert!(now.finished_at.is_some());
    let steps = h.steps(&task.id);
    assert_eq!(steps.len(), 1, "新方案没有落地");
    assert_eq!(steps[0].status, StepStatus::Cancelled);
    assert!(!asked_again, "取消之后不再去问分派者");
    assert_eq!(emitted(&h), emitted_at_cancel);
}

/// 在后台发起重新分派（它要等分派者回话），返回可等待的句柄。
fn spawn_replan(
    h: &Harness,
    task_id: &str,
    instruction: &str,
) -> tokio::task::JoinHandle<Result<Task, String>> {
    let me = h.svc.clone();
    let task_id = task_id.to_string();
    let instruction = instruction.to_string();
    tokio::spawn(async move { me.replan_task(&task_id, &instruction).await })
}
