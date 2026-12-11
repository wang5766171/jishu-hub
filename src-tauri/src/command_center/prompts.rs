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
//! 任务批次的提示词（安排一批时给分派者的「前面的批次」、给第 2 批起执行者的「前情」）
//! 在 `batch_prompts.rs`；这里的几个块函数对它开放。

use serde::{Deserialize, Serialize};

use super::batches::BatchRecord;
use super::executor_mode::ExecutorMode;
use super::model::Decision;
use super::model::*;

/// 给模型的请求内容最多带这么多字符（工具参数可能很大）。
const PAYLOAD_CHARS: usize = 3000;
/// 复核时最多带这么多字符的执行者回复。
const OUTPUT_CHARS: usize = 6000;
/// 给模型的步骤指令最多带这么多字符。
const INSTRUCTION_CHARS: usize = 1500;

pub(super) const JSON_ONLY: &str =
    "只输出一个 JSON 对象：不要解释、不要使用 Markdown 代码块、不要在 JSON 前后写任何文字。";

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

/// 任务限定项目范围时清单是封闭的；没限定时，清单外的目录写完整路径也行（见 `projects_block`）。
pub(super) fn projects_heading(locked: bool) -> &'static str {
    if locked {
        "【可用项目】（这个任务限定了项目范围：每个步骤只能选下面其中一个，project 原样填写路径）\n"
    } else {
        "【可用项目】（每个步骤选其中一个，project 原样填写下面的路径；清单里没有要用的目录时，可以直接填那个\
目录的完整路径）\n"
    }
}

/// 「可用项目」清单。没限定范围时末尾说明：清单外的目录写完整路径也行，本机真实存在的目录会自动登记
/// 成项目（v0.10.0 装包后第七轮反馈第 3 条，用户裁决：「自动登记」）。限定了范围（`locked`）的任务不登记，
/// 也就不说这句。
pub(super) fn projects_block(projects: &[KnownProject], locked: bool) -> String {
    if projects.is_empty() {
        return "（没有可用的项目）".to_string();
    }
    let mut out = String::new();
    for p in projects {
        out.push_str(&format!("{} — {}\n", p.name, p.path));
    }
    if !locked {
        out.push_str("（清单里没有要用的目录时，可以直接填那个目录的完整路径：本机真实存在的目录会自动登记成项目）\n");
    }
    out
}

