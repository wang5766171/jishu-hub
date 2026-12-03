//! 场景：人在常规会话页里和分派者（主智能体）说话（v0.10.0 公司实测反馈轮第 6 条 → 装包后第二轮反馈
//! 「直接用常规会话的对话页面就行，没有任何区别」）。分派者的会话就是一条普通会话；这里验数据层的
//! 几件事：引擎轮次带标记、读会话时藏起来；人的话附说明块；回合结束引擎按动作块做事；事件门
//! 不把引擎轮次发往界面。

use super::support::*;
use crate::agent::internal_prompts::{LEAD_TURN_CLOSE, LEAD_TURN_OPEN, TASK_TALK_OPEN};
use crate::agent::normalized::NormalizedEvent;
use crate::command_center::model::*;
use crate::command_center::talk::{
    hide_lead_engine_turns, parse_lead_action, project_lead_engine_turns, read_lead_action,
    talk_context_block, tidy_action_fence, LeadAction, TalkAction, PLAN_CARD_LANGUAGE,
};
use crate::command_center::CommandCenterService;
use crate::session::{ContentBlock, Message};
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
            "{LEAD_TURN_OPEN} kind=\"dispatch\"{LEAD_TURN_CLOSE}\n"
        )),
        "{sent}"
    );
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
    assert!(h.has_event("步骤 1「干活」分派者按你的意思补了一句话：直接用示例配置"));
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Running);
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

