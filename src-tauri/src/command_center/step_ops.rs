//! 任务级操作与人的介入：取消任务、打断、推进、重试、跳过，和它们共用的落库小件（作废请求、让一步退出指挥台）。
//!
//! v0.10.1 需求4 L5：从 `mod.rs` 拆出。v0.10.1 需求4 评审修复（D-P2-8 的另一半）：打断 / 推进 /
//! 重试 / 跳过和换人重做（`handoff.rs`）用同一个办法落库——在一个 `BEGIN IMMEDIATE` 事务里读
//! 这一步和它的任务**此刻**的行 → 照它们检查 → 写，检查与写入之间没有别的写入者。以前这四个
//! 操作「先读一行、检查、整行覆盖」，和原子了的重做挤在一起时，后写的会拿旧行把重做刚写的
//! 那一行盖掉。重做那一条路还要额外拿住巡检锁（交接登记完之前不让巡检起跑），这四个操作不拿：
//! 处置的「补一句话」和主智能体的动作都从巡检 / 收场路径里推进步骤，拿了会和自己死锁。

use std::sync::Arc;

use rusqlite::params;

use super::engine::{executor_agent, new_token, settled_step, step_event};
use super::launcher::Role;
use super::model::*;
use super::plan_build::close_step_requests;
use super::store::{
    db_err, query_one, refresh_task_status, row_step, row_task, update_step_row, Store, STEP_COLS,
    TASK_COLS,
};
use super::task_state::{immediate, sanitize_task_title};
use super::{prompts, CommandCenterService};

impl CommandCenterService {
    /// 改任务的名字（v0.10.3 需求20，右键「重命名」的后端）：名字先过 [`sanitize_task_title`]
    /// （空白存不了、超 40 截断），然后只写名字这一列（[`Store::set_task_title`]），不被任务
    /// 状态变化时的整行覆盖冲回。返回改完的任务；任务不在了报一句给人看的原因。
    pub async fn rename_task(
        self: &Arc<Self>,
        task_id: &str,
        raw_title: &str,
    ) -> Result<Task, String> {
        let title = sanitize_task_title(raw_title)?;
        let now = self.now();
        let wanted = task_id.to_string();
        let renamed = self
            .db(move |s| {
                let old = s.get_task(&wanted)?;
                s.set_task_title(&wanted, &title, now)?;
                Ok((old, title))
            })
            .await?;
        let (task, new_title) = renamed;
        // 状态变化（名字从什么变成什么）：带着任务号，和清单、托盘的刷新事件对得上号。
        log::info!(
            "[command-center] 任务改名 {}：「{}」→「{}」",
            task.id,
            task.title,
            new_title
        );
        let mut task = task;
        task.title = new_title;
        task.updated_at = now;
        Ok(task)
    }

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
        // 人在主会话里排队等送的话随任务一起作废，每句记一条时间线（v0.10.2 需求15 批次02，
        // 02 的 17.4 / E48）——赶在取消落库之前写：任务转了终态，时间线就不再收这个任务的事。
        let dropped = {
            let mut rt = self.lock_rt();
            rt.lead_pending_messages.remove(task_id).unwrap_or_default()
        };
        let written: Vec<TaskEvent> = if dropped.is_empty() {
            Vec::new()
        } else {
            let wanted = task_id.to_string();
            let events: Vec<NewEvent> = dropped
                .into_iter()
                .map(|message| {
                    NewEvent::new(
                        &wanted,
                        None,
                        "lead_message_dropped",
                        format!("任务已取消，你在主会话里排队的这句话没有送出：{message}"),
                        None,
                        now,
                    )
                })
                .collect();
            self.db(move |s| -> Result<Vec<TaskEvent>, String> {
                let mut written = Vec::new();
                for event in &events {
                    written.extend(s.add_event(event)?);
                }
                Ok(written)
            })
            .await
            .unwrap_or_default()
        };
        for event in &written {
            self.emit_event(event);
        }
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

