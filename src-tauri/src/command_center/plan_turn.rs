//! 出方案的轮次在**引擎不等它之后**的两件事（v0.10.1 需求4 L3 / L4）：
//!
//! - **超时之后**：引擎不再等那一轮，可它还在跑。等回音的记录留到它结束（`launcher.rs`），
//!   事件门照「出方案轮次」对待这个会话——余下的文字不发给界面。会话页上方那条分隔线（「正在出方案…」）
//!   这时改个说法（[`CommandCenterService::take_plan_turn_retitle`]、
//!   [`CommandCenterService::plan_turn_title`]），时间线上另有一句写明等了多久、接下来人能做什么
//!   （`mod.rs` 的 `dispatch_gave_up`）。
//! - **「没拿到方案」之后重新出方案**：没有方案的任务停在「需要你处理」，人可以重试
//!   （[`CommandCenterService::retry_plan`]）、调整方案（[`CommandCenterService::replan_task`]）或取消任务；
//!   走完的任务可以再安排一批（[`CommandCenterService::add_batch`]）。这时上一轮可能还没停（超时之后引擎
//!   没中止它）——人点了，就按人的这个决定先把那一轮停下（[`CommandCenterService::supersede_stale_plan_turn`]），
//!   再重新请分派者；人没有点，引擎不碰它。
//!
//! 停下之后新一轮发不发得出去，不在这里定：引擎问分派者的每一条路都从 `ask_dispatcher_holding` 出去，
//! 那里保证**上一轮没收场就不发**（等，等不到就照一次没问成报回来）。不这样的话，上一轮迟到的收场会落在
//! 已经换成新一轮的追踪上，被当成新一轮的收场——人点的是重试，任务却被打回「你点了停止」
//! （v0.10.1 需求4 评审修复，D-P1-1）。
//!
//! 引擎自己从不中止任何回合（中止只来自人与分派者的明确决定）：这里停下的是**人要重新出方案**时顶掉的那一次。

use std::sync::Arc;

use super::batch::DispatchJob;
use super::launcher::Role;
use super::model::*;
use super::service::CommandCenterService;
use super::talk;

/// 时间线事件：人要重新出方案，主智能体上一轮没答完的那一轮还在跑，引擎替人把它先停下。
pub(super) const PLAN_TURN_STOPPED_EVENT: &str = "plan_turn_stopped";

impl CommandCenterService {
    /// 出方案轮次**超时之后**头一批事件过门时调用（事件门）：返回要排在最前面发给界面的、改了说法的那条
    /// 分隔线（[`talk::plan_turn_timeout_title`]），同一轮只给一次。不是超时的那一轮、或者已经给过 → `None`。
    /// 必须立刻返回：只改内存。
    ///
    /// 只能搭事件的车：超时那一刻没有事件可搭，这一条要等那一轮再有点动静才发得出去；页面后来才接上这条流的，
    /// 由 [`Self::plan_turn_title`] 直接问到新说法。
    pub fn take_plan_turn_retitle(
        &self,
        session_key: &str,
    ) -> Option<crate::agent::normalized::NormalizedEvent> {
        let mut rt = self.lock_rt();
        let task_id = rt
            .canonical_key(session_key)
            .and_then(|key| rt.sessions.get(&key))
            .filter(|t| t.role == Role::Dispatcher)
            .map(|t| t.task_id.clone())?;
        let pending = rt.pending_dispatch.get_mut(&task_id)?;
        if !pending.timed_out || pending.retitled {
            return None;
        }
        // 改口的说法按身份认（等回音记录里的 kind → LeadIdentity；不是出方案的轮次没有说法）。
        let title = crate::command_center::identity::LeadIdentity::engine(&pending.kind)
            .plan_timeout_title()?;
        pending.retitled = true;
        Some(crate::agent::normalized::NormalizedEvent::PhaseDivider {
            phase: talk::PLAN_TURN_PHASE.to_string(),
            title: title.to_string(),
        })
    }

