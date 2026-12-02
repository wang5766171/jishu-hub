//! 任务批次（v0.10.0 任务批次（原「需求3」））：批次的数据类型、任务状态取哪些步骤来推、批次行的读写，
//! 以及「安排下一批」在档案库里的事务。`CommandCenterService` 侧的流程（请分派者出
//! 方案、方案落地、走不通时收场）在 `batch.rs`。
//!
//! ## 批次是什么
//!
//! 批次 = 任务里的一轮安排：人这一轮提的要求（第 1 批没有单独的要求——就是任务目标）
//! 加上分派者据此拆出的步骤。一个任务可以安排多个批次；从第 2 批起每一批都接着前面
//! 所有批次的结果往下做（上下文怎么共享见 `batch_prompts.rs`）。
//!
//! ## 三条不变量
//!
//! 1. **新步骤只会落进正在安排的那一批**。方案变步骤行的唯一入口
//!    （`plan_build::steps_from_plan`）显式接收批次号；`UPDATE steps` 的 SQL 不含
//!    `batch_no`——步骤属于哪个批次一经写入不再变。
//! 2. **任务状态只看「最新批次的步骤 ∪ 任何批次里还没结束的步骤」**（[`task_status_of`]）。
//!    前面的批次是历史：里面的失败、打断、受阻、取消不再把任务按在「需要你处理」；
//!    上一批里被人重新执行的步骤在跑的时候照常把任务撑在「进行中」。
//! 3. **批次的状态是存下来的事实**：它是最新批次期间等于任务状态，之后冻结。写点只有
//!    一个——任务行的每次写入（`task_state::update_task_row`）顺手写最新批次。
//!
//! ## 走不通的路
//!
//! 新批次在拿到方案之前没有步骤。分派放弃、安排中被取消、安排中应用重启——这三种
//! 情况下它被撤掉（[`drop_empty_batches`]），批次号收回来，任务回到上一批的状态。

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};

use super::model::*;
use super::store::{
    bad, db_err, insert_event_row, query_all, query_one, row_step, update_request_row,
    update_step_row, Store, OPEN_REQUEST_STATES, STEP_COLS, TASK_COLS,
};
use super::task_state::{
    cancelled_step, immediate, requests_where, task_in_state, update_task_row,
};

pub(super) const BATCH_COLS: &str = "task_id, no, instruction, status, created_at";

/// 一个批次。跨端形状：字段 snake_case（前端 `TaskBatch`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Batch {
    pub task_id: String,
    /// 从 1 起。
    pub no: u32,
    /// 人对这一批的要求；第 1 批为空（它的要求就是任务目标）。
    pub instruction: Option<String>,
    /// 它还是最新批次期间等于任务状态；之后冻结（见文件头不变量 3）。
    pub status: TaskStatus,
    pub created_at: i64,
}

/// 给提示词用的一批：批次号、要求、这一批的步骤。
pub struct BatchRecord<'a> {
    pub no: u32,
    pub instruction: Option<&'a str>,
    pub steps: &'a [Step],
}

/// 任务此刻的状态：按步骤推得，只看「最新批次的步骤 ∪ 任何批次里还没结束的步骤」。
///
/// 只有一个批次时它就是全部步骤——与引入批次之前的口径完全一致。
pub fn task_status_of(steps: &[Step]) -> TaskStatus {
    let Some(latest) = steps.iter().map(|s| s.batch_no).max() else {
        return TaskStatus::Pending;
    };
    let focus: Vec<Step> = steps
        .iter()
        .filter(|s| s.batch_no == latest || !s.status.is_terminal())
        .cloned()
        .collect();
    derive_task_status(&focus, true, false)
}

