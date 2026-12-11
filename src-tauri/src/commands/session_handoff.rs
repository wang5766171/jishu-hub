//! v0.10.1 需求6：跨智能体会话共享（聚合会话）的 Tauri 命令。
//!
//! 命令名与入参形状以前端 `src/features/session-handoff/api.ts` 为准：入参 camelCase
//! （Tauri 自动对应到 snake_case 形参），返回值 snake_case（`session_handoff` 的类型直接
//! 序列化）。这里只做三件事：参数校验（说人话）、取登记簿 / 指挥台服务、调 `session_handoff`。
//! 碰 SQLite 与会话文件的都在阻塞线程池里，不占异步工作线程。
//!
//! 聚合会话库在 [`setup`] 里打开：打不开就不装——这些命令返回一句说明，其余功能照旧
//! （从没切换过的会话完全不动）。

use std::sync::{Arc, Mutex};

use tauri::{AppHandle, Manager};

use crate::agent::{AgentRegistry, SessionRecordLocation};
use crate::session::Message;
use crate::session_handoff::{
    self, service, store::db_path, HandoffContext, HandoffSession, SegmentMessages,
};
use crate::AppState;

/// 启动时打开聚合会话库并装进进程；把同一份库、读会话的办法交给指挥台的引擎
/// （任务的某一步换人重做要在步骤会话上切段，`command_center::handoff`）。
/// 必须在 `AppState` 登记之后、指挥台启动之后调用。库打不开只记日志：不拖垮启动。
pub(crate) fn setup(app: &AppHandle) {
    let hub_home = crate::agent::manifest::hub_home();
    let store = match session_handoff::HandoffStore::open(db_path(&hub_home)) {
        Ok(store) => store,
        Err(error) => {
            log::warn!("[startup] 聚合会话库没有打开，跨智能体会话共享不启用：{error}");
            return;
        }
    };
    session_handoff::install_global(store.clone());
    if let Some(service) = crate::commands::command_center::service_of(app) {
        service.set_handoff_hooks(crate::command_center::handoff::HandoffHooks {
            store,
            read: read_hook(app.clone()),
            locate: locate_hook(app.clone()),
            label: label_hook(app.clone()),
        });
        log::info!("[startup] 跨智能体会话共享已启用（聚合会话库已打开）");
    }
}

/// 极短持锁取一份登记簿（阻塞 IO 一律在锁外的阻塞线程池里做）。
fn registry_of(app: &AppHandle) -> Result<Arc<AgentRegistry>, String> {
    let state = app
        .try_state::<Mutex<AppState>>()
        .ok_or_else(|| "应用状态还没有就绪，请稍后再试".to_string())?;
    let s = state
        .lock()
        .map_err(|_| "应用内部状态异常，请重启应用".to_string())?;
    Ok(s.registry.clone())
}

/// 读一个原生会话的原始消息：(智能体, 项目编码名, 会话号)。登记簿每次现取（插件重载会换一份）。
fn read_hook(
    app: AppHandle,
) -> Arc<dyn Fn(&str, &str, &str) -> Result<Vec<Message>, String> + Send + Sync> {
    Arc::new(move |agent_id, encoded, session_id| {
        let registry = registry_of(&app)?;
        registry
            .require_agent(agent_id)?
            .get_session_messages(session_id, encoded)
    })
}

/// 一个原生会话自己的记录在磁盘的什么地方（D16 乙：切换智能体时把路径告诉接手的智能体）。
/// 各家的存法由各家适配器答；找不到 / 读不了 → None（接力说明里那一段不写）。登记簿每次现取。
fn locate_hook(
    app: AppHandle,
) -> Arc<dyn Fn(&str, &str, &str) -> Option<SessionRecordLocation> + Send + Sync> {
    Arc::new(move |agent_id, encoded, session_id| {
        registry_of(&app)
            .ok()?
            .require_agent(agent_id)
            .ok()?
            .session_record_location(session_id, encoded)
    })
}

