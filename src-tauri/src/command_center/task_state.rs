//! 任务行的生命周期写入（`store.rs` 的同一个 `impl Store`，D1）。
//!
//! 从异步结果写任务行的每一条路都集中在这里，规矩只有一条：**落库那一刻任务
//! 此刻的状态才是准的**。分派者的方案、放弃、复核、裁决落地时，手里拿的是几分
//! 钟前的任务快照；这几分钟里人可能取消了 / 删除了任务。所以：
//! - 状态迁移是比较后再写（[`Store::transition_task`]）：任务此刻不在期待的
//!   状态，就什么都不写；
//! - 取消是一步到位的一个事务（[`Store::cancel_task`]），不留「步骤已取消、任务
//!   还在分派中」的中间态给并发的方案落地钻空子；
//! - 只改一列的更新（审批档、分派者会话号、方案确认过没有）碰不到状态；其中「方案确认过没有」
//!   只跟着方案落地和人确认方案两件事写（[`Store::confirm_plan`]、`store::write_plan_rows`）。
//!
//! 任务行的**创建**只有 [`Store::insert_task`] 一条路（在 `store.rs`）：这里的
//! [`update_task_row`] 等更新都是 `UPDATE … WHERE id = ?`，删掉的任务不会被任何一条
//! 更新写回来。比较后再写的事务用 [`immediate`] 开（先拿写锁，读状态与写回之间没有
//! 别的写入者）。单独成文件只是为了让 `store.rs` 不越过千行。

use rusqlite::{params, Connection};

use super::model::*;
use super::plan_build::ReplanLanding;
use super::store::Store;
use super::store::{
    db_err, insert_event_row, query_all, query_one, row_request, row_step, row_task, to_json,
    update_request_row, update_step_row, write_plan_rows, OPEN_REQUEST_STATES, REQUEST_COLS,
    STEP_COLS, TASK_COLS,
};

/// 一次取消落库的结果。
#[derive(Debug)]
pub struct Cancelled {
    /// 写下的时间线。
    pub event: TaskEvent,
    /// 被作废的请求 id。
    pub closed_requests: Vec<String>,
    /// 这次转到「已取消」的步骤 id。
    pub cancelled_steps: Vec<String>,
}

impl Store {
    /// 任务此刻的状态；`None` = 任务不在了。
    pub fn task_status(&self, id: &str) -> Result<Option<TaskStatus>, String> {
        let conn = self.connect()?;
        let current: Option<String> = query_one(
            &conn,
            "SELECT status FROM tasks WHERE id = ?1",
            params![id],
            |r| r.get(0),
        )?;
        Ok(current.map(|s| TaskStatus::parse(&s).unwrap_or(TaskStatus::Pending)))
    }

    /// 任务状态迁移——「比较后再写」。任务**此刻**的状态在 `expected` 里，才把
    /// `task` 整行覆盖上去（可带一条时间线），一个事务里完成。任务不在了、或状态
    /// 已经变了，什么都不写，返回 `Ok(None)`。
    pub fn transition_task(
        &self,
        task: &Task,
        expected: &[TaskStatus],
        event: Option<&NewEvent>,
    ) -> Result<Option<TaskEvent>, String> {
        let conn = self.connect()?;
        let tx = immediate(&conn)?;
        if !task_in_state(&tx, &task.id, expected)? {
            return Ok(None);
        }
        update_task_row(&tx, task)?;
        let written = event.map(|ev| insert_event_row(&tx, ev)).transpose()?;
        tx.commit().map_err(db_err)?;
        Ok(written)
    }

