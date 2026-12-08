//! 任务指挥台的 Tauri 命令（v0.10.0 需求2）。
//!
//! 命令名与入参形状以前端 `src/features/command-center/api.ts` 为准：入参
//! camelCase（Tauri 自动对应到 snake_case 形参），返回值 snake_case（任务层的
//! model 类型直接序列化）。这里只做三件事：参数校验（说人话）、取服务、调任务层
//! 的方法。查询类方法同步且碰 SQLite，放进阻塞线程池；动作类是异步的，直接等。
//!
//! 档案库打不开时应用照常启动：服务留空，命令返回一句说明（见 [`setup`]）。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::command_center::{
    AnswerValue, CommandCenterService, CreateTaskRequest, KnownProject, LeadInfo,
    Step, StepInfo, StepToolCalls, Task, TaskDetail, TaskEvent, TaskListItem, Tier,
};
use crate::command_center::artifacts::collect_step_calls;
use crate::commands::command_center_launcher::{command_center_gate, HubLauncher, Memo};
use crate::AppState;

/// 任务指挥台的托管状态：服务（档案库打开成功时才有）+ 失败原因 + 适配器的备忘。
pub(crate) struct CommandCenterState {
    service: Option<Arc<CommandCenterService>>,
    /// 没能启动的原因（档案库打不开等）。
    error: Option<String>,
    /// 适配器与事件门共用的备忘：候选项目更新时同步给它，发送时把方案里的路径
    /// 换回清单里的写法。
    memo: Memo,
}

/// 取服务；没启动时返回一句说明（命令层统一从这里报「指挥台不可用」）。
fn service(state: &CommandCenterState) -> Result<Arc<CommandCenterService>, String> {
    state.service.clone().ok_or_else(|| {
        format!(
            "任务指挥台没有启动：{}",
            state.error.as_deref().unwrap_or("原因未知")
        )
    })
}

/// 极短持锁取一份登记簿（阻塞 IO 一律在锁外的阻塞线程池里做）。
fn registry_of(app: &AppHandle) -> Result<Arc<crate::agent::AgentRegistry>, String> {
    let state = app
        .try_state::<Mutex<AppState>>()
        .ok_or_else(|| "应用状态还没有就绪，请稍后再试".to_string())?;
    let s = state
        .lock()
        .map_err(|_| "应用内部状态异常，请重启应用".to_string())?;
    Ok(s.registry.clone())
}

/// 指挥台服务（没起来 → `None`）。给不带 `State` 的调用方用：pi 扩展经 hub_invoke 桥交上来的
/// 主智能体动作（`pi_rpc_runtime::hub_invoke` 的 `lead_action`）要从应用句柄拿服务。
pub(crate) fn service_of(app: &AppHandle) -> Option<Arc<CommandCenterService>> {
    app.try_state::<CommandCenterState>()
        .and_then(|state| state.service.clone())
}

/// 告诉界面「这个任务有变化，重读」（写了时间线的变更和不写时间线的变更都走这里）。
/// 窗口缩在托盘时，「需要你处理」的条数也跟着走到托盘提示上（v0.10.1 需求1 C-5）。
fn notify_changed(app: &AppHandle, task_id: &str) {
    let _ = app.emit(
        "command-center-event",
        serde_json::json!({ "task_id": task_id }),
    );
    crate::window_lifecycle::request_tray_attention_refresh(app);
}

/// v0.10.1 需求1 C-5：托盘悬停提示要的「需要你处理」的任务标题（最近的在前）。
/// 读不出来就报错——调用方留着上一份提示不动。
pub(crate) async fn attention_titles_for_tray(app: &AppHandle) -> Result<Vec<String>, String> {
    let cc = app
        .try_state::<CommandCenterState>()
        .ok_or_else(|| "任务指挥台还没有启动".to_string())?;
    let service = service(&cc)?;
    blocking(move || service.attention_titles()).await
}

/// 界面对账「这一轮还在跑吗」（`chat::chat_turn_active`）：进程表说在跑（`process_running`）时，
/// 再看这一轮的事件发不发界面——复核 / 处置那种引擎轮次事件门整批扣下，前端接不上，答「没有」；
/// 出方案那一轮发思考与工具，答「在」。判据与事件门同源（`CommandCenterService::engine_turn_view`）。
/// 服务没启动（档案库打不开）时没有引擎轮次，按进程表答。
pub(crate) fn ui_followable_turn(
    app: &AppHandle,
    session_key: &str,
    process_running: bool,
) -> bool {
    match app
        .try_state::<CommandCenterState>()
        .and_then(|state| state.service.clone())
    {
        Some(service) => service.ui_followable_turn(session_key, process_running),
        None => process_running,
    }
}

/// 界面接上一个跑到一半的分派者会话时问：这一轮是给人看的出方案轮次吗；是就回那条「正在出方案」分隔线的
/// 标题，不是回空。事件门只在头一批事件过门时发一次分隔线，页面晚一步挂上来就错过了——所以接流时自己问一次补上。
/// 判据与事件门同源（`CommandCenterService::plan_turn_title`）。
#[tauri::command]
pub(crate) async fn command_center_plan_turn_title(
    app: AppHandle,
    session_id: String,
) -> Option<String> {
    app.try_state::<CommandCenterState>()
        .and_then(|state| state.service.clone())
        .and_then(|service| service.plan_turn_title(&session_id))
        .map(str::to_string)
}

