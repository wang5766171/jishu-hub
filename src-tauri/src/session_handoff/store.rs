//! v0.10.1 需求6：聚合会话的存储（H1、H2）。
//!
//! 一个独立的 SQLite 库 `<hub 数据目录>/session-handoffs.db`。聚合会话是**不可再生的长期数据**：
//! 「谁在哪一段做了什么、谁接的谁」丢了就拼不回来（各家的原生会话还在，它们之间的先后关系只记在
//! 这里），所以版本记在 `PRAGMA user_version`、低版本逐级原地迁移、不 DROP 重建（DEVELOP_READ §13；
//! 做法同任务档案库 `command_center/schema.rs`：每一级迁移是一个事务，语句和版本号同生同灭，
//! 版本高于程序支持的不打开、不猜结构）。
//!
//! 连接方式同任务档案库：每次调用各开一条连接（`busy_timeout` 兜住并发），`HandoffStore` 只有
//! 路径，可以随意克隆、塞进阻塞线程池没有负担。
//!
//! 表：`handoffs` 聚合会话（编号、项目、标题、当前智能体、来源）、`handoff_segments` 分段、
//! `handoff_aliases` 会话键的别名（临时键 → 真实会话号：真实号解析出来之后，还有谁拿着临时键来问
//! 也认得）。
//!
//! 不变量（本模块保证）：
//! - 一个聚合会话的分段 `idx` 从 0 起连续，最后一段是当前一段；
//! - 「读—改—写」要串行：调用方拿着 [`write_lock`] 再做（单条的写入入口各自是一个事务）。

use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};

use super::model::{AbsorbedSegment, HandoffOrigin, HandoffSegment, HandoffSession};

/// 当前程序支持的库版本（`PRAGMA user_version`）。
pub const SCHEMA_VERSION: i64 = 1;

/// 等锁的时间：同进程内多个后台任务各开连接写同一个库时靠它排队。
const BUSY_TIMEOUT_MS: u64 = 5000;

