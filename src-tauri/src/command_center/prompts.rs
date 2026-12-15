//! v0.10.0 需求2：任务指挥台——分派者提示词、JSON 提取、方案校验、执行者
//! 提示词。
//!
//! 分派者（模型）负责语义判断：怎么拆步、一步算不算完成、执行者的请求该
//! 怎么答。引擎（确定性代码）负责预算与状态。两边的交界就是这里：提示词
//! 约定「只输出一个 JSON 对象」，解析函数负责把模型可能带上的代码块、前后
//! 解释文字、多余的逗号容错掉；方案校验（项目是否在清单里、依赖是否存在、
//! 有没有循环）不信任模型，不合格整份退回。
//!
//! 执行者提示词的关键约定：执行者只做**一个步骤**，看不到分派者的对话；结束时上报结果。
//! 上报有两个来处（2026-12-10 反馈第 5 条）：运行时带工具的执行者（今天只有内置 jishu agent）
//! 调 `jishu_step_result` 工具（接入层按能力位告诉引擎走哪套措辞，见 `StepReport`）；其它智能体回复
//! 最后一行是
//! `STEP_RESULT: done` 或 `STEP_RESULT: blocked — <原因>`（工具报不成时内置 agent 也按它兜底）。
//! 分派者决定不复核这一步时、或复核不可用时，引擎就按这两个来处收场（见 `parse_step_marker`）。
//!
//! 话术正文都在 `resources/prompts/task-*.md`（登记见 `agent::internal_prompts`），
//! 由 `prompt_render::render` 统一「先裁片段、后填占位符」拼装；这里留下的是薄入口
//! （考卷三合一 / 复核 / 审批三合一 / 执行者两族）与取料函数（拼动态数据行）。
//!
//! 任务批次的提示词（安排一批时给分派者的「前面的批次」、给第 2 批起执行者的「前情」）
//! 在 `batch_prompts.rs`；这里的公共段渲染对它开放。

use serde::{Deserialize, Serialize};

use super::batches::BatchRecord;
use super::executor_mode::ExecutorMode;
use super::model::Decision;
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

/// 回执这类一句话的话术（主智能体交来「补的一句话」时回给它的）：渲染后去掉尾随空白——
/// 文件末尾的换行不是内容。
pub(super) fn receipt(
    prompt: &'static internal_prompts::VersionedPrompt,
    fills: &[(&str, &str)],
) -> String {
    render(prompt, &[], fills).trim_end().to_string()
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

/// 「可用项目」清单。没限定范围时末尾说明：清单外的目录写完整路径也行，本机真实存在的目录会自动登记
/// 成项目（v0.10.0 装包后第七轮反馈第 3 条，用户裁决：「自动登记」）。限定了范围（`locked`）的任务不登记，
/// 也就不说这句。
pub(super) fn projects_seg(projects: &[KnownProject], locked: bool) -> String {
    // 空清单那一行不是成段话术，仍在这里拼（模板只管两种标题句与自动登记句）。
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
        ],
        &[("project_lines", lines.as_str())],
    )
}

/// 提示词里「执行智能体」那一节（v0.10.1 需求4 T1 / T5）：**执行者由用户决定，分派者不替人挑**。
///
/// - 统一执行者：所有步骤都由默认那一个执行，`agent` 一律留空；
/// - 分步指定：留空的步骤用默认那一个；用户明确要求把某一步换成别的执行智能体时照做，在那一步写
///   `agent`（原样写列出的 id）；用户已经指定过执行者的步骤（调整方案时「当前方案」里写着执行者的）
///   原样写回。可选的执行智能体按 id 列出——方案里写的就是它。
pub(super) fn agents_seg(
    default_executor: &str,
    known_agents: &[String],
    mode: ExecutorMode,
) -> String {
    let others = other_agents(default_executor, known_agents);
    let others = others.join("、");
    render(
        &internal_prompts::PROMPT_TASK_AGENTS,
        &[
            ("unified", mode == ExecutorMode::Unified),
            ("per_step", mode == ExecutorMode::PerStep),
            (
                "has_others",
                mode == ExecutorMode::PerStep && !others.is_empty(),
            ),
            (
                "no_others",
                mode == ExecutorMode::PerStep && others.is_empty(),
            ),
        ],
        &[
            ("default_executor", default_executor),
            ("others", others.as_str()),
        ],
    )
}

