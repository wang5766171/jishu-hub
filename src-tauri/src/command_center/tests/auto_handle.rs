//! 场景：分派者「处置」（v0.10.0 公司实测反馈轮第 9 条后半、第 14 条）——步骤受阻 / 失败 /
//! 被标疑似卡住 / 下游被挡时，引擎请分派者看一眼；它补一句话、调整方案、继续等、打断并继续，或者交给人。

use super::support::*;
use crate::command_center::launcher::ASK_WAIT_SLICES;
use crate::command_center::model::*;
use crate::command_center::prompts::FollowUpSource;

pub(super) const BLOCKED_VERDICT: &str = r#"{"verdict": "blocked", "note": "执行者要一个口令", "rework_instruction": "", "question": "用哪个口令"}"#;
pub(super) const INSTRUCT: &str = r#"{"action": "instruct", "instruction": "直接新建一个示例配置文件，不需要真实口令", "reason": "测试环境不需要真实凭据"}"#;
const WAIT: &str = r#"{"action": "wait", "reason": "它在跑一条很长的命令"}"#;
const INTERRUPT: &str = r#"{"action": "interrupt", "instruction": "跳过那步检查，直接改配置", "reason": "命令在等输入，不会自己返回"}"#;
const DONE: &str = r#"{"verdict": "done", "note": "做得不错"}"#;

/// 执行者以受阻结束 → 分派者复核判 blocked。返回复核是分派者的第几次调用。
/// （`tests/lead_ask_gate.rs` 也用它搭「处置轮」的场景。）
pub(super) async fn block_step(h: &Harness, key: &str) -> usize {
    let n = h.dispatcher_calls() + 1;
    h.push(
        key,
        vec![
            text_event("卡住了\nSTEP_RESULT: blocked — 需要口令"),
            complete_event(),
        ],
    );
    h.tick_now().await;
    h.await_dispatcher(n).await;
    n
}

fn step_of(h: &Harness, task: &Task) -> Step {
    h.step(&task.id, "干活")
}

#[tokio::test]
async fn a_blocked_step_is_handed_to_the_dispatcher_who_can_push_it_on() {
    let h = Harness::new();
    h.launcher.script_handle(vec![Some(INSTRUCT.to_string())]);
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    let review = block_step(&h, &key).await;
    h.dispatcher_reply(review, BLOCKED_VERDICT).await;

    until(|| step_of(&h, &task).status == StepStatus::Running).await;
    // 多了一轮「处置」：带着步骤号、目标、步骤、受阻的问题。
    let handles = h.handle_sends();
    assert_eq!(handles.len(), 1, "受阻后请分派者处置了一次");
    assert_eq!(handles[0].agent_id, DISPATCHER);
    let prompt = &handles[0].message;
    assert!(prompt.contains("【任务目标】"));
    assert!(prompt.contains("【本步骤指令】"));
    assert!(prompt.contains("用哪个口令"), "提示词里有受阻的问题");
    assert!(
        prompt.contains("STEP_RESULT: blocked"),
        "提示词里有执行者最后的回复"
    );
    assert!(
        prompt.contains("\"action\": \"continue\"") && !prompt.contains("\"action\": \"wait\""),
        "停着的步骤菜单列「接着做」，不列「继续等」"
    );
    // 分派者补的那句话发给了执行者；步骤回到运行中、注意标记清掉；任务不再「需要你处理」。
    until(|| {
        h.executor_sends().iter().any(|r| {
            r.message
                .contains("直接新建一个示例配置文件，不需要真实口令")
        })
    })
    .await;
    let step = step_of(&h, &task);
    assert_eq!(step.status, StepStatus::Running);
    assert_eq!(step.attention, Attention::None);
    until(|| {
        h.has_event("受阻后分派者让这一步接着做（第 1/10 次自动处置）：测试环境不需要真实凭据")
    })
    .await;
    assert_eq!(h.task(&task.id).status, TaskStatus::Active);
    // 分派者对话里记了这一轮。
    let turns = h.svc.dispatcher_transcript(&task.id).unwrap();
    assert_eq!(
        turns
            .iter()
            .filter(|t| t.kind == DispatcherTurn::HANDLE && t.step_id.is_some())
            .count(),
        1
    );
    h.settle().await;
}

#[tokio::test]
async fn the_dispatcher_may_adjust_the_plan_instead() {
    let h = Harness::new();
    h.launcher.script_handle(vec![Some(
        r#"{"action": "replan", "instruction": "去掉对口令的依赖，直接用示例配置", "reason": "测试环境没有真实口令"}"#.to_string(),
    )]);
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    let review = block_step(&h, &key).await;
    h.dispatcher_reply(review, BLOCKED_VERDICT).await;

    // 调整方案走的是「重新分派」：分派者下一次（非处置）调用带着它的要求。
    let replan_call = review + 1;
    h.await_dispatcher(replan_call).await;
    let sent = h.dispatcher_send(replan_call);
    assert!(
        sent.message.contains("去掉对口令的依赖，直接用示例配置"),
        "重新分派的提示词带着分派者的要求"
    );
    until(|| {
        h.has_event(
            "受阻后分派者决定调整方案（第 1/10 次自动处置）：去掉对口令的依赖，直接用示例配置",
        )
    })
    .await;
    // 新方案照旧校验：回一份合法方案，任务继续走。
    h.dispatcher_reply(
        replan_call,
        &plan(&[
            ("s2", "重做", PROJECT_A, &[]),
            ("s3", "验收", PROJECT_A, &["s2"]),
        ]),
    )
    .await;
    // 方案落了地要等巡检才开跑（生产里每 2 秒一次）。
    h.tick().await;
    until(|| h.step(&task.id, "重做").status == StepStatus::Running).await;
    h.settle().await;
}

#[tokio::test]
async fn when_the_dispatcher_says_it_needs_the_user_the_step_stays_for_the_user() {
    let h = Harness::new();
    // 没排回话：假的分派者默认回「交给人」。
    let (task, step, key) = h.start_single(Tier::FullAuto).await;
    let review = block_step(&h, &key).await;
    h.dispatcher_reply(review, BLOCKED_VERDICT).await;
    until(|| h.handle_sends().len() == 1).await;
    h.settle().await;

    let after = h.step(&task.id, "干活");
    assert_eq!(after.status, StepStatus::Blocked, "步骤不动");
    assert_eq!(after.attention, Attention::Blocked);
    assert_eq!(
        h.task(&task.id).status,
        TaskStatus::Attention,
        "任务仍需要你处理"
    );
    until(|| h.has_event("受阻后分派者看过，认为需要你来决定")).await;
    assert_eq!(h.executor_sends().len(), 1, "没给执行者发任何新消息");
    assert_eq!(step.id, after.id);
}

#[tokio::test]
async fn under_manual_review_the_dispatcher_only_leaves_a_suggestion() {
    let h = Harness::new();
    h.launcher.script_handle(vec![Some(INSTRUCT.to_string())]);
    let (task, _, key) = h.start_single(Tier::ManualReview).await;
    let review = block_step(&h, &key).await;
    h.dispatcher_reply(review, BLOCKED_VERDICT).await;
    until(|| h.handle_sends().len() == 1).await;
    h.settle().await;

    assert_eq!(
        step_of(&h, &task).status,
        StepStatus::Blocked,
        "人工审核：步骤不动"
    );
    assert_eq!(h.executor_sends().len(), 1, "没有替人给执行者发消息");
    until(|| {
        h.has_event(
            "受阻后分派者的建议：让这一步接着做，并交代「直接新建一个示例配置文件，不需要真实口令」",
        )
    })
    .await;
    until(|| h.has_event("这个任务要你审核，不自动执行")).await;
}