    /// 中止一个任务名下所有还在跑的执行者回合（尽力而为）。追踪表里的直接中止；此外按档案里每一步
    /// 记的会话号再问一遍运行时（v0.10.2 需求15 批次12）——步骤的记录停过（失败 / 已打断 / 已跳过）
    /// 追踪就撕了，执行者那一轮不一定停了（2026-12-21 公司机：取消过去 3 分多钟，步骤 3 的执行者
    /// 还在跑）。没能通知到的记日志：任务已经关上，时间线写不进去。
    pub(super) async fn abort_task_turns(&self, task_id: &str) {
        let tracked: Vec<String> = {
            let rt = self.lock_rt();
            rt.sessions
                .iter()
                .filter(|(_, t)| t.task_id == task_id && t.role == Role::Executor)
                .map(|(k, _)| k.clone())
                .collect()
        };
        let wanted = task_id.to_string();
        let steps = self
            .db(move |s| s.list_steps(&wanted))
            .await
            .unwrap_or_default();
        let mut missed: Vec<String> = Vec::new();
        let mut stopped = 0usize;
        for key in &tracked {
            self.mark_abort_requested(key);
            match self.launcher.abort(key.clone()).await {
                Ok(()) => stopped += 1,
                Err(e) => missed.push(format!("{key}（{e}）")),
            }
        }
        for step in &steps {
            let Some(key) = super::engine::resumable_session(step).map(str::to_string) else {
                // 没有会话号可问的执行中 / 重启打断步骤：指令发出后会话号还没落档、恰好撞上重启的
                // 窗口里，执行者进程可能还在跑、却没有人通知它停下——记一句排查日志（真机上少见）。
                if matches!(step.status, StepStatus::Running | StepStatus::Interrupted) {
                    log::warn!(
                        "[command-center] 取消任务：{}没有记会话号（指令刚发出就撞上重启的窗口），如果它的执行者还在跑，停不到它",
                        step.label()
                    );
                }
                continue;
            };
            // 追踪表里那条（临时键）中止时接入层会按真实会话号找进程，这里不重复中止同一个会话。
            if tracked.iter().any(|k| k == &key) {
                continue;
            }
            if !matches!(
                self.launcher.turn_running(key.clone()).await,
                Ok(Some(true))
            ) {
                continue;
            }
            log::info!(
                "[command-center] 取消任务：{}的记录已经停了，执行者的会话里却还有一轮在跑，一并中止",
                step.label()
            );
            match self.launcher.abort(key.clone()).await {
                Ok(()) => stopped += 1,
                Err(e) => missed.push(format!("{}（{e}）", step.label())),
            }
        }
        if missed.is_empty() {
            log::info!("[command-center] 取消任务 {task_id}：中止了 {stopped} 条执行者会话");
        } else {
            log::warn!(
                "[command-center] 取消任务 {task_id}：中止了 {stopped} 条执行者会话；没能通知到：{}",
                missed.join("、")
            );
        }
    }

    /// 打断：中止该会话当前回合，步骤转「已打断」，已有产出保留。
    ///
    /// 检查和落库在同一个事务里对着步骤此刻的行做（[`Store::human_step_row`]）；通知执行者
    /// 是落库之后的尽力而为——它只影响时间线的措辞，不再决定这一步的状态。
    pub async fn interrupt_step(self: &Arc<Self>, step_id: &str) -> Result<Step, String> {
        let now = self.now();
        let wanted = step_id.to_string();
        let landed = self
            .db(move |s| s.human_step_row(&wanted, |step, _| interrupted_row(step, now)))
            .await?;
        let Some((_, step, next)) = landed else {
            return Err("没有找到这个步骤".to_string());
        };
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
        // B2-R5：这一轮还挂着（没出声的等动静送中止；出过声的中止已在路上）——这条追踪留到
        // 它收场：一来看住「这一步还有一轮没停下来」，推进要先挡一挡；二来收场一到，巡检的
        // 清扫自会撤掉。留着的期间它名下的请求不再接管（`hands_off`）。已经收场的照旧撤掉。
        let keep_session = self
            .tracked_key_for_step(&step.id)
            .is_some_and(|key| self.turn_active(&key));
        if keep_session {
            self.mark_hands_off(&step.id);
        }
        let text = if deferred {
            format!(
                "{}被打断了，已有产出保留，可推进或重试（这一轮还在启动，一有动静就会停下）",
                next.label()
            )
        } else if notified {
            format!("{}被打断了，已有产出保留，可推进或重试", next.label())
        } else {
            format!(
                "{}被打断了（没能通知执行者停下，它这一轮可能还在跑），已有产出保留，可推进或重试",
                next.label()
            )
        };
        let event = step_event(&next, "step_interrupted", text, now);
        self.push_event(event).await?;
        self.write_stop(
            &next,
            StopKind::UserInterrupt,
            format!("{}被你打断了。已经做到的部分都还在", next.label()),
            Some("要继续，点「推进」或「重试」".to_string()),
            StopBy::User,
        )
        .await;
        self.retire_step(&step.id, "步骤被打断了，请求作废", now, keep_session)
            .await;
        Ok(next)
    }

