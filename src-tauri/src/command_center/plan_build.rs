//! 方案落地的纯计算：方案里的步骤怎么变成步骤行、改写方案时怎么并进现有
//! 步骤、步骤不再执行时怎么作废它名下的请求。
//!
//! 这些函数不碰运行态、不发起副作用，落库由 `dispatch.rs` 的 `apply_initial_plan` /
//! `apply_replan` 与 `batch.rs` 的 `apply_batch_plan` 在一个事务里做。单独成文件只是
//! 为了让 `mod.rs` 不越过千行。改写方案那一条（[`replan_landing`]）连「并方案」本身也放在落地的
//! 那个事务里做：按步骤**此刻**的行算，不按出方案之前的快照。
//!
//! 批次（v0.10.0 任务批次（原「需求3」））：新步骤只会落进正在安排的那一批（`steps_from_plan` 显式接收
//! 批次号）；第 2 批起步骤 id 带批次前缀；序号跨批次连续。

use std::collections::HashMap;

use super::engine::settled_step;
use super::model::*;
use super::prompts::PlannedStep;
use super::store::Store;

/// 步骤 id 里方案用的那一段：`<任务 id>-s3` → `s3`，`<任务 id>-s3~1` → `s3`。
///
/// 第 2 批起 id 带批次前缀（`<任务 id>-b2-s1`，见 [`allocate_step_id`]）：按这一步自己
/// 所属的批次号摘掉**一个**前缀——所以方案 id 本身长得像 `b2-s1` 也不会认错。
fn plan_id_of<'a>(step: &'a Step, task_id: &str) -> Option<&'a str> {
    let rest = step.id.strip_prefix(task_id)?;
    let rest = rest.strip_prefix('-').unwrap_or(rest);
    let rest = if step.batch_no > 1 {
        rest.strip_prefix(&format!("b{}-", step.batch_no))
            .unwrap_or(rest)
    } else {
        rest
    };
    Some(rest.split('~').next().unwrap_or(rest))
}

/// 给新插入的步骤分配不重复的 id：首次用 `<任务 id>-<方案 id>`，重名时加 `~n`。
/// 第 2 批起前面多一段批次号（`<任务 id>-b2-<方案 id>`），和前面批次里同一个方案 id
/// 的步骤不会撞。`used` 里要有这个任务**全部**步骤的 id。
pub(super) fn allocate_step_id(
    task_id: &str,
    plan_id: &str,
    used: &mut Vec<String>,
    batch_no: u32,
) -> String {
    let base = if batch_no > 1 {
        format!("{task_id}-b{batch_no}-{plan_id}")
    } else {
        format!("{task_id}-{plan_id}")
    };
    let mut candidate = base.clone();
    let mut n = 1;
    while used.contains(&candidate) {
        candidate = format!("{base}~{n}");
        n += 1;
    }
    used.push(candidate.clone());
    candidate
}

/// 按方案生成步骤行（都是排队中），落进第 `batch_no` 批。`real_id_of` 把方案 id 换成
/// 步骤 id。
#[allow(clippy::too_many_arguments)]
pub(super) fn steps_from_plan(
    task_id: &str,
    plan: &[PlannedStep],
    real_id_of: &dyn Fn(&str) -> String,
    first_position: u32,
    batch_no: u32,
    now: i64,
) -> Vec<Step> {
    plan.iter()
        .enumerate()
        .map(|(i, p)| {
            let mut step = Step::new(
                real_id_of(&p.id),
                task_id,
                first_position + i as u32,
                p.title.clone(),
                p.instruction.clone(),
                p.project_path.clone(),
                p.depends_on.iter().map(|d| real_id_of(d)).collect(),
                p.agent_id.clone(),
                now,
            );
            step.batch_no = batch_no;
            step
        })
        .collect()
}

pub(super) fn plan_summary(steps: &[Step]) -> String {
    steps
        .iter()
        .map(|s| format!("{}. {}", s.position, s.title))
        .collect::<Vec<_>>()
        .join("；")
}

/// 改写方案的合并结果。
pub(super) struct ReplanMerge {
    /// 新插入的步骤（新增 + 改写）。
    pub(super) insert: Vec<Step>,
    /// 删除的旧行：被改写的、以及新方案里不再出现的未开始步骤。
    pub(super) delete: Vec<String>,
    /// 要覆盖的旧行：新方案不再包含、于是被标为跳过的步骤。
    pub(super) skipped: Vec<Step>,
    /// 被标跳过时仍在执行的步骤（要先中止）。
    pub(super) skipped_running: Vec<String>,
    pub(super) events: Vec<NewEvent>,
    /// 这次调整改掉了哪一步的执行者（v0.10.1 需求4 S9：主智能体按用户的要求改的也记一条时间线）：
    /// (改写后的步骤, 改之前的执行者；空 = 原先是默认)。新方案没写执行者的沿用原指定（T4），不在里面。
    pub(super) executor_changes: Vec<(Step, Option<String>)>,
    /// 换执行者重做的步骤（v0.10.1 需求6 H14）：已完成的步骤在方案里标了 `redo`。
    /// (落库前的旧行, 重做后的新行——行还是这一行，回到排队中)。
    pub(super) redone: Vec<(Step, Step)>,
}

