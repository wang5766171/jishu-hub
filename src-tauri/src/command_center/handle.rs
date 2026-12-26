//! 分派者「处置」（v0.10.0 公司实测反馈轮第 9 条后半、第 14 条）。
//!
//! 步骤受阻 / 已经有产出后出错 / 返工超限 / 下游被上游挡住 / 运行中被标「疑似卡住」——这些
//! 原来一律停下来等人（推进 / 重试 / 跳过）。现在引擎先请分派者看一眼，由它判断怎么处置：
//! 继续等（只有疑似卡住能选）、给执行者补一句话（引擎替它发，等于人点了「推进」）、调整方案
//! （引擎按它的要求重新分派）、打断并继续（只有疑似卡住能选，见下）、确实要用户决定（附理由）。
//!
//! 分工不变：语义判断在分派者（模型），预算与状态在引擎（确定性代码）——
//! - 全托管、智能审核：分派者判断后直接执行；人工审核：只记一条建议，步骤不动；
//! - 每个步骤最多自动处置 N 次（含「继续等」；N 是设置 `max_auto_handles`，默认 10，用户
//!   2026-12-04：「自动处置次数默认值调整到10，这个值也可以通过配置更改」；0 = 不自动处置），
//!   超了转人；最后一次自动处置
//!   不能再选「继续等」（再等下去下一步就是转人，等于没处置）；分派者给不出意见（出错 / 两次都
//!   不是要求的 JSON）也转人；
//! - 打断只由人和分派者决定，引擎与看护自己不打断：「打断并继续」是分派者判断步骤真卡住了
//!   （2026-12-01 公司实测「识别到卡住没有自动推进」：执行者发出的一条命令一直不返回，补一句话
//!   它收不到，原来只能交给人）——引擎按它的判断中止这一轮，紧接着把它的话作为新一轮发到
//!   同一会话，等于人点了「打断」再点「推进」。卡住永远只是「疑似」，中止与否过的是分派者的判断；
//! - 分派者答复时人可能已经处理过这一步（状态变了）：引擎先再看一眼，情况不在了就什么都不做。
//!
//! 时间线上这几种事件（界面在处理卡上显示最新一条）：`step_auto_wait` / `step_auto_instruct` /
//! `step_auto_interrupt` / `step_auto_replan` / `step_auto_escalated` / `step_auto_advice` /
//! `step_auto_failed` / `step_auto_gave_up`。

use serde::Deserialize;

use super::engine::step_event;
use super::model::*;
use super::prompts;
use super::service::CommandCenterService;
use crate::agent::internal_prompts;

/// 算进次数上限的事件（继续等 / 推进 / 打断并继续 / 调整方案，以及 v0.10.2 需求15 批次02 的
/// 接着做 / 跳过 / 暂缓——两种新触发的处置也计入同一个上限，02 的 16.2 第 5 点）。
const COUNTED_EVENT_KINDS: [&str; 7] = [
    "step_auto_wait",
    "step_auto_instruct",
    "step_auto_interrupt",
    "step_auto_replan",
    "step_auto_continue",
    "step_auto_skip",
    "step_auto_hold",
];

/// 为什么要请分派者看这一步（带着当时的现场）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum HandleTrigger {
    /// 运行中被标「疑似卡住」：已经多久没有新进展。
    Stuck { idle_secs: u64 },
    /// 执行者停下来，说需要有人决定。
    Blocked {
        question: String,
        executor_text: String,
    },
    /// 已经有产出后出错 / 返工超限 / 连续没跑起来。
    Failed {
        reason: String,
        executor_text: String,
    },
    /// 下游步骤没法开始，而挡住它的那一步不会再由引擎自动处置（被人跳过 / 取消，或已不在方案里）。
    /// 上游失败 / 被打断时**不**走这一种：那时请分派者处置的是上游本身，提示词里会写明
    /// 哪些步骤依赖它——免得上下游同时各请一次、互相打架。
    DepsBlocked {
        dep_title: String,
        happened: &'static str,
    },
    /// 回合被系统中止（v0.10.2 需求15 批次02，02 的 16.1：运行时自愈 / 重派撞车）。应用重启打断的不请
    /// 分派者——启动后只标红点等人。
    /// 不是人停的——人停的不请分派者，直接停给人。上游被系统中止时问的就是上游本身，提示词里
    /// 会写明还等着它的下游步骤。
    Interrupted { reason: String },
    /// 连续没跑起来（v0.10.2 需求15 批次02，02 的 16.1）：发送失败 / 无任何产出就出错，自动重试用尽。
    /// 原来直接留给人（运行时 / 传输的问题处置不了）；现在全托管、智能审核先问主会话一次，人工审核
    /// 照旧停给人。
    NotStarted { reason: String },
}

impl HandleTrigger {
    /// 巡检发现下游被挡：只有挡住它的那一步「不会再被自动处置」时才请分派者（见 [`HandleTrigger::DepsBlocked`]）。
    pub(crate) fn deps_blocked(dep_title: &str, happened: &'static str) -> Option<Self> {
        matches!(happened, "被跳过了" | "被取消了" | "已经不在方案里").then(|| {
            HandleTrigger::DepsBlocked {
                dep_title: dep_title.to_string(),
                happened,
            }
        })
    }
    /// 这一刻情况还在不在（人可能已经处理过这一步）。
    pub(crate) fn still_applies(&self, step: &Step) -> bool {
        match self {
            HandleTrigger::Stuck { .. } => {
                step.status == StepStatus::Running && step.suspected_stuck
            }
            HandleTrigger::Blocked { .. } => step.status == StepStatus::Blocked,
            HandleTrigger::Failed { .. } => step.status == StepStatus::Failed,
            HandleTrigger::DepsBlocked { .. } => {
                step.status == StepStatus::Queued && step.attention == Attention::Blocked
            }
            HandleTrigger::Interrupted { .. } => step.status == StepStatus::Interrupted,
            HandleTrigger::NotStarted { .. } => step.status == StepStatus::Failed,
        }
    }

    /// 时间线上叫它什么。
    fn noun(&self) -> &'static str {
        match self {
            HandleTrigger::Stuck { .. } => "被标疑似卡住后",
            HandleTrigger::Blocked { .. } => "受阻后",
            HandleTrigger::Failed { .. } => "失败后",
            HandleTrigger::DepsBlocked { .. } => "无法开始后",
            HandleTrigger::Interrupted { .. } => "被系统中止后",
            HandleTrigger::NotStarted { .. } => "连续没跑起来后",
        }
    }

    /// 这一步能选哪几种处置。`last_chance`：这是这个步骤最后一次自动处置——之后再出状况就转人，
    /// 这时疑似卡住不能再选「继续等」（再等一轮就转人了，等于没处置）。
    fn allowed(&self, last_chance: bool) -> &'static [HandleAction] {
        match self {
            HandleTrigger::Stuck { .. } if last_chance => &[
                HandleAction::Instruct,
                HandleAction::Interrupt,
                HandleAction::Escalate,
            ],
            HandleTrigger::Stuck { .. } => &[
                HandleAction::Wait,
                HandleAction::Instruct,
                HandleAction::Interrupt,
                HandleAction::Escalate,
            ],
            HandleTrigger::Blocked { .. }
            | HandleTrigger::Failed { .. }
            | HandleTrigger::Interrupted { .. }
            | HandleTrigger::NotStarted { .. } => &[
                HandleAction::Continue,
                HandleAction::Skip,
                HandleAction::Replan,
                HandleAction::Escalate,
            ],
            HandleTrigger::DepsBlocked { .. } => &[
                HandleAction::Skip,
                HandleAction::Hold,
                HandleAction::Replan,
                HandleAction::Escalate,
            ],
        }
    }
}

