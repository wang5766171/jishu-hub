//! 场景：任务里换人重做（对照 B01-CU-10、B01-CU-11）。
//!
//! 「重做这一步、换成 X」= 在步骤会话上切段：上一位执行者那一段收尾（执行历史只增不改）、加一段新执行者
//! （会话号先记待定）、登记新一段第一条发出的消息要带的内部提示词；引擎沿用交接时预先分配的临时键拉起，
//! 发送给新执行者、不往原来的会话里发。原生会话用一份假的存储代替（按「智能体 + 会话键」存消息）。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use super::support::*;
use crate::command_center::model::*;
use crate::command_center::plan_build::merge_replan;
use crate::command_center::prompts::PlannedStep;
use crate::session::{ContentBlock, Message};

const DONE: &str = r#"{"verdict": "done", "note": "做得不错"}"#;
/// 换成的执行者（建任务请求的可用智能体清单里有它）。
const B: &str = "other-agent";
const C: &str = "third-agent";

/// 假的原生会话：(智能体, 会话键) → 消息。
type Sessions = Arc<Mutex<HashMap<(String, String), Vec<Message>>>>;

fn msg(role: &str, text: &str) -> Message {
    Message {
        role: role.to_string(),
        content: vec![ContentBlock::Text {
            text: text.to_string(),
            tool_ids: Vec::new(),
        }],
        timestamp: Some(BASE_MS),
        unsent: None,
        provider: None,
        model: None,
        origin: None,
    }
}

fn put(sessions: &Sessions, agent: &str, key: &str, messages: Vec<Message>) {
    sessions
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert((agent.to_string(), key.to_string()), messages);
}

fn count(sessions: &Sessions, agent: &str, key: &str) -> usize {
    sessions
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&(agent.to_string(), key.to_string()))
        .map(Vec::len)
        .unwrap_or(0)
}

/// 给引擎装上交接要用的东西：临时目录里的聚合会话库 + 假的会话读取器 + 假的「原会话记录在哪」
/// （一个会话一个文件；还没发过消息的临时键答「没有」）。
fn install(
    h: &Harness,
) -> (
    Sessions,
    tempfile::TempDir,
    crate::session_handoff::HandoffStore,
) {
    let dir = tempfile::tempdir().expect("临时目录");
    let store = crate::session_handoff::HandoffStore::open(dir.path().join("session-handoffs.db"))
        .expect("打开聚合会话库");
    let sessions: Sessions = Arc::default();
    let for_read = Arc::clone(&sessions);
    h.svc
        .set_handoff_hooks(crate::command_center::handoff::HandoffHooks {
            store: store.clone(),
            read: Arc::new(move |agent_id, _encoded, session_key| {
                for_read
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .get(&(agent_id.to_string(), session_key.to_string()))
                    .cloned()
                    .ok_or_else(|| format!("没有这条会话：{agent_id} / {session_key}"))
            }),
            locate: Arc::new(|agent_id: &str, _encoded: &str, session_key: &str| {
                (!session_key.starts_with("pending-")).then(|| {
                    crate::agent::SessionRecordLocation::File(std::path::PathBuf::from(format!(
                        "D:/records/{agent_id}-{session_key}.jsonl"
                    )))
                })
            }),
            label: Arc::new(|agent_id| agent_id.to_string()),
        });
    (sessions, dir, store)
}

/// 执行者说做完了，等巡检把这一轮交给分派者复核；返回这次复核是分派者的第几次调用。
async fn finish_turn(h: &Harness, key: &str, text: &str) -> usize {
    let n = h.dispatcher_calls() + 1;
    h.push(key, vec![text_event(text), complete_event()]);
    h.tick_now().await;
    n
}

/// 执行者的临时键解析成真实会话号；巡检一次让引擎把它记到 `title` 这一步上。
async fn resolve(h: &Harness, task_id: &str, title: &str, pending_key: &str, native_id: &str) {
    h.push(
        pending_key,
        vec![TapEvent::SessionResolved {
            native_id: native_id.to_string(),
        }],
    );
    h.tick().await;
    assert_eq!(
        h.step(task_id, title).session_id.as_deref(),
        Some(native_id),
        "真实会话号应记到步骤上"
    );
}

