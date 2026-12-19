//! v0.10.0 需求7：关闭到托盘与退出保护。
//!
//! 用户原话：「首次关闭，支持最小化到托盘，默认支持记住此操作，可以取消勾选，设置中支持调整此设置。
//! 另外在退出的时候判断当前有没有正在执行的任务，如果有的话弹窗提醒」。
//!
//! - 关闭窗口一律先拦下，再按设置 `close_behavior` 分流：`tray` → 隐藏窗口（没有托盘就先建）；
//!   `quit` → 退出；没设过（`ask`）→ 发 `close-requested` 给前端弹「最小化到托盘 / 直接退出」，
//!   前端调 `resolve_close_request(choice, remember)`。
//! - 托盘只在第一次隐藏时创建（启动不常驻）：左键单击唤起窗口，菜单「显示主窗口 / 退出」；
//!   菜单文字跟着界面语言（界面语言一变，`commands::settings::save_language` 调 [`refresh_tray_labels`]）。
//! - 有「需要你处理」的任务时，托盘提示写条数和标题、图标右下角加红点（v0.10.1 需求1 C-5：
//!   窗口缩在托盘里也看得到有事；指挥台每有变化重算一遍）。
//! - 退出只有一个口子 [`request_quit`]（窗口 × 且设置为退出 / 托盘菜单 / 弹窗里的「直接退出」都走它）：
//!   有正在执行的任务（指挥台里执行中的步骤）或有回合在跑的会话 → 先把主窗口叫到前台，再发
//!   `quit-confirm-requested` 带清单和一次性令牌，前端确认后调 `confirm_quit(token)`；没有 → 直接退。
//!   弹窗在窗口里，窗口藏着或最小化时人看不见——不叫出来，「退出」就像没反应。
//!   更新安装的 `app.exit` 不经过这里（更新不该被拦）。
//! - 逻辑都在进程层：窗口藏起来以后会话与任务照常跑；前端只负责弹窗。
//! - 系统关机 / 注销不走这里（窗口被系统直接收走），不拦。

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use serde::Serialize;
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
/// 弹窗在主窗口里：窗口最小化着的时候先还原到前台（从任务栏缩略图点 × 的情形），
/// 否则弹窗弹在看不见的地方，点 × 像没反应。
fn emit_close_requested(app: &AppHandle, tray_unavailable: bool) {
    show_main_window(app);
    let _ = app.emit(
        "close-requested",
        serde_json::json!({ "trayUnavailable": tray_unavailable }),
    );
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

/// 托盘菜单的两项（建好之后才有）：界面语言变了就改它们的文字。
static TRAY_MENU_ITEMS: std::sync::OnceLock<(
    tauri::menu::MenuItem<tauri::Wry>,
    tauri::menu::MenuItem<tauri::Wry>,
)> = std::sync::OnceLock::new();

/// 界面语言变了：托盘菜单的两项换成新文字，托盘提示重算一遍。托盘还没建就什么都不做——
/// 建的时候按当时的语言取。
pub fn refresh_tray_labels(app: &AppHandle) {
    if let Some((show, quit)) = TRAY_MENU_ITEMS.get() {
        let (show_label, quit_label) = tray_labels();
        let _ = show.set_text(show_label);
        let _ = quit.set_text(quit_label);
    }
    request_tray_attention_refresh(app);
}

/// 建托盘（已有就什么都不做）。建好之后按「需要你处理」的任务写悬停提示（建的时候还不知道有事没事）。
pub fn ensure_tray(app: &AppHandle) -> Result<(), String> {
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    if app.tray_by_id(TRAY_ID).is_some() {
        return Ok(());
    }
    let (show_label, quit_label) = tray_labels();
    let show = MenuItem::with_id(app, "show", show_label, true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let quit = MenuItem::with_id(app, "quit", quit_label, true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let _ = TRAY_MENU_ITEMS.set((show.clone(), quit.clone()));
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
        .map_err(|e| e.to_string())?;
    request_tray_attention_refresh(app);
    Ok(())
}

// ── 托盘上的「需要你处理」提示（v0.10.1 需求1 C-5）──
//
// 左栏入口的角标数的是指挥台里「需要你处理」的任务；窗口缩进托盘以后那个角标看不见了。
// 这里把同一批任务带到托盘上：悬停提示三行（应用名 / 条数 / 标题，最近的在前），
// 有事时图标右下角多一个红点——不悬停也看得出有事。16 像素的图标里数字读不清，条数写在提示里。
// 托盘建着才管；指挥台每有变化、界面语言变了都重算一遍，和上次一样就不动托盘。

/// 托盘悬停提示的第一行；没有要处理的事时只有它。
const TRAY_TITLE: &str = "Jishu Hub";

/// Windows 给托盘悬停提示留的位置：128 个 UTF-16 单元，含结尾的 0。托盘库原样抄 128 个、
/// 不补 0——文案自己截在 127 以内。
const TRAY_TIP_MAX_UNITS: usize = 127;

/// 红点用主题里的错误色（`--static-state-error-602`，和标题栏「需要你处理」角标同色）；外圈一道白描边，
/// 深色浅色任务栏上都和图标隔得开。
const ATTENTION_DOT: [u8; 3] = [239, 68, 68];
const ATTENTION_RING: [u8; 3] = [255, 255, 255];

/// 托盘悬停提示（纯函数）：没有要处理的 → 应用名；有 → 应用名 / 条数 / 标题（最近的在前）。
pub fn tray_tooltip(lang_en: bool, titles: &[String]) -> String {
    if titles.is_empty() {
        return TRAY_TITLE.to_string();
    }
    let n = titles.len();
    let head = if lang_en {
        format!(
            "{TRAY_TITLE}\n{n} need{} your attention\n",
            if n == 1 { "s" } else { "" }
        )
    } else {
        format!("{TRAY_TITLE}\n{n} 项需要你处理\n")
    };
    let separator = if lang_en { ", " } else { "、" };
    let names: Vec<String> = titles.iter().map(|t| single_line(t)).collect();
    let budget = TRAY_TIP_MAX_UNITS - utf16_len(&head);
    format!("{head}{}", truncate_utf16(&names.join(separator), budget))
}

/// 悬停提示里标题只占一行：换行、制表符这类控制字符压成一个空格。
fn single_line(text: &str) -> String {
    text.split(char::is_control)
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

fn utf16_len(text: &str) -> usize {
    text.chars().map(char::len_utf16).sum()
}

/// 按 UTF-16 单元截到 `budget` 以内（含省略号），只在字的边界上截。
fn truncate_utf16(text: &str, budget: usize) -> String {
    if utf16_len(text) <= budget {
        return text.to_string();
    }
    let mut out = String::new();
    let mut used = 0;
    for ch in text.chars() {
        if used + ch.len_utf16() + 1 > budget {
            break;
        }
        out.push(ch);
        used += ch.len_utf16();
    }
    out.push('…');
    out
}

/// 托盘现在显示的：悬停提示 + 图标上有没有红点。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrayShown {
    pub tooltip: String,
    pub dot: bool,
}

impl TrayShown {
    pub fn for_attention(lang_en: bool, titles: &[String]) -> Self {
        Self {
            tooltip: tray_tooltip(lang_en, titles),
            dot: !titles.is_empty(),
        }
    }
}

/// 这次要不要动托盘（纯函数）：和上次显示的一样 → `None`。
pub fn tray_change(shown: Option<&TrayShown>, next: &TrayShown) -> Option<TrayShown> {
    (shown != Some(next)).then(|| next.clone())
}

/// 图标要不要换（纯函数）：建托盘时放的本来就是原图，所以第一次没有红点不用换；之后红点有无变了才换。
pub fn tray_icon_swap(shown: Option<&TrayShown>, next: &TrayShown) -> bool {
    shown.map_or(next.dot, |shown| shown.dot != next.dot)
}

/// 有要处理的事时托盘图标右下角多一个红点；没有 → 原图。
pub fn tray_icon_with_attention(
    base: &tauri::image::Image<'_>,
    attention: bool,
) -> tauri::image::Image<'static> {
    let mut rgba = base.rgba().to_vec();
    if attention {
        paint_attention_dot(&mut rgba, base.width(), base.height());
    }
    tauri::image::Image::new_owned(rgba, base.width(), base.height())
}

fn paint_attention_dot(rgba: &mut [u8], width: u32, height: u32) {
    let size = width.min(height) as f32;
    // 32 的图标：红点半径 6、描边 1、离边 1。比例按边长定，换一张更大更小的应用图标也说得过去。
    let radius = (size * 0.19).round().max(2.0);
    let ring = (size / 32.0).max(1.0);
    let outer = radius + ring;
    let (cx, cy) = (width as f32 - outer - 1.0, height as f32 - outer - 1.0);
    for y in 0..height {
        for x in 0..width {
            let dx = x as f32 + 0.5 - cx;
            let dy = y as f32 + 0.5 - cy;
            let distance = (dx * dx + dy * dy).sqrt();
            let ring_coverage = (outer - distance + 0.5).clamp(0.0, 1.0);
            if ring_coverage <= 0.0 {
                continue;
            }
            let at = ((y * width + x) * 4) as usize;
            let pixel = [rgba[at], rgba[at + 1], rgba[at + 2], rgba[at + 3]];
            let with_ring = blend_over(pixel, ATTENTION_RING, ring_coverage);
            let fill_coverage = (radius - distance + 0.5).clamp(0.0, 1.0);
            let painted = if fill_coverage > 0.0 {
                blend_over(with_ring, ATTENTION_DOT, fill_coverage)
            } else {
                with_ring
            };
            rgba[at..at + 4].copy_from_slice(&painted);
        }
    }
}

/// 直通 alpha 的「画上去」：`coverage` 是这一笔在这个像素上的覆盖比例（笔本身不透明）。
fn blend_over(dst: [u8; 4], src: [u8; 3], coverage: f32) -> [u8; 4] {
    let dst_alpha = dst[3] as f32 / 255.0;
    let rest = dst_alpha * (1.0 - coverage);
    let alpha = coverage + rest;
    let channel = |src: u8, dst: u8| -> u8 {
        if alpha > 0.0 {
            ((src as f32 * coverage + dst as f32 * rest) / alpha).round() as u8
        } else {
            0
        }
    };
    [
        channel(src[0], dst[0]),
        channel(src[1], dst[1]),
        channel(src[2], dst[2]),
        (alpha * 255.0).round() as u8,
    ]
}

/// 刷新托盘提示的轮次闸：同一时刻只刷一轮；刷新期间又来了请求，做完补一轮就够。
#[derive(Default)]
struct RefreshGate {
    running: bool,
    pending: bool,
}

impl RefreshGate {
    /// 这次刷新要不要我来做；已经有人在刷 → 记一笔，返回 false。
    fn claim(&mut self) -> bool {
        if self.running {
            self.pending = true;
            false
        } else {
            self.running = true;
            true
        }
    }

    /// 一轮做完：期间有人要过 → 还得再来一轮（true）；否则交还（false）。
    fn finish(&mut self) -> bool {
        if self.pending {
            self.pending = false;
            true
        } else {
            self.running = false;
            false
        }
    }
}

/// 托盘现在显示的那一份（写过之后才有）。
static TRAY_SHOWN: Mutex<Option<TrayShown>> = Mutex::new(None);
static TRAY_REFRESH: Mutex<RefreshGate> = Mutex::new(RefreshGate {
    running: false,
    pending: false,
});

/// 拿着托盘刷新闸的守卫（B2-16，2026-12-09 评审）：`claim_tray_refresh` 抢到后交到
/// 手上，正常路径 finish() 一轮轮续下去；拿着它的后台任务半路 panic 时，守卫随展开
/// 被丢下，Drop 把 `running` 放回去——不然闸永远关着，之后所有刷新只记一笔再也不
/// 跑，托盘提示冻到重启。守卫要能活着穿过 spawn 进后台任务，锁带不了，所以只能
/// 盯着全局闸（[`TRAY_REFRESH`]）复位；Drop 里再放一次对正常路径无妨（幂等）。
struct TrayRefreshClaim {
    /// 闸还在手上：finish 交还后置 false（之后的 Drop 不再碰闸）；续轮保持 true。
    held: bool,
}

/// 在全局闸上抢一轮刷新；抢不到（已有人在刷，请求被记成 pending，那一轮做完会补上）
/// 返回 None。
fn claim_tray_refresh() -> Option<TrayRefreshClaim> {
    if lock_tray(&TRAY_REFRESH).claim() {
        Some(TrayRefreshClaim { held: true })
    } else {
        None
    }
}

impl TrayRefreshClaim {
    /// 一轮做完：期间有人要过 → 还得再来一轮（true，闸权继续在手）；否则交还（false）。
    fn finish(&mut self) -> bool {
        let continued = lock_tray(&TRAY_REFRESH).finish();
        if !continued {
            self.held = false; // 交还干净，Drop 不再碰闸（免得把别人刚抢到的闸放了）
        }
        continued
    }
}

impl Drop for TrayRefreshClaim {
    fn drop(&mut self) {
        if self.held {
            lock_tray(&TRAY_REFRESH).running = false;
        }
    }
}
/// 带红点的图标：按应用图标画一次，之后复用（None = 应用图标缺失）。
static TRAY_ICON_DOTTED: std::sync::OnceLock<Option<tauri::image::Image<'static>>> =
    std::sync::OnceLock::new();

fn lock_tray<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 托盘建着的话，按「需要你处理」的任务改悬停提示和图标上的红点。托盘没建就什么都不做。
/// 读档案放在阻塞线程池里，主线程不等；刷新期间又来了请求，做完再补一轮。
/// B2-16：抢闸拿到的是 [`TrayRefreshClaim`] 守卫——任务半路 panic（守卫随展开被
/// 丢下）闸也交还，之后的刷新照常跑。
pub fn request_tray_attention_refresh(app: &AppHandle) {
    if app.tray_by_id(TRAY_ID).is_none() {
        return;
    }
    let Some(mut claim) = claim_tray_refresh() else {
        return;
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            refresh_tray_attention(&app).await;
            if !claim.finish() {
                break;
            }
        }
    });
}

