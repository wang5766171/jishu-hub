//! 主会话的九个调度动作（v0.10.2 需求15 批次02，02 的 15.1）：解析、执行、回执、时间线。
//!
//! 动作的定义只有一份（`talk.rs` 的解析）：内置主会话经 `jishu_action` 工具交（当场做、
//! 当场回执），第三方主会话在回复里写同样 JSON 的动作块（回合结束逐个执行）。落库走人直接
//! 调整那一套（`step_edits.rs` 的守卫与函数），不另写一套校验。

use std::sync::Arc;

use super::support::*;
use crate::command_center::lead_actions::LeadSchedulingAction;
use crate::command_center::model::*;
use crate::command_center::talk::{LeadToolReceipt, TalkAction, LEAD_ACTION_ACCEPTED};

const LEAD_REAL: &str = "01a22e2e-lead-4c6d-9f10-bbbbbbbbbbbb";

/** 建任务、出双步方案（第 2 步依赖第 1 步）、把分派者会话解析成真实会话号。返回（任务，第 2 步）。 */
async fn task_with_two_steps(h: &Harness, tier: Tier) -> (Task, Step) {
    let task = h.create(tier).await;
    let pending = h.dispatcher_key(1).await;
    h.push(
        &pending,
        vec![TapEvent::SessionResolved {
            native_id: LEAD_REAL.to_string(),
        }],
    );
    h.tick_now().await;
    h.dispatcher_reply(
        1,
        &plan(&[
            ("s1", "干活", PROJECT_A, &[]),
            ("s2", "验收", PROJECT_A, &["s1"]),
        ]),
    )
    .await;
    h.tick().await;
    assert_eq!(
        h.step(&task.id, "干活").status,
        StepStatus::Running,
        "第 1 步开跑（第 2 步依赖它，先排队）"
    );
    let second = h.step(&task.id, "验收");
    assert_eq!(second.status, StepStatus::Queued, "依赖没满足：还在排队");
    (task, second)
}

/** 人在分派者会话里说话的那一轮（`jishu_action` 只在这种轮次里收动作）。 */
async fn open_lead_turn(h: &Harness) {
    h.svc
        .begin_lead_turn(LEAD_REAL)
        .await
        .expect("分派者会话：拿到发言权");
}

/** 经工具交一个调度动作并当场做掉，返回回执。 */
async fn hand(h: &Harness, action: serde_json::Value) -> Result<String, String> {
    match h
        .svc
        .record_lead_tool_action(LEAD_REAL, action)
        .expect("动作认得出来、这一轮是人在说话")
    {
        LeadToolReceipt::HandedScheduling { task_id, action } => {
            h.svc
                .clone()
                .land_handed_scheduling_tool(&task_id, action)
                .await
        }
        other => panic!("调度动作当场做，不记录：{other:?}"),
    }
}