    /// 推进：往执行者会话补一句话。**一律走引导**（v0.10.2 需求15 批次12，用户 2026-12-21 裁决）：执行者
    /// 那一轮在跑就插进那一轮；会话空闲时运行时把引导改作一条新消息发出（既有规矩）。只有这条会话连
    /// 进程都没了（被回收 / 退出）、引导送不进去，才作为新一轮拉起——那是唯一还能续上它的办法。往一条
    /// 还有一轮在跑的会话发新 prompt，运行时会先把正在跑的那一轮停掉再重发：它做的活白做，停掉的收场
    /// 又被记成「被系统中止」，又去请主会话（2026-12-21 公司机 4 分钟烧完 10 次自动处置就是这么来的）。
    /// 步骤回到运行中，注意标记清掉，尝试次数不变。
    ///
    /// 已经做完的步骤也能补话（2026-12-14 公司体验反馈第 7 条）：人让主智能体「把这个问题转给
    /// 第 1 步的执行者」时那一步多半早做完了——带着这句话再跑一轮、照常上报结果，做完的结论以
    /// 这一轮为准。看板上的「推进」按钮只给运行中和需要人接手的步骤，这条路口只有主智能体经
    /// `jishu_action` 交来的补话会走到。
    ///
    /// 检查和落库在同一个事务里对着步骤**此刻**的行做（[`Store::human_step_row`]）。话先送出、
    /// 行后落：送出之后这一步要还是执行中才落进展——话送到的瞬间它正好收场的，按此刻的状态
    /// 说明，不把读出来的旧行盖回去。
    pub async fn advance_step(
        self: &Arc<Self>,
        step_id: &str,
        message: &str,
        source: prompts::FollowUpSource,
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
                // 账上说这一轮在跑 → 引导插话；账上说不在跑、运行时（进程表）却在跑（批次12）→ 也走引导，
                // 不往会话发新话。
                let mut live_key = self
                    .tracked_key_for_step(&step.id)
                    .filter(|key| self.turn_active(key));
                if live_key.is_none() {
                    if let Some(key) = self.tracked_key_for_step(&step.id) {
                        if matches!(
                            self.launcher.turn_running(key.clone()).await,
                            Ok(Some(true))
                        ) {
                            live_key = Some(key);
                        }
                    }
                }
                let is_live = live_key.is_some();
                let sent = match live_key {
                    Some(key) => self.launcher.steer(key, message.to_string()).await,
                    None => {
                        self.launch_turn(
                            &step,
                            &agent_id,
                            prompts::executor_turn_prompt(
                                prompts::TurnKind::FollowUp { who: source.who() },
                                &step,
                                "",
                                message,
                                0,
                                "",
                                self.step_report(&agent_id),
                            ),
                        )
                        .await
                    }
                };
                sent.map_err(|e| {
                    format!("没能把这句话送到执行者：{}", truncate_chars(e.trim(), 300))
                })?;
                // 往来记录（v0.10.3 需求2 前半）：主会话补的话是发给执行者的话（插进在跑的那一轮也是
                // 一次往来），落一条内容照实。
                if source == prompts::FollowUpSource::Lead {
                    self.log_interaction(super::interactions::NewInteraction::without_result(
                        &step.task_id,
                        Some(&step.id),
                        Some(i64::from(step.position)),
                        super::interactions::InteractionDirection::ToExecutor,
                        super::interactions::InteractionKind::Message,
                        "nudge",
                        Some(&super::step_agent::agent_name_with(
                            &*self.agent_label_probe(),
                            &agent_id,
                        )),
                        &format!("补话（第 {} 步）", step.position),
                        &truncate_chars(message, 4000),
                    ))
                    .await;
                }
                // 没有进行中的回合时这句话是作为新一轮发出的：排定的自动重试作废，
                // 免得稍后又发一遍。
                if !is_live {
                    self.set_retrying(&step.id, false);
                }
                let wanted = step.id.clone();
                let landed = self
                    .db(move |s| {
                        s.human_step_row(&wanted, |step, _| advanced_running_row(step, now))
                    })
                    .await?;
                let Some((_, _, next)) = landed else {
                    return Err("没有找到这个步骤".to_string());
                };
                let event = step_event(
                    &next,
                    "step_advanced",
                    format!("已向执行中的{}补了一句话：{message}", next.label()),
                    now,
                );
                // 话已送到、推进已落库：时间线这一笔写失败改走旁路记录（评审遗留第 6 条），
                // 不再把整个推进当成失败——回执要照实说「已送到」。
                if let Err(e) = self.push_event(event).await {
                    log::warn!("[command-center] 补话的时间线没写成（推进已落库、话已送到）：{e}");
                }
                Ok(next)
            }
            StepStatus::Interrupted
            | StepStatus::Failed
            | StepStatus::Blocked
            | StepStatus::Completed => {
                // 这一步名下还有一轮正在干活没收场（B2-R5）：步骤的记录停了、会话里却有一轮
                // 在出活（打断的收场还在路上，`interrupt_step` 留着追踪看住它）。这时不发新话——
                // 发了，运行时会先把那一轮停掉，它做出的活白做，收场又被记成「被系统中止」，
                // 又来请人。等它收场再推进；重试不受此限（回队列、由巡检重新拉起）。还没出过声
                // 的不算——那一轮没攒下任何东西，运行时按既有规矩作废重发，照发不误。
                if self.step_turn_working(&step.id) {
                    let now = self.now();
                    let event = step_event(
                        &step,
                        "step_advance_refused",
                        format!(
                            "{}还有一轮没停下来，这句话没有发出去：等它收场再推进",
                            step.label()
                        ),
                        now,
                    );
                    // 时间线照实写；写失败不挡回执——回执里说得到同样的原因。
                    if let Err(e) = self.push_event(event).await {
                        log::warn!("[command-center] 推进被挡的时间线没写成：{e}");
                    }
                    return Err("这一步还有一轮没停下来，等它收场再推进".to_string());
                }
                // 有会话的一律先走引导（见 [`Self::advance_by_steer`]）：插进正在跑的那一轮，会话空闲时
                // 运行时把它改作一条新消息发出；只有引导送不进去、进程也不在了才作为新一轮拉起。
                if let Some(next) = self.advance_by_steer(&step, message, now).await? {
                    // 往来记录（v0.10.3 需求2 前半）：主会话补的话经引导送进了停着步骤的会话，落一条。
                    if source == prompts::FollowUpSource::Lead {
                        self.log_interaction(super::interactions::NewInteraction::without_result(
                            &step.task_id,
                            Some(&step.id),
                            Some(i64::from(step.position)),
                            super::interactions::InteractionDirection::ToExecutor,
                            super::interactions::InteractionKind::Message,
                            "nudge",
                            Some(&super::step_agent::agent_name_with(
                                &*self.agent_label_probe(),
                                &executor_agent(&step, &task),
                            )),
                            &format!("补话（第 {} 步）", step.position),
                            &truncate_chars(message, 4000),
                        ))
                        .await;
                    }
                    return Ok(next);
                }
                let wanted = step.id.clone();
                let landed = self
                    .db(move |s| {
                        s.human_step_row(&wanted, |step, _| advanced_restart_row(step, now))
                    })
                    .await?;
                let Some((_, old, next)) = landed else {
                    return Err("没有找到这个步骤".to_string());
                };
                // 先落库再拉起；拉不起来就退回原状态，不留下「运行中却没人跑」的步骤。
                // 回退带租约条件（还是这次领的那个才回退）：别把别人在这几毫秒里刚写的盖掉。
                self.set_retrying(&step.id, false);
                let agent_id = executor_agent(&next, &task);
                let prompt = prompts::executor_turn_prompt(
                    prompts::TurnKind::FollowUp { who: source.who() },
                    &next,
                    "",
                    message,
                    0,
                    "",
                    self.step_report(&agent_id),
                );
                if let Err(e) = self.launch_turn(&next, &agent_id, prompt).await {
                    let lease = next.lease_token.clone();
                    let _ = self
                        .db(move |s| s.update_step_with_lease(&old, lease.as_deref()))
                        .await;
                    return Err(format!("没能推进：{}", truncate_chars(e.trim(), 300)));
                }
                // 往来记录（v0.10.3 需求2 前半）：主会话补的话作为新一轮发出，落一条内容照实。
                if source == prompts::FollowUpSource::Lead {
                    self.log_interaction(super::interactions::NewInteraction::without_result(
                        &next.task_id,
                        Some(&next.id),
                        Some(i64::from(next.position)),
                        super::interactions::InteractionDirection::ToExecutor,
                        super::interactions::InteractionKind::Message,
                        "nudge",
                        Some(&super::step_agent::agent_name_with(
                            &*self.agent_label_probe(),
                            &agent_id,
                        )),
                        &format!("补话（第 {} 步）", next.position),
                        &truncate_chars(message, 4000),
                    ))
                    .await;
                }
                let event = step_event(
                    &next,
                    "step_advanced",
                    format!("已推进{}：{message}", next.label()),
                    now,
                );
                // 话已送到、推进已落库（新一轮已拉起）：时间线这一笔写失败改走旁路记录
                // （评审遗留第 6 条），不再把整个推进当成失败——回执要照实说「已送到」。
                if let Err(e) = self.push_event(event).await {
                    log::warn!(
                        "[command-center] 补话的时间线没写成（推进已落库、新一轮已拉起）：{e}"
                    );
                }
                Ok(next)
            }
            StepStatus::Queued | StepStatus::Ready => {
                Err("这个步骤还没开始执行，不需要推进".to_string())
            }
            other => Err(format!("这个步骤已经「{}」，不能再推进", other.label())),
        }
    }

    /// 推进一句话到一条有会话的步骤（v0.10.2 需求15 批次12）：**一律先走引导**。追踪还在的那条交给上面的
    /// 规矩（`step_turn_working` / 执行中那一支），这里管追踪已经撕了的——步骤的记录是已打断 / 失败 / 受阻 /
    /// 已完成。先问运行时一句这一轮在不在跑（只为时间线和失败时的处置措辞），行先写成执行中、领新租约，
    /// 再挂追踪（引导一到事件就可能来），再送引导：
    ///
    /// - 送进去了：执行者在跑就是插进了正在跑的那一轮；空闲就是运行时把它改作一条新消息发出。两种都不另起
    ///   一轮、不杀任何东西。
    /// - 送不进去、运行时说在跑（E112）：也不另起一轮——步骤照旧回到执行中、追踪挂上，等它收场，时间线
    ///   写明这句话没送进去。
    /// - 送不进去、运行时也不说在跑（进程被回收 / 退出了，引导没处送）：退回原行、撤追踪，回 `None`，调用方
    ///   作为新一轮拉起——那是唯一还能续上这条会话的办法。
    /// 没有可续的会话（从没起来过）也回 `None`。
    async fn advance_by_steer(
        self: &Arc<Self>,
        step: &Step,
        message: &str,
        now: i64,
    ) -> Result<Option<Step>, String> {
        if self.tracked_key_for_step(&step.id).is_some() {
            return Ok(None);
        }
        let Some(key) = super::engine::resumable_session(step).map(str::to_string) else {
            return Ok(None);
        };
        let running = matches!(
            self.launcher.turn_running(key.clone()).await,
            Ok(Some(true))
        );
        let wanted = step.id.clone();
        let landed = self
            .db(move |s| s.human_step_row(&wanted, |step, _| advanced_restart_row(step, now)))
            .await?;
        let Some((_, old, next)) = landed else {
            return Err("没有找到这个步骤".to_string());
        };
        self.set_retrying(&step.id, false);
        self.track(&key, &step.task_id, Some(&step.id), Role::Executor, true);
        let event = match self.launcher.steer(key.clone(), message.to_string()).await {
            Ok(()) if running => {
                log::info!(
                    "[command-center] 推进{}：执行者的会话里有一轮在跑，这句话走引导插进了那一轮，没有另起一轮",
                    next.label()
                );
                step_event(
                    &next,
                    "step_advanced",
                    format!(
                        "已推进{}：执行者还在跑，这句话插进了正在跑的那一轮：{message}",
                        next.label()
                    ),
                    now,
                )
            }
            Ok(()) => {
                log::info!(
                    "[command-center] 推进{}：这句话走引导送出（会话空闲，运行时把它改作一条新消息），没有另起一轮",
                    next.label()
                );
                step_event(
                    &next,
                    "step_advanced",
                    format!("已推进{}：{message}", next.label()),
                    now,
                )
            }
            Err(e) if running => {
                // 插话送不进去、执行者却在跑（E112）：也不另起一轮——步骤照旧回到执行中、追踪挂上，等它收场。
                log::info!(
                    "[command-center] 推进{}：执行者的会话里有一轮在跑，可引导没送进去（{}）；没有另起一轮，等它收场",
                    next.label(),
                    truncate_chars(e.trim(), 300)
                );
                step_event(
                    &next,
                    "step_advance_refused",
                    format!(
                        "已推进{}：执行者还在跑，可这句话没能插进正在跑的那一轮（{}）；没有另起一轮，等它收场",
                        next.label(),
                        truncate_chars(e.trim(), 200)
                    ),
                    now,
                )
            }
            Err(e) => {
                // 进程不在、引导没处送：退回原行、撤追踪，调用方作为新一轮拉起。
                let lease = next.lease_token.clone();
                let _ = self
                    .db(move |s| s.update_step_with_lease(&old, lease.as_deref()))
                    .await;
                self.untrack_step(&step.id);
                log::info!(
                    "[command-center] 推进{}：这条会话的进程不在，引导没处送（{}），作为新一轮拉起",
                    step.label(),
                    truncate_chars(e.trim(), 300)
                );
                return Ok(None);
            }
        };
        // 话已处置、推进已落库：时间线这一笔写失败改走旁路记录，回执照实说。
        if let Err(e) = self.push_event(event).await {
            log::warn!("[command-center] 推进的时间线没写成（推进已落库）：{e}");
        }
        Ok(Some(next))
    }

    /// 重试：步骤重新排队（回到就绪），马上重新执行；尝试与返工计数清零。
    ///
    /// 检查和落库在同一个事务里对着步骤此刻的行做（[`Store::human_step_row`]）：和换人重做
    /// 挤在一起时，后到的按此刻的状态被挡下，不拿读出来的旧行把别人刚写的那一行盖掉。
    pub async fn retry_step(self: &Arc<Self>, step_id: &str) -> Result<Step, String> {
        let now = self.now();
        let wanted = step_id.to_string();
        let landed = self
            .db(move |s| s.human_step_row(&wanted, |step, _| requeued_row(step, now)))
            .await?;
        let Some((_, step, next)) = landed else {
            return Err("没有找到这个步骤".to_string());
        };
        let event = step_event(
            &next,
            "step_requeued",
            format!("已重新排队{}，马上重新执行", next.label()),
            now,
        );
        self.push_event(event).await?;
        self.set_retrying(&step.id, false);
        self.tick().await;
        let again = step.id.clone();
        self.db(move |s| s.get_step(&again)).await
    }

    /// 跳过：步骤不再执行；依赖它的步骤会标「受阻」等人处理。
    ///
    /// 检查和落库在同一个事务里对着步骤此刻的行做（[`Store::human_step_row`]）；执行中的
    /// 先落库再通知停下（尽力而为）——它这一轮收场时租约已经清了，结果写不进来。
    pub async fn skip_step(self: &Arc<Self>, step_id: &str) -> Result<Step, String> {
        let now = self.now();
        let wanted = step_id.to_string();
        let landed = self
            .db(move |s| s.human_step_row(&wanted, |step, _| skipped_row(step, now)))
            .await?;
        let Some((_, step, next)) = landed else {
            return Err("没有找到这个步骤".to_string());
        };
        // 追踪在的直接中止；追踪已经撕了（记录停过——失败 / 已打断）而执行者那一轮还在跑的，按档案里
        // 的会话号问运行时，在跑就中止（v0.10.2 需求15 批次12：跳过一个「已打断」的步骤时它其实还在跑，
        // 以前没人通知它停下）。没能通知到的记日志——跳过是终态，时间线里不另写。
        let mut abort_failed: Option<String> = None;
        match self.tracked_key_for_step(&step.id) {
            Some(key) => {
                self.mark_abort_requested(&key);
                if let Err(e) = self.launcher.abort(key).await {
                    abort_failed = Some(e);
                }
            }
            None => {
                if let Some(key) = super::engine::resumable_session(&step).map(str::to_string) {
                    if matches!(
                        self.launcher.turn_running(key.clone()).await,
                        Ok(Some(true))
                    ) {
                        log::info!(
                            "[command-center] 跳过{}：它的记录已经停了，执行者的会话里却还有一轮在跑，一并中止",
                            next.label()
                        );
                        if let Err(e) = self.launcher.abort(key).await {
                            abort_failed = Some(e);
                        }
                    }
                } else if matches!(step.status, StepStatus::Running | StepStatus::Interrupted) {
                    // 和取消任务同一个洞：指令刚发出就撞上重启、会话号没落档的步骤，执行者可能
                    // 还在跑却停不到它——记一句排查日志。
                    log::warn!(
                        "[command-center] 跳过{}：它没有记会话号（指令刚发出就撞上重启的窗口），如果它的执行者还在跑，停不到它",
                        next.label()
                    );
                }
            }
        }
        if let Some(e) = abort_failed {
            log::warn!(
                "[command-center] 跳过{}：没能通知执行者停下，它这一轮可能还在跑：{e}",
                next.label()
            );
        }
        let event = step_event(
            &next,
            "step_skipped",
            format!("已跳过{}", next.label()),
            now,
        );
        self.push_event(event).await?;
        // 「你跳过的」也留一行：写下来就已解决（跳过是终态），只是历史里能看见。
        let (task_id, step_id, skipped_label, stop_at) =
            (next.task_id.clone(), next.id.clone(), next.label(), now);
        let _ = self
            .db(move |s| {
                s.add_step_stop(
                    &task_id,
                    &step_id,
                    StopKind::UserSkip,
                    &format!("{skipped_label}被你跳过了"),
                    None,
                    StopBy::User,
                    stop_at,
                    Some(stop_at),
                )
            })
            .await;
        self.retire_step(&step.id, "步骤已跳过，请求作废", now, false)
            .await;
        Ok(next)
    }

    /// 写回步骤（不带租约条件）并追加一条时间线，一个事务里完成。人的打断 / 推进 / 重试 /
    /// 跳过不走这里（它们走 [`Store::human_step_row`] 的事务）；现在用它的只有引擎侧两处：
    /// 人在停住的步骤会话里发了消息、这一步继续执行（`step_resumed`），分派者处置选了
    /// 「继续等」（`step_auto_wait`）。
    pub(super) async fn write_step_and_event(
        &self,
        step: &Step,
        event: NewEvent,
    ) -> Result<(), String> {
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
    /// 重试，并停止追踪它的会话——除非 `keep_session`：S5 的
    /// 延迟打断还要靠这条追踪把中止送到一个尚未开始的回合，等回合结束由巡检撤掉。
    pub(super) async fn retire_step(
        &self,
        step_id: &str,
        reason: &str,
        now: i64,
        keep_session: bool,
    ) {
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
            // 排队等送的话也一并作废（取消那条路在落库前已把它们记进时间线；别的收场
            // 路径正常都在收场事件里冲过队列，这里剩下的只是兜底）。
            rt.lead_pending_messages.remove(task_id);
            for step_id in step_ids {
                rt.retrying.remove(step_id);
            }
        }
        // 人在分派者会话里说话的那一轮还攥着发言权（`begin_lead_turn`）：它的归还只靠引擎看见
        // 「分派者这一轮结束了」，可上面已经把这条会话从引擎的视野里撤掉——不在这里还，之后这个
        // 任务里再发话、安排下一批都在等一块永远拿不到的牌子（收口批评审 R-A P1-2）。
        self.release_lead_turn(task_id);
        self.forget_requests(request_ids);
    }
}

