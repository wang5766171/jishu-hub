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

/// 界面语言变了：托盘菜单的两项换成新文字。托盘还没建就什么都不做——建的时候按当时的语言取。
pub fn refresh_tray_labels() {
    if let Some((show, quit)) = TRAY_MENU_ITEMS.get() {
        let (show_label, quit_label) = tray_labels();
        let _ = show.set_text(show_label);
        let _ = quit.set_text(quit_label);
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
        .map_err(|e| e.to_string())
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
pub fn merge_running_items(steps: &[RunningStepBrief], sessions: &[RunningSessionBrief]) -> Vec<RunningItem> {
    let step_sessions: Vec<&str> = steps.iter().filter_map(|step| step.session_id.as_deref()).collect();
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
    let mut guard = PENDING_QUIT.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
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
        let _serial = SERIAL.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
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
            items.iter().map(|item| (item.kind, item.title.as_str())).collect::<Vec<_>>(),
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
}
