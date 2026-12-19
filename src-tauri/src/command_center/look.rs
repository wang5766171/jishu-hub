//! 「看一步」（v0.10.2 需求15 批次02，02 的 14.2，E40）：主会话主动要看的现场。
//!
//! `jishu_action {type: "look"}`：给一步的步骤号（或不给，看整个任务），回给它的就是内容本身
//! （回执即内容）。数据都来自档案库（时间线、步骤行、挂着的请求）；读执行者的会话走界面上
//! 打开步骤会话的同一条读法（`registry.require_agent(agent_id)?.get_session_messages(session_id,
//! encoded)`，`artifacts.rs` 的 `collect_step_calls` 是现成范例；读取器由接入层经
//! [`CommandCenterService::set_session_reader`] 交给引擎）——只取最后几条，不读工具的完整输出。

use super::engine::{executor_agent, resumable_session};
use super::model::*;
use super::service::CommandCenterService;
use crate::session::{ContentBlock, Message};

/// 「看一步」给主会话看的时间线条数上限。
pub(crate) const LOOK_EVENT_LINES: usize = 10;
/// 执行者最近说的话给几段。
const LOOK_WORDS: usize = 5;
/// 每段话最多多少字（02 的 14.2）。
const LOOK_WORD_CHARS: usize = 300;
/// 最近的工具调用给几个。
const LOOK_TOOLS: usize = 5;
/// 工具调用的一句话摘要最多多少字。
const LOOK_TOOL_CHARS: usize = 80;
/// 「这一轮」从哪算（B2-R1 / B2-R2）：步骤最近一次开跑 / 被推进（人点的、处置里让接着做、
/// 人在停下的会话里发了话）的时刻。更早的收尾报告只作「上一轮的结果」一行；开始时间和被重派
/// 次数也从这一轮算，不再把两天来的累计混在一起。
const ROUND_START_KINDS: &[&str] = &[
    "step_started",
    "step_requeued",
    "step_advanced",
    "step_auto_continue",
    "step_resumed",
];

