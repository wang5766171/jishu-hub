//! v0.10.3 需求29 批次03：应用内侧边栏浏览器的承载——**独立的 Tauri WebviewWindow**
//! （独立原生表面 + 独立 WebView2 用户数据目录），不再是主窗口下的子 webview。
//!
//! 用户裁决（2026-12-26）：「应用内侧边栏能显示外站」——恢复侧边栏显示网页的产品形态，
//! 但按参考软件（DSH / ZCode / opencode）的做法重做底层：给外站一个**自己的原生表面**，
//! 不再和主 webview 共用 HWND、浏览器进程与 UI 消息泵。批次01 的 `add_child`
//! （同一父 HWND 挂第二个 WebView2 controller）在真机上是三件灾难的病根：合成无契约
//! （花屏）、共用浏览器进程与消息泵（切会话不加载）、close 与建 in-flight 竞态（卡死）
//! ——根因与复现见需求29 批次02 的分析与方案，参考实现的逐家核对见批次03 的分析与方案。
//!
//! 这里的做法（Tauri 2.13 稳定 API，不用 `unstable`）：
//! - **承载**：无边框 `WebviewWindow`，创建时以主窗口为 parent（Windows 上 = owner：
//!   永远在主窗口之上、随主窗口最小化 / 销毁），`skip_taskbar`、不抢焦点（创建用
//!   `SW_SHOWNOACTIVATE`，焦点留在会话输入框）；位置尺寸对齐侧边栏面板区域——前端量
//!   锚点矩形（客户区 CSS px × dpr）经 [`web_panel_set_bounds`] 送来，这里加上主窗口
//!   客户区原点换算成屏幕坐标；主窗口移动 / 缩放由 [`on_window_event`] 在 Rust 侧即时
//!   跟随（移动 = 偏移不变；缩放 = 贴右缘），不等前端那一帧。
//! - **进程隔离**：独立 `data_directory`（[`DATA_DIR_NAME`]，与主 webview 的 `EBWebView`
//!   分开）→ WebView2 为它起自己的浏览器进程组，不与主 webview 共用渲染 / 合成资源与
//!   消息泵。注意 WebView2 的 `WEBVIEW2_USER_DATA_FOLDER` 环境变量与注册表策略会覆盖
//!   这个显式值（微软文档：用作「替换」）——那种部署下退化为共用浏览器进程，但仍是独立
//!   顶层 HWND（花屏的病根依旧不存在）。
//! - **权限**：窗口标签 [`WEB_PANEL_WINDOW_LABEL`] 不在 `capabilities/default.json` 的
//!   windows 列表里，且 Tauri 2 的 capability 只对本地 origin 生效——远端页面拿不到任何
//!   IPC；[`on_navigation`] 只放行 http(s)；新窗口请求（`target=_blank` / `window.open`）
//!   一律不创建：http(s) 的交系统默认浏览器，其余拒绝。
//! - **面板 UI**（前端 `components/sidebar/web-panel.tsx`）：地址栏 / 前进后退 / 刷新 /
//!   「用默认浏览器打开」；换址被拒先关闭浏览器窗口再画错误卡（走查 F5 的教训）。
//! - **生命周期**：收起 / 关闭面板 = 前端卸载内容区 → [`web_panel_close`] 销毁窗口；再展开
//!   重建。主窗口藏到托盘时浏览器窗口跟着藏（owned window 不随 owner 的 SW_HIDE 自动
//!   隐藏）、回到前台时跟着显示——钩子在 `window_lifecycle`。浏览器窗口自己收到关闭
//!   请求（Alt+F4 时焦点在它上面）→ 拦下、销毁、发 [`EVENT_CLOSED`] 让前端收面板。
//!
//! 日志口径：状态变化（创建 / 销毁 / 藏显）与分支决策（拦截 / 新窗口去向）打 `log::info!` /
//! `warn!`，前缀 `[web-panel]`；`set_bounds` 高频（拖拽每帧）不逐条打。

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::webview::NewWindowResponse;
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, Url, WebviewUrl,
    WebviewWindowBuilder, WindowEvent,
};

