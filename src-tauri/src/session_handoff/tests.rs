//! 聚合会话的动作与读法：对照需求6 测试清单 B01-CU-1 ~ B01-CU-9（单测与守卫那一层）。
//!
//! 原生会话用一个假的读取器（内存里按「智能体 + 会话号」存消息），库、记录文件都落在临时目录。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use crate::session_handoff::model::{ERR_HANDOFF_UNUSABLE, HandoffOrigin};
use crate::session_handoff::service::{
    ConversationSwitch, HandoffContext, StepSwitch, augment_session_list, earlier_messages, for_step,
    switch_conversation, switch_step, view,
};
use crate::session_handoff::store::HandoffStore;
use crate::session::{ContentBlock, Message, Session};

const PROJECT: &str = "D:/work/alpha";
const ENCODED: &str = "--D--work--alpha--";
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
    }
}

fn with_handoff_marker(text_message: &str) -> Message {
    text(
        "user",
        &format!("{text_message}\n\n{}接力说明\n{}", crate::agent::internal_prompts::HANDOFF_OPEN, crate::agent::internal_prompts::HANDOFF_CLOSE),
    )
}

impl Fixture {
    fn new(sessions: &[(&str, &str, Vec<Message>)]) -> Fixture {
        let dir = tempfile::tempdir().expect("临时目录");
        let store = HandoffStore::open(dir.path().join("session-handoffs.db")).expect("打开库");
        let map: Sessions = sessions
            .iter()
            .map(|(agent, key, messages)| ((agent.to_string(), key.to_string()), Some(messages.clone())))
            .collect();
        Fixture {
            store,
            _dir: dir,
            sessions: Arc::new(Mutex::new(map)),
            fail: Arc::new(Mutex::new(Vec::new())),
        }
    }