/// 刷一轮。读不到档案就不动托盘（宁可留着上一份提示，也不把有事说成没事）。
async fn refresh_tray_attention(app: &AppHandle) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };
    let titles = match crate::commands::command_center::attention_titles_for_tray(app).await {
        Ok(titles) => titles,
        Err(e) => {
            log::warn!("[tray] 读不到「需要你处理」的任务，托盘提示没改：{e}");
            return;
        }
    };
    let lang_en = hub::load_language().ok().flatten().as_deref() == Some("en");
    let next = TrayShown::for_attention(lang_en, &titles);
    let (update, swap) = {
        let shown = lock_tray(&TRAY_SHOWN);
        (
            tray_change(shown.as_ref(), &next),
            tray_icon_swap(shown.as_ref(), &next),
        )
    };
    let Some(update) = update else {
        return;
    };
    let tooltip_ok = tray
        .set_tooltip(Some(update.tooltip.clone()))
        .map_err(|e| log::warn!("[tray] 悬停提示没写上去：{e}"))
        .is_ok();
    let icon_ok = if !swap {
        true
    } else {
        let icon = if update.dot {
            dotted_tray_icon(app)
        } else {
            app.default_window_icon().cloned()
        };
        icon.map(|icon| {
            tray.set_icon(Some(icon))
                .map_err(|e| log::warn!("[tray] 图标没换上去：{e}"))
                .is_ok()
        })
        .unwrap_or_else(|| {
            log::warn!("[tray] 没有应用图标，托盘图标换不了");
            false
        })
    };
    if tooltip_ok && icon_ok {
        // 写成了才记「已经显示过这一份」：没写成的不记，下次有变化再来一遍
        *lock_tray(&TRAY_SHOWN) = Some(next);
        log::info!(
            "[tray] 悬停提示改成 {:?}（图标{}红点）",
            update.tooltip,
            if update.dot { "带" } else { "不带" }
        );
    } else {
        log::warn!(
            "[tray] 托盘没改全，这次不算显示过：提示 {}、图标 {}",
            if tooltip_ok { "写上了" } else { "没写上" },
            if icon_ok { "换上了" } else { "没换上" }
        );
    }
}