/// v0.10.3 需求2 后半：人工审核档，主智能体把问题用提问卡带给用户、挂了一阵用户答了——
/// 按答复选的动作照执行（等同用户亲自处置）。走查修复 B1 之后「问过且答了」按请求号配对：
/// 出卡（事件门放行那张卡）记在追踪上，答上来（`note_interaction_answered`）销号。
#[tokio::test]
async fn manual_review_executes_the_action_after_the_lead_asked_and_the_user_answered() {
    let h = Harness::new();
    // 处置轮先不回话（排空脚本）：回话由用例按时序给。
    h.launcher.script_handle(vec![None]);
    let (task, _, key) = h.start_single(Tier::ManualReview).await;
    let review = block_step(&h, &key).await;
    // 处置轮的回话已排空（它的 ask 会一直挂着等），复核回话手动投递，不走 digested。
    let review_key = h.dispatcher_key(review).await;
    h.push(
        &review_key,
        vec![text_event(BLOCKED_VERDICT), complete_event()],
    );
    until(|| h.handle_sends().len() == 1).await;
    let handle_key = h.handle_key(1).await;
    // 主会话出了一张提问卡（挂着等人答）：走真实的事件门（v0.10.3 需求2 批次06）——卡过门到达界面，
    // 放行之前记进这一轮的追踪，登记簿像运行时那样记一条（不再是用例手工塞的）。
    let reached = h.push_through_gate(
        &handle_key,
        vec![question_card("ask-1", "这步要个口令，你定", &[])],
    );
    assert_eq!(event_kinds(&reached), ["interaction_request"], "卡到达界面");
    assert_eq!(
        crate::acp_runtime::pending_prompts::list(&handle_key).len(),
        1,
        "登记簿记上了到达界面的那张卡"
    );
    // 推钟过处置轮的时限。分片推（每片 15 秒、中间让执行权）：等它真的睡下、到点、
    // 看到挂着的提问卡、续下一片——提问卡挂着时不按超时放弃。
    for _ in 0..40 {
        h.clock.advance_secs(15);
        yield_a_few().await;
    }
    assert_eq!(step_of(&h, &task).status, StepStatus::Blocked, "还在等用户");
    assert!(
        !h.has_event("受阻后分派者的建议"),
        "挂着提问卡时不是只记建议，在等答复"
    );
    // 用户答了（答复写回进行中的那一轮；登记簿摘卡），主智能体按答复回动作——收场也走门（到达界面）。
    h.svc.note_interaction_answered(&handle_key, "ask-1");
    crate::acp_runtime::pending_prompts::remove(&handle_key, "ask-1");
    let reached = h.push_through_gate(
        &handle_key,
        vec![
            text_delta(INSTRUCT),
            turn_complete(crate::agent::normalized::TurnEndReason::Complete),
        ],
    );
    assert_eq!(
        event_kinds(&reached),
        ["turn_complete"],
        "出过卡的那一轮：收场到达界面，写给引擎的文字不刷"
    );
    h.settle().await;
    // 这一次不是只记建议：动作照执行（等同用户点了推进）。
    assert_eq!(step_of(&h, &task).status, StepStatus::Running);
    assert!(h.executor_sends().len() > 1, "执行者收到了用户答复里的话");
    assert!(!h.has_event("这个任务要你审核，不自动执行"));
    assert!(h.svc.lead_ask_user_answered(&task.id), "判成「问过且答了」");
}

/// 走查修复 B1「快答」：用户在分派者超时窗口内（第一片）就答了提问卡——回音第一片就到。以前只有
/// 「超时那一刻卡还挂着」才算问过，这一轮被判成「没问」、只记建议，用户答的那下白答了。现在
/// 「问过且答了」按请求号配对（出卡记在追踪上、答上来销号），回音连着判定一起回。
#[tokio::test]
async fn manual_review_executes_the_action_when_the_user_answers_within_the_first_slice() {
    let h = Harness::new();
    h.launcher.script_handle(vec![None]);
    let (task, _, key) = h.start_single(Tier::ManualReview).await;
    let review = block_step(&h, &key).await;
    let review_key = h.dispatcher_key(review).await;
    h.push(
        &review_key,
        vec![text_event(BLOCKED_VERDICT), complete_event()],
    );
    until(|| h.handle_sends().len() == 1).await;
    let handle_key = h.handle_key(1).await;
    // 主会话出卡：走真实的事件门（卡到达界面、放行之前记进追踪）。
    let reached = h.push_through_gate(
        &handle_key,
        vec![question_card("ask-1", "这步要个口令，你定", &[])],
    );
    assert_eq!(event_kinds(&reached), ["interaction_request"], "卡到达界面");
    assert_eq!(
        crate::acp_runtime::pending_prompts::list(&handle_key).len(),
        1,
        "登记簿记上了"
    );
    // 用户马上答了：不推钟，还在第一片内。
    h.svc.note_interaction_answered(&handle_key, "ask-1");
    crate::acp_runtime::pending_prompts::remove(&handle_key, "ask-1");
    let reached = h.push_through_gate(
        &handle_key,
        vec![
            text_delta(INSTRUCT),
            turn_complete(crate::agent::normalized::TurnEndReason::Complete),
        ],
    );
    assert_eq!(
        event_kinds(&reached),
        ["turn_complete"],
        "快答：收场照样到达界面"
    );
    h.settle().await;
    assert_eq!(
        step_of(&h, &task).status,
        StepStatus::Running,
        "用户答了：按答复选的动作照执行，不是只记建议"
    );
    assert!(h.executor_sends().len() > 1, "执行者收到了用户答复里的话");
    assert!(
        !h.has_event("这个任务要你审核，不自动执行"),
        "不能再走「只记建议」那一支"
    );
    assert!(!h.has_event("受阻后分派者的建议"), "没记建议");
    assert!(h.svc.lead_ask_user_answered(&task.id), "判成「问过且答了」");
}

/// 走查修复 B1「超时不答」：卡挂着、没人答，分片续等到上限放弃——判定是「问过、没人答」（以前
/// 超时那一刻卡还挂着就记成「问过且答了」）；别的请求号答上来也不算（只认这一轮出的卡）；
/// 这一步留给你处理，不执行任何动作。
#[tokio::test]
async fn a_question_nobody_answers_is_not_counted_as_answered_when_the_wait_gives_up() {
    let h = Harness::new();
    // 等待窗拨到下限 60 秒（设置的最小值）：分片一片 60 秒，120 片用假时钟推得完。
    h.set_dispatch_timeout(60);
    h.launcher.script_handle(vec![None]);
    let (task, _, key) = h.start_single(Tier::ManualReview).await;
    let review = block_step(&h, &key).await;
    let review_key = h.dispatcher_key(review).await;
    h.push(
        &review_key,
        vec![text_event(BLOCKED_VERDICT), complete_event()],
    );
    until(|| h.handle_sends().len() == 1).await;
    let handle_key = h.handle_key(1).await;
    let reached = h.push_through_gate(
        &handle_key,
        vec![question_card("ask-1", "这步要个口令，你定", &[])],
    );
    assert_eq!(event_kinds(&reached), ["interaction_request"], "卡到达界面");
    // 一个不是这一轮出的请求号「答上来」：不算。
    h.svc.note_interaction_answered(&handle_key, "stale-9");
    // 推过全部分片（每片 60 秒）：卡一直挂着、没人答，续到上限不再等。
    for _ in 0..ASK_WAIT_SLICES + 3 {
        h.clock.advance_secs(60);
        yield_a_few().await;
    }
    until(|| h.has_event("它没能给出意见")).await;
    h.settle().await;
    assert_eq!(
        step_of(&h, &task).status,
        StepStatus::Blocked,
        "没人答：步骤不动，留给你处理"
    );
    assert_eq!(h.executor_sends().len(), 1, "没替人给执行者发消息");
    assert!(
        !h.svc.lead_ask_user_answered(&task.id),
        "超时不答 ≠ 问过且答了"
    );
    assert!(
        !h.has_event("这个任务要你审核，不自动执行"),
        "没有可执行的意见，也没走只记建议那一支（是「没能给出意见」）"
    );
    // 引擎放弃之后这一轮还挂着（记录留着等它收场）：运行时把它停掉、收场（中止）走门——出过卡的那一轮，
    // 收场到达界面（关掉卡起的那条流）、登记簿销掉这张没人答的卡：下一轮引擎不会误以为卡还挂着。
    assert!(
        !crate::acp_runtime::pending_prompts::list(&handle_key).is_empty(),
        "放弃之前卡一直挂着"
    );
    let reached = h.push_through_gate(
        &handle_key,
        vec![turn_complete(
            crate::agent::normalized::TurnEndReason::Aborted,
        )],
    );
    assert_eq!(
        event_kinds(&reached),
        ["turn_complete"],
        "没人答的卡：这一轮的收场照样到达界面"
    );
    assert!(crate::acp_runtime::pending_prompts::list(&handle_key).is_empty());
    h.settle().await;
}