/// B01-CU-10：步骤由 A 做完 → 换 B 重做 → 再换 C。三条执行记录对应会话里的三段、只增不改；
/// 步骤当前会话号是 C 那一段的（待定）；B、C 的消息都没发进 A 的会话。
#[tokio::test]
async fn b01_cu_10_redo_with_another_executor_switches_on_the_step_session() {
    let h = Harness::new();
    let (sessions, _dir, store) = install(&h);
    let (task, _step, key_a) = h.start_single(Tier::FullAuto).await;
    resolve(&h, &task.id, "干活", &key_a, "native-a").await;
    // A 的会话里是指令和它的回答。
    put(
        &sessions,
        EXECUTOR,
        "native-a",
        vec![
            msg("user", "执行：干活"),
            msg("assistant", "做完了，错误处理很粗"),
        ],
    );
    let n = finish_turn(&h, &key_a, "做完了\nSTEP_RESULT: done").await;
    h.dispatcher_reply(n, DONE).await;
    let done = h.step(&task.id, "干活");
    assert_eq!(done.status, StepStatus::Completed);
    assert_eq!(done.session_id.as_deref(), Some("native-a"));

    // 换的是现在的执行者：不算。
    let same = h.svc.redo_step(&done.id, EXECUTOR, "").await.unwrap_err();
    assert!(same.starts_with("SAME_EXECUTOR:"), "{same}");

    // 看板上「换执行者重做」选 B，写一句不满意的地方。确认之后紧接着巡检一次，这一步多半已经起跑了。
    let redone = h
        .svc
        .redo_step(&done.id, B, "错误处理太粗")
        .await
        .expect("换人重做");
    assert_eq!(redone.id, done.id, "还是这一步");
    assert!(
        matches!(redone.status, StepStatus::Queued | StepStatus::Running),
        "回到执行：{:?}",
        redone.status
    );
    assert_eq!(redone.agent_id.as_deref(), Some(B));
    assert_eq!(
        redone.session_id, None,
        "步骤的会话号从此指向 B 那一段（还没有会话号）"
    );
    // 上一轮的痕迹清掉：返工轮数、产出摘要都从零开始；尝试次数要么还是 0、要么已经记了这一次起跑。
    assert!(redone.attempt <= 1, "尝试次数：{}", redone.attempt);
    assert_eq!((redone.rework_rounds, redone.result_summary), (0, None));

    // 执行历史：A 那一段收尾（怎么收场的、产出摘要），只增不改；当前一段是 B（会话号待定）。
    let history = store.for_step(&done.id).unwrap().expect("聚合会话");
    assert_eq!(history.segments.len(), 2);
    let first = &history.segments[0];
    assert_eq!(
        (
            first.agent_id.as_str(),
            first.status.as_deref(),
            first.result_summary.as_deref()
        ),
        (EXECUTOR, Some("completed"), Some("做得不错"))
    );
    assert_eq!(
        (first.end_at, first.end_index),
        (Some(h.clock.now()), Some(2))
    );
    let segment_b = &history.segments[1];
    assert!(segment_b.pending && segment_b.handoff_pending);
    assert_eq!(segment_b.reason.as_deref(), Some("错误处理太粗"));
    let key_b = segment_b.session_key.clone();
    assert!(key_b.starts_with("pending-"));

    // 引擎起跑：发给 B、开新会话、沿用交接时预先分配的临时键——不往 A 的会话里发。
    until(|| h.executor_sends().len() == 2).await;
    let send = h.executor_sends().pop().expect("重做指令");
    assert_eq!(send.agent_id, B);
    assert_eq!(send.session_id, None, "不会往 A 的会话里发");
    assert_eq!(
        send.pending_key.as_deref(),
        Some(key_b.as_str()),
        "沿用交接时分配的临时键"
    );
    assert!(
        send.message.contains("【本步骤指令】\n执行：干活"),
        "{}",
        send.message
    );
    assert!(
        send.message
            .contains("用户对上一次执行不满意（错误处理太粗），这一步改由你重做"),
        "附注写明不满意的地方：{}",
        send.message
    );
    assert!(
        !send.message.contains("<JISHU-AGENT-HANDOFF>"),
        "引擎自己不拼那段内部提示词——它由发送入口在发出去的时候取走"
    );
    // 发送入口会取走登记着的内部提示词：任务目标、这一步的指令、不满意之处、A 回答的摘要、A 原会话记录的路径
    // （D16 乙：hub 不另抄全文，新执行者想看细节自己去读 A 的会话文件）。
    let block = store.take_handoff(B, &key_b).unwrap().expect("登记着");
    assert!(
        block.contains("【任务目标】\n给 alpha 项目补上登录功能"),
        "{block}"
    );
    assert!(block.contains("【这一步的指令】\n执行：干活"), "{block}");
    assert!(
        block.contains("【用户对上一次执行不满意的地方】\n错误处理太粗"),
        "{block}"
    );
    assert!(
        block.contains("- 做完了，错误处理很粗"),
        "A 回答的摘要：{block}"
    );
    assert!(
        block.contains(&format!(
            "- {EXECUTOR}：D:/records/{EXECUTOR}-native-a.jsonl（JSONL，每行一条记录）"
        )),
        "A 原会话记录的路径：{block}"
    );
    assert!(!block.contains("【会话记录文件】"), "不再另抄全文：{block}");
    assert_eq!(store.take_handoff(B, &key_b).unwrap(), None, "只挂这一条");
    // 时间线：谁把这一步改由谁重做、上一次是谁执行的。
    assert!(h.has_kind("step_redo_switched"));
    let line = h
        .texts()
        .into_iter()
        .find(|text| text.contains("改由「"))
        .expect("时间线");
    assert!(
        line.contains("你把") && line.contains("重做（第 2 次）") && line.contains("上一次由「"),
        "{line}"
    );
    assert!(line.contains("不满意的地方：错误处理太粗"), "{line}");
    // A 的会话没被碰。
    assert_eq!(count(&sessions, EXECUTOR, "native-a"), 2);

    // B 的真实会话号解析出来、做完；步骤的会话号是 B 那一段的。
    h.push(
        &key_b,
        vec![TapEvent::SessionResolved {
            native_id: "native-b".into(),
        }],
    );
    h.tick().await;
    assert_eq!(
        h.step(&task.id, "干活").session_id.as_deref(),
        Some("native-b")
    );
    put(
        &sessions,
        B,
        "native-b",
        vec![msg("user", "重做指令"), msg("assistant", "B 做完了")],
    );
    let n = finish_turn(&h, &key_b, "B 做完了\nSTEP_RESULT: done").await;
    h.dispatcher_reply(n, DONE).await;
    let done_b = h.step(&task.id, "干活");
    assert_eq!(done_b.status, StepStatus::Completed);
    assert_eq!(
        done_b.agent_id.as_deref(),
        Some(B),
        "之后的重试 / 返工都发给 B"
    );

    // 再换 C：第三条执行记录，只增不改。
    h.svc.redo_step(&done_b.id, C, "").await.expect("再换 C");
    until(|| h.executor_sends().len() == 3).await;
    let send = h.executor_sends().pop().expect("重做指令");
    assert_eq!(
        (send.agent_id.as_str(), send.session_id.as_deref()),
        (C, None)
    );
    let history = store.for_step(&done.id).unwrap().expect("聚合会话");
    let agents: Vec<&str> = history
        .segments
        .iter()
        .map(|s| s.agent_id.as_str())
        .collect();
    assert_eq!(agents, [EXECUTOR, B, C], "三条执行记录，按先后");
    assert_eq!(history.segments[1].status.as_deref(), Some("completed"));
    assert_eq!(
        history.segments[1].result_summary.as_deref(),
        Some("做得不错")
    );
    assert!(history.segments[2].pending);
    // A、B 的会话都没被别人写。
    assert_eq!(count(&sessions, EXECUTOR, "native-a"), 2);
    assert_eq!(count(&sessions, B, "native-b"), 2);
}

/// B01-CU-11：调整方案里已完成的 s1 标 redo + agent——s1 回到排队、执行者是所写的那个、指令带上不满意的地方；
/// 没标 redo 的步骤原样保留。真实会话还是 A 的那一条，没有被写。
#[tokio::test]
async fn b01_cu_11_plan_with_redo_reruns_the_finished_step_with_the_written_agent() {
    let h = Harness::new();
    let (sessions, _dir, store) = install(&h);
    let task = h.create(Tier::FullAuto).await;
    h.dispatch_plan(
        &task.id,
        &plan(&[
            ("s1", "干活", PROJECT_A, &[]),
            ("s2", "另一件", PROJECT_A, &[]),
        ]),
    )
    .await;
    h.tick().await;
    let k1 = h.step_key(&h.step(&task.id, "干活")).await;
    let k2 = h.step_key(&h.step(&task.id, "另一件")).await;
    resolve(&h, &task.id, "干活", &k1, "native-1").await;
    resolve(&h, &task.id, "另一件", &k2, "native-2").await;
    put(
        &sessions,
        EXECUTOR,
        "native-1",
        vec![msg("user", "执行：干活"), msg("assistant", "A 做完了")],
    );
    put(
        &sessions,
        EXECUTOR,
        "native-2",
        vec![msg("user", "执行：另一件"), msg("assistant", "做了一半")],
    );
    let n = finish_turn(&h, &k1, "A 做完了\nSTEP_RESULT: done").await;
    h.dispatcher_reply(n, DONE).await;
    // s2 没做完就停了（任务没走完，才能调整方案）。
    let s2 = h.step(&task.id, "另一件");
    h.svc.interrupt_step(&s2.id).await.expect("打断");
    assert_eq!(h.step(&task.id, "干活").status, StepStatus::Completed);
    let before = h.step(&task.id, "干活");

    let me = h.svc.clone();
    let task_id = task.id.clone();
    let replan = tokio::spawn(async move {
        me.replan_task(&task_id, "第 1 步换成 other-agent 重做，错误处理太粗")
            .await
    });
    let n = h.dispatcher_calls() + 1;
    h.await_dispatcher(n).await;
    // 主智能体出的方案：s1 标 redo、写 agent、指令带上不满意的地方；s2 原样留着。
    h.dispatcher_reply(
        n,
        r#"{"title": "登录功能", "steps": [
            {"id": "s1", "title": "干活", "instruction": "执行：干活，错误处理要细", "project": "D:/work/alpha", "depends_on": [], "agent": "other-agent", "redo": true},
            {"id": "s2", "title": "另一件", "instruction": "执行：另一件", "project": "D:/work/alpha", "depends_on": [], "agent": ""}
        ]}"#,
    )
    .await;
    replan.await.unwrap().expect("调整方案");

    let s1 = h.step(&task.id, "干活");
    assert_eq!(s1.id, before.id, "行还是这一行");
    assert_eq!(s1.agent_id.as_deref(), Some(B), "执行者是方案里写的那个");
    assert_eq!(
        s1.instruction, "执行：干活，错误处理要细",
        "指令带上不满意的地方"
    );
    assert_ne!(s1.status, StepStatus::Completed, "回到执行");
    assert_ne!(
        s1.session_id.as_deref(),
        Some("native-1"),
        "步骤的会话号不再指向 A 的会话"
    );
    let s2 = h.step(&task.id, "另一件");
    // v0.10.3 需求3：停住仍在方案里的按事实归位——重派回排队中，会话与执行者留着。
    assert_eq!(
        s2.status,
        StepStatus::Queued,
        "没标 redo 的停住步骤归位重派"
    );
    assert_eq!(s2.session_id.as_deref(), Some("native-2"));
    assert_eq!(s2.agent_id, None);

    // 巡检一次才起跑（方案落地本身不拉起步骤）：发给 B、开新会话、带交接时分配的临时键。
    h.tick().await;
    until(|| h.executor_sends().iter().any(|req| req.agent_id == B)).await;
    let send = h
        .executor_sends()
        .into_iter()
        .find(|req| req.agent_id == B)
        .expect("重做指令");
    assert_eq!(send.session_id, None);
    let history = store.for_step(&s1.id).unwrap().expect("登记了交接");
    assert_eq!(history.segments.len(), 2);
    assert_eq!(
        send.pending_key.as_deref(),
        Some(history.segments[1].session_key.as_str())
    );
    // 不满意的地方 = 用户这次调整方案时说的那句话（原样带进去）。
    assert!(
        send.message.contains("用户对上一次执行不满意（")
            && send.message.contains("错误处理太粗")
            && send.message.contains("这一步改由你重做"),
        "{}",
        send.message
    );
    assert!(
        send.message.contains("执行：干活，错误处理要细"),
        "{}",
        send.message
    );
    assert_eq!(count(&sessions, EXECUTOR, "native-1"), 2, "A 的会话没被写");
    assert_eq!(
        h.step(&task.id, "干活").session_id,
        None,
        "B 的会话号还没出来：步骤不指向任何旧会话"
    );
    // 时间线。
    assert!(h.has_kind("step_redo_switched"));
    assert!(h
        .texts()
        .iter()
        .any(|text| text.contains("主智能体按你的要求把") && text.contains("重做")));
    assert!(h
        .texts()
        .iter()
        .any(|text| text.contains("1 步换执行者重做")));
}