// ── 人的步骤操作共用的落库办法（和换人重做 `handoff.rs::redo_step_row` 同构）────────────

impl Store {
    /// 打断 / 推进 / 重试 / 跳过这四个人的操作共用的落库（v0.10.1 需求4 评审修复，D-P2-8 的
    /// 另一半）：`BEGIN IMMEDIATE` 之后读这一步和它的任务**此刻**的行 → `compute` 照它们检查、
    /// 算出要写的整行（`Err` = 不可以，原话回给用户）→ 紧接着写、刷新所属任务的状态、提交。
    /// 检查与写入之间没有别的写入者——两个操作挤在一起时，后到的按此刻的行被挡下，不会拿
    /// 读出来的旧行把先到的刚写的那一行盖掉。
    ///
    /// 返回 (任务, 落库前的旧行, 落库后的新行)；这一步不在了 → `Ok(None)`。时间线由调用方
    /// 在事务外补（打断 / 推进有几句措辞要等副作用的结果才知道，重做那条路也是这么做的）。
    pub(super) fn human_step_row(
        &self,
        step_id: &str,
        compute: impl FnOnce(&Step, &Task) -> Result<Step, String>,
    ) -> Result<Option<(Task, Step, Step)>, String> {
        let conn = self.connect()?;
        let tx = immediate(&conn)?;
        let Some((step, task)) = step_with_task_row(&tx, step_id)? else {
            return Ok(None);
        };
        let next = compute(&step, &task)?;
        update_step_row(&tx, &next, None)?;
        refresh_task_status(&tx, &next.task_id, next.updated_at)?;
        tx.commit().map_err(db_err)?;
        Ok(Some((task, step, next)))
    }
}

