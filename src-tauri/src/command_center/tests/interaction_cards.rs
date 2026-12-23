//! 往来卡片在读会话时的投影（v0.10.3 需求2 前半，`interaction_cards.rs`）：相邻同向同类合成一组、
//! 折叠行的口径、卡片 JSON 的形状、按时刻插回消息流。决定行的退役（`talk.rs` 的摘除）在 talk
//! 自己的测试里。

use super::support::{sample_task, temp_db, BASE_MS};
use crate::command_center::interaction_cards::{
    interaction_card_messages, merge_interaction_cards,
};
use crate::command_center::interactions::{
    Interaction, InteractionDirection, InteractionKind, InteractionResult, InteractionResultState,
};
use crate::command_center::model::*;
use crate::command_center::store::Store;
use crate::session::{ContentBlock, Message};

fn record(
    id: i64,
    direction: InteractionDirection,
    kind: InteractionKind,
    step_no: Option<i64>,
    counterpart: Option<&str>,
    summary: &str,
    at: i64,
) -> Interaction {
    Interaction {
        id,
        task_id: "t1".to_string(),
        step_id: Some("t1-s1".to_string()),
        step_no,
        at,
        direction,
        kind,
        detail: "scheduling".to_string(),
        counterpart: counterpart.map(str::to_string),
        summary: summary.to_string(),
        content: format!("内容 {id}"),
        result: None,
    }
}

fn text_of(message: &Message) -> String {
    message
        .content
        .iter()
        .filter_map(|block| match block {
            ContentBlock::Text { text, .. } => Some(text.clone()),
            _ => None,
        })
        .collect()
}

fn user_msg(timestamp: i64, text: &str) -> Message {
    Message {
        role: "user".to_string(),
        content: vec![ContentBlock::Text {
            text: text.to_string(),
            tool_ids: Vec::new(),
        }],
        timestamp: Some(timestamp),
        unsent: None,
        provider: None,
        model: None,
        origin: None,
    }
}

#[test]
fn adjacent_same_direction_and_kind_merge_into_one_card() {
    // 相邻同向同类（三条发给 codex 的消息）→ 一张卡片，折叠行带计数与对方；点开三条都在。
    let records = vec![
        record(
            1,
            InteractionDirection::ToExecutor,
            InteractionKind::Message,
            Some(3),
            Some("codex"),
            "派活（第 3 步）",
            100,
        ),
        record(
            2,
            InteractionDirection::ToExecutor,
            InteractionKind::Message,
            Some(3),
            Some("codex"),
            "补话（第 3 步）",
            110,
        ),
        record(
            3,
            InteractionDirection::ToExecutor,
            InteractionKind::Message,
            Some(3),
            Some("codex"),
            "返工指令（第 3 步）",
            120,
        ),
    ];
    let cards = interaction_card_messages(&records);
    assert_eq!(cards.len(), 1, "相邻同向同类合成一组");
    assert_eq!(cards[0].timestamp, Some(100), "卡片时刻取组里第一条");
    let text = text_of(&cards[0]);
    assert!(text.starts_with("```jishu-interaction\n"), "{text}");
    assert!(text.trim_end().ends_with("```"), "{text}");
    assert!(text.contains("给 codex 发送了 3 条消息"), "{text}");
    assert!(text.contains("（第 3 步）"), "{text}");
    assert!(
        text.contains("派活（第 3 步）"),
        "点开每一条的行头都在：{text}"
    );
    assert!(text.contains("内容 3"), "点开每一条的全文都在：{text}");
}

