//! 按步骤指定执行者（v0.10.1 需求4「按步骤指定执行智能体」）里**人的那一半**：改某一步的执行者，
//! 以及时间线上怎么写执行者的变化。方式本身（统一 / 分步指定）、哪些步骤能换、换了之后用哪个模型，
//! 这些规则在 `executor_mode.rs`；「没拿到方案」之后重试在 `plan_turn.rs`。
//!
//! 改的是同一份数据的三处入口之一（决策清单 D2）：看板的方案确认面板、看板任务详情里还没开始的步骤、
//! 会话里的方案卡片——都调 [`CommandCenterService::set_step_agent`]。主智能体按用户的要求改的走
//! 「调整方案」（`prompts::dispatcher_exam` 的改写方案考卷，不新增单独的指令），落地时同样记一条时间线（S9）。
//!
//! 引擎不认识任何一家智能体（共享层不按智能体身份分支）：「哪些智能体现在可用」由接入层在命令里校验；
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

/// 时间线事件：某一步自己的模型定了 / 改了（2026-12-24 批次02 反馈）：新步骤
/// 落地带模型、调整方案只改了模型的各记一条；执行者与模型都变的合在 `STEP_AGENT_CHANGED_EVENT`
/// 那一条里（不写两条）。`data` 带 `step_id` / `provider` / `model`。
pub(crate) const STEP_MODEL_SET_EVENT: &str = "step_model_set";

/// 叫不出显示名时时间线上的写法（不露内部代号）。
const UNKNOWN_AGENT: &str = "未知智能体";

impl CommandCenterService {
    /// 告诉引擎「这家智能体叫什么」（接入层在服务建好之后调用）：`probe` 收智能体号、答显示名，
    /// 叫不出给 `None`。时间线上写到执行者时用它；没告诉过 = 都叫不出，一律写「未知智能体」。
    pub fn set_agent_label_probe(&self, probe: AgentLabelProbe) {
        *self.agent_labels.lock().unwrap_or_else(|e| e.into_inner()) = probe;
    }

    /// 接入层给的那条判定（这家智能体叫什么，叫不出给 `None`）的副本。判定要去取应用状态：
    /// **不要在攥着运行态锁时调**。（可以带进 `'static` 的闭包；落地的阻塞线程里写时间线要用，见
    /// [`agent_name_with`]）。
    pub(super) fn agent_label_probe(&self) -> AgentLabelProbe {
        Arc::clone(&self.agent_labels.lock().unwrap_or_else(|e| e.into_inner()))
    }

    /// 时间线上写执行者用的名字：显示名，叫不出写「未知智能体」。
    pub(super) fn agent_name(&self, agent_id: &str) -> String {
        agent_name_with(&*self.agent_label_probe(), agent_id)
    }