/// 一次性补标（v0.10.0 需求2 装包后反馈，`00` §二十四）：档案库升到带标记表的那一版之后，第一次启动
/// 时把主智能体工作目录里**这一刻已有**的会话文件都按会话号打上「主智能体会话」的标记——打标机制上线
/// 之前那里面的会话都是主智能体的（任务删了、或那时没记会话号，档案库里对不上）。只做一次，以后人在
/// 这个目录里新建的普通会话不会被标（见 `Store::backfill_lead_marks_once`）。
/// 这里只认内置智能体的会话文件；别的智能体当主智能体时它的会话在它自己的库里，升库那一步按任务记的
/// 会话号补。
/// 失败只记日志：补不上只是旧会话没被藏起来，不该拦着指挥台启动。
fn backfill_lead_marks_once(service: &Arc<CommandCenterService>) {
    let Ok(session_dir) = crate::agent::jishu_self::pi_session::pi_session_dir(
        &service.lead_workspace().project_path,
    ) else {
        return;
    };
    let ids = crate::agent::jishu_self::pi_session::session_file_ids(&session_dir);
    let count = ids.len();
    match service.backfill_lead_marks_once(ids, crate::util::now_ms()) {
        Ok(marked) if marked > 0 => log::info!(
            "[startup] 主智能体的旧会话补上了标记：{marked} 条（目录里共 {count} 个会话文件）"
        ),
        Ok(_) => {}
        Err(error) => log::warn!("[startup] 给主智能体的旧会话补标记失败：{error}"),
    }
}

async fn blocking<T: Send + 'static>(
    job: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(job)
        .await
        .map_err(|e| format!("后台操作异常结束：{e}"))?
}

/// 这家智能体当主智能体（分派者）时，它的会话带不带 `jishu_action` 工具（v0.10.0 终审 Z-P1-7）：问**能力位**
/// （运行时里会注册这个工具的通道才声明，见 `AgentCapabilities::LEAD_ACTION_TOOL`）和随包扩展开没开。
/// 引擎自己不认识任何一家智能体，这一点由接入层告诉它（`CommandCenterService::set_lead_action_tool_probe`）。
/// 注册表每次现取：插件重载会换一份，不能攥着建服务时那一份。
fn lead_action_tool_probe(
    app: AppHandle,
) -> impl Fn(&str) -> bool + Send + Sync {
    move |agent_id: &str| {
        crate::extension_deploy::is_bundled_extension_enabled("hub-ext.lead-action")
            && registry_of(&app)
                .ok()
                .and_then(|registry| {
                    registry
                        .require_agent(agent_id)
                        .ok()
                        .map(|agent| agent.capabilities().contains(crate::agent::AgentCapabilities::LEAD_ACTION_TOOL))
                })
                .unwrap_or(false)
    }
}

/// 启动任务指挥台。在 `.setup` 里调用一次，且要在 `AppState` 与会话进程表登记
/// 之后（适配器按需现取它们）。
///
/// 档案库打不开（版本高于当前程序、磁盘故障…）不让应用起不来：记日志、服务
/// 留空，命令返回一句说明。
pub(crate) fn setup(app: &AppHandle) {
    let hub_home = crate::agent::manifest::hub_home();
    // 目录的式子只写在运行时层那一处（终审 Z-P1-7）；这里只负责建出来。
    let dispatcher_cwd = crate::agent_runtime::lead_workspace_dir();
    if let Err(error) = std::fs::create_dir_all(&dispatcher_cwd) {
        log::warn!(
            "[startup] 没能创建分派者的工作目录 {}：{error}",
            dispatcher_cwd.display()
        );
    }
    let launcher = Arc::new(HubLauncher::new(app.clone()));
    let emit_app = app.clone();
    let emit: Arc<dyn Fn(&TaskEvent) + Send + Sync> = Arc::new(move |event: &TaskEvent| {
        // 方案里自动登记了项目（v0.10.0 需求2 装包后第七轮反馈第 3 条）：项目列表变了，单独告诉界面
        // 重读——指挥台的变更事件只带任务号，界面分不清是不是项目列表的事。
        if event.kind == crate::command_center::PROJECT_REGISTERED_EVENT {
            let _ = emit_app.emit("projects-changed", ());
        }
        notify_changed(&emit_app, &event.task_id);
    });
    // 不写时间线的变更（步骤 / 分派者的会话号落库）：发的是同一个界面事件。
    let changed_app = app.clone();
    let changed: Arc<dyn Fn(&str) + Send + Sync> =
        Arc::new(move |task_id: &str| notify_changed(&changed_app, task_id));
    match crate::command_center::Store::open(crate::command_center::schema::db_path(&hub_home)) {
        Ok(store) => {
            let service = CommandCenterService::new(
                store,
                launcher.clone(),
                emit,
                changed,
                dispatcher_cwd.clone(),
            );
            service.set_lead_action_tool_probe(Arc::new(lead_action_tool_probe(app.clone())));
            backfill_lead_marks_once(&service);
            crate::acp_runtime::set_event_gate(Some(command_center_gate(
                service.clone(),
                launcher.memo(),
            )));
            app.manage(CommandCenterState {
                service: Some(service.clone()),
                error: None,
                memo: launcher.memo(),
            });
            tauri::async_runtime::spawn(async move {
                // `start` 用 tokio::spawn 挂巡检循环：不在异步运行时里它会 panic。
                // 这里本就该在应用的异步运行时里；万一不在，记一笔退出，不拖垮启动。
                if tokio::runtime::Handle::try_current().is_err() {
                    log::error!("[command-center] 不在异步运行时里，巡检循环没有启动");
                    return;
                }
                // 等它的句柄：循环意外退出（panic）时在这里记一笔。
                if service.start().await.is_err() {
                    log::error!("[command-center] 巡检循环异常退出了，任务不会再自动推进");
                }
            });
            log::info!(
                "[startup] 任务指挥台已启动（分派者工作目录：{}）",
                dispatcher_cwd.display()
            );
        }
        Err(error) => {
            log::error!("[startup] 任务指挥台没有启动：{error}");
            app.manage(CommandCenterState {
                service: None,
                error: Some(error),
                memo: launcher.memo(),
            });
        }
    }
}

// ── 候选数据 ────────────────────────────────────────────────────────────

/// 没装（`unusable_reason` 的取值之一）。
pub(crate) const UNUSABLE_NOT_INSTALLED: &str = "not_installed";
/// 事件走 CLI 通道，指挥台看不到回合何时结束（`unusable_reason` 的另一个取值）。
pub(crate) const UNUSABLE_CLI_TRANSPORT: &str = "cli_transport";

