//! v0.10.1 需求6（三段）：任务里换人重做（H12 ~ H14）。
//!
//! 「重做这一步、换成 X」= **在步骤会话上切段**（和普通会话里切换智能体是同一套，见
//! `session_handoff::service::switch_step`）：上一位执行者那一段收尾（执行历史只增不改）、加一段
//! 新执行者（会话号先记待定）、问清上一位执行者的原会话记录在哪（D16 乙：hub 不另抄全文，把路径
//! 告诉新执行者）、登记新一段第一条发出的消息要带的
//! 内部提示词；步骤回到排队中，引擎照常调度——轮到它时沿用交接时预先分配的临时键拉起，发送
//! 入口（`chat::send_message_as`）据此把内部提示词附在重做指令后面。B 的消息不会发进 A 的会话：
//! 步骤的会话号从此指向新执行者那一段。
//!
//! 两条来路落到同一个办法上：
//! - 看板上「换执行者重做」（[`CommandCenterService::redo_step`]）：人选执行者、可写一句不满意的地方；
//! - 主智能体在方案里给已完成的步骤标 `redo` + 写 `agent`（`plan_build::merge_replan` 认它，
//!   落库之后由 [`CommandCenterService::register_redo_handoffs`] 登记交接）。
//!
//! 只对已结束的步骤做；正在执行的先停（E33）。交接做不成（聚合会话库没打开、记录读不出来）
//! 不拦重做：时间线里写明，新执行者照常从头做这一步。
//!
//! 任务层不认识怎么读一个原生会话——库、读法、原会话记录在哪、显示名由接入层在启动时交进来
//! （[`HandoffHooks`]），引擎自己不拉起进程、不按智能体身份分支。

use std::sync::Arc;

use super::engine::executor_agent;
use super::model::*;
use super::service::CommandCenterService;
use super::step_ops::step_with_task_row;
use super::store::{db_err, update_step_row, Store};
use super::task_state::immediate;
use crate::agent::SessionRecordLocation;
use crate::session::Message;
use crate::session_handoff::{
    self,
    model::{ERR_SAME_EXECUTOR, ERR_STEP_NOT_SETTLED},
    service as handoff_service, HandoffSession,
};

/// 接入层交给引擎的几样东西（启动时经 [`CommandCenterService::set_handoff_hooks`] 交给引擎；
/// 测试里换成假的）。
pub struct HandoffHooks {
    pub store: session_handoff::HandoffStore,
    /// 读一个原生会话的原始消息：(智能体, 项目编码名, 会话号)。
    pub read: Arc<dyn Fn(&str, &str, &str) -> Result<Vec<Message>, String> + Send + Sync>,
    /// 一个原生会话自己的记录在磁盘的什么地方（D16 乙）；答不出来 → None。
    pub locate: Arc<dyn Fn(&str, &str, &str) -> Option<SessionRecordLocation> + Send + Sync>,
    /// 智能体的显示名。
    pub label: Arc<dyn Fn(&str) -> String + Send + Sync>,
}

impl CommandCenterService {
    /// 接入层在服务建好之后调用（跨智能体会话共享的 `setup` 里）。
    pub fn set_handoff_hooks(&self, hooks: HandoffHooks) {
        let _ = self.handoff.set(Arc::new(hooks));
    }

    fn handoff_hooks(&self) -> Option<Arc<HandoffHooks>> {
        self.handoff.get().cloned()
    }

    /// 带着上下文做一件交接的事（阻塞线程池里）。接入层没交东西 → `Ok(None)`。
    async fn with_handoff<T: Send + 'static>(
        &self,
        job: impl FnOnce(handoff_service::HandoffContext<'_>) -> Result<T, String> + Send + 'static,
    ) -> Result<Option<T>, String> {
        let Some(hooks) = self.handoff_hooks() else {
            return Ok(None);
        };
        let now = self.now();
        // 阻塞 IO 放 tokio 的阻塞线程池，不占异步执行器的工作线程。
        tokio::task::spawn_blocking(move || {
            let read = Arc::clone(&hooks.read);
            let label = Arc::clone(&hooks.label);
            let locate = Arc::clone(&hooks.locate);
            let context = handoff_service::HandoffContext {
                store: &hooks.store,
                read: &*read,
                locate: Some(&*locate),
                label: &*label,
                now,
            };
            job(context)
        })
        .await
        .map_err(|e| format!("交接的后台任务异常结束：{e}"))?
        .map(Some)
    }