/// 看板上手快，前后点了两个执行者（v0.10.1 需求4 评审修复，D-P2-8）：只有一次算数。以前检查在事务外、
/// 写入是拿着读出来的旧行整行覆盖，后到的那个照样写得进去——时间线多一条、交接多登记一次，步骤真正的
/// 执行者和时间线对不上。
#[tokio::test]
async fn two_redos_at_once_only_one_of_them_counts() {
    let h = Harness::new();
    let (sessions, _dir, store) = install(&h);
    let (task, _step, key_a) = h.start_single(Tier::FullAuto).await;
    resolve(&h, &task.id, "干活", &key_a, "native-a").await;
    put(
        &sessions,
        EXECUTOR,
        "native-a",
        vec![msg("user", "执行：干活"), msg("assistant", "做完了")],
    );
    let n = finish_turn(
        &h,
        &key_a,
        "做完了
STEP_RESULT: done",
    )
    .await;
    h.dispatcher_reply(n, DONE).await;
    let done = h.step(&task.id, "干活");
    assert_eq!(done.status, StepStatus::Completed);

    let me = h.svc.clone();
    let (id_b, id_c) = (done.id.clone(), done.id.clone());
    let to_b = tokio::spawn({
        let me = me.clone();
        async move { me.redo_step(&id_b, B, "").await }
    });
    let to_c = tokio::spawn(async move { me.redo_step(&id_c, C, "").await });
    let (first, second) = (to_b.await.unwrap(), to_c.await.unwrap());
    // 一次成了；另一次被挡下，说清楚这一步此刻怎么了。
    let winner = match (&first, &second) {
        (Ok(_), Err(refused)) => {
            assert!(refused.contains("干活"), "{refused}");
            B
        }
        (Err(refused), Ok(_)) => {
            assert!(refused.contains("干活"), "{refused}");
            C
        }
        _ => panic!("两次重做只能成一次：{first:?} / {second:?}"),
    };

    // 时间线只有一条「改由谁重做」，交接只登记一次（A 那一段收尾 + 赢家那一段）。
    let lines = h
        .texts()
        .iter()
        .filter(|text| text.contains("改由「"))
        .count();
    assert_eq!(lines, 1, "{}", h.texts().join(" | "));
    let history = store.for_step(&done.id).unwrap().expect("聚合会话");
    assert_eq!(history.segments.len(), 2, "只登记一次交接");
    assert_eq!(history.segments[1].agent_id, winner);
    // 真正起跑的是赢的那一个（换人重做之后自己会巡检一次；输了的那个正好攥着巡检的锁时这一轮会被跳过，
    // 所以这里再巡检一次，不靠碰运气）。
    h.tick().await;
    assert_eq!(h.executor_sends().len(), 2, "只为赢家发了一份重做指令");
    assert_eq!(h.executor_sends()[1].agent_id, winner);
    let now = h.step(&task.id, "干活");
    assert!(
        matches!(
            now.status,
            StepStatus::Queued | StepStatus::Running | StepStatus::Completed
        ),
        "{:?}",
        now.status
    );
    assert_eq!(now.agent_id.as_deref(), Some(winner));
    assert_eq!(h.svc.last_tick_error(), None);
    // A 的会话没被碰。
    assert_eq!(count(&sessions, EXECUTOR, "native-a"), 2);
}

/// 重做和重试挤在一起（v0.10.1 需求4 评审修复第二条尾巴）：已打断的步骤两个检查都能过，
/// 后到的那个不许拿读出来的旧行把先到的刚写的那一行盖掉——和换人重做同一个办法（同一个
/// `BEGIN IMMEDIATE` 事务里照此刻的行检查并写），只有一次算数，赢家留下的行、时间线、交接
/// 互相说得通。
#[tokio::test]
async fn a_redo_and_a_retry_at_once_only_one_of_them_counts() {
    let h = Harness::new();
    let (sessions, _dir, store) = install(&h);
    let (task, _step, key_a) = h.start_single(Tier::FullAuto).await;
    resolve(&h, &task.id, "干活", &key_a, "native-a").await;
    put(
        &sessions,
        EXECUTOR,
        "native-a",
        vec![msg("user", "执行：干活"), msg("assistant", "做了一半")],
    );
    h.svc
        .interrupt_step(&h.step(&task.id, "干活").id)
        .await
        .expect("打断");
    let step = h.step(&task.id, "干活");
    assert_eq!(step.status, StepStatus::Interrupted);

    let me = h.svc.clone();
    let id = step.id.clone();
    let redo = tokio::spawn({
        let me = me.clone();
        let id = id.clone();
        async move { me.redo_step(&id, B, "").await }
    });
    let retry = tokio::spawn(async move { me.retry_step(&id).await });
    let (redone, retried) = (redo.await.unwrap(), retry.await.unwrap());
    // 一次成了；另一次被挡下，说清楚这一步此刻怎么了。
    enum Winner {
        Redo,
        Retry,
    }
    let winner = match (&redone, &retried) {
        (Ok(_), Err(refused)) => {
            assert!(
                refused.contains("只有失败、已打断或受阻的步骤可以重试"),
                "{refused}"
            );
            Winner::Redo
        }
        (Err(refused), Ok(_)) => {
            assert!(refused.contains("干活"), "{refused}");
            Winner::Retry
        }
        _ => panic!("重做和重试只能成一次：{redone:?} / {retried:?}"),
    };

    // 赢家留下的东西互相说得通：行、时间线、交接、重做指令是同一个版本的。
    let kinds = h.kinds();
    let requeues = kinds
        .iter()
        .filter(|kind| kind.as_str() == "step_requeued")
        .count();
    let redos = kinds
        .iter()
        .filter(|kind| kind.as_str() == "step_redo_switched")
        .count();
    h.tick().await;
    let now = h.step(&task.id, "干活");
    match winner {
        Winner::Redo => {
            assert_eq!((redos, requeues), (1, 0), "{}", h.texts().join(" | "));
            assert_eq!(now.agent_id.as_deref(), Some(B), "行是重做写下的那个执行者");
            assert_eq!(now.session_id, None, "旧会话不再归这一步");
            let history = store.for_step(&step.id).unwrap().expect("登记了交接");
            assert_eq!(history.segments.len(), 2, "只登记一次交接");
            assert_eq!(history.segments[1].agent_id, B);
            assert_eq!(h.executor_sends().len(), 2, "只为重做发一份指令");
            assert_eq!(h.executor_sends()[1].agent_id, B);
        }
        Winner::Retry => {
            assert_eq!((requeues, redos), (1, 0), "{}", h.texts().join(" | "));
            assert_eq!(now.agent_id, None, "行是重试写下的：执行者没动");
            assert_eq!(
                now.session_id.as_deref(),
                Some("native-a"),
                "重试接着原来的会话"
            );
            assert!(store.for_step(&step.id).unwrap().is_none(), "没有登记交接");
            assert_eq!(h.executor_sends().len(), 2, "只为重试发一份指令");
            assert_eq!(h.executor_sends()[1].agent_id, EXECUTOR);
        }
    }
    assert_eq!(h.svc.last_tick_error(), None);
    // A 的会话没被碰。
    assert_eq!(count(&sessions, EXECUTOR, "native-a"), 2);
}