#[tokio::test]
async fn the_gate_keeps_engine_turns_away_from_the_gui_and_passes_human_turns() {
    use crate::commands::command_center_launcher::{command_center_gate, Memo};
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.await_dispatcher(1).await;
    let lead = h.dispatcher_key(1).await;
    let gate = command_center_gate(h.svc.clone(), Memo::default());
    // 用思考增量探门：它不进分派者这一轮的回答文本（探完引擎照常能收到干净的方案）。
    let text = NormalizedEvent::Thinking {
        delta: "想想".into(),
    };
    // 引擎正等着出方案的回音：这一轮的事件不发给界面。
    assert!(
        gate(std::slice::from_ref(&text), &lead).is_empty(),
        "引擎轮次不发往界面"
    );
    // 引擎收到方案、方案落地（经事件出口喂回去；真实运行时里那一轮同样过门，界面同样看不到）。
    h.dispatch_plan(&task.id, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    h.tick().await;
    assert_eq!(h.steps(&task.id).len(), 1, "引擎收到了方案");
    // 人在会话页里说话的轮次：照常放行。
    assert_eq!(
        gate(std::slice::from_ref(&text), &lead).len(),
        1,
        "人的轮次照常放行"
    );
    // 不是分派者会话：零成本放行。
    assert_eq!(gate(&[text], "someone-elses-session").len(), 1);
}

/// 收口批评审 R-B P1-1：事件门扣着的那一轮，界面对账（`chat_turn_active`）要答「没有」——
/// 否则「会话」页签在这时打开会接上一条永远等不到结束的流。判据与门同源。
#[tokio::test]
async fn a_turn_the_gate_keeps_from_the_gui_is_not_reported_as_running() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.await_dispatcher(1).await;
    let lead = h.dispatcher_key(1).await;
    // 引擎正等着出方案的回音：进程表说在跑，可这一轮的事件不发界面——界面跟不上。
    assert!(
        !h.svc.ui_followable_turn(&lead, true),
        "引擎轮次不答「在跑」"
    );
    // 不是分派者会话：进程表说什么就是什么。
    assert!(h.svc.ui_followable_turn("someone-elses-session", true));
    assert!(!h.svc.ui_followable_turn("someone-elses-session", false));
    // 引擎收到方案、这一轮结束：之后分派者会话上有回合就都是人的，界面跟得上。
    h.dispatch_plan(&task.id, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    h.tick().await;
    assert!(h.svc.ui_followable_turn(&lead, true));
    assert!(!h.svc.ui_followable_turn(&lead, false));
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
    assert!(
        !floor_is_free(&h.svc, &task.id).await,
        "答完之前引擎得等"
    );
    // 分派者答完了（只是回答，没有动作块）：发言权还回去。
    h.push(
        LEAD_REAL,
        vec![text_event("在第 1 步，还要一会儿。"), complete_event()],
    );
    assert!(
        floor_is_free(&h.svc, &task.id).await,
        "答完了：引擎拿得到"
    );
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
    assert!(
        floor_is_free(&h.svc, &task.id).await,
        "没发出去就不该占着"
    );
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
    let again =
        tokio::time::timeout(Duration::from_millis(300), h.svc.begin_lead_turn(LEAD_REAL)).await;
    assert!(
        matches!(again, Ok(Some(_))),
        "取消后再次发话不该卡在发言权上"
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
    h.dispatch_plan(&b.id, &plan(&[("s1", "乙的活", PROJECT_A, &[])])).await;
    h.tick().await;
    let lead_b = "01a22e2e-lead-b-4c6d-9f10-bbbbbbbbbbbb";
    let pending_b = h.dispatcher_key(2).await;
    resolve_lead(&h, &pending_b, lead_b).await;
    // 两个任务的主智能体会话里各有一轮人在说话。
    h.svc.begin_lead_turn(LEAD_REAL).await.expect("甲：分派者会话");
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
    let started = h.svc.begin_lead_turn(LEAD_REAL).await.expect("档案里有会话号：拿得到发言权");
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
    h.dispatcher_reply(1, &plan(&[("b1", "README", PROJECT_A, &[])])).await;
    h.settle().await;
}

#[tokio::test]
async fn overwriting_a_task_row_leaves_the_tier_and_the_lead_session_alone() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.await_dispatcher(1).await;
    // 分派者在出方案这几秒里：人改了审批档；它的真实会话号落了盘。
    assert!(h.store.set_task_tier(&task.id, Tier::SmartReview, now()).unwrap());
    assert!(h.store.set_task_dispatcher_session(&task.id, LEAD_REAL).unwrap());
    // 方案落地：整行覆盖，拿的是发起分派之前读的那一份任务。
    h.dispatch_plan(&task.id, &plan(&[("s1", "干活", PROJECT_A, &[])])).await;
    let landed = h.task(&task.id);
    assert_eq!(
        landed.tier, Tier::SmartReview,
        "方案落地不把人刚改的审批档写回旧的"
    );
    assert_eq!(
        landed.dispatcher_session_id.as_deref(),
        Some(LEAD_REAL),
        "也不把分派者会话号写回空"
    );
    // 状态迁移（同样是整行覆盖）不碰这两列。
    let mut next = h.task(&task.id);
    assert!(h.store.set_task_tier(&task.id, Tier::ManualReview, now()).unwrap());
    next.status = TaskStatus::Attention;
    h.store.transition_task(&next, &[TaskStatus::Active], None).unwrap();
    let after = h.task(&task.id);
    assert_eq!(after.status, TaskStatus::Attention);
    assert_eq!(after.tier, Tier::ManualReview, "状态迁移不把审批档写回旧的");
    assert_eq!(after.dispatcher_session_id.as_deref(), Some(LEAD_REAL));
}

// ── 装包后第四轮反馈：方案在会话里直接看到、能在会话里点开始执行（tests/06 §十九 CP-R1 ~ R3）──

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
fn adopted_plans_become_cards_and_everything_else_in_engine_turns_stays_hidden() {
    let first = plan(&[("s1", "干活", PROJECT_A, &[])]);
    let second = plan(&[("s1", "登录页", PROJECT_A, &[]), ("s2", "收尾", PROJECT_A, &["s1"])]);
    let rejected = r#"{"title": "x", "steps": [{"id": "s1", "title": "没通过校验", "instruction": "x", "project": "不存在"}]}"#;
    let adopted = vec![adopted_of(&first, None), adopted_of(&second, Some("先只做登录页"))];
    let messages = vec![
        text_of("给登录页加验证码", "user"),
        text_of(&format!("{}你是任务分派者……", marker("dispatch")), "user"),
        text_of(rejected, "assistant"),
        text_of(&format!("{}上一次的输出有问题……", marker("dispatch")), "user"),
        text_of("", "user"),
        text_of(&first, "assistant"),
        text_of("现在到哪了？", "user"),
        text_of("在第 1 步。", "assistant"),
        text_of(&format!("{}复核一下", marker("review")), "user"),
        text_of(DONE, "assistant"),
        text_of("先只做登录页", "user"),
        text_of("好。\n\n```jishu-action\n{\"type\": \"replan\", \"instruction\": \"先只做登录页\"}\n```", "assistant"),
        text_of(&format!("{}任务已经开始执行，用户要求你调整方案", marker("replan")), "user"),
        text_of(&second, "assistant"),
    ];
    let shown = project_lead_engine_turns(messages, &adopted);
    let texts: Vec<&str> = shown
        .iter()
        .map(|m| match &m.content[0] {
            ContentBlock::Text { text, .. } => text.as_str(),
            _ => "",
        })
        .collect();
    assert_eq!(
        shown.iter().map(|m| m.role.as_str()).collect::<Vec<_>>(),
        vec!["user", "assistant", "user", "assistant", "user", "assistant", "assistant"],
        "目标、方案卡片、人问、答、人要求调整、主智能体的话、新方案卡片"
    );
    assert_eq!(texts[0], "给登录页加验证码");
    let card = |i: usize| serde_json::from_str::<serde_json::Value>(
        texts[i].trim_start_matches(&format!("```{PLAN_CARD_LANGUAGE}\n")).trim_end_matches("\n```"),
    )
    .unwrap();
    assert!(texts[1].starts_with(&format!("```{PLAN_CARD_LANGUAGE}\n")), "{}", texts[1]);
    let first_card = card(1);
    assert_eq!(first_card["latest"], false);
    assert_eq!(first_card["plan"]["steps"].as_array().unwrap().len(), 1);
    assert_eq!(first_card["plan"]["steps"][0]["title"], "干活");
    assert_eq!(texts[2], "现在到哪了？");
    assert_eq!(texts[3], "在第 1 步。");
    assert_eq!(texts[4], "先只做登录页");
    assert!(texts[5].starts_with("好。"), "人和分派者的对话原样：{}", texts[5]);
    let second_card = card(6);
    assert_eq!(second_card["latest"], true);
    assert_eq!(second_card["adjusted"], true);
    assert_eq!(second_card["reason"], "先只做登录页");
    assert_eq!(second_card["plan"]["steps"].as_array().unwrap().len(), 2);
    assert!(
        !shown.iter().any(|m| m.content.iter().any(|b| matches!(b, ContentBlock::Text { text, .. } if text.contains("没通过校验") || text.contains("任务分派者") || text.contains("做得不错")))),
        "没通过校验的尝试、引擎的提示词、复核轮次都不给人看"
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

#[test]
fn the_marker_kind_is_read_and_non_engine_messages_have_none() {
    assert_eq!(
        crate::command_center::talk::engine_turn_kind(&text_of(&marker("replan"), "user")).as_deref(),
        Some("replan")
    );
    assert_eq!(crate::command_center::talk::engine_turn_kind(&text_of("你好", "user")), None);
    assert_eq!(crate::command_center::talk::engine_turn_kind(&text_of(&marker("review"), "assistant")), None);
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
    h.dispatcher_reply(2, &plan(&[("s1", "登录页", PROJECT_A, &[])])).await;
    h.settle().await;
    let adopted = h.svc.adopted_plans(LEAD_REAL);
    assert_eq!(adopted.len(), 2, "调整后的方案再记一笔");
    assert_eq!(adopted[1]["adjusted"], true);
    assert_eq!(adopted[1]["reason"], "先只做登录页");
    assert_eq!(adopted[1]["plan"]["steps"][0]["title"], "登录页");
}

// ── 装包后第四轮反馈实测：动作块没收尾 / 写坏 ──

#[test]
fn an_action_block_without_a_closing_fence_still_counts_and_a_broken_one_is_reported() {
    // flash 回答到结尾常常不写收尾的 ```：后面的全当块内容。
    let unclosed = "好的，改成两步。\n\n```jishu-action\n{\"type\": \"replan\", \"instruction\": \"先只做登录页\"}";
    assert_eq!(
        read_lead_action(unclosed),
        LeadAction::Action(TalkAction::Replan { instruction: "先只做登录页".into() })
    );
    // 成对的照旧；写坏的明说，不一声不响。
    assert_eq!(
        read_lead_action("```jishu-action\n{\"type\": \"instruct\", \"step\": 2, \"text\": \"用示例配置\"}\n```"),
        LeadAction::Action(TalkAction::Instruct { step: "2".into(), text: "用示例配置".into() })
    );
    assert_eq!(read_lead_action("```jishu-action\n{not json}\n```"), LeadAction::Malformed);
    assert_eq!(read_lead_action("```jishu-action\n{\"type\": \"replan\"}\n```"), LeadAction::Malformed);
    assert_eq!(read_lead_action("只是说说。"), LeadAction::None);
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
    let tidy = "好。\n\n```jishu-action\n{\"type\": \"replan\", \"instruction\": \"x\"}\n```\n再补一句";
    assert_eq!(tidy_action_fence(tidy), tidy);
    assert_eq!(tidy_action_fence("只是说说。"), "只是说说。");
    // 读会话：人的那一轮里分派者的回答被理整齐，人自己那句不动。
    let messages = vec![
        text_of("把方案改成两步", "user"),
        text_of(messy, "assistant"),
    ];
    let shown = project_lead_engine_turns(messages, &[]);
    let text_at = |i: usize| match &shown[i].content[0] {
        ContentBlock::Text { text, .. } => text.as_str(),
        _ => "",
    };
    assert_eq!(text_at(1), tidy_action_fence(messy));
    assert_eq!(text_at(0), "把方案改成两步");
}

#[tokio::test]
async fn a_malformed_action_block_is_noted_instead_of_being_dropped() {
    let h = Harness::new();
    h.start_single(Tier::FullAuto).await;
    let lead = h.dispatcher_key(1).await;
    human_turn(&h, &lead, "好的。\n\n```jishu-action\n{\"type\": \"replan\"}\n```").await;
    assert!(h.has_event("它写的动作块认不出来，没有执行"));
    assert!(!h.has_event("分派者按你的意思调整方案"), "写坏的动作块不能被执行");
}
