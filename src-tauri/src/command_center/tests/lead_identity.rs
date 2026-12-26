//! v0.10.3 需求30：主会话消息身份元数据化（方案 B）——四个壳只读身份、不再各自猜。
//!
//! 用例号 R30-…：
//! - R30-1 任何轮次里的提问卡必到界面（按身份的视图逐种 kind 对照，扩自需求2 批次06 的 R2F-3）；
//! - R30-2 老会话文件（只有 `kind=` 的老标记、没有元数据）回放投影与改之前**逐字节一致**（夹具对照）；
//! - R30-3 直播：引擎问分派者的那一轮，身份从运行态读得回来（origin / kind / 请求号 / 任务号 / 轮次序号），
//!   人的轮次与不是主会话的会话各是什么；发出去的消息开头带结构化头，读盘读得回来；
//! - R30-4 读源码守卫：「壳只读身份」——事件门 / 回放投影 / 角标 / 等待回音 / 记忆取项目五处不再直接认
//!   标记字符串或 kind 字面，`<JISHU-LEAD-TURN` 的解析只有 identity.rs 一处；
//! - R30-5 身份 → 发出去的头 → 读盘 → 身份，一来一回不丢字段。

use super::support::*;
use crate::agent::internal_prompts;
use crate::agent::normalized::TurnEndReason;
use crate::command_center::identity::{
    engine_turn_header, lead_message_identity, parse_lead_turn_header, LeadIdentity, LeadKind,
    LeadOrigin,
};
use crate::command_center::model::*;
use crate::command_center::talk::project_lead_engine_turns;
use crate::command_center::EngineTurnView;
use crate::session::{ContentBlock, Message};