/// 手快连点两次重试（v0.10.1 需求4 评审修复第二条尾巴）：只有一次算数——时间线一条
/// 「已重新排队」、只发一份重新执行的指令；输了的那个按这一步此刻的状态被挡下。
#[tokio::test]
async fn two_retries_at_once_only_one_of_them_counts() {
    let h = Harness::new();
    let (task, _step, _key_a) = h.start_single(Tier::FullAuto).await;
    h.svc
        .interrupt_step(&h.step(&task.id, "干活").id)
        .await
        .expect("打断");
    let step = h.step(&task.id, "干活");

    let me = h.svc.clone();
    let first = tokio::spawn({
        let me = me.clone();
        let id = step.id.clone();
        async move { me.retry_step(&id).await }
    });
    let second = tokio::spawn(async move { me.retry_step(&step.id).await });
    let (a, b) = (first.await.unwrap(), second.await.unwrap());
    let (ok, refused) = match (&a, &b) {
        (Ok(step), Err(refused)) => (step, refused),
        (Err(refused), Ok(step)) => (step, refused),
        _ => panic!("两次重试只能成一次：{a:?} / {b:?}"),
    };
    assert!(
        refused.contains("只有失败、已打断或受阻的步骤可以重试"),
        "{refused}"
    );
    assert!(
        ok.status == StepStatus::Ready || ok.status == StepStatus::Running,
        "{:?}",
        ok.status
    );

    // 时间线只有一条「已重新排队」。
    let lines = h
        .texts()
        .iter()
        .filter(|text| text.contains("已重新排队"))
        .count();
    assert_eq!(lines, 1, "{}", h.texts().join(" | "));
    // 真正起跑的只有一次（赢家的巡检可能被输家的锁挡掉，这里再巡检一次，不靠碰运气）。
    h.tick().await;
    assert_eq!(
        h.executor_sends().len(),
        2,
        "只为赢的那一次发一份重新执行的指令"
    );
    assert_eq!(h.svc.last_tick_error(), None);
}

fn planned(id: &str, agent: Option<&str>, redo: bool) -> PlannedStep {
    PlannedStep {
        id: id.to_string(),
        title: format!("步骤 {id}"),
        instruction: "做".to_string(),
        project_path: PROJECT_A.to_string(),
        depends_on: Vec::new(),
        agent_id: agent.map(str::to_string),
        role: None,
        source: crate::command_center::agent_dataset::DispatchSource::Recommended,
        redo,
        restart: false,
        worktree: WorktreeUse::None,
        session: prompts_session(),
        provider: None,
        model: None,
    }
}

/// 本文件的用例都不写 `session`（v0.10.3 需求10 的字段）。
fn prompts_session() -> crate::command_center::reply_parse::SessionPlan {
    crate::command_center::reply_parse::SessionPlan::NotWritten
}

fn existing(id: &str, status: StepStatus, agent: Option<&str>, session: Option<&str>) -> Step {
    let mut step = sample_step(id, "t1", status);
    step.agent_id = agent.map(str::to_string);
    step.session_id = session.map(str::to_string);
    step
}

/// 方案合并（纯计算）：只有「已完成 + 标了 redo」才重做；标了 redo 但还没做完的按普通改写；
/// 没标 redo 的已完成步骤原样保留；同一个执行者重做时接着原来的会话。
#[test]
fn merge_only_redoes_finished_steps_marked_redo() {
    let now = BASE_MS;
    let steps = vec![
        existing("t1-s1", StepStatus::Completed, None, Some("native-1")),
        existing("t1-s2", StepStatus::Completed, Some(B), Some("native-2")),
        existing("t1-s3", StepStatus::Queued, None, None),
        existing("t1-s4", StepStatus::Running, None, Some("pending-4")),
    ];
    let ids: Vec<String> = steps.iter().map(|s| s.id.clone()).collect();
    let plan = vec![
        planned("s1", Some(B), true),
        planned("s2", None, true),
        planned("s3", None, true),
        planned("s4", None, false),
    ];
    let merged = merge_replan("t1", &steps, &plan, &steps, &ids, 5, now);
    assert_eq!(
        merged.redone.len(),
        2,
        "s1、s2 重做；s3 没做完不算重做、s4 没标"
    );
    let (before, after) = &merged.redone[0];
    assert_eq!(before.id, "t1-s1");
    assert_eq!(
        (
            after.status,
            after.agent_id.as_deref(),
            after.session_id.as_deref()
        ),
        (StepStatus::Queued, Some(B), None)
    );
    assert_eq!((after.attempt, after.rework_rounds), (0, 0));
    // s2 方案里没写 agent：沿用原来的（T4），还是同一个执行者——接着它原来的会话。
    let (before, after) = &merged.redone[1];
    assert_eq!(before.id, "t1-s2");
    assert_eq!(
        (after.agent_id.as_deref(), after.session_id.as_deref()),
        (Some(B), Some("native-2"))
    );
    // s3（还没开始）按普通改写走，不算重做；s4（执行中，方案里写的内容与行上不同、没标 restart）
    // 默认不打断——新内容记在行上（2026-12-26 批次06），状态不动、不进中止名单。
    // v0.10.2 需求15（02 第 4 条第 6 点）：改写是原地更新——没有新插入的行，旧行也不删。
    assert_eq!(merged.insert.len(), 0, "没有新增的步骤");
    assert_eq!(merged.update.len(), 2, "s3 原地改写、s4 在跑续跑记新内容");
    assert_eq!(merged.update[0].id, "t1-s3", "行还是这一行");
    assert_eq!(merged.update[0].status, StepStatus::Queued);
    assert_eq!(merged.update[1].id, "t1-s4");
    assert_eq!(
        merged.update[1].status,
        StepStatus::Running,
        "在跑的状态不动"
    );
    assert!(merged.abort_running.is_empty(), "没标 restart 不中止");
    assert!(
        !merged
            .delete
            .iter()
            .any(|id| id == "t1-s1" || id == "t1-s2" || id == "t1-s3"),
        "改写与重做的旧行不删"
    );
}

// ── v0.10.2 需求15（02 第 7 节）：重出方案的简写 ──────────────────────────

