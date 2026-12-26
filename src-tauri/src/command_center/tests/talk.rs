//! 场景：人在常规会话页里和分派者（主智能体）说话（v0.10.0 公司实测反馈轮第 6 条 → 装包后第二轮反馈
//! 「直接用常规会话的对话页面就行，没有任何区别」）。分派者的会话就是一条普通会话；这里验数据层的
//! 几件事：引擎轮次带标记、读会话时藏起来；人的话附说明块；回合结束引擎按动作块做事；事件门
//! 不把引擎轮次发往界面。

use super::support::*;
use crate::agent::internal_prompts::{
    LEAD_TURN_CLOSE, LEAD_TURN_OPEN, TASK_REPLAN_RETRY_OPEN, TASK_TALK_OPEN,
};
use crate::agent::normalized::NormalizedEvent;
use crate::command_center::model::*;
use crate::command_center::talk::{
    engine_turn_kind, hide_lead_engine_turns, parse_lead_action, project_lead_engine_turns,
    read_lead_action, talk_context_block, tidy_action_fence, LeadAction, TalkAction,
    PLAN_CARD_LANGUAGE,
};
use crate::command_center::CommandCenterService;
use crate::session::{ContentBlock, Message};
use rusqlite::Connection;
use std::sync::Arc;
use std::time::Duration;

const DONE: &str = r#"{"verdict": "done", "note": "做得不错"}"#;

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

/** 人在分派者会话里说一句、分派者答一段（经事件出口喂给引擎）。不等后台任务：分派者可能
 * 让引擎去调整方案 / 安排下一批，那要再喂它回话。 */
async fn human_turn(h: &Harness, key: &str, reply: &str) {
    h.push(key, vec![text_event(reply), complete_event()]);
    h.tick_now().await;
}

/** 让分派者的临时键解析成真实会话号（真实运行时在会话建好后会发 SessionResolved；档案里
 * 记下的分派者会话号就是它——`send_message` / 读会话都按它认「这是分派者的会话」）。 */
async fn resolve_lead(h: &Harness, pending: &str, real: &str) {
    h.push(
        pending,
        vec![TapEvent::SessionResolved {
            native_id: real.to_string(),
        }],
    );
    h.tick().await;
    assert!(h.svc.is_tracked(real), "真实会话号也认得");
}

const LEAD_REAL: &str = "01a22e2e-lead-4c6d-9f10-aaaaaaaaaaaa";

#[test]
fn the_context_block_carries_the_state_and_the_three_actions_and_is_stripped_on_read() {
    let mut task = sample_task("t1", TaskStatus::Active);
    task.goal = "给登录页加验证码".into();
    let steps = vec![sample_step("t1-s1", "t1", StepStatus::Running)];
    let block = talk_context_block(&task, &steps);
    assert!(block.starts_with(TASK_TALK_OPEN));
    assert!(block.contains("给登录页加验证码"));
    assert!(block.contains("【任务现状】正在执行"));
    assert!(block.contains("1. 「步骤 t1-s1」— 执行中"));
    assert!(block.contains("jishu-action"));
    for kind in ["instruct", "replan", "add_batch"] {
        assert!(block.contains(kind), "说明块里要有 {kind}");
    }
    let shown = crate::agent::internal_prompts::strip_internal_prompts(&format!(
        "让第 1 步用示例配置\n\n{block}"
    ));
    assert_eq!(shown.trim(), "让第 1 步用示例配置", "回放时只剩人打的那句");
}

#[tokio::test]
async fn engine_turns_carry_a_marker_and_are_hidden_when_the_lead_session_is_read() {
    let h = Harness::new();
    h.start_single(Tier::FullAuto).await;
    // 引擎问分派者的提示词：开头带标记，标记后面才是原来的提示词。
    let sent = h.dispatcher_send(1).message;
    assert!(
        sent.starts_with(&format!(
            "{LEAD_TURN_OPEN} kind=\"dispatch\" request=\""
        )),
        "{sent}"
    );
    // v0.10.3 需求30：开头是这一轮的结构化头（kind / request / task），读得回来就是它的身份。
    let identity = crate::command_center::identity::parse_lead_turn_header(&sent)
        .expect("引擎轮次");
    assert_eq!(identity.kind, crate::command_center::identity::LeadKind::Dispatch);
    assert_eq!(identity.request_id, Some(1), "请求号 = 这次提问的号");
    assert!(identity.task_id.is_some(), "任务号在头上");
    assert!(strip_lead_marker(&sent).starts_with("你是任务分派者"));
    // 读会话时：带标记的那一轮（问 + 答）不给人看，人和分派者的对话留着。
    let messages = vec![
        text_of(&sent, "user"),
        text_of(r#"{"steps": []}"#, "assistant"),
        text_of("现在到哪了？", "user"),
        text_of("在第 1 步。", "assistant"),
    ];
    let kept = hide_lead_engine_turns(messages);
    assert_eq!(
        kept.iter().map(|m| m.role.as_str()).collect::<Vec<_>>(),
        vec!["user", "assistant"]
    );
    let pending = h.dispatcher_key(1).await;
    assert!(!h.svc.is_lead_session(&pending), "临时键不是会话号");
    resolve_lead(&h, &pending, LEAD_REAL).await;
    assert!(h.svc.is_lead_session(LEAD_REAL), "分派者的会话认得出来");
    assert!(!h.svc.is_lead_session("not-a-lead-session"));
}

#[tokio::test]
async fn a_human_turn_with_an_instruct_action_pushes_the_step_on() {
    let h = Harness::new();
    let (task, _step, _key) = h.start_single(Tier::FullAuto).await;
    let lead = h.dispatcher_key(1).await;
    human_turn(
        &h,
        &lead,
        "好的，我让它用示例配置，不要真实口令。\n\n```jishu-action\n{\"type\": \"instruct\", \"step\": 1, \"text\": \"直接用示例配置\"}\n```",
    )
    .await;
    let steers = h.launcher.steers();
    assert_eq!(
        steers.len(),
        1,
        "引擎替分派者给执行者补了这句话（等于人点了「推进」）"
    );
    assert!(steers[0].1.contains("直接用示例配置"));
    assert!(h.has_event("主会话让步骤 1「干活」接着做：直接用示例配置"));
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Running);
}

/// 评审遗留第 6 条：补话时时间线写失败，回执照实说「已送到」——推进已落库、话已送到之后，
/// 时间线那一笔写失败改走旁路记录，不再被当成「没推进」。
#[tokio::test]
async fn a_failed_timeline_write_after_a_delivered_instruct_still_reports_delivered() {
    let h = Harness::new();
    let (task, _step, _key) = h.start_single(Tier::FullAuto).await;
    // 时间线写不进去：把 events 表拆掉（另开一条连接，模拟档案库此刻写不了）。
    {
        let conn = Connection::open(&h.store.path).expect("另开一条档案库连接");
        conn.execute("DROP TABLE events", []).expect("拆掉时间线表");
    }
    // 分派者经 jishu_action 工具交来补话（回执当场就回，工具路径）。
    let receipt = h
        .svc
        .land_handed_instruct_tool(&task.id, "1", "直接用示例配置")
        .await;
    // 话照常送到了执行者那里，推进照常落库。
    let steers = h.launcher.steers();
    assert_eq!(steers.len(), 1, "时间线写失败不影响送话");
    assert!(steers[0].1.contains("直接用示例配置"));
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Running);
    // 回执照实说「已送到」，不再说「没送到」。
    let receipt = receipt.expect("推进照常成功（时间线写失败走旁路）");
    assert!(receipt.contains("已收到这句话"), "回执说送到：{receipt}");
    assert!(
        !receipt.contains("没收到这句话"),
        "回执不再说没送到：{receipt}"
    );
}

/// 同上，走重启分支：做完的步骤补话作为新一轮拉起；时间线写失败不再把推进当成失败。
#[tokio::test]
async fn a_failed_timeline_write_after_a_restarted_instruct_still_reports_delivered() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[("s1", "甲", PROJECT_A, &[]), ("s2", "乙", PROJECT_A, &[])]),
    )
    .await;
    h.tick().await;
    let key = h.step_key(&h.step(&task.id, "甲")).await;
    h.step_key(&h.step(&task.id, "乙")).await;
    let lead = h.dispatcher_key(1).await;
    resolve_lead(&h, &lead, LEAD_REAL).await;
    // 第 1 步做完了。
    let n = finish_turn(&h, &key, "STEP_RESULT: done").await;
    h.dispatcher_reply(n, DONE).await;
    assert_eq!(h.step(&task.id, "甲").status, StepStatus::Completed);
    // 时间线写不进去：把 events 表拆掉（另开一条连接，模拟档案库此刻写不了）。
    {
        let conn = Connection::open(&h.store.path).expect("另开一条档案库连接");
        conn.execute("DROP TABLE events", []).expect("拆掉时间线表");
    }
    h.svc.begin_lead_turn(LEAD_REAL).await.expect("分派者会话");
    let sends_before = h.executor_sends().len();
    let receipt = hand_instruct(&h, "1", "再看一眼登录页").await;
    // 话作为新一轮照常发给执行者，推进照常落库。
    assert_eq!(
        h.executor_sends().len(),
        sends_before + 1,
        "时间线写失败不影响作为新一轮拉起"
    );
    assert!(h.executor_sends()[sends_before]
        .message
        .contains("再看一眼登录页"));
    assert_eq!(h.step(&task.id, "甲").status, StepStatus::Running);
    // 回执照实说「已送到」，不再说「没送到」。
    assert!(receipt.contains("已收到"), "回执说送到：{receipt}");
    assert!(!receipt.contains("没收到"), "回执不再说没送到：{receipt}");
}

#[tokio::test]
async fn a_replan_action_adjusts_the_plan_in_the_background() {
    let h = Harness::new();
    h.start_single(Tier::FullAuto).await;
    let lead = h.dispatcher_key(1).await;
    human_turn(
        &h,
        &lead,
        "好，先只做登录页。\n\n```jishu-action\n{\"type\": \"replan\", \"instruction\": \"先只做登录页\"}\n```",
    )
    .await;
    assert!(h.has_event("分派者按你的意思调整方案：先只做登录页"));
    h.await_dispatcher(2).await;
    let asked = strip_lead_marker(&h.dispatcher_send(2).message).to_string();
    assert!(
        asked.contains("先只做登录页"),
        "下一次分派者调用带着它的要求：{asked}"
    );
    h.dispatcher_reply(2, &plan(&[("s1", "登录页", PROJECT_A, &[])]))
        .await;
    h.settle().await;
}

