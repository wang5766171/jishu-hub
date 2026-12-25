//! 用户在常规会话页里和分派者（主智能体）说话（v0.10.0 公司实测反馈轮第 6 条 → 装包后第二轮反馈，
//! 用户：「直接用常规会话的对话页面就行，没有任何区别……包括各种插件都复用支持即可」）。
//!
//! 分派者的会话就是一条普通会话：人在指挥台右栏的「会话」页签里用常规会话页看它、在里面打字
//! （和别的会话没有区别，插件都在）。分工不变——分派者负责理解人的意思并决定做什么，引擎
//! （确定性代码）负责执行与预算。两件事落在数据层：
//!
//! - **发出去的话带一段看不见的说明**（[`talk_context_block`]）：任务现状 + 分派者能替人做的
//!   三件事（给某一步补话 / 调整方案 / 安排下一批）+ 回答的格式约定。它作为 `<JISHU-TASK-TALK>`
//!   注入块附在用户消息后面，走记忆引导块同一套机制：回放时剥掉，界面上只有人打的那句
//!   （`send_message` 入口追加，`internal_prompts` 剥离）。
//! - **回合结束后引擎读它的回答**（[`CommandCenterService::finish_lead_reply`]）：回答是写给
//!   用户看的话；要引擎做事时在末尾附一个 ```jishu-action 代码块。引擎只认这个块
//!   （[`parse_lead_action`]），按它做事：补话 = 替它点「推进」，调整方案 = 走「重新分派」
//!   （照旧过方案校验与确认门，后台跑），安排下一批 = 走「安排下一批」（照旧过确认门，后台跑）。
//!   用户裁决原话「我这的子任务就是指的在当前任务控制台增加一个批次任务，通过会话不需要支持
//!   创建一个新任务」：会话里说的「子任务」就是下一批，**不**另起新任务。
//!
//! 引擎自己问分派者的那些轮次（出方案 / 复核 / 处置 / 裁决）带 `<JISHU-LEAD-TURN>` 标记
//! （[`super::launcher`] 加的），读会话时整理过才给人看（[`project_lead_engine_turns`]）：
//! 出方案的轮次留下思考过程与工具调用，落了地的方案换成方案卡片；其余轮次整轮不给
//! 人看。流式期间同理（v0.10.0 装包后第七轮反馈第 2 条）：出方案的轮次思考与工具实时可见、
//! 写给引擎的文字不发往界面，其余引擎轮次的事件一条都不发——会话页里只留人和分派者的对话。

use std::sync::Arc;

use serde::{Deserialize, Serialize};

use super::dispatch::MAX_REPLAN_RETRIES;
use super::launcher::Role;
use super::model::*;
use super::service::CommandCenterService;
use crate::agent::internal_prompts;
use crate::session::{ContentBlock, Message};

/// 分派者想让引擎做的一件事。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TalkAction {
    /// 给某一步补一句话（`step` 是人写的步骤序号 / 方案里的 id）。
    Instruct { step: String, text: String },
    /// 调整还没开始的步骤。
    Replan { instruction: String },
    /// 给当前任务安排下一批。
    AddBatch { instruction: String },
    /// 任务还没有方案（用户在会话里发起的）：验收标准定了（主智能体自己定的，或问过用户），请引擎出方案。
    /// acceptance 为空 = 人选了「不填」（v0.10.0 装包后第七轮反馈第 1 条）；任务里不记验收标准。
    /// `plan`：随动作一起交上来的**完整方案**（v0.10.1「出方案改成一段」第一段：主智能体在同一轮里把
    /// 方案直接交上来，引擎当场校验、合格就落地）——只有 steps 非空才有；`steps` 缺着或为空数组
    /// = 没带方案，照旧走「请分派者出方案」。
    Plan {
        acceptance: Option<String>,
        plan: Option<super::prompts::PlanDoc>,
    },
    /// 主会话的九个调度动作之一（v0.10.2 需求15 批次02，02 的 15.1）：看一步 / 让停着的这一步
    /// 接着跑 / 先放一放 / 放出来 / 调顺序 / 加一步 / 改一步 / 跳过 / 重跑——调度单步，不重写方案。
    Scheduling(super::lead_actions::LeadSchedulingAction),
    /// 给智能体贴标签（v0.10.3 需求1，确认14）：主智能体遵从了用户的要求（点名、「以后都找谁」）
    /// 之后给那个智能体贴一个标签。名字由它按这件事起；意思一样的（同名标签已经挂着）沿用已有的。
    /// 删标签不是主智能体的事（管理页的事），动作只有贴。
    TagAgent { agent: String, tag: String },
}

/// 这个任务的分派者会话在哪儿（右栏「会话」页签用常规会话页打开它）。字段名用下划线（界面 `types.ts`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LeadSessionInfo {
    pub task_id: String,
    /// 分派者会话号；方案还没出来时还没有会话 → `None`。
    pub session_id: Option<String>,
    /// 分派者会话所在的目录（hub 自己的目录，不在任何项目下；会话列表里因此看不到它）。
    pub project_path: String,
    pub project_encoded: String,
    /// 跑分派者的智能体。
    pub agent_id: String,
}

/// 分派者会话所在的目录（hub 自己的目录，不在任何项目下；会话列表里因此看不到它）。发起页——任务还没建——
/// 拿它当常规会话页的「项目」（v0.10.0 需求2 装包后第八轮反馈第 3 条）。字段名用下划线（界面 `types.ts`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LeadWorkspace {
    pub project_path: String,
    pub project_encoded: String,
}

/// 主会话（分派者会话）注入记忆该看哪些项目——**记忆集合**（v0.10.3 需求12 批次02 反馈开了头、批次03 按
/// 用户裁决扩成集合，了结 D(需求12)-1）。
///
/// 主会话跑在 hub 自己的分派者目录里（[`LeadWorkspace`]），记忆按「全局 + 当前项目」取时项目层
/// 永远是空的——它一条消息都没被注入过（2026-12-24 反馈核出）。它该带的是**任务涉及的项目的**记忆，
/// 用户的规矩（批次03 01 原话）：
/// - 任务建档时选了项目范围（`project_scope` 非空）→ 集合 = 所选项目；
/// - 方案落地 / 调整方案后 → 把任务步骤所在项目（`steps[].project_path`）并入集合；
/// - 没选范围、步骤也没落地 → 空集合，照旧什么都不带（批次02 的「已知项目首个非默认空间」退路不再走）。
///
/// 顺序：范围里的在前、步骤的在后，去重（去首尾空白、忽略尾部路径分隔符）；步骤落在默认空间的
/// 不算（默认空间不是真项目，它的记忆与任务无关，与批次02 同口径）；范围里显式写了默认空间的照取
/// （那是人选的）。全局层、指令、会话钉住不按项目走，不在这里管。哪一笔带集合里的哪几个
/// （只补新加入的 / 全集合）在注入判定里（`memory_inject::render_send`）。
pub(crate) fn lead_memory_projects(
    project_scope: &[String],
    step_projects: &[String],
) -> Vec<String> {
    let mut set: Vec<String> = Vec::new();
    for path in project_scope {
        push_unique(path, &mut set);
    }
    for path in step_projects {
        let trimmed = path.trim();
        if trimmed.is_empty() || crate::project::is_default_workspace(std::path::Path::new(trimmed))
        {
            continue;
        }
        push_unique(trimmed, &mut set);
    }
    set
}

fn push_unique(path: &str, set: &mut Vec<String>) {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return;
    }
    let key = normalized_key(trimmed);
    if !set.iter().any(|p| normalized_key(p) == key) {
        set.push(trimmed.to_string());
    }
}

/// 去重用的键：去首尾空白、去掉尾部的路径分隔符（同一个项目带不带尾部斜杠算一个）。
fn normalized_key(path: &str) -> String {
    path.trim().trim_end_matches(['/', '\\']).to_string()
}

/// 回答里引擎认的动作块的语言标记。
pub(crate) const ACTION_BLOCK_LANGUAGE: &str = "jishu-action";

/// 主智能体用来交动作的工具名（随包扩展 `jishu-lead-action.ts` 注册）。
pub(crate) const LEAD_ACTION_TOOL: &str = "jishu_action";

/// 「方案落地了」的回执标记（v0.10.1「出方案改成一段」第二段 0(b)）：对话里交上来的完整方案
/// 落地后，回执由它拼出来（[`CommandCenterService::land_handed_plan_tool`]）。读会话时靠它认出
/// 「这次工具调用交的方案真的落了地」——旧版随包扩展没把调用号带给引擎（`handed` 只有
/// `{"kind":"tool"}`），卡片位置靠回执找那次调用，不能靠参数猜。
pub(crate) const PLAN_HANDED_MARK: &str = "方案落地了";

/// 这一轮结束了、方案却没交上来时记的时间线事件（v0.10.1 第二段 3，E241）。只对「还没有方案」的
/// 任务、正常结束没交方案 / 人点了停止两种情形。不算出方案失败——前端「需要你处理」的判定
/// （`planFailureOf`）只认 `dispatch_gave_up` / `talk_action_failed`，别混进来。
pub(crate) const LEAD_NO_PLAN_EVENT: &str = "lead_no_plan";

/// 执行者用来上报步骤结果的工具名（随包扩展 `jishu-step-result.ts` 注册；2026-12-10 第四个测试包反馈
/// 第 5 条：只有内置 jishu agent 用工具上报，其它智能体照旧明文写 STEP_RESULT 行）。
pub(crate) const STEP_RESULT_TOOL: &str = "jishu_step_result";

/// 主智能体怎么把动作交给引擎。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LeadHandoff {
    /// 调用 [`LEAD_ACTION_TOOL`] 工具：这家智能体的运行时在主智能体工作目录里带这个工具（能力位
    /// `LEAD_ACTION_TOOL`），且随包扩展开着——接入层判定后告诉引擎。
    Tool,
    /// 在回复的最后写 ```jishu-action 代码块：这家智能体的运行时不带这个工具（工具是 pi 那边的扩展
    /// 注册的），或用户关了这个扩展。
    Text,
}

/// 这个任务的主智能体用哪种方式交动作（见 [`LeadHandoff`]）：`has_tool` 答「这家智能体的运行时带不带
/// `jishu_action`」——接入层交给引擎的判定（能力位 + 随包扩展开没开，
/// [`CommandCenterService::lead_handoff`]）。引擎不按身份认任何一家智能体（只问能力位不问身份）。
pub(crate) fn lead_handoff(task: &Task, has_tool: &dyn Fn(&str) -> bool) -> LeadHandoff {
    if has_tool(&task.dispatcher_agent_id) {
        LeadHandoff::Tool
    } else {
        LeadHandoff::Text
    }
}

/// 给用户消息带的说明块：任务现状 + 能做的三件事 + 回答格式。界面上看不见（回放时剥掉）。
/// 这是不带工具的措辞，**只给测试对照用**：生产代码里给主智能体拼说明块的入口都按接入层的判定选措辞
/// （[`CommandCenterService::lead_handoff`] → [`talk_context_block_with`]），没有一个入口写死不带工具。
#[cfg(test)]
pub(crate) fn talk_context_block(task: &Task, steps: &[Step]) -> String {
    talk_context_block_with(
        task,
        steps,
        LeadHandoff::Text,
        &PlanMaterials::default(),
        &super::lead_view::LeadExtras::default(),
    )
}

/// [`talk_context_block`] 的本体：动作怎么交由调用方指定（两种措辞的单测都要钉）；
/// `plan_materials` 是出方案要用的材料（任务还没有方案时拼在起手规则后面，第三段 1；已有方案的
/// 任务用不上）。材料由调用方读好（[`PlanMaterials::of_task`]），同步函数不做档案库操作。
pub(crate) fn talk_context_block_with(
    task: &Task,
    steps: &[Step],
    handoff: LeadHandoff,
    plan_materials: &PlanMaterials,
    extras: &super::lead_view::LeadExtras,
) -> String {
    let mut out = String::new();
    out.push_str(crate::agent::internal_prompts::TASK_TALK_OPEN);
    out.push_str(&talk_line(
        &internal_prompts::PROMPT_TASK_TALK_OPENING,
        &[],
        &[],
    ));
    out.push_str(&super::prompts::goal_seg(
        &task.goal,
        task.acceptance.as_deref(),
    ));
    out.push_str("【任务现状】");
    out.push_str(match task.status {
        TaskStatus::Pending => "还没有方案",
        TaskStatus::Dispatching => "正在出方案",
        TaskStatus::Confirming => "方案已出，等用户点「开始执行」，还没开始做",
        TaskStatus::Active => "正在执行",
        TaskStatus::Attention => "有需要人决定的事",
        TaskStatus::Done => "已完成",
        TaskStatus::Cancelled => "已取消",
    });
    out.push('\n');
    // 执行者由主智能体自己配（v0.10.3 需求1）：措辞在话术文件里，填上默认执行者；四级顺序与
    // 遵从要求后贴标签的约定（tag 动作）都在同一句里。
    out.push_str("【执行者】");
    let default_executor = task
        .executor_agent_id
        .as_deref()
        .map(str::trim)
        .filter(|a| !a.is_empty())
        .unwrap_or("（未指定）");
    out.push_str(&talk_line(
        &internal_prompts::PROMPT_TASK_TALK_EXECUTORS,
        &[],
        &[("default", default_executor)],
    ));
    out.push_str("【现在的方案】\n");
    if steps.is_empty() {
        out.push_str("（还没有步骤）\n");
    }
    let done = steps
        .iter()
        .filter(|s| s.status == StepStatus::Completed)
        .count();
    let running = steps
        .iter()
        .filter(|s| s.status == StepStatus::Running)
        .count();
    if !steps.is_empty() {
        out.push_str(&format!(
            "（共 {} 步：已完成 {done}、执行中 {running}）\n",
            steps.len()
        ));
    }
    for step in steps {
        out.push_str(&format!(
            "{}. 「{}」— {}",
            step.position,
            step.title,
            step.status.label()
        ));
        // 指定了执行者的步骤写出来（v0.10.1 需求4 T2；v0.10.3 需求1 起每个任务都写——执行者方式没了）：
        // 主智能体知道现在每一步是谁、用户已经指定过的原样写回。没写 = 默认执行者，不另写一遍。
        if let Some(agent) = step
            .agent_id
            .as_deref()
            .map(str::trim)
            .filter(|agent| !agent.is_empty())
        {
            out.push_str(&format!("；执行者：{agent}"));
        }
        if step.attention != Attention::None {
            out.push_str(&format!("（{}）", step.attention.label()));
        }
        // 第三方主会话（读回答文字、没有工具）的现状块里，每个没结束的步骤自带最近两行
        // 动态（02 的 14.2，E42）：它做不到一问一答地「看一步」，动态跟着步骤行走；带工具的
        // 主会话用 look，不占这两行。数据由调用方按时间线备好（`CommandCenterService::lead_talk_extras`）。
        if handoff == LeadHandoff::Text {
            if let Some(recent) = extras.step_recent.get(&step.id) {
                if !recent.is_empty() {
                    out.push_str(&format!("（最近：{}）", recent.join("；")));
                }
            }
        }
        out.push('\n');
    }
    // 【自你上次看过以后】（02 的 14.1）：先「发生了什么」，再「怎么回答」。空的整段不出。
    out.push_str(&extras.since_seen);
    // 措辞都在话术文件里（终审 Z-P1-8：`resources/prompts/task-talk-*.md`，登记见 `internal_prompts`）；
    // 这里只做拼装。任务目标、任务现状、步骤清单按档案算，上面已经写完。
    //
    // 动作怎么交有两种措辞（调 jishu_action 工具 / 回复最后写动作块），同一份话术里各是一个裁剪片段，
    // 由接入层的判定选。动作块曾经被模型执行成写文件（装包后产物中心里多出
    // `…/dispatcher/nul`，用户：「我想查的是为何他会写一个 nul，能不能解决，而不是不让他有写的权限」），
    // 所以两种措辞都说清动作是回复文字、引擎不读文件；带工具的那家（用户选定「给它一个交动作
    // 的工具」）走 jishu_action 工具，不再要求它在回复里写代码块。
    let handoff_clips: [(&str, bool); 2] = [
        ("tool", handoff == LeadHandoff::Tool),
        ("text", handoff == LeadHandoff::Text),
    ];
    out.push_str(&talk_line(
        &internal_prompts::PROMPT_TASK_TALK_HOW_TO_ANSWER,
        &handoff_clips,
        &[],
    ));
    if task.status == TaskStatus::Pending {
        // 在会话里发起的任务（v0.10.0 需求2 装包后第七轮反馈第 1 条、第八轮反馈第 2 条）：还没有方案时的
        // 起手规则。第 2、5 条随交动作的措辞变，是同一份话术里的片段。
        let plan_step = talk_seg(
            &internal_prompts::PROMPT_TASK_TALK_PLAN_STEP,
            &handoff_clips,
            &[],
        );
        let after_answer = talk_seg(
            &internal_prompts::PROMPT_TASK_TALK_ASKED,
            &handoff_clips,
            &[],
        );
        // 出方案要用的材料和要求（v0.10.1 第三段 1）：与考卷提示词同一份内容，拼在起手规则
        // 后面——主智能体在这一轮里就把完整方案交上来，考卷上的材料它得先拿得到。
        let brief = plan_brief_block(plan_materials, task);
        out.push_str(&talk_line(
            &internal_prompts::PROMPT_TASK_TALK_START,
            &[],
            &[
                ("plan_step", plan_step.as_str()),
                ("after_answer_step", after_answer.as_str()),
                ("plan_brief", brief.trim_end()),
            ],
        ));
    }
    out.push_str(crate::agent::internal_prompts::TASK_TALK_CLOSE);
    out
}

