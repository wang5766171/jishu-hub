//! v0.10.1 需求6：会话记录文件（E37、方案 §5.2）。
//!
//! 切换智能体的那一刻，hub 把**到那一刻为止的整个聚合会话（所有分段）**导出成一份 Markdown：
//! 去掉内部说明（传进来的消息已经剥过）、按分段标注是哪家智能体做的、开头写明来源与规模。
//! 放在 hub 数据目录的 `handoffs/` 下，路径写进那段内部提示词——接手的智能体想看细节，自己去读。
//!
//! 给接手的智能体的那几句话（怎么读这个文件）在话术 `agent-handoff.md` 里；这里只有文件的式子。

use std::path::Path;

use crate::session::{ContentBlock, Message};
use crate::session_handoff::read::user_turns;

/// 工具结果在记录里最多留多少字（写文件工具的入参、命令输出都可能很长）。
const TOOL_RESULT_CHARS: usize = 600;
/// 工具入参在记录里最多留多少字。
const TOOL_INPUT_CHARS: usize = 300;

/// 导出用的一段：哪家智能体、起止时间、这一段的消息（已经剥过注入块）。
pub struct ExportSegment<'a> {
    pub agent_label: &'a str,
    pub start_at: i64,
    pub end_at: Option<i64>,
    pub messages: &'a [Message],
}

/// 时刻写成 `月-日 时:分`（本机时区）；不合理的时刻留空。
pub fn format_time(ms: i64) -> String {
    match chrono::DateTime::from_timestamp_millis(ms) {
        Some(at) => at.with_timezone(&chrono::Local).format("%m-%d %H:%M").to_string(),
        None => String::new(),
    }
}

/// 整份记录的 Markdown。
pub fn render_markdown(title: &str, project_path: &str, segments: &[ExportSegment<'_>]) -> String {
    let total: usize = segments.iter().map(|segment| segment.messages.len()).sum();
    let turns: u32 = segments.iter().map(|segment| user_turns(segment.messages)).sum();
    let chain: Vec<String> = segments
        .iter()
        .map(|segment| {
            format!(
                "{} {} 条（{}）",
                segment.agent_label,
                segment.messages.len(),
                time_range(segment.start_at, segment.end_at)
            )
        })
        .collect();
    let mut out = String::new();
    out.push_str(&format!("# {title}\n\n"));
    out.push_str(&format!(
        "> 来源：会话「{title}」（项目：{project_path}）· {count} 段 · {total} 条消息 · {turns} 轮\n",
        count = segments.len()
    ));
    if !chain.is_empty() {
        out.push_str(&format!("> {}\n", chain.join(" → ")));
    }
    out.push_str("> 由 jishu hub 导出的会话记录：按分段标注执行者，各智能体的内部说明已去掉。\n");
    for segment in segments {
        out.push_str(&format!(
            "\n## {agent} · {range}\n\n",
            agent = segment.agent_label,
            range = time_range(segment.start_at, segment.end_at)
        ));
        if segment.messages.is_empty() {
            out.push_str("（这一段没有消息）\n");
            continue;
        }
        for message in segment.messages {
            match message.role.as_str() {
                "user" => out.push_str("### 用户\n\n"),
                "assistant" => out.push_str(&format!("### {}\n\n", segment.agent_label)),
                other => out.push_str(&format!("### {other}\n\n")),
            }
            for block in &message.content {
                match block {
                    ContentBlock::Text { text, .. } if !text.trim().is_empty() => {
                        out.push_str(text.trim());
                        out.push_str("\n\n");
                    }
                    ContentBlock::Thinking { thinking } if !thinking.trim().is_empty() => {
                        out.push_str("<details>\n<summary>思考</summary>\n\n");
                        out.push_str(thinking.trim());
                        out.push_str("\n\n</details>\n\n");
                    }
                    ContentBlock::ToolUse { name, input, .. } => {
                        out.push_str(&format!(
                            "> 工具：{name} — {}\n\n",
                            crate::session_handoff::prompt::truncate_chars(&compact_json(input), TOOL_INPUT_CHARS)
                        ));
                    }
                    ContentBlock::ToolResult {
                        content, is_error, ..
                    } => {
                        let text = match content {
                            serde_json::Value::String(text) => text.clone(),
                            other => other.to_string(),
                        };
                        out.push_str(&format!(
                            "> 结果{}：{}\n\n",
                            if *is_error { "（出错）" } else { "" },
                            crate::session_handoff::prompt::truncate_chars(text.trim(), TOOL_RESULT_CHARS)
                        ));
                    }
                    ContentBlock::Interaction { prompt, answer, .. } => {
                        out.push_str(&format!("> 提问：{prompt}\n> 回答：{answer}\n\n"));
                    }
                    _ => {}
                }
            }
        }
    }
    // 段与段之间只留一个空行；文件以一个换行收尾。
    while out.contains("\n\n\n") {
        out = out.replace("\n\n\n", "\n\n");
    }
    out
}

fn compact_json(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::String(text) => text.trim().to_string(),
        // 只有一个字符串字段的对象（命令、改文件这类工具的入参多半如此）：直接写那个值，比整段 JSON 好读。
        serde_json::Value::Object(map) => {
            let mut strings = map.values().filter_map(|field| field.as_str());
            let only = strings.next().filter(|_| strings.next().is_none());
            only.map(|text| text.trim().to_string()).unwrap_or_else(|| value.to_string())
        }
        other => other.to_string(),
    }
}

