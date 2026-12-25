use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager};
use tokio::io::AsyncWriteExt;
use tokio::process::ChildStdin;

use crate::agent;
use crate::agent_runtime::{self, AgentTurnRequest};
use crate::AppState;

pub(crate) mod image_dispatch;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatSession {
    pub agent_id: String,
    pub session_id: String,
    pub process_id: u32,
}

#[derive(Clone)]
pub struct ChatProcess {
    pub agent_id: String,
    pub process_id: u32,
    pub stdin: Option<Arc<Mutex<Option<ChildStdin>>>>,
    pub acp: Option<crate::acp_runtime::AcpControl>,
    /// 启动签名（agent_runtime::acp_turn_signature；空 = 未知，跳过漂移检测）。
    /// 长驻进程的 --model/--provider/通道 env 在 spawn 时固定，GUI 切换配置
    /// 只落盘不触达旧进程——发送时比对签名，漂移且回合空闲则回收重拉。
    pub spawn_signature: String,
    /// v0.9.6 需求4：所属项目编码（encode_project_path；标题栏项目标签据此
    /// 归属——chat_active_sessions 返回给前端）。
    pub project_encoded: String,
}

pub struct ChatState {
    pub processes: HashMap<String, ChatProcess>,
}

impl ChatState {
    pub fn new() -> Self {
        Self {
            processes: HashMap::new(),
        }
    }
}

/// v0.8.1 需求7：会话启用工具集非空时，把工具说明块作为后缀附加到 prompt。
/// ACP 存活会话早退路径与新回合路径共用（P0 修复：早退路径曾跳过注入，
/// 持久进程第二轮起注入块从未附加）。
/// M0：注入前先把暂存键（新会话输入框勾选）并入本会话键。
/// M6/P2-2：migrate/get 只操作 session-tools.json、不依赖 AppState——
/// 移到 state.lock() 之前，锁内只保留真正需要 s.tool_plugins 的渲染段。
/// v0.9.0 需求3 方案 C：前端不再嵌 [JISHU-TOOLS] 文本标记，净化步骤删除
/// （版本级裁决：手输字面标记亦不防御）；本条消息的工具快照由注入块
/// 随 prompt 持久化、回放经 extract_tool_snapshot 派生。
/// v0.9.5 重构：注入块（图片委派/工具/MCP 提示）统一后缀追加，标记对与
/// 剥离链单源于 agent::internal_prompts。
/** 图片委派提示（需求2→需求5 T9 识图路由）：消息含附件行「图片N（批次 …）
 *  : <路径>」且激活模型 input 不含 image → 注入识图路由话术（识图路由插件
 *  session.image-dispatch 可用 → 其配置生效；不可用 → 内置兜底话术）。
 *  话术按场景路由：简单识别优先 MCP 识图工具、复杂分析优先 subagent，
 *  互为兜底，双败如实告知用户。
 *  v0.9.5 重构：注入位置改**后缀**（追加在用户消息之后，用户裁决），默认
 *  话术经 internal_prompts 版本登记（PROMPT_IMAGE_DISPATCH）。 */
fn append_image_dispatch_hint(message: &str) -> String {
    let has_image_line = message
        .lines()
        .any(|l| l.contains("（批次") && l.contains("图片") && l.contains(':'));
    if !has_image_line {
        return message.to_string();
    }
    if active_model_supports_image() {
        return message.to_string();
    }
    let route = image_dispatch::resolve_image_dispatch_route();
    format!(
        "{message}
{}{}{}",
        agent::internal_prompts::IMAGE_DISPATCH_OPEN,
        image_dispatch::compose_image_dispatch_hint(&route),
        agent::internal_prompts::IMAGE_DISPATCH_CLOSE,
    )
}

/** 激活模型的图像输入能力（models.json 条目 input 含 "image"）。 */
fn active_model_supports_image() -> bool {
    let Ok(Some(active)) = crate::agent::jishu_self::jishu_settings::get_active() else {
        return false;
    };
    let Ok(Some(provider)) =
        crate::agent::jishu_self::pi_models_config::get_provider(&active.provider)
    else {
        return false;
    };
    provider
        .models
        .as_ref()
        .map(|models| {
            models
                .iter()
                .any(|m| m.id == active.model && m.input.iter().any(|i| i == "image"))
        })
        .unwrap_or(false)
}

/// v0.10.0 需求1：记忆引导块 / 会话钉住块殿后最后（记忆是背景层，工具是本轮行动
/// 层）——`memory_inject::compose_suffix` 自己判定时机、读数据、记状态，任何
/// 存储故障都只返回空后缀，不阻塞发送。`agent_id` 只进注入记录。
///
/// `memory_projects`（v0.10.3 需求12 批次02 反馈 / 批次03）：记忆的项目层按哪些项目取——主会话
/// （分派者会话）跑在 hub 自己的目录里，那一层永远空着，改按任务涉及的**记忆集合**取（范围所选 ∪
/// 步骤所在；哪一笔带哪几个由注入判定定）；普通会话传空 = 按 `project_path`。它只影响记忆块与记录里
/// 的「记忆取自哪些项目」，`project_path` 仍是会话自己的项目（记录 `project_path`、设置页跳转依据不变）。
///
/// `equip_block`：这一条消息要附的可装插件目录（v0.10.1 需求5）。它是联网预检索
/// 之后的结果，由调用方在进这里之前经 [`compose_equip_block`] 异步算好传进来
///（本函数是同步的，不在这里等网络）；空串 = 不附。
#[allow(clippy::too_many_arguments)]
fn compose_tool_message(
    state: &tauri::State<'_, Mutex<AppState>>,
    session_id: &str,
    project_path: &str,
    memory_projects: &[String],
    agent_id: &str,
    message: String,
    lead_block: &str,
    equip_block: &str,
) -> String {
    // v0.9.5 重构（用户裁决）：内部提示词一律**后缀**注入——用户消息在最前，
    // 图片委派块紧随其后（直指上方附件行），工具块 / MCP 提示殿后。历史格式
    // （v0.9.5 前的前缀/小写标记）不做剥离兼容（版本级裁决）。
    let message = append_image_dispatch_hint(&message);
    // v0.9.8 评审修复轮 R2：此处原有「新会话暂存键 → 本条会话」的工具集迁移，
    // 已删——评审修复轮 R1-5 起「本条消息带哪些工具」由发送入口按消息文本
    // 解析并写入本条会话键（见 commands::session_tools::apply_turn_tool_set），前端
    // 不再往暂存键 `__new_session__` 写任何东西，那次迁移永远迁不到内容。
    let tool_ids = agent::tool_plugin::get_session_tools(session_id);
    let Ok(s) = state.lock() else {
        return message;
    };
    let tools = s.tool_plugins.lock().unwrap_or_else(|e| e.into_inner());
    let mut out = message;
    if tool_ids.is_empty() {
        // v0.9.1 需求12：未勾选工具插件的会话也注入 MCP 解析服务提示——
        // 每个智能体每轮消息都能识别 jishu-hub 聚合服务并优先经它调用
        // MCP 工具（存在启用的 [mcp] 插件才有块；无则消息原样返回）。
        let refs: Vec<&agent::tool_plugin::ToolPlugin> = tools.iter().collect();
        let hint = agent::tool_plugin::render_hub_mcp_resolver_hint(&refs);
        if !hint.is_empty() {
            out = format!("{out}\n\n{hint}");
        }
    } else {
        let matched: Vec<&agent::tool_plugin::ToolPlugin> = tools
            .iter()
            .filter(|t| tool_ids.iter().any(|id| id == t.id()))
            .collect();
        if !matched.is_empty() {
            let block = agent::tool_plugin::render_tool_block(&matched);
            if !block.trim().is_empty() {
                out = format!("{out}\n\n{block}");
            }
        }
    }
    if !equip_block.is_empty() {
        out = format!("{out}\n\n{equip_block}");
    }
    // v0.10.0 公司实测反馈轮装包后第二轮：人往分派者（主智能体）会话里发的话，后面附任务现状
    // 与动作约定（`command_center/talk.rs`）；空串 = 这一条不带。它也是行动层，排在记忆块之前。
    if !lead_block.is_empty() {
        out = format!("{out}\n\n{lead_block}");
    }
    // v0.10.0 需求1（实施细化 M-j）：会话钉住块 + 记忆引导块追加在最末——同一
    // 发送入口、四家智能体同一条链。后缀以「空一行 + 起始标记」开头，空串表示
    // 这一条不带；标记对与剥离链单源于 agent::internal_prompts。
    out.push_str(&crate::memory_inject::compose_suffix(
        session_id,
        project_path,
        memory_projects,
        agent_id,
    ));
    out
}

/// 这一条消息的记忆按哪些项目取——记忆集合（v0.10.3 需求12 批次02 反馈 / 批次03）：主会话（分派者
/// 会话）跑在 hub 自己的目录里，按那个目录取记忆三层全空、一条消息都没被注入过——它该带的是**任务
/// 涉及的项目**的记忆。只在会话的项目就是分派者目录时问一次指挥台（按会话号认任务：引擎预分配的
/// 临时键 / 真实号、人在主会话说话都认）；查不到 → 空，照旧按会话目录；普通会话（项目不在分派者目录）
/// 不进来，不多一次库查询。引擎那条路与人在主会话说话都经 [`send_turn`]，所以这里不区分谁发的。
async fn lead_memory_projects_for_send(
    app: &AppHandle,
    session_id: Option<&str>,
    project_path: &str,
) -> Vec<String> {
    match session_id {
        Some(sid) if crate::agent_runtime::is_lead_workspace(project_path) => {
            crate::commands::command_center::lead_memory_projects(app, sid).await
        }
        _ => Vec::new(),
    }
}

/// 这一条消息要附的可装插件目录（v0.10.1 需求5）：判定与预检索在
/// `agent::equip_catalog`。已装判定对齐 plugin_list 真源：registry（组合件 /
/// 内置 TS 件等全量）∪ tool_plugins（TOML 工具件）——锁内只取 id，不等网络。
/// 开关关着（默认关闭）在里头直接回空串，不做任何 IO。
async fn compose_equip_block(
    state: &tauri::State<'_, Mutex<AppState>>,
    session_id: &str,
    project_path: &str,
    message: &str,
) -> String {
    let installed_curated: Vec<String> = {
        let Ok(s) = state.lock() else {
            return String::new();
        };
        let mut ids: Vec<String> = s
            .registry
            .list_plugins()
            .iter()
            .map(|p| p.id.clone())
            .collect();
        for t in s
            .tool_plugins
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
        {
            ids.push(t.id().to_string());
        }
        ids
    };
    agent::equip_catalog::compose_block(&installed_curated, session_id, project_path, message).await
}

/// 人在会话页里发消息（界面调用的命令）。与 [`send_message_as`] 只差一步：这条会话若是某个任务的
/// 分派者会话，先拿下那个任务的发言权、把任务现状块附在消息后面（v0.10.0 公司实测反馈轮装包后
/// 第二轮反馈）；话没发出去就把发言权还回去，发出去了则由引擎攥到分派者答完。
///
/// v0.10.2 需求16 第二步：**新对话**的第一句话在这里取走浮层里拨开的「Worktree 模式」一次性
/// 意图，落到会话号下（`session_worktrees`）。起手不建树——这个对话从项目主目录里跑，建几棵、
/// 什么时候换由智能体经工具定。只有界面发话的这一条路取——引擎拉起的步骤会话不取（任务级的
/// Worktree 模式是另一套，档案库里自己记着）。
#[tauri::command]
pub async fn send_message(
    app: AppHandle,
    state: tauri::State<'_, Mutex<AppState>>,
    agent_id: String,
    project_path: String,
    session_id: Option<String>,
    message: String,
    model_override: Option<(String, String)>,
    tool_ids: Option<Vec<String>>,
) -> Result<ChatSession, String> {
    let lead = crate::commands::command_center::begin_lead_turn(&app, session_id.as_deref()).await;
    let lead_block = lead
        .as_ref()
        .map(|turn| turn.block.as_str())
        .unwrap_or_default();
    let held_for = lead
        .as_ref()
        .map(|turn| (app.clone(), turn.task_id.clone()));
    let project_for_mode = crate::project::resolve_project_root_or_default(&project_path);
    let agent_for_mode = agent_id.clone();
    let mut session_id = session_id;
    let mut mode_key: Option<String> = None;
    if session_id
        .as_deref()
        .is_none_or(|sid| crate::agent::command_config::is_transient_session_id(sid))
    {
        // 新对话：拨开的开关（有则取走，一次性）落在这个会话号下。还没有号的那句先定一个临时号
        // （和从前领工作树时的做法一样——真实号解析出来以后跟着换名）。
        if crate::session_worktrees::take_next_session_armed(&agent_id, &project_for_mode) {
            let key = session_id
                .clone()
                .unwrap_or_else(|| format!("pending-{}", uuid::Uuid::new_v4()));
            let _ = crate::session_worktrees::set_mode(&key, true);
            mode_key = Some(key.clone());
            session_id = Some(key);
        }
    }
    let sent = send_turn(
        app,
        state,
        agent_id,
        project_path,
        session_id,
        message,
        model_override,
        tool_ids,
        // 人在界面上发的话：是不是任务会话由 prepare_gui_turn 按判定源算（那里统一判定）。
        false,
        lead_block,
        None,
    )
    .await;
    if sent.is_err() {
        if let Some((app, task_id)) = held_for {
            crate::commands::command_center::release_lead_turn(&app, &task_id);
        }
        // 取了模式没发出去（这句话没发成）：放回去，下一个新对话还能用。
        if let Some(key) = mode_key {
            let _ = crate::session_worktrees::set_mode(&key, false);
            crate::session_worktrees::arm_next_session(&agent_for_mode, &project_for_mode);
        }
    }
    sent
}

