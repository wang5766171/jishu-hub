//! 对外查询与设置（`service.rs` 的同一个 `impl CommandCenterService`）：任务列表、
//! 任务详情（带运行中步骤的最近进展）、分派者对话、需要处理的数量、会话对应的
//! 步骤、改审批档、读写设置。都是只读或只写一两行的同步方法，IO 由命令层放进
//! 阻塞线程池。单独成文件只是为了让 `service.rs` 不越过千行。

use super::launcher::Role;
use super::model::*;
use super::plan_revisions::{
    ExecutionSettings, ExecutionSettingsView, PlanRevisionSummary, PlanSnapshotStep,
};
use super::service::CommandCenterService;

/// 读一步执行者会话要用的几样（v0.10.3 需求13 批次05：会话页待办面板把任务步骤当子智能体列、
/// 点开在右侧侧栏看它的会话）：跑这一步的智能体、按步骤项目路径换算的编码名、接得上的会话号
/// （外加日志用的任务号）。只读档案库；读会话本身由命令层拿注册簿去做（与 `artifacts.rs` 的
/// `collect_step_calls` 同一条读法）。
#[derive(Debug, Clone)]
pub(crate) struct StepSessionReadKey {
    pub task_id: String,
    pub agent_id: String,
    pub encoded: String,
    pub session_id: String,
}

impl CommandCenterService {
    /// 一步执行者会话的读取键（见 [`StepSessionReadKey`]）。步骤不在了、还没有会话号
    /// （或只是临时号）都如实报错，不猜。
    pub fn step_session_read_key(&self, step_id: &str) -> Result<StepSessionReadKey, String> {
        let (step, task) = self.store.get_step_with_task(step_id)?;
        let session_id = super::engine::resumable_session(&step)
            .map(str::to_string)
            .ok_or_else(|| "这一步还没有会话".to_string())?;
        // 先把借用的几样算出来（执行者 / 编码名），再搬标题——顺序反了就是「搬后借用」。
        let agent_id = super::engine::executor_agent(&step, &task);
        let encoded = crate::project::encode_project_path(&step.project_path);
        Ok(StepSessionReadKey {
            task_id: task.id,
            agent_id,
            encoded,
            session_id,
        })
    }

    /// 任务 + 汇总计数（不带项目路径）。界面走 [`Self::task_list_items`]；这个
    /// 只给测试断言用。
    #[cfg(test)]
    pub fn list_tasks(&self) -> Result<Vec<(Task, TaskSummaryCounters)>, String> {
        let tasks = self.store.list_tasks()?;
        let counters = self.store.task_counters()?;
        Ok(tasks
            .into_iter()
            .map(|task| {
                let c = counters.get(&task.id).copied().unwrap_or_default();
                (task, c)
            })
            .collect())
    }

    pub fn get_task(&self, id: &str) -> Result<TaskDetail, String> {
        // 五份档案一次读成（同一个读事务）：方案落地是一个事务（任务状态与步骤一起换），
        // 分开各开一条连接读会读到「任务还是旧状态、步骤已经是新的」这种中间态。
        let Some(mut detail) = self.store.get_task_detail(id)? else {
            return Err("没有找到这个任务".to_string());
        };
        // R3：回合进行中的步骤带上最近进展（只在内存里，不落库）。
        let progress = self.recent_progress();
        for step in detail
            .steps
            .iter_mut()
            .filter(|s| s.status == StepStatus::Running)
        {
            step.recent_progress = progress.get(&step.id).cloned().unwrap_or_default();
        }
        // 每一步实际用的模型（v0.10.0 公司实测反馈轮第 7 条）：会话里锁定的优先（人在这个会话里
        // 手动切过），其次这一步自己记的（v0.10.2 需求15 第 8 条，发起也用它），最后任务上定格的
        // ——任务定格的只归没换执行者的步骤（v0.10.1 需求4 S8：换了的那一组对另一个执行智能体
        // 不适用）。都没有（旧任务）→ 空。
        let frozen = detail.task.executor_model_ref();
        let ids: Vec<&str> = detail
            .steps
            .iter()
            .filter_map(|s| s.session_id.as_deref())
            .collect();
        let locked = crate::session_models::get_many(&ids);
        for step in detail.steps.iter_mut() {
            let task_model = if super::executor_mode::switched_executor(step, &detail.task) {
                None
            } else {
                frozen.clone()
            };
            step.executor_model = step
                .session_id
                .as_deref()
                .and_then(|id| locked.get(id))
                .cloned()
                .or_else(|| step.own_model_ref().map(|m| (m.provider, m.model)))
                .or(task_model.map(|m| (m.provider, m.model)))
                .map(|(provider, model)| ModelRef { provider, model });
        }
        Ok(detail)
    }

    /// 任务行（只读）。命令层在追加 / 插入带模型时先看任务默认的执行者是谁——模型的守卫
    /// （v0.10.2 需求15 第 8 条）认「这一步换完执行者是谁」，不给执行者就是任务默认那一个。
    pub fn task_of(&self, task_id: &str) -> Result<Task, String> {
        self.store.get_task(task_id)
    }

