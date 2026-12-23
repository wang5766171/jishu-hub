//! 聚合会话的动作与读法：对照 B01-CU-1 ~ B01-CU-9（单测与守卫那一层）。
//!
//! 原生会话用一个假的读取器（内存里按「智能体 + 会话号」存消息），库落在临时目录；「一个原生会话的
//! 记录在磁盘的什么地方」也用假的答法（D16 乙：a / b 两家是「一个会话一个文件」，c 那家是
//! 「所有会话在一个库里」，还没发过消息的临时键答「没有」）。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use crate::agent::SessionRecordLocation;
use crate::session::{ContentBlock, Message, Session};
use crate::session_handoff::model::{HandoffOrigin, ERR_HANDOFF_UNUSABLE};
use crate::session_handoff::service::{
    augment_session_list, earlier_messages, for_step, switch_conversation, switch_step, view,
    ConversationSwitch, HandoffContext, StepSwitch,
};
use crate::session_handoff::store::HandoffStore;

const PROJECT: &str = "D:/work/alpha";
const ENCODED: &str = "--D--work--alpha--";
/// 第二个项目（R1-02：聚合会话只属于一个项目，别家的列表里不串）。
const ENCODED_OTHER: &str = "--D--work--beta--";
const NOW: i64 = 1_767_225_600_000;

/// 假的原生会话：(智能体, 会话号) → 原始消息；`None` = 读的时候报错。
type Sessions = HashMap<(String, String), Option<Vec<Message>>>;

struct Fixture {
    store: HandoffStore,
    _dir: tempfile::TempDir,
    sessions: Arc<Mutex<Sessions>>,
    fail: Arc<Mutex<Vec<(String, String)>>>,
}

fn text(role: &str, text: &str) -> Message {
    Message {
        role: role.to_string(),
        content: vec![ContentBlock::Text {
            text: text.to_string(),
            tool_ids: Vec::new(),
        }],
        timestamp: Some(NOW - 60_000),
        unsent: None,
        provider: None,
        model: None,
        origin: None,
    }
}

fn with_handoff_marker(text_message: &str) -> Message {
    text(
        "user",
        &format!(
            "{text_message}\n\n{}接力说明\n{}",
            crate::agent::internal_prompts::HANDOFF_OPEN,
            crate::agent::internal_prompts::HANDOFF_CLOSE
        ),
    )
}

impl Fixture {
    fn new(sessions: &[(&str, &str, Vec<Message>)]) -> Fixture {
        let dir = tempfile::tempdir().expect("临时目录");
        let store = HandoffStore::open(dir.path().join("session-handoffs.db")).expect("打开库");
        let map: Sessions = sessions
            .iter()
            .map(|(agent, key, messages)| {
                ((agent.to_string(), key.to_string()), Some(messages.clone()))
            })
            .collect();
        Fixture {
            store,
            _dir: dir,
            sessions: Arc::new(Mutex::new(map)),
            fail: Arc::new(Mutex::new(Vec::new())),
        }
    }

    /// 一套上下文：假的读取器、假的「记录在哪」、显示名都归它自己（`HandoffContext` 只是借它们）。
    fn context(&self, labels: HashMap<String, String>) -> Cx {
        let sessions = Arc::clone(&self.sessions);
        let fail = Arc::clone(&self.fail);
        let read: Box<dyn Fn(&str, &str, &str) -> Result<Vec<Message>, String> + Send + Sync> =
            Box::new(move |agent_id, _encoded, session_key| {
                if fail
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .contains(&(agent_id.to_string(), session_key.to_string()))
                {
                    return Err(format!("会话文件读不出来：{session_key}"));
                }
                sessions
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .get(&(agent_id.to_string(), session_key.to_string()))
                    .cloned()
                    .flatten()
                    .ok_or_else(|| format!("没有这条会话：{agent_id} / {session_key}"))
            });
        let label: Box<dyn Fn(&str) -> String + Send + Sync> = Box::new(move |agent_id| {
            labels
                .get(agent_id)
                .cloned()
                .unwrap_or_else(|| agent_id.to_string())
        });
        Cx {
            store: self.store.clone(),
            read,
            locate: Box::new(locate),
            label,
        }
    }

    fn put(&self, agent: &str, key: &str, messages: Vec<Message>) {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert((agent.to_string(), key.to_string()), Some(messages));
    }

    fn fail_to_read(&self, agent: &str, key: &str) {
        self.fail
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push((agent.to_string(), key.to_string()));
    }
}

/// 活得久的上下文：读取器、「记录在哪」和显示名是它自己的，`HandoffContext` 只是借。
struct Cx {
    store: HandoffStore,
    read: Box<dyn Fn(&str, &str, &str) -> Result<Vec<Message>, String> + Send + Sync>,
    locate: Box<dyn Fn(&str, &str, &str) -> Option<SessionRecordLocation> + Send + Sync>,
    label: Box<dyn Fn(&str) -> String + Send + Sync>,
}

/// 假的「记录在哪」：临时键还没有记录；c 那家把所有会话放在一个库里；其余一家一个文件。
pub(crate) fn locate(
    agent_id: &str,
    _encoded: &str,
    session_key: &str,
) -> Option<SessionRecordLocation> {
    if session_key.starts_with("pending-") {
        return None;
    }
    if agent_id == "c" {
        return Some(SessionRecordLocation::Database {
            path: PathBuf::from("D:/records/opencode.db"),
            how_to_read: "message 表按 session_id 取".into(),
        });
    }
    Some(SessionRecordLocation::File(PathBuf::from(format!(
        "D:/records/{agent_id}-{session_key}.jsonl"
    ))))
}

impl Cx {
    fn context(&self) -> HandoffContext<'_> {
        HandoffContext {
            store: &self.store,
            read: &*self.read,
            locate: Some(&*self.locate),
            label: &*self.label,
            now: NOW,
        }
    }
}

fn labels() -> HashMap<String, String> {
    [("a", "Claude Code"), ("b", "Jishu Agent"), ("c", "Codex")]
        .into_iter()
        .map(|(id, label)| (id.to_string(), label.to_string()))
        .collect()
}

