//! 任务批次的提示词（v0.10.0 任务批次（原「需求3」））：批次之间怎么共享上下文。
//!
//! 一个任务可以分多个批次安排。从第 2 批起，前后靠两段确定性的文字接起来——都不依赖
//! 模型的记忆：
//!
//! - **给分派者的【前面的批次】**（[`history_lines`]，拼进 `prompts::dispatcher_exam`
//!   的批次考卷模板）：每一批的要求，每一步的标题、项目、状态、产出摘要或失败原因。
//!   分派者据此只安排这一批要做的事，不重复已完成的，并把需要沿用的东西写进步骤指令。
//! - **给执行者的【前情】**（[`prior_context`]，由 `prompts::executor_step_prompt`
//!   放进步骤指令）：前面每一步「标题 — 状态 — 产出摘要」。执行者本来就看不到分派者的
//!   对话，这一段是它知道「前面做过什么」的唯一来源；每个步骤的摘要有上限、总量有上限，
//!   超了从最早的省起并注明。

use super::batches::BatchRecord;
use super::model::*;
use super::prompts::project_label;
use crate::agent::internal_prompts;

/// 「太长」的数（v0.10.3 需求10，确认44；开发时定，真机量集中测试对账）：一个步骤的会话
/// 跑到这么多轮以上，考卷里写一句「这个会话很长，建议新开会话」，照常允许沿用。
/// 轮数口径是引擎记录的近似值（发起过的轮次 + 返工轮数），不是会话文件里的消息条数。
pub const LONG_SESSION_TURNS: u32 = 60;

/// 「前情」里每个步骤最多这么多字。
const PRIOR_STEP_CHARS: usize = 200;
/// 「前情」总量上限（字）。
const PRIOR_TOTAL_CHARS: usize = 3000;
/// 给分派者的「前面的批次」里，每个步骤的产出 / 原因最多这么多字。
const HISTORY_NOTE_CHARS: usize = 400;

/// 一行「标题（项目，执行者：X，已跑 N 轮）：状态。产出 / 原因」，`max_chars` 是产出或原因的上限。
/// 「执行者 / 已跑 N 轮」两样是给分派者判断能不能沿用的（v0.10.3 需求10）：执行者没指定的写「默认」
/// （它实际用的就是任务默认那一个）；只有带会话号（开跑过）的才写「已跑 N 轮」，超了
/// [`LONG_SESSION_TURNS`] 再添一句长会话提示——提示不强制，照常允许沿用。
fn step_line(step: &Step, max_chars: usize) -> String {
    let project = project_label(&step.project_path, &[]);
    let executor = match step
        .agent_id
        .as_deref()
        .map(str::trim)
        .filter(|a| !a.is_empty())
    {
        Some(agent) => agent.to_string(),
        None => "默认".to_string(),
    };
    let mut extra = format!("，执行者：{executor}");
    let has_session = step
        .session_id
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty());
    if has_session {
        let turns = step.attempt + step.rework_rounds;
        extra.push_str(&format!("，已跑 {turns} 轮"));
        if turns >= LONG_SESSION_TURNS {
            extra.push_str(&format!(
                "；{}",
                crate::command_center::prompts::long_session_hint_seg()
            ));
        }
    }
    let mut out = format!(
        "- 步骤 {}「{}」（项目：{project}{extra}）：{}",
        step.position,
        step.title,
        step.status.label()
    );
    let note = step
        .result_summary
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("产出：{}", truncate_chars(s, max_chars)));
    let reason = step
        .error
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("原因：{}", truncate_chars(s, max_chars)));
    match (note, reason) {
        (Some(note), Some(reason)) => out.push_str(&format!("。{note}；{reason}")),
        (Some(note), None) => out.push_str(&format!("。{note}")),
        (None, Some(reason)) => out.push_str(&format!("。{reason}")),
        (None, None) => {}
    }
    out
}

/// 一批的抬头：`第 2 批`，有要求时带「要求：…」。
fn batch_heading(no: u32, instruction: Option<&str>) -> String {
    match instruction.map(str::trim).filter(|s| !s.is_empty()) {
        Some(text) => format!("第 {no} 批（要求：{}）", truncate_chars(text, 300)),
        None => format!("第 {no} 批（没有单独的要求，按任务目标安排）"),
    }
}

/// 给分派者的【前面的批次】的步骤行（分派者要据此安排，给全一些）。固定头在
/// `task-batch.md` 模板里，这里只产每批的抬头与每步一行。
pub(super) fn history_lines(history: &[BatchRecord<'_>]) -> String {
    let mut out = String::new();
    for batch in history {
        out.push_str(&batch_heading(batch.no, batch.instruction));
        out.push('\n');
        if batch.steps.is_empty() {
            out.push_str("- （这一批没有步骤）\n");
        }
        for step in batch.steps {
            out.push_str(&step_line(step, HISTORY_NOTE_CHARS));
            out.push('\n');
        }
    }
    out
}

/// 给执行者的【前情】：前面批次每一步「标题 — 状态 — 产出摘要」。首句是话术（`task-prior`），
/// 后面每批的抬头与每步一行是数据行（按档案拼，不入话术目录）。
///
/// 每个步骤的摘要不超过 [`PRIOR_STEP_CHARS`] 字；总量超过 [`PRIOR_TOTAL_CHARS`] 字时从最新的
/// 批次往前装；装不下的（最早的）省掉。`history` 为空时返回空串（调用方就不放这一段）。
pub fn prior_context(history: &[BatchRecord<'_>]) -> String {
    if history.is_empty() {
        return String::new();
    }
    // 每批先各自成段，再从最新的一批往前装；装不下的（最早的）省掉。
    let mut sections: Vec<(usize, String)> = history
        .iter()
        .map(|batch| {
            let mut text = batch_heading(batch.no, batch.instruction);
            text.push('\n');
            for step in batch.steps {
                text.push_str(&step_line(step, PRIOR_STEP_CHARS));
                text.push('\n');
            }
            (text.chars().count(), text)
        })
        .collect();
    let mut kept: Vec<(usize, String)> = Vec::new();
    let mut used = 0usize;
    let mut dropped_batches: Vec<u32> = Vec::new();
    for (batch, (size, text)) in history.iter().zip(sections.drain(..)).rev() {
        if !kept.is_empty() && used + size > PRIOR_TOTAL_CHARS {
            dropped_batches.push(batch.no);
            continue;
        }
        used += size;
        kept.push((size, text));
    }
    kept.reverse();
    let mut out = super::prompt_render::render(&internal_prompts::PROMPT_TASK_PRIOR, &[], &[]);
    if !dropped_batches.is_empty() {
        dropped_batches.sort_unstable();
        let first = dropped_batches[0];
        let last = dropped_batches[dropped_batches.len() - 1];
        out.push_str(&format!(
            "（第 {first}{ellipsis}批的内容较早已省略）\n",
            ellipsis = if first == last {
                String::new()
            } else {
                format!(" 到 {last}")
            }
        ));
    }
    for (_, text) in kept {
        out.push_str(&text);
    }
    out
}
