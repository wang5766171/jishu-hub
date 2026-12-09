//! 请分派者出方案：重试循环（带着纠正说明重出，最多 [`MAX_PLAN_TRIES`] 次；超时和人点停止都不重试）、
//! 没拿到方案时怎么收场、方案怎么落库（新任务拆步 / 改写方案怎么并）。这几段是一个整体，整块搬过来、不按行数切开。
//!
//! v0.10.1 需求4 L5：从 `mod.rs` 拆出，只搬位置、不改逻辑。

use std::collections::HashMap;
use std::sync::Arc;

use super::batch::DispatchJob;
use super::executor_mode::runs_automatically;
use super::launcher::{AskTurn, DISPATCH_STOPPED_ERR, DISPATCH_TIMEOUT_ERR};
use super::model::*;
use super::plan_build::{
    allocate_step_id, merge_replan, plan_summary, steps_from_plan, ReplanMerge,
};
use super::prompts::PlannedStep;
use super::{batch, batch_prompts, confirm, prompts, talk, CommandCenterService};
use crate::command_center::task_status_of;

/// 出方案最多请分派者 3 次。
pub(crate) const MAX_PLAN_TRIES: u32 = 3;

impl CommandCenterService {
    /// 请分派者出方案并落地。三种来路（[`DispatchJob`]）共用同一个重试循环：方案无效时
    /// 带着纠正说明重出，最多 [`MAX_PLAN_TRIES`] 次；超时不重试（那一轮还在跑）。
    /// 安排下一批专属的方案落地与放弃收场在 `batch.rs`。
    pub(super) async fn run_dispatch(
        self: Arc<Self>,
        task_id: String,
        job: DispatchJob,
    ) -> Result<Task, String> {
        // 整段拿着发言权：读现状 → 问（可能重试几次）→ 方案入库。排在后面的话（用户说话 /
        // 处置）要等方案落了地才发得出去，看到的才是新方案。
        let permit = self.dispatcher_permit(&task_id).await;
        let loaded = self
            .db({
                let task_id = task_id.clone();
                move |s| {
                    let task = s.get_task(&task_id)?;
                    let context = s.load_task_context(&task_id)?;
                    let steps = s.list_steps(&task_id)?;
                    let batches = s.list_batches(&task_id)?;
                    Ok((task, context, steps, batches))
                }
            })
            .await;
        let (task, context, all_steps, batches) = loaded?;
        // 出方案的等待时限（秒）：放弃时时间线上写明等了多久（v0.10.1 需求4 L3）。
        let timeout_secs = self.settings().dispatch_timeout_secs;
        // 方案里写了清单外的目录时，校验前先在这份内存清单上认它（admit_new_projects），所以可变；真正登记
        // 要等方案过了校验（register_new_projects），到那时按任务清单里原有的那份（`listed`）判断哪些是新目录。
        let listed: Vec<KnownProject> =
            prompts::projects_in_scope(&context.known_projects, &task.project_scope)
                .into_iter()
                .cloned()
                .collect();
        let mut projects: Vec<KnownProject> = listed.clone();
        // 任务限定了项目范围：清单是封闭的，清单外的目录不自动登记。
        let projects_locked = !task.project_scope.is_empty();
        let default_executor = task.executor_agent_id.clone().unwrap_or_default();
        // 重新分派只动最新批次：给它看的、要它合并的都是最新批次的步骤；新步骤的 id 却
        // 不能和任何批次的撞（任务批次）。
        let latest_no = all_steps.iter().map(|s| s.batch_no).max().unwrap_or(1);
        let current: Vec<Step> = all_steps
            .iter()
            .filter(|s| s.batch_no == latest_no)
            .cloned()
            .collect();
        let all_ids: Vec<String> = all_steps.iter().map(|s| s.id.clone()).collect();
        let prior = batch::PriorBatches::new(&batches, &all_steps);
        let (kind, batch_no) = match &job {
            DispatchJob::Initial => (DispatcherTurn::DISPATCH, None),
            DispatchJob::Replan(_) => (DispatcherTurn::REPLAN, None),
            DispatchJob::Batch { batch_no } => (DispatcherTurn::BATCH, Some(*batch_no)),
        };
        let batch_instruction = match batch_no {
            None => None,
            Some(no) => Some(
                batches
                    .iter()
                    .find(|b| b.no == no)
                    .and_then(|b| b.instruction.clone())
                    .ok_or_else(|| format!("第 {no} 批的安排已经撤回"))?,
            ),
        };
        let mut corrective: Option<String> = None;
        let mut last_error = String::new();
        let mut plan: Option<(Vec<PlannedStep>, String)> = None;
        let mut attempts = 0;
        for try_no in 1..=MAX_PLAN_TRIES {
            attempts = try_no;
            // 任务还在等方案吗？等方案的这几分钟里人可能取消了 / 删了（D1）。
            if !self.still_dispatching(&task.id).await? {
                let id = task.id.clone();
                return Err(self.landing_refused(&id, "这次分派").await);
            }
            let prompt = match &job {
                DispatchJob::Initial => prompts::dispatch_prompt(
                    &task.goal,
                    task.acceptance.as_deref(),
                    &projects,
                    projects_locked,
                    &default_executor,
                    task.executor_mode,
                    &context.known_agents,
                    corrective.as_deref(),
                ),
                DispatchJob::Replan(text) => prompts::replan_prompt(
                    &task.goal,
                    task.acceptance.as_deref(),
                    text,
                    &current,
                    &projects,
                    projects_locked,
                    &default_executor,
                    task.executor_mode,
                    &context.known_agents,
                    corrective.as_deref(),
                ),
                DispatchJob::Batch { batch_no } => batch_prompts::batch_prompt(
                    &task.goal,
                    task.acceptance.as_deref(),
                    batch_instruction.as_deref().unwrap_or_default(),
                    &prior.records(*batch_no),
                    &projects,
                    projects_locked,
                    &default_executor,
                    task.executor_mode,
                    &context.known_agents,
                    corrective.as_deref(),
                ),
            };
            let failure = match self
                .ask_dispatcher_holding(&permit, &task.id, kind, None, move |_, _| AskTurn {
                    prompt,
                    recorded_prompt: None,
                })
                .await
            {
                Err(e) => {
                    corrective = None;
                    Some(e)
                }
                Ok(text) => {
                    let checked = match prompts::parse_plan(&text) {
                        Some(doc) => {
                            // 方案里写了清单外的目录：本机真实存在的先只在内存清单上认它，再按（可能扩大了的）清单校验。
                            self.admit_new_projects(&task, &doc, &mut projects).await;
                            prompts::validate_plan(
                                &doc,
                                &prompts::PlanContext {
                                    projects: &projects,
                                    known_agents: &context.known_agents,
                                    projects_locked,
                                },
                            )
                        }
                        None => Err("输出里没有 JSON 对象".to_string()),
                    };
                    match checked {
                        Ok(validated) => {
                            plan = Some((validated, text));
                            None
                        }
                        Err(reason) => {
                            corrective = Some(reason.clone());
                            Some(reason)
                        }
                    }
                }
            };
            let Some(error) = failure else { break };
            // 人点了停止：这是人的决定，引擎不再自动重试（v0.10.1 需求4 L4，决策清单 D1 甲）——
            // 以前把它当「这次没拿到」自己再来，得连点三次才停。
            if error == DISPATCH_STOPPED_ERR {
                self.dispatch_stopped(&task, &job, &all_steps).await;
                return Err(error);
            }
            let give_up = try_no == MAX_PLAN_TRIES || error == DISPATCH_TIMEOUT_ERR;
            last_error = error.clone();
            // 时间线写不进去 = 任务已经关上（取消 / 删除）：到此为止，不再重试。
            let noted = self
                .push_event(NewEvent::new(
                    &task.id,
                    None,
                    "dispatch_failed",
                    format!(
                        "第 {try_no} 次没有拿到可执行的方案：{error}{}",
                        if give_up {
                            String::new()
                        } else {
                            // 带上第几次（v0.10.1 需求4 L3）：会话页签里的状态行照这一句写。
                            format!("，正在重试（第 {try_no} / {MAX_PLAN_TRIES} 次）")
                        }
                    ),
                    None,
                    self.now(),
                ))
                .await?;
            if noted.is_none() {
                let id = task.id.clone();
                return Err(self.landing_refused(&id, "这次分派").await);
            }
            if give_up {
                break;
            }
        }
        let Some((validated, text)) = plan else {
            match &job {
                DispatchJob::Batch { batch_no } => {
                    self.batch_gave_up(&task, *batch_no, &last_error, attempts)
                        .await
                }
                _ => {
                    self.dispatch_gave_up(&task, &all_steps, &last_error, attempts, timeout_secs)
                        .await
                }
            }
            return Err(if last_error.is_empty() {
                "没有拿到可执行的方案".to_string()
            } else {
                last_error
            });
        };
        // 记下这一版方案（装包后第四轮反馈：方案要在会话里直接看到）：读分派者会话时据此认出这一条回复
        // 是落了地的方案，画成方案卡片；没通过校验的尝试没有记录，不给人看。
        let (batch_no, reason, adjusted) = match &job {
            DispatchJob::Initial => (latest_no, None, false),
            DispatchJob::Replan(text) => (latest_no, Some(text.trim().to_string()), true),
            DispatchJob::Batch { batch_no } => (*batch_no, batch_instruction.clone(), false),
        };
        let parsed = prompts::parse_plan(&text);
        // 方案就要落地：它用到的、清单外的目录这时才真正登记成项目。登记不成这一版方案不落地。
        if let Some(doc) = &parsed {
            if let Err(error) = self.register_new_projects(&task, doc, &listed).await {
                let reason = format!("方案用到的目录没能登记成项目：{error}");
                self.close_dispatch(
                    &task,
                    if all_steps.is_empty() {
                        TaskStatus::Attention
                    } else {
                        task_status_of(&all_steps)
                    },
                    if all_steps.is_empty() {
                        format!("{reason}。处理后可以重新分派")
                    } else {
                        format!("方案没有改动：{reason}")
                    },
                )
                .await;
                return Err(error);
            }
        }
        // 记录随方案在同一个事务里落地：界面一看到任务离开「分派中」就会重读会话，晚一步写的记录赶不上。
        let record = parsed.map(|doc| {
            serde_json::json!({
                "plan": doc,
                "batch_no": batch_no,
                "reason": reason,
                "adjusted": adjusted,
            })
        });
        match job {
            DispatchJob::Initial => {
                self.apply_initial_plan(task, &validated, &text, record.as_ref())
                    .await
            }
            DispatchJob::Replan(_) => {
                self.apply_replan(
                    task,
                    current,
                    &all_steps,
                    &all_ids,
                    &validated,
                    record.as_ref(),
                )
                .await
            }
            DispatchJob::Batch { batch_no } => {
                self.apply_batch_plan(task, batch_no, &all_steps, &validated, record.as_ref())
                    .await
            }
        }
    }