/// 提示词里「执行智能体」那一节（v0.10.1 需求4 T1 / T5）：**执行者由用户决定，分派者不替人挑**。
///
/// - 统一执行者：所有步骤都由默认那一个执行，`agent` 一律留空；
/// - 分步指定：留空的步骤用默认那一个；用户明确要求把某一步换成别的执行智能体时照做，在那一步写
///   `agent`（原样写列出的 id）；用户已经指定过执行者的步骤（调整方案时「当前方案」里写着执行者的）
///   原样写回。可选的执行智能体按 id 列出——方案里写的就是它。
pub(super) fn agents_block(
    default_executor: &str,
    known_agents: &[String],
    mode: ExecutorMode,
) -> String {
    let others = other_agents(default_executor, known_agents);
    let mut out = String::new();
    match mode {
        ExecutorMode::Unified => {
            out.push_str(
                "- 这个任务是统一执行者：所有步骤都由同一个执行智能体执行，由用户建任务时选定。\
                 你不要指定执行者，agent 一律留空。\n",
            );
            out.push_str(&format!("- 执行智能体：{default_executor}\n"));
        }
        ExecutorMode::PerStep => {
            out.push_str(&format!(
                "- 这个任务按步骤指定执行者：每一步用哪个执行智能体由用户决定，你不要自行挑选，\
                 agent 一律留空（留空 = 用默认：{default_executor}）。\n\
                 - 用户明确要求把某一步换成某个执行智能体时，照做：把它的 id 原样写进那一步的 agent。\n\
                 - 用户已经指定过执行者的步骤（「当前方案」里写着执行者的那些），原样把它的 id 写回那一步的 agent，\
                 不要改掉；用户没有要求的步骤不要写 agent。\n"
            ));
            if others.is_empty() {
                out.push_str("- 除默认的之外，目前没有别的可用执行智能体：agent 一律留空。\n");
            } else {
                out.push_str(&format!(
                    "- 可以指定的执行智能体（id）：{}\n",
                    others.join("、")
                ));
            }
        }
    }
    out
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

/// 方案 JSON 那一行（v0.10.1「出方案改成一段」第三段 1：考卷【输出格式】的正文与说明块
/// 【每一步怎么写】共用这一份，不抄两份）。
pub(super) const PLAN_FORMAT_BODY: &str =
    "{\"title\": \"任务的简短标题\", \"steps\": [{\"id\": \"s1\", \
\"title\": \"步骤标题\", \"instruction\": \"给执行者的完整指令\", \"project\": \"项目路径\", \
\"depends_on\": [], \"agent\": \"\"}]}";

/// 考卷提示词里的【输出格式】一节（[`PLAN_FORMAT_BODY`] 加标题行）。
pub(super) fn plan_format() -> String {
    format!("【输出格式】\n{PLAN_FORMAT_BODY}")
}

/// 拆分要求（v0.10.1「出方案改成一段」第三段 1：考卷提示词与说明块共用这一份，不抄两份）。
pub(super) const SPLIT_REQUIREMENTS: &str = "【拆分要求】\n\
1. 拆成 2 到 6 个步骤。每个步骤要能由一个执行者在一次对话里独立做完。\n\
2. 执行者看不到这段对话，也看不到其它步骤。每个步骤的 instruction 必须写全：要做什么、涉及哪些文件或范围、做到什么程度算完成。\n\
3. 互相之间没有先后关系的步骤，depends_on 写空数组 []，它们会同时执行；有先后关系的步骤，在 depends_on 里写它必须等待的步骤 id。\n\
4. id 用 s1、s2、s3……不能重复。depends_on 里只能写本方案里存在的 id，不能形成循环依赖。\n\
5. 每个步骤只在一个项目里进行；要跨项目就拆成多个步骤。\n\n";

/// 调整方案的输出格式：比首次多一个 `redo`（v0.10.1 需求6 H14：已完成的步骤标 redo + 写 agent = 换执行者重做）。
pub(super) const REPLAN_PLAN_FORMAT: &str = "【输出格式】\n\
{\"title\": \"任务的简短标题\", \"steps\": [{\"id\": \"s1\", \"title\": \"步骤标题\", \
\"instruction\": \"给执行者的完整指令\", \"project\": \"项目路径\", \"depends_on\": [], \
\"agent\": \"\", \"redo\": false}]}（redo 只在用户要求重做已经做完的某一步时写 true）";

pub(super) fn goal_block(goal: &str, acceptance: Option<&str>) -> String {
    let mut out = format!("【任务目标】\n{}\n", goal.trim());
    let acceptance = acceptance.map(str::trim).unwrap_or_default();
    out.push_str("【验收标准】\n");
    out.push_str(if acceptance.is_empty() {
        "（未填写）\n"
    } else {
        acceptance
    });
    out.push('\n');
    out
}

pub(super) fn corrective_block(corrective: Option<&str>) -> String {
    match corrective {
        Some(reason) => format!(
            "\n【注意】上一次的输出有问题：{reason}。请重新只输出一个符合上述格式的 JSON 对象。\n"
        ),
        None => String::new(),
    }
}

/// 拆步（新任务）的提示词。`corrective` 是上一次输出无效时的纠正说明。`mode` 是这个任务的执行者方式
/// （统一 / 分步指定，见 [`agents_block`]）。
#[allow(clippy::too_many_arguments)]
pub fn dispatch_prompt(
    goal: &str,
    acceptance: Option<&str>,
    projects: &[KnownProject],
    projects_locked: bool,
    default_executor: &str,
    mode: ExecutorMode,
    known_agents: &[String],
    corrective: Option<&str>,
) -> String {
    let mut out = String::from(
        "你是任务分派者。请把下面的任务目标拆成几个可以分别执行的步骤。你只负责拆分和安排，不要自己动手执行任何步骤。\n\n",
    );
    out.push_str(JSON_ONLY);
    out.push_str("\n\n");
    out.push_str(&goal_block(goal, acceptance));
    out.push_str(projects_heading(projects_locked));
    out.push_str(&projects_block(projects, projects_locked));
    out.push_str("【执行智能体】\n");
    out.push_str(&agents_block(default_executor, known_agents, mode));
    out.push_str(SPLIT_REQUIREMENTS);
    out.push_str(&plan_format());
    out.push('\n');
    out.push_str(&corrective_block(corrective));
    out
}

/// 改写方案（用户要求重新分派）的提示词。分步指定的任务（`mode`）在「当前方案」里每一步写出现在的执行者
/// （[`step_executor_note`]，v0.10.1 需求4 T2）：用户叫它换执行者时，它看得到、也写得回。
#[allow(clippy::too_many_arguments)]
pub fn replan_prompt(
    goal: &str,
    acceptance: Option<&str>,
    instruction: &str,
    current: &[Step],
    known_projects: &[KnownProject],
    projects_locked: bool,
    default_executor: &str,
    mode: ExecutorMode,
    known_agents: &[String],
    corrective: Option<&str>,
) -> String {
    let mut out = String::from(
        "你是任务分派者。任务已经开始执行，用户要求你调整方案。你只负责调整安排，不要自己动手执行任何步骤。\n\n",
    );
    out.push_str(JSON_ONLY);
    out.push_str("\n\n");
    out.push_str(&goal_block(goal, acceptance));
    out.push_str("【用户这次的要求】\n");
    out.push_str(instruction.trim());
    out.push_str("\n\n【当前方案】\n");
    if current.is_empty() {
        out.push_str("（还没有任何步骤）\n");
    }
    for step in current {
        out.push_str(&format!(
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
        ));
    }
    out.push_str(
        "\n【调整规则】\n\
1. 已完成的步骤保持不变，原样保留在输出里（id 不变），后续步骤可以依赖它们；只有第 6 条的情形例外。\n\
2. 还没开始的步骤（排队中 / 就绪）会被你的新方案整体替换：保留的沿用原 id 和内容，要改写的沿用原 id 改内容，新增的用新的 id。\n\
3. 正在执行、已打断、失败、受阻的步骤：希望它留下的，原样保留在输出里（id 不变）；不再需要的，不要写进输出——它会被标记为跳过。\n\
4. 输出的是调整后的完整方案：每一个还应该留在任务里的步骤都要写出来。\n\
5. id 不能重复；depends_on 只能引用输出里存在的 id，不能形成循环依赖。\n\
6. 用户要求把已经做完的某一步换成别的执行者重做：那一步在输出里写 \"redo\": true、agent 写用户指定的那个执行者\
（原样写它的 id），instruction 里带上用户不满意的地方（要它改什么）。其它步骤不动；用户没有要求重做的步骤不要写 redo。\n\n",
    );
    out.push_str(projects_heading(projects_locked));
    out.push_str(&projects_block(known_projects, projects_locked));
    out.push_str("【执行智能体】\n");
    out.push_str(&agents_block(default_executor, known_agents, mode));
    out.push_str(REPLAN_PLAN_FORMAT);
    out.push('\n');
    out.push_str(&corrective_block(corrective));
    out
}

// ── 复核 ────────────────────────────────────────────────────────────────

/// 复核一个步骤的执行结果。**要不要复核由分派者自己决定**（v0.10.0 一页纸批注第 4 条，
/// 用户：「改成分派者智能体自行决定是否需要复核，给他足够的自由度，不用过多约束，不要强制
/// 让其复核或不复核」）：它可以给结论，也可以回 `skip`——不复核，直接采信执行者自己给的结果。
/// 执行者报结果有两种方式（2026-12-10 反馈第 5 条：内置 jishu agent 用 jishu_step_result 工具，
/// 其它智能体在回复最后一行写 STEP_RESULT 行），分派者可能是任何一家，措辞两种都认。这里只约定
/// 答法的形状（引擎要解析），不规定它该复核哪一步。
pub fn review_prompt(step: &Step, task: &Task, executor_output: &str) -> String {
    let mut out = String::from(
        "你是任务分派者。一个步骤执行完了。要不要复核这一步，由你自己决定：值得检查的就检查，\
不必每一步都检查。\n\n",
    );
    out.push_str(JSON_ONLY);
    out.push_str("\n\n");
    out.push_str(&goal_block(&task.goal, task.acceptance.as_deref()));
    out.push_str(&format!("【本步骤标题】\n{}\n", step.title));
    out.push_str(&format!(
        "【本步骤指令】\n{}\n",
        truncate_chars(step.instruction.trim(), INSTRUCTION_CHARS)
    ));
    out.push_str("【执行者最后的回复】\n");
    let output = executor_output.trim();
    let shown = if output.is_empty() {
        "（执行者这一轮没有任何文字回复）".to_string()
    } else {
        truncate_chars(output, OUTPUT_CHARS)
    };
    out.push_str(&shown);
    out.push_str(
        "\n\n【怎么答】（只输出其中一个对象；verdict 只能是 skip、done、rework、blocked 之一）\n\
不复核，直接采信执行者自己给的结果（它用结果工具上报了 done / blocked，或回复以 STEP_RESULT: done / STEP_RESULT: blocked 结尾——两种都算它说清了）：\n\
{\"verdict\": \"skip\", \"note\": \"不复核的理由\", \"rework_instruction\": \"\", \"question\": \"\"}\n\
复核了，结论是完成（步骤指令要求的事情都做了，且没有明显违背验收标准）：\n\
{\"verdict\": \"done\", \"note\": \"给用户看的一两句结论\", \"rework_instruction\": \"\", \"question\": \"\"}\n\
复核了，有明确的遗漏或做错，并且能用一段话告诉执行者怎么改：\n\
{\"verdict\": \"rework\", \"note\": \"为什么不合格\", \"rework_instruction\": \"给执行者的具体返工指令\", \"question\": \"\"}\n\
复核了，执行者遇到了必须由用户决定的问题（例如它上报了受阻——结果工具或 STEP_RESULT: blocked 标记，或提出了自己无法解决的疑问）：\n\
{\"verdict\": \"blocked\", \"note\": \"执行者卡在哪里\", \"rework_instruction\": \"\", \"question\": \"需要用户回答的问题\"}\n",
    );
    out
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

const DECISION_FORMS: &str = "- \"approve\"：同意\n\
- \"deny\"：拒绝\n\
- \"option:<选项id>\"：替用户选一个选项\n\
- \"text:<你的回答>\"：用一两句话自由回答";

fn request_block(view: &RequestView<'_>) -> String {
    let mut out = String::new();
    if view.kind == REQUEST_KIND_APPROVAL {
        out.push_str("【请求类型】工具审批——执行者要执行一项需要确认的操作\n【请求内容】\n");
        if !view.approval_kind.trim().is_empty() {
            out.push_str(&format!("审批类型：{}\n", view.approval_kind.trim()));
        }
        if let Some(tool) = view.tool.filter(|t| !t.is_empty()) {
            out.push_str(&format!("工具：{tool}\n"));
        }
        if let Some(summary) = view.summary.filter(|s| !s.is_empty()) {
            out.push_str(&format!("说明：{}\n", truncate_chars(summary, 800)));
        }
        let payload = view.payload.to_string();
        if !payload.is_empty() && payload != "null" {
            out.push_str(&format!(
                "参数：{}\n",
                truncate_chars(&payload, PAYLOAD_CHARS)
            ));
        }
    } else {
        out.push_str("【请求类型】执行者提问\n【请求内容】\n");
        let prompt = view.prompt.unwrap_or_default().trim();
        out.push_str(&format!(
            "问题：{}\n",
            if prompt.is_empty() {
                "（没有给出问题文字）"
            } else {
                prompt
            }
        ));
        if !view.options.is_empty() {
            // 多选时提示模型：裁决只能选一个 id，要选多项就用 text 写全。
            out.push_str(if view.allow_multiple {
                "可选选项（可多选；id — 标签：说明）：\n"
            } else {
                "可选选项（id — 标签：说明）：\n"
            });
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
        }
        out.push_str(&format!(
            "允许自由填写：{}\n",
            if view.allow_custom_text { "是" } else { "否" }
        ));
    }
    out
}

fn step_block(step_title: &str, step_instruction: &str) -> String {
    format!(
        "【正在执行的步骤】\n{}\n{}\n",
        step_title,
        truncate_chars(step_instruction.trim(), INSTRUCTION_CHARS)
    )
}

/// 智能审核：请分派者裁决执行者的请求。
pub fn decide_prompt(
    goal: &str,
    step_title: &str,
    step_instruction: &str,
    view: &RequestView<'_>,
    risk: &str,
) -> String {
    let mut out = String::from("你是任务分派者。执行者发来一个请求，需要你决定怎么处理。\n\n");
    out.push_str(JSON_ONLY);
    out.push_str("\n\n");
    out.push_str(&goal_block(goal, None));
    out.push_str(&step_block(step_title, step_instruction));
    out.push_str(&request_block(view));
    // R5：把规则认定的风险告诉分派者（「高风险（类别）」或「普通操作」）。
    out.push_str(&format!(
        "这项请求按规则属于：{risk}。属于高风险时，除非任务目标明确要求，否则倾向拒绝。\n"
    ));
    out.push_str(&format!(
        "\n【输出格式】\n{{\"decision\": \"approve\", \"reply\": \"转告执行者的一句话\"}}\ndecision 只能是下面四种之一：\n{DECISION_FORMS}\n工具审批请求只能 approve 或 deny。依据是任务目标与验收标准：有利于完成任务且风险可控就同意，否则拒绝并在 reply 里说明原因。\n"
    ));
    out
}

/// 人工审核第一步：请分派者把执行者的请求转述给用户，并附建议。
pub fn escalate_prompt(
    goal: &str,
    step_title: &str,
    step_instruction: &str,
    view: &RequestView<'_>,
) -> String {
    let mut out = String::from(
        "你是任务分派者。执行者发来一个请求，需要由用户决定。请把它转述成用户一眼能看懂的话，并给出你的建议。\n\n",
    );
    out.push_str(JSON_ONLY);
    out.push_str("\n\n");
    out.push_str(&goal_block(goal, None));
    out.push_str(&step_block(step_title, step_instruction));
    out.push_str(&request_block(view));
    out.push_str(&format!(
        "\n【输出格式】\n{{\"summary\": \"向用户转述的问题：一两句话，带必要的背景，不要照抄执行者的原话\", \"suggestion\": \"approve\", \"reason\": \"你这样建议的理由（一句话）\"}}\nsuggestion 只能是下面四种之一：\n{DECISION_FORMS}\n"
    ));
    out
}

/// 人工审核第二步：请分派者把用户的答复转达给执行者。
pub fn relay_prompt(
    step_title: &str,
    step_instruction: &str,
    view: &RequestView<'_>,
    user_answer: &str,
) -> String {
    let mut out = String::from(
        "你是任务分派者。用户已经对执行者的请求作出答复，请把它转达给执行者：说成执行者能直接照做的一两句话，不要添加用户没有说过的决定。\n\n",
    );
    out.push_str(JSON_ONLY);
    out.push_str("\n\n");
    out.push_str(&step_block(step_title, step_instruction));
    out.push_str(&request_block(view));
    out.push_str(&format!("【用户的答复】\n{}\n", user_answer.trim()));
    out.push_str("\n【输出格式】\n{\"reply\": \"转达给执行者的话\"}\n");
    out
}

// ── 执行者 ──────────────────────────────────────────────────────────────

/// 执行者怎么报步骤结果（2026-12-10 第四个测试包反馈第 5 条）。由接入层按**能力位**（运行时里会注册
/// `jishu_step_result` 的通道才声明，见 `AgentCapabilities::STEP_RESULT_TOOL`）和随包扩展开没开判定后
/// 告诉引擎（[`super::service::CommandCenterService::step_report`]）。用户裁决「只有内置 jishu agent 用内部
/// 工具，判定按智能体写死，不做能力探测」：写死的位置就是那一家智能体的能力位声明；引擎不按身份认
/// 任何一家智能体（同主智能体交动作的 [`super::talk::LeadHandoff`]，DEVELOP_READ §4）。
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

/// 结束方式：明文 STEP_RESULT 行（其它智能体照旧；工具报不成时内置 agent 也按它兜底——
/// 明文兜底解析一直保留）。
fn completion_block_text() -> String {
    "结束时，回复的最后一行必须是下面两行之一（单独成行，原样照写）：\n\
STEP_RESULT: done\n\
表示本步骤已完成。在这行之前用几句话说明你做了什么、改了哪些文件、怎么验证的。\n\
STEP_RESULT: blocked — <原因>\n\
表示你无法继续、需要有人决定。原因写清楚：缺什么、要谁决定什么。\n"
        .to_string()
}

/// 结束方式：调用 jishu_step_result 工具上报（运行时带这个工具的执行者用这个写法）。
fn completion_block_tool() -> String {
    format!(
        "结束时，先用几句话说明你做了什么、改了哪些文件、怎么验证的（这是给人看的），然后调用 {tool} 工具上报结果：\
status 填 done（本步骤已完成）或 blocked（无法继续、需要有人决定；reason 写清楚缺什么、要谁决定什么）。\
不要在回复里写 STEP_RESULT 行。\n\
工具报错、或没收到「已上报」的回执时：重试一次；仍不成就改按老办法收场——回复的最后一行单独成行写 \
STEP_RESULT: done 或 STEP_RESULT: blocked — <原因>，并说明工具没调成。不要让这一步悬着没有结果。\n",
        tool = super::talk::STEP_RESULT_TOOL
    )
}

fn completion_block(report: StepReport) -> String {
    match report {
        StepReport::Tool => completion_block_tool(),
        StepReport::Text => completion_block_text(),
    }
}

/// 一轮结尾的提醒（返工 / 推进 / 打断并继续的短指令用）：按收尾方式选。
fn completion_reminder(report: StepReport) -> &'static str {
    match report {
        StepReport::Tool => {
            "（完成后仍然先用几句话说明做了什么、怎么验证的，然后用 jishu_step_result 工具上报结果；工具不成再按 STEP_RESULT 行的老办法收场。）\n"
        }
        StepReport::Text => "（完成后仍然以 STEP_RESULT 行结束回复。）\n",
    }
}

fn tier_rule(tier: Tier) -> &'static str {
    match tier {
        Tier::FullAuto => {
            "本任务为全托管：需要确认的操作请直接按你的建议执行，不要停下来等待确认。"
        }
        Tier::SmartReview => {
            "需要确认时正常发起工具审批或提问，会由任务分派者处理；按答复继续即可。不要在正文里向用户喊话后停住等待。"
        }
        Tier::ManualReview => {
            "需要确认时正常发起工具审批或提问，会由任务分派者转交用户处理；按答复继续即可。不要在正文里向用户喊话后停住等待。"
        }
    }
}

