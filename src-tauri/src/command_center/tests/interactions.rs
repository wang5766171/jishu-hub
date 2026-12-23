//! 往来记录的落库（v0.10.3 需求2 前半，档案库 v13 的 `interactions` 表）：落一条带 id、补结果、
//! 按任务升序读；迁移后表就在。卡片的合成在 `interaction_cards.rs` 那份测。

use rusqlite::Connection;

use super::support::{sample_task, temp_db, BASE_MS};
use crate::command_center::interactions::{
    InteractionDirection, InteractionKind, InteractionResultState, NewInteraction,
};
use crate::command_center::model::*;
use crate::command_center::schema::SCHEMA_VERSION;
use crate::command_center::store::Store;

fn dispatch(task_id: &str) -> NewInteraction {
    NewInteraction::without_result(
        task_id,
        Some("t1-s1"),
        Some(1),
        InteractionDirection::ToExecutor,
        InteractionKind::Message,
        "dispatch",
        Some("codex"),
        "派活（第 1 步）",
        "把登录页做好",
    )
}

#[test]
fn record_finish_and_list_roundtrip() {
    let (store, _path, _dir) = temp_db();
    store
        .insert_task(
            &sample_task("t1", TaskStatus::Active),
            &TaskContext::default(),
        )
        .unwrap();
    // 落两条（消息 + 受理中的调度动作），读出来按落库先后、字段都在。
    let first = store.record_interaction(&dispatch("t1"), BASE_MS).unwrap();
    assert_eq!(first.id, 1, "自增号从 1 起");
    assert_eq!(first.direction, InteractionDirection::ToExecutor);
    assert_eq!(first.kind, InteractionKind::Message);
    assert_eq!(first.step_no, Some(1));
    assert_eq!(first.counterpart.as_deref(), Some("codex"));
    assert!(first.result.is_none(), "消息类往来没有结果");

    let second = store
        .record_interaction(
            &NewInteraction::pending(
                "t1",
                Some("t1-s1"),
                Some(1),
                InteractionDirection::ToExecutor,
                InteractionKind::Tool,
                "scheduling",
                Some("codex"),
                "第 1 步：跳过",
                "不要做了",
            ),
            BASE_MS + 5,
        )
        .unwrap();
    assert_eq!(
        second.result.as_ref().map(|r| r.state),
        Some(InteractionResultState::Pending),
        "调度动作族落卡先记受理中"
    );

    // 补结果：成了带结果一句；读出来状态与结果都在。
    store
        .finish_interaction(second.id, InteractionResultState::Ok, "已跳过这一步")
        .unwrap();

    let listed = store.list_interactions("t1").unwrap();
    assert_eq!(listed.len(), 2, "按落库先后读");
    assert_eq!(listed[0].summary, "派活（第 1 步）");
    assert_eq!(
        listed[1].result.as_ref().unwrap().state,
        InteractionResultState::Ok
    );
    assert_eq!(listed[1].result.as_ref().unwrap().note, "已跳过这一步");
    // 别的任务的往来不串。
    store
        .insert_task(
            &sample_task("t2", TaskStatus::Active),
            &TaskContext::default(),
        )
        .unwrap();
    assert!(store.list_interactions("t2").unwrap().is_empty());
}

#[test]
fn v13_migration_adds_the_interactions_table_and_keeps_older_data() {
    let (store, path, _dir) = temp_db();
    store
        .insert_task(
            &sample_task("t1", TaskStatus::Active),
            &TaskContext::default(),
        )
        .unwrap();
    // 退回 v12 的样子（v13 的往来表去掉），再开一次：表回来、存量任务都在。
    {
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "ALTER TABLE steps DROP COLUMN session_from; DROP TABLE interactions;  ALTER TABLE steps DROP COLUMN role_tag; DROP TABLE IF EXISTS agent_task_records; DROP TABLE IF EXISTS agent_tags; PRAGMA user_version = 12;",
        )
            .unwrap();
    }
    let reopened = Store::open(&path).unwrap();
    let conn = Connection::open(&path).unwrap();
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, SCHEMA_VERSION);
    let table: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'interactions'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!(table > 0, "v13 的往来表回来了");
    assert_eq!(reopened.list_tasks().unwrap().len(), 1, "存量任务都在");
    // 迁移后的库照常落卡。
    reopened
        .record_interaction(&dispatch("t1"), BASE_MS)
        .unwrap();
    assert_eq!(reopened.list_interactions("t1").unwrap().len(), 1);
}

// ── 动作受理时判前置（v0.10.3 需求2，02 文末「补充」）─────────────────────────────

use super::support::Harness;
use crate::command_center::talk::TalkAction;

#[tokio::test]
async fn add_batch_is_rejected_at_receipt_while_the_task_is_still_running() {
    // 受理就判：任务还在进行中，「安排下一批」不受理，当场回一句能换路的原因——
    // 不让它拿着成功口吻的回执去向用户宣布一个不会发生的安排（12-23 夜的实测）。
    let h = Harness::new();
    let (task, _step, _key) = h.start_single(Tier::FullAuto).await;
    let task_id = task.id;
    let outcome = h
        .svc
        .clone()
        .land_handed_add_batch_tool(
            "session-x",
            &task_id,
            TalkAction::AddBatch {
                instruction: "再安排一批".into(),
            },
        )
        .await;
    let error = outcome.unwrap_err();
    assert!(error.contains("没有交上"), "{error}");
    assert!(error.contains("任务还在进行中"), "{error}");
    assert!(
        error.contains("replan / edit_step"),
        "能换路的原因：{error}"
    );
    // 时间线照实记；卡片记失败及原因。
    let failed = h
        .events
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .any(|event| event.kind == "talk_action_failed");
    assert!(failed, "时间线记一条");
    let listed = h.store.list_interactions(&task_id).unwrap();
    let record = listed
        .iter()
        .find(|record| record.detail == "add_batch")
        .expect("安排下一批的失败卡在（派活卡是发起流程落的那张）");
    assert_eq!(
        record.result.as_ref().unwrap().state,
        InteractionResultState::Failed
    );
    assert!(record
        .result
        .as_ref()
        .unwrap()
        .note
        .contains("任务还在进行中"));
}

#[tokio::test]
async fn add_batch_on_a_settled_task_is_accepted_and_lands_a_pending_card_later() {
    // 任务走完（已完成）：受理过，回执照旧说「已交给引擎」；卡片不在受理那一刻落——
    // 收尾执行的那一轮才落（受理中 → 做完补结果），不重复。
    let h = Harness::new();
    let (task, _step, _key) = h.start_single(Tier::FullAuto).await;
    let task_id = task.id;
    {
        let now = h.clock.now();
        let current = h.task(&task_id);
        let mut next = current.clone();
        next.status = TaskStatus::Done;
        next.updated_at = now;
        h.store
            .transition_task(&next, &[current.status], None)
            .unwrap();
        assert_eq!(h.task(&task_id).status, TaskStatus::Done);
    }
    let outcome = h
        .svc
        .clone()
        .land_handed_add_batch_tool(
            "session-x",
            &task_id,
            TalkAction::AddBatch {
                instruction: "再安排一批".into(),
            },
        )
        .await;
    let receipt = outcome.unwrap();
    assert!(receipt.contains("已交给引擎"), "{receipt}");
    assert!(receipt.contains("安排下一批"), "{receipt}");
    assert!(
        !h.store
            .list_interactions(&task_id)
            .unwrap()
            .iter()
            .any(|record| record.detail == "add_batch"),
        "受理那刻不落卡（收尾执行才落；发起流程落的派活卡不算）"
    );
}
