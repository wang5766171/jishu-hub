//! 调度 / 步骤执行 / 复核 / 恢复。
//!
//! 分工：分派者（模型）产提案，引擎（确定性代码）做
//! 裁决。本文件里没有任何语义判断——
//! - 「一步算不算完成」「执行者的请求该不该答应」由分派者给结论
//!   （`ask_dispatcher`），复不复核也由它自己定（一页纸批注第 4 条：它可以回
//!   「不复核」，引擎改按执行者自己的结束标记收场）；引擎只管次数上限（返工 ≤2 轮、
//!   自动重试 ≤2 次、出方案 ≤3 次）与状态流转；
//! - 校验（项目是否在清单里、依赖是否成环）不信任模型，不合格就退回重出。
//!
//! 租约：步骤从 Ready 变 Running 时写入随机 `lease_token`；后台任务写回状态
//! 一律带上自己领取时的租约，租约不符就放弃（人已经重试 / 打断 / 跳过了）。
//!
//! **引擎自己从不中止任何回合**（看护只标「疑似卡住」，不替人判断）。一轮执行多久都不设上限：长时间没有新进展
//! 只由看护标成「疑似卡住」并呈报。中止只有两个来处：人（打断 / 跳过 / 取消），和分派者在
//! 处置里明确选了「打断并继续」（`handle.rs` → [`CommandCenterService::interrupt_and_continue`]）
//! ——后者是引擎替分派者执行它的判断，不是引擎自己判断卡不卡。进程死掉、传输出错表现为回合以
//! 出错收场，走出错恢复（没产出就自动重试 ≤2 次，否则转人工）——那是回合结束之后的处置，不是
//! 打断正在执行的回合。应用重启时还在执行的步骤不自动重新执行——标「已打断」等人推进或重试
//! （`recover.rs`，v0.10.2 需求15 批次13）。
//!
//! 每次巡检（`plan_tick`）是纯计算：拿步骤快照 + 运行态快照算出「要改哪些
//! 步骤、写哪些时间线、起哪些后台任务」，落盘成功后才执行副作用。

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use super::caretaker::{self, CaretakerAction};
use super::handle::HandleTrigger;
use super::launcher::SendRequest;
use super::launcher::{AskTurn, Role};
use super::model::*;
use super::prompts::{self, Verdict, VerdictKind};
use super::service::{CommandCenterService, Continuation};

/// 一步最多发起 3 次（首次 + 2 次自动重试）。
pub(crate) const MAX_ATTEMPTS: u32 = 3;
/// 复核要求返工的轮数上限。
pub(crate) const MAX_REWORK: u32 = 2;
/// 自动重试的间隔（毫秒）：第一次 10 秒，第二次 30 秒。
const RETRY_DELAYS_MS: [u64; 2] = [10_000, 30_000];
/// 最近进展时刻落库的最小间隔（毫秒）：不必每个事件都写库。
const PROGRESS_PERSIST_INTERVAL_MS: i64 = 30_000;

// 步骤指令附注的措辞都在话术文件里（`task-notes`，登记见 `agent::internal_prompts`，五个裁剪片段）：
// 自动重试、接着原来的会话做、换执行者重做（说了 / 没说不满意哪里）、工作树里有上次留下的改动。
// 取料统一走 `prompts::note_seg`，这里只决定是哪一种。

/// 发送失败后的自动重试附注。
fn retry_note() -> String {
    super::prompts::note_seg(super::prompts::NoteKind::Retry)
}

/// 重试 / 重新执行一个已经有会话的步骤附的说明（v0.10.0 装包后第七轮反馈第 5 条：执行者的引擎
/// 中途被结束，重试要接回原来的会话）。步骤有会话号又被重新发起，说明它上一轮在这个会话里
/// 没做完——接着做，别从头来。
fn resume_note() -> String {
    super::prompts::note_seg(super::prompts::NoteKind::Resume)
}

/// 步骤接得上的会话号。空串不算；临时号（`pending-…`）也不算——那是新会话真实会话号到手前
/// 追踪用的键，拿它当会话号去续，等于续一个不存在的会话。
pub(super) fn resumable_session(step: &Step) -> Option<&str> {
    step.session_id
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .filter(|s| !crate::agent::command_config::is_transient_session_id(s))
}

/// 执行者经 `jishu_step_result` 工具上报的步骤结果（2026-12-10 反馈第 5 条：只有内置 jishu agent 用
/// 工具上报；其它智能体照旧明文，引擎两边都认）。随 [`TurnOutcome`] 到收场那里，优先于明文标记。
#[derive(Debug, Clone)]
pub(crate) struct StepToolResult {
    pub done: bool,
    /// `blocked` 时执行者写的原因；done 时为空。
    pub reason: String,
}

/// 一轮对话结束时引擎取走的现场。
#[derive(Debug, Clone)]
pub(crate) struct TurnOutcome {
    pub end: TurnEnd,
    /// 这份收场属于哪一轮（[`super::service::CommandCenterService::step_turn_seq`]）：这一步在
    /// 它之后又发过新一轮的，这份收场直接丢弃（B2-R5）——旧收场不碰步骤状态、不写「被系统中止」、
    /// 不请主会话。
    pub turn_seq: u64,
    /// 本轮里说过的话。
    pub text: String,
    /// 本轮里模型有没有说过话或调过工具。
    pub had_output: bool,
    pub errors: Vec<String>,
    /// 是引擎自己要求中止的（人打断 / 跳过 / 取消，或新方案不再保留这一步）。
    pub abort_requested: bool,
    /// 引擎没有要求、回合却以中止收场时的来路标记（人停的 / 系统停的，见 [`super::launcher::AbortSource`]）。
    pub external_abort: Option<super::launcher::ExternalAbort>,
    /// 本轮里执行者经 `jishu_step_result` 工具上报的结果（[`StepToolResult`]）；没有（其它智能体、
    /// 或工具没调成）就是 `None`，收场按回复文字里的明文标记（兜底解析一直保留）。
    pub step_result: Option<StepToolResult>,
}

/// 巡检用的会话追踪快照。
#[derive(Debug, Clone)]
pub(crate) struct TrackedInfo {
    pub last_event_at: i64,
    /// 回合已结束、还没被处理时为 `Some`。
    pub outcome: Option<TurnOutcome>,
    /// 已排定自动重试。
    pub retrying: bool,
    /// 这一轮此刻有没有在跑的工具 / 命令（需求3 第 4 件-⑥：看护分清还在跑与卡死）。
    pub in_tool: bool,
}

/// 一个待处理的回合结束。
#[derive(Debug, Clone)]
pub(crate) struct TurnEndJob {
    pub step_id: String,
    pub lease: Option<String>,
    pub outcome: TurnOutcome,
}

/// 一次巡检的处置方案（纯计算结果）。
#[derive(Default)]
pub(crate) struct TickPlan {
    /// 要整行覆盖的步骤。
    pub updates: Vec<Step>,
    /// 只刷新最近进展时刻的步骤。
    pub progress: Vec<(String, i64)>,
    pub events: Vec<NewEvent>,
    /// 领取了租约、要去拉起执行者的步骤：(步骤 id, 租约)。
    pub leases: Vec<(String, String)>,
    pub turn_ends: Vec<TurnEndJob>,
    /// 要写的「停下的说明」（看护标疑似卡住、排队步骤依赖被挡；v0.10.2 需求15 批次02，02 的 17.1）。
    pub stops: Vec<NewStop>,
    /// 出了状况、要请分派者处置的步骤：(步骤 id, 为什么)。方案还没被人确认的任务不进这里
    /// （v0.10.0 公司实测反馈轮第 9 条后半、第 14 条，见 `handle.rs`）。
    pub handles: Vec<(String, HandleTrigger)>,
}

pub(super) fn new_token() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// 新会话的临时键（与界面新会话同一种写法：`pending-<uuid>`）。由引擎在发起
/// 之前定下并登记，接入层原样交给会话入口——新会话的事件可能早于发起返回
/// 就到达，键必须先于事件存在。
pub(super) fn new_pending_key() -> String {
    format!("pending-{}", uuid::Uuid::new_v4())
}

fn step_data(step: &Step) -> Option<serde_json::Value> {
    Some(serde_json::json!({
        "step_id": step.id,
        "status": step.status.as_str(),
        "attention": step.attention.as_str(),
    }))
}

pub(super) fn step_event(step: &Step, kind: &str, text: String, now: i64) -> NewEvent {
    NewEvent::new(
        &step.task_id,
        Some(&step.id),
        kind,
        text,
        step_data(step),
        now,
    )
}

/// 这一步该用的执行者智能体（步骤指定的优先，其次任务的默认执行智能体）。
pub(super) fn executor_agent(step: &Step, task: &Task) -> String {
    step.agent_id
        .clone()
        .filter(|a| !a.trim().is_empty())
        .or_else(|| task.executor_agent_id.clone())
        .unwrap_or_default()
}

/// 这一步是不是「沿用会话的第一轮」（v0.10.3 需求10）：记着来源、而且还没发过任何一轮
/// （档案里只有本次派发的那一笔 step_started；重试 / 重派过的接回原会话照旧说「接着做」）。
/// 返回 (被沿用那一步, 会话号)；不是沿用、或来源不在了（被人调过方案）都是 `None`。
/// 只在附注那里用：不是沿用轮不发额外查询。
async fn inherit_source_of(svc: &CommandCenterService, step: &Step) -> Option<(Step, String)> {
    let source_id = step.session_from.as_deref()?;
    if resumable_session(step).is_none() {
        return None;
    }
    // 只有这一步还没发过任何一轮时才算「第一轮」：step_started 已写入本次派发的那一笔，
    // 所以第一轮恰好是一笔；重试 / 重派过的不止。
    let started = svc
        .db({
            let task_id = step.task_id.clone();
            let step_id = step.id.clone();
            move |s| s.count_step_events(&task_id, &step_id, "step_started")
        })
        .await
        .unwrap_or(1);
    if started != 1 {
        return None;
    }
    let source_id = source_id.to_string();
    let task_id = step.task_id.clone();
    let source = svc
        .db(move |s| {
            Ok(s.list_steps(&task_id)?
                .into_iter()
                .find(|s| s.id == source_id))
        })
        .await
        .ok()
        .flatten()?;
    let session = resumable_session(step)?.to_string();
    Some((source, session))
}

