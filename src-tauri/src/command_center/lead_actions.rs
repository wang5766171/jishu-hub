//! 主会话的九个调度动作（v0.10.2 需求15 批次02，02 的 15.1）：看一步、让停着的这一步接着跑、
//! 先放一放、放出来、调顺序、加一步、改一步、跳过、重跑。
//!
//! 动作的定义只有一份（解析在 [`super::talk`]，枚举在这里）：内置主会话经 `jishu_action` 工具交
//! （**当场做、当场回执**，照「补一句话」的做法，`land_handed_scheduling_tool`），第三方主会话
//! 在回复里写同样 JSON 的动作块（回合结束由 [`super::talk`] 的收尾逐个执行，做不成的记
//! `talk_action_failed`）。两种搬法走同一个执行体 [`CommandCenterService::apply_lead_scheduling`]。
//!
//! 落库**不另写一套校验**：动方案的（`add_step` / `edit_step` / `move`）和人直接调整共用
//! [`super::step_edits`] 那一套（守卫、重排编号、记修订都在里面，只是 `actor` 记 `lead`）；
//! `skip` / `retry` / `continue` 和人点「跳过 / 重试 / 推进」是同一个后端（[`super::step_ops`]），
//! `continue` 走 [`CommandCenterService::advance_step`]——时间线写明是主会话让接着做的。
//!
//! 时间线：每个动作成了一条 `lead_action`（一句话「主会话让步骤 5 接着做：……」）；动了方案的
//! 另记一版方案修订（`actor` = `lead`）。
//!
//! 什么时候立刻生效（02 的 15.2，E38）：**用户在主会话里让它做的（talk 轮）三个审批档都立刻
//! 生效**——那是用户的意思；引擎问它时它自己决定的（处置轮）走 [`super::handle`] 现成的规矩
//! （全托管、智能审核直接执行；人工审核只记建议），不在这一层。用户亲手停的步骤（「停下的说明」
//! 里 `by = user` 的那几种）：处置轮里 `continue` 已被拒（`handle.rs`）；talk 轮里可以——
//! 用户正在会话里让它继续，就是用户改了主意。
//!
//! 「分派中」的规矩和 [`super::step_edits`] 的守卫同一份：动方案的入口（加、改、挪、暂缓、放出来）
//! 在任务出方案 / 调整方案的那几分钟里被拦下（`ensure_adjustable`，回执说明原因）；`continue` /
//! `skip` / `retry` 照「补一句话」的现状不加这条守卫；`look` 只读，不受限。

use std::sync::Arc;

use super::interactions::{InteractionDirection, InteractionKind, NewInteraction};
use super::model::*;
use super::service::CommandCenterService;
use super::step_edits::{MoveDirection, NewStepContent, StepEditPatch};
use super::store::Store;

/// 时间线上「主会话做了一个调度动作」的事件种类（contract.md 第 1 节）：text 一句话。
pub(crate) const LEAD_ACTION_EVENT: &str = "lead_action";

/// 主会话跳过一步记修订用的来源（contract.md 的 `source` 多一个取值；人直接跳过不记修订）。
pub(crate) const SOURCE_SKIP: &str = "skip";