#[test]
fn direction_or_kind_change_breaks_the_group() {
    // 方向或类型变了就分组：发出去的、收到的、调度动作各一张。
    let records = vec![
        record(
            1,
            InteractionDirection::ToExecutor,
            InteractionKind::Message,
            Some(3),
            Some("codex"),
            "派活（第 3 步）",
            100,
        ),
        record(
            2,
            InteractionDirection::FromExecutor,
            InteractionKind::Message,
            Some(3),
            Some("codex"),
            "结果上报（第 3 步）",
            110,
        ),
        record(
            3,
            InteractionDirection::ToExecutor,
            InteractionKind::Tool,
            Some(3),
            Some("codex"),
            "第 3 步：跳过",
            120,
        ),
    ];
    let cards = interaction_card_messages(&records);
    assert_eq!(cards.len(), 3, "方向或类型不同不合组");
    let first = text_of(&cards[0]);
    let second = text_of(&cards[1]);
    let third = text_of(&cards[2]);
    assert!(first.contains("给 codex 发送了一条消息"), "{first}");
    assert!(second.contains("收到 codex 的一条消息"), "{second}");
    assert!(
        third.contains("第 3 步：跳过"),
        "工具类单条照它自己的行：{third}"
    );
}

#[test]
fn single_message_card_uses_the_table_wording() {
    // 单条消息卡的折叠行照需求定的口径写：「给 codex 发送了一条消息（第 N 步）」。
    let records = vec![record(
        1,
        InteractionDirection::FromExecutor,
        InteractionKind::Other,
        Some(2),
        Some("codex"),
        "第 2 步受阻",
        100,
    )];
    let text = text_of(&interaction_card_messages(&records)[0]);
    assert!(text.contains("第 2 步受阻"), "{text}");
    // 复核结论（无方向）单条照它的行；多条计数。
    let review = Interaction {
        direction: InteractionDirection::None,
        kind: InteractionKind::Other,
        detail: "review".to_string(),
        counterpart: None,
        ..record(
            1,
            InteractionDirection::None,
            InteractionKind::Other,
            Some(2),
            None,
            "复核第 2 步：要返工",
            100,
        )
    };
    let text = text_of(&interaction_card_messages(&[review.clone()])[0]);
    assert!(text.contains("复核第 2 步：要返工"), "{text}");
    let another = Interaction {
        id: 2,
        at: 110,
        summary: "复核第 3 步：通过".to_string(),
        step_no: Some(3),
        ..review.clone()
    };
    let text = text_of(&interaction_card_messages(&[review, another])[0]);
    assert!(text.contains("复核了 2 步"), "{text}");
}

#[test]
fn scheduling_result_is_carried_in_the_card_entry() {
    // 调度动作的卡片带最终结果：受理中 / 成了带结果一句 / 没成带原因（调度动作带结果的口径）。
    let mut action = record(
        1,
        InteractionDirection::ToExecutor,
        InteractionKind::Tool,
        Some(5),
        Some("codex"),
        "第 5 步：跳过",
        100,
    );
    action.result = Some(InteractionResult {
        state: InteractionResultState::Failed,
        note: "这一步是人停的，要继续请人点推进".to_string(),
    });
    let text = text_of(&interaction_card_messages(&[action])[0]);
    assert!(text.contains("\"resultState\":\"failed\""), "{text}");
    assert!(text.contains("要继续请人点推进"), "{text}");
}

#[test]
fn cards_are_interleaved_by_time() {
    // 卡片按时刻插回消息流：时间在两条消息之间的卡片排在前面那条后面；更晚的最后补上。
    let messages = vec![
        user_msg(100, "帮我看看第 3 步"),
        user_msg(200, "第 3 步怎么样了"),
    ];
    let cards = vec![card_at(120), card_at(300)];
    let merged = merge_interaction_cards(messages, cards);
    let texts: Vec<String> = merged.iter().map(|m| text_of(m)).collect();
    assert_eq!(merged.len(), 4);
    assert!(texts[0].contains("帮我看看第 3 步"));
    assert!(
        texts[1].contains("```jishu-interaction"),
        "120 的卡片插在两条消息之间：{}",
        texts[1]
    );
    assert!(texts[2].contains("第 3 步怎么样了"));
    assert!(
        texts[3].contains("```jishu-interaction"),
        "300 的卡片排在最后：{}",
        texts[3]
    );
}