/// 给执行者的步骤指令。`note` 是附注（自动重试 / 重新执行等），可为空。
/// `report` 是收尾方式（2026-12-10 反馈第 5 条，见 [`StepReport`]）：运行时带工具的调工具上报，
/// 其余照旧在回复最后一行写 STEP_RESULT 行。
pub fn executor_prompt(step: &Step, task: &Task, note: &str, report: StepReport) -> String {
    executor_prompt_with_history(step, task, note, &[], report)
}

/// 给执行者的步骤指令；第 2 批起带「前情」——前面批次每一步的标题、状态与产出摘要
/// （由 `batch_prompts::prior_context` 按档案生成，不靠分派者转述）。`history` 是这个
/// 步骤所属批次之前的各批；为空时不带这一段（第 1 批与引入批次之前完全一样）。
pub fn executor_prompt_with_history(
    step: &Step,
    task: &Task,
    note: &str,
    history: &[BatchRecord<'_>],
    report: StepReport,
) -> String {
    let mut out = String::from(
        "你正在执行一个多步骤任务中的一个步骤。安排这个任务的是任务分派者；你看不到分派者的对话，也看不到其它步骤，不需要向任何人解释任务全貌。\n\n",
    );
    out.push_str(&goal_block(&task.goal, task.acceptance.as_deref()));
    let prior = super::batch_prompts::prior_context(history);
    if !prior.is_empty() {
        out.push_str(&prior);
        out.push('\n');
    }
    out.push_str(&format!(
        "【本步骤】第 {} 步：{}\n",
        step.position, step.title
    ));
    out.push_str(&format!("【本步骤指令】\n{}\n", step.instruction.trim()));
    let note = note.trim();
    if !note.is_empty() {
        out.push_str(&format!("\n【附注】\n{note}\n"));
    }
    out.push_str("\n【执行要求】\n");
    out.push_str("1. 只完成本步骤。不要改做其它步骤的内容，不要自行扩大范围。\n");
    out.push_str(&format!("2. {}\n", tier_rule(task.tier)));
    out.push_str("3. ");
    out.push_str(&completion_block(report));
    out
}

/// 复核要求返工：把返工指令发回同一个执行者会话。
pub fn rework_prompt(
    step: &Step,
    note: &str,
    rework_instruction: &str,
    report: StepReport,
) -> String {
    let mut out = format!(
        "任务分派者复核了你刚才对「{}」这一步的执行，结论是：需要返工。\n\n",
        step.title
    );
    let note = note.trim();
    if !note.is_empty() {
        out.push_str(&format!("【复核意见】\n{note}\n\n"));
    }
    out.push_str(&format!(
        "【返工指令】\n{}\n\n请只针对返工指令修改，完成后",
        rework_instruction.trim()
    ));
    out.push_str(completion_reminder(report));
    out
}

/// 推进：用户补一句话，作为新一轮发给执行者。
pub fn follow_up_prompt(step: &Step, message: &str, report: StepReport) -> String {
    let mut out = format!(
        "用户对「{}」这一步补充了下面的话，请照做并继续完成本步骤：\n\n{}\n\n",
        step.title,
        message.trim()
    );
    out.push_str(completion_reminder(report));
    out
}

/// 分派者「打断并继续」：卡住的那一轮已被打断，分派者的话作为新一轮发到同一会话。
pub fn resume_prompt(step: &Step, idle_secs: u64, instruction: &str, report: StepReport) -> String {
    let mut out = format!(
        "你刚才执行「{}」这一步时停住了：已经有 {} 秒没有新进展（多半是某条命令一直没有返回），任务分派者打断了那一轮，让你接着做。之前做完的都还在，不要从头重来；卡住的那件事换一种做法。\n\n【分派者的要求】\n{}\n\n",
        step.title,
        idle_secs,
        instruction.trim()
    );
    out.push_str(completion_reminder(report));
    out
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