    /// 人确认了方案（`confirm::confirm_in_store` 用）：任务离开「方案待确认」，同一个事务里记下
    /// 「方案确认过」（[`super::store::set_plan_confirmed`]），并把开启任务时的那份设置存进当前这一版
    /// 方案修订的 `settings_json`（v0.10.2 需求15，02 第 9 条第 3 点——几笔同生同灭，不会出现
    /// 「状态已经不在等确认、巡检却还按着它」或者反过来。比较后再写：任务此刻还在「方案待确认」才动，
    /// 否则什么都不写，返回 `Ok(None)`。`settings` 给 `None` 或任务还没有修订记录（升级前就开始的）
    /// 时那一格不写，读的一侧回落到任务行上的现值。
    pub(super) fn confirm_plan(
        &self,
        task: &Task,
        event: Option<&NewEvent>,
        settings: Option<&str>,
    ) -> Result<Option<TaskEvent>, String> {
        let conn = self.connect()?;
        let tx = immediate(&conn)?;
        if !task_in_state(&tx, &task.id, &[TaskStatus::Confirming])? {
            return Ok(None);
        }
        update_task_row(&tx, task)?;
        super::store::set_plan_confirmed(&tx, &task.id, true)?;
        if let Some(settings) = settings {
            tx.execute(
                "UPDATE plan_revisions SET settings_json = ?3 WHERE task_id = ?1 AND revision = ?2",
                params![task.id, i64::from(task.plan_revision), settings],
            )
            .map_err(db_err)?;
        }
        let written = event.map(|ev| insert_event_row(&tx, ev)).transpose()?;
        tx.commit().map_err(db_err)?;
        Ok(written)
    }

    /// 改写方案落地（v0.10.1 需求4 评审修复，D-P2-15）：**一个事务里**读步骤此刻的行 → 按它并方案
    /// （`compute`，纯计算）→ 写库。
    ///
    /// 和任务行同一个规矩（见本文件头）：落库那一刻步骤此刻的样子才是准的。出方案要几分钟，手里那份步骤快照
    /// 到这时可能已经旧了——人改过某一步的执行者、某一步刚起跑。以前并方案是拿快照先算好、到这里整行写回，
    /// 人在出方案期间改的执行者就被旧值盖掉了。现在并方案放在拿到写锁之后、对着此刻的行做，算完紧接着写。
    /// 比较后再写（D1）：任务此刻还在分派中才落地。
    pub(super) fn apply_replan(
        &self,
        task_id: &str,
        compute: impl FnOnce(&[Step]) -> Result<ReplanLanding, String>,
    ) -> Result<Option<(ReplanLanding, Vec<TaskEvent>)>, String> {
        let conn = self.connect()?;
        let tx = immediate(&conn)?;
        if !task_in_state(&tx, task_id, &[TaskStatus::Dispatching])? {
            return Ok(None);
        }
        let steps = query_all(
            &tx,
            &format!("SELECT {STEP_COLS} FROM steps WHERE task_id = ?1 ORDER BY position"),
            params![task_id],
            row_step,
        )?;
        let landing = compute(&steps)?;
        let written = write_plan_rows(
            &tx,
            &landing.stored,
            &landing.insert,
            &landing.delete,
            &landing.overwritten,
            &landing.events,
            &landing.reposition,
            landing.revision.as_ref(),
        )?;
        tx.commit().map_err(db_err)?;
        Ok(Some((landing, written)))
    }

    /// 改审批档：只动这一列，碰不到状态。任务不在了 / 已取消返回 `false`。
    pub fn set_task_tier(&self, task_id: &str, tier: Tier, now: i64) -> Result<bool, String> {
        let conn = self.connect()?;
        let written = conn
            .execute(
                "UPDATE tasks SET tier = ?2, updated_at = ?3 \
                 WHERE id = ?1 AND status <> 'cancelled'",
                params![task_id, tier.as_str(), now],
            )
            .map_err(db_err)?;
        Ok(written > 0)
    }

    /// 改任务的名字（v0.10.3 需求20）：只写 `title` 这一列（`updated_at` 跟着动），碰不到别的列。
    /// 名字从此只由两个定向写点改（这条、和首版方案落地的条件写 [`super::store::Store::apply_plan`]），
    /// 整行覆盖（[`update_task_row`]）不再碰它。任何状态的任务都能改（名字只是元数据，已结束的
    /// 也能改）；任务不在了返回 `false`。
    pub fn set_task_title(&self, task_id: &str, title: &str, now: i64) -> Result<bool, String> {
        let conn = self.connect()?;
        let written = conn
            .execute(
                "UPDATE tasks SET title = ?2, updated_at = ?3 WHERE id = ?1",
                params![task_id, title, now],
            )
            .map_err(db_err)?;
        Ok(written > 0)
    }