/// 把新方案并进现有步骤（规则见 `CommandCenterService::apply_replan`）。
///
/// `existing` 是**最新批次**的步骤（重新分派只动最新批次）；`all_ids` 是这个任务全部
/// 步骤的 id——新步骤的 id 不能和任何批次的撞；`next_position` 接在任务里最大的序号后面
/// （批次之后序号跨批次连续）。
#[allow(clippy::too_many_arguments)]
pub(super) fn merge_replan(
    task_id: &str,
    existing: &[Step],
    plan: &[PlannedStep],
    all_ids: &[String],
    next_position: u32,
    now: i64,
) -> ReplanMerge {
    let find_existing = |id: &str| existing.iter().find(|e| plan_id_of(e, task_id) == Some(id));
    let mut used: Vec<String> = all_ids.to_vec();
    let batch_no = existing
        .iter()
        .map(|s| s.batch_no)
        .max()
        .unwrap_or(1);
    let mut fresh: Vec<PlannedStep> = Vec::new();
    let mut rewritten = 0usize;
    let mut delete: Vec<String> = Vec::new();
    // (改写后在 `insert` 里的位置, 改之前的执行者；空 = 原先是默认)。
    let mut executor_before: Vec<(usize, Option<String>)> = Vec::new();
    // 已完成的步骤标了 redo（v0.10.1 需求6 H14）：换执行者重做。依赖里的 id 要等新步骤的 id 定下来才换算，
    // 所以先记下，循环之后再拼新行。
    let mut redo_wanted: Vec<(&Step, &PlannedStep)> = Vec::new();
    for p in plan {
        match find_existing(&p.id) {
            // 新增。
            None => fresh.push(p.clone()),
            // 还没开始：整步按新方案改写（旧行删除，新行沿用同一个方案 id）。
            Some(e) if matches!(e.status, StepStatus::Queued | StepStatus::Ready) => {
                rewritten += 1;
                delete.push(e.id.clone());
                let mut next = p.clone();
                // 你手工改过的不丢（v0.10.1 需求4 T4）：新方案没写执行者、而这一步之前已经指定了的，
                // 沿用原来的指定；新方案写了别的，以新方案为准。
                if next.agent_id.is_none() {
                    next.agent_id = e.agent_id.clone();
                } else if next.agent_id != e.agent_id {
                    executor_before.push((fresh.len(), e.agent_id.clone()));
                }
                fresh.push(next);
            }
            // 已完成 + 标了 redo：换执行者重做（v0.10.1 需求6 H14），不再「原样保留」。
            // 标了 redo 但还没做完的、或没标 redo 的已完成步骤：照下面原样保留。
            Some(e) if e.status == StepStatus::Completed && p.redo => redo_wanted.push((e, p)),
            // 已完成 / 执行中 / 已打断 / 失败 / 受阻：原样保留。
            Some(_) => {}
        }
    }
    // 新步骤排在留下的旧步骤后面；id 首次用 `<任务 id>-<方案 id>`，重名加 `~n`。
    let mut fresh_ids: HashMap<String, String> = HashMap::new();
    for p in &fresh {
        let id = allocate_step_id(task_id, &p.id, &mut used, batch_no);
        fresh_ids.insert(p.id.clone(), id);
    }
    let real_id_of = |plan_id: &str| -> String {
        fresh_ids
            .get(plan_id)
            .cloned()
            .or_else(|| find_existing(plan_id).map(|e| e.id.clone()))
            .unwrap_or_default()
    };
    let insert = steps_from_plan(task_id, &fresh, &real_id_of, next_position, batch_no, now);
    // 换执行者重做（v0.10.1 需求6 H14）：行还是这一行——标题、指令、项目、依赖按新方案；执行者取新方案
    // 写的（没写沿用原来的，同 T4），和原来不是同一个才换；回到排队中，上一轮的痕迹清掉。
    let redone: Vec<(Step, Step)> = redo_wanted
        .into_iter()
        .map(|(before, p)| {
            let mut base = before.clone();
            base.title = p.title.clone();
            base.instruction = p.instruction.clone();
            base.project_path = p.project_path.clone();
            base.depends_on = p.depends_on.iter().map(|d| real_id_of(d)).collect();
            let wanted = p.agent_id.clone().or_else(|| before.agent_id.clone());
            let changed = (wanted != before.agent_id).then_some(wanted).flatten();
            (
                before.clone(),
                super::handoff::redone_row(&base, changed.as_deref(), now),
            )
        })
        .collect();

    // 旧步骤的去留。
    let mut skipped: Vec<Step> = Vec::new();
    let mut skipped_running: Vec<String> = Vec::new();
    let mut skipped_titles: Vec<String> = Vec::new();
    let mut dropped = 0usize;
    for e in existing {
        if delete.contains(&e.id) {
            continue;
        }
        let kept = plan
            .iter()
            .any(|p| Some(p.id.as_str()) == plan_id_of(e, task_id));
        if kept {
            continue;
        }
        match e.status {
            StepStatus::Queued | StepStatus::Ready => {
                delete.push(e.id.clone());
                dropped += 1;
            }
            StepStatus::Running
            | StepStatus::Interrupted
            | StepStatus::Failed
            | StepStatus::Blocked => {
                if e.status == StepStatus::Running {
                    skipped_running.push(e.id.clone());
                }
                skipped_titles.push(format!("{}. {}", e.position, e.title));
                skipped.push(settled_step(e, StepStatus::Skipped, Attention::None, now));
            }
            _ => {}
        }
    }

    let mut events = Vec::new();
    if !skipped_titles.is_empty() {
        events.push(NewEvent::new(
            task_id,
            None,
            "steps_skipped_by_replan",
            format!(
                "新方案不再包含这些步骤，已标记为跳过：{}",
                skipped_titles.join("、")
            ),
            None,
            now,
        ));
    }
    let mut summary = format!(
        "方案已调整：新增 {} 步，改写 {rewritten} 步",
        fresh.len().saturating_sub(rewritten)
    );
    if dropped > 0 {
        summary.push_str(&format!("，移除 {dropped} 个尚未开始的旧步骤"));
    }
    if !skipped_titles.is_empty() {
        summary.push_str(&format!("，不再保留 {} 步", skipped_titles.len()));
    }
    if !redone.is_empty() {
        summary.push_str(&format!("，{} 步换执行者重做", redone.len()));
    }
    events.push(NewEvent::new(
        task_id,
        None,
        "replan_applied",
        summary,
        None,
        now,
    ));
    ReplanMerge {
        redone,
        executor_changes: executor_before
            .into_iter()
            .filter_map(|(index, before)| insert.get(index).cloned().map(|step| (step, before)))
            .collect(),
        insert,
        delete,
        skipped,
        skipped_running,
        events,
    }
}