    /// 一步和它所属的任务（只读）。命令层在给这一步换执行者 / 选模型之前，看它现在由谁执行。
    pub fn step_with_task(&self, step_id: &str) -> Result<(Step, Task), String> {
        self.store.get_step_with_task(step_id)
    }

    /// 只读的「执行设置」（v0.10.2 需求15，02 第 9 条；`command_center_execution_settings`
    /// 背后的服务方法）：`started` 是点「开始执行」那一刻存进当前一版修订的快照，`current`
    /// 是任务行上的现值。任务不在了报「没有找到这个任务」。
    pub fn execution_settings(&self, task_id: &str) -> Result<ExecutionSettingsView, String> {
        let task = self.store.get_task(task_id)?;
        let started = self.store.started_execution_settings(task_id)?;
        Ok(ExecutionSettingsView {
            started,
            current: ExecutionSettings::of_task(&task),
        })
    }

    /// 分派者被请过哪几轮。界面上已经不单独读这份记录（人在常规会话页里直接看分派者的会话），
    /// 只有测试拿它对账。
    #[cfg(test)]
    pub fn dispatcher_transcript(&self, id: &str) -> Result<Vec<DispatcherTurn>, String> {
        self.store.get_task(id)?;
        self.store.list_dispatcher_turns(id)
    }

    /// 一个任务的历次方案修订（摘要，旧前新后；v0.10.2 需求15，02 第 7 条）。任务不在了报
    /// 「没有找到这个任务」。
    pub fn plan_revisions(&self, task_id: &str) -> Result<Vec<PlanRevisionSummary>, String> {
        self.store.get_task(task_id)?;
        self.store.list_plan_revisions(task_id)
    }

    /// 某一版的完整方案（只读）。任务不在了、还没有方案（第 0 版）、或没有这一版 → 一句给人看的原因。
    pub fn plan_revision_plan(
        &self,
        task_id: &str,
        revision: u32,
    ) -> Result<Vec<PlanSnapshotStep>, String> {
        self.store.get_task(task_id)?;
        if revision == 0 {
            return Err("这个任务还没有方案".to_string());
        }
        self.store
            .plan_revision_plan(task_id, revision)?
            .ok_or_else(|| format!("这个任务没有第 {revision} 版方案"))
    }

    /// 「需要你处理」的条数。不算归档了的（v0.10.1 需求11，D35 甲）：归档的任务不催人，这个数
    /// 永远等于任务清单里「需要你处理」那一组的行数。
    pub fn attention_count(&self) -> Result<usize, String> {
        self.store
            .count_unarchived_tasks_with_status(TaskStatus::Attention)
    }

    /// v0.10.0 需求7：执行中的步骤和它所属的任务（退出保护列清单用）。任务读不出来的步骤跳过。
    pub fn running_steps_with_task(&self) -> Result<Vec<(Task, Step)>, String> {
        let steps = self.store.list_running_steps()?;
        let mut out = Vec::new();
        for step in steps {
            if let Ok(task) = self.store.get_task(&step.task_id) {
                out.push((task, step));
            }
        }
        Ok(out)
    }

    /// 某个会话属于哪个步骤（侧边任务面板用）。真实会话号与临时键都认；
    /// 内存里没有（比如刚重启）就按档案里的会话号找。
    pub fn step_for_session(&self, session_id: &str) -> Result<Option<StepInfo>, String> {
        let from_memory = {
            let rt = self.lock_rt();
            rt.canonical_key(session_id)
                .and_then(|k| rt.sessions.get(&k))
                .filter(|t| t.role == Role::Executor)
                .and_then(|t| t.step_id.clone())
        };
        let step_id = match from_memory {
            Some(step_id) => Some(step_id),
            None => self
                .store
                .find_step_by_session(session_id)?
                .map(|step| step.id),
        };
        let Some(step_id) = step_id else {
            return Ok(None);
        };
        let Ok(step) = self.store.get_step(&step_id) else {
            return Ok(None);
        };
        let Ok(task) = self.store.get_task(&step.task_id) else {
            return Ok(None);
        };
        let Ok(steps) = self.store.list_steps(&task.id) else {
            return Ok(None);
        };
        Ok(Some(StepInfo {
            task_id: task.id,
            task_title: task.title,
            step_id: step.id,
            step_title: step.title,
            step_status: step.status,
            attention: step.attention,
            project_path: step.project_path,
            session_id: step.session_id,
            executor_agent_id: task.executor_agent_id,
            executor_mode: task.executor_mode,
            steps: steps.iter().map(StepBrief::from).collect(),
        }))
    }

