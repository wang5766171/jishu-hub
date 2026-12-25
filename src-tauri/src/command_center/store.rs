//! v0.10.0 需求2：任务指挥台——全局任务档案库（SQLite，
//! `<hub_home>/command-center.db`）。
//!
//! 这是不可再生的长期数据（重建等于清空用户档案）：版本记在 `PRAGMA user_version`；
//! 低版本**逐级原地迁移**（见 [`Store::migrate`]，在 `schema.rs`），禁止 DROP
//! 重建；版本高于当前程序支持的版本时报错、不打开（不猜结构）。
//!
//! 连接方式：每次调用各开一条连接（`busy_timeout` 兜住并发），不跨调用持有
//! 连接，因此 `Store` 只有路径、可以随意克隆，塞进阻塞线程池没有负担。
//!
//! 表：`tasks` 任务（含建任务时解析好的可用项目 / 智能体清单）、`steps` 步骤、
//! `events` 追加式时间线、`requests` 被接管的执行者请求及其处理过程、
//! `dispatcher_turns` 分派者对话、`batches` 批次（任务批次，读写与事务在 `batches.rs`）。
//! （`settings` 表是旧版留下的，指挥台设置已改存插件配置面，不再读写。）
//!
//! 不变量（本模块保证，调用方不必自己维护）：
//! - **每次写步骤都顺带重算所属任务的状态**（`batches::task_status_of`：只看最新批次的
//!   步骤与任何批次里还没结束的步骤）。
//!   已取消 / 分派中 / 方案待确认的任务不参与重算。
//! - **任务行只由 [`Store::insert_task`] 创建**（D1）。其余每一条写任务行的路都是
//!   `UPDATE … WHERE id = ?`：删掉的任务不会被迟到的后台结果写回来。
//! - **从异步结果写任务行必须「比较后再写」**（[`Store::transition_task`]、
//!   [`Store::apply_plan`]、`task_state.rs`）：手里拿的是几分钟前的快照，落库那一刻
//!   任务可能已被取消 / 删除；先看它此刻的状态，对不上就什么都不写。

use rusqlite::{params, Connection, OptionalExtension, Row};
use std::collections::HashMap;
use std::path::PathBuf;

use super::batches::{insert_batch_row, row_batch, task_status_of, BATCH_COLS};
use super::executor_mode::ExecutorMode;
use super::model::*;
use super::task_state::{
    immediate, insert_task_row, requests_where, task_in_state, update_task_row, NOT_CANCELLED,
};

/// 任务档案库。所有方法都是 `&self`，各自开连接。建库、迁移与开连接在
/// [`super::schema`]（同一个 `impl`）。
#[derive(Debug, Clone)]
pub struct Store {
    pub(super) path: PathBuf,
}

pub(super) const TASK_COLS: &str = "id, title, goal, acceptance, project_scope, tier, status, \
     dispatcher_agent_id, dispatcher_provider, dispatcher_model, dispatcher_session_id, \
     executor_agent_id, plan_summary, created_at, updated_at, finished_at, \
     known_projects, known_agents, auto_run, \
     executor_provider, executor_model, executor_mode, plan_confirmed, plan_revision, \
     worktree_mode, integration_branch";
pub(super) const STEP_COLS: &str =
    "id, task_id, position, title, instruction, project_path, depends_on, \
     agent_id, status, attempt, rework_rounds, session_id, result_summary, error, attention, \
     suspected_stuck, stuck_since, lease_token, lease_at, last_progress_at, started_at, \
     finished_at, created_at, updated_at, provider, model, batch_no, \
     worktree_path, worktree_branch, base_commit, worktree_group, lease_owner, session_from, role_tag";
pub(super) const REQUEST_COLS: &str =
    "id, task_id, step_id, session_key, kind, request_key, payload, \
     state, tier, dispatcher_summary, dispatcher_suggestion, final_answer, created_at, \
     resolved_at, risk, escalated_reason, dispatcher_reason";
#[cfg(test)]
const TURN_COLS: &str = "at, kind, step_id, prompt, output, ok";
const EVENT_COLS: &str = "seq, task_id, step_id, at, kind, text, data";

const UPDATE_STEP_SQL: &str = "UPDATE steps SET task_id = ?2, position = ?3, title = ?4, \
     instruction = ?5, project_path = ?6, depends_on = ?7, agent_id = ?8, status = ?9, \
     attempt = ?10, rework_rounds = ?11, session_id = ?12, result_summary = ?13, \
     error = ?14, attention = ?15, suspected_stuck = ?16, stuck_since = ?17, \
     lease_token = ?18, lease_at = ?19, last_progress_at = ?20, started_at = ?21, \
     finished_at = ?22, created_at = ?23, updated_at = ?24, provider = ?25, model = ?26, \
     worktree_path = ?27, worktree_branch = ?28, base_commit = ?29, worktree_group = ?30, \
     lease_owner = ?31, session_from = ?32, role_tag = ?33 \
     WHERE id = ?1";

pub(super) const OPEN_REQUEST_STATES: &str = "('held', 'auto', 'decided', 'escalated', 'answered')";

impl Store {
    // ── 任务 ────────────────────────────────────────────────────────────

    /// 写入任务，连同建任务时解析好的项目 / 智能体清单，以及它的第 1 批（任务批次：建任务
    /// 就是第一次安排）。**这是唯一能建任务行的入口**（D1）；id 已存在时报错。之后改
    /// 任务行一律走 [`Self::transition_task`] / [`Self::apply_plan`] / `task_state.rs` 里的更新。
    pub fn insert_task(&self, task: &Task, context: &TaskContext) -> Result<(), String> {
        let conn = self.connect()?;
        let tx = conn.unchecked_transaction().map_err(db_err)?;
        insert_task_row(&tx, task, context)?;
        insert_batch_row(
            &tx,
            &super::batches::Batch {
                task_id: task.id.clone(),
                no: 1,
                instruction: None,
                status: task.status,
                created_at: task.created_at,
            },
        )?;
        tx.commit().map_err(db_err)
    }

    pub fn get_task(&self, id: &str) -> Result<Task, String> {
        let conn = self.connect()?;
        query_one(
            &conn,
            &format!("SELECT {TASK_COLS} FROM tasks WHERE id = ?1"),
            params![id],
            row_task,
        )?
        .ok_or_else(|| "没有找到这个任务".to_string())
    }

    /// 某个任务和它的全部步骤（按显示序号），一次读成：同一个连接、同一个读事务，
    /// 不会读到「任务还是旧状态、步骤已经是新的」这种中间态。任务不在了 → `None`。
    /// 按分派者会话号找它的任务（人在会话页里给分派者发话时用；一条分派者会话只属于一个任务）。
    pub fn task_by_lead_session(&self, session_id: &str) -> Result<Option<Task>, String> {
        let conn = self.connect()?;
        query_one(
            &conn,
            &format!("SELECT {TASK_COLS} FROM tasks WHERE dispatcher_session_id = ?1 LIMIT 1"),
            params![session_id],
            row_task,
        )
    }

    pub fn get_task_with_steps(&self, id: &str) -> Result<Option<(Task, Vec<Step>)>, String> {
        let conn = self.connect()?;
        let tx = conn.unchecked_transaction().map_err(db_err)?;
        let task = query_one(
            &tx,
            &format!("SELECT {TASK_COLS} FROM tasks WHERE id = ?1"),
            params![id],
            row_task,
        )?;
        let steps = query_all(
            &tx,
            &format!("SELECT {STEP_COLS} FROM steps WHERE task_id = ?1 ORDER BY position, id"),
            params![id],
            row_step,
        )?;
        tx.commit().map_err(db_err)?;
        Ok(task.map(|task| (task, steps)))
    }

