//! 方案落地的纯计算：方案里的步骤怎么变成步骤行、改写方案时怎么并进现有
//! 步骤、步骤不再执行时怎么作废它名下的请求。
//!
//! 这些函数不碰运行态、不发起副作用，落库由 `dispatch.rs` 的 `apply_initial_plan` /
//! `apply_replan` 与 `batch.rs` 的 `apply_batch_plan` 在一个事务里做。单独成文件只是
//! 为了让 `mod.rs` 不越过千行。改写方案那一条（[`replan_landing`]）连「并方案」本身也放在落地的
//! 那个事务里做：按步骤**此刻**的行算，不按出方案之前的快照。
//!
//! 编号就是次序（v0.10.2 需求15，02 第 5 条）：所有写方案的地方落库前都过 [`renumber`]，
//! 把这个任务的步骤排成连续的 1 … N；没改动的步骤号不动。改写方案按内容比（02 第 4 条第 6 点）：
//! 没变的步骤行不动，变了的原地更新——你点过的执行者、选过的模型都不会丢；`~n` 后缀
//! 只在真撞名时才出现（以前整步删掉重插，每次重写都白白换一个 `~n` id）。
//!
//! 批次（v0.10.0 任务批次（原「需求3」））：新步骤只会落进正在安排的那一批（`steps_from_plan` 显式接收
//! 批次号）；第 2 批起步骤 id 带批次前缀；序号跨批次连续。

use std::collections::{HashMap, HashSet};

use super::engine::settled_step;
use super::model::*;
use super::prompts::PlannedStep;
use super::prompts::{reason_session, SessionReason};
use super::reply_parse::{self, dep_ref_for_row, find_step_by_plan_ref, plan_id_of, SessionPlan};
use super::store::Store;

// 步骤 id 里方案用的那一段（`plan_id_of`）拏到了 `reply_parse`（v0.10.3 需求10：沿用校验也要把
// 方案 id 对回真实步骤行，从这里出，落地与校验不抄两份）。

/// 重出方案的简写展开（v0.10.2 需求15，02 第 7 节）：没改的步骤在输出里可以只写 `{{"id": "d5"}}`，
/// 解析时按当前方案把它展开成完整的一步——标题、内容、项目、执行者都取当前那一行；依赖是真实
/// 步骤号，换回方案里该写的写法（最新批次的行写方案 id、前面批次的写完整 id，[`dep_ref_for_row`]）。
/// 改了的、新增的写全，不动；不在当前方案里的简写不展开（后面的校验会以「要给这一步写个标题」拦下）；
/// 标了 `redo` / `restart` 的不算简写（那是显式动作，字段得自己写全）。
///
/// 写完整行 id 的简写也展开（2026-12-26 批次06 反馈：考卷以前列的是完整行 id，分派者照抄回来引擎却报
/// 「缺少标题」——对号认两头之后「只写 id」才真正生效）。`current` 是最新批次的步骤（当前方案），
/// `all_steps` 是任务全部步骤（依赖可能指到前面批次）。原地展开，返回展开了几步。
pub(super) fn expand_kept_steps(
    doc: &mut reply_parse::PlanDoc,
    current: &[Step],
    all_steps: &[Step],
    task_id: &str,
) -> usize {
    let latest_batch = all_steps.iter().map(|s| s.batch_no).max().unwrap_or(1);
    let dep_ref_of = |real: &str| -> Option<String> {
        all_steps
            .iter()
            .find(|step| step.id == real)
            .map(|step| dep_ref_for_row(step, task_id, latest_batch))
    };
    let mut expanded = 0;
    for step in &mut doc.steps {
        // 简写：只有 id，别的都没给、也不是重做 / 重来。
        let shorthand = !step.id.trim().is_empty()
            && step.title.trim().is_empty()
            && step.instruction.trim().is_empty()
            && step.project.trim().is_empty()
            && step.depends_on.is_empty()
            && step.agent.is_none()
            && step.role.is_none()
            && step.agent_source.is_none()
            && step.worktree.is_none()
            && !step.redo
            && !step.restart;
        if !shorthand {
            continue;
        }
        let Some(kept) = find_step_by_plan_ref(current, task_id, &step.id) else {
            continue;
        };
        step.title = kept.title.clone();
        step.instruction = kept.instruction.clone();
        step.project = kept.project_path.clone();
        step.agent = kept.agent_id.clone();
        step.depends_on = kept
            .depends_on
            .iter()
            .filter_map(|real| dep_ref_of(real))
            .collect();
        // 简写展开后的 id 改成方案 id：后面的校验、落地对号都在同一个空间里算。
        step.id = plan_id_of(kept, task_id)
            .unwrap_or(kept.id.as_str())
            .to_string();
        expanded += 1;
    }
    expanded
}

/// 方案落地时给要树的步骤定下树的名字和分支名（v0.10.2 需求16，E19）：目录和分支同名，
/// `<任务短号>-<步骤的 slug>`（第 2 批起的 slug 带批次前缀，和前面批次的树不撞）；共用的用组名。
/// 返回 (分支名, 组名)；不要树的 (None, None)。只写这两格——路径与基点是第一次准备树时才写的。
pub(super) fn plan_worktree_columns(
    task_id: &str,
    plan_id: &str,
    batch_no: u32,
    use_: &WorktreeUse,
) -> (Option<String>, Option<String>) {
    let short = task_id.get(..8).unwrap_or(task_id);
    match use_ {
        WorktreeUse::None => (None, None),
        WorktreeUse::Own => (
            Some(format!("{short}-{}", tree_slug_of(plan_id, batch_no))),
            None,
        ),
        WorktreeUse::Share(group) => (Some(format!("{short}-{group}")), Some(group.clone())),
    }
}

