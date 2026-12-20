//! 方案修订记录（v0.10.2 需求15，02 第 7 条）：每改一次方案记一行——谁、什么时候、为什么、
//! 一句话摘要、当时的完整方案；点「开始执行」那一刻把任务上的设置整份存进当前一版。
//!
//! 表在档案库 v10（`schema.rs` 的 [`MIGRATE_V9_TO_V10`]）；写入点三处（初次出方案、主智能体调整、
//! 安排下一批），和 `plan_adopted` 事件在同一个事务里（`store::write_plan_rows`）。时间线照旧写，
//! 这张表是它的结构化正本。执行者、模型的改动不单独算一版（02 第 7 条第 4 点）：记在时间线里，
//! 并带进下一版的快照。

use serde::{Deserialize, Serialize};

use super::model::{ExecutorMode, Step, Task, Tier};

/// 修订的来路（02 第 2 节）。跨端取值（contract.md）：initial / lead_replan / batch / append /
/// insert / edit / move / remove / upgrade；人直接调整的几种（v0.10.2 需求15 第三步）在 `step_edits.rs`。
pub(crate) const SOURCE_INITIAL: &str = "initial";
pub(crate) const SOURCE_LEAD_REPLAN: &str = "lead_replan";
pub(crate) const SOURCE_BATCH: &str = "batch";
/// 谁改的：主智能体（这三种来路都是它出的方案）。
pub(crate) const ACTOR_LEAD: &str = "lead";
/// 谁改的：人在界面上直接调整的（`step_edits.rs`）。
pub(crate) const ACTOR_USER: &str = "user";

/// 方案修订记录里存的一步快照（`plan_json` 的 `steps[]`）：当时这一步在方案里的样子。
/// `command_center_plan_revision_plan` 把它原样返回给界面；字段名 snake_case（评审修复 D25：跨端
/// 字段一律 snake_case）。存量行是 camelCase 时代写库的（v9→v10 迁移回填与 v0.10.2 前半版的运行时
/// 行都按 camelCase 键写），多词字段带旧键名 alias，读旧写新。
/// 存量回填的旧版本里 `id` 是方案 id（事件记录里只有它）、`provider` / `model` 为空（那时还没有这两列）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlanSnapshotStep {
    pub id: String,
    /// 当时在方案里的次号。
    pub position: u32,
    pub title: String,
    pub instruction: String,
    pub project: String,
    #[serde(default, alias = "dependsOn")]
    pub depends_on: Vec<String>,
    #[serde(default, alias = "agentId", skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

impl From<&Step> for PlanSnapshotStep {
    fn from(step: &Step) -> PlanSnapshotStep {
        PlanSnapshotStep {
            id: step.id.clone(),
            position: step.position,
            title: step.title.clone(),
            instruction: step.instruction.clone(),
            project: step.project_path.clone(),
            depends_on: step.depends_on.clone(),
            agent_id: step.agent_id.clone(),
            provider: step.provider.clone(),
            model: step.model.clone(),
        }
    }
}

/// 方案修订记录的摘要一行（`command_center_plan_revisions` 返回，旧前新后）；字段名
/// snake_case（评审修复 D25）。仅命令返回，不从 JSON 反序列化存量，不需要旧键 alias。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlanRevisionSummary {
    pub revision: u32,
    pub created_at: i64,
    pub source: String,
    pub actor: String,
    /// 你或主会话说的调整要求；没有就是 null。
    pub reason: Option<String>,
    /// 一句话：「新增 1 步」「改了步骤 6 的内容」。
    pub summary: String,
}

/// 要记的一版方案（写入点拼好，随方案落地在**同一个事务**里写，`store::write_plan_rows`）。
/// 版本号和任务上的「当前修订号」由档案库定（`insert_plan_revision`）。
#[derive(Debug, Clone)]
pub(crate) struct NewPlanRevision {
    pub source: &'static str,
    pub actor: &'static str,
    pub reason: Option<String>,
    pub summary: String,
    /// 当时完整的方案：`{"steps": [PlanSnapshotStep…]}`（`plan_snapshot_json`）。
    pub plan_json: String,
    /// 只在点「开始执行」时写（`start_settings_json`）；方案落地时是 `None`。
    pub settings_json: Option<String>,
}