    /// 任务详情的五份档案一次读成（`queries.rs` 的 `get_task` 用）：任务、步骤、
    /// 时间线、界面要显示的请求、批次在同一个连接、同一个读事务里读——方案落地是
    /// 一个事务（[`Self::apply_plan`]：任务状态与步骤一起换），五次各开一条连接读
    /// 会读到「任务还是旧状态、步骤已经是新的」这种中间态。任务不在了 → `None`。
    /// 步骤的内存加工（最近进展、实际用的模型）不在这层，仍由调用方做。
    pub fn get_task_detail(&self, id: &str) -> Result<Option<TaskDetail>, String> {
        let conn = self.connect()?;
        let tx = conn.unchecked_transaction().map_err(db_err)?;
        let task = query_one(
            &tx,
            &format!("SELECT {TASK_COLS} FROM tasks WHERE id = ?1"),
            params![id],
            row_task,
        )?;
        let mut steps = query_all(
            &tx,
            &format!("SELECT {STEP_COLS} FROM steps WHERE task_id = ?1 ORDER BY position, id"),
            params![id],
            row_step,
        )?;
        let events = query_all(
            &tx,
            &format!("SELECT {EVENT_COLS} FROM events WHERE task_id = ?1 ORDER BY seq"),
            params![id],
            row_event,
        )?;
        // 条件与 [`Self::list_unsettled_requests`] 一致：还没到终态的，加上处理失败的。
        let open_requests = requests_where(
            &tx,
            Some(id),
            &format!("IN {OPEN_REQUEST_STATES} OR state = 'failed'"),
        )?;
        let batches = query_all(
            &tx,
            &format!("SELECT {BATCH_COLS} FROM batches WHERE task_id = ?1 ORDER BY no"),
            params![id],
            row_batch,
        )?;
        // 列的次序按 row_stop_note 的读法排（kind 在前），步骤号另占一列。
        let stops = query_all(
            &tx,
            "SELECT kind, text, suggestion, by, at, step_id FROM step_stops              WHERE task_id = ?1 AND resolved_at IS NULL ORDER BY id",
            params![id],
            |row| Ok((row.get::<_, String>(5)?, row_stop_note(row)?)),
        )?;
        // 「上次的调整没有成功」还挂不挂着：最后一条 plan_issue 之后没有 plan_adopted 才算
        //（02 的 17.3：之后有方案成功落地时清空）。
        let mut task = task;
        if let Some(task) = task.as_mut() {
            task.last_plan_issue = events
                .iter()
                .rposition(|e| e.kind == "plan_issue")
                .filter(|idx| !events[*idx + 1..].iter().any(|e| e.kind == "plan_adopted"))
                .map(|idx| PlanIssue {
                    text: events[idx].text.clone(),
                    at: events[idx].at,
                });
        }
        // 往来卡片（v0.10.3 需求2 后半）：同一事务里读往来记录，按「相邻同向同类」合成卡片
        // JSON（与会话里的卡片同一份数据、同一种形状）。
        let interaction_cards = match &task {
            Some(task) => super::interactions::interactions_in_tx(&tx, &task.id)
                .map(|rows| super::interaction_cards::card_docs(&rows))
                .unwrap_or_default(),
            None => Vec::new(),
        };
        tx.commit().map_err(db_err)?;
        Ok(task.map(|task| {
            for step in steps.iter_mut() {
                step.stop_note = stops
                    .iter()
                    .rev()
                    .find(|(step_id, _)| step_id == &step.id)
                    .map(|(_, note)| note.clone());
            }
            TaskDetail {
                task,
                steps,
                events,
                open_requests,
                batches,
                interaction_cards,
            }
        }))
    }

    /// 新的在前。
    pub fn list_tasks(&self) -> Result<Vec<Task>, String> {
        let conn = self.connect()?;
        query_all(
            &conn,
            &format!("SELECT {TASK_COLS} FROM tasks ORDER BY created_at DESC, id"),
            params![],
            row_task,
        )
    }

