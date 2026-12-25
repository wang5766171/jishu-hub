//! 智能体任务数据集（v0.10.3 需求1）的档案库层用例：
//! - 走查 B3：标签改成它已带着的另一个名字，报写好的人话（不是数据库原始错误）。
//! - 走查 B6：台账读按任务相关的智能体 / 角色过滤、限量最近 500 笔（主会话每轮
//!   为【执行者推荐】读台账，别的任务的历史不进来）。

use super::support::*;
use crate::command_center::agent_dataset::{
    DispatchSource, NewDispatchRecord, NewTagRecord, DISPATCH_RECORDS_READ_LIMIT,
};

fn dispatch(agent: &str, role: &str, task: &str, previous: Option<&str>) -> NewDispatchRecord {
    NewDispatchRecord {
        task_id: task.to_string(),
        step_id: Some(format!("{task}-s1")),
        step_no: Some(1),
        agent_id: agent.to_string(),
        previous_agent: previous.map(str::to_string),
        role_tag: Some(role.to_string()),
        step_title: "干活".to_string(),
        source: DispatchSource::Named,
    }
}

/// 走查 B3：把标签改成它已经带着的另一个名字，报写好的那句人话——修复前 UPDATE 在前，
/// 主键先撞，界面上看到的是「UNIQUE constraint failed」原始错误。
#[test]
fn renaming_a_tag_to_a_sibling_reports_the_friendly_error() {
    let h = Harness::new();
    h.store.add_agent_tag("claude", "审核", 1).unwrap();
    h.store.add_agent_tag("claude", "代码审核", 2).unwrap();
    let err = h
        .store
        .rename_agent_tag("claude", "审核", "代码审核", 3)
        .unwrap_err();
    assert!(err.contains("已经带着"), "要给人话：{err}");
    assert!(!err.contains("UNIQUE"), "数据库原始错误不漏给人：{err}");
    // 两条标签都原样留着，没有半途写坏。
    let tags = h.store.list_agent_tags().unwrap();
    assert_eq!(tags.len(), 2);
}

/// 改名走通：行上的名字换掉；旧名不在的报人话（不是数据库错误）。
#[test]
fn renaming_a_tag_round_trips_and_missing_old_is_friendly() {
    let h = Harness::new();
    h.store.add_agent_tag("claude", "审核", 1).unwrap();
    h.store
        .rename_agent_tag("claude", "审核", "复核", 2)
        .unwrap();
    let tags = h.store.list_agent_tags().unwrap();
    assert_eq!(tags.len(), 1);
    assert_eq!(tags[0].tag, "复核");
    let err = h
        .store
        .rename_agent_tag("claude", "不在", "随便", 3)
        .unwrap_err();
    assert!(err.contains("没有"), "要给人话：{err}");
}

/// 走查 B6（用户裁决「只读当前任务的数据」）：只回任务相关智能体 / 角色的记录，
/// 别的任务的不进来；换人记录按「换下的人」也算相关。
#[test]
fn dispatch_records_read_scopes_to_the_given_agents_and_roles() {
    let h = Harness::new();
    h.store
        .insert_dispatch_records(
            &[
                dispatch("claude", "审核", "t-1", None),
                // 本任务里的换人：codex 接手，claude 被换下（previous_agent = claude）。
                NewDispatchRecord {
                    previous_agent: Some("claude".to_string()),
                    ..dispatch("codex", "审核", "t-1", None)
                },
                // 别的任务的记录：不该进来。
                dispatch("codex", "实施", "t-other", None),
            ],
            1,
        )
        .unwrap();
    let records = h
        .store
        .list_dispatch_records_for(&["claude".to_string()], &["审核".to_string()])
        .unwrap();
    assert_eq!(records.len(), 2, "别的任务的记录不进来：{records:?}");
    assert!(
        records.iter().all(|r| r.role_tag == "审核"),
        "别的角色（t-other 的「实施」）不进来：{records:?}"
    );
    // codex 在 t-1 的换人记录按 previous_agent = claude 算相关，也进来。
    assert!(records.iter().any(|r| r.agent_id == "codex"));
    // 空清单一律回空（不给它变成整表读的口子）。
    let none = h.store.list_dispatch_records_for(&[], &[]).unwrap();
    assert!(none.is_empty());
}

/// 走查 B6：超过限量读最近的 [`DISPATCH_RECORDS_READ_LIMIT`] 笔，旧→新顺序。
#[test]
fn dispatch_records_read_caps_at_the_recent_limit_in_order() {
    let h = Harness::new();
    let per_batch = 10;
    let batches = 60; // 600 笔 > 500。
    for batch in 0..batches {
        let records: Vec<NewDispatchRecord> = (0..per_batch)
            .map(|_| dispatch("claude", "审核", "t-1", None))
            .collect();
        h.store
            .insert_dispatch_records(&records, batch as i64)
            .unwrap();
    }
    let records = h
        .store
        .list_dispatch_records_for(&["claude".to_string()], &["审核".to_string()])
        .unwrap();
    assert_eq!(
        records.len(),
        DISPATCH_RECORDS_READ_LIMIT as usize,
        "只回最近的一批"
    );
    assert!(
        records.windows(2).all(|w| w[0].at <= w[1].at),
        "旧→新顺序：首尾 at = {:?} / {:?}",
        records.first().map(|r| r.at),
        records.last().map(|r| r.at)
    );
    // 丢掉的是最旧的：剩下的最小 at = 第 11 批（at 从 10 起，前 10 批 × 10 笔被挤掉）。
    assert_eq!(records.first().unwrap().at, 10);
}

/// 标签事件（kind 不是 dispatch）也在同一份台账里：按任务范围读照样读得到，
/// 推荐计算按 kind 自滤（这里钉事件行不会因为过滤而丢、也不会混进分派计数）。
#[test]
fn tag_events_live_in_the_same_ledger_and_are_filtered_by_their_own_kind() {
    let h = Harness::new();
    h.store
        .insert_tag_record(
            &NewTagRecord {
                task_id: String::new(),
                agent_id: "claude".to_string(),
                kind: "tag_add",
                tag: "审核".to_string(),
                detail: None,
            },
            1,
        )
        .unwrap();
    let records = h
        .store
        .list_dispatch_records_for(&["claude".to_string()], &["审核".to_string()])
        .unwrap();
    assert_eq!(records.len(), 1);
    assert_eq!(
        records[0].kind, "tag_add",
        "事件行照旧读得到，推荐自己滤 kind"
    );
}
