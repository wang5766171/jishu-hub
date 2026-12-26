//! v0.10.0 需求2：任务指挥台——引擎请模型做事的话术拼装（分派者各轮考卷、执行者
//! 各轮指令、步骤附注、补话回执）。
//!
//! 话术正文都在 `resources/prompts/task-*.md`（登记见 `agent::internal_prompts`），
//! 由 `prompt_render::render` 统一「先裁片段、后填占位符」拼装；这里留下的是薄入口
//! （考卷三合一 / 复核 / 审批三合一 / 执行者两族）与取料函数（拼动态数据行）。
//! 成对的变体（调工具 / 写动作块、统一 / 分步指定、六种附注、三种补话回执）住在同一份
//! 话术里，各留一个裁剪片段。
//!
//! 执行者提示词的关键约定：执行者只做**一个步骤**，看不到分派者的对话；结束时上报结果。
//! 上报有两个来处（2026-12-10 反馈第 5 条）：运行时带工具的执行者（今天只有内置 jishu agent）
//! 调 `jishu_step_result` 工具（接入层按能力位告诉引擎走哪套措辞，见 `StepReport`）；其它智能体回复
//! 最后一行是
//! `STEP_RESULT: done` 或 `STEP_RESULT: blocked — <原因>`（工具报不成时内置 agent 也按它兜底）。
//! 分派者决定不复核这一步时、或复核不可用时，引擎就按这两个来处收场（见 `parse_step_marker`）。
//!
//! 模型回话的解析与方案校验在 `reply_parse.rs`（名字从本模块原路径转出，调用点不用改）。
//!
//! 任务批次的提示词（安排一批时给分派者的「前面的批次」、给第 2 批起执行者的「前情」）
//! 在 `batch_prompts.rs`；这里的公共段渲染对它开放。

use super::batches::BatchRecord;
use super::model::*;
use super::prompt_render::render;
use crate::agent::internal_prompts;

/// 给模型的请求内容最多带这么多字符（工具参数可能很大）。
const PAYLOAD_CHARS: usize = 3000;
/// 复核时最多带这么多字符的执行者回复。
const OUTPUT_CHARS: usize = 6000;
/// 给模型的步骤指令最多带这么多字符。
const INSTRUCTION_CHARS: usize = 1500;

/// 无裁剪、无占位符的整段（拆分要求、方案 JSON 样例这类纯固定段）。
pub(super) fn plain_seg(prompt: &'static internal_prompts::VersionedPrompt) -> String {
    render(prompt, &[], &[])
}

/// 【Worktree 模式】那一段（v0.10.2 需求16，02 第 2.4 节，E30）：任务开了 Worktree 模式时，
/// 给主智能体的每一份话术（三种考卷、人在主会话里说话的说明块）都带；没开的一处都不带。
pub(super) fn worktree_mode_seg(integration_branch: &str) -> String {
    render(
        &internal_prompts::PROMPT_TASK_WORKTREE,
        &[],
        &[("integration_branch", integration_branch)],
    )
}

/// 【拆分要求】（v0.10.2 需求16 起带 `worktree` 裁剪片段：开了模式的任务多一条划树的规则）。
pub(super) fn split_rules_seg(worktree: bool) -> String {
    render(
        &internal_prompts::PROMPT_TASK_SPLIT_RULES,
        &[("worktree", worktree)],
        &[],
    )
}

/// 方案 JSON 样例那一行（v0.10.2 需求16 起：开了模式的任务，样例里多一个 `worktree` 字段）。
pub(super) fn plan_format_seg(worktree: bool) -> String {
    render(
        &internal_prompts::PROMPT_TASK_PLAN_FORMAT,
        &[("worktree", worktree), ("plain", !worktree)],
        &[],
    )
}

/// 补一句话的回执有三种结果，住同一份话术（`task-receipt-instruct`）、留一个裁剪片段。
/// 渲染后去掉尾随空白——文件末尾的换行不是内容。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum InstructReceipt {
    /// 话送到了执行者那里（`{{position}}`、`{{title}}`）。
    Ok,
    /// 任务里没有这一步（`{{step}}`、`{{steps}}`）。
    Missing,
    /// 话没送到（`{{position}}`、`{{title}}`、`{{reason}}`）。
    Failed,
}

/// 主智能体交来「给某一步补一句话」时回给它的那一句：照实际结果说，渲染后去掉尾随空白。
pub(super) fn instruct_receipt(kind: InstructReceipt, fills: &[(&str, &str)]) -> String {
    render(
        &internal_prompts::PROMPT_TASK_RECEIPT_INSTRUCT,
        &[
            ("ok", kind == InstructReceipt::Ok),
            ("missing", kind == InstructReceipt::Missing),
            ("failed", kind == InstructReceipt::Failed),
        ],
        fills,
    )
    .trim_end()
    .to_string()
}

/// 九个调度动作（v0.10.2 需求15 批次02）的回执有做成 / 没做成两种结果，住同一份话术
/// （`task-receipt-schedule`）、留一个裁剪片段。做成那句的 `{{result}}` 是执行体按动作拼的
/// （哪一步、现在怎么样）；没做成那句的 `{{reason}}` 是守卫说的人话原因。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ScheduleReceipt {
    /// 做成了（`{{result}}`）。
    Ok,
    /// 没做成（`{{reason}}`）。
    Failed,
}

/// 主智能体交来九个调度动作之一时回给它的那一句：照实际结果说，渲染后去掉尾随空白。
pub(super) fn schedule_receipt(kind: ScheduleReceipt, fills: &[(&str, &str)]) -> String {
    render(
        &internal_prompts::PROMPT_TASK_RECEIPT_SCHEDULE,
        &[
            ("ok", kind == ScheduleReceipt::Ok),
            ("failed", kind == ScheduleReceipt::Failed),
        ],
        fills,
    )
    .trim_end()
    .to_string()
}

