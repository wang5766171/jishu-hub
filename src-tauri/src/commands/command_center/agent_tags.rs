//! 智能体标签这一域的命令（v0.10.3 需求1）：列表、加、改、删——智能体管理页用。
//!
//! 标签是主智能体遵从用户要求后贴的那种「角色」（确认14：名字由它起、意思一样的沿用已有的）；
//! 用户在管理页看得到、也能加、能改、能删。改动都进智能体任务数据集的台账（`agent_dataset.rs`）：
//! 推荐按「现在还挂着标签」算，删掉的标签下一次出方案就不再按那个角色推（验收 10）。
//! 命令在管理页用、没有任务挂时间线；主智能体贴标签走 `tag` 动作（`talk.rs`），不在这里。

use super::{service, CommandCenterState};
use crate::command_center::agent_dataset::AgentTagRow;

/// 全部标签（旧的在前）。智能体管理页按智能体分组画。
#[tauri::command]
pub(crate) async fn command_center_agent_tags(
    cc: tauri::State<'_, CommandCenterState>,
) -> Result<Vec<AgentTagRow>, String> {
    let service = service(&cc)?;
    service.agent_tags().await
}

/// 给智能体加一个标签。已经带着同名的 → 照旧返回 `false`（沿用已有的，不重复起，确认14）。
#[tauri::command]
pub(crate) async fn command_center_agent_tag_add(
    cc: tauri::State<'_, CommandCenterState>,
    agent_id: String,
    tag: String,
) -> Result<bool, String> {
    let service = service(&cc)?;
    let agent_id = agent_id.trim().to_string();
    if agent_id.is_empty() {
        return Err("先说给哪个智能体加标签".to_string());
    }
    let label = agent_id.clone();
    service.lead_add_agent_tag("", &agent_id, &tag, label).await
}

/// 给智能体的一个标签改名。
#[tauri::command]
pub(crate) async fn command_center_agent_tag_rename(
    cc: tauri::State<'_, CommandCenterState>,
    agent_id: String,
    old: String,
    new: String,
) -> Result<(), String> {
    let service = service(&cc)?;
    let agent_id = agent_id.trim().to_string();
    if agent_id.is_empty() {
        return Err("先说改哪个智能体的标签".to_string());
    }
    let label = agent_id.clone();
    let _ = service
        .rename_agent_tag(&agent_id, old.trim(), new.trim(), label)
        .await?;
    Ok(())
}

/// 删掉智能体的一个标签。本来就没有 → 返回 `false`。
#[tauri::command]
pub(crate) async fn command_center_agent_tag_delete(
    cc: tauri::State<'_, CommandCenterState>,
    agent_id: String,
    tag: String,
) -> Result<bool, String> {
    let service = service(&cc)?;
    let agent_id = agent_id.trim().to_string();
    if agent_id.is_empty() {
        return Err("先说删哪个智能体的标签".to_string());
    }
    let label = agent_id.clone();
    service.delete_agent_tag(&agent_id, tag.trim(), label).await
}