    /// 这条会话是不是任务会话（v0.10.2 需求15 批次04，用户裁决 D19「任务模式下不提供只读模式」）：
    /// 主智能体工作目录里的会话（[`crate::agent_runtime::is_lead_workspace`]），或者某一步骤的会话
    /// （[`Self::step_for_session`]，真实会话号与临时键都认）。判定口径只有这一处——发送入口
    /// （经接入层装进运行时层的判定源）、审批链（同）和只读命令 `command_center_task_context` 都问它。
    /// 只在全局档位是「只读」时被问到（换算只在那种情况下改变结果，别的时候不多查）。
    pub fn is_task_session(&self, project_path: &str, session_id: &str) -> bool {
        if crate::agent_runtime::is_lead_workspace(project_path) {
            return true;
        }
        self.step_for_session(session_id)
            .map(|found| found.is_some())
            .unwrap_or(false)
    }

    /// 某个会话是不是某个任务的主会话（分派者的会话；侧边任务面板用）。按会话号认，三处查：
    /// 这一刻指挥台正追踪着的主会话（真实会话号刚解析出来、还没落库）、任务记着的主会话号、
    /// 档案里的「主智能体会话」标记（编辑重发换了会话号之后，旧会话号只在标记里）。
    /// 任务已经不在了、或者这条会话不是任何任务的主会话 → `None`。执行者的会话归
    /// [`Self::step_for_session`] 管。
    pub fn lead_task_for_session(&self, session_id: &str) -> Result<Option<LeadInfo>, String> {
        let from_memory = {
            let rt = self.lock_rt();
            rt.canonical_key(session_id)
                .and_then(|k| rt.sessions.get(&k))
                .filter(|t| t.role == Role::Dispatcher)
                .map(|t| t.task_id.clone())
        };
        let found = match from_memory {
            Some(task_id) => Some(task_id),
            None => match self.store.task_by_lead_session(session_id)? {
                Some(task) => Some(task.id),
                None => self.store.task_id_of_lead_mark(session_id)?,
            },
        };
        let Some(task_id) = found else {
            return Ok(None);
        };
        let Ok(task) = self.store.get_task(&task_id) else {
            return Ok(None);
        };
        let steps = self.store.list_steps(&task.id)?;
        Ok(Some(LeadInfo {
            task_id: task.id,
            task_title: task.title,
            executor_agent_id: task.executor_agent_id,
            executor_mode: task.executor_mode,
            steps: steps.iter().map(StepBrief::from).collect(),
        }))
    }

    /// 改审批档。只对之后到达的执行者请求生效（已在处理的请求按到达时的档位走完）。
    pub fn set_tier(&self, task_id: &str, tier: Tier) -> Result<Task, String> {
        let task = self.store.get_task(task_id)?;
        if task.status == TaskStatus::Cancelled {
            return Err("任务已取消，不能再改审批档".to_string());
        }
        if task.tier == tier {
            return Ok(task);
        }
        let from = task.tier;
        // 只动审批档这一列（D1）：读任务与写回之间它可能刚被取消——碰不到状态。
        if !self.store.set_task_tier(task_id, tier, self.now())? {
            return Err("任务已取消，不能再改审批档".to_string());
        }
        let event = NewEvent::new(
            task_id,
            None,
            "tier_changed",
            format!(
                "审批档已从「{}」改为「{}」，对之后到达的执行者请求生效",
                from.label(),
                tier.label()
            ),
            None,
            self.now(),
        );
        if let Some(written) = self.store.add_event(&event)? {
            self.emit_event(&written);
        }
        self.store.get_task(task_id)
    }

    /// 此刻生效的设置（来源见 `settings.rs`）。测试里可以不经插件配置面直接给一份
    /// （[`Self::set_settings`]，只在测试构建里有）。
    pub fn settings(&self) -> CcSettings {
        #[cfg(test)]
        {
            let override_with = *self
                .settings_override
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(settings) = override_with {
                return settings;
            }
        }
        let loaded = super::settings::load_reported();
        // 配置里有问题（读不出来 / 有坏值）只记一次：巡检每 2 秒读一次，同一个问题不该每轮刷一条日志。
        // 问题解决了、或者换成了另一个，下次再出现会重新记（判定见 `settings::note_problem`）。
        let fresh = {
            let mut rt = self.lock_rt();
            super::settings::note_problem(
                &mut rt.settings_problem,
                loaded.problem.as_deref(),
                loaded.stamp,
            )
        };
        if fresh {
            log::warn!("[command-center] {}", loaded.problem.unwrap_or_default());
        }
        loaded.settings
    }

    /// 测试用：直接给一份设置（用例里拨卡住阈值、并行上限、自动处置次数）。越界报错、不换。
    #[cfg(test)]
    pub(crate) fn set_settings(&self, settings: CcSettings) -> Result<CcSettings, String> {
        settings.validate()?;
        *self
            .settings_override
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(settings);
        Ok(settings)
    }
}

impl From<&Step> for StepBrief {
    fn from(step: &Step) -> StepBrief {
        StepBrief {
            id: step.id.clone(),
            position: step.position,
            batch_no: step.batch_no,
            title: step.title.clone(),
            status: step.status,
            attention: step.attention,
            project_path: step.project_path.clone(),
            session_id: step.session_id.clone(),
            agent_id: step.agent_id.clone(),
            suspected_stuck: step.suspected_stuck,
        }
    }
}
