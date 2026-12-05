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

use super::engine::step_event;
use super::model::*;
use super::service::CommandCenterService;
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
    Plan { acceptance: Option<String> },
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

/// 回答里引擎认的动作块的语言标记。
pub(crate) const ACTION_BLOCK_LANGUAGE: &str = "jishu-action";

/// 给用户消息带的说明块：任务现状 + 能做的三件事 + 回答格式。界面上看不见（回放时剥掉）。
pub(crate) fn talk_context_block(task: &Task, steps: &[Step]) -> String {
    let mut out = String::new();
    out.push_str(crate::agent::internal_prompts::TASK_TALK_OPEN);
    out.push_str(
        "\n你现在在和人商量下面这个任务（分派者是你，执行者是别人；你不执行任何步骤）。\n",
    );
    out.push_str(&super::prompts::goal_block(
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
        if step.attention != Attention::None {
            out.push_str(&format!("（{}）", step.attention.label()));
        }
        out.push('\n');
    }
    // 动作块怎么交（v0.10.0 需求2 装包后产物中心里多出 `…/dispatcher/nul`，用户：「我想查的是为何他会写一个
    // nul，能不能解决，而不是不让他有写的权限」）：以前写的是「在最后单独输出一个代码块，语言标记写
    // jishu-action，内容：{…}」，模型把它执行成了调用写文件的工具——把动作块 JSON 当文件内容写进名叫
    // `jishu-action` / `nul` 的文件，或者在写给用户看的话和动作块之间往 `nul` 写一个占位内容（12-05 实测
    // 50 次里 8 次：直接发起 24 次里 3 次、先问后答 18 次里 5 次；产物中心因此多出一个并不存在的文件）。
    // 它每次都另外把动作块当文字输出了，写文件是多做的一步。所以这里说清动作块是什么、引擎从哪儿读：
    // 它是回复文字的最后几行，引擎读的是回复文字、不读文件，交它不创建文件、也不调用工具。
    out.push_str(
        "\n【怎么回答】先用用户的语言、用普通文字写给他看的话（简短说清你的判断；只是商量、问进度、\n\
         要你解释时就只有这段话）。如果你要引擎替你做一件事，在这条回复的最后写上动作块。\n\
         动作块和你写给他的话一样，是直接写在回复里的文字，不是文件：引擎读的就是你这条回复的文字，\n\
         不读文件，所以交动作不创建文件、也不调用工具。写法：回复的最后单独一行写三个反引号加\n\
         jishu-action，下一行是一个 JSON 对象，再单独一行三个反引号收尾。JSON 对象三选一：\n\
         {\"type\": \"instruct\", \"step\": 2, \"text\": \"给这一步的执行者补的一句话\"}（给某一步补话，等于替用户点了「推进」）\n\
         {\"type\": \"replan\", \"instruction\": \"怎么调整还没开始的步骤、依赖怎么改\"}（调整方案，照旧过校验与确认）\n\
         {\"type\": \"add_batch\", \"instruction\": \"这一批要做什么\"}（给当前任务安排下一批）\n\
         【规则】\n\
         - 用户想给正在做或已经停下的某一步交代一句：instruct，step 写这一步的序号。\n\
         - 用户想改还没开始的步骤、增删步骤、改依赖：replan（任务已完成或已取消时不能调整方案，在给他看的话里说明）。\n\
         - 用户说「新开一个子任务」「再加一批」「接着做下一批」：add_batch——在这个任务里加一批，不要另起新任务。\n\
         - 需要用户提供凭据、花钱、删数据、改项目外的内容：在给他看的话里问清楚，不带动作块。\n\
         - 不带动作块时不要输出代码块。\n",
    );
    if task.status == TaskStatus::Pending {
        // 在会话里发起的任务（v0.10.0 需求2 装包后第七轮反馈第 1 条，用户裁决：「如果用户的会话中提炼不出验收标准，
        // agent 需要问一下用户，用户可以让选择不填」；第八轮反馈第 2 条，用户：「光启动就问了我两次一样的问题，一次是
        // 确认方案，一次是确认执行……不要引导智能体去进行询问，事项比较明确的任务，直接规划就行」）。
        // 默认的路是「自己定、当轮就交出方案」；问是例外，只许问一次。以前这里写的是「先确认你理解的目标 →
        // 验收标准……提炼不出来就问 → 都定了再输出动作块」，模型照着走成了连问两次（确认方案、确认执行）。
        // 只写「只问一次」不够：实测（12-05，flash）人选了「不填」之后，它接着又问「骨架用哪种技术栈」——
        // 所以第 3 条把「没说的细节」排除在提问理由之外，第 5 条写明答完不再问第二个问题。
        // 还不够：同一天复测 SF-4c（人让它「先问清楚再出方案」），它问完「想做什么」又问了一张「验收标准
        // 怎么定」——把两次问算成了两件事。所以写明一轮里只许一张提问卡、问过一次就算用掉了；写了还是红
        // （连跑两遍），第 4 条末尾把这个场景直接写出来：那也是同一张卡，选项写成一套套完整做法。
        out.push_str(
            "\n【现在要做的事】这个任务是用户刚在会话里发起的，还没有方案。上面【任务目标】是他这句话的正文，\n\
             这句话就是任务的来由（他这句话里可能还带着附件、点名的技能或扩展）。\n\
             1. 验收标准由你来定：能从他的话里提炼出来的，就用几条简短的标准写给他看。不用先问他确认，\n\
                也不要问「可以开始了吗」「是否确认」这类问题——事项明确的任务直接往下走。\n\
             2. 定得下来：这一轮就交出方案。写给他看的话之后，在同一条回复的最后写上动作块（写法见\n\
                【怎么回答】：它是直接写在回复里的文字，交它不创建文件、也不调用工具），内容：\n\
                {\"type\": \"plan\", \"acceptance\": \"你定的验收标准\"}。\n\
                引擎从这条回复的文字里读到它，会记下验收标准、再请你出方案；出方案是另外一轮，按那一轮给的格式输出。\n\
             3. 他的话里没说到的细节（用什么技术、放在哪个目录这类）不算「看不出」：按最常见的做法定，\n\
                在给他看的话里写明你的假设，不要为这些问他。\n\
             4. 只有实在看不出「要做什么、做成什么样算完」、不问就会做偏时才问：只问一次。\n\
                整个这一轮只许一张提问卡，要做什么、做成什么样算完一次问全；选项里必须有一项是\n\
                「不填验收标准，直接出方案」；这一轮只问，不带动作块。\n\
                他让你「先问清楚再出方案」的，也是这一张卡：问想做什么时把每个选项写成一套完整做法\n\
                （做成什么样算完写在选项里），照样带「不填验收标准，直接出方案」；他选完不再问，直接出方案。\n\
             5. 他回答之后不再确认、也不再问第二个问题：那一次已经用掉了，不管刚才问的是什么，验收标准\n\
                都由你定（照第 3 条）。直接按第 2 条交方案动作：他答完之后，这一轮你剩下的输出只有写给\n\
                他看的话和回复最后的动作块文字，交它不调用工具。他给了标准就用他的；选了不填时 acceptance 写空字符串\n\
                （你打算按什么口径做，在给他看的话里写明）。\n\
             - 这一步不要用 instruct / replan / add_batch。\n",
        );
    }
    out.push_str(crate::agent::internal_prompts::TASK_TALK_CLOSE);
    out
}

/// 分派者回答里的动作块读出来是什么。
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum LeadAction {
    /// 回答里没有动作块：只是说话。
    None,
    /// 有，而且认得。
    Action(TalkAction),
    /// 有动作块，但里面的 JSON 认不出（写了却执行不了——要明说，不能一声不响）。
    Malformed,
}

/// 从分派者的回答里认出它想让引擎做的事：最后一个 ```jishu-action 代码块；没有的话，整段就是
/// 一个带 action 的 JSON 对象也算（老会话里它可能还按旧格式答）。都不是 → [`LeadAction::None`]。
///
/// 围栏没收尾也算（装包后第四轮反馈实测：flash 回答到结尾常常不写收尾的 ```，正文停在 `"}`——
/// 只认成对围栏时这个动作块就被当成没有，引擎什么也不做，人在会话里说了怎么改、方案却不动）。
///
/// 围栏是三个**或更多**反引号（装包后第八轮反馈复测：flash 的一句回答里带着行内代码，动作块围成了
/// 四个——只认三个时语言标记前多出一个反引号、对不上，动作块被当成没有；界面上那颗「主智能体的决定」
/// 照画，任务却停在待出方案）。
///
/// 一行围栏都没写、把动作 JSON 直接贴在话的后面也算（同一天复测 SF-3：只认「回答的结尾就是它」的那一个，
/// 见 [`trailing_bare_action`]）。
pub(crate) fn read_lead_action(text: &str) -> LeadAction {
    let mut block: Option<Result<TalkAction, ()>> = None;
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
            block = Some(parse_action_doc(body).ok_or(()));
        }
        rest = tail;
    }
    match block {
        Some(Ok(action)) => LeadAction::Action(action),
        Some(Err(())) => LeadAction::Malformed,
        None => match parse_legacy_action(text).or_else(|| trailing_bare_action(text)) {
            Some(action) => LeadAction::Action(action),
            None => LeadAction::None,
        },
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
            Some(TalkAction::Plan { acceptance })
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
        _ => None,
    }
}