/// 执行者步骤指令的附注有四种情形，住同一份话术（`task-notes`）、留一个裁剪片段。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoteKind {
    /// 上一次发送没有成功启动，这是自动重试。
    Retry,
    /// 重新执行一个已经有会话的步骤。
    Resume,
    /// 换执行者重做，用户说了不满意哪里（`reason`）。
    Redo,
    /// 换执行者重做，用户没说不满意哪里。
    RedoNoReason,
}

/// 步骤指令的附注那一句。只认得出附注是哪一种的调用方用这个；换人重做要带原因，见 [`note_seg_with`]。
pub(super) fn note_seg(kind: NoteKind) -> String {
    note_seg_with(kind, "")
}

/// [`note_seg`] 的本体：`reason` 只有换人重做（用户说了不满意哪里）用得上。
pub(super) fn note_seg_with(kind: NoteKind, reason: &str) -> String {
    render(
        &internal_prompts::PROMPT_TASK_NOTES,
        &[
            ("retry", kind == NoteKind::Retry),
            ("resume", kind == NoteKind::Resume),
            ("inherit", false),
            ("redo", kind == NoteKind::Redo),
            ("redo_no_reason", kind == NoteKind::RedoNoReason),
            // 树脏时另走 [`dirty_tree_seg`] 叠在附注后面：这里一律不带它。
            ("dirty_tree", false),
        ],
        &[("reason", reason)],
    )
    .trim_end()
    .to_string()
}

/// 工作树里有上一次留下的没提交的改动时多带的那一句（v0.10.2 需求16，02 第 2.2 节「重派复用」）：
/// 和四种情形的附注**叠着用**（重派 / 恢复 / 重试的附注照旧，这句接在后面），所以单独渲染。
pub(super) fn dirty_tree_seg() -> String {
    render(
        &internal_prompts::PROMPT_TASK_NOTES,
        &[
            ("retry", false),
            ("resume", false),
            ("inherit", false),
            ("redo", false),
            ("redo_no_reason", false),
            ("dirty_tree", true),
        ],
        &[],
    )
    .trim()
    .to_string()
}

/// 沿用会话的第一轮附注（v0.10.3 需求10）：告诉执行者这个会话之前做的是哪一步、
/// 现在是新的一步接着做——不是「上一轮没做完」。单独渲染：其它附注不用这些占位符。
pub(super) fn inherit_note_seg(prev_position: u32, prev_title: &str, title: &str) -> String {
    render(
        &internal_prompts::PROMPT_TASK_NOTES,
        &[
            ("retry", false),
            ("resume", false),
            ("inherit", true),
            ("redo", false),
            ("redo_no_reason", false),
            ("dirty_tree", false),
        ],
        &[
            ("prev_position", prev_position.to_string().as_str()),
            ("prev_title", prev_title),
            ("title", title),
        ],
    )
    .trim_end()
    .to_string()
}

/// 把「树是脏的」那一句接到附注后面（v0.10.2 需求16）：已有附注就换行接上，没有（第一次
/// 派发就撞上复用的脏树）就只带这一句。引擎经这里组附注，对照样本也经这里，不各拼各的。
pub(super) fn append_dirty_tree(note: &str) -> String {
    if note.is_empty() {
        dirty_tree_seg()
    } else {
        format!("{note}\n{}", dirty_tree_seg())
    }
}

/// 「只输出一个 JSON 对象…」那一句（分派者各轮考卷的开头；处置考卷在 `handle.rs` 也用）。
pub(super) fn json_only_seg() -> String {
    plain_seg(&internal_prompts::PROMPT_TASK_JSON_ONLY)
}

/// 【任务目标】【验收标准】块；验收标准未填时用「（未填写）」那一行（模板里的互斥片段）。
pub(super) fn goal_seg(goal: &str, acceptance: Option<&str>) -> String {
    let goal = goal.trim();
    let acceptance = acceptance.map(str::trim).unwrap_or_default();
    render(
        &internal_prompts::PROMPT_TASK_GOAL,
        &[
            ("filled", !acceptance.is_empty()),
            ("blank", acceptance.is_empty()),
        ],
        &[("goal", goal), ("acceptance", acceptance)],
    )
}

// ── 拆步 / 改写方案 ──────────────────────────────────────────────────────

/// 清单里落在用户限定范围内的项目；范围为空 = 全部。
pub fn projects_in_scope<'a>(
    projects: &'a [KnownProject],
    scope: &[String],
) -> Vec<&'a KnownProject> {
    if scope.is_empty() {
        return projects.iter().collect();
    }
    let scope: Vec<String> = scope.iter().map(|p| normalize_path(p)).collect();
    projects
        .iter()
        .filter(|p| scope.contains(&normalize_path(&p.path)))
        .collect()
}

/// 没限定范围时考卷里最多再列几个「最近用过的」项目（v0.10.2 需求15，02 第 7 节）。
pub const EXAM_PROJECTS_CAP: usize = 30;

/// 没限定范围时考卷里列哪些项目（02 第 7 节）：这个任务**已经用到的**优先，加上 `known` 里
/// 排前面的最多 [`EXAM_PROJECTS_CAP`] 个——`known` 建任务那一刻就按最近活跃排（登记簿扫描
/// 的顺序），「排前面」就是「最近用过的」。其余不列。返回（要列的， 没列出来的个数）。
pub fn capped_projects(
    known: &[KnownProject],
    used: &[String],
    cap: usize,
) -> (Vec<KnownProject>, usize) {
    let mut picked: Vec<KnownProject> = Vec::new();
    let mut recent: Vec<KnownProject> = Vec::new();
    for project in known {
        if used
            .iter()
            .any(|u| normalize_path(u) == normalize_path(&project.path))
        {
            picked.push(project.clone());
        } else {
            recent.push(project.clone());
        }
    }
    let omitted = recent.len().saturating_sub(cap);
    picked.extend(recent.into_iter().take(cap));
    (picked, omitted)
}