/// 分派者选的处置。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum HandleAction {
    /// 撤销「疑似卡住」标记，重新计时继续等。
    Wait,
    /// 给执行者一句话，引擎替它发（等于人点了「推进」）。只有疑似卡住能选（它还收得到话）。
    Instruct,
    /// 让停着的这一步接着跑，可以带一句话（等于人点了「推进」；v0.10.2 需求15 批次02，02 的 16.2
    /// 第 4 点）。对停着的步骤，「补一句话」和「接着跑」是一件事，所以停着的那几种触发的菜单用它、
    /// 不再列 instruct；分派者照旧答 instruct 时按同一个动作对待（[`HandleDecision::normalized_for`]）。
    Continue,
    /// 跳过这一步；依赖它的步骤依赖上提。
    Skip,
    /// 先放一放：这一步暂缓，轮到它也不开跑（只有还没开始的步骤能选）。
    Hold,
    /// 打断并继续：引擎中止卡住的那一轮，紧接着把这句话作为新一轮发到同一会话
    /// （等于人点了「打断」再点「推进」）。只有疑似卡住能选。
    Interrupt,
    /// 调整方案：引擎按它的要求重新分派。
    Replan,
    /// 确实要用户决定。
    Escalate,
}

impl HandleAction {
    fn as_str(&self) -> &'static str {
        match self {
            HandleAction::Wait => "wait",
            HandleAction::Instruct => "instruct",
            HandleAction::Continue => "continue",
            HandleAction::Skip => "skip",
            HandleAction::Hold => "hold",
            HandleAction::Interrupt => "interrupt",
            HandleAction::Replan => "replan",
            HandleAction::Escalate => "escalate",
        }
    }
}

/// 解析出来的处置。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct HandleDecision {
    pub action: HandleAction,
    /// 给执行者的一句话，或调整方案的要求。
    pub instruction: String,
    /// 分派者的理由（给人看）。
    pub reason: String,
}

impl HandleDecision {
    /// 给人看的建议（人工审核档只记建议）。
    pub(crate) fn advice(&self) -> String {
        match self.action {
            HandleAction::Wait => format!("继续等：{}", self.reason),
            HandleAction::Instruct => format!(
                "给执行者补一句「{}」",
                truncate_chars(&self.instruction, 300)
            ),
            HandleAction::Continue => {
                if self.instruction.trim().is_empty() {
                    format!("让这一步接着做：{}", self.reason)
                } else {
                    format!(
                        "让这一步接着做，并交代「{}」",
                        truncate_chars(&self.instruction, 300)
                    )
                }
            }
            HandleAction::Skip => format!("跳过这一步：{}", self.reason),
            HandleAction::Hold => format!("先放一放这一步：{}", self.reason),
            HandleAction::Interrupt => format!(
                "打断这一轮并让它继续：「{}」",
                truncate_chars(&self.instruction, 300)
            ),
            HandleAction::Replan => format!("调整方案：{}", truncate_chars(&self.instruction, 300)),
            HandleAction::Escalate => format!("需要你来决定：{}", self.reason),
        }
    }