/// 可用项目：路径、名单里的名字，以及下拉框里显示的名字（同名时带上级目录，
/// 保证不重复，见 [`disambiguated_display_names`]）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct CommandCenterProject {
    pub path: String,
    pub name: String,
    pub display_name: String,
}

/// 智能体（全部列出，S6）：`usable` 为假的不能给任务用，`unusable_reason` 说明
/// 原因——没装（`not_installed`），或它的事件走 CLI 通道、指挥台看不到
/// （`cli_transport`）。能用的排在前面。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct CommandCenterAgent {
    pub id: String,
    pub label: String,
    pub usable: bool,
    pub unusable_reason: Option<String>,
    /// 内置智能体（随应用出厂的那一个）：新建任务时执行者的默认值是它（公司实测反馈轮第 3 条）。
    /// 界面按这个标志认，不在任务页里写死智能体的 id（收口批评审 P1）。
    pub builtin: bool,
}

/// 项目在界面上显示的名字：用户改过名就用改名，否则目录名（与项目页同一口径）。
fn project_display_name(dir_name: &str, custom_name: Option<&str>) -> String {
    custom_name
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or(dir_name)
        .to_string()
}

/// 某一级的候选显示名：第 0 级就是名字本身；第 n 级带上 n 级上级目录
/// （`test（work）`、`test（company/work）`）；上级不够了就带完整路径。
fn display_name_candidate(base: &str, path: &Path, level: usize) -> String {
    if level == 0 {
        return base.to_string();
    }
    let mut ancestors: Vec<&str> = Vec::new();
    let mut dir = path.parent();
    while let Some(current) = dir {
        if let Some(name) = current.file_name().and_then(|n| n.to_str()) {
            ancestors.push(name);
            if ancestors.len() == level {
                break;
            }
        }
        dir = current.parent();
    }
    let detail = if ancestors.len() == level {
        ancestors
            .iter()
            .rev()
            .copied()
            .collect::<Vec<_>>()
            .join("/")
    } else {
        path.to_string_lossy().into_owned()
    };
    format!("{base}（{detail}）")
}

/// 同名项目的显示名（S8）：不重名的照旧；重名的先带上一级目录 `test（work）`，
/// 还重就再带一级 `test（company/work）`，直到不重复。路径都一样的（按理不该有）
/// 最后加序号。返回的名单保证两两不同，顺序与输入一致。
pub(crate) fn disambiguated_display_names(entries: &[(String, PathBuf)]) -> Vec<String> {
    let mut levels = vec![0usize; entries.len()];
    let mut names: Vec<String> = entries.iter().map(|(base, _)| base.clone()).collect();
    loop {
        let clashing: Vec<usize> = (0..names.len())
            .filter(|&i| names.iter().filter(|n| *n == &names[i]).count() > 1)
            .collect();
        if clashing.is_empty() {
            break;
        }
        let mut progressed = false;
        for i in clashing {
            let next_level = levels[i] + 1;
            let next = display_name_candidate(&entries[i].0, &entries[i].1, next_level);
            if next != names[i] {
                names[i] = next;
                levels[i] = next_level;
                progressed = true;
            }
        }
        if !progressed {
            break; // 已经带上了完整路径还重名：下面加序号
        }
    }
    let mut seen: HashMap<String, usize> = HashMap::new();
    for name in names.iter_mut() {
        let count = seen.entry(name.clone()).or_insert(0);
        *count += 1;
        if *count > 1 {
            *name = format!("{name}（{count}）");
        }
    }
    names
}

/// 未隐藏的项目（隐藏与合并的从属项由登记簿的扫描过滤）。
fn list_projects(registry: &crate::agent::AgentRegistry) -> Vec<CommandCenterProject> {
    let custom_names = crate::hub::load_project_metas().unwrap_or_default();
    let projects = registry.scan_projects();
    let entries: Vec<(String, PathBuf)> = projects
        .iter()
        .map(|project| {
            (
                project_display_name(
                    &project.name,
                    custom_names
                        .get(&project.encoded_name)
                        .and_then(|meta| meta.custom_name.as_deref()),
                ),
                project.path.clone(),
            )
        })
        .collect();
    let display_names = disambiguated_display_names(&entries);
    projects
        .into_iter()
        .zip(entries)
        .zip(display_names)
        .map(
            |((project, (name, _)), display_name)| CommandCenterProject {
                path: project.path.to_string_lossy().into_owned(),
                name,
                display_name,
            },
        )
        .collect()
}

/// 这个智能体为什么不能给任务用（S6）：没装是 `not_installed`；装了但它的事件
/// 不经事件门（`Cli` / `Embedded` 两类通道）是 `cli_transport`——指挥台靠事件门
/// 知道一步做完了没，看不到就管不了它。能用的返回 `None`。
pub(crate) fn agent_unusable_reason(
    installed: bool,
    transport: &crate::agent::TransportSurface,
) -> Option<&'static str> {
    if !installed {
        Some(UNUSABLE_NOT_INSTALLED)
    } else if matches!(
        transport,
        crate::agent::TransportSurface::Cli | crate::agent::TransportSurface::Embedded
    ) {
        Some(UNUSABLE_CLI_TRANSPORT)
    } else {
        None
    }
}

/// 候选里的一个智能体：带着能不能用、不能用是为什么、是不是内置的那一个。
pub(crate) fn agent_entry(
    id: &str,
    label: &str,
    installed: bool,
    transport: &crate::agent::TransportSurface,
    builtin: bool,
) -> CommandCenterAgent {
    let unusable_reason = agent_unusable_reason(installed, transport);
    CommandCenterAgent {
        id: id.to_string(),
        label: label.to_string(),
        usable: unusable_reason.is_none(),
        unusable_reason: unusable_reason.map(str::to_string),
        builtin,
    }
}

