//! 方案修订记录（v0.10.2 需求15，02 第 7 条）：每改一次方案记一行——谁、什么时候、为什么、
//! 一句话摘要、当时的完整方案；点「开始执行」那一刻把任务上的设置整份存进当前一版。
//!
//! 表在档案库 v10（`schema.rs` 的 [`MIGRATE_V9_TO_V10`]）；写入点三处（初次出方案、主智能体调整、
//! 安排下一批），和 `plan_adopted` 事件在同一个事务里（`store::write_plan_rows`）。时间线照旧写，
//! 这张表是它的结构化正本。执行者、模型的改动不单独算一版（02 第 7 条第 4 点）：记在时间线里，
//! 并带进下一版的快照。

use serde::{Deserialize, Serialize};

use super::model::Step;

/// 修订的来路（02 第 2 节）。跨端取值（contract.md）：initial / lead_replan / batch / append /
/// insert / edit / move / remove / upgrade；这一步先落前三种，人直接调整的几种在第三步接上。
pub(crate) const SOURCE_INITIAL: &str = "initial";
pub(crate) const SOURCE_LEAD_REPLAN: &str = "lead_replan";
pub(crate) const SOURCE_BATCH: &str = "batch";
/// 谁改的：主智能体（这三种来路都是它出的方案）。
pub(crate) const ACTOR_LEAD: &str = "lead";

/// 方案修订记录里存的一步快照（`plan_json` 的 `steps[]`）：当时这一步在方案里的样子。
/// `command_center_plan_revision_plan` 把它原样返回给界面（camelCase，前后端约定见 contract.md）。
/// 存量回填的旧版本里 `id` 是方案 id（事件记录里只有它）、`provider` / `model` 为空（那时还没有这两列）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanSnapshotStep {
    pub id: String,
    /// 当时在方案里的次号。
    pub position: u32,
    pub title: String,
    pub instruction: String,
    pub project: String,
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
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

/// 方案修订记录的摘要一行（`command_center_plan_revisions` 返回，旧前新后；camelCase）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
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
