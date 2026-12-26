//! 在册会话的簿记：哪些执行者 / 分派者会话在册（临时键、别名、真实会话号），每一步的轮次号、
//! 等回音的提问、提前点的打断、交接标记、自动重试的排定，以及给引擎和界面看的只读快照。
//! 登记（`track` / `track_ask`）和撤销（`untrack_step` / `drop_session`）都在这里；事件门
//! `service.rs` 的 `on_events` 和巡检 `tick.rs` 调它们。
//!
//! 从 `service.rs` 搬过来的，函数体原样（收尾项 D20，纯重构）。状态还在原来的结构体里（`Runtime` 的
//! `sessions` / `aliases` / `pending_dispatch` / `continuations` / `retrying`）。

use super::*;

impl CommandCenterService {
    /// 测试用：这个任务此刻等着回音的那一次提问——它的号、是不是引擎已经不等的了；没有在等的 → `None`。
    #[cfg(test)]
    pub fn waiting_ask(&self, task_id: &str) -> Option<(u64, bool)> {
        let rt = self.lock_rt();
        rt.pending_dispatch
            .get(task_id)
            .map(|pending| (pending.seq, pending.timed_out))
    }

    /// 测试用：引擎到这一刻一共发出过几个「问分派者」的号（一次提问一个；上一轮没收场、根本没发出去的
    /// 那些不占号）。
    #[cfg(test)]
    pub fn asks_ever(&self) -> u64 {
        self.lock_rt().next_ask_seq
    }

    /// 某个任务有没有在册的分派者会话；有就返回能继续对话的会话号。
    pub(in crate::command_center) fn dispatcher_session(&self, task_id: &str) -> Option<String> {
        let rt = self.lock_rt();
        rt.sessions
            .values()
            .find(|t| t.role == Role::Dispatcher && t.task_id == task_id && t.step_id.is_none())
            .and_then(|t| t.native_id.clone().or_else(|| t.pending_key.clone()))
    }