/// 改写方案落地的全部结果（[`replan_landing`]）：事务里要写的几份，和落库之后要做副作用的那几份。
pub(super) struct ReplanLanding {
    /// 落库后的任务行。
    pub stored: Task,
    /// 新插入的步骤（新增 + 改写）。
    pub insert: Vec<Step>,
    /// 删除的旧行。
    pub delete: Vec<String>,
    /// 整行覆盖的旧行：标为跳过的、换执行者重做后的。
    pub overwritten: Vec<Step>,
    /// 和方案在同一个事务里落地的全部时间线。
    pub events: Vec<NewEvent>,
    /// 换执行者重做的步骤：(落库前的旧行, 重做后的新行)。
    pub redone: Vec<(Step, Step)>,
    /// 被标跳过时仍在执行的步骤（落库之后要先中止）。
    pub skipped_running: Vec<String>,
    /// 被标为跳过的步骤 id。
    pub skipped_ids: Vec<String>,
}

/// 改写方案落地（v0.10.1 需求4 评审修复，D-P2-15）：按步骤**此刻**的样子并方案，算出任务状态、要写的行
/// 和时间线。规则见 `CommandCenterService::apply_replan`。`steps` 是这个任务此刻的全部步骤（在落地的
/// 事务里读出来的，不是出方案之前的那份快照）；`agent_name` 把智能体号换成给人看的名字（时间线用）。
pub(super) fn replan_landing(
    task: &Task,
    steps: &[Step],
    plan: &[PlannedStep],
    record: Option<&serde_json::Value>,
    now: i64,
    agent_name: &dyn Fn(&str) -> String,
) -> ReplanLanding {
    // 重新分派只动最新批次：给它看的、要它合并的都是最新批次的步骤；新步骤的 id 却不能和任何批次的撞
    // （任务批次）。序号接在任务里最大的序号后面（批次之后序号跨批次连续）。
    let latest_no = steps.iter().map(|s| s.batch_no).max().unwrap_or(1);
    let existing: Vec<Step> = steps
        .iter()
        .filter(|s| s.batch_no == latest_no)
        .cloned()
        .collect();
    let all_ids: Vec<String> = steps.iter().map(|s| s.id.clone()).collect();
    let next_position = steps.iter().map(|s| s.position).max().unwrap_or(0) + 1;
    let ReplanMerge {
        insert,
        delete,
        skipped,
        skipped_running,
        events,
        executor_changes,
        redone,
    } = merge_replan(&task.id, &existing, plan, &all_ids, next_position, now);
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
    let mut next = task.clone();
    next.plan_summary = Some(plan_summary(&final_steps));
    // R1：新方案里还有没开始的步骤，就再过一次确认门（任务勾了「自动执行」的不再确认）；
    // 已经在跑的照常跑。
    let queued = final_steps
        .iter()
        .filter(|s| s.status == StepStatus::Queued)
        .count();
    // R1 里的「勾了自动执行」：分步指定的任务不算勾（一律先确认，逐步选执行者）。
    next.status = super::confirm::status_after_plan(
        !super::executor_mode::runs_automatically(&next),
        &final_steps,
        true,
    );
    next.updated_at = now;
    let mut all_events = events;
    // 已经开始执行（含出方案那几分钟里刚起跑的）、已经停下或做完又没标 redo 的步骤原样保留：新方案里对它们
    // 写了改动的，没有采用——明说，不静默。
    let unchanged: Vec<String> = plan
        .iter()
        .filter_map(|p| {
            let e = existing
                .iter()
                .find(|e| plan_id_of(e, &task.id) == Some(p.id.as_str()))?;
            let kept = !matches!(e.status, StepStatus::Queued | StepStatus::Ready)
                && !(e.status == StepStatus::Completed && p.redo);
            let changed = e.title != p.title
                || e.instruction != p.instruction
                || e.project_path != p.project_path
                || p.agent_id
                    .as_deref()
                    .is_some_and(|agent| Some(agent) != e.agent_id.as_deref());
            (kept && changed).then(|| e.label())
        })
        .collect();
    if !unchanged.is_empty() {
        all_events.push(NewEvent::new(
            &task.id,
            None,
            "replan_changes_dropped",
            format!(
                "这些步骤已经在执行或已经停下，新方案里对它们的改动没有采用：{}",
                unchanged.join("、")
            ),
            None,
            now,
        ));
    }
    if next.status == TaskStatus::Confirming {
        all_events.push(NewEvent::new(
            &next.id,
            None,
            super::confirm::AWAITING_CONFIRMATION,
            super::confirm::awaiting_confirmation_text(queued, true),
            None,
            now,
        ));
    }
    all_events.extend(super::talk::plan_record_event(&next.id, record, now));
    // 主智能体按用户的要求改了哪一步的执行者：各记一条时间线（v0.10.1 需求4 S9），和方案在同一个
    // 事务里落地。「改之前的」取的是这一步此刻的执行者——出方案期间人在面板上改过，就从改过的那个算起。
    for (step, before) in &executor_changes {
        let text = super::step_agent::executor_change_text(
            step,
            before.as_deref(),
            step.agent_id.as_deref(),
            &next,
            agent_name,
            true,
        );
        let data = serde_json::json!({
            "step_id": step.id,
            "agent_id": step.agent_id,
        });
        all_events.push(NewEvent::new(
            &step.task_id,
            Some(&step.id),
            super::step_agent::STEP_AGENT_CHANGED_EVENT,
            text,
            Some(data),
            now,
        ));
    }
    // 重做的旧行整行覆盖成重做后的样子（和标为跳过的旧行走同一个入口）。
    let overwritten: Vec<Step> = skipped
        .iter()
        .cloned()
        .chain(redone.iter().map(|(_, after)| after.clone()))
        .collect();
    let skipped_ids: Vec<String> = skipped.iter().map(|s| s.id.clone()).collect();
    ReplanLanding {
        stored: next,
        insert,
        delete,
        overwritten,
        events: all_events,
        redone,
        skipped_running,
        skipped_ids,
    }
}

/// 步骤不再执行（打断 / 跳过 / 被新方案移除）时作废它名下未完结的请求。返回
/// 作废的请求 id。
pub(super) fn close_step_requests(
    store: &Store,
    step_id: &str,
    reason: &str,
    now: i64,
) -> Result<Vec<String>, String> {
    let step = store.get_step(step_id)?;
    let mut closed = Vec::new();
    for mut rec in store.list_open_requests(Some(&step.task_id))? {
        if rec.step_id.as_deref() == Some(step_id) {
            rec.state = RequestState::Failed.as_str().to_string();
            rec.final_answer = Some(reason.to_string());
            rec.resolved_at = Some(now);
            store.update_request(&rec)?;
            closed.push(rec.id);
        }
    }
    Ok(closed)
}
