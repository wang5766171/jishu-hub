//! v0.10.1 需求6：聚合会话的消息怎么读（H3）。
//!
//! 每一段取它原生会话消息列表里 [`start_index`, `end_index`) 那一段，按先后拼起来就是整段对话
//! （「按分段逐个取再拼接」）。这里的下标一律是**界面看得见的那份列表**里的下标——和会话页读
//! 正文同一条链（`get_session_messages` → 剥注入块 → 去掉不该显示的用户消息），所以：
//!
//! - 收尾那一刻记下的 `end_index`、切回去那一刻记下的 `start_index`，和界面手里那份列表逐条对得上；
//! - 「不该显示的用户消息」的规则与会话页那一份（`chat-core/visible-user-messages.ts`）同义：
//!   没有任何看得见内容的用户消息。旧任务标记 `[JISHU-TASK:` 的整条隐藏兼容分支已按
//!   「不做历史兼容」的版本级裁决移除（注入方 v0.10.0 已退役，旧会话回放露出旧标记属预期）。
//!   两边只认这一条，改一处要改两处（本文件有用例钉着规则的样子）。
//!
//! 原始（没剥注入块的）消息只在两处用：数「原生会话现在有多少条」、认「哪条用户消息带着内部提示词」
//! ——标记一剥就没法认了。

use crate::agent::internal_prompts::HANDOFF_OPEN;
use crate::session::Message;

/// 读一个原生会话的原始消息（没剥注入块）：(智能体, 项目编码名, 会话号)。各家的存法由适配器负责。
pub type SessionReader<'a> = &'a dyn Fn(&str, &str, &str) -> Result<Vec<Message>, String>;

/// 剥注入块、补渲染意图——与 `get_session_messages` 同一条出读链。条数不变（只改内容）。
pub fn cleaned(agent_id: &str, mut messages: Vec<Message>) -> Vec<Message> {
    crate::commands::sessions::strip_user_injected_blocks(&mut messages);
    crate::agent::tool_view::attach_tool_views(agent_id, &mut messages);
    messages
}

/// 看得见的消息在原列表里的下标（升序）。
pub fn visible_indices(messages: &[Message]) -> Vec<usize> {
    messages
        .iter()
        .enumerate()
        .filter(|(_, message)| !is_invisible_user(message))
        .map(|(index, _)| index)
        .collect()
}

/// 界面不该显示的用户消息（规则同会话页 `filterInvisibleUserMessages`）。
/// 旧标记 `[JISHU-TASK:` 的隐藏兼容分支已按「不做历史兼容」裁决移除：只剩空内容一条。
fn is_invisible_user(message: &Message) -> bool {
    if message.role != "user" {
        return false;
    }
    !message.content.iter().any(|block| match block {
        crate::session::ContentBlock::Text { text, .. } => !text.trim().is_empty(),
        _ => true,
    })
}

/// 界面看得见的那份列表。
pub fn visible_messages(messages: Vec<Message>) -> Vec<Message> {
    let keep = visible_indices(&messages);
    if keep.len() == messages.len() {
        return messages;
    }
    keep.into_iter()
        .map(|index| messages[index].clone())
        .collect()
}

/// 一段覆盖的消息：看得见的那份列表的 [`start_index`, `end_index`)。
pub fn slice_segment(segment: &super::model::HandoffSegment, visible: &[Message]) -> Vec<Message> {
    let start = (segment.start_index as usize).min(visible.len());
    let end = segment.end_index_or_max().min(visible.len());
    if start >= end {
        return Vec::new();
    }
    visible[start..end].to_vec()
}

/// 这一段里有几轮（看得见的用户消息的条数）。
pub fn user_turns(messages: &[Message]) -> u32 {
    messages
        .iter()
        .filter(|message| super::model::is_user_message(message))
        .count() as u32
}