#[tokio::test]
async fn an_add_batch_action_means_the_next_batch_of_the_same_task() {
    let h = Harness::new();
    let (task, _step, key) = h.start_single(Tier::FullAuto).await;
    let lead = h.dispatcher_key(1).await;
    // 第一步做完 → 复核通过 → 任务完成。
    h.push(
        &key,
        vec![text_event("干完了\nSTEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.dispatcher_reply(2, DONE).await;
    h.settle().await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Done);
    human_turn(
        &h,
        &lead,
        "好，接着写文档。\n\n```jishu-action\n{\"type\": \"add_batch\", \"instruction\": \"写一份 README\"}\n```",
    )
    .await;
    assert!(h.has_event("分派者按你的意思安排下一批：写一份 README"));
    h.await_dispatcher(3).await;
    let asked = strip_lead_marker(&h.dispatcher_send(3).message).to_string();
    assert!(asked.contains("写一份 README"), "{asked}");
    h.dispatcher_reply(3, &plan(&[("b1", "README", PROJECT_A, &[])]))
        .await;
    h.settle().await;
    assert!(
        h.svc
            .dispatcher_transcript(&task.id)
            .unwrap()
            .iter()
            .all(|t| t.kind != "talk"),
        "没有 talk 这种轮次了：人的话就是会话里的普通消息"
    );
}

#[tokio::test]
async fn plain_chat_changes_nothing_and_unreadable_actions_are_noted() {
    let h = Harness::new();
    let (task, _step, _key) = h.start_single(Tier::FullAuto).await;
    let lead = h.dispatcher_key(1).await;
    human_turn(&h, &lead, "现在在第 1 步，还要一会儿。").await;
    assert!(h.launcher.steers().is_empty(), "只是商量：引擎什么都不做");
    // 指的步骤找不到：记一条，不当成失败。
    human_turn(
        &h,
        &lead,
        "```jishu-action\n{\"type\": \"instruct\", \"step\": 9, \"text\": \"快点\"}\n```",
    )
    .await;
    assert!(h.has_event("分派者想给第 9 步补话，但没找到这一步"));
    // 这一轮没正常结束：时间线一条。
    h.push(
        &lead,
        vec![
            text_event("说到一半"),
            TapEvent::TurnComplete {
                end: TurnEnd::Aborted,
            },
        ],
    );
    h.tick().await;
    assert!(h.has_event("分派者这一轮没有正常结束（被中止）"));
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Running);
}

#[tokio::test]
async fn tracking_a_lead_session_with_its_real_id_persists_it() {
    // 真实运行时常在「发起」返回时就给出真实会话号（不走 SessionResolved）：追踪到它就得落进档案，
    // 不然人在会话页里给它发话、读它的会话都认不出来。
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.await_dispatcher(1).await;
    assert!(
        h.task(&task.id).dispatcher_session_id.is_none(),
        "临时键不算"
    );
    let real = "01a22e2e-real-4c6d-9f10-bbbbbbbbbbbb";
    h.svc.track(
        real,
        &task.id,
        None,
        crate::command_center::launcher::Role::Dispatcher,
        true,
    );
    h.tick_now().await; // 分派者那一轮还没答：只巡检一次、不等后台任务
    assert_eq!(
        h.task(&task.id).dispatcher_session_id.as_deref(),
        Some(real)
    );
    assert!(h.svc.is_lead_session(real));
    let info = h.svc.lead_session_info(&task.id).unwrap();
    assert_eq!(info.session_id.as_deref(), Some(real));
}

#[tokio::test]
async fn the_lead_session_info_says_where_the_session_lives_and_tracks_it() {
    let h = Harness::new();
    let (task, _step, _key) = h.start_single(Tier::FullAuto).await;
    let pending = h.dispatcher_key(1).await;
    resolve_lead(&h, &pending, LEAD_REAL).await;
    let lead = LEAD_REAL;
    let info = h.svc.lead_session_info(&task.id).unwrap();
    assert_eq!(info.session_id.as_deref(), Some(lead));
    assert_eq!(info.agent_id, DISPATCHER);
    assert_eq!(info.project_path, h.svc.dispatcher_cwd.to_string_lossy());
    assert_eq!(
        info.project_encoded,
        crate::project::encode_project_path(&info.project_path)
    );
    assert!(h.svc.is_tracked(lead));
    // 人在分派者会话里发话：要附的说明块。
    let (task_id, block) = h
        .svc
        .lead_talk_block(lead)
        .await
        .expect("分派者会话有说明块");
    assert_eq!(task_id, task.id);
    assert!(block.starts_with(TASK_TALK_OPEN) && block.contains("jishu-action"));
    assert!(
        h.svc.lead_talk_block("some-other-session").await.is_none(),
        "别的会话不带"
    );
}

#[test]
fn parse_lead_action_tolerates_the_old_json_reply_and_refuses_incomplete_actions() {
    assert_eq!(
        parse_lead_action(
            "```jishu-action\n{\"type\": \"instruct\", \"step\": 2, \"text\": \"用示例配置\"}\n```"
        ),
        Some(TalkAction::Instruct {
            step: "2".into(),
            text: "用示例配置".into()
        })
    );
    assert_eq!(
        parse_lead_action("{\"reply\": \"好\", \"action\": {\"type\": \"replan\", \"instruction\": \"去掉依赖\"}}"),
        Some(TalkAction::Replan { instruction: "去掉依赖".into() })
    );
    assert_eq!(
        parse_lead_action(
            "```jishu-action\n{\"type\": \"instruct\", \"step\": 1, \"text\": \"\"}\n```"
        ),
        None
    );
    assert_eq!(
        parse_lead_action("```json\n{\"type\": \"replan\", \"instruction\": \"x\"}\n```"),
        None,
        "普通代码块不算"
    );
}

/// 执行者说做完了，等巡检把这一轮交给分派者复核；返回这次复核是分派者的第几次调用。
async fn finish_turn(h: &Harness, key: &str, text: &str) -> usize {
    // 序号要在巡检之前取：巡检返回前复核可能已经发出了调用。
    let n = h.dispatcher_calls() + 1;
    h.push(key, vec![text_event(text), complete_event()]);
    h.tick_now().await;
    n
}

#[tokio::test]
async fn the_gate_shows_the_plan_turn_without_its_text_and_keeps_other_engine_turns_hidden() {
    use crate::commands::command_center_launcher::{command_center_gate, Memo};
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.await_dispatcher(1).await;
    let lead = h.dispatcher_key(1).await;
    // 分派者的会话号解析出来：之后复核那一轮发回同一条会话。（分派者那一轮还没答：只巡检一次、不等后台任务。）
    h.push(
        &lead,
        vec![TapEvent::SessionResolved {
            native_id: LEAD_REAL.to_string(),
        }],
    );
    h.tick_now().await;
    assert!(h.svc.is_tracked(LEAD_REAL), "真实会话号也认得");
    let gate = command_center_gate(h.svc.clone(), Memo::default());
    let thinking = NormalizedEvent::Thinking {
        delta: "想想".into(),
    };
    // 方案文字过门：增量、整条都不发给界面，回合结束照发；引擎照常收到方案（步骤入库）。
    let plan_json = plan(&[("s1", "干活", PROJECT_A, &[])]);
    let text_delta = NormalizedEvent::TextDelta {
        delta: plan_json.clone(),
    };
    let whole = NormalizedEvent::Message {
        content: vec![crate::agent::normalized::ContentBlock::Text {
            text: plan_json.clone(),
        }],
    };
    let complete = NormalizedEvent::TurnComplete {
        reason: crate::agent::normalized::TurnEndReason::Complete,
        usage: None,
    };
    let kept = gate(&[text_delta, whole, complete], &lead);
    assert_eq!(
        kept.iter()
            .map(NormalizedEvent::event_type)
            .collect::<Vec<_>>(),
        vec!["turn_complete"],
        "方案文字不发往界面，只留回合结束"
    );
    // 真实运行时里那一轮同样过门：引擎收到文字，方案落地；巡检一次让步骤发起。
    until(|| h.steps(&task.id).len() == 1).await;
    h.tick().await;

    // 人在会话页里说话的轮次：照常放行。
    assert_eq!(
        gate(std::slice::from_ref(&thinking), &lead).len(),
        1,
        "人的轮次文字照常放行"
    );
    // 不是分派者会话：零成本放行。
    assert_eq!(gate(&[thinking.clone()], "someone-elses-session").len(), 1);

    // 复核那一轮：引擎和分派者之间的事，一条都不发（连思考也不发）。
    let step = h.step(&task.id, "干活");
    let key = h.step_key(&step).await;
    finish_turn(&h, &key, "写完了\nSTEP_RESULT: done").await;
    h.await_dispatcher(2).await;
    assert!(
        matches!(
            h.svc.engine_turn_view(&lead),
            crate::command_center::EngineTurnView::Hidden
        ),
        "复核进行中：这一轮藏着"
    );
    assert!(
        gate(std::slice::from_ref(&thinking), &lead).is_empty(),
        "复核轮次不发往界面"
    );
    h.dispatcher_reply(2, DONE).await;
    h.settle().await;
}

/// 收口批评审 R-B P1-1：事件门扣着的那一轮（复核 / 处置），界面对账（`chat_turn_active`）要答「没有」——
/// 否则「会话」页签在这时打开会接上一条永远等不到结束的流。出方案的轮次事件发界面，要答「在跑」，
/// 界面才接得上（v0.10.0 装包后第七轮反馈第 2 条）。判据与门同源。
#[tokio::test]
async fn a_turn_the_gate_keeps_from_the_gui_is_not_reported_as_running() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.await_dispatcher(1).await;
    let lead = h.dispatcher_key(1).await;
    // 分派者的会话号解析出来：之后复核那一轮发回同一条会话。（分派者那一轮还没答：只巡检一次、不等后台任务。）
    h.push(
        &lead,
        vec![TapEvent::SessionResolved {
            native_id: LEAD_REAL.to_string(),
        }],
    );
    h.tick_now().await;
    assert!(h.svc.is_tracked(LEAD_REAL), "真实会话号也认得");
    assert!(
        h.svc.ui_followable_turn(&lead, true),
        "出方案那一轮的事件发界面：答「在跑」，界面接得上"
    );
    assert!(!h.svc.ui_followable_turn(&lead, false), "进程没在跑就不算");
    // 不是分派者会话：进程表说什么就是什么。
    assert!(h.svc.ui_followable_turn("someone-elses-session", true));
    assert!(!h.svc.ui_followable_turn("someone-elses-session", false));
    // 方案落地、步骤做完：引擎请分派者复核——这一轮的事件不发界面，界面跟不上，答「没有」。
    h.dispatch_plan(&task.id, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    h.tick().await;
    let step = h.step(&task.id, "干活");
    let key = h.step_key(&step).await;
    finish_turn(&h, &key, "写完了\nSTEP_RESULT: done").await;
    h.await_dispatcher(2).await;
    assert!(
        !h.svc.ui_followable_turn(&lead, true),
        "复核轮次不答「在跑」"
    );
    h.dispatcher_reply(2, DONE).await;
    h.settle().await;
    // 复核结束：之后分派者会话上有回合就都是人的，界面跟得上。
    assert!(h.svc.ui_followable_turn(&lead, true));
    assert!(!h.svc.ui_followable_turn(&lead, false));
}

/// ST-G10：引擎问分派者的那条提示词，直播时不出现在界面上。运行时在「用户消息进了
/// 会话」时交界面一条用户消息（直播区的气泡以它为准）；引擎轮次的提示词没有用户看得见的部分——回放时
/// 整轮不给人看，直播是同一个样子。此前它带着标记后的正文整段交了界面，出方案期间会话里多出一个
/// 「用户」气泡，里面是写给分派者的说明。
#[test]
fn the_engine_turn_prompt_is_never_a_user_message_for_the_gui() {
    use crate::agent::internal_prompts::{TASK_TALK_CLOSE, TASK_TALK_OPEN};
    // 和发起时同一个写法（`launcher.rs` 的 ask_dispatcher_holding）。
    let prompt = format!(
        "{LEAD} kind=\"dispatch\"{CLOSE}\n【目标】\n给登录页加验证码\n请拆成步骤……",
        LEAD = LEAD_TURN_OPEN,
        CLOSE = LEAD_TURN_CLOSE,
    );
    let as_message = |text: String| Message {
        role: "user".into(),
        content: vec![ContentBlock::Text {
            text,
            tool_ids: Vec::new(),
        }],
        timestamp: None,
        unsent: None,
        provider: None,
        model: None,
        origin: None,
    };
    assert_eq!(
        engine_turn_kind(&as_message(prompt.clone())).as_deref(),
        Some("dispatch"),
        "回放时认得出这是引擎轮次"
    );
    assert!(
        NormalizedEvent::user_message(&prompt).is_none(),
        "引擎轮次的提示词不交界面：没有用户气泡"
    );
    // 人说的话（后面带着任务现状块）照常交界面，气泡里只有人打的那句。
    let mine = format!(
        "把登录页加上验证码\n\n{OPEN}【任务现状】还没有方案{CLOSE}",
        OPEN = TASK_TALK_OPEN,
        CLOSE = TASK_TALK_CLOSE,
    );
    match NormalizedEvent::user_message(&mine) {
        Some(NormalizedEvent::UserMessage { content }) => {
            assert_eq!(content.trim(), "把登录页加上验证码");
        }
        other => panic!("人说的话应该交界面，得到 {other:?}"),
    }
}

/// ST-G11（用户：「一开始分配阶段用户啥也看不到，应该在会话页面直接流式输出」）：
/// 出方案的轮次一开头，界面先收到一条「正在出方案」的阶段分隔线——分派者不出思考、不调工具时，会话页
/// 在方案出来之前也有东西看。同一轮只给一次；不是出方案的轮次没有；新一轮（调整方案）再给一次，
/// 标题跟着轮次种类走。
#[tokio::test]
async fn the_plan_turn_opens_with_a_working_divider_once_per_turn() {
    use crate::commands::command_center_launcher::{command_center_gate, Memo};
    let h = Harness::new();
    // 不勾「自动执行」：方案出来停在「方案待确认」，调整方案是这一状态下的常规动作。
    let task = h.create_gated(Tier::FullAuto).await;
    h.await_dispatcher(1).await;
    let lead = h.dispatcher_key(1).await;
    let gate = command_center_gate(h.svc.clone(), Memo::default());
    let thinking = NormalizedEvent::Thinking {
        delta: "想想".into(),
    };
    let divider = |events: &[NormalizedEvent]| -> Option<(String, String)> {
        events.iter().find_map(|event| match event {
            NormalizedEvent::PhaseDivider { phase, title } => Some((phase.clone(), title.clone())),
            _ => None,
        })
    };
    // 这一批只有一条思考：出方案的轮次一开头，最前面多一条分隔线。
    let first = gate(std::slice::from_ref(&thinking), &lead);
    assert_eq!(
        divider(&first),
        Some(("task_plan".into(), "正在出方案…".into()))
    );
    assert_eq!(
        first
            .iter()
            .map(NormalizedEvent::event_type)
            .collect::<Vec<_>>(),
        vec!["phase_divider", "thinking"],
        "分隔线在最前面，后面照常是这一批的事件"
    );
    // 同一轮后面的批次：不重复。
    let again = gate(std::slice::from_ref(&thinking), &lead);
    assert!(divider(&again).is_none(), "同一轮只给一次");
    assert_eq!(again.len(), 1);

    // 方案落地（停在「方案待确认」）：之后这一批不是出方案的轮次。
    h.dispatch_plan(&task.id, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Confirming);
    let between = gate(std::slice::from_ref(&thinking), &lead);
    assert!(divider(&between).is_none(), "不是出方案的轮次没有分隔线");
    assert_eq!(between.len(), 1);

    // 调整方案也是出方案的轮次：再给一次，标题是这一轮的说法。
    let me = h.svc.clone();
    let task_id = task.id.clone();
    let replanning =
        tokio::spawn(async move { me.replan_task(&task_id, "再加一步写测试").await });
    h.await_dispatcher(2).await;
    let replan = gate(&[thinking.clone()], &lead);
    assert_eq!(
        divider(&replan),
        Some(("task_plan".into(), "正在调整方案…".into()))
    );
    assert!(replan.ends_with(&[thinking]), "思考照常跟着");
    h.dispatcher_reply(
        2,
        &plan(&[
            ("s1", "干活", PROJECT_A, &[]),
            ("s2", "写测试", PROJECT_A, &["s1"]),
        ]),
    )
    .await;
    replanning.await.unwrap().unwrap();
    assert_eq!(h.steps(&task.id).len(), 2, "调整后的方案落地");
}

/// 标题跟着轮次种类走；别的种类（复核 / 处置 / 不认识的）没有标题——它们本来就不发界面。
/// 标题的口径在身份（`identity::LeadIdentity::plan_title`，v0.10.3 需求30 起运行态按身份问）。
#[test]
fn the_working_divider_title_follows_the_turn_kind() {
    use crate::command_center::identity::LeadIdentity;
    use crate::command_center::talk::PLAN_TURN_PHASE;
    let title = |kind: &str| LeadIdentity::engine(kind).plan_title();
    assert_eq!(PLAN_TURN_PHASE, "task_plan");
    assert_eq!(title(DispatcherTurn::DISPATCH), Some("正在出方案…"));
    assert_eq!(title(DispatcherTurn::REPLAN), Some("正在调整方案…"));
    assert_eq!(title(DispatcherTurn::BATCH), Some("正在安排下一批…"));
    assert_eq!(title(DispatcherTurn::REVIEW), None);
    assert_eq!(title(DispatcherTurn::HANDLE), None);
    assert_eq!(title("something-else"), None);
}

// ── 装包后第二轮补修：发言权（真实模型补测抓到的回归——引擎第二次请分派者复核卡满一次超时） ──

/** 引擎这时能不能马上拿到这个任务的发言权（拿到了立刻还回去）。 */
async fn floor_is_free(svc: &Arc<CommandCenterService>, task_id: &str) -> bool {
    let svc = Arc::clone(svc);
    let id = task_id.to_string();
    tokio::time::timeout(Duration::from_millis(300), async move {
        let _permit = svc.dispatcher_permit(&id).await;
    })
    .await
    .is_ok()
}

#[test]
fn the_engine_launches_its_own_turns_without_taking_the_human_path() {
    // 引擎拉起回合的两处调用（出站、答复另起一轮）都走 send_message_as：不附任务现状块、不等发言权。
    // 引擎问分派者时自己正拿着发言权，再去等它就是死锁（每一步的复核都卡到超时）。
    let launcher = include_str!("../../commands/command_center_launcher.rs");
    assert_eq!(
        launcher.matches("chat::send_message_as(").count(),
        2,
        "出站 + 答复另起一轮"
    );
    assert!(
        !launcher.contains("chat::send_message("),
        "引擎不能走人在会话页里发话的那个命令"
    );
    // 拿「人在分派者会话里说话」发言权的只有界面调用的那个命令；入口本体不拿。
    let chat = include_str!("../../chat.rs");
    let command = chat
        .split("pub async fn send_message(")
        .nth(1)
        .and_then(|rest| rest.split("pub(crate) async fn send_message_as(").next())
        .expect("找到 send_message 命令");
    assert!(command.contains("begin_lead_turn("));
    assert!(command.contains("release_lead_turn("), "话没发出去要还回去");
    let body = chat
        .split("pub(crate) async fn send_message_as(")
        .nth(1)
        .expect("找到入口本体");
    assert!(!body.contains("begin_lead_turn("), "入口本体不拿发言权");
}

#[tokio::test]
async fn a_human_turn_holds_the_floor_until_the_lead_answers() {
    let h = Harness::new();
    let (task, _step, _key) = h.start_single(Tier::FullAuto).await;
    let pending = h.dispatcher_key(1).await;
    resolve_lead(&h, &pending, LEAD_REAL).await;
    // 人在会话页里按下发送。
    let started = h
        .svc
        .begin_lead_turn(LEAD_REAL)
        .await
        .expect("分派者会话：拿到发言权与说明块");
    assert_eq!(started.task_id, task.id);
    assert!(started.block.starts_with(TASK_TALK_OPEN));
    // 分派者还在答人的话：引擎这时要请它复核，拿不到发言权。
    assert!(!floor_is_free(&h.svc, &task.id).await, "答完之前引擎得等");
    // 分派者答完了（只是回答，没有动作块）：发言权还回去。
    h.push(
        LEAD_REAL,
        vec![text_event("在第 1 步，还要一会儿。"), complete_event()],
    );
    assert!(floor_is_free(&h.svc, &task.id).await, "答完了：引擎拿得到");
    h.tick().await;
    assert!(h.launcher.steers().is_empty(), "只是商量：引擎什么都不做");
}

#[tokio::test]
async fn a_turn_that_never_left_gives_the_floor_back() {
    let h = Harness::new();
    let (task, _step, _key) = h.start_single(Tier::FullAuto).await;
    let pending = h.dispatcher_key(1).await;
    resolve_lead(&h, &pending, LEAD_REAL).await;
    assert!(
        h.svc.begin_lead_turn("some-other-session").await.is_none(),
        "不是分派者会话：不拿发言权"
    );
    let started = h.svc.begin_lead_turn(LEAD_REAL).await.expect("分派者会话");
    assert!(!floor_is_free(&h.svc, &task.id).await);
    // 话没发出去（`send_message` 返回错误）：发送入口让它把发言权还回去。
    h.svc.release_lead_turn(&started.task_id);
    assert!(floor_is_free(&h.svc, &task.id).await, "没发出去就不该占着");
    // 不是自己拿着的那一轮：什么都不做。
    h.svc.release_lead_turn("no-such-task");
}

/// 收口批评审 R-A P1-2：分派者还在回答人的话时取消任务——会话从引擎的视野里撤掉，这一轮的结束
/// 引擎再也看不见，发言权没人还。之后在这个任务里再发话、安排下一批都会一直等下去。
#[tokio::test]
async fn cancelling_the_task_while_the_lead_is_answering_gives_the_floor_back() {
    let h = Harness::new();
    let (task, _step, _key) = h.start_single(Tier::FullAuto).await;
    let pending = h.dispatcher_key(1).await;
    resolve_lead(&h, &pending, LEAD_REAL).await;
    h.svc.begin_lead_turn(LEAD_REAL).await.expect("分派者会话");
    assert!(!floor_is_free(&h.svc, &task.id).await, "答完之前引擎得等");
    // 人回到看板取消任务。
    h.svc.cancel_task(&task.id).await.unwrap();
    assert!(
        floor_is_free(&h.svc, &task.id).await,
        "取消任务：发言权要还回去"
    );
    // 取消过的任务仍能在会话里说话、仍能安排下一批：再发一句拿得到发言权。
    // 等待上限只是防死等的护栏，不是被测的性质，所以给得宽（真卡住时 5 秒后照样红）。原来写的是 300 毫秒：
    // 2026-12-09 晚前端单测整包和这一包同时在跑时它红过一次；之后单独跑 5 遍、这一组的测试带着负载跑 6 遍、
    // 整包又跑 2 遍（1 遍机器不忙、1 遍前端单测同时在跑）都没再出现，没能复现是哪一种情况。
    let again =
        tokio::time::timeout(Duration::from_secs(5), h.svc.begin_lead_turn(LEAD_REAL)).await;
    assert!(
        matches!(again, Ok(Some(_))),
        "取消后再次发话不该卡在发言权上（{}）",
        match &again {
            Err(_) => "等了 5 秒还没拿到发言权",
            Ok(None) => "拿不到发言权（返回空）",
            Ok(Some(_)) => "",
        }
    );
}

#[tokio::test]
async fn two_tasks_each_keep_their_own_floor() {
    let h = Harness::new();
    let (a, _step_a, _key_a) = h.start_single(Tier::FullAuto).await;
    let pending_a = h.dispatcher_key(1).await;
    resolve_lead(&h, &pending_a, LEAD_REAL).await;
    // 第二个任务也走到「一步在跑」。
    let b = h.create(Tier::FullAuto).await;
    h.dispatch_plan(&b.id, &plan(&[("s1", "乙的活", PROJECT_A, &[])]))
        .await;
    h.tick().await;
    let lead_b = "01a22e2e-lead-b-4c6d-9f10-bbbbbbbbbbbb";
    let pending_b = h.dispatcher_key(2).await;
    resolve_lead(&h, &pending_b, lead_b).await;
    // 两个任务的主智能体会话里各有一轮人在说话。
    h.svc
        .begin_lead_turn(LEAD_REAL)
        .await
        .expect("甲：分派者会话");
    h.svc.begin_lead_turn(lead_b).await.expect("乙：分派者会话");
    assert!(!floor_is_free(&h.svc, &a.id).await);
    assert!(!floor_is_free(&h.svc, &b.id).await);
    // 甲答完了：只有甲的发言权还回去。
    h.push(LEAD_REAL, vec![text_event("甲：好"), complete_event()]);
    assert!(
        floor_is_free(&h.svc, &a.id).await,
        "甲答完了：甲的发言权还回去"
    );
    assert!(
        !floor_is_free(&h.svc, &b.id).await,
        "乙还在答：乙的发言权仍被这一轮占着"
    );
    h.push(lead_b, vec![text_event("乙：好"), complete_event()]);
    assert!(floor_is_free(&h.svc, &b.id).await);
    h.tick().await;
}

#[tokio::test]
async fn after_a_restart_a_human_turn_registers_the_lead_session_so_its_end_is_seen() {
    let h = Harness::new();
    let (task, _step, key) = h.start_single(Tier::FullAuto).await;
    h.push(
        &key,
        vec![text_event("干完了\nSTEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.dispatcher_reply(2, DONE).await;
    h.settle().await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Done);
    let pending = h.dispatcher_key(1).await;
    resolve_lead(&h, &pending, LEAD_REAL).await;
    // 重启之后追踪是空的。
    let h = h.reopen();
    assert!(!h.svc.is_tracked(LEAD_REAL));
    let started = h
        .svc
        .begin_lead_turn(LEAD_REAL)
        .await
        .expect("档案里有会话号：拿得到发言权");
    assert_eq!(started.task_id, task.id);
    assert!(h.svc.is_tracked(LEAD_REAL), "人在这里发话：先登记追踪");
    // 分派者答了，带一个「安排下一批」的动作块。
    h.push(
        LEAD_REAL,
        vec![
            text_event(
                "好，接着写文档。\n\n```jishu-action\n{\"type\": \"add_batch\", \"instruction\": \"写一份 README\"}\n```",
            ),
            complete_event(),
        ],
    );
    h.tick_now().await;
    assert!(h.has_event("分派者按你的意思安排下一批：写一份 README"));
    // 紧接着引擎就去请分派者出下一批的方案——它拿得到发言权，说明人的那一轮答完就还回去了
    // （没还的话这里永远等不到）。
    h.await_dispatcher(1).await;
    h.dispatcher_reply(1, &plan(&[("b1", "README", PROJECT_A, &[])]))
        .await;
    h.settle().await;
}

#[tokio::test]
async fn overwriting_a_task_row_leaves_the_tier_and_the_lead_session_alone() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.await_dispatcher(1).await;
    // 分派者在出方案这几秒里：人改了审批档；它的真实会话号落了盘。
    assert!(h
        .store
        .set_task_tier(&task.id, Tier::SmartReview, now())
        .unwrap());
    assert!(h
        .store
        .set_task_dispatcher_session(&task.id, LEAD_REAL)
        .unwrap());
    // 方案落地：整行覆盖，拿的是发起分派之前读的那一份任务。
    h.dispatch_plan(&task.id, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    let landed = h.task(&task.id);
    assert_eq!(
        landed.tier,
        Tier::SmartReview,
        "方案落地不把人刚改的审批档写回旧的"
    );
    assert_eq!(
        landed.dispatcher_session_id.as_deref(),
        Some(LEAD_REAL),
        "也不把分派者会话号写回空"
    );
    // 状态迁移（同样是整行覆盖）不碰这两列。
    let mut next = h.task(&task.id);
    assert!(h
        .store
        .set_task_tier(&task.id, Tier::ManualReview, now())
        .unwrap());
    next.status = TaskStatus::Attention;
    h.store
        .transition_task(&next, &[TaskStatus::Active], None)
        .unwrap();
    let after = h.task(&task.id);
    assert_eq!(after.status, TaskStatus::Attention);
    assert_eq!(after.tier, Tier::ManualReview, "状态迁移不把审批档写回旧的");
    assert_eq!(after.dispatcher_session_id.as_deref(), Some(LEAD_REAL));
}

// ── 方案在会话里直接看到、能在会话里点开始执行（CP-R1 ~ R3）──

fn marker(kind: &str) -> String {
    format!("{LEAD_TURN_OPEN} kind=\"{kind}\"{LEAD_TURN_CLOSE}\n")
}

/// 一条 `plan_adopted` 记录（和 `run_dispatch` 写的同一个形状）。
fn adopted_of(plan_text: &str, reason: Option<&str>) -> serde_json::Value {
    serde_json::json!({
        "plan": serde_json::from_str::<serde_json::Value>(plan_text).unwrap(),
        "batch_no": 1,
        "reason": reason,
        "adjusted": reason.is_some(),
    })
}

#[test]
fn the_latest_plan_becomes_the_card_and_plan_turns_keep_their_thinking_and_tools() {
    use crate::agent::internal_prompts::LEAD_TURN_CLOSE;
    use crate::agent::internal_prompts::LEAD_TURN_OPEN;
    let first = plan(&[("s1", "干活", PROJECT_A, &[])]);
    let second = plan(&[
        ("s1", "登录页", PROJECT_A, &[]),
        ("s2", "收尾", PROJECT_A, &["s1"]),
    ]);
    let rejected = r#"{"title": "x", "steps": [{"id": "s1", "title": "没通过校验", "instruction": "x", "project": "不存在"}]}"#;
    let adopted = vec![
        adopted_of(&first, None),
        adopted_of(&second, Some("先只做登录页")),
    ];
    let message = |role: &str, content: Vec<ContentBlock>| Message {
        role: role.into(),
        content,
        timestamp: None,
        unsent: None,
        provider: None,
        model: None,
        origin: None,
    };
    let text_block = |text: &str| ContentBlock::Text {
        text: text.into(),
        tool_ids: Vec::new(),
    };
    let marked = |kind: &str| {
        text_block(&format!(
            "{LEAD_TURN_OPEN} kind=\"{kind}\"{LEAD_TURN_CLOSE}\n你是任务分派者……"
        ))
    };
    let messages = vec![
        text_of("给登录页加验证码", "user"),
        // 第一次出方案：没通过校验的尝试 → 引擎带着纠正说明又问了一次 → 落地第一版。
        message("user", vec![marked("dispatch")]),
        message(
            "assistant",
            vec![
                ContentBlock::Thinking {
                    thinking: "先看看项目".into(),
                },
                text_block(rejected),
            ],
        ),
        message("user", vec![marked("dispatch")]),
        message(
            "assistant",
            vec![
                ContentBlock::ToolUse {
                    id: "call-1".into(),
                    name: "read".into(),
                    input: serde_json::json!({ "path": "README.md" }),
                    view: None,
                },
                text_block(&first),
            ],
        ),
        message(
            "user",
            vec![ContentBlock::ToolResult {
                tool_use_id: "call-1".into(),
                content: serde_json::json!("README"),
                is_error: false,
                details: None,
            }],
        ),
        text_of("现在到哪了？", "user"),
        text_of("在第 1 步。", "assistant"),
        text_of(&format!("{}复核一下", marker("review")), "user"),
        text_of(DONE, "assistant"),
        text_of("先只做登录页", "user"),
        text_of("好。\n\n```jishu-action\n{\"type\": \"replan\", \"instruction\": \"先只做登录页\"}\n```", "assistant"),
        text_of(&format!("{}任务已经开始执行，用户要求你调整方案", marker("replan")), "user"),
        message(
            "assistant",
            vec![
                ContentBlock::Thinking {
                    thinking: "改一下".into(),
                },
                text_block(&second),
            ],
        ),
    ];
    let shown = project_lead_engine_turns(messages, &adopted);
    assert_eq!(
        shown.iter().map(|m| m.role.as_str()).collect::<Vec<_>>(),
        vec![
            "user", "assistant", "assistant", "user", "user", "assistant", "user", "assistant", "assistant"
        ],
        "目标、出方案那一轮（思考 → 工具调用 → 工具结果）、人问、答、人要求调整、主智能体的话、新方案卡片"
    );
    let texts = |m: &Message| -> Vec<String> {
        m.content
            .iter()
            .map(|b| match b {
                ContentBlock::Text { text, .. } => text.clone(),
                ContentBlock::Thinking { thinking } => format!("[思考]{thinking}"),
                ContentBlock::ToolUse { name, .. } => format!("[工具]{name}"),
                ContentBlock::ToolResult { content, .. } => format!("[结果]{content}"),
                _ => "[其它]".to_string(),
            })
            .collect()
    };
    assert_eq!(texts(&shown[0]), vec!["给登录页加验证码"]);
    // 没通过校验的那条回复：思考留着，写给引擎的文字不留。
    assert_eq!(texts(&shown[1]), vec!["[思考]先看看项目"]);
    // 落地第一版的那条：工具调用留着，旧版方案的文字不留、也不留卡片（用户裁决：旧版不留）。
    assert_eq!(texts(&shown[2]), vec!["[工具]read"]);
    assert_eq!(texts(&shown[3]), vec!["[结果]\"README\""]);
    assert_eq!(texts(&shown[4]), vec!["现在到哪了？"]);
    assert_eq!(texts(&shown[5]), vec!["在第 1 步。"]);
    assert_eq!(texts(&shown[6]), vec!["先只做登录页"]);
    // v0.10.3 需求2 前半：replan 的动作块不再画「主智能体的决定」小条——被往来卡片取代，
    // 动作块从显示文字里拿掉，前后的话照留。
    assert_eq!(texts(&shown[7]), vec!["好。"]);
    let last = texts(&shown[8]);
    assert_eq!(last.len(), 2, "思考 + 卡片：{last:?}");
    assert_eq!(last[0], "[思考]改一下");
    let card = serde_json::from_str::<serde_json::Value>(
        last[1]
            .trim_start_matches(&format!("```{PLAN_CARD_LANGUAGE}\n"))
            .trim_end_matches("\n```"),
    )
    .unwrap();
    assert_eq!(card["latest"], true);
    assert_eq!(card["adjusted"], true);
    assert_eq!(card["reason"], "先只做登录页");
    assert_eq!(card["plan"]["steps"].as_array().unwrap().len(), 2);
    assert!(
        !shown.iter().any(|m| m.content.iter().any(|b| matches!(b, ContentBlock::Text { text, .. } if text.contains("没通过校验") || text.contains("任务分派者") || text.contains("做得不错")))),
        "没通过校验的尝试、引擎的提示词、复核轮次都不给人看"
    );
    assert!(
        !shown.iter().any(|m| m.content.iter().any(|b| matches!(b, ContentBlock::Text { text, .. } if text.contains("\"title\"") && !text.starts_with("```")))),
        "方案 JSON 原文不给人看"
    );
}

#[test]
fn without_records_the_lead_session_reads_as_before() {
    let messages = vec![
        text_of("给登录页加验证码", "user"),
        text_of(&format!("{}你是任务分派者", marker("dispatch")), "user"),
        text_of(&plan(&[("s1", "干活", PROJECT_A, &[])]), "assistant"),
        text_of("现在到哪了？", "user"),
        text_of("在第 1 步。", "assistant"),
    ];
    let shown = project_lead_engine_turns(messages.clone(), &[]);
    assert_eq!(
        shown.iter().map(|m| m.role.as_str()).collect::<Vec<_>>(),
        vec!["user", "user", "assistant"]
    );
    assert_eq!(
        hide_lead_engine_turns(messages).len(),
        shown.len(),
        "老入口 = 没有记录时的样子"
    );
}

/// 调整方案后分派者原样再输出一遍：两条 `plan_adopted` 的方案内容相同。卡片照出，而且只出一张、出在最后
/// 那一条上。（按内容从头找记录，两条消息都对不上「最后一版」：一张卡片都不出，任务停在「方案待确认」，
/// 会话里却没有「开始执行」。）
#[test]
fn the_same_plan_output_twice_still_gets_exactly_one_card_on_the_last_one() {
    let same = plan(&[("s1", "登录页", PROJECT_A, &[])]);
    let adopted = vec![
        adopted_of(&same, None),
        adopted_of(&same, Some("原样再来一遍")),
    ];
    let messages = vec![
        text_of(&format!("{}你是任务分派者", marker("dispatch")), "user"),
        text_of(&same, "assistant"),
        text_of("原样再来一遍", "user"),
        text_of(&format!("{}调整方案", marker("replan")), "user"),
        text_of(&same, "assistant"),
    ];
    let shown = project_lead_engine_turns(messages, &adopted);
    let texts = |m: &Message| -> Vec<String> {
        m.content
            .iter()
            .map(|b| match b {
                ContentBlock::Text { text, .. } => text.clone(),
                _ => "[其它]".to_string(),
            })
            .collect()
    };
    assert_eq!(
        shown.len(),
        2,
        "人的话 + 一张卡片：{:?}",
        shown.iter().map(texts).collect::<Vec<_>>()
    );
    assert_eq!(texts(&shown[0]), vec!["原样再来一遍"]);
    let card_text = texts(&shown[1]);
    let card = card_text[0].as_str();
    assert!(
        card.starts_with(&format!("```{PLAN_CARD_LANGUAGE}\n")),
        "{card}"
    );
    assert!(
        card.contains("\"reason\":\"原样再来一遍\""),
        "卡片是最后那一条：{card}"
    );
}

/// 是不是引擎轮次，回放和直播同一个判法（只认标记前缀）：人手打的内部标记没带 kind，两边都不给人看。
#[test]
fn a_marker_without_a_kind_is_an_engine_turn_on_replay_too() {
    use crate::agent::internal_prompts::{is_engine_turn, LEAD_TURN_CLOSE, LEAD_TURN_OPEN};
    let prompt = format!("{LEAD_TURN_OPEN}{LEAD_TURN_CLOSE}\n你是任务分派者……");
    assert!(is_engine_turn(&prompt), "直播：只认标记前缀，不交用户消息");
    let shown = project_lead_engine_turns(
        vec![text_of(&prompt, "user"), text_of("内部回答", "assistant")],
        &[],
    );
    assert!(shown.is_empty(), "回放：同一个判法——整轮不给人看");
}

#[test]
fn the_marker_kind_is_read_and_non_engine_messages_have_none() {
    assert_eq!(
        crate::command_center::talk::engine_turn_kind(&text_of(&marker("replan"), "user"))
            .as_deref(),
        Some("replan")
    );
    assert_eq!(
        crate::command_center::talk::engine_turn_kind(&text_of("你好", "user")),
        None
    );
    assert_eq!(
        crate::command_center::talk::engine_turn_kind(&text_of(&marker("review"), "assistant")),
        None
    );
}

#[tokio::test]
async fn landing_a_plan_records_it_and_a_replan_records_another() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(&task.id, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    h.settle().await;
    // 分派者的会话号解析出来之后，档案里才认得「这是分派者的会话」。
    let pending = h.dispatcher_key(1).await;
    resolve_lead(&h, &pending, LEAD_REAL).await;
    let adopted = h.svc.adopted_plans(LEAD_REAL);
    assert_eq!(adopted.len(), 1, "第一次出的方案记一笔");
    assert_eq!(adopted[0]["batch_no"], 1);
    assert_eq!(adopted[0]["adjusted"], false);
    assert!(adopted[0]["reason"].is_null());
    assert_eq!(adopted[0]["plan"]["steps"].as_array().unwrap().len(), 1);
    assert_eq!(adopted[0]["plan"]["steps"][0]["title"], "干活");
    assert!(h.svc.adopted_plans("not-a-lead-session").is_empty());

    human_turn(
        &h,
        &pending,
        "好。\n\n```jishu-action\n{\"type\": \"replan\", \"instruction\": \"先只做登录页\"}\n```",
    )
    .await;
    h.await_dispatcher(2).await;
    h.dispatcher_reply(2, &plan(&[("s1", "登录页", PROJECT_A, &[])]))
        .await;
    h.settle().await;
    let adopted = h.svc.adopted_plans(LEAD_REAL);
    assert_eq!(adopted.len(), 2, "调整后的方案再记一笔");
    assert_eq!(adopted[1]["adjusted"], true);
    assert_eq!(adopted[1]["reason"], "先只做登录页");
    assert_eq!(adopted[1]["plan"]["steps"][0]["title"], "登录页");
}

// ── v0.10.3 需求3 批次05：调整方案没成 → 交回主智能体让它改了再交（自动重试）──

/// 让主智能体经动作块交一次 replan、考卷三轮全都答不上 JSON（校验不过）。
async fn replan_failing_validation(h: &Harness, pending: &str, ask_base: usize) {
    human_turn(
        h,
        pending,
        "好。\n\n```jishu-action\n{\"type\": \"replan\", \"instruction\": \"随便改改\"}\n```",
    )
    .await;
    for offset in 0..3 {
        h.await_dispatcher(ask_base + offset).await;
        h.dispatcher_reply(ask_base + offset, "这不是 JSON，就是一段话").await;
    }
}

/// 校验没过别急着停：失败原因交回主会话（引子 + 话术块，回放剥块），时间线记一笔，计数记一轮。
#[tokio::test]
async fn a_failed_replan_is_handed_back_to_the_lead_for_an_auto_retry() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(&task.id, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    h.settle().await;
    let pending = h.dispatcher_key(1).await;
    resolve_lead(&h, &pending, LEAD_REAL).await;

    replan_failing_validation(&h, &pending, 2).await;
    h.settle().await;

    let msgs = h.lead_messages();
    assert_eq!(msgs.len(), 1, "失败原因交回主会话一次：{msgs:?}");
    assert!(
        msgs[0].contains("调整方案没有成功（第 1/2 次自动重试）"),
        "引子带轮数：{:?}",
        msgs[0]
    );
    assert!(msgs[0].contains("输出里没有 JSON 对象"), "带上原因：{:?}", msgs[0]);
    assert!(
        msgs[0].contains(TASK_REPLAN_RETRY_OPEN),
        "话术块带标记：{:?}",
        msgs[0]
    );
    // 回放剥掉话术块，用户气泡只剩引子。
    let shown = crate::agent::internal_prompts::strip_internal_prompts(&msgs[0]);
    assert!(
        !shown.contains("再交一次"),
        "话术块回放时剥掉：{shown:?}"
    );
    assert!(shown.contains("调整方案没有成功"), "引子留在气泡里：{shown:?}");
    assert!(h.has_kind("replan_retry"), "时间线记交回一笔");
    assert!(!h.has_kind("replan_retry_gave_up"), "还没到停下等人的时候");
}

/// 连续三轮都没过：前两轮各交回一次，第三轮不再交回，时间线记「停下等人」。
#[tokio::test]
async fn the_handback_stops_after_max_rounds_and_asks_the_human() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(&task.id, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    h.settle().await;
    let pending = h.dispatcher_key(1).await;
    resolve_lead(&h, &pending, LEAD_REAL).await;

    // 第 1、2 轮：各交回一次。
    replan_failing_validation(&h, &pending, 2).await;
    h.settle().await;
    replan_failing_validation(&h, &pending, 5).await;
    h.settle().await;
    assert_eq!(h.lead_messages().len(), 2, "前两轮各交回一次");
    assert!(h.lead_messages()[1].contains("第 2/2 次自动重试"), "{:?}", h.lead_messages()[1]);

    // 第 3 轮：不再交回，停下等人。
    replan_failing_validation(&h, &pending, 8).await;
    h.settle().await;
    assert_eq!(
        h.lead_messages().len(),
        2,
        "第三轮不再交回：{:?}",
        h.lead_messages()
    );
    assert!(h.has_kind("replan_retry_gave_up"), "时间线记停下等人一笔");
}

/// 中间调成一次：计数清零，之后的失败又从第 1 轮交回。
#[tokio::test]
async fn a_successful_replan_resets_the_retry_rounds() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(&task.id, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    h.settle().await;
    let pending = h.dispatcher_key(1).await;
    resolve_lead(&h, &pending, LEAD_REAL).await;

    // 没成一次：交回第 1 轮。
    replan_failing_validation(&h, &pending, 2).await;
    h.settle().await;
    assert_eq!(h.lead_messages().len(), 1);

    // 调成了：方案落地，计数清零。
    human_turn(
        &h,
        &pending,
        "好。\n\n```jishu-action\n{\"type\": \"replan\", \"instruction\": \"把标题改对\"}\n```",
    )
    .await;
    h.await_dispatcher(5).await;
    h.dispatcher_reply(5, &plan(&[("s1", "干活（改）", PROJECT_A, &[])]))
        .await;
    h.settle().await;
    assert_eq!(h.lead_messages().len(), 1, "成功不交回");

    // 再没成一次：又从第 1 轮交回（计数清过零）。
    replan_failing_validation(&h, &pending, 6).await;
    h.settle().await;
    let msgs = h.lead_messages();
    assert_eq!(msgs.len(), 2, "清零后的失败照常交回：{msgs:?}");
    assert!(
        msgs[1].contains("第 1/2 次自动重试"),
        "从头计，不是第 2/2：{:?}",
        msgs[1]
    );
}

/// 超时不是参数问题：不交回。
#[tokio::test]
async fn a_timed_out_replan_is_not_handed_back() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(&task.id, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    h.settle().await;
    let pending = h.dispatcher_key(1).await;
    resolve_lead(&h, &pending, LEAD_REAL).await;

    human_turn(
        &h,
        &pending,
        "好。\n\n```jishu-action\n{\"type\": \"replan\", \"instruction\": \"随便改改\"}\n```",
    )
    .await;
    h.await_dispatcher(2).await;
    h.clock.advance_secs(600);
    until(|| h.lead_messages().is_empty() && h.has_kind("plan_issue")).await;
    h.settle().await;
    assert!(h.lead_messages().is_empty(), "超时不交回：{:?}", h.lead_messages());
    assert!(!h.has_kind("replan_retry"));
    assert!(h.has_kind("plan_issue"), "超时照旧记 plan_issue");
}

// ── 装包后第四轮反馈实测：动作块没收尾 / 写坏 ──

#[test]
fn an_action_block_without_a_closing_fence_still_counts_and_a_broken_one_is_reported() {
    // flash 回答到结尾常常不写收尾的 ```：后面的全当块内容。
    let unclosed = "好的，改成两步。\n\n```jishu-action\n{\"type\": \"replan\", \"instruction\": \"先只做登录页\"}";
    assert_eq!(
        read_lead_action(unclosed),
        LeadAction::Action(TalkAction::Replan {
            instruction: "先只做登录页".into()
        })
    );
    // 成对的照旧；写坏的明说，不一声不响。
    assert_eq!(
        read_lead_action(
            "```jishu-action\n{\"type\": \"instruct\", \"step\": 2, \"text\": \"用示例配置\"}\n```"
        ),
        LeadAction::Action(TalkAction::Instruct {
            step: "2".into(),
            text: "用示例配置".into()
        })
    );
    assert_eq!(
        read_lead_action("```jishu-action\n{not json}\n```"),
        LeadAction::Malformed
    );
    assert_eq!(
        read_lead_action("```jishu-action\n{\"type\": \"replan\"}\n```"),
        LeadAction::Malformed
    );
    assert_eq!(read_lead_action("只是说说。"), LeadAction::None);
}

// ── 装包后第八轮反馈复测（SF-4b）：动作块围成了四个反引号 ──

#[test]
fn an_action_block_fenced_with_more_than_three_backticks_still_counts() {
    // flash 的一句回答里带着行内代码，动作块围成了四个。只认三个时语言标记前多出一个反引号、对不上，
    // 这个动作块被当成没有。
    let four = "好，不填。\n\n````jishu-action\n{\"type\": \"plan\", \"acceptance\": \"\"}\n````";
    assert_eq!(
        read_lead_action(four),
        LeadAction::Action(TalkAction::Plan {
            acceptance: None,
            plan: None
        })
    );
    // 开头三个、收尾四个，后面还有话和第二个动作块：最后一个动作块照旧算数（这条在 HEAD 的写法下也是绿的，留作护栏；
    // 「收尾整串吃掉、多出来的反引号不留在句子里」由下面 tidy 那条钉着——三轮评审 R3）。
    let mixed = "好。\n```jishu-action\n{\"type\": \"replan\", \"instruction\": \"先只做登录页\"}\n````\n再改一下：\n```jishu-action\n{\"type\": \"instruct\", \"step\": \"2\", \"text\": \"用示例配置\"}\n```";
    assert_eq!(
        read_lead_action(mixed),
        LeadAction::Action(TalkAction::Instruct {
            step: "2".into(),
            text: "用示例配置".into(),
        })
    );
    // 开头四个、没收尾。
    let open_four =
        "````jishu-action\n{\"type\": \"plan\", \"acceptance\": \"登录必须先过验证码\"}";
    assert_eq!(
        read_lead_action(open_four),
        LeadAction::Action(TalkAction::Plan {
            acceptance: Some("登录必须先过验证码".into()),
            plan: None,
        })
    );
    // 正文里的行内代码（一个、两个反引号）不算围栏；四个反引号里包着的别的语言不是动作块。
    assert_eq!(
        read_lead_action("先跑 `npm test`，再看 ``README``。"),
        LeadAction::None
    );
    assert_eq!(
        read_lead_action("````json\n{\"type\": \"plan\"}\n````"),
        LeadAction::None
    );
    // 句子中间一段三个反引号的行内代码、换行再写动作块：前面那段不成块，真动作块照旧认（二轮评审 R2-A P2-5：
    // 收尾围栏要是从语言行之后找，真动作块的开头会被当成前一段的收尾吃掉）。
    assert_eq!(
        read_lead_action("收到。```x```\n```jishu-action\n{\"type\": \"replan\", \"instruction\": \"先只做登录页\"}\n```"),
        LeadAction::Action(TalkAction::Replan {
            instruction: "先只做登录页".into(),
        })
    );
    // 开头四个收尾三个、五个反引号、Windows 换行、围栏前面有缩进（三轮评审 R3：这几种以前只推演过、没有用例）。
    let plan = LeadAction::Action(TalkAction::Plan {
        acceptance: None,
        plan: None,
    });
    assert_eq!(
        read_lead_action("````jishu-action\n{\"type\": \"plan\", \"acceptance\": \"\"}\n```"),
        plan
    );
    assert_eq!(
        read_lead_action("`````jishu-action\n{\"type\": \"plan\", \"acceptance\": \"\"}\n`````"),
        plan
    );
    let replan = LeadAction::Action(TalkAction::Replan {
        instruction: "先只做登录页".into(),
    });
    assert_eq!(
        read_lead_action("好。\r\n```jishu-action\r\n{\"type\": \"replan\", \"instruction\": \"先只做登录页\"}\r\n```\r\n"),
        replan
    );
    assert_eq!(
        read_lead_action("好。\n   ```jishu-action\n{\"type\": \"replan\", \"instruction\": \"先只做登录页\"}\n   ```"),
        replan
    );
}

#[test]
fn a_bare_action_json_at_the_end_of_the_reply_still_counts() {
    // 同一天复测 SF-3：flash 有一次把动作直接贴在话的后面，一个反引号都没写。只认「结尾就是它」的那一个。
    let bare = "任务目标很明确。\n\n1. 只建这一个文件；\n2. 共 10 章。\n{\"type\": \"plan\", \"acceptance\": \"只建 novel-plan.md；共 10 章\"}";
    assert_eq!(
        read_lead_action(bare),
        LeadAction::Action(TalkAction::Plan {
            acceptance: Some("只建 novel-plan.md；共 10 章".into()),
            plan: None,
        })
    );
    // 多行排版的也算。
    let pretty =
        "好，调整方案。\n{\n  \"type\": \"replan\",\n  \"instruction\": \"先只做登录页\"\n}\n";
    assert_eq!(
        read_lead_action(pretty),
        LeadAction::Action(TalkAction::Replan {
            instruction: "先只做登录页".into(),
        })
    );
    // JSON 后面还有话：不是「结尾就是它」。
    assert_eq!(
        read_lead_action(
            "{\"type\": \"replan\", \"instruction\": \"先只做登录页\"} 可以这样改吗？"
        ),
        LeadAction::None
    );
    // 围栏里包着的（别的语言标记，收没收尾都一样）是在举例说明格式，不交给引擎。
    assert_eq!(
        read_lead_action("动作块这样写：\n```json\n{\"type\": \"replan\", \"instruction\": \"先只做登录页\"}\n```"),
        LeadAction::None
    );
    assert_eq!(
        read_lead_action(
            "动作块这样写：\n```json\n{\"type\": \"replan\", \"instruction\": \"先只做登录页\"}"
        ),
        LeadAction::None
    );
    // 前面有过成对的围栏（比如它贴了一段代码），末尾的裸动作照样认。
    assert_eq!(
        read_lead_action(
            "先看：\n```bash\nls\n```\n好，出方案。\n{\"type\": \"plan\", \"acceptance\": \"\"}"
        ),
        LeadAction::Action(TalkAction::Plan {
            acceptance: None,
            plan: None
        })
    );
    // 末尾的 JSON 不是动作：不认，也不当成写坏（没有围栏，说不准它是不是想交给引擎）。
    assert_eq!(
        read_lead_action("任务信息如下：\n{\"title\": \"demo\", \"steps\": 3}"),
        LeadAction::None
    );
    assert_eq!(read_lead_action("{\"type\": \"replan\"}"), LeadAction::None);
    // 没写 acceptance 的 plan 动作 = 不填（acceptance 本来就可以不写，和围栏写法同一个口径；三轮评审 R3：
    // 以前只钉了 replan 缺必填项的那一半）。
    assert_eq!(
        read_lead_action("好，不填。\n{\"type\": \"plan\"}"),
        LeadAction::Action(TalkAction::Plan {
            acceptance: None,
            plan: None
        })
    );
}

#[tokio::test]
async fn a_plan_action_the_lead_wrote_in_an_unusual_shape_moves_the_task_on() {
    // 真实失败（同一天复测）：SF-4b 那次围栏写成了四个反引号、SF-3 那次一个围栏都没写——两种写法引擎都没认出来，
    // 任务一直停在待出方案。逐个写法建一个任务，都要往下走。
    for reply in [
        "好，不填，按我说的口径做。\n\n````jishu-action\n{\"type\": \"plan\", \"acceptance\": \"\"}\n````",
        "任务目标很明确，验收标准我定了三条。\n{\"type\": \"plan\", \"acceptance\": \"\"}",
    ] {
        let h = Harness::new();
        let (task, key) = start_from_conversation(&h).await;
        h.push(&key, vec![text_event(reply), complete_event()]);
        h.tick_now().await;
        let moved = h.task(&task.id);
        assert_eq!(moved.status, TaskStatus::Dispatching, "动作要认得出，任务才能往下走：{reply}");
        assert_eq!(moved.acceptance, None);
        assert!(h.has_event("验收标准不填，正在请分派者拆分步骤"));
        h.await_dispatcher(2).await;
        assert_eq!(h.dispatcher_calls(), 2, "照样去请它出方案：{reply}");
    }
}

#[test]
fn the_action_fence_is_tidied_when_the_lead_session_is_read() {
    // 围栏写在句子中间、没有收尾：读出来另起一行并补上收尾，界面才画得出「主智能体的决定」。
    let messy = "收到，改成两步。```jishu-action\n{\"type\": \"replan\", \"instruction\": \"先只做登录页\"}";
    assert_eq!(
        tidy_action_fence(messy),
        "收到，改成两步。\n```jishu-action\n{\"type\": \"replan\", \"instruction\": \"先只做登录页\"}\n```"
    );
    // 成对的、后面还有话的：原样。
    let tidy =
        "好。\n\n```jishu-action\n{\"type\": \"replan\", \"instruction\": \"x\"}\n```\n再补一句";
    assert_eq!(tidy_action_fence(tidy), tidy);
    assert_eq!(tidy_action_fence("只是说说。"), "只是说说。");
    // 围栏写成四个反引号：按三个画，前后多出来的反引号不留在会话里。
    let four = "好，不填。\n\n````jishu-action\n{\"type\": \"plan\", \"acceptance\": \"\"}\n````\n后面还有话。";
    assert_eq!(
        tidy_action_fence(four),
        "好，不填。\n\n```jishu-action\n{\"type\": \"plan\", \"acceptance\": \"\"}\n```\n后面还有话。"
    );
    // 正文里提到语言标记、前面没有围栏：原样。
    let mention = "正文里提到 jishu-action 这个语言标记，不是围栏。";
    assert_eq!(tidy_action_fence(mention), mention);
    // 结尾没加代码块的动作（引擎认得出）：读会话时补上围栏，界面才画得出那颗小条（三轮评审 R3）。
    let bare = "任务目标很明确。\n{\"type\": \"plan\", \"acceptance\": \"\"}";
    assert_eq!(
        tidy_action_fence(bare),
        "任务目标很明确。\n\n```jishu-action\n{\"type\": \"plan\", \"acceptance\": \"\"}\n```"
    );
    // 结尾的 JSON 不是动作：不补。
    let not_action = "任务信息如下：\n{\"title\": \"demo\", \"steps\": 3}";
    assert_eq!(tidy_action_fence(not_action), not_action);
    // 读会话：人的那一轮里分派者的回答被理整齐，人自己那句不动。
    // v0.10.3 需求2 前半：replan 这类动作块不再画「主智能体的决定」小条——被往来卡片
    // 整个取代，文字路径的动作块从显示文字里拿掉，前后的话照留；plan（验收标准）照旧。
    let messages = vec![
        text_of("把方案改成两步", "user"),
        text_of(messy, "assistant"),
    ];
    let shown = project_lead_engine_turns(messages, &[]);
    let text_at = |i: usize| match &shown[i].content[0] {
        ContentBlock::Text { text, .. } => text.as_str(),
        _ => "",
    };
    assert_eq!(text_at(1), "收到，改成两步。");
    assert_eq!(text_at(0), "把方案改成两步");
}

#[tokio::test]
async fn a_malformed_action_block_is_noted_instead_of_being_dropped() {
    let h = Harness::new();
    h.start_single(Tier::FullAuto).await;
    let lead = h.dispatcher_key(1).await;
    human_turn(
        &h,
        &lead,
        "好的。\n\n```jishu-action\n{\"type\": \"replan\"}\n```",
    )
    .await;
    assert!(h.has_event("它写的动作块认不出来，没有执行"));
    assert!(
        !h.has_event("分派者按你的意思调整方案"),
        "写坏的动作块不能被执行"
    );
}

// ── 在会话里直接发起任务（CT-G1 ~ CT-G6）──
//
// 用户原话：「可以通过会话直接发起任务」；裁决：「是取默认值，只是现在任务发起有做什么和验收标准，如果用户
// 的会话中提炼不出验收标准，agent需要问一下用户，用户可以让选择不填，这样填写的内容和看板是一致的」。

const FIRST_WORDS: &str = "给登录页加验证码";
const PLAN_ACTION: &str = "好的。验收标准：登录必须先过验证码。\n\n```jishu-action\n{\"type\": \"plan\", \"acceptance\": \"登录必须先过验证码\"}\n```";

async fn start_from_conversation(h: &Harness) -> (Task, String) {
    // 界面把用户那句话同时当目标（goal）和会话里的第一句（message）传进来。
    start_from_conversation_req(h, gated_request(Tier::FullAuto)).await
}

/// 同上，建任务的那份请求由调用方给（auto_run 不同的用例用）。
async fn start_from_conversation_req(h: &Harness, mut req: CreateTaskRequest) -> (Task, String) {
    req.goal = FIRST_WORDS.to_string();
    req.acceptance = None;
    let task = h
        .svc
        .start_task_from_conversation(req, FIRST_WORDS, None)
        .await
        .expect("在会话里发起");
    let key = h.dispatcher_key(1).await;
    // 会话建好、真实会话号解析出来（真实运行时里会话一建好就发 SessionResolved）。
    h.push(
        &key,
        vec![TapEvent::SessionResolved {
            native_id: LEAD_REAL.to_string(),
        }],
    );
    h.tick_now().await;
    assert!(h.svc.is_tracked(LEAD_REAL), "真实会话号也认得");
    (task, key)
}

#[tokio::test]
async fn starting_from_the_conversation_sends_the_users_words_to_a_fresh_lead_session() {
    let h = Harness::new();
    let (task, key) = start_from_conversation(&h).await;
    // 任务建好了，但还没出方案：主智能体先定验收标准（自己定，或问用户）。
    assert_eq!(task.status, TaskStatus::Pending);
    assert_eq!(task.goal, FIRST_WORDS);
    assert_eq!(task.acceptance, None);
    assert!(h.has_event("任务已创建，主智能体正在准备方案"));
    assert!(key.starts_with("pending-"), "主智能体的会话是新开的：{key}");
    let send = h.dispatcher_send(1);
    assert_eq!(send.agent_id, DISPATCHER);
    assert!(send.session_id.is_none());
    // 那句话就是会话里的第一句（人看得见），后面附上「定验收标准、直接出方案」的说明（回放时剥掉）。
    assert!(send.message.starts_with(FIRST_WORDS), "{}", send.message);
    assert!(send.message.contains(TASK_TALK_OPEN));
    assert!(send.message.contains("【现在要做的事】"));
    assert!(send.message.contains("验收标准由你来定"));
    // 这一轮是人和主智能体的对话，不是引擎问它：事件照常发界面。
    assert!(h.svc.ui_followable_turn(&key, true));
    // 只有这一轮在跑：引擎没有去请它出方案。
    assert_eq!(h.dispatcher_calls(), 1);
}

/// v0.10.2 需求2 第 3 件：发起那一次前端按普通发送起了直播（页面用直播渲染画「正在赶来」），后台起主智能体
/// 那一轮要用前端给的编号——事件按同一个键发给前端，前端起的那条直播才接得上；建任务本身不变。
#[tokio::test]
async fn starting_from_the_conversation_runs_the_turn_under_the_frontends_live_key() {
    let h = Harness::new();
    let mut req = gated_request(Tier::FullAuto);
    req.goal = FIRST_WORDS.to_string();
    req.acceptance = None;
    let task = h
        .svc
        .start_task_from_conversation(req, FIRST_WORDS, Some("pending-frontend-live"))
        .await
        .expect("在会话里发起");
    // 建任务那一段不变：任务照建、那句话照发（附任务现状块）。
    assert_eq!(task.status, TaskStatus::Pending);
    // 发起是后台任务：等那一轮真的发出去再对编号。
    assert_eq!(
        h.dispatcher_key(1).await,
        "pending-frontend-live",
        "主智能体这一轮用前端给的直播编号"
    );
    let send = h.dispatcher_send(1);
    assert_eq!(
        send.pending_key.as_deref(),
        Some("pending-frontend-live"),
        "主智能体这一轮用前端给的直播编号"
    );
    assert!(send.message.starts_with(FIRST_WORDS), "{}", send.message);
    assert!(send.message.contains(TASK_TALK_OPEN));
    // 事件出口按同一个键分发（追踪按它登记）。
    assert!(
        h.svc.is_tracked("pending-frontend-live"),
        "这一轮按前端给的编号追踪"
    );
    assert!(
        h.svc.ui_followable_turn("pending-frontend-live", true),
        "这一轮的事件照常发界面"
    );
}

/// 这三个用例共用进程级的一次性意图登记表（thinking_scope）：分派者用别的用例不用的
/// 智能体号，而且三个用例之间也各不相同——登记表是全局的，并行时同一个号会互相把对方
/// 的档位取走（12-14 全库跑的时候三条共用一个号，「没选档位」那条取走了「选了档位」那条的）。
const THINK_AGENT_HANDS: &str = "dispatcher-thinking-hands";
const THINK_AGENT_NONE: &str = "dispatcher-thinking-none";
const THINK_AGENT_FAIL: &str = "dispatcher-thinking-fail";
/// 并发用例专属：两个发起同一家分派者。登记表是全局的，智能体号必须别家不用
/// （连本文件其它用例也不用）——并行时同一个号会互相把对方的档位取走。
const THINK_AGENT_PAIR: &str = "dispatcher-thinking-pair";

/// 以 `agent` 为分派者、在会话里发起（不用 `start_from_conversation`：那个按
/// [`DISPATCHER`] 数分派者的调用）。发起是后台任务，等到它发出去。
async fn start_for_thinking(h: &Harness, agent: &str, fail_first: bool) {
    if fail_first {
        h.launcher.fail_send(1, "Agent not found: ghost");
    }
    let mut req = gated_request(Tier::FullAuto);
    req.dispatcher_agent_id = agent.to_string();
    h.svc
        .start_task_from_conversation(req, FIRST_WORDS, None)
        .await
        .expect("在会话里发起");
    until(|| h.launcher.sends().iter().any(|r| r.agent_id == agent)).await;
}

/// 发起页选的思考档位随这次发起走：界面把它记成「这家智能体的下一个新会话」的一次性意图
/// （和人在输入框里发新对话同一条路），发起把它取走、按**这一次发起的临时键**交给运行时
/// ——起会话时按同一个键取走、在这个会话上生效。取走之后登记表里不再留着它：之后随便哪个
/// 新会话都不会误领这份档位。
#[tokio::test]
async fn starting_from_the_conversation_hands_the_picked_thinking_level_to_the_runtime() {
    let h = Harness::new();
    crate::thinking_scope::set_for_next_new_session(THINK_AGENT_HANDS, "high");
    start_for_thinking(&h, THINK_AGENT_HANDS, false).await;
    let key = h.launcher.sends()[0]
        .pending_key
        .clone()
        .expect("发起带临时键");
    assert_eq!(
        h.launcher.thinking_handoffs(),
        vec![(key, Some("high".to_string()))],
        "档位按这一次发起的临时键交接"
    );
    assert_eq!(
        crate::thinking_scope::pending_choice(None, THINK_AGENT_HANDS),
        None,
        "一次性：发起取走了，登记表里不再有"
    );
}

/// 没选档位就发起：什么都不交（主智能体的会话照模型默认档位跑，和以前一样）。
#[tokio::test]
async fn starting_without_a_picked_thinking_level_hands_over_nothing() {
    let h = Harness::new();
    start_for_thinking(&h, THINK_AGENT_NONE, false).await;
    assert!(h.launcher.thinking_handoffs().is_empty());
}

/// 交出去的档位没能随第一句发出去（发起失败了）：按自己的临时键收回来，别让它溜进
/// 之后随便哪个新会话。
#[tokio::test]
async fn a_failed_launch_takes_the_handed_thinking_level_back() {
    let h = Harness::new();
    crate::thinking_scope::set_for_next_new_session(THINK_AGENT_FAIL, "high");
    start_for_thinking(&h, THINK_AGENT_FAIL, true).await;
    h.wait_event("没能把这句话发给主智能体").await;
    let key = h.launcher.sends()[0]
        .pending_key
        .clone()
        .expect("失败的发起也带着自己的临时键");
    assert_eq!(
        h.launcher.thinking_handoffs(),
        vec![(key.clone(), Some("high".to_string())), (key, None),],
        "收回来的也是自己的临时键"
    );
    assert_eq!(
        crate::thinking_scope::pending_choice(None, THINK_AGENT_FAIL),
        None
    );
}

/// 评审遗留第 1 条：两个发起几乎同时（同一家分派者、档位不同），各按自己的临时键交接、
/// 互不覆盖；一个发起失败只清自己的键，另一个的档位还在自己的键上等着起会话。
#[tokio::test]
async fn concurrent_launches_hand_levels_under_their_own_keys_and_a_failure_clears_only_its_own() {
    let h = Harness::new();
    // 第一次发起：页面选了 high，照常发出去。
    crate::thinking_scope::set_for_next_new_session(THINK_AGENT_PAIR, "high");
    start_for_thinking(&h, THINK_AGENT_PAIR, false).await;
    // 第二次发起：同一个分派者、页面另选了 low；让它失败（并发场景里「后发的先退场」）。
    crate::thinking_scope::set_for_next_new_session(THINK_AGENT_PAIR, "low");
    h.launcher.fail_send(2, "Agent not found: ghost");
    let mut req = gated_request(Tier::FullAuto);
    req.dispatcher_agent_id = THINK_AGENT_PAIR.to_string();
    h.svc
        .start_task_from_conversation(req, FIRST_WORDS, None)
        .await
        .expect("在会话里发起");
    until(|| h.launcher.sends().len() >= 2).await;
    h.wait_event("没能把这句话发给主智能体").await;
    // 两次交接各按各自的临时键，档位互不覆盖（按智能体号记的时候这里只有一号，后发覆盖先发）。
    let sends = h.launcher.sends();
    let key_a = sends[0].pending_key.clone().expect("发起带临时键");
    let key_b = sends[1].pending_key.clone().expect("发起带临时键");
    assert_ne!(key_a, key_b, "两个发起各是各的临时键");
    assert_eq!(
        h.launcher.thinking_handoffs(),
        vec![
            (key_a, Some("high".to_string())),
            (key_b.clone(), Some("low".to_string())),
            (key_b, None),
        ],
        "交接按各自的临时键；失败只收回自己的（没有清到第一个发起的键）"
    );
}

/// 在会话里发起的第一轮，主智能体带不带 `jishu_action` 工具同样问接入层（`set_lead_action_tool_probe`）：
/// 接入层说「这家带」，这一轮的说明块就是调工具的措辞，和人在分派者会话里说话时一致。
/// 以前这里写死了「把动作块写在回复里」——主智能体明明带着工具，却被要求写在文字里
///（2026-12-11 集中测试：模型照着写了一段话、没带动作块，任务一直停在「定验收标准」）。
#[tokio::test]
async fn starting_from_the_conversation_asks_the_host_whether_the_lead_has_the_tool() {
    let h = Harness::new();
    h.svc
        .set_lead_action_tool_probe(Arc::new(|agent_id| agent_id == DISPATCHER));
    let (_task, _key) = start_from_conversation(&h).await;
    let send = h.dispatcher_send(1);
    assert!(send.message.starts_with(FIRST_WORDS), "{}", send.message);
    assert!(
        send.message.contains("调用 jishu_action 工具"),
        "带了工具的主智能体，第一轮就该让它调工具：{}",
        send.message
    );
    assert!(
        !send.message.contains("单独一行写三个反引号加"),
        "不再要求它把动作块写在回复里：{}",
        send.message
    );
    // 接入层没说「这家带」的（换了判定）：同一轮回到写动作块的措辞。
    let h2 = Harness::new();
    let (_task, _key) = start_from_conversation(&h2).await;
    let plain = h2.dispatcher_send(1).message;
    assert!(
        !plain.contains("jishu_action"),
        "没告诉过：写动作块的措辞：{plain}"
    );
    assert!(plain.contains("单独一行写三个反引号加"));
}

#[tokio::test]
async fn when_the_lead_only_asks_the_task_waits_for_the_users_answer() {
    let h = Harness::new();
    let (task, key) = start_from_conversation(&h).await;
    h.push(
        &key,
        vec![
            text_event("我想确认一下：怎样才算登录页做好了？要有图形验证码还是短信验证码？"),
            complete_event(),
        ],
    );
    h.tick().await;
    assert_eq!(
        h.task(&task.id).status,
        TaskStatus::Pending,
        "还在等用户回答"
    );
    assert!(!h.has_event("验收标准已定"), "没有动作块：不出方案");
    assert_eq!(h.dispatcher_calls(), 1, "引擎没去请它出方案");
    // 用户接着回答时附的说明里仍然是这一套。
    let (_, block) = h
        .svc
        .lead_talk_block(LEAD_REAL)
        .await
        .expect("分派者会话有说明块");
    assert!(block.contains("【现在要做的事】"));
    assert!(block.contains("他回答之后不再确认"));
    assert!(block.contains("也不再问第二个问题"));
}

#[tokio::test]
async fn a_plan_action_records_the_acceptance_and_asks_for_the_plan() {
    let h = Harness::new();
    let (task, key) = start_from_conversation(&h).await;
    h.push(&key, vec![text_event(PLAN_ACTION), complete_event()]);
    h.tick_now().await;
    // 验收标准记在任务上（和看板上是同一份），任务转「分派中」。
    let moved = h.task(&task.id);
    assert_eq!(moved.status, TaskStatus::Dispatching);
    assert_eq!(moved.acceptance.as_deref(), Some("登录必须先过验证码"));
    // 时间线不写「已确认」：事项明确的任务用户没有确认过，是主智能体自己定的（第八轮反馈第 2 条）。
    assert!(h.has_event("验收标准已定，正在请分派者拆分步骤：登录必须先过验证码"));
    assert!(
        !h.has_event("验收标准已确认"),
        "没有等用户点头，别写成「已确认」"
    );
    // 引擎接着请主智能体出方案：这一轮是引擎问它，出的方案带上刚记下的验收标准。
    h.await_dispatcher(2).await;
    let prompt = h.dispatcher_prompts()[1].clone();
    assert!(prompt.contains("登录必须先过验证码"), "{prompt}");
    h.dispatcher_reply(2, &plan(&[("s1", "登录页加验证码", PROJECT_A, &[])]))
        .await;
    let landed = h.task(&task.id);
    assert_eq!(h.steps(&task.id).len(), 1, "方案落地");
    assert_eq!(
        landed.status,
        TaskStatus::Confirming,
        "没勾自动执行：等人确认"
    );
    assert_eq!(
        landed.acceptance.as_deref(),
        Some("登录必须先过验证码"),
        "出方案不把验收标准冲掉"
    );
}

#[tokio::test]
async fn an_empty_acceptance_means_the_user_chose_to_leave_it_blank() {
    let h = Harness::new();
    let (task, key) = start_from_conversation(&h).await;
    h.push(
        &key,
        vec![
            text_event("好，验收标准不填。\n\n```jishu-action\n{\"type\": \"plan\", \"acceptance\": \"\"}\n```"),
            complete_event(),
        ],
    );
    h.tick_now().await;
    let moved = h.task(&task.id);
    assert_eq!(moved.status, TaskStatus::Dispatching);
    assert_eq!(moved.acceptance, None, "不填就是没有");
    assert!(h.has_event("验收标准不填，正在请分派者拆分步骤"));
    h.await_dispatcher(2).await;
    assert_eq!(h.dispatcher_calls(), 2, "照样出方案");
}

#[tokio::test]
async fn when_the_first_words_cannot_be_sent_the_task_stays_and_says_why() {
    let h = Harness::new();
    h.launcher.fail_send(1, "Agent not found: ghost");
    let task = h
        .svc
        .start_task_from_conversation(gated_request(Tier::FullAuto), FIRST_WORDS, None)
        .await
        .expect("任务建得出来");
    h.wait_event("没能把这句话发给主智能体").await;
    h.settle().await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Pending);
    assert!(h.has_event("没能把这句话发给主智能体：Agent not found: ghost"));
    assert_eq!(h.dispatcher_calls(), 1, "只试了一次，不反复打扰");
    // 发言权还回去了（没发出去也把这一轮收掉）：之后引擎请分派者做事不会卡在一块拿不到的牌子上。
    assert!(
        !h.svc.lock_rt().lead_turns.contains_key(&task.id),
        "发言权已还回去"
    );
    assert!(
        h.svc.dispatcher_session(&task.id).is_none(),
        "那条没建起来的会话不再归指挥台管"
    );
}

#[test]
fn the_plan_action_is_read_with_or_without_an_acceptance() {
    assert_eq!(
        parse_lead_action(PLAN_ACTION),
        Some(TalkAction::Plan {
            acceptance: Some("登录必须先过验证码".into()),
            plan: None,
        })
    );
    assert_eq!(
        parse_lead_action("```jishu-action\n{\"type\": \"plan\", \"acceptance\": \"  \"}\n```"),
        Some(TalkAction::Plan {
            acceptance: None,
            plan: None
        })
    );
    assert_eq!(
        parse_lead_action("```jishu-action\n{\"type\": \"plan\"}\n```"),
        Some(TalkAction::Plan {
            acceptance: None,
            plan: None
        })
    );
}

// ── v0.10.1 需求4 批次04「出方案改成一段」：动作里可以带完整方案（title + steps），引擎当场校验落地 ──

/// 一份能过解析的 steps（工具参数里那个形状）。
fn handed_steps_json() -> serde_json::Value {
    serde_json::json!([
        {"id": "s1", "title": "登录页加验证码", "instruction": "给登录页加上图形验证码", "project": PROJECT_A},
        {"id": "s2", "title": "跑测试", "instruction": "把登录测试跑一遍", "project": PROJECT_A, "depends_on": ["s1"]},
    ])
}

#[test]
fn a_plan_action_from_the_tool_can_carry_the_whole_plan() {
    use crate::command_center::prompts::PlanDoc;
    use crate::command_center::talk::parse_lead_tool_action;
    let doc: PlanDoc = serde_json::from_value(serde_json::json!({
        "title": "登录功能",
        "steps": handed_steps_json()
    }))
    .expect("对照的方案");
    // 写了 type 的。
    assert_eq!(
        parse_lead_tool_action(&serde_json::json!({
            "type": "plan",
            "acceptance": "登录必须先过验证码",
            "title": "登录功能",
            "steps": handed_steps_json(),
        })),
        Ok(TalkAction::Plan {
            acceptance: Some("登录必须先过验证码".into()),
            plan: Some(doc.clone()),
        })
    );
    // 没写 type、带 title + steps（含验收标准）：也认成 plan。
    assert_eq!(
        parse_lead_tool_action(&serde_json::json!({
            "acceptance": "登录必须先过验证码",
            "title": "登录功能",
            "steps": handed_steps_json(),
        })),
        Ok(TalkAction::Plan {
            acceptance: Some("登录必须先过验证码".into()),
            plan: Some(doc.clone()),
        })
    );
    // 没写 type、也没写 acceptance，只带 title + steps：还是 plan（验收标准保持任务上原来的）。
    assert_eq!(
        parse_lead_tool_action(&serde_json::json!({
            "title": "登录功能",
            "steps": handed_steps_json(),
        })),
        Ok(TalkAction::Plan {
            acceptance: None,
            plan: Some(doc)
        })
    );
}

#[test]
fn empty_steps_mean_no_plan_and_unformed_steps_are_unreadable() {
    use crate::command_center::talk::parse_lead_tool_action;
    // steps 是空数组：当作没带方案（等于只交了验收标准，走「请分派者出方案」），不报错。
    assert_eq!(
        parse_lead_tool_action(
            &serde_json::json!({"type": "plan", "acceptance": "登录必须先过验证码", "steps": []})
        ),
        Ok(TalkAction::Plan {
            acceptance: Some("登录必须先过验证码".into()),
            plan: None
        })
    );
    // steps 不是数组：不要当成一份方案——整个动作认不出，回一句它好改的话。
    let err = parse_lead_tool_action(
        &serde_json::json!({"type": "plan", "acceptance": "x", "steps": "写代码"}),
    )
    .expect_err("steps 不是数组");
    assert!(
        err.contains("动作认不出来") && err.contains("steps"),
        "{err}"
    );
    // steps 里有明显不成形的（没有给执行者的指令）：同样认不出。
    let err = parse_lead_tool_action(&serde_json::json!({
        "type": "plan", "acceptance": "x", "title": "t",
        "steps": [{"id": "s1", "title": "只写了个标题"}],
    }))
    .expect_err("少 instruction");
    assert!(err.contains("动作认不出来"), "{err}");
}

#[test]
fn a_plan_block_in_the_reply_can_carry_the_whole_plan_too() {
    let text = format!(
        "方案我想好了。\n\n```jishu-action\n{}\n```",
        serde_json::json!({"type": "plan", "acceptance": "登录必须先过验证码", "title": "登录功能", "steps": handed_steps_json()})
    );
    let Some(TalkAction::Plan {
        acceptance,
        plan: Some(parsed),
    }) = parse_lead_action(&text)
    else {
        panic!("带完整方案的动作块没认出来：{text}");
    };
    assert_eq!(acceptance.as_deref(), Some("登录必须先过验证码"));
    assert_eq!(parsed.title.as_deref(), Some("登录功能"));
    assert_eq!(parsed.steps[0].id, "s1");
    assert_eq!(parsed.steps[0].instruction, "给登录页加上图形验证码");
    assert_eq!(parsed.steps[0].project, PROJECT_A);
    assert_eq!(parsed.steps[1].depends_on, vec!["s1"]);
}

/// 对话里交上来的完整方案（工具参数那个形状，能过校验：项目在清单里）。
fn handed_plan_action() -> serde_json::Value {
    serde_json::json!({
        "type": "plan",
        "acceptance": "登录必须先过验证码",
        "title": "登录功能",
        "steps": handed_steps_json(),
    })
}

/// 同一份方案，但依赖了一个不存在的步骤 id（校验打回用）。
fn handed_plan_action_with_bad_dependency() -> serde_json::Value {
    let mut action = handed_plan_action();
    action["steps"][1]["depends_on"] = serde_json::json!(["s9"]);
    action
}

#[tokio::test]
async fn a_handed_plan_lands_right_away_and_the_record_says_how_it_was_handed() {
    let h = Harness::new();
    let (task, _key) = start_from_conversation(&h).await;
    let action = crate::command_center::talk::parse_lead_tool_action(&handed_plan_action())
        .expect("动作认得出来");
    let receipt = h
        .svc
        .clone()
        .land_handed_plan_tool(
            LEAD_REAL,
            &task.id,
            action,
            serde_json::json!({"tool_call_id": "call-9"}),
        )
        .await
        .expect("合格：当场落地");
    assert!(
        receipt.starts_with(crate::command_center::talk::LEAD_ACTION_ACCEPTED),
        "回执以「已交给引擎」开头：{receipt}"
    );
    assert!(
        receipt.contains("2 步") && receipt.contains("等人确认"),
        "{receipt}"
    );
    let landed = h.task(&task.id);
    assert_eq!(
        landed.status,
        TaskStatus::Confirming,
        "没勾自动执行：等人确认"
    );
    assert_eq!(landed.title, "登录功能", "标题取方案里的 title");
    assert_eq!(
        landed.acceptance.as_deref(),
        Some("登录必须先过验证码"),
        "验收标准记到任务上"
    );
    assert_eq!(h.steps(&task.id).len(), 2, "步骤入库");
    // plan_adopted 记录带 handed.tool_call_id（读会话时认卡片画在哪条消息后面，第二段做）。
    let adopted = h
        .store
        .list_events(&task.id, None)
        .expect("读时间线")
        .into_iter()
        .find(|event| event.kind == crate::command_center::talk::PLAN_ADOPTED_EVENT)
        .expect("有 plan_adopted 记录");
    assert_eq!(
        adopted
            .data
            .as_ref()
            .and_then(|d| d.get("handed"))
            .and_then(|h| h.get("tool_call_id"))
            .and_then(|v| v.as_str()),
        Some("call-9")
    );
}

#[tokio::test]
async fn a_handed_plan_on_an_auto_run_task_starts_right_away() {
    let h = Harness::new();
    let (task, _key) = start_from_conversation_req(&h, request(Tier::FullAuto)).await;
    let action = crate::command_center::talk::parse_lead_tool_action(&handed_plan_action())
        .expect("动作认得出来");
    let receipt = h
        .svc
        .clone()
        .land_handed_plan_tool(
            LEAD_REAL,
            &task.id,
            action,
            serde_json::json!({"kind": "tool"}),
        )
        .await
        .expect("合格：当场落地");
    assert!(receipt.contains("已直接开始"), "{receipt}");
    assert_ne!(
        h.task(&task.id).status,
        TaskStatus::Confirming,
        "勾了自动执行：不停在等确认"
    );
    h.tick().await;
    assert_eq!(
        h.step(&task.id, "登录页加验证码").status,
        StepStatus::Running
    );
    assert_eq!(h.task(&task.id).status, TaskStatus::Active);
}

#[tokio::test]
async fn a_handed_plan_on_a_cancelled_task_is_refused_and_changes_nothing() {
    let h = Harness::new();
    let (task, _key) = start_from_conversation(&h).await;
    h.svc.cancel_task(&task.id).await.expect("取消");
    let before = h.task(&task.id);
    let events_before = h.store.list_events(&task.id, None).unwrap().len();
    let action = crate::command_center::talk::parse_lead_tool_action(&handed_plan_action())
        .expect("动作认得出来");
    let err = h
        .svc
        .clone()
        .land_handed_plan_tool(
            LEAD_REAL,
            &task.id,
            action,
            serde_json::json!({"kind": "tool"}),
        )
        .await
        .expect_err("取消了的任务不接方案");
    assert!(err.contains("已经取消"), "{err}");
    let after = h.task(&task.id);
    assert_eq!(after.status, before.status, "状态没改");
    assert_eq!(h.steps(&task.id).len(), 0, "没有步骤入库");
    assert_eq!(
        h.store.list_events(&task.id, None).unwrap().len(),
        events_before,
        "没有多写时间线"
    );
}

#[tokio::test]
async fn an_invalid_handed_plan_returns_the_reason_and_leaves_the_task_alone() {
    let h = Harness::new();
    let (task, _key) = start_from_conversation(&h).await;
    let events_before = h.store.list_events(&task.id, None).unwrap().len();
    let action = crate::command_center::talk::parse_lead_tool_action(
        &handed_plan_action_with_bad_dependency(),
    )
    .expect("解析放行（校验是当场做的）");
    let err = h
        .svc
        .clone()
        .land_handed_plan_tool(
            LEAD_REAL,
            &task.id,
            action,
            serde_json::json!({"tool_call_id": "call-9"}),
        )
        .await
        .expect_err("校验不过");
    assert!(
        !err.starts_with(crate::command_center::talk::LEAD_ACTION_ACCEPTED),
        "没交上就不能看上去像交上了：{err}"
    );
    assert!(err.contains("不存在"), "带着校验给的原因：{err}");
    assert!(err.contains("再调用一次"), "请它改好再交一遍：{err}");
    let after = h.task(&task.id);
    assert_eq!(after.status, TaskStatus::Pending, "状态没改");
    assert_eq!(h.steps(&task.id).len(), 0, "没有步骤入库");
    assert_eq!(
        h.store.list_events(&task.id, None).unwrap().len(),
        events_before,
        "没有多写时间线"
    );
}

#[tokio::test]
async fn a_plan_handed_through_the_tool_lands_and_the_turn_does_not_ask_for_a_plan() {
    let h = Harness::new();
    let (task, key) = start_from_conversation(&h).await;
    // 这一轮里它先交了只带验收标准的 plan（兜底路），又把完整方案交了上来。
    let _ = h
        .svc
        .record_lead_tool_action(
            LEAD_REAL,
            serde_json::json!({"type": "plan", "acceptance": "登录必须先过验证码"}),
        )
        .expect("交上了")
        .done();
    let receipt = match h
        .svc
        .record_lead_tool_action(LEAD_REAL, handed_plan_action())
        .expect("交上了")
    {
        crate::command_center::talk::LeadToolReceipt::HandedPlan { task_id, action } => {
            assert_eq!(task_id, task.id);
            // 独立任务做的那一半：校验 + 落地 + 回执。
            h.svc
                .clone()
                .land_handed_plan_tool(
                    LEAD_REAL,
                    &task_id,
                    action,
                    serde_json::json!({"tool_call_id": "call-7"}),
                )
                .await
                .expect("落地了")
        }
        other => panic!("带了完整方案的 plan 不走记录：{other:?}"),
    };
    assert!(
        receipt.starts_with(crate::command_center::talk::LEAD_ACTION_ACCEPTED)
            && receipt.contains("2 步"),
        "{receipt}"
    );
    // 这一轮正常结束：不再「请分派者出方案」（那个动作已经作废），任务停在方案待确认。
    h.push(&key, vec![text_event("方案我直接交了。"), complete_event()]);
    h.tick_now().await;
    h.settle().await;
    assert_eq!(h.dispatcher_calls(), 1, "没有第二次分派者调用");
    assert!(
        !h.has_event("正在请分派者拆分步骤"),
        "{}",
        h.texts().join(" | ")
    );
    assert!(
        !h.texts().iter().any(|t| t.contains("已经有方案了")),
        "{}",
        h.texts().join(" | ")
    );
    assert_eq!(h.task(&task.id).status, TaskStatus::Confirming);
    assert_eq!(h.steps(&task.id).len(), 2);
}

#[tokio::test]
async fn an_invalid_plan_handed_through_the_tool_is_not_recorded_and_the_turn_does_nothing() {
    let h = Harness::new();
    let (task, key) = start_from_conversation(&h).await;
    let receipt = match h
        .svc
        .record_lead_tool_action(LEAD_REAL, handed_plan_action_with_bad_dependency())
        .expect("守卫放行（校验在落地那一步做）")
    {
        crate::command_center::talk::LeadToolReceipt::HandedPlan { task_id, action } => h
            .svc
            .clone()
            .land_handed_plan_tool(
                LEAD_REAL,
                &task_id,
                action,
                serde_json::json!({"tool_call_id": "call-8"}),
            )
            .await
            .expect_err("校验不过"),
        other => panic!("带了完整方案的 plan 不走记录：{other:?}"),
    };
    assert!(
        !receipt.starts_with(crate::command_center::talk::LEAD_ACTION_ACCEPTED)
            && receipt.contains("不存在"),
        "{receipt}"
    );
    {
        // 动作没有被记录：这一轮结束时引擎不要拿它去做事。
        let rt = h.svc.lock_rt();
        let tracked = rt
            .canonical_key(LEAD_REAL)
            .and_then(|k| rt.sessions.get(&k))
            .expect("分派者会话在册");
        assert!(tracked.tool_actions.is_empty(), "不记录不合格的动作");
    }
    // 这一轮结束：什么都不发生。
    h.push(&key, vec![text_event("我再改改。"), complete_event()]);
    h.tick_now().await;
    h.settle().await;
    assert_eq!(h.dispatcher_calls(), 1);
    assert_eq!(h.task(&task.id).status, TaskStatus::Pending, "任务没动");
}

#[tokio::test]
async fn another_plan_after_one_has_landed_is_refused_without_touching_the_task() {
    let h = Harness::new();
    let (task, _key) = start_from_conversation(&h).await;
    let action = crate::command_center::talk::parse_lead_tool_action(&handed_plan_action())
        .expect("动作认得出来");
    h.svc
        .clone()
        .land_handed_plan_tool(
            LEAD_REAL,
            &task.id,
            action,
            serde_json::json!({"tool_call_id": "call-7"}),
        )
        .await
        .expect("第一份落地");
    // 同一轮里再交 plan——验收标准或方案都一样：回「已经有方案了」，不记录、不改任务。
    let err = h
        .svc
        .record_lead_tool_action(
            LEAD_REAL,
            serde_json::json!({"type": "plan", "acceptance": "又想了一条"}),
        )
        .expect_err("已经有方案了");
    assert!(
        err.contains("已经有方案了") && err.contains("replan"),
        "{err}"
    );
    let err = h
        .svc
        .record_lead_tool_action(LEAD_REAL, handed_plan_action())
        .expect_err("已经有方案了");
    assert!(err.contains("已经有方案了"), "{err}");
    {
        let rt = h.svc.lock_rt();
        let tracked = rt
            .canonical_key(LEAD_REAL)
            .and_then(|k| rt.sessions.get(&k))
            .expect("分派者会话在册");
        assert!(tracked.tool_actions.is_empty(), "没有记录任何动作");
    }
    assert_eq!(h.task(&task.id).status, TaskStatus::Confirming, "任务没动");
    assert_eq!(h.steps(&task.id).len(), 2, "方案没有变");
}

#[tokio::test]
async fn a_plan_block_in_the_reply_lands_right_away_too() {
    // 文字动作块交上来的完整方案：同一条路（校验、落地、记录带 handed=kind:text）。
    let h = Harness::new();
    let (task, key) = start_from_conversation(&h).await;
    let text = format!(
        "方案我想好了，直接交上来。\n\n```jishu-action\n{}\n```",
        handed_plan_action()
    );
    h.push(&key, vec![text_event(&text), complete_event()]);
    h.tick_now().await;
    h.settle().await;
    let landed = h.task(&task.id);
    assert_eq!(landed.status, TaskStatus::Confirming);
    assert_eq!(landed.title, "登录功能");
    assert_eq!(h.steps(&task.id).len(), 2);
    assert_eq!(h.dispatcher_calls(), 1, "不再请分派者出方案");
    let adopted = h
        .store
        .list_events(&task.id, None)
        .expect("读时间线")
        .into_iter()
        .find(|event| event.kind == crate::command_center::talk::PLAN_ADOPTED_EVENT)
        .expect("有 plan_adopted 记录");
    assert_eq!(
        adopted
            .data
            .as_ref()
            .and_then(|d| d.get("handed"))
            .and_then(|hd| hd.get("kind"))
            .and_then(|v| v.as_str()),
        Some("text")
    );
}

#[tokio::test]
async fn a_handed_plan_call_is_answered_by_a_detached_task_and_does_not_block_the_loop() {
    // 连接循环：带了完整方案的工具调用起独立任务做校验落地，调用本身立刻
    // 返回、不等它。应答写回走一条内存里的双工管道（send_pi_command 泛化过的写端），
    // 不起真子进程——真进程的 stdin/stdout 管道在测试里既慢又会留孤儿。
    let (sink, mut reply) = tokio::io::duplex(64 * 1024);
    let stdin = std::sync::Arc::new(tokio::sync::Mutex::new(sink));

    let h = Harness::new();
    let (task, _key) = start_from_conversation(&h).await;
    crate::pi_rpc_runtime::answer_lead_action_with_service(
        &stdin,
        "req-1",
        LEAD_REAL,
        handed_plan_action(),
        Some("call-9"),
        &h.svc,
    )
    .await;
    // 调用返回了，落地还没做（独立任务还没轮到跑）：这条断言钉的是「连接循环没有被拖住」——
    // 落地真被挪回连接循环里做的话，任务在这里就已经不是「还没有方案」了（单线程运行时，
    // 同一个 await 链，状态一读就红）。
    assert_eq!(
        h.task(&task.id).status,
        TaskStatus::Pending,
        "调用立刻返回，不等落地"
    );
    // 让独立任务跑完：任务落地，应答写回引擎（读管道；带时限——读不到是失败，不是挂死）。
    until(|| h.task(&task.id).status == TaskStatus::Confirming).await;
    use tokio::io::AsyncReadExt;
    let mut buf = vec![0u8; 4096];
    let read = tokio::time::timeout(std::time::Duration::from_secs(10), reply.read(&mut buf))
        .await
        .expect("应答写回来了（没超时）")
        .expect("读应答");
    let line = String::from_utf8_lossy(&buf[..read]).to_string();
    // 应答形状：`{success, data|error}` 的 JSON 串包在 extension_ui_response 里（回执里的引号
    // 是转义过的，按转义后的样子认「成功」）。
    assert!(
        line.contains("\"type\":\"extension_ui_response\""),
        "{line}"
    );
    assert!(line.contains(r#"success\":true"#), "{line}");
    assert!(line.contains("已交给引擎"), "{line}");
    assert!(line.contains("2 步"), "{line}");
}

// ── v0.10.1「出方案改成一段」第二段：文字那条路、安全网、读会话时卡片的位置、没交方案不重问 ──

/// 考卷那种形状的方案 JSON（只有 title 和 steps；E243 安全网认的就是它）。
fn bare_plan_json() -> String {
    serde_json::json!({"title": "登录功能", "steps": handed_steps_json()}).to_string()
}

/// 一条带 handed 的 `plan_adopted` 记录（land_handed_plan 写的形状）。
fn handed_adopted_of(plan_text: &str, handed: serde_json::Value) -> serde_json::Value {
    serde_json::json!({
        "plan": serde_json::from_str::<serde_json::Value>(plan_text).unwrap(),
        "batch_no": 1,
        "reason": serde_json::Value::Null,
        "adjusted": false,
        "handed": handed,
    })
}

/// 「方案落地了」的工具回执（和 land_handed_plan_tool 拼出来的同一个形状）。
fn plan_handed_receipt(steps: usize) -> String {
    format!(
        "{}：{}，共 {steps} 步，等人确认后才会开始执行。",
        crate::command_center::talk::LEAD_ACTION_ACCEPTED,
        crate::command_center::talk::PLAN_HANDED_MARK
    )
}

#[tokio::test]
async fn a_turn_ending_while_a_handed_plan_is_still_landing_does_not_ask_for_a_plan() {
    // 第二段 0(a)：交完整方案的那一刻（不等落地结果）就把旧的「只带验收标准」动作作废、
    // 记「落地进行中」——不然交完方案这一轮马上结束（它收个尾，或人点了停止），
    // 回合收尾会拿旧动作去请分派者出方案，落地被比较后再写挡掉，整个流程退回两段。
    let h = Harness::new();
    let (task, key) = start_from_conversation(&h).await;
    let _ = h
        .svc
        .record_lead_tool_action(
            LEAD_REAL,
            serde_json::json!({"type": "plan", "acceptance": "登录必须先过验证码"}),
        )
        .expect("交上了")
        .done();
    assert!(matches!(
        h.svc
            .record_lead_tool_action(LEAD_REAL, handed_plan_action())
            .expect("交上了"),
        crate::command_center::talk::LeadToolReceipt::HandedPlan { .. }
    ));
    {
        // 收下的那一刻：旧动作已经不在册、这一轮记着「落地进行中」。
        let rt = h.svc.lock_rt();
        let tracked = rt
            .canonical_key(LEAD_REAL)
            .and_then(|k| rt.sessions.get(&k))
            .expect("分派者会话在册");
        assert!(tracked.tool_actions.is_empty(), "旧动作已作废");
        assert!(tracked.plan_landing, "记了「落地进行中」");
        assert!(!tracked.plan_landed);
    }
    // 交完方案这一轮就结束了（落地还没跑完）。
    h.push(&key, vec![text_event("方案我直接交了。"), complete_event()]);
    h.tick_now().await;
    h.settle().await;
    assert_eq!(
        h.task(&task.id).status,
        TaskStatus::Pending,
        "没有去请分派者出方案"
    );
    assert!(!h.has_event("正在请分派者拆分步骤"));
    assert!(!h.has_event("没有交方案"), "落地进行中不算「没交方案」");
    // 落地随后完成：任务到「方案待确认」。
    let action = crate::command_center::talk::parse_lead_tool_action(&handed_plan_action())
        .expect("动作认得出来");
    let receipt = h
        .svc
        .clone()
        .land_handed_plan_tool(
            LEAD_REAL,
            &task.id,
            action,
            serde_json::json!({"tool_call_id": "call-9"}),
        )
        .await
        .expect("落地了");
    assert!(
        receipt.starts_with(crate::command_center::talk::LEAD_ACTION_ACCEPTED),
        "{receipt}"
    );
    assert_eq!(h.task(&task.id).status, TaskStatus::Confirming);
}

#[test]
fn a_tool_handed_plan_without_a_call_id_still_gets_the_card_after_the_call() {
    // 第二段 0(b)：旧版扩展没带 tool_call_id（handed 只有 {"kind":"tool"}）——卡片跟在最后一条
    // 「被收下且回执带『方案落地了』标记」的调用后面（只认「已交给引擎」开头不够：别的动作的
    // 回执也这么开头）；那次调用不画小条。
    let plan_text = plan(&[("s1", "登录页", PROJECT_A, &[])]);
    let adopted = vec![handed_adopted_of(
        &plan_text,
        serde_json::json!({"kind": "tool"}),
    )];
    let messages = vec![
        text_of("给登录页加验证码", "user"),
        blocks_message(
            "assistant",
            vec![
                text_of("我直接把方案交给引擎。", "assistant")
                    .content
                    .remove(0),
                handed_call(
                    "call-1",
                    serde_json::json!({"type": "plan", "title": "登录功能", "steps": serde_json::from_str::<serde_json::Value>(&plan_text).unwrap()["steps"]}),
                ),
            ],
        ),
        blocks_message("user", vec![result_of("call-1", &plan_handed_receipt(1))]),
        blocks_message(
            "assistant",
            vec![
                text_of("顺手给第 1 步带句话。", "assistant")
                    .content
                    .remove(0),
                handed_call(
                    "call-2",
                    serde_json::json!({"type": "instruct", "step": "1", "text": "直接用示例配置"}),
                ),
            ],
        ),
        blocks_message(
            "user",
            vec![result_of("call-2", "已交给引擎：给第 1 步补了一句话。")],
        ),
        text_of("方案交给引擎落地了，等确认。", "assistant"),
    ];
    let shown = project_lead_engine_turns(messages, &adopted);
    assert_eq!(
        shown.iter().map(|m| m.role.as_str()).collect::<Vec<_>>(),
        vec!["user", "assistant", "assistant", "assistant", "assistant"],
        "人的话、交方案那条（调用留在原处）、卡片、补话那条、它的话"
    );
    assert!(
        shown[1]
            .content
            .iter()
            .any(|b| matches!(b, ContentBlock::ToolUse { name, .. } if name == "jishu_action")),
        "那次调用不画「主智能体的决定」小条，工具卡留在原处"
    );
    assert!(
        !shown.iter().any(|m| m.content.iter().any(|b| matches!(b, ContentBlock::Text { text, .. } if text.contains("```jishu-action") && text.contains("\"steps\"")))),
        "交方案的那次调用不画小条（别的动作的小条照画）：{shown:?}"
    );
    assert!(
        !shown
            .iter()
            .any(|m| m.content.iter().any(
                |b| matches!(b, ContentBlock::Text { text, .. } if text.contains("方案落地了"))
            )),
        "结果条收走"
    );
    let card = only_text(&shown[2]);
    assert!(
        card.starts_with(&format!("```{PLAN_CARD_LANGUAGE}\n")),
        "{card}"
    );
    assert!(card.contains("\"latest\":true"), "{card}");
    assert_eq!(
        only_text(&shown[4]),
        "方案交给引擎落地了，等确认。",
        "卡片后面的话照常排在卡片之后"
    );
}

#[tokio::test]
async fn an_invalid_plan_in_a_reply_asks_for_the_plan_again_with_the_reason() {
    // 第二段 1：文字交来的方案不合格——保持「请分派者出方案」的老处理，考卷第一张
    // 就带着这次校验没过的原因；重问合格后落地。
    let h = Harness::new();
    let (task, key) = start_from_conversation(&h).await;
    let text = format!(
        "方案交上来。\n\n```jishu-action\n{}\n```",
        handed_plan_action_with_bad_dependency()
    );
    h.push(&key, vec![text_event(&text), complete_event()]);
    h.tick_now().await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Dispatching);
    assert!(h.has_event("正在请分派者拆分步骤"));
    h.await_dispatcher(2).await;
    let asked = strip_lead_marker(&h.dispatcher_send(2).message).to_string();
    assert!(
        asked.contains("s9") && asked.contains("上一次的输出有问题"),
        "考卷带着这次的批注：{asked}"
    );
    // 重问合格 → 落地。
    h.dispatcher_reply(2, &plan(&[("s1", "登录页", PROJECT_A, &[])]))
        .await;
    let landed = h.task(&task.id);
    assert_eq!(landed.status, TaskStatus::Confirming);
    assert_eq!(h.steps(&task.id).len(), 1);
}

#[tokio::test]
async fn a_bare_plan_json_in_the_reply_is_taken_as_the_handed_plan() {
    // 第二段 2（E243 安全网）：没调工具、没写动作块，方案 JSON 直接写在回复文字里
    // → 当成「带了方案的 plan」，走文字那条路落地。
    let h = Harness::new();
    let (task, key) = start_from_conversation(&h).await;
    let text = format!("方案如下：\n{}", bare_plan_json());
    h.push(&key, vec![text_event(&text), complete_event()]);
    h.tick_now().await;
    h.settle().await;
    let landed = h.task(&task.id);
    assert_eq!(landed.status, TaskStatus::Confirming);
    assert_eq!(landed.title, "登录功能", "标题取方案里的 title");
    assert_eq!(h.steps(&task.id).len(), 2);
    assert_eq!(h.dispatcher_calls(), 1, "不再请分派者出方案");
    let adopted = h
        .store
        .list_events(&task.id, None)
        .expect("读时间线")
        .into_iter()
        .find(|event| event.kind == crate::command_center::talk::PLAN_ADOPTED_EVENT)
        .expect("有 plan_adopted 记录");
    assert_eq!(
        adopted
            .data
            .as_ref()
            .and_then(|d| d.get("handed"))
            .and_then(|hd| hd.get("kind"))
            .and_then(|v| v.as_str()),
        Some("text")
    );
}

#[tokio::test]
async fn a_bare_json_without_steps_is_not_a_plan_and_the_turn_says_so() {
    // `steps` 为空的 JSON（多半是在举例）不算方案：走「没交方案」（E241）。
    let h = Harness::new();
    let (task, key) = start_from_conversation(&h).await;
    let text = r#"{"title": "只是举个例子", "steps": []}"#;
    h.push(&key, vec![text_event(text), complete_event()]);
    h.tick_now().await;
    h.settle().await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Pending);
    assert_eq!(h.steps(&task.id).len(), 0, "没有落地");
    assert!(!h.has_kind(crate::command_center::talk::PLAN_ADOPTED_EVENT));
    assert!(h.has_kind(crate::command_center::talk::LEAD_NO_PLAN_EVENT));
}

#[tokio::test]
async fn the_safety_net_stays_off_when_the_reply_has_an_action_block() {
    // 有动作块时不走安全网：动作块照常处理，回复里带的方案 JSON 不当方案
    //（方案 JSON 放在文字最前面——忽略「有动作块就不走」这道门的话，parse_plan 第一个
    // 认出的就是它，安全网就会点火）。
    let h = Harness::new();
    let (task, key) = start_from_conversation(&h).await;
    let text = format!(
        "方案可以是：{}\n\n先安排一下第 1 步。\n\n```jishu-action\n{{\"type\": \"instruct\", \"step\": \"1\", \"text\": \"直接用示例配置\"}}\n```",
        bare_plan_json()
    );
    h.push(&key, vec![text_event(&text), complete_event()]);
    h.tick_now().await;
    h.settle().await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Pending, "没有落地");
    assert_eq!(h.steps(&task.id).len(), 0);
    assert!(
        h.has_event("没找到这一步"),
        "动作块照常处理（这个任务还没有步骤，补话落空记一笔）：{}",
        h.texts().join(" | ")
    );
    assert!(!h.has_kind(crate::command_center::talk::PLAN_ADOPTED_EVENT));
    assert!(
        !h.has_kind(crate::command_center::talk::LEAD_NO_PLAN_EVENT),
        "有动作块就不算「没交方案」"
    );
}

#[tokio::test]
async fn a_turn_that_ends_without_a_plan_leaves_the_task_pending_and_says_so() {
    // 第二段 3（E241）：正常结束但没交方案（多半是它在问用户）——不重问、不判失败，
    // 任务停在「还没有方案」，时间线上说一句人话。
    let h = Harness::new();
    let (task, key) = start_from_conversation(&h).await;
    human_turn(&h, &key, "我想先确认一下：要图形验证码还是短信验证码？").await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Pending);
    assert!(!h.has_event("正在请分派者拆分步骤"));
    assert!(
        h.has_event("主智能体这一轮没有交方案，可能在等你回答。到会话页签接着说"),
        "{}",
        h.texts().join(" | ")
    );
    assert!(h.has_kind(crate::command_center::talk::LEAD_NO_PLAN_EVENT));
}

