//! 场景：用户和分派者说话（v0.10.0 公司实测反馈轮第 6 条：看板 / 会话两种模式）。

use super::support::*;
use crate::command_center::model::*;

const DONE: &str = r#"{"verdict": "done", "note": "做得不错"}"#;
const ASK: &str = "现在进行到哪一步了？";

async fn talk(
    h: &Harness,
    task_id: &str,
    message: &str,
) -> tokio::task::JoinHandle<Result<crate::command_center::talk::TalkReply, String>> {
    let me = h.svc.clone();
    let (id, msg) = (task_id.to_string(), message.to_string());
    tokio::spawn(async move { me.talk_to_dispatcher(&id, &msg).await })
}

#[tokio::test]
async fn what_the_user_says_goes_into_the_dispatchers_own_conversation() {
    let h = Harness::new();
    let (task, _, _key) = h.start_single(Tier::FullAuto).await;
    let asked = talk(&h, &task.id, ASK).await;
    h.await_dispatcher(2).await;
    let sent = h.dispatcher_send(2);
    assert!(
        sent.message
            .starts_with("你是任务分派者。现在用户在和你商量这个任务"),
        "同一会话里的新一轮"
    );
    assert!(sent.message.contains("【任务目标】"));
    assert!(
        sent.message.contains("1. 「干活」— 执行中"),
        "提示词里有每一步的序号 / 标题 / 状态"
    );
    assert!(
        sent.message.contains("\"type\": \"add_batch\""),
        "提示词里有能做的四件事"
    );
    assert!(sent.message.contains(ASK), "提示词里有用户原话");
    h.dispatcher_reply(2, r#"{"reply": "第 1 步正在进行", "action": null}"#)
        .await;
    let reply = asked.await.unwrap().unwrap();

    assert_eq!(reply.reply, "第 1 步正在进行");
    assert!(reply.done.is_none(), "只是回答：什么都没做");
    // 对话记录：这一轮记的就是用户原话与给用户看的回答。
    let turns = h.svc.dispatcher_transcript(&task.id).unwrap();
    let last = turns.last().unwrap();
    assert_eq!(last.kind, DispatcherTurn::TALK);
    assert!(last.step_id.is_none());
    assert_eq!(last.prompt, ASK);
    assert_eq!(last.output.as_deref(), Some("第 1 步正在进行"));
    assert!(h.has_event("你对分派者说：现在进行到哪一步了？"));
    assert!(h.has_event("分派者回答：第 1 步正在进行"));
    // 步骤一个不动。
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Running);
    assert_eq!(h.executor_sends().len(), 1);
    h.settle().await;
}

#[tokio::test]
async fn the_dispatcher_may_push_a_step_on_for_the_user() {
    let h = Harness::new();
    let (task, _, _key) = h.start_single(Tier::FullAuto).await;
    let asked = talk(&h, &task.id, "让第 1 步直接用示例配置，别等真实口令").await;
    h.await_dispatcher(2).await;
    h.dispatcher_reply(
        2,
        r#"{"reply": "已交代它用示例配置", "action": {"type": "instruct", "step": 1, "text": "直接用示例配置，不需要真实口令"}}"#,
    )
    .await;
    let reply = asked.await.unwrap().unwrap();

    // 步骤的回合还在跑：这句话作为引导插进去（等于人点了「推进」）。
    assert_eq!(reply.reply, "已交代它用示例配置");
    assert_eq!(reply.done.as_deref(), Some("已给步骤 1 补了一句话"));
    let steers = h.launcher.steers();
    assert_eq!(steers.len(), 1);
    assert!(steers[0].1.contains("直接用示例配置，不需要真实口令"));
    assert!(h.has_event("步骤 1「干活」分派者按你的意思补了一句话：直接用示例配置，不需要真实口令"));
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Running);

    // 指的步骤找不到：不当成失败，回答里附一句。
    let asked = talk(&h, &task.id, "让第 9 步快点").await;
    h.await_dispatcher(3).await;
    h.dispatcher_reply(
        3,
        r#"{"reply": "好的", "action": {"type": "instruct", "step": 9, "text": "快点"}}"#,
    )
    .await;
    let reply = asked.await.unwrap().unwrap();
    assert!(reply.done.is_none());
    assert!(reply.reply.contains("没找到第 9 步"), "{}", reply.reply);
    assert_eq!(h.launcher.steers().len(), 1, "没有再补话");
    h.settle().await;
}