/// 走查修复 B1「没问」：主会话没出卡、直接回了动作——人工审核档照旧只记建议，判定为假。
#[tokio::test]
async fn manual_review_without_a_question_still_only_leaves_a_suggestion() {
    let h = Harness::new();
    h.launcher.script_handle(vec![Some(INSTRUCT.to_string())]);
    let (task, _, key) = h.start_single(Tier::ManualReview).await;
    let review = block_step(&h, &key).await;
    h.dispatcher_reply(review, BLOCKED_VERDICT).await;
    until(|| h.handle_sends().len() == 1).await;
    h.settle().await;
    assert_eq!(
        step_of(&h, &task).status,
        StepStatus::Blocked,
        "人工审核：步骤不动"
    );
    assert_eq!(h.executor_sends().len(), 1, "没有替人给执行者发消息");
    until(|| {
        h.has_event(
            "受阻后分派者的建议：让这一步接着做，并交代「直接新建一个示例配置文件，不需要真实口令」",
        )
    })
    .await;
    assert!(!h.svc.lead_ask_user_answered(&task.id), "没问就是没问");
}

/// 一条发往界面的提问事件（登记簿的形状，见 `acp_runtime::pending_prompts`）。
#[tokio::test]
async fn a_stuck_step_is_judged_by_the_dispatcher_without_being_interrupted() {
    let h = Harness::new();
    h.svc
        .set_settings(CcSettings {
            stuck_threshold_secs: 60,
            ..confirm_off()
        })
        .unwrap();
    h.launcher.script_handle(vec![Some(
        r#"{"action": "wait", "reason": "它在跑一条很长的命令"}"#.to_string(),
    )]);
    let (task, _, _key) = h.start_single(Tier::FullAuto).await;
    h.clock.advance_secs(120);
    h.tick_now().await;
    until(|| h.handle_sends().len() == 1).await;
    until(|| h.handle_sends().len() == 1).await;
    until(|| !step_of(&h, &task).suspected_stuck).await;

    let step = step_of(&h, &task);
    assert_eq!(step.status, StepStatus::Running, "继续等：步骤照旧在跑");
    assert!(!step.suspected_stuck && step.attention == Attention::None);
    assert!(h.launcher.aborts().is_empty(), "从不中止");
    until(|| h.has_event("被标疑似卡住后，分派者判断它还在正常进行（第 1/10 次自动处置）：它在跑一条很长的命令。继续等")).await;
    assert!(
        h.handle_sends()[0].message.contains("120 秒没有新进展"),
        "提示词里写了等了多久"
    );
    // 重新计时：从「继续等」那一刻算起不到一分钟不会再标；等够一分钟才标第二次。
    h.clock.advance_secs(59);
    h.tick_now().await;
    assert!(
        !step_of(&h, &task).suspected_stuck,
        "「继续等」之后重新计时"
    );
    h.clock.advance_secs(2);
    h.tick_now().await;
    assert!(step_of(&h, &task).suspected_stuck, "又等够了才标第二次");
    until(|| h.handle_sends().len() == 2).await;
    h.settle().await;
    assert!(
        h.has_event("被标疑似卡住后分派者看过，认为需要你来决定"),
        "第二次默认交给人"
    );
}

/// 疑似卡住时补一句话：往进行中的回合里插话（引导），不打断、不重发。
#[tokio::test]
async fn a_stuck_step_may_get_a_steer_into_the_running_turn() {
    let h = Harness::new();
    h.svc
        .set_settings(CcSettings {
            stuck_threshold_secs: 60,
            ..confirm_off()
        })
        .unwrap();
    h.launcher.script_handle(vec![Some(INSTRUCT.to_string())]);
    let (task, _, _key) = h.start_single(Tier::FullAuto).await;
    h.clock.advance_secs(120);
    h.tick_now().await;
    until(|| h.handle_sends().len() == 1).await;
    until(|| !h.step(&task.id, "干活").suspected_stuck).await;
    h.settle().await;

    assert_eq!(step_of(&h, &task).status, StepStatus::Running);
    assert!(h.launcher.aborts().is_empty(), "没有中止");
    let steers = h.launcher.steers();
    assert_eq!(steers.len(), 1, "给进行中的回合插了一句话");
    assert!(steers[0].1.contains("直接新建一个示例配置文件"));
    assert_eq!(h.executor_sends().len(), 1, "没有另起一轮");
    until(|| h.has_event("被标疑似卡住后分派者替你推进了这一步（第 1/10 次自动处置）")).await;
}

#[tokio::test]
async fn each_step_is_handled_at_most_the_configured_number_of_times() {
    let h = Harness::new();
    // 次数上限是设置（插件中心「任务指挥台」卡）：这里拨到 2，验上限本身。
    h.svc
        .set_settings(CcSettings {
            max_auto_handles: 2,
            ..confirm_off()
        })
        .unwrap();
    h.launcher
        .script_handle(vec![Some(INSTRUCT.to_string()), Some(INSTRUCT.to_string())]);
    let (task, _, mut key) = h.start_single(Tier::FullAuto).await;
    for round in 1..=2 {
        let review = block_step(&h, &key).await;
        h.dispatcher_reply(review, BLOCKED_VERDICT).await;
        until(|| h.step(&task.id, "干活").status == StepStatus::Running).await;
        until(|| h.handle_sends().len() == round).await;
        h.settle().await;
        key = h.step_key(&step_of(&h, &task)).await;
        until(|| h.has_event(&format!("第 {round}/2 次自动处置"))).await;
    }
    // 第三次受阻：不再请分派者，写一条「已自动处置过 2 次」。
    let review = block_step(&h, &key).await;
    h.dispatcher_reply(review, BLOCKED_VERDICT).await;
    until(|| h.has_event("已经自动处置过 2 次，这次不再自动处置，留给你处理")).await;
    h.settle().await;
    assert_eq!(h.handle_sends().len(), 2, "第三次没有再请分派者");
    assert_eq!(step_of(&h, &task).status, StepStatus::Blocked);
    assert_eq!(h.task(&task.id).status, TaskStatus::Attention);
}

/// 上限是事后调低的（比如处置过 3 次之后把卡里的数改成 2）：转人时说的是「已经处置过几次」的实数，
/// 不是上限那个数。
#[tokio::test]
async fn giving_up_after_the_limit_was_lowered_reports_how_many_times_it_ran() {
    let h = Harness::new();
    h.svc
        .set_settings(CcSettings {
            max_auto_handles: 3,
            ..confirm_off()
        })
        .unwrap();
    h.launcher
        .script_handle((0..3).map(|_| Some(INSTRUCT.to_string())).collect());
    let (task, _, mut key) = h.start_single(Tier::FullAuto).await;
    for round in 1..=3 {
        let review = block_step(&h, &key).await;
        h.dispatcher_reply(review, BLOCKED_VERDICT).await;
        until(|| h.step(&task.id, "干活").status == StepStatus::Running).await;
        until(|| h.handle_sends().len() == round).await;
        h.settle().await;
        key = h.step_key(&step_of(&h, &task)).await;
        until(|| h.has_event(&format!("第 {round}/3 次自动处置"))).await;
    }

    h.svc
        .set_settings(CcSettings {
            max_auto_handles: 2,
            ..confirm_off()
        })
        .unwrap();
    let review = block_step(&h, &key).await;
    h.dispatcher_reply(review, BLOCKED_VERDICT).await;
    until(|| h.has_event("已经自动处置过 3 次，这次不再自动处置，留给你处理")).await;
    h.settle().await;
    assert_eq!(h.handle_sends().len(), 3, "超了上限的那一次没有再请分派者");
    assert_eq!(step_of(&h, &task).status, StepStatus::Blocked);
}