/// 说明块里的一段话术：登记在册的模板经统一渲染（先裁片段、后填占位符，和引擎那些轮次同一个
/// 渲染函数）后去掉尾随空白。占位符的值也先去掉尾随空白再填——模板里占位符后面那个换行就是
/// 这一段的结尾，值自己不带。
fn talk_seg(
    prompt: &'static internal_prompts::VersionedPrompt,
    clips: &[(&str, bool)],
    fills: &[(&str, &str)],
) -> String {
    super::prompt_render::render(prompt, clips, fills)
        .trim_end()
        .to_string()
}

/// [`talk_seg`] 再补上结尾的换行：说明块里每一段都以一个换行收尾。
fn talk_line(
    prompt: &'static internal_prompts::VersionedPrompt,
    clips: &[(&str, bool)],
    fills: &[(&str, &str)],
) -> String {
    let mut line = talk_seg(prompt, clips, fills);
    line.push('\n');
    line
}

/// 出方案要用的材料（考卷提示词里那几样：可用项目、是否限定了范围；v0.10.1「出方案改成一段」
/// 第三段 1）。[`talk_context_block_with`] 是同步函数，读档案库的事由调用方做好传进来
/// （[`CommandCenterService::lead_talk_block`]、`lifecycle::open_lead_conversation`，都用
/// [`PlanMaterials::of_task`]）。
#[derive(Clone)]
pub(crate) struct PlanMaterials {
    /// 考卷上要列的项目（v0.10.2 需求15，02 第 7 节起没限定范围时带上限：任务用到的 + 最近
    /// 用过的 30 个），按任务的项目范围筛好（`prompts::projects_in_scope`，和 `run_dispatch`
    /// 同一个算法）。
    pub projects: Vec<KnownProject>,
    /// 没限定范围时上面清单里没有列出来的项目数。
    pub projects_omitted: usize,
    /// 任务限定了项目范围：清单是封闭的，【可用项目】用「限定了范围」的说法。
    pub projects_locked: bool,
    /// 任务建好时记下的已知执行智能体 id（方案里 `agent` 能填谁从这里来）。
    pub known_agents: Vec<String>,
    /// 【执行者推荐】段（v0.10.3 需求1）渲染好的整段；空 = 没有可推荐的、整段不带。
    pub recommendations: String,
}

impl PlanMaterials {
    /// 按任务（范围）、它的可用项目清单、这个任务已经用到的目录备料。`used` 是任务步骤在用的
    /// 项目路径：没限定范围时它们必须列在清单最前（02 第 7 节）。`records` / `tags` 是数据集的
    /// 台账与标签（v0.10.3 需求1），【执行者推荐】段按它们算——调用方先读好传进来。
    pub(crate) fn of_task(
        task: &Task,
        context: &TaskContext,
        used: &[String],
        records: &[super::agent_dataset::RecordRow],
        tags: &[super::agent_dataset::AgentTagRow],
    ) -> PlanMaterials {
        let listed: Vec<KnownProject> =
            super::prompts::projects_in_scope(&context.known_projects, &task.project_scope)
                .into_iter()
                .cloned()
                .collect();
        let locked = !task.project_scope.is_empty();
        let (projects, projects_omitted) = if locked {
            (listed, 0)
        } else {
            super::prompts::capped_projects(&listed, used, super::prompts::EXAM_PROJECTS_CAP)
        };
        let default_executor = task
            .executor_agent_id
            .as_deref()
            .map(str::trim)
            .unwrap_or_default();
        // 【执行者推荐】（v0.10.3 需求1，确认15）：台账按角色算排序，只列这个任务能被分派的智能体。
        let recommendations =
            super::prompts::agent_recommendations_seg(&super::agent_dataset::recommendation_lines(
                &super::agent_dataset::recommend_executors(&records, &tags, &context.known_agents),
                default_executor,
            ));
        PlanMaterials {
            projects,
            projects_omitted,
            projects_locked: locked,
            known_agents: context.known_agents.clone(),
            recommendations,
        }
    }
}

/// 空材料（测试用：不带项目的对照）。
#[cfg(test)]
impl Default for PlanMaterials {
    fn default() -> PlanMaterials {
        PlanMaterials {
            projects: Vec::new(),
            projects_omitted: 0,
            projects_locked: false,
            known_agents: Vec::new(),
            recommendations: String::new(),
        }
    }
}

/// 说明块里【出方案的要求】起的整段（v0.10.1 第三段 1）：主智能体在对话里交完整方案，得先拿得到
/// 考卷上的那些材料——【可用项目】【拆分要求】【每一步怎么写】与考卷提示词**同一份内容**
/// （公共段模板，谁用谁渲染，不抄两份），【可用项目】按任务的项目范围筛。骨架与末尾 `agent`
/// 字段那一句在 `task-plan-brief.md` 模板里（三种措辞是裁剪片段）。
pub(crate) fn plan_brief_block(materials: &PlanMaterials, task: &Task) -> String {
    // `agent` 能填什么：前面【执行者】讲的是规则，这里补可选项与推荐。要把 id 列出来——校验对
    // 清单外的 id 不报错、悄悄换回默认执行者，主智能体拿不到 id 只能猜，用户点名换执行者的那一步
    // 就悄悄换了人。哪些算「默认之外的」和考卷【执行智能体】是同一份判定（`prompts::other_agents`）；
    // 【执行者推荐】段和考卷同一份拼法（v0.10.3 需求1）。
    let default_executor = task
        .executor_agent_id
        .as_deref()
        .map(str::trim)
        .unwrap_or_default();
    let others = super::prompts::other_agents(default_executor, &materials.known_agents);
    let others = others.join("、");
    let recommendations = materials.recommendations.as_str();
    let projects = super::prompts::projects_seg(
        &materials.projects,
        materials.projects_omitted,
        materials.projects_locked,
    );
    // Worktree 模式（v0.10.2 需求16）：说明块和考卷带同一份【Worktree 模式】段与划树的规则、
    // 带 worktree 字段的样例；没开的任务一处都不带（与从前逐字相同）。
    let worktree = if task.worktree_mode {
        super::prompts::worktree_mode_seg(
            task.integration_branch
                .as_deref()
                .map(str::trim)
                .filter(|b| !b.is_empty())
                .unwrap_or("（还没记下，按主检出当前的分支）"),
        )
    } else {
        String::new()
    };
    super::prompt_render::render(
        &internal_prompts::PROMPT_TASK_PLAN_BRIEF,
        &[
            ("agent_no_others", others.is_empty()),
            ("agent_others", !others.is_empty()),
        ],
        &[
            ("projects", projects.as_str()),
            ("worktree", worktree.as_str()),
            (
                "split_rules",
                super::prompts::split_rules_seg(task.worktree_mode).as_str(),
            ),
            (
                "plan_format",
                super::prompts::plan_format_seg(task.worktree_mode).as_str(),
            ),
            ("recommendations", recommendations),
            ("others", others.as_str()),
        ],
    )
}

/// 分派者回答里的动作块读出来是什么（单数读法，测试钉格式用；引擎执行看 [`read_lead_actions`]）。
#[derive(Debug, PartialEq, Eq)]
#[cfg(test)]
pub(crate) enum LeadAction {
    /// 回答里没有动作块：只是说话。
    None,
    /// 有，而且认得。
    Action(TalkAction),
    /// 有动作块，但里面的 JSON 认不出（写了却执行不了——要明说，不能一声不响）。
    Malformed,
}

/// 工具交来动作后回给它的回执的开头（[`describe_lead_action`]）。读会话时只把**引擎收下了**的那次调用画成小条——
/// 按这个开头认，不按「参数像不像一个动作」认：引擎没收下的（会话不对、动作认不出、参数校验没过）留着工具卡，
/// 不然一次没交上的调用看上去和交上了一样。
pub(crate) const LEAD_ACTION_ACCEPTED: &str = "已交给引擎";

/// 分派者经 `jishu_action` 工具交来的动作：参数就是动作块里那个 JSON 对象。
/// 认不出时回它一句它好改的话（工具结果原样给它看）——引擎这边什么都不做，不算「写坏了」。
pub(crate) fn parse_lead_tool_action(value: &serde_json::Value) -> Result<TalkAction, String> {
    parse_action_value(&normalize_lead_tool_action(value)).ok_or_else(|| {
        "动作认不出来，没有交上。参数是一个对象，type 只能是 plan / instruct / replan / add_batch\
         / look / continue / hold / release / skip / retry / move / add_step / edit_step / tag 之一：\
         plan 带 acceptance（用户选了「不填」就给空字符串），要直接交完整方案就再带 title 和 steps\
        （steps 是数组，每一步要有 instruction 和 project）；instruct 带 step 和 text；\
         replan、add_batch 带 instruction（只带 instruction 的必须写明是 replan 还是 add_batch）；\
         九个调度动作都要写明 type，带 step（步骤序号或方案里的步骤 id）；\
         tag 带 agent（智能体 id）和 tag（标签名）。"
            .to_string()
    })
}

/// 工具交来的动作先理一下，再按回复里动作块的老规矩去认（[`parse_action_value`]）。改的是拷贝，不动传进来的值。
/// - **没写类型、但带的字段只对得上一种动作时把类型补上**：只带 acceptance 是 plan，只带 step 和 text 是 instruct。
///   带 instruction 的有两种可能（replan / add_batch），补不了——留给认动作那一步回原因。12-05 实机 12 次里
///   1 次：模型只给了 acceptance、漏了 type，工具参数校验没过，它又交了一遍才成功。能看出来的就别让它跑第二趟。
/// - **验收标准写成一组条目时并成一段**（每条一行）。
///
/// 读会话画小条时理的是同一份拷贝，所以小条里的动作和引擎记下的一致。
pub(crate) fn normalize_lead_tool_action(value: &serde_json::Value) -> serde_json::Value {
    let mut action = value.clone();
    let Some(object) = action.as_object_mut() else {
        return action;
    };
    let present = |object: &serde_json::Map<String, serde_json::Value>, key: &str| {
        object.get(key).is_some_and(|field| !field.is_null())
    };
    let blank_type = match object.get("type") {
        None | Some(serde_json::Value::Null) => true,
        Some(serde_json::Value::String(kind)) => kind.trim().is_empty(),
        Some(_) => false,
    };
    if blank_type {
        object.remove("type");
        let shape = (
            present(object, "acceptance"),
            present(object, "step"),
            present(object, "text"),
            present(object, "instruction"),
            present(object, "title"),
            present(object, "steps"),
        );
        let inferred = match shape {
            // step + text 是 instruct（title / steps 不和它一起出现；真混着出现就让模型写明 type）。
            (false, true, true, false, _, _) => Some("instruct"),
            // 带 instruction 的补不了：replan / add_batch 都带。
            (_, _, _, true, _, _) => None,
            // 带验收标准，或带 title / steps：都是 plan。
            (true, false, false, _, _, _) => Some("plan"),
            (_, false, false, _, true, _) | (_, false, false, _, _, true) => Some("plan"),
            _ => None,
        };
        if let Some(kind) = inferred {
            object.insert("type".to_string(), serde_json::json!(kind));
        }
    }
    let joined = match object.get("acceptance") {
        Some(serde_json::Value::Array(items)) => Some(
            items
                .iter()
                .filter_map(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|line| !line.is_empty())
                .collect::<Vec<_>>()
                .join("\n"),
        ),
        _ => None,
    };
    if let Some(joined) = joined {
        object.insert("acceptance".to_string(), serde_json::json!(joined));
    }
    action
}

/// 工具交来动作后回给它的回执（「已交给引擎」）。只说交上了什么，不说引擎会怎么执行。
/// （带完整方案的 plan 走不到这里：它不记动作，回执由校验落地的结果决定，见
/// `land_handed_plan_tool`。）
pub(crate) fn describe_lead_action(action: &TalkAction) -> String {
    match action {
        TalkAction::Plan { .. } => format!(
            "{LEAD_ACTION_ACCEPTED}：验收标准记下了，接下来会请你出方案（那是另外一轮）；\
             要出方案就在这一轮里再调用一次，把 title 和 steps 带上。"
        ),
        TalkAction::Instruct { step, .. } => {
            return format!("{LEAD_ACTION_ACCEPTED}：给第 {step} 步补了一句话。")
        }
        TalkAction::Replan { .. } => {
            format!(
                "{LEAD_ACTION_ACCEPTED}：调整方案（照旧过校验；要不要点「开始执行」看审批档）。"
            )
        }
        TalkAction::AddBatch { .. } => {
            format!(
                "{LEAD_ACTION_ACCEPTED}：给当前任务安排下一批（要不要点「开始执行」看审批档）。"
            )
        }
        // 九个调度动作当场就做、回执照结果说（`land_handed_scheduling_tool`）；走到这里的只有
        // 「同一轮里同一个动作交了两遍」的那一遍——照实说做了，不跑第二趟。
        TalkAction::Scheduling(action) => {
            format!("{LEAD_ACTION_ACCEPTED}：{}。", action.done_phrase())
        }
        TalkAction::TagAgent { agent, tag } => {
            format!(
                "{LEAD_ACTION_ACCEPTED}：要给 {agent} 贴的标签「{tag}」记下了，这轮结束时贴上；\
                     已经带着同名标签的就沿用已有的，不重复起。"
            )
        }
    }
}

/// 回答里的动作块逐个读出来（按出现先后）：认得出的 `Ok`，认不出的 `Err`。没有动作块 → 空。
///
/// 围栏没收尾也算（装包后第四轮反馈实测：flash 回答到结尾常常不写收尾的 ```，正文停在 `"}`——
/// 只认成对围栏时这个动作块就被当成没有，引擎什么也不做，人在会话里说了怎么改、方案却不动）。
///
/// 围栏是三个**或更多**反引号（装包后第八轮反馈复测：flash 的一句回答里带着行内代码，动作块围成了
/// 四个——只认三个时语言标记前多出一个反引号、对不上，动作块被当成没有；界面上那颗「主智能体的决定」
/// 照画，任务却停在待出方案）。
fn read_action_blocks(text: &str) -> Vec<Result<TalkAction, ()>> {
    let mut blocks: Vec<Result<TalkAction, ()>> = Vec::new();
    let mut rest = text;
    while let Some(start) = rest.find("```") {
        let open = fence_run_len(&rest[start..]);
        let after = &rest[start + open..];
        let (lang, body) = after.split_once('\n').unwrap_or((after, ""));
        let (body, tail) = match after.find("```") {
            // 收尾围栏从语言那一行的开头找：句子中间的行内代码（```x```）后面换行再写动作块时，
            // 真动作块的开头不会被当成前一段的收尾吃掉（二轮评审 R2-A P2-5）。
            Some(end) => (
                body[..end.saturating_sub(lang.len() + 1)].trim(),
                &after[end + fence_run_len(&after[end..])..],
            ),
            // 没有收尾的围栏：后面的全当块内容（写到结尾就停了）。
            None => (body.trim(), ""),
        };
        if lang.trim() == ACTION_BLOCK_LANGUAGE {
            blocks.push(parse_action_doc(body).ok_or(()));
        }
        rest = tail;
    }
    blocks
}