fn switch<'a>(
    handoff_id: Option<&'a str>,
    agent_id: &'a str,
    session_key: &'a str,
    target: &'a str,
) -> ConversationSwitch<'a> {
    ConversationSwitch {
        handoff_id,
        agent_id,
        session_key,
        target_agent_id: target,
        project_path: PROJECT,
        project_encoded: ENCODED,
        title: Some("登录功能"),
        reason: None,
    }
}

fn native_row(id: &str, messages: Vec<Message>) -> Session {
    Session {
        id: id.to_string(),
        path: std::path::PathBuf::from(PROJECT),
        messages,
        started_at: None,
        display_name: Some(format!("原生标题 {id}")),
        last_active: chrono::DateTime::from_timestamp_millis(NOW - 5_000),
        project_path: Some(PROJECT.to_string()),
        agent_id: None,
    }
}

fn a_history() -> Vec<Message> {
    vec![
        text("user", "帮我做登录页"),
        text("assistant", "我先看了目录结构"),
        text("user", "继续"),
        text("assistant", "做完了，改了 login.tsx"),
    ]
}

/// B01-CU-1：没切换就不聚合——库是空的，列表、反查、读消息和改动前一样。
#[test]
fn b01_cu_1_no_switch_no_aggregate() {
    let fixture = Fixture::new(&[("a", "sa", a_history())]);
    let cx = fixture.context(labels());
    assert!(cx.store.list_all().expect("清单").is_empty());
    assert!(cx
        .store
        .current_for_session("a", "sa")
        .expect("查")
        .is_none());

    let mut rows = vec![
        native_row("sa", a_history()),
        native_row("other", vec![text("user", "别的会话")]),
    ];
    let before: Vec<usize> = rows.iter().map(|row| row.messages.len()).collect();
    augment_session_list(&cx.context(), "a", ENCODED, &mut rows, &HashMap::new()).expect("列表");
    assert_eq!(
        rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
        ["sa", "other"],
        "原样"
    );
    assert_eq!(
        rows.iter()
            .map(|row| row.messages.len())
            .collect::<Vec<_>>(),
        before
    );
    assert_eq!(rows[0].display_name.as_deref(), Some("原生标题 sa"));
}

/// B01-CU-2：第一次切换建聚合——两段（第一段带着结束时刻；第二段会话号待定），当前智能体 = 目标；
/// 内部提示词登记在第二段上（只登记，没发送），里面带着接手之前那段原会话记录的路径（D16 乙：
/// hub 不再另抄一份全文）。
#[test]
fn b01_cu_2_first_switch_creates_the_aggregate() {
    let fixture = Fixture::new(&[("a", "sa", a_history())]);
    let cx = fixture.context(labels());
    let session = switch_conversation(&cx.context(), &switch(None, "a", "sa", "b")).expect("切换");

    assert_eq!(session.segments.len(), 2);
    assert_eq!(session.current_agent_id, "b");
    assert_eq!(session.title, "登录功能");
    assert_eq!(session.origin, HandoffOrigin::Conversation);
    let first = &session.segments[0];
    assert_eq!(
        (first.agent_id.as_str(), first.session_key.as_str()),
        ("a", "sa")
    );
    assert_eq!(
        (first.end_at, first.end_index),
        (Some(NOW), Some(4)),
        "第一段带着结束时刻"
    );
    assert!(!first.pending && first.handoff_text.is_none());
    let second = &session.segments[1];
    assert!(second.pending, "新一段的会话号待定（临时键）");
    assert!(second.session_key.starts_with("pending-"));
    assert!(
        second.handoff_pending,
        "登记了：新一段第一条发出的消息要带内部提示词"
    );
    assert_eq!(second.switched_from.as_deref(), Some("a"));
    assert_eq!(second.end_at, None);

    let handoff = second.handoff_text.as_deref().expect("内部提示词");
    assert!(
        handoff.contains("1. 帮我做登录页") && handoff.contains("2. 继续"),
        "用户的话逐字：{handoff}"
    );
    assert!(
        handoff.contains("- 我先看了目录结构"),
        "回答摘要：{handoff}"
    );
    assert!(handoff.contains("Claude Code"), "从哪家切过来");

    // D16 乙：不另抄全文——库里没有记录文件，磁盘上也没有；接手的智能体拿到的是原会话记录自己的路径。
    assert!(
        second.record_path.is_none() && second.record_chars.is_none(),
        "不再写记录文件"
    );
    assert!(
        !fixture._dir.path().join("handoffs").exists(),
        "hub 数据目录下不该再出现记录文件的目录"
    );
    assert!(
        handoff.contains("- Claude Code：D:/records/a-sa.jsonl（JSONL，每行一条记录）"),
        "原会话记录的路径写进了内部提示词：{handoff}"
    );
    assert!(handoff.contains("【原会话文件】"), "{handoff}");

    // 第一次切换时选了和现在相同的智能体：不算，也不新建聚合会话。
    let error = switch_conversation(&cx.context(), &switch(None, "x", "sx", "x"))
        .expect_err("同一个智能体");
    assert!(error.starts_with(ERR_HANDOFF_UNUSABLE), "{error}");
    assert_eq!(cx.store.list_all().expect("清单").len(), 1);
    // 在已经结束的那一段上（「在它里面查看原始会话」那一页）再切：不从这里切（见 switching_from_a_finished_segment_is_refused）。
    let error = switch_conversation(&cx.context(), &switch(None, "a", "sa", "c"))
        .expect_err("已经结束的一段");
    assert!(error.contains("已经结束的一段"), "{error}");
    assert_eq!(cx.store.list_all().expect("清单").len(), 1);
}