    /// 一套上下文：假的读取器、显示名、记录目录都归它所有（`HandoffContext` 只是借它们）。
    fn context(&self, dir: &Path, labels: HashMap<String, String>) -> Cx {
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
            label,
            dir: dir.join("handoffs"),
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

/// 活得久的上下文：读取器和显示名是它自己的，`HandoffContext` 只是借。
struct Cx {
    store: HandoffStore,
    read: Box<dyn Fn(&str, &str, &str) -> Result<Vec<Message>, String> + Send + Sync>,
    label: Box<dyn Fn(&str) -> String + Send + Sync>,
    dir: PathBuf,
}

impl Cx {
    fn context(&self) -> HandoffContext<'_> {
        HandoffContext {
            store: &self.store,
            read: &*self.read,
            label: &*self.label,
            handoffs_dir: &self.dir,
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

fn switch<'a>(handoff_id: Option<&'a str>, agent_id: &'a str, session_key: &'a str, target: &'a str) -> ConversationSwitch<'a> {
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
    let dir = tempfile::tempdir().expect("临时目录");
    let cx = fixture.context(dir.path(), labels());
    assert!(cx.store.list_all().expect("清单").is_empty());
    assert!(cx.store.current_for_session("a", "sa").expect("查").is_none());

    let mut rows = vec![native_row("sa", a_history()), native_row("other", vec![text("user", "别的会话")])];
    let before: Vec<usize> = rows.iter().map(|row| row.messages.len()).collect();
    augment_session_list(&cx.context(), "a", &mut rows, &HashMap::new()).expect("列表");
    assert_eq!(
        rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
        ["sa", "other"],
        "原样"
    );
    assert_eq!(rows.iter().map(|row| row.messages.len()).collect::<Vec<_>>(), before);
    assert_eq!(rows[0].display_name.as_deref(), Some("原生标题 sa"));
}

/// B01-CU-2：第一次切换建聚合——两段（第一段带着结束时刻；第二段会话号待定），当前智能体 = 目标；
/// 记录文件落在 handoffs/；内部提示词登记在第二段上（只登记，没发送）。
#[test]
fn b01_cu_2_first_switch_creates_the_aggregate() {
    let fixture = Fixture::new(&[("a", "sa", a_history())]);
    let dir = tempfile::tempdir().expect("临时目录");
    let cx = fixture.context(dir.path(), labels());
    let session = switch_conversation(&cx.context(), &switch(None, "a", "sa", "b")).expect("切换");

    assert_eq!(session.segments.len(), 2);
    assert_eq!(session.current_agent_id, "b");
    assert_eq!(session.title, "登录功能");
    assert_eq!(session.origin, HandoffOrigin::Conversation);
    let first = &session.segments[0];
    assert_eq!((first.agent_id.as_str(), first.session_key.as_str()), ("a", "sa"));
    assert_eq!((first.end_at, first.end_index), (Some(NOW), Some(4)), "第一段带着结束时刻");
    assert!(!first.pending && first.handoff_text.is_none());
    let second = &session.segments[1];
    assert!(second.pending, "新一段的会话号待定（临时键）");
    assert!(second.session_key.starts_with("pending-"));
    assert!(second.handoff_pending, "登记了：新一段第一条发出的消息要带内部提示词");
    assert_eq!(second.switched_from.as_deref(), Some("a"));
    assert_eq!(second.end_at, None);

    let handoff = second.handoff_text.as_deref().expect("内部提示词");
    assert!(handoff.contains("1. 帮我做登录页") && handoff.contains("2. 继续"), "用户的话逐字：{handoff}");
    assert!(handoff.contains("- 我先看了目录结构"), "回答摘要：{handoff}");
    assert!(handoff.contains("Claude Code"), "从哪家切过来");

    let record_path = second.record_path.as_deref().expect("记录文件路径");
    assert!(record_path.contains("handoffs"), "{record_path}");
    assert!(Path::new(record_path).is_file(), "文件真的写出来了");
    let on_disk = std::fs::read_to_string(record_path).expect("读记录");
    assert!(on_disk.starts_with("# 登录功能"));
    assert!(on_disk.contains("## Claude Code"));
    assert_eq!(second.record_chars, Some(on_disk.chars().count()));
    assert!(handoff.contains(&record_path.replace('\\', "/")) || handoff.contains(record_path), "路径写进了内部提示词");
    assert!(handoff.contains(&format!("约 {} 字", on_disk.chars().count())));

    // 第一次切换时选了和现在相同的智能体：不算，也不新建聚合会话。
    let error = switch_conversation(&cx.context(), &switch(None, "x", "sx", "x")).expect_err("同一个智能体");
    assert!(error.starts_with(ERR_HANDOFF_UNUSABLE), "{error}");
    assert_eq!(cx.store.list_all().expect("清单").len(), 1);
    // 在已经结束的那一段上（「在它里面查看原始会话」那一页）再切：不从这里切（见 switching_from_a_finished_segment_is_refused）。
    let error = switch_conversation(&cx.context(), &switch(None, "a", "sa", "c")).expect_err("已经结束的一段");
    assert!(error.contains("已经结束的一段"), "{error}");
    assert_eq!(cx.store.list_all().expect("清单").len(), 1);
}

/// B01-CU-3：再切与切回——切到 C 加第三段；切回 A 接着 A 原来那段（同一个原生会话号、下标接着算），
/// 新一段要带的内部提示词换成「中间发生了什么」的。
#[test]
fn b01_cu_3_switch_again_and_switch_back() {
    let fixture = Fixture::new(&[("a", "sa", a_history())]);
    let dir = tempfile::tempdir().expect("临时目录");
    let cx = fixture.context(dir.path(), labels());
    let session = switch_conversation(&cx.context(), &switch(None, "a", "sa", "b")).expect("切换");

    // B 发了消息：真实会话号解析出来，消息落在它自己的会话里。
    let pending_key = session.segments[1].session_key.clone();
    fixture.put("b", "sb", vec![with_handoff_marker("接着做注册页"), text("assistant", "注册页做完了")]);
    fixture
        .store
        .resolve_key("b", &pending_key, "sb")
        .expect("换会话号");
    fixture.store.take_handoff("b", "sb").expect("取");

    // 切到 C：加第三段，前两段都收尾。
    let session = switch_conversation(&cx.context(), &switch(Some(&session.id), "b", "sb", "c")).expect("切换");
    assert_eq!(session.segments.len(), 3);
    assert_eq!(session.segments[1].end_index, Some(2), "B 那一段收尾");
    assert_eq!(session.segments[1].handoff_pending, false, "第一条发出去时就清了");
    assert_eq!(session.segments[1].carried_user_ordinal, Some(0), "B 的第一条用户消息带着内部提示词");
    let to_c = session.segments[2].handoff_text.as_deref().expect("给 C 的");
    assert!(to_c.contains("帮我做登录页") && to_c.contains("接着做注册页"), "两家的话都在：{to_c}");
    assert!(to_c.contains("- 注册页做完了"));

    // C 也发了消息，然后切回 A。
    let pending_key = session.segments[2].session_key.clone();
    fixture.put("c", "sc", vec![text("user", "换个做法"), text("assistant", "好")]);
    fixture.store.resolve_key("c", &pending_key, "sc").expect("换会话号");
    fixture.store.take_handoff("c", "sc").expect("取");
    let session = switch_conversation(&cx.context(), &switch(Some(&session.id), "c", "sc", "a")).expect("切回");
    assert_eq!(session.segments.len(), 4);
    assert_eq!(session.current_agent_id, "a");
    let back = &session.segments[3];
    assert_eq!((back.agent_id.as_str(), back.session_key.as_str()), ("a", "sa"), "接着 A 原来那段聊");
    assert!(!back.pending, "有原生会话号，不用临时键");
    assert_eq!(back.start_index, 4, "从 A 上一段结束的地方接着");
    assert_eq!(back.switched_from.as_deref(), Some("c"));
    let to_a = back.handoff_text.as_deref().expect("给 A 的");
    assert!(to_a.contains("你之前处理过这段对话"), "切回的说法：{to_a}");
    assert!(to_a.contains("接着做注册页") && to_a.contains("换个做法"), "中间发生的事：{to_a}");
    assert!(to_a.contains("注册页做完了"), "中间接手的回答摘要：{to_a}");
    assert!(!to_a.contains("帮我做登录页"), "A 自己做过的那段不再交给它");
    assert!(!to_a.contains("我先看了目录结构"));

    // 读：每一段的轮数算出来了；带过内部提示词的段算出挂在第几条用户消息上。
    let viewed = view(&cx.context(), &session.id).expect("读");
    let turns: Vec<Option<u32>> = viewed.segments.iter().map(|segment| segment.turns).collect();
    assert_eq!(turns, [Some(2), Some(1), Some(1), Some(0)]);
    assert_eq!(viewed.segments[3].carried_user_ordinal, None, "切回去这一段还没发消息");
}

/// B01-CU-4：列表归属——只在当前智能体名下出现一次；旧智能体名下不出现；反查找得到。
#[test]
fn b01_cu_4_session_list_ownership() {
    let fixture = Fixture::new(&[("a", "sa", a_history())]);
    let dir = tempfile::tempdir().expect("临时目录");
    let cx = fixture.context(dir.path(), labels());
    let session = switch_conversation(&cx.context(), &switch(None, "a", "sa", "b")).expect("切换");
    let pending_key = session.segments[1].session_key.clone();

    // A 名下：收进去的原生会话不再单列。
    let mut rows = vec![native_row("sa", a_history()), native_row("other", vec![])];
    augment_session_list(&cx.context(), "a", &mut rows, &HashMap::new()).expect("列表");
    assert_eq!(rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(), ["other"]);
    // B 名下：多出这一行（会话号还是临时键），标题是聚合会话的，消息是前面所有分段的。
    let mut rows: Vec<Session> = Vec::new();
    augment_session_list(&cx.context(), "b", &mut rows, &HashMap::new()).expect("列表");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, pending_key);
    assert_eq!(rows[0].display_name.as_deref(), Some("登录功能"));
    assert_eq!(rows[0].messages.len(), 4);
    // C 名下：没有。
    let mut rows: Vec<Session> = Vec::new();
    augment_session_list(&cx.context(), "c", &mut rows, &HashMap::new()).expect("列表");
    assert!(rows.is_empty());
    // 反查：从 A 的原生会话号找得到聚合会话。
    let found = cx.store.for_session("a", "sa").expect("反查").expect("有");
    assert_eq!(found.id, session.id);

    // B 的真实会话号出来了：B 名下列的是它自己的会话，消息 = 前面的段 + 它这一段；A 名下照旧没有。
    fixture.put("b", "sb", vec![with_handoff_marker("继续"), text("assistant", "好")]);
    fixture.store.resolve_key("b", &pending_key, "sb").expect("换会话号");
    let mut rows = vec![native_row("sb", vec![text("user", "继续"), text("assistant", "好")]), native_row("b-other", vec![])];
    augment_session_list(&cx.context(), "b", &mut rows, &HashMap::new()).expect("列表");
    assert_eq!(rows.len(), 2);
    let row = rows.iter().find(|row| row.id == "sb").expect("有");
    assert_eq!(row.display_name.as_deref(), Some("登录功能"), "标题一个");
    assert_eq!(row.messages.len(), 6, "跨段：A 的 4 条 + B 自己的 2 条");
    assert_eq!(row.agent_id.as_deref(), Some("b"));
    let mut rows = vec![native_row("sa", a_history())];
    augment_session_list(&cx.context(), "a", &mut rows, &HashMap::new()).expect("列表");
    assert!(rows.is_empty());
}

/// 聚合会话还没起名（切换的时候这条会话没有标题）：列表里不写空标题——当前一段还没发消息的那一行不带标题
///（侧栏按前面分段的消息起标题）；它自己的那一行原来叫什么还叫什么。
#[test]
fn blank_aggregate_title_never_blanks_a_row_title() {
    let fixture = Fixture::new(&[("a", "sa", a_history())]);
    let dir = tempfile::tempdir().expect("临时目录");
    let cx = fixture.context(dir.path(), labels());
    let mut request = switch(None, "a", "sa", "b");
    request.title = Some("   ");
    let session = switch_conversation(&cx.context(), &request).expect("切换");
    assert!(session.title.trim().is_empty(), "聚合会话没有标题");

    let mut rows: Vec<Session> = Vec::new();
    augment_session_list(&cx.context(), "b", &mut rows, &HashMap::new()).expect("列表");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].display_name, None, "不写空标题");
    assert_eq!(rows[0].messages.len(), 4, "消息还是前面所有分段的");

    let pending_key = session.segments[1].session_key.clone();
    fixture.put("b", "sb", vec![text("user", "继续")]);
    fixture.store.resolve_key("b", &pending_key, "sb").expect("换会话号");
    let mut rows = vec![native_row("sb", vec![text("user", "继续")])];
    augment_session_list(&cx.context(), "b", &mut rows, &HashMap::new()).expect("列表");
    assert_eq!(rows[0].display_name.as_deref(), Some("原生标题 sb"), "空标题不盖掉原来的");
    assert_eq!(rows[0].messages.len(), 5);
}

/// 当前一段的会话号是在发送入口之外的路上解析出来的（库里还记着临时键）：再切的时候拿真实会话号来，
/// 就地认下来——这一段按真实号收尾、之后按真实号和临时键都找得到；当前一段的会话号已经定了的，换一个号仍然拒绝。
#[test]
fn a_real_key_for_a_pending_segment_is_adopted_in_place() {
    let fixture = Fixture::new(&[("a", "sa", a_history())]);
    let dir = tempfile::tempdir().expect("临时目录");
    let cx = fixture.context(dir.path(), labels());
    let session = switch_conversation(&cx.context(), &switch(None, "a", "sa", "b")).expect("切换");
    let pending_key = session.segments[1].session_key.clone();
    // B 发了消息、会话号出来了，但没有人告诉库（解析回调没跑到）。
    fixture.put("b", "sb", vec![with_handoff_marker("接着做注册页"), text("assistant", "注册页做完了")]);
    assert!(cx.store.for_session("b", "sb").expect("反查").is_none(), "这时按真实号还找不到");

    let session = switch_conversation(&cx.context(), &switch(Some(&session.id), "b", "sb", "c")).expect("拿真实会话号来切");
    assert_eq!(session.segments.len(), 3);
    let second = &session.segments[1];
    assert_eq!(
        (second.agent_id.as_str(), second.session_key.as_str(), second.pending),
        ("b", "sb", false),
        "B 那一段按真实号收了尾"
    );
    assert_eq!(second.end_index, Some(2));
    assert_eq!(cx.store.real_key("b", &pending_key).expect("别名"), "sb", "临时键从此认得出真实号");
    assert!(cx.store.for_session("b", &pending_key).expect("反查").is_some());
    // 给 C 的说明里有 B 那一段的话（B 的会话按真实号读得到）。
    assert!(session.segments[2].handoff_text.as_deref().unwrap_or_default().contains("接着做注册页"));

    // 当前一段（C）的会话号还没出来、拿来的却不是它的真实号而是别家的会话：智能体对不上，拒绝。
    let error = switch_conversation(&cx.context(), &switch(Some(&session.id), "a", "sa", "b")).expect_err("不是当前一段");
    assert!(error.contains("不是这个聚合会话的当前一段"), "{error}");
    // 当前一段的会话号已经定了（B 那一段是当前一段时），换一个号仍然拒绝：先切回 B。
    let session = switch_conversation(&cx.context(), &switch(Some(&session.id), "c", &session.segments[2].session_key, "b"))
        .expect("撤掉 C 的空段、切回 B");
    assert_eq!(session.segments.len(), 2, "C 一直没发消息：空段撤掉");
    let error = switch_conversation(&cx.context(), &switch(Some(&session.id), "b", "sb-other", "c")).expect_err("换了会话");
    assert!(error.contains("不是这个聚合会话的当前一段"), "{error}");
}

/// 「在它里面查看原始会话」打开的那一页（聚合会话里已经结束的一段）上又点切换：不从这里切、说清楚回哪儿切，
/// 也不新建第二个聚合会话；回到当前一段上切是照常的。
#[test]
fn switching_from_a_finished_segment_is_refused() {
    let fixture = Fixture::new(&[("a", "sa", a_history())]);
    let dir = tempfile::tempdir().expect("临时目录");
    let cx = fixture.context(dir.path(), labels());
    let session = switch_conversation(&cx.context(), &switch(None, "a", "sa", "b")).expect("切换");
    let error = switch_conversation(&cx.context(), &switch(None, "a", "sa", "c")).expect_err("已经结束的一段");
    assert!(error.contains("已经结束的一段") && error.contains("回到"), "{error}");
    assert_eq!(cx.store.list_all().expect("清单").len(), 1, "不新建第二个聚合会话");
    assert_eq!(cx.store.current_for_session("a", "sa").expect("反查").is_none(), true);
    // 回到当前一段（B 那一段）上切：照常加段（B 一直没发消息，它的空段撤掉：A、C 两段）。
    let session = switch_conversation(&cx.context(), &switch(Some(&session.id), "b", &session.segments[1].session_key, "c"))
        .expect("在当前一段上切");
    assert_eq!(session.segments.len(), 2);
    assert_eq!(session.current_agent_id, "c");
}

/// B01-CU-5：读聚合消息——按时间顺序拼接三段，每条带得出是哪个智能体；已结束的段可以单独取。
#[test]
fn b01_cu_5_reading_the_aggregate() {
    let fixture = Fixture::new(&[("a", "sa", a_history())]);
    let dir = tempfile::tempdir().expect("临时目录");
    let cx = fixture.context(dir.path(), labels());
    let session = switch_conversation(&cx.context(), &switch(None, "a", "sa", "b")).expect("切换");
    let key_b = session.segments[1].session_key.clone();
    fixture.put("b", "sb", vec![text("user", "B 的话"), text("assistant", "B 的回")]);
    fixture.store.resolve_key("b", &key_b, "sb").expect("换会话号");
    let session = switch_conversation(&cx.context(), &switch(Some(&session.id), "b", "sb", "c")).expect("切换");

    let parts = earlier_messages(&cx.context(), &session.id).expect("读分段");
    assert_eq!(parts.len(), 2, "当前一段不在里面（它由会话页照常读）");
    assert_eq!(parts.iter().map(|part| part.index).collect::<Vec<_>>(), [0, 1]);
    assert_eq!(parts.iter().map(|part| part.agent_id.as_str()).collect::<Vec<_>>(), ["a", "b"]);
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

/// B01-CU-6：记录文件导出——两段、带工具调用；内部说明全部剥掉；开头写明来源与规模。
#[test]
fn b01_cu_6_record_file_of_the_whole_aggregate() {
    let mut history = vec![text("user", "看看这个\n\n<JISHU-MEMORY-GUIDE>\n内部说明\n</JISHU-MEMORY-GUIDE>")];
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
    });
    history.push(text("assistant", "跑完了"));
    let fixture = Fixture::new(&[("a", "sa", history)]);
    let dir = tempfile::tempdir().expect("临时目录");
    let cx = fixture.context(dir.path(), labels());
    let session = switch_conversation(&cx.context(), &switch(None, "a", "sa", "b")).expect("切换");
    let path = session.segments[1].record_path.as_deref().expect("记录文件");
    let md = std::fs::read_to_string(path).expect("读记录");
    assert!(md.contains("· 1 段 · 3 条消息 · 1 轮"), "{md}");
    assert!(md.contains("Claude Code 3 条"));
    assert!(md.contains("## Claude Code · "));
    assert!(md.contains("> 工具：bash — npm test"));
    assert!(!md.contains("JISHU-MEMORY-GUIDE"), "内部说明剥掉");
}