    /// 出方案失败收场：没有步骤的任务转「需要处理」；已有步骤的按步骤重算
    /// （原方案保持不变）。
    async fn dispatch_gave_up(
        &self,
        task: &Task,
        steps: &[Step],
        error: &str,
        tries: u32,
        timeout_secs: u64,
    ) {
        let timed_out = error == DISPATCH_TIMEOUT_ERR;
        if steps.is_empty() {
            let text = if timed_out {
                // 写明等了多久、接下来人能做什么（v0.10.1 需求4 L3；会话页签里的状态行照这一句写）。
                format!(
                    "等待分派者回应超时，任务需要处理：出方案超过 {timeout_secs} 秒还没拿到可执行的方案。\
                     可以重试、调整方案或取消任务，也可以修改目标后重新分派，或换一个分派模型"
                )
            } else {
                format!(
                    "连续 {tries} 次都没有拿到可执行的方案：{error}。可以重试、调整方案或取消任务，\
                     也可以修改目标后重新分派，或换一个分派模型"
                )
            };
            self.close_dispatch(task, TaskStatus::Attention, text).await;
        } else {
            let text = if timed_out {
                "等待分派者回应超时，方案没有改动".to_string()
            } else {
                format!("连续 {tries} 次都没能调整方案：{error}；原方案保持不变")
            };
            self.close_dispatch(task, task_status_of(steps), text).await;
        }
    }

