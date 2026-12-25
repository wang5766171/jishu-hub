//! 事件吸收：在册会话上来了一个事件，把它记进运行态（[`Runtime::absorb`]）——执行者的审批 / 追问卡
//! 由指挥台接管并交给巡检去路由；人提前点的打断这时候把中止排给巡检；分派者答完的那一轮按提问的号
//! 找到等回音的那一份记录，把回音交出去（引擎已经不等的那一轮按人在说话的轮次收尾）。
//! 事件门 `service.rs` 的 `on_events` 对每条事件调它；只改内存，返回值说明这件事还要不要放行给界面、
//! 要不要叫醒巡检。
//!
//! 从 `service.rs` 搬过来的，函数体原样（收尾项 D20，纯重构）。状态还在原来的结构体里（`Runtime` 的
//! `sessions` / `pending_dispatch` / `work`，判定结果 `Absorbed` 的定义也在 `service.rs`）；按轮次收放
//! 的追踪在 `launcher.rs` 的 `TurnTracker`。

use super::*;

impl Runtime {
    /// 键对应的在册键：本身就是，或者是它的别名。不在册返回 `None`。
    pub(in crate::command_center) fn canonical_key(&self, key: &str) -> Option<String> {
        if self.sessions.contains_key(key) {
            return Some(key.to_string());
        }
        self.aliases
            .get(key)
            .filter(|c| self.sessions.contains_key(*c))
            .cloned()
    }