/// 「可用项目」清单。没限定范围时末尾说明：清单外的目录写完整路径也行，本机真实存在的目录会自动登记
/// 成项目（v0.10.0 装包后第七轮反馈第 3 条，用户裁决：「自动登记」）。限定了范围（`locked`）的任务不登记，
/// 也就不说这句。`omitted` 是没限定范围时清单里**没有**列出来的项目数（02 第 7 节的上限），大于 0
/// 时末尾再说一句「另有 M 个项目没有列出」。
pub(super) fn projects_seg(projects: &[KnownProject], omitted: usize, locked: bool) -> String {
    // 空清单那一行不是成段话术，仍在这里拼（模板只管两种标题句、自动登记句与「另有」句）。
    let lines = if projects.is_empty() {
        "（没有可用的项目）".to_string()
    } else {
        projects
            .iter()
            .map(|p| format!("{} — {}\n", p.name, p.path))
            .collect()
    };
    render(
        &internal_prompts::PROMPT_TASK_PROJECTS,
        &[
            ("locked", locked),
            ("unlocked", !locked),
            ("auto_register", !locked && !projects.is_empty()),
            ("capped", !locked && omitted > 0),
        ],
        &[
            ("project_lines", lines.as_str()),
            ("omitted_count", &omitted.to_string()),
        ],
    )
}

/// 提示词里「执行智能体」那一节（v0.10.3 需求1）：**执行者由主智能体自己配**，四级顺序
/// （你点名的 → 你以前说的 → 按推荐 → 默认）。`recommendations` 是【执行者推荐】段
/// （[`agent_recommendations_seg`] 渲染好的整段，空的整段不带）。
pub(super) fn agents_seg(
    default_executor: &str,
    known_agents: &[String],
    recommendations: &str,
) -> String {
    let others = other_agents(default_executor, known_agents);
    let others = others.join("、");
    render(
        &internal_prompts::PROMPT_TASK_AGENTS,
        &[
            ("has_others", !others.is_empty()),
            ("no_others", others.is_empty()),
        ],
        &[
            ("default_executor", default_executor),
            ("others", others.as_str()),
        ],
    ) + recommendations
}

/// 【执行者推荐】段（v0.10.3 需求1，确认15）：`lines` 是数据行（[`super::agent_dataset::recommendation_lines`]
/// 拼的），空的整段不带。考卷与对话里出方案的材料共用这一份。
pub(super) fn agent_recommendations_seg(lines: &str) -> String {
    render(
        &internal_prompts::PROMPT_TASK_AGENT_RECOMMENDATIONS,
        &[("has_recommendations", !lines.trim().is_empty())],
        &[("recommendation_lines", lines)],
    )
}

/// 默认执行者之外、可以写进方案 `agent` 的执行智能体 id（[`agents_seg`] 和对话里出方案的材料
/// `command_center::talk::plan_brief_block` 共用这一份判定，不抄两份）。
pub(super) fn other_agents<'a>(default_executor: &str, known_agents: &'a [String]) -> Vec<&'a str> {
    known_agents
        .iter()
        .map(String::as_str)
        .filter(|a| !a.is_empty() && *a != default_executor)
        .collect()
}

/// 「当前方案」里一步的执行者（v0.10.1 需求4 T2）：指定了的写它的 id（分派者要原样写回），没写的标明是默认。
pub(super) fn step_executor_note(step: &Step, default_executor: &str) -> String {
    match step
        .agent_id
        .as_deref()
        .map(str::trim)
        .filter(|a| !a.is_empty())
    {
        Some(agent) => format!("执行者：{agent}"),
        None => format!("执行者：默认（{default_executor}）"),
    }
}

// ── 分派者考卷（首次出方案 / 调整方案 / 安排下一批）：三种拼法同构，一个入口 ──

/// 哪一种考卷。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExamKind {
    /// 新任务：把任务目标拆成步骤（v0.10.0 需求2）。
    Initial,
    /// 用户要求调整方案（重新分派）。
    Replan,
    /// 安排下一批（v0.10.0 任务批次）。
    Batch,
}

/// 三种考卷共用的一槽参数（哪种用哪样，见 [`dispatcher_exam`]）。`corrective` 是上一次
/// 输出无效时的纠正说明（模板里按有没有这一段裁剪）。
pub struct ExamArgs<'a> {
    pub goal: &'a str,
    pub acceptance: Option<&'a str>,
    /// 任务 id（replan 用，2026-12-26 批次06 反馈）：【当前方案】每步列的是方案 id（`plan_id_of` 要它）。
    pub task_id: &'a str,
    /// 用户这次的要求 / 对这一批的要求（replan、batch 用）。
    pub instruction: &'a str,
    /// 现在的方案（replan 用；空 = 还没有任何步骤）。
    pub current: &'a [Step],
    /// 这一批之前的各批（batch 用）。
    pub history: &'a [BatchRecord<'a>],
    pub projects: &'a [KnownProject],
    pub projects_locked: bool,
    /// 没限定范围时清单里没有列出来的项目数（02 第 7 节的上限）：大于 0 时【可用项目】末尾
    /// 说一句「另有 M 个项目没有列出」。
    pub projects_omitted: usize,
    pub default_executor: &'a str,
    /// 【执行者推荐】段（v0.10.3 需求1）渲染好的整段；空 = 没有可推荐的、整段不带。
    pub recommendations: &'a str,
    pub known_agents: &'a [String],
    pub corrective: Option<&'a str>,
    /// 【自你上次看过以后】渲染好的整段（v0.10.2 需求15 批次02，02 的 14.1）：调整方案 /
    /// 安排下一批的考卷带；空 = 不带（首次出方案还没有「上次」）。
    pub since_seen: &'a str,
    /// 任务开了 Worktree 模式（v0.10.2 需求16，E30）：考卷带上【Worktree 模式】那一段、拆分要求
    /// 多一条划树的规则、输出格式样例带 `worktree` 字段；没开的一处都不带（和从前逐字相同）。
    pub worktree: bool,
    /// 集成分支（Worktree 模式开着才有意义）：步骤的树从它拉、做完合回它。
    pub integration_branch: &'a str,
}