    /// 往任务的可用项目清单里加几项（方案里自动登记的目录，见 register_new_projects）：已有的（按归一化
    /// 路径比）不重复加；只动这一列。任务不在了报「没有找到」。读、合并、写回在同一个拿写锁的
    /// 事务里（评审遗留第 16 条）：两个任务同时登记时，后到的等锁、读到的是先到的写完之后的
    /// 那份，只往上加，不会把人家那条覆盖掉。
    pub fn add_known_projects(&self, task_id: &str, extra: &[KnownProject]) -> Result<(), String> {
        let conn = self.connect()?;
        let tx = immediate(&conn)?;
        let current: String = tx
            .query_row(
                "SELECT known_projects FROM tasks WHERE id = ?1",
                params![task_id],
                |row| row.get(0),
            )
            .map_err(db_err)?;
        let mut projects: Vec<KnownProject> = if current.trim().is_empty() {
            Vec::new()
        } else {
            super::store::from_json(&current)?
        };
        for item in extra {
            if !super::known_project(&projects, &item.path) {
                projects.push(item.clone());
            }
        }
        tx.execute(
            "UPDATE tasks SET known_projects = ?2 WHERE id = ?1",
            params![task_id, super::store::to_json(&projects)],
        )
        .map_err(db_err)?;
        tx.commit().map_err(db_err)?;
        Ok(())
    }

    /// 记下分派者会话的真实会话号：只动 `dispatcher_session_id` 这一列，并给这条会话打上
    /// 「主智能体会话」的标记（`lead_sessions` 表，按**会话号**记，同一个事务）。任务不在了返回 `false`——
    /// 标记照样打：会话文件还在，它就还是主智能体的会话（常规会话区只认这个标记；
    /// 主智能体的工作目录里照样能有人的普通会话，所以不按目录认）。
    /// 编辑重发换了会话号就再给新号打一个——标记跟着会话文件走。
    pub fn set_task_dispatcher_session(
        &self,
        task_id: &str,
        session_key: &str,
    ) -> Result<bool, String> {
        let conn = self.connect()?;
        let tx = conn.unchecked_transaction().map_err(db_err)?;
        let written = tx
            .execute(
                "UPDATE tasks SET dispatcher_session_id = ?2 WHERE id = ?1",
                params![task_id, session_key],
            )
            .map_err(db_err)?;
        insert_lead_mark(&tx, task_id, session_key, crate::util::now_ms())?;
        tx.commit().map_err(db_err)?;
        Ok(written > 0)
    }

    /// 打了标的全部会话号。
    pub fn lead_session_ids(&self) -> Result<std::collections::HashSet<String>, String> {
        let conn = self.connect()?;
        let mut stmt = conn
            .prepare("SELECT session_id FROM lead_sessions")
            .map_err(db_err)?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(db_err)?;
        let mut out = std::collections::HashSet::new();
        for row in rows {
            out.insert(row.map_err(db_err)?);
        }
        Ok(out)
    }