/// 候选的顺序（S6）：能用的排前面；组内内置的排前面，其余按显示名——下拉列表
/// 每次打开顺序一致。
pub(crate) fn order_agents(mut agents: Vec<(bool, CommandCenterAgent)>) -> Vec<CommandCenterAgent> {
    agents.sort_by(|a, b| {
        (!a.1.usable)
            .cmp(&(!b.1.usable))
            .then_with(|| (!a.0).cmp(&(!b.0)))
            .then_with(|| a.1.label.cmp(&b.1.label))
    });
    agents.into_iter().map(|(_, agent)| agent).collect()
}

fn agent_usable(status: &crate::agent::AgentStatus) -> bool {
    agent_unusable_reason(status.health.installed, &status.transport).is_none()
}

/// 全部智能体（S6）：不能用的也列出来，带着原因（界面置灰并说明）。
fn list_agents(registry: &crate::agent::AgentRegistry) -> Vec<CommandCenterAgent> {
    let mut statuses = registry.list_agent_statuses();
    if !statuses.iter().any(agent_usable) {
        // 一个能用的都没有：可能只是健康缓存还没预热（没人探测过）。探测一次再看。
        registry.refresh_health_blocking();
        statuses = registry.list_agent_statuses();
    }
    let agents = statuses
        .iter()
        .map(|status| {
            (
                status.builtin,
                agent_entry(
                    &status.id,
                    &status.display_name,
                    status.health.installed,
                    &status.transport,
                    status.builtin,
                ),
            )
        })
        .collect();
    order_agents(agents)
}

async fn candidates(
    app: &AppHandle,
) -> Result<(Vec<CommandCenterProject>, Vec<CommandCenterAgent>), String> {
    let registry = registry_of(app)?;
    blocking(move || Ok((list_projects(&registry), list_agents(&registry)))).await
}

#[tauri::command]
pub(crate) async fn command_center_projects(
    app: AppHandle,
    cc: tauri::State<'_, CommandCenterState>,
) -> Result<Vec<CommandCenterProject>, String> {
    let (projects, _agents) = candidates(&app).await?;
    cc.memo.set_projects(
        projects
            .iter()
            .map(|project| project.path.clone())
            .collect(),
    );
    Ok(projects)
}

#[tauri::command]
pub(crate) async fn command_center_agents(
    app: AppHandle,
) -> Result<Vec<CommandCenterAgent>, String> {
    let (_projects, agents) = candidates(&app).await?;
    Ok(agents)
}

// ── 任务 ────────────────────────────────────────────────────────────────

/// 用户在处理面板里对「执行者询问」的答复（命令入参形状，见前端 `AnswerValue`）。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum AnswerDto {
    Approve,
    Deny,
    Option { value: String },
    Text { value: String },
}

impl From<AnswerDto> for AnswerValue {
    fn from(answer: AnswerDto) -> AnswerValue {
        match answer {
            AnswerDto::Approve => AnswerValue::Approve,
            AnswerDto::Deny => AnswerValue::Deny,
            AnswerDto::Option { value } => AnswerValue::Option(value),
            AnswerDto::Text { value } => AnswerValue::Text(value),
        }
    }
}

/// 新建任务的入参，按建任务那一刻的候选校验一遍、拼成引擎的请求。表单新建和「在会话里直接发起」共用
///（后者是 v0.10.0 需求2 装包后第七轮反馈第 1 条，用户裁决：「是取默认值」）。
#[allow(clippy::too_many_arguments)]
async fn build_create_request(
    app: &AppHandle,
    cc: &CommandCenterState,
    goal: String,
    acceptance: Option<String>,
    project_scope: Vec<String>,
    tier: String,
    dispatcher_agent_id: String,
    dispatcher_provider: Option<String>,
    dispatcher_model: Option<String>,
    executor_agent_id: Option<String>,
    executor_provider: Option<String>,
    executor_model: Option<String>,
    auto_run: Option<bool>,
) -> Result<CreateTaskRequest, String> {
    let service = service(cc)?;
    let tier = Tier::parse(tier.trim()).ok_or_else(|| "审批档无法识别，请重新选择".to_string())?;
    // 候选现取：建任务那一刻可用什么，就按什么校验分派者的方案。
    let (projects, agents) = candidates(app).await?;
    if projects.is_empty() {
        return Err("没有可用的项目：请先在项目列表里添加（或取消隐藏）一个项目".to_string());
    }
    cc.memo.set_projects(
        projects
            .iter()
            .map(|project| project.path.clone())
            .collect(),
    );
    // 能给任务用的智能体（S6：不能用的也列在候选里，只是带着原因；这里只要能用的）。
    let known_agents: Vec<String> = agents
        .iter()
        .filter(|agent| agent.usable)
        .map(|agent| agent.id.clone())
        .collect();
    for (role, agent_id) in [
        ("分派者", dispatcher_agent_id.trim()),
        (
            "执行者",
            executor_agent_id.as_deref().unwrap_or_default().trim(),
        ),
    ] {
        if agent_id.is_empty() {
            continue;
        }
        match agents.iter().find(|agent| agent.id == agent_id) {
            Some(agent) if agent.usable => {}
            Some(agent) => {
                let why = match agent.unusable_reason.as_deref() {
                    Some(UNUSABLE_NOT_INSTALLED) => "还没有安装",
                    _ => "它的事件不经过指挥台，任务没法知道它哪一步做完了",
                };
                return Err(format!(
                    "{role}用的这个智能体现在不能用于任务（{why}），请换一个"
                ));
            }
            None => {
                return Err(format!(
                    "{role}用的这个智能体现在不能用于任务（不在可用列表里），请换一个"
                ));
            }
        }
    }
    Ok(CreateTaskRequest {
        goal,
        acceptance,
        project_scope,
        tier,
        dispatcher_agent_id,
        dispatcher_provider,
        dispatcher_model,
        executor_agent_id,
        executor_provider,
        executor_model,
        auto_run: auto_run.unwrap_or_else(|| service.settings().auto_run_default),
        known_projects: projects
            .into_iter()
            .map(|project| KnownProject {
                path: project.path,
                name: project.name,
            })
            .collect(),
        known_agents,
    })
}

