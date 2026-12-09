//! 任务批次的提示词（v0.10.0 任务批次（原「需求3」））：批次之间怎么共享上下文。
//!
//! 一个任务可以分多个批次安排。从第 2 批起，前后靠两段确定性的文字接起来——都不依赖
//! 模型的记忆：
//!
//! - **给分派者的【前面的批次】**（[`batch_prompt`]）：每一批的要求，每一步的标题、
//!   项目、状态、产出摘要或失败原因。分派者据此只安排这一批要做的事，不重复已完成的，
//!   并把需要沿用的东西写进步骤指令。
//! - **给执行者的【前情】**（[`prior_context`]，由 `prompts::executor_prompt_with_history`
//!   放进步骤指令）：前面每一步「标题 — 状态 — 产出摘要」。执行者本来就看不到分派者的
//!   对话，这一段是它知道「前面做过什么」的唯一来源；每个步骤的摘要有上限、总量有上限，
//!   超了从最早的省起并注明。

use super::batches::BatchRecord;
use super::model::*;
use super::prompts::{
    agents_block, corrective_block, goal_block, project_label, projects_block, JSON_ONLY,
};

/// 「前情」里每个步骤最多这么多字。
const PRIOR_STEP_CHARS: usize = 200;
/// 「前情」总量上限（字）。
const PRIOR_TOTAL_CHARS: usize = 3000;
/// 给分派者的「前面的批次」里，每个步骤的产出 / 原因最多这么多字。
const HISTORY_NOTE_CHARS: usize = 400;

const BATCH_PLAN_FORMAT: &str = "【输出格式】\n\
{\"steps\": [{\"id\": \"s1\", \"title\": \"步骤标题\", \"instruction\": \"给执行者的完整指令\", \
\"project\": \"项目路径\", \"depends_on\": [], \"agent\": \"\"}]}";

/// 一行「标题（项目）：状态。产出 / 原因」，`max_chars` 是产出或原因的上限。
fn step_line(step: &Step, max_chars: usize) -> String {
    let project = project_label(&step.project_path, &[]);
    let mut out = format!(
        "- 步骤 {}「{}」（项目：{project}）：{}",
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

/// 给分派者的【前面的批次】：全部批次、每一步都列（分派者要据此安排，给全一些）。
fn history_block(history: &[BatchRecord<'_>]) -> String {
    let mut out = String::from("【前面的批次】（这个任务已经发生过的事，供你参考）\n");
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

/// 安排下一批的提示词（v0.10.0 任务批次（原「需求3」））。`instruction` 是人对这一批的要求；`history` 是
/// 这一批之前的各批（按批次号升序）；`mode` 是这个任务的执行者方式（分步指定的：这一批的新步骤同样由人在
/// 确认时逐步选，决策清单 E30）；`corrective` 是上一次输出无效时的纠正说明。
#[allow(clippy::too_many_arguments)]
pub fn batch_prompt(
    goal: &str,
    acceptance: Option<&str>,
    instruction: &str,
    history: &[BatchRecord<'_>],
    projects: &[KnownProject],
    projects_locked: bool,
    default_executor: &str,
    mode: super::executor_mode::ExecutorMode,
    known_agents: &[String],
    corrective: Option<&str>,
) -> String {
    let mut out = String::from(
        "你是任务分派者。这个任务已经安排并执行过前面的批次，现在用户要求安排下一批。你只负责安排这一批的步骤，不要自己动手执行任何步骤。\n\n",
    );
    out.push_str(JSON_ONLY);
    out.push_str("\n\n");
    out.push_str(&goal_block(goal, acceptance));
    out.push_str("【用户对这一批的要求】\n");
    out.push_str(instruction.trim());
    out.push_str("\n\n");
    out.push_str(&history_block(history));
    out.push_str(
        "\n【安排要求】\n\
1. 只安排这一批要做的步骤，2 到 6 个。每个步骤要能由一个执行者在一次对话里独立做完。\n\
2. 不要重复前面已经完成的步骤。前面失败、被打断、或没来得及执行（已取消）的步骤：仍然需要做的，重新安排进本批；不需要的不要再安排。\n\
3. 执行者看不到这段对话，也看不到前面批次执行的过程，只能看到每个前面步骤的标题和一句产出摘要。所以每个步骤的 instruction 必须写全：要做什么、涉及哪些文件或范围、做到什么程度算完成；需要沿用前面的约定、接口、文件位置时，在 instruction 里明确写出来。\n\
4. 互相之间没有先后关系的步骤，depends_on 写空数组 []，它们会同时执行；有先后关系的步骤，在 depends_on 里写它必须等待的步骤 id。\n\
5. id 用 s1、s2、s3……本批内不能重复。depends_on 里只能写本批的 id，不能形成循环依赖。\n\
6. 每个步骤只在一个项目里进行；要跨项目就拆成多个步骤。\n\n",
    );
    out.push_str(super::prompts::projects_heading(projects_locked));
    out.push_str(&projects_block(projects, projects_locked));
    out.push_str("【执行智能体】\n");
    out.push_str(&agents_block(default_executor, known_agents, mode));
    out.push_str(BATCH_PLAN_FORMAT);
    out.push('\n');
    out.push_str(&corrective_block(corrective));
    out
}

/// 给执行者的【前情】：前面批次每一步「标题 — 状态 — 产出摘要」。
///
/// 每个步骤的摘要不超过 [`PRIOR_STEP_CHARS`] 字；总量超过 [`PRIOR_TOTAL_CHARS`] 字时从最早的
/// 批次省起，并在开头注明。`history` 为空时返回空串（调用方就不放这一段）。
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
    let mut out = String::from(
        "【前情】这个任务前面的批次已经做过下面这些事，你接在它们后面做。需要沿用的文件、约定以本步骤的指令为准。\n",
    );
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
