//! 任务指挥台的 Tauri 命令（v0.10.0 需求2）。
//!
//! 命令名与入参形状以前端 `src/features/command-center/api.ts` 为准：入参
//! camelCase（Tauri 自动对应到 snake_case 形参），返回值 snake_case（任务层的
//! model 类型直接序列化）。这里只做三件事：参数校验（说人话）、取服务、调任务层
//! 的方法。查询类方法同步且碰 SQLite，放进阻塞线程池；动作类是异步的，直接等。
//!
//! 档案库打不开时应用照常启动：服务留空，命令返回一句说明（见 [`setup`]）。
//!
//! v0.10.1 需求4 L5 起命令按领域分在子文件里（都只搬位置、不改逻辑）。本文件留托管状态、启动装配、几个共用助手
//! 和主智能体那一轮的发言权；子文件的东西在这里原样再导出，`lib.rs` 里的注册路径
//! （`commands::command_center::<命令名>`）不变：
//!
//! | 子文件 | 放什么 |
//! | --- | --- |
//! | `candidates` | 候选数据：可用项目与全部智能体（能不能用、为什么不能用） |
//! | `agent_tags` | 智能体标签（v0.10.3 需求1）：列表、加、改、删——智能体管理页用，改动都进数据集台账 |
//! | `tasks` | 建任务（表单 / 一句话发起）、列表与详情、重新分派、没拿到方案之后重试、取消、开始执行、删除、需要你处理 |
//! | `steps` | 换某一步的执行者、打断、推进、重试、跳过、答执行者的请求、任务的产物；人在界面上直接调整方案（v0.10.2 需求15：追加 / 插入 / 编辑 / 挪动 / 删除 / 暂缓 / 取消暂缓） |
//! | `batches` | 安排下一批 |
//! | `settings` | 改审批档 |
//! | `sessions` | 会话侧的查询：主智能体的会话在哪儿、会话属于哪个任务 / 哪一步、出方案轮次分隔线的标题 |

use std::sync::{Arc, Mutex};

use tauri::{AppHandle, Emitter, Manager};

use crate::command_center::{CommandCenterService, LeadMessageKind, Step, Task, TaskEvent};
use crate::commands::command_center_launcher::{command_center_gate, HubLauncher, Memo};
use crate::AppState;

mod agent_tags;
mod batches;
mod candidates;
mod lead_talk;
mod sessions;
mod settings;
mod steps;
mod tasks;
pub(crate) use agent_tags::*;
pub(crate) use batches::*;
pub(crate) use candidates::*;
pub(crate) use lead_talk::*;
pub(crate) use sessions::*;
pub(crate) use settings::*;
pub(crate) use steps::*;
pub(crate) use tasks::*;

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