/// 默认执行者之外、可以写进方案 `agent` 的执行智能体 id（[`agents_block`] 和对话里出方案的材料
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
    /// 用户这次的要求 / 对这一批的要求（replan、batch 用）。
    pub instruction: &'a str,
    /// 现在的方案（replan 用；空 = 还没有任何步骤）。
    pub current: &'a [Step],
    /// 这一批之前的各批（batch 用）。
    pub history: &'a [BatchRecord<'a>],
    pub projects: &'a [KnownProject],
    pub projects_locked: bool,
    pub default_executor: &'a str,
    pub mode: ExecutorMode,
    pub known_agents: &'a [String],
    pub corrective: Option<&'a str>,
}

/// 请分派者出考卷的提示词：按 [`ExamKind`] 选整卷模板（`task-dispatch` / `task-replan` /
/// `task-batch`），公共段（JSON 约定、任务目标、可用项目、执行智能体、拆分要求、输出格式）
/// 先渲染成段再填进去；纠正说明与「还没有任何步骤」是模板里的裁剪片段。
pub fn dispatcher_exam(kind: ExamKind, args: &ExamArgs<'_>) -> String {
    let json_only = json_only_seg();
    let goal = goal_seg(args.goal, args.acceptance);
    let projects = projects_seg(args.projects, args.projects_locked);
    let agents = agents_seg(args.default_executor, args.known_agents, args.mode);
    let split_rules = plain_seg(&internal_prompts::PROMPT_TASK_SPLIT_RULES);
    let plan_format = plain_seg(&internal_prompts::PROMPT_TASK_PLAN_FORMAT);
    let instruction = args.instruction.trim();
    let current_plan = current_plan_lines(args.current, args.mode, args.default_executor);
    let history = super::batch_prompts::history_lines(args.history);
    let reason = args.corrective.unwrap_or_default();
    let mut clips = vec![("corrective", args.corrective.is_some())];
    let mut fills: Vec<(&str, &str)> = vec![
        ("json_only", json_only.as_str()),
        ("goal", goal.as_str()),
        ("projects", projects.as_str()),
        ("agents", agents.as_str()),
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
        }
        ExamKind::Batch => {
            fills.push(("instruction", instruction));
            fills.push(("history", history.as_str()));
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

/// 「当前方案」的步骤行（replan 考卷的 `{{current_plan}}`）：每步一行 `id「标题」 状态：…`。
/// 分步指定的任务写出现在的执行者（[`step_executor_note`]，v0.10.1 需求4 T2）：用户叫它换
/// 执行者时，它看得到、也写得回。
fn current_plan_lines(current: &[Step], mode: ExecutorMode, default_executor: &str) -> String {
    current
        .iter()
        .map(|step| {
            format!(
                "{}「{}」 状态：{}；项目：{}{}{}\n",
                step.id,
                step.title,
                step.status.label(),
                step.project_path,
                if mode == ExecutorMode::PerStep {
                    format!("；{}", step_executor_note(step, default_executor))
                } else {
                    String::new()
                },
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
pub fn review_prompt(step: &Step, task: &Task, executor_output: &str) -> String {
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
}

/// 三档审批一个入口：智能裁决 / 转述给用户 / 转达给执行者（`task-decide` /
/// `task-escalate` / `task-relay` 三份整卷模板）。请求块（`task-request`）与步骤块
/// 是公共段，先渲染成段再填。
pub fn approval_prompt(kind: ApprovalKind, args: &ApprovalArgs<'_>) -> String {
    let json_only = json_only_seg();
    let request = request_seg(args.view);
    let step = step_seg(args.step_title, args.step_instruction);
    // decide / escalate 带任务目标（验收标准不填——裁决依据在请求与风险里）；relay 不带。
    let goal = goal_seg(args.goal, None);
    let mut fills: Vec<(&str, &str)> = vec![
        ("json_only", json_only.as_str()),
        ("step", step.as_str()),
        ("request", request.as_str()),
    ];
    let prompt = match kind {
        ApprovalKind::Relay => {
            fills.push(("user_answer", args.user_answer.trim()));
            &internal_prompts::PROMPT_TASK_RELAY
        }
        ApprovalKind::Decide | ApprovalKind::Escalate => {
            fills.insert(2, ("goal", goal.as_str()));
            if kind == ApprovalKind::Decide {
                fills.push(("risk", args.risk));
                &internal_prompts::PROMPT_TASK_DECIDE
            } else {
                &internal_prompts::PROMPT_TASK_ESCALATE
            }
        }
    };
    render(prompt, &[], &fills)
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
    approval_prompt(
        kind,
        &ApprovalArgs {
            goal: &task.goal,
            step_title: &step.title,
            step_instruction: &step.instruction,
            view,
            risk,
            user_answer,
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
            &[
                ("approval_kind_line", lines.as_str()),
                ("tool_line", ""),
                ("summary_line", ""),
                ("payload_line", ""),
            ],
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

/// 三档审批共用的「正在执行的步骤」块（数据行，截断在这里做）。
fn step_seg(step_title: &str, step_instruction: &str) -> String {
    format!(
        "【正在执行的步骤】\n{}\n{}\n",
        step_title,
        truncate_chars(step_instruction.trim(), INSTRUCTION_CHARS)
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

/// 收尾约定（`task-completion-text` / `task-completion-tool`）：按收尾方式选一份。
fn completion_seg(report: StepReport) -> String {
    match report {
        StepReport::Tool => render(
            &internal_prompts::PROMPT_TASK_COMPLETION_TOOL,
            &[],
            &[("tool", super::talk::STEP_RESULT_TOOL)],
        ),
        StepReport::Text => plain_seg(&internal_prompts::PROMPT_TASK_COMPLETION_TEXT),
    }
}

/// 一轮结尾的提醒（返工 / 推进 / 打断并继续的短指令用）：按收尾方式选。两份模板都不带
/// 换行收尾——它们拼在短轮模板的最后一行里。
fn reminder_seg(report: StepReport) -> String {
    match report {
        StepReport::Tool => plain_seg(&internal_prompts::PROMPT_TASK_REMINDER_TOOL),
        StepReport::Text => plain_seg(&internal_prompts::PROMPT_TASK_REMINDER_TEXT),
    }
}

/// 给执行者的步骤指令（第 1 批与后续批同一个模板 `task-executor`）。`note` 是附注
/// （自动重试 / 重新执行等，见 `task-note-*` 那一组模板），可为空。`history` 是这个步骤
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
        ],
    )
}

/// 哪一种执行者短轮。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TurnKind {
    /// 复核要求返工：把返工指令发回同一个执行者会话。
    Rework,
    /// 推进：用户补一句话，作为新一轮发给执行者。
    FollowUp,
    /// 分派者「打断并继续」：卡住的那一轮已被打断，分派者的话作为新一轮发到同一会话。
    Resume,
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
        TurnKind::FollowUp => (
            &internal_prompts::PROMPT_TASK_FOLLOW_UP,
            &[],
            vec![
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

// ── JSON 提取与解析 ──────────────────────────────────────────────────────

/// 取出文本里第一个配平的 `{...}`。字符串内部的花括号与转义不算数。
pub fn extract_json_object(text: &str) -> Option<&str> {
    let start = text.find('{')?;
    let mut depth: usize = 0;
    let mut in_string = false;
    let mut escaped = false;
    for (i, b) in text.as_bytes().iter().enumerate().skip(start) {
        if in_string {
            if escaped {
                escaped = false;
            } else if *b == b'\\' {
                escaped = true;
            } else if *b == b'"' {
                in_string = false;
            }
            continue;
        }
        match *b {
            b'"' => in_string = true,
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    // 只在 ASCII 花括号处切分，不会切坏多字节字符。
                    return Some(&text[start..=i]);
                }
            }
            _ => {}
        }
    }
    None
}

/// 从模型输出里解析出一个 JSON 对象：依次尝试每个配平的 `{...}`，取第一个
/// 能解析成 `T` 的。于是代码块、前后解释文字、说明里带花括号都不碍事。
pub fn parse_json<T: serde::de::DeserializeOwned>(text: &str) -> Option<T> {
    let mut rest = text;
    while let Some(candidate) = extract_json_object(rest) {
        if let Ok(value) = serde_json::from_str::<T>(candidate) {
            return Some(value);
        }
        // 这个对象解析不了：跳过它的起始花括号，往后找下一个。
        let start = rest.find('{').unwrap_or(0);
        rest = &rest[start + 1..];
    }
    None
}

/// 「字符串或数组」都当作数组（模型偶尔把 `depends_on` 写成一个字符串）。
fn string_or_vec<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<String>, D::Error> {
    use serde::de::Error as _;
    let value = serde_json::Value::deserialize(d)?;
    Ok(match value {
        serde_json::Value::Null => Vec::new(),
        serde_json::Value::String(s) => vec![s],
        serde_json::Value::Array(items) => items
            .into_iter()
            .filter_map(|v| match v {
                serde_json::Value::String(s) => Some(s),
                other => Some(other.to_string()),
            })
            .collect(),
        _ => return Err(D::Error::custom("应为字符串或数组")),
    })
}

/// 步骤列表：数组，或以 id 为键的对象（此时键就是 id）。
fn steps_or_map<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<PlanStep>, D::Error> {
    use serde::de::Error as _;
    let value = serde_json::Value::deserialize(d)?;
    match value {
        serde_json::Value::Null => Ok(Vec::new()),
        serde_json::Value::Array(items) => items
            .into_iter()
            .map(|item| serde_json::from_value(item).map_err(D::Error::custom))
            .collect(),
        serde_json::Value::Object(map) => {
            let mut out = Vec::with_capacity(map.len());
            for (key, item) in map {
                let mut step: PlanStep = serde_json::from_value(item).map_err(D::Error::custom)?;
                if step.id.trim().is_empty() {
                    step.id = key;
                }
                out.push(step);
            }
            Ok(out)
        }
        _ => Err(D::Error::custom("steps 应为数组或以 id 为键的对象")),
    }
}

/// 模型给的一份方案。可序列化：方案落地时原样记进时间线（`plan_adopted`），读会话时据此认出
/// 哪一条回复是落了地的方案、画成方案卡片（装包后第四轮反馈）。带 `Eq`：对话里交上来的完整方案
/// 挂在动作上（`TalkAction::Plan`，要 `Eq`——`settle_lead_actions` 靠它去重、以后一个为准）。
#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct PlanDoc {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default, deserialize_with = "steps_or_map")]
    pub steps: Vec<PlanStep>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct PlanStep {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default, alias = "instructions", alias = "description", alias = "task")]
    pub instruction: String,
    #[serde(default, alias = "project_path", alias = "path")]
    pub project: String,
    #[serde(default, deserialize_with = "string_or_vec")]
    pub depends_on: Vec<String>,
    #[serde(default)]
    pub agent: Option<String>,
    /// 用户要求把已经做完的这一步换成别的执行者重做（v0.10.1 需求6 H14）：只对已完成的步骤有意义。
    #[serde(default, deserialize_with = "lenient_bool")]
    pub redo: bool,
}

/// 「重做」标记：布尔，也认写成字符串 / 数字的（模型偶尔这么写）；认不出一律按 false。
fn lenient_bool<'de, D: serde::Deserializer<'de>>(d: D) -> Result<bool, D::Error> {
    let value = serde_json::Value::deserialize(d)?;
    Ok(match value {
        serde_json::Value::Bool(flag) => flag,
        serde_json::Value::String(text) => matches!(
            text.trim().to_ascii_lowercase().as_str(),
            "true" | "yes" | "1"
        ),
        serde_json::Value::Number(number) => number.as_i64().is_some_and(|n| n != 0),
        _ => false,
    })
}

pub fn parse_plan(text: &str) -> Option<PlanDoc> {
    parse_json(text)
}

/// 复核结论。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VerdictKind {
    Done,
    Rework,
    Blocked,
    /// 分派者决定不复核：按执行者自己的结束标记收场（一页纸批注第 4 条）。
    Skip,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Verdict {
    pub kind: VerdictKind,
    pub note: String,
    pub rework_instruction: String,
    pub question: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct VerdictDoc {
    #[serde(default)]
    verdict: String,
    #[serde(default)]
    note: String,
    #[serde(default)]
    rework_instruction: String,
    #[serde(default)]
    question: String,
}

pub fn parse_verdict(text: &str) -> Option<Verdict> {
    let doc: VerdictDoc = parse_json(text)?;
    let kind = match doc.verdict.trim().to_lowercase().as_str() {
        "done" | "complete" | "completed" => VerdictKind::Done,
        "rework" | "needs_rework" | "retry" => VerdictKind::Rework,
        "blocked" | "needs_user" | "need_user_decision" => VerdictKind::Blocked,
        "skip" | "no_review" | "trust" => VerdictKind::Skip,
        _ => return None,
    };
    Some(Verdict {
        kind,
        note: doc.note.trim().to_string(),
        rework_instruction: doc.rework_instruction.trim().to_string(),
        question: doc.question.trim().to_string(),
    })
}

#[derive(Debug, Clone, Default, Deserialize)]
struct DecisionDoc {
    #[serde(default)]
    decision: String,
    #[serde(default)]
    reply: String,
}

/// 分派者的裁决与其给执行者的一句话。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedDecision {
    pub decision: Decision,
    pub reply: Option<String>,
}

pub fn parse_decision(text: &str) -> Option<ParsedDecision> {
    let doc: DecisionDoc = parse_json(text)?;
    let decision = Decision::parse(&doc.decision)?;
    let reply = doc.reply.trim();
    Some(ParsedDecision {
        decision,
        reply: (!reply.is_empty()).then(|| reply.to_string()),
    })
}

/// 分派者转述给用户的问题与建议。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Escalation {
    pub summary: String,
    pub suggestion: Decision,
    pub reason: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct EscalationDoc {
    #[serde(default)]
    summary: String,
    #[serde(default)]
    suggestion: String,
    #[serde(default)]
    reason: String,
}

pub fn parse_escalation(text: &str) -> Option<Escalation> {
    let doc: EscalationDoc = parse_json(text)?;
    let summary = doc.summary.trim();
    if summary.is_empty() {
        return None;
    }
    Some(Escalation {
        summary: summary.to_string(),
        suggestion: Decision::lenient(&doc.suggestion),
        reason: doc.reason.trim().to_string(),
    })
}

#[derive(Debug, Clone, Default, Deserialize)]
struct RelayDoc {
    #[serde(default)]
    reply: String,
}

/// 分派者转达给执行者的话。
pub fn parse_relay(text: &str) -> Option<String> {
    let doc: RelayDoc = parse_json(text)?;
    let reply = doc.reply.trim();
    (!reply.is_empty()).then(|| reply.to_string())
}

/// 执行者回复末尾的 `STEP_RESULT` 标记。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StepMarker {
    pub done: bool,
    /// `blocked` 时执行者写的原因。
    pub reason: String,
    /// 去掉标记行之后的正文。
    pub body: String,
}

fn is_marker_line(line: &str) -> bool {
    line.trim_start()
        .get(..12)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("STEP_RESULT:"))
}

/// 从执行者回复里找最后一行 `STEP_RESULT:` 标记。找不到返回 `None`。
pub fn parse_step_marker(text: &str) -> Option<StepMarker> {
    let last = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .last()?;
    if !is_marker_line(last) {
        return None;
    }
    let rest = last
        .trim_start()
        .get(12..)
        .unwrap_or_default()
        .trim()
        .to_string();
    let lower = rest.to_lowercase();
    let body = text
        .lines()
        .filter(|l| !is_marker_line(l))
        .collect::<Vec<&str>>()
        .join("\n")
        .trim()
        .to_string();
    let (done, reason) = if lower == "done" || lower.starts_with("done ") || lower == "完成" {
        (true, String::new())
    } else if lower.starts_with("blocked") {
        let reason = rest
            .get(7..)
            .unwrap_or_default()
            .trim_matches(|c: char| {
                c == '—' || c == '-' || c == ':' || c == '：' || c.is_whitespace()
            })
            .to_string();
        (false, reason)
    } else {
        return None;
    };
    Some(StepMarker { done, reason, body })
}

// ── 方案校验 ────────────────────────────────────────────────────────────

/// 校验方案时对照的清单。
pub struct PlanContext<'a> {
    pub projects: &'a [KnownProject],
    pub known_agents: &'a [String],
    /// 任务限定了项目范围：清单是封闭的，打回时不能让分派者去填别的目录。
    pub projects_locked: bool,
}

/// 校验通过的一个步骤（`id` / `depends_on` 仍是方案里的 id）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlannedStep {
    pub id: String,
    pub title: String,
    pub instruction: String,
    /// 清单里的规范路径。
    pub project_path: String,
    pub depends_on: Vec<String>,
    /// 不在可用清单里的智能体一律回落为 `None`（= 默认执行智能体）。
    pub agent_id: Option<String>,
    /// 用户要求把已经做完的这一步换成别的执行者重做（v0.10.1 需求6 H14；落库时只对已完成的步骤生效）。
    pub redo: bool,
}

/// 校验一整份方案。任何一步不合格都整份退回，错误消息说明是哪一步、为什么。
///
/// 校验项：至少一步；id 唯一（缺 id 时按顺序补 `s<n>`）；标题与指令非空；
/// `project` 必须是清单里的路径；`depends_on` 只能引用方案内的 id、不能依赖
/// 自己、不能成环。`agent` 不在可用清单里不算错，回落为默认执行智能体。
pub fn validate_plan(doc: &PlanDoc, ctx: &PlanContext<'_>) -> Result<Vec<PlannedStep>, String> {
    if doc.steps.is_empty() {
        return Err("方案里没有任何步骤".to_string());
    }
    let mut ids: Vec<String> = Vec::with_capacity(doc.steps.len());
    for (i, step) in doc.steps.iter().enumerate() {
        let mut id = step.id.trim().to_string();
        if id.is_empty() {
            id = format!("s{}", i + 1);
        }
        if ids.contains(&id) {
            return Err(format!("步骤 id「{id}」重复"));
        }
        ids.push(id);
    }
    let known_agents: Vec<String> = ctx
        .known_agents
        .iter()
        .map(|a| a.trim().to_string())
        .filter(|a| !a.is_empty())
        .collect();
    let mut out = Vec::with_capacity(doc.steps.len());
    for (step, id) in doc.steps.iter().zip(&ids) {
        let title = step.title.trim();
        if title.is_empty() {
            return Err(format!("步骤「{id}」缺少标题"));
        }
        let instruction = step.instruction.trim();
        if instruction.is_empty() {
            return Err(format!("步骤「{id}」缺少给执行者的指令"));
        }
        let wanted = normalize_path(&step.project);
        let project = ctx
            .projects
            .iter()
            .find(|p| normalize_path(&p.path) == wanted)
            .ok_or_else(|| {
                let name = step.project.trim();
                if ctx.projects_locked {
                    format!("步骤「{id}」的项目「{name}」不在可用项目清单里：这个任务限定了项目范围，请从清单里选")
                } else {
                    format!(
                        "步骤「{id}」的项目「{name}」不在可用项目清单里，也不是本机存在的目录：请从清单里选，或填一个真实存在的目录的完整路径"
                    )
                }
            })?;
        let mut deps = Vec::new();
        for dep in &step.depends_on {
            let dep = dep.trim();
            if !ids.iter().any(|i| i == dep) {
                return Err(format!("步骤「{id}」依赖的步骤「{dep}」不存在"));
            }
            if dep == id {
                return Err(format!("步骤「{id}」依赖了它自己"));
            }
            if !deps.iter().any(|d| d == dep) {
                deps.push(dep.to_string());
            }
        }
        let agent_id = step
            .agent
            .as_deref()
            .map(str::trim)
            .filter(|a| !a.is_empty() && known_agents.iter().any(|k| k.as_str() == *a))
            .map(str::to_string);
        out.push(PlannedStep {
            id: id.clone(),
            title: title.to_string(),
            instruction: instruction.to_string(),
            project_path: project.path.clone(),
            depends_on: deps,
            agent_id,
            redo: step.redo,
        });
    }
    if let Some(cycle) = find_cycle(&out) {
        return Err(format!("步骤依赖形成了循环：{}", cycle.join(" → ")));
    }
    Ok(out)
}

/// 找依赖环；没有返回 `None`。返回的是环上的步骤 id。
fn find_cycle(steps: &[PlannedStep]) -> Option<Vec<String>> {
    let index: std::collections::HashMap<&str, usize> = steps
        .iter()
        .enumerate()
        .map(|(i, s)| (s.id.as_str(), i))
        .collect();
    // 0 = 未访问，1 = 在当前路径上，2 = 已确认无环
    let mut state = vec![0u8; steps.len()];
    fn visit(
        i: usize,
        steps: &[PlannedStep],
        index: &std::collections::HashMap<&str, usize>,
        state: &mut [u8],
        path: &mut Vec<String>,
    ) -> Option<Vec<String>> {
        match state[i] {
            1 => {
                let start = path.iter().position(|p| p == &steps[i].id).unwrap_or(0);
                let mut cycle = path[start..].to_vec();
                cycle.push(steps[i].id.clone());
                return Some(cycle);
            }
            2 => return None,
            _ => {}
        }
        state[i] = 1;
        path.push(steps[i].id.clone());
        for dep in &steps[i].depends_on {
            if let Some(&j) = index.get(dep.as_str()) {
                if let Some(cycle) = visit(j, steps, index, state, path) {
                    return Some(cycle);
                }
            }
        }
        path.pop();
        state[i] = 2;
        None
    }
    for i in 0..steps.len() {
        let mut path = Vec::new();
        if let Some(cycle) = visit(i, steps, &index, &mut state, &mut path) {
            return Some(cycle);
        }
    }
    None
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