#[tokio::test]
async fn an_unreadable_block_is_recorded_without_also_saying_no_plan() {
    // 同一轮里已经有「想做事没做成」的记录（notes 非空）时，不再记「没交方案」。
    let h = Harness::new();
    let (_task, key) = start_from_conversation(&h).await;
    human_turn(
        &h,
        &key,
        "```jishu-action\n{\"type\": \"instruct\", \"step\": 1}\n```",
    )
    .await;
    assert!(
        h.has_event("它写的动作块认不出来"),
        "{}",
        h.texts().join(" | ")
    );
    assert!(!h.has_kind(crate::command_center::talk::LEAD_NO_PLAN_EVENT));
}

#[tokio::test]
async fn a_stopped_turn_without_a_plan_notes_nothing() {
    // 人点了停止、还没有方案：时间线上什么都不记——和普通会话里点停止一样
    // （v0.10.1 需求4 批次08，用户 2026-12-15 晚；此前写一条「你点了停止…」画在会话顶上，E241）。
    let h = Harness::new();
    let (task, key) = start_from_conversation(&h).await;
    use crate::command_center::model::{TapEvent, TurnEnd};
    h.push(
        &key,
        vec![
            text_event("说到一半"),
            TapEvent::TurnComplete {
                end: TurnEnd::Aborted,
            },
        ],
    );
    h.tick_now().await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Pending);
    assert!(
        !h.has_kind(crate::command_center::talk::LEAD_NO_PLAN_EVENT),
        "人点的停止不记 lead_no_plan：{}",
        h.texts().join(" | ")
    );
    assert!(
        !h.texts().iter().any(|t| t.contains("你点了停止")),
        "会话顶上不再有「你点了停止」的提示：{}",
        h.texts().join(" | ")
    );
    assert!(
        !h.texts().iter().any(|t| t.contains("没有正常结束")),
        "人点的停止不算「没正常结束」：{}",
        h.texts().join(" | ")
    );
}