/// 被沿用的会话还有一轮在跑（v0.10.3 需求10，验收 6）：同一会话同一时间只能有一轮，这一步先不派，
/// 等它停下（下轮巡检再领租约）。同会话的判定与落地方式无关：几个步骤共享同一个会话号，其中有一个
/// 还在执行就等。
fn session_held_by_running(current: &[Step], step: &Step) -> bool {
    let Some(session) = resumable_session(step) else {
        return false;
    };
    current.iter().any(|other| {
        other.id != step.id
            && other.status == StepStatus::Running
            && resumable_session(other).is_some_and(|other_session| other_session == session)
    })
}

/// 错误消息说人话：去空白、限长、空则给个兜底。
pub(super) fn plain_error(message: &str) -> String {
    let message = truncate_chars(message.trim(), 300);
    if message.is_empty() {
        "未知原因".to_string()
    } else {
        message
    }
}

/// 到终态 / 受阻 / 打断后的步骤行：清租约（连同归属的实例）、清卡住标记、记结束时刻。
pub(super) fn settled_step(
    step: &Step,
    status: StepStatus,
    attention: Attention,
    now: i64,
) -> Step {
    let mut next = step.clone();
    next.status = status;
    next.attention = attention;
    next.suspected_stuck = false;
    next.stuck_since = None;
    next.lease_token = None;
    next.lease_at = None;
    next.lease_owner = None;
    next.updated_at = now;
    next.finished_at = if matches!(
        status,
        StepStatus::Completed | StepStatus::Failed | StepStatus::Skipped | StepStatus::Cancelled
    ) {
        Some(now)
    } else {
        None
    };
    next
}

/// 步骤产出摘要：优先用分派者的一句话，否则用执行者的话（去掉结束标记）。
fn result_summary(note: &str, executor_text: &str) -> Option<String> {
    let note = note.trim();
    let body = if note.is_empty() {
        prompts::parse_step_marker(executor_text)
            .map(|m| m.body)
            .unwrap_or_else(|| executor_text.trim().to_string())
    } else {
        note.to_string()
    };
    (!body.is_empty()).then(|| truncate_chars(&body, 400))
}

// ── 巡检的纯计算 ────────────────────────────────────────────────────────

/// 算出这一次巡检要做什么。按任务逐个处理：先看运行中的（回合结束 /
/// 看护），再理排队中的依赖，最后在并行上限内发租约。
///
/// `held_tasks`：方案还没被人确认的任务（R1；`Task::plan_confirmed` 为假——停在「方案待确认」的，和
/// 方案没确认过、正在调整方案的）。它们的运行中步骤照常处理（回合结束要复核），但**不推进**：
/// 排队的不变就绪，就绪的不领租约。
/// `instance` / `live_others`（v0.10.2 需求16 的「一个步骤一个执行者」）：发租约时把步骤记到本实例
/// 名下；租约还属于**别的活实例**的步骤不碰——那边自己的进程在管它，这里再派就是第二个执行者。
pub(super) fn plan_tick(
    all: &[Step],
    settings: &CcSettings,
    infos: &HashMap<String, TrackedInfo>,
    open_request_steps: &HashSet<String>,
    held_tasks: &HashSet<String>,
    instance: &str,
    live_others: &HashSet<String>,
    now: i64,
) -> TickPlan {
    let mut plan = TickPlan::default();
    let mut task_ids: Vec<&str> = Vec::new();
    for step in all.iter().filter(|s| !s.status.is_terminal()) {
        if !task_ids.contains(&step.task_id.as_str()) {
            task_ids.push(&step.task_id);
        }
    }
    for task_id in task_ids {
        let mine: Vec<Step> = all
            .iter()
            .filter(|s| s.task_id == task_id && !s.status.is_terminal())
            .cloned()
            .collect();
        schedule_task(
            &mine,
            all,
            settings,
            infos,
            open_request_steps,
            held_tasks.contains(task_id),
            instance,
            live_others,
            now,
            &mut plan,
        );
    }
    plan
}

/// 在最新状态里找步骤；没到终态的看 `current`，其余看快照 `all`。
fn find_step<'a>(current: &'a [Step], all: &'a [Step], id: &str) -> Option<&'a Step> {
    current
        .iter()
        .find(|s| s.id == id)
        .or_else(|| all.iter().find(|s| s.id == id))
}

/// share 组的占用判定（v0.10.2 需求16，02 第 6 条）：这一步要的树（同组同项目）此刻有没有
/// 兄弟步骤占着——占着的判据是「还在执行中」。独立步骤和不同项目 / 不同组的兄弟不挡。
fn tree_held_by_sibling(current: &[Step], step: &Step) -> bool {
    let Some(group) = step.worktree_group.as_deref() else {
        return false;
    };
    let project = normalize_path(&step.project_path);
    current.iter().any(|s| {
        s.id != step.id
            && s.status == StepStatus::Running
            && s.worktree_group.as_deref() == Some(group)
            && normalize_path(&s.project_path) == project
    })
}

/// 记下步骤的最新状态：同一步骤在一次巡检里改了几次，只留最后一条（少写
/// 库，读结果时也只有一个答案）。
fn push_update(plan: &mut TickPlan, step: Step) {
    match plan.updates.iter_mut().find(|s| s.id == step.id) {
        Some(existing) => *existing = step,
        None => plan.updates.push(step),
    }
}