/// 事务里读这一步和它的任务**此刻**的行（人的步骤操作与换人重做共用的读法）。
/// 这一步不在了 → `Ok(None)`；任务不在了报「没有找到」（按外键不该缺）。
pub(super) fn step_with_task_row(
    conn: &rusqlite::Connection,
    step_id: &str,
) -> Result<Option<(Step, Task)>, String> {
    let Some(step) = query_one(
        conn,
        &format!("SELECT {STEP_COLS} FROM steps WHERE id = ?1"),
        params![step_id],
        row_step,
    )?
    else {
        return Ok(None);
    };
    let task = query_one(
        conn,
        &format!("SELECT {TASK_COLS} FROM tasks WHERE id = ?1"),
        params![step.task_id],
        row_task,
    )?
    .ok_or_else(|| "没有找到这个步骤所属的任务".to_string())?;
    Ok(Some((step, task)))
}

/// 打断的检查与落库行：只有执行中的步骤可以打断；已有产出保留，卡住的标记一并清掉。
fn interrupted_row(step: &Step, now: i64) -> Result<Step, String> {
    if step.status != StepStatus::Running {
        return Err(format!(
            "只有执行中的步骤可以打断（现在是「{}」）",
            step.status.label()
        ));
    }
    let mut next = settled_step(step, StepStatus::Interrupted, Attention::None, now);
    next.error = None;
    Ok(next)
}