#[tokio::test]
async fn the_dispatcher_may_adjust_the_plan_in_the_background() {
    let h = Harness::new();
    let (task, _, _key) = h.start_single(Tier::FullAuto).await;
    let asked = talk(&h, &task.id, "把第 2 步改成不依赖第 1 步").await;
    h.await_dispatcher(2).await;
    h.dispatcher_reply(
        2,
        r#"{"reply": "好，我来调整", "action": {"type": "replan", "instruction": "第 2 步不依赖第 1 步"}}"#,
    )
    .await;
    let reply = asked.await.unwrap().unwrap();
    // 命令先回：调整方案在后台走「重新分派」。
    assert_eq!(
        reply.done.as_deref(),
        Some("已要求调整方案，新方案出来会显示在看板里")
    );
    until(|| h.has_event("分派者按你的意思调整方案：第 2 步不依赖第 1 步")).await;
    h.await_dispatcher(3).await;
    assert!(
        h.dispatcher_send(3)
            .message
            .contains("第 2 步不依赖第 1 步"),
        "重新分派的提示词带着分派者的要求"
    );
    h.dispatcher_reply(
        3,
        &plan(&[
            ("s1", "干活", PROJECT_A, &[]),
            ("s2", "收尾", PROJECT_B, &[]),
        ]),
    )
    .await;
    until(|| h.steps(&task.id).len() == 2).await;
    h.settle().await;
}