#[tokio::test]
async fn a_stopped_turn_on_a_task_with_a_plan_keeps_the_old_talk_failed_note() {
    // 已有方案的任务上被人停掉：`talk_failed` 的行为不变，也不记「没交方案」。
    //（这一版的方案是考卷里落的——`plan_landed` 没记，挡它的是任务本身已经有方案。）
    let h = Harness::new();
    let (task, key) = start_from_conversation(&h).await;
    human_turn(&h, &key, PLAN_ACTION).await;
    h.await_dispatcher(2).await;
    h.dispatcher_reply(2, &plan(&[("s1", "登录页加验证码", PROJECT_A, &[])]))
        .await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Confirming);
    h.svc.begin_lead_turn(LEAD_REAL).await.expect("分派者会话");
    use crate::command_center::model::{TapEvent, TurnEnd};
    h.push(
        LEAD_REAL,
        vec![
            text_event("说到一半"),
            TapEvent::TurnComplete {
                end: TurnEnd::Aborted,
            },
        ],
    );
    h.tick_now().await;
    assert!(
        h.has_event("分派者这一轮没有正常结束"),
        "{}",
        h.texts().join(" | ")
    );
    assert!(!h.has_kind(crate::command_center::talk::LEAD_NO_PLAN_EVENT));
}