    /// 这一步要起跑了：它的聚合会话当前一段还没有真实会话号时，给出交接时预先分配的临时键
    /// （`engine::launch_turn` 沿用它，发送入口才认得出这一轮要带内部提示词）。
    pub(super) async fn handoff_pending_key(&self, step_id: &str) -> Option<String> {
        let hooks = self.handoff_hooks()?;
        let wanted = step_id.to_string();
        tokio::task::spawn_blocking(move || hooks.store.pending_key_for_step(&wanted))
            .await
            .ok()?
            .ok()
            .flatten()
    }

    /// 这一步是不是「换人重做」、而且重做指令还没发出去：是的话给一句附注（用户不满意的地方）。
    pub(super) async fn redo_note(&self, step: &Step, agent_id: &str) -> Option<String> {
        let wanted = step.id.clone();
        let session = self
            .with_handoff(move |context| handoff_service::for_step(&context, &wanted))
            .await
            .ok()
            .flatten()?;
        let session = session?;
        let current = session.current()?;
        if current.agent_id != agent_id || !current.handoff_pending {
            return None;
        }
        Some(
            match current
                .reason
                .as_deref()
                .map(str::trim)
                .filter(|r| !r.is_empty())
            {
                // 措辞在话术文件里（`task-note-redo` / `task-note-redo-no-reason`）。
                Some(reason) => super::prompt_render::render(
                    &crate::agent::internal_prompts::PROMPT_TASK_NOTE_REDO,
                    &[],
                    &[("reason", reason)],
                ),
                None => crate::agent::internal_prompts::PROMPT_TASK_NOTE_REDO_NO_REASON.body(),
            },
        )
    }

    /// 换执行者重做（H13）：`to_agent` 接手这一步，引擎接着发出重做指令。
    ///
    /// 只对已结束的步骤；正在执行的先停（`STEP_NOT_SETTLED:`）；换的是现在的执行者不算
    /// （`SAME_EXECUTOR:`）。步骤回到排队中：尝试次数、返工轮数、会话号、产出摘要、错误一并清掉，
    /// 依赖都完成了下一轮巡检就起跑。每次都写时间线（`step_redo_switched`）。
    ///
    /// 能不能换、换了写成什么样，在**同一个事务里对着此刻的行**算（[`Store::redo_step_row`]，
    /// v0.10.1 需求4 评审修复 D-P2-8）：以前先在事务外读一行、检查完、再拿锁整行覆盖——两次重做挤在一起
    /// （或重做和别的操作挤在一起）时，后到的按读出来的旧行写，时间线多一条、交接多登记一次。
    /// 这家智能体现在能不能给任务用，引擎不认识，由命令层按此刻的候选校验（引擎不按身份认智能体）。
    pub async fn redo_step(
        self: &Arc<Self>,
        step_id: &str,
        to_agent: &str,
        reason: &str,
    ) -> Result<Step, String> {
        let now = self.now();
        let to_agent = to_agent.trim().to_string();
        // 步骤落库到交接登记完之间不让巡检推进：否则这一步可能带着一个没登记交接的临时键就起跑了。
        let _hold_tick = self.tick_lock.lock().await;
        let wanted = step_id.to_string();
        let target = to_agent.clone();
        let redone = self
            .db(move |s| s.redo_step_row(&wanted, &target, now))
            .await?;
        let Some((task, step)) = redone else {
            return Err("没有找到这个步骤".to_string());
        };
        // 上一轮留下的请求作废、排定的重试清掉、它的会话不再归指挥台管。
        self.retire_step(&step.id, "这一步换执行者重做，请求作废", now, false)
            .await;
        let history = self
            .prepare_step_handoff(&step, &task, &to_agent, reason)
            .await;
        let event = self.redo_event(
            &task,
            &step,
            &to_agent,
            reason,
            "你把",
            history.as_ref().ok().and_then(|history| history.as_ref()),
            now,
        );
        let _ = self.push_event(event).await;
        drop(_hold_tick);
        self.tick().await;
        let again = step_id.to_string();
        self.db(move |s| s.get_step(&again)).await
    }