/// 主会话交来的一个调度动作（02 的 15.1；`step` 是步骤序号或方案里的 id，和 `instruct` 同一找法）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LeadSchedulingAction {
    /// 看一步（不给 `step` 看整个任务）。只有带 `jishu_action` 工具的主会话能用（14.2）。
    Look { step: Option<String> },
    /// 让停着的这一步接着跑，可以带一句话（走推进那条路）。
    Continue { step: String, text: Option<String> },
    /// 先放一放：这一步暂缓，轮到它也不开跑。
    Hold { step: String },
    /// 放出来：回到排队中。
    Release { step: String },
    /// 不做这一步：跳过，下游的依赖上提。
    Skip { step: String },
    /// 重跑：清掉重来，接着原来的会话。
    Retry { step: String },
    /// 调顺序：挪到某一步的前面 / 后面（`direction`：up / down / to）。
    Move {
        step: String,
        direction: String,
        target_step: Option<String>,
    },
    /// 加一步（不给 `after_step` 接在最后）。`session` 写被沿用那一步（v0.10.3 需求10）：
    /// 步骤序号或 id；不写 = 新会话。
    AddStep {
        title: String,
        instruction: String,
        project: Option<String>,
        agent: Option<String>,
        provider: Option<String>,
        model: Option<String>,
        after_step: Option<String>,
        session: Option<String>,
    },
    /// 改一步（没给的字段不改）。
    EditStep {
        step: String,
        title: Option<String>,
        instruction: Option<String>,
        project: Option<String>,
        /// `None` = 不改；`Some(None)` = 改回默认执行者 / 清掉。
        agent: Option<Option<String>>,
        provider: Option<Option<String>>,
        model: Option<Option<String>>,
        depends_on: Option<Vec<String>>,
    },
}

impl LeadSchedulingAction {
    /// 从动作 JSON 里解出来（[`super::talk::parse_action_value`] 调）：参数不齐 / 认不出 → `None`。
    /// `step` 认字符串和数字（写成数字的步骤序号）；`agent` 写 `null` = 改回默认执行者。
    pub(crate) fn parse(value: &serde_json::Value) -> Option<LeadSchedulingAction> {
        let kind = value.get("type")?.as_str()?;
        // look 的 step 可给可不给，别的动作都要指明步骤。
        let step = step_of(value);
        let text = value
            .get("text")
            .and_then(|t| t.as_str())
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(str::to_string);
        match kind {
            "look" => Some(LeadSchedulingAction::Look { step }),
            "continue" => Some(LeadSchedulingAction::Continue { step: step?, text }),
            "hold" => Some(LeadSchedulingAction::Hold { step: step? }),
            "release" => Some(LeadSchedulingAction::Release { step: step? }),
            "skip" => Some(LeadSchedulingAction::Skip { step: step? }),
            "retry" => Some(LeadSchedulingAction::Retry { step: step? }),
            "move" => {
                let direction = value.get("direction")?.as_str()?.trim().to_string();
                if direction.is_empty() {
                    return None;
                }
                let target_step = value.get("target_step").and_then(step_field_opt);
                Some(LeadSchedulingAction::Move {
                    step: step?,
                    direction,
                    target_step,
                })
            }
            "add_step" => Some(LeadSchedulingAction::AddStep {
                title: clean_str(value.get("title")?)?,
                instruction: clean_str(value.get("instruction")?)?,
                project: clean_str_opt(value.get("project")),
                agent: clean_str_opt(value.get("agent")),
                provider: clean_str_opt(value.get("provider")),
                model: clean_str_opt(value.get("model")),
                after_step: value.get("after_step").and_then(step_field_opt),
                session: value.get("session").and_then(step_field_opt),
            }),
            "edit_step" => {
                let optional = |key: &str| -> Option<Option<String>> {
                    match value.get(key) {
                        None => None,
                        Some(serde_json::Value::Null) => Some(None),
                        Some(serde_json::Value::String(s)) => {
                            Some(Some(s.trim().to_string()).filter(|s| !s.is_empty()))
                        }
                        _ => None,
                    }
                };
                let depends_on = value
                    .get("depends_on")
                    .and_then(|d| d.as_array())
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(|item| item.as_str().map(str::to_string))
                            .collect::<Vec<String>>()
                    });
                Some(LeadSchedulingAction::EditStep {
                    step: step?,
                    title: clean_str_opt(value.get("title")),
                    instruction: clean_str_opt(value.get("instruction")),
                    project: clean_str_opt(value.get("project")),
                    agent: optional("agent"),
                    provider: optional("provider"),
                    model: optional("model"),
                    depends_on,
                })
            }
            _ => None,
        }
    }

    /// 时间线那句话（「主会话让步骤 5 接着做：……」的主干，`{step}` 由调用方按步骤填）。
    fn verb(&self) -> String {
        match self {
            LeadSchedulingAction::Look { .. } => "看了一眼里".to_string(),
            LeadSchedulingAction::Continue { text, .. } => match text {
                Some(text) => format!("让{{step}}接着做：{}", truncate_chars(text.trim(), 200)),
                None => "让{step}接着做".to_string(),
            },
            LeadSchedulingAction::Hold { .. } => "把{step}先放一放".to_string(),
            LeadSchedulingAction::Release { .. } => "把{step}放出来接着排队".to_string(),
            LeadSchedulingAction::Skip { .. } => "跳过了{step}".to_string(),
            LeadSchedulingAction::Retry { .. } => "让{step}重跑".to_string(),
            LeadSchedulingAction::Move { .. } => "调整了{step}的顺序".to_string(),
            LeadSchedulingAction::AddStep { .. } => "加了一步".to_string(),
            LeadSchedulingAction::EditStep { .. } => "改了{step}的内容".to_string(),
        }
    }

    /// 这是不是「看一步」（回执就是内容本身，不套回执话术的框）。
    pub(crate) fn is_look(&self) -> bool {
        matches!(self, LeadSchedulingAction::Look { .. })
    }

    /// 这是不是「带一句话让步骤接着做」（回执照 instruct 那份话术拼好了成句，不再套调度
    /// 的「做成了」框——和 instruct 的回执一字不差）。
    pub(crate) fn is_continue_with_text(&self) -> bool {
        matches!(self, LeadSchedulingAction::Continue { text: Some(_), .. })
    }

    /// 「同一轮里同一个动作交了两遍」时第二遍的回执（照实说做了，不跑第二趟）。
    pub(crate) fn done_phrase(&self) -> &'static str {
        match self {
            LeadSchedulingAction::Look { .. } => "看过了（以这一轮早些时候那次的内容为准）",
            LeadSchedulingAction::Continue { .. } => "已让这一步接着做",
            LeadSchedulingAction::Hold { .. } => "已把这一步暂缓",
            LeadSchedulingAction::Release { .. } => "已把这一步放出来",
            LeadSchedulingAction::Skip { .. } => "已跳过这一步",
            LeadSchedulingAction::Retry { .. } => "已让这一步重跑",
            LeadSchedulingAction::Move { .. } => "已调整这一步的顺序",
            LeadSchedulingAction::AddStep { .. } => "已加上这一步",
            LeadSchedulingAction::EditStep { .. } => "已改这一步",
        }
    }
}