/// 智能体的显示名（按登记簿的登记信息，不做健康探测）。
fn label_hook(app: AppHandle) -> Arc<dyn Fn(&str) -> String + Send + Sync> {
    Arc::new(move |agent_id| {
        registry_of(&app)
            .ok()
            .and_then(|registry| {
                registry
                    .require_agent(agent_id)
                    .ok()
                    .map(|agent| agent.info().display_name)
            })
            .unwrap_or_else(|| agent_id.to_string())
    })
}

fn no_store() -> String {
    "跨智能体会话共享没有启用：聚合会话库没有打开".to_string()
}

fn cc_service(app: &AppHandle) -> Result<Arc<crate::command_center::CommandCenterService>, String> {
    crate::commands::command_center::service_of(app)
        .ok_or_else(|| "任务指挥台没有启动，这一步暂时不能换执行者".to_string())
}

/// 聚合会话库装着的时候，在阻塞线程池里拿着上下文做一件事。
async fn with_handoff<T: Send + 'static>(
    app: AppHandle,
    job: impl FnOnce(HandoffContext<'_>) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let Some(store) = session_handoff::global_store() else {
        return Err(no_store());
    };
    tauri::async_runtime::spawn_blocking(move || {
        let read = read_hook(app.clone());
        let label = label_hook(app.clone());
        let locate = locate_hook(app);
        let context = HandoffContext {
            store: &store,
            read: &*read,
            locate: Some(&*locate),
            label: &*label,
            now: crate::util::now_ms(),
        };
        job(context)
    })
    .await
    .map_err(|e| format!("后台操作异常结束：{e}"))?
}

/// 这条会话是不是某个聚合会话的**当前**一段（会话页据此画分组、折叠组、切换说明卡）；
/// 不是 → 空。`session_id` 给临时键也认。
#[tauri::command]
pub(crate) async fn session_handoff_lookup(
    app: AppHandle,
    agent_id: String,
    session_id: String,
) -> Result<Option<HandoffSession>, String> {
    let agent_id = agent_id.trim().to_string();
    let wanted = session_id.trim().to_string();
    if wanted.is_empty() {
        return Ok(None);
    }
    with_handoff(app, move |context| {
        service::current_for_session(&context, &agent_id, &wanted)
    })
    .await
}

/// 读一个聚合会话（编号、项目、标题、当前智能体、分段、来源；分段带着轮数和说明卡的位置）。
#[tauri::command]
pub(crate) async fn session_handoff_get(
    app: AppHandle,
    handoff_id: String,
) -> Result<HandoffSession, String> {
    let wanted = handoff_id.trim().to_string();
    if wanted.is_empty() {
        return Err("没有给聚合会话的编号".to_string());
    }
    with_handoff(app, move |context| service::view(&context, &wanted)).await
}

/// 聚合会话里已经结束的那些分段各自的消息（折叠的段按需取；当前一段由会话页照常读）。
#[tauri::command]
pub(crate) async fn session_handoff_earlier_messages(
    app: AppHandle,
    handoff_id: String,
) -> Result<Vec<SegmentMessages>, String> {
    let wanted = handoff_id.trim().to_string();
    if wanted.is_empty() {
        return Err("没有给聚合会话的编号".to_string());
    }
    with_handoff(app, move |context| {
        service::earlier_messages(&context, &wanted)
    })
    .await
}