/// 只写 `{"id": "s3"}` 的一步按当前方案展开成完整的一步（02 第 7 节）：标题、内容、项目、
/// 执行者都取当前那一行；依赖从真实步骤号换回方案 id（考卷上写的就是方案 id）。改了的、
/// 新增的、不在当前方案里的简写不展开；标了 redo 的不算简写（那是显式动作）。
#[test]
fn shorthand_steps_expand_from_the_current_plan() {
    use crate::command_center::plan_build::expand_kept_steps;
    use crate::command_center::reply_parse::{PlanDoc, PlanStep};

    let bare = |id: &str| PlanStep {
        id: id.to_string(),
        ..Default::default()
    };
    let mut current_s2 = existing("t1-s2", StepStatus::Queued, Some(B), None);
    current_s2.title = "写测试".into();
    current_s2.instruction = "照接口写测试".into();
    current_s2.project_path = PROJECT_B.into();
    current_s2.depends_on = vec!["t1-s1".into()];
    // 第 2 批的步骤：方案 id 带批次前缀（`t1-b2-s3` → `s3`），批号也跟着写。
    let mut current_s3 = existing("t1-b2-s3", StepStatus::Queued, None, None);
    current_s3.batch_no = 2;
    current_s3.title = "写文档".into();
    current_s3.depends_on = vec!["t1-s2".into()];
    let current = vec![
        existing("t1-s1", StepStatus::Queued, None, None),
        current_s2,
        current_s3,
    ];

    let mut doc = PlanDoc {
        title: Some("登录".into()),
        steps: vec![
            bare("s1"),
            bare("s2"),
            bare("s3"),
            // 改了的写全：不动。
            PlanStep {
                id: "s4".into(),
                title: "部署".into(),
                instruction: "发版".into(),
                project: PROJECT_A.into(),
                ..Default::default()
            },
            // 不在当前方案里的简写：不展开（后面的校验会以「要给这一步写个标题」拦下）。
            bare("ghost"),
            // 标了 redo 的不算简写。
            PlanStep {
                id: "s3".into(),
                redo: true,
                ..Default::default()
            },
        ],
    };
    // 写完整行 id 的简写也展开（2026-12-26 批次06：以前引擎报「缺少标题」）。
    doc.steps.push(PlanStep {
        id: "t1-s2".into(),
        ..Default::default()
    });
    let expanded = expand_kept_steps(&mut doc, &current, &current, "t1");
    assert_eq!(
        expanded, 4,
        "s1 / s2 / s3 三步简写展开，完整行 id 的那条也展开"
    );

    let steps = &doc.steps;
    let s2 = &steps[1];
    assert_eq!(
        (s2.title.as_str(), s2.instruction.as_str()),
        ("写测试", "照接口写测试")
    );
    assert_eq!(s2.project, PROJECT_B, "项目取当前那一行");
    assert_eq!(s2.agent.as_deref(), Some(B), "执行者取当前那一行");
    // 依赖写回方案里该写的写法（批次06）：这个用例的 s1 在第 1 批、s3 在第 2 批，前面批次的行写完整 id
    // （真实任务里【当前方案】只有最新批次，依赖落到前面批次时同样写完整 id）。
    assert_eq!(
        s2.depends_on,
        vec!["t1-s1".to_string()],
        "前面批次的依赖写完整 id"
    );
    assert!(!s2.redo);
    // 批次前缀剥掉：s3 的简写也认得出，依赖换成方案 id。
    let s3 = &steps[2];
    assert_eq!(s3.title, "写文档");
    assert_eq!(s3.depends_on, vec!["t1-s2".to_string()], "同上");
    // 写全的、认不出的、标 redo 的：一个字段都不动。
    assert_eq!(steps[3].title, "部署");
    assert_eq!(steps[4].instruction, "", "不在方案里的简写不展开");
    assert_eq!(steps[5].title, "", "标 redo 的不算简写");
    assert!(steps[5].redo);
    // 完整行 id 的简写：展开成那一行，id 改成方案 id（后面的校验、落地对号都在同一个空间里算）。
    assert_eq!(steps[6].id, "s2");
    assert_eq!(
        (steps[6].title.as_str(), steps[6].instruction.as_str()),
        ("写测试", "照接口写测试")
    );
}

// ── v0.10.3 需求3：调整方案逐步对比，只动内容变了的步骤 ──────────

/// 带自定义标题 / 指令的方案步骤（内容比对用例用）。
fn planned_content(id: &str, title: &str, instruction: &str) -> PlannedStep {
    PlannedStep {
        id: id.to_string(),
        title: title.to_string(),
        instruction: instruction.to_string(),
        ..planned(id, None, false)
    }
}

/// 在跑的步骤，内容固定（比对基线）。
fn running_step(id: &str, title: &str, instruction: &str) -> Step {
    let mut step = existing(id, StepStatus::Running, None, Some("native-1"));
    step.title = title.to_string();
    step.instruction = instruction.to_string();
    step
}

/// 第 1 件（验收 1）：正在执行、内容没变的步骤，新方案里换了 id 也认得出是同一步——
/// 原样保留继续跑，不再「标跳过 + 拆掉重建」（12-20 夜的事故）。
#[test]
fn replan_keeps_running_steps_whose_content_is_unchanged_even_under_new_ids() {
    let now = BASE_MS;
    let running = running_step("t1-s7", "集成各步产出", "把各步的提交合进集成分支");
    let steps = vec![
        existing("t1-s1", StepStatus::Completed, None, None),
        running,
    ];
    let ids: Vec<String> = steps.iter().map(|s| s.id.clone()).collect();
    // 新方案把这一步写成了 s10：内容与在跑的那一步一字不差。
    let plan = vec![
        planned_content("s1", "步骤 s1", "做"),
        planned_content("s10", "集成各步产出", "把各步的提交合进集成分支"),
    ];
    let merged = merge_replan("t1", &steps, &plan, &steps, &ids, 5, now);
    assert!(
        merged.skipped.is_empty() && merged.skipped_running.is_empty(),
        "在跑且内容没变的步骤不标跳过、不中止：{:?}",
        merged.skipped
    );
    assert!(merged.insert.is_empty(), "不拆掉重建：{:?}", merged.insert);
    assert!(
        merged.update.is_empty(),
        "内容没变就原地不动：{:?}",
        merged.update
    );
}

/// 第 1 件（验收 1 后半；2026-12-26 批次06 改口径）：正在执行的步骤**标了 `restart`** 的才停下来重来——
/// 行还是这一行，带新内容回到排队中，中止名单里记着它（落地后引擎去中止那一轮）。没标的默认续跑
/// （`replan_keeps_a_running_step_running_when_its_content_changed_without_restart`）。
#[test]
fn replan_stops_and_redoes_running_steps_whose_content_changed() {
    let now = BASE_MS;
    let mut running = running_step("t1-s7", "集成各步产出", "把各步的提交合进集成分支");
    running.attempt = 1;
    running.started_at = Some(now);
    let steps = vec![
        existing("t1-s1", StepStatus::Completed, None, None),
        running,
    ];
    let ids: Vec<String> = steps.iter().map(|s| s.id.clone()).collect();
    let mut restart = planned_content("s7", "集成各步产出", "合并后跑一遍整库测试再收尾");
    restart.restart = true;
    let plan = vec![planned_content("s1", "步骤 s1", "做"), restart];
    let merged = merge_replan("t1", &steps, &plan, &steps, &ids, 5, now);
    assert!(
        merged.skipped.is_empty(),
        "内容变了的不是跳过：{:?}",
        merged.skipped
    );
    assert!(
        merged
            .events
            .iter()
            .any(|e| e.kind == "steps_restarted_by_replan" && e.text.contains("restart")),
        "时间线写明是标了 restart 才停下重来：{:?}",
        merged.events
    );
    assert!(
        merged.abort_running.iter().any(|id| id == "t1-s7"),
        "在跑且内容变了的要中止那一轮：{:?}",
        merged.abort_running
    );
    let redone = merged
        .redispatch
        .iter()
        .find(|step| step.id == "t1-s7")
        .expect("这一行还在");
    assert_eq!(redone.status, StepStatus::Queued, "带新内容回排队中");
    assert_eq!(redone.instruction, "合并后跑一遍整库测试再收尾");
    assert_eq!(redone.attempt, 0, "重来就是新一轮：尝试次数清零");
    assert_eq!(
        redone.session_id.as_deref(),
        Some("native-1"),
        "会话跟着步骤走"
    );
}