/// 引擎自己拉起的回合用的发送入口（任务指挥台的出站适配器）：和界面那条同一个本体，`lead_block`
/// 传空。工作树（v0.10.2 需求16，02 第 2.2 节）：任务步骤的树从这里带给发送本体——新会话进树里跑，
/// 已有会话也以步骤的树为准（第三方执行者的会话记录不认工作树，不带着跑就回主目录了）；树目录
/// 不在了发送本体自己回落主目录。真实入口是 [`send_turn`]。
///
/// v0.10.2 需求15 批次04（D19）：指挥台拉起的回合**一律按任务会话对待**（新会话拿临时键发起，
/// 按会话号找不到步骤）——引擎永远不带只读白名单。
#[allow(clippy::too_many_arguments)]
pub(crate) async fn send_message_as(
    app: AppHandle,
    state: tauri::State<'_, Mutex<AppState>>,
    agent_id: String,
    project_path: String,
    session_id: Option<String>,
    message: String,
    model_override: Option<(String, String)>,
    tool_ids: Option<Vec<String>>,
    lead_block: &str,
    worktree_path: Option<&str>,
) -> Result<ChatSession, String> {
    send_turn(
        app,
        state,
        agent_id,
        project_path,
        session_id,
        message,
        model_override,
        tool_ids,
        true,
        lead_block,
        worktree_path,
    )
    .await
}

/// 发送入口的本体：偏好、日志桥、事件出口、记忆注入都在这一条链上。界面的命令是
/// [`send_message`]（领到工作树时带上 `new_session_worktree`）；引擎自己拉起的回合走
/// [`send_message_as`]、`lead_block` 传空——引擎问分派者时正拿着那个任务的发言权，不能再走
/// 「人说话」那条路去等它（装包后第二轮补修：那样每一步的复核都会卡满一次超时）。
///
/// `lead_block`：要附在消息后面的任务现状块；空 = 不附。
/// `new_session_worktree`：给了就在这棵工作树里跑（目录不在了回落：新对话照项目目录，已有会话看
/// 自己的记录）。界面的命令是「新对话领到的树」（v0.10.1 需求2）；引擎那条路传的是**任务步骤的树**
/// （v0.10.2 需求16）——新会话、已有会话都以它为准。
/// `task_session`：这一回合已知按任务会话对待（v0.10.2 需求15 批次04，D19）——指挥台拉起的回合
/// 传 `true`；人在界面上发的话传 `false`，`prepare_gui_turn` 里再按判定源算（全局只读时才问）。
#[allow(clippy::too_many_arguments)]
pub(crate) async fn send_turn(
    app: AppHandle,
    state: tauri::State<'_, Mutex<AppState>>,
    agent_id: String,
    project_path: String,
    session_id: Option<String>,
    message: String,
    model_override: Option<(String, String)>,
    // 本条消息的工具集（v0.9.8 评审修复轮 R1-5）。None = 按消息文本里的
    // `@[名]` 引用解析（所有出口的默认）；编辑重发显式传入（文本之外还
    // 带着「编辑态保留的工具」这一意图）。
    tool_ids: Option<Vec<String>>,
    task_session: bool,
    lead_block: &str,
    new_session_worktree: Option<&str>,
) -> Result<ChatSession, String> {
    // v0.10.1 需求6（跨智能体会话共享）：这条会话是切换过智能体的聚合会话的新一段、而且登记着要带
    // 内部提示词——取出来附在这条消息后面（只挂新一段的第一条；取走即清，消息重新组装也不会挂第二遍）。
    // 这一条最终没发出去（下面任何一步出错返回）由它自己放回去，下一条还带着。
    let mut handoff = crate::session_handoff::HandoffTake::take(&agent_id, session_id.as_deref());
    let handoff_block = handoff.block().to_string();
    let lead_with_handoff;
    let lead_block = if handoff_block.is_empty() {
        lead_block
    } else {
        lead_with_handoff = [lead_block, handoff_block.as_str()]
            .iter()
            .filter(|part| !part.is_empty())
            .copied()
            .collect::<Vec<&str>>()
            .join("\n\n");
        lead_with_handoff.as_str()
    };
    // v0.9.7 需求5 E2：project_root 兜底换算（空 → 默认空间；正常路径不受影响）。
    let project_path = crate::project::resolve_project_root_or_default(&project_path);
    // v0.10.3 需求12 批次02 反馈 / 批次03：主会话的记忆集合（见 [`lead_memory_projects_for_send`]）。
    let memory_projects =
        lead_memory_projects_for_send(&app, session_id.as_deref(), &project_path).await;
    // v0.9.7 需求14：会话级模型注入——显式 override（调用方指定）优先，其次
    // 会话锁定模型（新会话/transient 无记录回落全局 active）。
    let model_override = crate::session_models::resolve_override(
        &session_id.clone().unwrap_or_default(),
        model_override,
    );
    // v0.9.7 需求5 E5：恢复既有会话（真实 id 直传）→ 幂等确保会话子目录
    //（默认空间专属；非默认空间 no-op）。
    if let Some(ref sid) = session_id {
        if !crate::agent::command_config::is_transient_session_id(sid) {
            let _ =
                crate::project::ensure_session_workspace(std::path::Path::new(&project_path), sid);
        }
    }
    // v0.9.6 需求4：项目编码先缓存（project_path 随后 move 进 turn 请求，
    // 进程表条目需要它做项目归属）。
    let spawn_project_encoded = crate::project::encode_project_path(&project_path);
    log::info!(
        "send_message: agent={}, project={}, session={:?}, message_len={}",
        agent_id,
        project_path,
        session_id,
        message.len()
    );

    // v0.7.0 需求一：agent_id 由前端按会话作用域传入，不再从全局 active 读取。
    // 校验 agent_id 合法性（require_agent 返回错误时提前失败）。
    // v0.9.8 评审修复轮 R1-2：丢消息保护按**能力位**生效，不按智能体名字
    // 分支（只问能力位不问身份）。PERSISTED_RECEIPT = 该通道会把用户消息落盘
    // 并回报落盘事实，hub 侧的防丢账因此可对账；ACP 通道无落盘回执，记账
    // 会永假「未送达」，故不声明、不记账。
    let tracks_delivery = {
        let s = state
            .lock()
            .map_err(|_| "App state lock poisoned".to_string())?;
        s.registry
            .require_agent(&agent_id)?
            .capabilities()
            .contains(agent::AgentCapabilities::PERSISTED_RECEIPT)
    };

    // v0.9.8 需求2 D2-2 L1（账先行）：发送入口即记 pending 防丢账——prompt
    // 落地前（进程重拉/spawn 竞态）任何阶段挂死，重载后都有「未送达」徽标
    // +删除出口（复用 F2 既有机制，零新 UI）。
    // 评审修复轮 R1-1：记账得到这笔账的**身份**，随发送请求带到引擎侧；
    // prompt 真正写入引擎时按身份把入口账结算为落地账（见
    // pending_messages::confirm_entries）。销账见 pending_messages 模块说明
    //（评审修复轮 R2：按身份与顺序，不比文本）。
    // 同步 Err（进程表/路径等罕见失败）留账——「未送达」事实成立。
    let pending_entry = if tracks_delivery {
        session_id
            .as_ref()
            .and_then(|sid| crate::pending_messages::record(sid, &agent_id, &message))
    } else {
        None
    };
    let pending_entries: Vec<crate::pending_messages::PendingEntryRef> =
        pending_entry.into_iter().collect();

    if let Some(ref sid) = session_id {
        if let Some(process) = existing_chat_process(&app, sid, &agent_id) {
            // ── 启动签名漂移检测（临时需求：模型切换不生效修复）──
            // 长驻进程的 --provider/--model、通道 env 在 spawn 时固定；GUI 切换
            // 激活模型/通道只落配置文件，旧进程沿旧值调用（用户实测：FlashX 切
            // flash 后会话仍报 FlashX 无权限）。漂移且回合空闲 → 回收进程按当前
            // 配置重拉（resume 同一会话）；回合进行中不回收（steer 语义优先），
            // 下一空闲发送自愈。
            let drifted = if let Some(acp) = process.acp.as_ref() {
                !acp.turn_active() && !process.spawn_signature.is_empty() && {
                    // v0.10.1 需求2：签名要按这个会话此刻的工作目录算（在工作树里跑的会话，
                    // 启动命令多一段），否则每一句都被当成「配置变了」而重拉进程。
                    let worktree = session_worktree_dir(
                        &app,
                        state.inner(),
                        &agent_id,
                        &project_path,
                        sid,
                        false,
                    )
                    .await;
                    current_spawn_signature(
                        &state,
                        &agent_id,
                        &project_path,
                        sid,
                        worktree.as_deref(),
                    )
                    .is_some_and(|sig| sig != process.spawn_signature)
                }
            } else {
                false
            };
            if drifted {
                let pid = process.process_id;
                log::info!(
                    "spawn signature drifted for session {sid} (model/channel config changed), recycling process {pid}"
                );
                if let Some(acp) = process.acp.as_ref() {
                    acp.shutdown().await;
                    // v0.9.6 需求6 F4：shutdown 是 fire-and-forget——不等旧进程
                    // 收尾就重拉，新旧进程会短暂并发写同一会话 JSONL（旧进程
                    // flush 大文件/被 5s 超时强杀期间仍在写）。有限等待收尾
                    //（≤8s：child.wait 5s + 杀树余量）再重拉；超时不阻塞
                    //（F1 守卫保证旧 on_finish 不误删新条目，旧进程随后被强杀）。
                    let finished = tokio::time::timeout(
                        std::time::Duration::from_secs(8),
                        acp.wait_finished(),
                    )
                    .await
                    .is_ok();
                    log::info!(
                        "drift recycle: old process {pid} finished={finished}, proceeding to respawn"
                    );
                }
                remove_process_entries(&app, Some(pid), Some(sid))?;
            } else if let Some(acp) = process.acp.as_ref() {
                // 工具注入（35ee638a）：早退路径同样附加会话启用工具的说明块。
                // R1-5：先确定本条消息的工具集（所有出口同此一处）。
                crate::commands::session_tools::apply_turn_tool_set(
                    &state,
                    sid,
                    &message,
                    tool_ids.clone(),
                );
                // v0.10.1 需求5：可装插件目录——既有会话的后续消息，只在有本会话
                // 没推过、没看过的新候选时才附（判定在 equip_catalog）。
                let equip_block = compose_equip_block(&state, sid, &project_path, &message).await;
                // v0.10.2 需求16：开了 Worktree 模式的会话，每回合的消息后面都带一段告知。
                // 回合还在跑（steer）时这句话要进的是还在旧目录里跑的那个引擎——告知按引擎此刻
                // 真实的目录说，换树的目的地只作为「下一回合起」带一句。
                // 注意 `user_text` 仍用原文（下面 send_prompt 的第二参）——扩展命令要的是人打的那句。
                let noticed = append_worktree_notice(
                    state.inner(),
                    &agent_id,
                    &project_path,
                    sid,
                    message.clone(),
                    acp.turn_active(),
                )
                .await;
                let outgoing = compose_tool_message(
                    &state,
                    sid,
                    &project_path,
                    &memory_projects,
                    &agent_id,
                    noticed,
                    lead_block,
                    &equip_block,
                );
                match acp
                    .send_prompt(crate::acp_runtime::PromptPayload::composed(
                        outgoing,
                        message.clone(),
                        pending_entries.clone(),
                    ))
                    .await
                {
                    Ok(()) => {
                        handoff.sent();
                        return Ok(ChatSession {
                            agent_id,
                            session_id: sid.clone(),
                            process_id: process.process_id,
                        });
                    }
                    Err(_) => {
                        log::info!("ACP connection closed for session {}, respawning", sid);
                        remove_process_entries(&app, Some(process.process_id), Some(sid))?;
                    }
                }
            }
        }
    }

    let pending_session_id = session_id
        .clone()
        .unwrap_or_else(|| format!("pending-{}", uuid::Uuid::new_v4()));

    // v0.10.1 需求2：进程在哪个目录里跑。已有的会话看它自己的记录（在工作树里就接着在 worktree 里跑；
    // 记录指向的工作树已经不在了，这里顺手让它回到主目录）；新对话用领来的那个（领来之后目录没了
    // 就当没领，在项目目录里跑）。
    let worktree_path = match new_session_worktree {
        Some(path) => std::path::Path::new(path)
            .is_dir()
            .then(|| path.to_string()),
        None => {
            session_worktree_dir(
                &app,
                state.inner(),
                &agent_id,
                &project_path,
                &pending_session_id,
                true,
            )
            .await
        }
    };

    // 工具注入：会话启用集合非空 → 说明块后缀附加到 prompt。
    // R1-5：先确定本条消息的工具集——「本条带哪些工具」由消息文本决定，
    // 在这个所有出口的必经点解析，自动发送/停止后重发等出口不再各发各的
    // 原文。
    crate::commands::session_tools::apply_turn_tool_set(
        &state,
        &pending_session_id,
        &message,
        tool_ids,
    );
    // 用户原文随请求一起带走：组装后的文本是给模型看的，扩展命令要的是原文
    //（见 PromptPayload::user_text）。
    let user_text = message.clone();
    // v0.10.1 需求5：可装插件目录——新会话的第一条消息（临时会话号）附「项目
    // 标签 + 候选目录」并要求评估一次，项目有具体标签而本地候选不足时先做一次
    // 带时限的预检索（最多等一个时限，超时只带本地候选，不无限拖住发送）。
    let equip_block =
        compose_equip_block(&state, &pending_session_id, &project_path, &message).await;
    // v0.10.2 需求16：开了 Worktree 模式的会话，每回合的消息后面都带一段告知（原文已在
    // `user_text` 里，不受影响）。这条路是新拉引擎（或发送失败后重拉），按此刻的答案说——
    // 没有还在跑的那一轮。
    let message = append_worktree_notice(
        state.inner(),
        &agent_id,
        &project_path,
        &pending_session_id,
        message,
        false,
    )
    .await;
    let message = compose_tool_message(
        &state,
        &pending_session_id,
        &project_path,
        &memory_projects,
        &agent_id,
        message,
        lead_block,
        &equip_block,
    );

    // v0.9.7 需求5 E5：新会话真实 id 解析回调里确保会话子目录（project_path
    // 稍后 move 进 AgentTurnRequest，先克隆）。
    let project_path_for_resolve = project_path.clone();

    let prepared = {
        let s = state
            .lock()
            .map_err(|_| "App state lock poisoned".to_string())?;
        agent_runtime::prepare_gui_turn(
            &s.registry,
            AgentTurnRequest {
                agent_id: agent_id.clone(),
                project_path,
                session_id: Some(pending_session_id.clone()),
                message,
                timeout_secs: 0,
                model_override,
                pending_entry,
                user_text: Some(user_text),
                worktree_path,
                task_session,
            },
        )?
    };

    let cleanup_pid = Arc::new(Mutex::new(None::<u32>));
    let cleanup_pid_for_finish = cleanup_pid.clone();
    let app_for_finish = app.clone();
    let sid_for_finish = pending_session_id.clone();

    let app_for_resolve = app.clone();
    let sid_for_resolve = pending_session_id.clone();
    let agent_id_for_handoff = agent_id.clone();

    let spawn_signature = agent_runtime::acp_turn_signature(&prepared).unwrap_or_default();
    let handle = match agent_runtime::start_gui_turn(
        app.clone(),
        prepared,
        move || {
            let pid = cleanup_pid_for_finish
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .to_owned();
            let _ = remove_process_entries(&app_for_finish, pid, Some(&sid_for_finish));
        },
        move |real_id: &str| {
            if real_id == sid_for_resolve {
                return;
            }
            let state = app_for_resolve.state::<Mutex<ChatState>>();
            if let Ok(mut s) = state.lock() {
                if let Some(process) = s.processes.get(&sid_for_resolve).cloned() {
                    s.processes.insert(real_id.to_string(), process);
                }
            };
            // M0：会话工具集随 id 解析搬家（pending-<ts> → 真实 id），第二条
            // 消息起 compose 按真实键命中注入。
            agent::tool_plugin::migrate_session_tools(&sid_for_resolve, real_id);
            // v0.10.2 需求16：Worktree 模式的标记和换树目的地随 id 解析跟着换名——第一句话
            // 发出去的时候模式还记在临时号下，之后每一回合的告知、引擎标记都按真实号读它。
            crate::session_worktrees::rename_session(&sid_for_resolve, real_id);
            // v0.10.0 需求1：会话钉住条目与记忆注入状态在同一挂载点随 id 解析
            // 搬家（首轮的注入状态以临时号记在暂存区，这里迁到真实号下落盘）。
            crate::session_pinned::rename_session(&sid_for_resolve, real_id);
            crate::memory_inject::migrate_session_state(&sid_for_resolve, real_id);
            // v0.10.3 需求12：按会话存的注入追踪同点迁移（首轮那笔以临时号记在
            // 暂存区，这里迁到真实号下落盘——临时号回改真实号）。
            crate::memory_settings::rename_session_trace(&sid_for_resolve, real_id);
            // v0.9.6 需求6 F3：pending 消息记录同点迁移（首条消息以临时 id
            // 记录，ack/加载按真实 id 对账）。
            crate::pending_messages::rename_session(&sid_for_resolve, real_id);
            // v0.10.1 需求6：聚合会话新一段的临时键换成真实会话号（这一段从此按真实号找得到）。
            crate::session_handoff::resolve_segment_key(
                &agent_id_for_handoff,
                &sid_for_resolve,
                real_id,
            );
            // v0.10.1 需求5：目录里已经给智能体看过的候选随 id 解析搬家（首条消息
            // 以临时号记的，第二条消息起按真实号判「有没有新候选」）。
            let _ = agent::equipment_db::shown_rename_session(&sid_for_resolve, real_id);
            // v0.9.7 需求5 E5：默认空间会话子目录随真实 id 就位（幂等；
            // 上传/agent 产物的按会话分目录依赖它存在）。
            let _ = crate::project::ensure_session_workspace(
                std::path::Path::new(&project_path_for_resolve),
                real_id,
            );
        },
    )
    .await
    {
        Ok(handle) => handle,
        Err(e) => return Err(e),
    };

    {
        let mut pid = cleanup_pid.lock().unwrap_or_else(|e| e.into_inner());
        *pid = Some(handle.process_id);
    }

    let chat_state = app.state::<Mutex<ChatState>>();
    if let Ok(mut s) = chat_state.lock() {
        let process = ChatProcess {
            agent_id: handle.agent_id.clone(),
            process_id: handle.process_id,
            stdin: handle.stdin.clone(),
            acp: handle.acp.clone(),
            spawn_signature,
            project_encoded: spawn_project_encoded,
        };
        s.processes
            .insert(handle.session_id.clone(), process.clone());
        if let Some(real_id) = handle
            .acp
            .as_ref()
            .and_then(|acp| acp.resolved_session_id())
        {
            if real_id != handle.session_id {
                s.processes.insert(real_id, process);
            }
        }
    }
    // v0.10.1 需求6：聚合会话新一段的真实会话号这一刻已经拿到的（不经解析回调的通道），临时键同样换成
    // 真实号；提示词已经交给运行时，这一条到此为止。
    if let Some(real_id) = handle
        .acp
        .as_ref()
        .and_then(|acp| acp.resolved_session_id())
    {
        crate::session_handoff::resolve_segment_key(&agent_id, &pending_session_id, &real_id);
    }
    handoff.sent();

    Ok(ChatSession {
        agent_id: handle.agent_id,
        session_id: handle.session_id,
        process_id: handle.process_id,
    })
}