/// 请分派者出考卷的提示词：按 [`ExamKind`] 选整卷模板（`task-dispatch` / `task-replan` /
/// `task-batch`），公共段（JSON 约定、任务目标、可用项目、执行智能体、拆分要求、输出格式）
/// 先渲染成段再填进去；纠正说明与「还没有任何步骤」是模板里的裁剪片段。
pub fn dispatcher_exam(kind: ExamKind, args: &ExamArgs<'_>) -> String {
    let json_only = json_only_seg();
    let goal = goal_seg(args.goal, args.acceptance);
    let projects = projects_seg(args.projects, args.projects_omitted, args.projects_locked);
    let agents = agents_seg(
        args.default_executor,
        args.known_agents,
        args.recommendations,
    );
    let split_rules = split_rules_seg(args.worktree);
    let plan_format = plan_format_seg(args.worktree);
    let worktree = if args.worktree {
        worktree_mode_seg(args.integration_branch)
    } else {
        String::new()
    };
    let instruction = args.instruction.trim();
    let current_plan = current_plan_lines(args.current, args.default_executor, args.task_id);
    let history = super::batch_prompts::history_lines(args.history);
    let reason = args.corrective.unwrap_or_default();
    // 裁剪顺序有讲究：输出格式的两个互斥片段先裁，`corrective` 最后——`{{/plain_format}}` 贴着
    // `{{#corrective}}`，先裁 corrective 会把「空行 +【注意】」的那个换行挪到片段闭合标记后面，
    // 触发「内容已以换行收尾、后面这个是多余的」被吃掉，与旧版对照少一个空行。
    let mut clips = vec![
        ("worktree_format", args.worktree),
        ("plain_format", !args.worktree),
        ("corrective", args.corrective.is_some()),
    ];
    let mut fills: Vec<(&str, &str)> = vec![
        ("json_only", json_only.as_str()),
        ("goal", goal.as_str()),
        ("projects", projects.as_str()),
        ("agents", agents.as_str()),
        ("worktree", worktree.as_str()),
    ];
    match kind {
        ExamKind::Initial => {
            fills.push(("split_rules", split_rules.as_str()));
            fills.push(("plan_format", plan_format.as_str()));
        }
        ExamKind::Replan => {
            clips.push(("no_steps", args.current.is_empty()));
            fills.push(("instruction", instruction));
            fills.push(("current_plan", current_plan.as_str()));
            fills.push(("since_seen", args.since_seen));
        }
        ExamKind::Batch => {
            fills.push(("instruction", instruction));
            fills.push(("history", history.as_str()));
            fills.push(("since_seen", args.since_seen));
        }
    }
    if args.corrective.is_some() {
        fills.push(("reason", reason));
    }
    let prompt = match kind {
        ExamKind::Initial => &internal_prompts::PROMPT_TASK_DISPATCH,
        ExamKind::Replan => &internal_prompts::PROMPT_TASK_REPLAN,
        ExamKind::Batch => &internal_prompts::PROMPT_TASK_BATCH,
    };
    render(prompt, &clips, &fills)
}

/// 调整方案落地前的影响面确认考卷（v0.10.3 需求3 批次06 反馈）：校验通过的调整方案会停掉正在执行的步骤时，
/// 落地前先交分派者核对——四个计数（`impact`，[`super::plan_build::ReplanImpact::summary`]）、要停掉的在跑步骤
/// 名单（有才带）、答 land / drop。审批档同款的确认门（引擎出考卷、分派者答一个 JSON 决定）。
pub fn replan_confirm_prompt(instruction: &str, impact: &str, stop_running: &[String]) -> String {
    let json_only = json_only_seg();
    render(
        &internal_prompts::PROMPT_TASK_REPLAN_CONFIRM,
        &[("stop_running", !stop_running.is_empty())],
        &[
            ("json_only", json_only.as_str()),
            ("instruction", instruction.trim()),
            ("impact", impact),
            ("stop_running", &stop_running.join("、")),
        ],
    )
}

/// 「当前方案」的步骤行（replan 考卷的 `{{current_plan}}`）：每步一行 `方案 id「标题」 状态：…`。
/// 写出现在的执行者（[`step_executor_note`]，v0.10.1 需求4 T2）：用户叫它换执行者时，它看得到、
/// 也写得回（v0.10.3 起每个任务都写——执行者方式没了）。
///
/// 列的是**方案 id**（短 id，`s5` / `b2-s5`；2026-12-26 需求3 批次06 反馈）：以前列完整行 id，分派者照抄
/// 回去引擎对不上号（对号只认方案 id）——在跑的步骤被重建、旧行标跳过。现在考卷给的就是它该写回去的 id；
/// 引擎两头都认（`reply_parse::find_step_by_plan_ref`），写完整 id 也对得上。
fn current_plan_lines(current: &[Step], default_executor: &str, task_id: &str) -> String {
    current
        .iter()
        .map(|step| {
            let plan_id = super::reply_parse::plan_id_of(step, task_id).unwrap_or(step.id.as_str());
            // 这一步的会话有多长（v0.10.3 需求10）：带会话号的写「已跑 N 轮」，超了加一句长会话
            // 提示——提示不强制，分派者据此判断沿用值不值得。
            let turns_note = match step
                .session_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                None => String::new(),
                Some(_) => {
                    let turns = step.attempt + step.rework_rounds;
                    if turns >= super::batch_prompts::LONG_SESSION_TURNS {
                        format!("；已跑 {turns} 轮；{}", long_session_hint_seg())
                    } else {
                        format!("；已跑 {turns} 轮")
                    }
                }
            };
            format!(
                "第 {} 步 {}「{}」 状态：{}；项目：{}{turns_note}；{}{}\n",
                step.position,
                plan_id,
                step.title,
                step.status.label(),
                step.project_path,
                step_executor_note(step, default_executor),
                step.result_summary
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .map(|s| format!("；产出：{}", truncate_chars(s, 200)))
                    .unwrap_or_default()
            )
        })
        .collect()
}