fn time_range(start_at: i64, end_at: Option<i64>) -> String {
    let start = format_time(start_at);
    match end_at {
        Some(end_at) => format!("{start} – {}", format_time(end_at)),
        None if start.is_empty() => String::new(),
        None => format!("{start} – 现在"),
    }
}

/// 写记录文件：`<handoffs 目录>/<聚合会话编号>-<第几次切换>.md`（原子写）。返回路径和字数。
/// 同一次切换重做时覆盖同一份文件。目录建不出来、文件写不下去都如实报错（调用方降级成「没有记录文件」）。
pub fn write_record(
    handoffs_dir: &Path,
    handoff_id: &str,
    switch_no: u32,
    title: &str,
    project_path: &str,
    segments: &[ExportSegment<'_>],
) -> Result<(std::path::PathBuf, usize), String> {
    std::fs::create_dir_all(handoffs_dir)
        .map_err(|e| format!("没能创建会话记录目录 {}：{e}", handoffs_dir.display()))?;
    let content = render_markdown(title, project_path, segments);
    let path = handoffs_dir.join(format!("{handoff_id}-{switch_no}.md"));
    crate::util::atomic_write(&path, content.as_bytes())
        .map_err(|e| format!("没能写会话记录文件 {}：{e}", path.display()))?;
    let chars = content.chars().count();
    Ok((path, chars))
}

/// 删掉记录文件（R1-03：会话删了，记录文件跟着走——库里已经没有指向它的行，界面上再没有
/// 入口能找到它）。文件的**内容**要不要保留（比如不再写全文）是另一回事（D16，等用户裁决），
/// 这里不动内容、只管「还有没有这个文件」。
/// 逐个尽力删：单个删不掉只记日志，不拦别的；删完目录空了顺手把目录也收掉
///（`remove_dir` 只删得动空目录——里面还有别的记录文件时本来就不该删，正好删不动）。
pub(crate) fn remove_record_files(paths: &[String]) {
    for path in paths {
        let path = std::path::PathBuf::from(path);
        if !path.is_file() {
            continue;
        }
        if let Err(error) = std::fs::remove_file(&path) {
            log::warn!("[session-handoff] 删会话记录文件 {} 失败：{error}", path.display());
            continue;
        }
        if let Some(parent) = path.parent() {
            let _ = std::fs::remove_dir(parent);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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

    /// B01-CU-6：一份 Markdown；开头写明来源（聚合会话、项目）与规模；按分段标注是哪家智能体；
    /// 内部说明已去掉（传进来的就是剥过的）；工具调用留一行。
    #[test]
    fn record_is_markdown_labelled_by_segment() {
        let first = vec![
            text("user", "帮我做登录页"),
            Message {
                role: "assistant".into(),
                content: vec![
                    ContentBlock::ToolUse {
                        id: "t1".into(),
                        name: "bash".into(),
                        input: serde_json::json!({"command": "npm test"}),
                        view: None,
                    },
                    ContentBlock::ToolResult {
                        tool_use_id: "t1".into(),
                        content: serde_json::Value::String("ok".into()),
                        is_error: false,
                        details: None,
                    },
                    ContentBlock::Text {
                        text: "做完了".into(),
                        tool_ids: Vec::new(),
                    },
                ],
                timestamp: None,
                unsent: None,
            },
        ];
        let second = vec![text("user", "接着做注册页")];
        let segments = [
            ExportSegment {
                agent_label: "Claude Code",
                start_at: 1_767_225_600_000,
                end_at: Some(1_767_225_660_000),
                messages: &first,
            },
            ExportSegment {
                agent_label: "Jishu Agent",
                start_at: 1_767_225_660_000,
                end_at: None,
                messages: &second,
            },
        ];
        let md = render_markdown("登录功能", "D:/work/alpha", &segments);
        // 规模按「条」数：工具调用、工具结果是助手那一条里的块，不另算。
        assert!(md.starts_with("# 登录功能\n\n> 来源：会话「登录功能」（项目：D:/work/alpha）· 2 段 · 3 条消息 · 2 轮\n"), "{md}");
        assert!(md.contains("> Claude Code 2 条（") && md.contains(" → Jishu Agent 1 条（"), "{md}");
        assert!(md.contains("内部说明已去掉"));
        assert!(md.contains("\n## Claude Code · "));
        assert!(md.contains("\n## Jishu Agent · "));
        assert!(md.contains("### 用户\n\n帮我做登录页"));
        // 助手那一条：工具调用、工具结果各留一行，再是它说的话。
        assert!(md.contains("### Claude Code\n\n> 工具：bash — npm test\n\n> 结果：ok\n\n做完了\n"), "{md}");
        assert!(md.contains("> 工具：bash — npm test"));
        assert!(md.contains("> 结果：ok"));
        assert!(md.contains("### 用户\n\n接着做注册页"));
        assert!(!md.contains("<JISHU-"), "传进来的消息已经剥过注入块，记录里不该有标记");
        assert!(!md.contains("\n\n\n"), "不留连续空行");
        assert!(md.ends_with('\n') && !md.ends_with("\n\n\n"));
        // 没有消息的分段也写得出。
        let empty = render_markdown("空", "D:/p", &[ExportSegment {
            agent_label: "A",
            start_at: 1_767_225_600_000,
            end_at: Some(1_767_225_600_000),
            messages: &[],
        }]);
        assert!(empty.contains("· 1 段 · 0 条消息 · 0 轮"));
        assert!(empty.contains("（这一段没有消息）"));
    }

    /// 写文件：落在约定目录、文件名是「编号-第几次切换.md」，返回路径和字数；重写覆盖同一份。
    #[test]
    fn writing_the_record_file() {
        let dir = tempfile::tempdir().expect("临时目录");
        let messages = vec![text("user", "你好")];
        let segments = [ExportSegment {
            agent_label: "A",
            start_at: 1_767_225_600_000,
            end_at: Some(1_767_225_600_000),
            messages: &messages,
        }];
        let (path, chars) = write_record(&dir.path().join("handoffs"), "h1", 1, "标题", "D:/p", &segments)
            .expect("写记录");
        assert!(path.starts_with(dir.path()), "{}", path.display());
        assert_eq!(path.file_name().and_then(|n| n.to_str()), Some("h1-1.md"));
        let on_disk = std::fs::read_to_string(&path).expect("读回");
        assert_eq!(chars, on_disk.chars().count());
        assert!(on_disk.starts_with("# 标题"));
        let (again, _) = write_record(&dir.path().join("handoffs"), "h1", 1, "新标题", "D:/p", &segments)
            .expect("重写");
        assert_eq!(again, path, "同一次切换重写覆盖同一份");
        assert!(std::fs::read_to_string(&path).expect("读回").starts_with("# 新标题"));
    }

    /// 时刻：本机时区的「月-日 时:分」；不合理的时刻留空、不出「现在」。
    #[test]
    fn time_formatting() {
        assert_eq!(format_time(1_767_225_600_000).len(), 11);
        assert_eq!(format_time(i64::MAX), "");
        assert_eq!(time_range(1_767_225_600_000, None).contains(" – 现在"), true);
        assert_eq!(time_range(i64::MAX, Some(i64::MAX)), " – ");
    }

    /// R1-03：删记录文件——在的删掉、目录空了收掉；不在的跳过；里面还有别的文件时目录留着；
    /// 别的文件不受牵连。
    #[test]
    fn removing_record_files_takes_empty_dirs_with_them() {
        let dir = tempfile::tempdir().expect("临时目录");
        let handoffs = dir.path().join("handoffs");
        std::fs::create_dir_all(&handoffs).expect("建目录");
        let gone = handoffs.join("h1-1.md");
        let stays = handoffs.join("h2-1.md");
        std::fs::write(&gone, b"x").expect("写");
        std::fs::write(&stays, b"y").expect("写");
        let missing = handoffs.join("h3-9.md");
        super::remove_record_files(&[
            gone.to_string_lossy().into_owned(),
            missing.to_string_lossy().into_owned(),
        ]);
        assert!(!gone.exists(), "在的删掉");
        assert!(stays.exists(), "别人的不动");
        assert!(handoffs.is_dir(), "目录里还有文件时不收目录");
        super::remove_record_files(&[stays.to_string_lossy().into_owned()]);
        assert!(!handoffs.exists(), "删空了的目录收掉");
        // 目录本身不在：跳过，不报错。
        super::remove_record_files(&[dir.path().join("none").join("h4-1.md").to_string_lossy().into_owned()]);
    }
}
