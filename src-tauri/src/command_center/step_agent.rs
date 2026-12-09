//! 按步骤指定执行者（v0.10.1 需求4「按步骤指定执行智能体」）里**人的那一半**：改某一步的执行者，
//! 以及时间线上怎么写执行者的变化。方式本身（统一 / 分步指定）、哪些步骤能换、换了之后用哪个模型，
//! 这些规则在 `executor_mode.rs`；「没拿到方案」之后重试在 `plan_turn.rs`。
//!
//! 改的是同一份数据的三处入口之一（决策清单 D2）：看板的方案确认面板、看板任务详情里还没开始的步骤、
//! 会话里的方案卡片——都调 [`CommandCenterService::set_step_agent`]。主智能体按用户的要求改的走
//! 「调整方案」（`prompts::replan_prompt`，不新增单独的指令），落地时同样记一条时间线（S9）。
//!
//! 引擎不认识任何一家智能体（DEVELOP_READ §5.2）：「哪些智能体现在可用」由接入层在命令里校验；
//! 「这家智能体叫什么」由接入层经 [`CommandCenterService::set_agent_label_probe`] 告诉引擎——
//! 时间线上写显示名，不露内部代号；叫不出名字时写「未知智能体」。

use std::sync::Arc;

use rusqlite::params;

use super::executor_mode::can_switch_executor;
use super::model::*;
use super::service::{AgentLabelProbe, CommandCenterService};
use super::store::{db_err, query_one, row_step, update_step_row, Store, STEP_COLS};
use super::task_state::immediate;

/// 时间线事件：某一步的执行者变了（人改的，或主智能体按人的要求改的）。`data` 带 `step_id` 与新的 `agent_id`。
pub(crate) const STEP_AGENT_CHANGED_EVENT: &str = "step_agent_changed";

/// 叫不出显示名时时间线上的写法（不露内部代号）。
const UNKNOWN_AGENT: &str = "未知智能体";

impl CommandCenterService {
    /// 告诉引擎「这家智能体叫什么」（接入层在服务建好之后调用）：`probe` 收智能体号、答显示名，
    /// 叫不出给 `None`。时间线上写到执行者时用它；没告诉过 = 都叫不出，一律写「未知智能体」。
    pub fn set_agent_label_probe(&self, probe: AgentLabelProbe) {
        *self
            .agent_labels
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = probe;
    }

    /// 这家智能体的显示名；接入层没告诉过、或叫不出 → `None`。**不要在攥着运行态锁时调**
    /// （接入层的判定要去取应用状态）。
    pub(super) fn agent_label(&self, agent_id: &str) -> Option<String> {
        let probe = Arc::clone(&self.agent_labels.lock().unwrap_or_else(|e| e.into_inner()));
        probe(agent_id)
    }

    /// 时间线上写执行者用的名字：显示名，叫不出写「未知智能体」。
    pub(super) fn agent_name(&self, agent_id: &str) -> String {
        self.agent_label(agent_id)
            .filter(|name| !name.trim().is_empty())
            .unwrap_or_else(|| UNKNOWN_AGENT.to_string())
    }

    /// 改某一步的执行者（v0.10.1 需求4 S3）。`agent_id` 为空 = 改回任务的默认执行者。
    ///
    /// 只对分步指定的任务、只对还没开始的步骤生效（比较后再写：读出步骤到落库之间它开始了就什么都不改）；
    /// 改了记一条时间线（[`STEP_AGENT_CHANGED_EVENT`]）。智能体现在可不可用由接入层校验（命令层），
    /// 这里不认识任何一家智能体。返回改完的步骤。
    pub async fn set_step_agent(&self, step_id: &str, agent_id: Option<&str>) -> Result<Step, String> {
        let wanted = step_id.to_string();
        let (step, task) = self
            .db(move |s| s.get_step_with_task(&wanted))
            .await?;
        if task.status == TaskStatus::Cancelled {
            return Err("任务已取消，不能再换执行者".to_string());
        }
        // 统一执行者的任务不按步骤换（决策清单 E25 / E27：各处不多显示执行者，要换方式就新建任务）。
        if task.executor_mode != ExecutorMode::PerStep {
            return Err(format!(
                "这个任务是{}，不能按步骤换执行者；要分步指定，请新建任务并在建任务时选「{}」",
                ExecutorMode::Unified.label(),
                ExecutorMode::PerStep.label()
            ));
        }
        if !can_switch_executor(&step) {
            return Err(format!(
                "只有还没开始的步骤可以换执行者（{}现在是「{}」）",
                step.label(),
                step.status.label()
            ));
        }
        let agent_id = agent_id
            .map(str::trim)
            .filter(|a| !a.is_empty())
            .map(str::to_string);
        if step.agent_id == agent_id {
            return Ok(step);
        }
        let text = executor_change_text(
            &step,
            step.agent_id.as_deref(),
            agent_id.as_deref(),
            &task,
            |id| self.agent_name(id),
            false,
        );
        let now = self.now();
        let updated = {
            let step_id = step.id.clone();
            self.db(move |s| s.set_step_agent(&step_id, agent_id.as_deref(), now))
                .await?
        };
        let Some(next) = updated else {
            return Err("没有找到这个步骤".to_string());
        };
        let data = serde_json::json!({
            "step_id": next.id,
            "agent_id": next.agent_id,
        });
        let event = NewEvent::new(
            &next.task_id,
            Some(&next.id),
            STEP_AGENT_CHANGED_EVENT,
            text,
            Some(data),
            now,
        );
        self.push_event(event).await?;
        Ok(next)
    }

