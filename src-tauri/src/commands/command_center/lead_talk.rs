//! 主会话（分派者会话）的发言权与话排队（v0.10.2 需求15 批次02 收尾拆出）：人在主会话里说话 /
//! 引导的排队判定、排队的话怎么送，都挂在应用状态上。
//! v0.10.1 需求4 L5 拆 `commands/command_center.rs` 时这几样留在门面（当时还小）；批次02 的
//! 「话排队」把它们撑过了门面的行数上限，照同一规矩搬进子模块——只搬位置、不改逻辑，
//! 调用方（`chat.rs` 等）经门面的再导出照旧 `crate::commands::command_center::<名字>` 取用。

use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use super::{blocking, service, service_of, CommandCenterState};
use crate::agent::normalized::NormalizedEvent;
use crate::command_center::{HubTurn, HubTurnEndedEvent, LeadMessageKind};

/// 机枢代送的回合开始（v0.10.3 需求2 批次07）：接入层拿到发言权、话就要送出去的那一刻发。
/// 载荷见 [`HubTurnStartedEvent`]。为什么不靠 `agent-event`：那一串是按「页面正好开着这条会话、
/// 正好是这家智能体」才有人收——2026-12-26 08:37 完成汇报那一轮，页面在别的会话上，整串事件落地即丢，
/// 回来看到的是 07:38 的旧缓存（应用日志：07:38:23 之后到 08:47 没有一次整读）。这条事件不认页面、不认智能体，应用级监听。
pub(crate) const HUB_TURN_STARTED_EVENT: &str = "hub-turn-started";

/// 机枢代送的回合结束（同一批的 `agent-event` 里带了这一轮的收场，或话没发出去）。载荷见 [`HubTurnEndedEvent`]。
pub(crate) const HUB_TURN_ENDED_EVENT: &str = "hub-turn-ended";

/// 开始事件的载荷：跨端 snake_case，前端 `features/session-kernel/kernel/hub-turns.ts` 镜像。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct HubTurnStartedEvent {
    #[serde(flatten)]
    pub turn: HubTurn,
}

/// 这一批事件里有没有机枢代送回合的收场：有就取走登记、交出结束事件（v0.10.3 需求2 批次07）。
/// 装在事件门外层（`commands::command_center::setup`）：门里先把收场交给引擎（发言权还回去），这里才
/// 发结束事件——门只改内存、没有 app。没登记的会话（人自己说话、引擎问）→ 空。只改内存。
pub(crate) fn hub_turn_end_announcements(
    svc: &crate::command_center::CommandCenterService,
    events: &[NormalizedEvent],
    session_key: &str,
) -> Vec<HubTurnEndedEvent> {
    if !events
        .iter()
        .any(|event| matches!(event, NormalizedEvent::TurnComplete { .. }))
    {
        return Vec::new();
    }
    svc.hub_turn_ended_by_turn_complete(session_key)
        .into_iter()
        .collect()
}

/// 人往分派者的会话里发话（只有 `send_message` 命令调用——人在会话页里说话；引擎自己发起的
/// 回合走 `chat::send_message_as`，不经这里，v0.10.0 公司实测反馈轮装包后第二轮反馈）：
/// 这条会话若属于某个任务，返回要附在消息后面的说明块，并由引擎替这一轮拿着那个任务的发言权、
/// 直到分派者答完——引擎正问着分派者时人的话排在它那一轮后面；分派者答人的时候引擎也排在后面。
/// 不是分派者的会话 → `None`。
pub(crate) async fn begin_lead_turn(
    app: &AppHandle,
    session_id: Option<&str>,
) -> Option<crate::command_center::LeadTurnStarted> {
    let cc = app.try_state::<CommandCenterState>()?;
    let service = service(&cc).ok()?;
    let session_id = session_id?;
    service.begin_lead_turn(session_id).await
}

/// 主会话注入记忆该看哪些项目——记忆集合（v0.10.3 需求12 批次02 反馈 / 批次03）：发送本体在分派者目录的
/// 会话上问一次（`chat::send_turn`）——主会话按任务涉及的项目取记忆（范围所选 ∪ 步骤所在），不按它
/// 自己跑的分派者目录。引擎那条路与人在主会话说话都经发送本体，所以这里不区分谁发的。指挥台没起来 /
/// 不是主会话 → 空，照旧。
pub(crate) async fn lead_memory_projects(app: &AppHandle, session_key: &str) -> Vec<String> {
    match service_of(app) {
        Some(service) => service.lead_memory_projects_for(session_key).await,
        None => Vec::new(),
    }
}