#[test]
fn the_nine_actions_parse_from_the_tool_and_the_block() {
    use crate::command_center::talk::parse_lead_tool_action;
    let look = parse_lead_tool_action(&serde_json::json!({"type": "look"})).unwrap();
    assert_eq!(
        look,
        TalkAction::Scheduling(LeadSchedulingAction::Look { step: None })
    );
    let look_step =
        parse_lead_tool_action(&serde_json::json!({"type": "look", "step": 3})).unwrap();
    assert_eq!(
        look_step,
        TalkAction::Scheduling(LeadSchedulingAction::Look {
            step: Some("3".into())
        })
    );
    let cont = parse_lead_tool_action(&serde_json::json!({"type": "continue", "step": 2})).unwrap();
    assert_eq!(
        cont,
        TalkAction::Scheduling(LeadSchedulingAction::Continue {
            step: "2".into(),
            text: None
        })
    );
    let cont_text = parse_lead_tool_action(
        &serde_json::json!({"type": "continue", "step": "s1", "text": "接着做"}),
    )
    .unwrap();
    assert_eq!(
        cont_text,
        TalkAction::Scheduling(LeadSchedulingAction::Continue {
            step: "s1".into(),
            text: Some("接着做".into())
        })
    );
    for kind in ["hold", "release", "skip", "retry"] {
        let parsed = parse_lead_tool_action(&serde_json::json!({"type": kind, "step": 5})).unwrap();
        assert!(
            matches!(parsed, TalkAction::Scheduling(_)),
            "{kind} 认得出来"
        );
    }
    let mv = parse_lead_tool_action(
        &serde_json::json!({"type": "move", "step": 2, "direction": "to", "target_step": 1}),
    )
    .unwrap();
    assert_eq!(
        mv,
        TalkAction::Scheduling(LeadSchedulingAction::Move {
            step: "2".into(),
            direction: "to".into(),
            target_step: Some("1".into())
        })
    );
    let add = parse_lead_tool_action(
        &serde_json::json!({"type": "add_step", "title": "写文档", "instruction": "补 README", "project": PROJECT_A}),
    )
    .unwrap();
    assert!(matches!(
        add,
        TalkAction::Scheduling(LeadSchedulingAction::AddStep { .. })
    ));
    // add_step 带 session（v0.10.3 需求3 批次04：工具面补上沿用会话的入口，引擎本就收）：
    // 数字序号收成串，写法与需求10 的方案侧同族。
    let add_session = parse_lead_tool_action(
        &serde_json::json!({"type": "add_step", "title": "接着改", "instruction": "二次修复", "session": 3}),
    )
    .unwrap();
    assert_eq!(
        add_session,
        TalkAction::Scheduling(LeadSchedulingAction::AddStep {
            title: "接着改".into(),
            instruction: "二次修复".into(),
            project: None,
            agent: None,
            provider: None,
            model: None,
            after_step: None,
            session: Some("3".into()),
        })
    );
    let edit = parse_lead_tool_action(
        &serde_json::json!({"type": "edit_step", "step": 2, "instruction": "改成只做登录页"}),
    )
    .unwrap();
    assert!(matches!(
        edit,
        TalkAction::Scheduling(LeadSchedulingAction::EditStep { .. })
    ));
    // 数字和字符串的步骤号都认；缺字段的认不出。
    assert!(parse_lead_tool_action(&serde_json::json!({"type": "continue"})).is_err());
    assert!(parse_lead_tool_action(&serde_json::json!({"type": "move", "step": 1})).is_err());
    assert!(
        parse_lead_tool_action(&serde_json::json!({"type": "add_step", "title": "x"})).is_err()
    );
    // edit_step 的 agent 写 null = 改回默认执行者（和「没给」分得开）。
    let edit_null =
        parse_lead_tool_action(&serde_json::json!({"type": "edit_step", "step": 1, "agent": null}))
            .unwrap();
    assert_eq!(
        edit_null,
        TalkAction::Scheduling(LeadSchedulingAction::EditStep {
            step: "1".into(),
            title: None,
            instruction: None,
            project: None,
            agent: Some(None),
            provider: None,
            model: None,
            depends_on: None,
        })
    );
    // tag 动作（v0.10.3 需求1 落的、需求3 批次04 补进工具面）：agent + tag，都认。
    let tag = parse_lead_tool_action(
        &serde_json::json!({"type": "tag", "agent": "claude", "tag": "前端"}),
    )
    .unwrap();
    assert_eq!(
        tag,
        TalkAction::TagAgent {
            agent: "claude".into(),
            tag: "前端".into()
        }
    );
}

#[test]
fn the_block_path_reads_the_new_actions_too() {
    let read = crate::command_center::talk::read_lead_actions(
        "先放一放第 6 步。\n```jishu-action\n{\"type\": \"hold\", \"step\": 6}\n```",
    );
    assert_eq!(read.actions.len(), 1);
    assert!(matches!(read.actions[0], TalkAction::Scheduling(_)));
}

#[tokio::test]
async fn a_continue_action_advances_a_stopped_step_with_a_lead_action_event() {
    let h = Harness::new();
    let (task, _second) = task_with_two_steps(&h, Tier::FullAuto).await;
    // 第 1 步跑着，执行者做到一半那一轮失败了（有产出 → 直接失败，不走自动重试）。
    let first = h.step(&task.id, "干活");
    let key = h.step_key(&first).await;
    h.push(
        &key,
        vec![
            text_event("做到一半"),
            TapEvent::Error {
                message: "连接断了".to_string(),
                recoverable: false,
            },
            TapEvent::TurnComplete {
                end: TurnEnd::Error,
            },
        ],
    );
    h.tick_now().await;
    until(|| h.step(&task.id, "干活").status == StepStatus::Failed).await;
    h.settle().await;
    open_lead_turn(&h).await;
    let receipt = hand(
        &h,
        serde_json::json!({"type": "continue", "step": 1, "text": "换个端口再试"}),
    )
    .await
    .expect("做成了");
    assert!(receipt.starts_with(LEAD_ACTION_ACCEPTED), "{receipt}");
    assert!(receipt.contains("接着做"), "{receipt}");
    let again = h.step(&task.id, "干活");
    assert_eq!(again.status, StepStatus::Running, "回到执行中");
    assert!(
        h.has_event("主会话让步骤 1「干活」接着做：换个端口再试"),
        "{}",
        h.texts().join(" | ")
    );
    assert_eq!(
        h.store
            .count_step_events(&task.id, &again.id, "lead_action")
            .unwrap(),
        1
    );
}