/// 一个任务的一次巡检。`current` 是这个任务未到终态的步骤，每一步的改动
/// 立刻写回 `current`，后面的判断看到的都是最新状态。`held` 为真表示方案还
/// 没被人确认（R1）：只处理运行中的步骤，不推进任何新步骤。`instance` / `live_others`
/// 见 [`plan_tick`]（一个步骤一个执行者）。
fn schedule_task(
    mine: &[Step],
    all: &[Step],
    settings: &CcSettings,
    infos: &HashMap<String, TrackedInfo>,
    open_requests: &HashSet<String>,
    held: bool,
    instance: &str,
    live_others: &HashSet<String>,
    now: i64,
    plan: &mut TickPlan,
) {
    let mut current: Vec<Step> = mine.to_vec();
    let mut running: usize = 0;

    // A. 运行中
    for i in 0..current.len() {
        if current[i].status != StepStatus::Running {
            continue;
        }
        let step = current[i].clone();
        let info = infos.get(&step.id);
        let next = 'pass: {
            if let Some(outcome) = info.and_then(|i| i.outcome.clone()) {
                plan.turn_ends.push(TurnEndJob {
                    step_id: step.id.clone(),
                    lease: step.lease_token.clone(),
                    outcome,
                });
                break 'pass None; // 回合结束了，步骤仍在等复核
            }
            if info.is_some_and(|i| i.retrying) || open_requests.contains(&step.id) {
                break 'pass None; // 等自动重试 / 等答复：停下来是正常的
            }
            let idle_since = info
                .map(|i| i.last_event_at)
                .unwrap_or_else(|| step.last_progress_at.unwrap_or(step.updated_at));
            let in_tool = info.is_some_and(|i| i.in_tool);
            match caretaker::inspect(
                &step,
                idle_since,
                now,
                settings.stuck_threshold_secs,
                in_tool,
            ) {
                CaretakerAction::Flag { idle_secs } => {
                    plan.events.push(step_event(
                        &step,
                        "step_stuck",
                        caretaker::event_text(&step, CaretakerAction::Flag { idle_secs })
                            .unwrap_or_default(),
                        now,
                    ));
                    plan.stops.push(NewStop {
                        task_id: step.task_id.clone(),
                        step_id: step.id.clone(),
                        kind: StopKind::Stuck,
                        text: format!(
                            "{}已经有 {} 分钟没有新进展，被标为疑似卡住",
                            step.label(),
                            idle_secs / 1000 / 60
                        ),
                        suggestion: None,
                        by: StopBy::System,
                        at: now,
                    });
                    let mut next = step.clone();
                    next.suspected_stuck = true;
                    next.stuck_since = Some(now);
                    if next.attention == Attention::None {
                        next.attention = Attention::Stuck;
                    }
                    next.last_progress_at = Some(idle_since);
                    next.updated_at = now;
                    // 看护只管标；标了之后请分派者看一眼怎么办。方案还没被人确认的任务不处置。
                    if !held {
                        plan.handles
                            .push((step.id.clone(), HandleTrigger::Stuck { idle_secs }));
                    }
                    break 'pass Some(next);
                }
                CaretakerAction::Clear => {
                    plan.events.push(step_event(
                        &step,
                        "step_progress_resumed",
                        caretaker::event_text(&step, CaretakerAction::Clear).unwrap_or_default(),
                        now,
                    ));
                    let mut next = step.clone();
                    next.suspected_stuck = false;
                    next.stuck_since = None;
                    if next.attention == Attention::Stuck {
                        next.attention = Attention::None;
                    }
                    next.updated_at = now;
                    break 'pass Some(next);
                }
                CaretakerAction::Leave => {
                    // 追踪里的最近进展时刻比档案里的新了够久，才写一次库。
                    let persisted = step.last_progress_at.unwrap_or(0);
                    if info.is_some()
                        && idle_since.saturating_sub(persisted) >= PROGRESS_PERSIST_INTERVAL_MS
                    {
                        plan.progress.push((step.id.clone(), idle_since));
                    }
                    break 'pass None;
                }
            }
        };
        if let Some(next) = next {
            push_update(plan, next.clone());
            current[i] = next;
        }
        if current[i].status == StepStatus::Running {
            running += 1;
        }
    }

    // 方案还没被人确认（R1）：运行中的照旧，但一步都不往前推。
    if held {
        return;
    }

    // B. 排队中：依赖
    for i in 0..current.len() {
        if current[i].status != StepStatus::Queued {
            continue;
        }
        let step = current[i].clone();
        // (依赖的标题, 它怎么了)
        let mut blocked_by: Option<(String, &'static str)> = None;
        let mut all_done = true;
        for dep in &step.depends_on {
            match find_step(&current, all, dep) {
                // 依赖的步骤已不在方案里：等同永远等不到。
                None => {
                    blocked_by = Some((dep.clone(), "已经不在方案里"));
                    all_done = false;
                }
                Some(d) if d.status == StepStatus::Completed => {}
                Some(d) if d.status.is_dead_end() => {
                    blocked_by = Some((
                        d.title.clone(),
                        match d.status {
                            StepStatus::Failed => "失败了",
                            StepStatus::Skipped => "被跳过了",
                            StepStatus::Cancelled => "被取消了",
                            _ => "被打断了",
                        },
                    ));
                    all_done = false;
                }
                Some(_) => all_done = false,
            }
        }
        let next = if all_done {
            let mut next = step.clone();
            next.status = StepStatus::Ready;
            next.attention = Attention::None;
            next.updated_at = now;
            Some(next)
        } else if let Some(dep) = blocked_by {
            // 只在第一次发现时写时间线（去重靠「是否已标受阻」）。
            if step.attention == Attention::Blocked {
                None
            } else {
                plan.events.push(step_event(
                    &step,
                    "deps_blocked",
                    format!(
                        "{}无法开始：它依赖的「{}」{}。可以跳过本步骤，或重新执行「{}」",
                        step.label(),
                        dep.0,
                        dep.1,
                        dep.0
                    ),
                    now,
                ));
                plan.stops.push(NewStop {
                    task_id: step.task_id.clone(),
                    step_id: step.id.clone(),
                    kind: StopKind::DepsBlocked,
                    text: format!("{}在等「{}」，它{}", step.label(), dep.0, dep.1),
                    suggestion: Some(format!("等「{}」重新执行，或跳过{}", dep.0, step.label())),
                    by: StopBy::System,
                    at: now,
                });
                let mut next = step.clone();
                next.attention = Attention::Blocked;
                next.updated_at = now;
                // 挡住它的那一步不会再被自动处置时（被人跳过 / 取消 / 不在方案里），请分派者看这一步怎么办；
                // 上游失败 / 被打断时处置的是上游本身（提示词里写明下游），这里不另请一次。
                if let Some(trigger) = HandleTrigger::deps_blocked(&dep.0, dep.1) {
                    plan.handles.push((step.id.clone(), trigger));
                }
                Some(next)
            }
        } else if step.attention == Attention::Blocked {
            // 依赖的步骤重新执行了：摘掉「无法开始」。
            plan.events.push(step_event(
                &step,
                "deps_unblocked",
                format!("{}依赖的步骤已重新执行，等它完成后再开始", step.label()),
                now,
            ));
            let mut next = step.clone();
            next.attention = Attention::None;
            next.updated_at = now;
            Some(next)
        } else {
            None
        };
        if let Some(next) = next {
            push_update(plan, next.clone());
            current[i] = next;
        }
    }

    // C. 就绪：在并行上限内发租约，按显示序号排队（先写库再拉起，见 tick）
    let mut ready: Vec<usize> = (0..current.len())
        .filter(|&i| current[i].status == StepStatus::Ready)
        .collect();
    ready.sort_by_key(|&i| (current[i].position, current[i].id.clone()));
    for i in ready {
        if running >= settings.max_parallel_steps as usize {
            break;
        }
        let step = current[i].clone();
        // 派发之前看一眼租约（一个步骤一个执行者）：租约还属于别的活实例的步骤不领——那边自己的
        // 进程在管它，这里再派就是第二个执行者。归属是自己或已经不在了的（实例退出了）照常。
        if step
            .lease_owner
            .as_deref()
            .is_some_and(|owner| live_others.contains(owner))
        {
            continue;
        }
        // share 组的占用闸（v0.10.2 需求16，02 第 6 条「一棵树同一时刻只归一个执行者」）：同组同项目
        // 有兄弟步骤还在执行中（含这一轮巡检里刚领了租约的——`current` 随领随更新），这一步先不派，
        // 等它收场（完成 / 失败 / 跳过 / 取消 / 打断）。判定放在派发之前，不在备树那一步补救。
        if tree_held_by_sibling(&current, &step) {
            continue;
        }
        // 被沿用的会话还有一轮在跑（v0.10.3 需求10，验收 6）：等它停下才开始。
        if session_held_by_running(&current, &step) {
            continue;
        }
        // 指令还没写（克隆出来等写的，v0.10.3 需求10）：等指令写上才派——执行者拿到空指令没处着手。
        if step.instruction.trim().is_empty() {
            continue;
        }
        let lease = new_token();
        let mut next = step.clone();
        next.status = StepStatus::Running;
        next.attempt += 1;
        next.lease_token = Some(lease.clone());
        next.lease_at = Some(now);
        next.lease_owner = Some(instance.to_string());
        next.started_at = step.started_at.or(Some(now));
        next.last_progress_at = Some(now);
        next.suspected_stuck = false;
        next.stuck_since = None;
        next.error = None;
        next.updated_at = now;
        let project = prompts::project_label(&step.project_path, &[]);
        plan.events.push(step_event(
            &next,
            "step_started",
            format!("{}开始执行（项目：{project}）", step.label()),
            now,
        ));
        push_update(plan, next.clone());
        plan.leases.push((step.id.clone(), lease));
        current[i] = next;
        running += 1;
    }
}

impl Step {
    fn with_error(mut self, message: &str) -> Step {
        self.error = Some(message.to_string());
        self
    }
}

// ── 引擎方法 ────────────────────────────────────────────────────────────

impl CommandCenterService {
    /// 带租约写回一个步骤（可选附一条时间线）。返回是否写进去了。
    pub(super) async fn commit_step(
        &self,
        step: &Step,
        lease: Option<&str>,
        event: Option<NewEvent>,
    ) -> Result<(bool, Option<TaskEvent>), String> {
        let lease = lease.map(str::to_string);
        let stored = step.clone();
        self.db(move |s| {
            let applied = s.update_step_with_lease(&stored, lease.as_deref())?;
            let written = match (applied, event) {
                (true, Some(ev)) => s.add_event(&ev)?,
                _ => None,
            };
            Ok((applied, written))
        })
        .await
        .map(|(applied, written)| {
            if let Some(ev) = &written {
                self.emit_event(ev);
            }
            (applied, written)
        })
    }

    /// 写一条时间线并通知界面。任务已经关上（取消 / 删除，D1）就写不进去：
    /// 返回 `None`，也不通知。
    pub(super) async fn push_event(&self, ev: NewEvent) -> Result<Option<TaskEvent>, String> {
        let written = self.db(move |s| s.add_event(&ev)).await?;
        if let Some(written) = &written {
            self.emit_event(written);
        }
        Ok(written)
    }

    /// 某个会话当前是否有回合在进行。
    pub(super) fn turn_active(&self, key: &str) -> bool {
        let rt = self.lock_rt();
        rt.canonical_key(key)
            .and_then(|k| rt.sessions.get(&k))
            .is_some_and(|t| t.turn.active && t.turn.end.is_none())
    }