/// 从分派者的回答里认出它想让引擎做的事：**只看最后一个** ```jishu-action 代码块；没有的话，整段就是
/// 一个带 action 的 JSON 对象也算（老会话里它可能还按旧格式答）。都不是 → [`LeadAction::None`]。
///（引擎执行用的是 [`read_lead_actions`]，一轮里的几个都算；这个单数读法留给测试钉格式。围栏怎么认、
/// 一行围栏都没写把动作 JSON 直接贴在话的后面，都见 [`read_action_blocks`] 和 [`trailing_bare_action`]。）
#[cfg(test)]
pub(crate) fn read_lead_action(text: &str) -> LeadAction {
    match read_action_blocks(text).pop() {
        Some(Ok(action)) => LeadAction::Action(action),
        Some(Err(())) => LeadAction::Malformed,
        None => match parse_legacy_action(text).or_else(|| trailing_bare_action(text)) {
            Some(action) => LeadAction::Action(action),
            None => LeadAction::None,
        },
    }
}

/// 一轮里它想让引擎做的所有事（回合结束时引擎逐个执行，v0.10.0 终审 Z-P1-6：用户一句话要两件事，它就写
/// 两个块）：回复文字里的动作块按出现先后。一行围栏都没写、把动作 JSON 直接贴在话的后面，或整段就是老格式
/// 的 JSON——那只有一件。
pub(crate) struct LeadActions {
    pub actions: Vec<TalkAction>,
    /// 写了动作块、里面的 JSON 认不出的个数：那几件做不了，要明说。
    pub unreadable: usize,
}

pub(crate) fn read_lead_actions(text: &str) -> LeadActions {
    let blocks = read_action_blocks(text);
    let mut actions = Vec::new();
    let mut unreadable = 0;
    for block in &blocks {
        match block {
            Ok(action) => actions.push(action.clone()),
            Err(()) => unreadable += 1,
        }
    }
    if blocks.is_empty() {
        if let Some(action) = parse_legacy_action(text).or_else(|| trailing_bare_action(text)) {
            actions.push(action);
        }
    }
    LeadActions {
        actions,
        unreadable,
    }
}

/// 回答的**结尾**是一段没加代码块的动作 JSON（装包后第八轮反馈复测 SF-3：flash 有一次把动作直接贴在话的
/// 后面，一个反引号都没写——只认代码块时它被当成没有，任务停在待出方案）。只认「后面只剩空白」的那一个；
/// 它必须在所有围栏的外面——围栏里包着的（别的语言标记、或者围栏没收尾）是在举例说明格式，不是给引擎的。
/// 认不出是动作（键不对、缺字段）就不算，也不报「写坏了」：没有围栏，说不准它是不是想交给引擎。
fn trailing_bare_action(text: &str) -> Option<TalkAction> {
    let object = &text[trailing_bare_action_range(text)?];
    let value = serde_json::from_str::<serde_json::Value>(object).ok()?;
    parse_action_value(&value)
}

/// [`trailing_bare_action`] 认的那一段在原文里的位置（读会话时给界面补围栏也按它找）。
fn trailing_bare_action_range(text: &str) -> Option<std::ops::Range<usize>> {
    let trimmed = text.trim_end();
    if !trimmed.ends_with('}') {
        return None;
    }
    let mut from = 0;
    while let Some(offset) = text[from..].find('{') {
        let start = from + offset;
        if start >= trimmed.len() {
            break;
        }
        let candidate = &text[start..];
        let Some(object) = super::prompts::extract_json_object(candidate) else {
            from = start + 1;
            continue;
        };
        // 先看它是不是结尾（几乎每个都不是），是的话再数它前面的围栏。
        let is_last = candidate[object.len()..].trim().is_empty();
        if !is_last || count_fence_runs(&text[..start]) % 2 == 1 {
            from = start + 1;
            continue;
        }
        return Some(start..start + object.len());
    }
    None
}

/// `text` 里围栏（三个或更多连续反引号）有几串。
fn count_fence_runs(text: &str) -> usize {
    let mut rest = text;
    let mut runs = 0;
    while let Some(start) = rest.find("```") {
        runs += 1;
        rest = &rest[start + fence_run_len(&rest[start..])..];
    }
    runs
}

/// 只要动作本身（测试用）：认不出 / 没有都算 `None`。
#[cfg(test)]
pub(crate) fn parse_lead_action(text: &str) -> Option<TalkAction> {
    match read_lead_action(text) {
        LeadAction::Action(action) => Some(action),
        _ => None,
    }
}

/// 整段回答就是一个带 action 的 JSON 对象（老会话里它可能还按旧格式答）。
fn parse_legacy_action(text: &str) -> Option<TalkAction> {
    #[derive(Deserialize)]
    struct LegacyDoc {
        #[serde(default)]
        action: Option<serde_json::Value>,
    }
    let legacy: Option<LegacyDoc> = if text.trim_start().starts_with('{') {
        super::prompts::parse_json(text.trim())
    } else {
        None
    };
    legacy?.action.and_then(|value| parse_action_value(&value))
}

fn parse_action_doc(block: &str) -> Option<TalkAction> {
    let value: serde_json::Value = super::prompts::parse_json(block)?;
    parse_action_value(&value)
}

fn parse_action_value(value: &serde_json::Value) -> Option<TalkAction> {
    let kind = value.get("type")?.as_str()?;
    match kind {
        "instruct" => {
            let step = match value.get("step")? {
                serde_json::Value::String(s) => s.trim().to_string(),
                serde_json::Value::Number(n) => n.to_string(),
                _ => return None,
            };
            let text = value.get("text")?.as_str()?.trim().to_string();
            if step.is_empty() || text.is_empty() {
                return None;
            }
            Some(TalkAction::Instruct { step, text })
        }
        "plan" => {
            let acceptance = value
                .get("acceptance")
                .and_then(|a| a.as_str())
                .map(str::trim)
                .filter(|a| !a.is_empty())
                .map(str::to_string);
            // steps 写着却不成形 → 整个动作认不出（回它一句好改的话），不要当成一份方案。
            let plan = match plan_handed_in(value) {
                Ok(plan) => plan,
                Err(()) => return None,
            };
            Some(TalkAction::Plan { acceptance, plan })
        }
        "replan" | "add_batch" => {
            let instruction = value.get("instruction")?.as_str()?.trim().to_string();
            if instruction.is_empty() {
                return None;
            }
            if kind == "replan" {
                Some(TalkAction::Replan { instruction })
            } else {
                Some(TalkAction::AddBatch { instruction })
            }
        }
        // 九个调度动作（v0.10.2 需求15 批次02）：工具和回复里的动作块共用这一份解析。
        "look" | "continue" | "hold" | "release" | "skip" | "retry" | "move" | "add_step"
        | "edit_step" => {
            super::lead_actions::LeadSchedulingAction::parse(value).map(TalkAction::Scheduling)
        }
        // 贴标签（v0.10.3 需求1）：带 agent（智能体 id）和 tag（标签名）。
        "tag" => {
            let agent = value.get("agent")?.as_str()?.trim().to_string();
            let tag = value.get("tag")?.as_str()?.trim().to_string();
            if agent.is_empty() || tag.is_empty() {
                return None;
            }
            Some(TalkAction::TagAgent { agent, tag })
        }
        _ => None,
    }
}

/// 动作里带没带完整方案（`title` + `steps`，每一步的形状就是 [`super::prompts::PlanStep`]）：
/// `Err(())` = `steps` 写着却不成形（不是数组、或里面有明显不成形的——没有给执行者的指令），
/// 不是一份能执行的方案，整个动作按「认不出」回一句好改的话。`Ok(None)` = 没带方案（`steps`
/// 缺着、是 null 或空数组）：只交了验收标准，照旧走「请分派者出方案」。
fn plan_handed_in(value: &serde_json::Value) -> Result<Option<super::prompts::PlanDoc>, ()> {
    let steps = match value.get("steps") {
        None | Some(serde_json::Value::Null) => return Ok(None),
        Some(serde_json::Value::Array(items)) => items,
        // 不是数组：写着 steps 却不是一份方案。
        Some(_) => return Err(()),
    };
    if steps.is_empty() {
        return Ok(None);
    }
    use serde::Deserialize as _;
    let steps: Vec<super::prompts::PlanStep> = steps
        .iter()
        .map(super::prompts::PlanStep::deserialize)
        .collect::<Result<_, _>>()
        .map_err(|_| ())?;
    if steps.iter().any(|step| step.instruction.trim().is_empty()) {
        return Err(());
    }
    let title = value
        .get("title")
        .and_then(|t| t.as_str())
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_string);
    Ok(Some(super::prompts::PlanDoc { title, steps }))
}

/// `jishu_action` 交上来的动作怎么回（[`CommandCenterService::record_lead_tool_action`] 的收据）。
/// 大多数动作同步就能定回执；带了**完整方案**的 plan 要读写档案库（校验 + 落地，异步），回执由
/// 落地的结果决定——调用方（`pi_rpc_runtime::hub_invoke` 桥）起独立任务去做。
#[derive(Debug)]
pub(crate) enum LeadToolReceipt {
    /// 回执已经定好：动作记下了，回合结束时随回复一起交给 [`CommandCenterService::finish_lead_reply`]。
    Done(String),
    /// 带了完整方案的 plan：**不**记动作，交给调用方去校验落地（[`CommandCenterService::land_handed_plan_tool`]）。
    HandedPlan {
        /// 动作针对的任务。
        task_id: String,
        /// 解好的动作（验收标准 + 方案）。
        action: TalkAction,
    },
    /// 「给某一步补一句话」：**不**记动作，交给调用方当场去做（[`CommandCenterService::land_handed_instruct_tool`]），
    /// 回执照做成的结果说（2026-12-14 公司体验反馈第 7 条）。
    HandedInstruct {
        /// 动作针对的任务。
        task_id: String,
        /// 解好的动作（步骤 + 那句话）。
        action: TalkAction,
    },
    /// 九个调度动作之一（v0.10.2 需求15 批次02）：**不**记动作，交给调用方当场去做
    /// （[`CommandCenterService::land_handed_scheduling_tool`]），回执照做成的结果说——
    /// 做成了说结果，没做成说原因（步骤状态不对、任务在「分派中」、这一步是人停的……）。
    HandedScheduling {
        /// 动作针对的任务。
        task_id: String,
        /// 解好的动作。
        action: super::lead_actions::LeadSchedulingAction,
    },
    /// 安排下一批（v0.10.3 需求2，02 文末「补充」）：**不**记动作、当场先判前置——
    /// 它只给走完的任务用，受理那一刻就查（[`CommandCenterService::land_handed_add_batch_tool`]）：
    /// 不过就当场回能换路的原因（不让它拿着成功口吻的回执去宣布一个不会发生的安排），
    /// 过了才记动作、回合结束照旧执行。
    HandedAddBatch {
        /// 动作针对的任务。
        task_id: String,
        /// 交动作的会话（受理过了要把动作记回那一轮的收尾清单）。
        session_id: String,
        /// 解好的动作。
        action: TalkAction,
    },
}

impl LeadToolReceipt {
    /// 只关心「记下了」的调用方（既有断言、只验同步回执的用例）拿回执用。
    #[cfg(test)]
    pub(crate) fn done(self) -> String {
        match self {
            LeadToolReceipt::Done(receipt) => receipt,
            LeadToolReceipt::HandedPlan { .. }
            | LeadToolReceipt::HandedInstruct { .. }
            | LeadToolReceipt::HandedScheduling { .. }
            | LeadToolReceipt::HandedAddBatch { .. } => {
                panic!("带了完整方案的 plan、补的一句话、调度动作、安排下一批不在这里给回执（要看做的结果）")
            }
        }
    }
}

/// 方案落地时记的时间线事件（`mod.rs` 的 `run_dispatch`）：`data` = `{ plan, batch_no, reason, adjusted }`；
/// 对话里交上来的方案另带 `handed`（怎么交来的：工具调用的号 / 文字）——读会话时靠它认出卡片画在
/// 哪条消息后面（第二段做）。
/// 界面的「动态」不显示它——它只用来在读会话时认出哪条回复是落了地的方案（装包后第四轮反馈）。
pub(crate) const PLAN_ADOPTED_EVENT: &str = "plan_adopted";
/// 方案卡片在会话里占的代码块语言：读会话时把落了地的方案换成一条只有这种代码块的助手消息，
/// 会话插件（`session.command-center-plan-card`）把它画成卡片。
pub(crate) const PLAN_CARD_LANGUAGE: &str = "jishu-plan";
/// 这是不是出方案的引擎轮次（标记 / 等回音记录里的 kind）：dispatch / replan / batch。
pub(crate) fn is_plan_turn_kind(kind: &str) -> bool {
    PLAN_TURN_KINDS.contains(&kind)
}

/// 出方案的引擎轮次（标记里的 kind）：这几轮的思考与工具给人看，落了地的方案换成方案卡片。
const PLAN_TURN_KINDS: [&str; 3] = [
    DispatcherTurn::DISPATCH,
    DispatcherTurn::REPLAN,
    DispatcherTurn::BATCH,
];

/// 出方案的轮次一开头发给界面的阶段分隔线（阶段名）。分派者不出思考、不调工具时，方案出来之前会话页
/// 否则什么都没有（用户：「一开始分配阶段用户啥也看不到」）。它只在直播期间存在：前端把回合提交进
/// 消息列表时去掉它（`chat-core/live-only-dividers.ts`，同一个字）。
pub(crate) const PLAN_TURN_PHASE: &str = "task_plan";

/// 那条分隔线的标题：出方案的几种轮次各一句；别的轮次的事件一条都不发界面，没有标题。
pub(crate) fn plan_turn_title(kind: &str) -> Option<&'static str> {
    match kind {
        DispatcherTurn::DISPATCH => Some("正在出方案…"),
        DispatcherTurn::REPLAN => Some("正在调整方案…"),
        DispatcherTurn::BATCH => Some("正在安排下一批…"),
        _ => None,
    }
}

/// 那条分隔线在**超时之后**的说法（v0.10.1 需求4 L3）：引擎不再等这一轮了，它还在跑——人可以点停止。
/// 不是出方案的轮次 → `None`。
pub(crate) fn plan_turn_timeout_title(kind: &str) -> Option<&'static str> {
    match kind {
        DispatcherTurn::DISPATCH => {
            Some("出方案超时，已不再等待（主智能体这一轮还在跑，可以点停止）")
        }
        DispatcherTurn::REPLAN => {
            Some("调整方案超时，已不再等待（主智能体这一轮还在跑，可以点停止）")
        }
        DispatcherTurn::BATCH => {
            Some("安排下一批超时，已不再等待（主智能体这一轮还在跑，可以点停止）")
        }
        _ => None,
    }
}

/// 方案落地时随方案一起写进时间线的那一笔（`plan_adopted`，`data` = 记录本身；`record` 为空就不写）。
pub(crate) fn plan_record_event(
    task_id: &str,
    record: Option<&serde_json::Value>,
    now: i64,
) -> Option<NewEvent> {
    record.map(|data| {
        NewEvent::new(
            task_id,
            None,
            PLAN_ADOPTED_EVENT,
            String::new(),
            Some(data.clone()),
            now,
        )
    })
}

/// 引擎轮次标记里的 kind（`<JISHU-LEAD-TURN kind="…">`）；不是引擎轮次 → `None`。
/// 是不是引擎轮次只认标记前缀（`internal_prompts::engine_turn_rest`，和直播时「不交用户消息」同一个判法）；
/// 标记后面没写 kind 的（人手打内部标记才会这样）也算引擎轮次、kind 记空串——回放和直播才一致：两边都不给人看。
pub(crate) fn engine_turn_kind(message: &Message) -> Option<String> {
    if message.role != "user" {
        return None;
    }
    message.content.iter().find_map(|block| {
        let ContentBlock::Text { text, .. } = block else {
            return None;
        };
        let rest = crate::agent::internal_prompts::engine_turn_rest(text)?.trim_start();
        Some(kind_after_marker(rest).unwrap_or_default())
    })
}

/// 标记之后 `kind=` 的值。真实写法是 `kind="dispatch"`；不带引号的写法（单测里有）也认；没写 → `None`。
fn kind_after_marker(rest: &str) -> Option<String> {
    let after = rest.strip_prefix("kind=")?.trim_start();
    let kind = match after.strip_prefix('"') {
        Some(quoted) => quoted.split_once('"')?.0,
        None => after
            .split(|c: char| c.is_whitespace() || c == '<' || c == '>')
            .next()?,
    };
    (!kind.is_empty()).then(|| kind.to_string())
}