#[tokio::test]
async fn hold_and_release_by_the_lead_pause_and_resume_a_queued_step() {
    let h = Harness::new();
    let (task, second) = task_with_two_steps(&h, Tier::FullAuto).await;
    open_lead_turn(&h).await;
    let receipt = hand(&h, serde_json::json!({"type": "hold", "step": 2}))
        .await
        .expect("做成了");
    assert!(receipt.contains("已暂缓"), "{receipt}");
    assert_eq!(h.step(&task.id, "验收").status, StepStatus::Paused);
    assert!(h.has_event("主会话把步骤 2「验收」先放一放"));
    // 停下的说明里「谁暂缓的」是主会话，不是人。
    let stop = h.store.open_stop_of(&second.id).unwrap().expect("有说明");
    assert_eq!(stop.by, StopBy::Lead);
    // 再暂缓一次（换个写法指同一步，不吃「同一动作交两遍只做一次」的判定）：状态不对，说原因。
    let refusal = hand(&h, serde_json::json!({"type": "hold", "step": "s2"}))
        .await
        .expect_err("已经暂缓了");
    assert!(refusal.contains("已经暂缓"), "{refusal}");
    let receipt = hand(&h, serde_json::json!({"type": "release", "step": 2}))
        .await
        .expect("做成了");
    assert!(receipt.contains("排队中"), "{receipt}");
    assert_eq!(h.step(&task.id, "验收").status, StepStatus::Queued);
    assert!(h.has_event("主会话把步骤 2「验收」放出来接着排队"));
}

#[tokio::test]
async fn skip_by_the_lead_records_a_revision_and_lifts_the_dependents() {
    let h = Harness::new();
    let (task, _second) = task_with_two_steps(&h, Tier::FullAuto).await;
    // 停下第 1 步（人打断），主会话在会话里让跳过它。
    let first = h.step(&task.id, "干活");
    h.step_key(&first).await;
    h.svc.interrupt_step(&first.id).await.unwrap();
    h.settle().await;
    open_lead_turn(&h).await;
    let receipt = hand(&h, serde_json::json!({"type": "skip", "step": 1}))
        .await
        .expect("做成了");
    assert!(receipt.contains("已跳过"), "{receipt}");
    let skipped = h.step(&task.id, "干活");
    assert_eq!(skipped.status, StepStatus::Skipped);
    let second = h.step(&task.id, "验收");
    assert_eq!(
        second.depends_on,
        vec![skipped.id],
        "下游的依赖照旧挂着：被跳过挡住的下游走引擎既有的「下游被挡」流程（和人的跳过同一个后端）"
    );
    // 动了方案：记一版修订，actor 记 lead。
    let revisions = h.store.list_plan_revisions(&task.id).unwrap();
    let last = revisions.last().unwrap();
    assert_eq!(last.actor, "lead");
    assert_eq!(last.source, "skip");
    assert!(last.summary.contains("跳过 1 步"), "{}", last.summary);
    assert!(h.has_event("主会话跳过了步骤 1"));
}

#[tokio::test]
async fn retry_by_the_lead_requeues_a_failed_step() {
    let h = Harness::new();
    let (task, _second) = task_with_two_steps(&h, Tier::FullAuto).await;
    let first = h.step(&task.id, "干活");
    let key = h.step_key(&first).await;
    h.push(
        &key,
        vec![
            text_event("做到一半"),
            TapEvent::Error {
                message: "连接断了".to_string(),
                recoverable: false,
            },
            TapEvent::TurnComplete {
                end: TurnEnd::Error,
            },
        ],
    );
    h.tick_now().await;
    until(|| h.step(&task.id, "干活").status == StepStatus::Failed).await;
    h.settle().await;
    open_lead_turn(&h).await;
    let receipt = hand(&h, serde_json::json!({"type": "retry", "step": 1}))
        .await
        .expect("做成了");
    assert!(receipt.contains("重跑"), "{receipt}");
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Running);
    assert!(h.has_event("主会话让步骤 1「干活」重跑"));
}