    /// 把一轮对话发给执行者（新会话第一轮、返工、重试、推进都走这里）。
    ///
    /// 会话键先登记再发起：已有会话登记它的真实会话号；新会话由引擎定下临时键
    /// （[`SendRequest::pending_key`]）并登记——这一轮的事件可能早于「发起」
    /// 返回就到达。
    pub(super) async fn launch_turn(
        &self,
        step: &Step,
        agent_id: &str,
        message: String,
    ) -> Result<(), String> {
        // 重派撞车（02 的 16.2 第 3 点）：这个步骤会话在册的上一轮还活着（重排 / 重试来得太快，它的收场
        // 还没到）就不重发、也不中止它——照现状等它收场；这一次派发跳过，时间线上写明。不然新话一进去，
        // 运行时会中止旧的那一轮，那个收场会被记到新一轮头上（12-18 11:27 那一次就是这么挂了八个半小时）。
        if self.step_turn_alive(&step.id) {
            let now = self.now();
            log::info!(
                "[command-center] {}的新一轮没有发：上一轮还活着，先等它收场",
                step.label()
            );
            let skipped = step_event(
                step,
                "step_dispatch_skipped",
                format!(
                    "{}的新一轮先没有发：上一轮还没停下来。等它收场后再推进或重试",
                    step.label()
                ),
                now,
            );
            let _ = self.push_event(skipped).await;
            return Ok(());
        }
        let known = resumable_session(step).map(str::to_string);
        // 以运行时为准（v0.10.2 需求15 批次12）：引擎这边一条追踪都没有（步骤的记录停过——失败 / 已打断 /
        // 已跳过——追踪就撕了），运行时却说这条会话还有一轮在跑。这时不往同一条会话发新话：发了，运行时
        // 会先把正在跑的那一轮停掉（它做的活白做），停掉的收场又被记成「被系统中止」，又去请主会话，主会话
        // 每让它接着做一次就杀一次（2026-12-21 公司机）。追踪重新挂上，接着等它自己的收场；这一次的
        // 指令不送（时间线写明）。有追踪、只是还没出声的那种不问——那是刚发出去还没起的一轮，照旧。
        if self.tracked_key_for_step(&step.id).is_none() {
            if let Some(key) = known.as_deref() {
                if matches!(
                    self.launcher.turn_running(key.to_string()).await,
                    Ok(Some(true))
                ) {
                    let now = self.now();
                    log::info!(
                        "[command-center] {}的新一轮没有发：执行者的会话里还有一轮在跑，接着等它收场",
                        step.label()
                    );
                    let skipped = step_event(
                        step,
                        "step_dispatch_skipped",
                        format!(
                            "{}的新一轮先没有发：执行者的会话里其实还有一轮在跑。接着等它收场",
                            step.label()
                        ),
                        now,
                    );
                    let _ = self.push_event(skipped).await;
                    self.track(key, &step.task_id, Some(&step.id), Role::Executor, true);
                    return Ok(());
                }
            }
        }
        // 新会话的键：换执行者重做的那一步沿用交接时预先分配的那个（v0.10.1 需求6，`handoff.rs`）——
        // 发送入口认的是它，才会在这一轮的指令后面附上前一位执行者的记录；其余照旧现生成。
        let fresh = match known {
            Some(_) => None,
            None => Some(
                self.handoff_pending_key(&step.id)
                    .await
                    .unwrap_or_else(new_pending_key),
            ),
        };
        if let Some(key) = &known {
            self.track(key, &step.task_id, Some(&step.id), Role::Executor, true);
        }
        if let Some(key) = &fresh {
            self.track(key, &step.task_id, Some(&step.id), Role::Executor, false);
        }
        // 模型（v0.10.2 需求15 第 8 条）：步骤自己记的优先；没记的照旧——换了执行者的不带任务
        // 定格的模型，用它自己的（v0.10.1 需求4 S8、决策清单 E28）；没换的带任务定格的
        // （v0.10.0 公司实测反馈轮第 3 / 4 条）；旧任务没定格 → 不带，照旧跟随全局激活模型。
        let step_for_model = step.clone();
        let frozen = self
            .db({
                let task_id = step.task_id.clone();
                move |s| {
                    s.get_task(&task_id)
                        .map(|task| super::executor_mode::launch_model(&step_for_model, &task))
                }
            })
            .await
            .ok()
            .flatten();
        // 时序锚点：引擎给执行者发起的每一轮都在应用日志里留一行——真机排障时
        // 「这一轮是谁发的、发到哪条会话、接着谁」全靠它对时间线（12-19 OT-7 排查时这里
        // 没有日志，只能靠消息长度猜发送方）。
        log::info!(
            "[command-center] 给{}发起一轮（{}，{} 字）",
            step.label(),
            if known.is_some() {
                format!("接着会话 {}", known.as_deref().unwrap_or_default())
            } else {
                format!("新会话 {}", fresh.as_deref().unwrap_or_default())
            },
            message.chars().count()
        );
        let result = self
            .launcher
            .send(SendRequest {
                agent_id: agent_id.to_string(),
                project_path: step.project_path.clone(),
                session_id: known.clone(),
                pending_key: fresh.clone(),
                message,
                provider: frozen.as_ref().map(|m| m.provider.clone()),
                model: frozen.as_ref().map(|m| m.model.clone()),
                keep_session_model: true,
                // 这一步的工作树（v0.10.2 需求16）：接入层把会话进程放进树里跑；树目录不在了
                // 发送入口自己回落主目录（和会话那一栏同一条规矩）。
                worktree_path: step.worktree_path.clone(),
            })
            .await;
        match result {
            Ok(sent) => {
                let pre_assigned = known.as_deref() == Some(sent.session_key.as_str())
                    || fresh.as_deref() == Some(sent.session_key.as_str());
                if !pre_assigned {
                    // 运行时没有用预分配的键、另起了一个新会话：改追踪新键。
                    self.move_step_tracker(&step.id, &step.task_id, &sent.session_key);
                }
                Ok(())
            }
            Err(e) => {
                self.untrack_step(&step.id);
                Err(e)
            }
        }
    }

    /// 领到租约的步骤：把步骤指令发给执行者。`retry` 为真时附一句说明。
    pub(super) async fn run_step(
        self: Arc<Self>,
        step_id: String,
        lease: Option<String>,
        retry: bool,
    ) {
        let wanted = step_id.clone();
        let Ok((step, task)) = self.db(move |s| s.get_step_with_task(&wanted)).await else {
            return;
        };
        if step.status != StepStatus::Running || step.lease_token != lease {
            return; // 人已经动了这个步骤
        }
        // 第一次派发前准备好这一步的工作树（v0.10.2 需求16，02 第 2.2 节）：已备好的原样返回——
        // 重派、恢复、重试复用同一棵。备不成（git 出错）按「这一轮没发出去」处理，不在主目录里凑合跑。
        let step = match super::step_worktree::ensure_step_tree(self.as_ref(), &step, &task).await {
            Ok(step) => step,
            Err(e) => {
                self.on_launch_failure(&step, e).await;
                return;
            }
        };
        // 已有会话的步骤被重新发起（人点了重试 / 改方案后重新执行）：接回原来的会话，并说清是接着做。
        // 沿用会话的第一轮（v0.10.3 需求10）另有一句：这个会话之前做的是第 N 步，现在是新的一步——
        // 只有这一步还没发过任何一轮时才附（重试 / 重派过的接回原会话照旧说「接着做」）。
        let inherit_source = if retry {
            None
        } else {
            inherit_source_of(self.as_ref(), &step).await
        };
        let plain_note = if retry {
            retry_note()
        } else if let Some((source, _)) = &inherit_source {
            super::prompts::inherit_note_seg(source.position, &source.title, &step.title)
        } else if resumable_session(&step).is_some() {
            resume_note()
        } else {
            String::new()
        };
        // 树里有上一次留下的没提交的改动（重派 / 恢复 / 重试都可能撞上）：附注里写明，先看一眼再动手。
        let dirty_tree = match (task.worktree_mode, step.worktree_path.as_deref()) {
            (true, Some(path)) => crate::git_worktree::is_dirty(std::path::Path::new(path))
                .await
                .unwrap_or(false),
            _ => false,
        };
        let plain_note = if dirty_tree {
            super::prompts::append_dirty_tree(&plain_note)
        } else {
            plain_note
        };
        let agent_id = executor_agent(&step, &task);
        let report = self.step_report(&agent_id);
        // 换执行者重做的那一轮（v0.10.1 需求6）：附注换成「用户不满意的地方」（见 `handoff.rs`）。
        let note = match self.redo_note(&step, &agent_id).await {
            Some(text) => text,
            None => plain_note,
        };
        // 分支决策（日志规矩）：沿用会话的第一轮在应用日志里写明沿的是谁——真机排障时「这一轮
        // 为什么开头不是新会话」从这里对时间线。
        if let Some((source, session)) = &inherit_source {
            log::info!(
                "[command-center] {}沿用第 {} 步「{}」的会话 {}（第一轮接着做）",
                step.label(),
                source.position,
                source.title,
                session
            );
        }
        let prompt = match self.executor_prompt_of(&step, &task, &note, report).await {
            Ok(prompt) => prompt,
            Err(e) => {
                // 读不到前面的批次就不带「前情」照常执行（指令本身是全的），只记一笔。
                self.note_error(format!("读取步骤「{}」前面的批次失败：{e}", step.title));
                prompts::executor_step_prompt(&step, &task, &note, &[], report)
            }
        };
        if let Err(e) = self.launch_turn(&step, &agent_id, prompt).await {
            self.on_launch_failure(&step, e).await;
        } else {
            // 往来记录（v0.10.3 需求2 前半）：派活是一次「主智能体 → 执行者」的消息往来，落一条
            // 内容照实（指令原文）——主会话的往来卡片读它画「给 X 发送了一条消息（第 N 步）」。
            self.log_interaction(super::interactions::NewInteraction::without_result(
                &step.task_id,
                Some(&step.id),
                Some(i64::from(step.position)),
                super::interactions::InteractionDirection::ToExecutor,
                super::interactions::InteractionKind::Message,
                "dispatch",
                Some(&super::step_agent::agent_name_with(
                    &*self.agent_label_probe(),
                    &agent_id,
                )),
                &format!("派活（第 {} 步）", step.position),
                &truncate_chars(step.instruction.trim(), 4000),
            ))
            .await;
        }
    }

    /// 这一步该发给执行者的指令。第 2 批起的步骤带「前情」（前面批次每一步的标题、
    /// 状态与产出摘要，任务批次）；第 1 批与以前完全一样，不多读一次档案库。
    /// `report` 是收尾方式（`prompts::StepReport`，由 [`Self::step_report`] 按执行者定）。
    async fn executor_prompt_of(
        &self,
        step: &Step,
        task: &Task,
        note: &str,
        report: prompts::StepReport,
    ) -> Result<String, String> {
        if step.batch_no <= 1 {
            return Ok(prompts::executor_step_prompt(step, task, note, &[], report));
        }
        let prior = super::batch::PriorBatches::load(self, &step.task_id).await?;
        Ok(prompts::executor_step_prompt(
            step,
            task,
            note,
            &prior.records(step.batch_no),
            report,
        ))
    }

    /// 这一轮没发出去（没有任何产出）→ 按自动重试规则处理。
    pub(super) async fn on_launch_failure(self: &Arc<Self>, step: &Step, err: String) {
        let err = plain_error(&err);
        if step.attempt < MAX_ATTEMPTS {
            self.schedule_auto_retry(step, err).await;
        } else {
            self.fail_step_not_started(
                step,
                format!("连续 {} 次都没有跑起来：{}", step.attempt, err),
            )
            .await;
        }
    }

    /// 没有任何产出就结束的一轮：排定一次自动重试（10 秒 / 30 秒后）。
    pub(super) async fn schedule_auto_retry(self: &Arc<Self>, step: &Step, err: String) {
        let retry_no = step.attempt; // 已发起几次 = 这次是第几次重试（1 或 2）
        let Some(delay_ms) = RETRY_DELAYS_MS
            .get(retry_no.saturating_sub(1) as usize)
            .copied()
        else {
            self.fail_step_not_started(
                step,
                format!("连续 {} 次都没有跑起来：{}", step.attempt, err),
            )
            .await;
            return;
        };
        let now = self.now();
        let mut next = step.clone();
        next.attempt += 1;
        next.error = Some(err.clone());
        next.last_progress_at = Some(now);
        next.suspected_stuck = false;
        next.stuck_since = None;
        next.updated_at = now;
        let event = step_event(
            &next,
            "step_retry",
            format!(
                "{}这次没有跑起来（{}），{} 秒后自动重试（第 {retry_no}/2 次）",
                step.label(),
                err,
                delay_ms / 1000
            ),
            now,
        );
        let lease = step.lease_token.clone();
        let applied = matches!(
            self.commit_step(&next, lease.as_deref(), Some(event)).await,
            Ok((true, _))
        );
        if !applied {
            return;
        }
        self.set_retrying(&step.id, true);
        let delay = Duration::from_millis(delay_ms);
        self.spawn_retry(step.id.clone(), lease, delay);
    }