#[tauri::command]
pub(crate) async fn command_center_create_task(
    app: AppHandle,
    cc: tauri::State<'_, CommandCenterState>,
    goal: String,
    acceptance: Option<String>,
    project_scope: Vec<String>,
    tier: String,
    dispatcher_agent_id: String,
    dispatcher_provider: Option<String>,
    dispatcher_model: Option<String>,
    executor_agent_id: Option<String>,
    // 定格的执行模型（v0.10.0 公司实测反馈轮第 3 / 4 条）。不传 = 跟随全局激活模型。
    executor_provider: Option<String>,
    executor_model: Option<String>,
    // 方案出来直接开始执行（v0.10.0 公司实测反馈轮第 1 条）。不传 = 按指挥台设置里的默认值
    // （插件中心「任务指挥台」卡，一页纸批注第 5 条「是否默认直接执行」）。
    auto_run: Option<bool>,
) -> Result<Task, String> {
    let service = service(&cc)?;
    let request = build_create_request(
        &app,
        &cc,
        goal,
        acceptance,
        project_scope,
        tier,
        dispatcher_agent_id,
        dispatcher_provider,
        dispatcher_model,
        executor_agent_id,
        executor_provider,
        executor_model,
        auto_run,
    )
    .await?;
    service.create_task(request).await
}

/// 在会话里直接发起任务（v0.10.0 需求2 装包后第七轮反馈第 1 条，用户：「可以通过会话直接发起任务」）。
/// 入参和新建任务表单一样（界面按表单的默认值给），goal 是任务目标。`first_message` 是原样发给主智能体的
/// 第一句话——发起页是常规会话页的输入框（第八轮反馈第 3 条），那句话里可能带附件说明、点名的技能，
/// 和目标可以不是同一句；不给时就是目标。主智能体定的验收标准随方案动作块交回、接着出方案；事项明确的任务
/// 不问（第八轮反馈第 2 条，用户：「不要引导智能体去进行询问，事项比较明确的任务，直接规划就行」）。
#[tauri::command]
pub(crate) async fn command_center_start_task_from_conversation(
    app: AppHandle,
    cc: tauri::State<'_, CommandCenterState>,
    goal: String,
    acceptance: Option<String>,
    project_scope: Vec<String>,
    tier: String,
    dispatcher_agent_id: String,
    dispatcher_provider: Option<String>,
    dispatcher_model: Option<String>,
    executor_agent_id: Option<String>,
    executor_provider: Option<String>,
    executor_model: Option<String>,
    auto_run: Option<bool>,
    first_message: Option<String>,
) -> Result<Task, String> {
    let service = service(&cc)?;
    let request = build_create_request(
        &app,
        &cc,
        goal,
        acceptance,
        project_scope,
        tier,
        dispatcher_agent_id,
        dispatcher_provider,
        dispatcher_model,
        executor_agent_id,
        executor_provider,
        executor_model,
        auto_run,
    )
    .await?;
    // 第一句话：给了、且不是空白就用它；否则就是目标（规则和用例在 `command_center::lead_first_message`）。
    let first = crate::command_center::lead_first_message(&request.goal, first_message.as_deref());
    service.start_task_from_conversation(request, &first).await
}

/// 分派者会话所在的目录（v0.10.0 需求2 装包后第八轮反馈第 3 条：指挥台的发起页就是常规会话页的输入框，
/// 任务还没建时它要知道分派者的会话在哪个目录）。
#[tauri::command]
pub(crate) async fn command_center_lead_workspace(
    cc: tauri::State<'_, CommandCenterState>,
) -> Result<crate::command_center::talk::LeadWorkspace, String> {
    let service = service(&cc)?;
    blocking(move || Ok(service.lead_workspace())).await
}

#[tauri::command]
pub(crate) async fn command_center_list_tasks(
    cc: tauri::State<'_, CommandCenterState>,
) -> Result<Vec<TaskListItem>, String> {
    let service = service(&cc)?;
    blocking(move || service.task_list_items()).await
}

#[tauri::command]
pub(crate) async fn command_center_get_task(
    cc: tauri::State<'_, CommandCenterState>,
    task_id: String,
) -> Result<TaskDetail, String> {
    let service = service(&cc)?;
    blocking(move || service.get_task(&task_id)).await
}


/// 任务的产物查询（v0.10.0 公司实测反馈轮第 13 条）：逐个读这个任务里有会话号的步骤的
/// 会话，回每个会话的工具调用（名字 + 入参里的字符串项）。「哪些算产物」在界面按会话页
/// 产物中心那一份规则算，这里不判。
#[tauri::command]
pub(crate) async fn command_center_artifacts(
    app: AppHandle,
    cc: tauri::State<'_, CommandCenterState>,
    task_id: String,
) -> Result<Vec<StepToolCalls>, String> {
    let service = service(&cc)?;
    let registry = registry_of(&app)?;
    let detail = blocking({
        let service = Arc::clone(&service);
        move || service.get_task(&task_id)
    })
    .await?;
    blocking(move || {
        Ok(collect_step_calls(
            &detail.task,
            &detail.steps,
            |agent_id, encoded, session_id| {
                registry
                    .require_agent(agent_id)?
                    .get_session_messages(session_id, encoded)
            },
        ))
    })
    .await
}

/// 注意：等到分派者把方案改完才返回（可能要几分钟）；期间的进展经
/// `command-center-event` 推给界面。
#[tauri::command]
pub(crate) async fn command_center_replan_task(
    cc: tauri::State<'_, CommandCenterState>,
    task_id: String,
    instruction: String,
) -> Result<(), String> {
    let service = service(&cc)?;
    service
        .replan_task(&task_id, &instruction)
        .await
        .map(|_| ())
}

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

#[tauri::command]
pub(crate) async fn command_center_cancel_task(
    cc: tauri::State<'_, CommandCenterState>,
    task_id: String,
) -> Result<(), String> {
    let service = service(&cc)?;
    service.cancel_task(&task_id).await
}