/// 用户 2026-12-04：「自动处置次数默认值调整到10」——不改设置时，第三次出状况照旧自动处置。
#[tokio::test]
async fn by_default_a_step_is_still_handled_the_third_time() {
    let h = Harness::new();
    h.launcher
        .script_handle((0..3).map(|_| Some(INSTRUCT.to_string())).collect());
    let (task, _, mut key) = h.start_single(Tier::FullAuto).await;
    for round in 1..=3 {
        let review = block_step(&h, &key).await;
        h.dispatcher_reply(review, BLOCKED_VERDICT).await;
        until(|| h.step(&task.id, "干活").status == StepStatus::Running).await;
        until(|| h.handle_sends().len() == round).await;
        h.settle().await;
        key = h.step_key(&step_of(&h, &task)).await;
        until(|| h.has_event(&format!("第 {round}/10 次自动处置"))).await;
    }
    assert!(
        !h.has_event("这次不再自动处置"),
        "默认 10 次：第三次还没有到上限"
    );
    h.settle().await;
}

/// 次数设成 0 = 不自动处置：出状况直接留给人，时间线里说明是设置关的。
#[tokio::test]
async fn zero_means_never_handle_automatically() {
    let h = Harness::new();
    h.svc
        .set_settings(CcSettings {
            max_auto_handles: 0,
            ..confirm_off()
        })
        .unwrap();
    h.launcher.script_handle(vec![Some(INSTRUCT.to_string())]);
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    let review = block_step(&h, &key).await;
    h.dispatcher_reply(review, BLOCKED_VERDICT).await;
    until(|| h.has_event("受阻后自动处置已关（指挥台设置里的次数是 0），出状况一律留给你处理"))
        .await;
    h.settle().await;
    assert!(h.handle_sends().is_empty(), "一次都没有请分派者处置");
    assert_eq!(step_of(&h, &task).status, StepStatus::Blocked);
    assert_eq!(h.task(&task.id).status, TaskStatus::Attention);
}

#[tokio::test]
async fn when_the_dispatcher_gives_no_opinion_the_step_stays_for_the_user() {
    let h = Harness::new();
    // 两次都不是要求的 JSON。
    h.launcher.script_handle(vec![
        Some("我觉得应该继续".to_string()),
        Some("维持原状".to_string()),
    ]);
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    let review = block_step(&h, &key).await;
    h.dispatcher_reply(review, BLOCKED_VERDICT).await;
    until(|| h.has_event("没能给出意见")).await;
    h.settle().await;
    assert_eq!(h.handle_sends().len(), 2, "认不出时追问一次");
    assert!(
        h.handle_sends()[1]
            .message
            .contains("上一次回复不是要求的 JSON 对象"),
        "追问时说明上次哪里不对"
    );
    until(|| {
        h.has_event(
            "受阻后请分派者处置，它没能给出意见（分派者的处置意见无法识别），这一步留给你处理",
        )
    })
    .await;
    assert_eq!(step_of(&h, &task).status, StepStatus::Blocked);
    assert_eq!(h.executor_sends().len(), 1);
}

#[tokio::test]
async fn a_step_that_cannot_start_because_a_skipped_dependency_is_handed_over() {
    let h = Harness::new();
    h.launcher.script_handle(vec![Some(
        r#"{"action": "replan", "instruction": "第二步不再依赖第一步", "reason": "第一步可以不要"}"#.to_string(),
    )]);
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "装依赖", PROJECT_A, &[]),
            ("s2", "写代码", PROJECT_A, &["s1"]),
        ]),
    )
    .await;
    h.tick().await;
    // 人跳过了第一步 → 第二步没法开始 → 请分派者处置（挡住它的那一步是人跳过的）。
    h.svc
        .skip_step(&h.step(&task.id, "装依赖").id)
        .await
        .unwrap();
    h.tick_now().await;
    until(|| h.handle_sends().len() == 1).await;
    let prompt = &h.handle_sends()[0].message;
    assert!(
        prompt.contains("「装依赖」被跳过了"),
        "提示词里写明是被谁挡住的"
    );
    assert!(
        prompt.contains("\"action\": \"replan\"") && !prompt.contains("\"action\": \"instruct\"")
    );
    until(|| {
        h.has_event("无法开始后分派者决定调整方案（第 1/10 次自动处置）：第二步不再依赖第一步")
    })
    .await;
    // 重新分派：分派者去掉依赖 → 第二步能开始了。
    // 出方案是第 1 次，重新分派是第 2 次（中间没有复核）。
    h.await_dispatcher(2).await;
    assert!(h
        .dispatcher_send(2)
        .message
        .contains("第二步不再依赖第一步"));
    h.dispatcher_reply(2, &plan(&[("s2", "写代码", PROJECT_A, &[])]))
        .await;
    h.tick().await;
    until(|| h.step(&task.id, "写代码").status == StepStatus::Running).await;
    h.settle().await;
}

#[tokio::test]
async fn a_failed_dependency_is_handled_as_the_upstream_itself_not_twice() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "装依赖", PROJECT_A, &[]),
            ("s2", "写代码", PROJECT_A, &["s1"]),
        ]),
    )
    .await;
    h.tick().await;
    let first = h.step(&task.id, "装依赖");
    let key = h.step_key(&first).await;
    // 第一步：已经有产出后出错 → 失败 → 请分派者处置（默认交给人）。
    h.push(
        &key,
        vec![
            text_event("装到一半"),
            TapEvent::TurnComplete {
                end: TurnEnd::Error,
            },
        ],
    );
    h.tick_now().await;
    until(|| h.handle_sends().len() == 1).await;
    h.settle().await;
    h.tick_now().await;
    h.settle().await;
    let prompt = &h.handle_sends()[0].message;
    assert!(
        prompt.contains("这一步失败了：执行中途出错"),
        "处置的是上游本身"
    );
    assert!(
        prompt.contains("还等着这一步的步骤有「写代码」"),
        "提示词里写明下游"
    );
    // 下游被挡不再另请一次。
    assert_eq!(h.handle_sends().len(), 1);
    assert_eq!(
        h.step(&task.id, "写代码").attention,
        Attention::Blocked,
        "下游照旧标「无法开始」"
    );
}

#[tokio::test]
async fn nothing_is_handled_for_a_closed_task_or_after_the_user_acted() {
    // 任务取消后：步骤被标卡住也不请分派者。
    let h = Harness::new();
    h.svc
        .set_settings(CcSettings {
            stuck_threshold_secs: 60,
            ..confirm_off()
        })
        .unwrap();
    let (task, _, _) = h.start_single(Tier::FullAuto).await;
    h.svc.cancel_task(&task.id).await.unwrap();
    h.clock.advance_secs(120);
    h.tick_now().await;
    h.settle().await;
    assert!(h.handle_sends().is_empty(), "取消了的任务不处置");
    assert_eq!(h.dispatcher_calls(), 1, "没有打扰分派者");

    // 人先处理了：分派者答复时情况已经不在了 → 什么都不做。
    let h = Harness::new();
    h.launcher.script_handle(vec![None]);
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    let review = block_step(&h, &key).await;
    // 处置按住不回：复核的回话要手动给（`dispatcher_reply` 会等后台任务跑完，这里等不到）。
    let review_key = h.dispatcher_key(review).await;
    h.push(
        &review_key,
        vec![text_event(BLOCKED_VERDICT), complete_event()],
    );
    until(|| h.handle_sends().len() == 1).await;
    h.svc
        .retry_step(&h.step(&task.id, "干活").id)
        .await
        .unwrap();
    until(|| h.step(&task.id, "干活").status == StepStatus::Running).await;
    // 分派者这时才回「补一句话」：步骤已经被人重试了，不再推进。
    let handle_key = h.handle_key(1).await;
    h.push(&handle_key, vec![text_event(INSTRUCT), complete_event()]);
    until(|| h.svc.active_jobs() == 0).await;
    assert!(
        !h.has_event("分派者替你推进了这一步"),
        "情况不在了就什么都不做"
    );
    let sent = h.executor_sends();
    assert!(
        !sent
            .iter()
            .any(|r| r.message.contains("直接新建一个示例配置文件")),
        "没发分派者那句话"
    );
}

