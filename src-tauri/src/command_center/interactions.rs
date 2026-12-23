//! 主智能体与执行者的往来记录（v0.10.3 需求2 前半）：每一次往来发生的那一刻，引擎往任务
//! 档案里落一条——方向、类型、哪一步、对方是谁、内容全文（照实）。主会话的往来卡片和（后半的）
//! 看板往来读的是同一份，不另算一套。
//!
//! 落库在**引擎**侧做（不是主智能体自己说的——只有「问你」「汇报」「停下说明」三类是它的话），
//! 内容系统照实记、不花模型。单独成文件只是为了让 `store.rs` 不越过千行（先例 `task_groups.rs`）。
//!
//! ## 方向与类型（按往来卡片的归法）
//!
//! - 方向：`to_executor`（主智能体 → 执行者）/ `from_executor`（执行者 → 主智能体）/
//!   `none`（复核结论这类不是发给谁的，主智能体自己的判断，确认26）。
//! - 类型：`message`（消息）/ `tool`（工具）/ `other`（其他）。
//! - 子类 `detail`：同一方向同一类型下再细分（派活 / 补话 / 返工 / 裁决答复 / 结果上报 /
//!   提问 / 请求用工具 / 受阻 / 复核 / 处置的继续等与交给你 / 调度动作 / 调整方案 / 安排下一批），
//!   卡片里每一条的行文按它选。
//!
//! ## 卡片的合成
//!
//! 读会话时把记录按「相邻同向同类」合成一组：方向和类型都一样的、前后相邻的，并成一张卡片
//! （「给 codex 发送了 3 条消息」）；卡片默认折叠一行，展开看每一条的全文。合成的规则在
//! `talk.rs` 的投影里，这里只存单条。
//!
//! ## 调度动作的最终结果（调度动作带结果的口径 / 文末「补充」）
//!
//! 主会话交来的调度动作（九个动作、调整方案、安排下一批）落卡时先记「受理中」
//! （[`InteractionResultState::Pending`]），做完把结果补上：成了带结果一句，没成带原因
//! （`talk_action_failed` 那类）。别的往来不记结果。

use rusqlite::params;
use serde::Serialize;

use super::store::{db_err, Store};

/// 往来的方向。落库名即跨端名（snake_case）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum InteractionDirection {
    /// 主智能体 → 执行者。
    ToExecutor,
    /// 执行者 → 主智能体。
    FromExecutor,
    /// 不是发给谁的（复核结论，确认26）。
    None,
}

impl InteractionDirection {
    pub fn as_str(&self) -> &'static str {
        match self {
            InteractionDirection::ToExecutor => "to_executor",
            InteractionDirection::FromExecutor => "from_executor",
            InteractionDirection::None => "none",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "to_executor" => Some(InteractionDirection::ToExecutor),
            "from_executor" => Some(InteractionDirection::FromExecutor),
            "none" => Some(InteractionDirection::None),
            _ => None,
        }
    }
}

/// 往来的类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum InteractionKind {
    /// 消息（派活、补话、返工指令、裁决答复、转达、结果上报、提问）。
    Message,
    /// 工具（调度动作、裁决工具审批、请求用某个工具）。
    Tool,
    /// 其他（复核结论、处置的继续等与交给你、受阻）。
    Other,
}

impl InteractionKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            InteractionKind::Message => "message",
            InteractionKind::Tool => "tool",
            InteractionKind::Other => "other",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "message" => Some(InteractionKind::Message),
            "tool" => Some(InteractionKind::Tool),
            "other" => Some(InteractionKind::Other),
            _ => None,
        }
    }
}

/// 调度动作的最终结果状态（只有调度动作族用；别的往来不记结果）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum InteractionResultState {
    /// 受理了、还没做完（异步的那几条短暂处于这一态；下一次读会话前多半已经有结果了）。
    Pending,
    /// 做成了。
    Ok,
    /// 没做成（note 是原因）。
    Failed,
}

impl InteractionResultState {
    pub fn as_str(&self) -> &'static str {
        match self {
            InteractionResultState::Pending => "pending",
            InteractionResultState::Ok => "ok",
            InteractionResultState::Failed => "failed",
        }
    }
}

/// 往来记录的最终结果（调度动作族）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct InteractionResult {
    pub state: InteractionResultState,
    /// 成了带结果一句，没成带原因；受理中为空。
    pub note: String,
}