impl CommandCenterService {
    /// 看一步（`step` 是步骤序号 / id；不给看整个任务）。回执就是这段内容。
    pub(crate) async fn look_step(
        &self,
        task_id: &str,
        step: Option<&str>,
    ) -> Result<String, String> {
        let wanted = task_id.to_string();
        let Some((task, steps)) = self
            .db(move |s| s.get_task_with_steps(&wanted))
            .await
            .ok()
            .flatten()
        else {
            return Err("任务不在了".to_string());
        };
        let now = self.now();
        if let Some(wanted) = step {
            if super::lead_actions::find_step(&steps, wanted).is_none() {
                return Err(format!(
                    "这个任务里没有第 {wanted} 步。它现在有：{}。",
                    steps
                        .iter()
                        .map(|s| format!("第 {} 步「{}」", s.position, s.title))
                        .collect::<Vec<_>>()
                        .join("、")
                ));
            }
        }
        let target = step.and_then(|wanted| super::lead_actions::find_step(&steps, wanted));
        let step_id = target.as_ref().map(|s| s.id.clone());
        // 「这一轮」的起点（B2-R1 / B2-R2）：最近一次开跑 / 推进；没有这类事件就退回首跑时刻。
        let round_start = match target {
            Some(target) => {
                let (task_id, step_id) = (task.id.clone(), target.id.clone());
                self.db(move |s| s.latest_step_event_at(&task_id, &step_id, ROUND_START_KINDS))
                    .await
                    .unwrap_or(None)
                    .or(target.started_at)
            }
            None => None,
        };
        let events = self
            .db({
                let task_id = task.id.clone();
                let step_id = step_id.clone();
                move |s| Ok(s.recent_event_texts(&task_id, step_id.as_deref(), LOOK_EVENT_LINES)?)
            })
            .await
            .unwrap_or_default();
        let mut out = String::new();
        match target {
            Some(target) => {
                // 被重派过几次只数这一轮里的（B2-R2）：自动重试那一笔。两天来的累计不再混进来。
                let requeues = match round_start {
                    Some(at) => {
                        let (task_id, step_id) = (task.id.clone(), target.id.clone());
                        self.db(move |s| {
                            s.count_step_events_since(&task_id, &step_id, "step_retry", at)
                        })
                        .await
                        .unwrap_or(0) as u64
                    }
                    None => 0,
                };
                out.push_str(&format!(
                    "【这一步】第 {} 步「{}」— {}\n",
                    target.position,
                    target.title,
                    target.status.label()
                ));
                if target.attention != Attention::None {
                    out.push_str(&format!("（{}）\n", target.attention.label()));
                }
                out.push_str(&format!(
                    "这一轮开始于{}；最后一次有进展{}；这一轮被重派过 {} 次。\n",
                    ago(round_start, now),
                    ago(target.last_progress_at, now),
                    requeues
                ));
                out.push_str("【这一步最近的动态】\n");
                out.push_str(&bullet_lines_for_step(&events, &target));
                // 挂着的提问或审批（还在等人的请求）。
                let hanging = self
                    .db({
                        let task_id = task.id.clone();
                        let step_id = target.id.clone();
                        move |s| {
                            Ok(s.list_open_requests(Some(&task_id))?
                                .into_iter()
                                .filter(|request| {
                                    request.step_id.as_deref() == Some(step_id.as_str())
                                })
                                .collect::<Vec<RequestRecord>>())
                        }
                    })
                    .await
                    .unwrap_or_default();
                out.push_str("【挂着的提问或审批】\n");
                if hanging.is_empty() {
                    out.push_str("（没有）\n");
                } else {
                    for request in hanging {
                        out.push_str(&format!("- {}\n", request_line(&request)));
                    }
                }
                // 执行者最近说的话、最近的工具调用（读不到就说原因，不报错）。话分轮次
                // （B2-R1）：只留这一轮的，每句带时刻；更早的收尾报告单独一行，不混进来。
                match self.read_step_session(&task, target).await {
                    Ok(messages) => {
                        if let Some((at, text)) = previous_result(&messages, round_start) {
                            out.push_str(&format!(
                                "【上一轮的结果】（{}）{}\n",
                                day_hm(at),
                                truncate_chars(&text, LOOK_WORD_CHARS)
                            ));
                        }
                        out.push_str("【执行者最近说的】\n");
                        let words =
                            recent_words(&messages, round_start, LOOK_WORDS, LOOK_WORD_CHARS);
                        out.push_str(&if words.is_empty() {
                            "（这一轮还没说过话）\n".to_string()
                        } else {
                            words
                        });
                        out.push_str("【最近的工具调用】\n");
                        let tools = recent_tools(&messages, LOOK_TOOLS, LOOK_TOOL_CHARS);
                        out.push_str(&if tools.is_empty() {
                            "（还没调过工具）\n".to_string()
                        } else {
                            tools
                        });
                    }
                    Err(reason) => {
                        out.push_str(&format!("【执行者现场】（{reason}）\n"));
                    }
                }
            }
            None => {
                out.push_str("【任务概览】\n");
                let unfinished: Vec<&Step> = steps
                    .iter()
                    .filter(|s| {
                        !matches!(
                            s.status,
                            StepStatus::Completed | StepStatus::Skipped | StepStatus::Cancelled
                        )
                    })
                    .collect();
                if unfinished.is_empty() {
                    out.push_str("（没有还在做的步骤）\n");
                }
                for step in unfinished {
                    out.push_str(&format!(
                        "{}. 「{}」— {}{}\n",
                        step.position,
                        step.title,
                        step.status.label(),
                        if step.attention != Attention::None {
                            format!("（{}）", step.attention.label())
                        } else {
                            String::new()
                        }
                    ));
                }
                out.push_str("【最近的动态】\n");
                out.push_str(&bullet_lines(&events));
            }
        }
        Ok(out)
    }