/// B01-CU-3：再切与切回——切到 C 加第三段；切回 A 接着 A 原来那段（同一个原生会话号、下标接着算），
/// 新一段要带的内部提示词换成「中间发生了什么」的。
#[test]
fn b01_cu_3_switch_again_and_switch_back() {
    let fixture = Fixture::new(&[("a", "sa", a_history())]);
    let cx = fixture.context(labels());
    let session = switch_conversation(&cx.context(), &switch(None, "a", "sa", "b")).expect("切换");

    // B 发了消息：真实会话号解析出来，消息落在它自己的会话里。
    let pending_key = session.segments[1].session_key.clone();
    fixture.put(
        "b",
        "sb",
        vec![
            with_handoff_marker("接着做注册页"),
            text("assistant", "注册页做完了"),
        ],
    );
    fixture
        .store
        .resolve_key("b", &pending_key, "sb")
        .expect("换会话号");
    fixture.store.take_handoff("b", "sb").expect("取");

    // 切到 C：加第三段，前两段都收尾。
    let session = switch_conversation(&cx.context(), &switch(Some(&session.id), "b", "sb", "c"))
        .expect("切换");
    assert_eq!(session.segments.len(), 3);
    assert_eq!(session.segments[1].end_index, Some(2), "B 那一段收尾");
    assert_eq!(
        session.segments[1].handoff_pending, false,
        "第一条发出去时就清了"
    );
    assert_eq!(
        session.segments[1].carried_user_ordinal,
        Some(0),
        "B 的第一条用户消息带着内部提示词"
    );
    let to_c = session.segments[2]
        .handoff_text
        .as_deref()
        .expect("给 C 的");
    assert!(
        to_c.contains("帮我做登录页") && to_c.contains("接着做注册页"),
        "两家的话都在：{to_c}"
    );
    assert!(to_c.contains("- 注册页做完了"));
    // D16 乙：接手之前每一段原会话记录的路径都给了，按先后、写着是哪家智能体的。
    let a_file = to_c
        .find("- Claude Code：D:/records/a-sa.jsonl（JSONL，每行一条记录）")
        .expect("A 那段的文件");
    let b_file = to_c
        .find("- Jishu Agent：D:/records/b-sb.jsonl（JSONL，每行一条记录）")
        .expect("B 那段的文件");
    assert!(a_file < b_file, "按先后：{to_c}");

    // C 也发了消息，然后切回 A。
    let pending_key = session.segments[2].session_key.clone();
    fixture.put(
        "c",
        "sc",
        vec![text("user", "换个做法"), text("assistant", "好")],
    );
    fixture
        .store
        .resolve_key("c", &pending_key, "sc")
        .expect("换会话号");
    fixture.store.take_handoff("c", "sc").expect("取");
    let session = switch_conversation(&cx.context(), &switch(Some(&session.id), "c", "sc", "a"))
        .expect("切回");
    assert_eq!(session.segments.len(), 4);
    assert_eq!(session.current_agent_id, "a");
    let back = &session.segments[3];
    assert_eq!(
        (back.agent_id.as_str(), back.session_key.as_str()),
        ("a", "sa"),
        "接着 A 原来那段聊"
    );
    assert!(!back.pending, "有原生会话号，不用临时键");
    assert_eq!(back.start_index, 4, "从 A 上一段结束的地方接着");
    assert_eq!(back.switched_from.as_deref(), Some("c"));
    let to_a = back.handoff_text.as_deref().expect("给 A 的");
    assert!(to_a.contains("你之前处理过这段对话"), "切回的说法：{to_a}");
    assert!(
        to_a.contains("接着做注册页") && to_a.contains("换个做法"),
        "中间发生的事：{to_a}"
    );
    assert!(to_a.contains("注册页做完了"), "中间接手的回答摘要：{to_a}");
    assert!(!to_a.contains("帮我做登录页"), "A 自己做过的那段不再交给它");
    assert!(!to_a.contains("我先看了目录结构"));
    // D16 乙：切回时只给它「它不在的这段时间」那几段的路径——自己那段不列；存法不同的那家写库的路径和读法。
    assert!(
        !to_a.contains("a-sa.jsonl"),
        "A 自己的会话文件不再交给它：{to_a}"
    );
    let b_file = to_a
        .find("- Jishu Agent：D:/records/b-sb.jsonl（JSONL，每行一条记录）")
        .expect("B 那段的文件");
    let c_record = to_a
        .find("- Codex：D:/records/opencode.db（SQLite 数据库，这条会话的会话号 sc；message 表按 session_id 取）")
        .expect("C 那段的库");
    assert!(b_file < c_record, "按先后：{to_a}");

    // 读：每一段的轮数算出来了；带过内部提示词的段算出挂在第几条用户消息上。
    let viewed = view(&cx.context(), &session.id).expect("读");
    let turns: Vec<Option<u32>> = viewed
        .segments
        .iter()
        .map(|segment| segment.turns)
        .collect();
    assert_eq!(turns, [Some(2), Some(1), Some(1), Some(0)]);
    assert_eq!(
        viewed.segments[3].carried_user_ordinal, None,
        "切回去这一段还没发消息"
    );
}

/// B01-CU-4：列表归属——只在当前智能体名下出现一次；旧智能体名下不出现；反查找得到。
#[test]
fn b01_cu_4_session_list_ownership() {
    let fixture = Fixture::new(&[("a", "sa", a_history())]);
    let cx = fixture.context(labels());
    let session = switch_conversation(&cx.context(), &switch(None, "a", "sa", "b")).expect("切换");
    let pending_key = session.segments[1].session_key.clone();

    // A 名下：收进去的原生会话不再单列。
    let mut rows = vec![native_row("sa", a_history()), native_row("other", vec![])];
    augment_session_list(&cx.context(), "a", ENCODED, &mut rows, &HashMap::new()).expect("列表");
    assert_eq!(
        rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
        ["other"]
    );
    // B 名下：多出这一行（会话号还是临时键），标题是聚合会话的，消息是前面所有分段的。
    let mut rows: Vec<Session> = Vec::new();
    augment_session_list(&cx.context(), "b", ENCODED, &mut rows, &HashMap::new()).expect("列表");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, pending_key);
    assert_eq!(rows[0].display_name.as_deref(), Some("登录功能"));
    assert_eq!(rows[0].messages.len(), 4);
    // C 名下：没有。
    let mut rows: Vec<Session> = Vec::new();
    augment_session_list(&cx.context(), "c", ENCODED, &mut rows, &HashMap::new()).expect("列表");
    assert!(rows.is_empty());
    // 反查：从 A 的原生会话号找得到聚合会话。
    let found = cx.store.for_session("a", "sa").expect("反查").expect("有");
    assert_eq!(found.id, session.id);

    // B 的真实会话号出来了：B 名下列的是它自己的会话，消息 = 前面的段 + 它这一段；A 名下照旧没有。
    fixture.put(
        "b",
        "sb",
        vec![with_handoff_marker("继续"), text("assistant", "好")],
    );
    fixture
        .store
        .resolve_key("b", &pending_key, "sb")
        .expect("换会话号");
    let mut rows = vec![
        native_row("sb", vec![text("user", "继续"), text("assistant", "好")]),
        native_row("b-other", vec![]),
    ];
    augment_session_list(&cx.context(), "b", ENCODED, &mut rows, &HashMap::new()).expect("列表");
    assert_eq!(rows.len(), 2);
    let row = rows.iter().find(|row| row.id == "sb").expect("有");
    assert_eq!(row.display_name.as_deref(), Some("登录功能"), "标题一个");
    assert_eq!(row.messages.len(), 6, "跨段：A 的 4 条 + B 自己的 2 条");
    assert_eq!(row.agent_id.as_deref(), Some("b"));
    let mut rows = vec![native_row("sa", a_history())];
    augment_session_list(&cx.context(), "a", ENCODED, &mut rows, &HashMap::new()).expect("列表");
    assert!(rows.is_empty());
}