// ── 复核 ────────────────────────────────────────────────────────────────

/// 复核一个步骤的执行结果。**要不要复核由分派者自己决定**（v0.10.0 一页纸批注第 4 条，
/// 用户：「改成分派者智能体自行决定是否需要复核，给他足够的自由度，不用过多约束，不要强制
/// 让其复核或不复核」）：它可以给结论，也可以回 `skip`——不复核，直接采信执行者自己给的结果。
/// 执行者报结果有两种方式（2026-12-10 反馈第 5 条：内置 jishu agent 用 jishu_step_result 工具，
/// 其它智能体在回复最后一行写 STEP_RESULT 行），分派者可能是任何一家，措辞两种都认。这里只约定
/// 答法的形状（引擎要解析），不规定它该复核哪一步。
pub fn review_prompt(step: &Step, task: &Task, executor_output: &str, since_seen: &str) -> String {
    let json_only = json_only_seg();
    let goal = goal_seg(&task.goal, task.acceptance.as_deref());
    let instruction = truncate_chars(step.instruction.trim(), INSTRUCTION_CHARS);
    let output = executor_output.trim();
    let shown = if output.is_empty() {
        String::new()
    } else {
        truncate_chars(output, OUTPUT_CHARS)
    };
    render(
        &internal_prompts::PROMPT_TASK_REVIEW,
        &[("empty_output", output.is_empty())],
        &[
            ("json_only", json_only.as_str()),
            ("goal", goal.as_str()),
            ("step_title", step.title.as_str()),
            ("step_instruction", instruction.as_str()),
            ("executor_output", shown.as_str()),
            ("since_seen", since_seen),
        ],
    )
}

// ── 三档审批：裁决 / 转述 / 转达 ────────────────────────────────────────

/// 一个执行者请求里给模型看的部分（与运行时的具体形状无关）。
pub struct RequestView<'a> {
    /// [`REQUEST_KIND_APPROVAL`] 或 [`REQUEST_KIND_INTERACTION`]。
    pub kind: &'a str,
    /// 审批类型（运行时给的原样，可能为空）。
    pub approval_kind: &'a str,
    pub tool: Option<&'a str>,
    pub summary: Option<&'a str>,
    pub prompt: Option<&'a str>,
    pub options: &'a [TapOption],
    pub allow_multiple: bool,
    pub allow_custom_text: bool,
    pub payload: &'a serde_json::Value,
}

/// 三档审批共用的一槽参数（哪档用哪样，见 [`approval_prompt`]）。
pub struct ApprovalArgs<'a> {
    pub goal: &'a str,
    pub step_title: &'a str,
    pub step_instruction: &'a str,
    pub view: &'a RequestView<'a>,
    /// R5：规则认定的风险（「高风险（类别）」或「普通操作」，decide 用）。
    pub risk: &'a str,
    /// 用户的答复（relay 用）。
    pub user_answer: &'a str,
    /// 全托管高风险（v0.10.3 需求2 后半）：非空时 escalate 卷多高风险说明片段，值是规则命中的
    /// 类别名；其余轮次传空。
    pub high_risk_category: &'a str,
}

/// 三档审批一个入口：智能裁决 / 转述给用户 / 转达给执行者（`task-decide` /
/// `task-escalate` / `task-relay` 三份整卷模板）。请求块（`task-request`）与步骤块
/// 是公共段，先渲染成段再填。
pub fn approval_prompt(kind: ApprovalKind, args: &ApprovalArgs<'_>) -> String {
    let json_only = json_only_seg();
    let request = request_seg(args.view);
    let step = step_seg(args.step_title, args.step_instruction);
    // decide / escalate 带任务目标（验收标准不填——裁决依据在请求与风险里）；relay 不带。两份都带
    // 同一份「四个选项值」的公共段。
    let goal = goal_seg(args.goal, None);
    let choice_values = plain_seg(&internal_prompts::PROMPT_TASK_CHOICE_VALUES);
    let mut fills: Vec<(&str, &str)> = vec![
        ("json_only", json_only.as_str()),
        ("step", step.as_str()),
        ("request", request.as_str()),
    ];
    let mut clips: Vec<(&str, bool)> = Vec::new();
    let prompt = match kind {
        ApprovalKind::Relay => {
            fills.push(("user_answer", args.user_answer.trim()));
            &internal_prompts::PROMPT_TASK_RELAY
        }
        ApprovalKind::Decide | ApprovalKind::Escalate => {
            fills.insert(2, ("goal", goal.as_str()));
            fills.push(("choice_values", choice_values.as_str()));
            if kind == ApprovalKind::Decide {
                fills.push(("risk", args.risk));
                &internal_prompts::PROMPT_TASK_DECIDE
            } else {
                clips.push(("high_risk", !args.high_risk_category.is_empty()));
                if !args.high_risk_category.is_empty() {
                    fills.push(("category", args.high_risk_category));
                }
                &internal_prompts::PROMPT_TASK_ESCALATE
            }
        }
    };
    render(prompt, &clips, &fills)
}