// ── 打断并继续（2026-12-01 公司实测「识别到卡住没有自动推进」）────────────────────
//
// 执行者发出的一条命令一直不返回，模型停在原地等结果。补一句话它收不到，原来只能交给人。
// 现在分派者可以选「打断并继续」：引擎按它的判断中止这一轮，紧接着把它的话发到同一会话。

fn stuck_threshold_60(h: &Harness) {
    h.svc
        .set_settings(CcSettings {
            stuck_threshold_secs: 60,
            ..confirm_off()
        })
        .unwrap();
}

/// 执行者发了一条命令、命令跑完之后就不动了（执行者静默不动的真实样子：最近有进展，
/// 然后没完没了地等）。需求3 第 4 件-⑥起：还在跑命令的轮次用 30 分钟的静默线（常规时长
/// 内不打扰），所以这里把工具关上——测的是「命令完了、执行者却不出声」的老路。
fn ran_a_command(h: &Harness, key: &str) {
    h.push(
        key,
        vec![
            TapEvent::ToolStart {
                name: "bash".into(),
            },
            TapEvent::ToolEnd {
                name: "bash".into(),
            },
        ],
    );
}

/// 标卡住、分派者选「打断并继续」→ 中止已送出。
async fn flag_and_interrupt(h: &Harness) {
    h.clock.advance_secs(120);
    h.tick_now().await;
    until(|| h.launcher.aborts().len() == 1).await;
    until(|| h.has_event("被标疑似卡住后，分派者判断它卡住了，打断这一轮并让它继续（第 1/10 次自动处置）：命令在等输入，不会自己返回")).await;
}

#[tokio::test]
async fn a_truly_stuck_step_is_interrupted_by_the_dispatcher_and_pushed_on_in_the_same_session() {
    let h = Harness::new();
    stuck_threshold_60(&h);
    h.launcher.script_handle(vec![Some(INTERRUPT.to_string())]);
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    // 真实路径里新会话一发起来就解析出真实会话号并落档：后面的「接着发」才知道发回哪条会话。
    h.push(
        &key,
        vec![TapEvent::SessionResolved {
            native_id: "real-1".into(),
        }],
    );
    ran_a_command(&h, &key);
    flag_and_interrupt(&h).await;

    // 中止送出、那一轮还没收场：步骤照旧运行中（不闪「已打断」），卡住标记还挂着等收场。
    let step = step_of(&h, &task);
    assert_eq!(step.status, StepStatus::Running);
    assert!(step.suspected_stuck);
    assert_eq!(h.executor_sends().len(), 1, "那一轮收场之前不另起一轮");
    assert!(h.launcher.steers().is_empty(), "不是往卡住的回合里插话");

    // 那一轮收场（被中止）：紧接着把分派者的话作为新一轮发到同一条会话。
    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    h.tick().await;
    until(|| h.executor_sends().len() == 2).await;
    let sent = h.executor_sends();
    assert_eq!(
        sent[1].session_id.as_deref(),
        Some("real-1"),
        "发回同一条会话，不另起"
    );
    assert!(sent[1]
        .message
        .contains("任务分派者打断了那一轮，让你接着做"));
    assert!(sent[1].message.contains("跳过那步检查，直接改配置"));
    assert!(sent[1].message.contains("120 秒没有新进展"), "写明停了多久");
    assert!(
        sent[1].message.contains("STEP_RESULT"),
        "照旧要求以结束标记收尾"
    );
    let step = step_of(&h, &task);
    assert_eq!(step.status, StepStatus::Running, "不经过「已打断」");
    assert_eq!(step.attention, Attention::None);
    assert!(!step.suspected_stuck, "卡住标记清掉");
    assert_eq!(
        h.task(&task.id).status,
        TaskStatus::Active,
        "任务不再「需要你处理」"
    );
    until(|| h.has_event("分派者推进了步骤 1「干活」：跳过那步检查，直接改配置")).await;
    assert!(!h.has_event("被中止，已有产出保留"), "不是意外中止");
    h.settle().await;
}

#[tokio::test]
async fn the_last_automatic_handle_cannot_wait_any_more() {
    let h = Harness::new();
    // 卡住阈值 1 分钟、自动处置次数拨到 2：第二次就是最后一次自动处置。
    h.svc
        .set_settings(CcSettings {
            stuck_threshold_secs: 60,
            max_auto_handles: 2,
            ..confirm_off()
        })
        .unwrap();
    h.launcher
        .script_handle(vec![Some(WAIT.to_string()), Some(INTERRUPT.to_string())]);
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    ran_a_command(&h, &key);

    // 第一次：分派者判断它在跑长命令，继续等（第 1/2 次）。
    h.clock.advance_secs(120);
    h.tick_now().await;
    until(|| !step_of(&h, &task).suspected_stuck).await;
    h.settle().await;
    assert!(h.handle_sends()[0].message.contains("\"action\": \"wait\""));
    assert!(h.launcher.aborts().is_empty());

    // 第二次是最后一次自动处置：不能再选「继续等」——提示词里不列它，写明这是最后一次。
    h.clock.advance_secs(61);
    h.tick_now().await;
    until(|| h.launcher.aborts().len() == 1).await;
    let prompt = &h.handle_sends()[1].message;
    assert!(
        !prompt.contains("\"action\": \"wait\""),
        "最后一次不列「继续等」"
    );
    assert!(prompt.contains("\"action\": \"interrupt\""));
    assert!(prompt.contains("这是最后一次"));
    assert!(
        prompt.contains("61 秒没有新进展"),
        "从上一次「继续等」重新计时"
    );
    assert!(
        prompt.contains("距离最近一条真实进展已经 181 秒"),
        "另给总时长：前后一共停了多久"
    );

    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    h.tick().await;
    until(|| h.executor_sends().len() == 2).await;
    assert_eq!(step_of(&h, &task).status, StepStatus::Running);
    h.settle().await;
}

#[tokio::test]
async fn an_interrupted_turn_that_never_settles_is_pushed_on_after_the_grace_period() {
    let h = Harness::new();
    stuck_threshold_60(&h);
    h.launcher.script_handle(vec![Some(INTERRUPT.to_string())]);
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    ran_a_command(&h, &key);
    flag_and_interrupt(&h).await;

    // 中止送出去了，那一轮却迟迟不收场（工具不响应中止）：宽限期内不另起一轮。
    h.clock.advance_secs(14);
    h.tick().await;
    assert_eq!(h.executor_sends().len(), 1);
    // 过了宽限期：按已收场处理，接着的话照发——不能让「打断并继续」卡在半路。
    h.clock.advance_secs(2);
    h.tick().await;
    until(|| h.executor_sends().len() == 2).await;
    assert!(h.executor_sends()[1]
        .message
        .contains("跳过那步检查，直接改配置"));
    assert_eq!(step_of(&h, &task).status, StepStatus::Running);
    h.settle().await;
}