    /// 出方案那一轮被人停止的收场（v0.10.1 需求4 L4，决策清单 D1 甲、E13）：引擎不再重试。
    /// 没有步骤的任务转「需要你处理」，时间线上写明是人点的停止；已有步骤的方案没有改动、任务状态按步骤
    /// 重算（正在跑的步骤照常跑）；安排下一批时停下的，这一批撤掉、任务回到上一批的状态。
    async fn dispatch_stopped(&self, task: &Task, job: &DispatchJob, steps: &[Step]) {
        match job {
            DispatchJob::Batch { batch_no } => self.batch_stopped(task, *batch_no).await,
            _ if steps.is_empty() => {
                self.close_dispatch(
                    task,
                    TaskStatus::Attention,
                    "你点了停止，这次没有拿到方案，任务需要你处理。可以重试、调整方案或取消任务".to_string(),
                )
                .await
            }
            _ => {
                self.close_dispatch(
                    task,
                    task_status_of(steps),
                    "你点了停止，方案没有改动".to_string(),
                )
                .await
            }
        }
    }

    /// 分派收场（出方案失败、方案登记不成项目都走这里）：写一条 `dispatch_gave_up`，任务转到 `status`。
    /// 比较后再写（D1）：只有还在分派中的任务才转过去；等方案的这几分钟里被取消 / 删除的，什么都不写。
    pub(super) async fn close_dispatch(&self, task: &Task, status: TaskStatus, text: String) {
        let now = self.now();
        let mut next = task.clone();
        next.status = status;
        next.updated_at = now;
        let event = NewEvent::new(&task.id, None, "dispatch_gave_up", text, None, now);
        if let Ok(Some(written)) = self
            .db(move |s| s.transition_task(&next, &[TaskStatus::Dispatching], Some(&event)))
            .await
        {
            self.emit_event(&written);
        }
    }