/// `approval.rs` 三个调用点共用的取料封装：goal 与步骤字段从 task / step 里取，
/// 各档用不上的参数传空串（relay 不带任务目标；risk 只有 decide 用）。
#[allow(clippy::too_many_arguments)]
pub(super) fn approval_prompt_of(
    kind: ApprovalKind,
    task: &Task,
    step: &Step,
    view: &RequestView<'_>,
    risk: &str,
    user_answer: &str,
) -> String {
    approval_prompt_of_with_risk(kind, task, step, view, risk, user_answer, "")
}

/// [`approval_prompt_of`] 的全参版（v0.10.3 需求2 后半）：高风险的问人轮多类别名。
pub(super) fn approval_prompt_of_with_risk(
    kind: ApprovalKind,
    task: &Task,
    step: &Step,
    view: &RequestView<'_>,
    risk: &str,
    user_answer: &str,
    high_risk_category: &str,
) -> String {
    approval_prompt(
        kind,
        &ApprovalArgs {
            goal: &task.goal,
            step_title: &step.title,
            step_instruction: &step.instruction,
            view,
            risk,
            user_answer,
            high_risk_category,
        },
    )
}

/// 哪一档审批。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApprovalKind {
    /// 智能审核：请分派者裁决执行者的请求（带规则认定的风险）。
    Decide,
    /// 人工审核第一步：请分派者把执行者的请求转述给用户，并附建议。
    Escalate,
    /// 人工审核第二步：请分派者把用户的答复转达给执行者。
    Relay,
}

/// 请求块（`task-request`）：审批 / 提问两种形态的固定头在模板里，这里只拼数据行
/// （截断也在这里做）。
fn request_seg(view: &RequestView<'_>) -> String {
    if view.kind == REQUEST_KIND_APPROVAL {
        let mut lines = String::new();
        if !view.approval_kind.trim().is_empty() {
            lines.push_str(&format!("审批类型：{}\n", view.approval_kind.trim()));
        }
        if let Some(tool) = view.tool.filter(|t| !t.is_empty()) {
            lines.push_str(&format!("工具：{tool}\n"));
        }
        if let Some(summary) = view.summary.filter(|s| !s.is_empty()) {
            lines.push_str(&format!("说明：{}\n", truncate_chars(summary, 800)));
        }
        let payload = view.payload.to_string();
        if !payload.is_empty() && payload != "null" {
            lines.push_str(&format!(
                "参数：{}\n",
                truncate_chars(&payload, PAYLOAD_CHARS)
            ));
        }
        render(
            &internal_prompts::PROMPT_TASK_REQUEST,
            &[("approval", true), ("interaction", false)],
            &[("approval_lines", lines.as_str())],
        )
    } else {
        let prompt = view.prompt.unwrap_or_default().trim();
        let question = if prompt.is_empty() {
            "（没有给出问题文字）"
        } else {
            prompt
        };
        let options = if view.options.is_empty() {
            String::new()
        } else {
            // 多选时提示模型：裁决只能选一个 id，要选多项就用 text 写全。
            let mut out = if view.allow_multiple {
                String::from("可选选项（可多选；id — 标签：说明）：\n")
            } else {
                String::from("可选选项（id — 标签：说明）：\n")
            };
            for opt in view.options {
                out.push_str(&format!(
                    "{} — {}{}\n",
                    opt.id,
                    opt.label,
                    opt.description
                        .as_deref()
                        .filter(|d| !d.trim().is_empty())
                        .map(|d| format!("：{}", truncate_chars(d, 300)))
                        .unwrap_or_default()
                ));
            }
            out
        };
        let custom = if view.allow_custom_text { "是" } else { "否" };
        render(
            &internal_prompts::PROMPT_TASK_REQUEST,
            &[("approval", false), ("interaction", true)],
            &[
                ("question", question),
                ("options_block", options.as_str()),
                ("custom", custom),
            ],
        )
    }
}

/// 三档审批共用的「正在执行的步骤」块（块头在话术 `task-step`；两行数据在这里拼，截断也在这里做）。
fn step_seg(step_title: &str, step_instruction: &str) -> String {
    render(
        &internal_prompts::PROMPT_TASK_STEP,
        &[],
        &[
            ("title", step_title),
            (
                "instruction",
                &truncate_chars(step_instruction.trim(), INSTRUCTION_CHARS),
            ),
        ],
    )
}

// ── 执行者 ──────────────────────────────────────────────────────────────

/// 执行者怎么报步骤结果（2026-12-10 第四个测试包反馈第 5 条）。由接入层按**能力位**（运行时里会注册
/// `jishu_step_result` 的通道才声明，见 `AgentCapabilities::STEP_RESULT_TOOL`）和随包扩展开没开判定后
/// 告诉引擎（[`super::service::CommandCenterService::step_report`]）。用户裁决「只有内置 jishu agent 用内部
/// 工具，判定按智能体写死，不做能力探测」：写死的位置就是那一家智能体的能力位声明；引擎不按身份认
/// 任何一家智能体（同主智能体交动作的 [`super::talk::LeadHandoff`]）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StepReport {
    /// 调用 [`super::talk::STEP_RESULT_TOOL`] 工具上报。
    Tool,
    /// 在回复最后一行写 STEP_RESULT 行（其它智能体照旧；用户关了那个扩展时也走这一种）。
    Text,
}

/// 执行者经工具上报的结果写成一句话（补给复核的分派者、写进时间线时用）：`done` 或 `blocked — <原因>`。
pub fn step_report_line(report: &super::engine::StepToolResult) -> String {
    if report.done {
        "done".to_string()
    } else if report.reason.is_empty() {
        "blocked（没有说明原因）".to_string()
    } else {
        format!("blocked — {}", report.reason.trim())
    }
}