    /// 这一步的菜单认不认这个动作：菜单上没有 instruct、却有 continue 时（停着的那几种触发），
    /// 老习惯答的 instruct 按同一个动作对待——对停着的步骤两者本来就是一件事。
    pub(crate) fn normalized_for(mut self, allowed: &[HandleAction]) -> HandleDecision {
        if self.action == HandleAction::Instruct
            && allowed.contains(&HandleAction::Continue)
            && !allowed.contains(&HandleAction::Instruct)
        {
            self.action = HandleAction::Continue;
        }
        self
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
struct HandleDoc {
    #[serde(default)]
    action: String,
    #[serde(default)]
    instruction: String,
    #[serde(default)]
    reason: String,
}

/// 从分派者的回复里解析出处置。认不出的 action、`instruct` / `interrupt` / `replan` 没带指令 → `None`。
/// `continue` 是「让停着的这一步接着跑」（v0.10.2 需求15 批次02 起的新动作，可以不带指令），不再是
/// 「继续等」的别名。
pub(crate) fn parse_handle(text: &str) -> Option<HandleDecision> {
    let doc: HandleDoc = prompts::parse_json(text)?;
    let action = match doc.action.trim().to_lowercase().as_str() {
        "wait" | "keep_waiting" => HandleAction::Wait,
        "instruct" | "advance" | "follow_up" | "steer" => HandleAction::Instruct,
        "continue" | "resume" | "proceed" => HandleAction::Continue,
        "skip" | "skip_step" => HandleAction::Skip,
        "hold" | "pause" => HandleAction::Hold,
        "interrupt" | "interrupt_and_continue" | "restart" => HandleAction::Interrupt,
        "replan" | "adjust_plan" | "modify_plan" => HandleAction::Replan,
        "escalate" | "needs_user" | "ask_user" => HandleAction::Escalate,
        _ => return None,
    };
    let decision = HandleDecision {
        action,
        instruction: doc.instruction.trim().to_string(),
        reason: doc.reason.trim().to_string(),
    };
    if matches!(
        action,
        HandleAction::Instruct | HandleAction::Interrupt | HandleAction::Replan
    ) && decision.instruction.is_empty()
    {
        return None;
    }
    Some(decision)
}

/// 给分派者看的现场。`dependents`：还等着这一步的下游步骤标题（受阻 / 失败时提醒分派者一并考虑）。
/// `last_chance`：这是这个步骤最后一次自动处置（见 [`HandleTrigger::allowed`]）。`now`：现在几点
/// （写「距离最近一条真实进展多久」用）。
///
/// 正文在 `task-handle.md` 模板里：四种状况（出了什么事）、菜单行与判定规则三变体都是裁剪
/// 片段；这里只按现场算留哪几段、拼动态数据行（截断也在这里做）。
#[allow(clippy::too_many_arguments)]
pub(crate) fn handle_prompt(
    task: &Task,
    step: &Step,
    trigger: &HandleTrigger,
    recent_progress: &[ProgressSnippet],
    threshold_secs: u64,
    dependents: &[String],
    corrective: Option<&str>,
    last_chance: bool,
    now: i64,
    history: &[String],
    since_seen: &str,
) -> String {
    use crate::command_center::prompt_render::render;
    let json_only = prompts::json_only_seg();
    let goal = prompts::goal_seg(&task.goal, task.acceptance.as_deref());
    let instruction = truncate_chars(step.instruction.trim(), 1500);
    let idle_secs = match trigger {
        HandleTrigger::Stuck { idle_secs } => idle_secs.to_string(),
        _ => String::new(),
    };
    let threshold_secs = threshold_secs.to_string();
    let progress_lines = recent_progress
        .iter()
        .map(|item| format!("- {}\n", truncate_chars(&item.text, 200)))
        .collect::<String>();
    // 上面的「已经 N 秒」是从上一次「继续等」重新计时的；这里另给从最近一条真实进展
    // 算起的总时长——最后一次判断时要知道它前后一共停了多久。
    let since_secs = recent_progress
        .last()
        .map(|last| now.saturating_sub(last.at).max(0) / 1000)
        .unwrap_or_default()
        .to_string();
    let (question, reason, executor_reply) = match trigger {
        HandleTrigger::Blocked {
            question,
            executor_text,
        }
        | HandleTrigger::Failed {
            reason: question,
            executor_text,
        } => {
            // Blocked 的「要谁决定」与 Failed 的失败原因走同一个占位（各自四选一的裁剪片段
            // 决定用哪句固定话术）；执行者回复空不空也是裁剪片段。
            let text = executor_text.trim();
            match trigger {
                HandleTrigger::Blocked { .. } => (
                    truncate_chars(question, 800),
                    String::new(),
                    truncate_chars(text, 6000),
                ),
                _ => (
                    String::new(),
                    truncate_chars(question, 800),
                    truncate_chars(text, 6000),
                ),
            }
        }
        HandleTrigger::Interrupted { reason } | HandleTrigger::NotStarted { reason } => {
            (String::new(), truncate_chars(reason, 800), String::new())
        }
        _ => (String::new(), String::new(), String::new()),
    };
    let (dep_title, happened) = match trigger {
        HandleTrigger::DepsBlocked {
            dep_title,
            happened,
        } => (dep_title.clone(), *happened),
        _ => (String::new(), ""),
    };
    let has_output = matches!(
        trigger,
        HandleTrigger::Blocked { .. } | HandleTrigger::Failed { .. }
    ) && !executor_reply.is_empty();
    let dependents_line = dependents
        .iter()
        .map(|t| format!("「{}」", truncate_chars(t, 80)))
        .collect::<Vec<_>>()
        .join("、");
    // 被系统中止 / 连续没跑起来的考卷带「这一步最近的动态」（02 的 16.2 第 1 点）：这一步最近
    // 10 条时间线（被重派过几次、每次的原因都在里面），加上已经发起过几轮。
    // 处置考卷带上这一步最近 10 条时间线（02 的 14.3）：重启以后也还在（读的是档案库），
    // 不只靠内存里的 3 条进展——v0.10.2 需求15 批次02 起对每一种触发都带。
    let wants_history = true;
    let history_lines = wants_history
        .then(|| {
            history
                .iter()
                .map(|line| {
                    format!(
                        "- {}
",
                        truncate_chars(line, 200)
                    )
                })
                .collect::<String>()
        })
        .unwrap_or_default();
    let attempt = wants_history
        .then(|| step.attempt.to_string())
        .unwrap_or_default();
    let allowed = trigger.allowed(last_chance);
    let has = |action: &HandleAction| allowed.contains(action);
    let is_stuck = matches!(trigger, HandleTrigger::Stuck { .. });
    // 公共段（逐字不变的句子只住在一个文件里）：执行者最后的回复那一小块、判定规则里三句各出现两三次的话。
    let executor_reply_block = render(
        &internal_prompts::PROMPT_TASK_EXECUTOR_REPLY,
        &[
            (
                "empty_output",
                matches!(
                    trigger,
                    HandleTrigger::Blocked { .. } | HandleTrigger::Failed { .. }
                ) && !has_output,
            ),
            ("has_output", has_output),
        ],
        &[("executor_reply", executor_reply.as_str())],
    );
    // 判定规则里「补一句话」那一句有两副面孔（v0.10.2 需求15 批次02）：这一步停着时菜单列的是
    // continue（让停着的这一步接着跑），照它的措辞说；还在跑（疑似卡住）时照旧是 instruct。
    let rule_instruct = render(
        &internal_prompts::PROMPT_TASK_RULE_INSTRUCT,
        &[
            ("can_hear", is_stuck),
            ("as_continue", has(&HandleAction::Continue)),
            ("as_instruct", !has(&HandleAction::Continue)),
        ],
        &[],
    );
    // 另外三条没有占位符，也走同一个取法（编译期常量直接渲染，评审遗留第 14 条）——
    // 以前按登记 id 运行时查表、读不到时悄悄变空：考卷少一段没有人报错。
    let rule_interrupt = render(&internal_prompts::PROMPT_TASK_RULE_INTERRUPT, &[], &[]);
    let rule_escalate = render(&internal_prompts::PROMPT_TASK_RULE_ESCALATE, &[], &[]);
    // 「先问用户」那一条（v0.10.3 需求2 后半）：必须用户定的事先用提问工具问用户（带建议）。
    let rule_ask = render(&internal_prompts::PROMPT_TASK_RULE_ASK, &[], &[]);
    // 结尾的纠正括注：有就多一个空行 + 「（……）」，没有就什么都不添。
    let corrective_tail = corrective
        .map(|note| format!("\n（{note}）"))
        .unwrap_or_default();
    render(
        &internal_prompts::PROMPT_TASK_HANDLE,
        &[
            ("stuck", is_stuck),
            ("blocked", matches!(trigger, HandleTrigger::Blocked { .. })),
            ("failed", matches!(trigger, HandleTrigger::Failed { .. })),
            (
                "deps_blocked",
                matches!(trigger, HandleTrigger::DepsBlocked { .. }),
            ),
            (
                "interrupted",
                matches!(trigger, HandleTrigger::Interrupted { .. }),
            ),
            (
                "not_started",
                matches!(trigger, HandleTrigger::NotStarted { .. }),
            ),
            ("has_history", wants_history && !history.is_empty()),
            ("no_progress", is_stuck && recent_progress.is_empty()),
            ("has_progress", is_stuck && !recent_progress.is_empty()),
            (
                "has_dependents",
                !dependents.is_empty() && !matches!(trigger, HandleTrigger::DepsBlocked { .. }),
            ),
            ("can_wait", has(&HandleAction::Wait)),
            ("can_instruct", has(&HandleAction::Instruct)),
            ("can_continue", has(&HandleAction::Continue)),
            ("can_skip", has(&HandleAction::Skip)),
            ("can_hold", has(&HandleAction::Hold)),
            ("can_interrupt", has(&HandleAction::Interrupt)),
            ("can_replan", has(&HandleAction::Replan)),
            ("can_escalate", has(&HandleAction::Escalate)),
            ("rules_stuck_last", is_stuck && last_chance),
            ("rules_stuck", is_stuck && !last_chance),
            ("rules_other", !is_stuck),
            // 人工审核档的说明（v0.10.3 需求2 后半）：处置不会自动执行，先问用户、有答复才按动作执行。
            ("manual_review", task.tier == Tier::ManualReview),
        ],
        &[
            ("json_only", json_only.as_str()),
            ("goal", goal.as_str()),
            ("step_title", step.title.as_str()),
            ("step_instruction", instruction.as_str()),
            ("idle_secs", idle_secs.as_str()),
            ("threshold_secs", threshold_secs.as_str()),
            ("progress_lines", progress_lines.as_str()),
            ("since_secs", since_secs.as_str()),
            ("question", question.as_str()),
            ("reason", reason.as_str()),
            ("executor_reply_block", executor_reply_block.as_str()),
            ("dep_title", dep_title.as_str()),
            ("happened", happened),
            ("dependents", dependents_line.as_str()),
            ("rule_interrupt", rule_interrupt.as_str()),
            ("rule_instruct", rule_instruct.as_str()),
            ("rule_escalate", rule_escalate.as_str()),
            ("rule_ask", rule_ask.as_str()),
            ("corrective_tail", corrective_tail.as_str()),
            ("history_lines", history_lines.as_str()),
            ("attempt", attempt.as_str()),
            ("since_seen", since_seen),
        ],
    )
}

// ── 引擎方法 ────────────────────────────────────────────────────────────

impl CommandCenterService {
    /// 情况出现之后（巡检里算出来的）另起一个后台任务去请分派者看。单独拆成同步函数，
    /// 理由同 `spawn_retry`：从链外发起，异步调用链内部不要求「自己可以再发起自己」。
    pub(super) fn spawn_handle(self: &std::sync::Arc<Self>, step_id: &str, trigger: HandleTrigger) {
        self.spawn_job(self.clone().auto_handle(step_id.to_string(), trigger));
    }

    /// 请分派者处置一个出状况的步骤。规则见模块说明。
    pub(super) async fn auto_handle(
        self: std::sync::Arc<Self>,
        step_id: String,
        trigger: HandleTrigger,
    ) {
        let wanted = step_id.clone();
        let Ok((step, task)) = self.db(move |s| s.get_step_with_task(&wanted)).await else {
            return;
        };
        if !trigger.still_applies(&step) || !auto_allowed(&task) {
            return;
        }
        // 停住的转告先于处置考卷（v0.10.3 集中测试 P-1 修复，见 `completion.rs` 的
        // `relay_stop_report_before_handle`）：处置轮是「等用户」的轮次，分派者出提问卡一挂
        // 就是几十分钟；转告的送话若排在它后面抢不到发言权，主会话几分钟内看不到「为什么停」。
        // 先把这一停住的转告排上并等它拿到发言权，再发处置考卷——转告的说明回合收场才放锁，
        // 处置考卷经同一把发言权锁自然排在后面。没排上（没有待转告的停 / 被巡检抢先 / 等不到
        // 发言权）就照旧直接发处置考卷，不拦处置。
        let _ = self.relay_stop_report_before_handle(&task.id).await;
        let settings = self.settings();
        let max_handles = settings.max_auto_handles as usize;
        let threshold_secs = settings.stuck_threshold_secs;
        // 次数上限：按时间线数这一步已经自动处置过几次。
        let counted = self
            .db({
                let (task_id, step_id) = (task.id.clone(), step.id.clone());
                move |s| {
                    Ok(COUNTED_EVENT_KINDS
                        .iter()
                        .map(|kind| s.count_step_events(&task_id, &step_id, kind))
                        .collect::<Result<Vec<usize>, String>>()?
                        .into_iter()
                        .sum::<usize>())
                }
            })
            .await
            .unwrap_or(0);
        if counted >= max_handles {
            let gave_up = self
                .db({
                    let (task_id, step_id) = (task.id.clone(), step.id.clone());
                    move |s| s.count_step_events(&task_id, &step_id, "step_auto_gave_up")
                })
                .await
                .unwrap_or(0);
            if gave_up == 0 {
                let now = self.now();
                let why = if max_handles == 0 {
                    "自动处置已关（指挥台设置里的次数是 0），出状况一律留给你处理".to_string()
                } else {
                    format!("已经自动处置过 {counted} 次，这次不再自动处置，留给你处理")
                };
                let _ = self
                    .push_event(step_event(
                        &step,
                        "step_auto_gave_up",
                        format!("{}{}{why}", step.label(), trigger.noun()),
                        now,
                    ))
                    .await;
                self.write_stop(
                    &step,
                    StopKind::AutoGaveUp,
                    format!("{}{}", step.label(), why),
                    None,
                    StopBy::System,
                )
                .await;
            }
            return;
        }

        let progress = self.recent_progress().remove(&step.id).unwrap_or_default();
        // 被系统中止 / 连续没跑起来的考卷要带「这一步最近的动态」（最近 10 条时间线）。
        let history = self
            .db({
                let (task_id, step_id) = (task.id.clone(), step.id.clone());
                move |s| s.recent_step_event_texts(&task_id, &step_id, 10)
            })
            .await
            .unwrap_or_default();
        // 还等着这一步的下游步骤：写进提示词，让分派者调整方案时一并考虑。
        let dependents = self
            .db({
                let (task_id, step_id) = (task.id.clone(), step.id.clone());
                move |s| {
                    Ok(s.list_steps(&task_id)?
                        .into_iter()
                        .filter(|other| other.id != step_id && other.depends_on.contains(&step_id))
                        .map(|other| other.title)
                        .collect::<Vec<String>>())
                }
            })
            .await
            .unwrap_or_default();
        // 【自你上次看过以后】一轮只取一次（含纠正重问）：同一次轮次里的后续拼装不要把
        // 自己刚写的当成「上次」。
        let since_seen = self.since_seen_of(&task.id).await;
        let mut decision = None;
        let mut failure = String::new();
        let mut corrective: Option<String> = None;
        // 这是这个步骤最后一次自动处置（再出状况就转人）：疑似卡住不能再选「继续等」。
        let last_chance = counted + 1 >= max_handles;
        let now = self.now();
        for _ in 0..2u32 {
            let prompt = handle_prompt(
                &task,
                &step,
                &trigger,
                &progress,
                threshold_secs,
                &dependents,
                corrective.as_deref(),
                last_chance,
                now,
                &history,
                &since_seen,
            );
            match self
                .ask_dispatcher(&task, DispatcherTurn::HANDLE, Some(&step.id), prompt)
                .await
            {
                Ok(text) => match parse_handle(&text) {
                    Some(parsed) if parsed.action == HandleAction::Instruct => {
                        // 老习惯答 instruct：这一步的菜单要是列的是 continue（停着的那几种触发），
                        // 按同一个动作对待。别的菜单不认 instruct 就是真不认，走纠正那一支。
                        let allowed = trigger.allowed(last_chance);
                        let normalized = parsed.normalized_for(allowed);
                        if allowed.contains(&normalized.action) {
                            decision = Some(normalized);
                            break;
                        }
                        failure = "分派者选了这一步不能选的处置".to_string();
                        corrective = Some(format!(
                            "上一次回复里的 action 不是这一步能选的（只能是 {}），请重新输出一个 JSON 对象。",
                            allowed
                                .iter()
                                .map(|a| a.as_str())
                                .collect::<Vec<_>>()
                                .join(" / ")
                        ));
                    }
                    Some(parsed) if trigger.allowed(last_chance).contains(&parsed.action) => {
                        decision = Some(parsed);
                        break;
                    }
                    Some(_) => {
                        failure = "分派者选了这一步不能选的处置".to_string();
                        corrective = Some(format!(
                            "上一次回复里的 action 不是这一步能选的（只能是 {}），请重新输出一个 JSON 对象。",
                            trigger
                                .allowed(last_chance)
                                .iter()
                                .map(|a| a.as_str())
                                .collect::<Vec<_>>()
                                .join(" / ")
                        ));
                    }
                    None => {
                        failure = "分派者的处置意见无法识别".to_string();
                        corrective = Some(
                            "上一次回复不是要求的 JSON 对象（action 只能是 wait / instruct / continue / skip / hold / interrupt / replan / escalate 之一，这一步能选的几种都在上面的菜单里；instruct、interrupt 与 replan 必须带 instruction），请只输出一个 JSON 对象。"
                                .to_string(),
                        );
                    }
                },
                Err(e) => {
                    failure = e;
                    break;
                }
            }
        }
        let Some(decision) = decision else {
            let now = self.now();
            let _ = self
                .push_event(step_event(
                    &step,
                    "step_auto_failed",
                    format!(
                        "{}{}请分派者处置，它没能给出意见（{}），这一步留给你处理",
                        step.label(),
                        trigger.noun(),
                        truncate_chars(failure.trim(), 300)
                    ),
                    now,
                ))
                .await;
            self.write_stop(
                &step,
                StopKind::AutoGaveUp,
                format!(
                    "{}{}分派者没能给出意见（{}），这一步留给你处理",
                    step.label(),
                    trigger.noun(),
                    truncate_chars(failure.trim(), 300)
                ),
                None,
                StopBy::System,
            )
            .await;
            return;
        };

        // 分派者答复时人可能已经处理过这一步：再看一眼，情况不在了就什么都不做。
        let wanted = step.id.clone();
        let Ok((now_step, now_task)) = self.db(move |s| s.get_step_with_task(&wanted)).await else {
            return;
        };
        if !trigger.still_applies(&now_step) || !auto_allowed(&now_task) {
            return;
        }
        let now = self.now();
        let round = counted + 1;
        // 往来卡片里的对方名（执行者显示名）：处置族各分支共用。
        let agent_name = super::step_agent::agent_name_with(
            &*self.agent_label_probe(),
            &super::engine::executor_agent(&now_step, &now_task),
        );
        let data = serde_json::json!({
            "action": decision.action.as_str(),
            "instruction": truncate_chars(&decision.instruction, 1000),
            "reason": truncate_chars(&decision.reason, 1000),
            "round": round,
        });
        let event = |kind: &str, text: String| {
            let mut ev = step_event(&now_step, kind, text, now);
            ev.data = Some(data.clone());
            ev
        };
        // 人工审核档：主智能体把问题用提问卡带给用户、用户答了，就按答复选的动作执行（等同用户
        // 亲自处置；v0.10.3 需求2 后半）；它没问或没人答（这一轮没出过提问卡）时照旧只记建议，
        // 步骤不动。「停下的说明」换成主会话看过的那一行：建议用它写的，来路记主会话。
        let asked_user = self.lead_ask_user_answered(&task.id);
        if task.tier == Tier::ManualReview && !asked_user {
            let _ = self
                .push_event(event(
                    "step_auto_advice",
                    format!(
                        "{}{}分派者的建议：{}（这个任务要你审核，不自动执行）",
                        now_step.label(),
                        trigger.noun(),
                        decision.advice()
                    ),
                ))
                .await;
            // 往来记录（v0.10.3 需求2 前半）：处置建议是主智能体的处置决定（其他）。
            self.log_interaction(super::interactions::NewInteraction::without_result(
                &now_step.task_id,
                Some(&now_step.id),
                Some(i64::from(now_step.position)),
                super::interactions::InteractionDirection::ToExecutor,
                super::interactions::InteractionKind::Other,
                "handle_advice",
                Some(&agent_name),
                &format!("处置建议（第 {} 步，人工审核档）", now_step.position),
                &truncate_chars(&decision.advice(), 2000),
            ))
            .await;
            let (kind, text) = trigger_stop_note(&trigger, &now_step);
            self.write_stop(&now_step, kind, text, Some(decision.advice()), StopBy::Lead)
                .await;
            return;
        }
        match decision.action {
            HandleAction::Wait => {
                let mut next = now_step.clone();
                next.suspected_stuck = false;
                next.stuck_since = None;
                if next.attention == Attention::Stuck {
                    next.attention = Attention::None;
                }
                // 重新计时：不然下一次巡检看到「还是这么久没进展」立刻又标一次。
                next.last_progress_at = Some(now);
                next.updated_at = now;
                let ev = event(
                    "step_auto_wait",
                    format!(
                        "{}被标疑似卡住后，分派者判断它还在正常进行（第 {round}/{max_handles} 次自动处置）：{}。继续等",
                        next.label(),
                        truncate_chars(&decision.reason, 300)
                    ),
                );
                let _ = self.write_step_and_event(&next, ev).await;
                // 往来记录（v0.10.3 需求2 前半）：处置决定（继续等）归「其他」。
                self.log_interaction(super::interactions::NewInteraction::without_result(
                    &next.task_id,
                    Some(&next.id),
                    Some(i64::from(next.position)),
                    super::interactions::InteractionDirection::ToExecutor,
                    super::interactions::InteractionKind::Other,
                    "handle_wait",
                    Some(&agent_name),
                    &format!("第 {} 步：继续等", next.position),
                    &truncate_chars(&decision.reason, 2000),
                ))
                .await;
                self.reset_patience(&next.id, now);
            }
            HandleAction::Instruct => {
                let instruction = decision.instruction.clone();
                // 分派者补的话：执行者收到的第一行写「主会话」（B2-R3）。
                match self
                    .advance_step(
                        &now_step.id,
                        &instruction,
                        super::prompts::FollowUpSource::Lead,
                    )
                    .await
                {
                    Ok(_) => {
                        let _ = self
                            .push_event(event(
                                "step_auto_instruct",
                                format!(
                                    "{}{}分派者替你推进了这一步（第 {round}/{max_handles} 次自动处置）：{}",
                                    now_step.label(),
                                    trigger.noun(),
                                    truncate_chars(&decision.reason, 300)
                                ),
                            ))
                            .await;
                    }
                    Err(e) => {
                        let _ = self
                            .push_event(step_event(
                                &now_step,
                                "step_auto_failed",
                                format!(
                                    "{}{}分派者想推进这一步，但没能发出去：{}",
                                    now_step.label(),
                                    trigger.noun(),
                                    truncate_chars(e.trim(), 300)
                                ),
                                now,
                            ))
                            .await;
                    }
                }
            }
            HandleAction::Continue => {
                // 人亲手停的步骤主会话不能替人继续（E43，02 的 15.2）：回它一句写明原因，
                // 这一步停给人，不再问第二遍。
                let wanted = now_step.id.clone();
                let user_stopped = self
                    .db(move |s| s.open_stop_of(&wanted))
                    .await
                    .ok()
                    .flatten()
                    .is_some_and(|note| note.by == StopBy::User);
                if user_stopped {
                    let _ = self
                        .push_event(step_event(
                            &now_step,
                            "step_auto_failed",
                            format!(
                                "{}{}分派者想让这一步接着做，但这一步是人停的，要继续请人点推进或重试",
                                now_step.label(),
                                trigger.noun()
                            ),
                            now,
                        ))
                        .await;
                    return;
                }
                // 让停着的这一步接着跑：等于人点了「推进」，可以不带话（不带就补一句照步骤指令接着做）。
                let instruction = if decision.instruction.trim().is_empty() {
                    "请继续完成这一步。".to_string()
                } else {
                    decision.instruction.clone()
                };
                // 分派者让停着的这一步接着做：执行者收到的第一行写「主会话」（B2-R3）。
                match self
                    .advance_step(
                        &now_step.id,
                        &instruction,
                        super::prompts::FollowUpSource::Lead,
                    )
                    .await
                {
                    Ok(_) => {
                        let _ = self
                            .push_event(event(
                                "step_auto_continue",
                                format!(
                                    "{}{}分派者让这一步接着做（第 {round}/{max_handles} 次自动处置）：{}",
                                    now_step.label(),
                                    trigger.noun(),
                                    truncate_chars(&decision.reason, 300)
                                ),
                            ))
                            .await;
                    }
                    Err(e) => {
                        let _ = self
                            .push_event(step_event(
                                &now_step,
                                "step_auto_failed",
                                format!(
                                    "{}{}分派者想让这一步接着做，但没能发出去：{}",
                                    now_step.label(),
                                    trigger.noun(),
                                    truncate_chars(e.trim(), 300)
                                ),
                                now,
                            ))
                            .await;
                    }
                }
            }
            HandleAction::Skip => match self.skip_step(&now_step.id).await {
                Ok(_) => {
                    let _ = self
                        .push_event(event(
                            "step_auto_skip",
                            format!(
                                "{}{}分派者跳过了这一步（第 {round}/{max_handles} 次自动处置）：{}",
                                now_step.label(),
                                trigger.noun(),
                                truncate_chars(&decision.reason, 300)
                            ),
                        ))
                        .await;
                    // 往来记录（v0.10.3 需求2 前半）：调度动作（跳过）归「工具」，结果直接就是成了。
                    let record = self
                        .log_interaction(super::interactions::NewInteraction::pending(
                            &now_step.task_id,
                            Some(&now_step.id),
                            Some(i64::from(now_step.position)),
                            super::interactions::InteractionDirection::ToExecutor,
                            super::interactions::InteractionKind::Tool,
                            "scheduling",
                            Some(&agent_name),
                            &format!("第 {} 步：跳过", now_step.position),
                            &truncate_chars(&decision.reason, 2000),
                        ))
                        .await;
                    if let Some(record) = record {
                        self.finish_interaction(record.id, true, "已跳过这一步")
                            .await;
                    }
                }
                Err(e) => {
                    let _ = self
                        .push_event(step_event(
                            &now_step,
                            "step_auto_failed",
                            format!(
                                "{}{}分派者想跳过这一步，但没有跳成：{}",
                                now_step.label(),
                                trigger.noun(),
                                truncate_chars(e.trim(), 300)
                            ),
                            now,
                        ))
                        .await;
                }
            },
            HandleAction::Hold => {
                // 暂缓走档案库那一层，不随后就巡检：巡检的收场路径正等着这个处置的未来可跨线程
                // （`spawn_job` 要 Send），转一圈 `tick` 会和自己成环。
                let hold_at = self.now();
                let wanted = now_step.id.clone();
                let landed = self
                    .db(move |s| s.hold_step(&wanted, hold_at, StopBy::Lead))
                    .await;
                match landed {
                    Ok(Some(landed)) => {
                        self.emit_all(&landed.events);
                        let _ = self
                            .push_event(event(
                                "step_auto_hold",
                                format!(
                                    "{}{}分派者暂缓了这一步（第 {round}/{max_handles} 次自动处置）：{}",
                                    now_step.label(),
                                    trigger.noun(),
                                    truncate_chars(&decision.reason, 300)
                                ),
                            ))
                            .await;
                        // 往来记录（v0.10.3 需求2 前半）：调度动作（暂缓）归「工具」。
                        let record = self
                            .log_interaction(super::interactions::NewInteraction::pending(
                                &now_step.task_id,
                                Some(&now_step.id),
                                Some(i64::from(now_step.position)),
                                super::interactions::InteractionDirection::ToExecutor,
                                super::interactions::InteractionKind::Tool,
                                "scheduling",
                                Some(&agent_name),
                                &format!("第 {} 步：暂缓", now_step.position),
                                &truncate_chars(&decision.reason, 2000),
                            ))
                            .await;
                        if let Some(record) = record {
                            self.finish_interaction(record.id, true, "已暂缓这一步")
                                .await;
                        }
                    }
                    Ok(None) => {}
                    Err(e) => {
                        let _ = self
                            .push_event(step_event(
                                &now_step,
                                "step_auto_failed",
                                format!(
                                    "{}{}分派者想暂缓这一步，但没有暂缓成：{}",
                                    now_step.label(),
                                    trigger.noun(),
                                    truncate_chars(e.trim(), 300)
                                ),
                                now,
                            ))
                            .await;
                    }
                }
            }
            HandleAction::Interrupt => {
                let instruction = decision.instruction.clone();
                let idle_secs = match &trigger {
                    HandleTrigger::Stuck { idle_secs } => *idle_secs,
                    _ => 0,
                };
                self.interrupt_and_continue(&now_step, &now_task, &instruction, idle_secs)
                    .await;
                let _ = self
                    .push_event(event(
                        "step_auto_interrupt",
                        format!(
                            "{}{}，分派者判断它卡住了，打断这一轮并让它继续（第 {round}/{max_handles} 次自动处置）：{}",
                            now_step.label(),
                            trigger.noun(),
                            truncate_chars(&decision.reason, 300)
                        ),
                    ))
                    .await;
            }
            HandleAction::Replan => {
                let instruction = decision.instruction.clone();
                let task_id = now_task.id.clone();
                let requested = self
                    .push_event(event(
                        "step_auto_replan",
                        format!(
                            "{}{}分派者决定调整方案（第 {round}/{max_handles} 次自动处置）：{}",
                            now_step.label(),
                            trigger.noun(),
                            truncate_chars(&instruction, 300)
                        ),
                    ))
                    .await;
                if !matches!(requested, Ok(Some(_))) {
                    return;
                }
                // 往来记录（v0.10.3 需求2 前半）：调整方案归「工具」，异步做完补结果。
                let record = self
                    .log_interaction(super::interactions::NewInteraction::pending(
                        &now_step.task_id,
                        Some(&now_step.id),
                        Some(i64::from(now_step.position)),
                        super::interactions::InteractionDirection::None,
                        super::interactions::InteractionKind::Tool,
                        "replan",
                        None,
                        "调整方案",
                        &truncate_chars(&instruction, 4000),
                    ))
                    .await;
                if let Err(e) = self.replan_task(&task_id, &instruction).await {
                    if let Some(record) = &record {
                        self.finish_interaction(record.id, false, &truncate_chars(e.trim(), 300))
                            .await;
                    }
                    let _ = self
                        .push_event(step_event(
                            &now_step,
                            "step_auto_failed",
                            format!(
                                "{}{}分派者想调整方案，但没有调成：{}",
                                now_step.label(),
                                trigger.noun(),
                                truncate_chars(e.trim(), 300)
                            ),
                            now,
                        ))
                        .await;
                } else if let Some(record) = &record {
                    // 结果行短语（话术守卫口径）：成没成卡片上看得见，具体的新步骤等重出方案的那一轮。
                    self.finish_interaction(record.id, true, "方案已调整").await;
                }
            }
            HandleAction::Escalate => {
                let _ = self
                    .push_event(event(
                        "step_auto_escalated",
                        format!(
                            "{}{}分派者看过，认为需要你来决定：{}",
                            now_step.label(),
                            trigger.noun(),
                            truncate_chars(&decision.reason, 400)
                        ),
                    ))
                    .await;
                // 往来记录（v0.10.3 需求2 前半）：处置决定（交给你）归「其他」。
                self.log_interaction(super::interactions::NewInteraction::without_result(
                    &now_step.task_id,
                    Some(&now_step.id),
                    Some(i64::from(now_step.position)),
                    super::interactions::InteractionDirection::ToExecutor,
                    super::interactions::InteractionKind::Other,
                    "handle_escalate",
                    Some(&agent_name),
                    &format!("第 {} 步：交给你", now_step.position),
                    &truncate_chars(&decision.reason, 2000),
                ))
                .await;
                // 上报时写的那句 reason 就是停给用户的说明（02 的 16.2 第 4 点）。
                self.write_stop(
                    &now_step,
                    StopKind::LeadEscalated,
                    format!(
                        "{}主会话看过，认为要你来定：{}",
                        now_step.label(),
                        truncate_chars(&decision.reason, 400)
                    ),
                    None,
                    StopBy::Lead,
                )
                .await;
            }
        }
    }
}

/// 自动处置只在「活着」的任务上做：停在待确认方案的不动（那一步要么等人确认、要么等复核），
/// 取消 / 已完成的不打扰分派者。
fn auto_allowed(task: &Task) -> bool {
    matches!(task.status, TaskStatus::Active | TaskStatus::Attention)
}

/// 这一种出状况对应「停下的说明」的哪一类、那句话怎么说（人工审核档的建议行用它：
/// 情况是引擎记下的那一句，建议换成主会话写的）。
fn trigger_stop_note(trigger: &HandleTrigger, step: &Step) -> (StopKind, String) {
    match trigger {
        HandleTrigger::Stuck { idle_secs } => (
            StopKind::Stuck,
            format!(
                "{}已经有 {} 分钟没有新进展，被标为疑似卡住",
                step.label(),
                idle_secs / 60
            ),
        ),
        HandleTrigger::Blocked { question, .. } => (
            StopKind::ExecutorBlocked,
            format!("{}受阻，需要你决定：{question}", step.label()),
        ),
        HandleTrigger::Failed { reason, .. } => (
            StopKind::TurnError,
            format!("{}失败了：{reason}。可重试、跳过或推进", step.label()),
        ),
        HandleTrigger::DepsBlocked {
            dep_title,
            happened,
        } => (
            StopKind::DepsBlocked,
            format!("{}在等「{dep_title}」，它{happened}", step.label()),
        ),
        HandleTrigger::Interrupted { reason } => (
            StopKind::SystemAbort,
            format!(
                "{}被系统中止：{reason}（不是你操作的）。已经做到的部分都还在",
                step.label()
            ),
        ),
        HandleTrigger::NotStarted { reason } => {
            (StopKind::NotStarted, format!("{}{reason}", step.label()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_handle_accepts_the_four_actions_and_tolerates_fences() {
        let fenced = "```json\n{\"action\": \"instruct\", \"instruction\": \"直接新建一个示例配置文件\", \"reason\": \"不需要真实凭据\"}\n```";
        let parsed = parse_handle(fenced).unwrap();
        assert_eq!(parsed.action, HandleAction::Instruct);
        assert_eq!(parsed.instruction, "直接新建一个示例配置文件");
        assert_eq!(parsed.reason, "不需要真实凭据");
        let wait = r#"{"action": "wait", "reason": "在跑长命令"}"#;
        assert_eq!(parse_handle(wait).unwrap().action, HandleAction::Wait);
        let replan = r#"{"action": "replan", "instruction": "去掉依赖"}"#;
        assert_eq!(parse_handle(replan).unwrap().action, HandleAction::Replan);
        let escalate = r#"{"action": "escalate", "reason": "需要密码"}"#;
        assert_eq!(
            parse_handle(escalate).unwrap().action,
            HandleAction::Escalate
        );
        // 前后带解释文字、action 的大小写不同也认。
        let noisy = "好的，我的判断是：\n{\"action\": \"Escalate\", \"reason\": \"要用户提供口令\"}\n以上。";
        assert_eq!(parse_handle(noisy).unwrap().action, HandleAction::Escalate);
        // 打断并继续：带指令才认。
        let interrupt = r#"{"action": "interrupt", "instruction": "跳过那步检查，直接改配置", "reason": "命令在等输入"}"#;
        let parsed = parse_handle(interrupt).unwrap();
        assert_eq!(parsed.action, HandleAction::Interrupt);
        assert_eq!(parsed.instruction, "跳过那步检查，直接改配置");
        assert!(parsed
            .advice()
            .starts_with("打断这一轮并让它继续：「跳过那步检查"));
        // v0.10.2 需求15 批次02 的三项：continue 可以不带 instruction（不带话也接着跑），
        // skip / hold 只要 reason。continue 不再是 wait 的别名。
        let cont = r#"{"action": "continue", "reason": "中止不是它的错"}"#;
        let parsed = parse_handle(cont).unwrap();
        assert_eq!(parsed.action, HandleAction::Continue);
        assert_eq!(parsed.instruction, "");
        assert_eq!(parsed.advice(), "让这一步接着做：中止不是它的错");
        let skip = r#"{"action": "skip", "reason": "这一步不必做了"}"#;
        assert_eq!(parse_handle(skip).unwrap().action, HandleAction::Skip);
        let hold = r#"{"action": "hold", "reason": "先放一放"}"#;
        assert_eq!(parse_handle(hold).unwrap().action, HandleAction::Hold);
    }

    #[test]
    fn an_instruct_answer_is_treated_as_continue_where_the_menu_says_continue() {
        let stopped = [
            HandleAction::Continue,
            HandleAction::Skip,
            HandleAction::Replan,
        ];
        let parsed =
            parse_handle(r#"{"action": "instruct", "instruction": "用示例配置", "reason": "r"}"#)
                .unwrap()
                .normalized_for(&stopped);
        assert_eq!(parsed.action, HandleAction::Continue);
        assert_eq!(parsed.instruction, "用示例配置");
        // 疑似卡住的菜单还认 instruct：照旧原样。
        let stuck = [
            HandleAction::Wait,
            HandleAction::Instruct,
            HandleAction::Escalate,
        ];
        let parsed =
            parse_handle(r#"{"action": "instruct", "instruction": "用示例配置", "reason": "r"}"#)
                .unwrap()
                .normalized_for(&stuck);
        assert_eq!(parsed.action, HandleAction::Instruct);
    }

    #[test]
    fn parse_handle_rejects_unknown_actions_and_missing_instructions() {
        assert_eq!(parse_handle(r#"{"action": "abort"}"#), None);
        assert_eq!(
            parse_handle(r#"{"action": "instruct", "reason": "x"}"#),
            None,
            "instruct 没带指令"
        );
        assert_eq!(
            parse_handle(r#"{"action": "interrupt", "reason": "卡住了"}"#),
            None,
            "interrupt 没带指令：打断之后不知道让它怎么继续"
        );
        assert_eq!(
            parse_handle(r#"{"action": "replan", "instruction": "  "}"#),
            None
        );
        assert_eq!(parse_handle("不好意思维持原状"), None);
    }

    #[test]
    fn a_trigger_only_applies_while_the_situation_holds() {
        let mut step = Step::new(
            "s".into(),
            "t",
            1,
            "干活".into(),
            "做".into(),
            "D:/p".into(),
            vec![],
            None,
            0,
        );
        step.status = StepStatus::Running;
        assert!(
            !HandleTrigger::Stuck { idle_secs: 600 }.still_applies(&step),
            "没被标卡住"
        );
        step.suspected_stuck = true;
        assert!(HandleTrigger::Stuck { idle_secs: 600 }.still_applies(&step));
        // 人已经推进过（标记摘了）：情况不在了。
        step.suspected_stuck = false;
        assert!(!HandleTrigger::Stuck { idle_secs: 600 }.still_applies(&step));
        step.status = StepStatus::Blocked;
        assert!(HandleTrigger::Blocked {
            question: "要哪个口令".into(),
            executor_text: String::new()
        }
        .still_applies(&step));
        assert!(!HandleTrigger::Failed {
            reason: String::new(),
            executor_text: String::new()
        }
        .still_applies(&step));
        step.status = StepStatus::Failed;
        assert!(HandleTrigger::Failed {
            reason: String::new(),
            executor_text: String::new()
        }
        .still_applies(&step));
        step.status = StepStatus::Queued;
        step.attention = Attention::Blocked;
        assert!(HandleTrigger::DepsBlocked {
            dep_title: "x".into(),
            happened: "失败了"
        }
        .still_applies(&step));
    }

    #[test]
    fn a_blocked_dependent_is_handled_only_when_nobody_else_will() {
        let skipped = HandleTrigger::deps_blocked("装依赖", "被跳过了").unwrap();
        assert!(matches!(skipped, HandleTrigger::DepsBlocked { .. }));
        assert!(HandleTrigger::deps_blocked("装依赖", "已经不在方案里").is_some());
        // 失败 / 被打断：那时处置的是上游那一步本身（提示词里带上下游），不另请一次。
        assert!(HandleTrigger::deps_blocked("装依赖", "失败了").is_none());
        assert!(HandleTrigger::deps_blocked("装依赖", "被打断了").is_none());
    }

    /// 评审遗留第 14 条：处置考卷里的三条判定规则和其它话术同一个取法（编译期常量直接
    /// 渲染），不再按登记 id 运行时查表——查表那一路读不到时悄悄变空，考卷少一段没人
    /// 报错。这里把三条规则各自的标志性句子钉进考卷：哪一条的取法断了（没登记、读不到），
    /// 这条用例红。
    #[test]
    fn the_handle_exam_carries_all_three_decision_rules() {
        let task = Task {
            id: "t".into(),
            title: "T".into(),
            goal: "把事做完".into(),
            acceptance: None,
            project_scope: vec![],
            tier: Tier::FullAuto,
            status: TaskStatus::Active,
            dispatcher_agent_id: "d".into(),
            dispatcher_provider: None,
            dispatcher_model: None,
            dispatcher_session_id: None,
            executor_agent_id: None,
            executor_provider: None,
            executor_model: None,
            executor_mode: ExecutorMode::Unified,
            plan_summary: None,
            auto_run: true,
            plan_confirmed: true,
            plan_revision: 0,
            last_plan_issue: None,
            worktree_mode: false,
            integration_branch: None,
            created_at: 0,
            updated_at: 0,
            finished_at: None,
        };
        let step = Step::new(
            "s".into(),
            "t",
            1,
            "建配置".into(),
            "建 config.txt".into(),
            "D:/p".into(),
            vec![],
            None,
            0,
        );
        let stuck = handle_prompt(
            &task,
            &step,
            &HandleTrigger::Stuck { idle_secs: 700 },
            &[],
            600,
            &[],
            None,
            false,
            0,
            &[],
            "",
        );
        assert!(
            stuck.contains("选 interrupt，写清楚让它怎么继续"),
            "「打断」那一条在考卷里"
        );
        assert!(
            stuck.contains("选 escalate，把理由写清楚"),
            "「交给人」那一条在考卷里"
        );
        assert!(
            stuck.contains("选 instruct，把话说具体"),
            "「补一句话」那一条在考卷里"
        );
    }

    #[test]
    fn the_prompt_lists_only_the_allowed_actions() {
        let task = Task {
            id: "t".into(),
            title: "T".into(),
            goal: "把事做完".into(),
            acceptance: None,
            project_scope: vec![],
            tier: Tier::FullAuto,
            status: TaskStatus::Active,
            dispatcher_agent_id: "d".into(),
            dispatcher_provider: None,
            dispatcher_model: None,
            dispatcher_session_id: None,
            executor_agent_id: None,
            executor_provider: None,
            executor_model: None,
            executor_mode: ExecutorMode::Unified,
            plan_summary: None,
            auto_run: true,
            plan_confirmed: true,
            plan_revision: 0,
            last_plan_issue: None,
            worktree_mode: false,
            integration_branch: None,
            created_at: 0,
            updated_at: 0,
            finished_at: None,
        };
        let step = Step::new(
            "s".into(),
            "t",
            1,
            "建配置".into(),
            "建 config.txt".into(),
            "D:/p".into(),
            vec![],
            None,
            0,
        );
        let stuck = handle_prompt(
            &task,
            &step,
            &HandleTrigger::Stuck { idle_secs: 700 },
            &[ProgressSnippet {
                at: 0,
                kind: "tool_start".into(),
                text: "npm test".into(),
            }],
            600,
            &["验收".to_string()],
            None,
            false,
            0,
            &[],
            "",
        );
        assert!(stuck.contains("\"action\": \"wait\""));
        assert!(stuck.contains("\"action\": \"instruct\""));
        assert!(stuck.contains("\"action\": \"interrupt\""));
        assert!(
            !stuck.contains("\"action\": \"replan\""),
            "疑似卡住不能调整方案"
        );
        assert!(stuck.contains("700 秒") && stuck.contains("npm test"));
        assert!(
            stuck.contains("还等着这一步的步骤有「验收」"),
            "提示词里要写明下游步骤"
        );

        // 最后一次自动处置：不能再选「继续等」——再等一轮就转人了，等于没处置。
        let last = handle_prompt(
            &task,
            &step,
            &HandleTrigger::Stuck { idle_secs: 700 },
            &[],
            600,
            &[],
            None,
            true,
            0,
            &[],
            "",
        );
        assert!(
            !last.contains("\"action\": \"wait\""),
            "最后一次自动处置不列「继续等」"
        );
        assert!(last.contains("\"action\": \"interrupt\""));
        assert!(last.contains("这是最后一次"));
        assert!(
            !last.contains("自动处置过一次"),
            "不再写死「处置过一次」：次数可配"
        );

        let deps = handle_prompt(
            &task,
            &step,
            &HandleTrigger::DepsBlocked {
                dep_title: "装依赖".into(),
                happened: "失败了",
            },
            &[],
            600,
            &[],
            None,
            false,
            0,
            &[],
            "",
        );
        assert!(deps.contains("\"action\": \"replan\""));
        assert!(
            !deps.contains("\"action\": \"instruct\"") && !deps.contains("\"action\": \"wait\"")
        );
        assert!(deps.contains("「装依赖」失败了"));

        let blocked = handle_prompt(
            &task,
            &step,
            &HandleTrigger::Blocked {
                question: "用哪个口令".into(),
                executor_text: "STEP_RESULT: blocked".into(),
            },
            &[],
            600,
            &[],
            Some("上一次回复不是 JSON"),
            false,
            0,
            &[],
            "",
        );
        assert!(blocked.contains("用哪个口令") && blocked.contains("STEP_RESULT: blocked"));
        assert!(blocked.contains("（上一次回复不是 JSON）"));
        // 打断并继续只有疑似卡住能选：受阻的处置里不列它。
        assert!(!blocked.contains("\"action\": \"interrupt\""));
    }
}