/// 目标智能体能不能切（**普通会话**那条路，需求6：装了就可以切）：没装的不给切（原因带
/// 稳定前缀，前端按它分支）。步骤会话的路不走这里——那条路是换执行者重做，按「能不能
/// 用于任务」判（`crate::commands::command_center::ensure_task_agent`，v0.10.1 需求4 评审
/// 修复 D-P2-7：装了但事件不经过指挥台的智能体，指挥台看不到它哪一步做完，不能交给它重做）。
/// 进程探测（D21）：`list_agent_statuses` 会起子进程问桥接程序版本（平时大半秒、机器忙时
/// 十几秒），放在阻塞线程池里做、不占异步工作线程——同 `commands::agents::agent_list_statuses`
/// 开头那一处的写法（E137），切换不再白等这大半秒。
async fn check_target(app: &AppHandle, target_agent_id: &str) -> Result<(), String> {
    let registry = registry_of(app)?;
    let wanted = target_agent_id.trim().to_string();
    let statuses = tauri::async_runtime::spawn_blocking(move || registry.list_agent_statuses())
        .await
        .map_err(|e| format!("后台操作异常结束：{e}"))?;
    match statuses.iter().find(|status| status.id == wanted) {
        Some(status) if status.health.installed => Ok(()),
        Some(_) => Err(format!(
            "{}要切换到的这个智能体还没有安装",
            session_handoff::model::ERR_HANDOFF_UNUSABLE
        )),
        None => Err(format!(
            "{}要切换到的这个智能体不在可用列表里，请刷新后再试",
            session_handoff::model::ERR_HANDOFF_UNUSABLE
        )),
    }
}

/// 切换智能体（H5 / H6）：在原会话上切，不新增会话，**不自动发任何消息**。
///
/// 普通会话：把当前这段收进聚合会话、加一段目标智能体（会话号先记待定）、登记新一段第一条发出的
/// 消息要带的内部提示词（里面带着接手之前各段原会话记录的路径，D16 乙）——装了就能切（需求6，[`check_target`]）。
/// 步骤的会话：等同看板上的「换执行者重做」（引擎接着发出重做指令），步骤还在执行时拒绝；
/// 目标按「能不能用于任务」判（[`ensure_task_agent`]，和看板上同一条路）。
///
/// 报错的前缀：这一段还在回复（E33：先停再切）是 `HANDOFF_BUSY:`；普通会话的目标没装是
/// `HANDOFF_UNUSABLE:`；步骤还在执行是 `STEP_NOT_SETTLED:`、换的是同一个执行者是
/// `SAME_EXECUTOR:`——前端按前缀分支。步骤会话上的目标不可用没有前缀，是一句人话原因
/// （界面上置灰的那套说法）。
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub(crate) async fn session_handoff_switch(
    app: AppHandle,
    // 这条会话已经是聚合会话时给它的编号；第一次切换不给。
    handoff_id: Option<String>,
    agent_id: String,
    session_id: String,
    target_agent_id: String,
    project_path: String,
    project_encoded: String,
    // 聚合会话的标题（会话此刻显示的那个）。
    title: Option<String>,
    reason: Option<String>,
) -> Result<HandoffSession, String> {
    let agent_id = agent_id.trim().to_string();
    let session_id = session_id.trim().to_string();
    let target_agent_id = target_agent_id.trim().to_string();
    if session_id.is_empty() {
        return Err("还没有打开会话".to_string());
    }
    if target_agent_id.is_empty() {
        return Err("没有选要切换到的智能体".to_string());
    }
    // 这一段还在回复：先等这一轮结束或先停止（E33）。
    if crate::chat::chat_turn_active(app.clone(), session_id.clone()) {
        return Err(session_handoff::model::busy_error("这一段"));
    }
    // 步骤的会话：等同看板上的「换执行者重做」——引擎在步骤会话上切段，接着发出重做指令。
    // 目标能不能用按「能不能用于任务」判（和看板上同一条路、同一个纯函数）：装了但事件
    // 不经过指挥台的智能体，指挥台看不到它哪一步做完，不能交给它重做。
    if let Some(step_id) = step_of(&app, &session_id).await? {
        let agents = crate::commands::command_center::command_center_agents(app.clone()).await?;
        crate::commands::command_center::ensure_task_agent(&agents, &target_agent_id)
            .map_err(|refusal| format!("{refusal}，不能换它重做这一步"))?;
        cc_service(&app)?
            .redo_step(
                &step_id,
                &target_agent_id,
                reason.as_deref().unwrap_or_default(),
            )
            .await?;
        return with_handoff(app, move |context| service::for_step(&context, &step_id))
            .await?
            .ok_or_else(|| "换人重做没有留下执行历史".to_string());
    }
    // 普通会话：装了就能切（需求6）。
    check_target(&app, &target_agent_id).await?;
    // 主智能体（分派者）的会话不是常规会话：不给切。
    if let Some(cc) = app.try_state::<crate::commands::command_center::CommandCenterState>() {
        if crate::commands::command_center::is_lead_session(&cc, &session_id) {
            return Err("主智能体（分派者）的会话不能切换智能体".to_string());
        }
    }
    let handoff_id = handoff_id
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty());
    let project_path = project_path.trim().to_string();
    let project_encoded = project_encoded.trim().to_string();
    with_handoff(app, move |context| {
        let request = service::ConversationSwitch {
            handoff_id: handoff_id.as_deref(),
            agent_id: &agent_id,
            session_key: &session_id,
            target_agent_id: &target_agent_id,
            project_path: &project_path,
            project_encoded: &project_encoded,
            title: title.as_deref(),
            reason: reason.as_deref(),
        };
        service::switch_conversation(&context, &request)
    })
    .await
}