/// 树名里的步骤段：方案 id 清洗成目录 / 分支名里安全的字符；空了用 `step` 兜底。
fn tree_slug_of(plan_id: &str, batch_no: u32) -> String {
    let cleaned: String = plan_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let base = cleaned.trim_matches('-');
    let base = if base.is_empty() { "step" } else { base };
    if batch_no > 1 {
        format!("b{batch_no}-{base}")
    } else {
        base.to_string()
    }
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

/// 沿用会话的步骤落库时该有的样子：会话号与树都抩被沿用那步的（v0.10.3 需求10）。
pub(super) fn apply_inherited_session(step: &mut Step, source: &Step) {
    step.session_id = source.session_id.clone();
    step.session_from = Some(source.id.clone());
    // 树抩过来（分支名与组）；被清掉的树由准备树那一步按同名重备，不在这里补救。
    step.worktree_branch = source.worktree_branch.clone();
    step.worktree_group = source.worktree_group.clone();
}

/// 同一个会话同一时间只能有一轮（v0.10.3 需求10，确认45）：这一次落地里，凡是用同一个会话的步骤
/// 两两之间都必须有先后依赖（传递地）。`plan` 是校验过的方案（`session` 已解析成最终源头行 id），
/// `existing` 是任务此刻的全部步骤行（没写 `session` 的已有步骤按行上的会话算）。不满足时点名是
/// 哪两步、差在哪；整份退回由调用方做。
pub(super) fn check_session_dependencies(
    task_id: &str,
    plan: &[PlannedStep],
    existing: &[Step],
) -> Result<(), String> {
    // 这一次落地里每一步将用的会话：写沿用取被沿用那步的会话号；没写的已有步骤按它行上的。
    let mut session_of: HashMap<&str, Option<&str>> = HashMap::with_capacity(plan.len());
    for p in plan {
        let session = match &p.session {
            SessionPlan::Inherit(source_id) => existing
                .iter()
                .find(|row| row.id == *source_id)
                .and_then(|row| row.session_id.as_deref()),
            SessionPlan::New => None,
            SessionPlan::NotWritten => find_step_by_plan_ref(existing, task_id, &p.id)
                .and_then(|row| row.session_id.as_deref()),
        };
        session_of.insert(p.id.as_str(), session.filter(|s| !s.is_empty()));
    }
    // 依赖能否传递到达（方案内的依赖，`checked_deps` 已保证都指向方案里存在的 id、无环）。
    let deps_of = |id: &str| -> Vec<&str> {
        plan.iter()
            .find(|p| p.id == id)
            .map(|p| p.depends_on.iter().map(String::as_str).collect())
            .unwrap_or_default()
    };
    let reaches = |from: &str, to: &str| -> bool {
        let mut seen: Vec<&str> = vec![from];
        let mut queue: Vec<&str> = deps_of(from);
        while let Some(next) = queue.pop() {
            if next == to {
                return true;
            }
            if seen.contains(&next) {
                continue;
            }
            seen.push(next);
            queue.extend(deps_of(next));
        }
        false
    };
    for i in 0..plan.len() {
        for j in (i + 1)..plan.len() {
            let (a, b) = (&plan[i], &plan[j]);
            let same = match (session_of[a.id.as_str()], session_of[b.id.as_str()]) {
                (Some(a_session), Some(b_session)) => a_session == b_session,
                _ => false,
            };
            if !same || a.id == b.id {
                continue;
            }
            if !reaches(&a.id, &b.id) && !reaches(&b.id, &a.id) {
                return Err(reason_session(
                    SessionReason::SessionSameNoDeps,
                    &[("a", a.id.as_str()), ("b", b.id.as_str())],
                ));
            }
        }
    }
    Ok(())
}

/// 时间线：沿用会话的步骤各记一句「沿用第 N 步「标题」的会话」（这一步时间线的开头一句）。
/// `steps` 是刚落地 / 刚改过的步骤，`rows` 是任务里全部步骤行（拿被沿用那步的序号与标题）。
/// 带模型的步骤各记一句「模型用 …」（2026-12-24 批次02 反馈）：新步骤落地
/// 的时间线一笔，与「沿用会话」那句并排；文案与单步动作（set_step_agent）同款。
pub(super) fn model_set_events(steps: &[Step]) -> Vec<NewEvent> {
    steps
        .iter()
        .filter_map(|step| {
            let model = step.own_model_ref()?;
            Some(NewEvent::new(
                &step.task_id,
                Some(&step.id),
                super::step_agent::STEP_MODEL_SET_EVENT,
                format!(
                    "{}的模型用「{} · {}」",
                    step.label(),
                    model.provider,
                    model.model
                ),
                Some(serde_json::json!({
                    "step_id": step.id,
                    "provider": model.provider,
                    "model": model.model,
                })),
                step.created_at,
            ))
        })
        .collect()
}

pub(super) fn session_inherit_events(steps: &[Step], rows: &[Step]) -> Vec<NewEvent> {
    steps
        .iter()
        .filter_map(|step| {
            let source_id = step.session_from.as_deref()?;
            let source = rows.iter().find(|row| row.id == source_id)?;
            Some(NewEvent::new(
                &step.task_id,
                Some(&step.id),
                "step_session_inherited",
                format!(
                    "沿用第 {} 步「{}」的会话（同一条会话往下记，第 {} 步的记录不动）",
                    source.position, source.title, source.position
                ),
                Some(serde_json::json!({
                    "source_step_id": source.id,
                    "session_id": step.session_id,
                })),
                step.created_at,
            ))
        })
        .collect()
}

/// 按方案生成步骤行（都是排队中），落进第 `batch_no` 批。`real_id_of` 把方案 id 换成步骤 id。
/// `rows` 是任务此刻的全部步骤行（v0.10.3 需求10）：沿用会话的步骤从这几行里找被沿用那步，
/// 把它的会话号与树抩过来。
#[allow(clippy::too_many_arguments)]
pub(super) fn steps_from_plan(
    task_id: &str,
    plan: &[PlannedStep],
    real_id_of: &dyn Fn(&str) -> String,
    first_position: u32,
    batch_no: u32,
    now: i64,
    rows: &[Step],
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
            // 这一步担的角色（v0.10.3 需求1）：主智能体在方案里写的，数据集与换人记账按它记。
            step.role_tag = p.role.clone();
            // 这一步自己记的模型（2026-12-24 批次02 反馈）：方案写了就带上，发起回合
            // 时它优先（`executor_mode::launch_model`）；没写的照任务规则。
            step.provider = p.provider.clone();
            step.model = p.model.clone();
            // 落地时定下树的名字和分支（v0.10.2 需求16）：分支名也是「这一步要一棵树」的标记，
            // 第一次派发前引擎按它备树、写路径与基点。
            let (branch, group) = plan_worktree_columns(task_id, &p.id, batch_no, &p.worktree);
            step.worktree_branch = branch;
            step.worktree_group = group;
            // 沿用会话（v0.10.3 需求10）：会话号与树都抩被沿用那步的（同一条会话往下记、
            // 被沿用的树不清；被清掉的树由准备树那一步按同名重备）。校验已确认来源存在。
            if let SessionPlan::Inherit(source_id) = &p.session {
                if let Some(source) = rows.iter().find(|row| row.id == *source_id) {
                    apply_inherited_session(&mut step, source);
                }
            }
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

/// 把一份步骤按现有先后（批次、原位置）重排成连续的 1 … N（02 第 5 条）。所有写方案的地方
/// （初次出方案、主智能体调整、安排下一批）落库前都过它；存量的编号在迁移
/// `MIGRATE_V9_TO_V10` 里做过同样的一次。就地改 `position`；没动的步骤号不动
/// （02 第 5 条第 2 点），动了的以 (id, 新编号) 返回，由调用方在同一个事务里补写
/// （整行要写的行随行走；只是编号变了的行只改 `position` 这一列，别整行覆盖）。
pub(super) fn renumber(steps: &mut [Step]) -> Vec<(String, u32)> {
    let old: HashMap<String, u32> = steps.iter().map(|s| (s.id.clone(), s.position)).collect();
    steps.sort_by(|a, b| (a.batch_no, a.position, &a.id).cmp(&(b.batch_no, b.position, &b.id)));
    let mut moved = Vec::new();
    for (i, step) in steps.iter_mut().enumerate() {
        let next = i as u32 + 1;
        if old.get(&step.id).is_some_and(|p| *p != next) {
            moved.push((step.id.clone(), next));
        }
        step.position = next;
    }
    moved
}

/// 按传入顺序把编号排成连续的 1 … N（人直接调整用，v0.10.2 需求15）：顺序就是调用方算好的
/// 新次序，不再按批次重排——「挪到某一步后面」可以跨批次。就地改 `position`；返回编号变了的
/// (id, 新编号)，由调用方在同一个事务里只补写 `position` 那一列。
pub(super) fn renumber_as_listed(steps: &mut [Step]) -> Vec<(String, u32)> {
    let old: HashMap<String, u32> = steps.iter().map(|s| (s.id.clone(), s.position)).collect();
    let mut moved = Vec::new();
    for (i, step) in steps.iter_mut().enumerate() {
        let next = i as u32 + 1;
        if old.get(&step.id).is_some_and(|p| *p != next) {
            moved.push((step.id.clone(), next));
        }
        step.position = next;
    }
    moved
}

/// 改写方案的合并结果。
pub(super) struct ReplanMerge {
    /// 新插入的步骤（新增）。
    pub(super) insert: Vec<Step>,
    /// 删除的旧行：新方案里不再出现的未开始步骤。
    pub(super) delete: Vec<String>,
    /// 原地更新的行（02 第 4 条第 6 点）：内容变了，但行还是这一行——id、编号、执行者、
    /// 模型都在，只换标题、内容、项目、依赖、执行者。
    pub(super) update: Vec<Step>,
    /// 要覆盖的旧行：新方案不再包含、于是被标为跳过的步骤。
    pub(super) skipped: Vec<Step>,
    /// 被标跳过时仍在执行的步骤（要先中止）。
    pub(super) skipped_running: Vec<String>,
    /// 受阻 / 停住归位重派、在跑且标了 restart 停下重来：这些行回到排队中（需求3；停着的步骤不许成为无人清的终态）。
    /// 行还是这一行，内容带新方案的。
    pub(super) redispatch: Vec<Step>,
    /// `redispatch` 里在跑的那几步：落地后要先中止那一轮。
    pub(super) abort_running: Vec<String>,
    /// 对已完成 / 失败的步骤写了、没有采用的改动（时间线里明说）。
    pub(super) changes_dropped: Vec<String>,
    pub(super) events: Vec<NewEvent>,
    /// 这次调整改掉了哪一步的执行者 / 自己的模型（v0.10.1 需求4 S9：主智能体按用户的要求改的也记一条
    /// 时间线；模型是 2026-12-24 批次02 反馈加进来的，）：(更新后的步骤, 改之前的执行者；
    /// 空 = 原先是默认, 改之前的模型, 新方案写的来源——数据集按它记账)。执行者与模型都没变的
    /// 不在里面（新方案没写的沿用原指定，T4）；只改了模型的也在里面（时间线写模型那句）。
    pub(super) executor_changes: Vec<(
        Step,
        Option<String>,
        Option<ModelRef>,
        super::agent_dataset::DispatchSource,
    )>,
    /// 换执行者重做的步骤（v0.10.1 需求6 H14）：已完成的步骤在方案里标了 `redo`。
    /// (落库前的旧行, 重做后的新行——行还是这一行，回到排队中)。
    pub(super) redone: Vec<(Step, Step)>,
    /// 合并结果的那句摘要（`replan_applied` 事件的原文；修订记录的 `summary` 也用它）。
    pub(super) summary: String,
    /// 数据集要记的几笔分派（v0.10.3 需求1）：新插入写了执行者的步骤、调整里换了执行者的步骤
    /// （previous_agent 是换下的人，来源按新方案写的）。落地成功之后写台账。
    pub(super) dispatch_records: Vec<super::agent_dataset::NewDispatchRecord>,
}

/// 方案里一步对「执行者」的实效写法：没写 = 不改（沿用行上已有的）；写了 = 换成它。
/// 内容比对（需求3 第 1 件）用它，和原地改写的 T4 口径同一份。
fn effective_agent_unchanged(p: &PlannedStep, e: &Step) -> bool {
    p.agent_id
        .as_deref()
        .is_none_or(|a| Some(a) == e.agent_id.as_deref())
}

/// 方案里一步对「模型」的实效写法（2026-12-24 批次02 反馈）：没写 = 不变
/// （沿用行上已有的）；写了且不同 = 变了。内容比对（需求3 第 1 件）用它：在跑的步骤写了
/// 不同的模型 = 内容变了，停下来重来（回来按新模型跑）。
fn effective_model_unchanged(p: &PlannedStep, e: &Step) -> bool {
    match p.model_ref() {
        Some(wanted) => Some(wanted) == e.own_model_ref(),
        None => true,
    }
}

/// 内容比对（需求3 第 1 件）：标题、指令、项目、实效执行者、实效模型五样都一样才算同一步
/// （模型是 2026-12-24 批次02 反馈加进的第五样——在跑的步骤换了模型要停下来重来才生效）。
/// 依赖不进比对——改依赖是安排的事，在跑的步骤不受它影响。
fn content_unchanged(p: &PlannedStep, e: &Step) -> bool {
    p.title == e.title
        && p.instruction == e.instruction
        && p.project_path == e.project_path
        && effective_agent_unchanged(p, e)
        && effective_model_unchanged(p, e)
}

/// 方案对这一步写的会话安排与行上现有的不同（在跑不打断的行用：会话安排不动，时间线里点名）。
fn session_arrangement_differs(p: &PlannedStep, e: &Step) -> bool {
    match &p.session {
        SessionPlan::NotWritten => false,
        SessionPlan::New => e.session_id.is_some() || e.session_from.is_some(),
        SessionPlan::Inherit(source) => e.session_from.as_deref() != Some(source.as_str()),
    }
}

/// 重派 / 停下重来的行（需求3）：行还是这一行——标题、指令、项目、依赖、执行者
/// 按新方案（写法与原地改写同一套：执行者没写沿用、会话没写不动），回到排队中等引擎重新派；
/// 会话与树留着，补话与上下文跟着步骤走；尝试与返工计数清零（重来就是新一轮）。
fn redispatched_row(
    e: &Step,
    p: &PlannedStep,
    deps: Vec<String>,
    task_id: &str,
    batch_no: u32,
    all_steps: &[Step],
    now: i64,
) -> Step {
    let mut next = e.clone();
    next.title = p.title.clone();
    next.instruction = p.instruction.clone();
    next.project_path = p.project_path.clone();
    next.depends_on = deps;
    next.agent_id = p.agent_id.clone().or_else(|| e.agent_id.clone());
    next.role_tag = p.role.clone().or_else(|| e.role_tag.clone());
    // 模型（2026-12-24 批次02 反馈）：方案写了就带新模型，没写沿用（同执行者的 T4 口径）。
    if let Some(model) = p.model_ref() {
        next.provider = Some(model.provider);
        next.model = Some(model.model);
    }
    if next.worktree_path.is_none() {
        let plan_id = plan_id_of(e, task_id).unwrap_or_default().to_string();
        let (branch, group) = plan_worktree_columns(task_id, &plan_id, batch_no, &p.worktree);
        next.worktree_branch = branch;
        next.worktree_group = group;
    }
    match &p.session {
        SessionPlan::New => {
            next.session_id = None;
            next.session_from = None;
        }
        SessionPlan::Inherit(source_id) => {
            if let Some(source) = all_steps.iter().find(|row| row.id == *source_id) {
                apply_inherited_session(&mut next, source);
            }
        }
        SessionPlan::NotWritten => {}
    }
    next.status = StepStatus::Queued;
    next.attention = Attention::None;
    next.suspected_stuck = false;
    next.stuck_since = None;
    next.lease_token = None;
    next.lease_at = None;
    next.lease_owner = None;
    next.started_at = None;
    next.last_progress_at = None;
    next.attempt = 0;
    next.rework_rounds = 0;
    next.error = None;
    next.finished_at = None;
    next.updated_at = now;
    next
}

/// 把新方案并进现有步骤（规则见 `CommandCenterService::apply_replan`）。
///
/// `existing` 是**最新批次**的步骤（重新分派只动最新批次）；`all_steps` 是这个任务全部步骤——新步骤的
/// id 不能和任何批次的撞，沿用会话的来源行也可能在前面批次里；`next_position` 接在任务里最大的序号后面
/// （批次之后序号跨批次连续）。
///
/// 按内容比（02 第 4 条第 6 点）：还没开始、方案里又有的步骤，内容和执行者都没变 → 原行不动；
/// 变了 → 原地更新这一行（不再是删掉重插——你点过的执行者、选过的模型都在行上，重插就丢了；
/// `~n` 后缀也只在真撞名时才出现）。
///
/// 逐步对比（v0.10.3 需求3）：id 对不上的方案步骤先按**内容**认步——正在执行、内容没变的
/// 认成同一步、原样保留继续跑（不再「标跳过 + 拆掉重建」）；内容变了的才停下来重来。停着的步骤
/// （受阻 / 停住）仍在方案里的按事实归位、重派回排队中（受阻不许成为无人清的终态）。
#[allow(clippy::too_many_arguments)]
pub(super) fn merge_replan(
    task_id: &str,
    existing: &[Step],
    plan: &[PlannedStep],
    all_steps: &[Step],
    all_ids: &[String],
    next_position: u32,
    now: i64,
) -> ReplanMerge {
    // 对号（2026-12-26 批次06 反馈）：先按短方案 id，对不上再按完整行 id / 尾巴（`find_step_by_plan_ref`）——
    // 分派者照考卷抄回完整 id 也对回那一行，不再被当成新步骤重建。
    let find_existing = |id: &str| find_step_by_plan_ref(existing, task_id, id);
    let mut used: Vec<String> = all_ids.to_vec();
    let batch_no = existing.iter().map(|s| s.batch_no).max().unwrap_or(1);
    let mut fresh: Vec<PlannedStep> = Vec::new();
    // 还没开始、方案里又有的（以及在跑、内容变了但没标 restart 的）：等新步骤的 id 定下来（依赖要按它换算）
    // 再比内容。第三个分量 = 这一行在跑且不打断（状态 / 租约 / 会话不动，只记新内容）。
    let mut matched: Vec<(&Step, &PlannedStep, bool)> = Vec::new();
    let mut delete: Vec<String> = Vec::new();
    // 已完成的步骤标了 redo（v0.10.1 需求6 H14）：换执行者重做。依赖里的 id 要等新步骤的 id 定下来才换算，
    // 所以先记下，循环之后再拼新行。
    let mut redo_wanted: Vec<(&Step, &PlannedStep)> = Vec::new();
    // 停着仍要做的（受阻 / 停住归位）、在跑且标了 restart 要停下重来的：都回排队中，行在下面拼。
    let mut redispatch_wanted: Vec<(&Step, &PlannedStep)> = Vec::new();
    // 已经被某个方案 id 对上号的行（按内容认步时不再重复认）；方案 id → 行 id（依赖换算用，
    // 按内容认走的行以前换算落空变空串）。
    let mut claimed: HashSet<&str> = HashSet::new();
    let mut claimed_ids: HashMap<String, String> = HashMap::new();
    // 在跑且内容有出入、没标 restart 的：不打断，新内容记在行上（标签给时间线 / 摘要用）。
    let mut kept_running: Vec<String> = Vec::new();
    for p in plan {
        // 一个 (行, 方案步骤) 怎么处置，按它此刻的状态定；按 id 对上和按内容认出走同一套。
        let target = match find_existing(&p.id) {
            // 方案 id 没对上任何行：先按内容认步（需求3 第 1 件）——内容一样的认成同一步，
            // 真是新的才当新增。
            Some(e) => Some(e),
            None => existing.iter().find(|e| {
                !claimed.contains(e.id.as_str())
                    && !matches!(
                        e.status,
                        StepStatus::Completed | StepStatus::Skipped | StepStatus::Cancelled
                    )
                    && content_unchanged(p, e)
            }),
        };
        let Some(e) = target else {
            fresh.push(p.clone());
            continue;
        };
        claimed.insert(e.id.as_str());
        claimed_ids.insert(p.id.clone(), e.id.clone());
        match e.status {
            // 还没开始：按内容比，没变的原行不动，变了的原地更新。
            StepStatus::Queued | StepStatus::Ready => matched.push((e, p, false)),
            // 已完成 + 标了 redo：换执行者重做（v0.10.1 需求6 H14），不再「原样保留」。
            StepStatus::Completed if p.redo => redo_wanted.push((e, p)),
            // 已完成 / 失败 / 已暂缓：原样保留。
            StepStatus::Completed | StepStatus::Failed | StepStatus::Paused => {}
            // 正在执行：内容没变的原样保留、继续跑；标了 restart 的停下来重来（带着新内容回排队中）；
            // 内容变了但没标 restart 的**不打断**（2026-12-26 批次06 反馈）——新内容记在行上，
            // 这一轮收场后的下一次派发生效。
            StepStatus::Running => {
                if p.restart {
                    redispatch_wanted.push((e, p));
                } else if !content_unchanged(p, e) {
                    let mut label = format!("第 {} 步「{}」", e.position, e.title);
                    if session_arrangement_differs(p, e) {
                        label.push_str(
                            "（方案对它写的会话安排没有采用：在跑的步骤要换会话得标 restart）",
                        );
                    }
                    kept_running.push(label);
                    matched.push((e, p, true));
                }
            }
            // 受阻 / 停住：仍在方案里 = 还要它做，归位重派（终态必须有着落，不许挂着没人清）。
            StepStatus::Interrupted | StepStatus::Blocked => redispatch_wanted.push((e, p)),
            // 已跳过 / 已取消的不复活。
            StepStatus::Skipped | StepStatus::Cancelled => {}
        }
    }
    // 新步骤的 id 先定下来；新步骤接在任务里最大的序号后面（批次之后序号跨批次连续）。
    let mut fresh_ids: HashMap<String, String> = HashMap::new();
    for p in &fresh {
        let id = allocate_step_id(task_id, &p.id, &mut used, batch_no);
        fresh_ids.insert(p.id.clone(), id);
    }
    // 依赖换算：本方案里的新步骤 → 分配的 id；按内容认走 / 对上号的行 → 行 id；最新批次的行按方案 id
    // 或完整 id；前面批次的行按完整 id（校验层把跨批次依赖写成完整 id）。对不上不再静默变空串——
    // [`check_replan_refs`] 在校验层与落地事务里各查一道，点名是哪一条；这里的兜底只给纯计算的单测用。
    let real_id_of = |plan_id: &str| -> String {
        fresh_ids
            .get(plan_id)
            .cloned()
            .or_else(|| claimed_ids.get(plan_id).cloned())
            .or_else(|| find_existing(plan_id).map(|e| e.id.clone()))
            .or_else(|| {
                all_steps
                    .iter()
                    .find(|s| s.id == plan_id)
                    .map(|s| s.id.clone())
            })
            .unwrap_or_default()
    };
    // 按内容比（02 第 4 条第 6 点）。你手工改过的不丢（v0.10.1 需求4 T4）：新方案没写执行者、
    // 而这一步之前已经指定了的，沿用原来的指定；新方案写了别的，以新方案为准。
    let mut update: Vec<Step> = Vec::new();
    let mut rewritten = 0usize;
    // (在 `update` 里的位置, 改之前的执行者；空 = 原先是默认, 改之前的模型（2026-12-24 批次02
    // 反馈）, 新方案写的来源)。执行者与模型各记各的「改之前的」，事件在落地处合成。
    let mut executor_before: Vec<(
        usize,
        Option<String>,
        Option<ModelRef>,
        super::agent_dataset::DispatchSource,
    )> = Vec::new();
    for (e, p, keep_running) in matched {
        let deps: Vec<String> = p.depends_on.iter().map(|d| real_id_of(d)).collect();
        let agent = p.agent_id.clone().or_else(|| e.agent_id.clone());
        // 角色（v0.10.3 需求1）：方案写了才算改；没写沿用这一行原有的。
        let role = p.role.clone().or_else(|| e.role_tag.clone());
        // 模型（2026-12-24 批次02 反馈）：方案写了才算改；没写沿用这一行原有的。
        let model = p.model_ref().or_else(|| e.own_model_ref());
        // 会话（v0.10.3 需求10）：方案写了才算改；没写不动这一行原有的会话安排。在跑不打断的行
        // 不改会话安排（它的会话正被这一轮用着；要换会话得标 restart，已在时间线里点名）。
        let session_changed = !keep_running
            && match &p.session {
                SessionPlan::NotWritten => false,
                SessionPlan::New => e.session_id.is_some() || e.session_from.is_some(),
                SessionPlan::Inherit(source) => e.session_from.as_deref() != Some(source.as_str()),
            };
        let unchanged = e.title == p.title
            && e.instruction == p.instruction
            && e.project_path == p.project_path
            && e.depends_on == deps
            && agent == e.agent_id
            && role == e.role_tag
            && model == e.own_model_ref()
            && !session_changed;
        if unchanged {
            continue;
        }
        rewritten += 1;
        let mut next = e.clone();
        next.title = p.title.clone();
        next.instruction = p.instruction.clone();
        next.project_path = p.project_path.clone();
        next.depends_on = deps;
        let agent_changed = next.agent_id != agent;
        let model_changed = next.own_model_ref() != model;
        if agent_changed || model_changed {
            executor_before.push((
                update.len(),
                e.agent_id.clone(),
                e.own_model_ref(),
                p.source,
            ));
        }
        next.agent_id = agent;
        next.role_tag = role;
        next.provider = model.as_ref().map(|m| m.provider.clone());
        next.model = model.as_ref().map(|m| m.model.clone());
        // 工作树（v0.10.2 需求16）：树还没备好（路径为空）的，按新方案重定分支名与组；备好的不动——
        // 重派复用同一棵树。
        if next.worktree_path.is_none() {
            let plan_id = plan_id_of(e, task_id).unwrap_or_default().to_string();
            let (branch, group) = plan_worktree_columns(task_id, &plan_id, batch_no, &p.worktree);
            next.worktree_branch = branch;
            next.worktree_group = group;
        }
        // 会话（v0.10.3 需求10）：写 `new` 清掉沿用（树还没备的话按新方案的那棵）；写步骤把会话号与树
        // 抩被沿用那步的；没写保持原样。在跑不打断的行不动（见上）。
        if !keep_running {
            match &p.session {
                SessionPlan::New => {
                    next.session_id = None;
                    next.session_from = None;
                }
                SessionPlan::Inherit(source_id) => {
                    if let Some(source) = all_steps.iter().find(|row| row.id == *source_id) {
                        apply_inherited_session(&mut next, source);
                    }
                }
                SessionPlan::NotWritten => {}
            }
        }
        next.updated_at = now;
        update.push(next);
    }
    let insert = steps_from_plan(
        task_id,
        &fresh,
        &real_id_of,
        next_position,
        batch_no,
        now,
        all_steps,
    );
    // 重派与停下重来（需求3）：行还是这一行，内容带新方案的，回到排队中。
    // 在跑且内容变了的那几步落地后要中止那一轮，单独记名单（`abort_running`）。
    let mut redispatch: Vec<Step> = Vec::new();
    let mut abort_running: Vec<String> = Vec::new();
    let mut redispatched_kept: Vec<String> = Vec::new();
    let mut redispatched_rewritten: Vec<String> = Vec::new();
    // (在 `redispatch` 里的位置, 改之前的执行者；空 = 原先是默认, 新方案写的来源)。重派的行也按 S9 记执行者变更。
    let mut redispatch_executor_before: Vec<(
        usize,
        Option<String>,
        super::agent_dataset::DispatchSource,
    )> = Vec::new();
    for (e, p) in redispatch_wanted {
        let deps: Vec<String> = p.depends_on.iter().map(|d| real_id_of(d)).collect();
        let agent = p.agent_id.clone().or_else(|| e.agent_id.clone());
        let label = format!("{}. {}", e.position, e.title);
        let was_running = e.status == StepStatus::Running;
        let mut next = redispatched_row(e, p, deps, task_id, batch_no, all_steps, now);
        if next.agent_id != agent {
            redispatch_executor_before.push((redispatch.len(), e.agent_id.clone(), p.source));
        }
        next.agent_id = agent;
        if was_running {
            abort_running.push(e.id.clone());
            redispatched_rewritten.push(label);
        } else {
            redispatched_kept.push(label);
        }
        redispatch.push(next);
    }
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
            base.role_tag = p.role.clone().or_else(|| before.role_tag.clone());
            // 模型（2026-12-24 批次02 反馈）：方案写了就带新模型，没写沿用（同执行者 T4）。
            if let Some(model) = p.model_ref() {
                base.provider = Some(model.provider);
                base.model = Some(model.model);
            }
            let wanted = p.agent_id.clone().or_else(|| before.agent_id.clone());
            let changed = (wanted != before.agent_id).then_some(wanted).flatten();
            (
                before.clone(),
                super::handoff::redone_row(&base, changed.as_deref(), now),
            )
        })
        .collect();

    // 旧步骤的去留：方案里不包含、也没被按内容认走的。
    let mut skipped: Vec<Step> = Vec::new();
    let mut skipped_running: Vec<String> = Vec::new();
    let mut skipped_titles: Vec<String> = Vec::new();
    let mut dropped = 0usize;
    for e in existing {
        let kept = plan
            .iter()
            .any(|p| Some(p.id.as_str()) == plan_id_of(e, task_id))
            || claimed.contains(e.id.as_str());
        if kept {
            continue;
        }
        match e.status {
            StepStatus::Queued | StepStatus::Ready => {
                delete.push(e.id.clone());
                dropped += 1;
            }
            // 不再保留的按跳过收口（终态必须有着落，不许无人清）；已暂缓的不再被方案包含
            // 也是「不做」，同样跳过（原来会永远挂着「已暂缓」没人清）。
            StepStatus::Running
            | StepStatus::Interrupted
            | StepStatus::Failed
            | StepStatus::Blocked
            | StepStatus::Paused => {
                if e.status == StepStatus::Running {
                    skipped_running.push(e.id.clone());
                }
                skipped_titles.push(format!("{}. {}", e.position, e.title));
                skipped.push(settled_step(e, StepStatus::Skipped, Attention::None, now));
            }
            _ => {}
        }
    }
    // 对已完成 / 失败的步骤写了的改动没有采用：明说，不静默（原来在落地处现算，这里与合并
    // 同一套口径，不再各算各的）。
    let changes_dropped: Vec<String> = plan
        .iter()
        .filter_map(|p| {
            let e = find_existing(&p.id)?;
            let kept = matches!(e.status, StepStatus::Completed | StepStatus::Failed)
                && !(e.status == StepStatus::Completed && p.redo);
            let changed = e.title != p.title
                || e.instruction != p.instruction
                || e.project_path != p.project_path
                || !effective_agent_unchanged(p, e);
            (kept && changed).then(|| format!("{}. {}", e.position, e.title))
        })
        .collect();

    // 数据集记账（v0.10.3 需求1）：新插入的步骤里写了执行者的，各记一笔（来源按新方案写的；
    // 没写执行者的 = 用默认，不记）。真实步骤 id 在上面已经分配好。
    let mut dispatch_records: Vec<super::agent_dataset::NewDispatchRecord> = fresh
        .iter()
        .filter(|p| super::agent_dataset::dispatch_worth_recording(p.agent_id.as_deref()))
        .filter_map(|p| {
            let step_id = fresh_ids.get(p.id.as_str())?;
            Some(super::agent_dataset::NewDispatchRecord {
                task_id: task_id.to_string(),
                step_id: Some(step_id.clone()),
                step_no: None,
                agent_id: p.agent_id.clone().unwrap_or_default(),
                previous_agent: None,
                role_tag: p.role.clone(),
                step_title: p.title.clone(),
                source: p.source,
            })
        })
        .collect();
    let mut events = Vec::new();
    if !skipped_titles.is_empty() {
        // 被丢弃时还在跑的那几步点名（2026-12-26 批次06 反馈）：分派者拿到的是明确的「已停掉」，
        // 不是一句没有原因的「被系统中止」。
        let running_labels: Vec<String> = skipped
            .iter()
            .filter(|s| skipped_running.iter().any(|id| *id == s.id))
            .map(|s| format!("第 {} 步「{}」", s.position, s.title))
            .collect();
        events.push(NewEvent::new(
            task_id,
            None,
            "steps_skipped_by_replan",
            format!(
                "新方案不再包含这些步骤，已标记为跳过：{}{}",
                skipped_titles.join("、"),
                if running_labels.is_empty() {
                    String::new()
                } else {
                    format!(
                        "（其中{}正在执行，已停掉——已有产出保留）",
                        running_labels.join("、")
                    )
                }
            ),
            None,
            now,
        ));
    }
    // 受阻 / 停住的步骤归位重派：终态必须有着落，各记一条。
    if !redispatched_kept.is_empty() {
        events.push(NewEvent::new(
            task_id,
            None,
            "steps_redispatched_by_replan",
            format!(
                "这些步骤停着，新方案仍然要它们做，已重派回排队中：{}",
                redispatched_kept.join("、")
            ),
            None,
            now,
        ));
    }
    if !redispatched_rewritten.is_empty() {
        events.push(NewEvent::new(
            task_id,
            None,
            "steps_restarted_by_replan",
            format!(
                "这些步骤正在执行、新方案给它们标了 restart，已停下、带着新内容重来：{}",
                redispatched_rewritten.join("、")
            ),
            None,
            now,
        ));
    }
    // 在跑、内容有出入、没标 restart 的：不打断，新内容记在行上（2026-12-26 批次06 反馈）。
    if !kept_running.is_empty() {
        events.push(NewEvent::new(
            task_id,
            None,
            "steps_kept_running_by_replan",
            format!(
                "这些步骤正在执行、新方案改了它们的内容但没标 restart，不打断：新内容记在行上，这一轮收场后的下一次派发生效：{}",
                kept_running.join("、")
            ),
            None,
            now,
        ));
    }
    let mut summary = format!("方案已调整：新增 {} 步，改写 {rewritten} 步", fresh.len());
    if dropped > 0 {
        summary.push_str(&format!("，移除 {dropped} 个尚未开始的旧步骤"));
    }
    if !skipped_titles.is_empty() {
        summary.push_str(&format!("，不再保留 {} 步", skipped_titles.len()));
    }
    if !redispatched_kept.is_empty() {
        summary.push_str(&format!("，重派 {} 步", redispatched_kept.len()));
    }
    if !redispatched_rewritten.is_empty() {
        summary.push_str(&format!("，{} 步停下重来", redispatched_rewritten.len()));
    }
    if !kept_running.is_empty() {
        summary.push_str(&format!(
            "，{} 步在跑续跑（新内容记在行上）",
            kept_running.len()
        ));
    }
    if !redone.is_empty() {
        summary.push_str(&format!("，{} 步换执行者重做", redone.len()));
    }
    events.push(NewEvent::new(
        task_id,
        None,
        "replan_applied",
        summary.clone(),
        None,
        now,
    ));
    for (index, before, source) in redispatch_executor_before {
        if let Some(step) = redispatch.get(index) {
            if super::agent_dataset::dispatch_worth_recording(step.agent_id.as_deref()) {
                dispatch_records.push(super::agent_dataset::NewDispatchRecord {
                    task_id: task_id.to_string(),
                    step_id: Some(step.id.clone()),
                    step_no: Some(step.position),
                    agent_id: step.agent_id.clone().unwrap_or_default(),
                    previous_agent: before,
                    role_tag: step.role_tag.clone(),
                    step_title: step.title.clone(),
                    source,
                });
            }
        }
    }
    ReplanMerge {
        redone,
        dispatch_records,
        executor_changes: executor_before
            .into_iter()
            .filter_map(|(index, before, model_before, source)| {
                update
                    .get(index)
                    .cloned()
                    .map(|step| (step, before, model_before, source))
            })
            .collect(),
        insert,
        delete,
        update,
        redispatch,
        abort_running,
        changes_dropped,
        skipped,
        skipped_running,
        events,
        summary,
    }
}