/// 浏览器窗口的标签。刻意不匹配 `capabilities/default.json` 里任何 windows 条目
/// （`main` / `floating-*`）——远端站点因此拿不到任何 IPC 权限（需求 02 安全边界①）。
pub(crate) const WEB_PANEL_WINDOW_LABEL: &str = "web-panel";

/// 主窗口标签（浏览器窗口以它为 owner；地址栏事件也发回它）。
const MAIN_WINDOW_LABEL: &str = "main";

/// 浏览器窗口的 WebView2 用户数据目录名（在 app_local_data_dir 下，与主 webview 的
/// `EBWebView` 平级）——分目录 = 分浏览器进程组。
pub(crate) const DATA_DIR_NAME: &str = "webview2-web-panel";

/// 浏览器窗口里发生了导航（地址栏回填用；载荷是地址字符串）。
pub(crate) const EVENT_NAVIGATED: &str = "web-panel-navigated";

/// 浏览器窗口被用户从系统侧关掉了（Alt+F4 等；前端据此收面板）。
pub(crate) const EVENT_CLOSED: &str = "web-panel-closed";

/// 面板地址的校验与解析：只收 http(s)（命令是 IPC 面，不信前端传什么开什么；
/// 拦截链 `lib/external-link.ts` 只放外站 http(s) 进面板，这里是同一口径的后端复述）。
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

/// 浏览器窗口的导航白名单：页面里的跳转只许继续走 http(s)，`file:` / `javascript:` /
/// `about:` / `blob:` 等一律取消导航（`on_navigation` 返回 false = 拦下）。
pub(crate) fn allow_only_http_https(url: &Url) -> bool {
    url.scheme() == "http" || url.scheme() == "https"
}

/// 宽高下限 1（前端量到 0 时 WebView2 会拒绝 0 尺寸）；负坐标保留（多显示器时主窗口
/// 可能在负坐标区）。
pub(crate) fn clamp_size(width: i32, height: i32) -> (u32, u32) {
    (width.max(1) as u32, height.max(1) as u32)
}

/// 浏览器窗口的数据目录：app_local_data_dir 下与主 webview 的 `EBWebView` 分开。
pub(crate) fn data_dir_in(app_local_data_dir: impl AsRef<Path>) -> PathBuf {
    app_local_data_dir.as_ref().join(DATA_DIR_NAME)
}

/// 主窗口此刻的几何（物理像素）：客户区原点（前端量的锚点相对它）+ 外框矩形（贴右缘用）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct MainGeometry {
    pub inner_x: i32,
    pub inner_y: i32,
    pub outer_x: i32,
    pub outer_y: i32,
    pub outer_width: u32,
    pub outer_height: u32,
}

impl MainGeometry {
    pub fn right(&self) -> i32 {
        self.outer_x + self.outer_width as i32
    }

    pub fn bottom(&self) -> i32 {
        self.outer_y + self.outer_height as i32
    }
}

/// 面板区域在屏幕上的落位（物理像素）。锚点偏移 = 相对主窗口客户区原点；右 / 下间距 =
/// 浏览器窗口右 / 下边距主窗口外框右 / 下边——主窗口缩放时面板贴右缘即时跟手用。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Placement {
    pub anchor_x: i32,
    pub anchor_y: i32,
    pub width: u32,
    pub height: u32,
    pub right_gap: i32,
    pub bottom_gap: i32,
}

impl Placement {
    /// 由前端送来的锚点 bounds（客户区物理坐标）与主窗口几何算落位。
    pub fn from_bounds(x: i32, y: i32, width: u32, height: u32, main: &MainGeometry) -> Self {
        let right_gap = main.right() - (main.inner_x + x + width as i32);
        let bottom_gap = main.bottom() - (main.inner_y + y + height as i32);
        Self {
            anchor_x: x,
            anchor_y: y,
            width,
            height,
            right_gap,
            bottom_gap,
        }
    }