fn dotted_tray_icon(app: &AppHandle) -> Option<tauri::image::Image<'static>> {
    TRAY_ICON_DOTTED
        .get_or_init(|| {
            let base = app.default_window_icon()?;
            Some(tray_icon_with_attention(base, true))
        })
        .clone()
}

// ── 退出保护 ──

/// 「正在执行」清单里的一项（发给前端的形状）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RunningItem {
    /// "task"：指挥台里执行中的步骤；"session"：有回合在跑的会话。
    pub kind: &'static str,
    /// 标题：任务 = 任务标题；会话 = 会话名（取不到就是会话号的前 8 位）。
    pub title: String,
    /// 说明：任务 = 步骤标题 · 项目路径；会话 = 智能体名 · 项目目录。
    pub detail: String,
}

/// 执行中的步骤（给人看的字段已经取好）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunningStepBrief {
    pub task_title: String,
    pub step_title: String,
    pub project_path: String,
    /// 这一步正在用的会话号。
    pub session_id: Option<String>,
    /// 所属任务停在「方案待确认」：重启后这一步只是排回队列、要等人确认方案才会执行
    /// （巡检不推进这种任务的步骤），不算「会自动接着跑」。
    pub held: bool,
}

/// 有回合在跑的会话（给人看的字段已经取好）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunningSessionBrief {
    pub session_id: String,
    /// 会话名；取不到就是 None。
    pub title: Option<String>,
    pub agent_name: String,
    pub project_name: String,
}

