//! 会话侧要问指挥台的几样：主智能体（分派者）的会话在哪儿、这条会话属于哪个任务 / 哪一步、出方案轮次那条分隔线的标题。
//! 发言权那几样（`begin_lead_turn` 等）是应用状态上的事，在 `lead_talk.rs`。
//!
//! v0.10.1 需求4 L5：从 `commands/command_center.rs` 拆出，只搬位置、不改逻辑。命令名、入参、返回都不变；
//! `lib.rs` 里的注册路径（`commands::command_center::<命令名>`）照旧——门面原样再导出。

use std::sync::Arc;

use tauri::{AppHandle, Manager};

use super::{blocking, registry_of, service, CommandCenterState};
use crate::command_center::{LeadBusy, LeadInfo, StepInfo, TaskContextInfo};
use crate::session::Message;

/// 这个任务的主会话忙不忙（v0.10.2 需求15 批次02，02 的 17.4 / E48）：引擎问着的那一轮还活着时，
/// 人在主会话里发的话会排队——前端用这个只读状态显示「正在出方案 / 调整方案，你的话已排队」。
/// 只读内存，不碰档案库。指挥台没起来 → 一律答不忙。
#[tauri::command]
pub(crate) async fn command_center_lead_busy(
    cc: tauri::State<'_, CommandCenterState>,
    task_id: String,
) -> Result<LeadBusy, String> {
    let service = service(&cc)?;
    Ok(service.lead_busy(&task_id))
}

/// 界面接上一个跑到一半的分派者会话时问：这一轮是给人看的出方案轮次吗；是就回那条「正在出方案」分隔线的
/// 标题，不是回空。事件门只在头一批事件过门时发一次分隔线，页面晚一步挂上来就错过了——所以接流时自己问一次补上。
/// 判据与事件门同源（`CommandCenterService::plan_turn_title`）。
#[tauri::command]
pub(crate) async fn command_center_plan_turn_title(
    app: AppHandle,
    session_id: String,
) -> Option<String> {
    app.try_state::<CommandCenterState>()
        .and_then(|state| state.service.clone())
        .and_then(|service| service.plan_turn_title(&session_id))
        .map(str::to_string)
}

/// 分派者会话所在的目录（v0.10.0 需求2 装包后第八轮反馈第 3 条：指挥台的发起页就是常规会话页的输入框，
/// 任务还没建时它要知道分派者的会话在哪个目录）。
#[tauri::command]
pub(crate) async fn command_center_lead_workspace(
    cc: tauri::State<'_, CommandCenterState>,
) -> Result<crate::command_center::talk::LeadWorkspace, String> {
    let service = service(&cc)?;
    blocking(move || Ok(service.lead_workspace())).await
}

/// 这个任务的分派者（主智能体）的会话在哪儿（v0.10.0 公司实测反馈轮装包后第二轮反馈：右栏的
/// 「会话」页签用常规会话页看它）：会话号、它所在的目录（hub 自己的目录，不在任何项目下）、
/// 跑它的智能体。顺带把这条会话登记进指挥台的追踪。
#[tauri::command]
pub(crate) async fn command_center_lead_session(
    cc: tauri::State<'_, CommandCenterState>,
    task_id: String,
) -> Result<crate::command_center::talk::LeadSessionInfo, String> {
    let service = service(&cc)?;
    blocking(move || service.lead_session_info(&task_id)).await
}

#[tauri::command]
pub(crate) async fn command_center_step_for_session(
    cc: tauri::State<'_, CommandCenterState>,
    session_id: String,
) -> Result<Option<StepInfo>, String> {
    let service = service(&cc)?;
    blocking(move || service.step_for_session(&session_id)).await
}

/// 某个会话是不是某个任务的主会话（分派者的会话）；是 → 那个任务和它的全部步骤。
/// 会话页侧边任务面板用：先问会话属于哪一步，不是任何一步再问这里。
#[tauri::command]
pub(crate) async fn command_center_lead_task_for_session(
    cc: tauri::State<'_, CommandCenterState>,
    session_id: String,
) -> Result<Option<LeadInfo>, String> {
    let service = service(&cc)?;
    blocking(move || service.lead_task_for_session(&session_id)).await
}