    /// 排定自动重试的后台任务。单独拆成一个同步函数：异步调用链内部不能再要求
    /// 「重试任务自己可跨线程」（重试失败会再次排定重试，那样会成环、永远证不出
    /// `Send`），从链外发起就没有这个问题。
    fn spawn_retry(self: &Arc<Self>, step_id: String, lease: Option<String>, delay: Duration) {
        self.spawn_job(Arc::clone(self).auto_retry(step_id, lease, delay));
    }

    /// 睡够之后重发。人已经重试 / 打断 / 跳过的话（重试标记被清掉）就放弃。
    async fn auto_retry(self: Arc<Self>, step_id: String, lease: Option<String>, delay: Duration) {
        Arc::clone(&self.timer).sleep(delay).await;
        let still_scheduled = {
            let mut rt = self.lock_rt();
            rt.retrying.remove(&step_id)
        };
        if !still_scheduled {
            return;
        }
        self.run_step(step_id, lease, true).await;
    }

    /// 标记失败（转人工：重试 / 跳过 / 推进），并请分派者看一眼能不能替人处置
    /// （v0.10.0 公司实测反馈轮第 14 条）。`executor_text` 是执行者这一轮最后说的话。
    pub(super) async fn fail_step_handled(
        self: &Arc<Self>,
        step: &Step,
        reason: String,
        executor_text: &str,
        stop_kind: StopKind,
    ) {
        self.fail_step(step, reason.clone()).await;
        // 「停下的说明」照这回来的原因记（返工超限是分派者判的 / 执行中出错是运行时的事）。
        let by = match stop_kind {
            StopKind::ReviewReworkExhausted => StopBy::Lead,
            _ => StopBy::System,
        };
        self.write_stop(
            step,
            stop_kind,
            format!("{}失败了：{}。可重试、跳过或推进", step.label(), reason),
            None,
            by,
        )
        .await;
        let executor_text = truncate_chars(executor_text.trim(), 6000);
        self.spawn_handle(
            &step.id,
            HandleTrigger::Failed {
                reason: truncate_chars(&reason, 800),
                executor_text,
            },
        );
    }

    /// 连续没跑起来的收场（v0.10.2 需求15 批次02，02 的 16.1）：照旧标失败；全托管、智能审核的
    /// 先问一次主会话（新触发 [`HandleTrigger::NotStarted`]`），人工审核照旧直接留给人。
    async fn fail_step_not_started(self: &Arc<Self>, step: &Step, reason: String) {
        self.fail_step(step, reason.clone()).await;
        self.write_stop(
            step,
            StopKind::NotStarted,
            format!("{}{}", step.label(), reason),
            Some("重试".to_string()),
            StopBy::System,
        )
        .await;
        let wanted = step.id.clone();
        let Ok((_again, task)) = self.db(move |s| s.get_step_with_task(&wanted)).await else {
            return;
        };
        if task.tier != Tier::ManualReview {
            self.spawn_handle(
                &step.id,
                HandleTrigger::NotStarted {
                    reason: truncate_chars(&reason, 800),
                },
            );
        }
    }

    /// 标记失败（转人工：重试 / 跳过 / 推进）。连续没跑起来那种走这里：是运行时 / 传输的问题，
    /// 请分派者处置也处置不了，直接留给人。
    pub(super) async fn fail_step(&self, step: &Step, reason: String) {
        let now = self.now();
        let event = step_event(
            step,
            "step_failed",
            format!("{}已标记为失败：{reason}。可重试、跳过或推进", step.label()),
            now,
        );
        let next = settled_step(step, StepStatus::Failed, Attention::Failed, now)
            .with_error(&truncate_chars(&reason, 500));
        self.settle(next, step.lease_token.as_deref(), event).await;
    }

    /// 把步骤推到终态 / 受阻 / 打断，写时间线，并停止追踪它的会话。写不进去
    /// （租约已换人）就什么都不做。
    pub(super) async fn settle(&self, next: Step, lease: Option<&str>, event: NewEvent) {
        let step_id = next.id.clone();
        match self.commit_step(&next, lease, Some(event)).await {
            Ok((true, _)) => {
                self.untrack_step(&step_id);
                self.set_retrying(&step_id, false);
            }
            Ok((false, _)) => {}
            Err(e) => self.note_error(format!("写回步骤失败：{e}")),
        }
    }

    fn note_error(&self, message: String) {
        self.record_error(message);
    }