    /// 任务此刻是否还在等分派者的方案。
    async fn still_dispatching(&self, task_id: &str) -> Result<bool, String> {
        let wanted = task_id.to_string();
        Ok(self
            .db(move |s| s.task_status(&wanted))
            .await?
            .is_some_and(|status| status == TaskStatus::Dispatching))
    }

    /// 异步结果落地时任务已经不在期待的状态：说清楚它现在怎么了（给界面的错误）。
    pub(super) async fn landing_refused(&self, task_id: &str, what: &str) -> String {
        let wanted = task_id.to_string();
        let current = self.db(move |s| s.task_status(&wanted)).await;
        match current {
            Ok(Some(TaskStatus::Cancelled)) => format!("任务已取消，{what}作废"),
            Ok(Some(TaskStatus::Done)) => {
                format!("{ERR_TASK_DONE}任务已完成，{what}作废")
            }
            Ok(None) => format!("任务已被删除，{what}作废"),
            _ => format!("任务的状态刚刚变了，{what}作废；请刷新后再试"),
        }
    }

    /// 新任务的方案落地：步骤入库（都是排队中，落进第 1 批），任务标题取方案里的标题。
    pub(super) async fn apply_initial_plan(
        &self,
        task: Task,
        plan: &[PlannedStep],
        dispatcher_output: &str,
        record: Option<&serde_json::Value>,
    ) -> Result<Task, String> {
        let now = self.now();
        let mut used: Vec<String> = Vec::new();
        let mut real: HashMap<String, String> = HashMap::new();
        for p in plan {
            let id = allocate_step_id(&task.id, &p.id, &mut used, 1);
            real.insert(p.id.clone(), id);
        }
        let steps = steps_from_plan(
            &task.id,
            plan,
            &|plan_id: &str| real.get(plan_id).cloned().unwrap_or_default(),
            1,
            1,
            now,
        );
        let mut next = task;
        if let Some(title) = prompts::parse_plan(dispatcher_output).and_then(|doc| doc.title) {
            let title = title.trim().to_string();
            if !title.is_empty() {
                next.title = title;
            }
        }
        next.plan_summary = Some(plan_summary(&steps));
        // R1：没勾「自动执行」时方案落地 ≠ 开始执行，任务停在「方案待确认」；勾了的直接开始
        // （v0.10.0 公司实测反馈轮第 1 条：按任务记，不再是一个全局开关）。分步指定的任务一律先确认
        // （`runs_automatically`：人要在确认时逐步选执行者）。
        let confirm_plan = !runs_automatically(&next);
        let awaiting = confirm_plan;
        next.status = confirm::status_after_plan(confirm_plan, &steps, false);
        next.updated_at = now;
        let listing = steps
            .iter()
            .map(|s| format!("{}. {}", s.position, s.title))
            .collect::<Vec<_>>()
            .join("；");
        let (kind, text) = if awaiting {
            (
                confirm::AWAITING_CONFIRMATION,
                confirm::awaiting_confirmation_text(steps.len(), false),
            )
        } else {
            (
                "plan_ready",
                format!("分派者已给出方案（共 {} 步）：{listing}", steps.len()),
            )
        };
        let mut events = vec![NewEvent::new(&next.id, None, kind, text, None, now)];
        events.extend(talk::plan_record_event(&next.id, record, now));
        let stored = next.clone();
        // 比较后再写（D1）：任务此刻还在分派中才落地；被取消 / 删除的，方案作废。
        let written = self
            .db(move |s| s.apply_plan(&stored, &steps, &[], &[], &events))
            .await?;
        let Some(written) = written else {
            let id = next.id.clone();
            return Err(self.landing_refused(&id, "方案").await);
        };
        self.emit_all(&written);
        Ok(next)
    }