/// 一个批次按它自己的步骤该是什么状态。
///
/// - 被取消的那一批（任务取消时它是最新批次）保持「已取消」；
/// - 其余按步骤推，口径与任务相同（见 [`derive_task_status`]）。安排下一批时被封存的
///   步骤（还没开始就转「已取消」）在这个口径里等同「已跳过」——它们是「不再执行」，
///   不是没做完：全是「已完成 + 封存」的一批是「已完成」。
///
/// 最新批次平时等于任务状态；两者只在一种情况下不同——任务里还有**别的批次**的步骤在跑
/// （上一批里被人重新执行的），这时任务是「进行中」而这一批按自己的步骤是「已完成」。
/// 历史批次平时冻结，只有人重新执行了它里面的步骤（重试 / 推进）才跟着变。
pub fn batch_status_of(steps: &[Step], stored: TaskStatus) -> TaskStatus {
    if stored == TaskStatus::Cancelled && steps.iter().any(|s| s.status == StepStatus::Cancelled) {
        return TaskStatus::Cancelled;
    }
    let own: Vec<Step> = steps
        .iter()
        .map(|s| {
            let mut s = s.clone();
            if s.status == StepStatus::Cancelled {
                s.status = StepStatus::Skipped;
            }
            s
        })
        .collect();
    derive_task_status(&own, true, false)
}

/// 每个有步骤的批次，状态按它自己的步骤重算（见 [`batch_status_of`]）。写步骤后的状态
/// 重算调它；可在事务里用。`steps` 是任务的全部步骤。
///
/// 显式写入的状态（分派中、方案待确认、取消）不走这里：那几种任务状态下档案库不重算
/// 状态，批次的状态由任务行的写入顺手带上（`task_state::update_task_row`）。
pub(super) fn sync_batch_statuses(
    conn: &Connection,
    task_id: &str,
    steps: &[Step],
) -> Result<(), String> {
    let stored: Vec<(u32, String)> = query_all(
        conn,
        "SELECT no, status FROM batches WHERE task_id = ?1 ORDER BY no",
        params![task_id],
        |r| Ok((r.get::<_, i64>(0)?.max(0) as u32, r.get::<_, String>(1)?)),
    )?;
    for (no, status) in stored {
        let Some(stored_status) = TaskStatus::parse(&status) else {
            continue;
        };
        let mine: Vec<Step> = steps.iter().filter(|s| s.batch_no == no).cloned().collect();
        if mine.is_empty() {
            continue;
        }
        let next = batch_status_of(&mine, stored_status);
        if next != stored_status {
            conn.execute(
                "UPDATE batches SET status = ?3 WHERE task_id = ?1 AND no = ?2",
                params![task_id, i64::from(no), next.as_str()],
            )
            .map_err(db_err)?;
        }
    }
    Ok(())
}

/// 「安排下一批」一个事务的结果。
#[derive(Debug)]
pub struct BeginOutcome {
    /// 新建的那一批。
    pub batch: Batch,
    pub events: Vec<TaskEvent>,
    /// 被封存的步骤（上一批里还没到终态的，现已转「已取消」）：调用方据此中止还在执行的
    /// 那些的回合。
    pub sealed_steps: Vec<Step>,
    /// 被作废的请求 id。
    pub closed_requests: Vec<String>,
}

impl Store {
    /// 某个任务的全部批次，按批次号升序。
    pub fn list_batches(&self, task_id: &str) -> Result<Vec<Batch>, String> {
        let conn = self.connect()?;
        query_all(
            &conn,
            &format!("SELECT {BATCH_COLS} FROM batches WHERE task_id = ?1 ORDER BY no"),
            params![task_id],
            row_batch,
        )
    }

    /// 每个任务的批次数（没有批次的任务不在表里）。
    pub fn batch_counts(&self) -> Result<std::collections::HashMap<String, u32>, String> {
        let conn = self.connect()?;
        let rows = query_all(
            &conn,
            "SELECT task_id, COUNT(*) FROM batches GROUP BY task_id",
            params![],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
        )?;
        Ok(rows
            .into_iter()
            .map(|(id, n)| (id, n.max(0) as u32))
            .collect())
    }