    /// 处在某个状态、而且**没有归档**的任务有几个。不算归档了的（v0.10.1 需求11，D35 甲：归档的任务
    /// 不催人）——「需要你处理」的数字因此永远等于清单里那一组的行数。
    pub fn count_unarchived_tasks_with_status(&self, status: TaskStatus) -> Result<usize, String> {
        let conn = self.connect()?;
        let n: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM tasks WHERE status = ?1 AND archived = 0",
                params![status.as_str()],
                |r| r.get(0),
            )
            .map_err(db_err)?;
        Ok(n.max(0) as usize)
    }

    /// 处在某个状态、而且没有归档的任务整行，最近更新的在前（托盘悬停提示要标题；顺序同
    /// [`Store::unarchived_task_ids_with_status`]）。不算归档了的，理由见
    /// [`Store::count_unarchived_tasks_with_status`]。
    pub fn list_unarchived_tasks_with_status(
        &self,
        status: TaskStatus,
    ) -> Result<Vec<Task>, String> {
        let conn = self.connect()?;
        query_all(
            &conn,
            &format!(
                "SELECT {TASK_COLS} FROM tasks WHERE status = ?1 AND archived = 0 ORDER BY updated_at DESC, id"
            ),
            params![status.as_str()],
            row_task,
        )
    }

    /// 建任务时解析好的项目与智能体清单。
    pub fn load_task_context(&self, task_id: &str) -> Result<TaskContext, String> {
        let conn = self.connect()?;
        let (projects, agents): (String, String) = conn
            .query_row(
                "SELECT known_projects, known_agents FROM tasks WHERE id = ?1",
                params![task_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(db_err)?;
        Ok(TaskContext {
            known_projects: from_json(&projects)?,
            known_agents: from_json(&agents)?,
        })
    }

    // ── 步骤 ────────────────────────────────────────────────────────────

    /// 写入单个步骤，并重算所属任务的状态。引擎只经 [`Self::apply_plan`] 在事务
    /// 里写步骤（任务行、步骤、时间线一次落盘），不走这个单条入口——它只有测试
    /// 在用（铺场景）。
    #[cfg(test)]
    pub fn insert_step(&self, step: &Step) -> Result<(), String> {
        let conn = self.connect()?;
        let tx = conn.unchecked_transaction().map_err(db_err)?;
        insert_step_row(&tx, step)?;
        refresh_task_status(&tx, &step.task_id, step.updated_at)?;
        tx.commit().map_err(db_err)
    }

    /// 整行覆盖，并重算所属任务状态。步骤不存在时报错。
    pub fn update_step(&self, step: &Step) -> Result<(), String> {
        let conn = self.connect()?;
        let tx = conn.unchecked_transaction().map_err(db_err)?;
        if !update_step_row(&tx, step, None)? {
            return Err("没有找到这个步骤".to_string());
        }
        refresh_task_status(&tx, &step.task_id, step.updated_at)?;
        tx.commit().map_err(db_err)
    }

    /// 整行覆盖，但只在租约仍是 `lease` 时生效（过期的后台任务写不进新一轮
    /// 的状态）。返回是否真的写了。
    pub fn update_step_with_lease(&self, step: &Step, lease: Option<&str>) -> Result<bool, String> {
        let conn = self.connect()?;
        let tx = conn.unchecked_transaction().map_err(db_err)?;
        let applied = update_step_row(&tx, step, lease)?;
        if applied {
            refresh_task_status(&tx, &step.task_id, step.updated_at)?;
        }
        tx.commit().map_err(db_err)?;
        Ok(applied)
    }

    pub fn get_step(&self, id: &str) -> Result<Step, String> {
        self.steps_where("id = ?1", params![id])?
            .pop()
            .ok_or_else(|| "没有找到这个步骤".to_string())
    }

    /// 步骤连同所属任务。
    pub fn get_step_with_task(&self, id: &str) -> Result<(Step, Task), String> {
        let step = self.get_step(id)?;
        let task = self.get_task(&step.task_id)?;
        Ok((step, task))
    }

    /// 按条件取步骤，按显示序号排。
    fn steps_where(
        &self,
        condition: &str,
        params: impl rusqlite::Params,
    ) -> Result<Vec<Step>, String> {
        let conn = self.connect()?;
        query_all(
            &conn,
            &format!("SELECT {STEP_COLS} FROM steps WHERE {condition} ORDER BY position, id"),
            params,
            row_step,
        )
    }

    /// 某个任务的全部步骤，按显示序号排。
    pub fn list_steps(&self, task_id: &str) -> Result<Vec<Step>, String> {
        self.steps_where("task_id = ?1", params![task_id])
    }

    /// 指定的一批任务的全部步骤（tick 一次取全，省得逐个任务查）。
    pub fn list_steps_of_tasks(&self, task_ids: &[String]) -> Result<Vec<Step>, String> {
        if task_ids.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.connect()?;
        let sql = format!(
            "SELECT {STEP_COLS} FROM steps WHERE task_id IN ({}) ORDER BY task_id, position",
            placeholders(task_ids.len())
        );
        let values: Vec<&dyn rusqlite::ToSql> = task_ids
            .iter()
            .map(|id| id as &dyn rusqlite::ToSql)
            .collect();
        query_all(&conn, &sql, values.as_slice(), row_step)
    }

    /// 还没到终态的步骤：排队中 / 就绪 / 执行中。
    pub fn list_all_nonterminal_steps(&self) -> Result<Vec<Step>, String> {
        self.steps_where("status IN ('queued', 'ready', 'running')", params![])
    }

    /// 执行中的步骤（v0.10.0 需求7：退出保护列出「正在执行的任务」）。
    pub fn list_running_steps(&self) -> Result<Vec<Step>, String> {
        self.steps_where("status = 'running'", params![])
    }

    /// 记下步骤执行者的真实会话号。只在这一列原本不是它时才写：返回有没有写——没写就是
    /// 会话号早记下了（同一个号又报了一次），调用方不必再告诉界面。
    pub fn set_step_session(&self, step_id: &str, session_id: &str) -> Result<bool, String> {
        let conn = self.connect()?;
        let written = conn
            .execute(
                "UPDATE steps SET session_id = ?2 WHERE id = ?1 AND session_id IS NOT ?2",
                params![step_id, session_id],
            )
            .map_err(db_err)?;
        Ok(written > 0)
    }

    /// 这条会话作为主智能体（分派者）的会话打着标时，标的是哪个任务；没打标 → None。
    /// 标记跟会话文件走（编辑重发换了会话号，新旧两个号都指着同一个任务）。
    pub fn task_id_of_lead_mark(&self, session_id: &str) -> Result<Option<String>, String> {
        let conn = self.connect()?;
        let mut stmt = conn
            .prepare("SELECT task_id FROM lead_sessions WHERE session_id = ?1 LIMIT 1")
            .map_err(db_err)?;
        let found = stmt
            .query_row(params![session_id], |row| row.get::<_, String>(0))
            .optional()
            .map_err(db_err)?;
        Ok(found)
    }

    /// 按真实会话号找步骤。
    /// 这条会话现在算谁的（v0.10.3 需求10，确认47）：一个会话可以先后装多个步骤，人在会话页
    /// 发话、侧边任务面板的「本步骤」都算给**序号最大的那一步**（步骤按序号先后跑，序号最大
    /// 就是最新上会话的）；之前取的是排在前面的那一步。是否「停着可以继续」由调用方按状态判。
    pub fn find_step_by_session(&self, session_id: &str) -> Result<Option<Step>, String> {
        Ok(self
            .steps_where("session_id = ?1", params![session_id])?
            .into_iter()
            .next_back())
    }

    /// tick 的一次性落盘：若干步骤整行覆盖 + 刷新最近进展时刻 + 追加时间线 + 写「停下的说明」，
    /// 在同一个事务里完成。返回带序号的事件。
    pub fn apply_step_batch(
        &self,
        steps: &[Step],
        progress: &[(String, i64)],
        events: &[NewEvent],
        stops: &[NewStop],
    ) -> Result<Vec<TaskEvent>, String> {
        let conn = self.connect()?;
        let tx = conn.unchecked_transaction().map_err(db_err)?;
        let mut touched: Vec<String> = Vec::new();
        for step in steps {
            update_step_row(&tx, step, None)?;
            touched.push(step.task_id.clone());
        }
        for (step_id, at) in progress {
            let changed = tx
                .execute(
                    "UPDATE steps SET last_progress_at = ?2 WHERE id = ?1",
                    params![step_id, at],
                )
                .map_err(db_err)?;
            if changed > 0 {
                if let Some(task_id) = task_id_of(&tx, step_id)? {
                    touched.push(task_id);
                }
            }
        }
        let mut written = Vec::with_capacity(events.len());
        for ev in events {
            written.push(insert_event_row(&tx, ev)?);
            touched.push(ev.task_id.clone());
        }
        for stop in stops {
            // 先标掉旧行再插新行（和 add_step_stop 一个次序），上面的步骤覆盖先落：
            // 回到执行中的步骤顺带解决了旧说明，随后插的这一行是新一轮的。
            resolve_open_step_stops(&tx, &stop.step_id, None, stop.at)?;
            insert_stop_row(
                &tx,
                &stop.task_id,
                &stop.step_id,
                stop.kind,
                &stop.text,
                stop.suggestion.as_deref(),
                stop.by,
                stop.at,
                None,
            )?;
            touched.push(stop.task_id.clone());
        }
        let now = steps
            .iter()
            .map(|s| s.updated_at)
            .chain(events.iter().map(|e| e.at))
            .chain(progress.iter().map(|p| p.1))
            .max()
            .unwrap_or(0);
        touched.sort();
        touched.dedup();
        for task_id in &touched {
            refresh_task_status(&tx, task_id, now)?;
        }
        tx.commit().map_err(db_err)?;
        Ok(written)
    }

    /// 方案落地的一次性落盘（新任务与重新分派共用）：删掉被替换 / 移除的、写入
    /// 新的、覆盖要改的旧行（例如标为跳过）、只改编号的行（v0.10.2 需求15 的重排）、
    /// 写任务行（状态由调用方算好）、追加时间线。
    ///
    /// 「比较后再写」（D1）：只有任务**此刻**还在 `from` 列出的状态里才落地——
    /// 状态检查与写入在同一个事务里，不能先改状态再落地。引擎问出来的方案落地时
    /// 任务是「分派中」；对话里交上来的方案落地时任务是「还没有方案」（Pending，
    /// v0.10.1「出方案改成一段」第一段）。等落地的那几分钟里任务被取消 / 删除了，
    /// 就什么都不写，返回 `Ok(None)`——方案作废。
    /// 改写方案不走这里：它的行要按步骤此刻的样子现算，见 [`Store::apply_replan`]（`task_state.rs`）。
    pub fn apply_plan(
        &self,
        task: &Task,
        insert: &[Step],
        delete: &[String],
        update: &[Step],
        events: &[NewEvent],
        reposition: &[(String, u32)],
        revision: Option<&super::plan_revisions::NewPlanRevision>,
        from: &[TaskStatus],
        // 首版方案里的标题（v0.10.3 需求20，确认87）：`Some` 时只在人**没改过名**才写入——
        // 「没改过」按「库里此刻的名字还等于按目标重算的初始标题」判（名字的写点只有建任务、
        // 改名命令和这一笔，改过的名字必然不再等于初始标题；写在同一个事务里，改名的窗口
        // 也就关上了）。`None`（调整方案 / 下一批）不碰名字：后续的方案不再动标题。
        title: Option<&str>,
    ) -> Result<Option<Vec<TaskEvent>>, String> {
        let conn = self.connect()?;
        let tx = immediate(&conn)?;
        if !task_in_state(&tx, &task.id, from)? {
            return Ok(None);
        }
        if let Some(plan_title) = title {
            let initial = super::model::initial_task_title(&task.goal);
            tx.execute(
                "UPDATE tasks SET title = ?2 WHERE id = ?1 AND title = ?3",
                params![task.id, plan_title, initial],
            )
            .map_err(db_err)?;
        }
        let written = write_plan_rows(
            &tx, task, insert, delete, update, events, reposition, revision,
        )?;
        tx.commit().map_err(db_err)?;
        Ok(Some(written))
    }

    // ── 时间线 ──────────────────────────────────────────────────────────

    /// 追加一条时间线。任务不在了、或已经取消（D1：关上的任务不再接新的时间线），
    /// 不写、不留孤儿行，返回 `Ok(None)`。
    pub fn add_event(&self, ev: &NewEvent) -> Result<Option<TaskEvent>, String> {
        let conn = self.connect()?;
        let tx = immediate(&conn)?;
        if !task_in_state(&tx, &ev.task_id, NOT_CANCELLED)? {
            return Ok(None);
        }
        let written = insert_event_row(&tx, ev)?;
        tx.commit().map_err(db_err)?;
        Ok(Some(written))
    }

    /// 指定任务的时间线，旧的在前；`after_seq` 只取它之后的新事件。
    pub fn list_events(
        &self,
        task_id: &str,
        after_seq: Option<i64>,
    ) -> Result<Vec<TaskEvent>, String> {
        let conn = self.connect()?;
        query_all(
            &conn,
            &format!(
                "SELECT {EVENT_COLS} FROM events \
                 WHERE task_id = ?1 AND (?2 IS NULL OR seq > ?2) ORDER BY seq"
            ),
            params![task_id, after_seq],
            row_event,
        )
    }

    /// 一个步骤最近 `limit` 条时间线的文字，旧的在前（处置考卷带「这一步最近的动态」用，
    /// v0.10.2 需求15 批次02）。重启以后也还在（读的是档案库，不是内存）。
    pub fn recent_step_event_texts(
        &self,
        task_id: &str,
        step_id: &str,
        limit: usize,
    ) -> Result<Vec<String>, String> {
        self.recent_event_texts(task_id, Some(step_id), limit)
    }

    /// 最近 `limit` 条时间线的文字，旧的在前（「看一步」用；`step_id` 给了只看那一步的，
    /// 没给看整个任务的）。
    pub fn recent_event_texts(
        &self,
        task_id: &str,
        step_id: Option<&str>,
        limit: usize,
    ) -> Result<Vec<String>, String> {
        let conn = self.connect()?;
        let mut stmt = conn
            .prepare(
                "SELECT text FROM events WHERE task_id = ?1 AND (?2 IS NULL OR step_id = ?2)                  ORDER BY seq DESC LIMIT ?3",
            )
            .map_err(db_err)?;
        let mut texts: Vec<String> = stmt
            .query_map(params![task_id, step_id, (limit as i64).max(0)], |row| {
                row.get(0)
            })
            .map_err(db_err)?
            .collect::<rusqlite::Result<_>>()
            .map_err(db_err)?;
        texts.reverse();
        Ok(texts)
    }

    /// 这一步这些种类的事件里最近一次发生的时刻（「看一步」定「这一轮」从哪算，B2-R1 / B2-R2；
    /// 没有这类事件 → `None`）。
    pub fn latest_step_event_at(
        &self,
        task_id: &str,
        step_id: &str,
        kinds: &[&str],
    ) -> Result<Option<i64>, String> {
        let conn = self.connect()?;
        let placeholders = std::iter::repeat("?")
            .take(kinds.len())
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "SELECT MAX(at) FROM events WHERE task_id = ?1 AND step_id = ?2 AND kind IN ({placeholders})"
        );
        let mut params_vec: Vec<Box<dyn rusqlite::types::ToSql>> =
            vec![Box::new(task_id.to_string()), Box::new(step_id.to_string())];
        for kind in kinds {
            params_vec.push(Box::new(kind.to_string()));
        }
        let at: Option<i64> = conn
            .query_row(
                &sql,
                rusqlite::params_from_iter(params_vec.iter().map(|p| p.as_ref())),
                |row| row.get(0),
            )
            .map_err(db_err)?;
        Ok(at)
    }

    /// 这一步某种事件在给定时刻之后（含）发生过几次（「看一步」算这一轮被重派过几次）。
    pub fn count_step_events_since(
        &self,
        task_id: &str,
        step_id: &str,
        kind: &str,
        since: i64,
    ) -> Result<usize, String> {
        let conn = self.connect()?;
        let n: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM events WHERE task_id = ?1 AND step_id = ?2 AND kind = ?3 AND at >= ?4",
                params![task_id, step_id, kind, since],
                |r| r.get(0),
            )
            .map_err(db_err)?;
        Ok(n.max(0) as usize)
    }

    // ── 主会话上次看过（v0.10.2 需求15 批次02，02 的 14.1；列 `tasks.lead_seen_at` 档案库 v10 已建） ──

    /// 「主会话上次看过」的时刻，并把这一列推到现在：返回**旧值**（还没有过 → `None`）。
    /// 拼考卷 / 现状块前取截点用（「先取这个时间之前定好的那一段，再更新它」）。只往前走。
    pub fn take_lead_seen_at(&self, task_id: &str, now: i64) -> Result<Option<i64>, String> {
        let conn = self.connect()?;
        let tx = immediate(&conn)?;
        let seen = Self::lead_seen_at_in(&tx, task_id)?;
        if seen.is_none_or(|at| at < now) {
            tx.execute(
                "UPDATE tasks SET lead_seen_at = ?2 WHERE id = ?1",
                params![task_id, now],
            )
            .map_err(db_err)?;
        }
        tx.commit().map_err(db_err)?;
        Ok(seen)
    }

    /// 轮次结束时写「主会话此刻看过」（只往前走；任务不在了就算了）。
    pub fn touch_lead_seen(&self, task_id: &str, now: i64) -> Result<(), String> {
        let conn = self.connect()?;
        let tx = immediate(&conn)?;
        let seen = Self::lead_seen_at_in(&tx, task_id)?;
        if seen.is_none_or(|at| at < now) {
            tx.execute(
                "UPDATE tasks SET lead_seen_at = ?2 WHERE id = ?1",
                params![task_id, now],
            )
            .map_err(db_err)?;
        }
        tx.commit().map_err(db_err)?;
        Ok(())
    }

    /// 事务里读这一列（任务不在了 → `None`）。
    fn lead_seen_at_in(conn: &Connection, task_id: &str) -> Result<Option<i64>, String> {
        query_one(
            conn,
            "SELECT lead_seen_at FROM tasks WHERE id = ?1",
            params![task_id],
            |row| row.get::<_, Option<i64>>(0),
        )
        .map(|value| value.flatten())
    }

    // ── 活实例（v0.10.2 需求16 的「一个步骤一个执行者」；表 `live_instances` 档案库 v11 已建） ──

    /// 登记（或心跳）一个活着的机枢实例：启动时写一行，之后每次心跳推时刻；已经在的只推时刻。
    pub fn touch_instance(&self, instance_id: &str, now: i64) -> Result<(), String> {
        let conn = self.connect()?;
        conn.execute(
            "INSERT INTO live_instances (instance_id, started_at, heartbeat_at) VALUES (?1, ?2, ?2) \
             ON CONFLICT(instance_id) DO UPDATE SET heartbeat_at = ?2",
            params![instance_id, now],
        )
        .map_err(db_err)?;
        Ok(())
    }

    /// 心跳过了 `stale_after_ms` 的实例算死，行删掉（崩溃留下的旧记录靠它收敛）。返回删了几个。
    pub fn prune_dead_instances(&self, now: i64, stale_after_ms: i64) -> Result<usize, String> {
        let conn = self.connect()?;
        let cutoff = now.saturating_sub(stale_after_ms);
        let gone = conn
            .execute(
                "DELETE FROM live_instances WHERE heartbeat_at < ?1",
                params![cutoff],
            )
            .map_err(db_err)?;
        Ok(gone)
    }

    /// 退出时删掉自己的那一行（没来得及删也不要紧：心跳过期会被 [`Self::prune_dead_instances`] 清掉）。
    pub fn remove_instance(&self, instance_id: &str) -> Result<(), String> {
        let conn = self.connect()?;
        conn.execute(
            "DELETE FROM live_instances WHERE instance_id = ?1",
            params![instance_id],
        )
        .map_err(db_err)?;
        Ok(())
    }

    /// 此刻登记在册的实例（含自己；过期的先由调用方 prune）。
    pub fn list_instances(&self) -> Result<Vec<String>, String> {
        let conn = self.connect()?;
        query_all(
            &conn,
            "SELECT instance_id FROM live_instances",
            params![],
            |row| row.get(0),
        )
    }

    // ── 工作树（v0.10.2 需求16，任务的 Worktree 模式；列在档案库 v11 已建） ──

    /// 写任务的集成分支：只在还是空的时候写（第一次准备树时兜底用的定向写点，整行覆盖不碰这一列）。
    pub fn set_task_integration_branch_if_empty(
        &self,
        task_id: &str,
        branch: &str,
    ) -> Result<(), String> {
        let conn = self.connect()?;
        conn.execute(
            "UPDATE tasks SET integration_branch = ?2 \
             WHERE id = ?1 AND (integration_branch IS NULL OR integration_branch = '')",
            params![task_id, branch],
        )
        .map_err(db_err)?;
        Ok(())
    }

    /// 步骤的工作树准备好了：定向写路径与基点（分支名与组在方案落地时就写下了）。只在还没写过路径时写，
    /// 免得并发的另一轮把已备好的树换掉。
    pub fn set_step_worktree(
        &self,
        step_id: &str,
        worktree_path: &str,
        base_commit: Option<&str>,
    ) -> Result<bool, String> {
        let conn = self.connect()?;
        let written = conn
            .execute(
                "UPDATE steps SET worktree_path = ?2, base_commit = ?3 WHERE id = ?1 AND worktree_path IS NULL",
                params![step_id, worktree_path, base_commit],
            )
            .map_err(db_err)?;
        Ok(written > 0)
    }

    /// 开了 Worktree 模式、还有步骤挂着工作树、而且已经收场（完成 / 取消）的任务：清理已合并、
    /// 干净的树时用（v0.10.2 需求16，02 第 2.2 节）。
    pub fn settled_tasks_with_step_worktrees(&self) -> Result<Vec<String>, String> {
        let conn = self.connect()?;
        query_all(
            &conn,
            "SELECT DISTINCT t.id FROM tasks t JOIN steps s ON s.task_id = t.id \
             WHERE t.worktree_mode = 1 AND s.worktree_path IS NOT NULL \
               AND t.status IN ('done', 'cancelled')",
            params![],
            |row| row.get(0),
        )
    }

    /// 该请主会话做完成汇报的任务（v0.10.2 需求15 批次08，02 的 25.1；v0.10.3 需求24 改口径）：
    /// 任务已完成（没归档——归档是人收过的，不再打扰）、至少跑过一个步骤（`started_at` 有值；
    /// 防「建了没跑」的空任务——那类是已取消，到不了这里，全跳过的也没跑过）、**这一次完成**
    /// 还没被汇报过——去重按【每一次完成】而不是按任务：任务名下没有「时刻晚于 `finished_at`」
    /// 的 `reported_event_kind` 事件才算候选（`task_completion_reported`；事件写在完成之后，
    /// `e.at >= finished_at` 恒含同毫秒界，同一次完成永不重报；任务经加批重开、再完成时
    /// `finished_at` 是新时刻，旧事件不再挡，第二次完成也汇报——用户 2026-12-24：
    /// 「为何第一批发了，后面的就没发」）、完成时刻不早于 `since`（批次13：`since` 是这次运行
    /// 接管档案的时刻——应用启动以后不自动去问主会话，上一次运行里完成的、没来得及汇报的
    /// 一律不补发；`finished_at` 由任务转完成时写定、非完成态清空，完成的任务都有）。巡检每轮
    /// 查一次；候选一般是空的。
    pub fn completion_report_candidates(
        &self,
        reported_event_kind: &str,
        since: i64,
    ) -> Result<Vec<String>, String> {
        let conn = self.connect()?;
        query_all(
            &conn,
            "SELECT t.id FROM tasks t \
             WHERE t.status = 'done' AND t.archived = 0 \
               AND EXISTS (SELECT 1 FROM steps s WHERE s.task_id = t.id AND s.started_at IS NOT NULL) \
               AND NOT EXISTS (SELECT 1 FROM events e WHERE e.task_id = t.id AND e.kind = ?1 \
                 AND e.at >= t.finished_at) \
               AND t.finished_at >= ?2 \
             ORDER BY t.updated_at, t.id",
            params![reported_event_kind, since],
            |row| row.get(0),
        )
    }

    /// 被应用重启打断、人还没处理的任务（v0.10.2 需求15 批次13）：有步骤停在「已打断」、身上还挂着
    /// 没解决的「重启打断」那行说明。巡检不推进这些任务——应用启动以后不自动执行任何事，等人在
    /// 那一步点了推进 / 重试 / 跳过 / 暂缓（步骤不再「已打断」，或那行说明被解决）才接着派。
    pub fn restart_interrupted_task_ids(&self) -> Result<Vec<String>, String> {
        let conn = self.connect()?;
        query_all(
            &conn,
            "SELECT DISTINCT s.task_id FROM steps s \
             JOIN step_stops st ON st.step_id = s.id AND st.resolved_at IS NULL AND st.kind = 'restart' \
             WHERE s.status = 'interrupted' \
             ORDER BY s.task_id",
            params![],
            |row| row.get(0),
        )
    }

    /// 该请主会话说明「为什么停」的任务与那条停下的说明（v0.10.2 需求15 批次08 第 4 件）：
    /// 任务停在「需要你处理」（没归档）、没有在跑的步骤（任务真的停了，不是别的步骤还在推进）、
    /// 存在没解决的停下的说明，且那行不是用户自己停的（人停的人自己知道，批次02 的规矩：
    /// 人停的不请主会话）、也不是应用重启打断的（批次13：启动以后只标红点，不请主会话）、停下
    /// 的时刻不早于 `since`（批次13：只对这次运行里新停下的发起，上一次运行留下的不补问）；
    /// 同一个停住事件只问一次（时间线里没有对应这一刻的 `reported_event_kind` 事件——按停下
    /// 时刻去重，防批次02 那种循环）。行：(任务号, 停下时刻, 种类, 说明, 建议, 谁停的, 步骤号,
    /// 步骤标题)。
    pub fn stop_report_candidates(
        &self,
        reported_event_kind: &str,
        since: i64,
    ) -> Result<
        Vec<(
            String,
            i64,
            String,
            String,
            Option<String>,
            String,
            u32,
            String,
        )>,
        String,
    > {
        let conn = self.connect()?;
        query_all(
            &conn,
            "SELECT t.id, st.at, st.kind, st.text, st.suggestion, st.by, s.position, s.title \
             FROM tasks t \
             JOIN step_stops st ON st.task_id = t.id AND st.resolved_at IS NULL AND st.by != 'user' \
                                  AND st.kind != 'restart' \
             JOIN steps s ON s.id = st.step_id \
             WHERE t.status = 'attention' AND t.archived = 0 \
               AND st.at >= ?2 \
               AND NOT EXISTS (SELECT 1 FROM steps r WHERE r.task_id = t.id AND r.status = 'running') \
               AND NOT EXISTS (SELECT 1 FROM events e WHERE e.task_id = t.id AND e.kind = ?1 \
                 AND json_extract(e.data, '$.step_at') = st.at) \
             ORDER BY st.at DESC",
            params![reported_event_kind, since],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, u32>(6)?,
                    row.get::<_, String>(7)?,
                ))
            },
        )
    }

    // ── 停下的说明（v0.10.2 需求15 批次02，02 的 17.1；表 `step_stops` 档案库 v10 已建） ──────

    /// 写一行「停下的说明」：这一步停下来等人了，为什么、建议怎么办、是谁停的。同一步骤
    /// 之前没解决的行一并标成已解决（新的说明取代旧的；旧行留在表里，能看「上次为什么停」）。
    /// `resolved_at`：写下来就已经解决的（人跳过那种终态动作）给它一个时刻，不挂在面板上。
    pub fn add_step_stop(
        &self,
        task_id: &str,
        step_id: &str,
        kind: StopKind,
        text: &str,
        suggestion: Option<&str>,
        by: StopBy,
        at: i64,
        resolved_at: Option<i64>,
    ) -> Result<(), String> {
        let conn = self.connect()?;
        let tx = immediate(&conn)?;
        // 先把旧的没解决的行标掉、再插新行：反过来会把刚插的这行也标掉。
        resolve_open_step_stops(&tx, step_id, None, at)?;
        insert_stop_row(
            &tx,
            task_id,
            step_id,
            kind,
            text,
            suggestion,
            by,
            at,
            resolved_at,
        )?;
        tx.commit().map_err(db_err)
    }

    /// 一个步骤当前没解决的那一行（没有 → `None`）。同一步骤同时只有一行没解决
    /// （写新的会解决旧的），这里取最新的一行兜底。
    pub fn open_stop_of(&self, step_id: &str) -> Result<Option<StopNote>, String> {
        let conn = self.connect()?;
        query_one(
            &conn,
            "SELECT kind, text, suggestion, by, at FROM step_stops              WHERE step_id = ?1 AND resolved_at IS NULL ORDER BY id DESC LIMIT 1",
            params![step_id],
            row_stop_note,
        )
    }

    /// 把一个步骤没解决的行标成已解决（步骤回到执行中 / 完成 / 跳过 / 取消，或等答复的请求答完了）。
    /// `kind` 给了就只解决那一类（答复落地时只收「等你答复」那行，不碰这一步别的原因）。
    pub fn resolve_step_stops(
        &self,
        step_id: &str,
        kind: Option<StopKind>,
        at: i64,
    ) -> Result<(), String> {
        let conn = self.connect()?;
        resolve_open_step_stops(&conn, step_id, kind, at)?;
        Ok(())
    }

    /// 一个步骤的全部「停下的说明」（旧的新的、解决没解决），按写入先后。只给测试对账用：
    /// 界面只看当前没解决的那行。
    #[cfg(test)]
    pub fn all_step_stops(&self, step_id: &str) -> Result<Vec<(StopNote, Option<i64>)>, String> {
        let conn = self.connect()?;
        query_all(
            &conn,
            "SELECT kind, text, suggestion, by, at, resolved_at FROM step_stops              WHERE step_id = ?1 ORDER BY id",
            params![step_id],
            |row| {
                let note = row_stop_note(row)?;
                Ok((note, row.get(5)?))
            },
        )
    }

    /// 一个步骤在时间线上有多少条某种事件（自动处置的次数上限靠它数；v0.10.0 公司实测反馈轮第 9 条后半）。
    pub fn count_step_events(
        &self,
        task_id: &str,
        step_id: &str,
        kind: &str,
    ) -> Result<usize, String> {
        let conn = self.connect()?;
        let n: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM events WHERE task_id = ?1 AND step_id = ?2 AND kind = ?3",
                params![task_id, step_id, kind],
                |r| r.get(0),
            )
            .map_err(db_err)?;
        Ok(n.max(0) as usize)
    }

    /// 一个任务在时间线上有多少条某种事件（诊断用：完成汇报日志里报「第几次完成的汇报」，
    /// 需求24——事件不带 step_id，[`Self::count_step_events`] 数不到它们）。
    pub fn count_task_events_of_kind(&self, task_id: &str, kind: &str) -> Result<usize, String> {
        let conn = self.connect()?;
        let n: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM events WHERE task_id = ?1 AND kind = ?2",
                params![task_id, kind],
                |r| r.get(0),
            )
            .map_err(db_err)?;
        Ok(n.max(0) as usize)
    }

    // ── 请求 ────────────────────────────────────────────────────────────

    /// 建请求行（只在这里 INSERT）。
    pub fn insert_request(&self, rec: &RequestRecord) -> Result<(), String> {
        let conn = self.connect()?;
        insert_request_row(&conn, rec)
    }

    /// 整行覆盖一个**已存在**的请求；请求不在了（随任务删除，D1）就什么都不写，
    /// 返回 `Ok(false)`。
    pub fn update_request(&self, rec: &RequestRecord) -> Result<bool, String> {
        let conn = self.connect()?;
        update_request_row(&conn, rec)
    }

    pub fn get_request(&self, id: &str) -> Result<RequestRecord, String> {
        let conn = self.connect()?;
        query_one(
            &conn,
            &format!("SELECT {REQUEST_COLS} FROM requests WHERE id = ?1"),
            params![id],
            row_request,
        )?
        .ok_or_else(|| "没有找到这个请求".to_string())
    }

    /// 还没到终态的请求；给了 `task_id` 就只看这个任务。
    pub fn list_open_requests(&self, task_id: Option<&str>) -> Result<Vec<RequestRecord>, String> {
        self.requests_in(task_id, &format!("IN {OPEN_REQUEST_STATES}"))
    }

    /// 界面要显示的请求：还没到终态的，加上处理失败的（失败的仍可直接答复）。
    /// 生产的读点并进 [`Self::get_task_detail`] 之后只有测试拿它对账。
    #[cfg(test)]
    pub fn list_unsettled_requests(
        &self,
        task_id: Option<&str>,
    ) -> Result<Vec<RequestRecord>, String> {
        self.requests_in(
            task_id,
            &format!("IN {OPEN_REQUEST_STATES} OR state = 'failed'"),
        )
    }

    /// `condition` 接在 `state` 后面（如 `IN (...)`）。
    fn requests_in(
        &self,
        task_id: Option<&str>,
        condition: &str,
    ) -> Result<Vec<RequestRecord>, String> {
        let conn = self.connect()?;
        requests_where(&conn, task_id, condition)
    }

    // 指挥台设置不在档案库里（v0.10.0 一页纸批注第 5 条起）：权威来源是插件配置面，见
    // `settings.rs`。`settings` 表（键 `cc_settings`）不再读写，留给旧库原样留着。

    // ── 分派者对话 ──────────────────────────────────────────────────────

    /// 记一轮分派者对话。任务不在了（在途的那一轮落地前任务被删了，D1）就不记，
    /// 不留孤儿行；返回有没有记。
    pub fn add_dispatcher_turn(
        &self,
        task_id: &str,
        turn: &DispatcherTurn,
    ) -> Result<bool, String> {
        let conn = self.connect()?;
        let written = conn
            .execute(
                "INSERT INTO dispatcher_turns (task_id, at, kind, step_id, prompt, output, ok) \
                 SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE EXISTS \
                 (SELECT 1 FROM tasks WHERE id = ?1)",
                params![
                    task_id,
                    turn.at,
                    turn.kind,
                    turn.step_id,
                    turn.prompt,
                    turn.output,
                    turn.ok,
                ],
            )
            .map_err(db_err)?;
        Ok(written > 0)
    }

    /// 旧的在前。界面上已经不单独读这份记录，只有测试拿它对账。
    #[cfg(test)]
    pub fn list_dispatcher_turns(&self, task_id: &str) -> Result<Vec<DispatcherTurn>, String> {
        let conn = self.connect()?;
        query_all(
            &conn,
            &format!("SELECT {TURN_COLS} FROM dispatcher_turns WHERE task_id = ?1 ORDER BY id"),
            params![task_id],
            row_turn,
        )
    }

    // ── 汇总 ────────────────────────────────────────────────────────────

    /// 每个任务的步骤计数（没有步骤的任务不在表里）。总数、已完成、执行中按全部步骤
    /// 算；带注意标记的只数**最新批次**的（任务批次：前面批次里的失败是历史，不再让任务行
    /// 报「需要你处理」——与 `batches::task_status_of` 同一口径，那边还会看任务状态）。
    pub fn task_counters(&self) -> Result<HashMap<String, TaskSummaryCounters>, String> {
        let conn = self.connect()?;
        let rows: Vec<(String, TaskSummaryCounters)> = query_all(
            &conn,
            "SELECT task_id, COUNT(*), \
                    SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), \
                    SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END), \
                    SUM(CASE WHEN attention != 'none' AND batch_no = \
                        (SELECT MAX(batch_no) FROM steps latest WHERE latest.task_id = steps.task_id) \
                        THEN 1 ELSE 0 END) \
             FROM steps GROUP BY task_id",
            params![],
            |r| Ok((r.get(0)?, row_counters(r)?)),
        )?;
        Ok(rows.into_iter().collect())
    }
}