/// 需求3 的补充（12-23 用后反馈）：处置有了结论之后受阻 / 停住的步骤必须有终态去向——
/// 调整方案落地时按事实归位：仍在方案里的重派回排队中，不再被永远挂着「受阻 / 停住」。
#[test]
fn replan_redispatches_blocked_and_interrupted_steps_kept_in_the_plan() {
    let now = BASE_MS;
    let mut blocked = existing("t1-s3", StepStatus::Blocked, None, None);
    blocked.attention = Attention::Blocked;
    let mut interrupted = existing("t1-s4", StepStatus::Interrupted, None, None);
    interrupted.instruction = "旧指令".to_string();
    let steps = vec![blocked, interrupted];
    let ids: Vec<String> = steps.iter().map(|s| s.id.clone()).collect();
    let plan = vec![
        planned_content("s3", "步骤 s3", "做"),
        planned_content("s4", "步骤 s4", "照新的口径重做"),
    ];
    let merged = merge_replan("t1", &steps, &plan, &steps, &ids, 5, now);
    let s3 = merged
        .redispatch
        .iter()
        .find(|step| step.id == "t1-s3")
        .expect("受阻仍在方案里 → 重派");
    assert_eq!(s3.status, StepStatus::Queued, "受阻的归位是重派回排队中");
    assert_eq!(s3.attention, Attention::None);
    let s4 = merged
        .redispatch
        .iter()
        .find(|step| step.id == "t1-s4")
        .expect("停住的仍在方案里 → 重派");
    assert_eq!(s4.status, StepStatus::Queued);
    assert_eq!(s4.instruction, "照新的口径重做", "带新内容重派");
    assert!(merged.skipped.is_empty(), "{:?}", merged.skipped);
}

/// 已暂缓的步骤不再被新方案包含：跳过（原来会被留在「已暂缓」永远没人清）。
#[test]
fn replan_skips_paused_steps_that_the_plan_drops() {
    let now = BASE_MS;
    let steps = vec![existing("t1-s9", StepStatus::Paused, None, None)];
    let ids: Vec<String> = steps.iter().map(|s| s.id.clone()).collect();
    let plan = vec![planned_content("s1", "步骤 s1", "做")];
    let merged = merge_replan("t1", &steps, &plan, &steps, &ids, 5, now);
    assert!(
        merged.skipped.iter().any(|step| step.id == "t1-s9"),
        "不做的暂缓步骤按跳过收口：{:?}",
        merged.skipped
    );
}

/// 补话跟着步骤走（验收 2）：新方案换了 id、内容没变的步骤认成同一步——人指定过的
/// 执行者、沿用的会话都留在这一行上，不因重建而丢。
#[test]
fn replan_adopts_rows_with_their_manual_executor_and_session() {
    let now = BASE_MS;
    let mut queued = existing("t1-s2", StepStatus::Queued, Some(B), Some("native-2"));
    queued.title = "写部署文档".to_string();
    queued.instruction = "按模板写".to_string();
    let steps = vec![queued];
    let ids: Vec<String> = steps.iter().map(|s| s.id.clone()).collect();
    let mut plan = planned_content("s9", "写部署文档", "按模板写");
    plan.agent_id = None;
    let merged = merge_replan("t1", &steps, &[plan], &steps, &ids, 5, now);
    assert!(
        merged.insert.is_empty(),
        "认成同一步，不新插：{:?}",
        merged.insert
    );
    assert!(merged.delete.is_empty(), "旧行不删：{:?}", merged.delete);
    assert!(
        merged.update.is_empty(),
        "内容没变不用改写：{:?}",
        merged.update
    );
}

// ── 2026-12-24 批次02 反馈：调整方案里步骤的 model / provider ──

/// 带模型的方案步骤（模型用例用）。
fn planned_with_model(id: &str, provider: Option<&str>, model: Option<&str>) -> PlannedStep {
    PlannedStep {
        provider: provider.map(str::to_string),
        model: model.map(str::to_string),
        ..planned_content(id, "集成各步产出", "把各步的提交合进集成分支")
    }
}

/// 方案写了模型的才算改：没写沿用行上已有的、写了且不同才改行（T4 同款）；
/// 只改了模型的行也在 executor_changes 里（事件在落地处合成）。
#[test]
fn replan_rewrites_a_step_model_only_when_written() {
    let now = BASE_MS;
    let mut queued = existing("t1-s1", StepStatus::Queued, None, None);
    queued.title = "集成各步产出".to_string();
    queued.instruction = "把各步的提交合进集成分支".to_string();
    queued.provider = Some("zhipu".to_string());
    queued.model = Some("glm-5.3-flash".to_string());
    let steps = vec![queued];
    let ids: Vec<String> = steps.iter().map(|s| s.id.clone()).collect();
    // 没写模型：沿用行上已有的，行不动。
    let merged = merge_replan(
        "t1",
        &steps,
        &[planned_with_model("s1", None, None)],
        &steps,
        &ids,
        3,
        now,
    );
    assert!(
        merged.update.is_empty(),
        "没写模型 = 沿用，行不动：{:?}",
        merged.update
    );
    assert!(merged.executor_changes.is_empty());
    // 写了且相同：也不动。
    let merged = merge_replan(
        "t1",
        &steps,
        &[planned_with_model(
            "s1",
            Some("zhipu"),
            Some("glm-5.3-flash"),
        )],
        &steps,
        &ids,
        3,
        now,
    );
    assert!(
        merged.update.is_empty(),
        "写了且相同 = 不动：{:?}",
        merged.update
    );
    // 写了且不同：改行，executor_changes 带着改之前的模型。
    let merged = merge_replan(
        "t1",
        &steps,
        &[planned_with_model("s1", Some("zhipu"), Some("glm-5.4"))],
        &steps,
        &ids,
        3,
        now,
    );
    assert_eq!(merged.update.len(), 1);
    let model = merged.update[0].own_model_ref().expect("新模型落到行上");
    assert_eq!(
        (model.provider.as_str(), model.model.as_str()),
        ("zhipu", "glm-5.4")
    );
    assert_eq!(
        merged.executor_changes.len(),
        1,
        "只改了模型的也在变更名单里"
    );
    assert_eq!(
        merged.executor_changes[0].1, None,
        "执行者没动（改之前的 = 原先没有指定）"
    );
    assert_eq!(
        merged.executor_changes[0]
            .2
            .as_ref()
            .and_then(|m| Some(m.model.as_str())),
        Some("glm-5.3-flash"),
        "改之前的模型带着，时间线据此写「由 … 改 …」的那一半"
    );
}

/// 在跑的步骤写了不同模型 = 内容变了：没标 restart 不打断、新模型记在行上（下次派发生效）；标了 restart
/// 才停下重来（回来按新模型跑）；写了相同模型 = 没变，继续跑。
#[test]
fn replan_stops_a_running_step_only_when_its_model_actually_changed() {
    let now = BASE_MS;
    let mut running = running_step("t1-s7", "集成各步产出", "把各步的提交合进集成分支");
    running.provider = Some("zhipu".to_string());
    running.model = Some("glm-5.3-flash".to_string());
    let steps = vec![running];
    // 写了相同模型：内容没变，原样保留继续跑。
    let merged = merge_replan(
        "t1",
        &steps,
        &[planned_with_model(
            "s7",
            Some("zhipu"),
            Some("glm-5.3-flash"),
        )],
        &steps,
        &steps.iter().map(|s| s.id.clone()).collect::<Vec<_>>(),
        3,
        now,
    );
    assert!(
        merged.abort_running.is_empty() && merged.redispatch.is_empty(),
        "写了相同模型不算内容变了：{:?}",
        merged.abort_running
    );
    // 写了不同模型、没标 restart：不打断，新模型记在行上、状态不动。
    let merged = merge_replan(
        "t1",
        &steps,
        &[planned_with_model("s7", Some("zhipu"), Some("glm-5.4"))],
        &steps,
        &steps.iter().map(|s| s.id.clone()).collect::<Vec<_>>(),
        3,
        now,
    );
    assert!(merged.abort_running.is_empty() && merged.redispatch.is_empty());
    let row = merged
        .update
        .iter()
        .find(|u| u.id == "t1-s7")
        .expect("新模型记在行上");
    assert_eq!(row.status, StepStatus::Running);
    assert_eq!(row.own_model_ref().map(|m| m.model), Some("glm-5.4".into()));
    // 标了 restart：停下重来，行带新模型回排队中。
    let mut restart = planned_with_model("s7", Some("zhipu"), Some("glm-5.4"));
    restart.restart = true;
    let merged = merge_replan(
        "t1",
        &steps,
        &[restart],
        &steps,
        &steps.iter().map(|s| s.id.clone()).collect::<Vec<_>>(),
        3,
        now,
    );
    assert!(
        merged.abort_running.iter().any(|id| id == "t1-s7"),
        "标了 restart 的在跑步骤换了模型要停下来重来：{:?}",
        merged.abort_running
    );
    let redone = merged
        .redispatch
        .iter()
        .find(|step| step.id == "t1-s7")
        .expect("行还是这一行");
    let model = redone.own_model_ref().expect("新模型跟着行走");
    assert_eq!(model.model, "glm-5.4");
}

