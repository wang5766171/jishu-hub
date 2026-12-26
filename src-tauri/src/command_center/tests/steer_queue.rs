//! 主会话里的话排队（v0.10.2 需求15 批次02，02 的 17.4 / E48）：
//! 引擎问着的那一轮活着时，人在主会话里「引导插话」不再直接转发给运行时（一转出去那一轮的
//! 收场就被搅了，引擎等的结果一直扣着直到超时）——排进按任务记的待发队列，那一轮收场时按
//! 「用户在主会话里说话」的正常路径送出去；任务取消时丢弃并记时间线；忙不忙可查。

use std::sync::{Arc, Mutex};

use super::support::*;
use crate::command_center::model::*;
use crate::command_center::service::LEAD_ENGINE_TURN_PREFIX;

const LEAD: &str = "01a22e2e-lead-4c6d-9f10-dddddddddddd";

/** 登记一个只记录不真发的发送办法，返回（记到的话 + 任务号，记到的路名，句柄）。 */
type RecordingSender =
    Box<dyn Fn(&str, crate::command_center::LeadMessageKind, &str) + Send + Sync>;
type Recorder = (
    Arc<Mutex<Vec<(String, String)>>>,
    Arc<Mutex<Vec<crate::command_center::LeadMessageKind>>>,
    RecordingSender,
);
fn recorder() -> Recorder {
    let seen: Arc<Mutex<Vec<(String, String)>>> = Arc::default();
    let kinds: Arc<Mutex<Vec<crate::command_center::LeadMessageKind>>> = Arc::default();
    let sink = seen.clone();
    let kind_sink = kinds.clone();
    (
        seen,
        kinds,
        Box::new(
            move |task_id: &str, kind: crate::command_center::LeadMessageKind, message: &str| {
                sink.lock()
                    .unwrap()
                    .push((task_id.to_string(), message.to_string()));
                kind_sink.lock().unwrap().push(kind);
            },
        ),
    )
}

async fn resolve_lead(h: &Harness, pending: &str, real: &str) {
    h.push(
        pending,
        vec![TapEvent::SessionResolved {
            native_id: real.to_string(),
        }],
    );
    h.tick_now().await;
    assert!(h.svc.is_tracked(real), "真实会话号也认得");
}

#[tokio::test]
async fn a_steer_during_a_live_engine_round_is_queued_and_flushed_after_it_settles() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    let pending = h.dispatcher_key(1).await;
    resolve_lead(&h, &pending, LEAD).await;
    assert_eq!(h.svc.waiting_ask(&task.id), Some((1, false)));
    // 忙不忙可查：引擎问着的那一轮活着（前端据此显示「正在出方案」，话已排队）。
    let busy = h.svc.lead_busy(&task.id);
    assert!(busy.busy, "{busy:?}");
    assert_eq!(busy.kind.as_deref(), Some("dispatch"), "{busy:?}");
    assert_eq!(busy.queued_messages, 0, "{busy:?}");
    // 人点了「引导」：不转发给运行时、排进待发队列，回执带可辨认的前缀。
    let err = h
        .svc
        .queue_lead_steer(LEAD, "先别跑测试，改成只跑构建")
        .expect("排上了要给回执");
    assert!(err.starts_with(LEAD_ENGINE_TURN_PREFIX), "{err}");
    let _ = h
        .svc
        .queue_lead_steer(LEAD, "顺便把报错贴我")
        .expect("第二句也排队");
    assert_eq!(h.svc.lead_busy(&task.id).queued_messages, 2);
    // 收场后要把队列里的话按「用户在主会话里说话」的正常路径送出去：登记一个记录用的发送办法。
    let (seen, _kinds, send) = recorder();
    h.svc.set_lead_message_sender(Arc::new(send));
    // 那一轮正常收场、交了方案：结果照常送到引擎（方案落了地），排队的两句话按先后送出。
    h.dispatcher_reply(1, &plan(&[("s1", "干活", PROJECT_A, &[])]))
        .await;
    assert_eq!(h.steps(&task.id).len(), 1, "那一轮的结果照常送到引擎");
    until(|| seen.lock().unwrap().len() == 2).await;
    let got = seen.lock().unwrap().clone();
    assert_eq!(got[0], (task.id.clone(), "先别跑测试，改成只跑构建".into()));
    assert_eq!(got[1], (task.id.clone(), "顺便把报错贴我".into()));
    // 队列空了，主会话闲着。
    let busy = h.svc.lead_busy(&task.id);
    assert!(!busy.busy && busy.queued_messages == 0, "{busy:?}");
    assert_eq!(h.svc.last_tick_error(), None);
}