    /// 调整方案落地时，主智能体改了哪一步的执行者：那一笔时间线（和方案在同一个事务里落地，S9）。
    /// `before` 是这一步原先的执行者；空 = 原先是默认。`task` 是方案落地之后任务的样子（取它的默认执行者）。
    pub(super) fn executor_change_event(
        &self,
        step: &Step,
        before: Option<&str>,
        task: &Task,
        now: i64,
    ) -> NewEvent {
        let text = executor_change_text(step, before, step.agent_id.as_deref(), task, |id| {
            self.agent_name(id)
        }, true);
        let data = serde_json::json!({
            "step_id": step.id,
            "agent_id": step.agent_id,
        });
        NewEvent::new(
            &step.task_id,
            Some(&step.id),
            STEP_AGENT_CHANGED_EVENT,
            text,
            Some(data),
            now,
        )
    }
}

impl Store {
    /// 改一步的执行者，一个事务里做完（比较后再写）：只有这一步**此刻**还没开始（排队中 / 就绪）才改。
    /// 返回改完的步骤；`Ok(None)` = 这一步不在了；`Err` = 它已经开始或结束，不能换（带着它此刻的状态）。
    /// 不重算任务状态（换执行者不动任何状态）。
    pub(super) fn set_step_agent(
        &self,
        step_id: &str,
        agent_id: Option<&str>,
        now: i64,
    ) -> Result<Option<Step>, String> {
        let conn = self.connect()?;
        let tx = immediate(&conn)?;
        let current = query_one(
            &tx,
            &format!("SELECT {STEP_COLS} FROM steps WHERE id = ?1"),
            params![step_id],
            row_step,
        )?;
        let Some(mut next) = current else {
            return Ok(None);
        };
        if !can_switch_executor(&next) {
            return Err(format!(
                "只有还没开始的步骤可以换执行者（{}现在是「{}」）",
                next.label(),
                next.status.label()
            ));
        }
        next.agent_id = agent_id
            .map(str::trim)
            .filter(|a| !a.is_empty())
            .map(str::to_string);
        next.updated_at = now;
        update_step_row(&tx, &next, None)?;
        tx.commit().map_err(db_err)?;
        Ok(Some(next))
    }
}

/// 去掉首尾空白；空白串当作没有。
fn clean(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|v| !v.is_empty())
}

/// 时间线上一次执行者变化的那句话。人改的写成「步骤 N「标题」的执行者由 A 改为 B」；改回默认写成
/// 「…改回默认执行者（默认那一个的名字）」；主智能体按人的要求改的（`by_lead`）在后面注明。
/// `label_of` 把智能体号换成给人看的名字（叫不出时它自己给中性占位）。
pub(super) fn executor_change_text(
    step: &Step,
    before: Option<&str>,
    after: Option<&str>,
    task: &Task,
    label_of: impl Fn(&str) -> String,
    by_lead: bool,
) -> String {
    let default = clean(task.executor_agent_id.as_deref()).unwrap_or_default();
    let how = if by_lead { "（主智能体按你的要求改的）" } else { "" };
    let from = match clean(before) {
        Some(agent) => label_of(agent),
        None => format!("默认执行者（{}）", label_of(default)),
    };
    match clean(after) {
        Some(agent) => format!("{}的执行者由 {from} 改为 {}{how}", step.label(), label_of(agent)),
        None => format!(
            "{}的执行者由 {from} 改回默认执行者（{}）{how}",
            step.label(),
            label_of(default)
        ),
    }
}
