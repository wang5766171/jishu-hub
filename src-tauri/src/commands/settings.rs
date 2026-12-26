use tauri::Manager;

use crate::hub;

#[tauri::command]
pub(crate) fn load_language() -> Result<Option<String>, String> {
    hub::load_language().map_err(|e| e.to_string())
}

/// 界面语言存给后端，并刷新托盘菜单的文字和托盘提示（v0.10.0 需求7：托盘菜单跟界面语言——
/// 界面语言本来只存在浏览器本地存储里，后端那份没人写，英文界面下菜单恒中文；
/// v0.10.1 需求1 C-5：托盘提示里「需要你处理」那两行也跟着换语言）。
#[tauri::command]
pub(crate) fn save_language(app: tauri::AppHandle, lang: String) -> Result<(), String> {
    hub::save_language(&lang).map_err(|e| e.to_string())?;
    crate::window_lifecycle::refresh_tray_labels(&app);
    Ok(())
}

#[tauri::command]
pub(crate) fn load_always_on_top() -> Result<bool, String> {
    hub::load_always_on_top().map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn toggle_always_on_top(app: tauri::AppHandle) -> Result<bool, String> {
    let current = hub::load_always_on_top().map_err(|e| e.to_string())?;
    let new_value = !current;

    if let Some(window) = app.get_webview_window("main") {
        window
            .set_always_on_top(new_value)
            .map_err(|e| e.to_string())?;
    }

    hub::save_always_on_top(new_value).map_err(|e| e.to_string())?;
    Ok(new_value)
}

#[tauri::command]
pub(crate) fn load_theme() -> Result<String, String> {
    let state = hub::load_state().map_err(|e| e.to_string())?;
    Ok(state.theme.unwrap_or_else(|| "colorful".to_string()))
}

#[tauri::command]
pub(crate) fn save_theme(theme: String) -> Result<(), String> {
    hub::update_state(|state| state.theme = Some(theme)).map_err(|e| e.to_string())
}

/// v0.10.3 需求32：删除安全基线的阈值与回收目录保留天数（每项 None = 默认值：5000 个文件 / 512 MiB /
/// 深 64 / 14 天，代定 E(需求32)-1 / 2）。读的是 `state.json` 的 `safe_delete` 一项。
#[tauri::command]
pub(crate) fn safe_delete_settings_load() -> Result<crate::safe_delete::SafeDeleteSettings, String> {
    crate::safe_delete::load_settings()
}

/// 写回同一项：有值的项要在可调范围内（0 和天文数字都不认），越界原样报错不夹取。
#[tauri::command]
pub(crate) fn safe_delete_settings_save(
    settings: crate::safe_delete::SafeDeleteSettings,
) -> Result<crate::safe_delete::SafeDeleteSettings, String> {
    crate::safe_delete::save_settings(settings)?;
    crate::safe_delete::load_settings()
}

#[tauri::command]
pub(crate) fn load_last_project() -> Result<Option<String>, String> {
    hub::load_last_project().map_err(|e| e.to_string())
}

/// `open_url` 的地址校验：只放行 http(s)。这是 IPC 面——网页面板退役后（
/// v0.10.3 需求29 批次02）它是外链进系统浏览器的唯一通道，不能信前端传什么
/// 就开什么：`file:`、命令行等交给系统 ShellExecute 有风险。抽纯函数使可测。
fn ensure_http_url(url: &str) -> Result<(), String> {
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("https://") || lower.starts_with("http://")) {
        return Err("Only http(s) URLs can be opened".to_string());
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn open_url(url: String) -> Result<(), String> {
    ensure_http_url(&url)?;
    open::that(&url).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// v0.10.3 需求29 批次02：外链的唯一后端通道，校验口径用例钉住
    /// （红绿用变异核对：把校验改成恒 Ok → 本用例红；还原 → 绿）。
    #[test]
    fn open_url_validation_only_allows_http_https() {
        assert!(ensure_http_url("https://example.com/a?b=1").is_ok());
        assert!(ensure_http_url("http://172.16.57.212:3001/").is_ok());
        // scheme 大小写不敏感（与既有 open_url 行为一致，按前缀小写后判）
        assert!(ensure_http_url("HTTPS://EXAMPLE.COM/PAGE").is_ok());
        assert!(ensure_http_url("Http://Example.com").is_ok());
        assert!(ensure_http_url("file:///C:/Windows/explorer.exe").is_err());
        assert!(ensure_http_url("javascript:alert(1)").is_err());
        assert!(ensure_http_url("ftp://example.com/pub").is_err());
        assert!(ensure_http_url("").is_err());
        assert!(ensure_http_url("example.com/page").is_err()); // 无 scheme 不猜
        let err = ensure_http_url("file:///etc/passwd").unwrap_err();
        assert!(err.contains("Only http(s)"), "错误要说明原因：{err}");
    }
}

#[tauri::command]
pub(crate) fn save_last_project(encoded_name: String) -> Result<(), String> {
    hub::save_last_project(&encoded_name).map_err(|e| e.to_string())
}

// v0.9.7 需求4：首启引导完成标志（state.json 权威）。
#[tauri::command]
pub(crate) fn get_onboarded() -> Result<bool, String> {
    Ok(hub::get_onboarded())
}

#[tauri::command]
pub(crate) fn set_onboarded(value: bool) -> Result<(), String> {
    hub::set_onboarded(value)
}

// v0.9.8 需求6：引导场景清单与场景建议条关闭标志（state.json 权威；
// 建议条数据源 = curated scenes[] ∩ 已装载工具，见 chat-input 消费点）。
#[tauri::command]
pub(crate) fn get_onboarding_scenes() -> Result<Option<Vec<String>>, String> {
    Ok(hub::get_onboarding_scenes())
}

#[tauri::command]
pub(crate) fn set_onboarding_scenes(scenes: Vec<String>) -> Result<(), String> {
    hub::set_onboarding_scenes(scenes)
}

#[tauri::command]
pub(crate) fn get_scene_suggest_dismissed() -> Result<bool, String> {
    Ok(hub::get_scene_suggest_dismissed())
}

#[tauri::command]
pub(crate) fn set_scene_suggest_dismissed(value: bool) -> Result<(), String> {
    hub::set_scene_suggest_dismissed(value)
}

// v0.10.1 需求1 A4-3：氛围光开关（外观页；state.json 持久化，默认关）。
#[tauri::command]
pub(crate) fn get_ambient_light() -> Result<bool, String> {
    Ok(hub::get_ambient_light())
}

#[tauri::command]
pub(crate) fn set_ambient_light(value: bool) -> Result<bool, String> {
    hub::set_ambient_light(value)?;
    Ok(hub::get_ambient_light())
}

#[tauri::command]
pub(crate) fn load_font_sizes() -> Result<(Option<String>, Option<String>), String> {
    hub::load_font_sizes().map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn save_font_sizes(
    font_size_base: String,
    font_size_prose: String,
) -> Result<(), String> {
    hub::save_font_sizes(&font_size_base, &font_size_prose).map_err(|e| e.to_string())
}

// v0.10.1 需求1 D-7：界面密度（外观页三选一；state.json 持久化，没设置过 = 标准）。
// 返回存下来之后的值；不合法的档位落盘前就报错。
#[tauri::command]
pub(crate) fn load_density() -> Result<Option<String>, String> {
    hub::load_density().map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn save_density(density: String) -> Result<String, String> {
    hub::save_density(&density).map_err(|e| e.to_string())?;
    Ok(density)
}

#[tauri::command]
pub(crate) fn get_app_dir() -> Result<String, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let dir = exe.parent().ok_or("No parent dir")?;
    Ok(dir.to_string_lossy().to_string())
}