/// 调整方案落地前的影响面（2026-12-26 批次06 反馈）：对着任务此刻的行干跑一遍 [`merge_replan`]，
/// 算出四个计数与要停掉的那几步——写进时间线回执；N > 0 时先交分派者确认（`dispatch.rs::run_dispatch`）
/// 才落地。口径（代定 E(需求3)-11）：**停掉** = 标 restart 停下重来的 + 被方案丢弃的（在跑，按 id 去重）；
/// **新建** = `insert`；**跳过** = `skipped`（未开始被丢弃的是删除，不计）；**原地改** = 排队中 / 就绪被改写的 +
/// 停着归位重派的 + 在跑续跑记新内容的。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(super) struct ReplanImpact {
    /// 将停掉的在跑步骤：「第 N 步「标题」」，按序号排。
    pub stop_running: Vec<String>,
    pub new: usize,
    pub skipped: usize,
    pub rewritten: usize,
}

impl ReplanImpact {
    /// 回执里那一句：「将停掉 N 个在跑的步骤（…）、新建 M 个、跳过 K 个、原地改 R 个」。
    pub fn summary(&self) -> String {
        let head = if self.stop_running.is_empty() {
            "不停掉任何在跑的步骤".to_string()
        } else {
            format!(
                "将停掉 {} 个在跑的步骤（{}）",
                self.stop_running.len(),
                self.stop_running.join("、")
            )
        };
        format!(
            "{head}、新建 {} 个、跳过 {} 个、原地改 {} 个",
            self.new, self.skipped, self.rewritten
        )
    }

