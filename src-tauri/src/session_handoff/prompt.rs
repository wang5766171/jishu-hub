//! v0.10.1 需求6：切换智能体时发给新智能体的那段内部提示词（H7、E31）。
//!
//! hub 从会话记录里提取（不靠模型写），措辞在话术目录（`resources/prompts/agent-handoff.md`、
//! `agent-handoff-return.md`，登记见 `agent::internal_prompts`），这里只管：
//!
//! - 从到那一刻为止的消息里取材：用户说过的话（逐字）、上一个智能体的回答摘要、过程要点
//!   （各家跑过的命令、改过或新建的文件——按 hub 的工具分类器认，提不出来就省略，K10）、
//!   用户发过的图片和文件；另外列出接手之前每一段的原会话文件在哪（D16 乙：hub 不另抄全文，
//!   把各家自己的会话文件的路径告诉接手的智能体，它想看细节自己去读）；
//! - 裁剪（E31）：用户的话合计不超过 4000 字，超了最早的消息只留开头并注明；回答摘要每条最多
//!   300 字；过程要点最多 30 条——不够时从过程要点开始省，细节反正在原会话文件里；
//! - 降级（B01-CU-8）：原会话读不到 / 为空时照样生成，写明读不到；切换照常完成。
//!
//! 生成的整段由发送入口包进 `<JISHU-AGENT-HANDOFF>` 标记对，附在新一段第一条发出的消息后面。

use crate::agent::internal_prompts::{PROMPT_AGENT_HANDOFF, PROMPT_AGENT_HANDOFF_RETURN};
use crate::agent::tool_view::{classify_tool_view_for, ToolViewKind};
use crate::agent::SessionRecordLocation;
use crate::session::{ContentBlock, Message};

/// 用户的话合计上限（字符，E31）。
pub const USER_MESSAGES_BUDGET: usize = 4000;
/// 回答摘要每条的上限（字符，E31）。
pub const ANSWER_SUMMARY_CHARS: usize = 300;
/// 过程要点最多几条（E31）。
pub const PROCESS_NOTES_MAX: usize = 30;
/// 整段的上限（字符）：超了从过程要点开始省。
pub const TOTAL_BUDGET: usize = 8000;
/// 回答摘要最多带几条（取最近的）。
const ANSWER_SUMMARIES_MAX: usize = 12;
/// 回答摘要被压到只剩最近几条时的条数。
const ANSWER_SUMMARIES_MIN: usize = 6;
/// 开头至少还放得下这么多字，才值得只留开头。
const HEAD_MIN_CHARS: usize = 40;
/// 命令在过程要点里最多留多少字。
const COMMAND_CHARS: usize = 120;

/// 接手之前这段对话的一段的原始记录在哪（D16 乙）：哪家智能体的、在磁盘的什么地方、怎么读。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceRecord {
    pub agent: String,
    /// 给接手的智能体看的那一句「在什么地方、怎么读」。
    pub location: String,
}

/// 一段原始记录「在什么地方、怎么读」：一个会话一个文件的写路径；所有会话在一个库里的，写库的路径、
/// 这条会话的会话号和适配器给的读法。
pub fn describe_location(location: &SessionRecordLocation, session_key: &str) -> String {
    let shown = |path: &std::path::Path| path.to_string_lossy().into_owned();
    match location {
        SessionRecordLocation::File(path) => format!("{}（JSONL，每行一条记录）", shown(path)),
        SessionRecordLocation::Database { path, how_to_read } => {
            format!(
                "{}（SQLite 数据库，这条会话的会话号 {session_key}；{how_to_read}）",
                shown(path)
            )
        }
    }
}

/// 生成内部提示词要的材料。文本都取自到那一刻为止的消息（已经剥过注入块）。
#[derive(Debug, Clone, Default)]
pub struct HandoffInput {
    /// 切回之前用过的智能体（E41）：说的是「它不在的这段时间里」的事。
    pub returning: bool,
    /// 从哪家智能体切过来（接手的话是上一家；切回的话是中间接手的那家）。
    pub from_agent: String,
    /// 任务里换人重做时才有：任务目标、这一步的指令、用户不满意的地方、上一位执行者留下的产出摘要。
    pub task_goal: Option<String>,
    pub step_instruction: Option<String>,
    pub dissatisfaction: Option<String>,
    pub output_summary: Option<String>,
    /// 用户说过的话，按先后。
    pub user_messages: Vec<String>,
    /// 上一个（或中间接手的）智能体的回答，按先后（原文，还没截）。
    pub answers: Vec<String>,
    /// 过程要点，按先后。
    pub process_notes: Vec<String>,
    /// 用户发过的图片、文件的路径，按先后去重。
    pub attachments: Vec<String>,
    /// 接手之前各段的原始记录在哪（按先后）。空 = 没有可指的文件，那一段不写。
    pub source_records: Vec<SourceRecord>,
    /// 前面的会话没读出来时的原因；读到了为空。
    pub unreadable: Option<String>,
}