    /// 「安排下一批」（v0.10.0 任务批次（原「需求3」））：一个事务里封存上一批、建新批次、任务转
    /// 「分派中」、写时间线。规矩与取消任务（`task_state::cancel_task`）同源——落库那一刻
    /// 任务此刻的状态才是准的（D1）：
    /// - 任务此刻不在「已完成 / 需要处理 / 已取消」→ 什么都不写，报 `TASK_NOT_SETTLED:`；
    /// - 还没有方案的任务不能安排（先让它出方案）；
    /// - 任务里所有还没到终态的步骤转「已取消」（还没开始的不再执行；在执行的落库后由
    ///   调用方中止回合）；未完结的请求作废；失败 / 已打断 / 受阻的步骤原样保留。
    pub fn begin_batch(
        &self,
        task_id: &str,
        instruction: &str,
        now: i64,
    ) -> Result<BeginOutcome, String> {
        let conn = self.connect()?;
        let tx = immediate(&conn)?;
        let Some(mut task) = query_one(
            &tx,
            &format!("SELECT {TASK_COLS} FROM tasks WHERE id = ?1"),
            params![task_id],
            super::store::row_task,
        )?
        else {
            return Err("没有找到这个任务".to_string());
        };
        if !matches!(
            task.status,
            TaskStatus::Done | TaskStatus::Attention | TaskStatus::Cancelled
        ) {
            return Err(format!(
                "{ERR_TASK_NOT_SETTLED}任务现在是「{}」，等这一批结束后再安排下一批",
                task.status.label()
            ));
        }
        let steps: Vec<Step> = query_all(
            &tx,
            &format!("SELECT {STEP_COLS} FROM steps WHERE task_id = ?1 ORDER BY position, id"),
            params![task_id],
            row_step,
        )?;
        if steps.is_empty() {
            return Err("这个任务还没有方案：先点「重新分派」让它出方案，再安排下一批".to_string());
        }
        let mut sealed_steps = Vec::new();
        for step in steps.iter().filter(|s| !s.status.is_terminal()) {
            let next = cancelled_step(step, now);
            update_step_row(&tx, &next, None)?;
            sealed_steps.push(next);
        }
        let mut closed_requests = Vec::new();
        let open = format!("IN {OPEN_REQUEST_STATES}");
        for mut rec in requests_where(&tx, Some(task_id), &open)? {
            rec.state = RequestState::Failed.as_str().to_string();
            rec.final_answer = Some("已开始安排下一批，请求作废".to_string());
            rec.resolved_at = Some(now);
            update_request_row(&tx, &rec)?;
            closed_requests.push(rec.id);
        }
        let last_no: i64 = query_one(
            &tx,
            "SELECT COALESCE(MAX(no), 0) FROM batches WHERE task_id = ?1",
            params![task_id],
            |r| r.get(0),
        )?
        .unwrap_or(0);
        let batch = Batch {
            task_id: task_id.to_string(),
            no: (last_no + 1).max(1) as u32,
            instruction: Some(instruction.trim().to_string()),
            status: TaskStatus::Dispatching,
            created_at: now,
        };
        insert_batch_row(&tx, &batch)?;
        let mut events = Vec::new();
        if !sealed_steps.is_empty() {
            events.push(NewEvent::new(
                task_id,
                None,
                "batch_sealed",
                sealed_event_text(&sealed_steps),
                None,
                now,
            ));
        }
        events.push(NewEvent::new(
            task_id,
            None,
            "batch_requested",
            format!("已要求安排第 {} 批：{}", batch.no, instruction.trim()),
            None,
            now,
        ));
        task.status = TaskStatus::Dispatching;
        task.finished_at = None;
        task.updated_at = now;
        update_task_row(&tx, &task)?;
        let written: Vec<TaskEvent> = events
            .iter()
            .map(|ev| insert_event_row(&tx, ev))
            .collect::<Result<_, _>>()?;
        tx.commit().map_err(db_err)?;
        Ok(BeginOutcome {
            batch,
            events: written,
            sealed_steps,
            closed_requests,
        })
    }