/// 一条往来（落库后的形状；`id` 是档案库里的自增号）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Interaction {
    pub id: i64,
    pub task_id: String,
    pub step_id: Option<String>,
    /// 这一步在方案里的序号（落卡时「（第 N 步）」的 N；有的落点拿不到序号就空着）。
    pub step_no: Option<i64>,
    pub at: i64,
    pub direction: InteractionDirection,
    pub kind: InteractionKind,
    /// 子类（卡片行文按它选）。
    pub detail: String,
    /// 对方（执行者的显示名；没有方向的为空）。
    pub counterpart: Option<String>,
    /// 这一条的行头（卡片展开后每一条上面的一句）。
    pub summary: String,
    /// 内容全文（照实，不改写、不花模型）。
    pub content: String,
    /// 调度动作族的最终结果；别的往来不记。
    pub result: Option<InteractionResult>,
}

/// 要落的一条往来。
#[derive(Debug, Clone)]
pub struct NewInteraction {
    pub task_id: String,
    pub step_id: Option<String>,
    pub step_no: Option<i64>,
    pub direction: InteractionDirection,
    pub kind: InteractionKind,
    pub detail: String,
    pub counterpart: Option<String>,
    pub summary: String,
    pub content: String,
    /// 调度动作族落卡时先给「受理中」，做完补结果；别的往来给 `None`。
    pub result: Option<InteractionResult>,
}

impl NewInteraction {
    /// 便捷构造：结果默认「受理中」（调度动作族的落法）；要记没有结果的往来（消息、其他）用
    /// [`Self::without_result`]。`step_no` 是这一步的序号（拿不到就 `None`）。
    #[allow(clippy::too_many_arguments)]
    pub fn pending(
        task_id: &str,
        step_id: Option<&str>,
        step_no: Option<i64>,
        direction: InteractionDirection,
        kind: InteractionKind,
        detail: &str,
        counterpart: Option<&str>,
        summary: &str,
        content: &str,
    ) -> NewInteraction {
        NewInteraction {
            task_id: task_id.to_string(),
            step_id: step_id.map(str::to_string),
            step_no,
            direction,
            kind,
            detail: detail.to_string(),
            counterpart: counterpart.map(str::to_string),
            summary: summary.to_string(),
            content: content.to_string(),
            result: Some(InteractionResult {
                state: InteractionResultState::Pending,
                note: String::new(),
            }),
        }
    }

    /// 没有结果的往来（消息、其他）。
    #[allow(clippy::too_many_arguments)]
    pub fn without_result(
        task_id: &str,
        step_id: Option<&str>,
        step_no: Option<i64>,
        direction: InteractionDirection,
        kind: InteractionKind,
        detail: &str,
        counterpart: Option<&str>,
        summary: &str,
        content: &str,
    ) -> NewInteraction {
        NewInteraction {
            task_id: task_id.to_string(),
            step_id: step_id.map(str::to_string),
            step_no,
            direction,
            kind,
            detail: detail.to_string(),
            counterpart: counterpart.map(str::to_string),
            summary: summary.to_string(),
            content: content.to_string(),
            result: None,
        }
    }
}

fn row_interaction(row: &rusqlite::Row<'_>) -> rusqlite::Result<Interaction> {
    let result_state: Option<String> = row.get(11)?;
    let result_note: Option<String> = row.get(12)?;
    let result = result_state.map(|state| {
        let state = match state.as_str() {
            "ok" => InteractionResultState::Ok,
            "failed" => InteractionResultState::Failed,
            _ => InteractionResultState::Pending,
        };
        InteractionResult {
            state,
            note: result_note.unwrap_or_default(),
        }
    });
    Ok(Interaction {
        id: row.get(0)?,
        task_id: row.get(1)?,
        step_id: row.get(2)?,
        step_no: row.get(3)?,
        at: row.get(4)?,
        direction: InteractionDirection::parse(&row.get::<_, String>(5)?)
            .unwrap_or(InteractionDirection::None),
        kind: InteractionKind::parse(&row.get::<_, String>(6)?).unwrap_or(InteractionKind::Other),
        detail: row.get(7)?,
        counterpart: row.get(8)?,
        summary: row.get(9)?,
        content: row.get(10)?,
        result,
    })
}

