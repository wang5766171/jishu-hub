//! 任务级操作与人的介入：取消任务、打断、推进、重试、跳过，和它们共用的落库小件（作废请求、让一步退出指挥台）。
//!
//! v0.10.1 需求4 L5：从 `mod.rs` 拆出，只搬位置、不改逻辑。

use std::sync::Arc;

use super::engine::{executor_agent, new_token, settled_step, step_event};
use super::launcher::Role;
use super::model::*;
use super::plan_build::close_step_requests;
use super::{prompts, CommandCenterService};

impl CommandCenterService {
    /// 取消任务：中止执行中的回合（尽力而为），未到终态的步骤全部转「已取消」，
    /// 未完结的请求作废。之后这个任务的会话不再归指挥台管。
    pub async fn cancel_task(self: &Arc<Self>, task_id: &str) -> Result<(), String> {
        let now = self.now();
        let event = NewEvent::new(
            task_id,
            None,
            "task_cancelled",
            "任务已取消，执行中的步骤已中止".to_string(),
            None,
            now,
        );
        // 先把终态一步落库（D1）：步骤、请求、任务行、时间线在一个事务里。落库之后
        // 任务不再有任何活着的步骤——并发的方案落地会被比较挡下，巡检也不会再拉起。
        let wanted = task_id.to_string();
        let cancelled = self
            .db(move |s| s.cancel_task(&wanted, &event, now))
            .await?;
        let Some(cancelled) = cancelled else {
            return Ok(()); // 已经取消了（并发点了两次）
        };
        // 再做副作用：按追踪表中止这个任务名下的执行者回合（落库前刚拉起的也在表里）。
        self.abort_task_turns(task_id).await;
        self.emit_event(&cancelled.event);
        self.forget_task(
            task_id,
            &cancelled.cancelled_steps,
            &cancelled.closed_requests,
        );
        Ok(())
    }

    /// 中止一个任务名下所有还在追踪的执行者回合（尽力而为）。
    pub(super) async fn abort_task_turns(&self, task_id: &str) {
        let keys: Vec<String> = {
            let rt = self.lock_rt();
            rt.sessions
                .iter()
                .filter(|(_, t)| t.task_id == task_id && t.role == Role::Executor)
                .map(|(k, _)| k.clone())
                .collect()
        };
        for key in keys {
            self.mark_abort_requested(&key);
            let _ = self.launcher.abort(key).await;
        }
    }

    /// 打断：中止该会话当前回合，步骤转「已打断」，已有产出保留（D2 / §3.5）。
    pub async fn interrupt_step(self: &Arc<Self>, step_id: &str) -> Result<Step, String> {
        let wanted = step_id.to_string();
        let step = self.db(move |s| s.get_step(&wanted)).await?;
        if step.status != StepStatus::Running {
            return Err(format!(
                "只有执行中的步骤可以打断（现在是「{}」）",
                step.status.label()
            ));
        }
        // S5：回合还没产出任何事件（指令还在路上、会话只是预登记）时中止送不到。
        // 那就把「要打断」记在追踪上，回合一有动静再送；在那之前这条追踪不能撤。
        let mut deferred = false;
        let notified = match self.tracked_key_for_step(&step.id) {
            Some(key) if self.turn_has_started(&key) == Some(false) => {
                self.defer_abort(&key);
                deferred = true;
                true
            }
            Some(key) => {
                self.mark_abort_requested(&key);
                self.launcher.abort(key).await.is_ok()
            }
            None => true,
        };
        let now = self.now();
        let mut next = settled_step(&step, StepStatus::Interrupted, Attention::None, now);
        next.error = None;
        let text = if deferred {
            format!(
                "已打断{}，已有产出保留，可推进或重试（这一轮还在启动，一有动静就会停下）",
                step.label()
            )
        } else if notified {
            format!("已打断{}，已有产出保留，可推进或重试", step.label())
        } else {
            format!(
                "已打断{}（没能通知执行者停下，它这一轮可能还在跑），已有产出保留，可推进或重试",
                step.label()
            )
        };
        let event = step_event(&next, "step_interrupted", text, now);
        self.write_step_and_event(&next, event).await?;
        self.retire_step(&step.id, "步骤已打断，请求作废", now, deferred)
            .await;
        Ok(next)
    }