/// v1 建表。
const CREATE_V1: &str = "
CREATE TABLE IF NOT EXISTS handoffs (
    id TEXT PRIMARY KEY,
    project_path TEXT NOT NULL,
    project_encoded TEXT NOT NULL,
    title TEXT NOT NULL,
    current_agent_id TEXT NOT NULL,
    origin_kind TEXT NOT NULL,
    origin_task_id TEXT,
    origin_step_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS handoff_segments (
    handoff_id TEXT NOT NULL,
    idx INTEGER NOT NULL,
    agent_id TEXT NOT NULL,
    session_key TEXT NOT NULL,
    pending INTEGER NOT NULL DEFAULT 0,
    start_at INTEGER NOT NULL,
    end_at INTEGER,
    start_index INTEGER NOT NULL DEFAULT 0,
    end_index INTEGER,
    switch_at INTEGER,
    switched_from TEXT,
    reason TEXT,
    handoff_pending INTEGER NOT NULL DEFAULT 0,
    handoff_text TEXT,
    record_path TEXT,
    record_chars INTEGER,
    status TEXT,
    result_summary TEXT,
    PRIMARY KEY (handoff_id, idx)
);
CREATE INDEX IF NOT EXISTS idx_handoff_segments_session ON handoff_segments(agent_id, session_key);
CREATE TABLE IF NOT EXISTS handoff_aliases (
    agent_id TEXT NOT NULL,
    alias_key TEXT NOT NULL,
    session_key TEXT NOT NULL,
    PRIMARY KEY (agent_id, alias_key)
);
";

/// (迁到哪一版, 这一级的语句, 失败时的说明)，按先后排。新建的库从 v0 起一级一级走到最新。
/// 以后加版本时在这里补一步原地迁移即可——不 DROP、不重建。
const MIGRATION_STEPS: [(i64, &str, &str); 1] = [(1, CREATE_V1, "初始化聚合会话库失败")];

/// 「读—改—写」的串行入口：整个进程只有这一把锁（聚合会话的写入口都很少，不值得按编号分锁）。
static WRITE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

/// 拿住它再做「读出聚合会话 → 改 → 写回」；中毒也照常取出里面的东西（不向用户报错）。
pub fn write_lock() -> MutexGuard<'static, ()> {
    WRITE_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

/// 聚合会话库。所有方法都是 `&self`，各自开连接。
#[derive(Debug, Clone)]
pub struct HandoffStore {
    path: PathBuf,
}

impl HandoffStore {
    /// 打开（必要时创建）库并迁移到当前版本。版本过高时返回错误。
    pub fn open(path: PathBuf) -> Result<HandoffStore, String> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("无法创建聚合会话库所在目录：{e}"))?;
            }
        }
        let conn = Self::connect_to(&path)?;
        let _ = conn.query_row("PRAGMA journal_mode=WAL", [], |_| Ok(()));
        migrate(&conn)?;
        Ok(HandoffStore { path })
    }

    /// 库文件路径（测试用）。
    #[cfg(test)]
    pub fn path(&self) -> &Path {
        &self.path
    }

    fn connect_to(path: &Path) -> Result<Connection, String> {
        let conn = Connection::open(path).map_err(|e| format!("无法打开聚合会话库：{e}"))?;
        conn.busy_timeout(Duration::from_millis(BUSY_TIMEOUT_MS))
            .map_err(|e| format!("设置聚合会话库等锁时间失败：{e}"))?;
        Ok(conn)
    }

    fn connect(&self) -> Result<Connection, String> {
        Self::connect_to(&self.path)
    }

    // ── 读 ──────────────────────────────────────────────────────────────

    /// 按编号取聚合会话（连同全部分段）；没有 → 空。
    pub fn get(&self, id: &str) -> Result<Option<HandoffSession>, String> {
        let conn = self.connect()?;
        let tx = conn.unchecked_transaction().map_err(db_err)?;
        let head = query_one(
            &tx,
            &format!("SELECT {SESSION_COLS} FROM handoffs WHERE id = ?1"),
            params![id],
            row_head,
        )?;
        let Some(head) = head else {
            return Ok(None);
        };
        let segments = query_all(
            &tx,
            &format!(
                "SELECT {SEGMENT_COLS} FROM handoff_segments WHERE handoff_id = ?1 ORDER BY idx"
            ),
            params![id],
            row_segment,
        )?;
        tx.commit().map_err(db_err)?;
        Ok(Some(HandoffSession { segments, ..head }))
    }

    /// 「原生会话 → 聚合会话」的反查（H2）：这家智能体的这条会话出现在哪个聚合会话里
    /// （任何一段都算；临时键经别名也认）。没有 → 空。
    pub fn for_session(
        &self,
        agent_id: &str,
        session_key: &str,
    ) -> Result<Option<HandoffSession>, String> {
        let conn = self.connect()?;
        let real = real_key(&conn, agent_id, session_key);
        let id: Option<String> = conn
            .query_row(
                "SELECT handoff_id FROM handoff_segments WHERE agent_id = ?1 AND session_key = ?2
                 ORDER BY rowid DESC LIMIT 1",
                params![agent_id, real],
                |row| row.get(0),
            )
            .optional()
            .map_err(db_err)?;
        drop(conn);
        match id {
            Some(id) => self.get(&id),
            None => Ok(None),
        }
    }

    /// 这条会话是不是某个聚合会话的**当前**一段（发送入口、列表、读消息都按它认）。
    pub fn current_for_session(
        &self,
        agent_id: &str,
        session_key: &str,
    ) -> Result<Option<HandoffSession>, String> {
        let real = self.real_key(agent_id, session_key)?;
        Ok(self.for_session(agent_id, session_key)?.filter(|session| {
            session
                .current()
                .is_some_and(|segment| segment.session_key == real)
        }))
    }

    /// 这条会话键对应的键（临时键经别名换成真实号；不是别名原样返回）。
    pub fn real_key(&self, agent_id: &str, session_key: &str) -> Result<String, String> {
        Ok(real_key(&self.connect()?, agent_id, session_key))
    }

    /// 某一步的会话的聚合会话（换人重做过才有）；没有 → 空。
    pub fn for_step(&self, step_id: &str) -> Result<Option<HandoffSession>, String> {
        let conn = self.connect()?;
        let id: Option<String> = conn
            .query_row(
                "SELECT id FROM handoffs WHERE origin_step_id = ?1 ORDER BY updated_at DESC LIMIT 1",
                params![step_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(db_err)?;
        drop(conn);
        match id {
            Some(id) => self.get(&id),
            None => Ok(None),
        }
    }

    /// 这家智能体名下、**这个项目里**哪些原生会话已经被收进聚合会话（会话列表归属用，H4 / H9）。
    /// 聚合会话属于一个项目（换项目不做）：按它的 `project_encoded` 筛，别家项目的行不混进来。
    pub fn absorbed(
        &self,
        agent_id: &str,
        project_encoded: &str,
    ) -> Result<Vec<AbsorbedSegment>, String> {
        let conn = self.connect()?;
        query_all(
            &conn,
            "SELECT s.handoff_id, s.idx, s.session_key, s.pending,
                    s.idx = (SELECT MAX(idx) FROM handoff_segments latest WHERE latest.handoff_id = s.handoff_id)
             FROM handoff_segments s JOIN handoffs h ON h.id = s.handoff_id
             WHERE s.agent_id = ?1 AND h.project_encoded = ?2 ORDER BY s.rowid",
            params![agent_id, project_encoded],
            |row| {
                let pending: i64 = row.get(3)?;
                let current: i64 = row.get(4)?;
                Ok(AbsorbedSegment {
                    handoff_id: row.get(0)?,
                    index: row.get::<_, i64>(1)?.max(0) as u32,
                    session_key: row.get(2)?,
                    pending: pending != 0,
                    current: current != 0,
                })
            },
        )
    }

    /// 全部聚合会话（测试用：核对库里还剩什么）。
    #[cfg(test)]
    pub fn list_all(&self) -> Result<Vec<HandoffSession>, String> {
        let conn = self.connect()?;
        let ids: Vec<String> = query_all(
            &conn,
            "SELECT id FROM handoffs ORDER BY created_at, id",
            params![],
            |row| row.get(0),
        )?;
        drop(conn);
        let mut out = Vec::with_capacity(ids.len());
        for id in ids {
            if let Some(session) = self.get(&id)? {
                out.push(session);
            }
        }
        Ok(out)
    }

    // ── 写 ──────────────────────────────────────────────────────────────

    /// 建聚合会话：连同它此刻已有的分段一次写入（一个事务）。编号已存在时报错。
    pub fn insert(&self, session: &HandoffSession) -> Result<(), String> {
        let conn = self.connect()?;
        let tx = conn.unchecked_transaction().map_err(db_err)?;
        let written = tx
            .execute(
                "INSERT INTO handoffs (id, project_path, project_encoded, title, current_agent_id,
                 origin_kind, origin_task_id, origin_step_id, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                params![
                    session.id,
                    session.project_path,
                    session.project_encoded,
                    session.title,
                    session.current_agent_id,
                    origin_kind(&session.origin),
                    session.origin.task_id(),
                    session.origin.step_id(),
                    session.created_at,
                    session.updated_at,
                ],
            )
            .map_err(db_err)?;
        if written == 0 {
            return Err("聚合会话没有写进库".to_string());
        }
        for segment in &session.segments {
            insert_segment_row(&tx, &session.id, segment)?;
        }
        tx.commit().map_err(db_err)
    }

    /// 加一段并改当前智能体（一个事务）。`segment.index` 必须接在现有分段的后面。
    pub fn append_segment(
        &self,
        handoff_id: &str,
        segment: &HandoffSegment,
        current_agent_id: &str,
        now: i64,
    ) -> Result<(), String> {
        let conn = self.connect()?;
        let tx = conn.unchecked_transaction().map_err(db_err)?;
        let next: i64 = tx
            .query_row(
                "SELECT COALESCE(MAX(idx), -1) + 1 FROM handoff_segments WHERE handoff_id = ?1",
                params![handoff_id],
                |row| row.get(0),
            )
            .map_err(db_err)?;
        if next != i64::from(segment.index) {
            return Err(format!(
                "新一段的序号接不上（要 {next}，给了 {}）",
                segment.index
            ));
        }
        let mut stored = segment.clone();
        stored.carried_user_ordinal = None;
        stored.turns = None;
        insert_segment_row(&tx, handoff_id, &stored)?;
        let updated = tx
            .execute(
                "UPDATE handoffs SET current_agent_id = ?2, updated_at = ?3 WHERE id = ?1",
                params![handoff_id, current_agent_id, now],
            )
            .map_err(db_err)?;
        if updated == 0 {
            return Err("没有找到这个聚合会话".to_string());
        }
        tx.commit().map_err(db_err)
    }

    /// 当前一段收尾：记结束时间、那一刻原生会话的消息条数；步骤来源另记怎么收场的与产出摘要。
    #[allow(clippy::too_many_arguments)]
    pub fn close_segment(
        &self,
        handoff_id: &str,
        index: u32,
        end_at: i64,
        end_index: usize,
        status: Option<&str>,
        result_summary: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.connect()?;
        let written = conn
            .execute(
                "UPDATE handoff_segments SET end_at = ?3, end_index = ?4, status = ?5, result_summary = ?6
                 WHERE handoff_id = ?1 AND idx = ?2",
                params![
                    handoff_id,
                    i64::from(index),
                    end_at,
                    end_index.min(i64::MAX as usize) as i64,
                    status,
                    result_summary,
                ],
            )
            .map_err(db_err)?;
        if written == 0 {
            return Err("没有找到这一段".to_string());
        }
        Ok(())
    }

    /// 去掉最后一段（切走了却一直没发消息的空段不留，E42）。
    pub fn remove_last_segment(&self, handoff_id: &str, index: u32) -> Result<(), String> {
        let conn = self.connect()?;
        let tx = conn.unchecked_transaction().map_err(db_err)?;
        let last: i64 = tx
            .query_row(
                "SELECT COALESCE(MAX(idx), -1) FROM handoff_segments WHERE handoff_id = ?1",
                params![handoff_id],
                |row| row.get(0),
            )
            .map_err(db_err)?;
        if last != i64::from(index) {
            return Err(format!("要撤掉的段（{index}）不是当前一段（{last}）"));
        }
        tx.execute(
            "DELETE FROM handoff_segments WHERE handoff_id = ?1 AND idx = ?2",
            params![handoff_id, i64::from(index)],
        )
        .map_err(db_err)?;
        tx.commit().map_err(db_err)
    }

    /// 改当前智能体（撤掉空段之后把当前智能体改回去）。
    pub fn set_current_agent(
        &self,
        handoff_id: &str,
        agent_id: &str,
        now: i64,
    ) -> Result<(), String> {
        self.connect()?
            .execute(
                "UPDATE handoffs SET current_agent_id = ?2, updated_at = ?3 WHERE id = ?1",
                params![handoff_id, agent_id, now],
            )
            .map_err(db_err)?;
        Ok(())
    }

    /// 改标题。
    pub fn set_title(&self, handoff_id: &str, title: &str, now: i64) -> Result<(), String> {
        self.connect()?
            .execute(
                "UPDATE handoffs SET title = ?2, updated_at = ?3 WHERE id = ?1",
                params![handoff_id, title, now],
            )
            .map_err(db_err)?;
        Ok(())
    }

    /// 登记这一段要带的内部提示词（H6：登记，不发送）。只登记原文。
    pub fn set_handoff(&self, handoff_id: &str, index: u32, text: &str) -> Result<(), String> {
        let written = self
            .connect()?
            .execute(
                "UPDATE handoff_segments SET handoff_pending = 1, handoff_text = ?3
                 WHERE handoff_id = ?1 AND idx = ?2",
                params![handoff_id, i64::from(index), text],
            )
            .map_err(db_err)?;
        if written == 0 {
            return Err("没有找到这一段".to_string());
        }
        Ok(())
    }

    /// 测试用：模拟这一版之前切换时留在分段上的记录文件。D16 乙之后产品不再写这两列（hub 不另抄
    /// 全文）；旧档案里有——删会话时文件跟着删、界面上旧分段的那一行还看得到，所以列和读法都留着。
    #[cfg(test)]
    pub(crate) fn set_legacy_record(
        &self,
        handoff_id: &str,
        index: u32,
        record_path: Option<&str>,
        record_chars: Option<usize>,
    ) -> Result<(), String> {
        self.connect()?
            .execute(
                "UPDATE handoff_segments SET record_path = ?3, record_chars = ?4
                 WHERE handoff_id = ?1 AND idx = ?2",
                params![
                    handoff_id,
                    i64::from(index),
                    record_path,
                    record_chars.map(|n| n.min(i64::MAX as usize) as i64),
                ],
            )
            .map_err(db_err)?;
        Ok(())
    }

    /// 发送入口取走这一段的内部提示词（H7：只挂这一条）。只有「这家智能体的这条会话正是某个
    /// 聚合会话的当前一段、而且登记着要带」才取得到：取走即清（`handoff_pending` 置 0），返回原文。
    pub fn take_handoff(
        &self,
        agent_id: &str,
        session_key: &str,
    ) -> Result<Option<String>, String> {
        let _guard = write_lock();
        let Some(id) = self.current_id_for_session(agent_id, session_key)? else {
            return Ok(None);
        };
        let conn = self.connect()?;
        let tx = conn.unchecked_transaction().map_err(db_err)?;
        let taken: Option<(String, i64)> = tx
            .query_row(
                "SELECT handoff_text, idx FROM handoff_segments
                 WHERE handoff_id = ?1 AND handoff_pending = 1 AND idx = (SELECT MAX(idx) FROM handoff_segments WHERE handoff_id = ?1)",
                params![id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(db_err)?;
        let Some((text, idx)) = taken else {
            return Ok(None);
        };
        tx.execute(
            "UPDATE handoff_segments SET handoff_pending = 0 WHERE handoff_id = ?1 AND idx = ?2",
            params![id, idx],
        )
        .map_err(db_err)?;
        tx.commit().map_err(db_err)?;
        Ok(Some(text))
    }

    /// 这一条没发出去：把取走的内部提示词放回去（下一条还带着）。
    pub fn restore_handoff(&self, agent_id: &str, session_key: &str) -> Result<(), String> {
        let _guard = write_lock();
        let Some(id) = self.current_id_for_session(agent_id, session_key)? else {
            return Ok(());
        };
        self.connect()?
            .execute(
                "UPDATE handoff_segments SET handoff_pending = 1
                 WHERE handoff_id = ?1 AND handoff_text IS NOT NULL
                   AND idx = (SELECT MAX(idx) FROM handoff_segments WHERE handoff_id = ?1)",
                params![id],
            )
            .map_err(db_err)?;
        Ok(())
    }

    /// 真实会话号解析出来了：把这一段的临时键换成真实号（E42），并记下别名。返回有没有换。
    pub fn resolve_key(
        &self,
        agent_id: &str,
        old_key: &str,
        new_key: &str,
    ) -> Result<bool, String> {
        if old_key == new_key {
            return Ok(false);
        }
        let _guard = write_lock();
        let conn = self.connect()?;
        let tx = conn.unchecked_transaction().map_err(db_err)?;
        let targets: Vec<(String, i64)> = query_all(
            &tx,
            "SELECT handoff_id, idx FROM handoff_segments WHERE agent_id = ?1 AND session_key = ?2 AND pending = 1",
            params![agent_id, old_key],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        if targets.is_empty() {
            return Ok(false);
        }
        for (handoff_id, idx) in &targets {
            tx.execute(
                "UPDATE handoff_segments SET session_key = ?3, pending = 0 WHERE handoff_id = ?1 AND idx = ?2",
                params![handoff_id, idx, new_key],
            )
            .map_err(db_err)?;
        }
        tx.execute(
            "INSERT OR REPLACE INTO handoff_aliases (agent_id, alias_key, session_key) VALUES (?1, ?2, ?3)",
            params![agent_id, old_key, new_key],
        )
        .map_err(db_err)?;
        tx.commit().map_err(db_err)?;
        Ok(true)
    }

    /// 某一步的聚合会话当前一段要是还没有真实会话号，给出它的临时键（引擎拉起这一步时沿用这个键，
    /// 发送入口才认得出这一轮要带内部提示词）。
    pub fn pending_key_for_step(&self, step_id: &str) -> Result<Option<String>, String> {
        Ok(self.for_step(step_id)?.and_then(|session| {
            session
                .current()
                .filter(|segment| segment.pending)
                .map(|segment| segment.session_key.clone())
        }))
    }

    /// 原生会话被删了：含它的聚合会话不再成立，一并去掉（连同别名）。临时键不算（那不是会话文件）。
    /// 返回被删掉的聚合会话各分段记下的**记录文件路径**——文件本身由调用方删（本模块不碰文件）。
    pub fn forget_session(&self, agent_id: &str, session_key: &str) -> Result<Vec<String>, String> {
        if crate::agent::command_config::is_transient_session_id(session_key) {
            return Ok(Vec::new());
        }
        let _guard = write_lock();
        let conn = self.connect()?;
        let tx = conn.unchecked_transaction().map_err(db_err)?;
        let real: Option<String> = tx
            .query_row(
                "SELECT session_key FROM handoff_aliases WHERE agent_id = ?1 AND alias_key = ?2",
                params![agent_id, session_key],
                |row| row.get(0),
            )
            .optional()
            .map_err(db_err)?;
        let real = real.unwrap_or_else(|| session_key.to_string());
        let ids: Vec<String> = query_all(
            &tx,
            "SELECT DISTINCT handoff_id FROM handoff_segments WHERE agent_id = ?1 AND session_key = ?2 AND pending = 0",
            params![agent_id, real],
            |row| row.get(0),
        )?;
        let mut records: Vec<String> = Vec::new();
        for id in &ids {
            // R1-03：先收下这份聚合会话记着的记录文件，再删行——文件跟着会话走，不留孤儿。
            records.extend(query_all(
                &tx,
                "SELECT record_path FROM handoff_segments WHERE handoff_id = ?1 AND record_path IS NOT NULL",
                params![id],
                |row| row.get(0),
            )?);
            tx.execute(
                "DELETE FROM handoff_segments WHERE handoff_id = ?1",
                params![id],
            )
            .map_err(db_err)?;
            tx.execute("DELETE FROM handoffs WHERE id = ?1", params![id])
                .map_err(db_err)?;
        }
        tx.execute(
            "DELETE FROM handoff_aliases WHERE agent_id = ?1 AND session_key = ?2",
            params![agent_id, real],
        )
        .map_err(db_err)?;
        tx.commit().map_err(db_err)?;
        Ok(records)
    }

    /// 某个聚合会话的编号——当且仅当这家智能体的这条会话正是它的当前一段。
    fn current_id_for_session(
        &self,
        agent_id: &str,
        session_key: &str,
    ) -> Result<Option<String>, String> {
        Ok(self
            .current_for_session(agent_id, session_key)?
            .map(|session| session.id))
    }
}

/// 库文件在 hub 数据目录里的位置（整个程序只有这一处拼这个路径）。
pub fn db_path(hub_home: &Path) -> PathBuf {
    hub_home.join("session-handoffs.db")
}

/// 逐级迁移到 [`SCHEMA_VERSION`]：每一级一个事务，语句和「版本号 = 这一级」同生同灭。
pub fn migrate(conn: &Connection) -> Result<(), String> {
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|e| format!("读取聚合会话库版本失败：{e}"))?;
    if version > SCHEMA_VERSION {
        return Err(format!(
            "聚合会话库的版本（{version}）高于当前程序支持的版本（{SCHEMA_VERSION}），请先升级应用"
        ));
    }
    let mut current = version;
    for (target, sql, failure) in MIGRATION_STEPS {
        if current >= target {
            continue;
        }
        apply_step(conn, target, sql).map_err(|e| format!("{failure}：{e}"))?;
        current = target;
    }
    Ok(())
}

/// 一级迁移：语句和版本号写在同一个事务里，先拿写锁（IMMEDIATE）。
fn apply_step(conn: &Connection, target: i64, sql: &str) -> rusqlite::Result<()> {
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    tx.execute_batch(sql)?;
    tx.execute_batch(&format!("PRAGMA user_version = {target};"))?;
    tx.commit()
}

const SESSION_COLS: &str = "id, project_path, project_encoded, title, current_agent_id, \
     origin_kind, origin_task_id, origin_step_id, created_at, updated_at";
const SEGMENT_COLS: &str = "handoff_id, idx, agent_id, session_key, pending, start_at, end_at, \
     start_index, end_index, switch_at, switched_from, reason, handoff_pending, handoff_text, \
     record_path, record_chars, status, result_summary";

const INSERT_SEGMENT: &str =
    "INSERT INTO handoff_segments (handoff_id, idx, agent_id, session_key, pending, \
     start_at, end_at, start_index, end_index, switch_at, switched_from, reason, handoff_pending, \
     handoff_text, record_path, record_chars, status, result_summary) \
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)";

fn insert_segment_row(
    conn: &Connection,
    handoff_id: &str,
    segment: &HandoffSegment,
) -> Result<(), String> {
    conn.execute(
        INSERT_SEGMENT,
        params![
            handoff_id,
            i64::from(segment.index),
            segment.agent_id,
            segment.session_key,
            segment.pending,
            segment.start_at,
            segment.end_at,
            i64::from(segment.start_index),
            segment.end_index.map(i64::from),
            segment.switch_at,
            segment.switched_from,
            segment.reason,
            segment.handoff_pending,
            segment.handoff_text,
            segment.record_path,
            segment
                .record_chars
                .map(|n| n.min(i64::MAX as usize) as i64),
            segment.status,
            segment.result_summary,
        ],
    )
    .map_err(db_err)?;
    Ok(())
}

/// 这条会话键对应的键（临时键经别名换成真实号）；不是别名原样返回。
fn real_key(conn: &Connection, agent_id: &str, session_key: &str) -> String {
    conn.query_row(
        "SELECT session_key FROM handoff_aliases WHERE agent_id = ?1 AND alias_key = ?2",
        params![agent_id, session_key],
        |row| row.get(0),
    )
    .optional()
    .ok()
    .flatten()
    .unwrap_or_else(|| session_key.to_string())
}

fn origin_kind(origin: &HandoffOrigin) -> &'static str {
    match origin {
        HandoffOrigin::Conversation => "conversation",
        HandoffOrigin::Step { .. } => "step",
    }
}

fn db_err(e: rusqlite::Error) -> String {
    format!("聚合会话库操作失败：{e}")
}

fn bad(field: &str, reason: impl std::fmt::Display) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(
        0,
        rusqlite::types::Type::Text,
        Box::new(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("{field}: {reason}"),
        )),
    )
}