/// 收尾约定（`task-completion`）：调工具上报 / 回复最后一行写 STEP_RESULT 行，同一个文件里的两个片段。
fn completion_seg(report: StepReport) -> String {
    render(
        &internal_prompts::PROMPT_TASK_COMPLETION,
        &report_clips(report),
        &[("tool", super::talk::STEP_RESULT_TOOL)],
    )
}

/// 一轮结尾的提醒（返工 / 推进 / 打断并继续的短指令用）：和收尾约定同一个二选一。拼在短轮模板的
/// 最后一行里，所以去掉尾随空白。
fn reminder_seg(report: StepReport) -> String {
    render(
        &internal_prompts::PROMPT_TASK_REMINDER,
        &report_clips(report),
        &[],
    )
    .trim_end()
    .to_string()
}

/// 「调工具 / 写 STEP_RESULT 行」二选一的裁剪片段，收尾约定和结尾提醒共用。
fn report_clips(report: StepReport) -> [(&'static str, bool); 2] {
    [
        ("tool", report == StepReport::Tool),
        ("text", report == StepReport::Text),
    ]
}

/// 给执行者的步骤指令（第 1 批与后续批同一个模板 `task-executor`）。`note` 是附注
/// （自动重试 / 重新执行等，见 [`note_seg`] 和 `task-notes`），可为空。`history` 是这个步骤
/// 所属批次之前的各批（第 2 批起带「前情」，`batch_prompts::prior_context` 按档案生成，
/// 不靠分派者转述；第 1 批传空，不带这一段）。`report` 是收尾方式（2026-12-10 反馈第 5 条，
/// 见 [`StepReport`]）：运行时带工具的调工具上报，其余照旧在回复最后一行写 STEP_RESULT 行。
pub fn executor_step_prompt(
    step: &Step,
    task: &Task,
    note: &str,
    history: &[BatchRecord<'_>],
    report: StepReport,
) -> String {
    let goal = goal_seg(&task.goal, task.acceptance.as_deref());
    let prior = super::batch_prompts::prior_context(history);
    let note = note.trim();
    let position = step.position.to_string();
    let completion = completion_seg(report);
    // 智能审核 / 人工审核两档的要求只差「谁来处理」：同一句，`{{tier_handoff}}` 人工审核时是「转交用户」。
    let tier_handoff = if task.tier == Tier::ManualReview {
        "转交用户"
    } else {
        ""
    };
    // 工作地点（v0.10.2 需求16，02 第 2.4 节）：开了 Worktree 模式、这一步也备好了树，指令前缀
    // 告诉执行者在哪棵树、哪条分支、从哪拉的——从派发到收尾都在树里，不回主检出。
    let in_worktree = task.worktree_mode && step.worktree_path.is_some();
    let integration = task
        .integration_branch
        .as_deref()
        .map(str::trim)
        .filter(|b| !b.is_empty())
        .unwrap_or("任务的集成分支");
    render(
        &internal_prompts::PROMPT_TASK_EXECUTOR,
        &[
            ("has_prior", !prior.is_empty()),
            ("has_note", !note.is_empty()),
            ("tier_auto", task.tier == Tier::FullAuto),
            (
                "tier_review",
                matches!(task.tier, Tier::SmartReview | Tier::ManualReview),
            ),
            ("in_worktree", in_worktree),
        ],
        &[
            ("goal", goal.as_str()),
            ("prior_lines", prior.as_str()),
            ("position", position.as_str()),
            ("title", step.title.as_str()),
            ("instruction", step.instruction.trim()),
            ("note", note),
            ("tier_handoff", tier_handoff),
            ("completion", completion.as_str()),
            (
                "worktree_path",
                step.worktree_path.as_deref().unwrap_or_default(),
            ),
            (
                "worktree_branch",
                step.worktree_branch.as_deref().unwrap_or_default(),
            ),
            ("integration_branch", integration),
        ],
    )
}

/// 哪一种执行者短轮。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TurnKind {
    /// 复核要求返工：把返工指令发回同一个执行者会话。
    Rework,
    /// 推进：给执行者补一句话，作为新一轮发给执行者。`who` 是补话的来源（B2-R3）：人在
    /// 界面上点「推进」的写「用户」，主会话让接着做 / 给步骤补话的写「主会话」——执行者收到
    /// 的第一行照实写是谁补充的话。
    FollowUp { who: &'static str },
    /// 分派者「打断并继续」：卡住的那一轮已被打断，分派者的话作为新一轮发到同一会话。
    Resume,
}

/// 推进补话的来源（B2-R3）。[`TurnKind::FollowUp`] 的 `who` 从这里取。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FollowUpSource {
    /// 人在界面上点的「推进」。
    User,
    /// 主会话让停着的步骤接着做、或给步骤补话（含处置里的「让这一步继续」）。
    Lead,
}

impl FollowUpSource {
    pub fn who(self) -> &'static str {
        match self {
            FollowUpSource::User => "用户",
            FollowUpSource::Lead => "主会话",
        }
    }
}