    pub(super) fn data(&self) -> serde_json::Value {
        serde_json::json!({
            "stop_running": self.stop_running,
            "new": self.new,
            "skipped": self.skipped,
            "rewritten": self.rewritten,
        })
    }
}

/// 算一份校验过的方案落地前的影响面（见 [`ReplanImpact`]）。`steps` 是任务此刻的全部步骤。
pub(super) fn replan_impact(
    task_id: &str,
    steps: &[Step],
    plan: &[PlannedStep],
    now: i64,
) -> ReplanImpact {
    let latest_no = steps.iter().map(|s| s.batch_no).max().unwrap_or(1);
    let existing: Vec<Step> = steps
        .iter()
        .filter(|s| s.batch_no == latest_no)
        .cloned()
        .collect();
    let all_ids: Vec<String> = steps.iter().map(|s| s.id.clone()).collect();
    let next_position = steps.iter().map(|s| s.position).max().unwrap_or(0) + 1;
    let merged = merge_replan(
        task_id,
        &existing,
        plan,
        steps,
        &all_ids,
        next_position,
        now,
    );
    let mut stop_ids: Vec<&String> = merged.abort_running.iter().collect();
    for id in &merged.skipped_running {
        if !stop_ids.contains(&id) {
            stop_ids.push(id);
        }
    }
    let mut stop_running: Vec<(u32, String)> = stop_ids
        .into_iter()
        .filter_map(|id| steps.iter().find(|s| &s.id == id))
        .map(|s| (s.position, format!("第 {} 步「{}」", s.position, s.title)))
        .collect();
    stop_running.sort();
    ReplanImpact {
        stop_running: stop_running.into_iter().map(|(_, label)| label).collect(),
        new: merged.insert.len(),
        skipped: merged.skipped.len(),
        rewritten: merged.update.len() + merged.redispatch.len() - merged.abort_running.len(),
    }
}