/// 方案落地时记的时间线事件（`mod.rs` 的 `run_dispatch`）：`data` = `{ plan, batch_no, reason, adjusted }`。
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

/// 方案落地时随方案一起写进时间线的那一笔（`plan_adopted`，`data` = 记录本身；`record` 为空就不写）。
pub(crate) fn plan_record_event(task_id: &str, record: Option<&serde_json::Value>, now: i64) -> Option<NewEvent> {
    record.map(|data| NewEvent::new(task_id, None, PLAN_ADOPTED_EVENT, String::new(), Some(data.clone()), now))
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

/// 分派者回答人的那一轮：把动作块的围栏理整齐（只动 ```jishu-action 这一种）——引擎认得出没另起一行、
/// 没收尾的动作块（[`read_lead_action`]），界面上的「主智能体的决定」也要画得出来，不然会话里是一大段原文。
fn tidy_lead_reply(message: Message) -> Message {
    if message.role != "assistant" {
        return message;
    }
    let content = message
        .content
        .into_iter()
        .map(|block| match block {
            ContentBlock::Text { text, tool_ids } => ContentBlock::Text {
                text: tidy_action_fence(&text),
                tool_ids,
            },
            other => other,
        })
        .collect();
    Message { content, ..message }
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

/// 读会话时把引擎问分派者的轮次整理成人该看的样子（装包后第四轮反馈，用户：「进入会话页签，也应该
/// 能看到之前创建方案的历史会话记录。方案应该在会话中直接渲染出来」；第七轮反馈第 2 条，用户：
/// 「一开始分配阶段用户啥也看不到，应该在会话页面直接流式输出」、第 7 条「会话中的卡片应该和右上角的
/// 任务卡片一致」「不留〔旧版〕」）：
/// - 引擎轮次从带标记的用户消息开始，直到下一条**人在说话**的用户消息（有文字的）为止；中间分派者调了
///   工具，用户侧会多一条只有工具结果、没有文字的消息——那不是人在说话，不算轮次结束；
/// - 出方案的轮次（dispatch / replan / batch）：和流式期间同一个样子（事件门放行思考与工具、拦下文字）——
///   思考过程、工具调用、工具结果照留；文字是写给引擎的方案（JSON 或没通过校验的尝试），不给人看；
///   **最后一版落了地的方案**（`plan_adopted` 记过的，按内容对上）换成一张方案卡片——一条 ```jishu-plan
///   代码块。旧版方案不留卡片（卡片画的是任务当前的步骤，留几张也是同一份内容）；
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
    let mut out: Vec<Message> = Vec::with_capacity(messages.len());
    // 正在引擎轮次里：Some(标记里的 kind)。
    let mut turn: Option<String> = None;
    for (position, message) in messages.into_iter().enumerate() {
        if message.role == "user" {
            if let Some(kind) = engine_turn_kind(&message) {
                turn = Some(kind);
                continue;
            } else if has_visible_text(&message) {
                turn = None;
            }
        }
        let Some(kind) = turn.as_deref() else {
            out.push(tidy_lead_reply(message));
            continue;
        };
        if !is_plan_turn_kind(kind) {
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
            let Some(mut card) = latest_adopted.and_then(|index| adopted.get(index).cloned())
            else {
                continue;
            };
            if let Some(fields) = card.as_object_mut() {
                fields.insert("latest".into(), serde_json::Value::Bool(true));
            }
            content.push(ContentBlock::Text {
                text: format!("```{PLAN_CARD_LANGUAGE}\n{card}\n```"),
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
        });
    }
    out
}

impl CommandCenterService {
    /// 人在会话页里和分派者说完一句、分派者这一轮结束了：看它有没有要让引擎做的事，有就做。
    /// 回答本身留在会话里给人看（不走时间线）；这里只把「引擎替它做了什么」记进时间线。
    pub(super) async fn finish_lead_reply(
        self: Arc<Self>,
        task_id: &str,
        reply: Result<String, String>,
    ) {
        let now = self.now();
        let text = match reply {
            Ok(text) => text,
            Err(e) => {
                let _ = self
                    .push_event(NewEvent::new(
                        task_id,
                        None,
                        "talk_failed",
                        format!(
                            "分派者这一轮没有正常结束（{}）",
                            truncate_chars(e.trim(), 300)
                        ),
                        None,
                        now,
                    ))
                    .await;
                return;
            }
        };
        let action = match read_lead_action(&text) {
            LeadAction::Action(action) => action,
            LeadAction::None => return,
            LeadAction::Malformed => {
                // 它想替人做一件事，可动作块写坏了：一声不响会让人以为已经做了——明说。
                let _ = self
                    .push_event(NewEvent::new(
                        task_id,
                        None,
                        "talk_action_failed",
                        "分派者想让引擎替你做一件事，但它写的动作块认不出来，没有执行；可以换个说法再说一次".to_string(),
                        None,
                        now,
                    ))
                    .await;
                return;
            }
        };
        // 动作按回答之后的最新状态做（它想话的这一轮里，步骤可能又往前走了）。
        let wanted = task_id.to_string();
        let latest = self
            .db(move |s| s.get_task_with_steps(&wanted))
            .await
            .ok()
            .flatten();
        let Some((task, steps)) = latest else {
            // 回答期间任务被删了：没什么可做的。
            return;
        };
        let mut notes: Vec<String> = Vec::new();
        match &action {
            TalkAction::Instruct { step, text } => {
                let target = steps.iter().find(|s| {
                    s.id == *step
                        || s.position.to_string() == *step
                        || s.id.ends_with(&format!("-{step}"))
                });
                match target {
                    Some(target) => match self.advance_step(&target.id, text).await {
                        Ok(next) => {
                            let event = step_event(
                                &next,
                                "step_talk_instructed",
                                format!(
                                    "{}分派者按你的意思补了一句话：{}",
                                    next.label(),
                                    truncate_chars(text.trim(), 300)
                                ),
                                now,
                            );
                            let _ = self.push_event(event).await;
                        }
                        Err(e) => notes.push(format!(
                            "分派者想给步骤 {} 补话，但没发出去：{}",
                            target.position,
                            truncate_chars(e.trim(), 200)
                        )),
                    },
                    None => notes.push(format!("分派者想给第 {step} 步补话，但没找到这一步")),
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
                    let me = Arc::clone(&self);
                    let (id, instruction) = (task.id.clone(), instruction.clone());
                    self.spawn_job(async move {
                        if let Err(e) = me.replan_task(&id, &instruction).await {
                            let now = me.now();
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
                        }
                    });
                }
            }
            TalkAction::Plan { acceptance } => {
                // 只有还没有方案的任务能这样发起（v0.10.0 装包后第七轮反馈第 1 条）。
                if task.status != TaskStatus::Pending || !steps.is_empty() {
                    notes.push(
                        "主智能体想为这个任务出方案，但它已经有方案了；要调整请在会话里说怎么改"
                            .to_string(),
                    );
                } else {
                    let now = self.now();
                    let mut next = task.clone();
                    // 验收标准 = 主智能体交回来的那一句（它自己定的，或用户给的）；用户选了不填就没有。
                    next.acceptance = acceptance.clone().filter(|a| !a.trim().is_empty());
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
                        .db(move |s| {
                            s.transition_task(&stored, &[TaskStatus::Pending], Some(&event))
                        })
                        .await;
                    match written {
                        Ok(Some(written)) => {
                            self.emit_event(&written);
                            let me = Arc::clone(&self);
                            let id = task.id.clone();
                            self.spawn_job(async move {
                                let _ = me.run_dispatch(id, super::DispatchJob::Initial).await;
                            });
                        }
                        Ok(None) => notes.push("任务的状态刚刚变了，这次没有出方案".to_string()),
                        Err(e) => notes.push(format!(
                            "没能记下验收标准：{}",
                            truncate_chars(e.trim(), 200)
                        )),
                    }
                }
            }
            TalkAction::AddBatch { instruction } => {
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
                let me = Arc::clone(&self);
                let (id, instruction) = (task.id.clone(), instruction.clone());
                self.spawn_job(async move {
                    if let Err(e) = me.add_batch(&id, &instruction).await {
                        let now = me.now();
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
                    }
                });
            }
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
        };
        let assistant = |text: &str| Message {
            role: "assistant".into(),
            content: vec![ContentBlock::Text {
                text: text.into(),
                tool_ids: Vec::new(),
            }],
            timestamp: None,
            unsent: None,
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
}