/// R1-02（评审修复）：刚切换、还没发消息的聚合会话（当前一段的会话号还是临时键）只列在
/// 「切换发生的那个项目」名下——同一家智能体在**别的项目**的列表里不出现；真实会话号出来之后
/// 那一行由适配器自己的清单给出，本来就只在正确的项目里。
#[test]
fn a_pending_aggregate_only_lists_in_its_own_project() {
    let fixture = Fixture::new(&[("a", "sa", a_history())]);
    let cx = fixture.context(labels());
    let session = switch_conversation(&cx.context(), &switch(None, "a", "sa", "b")).expect("切换");
    let pending_key = session.segments[1].session_key.clone();

    // 正在列的就是切换发生的这个项目：那一行在，消息是前面所有分段的。
    let mut rows: Vec<Session> = Vec::new();
    augment_session_list(&cx.context(), "b", ENCODED, &mut rows, &HashMap::new()).expect("列表");
    assert_eq!(rows.len(), 1, "本项目的列表里要有这一行");
    assert_eq!(rows[0].id, pending_key);
    assert_eq!(rows[0].project_path.as_deref(), Some(PROJECT));

    // 正在列的是这家智能体的另一个项目：不出现（修前串到所有项目）。
    let mut rows: Vec<Session> = Vec::new();
    augment_session_list(
        &cx.context(),
        "b",
        ENCODED_OTHER,
        &mut rows,
        &HashMap::new(),
    )
    .expect("列表");
    assert!(
        rows.is_empty(),
        "另一个项目的列表不该有这一行：{:?}",
        rows.iter().map(|row| &row.id).collect::<Vec<_>>()
    );

    // 真实会话号出来之后：仍只在正确的项目里；另一个项目照旧没有。
    fixture.put(
        "b",
        "sb",
        vec![text("user", "继续"), text("assistant", "好")],
    );
    fixture
        .store
        .resolve_key("b", &pending_key, "sb")
        .expect("换会话号");
    let mut rows = vec![native_row(
        "sb",
        vec![text("user", "继续"), text("assistant", "好")],
    )];
    augment_session_list(&cx.context(), "b", ENCODED, &mut rows, &HashMap::new()).expect("列表");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, "sb");
    let mut rows = vec![native_row(
        "other-p",
        vec![text("user", "别的项目自己的会话")],
    )];
    augment_session_list(
        &cx.context(),
        "b",
        ENCODED_OTHER,
        &mut rows,
        &HashMap::new(),
    )
    .expect("列表");
    assert_eq!(rows.len(), 1, "另一个项目自己的会话照常列");
    assert_eq!(rows[0].id, "other-p");
}

/// D5（评审修复）：聚合会话库出错只影响聚合这一层——`augment_session_list` 如实报错，
/// 但**不动**传进来的原生会话列表：命令层记一条日志后照常按原生列表列出，从没切换过的
/// 普通会话不受牵连（修前列表在出错前就被 drain 清空，且命令层把错误照原样上抛，整份列表没了）。
#[test]
fn a_broken_aggregate_store_leaves_the_native_list_alone() {
    let fixture = Fixture::new(&[("a", "sa", a_history())]);
    let cx = fixture.context(labels());
    switch_conversation(&cx.context(), &switch(None, "a", "sa", "b")).expect("先有一次切换");

    // 把聚合会话库写坏（模拟库文件损坏：非空但不是 SQLite 的文件读不出来）。
    // 要超过 100 字节：更短的文件 SQLite 按「空库」处理，就坏不起来了；WAL / SHM 一并清掉，
    // 留着的话 SQLite 会从 WAL 里把数据认回来。库在 Fixture 自己的临时目录里。
    let db = fixture._dir.path().join("session-handoffs.db");
    let garbage = "这真的不是一个数据库文件。".repeat(64);
    std::fs::write(&db, garbage.as_bytes()).expect("写坏库文件");
    let _ = std::fs::remove_file(fixture._dir.path().join("session-handoffs.db-wal"));
    let _ = std::fs::remove_file(fixture._dir.path().join("session-handoffs.db-shm"));

    let mut rows = vec![
        native_row("sa", a_history()),
        native_row("other", vec![text("user", "普通会话")]),
    ];
    let before: Vec<String> = rows.iter().map(|row| row.id.clone()).collect();
    let error = augment_session_list(&cx.context(), "a", ENCODED, &mut rows, &HashMap::new())
        .expect_err("库坏了应报错");
    assert!(!error.trim().is_empty());
    assert_eq!(
        rows.iter().map(|row| row.id.clone()).collect::<Vec<_>>(),
        before,
        "出错时原生列表原样，一条不少"
    );
}