/// 方案里的每一条依赖都对得上（2026-12-26 批次06 反馈）：要么是本方案里的 id（新步骤或保留的），要么对得上
/// 任务里已有的一步（最新批次的按方案 id / 完整 id，前面批次的按完整 id——校验层就是这么写的）。
/// 对不上整份退回，**点名是哪一步的哪一条**；校验层（出方案的重试循环）与落地事务里各查一道，
/// 以前换算落空静默变空串的「收口步骤带着空依赖开不了」不再发生。
pub(super) fn check_replan_refs(
    task_id: &str,
    existing: &[Step],
    all_steps: &[Step],
    plan: &[PlannedStep],
) -> Result<(), String> {
    let plan_ids: HashSet<&str> = plan.iter().map(|p| p.id.as_str()).collect();
    for p in plan {
        for dep in &p.depends_on {
            let dep = dep.trim();
            if plan_ids.contains(dep) {
                continue;
            }
            if find_step_by_plan_ref(existing, task_id, dep).is_some() {
                continue;
            }
            if all_steps.iter().any(|s| s.id == dep) {
                continue;
            }
            return Err(format!(
                "步骤「{}」依赖的「{}」对不上任务里的任何一步：不是本方案里的 id，也不是任务里已有步骤的 id / 序号；保留的步骤 id 写它的方案 id，依赖写本方案里的 id 或已有步骤的方案 id / 序号",
                p.id, dep
            ));
        }
    }
    Ok(())
}