#[tokio::test]
async fn when_the_abort_cannot_be_delivered_the_step_is_still_pushed_on() {
    let h = Harness::new();
    stuck_threshold_60(&h);
    h.launcher.script_handle(vec![Some(INTERRUPT.to_string())]);
    // 进程已经不在了：中止送不到（公司实测第 9 条后半的那种情形）。
    h.launcher.fail_abort("会话连接已不在");
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    ran_a_command(&h, &key);
    h.clock.advance_secs(120);
    h.tick_now().await;
    until(|| h.launcher.aborts().len() == 1).await;
    until(|| h.has_event("打断这一轮并让它继续")).await;
    h.tick().await;
    until(|| h.executor_sends().len() == 2).await;
    assert!(h.executor_sends()[1]
        .message
        .contains("跳过那步检查，直接改配置"));
    assert_eq!(step_of(&h, &task).status, StepStatus::Running);
    h.settle().await;
}

/// 指令发出去之后一直没起来（这一轮没产出过任何事件）：没有正在跑的东西可停，不发中止，
/// 直接按已收场处理、接着发——不等「一有动静再送」（卡在这一步上的回合多半永远不会有动静）。
#[tokio::test]
async fn a_turn_that_never_produced_anything_is_pushed_on_without_an_abort() {
    let h = Harness::new();
    stuck_threshold_60(&h);
    h.launcher.script_handle(vec![Some(INTERRUPT.to_string())]);
    let (task, _, _key) = h.start_single(Tier::FullAuto).await;
    h.clock.advance_secs(120);
    h.tick_now().await;
    until(|| h.handle_sends().len() == 1).await;
    until(|| h.has_event("打断这一轮并让它继续")).await;
    assert!(h.launcher.aborts().is_empty(), "没起来过的回合无从中止");
    h.tick().await;
    until(|| h.executor_sends().len() == 2).await;
    assert!(h.executor_sends()[1]
        .message
        .contains("跳过那步检查，直接改配置"));
    assert_eq!(step_of(&h, &task).status, StepStatus::Running);
    h.settle().await;
}

/// 人先处理了这一步：分派者那句「打断并继续」不能再冒出来。
///
/// 场景要凑到「带着旧租约的待发那句」遇上「新一轮以中止收场」才有判别力：人打断（旧那一轮不再归
/// 引擎管，那句留在表里）→ 人重试（新租约、新一轮）→ 新这一轮被人在会话页里停掉（以中止收场，
/// 步骤此时还在运行中）。去掉租约守卫，这时引擎会把人停掉的这一轮当成「分派者打断的那一轮」，
/// 拿旧的那句另起一轮——人按的停止就被架空了。
#[tokio::test]
async fn a_pending_interrupt_never_fires_after_the_user_handled_the_step() {
    let h = Harness::new();
    stuck_threshold_60(&h);
    h.launcher.script_handle(vec![Some(INTERRUPT.to_string())]);
    let (task, step, key) = h.start_single(Tier::FullAuto).await;
    ran_a_command(&h, &key);
    h.clock.advance_secs(120);
    h.tick_now().await;
    until(|| h.launcher.aborts().len() == 1).await;
    until(|| h.has_event("打断这一轮并让它继续")).await;
    h.settle().await;

    // 人打断了这一步：步骤转「已打断」（中止送出去了，那一轮的收场晚一点才到，引擎不再管它）。
    h.svc.interrupt_step(&step.id).await.unwrap();
    assert_eq!(step_of(&h, &task).status, StepStatus::Interrupted);
    // 被打断的那一轮收场（以中止收尾）：引擎看见「这一步名下没有挂着的一轮了」，重试才好发新话
    // （B2-R5：收场没到之前推进 / 重试要被挡）。
    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    h.tick().await;
    h.settle().await;
    // 人重试：新租约、新的一轮。
    h.svc.retry_step(&step.id).await.unwrap();
    until(|| step_of(&h, &task).status == StepStatus::Running).await;
    let key = h.step_key(&step_of(&h, &task)).await;
    // 重试的那一轮发出去了（执行者收到第 2 次步骤指令）。
    until(|| h.executor_sends().len() == 2).await;
    let before = h.executor_sends().len();
    // 新这一轮被人在会话页里停掉：以中止收场，步骤此刻还在运行中。
    h.svc.note_user_abort(&key);
    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    h.tick_now().await;
    h.settle().await;
    assert_eq!(
        step_of(&h, &task).status,
        StepStatus::Interrupted,
        "人停掉的这一轮照常按「已打断」处理"
    );
    until(|| h.has_event("（你在会话里点了停止），已有产出保留")).await;
    assert_eq!(h.executor_sends().len(), before, "没有另起一轮");
    assert!(
        !h.executor_sends()
            .iter()
            .any(|r| r.message.contains("跳过那步检查，直接改配置")),
        "分派者那句没发出去"
    );
}

/// 人打断后自己推进了一句、这一轮正常做完：留下来的那句被顺手清掉，复核照常走。
#[tokio::test]
async fn a_stale_pending_interrupt_is_dropped_when_the_next_turn_ends_normally() {
    let h = Harness::new();
    stuck_threshold_60(&h);
    h.launcher.script_handle(vec![Some(INTERRUPT.to_string())]);
    let (task, step, _key) = h.start_single(Tier::FullAuto).await;
    ran_a_command(&h, &_key);
    h.clock.advance_secs(120);
    h.tick_now().await;
    until(|| h.launcher.aborts().len() == 1).await;
    until(|| h.has_event("打断这一轮并让它继续")).await;
    h.settle().await;

    h.svc.interrupt_step(&step.id).await.unwrap();
    // 被打断的那一轮收场（以中止收尾）之后，推进照常发新一轮（B2-R5：收场没到之前要先挡）。
    h.push(
        &_key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    h.tick().await;
    h.settle().await;
    h.svc
        .advance_step(&step.id, "按原来的做，不用检查", FollowUpSource::User)
        .await
        .unwrap();
    until(|| step_of(&h, &task).status == StepStatus::Running).await;
    let key = h.step_key(&step_of(&h, &task)).await;
    h.push(
        &key,
        vec![text_event("做完了\nSTEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    // 这一轮正常收场 → 照常复核（出方案是第 1 次，复核是第 2 次）→ 完成。
    h.await_dispatcher(2).await;
    h.dispatcher_reply(2, DONE).await;
    until(|| step_of(&h, &task).status == StepStatus::Completed).await;
    h.settle().await;
    let sent = h.executor_sends();
    assert!(
        !sent
            .iter()
            .any(|r| r.message.contains("跳过那步检查，直接改配置")),
        "分派者那句没发出去"
    );
    assert!(
        sent.iter()
            .any(|r| r.message.contains("按原来的做，不用检查")),
        "人推进的那句照常发了"
    );
}

#[tokio::test]
async fn under_manual_review_interrupt_is_only_a_suggestion() {
    let h = Harness::new();
    stuck_threshold_60(&h);
    h.launcher.script_handle(vec![Some(INTERRUPT.to_string())]);
    let (task, _, _key) = h.start_single(Tier::ManualReview).await;
    h.clock.advance_secs(120);
    h.tick_now().await;
    until(|| h.handle_sends().len() == 1).await;
    h.settle().await;
    assert!(h.launcher.aborts().is_empty(), "人工审核：不替人打断");
    assert_eq!(step_of(&h, &task).status, StepStatus::Running);
    assert_eq!(h.executor_sends().len(), 1);
    until(|| {
        h.has_event(
            "被标疑似卡住后分派者的建议：打断这一轮并让它继续：「跳过那步检查，直接改配置」（这个任务要你审核，不自动执行）",
        )
    })
    .await;
}

/// 连续没跑起来（v0.10.2 需求15 批次02）：人工审核照旧不问，直接留给人。
#[tokio::test]
async fn not_started_stays_with_the_user_under_manual_review() {
    let h = Harness::new();
    let (task, _step, _key) = h.start_single(Tier::ManualReview).await;
    let mut sends: usize = 1;
    for _ in 0..2 {
        let key = h.step_key(&h.step(&task.id, "干活")).await;
        fail_turn(&h, &key, "进程崩溃");
        h.tick_now().await;
        // 等自动重试排定（attempt 已加一），再拨时钟——重试的等待从排定那一刻起算。
        let scheduled = (sends + 1) as u32;
        until(|| h.step(&task.id, "干活").attempt >= scheduled).await;
        // 重试的等待从排定那一刻起算：一步步拨时钟，重试任务先登记等待、随后到点醒来。
        sends += 1;
        let target = sends;
        // 重试的等待从排定那一刻起算，排定本身又是异步落库的：一边小步拨时钟一边等，
        // 别数死步数（数死了会在「排定晚于拨钟」时永远等不到）。
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while h.executor_sends().len() < target {
            assert!(
                std::time::Instant::now() < deadline,
                "自动重试没有发起（第 {target} 次）"
            );
            h.clock.advance_secs(1);
            yield_a_few().await;
        }
    }
    let key = h.step_key(&h.step(&task.id, "干活")).await;
    fail_turn(&h, &key, "进程还是崩溃");
    h.tick().await;
    let failed = h
        .wait_step_status(&task.id, "干活", StepStatus::Failed)
        .await;
    assert_eq!(failed.attention, Attention::Failed);
    h.settle().await;
    assert!(
        h.handle_sends().is_empty(),
        "人工审核：连续没跑起来照旧直接留给人"
    );
}

/// 上游被系统中止、下游等着它：问的是上游本身，考卷里写明下游；下游不再单独没人管
/// （v0.10.2 需求15 批次02，02 的 16.2 第 2 点）。
#[tokio::test]
async fn an_interrupted_upstream_is_asked_with_its_dependents_spelled_out() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "上游", PROJECT_A, &[]),
            ("s2", "下游", PROJECT_A, &["s1"]),
        ]),
    )
    .await;
    h.tick().await;
    let upstream = h.step(&task.id, "上游");
    assert_eq!(upstream.status, StepStatus::Running);
    let key = h.step_key(&upstream).await;
    // 上游被系统中止（运行时自愈）。
    h.svc.note_runtime_abort(
        &key,
        "智能体仍在执行上一任务，系统把滞留的那一轮停掉了",
        false,
    );
    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    h.tick().await;
    // 上游落成「已打断」要再巡检一次，下游才标受阻（依赖被挡）；但请的是上游的处置，不是
    // 下游：一次问清楚，不打两架。
    h.tick().await;
    let downstream = h.step(&task.id, "下游");
    assert_eq!(downstream.status, StepStatus::Queued);
    assert!(h.has_event("「下游」无法开始：它依赖的「上游」被打断了"));
    until(|| h.handle_sends().len() == 1).await;
    let exam = h.handle_sends()[0].message.clone();
    let exam = crate::command_center::tests::support::strip_lead_marker(&exam);
    assert!(exam.contains("上游"), "问的是上游本身：{exam}");
    assert!(exam.contains("还等着这一步的步骤有「下游」"), "{exam}");
    h.settle().await;
    assert_eq!(h.handle_sends().len(), 1, "下游不另请一次");
}