/// 聚合会话还没起名（切换的时候这条会话没有标题）：列表里不写空标题——当前一段还没发消息的那一行不带标题
///（侧栏按前面分段的消息起标题）；它自己的那一行原来叫什么还叫什么。
#[test]
fn blank_aggregate_title_never_blanks_a_row_title() {
    let fixture = Fixture::new(&[("a", "sa", a_history())]);
    let cx = fixture.context(labels());
    let mut request = switch(None, "a", "sa", "b");
    request.title = Some("   ");
    let session = switch_conversation(&cx.context(), &request).expect("切换");
    assert!(session.title.trim().is_empty(), "聚合会话没有标题");

    let mut rows: Vec<Session> = Vec::new();
    augment_session_list(&cx.context(), "b", ENCODED, &mut rows, &HashMap::new()).expect("列表");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].display_name, None, "不写空标题");
    assert_eq!(rows[0].messages.len(), 4, "消息还是前面所有分段的");

    let pending_key = session.segments[1].session_key.clone();
    fixture.put("b", "sb", vec![text("user", "继续")]);
    fixture
        .store
        .resolve_key("b", &pending_key, "sb")
        .expect("换会话号");
    let mut rows = vec![native_row("sb", vec![text("user", "继续")])];
    augment_session_list(&cx.context(), "b", ENCODED, &mut rows, &HashMap::new()).expect("列表");
    assert_eq!(
        rows[0].display_name.as_deref(),
        Some("原生标题 sb"),
        "空标题不盖掉原来的"
    );
    assert_eq!(rows[0].messages.len(), 5);
}

/// 当前一段的会话号是在发送入口之外的路上解析出来的（库里还记着临时键）：再切的时候拿真实会话号来，
/// 就地认下来——这一段按真实号收尾、之后按真实号和临时键都找得到；当前一段的会话号已经定了的，换一个号仍然拒绝。
#[test]
fn a_real_key_for_a_pending_segment_is_adopted_in_place() {
    let fixture = Fixture::new(&[("a", "sa", a_history())]);
    let cx = fixture.context(labels());
    let session = switch_conversation(&cx.context(), &switch(None, "a", "sa", "b")).expect("切换");
    let pending_key = session.segments[1].session_key.clone();
    // B 发了消息、会话号出来了，但没有人告诉库（解析回调没跑到）。
    fixture.put(
        "b",
        "sb",
        vec![
            with_handoff_marker("接着做注册页"),
            text("assistant", "注册页做完了"),
        ],
    );
    assert!(
        cx.store.for_session("b", "sb").expect("反查").is_none(),
        "这时按真实号还找不到"
    );

    let session = switch_conversation(&cx.context(), &switch(Some(&session.id), "b", "sb", "c"))
        .expect("拿真实会话号来切");
    assert_eq!(session.segments.len(), 3);
    let second = &session.segments[1];
    assert_eq!(
        (
            second.agent_id.as_str(),
            second.session_key.as_str(),
            second.pending
        ),
        ("b", "sb", false),
        "B 那一段按真实号收了尾"
    );
    assert_eq!(second.end_index, Some(2));
    assert_eq!(
        cx.store.real_key("b", &pending_key).expect("别名"),
        "sb",
        "临时键从此认得出真实号"
    );
    assert!(cx
        .store
        .for_session("b", &pending_key)
        .expect("反查")
        .is_some());
    // 给 C 的说明里有 B 那一段的话（B 的会话按真实号读得到）。
    assert!(session.segments[2]
        .handoff_text
        .as_deref()
        .unwrap_or_default()
        .contains("接着做注册页"));

    // 当前一段（C）的会话号还没出来、拿来的却不是它的真实号而是别家的会话：智能体对不上，拒绝。
    let error = switch_conversation(&cx.context(), &switch(Some(&session.id), "a", "sa", "b"))
        .expect_err("不是当前一段");
    assert!(error.contains("不是这个聚合会话的当前一段"), "{error}");
    // 当前一段的会话号已经定了（B 那一段是当前一段时），换一个号仍然拒绝：先切回 B。
    let session = switch_conversation(
        &cx.context(),
        &switch(
            Some(&session.id),
            "c",
            &session.segments[2].session_key,
            "b",
        ),
    )
    .expect("撤掉 C 的空段、切回 B");
    assert_eq!(session.segments.len(), 2, "C 一直没发消息：空段撤掉");
    let error = switch_conversation(
        &cx.context(),
        &switch(Some(&session.id), "b", "sb-other", "c"),
    )
    .expect_err("换了会话");
    assert!(error.contains("不是这个聚合会话的当前一段"), "{error}");
}

/// 「在它里面查看原始会话」打开的那一页（聚合会话里已经结束的一段）上又点切换：不从这里切、说清楚回哪儿切，
/// 也不新建第二个聚合会话；回到当前一段上切是照常的。
#[test]
fn switching_from_a_finished_segment_is_refused() {
    let fixture = Fixture::new(&[("a", "sa", a_history())]);
    let cx = fixture.context(labels());
    let session = switch_conversation(&cx.context(), &switch(None, "a", "sa", "b")).expect("切换");
    let error = switch_conversation(&cx.context(), &switch(None, "a", "sa", "c"))
        .expect_err("已经结束的一段");
    assert!(
        error.contains("已经结束的一段") && error.contains("回到"),
        "{error}"
    );
    assert_eq!(
        cx.store.list_all().expect("清单").len(),
        1,
        "不新建第二个聚合会话"
    );
    assert_eq!(
        cx.store
            .current_for_session("a", "sa")
            .expect("反查")
            .is_none(),
        true
    );
    // 回到当前一段（B 那一段）上切：照常加段（B 一直没发消息，它的空段撤掉：A、C 两段）。
    let session = switch_conversation(
        &cx.context(),
        &switch(
            Some(&session.id),
            "b",
            &session.segments[1].session_key,
            "c",
        ),
    )
    .expect("在当前一段上切");
    assert_eq!(session.segments.len(), 2);
    assert_eq!(session.current_agent_id, "c");
}