fn query_all<T>(
    conn: &Connection,
    sql: &str,
    params: impl rusqlite::Params,
    map: impl Fn(&rusqlite::Row<'_>) -> rusqlite::Result<T>,
) -> Result<Vec<T>, String> {
    let mut stmt = conn.prepare(sql).map_err(db_err)?;
    let rows = stmt.query_map(params, map).map_err(db_err)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(db_err)?);
    }
    Ok(out)
}

fn query_one<T>(
    conn: &Connection,
    sql: &str,
    params: impl rusqlite::Params,
    map: impl Fn(&rusqlite::Row<'_>) -> rusqlite::Result<T>,
) -> Result<Option<T>, String> {
    conn.query_row(sql, params, map).optional().map_err(db_err)
}

/// 读出聚合会话本身（分段还没取）。
fn row_head(row: &rusqlite::Row<'_>) -> rusqlite::Result<HandoffSession> {
    let kind: String = row.get(5)?;
    let origin = match kind.as_str() {
        "conversation" => HandoffOrigin::Conversation,
        "step" => HandoffOrigin::Step {
            task_id: row.get(6)?,
            step_id: row
                .get::<_, Option<String>>(7)?
                .ok_or_else(|| bad("origin_step_id", "步骤来源没有步骤号"))?,
        },
        other => return Err(bad("origin_kind", format!("未知来源 {other}"))),
    };
    Ok(HandoffSession {
        id: row.get(0)?,
        project_path: row.get(1)?,
        project_encoded: row.get(2)?,
        title: row.get(3)?,
        current_agent_id: row.get(4)?,
        origin,
        created_at: row.get(8)?,
        updated_at: row.get(9)?,
        segments: Vec::new(),
    })
}

fn row_segment(row: &rusqlite::Row<'_>) -> rusqlite::Result<HandoffSegment> {
    let flag = |i: usize| -> rusqlite::Result<bool> { Ok(row.get::<_, i64>(i)? != 0) };
    let count = |i: usize| -> rusqlite::Result<Option<usize>> {
        Ok(row.get::<_, Option<i64>>(i)?.map(|n| n.max(0) as usize))
    };
    let index = |i: usize| -> rusqlite::Result<u32> { Ok(row.get::<_, i64>(i)?.max(0) as u32) };
    Ok(HandoffSegment {
        index: index(1)?,
        agent_id: row.get(2)?,
        session_key: row.get(3)?,
        pending: flag(4)?,
        start_at: row.get(5)?,
        end_at: row.get(6)?,
        start_index: index(7)?,
        end_index: count(8)?.map(|end| end.min(u32::MAX as usize) as u32),
        switch_at: row.get(9)?,
        switched_from: row.get(10)?,
        reason: row.get(11)?,
        handoff_pending: flag(12)?,
        handoff_text: row.get(13)?,
        record_path: row.get(14)?,
        record_chars: count(15)?,
        status: row.get(16)?,
        result_summary: row.get(17)?,
        carried_user_ordinal: None,
        turns: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_store() -> (HandoffStore, tempfile::TempDir) {
        let dir = tempfile::tempdir().expect("临时目录");
        let store = HandoffStore::open(dir.path().join("nested").join("session-handoffs.db"))
            .expect("打开库");
        (store, dir)
    }

    fn sample(id: &str) -> HandoffSession {
        HandoffSession {
            id: id.to_string(),
            project_path: "D:/work/alpha".into(),
            project_encoded: "--D--work--alpha--".into(),
            title: "登录功能".into(),
            current_agent_id: "agent-a".into(),
            origin: HandoffOrigin::Conversation,
            created_at: 1_000,
            updated_at: 2_000,
            segments: vec![HandoffSegment::first("agent-a", "sess-a", 1_000, 2_000, 12)],
        }
    }

    /// 建库、迁移、往返：分段与聚合会话逐字段读得回来；库版本记在 user_version。
    #[test]
    fn roundtrip_and_migration_version() {
        let (store, dir) = temp_store();
        assert!(
            dir.path()
                .join("nested")
                .join("session-handoffs.db")
                .is_file(),
            "父目录顺手建出来"
        );
        let mut session = sample("h1");
        session.origin = HandoffOrigin::Step {
            task_id: "task-1".into(),
            step_id: "step-1".into(),
        };
        session.segments.push(HandoffSegment::fresh(
            1,
            "agent-b",
            "pending-k",
            true,
            2_000,
            0,
            "agent-a",
            Some("错误处理太粗"),
        ));
        session.segments[1].handoff_text = Some("接力说明".into());
        session.segments[1].handoff_pending = true;
        session.segments[1].record_path = Some("D:/hub/handoffs/h1-1.md".into());
        session.segments[1].record_chars = Some(4321);
        store.insert(&session).expect("写入");

        let back = store.get("h1").expect("读取").expect("有这一条");
        assert_eq!(back.segments, session.segments);
        assert_eq!(back.origin, session.origin);
        assert_eq!(back.title, "登录功能");
        assert!(store.get("nope").expect("读取").is_none());

        let conn = store.connect().expect("连接");
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .expect("版本");
        assert_eq!(version, SCHEMA_VERSION);
        // 再打开一次：已经在最新版，什么都不做。
        HandoffStore::open(store.path().to_path_buf()).expect("重复打开");
    }

    /// 临时探针：坏库上 absorbed 到底返回什么（查完删）。
    #[test]
    fn probe_corrupted_db() {
        let dir = tempfile::tempdir().expect("临时目录");
        let path = dir.path().join("probe.db");
        let store = HandoffStore::open(path.clone()).expect("打开库");
        store.insert(&sample("h1")).expect("写入");
        let garbage = "这真的不是一个数据库文件。".repeat(64);
        std::fs::write(&path, garbage.as_bytes()).expect("写坏");
        let _ = std::fs::remove_file(dir.path().join("probe.db-wal"));
        let _ = std::fs::remove_file(dir.path().join("probe.db-shm"));
        let result = store.absorbed("agent-a", "--D--work--alpha--");
        println!("absorbed on corrupted db = {:?}", result);
        assert!(result.is_err(), "应当报错");
    }

    /// 版本高于程序支持的：报错、不打开、不动数据。
    #[test]
    fn newer_database_is_refused() {
        let dir = tempfile::tempdir().expect("临时目录");
        let path = dir.path().join("session-handoffs.db");
        let conn = Connection::open(&path).expect("建库");
        conn.execute_batch(CREATE_V1).expect("建表");
        conn.execute_batch(&format!("PRAGMA user_version = {};", SCHEMA_VERSION + 1))
            .expect("写版本");
        conn.execute("INSERT INTO handoffs VALUES ('keep', 'p', 'e', 't', 'a', 'conversation', NULL, NULL, 1, 1)", [])
            .expect("留一行");
        drop(conn);
        let error = HandoffStore::open(path.clone()).expect_err("应当拒绝");
        assert!(error.contains("高于当前程序支持的版本"), "{error}");
        let conn = Connection::open(&path).expect("只读核对");
        let kept: i64 = conn
            .query_row("SELECT COUNT(*) FROM handoffs", [], |row| row.get(0))
            .expect("数行");
        assert_eq!(kept, 1, "拒绝时不动数据");
    }

    /// 反查（H2）：任何一段对得上都找得到聚合会话；「当前一段」只认最后一段。
    #[test]
    fn lookup_by_session_and_current_segment() {
        let (store, _dir) = temp_store();
        store.insert(&sample("h1")).expect("写入");
        assert!(store
            .for_session("agent-a", "sess-a")
            .expect("查")
            .is_some());
        assert!(store
            .for_session("agent-a", "sess-zz")
            .expect("查")
            .is_none());
        assert!(
            store
                .for_session("agent-b", "sess-a")
                .expect("查")
                .is_none(),
            "换一家智能体同名不算"
        );
        assert!(store
            .current_for_session("agent-a", "sess-a")
            .expect("查")
            .is_some());

        let mut next =
            HandoffSegment::fresh(1, "agent-b", "pending-k", true, 3_000, 0, "agent-a", None);
        next.handoff_text = Some("接力".into());
        store
            .append_segment("h1", &next, "agent-b", 3_000)
            .expect("加一段");
        // 序号接不上的加不进去。
        let bad_index =
            HandoffSegment::fresh(5, "agent-c", "pending-x", true, 4_000, 0, "agent-b", None);
        assert!(store
            .append_segment("h1", &bad_index, "agent-c", 4_000)
            .is_err());

        assert!(
            store
                .current_for_session("agent-a", "sess-a")
                .expect("查")
                .is_none(),
            "a 不再是当前一段"
        );
        assert!(store
            .current_for_session("agent-b", "pending-k")
            .expect("查")
            .is_some());
        assert!(
            store
                .for_session("agent-a", "sess-a")
                .expect("查")
                .is_some(),
            "反查任何一段都算"
        );

        let absorbed = store
            .absorbed("agent-a", "--D--work--alpha--")
            .expect("反查")
            .pop()
            .expect("有一行");
        assert_eq!(
            (
                absorbed.handoff_id.as_str(),
                absorbed.index,
                absorbed.current
            ),
            ("h1", 0, false)
        );
        assert!(
            store
                .absorbed("agent-b", "--D--work--alpha--")
                .expect("反查")[0]
                .current
        );
        assert!(store
            .absorbed("agent-zz", "--D--work--alpha--")
            .expect("反查")
            .is_empty());
    }

    /// R1-02（评审修复）：反查按项目筛——同一家智能体在别的项目里的聚合会话不混进这个项目的清单。
    #[test]
    fn absorbed_only_lists_the_asked_project() {
        let (store, _dir) = temp_store();
        let mut other = sample("h2");
        other.project_path = "D:/work/beta".into();
        other.project_encoded = "--D--work--beta--".into();
        store.insert(&sample("h1")).expect("写入");
        store.insert(&other).expect("写入");
        let keys: Vec<String> = store
            .absorbed("agent-a", "--D--work--alpha--")
            .expect("按项目查")
            .into_iter()
            .map(|row| row.handoff_id)
            .collect();
        assert_eq!(keys, ["h1"], "只要这个项目的");
        assert!(store
            .absorbed("agent-a", "--D--work--beta--")
            .expect("按项目查")
            .iter()
            .all(|row| row.handoff_id == "h2"));
    }

    /// 内部提示词只挂新一段的第一条（H7）：取走即清、第二条取不到；没发出去能放回去。
    #[test]
    fn handoff_is_taken_once_and_can_be_restored() {
        let (store, _dir) = temp_store();
        store.insert(&sample("h1")).expect("写入");
        let next =
            HandoffSegment::fresh(1, "agent-b", "pending-k", true, 3_000, 0, "agent-a", None);
        store
            .append_segment("h1", &next, "agent-b", 3_000)
            .expect("加一段");
        assert_eq!(
            store.take_handoff("agent-b", "pending-k").expect("取"),
            None,
            "没登记过就没有"
        );
        store.set_handoff("h1", 1, "接力说明原文").expect("登记");
        // D16 乙之后登记内部提示词不再带记录文件；这一版之前留下的那两列读得出来（旧分段还看得到）。
        let segment = &store.get("h1").expect("读").expect("有").segments[1];
        assert!(segment.handoff_pending);
        assert_eq!(segment.handoff_text.as_deref(), Some("接力说明原文"));
        assert_eq!(
            (segment.record_path.clone(), segment.record_chars),
            (None, None)
        );
        store
            .set_legacy_record("h1", 1, Some("D:/hub/handoffs/h1-1.md"), Some(120))
            .expect("模拟旧档案");
        let segment = &store.get("h1").expect("读").expect("有").segments[1];
        assert_eq!(
            segment.record_path.as_deref(),
            Some("D:/hub/handoffs/h1-1.md")
        );
        assert_eq!(segment.record_chars, Some(120));

        // 不是当前一段取不到；别的会话键也取不到。
        assert_eq!(store.take_handoff("agent-a", "sess-a").expect("取"), None);
        assert_eq!(
            store.take_handoff("agent-b", "pending-other").expect("取"),
            None
        );
        assert_eq!(
            store
                .take_handoff("agent-b", "pending-k")
                .expect("取")
                .as_deref(),
            Some("接力说明原文")
        );
        assert_eq!(
            store.take_handoff("agent-b", "pending-k").expect("再取"),
            None,
            "只挂这一条"
        );

        store.restore_handoff("agent-b", "pending-k").expect("放回");
        assert_eq!(
            store
                .take_handoff("agent-b", "pending-k")
                .expect("取")
                .as_deref(),
            Some("接力说明原文")
        );
    }

    /// 真实会话号解析出来：临时键换成真实号，别名还认；之后再按真实号取不到内部提示词之外的异常。
    #[test]
    fn resolving_pending_key_keeps_alias() {
        let (store, _dir) = temp_store();
        store.insert(&sample("h1")).expect("写入");
        let next =
            HandoffSegment::fresh(1, "agent-b", "pending-k", true, 3_000, 0, "agent-a", None);
        store
            .append_segment("h1", &next, "agent-b", 3_000)
            .expect("加一段");
        assert_eq!(store.pending_key_for_step("step-x").expect("查"), None);
        assert!(
            !store
                .resolve_key("agent-b", "pending-k", "pending-k")
                .expect("同键"),
            "同键不换"
        );
        assert!(store
            .resolve_key("agent-b", "pending-k", "real-b")
            .expect("换键"));
        assert!(
            !store
                .resolve_key("agent-b", "pending-k", "real-b")
                .expect("再换"),
            "只换一次"
        );

        let session = store
            .current_for_session("agent-b", "real-b")
            .expect("查")
            .expect("有");
        let current = session.current().expect("当前一段");
        assert!(!current.pending);
        assert_eq!(current.session_key, "real-b");
        assert!(
            store
                .current_for_session("agent-b", "pending-k")
                .expect("查")
                .is_some(),
            "别名也认"
        );
        assert!(
            store
                .absorbed("agent-b", "--D--work--alpha--")
                .expect("反查")[0]
                .session_key
                == "real-b"
        );
    }

    /// 空段不留（E42）：只撤得掉最后一段；撤掉后前一段重新成为当前一段。
    #[test]
    fn only_the_last_empty_segment_can_be_removed() {
        let (store, _dir) = temp_store();
        store.insert(&sample("h1")).expect("写入");
        let next =
            HandoffSegment::fresh(1, "agent-b", "pending-k", true, 3_000, 0, "agent-a", None);
        store
            .append_segment("h1", &next, "agent-b", 3_000)
            .expect("加一段");
        assert!(store.remove_last_segment("h1", 0).is_err());
        store.remove_last_segment("h1", 1).expect("撤掉空段");
        let session = store.get("h1").expect("读").expect("有");
        assert_eq!(session.segments.len(), 1);
        assert!(store
            .current_for_session("agent-a", "sess-a")
            .expect("查")
            .is_some());
    }

    /// 收尾与删会话：收尾记下结束时刻和消息条数；原生会话删了，聚合会话一并去掉。
    #[test]
    fn close_segment_and_forget_session() {
        let (store, _dir) = temp_store();
        store.insert(&sample("h1")).expect("写入");
        store
            .close_segment("h1", 0, 9_000, 40, Some("completed"), Some("做完了"))
            .expect("收尾");
        assert!(store.close_segment("h1", 7, 9_000, 40, None, None).is_err());
        let segment = &store.get("h1").expect("读").expect("有").segments[0];
        assert_eq!((segment.end_at, segment.end_index), (Some(9_000), Some(40)));
        assert_eq!(segment.status.as_deref(), Some("completed"));
        assert_eq!(segment.result_summary.as_deref(), Some("做完了"));
        store.set_title("h1", "新标题", 9_500).expect("改标题");
        assert_eq!(store.get("h1").expect("读").expect("有").title, "新标题");

        assert_eq!(
            store
                .forget_session("agent-a", "pending-not-a-file")
                .expect("临时键"),
            Vec::<String>::new()
        );
        // R1-03：分段上记着的记录文件路径（这一版之前留下的）随删带出，文件本体由调用方删。
        let record = _dir.path().join("handoffs").join("h1-0.md");
        std::fs::create_dir_all(record.parent().expect("有父目录")).expect("建目录");
        std::fs::write(&record, b"# record").expect("写一份");
        store
            .set_legacy_record("h1", 0, Some(record.to_string_lossy().as_ref()), Some(8))
            .expect("记下记录文件");
        let removed = store.forget_session("agent-a", "sess-a").expect("删");
        assert_eq!(
            removed,
            [record.to_string_lossy().into_owned()],
            "带出记录文件路径"
        );
        assert!(store.get("h1").expect("读").is_none());
        assert!(store.list_all().expect("清单").is_empty());
    }

    /// 步骤来源的反查：按步骤号找得到，当前一段还没会话号时给出临时键。
    #[test]
    fn step_origin_lookup_and_pending_key() {
        let (store, _dir) = temp_store();
        let mut session = sample("h1");
        session.origin = HandoffOrigin::Step {
            task_id: "task-1".into(),
            step_id: "step-1".into(),
        };
        session.segments[0].end_at = None;
        session.segments[0].end_index = None;
        store.insert(&session).expect("写入");
        assert!(store.for_step("step-1").expect("查").is_some());
        assert!(store.for_step("step-2").expect("查").is_none());
        assert_eq!(
            store.pending_key_for_step("step-1").expect("查"),
            None,
            "第一段有会话号"
        );
        let next =
            HandoffSegment::fresh(1, "agent-b", "pending-k", true, 3_000, 0, "agent-a", None);
        store
            .append_segment("h1", &next, "agent-b", 3_000)
            .expect("加一段");
        assert_eq!(
            store.pending_key_for_step("step-1").expect("查").as_deref(),
            Some("pending-k")
        );
    }
}