/// B01-CU-8：内部提示词降级——原会话读不到 / 为空：照样生成并写明读不到；切换照常完成。
#[test]
fn b01_cu_8_degrades_when_history_cannot_be_read() {
    // 读不到。
    let fixture = Fixture::new(&[]);
    let dir = tempfile::tempdir().expect("临时目录");
    let cx = fixture.context(dir.path(), labels());
    fixture.fail_to_read("a", "sa");
    let session = switch_conversation(&cx.context(), &switch(None, "a", "sa", "b")).expect("读不到也照常切换");
    let second = &session.segments[1];
    assert!(second.handoff_pending);
    let handoff = second.handoff_text.as_deref().expect("照样生成");
    assert!(handoff.contains("前面的会话没读出来"), "{handoff}");
    assert!(second.record_path.is_none(), "没有记录文件");
    assert!(!dir.path().join("handoffs").join(format!("{}-1.md", session.id)).exists());

    // 为空。
    let fixture = Fixture::new(&[("a", "empty", vec![])]);
    let dir = tempfile::tempdir().expect("临时目录");
    let cx = fixture.context(dir.path(), labels());
    let session = switch_conversation(&cx.context(), &switch(None, "a", "empty", "b")).expect("空会话也照常切换");
    let handoff = session.segments[1].handoff_text.as_deref().expect("照样生成");
    assert!(handoff.contains("这一刻之前用户还没说过话"), "{handoff}");
    assert!(handoff.contains("它没有留下文字回复"));
    assert!(session.segments[1].record_path.is_some());
}