/// B01-CU-5：读聚合消息——按时间顺序拼接三段，每条带得出是哪个智能体；已结束的段可以单独取。
#[test]
fn b01_cu_5_reading_the_aggregate() {
    let fixture = Fixture::new(&[("a", "sa", a_history())]);
    let cx = fixture.context(labels());
    let session = switch_conversation(&cx.context(), &switch(None, "a", "sa", "b")).expect("切换");
    let key_b = session.segments[1].session_key.clone();
    fixture.put(
        "b",
        "sb",
        vec![text("user", "B 的话"), text("assistant", "B 的回")],
    );
    fixture
        .store
        .resolve_key("b", &key_b, "sb")
        .expect("换会话号");
    let session = switch_conversation(&cx.context(), &switch(Some(&session.id), "b", "sb", "c"))
        .expect("切换");

    let parts = earlier_messages(&cx.context(), &session.id).expect("读分段");
    assert_eq!(parts.len(), 2, "当前一段不在里面（它由会话页照常读）");
    assert_eq!(
        parts.iter().map(|part| part.index).collect::<Vec<_>>(),
        [0, 1]
    );
    assert_eq!(
        parts
            .iter()
            .map(|part| part.agent_id.as_str())
            .collect::<Vec<_>>(),
        ["a", "b"]
    );
    assert_eq!(parts[0].messages.len(), 4);
    assert_eq!(parts[1].messages.len(), 2);
    // 整条按时间顺序：A 的 4 条、B 的 2 条，再接当前一段（会话页自己读的那一份）。
    let all: Vec<String> = parts
        .iter()
        .flat_map(|part| part.messages.iter())
        .map(|message| crate::session_handoff::model::user_text(message).to_string())
        .collect();
    assert_eq!(all.len(), 6);
    assert_eq!(all[0], "帮我做登录页");
    assert_eq!(all[3], "做完了，改了 login.tsx");
    assert_eq!(all[4], "B 的话");
}

/// D3（评审修复）：某一段读不出来时如实带出原因——不再静默回空（修前界面上那一组凭空
/// 消失，没有任何提示）。读得出来的段照旧。
#[test]
fn an_unreadable_segment_reports_why() {
    let fixture = Fixture::new(&[
        ("a", "sa", a_history()),
        (
            "b",
            "sb",
            vec![text("user", "B 的话"), text("assistant", "B 的回")],
        ),
    ]);
    let cx = fixture.context(labels());
    let session = switch_conversation(&cx.context(), &switch(None, "a", "sa", "b")).expect("切换");
    let key_b = session.segments[1].session_key.clone();
    fixture
        .store
        .resolve_key("b", &key_b, "sb")
        .expect("换会话号");
    let session = switch_conversation(&cx.context(), &switch(Some(&session.id), "b", "sb", "c"))
        .expect("再切");

    fixture.fail_to_read("a", "sa");
    let parts = earlier_messages(&cx.context(), &session.id).expect("读分段");
    let a = parts
        .iter()
        .find(|part| part.agent_id == "a")
        .expect("有 A 段");
    assert!(a.messages.is_empty(), "读不出来：没有消息");
    assert!(
        a.error
            .as_deref()
            .is_some_and(|error| error.contains("读不出来")),
        "带出原因（修前 error 字段不存在、原因被丢掉）：{:?}",
        a.error
    );
    let b = parts
        .iter()
        .find(|part| part.agent_id == "b")
        .expect("有 B 段");
    assert_eq!(b.messages.len(), 2, "读得出来的段不受牵连");
    assert_eq!(b.error, None, "读得出来的段没有原因");
}

/// B01-CU-6（D16 乙之后）：不再导出记录文件——带工具调用、带内部说明的一段对话，切换时磁盘上不写
/// 任何文件；接手的智能体拿到的是摘要（过程要点认得出那条工具调用、内部说明不在里面）和原会话记录
/// 自己的路径。
#[test]
fn b01_cu_6_no_record_file_only_the_path_of_the_original_record() {
    let mut history = vec![text(
        "user",
        "看看这个\n\n<JISHU-MEMORY-GUIDE>\n内部说明\n</JISHU-MEMORY-GUIDE>",
    )];
    history.push(Message {
        role: "assistant".into(),
        content: vec![ContentBlock::ToolUse {
            id: "t1".into(),
            name: "bash".into(),
            input: serde_json::json!({"command": "npm test"}),
            view: None,
        }],
        timestamp: None,
        unsent: None,
        provider: None,
        model: None,
        origin: None,
    });
    history.push(text("assistant", "跑完了"));
    let fixture = Fixture::new(&[("a", "sa", history)]);
    let cx = fixture.context(labels());
    let session = switch_conversation(&cx.context(), &switch(None, "a", "sa", "b")).expect("切换");
    let second = &session.segments[1];
    assert!(
        second.record_path.is_none() && second.record_chars.is_none(),
        "不再写记录文件"
    );
    assert!(
        !fixture._dir.path().join("handoffs").exists(),
        "磁盘上不再另抄一份全文"
    );
    let handoff = second.handoff_text.as_deref().expect("内部提示词");
    assert!(
        handoff.contains("命令：npm test"),
        "过程要点认得出那条工具调用：{handoff}"
    );
    assert!(
        !handoff.contains("JISHU-MEMORY-GUIDE") && !handoff.contains("内部说明"),
        "内部说明不进摘要：{handoff}"
    );
    assert!(
        handoff.contains("- Claude Code：D:/records/a-sa.jsonl（JSONL，每行一条记录）"),
        "给的是原会话记录自己的路径：{handoff}"
    );
}

/// B01-CU-8：内部提示词降级——原会话读不到 / 为空：照样生成并写明读不到；切换照常完成。
#[test]
fn b01_cu_8_degrades_when_history_cannot_be_read() {
    // 读不到。
    let fixture = Fixture::new(&[]);
    let cx = fixture.context(labels());
    fixture.fail_to_read("a", "sa");
    let session = switch_conversation(&cx.context(), &switch(None, "a", "sa", "b"))
        .expect("读不到也照常切换");
    let second = &session.segments[1];
    assert!(second.handoff_pending);
    let handoff = second.handoff_text.as_deref().expect("照样生成");
    assert!(handoff.contains("前面的会话没读出来"), "{handoff}");
    assert!(second.record_path.is_none(), "不写记录文件");
    assert!(
        !fixture._dir.path().join("handoffs").exists(),
        "磁盘上什么都没写"
    );

    // 为空。
    let fixture = Fixture::new(&[("a", "empty", vec![])]);
    let cx = fixture.context(labels());
    let session = switch_conversation(&cx.context(), &switch(None, "a", "empty", "b"))
        .expect("空会话也照常切换");
    let handoff = session.segments[1]
        .handoff_text
        .as_deref()
        .expect("照样生成");
    assert!(handoff.contains("这一刻之前用户还没说过话"), "{handoff}");
    assert!(handoff.contains("它没有留下文字回复"));
    assert!(session.segments[1].record_path.is_none(), "不写记录文件");
    assert!(
        handoff.contains("- Claude Code：D:/records/a-empty.jsonl（JSONL，每行一条记录）"),
        "空会话的原会话记录也指给接手的智能体：{handoff}"
    );
}