/// 用户答了主会话上一张提问卡（`chat::respond_chat_interaction` 答复写回进行中的那一轮之后调，
/// v0.10.3 需求2 后半，走查修复 B1）：在册的分派者轮次记下「问过且答了」——人工审核档的处置
/// 据此决定按答复执行还是只记建议。指挥台没起来 / 不是在册的分派者会话 / 不是这一轮出的卡 → 什么都不做。
pub(crate) fn note_lead_interaction_answered(
    app: &AppHandle,
    session_key: &str,
    request_key: &str,
) {
    if let Some(service) = service_of(app) {
        service.note_interaction_answered(session_key, request_key);
    }
}

/// 人的那一轮没发出去：把发言权还回去。
pub(crate) fn release_lead_turn(app: &AppHandle, task_id: &str) {
    let Some(cc) = app.try_state::<CommandCenterState>() else {
        return;
    };
    let _ = service(&cc).map(|s| s.release_lead_turn(task_id));
}

/// 引导插话的排队判定（`chat::steer_chat` 调，v0.10.2 需求15 批次02）：这条会话是分派者的、
/// 而且引擎问着的那一轮还活着 → 排进待发队列，返回带 `[lead_engine_turn]` 前缀的回执；别的情况
/// `None`（照旧转发给运行时）。指挥台没起来 → `None`。
pub(crate) fn queue_lead_steer(
    app: &AppHandle,
    session_key: &str,
    message: &str,
) -> Option<String> {
    service_of(app).and_then(|s| s.queue_lead_steer(session_key, message))
}

/// 把一句在主会话里排队的话按「用户在主会话里说话」的正常路径送出去（02 的 17.4 / E48）：
/// 等那个任务的发言权（引擎那一轮已经收场；真还有别的轮次占着就排在它后面）、附任务现状块，
/// 走会话发送的本体——和人在会话页里发话同一条链。任务不在了（刚被取消 / 删除：取消时已把
/// 排队的话记进时间线）或话没发出去：不送、还发言权，只记日志。
///
/// v0.10.3 需求2 批次07：这是机枢代送回合（完成汇报 / 停下转告 / 排队话 / 交回重试）的唯一出口——
/// 拿到发言权那一刻登记这一轮、发 `hub-turn-started`（界面据此接流、给简报气泡画「机枢」角标）；
/// 这一轮的收场过门时由事件门外层发 `hub-turn-ended`（页面没接着流的补读一次）；话没发出去就
/// 自己发一条 `send_failed` 的结束（界面把开始事件起的流撤掉）。日志按仓库的日志规矩：开始 / 结束各一行，带会话号、
/// 回合号、路名。
pub(crate) async fn deliver_queued_lead_message(
    app: &AppHandle,
    task_id: &str,
    kind: LeadMessageKind,
    message: &str,
) -> Result<(), String> {
    let Some(service) = service_of(app) else {
        return Ok(());
    };
    let task = blocking({
        let service = service.clone();
        let task_id = task_id.to_string();
        move || service.task_of(&task_id)
    })
    .await?;
    let Some(session_id) = task.dispatcher_session_id.clone() else {
        return Ok(());
    };
    // 等发言权（先过「请主会话」的全局名额，v0.10.3 需求2 并入第 6 件：完成汇报 / 停下转告 /
    // 排队的话都是请主会话做事，和引擎的问共用同一道闸；名额跟发言权拴在一起，主智能体答完
    // 才还）：引擎那一轮已经收场，这里通常立刻拿到；拿不到就排在占着的轮次后面（同人的规矩）。
    let Some(started) = service.begin_lead_turn_gated(&session_id).await else {
        return Ok(());
    };
    let turn = service.begin_hub_turn(&session_id, &started.task_id, kind);
    log::info!(
        "[command-center] 代送回合开始：会话 {session_id} #{} 路 {}（hub-turn-started）",
        turn.turn_no,
        kind.as_str()
    );
    let _ = app.emit(
        HUB_TURN_STARTED_EVENT,
        HubTurnStartedEvent { turn: turn.clone() },
    );
    let project_path = service.lead_workspace().project_path;
    let state = app.state::<Mutex<crate::AppState>>();
    let sent = crate::chat::send_message_as(
        app.clone(),
        state,
        task.dispatcher_agent_id.clone(),
        project_path,
        Some(session_id.clone()),
        message.to_string(),
        None,
        None,
        &started.block,
        // 分派者的会话在 hub 自己的目录里跑，不进工作树。
        None,
    )
    .await;
    if let Err(error) = sent {
        service.release_lead_turn(&started.task_id);
        // 话没发出去：这一轮不存在。登记取走、发一条 send_failed 的结束（界面把开始事件起的流撤掉）。
        if let Some(ended) = service.cancel_hub_turn(&session_id) {
            log::info!(
                "[command-center] 代送回合结束：会话 {session_id} 回合 #{} 路 {} → send_failed（{error}）",
                ended.turn.turn_no,
                ended.turn.kind.as_str()
            );
            let _ = app.emit(HUB_TURN_ENDED_EVENT, ended);
        }
    }
    Ok(())
}