fn short_session_id(session_id: &str) -> String {
    session_id.chars().take(8).collect()
}

/// 把执行中的步骤和有回合在跑的会话合成一份清单（纯函数）：
/// 步骤自己的会话不重复列（那一条回合就是这个步骤在跑）；同一个会话也只列一次——
/// 新会话的第一回合里进程表有临时号和真实号两条（[`crate::chat::running_turn_sessions`]
/// 都报成真实会话号），不合并的话弹窗里这一行会出现两遍。
pub fn merge_running_items(
    steps: &[RunningStepBrief],
    sessions: &[RunningSessionBrief],
) -> Vec<RunningItem> {
    let step_sessions: Vec<&str> = steps
        .iter()
        .filter_map(|step| step.session_id.as_deref())
        .collect();
    let mut items: Vec<RunningItem> = steps
        .iter()
        .map(|step| RunningItem {
            kind: "task",
            title: step.task_title.clone(),
            detail: format!("{} · {}", step.step_title, step.project_path),
        })
        .collect();
    let mut listed_sessions: Vec<&str> = Vec::new();
    items.extend(sessions.iter().filter_map(|session| {
        if step_sessions.contains(&session.session_id.as_str())
            || listed_sessions.contains(&session.session_id.as_str())
        {
            return None;
        }
        listed_sessions.push(&session.session_id.as_str());
        Some(RunningItem {
            kind: "session",
            title: session
                .title
                .clone()
                .unwrap_or_else(|| short_session_id(&session.session_id)),
            detail: format!("{} · {}", session.agent_name, session.project_name),
        })
    }));
    items
}

/// 退出弹窗按哪种说法说（纯函数）：清单里有执行中的步骤、且指挥台「重启后自动重试」开着
/// （v0.10.0 一页纸批注第 7 条，默认开）→ 这些步骤下次启动会自动重新执行，弹窗不能说
/// 「不会自动接着跑」。普通会话的回合重启后不接着跑，所以只有会话时不算；所属任务在等
/// 方案确认的步骤也不算（重启后排回队列、等人确认，见 [`RunningStepBrief::held`]）。
pub fn steps_auto_resume(steps: &[RunningStepBrief], auto_retry_after_restart: bool) -> bool {
    auto_retry_after_restart && steps.iter().any(|step| !step.held)
}

static PENDING_QUIT: Mutex<Option<String>> = Mutex::new(None);
static QUIT_COUNTER: AtomicU64 = AtomicU64::new(0);

fn pending_quit<T>(f: impl FnOnce(&mut Option<String>) -> T) -> T {
    let mut guard = PENDING_QUIT
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    f(&mut guard)
}

/// 这次退出要先等人确认：记下一次性令牌（确认时原样带回，别的事件绕不过去）。
pub fn begin_quit_confirmation() -> String {
    let token = format!(
        "{:x}-{}",
        crate::util::now_ms(),
        QUIT_COUNTER.fetch_add(1, Ordering::Relaxed)
    );
    pending_quit(|pending| *pending = Some(token.clone()));
    token
}

/// 令牌对得上 → 清掉并放行；对不上（已经确认过 / 被取消过 / 伪造的）→ 不放行。
pub fn take_quit_token(token: &str) -> bool {
    pending_quit(|pending| {
        if pending.as_deref() == Some(token) {
            *pending = None;
            true
        } else {
            false
        }
    })
}

/// 用户选了「继续等待」：这次退出请求作废。
pub fn cancel_quit_confirmation(token: &str) {
    pending_quit(|pending| {
        if pending.as_deref() == Some(token) {
            *pending = None;
        }
    });
}

/// 退出（同步入口：窗口 × 且设置为退出、托盘菜单、弹窗里的「直接退出」）。
pub fn quit_now(app: &AppHandle) {
    tauri::async_runtime::spawn(request_quit(app.clone()));
}

/// 退出（唯一口子）。有正在执行的任务或有回合在跑的会话 → 发 `quit-confirm-requested`
/// 让前端确认；没有 → 直接退。
pub async fn request_quit(app: AppHandle) -> Result<(), String> {
    let (items, steps) = collect_running_items(&app).await;
    if items.is_empty() {
        // 退之前把自己从活实例表里删掉（v0.10.2 需求16）：下一个实例不用等心跳过期就能接管。
        crate::commands::command_center::note_app_exiting(&app);
        app.exit(0);
        return Ok(());
    }
    let token = begin_quit_confirmation();
    // 清单里有任务步骤、且指挥台「重启后自动重试」开着：告诉前端按「下次启动会自动接着跑」说
    // （默认文案说的是「不会接着跑」，对不上）。
    let steps_auto_resume = steps_auto_resume(
        &steps,
        crate::command_center::settings::load().auto_retry_after_restart,
    );
    // 确认弹窗在主窗口里：窗口缩在托盘 / 最小化时先把它叫到前台——不然从托盘点「退出」
    // 程序不退、屏幕上什么也不出现，像按钮坏了（收口批真实路径复现）。
    show_main_window(&app);
    if let Err(e) = app.emit(
        "quit-confirm-requested",
        serde_json::json!({ "token": token, "items": items, "stepsAutoResume": steps_auto_resume }),
    ) {
        // 送不到前端就没人能确认：宁可不退（窗口留着），也不在有任务在跑时悄悄退掉。
        log::error!("[window] 退出确认请求发不出去，这次退出取消: {e}");
        cancel_quit_confirmation(&token);
    }
    Ok(())
}

