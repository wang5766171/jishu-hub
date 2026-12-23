//! 主会话的排队消息（v0.10.2 需求15 批次02）：引擎问着分派者的那一轮还活着时，人在主会话里说的话
//! 先排进这个任务的待发队列，那一轮收场时按「用户在主会话里说话」的正常路径送出去。
//!
//! 从 `service.rs` 搬过来的，函数体原样（收尾项 D20，纯重构）。状态还在原来的结构体里：
//! `CommandCenterService::lead_message_sender`（接入层交来的发送办法）和 `Runtime::lead_pending_messages`
//! （按任务号排的话）；任务取消时丢队列的地方在 `step_ops.rs` 的 `cancel_task`。

use super::*;

impl CommandCenterService {
    /// 告诉引擎「怎么把一句排队的话按用户的正常路径送进主会话」（接入层建服务之后调用，
    /// v0.10.2 需求15 批次02，02 的 17.4 / E48）：那一轮收场时待发队列靠它冲出去。发送办法
    /// 必须立刻返回——IO 自己起任务做（事件门在收场的路上调它，不做 IO）。
    pub fn set_lead_message_sender(&self, sender: LeadMessageSender) {
        *self
            .lead_message_sender
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(sender);
    }

    /// 把待发的话交给接入层交来的发送办法（[`Self::set_lead_message_sender`]）。没交 = 送不出去，
    /// 记日志（引擎内部的事，不丢给界面）。
    pub(in crate::command_center) fn send_lead_messages(
        &self,
        task_id: &str,
        messages: Vec<String>,
    ) {
        if messages.is_empty() {
            return;
        }
        let sender = self
            .lead_message_sender
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        match sender {
            Some(sender) => {
                for message in messages {
                    sender(task_id, &message);
                }
            }
            None => log::warn!(
                "[command-center] 任务 {task_id} 有 {} 句在主会话里排队的话要送，但接入层没有交发送的办法",
                messages.len()
            ),
        }
    }

    /// 引擎问分派者的那一轮收场了：把这个任务排队的话按「用户在主会话里说话」的正常路径送出去
    /// （02 的 17.4 / E48）。只动内存（取队列）+ 调接入层的发送办法（它自己起任务做 IO）。
    pub(in crate::command_center) fn flush_lead_pending(&self, task_id: &str) {
        let drained = self
            .lock_rt()
            .lead_pending_messages
            .remove(task_id)
            .unwrap_or_default();
        self.send_lead_messages(task_id, drained);
    }

    /// 人在主会话里点了「引导」（`chat.rs` 的 `steer_chat`）先问这里（v0.10.2 需求15 批次02，
    /// 02 的 17.4 / E48）：这个会话若是某个任务的分派者会话、而且引擎问着的那一轮还活着，这句话
    /// 不能转发给运行时——一转出去那一轮的收场就被搅了（运行时收不到收场，引擎等的结果一直
    /// 扣着直到超时）。排进这个任务的待发队列，那一轮收场时送出去（[`Self::flush_lead_pending`]）；
    /// 任务取消时丢弃并记时间线（`step_ops.rs` 的 `cancel_task`）。返回给前端的回执带
    /// [`LEAD_ENGINE_TURN_PREFIX`] 前缀，意思是「已排队，等主会话出完方案再送」。别的情况
    /// （不是分派者会话、引擎没在问）返回 `None`，照旧转发。
    pub fn queue_lead_steer(&self, session_key: &str, message: &str) -> Option<String> {
        let mut rt = self.lock_rt();
        let task_id = rt
            .canonical_key(session_key)
            .and_then(|key| rt.sessions.get(&key))
            .filter(|tracked| tracked.role == Role::Dispatcher)
            .filter(|tracked| rt.pending_dispatch.contains_key(&tracked.task_id))
            .map(|tracked| tracked.task_id.clone())?;
        rt.lead_pending_messages
            .entry(task_id)
            .or_default()
            .push(message.to_string());
        Some(format!(
            "{LEAD_ENGINE_TURN_PREFIX} 分派者正被引擎调用（出方案 / 复核 / 处置），\
             这句话已经排队，等那一轮结束就发出去。"
        ))
    }

    /// 主会话此刻忙不忙（只读内存；`commands::command_center` 的 `command_center_lead_busy`
    /// 用它给前端显示「正在出方案 / 调整方案，你的话已排队」）：引擎问着的那一轮活着吗、
    /// 是哪一种、排队等送的话有几句。
    pub fn lead_busy(&self, task_id: &str) -> LeadBusy {
        let rt = self.lock_rt();
        let pending = rt.pending_dispatch.get(task_id);
        LeadBusy {
            busy: pending.is_some(),
            kind: pending.map(|p| p.kind.clone()),
            timed_out: pending.is_some_and(|p| p.timed_out),
            queued_messages: rt.lead_pending_messages.get(task_id).map_or(0, Vec::len),
        }
    }
}