fn text_of(text: &str, role: &str) -> Message {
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

/// 引擎问分派者的全部九种轮次（`DispatcherTurn` 的 kind 字面）。
const ALL_ENGINE_KINDS: [&str; 9] = [
    DispatcherTurn::DISPATCH,
    DispatcherTurn::REPLAN,
    DispatcherTurn::BATCH,
    DispatcherTurn::REVIEW,
    DispatcherTurn::DECIDE,
    DispatcherTurn::RELAY,
    DispatcherTurn::ASK,
    DispatcherTurn::HANDLE,
    DispatcherTurn::REPLAN_CONFIRM,
];

/// R30-1：任何轮次里的提问卡必到界面——九种引擎轮次 × 提问卡全放行；机枢代送的与人在说话的轮次
/// 照常放行；藏着的轮次里其余事件照旧藏（需求2 批次06 的口径不变）。
#[test]
fn a_question_card_reaches_the_page_in_every_kind_of_turn() {
    let card = question_card("q", "用哪个", &[]);
    for kind in ALL_ENGINE_KINDS {
        let identity = LeadIdentity::engine(kind);
        assert!(
            identity.view().event_reaches_ui(false, &card),
            "{kind} 轮次里的提问卡必到界面"
        );
        assert!(identity.view().event_reaches_ui(true, &card), "{kind}");
    }
    for identity in [
        LeadIdentity::hub(LeadKind::Completion),
        LeadIdentity::hub(LeadKind::Stop),
        LeadIdentity::engine("手打的"),
    ] {
        if identity.is_engine_turn() && !identity.is_plan_turn() {
            // 不认识的 kind 照旧藏（回放与直播一致）；但提问卡仍放行。
            assert!(!identity.view().event_reaches_ui(false, &text_delta("x")));
            assert!(identity.view().event_reaches_ui(false, &card));
        } else {
            assert_eq!(identity.view(), EngineTurnView::NotEngine);
            assert!(identity.view().event_reaches_ui(false, &card));
        }
    }
}

/// 一份「老会话」的读盘消息（夹具 `fixtures/lead-identity/legacy-session.json`）：人机对话、dispatch 轮（含工具调用
/// 与结果、方案 JSON）、review 轮、压缩点、机枢代送的完成汇报与停下转告、无 kind 的手打标记、人再说话。
/// 没有任何元数据——标记是 v0.10.0 ~ 收口LM 之间引擎发的老写法（开头标记后没有 `>`，只有 `kind=`）。
fn legacy_session_messages() -> Vec<Message> {
    serde_json::from_str(include_str!("fixtures/lead-identity/legacy-session.json"))
        .expect("夹具是 Message 的 JSON")
}

fn adopted_record() -> serde_json::Value {
    serde_json::from_str(include_str!("fixtures/lead-identity/legacy-adopted.json"))
        .expect("夹具是 JSON")
}

/// R30-2：老会话文件（无元数据）回放投影与现在逐字节一致。期望值 `legacy-projection.json` 是改之前
/// （`aafa601a`，收口LM）对同一份输入跑 `project_lead_engine_turns(messages, &[adopted])` 的输出
/// （`serde_json::to_string_pretty`）；以后任何让这份输出变化的改动都该在这里红。
#[test]
fn a_legacy_session_file_projects_exactly_as_before() {
    let shown = project_lead_engine_turns(legacy_session_messages(), &[adopted_record()]);
    let actual = serde_json::to_string_pretty(&shown).expect("序列化");
    let expected = include_str!("fixtures/lead-identity/legacy-projection.json");
    assert_eq!(
        actual.replace("\r\n", "\n"),
        expected.replace("\r\n", "\n").trim_end(),
        "老会话的投影变了——身份化必须是零行为变化"
    );
    // 夹具本身盖住了老投影的几条规矩（需求26 / 需求2 前半 / 引擎轮次隐藏）：
    let shown = legacy_session_projection();
    assert_eq!(
        shown.len(),
        12,
        "17 条进、12 条出（引擎轮次整轮藏、方案换卡片）"
    );
    assert!(
        shown
            .iter()
            .any(|m| texts_of(m).iter().any(|t| t.starts_with("```jishu-plan"))),
        "落了地的方案换成卡片"
    );
    assert!(
        shown.iter().any(|m| m.content.iter().any(|b| matches!(b,
            ContentBlock::PhaseDivider { phase, .. } if phase == "compaction"))),
        "压缩点分隔线保留（需求26）"
    );
    let hidden = ["复核第 1 步", "手打的内部标记", "整轮藏着"];
    assert!(
        shown.iter().all(|m| !texts_of(m)
            .iter()
            .any(|t| hidden.iter().any(|needle| t.contains(needle)))),
        "review 轮与手打标记的轮次整轮不给人看"
    );
}

fn texts_of(message: &Message) -> Vec<String> {
    message
        .content
        .iter()
        .filter_map(|block| match block {
            ContentBlock::Text { text, .. } => Some(text.clone()),
            _ => None,
        })
        .collect()
}

fn legacy_session_projection() -> Vec<Message> {
    project_lead_engine_turns(legacy_session_messages(), &[adopted_record()])
}

/// 读盘身份：上面那份老会话里每条 user 消息的身份（老标记回落到 kind；机枢的两条按话术块认；人的 → None）。
#[test]
fn identities_of_a_legacy_file_come_from_the_old_markers() {
    let messages = legacy_session_messages();
    let identities: Vec<Option<LeadIdentity>> =
        messages.iter().map(lead_message_identity).collect();
    let user_at = |n: usize| identities[n].clone();
    assert_eq!(user_at(0), None, "人在说话：没有身份");
    let dispatch = user_at(4).expect("dispatch 轮");
    assert_eq!(dispatch.origin, LeadOrigin::Engine);
    assert_eq!(dispatch.kind, LeadKind::Dispatch);
    assert_eq!(
        (dispatch.request_id, dispatch.task_id),
        (None, None),
        "老文件没有元数据"
    );
    let review = user_at(6).expect("review 轮");
    assert_eq!(review.kind, LeadKind::Review);
    assert_eq!(review.view(), EngineTurnView::Hidden);
    assert_eq!(
        user_at(9).map(|id| id.origin),
        Some(LeadOrigin::Hub),
        "完成汇报是机枢落的"
    );
    assert_eq!(user_at(9).map(|id| id.kind), Some(LeadKind::Completion));
    assert_eq!(
        user_at(11).map(|id| id.kind),
        Some(LeadKind::Stop),
        "停下转告"
    );
    let hand_typed = user_at(12).expect("手打的标记也算引擎轮次");
    assert_eq!(hand_typed.origin, LeadOrigin::Engine);
    assert_eq!(hand_typed.kind, LeadKind::Unknown(String::new()));
    assert_eq!(user_at(14), None, "人再说话");
}

/// R30-5：身份 → 发出去的头 → 读盘 → 身份，一来一回不丢字段；头里的 `kind` 仍排在最前（老解析法认它）。
#[test]
fn an_identity_written_into_the_header_reads_back_whole() {
    let header = engine_turn_header(DispatcherTurn::HANDLE, 42, "task-007");
    assert!(header.starts_with(internal_prompts::LEAD_TURN_OPEN));
    assert!(header.starts_with(&format!(
        "{} kind=\"handle\" ",
        internal_prompts::LEAD_TURN_OPEN
    )));
    let message = text_of(&format!("{header}\n处置第 3 步"), "user");
    let identity = lead_message_identity(&message).expect("引擎轮次");
    assert_eq!(identity.origin, LeadOrigin::Engine);
    assert_eq!(identity.kind, LeadKind::Handle);
    assert_eq!(identity.request_id, Some(42));
    assert_eq!(identity.task_id.as_deref(), Some("task-007"));
    assert_eq!(identity.view(), EngineTurnView::Hidden);
    // 剥标记（会话标题用）与直播「不交用户消息」都还认这个头。
    assert!(internal_prompts::is_engine_turn(&message_content(&message)));
    let stripped = internal_prompts::strip_internal_prompts(&message_content(&message));
    assert!(!stripped.contains("JISHU-LEAD-TURN"), "{stripped}");
}

fn message_content(message: &Message) -> String {
    message
        .content
        .iter()
        .filter_map(|block| match block {
            ContentBlock::Text { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("")
}

/// 引擎问分派者的消息开头的头：改之前是 `<JISHU-LEAD-TURN kind="x"></JISHU-LEAD-TURN>`（没有 `>`、只有 kind）；
/// 改之后带 request / task。老会话文件两种都读得回来——夹具里的老写法就是前一程。
#[test]
fn the_header_parser_accepts_both_the_old_and_the_new_spelling() {
    let old = format!(
        "{} kind=\"review\"{}\n复核",
        internal_prompts::LEAD_TURN_OPEN,
        internal_prompts::LEAD_TURN_CLOSE
    );
    let identity = parse_lead_turn_header(&old).expect("老写法");
    assert_eq!(identity.kind, LeadKind::Review);
    assert_eq!(identity.request_id, None);
    assert_eq!(parse_lead_turn_header("复核"), None);
}

/// R30-3：直播——引擎问分派者的那一轮，身份从运行态读得回来；发出去的消息开头带结构化头，读盘读得回来。
#[tokio::test]
async fn the_live_turn_identity_is_read_back_from_the_runtime_and_written_into_the_message() {
    let h = Harness::new();
    h.launcher.script_handle(vec![None]);
    let (task, _, key) = h.start_single(Tier::ManualReview).await;
    let review = super::auto_handle::block_step(&h, &key).await;
    let review_key = h.dispatcher_key(review).await;
    // 复核轮：身份是引擎的 review，请求号与等回音的记录是同一个。
    let review_identity = h.svc.lead_turn_identity(&review_key).expect("复核轮有身份");
    assert_eq!(review_identity.origin, LeadOrigin::Engine);
    assert_eq!(review_identity.kind, LeadKind::Review);
    let (ask_seq, _) = h.svc.waiting_ask(&task.id).expect("等回音的记录");
    assert_eq!(review_identity.request_id, Some(ask_seq));
    assert_eq!(review_identity.task_id.as_deref(), Some(task.id.as_str()));
    assert!(review_identity.turn_seq.is_some(), "轮次序号读得回来");
    assert_eq!(review_identity.view(), EngineTurnView::Hidden);
    // 发出去的消息开头就是这份身份的头；剥掉标记之后的提示词与以前一样。
    let sent = h.dispatcher_send(review);
    let header = engine_turn_header(DispatcherTurn::REVIEW, ask_seq, &task.id);
    assert!(
        sent.message.starts_with(&header),
        "消息开头是结构化头：{}\n实际：{}",
        header,
        &sent.message[..sent.message.len().min(160)]
    );
    let read_back = parse_lead_turn_header(&sent.message).expect("读得回来");
    assert_eq!(read_back.origin, LeadOrigin::Engine);
    assert_eq!(read_back.kind, LeadKind::Review);
    assert_eq!(read_back.request_id, Some(ask_seq));
    assert_eq!(read_back.task_id.as_deref(), Some(task.id.as_str()));
    assert_eq!(
        strip_lead_marker(&sent.message),
        strip_lead_marker(&format!("{header}\n{}", strip_lead_marker(&sent.message))),
        "剥掉标记后的提示词不变"
    );

    h.push(
        &review_key,
        vec![
            text_event(super::auto_handle::BLOCKED_VERDICT),
            complete_event(),
        ],
    );
    until(|| h.handle_sends().len() == 1).await;
    let handle_key = h.handle_key(1).await;
    let handle_identity = h.svc.lead_turn_identity(&handle_key).expect("处置轮有身份");
    assert_eq!(handle_identity.kind, LeadKind::Handle);
    assert!(handle_identity.kind.asks_user(), "处置轮等用户答复");
    let sent = h.handle_sends()[0].clone();
    let read_back = parse_lead_turn_header(&sent.message).expect("读得回来");
    assert_eq!(read_back.kind, LeadKind::Handle);
    assert_eq!(read_back.task_id.as_deref(), Some(task.id.as_str()));
    assert!(
        read_back.request_id.is_some() && read_back.request_id != Some(ask_seq),
        "新一轮新的请求号"
    );

    // 主会话答完、这一轮收场：会话还是任务的主会话，但此刻没有引擎的轮次——身份是「人在说话」的那一种，
    // 记忆取项目照它拿任务号。
    h.push_through_gate(
        &handle_key,
        vec![
            text_delta(super::auto_handle::INSTRUCT),
            turn_complete(TurnEndReason::Complete),
        ],
    );
    h.settle().await;
    let idle = h
        .svc
        .lead_turn_identity(&handle_key)
        .expect("主会话有会话级身份");
    assert_eq!(idle.origin, LeadOrigin::User, "没有引擎轮次在跑");
    assert_eq!(idle.task_id.as_deref(), Some(task.id.as_str()));
    assert_eq!(idle.view(), EngineTurnView::NotEngine);
    assert_eq!(
        h.svc.engine_turn_view(&handle_key),
        EngineTurnView::NotEngine
    );
    // 执行者的会话不是主会话：没有身份。
    assert_eq!(h.svc.lead_turn_identity(&key), None);
    assert_eq!(h.svc.lead_turn_identity("not-tracked"), None);
    // 重启后运行态是空的：按档案认回来（仍是这个任务的主会话）。档案里的分派者会话号由真实运行时的
    // SessionResolved 落库（这里手工记，和 lead_memory.rs 的重启用例同款）。
    h.store
        .set_task_dispatcher_session(&task.id, &handle_key)
        .expect("记分派者会话号");
    let reopened = h.reopen();
    let after = reopened
        .svc
        .lead_session_identity(&handle_key)
        .await
        .expect("档案认得主会话");
    assert_eq!(after.origin, LeadOrigin::User);
    assert_eq!(after.kind, LeadKind::Talk);
    assert_eq!(after.task_id.as_deref(), Some(task.id.as_str()));
    assert_eq!(
        reopened.svc.lead_turn_identity(&handle_key),
        None,
        "运行态里的轮次级身份重启后是空的"
    );
}

/// 记忆取项目：按身份里的任务号取任务的项目集合（B4 的集合规则不变，见 lead_memory.rs）。
#[tokio::test]
async fn memory_projects_follow_the_identity_task() {
    let h = Harness::new();
    h.launcher.script_handle(vec![None]);
    let (task, _, _key) = h.start_single(Tier::ManualReview).await;
    let review = super::auto_handle::block_step(&h, &_key).await;
    let review_key = h.dispatcher_key(review).await;
    let identity = h.svc.lead_turn_identity(&review_key).expect("有身份");
    assert_eq!(identity.task_id.as_deref(), Some(task.id.as_str()));
    // 这条会话的记忆集合 = 按这个任务算出来的集合（这里只有一个步骤项目）。
    let projects = h.svc.lead_memory_projects_for(&review_key).await;
    let expected = crate::command_center::talk::lead_memory_projects(
        &task.project_scope,
        &h.steps(&task.id)
            .iter()
            .map(|s| s.project_path.clone())
            .collect::<Vec<_>>(),
    );
    assert_eq!(projects, expected);
    assert!(
        !projects.is_empty(),
        "主会话跑在分派者目录里，记忆按任务的项目取"
    );
}

/// R30-4 读源码守卫：壳只读身份。
#[test]
fn the_shells_read_the_identity_and_nothing_else() {
    /// 取一个函数 / 方法的源码：自由函数到行首的 `}` 为止，`impl` 里的方法到缩进 4 格的 `}` 为止。
    fn body_of<'a>(source: &'a str, signature: &str) -> &'a str {
        let start = source
            .find(signature)
            .unwrap_or_else(|| panic!("源码里找不到 {signature}"));
        let line_start = source[..start].rfind('\n').map_or(0, |at| at + 1);
        let indented = source[line_start..].starts_with([' ', '\t']);
        let end_marker = if indented { "\n    }\n" } else { "\n}\n" };
        let end = start
            + source[start..]
                .find(end_marker)
                .unwrap_or_else(|| panic!("{signature} 的收尾"));
        &source[start..end]
    }
    let read = |path: &str| {
        std::fs::read_to_string(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(path))
            .unwrap_or_else(|e| panic!("读不了 {path}：{e}"))
            .replace("\r\n", "\n")
    };

    // ① 事件门：视图从身份来，不再按 kind 字面判。
    let tracked = read("src/command_center/service/tracked.rs");
    let view = body_of(
        &tracked,
        "pub fn engine_turn_view(&self, session_key: &str) -> EngineTurnView",
    );
    assert!(view.contains("lead_turn_identity"), "{view}");
    assert!(
        !view.contains("asking_kind"),
        "事件门的视图不再按 kind 字面判：{view}"
    );
    assert!(!view.contains("is_plan_turn_kind"), "{view}");
    let identity_fn = body_of(
        &tracked,
        "pub fn lead_turn_identity(&self, session_key: &str)",
    );
    assert!(identity_fn.contains("LeadIdentity"), "{identity_fn}");
    // 出方案轮次的分隔线标题 / 公告 / 超时改口：都从身份来。
    let lead_session = read("src/command_center/service/lead_session.rs");
    let title = body_of(
        &lead_session,
        "pub fn plan_turn_title(&self, session_key: &str)",
    );
    assert!(
        title.contains("lead_turn_identity") && !title.contains("asking_kind"),
        "{title}"
    );
    let announcement = body_of(&lead_session, "pub fn take_plan_turn_announcement(");
    assert!(
        announcement.contains("LeadIdentity") && !announcement.contains("is_plan_turn_kind"),
        "{announcement}"
    );
    let plan_turn = read("src/command_center/plan_turn.rs");
    let retitle = body_of(&plan_turn, "pub fn take_plan_turn_retitle(");
    assert!(
        retitle.contains("LeadIdentity::engine(&pending.kind)"),
        "{retitle}"
    );
    // 记忆取项目：任务号从身份来（运行态 → 档案两级都在 lead_session_identity 里）。
    let memory = body_of(
        &lead_session,
        "pub async fn lead_memory_projects_for(&self, session_key: &str)",
    );
    assert!(memory.contains("lead_session_identity"), "{memory}");
    assert!(
        !memory.contains("task_by_lead_session"),
        "档案查找不在壳里：{memory}"
    );
    let session_identity = body_of(&lead_session, "pub async fn lead_session_identity(");
    assert!(
        session_identity.contains("lead_turn_identity")
            && session_identity.contains("LeadIdentity::talk"),
        "{session_identity}"
    );

    // ② 回放投影：只问 lead_message_identity，不再碰标记字符串。
    let talk = read("src/command_center/talk.rs");
    let projection = body_of(&talk, "pub(crate) fn project_lead_engine_turns(");
    assert!(projection.contains("lead_message_identity"), "{projection}");
    for needle in [
        "LEAD_TURN",
        "engine_turn_rest",
        "kind_after_marker",
        "engine_turn_kind",
    ] {
        assert!(
            !projection.contains(needle),
            "回放投影不再直接认 {needle}：{projection}"
        );
    }
    // 角标：机枢代送的按身份认。
    let sessions = read("src/commands/sessions.rs");
    let get_messages = body_of(&sessions, "pub(crate) async fn get_session_messages(");
    assert!(
        get_messages.contains("lead_message_identity"),
        "{get_messages}"
    );
    assert!(
        !get_messages.contains("TASK_COMPLETION_OPEN"),
        "{get_messages}"
    );
    assert!(
        !get_messages.contains("TASK_STOPPED_REPORT_OPEN"),
        "{get_messages}"
    );

    // ③ 等待回音：哪几种轮次等用户，从身份来。
    let launcher = read("src/command_center/launcher.rs");
    let wait = body_of(&launcher, "async fn wait_dispatcher_reply(");
    assert!(wait.contains("asks_user()"), "{wait}");
    assert!(!wait.contains("ASKED_KINDS"), "{wait}");
    // 发出去的消息开头是结构化头（写身份）。
    let ask = body_of(&launcher, "pub(super) async fn ask_dispatcher_holding<F>(");
    assert!(ask.contains("engine_turn_header("), "{ask}");
    assert!(!ask.contains("LEAD_TURN_OPEN"), "{ask}");

    // ④ 标记字符串的解析只有 identity.rs 一处：壳的非测试代码不再碰 `<JISHU-LEAD-TURN` 的开/闭常量与前缀判法
    //    （常量的家 internal_prompts.rs 与直播「不交用户消息」的前缀判法 normalized.rs 不在指挥台里，照旧）。
    //    只看测试模块之前的代码——测试夹具里手写标记是正常的。
    let shells = [
        ("src/command_center/talk.rs", &talk),
        ("src/command_center/launcher.rs", &launcher),
        ("src/command_center/service/tracked.rs", &tracked),
        ("src/command_center/service/lead_session.rs", &lead_session),
        ("src/commands/sessions.rs", &sessions),
        (
            "src/commands/command_center_launcher.rs",
            &read("src/commands/command_center_launcher.rs"),
        ),
        (
            "src/command_center/plan_turn.rs",
            &read("src/command_center/plan_turn.rs"),
        ),
    ];
    for (path, source) in shells {
        let production = source
            .split("\n#[cfg(test)]\nmod tests")
            .next()
            .unwrap_or(source);
        for needle in [
            "LEAD_TURN_OPEN",
            "LEAD_TURN_CLOSE",
            "engine_turn_rest(",
            "kind_after_marker(",
            "internal_prompts::is_engine_turn(",
        ] {
            assert!(
                !production.contains(needle),
                "{path} 的非测试代码不再直接认引擎轮次标记 {needle}——认身份（command_center::identity）"
            );
        }
    }
    let identity_src = read("src/command_center/identity.rs");
    assert!(
        identity_src.contains("internal_prompts::engine_turn_rest"),
        "解析在前缀判法之上"
    );
    assert!(identity_src.contains("internal_prompts::TASK_COMPLETION_OPEN"));
}

/// 事件门（真实的门）对带结构化头的那一轮照旧：藏着的处置轮只有提问卡与收场到界面（需求2 批次06 R2F-1
/// 的口径，只是这一轮的消息头多了两个属性）。
#[tokio::test]
async fn the_gate_treats_a_turn_with_the_new_header_like_any_hidden_turn() {
    let h = Harness::new();
    h.launcher.script_handle(vec![None]);
    let (_task, _, key) = h.start_single(Tier::FullAuto).await;
    let review = super::auto_handle::block_step(&h, &key).await;
    let review_key = h.dispatcher_key(review).await;
    h.push(
        &review_key,
        vec![
            text_event(super::auto_handle::BLOCKED_VERDICT),
            complete_event(),
        ],
    );
    until(|| h.handle_sends().len() == 1).await;
    let handle_key = h.handle_key(1).await;
    assert_eq!(h.svc.engine_turn_view(&handle_key), EngineTurnView::Hidden);
    assert!(
        h.handle_sends()[0].message.contains(" request=\""),
        "新写法的头"
    );
    let reached = h.push_through_gate(
        &handle_key,
        vec![
            thinking_delta(),
            text_delta(super::auto_handle::INSTRUCT),
            question_card("ask-9", "要个口令", &[("go", "按建议做")]),
        ],
    );
    assert_eq!(event_kinds(&reached), ["interaction_request"]);
    assert!(h.svc.lead_turn_asked(&handle_key));
    let reached = h.push_through_gate(&handle_key, vec![turn_complete(TurnEndReason::Complete)]);
    assert_eq!(event_kinds(&reached), ["turn_complete"]);
    h.settle().await;
}