/// 这条会话属于任务的某一步时给出步骤号（步骤的会话在会话页里切换智能体 = 换执行者重做）。
async fn step_of(app: &AppHandle, session_id: &str) -> Result<Option<String>, String> {
    let Some(service) = crate::commands::command_center::service_of(app) else {
        return Ok(None);
    };
    let wanted = session_id.to_string();
    tauri::async_runtime::spawn_blocking(move || service.step_for_session(&wanted))
        .await
        .map_err(|e| format!("后台操作异常结束：{e}"))?
        .map(|info| info.map(|info| info.step_id))
}

/// 某一步的聚合会话（换人重做过才有）：它的分段就是这一步的执行历史（H12）。
#[tauri::command]
pub(crate) async fn session_handoff_for_step(
    app: AppHandle,
    step_id: String,
) -> Result<Option<HandoffSession>, String> {
    let wanted = step_id.trim().to_string();
    if wanted.is_empty() {
        return Ok(None);
    }
    with_handoff(app, move |context| service::for_step(&context, &wanted)).await
}

/// 看板上「换执行者重做」（H13）：在步骤会话上切到另一个执行者，引擎接着发出重做指令
/// （那一条发给新执行者时带着内部提示词：任务目标、这一步的指令、不满意之处、上一位执行者的
/// 回答摘要、上一位执行者原会话记录的路径）。只对已结束的步骤；`reason` 是用户不满意的地方（可不写）。
///
/// 要换成的执行者按**此刻的候选**校验能不能用于任务（v0.10.1 需求4 评审修复，D-P2-7：
/// [`ensure_task_agent`]，和建任务、改某一步的执行者、步骤会话上切换同一个来源、同一个纯函数）。
/// 界面上的置灰只是提示，后端不靠它——没装的、事件不经过指挥台的智能体，指挥台看不到
/// 它哪一步做完，不能交给它重做。引擎不认识任何一家智能体，这一层校验只在命令层做。
#[tauri::command]
pub(crate) async fn session_handoff_redo_step(
    app: AppHandle,
    step_id: String,
    agent_id: String,
    reason: Option<String>,
) -> Result<(), String> {
    let wanted = step_id.trim().to_string();
    let target = agent_id.trim().to_string();
    if wanted.is_empty() || target.is_empty() {
        return Err("没有指定步骤或要换成的执行者".to_string());
    }
    let agents = crate::commands::command_center::command_center_agents(app.clone()).await?;
    crate::commands::command_center::ensure_task_agent(&agents, &target)
        .map_err(|refusal| format!("{refusal}，不能换它重做这一步"))?;
    cc_service(&app)?
        .redo_step(&wanted, &target, reason.as_deref().unwrap_or_default())
        .await
        .map(|_| ())
}

#[cfg(test)]
mod tests {
    /// 没装库的时候一句说明（不是 panic）。
    #[test]
    fn missing_store_is_a_plain_error() {
        assert!(super::no_store().contains("聚合会话库没有打开"));
    }
}