/// 前端「仍然退出」：令牌对上才退。
pub fn confirm_quit(app: &AppHandle, token: &str) -> Result<(), String> {
    if take_quit_token(token) {
        crate::commands::command_center::note_app_exiting(app);
        app.exit(0);
        Ok(())
    } else {
        Err("这次退出请求已经失效，请重新操作".to_string())
    }
}

/// 这家智能体给人看的名字；没登记 / 读不了 → 原样用智能体 id。
fn agent_display_name(registry: &crate::agent::AgentRegistry, agent_id: &str) -> String {
    registry
        .require_agent(agent_id)
        .map(|agent| agent.info().display_name)
        .unwrap_or_else(|_| agent_id.to_string())
}

/// 会话名：问这家智能体的适配器（会话记录是各家的私有数据，共享层不去某一家的目录里找——
/// 收口批评审 P1：此前写死内置智能体的目录，别家智能体的会话在清单里显示成一串编号）。
/// 智能体没登记 / 读不了 → None（清单显示会话号）。
fn session_title_of(
    registry: Option<&crate::agent::AgentRegistry>,
    session: &crate::chat::ActiveChatSession,
) -> Option<String> {
    let registry = registry?;
    registry
        .require_agent(&session.agent_id)
        .ok()?
        .session_display_title(&session.session_id, &session.project_encoded)
}