fn row_counters(row: &Row<'_>) -> rusqlite::Result<TaskSummaryCounters> {
    let count = |i: usize| -> rusqlite::Result<u32> { Ok(row.get::<_, i64>(i)?.max(0) as u32) };
    Ok(TaskSummaryCounters {
        total_steps: count(1)?,
        completed_steps: count(2)?,
        running_steps: count(3)?,
        attention_steps: count(4)?,
    })
}

// ── 行级实现（拿 &Connection，可在外层事务里复用）──────────────────────────

pub(super) fn db_err(e: rusqlite::Error) -> String {
    format!("任务档案库操作失败：{e}")
}

pub(super) fn placeholders(n: usize) -> String {
    vec!["?"; n].join(", ")
}

pub(super) fn bad(field: &str, reason: impl std::fmt::Display) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(
        0,
        rusqlite::types::Type::Text,
        Box::new(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("{field}: {reason}"),
        )),
    )
}

/// 序列化成落库用的 JSON 文本。这些类型都不会序列化失败，万一失败落 `null`
/// 而不是 panic。
pub(super) fn to_json<T: serde::Serialize + ?Sized>(value: &T) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "null".to_string())
}

pub(super) fn from_json<T: serde::de::DeserializeOwned>(text: &str) -> Result<T, String> {
    serde_json::from_str(text).map_err(|e| format!("任务档案库里有一项数据读不出来：{e}"))
}