/// 一份步骤行的快照 JSON（`NewPlanRevision::plan_json`）：当时的完整方案，编号是重排后的。
pub(crate) fn plan_snapshot_json(steps: &[Step]) -> String {
    let snapshot: Vec<PlanSnapshotStep> = steps.iter().map(PlanSnapshotStep::from).collect();
    serde_json::to_string(&serde_json::json!({ "steps": snapshot }))
        .unwrap_or_else(|_| "{\"steps\":[]}".to_string())
}

/// 「执行设置」面板读的那一份（v0.10.2 需求15，02 第 9 条；contract.md 的「补充」）。
/// `started` 是点「开始执行」那一刻存进当前一版修订 `settings_json` 的快照、`current` 是任务行
/// 上的现值。字段名 snake_case（评审修复 D25：跨端字段一律 snake_case）；存量快照是 camelCase
/// 时代写库的（v0.10.2 前半版），多词字段带旧 camelCase 键名 alias，读旧写新。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExecutionSettings {
    #[serde(alias = "executorMode")]
    pub executor_mode: ExecutorMode,
    #[serde(default, alias = "executorAgentId")]
    pub executor_agent_id: Option<String>,
    #[serde(default, alias = "executorProvider")]
    pub executor_provider: Option<String>,
    #[serde(default, alias = "executorModel")]
    pub executor_model: Option<String>,
    #[serde(default, alias = "autoRun")]
    pub auto_run: bool,
    #[serde(default, alias = "projectScope")]
    pub project_scope: Vec<String>,
    pub tier: Tier,
    #[serde(default, alias = "dispatcherAgentId")]
    pub dispatcher_agent_id: Option<String>,
    #[serde(default, alias = "dispatcherProvider")]
    pub dispatcher_provider: Option<String>,
    #[serde(default, alias = "dispatcherModel")]
    pub dispatcher_model: Option<String>,
}

/// 必填的智能体号：空白按 `None` 上线（contract 里 `dispatcherAgentId: string | null`）。
fn clean_or_none(value: &str) -> Option<String> {
    let cleaned = value.trim();
    (!cleaned.is_empty()).then(|| cleaned.to_string())
}

impl ExecutionSettings {
    /// 任务行上的现值。
    pub fn of_task(task: &Task) -> ExecutionSettings {
        ExecutionSettings {
            executor_mode: task.executor_mode,
            executor_agent_id: task.executor_agent_id.clone(),
            executor_provider: task.executor_provider.clone(),
            executor_model: task.executor_model.clone(),
            auto_run: task.auto_run,
            project_scope: task.project_scope.clone(),
            tier: task.tier,
            dispatcher_agent_id: clean_or_none(&task.dispatcher_agent_id),
            dispatcher_provider: task.dispatcher_provider.clone(),
            dispatcher_model: task.dispatcher_model.clone(),
        }
    }

    /// 读存进修订里的那一份：新旧两种键名都认；读不出（形状对不上）→ `None`，回落到行上现值。
    pub fn parse_stored(json: &str) -> Option<ExecutionSettings> {
        serde_json::from_str(json).ok()
    }
}

/// `command_center_execution_settings` 的返回（contract.md 的「补充」；字段名 snake_case，
/// 评审修复 D25）。
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ExecutionSettingsView {
    /// 点「开始执行」那一刻的快照；升级前就开始的任务、或还没点过 → `null`。
    pub started: Option<ExecutionSettings>,
    /// 任务行上的现值。
    pub current: ExecutionSettings,
}

/// 点「开始执行」那一刻任务上的设置整份（02 第 9 条第 3 点）：执行者方式、默认执行者与模型、
/// 自动执行、项目范围、分派者与模型、审批档（开启时的）。键名照 contract.md 的
/// [`ExecutionSettings`]（snake_case）；只读的「执行设置」面板读这一份，升级前就开始的任务没有
/// 这一份，回落到任务行上的现值。
pub(crate) fn start_settings_json(task: &Task) -> String {
    serde_json::to_string(&ExecutionSettings::of_task(task)).unwrap_or_else(|_| "{}".to_string())
}