/// 开始执行一个停在「方案待确认」的任务（R1）。任务不在等确认时报带
/// `TASK_NOT_CONFIRMABLE:` 前缀的错误；成功返回任务的最新样子。
#[tauri::command]
pub(crate) async fn command_center_start_task(
    cc: tauri::State<'_, CommandCenterState>,
    task_id: String,
) -> Result<Task, String> {
    let service = service(&cc)?;
    service.start_task(&task_id).await
}

/// 删除一个已经结束（已完成 / 已取消）的任务，连同它的步骤、时间线、请求和
/// 分派者对话（S7）。没结束的报带 `TASK_NOT_FINISHED:` 前缀的错误。
#[tauri::command]
pub(crate) async fn command_center_delete_task(
    cc: tauri::State<'_, CommandCenterState>,
    task_id: String,
) -> Result<(), String> {
    let service = service(&cc)?;
    blocking(move || service.delete_task(&task_id)).await
}

/// 「需要你处理」的任务 id，最近有动静的在前（角标点进来跳到第一个）。
#[tauri::command]
pub(crate) async fn command_center_attention_tasks(
    cc: tauri::State<'_, CommandCenterState>,
) -> Result<Vec<String>, String> {
    let service = service(&cc)?;
    blocking(move || service.attention_tasks()).await
}

// ── 步骤 ────────────────────────────────────────────────────────────────

#[tauri::command]
pub(crate) async fn command_center_interrupt_step(
    cc: tauri::State<'_, CommandCenterState>,
    step_id: String,
) -> Result<(), String> {
    let service = service(&cc)?;
    service.interrupt_step(&step_id).await.map(|_| ())
}

#[tauri::command]
pub(crate) async fn command_center_advance_step(
    cc: tauri::State<'_, CommandCenterState>,
    step_id: String,
    message: String,
) -> Result<(), String> {
    let service = service(&cc)?;
    service.advance_step(&step_id, &message).await.map(|_| ())
}

/// 这个任务的分派者（主智能体）的会话在哪儿（v0.10.0 公司实测反馈轮装包后第二轮反馈：右栏的
/// 「会话」页签用常规会话页看它）：会话号、它所在的目录（hub 自己的目录，不在任何项目下）、
/// 跑它的智能体。顺带把这条会话登记进指挥台的追踪。
#[tauri::command]
pub(crate) async fn command_center_lead_session(
    cc: tauri::State<'_, CommandCenterState>,
    task_id: String,
) -> Result<crate::command_center::talk::LeadSessionInfo, String> {
    let service = service(&cc)?;
    blocking(move || service.lead_session_info(&task_id)).await
}

/// 人往分派者的会话里发话（只有 `send_message` 命令调用——人在会话页里说话；引擎自己发起的
/// 回合走 `chat::send_message_as`，不经这里，v0.10.0 公司实测反馈轮装包后第二轮反馈）：
/// 这条会话若属于某个任务，返回要附在消息后面的说明块，并由引擎替这一轮拿着那个任务的发言权、
/// 直到分派者答完——引擎正问着分派者时人的话排在它那一轮后面；分派者答人的时候引擎也排在后面。
/// 不是分派者的会话 → `None`。
pub(crate) async fn begin_lead_turn(
    app: &AppHandle,
    session_id: Option<&str>,
) -> Option<crate::command_center::LeadTurnStarted> {
    let cc = app.try_state::<CommandCenterState>()?;
    let service = service(&cc).ok()?;
    let session_id = session_id?;
    service.begin_lead_turn(session_id).await
}

/// 人的那一轮没发出去：把发言权还回去。
pub(crate) fn release_lead_turn(app: &AppHandle, task_id: &str) {
    let Some(cc) = app.try_state::<CommandCenterState>() else {
        return;
    };
    let _ = service(&cc).map(|s| s.release_lead_turn(task_id));
}

/// 某条会话是不是某个任务的分派者会话（`get_session_messages` 据此把引擎问它的轮次藏起来）。
pub(crate) fn is_lead_session(cc: &CommandCenterState, session_id: &str) -> bool {
    service(cc).map(|s| s.is_lead_session(session_id)).unwrap_or(false)
}

/// 打了「主智能体会话」标记的会话号（v0.10.0 需求2 装包后反馈，`00` §二十四）：常规会话列表、
/// 标题栏的状态灯据此不列它们。指挥台没起来 → 空集（照旧全列）。
pub(crate) fn lead_session_ids(cc: &CommandCenterState) -> std::collections::HashSet<String> {
    service(cc).map(|s| s.lead_session_ids()).unwrap_or_default()
}

/// 同 [`lead_session_ids`]，只是放到后台线程去问。给界面线程上定期调用的命令用（标题栏每 3 秒问一次
/// 「哪些会话在跑」，v0.10.0 终审 Z-P1-3）：档案库文件被别的程序占着时这一问要等上几秒，放在界面
/// 线程上整扇窗口跟着卡。
pub(crate) async fn lead_session_ids_off_thread(cc: &CommandCenterState) -> std::collections::HashSet<String> {
    match service(cc) {
        Ok(service) => blocking(move || Ok(service.lead_session_ids())).await.unwrap_or_default(),
        Err(_) => Default::default(),
    }
}

/// 分派者会话里落过地的方案记录（读会话时把落了地的方案换成方案卡片）。不是分派者会话 → 空。
pub(crate) fn adopted_plans(cc: &CommandCenterState, session_id: &str) -> Vec<serde_json::Value> {
    service(cc)
        .map(|s| s.adopted_plans(session_id))
        .unwrap_or_default()
}

#[tauri::command]
pub(crate) async fn command_center_retry_step(
    cc: tauri::State<'_, CommandCenterState>,
    step_id: String,
) -> Result<(), String> {
    let service = service(&cc)?;
    service.retry_step(&step_id).await.map(|_| ())
}

#[tauri::command]
pub(crate) async fn command_center_skip_step(
    cc: tauri::State<'_, CommandCenterState>,
    step_id: String,
) -> Result<(), String> {
    let service = service(&cc)?;
    service.skip_step(&step_id).await.map(|_| ())
}

// ── 执行者请求 / 侧边面板 ──────────────────────────────────────────────