/// 改写方案落地的全部结果（[`replan_landing`]）：事务里要写的几份，和落库之后要做副作用的那几份。
pub(super) struct ReplanLanding {
    /// 落库后的任务行。
    pub(super) stored: Task,
    /// 新插入的步骤（新增）。
    pub(super) insert: Vec<Step>,
    /// 删除的旧行。
    pub(super) delete: Vec<String>,
    /// 整行覆盖的旧行：原地更新的、标为跳过的、换执行者重做后的。
    pub(super) overwritten: Vec<Step>,
    /// 只改编号的行（02 第 5 条：删掉一位后面的补上空位；行本身没别的变化，不整行覆盖）。
    pub(super) reposition: Vec<(String, u32)>,
    /// 和方案在同一个事务里落地的全部时间线。
    pub(super) events: Vec<NewEvent>,
    /// 记一版方案修订（v0.10.2 需求15，02 第 7 条）：reason 是这次的调整要求，摘要用合并结果的
    /// 那一句，快照是整个任务重排后的完整方案。
    pub(super) revision: Option<super::plan_revisions::NewPlanRevision>,
    /// 换执行者重做的步骤：(落库前的旧行, 重做后的新行)。
    pub(super) redone: Vec<(Step, Step)>,
    /// 被标跳过时仍在执行的步骤（落库之后要先中止）。
    pub(super) skipped_running: Vec<String>,
    /// 重派里在跑的那几步：落库之后要先中止那一轮。
    pub(super) abort_running: Vec<String>,
    /// 被标为跳过的步骤 id。
    pub(super) skipped_ids: Vec<String>,
    /// 数据集要记的几笔分派（v0.10.3 需求1）：落地成功之后写台账。
    pub(super) dispatch_records: Vec<super::agent_dataset::NewDispatchRecord>,
}