/// 执行者短轮（返工 / 推进 / 续跑）一个入口：都是「开场（含步骤名）+ 一段正文 + 收尾提醒」，
/// 三份整卷模板（`task-rework` / `task-follow-up` / `task-resume`）。哪一档用哪个参数：
/// rework 用 `note`（复核意见）与 `instruction`（返工指令）；follow_up 用 `message`；
/// resume 用 `idle_secs` 与 `instruction`。
pub fn executor_turn_prompt(
    kind: TurnKind,
    step: &Step,
    note: &str,
    message: &str,
    idle_secs: u64,
    instruction: &str,
    report: StepReport,
) -> String {
    let reminder = reminder_seg(report);
    let note = note.trim();
    let idle_secs = idle_secs.to_string();
    let (prompt, clips, fills): (
        &'static internal_prompts::VersionedPrompt,
        &[(&str, bool)],
        Vec<(&str, &str)>,
    ) = match kind {
        TurnKind::Rework => (
            &internal_prompts::PROMPT_TASK_REWORK,
            &[("has_note", !note.is_empty())],
            vec![
                ("title", step.title.as_str()),
                ("note", note),
                ("rework_instruction", instruction.trim()),
                ("reminder", reminder.as_str()),
            ],
        ),
        TurnKind::FollowUp { who } => (
            &internal_prompts::PROMPT_TASK_FOLLOW_UP,
            &[],
            vec![
                ("who", who),
                ("title", step.title.as_str()),
                ("message", message.trim()),
                ("reminder", reminder.as_str()),
            ],
        ),
        TurnKind::Resume => (
            &internal_prompts::PROMPT_TASK_RESUME,
            &[],
            vec![
                ("title", step.title.as_str()),
                ("idle_secs", idle_secs.as_str()),
                ("instruction", instruction.trim()),
                ("reminder", reminder.as_str()),
            ],
        ),
    };
    render(prompt, clips, &fills)
}

// 模型回话的解析与方案校验在 `reply_parse.rs`（那边是纯读法，不拼话术）；名字从这里按原路径转出，调用点不用改。
pub use super::reply_parse::{
    extract_json_object, parse_decision, parse_json, parse_plan, parse_relay, parse_step_marker,
    parse_verdict, parse_verdict_detailed, validate_plan, ModelCatalog, ModelOptions, PlanContext,
    PlanDoc, PlanStep, PlannedStep, StepMarker, Verdict, VerdictKind,
};

/// 方案校验没过时回给分派者的原因：步骤写的项目不在可用项目清单里（话术 `task-reasons`，任务限定 /
/// 没限定项目范围两种说法各一个片段）。填进考卷的纠正说明，所以去掉尾随空白。
pub(super) fn reason_project_not_listed(id: &str, name: &str, locked: bool) -> String {
    let mut clips = [false; 13];
    clips[0] = locked;
    clips[1] = !locked;
    render(
        &internal_prompts::PROMPT_TASK_REASONS,
        // 同一份话术里沿用那族的片段这里全裁掉（顺序见 reason_session 的表）。
        &[
            ("project_locked", clips[0]),
            ("project_open", clips[1]),
            ("session_cycle", false),
            ("session_kept_no_session", false),
            ("session_new_step", false),
            ("session_no_position", false),
            ("session_unknown", false),
            ("inherit_no_session", false),
            ("inherit_project", false),
            ("inherit_agent", false),
            ("inherit_running", false),
            ("inherit_status", false),
            ("session_same_no_deps", false),
        ],
        &[("id", id), ("name", name)],
    )
    .trim_end()
    .to_string()
}

/// 沿用会话这一族的原因（v0.10.3 需求10，话术 `task-reasons`，批次05 起 v3 带建议）：`kind` 选片段，其余是占位符。
/// 方案校验的退回原因填进考卷的纠正说明、人直接调整的原因报给用户——同一份措辞，去掉尾随空白。
pub fn reason_session(kind: SessionReason, fills: &[(&str, &str)]) -> String {
    let clips: [(&str, bool); 13] = [
        ("project_locked", false),
        ("project_open", false),
        ("session_cycle", kind == SessionReason::SessionCycle),
        (
            "session_kept_no_session",
            kind == SessionReason::SessionKeptNoSession,
        ),
        ("session_new_step", kind == SessionReason::SessionNewStep),
        (
            "session_no_position",
            kind == SessionReason::SessionNoPosition,
        ),
        ("session_unknown", kind == SessionReason::SessionUnknown),
        (
            "inherit_no_session",
            kind == SessionReason::InheritNoSession,
        ),
        ("inherit_project", kind == SessionReason::InheritProject),
        ("inherit_agent", kind == SessionReason::InheritAgent),
        ("inherit_running", kind == SessionReason::InheritRunning),
        ("inherit_status", kind == SessionReason::InheritStatus),
        (
            "session_same_no_deps",
            kind == SessionReason::SessionSameNoDeps,
        ),
    ];
    render(&internal_prompts::PROMPT_TASK_REASONS, &clips, fills)
        .trim_end()
        .to_string()
}

/// [`reason_session`] 的片段名。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionReason {
    /// 沿用链成环。
    SessionCycle,
    /// 本方案里的已有步骤没有会话（没开跑过）。
    SessionKeptNoSession,
    /// 本方案里的新步骤还没有会话。
    SessionNewStep,
    /// 序号在任务里不存在。
    SessionNoPosition,
    /// session 写法认不出。
    SessionUnknown,
    /// 被沿用那一步还没有会话（确认45）。
    InheritNoSession,
    /// 不是同一个项目（确认45）。
    InheritProject,
    /// 不是同一个执行者（确认45）。
    InheritAgent,
    /// 还在跑（确认45）。
    InheritRunning,
    /// 别的不可沿用的状态（排队中 / 已暂缓 / 已取消）。
    InheritStatus,
    /// 同一批两步共用一个会话却没有先后依赖（确认45）。
    SessionSameNoDeps,
}

/// 考卷里步骤行的「太长」提示（v0.10.3 需求10，确认44；话术 `task-long-session`）。
pub fn long_session_hint_seg() -> String {
    render(&internal_prompts::PROMPT_TASK_LONG_SESSION, &[], &[])
}

/// 项目在时间线里的叫法：清单里有名字用名字，否则用路径末段。
pub fn project_label(path: &str, known: &[KnownProject]) -> String {
    let wanted = normalize_path(path);
    if let Some(p) = known.iter().find(|p| normalize_path(&p.path) == wanted) {
        if !p.name.trim().is_empty() {
            return p.name.clone();
        }
    }
    path.trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(path)
        .to_string()
}
