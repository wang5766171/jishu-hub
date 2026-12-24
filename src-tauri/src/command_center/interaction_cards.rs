//! 读会话时把往来记录合成**往来卡片**（v0.10.3 需求2 前半）：主智能体和执行者的每一次往来
//! 都在对话流里，按「方向 + 类型」归成卡片；对话流里前后相邻、方向和类型都一样的，合成一组。
//! 卡片默认折叠一行，点开看这一组里每一条的具体内容——内容是系统照实记的（`interactions.rs`），
//! 不改写、不花模型。
//!
//! 卡片不是主智能体说的话：它由引擎在读会话时合成，是一条只有 ```jishu-interaction 代码块的
//! **助手消息**（和方案卡片同一个做法：数据在档案库里，读的时候合成），会话插件
//! `session.command-center-interaction` 把它画成卡片。相邻同向同类的合成在投影时做：方向、类型
//! 都一样的相邻记录并成一张卡片，折叠行按条数写「给 codex 发送了 3 条消息」；展开后每一条的
//! 行头与全文都在。
//!
//! 折叠行（卡片标题）的口径（代定 E(需求2)-4，见决策清单）：
//! - 单条：按这一条的方向与类型给一行（消息类照需求定的口径写「给 codex 发送了一条消息（第 N 步）」；
//!   工具类写「第 N 步：跳过」「第 N 步：同意使用 X」；其他类写「复核第 N 步：要返工」这类）；
//! - 多条：同一方向同一类型的计数行（「给 codex 发送了 3 条消息」「收到 2 条反馈」的计数口径），
//!   这几条同属一步时补「（第 N 步）」。
//!
//! 「主智能体的决定」那一行（```jishu-action 小条）被这套卡片整个取代：调度动作归「工具」、
//! 补话归「消息」、裁决归「工具 / 消息」——投影层把那几种动作块与对应工具调用摘掉
//! （`talk.rs` 的 `tidy_lead_reply`），只留验收标准的 plan 小条与方案卡片。

use super::interactions::{
    Interaction, InteractionDirection, InteractionKind, InteractionResultState,
};
use crate::session::{ContentBlock, Message};

/// 往来卡片在会话里占的代码块语言（`talk.rs` 的 `PLAN_CARD_LANGUAGE` 同一个做法）。
pub(crate) const INTERACTION_CARD_LANGUAGE: &str = "jishu-interaction";

/// 一组卡片里的单条往来（卡片 JSON 的 `entries` 元素；camelCase 对前端）。
#[derive(serde::Serialize)]
struct CardEntry<'a> {
    id: i64,
    at: i64,
    detail: &'a str,
    summary: &'a str,
    content: &'a str,
    /// 这一条属于哪一步（显示序号）；没有步骤的往来不写。看板步骤卡取「最近一条往来」用。
    #[serde(rename = "stepNo", skip_serializing_if = "Option::is_none")]
    step_no: Option<i64>,
    /// 调度动作族的结果状态（受理中 / 成了 / 没成）；没有结果的往来为空。
    #[serde(rename = "resultState", skip_serializing_if = "Option::is_none")]
    result_state: Option<&'static str>,
    #[serde(rename = "resultNote", skip_serializing_if = "Option::is_none")]
    result_note: Option<&'a str>,
}

/// 一张往来卡片（卡片 JSON；`v` 给以后加字段留余地）。
#[derive(serde::Serialize)]
struct CardDoc<'a> {
    v: u32,
    direction: &'static str,
    kind: &'static str,
    /// 折叠时的一行（合成好的中文）。
    title: String,
    entries: Vec<CardEntry<'a>>,
}

/// 卡片时间戳取组里第一条的落库时刻（插回消息流时按它排）。
fn group_at(entries: &[&Interaction]) -> i64 {
    entries.first().map(|e| e.at).unwrap_or_default()
}

/// 这一组是不是同属一步（`step_no` 都一样且不为空）。
fn uniform_step(entries: &[&Interaction]) -> Option<i64> {
    let first = entries.first()?.step_no?;
    entries
        .iter()
        .all(|e| e.step_no == Some(first))
        .then_some(first)
}