    /// 这条会话打没打标。
    pub fn is_marked_lead_session(&self, session_id: &str) -> Result<bool, String> {
        let conn = self.connect()?;
        let n: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM lead_sessions WHERE session_id = ?1",
                params![session_id],
                |row| row.get(0),
            )
            .map_err(db_err)?;
        Ok(n > 0)
    }

    /// 一次性补标（档案库升到带标记表的那一版之后，第一次启动时做）：`session_ids` 是主智能体
    /// 工作目录里这一刻已有的会话文件对应的会话号，全部打上标记。打标机制上线之前，那里面的会话
    /// 都是主智能体的会话（任务删了、或那时没记会话号，在档案库里对不上）。
    ///
    /// **只做一次**，做没做过记在档案库里（`settings` 表的一个键，和标记同一个事务）：以后人在这个
    /// 目录里新建的普通会话不经过这里，不会被标上。返回这次新打标的个数。
    pub fn backfill_lead_marks_once<I>(&self, session_ids: I, now: i64) -> Result<usize, String>
    where
        I: IntoIterator<Item = String>,
    {
        const FLAG: &str = "lead_marks_backfilled";
        let conn = self.connect()?;
        let tx = immediate(&conn)?;
        let done: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM settings WHERE key = ?1",
                params![FLAG],
                |row| row.get(0),
            )
            .map_err(db_err)?;
        if done > 0 {
            return Ok(0);
        }
        let mut marked = 0;
        for session_id in session_ids {
            if session_id.trim().is_empty() {
                continue;
            }
            marked += insert_lead_mark(&tx, "", &session_id, now)?;
        }
        tx.execute(
            "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, '1')",
            params![FLAG],
        )
        .map_err(db_err)?;
        tx.commit().map_err(db_err)?;
        Ok(marked)
    }

    /// 取消任务，一个事务里做完：未到终态的步骤转「已取消」、未完结的请求作废、
    /// 任务转「已取消」、写一条时间线（`event` 由调用方拟好）。
    ///
    /// 已取消的再取消返回 `Ok(None)`（什么都不写）；已完成的报 `TASK_DONE:`；
    /// 任务不在了报「没有找到」。
    pub fn cancel_task(
        &self,
        task_id: &str,
        event: &NewEvent,
        now: i64,
    ) -> Result<Option<Cancelled>, String> {
        let conn = self.connect()?;
        let tx = immediate(&conn)?;
        let Some(mut task) = query_one(
            &tx,
            &format!("SELECT {TASK_COLS} FROM tasks WHERE id = ?1"),
            params![task_id],
            row_task,
        )?
        else {
            return Err("没有找到这个任务".to_string());
        };
        if task.status == TaskStatus::Cancelled {
            return Ok(None);
        }
        if task.status == TaskStatus::Done {
            return Err(format!("{ERR_TASK_DONE}任务已完成，不能再取消"));
        }
        let steps = query_all(
            &tx,
            &format!("SELECT {STEP_COLS} FROM steps WHERE task_id = ?1 ORDER BY position, id"),
            params![task_id],
            row_step,
        )?;
        let mut cancelled_steps = Vec::new();
        for step in steps.iter().filter(|s| !s.status.is_terminal()) {
            let next = cancelled_step(step, now);
            update_step_row(&tx, &next, None)?;
            cancelled_steps.push(next.id);
        }
        let mut closed_requests = Vec::new();
        let open = format!("IN {OPEN_REQUEST_STATES}");
        for mut rec in requests_where(&tx, Some(task_id), &open)? {
            rec.state = RequestState::Failed.as_str().to_string();
            rec.final_answer = Some("任务已取消，请求作废".to_string());
            rec.resolved_at = Some(now);
            update_request_row(&tx, &rec)?;
            closed_requests.push(rec.id);
        }
        task.status = TaskStatus::Cancelled;
        task.finished_at = Some(now);
        task.updated_at = now;
        // 先写任务行（它顺手把最新批次——可能正是安排到一半、还没有步骤的那一批——标成
        // 已取消），再撤掉空批次：上一批的状态原样留着（它当时是已完成就还是已完成）。
        update_task_row(&tx, &task)?;
        super::batches::drop_empty_batches(&tx, task_id)?;
        let written = insert_event_row(&tx, event)?;
        tx.commit().map_err(db_err)?;
        Ok(Some(Cancelled {
            event: written,
            closed_requests,
            cancelled_steps,
        }))
    }
}

/// 取消时一个未到终态的步骤落下来的样子（安排下一批封存上一批时也用它，见
/// `batches.rs`）。
/// 任务名字的口径（v0.10.3 需求20）：首尾空白剪掉；剪完是空的报错（空名字、只有空格的名字
/// 存不了）；超过 40 个字截到 40——上限与建任务时一致（确认88）。
pub fn sanitize_task_title(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("名字不能是空的，写点什么再保存".to_string());
    }
    Ok(super::model::truncate_chars(trimmed, 40))
}

pub(super) fn cancelled_step(step: &Step, now: i64) -> Step {
    let mut next = step.clone();
    next.status = StepStatus::Cancelled;
    next.attention = Attention::None;
    next.suspected_stuck = false;
    next.stuck_since = None;
    next.lease_token = None;
    next.lease_at = None;
    next.error = None;
    next.finished_at = Some(now);
    next.updated_at = now;
    next
}