/// 按当前配置重建该会话的启动签名（纯构建，无副作用；与进程记录的
/// spawn_signature 比对判定配置漂移）。`worktree_path`：这个会话在 git 工作树里跑时传它的路径
/// （v0.10.1 需求2）——启动命令里带着它，签名才和当初拉起进程时算的是同一个。
fn current_spawn_signature(
    state: &tauri::State<'_, Mutex<crate::AppState>>,
    agent_id: &str,
    project_path: &str,
    session_id: &str,
    worktree_path: Option<&str>,
) -> Option<String> {
    let s = state.lock().ok()?;
    let prepared = agent_runtime::prepare_gui_turn(
        &s.registry,
        AgentTurnRequest {
            agent_id: agent_id.to_string(),
            project_path: project_path.to_string(),
            session_id: Some(session_id.to_string()),
            message: String::new(),
            timeout_secs: 0,
            // v0.9.7 需求14：签名基准含会话锁定模型——会话切模型后，空闲
            // 发送的漂移检测才能触发按新模型重拉进程。
            model_override: crate::session_models::get_session_model(session_id),
            pending_entry: None,
            user_text: None,
            worktree_path: worktree_path.map(str::to_string),
            // 只算签名：是不是任务会话由 prepare_gui_turn 按判定源算（那里统一判定）。
            task_session: false,
        },
    )
    .ok()?;
    agent_runtime::acp_turn_signature(&prepared)
}

/// v0.10.2 需求16 第二步：开了 Worktree 模式的会话**每一回合**的告知（02 第 1.2 节 / E29——不只
/// 第一回合说一次）。组成一段「模式已开、此刻在哪、怎么换」，包上标记对**追加在用户消息后面**——
/// 和别的注入块同一条后缀链（架构文档「注入与标记的硬边界」：内部提示词块一律消息在前、块在后，
/// 不做前缀）；回放随标记剥掉（`internal_prompts` 的剥离链）。内置智能体（有工作树会话角色的）
/// 那段指工具——但随包扩展「工作树工具」被关掉时工具没注册上，指了也用不了，按第三方的命令行
/// 约定说；第三方本来就走命令行的约定（02 第 4 节）。git 读不出分支（项目已经不是仓库了之类）→
/// 只说模式开着那一句，不编。
///
/// 此刻在哪由 `engine_in_turn`（这句话要进的是不是还在跑的那一轮）决定：回合进行中插进来的
/// 话进的是还在旧目录里跑的那个引擎——照它此刻真实的目录（会话记录）说，换树的目的地只作为
/// 「下一回合起在工作树 X」带一句（`{{#switching}}`）；没在跑（新拉的引擎按目的地落目录）才
/// 先答「进入」记下的目的地，再答会话记录。
pub(crate) async fn worktree_notice_block(
    state: &Mutex<AppState>,
    agent_id: &str,
    project_path: &str,
    session_id: &str,
    engine_in_turn: bool,
) -> String {
    use crate::agent::internal_prompts as ip;
    if !crate::session_worktrees::mode_on(session_id) {
        return String::new();
    }
    let wrap = |text: &str| {
        format!(
            "{}\n{}\n{}",
            ip::WORKTREE_NOTICE_OPEN,
            text,
            ip::WORKTREE_NOTICE_CLOSE
        )
    };
    let registry = state.lock().ok().map(|s| s.registry.clone());
    let role = registry
        .as_ref()
        .and_then(|r| crate::git_worktree::role_of(r, agent_id));
    let has_tool = role.is_some()
        && crate::extension_deploy::is_bundled_extension_enabled("hub-ext.worktree-tool");
    let destination = crate::session_worktrees::tree_with_base(session_id);
    let record_tree = || match crate::git_worktree::session_worktree(role, project_path, session_id)
    {
        crate::git_worktree::SessionWorktree::Live(path) => Some((path, None)),
        _ => None,
    };
    let in_tree = if engine_in_turn {
        record_tree()
    } else {
        destination.clone().or_else(record_tree)
    };
    // 回合进行中、目的地和引擎此刻的目录不是一处：多说一句「下一回合起在工作树 X」，免得智能体
    // 这一句就照着目的地改目录。
    let switching = if engine_in_turn {
        match (&destination, &in_tree) {
            (Some((dest, _)), Some((here, _))) => {
                (!crate::git_worktree::same_path(dest, here)).then(|| dest.clone())
            }
            (Some((dest, _)), None) => Some(dest.clone()),
            _ => None,
        }
    } else {
        None
    };
    let project = std::path::Path::new(project_path);
    let Some(merge_back) = crate::git_worktree::current_branch(project)
        .await
        .ok()
        .flatten()
    else {
        return wrap("Worktree 模式已开。");
    };
    let text = match in_tree {
        Some((tree, base)) => {
            let Some(branch) = crate::git_worktree::current_branch(std::path::Path::new(&tree))
                .await
                .ok()
                .flatten()
            else {
                return wrap("Worktree 模式已开。");
            };
            crate::command_center::prompt_render::render(
                &ip::PROMPT_WORKTREE_TURN_NOTICE,
                &[
                    ("in_tree", true),
                    ("in_main", false),
                    ("tool", has_tool),
                    ("cli", !has_tool),
                    ("has_base", base.is_some()),
                    ("switching", switching.is_some()),
                ],
                &[
                    ("dir", tree.as_str()),
                    ("branch", branch.as_str()),
                    ("base", base.as_deref().unwrap_or("")),
                    ("merge_back", merge_back.as_str()),
                    ("root", ""),
                    ("short", ""),
                    ("next", switching.as_deref().unwrap_or("")),
                ],
            )
        }
        None => crate::command_center::prompt_render::render(
            &ip::PROMPT_WORKTREE_TURN_NOTICE,
            &[
                ("in_main", true),
                ("in_tree", false),
                ("tool", has_tool),
                ("cli", !has_tool),
                ("switching", switching.is_some()),
            ],
            &[
                ("dir", project_path),
                ("branch", merge_back.as_str()),
                ("base", ""),
                ("merge_back", merge_back.as_str()),
                (
                    "root",
                    &crate::git_worktree::managed_root(project).to_string_lossy(),
                ),
                (
                    "short",
                    crate::git_worktree::session_short_id(session_id).as_str(),
                ),
                ("next", switching.as_deref().unwrap_or("")),
            ],
        ),
    };
    wrap(text.trim())
}

/// 发送链里给消息后面追加每回合的告知（两条 compose 路径共用）：没开模式 / 告知组不出来 → 原样。
/// `engine_in_turn`：这句话要进的是不是还在跑的那一轮（steer），语义见 `worktree_notice_block`。
/// 单测（chat_tests 的每回合告知用例）也直接驱动它。
pub(crate) async fn append_worktree_notice(
    state: &Mutex<AppState>,
    agent_id: &str,
    project_path: &str,
    session_id: &str,
    message: String,
    engine_in_turn: bool,
) -> String {
    let block =
        worktree_notice_block(state, agent_id, project_path, session_id, engine_in_turn).await;
    if block.is_empty() {
        message
    } else {
        format!("{message}\n\n{block}")
    }
}