/// 这条用户消息里有没有给人看的文字（只有工具结果的那种没有）。
fn has_visible_text(message: &Message) -> bool {
    message
        .content
        .iter()
        .any(|block| matches!(block, ContentBlock::Text { text, .. } if !text.trim().is_empty()))
}

/// 压缩点标记消息（需求26）：pi_session 的 JSONL compaction 条目投影（
/// `agent/jishu_self/pi_session.rs`，v0.8.0 需求10）——role=assistant、content
/// 纯 PhaseDivider(compaction)（可带压缩花费 Notice），不挑 title（已压缩 /
/// 已取消 / 失败三态同形状）。只认纯标记：拼着正文 / 工具卡的混合消息不算。
fn is_compaction_divider_message(message: &Message) -> bool {
    message.role == "assistant"
        && !message.content.is_empty()
        && message.content.iter().all(|block| {
            matches!(block, ContentBlock::PhaseDivider { phase, .. } if phase == "compaction")
                || matches!(block, ContentBlock::Notice { .. })
        })
        && message.content.iter().any(|block| {
            matches!(block, ContentBlock::PhaseDivider { phase, .. } if phase == "compaction")
        })
}

/// 分派者回答人的那一轮：把动作块的围栏理整齐（只动 `jishu-action` 这一种）——引擎认得出没另起一行、
/// 没收尾的动作块（[`read_lead_action`]），界面上的「主智能体的决定」也要画得出来，不然会话里是一大段原文。
///
/// 它经 [`LEAD_ACTION_TOOL`] 工具交来的动作（v0.10.0 需求2 装包后）画成同一颗小条：那次调用换成一个
/// `jishu-action` 代码块（内容就是调用参数理过之后的样子）——工具卡原样留着只是一段参数 JSON。
/// `handed` 是引擎收下了的调用号（[`accepted_lead_tool_calls`]，在这之前整体认好的）：只有这些调用换小条，
/// 它们的结果那条消息在这里一并收走。引擎没收下的调用不动（参数校验没过、会话不对、动作认不出——留着工具卡
/// 让人看得到）。`no_note` 里的调用**不**换小条（v0.10.1 第二段 4：交方案的那次调用，卡片就跟在后面，
/// 再画一条带着整份方案 JSON 的小条是重复的），它的结果条照旧收走。
/// 返回 `None` = 这条消息收空了，整条不出。
fn tidy_lead_reply(
    message: Message,
    handed: &std::collections::HashSet<String>,
    no_note: &std::collections::HashSet<String>,
) -> Option<Message> {
    match message.role.as_str() {
        "assistant" => {
            let mut content: Vec<ContentBlock> = Vec::with_capacity(message.content.len());
            for block in message.content {
                match block {
                    ContentBlock::ToolUse {
                        id, name, input, ..
                    } if name == LEAD_ACTION_TOOL
                        && handed.contains(&id)
                        && !no_note.contains(&id) =>
                    {
                        let action = normalize_lead_tool_action(&input);
                        // v0.10.3 需求2 前半：「主智能体的决定」那一行被往来卡片整个取代——
                        // 调度动作、补话、调整方案、安排下一批不再画小条（往来卡片读往来记录合成）；
                        // 只有验收标准的 plan 小条照旧（它不是往来，方案卡片跟着出来）。
                        if action.get("type").and_then(|t| t.as_str()) == Some("plan") {
                            content.push(ContentBlock::Text {
                                text: format!(
                                    "```{ACTION_BLOCK_LANGUAGE}\n{}\n```",
                                    serde_json::to_string_pretty(&action).unwrap_or_default()
                                ),
                                tool_ids: Vec::new(),
                            });
                        }
                        // 非 plan：调用块整块不画（结果条在下面统一收走）。
                    }
                    ContentBlock::Text { text, tool_ids } => content.push(ContentBlock::Text {
                        text: strip_non_plan_actions(&text),
                        tool_ids,
                    }),
                    other => content.push(other),
                }
            }
            let empty = content.is_empty();
            Some(Message { content, ..message }).filter(|_| !empty)
        }
        "user" => {
            // 只收走经工具交的那几次调用的结果条；这条消息收空了就整条不出。
            let content = message
                .content
                .into_iter()
                .filter(|block| {
                    !matches!(block, ContentBlock::ToolResult { tool_use_id, .. } if handed.contains(tool_use_id))
                })
                .collect::<Vec<_>>();
            let empty = content.is_empty();
            Some(Message { content, ..message }).filter(|_| !empty)
        }
        _ => Some(message),
    }
}

/// 引擎收下了的 `jishu_action` 调用号：回执以 [`LEAD_ACTION_ACCEPTED`] 开头的那几次。调用和它的回执隔着一条消息，
/// 所以先整体认一遍再读。按回执认、不按参数认——参数看着像个动作、引擎却没收下（会话不对 / 参数校验没过）的
/// 那次不在里面，读出来还是一张工具卡。
fn accepted_lead_tool_calls(messages: &[Message]) -> std::collections::HashSet<String> {
    let calls: std::collections::HashSet<&str> = messages
        .iter()
        .filter(|message| message.role == "assistant")
        .flat_map(|message| message.content.iter())
        .filter_map(|block| match block {
            ContentBlock::ToolUse { id, name, .. } if name == LEAD_ACTION_TOOL => Some(id.as_str()),
            _ => None,
        })
        .collect();
    messages
        .iter()
        .filter(|message| message.role == "user")
        .flat_map(|message| message.content.iter())
        .filter_map(|block| match block {
            ContentBlock::ToolResult {
                tool_use_id,
                content,
                ..
            } if calls.contains(tool_use_id.as_str()) => tool_result_text(content)
                .starts_with(LEAD_ACTION_ACCEPTED)
                .then(|| tool_use_id.clone()),
            _ => None,
        })
        .collect()
}

/// 工具结果里的文字：会话落盘里是一段一段的 `{type:"text", text}`，也认直接就是一串的。
fn tool_result_text(content: &serde_json::Value) -> String {
    match content {
        serde_json::Value::String(text) => text.clone(),
        serde_json::Value::Array(parts) => parts
            .iter()
            .filter_map(|part| part.get("text").and_then(|text| text.as_str()))
            .collect::<Vec<_>>()
            .join("\n"),
        serde_json::Value::Object(_) => content
            .get("text")
            .and_then(|text| text.as_str())
            .unwrap_or_default()
            .to_string(),
        _ => String::new(),
    }
}

/// 「方案真的从这次调用交上来并落了地」的调用号：回执以 [`LEAD_ACTION_ACCEPTED`] 开头、又带着
/// [`PLAN_HANDED_MARK`] 的那几次（v0.10.1 第二段 0(b)）。旧版随包扩展没把调用号带给引擎
/// （`plan_adopted` 记录的 `handed` 只有 `{"kind":"tool"}`），读会话时靠它找卡片跟在哪个调用后面
/// ——认回执，不靠参数猜。
fn plan_handed_tool_calls(messages: &[Message]) -> std::collections::HashSet<String> {
    let calls: std::collections::HashSet<&str> = messages
        .iter()
        .filter(|message| message.role == "assistant")
        .flat_map(|message| message.content.iter())
        .filter_map(|block| match block {
            ContentBlock::ToolUse { id, name, .. } if name == LEAD_ACTION_TOOL => Some(id.as_str()),
            _ => None,
        })
        .collect();
    messages
        .iter()
        .filter(|message| message.role == "user")
        .flat_map(|message| message.content.iter())
        .filter_map(|block| match block {
            ContentBlock::ToolResult {
                tool_use_id,
                content,
                ..
            } if calls.contains(tool_use_id.as_str()) => {
                let receipt = tool_result_text(content);
                (receipt.starts_with(LEAD_ACTION_ACCEPTED) && receipt.contains(PLAN_HANDED_MARK))
                    .then(|| tool_use_id.clone())
            }
            _ => None,
        })
        .collect()
}

/// 最新一版落了地的方案折成的卡片文字（```jishu-plan 代码块，`latest: true`；读会话的两种放法
/// ——考卷那一轮里替换回复、对话里紧跟交方案的消息——用的都是这一份）。
fn plan_card_text(adopted: &[serde_json::Value], latest_adopted: Option<usize>) -> Option<String> {
    let mut card = latest_adopted.and_then(|index| adopted.get(index).cloned())?;
    if let Some(fields) = card.as_object_mut() {
        fields.insert("latest".into(), serde_json::Value::Bool(true));
    }
    Some(format!("```{PLAN_CARD_LANGUAGE}\n{card}\n```"))
}

/// 卡片自成一条消息（紧跟在交方案的那条消息后面，v0.10.1 第二段 4）。
fn plan_card_message(
    adopted: &[serde_json::Value],
    latest_adopted: Option<usize>,
) -> Option<Message> {
    plan_card_text(adopted, latest_adopted).map(|text| Message {
        role: "assistant".into(),
        content: vec![ContentBlock::Text {
            text,
            tool_ids: Vec::new(),
        }],
        timestamp: None,
        unsent: None,
        provider: None,
        model: None,
        origin: None,
    })
}

/// 这条助手消息是不是带着最新一版落了地的方案：文字直接是方案 JSON（[`is_latest_plan`] 判法），
/// 或者动作块里的 steps 和落地那版对得上（v0.10.1 第二段 4，`handed.kind == "text"` 的卡片锚点）。
fn carries_latest_plan(
    message: &Message,
    is_latest_plan: &dyn Fn(&str) -> bool,
    latest_plan: Option<&super::prompts::PlanDoc>,
) -> bool {
    let Some(doc) = latest_plan else {
        return false;
    };
    message.role == "assistant"
        && message.content.iter().any(|block| match block {
            ContentBlock::Text { text, .. } => {
                is_latest_plan(text) || latest_plan_action_block_range(text, doc).is_some()
            }
            _ => false,
        })
}

/// 动作块里是不是一份「和落地那版对得上」的 plan（steps 一致就认——标题、验收标准不参与）。
fn action_block_carries_plan(inner: &str, doc: &super::prompts::PlanDoc) -> bool {
    matches!(
        serde_json::from_str::<super::prompts::PlanDoc>(inner),
        Ok(handed) if !handed.steps.is_empty() && handed.steps == doc.steps
    )
}

/// 回复文字里带没带「和落地那版对得上」的 plan 动作块；有就返回它的绝对位置（整段围栏，含收尾）。
/// 切片和 [`read_action_blocks`] 同一套，别在这里另起一套。
fn latest_plan_action_block_range(
    text: &str,
    doc: &super::prompts::PlanDoc,
) -> Option<std::ops::Range<usize>> {
    let mut consumed = 0usize;
    loop {
        let rest = &text[consumed..];
        let start = rest.find("```")?;
        let open = fence_run_len(&rest[start..]);
        let after = &rest[start + open..];
        let (lang, body) = after.split_once('\n').unwrap_or((after, ""));
        let (inner, tail_abs) = match after.find("```") {
            Some(end) => (
                body[..end.saturating_sub(lang.len() + 1)].trim(),
                consumed + start + open + end + fence_run_len(&after[end..]),
            ),
            // 没有收尾的围栏：写到结尾就停了。
            None => (body.trim(), text.len()),
        };
        if lang.trim() == ACTION_BLOCK_LANGUAGE && action_block_carries_plan(inner, doc) {
            return Some(consumed + start..tail_abs);
        }
        consumed = tail_abs.max(consumed + start + open);
    }
}

/// 把「内容就是这份落地方案」的 JSON 从回复文字里摘掉（写给用户看的话照留，v0.10.1 第二段 4）。
fn strip_latest_plan_json(text: &str, doc: &super::prompts::PlanDoc) -> String {
    let mut search_from = 0usize;
    while let Some(rel) = text[search_from..].find('{') {
        let start = search_from + rel;
        let Some(object) = super::prompts::extract_json_object(&text[start..]) else {
            search_from = start + 1;
            continue;
        };
        let end = start + object.len();
        if matches!(
            serde_json::from_str::<super::prompts::PlanDoc>(object),
            Ok(parsed) if &parsed == doc
        ) {
            return collapse_blank_lines(&format!("{}{}", &text[..start], &text[end..]));
        }
        search_from = end;
    }
    text.to_string()
}

/// 把「和落地那版对得上」的 plan 动作块从回复文字里摘掉（写给用户看的话照留）。
fn strip_latest_plan_action_block(text: &str, doc: &super::prompts::PlanDoc) -> String {
    let mut out = String::new();
    let mut consumed = 0usize;
    loop {
        let rest = &text[consumed..];
        let Some(range) = latest_plan_action_block_range(rest, doc) else {
            out.push_str(rest);
            break;
        };
        out.push_str(&rest[..range.start]);
        consumed += range.end;
    }
    collapse_blank_lines(&out)
}

/// 摘掉一段之后把三连以上的换行收拢成两连（前后的话别隔出一整段空白），首尾空白收掉。
fn collapse_blank_lines(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut newlines = 0usize;
    for ch in text.chars() {
        if ch == '\n' {
            newlines += 1;
            continue;
        }
        if newlines > 0 {
            for _ in 0..newlines.min(2) {
                out.push('\n');
            }
            newlines = 0;
        }
        out.push(ch);
    }
    for _ in 0..newlines.min(2) {
        out.push('\n');
    }
    out.trim().to_string()
}

/// 文字交来的方案（v0.10.1 第二段 4）：这条消息里的方案 JSON / 带方案的 plan 动作块不给人看
/// （卡片紧跟在这条消息后面），写给用户看的话照留。整条收空了返回 `None`（卡片顶上它的位置）。
fn strip_handed_plan_message(
    message: Message,
    latest_plan: Option<&super::prompts::PlanDoc>,
    is_latest_plan: &dyn Fn(&str) -> bool,
) -> Option<Message> {
    let Some(doc) = latest_plan else {
        return Some(message);
    };
    if message.role != "assistant" {
        return Some(message);
    }
    let mut content = Vec::with_capacity(message.content.len());
    for block in message.content {
        let ContentBlock::Text { text, tool_ids } = block else {
            content.push(block);
            continue;
        };
        let mut text = if is_latest_plan(&text) {
            strip_latest_plan_json(&text, doc)
        } else {
            text
        };
        text = strip_latest_plan_action_block(&text, doc);
        if text.trim().is_empty() {
            continue;
        }
        content.push(ContentBlock::Text { text, tool_ids });
    }
    let empty = content.is_empty();
    Some(Message { content, ..message }).filter(|_| !empty)
}

/// 经工具交的那次动作读出来是一条只有动作块的消息：并到上一条分派者消息的末尾——和它把动作块写在
/// 回复最后是一个样子。上一条不是分派者的、或没有文字可并，就自己占一条。并上了返回 `true`。
fn merge_action_note(out: &mut [Message], message: &mut Message) -> bool {
    if message.role != "assistant" || message.content.len() != 1 {
        return false;
    }
    let is_note = matches!(
        &message.content[0],
        ContentBlock::Text { text, .. } if text.starts_with(&format!("```{ACTION_BLOCK_LANGUAGE}\n"))
    );
    if !is_note {
        return false;
    }
    let note = match &mut message.content[0] {
        ContentBlock::Text { text, .. } => std::mem::take(text),
        _ => return false,
    };
    let Some(prev) = out.last_mut() else {
        return false;
    };
    if prev.role != "assistant" {
        return false;
    }
    // 方案卡片那条不并（v0.10.1 第二段 4）：卡片后面再跟一颗小条，卡片的内容就被弄乱了。
    if prev
        .content
        .iter()
        .any(|block| matches!(block, ContentBlock::Text { text, .. } if text.starts_with(&format!("```{PLAN_CARD_LANGUAGE}\n"))))
    {
        return false;
    }
    prev.content
        .iter_mut()
        .rev()
        .find_map(|block| match block {
            ContentBlock::Text { text, .. } => {
                text.push_str("\n\n");
                text.push_str(&note);
                Some(())
            }
            _ => None,
        })
        .is_some()
}