#[tauri::command]
pub(crate) async fn command_center_answer_request(
    cc: tauri::State<'_, CommandCenterState>,
    request_id: String,
    answer: AnswerDto,
) -> Result<(), String> {
    let service = service(&cc)?;
    service.answer_request(&request_id, answer.into()).await
}

#[tauri::command]
pub(crate) async fn command_center_step_for_session(
    cc: tauri::State<'_, CommandCenterState>,
    session_id: String,
) -> Result<Option<StepInfo>, String> {
    let service = service(&cc)?;
    blocking(move || service.step_for_session(&session_id)).await
}

/// 某个会话是不是某个任务的主会话（分派者的会话）；是 → 那个任务和它的全部步骤。
/// 会话页侧边任务面板用：先问会话属于哪一步，不是任何一步再问这里。
#[tauri::command]
pub(crate) async fn command_center_lead_task_for_session(
    cc: tauri::State<'_, CommandCenterState>,
    session_id: String,
) -> Result<Option<LeadInfo>, String> {
    let service = service(&cc)?;
    blocking(move || service.lead_task_for_session(&session_id)).await
}

#[tauri::command]
pub(crate) async fn command_center_attention_count(
    cc: tauri::State<'_, CommandCenterState>,
) -> Result<usize, String> {
    let service = service(&cc)?;
    blocking(move || service.attention_count()).await
}