/// 折叠行的「· 分类」标签：按落库子类（`detail`）给一个说法（批次02 反馈：卡片要有描述内容，
/// 折叠时也看得出这是什么——「给 Jishu Agent 发送了一条消息（第 42 步）· 派活」）。
/// 认不出的子类不标（以后加新落点忘了配标签也不出乱字）。与 `interactions.rs` 模块注释里
/// 的子类清单一一对应；两处新增子类时同步。
fn detail_label(detail: &str) -> &'static str {
    match detail {
        "dispatch" => "派活",
        "nudge" => "补话",
        "interrupt" => "打断换做法",
        "rework" => "返工指令",
        "relay" => "转达",
        "verdict_reply" => "裁决答复",
        "verdict_tool" => "裁决审批",
        "tool_request" => "请求用工具",
        "question" => "提问",
        "report" => "结果上报",
        "blocked" => "受阻",
        "review" => "复核",
        "handle_wait" => "处置：继续等",
        "handle_advice" => "处置建议",
        "handle_escalate" => "处置：转交用户",
        // 调度动作族（含安排下一批）：照用户原话的样子「安排下一批 · 调度动作 · 已受理」。
        "scheduling" | "add_batch" => "调度动作",
        "replan" => "调整方案",
        _ => "",
    }
}

/// 折叠行的调度结果词（批次02 反馈：受理中 / 成功 / 失败及原因，折叠时也看得出成了没有）。
/// 只有调度动作族带结果（`result`）；全组都是受理中「已受理」、全成功「成功」、全失败
/// 「失败：原因（截 60 字，全文在展开后的条目行里）」、混合态按计数。没有结果的组返回空。
fn result_word(entries: &[&Interaction]) -> String {
    let mut pending = 0usize;
    let mut ok = 0usize;
    let mut failed = 0usize;
    let mut failure_note = "";
    for entry in entries {
        if let Some(result) = &entry.result {
            match result.state {
                InteractionResultState::Pending => pending += 1,
                InteractionResultState::Ok => ok += 1,
                InteractionResultState::Failed => {
                    failed += 1;
                    if failure_note.is_empty() {
                        failure_note = result.note.trim();
                    }
                }
            }
        }
    }
    let total = pending + ok + failed;
    if total == 0 {
        return String::new();
    }
    if pending == total {
        return "已受理".to_string();
    }
    if ok == total {
        return "成功".to_string();
    }
    if failed == total {
        if failure_note.is_empty() {
            return "失败".to_string();
        }
        let mut cut: String = failure_note.chars().take(60).collect();
        if failure_note.chars().count() > 60 {
            cut.push('…');
        }
        return format!("失败：{cut}");
    }
    let mut parts = Vec::new();
    if ok > 0 {
        parts.push(format!("{ok} 成功"));
    }
    if failed > 0 {
        parts.push(format!("{failed} 失败"));
    }
    if pending > 0 {
        parts.push(format!("{pending} 受理中"));
    }
    parts.join(" / ")
}

/// 「（第 N 步）」后缀：行头里已经写了「第 N 步」的不再补一遍
/// （工具 / 复核类的单条行头就是「第 5 步：跳过」，再补成「第 5 步：跳过（第 5 步）」是重复）。
fn step_suffix_for(step: Option<i64>, title_so_far: &str) -> String {
    match step {
        Some(no) if title_so_far.contains(&format!("第 {no} 步")) => String::new(),
        Some(no) => format!("（第 {no} 步）"),
        None => String::new(),
    }
}

