//! 请分派者出方案：重试循环（带着纠正说明重出，最多 [`MAX_PLAN_TRIES`] 次；超时、人点停止、上一轮还没收场
//! 都不重试）、没拿到方案时怎么收场、方案怎么落库（新任务拆步 / 改写方案怎么并）。这几段是一个整体，整块搬过来、
//! 不按行数切开。
//!
//! v0.10.1 需求4 L5：从 `mod.rs` 拆出。拆的时候只搬位置；此后本版往里加了三样——出方案超时的收场、
//! 出方案时人点停止的收场（L3 / L4，`dispatch_gave_up` / `dispatch_stopped`）、换执行者重做的落地
//! （需求6，`apply_replan` 里标了 `redone` 的那几段），以及评审修复里「上一轮还没收场就不发新一轮」的收场
//! （`DISPATCH_BUSY_ERR`）。

use std::collections::HashMap;
use std::sync::Arc;

use super::batch::DispatchJob;
use super::engine::step_event;
use super::executor_mode::runs_automatically;
use super::launcher::{AskTurn, DISPATCH_BUSY_ERR, DISPATCH_STOPPED_ERR, DISPATCH_TIMEOUT_ERR};
use super::model::*;
use super::plan_build::{
    allocate_step_id, check_replan_refs, expand_kept_steps, plan_summary, replan_landing,
    steps_from_plan, ReplanLanding,
};
use super::prompts::PlannedStep;
use super::reply_parse;
use super::step_agent::agent_name_with;
use super::{batch, confirm, prompts, talk, CommandCenterService};

/// 出方案最多请分派者 3 次。
pub(crate) const MAX_PLAN_TRIES: u32 = 3;

/// 调整方案没成时，把校验原因交回主智能体让它改了再交，最多交回这么几轮（v0.10.3 需求3 批次05，
/// 代定 E(需求3)-14：2 轮是「重试多次」与「别把它拖穿」的平衡——连考卷层的 3 次在内，一个调整要求数
/// 最多被模型尝试 9 次，仍不过才停下在会话卡里问人；超时 / 没发出去 / 人点停不算参数问题，不交回）。
pub(crate) const MAX_REPLAN_RETRIES: u32 = 2;

/// 解析分派者交的方案，重出方案的那一种把简写展开（v0.10.2 需求15，02 第 7 节）：只写了 id 的
/// 步骤按当前方案补成完整的一步，校验、登记、记录用的都是展开后的。初次出方案和安排下一批没有
/// 「当前方案」，简写了也不展开（校验会以「要给这一步写个标题」拦下）。`all_steps` 是任务全部步骤
/// （简写展开时依赖可能指到前面批次，2026-12-26 批次06）。
fn parse_replan_output(
    text: &str,
    job: &DispatchJob,
    current: &[Step],
    all_steps: &[Step],
    task_id: &str,
) -> Option<reply_parse::PlanDoc> {
    let mut doc = prompts::parse_plan(text)?;
    if matches!(job, DispatchJob::Replan(_)) {
        expand_kept_steps(&mut doc, current, all_steps, task_id);
    }
    Some(doc)
}

