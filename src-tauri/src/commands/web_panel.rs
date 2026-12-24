//! v0.10.3 需求29：右侧网页面板的内容承载——子 webview（后端命令层）。
//!
//! 用户原话：「打开网站报错：已阻止此内容。请与网站所有者联系以解决此问题。 实际网站是正常的，
//! 在浏览器可以打开」。根因两层，都在面板原先的沙箱 iframe 承载上：主 webview 自己的 CSP
//! `frame-src` 白名单只有 localhost（tauri.conf.json），站点自身的 `X-Frame-Options` / CSP
//! `frame-ancestors`。子 webview 是同一窗口里的第二个 webview（WebView2 顶层文档），两层限制
//! 对它都不成立——需求根因分析见 develop/v0.10.3/需求29-内置浏览器面板被阻止的站点/01。
//!
//! - 命令三条：[`web_panel_open`]（没有就建、有就换址导航）、[`web_panel_set_bounds`]（对齐
//!   面板区域；没有子 webview 时空操作——前端 close 之后迟到的 bounds 不能变成报错）、
//!   [`web_panel_close`]（幂等）。存亡用 [`Manager::get_webview`] 按标签判断，不另设状态。
//! - 多 webview API（`Window::add_child` / `Webview::set_bounds` / `navigate` / `close`）在
//!   tauri 2.x 门在 `unstable` 编译特性后（2.13.0 已具备；Cargo.toml 有注释）。`add_child`
//!   内部自己切主线程，命令可直接同步调用。
//! - 安全边界（权限收着，需求 02 定死）：
//!   ① 子 webview 不配任何 capability——`capabilities/default.json` 的 windows 只列
//!   `main` / `floating-*`，标签 `web-panel-content` 不匹配，远程页面拿不到 IPC 权限；
//!   ② 导航白名单只放行 http(s)（[`allow_only_http_https`] 挂在 `WebviewBuilder::on_navigation`，
//!   `file:` 等一律取消导航）；
//!   ③ 新窗口请求（`target=_blank`）走运行时默认 = 拒绝；
//!   ④ 不开 extra headers、不加初始化脚本。
//! - 子 webview 随主窗口：窗口关闭 / 隐藏到托盘时它是子视图跟着走，不新增生命周期钩子。

use tauri::{webview::WebviewBuilder, AppHandle, Manager, PhysicalPosition, Rect, Url, WebviewUrl};

/// 子 webview 的标签。刻意不匹配 capabilities/default.json 里任何 windows 条目
/// （`main` / `floating-*`）——远程站点因此拿不到任何 IPC 权限（需求 02 安全边界①）。
pub(crate) const WEB_PANEL_WEBVIEW_LABEL: &str = "web-panel-content";

/// 主窗口标签（子 webview 挂在它身上）。
const MAIN_WINDOW_LABEL: &str = "main";

/// 面板地址的校验与解析：只收 http(s)（前端拦截链 `lib/external-link.ts` 本来就只放外站
/// http(s) 进面板，这里是对同一口径的后端复述——命令是 IPC 面，不能信前端）。
pub(crate) fn parse_http_url(raw: &str) -> Result<Url, String> {
    let parsed = raw
        .trim()
        .parse::<Url>()
        .map_err(|_| format!("not a valid URL: {raw}"))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(format!(
            "only http(s) URLs can be opened, got: {}",
            parsed.scheme()
        ));
    }
    Ok(parsed)
}

/// 子 webview 的导航白名单：页面里的跳转只许继续走 http(s)，`file:` / `javascript:` 等
/// 一律取消导航（`on_navigation` 返回 false = 拦下）。
pub(crate) fn allow_only_http_https(url: &Url) -> bool {
    let scheme = url.scheme();
    scheme == "http" || scheme == "https"
}

/// 物理像素 bounds → `Rect`；宽高下限 1（前端量到 0 时 WebView2 会拒绝 0 尺寸），
/// 负坐标保留（多显示器时主窗口可能在负坐标区）。
pub(crate) fn bounds_rect(x: i32, y: i32, width: i32, height: i32) -> Rect {
    Rect {
        position: PhysicalPosition::new(x, y).into(),
        size: tauri::PhysicalSize::new(width.max(1) as u32, height.max(1) as u32).into(),
    }
}