/// 切走了却一直没发消息就又切走：那一段没有内容，不留空段；切回原来那家 = 没变化。
#[test]
fn switching_away_without_sending_leaves_no_empty_segment() {
    let fixture = Fixture::new(&[("a", "sa", a_history())]);
    let cx = fixture.context(labels());
    let session = switch_conversation(&cx.context(), &switch(None, "a", "sa", "b")).expect("切换");
    // B 一直没发消息，又切到 C：B 那一段撤掉，当前一段（A）收尾的事实不变。
    let session = switch_conversation(
        &cx.context(),
        &switch(
            Some(&session.id),
            "b",
            &session.segments[1].session_key,
            "c",
        ),
    )
    .expect("切换");
    assert_eq!(session.segments.len(), 2, "B 的空段不留");
    assert_eq!(session.segments[1].agent_id, "c");
    assert_eq!(
        session.segments[1].switched_from.as_deref(),
        Some("a"),
        "从 A 切过来"
    );
    assert_eq!(session.current_agent_id, "c");

    // C 也一直没发消息，又切回 A：C 的空段撤掉，当前一段回到 A——没变化。
    let session = switch_conversation(
        &cx.context(),
        &switch(
            Some(&session.id),
            "c",
            &session.segments[1].session_key,
            "a",
        ),
    )
    .expect("切回原来那家");
    assert_eq!(session.segments.len(), 1);
    assert_eq!(session.current_agent_id, "a");
    assert!(session
        .current()
        .is_some_and(|segment| segment.session_key == "sa" && segment.end_at.is_some()));

    let mut rows: Vec<Session> = Vec::new();
    augment_session_list(&cx.context(), "b", ENCODED, &mut rows, &HashMap::new()).expect("列表");
    assert!(rows.is_empty(), "B 名下没有留下空行");
}

/// R1-04（评审修复）：说明卡的位置只认标记——原始消息里认不出标记就**不画卡**（None），
/// 不再「认不出就当第 1 条」兜底（修前真机上「切到 Claude Code 说明卡不画」就是用这个兜底
/// 盖住的：读取链把标记剥早了，消费端靠猜）。标记该在而没在是别处的错（R1-04 已把剥离挪回
/// 读取出口、通用加载器只解析不剥），不是在这里猜第 1 条的理由。
#[test]
fn a_segment_without_a_recognizable_marker_draws_no_card() {
    let fixture = Fixture::new(&[("a", "sa", a_history())]);
    let cx = fixture.context(labels());
    let session = switch_conversation(&cx.context(), &switch(None, "a", "sa", "b")).expect("切换");
    let pending_key = session.segments[1].session_key.clone();
    // B 发了消息、取走了内部提示词；它的原生会话读出来却没有标记（模拟剥早了的读取链）。
    fixture.put(
        "b",
        "sb",
        vec![
            text("user", "接着做注册页"),
            text("assistant", "注册页做完了"),
        ],
    );
    fixture
        .store
        .resolve_key("b", &pending_key, "sb")
        .expect("换会话号");
    fixture.store.take_handoff("b", "sb").expect("取走");

    let viewed = view(&cx.context(), &session.id).expect("读");
    let current = viewed.current().expect("有当前一段");
    assert!(
        current.handoff_text.is_some() && !current.handoff_pending,
        "这一段确实带过接力说明、也发出去了"
    );
    assert_eq!(
        current.carried_user_ordinal, None,
        "认不出标记：不画卡（修前兜底成 Some(0)，卡画在猜的位置上）"
    );
}

/// R1-05（评审修复）：切换进行中（正读着分段的原生会话——Open Code 的回落还会起子进程），
/// **发消息不被挡住**：读会话、问原会话记录在哪都在锁外，锁内只做「从库里重读 + 核对 + 写」。
/// 修前整个切换攥着全局写锁做文件 IO，而每条消息发送的开头（`take_handoff`）都要这把锁。
#[test]
fn sending_is_not_blocked_while_a_switch_is_reading() {
    let fixture = Fixture::new(&[("a", "sa", a_history())]);
    // 读取器停在通道上：切换卡在「读当前会话」这一步，直到我们放行。
    let (entered_tx, entered_rx) = std::sync::mpsc::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    // Receiver 不是 Sync：读取器可能在任意线程上被调，套上 Mutex。
    let entered_tx = std::sync::Mutex::new(entered_tx);
    let release_rx = std::sync::Mutex::new(release_rx);
    // 只挡第一次读（切换备料时要读好几次，放行后其余的照常走）。
    let blocking_left = Arc::new(std::sync::atomic::AtomicUsize::new(1));
    let sessions = Arc::clone(&fixture.sessions);
    let fail = Arc::clone(&fixture.fail);
    let read: Box<dyn Fn(&str, &str, &str) -> Result<Vec<Message>, String> + Send + Sync> =
        Box::new(move |agent_id, _encoded, session_key| {
            let _ = entered_tx
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .send(());
            // 第一次读挡住（swap 顺带把计数清零：usize 回绕会让后面的读误判成还要挡）。
            if blocking_left.swap(0, std::sync::atomic::Ordering::SeqCst) > 0 {
                let _ = release_rx.lock().unwrap_or_else(|e| e.into_inner()).recv();
            }
            if fail
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .contains(&(agent_id.to_string(), session_key.to_string()))
            {
                return Err(format!("会话文件读不出来：{session_key}"));
            }
            sessions
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&(agent_id.to_string(), session_key.to_string()))
                .cloned()
                .flatten()
                .ok_or_else(|| format!("没有这条会话：{agent_id} / {session_key}"))
        });
    let label: Box<dyn Fn(&str) -> String + Send + Sync> =
        Box::new(|agent_id| agent_id.to_string());
    let cx = Cx {
        store: fixture.store.clone(),
        read,
        locate: Box::new(locate),
        label,
    };
    let request = switch(None, "a", "sa", "b");
    let switcher = std::thread::spawn(move || switch_conversation(&cx.context(), &request));
    // 等切换真的进了读取器（第一次切换要先读当前会话）。
    entered_rx
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("切换应进入读会话这一步");

    // 这一刻别处发一条消息：取内部提示词要拿全局写锁——不该被切换的文件 IO 挡住。
    let store_for_send = fixture.store.clone();
    let (done_tx, done_rx) = std::sync::mpsc::channel();
    let sender = std::thread::spawn(move || {
        let _ = done_tx.send(store_for_send.take_handoff("a", "sa"));
    });
    let taken = done_rx.recv_timeout(std::time::Duration::from_secs(3));
    assert!(
        taken.is_ok(),
        "发消息取内部提示词没有被切换挡住（修前切换攥着写锁读会话，这里要等它读完）"
    );
    assert_eq!(
        taken.unwrap_or_else(|_| Err("没等到".into())),
        Ok(None),
        "这一刻还没有登记，取不到是正常的"
    );

    // 放行，切换收尾。
    let _ = release_tx.send(());
    let session = switcher.join().expect("切换线程").expect("切换完成");
    assert_eq!(session.segments.len(), 2);
    sender.join().expect("发送线程");
}