    /// 把一个事件吸收进运行态。返回值说明这件事要不要继续放行给界面、要不要
    /// 叫醒巡检。
    pub(super) fn absorb(
        &mut self,
        canonical: &str,
        arriving: &str,
        ev: TapEvent,
        now: i64,
    ) -> Absorbed {
        if matches!(
            ev,
            TapEvent::ApprovalRequest { .. } | TapEvent::InteractionRequest { .. }
        ) {
            let Some(tracked) = self.sessions.get_mut(canonical) else {
                return Absorbed::pass(ev);
            };
            if tracked.role != Role::Executor {
                // 主会话在引擎问它的那一轮里出了提问卡（v0.10.3 需求2 后半，走查修复 B1）：放行给界面之前
                // 先在这一轮的追踪上记一笔——「问过且答了」按请求号配对（用户答上来那一刻
                // `note_interaction_answered` 销号），不靠「超时那一刻卡还挂着」推断。审批卡不算：
                // 那是主会话自己的工具要权限，不是它把事带到用户面前。
                if tracked.role == Role::Dispatcher {
                    if let TapEvent::InteractionRequest { request_key, .. } = &ev {
                        tracked.turn.note_question(request_key);
                    }
                }
                return Absorbed::pass(ev);
            }
            let Some(step_id) = tracked.step_id.clone() else {
                return Absorbed::pass(ev);
            };
            // 请求同样是「这一轮已经在跑」的证据（S5）：记一笔，好让之后的打断
            // 立刻送达；但它不是进展，不刷新最近进展时刻。
            tracked.turn.events_seen += 1;
            // S5：人在这一轮出声之前就点了打断——现在把中止送出去（由巡检发出）。
            // 步骤早已停下，这张卡指挥台不再接管：放行给会话页，免得中止没送到时
            // 执行者干等一张不会出现的卡。
            if tracked.turn.abort_pending {
                tracked.take_deferred_abort();
                self.work.push_back(Work::AbortTurn {
                    key: canonical.to_string(),
                });
                return Absorbed {
                    ev: Some(ev),
                    wake: true,
                    settled: false,
                };
            }
            // 步骤已停、这条追踪只是等这一轮收场（B2-R5，`interrupt_step` 留下的）：它名下再到的
            // 请求不再由指挥台接管，照常给会话页——这一轮正在被停下，请求随步骤一起作废了。
            if tracked.hands_off {
                return Absorbed::pass(ev);
            }
            return match NewRequest::take(ev, arriving, &step_id) {
                Some(incoming) => {
                    // 已被指挥台接管：不再放行，并叫醒巡检来路由它。
                    let _ = self.request_tx.send(incoming);
                    Absorbed {
                        ev: None,
                        wake: true,
                        settled: false,
                    }
                }
                // `take` 只对这两类事件返回 `None`，而外层已经筛过，走不到这里。
                None => Absorbed {
                    ev: None,
                    wake: false,
                    settled: false,
                },
            };
        }
        // S5：人在回合开始之前就要求打断——回合现在有动静了，把中止送过去。
        let abort_now = self
            .sessions
            .get_mut(canonical)
            .is_some_and(Tracked::take_deferred_abort);
        if abort_now {
            self.work.push_back(Work::AbortTurn {
                key: canonical.to_string(),
            });
        }
        let (signal, task_id, step_id, asked_by) = {
            let Some(tracked) = self.sessions.get_mut(canonical) else {
                return Absorbed::pass(ev);
            };
            let signal = tracked.absorb_turn(&ev, now);
            (
                signal,
                tracked.task_id.clone(),
                tracked.step_id.clone(),
                tracked.ask,
            )
        };
        let mut wake = abort_now;
        let mut settled = false;
        match signal {
            TurnSignal::None => {}
            TurnSignal::DispatcherDone(reply) => {
                settled = true;
                // 这一轮是哪一次提问发起的，就只有那一次提问的等待记录归它收（按号相认，不看「此刻追踪的
                // 是哪一轮」——v0.10.1 需求4 评审修复：上一轮迟到的收场落在换过的追踪上，取走的是新一轮的
                // 记录）。等着回音的记录：有人正等着这一轮的回音就交给它；引擎已经超时、不再等的那一轮到这时
                // 才结束：回音没人收，丢掉；超时之后人要是已经在这一轮里说了话，按人的那一轮收尾（还发言权、
                // 看它有没有要引擎做的事），不能把人的这一轮当成那一次已作废的提问吞掉。
                let own = asked_by.is_some_and(|seq| {
                    self.pending_dispatch
                        .get(&task_id)
                        .is_some_and(|pending| pending.seq == seq)
                });
                let pending = own
                    .then(|| self.pending_dispatch.remove(&task_id))
                    .flatten();
                // 「问过且答了」在收场这一刻从这一轮的追踪上取（走查修复 B1）：回音回来再读追踪的话，
                // 排在后面的用户话可能已经换了新的一轮。
                let asked_and_answered = self
                    .sessions
                    .get(canonical)
                    .is_some_and(|tracked| tracked.turn.asked_and_answered());
                match pending {
                    Some(pending) => {
                        if !pending.timed_out {
                            let _ = pending.tx.send(DispatcherReply {
                                text: reply.clone(),
                                asked_and_answered,
                            });
                            // 引擎自己问它的轮次用不上动作（回答是整段 JSON）。工具那头在这种轮次里本来就回绝（见
                            // `record_lead_tool_action`），这里再把可能在册的清掉，别留给下一轮。
                            if let Some(tracked) = self.sessions.get_mut(canonical) {
                                tracked.clear_tool_actions();
                            }
                        } else if self.lead_turns.remove(&task_id).is_some() {
                            let tool_actions = self
                                .sessions
                                .get_mut(canonical)
                                .map(|tracked| std::mem::take(&mut tracked.tool_actions))
                                .unwrap_or_default();
                            self.work.push_back(Work::LeadReplied {
                                task_id,
                                reply,
                                tool_actions,
                            });
                            wake = true;
                        }
                    }
                    None => {
                        // 不是任何一次等着回音的提问自己的那一轮（人在说话的那一轮，或者迟到的旧一轮）：别人正在等
                        // 的记录不动它；引擎已经不等的那一份随手撤掉——它等的就是这个会话上一轮收场。
                        if self
                            .pending_dispatch
                            .get(&task_id)
                            .is_some_and(|pending| pending.timed_out)
                        {
                            self.pending_dispatch.remove(&task_id);
                        }
                        self.lead_turns.remove(&task_id);
                        let tool_actions = self
                            .sessions
                            .get_mut(canonical)
                            .map(|tracked| std::mem::take(&mut tracked.tool_actions))
                            .unwrap_or_default();
                        self.work.push_back(Work::LeadReplied {
                            task_id,
                            reply,
                            tool_actions,
                        });
                        wake = true;
                    }
                }
            }
            TurnSignal::Resolved(native_id) => {
                if native_id != canonical {
                    self.aliases
                        .insert(native_id.clone(), canonical.to_string());
                }
                self.work.push_back(Work::PersistAlias {
                    key: native_id,
                    task_id,
                    step_id,
                });
                wake = true;
            }
        }
        Absorbed {
            ev: Some(ev),
            wake,
            settled,
        }
    }
}