/// 摘掉动作块里的「决定」行（v0.10.3 需求2 前半）：文字交来的调度动作 / 补话 / 调整方案 /
/// 安排下一批不再画成「主智能体的决定」小条（往来卡片读往来记录合成），动作块整段从显示文字里拿掉，
/// 前后的文字照留。验收标准的 plan 动作块照旧（围栏理整齐、小条画得出）。先理围栏再摘：理齐后
/// 非法形状的块已被补上围栏，摘的时候按成对围栏走。
pub(crate) fn strip_non_plan_actions(text: &str) -> String {
    let tidied = tidy_action_fence(text);
    let marker = format!("```{ACTION_BLOCK_LANGUAGE}");
    let mut out = String::with_capacity(tidied.len());
    let mut rest = tidied.as_str();
    while let Some(start) = rest.find(&marker) {
        // 围栏从行首开始（tidy_action_fence 已理齐）；块前的文字照留。
        let line_start = rest[..start].rfind('\n').map(|i| i + 1).unwrap_or(0);
        out.push_str(&rest[..line_start]);
        let after = &rest[start + marker.len()..];
        let body_and_rest = after.strip_prefix('\n').unwrap_or(after);
        let (body, tail) = match body_and_rest.find("```") {
            Some(end) => (
                &body_and_rest[..end],
                Some(&body_and_rest[end + fence_run_len(&body_and_rest[end..])..]),
            ),
            None => (body_and_rest, None),
        };
        // 只有 plan 留下来（验收标准小条）；其余整段不画。
        if matches!(parse_action_doc(body), Some(TalkAction::Plan { .. })) {
            out.push_str(&marker);
            out.push('\n');
            out.push_str(body);
            out.push_str("\n```\n");
        }
        rest = tail.unwrap_or("");
    }
    out.push_str(rest);
    // 收尾空白：摘掉块以后留下一串空行不好看，压回一个换行。
    out.trim_end().to_string()
}

/// 动作块（```jishu-action）的围栏没另起一行就另起一行；没有收尾就补一个（写到结尾就停了）。其余文字原样。
/// 围栏写成三个以上的反引号时按三个画：多出来的那几个不留在会话里（引擎认得出四个的，见
/// [`read_lead_action`]；这里只管画出来前后别留孤零零的反引号）。
pub(crate) fn tidy_action_fence(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 8);
    let mut rest = text;
    loop {
        // 围栏 = 紧挨着语言标记的一串反引号（三个或更多）；语言标记前面不是这样一串的，只是正文里提到了它。
        let Some((fence_at, lang_at)) = find_action_fence(rest) else {
            out.push_str(rest);
            break;
        };
        let after = &rest[lang_at + ACTION_BLOCK_LANGUAGE.len()..];
        out.push_str(&rest[..fence_at]);
        if !out.is_empty() && !out.ends_with('\n') {
            out.push('\n');
        }
        out.push_str("```");
        out.push_str(ACTION_BLOCK_LANGUAGE);
        match after.find("```") {
            Some(end) => {
                out.push_str(&after[..end + 3]);
                rest = &after[end + fence_run_len(&after[end..])..];
            }
            None => {
                out.push_str(after.trim_end());
                out.push_str("\n```");
                rest = "";
            }
        }
    }
    // 结尾那段没加代码块的动作，引擎认得出（[`trailing_bare_action`]）：读会话时给它补上围栏，界面才画得出
    // 那颗小条——不然任务往下走了，会话句尾还摊着一段原始 JSON。
    if let Some(range) = trailing_bare_action_range(&out) {
        if serde_json::from_str::<serde_json::Value>(&out[range.clone()])
            .ok()
            .and_then(|value| parse_action_value(&value))
            .is_some()
        {
            let mut wrapped = String::with_capacity(out.len() + 32);
            wrapped.push_str(out[..range.start].trim_end());
            wrapped.push_str("\n\n```");
            wrapped.push_str(ACTION_BLOCK_LANGUAGE);
            wrapped.push('\n');
            wrapped.push_str(&out[range]);
            wrapped.push_str("\n```");
            return wrapped;
        }
    }
    out
}

/// 开头连续反引号的个数（围栏至少三个；模型写过四个）。
fn fence_run_len(text: &str) -> usize {
    text.bytes().take_while(|byte| *byte == b'`').count()
}

/// 下一个动作块的围栏：`(围栏起点, 语言标记的位置)`。
fn find_action_fence(text: &str) -> Option<(usize, usize)> {
    let mut from = 0;
    while let Some(offset) = text[from..].find(ACTION_BLOCK_LANGUAGE) {
        let lang_at = from + offset;
        let run = text[..lang_at]
            .bytes()
            .rev()
            .take_while(|byte| *byte == b'`')
            .count();
        if run >= 3 {
            return Some((lang_at - run, lang_at));
        }
        from = lang_at + ACTION_BLOCK_LANGUAGE.len();
    }
    None
}

/// 读会话时把引擎问分派者的轮次藏起来（没有落地记录可对照时的样子，见 [`project_lead_engine_turns`]）。
#[cfg(test)]
pub(crate) fn hide_lead_engine_turns(messages: Vec<Message>) -> Vec<Message> {
    project_lead_engine_turns(messages, &[])
}

/// 最新一版落了地的方案是主智能体**在和人说话的那一轮**里交的（`plan_adopted` 记录带 `handed`，
/// v0.10.1 第二段 4）：卡片跟在哪条消息后面、哪次调用不画小条，按 `handed` 认。
enum HandedCard {
    /// `{"tool_call_id": "…"}`：带这个调用号的那条消息。
    Call(String),
    /// `{"kind": "tool"}`：旧版扩展没带调用号——最后一条被收下、回执带着 [`PLAN_HANDED_MARK`]
    /// 的调用所在的消息（[`plan_handed_tool_calls`]，认回执不猜参数）。
    LastMarkedCall,
    /// `{"kind": "text"}`：带着最新一版落地方案的那条助手消息（文字直接是方案 JSON，或动作块里
    /// 的 steps 对得上，[`carries_latest_plan`]）。
    Text,
}

/// 读会话时把引擎问分派者的轮次整理成人该看的样子（装包后第四轮反馈，用户：「进入会话页签，也应该
/// 能看到之前创建方案的历史会话记录。方案应该在会话中直接渲染出来」；第七轮反馈第 2 条，用户：
/// 「一开始分配阶段用户啥也看不到，应该在会话页面直接流式输出」、第 7 条「会话中的卡片应该和右上角的
/// 任务卡片一致」「不留〔旧版〕」；v0.10.1 第二段 4：方案是主智能体在和人说话的那一轮里交的，
/// 卡片跟在交方案的那条消息后面）：
/// - 引擎轮次从带标记的用户消息开始，直到下一条**人在说话**的用户消息（有文字的）为止；中间分派者调了
///   工具，用户侧会多一条只有工具结果、没有文字的消息——那不是人在说话，不算轮次结束；
/// - 出方案的轮次（dispatch / replan / batch）：和流式期间同一个样子（事件门放行思考与工具、拦下文字）——
///   思考过程、工具调用、工具结果照留；文字是写给引擎的方案（JSON 或没通过校验的尝试），不给人看；
///   **最后一版落了地的方案**换成一张方案卡片——一条 ```jishu-plan 代码块。记录里没有 `handed` 的
///   （老会话、考卷重试里落地的）照旧换在考卷那一轮的回复上；`handed` 记了怎么交的，卡片跟在交方案的
///   那条消息后面，那次调用不画「主智能体的决定」小条（卡片就在后面），写给用户看的话照留。旧版方案
///   不留卡片（卡片画的是任务当前的步骤，留几张也是同一份内容）；
/// - 其它引擎轮次（复核 / 裁决 / 转述 / 处置）：整轮不给人看；
/// - 人和分派者的对话原样。
///
/// `adopted` 是这个任务 `plan_adopted` 事件的 `data`，按先后。
pub(crate) fn project_lead_engine_turns(
    messages: Vec<Message>,
    adopted: &[serde_json::Value],
) -> Vec<Message> {
    let recorded: Vec<Option<super::prompts::PlanDoc>> = adopted
        .iter()
        .map(|entry| serde_json::from_value(entry["plan"].clone()).ok())
        .collect();
    let latest_adopted = adopted.len().checked_sub(1);
    let latest_plan = latest_adopted
        .and_then(|index| recorded.get(index))
        .and_then(|p| p.as_ref());
    // 最新一版落了地的方案，最后一次出现在哪条分派者消息里——卡片画在这一条上。调整方案后分派者原样再输出
    // 一遍时会有两条内容相同的消息：卡片只出一张，出在最后那一条上（按内容从头找会两条都对不上最后一版）。
    let is_latest_plan = |text: &str| {
        latest_plan.is_some_and(|doc| super::prompts::parse_plan(text).as_ref() == Some(doc))
    };
    let card_at = messages.iter().rposition(|message| {
        message.role == "assistant"
            && message.content.iter().any(
                |block| matches!(block, ContentBlock::Text { text, .. } if is_latest_plan(text)),
            )
    });
    // 最新一版是对话里交的（记录带 handed）：卡片跟在交方案的那条消息后面，那次调用不画小条。
    // 记录里没有 handed（老会话、考卷里落的）：锚点留空，走老行为。
    let handed_card = latest_adopted
        .and_then(|index| adopted.get(index))
        .and_then(|record| record.get("handed"))
        .and_then(|handed| {
            if let Some(id) = handed.get("tool_call_id").and_then(|v| v.as_str()) {
                Some(HandedCard::Call(id.to_string()))
            } else {
                match handed.get("kind").and_then(|v| v.as_str()) {
                    Some("tool") => Some(HandedCard::LastMarkedCall),
                    Some("text") => Some(HandedCard::Text),
                    _ => None,
                }
            }
        });
    let mut no_note: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut card_anchor: Option<usize> = None;
    match &handed_card {
        Some(HandedCard::Call(id)) => {
            card_anchor = messages.iter().rposition(|message| {
                message.role == "assistant"
                    && message.content.iter().any(|block| {
                        matches!(block, ContentBlock::ToolUse { id: call, name, .. }
                            if name == LEAD_ACTION_TOOL && call == id)
                    })
            });
            no_note.insert(id.clone());
        }
        Some(HandedCard::LastMarkedCall) => {
            let marked = plan_handed_tool_calls(&messages);
            if let Some((position, id)) =
                messages
                    .iter()
                    .enumerate()
                    .rev()
                    .find_map(|(position, message)| {
                        if message.role != "assistant" {
                            return None;
                        }
                        message.content.iter().find_map(|block| match block {
                            ContentBlock::ToolUse { id: call, name, .. }
                                if name == LEAD_ACTION_TOOL && marked.contains(call) =>
                            {
                                Some((position, call.clone()))
                            }
                            _ => None,
                        })
                    })
            {
                card_anchor = Some(position);
                no_note.insert(id);
            }
        }
        Some(HandedCard::Text) => {
            card_anchor = messages
                .iter()
                .rposition(|message| carries_latest_plan(message, &is_latest_plan, latest_plan));
        }
        None => {}
    }
    let mut out: Vec<Message> = Vec::with_capacity(messages.len());
    // 引擎收下了的 jishu_action 调用号：它们的结果条不给人看，调用本身画成小条（没被收下的调用两张都照留）。
    let handed = accepted_lead_tool_calls(&messages);
    // 正在引擎轮次里：Some(标记里的 kind)。
    let mut turn: Option<String> = None;
    for (position, message) in messages.into_iter().enumerate() {
        // 压缩点标记（需求26）：pi_session 的 compaction 条目投影（读盘回放）。
        // 压缩发生在引擎空闲时，压缩点常落在最后一个引擎轮次之后、中间没有人在
        // 说话——不认出来就按轮次尾巴整轮吞掉，压缩完成后分隔线从此不见。只
        // 放行消息本身，轮次作用域不动（它后面的引擎轮次照旧按各自的 kind 处理）。
        let compaction_marker = is_compaction_divider_message(&message);
        if message.role == "user" {
            if let Some(kind) = engine_turn_kind(&message) {
                turn = Some(kind);
                continue;
            } else if has_visible_text(&message) {
                turn = None;
            }
        }
        let Some(kind) = turn.as_deref() else {
            // 卡片锚点：文字交来的先把方案内容摘掉（方案 JSON / 带方案的 plan 动作块不给人看，
            // 写给用户看的话照留），再照常整理。
            let card_follows = card_anchor == Some(position);
            let message = if card_follows {
                strip_handed_plan_message(message, latest_plan, &is_latest_plan)
            } else {
                Some(message)
            };
            let Some(mut message) = message.and_then(|m| tidy_lead_reply(m, &handed, &no_note))
            else {
                // 这条收空了（比如整条就是方案 JSON）：卡片顶上它的位置。
                if card_follows {
                    if let Some(card) = plan_card_message(adopted, latest_adopted) {
                        out.push(card);
                    }
                }
                continue;
            };
            if !merge_action_note(&mut out, &mut message) {
                out.push(message);
            }
            if card_follows {
                if let Some(card) = plan_card_message(adopted, latest_adopted) {
                    out.push(card);
                }
            }
            continue;
        };
        if !is_plan_turn_kind(kind) {
            // 压缩点标记放行（需求26）：在轮次作用域内只推消息本身，其它照旧吞。
            if compaction_marker {
                out.push(message);
            }
            continue;
        }
        if message.role != "assistant" {
            // 出方案那一轮里分派者调了工具：工具结果这条照留，工具卡才是做完的样子。
            out.push(message);
            continue;
        }
        let Message {
            content: blocks,
            role,
            timestamp,
            unsent,
            provider,
            model,
            origin,
        } = message;
        let mut content: Vec<ContentBlock> = Vec::with_capacity(blocks.len());
        for block in blocks {
            let ContentBlock::Text { text, .. } = block else {
                content.push(block);
                continue;
            };
            if !is_latest_plan(&text) || Some(position) != card_at {
                continue;
            }
            let Some(card) = plan_card_text(adopted, latest_adopted) else {
                continue;
            };
            content.push(ContentBlock::Text {
                text: card,
                tool_ids: Vec::new(),
            });
        }
        // 这一轮只剩写给引擎的文字（没通过校验的尝试）：整条不出现。
        if content.is_empty() {
            continue;
        }
        out.push(Message {
            role,
            content,
            timestamp,
            unsent,
            provider,
            model,
            origin,
        });
    }
    out
}

impl CommandCenterService {
    /// 带了完整方案的 plan 工具调用的后半程（在独立任务里跑，`pi_rpc_runtime::hub_invoke` 起的；
    /// v0.10.1「出方案改成一段」第一段）：校验、落地（[`Self::land_handed_plan`]）、回执。
    /// 会话与轮次的守卫在 `record_lead_tool_action` 的锁里已经过了；这里核对任务本身（此刻
    /// 还没有方案）再落地。
    ///
    /// - 合格：回执以 [`LEAD_ACTION_ACCEPTED`] 开头、带着 [`PLAN_HANDED_MARK`]（读会话时靠这个
    ///   组合认「这次调用交的方案真的落了地」），说清共几步、等用户确认还是直接开始。落地成功
    ///   在内存里记一笔（这个任务已经有方案了）、清掉「落地进行中」——旧 plan 动作在收进来的
    ///   那一刻就作废了（第二段 0(a)），回合结束的收尾拿不到它。
    /// - 不合格：回执就是原因（不以「已交给引擎」开头——没交上就不能看上去像交上了），请它改好
    ///   再调用一次、把完整方案再交一遍。动作本来就没记录；「落地进行中」清掉。
    pub(crate) async fn land_handed_plan_tool(
        self: Arc<Self>,
        session_id: &str,
        task_id: &str,
        action: TalkAction,
        handed: serde_json::Value,
    ) -> Result<String, String> {
        let TalkAction::Plan {
            acceptance,
            plan: Some(doc),
        } = action
        else {
            return Err("这个动作没有带完整方案（title 和 steps），没有交上".to_string());
        };
        let landed = self
            .land_handed_plan(task_id, &doc, acceptance.clone(), handed)
            .await;
        match landed {
            Ok((task, steps_count)) => {
                {
                    // 落地成功：内存里记一笔（这个任务已经有方案了，`record_lead_tool_action` 据此
                    // 当场回绝下一次 plan），清掉「落地进行中」。（旧 plan 动作在收进来的那一刻
                    // 已经作废，第二段 0(a)，这里不用再动 `tool_actions`。）
                    let mut rt = self.lock_rt();
                    if let Some(key) = rt.canonical_key(session_id) {
                        if let Some(tracked) = rt.sessions.get_mut(&key) {
                            tracked.plan_landed = true;
                            tracked.plan_landing = false;
                        }
                    }
                }
                let awaiting = task.status == TaskStatus::Confirming;
                Ok(if awaiting {
                    format!(
                        "{LEAD_ACTION_ACCEPTED}：{PLAN_HANDED_MARK}，共 {steps_count} 步，等人确认后才会开始执行。"
                    )
                } else {
                    format!("{LEAD_ACTION_ACCEPTED}：{PLAN_HANDED_MARK}，共 {steps_count} 步，已直接开始执行。")
                })
            }
            Err(reason) => {
                // 落地失败（校验不过 / 任务已取消或删除 / 已有方案）：只清「落地进行中」，
                // 动作本来就没记录，原因原样回给调用方。
                let mut rt = self.lock_rt();
                if let Some(key) = rt.canonical_key(session_id) {
                    if let Some(tracked) = rt.sessions.get_mut(&key) {
                        tracked.plan_landing = false;
                    }
                }
                drop(rt);
                Err(format!(
                    "{reason}\n请把方案改好后再调用一次 jishu_action，把完整方案（title 和 steps）再交一遍。"
                ))
            }
        }
    }