#[tokio::test]
async fn an_errored_turns_failure_note_is_not_wrapped_twice() {
    // 分派者这一轮以出错收场：回合追踪给主会话收尾的那句话**已经**是「分派者这一轮没有正常
    // 结束（出错）」——时间线上再包一层就成了「分派者这一轮没有正常结束（分派者这一轮没有
    // 正常结束（出错））」（12-19 真机 OT-7 判红时看到的就是这句）。收尾不得自己套自己。
    let h = Harness::new();
    let (task, key) = start_from_conversation(&h).await;
    human_turn(&h, &key, PLAN_ACTION).await;
    h.await_dispatcher(2).await;
    h.dispatcher_reply(2, &plan(&[("s1", "登录页加验证码", PROJECT_A, &[])]))
        .await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Confirming);
    h.svc.begin_lead_turn(LEAD_REAL).await.expect("分派者会话");
    h.push(
        LEAD_REAL,
        vec![
            text_event("说到一半"),
            TapEvent::TurnComplete {
                end: TurnEnd::Error,
            },
        ],
    );
    h.tick_now().await;
    let failures: Vec<String> = h
        .events
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .filter(|ev| ev.kind == "talk_failed")
        .map(|ev| ev.text.clone())
        .collect();
    assert_eq!(failures.len(), 1, "一条 talk_failed");
    assert_eq!(
        failures[0], "分派者这一轮没有正常结束（出错）",
        "那句话收尾时已经带全了，不再套第二层"
    );
}

#[test]
fn a_tool_handed_plan_gets_the_card_right_after_the_call_without_a_note() {
    // 第二段 4：handed 带 tool_call_id——卡片紧跟在带那次调用的消息后面；那次调用不画小条
    // （工具卡留在原处、结果条收走），同一条消息里别的被收下的调用照旧画小条。
    let plan_text = plan(&[("s1", "登录页", PROJECT_A, &[])]);
    let adopted = vec![handed_adopted_of(
        &plan_text,
        serde_json::json!({"tool_call_id": "call-1"}),
    )];
    let messages = vec![
        text_of("给登录页加验证码", "user"),
        blocks_message(
            "assistant",
            vec![
                text_of("方案我直接交，第 1 步用示例配置。", "assistant")
                    .content
                    .remove(0),
                handed_call(
                    "call-1",
                    serde_json::json!({"type": "plan", "title": "登录功能", "steps": serde_json::from_str::<serde_json::Value>(&plan_text).unwrap()["steps"]}),
                ),
                handed_call(
                    "call-2",
                    serde_json::json!({"type": "instruct", "step": "1", "text": "直接用示例配置"}),
                ),
            ],
        ),
        blocks_message(
            "user",
            vec![
                result_of("call-1", &plan_handed_receipt(1)),
                result_of("call-2", "已交给引擎：给第 1 步补了一句话。"),
            ],
        ),
    ];
    let shown = project_lead_engine_turns(messages, &adopted);
    assert_eq!(
        shown.iter().map(|m| m.role.as_str()).collect::<Vec<_>>(),
        vec!["user", "assistant", "assistant"],
        "{shown:?}"
    );
    let first = &shown[1];
    assert!(
        first.content.iter().any(|b| matches!(b, ContentBlock::ToolUse { id, name, .. } if name == "jishu_action" && id == "call-1")),
        "交方案的那次调用不画小条，工具卡留在原处"
    );
    // v0.10.3 需求2 前半：别的被收下的调用（instruct）不再画「主智能体的决定」小条——
    // 被往来卡片整个取代；调用块与结果条都不给人看。
    assert!(
        !first.content.iter().any(
            |b| matches!(b, ContentBlock::Text { text, .. } if text.contains("```jishu-action"))
        ),
        "调度动作不再画小条"
    );
    assert!(
        !shown
            .iter()
            .any(|m| m.content.iter().any(
                |b| matches!(b, ContentBlock::Text { text, .. } if text.contains("方案落地了"))
            )),
        "结果条收走"
    );
    let card = only_text(&shown[2]);
    assert!(
        card.starts_with(&format!("```{PLAN_CARD_LANGUAGE}\n")),
        "{card}"
    );
    assert!(card.contains("\"latest\":true"), "{card}");
}

#[test]
fn a_text_handed_plan_json_is_replaced_by_the_card_and_the_prose_stays() {
    // 第二段 4：文字交的方案 JSON 不给人看（换成卡片紧跟其后），写给用户看的话照留。
    // 消息列表在交方案那条就断了（落盘到一半）：卡片也在。
    let plan_text = plan(&[("s1", "登录页", PROJECT_A, &[])]);
    let adopted = vec![handed_adopted_of(
        &plan_text,
        serde_json::json!({"kind": "text"}),
    )];
    let messages = vec![
        text_of("给登录页加验证码", "user"),
        text_of(
            &format!("方案我想好了，直接交上来。\n\n{plan_text}"),
            "assistant",
        ),
    ];
    let shown = project_lead_engine_turns(messages, &adopted);
    assert_eq!(
        shown.iter().map(|m| m.role.as_str()).collect::<Vec<_>>(),
        vec!["user", "assistant", "assistant"],
        "{shown:?}"
    );
    assert_eq!(
        only_text(&shown[1]),
        "方案我想好了，直接交上来。",
        "方案 JSON 不给人看，写给用户的话照留"
    );
    let card = only_text(&shown[2]);
    assert!(
        card.starts_with(&format!("```{PLAN_CARD_LANGUAGE}\n")),
        "{card}"
    );
    assert!(card.contains("\"latest\":true"), "{card}");
}

#[test]
fn a_text_handed_plan_action_block_is_replaced_by_the_card_too() {
    // 动作块里的 steps 和落地那版对得上：动作块换成卡片（不画小条），别的话照留。
    let plan_text = plan(&[("s1", "登录页", PROJECT_A, &[])]);
    let adopted = vec![handed_adopted_of(
        &plan_text,
        serde_json::json!({"kind": "text"}),
    )];
    let block = format!(
        "{{\"type\": \"plan\", \"acceptance\": \"登录必须先过验证码\", \"steps\": {}}}",
        serde_json::from_str::<serde_json::Value>(&plan_text).unwrap()["steps"]
    );
    let messages = vec![
        text_of("给登录页加验证码", "user"),
        text_of(
            &format!("方案我想好了。\n\n```jishu-action\n{block}\n```"),
            "assistant",
        ),
    ];
    let shown = project_lead_engine_turns(messages, &adopted);
    assert_eq!(
        shown.iter().map(|m| m.role.as_str()).collect::<Vec<_>>(),
        vec!["user", "assistant", "assistant"],
        "{shown:?}"
    );
    assert_eq!(only_text(&shown[1]), "方案我想好了。");
    assert!(
        !shown.iter().any(|m| m.content.iter().any(
            |b| matches!(b, ContentBlock::Text { text, .. } if text.contains("```jishu-action"))
        )),
        "带方案的 plan 动作块换成卡片，不画小条：{shown:?}"
    );
    assert!(only_text(&shown[2]).starts_with(&format!("```{PLAN_CARD_LANGUAGE}\n")));
}

#[test]
fn only_the_latest_handed_plan_gets_the_card() {
    // 只给最新一版落了地的方案画卡片；前一次交的方案原样留在会话里。
    let first = plan(&[("s1", "登录页", PROJECT_A, &[])]);
    let second = plan(&[
        ("s1", "登录页", PROJECT_A, &[]),
        ("s2", "收尾", PROJECT_A, &["s1"]),
    ]);
    let adopted = vec![
        handed_adopted_of(&first, serde_json::json!({"kind": "text"})),
        handed_adopted_of(&second, serde_json::json!({"kind": "text"})),
    ];
    let messages = vec![
        text_of("给登录页加验证码", "user"),
        text_of(&format!("方案我想好了。\n\n{first}"), "assistant"),
        text_of("再加一步收尾。", "user"),
        text_of(&format!("好，加了一步。\n\n{second}"), "assistant"),
    ];
    let shown = project_lead_engine_turns(messages, &adopted);
    assert_eq!(
        shown.iter().map(|m| m.role.as_str()).collect::<Vec<_>>(),
        vec!["user", "assistant", "user", "assistant", "assistant"],
        "{shown:?}"
    );
    assert!(
        only_text(&shown[1]).contains("\"登录页\""),
        "前一次交的方案原样留着"
    );
    assert_eq!(only_text(&shown[3]), "好，加了一步。", "最新一版换成卡片");
    let cards: Vec<&String> = shown
        .iter()
        .flat_map(|m| m.content.iter())
        .filter_map(|b| match b {
            ContentBlock::Text { text, .. }
                if text.starts_with(&format!("```{PLAN_CARD_LANGUAGE}\n")) =>
            {
                Some(text)
            }
            _ => None,
        })
        .collect();
    assert_eq!(cards.len(), 1, "卡片只有一张：{cards:?}");
    assert!(cards[0].contains("收尾"), "卡片是最新那版：{}", cards[0]);
}

#[tokio::test]
async fn a_plan_action_on_a_task_that_already_has_a_plan_does_nothing_and_says_so() {
    let h = Harness::new();
    let (task, _, _) = h.start_single(Tier::FullAuto).await;
    let before = h.task(&task.id);
    human_turn(&h, &h.dispatcher_key(1).await, PLAN_ACTION).await;
    assert!(h.has_event("主智能体想为这个任务出方案，但它已经有方案了；要调整请在会话里说怎么改"));
    let after = h.task(&task.id);
    assert_eq!(after.status, before.status, "任务没动");
    assert_eq!(after.acceptance, before.acceptance, "验收标准没被改");
}

#[test]
fn the_conversation_start_instructions_are_only_attached_while_the_task_has_no_plan() {
    let mut task = sample_task("t-start", TaskStatus::Pending);
    let pending = crate::command_center::talk::talk_context_block(&task, &[]);
    assert!(pending.contains("【现在要做的事】"));
    task.status = TaskStatus::Active;
    let planned = crate::command_center::talk::talk_context_block(&task, &[]);
    assert!(
        !planned.contains("【现在要做的事】"),
        "已有方案的任务不带这段"
    );
    assert!(planned.contains("{\"type\": \"replan\""));
}

// ── 事项明确就不问、直接出方案（EB-G1 ~ EB-G3）──
//
// 用户原话：「光启动就问了我两次一样的问题，一次是确认方案，一次是确认执行，你不觉得重复了吗。另外优化下提示词，
// 不要引导智能体去进行询问，事项比较明确的任务，直接规划就行」。提示词只能钉文字——模型照不照做由要模型的
// 界面用例 EB-D1 / EB-D2 验。

#[test]
fn the_start_instructions_tell_the_lead_to_decide_and_plan_right_away_when_the_task_is_clear() {
    let task = sample_task("t-start", TaskStatus::Pending);
    let block = talk_context_block(&task, &[]);
    let start = block
        .find("【现在要做的事】")
        .expect("还没有方案的任务带这段");
    let start = &block[start..];
    // 默认的路：验收标准由主智能体定，这一轮就把完整方案交出来。
    assert!(start.contains("验收标准由你来定"));
    assert!(start.contains("这一轮就把完整方案交出来"));
    assert!(start.contains("{\"type\": \"plan\""));
    assert!(start.contains("事项明确的任务直接往下走"));
    // 不引导它去确认：明说不要问「可以开始了吗」；以前那几句要人点头的话没有了。
    assert!(start.contains("不要问「可以开始了吗」「是否确认」"));
    assert!(
        !block.contains("确认你理解的目标"),
        "不再让主智能体先确认目标（第七轮的写法，模型照着走成了连问两次）"
    );
    assert!(
        !block.contains("都定了"),
        "不再有「目标和验收标准都定了」这类要人点头的话"
    );
    // 出方案要用的材料和要求（第三段 1）：空材料时可用项目一节说「没有」。
    assert!(start.contains("【出方案的要求】"));
    assert!(
        start.contains("【拆分要求】") && start.contains("1. 步骤数不设上限"),
        "{start}"
    );
    assert!(start.contains("【每一步怎么写】"), "{start}");
    assert!(
        start.contains("【可用项目】（每个步骤选其中一个"),
        "{start}"
    );
    assert!(start.contains("（没有可用的项目）"), "{start}");
}

#[test]
fn asking_is_the_exception_once_with_a_blank_option_and_without_a_second_confirmation() {
    let task = sample_task("t-start", TaskStatus::Pending);
    let block = talk_context_block(&task, &[]);
    let start = block.find("【现在要做的事】").unwrap();
    let start = &block[start..];
    assert!(start.contains("才问：只问一次"), "问是例外、只许一次");
    // 选项写「直接出方案」不写「由你决定」：选了它任务里不记验收标准（第七轮裁决：用户可以让选择不填）；
    // 「由你决定」会让模型以为该把自己定的标准填进去（第八轮评审 A）。
    assert!(
        start.contains("「不填验收标准，直接出方案」"),
        "选项里必须带「不填」：{start}"
    );
    assert!(
        !start.contains("由你决定"),
        "「由你决定」和「acceptance 写空字符串」互相矛盾"
    );
    assert!(start.contains("这一轮只问，不交动作"));
    assert!(start.contains("他回答之后不再确认"), "答完不再追问确认");
    assert!(start.contains("选了不填时 acceptance 写空字符串"));
    // 目标和原话不是同一句（第八轮反馈第 3 条）：附件、技能挂在说明里，方向对（【任务目标】排在
    // 【现在要做的事】前面——二轮评审 R2-A P2-1：第一版写成了「下面」）。
    assert!(start.contains("上面【任务目标】是任务的正文"), "{start}");
    assert!(
        !start.contains("上面【目标】那句"),
        "说明块里没有叫【目标】的标签"
    );
}

#[test]
fn unsaid_details_are_not_a_reason_to_ask_and_the_lead_never_asks_a_second_time() {
    let task = sample_task("t-start", TaskStatus::Pending);
    let block = talk_context_block(&task, &[]);
    let start = block.find("【现在要做的事】").unwrap();
    let start = &block[start..];
    // 实测（12-05，flash）：人选了「不填」之后，它接着又问「骨架用哪种技术栈」。话里没说到的细节要它自己定、写明假设。
    assert!(
        start.contains("不算「看不出」"),
        "没说到的细节不算提问的理由"
    );
    assert!(start.contains("写明你的假设"));
    assert!(start.contains("不要为这些问他"));
    assert!(start.contains("也不再问第二个问题"), "答完不再问第二个问题");
    // 实测（12-05，flash，SF-4c 一轮红一轮绿）：人让它「先问清楚再出方案」，它问完「想做什么」又问了一张
    // 「验收标准怎么定」——把两次问算成了两件事。写明一轮里只许一张提问卡、问过一次就算用掉了。
    assert!(
        start.contains("整个这一轮只许一张提问卡"),
        "一轮最多一张提问卡：{start}"
    );
    assert!(
        start.contains("一次问全"),
        "要做什么、做成什么样算完并成一次问：{start}"
    );
    assert!(
        start.contains("那一次已经用掉了"),
        "问过一次就不再问，不管刚才问的是什么：{start}"
    );
    // 同一天改了两版还是红（三轮）：人让它「先问清楚再出方案」时，它问完「想做什么」必定再问一张验收标准。
    // 第三版把这个场景直接写进规则：也是那一张卡，选项写成一套套完整做法，照样带「不填」。
    assert!(
        start.contains("他让你「先问清楚再出方案」的，也是这一张卡"),
        "先问清楚也只占一张卡：{start}"
    );
}

// ── 产物中心里多出 …/command-center/dispatcher/nul 的成因与修法（LH-1 ~ LH-3）──
//
// 用户原话：「我想查的是为何他会写一个nul，能不能解决，而不是不让他有写的权限」。原因：说明里写的是
// 「在最后单独输出一个代码块，语言标记写 jishu-action，内容：{…}」，模型把它执行成了调用写文件的工具
// （12-05 实测 50 次里 8 次）。主智能体的写权限不动，改的是说明：动作块是回复文字，不是文件。
// 提示词只能钉文字——它照不照做由要模型的界面用例 LH-1 / LH-2 / LH-3 验。

#[test]
fn the_action_block_is_described_as_reply_text_not_as_a_file_or_a_tool_call() {
    let task = sample_task("t-start", TaskStatus::Pending);
    let block = talk_context_block(&task, &[]);
    // 旧写法整段都没有了：通用说明和起手规则第 2 条都改了（只改一处，另一处还是「输出一个代码块」）。
    assert!(
        !block.contains("单独输出一个代码块"),
        "「输出一个代码块」会被执行成写文件：{block}"
    );
    // 动作块是什么、引擎从哪儿读：回复文字，不是文件，不用工具。
    let how = block.find("【怎么回答】").unwrap();
    let how = &block[how..block.find("【现在要做的事】").unwrap()];
    assert!(how.contains("是直接写在回复里的文字，不是文件"), "{how}");
    assert!(how.contains("引擎读的就是你这条回复的文字"), "{how}");
    assert!(how.contains("交动作不创建文件、也不调用工具"), "{how}");
    assert!(
        how.contains("单独一行写三个反引号加\njishu-action"),
        "写法照旧写明（围栏 + 语言标记 + JSON）：{how}"
    );
    // 起手规则第 2 条指向同一种写法。
    let start = block.find("【现在要做的事】").unwrap();
    let start = &block[start..];
    assert!(
        start.contains("在同一条回复的最后写上动作块（写法见"),
        "{start}"
    );
    assert!(
        start.contains("【怎么回答】：它是直接写在回复里的文字，交它不创建文件、也不调用工具）"),
        "{start}"
    );
    // 先问后答那一下（实测乱写最多：18 次里 5 次）：人答完之后剩下的输出只有话和动作块文字。
    assert!(
        start.contains("直接按第 2 条把完整方案交上来：他答完之后，这一轮你剩下的输出只有写给"),
        "{start}"
    );
    assert!(
        start.contains("他看的话和回复最后的动作块文字，交它不调用工具"),
        "{start}"
    );
}