pub(super) fn query_all<T>(
    conn: &Connection,
    sql: &str,
    params: impl rusqlite::Params,
    map: impl Fn(&Row<'_>) -> rusqlite::Result<T>,
) -> Result<Vec<T>, String> {
    let mut stmt = conn.prepare(sql).map_err(db_err)?;
    let rows = stmt.query_map(params, map).map_err(db_err)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(db_err)?);
    }
    Ok(out)
}

pub(super) fn query_one<T>(
    conn: &Connection,
    sql: &str,
    params: impl rusqlite::Params,
    map: impl Fn(&Row<'_>) -> rusqlite::Result<T>,
) -> Result<Option<T>, String> {
    conn.query_row(sql, params, map).optional().map_err(db_err)
}

fn task_id_of(conn: &Connection, step_id: &str) -> Result<Option<String>, String> {
    conn.query_row(
        "SELECT task_id FROM steps WHERE id = ?1",
        params![step_id],
        |r| r.get(0),
    )
    .optional()
    .map_err(db_err)
}

/// 按步骤重算所属任务的状态（口径见 `batches::task_status_of`）。已取消 / 分派中 /
/// 方案待确认的任务不参与——后两种是引擎在状态源头显式写入的（`Confirming` 只由
/// `start_task` 解除）。人的步骤操作的事务（`step_ops.rs::human_step_row`）也用它。
pub(super) fn refresh_task_status(
    conn: &Connection,
    task_id: &str,
    now: i64,
) -> Result<(), String> {
    let Some(mut task) = query_one(
        conn,
        &format!("SELECT {TASK_COLS} FROM tasks WHERE id = ?1"),
        params![task_id],
        row_task,
    )?
    else {
        return Ok(());
    };
    if matches!(
        task.status,
        TaskStatus::Cancelled | TaskStatus::Dispatching | TaskStatus::Confirming
    ) {
        return Ok(());
    }
    let steps = query_all(
        conn,
        &format!("SELECT {STEP_COLS} FROM steps WHERE task_id = ?1 ORDER BY position, id"),
        params![task_id],
        row_step,
    )?;
    let status = task_status_of(&steps);
    let finished_at = if status == TaskStatus::Done {
        task.finished_at.or(Some(now))
    } else {
        None
    };
    if task.status != status || task.finished_at != finished_at {
        task.status = status;
        task.finished_at = finished_at;
        task.updated_at = now;
        update_task_row(conn, &task)?;
    }
    // 批次的状态按各自的步骤重算（任务批次）：最新批次跟着任务落定，历史批次里被人重新
    // 执行的步骤落定后那一批也跟着变。要在任务行写入之后——那一笔会把最新批次写成任务
    // 此刻的状态，而上一批的步骤在跑时任务是「进行中」、这一批自己的步骤其实都做完了。
    super::batches::sync_batch_statuses(conn, task_id, &steps)?;
    Ok(())
}

pub(super) fn row_task(row: &Row<'_>) -> rusqlite::Result<Task> {
    let scope: String = row.get(4)?;
    let tier: String = row.get(5)?;
    let status: String = row.get(6)?;
    Ok(Task {
        id: row.get(0)?,
        title: row.get(1)?,
        goal: row.get(2)?,
        acceptance: row.get(3)?,
        project_scope: serde_json::from_str(&scope).map_err(|e| bad("project_scope", e))?,
        tier: Tier::parse(&tier).ok_or_else(|| bad("tier", "未知审批档"))?,
        status: TaskStatus::parse(&status).ok_or_else(|| bad("status", "未知任务状态"))?,
        dispatcher_agent_id: row.get(7)?,
        dispatcher_provider: row.get(8)?,
        dispatcher_model: row.get(9)?,
        dispatcher_session_id: row.get(10)?,
        executor_agent_id: row.get(11)?,
        plan_summary: row.get(12)?,
        created_at: row.get(13)?,
        updated_at: row.get(14)?,
        finished_at: row.get(15)?,
        auto_run: row.get(18)?,
        executor_provider: row.get(19)?,
        executor_model: row.get(20)?,
        // v7 之前的库没有这一列（迁移时补上、默认统一）；读出怪值也按统一，不让一个坏值拖垮指挥台。
        executor_mode: ExecutorMode::parse_or_default(&row.get::<_, String>(21)?),
        // 怪值（既不是 0 也不是 1）按「没确认」读：多按住一步最多是等人点一下，放跑一步是没确认就开干。
        plan_confirmed: row.get::<_, i64>(22)? == 1,
        plan_revision: row.get::<_, i64>(23)?.max(0) as u32,
        // v11 起的两列只在 INSERT 里写（建任务时定），怪值按关 / 没记读。
        worktree_mode: row.get::<_, i64>(24)? == 1,
        integration_branch: row.get(25)?,
        // 「上次的调整没有成功」不落库：查询时从时间线算（get_task_detail）。
        last_plan_issue: None,
    })
}

/// 写「方案确认过没有」这一列。只在这里和 [`Store::confirm_plan`] 改它（见 `Task::plan_confirmed`）。
pub(super) fn set_plan_confirmed(
    conn: &Connection,
    task_id: &str,
    confirmed: bool,
) -> Result<(), String> {
    conn.execute(
        "UPDATE tasks SET plan_confirmed = ?2 WHERE id = ?1",
        params![task_id, i64::from(confirmed)],
    )
    .map_err(db_err)?;
    Ok(())
}

/// 方案落地的事务里真正写库的那一段（[`Store::apply_plan`] 和改写方案的 [`Store::apply_replan`] 共用）：
/// 删掉被替换 / 移除的、写入新的、覆盖要改的旧行、只改编号的行（v0.10.2 需求15 的重排——只是编号
/// 变了的行不整行覆盖，别的列不碰）、写任务行、记一版方案修订（v0.10.2 需求15，和 `plan_adopted`
/// 事件在同一个事务里）、追加时间线。返回写下的时间线。
///
/// 「方案确认过没有」跟着落地结果一起写：落地后任务停在「方案待确认」，这个方案就还没人确认——人之前确认过
/// 旧方案不算数；落到别的状态（勾了自动执行直接开跑，或者调整后的方案里没有还没开始的步骤）就不用再确认。
pub(super) fn write_plan_rows(
    conn: &Connection,
    task: &Task,
    insert: &[Step],
    delete: &[String],
    update: &[Step],
    events: &[NewEvent],
    reposition: &[(String, u32)],
    revision: Option<&super::plan_revisions::NewPlanRevision>,
) -> Result<Vec<TaskEvent>, String> {
    for id in delete {
        conn.execute("DELETE FROM steps WHERE id = ?1", params![id])
            .map_err(db_err)?;
    }
    for step in insert {
        insert_step_row(conn, step)?;
    }
    for step in update {
        update_step_row(conn, step, None)?;
    }
    for (id, position) in reposition {
        conn.execute(
            "UPDATE steps SET position = ?2 WHERE id = ?1",
            params![id, i64::from(*position)],
        )
        .map_err(db_err)?;
    }
    update_task_row(conn, task)?;
    set_plan_confirmed(conn, &task.id, task.status != TaskStatus::Confirming)?;
    if let Some(revision) = revision {
        super::plan_revisions::insert_plan_revision(conn, &task.id, revision, task.updated_at)?;
    }
    let mut written = Vec::with_capacity(events.len());
    for ev in events {
        written.push(insert_event_row(conn, ev)?);
    }
    Ok(written)
}

pub(super) fn insert_step_row(conn: &Connection, step: &Step) -> Result<(), String> {
    // `batch_no` 只在 INSERT 里写（步骤属于哪个批次一经写入不再变），所以 UPDATE 的 SQL
    // 不含它，绑定值也比 UPDATE 多一个（再加 v10 起的服务商 / 模型、v11 起的工作树五列、
    // v14 起的「沿用谁」）。
    let sql = format!(
        "INSERT INTO steps ({STEP_COLS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, \
         ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, \
         ?28, ?29, ?30, ?31, ?32, ?33, ?34)"
    );
    let mut owned = step_params(step);
    // `batch_no` 在 `STEP_COLS` 里排在 model 之后（第 27 列），INSERT 的绑定值要补在同一个位置，
    // 不能排在末尾——那样这一列会拿到工作树路径的值（NULL），NOT NULL 约束当场炸。
    owned.insert(26, Box::new(i64::from(step.batch_no)));
    conn.execute(&sql, rusqlite::params_from_iter(bindings(&owned)))
        .map_err(db_err)?;
    Ok(())
}

/// `expect_lease` 为 `Some` 时只有租约仍相符才写（`None` 要求租约为空）。
///
/// 步骤回到执行中 / 完成 / 跳过 / 取消时，顺手把它没解决的「停下的说明」标成已解决
/// （v0.10.2 需求15 批次02，02 的 17.1）：所有让步骤动起来的路都过这里，解决跟着落。
pub(super) fn update_step_row(
    conn: &Connection,
    step: &Step,
    expect_lease: Option<&str>,
) -> Result<bool, String> {
    let owned = step_params(step);
    let applied = match expect_lease {
        None => conn
            .execute(
                UPDATE_STEP_SQL,
                rusqlite::params_from_iter(bindings(&owned)),
            )
            .map_err(db_err)?,
        Some(lease) => {
            // `?1` 是 id，SET 用到 ?2..?33（session_from / role_tag 两列加了之后同步过），
            // 租约比对在它们后面（?34）。（走查 B10：注释原来说 ?32 / ?33，两列加进去时没跟上。）
            let sql = format!("{UPDATE_STEP_SQL} AND lease_token IS ?34");
            let values: Vec<&dyn rusqlite::ToSql> = bindings(&owned)
                .chain(std::iter::once(&lease as &dyn rusqlite::ToSql))
                .collect();
            conn.execute(&sql, values.as_slice()).map_err(db_err)?
        }
    };
    if applied > 0
        && matches!(
            step.status,
            StepStatus::Running
                | StepStatus::Completed
                | StepStatus::Skipped
                | StepStatus::Cancelled
        )
    {
        resolve_open_step_stops(conn, &step.id, None, step.updated_at)?;
    }
    Ok(applied > 0)
}

/// 装箱的绑定值按引用交给 rusqlite。
fn bindings(owned: &[Box<dyn rusqlite::ToSql>]) -> impl Iterator<Item = &dyn rusqlite::ToSql> {
    owned.iter().map(|v| v.as_ref())
}

/// 步骤整行的绑定值，顺序与 [`STEP_COLS`] / [`UPDATE_STEP_SQL`] 一致（不含 `batch_no`：
/// 它只在 INSERT 里写，见 [`insert_step_row`]）。
fn step_params(step: &Step) -> Vec<Box<dyn rusqlite::ToSql>> {
    vec![
        Box::new(step.id.clone()),
        Box::new(step.task_id.clone()),
        Box::new(i64::from(step.position)),
        Box::new(step.title.clone()),
        Box::new(step.instruction.clone()),
        Box::new(step.project_path.clone()),
        Box::new(to_json(&step.depends_on)),
        Box::new(step.agent_id.clone()),
        Box::new(step.status.as_str()),
        Box::new(i64::from(step.attempt)),
        Box::new(i64::from(step.rework_rounds)),
        Box::new(step.session_id.clone()),
        Box::new(step.result_summary.clone()),
        Box::new(step.error.clone()),
        Box::new(step.attention.as_str()),
        Box::new(step.suspected_stuck),
        Box::new(step.stuck_since),
        Box::new(step.lease_token.clone()),
        Box::new(step.lease_at),
        Box::new(step.last_progress_at),
        Box::new(step.started_at),
        Box::new(step.finished_at),
        Box::new(step.created_at),
        Box::new(step.updated_at),
        Box::new(step.provider.clone()),
        Box::new(step.model.clone()),
        Box::new(step.worktree_path.clone()),
        Box::new(step.worktree_branch.clone()),
        Box::new(step.base_commit.clone()),
        Box::new(step.worktree_group.clone()),
        Box::new(step.lease_owner.clone()),
        Box::new(step.session_from.clone()),
        // v15 起的「担的角色」；空 = 没写。
        Box::new(step.role_tag.clone()),
    ]
}

pub(super) fn row_step(row: &Row<'_>) -> rusqlite::Result<Step> {
    let depends_on: String = row.get(6)?;
    let status: String = row.get(8)?;
    let attention: String = row.get(14)?;
    let position: i64 = row.get(2)?;
    let attempt: i64 = row.get(9)?;
    let rework_rounds: i64 = row.get(10)?;
    let suspected_stuck: i64 = row.get(15)?;
    Ok(Step {
        id: row.get(0)?,
        task_id: row.get(1)?,
        position: position.max(0) as u32,
        title: row.get(3)?,
        instruction: row.get(4)?,
        project_path: row.get(5)?,
        depends_on: serde_json::from_str(&depends_on).map_err(|e| bad("depends_on", e))?,
        agent_id: row.get(7)?,
        status: StepStatus::parse(&status).ok_or_else(|| bad("status", "未知步骤状态"))?,
        attempt: attempt.max(0) as u32,
        rework_rounds: rework_rounds.max(0) as u32,
        session_id: row.get(11)?,
        result_summary: row.get(12)?,
        error: row.get(13)?,
        attention: Attention::parse(&attention).ok_or_else(|| bad("attention", "未知注意类型"))?,
        suspected_stuck: suspected_stuck != 0,
        stuck_since: row.get(16)?,
        lease_token: row.get(17)?,
        lease_at: row.get(18)?,
        last_progress_at: row.get(19)?,
        started_at: row.get(20)?,
        finished_at: row.get(21)?,
        created_at: row.get(22)?,
        updated_at: row.get(23)?,
        // 最近进展只活在内存里，档案里没有这一列。
        recent_progress: Vec::new(),
        // 这一步实际用的模型是查询时算出来的，档案里没有这一列。
        executor_model: None,
        provider: row.get(24)?,
        model: row.get(25)?,
        batch_no: row.get::<_, i64>(26)?.max(1) as u32,
        // 「停下的说明」查询时另读 step_stops 补上，不在步骤行里。
        stop_note: None,
        // v11 起的工作树五列：路径与基点在准备树时写；分支名与组在方案落地时写。
        worktree_path: row.get(27)?,
        worktree_branch: row.get(28)?,
        base_commit: row.get(29)?,
        worktree_group: row.get(30)?,
        lease_owner: row.get(31)?,
        // v14 起的「沿用谁」：被沿用那一步的步骤 id；空 = 自己的新会话。
        session_from: row.get(32)?,
        // v15 起的「担的角色」：主智能体在方案里写 role 带进来的；空 = 没写。
        role_tag: row.get(33)?,
    })
}

pub(super) fn insert_event_row(conn: &Connection, ev: &NewEvent) -> Result<TaskEvent, String> {
    conn.execute(
        "INSERT INTO events (task_id, step_id, at, kind, text, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            ev.task_id,
            ev.step_id,
            ev.at,
            ev.kind,
            ev.text,
            ev.data.as_ref().map(|d| to_json(d)),
        ],
    )
    .map_err(db_err)?;
    let seq = conn.last_insert_rowid();
    Ok(TaskEvent {
        seq,
        task_id: ev.task_id.clone(),
        step_id: ev.step_id.clone(),
        at: ev.at,
        kind: ev.kind.clone(),
        text: ev.text.clone(),
        data: ev.data.clone(),
    })
}

