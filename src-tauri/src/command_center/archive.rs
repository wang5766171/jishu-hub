//! 归档标记的读写（v0.10.1 需求11 会话列表优化）。单独成文件只是为了让 `store.rs`、`task_state.rs`
//! 不越过千行。
//!
//! 归档只是一个标记，只为把不重要的内容从眼前的清单里收起来，不影响别的逻辑（用户裁决）：
//! - 会话这一侧是档案库里的**有标记的会话表** `session_marks`：一行是「会话号 + 标记种类」，现在只有
//!   「归档」（[`SessionMark::Archived`]）一种。存法和主智能体会话的标记（`lead_sessions`，见 `schema.rs`）
//!   一样：按**会话号**记，不看它在哪个目录、哪家智能体；常规会话列表读清单的时候在同一步里把它读出来
//!   （`commands::sessions::list_sessions`）。以后会话上再有别的标记，给 [`SessionMark`] 加一个值就行，
//!   表结构和档案库版本都不用动。
//! - 任务的标记是任务行上的 `archived` 一列，只有这里改（定向写点）；整行覆盖
//!   （`task_state::update_task_row`）不照着手里的旧任务写它——和审批档、方案确认过没有那些列同一个规矩。
//! - 例外只有一条（D35 甲）：任务从别的状态进入「需要你处理」时标记自动去掉。它写在
//!   `update_task_row` 那一句里（任务状态只经那一处写入），和状态同生同灭。

use std::collections::HashSet;

use rusqlite::params;

use super::service::CommandCenterService;
use super::store::{db_err, Store};
use super::task_state::immediate;

/// 会话标记的种类（`session_marks` 表的 `kind` 一列）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionMark {
    /// 归档（v0.10.1 需求11）：从眼前的清单里收起来，数据不动。
    Archived,
}

impl SessionMark {
    pub const fn as_str(self) -> &'static str {
        match self {
            SessionMark::Archived => "archived",
        }
    }
}

impl Store {
    /// 打了某种标记的全部会话号（读法同 [`Store::lead_session_ids`]）。
    pub fn session_ids_marked(&self, mark: SessionMark) -> Result<HashSet<String>, String> {
        let conn = self.connect()?;
        let mut stmt = conn
            .prepare("SELECT session_id FROM session_marks WHERE kind = ?1")
            .map_err(db_err)?;
        let rows = stmt
            .query_map(params![mark.as_str()], |row| row.get::<_, String>(0))
            .map_err(db_err)?;
        let mut out = HashSet::new();
        for row in rows {
            out.insert(row.map_err(db_err)?);
        }
        Ok(out)
    }

    /// 给一批会话打上 / 去掉某种标记，一个事务。空白会话号跳过（那不是一条会话）；重复的只算一次。
    /// 返回这次改动了几行——已经是要的样子的那些不算。
    pub fn set_session_marks<I, S>(
        &self,
        mark: SessionMark,
        session_ids: I,
        marked: bool,
        now: i64,
    ) -> Result<usize, String>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let conn = self.connect()?;
        let tx = immediate(&conn)?;
        let mut changed = 0;
        for session_id in session_ids {
            let session_id = session_id.as_ref().trim();
            if session_id.is_empty() {
                continue;
            }
            changed += if marked {
                tx.execute(
                    "INSERT OR IGNORE INTO session_marks (session_id, kind, marked_at) VALUES (?1, ?2, ?3)",
                    params![session_id, mark.as_str(), now],
                )
                .map_err(db_err)?
            } else {
                tx.execute(
                    "DELETE FROM session_marks WHERE session_id = ?1 AND kind = ?2",
                    params![session_id, mark.as_str()],
                )
                .map_err(db_err)?
            };
        }
        tx.commit().map_err(db_err)?;
        Ok(changed)
    }

    /// 归档了的全部任务号。
    pub fn archived_task_ids(&self) -> Result<HashSet<String>, String> {
        let conn = self.connect()?;
        let mut stmt = conn
            .prepare("SELECT id FROM tasks WHERE archived <> 0")
            .map_err(db_err)?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(db_err)?;
        let mut out = HashSet::new();
        for row in rows {
            out.insert(row.map_err(db_err)?);
        }
        Ok(out)
    }

    /// 给一批任务打上 / 去掉归档标记，一个事务：只动 `archived` 这一列，别的列一概不碰。
    /// 任务不在了的那一条什么都不做。返回这次改动了几行——已经是要的样子的那些不算。
    pub fn set_tasks_archived<I, S>(&self, task_ids: I, archived: bool) -> Result<usize, String>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let conn = self.connect()?;
        let tx = immediate(&conn)?;
        let mut changed = 0;
        for task_id in task_ids {
            changed += tx
                .execute(
                    "UPDATE tasks SET archived = ?2 WHERE id = ?1 AND archived <> ?2",
                    params![task_id.as_ref(), i64::from(archived)],
                )
                .map_err(db_err)?;
        }
        tx.commit().map_err(db_err)?;
        Ok(changed)
    }
}

impl CommandCenterService {
    /// 归档了的全部会话号。读不出来当没有归档（照常全列在原来的分组里）。
    pub fn archived_session_ids(&self) -> HashSet<String> {
        self.store
            .session_ids_marked(SessionMark::Archived)
            .unwrap_or_default()
    }

    /// 给一批会话打上 / 去掉归档标记。返回这次改动了几行。
    pub fn set_sessions_archived<I, S>(
        &self,
        session_ids: I,
        archived: bool,
    ) -> Result<usize, String>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        self.store.set_session_marks(
            SessionMark::Archived,
            session_ids,
            archived,
            crate::util::now_ms(),
        )
    }

    /// 给一批任务打上 / 去掉归档标记。返回这次改动了几行。
    pub fn set_tasks_archived<I, S>(&self, task_ids: I, archived: bool) -> Result<usize, String>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        self.store.set_tasks_archived(task_ids, archived)
    }
}