// ── 行级原语：只更新不建行、比较后再写 ───────────────────────────────────

/// 建任务行（只在这里 INSERT）。项目 / 智能体清单跟着任务一起落库。
pub(super) fn insert_task_row(
    conn: &Connection,
    task: &Task,
    context: &TaskContext,
) -> Result<(), String> {
    conn.execute(
        "INSERT INTO tasks (id, title, goal, acceptance, project_scope, tier, status, \
         dispatcher_agent_id, dispatcher_provider, dispatcher_model, dispatcher_session_id, \
         executor_agent_id, plan_summary, created_at, updated_at, finished_at, \
         known_projects, known_agents, auto_run, executor_provider, executor_model, executor_mode, \
         plan_confirmed, plan_revision, worktree_mode, integration_branch) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, \
         ?20, ?21, ?22, ?23, ?24, ?25, ?26)",
        params![
            task.id,
            task.title,
            task.goal,
            task.acceptance,
            to_json(&task.project_scope),
            task.tier.as_str(),
            task.status.as_str(),
            task.dispatcher_agent_id,
            task.dispatcher_provider,
            task.dispatcher_model,
            task.dispatcher_session_id,
            task.executor_agent_id,
            task.plan_summary,
            task.created_at,
            task.updated_at,
            task.finished_at,
            to_json(&context.known_projects),
            to_json(&context.known_agents),
            i64::from(task.auto_run),
            task.executor_provider,
            task.executor_model,
            task.executor_mode.as_str(),
            i64::from(task.plan_confirmed),
            // 新任务还没有方案；之后只由方案落地的定向写点改（`plan_revisions.rs`）。
            i64::from(task.plan_revision),
            // Worktree 模式与集成分支（v0.10.2 需求16）：建任务时定；集成分支读不到时为空，
            // 第一次准备树兜底写（`Store::set_task_integration_branch_if_empty`）。
            i64::from(task.worktree_mode),
            task.integration_branch,
        ],
    )
    .map_err(db_err)?;
    Ok(())
}

/// 整行覆盖一个**已存在**的任务（不动项目 / 智能体清单），并把**最新批次**的状态写成
/// 任务此刻的状态（任务批次：批次在它还是最新批次期间跟着任务走，之后冻结；这里是唯一的
/// 写点）。任务不在了就什么都不写，返回 `false`——没有 upsert：删掉的任务不会被写回来（D1）。
///
/// 不写审批档、分派者会话号、方案确认过没有、当前修订号这四列，也**不写名字**：它们只由定向写点改
/// （`set_task_tier`、`set_task_dispatcher_session`、`set_plan_confirmed`、方案落地时随修订行一起写，见
/// `plan_revisions.rs`；名字只由改名命令（`set_task_title`）和首版方案落地的条件写（`apply_plan`）改，
/// v0.10.3 需求20）。这里的 `task` 多半是更早读出来的——方案落地用的就发起
/// 分派之前读的那一份——照着它整行写回去，会把这期间人改的审批档写回旧的、把刚落盘的会话号
/// 写回空、把人刚改的新名字写回旧名。人在会话页里给分派者发话、重启后打开它的会话，都按会话号那一列认会话
/// （v0.10.0 装包后第二轮补修）。
///
/// 「已归档」同理不照着手里的任务写（它不在 [`Task`] 里，只在库里）。只有一处会动它（v0.10.1 需求11，
/// D35 甲）：任务**从别的状态进入「需要你处理」**时把它清掉——归档的任务之后又轮到需要人处理，自己回到
/// 「需要你处理」那一组。右边只看库里这一行此刻的状态和这次要写的新状态，不读手里的旧快照；
/// 已经在「需要你处理」的再怎么写都不清（人归档它的时候就知道它在等，留在归档里不催）。
pub(super) fn update_task_row(conn: &Connection, task: &Task) -> Result<bool, String> {
    let written = conn
        .execute(
            // 名字（title）不在整行覆盖里（v0.10.3 需求20）：手里这份多半是旧快照，照着写会把
            // 人改过的新名字冲回旧名——它只由 `set_task_title` 和首版方案落地的条件写改。
            "UPDATE tasks SET goal = ?2, acceptance = ?3, project_scope = ?4, \
             status = ?5, dispatcher_agent_id = ?6, dispatcher_provider = ?7, \
             dispatcher_model = ?8, executor_agent_id = ?9, \
             plan_summary = ?10, created_at = ?11, updated_at = ?12, finished_at = ?13, \
             auto_run = ?14, executor_provider = ?15, executor_model = ?16, executor_mode = ?17, \
             archived = CASE WHEN ?5 = 'attention' AND status <> 'attention' \
                             THEN 0 ELSE archived END \
             WHERE id = ?1",
            params![
                task.id,
                task.goal,
                task.acceptance,
                to_json(&task.project_scope),
                task.status.as_str(),
                task.dispatcher_agent_id,
                task.dispatcher_provider,
                task.dispatcher_model,
                task.executor_agent_id,
                task.plan_summary,
                task.created_at,
                task.updated_at,
                task.finished_at,
                i64::from(task.auto_run),
                task.executor_provider,
                task.executor_model,
                task.executor_mode.as_str(),
            ],
        )
        .map_err(db_err)?;
    conn.execute(
        "UPDATE batches SET status = ?2 WHERE task_id = ?1 \
         AND no = (SELECT MAX(no) FROM batches WHERE task_id = ?1)",
        params![task.id, task.status.as_str()],
    )
    .map_err(db_err)?;
    Ok(written > 0)
}