    /// 撤掉一个还没有步骤的批次、任务回到上一批的状态。两种来路共用：新批次没能安排
    /// 成功（`batch.rs`）、安排到一半应用重启（`recover.rs`）。一个事务里做完，`event`
    /// 由调用方拟好、在这里写入：
    /// - 只有任务**此刻**还在分派中才动（D1）；
    /// - 撤掉没有步骤的批次（第 1 批除外）；上一批的状态原样留着；
    /// - 任务状态回到上一批存下来的状态；任务里若还有没结束的步骤（理论上有：安排期间
    ///   有人对上一批的步骤点了重试）则是「进行中」。
    ///
    /// 返回写下的时间线；`Ok(None)` = 任务已经不在分派中（或已不在了），什么都没动。
    pub(super) fn withdraw_batch(
        &self,
        task_id: &str,
        now: i64,
        event: &NewEvent,
    ) -> Result<Option<TaskEvent>, String> {
        let conn = self.connect()?;
        let tx = immediate(&conn)?;
        if !task_in_state(&tx, task_id, &[TaskStatus::Dispatching])? {
            return Ok(None);
        }
        let Some(mut task) = query_one(
            &tx,
            &format!("SELECT {TASK_COLS} FROM tasks WHERE id = ?1"),
            params![task_id],
            super::store::row_task,
        )?
        else {
            return Ok(None);
        };
        drop_empty_batches(&tx, task_id)?;
        let steps: Vec<Step> = query_all(
            &tx,
            &format!("SELECT {STEP_COLS} FROM steps WHERE task_id = ?1 ORDER BY position, id"),
            params![task_id],
            row_step,
        )?;
        let live = steps.iter().any(|s| !s.status.is_terminal());
        let restored = if live {
            TaskStatus::Active
        } else {
            latest_batch_status(&tx, task_id)?.unwrap_or_else(|| task_status_of(&steps))
        };
        task.status = restored;
        task.updated_at = now;
        task.finished_at =
            matches!(restored, TaskStatus::Done | TaskStatus::Cancelled).then_some(now);
        update_task_row(&tx, &task)?;
        let written = insert_event_row(&tx, event)?;
        tx.commit().map_err(db_err)?;
        Ok(Some(written))
    }
}

/// 封存上一批时的时间线：还没开始的与在执行的分开说。
fn sealed_event_text(sealed: &[Step]) -> String {
    let not_started = sealed.iter().filter(|s| s.started_at.is_none()).count();
    let listing = sealed
        .iter()
        .map(|s| format!("步骤 {}「{}」", s.position, s.title))
        .collect::<Vec<_>>()
        .join("、");
    if not_started == sealed.len() {
        format!("上一批里还没开始的 {not_started} 步不再执行：{listing}")
    } else if not_started == 0 {
        format!(
            "上一批里没结束的 {} 步已停下、不再执行：{listing}",
            sealed.len()
        )
    } else {
        format!(
            "上一批里没结束的 {} 步不再执行（其中 {not_started} 步还没开始）：{listing}",
            sealed.len()
        )
    }
}

/// 建批次行（只在这里 INSERT）。
pub(super) fn insert_batch_row(conn: &Connection, batch: &Batch) -> Result<(), String> {
    conn.execute(
        "INSERT INTO batches (task_id, no, instruction, status, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            batch.task_id,
            i64::from(batch.no),
            batch.instruction,
            batch.status.as_str(),
            batch.created_at,
        ],
    )
    .map_err(db_err)?;
    Ok(())
}

/// 撤掉还没有步骤的批次（第 1 批除外——它是任务的第 1 批，哪怕还没有方案）。
/// 可在事务里用。
pub(super) fn drop_empty_batches(conn: &Connection, task_id: &str) -> Result<usize, String> {
    let removed = conn
        .execute(
            "DELETE FROM batches WHERE task_id = ?1 AND no > 1 \
             AND no NOT IN (SELECT batch_no FROM steps WHERE task_id = ?1)",
            params![task_id],
        )
        .map_err(db_err)?;
    Ok(removed)
}

/// 最新批次此刻存下来的状态（没有批次记录时为 `None`）。
pub(super) fn latest_batch_status(
    conn: &Connection,
    task_id: &str,
) -> Result<Option<TaskStatus>, String> {
    let raw: Option<String> = query_one(
        conn,
        "SELECT status FROM batches WHERE task_id = ?1 ORDER BY no DESC LIMIT 1",
        params![task_id],
        |r| r.get(0),
    )?;
    Ok(raw.and_then(|s| TaskStatus::parse(&s)))
}

pub(super) fn row_batch(row: &rusqlite::Row<'_>) -> rusqlite::Result<Batch> {
    let status: String = row.get(3)?;
    let no: i64 = row.get(1)?;
    Ok(Batch {
        task_id: row.get(0)?,
        no: no.max(0) as u32,
        instruction: row.get(2)?,
        status: TaskStatus::parse(&status).ok_or_else(|| bad("status", "未知任务状态"))?,
        created_at: row.get(4)?,
    })
}