/// 汇总「正在执行」的清单：指挥台里执行中的步骤 + 有回合在跑的会话。
/// 会话名要读会话记录，放阻塞线程池里做。返回（给前端的清单, 执行中的步骤）——后者用来
/// 判断这些步骤重启后会不会自动接着跑（[`steps_auto_resume`]）。
async fn collect_running_items(app: &AppHandle) -> (Vec<RunningItem>, Vec<RunningStepBrief>) {
    let sessions = crate::chat::running_turn_sessions(app);
    let registry: Option<std::sync::Arc<crate::agent::AgentRegistry>> = app
        .try_state::<Mutex<crate::AppState>>()
        .and_then(|state| state.lock().ok().map(|state| state.registry.clone()));
    let agent_names: std::collections::HashMap<String, String> = registry
        .as_deref()
        .map(|registry| {
            sessions
                .iter()
                .map(|session| {
                    (
                        session.agent_id.clone(),
                        agent_display_name(registry, &session.agent_id),
                    )
                })
                .collect()
        })
        .unwrap_or_default();
    let steps = crate::commands::command_center::running_steps_for_quit(app)
        .await
        .into_iter()
        .map(|(task, step)| RunningStepBrief {
            task_title: task.title,
            step_title: step.title,
            project_path: step.project_path,
            session_id: step.session_id,
            held: task.status == crate::command_center::TaskStatus::Confirming,
        })
        .collect::<Vec<_>>();
    let briefs = tauri::async_runtime::spawn_blocking(move || {
        sessions
            .iter()
            .map(|session| {
                let project_path = crate::project::decode_project_path(&session.project_encoded);
                RunningSessionBrief {
                    session_id: session.session_id.clone(),
                    title: session_title_of(registry.as_deref(), session),
                    agent_name: agent_names
                        .get(&session.agent_id)
                        .cloned()
                        .unwrap_or_else(|| session.agent_id.clone()),
                    project_name: std::path::Path::new(&project_path)
                        .file_name()
                        .map(|name| name.to_string_lossy().to_string())
                        .unwrap_or(project_path),
                }
            })
            .collect::<Vec<_>>()
    })
    .await
    .unwrap_or_default();
    (merge_running_items(&steps, &briefs), steps)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 令牌用例共用同一个进程级状态：串行跑。
    static SERIAL: Mutex<()> = Mutex::new(());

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

    #[test]
    fn quit_token_is_one_shot_and_must_match() {
        let _serial = SERIAL
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let token = begin_quit_confirmation();
        assert!(!token.is_empty());
        // 错的令牌不放行，这次请求还在
        assert!(!take_quit_token("forged"));
        assert!(take_quit_token(&token), "对的令牌放行");
        // 一次性：同一个令牌再来一次不放行
        assert!(!take_quit_token(&token));
        // 「继续等待」之后令牌作废
        let token = begin_quit_confirmation();
        cancel_quit_confirmation(&token);
        assert!(!take_quit_token(&token));
    }

    #[test]
    fn running_items_merge_steps_and_sessions_without_double_counting() {
        let steps = vec![
            RunningStepBrief {
                task_title: "重构登录".to_string(),
                step_title: "步骤 1 梳理现状".to_string(),
                project_path: "D:/repo".to_string(),
                session_id: Some("sess-step".to_string()),
                held: false,
            },
            RunningStepBrief {
                task_title: "写文档".to_string(),
                step_title: "步骤 2".to_string(),
                project_path: "D:/docs".to_string(),
                session_id: None,
                held: false,
            },
        ];
        let sessions = vec![
            RunningSessionBrief {
                session_id: "sess-step".to_string(),
                title: Some("步骤自己的会话".to_string()),
                agent_name: "Jishu Agent".to_string(),
                project_name: "repo".to_string(),
            },
            RunningSessionBrief {
                session_id: "20251202_120000_abcdef12".to_string(),
                title: None,
                agent_name: "Claude Code".to_string(),
                project_name: "hub".to_string(),
            },
        ];
        let items = merge_running_items(&steps, &sessions);
        assert_eq!(
            items,
            vec![
                RunningItem {
                    kind: "task",
                    title: "重构登录".to_string(),
                    detail: "步骤 1 梳理现状 · D:/repo".to_string(),
                },
                RunningItem {
                    kind: "task",
                    title: "写文档".to_string(),
                    detail: "步骤 2 · D:/docs".to_string(),
                },
                RunningItem {
                    kind: "session",
                    title: "20251202".to_string(),
                    detail: "Claude Code · hub".to_string(),
                },
            ]
        );
        // 什么都没有 → 空清单（调用方据此直接退）
        assert!(merge_running_items(&[], &[]).is_empty());
    }

    /// 新会话的第一回合里进程表有临时号和真实号两条、报出来是同一个真实会话号——
    /// 清单里同一个会话只列一次（R7-CP4 实测：弹窗里同一行出现两遍）。
    #[test]
    fn running_items_list_a_double_keyed_session_once() {
        let brief = |session_id: &str, title: Option<&str>| RunningSessionBrief {
            session_id: session_id.to_string(),
            title: title.map(str::to_string),
            agent_name: "Jishu Agent".to_string(),
            project_name: "JishuProjects".to_string(),
        };
        let items = merge_running_items(
            &[],
            &[
                brief("01a2379a-8e27", Some("数到 600")),
                brief("01a2379a-8e27", Some("数到 600")),
                brief("01a2379b-1111", None),
                brief("01a2379a-8e27", Some("数到 600")),
            ],
        );
        assert_eq!(
            items
                .iter()
                .map(|item| (item.kind, item.title.as_str()))
                .collect::<Vec<_>>(),
            vec![("session", "数到 600"), ("session", "01a2379b")],
        );
    }

    /// 一页纸批注第 7 条：清单里有执行中的步骤、且指挥台「重启后自动重试」开着 → 弹窗按
    /// 「任务步骤下次启动会自动接着跑」说；开关关着、或者清单里只有普通会话 → 还是原来的说法。
    /// 所属任务在等方案确认的步骤不算：重启后只是排回队列、要等人确认方案才会执行。
    #[test]
    fn quit_dialog_switches_copy_only_when_task_steps_will_resume() {
        let step = |held: bool| RunningStepBrief {
            task_title: "重构登录".to_string(),
            step_title: "步骤 1".to_string(),
            project_path: String::new(),
            session_id: None,
            held,
        };
        assert!(steps_auto_resume(&[step(false)], true));
        assert!(
            !steps_auto_resume(&[step(false)], false),
            "开关关着：不会自动接着跑"
        );
        assert!(
            !steps_auto_resume(&[], true),
            "只有普通会话：它们的回合重启后不接着跑"
        );
        assert!(
            !steps_auto_resume(&[step(true)], true),
            "任务在等方案确认：步骤重启后要等人，不会自己接着跑"
        );
        assert!(
            steps_auto_resume(&[step(true), step(false)], true),
            "还有一步所属的任务不在等确认：那一步会接着跑"
        );
    }

    // ── 托盘上的「需要你处理」提示（v0.10.1 需求1 C-5）──

    fn titles(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn tray_tooltip_is_just_the_app_name_when_nothing_waits() {
        assert_eq!(tray_tooltip(false, &[]), "Jishu Hub");
        assert_eq!(tray_tooltip(true, &[]), "Jishu Hub");
    }

    /// 三行：应用名 / 条数 / 标题（最近的在前）。条数和左栏入口的角标同一个口径。
    #[test]
    fn tray_tooltip_counts_and_names_what_waits() {
        assert_eq!(
            tray_tooltip(false, &titles(&["修登录页"])),
            "Jishu Hub\n1 项需要你处理\n修登录页"
        );
        assert_eq!(
            tray_tooltip(false, &titles(&["修登录页", "写周报", "整理仓库"])),
            "Jishu Hub\n3 项需要你处理\n修登录页、写周报、整理仓库"
        );
    }

    /// 英文界面下托盘也说英文，用的还是界面上「需要你处理」的那个词面。
    #[test]
    fn tray_tooltip_speaks_english_in_the_english_interface() {
        assert_eq!(
            tray_tooltip(true, &titles(&["Fix the login page"])),
            "Jishu Hub\n1 needs your attention\nFix the login page"
        );
        assert_eq!(
            tray_tooltip(true, &titles(&["Fix the login page", "Write the report"])),
            "Jishu Hub\n2 need your attention\nFix the login page, Write the report"
        );
    }

    /// Windows 只给悬停提示 128 个位置（含结尾的 0），托盘库不替我们截断：标题再长，条数要留全，
    /// 结尾用省略号收住；不把一个字劈成两半，放得下的字放满。
    #[test]
    fn tray_tooltip_stays_inside_what_windows_shows() {
        let units = |s: &str| s.chars().map(char::len_utf16).sum::<usize>();
        let long = "很".repeat(200);
        let tip = tray_tooltip(false, &titles(&[&long, "第二个"]));
        assert!(units(&tip) <= TRAY_TIP_MAX_UNITS, "超了：{}", units(&tip));
        assert!(tip.ends_with('…'), "截断处要有省略号：{tip:?}");
        assert!(
            tip.starts_with("Jishu Hub\n2 项需要你处理\n很"),
            "条数不能被截掉：{tip:?}"
        );
        // 只有 emoji（每个占两个位置）的标题：截断后每个字符还是完整的，而且放满了
        let emoji = "😀".repeat(100);
        let tip = tray_tooltip(false, &titles(&[&emoji]));
        let body = tip.strip_suffix('…').expect("这么长的标题该被截");
        assert!(
            units(body) + 1 <= TRAY_TIP_MAX_UNITS,
            "超了：{}",
            units(&tip)
        );
        assert!(
            units(&format!("{body}😀…")) > TRAY_TIP_MAX_UNITS,
            "还能再放一个字却没放"
        );
        assert!(body.ends_with('😀'), "把一个字劈成了两半：{body:?}");
    }

    /// 悬停提示固定三行：标题里的换行、制表符压成空格，不让标题自己另起一行；两头的空格去掉。
    #[test]
    fn tray_tooltip_keeps_each_part_on_its_own_line() {
        assert_eq!(
            tray_tooltip(false, &titles(&["第一行\r\n第二行\t缩进"])),
            "Jishu Hub\n1 项需要你处理\n第一行 第二行 缩进"
        );
        assert_eq!(
            tray_tooltip(false, &titles(&["  第一行 \r\n\r\n 第二行  "])),
            "Jishu Hub\n1 项需要你处理\n第一行 第二行"
        );
    }

    /// 显示过的那一份和这次一样就不动托盘；条数变了、都处理完了、换了界面语言才再写。
    #[test]
    fn tray_is_left_alone_when_nothing_changed() {
        let busy = TrayShown::for_attention(false, &titles(&["修登录页"]));
        assert_eq!(
            busy,
            TrayShown {
                tooltip: "Jishu Hub\n1 项需要你处理\n修登录页".to_string(),
                dot: true,
            }
        );
        // 刚建出来：总是要写一遍
        assert_eq!(tray_change(None, &busy), Some(busy.clone()));
        // 没变：不动
        assert_eq!(tray_change(Some(&busy), &busy), None);
        // 都处理完了：提示回到应用名、红点收掉
        let calm = TrayShown::for_attention(false, &[]);
        assert_eq!(
            calm,
            TrayShown {
                tooltip: "Jishu Hub".to_string(),
                dot: false,
            }
        );
        assert_eq!(tray_change(Some(&busy), &calm), Some(calm.clone()));
        // 又多了一件：提示要改（条数和多出来的那个标题都写对）
        let busier = TrayShown::for_attention(false, &titles(&["修登录页", "写周报"]));
        assert_eq!(
            busier.tooltip,
            "Jishu Hub\n2 项需要你处理\n修登录页、写周报"
        );
        assert_eq!(tray_change(Some(&busy), &busier), Some(busier));
        // 换了界面语言、条数没变：提示也要改
        let english = TrayShown::for_attention(true, &titles(&["修登录页"]));
        assert_eq!(
            english.tooltip,
            "Jishu Hub\n1 needs your attention\n修登录页"
        );
        assert_eq!(tray_change(Some(&busy), &english), Some(english));
    }

    /// 图标只在「红点出现 / 红点收掉」时换：条数变了、语言换了都不用动图标。
    #[test]
    fn tray_icon_swaps_only_when_the_dot_appears_or_leaves() {
        let calm = TrayShown::for_attention(false, &[]);
        let busy = TrayShown::for_attention(false, &titles(&["修登录页"]));
        let busier = TrayShown::for_attention(false, &titles(&["修登录页", "写周报"]));
        let english = TrayShown::for_attention(true, &titles(&["修登录页"]));
        assert!(
            !tray_icon_swap(None, &calm),
            "刚建出来、没有要处理的：建托盘时放的本来就是原图"
        );
        assert!(
            tray_icon_swap(None, &busy),
            "刚建出来就有要处理的：换成带红点的"
        );
        assert!(!tray_icon_swap(Some(&busy), &busier), "条数变了、红点还在");
        assert!(!tray_icon_swap(Some(&busy), &english), "语言换了、红点还在");
        assert!(tray_icon_swap(Some(&busy), &calm), "都处理完了：换回原图");
        assert!(tray_icon_swap(Some(&calm), &busy), "又有事了：换上红点");
    }

    /// 事件成串来的时候一轮刷新只读一次档案；刷新期间又来了，做完补一轮就够（补完不再滚雪球）。
    #[test]
    fn tray_refresh_gate_coalesces_a_burst_into_one_extra_round() {
        let mut gate = RefreshGate::default();
        assert!(gate.claim(), "没人在刷新：我来");
        assert!(!gate.claim(), "正在刷新：记一笔");
        assert!(!gate.claim(), "又来一笔：还是只记一笔");
        assert!(gate.finish(), "期间被要过：补一轮");
        assert!(!gate.finish(), "补的这一轮没人再要：交还");
        assert!(gate.claim(), "交还之后接得上");
        assert!(!gate.finish(), "中间没人要：直接交还");
        assert!(gate.claim(), "上一次交还干净了");
        assert!(!gate.finish());
        assert!(gate.claim(), "重复交还之后也接得上");
    }

    /// B2-16（2026-12-09 评审）：拿着闸的后台任务半路 panic，闸也要交还——守卫随
    /// panic 展开被丢下，Drop 把 `running` 放回去，下一次刷新照常跑。修复前只有
    /// finish 能交还：panic 之后 `running` 永远是 true，之后所有刷新只记一笔再也不
    /// 跑，托盘提示冻到重启。用例走全局闸（ [`TRAY_REFRESH`] ）——生产路径抢闸、
    /// 交还就是这一对函数，守卫又只认全局闸；这条是唯一动全局闸的用例，收尾交还干净。
    #[test]
    fn tray_refresh_claim_survives_a_panicking_holder() {
        let claim = claim_tray_refresh().expect("空闸要抢得到");
        assert!(claim_tray_refresh().is_none(), "闸在手：请求只记一笔");
        // 模拟拿着闸的后台任务半路 panic：守卫随展开被丢下。
        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
            let _claim = claim;
            panic!("后台任务半路炸了");
        }));
        assert!(panicked.is_err(), "模拟的 panic 要真的炸出来");
        // panic 之后闸要能再抢到（修复前 running 永远是 true，这里抢不到）。panic 期间
        // 记下过一笔请求（闸在手时 claim 只记一笔）：接手的这一轮做完还要补一轮把它
        // 消化掉——这正是「不丢最后一轮」的语义；补完没人再要，交还干净。
        let mut claim = claim_tray_refresh().expect("panic 之后闸要能再抢到");
        assert!(claim.finish(), "panic 期间记下的那笔要补一轮");
        assert!(!claim.finish(), "补完没人再要：交还");
    }

    fn solid(w: u32, h: u32, rgba: [u8; 4]) -> tauri::image::Image<'static> {
        tauri::image::Image::new_owned(rgba.repeat((w * h) as usize), w, h)
    }

    #[test]
    fn tray_icon_is_the_original_when_nothing_waits() {
        let base = solid(32, 32, [10, 20, 30, 255]);
        let out = tray_icon_with_attention(&base, false);
        assert_eq!(out.rgba(), base.rgba());
        assert_eq!((out.width(), out.height()), (32, 32));
    }

    /// 红点画在右下角：圆心纯红、是个圆、外面一圈浅色描边、不贴图标边；左上四分之三一个像素都不动。
    #[test]
    fn tray_icon_gets_one_red_dot_in_the_bottom_right_corner() {
        let base = [10u8, 20, 30, 255];
        let out = tray_icon_with_attention(&solid(32, 32, base), true);
        assert_eq!((out.width(), out.height()), (32, 32));
        let px = |x: usize, y: usize| -> [u8; 4] {
            out.rgba()[y * 128 + x * 4..y * 128 + x * 4 + 4]
                .try_into()
                .unwrap()
        };
        let red = [239u8, 68, 68, 255];
        assert_eq!(px(23, 23), red, "圆心要纯红");
        assert_eq!(px(24, 24), red, "圆心要纯红");
        // 左上四分之三（图标的花纹都在那儿）
        for y in 0..16 {
            for x in 0..32 {
                assert_eq!(px(x, y), base, "({x},{y}) 不该被动");
            }
        }
        for y in 16..32 {
            for x in 0..16 {
                assert_eq!(px(x, y), base, "({x},{y}) 不该被动");
            }
        }
        // 圆的：过圆心那一行、那一列纯红的像素一样多；斜方向上够不到那么远（方的就够得到）
        let run = (0..32).filter(|&x| px(x, 23) == red).count();
        let column = (0..32).filter(|&y| px(23, y) == red).count();
        assert_eq!(run, column, "一行 {run}、一列 {column}");
        assert!(
            (9..=13).contains(&run),
            "红点在 32 的图标里直径 11 左右：{run}"
        );
        assert_ne!(px(28, 28), red, "斜方向 4.5 个像素外不该还是纯红");
        // 被动过的像素都在右下角那一块里，而且不贴边
        let mut touched = Vec::new();
        for y in 0..32 {
            for x in 0..32 {
                if px(x, y) != base {
                    touched.push((x, y));
                }
            }
        }
        assert!(
            touched.iter().all(|&(x, y)| x >= 16 && y >= 16),
            "动到左上去了：{touched:?}"
        );
        assert!(
            touched.iter().all(|&(x, y)| x < 31 && y < 31),
            "贴到图标边上了：{touched:?}"
        );
        assert!(
            touched.len() >= 100,
            "红点连描边要看得见：{}",
            touched.len()
        );
        // 红点外圈是浅色描边，把它和图标底色隔开
        let ring: Vec<[u8; 4]> = touched
            .iter()
            .filter(|&&p| px(p.0, p.1) != red)
            .map(|&p| px(p.0, p.1))
            .collect();
        assert!(
            ring.iter().any(|c| c[0] > 200 && c[1] > 200 && c[2] > 200),
            "描边要是浅色：{ring:?}"
        );
    }

    /// 红点跟着图标边长放大缩小：应用图标换成 16 或 64 的，圆心和「离圆心半个半径」的地方都还是纯红；
    /// 再往外（描边之外）不再是红——半径写大了这一条红。
    #[test]
    fn tray_dot_scales_with_the_icon() {
        for (size, red, not_red) in [
            (16usize, [(11usize, 11usize), (9, 11)], [(11, 5)]),
            (64, [(48, 49), (38, 49)], [(31, 49)]),
        ] {
            let out =
                tray_icon_with_attention(&solid(size as u32, size as u32, [10, 20, 30, 255]), true);
            let px = |x: usize, y: usize| -> [u8; 4] {
                out.rgba()[(y * size + x) * 4..(y * size + x) * 4 + 4]
                    .try_into()
                    .unwrap()
            };
            for (x, y) in red {
                assert_eq!(
                    px(x, y),
                    [239, 68, 68, 255],
                    "{size} 的图标：({x},{y}) 该是纯红"
                );
            }
            for (x, y) in not_red {
                assert_ne!(
                    px(x, y),
                    [239, 68, 68, 255],
                    "{size} 的图标：({x},{y}) 该在红点之外"
                );
                assert_eq!(
                    px(x, y),
                    [10, 20, 30, 255],
                    "{size} 的图标：({x},{y}) 不该被动"
                );
            }
        }
    }

    /// 图标圆角外头是透明的：红点压上去，半透明的边颜色还是红、不是发黑（直通 alpha 的混合）。
    #[test]
    fn tray_dot_keeps_its_colour_over_transparent_pixels() {
        assert_eq!(
            blend_over([0, 0, 0, 0], [239, 68, 68], 0.5),
            [239, 68, 68, 128]
        );
        assert_eq!(
            blend_over([10, 20, 30, 255], [239, 68, 68], 0.5),
            [125, 44, 49, 255]
        );
        assert_eq!(
            blend_over([10, 20, 30, 255], [239, 68, 68], 1.0),
            [239, 68, 68, 255]
        );
        assert_eq!(
            blend_over([10, 20, 30, 255], [239, 68, 68], 0.0),
            [10, 20, 30, 255]
        );
    }

    // 这里有过一条守卫用例（vendored_tray_icon_sets_the_struct_size_on_windows）：盯着临时放在仓库里的那份
    // tray-icon 0.23.1 补丁——它没填结构体大小 cbSize，Windows 上托盘提示到 64 个字符被硬截。Tauri 升到
    // 2.13（D13 甲）之后用的是修好的托盘库，补丁和这条用例一起撤了。提示完不完整现在由场景包 `tray`
    // 在真机上读「真正弹出来的提示」来验。
}