/// 本实例要退出了（v0.10.2 需求16）：把自己从活实例表里删掉，下一个实例立刻接管，不用等
/// 心跳过期。`window_lifecycle` / `update` 的各个退出路径在 `app.exit(0)` 前调；服务没起就无事。
pub(crate) fn note_app_exiting(app: &AppHandle) {
    if let Some(service) = service_of(app) {
        service.note_exiting();
    }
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

/// 一批任务都变了（v0.10.1 需求11：批量归档 / 取消归档）：同一个事件不带任务号，界面按「全部可能变了」
/// 重读一遍（去抖之后只查一次）。
pub(crate) fn notify_all_changed(app: &AppHandle) {
    let _ = app.emit("command-center-event", serde_json::json!({}));
    crate::window_lifecycle::request_tray_attention_refresh(app);
}

/// 从应用句柄取服务，没起来时报一句说明（同 [`service`]）。给只带 `AppHandle`、不带 `State` 的命令用
/// （归档会话，`commands::sessions::archive_set_sessions`）。
pub(crate) fn service_from_app(app: &AppHandle) -> Result<Arc<CommandCenterService>, String> {
    let cc = app
        .try_state::<CommandCenterState>()
        .ok_or_else(|| "任务指挥台还没有启动".to_string())?;
    service(&cc)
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

/// 一次性补标：档案库升到带标记表的那一版之后，第一次启动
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
fn lead_action_tool_probe(app: AppHandle) -> impl Fn(&str) -> bool + Send + Sync {
    move |agent_id: &str| {
        crate::extension_deploy::is_bundled_extension_enabled("hub-ext.lead-action")
            && registry_of(&app)
                .ok()
                .and_then(|registry| {
                    registry.require_agent(agent_id).ok().map(|agent| {
                        agent
                            .capabilities()
                            .contains(crate::agent::AgentCapabilities::LEAD_ACTION_TOOL)
                    })
                })
                .unwrap_or(false)
    }
}

/// 这家智能体当执行者时，它在项目目录里的会话带不带 `jishu_step_result` 工具（2026-12-10 第四个测试包
/// 反馈第 5 条）：同上面那条判定，问**能力位**（`AgentCapabilities::STEP_RESULT_TOOL`）和随包扩展开没开
/// （`CommandCenterService::set_step_result_tool_probe`）。用户关了这个扩展就答「不带」，引擎改让执行者
/// 在回复末尾写 STEP_RESULT 行。
fn step_result_tool_probe(app: AppHandle) -> impl Fn(&str) -> bool + Send + Sync {
    move |agent_id: &str| {
        crate::extension_deploy::is_bundled_extension_enabled("hub-ext.step-result")
            && registry_of(&app)
                .ok()
                .and_then(|registry| {
                    registry.require_agent(agent_id).ok().map(|agent| {
                        agent
                            .capabilities()
                            .contains(crate::agent::AgentCapabilities::STEP_RESULT_TOOL)
                    })
                })
                .unwrap_or(false)
    }
}

/// 「这家智能体叫什么」（v0.10.1 需求4）：登记簿里它的显示名，和聊天页智能体切换器、指挥台候选清单是同一个
/// 字段。只读登记簿、不探测；插件重载会换一份登记簿，所以每次现取，不攥着建服务时那一份。叫不出给 `None`。
fn agent_label_probe(app: AppHandle) -> impl Fn(&str) -> Option<String> + Send + Sync {
    move |agent_id: &str| {
        registry_of(&app)
            .ok()
            .and_then(|registry| {
                registry
                    .get(agent_id)
                    .map(|agent| agent.info().display_name)
            })
            .filter(|name: &String| !name.trim().is_empty())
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
            // 执行者怎么报结果（2026-12-10 第四个测试包反馈第 5 条）：同样由这里告诉引擎。
            service.set_step_result_tool_probe(Arc::new(step_result_tool_probe(app.clone())));
            // 时间线里写到执行者时用显示名（v0.10.1 需求4 分步执行）：引擎不认识任何一家智能体，由这里告诉它。
            service.set_agent_label_probe(Arc::new(agent_label_probe(app.clone())));
            // 方案里写了模型的步骤校验候选（2026-12-24 批次02 反馈）：引擎不认识
            // 登记簿，候选清单由这里交给它（和发起页模型下拉同源）。
            service.set_model_options_probe(Arc::new(candidates::model_options_probe(app.clone())));
            // 「看一步」读执行者的会话（v0.10.2 需求15 批次02）：和界面上打开步骤会话同一条读法
            // （产物查询那一条），引擎不自己碰智能体的会话文件。
            {
                let app_for_reader = app.clone();
                service.set_session_reader(Arc::new(
                    move |agent_id: &str, encoded: &str, session_id: &str| {
                        let registry = registry_of(&app_for_reader)?;
                        registry
                            .require_agent(agent_id)?
                            .get_session_messages(session_id, encoded)
                    },
                ));
            }
            // 主会话里排队的话怎么送（v0.10.2 需求15 批次02，02 的 17.4 / E48）：引擎问着的那一轮
            // 收场后，把队列里的话按「用户在主会话里说话」的正常路径发出去——拿发言权、附任务
            // 现状块，和人在会话页里发话同一条链。IO 在起出来的任务里做（事件门只负责叫它）。
            // v0.10.3 需求2 批次07：带上路名（完成汇报 / 停下转告 / 排队话 / 交回重试）——接入层把它写进
            // 代送回合的开始事件。
            {
                let app_for_sender = app.clone();
                service.set_lead_message_sender(Arc::new(
                    move |task_id: &str, kind: LeadMessageKind, message: &str| {
                        let app = app_for_sender.clone();
                        let (task_id, message) = (task_id.to_string(), message.to_string());
                        tauri::async_runtime::spawn(async move {
                            if let Err(error) =
                                deliver_queued_lead_message(&app, &task_id, kind, &message).await
                            {
                                log::warn!(
                                    "[command-center] 任务 {task_id} 代送的话没送出去（{}）：{error}",
                                    kind.as_str()
                                );
                            }
                        });
                    },
                ));
            }
            // 会话的引擎怎么停掉并等退出（v0.10.2 需求16，1.9 真机 WTM-3）：收场清树删一棵树之前，
            // 先收掉工作目录在那棵树里的步骤会话——Windows 上进程把树当当前目录，git 删不掉。停法
            // 与删会话「立即停引擎」、切工作树「停用并清理」同一套（`chat::stop_session_engine`：
            // 连接型发 Shutdown 限时等收尾，命令行通道结束进程树——引擎带的孩子进程一并收）。
            {
                let app_for_stop = app.clone();
                service.set_engine_stopper(Arc::new(move |targets: &[(String, String)]| {
                    let app = app_for_stop.clone();
                    let targets = targets.to_vec();
                    Box::pin(async move {
                        for (agent_id, session_id) in &targets {
                            match crate::chat::stop_session_engine(&app, agent_id, session_id).await
                            {
                                crate::chat::SessionEngineStop::NoProcess
                                | crate::chat::SessionEngineStop::Stopped
                                | crate::chat::SessionEngineStop::Terminated => {}
                                crate::chat::SessionEngineStop::StillFinishing
                                | crate::chat::SessionEngineStop::TerminateFailed => {
                                    return Err(format!("会话 {session_id} 的引擎还没退干净"));
                                }
                            }
                        }
                        Ok(())
                    }) as _
                }));
            }
            backfill_lead_marks_once(&service);
            // v0.10.3 需求32：删除审计 → 任务时间线（任务内发起的删除每条一个事件）。
            crate::command_center::step_worktree::install_safe_delete_bridge(&service);
            // v0.10.3 需求2 批次07：机枢代送的回合（完成汇报 / 停下转告 / 排队话）开始时接入层发一条显式事件，
            // 结束时这里发——这一轮的收场过门那一刻（判在门里、发在门外：门只改内存，这里才有 app）。
            // 界面据此接流 / 补读，不用再靠「页面正好开着、agent-event 正好被谁收着」。结束事件比同批的
            // `agent-event` 先到，界面两头都认（接上了的不补读）。
            {
                let gate = command_center_gate(service.clone(), launcher.memo());
                let svc = service.clone();
                let app_for_hub = app.clone();
                crate::acp_runtime::set_event_gate(Some(Arc::new(move |events, session_key| {
                    let out = gate(events, session_key);
                    for ended in hub_turn_end_announcements(&svc, events, session_key) {
                        log::info!(
                            "[command-center] 代送回合结束：会话 {} #{} 路 {} → {}（hub-turn-ended）",
                            ended.turn.session_id,
                            ended.turn.turn_no,
                            ended.turn.kind.as_str(),
                            serde_json::to_string(&ended.reason).unwrap_or_default()
                        );
                        let _ = app_for_hub.emit(HUB_TURN_ENDED_EVENT, &ended);
                    }
                    out
                })));
            }
            // v0.10.2 需求15 批次04（D19）：任务会话判定源装进运行时层（事件门同款——运行时层
            // 不认识任务层，上层把判定装下来）。起引擎（prepare_gui_turn）与审批链（policy）
            // 都问它：任务会话在只读档下按完全访问，不带只读白名单。
            crate::agent::policy::set_task_session_probe(Some(std::sync::Arc::new({
                let service = service.clone();
                move |project_path: &str, session_id: &str| {
                    service.is_task_session(project_path, session_id)
                }
            })));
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

/// 某条会话是不是某个任务的分派者会话（`get_session_messages` 据此把引擎问它的轮次藏起来）。
pub(crate) fn is_lead_session(cc: &CommandCenterState, session_id: &str) -> bool {
    service(cc)
        .map(|s| s.is_lead_session(session_id))
        .unwrap_or(false)
}

/// 打了「主智能体会话」标记的会话号：常规会话列表、
/// 标题栏的状态灯据此不列它们。指挥台没起来 → 空集（照旧全列）。
///
/// 放到后台线程去问。v0.10.1 需求6 起会话列表也走这里（`list_sessions` 读会话、查聚合会话库整段都在
/// 阻塞线程池里）：查档案库会等文件锁，放在异步工作线程 / 界面线程上都会把别的事挡住
/// （标题栏每 3 秒问一次「哪些会话在跑」，v0.10.0 终审 Z-P1-3）。
pub(crate) async fn lead_session_ids_off_thread(
    cc: &CommandCenterState,
) -> std::collections::HashSet<String> {
    match service(cc) {
        Ok(service) => blocking(move || Ok(service.lead_session_ids()))
            .await
            .unwrap_or_default(),
        Err(_) => Default::default(),
    }
}

/// 归档了的会话号（v0.10.1 需求11）：常规会话列表据此把归档的收进「已归档」一组。读法同取主智能体
/// 会话的标记，也放到后台线程去问（理由同上）。指挥台没起来 → 空集（照常全列在原来的分组里）。
pub(crate) async fn archived_session_ids_off_thread(
    cc: &CommandCenterState,
) -> std::collections::HashSet<String> {
    match service(cc) {
        Ok(service) => blocking(move || Ok(service.archived_session_ids()))
            .await
            .unwrap_or_default(),
        Err(_) => Default::default(),
    }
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
