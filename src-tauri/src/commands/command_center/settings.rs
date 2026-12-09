//! 任务设置这一域的命令：改审批档。
//!
//! v0.10.1 需求4 L5：从 `commands/command_center.rs` 拆出，只搬位置、不改逻辑。命令名、入参、返回都不变；
//! `lib.rs` 里的注册路径（`commands::command_center::<命令名>`）照旧——门面原样再导出。

use super::{blocking, service, CommandCenterState};
use crate::command_center::Tier;

#[tauri::command]
pub(crate) async fn command_center_set_tier(
    cc: tauri::State<'_, CommandCenterState>,
    task_id: String,
    tier: String,
) -> Result<(), String> {
    let service = service(&cc)?;
    let tier = Tier::parse(tier.trim()).ok_or_else(|| "审批档无法识别，请重新选择".to_string())?;
    blocking(move || service.set_tier(&task_id, tier).map(|_| ())).await
}