    /// 读一步的执行者会话（和界面上打开步骤会话同一条读法）。没有会话号、没有读取器、
    /// 读失败都说一句人话原因；读文件是阻塞 IO，放到阻塞线程池里做。
    async fn read_step_session(&self, task: &Task, step: &Step) -> Result<Vec<Message>, String> {
        let Some(reader) = self.session_reader() else {
            return Err("读不到执行者的会话（这一版的应用没有配上会话读取）".to_string());
        };
        let Some(session_id) = resumable_session(step).map(str::to_string) else {
            return Err("这一步还没有会话".to_string());
        };
        let agent_id = executor_agent(step, task);
        let encoded = crate::project::encode_project_path(&step.project_path);
        tokio::task::spawn_blocking(move || reader(&agent_id, &encoded, &session_id))
            .await
            .map_err(|e| format!("读执行者的会话出了问题：{e}"))?
    }
}

/// 一个挂着的请求怎么写成一行（提问给问题，工具审批给命令 / 摘要）。
fn request_line(request: &RequestRecord) -> String {
    let payload = request.payload.as_object();
    let detail = payload
        .and_then(|fields| {
            fields
                .get("prompt")
                .or_else(|| fields.get("command"))
                .or_else(|| fields.get("summary"))
                .or_else(|| fields.get("tool"))
        })
        .and_then(|value| value.as_str())
        .unwrap_or("");
    let kind = if request.kind == REQUEST_KIND_INTERACTION {
        "提问"
    } else {
        "工具审批"
    };
    if detail.trim().is_empty() {
        format!("{kind}：还在等人处理")
    } else {
        format!("{kind}：{}", truncate_chars(detail.trim(), 120))
    }
}

/// 执行者这一轮说的话（`round_start` 是这一轮的起点，B2-R1）：只留起点以后的，每段截
/// `chars` 个字、句前带时刻（HH:MM），旧的在前。没有时刻的消息算这一轮的，显示时不带时刻。
/// 一句都没说过 → 空串（调用方写「这一轮还没说过话」）。
fn recent_words(
    messages: &[Message],
    round_start: Option<i64>,
    cap: usize,
    chars: usize,
) -> String {
    let mut words: Vec<(Option<i64>, String)> = Vec::new();
    for message in messages.iter().filter(|m| m.role == "assistant") {
        for block in &message.content {
            let ContentBlock::Text { text, .. } = block else {
                continue;
            };
            let text = text.trim();
            if text.is_empty() {
                continue;
            }
            let in_round = message
                .timestamp
                .map_or(true, |at| round_start.is_none_or(|start| at >= start));
            if in_round {
                words.push((message.timestamp, text.to_string()));
            }
        }
    }
    let from = words.len().saturating_sub(cap);
    words.drain(..from);
    words
        .iter()
        .map(|(at, text)| match at {
            Some(at) => format!("- {} {}\n", hm(*at), truncate_chars(text, chars)),
            None => format!("- {}\n", truncate_chars(text, chars)),
        })
        .collect()
}

/// 上一轮（这一轮起点之前）执行者最后一句收尾报告，带它的时刻（B2-R1：只作「上一轮的结果」
/// 一行，不和这一轮的话混在一起）。没有 → `None`。
fn previous_result(messages: &[Message], round_start: Option<i64>) -> Option<(i64, String)> {
    let start = round_start?;
    for message in messages.iter().rev().filter(|m| m.role == "assistant") {
        let Some(at) = message.timestamp else {
            continue;
        };
        if at >= start {
            continue;
        }
        let text = message.content.iter().rev().find_map(|block| match block {
            ContentBlock::Text { text, .. } => {
                let text = text.trim();
                (!text.is_empty()).then(|| text.to_string())
            }
            _ => None,
        });
        if let Some(text) = text {
            return Some((at, text));
        }
    }
    None
}

/// 本机时区的 HH:MM（这一轮每句话前面的时刻）。
fn hm(at: i64) -> String {
    chrono::DateTime::from_timestamp_millis(at)
        .map(|t| t.with_timezone(&chrono::Local).format("%H:%M").to_string())
        .unwrap_or_default()
}