/// 方案落地的事务里记一版（`store::write_plan_rows` 调用）：版本号取这个任务现有最新一版 + 1
/// （存量回填过的从回填那一版接着数），任务行上的「当前修订号」指过去。返回这一版的版本号。
pub(crate) fn insert_plan_revision(
    conn: &rusqlite::Connection,
    task_id: &str,
    record: &NewPlanRevision,
    now: i64,
) -> Result<u32, String> {
    let next: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(revision), 0) + 1 FROM plan_revisions WHERE task_id = ?1",
            rusqlite::params![task_id],
            |r| r.get(0),
        )
        .map_err(super::store::db_err)?;
    conn.execute(
        "INSERT INTO plan_revisions \
         (task_id, revision, created_at, source, actor, reason, summary, plan_json, settings_json) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        rusqlite::params![
            task_id,
            next,
            now,
            record.source,
            record.actor,
            record.reason,
            record.summary,
            record.plan_json,
            record.settings_json,
        ],
    )
    .map_err(super::store::db_err)?;
    conn.execute(
        "UPDATE tasks SET plan_revision = ?2 WHERE id = ?1",
        rusqlite::params![task_id, next],
    )
    .map_err(super::store::db_err)?;
    Ok(next.max(1) as u32)
}

/// `plan_json` 的整体形状：`{"steps": […]}`。
#[derive(serde::Deserialize)]
struct SnapshotDoc {
    #[serde(default)]
    steps: Vec<PlanSnapshotStep>,
}

impl super::store::Store {
    /// 一个任务的历次方案修订（摘要），旧前新后。
    pub fn list_plan_revisions(&self, task_id: &str) -> Result<Vec<PlanRevisionSummary>, String> {
        let conn = self.connect()?;
        super::store::query_all(
            &conn,
            "SELECT revision, created_at, source, actor, reason, summary FROM plan_revisions \
             WHERE task_id = ?1 ORDER BY revision",
            rusqlite::params![task_id],
            |row| {
                Ok(PlanRevisionSummary {
                    revision: row.get::<_, i64>(0)?.max(0) as u32,
                    created_at: row.get(1)?,
                    source: row.get(2)?,
                    actor: row.get(3)?,
                    reason: row.get(4)?,
                    summary: row.get(5)?,
                })
            },
        )
    }

    /// 点「开始执行」那一刻存进**当前这一版**修订的那份设置（`settings_json`）；没点过
    /// （升级前就开始的任务、或方案还没确认）→ `None`。读的时候新旧键名都认
    /// （[`ExecutionSettings::parse_stored`]）。
    pub fn started_execution_settings(
        &self,
        task_id: &str,
    ) -> Result<Option<ExecutionSettings>, String> {
        let conn = self.connect()?;
        // 外层 `Option` 是「这一版在不在」，里层是「settings_json 写没写」（方案落地不写）。
        let stored: Option<Option<String>> = super::store::query_one(
            &conn,
            "SELECT r.settings_json FROM plan_revisions r              WHERE r.task_id = ?1              AND r.revision = (SELECT t.plan_revision FROM tasks t WHERE t.id = ?1)",
            rusqlite::params![task_id],
            |row| row.get(0),
        )?;
        Ok(stored
            .flatten()
            .as_deref()
            .and_then(ExecutionSettings::parse_stored))
    }

    /// 某一版的完整方案；这个任务没有这一版 → `None`。
    pub fn plan_revision_plan(
        &self,
        task_id: &str,
        revision: u32,
    ) -> Result<Option<Vec<PlanSnapshotStep>>, String> {
        let conn = self.connect()?;
        let found: Option<String> = super::store::query_one(
            &conn,
            "SELECT plan_json FROM plan_revisions WHERE task_id = ?1 AND revision = ?2",
            rusqlite::params![task_id, i64::from(revision)],
            |row| row.get(0),
        )?;
        found
            .map(|json| {
                serde_json::from_str::<SnapshotDoc>(&json)
                    .map(|doc| doc.steps)
                    .map_err(|e| format!("方案修订记录里有一版方案读不出来：{e}"))
            })
            .transpose()
    }
}