/// 菜单三项之一：continue——让停着的这一步接着跑，可以不带话（v0.10.2 需求15 批次02）。
#[tokio::test]
async fn the_lead_can_continue_a_stopped_step_without_a_message() {
    let h = Harness::new();
    h.launcher.script_handle(vec![Some(
        r#"{"action": "continue", "reason": "中止不是它的错"}"#.to_string(),
    )]);
    let (task, _step, key) = h.start_single(Tier::FullAuto).await;
    h.push(&key, vec![text_event("做了一半")]);
    h.svc.note_runtime_abort(
        &key,
        "智能体仍在执行上一任务，系统把滞留的那一轮停掉了",
        false,
    );
    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    h.tick().await;
    until(|| h.handle_sends().len() == 1).await;
    h.settle().await;
    // 没带话：引擎补一句「请继续完成这一步」，接着原来的会话重开一轮。第一行写明是主会话
    // 补的话（B2-R3），不是用户。
    until(|| {
        h.executor_sends()
            .iter()
            .any(|r| r.message.contains("请继续完成这一步"))
    })
    .await;
    assert!(
        h.executor_sends()
            .iter()
            .any(|r| r.message.contains("主会话对「干活」这一步补充了下面的话")),
        "第一行照实写是主会话补的话"
    );
    until(|| h.step(&task.id, "干活").status == StepStatus::Running).await;
    assert!(h.has_event("被系统中止后分派者让这一步接着做（第 1/10 次自动处置）"));
    assert_eq!(h.task(&task.id).status, TaskStatus::Active);
}

/// 菜单三项之二：skip——主会话跳过停着的这一步。
#[tokio::test]
async fn the_lead_can_skip_a_stopped_step() {
    let h = Harness::new();
    h.launcher.script_handle(vec![Some(
        r#"{"action": "skip", "reason": "这一步不必做了"}"#.to_string(),
    )]);
    let (task, _step, key) = h.start_single(Tier::FullAuto).await;
    h.push(&key, vec![text_event("做了一半")]);
    h.svc.note_runtime_abort(
        &key,
        "智能体仍在执行上一任务，系统把滞留的那一轮停掉了",
        false,
    );
    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    h.tick().await;
    until(|| h.handle_sends().len() == 1).await;
    h.settle().await;
    until(|| h.step(&task.id, "干活").status == StepStatus::Skipped).await;
    assert!(h.has_event("被系统中止后分派者跳过了这一步（第 1/10 次自动处置）"));
}

/// 菜单三项之三：hold——还没开始的步骤先放一放（被挡住的下游用它最顺手）。
#[tokio::test]
async fn the_lead_can_hold_a_queued_step() {
    let h = Harness::new();
    h.launcher.script_handle(vec![Some(
        r#"{"action": "hold", "reason": "等上游定了再说"}"#.to_string(),
    )]);
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "上游", PROJECT_A, &[]),
            ("s2", "下游", PROJECT_A, &["s1"]),
        ]),
    )
    .await;
    h.tick().await;
    h.svc.skip_step(&h.step(&task.id, "上游").id).await.unwrap();
    h.tick().await;
    h.tick().await;
    until(|| h.handle_sends().len() == 1).await;
    let exam = h.handle_sends()[0].message.clone();
    let exam = crate::command_center::tests::support::strip_lead_marker(&exam);
    assert!(exam.contains("\"action\": \"hold\""), "{exam}");
    h.settle().await;
    until(|| h.step(&task.id, "下游").status == StepStatus::Paused).await;
    assert!(h.has_event("无法开始后分派者暂缓了这一步（第 1/10 次自动处置）"));
}

/// 次数上限沿用 max_auto_handles：新菜单的动作也计入，用完就停给人（现状 step_auto_gave_up）。
#[tokio::test]
async fn the_new_actions_count_toward_max_auto_handles() {
    let h = Harness::new();
    h.svc
        .set_settings(CcSettings {
            max_auto_handles: 1,
            ..CcSettings::default()
        })
        .unwrap();
    h.launcher.script_handle(vec![Some(
        r#"{"action": "continue", "reason": "再来一次"}"#.to_string(),
    )]);
    let (task, _step, key) = h.start_single(Tier::FullAuto).await;
    // 第一次：问了一次，主会话让接着做（这一次计入上限）。
    h.push(&key, vec![text_event("做了一半")]);
    h.svc.note_runtime_abort(
        &key,
        "智能体仍在执行上一任务，系统把滞留的那一轮停掉了",
        false,
    );
    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    h.tick().await;
    until(|| h.handle_sends().len() == 1).await;
    h.settle().await;
    let key = h.step_key(&h.step(&task.id, "干活")).await;
    until(|| h.step(&task.id, "干活").status == StepStatus::Running).await;
    // 第二次：次数用完，不再问，直接留给人。
    h.push(&key, vec![text_event("又做了一半")]);
    h.svc.note_runtime_abort(
        &key,
        "智能体仍在执行上一任务，系统把滞留的那一轮停掉了",
        false,
    );
    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    h.tick().await;
    h.settle().await;
    until(|| h.has_event("已经自动处置过 1 次，这次不再自动处置，留给你处理")).await;
    assert_eq!(h.handle_sends().len(), 1, "用完就不再问第二遍");
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Interrupted);
    assert_eq!(h.task(&task.id).status, TaskStatus::Attention);
}