/// 切走了却一直没发消息就又切走：那一段没有内容，不留空段；切回原来那家 = 没变化。
#[test]
fn switching_away_without_sending_leaves_no_empty_segment() {
    let fixture = Fixture::new(&[("a", "sa", a_history())]);
    let dir = tempfile::tempdir().expect("临时目录");
    let cx = fixture.context(dir.path(), labels());
    let session = switch_conversation(&cx.context(), &switch(None, "a", "sa", "b")).expect("切换");
    // B 一直没发消息，又切到 C：B 那一段撤掉，当前一段（A）收尾的事实不变。
    let session = switch_conversation(&cx.context(), &switch(Some(&session.id), "b", &session.segments[1].session_key, "c"))
        .expect("切换");
    assert_eq!(session.segments.len(), 2, "B 的空段不留");
    assert_eq!(session.segments[1].agent_id, "c");
    assert_eq!(session.segments[1].switched_from.as_deref(), Some("a"), "从 A 切过来");
    assert_eq!(session.current_agent_id, "c");

    // C 也一直没发消息，又切回 A：C 的空段撤掉，当前一段回到 A——没变化。
    let session = switch_conversation(&cx.context(), &switch(Some(&session.id), "c", &session.segments[1].session_key, "a"))
        .expect("切回原来那家");
    assert_eq!(session.segments.len(), 1);
    assert_eq!(session.current_agent_id, "a");
    assert!(session.current().is_some_and(|segment| segment.session_key == "sa" && segment.end_at.is_some()));

    let mut rows: Vec<Session> = Vec::new();
    augment_session_list(&cx.context(), "b", &mut rows, &HashMap::new()).expect("列表");
    assert!(rows.is_empty(), "B 名下没有留下空行");
}