/// 事务里写一行「停下的说明」。
#[allow(clippy::too_many_arguments)]
pub(super) fn insert_stop_row(
    conn: &Connection,
    task_id: &str,
    step_id: &str,
    kind: StopKind,
    text: &str,
    suggestion: Option<&str>,
    by: StopBy,
    at: i64,
    resolved_at: Option<i64>,
) -> Result<(), String> {
    conn.execute(
        "INSERT INTO step_stops (task_id, step_id, at, kind, text, suggestion, by, resolved_at)          SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8 WHERE EXISTS (SELECT 1 FROM steps WHERE id = ?2)",
        params![task_id, step_id, at, kind.as_str(), text, suggestion, by.as_str(), resolved_at],
    )
    .map_err(db_err)?;
    Ok(())
}

/// 事务里把一个步骤没解决的「停下的说明」标成已解决。`kind` 给了就只解决那一类。
pub(super) fn resolve_open_step_stops(
    conn: &Connection,
    step_id: &str,
    kind: Option<StopKind>,
    at: i64,
) -> Result<(), String> {
    let changed = match kind {
        None => conn
            .execute(
                "UPDATE step_stops SET resolved_at = ?2 WHERE step_id = ?1 AND resolved_at IS NULL",
                params![step_id, at],
            )
            .map_err(db_err)?,
        Some(kind) => conn
            .execute(
                "UPDATE step_stops SET resolved_at = ?3 WHERE step_id = ?1 AND resolved_at IS NULL AND kind = ?2",
                params![step_id, kind.as_str(), at],
            )
            .map_err(db_err)?,
    };
    let _ = changed;
    Ok(())
}