/// 开一个立刻拿写锁的事务：里面的「读状态 → 决定 → 写」对其它连接是原子的
/// （比较后再写的前提）。等锁靠 `busy_timeout`。
pub(super) fn immediate(conn: &Connection) -> Result<rusqlite::Transaction<'_>, String> {
    rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)
        .map_err(db_err)
}

/// 给会话号打上「主智能体会话」的标记（已经在标记表里的不动）。返回这次是不是新写了一行。
/// 空会话号不打（还没有真实会话号的时候不是一条会话）。
fn insert_lead_mark(
    conn: &Connection,
    task_id: &str,
    session_id: &str,
    now: i64,
) -> Result<usize, String> {
    let session_id = session_id.trim();
    if session_id.is_empty() {
        return Ok(0);
    }
    conn.execute(
        "INSERT OR IGNORE INTO lead_sessions (session_id, task_id, marked_at) VALUES (?1, ?2, ?3)",
        params![session_id, task_id, now],
    )
    .map_err(db_err)
}

/// 还能接时间线的任务状态：除了「已取消」。已完成的任务要接——最后一步完成的
/// 那条时间线是在状态翻成「已完成」之后写的。
pub(super) const NOT_CANCELLED: &[TaskStatus] = &[
    TaskStatus::Pending,
    TaskStatus::Dispatching,
    TaskStatus::Confirming,
    TaskStatus::Active,
    TaskStatus::Attention,
    TaskStatus::Done,
];

/// 任务此刻的状态是不是 `expected` 之一。任务不在了算不对。
pub(super) fn task_in_state(
    conn: &Connection,
    task_id: &str,
    expected: &[TaskStatus],
) -> Result<bool, String> {
    let current: Option<String> = query_one(
        conn,
        "SELECT status FROM tasks WHERE id = ?1",
        params![task_id],
        |r| r.get(0),
    )?;
    Ok(current.is_some_and(|s| expected.iter().any(|e| e.as_str() == s)))
}

/// 没到终态的请求（`condition` 接在 `state` 后面）；可在事务里用。
pub(super) fn requests_where(
    conn: &Connection,
    task_id: Option<&str>,
    condition: &str,
) -> Result<Vec<RequestRecord>, String> {
    let sql = format!(
        "SELECT {REQUEST_COLS} FROM requests WHERE (state {condition}) \
         AND (?1 IS NULL OR task_id = ?1) ORDER BY created_at"
    );
    query_all(conn, &sql, params![task_id], row_request)
}