/// 必填的步骤字段：字符串（去空白）或数字（步骤序号）；空了不算。
fn step_of(value: &serde_json::Value) -> Option<String> {
    let step = match value.get("step")? {
        serde_json::Value::String(s) => s.trim().to_string(),
        serde_json::Value::Number(n) => n.to_string(),
        _ => return None,
    };
    (!step.is_empty()).then_some(step)
}

/// 可选的步骤字段（move 的 `target_step`、add_step 的 `after_step`）。
fn step_field_opt(value: &serde_json::Value) -> Option<String> {
    match value {
        serde_json::Value::Null => None,
        serde_json::Value::String(s) => {
            let s = s.trim();
            (!s.is_empty()).then(|| s.to_string())
        }
        serde_json::Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn clean_str(value: &serde_json::Value) -> Option<String> {
    let text = value.as_str()?.trim();
    (!text.is_empty()).then(|| text.to_string())
}

fn clean_str_opt(value: Option<&serde_json::Value>) -> Option<String> {
    clean_str(value?)
}

/// 调度动作针对的步骤名（`step` 字段；加一步没有）。
fn step_of_action(action: &LeadSchedulingAction) -> Option<&str> {
    match action {
        LeadSchedulingAction::Look { step } => step.as_deref(),
        LeadSchedulingAction::Continue { step, .. } => Some(step.as_str()),
        LeadSchedulingAction::Hold { step }
        | LeadSchedulingAction::Release { step }
        | LeadSchedulingAction::Skip { step }
        | LeadSchedulingAction::Retry { step }
        | LeadSchedulingAction::Move { step, .. }
        | LeadSchedulingAction::EditStep { step, .. } => Some(step.as_str()),
        LeadSchedulingAction::AddStep { .. } => None,
    }
}

/// 调度动作卡片的行头（「第 N 步：跳过」这类；序号拿不到就只写动作）。
fn scheduling_summary(action: &LeadSchedulingAction, position: Option<i64>) -> String {
    let verb = match action {
        LeadSchedulingAction::Continue { .. } => "接着做",
        LeadSchedulingAction::Hold { .. } => "暂缓",
        LeadSchedulingAction::Release { .. } => "放出来",
        LeadSchedulingAction::Skip { .. } => "跳过",
        LeadSchedulingAction::Retry { .. } => "重跑",
        LeadSchedulingAction::Move { .. } => "调顺序",
        LeadSchedulingAction::AddStep { .. } => "加一步",
        LeadSchedulingAction::EditStep { .. } => "改一步",
        LeadSchedulingAction::Look { .. } => "看了一步",
    };
    match position {
        Some(no) => format!("第 {no} 步：{verb}"),
        None => verb.to_string(),
    }
}

/// 调度动作卡片的内容（照实记交上来的动作：带的话原文，其余动作的要点）。
fn scheduling_content(action: &LeadSchedulingAction) -> String {
    match action {
        LeadSchedulingAction::Continue { text, .. } => text.clone().unwrap_or_default(),
        LeadSchedulingAction::AddStep {
            title,
            instruction,
            after_step,
            ..
        } => match after_step {
            Some(after) => format!("在步骤 {after} 后加「{title}」：{instruction}"),
            None => format!("加「{title}」：{instruction}"),
        },
        LeadSchedulingAction::EditStep { step, .. } => format!("改步骤 {step} 的内容"),
        LeadSchedulingAction::Move {
            direction,
            target_step,
            step,
        } => match target_step {
            Some(target) => format!("把步骤 {step} 挪到步骤 {target} 旁边（{direction}）"),
            None => format!("把步骤 {step} 挪{direction}"),
        },
        _ => String::new(),
    }
}

impl CommandCenterService {
    /// 执行主会话交来的一个调度动作（两种搬法共用）。`Ok` 是给它的回执（做成了的结果；
    /// `look` 的回执就是内容），`Err` 是没做成的原因（步骤状态不对、任务在「分派中」、没找到
    /// 这一步……），调用方照各自的路交给主会话（工具回执 / 时间线）。
    pub(crate) async fn apply_lead_scheduling(
        self: &Arc<Self>,
        task_id: &str,
        action: &LeadSchedulingAction,
    ) -> Result<String, String> {
        // look 只读，不受「分派中」限制，也不写时间线；它的内容在 `look.rs`。
        if let LeadSchedulingAction::Look { step } = action {
            return self.look_step(task_id, step.as_deref()).await;
        }
        let wanted = task_id.to_string();
        let Some((task, steps)) = self
            .db(move |s| s.get_task_with_steps(&wanted))
            .await
            .ok()
            .flatten()
        else {
            return Err("任务不在了".to_string());
        };
        // 往来卡片（v0.10.3 需求2 前半）：调度动作归「工具」，先落一条「受理中」，做完补结果。
        // 带话的 continue 就是「补一句话」——那张卡由 `advance_step` 落（消息），不在这里重复。
        let record = if action.is_continue_with_text() {
            None
        } else {
            let target = step_of_action(action).and_then(|name| find_step(&steps, name));
            let position = target.as_ref().map(|step| i64::from(step.position));
            // 对方：动作针对的那一步的执行者；加一步没有目标，用任务默认执行者顶着。
            let counterpart = match &target {
                Some(step) => super::engine::executor_agent(step, &task),
                None => task.executor_agent_id.clone().unwrap_or_default(),
            };
            let counterpart_name = (!counterpart.is_empty())
                .then(|| {
                    super::step_agent::agent_name_with(&*self.agent_label_probe(), &counterpart)
                })
                .filter(|name| !name.is_empty());
            self.log_interaction(NewInteraction::pending(
                task_id,
                target.as_ref().map(|step| step.id.as_str()),
                position,
                InteractionDirection::ToExecutor,
                InteractionKind::Tool,
                "scheduling",
                counterpart_name.as_deref(),
                &scheduling_summary(action, position),
                &scheduling_content(action),
            ))
            .await
        };
        let outcome = self.apply_lead_scheduling_inner(task_id, action).await;
        match (&outcome, &record) {
            (Ok(content), Some(record)) => {
                self.finish_interaction(record.id, true, &truncate_chars(content.trim(), 300))
                    .await;
            }
            (Err(reason), Some(record)) => {
                self.finish_interaction(record.id, false, &truncate_chars(reason.trim(), 300))
                    .await;
            }
            _ => {}
        }
        outcome
    }

    /// [`Self::apply_lead_scheduling`] 的本体（往来卡片在外层落，这里只做事）。
    async fn apply_lead_scheduling_inner(
        self: &Arc<Self>,
        task_id: &str,
        action: &LeadSchedulingAction,
    ) -> Result<String, String> {
        let wanted = task_id.to_string();
        let Some((task, steps)) = self
            .db(move |s| s.get_task_with_steps(&wanted))
            .await
            .ok()
            .flatten()
        else {
            return Err("任务不在了".to_string());
        };
        let label = |step: &Step| format!("步骤 {}「{}」", step.position, step.title);
        let say = |target: &Step, action: &LeadSchedulingAction| {
            format!("主会话{}", action.verb().replace("{step}", &label(target)))
        };
        match action {
            LeadSchedulingAction::Look { .. } => unreachable!("上面已经做了"),
            LeadSchedulingAction::Continue { step, text } => {
                let Some(target) = find_step(&steps, step) else {
                    return Err(missed_step(step, &steps));
                };
                // 带话的 continue 就是「补一句话」：回执和 instruct 用同一份话术
                // （`task-receipt-instruct` 的做成句），同一件事不写两种回执；不带话照旧
                // 说调度动作那句。
                let (message, receipt) = match text {
                    Some(text) => {
                        let position = target.position.to_string();
                        (
                            text.trim().to_string(),
                            super::prompts::instruct_receipt(
                                super::prompts::InstructReceipt::Ok,
                                &[
                                    ("position", position.as_str()),
                                    ("title", target.title.as_str()),
                                ],
                            ),
                        )
                    }
                    None => (
                        "请继续完成这一步。".to_string(),
                        format!("已让{}接着做。", label(target)),
                    ),
                };
                // 主会话让停着的步骤接着做：执行者收到的第一行写「主会话」（B2-R3）。
                self.advance_step(&target.id, &message, super::prompts::FollowUpSource::Lead)
                    .await?;
                self.note_lead_action(&task.id, Some(&target.id), say(target, action))
                    .await;
                Ok(receipt)
            }
            LeadSchedulingAction::Hold { step } => {
                let Some(target) = find_step(&steps, step) else {
                    return Err(missed_step(step, &steps));
                };
                let next = self.hold_step_as(&target.id, StopBy::Lead).await?;
                self.note_lead_action(&task.id, Some(&target.id), say(target, action))
                    .await;
                Ok(format!(
                    "第 {} 步「{}」现在是「{}」，轮到它也不开跑。",
                    next.position,
                    next.title,
                    next.status.label()
                ))
            }
            LeadSchedulingAction::Release { step } => {
                let Some(target) = find_step(&steps, step) else {
                    return Err(missed_step(step, &steps));
                };
                let next = self.release_step(&target.id).await?;
                self.note_lead_action(&task.id, Some(&target.id), say(target, action))
                    .await;
                Ok(format!(
                    "第 {} 步「{}」回到「{}」。",
                    next.position,
                    next.title,
                    next.status.label()
                ))
            }
            LeadSchedulingAction::Skip { step } => {
                let Some(target) = find_step(&steps, step) else {
                    return Err(missed_step(step, &steps));
                };
                let next = self.skip_step(&target.id).await?;
                // 跳过动了方案：记一版修订（actor 记 lead），下游依赖上提后的样子在快照里。
                let summary = format!("跳过 1 步「{}」", next.title);
                let (task_id, at) = (task.id.clone(), self.now());
                self.db(move |s| s.note_plan_revision(&task_id, SOURCE_SKIP, &summary, at))
                    .await?;
                self.note_lead_action(&task.id, Some(&target.id), say(target, action))
                    .await;
                Ok(format!(
                    "已跳过{}；还依赖它的步骤按引擎的规矩处理（被挡住的下游会再问你一次）。",
                    label(&next)
                ))
            }
            LeadSchedulingAction::Retry { step } => {
                let Some(target) = find_step(&steps, step) else {
                    return Err(missed_step(step, &steps));
                };
                self.retry_step(&target.id).await?;
                self.note_lead_action(&task.id, Some(&target.id), say(target, action))
                    .await;
                Ok(format!(
                    "已让{}重跑（清掉重来，接着原来的会话）。",
                    label(target)
                ))
            }
            LeadSchedulingAction::Move {
                step,
                direction,
                target_step,
            } => {
                let Some(target) = find_step(&steps, step) else {
                    return Err(missed_step(step, &steps));
                };
                let mut aimed = target_step.clone();
                if let Some(wanted) = aimed.as_deref() {
                    // 挪到哪一步也按 id / 序号找，落库要的是步骤 id。
                    let Some(anchor) = find_step(&steps, wanted) else {
                        return Err(missed_step(wanted, &steps));
                    };
                    aimed = Some(anchor.id.clone());
                }
                let parsed = MoveDirection::parse(direction, aimed.as_deref())?;
                let next = self
                    .move_step_as(&target.id, parsed, super::plan_revisions::ACTOR_LEAD)
                    .await?;
                let summary = format!(
                    "把步骤 {}「{}」挪到第 {} 位",
                    target.position, target.title, next.position
                );
                self.note_lead_action(&task.id, Some(&target.id), format!("主会话{summary}"))
                    .await;
                Ok(format!("{summary}。"))
            }
            LeadSchedulingAction::AddStep {
                title,
                instruction,
                project,
                agent,
                provider,
                model,
                after_step,
                session,
            } => {
                let content = NewStepContent {
                    title: title.clone(),
                    instruction: instruction.clone(),
                    project: project
                        .clone()
                        .unwrap_or_else(|| default_project(&task, &steps, after_step)),
                    agent_id: agent.clone(),
                    provider: provider.clone(),
                    model: model.clone(),
                    session_from: session.clone(),
                };
                let next = match after_step {
                    Some(wanted) => {
                        let Some(anchor) = find_step(&steps, wanted) else {
                            return Err(missed_step(wanted, &steps));
                        };
                        self.insert_step_as(
                            &task.id,
                            &anchor.id,
                            &content,
                            super::plan_revisions::ACTOR_LEAD,
                        )
                        .await?
                    }
                    None => {
                        self.append_step_as(
                            &task.id,
                            &content,
                            None,
                            super::plan_revisions::ACTOR_LEAD,
                        )
                        .await?
                    }
                };
                let summary = format!("加了步骤 {}「{}」", next.position, next.title);
                self.note_lead_action(&task.id, Some(&next.id), format!("主会话{summary}"))
                    .await;
                Ok(format!("{summary}。"))
            }
            LeadSchedulingAction::EditStep {
                step,
                title,
                instruction,
                project,
                agent,
                provider,
                model,
                depends_on,
            } => {
                let Some(target) = find_step(&steps, step) else {
                    return Err(missed_step(step, &steps));
                };
                let patch = StepEditPatch {
                    title: title.clone(),
                    instruction: instruction.clone(),
                    project: project.clone(),
                    agent_id: agent.clone(),
                    provider: provider.clone(),
                    model: model.clone(),
                    depends_on: depends_on.clone(),
                    // 主智能体的 edit_step 不管会话安排（那是方案与「加一步」的事），这里永远不改。
                    session: None,
                };
                let next = self
                    .update_step_as(&target.id, patch, super::plan_revisions::ACTOR_LEAD)
                    .await?;
                let summary = format!("改了步骤 {}「{}」的内容", next.position, next.title);
                self.note_lead_action(&task.id, Some(&target.id), format!("主会话{summary}"))
                    .await;
                Ok(format!("{summary}。"))
            }
        }
    }

    /// 记一条 `lead_action` 时间线（每个调度动作一条，text 一句话）。
    async fn note_lead_action(&self, task_id: &str, step_id: Option<&str>, text: String) {
        let _ = self
            .push_event(NewEvent::new(
                task_id,
                step_id,
                LEAD_ACTION_EVENT,
                text,
                None,
                self.now(),
            ))
            .await;
    }
}

/// 没找到这一步的原因（照「补一句话」的回执，把现在的步骤列出来）。
fn missed_step(step: &str, steps: &[Step]) -> String {
    let listed = steps
        .iter()
        .map(|s| format!("第 {} 步「{}」", s.position, s.title))
        .collect::<Vec<_>>()
        .join("、");
    format!("这个任务里没有第 {step} 步。它现在有：{listed}。")
}

/// `add_step` 没写项目时的默认：接在哪一步后面就跟那一步同一个项目；没写接哪儿，用任务限定
/// 范围里唯一的那个、或现有步骤里最后一个的项目；都没有就交回一个空串（守卫会说明要写明项目）。
fn default_project(task: &Task, steps: &[Step], after_step: &Option<String>) -> String {
    if let Some(wanted) = after_step {
        if let Some(anchor) = find_step(steps, wanted) {
            return anchor.project_path.clone();
        }
    }
    if task.project_scope.len() == 1 {
        return task.project_scope[0].clone();
    }
    steps
        .last()
        .map(|s| s.project_path.clone())
        .unwrap_or_default()
}

/// 分派者写的「第几步」的找法（和 `instruct` 同一条：id、序号、id 的号尾）。
pub(crate) fn find_step<'a>(steps: &'a [Step], wanted: &str) -> Option<&'a Step> {
    steps.iter().find(|s| {
        s.id == wanted || s.position.to_string() == wanted || s.id.ends_with(&format!("-{wanted}"))
    })
}

impl Store {
    /// 主会话跳过一步之后补记的那版修订（人直接跳过不记）：快照读此刻的步骤，`actor` 记 `lead`。
    /// 只记修订行，不另写 `plan_revision` 时间线（跳过已经有 `step_skipped` 和 `lead_action`）。
    pub fn note_plan_revision(
        &self,
        task_id: &str,
        source: &'static str,
        summary: &str,
        now: i64,
    ) -> Result<(), String> {
        let conn = self.connect()?;
        let tx = super::task_state::immediate(&conn)?;
        let steps = super::step_edits::steps_of_task(&tx, task_id)?;
        let revision = super::plan_revisions::NewPlanRevision {
            source,
            actor: super::plan_revisions::ACTOR_LEAD,
            reason: None,
            summary: summary.to_string(),
            plan_json: super::plan_revisions::plan_snapshot_json(&steps),
            settings_json: None,
        };
        super::plan_revisions::insert_plan_revision(&tx, task_id, &revision, now)?;
        tx.commit().map_err(super::store::db_err)?;
        Ok(())
    }
}