#[test]
fn messages_without_timestamp_do_not_block_cards() {
    // 没有时间戳的消息不拦卡：卡按最近一条带时刻的消息定位。
    let mut messages = vec![user_msg(100, "你好")];
    messages.push(Message {
        role: "assistant".to_string(),
        content: vec![ContentBlock::Text {
            text: "回复".to_string(),
            tool_ids: Vec::new(),
        }],
        timestamp: None,
        unsent: None,
        provider: None,
        model: None,
        origin: None,
    });
    let merged = merge_interaction_cards(messages, vec![card_at(100)]);
    assert_eq!(merged.len(), 3, "卡片插在带时刻的消息后面、无时刻消息前面");
    assert!(text_of(&merged[1]).contains("```jishu-interaction"));
    assert_eq!(text_of(&merged[2]), "回复");
}

fn card_at(at: i64) -> Message {
    Message {
        role: "assistant".to_string(),
        content: vec![ContentBlock::Text {
            text: "```jishu-interaction\n{}\n```".to_string(),
            tool_ids: Vec::new(),
        }],
        timestamp: Some(at),
        unsent: None,
        provider: None,
        model: None,
        origin: None,
    }
}

/// v0.10.3 需求2 后半：看板上的往来用同一份投影——`card_docs` 与会话里的卡片消息同一形状
/// （direction / kind / title / entries），条目带 stepNo（步骤卡取「最近一条往来」用）。
#[test]
fn card_docs_match_the_session_cards_shape() {
    use crate::command_center::interaction_cards::card_docs;
    let records = vec![
        record(
            1,
            InteractionDirection::ToExecutor,
            InteractionKind::Message,
            Some(3),
            Some("codex"),
            "派活（第 3 步）",
            100,
        ),
        record(
            2,
            InteractionDirection::None,
            InteractionKind::Other,
            None,
            None,
            "复核第 3 步：通过",
            130,
        ),
    ];
    let docs = card_docs(&records);
    assert_eq!(docs.len(), 2, "方向变了分两组");
    assert_eq!(docs[0]["direction"], "to_executor");
    assert_eq!(docs[0]["kind"], "message");
    assert_eq!(docs[0]["title"], "给 codex 发送了一条消息（第 3 步）");
    assert_eq!(docs[0]["entries"][0]["stepNo"], 3);
    assert_eq!(docs[0]["entries"][0]["content"], "内容 1");
    assert_eq!(docs[1]["direction"], "none");
    assert_eq!(docs[1]["kind"], "other");
    assert_eq!(docs[1]["title"], "复核第 3 步：通过");
    assert!(
        docs[1]["entries"][0].get("stepNo").is_none(),
        "没有步骤的往来不写 stepNo"
    );
}

/// 任务详情带往来卡片（v0.10.3 需求2 后半）：任务动态与步骤卡读的就是详情里这一份。
#[test]
fn task_detail_carries_interaction_cards() {
    use crate::command_center::interactions::NewInteraction;
    let (store, _path, _dir) = temp_db();
    store
        .insert_task(
            &sample_task("t-detail", TaskStatus::Active),
            &TaskContext::default(),
        )
        .unwrap();
    store
        .record_interaction(
            &NewInteraction::without_result(
                "t-detail",
                None,
                Some(2),
                InteractionDirection::ToExecutor,
                InteractionKind::Message,
                "dispatch",
                Some("codex"),
                "派活（第 2 步）",
                "把登录页写完",
            ),
            BASE_MS,
        )
        .unwrap();
    let detail = store.get_task_detail("t-detail").unwrap().unwrap();
    assert_eq!(detail.interaction_cards.len(), 1);
    assert_eq!(
        detail.interaction_cards[0]["title"],
        "给 codex 发送了一条消息（第 2 步）"
    );
}