fn row_stop_note(row: &Row<'_>) -> rusqlite::Result<StopNote> {
    let kind: String = row.get(0)?;
    let by: String = row.get(3)?;
    Ok(StopNote {
        kind: StopKind::parse(&kind).ok_or_else(|| bad("kind", "未知停下的说明类别"))?,
        text: row.get(1)?,
        suggestion: row.get(2)?,
        by: StopBy::parse(&by).ok_or_else(|| bad("by", "未知停下的说明来路"))?,
        at: row.get(4)?,
    })
}

fn row_event(row: &Row<'_>) -> rusqlite::Result<TaskEvent> {
    let data: Option<String> = row.get(6)?;
    Ok(TaskEvent {
        seq: row.get(0)?,
        task_id: row.get(1)?,
        step_id: row.get(2)?,
        at: row.get(3)?,
        kind: row.get(4)?,
        text: row.get(5)?,
        data: data
            .map(|d| serde_json::from_str(&d))
            .transpose()
            .map_err(|e| bad("data", e))?,
    })
}

/// 建请求行（只在这里 INSERT）。
fn insert_request_row(conn: &Connection, rec: &RequestRecord) -> Result<(), String> {
    conn.execute(
        "INSERT INTO requests (id, task_id, step_id, session_key, kind, request_key, payload, \
         state, tier, dispatcher_summary, dispatcher_suggestion, final_answer, created_at, \
         resolved_at, risk, escalated_reason, dispatcher_reason) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)",
        params![
            rec.id,
            rec.task_id,
            rec.step_id,
            rec.session_key,
            rec.kind,
            rec.request_key,
            to_json(&rec.payload),
            rec.state,
            rec.tier.as_str(),
            rec.dispatcher_summary,
            rec.dispatcher_suggestion,
            rec.final_answer,
            rec.created_at,
            rec.resolved_at,
            rec.risk,
            rec.escalated_reason,
            rec.dispatcher_reason,
        ],
    )
    .map_err(db_err)?;
    Ok(())
}