/// 这个会话发消息时进程在哪个目录里跑——先问 hub 侧记的换树目的地（`session_worktrees`，「进入」
/// 记下的那棵，v0.10.2 需求16 / E28），再问它自己的会话记录（`git_worktree::session_worktree`）。
/// 有树 → 树的路径；别的 → `None`（项目目录）。项目归属、上下文环境变量不跟着变，那还是项目目录。
///
/// 记录说它在、目录已经不在了（有人在终端里把工作树删了）：`heal` 为真、且这个会话的引擎此刻
/// 不在跑的时候，顺手让它回到主目录（改它的记录，放阻塞线程池）；引擎还在的时候不动记录——
/// 等它被回收、重拉的时候再改（算签名的那一次只问不改，所以有 `heal` 这一位）。目的地和记录
/// 不一致时的 heal 语义见函数内（把会话头改到目的地）。
/// git 浮层的命令（`commands::git_worktree`）问「这个会话在不在工作树里」也走这里。
pub(crate) async fn session_worktree_dir(
    app: &AppHandle,
    state: &Mutex<AppState>,
    agent_id: &str,
    project_path: &str,
    session_id: &str,
    heal: bool,
) -> Option<String> {
    let registry = state.lock().ok()?.registry.clone();
    let role = crate::git_worktree::role_of(&registry, agent_id);
    // v0.10.2 需求16（E28，「进入」的后半程）：换树的目的地（hub 侧记下的那棵）比会话记录先答。
    // 发送链带着 heal 来的这一问，引擎已经收场（上一回合结束后的漂移回收停掉了它）——趁没人写
    // 会话头，把记录里的工作目录改成目的地，记录从此自己指着它；只读的那一问（算签名、浮层）
    // 不改。目录已经不在了 / 不是这个项目里的 → 目的地作废，照记录往下走。
    if role.is_some() {
        if let Some(dest) = crate::session_worktrees::tree_override(session_id) {
            if crate::git_worktree::is_managed_under(
                std::path::Path::new(project_path),
                std::path::Path::new(&dest),
            ) {
                let caught_up = matches!(
                    crate::git_worktree::session_worktree(role, project_path, session_id),
                    crate::git_worktree::SessionWorktree::Live(path)
                        if crate::git_worktree::same_path(&path, &dest)
                );
                if !caught_up && heal && !session_engine_alive(app, session_id, agent_id) {
                    let sid = session_id.to_string();
                    let dest_for_ret = dest.clone();
                    let agent_for_ret = agent_id.to_string();
                    let project_for_ret = project_path.to_string();
                    let registry_for_ret = registry.clone();
                    let retargeted = tauri::async_runtime::spawn_blocking(move || {
                        crate::git_worktree::role_of(&registry_for_ret, &agent_for_ret)
                            .ok_or_else(|| "这家智能体不支持工作树".to_string())?
                            .enter_worktree_session(&sid, &dest_for_ret, &project_for_ret)
                    })
                    .await;
                    match retargeted {
                        Ok(Ok(())) => log::info!(
                            "[worktree] 会话 {session_id} 换进了工作树 {dest}（会话头已改）"
                        ),
                        Ok(Err(e)) => log::warn!(
                            "[worktree] 会话 {session_id} 换进工作树 {dest} 没改成（会话头没改）：{e}——进程的工作目录仍按目的地"
                        ),
                        Err(e) => log::warn!("[worktree] 改会话头的工作目录任务异常结束：{e}"),
                    }
                }
                return Some(dest);
            }
        }
    }
    match crate::git_worktree::session_worktree(role, project_path, session_id) {
        crate::git_worktree::SessionWorktree::Live(path) => Some(path),
        crate::git_worktree::SessionWorktree::Lost(session) => {
            if heal && role.is_some() && !session_engine_alive(app, session_id, agent_id) {
                let agent_id = agent_id.to_string();
                let project_for_release = project_path.to_string();
                let lost = session.worktree_path.clone();
                let released = tauri::async_runtime::spawn_blocking(move || {
                    crate::git_worktree::role_of(&registry, &agent_id)
                        .ok_or_else(|| "这家智能体不支持工作树".to_string())?
                        .release_worktree_session(&session, &project_for_release)
                })
                .await;
                match released {
                    Ok(Ok(())) => log::info!(
                        "[worktree] 会话 {session_id} 的工作树已经不在了（{lost}），它回到主目录：{project_path}"
                    ),
                    Ok(Err(e)) => log::warn!("[worktree] 会话 {session_id} 的工作树已经不在了，回到主目录没改成：{e}"),
                    Err(e) => log::warn!("[worktree] 让会话 {session_id} 回到主目录的任务异常结束：{e}"),
                }
            }
            None
        }
        crate::git_worktree::SessionWorktree::Main => None,
    }
}

/// 这个会话此刻有没有活着的引擎连接（进程表里有它、且属于这家智能体）。
pub(crate) fn session_engine_alive(app: &AppHandle, session_id: &str, agent_id: &str) -> bool {
    existing_chat_process(app, session_id, agent_id).is_some()
}

fn remove_process_entries(
    app: &AppHandle,
    process_id: Option<u32>,
    session_id: Option<&str>,
) -> Result<(), String> {
    let chat_state = app.state::<Mutex<ChatState>>();
    let mut state = chat_state
        .lock()
        .map_err(|_| "Chat state lock poisoned".to_string())?;
    remove_process_entries_from(&mut state, process_id, session_id);
    Ok(())
}

/// v0.9.6 需求6 F1：从进程表删除条目（纯函数，供单测）。
/// sid 删除带 pid 守卫——仅当该键当前条目确属本次 pid 才删：
/// 漂移回收 spawn 新进程后旧进程 on_finish 晚到（同键已是新条目），
/// 无条件按键删会误删新进程条目 → abort_chat 查无条目（卡死后停止无效）
/// 与 turn_active 失真。`process_id=None` 时维持旧语义（仅按 sid 删）。
pub(crate) fn remove_process_entries_from(
    state: &mut ChatState,
    process_id: Option<u32>,
    session_id: Option<&str>,
) {
    if let Some(pid) = process_id {
        state.processes.retain(|_, item| item.process_id != pid);
    }
    if let Some(sid) = session_id {
        if let Some(pid) = process_id {
            let owns_key = state
                .processes
                .get(sid)
                .is_some_and(|p| p.process_id == pid);
            if !owns_key {
                return;
            }
        }
        state.processes.remove(sid);
    }
}

/// v0.9.8 需求19-D：abort_chat 结果标记。`process_found=false`（进程表无
/// 此会话——pi 已死亡/连接循环已退出）时前端不等 turn_complete(Aborted)
/// 回执（永远等不到），本地直接收口（onAbort 提交后 drop 流）——修复
/// 「僵尸处理中 + 停止无效，仅重启恢复」。
#[derive(serde::Serialize)]
pub struct AbortChatOutcome {
    pub process_found: bool,
}

#[tauri::command]
pub async fn abort_chat(app: AppHandle, session_id: String) -> Result<AbortChatOutcome, String> {
    // 这条会话要是某个任务步骤的会话，先告诉指挥台「这是人停的」（v0.10.2 需求15 批次02）：
    // 不打这个标记，这一轮以中止收场时引擎分不清是谁停的，会把人停的记成「被外人中止」。
    // 只改内存、立刻返回；不是步骤会话（普通会话、主智能体会话）就是无事发生。
    if let Some(cc) = crate::commands::command_center::service_of(&app) {
        cc.note_user_abort(&session_id);
    }
    let chat_state = app.state::<Mutex<ChatState>>();
    let process = {
        let s = chat_state
            .lock()
            .map_err(|_| "Chat state lock poisoned".to_string())?;
        let Some(process) = s.processes.get(&session_id).cloned() else {
            // 需求19-D：进程已死/未注册——如实告知前端（此前静默 Ok(())，
            // 前端误以为回执将至而永等）。
            log::warn!(
                "abort_chat: no live process for session {} (engine dead?) — frontend will settle locally",
                session_id
            );
            return Ok(AbortChatOutcome {
                process_found: false,
            });
        };
        process
    };

    // ACP cancel path: send cancel only, keep connection alive.
    if let Some(acp) = &process.acp {
        acp.send_cancel().await;
        log::info!("cancelled ACP prompt in session {}", session_id);
        return Ok(AbortChatOutcome {
            process_found: true,
        });
    }

    {
        let mut s = chat_state
            .lock()
            .map_err(|_| "Chat state lock poisoned".to_string())?;
        s.processes
            .retain(|_, item| item.process_id != process.process_id);
    }

    let app_state = app.state::<Mutex<AppState>>();

    let (abort_sequence, abort_grace): (Option<Vec<u8>>, std::time::Duration) = {
        let s = app_state
            .lock()
            .map_err(|_| "App state lock poisoned".to_string())?;
        if let Some(agent) = s.registry.get(&process.agent_id) {
            (
                agent
                    .abort_chat_sequence()
                    .map(|sequence| sequence.to_vec()),
                agent.abort_chat_grace_period(),
            )
        } else {
            (None, std::time::Duration::from_millis(0))
        }
    };

    let mut control_sent = false;
    if let (Some(sequence), Some(stdin)) = (abort_sequence, process.stdin.as_ref()) {
        let mut stdin_handle = stdin
            .lock()
            .map_err(|_| "Chat process stdin lock poisoned".to_string())?
            .take();
        if let Some(mut stdin_handle) = stdin_handle.take() {
            match stdin_handle.write_all(&sequence).await {
                Ok(()) => match stdin_handle.flush().await {
                    Ok(()) => {
                        control_sent = true;
                        log::info!(
                            "sent {} abort control bytes to {} chat process {}",
                            sequence.len(),
                            process.agent_id,
                            process.process_id
                        );
                        tokio::time::sleep(abort_grace).await;
                    }
                    Err(err) => {
                        log::warn!(
                            "failed to flush abort control bytes to {} chat process {}: {}",
                            process.agent_id,
                            process.process_id,
                            err
                        );
                    }
                },
                Err(err) => {
                    log::warn!(
                        "failed to write abort control bytes to {} chat process {}: {}",
                        process.agent_id,
                        process.process_id,
                        err
                    );
                }
            }
        }
    }

    if control_sent && !crate::process_control::is_process_running(process.process_id) {
        log::info!(
            "aborted {} chat session {} via control sequence",
            process.agent_id,
            session_id
        );
        return Ok(AbortChatOutcome {
            process_found: true,
        });
    }

    let abort_result = terminate_chat_process(&app_state, &process.agent_id, process.process_id);

    match abort_result {
        Ok(()) => {
            log::info!("aborted {} chat session {}", process.agent_id, session_id);
            Ok(AbortChatOutcome {
                process_found: true,
            })
        }
        Err(err) => {
            log::warn!(
                "failed to abort {} chat session {}: {}",
                process.agent_id,
                session_id,
                err
            );
            Err(err)
        }
    }
}

#[tauri::command]
pub async fn steer_chat(app: AppHandle, session_id: String, message: String) -> Result<(), String> {
    // v0.10.2 需求15 批次02（02 的 17.4 / E48）：目标是主会话、而引擎问着的那一轮还活着 → 不转发
    // 给运行时——一转出去那一轮的收场就被搅了（运行时收不到收场，引擎等的结果一直扣着直到超时）。
    // 排进那个任务的待发队列，那一轮收场时按「用户在主会话里说话」的正常路径送出去；回执带
    // `[lead_engine_turn]` 前缀，前端据此提示「已排队」。别的情况照旧转发。
    if let Some(err) =
        crate::commands::command_center::queue_lead_steer(&app, &session_id, &message)
    {
        return Err(err);
    }
    let chat_state = app.state::<Mutex<ChatState>>();
    let acp = {
        let state = chat_state
            .lock()
            .map_err(|_| "Chat state lock poisoned".to_string())?;
        state
            .processes
            .get(&session_id)
            .and_then(|process| process.acp.clone())
            .ok_or_else(|| no_active_session_error())?
    };
    acp.steer(message).await
}

/// v0.10.0 需求6-A：设置思考等级——只影响当前会话。
/// 用户原话：「jishu agent 思考等级只影响会话内，新会话默认取模型配置（缺陷）」。
/// - 会话正在跑：直接下发给它的进程（Pi 把它记进这个会话的记录，下次续聊自己恢复）；
/// - 会话没在跑：记成「这个会话下次起来时带上」的一次性意图（thinking_scope）；
///   `session_id` 为空 = 还没发首条消息的新对话页 → 记到这个智能体的下一个新会话上。
/// `level` 为空：撤掉还没生效的选择。
/// v0.10.3 需求23：`persist_last`（缺省 true）——选档时同时记一份这家智能体「最近一次
/// 选择」（state.json），新会话的显示与起会话从它继承（与 v0.10.2 需求8 给模型定的
/// 「输入框里选的即默认」同语义）；发起页传 false（那一屏的模型也只属于这一次发起）。
/// 记失败只 warn，不阻断本会话的切换。撤除（`level` 为空）不动这份记录。
#[tauri::command]
pub async fn set_agent_thinking_level(
    app: AppHandle,
    session_id: Option<String>,
    agent_id: String,
    level: Option<String>,
    persist_last: Option<bool>,
) -> Result<(), String> {
    let Some(level) = level else {
        match crate::thinking_scope::real_session_id(session_id.as_deref()) {
            Some(sid) => crate::thinking_scope::clear_for_session(sid),
            None => crate::thinking_scope::clear_for_next_new_session(&agent_id),
        }
        return Ok(());
    };
    // 防御层：UI 已按 capability 隐藏入口，此处再校验声明，避免绕过。
    let app_state = app.state::<Mutex<crate::AppState>>();
    let supported = {
        let s = app_state
            .lock()
            .map_err(|_| "App state lock poisoned".to_string())?;
        s.registry
            .require_agent(&agent_id)?
            .thinking_levels()
            .contains(&level)
    };
    if !supported {
        return Err(format!(
            "Thinking level '{level}' is not supported by this agent"
        ));
    }
    // v0.10.3 需求23：落一份「最近一次选择」给新会话继承。记失败不阻断（和模型侧
    // 「写默认失败不阻断会话」同口径）。
    if persist_last.unwrap_or(true) {
        if let Err(err) = crate::hub::save_agent_last_thinking_level(&agent_id, &level) {
            log::warn!("failed to persist last thinking level for {agent_id}: {err}");
        }
    }

    // 会话正在跑 → 即时下发；没在跑 → 记成一次性意图，起会话时带上
    let session_id =
        crate::thinking_scope::real_session_id(session_id.as_deref()).map(str::to_string);
    let acp = {
        let chat_state = app.state::<Mutex<ChatState>>();
        let state = chat_state
            .lock()
            .map_err(|_| "Chat state lock poisoned".to_string())?;
        session_id
            .as_deref()
            .and_then(|sid| state.processes.get(sid))
            .and_then(|process| process.acp.clone())
    };
    match (acp, session_id.as_deref()) {
        (Some(acp), _) => acp.set_thinking_level(level).await?,
        (None, Some(sid)) => crate::thinking_scope::set_for_session(sid, &level),
        (None, None) => crate::thinking_scope::set_for_next_new_session(&agent_id, &level),
    }
    Ok(())
}

/// Look up an agent's live AcpControls (v0.7.4 需求1 A3 helper): every
/// session process owned by the agent.
pub(crate) fn live_acp_controls_for_agent(
    app: &AppHandle,
    agent_id: &str,
) -> Vec<crate::acp_runtime::AcpControl> {
    let chat_state = app.state::<Mutex<ChatState>>();
    let state = match chat_state.lock() {
        Ok(s) => s,
        Err(_) => return Vec::new(),
    };
    state
        .processes
        .values()
        .filter(|process| process.agent_id == agent_id)
        .filter_map(|process| process.acp.clone())
        .collect()
}

