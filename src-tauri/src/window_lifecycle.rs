//! v0.10.0 需求7：关闭到托盘与退出保护。
//!
//! 用户原话：「首次关闭，支持最小化到托盘，默认支持记住此操作，可以取消勾选，设置中支持调整此设置。
//! 另外在退出的时候判断当前有没有正在执行的任务，如果有的话弹窗提醒」。
//!
//! - 关闭窗口一律先拦下，再按设置 `close_behavior` 分流：`tray` → 隐藏窗口（没有托盘就先建）；
//!   `quit` → 退出；没设过（`ask`）→ 发 `close-requested` 给前端弹「最小化到托盘 / 直接退出」，
//!   前端调 `resolve_close_request(choice, remember)`。
//! - 托盘只在第一次隐藏时创建（启动不常驻）：左键单击唤起窗口，菜单「显示主窗口 / 退出」。
//! - 逻辑都在进程层：窗口藏起来以后会话与任务照常跑；前端只负责弹窗。
//! - 系统关机 / 注销不走这里（窗口被系统直接收走），不拦。

use tauri::{AppHandle, Emitter, Manager};

use crate::hub;

/// 还没设过：第一次关闭时问。
pub const CLOSE_ASK: &str = "ask";
/// 最小化到托盘。
pub const CLOSE_TRAY: &str = "tray";
/// 直接退出。
pub const CLOSE_QUIT: &str = "quit";

const TRAY_ID: &str = "jishu-main";
const MAIN_WINDOW: &str = "main";

/// 关闭行为的合法值；别的一律按「问」处理（设置文件被手改坏也不至于关不掉窗口）。
pub fn normalize_close_behavior(value: Option<&str>) -> &'static str {
    match value {
        Some(CLOSE_TRAY) => CLOSE_TRAY,
        Some(CLOSE_QUIT) => CLOSE_QUIT,
        _ => CLOSE_ASK,
    }
}

/// 当前生效的关闭行为（读不出设置 = 问）。
pub fn current_close_behavior() -> &'static str {
    normalize_close_behavior(hub::load_close_behavior().ok().flatten().as_deref())
}

/// 窗口关闭事件：一律先拦下，再按设置分流。
pub fn on_window_close(app: &AppHandle, api: &tauri::CloseRequestApi) {
    api.prevent_close();
    match current_close_behavior() {
        CLOSE_TRAY => hide_to_tray(app),
        CLOSE_QUIT => quit_now(app),
        _ => emit_close_requested(app, false),
    }
}

/// 让前端弹「最小化到托盘 / 直接退出」；托盘建不出来时带上标记，前端只留「退出」。
fn emit_close_requested(app: &AppHandle, tray_unavailable: bool) {
    let _ = app.emit("close-requested", serde_json::json!({ "trayUnavailable": tray_unavailable }));
}

/// 按用户在弹窗里的选择处理这次关闭；`remember` = 把选择记成以后的行为。
pub fn resolve_close_request(app: &AppHandle, choice: &str, remember: bool) -> Result<(), String> {
    let behavior = match choice {
        CLOSE_TRAY => CLOSE_TRAY,
        CLOSE_QUIT => CLOSE_QUIT,
        _ => return Err("未知的关闭方式".to_string()),
    };
    if remember {
        hub::save_close_behavior(behavior).map_err(|e| e.to_string())?;
    }
    match behavior {
        CLOSE_TRAY => hide_to_tray(app),
        _ => quit_now(app),
    }
    Ok(())
}

/// 退出应用（v0.10.0 需求7 的退出保护接进来之前：直接退）。
pub fn quit_now(app: &AppHandle) {
    app.exit(0);
}

/// 显示并聚焦主窗口。
pub fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// 隐藏到托盘：托盘建不出来就不藏（藏了用户找不回来），改让前端弹窗说明。
pub fn hide_to_tray(app: &AppHandle) {
    if let Err(e) = ensure_tray(app) {
        log::warn!("[window] 托盘创建失败，不能隐藏窗口: {e}");
        emit_close_requested(app, true);
        return;
    }
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.hide();
    }
}

/// 托盘菜单的文字跟着界面语言。
fn tray_labels() -> (&'static str, &'static str) {
    if hub::load_language().ok().flatten().as_deref() == Some("en") {
        ("Show Jishu Hub", "Quit")
    } else {
        ("显示主窗口", "退出")
    }
}

/// 建托盘（已有就什么都不做）。
pub fn ensure_tray(app: &AppHandle) -> Result<(), String> {
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    if app.tray_by_id(TRAY_ID).is_some() {
        return Ok(());
    }
    let (show_label, quit_label) = tray_labels();
    let show = MenuItem::with_id(app, "show", show_label, true, None::<&str>).map_err(|e| e.to_string())?;
    let quit = MenuItem::with_id(app, "quit", quit_label, true, None::<&str>).map_err(|e| e.to_string())?;
    let menu = Menu::with_items(app, &[&show, &quit]).map_err(|e| e.to_string())?;
    let icon = app
        .default_window_icon()
        .cloned()
        .ok_or_else(|| "应用图标缺失".to_string())?;
    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .tooltip("Jishu Hub")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main_window(app),
            "quit" => quit_now(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        })
        .build(app)
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn close_behavior_values_are_normalized() {
        assert_eq!(normalize_close_behavior(None), CLOSE_ASK);
        assert_eq!(normalize_close_behavior(Some("ask")), CLOSE_ASK);
        assert_eq!(normalize_close_behavior(Some("tray")), CLOSE_TRAY);
        assert_eq!(normalize_close_behavior(Some("quit")), CLOSE_QUIT);
        // 手改坏的值：按「问」处理，不 panic
        assert_eq!(normalize_close_behavior(Some("Tray")), CLOSE_ASK);
        assert_eq!(normalize_close_behavior(Some("")), CLOSE_ASK);
    }
}