// ── 发起页是常规会话页的输入框（EC-G9 / EC-G10）──

#[test]
fn the_first_message_sent_to_the_lead_falls_back_to_the_goal() {
    use crate::command_center::lead_first_message;
    let goal = "给登录页加验证码";
    // 不给第一句，或者只有空白：就是目标。
    assert_eq!(lead_first_message(goal, None), goal);
    assert_eq!(lead_first_message(goal, Some(" \n\t")), goal);
    // 给了：去掉首尾空白原样用（附件说明块、点名的技能都留着）。
    let first = "给登录页加验证码\n\n<!--JISHU_HUB_IMAGES_BEGIN-->\n截图: C:/tmp/shot.png\n<!--JISHU_HUB_IMAGES_END-->";
    assert_eq!(
        lead_first_message(goal, Some(&format!("  {first}\n"))),
        first
    );
    // 和目标相同也没有特殊处理。
    assert_eq!(lead_first_message(goal, Some(goal)), goal);
}

#[test]
fn the_start_command_uses_the_shared_first_message_rule() {
    // 命令层不许自己再写一遍回落规则（第八轮评审 A：这段逻辑曾经只在命令层，没有任何用例经过它）。
    // v0.10.1 需求4 L5：任务这一域的命令搬到了 `commands/command_center/tasks.rs`（只搬位置）。
    let command = include_str!("../../commands/command_center/tasks.rs");
    let body = command
        .split("pub(crate) async fn command_center_start_task_from_conversation(")
        .nth(1)
        .and_then(|rest| rest.split("#[tauri::command]").next())
        .expect("找到从会话发起任务的命令");
    // 连入参一起钉（二轮评审 R2-A P2-2：只钉函数名的话，把第二个入参改成 None 回落就坏了，这条照样绿）。
    assert!(
        body.contains(
            "crate::command_center::lead_first_message(&request.goal, first_message.as_deref())"
        ),
        "发起任务的命令要用 lead_first_message，且把人给的第一句话传进去：{body}"
    );
}

#[tokio::test]
async fn the_first_message_can_differ_from_the_goal() {
    let h = Harness::new();
    let mut req = gated_request(Tier::FullAuto);
    req.goal = "给登录页加验证码".to_string();
    // 常规会话页的输入框发出去的那句话：正文后面跟着附件说明块。
    let first = "给登录页加验证码\n\n<!--JISHU_HUB_IMAGES_BEGIN-->\n[用户在本次对话中上传了以下文件，请使用 Read 工具查看对应的文件路径：]\n\
                 截图: C:/tmp/shot.png\n<!--JISHU_HUB_IMAGES_END-->";
    let task = h
        .svc
        .start_task_from_conversation(req, first, None)
        .await
        .expect("在会话里发起");
    assert_eq!(
        task.goal, "给登录页加验证码",
        "附件说明不进任务目标（列表、看板、出方案时给人看的那一句）"
    );
    h.await_dispatcher(1).await;
    let send = h.dispatcher_send(1);
    assert!(
        send.message.starts_with(first),
        "主智能体收到的是原样那句：{}",
        send.message
    );
    assert!(send.message.contains(TASK_TALK_OPEN));
}

#[tokio::test]
async fn the_lead_workspace_is_the_directory_the_lead_session_info_reports() {
    let h = Harness::new();
    // 任务还没建时界面只能问「分派者的会话在哪个目录」。
    let workspace = h.svc.lead_workspace();
    assert!(!workspace.project_path.trim().is_empty());
    assert_eq!(
        workspace.project_encoded,
        crate::project::encode_project_path(&workspace.project_path)
    );
    // 和建了任务之后 `lead_session_info` 给的是同一处。
    let (task, _key) = start_from_conversation(&h).await;
    let info = h.svc.lead_session_info(&task.id).unwrap();
    assert_eq!(workspace.project_path, info.project_path);
    assert_eq!(workspace.project_encoded, info.project_encoded);
    // 也是第一句话实际发去的目录——两边都调同一个函数的断言恒真（第八轮评审 A），要对上真正发出去的那一份。
    h.await_dispatcher(1).await;
    assert_eq!(h.dispatcher_send(1).project_path, workspace.project_path);
}

// ── v0.10.1「出方案改成一段」第三段：说明块里带上出方案要用的材料和要求；看板发起也走「发一段话」这条路 ──

/// 一份带两个项目的材料（和 `request()` 建任务时同一份清单）。
fn plan_materials_with_projects() -> crate::command_center::talk::PlanMaterials {
    crate::command_center::talk::PlanMaterials {
        projects_omitted: 0,
        projects: vec![
            KnownProject {
                path: PROJECT_A.to_string(),
                name: "alpha".to_string(),
            },
            KnownProject {
                path: PROJECT_B.to_string(),
                name: "beta".to_string(),
            },
        ],
        projects_locked: false,
        // 【执行者推荐】（v0.10.3 需求1）：测试材料不带推荐段。
        recommendations: String::new(),
        // 已知的执行智能体：默认那个在头一个，后面两个是可选的。
        known_agents: vec![
            EXECUTOR.to_string(),
            "codex".to_string(),
            "opencode".to_string(),
        ],
    }
}

#[test]
fn the_pending_talk_block_carries_the_plan_materials() {
    use crate::command_center::talk::{
        plan_brief_block, talk_context_block_with, LeadHandoff, PlanMaterials,
    };
    let task = sample_task("t-start", TaskStatus::Pending);
    let materials = plan_materials_with_projects();
    for handoff in [LeadHandoff::Tool, LeadHandoff::Text] {
        let block = talk_context_block_with(&task, &[], handoff, &materials, &Default::default());
        // 材料和要求拼在起手规则后面；两种措辞都带。
        // 话术第 2 条会按名字引用【出方案的要求】，认整段要连着【可用项目】的标题行。
        let brief_at = block
            .find(
                "【出方案的要求】
【可用项目】",
            )
            .expect("带【出方案的要求】整段");
        let start_at = block.find("【现在要做的事】").unwrap();
        let close_at = block.find("</JISHU-TASK-TALK>").unwrap();
        assert!(
            start_at < brief_at && brief_at < close_at,
            "材料在起手规则后面、收尾标记前面"
        );
        assert!(
            block.contains("【可用项目】（每个步骤选其中一个，project 原样填写下面的路径"),
            "{block}"
        );
        assert!(block.contains("alpha — D:/work/alpha"), "{block}");
        assert!(block.contains("beta — D:/work/beta"), "{block}");
        assert!(
            block.contains("本机真实存在的目录会自动登记成项目"),
            "没限定范围：说自动登记"
        );
        assert!(
            block.contains("【拆分要求】") && block.contains("1. 步骤数不设上限"),
            "{block}"
        );
        assert!(block.contains("【每一步怎么写】"), "{block}");
        assert!(block.contains("\"title\": \"任务的简短标题\""), "{block}");
        assert!(
            block.contains("agent 字段：由你自己配（顺序：你点名的 → 你以前说过的 → 按推荐 → 默认；默认是空着不写），原样写这些 id 之一：codex、opencode。"),
            "{block}"
        );
        // 不整段重复【执行者】/【执行智能体】（材料里只有 agent 字段那一句话）。
        assert!(
            !block.contains("【执行智能体】"),
            "不重复 agents_block：{block}"
        );
        assert_eq!(block.matches("agent 字段：").count(), 1, "{block}");
    }
    // 任务限定了项目范围：`agent` 能填谁得列出来。校验对清单外的 id 不报错、悄悄换回默认执行者，
    // 主智能体拿不到 id 就只能猜——用户点名换执行者的那一步会悄悄换了人。
    let scoped_for_agents = sample_task("t-per-step", TaskStatus::Pending);
    for handoff in [LeadHandoff::Tool, LeadHandoff::Text] {
        let block = talk_context_block_with(
            &scoped_for_agents,
            &[],
            handoff,
            &materials,
            &Default::default(),
        );
        assert!(
            block.contains("原样写这些 id 之一：codex、opencode。"),
            "列出默认之外的执行智能体 id：{block}"
        );
    }
    // 除默认的之外没有别的可选：明说一律留空。
    let no_others = PlanMaterials {
        known_agents: vec![EXECUTOR.to_string()],
        ..materials.clone()
    };
    let block = talk_context_block_with(
        &scoped_for_agents,
        &[],
        LeadHandoff::Tool,
        &no_others,
        &Default::default(),
    );
    // 「除默认的之外没有别的」那一形只有这里渲染：整句钉死（改一个字这里会红）。
    assert!(
        block.contains("agent 字段：除默认的之外，目前没有别的可用执行智能体，一律留空。"),
        "{block}"
    );
    assert!(!block.contains("原样写这些 id 之一"), "{block}");
    // 任务限定了项目范围：只带范围内的项目、用「限定了范围」的说法、不说自动登记。
    let mut scoped = sample_task("t-scope", TaskStatus::Pending);
    scoped.project_scope = vec![PROJECT_B.to_string()];
    let scoped_materials = PlanMaterials::of_task(
        &scoped,
        &TaskContext {
            known_projects: materials.projects.clone(),
            known_agents: vec![],
        },
        &[],
        &[],
        &[],
    );
    let block = talk_context_block_with(
        &scoped,
        &[],
        LeadHandoff::Tool,
        &scoped_materials,
        &Default::default(),
    );
    assert!(
        block.contains("【可用项目】（这个任务限定了项目范围：每个步骤只能选下面其中一个，project 原样填写路径）"),
        "{block}"
    );
    assert!(block.contains("beta — D:/work/beta"), "{block}");
    assert!(!block.contains(PROJECT_A), "范围外的项目不带：{block}");
    assert!(
        !block.contains("自动登记成项目"),
        "限定了范围：不说自动登记"
    );
    // 抽出来的那份和考卷提示词共用：plan_brief_block 与 talk 块里拼的那段一字不差。
    let block = talk_context_block_with(
        &task,
        &[],
        LeadHandoff::Tool,
        &materials,
        &Default::default(),
    );
    assert!(block.contains(&plan_brief_block(&materials, &task)));
}

#[test]
fn a_task_with_a_plan_has_no_plan_materials_in_its_talk_block() {
    let task = sample_task("t-active", TaskStatus::Active);
    let _unused = plan_materials_with_projects();
    let block = talk_context_block(&task, &[]);
    assert!(!block.contains("【出方案的要求】"), "{block}");
    assert!(!block.contains("【拆分要求】"), "{block}");
    assert!(!block.contains("【每一步怎么写】"), "{block}");
    assert!(!block.contains("agent 字段："), "{block}");
}

#[test]
fn the_talk_prompts_are_registered_and_each_variant_pair_shares_one_file() {
    use crate::agent::internal_prompts::{
        prompt_body, PROMPT_TASK_TALK_ASKED, PROMPT_TASK_TALK_EXECUTORS,
        PROMPT_TASK_TALK_HOW_TO_ANSWER, PROMPT_TASK_TALK_PLAN_STEP, PROMPT_TASK_TALK_START,
    };
    for (prompt, id, version) in [
        (&PROMPT_TASK_TALK_START, "task-talk-start", 2),
        (&PROMPT_TASK_TALK_PLAN_STEP, "task-talk-plan-step", 1),
        (&PROMPT_TASK_TALK_ASKED, "task-talk-asked", 1),
        (
            &PROMPT_TASK_TALK_HOW_TO_ANSWER,
            "task-talk-how-to-answer",
            5,
        ),
        (&PROMPT_TASK_TALK_EXECUTORS, "task-talk-executors", 2),
    ] {
        assert_eq!(prompt.version, version, "{id} 的版本号");
        assert_eq!(prompt.id, id);
        assert!(prompt_body(id).is_some(), "{id} 登记在册");
    }
    // 两种交动作的措辞各自住在同一份话术里（片段标记裁），不再各登记一份。
    for (id, tool_name, text_name) in [
        ("task-talk-plan-step", "tool", "text"),
        ("task-talk-asked", "tool", "text"),
        ("task-talk-how-to-answer", "tool", "text"),
    ] {
        let body = prompt_body(id).unwrap();
        assert!(
            body.contains(&format!("{{{{#{tool_name}}}}}"))
                && body.contains(&format!("{{{{/{tool_name}}}}}")),
            "{id} 缺 {tool_name} 片段：{body}"
        );
        assert!(
            body.contains(&format!("{{{{#{text_name}}}}}"))
                && body.contains(&format!("{{{{/{text_name}}}}}")),
            "{id} 缺 {text_name} 片段：{body}"
        );
    }
    for retired in [
        "task-talk-plan-step-text",
        "task-talk-plan-step-tool",
        "task-talk-asked-text",
        "task-talk-asked-tool",
        "task-talk-how-to-answer-tool",
        "task-talk-executors-unified",
        "task-talk-executors-per-step",
    ] {
        assert!(
            prompt_body(retired).is_none(),
            "{retired} 已并进同一份话术，不该再单独登记"
        );
    }
    // 占位符真的在话术里、要求也在。
    let start = prompt_body("task-talk-start").unwrap();
    assert!(start.contains("{{plan_brief}}"), "{start}");
    assert!(start.contains("{{plan_step}}") && start.contains("{{after_answer_step}}"));
    assert!(start.contains("不交动作"), "{start}");
    let plan_step = prompt_body("task-talk-plan-step").unwrap();
    assert!(
        plan_step.contains("title") && plan_step.contains("steps"),
        "{plan_step}"
    );
    let asked = prompt_body("task-talk-asked").unwrap();
    assert!(asked.contains("回复最后的动作块文字"), "{asked}");
    assert!(asked.contains("一次 jishu_action 调用"), "{asked}");
}

/// 「什么时候用 continue」的引导句（E59）：两处出同一份说明——带 jishu_action 工具的主会话看
/// 随包扩展里的工具描述，不带工具的看【怎么回答】话术——两边必须一字不差，改的时候一起改。
#[test]
fn the_continue_guidance_is_worded_identically_in_the_tool_and_the_template() {
    const GUIDANCE: &str = "想让某一步的执行者接着做，或者给它带一句话——包括这一步已经做完、要它再补一件事：用 continue，把那句话写进 text；这件事不需要新增步骤或批次";
    let template = crate::agent::internal_prompts::prompt_body("task-talk-how-to-answer")
        .expect("【怎么回答】在册");
    let extension = include_str!("../../../resources/extensions/jishu-lead-action.ts");
    assert!(
        template.contains(GUIDANCE),
        "话术里要有这句引导：{template}"
    );
    assert!(
        extension.contains(GUIDANCE),
        "随包扩展的工具描述里要有同一句（字面一样）：{extension}"
    );
}

/// jishu_action 交方案：步骤的参数表要带 `worktree` 字段并说清取法（v0.10.2 需求16，1.9 真机
/// 走查 WTM-1~3 全红的根子——参数表没这个字段，主智能体只从说明块的三个选项里挑，任务目标一提
/// 「在项目根目录下执行」它就给每一步写 ""，Worktree 模式整个被空转）。旧 hub 的 `PlanStep`
/// 对多出来的字段不报错（serde 默认忽略），所以旧引擎配新扩展也不会炸。
#[test]
fn the_lead_action_tool_teaches_the_worktree_field_on_steps() {
    let extension = include_str!("../../../resources/extensions/jishu-lead-action.ts");
    // steps 的参数表里声明了 worktree（不是只在别处提到这个词）：截「steps:」到下一个参数「step:」之间。
    let after_steps = extension
        .split("steps: Type.Optional")
        .nth(1)
        .unwrap_or_default();
    let steps_schema = after_steps
        .split("step: Type.Optional")
        .next()
        .unwrap_or_default()
        .to_string();
    assert!(
        steps_schema.contains("worktree: Type.Optional("),
        "steps 的参数表里要有 worktree 字段：{steps_schema}"
    );
    assert!(
        steps_schema.contains("独占") && steps_schema.contains("share:"),
        "字段的说明要写清取法（不写 / \"own\" 独占、\"share:<名字>\" 共用、\"\" 留给主检出做的那一步）：{steps_schema}"
    );
}

#[tokio::test]
async fn creating_a_task_with_a_first_message_starts_the_conversation_path() {
    // 第三段 2：看板发起带 first_message → 和「在会话里发起」同一条路。
    let h = Harness::new();
    let first = "就做登录页加验证码，验收标准你来定";
    let task = h
        .svc
        .create_task_with_first_message(gated_request(Tier::FullAuto), Some(first))
        .await
        .expect("建任务");
    assert_eq!(task.status, TaskStatus::Pending, "还没有方案，等主智能体交");
    assert!(
        h.has_event("任务已创建，主智能体正在准备方案"),
        "{}",
        h.texts().join(" | ")
    );
    assert!(!h.has_event("正在请分派者拆分步骤"), "不走考卷老路");
    // 那句话（原样）带着说明块发给主智能体；说明块带出方案要用的材料。
    h.await_dispatcher(1).await;
    let sent = h.dispatcher_send(1);
    assert!(sent.message.starts_with(first), "{}", sent.message);
    assert!(sent.message.contains("【现在要做的事】"));
    assert!(sent.message.contains("【出方案的要求】") && sent.message.contains("【拆分要求】"));
    assert!(sent.message.contains("alpha — D:/work/alpha"));
    // 主智能体交了完整方案（安全网兜住这种纯 JSON 回复）→ 当场落地（和会话发起同一条路）。
    h.dispatcher_reply(1, &plan(&[("s1", "登录页", PROJECT_A, &[])]))
        .await;
    h.tick().await;
    let landed = h.task(&task.id);
    assert_eq!(landed.status, TaskStatus::Confirming);
    assert_eq!(h.steps(&task.id).len(), 1);
}

#[tokio::test]
async fn creating_a_task_without_a_first_message_keeps_the_old_exam_path() {
    // 不带 first_message → 老行为一字不变：任务直接「分派中」，第一句发给主智能体的是考卷。
    let h = Harness::new();
    let task = h
        .svc
        .create_task_with_first_message(request(Tier::FullAuto), None)
        .await
        .expect("建任务");
    assert_eq!(task.status, TaskStatus::Dispatching);
    assert!(h.has_event("任务已创建，正在请分派者拆分步骤"));
    h.await_dispatcher(1).await;
    let sent = strip_lead_marker(&h.dispatcher_send(1).message).to_string();
    assert!(
        sent.starts_with("你是任务分派者。请把下面的任务目标拆成"),
        "{sent}"
    );
    assert!(
        sent.contains("【可用项目】") && sent.contains("【拆分要求】"),
        "{sent}"
    );
    assert!(!sent.contains("【现在要做的事】"), "{sent}");
}

#[tokio::test]
async fn creating_a_task_with_a_blank_first_message_keeps_the_old_exam_path() {
    // 给了但只有空白 = 没给：老路。
    let h = Harness::new();
    let task = h
        .svc
        .create_task_with_first_message(request(Tier::FullAuto), Some("   "))
        .await
        .expect("建任务");
    assert_eq!(task.status, TaskStatus::Dispatching);
    assert!(h.has_event("任务已创建，正在请分派者拆分步骤"));
}

#[tokio::test]
async fn both_talk_block_callers_carry_the_plan_materials() {
    // 两个调用方（人在分派者会话里说话 / 在会话里发起的第一句）拼出来的块都带材料。
    let h = Harness::new();
    let (task, _key) = start_from_conversation(&h).await;
    // 发起的第一句（open_lead_conversation 拼的）带材料。
    assert!(
        h.dispatcher_send(1).message.contains("【拆分要求】"),
        "{}",
        h.dispatcher_send(1).message
    );
    // 人在分派者会话里说话（lead_talk_block 拼的）也带。
    let (_, block) = h
        .svc
        .lead_talk_block(LEAD_REAL)
        .await
        .expect("分派者会话有说明块");
    assert!(block.contains("【出方案的要求】"), "{block}");
    assert!(
        block.contains("【拆分要求】") && block.contains("1. 步骤数不设上限"),
        "{block}"
    );
    assert!(block.contains("alpha — D:/work/alpha"), "{block}");
    let _ = task;
}

// ── 主智能体经 jishu_action 工具交动作（用户选定「给它一个交动作的工具」）──
//
// 来由：产物中心里多出 `…/dispatcher/nul`。动作块写在回复里时，模型会把「输出一个代码块」
// 执行成写文件——说明改了仍有约 3%。现在内置智能体当主智能体时动作走工具：这里钉说明按「工具有没有」
// 选措辞、工具交来的动作怎么认、回合结束优先用它、读会话时那次调用画成「主智能体的决定」。
// 实机（工具真的被调用、引擎照它做事、界面画得出来）由场景包 lead-start-hygiene 验。

#[test]
fn the_talk_block_tells_the_builtin_lead_to_hand_actions_in_through_the_tool() {
    use crate::command_center::talk::{talk_context_block_with, LeadHandoff};
    let task = sample_task("t-tool", TaskStatus::Pending);
    let block = talk_context_block_with(
        &task,
        &[],
        LeadHandoff::Tool,
        &Default::default(),
        &Default::default(),
    );
    let how = block.find("【怎么回答】").unwrap();
    let how = &block[how..block.find("【现在要做的事】").unwrap()];
    assert!(how.contains("调用 jishu_action 工具交给他"), "{how}");
    assert!(
        how.contains("要交给引擎的只走这个工具：不写进文件，也不在回复里写 jishu-action 代码块"),
        "{how}"
    );
    // 工具在的时候不再教它代码块怎么写（那句「输出一个代码块」正是被它执行成写文件的那句）。
    assert!(!how.contains("三个反引号"), "{how}");
    assert!(!how.contains("写上动作块"), "{how}");
    assert!(how.contains("不交动作时不要输出代码块"), "{how}");
    let start = &block[block.find("【现在要做的事】").unwrap()..];
    assert!(start.contains("这一轮就把完整方案交出来"), "{start}");
    assert!(
        start.contains("再调用 jishu_action 工具一次交齐，参数："),
        "{start}"
    );
    assert!(
        start.contains("{\"type\": \"plan\", \"acceptance\": \"你定的验收标准\", \"title\": \"任务的简短标题\", \"steps\": [每一步的写法见下面【每一步怎么写】]}"),
        "{start}"
    );
    assert!(
        start.contains("一次 jishu_action 调用"),
        "人答完之后剩下的输出：{start}"
    );
    assert!(!start.contains("动作块文字"), "{start}");
    assert!(
        start.contains(
            "工具会把校验结果回给你：没通过就照它说的问题改好、再调用一次把完整方案重交一遍"
        ),
        "校验不过的回路写在话术里：{start}"
    );
    // 出方案要用的材料和要求（第三段 1）拼在起手规则后面；空材料时可用项目说「没有」。
    assert!(start.contains("【出方案的要求】"));
    assert!(start.contains("【可用项目】"), "{start}");
    assert!(
        start.contains("【拆分要求】") && start.contains("1. 步骤数不设上限"),
        "{start}"
    );
    assert!(
        start.contains("【每一步怎么写】") && start.contains("\"title\": \"任务的简短标题\""),
        "{start}"
    );
    assert!(
        start.contains("agent 字段：除默认的之外，目前没有别的可用执行智能体，一律留空。"),
        "{start}"
    );
    // 没变的那些仍然在（只问一次、带「不填」、不再问第二个问题）。
    for pinned in [
        "才问：只问一次",
        "「不填验收标准，直接出方案」",
        "也不再问第二个问题",
        "整个这一轮只许一张提问卡",
    ] {
        assert!(start.contains(pinned), "{pinned}：{start}");
    }
}

#[test]
fn the_handoff_follows_what_the_host_says_not_who_the_agent_is() {
    use crate::command_center::talk::{
        lead_handoff, talk_context_block, talk_context_block_with, LeadHandoff,
    };
    let mut task = sample_task("t-text", TaskStatus::Pending);
    let block = talk_context_block_with(
        &task,
        &[],
        LeadHandoff::Text,
        &Default::default(),
        &Default::default(),
    );
    assert!(
        !block.contains("jishu_action"),
        "没有这个工具的智能体不该被告知去调它：{block}"
    );
    assert!(
        block.contains("单独一行写三个反引号加"),
        "老写法原样：{block}"
    );
    // 引擎按接入层的判定选措辞（终审 Z-P1-7：问「带不带工具」，不按智能体身份认）。
    let handoff = |task: &Task, tool_agents: &[&str]| {
        lead_handoff(task, &|agent_id: &str| tool_agents.contains(&agent_id))
    };
    task.dispatcher_agent_id = "opencode".into();
    assert_eq!(handoff(&task, &["jishu-self"]), LeadHandoff::Text);
    assert_eq!(
        handoff(&task, &["opencode"]),
        LeadHandoff::Tool,
        "别家智能体的运行时要是带了工具，照工具说"
    );
    task.dispatcher_agent_id = crate::agent::JISHU_SELF_AGENT_ID.into();
    assert_eq!(
        handoff(&task, &[]),
        LeadHandoff::Text,
        "内置智能体也不是天生带：关了扩展就不带"
    );
    assert_eq!(handoff(&task, &["jishu-self"]), LeadHandoff::Tool);
    // 没有接入层判定的那个入口 = 不带工具的措辞。
    assert!(!talk_context_block(&task, &[]).contains("jishu_action"));
}

/// 引擎给主智能体说话用的说明块：带不带工具由接入层告诉它（`set_lead_action_tool_probe`，终审 Z-P1-7）
/// ——没告诉过一律是写动作块的措辞，不看这家智能体是谁。
#[tokio::test]
async fn the_engine_asks_the_host_whether_the_lead_has_the_tool() {
    let h = Harness::new();
    let (task, _step, _key) = h.start_single(Tier::FullAuto).await;
    let lead = h.dispatcher_key(1).await;
    resolve_lead(&h, &lead, LEAD_REAL).await;
    async fn block_of(h: &Harness) -> String {
        h.svc
            .begin_lead_turn(LEAD_REAL)
            .await
            .expect("分派者会话")
            .block
    }
    let plain = block_of(&h).await;
    assert!(
        !plain.contains("jishu_action"),
        "没告诉过：写动作块的措辞：{plain}"
    );
    assert!(plain.contains("单独一行写三个反引号加"));
    h.svc.release_lead_turn(&task.id);
    // 接入层说「这家带」：同一个任务、同一个智能体，换成调工具的措辞。
    h.svc
        .set_lead_action_tool_probe(Arc::new(|agent_id| agent_id == DISPATCHER));
    let tooled = block_of(&h).await;
    assert!(tooled.contains("jishu_action"), "{tooled}");
}