    /// 「没拿到方案」之后重试（v0.10.1 需求4 L3 / L4）：还没有方案的任务重新请分派者出方案。
    ///
    /// 只对**还没有方案**的任务有意义：已经有步骤的用「重新分派」。先做状态的「比较再换」（任务转回
    /// 「分派中」，它此刻不在转来的那个状态就什么都不做）——两个重试挤在一起时，只有先换成的那个往下走，
    /// 后到的那个不碰任何一轮。走下去的这个才按人的决定停掉上一轮，然后和新任务同一条路出方案
    /// （[`CommandCenterService::run_dispatch`]）。出方案失败的原因照旧经时间线与事件出口通知。
    pub async fn retry_plan(self: &Arc<Self>, task_id: &str) -> Result<Task, String> {
        let loaded = self
            .db({
                let task_id = task_id.to_string();
                move |s| {
                    let task = s.get_task(&task_id)?;
                    let steps = s.list_steps(&task_id)?;
                    Ok((task, steps))
                }
            })
            .await?;
        let (task, steps) = loaded;
        if !steps.is_empty() {
            return Err("这个任务已经有方案了；要调整请用「重新分派」".to_string());
        }
        match task.status {
            TaskStatus::Cancelled => return Err("任务已取消，不能再出方案".to_string()),
            TaskStatus::Done => return Err(format!("{ERR_TASK_DONE}任务已完成，不能再出方案")),
            TaskStatus::Dispatching => return Err("正在出方案，不用重试".to_string()),
            _ => {}
        }
        let now = self.now();
        let seen = task.status;
        let mut next = task.clone();
        next.status = TaskStatus::Dispatching;
        next.updated_at = now;
        let event = NewEvent::new(
            &next.id,
            None,
            "plan_retry_requested",
            "已重试，正在重新请分派者出方案".to_string(),
            None,
            now,
        );
        let stored = next.clone();
        let written = self
            .db(move |s| s.transition_task(&stored, &[seen], Some(&event)))
            .await?;
        let Some(written) = written else {
            // 没换成：多半是另一个重试抢先了（任务已经在「分派中」）。
            let id = task.id.clone();
            let current = self.db(move |s| s.task_status(&id)).await;
            return Err(match current {
                Ok(Some(TaskStatus::Dispatching)) => "正在出方案，不用重试".to_string(),
                _ => self.landing_refused(&task.id, "这次重试").await,
            });
        };
        self.emit_event(&written);
        self.supersede_stale_plan_turn(&task.id).await;
        self.clone()
            .run_dispatch(task.id.clone(), DispatchJob::Initial, None)
            .await
    }

    /// 人要重新出方案（重试、调整方案、安排下一批）：主智能体上一轮没答完的那一轮还在跑的话，按人的这个
    /// 决定先把它停下——不停的话新一轮发不进去（还在跑的会话收不了新的一轮）。真送出了中止就写一条时间线：
    /// 引擎替人中止了一轮，得让人知道。
    ///
    /// 只停**引擎问的、引擎已经不等了**的那一轮。人正说到一半的那一轮、另一次提问正等着回音的那一轮都不碰。
    /// 停下之后那一轮多半不是立刻收场：新一轮等不等得到它收场，由 `ask_dispatcher_holding` 定。
    pub(super) async fn supersede_stale_plan_turn(&self, task_id: &str) {
        let Some(key) = self.abandoned_ask_turn(task_id) else {
            return;
        };
        if self.launcher.abort(key).await.is_err() {
            return;
        }
        let _ = self
            .push_event(NewEvent::new(
                task_id,
                None,
                PLAN_TURN_STOPPED_EVENT,
                "主智能体上一轮没答完的那一轮还在跑，先把它停下".to_string(),
                None,
                self.now(),
            ))
            .await;
    }

    /// 这个任务的分派者会话上，引擎问的、已经不等它了、可还在跑的那一轮：认出它、顺手记下「是引擎这边要求
    /// 停的」（随后到的回合结束才不会被当成意外）——两件事在同一次持锁里做，中间不会有人把这条追踪换成别的
    /// 轮次。返回能通知运行时停下的键；没有 → `None`。
    fn abandoned_ask_turn(&self, task_id: &str) -> Option<String> {
        let mut rt = self.lock_rt();
        let key = rt
            .sessions
            .iter()
            .find(|(_, t)| {
                t.role == Role::Dispatcher
                    && t.task_id == task_id
                    && t.step_id.is_none()
                    && t.turn.active
                    && t.turn.end.is_none()
                    && t.turn_has_started()
                    // 是引擎问的（有号），而且没有谁在等它的回音（那次提问已经超时 / 结束了）。
                    && t.ask.is_some_and(|seq| {
                        !rt.pending_dispatch
                            .get(task_id)
                            .is_some_and(|pending| pending.seq == seq && !pending.timed_out)
                    })
            })
            .map(|(key, _)| key.clone())?;
        let tracked = rt.sessions.get_mut(&key)?;
        tracked.turn.abort_requested = true;
        Some(
            tracked
                .native_id
                .clone()
                .or_else(|| tracked.pending_key.clone())
                .unwrap_or(key),
        )
    }
}