/// 卡片的折叠行：按方向与类型、单条或多条分别合成（口径见模块注释）；尾部追加「· 分类」
/// 与调度结果词（批次02 反馈的描述内容口径，代定 E(需求2)-12 / E(需求2)-13）。
fn card_title(
    direction: InteractionDirection,
    kind: InteractionKind,
    entries: &[&Interaction],
) -> String {
    let count = entries.len();
    let counterpart = entries
        .iter()
        .map(|e| e.counterpart.as_deref().unwrap_or("执行者"))
        .find(|c| !c.is_empty())
        .unwrap_or("执行者");
    let step = uniform_step(entries);
    let step_suffix = step.map(|no| format!("（第 {no} 步）")).unwrap_or_default();
    let mut title = match (direction, kind) {
        // 消息：主智能体发出去的 / 收到的，按条数写（按往来卡片的归法）。
        (InteractionDirection::ToExecutor, InteractionKind::Message) => {
            let n = if count == 1 {
                "一条".to_string()
            } else {
                format!(" {count} 条")
            };
            format!("给 {counterpart} 发送了{n}消息{step_suffix}")
        }
        (InteractionDirection::FromExecutor, InteractionKind::Message) => {
            let n = if count == 1 {
                "一条".to_string()
            } else {
                format!(" {count} 条")
            };
            format!("收到 {counterpart} 的{n}消息{step_suffix}")
        }
        // 工具：调度动作单条照它自己的行（「第 N 步：跳过」），多条按计数写。
        (InteractionDirection::ToExecutor, InteractionKind::Tool) => {
            if count == 1 {
                format!(
                    "{}{}",
                    entries[0].summary,
                    step_suffix_for(step, &entries[0].summary)
                )
            } else if step.is_some() {
                format!("对第 {} 步做了 {count} 个调度动作", step.unwrap())
            } else {
                format!("做了 {count} 个调度动作")
            }
        }
        (InteractionDirection::FromExecutor, InteractionKind::Tool) => {
            if count == 1 {
                format!(
                    "{}{}",
                    entries[0].summary,
                    step_suffix_for(step, &entries[0].summary)
                )
            } else if step.is_some() {
                format!("第 {} 步收到 {count} 个工具请求", step.unwrap())
            } else {
                format!("收到 {count} 个工具请求")
            }
        }
        (InteractionDirection::ToExecutor, InteractionKind::Other) => {
            if count == 1 {
                format!(
                    "{}{}",
                    entries[0].summary,
                    step_suffix_for(step, &entries[0].summary)
                )
            } else if step.is_some() {
                format!("第 {} 步的 {count} 个处置决定", step.unwrap())
            } else {
                format!("{count} 个处置决定")
            }
        }
        (InteractionDirection::FromExecutor, InteractionKind::Other) => {
            if count == 1 {
                format!(
                    "{}{}",
                    entries[0].summary,
                    step_suffix_for(step, &entries[0].summary)
                )
            } else if step.is_some() {
                format!("第 {} 步收到 {count} 次受阻报告", step.unwrap())
            } else {
                format!("收到 {count} 次受阻报告")
            }
        }
        // 没有方向的：复核结论（确认26）、调整方案 / 安排下一批。
        (InteractionDirection::None, InteractionKind::Other) => {
            if count == 1 {
                entries[0].summary.clone()
            } else {
                format!("复核了 {count} 步")
            }
        }
        (InteractionDirection::None, InteractionKind::Tool) => {
            if count == 1 {
                entries[0].summary.clone()
            } else {
                format!("{count} 件调度安排")
            }
        }
        (InteractionDirection::None, InteractionKind::Message) => {
            if count == 1 {
                entries[0].summary.clone()
            } else {
                format!("{count} 条记录")
            }
        }
    };
    // 「· 分类」：全组子类一致才标（混组的计数行已说明这组是什么）；标题里已含该词的
    // 不重复标（「第 2 步受阻」不再变「…受阻 · 受阻」）；未知子类不标。
    let uniform = entries
        .iter()
        .all(|entry| entry.detail == entries[0].detail);
    let label = if uniform {
        detail_label(&entries[0].detail)
    } else {
        ""
    };
    if !label.is_empty() && !title.contains(label) {
        title.push_str(" · ");
        title.push_str(label);
    }
    // 调度结果词（只有调度动作族带结果）：已受理 / 成功 / 失败：原因 / 混合按计数。
    let result = result_word(entries);
    if !result.is_empty() {
        title.push_str(" · ");
        title.push_str(&result);
    }
    title
}

/// 把一组相邻同向同类的记录合成一条卡片消息（只有一条 ```jishu-interaction 代码块的助手消息；
/// `timestamp` 取组里第一条的时刻，插回消息流时按它排）。
fn card_message(entries: &[&Interaction]) -> Message {
    let direction = entries[0].direction;
    let kind = entries[0].kind;
    let doc = CardDoc {
        v: 1,
        direction: direction.as_str(),
        kind: kind.as_str(),
        title: card_title(direction, kind, entries),
        entries: entries
            .iter()
            .map(|entry| CardEntry {
                id: entry.id,
                at: entry.at,
                detail: &entry.detail,
                summary: &entry.summary,
                content: &entry.content,
                step_no: entry.step_no,
                result_state: entry.result.as_ref().map(|r| match r.state {
                    InteractionResultState::Pending => "pending",
                    InteractionResultState::Ok => "ok",
                    InteractionResultState::Failed => "failed",
                }),
                result_note: entry
                    .result
                    .as_ref()
                    .filter(|r| !r.note.is_empty())
                    .map(|r| r.note.as_str()),
            })
            .collect(),
    };
    let json = serde_json::to_string(&doc).unwrap_or_default();
    Message {
        role: "assistant".to_string(),
        content: vec![ContentBlock::Text {
            text: format!("```{INTERACTION_CARD_LANGUAGE}\n{json}\n```"),
            tool_ids: Vec::new(),
        }],
        timestamp: Some(group_at(entries)),
        unsent: None,
        provider: None,
        model: None,
        origin: None,
    }
}