/// 时间线的写法（）：只改模型记「模型用 …」一条；执行者与模型都变合一条。
#[test]
fn replan_model_events_compose_with_executor_changes() {
    use crate::command_center::plan_build::replan_landing;
    let now = BASE_MS;
    let task = sample_task("t1", TaskStatus::Active);
    // 只改模型：单独一条 step_model_set。
    let mut queued = existing("t1-s1", StepStatus::Queued, None, None);
    queued.title = "集成各步产出".to_string();
    queued.instruction = "把各步的提交合进集成分支".to_string();
    let steps = vec![queued];
    let ids: Vec<String> = steps.iter().map(|s| s.id.clone()).collect();
    let plan = vec![planned_with_model("s1", Some("zhipu"), Some("glm-5.4"))];
    let landed = replan_landing(&task, &steps, &plan, None, now, &|id| id.to_string()).unwrap();
    let model_events: Vec<_> = landed
        .events
        .iter()
        .filter(|e| e.text.contains("模型用"))
        .collect();
    assert_eq!(
        model_events.len(),
        1,
        "只有一条「模型用 …」：{:?}",
        landed
            .events
            .iter()
            .map(|e| e.text.clone())
            .collect::<Vec<_>>()
    );
    assert_eq!(model_events[0].kind, "step_model_set");
    assert!(
        model_events[0].text.contains("模型用「zhipu · glm-5.4」"),
        "{}",
        model_events[0].text
    );
    assert!(
        !model_events[0].text.contains("执行者"),
        "没换执行者的不写执行者句：{}",
        model_events[0].text
    );
    // 执行者与模型都变：合一条（执行者句 + 「，模型用 …」），不写两条。
    let steps = vec![existing("t1-s1", StepStatus::Queued, None, None)];
    let ids: Vec<String> = steps.iter().map(|s| s.id.clone()).collect();
    let mut plan = planned_with_model("s1", Some("zhipu"), Some("glm-5.4"));
    plan.title = "换个标题".to_string();
    plan.agent_id = Some("other-agent".to_string());
    let landed = replan_landing(&task, &steps, &[plan], None, now, &|id| id.to_string()).unwrap();
    let changed: Vec<_> = landed
        .events
        .iter()
        .filter(|e| e.text.contains("执行者由") || e.text.contains("模型用"))
        .collect();
    assert_eq!(
        changed.len(),
        1,
        "合一条，不写两条：{:?}",
        landed
            .events
            .iter()
            .map(|e| e.text.clone())
            .collect::<Vec<_>>()
    );
    assert!(changed[0].text.contains("执行者由"), "{}", changed[0].text);
    assert!(
        changed[0].text.contains("，模型用「zhipu · glm-5.4」"),
        "{}",
        changed[0].text
    );
    assert_eq!(changed[0].kind, "step_agent_changed");
}

// ── 2026-12-26 批次06 反馈：调整方案落地的对号与影响面 ─────────────────────

/// (a) 对号认完整 id（验收 1）：分派者照【当前方案】抄回去的是完整行 id（`t1-s5`），指令文字
/// 稍有出入也不该被当成新步骤重建、旧的在跑行被标跳过——对回那一行，在跑的默认续跑
/// （内容记在行上，见下一组用例）。带批次前缀的方案 id（`b2-s5`）也对得上。
#[test]
fn replan_matches_steps_written_with_their_full_row_id() {
    let now = BASE_MS;
    let running = running_step("t1-s5", "集成各步产出", "把各步的提交合进集成分支");
    let steps = vec![
        existing("t1-s1", StepStatus::Completed, None, None),
        running,
    ];
    let ids: Vec<String> = steps.iter().map(|s| s.id.clone()).collect();
    let plan = vec![
        planned_content("s1", "步骤 s1", "做"),
        planned_content(
            "t1-s5",
            "集成各步产出",
            "把各步的提交合进集成分支（合并后跑一遍整库测试）",
        ),
    ];
    let merged = merge_replan("t1", &steps, &plan, &steps, &ids, 5, now);
    assert!(
        merged.insert.is_empty(),
        "写完整行 id 的步骤对回那一行，不当新步骤重建：{:?}",
        merged.insert
    );
    assert!(
        merged.skipped.is_empty() && merged.skipped_running.is_empty(),
        "旧的在跑行不标跳过：{:?}",
        merged.skipped
    );
    assert!(
        merged.abort_running.is_empty(),
        "没标 restart 的在跑步骤不打断：{:?}",
        merged.abort_running
    );
    let row = merged
        .update
        .iter()
        .find(|u| u.id == "t1-s5")
        .expect("内容有出入：记在行上");
    assert_eq!(row.status, StepStatus::Running, "状态不动");
    assert!(
        row.instruction.contains("整库测试"),
        "新内容写进行里：{}",
        row.instruction
    );

    // 第 2 批的步骤：方案 id 带批次前缀，照抄 `b2-s5` 也对得上。
    let mut batch2 = running_step("t1-b2-s5", "写文档", "照模板写文档");
    batch2.batch_no = 2;
    batch2.position = 5;
    let steps = vec![batch2];
    let ids: Vec<String> = steps.iter().map(|s| s.id.clone()).collect();
    let plan = vec![planned_content(
        "b2-s5",
        "写文档",
        "照模板写文档（加上部署一节）",
    )];
    let merged = merge_replan("t1", &steps, &plan, &steps, &ids, 6, now);
    assert!(merged.insert.is_empty(), "{:?}", merged.insert);
    assert!(merged.skipped.is_empty(), "{:?}", merged.skipped);
    assert!(
        merged
            .update
            .iter()
            .any(|u| u.id == "t1-b2-s5" && u.status == StepStatus::Running),
        "对回第 2 批的那一行、状态不动：{:?}",
        merged.update
    );
}