#[tokio::test]
async fn move_add_step_and_edit_step_by_the_lead_share_the_store_and_record_lead_revisions() {
    let h = Harness::new();
    let (task, _second) = task_with_two_steps(&h, Tier::FullAuto).await;
    open_lead_turn(&h).await;
    // 加一步（接在最后）。
    let receipt = hand(
        &h,
        serde_json::json!({"type": "add_step", "title": "写文档", "instruction": "补 README"}),
    )
    .await
    .expect("做成了");
    assert!(receipt.contains("写文档"), "{receipt}");
    let added = h.step(&task.id, "写文档");
    assert_eq!(added.position, 3, "不给 after_step 接在最后");
    assert_eq!(added.status, StepStatus::Queued);
    // 没写项目：跟现有步骤里最后一个的项目（alpha）。
    assert_eq!(added.project_path, PROJECT_A);
    assert!(h.has_event("主会话加了步骤 3「写文档」"));
    // 挪一步（上移一格）。
    hand(
        &h,
        serde_json::json!({"type": "move", "step": 2, "direction": "up"}),
    )
    .await
    .expect("做成了");
    assert_eq!(h.step(&task.id, "验收").position, 1);
    assert_eq!(h.step(&task.id, "干活").position, 2);
    // 改一步（只改指令，别的字段不动）。
    hand(
        &h,
        serde_json::json!({"type": "edit_step", "step": "s2", "instruction": "跑一遍冒烟"}),
    )
    .await
    .expect("做成了");
    let edited = h.step(&task.id, "验收");
    assert_eq!(edited.instruction, "跑一遍冒烟");
    // 三次都记了修订，actor 都是 lead；编号连续。
    let revisions = h.store.list_plan_revisions(&task.id).unwrap();
    assert_eq!(revisions.len(), 4, "初版 + 加 + 挪 + 改：{revisions:?}");
    for revision in &revisions[1..] {
        assert_eq!(revision.actor, "lead");
    }
    assert!(
        revisions[1].summary.contains("追加 1 步"),
        "{:?}",
        revisions[1]
    );
    assert!(
        revisions[2].summary.contains("挪到第"),
        "{:?}",
        revisions[2]
    );
    let positions: Vec<u32> = h.steps(&task.id).iter().map(|s| s.position).collect();
    assert_eq!(positions, vec![1, 2, 3], "编号连续 1..N");
}

/// add_step 带 session（批次04 主修的入口）：沿用做完那步的会话；引用不合法当场退回、原因点名
/// （沿用校验不重复造——就是人直接调整那套 `resolve_session_source` + 五条件校验）。
#[tokio::test]
async fn an_add_step_action_with_session_reuses_the_ran_step_and_says_why_when_refused() {
    let h = Harness::new();
    let (task, _second) = task_with_two_steps(&h, Tier::FullAuto).await;
    // 第 1 步做完、带真实会话号（现场摆好，不走真执行）。
    let mut done = h.step(&task.id, "干活");
    done.status = StepStatus::Completed;
    done.session_id = Some("native-done-1".into());
    done.finished_at = Some(1_000);
    h.write_step(&done);
    open_lead_turn(&h).await;

    // 数字序号的沿用写法：新步骤开在原会话里，来源记被沿用那步的 id。
    let receipt = hand(
        &h,
        serde_json::json!({"type": "add_step", "title": "二次修复", "instruction": "接着改", "session": 1}),
    )
    .await
    .expect("做成了");
    assert!(receipt.contains("二次修复"), "{receipt}");
    let added = h.step(&task.id, "二次修复");
    assert_eq!(
        added.session_id.as_deref(),
        Some("native-done-1"),
        "会话号抄被沿用那步的"
    );
    assert_eq!(
        added.session_from.as_deref().map(|id| id.ends_with("-s1")),
        Some(true),
        "来源记被沿用那步的 id（带任务前缀）"
    );
    assert!(h.has_event("主会话加了步骤"), "时间线记 lead 动作");

    // 引用不存在的序号：当场退回，原因把现有步骤列出来。
    let reason = hand(
        &h,
        serde_json::json!({"type": "add_step", "title": "再一步", "instruction": "x", "session": 9}),
    )
    .await
    .unwrap_err();
    assert!(reason.contains("第 9 步"), "{reason}");

    // 被沿用对象没开跑过（第 2 步还在排队、没有会话）：退回说差在哪。
    let reason = hand(
        &h,
        serde_json::json!({"type": "add_step", "title": "又一", "instruction": "x", "session": 2}),
    )
    .await
    .unwrap_err();
    assert!(reason.contains("还没有会话"), "{reason}");
}