impl Store {
    /// 落一条往来，返回带上 `id` 的那条。
    pub fn record_interaction(
        &self,
        item: &NewInteraction,
        at: i64,
    ) -> Result<Interaction, String> {
        let conn = self.connect()?;
        let (state, note) = item.result.as_ref().map_or((None, None), |result| {
            (
                Some(result.state.as_str().to_string()),
                Some(result.note.clone()),
            )
        });
        conn.execute(
            "INSERT INTO interactions (task_id, step_id, step_no, at, direction, kind, detail, counterpart, \
             summary, content, result_state, result_note) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![
                item.task_id,
                item.step_id,
                item.step_no,
                at,
                item.direction.as_str(),
                item.kind.as_str(),
                item.detail,
                item.counterpart,
                item.summary,
                item.content,
                state,
                note,
            ],
        )
        .map_err(db_err)?;
        let id = conn.last_insert_rowid();
        Ok(Interaction {
            id,
            task_id: item.task_id.clone(),
            step_id: item.step_id.clone(),
            step_no: item.step_no,
            at,
            direction: item.direction,
            kind: item.kind,
            detail: item.detail.clone(),
            counterpart: item.counterpart.clone(),
            summary: item.summary.clone(),
            content: item.content.clone(),
            result: item.result.clone(),
        })
    }

    /// 补一条往来（调度动作）的最终结果。记录已经不在了（不该发生）不算错——结果本来就没处挂。
    pub fn finish_interaction(
        &self,
        id: i64,
        state: InteractionResultState,
        note: &str,
    ) -> Result<(), String> {
        let conn = self.connect()?;
        conn.execute(
            "UPDATE interactions SET result_state = ?2, result_note = ?3 WHERE id = ?1",
            params![id, state.as_str(), note],
        )
        .map_err(db_err)?;
        Ok(())
    }

    /// 一个任务的全部往来，按落库先后（`id` 升序）。读会话时合成卡片、看板往来（后半）都读这一份。
    pub fn list_interactions(&self, task_id: &str) -> Result<Vec<Interaction>, String> {
        let conn = self.connect()?;
        let tx = conn.unchecked_transaction().map_err(db_err)?;
        let rows = interactions_in_tx(&tx, task_id)?;
        tx.commit().map_err(db_err)?;
        Ok(rows)
    }
}

/// [`INTERACTION_COLS`] 的列名（同库内其它读法共用）。
const INTERACTION_COLS: &str =
    "id, task_id, step_id, step_no, at, direction, kind, detail, counterpart, summary, content, \
     result_state, result_note";

/// 在一个读事务里取一个任务的全部往来（任务详情的五份档案同事务读，往来跟着一起）。
pub(super) fn interactions_in_tx(
    tx: &rusqlite::Transaction<'_>,
    task_id: &str,
) -> Result<Vec<Interaction>, String> {
    let mut stmt = tx
        .prepare(&format!(
            "SELECT {INTERACTION_COLS} FROM interactions WHERE task_id = ?1 ORDER BY id ASC"
        ))
        .map_err(db_err)?;
    let rows = stmt
        .query_map(params![task_id], row_interaction)
        .map_err(db_err)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(db_err)?);
    }
    Ok(out)
}

impl super::service::CommandCenterService {
    /// 落一条往来（落库 + 应用日志一行）。落不成只记日志、不挡主流程——往来记录是给人看的，
    /// 不能因为它把正在做的调度动作 / 处置卡住。返回落上的那条（带 `id`，异步做完要补结果）。
    pub(crate) async fn log_interaction(&self, item: NewInteraction) -> Option<Interaction> {
        let now = self.now();
        let wanted = item.task_id.clone();
        let written = self
            .db(move |s| s.record_interaction(&item, now))
            .await
            .ok();
        match &written {
            Some(record) => {
                log::info!(
                    "[command-center] {}往来一条落档（#{} {} {}）",
                    record.task_id,
                    record.id,
                    record.direction.as_str(),
                    record.detail,
                );
            }
            None => {
                log::warn!("[command-center] 任务 {wanted} 往来没落上（库写失败）");
            }
        }
        written
    }

    /// 补一条往来（调度动作）的最终结果。写失败只记日志。
    pub(crate) async fn finish_interaction(&self, id: i64, ok: bool, note: &str) {
        let state = if ok {
            super::interactions::InteractionResultState::Ok
        } else {
            super::interactions::InteractionResultState::Failed
        };
        let note = note.to_string();
        let wanted = self
            .db(move |s| s.finish_interaction(id, state, &note))
            .await;
        if let Err(error) = wanted {
            log::warn!("[command-center] 往来 #{id} 的结果没补上：{error}");
        }
    }

    /// 一个任务的全部往来（读会话时合成卡片用）。不是任务的主会话、读失败 → 空。
    pub fn interactions_of_task(&self, task_id: &str) -> Vec<Interaction> {
        self.store.list_interactions(task_id).unwrap_or_default()
    }
}