    /// 回合结束了：复核、恢复或收尾。
    pub(super) async fn handle_turn_end(
        self: Arc<Self>,
        step_id: String,
        lease: Option<String>,
        outcome: TurnOutcome,
    ) {
        let wanted = step_id.clone();
        let Ok((step, task)) = self.db(move |s| s.get_step_with_task(&wanted)).await else {
            return;
        };
        if step.status != StepStatus::Running || step.lease_token != lease {
            return; // 人在回合结束后、处理前动了这个步骤
        }
        // 回合结束要认「是哪一轮结束的」（B2-R5）：这份收场带的轮号对不上步骤此刻在跑的那一轮，
        // 就是同一步在它之后又发过新一轮（推进 / 分派者又让接着做）。旧一轮的收场直接丢弃——
        // 不碰步骤状态、不写「被系统中止」、不请主会话；新一轮照常等它自己的收场。
        if self
            .step_turn_seq(&step.id)
            .is_some_and(|now| now != outcome.turn_seq)
        {
            log::info!(
                "[command-center] {}的一轮收场晚到了（轮 {}）：这一步已经又发过新一轮，这份收场不再处理",
                step.label(),
                outcome.turn_seq
            );
            return;
        }
        // 以运行时为准（v0.10.2 需求15 批次12）：出错收场、带「重发」标记的中止收场到达时，执行者的
        // 会话里还有一轮在跑——这份收场不作数。出错那种多半是模型接口可重试的错、引擎正在退避重试
        //（运行时已经不再把重试中的出错当收场，这里是第二道）；「重发」那种是运行时停旧一轮重发时、
        // 旧一轮的收场落在了新一轮头上。都不碰步骤状态、不写时间线、不请主会话：追踪重新挂上，等
        // 这一轮真正的收场。引擎自己要求的中止（人打断 / 跳过 / 取消）和人停的不在此列。
        let premature = outcome.end == TurnEnd::Error
            || outcome
                .external_abort
                .as_ref()
                .is_some_and(|abort| abort.resent);
        if premature
            && !outcome.abort_requested
            && self.session_turn_running(&step).await == Some(true)
        {
            log::info!(
                "[command-center] {}的一条{:?}收场没有当成结束：运行时说执行者的会话里还有一轮在跑，接着等它真正的收场",
                step.label(),
                outcome.end
            );
            self.rearm_turn(&step.id, outcome.end, self.now());
            return;
        }
        // 分派者「打断并继续」：这一轮是按它的判断打断的（租约对得上），接着把它的话发出去。
        // 别的收场（自己跑完 / 出错 / 人打断的）顺手把没发出去的那句清掉。
        let continuation = self
            .take_continuation(&step.id)
            .filter(|c| outcome.end == TurnEnd::Aborted && c.lease == lease);
        if let Some(continuation) = continuation {
            self.continue_after_interrupt(&step, &task, &continuation)
                .await;
            return;
        }
        match outcome.end {
            TurnEnd::Complete | TurnEnd::MaxTokens => {
                // 往来记录（v0.10.3 需求2 前半）：结果上报是执行者的一次「执行者 → 主智能体」消息往来，
                // 落一条内容照实（上报原文；工具上报的补同一句，与复核材料同源）。复核的结论另落一条。
                // 同时写一笔 `executor_reported`（不进看板动态，前端作会话重读的触发）：上报那一刻卡片
                // 就能出现在主会话里，不用等复核完。
                let mut report = truncate_chars(outcome.text.trim(), 6000);
                if let Some(step_report) = &outcome.step_result {
                    // 结果工具上报的内容不在回复文字里：卡片的照实记录补同一句（行文比复核材料
                    // 那句短，指明来源即可）。
                    report.push_str(&format!(
                        "\n\n（结果工具上报：{}）",
                        prompts::step_report_line(step_report)
                    ));
                }
                let agent_name = super::step_agent::agent_name_with(
                    &*self.agent_label_probe(),
                    &executor_agent(&step, &task),
                );
                self.log_interaction(super::interactions::NewInteraction::without_result(
                    &step.task_id,
                    Some(&step.id),
                    Some(i64::from(step.position)),
                    super::interactions::InteractionDirection::FromExecutor,
                    super::interactions::InteractionKind::Message,
                    "report",
                    Some(&agent_name),
                    &format!("结果上报（第 {} 步）", step.position),
                    &report,
                ))
                .await;
                let _ = self
                    .push_event(NewEvent::new(
                        &step.task_id,
                        Some(&step.id),
                        "executor_reported",
                        format!("{agent_name}上报了{}的结果", step.label()),
                        None,
                        self.now(),
                    ))
                    .await;
                self.review_step(&step, &task, &outcome).await
            }
            TurnEnd::Error | TurnEnd::Handled if outcome.abort_requested => {
                // 引擎自己要求的中止（人打断 / 跳过 / 取消 / 新方案不再保留），收场却以出错
                // 到达——运行时把被中止的一轮报成出错，打断与出错撞在同一个收场里
                //（v0.10.3 需求3 第 4 件-⑦，12-20 夜「打断之后被标成失败：未知原因」的根）。
                // 这一轮是「被打断了」，不是「执行中途出错」：状态归停住，不自动重试（重试
                // 等于把人刚停掉的东西又拉起来），不请主会话；时间线由发起方写，这里只落状态。
                let now = self.now();
                log::info!(
                    "[command-center] {}被要求中止的那一轮以出错收场：按停住收口，不当失败（需求3 第 4 件-⑦）",
                    step.label()
                );
                let next = settled_step(&step, StepStatus::Interrupted, Attention::None, now);
                if let Ok((true, _)) = self.commit_step(&next, lease.as_deref(), None).await {
                    self.untrack_step(&step.id);
                }
            }
            TurnEnd::Error | TurnEnd::Handled
                if outcome
                    .external_abort
                    .as_ref()
                    .is_some_and(|abort| abort.by == super::launcher::AbortSource::User) =>
            {
                // 人停的（步骤会话页点了停止）以出错收场到达：同样是停住，不标失败、不重试。
                let now = self.now();
                let event = step_event(
                    &step,
                    "step_interrupted",
                    format!(
                        "{}被打断了（你在会话里点了停止），已有产出保留，可推进或重试",
                        step.label()
                    ),
                    now,
                );
                let next = settled_step(&step, StepStatus::Interrupted, Attention::None, now);
                if let Ok((true, _)) = self.commit_step(&next, lease.as_deref(), Some(event)).await
                {
                    self.untrack_step(&step.id);
                    self.write_stop(
                        &step,
                        StopKind::UserStop,
                        format!(
                            "{}停下来了：你在这一步的会话里点了停止。已经做到的部分都还在",
                            step.label()
                        ),
                        Some("要继续，点「推进」或「重试」".to_string()),
                        StopBy::User,
                    )
                    .await;
                }
            }
            TurnEnd::Error => self.recover_from_error(&step, &outcome, false).await,
            TurnEnd::Handled => self.recover_from_error(&step, &outcome, true).await,
            TurnEnd::Aborted => {
                let now = self.now();
                // 引擎自己要的中止（人打断 / 跳过 / 取消，或新方案不再保留这一步）
                // 由发起方写时间线，这里不重复。
                if outcome.abort_requested {
                    let next = settled_step(&step, StepStatus::Interrupted, Attention::None, now);
                    if let Ok((true, _)) = self.commit_step(&next, lease.as_deref(), None).await {
                        self.untrack_step(&step.id);
                    }
                    return;
                }
                // 引擎没有要求、回合却以中止收场：分清是谁停的（02 的 16.2 第 3 点）。没打到标记的
                // （标记丢了、或又冒出一条新的来路）按系统停的对待——按人停的对待会让它悄悄挂着没人管。
                let abort = outcome
                    .external_abort
                    .unwrap_or(super::launcher::ExternalAbort {
                        by: super::launcher::AbortSource::System,
                        reason: "原因没有报上来".to_string(),
                        resent: false,
                    });
                match abort.by {
                    super::launcher::AbortSource::User => {
                        // 人停的：写明是人在会话里点了停止，停给人，不请主会话。
                        let event = step_event(
                            &step,
                            "step_interrupted",
                            format!(
                                "{}被打断了（你在会话里点了停止），已有产出保留，可推进或重试",
                                step.label()
                            ),
                            now,
                        );
                        let next =
                            settled_step(&step, StepStatus::Interrupted, Attention::None, now);
                        if let Ok((true, _)) =
                            self.commit_step(&next, lease.as_deref(), Some(event)).await
                        {
                            self.untrack_step(&step.id);
                            self.write_stop(
                                &step,
                                StopKind::UserStop,
                                format!(
                                    "{}停下来了：你在这一步的会话里点了停止。已经做到的部分都还在",
                                    step.label()
                                ),
                                Some("要继续，点「推进」或「重试」".to_string()),
                                StopBy::User,
                            )
                            .await;
                        }
                    }
                    super::launcher::AbortSource::System => {
                        // 系统停的（运行时自愈 / 重派撞车）：全托管、智能审核请主会话处置（02 的 16.1）；
                        // 人工审核停给人（带注意标记，任务进「需要你处理」）。应用重启打断的不走这里——
                        // 启动后只标红点，不请主会话。
                        let event = step_event(
                            &step,
                            "step_interrupted",
                            format!(
                                "{}被系统中止：{}，已有产出保留，可推进或重试",
                                step.label(),
                                abort.reason
                            ),
                            now,
                        );
                        let next =
                            settled_step(&step, StepStatus::Interrupted, Attention::Blocked, now);
                        let step_id = step.id.clone();
                        let asked = task.tier != Tier::ManualReview;
                        if let Ok((true, _)) =
                            self.commit_step(&next, lease.as_deref(), Some(event)).await
                        {
                            self.untrack_step(&step.id);
                            self.write_stop(
                                &step,
                                StopKind::SystemAbort,
                                format!(
                                    "{}被系统中止：{}（不是你操作的）。已经做到的部分都还在",
                                    step.label(),
                                    abort.reason
                                ),
                                Some("让它接着做".to_string()),
                                StopBy::System,
                            )
                            .await;
                            if asked {
                                self.spawn_handle(
                                    &step_id,
                                    HandleTrigger::Interrupted {
                                        reason: truncate_chars(&abort.reason, 800),
                                    },
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    /// 分派者「打断并继续」的前半（v0.10.0 公司实测反馈「识别到卡住没有自动推进」）：按分派者的
    /// 判断中止卡住的那一轮，记下打断之后要接着说的话；那一轮收场时（[`Self::handle_turn_end`]）
    /// 由后半接着发。回合已经不在跑（刚好自己结束了 / 从没起来）就不打断，直接发。
    ///
    /// 这是引擎唯一会中止执行者回合的地方，且只在分派者明确选了「打断并继续」之后（全托管、
    /// 智能审核档）——看护照旧只标不处置，引擎自己不判断卡不卡。
    pub(super) async fn interrupt_and_continue(
        self: &Arc<Self>,
        step: &Step,
        task: &Task,
        instruction: &str,
        idle_secs: u64,
    ) {
        let now = self.now();
        let continuation = Continuation {
            lease: step.lease_token.clone(),
            instruction: instruction.to_string(),
            idle_secs,
            abort_at: now,
        };
        let live = self
            .tracked_key_for_step(&step.id)
            .filter(|key| self.turn_active(key));
        let Some(key) = live else {
            self.continue_after_interrupt(step, task, &continuation)
                .await;
            return;
        };
        self.set_continuation(&step.id, continuation);
        if self.turn_has_started(&key) == Some(false) {
            // 这一轮还没产出任何事件（指令发出去后一直没起来）：没有正在跑的东西可停，直接按已收场
            // 处理。不像人的打断那样等「一有动静再送」——卡在这一步上的回合多半永远不会有动静，
            // 而引擎要接着发下一轮；新的一轮到了运行时，还挂着没起来的旧请求由运行时按既有规矩作废
            // （提示词到达时上一轮还挂着 → 中止旧的那轮、等它收场再发）。
            self.force_turn_end(&key);
            return;
        }
        self.mark_abort_requested(&key);
        if self.launcher.abort(key.clone()).await.is_err() {
            // 通知不到执行者：这一轮不会自己收场，按已收场处理，接着的话照发。
            self.force_turn_end(&key);
        }
    }

    /// 「打断并继续」的后半：卡住的那一轮已经停下，把分派者的话作为新一轮发到同一会话。
    /// 步骤照旧是运行中（不经过「已打断」），卡住标记清掉、重新计时。
    pub(super) async fn continue_after_interrupt(
        self: &Arc<Self>,
        step: &Step,
        task: &Task,
        continuation: &Continuation,
    ) {
        let now = self.now();
        let lease = step.lease_token.as_deref();
        let instruction = truncate_chars(continuation.instruction.trim(), 2000);
        let mut next = step.clone();
        next.suspected_stuck = false;
        next.stuck_since = None;
        if next.attention == Attention::Stuck {
            next.attention = Attention::None;
        }
        next.last_progress_at = Some(now);
        next.updated_at = now;
        let event = step_event(
            &next,
            "step_advanced",
            format!(
                "分派者推进了{}：{}",
                next.label(),
                truncate_chars(&instruction, 300)
            ),
            now,
        );
        if !matches!(
            self.commit_step(&next, lease, Some(event)).await,
            Ok((true, _))
        ) {
            return;
        }
        let agent_id = executor_agent(&next, task);
        // 往来记录（v0.10.3 需求2 前半）：打断后换做法是发给执行者的话（发给执行者的话，消息类往来）。
        self.log_interaction(super::interactions::NewInteraction::without_result(
            &next.task_id,
            Some(&next.id),
            Some(i64::from(next.position)),
            super::interactions::InteractionDirection::ToExecutor,
            super::interactions::InteractionKind::Message,
            "interrupt",
            Some(&super::step_agent::agent_name_with(
                &*self.agent_label_probe(),
                &agent_id,
            )),
            &format!("打断后换做法（第 {} 步）", next.position),
            &truncate_chars(continuation.instruction.trim(), 4000),
        ))
        .await;
        let prompt = prompts::executor_turn_prompt(
            prompts::TurnKind::Resume,
            &next,
            "",
            "",
            continuation.idle_secs,
            &instruction,
            self.step_report(&agent_id),
        );
        if let Err(e) = self.launch_turn(&next, &agent_id, prompt).await {
            self.on_launch_failure(&next, e).await;
        }
    }

    /// 复核：**要不要复核由分派者自己决定**（v0.10.0 一页纸批注第 4 条，用户：「改成分派者智能体
    /// 自行决定是否需要复核，给他足够的自由度，不用过多约束，不要强制让其复核或不复核」）。
    /// 它可以给结论（完成 / 返工 / 受阻），也可以选择不复核、直接采信执行者自己给的结果
    /// （[`Self::settle_by_executor_marker`]：工具上报或明文标记都认）。选了不复核但两处都没有时
    /// 没法采信，追问一次要结论；格式不对也追问一次。分派者给不出可识别的答复（出错、追问后仍不对）时，
    /// 同样退回执行者给的结果。
    async fn review_step(self: &Arc<Self>, step: &Step, task: &Task, outcome: &TurnOutcome) {
        // 执行者经工具上报的结果不在回复文字里（它在工具的参数里）：补给分派者——明文标记那一轮，
        // 分派者读到的回复末尾本来就带着这一句。只补它自己报的，复核的结论仍由分派者自己定。
        let mut output = truncate_chars(outcome.text.trim(), 6000);
        if let Some(report) = &outcome.step_result {
            output.push_str("\n\n（执行者经结果工具上报的结果：");
            output.push_str(&prompts::step_report_line(report));
            output.push('）');
        }
        let mut verdict = Err("分派者没有给出复核结论".to_string());
        let mut corrective: Option<String> = None;
        // 整段拿着发言权：问 → 写这一步的结论。排在后面的话（用户说话 / 处置）要等结论
        // 写完才发得出去，看到的才是这一步定了之后的状态。
        let permit = self.dispatcher_permit(&task.id).await;
        let mut declined = false;
        // 【自你上次看过以后】一轮只取一次（02 的 14.1）：追问的那几张考卷不带新截点。
        let since_seen = self.since_seen_of(&task.id).await;
        // 最多三轮：答复不对 → 追问 → 再不对就按复核不了处理。「不复核」却没法采信只追问一次。
        for _ in 0..3u32 {
            let mut prompt = prompts::review_prompt(step, task, &output, &since_seen);
            if let Some(note) = &corrective {
                prompt.push_str(&format!("\n\n（{note}）"));
            }
            let retrying_format = corrective.is_some();
            match self
                .ask_dispatcher_holding(
                    &permit,
                    &task.id,
                    DispatcherTurn::REVIEW,
                    Some(&step.id),
                    move |_, _| AskTurn {
                        prompt,
                        recorded_prompt: None,
                    },
                )
                .await
            {
                Ok(text) => match prompts::parse_verdict_detailed(&text) {
                    Ok(Verdict {
                        kind: VerdictKind::Skip,
                        ..
                    }) if declined => {
                        // 追问之后还是「不复核」：执行者没留标记，没法收场，交给人。
                        verdict = Err("分派者选择不复核，但执行者没有说明是否完成".to_string());
                        break;
                    }
                    Ok(Verdict {
                        kind: VerdictKind::Skip,
                        ..
                    }) => {
                        declined = true;
                        // 不复核：按执行者自己给的结果收场（工具上报或明文标记）。顺带的放行照常做。
                        let note = "（分派者没有复核这一步，按执行者自己的说明判定）";
                        if let Some(v) = prompts::parse_verdict(&text) {
                            self.release_paused_steps(task, step, &v).await;
                        }
                        if self
                            .settle_by_executor_marker(step, outcome, note, true)
                            .await
                        {
                            return;
                        }
                        verdict = Err("分派者选择不复核，但执行者没有说明是否完成".to_string());
                        corrective = Some(
                            "你选择了不复核，但执行者既没有用结果工具上报、回复里也没有 STEP_RESULT 结束标记，没法直接采信；请复核后从 done、rework、blocked 里选一个。"
                                .to_string(),
                        );
                    }
                    Ok(v) => {
                        // 结论里顺带的「放出来」（需求3 第 3 件，乙方向）先做，再落结论本身。
                        self.release_paused_steps(task, step, &v).await;
                        verdict = Ok(v);
                        break;
                    }
                    Err(reason) => {
                        // 2026-12-26 批次07：原因带字段（「note: invalid type: integer `123`, expected a string」）——
                        // 以前只说「不是要求的 JSON 对象」，分派者不知道错在 release、第二遍把它整个去掉，暂缓的
                        // 步骤就没放出来。这条失败路以前没有任何记录（时间线只在两次都认不出时才有），
                        // 打一行带任务号的日志：失败路比成功路更要留痕，排障时从应用日志能对上任务号、步骤和原因。
                        verdict = Err("分派者的复核结论无法识别".to_string());
                        log::warn!(
                            "[command-center] 任务 {} 复核{}：分派者的结论解析不了（{reason}），{}",
                            task.id,
                            step.label(),
                            if retrying_format {
                                "已经追问过一次，改按执行者自己的结论处理"
                            } else {
                                "带着字段原因追问一次"
                            }
                        );
                        if retrying_format {
                            break; // 格式不对已经追问过一次：不再问第三次。
                        }
                        corrective = Some(format!(
                            "上一次回复不是要求的 JSON 对象（{reason}），请只输出一个 JSON 对象。"
                        ));
                    }
                },
                Err(e) => {
                    verdict = Err(e);
                    break;
                }
            }
        }
        match verdict {
            Ok(v) => self.apply_verdict(step, task, outcome, v).await,
            Err(e) => {
                let _ = self
                    .push_event(step_event(
                        step,
                        "review_fallback",
                        format!("分派者复核没有完成（{e}），改按执行者自己的结论处理"),
                        self.now(),
                    ))
                    .await;
                self.apply_executor_marker(step, outcome).await;
            }
        }
    }

    /// 复核结论里顺带的「放出来」（v0.10.3 需求3 第 3 件，乙方向）：复核轮终于有一个不改
    /// 方案的小动作口——主智能体说「我来放行」从此有兑现的路。暂缓中的步骤放回排队中
    /// （轮到它照常派）；放不成的（没有这步 / 不是暂缓 / 放失败）照实记时间线，不影响
    /// 结论本身。往来照既有的时间线记，不另起一套。
    async fn release_paused_steps(
        self: &Arc<Self>,
        task: &Task,
        step: &Step,
        verdict: &super::reply_parse::Verdict,
    ) {
        if verdict.release.is_empty() {
            return;
        }
        let task_id = task.id.clone();
        let steps = self
            .db(move |s| s.list_steps(&task_id))
            .await
            .unwrap_or_default();
        for wanted in &verdict.release {
            let Some(target) = super::lead_actions::find_step(&steps, wanted) else {
                let _ = self
                    .push_event(NewEvent::new(
                        &task.id,
                        None,
                        "release_refused",
                        format!("复核时想放行「{wanted}」，但这个任务里没有这一步，没有动"),
                        None,
                        self.now(),
                    ))
                    .await;
                continue;
            };
            if target.status != StepStatus::Paused {
                let _ = self
                    .push_event(NewEvent::new(
                        &task.id,
                        Some(&target.id),
                        "release_refused",
                        format!(
                            "复核时想放行{}，但它不是「已暂缓」（现在是「{}」），没有动",
                            target.label(),
                            target.status.label()
                        ),
                        None,
                        self.now(),
                    ))
                    .await;
                continue;
            }
            let step_id = target.id.clone();
            // 落库与发事件同一步，不再包一层巡检（收场处理在巡检的循环里，这里再 tick 是重入；
            // 放出来的步骤外层巡检下一轮自然接手）。与 `release_step` 同一落库与事件。
            let now = self.now();
            let wanted = step_id.clone();
            match self.db(move |s| s.release_step(&wanted, now)).await {
                Ok(Some(landed)) => {
                    self.emit_all(&landed.events);
                    log::info!(
                        "[command-center] 复核{}时放行了{}：停住中的步骤回到排队中（需求3 第 3 件）",
                        step.label(),
                        landed.step.label()
                    );
                    let _ = self
                        .push_event(NewEvent::new(
                            &task.id,
                            Some(&landed.step.id),
                            "step_released_by_review",
                            format!(
                                "复核{}时把{}放了出来，回到排队中（轮到它照常派）",
                                step.label(),
                                landed.step.label()
                            ),
                            None,
                            now,
                        ))
                        .await;
                }
                Ok(None) => {
                    let _ = self
                        .push_event(NewEvent::new(
                            &task.id,
                            Some(&step_id),
                            "release_refused",
                            format!("复核时想放行{}，但这一步已经不在了，没有动", target.label()),
                            None,
                            now,
                        ))
                        .await;
                }
                Err(e) => {
                    let _ = self
                        .push_event(NewEvent::new(
                            &task.id,
                            Some(&step_id),
                            "release_refused",
                            format!("复核时想放行{}，但没有放成：{}", target.label(), e),
                            None,
                            now,
                        ))
                        .await;
                }
            }
        }
    }

    async fn apply_verdict(
        self: &Arc<Self>,
        step: &Step,
        task: &Task,
        outcome: &TurnOutcome,
        verdict: Verdict,
    ) {
        let now = self.now();
        let lease = step.lease_token.as_deref();
        match verdict.kind {
            VerdictKind::Done => {
                let text = if verdict.note.is_empty() {
                    format!("{}已完成", step.label())
                } else {
                    format!("{}已完成：{}", step.label(), verdict.note)
                };
                // 往来记录（v0.10.3 需求2 前半）：复核结论是主智能体自己的判断（不发给谁，确认26）——
                // 归「其他」、不设方向，落一条「复核第 N 步：通过」。
                self.log_interaction(super::interactions::NewInteraction::without_result(
                    &step.task_id,
                    Some(&step.id),
                    Some(i64::from(step.position)),
                    super::interactions::InteractionDirection::None,
                    super::interactions::InteractionKind::Other,
                    "review",
                    None,
                    &format!("复核第 {} 步：通过", step.position),
                    &truncate_chars(verdict.note.trim(), 2000),
                ))
                .await;
                let mut next = settled_step(step, StepStatus::Completed, Attention::None, now);
                next.result_summary = result_summary(&verdict.note, &outcome.text);
                let event = step_event(&next, "step_completed", text, now);
                self.settle(next, lease, event).await;
            }
            VerdictKind::Rework => {
                if step.rework_rounds >= MAX_REWORK {
                    let reason = format!(
                        "返工 {MAX_REWORK} 轮后分派者仍认为没有完成：{}",
                        verdict.note
                    );
                    self.fail_step_handled(
                        step,
                        reason,
                        &outcome.text,
                        StopKind::ReviewReworkExhausted,
                    )
                    .await;
                    return;
                }
                let round = step.rework_rounds + 1;
                let instruction = if verdict.rework_instruction.is_empty() {
                    if verdict.note.is_empty() {
                        "请按步骤指令重新检查，补齐遗漏的部分。".to_string()
                    } else {
                        verdict.note.clone()
                    }
                } else {
                    verdict.rework_instruction.clone()
                };
                let mut next = step.clone();
                next.rework_rounds = round;
                next.last_progress_at = Some(now);
                next.suspected_stuck = false;
                next.stuck_since = None;
                if next.attention == Attention::Stuck {
                    next.attention = Attention::None;
                }
                next.updated_at = now;
                let event = step_event(
                    &next,
                    "step_rework",
                    format!(
                        "{}需要返工（第 {round}/{MAX_REWORK} 轮）：{}",
                        step.label(),
                        truncate_chars(&instruction, 300)
                    ),
                    now,
                );
                if !matches!(
                    self.commit_step(&next, lease, Some(event)).await,
                    Ok((true, _))
                ) {
                    return;
                }
                // 往来记录（v0.10.3 需求2 前半，落库成功后才记）：复核要返工一次，返工指令另落一条
                // （发给执行者的话，照实）——主会话里先看到「复核第 N 步：要返工」，紧接着看到返工指令。
                self.log_interaction(super::interactions::NewInteraction::without_result(
                    &step.task_id,
                    Some(&step.id),
                    Some(i64::from(step.position)),
                    super::interactions::InteractionDirection::None,
                    super::interactions::InteractionKind::Other,
                    "review",
                    None,
                    &format!("复核第 {} 步：要返工（第 {round} 轮）", step.position),
                    &truncate_chars(verdict.note.trim(), 2000),
                ))
                .await;
                self.log_interaction(super::interactions::NewInteraction::without_result(
                    &step.task_id,
                    Some(&next.id),
                    Some(i64::from(next.position)),
                    super::interactions::InteractionDirection::ToExecutor,
                    super::interactions::InteractionKind::Message,
                    "rework",
                    Some(&super::step_agent::agent_name_with(
                        &*self.agent_label_probe(),
                        &executor_agent(&next, task),
                    )),
                    &format!("返工指令（第 {} 步，第 {round} 轮）", next.position),
                    &truncate_chars(instruction.trim(), 4000),
                ))
                .await;
                let agent_id = executor_agent(&next, task);
                let prompt = prompts::executor_turn_prompt(
                    prompts::TurnKind::Rework,
                    &next,
                    &verdict.note,
                    "",
                    0,
                    &instruction,
                    self.step_report(&agent_id),
                );
                if let Err(e) = self.launch_turn(&next, &agent_id, prompt).await {
                    self.on_launch_failure(&next, e).await;
                }
            }
            VerdictKind::Blocked => {
                let question = if verdict.question.is_empty() {
                    verdict.note.clone()
                } else {
                    verdict.question.clone()
                };
                let question = if question.is_empty() {
                    "执行者遇到了需要你决定的问题（没有说明具体原因）".to_string()
                } else {
                    truncate_chars(&question, 400)
                };
                let event = step_event(
                    step,
                    "step_blocked",
                    format!("{}受阻，需要你决定：{question}", step.label()),
                    now,
                );
                let next = settled_step(step, StepStatus::Blocked, Attention::Blocked, now);
                let step_id = next.id.clone();
                self.settle(next, lease, event).await;
                // 往来记录（v0.10.3 需求2 前半）：受阻是执行者报上来的事（执行者 → 主智能体，其他）。
                self.log_interaction(super::interactions::NewInteraction::without_result(
                    &step.task_id,
                    Some(&step.id),
                    Some(i64::from(step.position)),
                    super::interactions::InteractionDirection::FromExecutor,
                    super::interactions::InteractionKind::Other,
                    "blocked",
                    Some(&super::step_agent::agent_name_with(
                        &*self.agent_label_probe(),
                        &executor_agent(step, task),
                    )),
                    &format!("第 {} 步受阻", step.position),
                    &truncate_chars(question.trim(), 2000),
                ))
                .await;
                self.write_stop(
                    step,
                    StopKind::ExecutorBlocked,
                    format!("{}受阻，需要你决定：{question}", step.label()),
                    None,
                    StopBy::Lead,
                )
                .await;
                // 受阻：写完之后再请分派者看一眼能不能替人决定（人工审核档只记建议）。
                // 顺序不能反：处置的后台任务一起来就去看步骤状态，要先让它看到的是「受阻」。
                self.spawn_handle(
                    &step_id,
                    HandleTrigger::Blocked {
                        question: truncate_chars(&question, 800),
                        executor_text: truncate_chars(outcome.text.trim(), 6000),
                    },
                );
            }
            // `review_step` 里不复核的结论不会走到这里（那边直接按执行者的标记收场）；
            // 真到了就按同一个办法处理。
            VerdictKind::Skip => self.apply_executor_marker(step, outcome).await,
        }
    }

    /// 分派者复核不了：看执行者自己留的结束标记。没有标记就交给人。
    async fn apply_executor_marker(self: &Arc<Self>, step: &Step, outcome: &TurnOutcome) {
        let note = "（分派者复核没有结论，按执行者自己的说明判定）";
        if self
            .settle_by_executor_marker(step, outcome, note, false)
            .await
        {
            return;
        }
        let now = self.now();
        let lease = step.lease_token.as_deref();
        let excerpt = truncate_chars(outcome.text.trim(), 300);
        let excerpt = if excerpt.is_empty() {
            String::new()
        } else {
            format!("执行者最后的回复：{excerpt}")
        };
        let event = step_event(
            step,
            "step_needs_human",
            format!(
                "{}：分派者复核没有结论，执行者也没有说明是否完成，需要你判断。{excerpt}",
                step.label()
            ),
            now,
        );
        let next = settled_step(step, StepStatus::Blocked, Attention::ManualReview, now);
        self.settle(next, lease, event).await;
        self.write_stop(
            step,
            StopKind::ExecutorBlocked,
            format!(
                "{}：分派者复核没有结论，执行者也没有说明是否完成，需要你判断",
                step.label()
            ),
            None,
            StopBy::System,
        )
        .await;
    }

    /// 按执行者自己给的结果收场：`STEP_RESULT: done` → 已完成；`STEP_RESULT: blocked` →
    /// 受阻（`then_handle` 为真时，写完之后照旧请分派者看一眼能不能替人处置，同复核判受阻）。
    /// 结果有两个来处（2026-12-10 反馈第 5 条）：内置 jishu agent 经 `jishu_step_result` 工具上报的
    /// （[`TurnOutcome::step_result`]，优先）；回复最后一行的明文 `STEP_RESULT` 标记（其它智能体，
    /// 以及工具没调成时内置 agent 按提示词兜底写的——明文兜底解析保留）。两处都没有、或认不出时
    /// 什么都不写、返回假——「一步算不算完成」只有分派者能判断，引擎不替它猜。
    /// `note` 接在时间线文案后面，说明为什么按执行者的说明判定。
    async fn settle_by_executor_marker(
        self: &Arc<Self>,
        step: &Step,
        outcome: &TurnOutcome,
        note: &str,
        then_handle: bool,
    ) -> bool {
        // 工具上报优先：报数不带正文（做了什么在回复正文里，照旧给人看），产出摘要取整段回复。
        let marker = outcome
            .step_result
            .clone()
            .map(|result| prompts::StepMarker {
                done: result.done,
                reason: result.reason,
                body: outcome.text.trim().to_string(),
            });
        let marker = marker.or_else(|| prompts::parse_step_marker(&outcome.text));
        let Some(marker) = marker else {
            return false;
        };
        let now = self.now();
        let lease = step.lease_token.as_deref();
        if marker.done {
            let mut next = settled_step(step, StepStatus::Completed, Attention::None, now);
            next.result_summary = result_summary("", &marker.body);
            let event = step_event(
                &next,
                "step_completed",
                format!("{}已完成{note}", step.label()),
                now,
            );
            self.settle(next, lease, event).await;
            return true;
        }
        let reason = if marker.reason.is_empty() {
            "执行者没有说明原因".to_string()
        } else {
            truncate_chars(&marker.reason, 400)
        };
        let event = step_event(
            step,
            "step_blocked",
            format!("{}受阻，需要你决定：{reason}{note}", step.label()),
            now,
        );
        let next = settled_step(step, StepStatus::Blocked, Attention::Blocked, now);
        let step_id = next.id.clone();
        self.settle(next, lease, event).await;
        // 是谁停的：分派者明示不复核（或复核给了受阻结论）→ 它把这一步留给了人；复核这一环
        // 没能给出结论 → 系统兜底转的人。
        self.write_stop(
            step,
            StopKind::ExecutorBlocked,
            format!("{}受阻，需要你决定：{reason}", step.label()),
            None,
            if then_handle {
                StopBy::Lead
            } else {
                StopBy::System
            },
        )
        .await;
        if then_handle {
            // 受阻：写完之后再请分派者看一眼能不能替人决定（人工审核档只记建议）。
            // 顺序不能反：处置的后台任务一起来就去看步骤状态，要先让它看到的是「受阻」。
            self.spawn_handle(
                &step_id,
                HandleTrigger::Blocked {
                    question: truncate_chars(&reason, 800),
                    executor_text: truncate_chars(outcome.text.trim(), 6000),
                },
            );
        }
        true
    }

    /// 出错收场。没有任何产出就出错（进程 / 传输层问题）→ 自动重试；已经有
    /// 产出后出错，或重试用尽 → 转人工（D10）。
    async fn recover_from_error(
        self: &Arc<Self>,
        step: &Step,
        outcome: &TurnOutcome,
        force_no_output: bool,
    ) {
        let err = if outcome.end == TurnEnd::Handled {
            "这条消息被智能体的扩展命令直接处理了，没有开始执行".to_string()
        } else {
            plain_error(
                outcome
                    .errors
                    .last()
                    .map(String::as_str)
                    .unwrap_or_default(),
            )
        };
        let no_output = force_no_output || !outcome.had_output;
        if no_output && step.attempt < MAX_ATTEMPTS {
            self.schedule_auto_retry(step, err).await;
        } else {
            if no_output {
                // 连续没跑起来：运行时 / 传输的问题；全托管、智能审核先问一次主会话（02 的 16.1）。
                self.fail_step_not_started(
                    step,
                    format!("连续 {} 次都没有跑起来：{}", step.attempt, err),
                )
                .await;
            } else {
                // 已经有产出后出错：请分派者看一眼（v0.10.0 公司实测反馈轮第 14 条）。
                self.fail_step_handled(
                    step,
                    format!("执行中途出错：{err}"),
                    &outcome.text,
                    StopKind::TurnError,
                )
                .await;
            }
        }
    }
}