/// 改写方案落地（v0.10.1 需求4 评审修复，D-P2-15）：按步骤**此刻**的样子并方案，算出任务状态、要写的行
/// 和时间线。规则见 `CommandCenterService::apply_replan`。`steps` 是这个任务此刻的全部步骤（在落地的
/// 事务里读出来的，不是出方案之前的那份快照）；`agent_name` 把智能体号换成给人看的名字（时间线用）。
/// 方案里的依赖对着此刻的行对不上（[`check_replan_refs`]，2026-12-26 批次06 反馈）→ `Err` 点名是哪一条，
/// 什么都不写。
pub(super) fn replan_landing(
    task: &Task,
    steps: &[Step],
    plan: &[PlannedStep],
    record: Option<&serde_json::Value>,
    now: i64,
    agent_name: &dyn Fn(&str) -> String,
) -> Result<ReplanLanding, String> {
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
    // 落地前对着此刻的行再查一道依赖（校验层查过一次，那是对着出方案前的快照）。
    check_replan_refs(&task.id, &existing, steps, plan)?;
    let ReplanMerge {
        insert,
        delete,
        update,
        skipped,
        skipped_running,
        redispatch,
        abort_running,
        changes_dropped,
        events,
        executor_changes,
        redone,
        summary,
        dispatch_records: mut merge_records,
    } = merge_replan(
        &task.id,
        &existing,
        plan,
        steps,
        &all_ids,
        next_position,
        now,
    );
    // 全任务的最终清单（修订记录的快照、编号重排都按它）：最新批次换成并方案后的样子——
    // 原地更新的用新行、跳过的带着新状态、删掉的不在；别的批次原样；新步骤接在后面。
    let landed_row = |e: &Step| -> Step {
        if let Some(next) = update.iter().find(|next| next.id == e.id) {
            return next.clone();
        }
        if let Some(next) = redispatch.iter().find(|next| next.id == e.id) {
            return next.clone();
        }
        if let Some((_, after)) = redone.iter().find(|(before, _)| before.id == e.id) {
            return after.clone();
        }
        if let Some(settled) = skipped.iter().find(|s| s.id == e.id) {
            return settled.clone();
        }
        e.clone()
    };
    let mut final_steps: Vec<Step> = steps
        .iter()
        .filter(|e| !delete.contains(&e.id))
        .map(|e| {
            if e.batch_no == latest_no {
                landed_row(e)
            } else {
                e.clone()
            }
        })
        .collect();
    final_steps.extend(insert.iter().cloned());
    // 编号重排成连续的 1 … N（02 第 5 条）：没改的步骤号不动，删掉一位后面的补上。
    let moved = renumber(&mut final_steps);
    let position_of: HashMap<&str, u32> = final_steps
        .iter()
        .map(|s| (s.id.as_str(), s.position))
        .collect();
    let mut insert = insert;
    for step in &mut insert {
        if let Some(position) = position_of.get(step.id.as_str()) {
            step.position = *position;
        }
    }
    let mut update = update;
    for step in &mut update {
        if let Some(position) = position_of.get(step.id.as_str()) {
            step.position = *position;
        }
    }
    let mut skipped = skipped;
    for step in &mut skipped {
        if let Some(position) = position_of.get(step.id.as_str()) {
            step.position = *position;
        }
    }
    let mut redispatch = redispatch;
    for step in &mut redispatch {
        if let Some(position) = position_of.get(step.id.as_str()) {
            step.position = *position;
        }
    }
    let mut redone = redone;
    for (_, after) in &mut redone {
        if let Some(position) = position_of.get(after.id.as_str()) {
            after.position = *position;
        }
    }
    // 整行要写的行动过编号的随行走；其余（包括前面批次里只是编号变了的）只改 position 这一列。
    let landed_ids: HashSet<&str> = insert
        .iter()
        .chain(update.iter())
        .chain(skipped.iter())
        .chain(redispatch.iter())
        .chain(redone.iter().map(|(_, after)| after))
        .map(|s| s.id.as_str())
        .collect();
    let reposition: Vec<(String, u32)> = moved
        .into_iter()
        .filter(|(id, _)| !landed_ids.contains(id.as_str()))
        .collect();
    // 摘要 / 状态仍只看最新批次的步骤（重新分派只动最新批次）。
    let latest_steps: Vec<Step> = final_steps
        .iter()
        .filter(|s| s.batch_no == latest_no)
        .cloned()
        .collect();
    let mut next = task.clone();
    next.plan_summary = Some(plan_summary(&latest_steps));
    // 调整后的方案要不要回「方案待确认」看审批档（v0.10.2 需求15，02 第 4 节的规则表，D1）：
    // 全托管、智能审核的落地就接着跑（新方案里还有没开始的步骤时也一样）；人工审核的、分步指定的、
    // 还有第一次的确认欠着的照旧回。已经在跑的照常跑。
    let queued = latest_steps
        .iter()
        .filter(|s| s.status == StepStatus::Queued)
        .count();
    next.status = super::confirm::status_after_plan(
        super::confirm::confirm_after_adjustment(&next),
        &latest_steps,
        true,
    );
    next.updated_at = now;
    let mut all_events = events;
    // 沿用会话的步骤各记一句开头（v0.10.3 需求10）：新增的、以及原地更新里新写了沿用的。
    let mut newly_inherited: Vec<Step> = insert
        .iter()
        .filter(|step| step.session_from.is_some())
        .cloned()
        .collect();
    for step in update
        .iter()
        .filter(|step| step.session_from.is_some())
        .filter(|step| {
            steps
                .iter()
                .find(|old| old.id == step.id)
                .is_some_and(|old| old.session_from != step.session_from)
        })
    {
        newly_inherited.push(step.clone());
    }
    all_events.extend(session_inherit_events(&newly_inherited, steps));
    // 已经停下或做完又没标 redo 的步骤原样保留：新方案里对它们写了的改动没有采用——
    // 明说，不静默（口径与合并在同一份，`merge_replan` 算好带回来）。
    if !changes_dropped.is_empty() {
        all_events.push(NewEvent::new(
            &task.id,
            None,
            "replan_changes_dropped",
            format!(
                "这些步骤已经完成或失败，新方案里对它们的改动没有采用：{}",
                changes_dropped.join("、")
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
    // 真的换了人的，数据集也各记一笔（v0.10.3 需求1，来源按新方案写的）。
    // 主智能体按用户的要求改了哪一步的执行者 / 模型：各记一条时间线（v0.10.1 需求4 S9；模型
    // 是 2026-12-24 批次02 反馈加进来的），和方案在同一个事务里落地。「改之前的」取的是这一步此刻的
    // 执行者与模型——出方案期间人在面板上改过，就从改过的那个算起。真的换了人的，数据集也各记一笔
    // （v0.10.3 需求1，来源按新方案写的）；只改了模型的不记台账（人没换）。
    for (step, before, model_before, source) in &executor_changes {
        let agent_changed = step.agent_id != *before;
        let model_changed = step.own_model_ref() != *model_before;
        if agent_changed && super::agent_dataset::dispatch_worth_recording(step.agent_id.as_deref())
        {
            merge_records.push(super::agent_dataset::NewDispatchRecord {
                task_id: step.task_id.clone(),
                step_id: Some(step.id.clone()),
                step_no: Some(step.position),
                agent_id: step.agent_id.clone().unwrap_or_default(),
                previous_agent: before.clone(),
                role_tag: step.role_tag.clone(),
                step_title: step.title.clone(),
                source: *source,
            });
        }
        let data = serde_json::json!({
            "step_id": step.id,
            "agent_id": step.agent_id,
            "provider": step.provider,
            "model": step.model,
        });
        if agent_changed {
            let mut text = super::step_agent::executor_change_text(
                step,
                before.as_deref(),
                step.agent_id.as_deref(),
                &next,
                agent_name,
                true,
            );
            // 执行者与模型都动的合一条：执行者变化句后面接「模型用 …」（与 set_step_agent 同款）。
            if model_changed {
                if let Some(model) = step.own_model_ref() {
                    text.push_str(&format!("，模型用「{} · {}」", model.provider, model.model));
                }
            }
            all_events.push(NewEvent::new(
                &step.task_id,
                Some(&step.id),
                super::step_agent::STEP_AGENT_CHANGED_EVENT,
                text,
                Some(data),
                now,
            ));
        } else if model_changed {
            // 只改了模型：单独一条「模型用 …」。
            let Some(model) = step.own_model_ref() else {
                continue;
            };
            all_events.push(NewEvent::new(
                &step.task_id,
                Some(&step.id),
                super::step_agent::STEP_MODEL_SET_EVENT,
                format!(
                    "{}的模型用「{} · {}」",
                    step.label(),
                    model.provider,
                    model.model
                ),
                Some(data),
                now,
            ));
        }
    }
    // 新插入的步骤里带模型的各记一句「模型用 …」（2026-12-24 批次02 反馈），
    // 与「沿用会话」那句并排。
    all_events.extend(model_set_events(&insert));
    // 整行覆盖：原地更新的、标为跳过的、重做后的、重派 / 停下重来的（编号都换成了重排后的）。
    let overwritten: Vec<Step> = update
        .iter()
        .cloned()
        .chain(skipped.iter().cloned())
        .chain(redone.iter().map(|(_, after)| after.clone()))
        .chain(redispatch.iter().cloned())
        .collect();
    let skipped_ids: Vec<String> = skipped.iter().map(|s| s.id.clone()).collect();
    // 记一版方案修订（v0.10.2 需求15，02 第 7 条）：reason 是这次的调整要求，快照是整个任务
    // 重排后的完整方案（前面的批次也在里面）。
    let revision = super::plan_revisions::NewPlanRevision {
        source: super::plan_revisions::SOURCE_LEAD_REPLAN,
        actor: super::plan_revisions::ACTOR_LEAD,
        reason: record
            .and_then(|value| value.get("reason"))
            .and_then(serde_json::Value::as_str)
            .map(str::to_string),
        summary,
        plan_json: super::plan_revisions::plan_snapshot_json(&final_steps),
        settings_json: None,
    };
    Ok(ReplanLanding {
        stored: next,
        insert,
        delete,
        overwritten,
        reposition,
        events: all_events,
        revision: Some(revision),
        redone,
        skipped_running,
        abort_running,
        skipped_ids,
        dispatch_records: merge_records,
    })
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