    /// 推进：往执行者会话补一句话。回合进行中走引导插话；否则作为新一轮发送。
    /// 步骤回到运行中，注意标记清掉，尝试次数不变。
    pub async fn advance_step(
        self: &Arc<Self>,
        step_id: &str,
        message: &str,
    ) -> Result<Step, String> {
        let message = message.trim();
        if message.is_empty() {
            return Err("推进时要写一句话".to_string());
        }
        let wanted = step_id.to_string();
        let (step, task) = self.db(move |s| s.get_step_with_task(&wanted)).await?;
        let now = self.now();
        let agent_id = executor_agent(&step, &task);
        match step.status {
            StepStatus::Running => {
                let live_key = self
                    .tracked_key_for_step(&step.id)
                    .filter(|key| self.turn_active(key));
                let is_live = live_key.is_some();
                let sent = match live_key {
                    Some(key) => self.launcher.steer(key, message.to_string()).await,
                    None => {
                        self.launch_turn(
                            &step,
                            &agent_id,
                            prompts::follow_up_prompt(&step, message),
                        )
                        .await
                    }
                };
                sent.map_err(|e| {
                    format!("没能把这句话送到执行者：{}", truncate_chars(e.trim(), 300))
                })?;
                // 没有进行中的回合时这句话是作为新一轮发出的：排定的自动重试作废，
                // 免得稍后又发一遍。
                if !is_live {
                    self.set_retrying(&step.id, false);
                }
                let mut next = step.clone();
                if next.attention == Attention::Stuck {
                    next.attention = Attention::None;
                }
                next.suspected_stuck = false;
                next.stuck_since = None;
                next.last_progress_at = Some(now);
                next.updated_at = now;
                let event = step_event(
                    &next,
                    "step_advanced",
                    format!("已向执行中的{}补了一句话：{message}", step.label()),
                    now,
                );
                self.write_step_and_event(&next, event).await?;
                Ok(next)
            }
            StepStatus::Interrupted | StepStatus::Failed | StepStatus::Blocked => {
                let mut next = step.clone();
                next.status = StepStatus::Running;
                next.attention = Attention::None;
                next.suspected_stuck = false;
                next.stuck_since = None;
                next.lease_token = Some(new_token());
                next.lease_at = Some(now);
                next.started_at = step.started_at.or(Some(now));
                next.last_progress_at = Some(now);
                next.error = None;
                next.finished_at = None;
                next.updated_at = now;
                // 先落库再拉起；拉不起来就退回原状态，不留下「运行中却没人跑」的步骤。
                let stored = next.clone();
                self.db(move |s| s.update_step(&stored)).await?;
                self.set_retrying(&step.id, false);
                let prompt = prompts::follow_up_prompt(&next, message);
                if let Err(e) = self.launch_turn(&next, &agent_id, prompt).await {
                    let original = step.clone();
                    let _ = self.db(move |s| s.update_step(&original)).await;
                    return Err(format!("没能推进：{}", truncate_chars(e.trim(), 300)));
                }
                let event = step_event(
                    &next,
                    "step_advanced",
                    format!("已推进{}：{message}", step.label()),
                    now,
                );
                let _ = self.push_event(event).await?;
                Ok(next)
            }
            StepStatus::Queued | StepStatus::Ready => {
                Err("这个步骤还没开始执行，不需要推进".to_string())
            }
            other => Err(format!("这个步骤已经「{}」，不能再推进", other.label())),
        }
    }

    /// 重试：步骤重新排队（回到就绪），马上重新执行；尝试与返工计数清零。
    pub async fn retry_step(self: &Arc<Self>, step_id: &str) -> Result<Step, String> {
        let wanted = step_id.to_string();
        let step = self.db(move |s| s.get_step(&wanted)).await?;
        match step.status {
            StepStatus::Failed | StepStatus::Interrupted | StepStatus::Blocked => {}
            other => {
                return Err(format!(
                    "只有失败、已打断或受阻的步骤可以重试（现在是「{}」）",
                    other.label()
                ))
            }
        }
        let now = self.now();
        let mut next = step.clone();
        next.status = StepStatus::Ready;
        next.attention = Attention::None;
        next.suspected_stuck = false;
        next.stuck_since = None;
        next.lease_token = None;
        next.lease_at = None;
        next.started_at = None;
        next.last_progress_at = None;
        next.attempt = 0;
        next.rework_rounds = 0;
        next.error = None;
        next.finished_at = None;
        next.updated_at = now;
        let event = step_event(
            &next,
            "step_requeued",
            format!("已重新排队{}，马上重新执行", step.label()),
            now,
        );
        self.write_step_and_event(&next, event).await?;
        self.set_retrying(&step.id, false);
        self.tick().await;
        let again = step.id.clone();
        self.db(move |s| s.get_step(&again)).await
    }