/// 推进「执行中」那一支的检查与落库行：补了一句话之后，卡住的标记清掉、记下进展时刻。
/// 不是执行中了（这一轮话送到的时候正好收场）→ 按此刻的状态说明，不写。
fn advanced_running_row(step: &Step, now: i64) -> Result<Step, String> {
    match step.status {
        StepStatus::Running => {}
        StepStatus::Queued | StepStatus::Ready => {
            return Err("这个步骤还没开始执行，不需要推进".to_string())
        }
        other => return Err(format!("这个步骤已经「{}」，不能再推进", other.label())),
    }
    let mut next = step.clone();
    if next.attention == Attention::Stuck {
        next.attention = Attention::None;
    }
    next.suspected_stuck = false;
    next.stuck_since = None;
    next.last_progress_at = Some(now);
    next.updated_at = now;
    Ok(next)
}

/// 推进「已打断 / 失败 / 受阻 / 已完成」那一支的检查与落库行：回到运行中，领一枚新租约。
fn advanced_restart_row(step: &Step, now: i64) -> Result<Step, String> {
    match step.status {
        StepStatus::Interrupted
        | StepStatus::Failed
        | StepStatus::Blocked
        | StepStatus::Completed => {}
        StepStatus::Queued | StepStatus::Ready => {
            return Err("这个步骤还没开始执行，不需要推进".to_string())
        }
        other => return Err(format!("这个步骤已经「{}」，不能再推进", other.label())),
    }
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
    Ok(next)
}

/// 重试的检查与落库行：只有失败、已打断或受阻的步骤可以重试；回到就绪，尝试与返工计数
/// 清零。
fn requeued_row(step: &Step, now: i64) -> Result<Step, String> {
    match step.status {
        StepStatus::Failed | StepStatus::Interrupted | StepStatus::Blocked => {}
        other => {
            return Err(format!(
                "只有失败、已打断或受阻的步骤可以重试（现在是「{}」）",
                other.label()
            ))
        }
    }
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
    Ok(next)
}

/// 跳过的检查与落库行：已经终态的不能再跳过；产出摘要、错误保留，卡住的标记清掉。
fn skipped_row(step: &Step, now: i64) -> Result<Step, String> {
    match step.status {
        StepStatus::Completed | StepStatus::Skipped | StepStatus::Cancelled => {
            return Err(format!(
                "这个步骤已经「{}」，不能再跳过",
                step.status.label()
            ))
        }
        _ => {}
    }
    let mut next = settled_step(step, StepStatus::Skipped, Attention::None, now);
    next.error = None;
    Ok(next)
}