/// 这条会话是不是任务会话（v0.10.2 需求15 批次04，D19）：会话页的访问权限按钮问它——任务模式
/// （发起页 / 主会话 / 步骤会话）下选项里没有「只读模式」、只读档下按钮显示的是完全访问。判定口径
/// 与发送入口、审批链同一个（`CommandCenterService::is_task_session`）。
#[tauri::command]
pub(crate) async fn command_center_task_context(
    cc: tauri::State<'_, CommandCenterState>,
    project_path: String,
    session_id: String,
) -> Result<TaskContextInfo, String> {
    let service = service(&cc)?;
    blocking(move || {
        Ok(TaskContextInfo {
            is_task_session: service.is_task_session(&project_path, &session_id),
        })
    })
    .await
}

/// 一步执行者会话的完整正文（v0.10.3 需求13 批次05：会话页待办面板把任务步骤当子智能体列，
/// 点开在右侧侧栏只读看它的会话——任务指挥台的步骤是引擎拉起的常规会话，不是 pi-subagents
/// 的子会话，待办面板从消息流里认不出它们，经指挥台按步骤号读）。返回与 `get_session_messages`
/// 同形的 `Message[]`，前端照常规会话页同一套画法渲染。读法与界面上打开步骤会话、看板的产物
/// 查询同一条：跑这一步的智能体 + 按步骤项目路径换算的编码名 + 接得上的会话号；步骤还没有
/// 会话号（或只是临时号）如实报错。跑动期间前端按节奏轮询，这里每次整份读（解析有缓存）。
#[tauri::command]
pub(crate) async fn command_center_step_session_messages(
    app: AppHandle,
    cc: tauri::State<'_, CommandCenterState>,
    step_id: String,
) -> Result<Vec<Message>, String> {
    let service = service(&cc)?;
    let registry = registry_of(&app)?;
    let key = blocking({
        let service = Arc::clone(&service);
        let step_id = step_id.clone();
        move || service.step_session_read_key(&step_id)
    })
    .await?;
    blocking(move || {
        let started = std::time::Instant::now();
        let messages = registry
            .require_agent(&key.agent_id)?
            .get_session_messages(&key.session_id, &key.encoded)?;
        // 时序锚点 + 关键数据（任务号、步骤号、会话号、条数、耗时；不打正文）。
        log::info!(
            "[command-center] 步骤会话正文：task={} step={step_id} session={} messages={} took={}ms",
            key.task_id,
            key.session_id,
            messages.len(),
            started.elapsed().as_millis()
        );
        Ok(messages)
    })
    .await
}

/// 读主会话消息时要的三样档案数据（是不是主会话 / 落过地的方案 / 往来记录），
/// 一次进阻塞线程池查齐（走查修复 B13：原先 `is_lead_session` / `adopted_plans` /
/// `task_interactions` 三个同步 SQLite 读散在异步工作线程上——读正文早进了
/// 阻塞池，这三样漏在外面，量大了会拖住别的异步活）。指挥台没起来 →
/// 「不是主会话、两份都空」。
pub(crate) async fn lead_projection_materials_off_thread(
    cc: &CommandCenterState,
    session_id: &str,
) -> (
    bool,
    Vec<serde_json::Value>,
    Vec<crate::command_center::interactions::Interaction>,
) {
    let Ok(service) = service(cc) else {
        return (false, Vec::new(), Vec::new());
    };
    let session_id = session_id.to_string();
    blocking(move || {
        if !service.is_lead_session(&session_id) {
            return Ok((false, Vec::new(), Vec::new()));
        }
        let adopted = service.adopted_plans(&session_id);
        let interactions = service.interactions_for_lead_session(&session_id);
        Ok((true, adopted, interactions))
    })
    .await
    .unwrap_or_else(|error| {
        log::warn!("[command-center] 读主会话的方案与往来失败（{error}），按没有处理");
        (false, Vec::new(), Vec::new())
    })
}