/// 在右侧网页面板的位置打开 / 换址这个地址（前端 `components/sidebar/web-panel.tsx` 传
/// 面板内容区的物理像素 bounds；换链接 = 同一子 webview navigate，不销毁重建不闪白）。
#[tauri::command]
pub(crate) fn web_panel_open(
    app: AppHandle,
    url: String,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
) -> Result<(), String> {
    let parsed = parse_http_url(&url)?;
    let bounds = bounds_rect(x, y, width, height);
    match app.get_webview(WEB_PANEL_WEBVIEW_LABEL) {
        Some(webview) => {
            let _ = webview.set_bounds(bounds);
            log::info!(
                "[web-panel] navigate existing webview: {:?} bounds {:?}",
                parsed,
                (x, y, width, height)
            );
            webview.navigate(parsed).map_err(|e| e.to_string())
        }
        None => {
            let window = app
                .get_window(MAIN_WINDOW_LABEL)
                .ok_or_else(|| "main window not found".to_string())?;
            let builder = WebviewBuilder::new(
                WEB_PANEL_WEBVIEW_LABEL,
                WebviewUrl::External(parsed.clone()),
            )
            .on_navigation(allow_only_http_https);
            log::info!(
                "[web-panel] create child webview: {:?} bounds {:?}",
                parsed,
                (x, y, width, height)
            );
            window
                .add_child(builder, bounds.position, bounds.size)
                .map_err(|e| {
                    log::warn!("[web-panel] create child webview failed: {e}");
                    e.to_string()
                })?;
            Ok(())
        }
    }
}

/// 子 webview 对齐面板区域（前端 ResizeObserver / 窗口缩放 / 跨屏 DPI 变化时同步；
/// 没开面板时空操作返回 Ok）。高频调用（拖拽跟手），不逐条打日志。
#[tauri::command]
pub(crate) fn web_panel_set_bounds(
    app: AppHandle,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
) -> Result<(), String> {
    let Some(webview) = app.get_webview(WEB_PANEL_WEBVIEW_LABEL) else {
        return Ok(());
    };
    let bounds = bounds_rect(x, y, width, height);
    webview.set_bounds(bounds).map_err(|e| {
        log::warn!("[web-panel] set_bounds failed: {e}");
        e.to_string()
    })
}

/// 关掉（销毁）子 webview；没开着就是无事发生，幂等。
#[tauri::command]
pub(crate) fn web_panel_close(app: AppHandle) -> Result<(), String> {
    let Some(webview) = app.get_webview(WEB_PANEL_WEBVIEW_LABEL) else {
        return Ok(());
    };
    log::info!("[web-panel] close child webview");
    webview.close().map_err(|e| {
        log::warn!("[web-panel] close failed: {e}");
        e.to_string()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_http_url_accepts_http_and_https() {
        assert!(parse_http_url("http://172.16.57.212:3001/").is_ok());
        assert!(parse_http_url("https://example.com/a?b=1#frag").is_ok());
        // 首尾空白容忍（前端传的是拦截链解析后的绝对地址，这里兜一手）
        assert!(parse_http_url("  http://example.com  ").is_ok());
    }

    #[test]
    fn parse_http_url_rejects_non_http_schemes_and_garbage() {
        assert!(parse_http_url("file:///C:/Windows/explorer.exe").is_err());
        assert!(parse_http_url("javascript:alert(1)").is_err());
        assert!(parse_http_url("ftp://example.com/pub").is_err());
        assert!(parse_http_url("172.16.57.212:3001").is_err()); // 无 scheme 不猜
        assert!(parse_http_url("").is_err());
        assert!(parse_http_url("not a url at all").is_err());
        let err = parse_http_url("file:///etc/passwd").unwrap_err();
        assert!(err.contains("only http(s)"), "错误要说明原因：{err}");
    }

    #[test]
    fn navigation_allowlist_follows_http_https_only() {
        let ok = |s: &str| allow_only_http_https(&s.parse::<Url>().unwrap());
        assert!(ok("http://example.com/page"));
        assert!(ok("https://example.com/page"));
        assert!(!ok("file:///C:/temp/x.html"));
        assert!(!ok("javascript:alert(1)"));
        assert!(!ok("ftp://example.com/"));
        assert!(!ok("tauri://localhost/main"));
    }

    #[test]
    fn bounds_rect_keeps_coordinates_and_clamps_size_to_one() {
        let rect = bounds_rect(120, -40, 640, 360);
        // 负坐标保留（多显示器）；正尺寸原样
        match rect.position {
            tauri::Position::Physical(p) => {
                assert_eq!((p.x, p.y), (120, -40));
            }
            other => panic!("expected physical position, got {other:?}"),
        }
        match rect.size {
            tauri::Size::Physical(s) => {
                assert_eq!((s.width, s.height), (640, 360));
            }
            other => panic!("expected physical size, got {other:?}"),
        }
        // 0 / 负尺寸钳到 1（jsdom 首帧量到 0、折叠瞬间量到负值都要活下来）
        let rect = bounds_rect(0, 0, 0, -10);
        match rect.size {
            tauri::Size::Physical(s) => {
                assert_eq!((s.width, s.height), (1, 1));
            }
            other => panic!("expected physical size, got {other:?}"),
        }
    }
}