/// 任务的某一步换人重做（H12 / H13）：在步骤会话上切段，来源是这一步；执行历史只增不改；
/// 这一步还没有会话时没有什么可交接的。
#[test]
fn step_redo_switches_on_the_step_session() {
    let fixture = Fixture::new(&[("a", "step-sa", a_history())]);
    let dir = tempfile::tempdir().expect("临时目录");
    let cx = fixture.context(dir.path(), labels());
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
    let session = switch_step(&cx.context(), &step("a", "step-sa", "b")).expect("换人重做").expect("有聚合会话");
    assert_eq!(session.origin, HandoffOrigin::Step { task_id: "task-1".into(), step_id: "step-1".into() });
    assert_eq!(session.segments.len(), 2);
    assert_eq!(session.segments[0].status.as_deref(), Some("completed"), "执行历史：A 那一段怎么收场的");
    assert_eq!(session.segments[0].result_summary.as_deref(), Some("写完了接口，没处理异常"));
    assert!(session.segments[1].pending && session.segments[1].handoff_pending);
    let handoff = session.segments[1].handoff_text.as_deref().expect("内部提示词");
    assert!(handoff.contains("【任务目标】\n把登录做完"));
    assert!(handoff.contains("【这一步的指令】\n重写登录接口，错误处理要细"));
    assert!(handoff.contains("【用户对上一次执行不满意的地方】\n错误处理太粗"));
    assert!(handoff.contains("写完了接口，没处理异常"), "产出摘要");
    assert!(handoff.contains("- 做完了，改了 login.tsx"), "A 回答的摘要");
    assert!(!handoff.contains("1. 帮我做登录页"), "任务重做不带「用户说过的话」那一段");

    // 这一步还没有会话、也没换过人：没有可交接的。
    assert!(switch_step(&cx.context(), &StepSwitch {
        step_id: "step-none",
        session_key: "",
        ..step("a", "", "b")
    })
    .expect("不报错")
    .is_none());
    assert!(for_step(&cx.context(), "step-1").expect("执行历史").is_some());
    assert_eq!(for_step(&cx.context(), "step-1").expect("有").expect("有").segments.len(), 2, "执行历史只增不改");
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
    });
    let fixture = Fixture::new(&[("a", "sa", history)]);
    let dir = tempfile::tempdir().expect("临时目录");
    let cx = fixture.context(dir.path(), labels());
    let session = switch_conversation(&cx.context(), &switch(None, "a", "sa", "b")).expect("切换");
    let handoff = session.segments[1].handoff_text.as_deref().expect("内部提示词");
    // 用户的话按看得见的那份连续编号（它是第 3 条），注入的那一块不在里面。
    assert!(handoff.contains("3. 继续") && !handoff.contains("4. "), "剥掉注入块之后只剩用户的话：{handoff}");
    assert!(!handoff.contains("秘密的内部说明"));
    assert_eq!(session.segments[0].end_index, Some(5));
}