/// 那段内部提示词实际挂在这一段的第几条**看得见的用户消息**上（从 0 数）。
///
/// `raw` 是这一段原生会话的原始消息，`visible` 是它看得见的那份列表（下标与 [`visible_indices`] 对应）。
/// 认的是原始文本里的标记 `<JISHU-AGENT-HANDOFF>`（剥完就认不出了）；只看这一段覆盖的范围。
///
/// R1-04（评审修复）：只认标记、**没有兜底**——认不出就是 `None`（说明卡不画）。标记该在而
/// 没在，说明读取链把内部块剥早了：通用加载器（`session.rs` 的 `load_session_with_filter`）
/// 修前在解析时就剥，如今只解析不剥，剥离统一在读取出口（`commands::sessions`）做——
/// 各家适配器交给这里的「原始消息」都是没剥过的原文，标记认得出来。
pub fn carried_user_ordinal(
    segment: &super::model::HandoffSegment,
    raw: &[Message],
    visible: &[usize],
) -> Option<u32> {
    let start = (segment.start_index as usize).min(visible.len());
    let end = segment.end_index_or_max().min(visible.len());
    let mut ordinal = 0u32;
    for &raw_index in visible.iter().take(end).skip(start) {
        let Some(message) = raw.get(raw_index) else {
            continue;
        };
        if !super::model::is_user_message(message) {
            continue;
        }
        let carries = message.content.iter().any(|block| match block {
            crate::session::ContentBlock::Text { text, .. } => text.contains(HANDOFF_OPEN),
            _ => false,
        });
        if carries {
            return Some(ordinal);
        }
        ordinal += 1;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::ContentBlock;

    fn text(role: &str, text: &str) -> Message {
        Message {
            role: role.to_string(),
            content: vec![ContentBlock::Text {
                text: text.to_string(),
                tool_ids: Vec::new(),
            }],
            timestamp: None,
            unsent: None,
            provider: None,
            model: None,
            origin: None,
        }
    }

    /// 「不该显示的用户消息」和会话页那一份同义：没有任何看得见内容的用户消息
    /// （旧标记 `[JISHU-TASK:` 的隐藏兼容分支已按「不做历史兼容」裁决移除——带旧
    /// 标记的消息如今按普通用户消息显示）。
    #[test]
    fn invisible_user_messages_match_the_session_page_rule() {
        let mut messages = vec![
            text("user", "第一条"),
            text("assistant", "回"),
            text("user", "[JISHU-TASK:旧注入] 技能全文"),
            text("user", "   "),
            text("user", "第二条"),
        ];
        messages.push(Message {
            role: "user".into(),
            content: vec![],
            timestamp: None,
            unsent: None,
            provider: None,
            model: None,
            origin: None,
        });
        // 旧标记消息（下标 2）不再隐藏：看得见的是 0、1、2、4。
        assert_eq!(visible_indices(&messages), [0, 1, 2, 4]);
        let visible = visible_messages(messages);
        assert_eq!(visible.len(), 4);
        assert_eq!(
            super::super::model::user_text(&visible[2]),
            "[JISHU-TASK:旧注入] 技能全文"
        );
        assert_eq!(super::super::model::user_text(&visible[3]), "第二条");
        // 没有不可见的：原样返回，不白复制。
        let plain = vec![text("user", "a"), text("assistant", "b")];
        assert_eq!(visible_indices(&plain).len(), 2);
        assert_eq!(visible_messages(plain).len(), 2);
    }

    /// D9（评审修复）：「哪些用户消息不该显示」前后端各有一份（会话页
    /// `chat-core/visible-user-messages.ts`、后端本文件）——聚合会话的下标体系靠两边一致。
    /// 同一份样例（共享的 `visible-user-messages.fixture.json`，前端有一份对应用例读同一个
    /// 文件），两边的结论（哪些下标看得见）必须一致。
    #[test]
    fn invisible_user_rule_agrees_with_the_frontend_on_the_shared_fixture() {
        let fixture = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../src/features/chat-core/visible-user-messages.fixture.json"
        ));
        let value: serde_json::Value = serde_json::from_str(fixture).expect("样例是合法 JSON");
        let messages: Vec<Message> = value["messages"]
            .as_array()
            .expect("样例带 messages")
            .iter()
            .map(|entry| Message {
                role: entry["role"].as_str().expect("每条带 role").to_string(),
                content: entry["blocks"]
                    .as_array()
                    .expect("每条带 blocks")
                    .iter()
                    .map(|block| match block["type"].as_str().expect("块带 type") {
                        "text" => crate::session::ContentBlock::Text {
                            text: block["text"].as_str().unwrap_or_default().to_string(),
                            tool_ids: Vec::new(),
                        },
                        "tool_result" => crate::session::ContentBlock::ToolResult {
                            tool_use_id: "t".to_string(),
                            content: serde_json::Value::String(
                                block["content"].as_str().unwrap_or_default().to_string(),
                            ),
                            is_error: false,
                            details: None,
                        },
                        other => {
                            panic!("样例里不认识的块类型 {other}（两边规则都要能构造它才对得上）")
                        }
                    })
                    .collect(),
                timestamp: None,
                unsent: None,
                provider: None,
                model: None,
                origin: None,
            })
            .collect();
        let expected: Vec<usize> = value["visible"]
            .as_array()
            .expect("样例带 visible")
            .iter()
            .map(|index| index.as_u64().expect("下标是数字") as usize)
            .collect();
        assert_eq!(
            visible_indices(&messages),
            expected,
            "同一样例，两边的结论要一致（改规则时两份一起改）"
        );
    }

    /// 分段切出自己覆盖的那一段；下标越界时收到实际长度，不 panic。
    #[test]
    fn segment_slicing_is_bounded() {
        let messages: Vec<Message> = (0..10)
            .map(|i| {
                text(
                    if i % 2 == 0 { "user" } else { "assistant" },
                    &format!("m{i}"),
                )
            })
            .collect();
        let first = super::super::model::HandoffSegment::first("a", "s", 1, 2, 4);
        let slice = slice_segment(&first, &messages);
        assert_eq!(slice.len(), 4);
        assert_eq!(
            super::super::model::user_text(&slice[3]),
            super::super::model::user_text(&messages[3])
        );
        assert_eq!(super::super::model::user_text(&slice[3]), "m3");
        assert_eq!(user_turns(&slice), 2);

        let mut later =
            super::super::model::HandoffSegment::fresh(1, "a", "s", false, 3, 4, "b", None);
        assert_eq!(slice_segment(&later, &messages).len(), 6, "从 4 到末尾");
        later.start_index = 25;
        assert!(slice_segment(&later, &messages).is_empty());
        later.start_index = 8;
        later.end_index = Some(3);
        assert!(
            slice_segment(&later, &messages).is_empty(),
            "起点不小于终点的坏数据按空处理"
        );
    }

    /// 内部提示词挂在这一段的第几条用户消息上：认原始文本里的标记，只数这一段里的用户消息。
    #[test]
    fn carried_ordinal_counts_visible_user_messages_in_range() {
        let mut messages = vec![
            text("user", "更早的一条"),
            text("assistant", "回"),
            text("user", "   "),
            text("user", &format!("接着做\n\n{HANDOFF_OPEN}接力说明")),
            text("assistant", "好的"),
            text("user", "再来"),
        ];
        messages.push(Message {
            role: "user".into(),
            content: vec![],
            timestamp: None,
            unsent: None,
            provider: None,
            model: None,
            origin: None,
        });
        messages.push(text("user", &format!("又一条\n{HANDOFF_OPEN}第二段接力")));
        let visible = visible_indices(&messages);

        // 第一段 [0, 5)：带标记的是这一段的第 2 条看得见的用户消息（空的那条不数；下标从 0 数）。
        let first = super::super::model::HandoffSegment::first("a", "s", 1, 2, 5);
        assert_eq!(carried_user_ordinal(&first, &messages, &visible), Some(1));
        // 从带标记的那一条起的段（它在看得见的那份里排第 3 个，下标 2）：它就是这一段的第 1 条。
        let from_carrier =
            super::super::model::HandoffSegment::fresh(1, "a", "s", false, 3, 2, "b", None);
        assert_eq!(
            carried_user_ordinal(&from_carrier, &messages, &visible),
            Some(0)
        );
        // 切回来的那一段 [4, ∞)（从看得见的第 5 条「再来」起）：空的用户消息不数，带标记的是这一段的第 2 条（下标 1）。
        let later = super::super::model::HandoffSegment::fresh(2, "a", "s", false, 3, 4, "b", None);
        assert_eq!(carried_user_ordinal(&later, &messages, &visible), Some(1));
        // 这一段没有带标记的消息。
        let none = super::super::model::HandoffSegment::first("a", "s", 1, 2, 2);
        assert_eq!(carried_user_ordinal(&none, &messages, &visible), None);
    }

    /// 画说明卡用的位置只认标记（R1-04）：标记在 → 按标记定位；标记不在 → None（不画卡），
    /// 没有「认不出就当第 1 条」的兜底。
    #[test]
    fn card_ordinal_strictly_follows_the_marker() {
        // 标记在：以标记为准（这一段的第 2 条看得见的用户消息）。
        let mut marked = vec![
            text("user", "接着上一位的做"),
            text("assistant", "好的"),
            text("user", &format!("再看看登录\n{HANDOFF_OPEN}接力")),
            text("assistant", "看完了"),
        ];
        marked.insert(2, text("user", "   "));
        let visible = visible_indices(&marked);
        let fresh = super::super::model::HandoffSegment::fresh(
            1,
            "claude-code",
            "s2",
            false,
            1,
            0,
            "a",
            None,
        );
        assert_eq!(carried_user_ordinal(&fresh, &marked, &visible), Some(1));
        // 切回去、从带标记那条**之后**起的那一段（盖住的只有一条 assistant）：标记不在覆盖范围里 → None。
        let later = super::super::model::HandoffSegment::fresh(
            2,
            "claude-code",
            "s2",
            false,
            1,
            3,
            "a",
            None,
        );
        assert_eq!(carried_user_ordinal(&later, &marked, &visible), None);
        // 标记被剥掉（读取链剥早了的样子）：一样 None——不猜、不画卡。
        let stripped = vec![
            text("user", "接着上一位的做"),
            text("assistant", "好的"),
            text("user", "再看看登录"),
            text("assistant", "看完了"),
        ];
        let visible_stripped = visible_indices(&stripped);
        assert_eq!(
            carried_user_ordinal(&fresh, &stripped, &visible_stripped),
            None
        );
    }
}