    /// 改写方案落地。取最简单且一致的一条规则：
    /// - **已完成的步骤保持不变**；
    /// - **还没开始的步骤**（排队中 / 就绪）被新方案整体替换：新方案里沿用原
    ///   id 的，内容按新方案改写；没再出现的，删除；新 id，新增；
    /// - **正在执行 / 已打断 / 失败 / 受阻的步骤**原样保留，除非新方案里不再有
    ///   它的 id——那就标记为跳过（执行中的先中止，名下未完结的请求作废）；
    /// - 旧步骤的位置不动，新步骤接在现有最大序号后面（留下的旧步骤在前）；依赖
    ///   按 id 对应。
    ///
    /// 只动**最新批次**（任务批次）：`existing` 是它的步骤，前面批次的步骤不参与合并、
    /// 不会被删或标跳过；`all_steps` 是任务的全部步骤，只用来保证新步骤的 id 与序号
    /// 不和任何批次撞。
    pub(super) async fn apply_replan(
        &self,
        task: Task,
        existing: Vec<Step>,
        all_steps: &[Step],
        all_ids: &[String],
        plan: &[PlannedStep],
        record: Option<&serde_json::Value>,
    ) -> Result<Task, String> {
        let now = self.now();
        let next_position = all_steps.iter().map(|s| s.position).max().unwrap_or(0) + 1;
        let ReplanMerge {
            insert,
            delete,
            skipped,
            skipped_running,
            events,
            executor_changes,
            redone,
        } = merge_replan(&task.id, &existing, plan, all_ids, next_position, now);
        let mut final_steps: Vec<Step> = existing
            .iter()
            .filter(|e| !delete.contains(&e.id) && !skipped.iter().any(|s| s.id == e.id))
            // 换执行者重做的步骤（v0.10.1 需求6 H14）：行还是这一行，按重做后的样子算。
            .map(|e| {
                redone
                    .iter()
                    .find(|(before, _)| before.id == e.id)
                    .map(|(_, after)| after.clone())
                    .unwrap_or_else(|| e.clone())
            })
            .collect();
        final_steps.extend(skipped.iter().cloned());
        final_steps.extend(insert.iter().cloned());
        final_steps.sort_by_key(|s| s.position);
        let mut next = task;
        next.plan_summary = Some(plan_summary(&final_steps));
        // R1：新方案里还有没开始的步骤，就再过一次确认门（任务勾了「自动执行」的不再确认）；
        // 已经在跑的照常跑。
        let queued = final_steps
            .iter()
            .filter(|s| s.status == StepStatus::Queued)
            .count();
        // R1 里的「勾了自动执行」：分步指定的任务不算勾（一律先确认，逐步选执行者）。
        next.status = confirm::status_after_plan(!runs_automatically(&next), &final_steps, true);
        next.updated_at = now;
        let stored = next.clone();
        let skipped_ids: Vec<String> = skipped.iter().map(|s| s.id.clone()).collect();
        // 落库后要按 id 清「重启后重新执行」的标记；`delete`（被删的旧步骤 id）本身要交给下面那个
        // 取所有权的闭包，先抄一份。
        let deleted_ids: Vec<String> = delete.clone();
        let mut all_events = events;
        if next.status == TaskStatus::Confirming {
            all_events.push(NewEvent::new(
                &next.id,
                None,
                confirm::AWAITING_CONFIRMATION,
                confirm::awaiting_confirmation_text(queued, true),
                None,
                now,
            ));
        }
        all_events.extend(talk::plan_record_event(&next.id, record, now));
        // 主智能体按用户的要求改了哪一步的执行者：各记一条时间线（v0.10.1 需求4 S9），和方案在同一个
        // 事务里落地。
        all_events.extend(
            executor_changes
                .iter()
                .map(|(step, before)| self.executor_change_event(step, before.as_deref(), &next, now)),
        );
        // 换执行者重做的步骤：方案落库到交接登记完之间不让巡检推进（否则这一步可能带着一个没登记交接的
        // 临时键就起跑了，v0.10.1 需求6）。巡检撞上这把锁会直接跳过这一轮，不会卡住。
        let _hold_tick = if redone.is_empty() {
            None
        } else {
            Some(self.tick_lock.lock().await)
        };
        // 重做的旧行整行覆盖成重做后的样子（和标为跳过的旧行走同一个入口）。
        let overwritten: Vec<Step> = skipped
            .iter()
            .cloned()
            .chain(redone.iter().map(|(_, after)| after.clone()))
            .collect();
        let written = self
            .db(move |s| s.apply_plan(&stored, &insert, &delete, &overwritten, &all_events))
            .await?;
        // 比较后再写（D1）：任务被取消 / 删除了，新方案作废——不中止任何回合。
        let Some(written) = written else {
            let id = next.id.clone();
            return Err(self.landing_refused(&id, "新方案").await);
        };
        self.emit_all(&written);
        // 上一轮留下的请求作废、排定的重试清掉；再在步骤会话上切段，把上一位执行者的记录交给新的执行者
        // （`handoff.rs`）。用户这次的要求就是「不满意的地方」。
        for (before, _) in &redone {
            self.retire_step(&before.id, "这一步换执行者重做，请求作废", now, false)
                .await;
        }
        if !redone.is_empty() {
            let reason = record
                .and_then(|value| value.get("reason"))
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default();
            self.register_redo_handoffs(&next, &redone, reason).await;
        }
        drop(_hold_tick);
        // 新方案不再保留的旧步骤行（已经结束的）：连同「重启后重新执行」的标记一起清掉，
        // 免得之后恰好有个同 id 的步骤白白带着这个标记。还在执行中的那些走 `retire_step`，里面一并清。
        for step_id in &deleted_ids {
            self.take_restart_retry(step_id);
        }
        // 先落盘再起副作用：新方案不再保留的执行中步骤，现在才中止。
        for step_id in &skipped_running {
            if let Some(key) = self.tracked_key_for_step(step_id) {
                self.mark_abort_requested(&key);
                let _ = self.launcher.abort(key).await;
            }
        }
        for step_id in &skipped_ids {
            self.retire_step(step_id, "新方案不再包含这一步，请求作废", now, false)
                .await;
        }
        Ok(next)
    }

    /// 一批时间线事件逐个发出去（安排下一批的流程在 `batch.rs` 里也用它）。
    pub(super) fn emit_all(&self, events: &[TaskEvent]) {
        for ev in events {
            self.emit_event(ev);
        }
    }
}