    /// 主窗口移动后：锚点偏移不变，跟着客户区原点走。
    pub fn screen_position(&self, main: &MainGeometry) -> (i32, i32) {
        (main.inner_x + self.anchor_x, main.inner_y + self.anchor_y)
    }

    /// 主窗口缩放后：面板贴窗口右缘（右间距不变）、顶边跟随（y 不变）；宽高等前端重量。
    pub fn position_after_resize(&self, main: &MainGeometry) -> (i32, i32) {
        let x = main.right() - self.right_gap - self.width as i32;
        let y = main.inner_y + self.anchor_y;
        (x, y)
    }
}

/// 创建浏览器窗口的参数（纯数据，建窗按它来；单测钉住「独立窗口 / owner / 不抢焦点 /
/// 独立数据目录」这几条）。
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct BrowserWindowPlan {
    pub label: &'static str,
    pub url: Url,
    pub owner_label: &'static str,
    pub title: &'static str,
    pub decorations: bool,
    pub shadow: bool,
    pub skip_taskbar: bool,
    pub resizable: bool,
    pub visible: bool,
    pub focused: bool,
    /// 建窗那一瞬的逻辑位置尺寸（物理 ÷ 主窗口 scale factor；窗口一出来就在对的地方，
    /// 不闪到默认位置再跳）。建完再按物理值精确落位一次（DPI 1.5 下逻辑换算会差 1px）。
    pub logical_x: f64,
    pub logical_y: f64,
    pub logical_width: f64,
    pub logical_height: f64,
}

impl BrowserWindowPlan {
    pub fn new(url: Url, placement: &Placement, main: &MainGeometry, scale_factor: f64) -> Self {
        let (x, y) = placement.screen_position(main);
        let scale = if scale_factor.is_finite() && scale_factor > 0.0 {
            scale_factor
        } else {
            1.0
        };
        let logical = |v: i32| ((v as f64) / scale * 100.0).round() / 100.0;
        Self {
            label: WEB_PANEL_WINDOW_LABEL,
            url,
            owner_label: MAIN_WINDOW_LABEL,
            title: "Jishu Hub web panel",
            decorations: false,
            shadow: false,
            skip_taskbar: true,
            resizable: false,
            visible: true,
            focused: false,
            logical_x: logical(x),
            logical_y: logical(y),
            logical_width: logical(placement.width as i32),
            logical_height: logical(placement.height as i32),
        }
    }
}

/// 窗口在本模块里的角色（事件路由用）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Role {
    Main,
    Browser,
    Other,
}

pub(crate) fn role_of(label: &str) -> Role {
    match label {
        MAIN_WINDOW_LABEL => Role::Main,
        WEB_PANEL_WINDOW_LABEL => Role::Browser,
        _ => Role::Other,
    }
}

/// 当前面板落位（None = 浏览器窗口没开）。
static PLACEMENT: Mutex<Option<Placement>> = Mutex::new(None);

/// 建 / 销 / 落位串行化：快速开合时 close 的销毁与 open 的建窗不能交错。
static OPERATIONS: Mutex<()> = Mutex::new(());

fn placement() -> Option<Placement> {
    *PLACEMENT.lock().unwrap_or_else(|e| e.into_inner())
}

fn set_placement(next: Option<Placement>) {
    *PLACEMENT.lock().unwrap_or_else(|e| e.into_inner()) = next;
}

fn main_window(app: &AppHandle) -> Result<tauri::WebviewWindow, String> {
    app.get_webview_window(MAIN_WINDOW_LABEL)
        .ok_or_else(|| "main window not found".to_string())
}

/// 主窗口此刻的几何（物理像素）。
fn main_geometry(main: &tauri::WebviewWindow) -> Result<MainGeometry, String> {
    let inner = main.inner_position().map_err(|e| e.to_string())?;
    let outer = main.outer_position().map_err(|e| e.to_string())?;
    let size = main.outer_size().map_err(|e| e.to_string())?;
    Ok(MainGeometry {
        inner_x: inner.x,
        inner_y: inner.y,
        outer_x: outer.x,
        outer_y: outer.y,
        outer_width: size.width,
        outer_height: size.height,
    })
}