#[tokio::test]
async fn a_step_the_user_stopped_can_be_continued_by_the_lead_in_the_talk_round() {
    // E43 的另一半：处置轮里 continue 被拒（auto_handle 的用例已钉）；用户在主会话里让它继续时可以。
    let h = Harness::new();
    let (task, _second) = task_with_two_steps(&h, Tier::SmartReview).await;
    let first = h.step(&task.id, "干活");
    h.step_key(&first).await;
    h.svc.interrupt_step(&first.id).await.unwrap();
    h.settle().await;
    open_lead_turn(&h).await;
    let receipt = hand(&h, serde_json::json!({"type": "continue", "step": 1}))
        .await
        .expect("用户在会话里让它继续：做成了");
    // 不带话的 continue 不改口：照旧是调度动作那句（带话的才改用 instruct 的回执，见 talk 的用例）。
    assert!(
        receipt.contains("做成了：已让步骤 1「干活」接着做"),
        "不带话照旧那句：{receipt}"
    );
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Running);
    // 执行者收到的第一行写明是主会话补的话（B2-R3），不是用户。
    assert!(
        h.executor_sends()
            .iter()
            .any(|r| r.message.contains("主会话对「干活」这一步补充了下面的话")),
        "第一行照实写是主会话补的话"
    );
}

#[tokio::test]
async fn the_three_tiers_all_execute_scheduling_actions_in_the_talk_round() {
    // E38：用户在主会话里让它做的，三个审批档都立刻生效。
    for tier in [Tier::FullAuto, Tier::SmartReview, Tier::ManualReview] {
        let h = Harness::new();
        let (task, _second) = task_with_two_steps(&h, tier).await;
        open_lead_turn(&h).await;
        hand(&h, serde_json::json!({"type": "hold", "step": 2}))
            .await
            .unwrap_or_else(|e| panic!("{tier:?} 的 talk 轮也立刻生效：{e}"));
        assert_eq!(
            h.step(&task.id, "验收").status,
            StepStatus::Paused,
            "{tier:?}"
        );
    }
}

#[tokio::test]
async fn a_scheduling_action_on_a_wrong_state_or_missing_step_says_why() {
    let h = Harness::new();
    let (task, _second) = task_with_two_steps(&h, Tier::FullAuto).await;
    open_lead_turn(&h).await;
    // 排队中的步骤不能「接着做」：还没开始。
    let refusal = hand(&h, serde_json::json!({"type": "continue", "step": 2}))
        .await
        .expect_err("还没开始执行");
    assert!(
        refusal.contains("没有做成") && refusal.contains("还没开始"),
        "{refusal}"
    );
    assert!(
        h.has_event("这个步骤还没开始执行，不需要推进"),
        "没做成也说进时间线：{}",
        h.texts().join(" | ")
    );
    // 执行中的步骤不能暂缓。
    let refusal = hand(&h, serde_json::json!({"type": "hold", "step": 1}))
        .await
        .expect_err("在做了");
    assert!(refusal.contains("要暂缓先打断"), "{refusal}");
    // 没有这一步。
    let refusal = hand(&h, serde_json::json!({"type": "skip", "step": 9}))
        .await
        .expect_err("没这一步");
    assert!(refusal.contains("没有第 9 步"), "{refusal}");
    assert!(refusal.contains("第 1 步「干活」"), "{refusal}");
    let _ = task;
}