    /// 改某一步的执行者，顺带这一步自己的模型（v0.10.1 需求4 S3；v0.10.2 需求15 第 8 条加模型）。
    /// `agent_id` 为空 = 改回任务的默认执行者；`model` 为 `None` = 跟任务（清掉这一步自己记的）。
    ///
    /// 只对还没开始的步骤生效（比较后再写：读出步骤到落库之间它开始了就什么都不改）；改了记一条时间线
    /// （[`STEP_AGENT_CHANGED_EVENT`]；执行者、模型的改动不单独算一版修订，02 第 7 条第 4 点）。
    /// 执行者可不可用、模型是不是内置智能体且在候选里，都由接入层校验（命令层），这里不认识任何一家
    /// 智能体。返回改完的步骤。
    ///
    /// v0.10.3 需求1：执行者方式没了，每个任务的没开始的步骤都能换；真的换了人时往智能体任务数据集
    /// 里记一笔「你后来改的」（确认16），previous_agent 记换下的是谁——推荐排序按它把被换下的人往后搭。
    pub async fn set_step_agent(
        &self,
        step_id: &str,
        agent_id: Option<&str>,
        model: Option<&ModelRef>,
    ) -> Result<Step, String> {
        let wanted = step_id.to_string();
        let (step, task) = self.db(move |s| s.get_step_with_task(&wanted)).await?;
        if task.status == TaskStatus::Cancelled {
            return Err("任务已取消，不能再换执行者".to_string());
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
        let model_ref = model.cloned();
        let agent_same = step.agent_id == agent_id;
        let model_same = step.own_model_ref() == model_ref;
        if agent_same && model_same {
            return Ok(step);
        }
        // 时间线：换了执行者写「由 A 改为 B」（改回默认写「改回默认执行者（…）」）；模型也动了
        // 才提一句。只动模型时一句话只说模型。
        let text = if agent_same {
            match &model_ref {
                Some(m) => format!("{}的模型用「{} · {}」", step.label(), m.provider, m.model),
                None => format!("{}的模型改跟任务", step.label()),
            }
        } else {
            let mut text = executor_change_text(
                &step,
                step.agent_id.as_deref(),
                agent_id.as_deref(),
                &task,
                |id| self.agent_name(id),
                false,
            );
            if !model_same {
                match &model_ref {
                    Some(m) => {
                        text.push_str(&format!("，模型用「{} · {}」", m.provider, m.model));
                    }
                    None => text.push_str("，模型改跟任务"),
                }
            }
            text
        };
        let now = self.now();
        let updated = {
            let step_id = step.id.clone();
            self.db(move |s| {
                s.set_step_agent(&step_id, agent_id.as_deref(), model_ref.as_ref(), now)
            })
            .await?
        };
        let Some(next) = updated else {
            return Err("没有找到这个步骤".to_string());
        };
        let data = serde_json::json!({
            "step_id": next.id,
            "agent_id": next.agent_id,
            // 这一步自己记的模型（v0.10.2 需求15 第 8 条）；空 = 跟任务。
            "provider": next.provider,
            "model": next.model,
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
        // 真的换了人（不是只改模型）：往数据集记一笔「你后来改的」（v0.10.3 需求1，确认16）。
        if !agent_same {
            let record = super::agent_dataset::NewDispatchRecord {
                task_id: next.task_id.clone(),
                step_id: Some(next.id.clone()),
                step_no: Some(next.position),
                agent_id: next.agent_id.clone().unwrap_or_default(),
                previous_agent: step.agent_id.clone(),
                role_tag: next.role_tag.clone(),
                step_title: next.title.clone(),
                source: super::agent_dataset::DispatchSource::Changed,
            };
            let wanted = next.task_id.clone();
            let at = now;
            if let Err(e) = self
                .db(move |s| s.insert_dispatch_records(std::slice::from_ref(&record), at))
                .await
            {
                log::warn!("[command-center] 换执行者的台账没写上（{wanted}）：{e}");
            } else {
                log::info!(
                    "[command-center] agent_dataset: 记一笔「{}」（任务 {} 第 {} 步，{} → {}）",
                    super::agent_dataset::DispatchSource::Changed.label(),
                    next.task_id,
                    next.position,
                    step.agent_id.as_deref().unwrap_or("默认"),
                    next.agent_id.as_deref().unwrap_or("默认"),
                );
            }
        }
        Ok(next)
    }
}

/// 时间线上写执行者用的名字（[`CommandCenterService::agent_name`] 的本源）：显示名，叫不出写「未知智能体」。
/// 方案落地的那一笔在落地的阻塞线程里写，那里只有判定的副本、没有服务，所以单独成函数。
pub(super) fn agent_name_with(
    probe: &(dyn Fn(&str) -> Option<String> + Send + Sync),
    agent_id: &str,
) -> String {
    probe(agent_id)
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| UNKNOWN_AGENT.to_string())
}

impl Store {
    /// 改一步的执行者和它自己的模型（v0.10.2 需求15 第 8 条），一个事务里做完（比较后再写）：
    /// 只有这一步**此刻**还没开始（排队中 / 就绪 / 已暂缓）才改。`model` 为 `None` = 跟任务
    /// （清掉步骤自己记的）。返回改完的步骤；`Ok(None)` = 这一步不在了；`Err` = 它已经开始或
    /// 结束，不能换（带着它此刻的状态）。不重算任务状态（换执行者、选模型不动任何状态）。
    pub(super) fn set_step_agent(
        &self,
        step_id: &str,
        agent_id: Option<&str>,
        model: Option<&ModelRef>,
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
        next.provider = model.map(|m| m.provider.clone());
        next.model = model.map(|m| m.model.clone());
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
    let how = if by_lead {
        "（主智能体按你的要求改的）"
    } else {
        ""
    };
    let from = match clean(before) {
        Some(agent) => label_of(agent),
        None => format!("默认执行者（{}）", label_of(default)),
    };
    match clean(after) {
        Some(agent) => format!(
            "{}的执行者由 {from} 改为 {}{how}",
            step.label(),
            label_of(agent)
        ),
        None => format!(
            "{}的执行者由 {from} 改回默认执行者（{}）{how}",
            step.label(),
            label_of(default)
        ),
    }
}