impl CommandCenterService {
    /// 请分派者出方案并落地。三种来路（[`DispatchJob`]）共用同一个重试循环：方案无效时
    /// 带着纠正说明重出，最多 [`MAX_PLAN_TRIES`] 次；超时不重试（那一轮还在跑）；上一轮还没收场不重试
    /// （这一轮根本没发出去，再试也发不出去）。
    /// `initial_corrective`（v0.10.1「出方案改成一段」第二段 1）：手里**已经知道**的方案问题
    /// （主智能体在对话里交来的方案没过校验）——第一张考卷就带着它，不用先空着问一遍。
    /// 其余调用方传 `None`，行为不变。
    /// 安排下一批专属的方案落地与放弃收场在 `batch.rs`。
    pub(super) async fn run_dispatch(
        self: Arc<Self>,
        task_id: String,
        job: DispatchJob,
        initial_corrective: Option<String>,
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
                    // 【执行者推荐】的取料（v0.10.3 需求1）：台账按任务范围读（走查 B6），与别的
                    // 一起读，少开一条连接。
                    let tags = s.list_agent_tags()?;
                    let (scope_agents, scope_roles) =
                        super::agent_dataset::task_record_scope(&task, &steps, &tags);
                    let records = s.list_dispatch_records_for(&scope_agents, &scope_roles)?;
                    Ok((task, context, steps, batches, records, tags))
                }
            })
            .await;
        let (task, context, all_steps, batches, records, tags) = loaded?;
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
        // 没限定范围：考卷里的清单设上限（v0.10.2 需求15，02 第 7 节）——这个任务已经用到的
        // + 最近用过的 30 个（`listed` 建任务那一刻就按最近活跃排）。校验照旧对全量清单做，
        // 只是考卷上不列，末尾说一句「另有 M 个没有列出」。
        let (exam_projects, projects_omitted) = if projects_locked {
            (listed.clone(), 0)
        } else {
            let used: Vec<String> = all_steps.iter().map(|s| s.project_path.clone()).collect();
            prompts::capped_projects(&listed, &used, prompts::EXAM_PROJECTS_CAP)
        };
        let default_executor = task.executor_agent_id.clone().unwrap_or_default();
        // 【执行者推荐】段（v0.10.3 需求1，确认15）：台账按角色算排序，只列这个任务能被分派的
        // 智能体（建任务那一刻的可用清单）；没有可推荐的整段为空、考卷不带。
        let recommendations =
            prompts::agent_recommendations_seg(&super::agent_dataset::recommendation_lines(
                &super::agent_dataset::recommend_executors(&records, &tags, &context.known_agents),
                &default_executor,
            ));
        // 重新分派只动最新批次：给它看的、要它合并的都是最新批次的步骤；新步骤的 id 却
        // 不能和任何批次的撞（任务批次）。
        let latest_no = all_steps.iter().map(|s| s.batch_no).max().unwrap_or(1);
        let current: Vec<Step> = all_steps
            .iter()
            .filter(|s| s.batch_no == latest_no)
            .cloned()
            .collect();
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
        // 【自你上次看过以后】一轮只取一次（02 的 14.1）：重试的那几张考卷不带新截点，
        // 同一次轮次里的后续拼装不要把自己刚写的当成「上次」。首次出方案（Initial）不带——
        // 那时还没有「上次」。
        let since_seen = match &job {
            DispatchJob::Initial => String::new(),
            _ => self.since_seen_of(&task.id).await,
        };
        let mut corrective: Option<String> = initial_corrective;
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
            let exam = match &job {
                DispatchJob::Initial => prompts::ExamKind::Initial,
                DispatchJob::Replan(_) => prompts::ExamKind::Replan,
                DispatchJob::Batch { .. } => prompts::ExamKind::Batch,
            };
            let batch_records = match &job {
                DispatchJob::Batch { batch_no } => prior.records(*batch_no),
                _ => Vec::new(),
            };
            let prompt = prompts::dispatcher_exam(
                exam,
                &prompts::ExamArgs {
                    goal: &task.goal,
                    acceptance: task.acceptance.as_deref(),
                    task_id: &task.id,
                    instruction: match &job {
                        DispatchJob::Replan(text) => text.as_str(),
                        _ => batch_instruction.as_deref().unwrap_or_default(),
                    },
                    current: &current,
                    history: &batch_records,
                    projects: &exam_projects,
                    projects_locked,
                    projects_omitted,
                    default_executor: &default_executor,
                    recommendations: &recommendations,
                    known_agents: &context.known_agents,
                    corrective: corrective.as_deref(),
                    since_seen: &since_seen,
                    worktree: task.worktree_mode,
                    integration_branch: task
                        .integration_branch
                        .as_deref()
                        .map(str::trim)
                        .filter(|b| !b.is_empty())
                        .unwrap_or("（还没记下，按主检出当前的分支）"),
                },
            );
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
                    let checked =
                        match parse_replan_output(&text, &job, &current, &all_steps, &task.id) {
                            Some(doc) => {
                                self.admit_and_validate_plan(
                                    &task,
                                    &doc,
                                    &all_steps,
                                    &mut projects,
                                    &context.known_agents,
                                )
                                .await
                                // 调整方案：依赖换算对着此刻的行再查一道（2026-12-26 批次06 反馈）——校验层
                                // 只查了「存在」，换算落空以前静默变空串；对不上点名是哪一条，带着纠正说明重出。
                                .and_then(|validated| {
                                    if matches!(job, DispatchJob::Replan(_)) {
                                        check_replan_refs(
                                            &task.id, &current, &all_steps, &validated,
                                        )?;
                                    }
                                    Ok(validated)
                                })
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
                if matches!(job, DispatchJob::Replan(_)) {
                    self.note_plan_issue(&task.id, "被你点停了，方案没有改动".to_string())
                        .await;
                }
                return Err(error);
            }
            // 上一轮还没收场、这一轮没发出去：照超时同样处理，不重试（再试还是发不出去）。
            let not_sent = error == DISPATCH_BUSY_ERR;
            let give_up = try_no == MAX_PLAN_TRIES || error == DISPATCH_TIMEOUT_ERR || not_sent;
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
                        .await;
                    // 调整方案没成功要让人看见（02 的 17.3）：在跑的任务这一下只是回到原方案，
                    // 任务不停，不记一条 `plan_issue` 就只剩时间线上几行字。
                    if matches!(job, DispatchJob::Replan(_)) {
                        let why = if last_error == DISPATCH_TIMEOUT_ERR {
                            format!("等待超时：出方案超过 {timeout_secs} 秒还没拿到")
                        } else if last_error == DISPATCH_BUSY_ERR {
                            "被搅了：分派者上一轮还没停下来，这一轮没有发出去".to_string()
                        } else {
                            format!("没通过校验：{last_error}")
                        };
                        self.note_plan_issue(&task.id, why).await;
                    }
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
        let parsed = parse_replan_output(&text, &job, &current, &all_steps, &task.id);
        // 调整方案落地前的影响面回执与确认门（v0.10.3 需求3 批次06 反馈，`replan_gate.rs`）：校验通过先算
        // 「将停掉 N 个在跑 / 新建 M 个 / 跳过 K 个 / 原地改 R 个」写进时间线；会停掉在跑步骤的（N > 0）先把回执
        // 连同「确认落地 / 放弃」交回分派者（审批档同款），确认了才落地。收场（任务回原状态、plan_issue）在那边做过。
        if let DispatchJob::Replan(instruction) = &job {
            self.replan_impact_gate(&permit, &task, instruction, &all_steps, &validated)
                .await?;
        }
        // 方案就要落地：它用到的、清单外的目录这时才真正登记成项目。登记不成这一版方案不落地。
        if let Some(doc) = &parsed {
            if let Err(error) = self.register_new_projects(&task, doc, &listed).await {
                let reason = format!("方案用到的目录没能登记成项目：{error}");
                self.close_dispatch(
                    &task,
                    if all_steps.is_empty() {
                        TaskStatus::Attention
                    } else {
                        confirm::status_when_plan_unchanged(&task, &all_steps)
                    },
                    if all_steps.is_empty() {
                        format!("{reason}。处理后可以重新分派")
                    } else {
                        format!("方案没有改动：{reason}")
                    },
                )
                .await;
                if matches!(job, DispatchJob::Replan(_)) {
                    self.note_plan_issue(&task.id, format!("没通过校验：{reason}"))
                        .await;
                }
                return Err(error);
            }
        }
        // 记录随方案在同一个事务里落地：界面一看到任务离开「分派中」就会重读会话，晚一步写的记录赶不上。
        let record = parsed.as_ref().map(|doc| {
            serde_json::json!({
                "plan": doc,
                "batch_no": batch_no,
                "reason": reason,
                "adjusted": adjusted,
            })
        });
        match job {
            DispatchJob::Initial => {
                self.apply_initial_plan(
                    task,
                    &validated,
                    parsed.as_ref(),
                    record.as_ref(),
                    &[TaskStatus::Dispatching],
                )
                .await
            }
            // 落地事务里退回（依赖对着此刻的行对不上，2026-12-26 批次06 的第二道）或写库出错：方案没有
            // 改动，任务回原方案该在的状态、记一条 `plan_issue`——以前这种错直接往上抛，任务停在「分派中」。
            DispatchJob::Replan(_) => {
                let task_for_close = task.clone();
                match self.apply_replan(task, &validated, record.as_ref()).await {
                    Ok(next) => Ok(next),
                    Err(error) => {
                        let text = format!("没能落地调整方案：{error}；原方案保持不变");
                        self.close_dispatch(
                            &task_for_close,
                            confirm::status_when_plan_unchanged(&task_for_close, &all_steps),
                            text,
                        )
                        .await;
                        self.note_plan_issue(&task_for_close.id, format!("没能落地：{error}"))
                            .await;
                        Err(error)
                    }
                }
            }
            DispatchJob::Batch { batch_no } => {
                self.apply_batch_plan(task, batch_no, &all_steps, &validated, record.as_ref())
                    .await
            }
        }
    }

    /// 出方案失败收场：没有步骤的任务转「需要处理」；已有步骤的，方案没有改动，任务回到
    /// 「方案没改动时该在的状态」（[`confirm::status_when_plan_unchanged`]：人确认过的按步骤重算；
    /// 还没人确认过的仍在等确认）。
    async fn dispatch_gave_up(
        &self,
        task: &Task,
        steps: &[Step],
        error: &str,
        tries: u32,
        timeout_secs: u64,
    ) {
        let timed_out = error == DISPATCH_TIMEOUT_ERR;
        let not_sent = error == DISPATCH_BUSY_ERR;
        if steps.is_empty() {
            let text = if timed_out {
                // 写明等了多久、接下来人能做什么（v0.10.1 需求4 L3；会话页签里的状态行照这一句写）。
                format!(
                    "等待分派者回应超时，任务需要处理：出方案超过 {timeout_secs} 秒还没拿到可执行的方案。\
                     可以重试、调整方案或取消任务，也可以修改目标后重新分派，或换一个分派模型"
                )
            } else if not_sent {
                // 这一轮没发出去：主智能体上一轮没答完的那一轮一直没收场（v0.10.1 需求4 评审修复）。
                "分派者上一轮还没停下来，这次没有重新出方案。可以重试、调整方案或取消任务，\
                 也可以修改目标后重新分派，或换一个分派模型"
                    .to_string()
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
            } else if not_sent {
                "分派者上一轮还没停下来，方案没有改动".to_string()
            } else {
                format!("连续 {tries} 次都没能调整方案：{error}；原方案保持不变")
            };
            self.close_dispatch(task, confirm::status_when_plan_unchanged(task, steps), text)
                .await;
        }
    }

    /// 出方案那一轮被人停止的收场（v0.10.1 需求4 L4，决策清单 D1 甲、E13）：引擎不再重试。
    /// 没有步骤的任务转「需要你处理」，时间线上写明是人点的停止；已有步骤的方案没有改动、任务回到
    /// 「方案没改动时该在的状态」（正在跑的步骤照常跑；还没人确认过的方案仍在等人确认）；安排下一批时停下的，
    /// 这一批撤掉、任务回到上一批的状态。
    pub(super) async fn dispatch_stopped(&self, task: &Task, job: &DispatchJob, steps: &[Step]) {
        match job {
            DispatchJob::Batch { batch_no } => self.batch_stopped(task, *batch_no).await,
            _ if steps.is_empty() => {
                self.close_dispatch(
                    task,
                    TaskStatus::Attention,
                    "你点了停止，这次没有拿到方案，任务需要你处理。可以重试、调整方案或取消任务"
                        .to_string(),
                )
                .await
            }
            _ => {
                self.close_dispatch(
                    task,
                    confirm::status_when_plan_unchanged(task, steps),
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

    /// 记一条「调整方案没成功」（v0.10.2 需求15 批次02，02 的 17.3）：说清是等待超时、被什么搅了
    /// 还是没通过校验。任务不停（现状）；这条经 14.1 那一段带给主会话，任务详情带着它
    /// （`Task.last_plan_issue`，之后有方案成功落地时清空）。
    pub(super) async fn note_plan_issue(&self, task_id: &str, text: String) {
        let _ = self
            .push_event(NewEvent::new(
                task_id,
                None,
                "plan_issue",
                text,
                None,
                self.now(),
            ))
            .await;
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
    /// `doc` 是方案本体（取标题用；对话里交上来的直接就是它，引擎问出来的传解析结果）。
    /// `from` 是「比较后再写」（D1）认的**此刻**状态：引擎问出来的方案落地时任务是
    /// 「分派中」；对话里交上来的方案落地时任务是「还没有方案」（Pending）——都在
    /// 落地的那个事务里比，不能先改状态再落地。
    pub(super) async fn apply_initial_plan(
        &self,
        task: Task,
        plan: &[PlannedStep],
        doc: Option<&prompts::PlanDoc>,
        record: Option<&serde_json::Value>,
        from: &[TaskStatus],
    ) -> Result<Task, String> {
        let now = self.now();
        let mut used: Vec<String> = Vec::new();
        let mut real: HashMap<String, String> = HashMap::new();
        for p in plan {
            let id = allocate_step_id(&task.id, &p.id, &mut used, 1);
            real.insert(p.id.clone(), id);
        }
        let mut steps = steps_from_plan(
            &task.id,
            plan,
            &|plan_id: &str| real.get(plan_id).cloned().unwrap_or_default(),
            1,
            1,
            now,
            &[],
        );
        // 落库前把编号排成连续的 1 … N（02 第 5 条）：初次方案本来就是，过一遍是立规矩。
        let moved = super::plan_build::renumber(&mut steps);
        let mut next = task;
        if let Some(title) = doc.and_then(|doc| doc.title.as_deref()) {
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
        // 带模型的步骤各记一句「模型用 …」（2026-12-24 批次02 反馈）。
        events.extend(super::plan_build::model_set_events(&steps));
        events.extend(talk::plan_record_event(&next.id, record, now));
        // 记第 1 版方案修订（v0.10.2 需求15，02 第 7 条）：和 `plan_adopted` 在同一个事务里。
        let revision = super::plan_revisions::NewPlanRevision {
            source: super::plan_revisions::SOURCE_INITIAL,
            actor: super::plan_revisions::ACTOR_LEAD,
            reason: None,
            summary: format!("初次出方案，共 {} 步", steps.len()),
            plan_json: super::plan_revisions::plan_snapshot_json(&steps),
            settings_json: None,
        };
        let stored = next.clone();
        let from = from.to_vec();
        // 落地后数据集记账要用步骤行，闭包拿走一份克隆。
        let landed_steps = steps.clone();
        // 方案里的标题（确认87）：只在人没改过名时才落库（条件写在 apply_plan 的事务里；
        // 改过的名字保留）。next.title 已被方案标题盖过，这里传的就是它。
        let plan_title = next.title.clone();
        // 比较后再写（D1）：任务此刻还在 `from` 里的状态才落地；被取消 / 删除的，方案作废。
        let written = self
            .db(move |s| {
                s.apply_plan(
                    &stored,
                    &steps,
                    &[],
                    &[],
                    &events,
                    &moved,
                    Some(&revision),
                    &from,
                    Some(&plan_title),
                )
            })
            .await?;
        let Some(written) = written else {
            let id = next.id.clone();
            return Err(self.landing_refused(&id, "方案").await);
        };
        self.record_landed_dispatches(&next, plan, &landed_steps)
            .await;
        // 方案落地 = 任务又动起来了：从「已清过树」的名单里拿出去（多批任务每批收场都要清一遍）。
        self.rearm_worktree_sweep(&next.id);
        self.emit_all(&written);
        Ok(next)
    }

    /// 初次方案 / 下一批方案落地成功之后往数据集记账（v0.10.3 需求1）：新步骤里写了执行者的
    /// 各记一笔（plan 与落库的步骤同序，`steps_from_plan` 保序）；没写执行者的 = 用默认，不记。
    /// 台账是分析数据，不跟方案落地同一个事务——落地成了记不上（比如应用此刻被杀）只少一笔统计。
    pub(super) async fn record_landed_dispatches(
        &self,
        task: &Task,
        plan: &[PlannedStep],
        landed: &[Step],
    ) {
        let records: Vec<super::agent_dataset::NewDispatchRecord> = plan
            .iter()
            .zip(landed.iter())
            .filter(|(p, _)| super::agent_dataset::dispatch_worth_recording(p.agent_id.as_deref()))
            .map(|(p, step)| super::agent_dataset::NewDispatchRecord {
                task_id: task.id.clone(),
                step_id: Some(step.id.clone()),
                step_no: Some(step.position),
                agent_id: p.agent_id.clone().unwrap_or_default(),
                previous_agent: None,
                role_tag: p.role.clone(),
                step_title: step.title.clone(),
                source: p.source,
            })
            .collect();
        if records.is_empty() {
            return;
        }
        let at = self.now();
        let task_id = task.id.clone();
        let count = records.len();
        match self
            .db(move |s| s.insert_dispatch_records(&records, at))
            .await
        {
            Ok(()) => log::info!(
                "[command-center] agent_dataset: 方案落地记了 {count} 笔分派（任务 {task_id}）"
            ),
            Err(e) => {
                log::warn!("[command-center] agent_dataset: 分派记录没写上（{task_id}）：{e}")
            }
        }
    }

    /// 校验一份方案（`run_dispatch` 的重试循环与对话里交上来的方案共用，v0.10.1「出方案改成一段」
    /// 第一段抽出来的「校验」段）：先在这份**内存清单**上认下方案里写的、本机真实存在的清单外
    /// 目录（[`Self::admit_new_projects`]），再按（可能扩大了的）清单校验。清单与已知的执行智能体
    /// 由调用方备好：`run_dispatch` 整个重试循环共用一份（认下的目录下一次重试还在清单里）；
    /// 对话里交上来的用任务清单里原有的那份起头。校验不过 → 原因原样返回，不写时间线、不改任务。
    async fn admit_and_validate_plan(
        &self,
        task: &Task,
        doc: &prompts::PlanDoc,
        steps: &[Step],
        projects: &mut Vec<KnownProject>,
        known_agents: &[String],
    ) -> Result<Vec<PlannedStep>, String> {
        self.admit_new_projects(task, doc, projects).await;
        // 模型候选（2026-12-24 批次02 反馈）：方案里写了 model / provider 的步骤
        // 查「在不在候选里」。按方案里出现的实效执行者把接入层的探针解析成普通映射
        // （探针要看应用状态，阻塞调用进阻塞线程），解析好再进纯函数校验；没注册探针
        // （单测 / 嵌入）传 `None`，校验只做成对那道。
        let model_catalog = self.model_catalog_for(doc, task, known_agents).await?;
        let validated = prompts::validate_plan(
            doc,
            &prompts::PlanContext {
                projects,
                known_agents,
                projects_locked: !task.project_scope.is_empty(),
                // 沿用会话的校验用（v0.10.3 需求10）：任务此刻的全部步骤与默认执行者。
                task_id: &task.id,
                steps,
                default_executor: task.executor_agent_id.as_deref(),
                model_options: model_catalog.as_ref(),
            },
            // v0.10.2 需求16：开了 Worktree 模式的任务才认方案里的 worktree 字段。
            task.worktree_mode,
        )?;
        // 同一个会话同一时间只能有一轮（v0.10.3 需求10，确认45）：这次落地里共用同一个会话的
        // 步骤之间必须有先后依赖，不满足整份退回。
        super::plan_build::check_session_dependencies(&task.id, &validated, steps)?;
        Ok(validated)
    }

    /// 方案校验用的模型候选映射：键 = 方案步骤的实效执行者（写了且在清单里的
    /// 执行者，否则任务的默认执行者），值 = 那家的候选清单或拒绝原因。接入层没交探针时返回
    /// `None`（校验只做成对那道，不查候选）。探针的阻塞调用进阻塞线程。
    async fn model_catalog_for(
        &self,
        doc: &prompts::PlanDoc,
        task: &Task,
        known_agents: &[String],
    ) -> Result<Option<prompts::ModelCatalog>, String> {
        let Some(probe) = self.model_options_probe() else {
            return Ok(None);
        };
        let mut executors: Vec<String> = Vec::new();
        for step in &doc.steps {
            let agent = step
                .agent
                .as_deref()
                .map(str::trim)
                .filter(|a| !a.is_empty() && known_agents.iter().any(|k| k.as_str() == *a));
            let executor = agent
                .map(str::to_string)
                .or_else(|| task.executor_agent_id.clone())
                .unwrap_or_default();
            if !executors.contains(&executor) {
                executors.push(executor);
            }
        }
        let resolved = tokio::task::spawn_blocking(move || {
            executors
                .into_iter()
                .map(|executor| {
                    let options = probe(&executor);
                    (executor, options)
                })
                .collect::<Vec<(String, Result<Vec<(String, String)>, String>)>>()
        })
        .await
        .map_err(|e| format!("后台操作异常结束：{e}"))?;
        Ok(Some(
            resolved
                .into_iter()
                .map(|(executor, options)| {
                    let value = match options {
                        Ok(pairs) => prompts::ModelOptions::Options(pairs),
                        Err(reason) => prompts::ModelOptions::Refused(reason),
                    };
                    (executor, value)
                })
                .collect(),
        ))
    }

    /// 对话里交上来的方案落地（工具调用当场校验落地、回复文字里的动作块，同一条路；
    /// v0.10.1「出方案改成一段」第一段抽出来的「落地」段）：任务此刻还没有方案才接
    /// （被取消 / 删除、或已经有方案的，原因原样返回，不写时间线、不改任务），校验、
    /// 把方案用到的清单外目录登记成项目、连记录一起落库。记录里带 `handed`（怎么交来的：
    /// 工具调用的号，或「文字」）——读会话时靠它认出卡片画在哪条消息后面（第二段做）。
    /// **不拿「发言权」**：人在和主智能体说话的这一轮正攥着它（`lead_turns`），落地再去
    /// 拿就是死锁（工具等落地、落地等这一轮结束、这一轮又在等工具返回）。
    /// 返回落库后的任务和步数。
    pub(super) async fn land_handed_plan(
        &self,
        task_id: &str,
        doc: &prompts::PlanDoc,
        acceptance: Option<String>,
        handed: serde_json::Value,
    ) -> Result<(Task, usize), String> {
        let wanted = task_id.to_string();
        let found = self
            .db(move |s| {
                let Some((task, steps)) = s.get_task_with_steps(&wanted)? else {
                    return Ok(None);
                };
                let context = s.load_task_context(&wanted)?;
                Ok(Some((task, steps, context)))
            })
            .await?;
        let Some((task, steps, context)) = found else {
            return Err("任务已经被删除，方案没有交上".to_string());
        };
        // 任务此刻还没有方案才接：对话里交方案时任务是 Pending（还没有方案），不是 Dispatching。
        // 这几分钟里被取消 / 删除了的，也不落（比较后再写的那道关在这里先说清楚，事务里再把住）。
        if task.status == TaskStatus::Cancelled {
            return Err("任务已经取消，方案没有交上".to_string());
        }
        if task.status != TaskStatus::Pending || !steps.is_empty() {
            return Err("这个任务已经有方案了，这次没有交上；要调整请交 replan".to_string());
        }
        // 校验：清单用任务清单里原有的那份起头（清单外的目录先在内存清单上认它）。
        let listed: Vec<KnownProject> =
            prompts::projects_in_scope(&context.known_projects, &task.project_scope)
                .into_iter()
                .cloned()
                .collect();
        let mut projects = listed.clone();
        let validated = self
            .admit_and_validate_plan(&task, doc, &steps, &mut projects, &context.known_agents)
            .await?;
        let steps_count = validated.len();
        // 方案用到的、清单外的目录这时才真正登记成项目；登记不成这一版不落地（原因原样回给调用方）。
        self.register_new_projects(&task, doc, &listed).await?;
        // 记录随方案在同一个事务里落地（run_dispatch 同款）：带 handed，读会话时认卡片的位置。
        let record = serde_json::json!({
            "plan": doc,
            "batch_no": 1,
            "reason": serde_json::Value::Null,
            "adjusted": false,
            "handed": handed,
        });
        let mut next = task;
        // 验收标准 = 动作里带来的；没带就保持任务上原来的。
        next.acceptance = acceptance
            .filter(|a| !a.trim().is_empty())
            .or(next.acceptance);
        let landed = self
            .apply_initial_plan(
                next,
                &validated,
                Some(doc),
                Some(&record),
                &[TaskStatus::Pending],
            )
            .await?;
        Ok((landed, steps_count))
    }

    /// 改写方案落地。取最简单且一致的一条规则：
    /// - **已完成的步骤保持不变**；
    /// - **还没开始的步骤**（排队中 / 就绪）被新方案整体替换：新方案里沿用原
    ///   id 的，内容按新方案改写；没再出现的，删除；新 id，新增；
    /// - **正在执行 / 已打断 / 失败 / 受阻的步骤**：逐步对比（v0.10.3 需求3）——内容
    ///   没变的原样保留继续跑（换了 id 也按内容认得出）；在跑且内容变了的停下重来；受阻 /
    ///   停住仍在方案里的重派回排队中；不再需要的标记为跳过。除非新方案里不再有
    ///   （rules 与考卷同一套，见 `plan_build::merge_replan`）。
    ///   它的 id——那就标记为跳过（执行中的先中止，名下未完结的请求作废）；
    /// - 旧步骤的位置不动，新步骤接在现有最大序号后面（留下的旧步骤在前）；依赖
    ///   按 id 对应。
    ///
    /// 只动**最新批次**（任务批次）：前面批次的步骤不参与合并、不会被删或标跳过；任务的全部步骤
    /// 只用来保证新步骤的 id 与序号不和任何批次撞。
    ///
    /// 「还没开始」「已完成」都按步骤**落地这一刻**的状态算，不按出方案之前的那份快照（v0.10.1 需求4
    /// 评审修复，D-P2-15）：并方案的整个计算放在落地的那个事务里、对着此刻的步骤行做
    /// （[`plan_build::replan_landing`]、`Store::apply_replan`）。出方案那几分钟里人在面板上改过的执行者、
    /// 刚起跑的步骤，都以库里此刻的为准。
    pub(super) async fn apply_replan(
        &self,
        task: Task,
        plan: &[PlannedStep],
        record: Option<&serde_json::Value>,
    ) -> Result<Task, String> {
        let now = self.now();
        let task_id = task.id.clone();
        // 用户这次的要求就是「不满意的地方」：换执行者重做的那一笔带着它。
        let reason = record
            .and_then(|value| value.get("reason"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_string();
        // 换执行者重做的步骤：方案落库到交接登记完之间不让巡检推进（否则这一步可能带着一个没登记交接的
        // 临时键就起跑了，v0.10.1 需求6）。巡检撞上这把锁会直接跳过这一轮，不会卡住。并出来的结果里有没有
        // 重做的要到事务里才知道，所以方案里只要有标 redo 的就先把巡检拦住。
        let _hold_tick = if plan.iter().any(|p| p.redo) {
            Some(self.tick_lock.lock().await)
        } else {
            None
        };
        let labels = self.agent_label_probe();
        let owned = plan.to_vec();
        let record = record.cloned();
        let landed = self
            .db(move |s| {
                s.apply_replan(&task.id, |steps| {
                    replan_landing(&task, steps, &owned, record.as_ref(), now, &|id| {
                        agent_name_with(&*labels, id)
                    })
                })
            })
            .await?;
        // 比较后再写（D1）：任务被取消 / 删除了，新方案作废——不中止任何回合。
        let Some((landing, written)) = landed else {
            return Err(self.landing_refused(&task_id, "新方案").await);
        };
        let ReplanLanding {
            stored: next,
            redone,
            overwritten,
            skipped_running,
            abort_running,
            skipped_ids,
            dispatch_records,
            ..
        } = landing;
        // 新方案落地 = 任务又动起来了：从「已清过树」的名单里拿出去（多批任务每批收场都要清一遍）。
        self.rearm_worktree_sweep(&next.id);
        self.emit_all(&written);
        // 数据集记账（v0.10.3 需求1）：新插入写了执行者的步骤、调整里换了执行者的步骤。
        if !dispatch_records.is_empty() {
            let at = now;
            let task_id_for_log = next.id.clone();
            let count = dispatch_records.len();
            match self
                .db(move |s| s.insert_dispatch_records(&dispatch_records, at))
                .await
            {
                Ok(()) => log::info!(
                    "[command-center] agent_dataset: 调整方案记了 {count} 笔分派（任务 {task_id_for_log}）"
                ),
                Err(e) => log::warn!(
                    "[command-center] agent_dataset: 调整方案的台账没写上（{task_id_for_log}）：{e}"
                ),
            }
        }
        // 上一轮留下的请求作废、排定的重试清掉；再在步骤会话上切段，把上一位执行者的记录交给新的执行者
        // （`handoff.rs`）。用户这次的要求就是「不满意的地方」。
        for (before, _) in &redone {
            self.retire_step(&before.id, "这一步换执行者重做，请求作废", now, false)
                .await;
        }
        if !redone.is_empty() {
            self.register_redo_handoffs(&next, &redone, &reason).await;
        }
        drop(_hold_tick);
        // 先落盘再起副作用：新方案不再保留的、标了 restart 的在跑步骤，现在才中止
        //（前者标跳过，后者带新内容回排队中重派）。被新方案丢弃的在跑步骤（2026-12-26 批次06 反馈）：
        // 追踪留到那一轮收场（照 `interrupt_step` 的样子：这一轮还活着的 `hands_off`，不再当场撕——
        // 以前撕了追踪，中止的收场落不到引擎手里，人看到的是一句没有来由的「被系统中止：原因没有报上来」），
        // 并**每一步各写一条**明确的「已停掉」回执——发起方写时间线。
        for step_id in skipped_running.iter().chain(abort_running.iter()) {
            if let Some(key) = self.tracked_key_for_step(step_id) {
                self.mark_abort_requested(&key);
                let _ = self.launcher.abort(key).await;
            }
        }
        let skipped_running_rows: Vec<&Step> = skipped_running
            .iter()
            .filter_map(|id| overwritten.iter().find(|row| &row.id == id))
            .collect();
        for step in skipped_running_rows {
            let event = step_event(
                step,
                "step_interrupted",
                format!(
                    "{}正在执行，新方案不再包含它：已停掉（已有产出保留）",
                    step.label()
                ),
                now,
            );
            self.push_event(event).await?;
            let keep_session = self
                .tracked_key_for_step(&step.id)
                .is_some_and(|key| self.turn_active(&key));
            if keep_session {
                self.mark_hands_off(&step.id);
            }
            self.retire_step(
                &step.id,
                "新方案不再包含这一步，请求作废",
                now,
                keep_session,
            )
            .await;
        }
        let skipped_ids: Vec<String> = skipped_ids
            .into_iter()
            .filter(|id| !skipped_running.iter().any(|stopped| stopped == id))
            .collect();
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