/// 本机时区的日期加时刻（MM-DD HH:MM，「上一轮的结果」一行用的）。
fn day_hm(at: i64) -> String {
    chrono::DateTime::from_timestamp_millis(at)
        .map(|t| {
            t.with_timezone(&chrono::Local)
                .format("%m-%d %H:%M")
                .to_string()
        })
        .unwrap_or_default()
}

/// 最近 `cap` 个工具调用的名字和一句话摘要（入参里第一个字符串项，截 `chars` 个字）。
fn recent_tools(messages: &[Message], cap: usize, chars: usize) -> String {
    let mut tools: Vec<(String, String)> = messages
        .iter()
        .flat_map(|message| message.content.iter())
        .filter_map(|block| match block {
            ContentBlock::ToolUse { name, input, .. } => {
                let summary = input
                    .as_object()
                    .and_then(|fields| {
                        fields.values().find_map(|value| {
                            value.as_str().map(str::trim).filter(|s| !s.is_empty())
                        })
                    })
                    .unwrap_or("");
                Some((name.clone(), truncate_chars(summary, chars)))
            }
            _ => None,
        })
        .collect();
    let from = tools.len().saturating_sub(cap);
    tools.drain(..from);
    tools
        .iter()
        .map(|(name, summary)| {
            if summary.is_empty() {
                format!("- {name}\n")
            } else {
                format!("- {name}：{summary}\n")
            }
        })
        .collect()
}

/// 时间线条目改成「- 」开头的行（空的给一句「（还没有）」）。
fn bullet_lines(texts: &[String]) -> String {
    if texts.is_empty() {
        return "（还没有）\n".to_string();
    }
    texts
        .iter()
        .map(|text| format!("- {}\n", truncate_chars(text.trim(), 200)))
        .collect()
}

/// 「看一步」的时间线行：先把旧事件文字里重排前的编号去掉（B2-R2——「步骤 40」这类旧号，
/// 主会话拿着它在现在的方案里找不着步骤；现在排第几以【这一步】那一行为准）。
fn bullet_lines_for_step(texts: &[String], step: &Step) -> String {
    if texts.is_empty() {
        return "（还没有）\n".to_string();
    }
    texts
        .iter()
        .map(|text| {
            let stripped = strip_stale_positions(text.trim(), &step.title, step.position);
            format!("- {}\n", truncate_chars(&stripped, 200))
        })
        .collect()
}

/// 把文字里「步骤 N「这一步的标题」」中编号不是现在这个的「步骤 N」去掉，只留标题；编号对得上
/// 的和别处的字样照旧。
fn strip_stale_positions(text: &str, title: &str, current: u32) -> String {
    let label_tail = format!("「{title}」");
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    loop {
        let Some(at) = rest.find("步骤 ") else {
            out.push_str(rest);
            return out;
        };
        let (head, tail) = rest.split_at(at);
        out.push_str(head);
        let after = &tail["步骤 ".len()..];
        let digits: String = after.chars().take_while(char::is_ascii_digit).collect();
        let following = &after[digits.len()..];
        if !digits.is_empty()
            && following.starts_with(&label_tail)
            && digits.parse::<u32>() != Ok(current)
        {
            out.push_str(&label_tail);
            rest = &following[label_tail.len()..];
        } else {
            out.push_str("步骤 ");
            rest = after;
        }
    }
}

/// 「多久之前」的一句话（还没有就「还没开始」）。
fn ago(at: Option<i64>, now: i64) -> String {
    match at {
        None => "还没开始".to_string(),
        Some(at) => {
            let secs = now.saturating_sub(at).max(0) / 1000;
            format!("{} 前", duration_text(secs))
        }
    }
}

fn duration_text(secs: i64) -> String {
    if secs < 60 {
        format!("{secs} 秒")
    } else if secs < 3600 {
        format!("{} 分钟", secs / 60)
    } else {
        format!("{} 小时", secs / 3600)
    }
}
