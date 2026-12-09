//! 步骤这一域的命令：改某一步的执行者、打断、推进、重试、跳过、答执行者的请求、任务的产物（逐个步骤会话的工具调用）。
//!
//! v0.10.1 需求4 L5：从 `commands/command_center.rs` 拆出，只搬位置、不改逻辑。命令名、入参、返回都不变；
//! `lib.rs` 里的注册路径（`commands::command_center::<命令名>`）照旧——门面原样再导出。

use std::sync::Arc;

use tauri::AppHandle;

use super::candidates::{candidates, UNUSABLE_NOT_INSTALLED};
use super::tasks::AnswerDto;
use super::{blocking, registry_of, service, CommandCenterState};
use crate::command_center::artifacts::collect_step_calls;
use crate::command_center::{Step, StepToolCalls};

/// 这一步要换成哪个执行者（v0.10.1 需求4 S3）：不给 / 空白 = 改回任务的默认执行者；给了就按**此刻**的候选
/// 校验它可用于任务——只收可用的智能体，不能用的写明原因（和新建任务时的校验同一个来源）。
async fn switchable_agent(app: &AppHandle, agent_id: Option<&str>) -> Result<Option<String>, String> {
    let Some(agent_id) = agent_id.map(str::trim).filter(|a| !a.is_empty()) else {
        return Ok(None);
    };
    let (_projects, agents) = candidates(app).await?;
    match agents.iter().find(|agent| agent.id == agent_id) {
        Some(agent) if agent.usable => Ok(Some(agent_id.to_string())),
        Some(agent) => {
            let why = match agent.unusable_reason.as_deref() {
                Some(UNUSABLE_NOT_INSTALLED) => "还没有安装",
                _ => "它的事件不经过指挥台，任务没法知道它哪一步做完了",
            };
            Err(format!("这个智能体现在不能用于任务（{why}），不能选它执行这一步"))
        }
        None => Err("这个智能体现在不能用于任务（不在可用列表里），不能选它执行这一步".to_string()),
    }
}

/// 改某一步的执行者（v0.10.1 需求4「按步骤指定执行智能体」S3）。只对分步指定的任务、只对还没开始的步骤
/// 生效；改了记一条时间线。`agent_id` 不给 = 改回任务的默认执行者。返回改完的步骤。
#[tauri::command]
pub(crate) async fn command_center_set_step_agent(
    app: AppHandle,
    cc: tauri::State<'_, CommandCenterState>,
    step_id: String,
    agent_id: Option<String>,
) -> Result<Step, String> {
    let service = service(&cc)?;
    let agent_id = switchable_agent(&app, agent_id.as_deref()).await?;
    service.set_step_agent(&step_id, agent_id.as_deref()).await
}

/// 任务的产物查询（v0.10.0 公司实测反馈轮第 13 条）：逐个读这个任务里有会话号的步骤的
/// 会话，回每个会话的工具调用（名字 + 入参里的字符串项）。「哪些算产物」在界面按会话页
/// 产物中心那一份规则算，这里不判。
#[tauri::command]
pub(crate) async fn command_center_artifacts(
    app: AppHandle,
    cc: tauri::State<'_, CommandCenterState>,
    task_id: String,
) -> Result<Vec<StepToolCalls>, String> {
    let service = service(&cc)?;
    let registry = registry_of(&app)?;
    let detail = blocking({
        let service = Arc::clone(&service);
        move || service.get_task(&task_id)
    })
    .await?;
    blocking(move || {
        Ok(collect_step_calls(
            &detail.task,
            &detail.steps,
            |agent_id, encoded, session_id| {
                registry
                    .require_agent(agent_id)?
                    .get_session_messages(session_id, encoded)
            },
        ))
    })
    .await
}

#[tauri::command]
pub(crate) async fn command_center_interrupt_step(
    cc: tauri::State<'_, CommandCenterState>,
    step_id: String,
) -> Result<(), String> {
    let service = service(&cc)?;
    service.interrupt_step(&step_id).await.map(|_| ())
}

#[tauri::command]
pub(crate) async fn command_center_advance_step(
    cc: tauri::State<'_, CommandCenterState>,
    step_id: String,
    message: String,
) -> Result<(), String> {
    let service = service(&cc)?;
    service.advance_step(&step_id, &message).await.map(|_| ())
}

#[tauri::command]
pub(crate) async fn command_center_retry_step(
    cc: tauri::State<'_, CommandCenterState>,
    step_id: String,
) -> Result<(), String> {
    let service = service(&cc)?;
    service.retry_step(&step_id).await.map(|_| ())
}

#[tauri::command]
pub(crate) async fn command_center_skip_step(
    cc: tauri::State<'_, CommandCenterState>,
    step_id: String,
) -> Result<(), String> {
    let service = service(&cc)?;
    service.skip_step(&step_id).await.map(|_| ())
}

#[tauri::command]
pub(crate) async fn command_center_answer_request(
    cc: tauri::State<'_, CommandCenterState>,
    request_id: String,
    answer: AnswerDto,
) -> Result<(), String> {
    let service = service(&cc)?;
    service.answer_request(&request_id, answer.into()).await
}