/// 整行覆盖一个已存在的请求。没有 upsert：删掉的请求不会被迟到的裁决 / 复核写
/// 回来（D1）。返回有没有写到。
pub(super) fn update_request_row(conn: &Connection, rec: &RequestRecord) -> Result<bool, String> {
    let written = conn
        .execute(
            "UPDATE requests SET task_id = ?2, step_id = ?3, session_key = ?4, kind = ?5, \
             request_key = ?6, payload = ?7, state = ?8, tier = ?9, \
             dispatcher_summary = ?10, dispatcher_suggestion = ?11, final_answer = ?12, \
             created_at = ?13, resolved_at = ?14, risk = ?15, escalated_reason = ?16, \
             dispatcher_reason = ?17 WHERE id = ?1",
            params![
                rec.id,
                rec.task_id,
                rec.step_id,
                rec.session_key,
                rec.kind,
                rec.request_key,
                to_json(&rec.payload),
                rec.state,
                rec.tier.as_str(),
                rec.dispatcher_summary,
                rec.dispatcher_suggestion,
                rec.final_answer,
                rec.created_at,
                rec.resolved_at,
                rec.risk,
                rec.escalated_reason,
                rec.dispatcher_reason,
            ],
        )
        .map_err(db_err)?;
    Ok(written > 0)
}

pub(super) fn row_request(row: &Row<'_>) -> rusqlite::Result<RequestRecord> {
    let payload: String = row.get(6)?;
    let tier: String = row.get(8)?;
    Ok(RequestRecord {
        id: row.get(0)?,
        task_id: row.get(1)?,
        step_id: row.get(2)?,
        session_key: row.get(3)?,
        kind: row.get(4)?,
        request_key: row.get(5)?,
        payload: serde_json::from_str(&payload).map_err(|e| bad("payload", e))?,
        state: row.get(7)?,
        tier: Tier::parse(&tier).ok_or_else(|| bad("tier", "未知审批档"))?,
        dispatcher_summary: row.get(9)?,
        dispatcher_suggestion: row.get(10)?,
        final_answer: row.get(11)?,
        created_at: row.get(12)?,
        resolved_at: row.get(13)?,
        risk: row.get(14)?,
        escalated_reason: row.get(15)?,
        dispatcher_reason: row.get(16)?,
    })
}

#[cfg(test)]
fn row_turn(row: &Row<'_>) -> rusqlite::Result<DispatcherTurn> {
    let ok: i64 = row.get(5)?;
    Ok(DispatcherTurn {
        at: row.get(0)?,
        kind: row.get(1)?,
        step_id: row.get(2)?,
        prompt: row.get(3)?,
        output: row.get(4)?,
        ok: ok != 0,
    })
}