    /// 方案落地之后（`apply_replan`）：标了 `redo`、换了执行者的那些步骤登记交接并写时间线。
    /// `redone` 是 (落库前的旧行, 落库后的新行)。
    pub(super) async fn register_redo_handoffs(
        &self,
        task: &Task,
        redone: &[(Step, Step)],
        reason: &str,
    ) {
        for (before, after) in redone {
            let to_agent = executor_agent(after, task);
            if executor_agent(before, task) == to_agent {
                continue;
            }
            let history = self
                .prepare_step_handoff(before, task, &to_agent, reason)
                .await;
            let event = self.redo_event(
                task,
                before,
                &to_agent,
                reason,
                "主智能体按你的要求把",
                history.as_ref().ok().and_then(|history| history.as_ref()),
                self.now(),
            );
            let _ = self.push_event(event).await;
        }
    }

    /// 在步骤会话上切段（交接）。做不成不拦重做：时间线里写明，新执行者照常从头做这一步。
    async fn prepare_step_handoff(
        &self,
        step: &Step,
        task: &Task,
        to_agent: &str,
        reason: &str,
    ) -> Result<Option<HandoffSession>, String> {
        if self.handoff_hooks().is_none() {
            return Ok(None);
        }
        let from_agent = executor_agent(step, task);
        let old = step.clone();
        let owned_task = task.clone();
        let from = from_agent.clone();
        let to = to_agent.to_string();
        let reason = reason.trim().to_string();
        let outcome = self
            .with_handoff(move |context| {
                handoff_service::switch_step(
                    &context,
                    &handoff_service::StepSwitch {
                        task_id: &owned_task.id,
                        step_id: &old.id,
                        from_agent_id: &from,
                        // 临时号不是会话号：这一步还没有可交接的会话。
                        session_key: old
                            .session_id
                            .as_deref()
                            .filter(|key| {
                                !crate::agent::command_config::is_transient_session_id(key)
                            })
                            .unwrap_or_default(),
                        to_agent_id: &to,
                        project_path: &old.project_path,
                        project_encoded: &crate::project::encode_project_path(&old.project_path),
                        title: &step_title(&owned_task, &old),
                        goal: &owned_task.goal,
                        instruction: &old.instruction,
                        reason: Some(&reason),
                        from_status: old.status.as_str(),
                        from_summary: old.result_summary.as_deref(),
                    },
                )
            })
            .await;
        match outcome {
            // 接入层没交东西：没有交接这回事，也不用写明。
            Ok(None) => Ok(None),
            Ok(Some(session)) => Ok(session),
            Err(error) => {
                let now = self.now();
                let _ = self
                    .push_event(NewEvent::new(
                        &task.id,
                        Some(&step.id),
                        "step_redo_handoff_failed",
                        format!(
                            "{}换执行者重做，但没能把上一位执行者的记录交给新的执行者（{}）；它照常从头做这一步",
                            step.label(),
                            truncate_chars(error.trim(), 300)
                        ),
                        None,
                        now,
                    ))
                    .await;
                Ok(None)
            }
        }
    }

    /// 时间线上的一条：谁把这一步改由谁重做、上一次是谁执行的（第几次按执行历史数）。
    fn redo_event(
        &self,
        task: &Task,
        step: &Step,
        to_agent: &str,
        reason: &str,
        who: &str,
        history: Option<&HandoffSession>,
        now: i64,
    ) -> NewEvent {
        let from = executor_agent(step, task);
        let mut text = format!(
            "{who}{}改由「{}」重做",
            step.label(),
            self.agent_name(to_agent)
        );
        if let Some(history) = history {
            text.push_str(&format!("（第 {} 次）", history.segments.len()));
        }
        text.push_str(&format!("；上一次由「{}」执行", self.agent_name(&from)));
        if !reason.trim().is_empty() {
            text.push_str(&format!(
                "；不满意的地方：{}",
                truncate_chars(reason.trim(), 200)
            ));
        }
        NewEvent::new(
            &task.id,
            Some(&step.id),
            session_handoff::model::EVENT_STEP_REDO_SWITCHED,
            text,
            Some(serde_json::json!({
                "step_id": step.id,
                "from_agent_id": from,
                "to_agent_id": to_agent,
            })),
            now,
        )
    }
}