/// v0.10.0 需求7：执行中的步骤和它所属的任务（退出保护列清单用）。
/// 指挥台没启动 / 档案库打不开 / 查询失败 → 当作没有（不因为列不出来就拦着不让退）。
pub(crate) async fn running_steps_for_quit(app: &AppHandle) -> Vec<(Task, Step)> {
    let Some(cc) = app.try_state::<CommandCenterState>() else {
        return Vec::new();
    };
    let Ok(service) = service(&cc) else {
        return Vec::new();
    };
    blocking(move || service.running_steps_with_task())
        .await
        .ok()
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 入参形状锚定：前端 `AnswerValue` 的四种写法都能收下。
    #[test]
    fn answer_dto_matches_the_frontend_shapes() {
        let parse = |json: &str| serde_json::from_str::<AnswerDto>(json);
        assert_eq!(parse(r#"{"kind": "approve"}"#).unwrap(), AnswerDto::Approve);
        assert_eq!(parse(r#"{"kind": "deny"}"#).unwrap(), AnswerDto::Deny);
        assert_eq!(
            parse(r#"{"kind": "option", "value": "a"}"#).unwrap(),
            AnswerDto::Option { value: "a".into() }
        );
        assert_eq!(
            parse(r#"{"kind": "text", "value": "就这样"}"#).unwrap(),
            AnswerDto::Text {
                value: "就这样".into()
            }
        );
        // 写错的种类 / 内部代号（PascalCase）一律不收。
        assert!(parse(r#"{"kind": "Option", "value": "a"}"#).is_err());
        assert!(parse(r#"{"kind": "maybe"}"#).is_err());
        assert_eq!(
            AnswerValue::from(AnswerDto::Option { value: "a".into() }),
            AnswerValue::Option("a".into())
        );
    }

    /// 任务列表项是摊平的：任务字段与四个计数在同一层（前端 `TaskListItem`
    /// 直接继承任务字段）。
    #[test]
    fn task_list_item_is_flat_on_the_wire() {
        let item = TaskListItem::new(
            Task {
                id: "t1".into(),
                title: "标题".into(),
                goal: "目标".into(),
                acceptance: None,
                project_scope: vec![],
                tier: Tier::FullAuto,
                status: crate::command_center::TaskStatus::Active,
                dispatcher_agent_id: "d".into(),
                dispatcher_provider: None,
                dispatcher_model: None,
                dispatcher_session_id: None,
                executor_agent_id: Some("e".into()),
                executor_provider: None,
                executor_model: None,
                plan_summary: None,
                auto_run: false,
                created_at: 1,
                updated_at: 2,
                finished_at: None,
            },
            crate::command_center::TaskSummaryCounters {
                total_steps: 3,
                completed_steps: 1,
                running_steps: 1,
                attention_steps: 0,
            },
            vec!["D:/work/alpha".into(), "D:/work/beta".into()],
            2,
        );
        let json = serde_json::to_value(&item).unwrap();
        let flat = json.as_object().expect("对象");
        assert_eq!(flat.get("id").and_then(|v| v.as_str()), Some("t1"));
        assert_eq!(flat.get("status").and_then(|v| v.as_str()), Some("active"));
        assert_eq!(flat.get("total_steps").and_then(|v| v.as_u64()), Some(3));
        assert_eq!(
            flat.get("completed_steps").and_then(|v| v.as_u64()),
            Some(1)
        );
        assert!(flat.get("task").is_none() && flat.get("counters").is_none());
        // 任务的 19 个字段 + 4 个计数 + 项目路径 + 批次数（任务批次）。
        assert_eq!(flat.len(), 25);
        assert_eq!(flat.get("auto_run").and_then(|v| v.as_bool()), Some(false));
        assert_eq!(flat.get("batch_count").and_then(|v| v.as_u64()), Some(2));
        assert_eq!(
            flat.get("project_paths"),
            Some(&serde_json::json!(["D:/work/alpha", "D:/work/beta"]))
        );
    }

    /// 项目显示名：改过名用改名（空白的不算），否则目录名。
    #[test]
    fn project_display_name_prefers_a_custom_name() {
        assert_eq!(project_display_name("alpha", None), "alpha");
        assert_eq!(project_display_name("alpha", Some("  ")), "alpha");
        assert_eq!(
            project_display_name("alpha", Some(" 登录专项 ")),
            "登录专项"
        );
    }

    fn entry(name: &str, path: &str) -> (String, PathBuf) {
        (name.to_string(), PathBuf::from(path))
    }

    /// S8：不重名的不动；重名的带上一级目录，上一级也重就再带一级（完整路径兜底）。
    #[test]
    fn duplicate_project_names_are_told_apart_by_parent_directories() {
        let names = |entries: &[(String, PathBuf)]| disambiguated_display_names(entries);
        assert_eq!(names(&[entry("alpha", "D:/work/alpha")]), ["alpha"]);
        assert_eq!(
            names(&[
                entry("alpha", "D:/work/alpha"),
                entry("test", "D:/work/test"),
                entry("test", "D:/home/test"),
            ]),
            ["alpha", "test（work）", "test（home）"]
        );
        assert_eq!(
            names(&[
                entry("test", "D:/company/work/test"),
                entry("test", "D:/oss/work/test"),
            ]),
            ["test（company/work）", "test（oss/work）"]
        );
        // Windows 写法的路径一样处理。
        assert_eq!(
            names(&[
                entry("test", r"D:\work\test"),
                entry("test", r"D:\home\test")
            ]),
            ["test（work）", "test（home）"]
        );
        // 第三个只在上一级就区分开了，不再往上带；上级不够（就在盘符下）的项目
        // 用完整路径兜底。
        assert_eq!(
            names(&[
                entry("test", "D:/company/work/test"),
                entry("test", "D:/oss/work/test"),
                entry("test", "D:/lab/test"),
                entry("test", "E:/lab/test"),
            ]),
            [
                "test（company/work）",
                "test（oss/work）",
                "test（D:/lab/test）",
                "test（E:/lab/test）",
            ]
        );
    }

    /// S8：区分出来的名字不能撞上别的项目（比如有人恰好改名叫「test（work）」）；
    /// 连路径都一样的加序号。返回的名单两两不同。
    #[test]
    fn display_names_stay_unique_against_other_names_and_identical_paths() {
        let names = disambiguated_display_names(&[
            entry("test（work）", "D:/x/y"),
            entry("test", "D:/work/test"),
            entry("test", "D:/z/test"),
        ]);
        assert_eq!(
            names,
            ["test（work）（x）", "test（D:/work/test）", "test（z）"]
        );

        let names = disambiguated_display_names(&[
            entry("test", "D:/work/test"),
            entry("test", "D:/work/test"),
        ]);
        assert_eq!(names, ["test（D:/work/test）", "test（D:/work/test）（2）"]);
    }

    /// 候选在线上的形状（前端按这几个字段取值）。
    #[test]
    fn candidate_shapes_on_the_wire() {
        let project = CommandCenterProject {
            path: "D:/work/test".into(),
            name: "test".into(),
            display_name: "test（work）".into(),
        };
        assert_eq!(
            serde_json::to_value(&project).unwrap(),
            serde_json::json!({ "path": "D:/work/test", "name": "test", "display_name": "test（work）" })
        );
    }

    /// S6：不能用的智能体也列出来并说明原因；能用的排前面，组内顺序与原来一样。
    #[test]
    fn agents_carry_usability_and_reason_with_usable_first() {
        use crate::agent::TransportSurface::*;
        let usable = agent_entry("a", "Alpha", true, &AcpPreferred, false);
        let missing = agent_entry("b", "Bravo", false, &AcpPreferred, false);
        let cli = agent_entry("c", "Charlie", true, &Cli, false);
        let embedded = agent_entry("d", "Delta", true, &Embedded, false);
        let codex = agent_entry("e", "Echo", true, &CodexAppServer, false);
        let pi = agent_entry("f", "Foxtrot", true, &PiRpc, false);
        assert!(usable.usable && usable.unusable_reason.is_none());
        assert!(codex.usable && pi.usable, "走事件门的通道都能用");
        assert_eq!(
            missing.unusable_reason.as_deref(),
            Some(UNUSABLE_NOT_INSTALLED)
        );
        assert_eq!(cli.unusable_reason.as_deref(), Some(UNUSABLE_CLI_TRANSPORT));
        assert_eq!(
            embedded.unusable_reason.as_deref(),
            Some(UNUSABLE_CLI_TRANSPORT)
        );
        // 没装又走 CLI 通道：先说没装。
        assert_eq!(
            agent_unusable_reason(false, &Cli),
            Some(UNUSABLE_NOT_INSTALLED)
        );

        let ordered = order_agents(vec![
            (false, missing),
            (false, cli.clone()),
            (true, usable.clone()),
            (false, codex.clone()),
            (false, embedded),
            (false, pi.clone()),
        ]);
        let ids: Vec<&str> = ordered.iter().map(|a| a.id.as_str()).collect();
        assert_eq!(ids, ["a", "e", "f", "b", "c", "d"]);

        assert_eq!(
            serde_json::to_value(&cli).unwrap(),
            serde_json::json!({
                "id": "c",
                "label": "Charlie",
                "usable": false,
                "unusable_reason": "cli_transport",
                "builtin": false,
            })
        );
        // 内置智能体带标记：前端「执行者默认选内置智能体」只认这个标志，不写死智能体 id
        // （收口批评审 R-B P1-2）。
        let builtin = agent_entry("jishu-self", "Jishu Agent", true, &PiRpc, true);
        assert_eq!(
            serde_json::to_value(&builtin).unwrap()["builtin"],
            serde_json::json!(true)
        );
    }

    /// 没启动时命令返回一句人话（不是 panic、不是内部错误）。
    #[test]
    fn missing_service_is_a_plain_error() {
        // 服务没有 Debug：只取错误那一支。
        let error_of = |state: &CommandCenterState| -> String {
            match service(state) {
                Err(error) => error,
                Ok(_) => panic!("服务留空时不该取到服务"),
            }
        };
        let state = CommandCenterState {
            service: None,
            error: Some("任务档案库的版本（2）高于当前程序支持的版本（1）".into()),
            memo: Memo::default(),
        };
        assert_eq!(
            error_of(&state),
            "任务指挥台没有启动：任务档案库的版本（2）高于当前程序支持的版本（1）"
        );
        let state = CommandCenterState {
            service: None,
            error: None,
            memo: Memo::default(),
        };
        assert_eq!(error_of(&state), "任务指挥台没有启动：原因未知");
    }
}