    /// 每个任务一把分派者锁。
    pub fn dispatcher_lock(&self, task_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.lock_rt()
            .dispatcher_locks
            .entry(task_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    /// 登记一个要追踪的会话并从新一轮开始计。执行者会话一个步骤只留一份
    /// 追踪（旧的键一并清掉）。`native` 为真表示 `key` 就是真实会话号。
    pub(in crate::command_center) fn track(
        &self,
        key: &str,
        task_id: &str,
        step_id: Option<&str>,
        role: Role,
        native: bool,
    ) {
        self.track_ask(key, task_id, step_id, role, native, None);
    }

    /// 同 [`Self::track`]；`ask` 是这一次「问分派者」的号（[`Runtime::next_ask_seq`]）：这一条追踪就是
    /// 那次提问装上的，它的收场只认那次提问的等待记录。别的来路（人在说话、只是登记待用）传 `None`。
    pub(in crate::command_center) fn track_ask(
        &self,
        key: &str,
        task_id: &str,
        step_id: Option<&str>,
        role: Role,
        native: bool,
        ask: Option<u64>,
    ) {
        let now = self.now();
        let mut rt = self.lock_rt();
        // 换轮之前先看一眼：这一步名下有没有旧一轮刚收场、或被要求中止过（B2-R5）。有，新一轮
        // 就要防它的迟到收场——那一轮被停掉后收场事件才到，落在还没攒下产出的新一轮头上，会被
        // 当成新一轮的结局（`launcher.rs` 吞掉它）。头一轮没有「旧一轮」，不带标记的「中止」照常
        // 是自己的收场（比如进程被关停时运行时补位的那一条，CU-F2）。
        let follows_ended_turn = role == Role::Executor
            && step_id.is_some_and(|id| {
                rt.sessions.values().any(|t| {
                    t.role == Role::Executor
                        && t.step_id.as_deref() == Some(id)
                        && (t.turn.end.is_some() || t.turn.abort_requested)
                })
            });
        if let Some(step_id) = step_id.filter(|_| role == Role::Executor) {
            remove_step_sessions(&mut rt, step_id);
        }
        // 每一轮自己的号：旧一轮的迟到收场靠它认出来丢弃（B2-R5）。
        let seq = rt.next_turn_seq;
        rt.next_turn_seq += 1;
        let turn = TurnTracker::fresh(now, seq, follows_ended_turn);
        // 这个键若是某个在册会话的别名，就写回那份追踪，不另开一份。
        let storage = if rt.sessions.contains_key(key) {
            key.to_string()
        } else {
            rt.aliases
                .get(key)
                .filter(|c| rt.sessions.contains_key(*c))
                .cloned()
                .unwrap_or_else(|| key.to_string())
        };
        let entry = rt
            .sessions
            .entry(storage)
            .or_insert_with(|| Tracked::new(task_id, step_id, role, now, seq, follows_ended_turn));
        entry.task_id = task_id.to_string();
        entry.step_id = step_id.map(str::to_string);
        entry.role = role;
        entry.turn = turn;
        entry.ask = ask;
        // 新一轮从零开始：上一轮经工具上报的结果不带进来（track 是每轮发起的必经之路）。
        entry.step_result_tool = None;
        if native {
            entry.native_id = Some(key.to_string());
            entry.pending_key = None;
        } else if key.starts_with("pending-") {
            entry.pending_key = Some(key.to_string());
        }
        // 分派者的会话号要落进档案（v0.10.0 公司实测反馈轮装包后第二轮）：运行时常在「发起」返回时
        // 就给出真实会话号、不再发 SessionResolved，那一列以前从没写过（靠内存里的追踪凑合，重启就丢）。
        // 人在会话页里给分派者发话、读它的会话，都按档案里的会话号认。锁内不做 IO：留给巡检落盘。
        if role == Role::Dispatcher && !crate::agent::command_config::is_transient_session_id(key) {
            rt.work.push_back(Work::PersistAlias {
                key: key.to_string(),
                task_id: task_id.to_string(),
                step_id: None,
            });
        }
    }

    /// 步骤到了终态：它的会话不再归指挥台管，之后的事件原样放行。
    pub(in crate::command_center) fn untrack_step(&self, step_id: &str) {
        let mut rt = self.lock_rt();
        remove_step_sessions(&mut rt, step_id);
    }

    /// 步骤当前追踪所在的键。
    pub(in crate::command_center) fn tracked_key_for_step(&self, step_id: &str) -> Option<String> {
        self.lock_rt()
            .sessions
            .iter()
            .find(|(_, t)| t.role == Role::Executor && t.step_id.as_deref() == Some(step_id))
            .map(|(k, _)| k.clone())
    }

    /// 步骤此刻在跑的是哪一轮（轮号）。没有在册的追踪 → `None`。回合结束用它认
    /// 「是哪一轮结束的」（B2-R5）：收场带的轮号对不上，就是已被换掉的旧一轮。
    pub(in crate::command_center) fn step_turn_seq(&self, step_id: &str) -> Option<u64> {
        let rt = self.lock_rt();
        rt.sessions
            .values()
            .find(|t| t.role == Role::Executor && t.step_id.as_deref() == Some(step_id))
            .map(|t| t.turn.seq)
    }

    /// 步骤已停、追踪只是留着等这一轮收场（B2-R5，[`crate::command_center::step_ops`] 的打断）：之后它名下
    /// 再到的执行者请求不再由指挥台接管，照常给会话页。收场一到，巡检的清扫撤掉这条追踪。
    pub(in crate::command_center) fn mark_hands_off(&self, step_id: &str) {
        let mut rt = self.lock_rt();
        for tracked in rt.sessions.values_mut() {
            if tracked.role == Role::Executor && tracked.step_id.as_deref() == Some(step_id) {
                tracked.hands_off = true;
            }
        }
    }

    /// 这个步骤在册的回合是不是还活着（已经出过声、又没收场）。重派撞车的守卫用（`engine.rs` 的
    /// `launch_turn`）：活着就不往同一个会话发新一轮——发了，运行时会中止旧的那一轮，它的收场会被
    /// 记到新一轮头上。还没出过声的不算活着：那一轮没攒下任何东西，运行时会按既有规矩作废它、把
    /// 新的话缓冲重发（幽灵收场由追踪吞掉），照发不误——不然「打断后马上重试」会被永远挡住。
    /// 步骤已停、只是留着等收场的（`hands_off`，打断挂上的）不算：那一轮已经没了，重试 / 推进
    /// 的下一轮该发就发。
    pub(in crate::command_center) fn step_turn_alive(&self, step_id: &str) -> bool {
        let rt = self.lock_rt();
        rt.sessions.values().any(|t| {
            t.role == Role::Executor
                && t.step_id.as_deref() == Some(step_id)
                && !t.hands_off
                && t.turn.active
                && t.turn.end.is_none()
                && t.turn_has_started()
        })
    }

    /// 这一步名下还有一轮正在干活没收场（已出过声：说过话或调过工具）。推进前看它（B2-R5）：
    /// 这时往同一会话发新一轮，运行会先把这一轮的活打断，白做。只解了析会话号、还没出声的不算
    /// ——那一轮没攒下任何东西，运行时按既有规矩作废重发，照发不误。
    pub(in crate::command_center) fn step_turn_working(&self, step_id: &str) -> bool {
        let rt = self.lock_rt();
        rt.sessions.values().any(|t| {
            t.role == Role::Executor
                && t.step_id.as_deref() == Some(step_id)
                && t.turn.active
                && t.turn.end.is_none()
                && t.turn.had_output
        })
    }

    /// 标记「是引擎要中止的」，这样随后到来的中止不会被当成意外。
    pub(in crate::command_center) fn mark_abort_requested(&self, key: &str) {
        let mut rt = self.lock_rt();
        if let Some(canonical) = rt.canonical_key(key) {
            if let Some(tracked) = rt.sessions.get_mut(&canonical) {
                tracked.turn.abort_requested = true;
            }
        }
    }

    /// 这一步的执行者会话里此刻有没有一轮在跑——**以运行时为准**（v0.10.2 需求15 批次12）：
    /// 追踪表只是引擎自己的账，步骤一离开执行中它就撕了，可执行者那一轮不一定停了。先按追踪表里
    /// 的键问，没有追踪就按档案里记的会话号问（临时号不算）。两边都没有、或运行时答不上来 → `None`；
    /// 调用方只在拿到明确的 `Some(true)` 时才改变行为。
    pub(in crate::command_center) async fn session_turn_running(
        &self,
        step: &Step,
    ) -> Option<bool> {
        let key = self
            .tracked_key_for_step(&step.id)
            .or_else(|| super::engine::resumable_session(step).map(str::to_string))?;
        self.launcher.turn_running(key).await.ok().flatten()
    }

    /// 一份收场不作数（运行时说这一轮还在跑，批次12）：追踪重新挂上等它真正的收场——`end` 清掉、
    /// 回合重新算在跑，上一份收场留下的来路标记一并清掉；`end_handled` 也清掉，下一份照常处理。
    /// `expected` 是这份不作数收场的判别（收场 job 手里的那份）：挂回去之前先核对追踪里的 `end`
    /// 还是它——巡检把这份收场交出去（`end_handled` 置位）和 job 实跑之间的间隙里，真正的收场
    /// 若已到达并覆盖了 `end`，就不能再清（清了这一轮永远等不到收场，步骤挂到看护来救）；
    /// 只把 `end_handled` 复位，让下一轮快照把真收场照常交出去处理。
    pub(in crate::command_center) fn rearm_turn(&self, step_id: &str, expected: TurnEnd, now: i64) {
        let mut rt = self.lock_rt();
        for tracked in rt.sessions.values_mut() {
            if tracked.role == Role::Executor && tracked.step_id.as_deref() == Some(step_id) {
                match tracked.turn.end {
                    Some(end) if end != expected => {
                        tracked.turn.end_handled = false;
                    }
                    _ => {
                        tracked.turn.end = None;
                        tracked.turn.active = true;
                        tracked.turn.end_handled = false;
                        tracked.turn.abort_requested = false;
                        tracked.turn.external_abort = None;
                        tracked.turn.tools_open = 0;
                        if tracked.turn.last_event_at < now {
                            tracked.turn.last_event_at = now;
                        }
                    }
                }
            }
        }
    }

    /// 人在某个**步骤会话**里点了停止（`chat.rs` 的 `abort_chat`）：对在册的步骤回合先打「人停的」标记
    /// 再发取消——不然这一轮以中止收场时引擎分不清是谁停的，会把人停的当成被外人中止
    /// （v0.10.2 需求15 批次02，02 的 16.2 第 3 点）。别的会话（主会话、普通会话）没有步骤回合，什么都不做。
    pub fn note_user_abort(&self, session_key: &str) {
        let mut rt = self.lock_rt();
        let Some(canonical) = rt.canonical_key(session_key) else {
            return;
        };
        if let Some(tracked) = rt.sessions.get_mut(&canonical) {
            if tracked.role == Role::Executor && tracked.step_id.is_some() {
                tracked.turn.external_abort =
                    Some(crate::command_center::launcher::ExternalAbort {
                        by: crate::command_center::launcher::AbortSource::User,
                        reason: "你在会话里点了停止".to_string(),
                        resent: false,
                    });
            }
        }
    }

    /// 用户答了主会话上一张提问卡（`chat::respond_chat_interaction` 答复写回进行中的那一轮之后调，
    /// v0.10.3 需求2 后半，走查修复 B1）：在册的分派者轮次里，这一轮出的那张卡销号、记「答过」——
    /// 人工审核档的处置据此决定按答复执行还是只记建议。只认分派者的轮次、只认这一轮出的卡
    /// （引擎替执行者答的、别的轮次 / 别的会话的请求号不算）；什么都不匹配就什么都不做。只改内存。
    pub fn note_interaction_answered(&self, session_key: &str, request_key: &str) {
        let mut rt = self.lock_rt();
        let Some(canonical) = rt.canonical_key(session_key) else {
            return;
        };
        let Some(tracked) = rt.sessions.get_mut(&canonical) else {
            return;
        };
        if tracked.role != Role::Dispatcher {
            return;
        }
        let task_id = tracked.task_id.clone();
        if tracked.turn.note_answer(request_key) {
            // 分支决策 / 关键数据：答上来的那一刻记一行（任务号 + 请求号），和出卡、收场两行对得上。
            log::info!("[command-center] 提问卡已答：{task_id} {request_key}");
        }
    }

    /// 运行时自己中止了滞留的一轮（`pi_rpc_runtime` 的两处自愈：Prompting 态收到新提示词、
    /// 「already processing」状态失同步），事件门看到标记事件时调用（只改内存）。在册的步骤回合
    /// 记下「这是系统做的」，收场时引擎按系统中止处理；`resent` 为真时这份收场多半是旧一轮的
    /// 幽灵（刚发的那句话缓冲着重发），由 [`crate::command_center::launcher::Tracked::absorb_turn`] 吞掉。
    pub fn note_runtime_abort(&self, session_key: &str, reason: &str, resent: bool) {
        let mut rt = self.lock_rt();
        let Some(canonical) = rt.canonical_key(session_key) else {
            return;
        };
        if let Some(tracked) = rt.sessions.get_mut(&canonical) {
            tracked.turn.external_abort = Some(crate::command_center::launcher::ExternalAbort {
                by: crate::command_center::launcher::AbortSource::System,
                reason: reason.to_string(),
                resent,
            });
        }
    }

    /// 写一行「停下的说明」（v0.10.2 需求15 批次02，02 的 17.1）：步骤停下来等人时，为什么、
    /// 建议怎么办、是谁停的。同一步骤之前没解决的行由档案库顺手标掉（新的说明取代旧的）。
    /// 写不进去只记一笔引擎错误——说明挂得住的前提是任务还在，任务关上了就不该再挂。
    pub(in crate::command_center) async fn write_stop(
        &self,
        step: &Step,
        kind: StopKind,
        text: String,
        suggestion: Option<String>,
        by: StopBy,
    ) {
        let now = self.now();
        let stop = NewStop {
            task_id: step.task_id.clone(),
            step_id: step.id.clone(),
            kind,
            text,
            suggestion,
            by,
            at: now,
        };
        if let Err(e) = self
            .db(move |s| {
                s.add_step_stop(
                    &stop.task_id,
                    &stop.step_id,
                    stop.kind,
                    &stop.text,
                    stop.suggestion.as_deref(),
                    stop.by,
                    stop.at,
                    None,
                )
            })
            .await
        {
            self.record_error(format!("写「停下的说明」失败：{e}"));
        }
    }

    /// 这一轮收到过事件没有（S5）。会话不在册返回 `None`。
    pub(in crate::command_center) fn turn_has_started(&self, key: &str) -> Option<bool> {
        let rt = self.lock_rt();
        rt.canonical_key(key)
            .and_then(|k| rt.sessions.get(&k))
            .map(Tracked::turn_has_started)
    }

    /// 人要在回合开始之前打断（S5）：记在追踪上，回合一有动静就把中止送过去。
    pub(in crate::command_center) fn defer_abort(&self, key: &str) {
        let mut rt = self.lock_rt();
        if let Some(canonical) = rt.canonical_key(key) {
            if let Some(tracked) = rt.sessions.get_mut(&canonical) {
                tracked.defer_abort();
            }
        }
    }

    /// 这一步的追踪要换一个键（运行时没用预分配的键、另起了会话）：同一条追踪
    /// 搬过去，挂着的「等人打断」跟着走（S5）——那一轮还没开始，要求不能丢。
    pub(in crate::command_center) fn move_step_tracker(
        &self,
        step_id: &str,
        task_id: &str,
        to_key: &str,
    ) {
        let pending = {
            let mut rt = self.lock_rt();
            let pending = rt.sessions.values().any(|t| {
                t.role == Role::Executor
                    && t.step_id.as_deref() == Some(step_id)
                    && t.turn.abort_pending
            });
            remove_step_sessions(&mut rt, step_id);
            let alive: Vec<String> = rt.sessions.keys().cloned().collect();
            rt.aliases.retain(|_, target| alive.contains(target));
            pending
        };
        self.track(to_key, task_id, Some(step_id), Role::Executor, false);
        if pending {
            self.defer_abort(to_key);
        }
    }

    /// 运行中的步骤各自的最近进展（R3）：步骤 id ──▶ 最多 3 条。回合不在进行
    /// 的步骤不在表里（读出来就是空）。
    pub(in crate::command_center) fn recent_progress(
        &self,
    ) -> HashMap<String, Vec<ProgressSnippet>> {
        let rt = self.lock_rt();
        rt.sessions
            .values()
            .filter(|t| t.role == Role::Executor && t.turn.active && t.turn.end.is_none())
            .filter_map(|t| t.step_id.clone().map(|id| (id, t.turn.progress.clone())))
            .collect()
    }

    /// 步骤已经停下、回合也已结束的追踪没有用了，撤掉。S5 的延迟打断要靠它收尾：
    /// 那条追踪在步骤停下后还得留着（等回合一有动静就把中止送到），直到回合结束。
    pub(in crate::command_center) fn sweep_finished_sessions(
        &self,
        live_step_ids: &HashSet<String>,
    ) {
        let mut rt = self.lock_rt();
        let keys: Vec<String> = rt
            .sessions
            .iter()
            .filter(|(_, t)| {
                t.role == Role::Executor
                    && t.turn.end.is_some()
                    && t.step_id
                        .as_deref()
                        .is_some_and(|id| !live_step_ids.contains(id))
            })
            .map(|(k, _)| k.clone())
            .collect();
        for key in &keys {
            rt.sessions.remove(key);
        }
        let alive: Vec<String> = rt.sessions.keys().cloned().collect();
        rt.aliases.retain(|_, target| alive.contains(target));
    }

    /// 回合结束已被取走处理：同一次结束不再触发第二次。
    pub(in crate::command_center) fn mark_end_handled(&self, step_id: &str) {
        let mut rt = self.lock_rt();
        for tracked in rt.sessions.values_mut() {
            if tracked.step_id.as_deref() == Some(step_id) {
                tracked.turn.end_handled = true;
            }
        }
    }

    /// 标记 / 取消「已排定自动重试」。
    /// 「继续等」之后重新计时（分派者处置，见 `handle.rs`）：看护算「多久没有新进展」用的是
    /// 内存里这个会话最近一次来事件的时刻，光改档案里的时刻不够。
    pub(in crate::command_center) fn reset_patience(&self, step_id: &str, now: i64) {
        let mut rt = self.lock_rt();
        for tracked in rt.sessions.values_mut() {
            if tracked.role == Role::Executor
                && tracked.step_id.as_deref() == Some(step_id)
                && tracked.turn.last_event_at < now
            {
                tracked.turn.last_event_at = now;
            }
        }
    }

    pub(in crate::command_center) fn set_retrying(&self, step_id: &str, retrying: bool) {
        let mut rt = self.lock_rt();
        if retrying {
            rt.retrying.insert(step_id.to_string());
        } else {
            rt.retrying.remove(step_id);
        }
    }

    /// 分派者「打断并继续」：记下打断之后要接着发给执行者的话（替换这一步上还没来得及发的）。
    pub(in crate::command_center) fn set_continuation(
        &self,
        step_id: &str,
        continuation: Continuation,
    ) {
        self.lock_rt()
            .continuations
            .insert(step_id.to_string(), continuation);
    }

    /// 取走这一步待发的「接着说的话」。
    pub(in crate::command_center) fn take_continuation(
        &self,
        step_id: &str,
    ) -> Option<Continuation> {
        self.lock_rt().continuations.remove(step_id)
    }

    /// 把一个键上的这一轮记成「已收场（被引擎打断）」。中止送不到执行者、或送出去之后迟迟
    /// 不收场时用：那一轮不会自己收场，而引擎要接着发下一轮。巡检看到收场就接着处理。
    pub(in crate::command_center) fn force_turn_end(&self, key: &str) {
        {
            let mut rt = self.lock_rt();
            let Some(canonical) = rt.canonical_key(key) else {
                return;
            };
            let Some(tracked) = rt.sessions.get_mut(&canonical) else {
                return;
            };
            if tracked.turn.active && tracked.turn.end.is_none() {
                tracked.turn.active = false;
                tracked.turn.end = Some(TurnEnd::Aborted);
                tracked.turn.abort_requested = true;
            }
        }
        self.wake.notify_one();
    }

    /// 「打断并继续」的宽限期到了、那一轮还没收场的步骤：按已收场处理，接着的话才发得出去。
    pub(super) fn expire_interrupts(&self, now: i64) {
        let due: Vec<(String, String)> = {
            let rt = self.lock_rt();
            rt.continuations
                .iter()
                .filter(|(_, c)| now.saturating_sub(c.abort_at) >= INTERRUPT_GRACE_MS)
                .filter_map(|(step_id, _)| {
                    let (key, tracked) = rt.sessions.iter().find(|(_, t)| {
                        t.role == Role::Executor && t.step_id.as_deref() == Some(step_id.as_str())
                    })?;
                    let running = tracked.turn.active && tracked.turn.end.is_none();
                    running.then(|| (step_id.clone(), key.clone()))
                })
                .collect()
        };
        for (step_id, key) in due {
            log::info!(
                "[command-center] 步骤 {step_id} 被打断后 {} 秒仍未收场，按已收场处理、接着发下一轮",
                INTERRUPT_GRACE_MS / 1000
            );
            self.force_turn_end(&key);
        }
    }

    /// 巡检用的运行态快照：步骤 id ─▶ 追踪信息。
    pub(in crate::command_center) fn tracker_snapshot(&self) -> HashMap<String, TrackedInfo> {
        let rt = self.lock_rt();
        let mut out = HashMap::new();
        for tracked in rt.sessions.values() {
            if tracked.role != Role::Executor {
                continue;
            }
            let Some(step_id) = &tracked.step_id else {
                continue;
            };
            let turn = &tracked.turn;
            let outcome = match turn.end {
                // 这份收场是哪一轮的（turn_seq）：收场处理时对上步骤此刻的轮号，对不上就是已被
                // 换掉的旧一轮（B2-R5）。
                Some(end) if !turn.end_handled => Some(engine::TurnOutcome {
                    end,
                    turn_seq: turn.seq,
                    text: turn.text.clone(),
                    had_output: turn.had_output,
                    errors: turn.error_flags.clone(),
                    abort_requested: turn.abort_requested,
                    external_abort: turn.external_abort.clone(),
                    step_result: tracked.step_result_tool.clone(),
                }),
                _ => None,
            };
            out.insert(
                step_id.clone(),
                TrackedInfo {
                    last_event_at: turn.last_event_at,
                    outcome,
                    retrying: rt.retrying.contains(step_id),
                    in_tool: turn.tools_open > 0,
                },
            );
        }
        out
    }

    /// 有没有在追踪某个会话（事件门据此对不在册的会话走零成本放行；测试也用）。
    pub fn is_tracked(&self, session_key: &str) -> bool {
        self.lock_rt().canonical_key(session_key).is_some()
    }

    /// 撤掉一个键的追踪（连同指向它的别名）。用于「预登记的新会话最终没能
    /// 发起」——不留一个空壳占着「该任务/步骤的会话」的位置。
    pub(in crate::command_center) fn drop_session(&self, key: &str) {
        let mut rt = self.lock_rt();
        rt.sessions.remove(key);
        rt.aliases.retain(|_, target| target != key);
    }

    /// 这个会话上此刻的**身份**（v0.10.3 需求30，方案 B）——事件门、出方案轮次的分隔线、记忆取项目、
    /// 等待回音四个壳只读它，不再各自认 kind 字面（[`LeadIdentity`] 的字段说明见 identity.rs）：
    /// - 在册的分派者会话上引擎正问着的那一轮 → 引擎身份：kind / 请求号来自等回音的记录，任务号与轮次序号
    ///   来自追踪；
    /// - 在册的分派者会话、此刻没有引擎的轮次 → 人在说话的身份（任务号在，记忆取项目按它拿任务）；
    /// - 不是分派者会话 / 没在册 → `None`。只读内存。
    pub fn lead_turn_identity(&self, session_key: &str) -> Option<crate::command_center::identity::LeadIdentity> {
        use crate::command_center::identity::{LeadIdentity, LeadKind, LeadOrigin};
        let rt = self.lock_rt();
        let tracked = rt
            .canonical_key(session_key)
            .and_then(|key| rt.sessions.get(&key))?;
        if tracked.role != Role::Dispatcher {
            return None;
        }
        Some(match rt.pending_dispatch.get(&tracked.task_id) {
            Some(pending) => LeadIdentity {
                origin: LeadOrigin::Engine,
                kind: LeadKind::parse(&pending.kind),
                request_id: Some(pending.seq),
                task_id: Some(tracked.task_id.clone()),
                turn_seq: Some(tracked.turn.seq),
            },
            None => LeadIdentity::talk(&tracked.task_id, Some(tracked.turn.seq)),
        })
    }

    /// 这个会话上引擎是不是正在问分派者、这一轮界面上怎么对待（见 [`EngineTurnView`]）。事件门和
    /// 界面接流（`chat::chat_turn_active`）同源：一条流发界面，界面就接得上；不发，就答「没有」。
    /// 视图从身份来（[`Self::lead_turn_identity`] → [`crate::command_center::identity::LeadIdentity::view`]）：
    /// 不是引擎的轮次一切照常；出方案的轮次思考与工具给人看；其余引擎轮次藏。
    pub fn engine_turn_view(&self, session_key: &str) -> EngineTurnView {
        self.lead_turn_identity(session_key)
            .map(|identity| identity.view())
            .unwrap_or(EngineTurnView::NotEngine)
    }

    /// 界面对账「这一轮还在跑吗」用的判据（`chat::chat_turn_active`）：进程表说在跑
    /// （`process_running`），而且这一轮的事件发界面。引擎问分派者复核 / 处置时答「没有」——事件门
    /// 不发它的中间事件（文字 / 工具 / 思考），界面接上就是一条什么都没有的流；主会话出的提问卡和出过卡
    /// 那一轮的收场是例外（v0.10.3 需求2 批次06），但那两样不需要「接流」：卡由登记簿补回页面
    /// （`chat_pending_prompts`），收场只关掉卡起的那条流。
    pub fn ui_followable_turn(&self, session_key: &str, process_running: bool) -> bool {
        process_running && !matches!(self.engine_turn_view(session_key), EngineTurnView::Hidden)
    }

    /// 主会话这一轮（引擎私下问它的那一轮）出没出过提问卡——挂着的、答过的都算（v0.10.3 需求2 批次06）。
    /// 事件门据此决定这一轮的收场发不发界面（[`EngineTurnView::event_reaches_ui`]）。只读内存；
    /// 不是在册的分派者会话 → `false`。
    pub fn lead_turn_asked(&self, session_key: &str) -> bool {
        let rt = self.lock_rt();
        rt.canonical_key(session_key)
            .and_then(|key| rt.sessions.get(&key))
            .is_some_and(|tracked| tracked.role == Role::Dispatcher && tracked.turn.asked())
    }
}

/// 清掉某个步骤的全部追踪（含别名）。
fn remove_step_sessions(rt: &mut Runtime, step_id: &str) {
    let keys: Vec<String> = rt
        .sessions
        .iter()
        .filter(|(_, t)| t.step_id.as_deref() == Some(step_id))
        .map(|(k, _)| k.clone())
        .collect();
    for key in &keys {
        rt.sessions.remove(key);
    }
    rt.aliases.retain(|_, target| !keys.contains(target));
}