fn agent_supports_compact(app: &AppHandle, agent_id: &str) -> Result<bool, String> {
    let app_state = app.state::<Mutex<crate::AppState>>();
    let s = app_state
        .lock()
        .map_err(|_| "App state lock poisoned".to_string())?;
    Ok(s.registry
        .require_agent(agent_id)?
        .capabilities()
        .contains(crate::agent::AgentCapabilities::CONTEXT_COMPACT))
}

/// Manually compact the session context (v0.7.4 需求1 A3). Capability-gated
/// (CONTEXT_COMPACT); resolves when compaction finishes.
///
/// 返回口径（v0.9.8 需求7 补充轮）：成功 = 引擎的结果对象；被用户取消 =
/// `{"cancelled": true}`（正常返回，不是失败）；失败 = 错误消息。
///
/// v0.9.6 需求2：历史会话（无活跃进程：重启后/闲置回收后）不再报
/// "No active ACP session found"——先静默拉起仅 resume 的进程（与 fork
/// 同款兜底，「先连接会话再压缩」），连接完成后再压缩。
#[tauri::command]
pub async fn compact_agent_session(
    app: AppHandle,
    agent_id: String,
    project_path: String,
    session_id: String,
    instructions: Option<String>,
) -> Result<serde_json::Value, String> {
    // v0.9.7 需求5 E2：project_root 兜底换算（历史会话静默拉起时要用 cwd）。
    let project_path = crate::project::resolve_project_root_or_default(&project_path);
    let (acp, agent_id) = match existing_chat_process(&app, &session_id, &agent_id) {
        Some(process) => (
            process
                .acp
                .clone()
                .ok_or_else(|| no_active_session_error())?,
            process.agent_id.clone(),
        ),
        // 无进程（重启/闲置回收）→ 先连接：静默拉起仅 resume 的进程再压缩。
        None => {
            let (acp, process) =
                spawn_resume_session_process(&app, &agent_id, &project_path, &session_id).await?;
            (acp, process.agent_id.clone())
        }
    };
    if !agent_supports_compact(&app, &agent_id)? {
        return Err("Context compaction is not supported by this agent".to_string());
    }
    // v0.9.8 需求7 补充轮：不再设时限（v0.9.6 需求2 曾设 180 秒）。压缩何时
    // 结束的事实源头是智能体——它的 compact 响应只在成功、被取消或失败时
    // 到达。写死上限会让界面在引擎仍在压缩时报「压缩失败」并放开「压缩中」
    // 状态（实测 80 万 token 级上下文叠加服务端过载，压缩超过 3 分钟）。
    acp.compact(instructions).await
}

/// Fork the live session at its current end (v0.8.0 需求1 A5). The Pi RPC
/// runtime clones the session tree and rebinds its process to the branch;
/// afterwards the process map is re-keyed to the branch id so the next
/// message flows to the forked session. The original session file/entry is
/// untouched and respawns on demand when reopened.
///
/// 历史会话（无活跃进程：本运行期未发过消息、或闲置 >10 分钟被回收）会
/// **静默拉起一个仅 resume 的进程**（`--session-id` 恢复、不发首条消息，
/// 零历史污染）再 clone——用户点「创建分支」直接成功，无需先发消息。
#[tauri::command]
pub async fn fork_agent_session(
    app: AppHandle,
    agent_id: String,
    project_path: String,
    session_id: String,
) -> Result<serde_json::Value, String> {
    // v0.9.7 需求5 E2：project_root 兜底换算（历史会话静默拉起时要用 cwd）。
    let project_path = crate::project::resolve_project_root_or_default(&project_path);
    {
        let app_state = app.state::<Mutex<crate::AppState>>();
        let s = app_state
            .lock()
            .map_err(|_| "App state lock poisoned".to_string())?;
        if !s
            .registry
            .require_agent(&agent_id)?
            .capabilities()
            .contains(crate::agent::AgentCapabilities::SESSION_FORK)
        {
            return Err("Session fork is not supported by this agent".to_string());
        }
    }

    let (acp, process) = match existing_chat_process(&app, &session_id, &agent_id) {
        Some(process) => (
            process
                .acp
                .clone()
                .ok_or_else(|| "This session has no forkable runtime".to_string())?,
            process,
        ),
        None => spawn_resume_session_process(&app, &agent_id, &project_path, &session_id).await?,
    };

    let result = tokio::time::timeout(std::time::Duration::from_secs(45), acp.fork_session())
        .await
        .map_err(|_| {
            "Fork timed out — the agent took too long to clone the session".to_string()
        })??;
    let Some(new_session_id) = result
        .get("new_session_id")
        .and_then(|v| v.as_str())
        .map(str::to_string)
    else {
        return Err("Fork finished but the branch session id is missing".to_string());
    };
    // 进程已重绑到分支会话：按 pid 清掉旧键（含 pending 别名/resume 拉起的键），
    // 以分支 id 重新挂载。原会话不再持有进程，重新打开时按需 spawn（既有机制）。
    {
        let chat_state = app.state::<Mutex<ChatState>>();
        let mut state = chat_state
            .lock()
            .map_err(|_| "Chat state lock poisoned".to_string())?;
        state
            .processes
            .retain(|_, item| item.process_id != process.process_id);
        state.processes.insert(new_session_id.clone(), process);
    }
    log::info!(
        "fork_agent_session: session {session_id} forked; process re-keyed to {new_session_id}"
    );
    Ok(result)
}

fn existing_chat_process(app: &AppHandle, session_id: &str, agent_id: &str) -> Option<ChatProcess> {
    let chat_state = app.state::<Mutex<ChatState>>();
    let state = chat_state.lock().ok()?;
    let process = state.processes.get(session_id)?;
    (process.agent_id == agent_id).then(|| process.clone())
}

// ── v0.10.0 收口批 C1：删会话时叫它的引擎进程退出 ──
//
// 删会话只清文件和关联记录，没人叫它的进程退出——要等空闲满 10 分钟才被回收；
// 指挥台每一步都是一个会话，后台会攒一堆进程占着项目目录。删除前先停引擎：
// 一是进程立即退出，二是引擎可能还在写会话文件，先停再删才不会「删完又冒出来」。

/// 停引擎的时长上限：连接循环退出后等子进程最多 5 秒、超时杀树，再留一点余量。
const SESSION_ENGINE_STOP_WAIT: std::time::Duration = std::time::Duration::from_secs(8);

/// 删会话前停引擎的结果（给日志与测试）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SessionEngineStop {
    /// 进程表里没有这个会话的连接（引擎早已回收 / 从没起过）。
    NoProcess,
    /// 已请求退出并等到收尾（进程已退、文件句柄已放）。
    Stopped,
    /// 已请求退出，但限时内没等到收尾（进程随后被杀树）。
    StillFinishing,
    /// 命令行通道的进程（没有连接循环）：已直接结束进程树。
    Terminated,
    /// 命令行通道的进程结束失败——删除照常进行（进程随回合结束自己退出）。
    TerminateFailed,
}

/// 从进程表摘走这个会话的连接：只摘属于该智能体的那条——进程表按会话号存，
/// 别的智能体恰好同名的会话不碰。摘走（而不是只读）是为了关闭期间没人再拿它发消息；
/// 连接循环退出时的清扫按 pid 找不到条目，自然无事可做。
pub(crate) fn take_session_process_for_shutdown(
    state: &mut ChatState,
    session_id: &str,
    agent_id: &str,
) -> Option<ChatProcess> {
    let owned = state
        .processes
        .get(session_id)
        .is_some_and(|p| p.agent_id == agent_id);
    if !owned {
        return None;
    }
    let process = state.processes.remove(session_id)?;
    // 新会话第一回合里同一个进程还挂着临时号键——一并摘掉。
    state
        .processes
        .retain(|_, item| item.process_id != process.process_id);
    Some(process)
}

/// 向连接循环发 Shutdown 并限时等它收尾（进程退出 + 清理完成）。返回是否等到。
pub(crate) async fn shutdown_session_control(acp: &crate::acp_runtime::AcpControl) -> bool {
    shutdown_session_control_within(acp, SESSION_ENGINE_STOP_WAIT).await
}

async fn shutdown_session_control_within(
    acp: &crate::acp_runtime::AcpControl,
    wait: std::time::Duration,
) -> bool {
    acp.shutdown().await;
    tokio::time::timeout(wait, acp.wait_finished())
        .await
        .is_ok()
}

/// 结束命令行通道的回合进程（按智能体声明的中止方式，没有就杀进程树）。
/// `abort_chat` 与删会话共用。
fn terminate_chat_process(
    app_state: &Mutex<AppState>,
    agent_id: &str,
    process_id: u32,
) -> Result<(), String> {
    let s = app_state
        .lock()
        .map_err(|_| "App state lock poisoned".to_string())?;
    match s.registry.get(agent_id) {
        Some(agent) => agent.abort_chat_process(process_id),
        None => crate::process_control::terminate_process_tree(process_id),
    }
}

/// 删会话前停引擎：进程表里没有它的连接就直接返回；连接型（PiRpc / ACP）发
/// Shutdown 等收尾；命令行通道直接结束进程树。
pub(crate) async fn stop_session_engine(
    app: &AppHandle,
    agent_id: &str,
    session_id: &str,
) -> SessionEngineStop {
    let chat_state = app.state::<Mutex<ChatState>>();
    let process = {
        let mut state = chat_state.lock().unwrap_or_else(|e| e.into_inner());
        take_session_process_for_shutdown(&mut state, session_id, agent_id)
    };
    let Some(process) = process else {
        return SessionEngineStop::NoProcess;
    };
    if let Some(acp) = process.acp.as_ref() {
        let outcome = if shutdown_session_control(acp).await {
            SessionEngineStop::Stopped
        } else {
            SessionEngineStop::StillFinishing
        };
        log::info!(
            "[session-delete] 停引擎 session={session_id} pid={} 连接型 → {outcome:?}",
            process.process_id
        );
        return outcome;
    }
    let outcome = match terminate_chat_process(
        &app.state::<Mutex<AppState>>(),
        agent_id,
        process.process_id,
    ) {
        Ok(()) => SessionEngineStop::Terminated,
        Err(err) => {
            log::warn!(
                "[session-delete] 结束回合进程失败 session={session_id} pid={}：{err}",
                process.process_id
            );
            SessionEngineStop::TerminateFailed
        }
    };
    log::info!(
        "[session-delete] 停引擎 session={session_id} pid={} 命令行通道 → {outcome:?}",
        process.process_id
    );
    outcome
}