impl Store {
    /// 换执行者重做的检查和写入在同一个事务里做：读出这一步和它的任务**此刻**的行（读法
    /// 与人的四个步骤操作共用，[`step_with_task_row`]），照它们检查（[`check_redo`]）、照它们写
    /// （[`redone_row`]）。返回 (任务, 落库前的旧行——交接和那一笔时间线要用它)；
    /// 这一步不在了 → `Ok(None)`；不能换 → `Err`（带着它此刻的状态）。
    pub(super) fn redo_step_row(
        &self,
        step_id: &str,
        to_agent: &str,
        now: i64,
    ) -> Result<Option<(Task, Step)>, String> {
        let conn = self.connect()?;
        let tx = immediate(&conn)?;
        let Some((step, task)) = step_with_task_row(&tx, step_id)? else {
            return Ok(None);
        };
        check_redo(&step, &task, to_agent)?;
        let stored = redone_row(&step, Some(to_agent), now);
        update_step_row(&tx, &stored, None)?;
        tx.commit().map_err(db_err)?;
        Ok(Some((task, step)))
    }
}

/// 能不能换执行者重做（错误直接给用户看；前缀给前端分支）。
fn check_redo(step: &Step, task: &Task, to_agent: &str) -> Result<(), String> {
    if task.status == TaskStatus::Cancelled {
        return Err("任务已取消，不能再换执行者重做".to_string());
    }
    if step.status == StepStatus::Running {
        return Err(format!(
            "{ERR_STEP_NOT_SETTLED}{}还在执行，要换执行者重做请先打断它",
            step.label()
        ));
    }
    if !matches!(
        step.status,
        StepStatus::Completed
            | StepStatus::Failed
            | StepStatus::Interrupted
            | StepStatus::Blocked
            | StepStatus::Skipped
    ) {
        return Err(format!(
            "{}还没有做过（{}）：等它执行，或先重试",
            step.label(),
            step.status.label()
        ));
    }
    let to_agent = to_agent.trim();
    if to_agent.is_empty() {
        return Err("请选择换成的执行者".to_string());
    }
    if executor_agent(step, task) == to_agent {
        return Err(format!(
            "{ERR_SAME_EXECUTOR}这一步现在就是由它执行的，换执行者重做要选一个不同的执行者"
        ));
    }
    Ok(())
}

/// 换人重做之后步骤行该有的样子：回到排队中，上一轮的痕迹（尝试次数、返工轮数、产出摘要、错误、
/// 租约、卡住标记）一并清掉。`to_agent`：
/// - `Some` = 换了执行者：步骤的执行者改成它，会话号清掉——步骤的会话号从此指向新执行者那一段
///   （新一段的会话号要等它发出第一条消息才有），上一位的会话不会再被写进消息；
/// - `None` = 同一个执行者重做：接着它原来的会话。
pub(super) fn redone_row(step: &Step, to_agent: Option<&str>, now: i64) -> Step {
    let mut next = step.clone();
    next.status = StepStatus::Queued;
    match to_agent {
        Some(agent) => {
            next.agent_id = Some(agent.to_string());
            next.session_id = None;
        }
        None => {}
    }
    next.attempt = 0;
    next.rework_rounds = 0;
    if to_agent.is_some() {
        next.result_summary = None;
    }
    next.error = None;
    next.attention = Attention::None;
    next.suspected_stuck = false;
    next.stuck_since = None;
    next.lease_token = None;
    next.lease_at = None;
    next.last_progress_at = None;
    next.started_at = None;
    next.finished_at = None;
    next.updated_at = now;
    next.recent_progress = Vec::new();
    next.executor_model = None;
    next
}

/// 步骤会话的聚合会话在列表里、会话头上显示的标题。
pub(crate) fn step_title(task: &Task, step: &Step) -> String {
    format!("{} {}", task.title, step.label())
}
