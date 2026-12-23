//! 执行者方式（v0.10.1 需求4「按步骤指定执行智能体」）：一个任务的步骤由谁执行。
//!
//! 建任务时二选一，建好后不能切换（决策清单 E25：要换方式就新建任务）：
//! - **统一执行者**（默认）：所有步骤用任务的默认执行智能体，和引入分步指定之前完全一样；
//! - **分步指定执行者**：每一步可以不同。这类任务的方案一律先过确认门（[`runs_automatically`]），
//!   由人在确认时逐步选定；还没开始的步骤可以换执行者（[`can_switch_executor`]）。
//!
//! 这里只有类型和纯函数（不碰运行态、不做 IO）；换执行者这件事本身在 `step_agent.rs`。
//! 数据早就留了口子：每一步有自己的执行者字段（`Step.agent_id`，空 = 用任务默认），引擎取
//! 「步骤指定的优先，其次任务默认」（`engine::executor_agent`）。本文件只回答「这一步算不算
//! 换了执行者」这类规则问题。

use serde::{Deserialize, Serialize};

use super::model::{ModelRef, Step, Task};

/// 执行者方式。落库与跨端传输用 snake_case（`unified` / `per_step`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExecutorMode {
    /// 统一执行者：所有步骤用任务的默认执行智能体。
    #[default]
    Unified,
    /// 分步指定执行者：每一步可以不同。
    PerStep,
}

impl ExecutorMode {
    /// 落库与跨端传输用的名字。
    pub fn as_str(&self) -> &'static str {
        match self {
            ExecutorMode::Unified => "unified",
            ExecutorMode::PerStep => "per_step",
        }
    }

    /// 从落库名解析；不认识返回 `None`。
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "unified" => Some(ExecutorMode::Unified),
            "per_step" => Some(ExecutorMode::PerStep),
            _ => None,
        }
    }

    /// 认不出的、空的、没给的，一律按统一执行者：引入之前的任务都是，档案库里读出怪值也不该
    /// 让整个指挥台打不开。
    pub fn parse_or_default(s: &str) -> Self {
        Self::parse(s.trim()).unwrap_or_default()
    }

    /// 界面上显示的中文名。
    pub fn label(&self) -> &'static str {
        match self {
            ExecutorMode::Unified => "统一执行者",
            ExecutorMode::PerStep => "分步指定执行者",
        }
    }
}

/// 去掉首尾空白；空白串当作没有。
fn clean(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|v| !v.is_empty())
}

/// 这一步是不是换了执行者：步骤自己记了执行者，而且和任务的默认执行者不是同一个。
/// 步骤没记（= 用默认）、或记的正是默认那一个，都不算换。
pub fn switched_executor(step: &Step, task: &Task) -> bool {
    switched(step.agent_id.as_deref(), task)
}

/// [`switched_executor`] 的本体：`step_agent` 是步骤自己记的执行者（空 = 用默认）。
fn switched(step_agent: Option<&str>, task: &Task) -> bool {
    match clean(step_agent) {
        Some(agent) => Some(agent) != clean(task.executor_agent_id.as_deref()),
        None => false,
    }
}

/// 这一步发起回合时该下发的模型（决策清单 E28）：换了执行者的步骤不带任务上定格的模型，
/// 用它自己的——任务定格的「服务商 + 模型」是建任务时给默认执行者选的，对另一个执行智能体
/// 不适用。没换的步骤照旧带任务定格的；旧任务没定格就是空（跟随全局激活模型）。
/// `step_agent` 是步骤自己记的执行者（空 = 用默认）。
pub fn task_model_applies(step_agent: Option<&str>, task: &Task) -> Option<ModelRef> {
    if switched(step_agent, task) {
        None
    } else {
        task.executor_model_ref()
    }
}

/// 这一步发起回合时该下发的模型（v0.10.2 需求15 第 8 条）：**步骤自己记的优先**
/// （人在追加 / 编辑 / 换执行者时选的，`Step::own_model_ref`），没记的照旧走
/// [`task_model_applies`]（换了执行者的用它自己的激活模型，没换的带任务定格的）。
pub fn launch_model(step: &Step, task: &Task) -> Option<ModelRef> {
    step.own_model_ref()
        .or_else(|| task_model_applies(step.agent_id.as_deref(), task))
}

/// 这一步现在能不能换执行者（决策清单 E26）：只有还没开始的能换；进行中、已完成的只显示。
/// 「还没开始」= 排队中 / 就绪 / 已暂缓（v0.10.2 需求15，contract.md 第 3 节：已暂缓的照旧能
/// 编辑，执行者与模型并进「编辑」）。已打断 / 失败 / 受阻的步骤虽然能重试，但已经跑过一轮，
/// 那一轮的会话是原来的执行者的，不在这里换。
pub fn can_switch_executor(step: &Step) -> bool {
    matches!(
        step.status,
        super::model::StepStatus::Queued
            | super::model::StepStatus::Ready
            | super::model::StepStatus::Paused
    )
}

/// 这个任务出了方案会不会直接开始执行（v0.10.3 需求1：确认门只看「直接开始执行」和审批档）——
/// 就看任务上那个开关（建任务时勾的，默认值还是设置里那一项，确认29）。
/// 「分步指定一律先确认」「统一执行不许指定执行者」这些按执行者方式区分的规矩都退了：
/// 主智能体自己配执行者，配完直接跑还是等确认只由这个开关定。
pub fn runs_automatically(task: &Task) -> bool {
    task.auto_run
}
