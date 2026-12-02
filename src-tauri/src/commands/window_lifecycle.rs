//! v0.10.0 需求7：关闭窗口 / 托盘 / 退出的命令（薄壳；逻辑在 `crate::window_lifecycle`）。
//!
//! 命令名与入参形状以前端 `src/features/window-lifecycle/api.ts` 为准：入参 camelCase。

use tauri::AppHandle;

use crate::hub;
use crate::window_lifecycle::{self, CLOSE_ASK, CLOSE_QUIT, CLOSE_TRAY};

/// 当前「关闭窗口时」的行为：ask / tray / quit。
#[tauri::command]
pub(crate) fn window_close_behavior_get() -> Result<String, String> {
    Ok(window_lifecycle::current_close_behavior().to_string())
}

/// 设置「关闭窗口时」的行为；只收三个合法值，别的人话报错。
#[tauri::command]
pub(crate) fn window_close_behavior_set(behavior: String) -> Result<String, String> {
    let normalized = window_lifecycle::normalize_close_behavior(Some(behavior.trim()));
    if behavior.trim() != normalized {
        return Err(format!("未知的关闭行为：{behavior}（只能是 {CLOSE_ASK} / {CLOSE_TRAY} / {CLOSE_QUIT}）"));
    }
    hub::save_close_behavior(normalized).map_err(|e| e.to_string())?;
    Ok(normalized.to_string())
}

/// 首次关闭弹窗里用户的选择：`choice` = tray / quit，`remember` = 记住。
#[tauri::command]
pub(crate) fn resolve_close_request(app: AppHandle, choice: String, remember: bool) -> Result<(), String> {
    window_lifecycle::resolve_close_request(&app, choice.trim(), remember)
}