    /// 跳过：步骤不再执行；依赖它的步骤会标「受阻」等人处理。
    pub async fn skip_step(self: &Arc<Self>, step_id: &str) -> Result<Step, String> {
        let wanted = step_id.to_string();
        let step = self.db(move |s| s.get_step(&wanted)).await?;
        match step.status {
            StepStatus::Completed | StepStatus::Skipped | StepStatus::Cancelled => {
                return Err(format!(
                    "这个步骤已经「{}」，不能再跳过",
                    step.status.label()
                ))
            }
            _ => {}
        }
        if step.status == StepStatus::Running {
            if let Some(key) = self.tracked_key_for_step(&step.id) {
                self.mark_abort_requested(&key);
                let _ = self.launcher.abort(key).await;
            }
        }
        let now = self.now();
        let mut next = settled_step(&step, StepStatus::Skipped, Attention::None, now);
        next.error = None;
        let event = step_event(
            &next,
            "step_skipped",
            format!("已跳过{}", step.label()),
            now,
        );
        self.write_step_and_event(&next, event).await?;
        self.retire_step(&step.id, "步骤已跳过，请求作废", now, false)
            .await;
        Ok(next)
    }

    /// 写回步骤（不带租约条件——这是人的直接操作）并追加一条时间线。
    pub(super) async fn write_step_and_event(&self, step: &Step, event: NewEvent) -> Result<(), String> {
        let stored = step.clone();
        let written = self
            .db(move |s| {
                s.update_step(&stored)?;
                s.add_event(&event)
            })
            .await?;
        if let Some(written) = written {
            self.emit_event(&written);
        }
        Ok(())
    }

    /// 步骤被人停下（打断 / 跳过）之后：作废它名下未完结的请求，取消排定的自动
    /// 重试和「重启后重新执行」的标记，并停止追踪它的会话——除非 `keep_session`：S5 的
    /// 延迟打断还要靠这条追踪把中止送到一个尚未开始的回合，等回合结束由巡检撤掉。
    pub(super) async fn retire_step(&self, step_id: &str, reason: &str, now: i64, keep_session: bool) {
        let closed = {
            let step_id = step_id.to_string();
            let reason = reason.to_string();
            self.db(move |s| close_step_requests(s, &step_id, &reason, now))
                .await
        }
        .unwrap_or_default();
        if !keep_session {
            self.untrack_step(step_id);
        }
        self.set_retrying(step_id, false);
        self.take_restart_retry(step_id);
        self.forget_requests(&closed);
    }

    /// 请求作废 / 结束之后：清掉内存里的占位、计数与内容。
    pub(super) fn forget_requests(&self, request_ids: &[String]) {
        let mut rt = self.lock_rt();
        for id in request_ids {
            rt.in_flight_requests.remove(id);
            rt.request_attempts.remove(id);
            rt.resolve_attempts.remove(id);
            rt.request_meta.remove(id);
        }
    }

    /// 任务结束：它的会话、等待中的分派者回音、排定的自动重试、重启后重新执行的标记都不再
    /// 归指挥台管。
    pub(super) fn forget_task(&self, task_id: &str, step_ids: &[String], request_ids: &[String]) {
        {
            let mut rt = self.lock_rt();
            let keys: Vec<String> = rt
                .sessions
                .iter()
                .filter(|(_, t)| t.task_id == task_id)
                .map(|(k, _)| k.clone())
                .collect();
            for key in &keys {
                rt.sessions.remove(key);
            }
            let alive: Vec<String> = rt.sessions.keys().cloned().collect();
            rt.aliases.retain(|_, target| alive.contains(target));
            rt.pending_dispatch.remove(task_id);
            for step_id in step_ids {
                rt.retrying.remove(step_id);
                rt.restart_retries.remove(step_id);
            }
        }
        // 人在分派者会话里说话的那一轮还攥着发言权（`begin_lead_turn`）：它的归还只靠引擎看见
        // 「分派者这一轮结束了」，可上面已经把这条会话从引擎的视野里撤掉——不在这里还，之后这个
        // 任务里再发话、安排下一批都在等一块永远拿不到的牌子（收口批评审 R-A P1-2）。
        self.release_lead_turn(task_id);
        self.forget_requests(request_ids);
    }
}