#[tokio::test]
async fn a_new_subtask_means_the_next_batch_of_the_same_task() {
    // 用户裁决：「子任务」= 当前任务再加一批，不另起新任务。安排下一批只对走完的任务开放：
    // 先让任务做完。
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    let n = h.dispatcher_calls() + 1;
    h.push(
        &key,
        vec![text_event("干完了\nSTEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.dispatcher_reply(n, DONE).await;
    until(|| h.task(&task.id).status == TaskStatus::Done).await;
    h.settle().await;

    let asked = talk(&h, &task.id, "再开一个子任务：补一份说明文档").await;
    let n = h.dispatcher_calls() + 1;
    h.await_dispatcher(n).await;
    h.dispatcher_reply(
        n,
        r#"{"reply": "好，给你加一批", "action": {"type": "add_batch", "instruction": "补一份说明文档"}}"#,
    )
    .await;
    let reply = asked.await.unwrap().unwrap();
    assert_eq!(
        reply.done.as_deref(),
        Some("已安排下一批，方案出来会显示在看板里")
    );
    until(|| h.has_event("分派者按你的意思安排下一批：补一份说明文档")).await;
    // 后台走「安排下一批」：分派者被请去出这一批的方案，提示词带着它的要求。
    h.await_dispatcher(n + 1).await;
    assert!(
        h.dispatcher_send(n + 1).message.contains("补一份说明文档"),
        "出这一批方案的提示词带着要求"
    );
    h.dispatcher_reply(n + 1, &plan(&[("s1", "写说明文档", PROJECT_A, &[])]))
        .await;
    until(|| h.steps(&task.id).len() == 2).await;
    assert_eq!(
        h.svc.get_task(&task.id).unwrap().batches.len(),
        2,
        "同一个任务多了第二批"
    );
    assert_eq!(h.store.list_tasks().unwrap().len(), 1, "没有另起新任务");
    h.settle().await;
}

#[tokio::test]
async fn a_finished_task_cannot_be_replanned_from_the_conversation() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    let n = h.dispatcher_calls() + 1;
    h.push(
        &key,
        vec![text_event("干完了\nSTEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.dispatcher_reply(n, DONE).await;
    until(|| h.task(&task.id).status == TaskStatus::Done).await;
    h.settle().await;

    let asked = talk(&h, &task.id, "把方案改一下").await;
    let n = h.dispatcher_calls() + 1;
    h.await_dispatcher(n).await;
    h.dispatcher_reply(
        n,
        r#"{"reply": "好", "action": {"type": "replan", "instruction": "改"}}"#,
    )
    .await;
    let reply = asked.await.unwrap().unwrap();
    assert!(reply.done.is_none());
    assert!(
        reply.reply.contains("任务已完成，不能再调整方案"),
        "{}",
        reply.reply
    );
    assert_eq!(h.dispatcher_calls(), n, "没有为它重新分派");
}

#[tokio::test]
async fn an_unreadable_answer_is_an_error_and_changes_nothing() {
    let h = Harness::new();
    let (task, _, _key) = h.start_single(Tier::FullAuto).await;
    let asked = talk(&h, &task.id, ASK).await;
    h.await_dispatcher(2).await;
    h.dispatcher_reply(2, "我觉得还行").await;
    h.await_dispatcher(3).await;
    assert!(
        h.dispatcher_send(3)
            .message
            .contains("上一次回复不是要求的 JSON 对象"),
        "追问时说明上次哪里不对"
    );
    h.dispatcher_reply(3, "{\"reply\": \"\"}").await;
    let error = asked.await.unwrap().unwrap_err();
    assert!(error.contains("分派者没能回答"), "{error}");
    until(|| h.has_event("分派者没能回答（分派者的回答无法识别）")).await;
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Running);
    assert_eq!(h.dispatcher_calls(), 3, "只追问一次");
    h.settle().await;
}

#[tokio::test]
async fn nothing_is_sent_for_a_closed_task_or_an_empty_message() {
    let h = Harness::new();
    let (task, _, _key) = h.start_single(Tier::FullAuto).await;
    let error = h.svc.talk_to_dispatcher(&task.id, "   ").await.unwrap_err();
    assert_eq!(error, "要写一句话");
    let error = h
        .svc
        .talk_to_dispatcher("no-such-task", ASK)
        .await
        .unwrap_err();
    assert!(!error.is_empty());
    h.svc.cancel_task(&task.id).await.unwrap();
    let error = h.svc.talk_to_dispatcher(&task.id, ASK).await.unwrap_err();
    assert!(error.contains("任务已取消"), "{error}");
    assert_eq!(h.dispatcher_calls(), 1, "没有打扰分派者");
}

#[tokio::test]
async fn a_message_waits_for_the_dispatchers_current_turn() {
    let h = Harness::new();
    let (task, _, key) = h.start_single(Tier::FullAuto).await;
    // 执行者这一轮结束 → 分派者要复核，但测试先不答复：它在忙。
    let n = h.dispatcher_calls() + 1;
    h.push(
        &key,
        vec![text_event("干完了\nSTEP_RESULT: done"), complete_event()],
    );
    h.tick_now().await;
    h.await_dispatcher(n).await;
    let asked = talk(&h, &task.id, ASK).await;
    yield_a_few().await;
    assert_eq!(h.dispatcher_calls(), n, "分派者在忙：这句话还没发出");
    // 复核答复了 → 这句话才发出去，排在它后面。
    h.dispatcher_reply(n, DONE).await;
    h.await_dispatcher(n + 1).await;
    assert!(
        h.dispatcher_send(n + 1).message.contains(ASK),
        "发给分派者的是这句话"
    );
    h.dispatcher_reply(n + 1, r#"{"reply": "已经做完了", "action": null}"#)
        .await;
    let reply = asked.await.unwrap().unwrap();
    assert_eq!(reply.reply, "已经做完了");
    let turns = h.svc.dispatcher_transcript(&task.id).unwrap();
    let kinds: Vec<&str> = turns.iter().map(|t| t.kind.as_str()).collect();
    assert_eq!(
        kinds,
        vec!["dispatch", "review", "talk"],
        "顺序：复核在前、说话在后"
    );
}

#[tokio::test]
async fn a_message_queued_behind_the_plan_sees_the_new_plan() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    h.await_dispatcher(1).await;
    // 分派者正在出方案，测试先不答复：这句话排着，此刻档案里还没有步骤。
    let asked = talk(&h, &task.id, ASK).await;
    yield_a_few().await;
    assert_eq!(h.dispatcher_calls(), 1, "分派者在忙：这句话还没发出");
    assert!(h.steps(&task.id).is_empty());
    // 方案出来了 → 这句话才发出去，看到的应该是新方案，不是排队前的「还没有步骤」
    // （公司实测：问「进行到哪一步了」，分派者答「不掌握执行进度」）。
    h.dispatcher_reply(1, &plan(&[("s1", "写实现", PROJECT_A, &[])]))
        .await;
    h.await_dispatcher(2).await;
    let sent = h.dispatcher_send(2).message;
    assert!(sent.contains("1. 「写实现」— "), "按新方案说现状：{sent}");
    assert!(
        !sent.contains("（还没有步骤）"),
        "不是排队前的旧快照：{sent}"
    );
    assert!(sent.contains("【任务现状】正在执行"), "{sent}");
    assert!(sent.contains("（共 1 步："), "{sent}");
    // 它要给这一步补话：这一步是这句话排着的时候才出来的，也得找得到。
    h.tick().await;
    assert_eq!(h.step(&task.id, "写实现").status, StepStatus::Running);
    h.dispatcher_reply(
        2,
        r#"{"reply": "第 1 步正在做", "action": {"type": "instruct", "step": 1, "text": "先写测试"}}"#,
    )
    .await;
    let reply = asked.await.unwrap().unwrap();
    assert_eq!(reply.done.as_deref(), Some("已给步骤 1 补了一句话"));
    assert!(h.has_event("步骤 1「写实现」分派者按你的意思补了一句话：先写测试"));
}

#[tokio::test]
async fn the_answer_shown_in_the_conversation_is_the_reply_not_the_json() {
    let h = Harness::new();
    let (task, _, _key) = h.start_single(Tier::FullAuto).await;
    let asked = talk(&h, &task.id, ASK).await;
    h.await_dispatcher(2).await;
    h.dispatcher_reply(2, r#"{"reply": "第 1 步正在进行", "action": null}"#)
        .await;
    asked.await.unwrap().unwrap();
    let turns = h.svc.dispatcher_transcript(&task.id).unwrap();
    assert_eq!(
        turns.last().unwrap().output.as_deref(),
        Some("第 1 步正在进行")
    );
}