#[test]
fn a_tool_action_is_the_same_object_as_in_the_block_and_an_unreadable_one_gets_a_hint() {
    use crate::command_center::talk::{describe_lead_action, parse_lead_tool_action};
    assert_eq!(
        parse_lead_tool_action(
            &serde_json::json!({"type": "plan", "acceptance": "登录必须先过验证码"})
        )
        .unwrap(),
        TalkAction::Plan {
            acceptance: Some("登录必须先过验证码".into()),
            plan: None,
        }
    );
    assert_eq!(
        parse_lead_tool_action(&serde_json::json!({"type": "plan", "acceptance": ""})).unwrap(),
        TalkAction::Plan {
            acceptance: None,
            plan: None
        }
    );
    assert_eq!(
        parse_lead_tool_action(
            &serde_json::json!({"type": "instruct", "step": 2, "text": "用示例配置"})
        )
        .unwrap(),
        TalkAction::Instruct {
            step: "2".into(),
            text: "用示例配置".into()
        }
    );
    assert_eq!(
        parse_lead_tool_action(&serde_json::json!({"type": "replan", "instruction": "去掉依赖"}))
            .unwrap(),
        TalkAction::Replan {
            instruction: "去掉依赖".into()
        }
    );
    assert_eq!(
        parse_lead_tool_action(&serde_json::json!({"type": "add_batch", "instruction": "写文档"}))
            .unwrap(),
        TalkAction::AddBatch {
            instruction: "写文档".into()
        }
    );
    // 漏写类型、但带的字段只对得上一种动作：补上（12-05 实机 12 次里 1 次只给了 acceptance，参数校验没过、
    // 它又交了一遍才成功）。
    assert_eq!(
        parse_lead_tool_action(&serde_json::json!({"acceptance": "登录必须先过验证码"})).unwrap(),
        TalkAction::Plan {
            acceptance: Some("登录必须先过验证码".into()),
            plan: None,
        }
    );
    assert_eq!(
        parse_lead_tool_action(&serde_json::json!({"type": "", "acceptance": ""})).unwrap(),
        TalkAction::Plan {
            acceptance: None,
            plan: None
        }
    );
    assert_eq!(
        parse_lead_tool_action(&serde_json::json!({"step": 2, "text": "用示例配置"})).unwrap(),
        TalkAction::Instruct {
            step: "2".into(),
            text: "用示例配置".into()
        }
    );
    // 验收标准写成一组条目：并成一段，每条一行。
    assert_eq!(
        parse_lead_tool_action(
            &serde_json::json!({"acceptance": ["登录必须先过验证码", " 连续错 5 次锁 10 分钟", ""]})
        )
        .unwrap(),
        TalkAction::Plan {
            acceptance: Some("登录必须先过验证码\n连续错 5 次锁 10 分钟".into()),
            plan: None
        }
    );
    for bad in [
        serde_json::json!({"type": "nope"}),
        serde_json::json!({"type": "instruct", "step": "2"}),
        serde_json::json!({"type": "replan"}),
        serde_json::json!("plan"),
        serde_json::json!(null),
        // 类型留空、字段又对不上唯一一种：不猜。
        serde_json::json!({"acceptance": "x", "instruction": "y"}),
        serde_json::json!({"step": "2", "text": "用示例配置", "instruction": "y"}),
        serde_json::json!({}),
    ] {
        let err = parse_lead_tool_action(&bad).unwrap_err();
        assert!(
            err.contains("动作认不出来") && err.contains("instruct 带 step 和 text"),
            "{err}"
        );
    }
    // 只带 instruction 的分不清是调整方案还是安排下一批：让它写明。
    let err = parse_lead_tool_action(&serde_json::json!({"instruction": "去掉依赖"})).unwrap_err();
    assert!(
        err.contains("动作认不出来") && err.contains("必须写明是 replan 还是 add_batch"),
        "{err}"
    );
    // 回执只说交上了什么。
    assert!(describe_lead_action(&TalkAction::Plan {
        acceptance: None,
        plan: None
    })
    .starts_with(crate::command_center::talk::LEAD_ACTION_ACCEPTED));
    assert!(describe_lead_action(&TalkAction::Instruct {
        step: "2".into(),
        text: "补一句".into()
    })
    .contains("第 2 步"));
    // 调整方案 / 安排下一批要不要点「开始执行」看审批档（v0.10.2 需求15 第一笔的规则，
    // 全托管 / 智能审核的落地就接着跑）。
    assert!(describe_lead_action(&TalkAction::Replan {
        instruction: "改一步".into()
    })
    .contains("看审批档"));
    assert!(describe_lead_action(&TalkAction::AddBatch {
        instruction: "加一批".into()
    })
    .contains("看审批档"));
}

fn handed_call(id: &str, input: serde_json::Value) -> ContentBlock {
    ContentBlock::ToolUse {
        id: id.to_string(),
        name: "jishu_action".to_string(),
        input,
        view: None,
    }
}

/// 引擎收下那次调用的结果条。
fn tool_result(id: &str) -> ContentBlock {
    result_of(id, "已交给引擎：验收标准记下了")
}

/// 工具结果条。形状照会话落盘：内容是一段一段的 `{type:"text", text}`（也认直接就是一串的）。
fn result_of(id: &str, text: &str) -> ContentBlock {
    ContentBlock::ToolResult {
        tool_use_id: id.to_string(),
        content: serde_json::json!([{ "type": "text", "text": text }]),
        is_error: false,
        details: None,
    }
}

fn blocks_message(role: &str, content: Vec<ContentBlock>) -> Message {
    Message {
        role: role.to_string(),
        content,
        timestamp: None,
        unsent: None,
        provider: None,
        model: None,
        origin: None,
    }
}

fn only_text(message: &Message) -> &str {
    match &message.content[0] {
        ContentBlock::Text { text, .. } => text,
        other => panic!("expected text, got {other:?}"),
    }
}

#[test]
fn a_tool_call_that_handed_in_an_action_is_read_as_the_decision_note() {
    let messages = vec![
        text_of("给登录页加验证码", "user"),
        text_of("好的，验收标准：登录必须先过验证码。", "assistant"),
        blocks_message(
            "assistant",
            vec![handed_call(
                "c1",
                serde_json::json!({"type": "plan", "acceptance": "登录必须先过验证码"}),
            )],
        ),
        blocks_message("user", vec![tool_result("c1")]),
        text_of("接下来会出方案。", "assistant"),
    ];
    let shown = hide_lead_engine_turns(messages);
    assert_eq!(shown.len(), 3, "工具结果那条收走：{shown:?}");
    // 小条并进了写给他看的那条话的末尾——和它把动作块写在回复最后是一个样子。
    assert_eq!(shown[1].content.len(), 1);
    let merged = only_text(&shown[1]);
    assert!(
        merged.starts_with("好的，验收标准：登录必须先过验证码。\n\n```jishu-action\n"),
        "{merged:?}"
    );
    assert!(
        merged.contains("\"type\": \"plan\"")
            && merged.contains("登录必须先过验证码")
            && merged.trim_end().ends_with("```"),
        "{merged:?}"
    );
    assert_eq!(only_text(&shown[2]), "接下来会出方案。");
    assert!(
        shown.iter().all(|m| m.content.iter().all(|b| !matches!(
            b,
            ContentBlock::ToolUse { .. } | ContentBlock::ToolResult { .. }
        ))),
        "没有留下工具卡或结果条"
    );
    // 这颗小条和回复里写的动作块读出来是同一种东西：引擎两边都认得。
    assert_eq!(
        parse_lead_action(merged),
        Some(TalkAction::Plan {
            acceptance: Some("登录必须先过验证码".into()),
            plan: None,
        })
    );
}

#[test]
fn a_tool_call_with_a_thinking_block_keeps_its_own_message_and_other_tools_are_untouched() {
    let messages = vec![
        text_of("给第 2 步补一句话", "user"),
        text_of("我先看一眼。", "assistant"),
        blocks_message(
            "assistant",
            vec![
                ContentBlock::Thinking {
                    thinking: "想一想".into(),
                },
                ContentBlock::ToolUse {
                    id: "b1".into(),
                    name: "bash".into(),
                    input: serde_json::json!({"command": "ls"}),
                    view: None,
                },
            ],
        ),
        blocks_message(
            "user",
            vec![ContentBlock::ToolResult {
                tool_use_id: "b1".into(),
                content: serde_json::json!("a.txt"),
                is_error: false,
                details: None,
            }],
        ),
        blocks_message(
            "assistant",
            vec![
                ContentBlock::Thinking {
                    thinking: "想好了".into(),
                },
                handed_call(
                    "c2",
                    serde_json::json!({"type": "instruct", "step": "2", "text": "用示例配置"}),
                ),
            ],
        ),
        blocks_message("user", vec![tool_result("c2")]),
    ];
    let shown = hide_lead_engine_turns(messages);
    // 用户的话、第一段话、bash 的卡、bash 的结果条、带思考的那条（v0.10.3 需求2 前半：收下的
    // instruct 调用不再换小条——被往来卡片取代，调用块不画）；jishu_action 的结果条照旧收走。
    assert_eq!(shown.len(), 5, "{shown:?}");
    assert!(
        matches!(shown[2].content[1], ContentBlock::ToolUse { ref name, .. } if name == "bash")
    );
    assert!(
        matches!(shown[3].content[0], ContentBlock::ToolResult { ref tool_use_id, .. } if tool_use_id == "b1")
    );
    assert!(matches!(shown[4].content[0], ContentBlock::Thinking { .. }));
    assert_eq!(
        shown[4].content.len(),
        1,
        "调度动作的调用块不再画「主智能体的决定」小条"
    );
}

fn only_text_of(block: &ContentBlock) -> &str {
    match block {
        ContentBlock::Text { text, .. } => text,
        other => panic!("expected text, got {other:?}"),
    }
}

#[test]
fn a_tool_call_the_engine_did_not_accept_stays_a_tool_card() {
    // 三种没收下：动作认不出；参数像个动作、可会话不是主智能体的（按回执认，不按参数像不像认）；参数校验就没过。
    for (id, input, receipt) in [
        (
            "c9",
            serde_json::json!({"type": "nope"}),
            "没有交上：动作认不出来，没有交上。参数是一个对象，type 只能是……",
        ),
        (
            "c8",
            serde_json::json!({"type": "plan", "acceptance": "登录必须先过验证码"}),
            "没有交上：这个会话不是任务的主智能体会话，动作没有交上",
        ),
        (
            "c7",
            serde_json::json!({"acceptance": "登录必须先过验证码"}),
            "Validation failed for tool \"jishu_action\":\n  - type: missing",
        ),
    ] {
        let messages = vec![
            text_of("给登录页加验证码", "user"),
            text_of("好的。", "assistant"),
            blocks_message("assistant", vec![handed_call(id, input)]),
            blocks_message("user", vec![result_of(id, receipt)]),
        ];
        let shown = hide_lead_engine_turns(messages);
        assert_eq!(
            shown.len(),
            4,
            "{id}：引擎没收下的那次调用原样留着，让人看得到：{shown:?}"
        );
        assert!(
            shown[2].content.iter().any(
                |b| matches!(b, ContentBlock::ToolUse { ref name, .. } if name == "jishu_action")
            ),
            "{id}：工具卡还在"
        );
        assert!(
            shown[3].content.iter().any(|b| matches!(b, ContentBlock::ToolResult { ref tool_use_id, .. } if tool_use_id == id)),
            "{id}：没交上的那句回执还在"
        );
        assert!(
            !shown.iter().any(|m| m.content.iter().any(
                |b| matches!(b, ContentBlock::Text { text, .. } if text.contains("jishu-action"))
            )),
            "{id}：没收下的调用不能画成「主智能体的决定」"
        );
    }
}

#[test]
fn a_refused_call_followed_by_an_accepted_one_leaves_the_card_and_adds_the_note() {
    // 12-05 实机见到的样子：第一次参数校验没过，它说一句「重交一次」再交——第一次的卡留着，第二次画成小条。
    let loose = serde_json::json!({"type": "nope", "acceptance": "单文件网页"});
    let sound = serde_json::json!({"type": "plan", "acceptance": "单文件网页"});
    let refused = result_of("c5", "没有交上：动作认不出来，没有交上。参数是一个对象……");
    let messages = vec![
        text_of("做个自己的小工具", "user"),
        text_of("收到，口径由我定。", "assistant"),
        blocks_message("assistant", vec![handed_call("c5", loose)]),
        blocks_message("user", vec![refused]),
        text_of("参数漏了个字段，重交一次：", "assistant"),
        blocks_message("assistant", vec![handed_call("c6", sound)]),
        blocks_message("user", vec![tool_result("c6")]),
    ];
    let shown = hide_lead_engine_turns(messages);
    // 用户的话、「收到…」、没交上的那张卡、它那句没交上的回执、「重交一次」后面跟着小条。
    assert_eq!(shown.len(), 5, "{shown:?}");
    assert!(
        matches!(shown[2].content[0], ContentBlock::ToolUse { .. }),
        "{shown:?}"
    );
    assert!(
        matches!(shown[3].content[0], ContentBlock::ToolResult { .. }),
        "{shown:?}"
    );
    let merged = only_text(&shown[4]);
    assert!(
        merged.starts_with("参数漏了个字段，重交一次：\n\n```jishu-action\n"),
        "{merged:?}"
    );
    assert!(
        merged.contains("\"type\": \"plan\"") && merged.contains("单文件网页"),
        "{merged:?}"
    );
}

#[test]
fn an_accepted_call_that_left_out_the_type_is_read_as_the_decision_note() {
    let messages = vec![
        text_of("给登录页加验证码", "user"),
        text_of("好的。", "assistant"),
        blocks_message(
            "assistant",
            vec![handed_call(
                "c3",
                serde_json::json!({"acceptance": "登录必须先过验证码"}),
            )],
        ),
        blocks_message("user", vec![tool_result("c3")]),
    ];
    let shown = hide_lead_engine_turns(messages);
    assert_eq!(
        shown.len(),
        2,
        "收下了的那次画成小条、结果条收走：{shown:?}"
    );
    let merged = only_text(&shown[1]);
    assert!(
        merged.contains("\"type\": \"plan\"") && merged.contains("登录必须先过验证码"),
        "小条里的动作是补过类型的，和引擎记下的一致：{merged:?}"
    );
    assert_eq!(
        parse_lead_action(merged),
        Some(TalkAction::Plan {
            acceptance: Some("登录必须先过验证码".into()),
            plan: None,
        })
    );
}

#[tokio::test]
async fn an_action_handed_in_through_the_tool_moves_the_task_on_even_without_a_block_in_the_reply()
{
    let h = Harness::new();
    let (task, key) = start_from_conversation(&h).await;
    let receipt = h
        .svc
        .record_lead_tool_action(
            LEAD_REAL,
            serde_json::json!({"type": "plan", "acceptance": "登录必须先过验证码"}),
        )
        .expect("交上了")
        .done();
    assert!(receipt.starts_with("已交给引擎"), "{receipt}");
    // 写给他看的话里没有动作块。
    h.push(
        &key,
        vec![
            text_event("好的。验收标准：登录必须先过验证码。"),
            complete_event(),
        ],
    );
    h.tick_now().await;
    let moved = h.task(&task.id);
    assert_eq!(
        moved.status,
        TaskStatus::Dispatching,
        "经工具交的动作照样让任务往下走"
    );
    assert_eq!(moved.acceptance.as_deref(), Some("登录必须先过验证码"));
    assert!(h.has_event("验收标准已定，正在请分派者拆分步骤：登录必须先过验证码"));
    h.await_dispatcher(2).await;
    assert!(h.dispatcher_prompts()[1].contains("登录必须先过验证码"));
    h.dispatcher_reply(2, &plan(&[("s1", "登录页加验证码", PROJECT_A, &[])]))
        .await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Confirming);
    // 交过的动作只管这一轮：下一轮它只说了话，任务不动。
    h.svc
        .begin_lead_turn(LEAD_REAL)
        .await
        .expect("还是分派者会话");
    human_turn(&h, &key, "方案出来我再看。").await;
    assert_eq!(h.dispatcher_calls(), 2, "没有再交动作，引擎不再动");
    assert_eq!(h.task(&task.id).status, TaskStatus::Confirming, "任务没动");
}

#[tokio::test]
async fn an_action_the_engine_already_acknowledged_is_carried_out_even_if_the_turn_is_stopped_afterwards(
) {
    use crate::command_center::model::{TapEvent, TurnEnd};
    let h = Harness::new();
    let (task, key) = start_from_conversation(&h).await;
    let stopped = || {
        vec![
            text_event("好的。"),
            TapEvent::TurnComplete {
                end: TurnEnd::Aborted,
            },
        ]
    };
    let noted = || {
        h.texts()
            .iter()
            .filter(|t| t.contains("分派者这一轮没有正常结束"))
            .count()
    };
    // 没交动作就被停止（任务还没有方案）：不判失败，时间线上也什么都不记——和普通会话点停止一样
    // （v0.10.1 需求4 批次08，用户 2026-12-15 晚；「真的出错」才走 talk_failed）。
    h.push(&key, stopped());
    h.tick_now().await;
    assert_eq!(
        h.task(&task.id).status,
        TaskStatus::Pending,
        "没交动作的任务不动"
    );
    assert!(
        !h.texts().iter().any(|t| t.contains("你点了停止")),
        "会话顶上不再有「你点了停止」的提示：{}",
        h.texts().join(" | ")
    );
    assert_eq!(noted(), 0, "人点的停止不算「没正常结束」");
    // 经工具交了动作（引擎回过「已交给引擎」）、然后这一轮被停止：动作照做，「没正常结束」照记
    //（它交过要引擎做的事，不算「没交方案」）。
    let _ = h
        .svc
        .begin_lead_turn(LEAD_REAL)
        .await
        .expect("还是分派者会话");
    h.svc
        .record_lead_tool_action(
            LEAD_REAL,
            serde_json::json!({"type": "plan", "acceptance": "登录必须先过验证码"}),
        )
        .expect("交上了")
        .done();
    h.push(&key, stopped());
    h.tick_now().await;
    let moved = h.task(&task.id);
    assert_eq!(
        moved.status,
        TaskStatus::Dispatching,
        "回过「已交给引擎」的动作不因为这一轮被停止就不算"
    );
    assert_eq!(moved.acceptance.as_deref(), Some("登录必须先过验证码"));
    assert!(h.has_event("验收标准已定，正在请分派者拆分步骤：登录必须先过验证码"));
    assert_eq!(noted(), 1, "交过动作的那一轮被停止照旧记一笔");
}

#[tokio::test]
async fn the_last_tool_action_of_the_turn_is_the_one_used() {
    let h = Harness::new();
    let (task, key) = start_from_conversation(&h).await;
    let mut receipts = Vec::new();
    for acceptance in ["第一条", "第二条"] {
        receipts.push(
            h.svc
                .record_lead_tool_action(
                    LEAD_REAL,
                    serde_json::json!({"type": "plan", "acceptance": acceptance}),
                )
                .expect("交上了")
                .done(),
        );
    }
    // 同一轮里第二次交 plan 只能是改了主意：以后一次为准，回执里说明前一次作废。
    assert!(
        receipts[0].starts_with("已交给引擎") && !receipts[0].contains("作废"),
        "{}",
        receipts[0]
    );
    assert!(receipts[1].contains("以这次为准"), "{}", receipts[1]);
    // 回复里另写了一个动作块（老习惯）：以工具交来的为准。
    h.push(&key, vec![text_event(PLAN_ACTION), complete_event()]);
    h.tick_now().await;
    assert_eq!(h.task(&task.id).acceptance.as_deref(), Some("第二条"));
    h.await_dispatcher(2).await;
    assert_eq!(
        h.dispatcher_calls(),
        2,
        "两个 plan 并成一个：出方案只请一次"
    );
    assert!(
        h.dispatcher_prompts()[1].contains("第二条")
            && !h.dispatcher_prompts()[1].contains("第一条")
    );
    // 并成一个之后没有「已经有方案了」那种做不了的记录。
    assert!(
        !h.texts().iter().any(|t| t.contains("它已经有方案了")),
        "{}",
        h.texts().join(" | ")
    );
}

// ── v0.10.0 终审 Z-P1-5 / Z-P1-6：回「已交给引擎」得是真的 ──

/** 两步同时在执行的任务（互不依赖）；返回分派者的会话键。 */
async fn start_two(h: &Harness) -> String {
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[("s1", "甲", PROJECT_A, &[]), ("s2", "乙", PROJECT_A, &[])]),
    )
    .await;
    h.tick().await;
    assert_eq!(h.steps(&task.id).len(), 2);
    for title in ["甲", "乙"] {
        let step = h.step(&task.id, title);
        assert_eq!(step.status, StepStatus::Running);
        h.step_key(&step).await;
    }
    h.dispatcher_key(1).await
}

#[tokio::test]
async fn a_tool_action_in_a_turn_the_engine_asked_for_is_refused_and_leaves_nothing_behind() {
    let h = Harness::new();
    let (task, key) = start_from_conversation(&h).await;
    // 人在会话里发起：这一轮经工具交了 plan，引擎接着请它出方案——那是引擎问它的轮次。
    h.svc
        .record_lead_tool_action(
            LEAD_REAL,
            serde_json::json!({"type": "plan", "acceptance": "登录必须先过验证码"}),
        )
        .expect("交上了")
        .done();
    h.push(&key, vec![text_event("好的。"), complete_event()]);
    h.tick_now().await;
    h.await_dispatcher(2).await;
    // 它不按本轮格式回答，反倒又调了工具：回绝、告诉它这一轮该怎么答，什么都不记。
    let err = h
        .svc
        .record_lead_tool_action(
            LEAD_REAL,
            serde_json::json!({"type": "instruct", "step": "1", "text": "快点"}),
        )
        .expect_err("引擎正在问它的轮次里不能收");
    assert!(
        err.contains("引擎正在问你")
            && err.contains("不要调用 jishu_action")
            && err.contains("没有交上"),
        "{err}"
    );
    {
        let rt = h.svc.lock_rt();
        let tracked = rt
            .canonical_key(LEAD_REAL)
            .and_then(|k| rt.sessions.get(&k))
            .expect("分派者会话在册");
        assert!(tracked.tool_actions.is_empty(), "被回绝的调用不能留在册上");
    }
    // 它照格式回答了：任务走到「方案待确认」，没有多出来的一句补话。
    h.dispatcher_reply(2, &plan(&[("s1", "登录页加验证码", PROJECT_A, &[])]))
        .await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Confirming);
    assert!(h.launcher.steers().is_empty());
    assert!(
        !h.texts().iter().any(|t| t.contains("补了一句话")),
        "{}",
        h.texts().join(" | ")
    );
}

#[tokio::test]
async fn a_tool_action_when_nobody_is_talking_to_the_lead_is_refused() {
    let h = Harness::new();
    let (task, key) = start_from_conversation(&h).await;
    // 这一轮它只说话：回合结束，人在和它说话的那一轮就完了。
    human_turn(&h, &key, "方案出来我再看。").await;
    assert!(!h.svc.lock_rt().lead_turns.contains_key(&task.id));
    // 之后才调工具（没有人在和它说话，引擎也没在问它）：交不上，回它原因，什么都不记。
    let err = h
        .svc
        .record_lead_tool_action(
            LEAD_REAL,
            serde_json::json!({"type": "plan", "acceptance": "登录必须先过验证码"}),
        )
        .expect_err("没人在和它说话时不能收");
    assert!(
        err.contains("没有人在和你商量") && err.contains("没有交上"),
        "{err}"
    );
    assert_eq!(h.task(&task.id).status, TaskStatus::Pending, "任务不动");
}

#[tokio::test]
async fn two_actions_handed_in_through_the_tool_in_one_turn_are_both_carried_out() {
    let h = Harness::new();
    let lead = start_two(&h).await;
    resolve_lead(&h, &lead, LEAD_REAL).await;
    h.svc.begin_lead_turn(LEAD_REAL).await.expect("分派者会话");
    // 用户一句话要两件事：它交了两次。每一句当场就做（回执照做成的结果说）。
    for (step, text) in [("1", "直接用示例配置"), ("2", "日志写进临时目录")] {
        let receipt = hand_instruct(&h, step, text).await;
        assert!(receipt.starts_with("已交给引擎"), "{receipt}");
    }
    h.push(
        LEAD_REAL,
        vec![text_event("好的，两件事都交代了。"), complete_event()],
    );
    h.tick_now().await;
    let steers = h.launcher.steers();
    assert_eq!(
        steers.len(),
        2,
        "回过两次「已交给引擎」，两件都做了、各做一次：{steers:?}"
    );
    assert!(steers[0].1.contains("直接用示例配置"), "{}", steers[0].1);
    assert!(steers[1].1.contains("日志写进临时目录"), "{}", steers[1].1);
    assert!(h.has_event("主会话让步骤 1「甲」接着做：直接用示例配置"));
    assert!(h.has_event("主会话让步骤 2「乙」接着做：日志写进临时目录"));
}

#[tokio::test]
async fn two_action_blocks_in_one_reply_are_both_carried_out() {
    let h = Harness::new();
    let lead = start_two(&h).await;
    human_turn(
        &h,
        &lead,
        "好的，两件事都交代了。\n\n```jishu-action\n{\"type\": \"instruct\", \"step\": 1, \"text\": \"直接用示例配置\"}\n```\n\
         ```jishu-action\n{\"type\": \"instruct\", \"step\": 2, \"text\": \"日志写进临时目录\"}\n```",
    )
    .await;
    let steers = h.launcher.steers();
    assert_eq!(steers.len(), 2, "两个动作块都要做：{steers:?}");
}

#[tokio::test]
async fn the_same_action_handed_in_twice_is_carried_out_once() {
    let h = Harness::new();
    let lead = start_two(&h).await;
    resolve_lead(&h, &lead, LEAD_REAL).await;
    h.svc.begin_lead_turn(LEAD_REAL).await.expect("分派者会话");
    for _ in 0..2 {
        hand_instruct(&h, "1", "直接用示例配置").await;
    }
    h.push(LEAD_REAL, vec![text_event("好的。"), complete_event()]);
    h.tick_now().await;
    assert_eq!(
        h.launcher.steers().len(),
        1,
        "同一句话交两遍，执行者只收一次"
    );
}

/// 经工具交一句「补的话」，并把当场做的那一步做掉（生产里是 hub_invoke 桥起独立任务做这一步）。
/// 返回回执。同一轮里交过的第二遍回的是「交上了」那一句，不重复做。
async fn hand_instruct(h: &Harness, step: &str, text: &str) -> String {
    use crate::command_center::talk::LeadToolReceipt;
    match h
        .svc
        .record_lead_tool_action(
            LEAD_REAL,
            serde_json::json!({"type": "instruct", "step": step, "text": text}),
        )
        .expect("交上了")
    {
        LeadToolReceipt::HandedInstruct { task_id, action } => {
            let TalkAction::Instruct { step, text } = action else {
                panic!("补的一句话解出来不是 instruct");
            };
            h.svc
                .land_handed_instruct_tool(&task_id, &step, &text)
                .await
                .expect("做成了")
        }
        LeadToolReceipt::Done(receipt) => receipt,
        other => panic!("补的一句话不该走到别的收据上：{other:?}"),
    }
}