/// 用户说过的话（看得见文字的用户消息），按先后。
pub fn user_texts(messages: &[Message]) -> Vec<String> {
    messages
        .iter()
        .filter(|message| super::model::is_user_message(message))
        .map(|message| super::model::user_text(message).trim().to_string())
        .collect()
}

/// 助手每条回答的正文（文本块拼起来、去掉首尾空白；没有文字的不算），按先后。
pub fn answer_texts(messages: &[Message]) -> Vec<String> {
    messages
        .iter()
        .filter(|message| message.role == "assistant")
        .map(|message| {
            message
                .content
                .iter()
                .filter_map(|block| match block {
                    ContentBlock::Text { text, .. } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n\n")
                .trim()
                .to_string()
        })
        .filter(|text| !text.is_empty())
        .collect()
}

/// 过程要点：这家智能体跑过的命令、改过 / 新建 / 删过的文件——按 hub 的工具分类器认
/// （和会话页的工具卡同一个分类，不另写一套）。去重保序，最多留最近的过程条。
pub fn process_notes(agent_id: &str, messages: &[Message], max: usize) -> Vec<String> {
    let mut notes: Vec<String> = Vec::new();
    for block in messages.iter().flat_map(|message| &message.content) {
        let ContentBlock::ToolUse { name, input, .. } = block else {
            continue;
        };
        let view = classify_tool_view_for(agent_id, name, input);
        match view.kind {
            ToolViewKind::ShellExec => {
                if let Some(command) = command_of(input) {
                    push_unique(
                        &mut notes,
                        format!("命令：{}", truncate_chars(&command, COMMAND_CHARS)),
                    );
                }
            }
            ToolViewKind::FileWrite | ToolViewKind::FileEdit | ToolViewKind::FileDelete => {
                let verb = match view.kind {
                    ToolViewKind::FileWrite => "新建或改写",
                    ToolViewKind::FileDelete => "删除",
                    _ => "修改",
                };
                for location in &view.locations {
                    let path = location.path.trim();
                    if !path.is_empty() {
                        push_unique(&mut notes, format!("文件：{path}（{verb}）"));
                    }
                }
            }
            _ => {}
        }
    }
    if notes.len() > max {
        notes.drain(..notes.len() - max);
    }
    notes
}

fn push_unique(notes: &mut Vec<String>, note: String) {
    if !notes.iter().any(|known| known == &note) {
        notes.push(note);
    }
}

/// 命令类工具的命令文本（各家入参的键不同，取第一个像命令的项：字符串，或一组命令）。
fn command_of(input: &serde_json::Value) -> Option<String> {
    let object = input.as_object()?;
    ["command", "cmd", "script", "commands"]
        .iter()
        .find_map(|key| {
            let text = match object.get(*key)? {
                serde_json::Value::String(text) => text.trim().to_string(),
                serde_json::Value::Array(items) => items
                    .iter()
                    .filter_map(serde_json::Value::as_str)
                    .collect::<Vec<_>>()
                    .join(" && "),
                _ => return None,
            };
            (!text.is_empty()).then_some(text)
        })
}

/// 用户在对话里发过的图片、文件：附件行「图片N（批次 …）: <路径>」「<名字>（批次 …）: <路径>」
/// 里的路径，按先后去重。
pub fn attachments(messages: &[Message]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for message in messages
        .iter()
        .filter(|message| super::model::is_user_message(message))
    {
        for line in super::model::user_text(message).lines() {
            let Some((head, tail)) = line.split_once(':').or_else(|| line.split_once('：')) else {
                continue;
            };
            let is_attachment_line = (head.contains("（批次")
                || head.trim_start().starts_with("图片"))
                && head.chars().count() <= 80;
            if !is_attachment_line {
                continue;
            }
            let path = tail.trim();
            if !path.is_empty() && !out.iter().any(|known| known == path) {
                out.push(path.to_string());
            }
        }
    }
    out
}

/// 按字符截断（不会切坏多字节字符），超长时以省略号结尾。
pub fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// 用户的话裁剪后的样子（E31）：按先后的条目；更早的被省掉几条；有没有哪条只留了开头。
#[derive(Debug, Default, PartialEq, Eq)]
pub struct FittedUsers {
    pub lines: Vec<String>,
    pub omitted: usize,
    pub head_only: bool,
}

/// 用户的话合计不超过 `budget` 个字：最近的几条逐字放，放不下的那一条只留开头并注明，更早的从略。
pub fn fit_user_messages(texts: &[String], budget: usize) -> FittedUsers {
    let mut kept: Vec<String> = Vec::new();
    let mut total = 0usize;
    let mut omitted = 0usize;
    let mut head_only = false;
    let note = "…（这条太长，只留开头；全文在原会话文件里）";
    for (order, text) in texts.iter().enumerate().rev() {
        let chars = text.chars().count();
        let remaining = budget.saturating_sub(total);
        if chars <= remaining {
            total += chars;
            kept.push(format!("{}. {text}", order + 1));
            continue;
        }
        // 预算到这一条用完了：开头还放得下就只留开头，否则整条从略；更早的一律从略。
        let head_room = remaining.saturating_sub(note.chars().count() + 16);
        if head_room >= HEAD_MIN_CHARS {
            let head: String = text.chars().take(head_room).collect();
            kept.push(format!("{}. {head}{note}", order + 1));
            head_only = true;
        } else {
            omitted += 1;
        }
        omitted += order;
        break;
    }
    kept.reverse();
    FittedUsers {
        lines: kept,
        omitted,
        head_only,
    }
}

/// 生成那段内部提示词的正文（不含标记对）。
pub fn render(input: &HandoffInput) -> String {
    // 回答摘要：每条最多 300 字、压成一行。
    let summaries: Vec<String> = input
        .answers
        .iter()
        .map(|answer| truncate_chars(answer.trim(), ANSWER_SUMMARY_CHARS).replace('\n', " "))
        .collect();
    // 过程要点：最多留最近的过程条。
    let mut notes = input.process_notes.clone();
    if notes.len() > PROCESS_NOTES_MAX {
        notes.drain(..notes.len() - PROCESS_NOTES_MAX);
    }
    let mut summary_max = ANSWER_SUMMARIES_MAX;
    let mut fitted = fit_user_messages(&input.user_messages, USER_MESSAGES_BUDGET);
    let length_of = |fitted: &FittedUsers, max: usize, notes: &[String]| -> usize {
        let users = fitted
            .lines
            .iter()
            .map(|line| line.chars().count() + 4)
            .sum::<usize>()
            + 60;
        let answers = summaries
            .iter()
            .rev()
            .take(max)
            .map(|line| line.chars().count() + 4)
            .sum::<usize>()
            + 60;
        let process = notes
            .iter()
            .map(|line| line.chars().count() + 2)
            .sum::<usize>()
            + 60;
        users + answers + process
    };
    // 不够时从过程要点开始省（E31）：整段超过上限 → 过程要点整段从略 → 回答摘要只留最近几条。
    let notes_dropped = length_of(&fitted, summary_max, &notes) > TOTAL_BUDGET;
    if notes_dropped {
        notes.clear();
    }
    if length_of(&fitted, summary_max, &notes) > TOTAL_BUDGET {
        summary_max = ANSWER_SUMMARIES_MIN;
    }
    // 到这里最多是「用户的话 4000 出头 + 最近几条摘要」，落在上限之内；万一是很极端的条目数，
    // 再把用户的话的预算往下压一档。
    if length_of(&fitted, summary_max, &notes) > TOTAL_BUDGET {
        fitted = fit_user_messages(&input.user_messages, USER_MESSAGES_BUDGET / 2);
    }

    let mut user_section = fitted.lines.join("\n\n");
    if fitted.omitted > 0 {
        user_section.push_str(&format!(
            "\n\n（更早的 {} 条从略，全文在原会话文件里）",
            fitted.omitted
        ));
    }
    if user_section.trim().is_empty() {
        user_section = "（这一刻之前用户还没说过话）".to_string();
    }
    let omitted_answers = summaries.len().saturating_sub(summary_max);
    let kept: Vec<String> = summaries
        .iter()
        .skip(omitted_answers)
        .map(|line| format!("- {line}"))
        .collect();
    let mut summary_section = if kept.is_empty() {
        "（它没有留下文字回复）".to_string()
    } else {
        kept.join("\n")
    };
    if omitted_answers > 0 {
        summary_section.push_str(&format!("\n（更早的 {omitted_answers} 条从略）"));
    }
    if notes_dropped {
        notes.push("（过程要点从略，见原会话文件）".to_string());
    }

    // 裁剪片段由里往外：dissatisfaction / output 嵌在 task 里。
    let mut template = if input.returning {
        PROMPT_AGENT_HANDOFF_RETURN.body()
    } else {
        PROMPT_AGENT_HANDOFF.body()
    };
    let has = |text: &Option<String>| {
        text.as_deref()
            .is_some_and(|value| !value.trim().is_empty())
    };
    for (name, keep) in [
        ("dissatisfaction", has(&input.dissatisfaction)),
        ("output", has(&input.output_summary)),
        (
            "task",
            has(&input.task_goal) || has(&input.step_instruction),
        ),
        ("records", !input.source_records.is_empty()),
        ("unreadable", input.unreadable.is_some()),
        ("process", !notes.is_empty()),
        ("attachments", !input.attachments.is_empty()),
    ] {
        template = clip_section(&template, name, keep);
    }
    template
        .replace("{{from_agent}}", &input.from_agent)
        .replace(
            "{{task_goal}}",
            input.task_goal.as_deref().unwrap_or_default(),
        )
        .replace(
            "{{step_instruction}}",
            input.step_instruction.as_deref().unwrap_or_default(),
        )
        .replace(
            "{{dissatisfaction}}",
            input.dissatisfaction.as_deref().unwrap_or_default(),
        )
        .replace(
            "{{output_summary}}",
            input.output_summary.as_deref().unwrap_or_default(),
        )
        .replace("{{user_messages}}", user_section.trim())
        .replace("{{answer_summaries}}", summary_section.trim())
        .replace("{{process_notes}}", &notes.join("\n"))
        .replace("{{attachments}}", &input.attachments.join("\n"))
        .replace(
            "{{source_records}}",
            &input
                .source_records
                .iter()
                .map(|record| format!("- {}：{}", record.agent, record.location))
                .collect::<Vec<_>>()
                .join("\n"),
        )
        .replace(
            "{{unreadable}}",
            input.unreadable.as_deref().unwrap_or_default(),
        )
        .trim()
        .to_string()
}

/// 裁剪片段：`{{#name}}…{{/name}}` 的两个标记去掉；起始标记后面紧跟的那个换行归起始标记（一起去掉）；
/// 闭合标记后面紧跟的那个换行——去掉了片段就一起拿走（不留空行），保留片段时它是这一段和下一段之间的间隔，
/// 但片段内容自己已经以换行收尾的，这一个就是多余的。同名片段可以嵌套（按同名标记的深度配对）。
fn clip_section(template: &str, name: &str, keep: bool) -> String {
    let open = format!("{{{{#{name}}}}}");
    let close = format!("{{{{/{name}}}}}");
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(start) = rest.find(&open) {
        let inner_start = start + open.len();
        // 配对的闭合标记：同名片段嵌套时按深度找。
        let mut depth = 1usize;
        let mut cursor = inner_start;
        let close_at = loop {
            let next_open = rest[cursor..].find(&open).map(|at| cursor + at);
            let next_close = rest[cursor..].find(&close).map(|at| cursor + at);
            match (next_open, next_close) {
                // 没有闭合（话术写坏了）：到末尾都算片段内容。
                (_, None) => break rest.len(),
                (Some(at), Some(close_at)) if at < close_at => {
                    depth += 1;
                    cursor = at + open.len();
                }
                (_, Some(close_at)) => {
                    depth -= 1;
                    if depth == 0 {
                        break close_at;
                    }
                    cursor = close_at + close.len();
                }
            }
        };
        out.push_str(&rest[..start]);
        let mut inner_ends_with_newline = false;
        if keep {
            let inner = &rest[inner_start..close_at];
            let inner = inner.strip_prefix('\n').unwrap_or(inner);
            inner_ends_with_newline = inner.ends_with('\n');
            // 片段里还有同名片段：接着裁（按深度配对的那一个已经在上面找过了）。
            out.push_str(&clip_section(inner, name, keep));
        }
        // 闭合标记后面紧跟的那个换行：去掉了片段就一起拿走（不留空行）；保留片段时它是段与段之间的间隔，
        // 但片段内容已经以换行收尾的，这一个就是多余的（见函数说明）。
        let after = rest.get(close_at + close.len()..).unwrap_or_default();
        rest = if keep && !inner_ends_with_newline {
            after
        } else {
            after.strip_prefix('\n').unwrap_or(after)
        };
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::internal_prompts::{HANDOFF_CLOSE, HANDOFF_OPEN};

    fn text(role: &str, text: &str) -> Message {
        Message {
            role: role.to_string(),
            content: vec![ContentBlock::Text {
                text: text.to_string(),
                tool_ids: Vec::new(),
            }],
            timestamp: None,
            unsent: None,
        }
    }

    fn tool(name: &str, input: serde_json::Value) -> Message {
        Message {
            role: "assistant".into(),
            content: vec![ContentBlock::ToolUse {
                id: "t1".into(),
                name: name.into(),
                input,
                view: None,
            }],
            timestamp: None,
            unsent: None,
        }
    }

    /// 取材：用户的话逐字、回答按条、过程要点按工具分类器认（命令与文件）、附件行里的路径。
    #[test]
    fn extracts_material_from_messages() {
        let messages = vec![
            text("user", "  帮我改一下登录页  "),
            tool("read", serde_json::json!({"file_path": "D:/p/a.ts"})),
            tool("bash", serde_json::json!({"command": "npm test"})),
            tool("edit", serde_json::json!({"file_path": "D:/p/login.tsx"})),
            tool("edit", serde_json::json!({"file_path": "D:/p/login.tsx"})),
            tool("write", serde_json::json!({"file_path": "D:/p/new.css"})),
            tool("bash", serde_json::json!({"command": "npm test"})),
            text("assistant", "改好了。"),
            text("assistant", "   "),
            text("user", "图片1（批次 3）: D:/p/sessions/x/shot.png\n截图1（批次 3）: D:/p/sessions/x/shot.png"),
            text("user", "请看这张图：上面有两个按钮"),
        ];
        assert_eq!(user_texts(&messages), ["帮我改一下登录页", "图片1（批次 3）: D:/p/sessions/x/shot.png\n截图1（批次 3）: D:/p/sessions/x/shot.png", "请看这张图：上面有两个按钮"]);
        assert_eq!(answer_texts(&messages), ["改好了。"], "没有文字的回答不算");
        let notes = process_notes("any-agent", &messages, 30);
        assert_eq!(
            notes,
            [
                "命令：npm test",
                "文件：D:/p/login.tsx（修改）",
                "文件：D:/p/new.css（新建或改写）",
            ],
            "读文件不算、重复的去重、保序"
        );
        assert_eq!(
            attachments(&messages),
            ["D:/p/sessions/x/shot.png"],
            "附件行里的路径，重复的只留一个；普通句子里带冒号的不算"
        );
        // 没有任何工具调用：过程要点为空（提不出来就省略，不报错）。
        assert!(process_notes("a", &[text("user", "你好")], 30).is_empty());
        assert_eq!(
            process_notes("a", &messages, 2).len(),
            2,
            "最多留最近的过程条"
        );
    }

    /// E31：用户的话合计不超过上限——最近的逐字放，放不下的那条只留开头并注明，更早的从略。
    #[test]
    fn user_messages_fit_the_budget_newest_first() {
        let texts: Vec<String> = vec!["一".repeat(10), "二".repeat(200), "三".repeat(30)];
        // 都放得下：逐字、按先后。
        let fitted = fit_user_messages(&texts, 240);
        assert_eq!(
            fitted.lines,
            [
                "1. ".to_string() + &"一".repeat(10),
                "2. ".to_string() + &"二".repeat(200),
                "3. ".to_string() + &"三".repeat(30)
            ]
        );
        assert_eq!((fitted.omitted, fitted.head_only), (0, false));
        // 差 1 个字：最早的那条连开头都放不下，从略。
        let fitted = fit_user_messages(&texts, 239);
        assert_eq!(fitted.lines.len(), 2);
        assert_eq!((fitted.omitted, fitted.head_only), (1, false));
        // 最新的逐字，中间那条只留开头并注明，最早的从略。
        let fitted = fit_user_messages(&texts, 120);
        assert_eq!(fitted.lines.len(), 2);
        assert_eq!((fitted.omitted, fitted.head_only), (1, true));
        assert!(fitted.lines[0].starts_with("2. 二"));
        assert!(fitted.lines[0].contains("只留开头"));
        assert!(fitted.lines[1].starts_with("3. 三"));
        // 只放得下最新的一条。
        let fitted = fit_user_messages(&texts, 60);
        assert_eq!(fitted.lines.len(), 1);
        assert_eq!((fitted.omitted, fitted.head_only), (2, false));
        // 一条都放不下。
        let empty = fit_user_messages(&texts, 0);
        assert!(empty.lines.is_empty() && empty.omitted == 3);
        assert!(fit_user_messages(&[], 4000).lines.is_empty());
    }

    fn input() -> HandoffInput {
        HandoffInput {
            returning: false,
            from_agent: "Claude Code".into(),
            task_goal: None,
            step_instruction: None,
            dissatisfaction: None,
            output_summary: None,
            user_messages: vec!["帮我做登录页".into()],
            answers: vec!["我先看了目录结构".into()],
            process_notes: vec!["命令：npm test".into()],
            attachments: vec!["D:/p/shot.png".into()],
            source_records: vec![record_of("Claude Code", "abc")],
            unreadable: None,
        }
    }

    /// 一段「一个会话一个文件」的原始记录（D16 乙）：这家智能体的、会话号 `key` 的那个文件。
    fn record_of(agent: &str, key: &str) -> SourceRecord {
        SourceRecord {
            agent: agent.into(),
            location: describe_location(
                &SessionRecordLocation::File(std::path::PathBuf::from(format!(
                    "D:/p/sessions/--D--app--/2026-12-10T00-00-00-000Z_{key}.jsonl"
                ))),
                key,
            ),
        }
    }

    /// D16 乙：一段原始记录「在什么地方、怎么读」——一个会话一个文件的写路径；所有会话在一个库里的
    /// 写库的路径、这条会话的会话号和适配器给的读法。
    #[test]
    fn describes_where_each_kind_of_record_lives() {
        assert_eq!(
            describe_location(
                &SessionRecordLocation::File(std::path::PathBuf::from(
                    "D:/p/sessions/x/2026-12-10T00-00-00-000Z_abc.jsonl"
                )),
                "abc"
            ),
            "D:/p/sessions/x/2026-12-10T00-00-00-000Z_abc.jsonl（JSONL，每行一条记录）"
        );
        assert_eq!(
            describe_location(
                &SessionRecordLocation::Database {
                    path: std::path::PathBuf::from("D:/home/.local/share/opencode/opencode.db"),
                    how_to_read: "message 表按 session_id 取".into(),
                },
                "ses_123"
            ),
            "D:/home/.local/share/opencode/opencode.db（SQLite 数据库，这条会话的会话号 ses_123；message 表按 session_id 取）"
        );
    }

    /// 生成：各段都在、话术里的占位符全部填上；标记对由发送入口包。
    #[test]
    fn render_fills_every_section() {
        let out = render(&input());
        assert!(
            out.starts_with("【接力说明】这段对话此前由另一个智能体（Claude Code）处理"),
            "{out}"
        );
        assert!(out.contains("1. 帮我做登录页"));
        assert!(out.contains("- 我先看了目录结构"));
        assert!(out.contains("命令：npm test"));
        assert!(out.contains("D:/p/shot.png"));
        assert!(
            out.contains("【原会话文件】完整过程在各家智能体自己的会话文件里")
                && out.contains("按需分段读、只读和当前这件事有关的部分"),
            "{out}"
        );
        assert!(
            out.contains("- Claude Code：D:/p/sessions/--D--app--/2026-12-10T00-00-00-000Z_abc.jsonl（JSONL，每行一条记录）"),
            "{out}"
        );
        assert!(!out.contains("记录文件"), "hub 不再另抄一份全文：{out}");
        assert!(
            !out.contains("{{"),
            "占位符与裁剪标记都要填掉 / 去掉：{out}"
        );
        assert!(!out.contains("【任务目标】"), "普通会话切换不带任务那一段");
        assert!(!out.contains("【会话记录】前面的会话没读出来"));
        assert!(
            !out.contains(HANDOFF_OPEN) && !out.contains(HANDOFF_CLOSE),
            "标记对由发送入口包"
        );
    }

    /// D16 乙：接手之前每一段各一行、按先后、写着是哪家智能体的；一段都答不出来时整段不出、不留空行。
    #[test]
    fn source_records_are_listed_per_segment_in_order() {
        let mut two = input();
        two.source_records = vec![record_of("Claude Code", "abc"), record_of("Codex", "def")];
        let out = render(&two);
        let first = out.find("- Claude Code：").expect("第一段");
        let second = out.find("- Codex：").expect("第二段");
        assert!(first < second, "按先后：{out}");
        assert!(out.contains("2026-12-10T00-00-00-000Z_def.jsonl"), "{out}");

        let mut none = input();
        none.source_records.clear();
        let out = render(&none);
        assert!(
            !out.contains("【原会话文件】") && !out.contains("JSONL"),
            "答不出来的那一段不写：{out}"
        );
        assert!(!out.contains("\n\n\n"), "去掉的片段不留空行：{out}");
    }

    /// 任务里换人重做：带任务目标、这一步的指令、不满意的地方；切回去用另一份话术。
    #[test]
    fn step_and_returning_variants() {
        let mut step = input();
        step.task_goal = Some("把登录做完".into());
        step.step_instruction = Some("写登录接口".into());
        step.dissatisfaction = Some("错误处理太粗".into());
        let out = render(&step);
        assert!(out.contains("【任务目标】\n把登录做完"));
        assert!(out.contains("【这一步的指令】\n写登录接口"));
        assert!(out.contains("【用户对上一次执行不满意的地方】\n错误处理太粗"));
        assert!(out.contains("【这是重做】"));

        // 不满意之处只写了空白：那一段不出，任务那一段还在。
        step.dissatisfaction = Some("  ".into());
        let out = render(&step);
        assert!(out.contains("【任务目标】"));
        assert!(!out.contains("不满意的地方"));

        let mut back = input();
        back.returning = true;
        let out = render(&back);
        assert!(out.contains("你之前处理过这段对话"), "{out}");
        assert!(out.contains("【你不在的时候用户说过的话】"));
        assert!(out.contains("接手的智能体（Claude Code）的回答摘要"));
    }

    /// 降级（B01-CU-8）：前面的会话读不到——照样生成，写明读不到，没有「原会话文件」那一段。
    #[test]
    fn unreadable_history_still_renders() {
        let mut broken = HandoffInput {
            returning: false,
            from_agent: "Codex".into(),
            unreadable: Some("会话文件不存在".into()),
            ..Default::default()
        };
        broken.user_messages.clear();
        let out = render(&broken);
        assert!(
            out.contains("【会话记录】前面的会话没读出来（会话文件不存在）"),
            "{out}"
        );
        assert!(out.contains("也没有原会话文件可读"), "{out}");
        assert!(out.contains("（这一刻之前用户还没说过话）"));
        assert!(out.contains("（它没有留下文字回复）"));
        assert!(!out.contains("【原会话文件】"));
        assert!(!out.contains("{{"), "{out}");
    }

    /// E31：整段超了从过程要点开始省。
    #[test]
    fn oversized_block_drops_process_notes_first() {
        let mut big = input();
        big.user_messages = vec!["长".repeat(3900), "更早的一条".repeat(10)];
        big.answers = vec!["答".repeat(300); 12];
        big.process_notes = vec!["文件：D:/p/a.ts（修改）".to_string(); 30];
        let out = render(&big);
        assert!(out.contains("过程要点从略"), "{out}");
        assert!(!out.contains("文件：D:/p/a.ts"));
        assert!(out.contains("- 答答答"), "回答摘要还在");
        assert!(
            out.chars().count() <= TOTAL_BUDGET + 600,
            "整段落在上限附近：{}",
            out.chars().count()
        );
    }

    /// 裁剪片段：去掉时不留空行，保留时片段开头的换行归起始标记；同名嵌套按深度配对。
    #[test]
    fn clip_section_handles_nesting_and_newlines() {
        let template = "甲\n{{#a}}\n乙\n{{#a}}\n丙\n{{/a}}\n丁\n{{/a}}\n戊";
        assert_eq!(clip_section(template, "a", true), "甲\n乙\n丙\n丁\n戊");
        assert_eq!(clip_section(template, "a", false), "甲\n戊");
        // 没有这个片段：原样。
        assert_eq!(clip_section(template, "z", false), template);
        // 没有闭合：到末尾都算它。
        assert_eq!(clip_section("甲\n{{#a}}\n乙", "a", false), "甲\n");
        // 两个不相干的片段各裁各的。
        let two = "一{{#x}}X{{/x}}\n二{{#y}}Y{{/y}}\n三";
        assert_eq!(
            clip_section(&clip_section(two, "x", false), "y", true),
            "一二Y\n三"
        );
    }

    /// 真话术渲染出来的段落间隔：每个小标题前面空一行、没有连续的空行；去掉的片段不留空行。
    /// 接手 / 切回 / 任务重做三种话术、每种按情形出齐和全不出各渲染一遍。
    #[test]
    fn rendered_sections_are_separated_by_one_blank_line() {
        fn assert_spacing(out: &str, headings: &[&str], what: &str) {
            for heading in headings {
                assert!(
                    out.contains(&format!("\n\n{heading}")),
                    "{what}：「{heading}」前面应当空一行：{out}"
                );
            }
            assert!(!out.contains("\n\n\n"), "{what}：出现了连续空行：{out}");
        }
        let mut full = input();
        full.from_agent = "Claude Code".to_string();
        full.process_notes = vec!["命令：npm test".to_string()];
        full.attachments = vec!["D:/p/shot.png".to_string()];
        // 接手（普通会话）。
        let out = render(&full);
        assert_spacing(
            &out,
            &[
                "【到这一刻为止用户说过的话】",
                "【上一个智能体（Claude Code）的回答摘要】",
                "【过程要点】",
                "【用户在对话里发过的图片、文件】",
                "【原会话文件】",
            ],
            "接手",
        );
        // 切回。
        let mut back = full.clone();
        back.returning = true;
        assert_spacing(
            &render(&back),
            &[
                "【你不在的时候用户说过的话】",
                "【接手的智能体（Claude Code）的回答摘要】",
                "【它在这段时间里跑过的命令、改过或新建的文件】",
                "【用户在这段时间里发过的图片、文件】",
                "【原会话文件】",
            ],
            "切回",
        );
        // 任务重做：任务那几段齐着、少几段，都一样。
        let mut redo = full.clone();
        redo.task_goal = Some("把登录做完".to_string());
        redo.step_instruction = Some("重写登录接口".to_string());
        redo.dissatisfaction = Some("错误处理太粗".to_string());
        redo.output_summary = Some("写完了接口，没处理异常".to_string());
        assert_spacing(
            &render(&redo),
            &[
                "【任务目标】",
                "【这一步的指令】",
                "【用户对上一次执行不满意的地方】",
                "【这是重做】",
                "【上一位执行者留下的产出摘要】",
                "【到这一刻为止用户说过的话】",
            ],
            "任务重做",
        );
        redo.dissatisfaction = None;
        redo.output_summary = None;
        let partial = render(&redo);
        assert_spacing(
            &partial,
            &[
                "【任务目标】",
                "【这一步的指令】",
                "【这是重做】",
                "【到这一刻为止用户说过的话】",
            ],
            "任务重做（没有不满意的地方和产出摘要）",
        );
        assert!(!partial.contains("用户对上一次执行不满意"), "{partial}");
        // 按情形才出的一段都没有：不留空行，也不出那些小标题。
        let mut plain = HandoffInput::default();
        plain.from_agent = "Claude Code".to_string();
        plain.user_messages = vec!["帮我做登录页".to_string()];
        plain.answers = vec!["我先看了目录结构".to_string()];
        let bare = render(&plain);
        assert_spacing(
            &bare,
            &[
                "【到这一刻为止用户说过的话】",
                "【上一个智能体（Claude Code）的回答摘要】",
            ],
            "只有必出的几段",
        );
        for absent in [
            "【任务目标】",
            "【过程要点】",
            "【原会话文件】",
            "【会话记录】",
            "图片、文件",
        ] {
            assert!(!bare.contains(absent), "不该出「{absent}」：{bare}");
        }
        // 读不出来：换成语录里那一段。
        let mut unreadable = full.clone();
        unreadable.source_records.clear();
        unreadable.unreadable = Some("会话文件读不出来".to_string());
        let out = render(&unreadable);
        assert!(
            out.contains("\n\n【会话记录】你不在的那段时间没读出来")
                || out.contains("\n\n【会话记录】前面的会话没读出来（会话文件读不出来）"),
            "{out}"
        );
        assert_spacing(&out, &["【会话记录】"], "读不出来");
    }
}