    /// 分派者经 `jishu_action` 工具交来「安排下一批」（v0.10.3 需求2，02 文末「补充」）：**受理时先判前置**——
    /// 它只给走完的任务用（`begin_batch` 那道 TASK_NOT_SETTLED 闸）。前置不过：当场回一句能换路的
    /// 原因，时间线与卡片照实记（卡片结果 = 失败及原因），不让它拿着成功口吻的回执去宣布一个不会
    /// 发生的安排。前置过了：动作记回那一轮的收尾清单（回合结束照旧执行，落地时 `begin_batch` 再
    /// 判一次），卡片在收尾执行时落（受理中 → 做完补结果），回执照旧说「已交给引擎」。
    pub(crate) async fn land_handed_add_batch_tool(
        self: Arc<Self>,
        session_id: &str,
        task_id: &str,
        action: TalkAction,
    ) -> Result<String, String> {
        let TalkAction::AddBatch { instruction } = action else {
            return Err("这个动作不是安排下一批，没有交上".to_string());
        };
        let wanted = task_id.to_string();
        let latest = self
            .db(move |s| s.get_task_with_steps(&wanted))
            .await
            .ok()
            .flatten();
        let Some((task, _)) = latest else {
            return Err("任务不在了，没有交上".to_string());
        };
        let settled = matches!(
            task.status,
            TaskStatus::Done | TaskStatus::Attention | TaskStatus::Cancelled
        );
        if !settled {
            let reason = format!(
                "任务还在进行中（{}）——加步骤、改步骤走 replan / edit_step，等任务结束再安排下一批",
                task.status.label()
            );
            log::info!(
                "[command-center] 任务 {task_id} 的安排下一批没有受理（受理时前置不过）：{reason}"
            );
            let _ = self
                .note_talk_action_failed(task_id, format!("分派者想安排下一批，但{reason}"))
                .await;
            let record = self
                .log_interaction(super::interactions::NewInteraction::pending(
                    task_id,
                    None,
                    None,
                    super::interactions::InteractionDirection::None,
                    super::interactions::InteractionKind::Tool,
                    "add_batch",
                    None,
                    "安排下一批",
                    &truncate_chars(instruction.trim(), 4000),
                ))
                .await;
            if let Some(record) = record {
                self.finish_interaction(record.id, false, &reason).await;
            }
            return Err(format!("没有交上：{reason}"));
        }
        // 受理：动作记回那一轮的收尾清单（回合结束由 finish_lead_reply 逐个执行；卡片与结果
        // 由那边的 apply_lead_action 落，不在这里重复）。
        {
            let mut rt = self.lock_rt();
            if let Some(key) = rt.canonical_key(session_id) {
                if let Some(tracked) = rt.sessions.get_mut(&key) {
                    tracked
                        .tool_actions
                        .push(TalkAction::AddBatch { instruction });
                }
            }
        }
        Ok(describe_lead_action(&TalkAction::AddBatch {
            instruction: String::new(),
        }))
    }

    /// 人在会话页里和分派者说完一句、分派者这一轮结束了：看它有没有要让引擎做的事，有就做。
    /// 回答本身留在会话里给人看（不走时间线）；这里只把「引擎替它做了什么」记进时间线。
    /// 动作先看它这一轮经 `jishu_action` 工具交来的（按调用先后）；没调用工具的，再看回复文字里的动作块
    /// （别的智能体当主智能体、或用户关了那个扩展），按出现先后。
    ///
    /// 一轮里交了几件就逐个做（v0.10.0 终审 Z-P1-6：用户一句话要两件事，它交两次；以前只做最后一件，
    /// 前一件也回了「已交给引擎」却没做）。同一个动作交了两遍只做一遍；几个 plan 以后一个为准
    /// （[`settle_lead_actions`]）。写了动作块却认不出的那几件做不了——明说，认得出的照做。
    pub(super) async fn finish_lead_reply(
        self: Arc<Self>,
        task_id: &str,
        reply: Result<String, String>,
        tool_actions: Vec<TalkAction>,
    ) {
        let me = Arc::clone(&self);
        me.finish_lead_reply_inner(task_id, reply, tool_actions)
            .await;
        // 主会话这一轮结束了：写「此刻看过」（02 的 14.1，「上次看过」= 最近一次轮次结束的时间）。
        let (id, seen_at) = (task_id.to_string(), self.now());
        let _ = self.db(move |s| s.touch_lead_seen(&id, seen_at)).await;
    }

    /// [`Self::finish_lead_reply`] 的本体。
    async fn finish_lead_reply_inner(
        self: Arc<Self>,
        task_id: &str,
        reply: Result<String, String>,
        tool_actions: Vec<TalkAction>,
    ) {
        let now = self.now();
        let text = match reply {
            Ok(text) => text,
            Err(e) => {
                // 人点了停止、任务还没有方案、这轮也没交过任何方案动作（工具 / 落地中 /
                // 已落地都没有）：这一轮本来就是在和人商量，不算「没正常结束」，时间线上什么都不记——
                // 和普通会话里点停止一样（v0.10.1 需求4 批次08，用户 2026-12-15 晚：「我普通会话点击停止
                // 是什么效果，任务模式就是什么效果，为何加这种提示」；此前记一条 lead_no_plan，画成
                // 会话顶上的一枚提示）。已有方案的任务、真的出错的那种，照旧走下面那条 `talk_failed`；
                // 经工具交过的动作照样要算。
                if e == super::launcher::DISPATCH_STOPPED_ERR
                    && tool_actions.is_empty()
                    && !self.lead_plan_handed(task_id)
                    && self.task_still_awaits_plan(task_id).await
                {
                    return;
                }
                // 收场那句话（`launcher.rs` 给主会话轮次的收尾）有一些**本身已是完整一句**的
                // 错误（「分派者这一轮没有正常结束（出错）」「分派者这一轮被引擎中止」）——
                // 再包一层就成了同一句套自己。只有不是这种成句的才补上前缀。
                let trimmed = truncate_chars(e.trim(), 300);
                let note = if trimmed.starts_with("分派者这一轮") {
                    trimmed
                } else {
                    format!("分派者这一轮没有正常结束（{trimmed}）")
                };
                let _ = self
                    .push_event(NewEvent::new(task_id, None, "talk_failed", note, None, now))
                    .await;
                if tool_actions.is_empty() {
                    return;
                }
                // 这一轮没正常结束（比如人在它交完动作之后按了停止）：它经工具交来的动作，引擎在它调用的时候
                // 已经回过「已交给引擎」——回过了就不能不算。说的话那部分不要了，动作照做。
                String::new()
            }
        };
        // 这一轮经工具交过「补的一句话」（当场就做了，见 `land_handed_instruct_tool`）也算：同样只认工具。
        let handed_by_tool = !tool_actions.is_empty() || self.lead_tool_handed(task_id);
        let (mut actions, unreadable) = if handed_by_tool {
            // 调用过工具的轮次只认工具：回复里另写的动作块是老习惯，多半是同一件事。
            (tool_actions, 0)
        } else {
            let read = read_lead_actions(&text);
            (read.actions, read.unreadable)
        };
        // 安全网（v0.10.1 第二段 2，E243）：没适配插件的智能体、或适配了但这一轮没调工具，
        // 可能把方案数据（考卷那种 `{"title":…,"steps":[…]}` JSON）直接写在回复文字里——
        // 这一轮没有任何动作、任务还没有方案，就当成「带了方案的 plan」。`steps` 为空的
        // （多半是在举例）不算。
        let safety_net_plan = if !handed_by_tool && actions.is_empty() && unreadable == 0 {
            super::prompts::parse_plan(&text).filter(|doc| !doc.steps.is_empty())
        } else {
            None
        };
        let safety_net = safety_net_plan.is_some();
        if let Some(doc) = safety_net_plan {
            actions.push(TalkAction::Plan {
                acceptance: None,
                plan: Some(doc),
            });
        }
        let actions = settle_lead_actions(actions);
        if actions.is_empty() && unreadable == 0 {
            // 这一轮正常结束、没有交任何方案、也没有一份正在落地（E241）：多半是它在问用户。
            // 不重问、不判失败，任务停在「还没有方案」；时间线上说一句人话，让看「动态」的人
            // 知道现在该干什么。同轮里已经有「想做事没做成」的记录（notes 非空）时不再重复。
            if !handed_by_tool
                && !safety_net
                && !self.lead_plan_handed(task_id)
                && self.task_still_awaits_plan(task_id).await
            {
                let _ = self
                    .push_event(NewEvent::new(
                        task_id,
                        None,
                        LEAD_NO_PLAN_EVENT,
                        "主智能体这一轮没有交方案，可能在等你回答。到会话页签接着说".to_string(),
                        None,
                        self.now(),
                    ))
                    .await;
            }
            return;
        }
        let mut notes: Vec<String> = Vec::new();
        if unreadable > 0 {
            notes.push(if actions.is_empty() {
                "分派者想让引擎替你做一件事，但它写的动作块认不出来，没有执行；可以换个说法再说一次".to_string()
            } else {
                format!(
                    "分派者想让引擎替你做的事里，有 {unreadable} 件它写的动作块认不出来，没有执行；可以换个说法再说一次"
                )
            });
        }
        for action in &actions {
            notes.extend(self.clone().apply_lead_action(task_id, action).await);
        }
        for note in notes {
            let _ = self
                .push_event(NewEvent::new(
                    task_id,
                    None,
                    "talk_action_failed",
                    note,
                    None,
                    self.now(),
                ))
                .await;
        }
    }

    /// 执行分派者交来的一件事（[`Self::finish_lead_reply`]，一轮里交了几个就挨个调用）：时间线上记「引擎替它
    /// 做了什么」。做不了的把原因返回给调用方记进时间线，不一声不响。
    async fn apply_lead_action(self: Arc<Self>, task_id: &str, action: &TalkAction) -> Vec<String> {
        let now = self.now();
        // 每一件都按做它之前的最新状态做（前一件可能刚改了任务）。
        let wanted = task_id.to_string();
        let latest = self
            .db(move |s| s.get_task_with_steps(&wanted))
            .await
            .ok()
            .flatten();
        let Some((task, steps)) = latest else {
            // 回答期间任务被删了：没什么可做的。
            return Vec::new();
        };
        let mut notes: Vec<String> = Vec::new();
        match action {
            TalkAction::Instruct { step, text } => {
                // 文字路径（没适配插件的智能体把动作写在回复里）走到这里；经工具交来的当场就做了
                // （`land_handed_instruct_tool`），不进 `tool_actions`、不会走到这里做第二遍。
                if let Err(miss) = self.clone().apply_instruct(&steps, step, text).await {
                    notes.push(miss.timeline_note());
                }
            }
            TalkAction::Scheduling(action) => {
                // 文字路径的九个调度动作（第三方主会话在回复里写动作块）：和工具路径同一个执行体，
                // 只是做不成时原因进时间线（没有工具结果那条路回给它）。`look` 在文字路径上做不到
                // 一问一答（14.2：只有带工具的能用），明说。
                if action.is_look() {
                    notes.push(
                        "「看一步」只在带 jishu_action 工具的会话里能用；要看某一步的现场，请用户打开那一步的会话"
                            .to_string(),
                    );
                } else {
                    // 不在这里等它做完：这条收尾在巡检的路径上，而调度动作落地后会立刻巡检一次
                    // （`step_edits` 的服务层），转一圈会和自己成环（同 `handle.rs` 暂缓那一条的
                    // 处置）。起后台任务去做，做不成的原因由它自己记进时间线。
                    self.spawn_lead_scheduling(&task.id, action);
                }
            }
            TalkAction::TagAgent { agent, tag } => {
                // 贴标签（v0.10.3 需求1，确认14）：智能体要在任务能分派的清单里；同名的沿用已有的。
                // 写档案库是异步的，这里直接 `.await` 等它（收尾 notes 按结果写；走查 B11：
                // 注释原来写「不等它」，与代码相反）。
                let wanted = task.id.clone();
                let known = self
                    .db(move |s| s.load_task_context(&wanted))
                    .await
                    .map(|context| context.known_agents)
                    .unwrap_or_default();
                if !known.iter().any(|known| known == agent) {
                    notes.push(format!(
                        "分派者想给 {agent} 贴标签，但它不在能被分派的清单里，标签没有贴"
                    ));
                } else {
                    match self
                        .lead_add_agent_tag(&task.id, agent, tag, self.agent_name(agent))
                        .await
                    {
                        Ok(added) => {
                            if !added {
                                notes.push(format!(
                                    "分派者要给 {agent} 贴的标签「{tag}」它已经带着，沿用了已有的"
                                ));
                            }
                        }
                        Err(e) => {
                            notes.push(format!("分派者要给 {agent} 贴标签「{tag}」，没有贴成：{e}"))
                        }
                    }
                }
            }
            TalkAction::Replan { instruction } => {
                if task.status == TaskStatus::Done {
                    notes.push("分派者想调整方案，但任务已完成，不能再调整；要在这个任务上继续做，可以安排下一批".to_string());
                } else {
                    let _ = self
                        .push_event(NewEvent::new(
                            &task.id,
                            None,
                            "talk_replan_requested",
                            format!(
                                "分派者按你的意思调整方案：{}",
                                truncate_chars(instruction.trim(), 300)
                            ),
                            None,
                            now,
                        ))
                        .await;
                    // 往来卡片（v0.10.3 需求2 前半）：调整方案归「工具」，先落「受理中」，后台做完补结果。
                    let record = self
                        .log_interaction(super::interactions::NewInteraction::pending(
                            &task.id,
                            None,
                            None,
                            super::interactions::InteractionDirection::None,
                            super::interactions::InteractionKind::Tool,
                            "replan",
                            None,
                            "调整方案",
                            &truncate_chars(instruction.trim(), 4000),
                        ))
                        .await;
                    let me = Arc::clone(&self);
                    let (id, instruction) = (task.id.clone(), instruction.clone());
                    self.spawn_job(async move {
                        if let Err(e) = me.replan_task(&id, &instruction).await {
                            let now = me.now();
                            if let Some(record) = &record {
                                me.finish_interaction(
                                    record.id,
                                    false,
                                    &truncate_chars(e.trim(), 300),
                                )
                                .await;
                            }
                            let _ = me
                                .push_event(NewEvent::new(
                                    &id,
                                    None,
                                    "talk_action_failed",
                                    format!(
                                        "没能按你的意思调整方案：{}",
                                        truncate_chars(e.trim(), 300)
                                    ),
                                    None,
                                    now,
                                ))
                                .await;
                            // 校验没过的别急着停（v0.10.3 需求3 批次05）：把原因交回主智能体，
                            // 让它把要求改对再交；最多交回 MAX_REPLAN_RETRIES 轮，仍不过才停下等人。
                            me.after_replan_failed(&id, &e).await;
                        } else {
                            if let Some(record) = &record {
                                me.finish_interaction(
                                    record.id,
                                    true,
                                    "方案已调整（重出方案的那一轮结束后看新步骤）",
                                )
                                .await;
                            }
                            // 成了就清零（v0.10.3 需求3 批次05；replan_task 成功路径对来路
                            // 全清，这里对主智能体来路再保一道，谁先到都一样）。
                            me.clear_replan_retries(&id);
                        }
                    });
                }
            }
            TalkAction::Plan { acceptance, plan } => {
                // 只有还没有方案的任务能这样发起（v0.10.0 装包后第七轮反馈第 1 条）。
                if task.status != TaskStatus::Pending || !steps.is_empty() {
                    notes.push(
                        "主智能体想为这个任务出方案，但它已经有方案了；要调整请在会话里说怎么改"
                            .to_string(),
                    );
                } else if let Some(doc) = plan {
                    // 带了完整方案的动作块 / 安全网兜住的方案 JSON（v0.10.1「出方案改成一段」
                    // 第一、二段）：当场校验并落地，和工具调用同一条路（[`Self::land_handed_plan`]），
                    // 合格就不再「请分派者出方案」。不合格（E243 / 第二段 1）：保持「请分派者出方案」
                    // 的老处理——任务转「分派中」，引擎带着这次的批注重新问它一次（考卷重试），
                    // 批注就是这次校验没过的原因。
                    if let Err(reason) = self
                        .land_handed_plan(
                            &task.id,
                            doc,
                            acceptance.clone(),
                            serde_json::json!({ "kind": "text" }),
                        )
                        .await
                    {
                        if let Err(note) = self
                            .request_dispatch_plan(
                                &task,
                                acceptance.clone(),
                                Some(reason.trim().to_string()),
                            )
                            .await
                        {
                            notes.push(note);
                        }
                    }
                } else if let Err(note) = self
                    .request_dispatch_plan(&task, acceptance.clone(), None)
                    .await
                {
                    notes.push(note);
                }
            }
            TalkAction::AddBatch { instruction } => {
                // 受理时就判（02 文末「补充」）：安排下一批只给走完的任务用（begin_batch 那道
                // TASK_NOT_SETTLED 闸），任务还在进行中就不受理——当场把能换路的原因记下来，
                // 不让它拿着成功口吻的回执去宣布一个不会发生的安排（12-23 夜的实测）。
                let settled = matches!(
                    task.status,
                    TaskStatus::Done | TaskStatus::Attention | TaskStatus::Cancelled
                );
                if !settled {
                    let reason = format!(
                        "任务还在进行中（{}）——加步骤、改步骤走 replan / edit_step，等任务结束再安排下一批",
                        task.status.label()
                    );
                    let _ = self
                        .push_event(NewEvent::new(
                            &task.id,
                            None,
                            "talk_action_failed",
                            format!("分派者想安排下一批，但{}", reason),
                            None,
                            now,
                        ))
                        .await;
                    self.log_interaction(super::interactions::NewInteraction::pending(
                        &task.id,
                        None,
                        None,
                        super::interactions::InteractionDirection::None,
                        super::interactions::InteractionKind::Tool,
                        "add_batch",
                        None,
                        "安排下一批",
                        &truncate_chars(instruction.trim(), 4000),
                    ))
                    .await
                    .into_iter()
                    .for_each(|record| {
                        let me = Arc::clone(&self);
                        let reason = reason.clone();
                        self.spawn_job(async move {
                            me.finish_interaction(record.id, false, &reason).await;
                        });
                    });
                    notes.push(format!("分派者想安排下一批，但{reason}"));
                } else {
                    let _ = self
                        .push_event(NewEvent::new(
                            &task.id,
                            None,
                            "talk_batch_requested",
                            format!(
                                "分派者按你的意思安排下一批：{}",
                                truncate_chars(instruction.trim(), 300)
                            ),
                            None,
                            now,
                        ))
                        .await;
                    // 往来卡片（v0.10.3 需求2 前半）：安排下一批先落「受理中」，后台做完补结果。
                    let record = self
                        .log_interaction(super::interactions::NewInteraction::pending(
                            &task.id,
                            None,
                            None,
                            super::interactions::InteractionDirection::None,
                            super::interactions::InteractionKind::Tool,
                            "add_batch",
                            None,
                            "安排下一批",
                            &truncate_chars(instruction.trim(), 4000),
                        ))
                        .await;
                    let me = Arc::clone(&self);
                    let (id, instruction) = (task.id.clone(), instruction.clone());
                    self.spawn_job(async move {
                        if let Err(e) = me.add_batch(&id, &instruction).await {
                            let now = me.now();
                            if let Some(record) = &record {
                                me.finish_interaction(
                                    record.id,
                                    false,
                                    &truncate_chars(e.trim(), 300),
                                )
                                .await;
                            }
                            let _ = me
                                .push_event(NewEvent::new(
                                    &id,
                                    None,
                                    "talk_action_failed",
                                    format!(
                                        "没能按你的意思安排下一批：{}",
                                        truncate_chars(e.trim(), 300)
                                    ),
                                    None,
                                    now,
                                ))
                                .await;
                        } else if let Some(record) = &record {
                            me.finish_interaction(
                                record.id,
                                true,
                                "已安排（重出方案的那一轮结束后看新一批）",
                            )
                            .await;
                        }
                    });
                }
            }
        }
        notes
    }