/// 一张卡片的 JSON 值（看板动态 / 步骤卡用；与会话里的卡片同一份数据、同一种形状，
/// 前端同一个卡片组件画）。合组规则同 [`interaction_card_messages`]。
pub(crate) fn card_docs(interactions: &[Interaction]) -> Vec<serde_json::Value> {
    let mut out = Vec::new();
    let mut run: Vec<&Interaction> = Vec::new();
    let flush = |run: &mut Vec<&Interaction>, out: &mut Vec<serde_json::Value>| {
        if run.is_empty() {
            return;
        }
        let direction = run[0].direction;
        let kind = run[0].kind;
        let doc = CardDoc {
            v: 1,
            direction: direction.as_str(),
            kind: kind.as_str(),
            title: card_title(direction, kind, run),
            entries: run
                .iter()
                .map(|entry| CardEntry {
                    id: entry.id,
                    at: entry.at,
                    detail: &entry.detail,
                    summary: &entry.summary,
                    content: &entry.content,
                    step_no: entry.step_no,
                    result_state: entry.result.as_ref().map(|r| match r.state {
                        InteractionResultState::Pending => "pending",
                        InteractionResultState::Ok => "ok",
                        InteractionResultState::Failed => "failed",
                    }),
                    result_note: entry
                        .result
                        .as_ref()
                        .filter(|r| !r.note.is_empty())
                        .map(|r| r.note.as_str()),
                })
                .collect(),
        };
        out.push(serde_json::to_value(&doc).unwrap_or(serde_json::Value::Null));
        run.clear();
    };
    for record in interactions {
        let same = run
            .first()
            .is_some_and(|head| head.direction == record.direction && head.kind == record.kind);
        if same {
            run.push(record);
        } else {
            flush(&mut run, &mut out);
            run.push(record);
        }
    }
    flush(&mut run, &mut out);
    out
}

/// 往来记录 → 卡片消息：按落库先后走一遍，方向和类型都一样的**相邻**记录合成一组。
pub(crate) fn interaction_card_messages(interactions: &[Interaction]) -> Vec<Message> {
    let mut out = Vec::new();
    let mut run: Vec<&Interaction> = Vec::new();
    for record in interactions {
        let same = run
            .first()
            .is_some_and(|head| head.direction == record.direction && head.kind == record.kind);
        if same {
            run.push(record);
        } else {
            if !run.is_empty() {
                out.push(card_message(&run));
            }
            run = vec![record];
        }
    }
    if !run.is_empty() {
        out.push(card_message(&run));
    }
    out
}

/// 把卡片消息按时间插回会话消息流：每张卡插在「时刻比它晚的第一条消息」之前（都没有更晚的
/// 就排到最后）；没有时刻的消息贴着它前面那一轮——卡片的时刻到了它们后面时，插在它们前面
/// （不让卡片插进「用户问 → 助手答」的中间偏后）。卡片自己带时刻（组里第一条的落库时刻）。
pub(crate) fn merge_interaction_cards(
    messages: Vec<Message>,
    mut cards: Vec<Message>,
) -> Vec<Message> {
    if cards.is_empty() {
        return messages;
    }
    cards.sort_by_key(|card| card.timestamp.unwrap_or_default());
    let mut out = messages;
    for card in cards {
        let at = card.timestamp.unwrap_or_default();
        let mut insert_at = out.len();
        let mut last_seen: Option<i64> = None;
        for (index, message) in out.iter().enumerate() {
            match message.timestamp {
                Some(t) if t > at => {
                    insert_at = index;
                    break;
                }
                Some(t) => last_seen = Some(t),
                None => {
                    if last_seen.is_some_and(|seen| seen <= at) {
                        insert_at = index;
                        break;
                    }
                }
            }
        }
        out.insert(insert_at, card);
    }
    out
}
