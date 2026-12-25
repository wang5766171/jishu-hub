//! 往来卡片在读会话时的投影（v0.10.3 需求2 前半，`interaction_cards.rs`）：相邻同向同类合成一组、
//! 折叠行的口径、卡片 JSON 的形状、按时刻插回消息流。决定行的退役（`talk.rs` 的摘除）在 talk
//! 自己的测试里。批次02 反馈补两条：折叠行带「· 分类」（落库子类 → 说法）与调度结果词。

use super::support::{sample_task, temp_db, BASE_MS};
use crate::command_center::interaction_cards::{
    card_docs, interaction_card_messages, merge_interaction_cards,
};
use crate::command_center::interactions::{
    Interaction, InteractionDirection, InteractionKind, InteractionResult, InteractionResultState,
};
use crate::command_center::model::*;
use crate::session::{ContentBlock, Message};

#[allow(clippy::too_many_arguments)]
fn record(
    id: i64,
    direction: InteractionDirection,
    kind: InteractionKind,
    detail: &str,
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
        detail: detail.to_string(),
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

#[test]
fn card_docs_and_card_messages_are_the_same_json() {
    // 同一组输入，看板动态的卡片 JSON（card_docs）与会话里代码块里的 JSON
    //（interaction_card_messages）必须同形——前端同一个卡片组件画两处。
    // 走查修复 B8 抽 card_doc 后两边只差序列化方式，这条钉住两边不漂移。
    let records = vec![
        record(
            1,
            InteractionDirection::ToExecutor,
            InteractionKind::Message,
            "dispatch",
            Some(3),
            Some("codex"),
            "派活（第 3 步）",
            BASE_MS,
        ),
        record(
            2,
            InteractionDirection::ToExecutor,
            InteractionKind::Message,
            "dispatch",
            Some(3),
            Some("codex"),
            "补话",
            BASE_MS + 1000,
        ),
        record(
            3,
            InteractionDirection::FromExecutor,
            InteractionKind::Tool,
            "report",
            Some(3),
            Some("codex"),
            "上报",
            BASE_MS + 2000,
        ),
    ];
    let docs = card_docs(&records);
    let messages = interaction_card_messages(&records);
    assert_eq!(docs.len(), 2, "前两条同向同类合一张、第三条另一张");
    assert_eq!(messages.len(), 2);
    for (doc, message) in docs.iter().zip(&messages) {
        let text = text_of(message);
        let json = text
            .strip_prefix("```jishu-interaction\n")
            .and_then(|t| t.strip_suffix("\n```"))
            .expect("卡片在 jishu-interaction 代码块里");
        let parsed: serde_json::Value = serde_json::from_str(json).unwrap();
        assert_eq!(&parsed, doc, "会话里代码块的 JSON 与看板动态的 JSON 同形");
    }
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
    // 派活 / 补话 / 返工混在一组：折叠行不加「· 分类」（E(需求2)-12：混合不标）。
    let records = vec![
        record(
            1,
            InteractionDirection::ToExecutor,
            InteractionKind::Message,
            "dispatch",
            Some(3),
            Some("codex"),
            "派活（第 3 步）",
            100,
        ),
        record(
            2,
            InteractionDirection::ToExecutor,
            InteractionKind::Message,
            "nudge",
            Some(3),
            Some("codex"),
            "补话（第 3 步）",
            110,
        ),
        record(
            3,
            InteractionDirection::ToExecutor,
            InteractionKind::Message,
            "rework",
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
    assert!(!text.contains("· 派活"), "混合子类不加分类标签：{text}");
    assert!(
        text.contains("派活（第 3 步）"),
        "点开每一条的行头都在：{text}"
    );
    assert!(text.contains("内容 3"), "点开每一条的全文都在：{text}");
}

#[test]
fn uniform_detail_appends_the_descriptor() {
    // 全组子类一致的折叠行带「· 分类」（批次02 反馈：卡片要有描述内容，折叠时也看得出是什么）。
    let records = vec![
        record(
            1,
            InteractionDirection::ToExecutor,
            InteractionKind::Message,
            "dispatch",
            Some(42),
            Some("Jishu Agent"),
            "派活（第 42 步）",
            100,
        ),
        record(
            2,
            InteractionDirection::ToExecutor,
            InteractionKind::Message,
            "dispatch",
            Some(42),
            Some("Jishu Agent"),
            "派活（第 42 步）",
            110,
        ),
    ];
    let text = text_of(&interaction_card_messages(&records)[0]);
    assert!(
        text.contains("给 Jishu Agent 发送了 2 条消息（第 42 步） · 派活"),
        "{text}"
    );
    // 收到的一侧：结果上报。
    let report = record(
        3,
        InteractionDirection::FromExecutor,
        InteractionKind::Message,
        "report",
        Some(42),
        Some("codex"),
        "结果上报（第 42 步）",
        120,
    );
    let text = text_of(&interaction_card_messages(&[report])[0]);
    assert!(
        text.contains("收到 codex 的一条消息（第 42 步） · 结果上报"),
        "{text}"
    );
    // 未知子类不标（以后加新落点忘了配标签也不出乱字）。
    let unknown = record(
        4,
        InteractionDirection::ToExecutor,
        InteractionKind::Message,
        "something_new",
        None,
        Some("codex"),
        "给 codex 发送了一条消息",
        130,
    );
    let text = text_of(&interaction_card_messages(&[unknown])[0]);
    assert!(text.contains("给 codex 发送了一条消息"), "{text}");
    assert!(!text.contains(" · "), "未知子类不带分类标签：{text}");
}

#[test]
fn descriptor_not_duplicated_when_title_already_says_it() {
    // 标题里已含该词的不重复标：「第 2 步受阻」不再变「…受阻 · 受阻」。
    let blocked = record(
        1,
        InteractionDirection::FromExecutor,
        InteractionKind::Other,
        "blocked",
        Some(2),
        Some("codex"),
        "第 2 步受阻",
        100,
    );
    let text = text_of(&interaction_card_messages(&[blocked])[0]);
    assert!(text.contains("第 2 步受阻"), "{text}");
    assert!(!text.contains("受阻 · "), "{text}");
    // 复核同理：「复核第 2 步：要返工」不再加「· 复核」。
    let review = record(
        2,
        InteractionDirection::None,
        InteractionKind::Other,
        "review",
        Some(2),
        None,
        "复核第 2 步：要返工",
        110,
    );
    let text = text_of(&interaction_card_messages(&[review])[0]);
    assert!(text.contains("复核第 2 步：要返工"), "{text}");
    assert!(!text.contains("返工 · 复核"), "{text}");
}

#[test]
fn direction_or_kind_change_breaks_the_group() {
    // 方向或类型变了就分组：发出去的、收到的、调度动作各一张。
    let records = vec![
        record(
            1,
            InteractionDirection::ToExecutor,
            InteractionKind::Message,
            "dispatch",
            Some(3),
            Some("codex"),
            "派活（第 3 步）",
            100,
        ),
        record(
            2,
            InteractionDirection::FromExecutor,
            InteractionKind::Message,
            "report",
            Some(3),
            Some("codex"),
            "结果上报（第 3 步）",
            110,
        ),
        record(
            3,
            InteractionDirection::ToExecutor,
            InteractionKind::Tool,
            "scheduling",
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
    assert!(
        first.contains("给 codex 发送了一条消息（第 3 步） · 派活"),
        "{first}"
    );
    assert!(
        second.contains("收到 codex 的一条消息（第 3 步） · 结果上报"),
        "{second}"
    );
    assert!(
        third.contains("第 3 步：跳过 · 调度动作"),
        "工具类单条照它自己的行 + 分类：{third}"
    );
}

#[test]
fn single_message_card_uses_the_table_wording() {
    // 单条消息卡的折叠行照需求定的口径写：「给 codex 发送了一条消息（第 N 步）」。
    let records = vec![record(
        1,
        InteractionDirection::FromExecutor,
        InteractionKind::Other,
        "blocked",
        Some(2),
        Some("codex"),
        "第 2 步受阻",
        100,
    )];
    let text = text_of(&interaction_card_messages(&records)[0]);
    assert!(text.contains("第 2 步受阻"), "{text}");
    // 复核结论（无方向）单条照它的行；多条计数。
    let review = record(
        1,
        InteractionDirection::None,
        InteractionKind::Other,
        "review",
        Some(2),
        None,
        "复核第 2 步：要返工",
        100,
    );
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
fn scheduling_result_word_in_the_folded_line() {
    // 折叠行带调度结果词（批次02 反馈：受理中 / 成功 / 失败及原因，折叠时也看得出成了没有）。
    // 受理中：安排下一批 · 调度动作 · 已受理（用户原话的样子）。
    let mut pending = record(
        1,
        InteractionDirection::None,
        InteractionKind::Tool,
        "add_batch",
        None,
        None,
        "安排下一批",
        100,
    );
    pending.result = Some(InteractionResult {
        state: InteractionResultState::Pending,
        note: String::new(),
    });
    let text = text_of(&interaction_card_messages(&[pending])[0]);
    assert!(text.contains("安排下一批 · 调度动作 · 已受理"), "{text}");

    // 成功：结果词「成功」。
    let mut ok = record(
        2,
        InteractionDirection::ToExecutor,
        InteractionKind::Tool,
        "scheduling",
        Some(5),
        Some("codex"),
        "第 5 步：跳过",
        110,
    );
    ok.result = Some(InteractionResult {
        state: InteractionResultState::Ok,
        note: "跳过了".to_string(),
    });
    let text = text_of(&interaction_card_messages(&[ok.clone()])[0]);
    assert!(text.contains("第 5 步：跳过 · 调度动作 · 成功"), "{text}");

    // 失败：带原因（截 60 字）。
    let mut failed = record(
        3,
        InteractionDirection::ToExecutor,
        InteractionKind::Tool,
        "scheduling",
        Some(5),
        Some("codex"),
        "第 5 步：跳过",
        120,
    );
    failed.result = Some(InteractionResult {
        state: InteractionResultState::Failed,
        note: "这一步是人停的，要继续请人点推进".to_string(),
    });
    let text = text_of(&interaction_card_messages(&[failed.clone()])[0]);
    assert!(
        text.contains("第 5 步：跳过 · 调度动作 · 失败：这一步是人停的，要继续请人点推进"),
        "{text}"
    );
    // 超长原因截到 60 字带省略号（折叠行是一句话，不是全文；断言锚在 title 上——
    // 条目行里的 resultNote 本来就是全文）。
    failed.result.as_mut().unwrap().note = "很".repeat(80);
    let text = text_of(&interaction_card_messages(&[failed.clone()])[0]);
    let expected_title = format!(
        "\"title\":\"第 5 步：跳过 · 调度动作 · 失败：{}…\"",
        "很".repeat(60)
    );
    assert!(text.contains(&expected_title), "{text}");
    assert!(
        !text.contains(&format!("失败：{}", "很".repeat(61))),
        "{text}"
    );

    // 混合态：按计数（2 成功 / 1 失败）。
    let mut ok_a = ok.clone();
    ok_a.id = 4;
    let mut ok_b = ok.clone();
    ok_b.id = 5;
    let mut failed_b = failed.clone();
    failed_b.id = 6;
    failed_b.result.as_mut().unwrap().note = "没跳成".to_string();
    let text = text_of(&interaction_card_messages(&[ok_a, ok_b, failed_b])[0]);
    assert!(
        text.contains("对第 5 步做了 3 个调度动作 · 2 成功 / 1 失败"),
        "{text}"
    );
}

#[test]
fn scheduling_result_is_carried_in_the_card_entry() {
    // 调度动作的卡片带最终结果：受理中 / 成了带结果一句 / 没成带原因（调度动作带结果的口径）。
    let mut action = record(
        1,
        InteractionDirection::ToExecutor,
        InteractionKind::Tool,
        "scheduling",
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
            "dispatch",
            Some(3),
            Some("codex"),
            "派活（第 3 步）",
            100,
        ),
        record(
            2,
            InteractionDirection::None,
            InteractionKind::Other,
            "review",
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
    assert_eq!(
        docs[0]["title"], "给 codex 发送了一条消息（第 3 步） · 派活",
        "看板的卡片标题与会话里同一份（带分类）"
    );
    assert_eq!(docs[0]["entries"][0]["stepNo"], 3);
    assert_eq!(docs[0]["entries"][0]["content"], "内容 1");
    assert_eq!(docs[1]["direction"], "none");
    assert_eq!(docs[1]["kind"], "other");
    assert_eq!(
        docs[1]["title"], "复核第 3 步：通过",
        "标题已含「复核」不重复标"
    );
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
        "给 codex 发送了一条消息（第 2 步） · 派活"
    );
}
