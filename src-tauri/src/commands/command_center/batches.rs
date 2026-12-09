//! 任务批次（原「需求3」，并入需求2）这一域的命令：任务走完之后再安排一批。
//!
//! v0.10.1 需求4 L5：从 `commands/command_center.rs` 拆出，只搬位置、不改逻辑。命令名、入参、返回都不变；
//! `lib.rs` 里的注册路径（`commands::command_center::<命令名>`）照旧——门面原样再导出。

use super::{service, CommandCenterState};

/// 安排下一批（v0.10.0 任务批次（原「需求3」））：任务走完（已完成 / 需要处理 / 已取消）之后，带着前面
/// 所有批次的结果再安排一轮。和重新分派一样等到方案出来才返回（可能要几分钟）。
/// 任务还没走完时报带 `TASK_NOT_SETTLED:` 前缀的错误。
#[tauri::command]
pub(crate) async fn command_center_add_batch(
    cc: tauri::State<'_, CommandCenterState>,
    task_id: String,
    instruction: String,
) -> Result<(), String> {
    let service = service(&cc)?;
    service.add_batch(&task_id, &instruction).await
}