/// 把浏览器窗口按落位精确放到屏幕上（物理像素）。尺寸与位置在同一次主线程回调里
/// 连着设：中间不过消息泵，不会以「旧位置新尺寸」画出半帧。
fn apply_placement(
    app: &AppHandle,
    browser: &tauri::WebviewWindow,
    placement: &Placement,
    main: &MainGeometry,
) -> Result<(), String> {
    let (x, y) = placement.screen_position(main);
    let browser = browser.clone();
    let placement = *placement;
    app.run_on_main_thread(move || {
        if let Err(e) = browser.set_size(PhysicalSize::new(placement.width, placement.height)) {
            log::warn!("[web-panel] set_size failed: {e}");
        }
        if let Err(e) = browser.set_position(PhysicalPosition::new(x, y)) {
            log::warn!("[web-panel] set_position failed: {e}");
        }
    })
    .map_err(|e| e.to_string())
}

fn data_directory(app: &AppHandle) -> Result<PathBuf, String> {
    let local = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    Ok(data_dir_in(local))
}

/// 建浏览器窗口：独立 WebviewWindow，以主窗口为 owner，独立数据目录，权限收着。
fn build_window(
    app: &AppHandle,
    main: &tauri::WebviewWindow,
    plan: &BrowserWindowPlan,
    placement: &Placement,
    geometry: &MainGeometry,
) -> Result<tauri::WebviewWindow, String> {
    let app_for_nav = app.clone();
    let data_dir = data_directory(app)?;
    let builder =
        WebviewWindowBuilder::new(app, plan.label, WebviewUrl::External(plan.url.clone()))
            .title(plan.title)
            .decorations(plan.decorations)
            .shadow(plan.shadow)
            .skip_taskbar(plan.skip_taskbar)
            .resizable(plan.resizable)
            .visible(plan.visible)
            .focused(plan.focused)
            .position(plan.logical_x, plan.logical_y)
            .inner_size(plan.logical_width, plan.logical_height)
            .parent(main)
            .map_err(|e| {
                log::warn!("[web-panel] set owner failed: {e}");
                e.to_string()
            })?
            .data_directory(data_dir.clone())
            .on_navigation(move |url| {
                let allow = allow_only_http_https(url);
                if allow {
                    emit_navigated(&app_for_nav, url);
                } else {
                    log::warn!("[web-panel] navigation blocked (non-http(s)): {url}");
                }
                allow
            })
            .on_new_window(move |url, _features| {
                // 新窗口请求一律不创建窗口：http(s) 的交系统默认浏览器（与面板上「用默认浏览器
                // 打开」同一颗语义），其余拒绝。
                if allow_only_http_https(&url) {
                    log::info!("[web-panel] new window request → system browser: {url}");
                    let _ = open::that(url.as_str());
                } else {
                    log::warn!("[web-panel] new window request denied (non-http(s)): {url}");
                }
                NewWindowResponse::Deny
            });
    log::info!(
        "[web-panel] create browser window: url={} screen=({},{}) size={}x{} data_dir={}",
        plan.url,
        geometry.inner_x + placement.anchor_x,
        geometry.inner_y + placement.anchor_y,
        placement.width,
        placement.height,
        data_dir.display()
    );
    let browser = builder.build().map_err(|e| {
        log::warn!("[web-panel] create browser window failed: {e}");
        e.to_string()
    })?;
    apply_placement(app, &browser, placement, geometry)?;
    log::info!("[web-panel] browser window placed");
    Ok(browser)
}

