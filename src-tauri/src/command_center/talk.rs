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
//! （[`super::launcher`] 加的），读会话时整轮不给人看（[`project_lead_engine_turns`]；装包后第四轮
//! 起出方案轮次里落了地的方案换成方案卡片留在会话里），流式期间
//! 事件门也不把它们发往界面——会话页里只留人和分派者的对话。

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
    out.push_str(
        "\n【怎么回答】先用用户的语言、用普通文字写给他看的话（简短说清你的判断；只是商量、问进度、\n\
         要你解释时就只有这段话）。如果你要引擎替你做一件事，在最后单独输出一个代码块，语言标记写\n\
         jishu-action，内容是一个 JSON 对象，三选一：\n\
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
pub(crate) fn read_lead_action(text: &str) -> LeadAction {
    let mut block: Option<Result<TalkAction, ()>> = None;
    let mut rest = text;
    while let Some(start) = rest.find("```") {
        let after = &rest[start + 3..];
        let (lang, body, tail) = match after.find("```") {
            Some(end_rel) => {
                let (lang, body) = after.split_once('\n').unwrap_or((after, ""));
                (lang, body[..end_rel.saturating_sub(lang.len() + 1)].trim(), &after[end_rel + 3..])
            }
            // 没有收尾的围栏：后面的全当块内容（写到结尾就停了）。
            None => {
                let (lang, body) = after.split_once('\n').unwrap_or((after, ""));
                (lang, body.trim(), "")
            }
        };
        if lang.trim() == ACTION_BLOCK_LANGUAGE {
            block = Some(parse_action_doc(body).ok_or(()));
        }
        rest = tail;
    }
    match block {
        Some(Ok(action)) => LeadAction::Action(action),
        Some(Err(())) => LeadAction::Malformed,
        None => match parse_legacy_action(text) {
            Some(action) => LeadAction::Action(action),
            None => LeadAction::None,
        },
    }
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
/// 出方案的引擎轮次（标记里的 kind）：只有这几轮里落了地的方案要给人看。
const PLAN_TURN_KINDS: [&str; 3] = [
    DispatcherTurn::DISPATCH,
    DispatcherTurn::REPLAN,
    DispatcherTurn::BATCH,
];

/// 方案落地时随方案一起写进时间线的那一笔（`plan_adopted`，`data` = 记录本身；`record` 为空就不写）。
pub(crate) fn plan_record_event(task_id: &str, record: Option<&serde_json::Value>, now: i64) -> Option<NewEvent> {
    record.map(|data| NewEvent::new(task_id, None, PLAN_ADOPTED_EVENT, String::new(), Some(data.clone()), now))
}

/// 引擎轮次标记里的 kind（`<JISHU-LEAD-TURN kind="…">`）；不是引擎轮次 → `None`。
pub(crate) fn engine_turn_kind(message: &Message) -> Option<String> {
    if message.role != "user" {
        return None;
    }
    message.content.iter().find_map(|block| {
        let ContentBlock::Text { text, .. } = block else {
            return None;
        };
        let rest = text
            .trim_start()
            .strip_prefix(crate::agent::internal_prompts::LEAD_TURN_OPEN)?
            .trim_start();
        // 真实写法是 `kind="dispatch"`；不带引号的写法（单测里有）也认。
        let after = rest.strip_prefix("kind=")?.trim_start();
        let kind = match after.strip_prefix('"') {
            Some(quoted) => quoted.split_once('"')?.0,
            None => after.split(|c: char| c.is_whitespace() || c == '<' || c == '>').next()?,
        };
        (!kind.is_empty()).then(|| kind.to_string())
    })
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
pub(crate) fn tidy_action_fence(text: &str) -> String {
    let fence = format!("```{ACTION_BLOCK_LANGUAGE}");
    let mut out = String::with_capacity(text.len() + 8);
    let mut rest = text;
    loop {
        let Some(pos) = rest.find(&fence) else {
            out.push_str(rest);
            break;
        };
        let (before, after) = rest.split_at(pos);
        let after = &after[fence.len()..];
        out.push_str(before);
        if !out.is_empty() && !out.ends_with('\n') {
            out.push('\n');
        }
        out.push_str(&fence);
        match after.find("```") {
            Some(end) => {
                out.push_str(&after[..end + 3]);
                rest = &after[end + 3..];
            }
            None => {
                out.push_str(after.trim_end());
                out.push_str("\n```");
                rest = "";
            }
        }
    }
    out
}

/// 读会话时把引擎问分派者的轮次藏起来（没有落地记录可对照时的样子，见 [`project_lead_engine_turns`]）。
#[cfg(test)]
pub(crate) fn hide_lead_engine_turns(messages: Vec<Message>) -> Vec<Message> {
    project_lead_engine_turns(messages, &[])
}

/// 读会话时把引擎问分派者的轮次整理成人该看的样子（装包后第四轮反馈，用户：「进入会话页签，也应该
/// 能看到之前创建方案的历史会话记录。方案应该在会话中直接渲染出来」）：
/// - 引擎轮次从带标记的用户消息开始，直到下一条**人在说话**的用户消息（有文字的）为止；中间分派者调了
///   工具，用户侧会多一条只有工具结果、没有文字的消息——那不是人在说话，不算轮次结束；
/// - 出方案的轮次（dispatch / replan / batch）：提示词、工具调用、没通过校验的尝试都不显示；分派者
///   那一轮里**落了地的方案**（`plan_adopted` 记过的，按内容对上）换成一张方案卡片——一条只有
///   ```jishu-plan 代码块的助手消息，内容是那条记录（最后落地的那个多一个 `latest: true`）；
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
    let latest = adopted.len().saturating_sub(1);
    let mut out: Vec<Message> = Vec::with_capacity(messages.len());
    // 正在引擎轮次里：Some(标记里的 kind)。
    let mut turn: Option<String> = None;
    for message in messages {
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
        if !PLAN_TURN_KINDS.contains(&kind) || message.role != "assistant" {
            continue;
        }
        for block in &message.content {
            let ContentBlock::Text { text, .. } = block else {
                continue;
            };
            let Some(doc) = super::prompts::parse_plan(text) else {
                continue;
            };
            let Some(index) = recorded.iter().position(|entry| entry.as_ref() == Some(&doc)) else {
                continue;
            };
            let Some(mut card) = adopted.get(index).cloned() else {
                continue;
            };
            if let Some(fields) = card.as_object_mut() {
                fields.insert("latest".into(), serde_json::Value::Bool(index == latest));
            }
            out.push(Message {
                role: "assistant".to_string(),
                content: vec![ContentBlock::Text {
                    text: format!("```{PLAN_CARD_LANGUAGE}\n{card}\n```"),
                    tool_ids: Vec::new(),
                }],
                timestamp: message.timestamp,
                unsent: None,
            });
        }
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