    /// 记下验收标准、把任务转「分派中」、请分派者出方案（考卷）。只对「还没有方案」的任务
    /// （调用方先核对）；比较后再写（D1）：这几秒里被取消 / 删除的写不进去。
    /// `initial_corrective`（v0.10.1「出方案改成一段」第二段 1）：手里**已经知道**的方案问题
    /// （主智能体在对话里交来的方案没过校验）——第一张考卷就带着它。
    /// `Err` 是要记进时间线的失败说明（任务状态刚变 / 写不进去）。
    async fn request_dispatch_plan(
        self: &Arc<Self>,
        task: &Task,
        acceptance: Option<String>,
        initial_corrective: Option<String>,
    ) -> Result<(), String> {
        let now = self.now();
        let mut next = task.clone();
        // 验收标准 = 主智能体交回来的那一句（它自己定的，或用户给的）；没带就保持任务上原来的，用户选了不填就没有。
        next.acceptance = acceptance.filter(|a| !a.trim().is_empty());
        next.status = TaskStatus::Dispatching;
        next.updated_at = now;
        let event = NewEvent::new(
            &next.id,
            None,
            "dispatch_requested",
            match &next.acceptance {
                Some(acceptance) => format!(
                    "验收标准已定，正在请分派者拆分步骤：{}",
                    truncate_chars(acceptance.trim(), 300)
                ),
                None => "验收标准不填，正在请分派者拆分步骤".to_string(),
            },
            None,
            now,
        );
        let stored = next.clone();
        let written = self
            .db(move |s| s.transition_task(&stored, &[TaskStatus::Pending], Some(&event)))
            .await;
        match written {
            Ok(Some(written)) => {
                self.emit_event(&written);
                let me = Arc::clone(self);
                let id = task.id.clone();
                self.spawn_job(async move {
                    let _ = me
                        .run_dispatch(id, super::batch::DispatchJob::Initial, initial_corrective)
                        .await;
                });
                Ok(())
            }
            Ok(None) => Err("任务的状态刚刚变了，这次没有出方案".to_string()),
            Err(e) => Err(format!(
                "没能记下验收标准：{}",
                truncate_chars(e.trim(), 200)
            )),
        }
    }

    /// 这一轮里分派者经工具交过「补的一句话」或九个调度动作（当场就做了的那几种）：回合结束的
    /// 收尾只认工具、不读回复里的动作块。
    fn lead_tool_handed(&self, task_id: &str) -> bool {
        let rt = self.lock_rt();
        rt.sessions.values().any(|tracked| {
            tracked.role == Role::Dispatcher
                && tracked.task_id == task_id
                && (!tracked.tool_instructs.is_empty() || !tracked.tool_schedulings.is_empty())
        })
    }

    /// 分派者经 `jishu_action` 工具交来「给某一步补一句话」：**当场做**，回执照实际结果说。
    /// 以前是先回「已交给引擎」、这一轮结束才去做；做不成（那一步已经做完、没找到这一步）时原因只进
    /// 任务的时间线，主智能体和人都看不到，它接着说「已经转给执行者了」（2026-12-14 公司体验反馈第 7 条）。
    /// 做成了回执以 [`LEAD_ACTION_ACCEPTED`] 开头（读会话时按这个开头把这次调用画成「主智能体的决定」）；
    /// 做不成把原因回给它，它好换一步或换个说法再交——原因照旧记进任务的时间线。
    pub(crate) async fn land_handed_instruct_tool(
        self: &Arc<Self>,
        task_id: &str,
        step: &str,
        text: &str,
    ) -> Result<String, String> {
        let wanted = task_id.to_string();
        let latest = self
            .db(move |s| s.get_task_with_steps(&wanted))
            .await
            .ok()
            .flatten();
        let Some((_, steps)) = latest else {
            return Err("任务不在了".to_string());
        };
        let landed = self.clone().apply_instruct(&steps, step, text).await;
        match landed {
            Ok(next) => {
                let position = next.position.to_string();
                Ok(format!(
                    "{LEAD_ACTION_ACCEPTED}：{}",
                    super::prompts::instruct_receipt(
                        super::prompts::InstructReceipt::Ok,
                        &[
                            ("position", position.as_str()),
                            ("title", next.title.as_str())
                        ],
                    )
                ))
            }
            Err(miss) => {
                let _ = self
                    .note_talk_action_failed(task_id, miss.timeline_note())
                    .await;
                Err(match &miss {
                    InstructMiss::NotFound { step } => {
                        let listed = steps
                            .iter()
                            .map(|s| format!("第 {} 步「{}」", s.position, s.title))
                            .collect::<Vec<_>>()
                            .join("、");
                        super::prompts::instruct_receipt(
                            super::prompts::InstructReceipt::Missing,
                            &[("step", step.as_str()), ("steps", listed.as_str())],
                        )
                    }
                    InstructMiss::NotSent {
                        position,
                        title,
                        reason,
                    } => {
                        let position = position.to_string();
                        super::prompts::instruct_receipt(
                            super::prompts::InstructReceipt::Failed,
                            &[
                                ("position", position.as_str()),
                                ("title", title.as_str()),
                                ("reason", reason.trim()),
                            ],
                        )
                    }
                })
            }
        }
    }

    /// 分派者经 `jishu_action` 工具交来九个调度动作之一：**当场做**，回执照实际结果说（照
    /// 「补一句话」的做法，2026-12-14 公司体验反馈第 7 条的教训：先回「已交给引擎」再去做，
    /// 做不成时主智能体看不到原因）。做成了回执以 [`LEAD_ACTION_ACCEPTED`] 开头；`look` 的回执
    /// 就是它的内容；没做成把原因回给它，它好换一步或换个说法再交——原因照旧记进任务的时间线。
    pub(crate) async fn land_handed_scheduling_tool(
        self: &Arc<Self>,
        task_id: &str,
        action: super::lead_actions::LeadSchedulingAction,
    ) -> Result<String, String> {
        let landed = self.clone().apply_lead_scheduling(task_id, &action).await;
        match landed {
            Ok(content) => Ok(if action.is_look() {
                content
            } else if action.is_continue_with_text() {
                // 带话的 continue 就是「补一句话」：成句已经照 instruct 那份话术拼好了，
                // 不再套调度的「做成了」框——回执和 instruct 的一字不差。
                format!("{LEAD_ACTION_ACCEPTED}：{content}")
            } else {
                format!(
                    "{LEAD_ACTION_ACCEPTED}：{}",
                    super::prompts::schedule_receipt(
                        super::prompts::ScheduleReceipt::Ok,
                        &[("result", content.trim_end())],
                    )
                )
            }),
            Err(reason) => {
                // 时间线记人话的原因（给人看的）；回执给它的话包一层「没有做成」的框。
                let _ = self
                    .note_talk_action_failed(task_id, reason.trim().to_string())
                    .await;
                Err(super::prompts::schedule_receipt(
                    super::prompts::ScheduleReceipt::Failed,
                    &[("reason", reason.trim())],
                ))
            }
        }
    }

    /// 文字路径的调度动作起后台任务去做（[`Self::apply_lead_action`] 里那条注释说的成环问题：
    /// 单独放一个同步函数，未来在这里构造、不进调用方的类型，同 `handle.rs` 的 `spawn_handle`）。
    /// 往来卡片（v0.10.3 需求2 前半）：调度动作先落一条「受理中」，后台做完补结果——成了带结果，
    /// 没成带原因（`talk_action_failed` 那类）。
    fn spawn_lead_scheduling(
        self: &Arc<Self>,
        task_id: &str,
        action: &super::lead_actions::LeadSchedulingAction,
    ) {
        let me = Arc::clone(self);
        let (id, action) = (task_id.to_string(), action.clone());
        self.spawn_job(async move {
            if let Err(reason) = me.apply_lead_scheduling(&id, &action).await {
                let _ = me.note_talk_action_failed(&id, reason).await;
            }
        });
    }

    /// 「引擎想照主智能体的意思做一件事、没做成」记进任务的时间线（`talk_action_failed`）。
    async fn note_talk_action_failed(self: &Arc<Self>, task_id: &str, note: String) {
        let _ = self
            .push_event(NewEvent::new(
                task_id,
                None,
                "talk_action_failed",
                note,
                None,
                self.now(),
            ))
            .await;
    }

    /// 把失败原因交回主智能体的那句话（v0.10.3 需求3 批次05）：引子（留在用户气泡里的事实）
    /// + 话术块（改法建议，包标记走在后缀位，回放剥掉）。
    pub(crate) fn replan_retry_message(round: u32, max: u32, reason: &str) -> String {
        let body = super::prompt_render::render(
            &internal_prompts::PROMPT_TASK_REPLAN_RETRY,
            &[],
            &[("reason", reason.trim())],
        );
        format!(
            "调整方案没有成功（第 {round}/{max} 次自动重试）：{}\n\n{}\n{}\n{}",
            truncate_chars(reason.trim(), 300),
            internal_prompts::TASK_REPLAN_RETRY_OPEN,
            body,
            internal_prompts::TASK_REPLAN_RETRY_CLOSE
        )
    }

    /// 调整方案没成之后（v0.10.3 需求3 批次05）：校验没过的别急着停——把原因交回主智能体
    /// （`send_lead_messages`，按「用户在主会话里说话」的正常路径送进它的会话），让它自己把
    /// 要求改对再交（自动重试）；交回最多 [`MAX_REPLAN_RETRIES`] 轮，仍不过才停下，在往来卡、
    /// 时间线与方案卡里等人决定下一步。超时 / 没发出去 / 人点停不算参数问题（不是它能改的），
    /// 不交回。来源只接主智能体经 jishu_action / 动作块交的 replan（人在方案面板直接交的调整
    /// 不经过这里——人自己就是司机）。
    async fn after_replan_failed(self: &Arc<Self>, task_id: &str, error: &str) {
        let why = error.trim();
        if why == super::launcher::DISPATCH_TIMEOUT_ERR
            || why == super::launcher::DISPATCH_BUSY_ERR
            || why == super::launcher::DISPATCH_STOPPED_ERR
        {
            return;
        }
        let round = {
            let mut rt = self.lock_rt();
            let round = rt.replan_retries.entry(task_id.to_string()).or_insert(0);
            *round += 1;
            *round
        };
        let reason = truncate_chars(why, 300);
        if round > MAX_REPLAN_RETRIES {
            log::info!("[command-center] 任务 {task_id} 的调整方案连败 {round} 轮，停下等人决定");
            let _ = self
                .push_event(NewEvent::new(
                    task_id,
                    None,
                    "replan_retry_gave_up",
                    format!(
                        "连续 {round} 轮调整都没通过校验（交回主智能体自动重试已用完），先停在原方案。可以在会话里换个说法再让它调、或打开方案面板手动调整步骤"
                    ),
                    None,
                    self.now(),
                ))
                .await;
            return;
        }
        let _ = self
            .push_event(NewEvent::new(
                task_id,
                None,
                "replan_retry",
                format!(
                    "第 {round}/{MAX_REPLAN_RETRIES} 次把没成的原因交回主智能体，让它改了再交：{reason}"
                ),
                None,
                self.now(),
            ))
            .await;
        let message = Self::replan_retry_message(round, MAX_REPLAN_RETRIES, &reason);
        self.send_lead_messages(task_id, vec![message]);
        log::info!(
            "[command-center] 任务 {task_id} 的调整方案没成，第 {round}/{MAX_REPLAN_RETRIES} 次交回主智能体重试"
        );
    }

    /// 方案成功落地：交回重试的轮数清零（v0.10.3 需求3 批次05）——下次再没成从头计。
    pub(crate) fn clear_replan_retries(&self, task_id: &str) {
        self.lock_rt().replan_retries.remove(task_id);
    }