/// 历史会话的静默 resume：拉起一个仅恢复会话、不发首条消息的 PiRpc
/// 进程（start_gui_piresume_session，first_message=None），注册进进程表并
/// 等待会话解析完成后返回。v0.9.6 需求2：由 fork 专属泛化为 fork/compact
/// 共用（「先连接会话再压缩」的连接段）；clone/compact 由调用方经
/// AcpControl 发起。
async fn spawn_resume_session_process(
    app: &AppHandle,
    agent_id: &str,
    project_path: &str,
    session_id: &str,
) -> Result<(crate::acp_runtime::AcpControl, ChatProcess), String> {
    // v0.10.1 需求2：这个会话在 git 工作树里跑的话，为它恢复的进程也要在工作树里拉起。
    let app_state = app.state::<Mutex<crate::AppState>>();
    let worktree_path = session_worktree_dir(
        app,
        app_state.inner(),
        agent_id,
        project_path,
        session_id,
        true,
    )
    .await;
    let prepared = {
        let s = app_state
            .lock()
            .map_err(|_| "App state lock poisoned".to_string())?;
        agent_runtime::prepare_gui_turn(
            &s.registry,
            AgentTurnRequest {
                agent_id: agent_id.to_string(),
                project_path: project_path.to_string(),
                session_id: Some(session_id.to_string()),
                message: String::new(),
                timeout_secs: 0,
                model_override: None,
                pending_entry: None,
                user_text: None,
                worktree_path,
                // 静默恢复：是不是任务会话由 prepare_gui_turn 按判定源算（那里统一判定）。
                task_session: false,
            },
        )?
    };

    // 进程退出（含闲置回收）时清理进程表；会话解析别名注册与 send_message
    // 同款（resume 场景 real id 通常等于请求 id，别名分支自然跳过）。
    let cleanup_pid = Arc::new(Mutex::new(None::<u32>));
    let cleanup_pid_for_finish = cleanup_pid.clone();
    let app_for_finish = app.clone();
    let app_for_resolve = app.clone();
    let sid_for_resolve = session_id.to_string();
    let spawn_signature = agent_runtime::acp_turn_signature(&prepared).unwrap_or_default();
    let handle = agent_runtime::start_gui_piresume_session(
        app.clone(),
        prepared,
        move || {
            let pid = cleanup_pid_for_finish
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .to_owned();
            let _ = remove_process_entries(&app_for_finish, pid, None);
        },
        move |real_id: &str| {
            if real_id == sid_for_resolve {
                return;
            }
            let state = app_for_resolve.state::<Mutex<ChatState>>();
            if let Ok(mut s) = state.lock() {
                if let Some(process) = s.processes.get(&sid_for_resolve).cloned() {
                    s.processes.insert(real_id.to_string(), process);
                }
            };
            // M0：会话工具集随 id 解析搬家（pending-<ts> → 真实 id），第二条
            // 消息起 compose 按真实键命中注入。
            agent::tool_plugin::migrate_session_tools(&sid_for_resolve, real_id);
            // v0.10.0 需求1：会话钉住条目与记忆注入状态在同一挂载点随 id 解析
            // 搬家（首轮的注入状态以临时号记在暂存区，这里迁到真实号下落盘）。
            crate::session_pinned::rename_session(&sid_for_resolve, real_id);
            crate::memory_inject::migrate_session_state(&sid_for_resolve, real_id);
            // v0.10.3 需求12：按会话存的注入追踪同点迁移（首轮那笔以临时号记在
            // 暂存区，这里迁到真实号下落盘——临时号回改真实号）。
            crate::memory_settings::rename_session_trace(&sid_for_resolve, real_id);
            // v0.9.6 需求6 F3：pending 消息记录同点迁移（首条消息以临时 id
            // 记录，ack/加载按真实 id 对账）。
            crate::pending_messages::rename_session(&sid_for_resolve, real_id);
        },
    )
    .await?;
    *cleanup_pid.lock().unwrap_or_else(|e| e.into_inner()) = Some(handle.process_id);

    let acp = handle
        .acp
        .clone()
        .ok_or_else(|| "resume-fork spawn returned no runtime control".to_string())?;
    let process = ChatProcess {
        agent_id: agent_id.to_string(),
        process_id: handle.process_id,
        stdin: None,
        acp: Some(acp.clone()),
        spawn_signature,
        project_encoded: crate::project::encode_project_path(project_path),
    };
    {
        let chat_state = app.state::<Mutex<ChatState>>();
        let mut state = chat_state
            .lock()
            .map_err(|_| "Chat state lock poisoned".to_string())?;
        state
            .processes
            .insert(session_id.to_string(), process.clone());
    }

    // 等待会话解析（resume attach 完成）再放行 clone——同时对齐 get_state
    // 的 30s 超时，进程启动即崩时不至于挂在 clone 上。
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    while acp.resolved_session_id().is_none() {
        if std::time::Instant::now() > deadline {
            return Err("Resuming the session for fork timed out".to_string());
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    Ok((acp, process))
}

/// v0.8.0 需求7：查询某会话是否有进行中的回合。GUI 的 agent-event 监听随
/// chat 页卸载而移除，卸载期间结束的回合其 turn_complete 永远无法送达前端
/// （streamStore 停在 isStreaming）。前端重挂载时以本命令对账：返回 false
/// 的流式会话丢弃本地流式状态并重读 JSONL。ACP/Pi/Codex 会话由连接循环维护
/// 的 turn_active 标志回答；CLI 会话（acp=None，进程即回合，回合结束进程即
/// 被 on_finish 移除）以「进程条目存在」等价判定。查无进程（含 fork 重键后
/// 的旧 id）视为不在进行中。
///
/// 问的是「有没有界面跟得上的回合」，不只是「进程在不在跑」：引擎私下问主智能体的复核 / 处置
/// 那一轮，事件门整批扣下不发界面，前端接上也等不到结束（收口批评审 R-B P1-1：「会话」页签在这时
/// 打开会接上一条永远不结束的流，输入框成了停止键，点停止中止的还是引擎那一轮）。出方案的那一轮
/// 发思考与工具，接得上（v0.10.0 装包后第七轮反馈第 2 条）。判据与事件门同源
/// （`commands::command_center::ui_followable_turn` → `engine_turn_view`）。
#[tauri::command]
pub fn chat_turn_active(app: AppHandle, session_id: String) -> bool {
    let chat_state = app.state::<Mutex<ChatState>>();
    let running = {
        let Ok(state) = chat_state.lock() else {
            return false;
        };
        match state.processes.get(&session_id) {
            Some(process) => match &process.acp {
                Some(acp) => acp.turn_active(),
                None => true,
            },
            None => false,
        }
    };
    crate::commands::command_center::ui_followable_turn(&app, &session_id, running)
}

/// v0.9.6 需求4：全局活跃回合会话清单（标题栏项目标签的数据源）。
/// 遍历进程表返回 turn_active 的条目（含项目归属编码）；turn_active 判据
/// 是进程表的回合标志（ACP/Pi/Codex 连接循环标志；CLI 无 acp 的
/// 条目以「进程存在」等价——回合结束即被 on_finish 移除）。[`chat_turn_active`]
/// 在这之上还多一层「引擎私下问主智能体的轮次不答在跑」，这里不多这一层。
/// 无项目归属的条目（project_encoded 空）跳过——不参与标签聚合。
/// v0.10.0 需求2 装包后反馈：主智能体（分派者）的会话不是人的聊天会话，打了标的条目不给——
/// 标题栏的状态灯、固定标签的「最近会话」都不看它。退出确认的清单（[`running_turn_sessions`]）
/// 照旧列全，不减。
///
/// 必须是异步命令（v0.10.0 终审 Z-P1-3）：界面每 3 秒调它一次，同步命令在界面线程上跑，查档案库
/// 那一步（认哪些会话打了标）在档案库文件被别的程序占住时要等上几秒，整扇窗口跟着卡。查档案库
/// 交给后台线程（[`crate::commands::command_center::lead_session_ids_off_thread`]）。
#[tauri::command]
pub async fn chat_active_sessions(app: AppHandle) -> Vec<ActiveChatSession> {
    let rows = running_turn_sessions(&app);
    let lead = match app.try_state::<crate::commands::command_center::CommandCenterState>() {
        Some(cc) => crate::commands::command_center::lead_session_ids_off_thread(&cc).await,
        None => Default::default(),
    };
    without_lead_active_sessions(rows, &lead)
        .into_iter()
        .filter(|session| !session.project_encoded.is_empty())
        .collect()
}

/// [`chat_active_sessions`] 里去掉打了标的会话（没有标记时原样返回）。
pub(crate) fn without_lead_active_sessions(
    rows: Vec<ActiveChatSession>,
    lead: &std::collections::HashSet<String>,
) -> Vec<ActiveChatSession> {
    if lead.is_empty() {
        return rows;
    }
    rows.into_iter()
        .filter(|row| !lead.contains(&row.session_id))
        .collect()
}

/// v0.10.0 需求7：有回合在跑的会话（不看项目归属——退出保护的清单要列全）。
/// 判据是进程表的回合标志；[`chat_turn_active`] 对界面作答时在这之上再减掉引擎私下问主智能体的
/// 轮次，退出清单不减（那一轮确实在跑）。id 取真实会话号（未解析出来时是临时号）。
pub(crate) fn running_turn_sessions(app: &AppHandle) -> Vec<ActiveChatSession> {
    let chat_state = app.state::<Mutex<ChatState>>();
    let Ok(state) = chat_state.lock() else {
        return Vec::new();
    };
    state
        .processes
        .iter()
        .filter(|(_, process)| match &process.acp {
            Some(acp) => acp.turn_active(),
            None => true,
        })
        .map(|(session_id, process)| ActiveChatSession {
            // v0.9.6 需求4 补充②：优先真实会话 id（resolve 后）——复用连接的第二
            // 回合不发 session_resolved，进程表只有 pending-* 键，而前端
            // turn-complete 信号带真实 id：两侧不一致会让状态灯反查失败
            //（R3 实测教训）。pending/真实双键条目归并为同一真实 id，前端
            // 按项目聚合天然去重。
            session_id: process
                .acp
                .as_ref()
                .and_then(|acp| acp.resolved_session_id())
                .unwrap_or_else(|| session_id.clone()),
            agent_id: process.agent_id.clone(),
            project_encoded: process.project_encoded.clone(),
        })
        .collect()
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct ActiveChatSession {
    pub session_id: String,
    pub agent_id: String,
    pub project_encoded: String,
}

/// v0.8.0 需求10：读取会话累计用量（SQLite 权威来源；无记录返回全零行）。
/// 记账在 Rust turn_end 侧完成（usage_store），前端只读展示。
/// v0.10.1 需求1 C-3：这是界面看的入口——金额套套餐价格（配了的话），和用量看板对得上。
/// B2-3（2026-12-09 评审）：改成 async + 阻塞线程池——同步命令跑在主线程上，而这里
/// 是 SQLite 查询 + 套餐配置文件读取，本版还各变重了（多了两次查询、一次套餐配置
/// 文件读取，还要读这个会话的全部分段行）；命令名、参数、返回形状不变，前端不用改。
#[tauri::command]
pub async fn get_session_usage(
    session_id: String,
) -> Result<crate::usage_store::SessionUsageRow, String> {
    Ok(tauri::async_runtime::spawn_blocking(move || {
        crate::usage_store::get_for_display(&session_id)
    })
    .await
    .map_err(|e| e.to_string())??)
}

/// Read the agent's auto-compaction preference (v0.7.4 需求1 A3).
/// None = follow the agent's own default.
#[tauri::command]
pub fn get_agent_auto_compaction(agent_id: String) -> Option<bool> {
    crate::hub::load_agent_auto_compaction(&agent_id)
}

/// Set the agent's auto-compaction preference (v0.7.4 需求1 A3): persist in
/// Hub state + best-effort push to the agent's live sessions.
#[tauri::command]
pub async fn set_agent_auto_compaction(
    app: AppHandle,
    agent_id: String,
    enabled: bool,
) -> Result<(), String> {
    if !agent_supports_compact(&app, &agent_id)? {
        return Err("Context compaction is not supported by this agent".to_string());
    }
    crate::hub::save_agent_auto_compaction(&agent_id, enabled)?;
    for acp in live_acp_controls_for_agent(&app, &agent_id) {
        acp.set_auto_compaction(Some(enabled), None).await?;
    }
    Ok(())
}

#[tauri::command]
pub async fn resolve_chat_permission(
    app: AppHandle,
    session_id: String,
    request_id: String,
    approved: bool,
    remember: Option<bool>,
) -> Result<(), String> {
    resolve_chat_permission_inner(&app, session_id, request_id, approved, remember).await
}

/// `resolve_chat_permission` 的本体（v0.10.0 需求2 自命令纯移出，零逻辑变更）：
/// 给非命令调用方（任务指挥台替执行者答复审批）用的同一条运行时回复路径。
pub(crate) async fn resolve_chat_permission_inner(
    app: &AppHandle,
    session_id: String,
    request_id: String,
    approved: bool,
    remember: Option<bool>,
) -> Result<(), String> {
    let (acp, _agent_id) = {
        let chat_state = app.state::<Mutex<ChatState>>();
        let state = chat_state
            .lock()
            .map_err(|_| "Chat state lock poisoned".to_string())?;
        let process = state
            .processes
            .get(&session_id)
            .ok_or_else(|| no_active_session_error())?;
        (process.acp.clone(), process.agent_id.clone())
    };

    // v0.8.0 需求2 Phase 2：「始终允许」按到达时登记的原始上下文回写 Once
    // 记忆（register_arrival_context / take_arrival_context）——action_key 含
    // tool/kind/payload 键，必须与链评估完全同形状，否则记忆永不命中（此前
    // 宽松兜底 tool=None 导致「始终允许」无效）。任何选择都取回（清理登记）。
    if let Some(arrival) = crate::agent::policy::take_arrival_context(&request_id) {
        if approved && remember == Some(true) {
            crate::agent::policy::remember_for_session(&arrival.session_id, &arrival);
        }
    }
    acp.ok_or_else(|| no_active_session_error())?
        .resolve_permission(request_id.clone(), approved)
        .await?;
    // 答上去了：登记簿里的这一条销掉（页面再回来不再把它当挂着的请求补回来）。
    crate::acp_runtime::pending_prompts::remove(&session_id, &request_id);
    Ok(())
}

#[tauri::command]
pub async fn respond_chat_interaction(
    app: AppHandle,
    session_id: String,
    request_id: String,
    value: String,
    interaction: Option<serde_json::Value>,
    // Origin/protocol channel of the interaction being answered. Optional for
    // backward compatibility with older frontends; defaults to the generic
    // text channel (which resolves to follow-up unless overridden by transport).
    origin: Option<crate::agent::normalized::InteractionOrigin>,
) -> Result<crate::agent::interaction::InteractionResponseDto, String> {
    // v0.10.0 需求2：本体移入 respond_chat_interaction_inner（零逻辑变更）。
    // AppState 不再经命令形参注入（`State` 不是 IPC 契约的一部分），本体按
    // app.state 现取同一份。
    respond_chat_interaction_inner(&app, session_id, request_id, value, interaction, origin).await
}

/// `respond_chat_interaction` 的本体（v0.10.0 需求2 自命令纯移出，零逻辑变更）：
/// 给非命令调用方（任务指挥台替执行者答复提问）用的同一条运行时回复路径。
/// 返回的 `delivery` 说明答复是写回了进行中的回合（`mid_turn`）还是这条通道
/// 做不到、需要调用方另行作为新消息发送（`follow_up`）。
pub(crate) async fn respond_chat_interaction_inner(
    app: &AppHandle,
    session_id: String,
    request_id: String,
    value: String,
    interaction: Option<serde_json::Value>,
    origin: Option<crate::agent::normalized::InteractionOrigin>,
) -> Result<crate::agent::interaction::InteractionResponseDto, String> {
    let state = app.state::<Mutex<AppState>>();
    let chat_state = app.state::<Mutex<ChatState>>();
    let (acp, agent_id, supports_interaction_mid_turn) = {
        let chat = chat_state
            .lock()
            .map_err(|_| "Chat state lock poisoned".to_string())?;
        let process = chat
            .processes
            .get(&session_id)
            .ok_or_else(|| no_active_session_error())?;
        (
            process.acp.clone(),
            process.agent_id.clone(),
            process
                .acp
                .as_ref()
                .map(|acp| acp.supports_interaction_mid_turn())
                .unwrap_or(false),
        )
    };

    // Resolve the process's transport from the registry (design R6: the
    // authoritative delivery decision is taken at answer time from the actual
    // transport capability, never assumed from the event hint alone).
    let transport = {
        let s = state
            .lock()
            .map_err(|_| "App state lock poisoned".to_string())?;
        s.registry
            .get(&agent_id)
            .map(|agent| agent.resolve_transport())
            .unwrap_or(crate::agent::TransportSurface::Cli)
    };

    let origin = origin.unwrap_or_default();
    let persist_with_session_adapter = transport == crate::agent::TransportSurface::PiRpc;
    let delivery = crate::agent::interaction::delivery_for_runtime(
        transport,
        origin,
        supports_interaction_mid_turn,
    );
    let persist_answer = || -> Result<(), String> {
        if !persist_with_session_adapter {
            return Ok(());
        }
        let Some(interaction) = interaction.clone() else {
            return Ok(());
        };
        let app_state = state
            .lock()
            .map_err(|_| "App state lock poisoned".to_string())?;
        let agent = app_state
            .registry
            .get(&agent_id)
            .ok_or_else(|| format!("Agent adapter not found: {agent_id}"))?;
        agent.persist_interaction_blocks(None, Some(&session_id), None, vec![interaction])
    };

    match delivery {
        crate::agent::interaction::InteractionDelivery::MidTurn => {
            // Mid-turn write-back for transports with a live pause/resume
            // request (PiRpc extension UI, ACP elicitation, codex app-server
            // requestUserInput). `respond_to_input` is the shared write-back
            // entry point each runtime implements.
            // v0.9.5 需求5 测试期 T1：PiRpc select 的「其他」纯文本应答在挂有
            // 哨兵时改写为哨兵原文回传（扩展协议要求选项原文），用户文本由
            // pi_rpc 侧在哨兵追问 input 到达时自动应答；持久化仍记用户原文。
            // T5：多选题还原卡的应答翻译（选中项 → "1,3" 序号串）优先——
            // 两登记集按 request_id 互斥（T1 键为 select id，T5 键为 input id）。
            let wire_value = if persist_with_session_adapter {
                let translated = crate::pi_rpc_runtime::rewrite_multiselect_response(
                    &request_id,
                    &value,
                    interaction.as_ref(),
                );
                if translated != value {
                    log::info!(
                        "[pi-ext] multi-select response translated to indices (session {session_id})"
                    );
                    translated
                } else {
                    crate::pi_rpc_runtime::rewrite_sentinel_response(
                        &request_id,
                        &session_id,
                        &value,
                        interaction.as_ref(),
                    )
                }
            } else {
                value.clone()
            };
            if let Some(acp) = acp {
                acp.respond_to_input(request_id.clone(), wire_value).await?;
            }
            // 答上去了：登记簿里的这一条销掉（页面再回来不再把它当挂着的请求补回来）。
            crate::acp_runtime::pending_prompts::remove(&session_id, &request_id);
            // 主会话的提问卡答上来了（v0.10.3 需求2 后半，走查修复 B1）：在册的分派者轮次记「问过且答了」
            // ——答复已写回进行中的那一轮，人工审核档的处置据此按答复执行；不是主会话 / 不是这一轮出的卡就不做。
            crate::commands::command_center::note_lead_interaction_answered(
                app,
                &session_id,
                &request_id,
            );
            if let Err(error) = persist_answer() {
                log::warn!(
                    "interaction answer delivered but immediate persistence failed for session {}: {}",
                    session_id,
                    error
                );
            }
            Ok(
                crate::agent::interaction::InteractionResponseDto::from_delivery(
                    crate::agent::interaction::InteractionDelivery::MidTurn,
                ),
            )
        }
        crate::agent::interaction::InteractionDelivery::FollowUp => {
            // This transport cannot answer mid-turn as a business question.
            // Report follow-up so the frontend sends the answer as a new user
            // message (the design's safety net).
            // 这一条页面已经接手（答案另作新消息发）：登记簿里销掉，页面再问时不把它当挂着的补回来。
            crate::acp_runtime::pending_prompts::remove(&session_id, &request_id);
            Ok(
                crate::agent::interaction::InteractionResponseDto::from_delivery(
                    crate::agent::interaction::InteractionDelivery::FollowUp,
                ),
            )
        }
    }
}

// ── v0.9.7 需求13：编辑最近用户消息（截断重发） ──────────────────────────────
//
// 用户语义：编辑会话最后一条用户消息 = 停止进行中的回复（如有）+ 清空该
// 消息及其后的全部内容 + 以编辑后文本重发。pi RPC 无原位编辑命令（fork
// 会产生新会话文件，违背「原会话基础上修改」），故在 hub 侧截断 pi 会话
// JSONL：定位当前路径最后一条 user 消息行，文本校验（防 UI 与文件不同步
// 错删）通过后，备份原文件并截断该行及其后所有行；杀掉会话进程（流式中
// =停止回复，进程内存态随之丢弃）。重发由前端走常规 send_message——resume
// 读截断后的文件，新消息挂回原会话（原位效果）。

/// 截断纯函数（tempdir 单测覆盖）：返回保留行数。
/// 行结构（pi jsonl）：`{"type":"message","message":{"role","content":[…]},…}`。
fn truncate_lines_after_last_user(lines: &[&str], expect_text: &str) -> Result<usize, String> {
    for (i, line) in lines.iter().enumerate().rev() {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        if v.get("type").and_then(|t| t.as_str()) != Some("message") {
            continue;
        }
        let msg = match v.get("message") {
            Some(m) => m,
            None => continue,
        };
        if msg.get("role").and_then(|r| r.as_str()) != Some("user") {
            continue;
        }
        // 首 text 块（send 侧单块形态；startsWith 容错工具注入块后缀造成的
        // 差异——expect 传的是落盘原文，正常全等命中）。
        let text = msg
            .get("content")
            .and_then(|c| c.as_array())
            .and_then(|arr| {
                arr.iter()
                    .find(|b| b.get("type").and_then(|t| t.as_str()) == Some("text"))
            })
            .and_then(|b| b.get("text"))
            .and_then(|t| t.as_str())
            .unwrap_or("");
        if !text.starts_with(expect_text) {
            return Err(
                "会话最后一条用户消息与预期不一致，已取消编辑（请刷新会话后重试）".to_string(),
            );
        }
        if i == 0 {
            return Err("该消息之前没有可保留的内容（首条消息不可编辑）".to_string());
        }
        return Ok(i);
    }
    Err("会话中未找到用户消息".to_string())
}

/// session_info 行判定（pi jsonl：`{"type":"session_info",…}`——会话命名/
/// 标题条目）。
fn is_session_info_line(line: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(line)
        .ok()
        .and_then(|v| {
            v.get("type")
                .and_then(|t| t.as_str())
                .map(|t| t == "session_info")
        })
        .unwrap_or(false)
}

/// 构造截断后的内容：保留行 + 将删区段中的 session_info 行重新追加。
/// 评审 P1-3b：命名条目落在会话尾部，直接截断会把它们一并删掉，导致标题
/// 反复重生成；截断后回补，使命名幂等闸（已命名不再重命名）持续有效。
/// 修复轮回归收口（评审 P1）：回补行的 parentId 必须重写为截断点前一条
/// 的 id——原样搬运会指向已删条目，pi 侧上下文投影（buildSessionPath 无
/// 孤儿回退）在断链处截停，保留区历史将全部掉出 LLM 上下文。回补多条时
/// 依次链到前一条回补行，保持树链完整。
fn truncated_content(lines: &[&str], keep: usize) -> String {
    // 保留区末条 id（回补链的锚点；解析失败置 null——pi 对 null parentId
    // 视为树根，安全）。
    let kept_tail_id: Option<String> = lines[..keep]
        .iter()
        .rev()
        .find_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
        .and_then(|v| v.get("id").and_then(|i| i.as_str()).map(str::to_string));
    let mut anchor = kept_tail_id;
    let mut out: Vec<String> = lines[..keep].iter().map(|l| l.to_string()).collect();
    for line in &lines[keep..] {
        if !is_session_info_line(line) {
            continue;
        }
        let rewritten = serde_json::from_str::<serde_json::Value>(line)
            .ok()
            .map(|mut v| {
                if let Some(obj) = v.as_object_mut() {
                    match anchor.clone() {
                        Some(id) => {
                            obj.insert("parentId".to_string(), serde_json::json!(id));
                        }
                        None => {
                            obj.remove("parentId");
                        }
                    }
                    // 锚点前移到本行自身 id，维持回补链。
                    anchor = obj.get("id").and_then(|i| i.as_str()).map(str::to_string);
                }
                v.to_string()
            })
            // 解析失败的 session_info 行原样保留（is_session_info_line 已
            // 保证可解析，此处仅防御）。
            .unwrap_or_else(|| line.to_string());
        out.push(rewritten);
    }
    format!("{}\n", out.join("\n"))
}

/// 定位会话 jsonl（root/<项目目录>/<ts>_<sid>.jsonl 两层扫描）并执行截断。
fn truncate_session_after_last_user(
    session_id: &str,
    expect_text: &str,
) -> Result<std::path::PathBuf, String> {
    let root = agent::jishu_self::pi_session::pi_sessions_root()?;
    let suffix = format!("_{session_id}.jsonl");
    let mut found: Option<std::path::PathBuf> = None;
    for dir in std::fs::read_dir(&root)
        .map_err(|e| e.to_string())?
        .flatten()
    {
        let dir_path = dir.path();
        if !dir_path.is_dir() {
            continue;
        }
        for f in std::fs::read_dir(&dir_path)
            .map_err(|e| e.to_string())?
            .flatten()
        {
            if f.file_name().to_string_lossy().ends_with(&suffix) {
                found = Some(f.path());
                break;
            }
        }
        if found.is_some() {
            break;
        }
    }
    let file = found.ok_or_else(|| format!("会话文件未找到: {session_id}"))?;
    let content = std::fs::read_to_string(&file).map_err(|e| e.to_string())?;
    let lines: Vec<&str> = content.lines().filter(|l| !l.trim().is_empty()).collect();
    let keep = truncate_lines_after_last_user(&lines, expect_text)?;
    // 备份（覆盖式单份，恢复路径明确）+ 原子写截断。
    let mut backup = file.clone().into_os_string();
    backup.push(".edit-bak");
    let backup = std::path::PathBuf::from(backup);
    std::fs::copy(&file, &backup).map_err(|e| format!("备份失败: {e}"))?;
    let kept = truncated_content(&lines, keep);
    crate::util::atomic_write(&file, kept.as_bytes())
        .map_err(|e| format!("写入截断会话失败: {e}"))?;
    log::info!(
        "edit_last_user_message: truncated {} to {keep} lines (backup: {})",
        file.display(),
        backup.display()
    );
    Ok(file)
}

/// 编辑最近用户消息：截断会话文件 + 回收该会话进程（agent_id 定位，流式
/// 中即停止回复）。重发由前端走常规发送链（resume 重拉进程）。
#[tauri::command]
pub(crate) async fn edit_last_user_message(
    app: AppHandle,
    agent_id: String,
    session_id: String,
    expect_text: String,
) -> Result<(), String> {
    // 评审 P1-3：先杀进程再截断——顺序对调的取舍：若先截断，进行中的流式
    // 回复仍持有文件句柄继续追加，新写入内容会越过截断点（旧回复「复活」
    // 或 JSONL 半行损坏）。shutdown 无返回值（内部自行收口，无失败面可
    // 告警）；wait_finished 最多等 3s——超时后接受残余写风险继续截断
    // （进程已请求停止，残余窗口远小于旧序「先截断后杀」的敞口）。
    if let Some(process) = existing_chat_process(&app, &session_id, &agent_id) {
        if let Some(acp) = process.acp.as_ref() {
            acp.shutdown().await;
            let _ =
                tokio::time::timeout(std::time::Duration::from_secs(3), acp.wait_finished()).await;
        }
        let chat_state = app.state::<Mutex<ChatState>>();
        let mut s = chat_state.lock().map_err(|e| e.to_string())?;
        remove_process_entries_from(&mut s, Some(process.process_id), Some(&session_id));
    }
    // 再截断（数据操作失败即返回；进程已回收，重发走常规发送链）。
    truncate_session_after_last_user(&session_id, &expect_text)?;
    Ok(())
}

/// v0.9.8 需求2：清除一条「未送达」消息（pending_messages 并入渲染的幽灵
/// ——编辑重发失败/投递挂死后永等不到 ack 的行）。按 (session_id, sent_at)
/// 主键精确删除，幂等；前端删除后从本地列表同步移除。
#[tauri::command]
pub fn dismiss_pending_message(session_id: String, sent_at: i64) -> Result<(), String> {
    crate::pending_messages::dismiss(&session_id, sent_at)
}

/// 「没有活动会话」的结构化错误（v0.9.8 评审修复轮 R2 / C5）。会话进程不
/// 在了（闲置回收、崩溃、重启后）时，引导、压缩、分支、审批与交互应答
/// 都从这里报同一个错。前端按前缀 `[no_active_session]` 判断并撤卡、把答案
/// 改走后续消息——此前靠英文子串猜。
///
/// 前缀之后只有一句人话（评审修复轮 R3 / P2-8）：这个错在引导路径上会直接
/// 给用户看，不带英文原文和会话号——内部代号不上界面，同 R-7。显示前把前
/// 缀剥掉是前端的事。
fn no_active_session_error() -> String {
    "[no_active_session] 会话连接已不在，请重新打开会话后再试".to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// B2-3（2026-12-09 评审）：用量命令是 SQLite 查询 + 套餐配置文件读取，同步命令
    /// 跑在主线程上，这一版还各变重了（多了两次查询、一次套餐配置文件读取，还要读
    /// 这个会话的全部分段行）。源码守卫：命令是 `async`、活儿放到阻塞线程池里做
    ///（照 `commands/agents.rs` 里 `agent_list_statuses` 那条守卫的写法）。找的几句
    /// 拼出来（不写成整句字面量）——这个文件连着这段测试一起读，整句写在这儿会被
    /// 它自己匹配上（那边第一版就栽在这上面）。
    #[test]
    fn session_usage_query_runs_off_the_main_thread() {
        let src = include_str!("chat.rs");
        let signature = ["pub async fn get_", "session_usage("].concat();
        let head = src
            .split(&signature)
            .nth(1)
            .expect("get_session_usage 必须是 async 命令——同步命令跑在主线程上");
        let body = head.split("\n}\n").next().expect("找到命令体");
        let off_thread = ["spawn_", "blocking(move ||"].concat();
        assert!(body.contains(&off_thread), "活儿要放进阻塞线程池：{body}");
        let work = ["crate::usage_store::get_", "for_display"].concat();
        assert!(
            body.contains(&work),
            "SQLite 读取要放到阻塞线程池里做：{body}"
        );
    }

    fn msg_line(id: &str, parent: &str, role: &str, text: &str) -> String {
        serde_json::json!({
            "type": "message",
            "id": id,
            "parentId": parent,
            "message": { "role": role, "content": [{ "type": "text", "text": text }] },
        })
        .to_string()
    }

    /// v0.9.8 评审修复轮 R2（C5）：「没有活动会话」带机器可读前缀。
    /// 评审修复轮 R3（P2-8）：前缀之后只有一句人话——不带英文原文、不带会话
    /// 号（这句会直接给用户看）。
    #[test]
    fn no_active_session_error_is_prefix_plus_plain_words() {
        let err = no_active_session_error();
        let rest = err
            .strip_prefix("[no_active_session] ")
            .unwrap_or_else(|| panic!("应带结构化前缀：{err}"));
        assert!(!rest.trim().is_empty(), "前缀之后保留人话：{err}");
        assert!(rest.contains("重新打开会话"), "{err}");
        assert!(
            rest.chars().all(|ch| !ch.is_ascii()),
            "人话里不留英文残片：{err}"
        );
        assert!(!err.contains("No active ACP session"), "{err}");
    }

    // ── v0.10.0 收口批 C1：删会话前停引擎 ──

    fn process_of(
        agent_id: &str,
        pid: u32,
        acp: Option<crate::acp_runtime::AcpControl>,
    ) -> ChatProcess {
        ChatProcess {
            agent_id: agent_id.to_string(),
            process_id: pid,
            stdin: None,
            acp,
            spawn_signature: String::new(),
            project_encoded: String::new(),
        }
    }

    fn state_with(entries: Vec<(&str, ChatProcess)>) -> ChatState {
        let mut state = ChatState::new();
        for (key, process) in entries {
            state.processes.insert(key.to_string(), process);
        }
        state
    }

    /// 只摘属于该智能体的那条；同一个进程挂着的临时号键一并摘；别人的不动。
    #[test]
    fn take_session_process_claims_only_the_owning_agents_entry() {
        let state = state_with(vec![
            ("sid", process_of("agent-a", 10, None)),
            ("pending-1", process_of("agent-a", 10, None)),
            ("other", process_of("agent-b", 11, None)),
        ]);
        let mut state = state;
        assert!(take_session_process_for_shutdown(&mut state, "sid", "agent-b").is_none());
        assert_eq!(state.processes.len(), 3, "智能体不匹配时一条都不动");
        assert!(take_session_process_for_shutdown(&mut state, "missing", "agent-a").is_none());
        assert_eq!(state.processes.len(), 3);

        let claimed = take_session_process_for_shutdown(&mut state, "sid", "agent-a").unwrap();
        assert_eq!(claimed.process_id, 10);
        assert_eq!(claimed.agent_id, "agent-a");
        assert_eq!(
            state.processes.keys().collect::<Vec<_>>(),
            vec!["other"],
            "本会话的键与同一进程的临时号键都摘掉，别人的留着"
        );
    }

    fn control_with_receiver(
        signal_finished: bool,
    ) -> (
        crate::acp_runtime::AcpControl,
        std::sync::mpsc::Receiver<&'static str>,
    ) {
        use crate::acp_runtime::{AcpCommand, AcpControl};
        let (cmd_tx, mut cmd_rx) = tokio::sync::mpsc::channel(8);
        let (finished_tx, _) = tokio::sync::watch::channel(false);
        let finished_tx = Arc::new(finished_tx);
        let finished_for_task = finished_tx.clone();
        let (seen_tx, seen_rx) = std::sync::mpsc::channel();
        tokio::spawn(async move {
            while let Some(command) = cmd_rx.recv().await {
                if matches!(command, AcpCommand::Shutdown) {
                    let _ = seen_tx.send("shutdown");
                    if signal_finished {
                        let _ = finished_for_task.send(true);
                    }
                }
            }
        });
        let control = AcpControl {
            tx: cmd_tx,
            acp_session_id: Arc::new(Mutex::new(None)),
            supports_interaction_mid_turn: Arc::new(std::sync::atomic::AtomicBool::new(true)),
            turn_active: Arc::new(std::sync::atomic::AtomicBool::new(true)),
            reply_model: Arc::new(std::sync::Mutex::new(None)),
            finished: finished_tx,
        };
        (control, seen_rx)
    }

    /// 发的是 Shutdown，并等到连接循环的收尾信号才返回。
    #[tokio::test]
    async fn shutdown_session_control_sends_shutdown_and_waits_for_finish() {
        let (control, seen) = control_with_receiver(true);
        assert!(shutdown_session_control_within(&control, std::time::Duration::from_secs(5)).await);
        assert_eq!(seen.try_recv().unwrap(), "shutdown");
        assert!(control.turn_active(), "收尾标志由连接循环清，这里不动它");
    }

    /// 连接循环迟迟不收尾：限时返回「没等到」，不卡死删除。
    #[tokio::test]
    async fn shutdown_session_control_gives_up_after_the_deadline() {
        let (control, seen) = control_with_receiver(false);
        let started = std::time::Instant::now();
        assert!(
            !shutdown_session_control_within(&control, std::time::Duration::from_millis(50)).await
        );
        assert!(started.elapsed() < std::time::Duration::from_secs(2));
        assert_eq!(
            seen.try_recv().unwrap(),
            "shutdown",
            "限时归限时，退出请求已经发出去了"
        );
    }

    /// 连接循环的接收端已经不在（进程早已退出）：Shutdown 发不出去也当作等不到，不 panic。
    #[tokio::test]
    async fn shutdown_session_control_survives_a_closed_channel() {
        use crate::acp_runtime::AcpControl;
        let (cmd_tx, cmd_rx) = tokio::sync::mpsc::channel(1);
        drop(cmd_rx);
        let (finished_tx, _) = tokio::sync::watch::channel(false);
        let control = AcpControl {
            tx: cmd_tx,
            acp_session_id: Arc::new(Mutex::new(None)),
            supports_interaction_mid_turn: Arc::new(std::sync::atomic::AtomicBool::new(true)),
            turn_active: Arc::new(std::sync::atomic::AtomicBool::new(true)),
            reply_model: Arc::new(std::sync::Mutex::new(None)),
            finished: Arc::new(finished_tx),
        };
        assert!(
            !shutdown_session_control_within(&control, std::time::Duration::from_millis(50)).await
        );
    }

    /// 需求13：截断定位与校验——从尾向前找 user 行、文本 startsWith 校验、
    /// 保留其前全部行；不匹配/首行/无 user 各自报错。
    #[test]
    fn truncate_lines_locates_and_validates() {
        let info = r#"{"type":"session_info","id":"s0"}"#.to_string();
        let u1 = msg_line("a", "s0", "user", "AAA");
        let r1 = msg_line("b", "a", "assistant", "回复");
        let u2 = msg_line("c", "b", "user", "BBB");
        let r2 = msg_line("d", "c", "assistant", "bbb-reply");
        let lines: Vec<&str> = vec![&info, &u1, &r1, &u2, &r2];
        // 正常：截到 BBB 前（保留 3 行）。
        assert_eq!(truncate_lines_after_last_user(&lines, "BBB").unwrap(), 3);
        // 工具注入块后缀差异：startsWith 容错。
        let injected = msg_line(
            "c2",
            "b",
            "user",
            "BBB

[JISHU-TOOLS:x]",
        );
        let lines2: Vec<&str> = vec![&info, &u1, &injected];
        assert_eq!(truncate_lines_after_last_user(&lines2, "BBB").unwrap(), 2);
        // 文本不符：拒绝。
        assert!(truncate_lines_after_last_user(&lines, "XXX").is_err());
        // user 在首行（无可保留内容）：拒绝。
        let first = msg_line("a", "", "user", "AAA");
        let only: Vec<&str> = vec![&first];
        assert!(truncate_lines_after_last_user(&only, "AAA").is_err());
        // 无 user 行：拒绝。
        let a2 = msg_line("b", "s0", "assistant", "x");
        let no_user: Vec<&str> = vec![&info, &a2];
        assert!(truncate_lines_after_last_user(&no_user, "A").is_err());
    }

    /// 评审 P1-3b：尾部 session_info（命名条目）不随截断丢失——构造含命名
    /// 条目的会话，截断后 session_info 必须仍在（命名幂等闸持续有效）。
    #[test]
    fn truncate_keeps_tail_session_info_entries() {
        // 修复轮回归测试（评审 P1）：使用 pi 真实形状——session_info 带
        // name 键且 parentId 指向其前一条（session_title.rs append_session_info
        // 与 pi 侧 appendSessionInfo 均如此）。原夹具用虚构的 title 键且无
        // parentId，恰好测不出「回补行 parentId 悬空→上下文断链」缺陷。
        let info =
            r#"{"type":"session_info","id":"s0","parentId":null,"name":"初始名"}"#.to_string();
        let u1 = msg_line("a", "s0", "user", "AAA");
        let r1 = msg_line("b", "a", "assistant", "回复");
        let u2 = msg_line("c", "b", "user", "BBB");
        let r2 = msg_line("d", "c", "assistant", "bbb-reply");
        // 命名条目落在会话尾部（位于截断将删区段内），parentId 指向将删的 r2。
        let title =
            r#"{"type":"session_info","id":"t9","parentId":"d","timestamp":"2026-11-14T00:00:00Z","name":"标题"}"#.to_string();
        let lines: Vec<&str> = vec![&info, &u1, &r1, &u2, &r2, &title];
        let keep = truncate_lines_after_last_user(&lines, "BBB").unwrap();
        assert_eq!(keep, 3);
        let kept = truncated_content(&lines, keep);
        let kept_lines: Vec<&str> = kept.lines().collect();
        // 消息截断生效：BBB 及其后的回复被删（3 行保留 + 回补 1 条命名）。
        assert_eq!(kept_lines.len(), 4);
        assert!(!kept.contains("bbb-reply"), "被截断的消息必须删除");
        assert!(!kept.contains("\"BBB\""), "被截断的用户消息必须删除");
        // 命名条目回补仍在（含标题内容），且 parentId 重写为保留区末条
        // （r1 的 id="b"）——悬空父链会让 pi 侧上下文投影在断链处截停，
        // 保留区历史全部掉出 LLM 上下文。
        let appended: serde_json::Value = serde_json::from_str(kept_lines[3]).unwrap();
        assert_eq!(appended["type"], "session_info");
        assert_eq!(appended["name"], "标题");
        assert_eq!(
            appended["parentId"], "b",
            "回补行 parentId 必须重写为保留区末条 id（不可指向已删条目）"
        );
    }

    /// 修复轮回归（评审 P1）：回补多条 session_info 时依次链到前一条，
    /// 且保留区无条目（keep=0 场景理论上不存在——首条消息不可编辑——
    /// 此处锁防御行为：parentId 移除=树根，不悬空）。
    #[test]
    fn truncate_rewrites_session_info_parent_chain() {
        let u1 = msg_line("a", "", "user", "AAA");
        let r1 = msg_line("b", "a", "assistant", "回1");
        let u2 = msg_line("c", "b", "user", "BBB");
        let t1 = r#"{"type":"session_info","id":"t1","parentId":"c","name":"名1"}"#.to_string();
        let t2 = r#"{"type":"session_info","id":"t2","parentId":"t1","name":"名2"}"#.to_string();
        let lines: Vec<&str> = vec![&u1, &r1, &u2, &t1, &t2];
        let keep = truncate_lines_after_last_user(&lines, "BBB").unwrap();
        assert_eq!(keep, 2);
        let kept = truncated_content(&lines, keep);
        let kept_lines: Vec<&str> = kept.lines().collect();
        assert_eq!(kept_lines.len(), 4);
        let j1: serde_json::Value = serde_json::from_str(kept_lines[2]).unwrap();
        let j2: serde_json::Value = serde_json::from_str(kept_lines[3]).unwrap();
        assert_eq!(j1["parentId"], "b", "首条回补链到保留区末条");
        assert_eq!(j2["parentId"], "t1", "次条回补链到前一条回补行");
    }

    /// 标题栏的状态灯不看打了标的主智能体会话；没有标记时原样返回。
    #[test]
    fn title_bar_lights_ignore_marked_lead_sessions() {
        let row = |session_id: &str| ActiveChatSession {
            session_id: session_id.to_string(),
            agent_id: "jishu-self".to_string(),
            project_encoded: "enc".to_string(),
        };
        let rows = vec![row("plain-a"), row("lead-1"), row("plain-b")];
        let lead: std::collections::HashSet<String> =
            ["lead-1"].into_iter().map(String::from).collect();
        let ids: Vec<String> = without_lead_active_sessions(rows.clone(), &lead)
            .into_iter()
            .map(|r| r.session_id)
            .collect();
        assert_eq!(ids, ["plain-a", "plain-b"]);
        let none = std::collections::HashSet::new();
        assert_eq!(without_lead_active_sessions(rows, &none).len(), 3);
    }

    /// v0.10.0 终审 Z-P1-3：界面每 3 秒调一次「哪些会话在跑」。它不能是同步命令（同步命令在界面线程上
    /// 跑），查档案库那一步必须在后台线程上——档案库文件被别的程序占住时一次要等好几秒，同步的话整扇
    /// 窗口跟着卡（装包实测，需求2 `tests/test-log.md` N18）。
    #[test]
    fn the_title_bar_poll_never_waits_for_the_archive_on_the_ui_thread() {
        // 工作区里的换行可以是 CRLF：按 LF 找。
        let chat = include_str!("chat.rs").replace("\r\n", "\n");
        let command = chat
            .split("pub async fn chat_active_sessions(")
            .nth(1)
            .and_then(|rest| rest.split("\n}\n").next())
            .expect("chat_active_sessions 得是异步命令");
        assert!(
            command.contains("lead_session_ids_off_thread("),
            "查档案库要交给后台线程"
        );
        assert!(
            !command.contains("lead_session_ids(&"),
            "不能在命令本体里直接查档案库"
        );
        let commands = include_str!("commands/command_center.rs").replace("\r\n", "\n");
        let helper = commands
            .split("pub(crate) async fn lead_session_ids_off_thread(")
            .nth(1)
            .and_then(|rest| rest.split("\n}\n").next())
            .expect("找到放到后台线程去的那个查询");
        assert!(helper.contains("blocking("), "查询在阻塞线程池上跑");
    }
}