/// (b) 在跑的默认续跑（验收 3）：在跑的步骤内容变了、没标 restart → 不打断——状态 / 租约 /
/// 会话号 / 起跑时间都不动，行上的标题 / 指令 / 依赖按新方案更新，不进中止名单。
#[test]
fn replan_keeps_a_running_step_running_when_its_content_changed_without_restart() {
    let now = BASE_MS;
    let mut running = running_step("t1-s7", "集成各步产出", "把各步的提交合进集成分支");
    running.attempt = 2;
    running.started_at = Some(now - 10);
    running.lease_token = Some("lease-7".into());
    running.lease_owner = Some("owner".into());
    let steps = vec![
        existing("t1-s1", StepStatus::Completed, None, None),
        running,
    ];
    let ids: Vec<String> = steps.iter().map(|s| s.id.clone()).collect();
    let plan = vec![
        planned_content("s1", "步骤 s1", "做"),
        planned_content("s7", "集成各步产出", "合并后跑一遍整库测试再收尾"),
    ];
    let merged = merge_replan("t1", &steps, &plan, &steps, &ids, 5, now);
    assert!(
        merged.abort_running.is_empty(),
        "没标 restart 就不打断：{:?}",
        merged.abort_running
    );
    assert!(
        merged.redispatch.is_empty(),
        "不回排队中：{:?}",
        merged.redispatch
    );
    assert!(merged.skipped.is_empty(), "{:?}", merged.skipped);
    let row = merged
        .update
        .iter()
        .find(|u| u.id == "t1-s7")
        .expect("新内容记在行上");
    assert_eq!(row.status, StepStatus::Running);
    assert_eq!(row.lease_token.as_deref(), Some("lease-7"), "租约不动");
    assert_eq!(row.session_id.as_deref(), Some("native-1"), "会话号不动");
    assert_eq!(row.started_at, Some(now - 10), "起跑时间不动");
    assert_eq!(row.attempt, 2, "尝试次数不动");
    assert_eq!(row.instruction, "合并后跑一遍整库测试再收尾");
}

/// (a) 对不上整份退回并点名（验收 2）：方案里一条依赖既不是本方案里的 id、也对不上任务里已有的一步 →
/// `check_replan_refs` 报「步骤「s9」依赖的「s3」对不上任务里的任何一步」；落地事务里 `replan_landing`
/// 先查后并，什么都不算。以前 `real_id_of` 对不上静默变空串、收口步骤带着空依赖落库。
#[test]
fn replan_refs_that_match_nothing_reject_the_whole_plan_by_name() {
    use crate::command_center::plan_build::{check_replan_refs, replan_landing};
    let now = BASE_MS;
    let steps = vec![
        existing("t1-s1", StepStatus::Completed, None, None),
        running_step("t1-s5", "集成各步产出", "把各步的提交合进集成分支"),
    ];
    // s9 依赖 s3：s3 既不在方案里，任务里也没有。
    let mut orphan = planned_content("s9", "收口", "收口");
    orphan.depends_on = vec!["s3".into()];
    let plan = vec![
        planned_content("s5", "集成各步产出", "把各步的提交合进集成分支"),
        orphan,
    ];
    let reason = check_replan_refs("t1", &steps, &steps, &plan).unwrap_err();
    assert!(
        reason.contains("步骤「s9」依赖的「s3」对不上任务里的任何一步"),
        "{reason}"
    );
    let task = sample_task("t1", TaskStatus::Active);
    let reason = replan_landing(&task, &steps, &plan, None, now, &|id| id.to_string())
        .err()
        .expect("落地事务里同样退回，什么都不算");
    assert!(reason.contains("s3"), "{reason}");
    // 对得上的：方案里的 id、已有步骤的方案 id、前面批次的完整 id 都认。
    let mut ok = planned_content("s9", "收口", "收口");
    ok.depends_on = vec!["s1".into(), "s5".into()];
    assert!(check_replan_refs(
        "t1",
        &steps,
        &steps,
        &[
            planned_content("s5", "集成各步产出", "把各步的提交合进集成分支"),
            ok
        ]
    )
    .is_ok());
}

/// (b) 影响面四个计数（验收 5；代定 E(需求3)-11）：1 在跑标 restart + 1 在跑被丢弃 + 1 新建 + 1 停着归位 +
/// 1 排队改写 → 停掉 2 / 新建 1 / 跳过 1 / 原地改 2；名单按序号排、带「第 N 步「标题」」；N = 0 的方案写「不停掉」。
#[test]
fn replan_impact_counts_stops_new_skips_and_rewrites() {
    use crate::command_center::plan_build::replan_impact;
    let now = BASE_MS;
    let mut restart_me = running_step("t1-s1", "集成各步产出", "把各步的提交合进集成分支");
    restart_me.position = 1;
    let mut dropped = running_step("t1-s2", "写测试", "补测试");
    dropped.position = 2;
    let mut blocked = existing("t1-s3", StepStatus::Blocked, None, None);
    blocked.title = "写文档".into();
    blocked.instruction = "照模板写".into();
    blocked.position = 3;
    let mut queued = existing("t1-s4", StepStatus::Queued, None, None);
    queued.title = "部署".into();
    queued.instruction = "发版".into();
    queued.position = 4;
    let steps = vec![restart_me, dropped, blocked, queued];
    let mut restart = planned_content("s1", "集成各步产出", "合并后跑一遍整库测试再收尾");
    restart.restart = true;
    let plan = vec![
        restart,
        planned_content("s3", "写文档", "照模板写（加部署一节）"),
        planned_content("s4", "部署", "发版到预发"),
        planned_content("s9", "收口", "收口"),
    ];
    let impact = replan_impact("t1", &steps, &plan, now);
    assert_eq!(
        impact.stop_running,
        vec![
            "第 1 步「集成各步产出」".to_string(),
            "第 2 步「写测试」".to_string()
        ],
        "标 restart 的 + 被丢弃的，按序号排"
    );
    assert_eq!((impact.new, impact.skipped, impact.rewritten), (1, 1, 2));
    assert_eq!(
        impact.summary(),
        "将停掉 2 个在跑的步骤（第 1 步「集成各步产出」、第 2 步「写测试」）、新建 1 个、跳过 1 个、原地改 2 个"
    );
    // 在跑的都留着（没标 restart）：不停掉任何在跑的步骤。
    let plan = vec![
        planned_content("s1", "集成各步产出", "把各步的提交合进集成分支"),
        planned_content("s2", "写测试", "补测试"),
    ];
    let impact = replan_impact("t1", &steps, &plan, now);
    assert!(impact.stop_running.is_empty());
    assert!(impact.summary().starts_with("不停掉任何在跑的步骤、"));
}

/// (b) 在跑、内容有出入、没标 restart 的时间线（验收 3 后半）：`steps_kept_running_by_replan` 一条，
/// 摘要写「N 步在跑续跑」；被丢弃的在跑步骤在 `steps_skipped_by_replan` 里点名「正在执行，已停掉」。
#[test]
fn replan_events_name_kept_running_and_dropped_running_steps() {
    use crate::command_center::plan_build::replan_landing;
    let now = BASE_MS;
    let task = sample_task("t1", TaskStatus::Active);
    let mut first = running_step("t1-s6", "集成各步产出", "把各步的提交合进集成分支");
    first.position = 1;
    let mut second = running_step("t1-s7", "写测试", "补测试");
    second.position = 2;
    let steps = vec![first, second];
    let plan = vec![planned_content(
        "s6",
        "集成各步产出",
        "把各步的提交合进集成分支（合并后跑一遍整库测试）",
    )];
    let landed = replan_landing(&task, &steps, &plan, None, now, &|id| id.to_string()).unwrap();
    let kept = landed
        .events
        .iter()
        .find(|e| e.kind == "steps_kept_running_by_replan")
        .expect("在跑续跑记一条");
    assert!(
        kept.text.contains("第 1 步「集成各步产出」"),
        "{}",
        kept.text
    );
    assert!(kept.text.contains("没标 restart"), "{}", kept.text);
    let skipped = landed
        .events
        .iter()
        .find(|e| e.kind == "steps_skipped_by_replan")
        .expect("被丢弃的在跑步骤按跳过收口");
    assert!(
        skipped
            .text
            .contains("第 2 步「写测试」正在执行，已停掉——已有产出保留"),
        "{}",
        skipped.text
    );
    let applied = landed
        .events
        .iter()
        .find(|e| e.kind == "replan_applied")
        .unwrap();
    assert!(applied.text.contains("1 步在跑续跑"), "{}", applied.text);
    assert_eq!(landed.skipped_running, vec!["t1-s7".to_string()]);
    assert!(
        landed.abort_running.is_empty(),
        "没标 restart 的不进中止名单"
    );
}