/// 任务的某一步换人重做（H12 / H13）：在步骤会话上切段，来源是这一步；执行历史只增不改；
/// 这一步还没有会话时没有什么可交接的。
#[test]
fn step_redo_switches_on_the_step_session() {
    let fixture = Fixture::new(&[("a", "step-sa", a_history())]);
    let cx = fixture.context(labels());
    fn step<'a>(from: &'a str, key: &'a str, to: &'a str) -> StepSwitch<'a> {
        StepSwitch {
            task_id: "task-1",
            step_id: "step-1",
            from_agent_id: from,
            session_key: key,
            to_agent_id: to,
            project_path: PROJECT,
            project_encoded: ENCODED,
            title: "第 1 步「写登录接口」",
            goal: "把登录做完",
            instruction: "重写登录接口，错误处理要细",
            reason: Some("错误处理太粗"),
            from_status: "completed",
            from_summary: Some("写完了接口，没处理异常"),
        }
    }
    let session = switch_step(&cx.context(), &step("a", "step-sa", "b"))
        .expect("换人重做")
        .expect("有聚合会话");
    assert_eq!(
        session.origin,
        HandoffOrigin::Step {
            task_id: "task-1".into(),
            step_id: "step-1".into()
        }
    );
    assert_eq!(session.segments.len(), 2);
    assert_eq!(
        session.segments[0].status.as_deref(),
        Some("completed"),
        "执行历史：A 那一段怎么收场的"
    );
    assert_eq!(
        session.segments[0].result_summary.as_deref(),
        Some("写完了接口，没处理异常")
    );
    assert!(session.segments[1].pending && session.segments[1].handoff_pending);
    let handoff = session.segments[1]
        .handoff_text
        .as_deref()
        .expect("内部提示词");
    assert!(handoff.contains("【任务目标】\n把登录做完"));
    assert!(handoff.contains("【这一步的指令】\n重写登录接口，错误处理要细"));
    assert!(handoff.contains("【用户对上一次执行不满意的地方】\n错误处理太粗"));
    assert!(handoff.contains("写完了接口，没处理异常"), "产出摘要");
    assert!(handoff.contains("- 做完了，改了 login.tsx"), "A 回答的摘要");
    assert!(
        !handoff.contains("1. 帮我做登录页"),
        "任务重做不带「用户说过的话」那一段"
    );

    // 这一步还没有会话、也没换过人：没有可交接的。
    assert!(switch_step(
        &cx.context(),
        &StepSwitch {
            step_id: "step-none",
            session_key: "",
            ..step("a", "", "b")
        }
    )
    .expect("不报错")
    .is_none());
    assert!(for_step(&cx.context(), "step-1")
        .expect("执行历史")
        .is_some());
    assert_eq!(
        for_step(&cx.context(), "step-1")
            .expect("有")
            .expect("有")
            .segments
            .len(),
        2,
        "执行历史只增不改"
    );
}

/// 给 A 的原生会话里被注入过的内部提示词：取材时已经剥掉，不会进摘要。
#[test]
fn injected_blocks_are_stripped_before_use() {
    let mut history = a_history();
    history.push(Message {
        role: "user".into(),
        content: vec![ContentBlock::Text {
            text: format!(
                "继续\n\n{}<JISHU-MEMORY-GUIDE>\n秘密的内部说明\n</JISHU-MEMORY-GUIDE>{}",
                crate::agent::internal_prompts::EQUIP_CATALOG_OPEN,
                crate::agent::internal_prompts::EQUIP_CATALOG_CLOSE
            ),
            tool_ids: Vec::new(),
        }],
        timestamp: None,
        unsent: None,
        provider: None,
        model: None,
        origin: None,
    });
    let fixture = Fixture::new(&[("a", "sa", history)]);
    let cx = fixture.context(labels());
    let session = switch_conversation(&cx.context(), &switch(None, "a", "sa", "b")).expect("切换");
    let handoff = session.segments[1]
        .handoff_text
        .as_deref()
        .expect("内部提示词");
    // 用户的话按看得见的那份连续编号（它是第 3 条），注入的那一块不在里面。
    assert!(
        handoff.contains("3. 继续") && !handoff.contains("4. "),
        "剥掉注入块之后只剩用户的话：{handoff}"
    );
    assert!(!handoff.contains("秘密的内部说明"));
    assert_eq!(session.segments[0].end_index, Some(5));
}