    /// 「给某一步补一句话」怎么做：话送到那一步的执行者那里——正在跑就插进这一轮，停着或已经做完
    /// （2026-12-14 公司体验反馈第 7 条：做完的步骤也能补话，带着这句话再跑一轮）就作为新一轮发出。
    /// 做不成返回情形，由调用方决定怎么说（文字路径记时间线；工具路径回执说原因）。
    async fn apply_instruct(
        self: Arc<Self>,
        steps: &[Step],
        step: &str,
        text: &str,
    ) -> Result<Step, InstructMiss> {
        let now = self.now();
        let Some(target) = find_step(steps, step) else {
            return Err(InstructMiss::NotFound {
                step: step.to_string(),
            });
        };
        // 主会话给步骤补的话：执行者收到的第一行写「主会话」（B2-R3）。时间线与九个调度动作里的
        // `continue` 同一种记法（02 的 15.1：「现在的 instruct 走的就是这条路，把名字和说明摆出来」；
        // 没动方案的记一条「主会话让步骤 5 接着做：……」）——同一件事不留第二种写法。
        match self
            .advance_step(&target.id, text, super::prompts::FollowUpSource::Lead)
            .await
        {
            Ok(next) => {
                let event = NewEvent::new(
                    &next.task_id,
                    Some(&next.id),
                    super::lead_actions::LEAD_ACTION_EVENT,
                    format!(
                        "主会话让{}接着做：{}",
                        next.label(),
                        truncate_chars(text.trim(), 200)
                    ),
                    None,
                    now,
                );
                let _ = self.push_event(event).await;
                Ok(next)
            }
            Err(e) => Err(InstructMiss::NotSent {
                position: target.position,
                title: target.title.clone(),
                reason: e,
            }),
        }
    }

    /// 这个任务的主智能体会话上，有没有一份对话里交上来的完整方案正在落地 / 已经落地
    /// （`Tracked::plan_landing` / `Tracked::plan_landed`，v0.10.1 第二段 0(a)）。只看内存。
    /// 回合结束的收尾见着就不再「请分派者出方案」、不记「没交方案」。
    fn lead_plan_handed(&self, task_id: &str) -> bool {
        let rt = self.lock_rt();
        rt.sessions.values().any(|tracked| {
            tracked.role == Role::Dispatcher
                && tracked.task_id == task_id
                && (tracked.plan_landing || tracked.plan_landed)
        })
    }

    /// 这个任务此刻是不是「还没有方案」（Pending、没有步骤）。
    async fn task_still_awaits_plan(&self, task_id: &str) -> bool {
        let wanted = task_id.to_string();
        self.db(move |s| s.get_task_with_steps(&wanted))
            .await
            .ok()
            .flatten()
            .is_some_and(|(task, steps)| task.status == TaskStatus::Pending && steps.is_empty())
    }
}

/// 一轮里要执行的动作清单（[`CommandCenterService::finish_lead_reply`]）：同一个动作交了两遍只做一遍；
/// 几个 plan 以后一个为准——它只对「还没有方案」的任务有意义，交两次只能是改了主意。
/// 分派者写的「第几步」可能是步骤号、步骤号对应的号尾，照 [`find_step`] 的规矩找。
fn find_step<'a>(steps: &'a [Step], step: &str) -> Option<&'a Step> {
    steps.iter().find(|s| {
        s.id == *step || s.position.to_string() == *step || s.id.ends_with(&format!("-{step}"))
    })
}

/// 「给某一步补一句话」没做成的两种情形。
enum InstructMiss {
    /// 任务里没有这一步。`step` 是分派者写的（号或号尾）。
    NotFound { step: String },
    /// 找到了这一步，话没送出去（执行者的会话起不来之类）。
    NotSent {
        position: u32,
        title: String,
        reason: String,
    },
}

impl InstructMiss {
    /// 记进任务时间线的那一句（给人看的）。
    fn timeline_note(&self) -> String {
        match self {
            InstructMiss::NotFound { step } => {
                format!("分派者想给第 {step} 步补话，但没找到这一步")
            }
            InstructMiss::NotSent {
                position, reason, ..
            } => format!(
                "分派者想给步骤 {} 补话，但没发出去：{}",
                position,
                truncate_chars(reason.trim(), 200)
            ),
        }
    }
}

pub(crate) fn settle_lead_actions(actions: Vec<TalkAction>) -> Vec<TalkAction> {
    let mut out: Vec<TalkAction> = Vec::new();
    for action in actions {
        if matches!(action, TalkAction::Plan { .. }) {
            out.retain(|kept| !matches!(kept, TalkAction::Plan { .. }));
        }
        if !out.contains(&action) {
            out.push(action);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_lead_action_reads_the_last_action_block_and_tolerates_the_old_json_reply() {
        let fenced = "第 2 步我让它用示例配置。\n\n```jishu-action\n{\"type\": \"instruct\", \"step\": 2, \"text\": \"用示例配置\"}\n```";
        assert_eq!(
            parse_lead_action(fenced),
            Some(TalkAction::Instruct {
                step: "2".into(),
                text: "用示例配置".into()
            })
        );
        let two = "```jishu-action\n{\"type\": \"replan\", \"instruction\": \"去掉依赖\"}\n```\n再补一句\n```jishu-action\n{\"type\": \"add_batch\", \"instruction\": \"写文档\"}\n```";
        assert_eq!(
            parse_lead_action(two),
            Some(TalkAction::AddBatch {
                instruction: "写文档".into()
            })
        );
        // 普通代码块不算；老格式（整段 JSON）也算。
        assert_eq!(
            parse_lead_action(
                "看这个：\n```json\n{\"type\": \"replan\", \"instruction\": \"x\"}\n```"
            ),
            None
        );
        assert_eq!(
            parse_lead_action("{\"reply\": \"好\", \"action\": {\"type\": \"replan\", \"instruction\": \"去掉依赖\"}}"),
            Some(TalkAction::Replan { instruction: "去掉依赖".into() })
        );
        // 只是商量：没有动作。
        assert_eq!(parse_lead_action("现在在第 1 步，还要一会儿。"), None);
        // 动作不完整：instruct 没带话 / 类型不认。
        assert_eq!(
            parse_lead_action(
                "```jishu-action\n{\"type\": \"instruct\", \"step\": 1, \"text\": \"\"}\n```"
            ),
            None
        );
        assert_eq!(
            parse_lead_action("```jishu-action\n{\"type\": \"abort\"}\n```"),
            None
        );
    }

    #[test]
    fn the_engine_turn_marker_is_stripped_from_what_people_see() {
        use crate::agent::internal_prompts::strip_internal_prompts;
        let marked =
            "<JISHU-LEAD-TURN kind=\"dispatch\"></JISHU-LEAD-TURN>\n你是任务分派者。请拆分步骤。";
        assert_eq!(
            strip_internal_prompts(marked),
            "你是任务分派者。请拆分步骤。",
            "会话标题取自第一条用户消息，不能带标记"
        );
        assert_eq!(strip_internal_prompts("普通消息"), "普通消息");
    }

    #[test]
    fn engine_turns_are_hidden_and_human_turns_stay() {
        let user = |text: &str| Message {
            role: "user".into(),
            content: vec![ContentBlock::Text {
                text: text.into(),
                tool_ids: Vec::new(),
            }],
            timestamp: None,
            unsent: None,
            provider: None,
            model: None,
            origin: None,
        };
        let assistant = |text: &str| Message {
            role: "assistant".into(),
            content: vec![ContentBlock::Text {
                text: text.into(),
                tool_ids: Vec::new(),
            }],
            timestamp: None,
            unsent: None,
            provider: None,
            model: None,
            origin: None,
        };
        let engine_prompt = format!(
            "{LEAD}kind=review{CLOSE}\n这一步做完了吗",
            LEAD = crate::agent::internal_prompts::LEAD_TURN_OPEN,
            CLOSE = crate::agent::internal_prompts::LEAD_TURN_CLOSE
        );
        // 引擎那一轮里分派者调了工具：用户侧多一条只有工具结果的消息，不能把「藏」停掉。
        let tool_result = Message {
            role: "user".into(),
            content: vec![ContentBlock::ToolResult {
                tool_use_id: "call-1".into(),
                content: serde_json::json!("0000000 done"),
                is_error: false,
                details: None,
            }],
            timestamp: None,
            unsent: None,
            provider: None,
            model: None,
            origin: None,
        };
        let messages = vec![
            user(&engine_prompt),
            assistant("我看看文件。"),
            tool_result,
            assistant("{\"verdict\": \"done\"}"),
            user("现在到哪了？"),
            assistant("在第 1 步。"),
            user(&engine_prompt),
            assistant("{\"verdict\": \"rework\"}"),
        ];
        let kept = hide_lead_engine_turns(messages);
        assert_eq!(
            kept.iter().map(|m| m.role.as_str()).collect::<Vec<_>>(),
            vec!["user", "assistant"],
            "只留人和分派者的对话"
        );
    }

    /// 压缩点标记消息（pi_session 的 JSONL compaction 条目投影，需求26）：
    /// role=assistant、content 纯 PhaseDivider(compaction)（可带压缩花费 Notice）。
    fn compaction_divider(title: &str, with_notice: bool) -> Message {
        let mut content = vec![ContentBlock::PhaseDivider {
            phase: "compaction".into(),
            title: title.into(),
        }];
        if with_notice {
            content.push(ContentBlock::Notice {
                notice: crate::session::SessionNotice::new(
                    crate::session::NoticeKind::CompactionCost,
                ),
            });
        }
        Message {
            role: "assistant".into(),
            content,
            timestamp: None,
            unsent: None,
            provider: None,
            model: None,
            origin: None,
        }
    }

    #[test]
    fn compaction_divider_survives_lead_projection() {
        // 需求26：压缩点标记消息落在最后一个引擎轮次之后（中间没有人在说话）时
        // 不能被投影吞掉——压缩完成后压缩点要留「已压缩」分隔线，读盘回放也在。
        let user = |text: &str| Message {
            role: "user".into(),
            content: vec![ContentBlock::Text {
                text: text.into(),
                tool_ids: Vec::new(),
            }],
            timestamp: None,
            unsent: None,
            provider: None,
            model: None,
            origin: None,
        };
        let assistant = |text: &str| Message {
            role: "assistant".into(),
            content: vec![ContentBlock::Text {
                text: text.into(),
                tool_ids: Vec::new(),
            }],
            timestamp: None,
            unsent: None,
            provider: None,
            model: None,
            origin: None,
        };
        let engine_prompt = format!(
            "{LEAD}kind=review{CLOSE}\n这一步做完了吗",
            LEAD = crate::agent::internal_prompts::LEAD_TURN_OPEN,
            CLOSE = crate::agent::internal_prompts::LEAD_TURN_CLOSE
        );
        let messages = vec![
            user("现在到哪了？"),
            assistant("在第 1 步。"),
            user(&engine_prompt),
            assistant("{\"verdict\": \"done\"}"),
            compaction_divider("上下文已压缩", true),
            user("下一批开发"),
            assistant("好的。"),
        ];
        let kept = hide_lead_engine_turns(messages);
        assert_eq!(
            kept.iter().map(|m| m.role.as_str()).collect::<Vec<_>>(),
            vec!["user", "assistant", "assistant", "user", "assistant"],
            "压缩点分隔线保留在引擎轮次之后、人机对话照旧"
        );
        assert!(
            kept[2].content.iter().any(|block| matches!(block,
                ContentBlock::PhaseDivider { phase, .. } if phase == "compaction")),
            "第 3 条是压缩点分隔线"
        );
        assert!(
            kept[2]
                .content
                .iter()
                .any(|block| matches!(block, ContentBlock::Notice { .. })),
            "压缩花费提示跟着分隔线保留"
        );
        // 失败 / 取消三态（title 不同、形状相同）同样保留。
        let messages = vec![
            user(&engine_prompt),
            assistant("{\"verdict\": \"done\"}"),
            compaction_divider("上下文压缩失败", false),
        ];
        let kept = hide_lead_engine_turns(messages);
        assert_eq!(kept.len(), 1, "失败态的分隔线同样保留");
    }

    #[test]
    fn compaction_divider_does_not_break_engine_turn_scope() {
        // 分隔线夹在两个引擎轮次中间：保留、但不打断轮次作用域——
        // 它后面的引擎轮次照旧按各自的 kind 处理（review 轮照旧吞）。
        let user = |text: &str| Message {
            role: "user".into(),
            content: vec![ContentBlock::Text {
                text: text.into(),
                tool_ids: Vec::new(),
            }],
            timestamp: None,
            unsent: None,
            provider: None,
            model: None,
            origin: None,
        };
        let assistant = |text: &str| Message {
            role: "assistant".into(),
            content: vec![ContentBlock::Text {
                text: text.into(),
                tool_ids: Vec::new(),
            }],
            timestamp: None,
            unsent: None,
            provider: None,
            model: None,
            origin: None,
        };
        let review_prompt = |text: &str| {
            format!(
                "{LEAD}kind=review{CLOSE}\n{text}",
                LEAD = crate::agent::internal_prompts::LEAD_TURN_OPEN,
                CLOSE = crate::agent::internal_prompts::LEAD_TURN_CLOSE
            )
        };
        let messages = vec![
            user(&review_prompt("第一轮")),
            assistant("{\"verdict\": \"done\"}"),
            compaction_divider("上下文已压缩", false),
            user(&review_prompt("第二轮")),
            assistant("{\"verdict\": \"rework\"}"),
            user("人在说话"),
        ];
        let kept = hide_lead_engine_turns(messages);
        assert_eq!(
            kept.iter().map(|m| m.role.as_str()).collect::<Vec<_>>(),
            vec!["assistant", "user"],
            "分隔线保留；后续引擎轮次照旧吞，人在说话照旧"
        );
        assert!(
            kept[0].content.iter().any(|block| matches!(block,
                ContentBlock::PhaseDivider { phase, .. } if phase == "compaction")),
            "保留的那条 assistant 是压缩点分隔线"
        );
    }

    #[test]
    fn compaction_marker_detection_does_not_swallow_mixed_content() {
        // 判定不误伤：PhaseDivider 拼着正文 / 工具卡的混合消息不算压缩标记——
        // 在非 plan 轮次里照旧按轮次尾巴吞（不能因含分隔线块就整条放行）。
        let user = |text: &str| Message {
            role: "user".into(),
            content: vec![ContentBlock::Text {
                text: text.into(),
                tool_ids: Vec::new(),
            }],
            timestamp: None,
            unsent: None,
            provider: None,
            model: None,
            origin: None,
        };
        let mixed = Message {
            role: "assistant".into(),
            content: vec![
                ContentBlock::PhaseDivider {
                    phase: "compaction".into(),
                    title: "上下文已压缩".into(),
                },
                ContentBlock::Text {
                    text: "后面还有话".into(),
                    tool_ids: Vec::new(),
                },
            ],
            timestamp: None,
            unsent: None,
            provider: None,
            model: None,
            origin: None,
        };
        let engine_prompt = format!(
            "{LEAD}kind=review{CLOSE}\n这一步做完了吗",
            LEAD = crate::agent::internal_prompts::LEAD_TURN_OPEN,
            CLOSE = crate::agent::internal_prompts::LEAD_TURN_CLOSE
        );
        let messages = vec![user(&engine_prompt), mixed];
        let kept = hide_lead_engine_turns(messages);
        assert_eq!(kept.len(), 0, "混合内容不算压缩标记，非 plan 轮次里照旧吞");

        // 其它 phase 的分隔线混进压缩分隔线（非纯标记）：不算压缩标记——
        // 引擎轮次里照旧按轮次尾巴吞，不因含一块 compaction 分隔线就整条放行。
        let mixed_phase = Message {
            role: "assistant".into(),
            content: vec![
                ContentBlock::PhaseDivider {
                    phase: "compaction".into(),
                    title: "上下文已压缩".into(),
                },
                ContentBlock::PhaseDivider {
                    phase: "custom_stage".into(),
                    title: "某阶段".into(),
                },
            ],
            timestamp: None,
            unsent: None,
            provider: None,
            model: None,
            origin: None,
        };
        let messages = vec![user(&engine_prompt), mixed_phase];
        let kept = hide_lead_engine_turns(messages);
        assert_eq!(kept.len(), 0, "混入其它 phase 分隔线不算纯压缩标记，照旧吞");

        // 纯提示消息（只有 Notice、没有分隔线）也不是压缩标记——照旧吞。
        let notice_only = Message {
            role: "assistant".into(),
            content: vec![ContentBlock::Notice {
                notice: crate::session::SessionNotice::new(
                    crate::session::NoticeKind::CompactionCost,
                ),
            }],
            timestamp: None,
            unsent: None,
            provider: None,
            model: None,
            origin: None,
        };
        let messages = vec![user(&engine_prompt), notice_only];
        let kept = hide_lead_engine_turns(messages);
        assert_eq!(kept.len(), 0, "纯 Notice 消息不是压缩标记，照旧吞");
    }
}
