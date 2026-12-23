//! 【自你上次看过以后】（v0.10.2 需求15 批次02，02 的 14.1，E41 / E44）：给主会话的每一张
//! 考卷（处置、复核、调整方案、安排下一批）和人在主会话里说话时附的现状块，都带一段
//! 「这个任务里值得知道的事」，按时间、最多 12 条。
//!
//! 「上次看过」= `tasks.lead_seen_at`（每个主会话轮次结束时写：引擎问的轮次在
//! `ask_dispatcher_holding` 结束处，talk 轮在 `finish_lead_reply` 结束处）。拼装前先取这个
//! 时间**之前**定好的那一段（事件落在它之后），再把它更新成现在——同一次轮次里的后续拼装
//! （考卷重试）用的还是第一次取的截点，不把这一轮自己刚写的当成「上次」：调用方一轮只取一次。
//!
//! 数据就是时间线（`events` 表），不另存；种类见 [`SINCE_SEEN_EVENT_KINDS`]（步骤开始 / 完成 /
//! 被重派 / 被中止 / 出错 / 受阻 / 疑似卡住和恢复、主会话上次的处置和它的结果、方案调整成功
//! 或没成功、换执行者、用户让人推进或跳过某一步）。

use super::model::{truncate_chars, TaskEvent};

/// 最多带多少条（E41）。
pub(crate) const SINCE_SEEN_CAP: usize = 12;

/// 算「值得知道」的事件种类。任务域里那种过程性的（派发中、确认过、请求路由的中间态）不带。
const SINCE_SEEN_EVENT_KINDS: &[&str] = &[
    // 步骤的开始 / 完成 / 被重派 / 被中止 / 出错 / 受阻 / 疑似卡住和恢复。
    "step_started",
    "step_completed",
    "step_retry",
    "step_requeued",
    "step_interrupted",
    "step_failed",
    "step_blocked",
    "deps_blocked",
    "step_stuck",
    "step_progress_resumed",
    // 主会话上次的处置和它的结果（处置族）。
    "step_auto_wait",
    "step_auto_instruct",
    "step_auto_interrupt",
    "step_auto_replan",
    "step_auto_continue",
    "step_auto_skip",
    "step_auto_hold",
    "step_auto_escalated",
    "step_auto_advice",
    "step_auto_failed",
    "step_auto_gave_up",
    // 方案调整成功或没成功。
    "plan_revision",
    "plan_issue",
    // 换执行者。
    "step_agent_changed",
    "step_redo_switched",
    // 用户让人推进或跳过某一步；主会话自己做的调度动作（含「补一句话」——与 continue 同一种记法）。
    "step_advanced",
    "step_skipped",
    "step_resumed",
    "lead_action",
    "step_paused",
    "step_released",
    // 主会话交的事没做成（02 文末「补充」）：异步失败的补告知——不许只沉在任务时间线里，
    // 主智能体下一轮的现状块里得看得见，它才好决定换路、重试还是转告用户。
    "talk_action_failed",
];

/// 「自你上次看过以后」的那几条（旧的在前，最多 [`SINCE_SEEN_CAP`] 条）。`since` 是上一次
/// 看过的时刻（还没有过 → 从头）；只取落在它**之后**、此刻之前的事件。
pub(crate) fn since_seen_lines(events: &[TaskEvent], since: Option<i64>, now: i64) -> Vec<String> {
    let mut picked: Vec<&TaskEvent> = events
        .iter()
        .filter(|event| since.is_none_or(|seen| event.at > seen))
        .filter(|event| event.at <= now)
        .filter(|event| {
            SINCE_SEEN_EVENT_KINDS
                .iter()
                .any(|kind| event.kind == *kind)
        })
        .filter(|event| !event.text.trim().is_empty())
        .collect();
    let from = picked.len().saturating_sub(SINCE_SEEN_CAP);
    picked.drain(..from);
    picked
        .into_iter()
        .map(|event| truncate_chars(event.text.trim(), 200))
        .collect()
}

/// 一步最近 `cap` 条时间线的文字（第三方主会话的现状块里每个没结束的步骤带两行，E42），
/// 旧的在前。
pub(crate) fn step_recent_lines(events: &[TaskEvent], step_id: &str, cap: usize) -> Vec<String> {
    let mut picked: Vec<&TaskEvent> = events
        .iter()
        .filter(|event| event.step_id.as_deref() == Some(step_id))
        .filter(|event| !event.text.trim().is_empty())
        .collect();
    let from = picked.len().saturating_sub(cap);
    picked.drain(..from);
    picked
        .into_iter()
        .map(|event| truncate_chars(event.text.trim(), 120))
        .collect()
}

/// 拼成说明块 / 考卷里那一段（【自你上次看过以后】 + 「- 」开头的行）。空的整段不出
/// （还没有值得说的，不占地方）。抬头那句在话术文件 `task-since-seen.md` 里。
pub(crate) fn since_seen_segment(lines: &[String]) -> String {
    if lines.is_empty() {
        return String::new();
    }
    let listed = lines
        .iter()
        .map(|line| format!("- {line}\n"))
        .collect::<String>();
    format!(
        "\n{}",
        super::prompt_render::render(
            &crate::agent::internal_prompts::PROMPT_TASK_SINCE_SEEN,
            &[],
            &[("lines", listed.trim_end())],
        )
    )
}

/// 第三方主会话的现状块里每个没结束的步骤带几行动态（E42）。
const STEP_RECENT_LINES: usize = 2;

/// 按时间线和截点备好现状块的附加段（读档案库的事由调用方做，这里是纯拼装）。
/// `with_step_recent`：只有不带工具的第三方主会话要每步的那两行。
pub(crate) fn lead_extras_of(
    steps: &[super::model::Step],
    events: &[TaskEvent],
    since: Option<i64>,
    now: i64,
    with_step_recent: bool,
) -> LeadExtras {
    LeadExtras {
        since_seen: since_seen_segment(&since_seen_lines(events, since, now)),
        step_recent: if with_step_recent {
            steps
                .iter()
                .filter(|step| {
                    !matches!(
                        step.status,
                        super::model::StepStatus::Completed
                            | super::model::StepStatus::Skipped
                            | super::model::StepStatus::Cancelled
                    )
                })
                .map(|step| {
                    (
                        step.id.clone(),
                        step_recent_lines(events, &step.id, STEP_RECENT_LINES),
                    )
                })
                .collect()
        } else {
            Default::default()
        },
    }
}

/// 现状块要带的附加段（02 的 14.1 / E42）：【自你上次看过以后】那段，加上每个没结束的
/// 步骤最近两行动态（只有不带工具的第三方主会话用得上——它做不到一问一答地「看一步」）。
#[derive(Default)]
pub(crate) struct LeadExtras {
    /// 渲染好的整段（空 = 不带）。
    pub since_seen: String,
    /// 步骤 id ─▶ 最近两行动态。
    pub step_recent: std::collections::HashMap<String, Vec<String>>,
}