// 2026-12-14 公司体验反馈第 7 条：人在主智能体的会话里说「把这个问题转给第 1 步的执行者」，那一步多半
// 早做完了——以前引擎直接拒绝（「这个步骤已经完成，不能再推进」），回执却先说了「已交给引擎」，拒绝的
// 原因只进任务的时间线，主智能体接着说「已经转给执行者了」，执行者什么都没收到。
#[tokio::test]
async fn a_follow_up_handed_through_the_tool_for_a_finished_step_runs_the_executor_again() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[("s1", "甲", PROJECT_A, &[]), ("s2", "乙", PROJECT_A, &[])]),
    )
    .await;
    h.tick().await;
    let key = h.step_key(&h.step(&task.id, "甲")).await;
    h.step_key(&h.step(&task.id, "乙")).await;
    let lead = h.dispatcher_key(1).await;
    resolve_lead(&h, &lead, LEAD_REAL).await;
    // 第 1 步做完了。
    let n = finish_turn(&h, &key, "STEP_RESULT: done").await;
    h.dispatcher_reply(n, DONE).await;
    assert_eq!(h.step(&task.id, "甲").status, StepStatus::Completed);

    h.svc.begin_lead_turn(LEAD_REAL).await.expect("分派者会话");
    let sends_before = h.executor_sends().len();
    let receipt = hand_instruct(&h, "1", "再看一眼登录页").await;
    assert!(receipt.starts_with("已交给引擎"), "{receipt}");
    assert!(
        receipt.contains("第 1 步「甲」") && receipt.contains("已收到"),
        "回执说的是做成了：{receipt}"
    );
    // 那一步带着这句话再跑一轮：回到运行中，作为新一轮发给执行者；时间线上照旧记一笔。
    assert_eq!(h.step(&task.id, "甲").status, StepStatus::Running);
    let sends = h.executor_sends();
    assert_eq!(sends.len(), sends_before + 1, "作为新一轮发给执行者");
    let last = &sends[sends.len() - 1].message;
    assert!(last.contains("再看一眼登录页"), "{last}");
    assert!(h.has_event("主会话让步骤 1「甲」接着做：再看一眼登录页"));
    // 主智能体这一轮结束：不做第二遍。
    h.push(
        LEAD_REAL,
        vec![text_event("已经转给执行者了。"), complete_event()],
    );
    h.tick_now().await;
    assert_eq!(
        h.executor_sends().len(),
        sends_before + 1,
        "回合结束不做第二遍"
    );
}

// 同一件人看得见的事——主会话给步骤补了一句话、让它（再）接着做——时间线上只能有一种记法：
// 九个调度动作里 `continue` 带一句话（`lead_actions.rs`）和 `instruct`（工具 / 文字两条搬法，
// 02 的 15.1：「现在的 instruct 走的就是这条路，把名字和说明摆出来」）要写同一种事件、同一句话。
// 统一按 02 的设计记 `lead_action`：「主会话让步骤 N「…」接着做：……」。
#[tokio::test]
async fn an_instruct_and_a_continue_write_the_same_timeline_line() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[("s1", "甲", PROJECT_A, &[]), ("s2", "乙", PROJECT_A, &[])]),
    )
    .await;
    h.tick().await;
    let key = h.step_key(&h.step(&task.id, "甲")).await;
    h.step_key(&h.step(&task.id, "乙")).await;
    let lead = h.dispatcher_key(1).await;
    resolve_lead(&h, &lead, LEAD_REAL).await;
    // 第 1 步做完了。
    let n = finish_turn(&h, &key, "STEP_RESULT: done").await;
    h.dispatcher_reply(n, DONE).await;
    assert_eq!(h.step(&task.id, "甲").status, StepStatus::Completed);

    // 经工具交一句「补的话」（instruct）。
    h.svc.begin_lead_turn(LEAD_REAL).await.expect("分派者会话");
    let receipt = hand_instruct(&h, "1", "再看一眼登录页").await;
    assert!(receipt.starts_with("已交给引擎"), "{receipt}");
    assert!(
        h.has_event("主会话让步骤 1「甲」接着做：再看一眼登录页"),
        "instruct 与 continue 同一种记法：{}",
        h.texts().join(" | ")
    );
    assert!(
        !h.has_kind("step_talk_instructed"),
        "不再有第二种记法：{}",
        h.kinds().join(" | ")
    );
    h.push(
        LEAD_REAL,
        vec![text_event("已经转给执行者了。"), complete_event()],
    );
    h.tick_now().await;

    // 九个调度动作里的 `continue` 带同一句话：同一种事件、同一句话。
    let again = h.step(&task.id, "甲").status;
    assert_eq!(again, StepStatus::Running, "补话那一轮在跑");
    h.svc.begin_lead_turn(LEAD_REAL).await.expect("分派者会话");
    let landed = h
        .svc
        .land_handed_scheduling_tool(
            &task.id,
            crate::command_center::lead_actions::LeadSchedulingAction::Continue {
                step: "1".to_string(),
                text: Some("再检查一遍".to_string()),
            },
        )
        .await;
    assert!(landed.is_ok(), "{landed:?}");
    assert!(h.has_event("主会话让步骤 1「甲」接着做：再检查一遍"));
    assert!(
        !h.has_kind("step_talk_instructed"),
        "两种搬法都只有 lead_action 一种记法"
    );
}

// 上面那对孪生的回执面：`continue` 带了话就是「补一句话」，回给主会话的那句也和 `instruct`
// 用同一份话术（`task-receipt-instruct` 的做成句），同一件事不写两种回执；不带话（只是让
// 停着的步骤接着跑）照旧说调度动作那句「已让……接着做」。
#[tokio::test]
async fn a_continue_with_text_answers_with_the_instruct_receipt_sentence() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[("s1", "甲", PROJECT_A, &[]), ("s2", "乙", PROJECT_A, &[])]),
    )
    .await;
    h.tick().await;
    let key = h.step_key(&h.step(&task.id, "甲")).await;
    h.step_key(&h.step(&task.id, "乙")).await;
    let lead = h.dispatcher_key(1).await;
    resolve_lead(&h, &lead, LEAD_REAL).await;
    // 第 1 步做完了。
    let n = finish_turn(&h, &key, "STEP_RESULT: done").await;
    h.dispatcher_reply(n, DONE).await;
    assert_eq!(h.step(&task.id, "甲").status, StepStatus::Completed);

    h.svc.begin_lead_turn(LEAD_REAL).await.expect("分派者会话");
    let receipt = h
        .svc
        .land_handed_scheduling_tool(
            &task.id,
            crate::command_center::lead_actions::LeadSchedulingAction::Continue {
                step: "1".to_string(),
                text: Some("再检查一遍".to_string()),
            },
        )
        .await
        .expect("带话的 continue 做成了");
    // 与 instruct 那句同一份话术、同一个填法，不再套调度的「做成了」框。
    let expected = crate::command_center::prompts::instruct_receipt(
        crate::command_center::prompts::InstructReceipt::Ok,
        &[("position", "1"), ("title", "甲")],
    );
    assert_eq!(
        receipt,
        format!(
            "{}：{expected}",
            crate::command_center::talk::LEAD_ACTION_ACCEPTED
        ),
        "continue 带话的回执就是 instruct 那句"
    );
}

#[tokio::test]
async fn a_follow_up_handed_through_the_tool_for_a_missing_step_tells_the_lead_which_steps_exist() {
    use crate::command_center::talk::LeadToolReceipt;
    let h = Harness::new();
    let lead = start_two(&h).await;
    resolve_lead(&h, &lead, LEAD_REAL).await;
    h.svc.begin_lead_turn(LEAD_REAL).await.expect("分派者会话");
    let LeadToolReceipt::HandedInstruct { task_id, action } = h
        .svc
        .record_lead_tool_action(
            LEAD_REAL,
            serde_json::json!({"type": "instruct", "step": "9", "text": "看看第九步"}),
        )
        .expect("交上了")
    else {
        panic!("第一次交的补话应当场做");
    };
    let TalkAction::Instruct { step, text } = action else {
        panic!("补的一句话解出来不是 instruct");
    };
    let err = h
        .svc
        .land_handed_instruct_tool(&task_id, &step, &text)
        .await
        .unwrap_err();
    assert!(
        !err.starts_with("已交给引擎"),
        "没交上就不能看上去像交上了：{err}"
    );
    assert!(
        err.contains("没有第 9 步")
            && err.contains("第 1 步「甲」")
            && err.contains("第 2 步「乙」"),
        "把现有的步骤告诉它：{err}"
    );
    assert!(h.has_event("分派者想给第 9 步补话，但没找到这一步"));
    assert!(h.launcher.steers().is_empty());
}

#[tokio::test]
async fn a_follow_up_that_could_not_reach_the_executor_comes_back_as_not_delivered() {
    let h = Harness::new();
    let lead = start_two(&h).await;
    resolve_lead(&h, &lead, LEAD_REAL).await;
    h.svc.begin_lead_turn(LEAD_REAL).await.expect("分派者会话");
    h.launcher.fail_steer("会话已关闭");
    use crate::command_center::talk::LeadToolReceipt;
    let LeadToolReceipt::HandedInstruct { task_id, action } = h
        .svc
        .record_lead_tool_action(
            LEAD_REAL,
            serde_json::json!({"type": "instruct", "step": "1", "text": "直接用示例配置"}),
        )
        .expect("交上了")
    else {
        panic!("第一次交的补话应当场做");
    };
    let TalkAction::Instruct { step, text } = action else {
        panic!("补的一句话解出来不是 instruct");
    };
    let err = h
        .svc
        .land_handed_instruct_tool(&task_id, &step, &text)
        .await
        .unwrap_err();
    assert!(!err.starts_with("已交给引擎"), "{err}");
    assert!(
        err.contains("没收到这句话") && err.contains("会话已关闭"),
        "回执说没送到、带着原因：{err}"
    );
    assert!(h.has_event("分派者想给步骤 1 补话，但没发出去"));
}

#[tokio::test]
async fn a_turn_that_handed_a_follow_up_through_the_tool_ignores_the_action_block_in_its_reply() {
    let h = Harness::new();
    let lead = start_two(&h).await;
    resolve_lead(&h, &lead, LEAD_REAL).await;
    h.svc.begin_lead_turn(LEAD_REAL).await.expect("分派者会话");
    hand_instruct(&h, "1", "直接用示例配置").await;
    // 回复里又写了一遍同一件事（老习惯）：这一轮交过工具，就只认工具，不做第二遍。
    h.push(
        LEAD_REAL,
        vec![
            text_event(
                "好的。\n\n```jishu-action\n{\"type\": \"instruct\", \"step\": 1, \"text\": \"直接用示例配置\"}\n```",
            ),
            complete_event(),
        ],
    );
    h.tick_now().await;
    assert_eq!(
        h.launcher.steers().len(),
        1,
        "只认工具：回复里的动作块不做第二遍"
    );
}

#[tokio::test]
async fn a_reply_with_one_readable_and_one_unreadable_block_does_the_readable_one_and_says_so() {
    let h = Harness::new();
    let lead = start_two(&h).await;
    human_turn(
        &h,
        &lead,
        "好的。\n\n```jishu-action\n{\"type\": \"instruct\", \"step\": 1, \"text\": \"直接用示例配置\"}\n```\n\
         ```jishu-action\n{\"type\": \"instruct\", \"step\": 2}\n```",
    )
    .await;
    assert_eq!(h.launcher.steers().len(), 1, "认得出的那件照做");
    assert!(
        h.texts()
            .iter()
            .any(|t| t.contains("有 1 件它写的动作块认不出来，没有执行")),
        "{}",
        h.texts().join(" | ")
    );
}

#[tokio::test]
async fn a_tool_action_from_a_session_that_is_not_the_lead_is_refused_with_a_reason() {
    let h = Harness::new();
    let plan = serde_json::json!({"type": "plan", "acceptance": "登录必须先过验证码"});
    // 不在追踪的会话（人在主智能体工作目录里开的普通会话、或还没发起任务）。
    let err = h
        .svc
        .record_lead_tool_action("01a22e2e-stray-4c6d-9f10-bbbbbbbbbbbb", plan.clone())
        .unwrap_err();
    assert!(err.contains("不是任务的主智能体会话"), "{err}");
    // 执行者的会话。
    let (task, _, _) = h.start_single(Tier::FullAuto).await;
    let step = h.steps(&task.id)[0].clone();
    let key = h.step_key(&step).await;
    let err = h
        .svc
        .record_lead_tool_action(&key, plan.clone())
        .unwrap_err();
    assert!(err.contains("不是主智能体"), "{err}");
    // 动作认不出：给它一句它好改的话，什么都没记下。
    let (task, key) = start_from_conversation(&h).await;
    let err = h
        .svc
        .record_lead_tool_action(
            LEAD_REAL,
            serde_json::json!({"type": "instruct", "step": "2"}),
        )
        .unwrap_err();
    assert!(
        err.contains("动作认不出来") && err.contains("instruct 带 step 和 text"),
        "{err}"
    );
    h.push(&key, vec![text_event("好的。"), complete_event()]);
    h.tick_now().await;
    assert_eq!(
        h.task(&task.id).status,
        TaskStatus::Pending,
        "没交上动作：任务不动"
    );
}

// ── 终审 Z-P1-8：说明块的话术搬进话术文件（resources/prompts/task-talk-*.md）前后，渲染出来的字一字不差 ──
//
// 对照是搬之前——话术还内联在代码里的时候——渲染出来的整块：两种措辞 × 三种任务状态，共六份。
// 以后改了措辞：改话术文件 + 版本号 +1 + 台账追加一行，再把这里的对照换成新的整块。

/// 说明块的几种任务状态：还没有方案（没有验收标准）、执行中（三步各一种状态、带验收标准）、已完成；
/// 另有一份**分步指定**的待出方案任务（带可选执行智能体）——【执行者方式】的 per_step 片段和
/// 【出方案的要求】里 agent 字段那一行，只有它渲染出来，逐字节对照也靠它。
fn talk_block_cases() -> Vec<(
    &'static str,
    Task,
    Vec<Step>,
    crate::command_center::talk::PlanMaterials,
)> {
    use crate::command_center::talk::PlanMaterials;
    let mut pending = sample_task("t-start", TaskStatus::Pending);
    pending.acceptance = None;
    // 出方案要用的材料（第三段 1）：和 `request()` 建任务时同一份清单（alpha / beta，未限定范围）。
    let materials = PlanMaterials {
        projects: vec![
            KnownProject {
                path: PROJECT_A.to_string(),
                name: "alpha".to_string(),
            },
            KnownProject {
                path: PROJECT_B.to_string(),
                name: "beta".to_string(),
            },
        ],
        projects_omitted: 0,
        projects_locked: false,
        // 【执行者推荐】（v0.10.3 需求1）：测试材料不带推荐段。
        recommendations: String::new(),
        known_agents: Vec::new(),
    };
    // 同款材料带上可选的执行智能体（【出方案的要求】里 agent 字段走「列出 id」那一形）。
    let mut per_step_materials = materials.clone();
    per_step_materials.known_agents = vec![
        EXECUTOR.to_string(),
        "codex".to_string(),
        "opencode".to_string(),
    ];
    let mut per_step = sample_task("t-per-step", TaskStatus::Pending);
    per_step.executor_mode = ExecutorMode::PerStep;
    per_step.acceptance = None;
    let mut active = sample_task("t-active", TaskStatus::Active);
    active.acceptance = Some("登录接口有测试".into());
    let steps = vec![
        sample_step("t-active-s1", "t-active", StepStatus::Running),
        sample_step("t-active-s2", "t-active", StepStatus::Completed),
        sample_step("t-active-s3", "t-active", StepStatus::Queued),
    ];
    vec![
        ("pending", pending, Vec::new(), materials),
        ("pending-perstep", per_step, Vec::new(), per_step_materials),
        ("active", active, steps.clone(), PlanMaterials::default()),
        (
            "done",
            sample_task("t-done", TaskStatus::Done),
            steps,
            PlanMaterials::default(),
        ),
    ]
}

#[test]
fn the_task_talk_block_reads_exactly_as_it_did_before_the_wording_moved_into_files() {
    use crate::command_center::talk::{talk_context_block_with, LeadHandoff};
    let exported: [(&str, &str, LeadHandoff); 8] = [
        (
            "pending",
            include_str!("fixtures/task-talk/pending-text.txt"),
            LeadHandoff::Text,
        ),
        (
            "pending",
            include_str!("fixtures/task-talk/pending-tool.txt"),
            LeadHandoff::Tool,
        ),
        // 分步指定的任务补的对照：【执行者方式】的 per_step 措辞和【出方案的要求】里
        // 「原样写这些 id 之一」那一行只有它渲染出来——改这两处的话术，这里必须跟着重出。
        (
            "pending-perstep",
            include_str!("fixtures/task-talk/pending-perstep-text.txt"),
            LeadHandoff::Text,
        ),
        (
            "pending-perstep",
            include_str!("fixtures/task-talk/pending-perstep-tool.txt"),
            LeadHandoff::Tool,
        ),
        (
            "active",
            include_str!("fixtures/task-talk/active-text.txt"),
            LeadHandoff::Text,
        ),
        (
            "active",
            include_str!("fixtures/task-talk/active-tool.txt"),
            LeadHandoff::Tool,
        ),
        (
            "done",
            include_str!("fixtures/task-talk/done-text.txt"),
            LeadHandoff::Text,
        ),
        (
            "done",
            include_str!("fixtures/task-talk/done-tool.txt"),
            LeadHandoff::Tool,
        ),
    ];
    let cases = talk_block_cases();
    for (state, expected, handoff) in exported {
        // 对照文件检出时换行可能是 CRLF：按 LF 比。
        let expected = expected.replace("\r\n", "\n");
        let (_, task, steps, materials) = cases
            .iter()
            .find(|(name, _, _, _)| *name == state)
            .expect("对照的任务状态");
        assert_eq!(
            talk_context_block_with(task, steps, handoff, materials, &Default::default()),
            expected,
            "{state} · {handoff:?}"
        );
    }
}

/// Worktree 模式开着（v0.10.2 需求16）：说明块的【出方案的要求】带【Worktree 模式】段、划树的规则
/// 和带 `worktree` 字段的样例（和考卷同一份）；没开的一处都不带（上面的逐字对照已钉住）。
#[test]
fn the_talk_plan_brief_carries_the_worktree_materials_when_the_mode_is_on() {
    use crate::command_center::talk::{talk_context_block_with, LeadHandoff};
    let cases = talk_block_cases();
    // 【出方案的要求】只在任务还没有方案（说明块带「现在就由你来出方案」那一段）时出现。
    let (_, task, steps, materials) = cases
        .iter()
        .find(|(name, _, _, _)| *name == "pending")
        .expect("对照的任务状态");
    let mut worktree_task = task.clone();
    worktree_task.worktree_mode = true;
    worktree_task.integration_branch = Some("main".into());
    let block = talk_context_block_with(
        &worktree_task,
        steps,
        LeadHandoff::Text,
        materials,
        &Default::default(),
    );
    assert!(
        block.contains("【Worktree 模式】"),
        "说明块要带 Worktree 段"
    );
    assert!(block.contains("集成分支 main"));
    assert!(
        block.contains("标了 worktree 的步骤各在自己的工作树里做"),
        "拆分要求多一条划树的规则"
    );
    assert!(
        block.contains("\"worktree\": \"own\""),
        "方案样例带 worktree 字段"
    );

    let plain = talk_context_block_with(
        task,
        steps,
        LeadHandoff::Text,
        materials,
        &Default::default(),
    );
    assert!(!plain.contains("【Worktree 模式】"));
    assert!(!plain.contains("worktree"));
}

/// 改了说明块的话术以后重出对照样本（照 task-prompts 的 `rewrite_snapshot_fixtures` 的做法）：
/// `cargo test --manifest-path src-tauri/Cargo.toml --lib rewrite_task_talk_fixtures -- --ignored`
#[test]
#[ignore]
fn rewrite_task_talk_fixtures() {
    use crate::command_center::talk::{talk_context_block_with, LeadHandoff};
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("src/command_center/tests/fixtures/task-talk");
    for (state, task, steps, materials) in talk_block_cases() {
        for (handoff, suffix) in [(LeadHandoff::Text, "text"), (LeadHandoff::Tool, "tool")] {
            let text =
                talk_context_block_with(&task, &steps, handoff, &materials, &Default::default());
            std::fs::write(dir.join(format!("{state}-{suffix}.txt")), text)
                .unwrap_or_else(|e| panic!("写夹具 {state}-{suffix}.txt 失败：{e}"));
        }
    }
}

/// 两种措辞只差在「动作怎么交」和起手规则的第 2、5 条；任务目标、任务现状、步骤清单是代码按档案算的，
/// 不随措辞变。
#[test]
fn the_two_wordings_differ_only_where_the_handoff_is_explained() {
    use crate::command_center::talk::{talk_context_block_with, LeadHandoff};
    for (state, task, steps, materials) in talk_block_cases() {
        let text = talk_context_block_with(
            &task,
            &steps,
            LeadHandoff::Text,
            &materials,
            &Default::default(),
        );
        let tool = talk_context_block_with(
            &task,
            &steps,
            LeadHandoff::Tool,
            &materials,
            &Default::default(),
        );
        let head = |block: &str| block[..block.find("\n【怎么回答】").unwrap()].to_string();
        assert_eq!(
            head(&text),
            head(&tool),
            "{state}：说明块前半段两种措辞相同"
        );
        assert!(tool.contains("调用 jishu_action 工具"), "{state}");
        assert!(!text.contains("jishu_action"), "{state}");
    }
}

/// 步数上限退役（v0.10.2 需求15 批次10，用户 2026-12-20 夜裁决「不应该限制步骤数量」）：
/// 渲染后的分派者考卷（首次出方案 / 安排下一批）与说明块里不再有「2 到 6」；新第 1 条的
/// 「步骤数不设上限」、「互相没有先后关系的步骤会同时执行」与拆分原则句「每个步骤要能由
/// 一个执行者在一次对话里独立做完」在位——钉住不许把步数上限写回去。
#[test]
fn the_rendered_exams_and_talk_block_carry_no_step_count_cap() {
    use crate::command_center::prompts::{dispatcher_exam, ExamArgs, ExamKind};
    use crate::command_center::talk::{talk_context_block_with, LeadHandoff};
    let exam_args = |instruction: &'static str| ExamArgs {
        task_id: "t",
        goal: "给 alpha 项目补上登录功能",
        acceptance: Some("登录接口有测试"),
        instruction,
        current: &[],
        history: &[],
        projects: &[],
        projects_locked: false,
        projects_omitted: 0,
        default_executor: EXECUTOR,
        recommendations: "",
        known_agents: &[],
        corrective: None,
        since_seen: "",
        worktree: false,
        integration_branch: "",
    };
    let dispatch = dispatcher_exam(ExamKind::Initial, &exam_args(""));
    let batch = dispatcher_exam(ExamKind::Batch, &exam_args("安排下一批"));
    let (_, task, steps, materials) = talk_block_cases()
        .into_iter()
        .find(|(name, _, _, _)| *name == "pending")
        .expect("pending 用例");
    let talk_block = talk_context_block_with(
        &task,
        &steps,
        LeadHandoff::Text,
        &materials,
        &Default::default(),
    );
    let principle = "每个步骤要能由一个执行者在一次对话里独立做完";
    for (name, rendered) in [
        ("出方案考卷", dispatch.as_str()),
        ("安排下一批考卷", batch.as_str()),
        ("说明块", talk_block.as_str()),
    ] {
        assert!(
            !rendered.contains("2 到 6"),
            "步数上限退役（用户 2026-12-20 夜裁决不限步骤数量）：{name}不该再有「2 到 6」——{rendered}"
        );
        assert!(
            rendered.contains("步骤数不设上限"),
            "{name}的第 1 条要说「步骤数不设上限」：{rendered}"
        );
        assert!(
            rendered.contains("互相没有先后关系的步骤会同时执行"),
            "{name}要把「没有先后关系的步骤会同时执行」讲在拆分要求里：{rendered}"
        );
        assert!(
            rendered.contains(principle),
            "{name}保留拆分原则句：{rendered}"
        );
    }
    assert!(
        batch.contains("只安排这一批要做的步骤"),
        "【安排要求】的「只安排这一批要做的步骤」保留：{batch}"
    );
}

// ── v0.10.3 需求2 前半：「主智能体的决定」那一行被往来卡片取代──────────────

/// 动作块的语言标记（`talk.rs` 的 `ACTION_BLOCK_LANGUAGE`）。
const ACTION_LANG: &str = "jishu-action";

#[test]
fn non_plan_action_blocks_are_stripped_from_display_text() {
    let instruct = format!(
        "第 2 步我让它用示例配置。\n\n```{ACTION_LANG}\n{{\"type\": \"instruct\", \"step\": 2, \"text\": \"用示例配置\"}}\n```\n\n你再看看第 3 步。"
    );
    let stripped = crate::command_center::talk::strip_non_plan_actions(&instruct);
    assert!(
        !stripped.contains("jishu-action"),
        "调度动作块整段不画（卡片取代）：{stripped}"
    );
    assert!(stripped.contains("第 2 步我让它用示例配置。"), "{stripped}");
    assert!(stripped.contains("你再看看第 3 步。"), "{stripped}");

    // 验收标准的 plan 动作块照旧（围栏理齐、小条画得出）。
    let plan = format!(
        "验收标准定好了。\n\n```{ACTION_LANG}\n{{\"type\": \"plan\", \"acceptance\": \"登录页有验证码\"}}\n```"
    );
    let stripped = crate::command_center::talk::strip_non_plan_actions(&plan);
    assert!(stripped.contains("```jishu-action"), "{stripped}");
    assert!(stripped.contains("登录页有验证码"), "{stripped}");
}

#[test]
fn accepted_tool_calls_other_than_plan_do_not_become_notes() {
    // 经工具交的调度动作：以前画成「主智能体的决定」小条；现在调用块与它的结果条都不给人看
    // （往来卡片读往来记录合成）。plan 的小条照旧。
    let call = Message {
        role: "assistant".into(),
        content: vec![
            ContentBlock::Text {
                text: "我让它跳过第 3 步。".into(),
                tool_ids: Vec::new(),
            },
            ContentBlock::ToolUse {
                id: "call-1".into(),
                name: "jishu_action".into(),
                input: serde_json::json!({"type": "skip", "step": 3}),
                view: None,
            },
        ],
        timestamp: None,
        unsent: None,
        provider: None,
        model: None,
        origin: None,
    };
    let receipt = Message {
        role: "user".into(),
        content: vec![ContentBlock::ToolResult {
            tool_use_id: "call-1".into(),
            content: serde_json::json!("已交给引擎：已跳过这一步。"),
            is_error: false,
            details: None,
        }],
        timestamp: None,
        unsent: None,
        provider: None,
        model: None,
        origin: None,
    };
    let kept = hide_lead_engine_turns(vec![call, receipt]);
    assert_eq!(kept.len(), 1, "结果条收走、调用块不画，只剩分派者说的话");
}

#[test]
fn the_full_plan_tool_call_stays_hidden_behind_the_card() {
    // 带完整方案的 plan 调用（no_note）：卡片跟着出来，调用块不画小条——与现状一致。
    let plan_json = r#"{"title": "登录页", "steps": [{"id": "1", "title": "搭页面", "instruction": "写个登录页", "project": "D:/work/alpha"}]}"#;
    let messages = vec![
        Message {
            role: "assistant".into(),
            content: vec![ContentBlock::ToolUse {
                id: "call-plan".into(),
                name: "jishu_action".into(),
                input: serde_json::json!({"type": "plan", "acceptance": "", "title": "登录页", "steps": serde_json::from_str::<serde_json::Value>(plan_json).unwrap().get("steps").cloned().unwrap()}),
                view: None,
            }],
            timestamp: None,
            unsent: None,
            provider: None,
            model: None,
            origin: None,
        },
        Message {
            role: "user".into(),
            content: vec![ContentBlock::ToolResult {
                tool_use_id: "call-plan".into(),
                content: serde_json::json!("已交给引擎：方案落地了，共 1 步，已直接开始执行。"),
                is_error: false,
                details: None,
            }],
            timestamp: None,
            unsent: None,
            provider: None,
            model: None,
            origin: None,
        },
    ];
    let kept = hide_lead_engine_turns(messages);
    let any_note = kept.iter().any(|m| {
        m.content.iter().any(
            |b| matches!(b, ContentBlock::Text { text, .. } if text.contains("```jishu-action")),
        )
    });
    assert!(!any_note, "带完整方案的调用不画「主智能体的决定」小条");
}