#[tokio::test]
async fn plan_changing_actions_are_refused_while_the_task_is_dispatching() {
    let h = Harness::new();
    let (task, _second) = task_with_two_steps(&h, Tier::FullAuto).await;
    open_lead_turn(&h).await;
    // 这一轮里交了 replan：任务转「分派中」，那一轮考卷还开着。
    h.push(
        LEAD_REAL,
        vec![
            text_event("我把它并成一步。"),
            text_event(
                "```jishu-action\n{\"type\": \"replan\", \"instruction\": \"改成一步\"}\n```",
            ),
            complete_event(),
        ],
    );
    h.tick_now().await;
    until(|| h.task(&task.id).status == TaskStatus::Dispatching).await;
    // 这时主会话再要动方案（同一条服务层入口）：被「分派中」的守卫拦下，原因说人话。
    let refusal = h
        .svc
        .append_step_as(
            &task.id,
            &crate::command_center::NewStepContent {
                title: "加".into(),
                instruction: "做".into(),
                project: PROJECT_A.into(),
                agent_id: None,
                provider: None,
                model: None,
                session_from: None,
            },
            None,
            "lead",
        )
        .await
        .expect_err("分派中");
    assert!(refusal.contains("等它出完再调整"), "{refusal}");
    // look 只读，不受「分派中」限制。
    let look = h.svc.look_step(&task.id, None).await.expect("看一眼不受限");
    assert!(look.contains("【任务概览】"), "{look}");
    // 收尾：把那一轮考卷答了，任务离开「分派中」（不然后台任务挂着，settle 等不完）。
    h.dispatcher_reply(2, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    h.settle().await;
}

#[tokio::test]
async fn look_reports_the_step_and_the_task() {
    let h = Harness::new();
    let (_task, _second) = task_with_two_steps(&h, Tier::FullAuto).await;
    open_lead_turn(&h).await;
    let whole = hand(&h, serde_json::json!({"type": "look"}))
        .await
        .expect("看整个任务");
    assert!(whole.contains("【任务概览】"), "{whole}");
    assert!(whole.contains("1. 「干活」— 执行中"), "{whole}");
    assert!(whole.contains("2. 「验收」— 排队中"), "{whole}");
    assert!(whole.contains("【最近的动态】"), "{whole}");
    assert!(
        whole.contains("「干活」开始执行"),
        "时间线里有开始执行那一条：{whole}"
    );
    let one = hand(&h, serde_json::json!({"type": "look", "step": 1}))
        .await
        .expect("看一步");
    assert!(one.contains("【这一步】第 1 步「干活」— 执行中"), "{one}");
    assert!(one.contains("被重派过"), "{one}");
    assert!(one.contains("【这一步最近的动态】"), "{one}");
    // 没有这一步：说原因，不报错。
    let refusal = hand(&h, serde_json::json!({"type": "look", "step": 7}))
        .await
        .expect_err("没这一步");
    assert!(refusal.contains("没有第 7 步"), "{refusal}");
}

#[tokio::test]
async fn the_same_scheduling_action_twice_in_one_turn_runs_once() {
    let h = Harness::new();
    let (task, _second) = task_with_two_steps(&h, Tier::FullAuto).await;
    open_lead_turn(&h).await;
    let first = hand(&h, serde_json::json!({"type": "hold", "step": 2}))
        .await
        .expect("第一次做成了");
    assert!(first.starts_with(LEAD_ACTION_ACCEPTED), "{first}");
    // 第二遍同一个动作：回「做了」（不再跑第二趟，也不再写一条时间线）。
    let again = match h
        .svc
        .record_lead_tool_action(LEAD_REAL, serde_json::json!({"type": "hold", "step": 2}))
        .expect("认得")
    {
        LeadToolReceipt::Done(receipt) => receipt,
        other => panic!("第二遍不再做：{other:?}"),
    };
    assert!(again.starts_with(LEAD_ACTION_ACCEPTED), "{again}");
    assert!(again.contains("已把这一步暂缓"), "{again}");
    let second = h.step(&task.id, "验收");
    assert_eq!(
        h.store
            .count_step_events(&task.id, &second.id, "lead_action")
            .unwrap(),
        1
    );
}

#[tokio::test]
async fn the_block_path_executes_scheduling_actions_at_turn_end() {
    let h = Harness::new();
    let (task, _second) = task_with_two_steps(&h, Tier::FullAuto).await;
    open_lead_turn(&h).await;
    // 第三方主会话（不带工具）在回复最后写动作块。
    h.push(
        LEAD_REAL,
        vec![
            text_event("好，先放一放验收那一步。"),
            text_event("```jishu-action\n{\"type\": \"hold\", \"step\": 2}\n```"),
            complete_event(),
        ],
    );
    h.tick_now().await;
    h.settle().await;
    assert_eq!(h.step(&task.id, "验收").status, StepStatus::Paused);
    assert!(h.has_event("主会话把步骤 2「验收」先放一放"));
    // 文字路径里 look 做不到一问一答：明说，不当成失败。
    open_lead_turn(&h).await;
    h.push(
        LEAD_REAL,
        vec![
            text_event("```jishu-action\n{\"type\": \"look\", \"step\": 1}\n```"),
            complete_event(),
        ],
    );
    h.tick_now().await;
    h.settle().await;
    assert!(
        h.has_event("「看一步」只在带 jishu_action 工具的会话里能用"),
        "{}",
        h.texts().join(" | ")
    );
}

#[tokio::test]
async fn look_shows_the_executors_recent_words_tool_calls_and_hanging_requests() {
    let h = Harness::new();
    let (task, _second) = task_with_two_steps(&h, Tier::FullAuto).await;
    let first = h.step(&task.id, "干活");
    // 执行者的会话解析成真实会话号（步骤行上才记着会话号）。
    let key = h.step_key(&first).await;
    h.push(
        &key,
        vec![TapEvent::SessionResolved {
            native_id: "sess-exec-1".to_string(),
        }],
    );
    h.tick_now().await;
    let first = h.step(&task.id, "干活");
    assert_eq!(first.session_id.as_deref(), Some("sess-exec-1"));
    // 挂着一个提问（直接落一行未解决的请求，不走路由——路由会去问分派者）。
    h.store
        .insert_request(&RequestRecord {
            id: "rq-1".into(),
            task_id: task.id.clone(),
            step_id: Some(first.id.clone()),
            session_key: "pending-x".into(),
            kind: REQUEST_KIND_INTERACTION.to_string(),
            request_key: "rk-look".into(),
            payload: serde_json::json!({"prompt": "用哪个数据库？"}),
            state: "held".into(),
            tier: Tier::SmartReview,
            dispatcher_summary: None,
            dispatcher_suggestion: None,
            final_answer: None,
            created_at: now(),
            resolved_at: None,
            risk: RISK_NORMAL.to_string(),
            escalated_reason: None,
            dispatcher_reason: None,
        })
        .unwrap();
    // 执行者的会话（假的读取器：两段话 + 两个工具调用）。
    let messages = vec![
        crate::session::Message {
            role: "assistant".into(),
            content: vec![crate::session::ContentBlock::Text {
                text: "我开始改登录页。".into(),
                tool_ids: Vec::new(),
            }],
            timestamp: None,
            unsent: None,
            provider: None,
            model: None,
            origin: None,
        },
        crate::session::Message {
            role: "assistant".into(),
            content: vec![
                crate::session::ContentBlock::ToolUse {
                    id: "t1".into(),
                    name: "bash".into(),
                    input: serde_json::json!({"command": "npm test"}),
                    view: None,
                },
                crate::session::ContentBlock::Text {
                    text: "测试跑过了，接着收尾。".into(),
                    tool_ids: Vec::new(),
                },
            ],
            timestamp: None,
            unsent: None,
            provider: None,
            model: None,
            origin: None,
        },
    ];
    h.svc
        .set_session_reader(Arc::new(move |_agent, _encoded, _session| {
            Ok(messages.clone())
        }));
    open_lead_turn(&h).await;
    let one = hand(&h, serde_json::json!({"type": "look", "step": 1}))
        .await
        .expect("看一步");
    assert!(one.contains("【执行者最近说的】"), "{one}");
    assert!(one.contains("我开始改登录页。"), "{one}");
    assert!(one.contains("测试跑过了，接着收尾。"), "{one}");
    assert!(one.contains("【最近的工具调用】"), "{one}");
    assert!(one.contains("bash"), "{one}");
    assert!(one.contains("npm test"), "{one}");
    assert!(one.contains("【挂着的提问或审批】"), "{one}");
    assert!(one.contains("用哪个数据库？"), "{one}");
}

/// 看一步按轮次分开（B2-R1 / B2-R2）：「执行者最近说的」只留这一轮（最近一次开跑 / 被推进
/// 之后）的话，每句带时刻；昨天收尾的报告只作「上一轮的结果」一行（带日期和时刻），不和这一
/// 轮混在一起；开始时间、被重派次数都从这一轮算；旧事件文字里重排前的编号不再冒出来。
#[tokio::test]
async fn look_separates_the_current_round_from_the_previous_day() {
    let h = Harness::new();
    let (task, _second) = task_with_two_steps(&h, Tier::FullAuto).await;
    let first = h.step(&task.id, "干活");
    let key = h.step_key(&first).await;
    h.push(
        &key,
        vec![TapEvent::SessionResolved {
            native_id: "sess-rounds".into(),
        }],
    );
    h.tick_now().await;
    let first = h.step(&task.id, "干活");
    // 昨天的收尾报告（会话里最后一句助理话）。
    let closing_at = BASE_MS + 12 * 3600 * 1000;
    let closing = "第 40 步收尾完成\nSTEP_RESULT: done";
    h.push(&key, vec![text_event(closing), complete_event()]);
    h.tick_now().await;
    h.await_dispatcher(2).await;
    h.dispatcher_reply(2, r#"{"verdict": "done", "note": "做完了"}"#)
        .await;
    until(|| h.step(&task.id, "干活").status == StepStatus::Completed).await;
    h.settle().await;
    // 昨天的时间线里还带着重排前的编号（当时排在第 40 位，重排后是第 1 步）。
    h.store
        .add_event(&NewEvent::new(
            &task.id,
            Some(&first.id),
            "step_completed",
            "步骤 40「干活」已完成：第 40 步收尾完成".into(),
            None,
            closing_at,
        ))
        .expect("补一条旧编号的时间线");
    // 今天：接着做收尾核查（人推进 → 新一轮）。
    let day2 = BASE_MS + 24 * 3600 * 1000;
    h.clock.advance_secs(24 * 3600);
    h.svc
        .advance_step(
            &first.id,
            "补一遍收尾核查",
            crate::command_center::prompts::FollowUpSource::User,
        )
        .await
        .expect("推进");
    until(|| h.step(&task.id, "干活").status == StepStatus::Running).await;
    // 执行者的会话：昨天一句收尾报告，今天两句。
    let today_words = vec![
        crate::session::Message {
            role: "assistant".into(),
            content: vec![crate::session::ContentBlock::Text {
                text: "先看一遍日志".into(),
                tool_ids: Vec::new(),
            }],
            timestamp: Some(day2 + 5 * 60 * 1000),
            unsent: None,
            provider: None,
            model: None,
            origin: None,
        },
        crate::session::Message {
            role: "assistant".into(),
            content: vec![crate::session::ContentBlock::Text {
                text: "按分派者的话补了一遍核查".into(),
                tool_ids: Vec::new(),
            }],
            timestamp: Some(day2 + 14 * 60 * 1000),
            unsent: None,
            provider: None,
            model: None,
            origin: None,
        },
    ];
    let yesterday = vec![crate::session::Message {
        role: "assistant".into(),
        content: vec![crate::session::ContentBlock::Text {
            text: closing.into(),
            tool_ids: Vec::new(),
        }],
        timestamp: Some(closing_at),
        unsent: None,
        provider: None,
        model: None,
        origin: None,
    }];
    let mut messages = yesterday.clone();
    messages.extend(today_words.iter().cloned());
    h.svc
        .set_session_reader(Arc::new(move |_agent, _encoded, _session| {
            Ok(messages.clone())
        }));
    // 时刻和日期按本机时区写（和引擎同一副表盘）。
    let hm = |ms: i64| {
        chrono::DateTime::from_timestamp_millis(ms)
            .expect("时刻")
            .with_timezone(&chrono::Local)
            .format("%H:%M")
            .to_string()
    };
    let day_hm = |ms: i64| {
        chrono::DateTime::from_timestamp_millis(ms)
            .expect("时刻")
            .with_timezone(&chrono::Local)
            .format("%m-%d %H:%M")
            .to_string()
    };
    open_lead_turn(&h).await;
    let one = hand(&h, serde_json::json!({"type": "look", "step": 1}))
        .await
        .expect("看一步");
    // 昨天的收尾只在「上一轮的结果」一行里，带日期和时刻。
    assert!(
        one.contains(&format!("【上一轮的结果】（{}）", day_hm(closing_at))),
        "{one}"
    );
    assert!(one.contains("STEP_RESULT: done"), "{one}");
    // 这一轮的话每句带时刻，昨天的收尾不混在里面。
    assert!(
        one.contains(&format!("- {} 先看一遍日志", hm(day2 + 5 * 60 * 1000))),
        "{one}"
    );
    assert!(
        one.contains(&format!(
            "- {} 按分派者的话补了一遍核查",
            hm(day2 + 14 * 60 * 1000)
        )),
        "{one}"
    );
    assert!(
        !one.contains(&format!("- {} 第 40 步收尾完成", hm(closing_at))),
        "{one}"
    );
    // 开始时间、被重派次数从这一轮算。
    assert!(one.contains("这一轮开始于"), "{one}");
    assert!(!one.contains("开始于24 小时 前"), "{one}");
    assert!(one.contains("这一轮被重派过 0 次"), "{one}");
    // 旧事件文字里的旧编号不再冒出来。
    assert!(!one.contains("步骤 40"), "{one}");
    // 这一轮还没说过话就照实说（同一个主会话轮里 look 只做一次，第二次直调）。
    h.svc
        .set_session_reader(Arc::new(move |_agent, _encoded, _session| {
            Ok(yesterday.clone())
        }));
    let two = h
        .svc
        .look_step(&task.id, Some("1"))
        .await
        .expect("再看一步");
    assert!(two.contains("（这一轮还没说过话）"), "{two}");
}

#[tokio::test]
async fn look_explains_when_the_session_cannot_be_read() {
    let h = Harness::new();
    let (task, _second) = task_with_two_steps(&h, Tier::FullAuto).await;
    let first = h.step(&task.id, "干活");
    let key = h.step_key(&first).await;
    h.push(
        &key,
        vec![TapEvent::SessionResolved {
            native_id: "sess-exec-2".to_string(),
        }],
    );
    h.tick_now().await;
    h.svc
        .set_session_reader(Arc::new(|_agent, _encoded, _session| {
            Err("会话文件不在了".to_string())
        }));
    open_lead_turn(&h).await;
    let one = hand(&h, serde_json::json!({"type": "look", "step": 1}))
        .await
        .expect("读不到会话不报错，回执说明原因");
    assert!(one.contains("会话文件不在了"), "{one}");
    // 没有读取器（老版本接入层 / 测试没装）：也说一句，不报错。
    let h2 = Harness::new();
    let (_task2, _s2) = task_with_two_steps(&h2, Tier::FullAuto).await;
    open_lead_turn(&h2).await;
    let one = hand(&h2, serde_json::json!({"type": "look", "step": 1}))
        .await
        .expect("照样给得出别的部分");
    assert!(one.contains("【这一步】"), "{one}");
}