#[tokio::test]
async fn the_queue_flushes_when_the_round_times_out_and_only_ends_late() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    let pending = h.dispatcher_key(1).await;
    resolve_lead(&h, &pending, LEAD).await;
    let _ = h
        .svc
        .queue_lead_steer(LEAD, "停下，先看看现在的代码")
        .expect("排队");
    let (seen, _kinds, send) = recorder();
    h.svc.set_lead_message_sender(Arc::new(send));
    // 引擎等到超时、不再等了（那一轮还在跑）：状态可查，排队的话还挂着。
    h.clock.advance_secs(600);
    h.tick_now().await;
    let busy = h.svc.lead_busy(&task.id);
    assert!(busy.busy, "{busy:?}");
    assert!(busy.timed_out, "已经超时：{busy:?}");
    assert_eq!(busy.queued_messages, 1, "{busy:?}");
    // 迟到的收场：排队的话照样送（人正等着回话）。
    h.push(
        &pending,
        vec![
            text_event("晚了"),
            TapEvent::TurnComplete {
                end: TurnEnd::Complete,
            },
        ],
    );
    h.tick_now().await;
    until(|| !seen.lock().unwrap().is_empty()).await;
    assert_eq!(
        seen.lock().unwrap()[0],
        (task.id.clone(), "停下，先看看现在的代码".into())
    );
}

#[tokio::test]
async fn cancelling_the_task_drops_queued_words_with_a_timeline_event() {
    let h = Harness::new();
    let task = h.create(Tier::FullAuto).await;
    let pending = h.dispatcher_key(1).await;
    resolve_lead(&h, &pending, LEAD).await;
    let _ = h
        .svc
        .queue_lead_steer(LEAD, "先别动，我想改需求")
        .expect("排队");
    let (seen, _kinds, send) = recorder();
    h.svc.set_lead_message_sender(Arc::new(send));
    h.svc.cancel_task(&task.id).await.unwrap();
    // 排队的话没有送出去，时间线记了为什么（档案库 + 发出去的事件都有）。
    assert!(seen.lock().unwrap().is_empty(), "取消后不送");
    let stored: Vec<String> = h
        .store
        .list_events(&task.id, None)
        .unwrap()
        .into_iter()
        .map(|e| e.text)
        .collect();
    let texts = stored.join(" | ");
    assert!(
        texts.contains("你在主会话里排队的这句话没有送出：先别动，我想改需求"),
        "{texts}"
    );
    assert!(
        h.has_event("你在主会话里排队的这句话没有送出"),
        "界面上也看得到"
    );
    let busy = h.svc.lead_busy(&task.id);
    assert!(!busy.busy && busy.queued_messages == 0, "{busy:?}");
}

#[tokio::test]
async fn a_steer_without_a_live_engine_round_is_forwarded_as_before() {
    let h = Harness::new();
    let (task, _step, _key) = h.start_single(Tier::FullAuto).await;
    let key = h.dispatcher_key(1).await;
    // 引擎没在问分派者：照旧转发给运行时。
    assert_eq!(h.svc.waiting_ask(&task.id), None);
    assert_eq!(h.svc.queue_lead_steer(&key, "接着说"), None);
    // 不是分派者的会话（普通会话、没听说过的会话号）更不用排队。
    assert_eq!(h.svc.queue_lead_steer("随便一个会话", "喂"), None);
}

#[test]
fn steer_chat_gates_the_leads_engine_round_before_the_runtime() {
    // 「引导插话」那条路也得先过排队判定（17.4 / E48）：以前它不拿发言权、直接转发给运行时，
    // 引擎问着的那一轮就这么被搅了。现在必须先问指挥台（排队判定），再轮到转发。
    let chat = include_str!("../../chat.rs");
    let command = chat
        .split("pub async fn steer_chat(")
        .nth(1)
        .and_then(|rest| rest.split("pub async fn").next())
        .expect("找到 steer_chat 命令");
    let gate = command
        .find("queue_lead_steer(")
        .expect("先过排队判定（不排队就搅了引擎那一轮）");
    let forward = command
        .find("acp.steer(")
        .expect("判定不拦的话照旧转发给运行时");
    assert!(gate < forward, "排队判定必须排在转发之前：{command}");
}