// ── B2-R5 「打断并继续」之后出了循环（2026-12-19 上午的真机事故）────────────────
//
// 分派者打断卡住的那一轮、接着的话发了新一轮；旧一轮的收场事件晚于新一轮开跑才到。
// 它不能再被当成新一轮的结局——不然步骤被写成「被系统中止」，又去请主会话；主会话每
// 「让它接着做」一次，运行时就先把正在跑的那一轮停掉，停掉的收场又被记成「被系统中止」，
// 十分钟里连打三次。回合结束要认「是哪一轮结束的」；往一个会话发新一轮之前，先看这一步
// 有没有一轮还在跑。

/// 旧一轮的收场晚于新一轮开跑才到：步骤照旧运行中，不写「被系统中止」、不请主会话；
/// 新一轮照常跑、照常复核。
#[tokio::test]
async fn a_late_settlement_of_the_interrupted_round_does_not_stop_the_new_round() {
    let h = Harness::new();
    stuck_threshold_60(&h);
    h.launcher.script_handle(vec![Some(INTERRUPT.to_string())]);
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    h.push(
        &key,
        vec![TapEvent::SessionResolved {
            native_id: "real-1".into(),
        }],
    );
    ran_a_command(&h, &key);
    flag_and_interrupt(&h).await;

    // 旧一轮以中止收场 → 接着把分派者的话作为新一轮发到同一会话（同上面的用例）。
    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    h.tick().await;
    until(|| h.executor_sends().len() == 2).await;
    // 真实路径里这一轮的事件走真实会话号（追踪已随会话号搬过去）。
    let live = "real-1";

    // 旧一轮还有一条迟到的收场，不带任何来路标记，落在还没攒下任何产出的新一轮头上。
    let handles_before = h.handle_sends().len();
    h.push(
        live,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    h.tick().await;
    h.settle().await;
    let step = step_of(&h, &task);
    assert_eq!(step.status, StepStatus::Running, "迟到的旧收场不动步骤");
    assert!(!h.has_event("被系统中止"), "不写「被系统中止」");
    assert_eq!(h.handle_sends().len(), handles_before, "不另请主会话处置");

    // 新一轮照常跑、照常收场复核（出方案是分派者第 1 次调用，复核是第 2 次）。
    h.push(
        live,
        vec![
            text_event("按分派者的话做完了\nSTEP_RESULT: done"),
            complete_event(),
        ],
    );
    h.tick_now().await;
    h.dispatcher_reply(2, DONE).await;
    until(|| step_of(&h, &task).status == StepStatus::Completed).await;
    h.settle().await;
}

/// 步骤的记录是「已打断」、会话里其实还有一轮挂着（中止送出去了、收场还在路上）：
/// 这时推进不直接发新话——发了，运行时会先把那一轮停掉，它的收场又被记成「被系统中止」，
/// 又来请人。回执写明原因，时间线照实记；收场一到，推进照常。
#[tokio::test]
async fn an_advance_is_refused_while_the_step_still_has_a_round_running() {
    let h = Harness::new();
    let (task, step, key) = h.start_single(Tier::FullAuto).await;
    // 这一轮出过声：人打断，中止送出去，可它的收场还没到。
    ran_a_command(&h, &key);
    h.svc.interrupt_step(&step.id).await.unwrap();
    assert_eq!(step_of(&h, &task).status, StepStatus::Interrupted);

    let err = h
        .svc
        .advance_step(&step.id, "接着做", FollowUpSource::User)
        .await
        .unwrap_err();
    assert_eq!(err, "这一步还有一轮没停下来，等它收场再推进");
    assert_eq!(h.executor_sends().len(), 1, "运行时没收到第二条 prompt");
    until(|| h.has_event("步骤 1「干活」还有一轮没停下来，这句话没有发出去")).await;
    assert_eq!(
        step_of(&h, &task).status,
        StepStatus::Interrupted,
        "步骤状态没被碰"
    );
    h.settle().await;

    // 那一轮收场了：推进照常，作为新一轮发到同一会话。
    h.push(
        &key,
        vec![TapEvent::TurnComplete {
            end: TurnEnd::Aborted,
        }],
    );
    h.tick().await;
    h.settle().await;
    h.svc
        .advance_step(&step.id, "接着做", FollowUpSource::User)
        .await
        .unwrap();
    assert_eq!(step_of(&h, &task).status, StepStatus::Running);
    assert_eq!(h.executor_sends().len(), 2, "收场之后照常发新一轮");
}

/// 收场带的轮号对不上步骤此刻在跑的那一轮（这一步在旧收场处理之前又发过新一轮）：
/// 旧一轮的收场直接丢弃——不碰步骤状态、不写「被系统中止」、不请主会话。
#[tokio::test]
async fn a_settlement_of_a_superseded_round_is_discarded() {
    use crate::command_center::engine::TurnOutcome;
    let h = Harness::new();
    let (task, step, _key) = h.start_single(Tier::FullAuto).await;
    let current = h.svc.step_turn_seq(&step.id).expect("步骤有一轮在跑");
    assert!(current > 0, "分派者出方案的那一轮先领过号");
    let outcome = |turn_seq| TurnOutcome {
        end: TurnEnd::Aborted,
        turn_seq,
        text: "做了一半".into(),
        had_output: true,
        errors: Vec::new(),
        abort_requested: false,
        external_abort: None,
        step_result: None,
    };
    let lease = h.step(&task.id, "干活").lease_token.clone();
    // 旧一轮（号对不上）的收场：丢弃，什么都不发生。
    h.svc
        .clone()
        .handle_turn_end(step.id.clone(), lease.clone(), outcome(current - 1))
        .await;
    assert_eq!(
        step_of(&h, &task).status,
        StepStatus::Running,
        "旧收场被丢弃"
    );
    assert!(!h.has_event("被系统中止"));
    assert!(h.handle_sends().is_empty());
    // 这一轮自己的收场（号对得上）：照旧处理。
    h.svc
        .clone()
        .handle_turn_end(step.id.clone(), lease, outcome(current))
        .await;
    until(|| h.has_event("被系统中止：原因没有报上来")).await;
    h.settle().await;
}

/// 需求3 第 4 件-⑥（验收 7）：长而正常的命令在跑（整库测试、打包这类，静默过了配置
/// 阈值但在常规时长内）时，看护不标「疑似卡住」、不请主智能体；命令关了之后再静默超
/// 阈值，照旧报。
#[tokio::test]
async fn a_running_command_is_not_flagged_within_the_regular_duration() {
    let h = Harness::new();
    stuck_threshold_60(&h);
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    // 命令开着没关，静默 2 分钟（过了 60 秒阈值，在常规时长内）：不标、不请处置。
    h.push(
        &key,
        vec![TapEvent::ToolStart {
            name: "bash".into(),
        }],
    );
    h.clock.advance_secs(120);
    h.tick_now().await;
    let step = step_of(&h, &task);
    assert!(!step.suspected_stuck, "还在跑命令的不标疑似卡住");
    assert!(h.handle_sends().is_empty(), "不打扰主智能体");

    // 命令关了（跑完了），再静默 2 分钟：照旧标（真在等结果不动的照旧要人看）。
    h.push(
        &key,
        vec![TapEvent::ToolEnd {
            name: "bash".into(),
        }],
    );
    h.clock.advance_secs(120);
    h.tick_now().await;
    until(|| step_of(&h, &task).suspected_stuck).await;
}