/// 销毁浏览器窗口并等它从窗口表里消失（之后 open 才能重建；不等的话快速开合会在
/// 「标签已存在」上失败）。
fn destroy_browser(app: &AppHandle) -> bool {
    let Some(browser) = app.get_webview_window(WEB_PANEL_WINDOW_LABEL) else {
        return false;
    };
    log::info!("[web-panel] destroy browser window");
    if let Err(e) = browser.destroy() {
        log::warn!("[web-panel] destroy failed: {e}");
    }
    let deadline = Instant::now() + Duration::from_millis(1000);
    while app.get_webview_window(WEB_PANEL_WINDOW_LABEL).is_some() {
        if Instant::now() >= deadline {
            log::warn!("[web-panel] browser window still registered 1s after destroy");
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    true
}

/// 发「浏览器窗口里导航了」的事件（回填面板地址栏）。
fn emit_navigated(app: &AppHandle, url: &Url) {
    let _ = app
        .emit_to(MAIN_WINDOW_LABEL, EVENT_NAVIGATED, url.as_str().to_string())
        .map_err(|e| log::warn!("[web-panel] emit navigated failed: {e}"));
}

/// 在侧边栏面板区域打开 / 换址这个地址（前端 `components/sidebar/web-panel.tsx` 传
/// 锚点的客户区物理 bounds；已开着 = 同一浏览器窗口 navigate，不销毁重建不闪白）。
///
/// **必须 `async`**：Tauri 2 的同步命令在主线程上执行；建窗要走 wry 的消息泵（WebView2 环境 /
/// controller 异步创建期间泵消息），泵会把随后到达的 `web_panel_set_bounds`（同步命令）重入到
/// 同一条主线程上，它再去拿 `OPERATIONS` 锁——SRW 锁不可重入，整条主线程死锁（隔离实例实测：
/// 连不走主线程的命令都不返回）。标 `async` 后三条生命周期命令都在工作线程上跑，互斥锁只是
/// 跨线程等待。前进 / 后退 / 刷新不碰锁，留在主线程直接执行。
#[tauri::command(async)]
pub(crate) fn web_panel_open(
    app: AppHandle,
    url: String,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
) -> Result<(), String> {
    let _serialized = OPERATIONS.lock().unwrap_or_else(|e| e.into_inner());
    let parsed = parse_http_url(&url)?;
    let main = main_window(&app)?;
    let geometry = main_geometry(&main)?;
    let (w, h) = clamp_size(width, height);
    let placement = Placement::from_bounds(x, y, w, h, &geometry);
    if let Some(browser) = app.get_webview_window(WEB_PANEL_WINDOW_LABEL) {
        match browser.navigate(parsed.clone()) {
            Ok(()) => {
                apply_placement(&app, &browser, &placement, &geometry)?;
                set_placement(Some(placement));
                log::info!(
                    "[web-panel] navigate existing browser window: {parsed} bounds=({x},{y},{w}x{h})"
                );
                emit_navigated(&app, &parsed);
                return Ok(());
            }
            Err(e) => {
                // 销毁在途的残影：等它消失再重建
                log::warn!("[web-panel] existing browser window unusable ({e}); recreating");
                destroy_browser(&app);
            }
        }
    }
    let plan = BrowserWindowPlan::new(
        parsed.clone(),
        &placement,
        &geometry,
        main.scale_factor().unwrap_or(1.0),
    );
    build_window(&app, &main, &plan, &placement, &geometry)?;
    set_placement(Some(placement));
    emit_navigated(&app, &parsed);
    Ok(())
}

/// 浏览器窗口对齐面板区域（前端 ResizeObserver / 窗口缩放 / 跨屏 DPI 变化时同步；
/// 没开面板时空操作返回 Ok——close 之后迟到的 bounds 不能变成报错）。高频调用，不逐条打日志。
#[tauri::command(async)]
pub(crate) fn web_panel_set_bounds(
    app: AppHandle,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
) -> Result<(), String> {
    let _serialized = OPERATIONS.lock().unwrap_or_else(|e| e.into_inner());
    let Some(browser) = app.get_webview_window(WEB_PANEL_WINDOW_LABEL) else {
        return Ok(());
    };
    let main = main_window(&app)?;
    let geometry = main_geometry(&main)?;
    let (w, h) = clamp_size(width, height);
    let placement = Placement::from_bounds(x, y, w, h, &geometry);
    apply_placement(&app, &browser, &placement, &geometry)?;
    set_placement(Some(placement));
    Ok(())
}

/// 关掉（销毁）浏览器窗口；没开着就是无事发生，幂等。
#[tauri::command(async)]
pub(crate) fn web_panel_close(app: AppHandle) -> Result<(), String> {
    let _serialized = OPERATIONS.lock().unwrap_or_else(|e| e.into_inner());
    destroy_browser(&app);
    set_placement(None);
    Ok(())
}

/// 后退 / 前进：tauri 2.13 没有 `Webview::go_back`，往页面里执行 history 调用。
#[tauri::command]
pub(crate) fn web_panel_back(app: AppHandle) -> Result<(), String> {
    history_step(&app, "history.back()")
}

#[tauri::command]
pub(crate) fn web_panel_forward(app: AppHandle) -> Result<(), String> {
    history_step(&app, "history.forward()")
}

fn history_step(app: &AppHandle, script: &str) -> Result<(), String> {
    let browser = app
        .get_webview_window(WEB_PANEL_WINDOW_LABEL)
        .ok_or_else(|| "browser window not open".to_string())?;
    browser.eval(script).map_err(|e| e.to_string())
}

/// 刷新当前页。
#[tauri::command]
pub(crate) fn web_panel_reload(app: AppHandle) -> Result<(), String> {
    let browser = app
        .get_webview_window(WEB_PANEL_WINDOW_LABEL)
        .ok_or_else(|| "browser window not open".to_string())?;
    browser.reload().map_err(|e| e.to_string())
}

/// 主窗口藏到托盘：浏览器窗口一起藏（owned window 不随 owner 的 SW_HIDE 自动隐藏，
/// 不藏就剩一个悬在桌面上的孤窗）。
pub(crate) fn hide_with_main(app: &AppHandle) {
    if let Some(browser) = app.get_webview_window(WEB_PANEL_WINDOW_LABEL) {
        match browser.hide() {
            Ok(()) => log::info!("[web-panel] hidden with main window"),
            Err(e) => log::warn!("[web-panel] hide failed: {e}"),
        }
    }
}

/// 主窗口回到前台：面板开着的浏览器窗口一起显示（调用方随后再给主窗口焦点——
/// 先显示浏览器窗口再聚焦主窗口，焦点才不会落进网页里）。
pub(crate) fn show_with_main(app: &AppHandle) {
    if let Some(browser) = app.get_webview_window(WEB_PANEL_WINDOW_LABEL) {
        if matches!(browser.is_visible(), Ok(false)) {
            match browser.show() {
                Ok(()) => log::info!("[web-panel] shown with main window"),
                Err(e) => log::warn!("[web-panel] show failed: {e}"),
            }
        }
    }
}

/// 窗口事件分流（`lib.rs` 的 `on_window_event` 把每张窗的事件都交过来）：
/// - 主窗口移动 / 缩放 → 浏览器窗口即时跟随（不等前端那一帧）；
/// - 浏览器窗口收到关闭请求（焦点在它上面时按 Alt+F4）→ 拦下、销毁、通知前端收面板；
///   它的 `CloseRequested` 绝不能走主窗口的「关闭到托盘 / 退出」分流；
/// - 浏览器窗口销毁 → 清落位。
pub(crate) fn on_window_event(window: &tauri::Window, event: &WindowEvent) {
    let app = window.app_handle();
    match (role_of(window.label()), event) {
        (Role::Main, WindowEvent::Moved(_)) => {
            if let (Some(placement), Some(browser)) =
                (placement(), app.get_webview_window(WEB_PANEL_WINDOW_LABEL))
            {
                if let Ok(main) = main_window(app) {
                    if let Ok(geometry) = main_geometry(&main) {
                        let (x, y) = placement.screen_position(&geometry);
                        if let Err(e) = browser.set_position(PhysicalPosition::new(x, y)) {
                            log::warn!("[web-panel] follow move failed: {e}");
                        }
                    }
                }
            }
        }
        (Role::Main, WindowEvent::Resized(_)) => {
            if let (Some(placement), Some(browser)) =
                (placement(), app.get_webview_window(WEB_PANEL_WINDOW_LABEL))
            {
                if let Ok(main) = main_window(app) {
                    if let Ok(geometry) = main_geometry(&main) {
                        let (x, y) = placement.position_after_resize(&geometry);
                        if let Err(e) = browser.set_position(PhysicalPosition::new(x, y)) {
                            log::warn!("[web-panel] follow resize failed: {e}");
                        }
                    }
                }
            }
        }
        (Role::Browser, WindowEvent::CloseRequested { api, .. }) => {
            api.prevent_close();
            log::info!("[web-panel] browser window close requested from system side → destroy");
            destroy_browser(app);
            set_placement(None);
            let _ = app
                .emit_to(MAIN_WINDOW_LABEL, EVENT_CLOSED, ())
                .map_err(|e| log::warn!("[web-panel] emit closed failed: {e}"));
        }
        (Role::Browser, WindowEvent::Destroyed) => {
            set_placement(None);
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 主窗口几何样例：无装饰，客户区原点 (100, 50)，外框 (92, 20) 1300×800。
    fn sample_geometry() -> MainGeometry {
        MainGeometry {
            inner_x: 100,
            inner_y: 50,
            outer_x: 92,
            outer_y: 20,
            outer_width: 1300,
            outer_height: 800,
        }
    }

    #[test]
    fn parse_http_url_accepts_http_and_https() {
        assert!(parse_http_url("http://172.16.57.212:3001/").is_ok());
        assert!(parse_http_url("https://example.com/a?b=1#frag").is_ok());
        assert!(parse_http_url("  http://example.com  ").is_ok());
    }

    #[test]
    fn parse_http_url_rejects_non_http_schemes_and_garbage() {
        assert!(parse_http_url("file:///C:/Windows/explorer.exe").is_err());
        assert!(parse_http_url("javascript:alert(1)").is_err());
        assert!(parse_http_url("ftp://example.com/pub").is_err());
        assert!(parse_http_url("about:blank").is_err());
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
        assert!(!ok("about:blank"));
        assert!(!ok("blob:https://example.com/uuid"));
    }

    #[test]
    fn clamp_size_keeps_positive_and_floors_at_one() {
        assert_eq!(clamp_size(640, 360), (640, 360));
        assert_eq!(clamp_size(0, -10), (1, 1));
    }

    #[test]
    fn data_dir_is_separate_from_main_webview_folder() {
        let local = PathBuf::from("C:/Users/me/AppData/Local/com.jishu-hub.app");
        let dir = data_dir_in(&local);
        assert_eq!(dir, local.join(DATA_DIR_NAME));
        assert_ne!(
            dir,
            local.join("EBWebView"),
            "不能与主 webview 共用用户数据目录"
        );
    }

    #[test]
    fn placement_tracks_anchor_and_right_gap() {
        let main = sample_geometry();
        // 面板宽 690、右缘 = 100+600+690 = 1390，距外框右缘 1392 为 2
        let p = Placement::from_bounds(600, 120, 690, 600, &main);
        assert_eq!(
            (p.anchor_x, p.anchor_y, p.width, p.height),
            (600, 120, 690, 600)
        );
        assert_eq!(p.right_gap, 2);
        // 下缘 = 50+120+600 = 770，距外框下缘 820 为 50
        assert_eq!(p.bottom_gap, 50);
        // 屏幕落位 = 客户区原点 + 锚点
        assert_eq!(p.screen_position(&main), (700, 170));
    }

    #[test]
    fn placement_follows_move_by_offset() {
        let main = sample_geometry();
        let p = Placement::from_bounds(600, 120, 690, 600, &main);
        // 主窗口移到别处：客户区原点 (500, 300)
        let moved = MainGeometry {
            inner_x: 500,
            inner_y: 300,
            outer_x: 492,
            outer_y: 270,
            ..main
        };
        assert_eq!(p.screen_position(&moved), (1100, 420));
    }

    #[test]
    fn placement_after_resize_hugs_right_edge_and_keeps_top() {
        let main = sample_geometry();
        let p = Placement::from_bounds(600, 120, 690, 600, &main);
        // 主窗口拉宽到 1600（右缘 1692）、拉高到 900：面板 x = 1692 - 2 - 690 = 1000，y 不变
        let resized = MainGeometry {
            outer_width: 1600,
            outer_height: 900,
            ..main
        };
        assert_eq!(p.position_after_resize(&resized), (1000, 170));
        // 缩窄到 1000（右缘 1092）：x = 1092 - 2 - 690 = 400
        let narrowed = MainGeometry {
            outer_width: 1000,
            ..main
        };
        assert_eq!(p.position_after_resize(&narrowed), (400, 170));
    }

    #[test]
    fn window_plan_is_an_owned_borderless_unfocused_window_with_its_own_dir() {
        let main = sample_geometry();
        let p = Placement::from_bounds(600, 120, 690, 600, &main);
        let url = "https://example.com/page".parse::<Url>().unwrap();
        let plan = BrowserWindowPlan::new(url.clone(), &p, &main, 1.5);
        assert_eq!(plan.label, WEB_PANEL_WINDOW_LABEL);
        assert_eq!(plan.owner_label, "main");
        assert_eq!(plan.url, url);
        assert!(!plan.decorations, "无边框：它是对齐面板区域的一块原生表面");
        assert!(!plan.shadow);
        assert!(plan.skip_taskbar, "不占任务栏 / Alt-Tab");
        assert!(!plan.resizable, "尺寸只由面板决定");
        assert!(plan.visible, "建窗即显示（否则 show() 会抢焦点）");
        assert!(!plan.focused, "不抢焦点：用户点完链接，焦点留在输入框");
        // 逻辑位置 = 物理 ÷ scale：屏幕 (700,170) 690×600 → (466.67, 113.33) 460×400
        assert_eq!(
            (
                plan.logical_x,
                plan.logical_y,
                plan.logical_width,
                plan.logical_height
            ),
            (466.67, 113.33, 460.0, 400.0)
        );
        // scale 异常（0 / NaN）按 1 算，不能除出 NaN
        let fallback = BrowserWindowPlan::new(url, &p, &main, 0.0);
        assert_eq!(fallback.logical_x, 700.0);
    }

    #[test]
    fn role_routing_separates_main_and_browser() {
        assert_eq!(role_of("main"), Role::Main);
        assert_eq!(role_of(WEB_PANEL_WINDOW_LABEL), Role::Browser);
        assert_eq!(role_of("floating-abc"), Role::Other);
    }

    /// 守卫（读源码做断言）：承载绝不能再回到「主窗口下 add_child 第二个 controller」——
    /// 那是批次01 三件灾难的病根；也绝不再引 `unstable`。只看生产代码段（测试段里的
    /// 字面量不算）。
    #[test]
    fn source_never_uses_child_webview_on_main_hwnd() {
        let src = include_str!("web_panel.rs");
        let production = src.split("#[cfg(test)]").next().unwrap_or("");
        let child_webview = format!(".add_{}", "child(");
        assert!(
            !production.contains(&child_webview),
            "web_panel.rs 生产代码不得再出现 Window::add_child（同一 HWND 双 controller）"
        );
        assert!(
            !production.contains("feature = \"unstable\""),
            "web_panel.rs 不得依赖 tauri unstable 特性"
        );
        assert!(
            production.contains(".parent(main)"),
            "浏览器窗口必须以主窗口为 owner（.parent(main)）"
        );
        assert!(
            production.contains(".data_directory("),
            "浏览器窗口必须有独立 data_directory（独立浏览器进程组）"
        );
        assert!(
            production.contains("NewWindowResponse::Deny"),
            "新窗口请求不得创建窗口（Deny；http(s) 转系统浏览器）"
        );
        assert!(
            production.contains(".on_navigation("),
            "导航白名单必须挂着（只放行 http(s)）"
        );
    }
}
