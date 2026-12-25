//! 任务指挥台的运行时适配器（v0.10.0 需求2）。
//!
//! 两个职责，都落在会话运行时的既有入口上，不另写协议帧：
//!
//! 1. **出站**（[`HubLauncher`] 实现引擎的 [`TurnLauncher`]）：拉起回合走
//!    `chat::send_message_as`——与界面发送（`chat::send_message`）同一条链（偏好、日志桥、
//!    事件出口、记忆注入全部自动获得），只是不经「人在分派者会话里说话」那一步（附任务现状块、
//!    拿发言权）：引擎问分派者时自己正拿着发言权；引导插话 / 中止走 `chat::steer_chat` /
//!    `chat::abort_chat`；答复执行者的审批与提问走界面答复所用的同一条运行时回复路径
//!    （`resolve_chat_permission_inner` / `respond_chat_interaction_inner`）。
//! 2. **入站**（[`command_center_gate`]）：装进 `acp_runtime` 事件门的闭包——把运行
//!    时事件换算成引擎的 `TapEvent` 交给 `CommandCenterService::on_events`，只把
//!    引擎放行的那部分**原事件**继续发往界面。
//!
//! ## 会话键
//!
//! 新会话的临时键（`pending-…`）由引擎预分配（`SendRequest::pending_key`），这里
//! 原样作为 `session_id` 交给 `send_message`：会话入口认得这种临时号——把它当新
//! 会话，并用它做进程表与事件的键（界面自己发新会话时也是先生成临时号再传进来）。
//! `SessionResolved` 之后真实会话号与临时键在进程表里指向同一个进程，所以引导
//! 插话 / 中止用哪个键都行；适配器自己另记一份别名，是因为进程被回收后按真实
//! 会话号重拉时，进程表里只剩真实会话号。
//!
//! ## 分派者的模型
//!
//! 第一轮（新会话）经 `send_message` 的 `model_override` 显式下发；之后各轮把它
//! 锁到分派者那个隐藏会话上（`session_models`），发送时不再带显式覆盖。原因：
//! `send_message` 的「启动签名漂移检测」以**会话锁定模型**为基准、不含调用方的
//! 显式覆盖——每轮都显式下发的话，分派者每次空闲后发送都会被判成「配置变了」
//! 而重启引擎进程。锁到会话上不写全局默认模型（A4 不受影响）。
//!
//! ## 答复「向用户提问」
//!
//! 与界面提交同一套换算：选了选项 → 回传选项标签，自由填写 → 原文；交付路径由
//! `respond_chat_interaction_inner` 按通道权威判定。通道做不到写回进行中的回合
//! （`follow_up`）时，界面会把答复作为一条新消息发送——这里同样：回合还在就
//! 引导插话，否则另起一轮。

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex};

use tauri::{AppHandle, Manager};

use crate::acp_runtime::EventGate;
use crate::agent::command_config::is_transient_session_id;
use crate::agent::normalized::{
    ApprovalKind, ContentBlock, InteractionOrigin, NormalizedEvent, TurnEndReason,
};
use crate::chat;
use crate::command_center::{
    normalize_path, BoxFut, CommandCenterService, EngineTurnView, InteractionValue, SendRequest,
    SendResult, TapEvent, TapOption, TurnEnd, TurnLauncher,
};
use crate::AppState;

/// `ToolUseResult` / `ToolUseProgress` 事件不带工具名：按 `call_id` 记住最近一批
/// 工具名，表太大就整表清掉（只是给时间线看的名字，不值得做淘汰）。
const TOOL_NAME_LIMIT: usize = 512;

// ── 备忘 ────────────────────────────────────────────────────────────────

/// 一个会话由哪个智能体、在哪个目录里跑（答复需要另起一轮时用）。工作树（v0.10.2 需求16）：
/// 任务步骤的会话记下它的树——答复兜底另起一轮时也进树里跑，不回主目录。
#[derive(Debug, Clone)]
struct SessionProfile {
    agent_id: String,
    project_path: String,
    worktree: Option<String>,
}

/// 事件门截获「向用户提问」时记下的答复所需信息。
#[derive(Debug, Clone)]
struct CapturedRequest {
    prompt: String,
    options: Vec<TapOption>,
    origin: InteractionOrigin,
}

/// 适配器与事件门共用的备忘。只活在内存里：重启后为空（未完结的请求随之作废）。
#[derive(Debug, Default)]
struct MemoState {
    /// 会话键（临时键与真实会话号都有）→ 智能体与工作目录。
    profiles: HashMap<String, SessionProfile>,
    /// 临时键 → 真实会话号。
    aliases: HashMap<String, String>,
    /// 会话键 → （请求键 → 请求信息）。
    requests: HashMap<String, HashMap<String, CapturedRequest>>,
    /// 工具调用 id → 工具名。
    tool_names: HashMap<String, String>,
    /// 可用项目的路径，把方案里的项目路径换回清单里的写法。
    projects: Vec<String>,
    /// 新会话第一轮带的显式模型（临时键 → 模型）。`send` 返回时拿到的还是临时键，记不到会话上；
    /// 等事件门看到 `SessionResolved` 再记（一次性，取走即清）。
    models_to_lock: HashMap<String, (String, String)>,
}

/// [`MemoState`] 的共享句柄。
#[derive(Debug, Clone, Default)]
pub(crate) struct Memo(Arc<Mutex<MemoState>>);

impl Memo {
    fn with<R>(&self, f: impl FnOnce(&mut MemoState) -> R) -> R {
        f(&mut self.0.lock().unwrap_or_else(|e| e.into_inner()))
    }

    /// 记下一次发起：这个会话键由哪个智能体、在哪个目录里跑、在不在某棵任务工作树里。
    fn remember_send(&self, key: &str, agent_id: &str, project_path: &str, worktree: Option<&str>) {
        let profile = SessionProfile {
            agent_id: agent_id.to_string(),
            project_path: project_path.to_string(),
            worktree: worktree
                .filter(|w| !w.trim().is_empty())
                .map(str::to_string),
        };
        self.with(|memo| {
            memo.profiles.insert(key.to_string(), profile);
        });
    }

    /// 记下：这个临时键起的新会话，第一轮是带着哪个模型发的（真实会话号出来以后记到会话上）。
    fn remember_model_to_lock(&self, pending_key: &str, model: (String, String)) {
        self.with(|memo| {
            memo.models_to_lock.insert(pending_key.to_string(), model);
        });
    }

    /// 取走上面记的模型（一次性）。
    fn take_model_to_lock(&self, pending_key: &str) -> Option<(String, String)> {
        self.with(|memo| memo.models_to_lock.remove(pending_key))
    }

    /// 临时键解析出真实会话号：记别名，真实会话号沿用同一份档案。
    fn on_resolved(&self, pending_key: &str, native_id: &str) {
        self.with(|memo| {
            memo.aliases
                .insert(pending_key.to_string(), native_id.to_string());
            if let Some(profile) = memo.profiles.get(pending_key).cloned() {
                memo.profiles.insert(native_id.to_string(), profile);
            }
        });
    }

    fn profile_of(&self, key: &str) -> Option<SessionProfile> {
        self.with(|memo| memo.profiles.get(key).cloned())
    }

    /// 这个键的真实会话号（不是临时键、或还不认识时原样返回）。
    fn native_id(&self, key: &str) -> String {
        self.with(|memo| memo.aliases.get(key).cloned())
            .unwrap_or_else(|| key.to_string())
    }

    fn remember_tool(&self, call_id: &str, tool: &str) {
        self.with(|memo| {
            if memo.tool_names.len() >= TOOL_NAME_LIMIT {
                memo.tool_names.clear();
            }
            memo.tool_names
                .insert(call_id.to_string(), tool.to_string());
        });
    }

    fn tool_of(&self, call_id: &str) -> Option<String> {
        self.with(|memo| memo.tool_names.get(call_id).cloned())
    }

    fn remember_request(&self, session_key: &str, request_key: &str, request: CapturedRequest) {
        self.with(|memo| {
            memo.requests
                .entry(session_key.to_string())
                .or_default()
                .insert(request_key.to_string(), request);
        });
    }

    /// 取走一个请求的信息（答复只送达一次）。
    fn take_request(&self, session_key: &str, request_key: &str) -> Option<CapturedRequest> {
        self.with(|memo| {
            let requests = memo.requests.get_mut(session_key)?;
            let taken = requests.remove(request_key);
            if requests.is_empty() {
                memo.requests.remove(session_key);
            }
            taken
        })
    }

    /// 回合结束：这个会话名下没答的请求都失效了。
    fn forget_requests(&self, session_key: &str) {
        self.with(|memo| {
            memo.requests.remove(session_key);
        });
    }

    /// 命令层取到可用项目清单后同步过来（候选每次拉取都可能是最新的一批）。
    pub(crate) fn set_projects(&self, paths: Vec<String>) {
        self.with(|memo| memo.projects = paths);
    }

    /// 把路径换回可用项目清单里的写法（斜杠、大小写可能有出入）；不在清单里原样返回。
    fn canonical_project(&self, path: &str) -> String {
        let wanted = normalize_path(path);
        self.with(|memo| {
            memo.projects
                .iter()
                .find(|candidate| normalize_path(candidate) == wanted)
                .cloned()
        })
        .unwrap_or_else(|| path.to_string())
    }
}

// ── 适配器 ──────────────────────────────────────────────────────────────

/// 引擎的 [`TurnLauncher`] 落到既有会话入口上的实现。
pub(crate) struct HubLauncher {
    app: AppHandle,
    memo: Memo,
}

impl HubLauncher {
    pub(crate) fn new(app: AppHandle) -> Self {
        HubLauncher {
            app,
            memo: Memo::default(),
        }
    }

    /// 给事件门用的同一份备忘。
    pub(crate) fn memo(&self) -> Memo {
        self.memo.clone()
    }
}

/// 进程表里这个会话当前用的键：优先原键，原键不在表里（进程被回收后按真实会话号
/// 重拉过）就用真实会话号。
fn live_key(app: &AppHandle, memo: &Memo, key: &str) -> String {
    let registered = |candidate: &str| -> bool {
        app.try_state::<Mutex<chat::ChatState>>()
            .and_then(|state| {
                state
                    .lock()
                    .ok()
                    .map(|chat| chat.processes.contains_key(candidate))
            })
            .unwrap_or(false)
    };
    if registered(key) {
        return key.to_string();
    }
    let native = memo.native_id(key);
    if native != key && registered(&native) {
        return native;
    }
    key.to_string()
}

/// 这个会话现在有没有进行中的回合（进程表查不到 = 没有）。
fn turn_active(app: &AppHandle, key: &str) -> bool {
    let Some(state) = app.try_state::<Mutex<chat::ChatState>>() else {
        return false;
    };
    let Ok(chat) = state.lock() else {
        return false;
    };
    chat.processes
        .get(key)
        .is_some_and(|process| match &process.acp {
            // 没有 `AcpControl` 的 CLI 会话：进程即回合，进程在 = 回合在。
            Some(acp) => acp.turn_active(),
            None => true,
        })
}

fn app_state(app: &AppHandle) -> Result<tauri::State<'_, Mutex<AppState>>, String> {
    app.try_state::<Mutex<AppState>>()
        .ok_or_else(|| "应用状态还没有就绪，请稍后再试".to_string())
}

/// 选了哪个选项：回传选项标签（与界面提交一致；清单里找不到就回传 id）。
fn option_wire_value(id: &str, options: &[TapOption]) -> String {
    options
        .iter()
        .find(|option| option.id == id)
        .map(|option| option.label.clone())
        .unwrap_or_else(|| id.to_string())
}

fn wire_answer(value: &InteractionValue, options: &[TapOption]) -> String {
    match value {
        InteractionValue::Option(id) => option_wire_value(id, options),
        InteractionValue::Text(text) => text.clone(),
    }
}

/// 通道做不到写回进行中的回合时，作为一条新消息发给执行者的话（与界面的
/// 兜底消息同一写法）。
fn follow_up_reply(value: &InteractionValue, options: &[TapOption]) -> String {
    match value {
        InteractionValue::Option(id) => {
            format!("我的选择：\n- {}", option_wire_value(id, options))
        }
        InteractionValue::Text(text) => format!("补充说明：{}", text.trim()),
    }
}

/// 运行时深处的错误里有几句固定的内部说法：换成用户看得懂的话，其余原样保留
/// （往往是引擎自己给的中文说明）。结构化前缀（`[no_active_session]` 等）只给
/// 界面判断用，不进时间线。
fn plain_error(error: String) -> String {
    let error = error.trim();
    let known = [
        ("Agent not found", "找不到这个智能体"),
        ("App state lock poisoned", "应用内部状态异常"),
        ("Chat state lock poisoned", "应用内部状态异常"),
        ("Chat process stdin lock poisoned", "应用内部状态异常"),
        ("ACP connection closed", "会话连接已断开"),
        ("ACP interaction response channel closed", "会话连接已断开"),
        ("ACP permission response channel closed", "会话连接已断开"),
        ("No active ACP session", "会话连接已不在"),
    ];
    for (needle, words) in known {
        if error.contains(needle) {
            return words.to_string();
        }
    }
    error
        .strip_prefix("[no_active_session] ")
        .or_else(|| error.strip_prefix("[interaction_stale] "))
        .unwrap_or(error)
        .to_string()
}

/// 模型怎么下发（见模块说明「分派者的模型」；纯函数，单测用）。
#[derive(Debug, Clone, PartialEq, Eq)]
enum ModelDelivery {
    /// 不指定：跟随会话锁定 / 全局默认（没定格执行模型的旧任务）。
    Default,
    /// 新会话：经 `send_message` 的 `model_override` 显式下发。
    Explicit((String, String)),
    /// 已有会话：先把模型锁到这个会话上，发送时不带显式覆盖。
    LockToSession {
        session_id: String,
        model: (String, String),
    },
    /// 已有会话、会话里还没锁模型：先把任务上定格的模型锁到会话上，发送时不带显式覆盖。
    /// 会话里已经锁了模型（人在这个会话里手动切过）：什么都不动，沿用会话锁定的那个。
    LockIfUnlocked {
        session_id: String,
        model: (String, String),
    },
}

fn model_delivery(
    session_id: Option<&str>,
    provider: Option<&str>,
    model: Option<&str>,
    keep_session_model: bool,
) -> ModelDelivery {
    let Some((provider, model)) = provider.zip(model) else {
        return ModelDelivery::Default;
    };
    let (provider, model) = (provider.trim(), model.trim());
    if provider.is_empty() || model.is_empty() {
        return ModelDelivery::Default;
    }
    let pair = (provider.to_string(), model.to_string());
    match session_id {
        Some(existing) if !is_transient_session_id(existing) => {
            if keep_session_model {
                ModelDelivery::LockIfUnlocked {
                    session_id: existing.to_string(),
                    model: pair,
                }
            } else {
                ModelDelivery::LockToSession {
                    session_id: existing.to_string(),
                    model: pair,
                }
            }
        }
        _ => ModelDelivery::Explicit(pair),
    }
}

/// 新会话的第一轮发完、会话号出来了：这一轮带的显式模型要不要记到会话上（`explicit` = 这一轮是不是
/// 带着显式模型发的）。只有「带着显式模型发给新会话」这一种要补——已有会话的两种在发送前就锁过了；
/// 会话号还是临时键（没解析出来）就无处可记。
fn lock_after_first_turn(
    explicit: Option<&(String, String)>,
    resolved_session: &str,
) -> Option<(String, String)> {
    match explicit {
        Some(pair) if !is_transient_session_id(resolved_session) => Some(pair.clone()),
        _ => None,
    }
}

/// 把模型锁到会话上；返回「发送时要带的显式覆盖」（锁成功了就是 `None`）。
/// `only_if_unlocked`：会话里已经锁了模型就什么都不动（人在这个会话里手动切过）。
/// 锁模型要读写一个小文件：放进阻塞线程池。锁不上就退回显式覆盖（代价是空闲后每次发送
/// 都会重启一次引擎进程，见模块说明）。
async fn lock_model_to_session(
    session_id: String,
    model: (String, String),
    only_if_unlocked: bool,
) -> Option<(String, String)> {
    let for_log = session_id.clone();
    let fallback = model.clone();
    let locked = tokio::task::spawn_blocking(move || {
        let current = crate::session_models::get_session_model(&session_id);
        // 已经锁的是这个模型就不重写文件（每次给分派者发消息都会走到这里）。
        if current.as_ref() == Some(&model) {
            return Ok(());
        }
        // 执行者的会话里已经锁了模型（人在这个会话里手动切过）：以他的为准，不覆盖。
        if only_if_unlocked && current.is_some() {
            return Ok(());
        }
        crate::session_models::set_session_model(&session_id, &model.0, &model.1)
    })
    .await;
    match locked {
        Ok(Ok(())) => None,
        Ok(Err(error)) => {
            log::warn!("[command-center] 没能把模型锁到会话 {for_log} 上，改用显式覆盖：{error}");
            Some(fallback)
        }
        Err(error) => {
            log::warn!(
                "[command-center] 锁模型的后台任务异常结束（会话 {for_log}），改用显式覆盖：{error}"
            );
            Some(fallback)
        }
    }
}

impl TurnLauncher for HubLauncher {
    /// 发起交给运行时的思考档位：按**这一次发起的临时键**登记（评审遗留第 1 条，照
    /// `models_to_lock` 的做法——按临时键记、按临时键取走，两个发起并发互不覆盖，
    /// 发起失败只清自己的键），下面的 `send` 起会话时按同一个键取走、在会话上生效。
    fn set_launch_thinking_level(&self, pending_key: &str, level: Option<&str>) {
        match level {
            Some(level) => crate::thinking_scope::set_for_spawn_key(pending_key, level),
            None => crate::thinking_scope::clear_for_spawn_key(pending_key),
        }
    }

    fn send(&self, req: SendRequest) -> BoxFut<SendResult> {
        let app = self.app.clone();
        // 新会话：引擎预分配的临时键原样交给会话入口（见模块说明）。
        let session_id = match (&req.pending_key, &req.session_id) {
            (Some(pending), _) => Some(pending.clone()),
            (None, Some(existing)) => Some(existing.clone()),
            (None, None) => None,
        };
        let project_path = self.memo.canonical_project(&req.project_path);
        if let Some(key) = &session_id {
            self.memo.remember_send(
                key,
                &req.agent_id,
                &project_path,
                req.worktree_path.as_deref(),
            );
        }
        let delivery = model_delivery(
            session_id.as_deref(),
            req.provider.as_deref(),
            req.model.as_deref(),
            req.keep_session_model,
        );
        // 新会话带着显式模型发的：`send` 返回时拿到的还是临时键（引擎刚起、真实会话号没出来），在返回值
        // 那里记不上模型。先记在这里，等事件门看到 `SessionResolved` 再记到会话上（见 `lock_remembered_model`）。
        // 12-15 开发实例上抓到：只靠返回值那一条，发起时选 glm-5.3、进会话后输入框还是 flash。
        let memo = self.memo.clone();
        if let (Some(key), ModelDelivery::Explicit(pair)) = (session_id.as_deref(), &delivery) {
            if is_transient_session_id(key) {
                self.memo.remember_model_to_lock(key, pair.clone());
            }
        }
        Box::pin(reclaim_remembered_model_on_failure(
            memo.clone(),
            req.pending_key.clone().unwrap_or_default(),
            async move {
                let memo = memo;
                let explicit = match &delivery {
                    ModelDelivery::Explicit(pair) => Some(pair.clone()),
                    _ => None,
                };
                let model_override = match delivery {
                    ModelDelivery::Default => None,
                    ModelDelivery::Explicit(pair) => Some(pair),
                    ModelDelivery::LockToSession { session_id, model } => {
                        lock_model_to_session(session_id, model, false).await
                    }
                    ModelDelivery::LockIfUnlocked { session_id, model } => {
                        lock_model_to_session(session_id, model, true).await
                    }
                };
                let state = app_state(&app)?;
                // 引擎自己发起的回合：不附任务现状块、不等发言权（引擎正拿着它；装包后第二轮补修）。
                // 工作树（v0.10.2 需求16）：任务步骤的树——新会话进树里跑，已有会话也以它为准。
                let session = chat::send_message_as(
                    app.clone(),
                    state,
                    req.agent_id,
                    project_path,
                    session_id,
                    req.message,
                    model_override,
                    None,
                    "",
                    req.worktree_path.as_deref(),
                )
                .await
                .map_err(plain_error)?;
                // 新会话的第一轮只能带着显式模型发（会话还没建起来，没处可锁）。会话号出来了就把模型
                // 记到会话上：不记的话，发起时选的模型只管这一句，会话建起来以后输入框显示的、人后面
                // 在这个会话里说的话，都回到智能体的默认模型。
                if let Some(model) = lock_after_first_turn(explicit.as_ref(), &session.session_id) {
                    let _ = lock_model_to_session(session.session_id.clone(), model, true).await;
                    // 这条通道当场就拿到了真实会话号、已经记上了：留给事件门的那一份撤掉。
                    let _ = memo.take_model_to_lock(req.pending_key.as_deref().unwrap_or_default());
                }
                Ok(SendResult {
                    session_key: session.session_id,
                })
            },
        ))
    }

    fn steer(&self, session_key: String, message: String) -> BoxFut<()> {
        let app = self.app.clone();
        let key = live_key(&app, &self.memo, &session_key);
        Box::pin(async move {
            chat::steer_chat(app, key, message)
                .await
                .map_err(plain_error)
        })
    }

    fn abort(&self, session_key: String) -> BoxFut<()> {
        let app = self.app.clone();
        let key = live_key(&app, &self.memo, &session_key);
        Box::pin(async move {
            let outcome = chat::abort_chat(app, key).await.map_err(plain_error)?;
            if !outcome.process_found {
                // 进程表里没有这个会话：它可能已经退出，也可能还在启动（进程表要等
                // 发起返回才登记）。两种情况都没能通知它停下——如实报告。
                return Err("会话进程不在，没能通知它停下".to_string());
            }
            Ok(())
        })
    }

    /// 以进程表为准（v0.10.2 需求15 批次12）：临时键按真实会话号找（进程被回收后按真实会话号重拉过）；
    /// 进程表里没有这个会话 → `None`。
    fn turn_running(&self, session_key: String) -> BoxFut<Option<bool>> {
        let app = self.app.clone();
        let key = live_key(&app, &self.memo, &session_key);
        Box::pin(async move {
            let registered = app
                .try_state::<Mutex<chat::ChatState>>()
                .and_then(|state| {
                    state
                        .lock()
                        .ok()
                        .map(|chat| chat.processes.contains_key(&key))
                })
                .unwrap_or(false);
            let running = if registered {
                Some(turn_active(&app, &key))
            } else {
                None
            };
            Ok(running)
        })
    }

    fn resolve_approval(
        &self,
        session_key: String,
        request_key: String,
        approved: bool,
    ) -> BoxFut<()> {
        let app = self.app.clone();
        let key = live_key(&app, &self.memo, &session_key);
        Box::pin(async move {
            // 不写「始终允许」记忆：分派者或全托管的放行只对这一次请求生效。
            chat::resolve_chat_permission_inner(&app, key, request_key, approved, None)
                .await
                .map_err(plain_error)
        })
    }

    fn resolve_interaction(
        &self,
        session_key: String,
        request_key: String,
        value: InteractionValue,
    ) -> BoxFut<()> {
        let app = self.app.clone();
        let memo = self.memo.clone();
        let key = live_key(&app, &memo, &session_key);
        // 先按请求到达时的键找，再按进程表里的键找。
        let captured = self
            .memo
            .take_request(&session_key, &request_key)
            .or_else(|| self.memo.take_request(&key, &request_key))
            .unwrap_or(CapturedRequest {
                prompt: String::new(),
                options: Vec::new(),
                // 没记下请求信息：按最保守的通道处理（`respond_chat_interaction_inner`
                // 会判成需要另行发送）。
                origin: InteractionOrigin::default(),
            });
        Box::pin(async move {
            let selected = match &value {
                InteractionValue::Option(id) => vec![id.clone()],
                InteractionValue::Text(_) => Vec::new(),
            };
            let answer = wire_answer(&value, &captured.options);
            // 持久化用的问答块，与界面提交时的形状一致。
            let interaction = serde_json::json!({
                "request_id": request_key,
                "prompt": captured.prompt,
                "options": captured
                    .options
                    .iter()
                    .map(|option| serde_json::json!({
                        "option_id": option.id,
                        "label": option.label,
                        "description": option.description,
                    }))
                    .collect::<Vec<_>>(),
                "answer": answer,
                "selected_options": selected,
                "origin": captured.origin,
            });
            let outcome = chat::respond_chat_interaction_inner(
                &app,
                key.clone(),
                request_key.clone(),
                answer,
                Some(interaction),
                Some(captured.origin.clone()),
            )
            .await
            .map_err(plain_error)?;
            if outcome.delivery != "follow_up" {
                return Ok(());
            }
            // 这条通道做不到写回进行中的回合：与界面同一兜底——把答复作为一条消息
            // 送给执行者（回合还在就引导插话，否则另起一轮）。
            let reply = follow_up_reply(&value, &captured.options);
            if reply.trim().is_empty() {
                return Ok(());
            }
            if turn_active(&app, &key)
                && chat::steer_chat(app.clone(), key.clone(), reply.clone())
                    .await
                    .is_ok()
            {
                return Ok(());
            }
            let Some(profile) = memo.profile_of(&key) else {
                return Err(
                    "这条通道没法当场答复，也没找到这个会话的智能体，答复没能送达".to_string(),
                );
            };
            let state = app_state(&app)?;
            chat::send_message_as(
                app.clone(),
                state,
                profile.agent_id,
                memo.canonical_project(&profile.project_path),
                Some(key),
                reply,
                None,
                None,
                "",
                profile.worktree.as_deref(),
            )
            .await
            .map_err(plain_error)?;
            Ok(())
        })
    }
}

// ── 入站：事件门 ────────────────────────────────────────────────────────

fn approval_kind_name(kind: &ApprovalKind) -> &'static str {
    match kind {
        ApprovalKind::Command => "command",
        ApprovalKind::FileWrite => "file_write",
        ApprovalKind::Other => "other",
    }
}

fn turn_end(reason: &TurnEndReason) -> TurnEnd {
    match reason {
        TurnEndReason::Complete => TurnEnd::Complete,
        TurnEndReason::Aborted => TurnEnd::Aborted,
        TurnEndReason::Error => TurnEnd::Error,
        TurnEndReason::MaxTokens => TurnEnd::MaxTokens,
        TurnEndReason::Handled => TurnEnd::Handled,
    }
}

/// 审批请求里「哪个工具、要做什么」。各家运行时的载荷形状不同，逐一容忍：
/// 内置智能体给 `{tool, summary}`；ACP 给 `{toolCall: {title}, content: {type,
/// command}}`；codex 给原始请求参数（`command` / `reason` …）。
fn approval_tool_and_summary(payload: &serde_json::Value) -> (Option<String>, Option<String>) {
    let text = |value: Option<&serde_json::Value>| -> Option<String> {
        value
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| crate::command_center::truncate_chars(s, 300))
    };
    let tool = text(payload.get("tool"))
        .or_else(|| text(payload.pointer("/toolCall/title")))
        .or_else(|| text(payload.pointer("/toolCall/kind")))
        .or_else(|| text(payload.pointer("/content/type")));
    let summary = text(payload.get("summary"))
        .or_else(|| text(payload.get("command")))
        .or_else(|| text(payload.pointer("/content/command")))
        .or_else(|| text(payload.pointer("/content/path")))
        .or_else(|| text(payload.get("reason")));
    (tool, summary)
}

/// 一条归一化事件 → 引擎的事件。顺手把后面要用的事实记进备忘（工具名、提问
/// 的答复信息）。不会失败、不会 panic。
fn to_tap(event: &NormalizedEvent, memo: &Memo, session_key: &str) -> TapEvent {
    match event {
        NormalizedEvent::TextDelta { delta } => TapEvent::Text {
            delta: delta.clone(),
        },
        NormalizedEvent::Message { content } => {
            let text = content
                .iter()
                .filter_map(|block| match block {
                    ContentBlock::Text { text } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n");
            // 归一化事件不带角色；带内容块的消息只有模型说的那种。
            TapEvent::Message {
                role: "assistant".to_string(),
                text,
            }
        }
        NormalizedEvent::ToolUseStart { call_id, tool, .. } => {
            memo.remember_tool(call_id, tool);
            TapEvent::ToolStart { name: tool.clone() }
        }
        NormalizedEvent::ToolUseResult { call_id, .. } => TapEvent::ToolEnd {
            name: memo.tool_of(call_id).unwrap_or_default(),
        },
        NormalizedEvent::ToolUseProgress { call_id, .. } => TapEvent::ToolProgress {
            name: memo.tool_of(call_id).unwrap_or_default(),
        },
        NormalizedEvent::Thinking { .. } => TapEvent::Thinking,
        NormalizedEvent::UserMessage { .. } => TapEvent::UserMessage,
        NormalizedEvent::SessionResolved { session_id } => TapEvent::SessionResolved {
            native_id: session_id.clone(),
        },
        NormalizedEvent::TurnComplete { reason, .. } => TapEvent::TurnComplete {
            end: turn_end(reason),
        },
        NormalizedEvent::Error {
            message,
            recoverable,
        } => TapEvent::Error {
            message: message.clone(),
            recoverable: *recoverable,
        },
        NormalizedEvent::ApprovalRequest {
            request_id,
            approval_kind,
            payload,
        } => {
            let (tool, summary) = approval_tool_and_summary(payload);
            TapEvent::ApprovalRequest {
                request_key: request_id.clone(),
                approval_kind: approval_kind_name(approval_kind).to_string(),
                tool,
                summary,
                payload: payload.clone(),
            }
        }
        NormalizedEvent::InteractionRequest {
            request_id,
            prompt,
            options,
            allow_multiple,
            allow_custom_text,
            origin,
            ..
        } => {
            let options: Vec<TapOption> = options
                .iter()
                .map(|option| TapOption {
                    id: option.option_id.clone(),
                    label: option.label.clone(),
                    description: option.description.clone(),
                })
                .collect();
            memo.remember_request(
                session_key,
                request_id,
                CapturedRequest {
                    prompt: prompt.clone(),
                    options: options.clone(),
                    origin: origin.clone(),
                },
            );
            TapEvent::InteractionRequest {
                request_key: request_id.clone(),
                prompt: prompt.clone(),
                options,
                allow_multiple: *allow_multiple,
                allow_custom_text: *allow_custom_text,
                // 运行时的原始请求内容（整条事件），只给分派者看。
                payload: serde_json::to_value(event).unwrap_or(serde_json::Value::Null),
            }
        }
        // 其余事件（思考档位、压缩状态、子智能体派发、原始事件…）引擎不关心。
        _ => TapEvent::Other,
    }
}

/// 执行者会话第一次解析出真实会话号时，给它起个好认的名字（会话列表里一眼
/// 看得出是哪个步骤）。自定义名字在界面上优先于自动生成的标题；只在「新会话
/// 首次解析」这一刻写一次——进程被回收后按真实会话号重拉不会再触发，用户之后
/// 自己改的名字不会被覆盖。失败只记日志。
fn name_step_session(svc: Arc<CommandCenterService>, pending_key: String, native_id: String) {
    tauri::async_runtime::spawn_blocking(move || {
        // 只有执行者会话才起名（分派者会话是隐藏的，`step_for_session` 查不到）。
        let Ok(Some(info)) = svc.step_for_session(&pending_key) else {
            return;
        };
        let name = format!("任务步骤：{}", info.step_title);
        if let Err(error) = crate::hub::rename_session(native_id.clone(), name) {
            log::warn!("[command-center] 没能给会话 {native_id} 起名字：{error}");
        }
    });
}

/// 发起没成：留给事件门的那份模型当场取走（评审遗留第 8 条）。这个临时键不会再有会话
/// 解析出来，备忘不清的话它一直留到进程退出，每失败一次多一条。发起成功（哪怕返回的
/// 还是临时键）不取——真实会话号解析出来那一刻由 [`lock_remembered_model`] 取走；发起
/// 的超时放弃（future 被丢弃，说不准那一轮在不在）也走不到这里，同样留给事件门。
async fn reclaim_remembered_model_on_failure(
    memo: Memo,
    pending_key: String,
    launch: impl Future<Output = Result<SendResult, String>>,
) -> Result<SendResult, String> {
    match launch.await {
        Ok(sent) => Ok(sent),
        Err(error) => {
            let _ = memo.take_model_to_lock(&pending_key);
            Err(error)
        }
    }
}

/// 新会话第一轮带着显式模型发的：真实会话号一解析出来，就把模型记到会话上（和人在这个会话里选过一次
/// 模型一样）。不记的话发起时选的模型只管第一句——会话建起来以后输入框显示的、人后面在这个会话里
/// 说的话，都回到智能体的默认模型（2026-12-14 公司体验反馈第 4 条）。`send` 返回时拿到的还是临时键，
/// 记不上；所以由事件门在看到 `SessionResolved` 的这一刻来做。写一个小文件：丢给阻塞线程池。
fn lock_remembered_model(memo: Memo, pending_key: &str, native_id: &str) {
    let Some((provider, model)) = memo.take_model_to_lock(pending_key) else {
        return;
    };
    let session_id = native_id.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(error) = crate::session_models::set_session_model(&session_id, &provider, &model)
        {
            log::warn!("[command-center] 没能把模型记到会话 {session_id} 上：{error}");
        }
    });
}

/// 装进 `acp_runtime` 事件门的闭包。在连接循环的事件通路上被同步调用：只改
/// 内存、不做 IO、不阻塞、不 panic（起名那一步丢给阻塞线程池）。
pub(crate) fn command_center_gate(svc: Arc<CommandCenterService>, memo: Memo) -> EventGate {
    Arc::new(move |events: &[NormalizedEvent], session_key: &str| {
        // v0.10.2 需求15 批次02：运行时自己中止了滞留的一轮——先把「系统停的」标记打上（只改内存，
        // 在册的步骤回合才记得上），这个事件只给门上的消费者看，摘下不发往界面。标记必须先于
        // 同一批里的回合结束送到，收场才分得清是谁停的。
        let events: std::borrow::Cow<'_, [NormalizedEvent]> = if events
            .iter()
            .any(|event| matches!(event, NormalizedEvent::RuntimeTurnAbort { .. }))
        {
            for event in events.iter() {
                if let NormalizedEvent::RuntimeTurnAbort { reason, resent } = event {
                    svc.note_runtime_abort(session_key, reason, *resent);
                }
            }
            std::borrow::Cow::Owned(
                events
                    .iter()
                    .filter(|event| !matches!(event, NormalizedEvent::RuntimeTurnAbort { .. }))
                    .cloned()
                    .collect(),
            )
        } else {
            std::borrow::Cow::Borrowed(events)
        };
        // 不在册的会话（用户自己的会话）：零成本放行。
        if !svc.is_tracked(session_key) {
            // v0.10.0 公司实测反馈第 9 条：不在册的会话上出现了新的用户消息。它可能是
            // 某个已停下步骤（已打断 / 失败 / 受阻）的会话——人在会话页里发了话，就是让
            // 这一步继续。这里只登记（每轮一条用户消息、一次内存操作），查档案留给巡检。
            if events
                .iter()
                .any(|event| matches!(event, NormalizedEvent::UserMessage { .. }))
            {
                svc.note_user_message(session_key);
            }
            return events.into_owned();
        }
        let taps: Vec<TapEvent> = events
            .iter()
            .map(|event| to_tap(event, &memo, session_key))
            .collect();
        // 引擎正问着分派者（出方案 / 复核 / 处置）：复核 / 处置那一轮是引擎和分派者之间的事，中间事件不给人看
        // ——事件照常交给引擎（它等着回音），但不发往界面；只有主会话把事带到你面前的提问卡、和出过卡那一轮的
        // 收场例外（v0.10.3 需求2 批次06，口径在 `EngineTurnView::event_reaches_ui`）。出方案那一轮发思考与工具、
        // 只扣文字（同上）。人在会话页里和分派者说话的轮次照常放行（v0.10.0 公司实测反馈轮装包后第二轮反馈）。
        // 要在交给引擎**之前**判：引擎收到回合结束就把「在等回音」撤了。这一轮出没出过卡也在之前看：
        // 引擎收到收场可能当场换新一轮的追踪（人在会话里排着的话），那时再问就问的是新一轮了；同一批里
        // 刚出的卡也算「出过」。
        let engine_view = svc.engine_turn_view(session_key);
        let asked = svc.lead_turn_asked(session_key)
            || taps
                .iter()
                .any(|tap| matches!(tap, TapEvent::InteractionRequest { .. }));
        // 出方案的轮次头一批事件（收场的那一批不算）：最前面给界面加一条「正在出方案」的阶段分隔线。
        // 分派者不出思考、不调工具时，方案出来之前会话页上什么都没有。分隔线只在直播期间存在——
        // 前端把回合提交进消息列表时会去掉它。
        let announcement = match engine_view {
            EngineTurnView::PlanVisible
                if !events
                    .iter()
                    .any(|event| matches!(event, NormalizedEvent::TurnComplete { .. })) =>
            {
                svc.take_plan_turn_announcement(session_key)
            }
            _ => None,
        };
        let kept = svc.on_events(session_key, taps.clone());
        // 出方案轮次超时之后头一批过门的事件（v0.10.1 需求4 L3）：最前面换一条「已不再等待」的分隔线。
        let retitle = match engine_view {
            EngineTurnView::PlanVisible => svc.take_plan_turn_retitle(session_key),
            _ => None,
        };
        // 引擎只可能摘掉两类请求事件，放行的顺序不变：对回原事件的序号，发往
        // 界面的仍是运行时产出的那一份（不经序列化往返）。
        let out: Vec<NormalizedEvent> = if kept.len() == taps.len() {
            events.to_vec()
        } else {
            let mut out = Vec::with_capacity(events.len());
            let mut next = 0;
            for (event, tap) in events.iter().zip(taps.iter()) {
                if kept.get(next) == Some(tap) {
                    next += 1;
                    out.push(event.clone());
                }
            }
            out
        };
        // v0.10.0 装包后第七轮反馈第 2 条（用户：「一开始分配阶段用户啥也看不到，应该在会话页面直接
        // 流式输出」）：出方案的轮次，思考、工具、回合起落照常发界面；文字是写给引擎的方案（JSON），
        // 不发——方案落了地会以卡片出现在会话里。其余引擎轮次只发主会话的提问卡和出过卡那一轮的收场
        // （v0.10.3 需求2 批次06：以前这里整轮 `Vec::new()`，卡到不了界面）。口径单一来源：
        // `EngineTurnView::event_reaches_ui`，这里不另写分支。
        let out: Vec<NormalizedEvent> = out
            .into_iter()
            .filter(|event| engine_view.event_reaches_ui(asked, event))
            .collect();
        let mut out = out;
        if let Some(event) = retitle {
            out.insert(0, event);
        }
        if let Some(event) = announcement {
            out.insert(0, event);
        }
        for event in events.iter() {
            match event {
                // 新会话首次解析：之前用的临时键，现在有了真实会话号。
                NormalizedEvent::SessionResolved { session_id }
                    if session_id != session_key && is_transient_session_id(session_key) =>
                {
                    memo.on_resolved(session_key, session_id);
                    name_step_session(svc.clone(), session_key.to_string(), session_id.clone());
                    lock_remembered_model(memo.clone(), session_key, session_id);
                }
                NormalizedEvent::TurnComplete { .. } => memo.forget_requests(session_key),
                _ => {}
            }
        }
        out
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::normalized::InteractionOption;
    use crate::command_center::{
        CreateTaskRequest, KnownProject, SendResult, StepStatus, Store, TaskEvent, TaskStatus,
        TurnLauncher,
    };
    use std::time::{Duration, Instant};

    /// 新会话的第一轮带着显式模型发：会话号解析出来以后要把模型记到会话上——不记的话，发起时
    /// 选的模型只管第一句，之后输入框显示的、人后面说的话都回到智能体的默认模型。
    /// 已有会话的两种发送前就锁过，不重复记；会话号还是临时键的无处可记。
    #[test]
    fn a_new_session_remembers_the_model_its_first_turn_ran_with() {
        let pair = ("provider-x".to_string(), "model-x".to_string());
        assert_eq!(
            lock_after_first_turn(Some(&pair), "01a2b-3c4d"),
            Some(pair.clone())
        );
        assert_eq!(
            lock_after_first_turn(Some(&pair), "pending-1797"),
            None,
            "会话号还是临时键：无处可记"
        );
        assert_eq!(
            lock_after_first_turn(None, "01a2b-3c4d"),
            None,
            "没带显式模型（默认模型，或发送前已锁到会话上）：没什么可补"
        );
    }

    /// 发起没成（`send` 的错误路径）：留给事件门的那份模型当场取走，备忘里不留（评审遗留
    /// 第 8 条——以前只有成功路径取走，第一句没发出去的那条一直留到进程退出）。
    #[tokio::test]
    async fn a_failed_launch_takes_back_the_model_left_for_the_gate() {
        let memo = Memo::default();
        let pair = ("provider-x".to_string(), "model-x".to_string());
        memo.remember_model_to_lock("pending-8", pair.clone());
        let failed = reclaim_remembered_model_on_failure(
            memo.clone(),
            "pending-8".to_string(),
            std::future::ready(Err("没能把这句话发给主智能体".to_string())),
        )
        .await;
        assert!(failed.is_err());
        assert_eq!(
            memo.take_model_to_lock("pending-8"),
            None,
            "发起失败后备忘里没有它"
        );

        // 发起成功、返回的还是临时键：那份仍留给事件门（真实会话号解析出来那一刻取走）。
        memo.remember_model_to_lock("pending-9", pair);
        let ok = reclaim_remembered_model_on_failure(
            memo.clone(),
            "pending-9".to_string(),
            std::future::ready(Ok(SendResult {
                session_key: "pending-9".to_string(),
            })),
        )
        .await;
        assert!(ok.is_ok());
        assert!(
            memo.take_model_to_lock("pending-9").is_some(),
            "成功路径的那份还留给事件门"
        );
    }

    /// 新会话第一轮带着显式模型发的：`send` 返回时拿到的还是临时键，记不上；真实会话号解析出来
    /// （事件门看到 SessionResolved）那一刻才记到会话上，而且只记一次。12-15 开发实例上抓到：只靠
    /// `send` 返回值那一条，发起时选 glm-5.3、进会话后输入框还是 flash。
    #[test]
    fn a_new_session_gets_its_first_turn_model_once_the_real_id_resolves() {
        // 会话模型记在 hub 目录下的文件里：跟着持锁（见 locking_respects_a_model_the_user_picked_in_the_session）。
        let _env_guard = crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let real = "cc-launcher-test-resolve-lock-session";
        crate::session_models::set_session_model(real, "", "").unwrap();
        let memo = Memo::default();
        let pair = ("provider-x".to_string(), "model-x".to_string());
        memo.remember_model_to_lock("pending-1797", pair.clone());

        // 临时键这一刻问不到（会话号还没解析出来）。
        assert_eq!(crate::session_models::get_session_model(real), None);
        lock_remembered_model(memo.clone(), "pending-1797", real);
        let mut got = crate::session_models::get_session_model(real);
        for _ in 0..200 {
            if got.is_some() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
            got = crate::session_models::get_session_model(real);
        }
        assert_eq!(got, Some(pair), "真实会话号一出来，模型就记在它上面");
        // 一次性：同一份记录不会有第二次，后来人在会话里手选的模型不被覆盖。
        crate::session_models::set_session_model(real, "provider-u", "model-u").unwrap();
        lock_remembered_model(memo.clone(), "pending-1797", real);
        assert_eq!(memo.take_model_to_lock("pending-1797"), None);
        std::thread::sleep(std::time::Duration::from_millis(200));
        assert_eq!(
            crate::session_models::get_session_model(real),
            Some(("provider-u".to_string(), "model-u".to_string()))
        );
        let _ = crate::session_models::set_session_model(real, "", "");
    }

    const DISPATCHER: &str = "dispatcher-agent";
    const EXECUTOR: &str = "executor-agent";
    const PROJECT: &str = "D:/work/alpha";

    fn text(delta: &str) -> NormalizedEvent {
        NormalizedEvent::TextDelta {
            delta: delta.to_string(),
        }
    }

    fn complete() -> NormalizedEvent {
        NormalizedEvent::TurnComplete {
            reason: TurnEndReason::Complete,
            usage: None,
        }
    }

    fn approval(request_id: &str) -> NormalizedEvent {
        NormalizedEvent::ApprovalRequest {
            request_id: request_id.to_string(),
            approval_kind: ApprovalKind::Command,
            payload: serde_json::json!({ "tool": "bash", "summary": "运行测试" }),
        }
    }

    fn question(request_id: &str) -> NormalizedEvent {
        NormalizedEvent::InteractionRequest {
            request_id: request_id.to_string(),
            prompt: "用哪个方案？".to_string(),
            options: vec![InteractionOption {
                option_id: "a".to_string(),
                label: "方案甲".to_string(),
                description: None,
            }],
            allow_multiple: false,
            allow_custom_text: true,
            required: true,
            transport: crate::agent::normalized::InteractionTransport::PiRpc,
            origin: InteractionOrigin::ExtensionUi,
            delivery_hint: crate::agent::normalized::InteractionDeliveryHint::MidTurn,
            correlation: None,
        }
    }

    fn tool_start(call_id: &str) -> NormalizedEvent {
        NormalizedEvent::ToolUseStart {
            call_id: call_id.to_string(),
            tool: "bash".to_string(),
            input: serde_json::Value::Null,
            view: None,
        }
    }

    fn kinds(events: &[NormalizedEvent]) -> Vec<&'static str> {
        events.iter().map(NormalizedEvent::event_type).collect()
    }

    /// 运行时自己停掉一轮时发的标记事件只给门上的指挥台看：门把它摘下、不发往界面——
    /// 普通会话（不在册）也一样，前端的事件管线不该见到它（v0.10.2 需求15 批次02）。
    #[test]
    fn the_gate_consumes_runtime_abort_markers() {
        struct PlainLauncher;
        impl TurnLauncher for PlainLauncher {
            fn send(&self, _req: SendRequest) -> BoxFut<SendResult> {
                Box::pin(async {
                    Ok(SendResult {
                        session_key: String::new(),
                    })
                })
            }
            fn set_launch_thinking_level(&self, _pending_key: &str, _level: Option<&str>) {}
            fn steer(&self, _session_key: String, _message: String) -> BoxFut<()> {
                Box::pin(async { Ok(()) })
            }
            fn abort(&self, _session_key: String) -> BoxFut<()> {
                Box::pin(async { Ok(()) })
            }
            fn resolve_approval(
                &self,
                _session_key: String,
                _request_key: String,
                _approved: bool,
            ) -> BoxFut<()> {
                Box::pin(async { Ok(()) })
            }
            fn resolve_interaction(
                &self,
                _session_key: String,
                _request_key: String,
                _value: InteractionValue,
            ) -> BoxFut<()> {
                Box::pin(async { Ok(()) })
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().join("command-center.db")).unwrap();
        let svc = CommandCenterService::new(
            store,
            Arc::new(PlainLauncher),
            Arc::new(|_event: &TaskEvent| {}),
            Arc::new(|_task_id: &str| {}),
            dir.path().to_path_buf(),
        );
        let gate = command_center_gate(svc.clone(), Memo::default());
        let batch = vec![
            NormalizedEvent::RuntimeTurnAbort {
                reason: "智能体仍在执行上一任务，系统把滞留的那一轮停掉了".to_string(),
                resent: false,
            },
            text("还在跑"),
            NormalizedEvent::TurnComplete {
                reason: TurnEndReason::Aborted,
                usage: None,
            },
        ];
        let passed = gate(&batch, "user-session");
        assert_eq!(kinds(&passed), ["text_delta", "turn_complete"]);
    }

    /// 反复让出执行权直到条件成立；超时判失败而不是永远挂着。
    async fn until(mut cond: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            if cond() {
                return;
            }
            assert!(Instant::now() < deadline, "等了 20 秒条件仍不成立");
            tokio::task::yield_now().await;
        }
    }

    // ── 纯函数 ──────────────────────────────────────────────────────────

    #[test]
    fn runtime_errors_are_put_into_plain_words() {
        assert_eq!(
            plain_error("Agent not found: ghost".to_string()),
            "找不到这个智能体"
        );
        assert_eq!(
            plain_error("ACP connection closed".to_string()),
            "会话连接已断开"
        );
        // 结构化前缀只给界面判断用，不进时间线。
        assert_eq!(
            plain_error("[no_active_session] 会话连接已不在，请重新打开会话后再试".to_string()),
            "会话连接已不在，请重新打开会话后再试"
        );
        // 引擎自己的中文说明原样保留。
        assert_eq!(
            plain_error(" 智能体引擎启动超时 ".to_string()),
            "智能体引擎启动超时"
        );
    }

    #[test]
    fn answers_use_the_option_label_like_the_gui_does() {
        let options = vec![TapOption {
            id: "a".into(),
            label: "方案甲".into(),
            description: None,
        }];
        assert_eq!(
            wire_answer(&InteractionValue::Option("a".into()), &options),
            "方案甲"
        );
        assert_eq!(
            wire_answer(&InteractionValue::Option("zz".into()), &options),
            "zz",
            "清单里没有的选项回传原 id"
        );
        assert_eq!(
            wire_answer(&InteractionValue::Text("就这样".into()), &options),
            "就这样"
        );
        assert_eq!(
            follow_up_reply(&InteractionValue::Option("a".into()), &options),
            "我的选择：\n- 方案甲"
        );
        assert_eq!(
            follow_up_reply(&InteractionValue::Text(" 简单点 ".into()), &options),
            "补充说明：简单点"
        );
    }

    /// D4 契约：内置智能体的审批请求走**真实那条路**造出来——pi 运行时把扩展的
    /// confirm 转成归一化事件（`tool_approval_event`），接入层再把它转成交给引擎的
    /// 事件（`to_tap`）——再交给风险分级。请求里没有 path 字段，摘要是扩展挑的那个
    /// 值（写文件工具就是目标路径）。此前夹具自带 `path`，和真实形状漂移，线上全
    /// 托管就这样放行了往项目外写文件（CR-5）。
    #[test]
    fn the_builtin_agents_real_request_shape_reaches_the_risk_classifier() {
        use crate::command_center::model::REQUEST_KIND_APPROVAL;
        use crate::command_center::risk::{classify_risk, Risk, OUTSIDE_PROJECT};
        use crate::pi_rpc_runtime::tool_approval_event;

        let root = "C:\\Users\\u\\proj";
        let through_the_real_path = |tool: &str, summary: &str| {
            let event = tool_approval_event("req-1".into(), tool, summary, "full-approve");
            let TapEvent::ApprovalRequest {
                approval_kind,
                tool: tapped_tool,
                summary: tapped_summary,
                payload,
                ..
            } = to_tap(&event, &Memo::default(), "pending-contract")
            else {
                panic!("审批事件应该还是审批事件");
            };
            // 线上形状：没有 path 字段，摘要原样带到引擎。
            assert_eq!(
                payload,
                serde_json::json!({
                    "tool": tool,
                    "summary": summary,
                    "mode": "full-approve",
                    "origin": "jishu-tool-approval",
                })
            );
            assert_eq!(tapped_tool.as_deref(), Some(tool));
            assert_eq!(tapped_summary.as_deref(), Some(summary));
            let risk = classify_risk(
                REQUEST_KIND_APPROVAL,
                Some(&approval_kind),
                tapped_tool.as_deref(),
                tapped_summary.as_deref(),
                &payload,
                root,
            );
            (approval_kind, risk)
        };

        // 审批类型的线上写法：write / edit 是 file_write，bash 是 command。
        assert_eq!(
            through_the_real_path("write", "C:\\Users\\u\\proj\\a.txt").0,
            "file_write"
        );
        assert_eq!(through_the_real_path("edit", "src/lib.rs").0, "file_write");
        assert_eq!(through_the_real_path("bash", "cargo test").0, "command");

        // 分级结论：往项目外写 → 高风险；项目内 / 普通命令 → 普通。
        assert_eq!(
            through_the_real_path("write", "C:\\Users\\u\\elsewhere\\x.txt").1,
            (Risk::High, Some(OUTSIDE_PROJECT))
        );
        assert_eq!(
            through_the_real_path("edit", "../beta/x.md").1,
            (Risk::High, Some(OUTSIDE_PROJECT))
        );
        assert_eq!(
            through_the_real_path("bash", "echo done > C:/elsewhere/x.txt").1,
            (Risk::High, Some(OUTSIDE_PROJECT))
        );
        assert_eq!(
            through_the_real_path("write", "C:\\Users\\u\\proj\\a.txt").1,
            (Risk::Normal, None)
        );
        assert_eq!(
            through_the_real_path("bash", "cargo test").1,
            (Risk::Normal, None)
        );
    }

    #[test]
    fn approval_tool_and_summary_are_read_from_every_transport_shape() {
        // 内置智能体（jishu-tool-approval 扩展）。
        assert_eq!(
            approval_tool_and_summary(&serde_json::json!({
                "tool": "bash", "summary": "运行测试", "mode": "full"
            })),
            (Some("bash".to_string()), Some("运行测试".to_string()))
        );
        // ACP：工具名在 toolCall.title，内容在 content。
        assert_eq!(
            approval_tool_and_summary(&serde_json::json!({
                "sessionId": "s",
                "toolCall": { "toolCallId": "c", "title": "Run: npm test" },
                "content": { "type": "command", "command": "npm test" }
            })),
            (
                Some("Run: npm test".to_string()),
                Some("npm test".to_string())
            )
        );
        // codex：原始请求参数。
        assert_eq!(
            approval_tool_and_summary(&serde_json::json!({
                "itemId": "i", "command": "cargo build", "reason": "build the project"
            })),
            (None, Some("cargo build".to_string()))
        );
        // 很长的说明只留前一段。
        let long = "x".repeat(1000);
        let (_, summary) = approval_tool_and_summary(&serde_json::json!({ "summary": long }));
        assert!(summary.unwrap().chars().count() <= 300);
    }

    #[test]
    fn events_are_converted_and_tool_names_are_remembered() {
        let memo = Memo::default();
        assert_eq!(
            to_tap(&tool_start("c1"), &memo, "pending-1"),
            TapEvent::ToolStart {
                name: "bash".to_string()
            }
        );
        let end = NormalizedEvent::ToolUseResult {
            call_id: "c1".into(),
            output: serde_json::Value::Null,
            is_error: false,
            details: None,
        };
        assert_eq!(
            to_tap(&end, &memo, "pending-1"),
            TapEvent::ToolEnd {
                name: "bash".to_string()
            }
        );
        let progress = NormalizedEvent::ToolUseProgress {
            call_id: "c1".into(),
            partial_output: "compiling".into(),
        };
        assert_eq!(
            to_tap(&progress, &memo, "pending-1"),
            TapEvent::ToolProgress {
                name: "bash".to_string()
            }
        );
        assert_eq!(
            to_tap(&approval("r1"), &memo, "pending-1"),
            TapEvent::ApprovalRequest {
                request_key: "r1".into(),
                approval_kind: "command".to_string(),
                tool: Some("bash".into()),
                summary: Some("运行测试".into()),
                payload: serde_json::json!({ "tool": "bash", "summary": "运行测试" }),
            }
        );
        let tap = to_tap(&question("q1"), &memo, "pending-1");
        match &tap {
            TapEvent::InteractionRequest {
                request_key,
                prompt,
                options,
                allow_custom_text,
                payload,
                ..
            } => {
                assert_eq!(request_key, "q1");
                assert_eq!(prompt, "用哪个方案？");
                assert_eq!(options[0].id, "a");
                assert_eq!(options[0].label, "方案甲");
                assert!(*allow_custom_text);
                // 原始请求内容是整条事件（分派者要看通道与选项）。
                assert_eq!(payload["kind"], "interaction_request");
                assert_eq!(payload["origin"], "extension_ui");
            }
            other => panic!("应是提问事件：{other:?}"),
        }
        // 答复要用的信息记进了备忘。
        let captured = memo.take_request("pending-1", "q1").expect("记下提问");
        assert_eq!(captured.options[0].label, "方案甲");
        assert_eq!(captured.origin, InteractionOrigin::ExtensionUi);
        // 其余事件引擎不关心。
        assert_eq!(
            to_tap(
                &NormalizedEvent::CompactionStatus {
                    active: true,
                    reason: "auto".into()
                },
                &memo,
                "pending-1"
            ),
            TapEvent::Other
        );
    }

    /// 分派者的模型：新会话（临时键）显式下发；已有会话锁到会话上（否则空闲后
    /// 每次发送都会被 `send_message` 的漂移检测判成配置变了而重启进程）。
    #[test]
    fn dispatcher_model_is_explicit_for_new_sessions_and_locked_for_existing_ones() {
        let pair = ("provider-x".to_string(), "model-x".to_string());
        // 没给模型 / 只给一半 / 空白：不指定。
        assert_eq!(
            model_delivery(None, None, None, false),
            ModelDelivery::Default
        );
        assert_eq!(
            model_delivery(Some("pending-1"), Some("provider-x"), None, false),
            ModelDelivery::Default
        );
        assert_eq!(
            model_delivery(Some("pending-1"), Some("  "), Some("model-x"), false),
            ModelDelivery::Default
        );
        // 新会话：显式覆盖（首尾空白去掉）。
        assert_eq!(
            model_delivery(None, Some("provider-x"), Some(" model-x "), false),
            ModelDelivery::Explicit(pair.clone())
        );
        assert_eq!(
            model_delivery(
                Some("pending-1"),
                Some("provider-x"),
                Some("model-x"),
                false
            ),
            ModelDelivery::Explicit(pair.clone())
        );
        // 已有会话（真实会话号）：锁到会话上。
        assert_eq!(
            model_delivery(Some("native-1"), Some("provider-x"), Some("model-x"), false),
            ModelDelivery::LockToSession {
                session_id: "native-1".to_string(),
                model: pair,
            }
        );
    }

    #[test]
    fn memo_keeps_aliases_profiles_and_canonical_project_paths() {
        // 清单里的路径是 Windows 写法；方案里可能写成正斜杠、大小写不同。
        const CANONICAL: &str = r"D:\work\alpha";
        let memo = Memo::default();
        memo.remember_send("pending-1", EXECUTOR, CANONICAL, None);
        memo.on_resolved("pending-1", "native-1");
        assert_eq!(memo.native_id("pending-1"), "native-1");
        assert_eq!(memo.native_id("native-1"), "native-1");
        assert_eq!(memo.native_id("unknown"), "unknown");
        let profile = memo
            .profile_of("native-1")
            .expect("真实会话号沿用同一份档案");
        assert_eq!(profile.agent_id, EXECUTOR);
        assert!(memo.profile_of("nobody").is_none());

        memo.set_projects(vec![CANONICAL.to_string()]);
        assert_eq!(memo.canonical_project("d:/work/alpha"), CANONICAL);
        assert_eq!(
            memo.canonical_project("D:/elsewhere"),
            "D:/elsewhere",
            "不在清单里的路径原样返回"
        );
    }

    // ── 事件门 × 引擎：只走公开接口的整链 ───────────────────────────────

    /// 假的会话入口：`send` 被调用时（引擎已登记会话键）立刻经事件门喂一批事件
    /// 回来——模拟进程一起来就发事件，早于「发起」返回。
    struct GateLauncher {
        gate: Mutex<Option<EventGate>>,
        memo: Mutex<Option<Memo>>,
        /// 执行者那批过门后继续发往界面的事件类型。
        gui_batch: Mutex<Vec<&'static str>>,
        /// 答复提问时备忘里有没有请求信息。
        interaction_capture: Mutex<Vec<bool>>,
        /// 执行者会话的键（按发起先后）。
        executor_keys: Mutex<Vec<String>>,
    }

    impl TurnLauncher for GateLauncher {
        fn send(&self, req: SendRequest) -> BoxFut<SendResult> {
            let key = req
                .pending_key
                .clone()
                .or_else(|| req.session_id.clone())
                .unwrap_or_default();
            if req.agent_id == EXECUTOR {
                self.executor_keys
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .push(key.clone());
            }
            let gate = self.gate.lock().unwrap_or_else(|e| e.into_inner()).clone();
            if let (Some(gate), Some(pending)) = (gate.clone(), req.pending_key.clone()) {
                if req.agent_id == DISPATCHER {
                    let plan = format!(
                        r#"{{"title": "干活", "steps": [{{"id": "s1", "title": "干活", "instruction": "做", "project": "{PROJECT}", "depends_on": []}}]}}"#
                    );
                    let kept = gate(&[text(&plan), complete()], &pending);
                    // 出方案的那一轮：写给引擎的文字（方案）不发给界面，回合结束照发（v0.10.0 装包后
                    // 第七轮反馈第 2 条）；引擎自己照常收到回音（方案落地见下面的断言）。
                    assert_eq!(kinds(&kept), vec!["turn_complete"], "只留回合结束");
                } else {
                    let events = vec![
                        tool_start("c1"),
                        approval("r1"),
                        text("接口写好了"),
                        question("q1"),
                    ];
                    let kept = gate(&events, &pending);
                    *self.gui_batch.lock().unwrap_or_else(|e| e.into_inner()) = kinds(&kept);
                }
            }
            // 续话那几轮（没有 pending_key，比如「被系统中止后请分派者处置」）：出方案那种自动答
            // 盖不到，按提示词认出来各自答一句，不然这一轮永远等不到回音。处置轮开头那句和
            // `command_center/tests/support.rs` 的 HANDLE_PROMPT_PREFIX 是同一个（那边的模块不外露）。
            if req.agent_id == DISPATCHER && req.pending_key.is_none() {
                if let Some(gate) = gate {
                    const HANDLE_PREFIX: &str = "你是任务分派者。一个步骤出了状况";
                    let close = crate::agent::internal_prompts::LEAD_TURN_CLOSE;
                    let body = match req.message.find(close) {
                        Some(end) => req.message[end + close.len()..].trim_start_matches('\n'),
                        None => req.message.as_str(),
                    };
                    if body.starts_with(HANDLE_PREFIX) {
                        // 处置轮：交给人（用例只想走完这一轮，不考它的裁决）。
                        let reply = r#"{"action": "escalate", "reason": "（测试：交给人）"}"#;
                        let kept = gate(&[text(reply), complete()], &key);
                        assert_eq!(kinds(&kept), Vec::<&str>::new(), "处置轮不给界面看");
                    }
                }
            }
            Box::pin(async move { Ok(SendResult { session_key: key }) })
        }

        fn steer(&self, _session_key: String, _message: String) -> BoxFut<()> {
            Box::pin(async { Ok(()) })
        }

        // 这里的用例不经过「在会话里发起」，档位交接收下即弃。
        fn set_launch_thinking_level(&self, _pending_key: &str, _level: Option<&str>) {}

        fn abort(&self, _session_key: String) -> BoxFut<()> {
            Box::pin(async { Ok(()) })
        }

        fn resolve_approval(
            &self,
            _session_key: String,
            _request_key: String,
            _approved: bool,
        ) -> BoxFut<()> {
            Box::pin(async { Ok(()) })
        }

        fn resolve_interaction(
            &self,
            session_key: String,
            request_key: String,
            _value: InteractionValue,
        ) -> BoxFut<()> {
            let memo = self.memo.lock().unwrap_or_else(|e| e.into_inner()).clone();
            let captured = memo
                .as_ref()
                .and_then(|memo| memo.take_request(&session_key, &request_key))
                .is_some();
            self.interaction_capture
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(captured);
            Box::pin(async { Ok(()) })
        }
    }

    fn request() -> CreateTaskRequest {
        CreateTaskRequest {
            goal: "把活干完".to_string(),
            acceptance: None,
            project_scope: vec![],
            tier: crate::command_center::Tier::FullAuto,
            dispatcher_agent_id: DISPATCHER.to_string(),
            dispatcher_provider: None,
            dispatcher_model: None,
            executor_agent_id: Some(EXECUTOR.to_string()),
            executor_provider: None,
            executor_model: None,
            executor_mode: crate::command_center::ExecutorMode::Unified,
            worktree_mode: false,
            // 这个用例测的是默认的确认门：不勾「自动执行」。
            auto_run: false,
            known_projects: vec![KnownProject {
                path: PROJECT.to_string(),
                name: "alpha".to_string(),
            }],
            known_agents: vec![EXECUTOR.to_string()],
        }
    }

    #[tokio::test]
    async fn gate_hands_executor_requests_to_the_engine_and_passes_the_rest_to_the_gui() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().join("command-center.db")).unwrap();
        let launcher = Arc::new(GateLauncher {
            gate: Mutex::new(None),
            memo: Mutex::new(None),
            gui_batch: Mutex::new(Vec::new()),
            interaction_capture: Mutex::new(Vec::new()),
            executor_keys: Mutex::new(Vec::new()),
        });
        let svc = CommandCenterService::new(
            store,
            launcher.clone(),
            Arc::new(|_event: &TaskEvent| {}),
            Arc::new(|_task_id: &str| {}),
            dir.path().to_path_buf(),
        );
        let memo = Memo::default();
        let gate = command_center_gate(svc.clone(), memo.clone());
        *launcher.gate.lock().unwrap_or_else(|e| e.into_inner()) = Some(gate.clone());
        *launcher.memo.lock().unwrap_or_else(|e| e.into_inner()) = Some(memo.clone());

        // 普通会话（不在册）：连审批请求都原样到界面，指挥台不插手。
        let user_session = vec![approval("u1"), text("你好")];
        assert_eq!(
            kinds(&gate(&user_session, "user-session")),
            ["approval_request", "text_delta"]
        );
        assert!(memo.take_request("user-session", "u1").is_none());

        // 建任务：分派者在「发起」期间就回了方案。默认「方案先确认再执行」：
        // 方案落地后任务停在方案待确认，人点开始执行才拉起执行者。
        let task = svc.create_task(request()).await.unwrap();
        until(|| svc.active_jobs() == 0).await;
        assert_eq!(svc.get_task(&task.id).unwrap().steps.len(), 1, "方案已落地");
        assert_eq!(
            svc.get_task(&task.id).unwrap().task.status,
            TaskStatus::Confirming,
            "默认先确认"
        );

        // 开始执行：领租约、拉起执行者——执行者那批事件在发起期间就到了。
        svc.start_task(&task.id).await.unwrap();
        until(|| svc.active_jobs() == 0).await;
        assert_eq!(
            *launcher.gui_batch.lock().unwrap_or_else(|e| e.into_inner()),
            ["tool_use_start", "text_delta"],
            "两类请求被摘下交给指挥台，其余原样放行、顺序不变"
        );
        // 下一轮巡检接管请求：全托管立刻自动答复。
        svc.tick().await;
        until(|| svc.active_jobs() == 0).await;
        let detail = svc.get_task(&task.id).unwrap();
        let timeline: Vec<&str> = detail.events.iter().map(|e| e.kind.as_str()).collect();
        for expected in ["request_held", "request_auto", "request_resolved"] {
            assert_eq!(
                timeline.iter().filter(|kind| **kind == expected).count(),
                2,
                "审批与提问各一条：{expected}"
            );
        }
        assert_eq!(
            *launcher
                .interaction_capture
                .lock()
                .unwrap_or_else(|e| e.into_inner()),
            [true],
            "答复提问时备忘里有请求信息"
        );
        assert!(detail.open_requests.is_empty());
        assert_eq!(detail.task.status, TaskStatus::Active);
    }

    /// v0.10.0 公司实测反馈第 9 条（CU-F5 的事件门那一段）：步骤停下之后它的会话已经不在册；
    /// 人在这个会话里发消息，运行时报的「用户消息进会话」经事件门到达——事件门认出来并登记，
    /// 事件本身原样放行给界面；巡检让这一步继续执行。
    #[tokio::test]
    async fn gate_reports_a_user_message_on_a_stopped_step_session_and_the_step_resumes() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().join("command-center.db")).unwrap();
        let launcher = Arc::new(GateLauncher {
            gate: Mutex::new(None),
            memo: Mutex::new(None),
            gui_batch: Mutex::new(Vec::new()),
            interaction_capture: Mutex::new(Vec::new()),
            executor_keys: Mutex::new(Vec::new()),
        });
        let svc = CommandCenterService::new(
            store,
            launcher.clone(),
            Arc::new(|_event: &TaskEvent| {}),
            Arc::new(|_task_id: &str| {}),
            dir.path().to_path_buf(),
        );
        let memo = Memo::default();
        let gate = command_center_gate(svc.clone(), memo.clone());
        *launcher.gate.lock().unwrap_or_else(|e| e.into_inner()) = Some(gate.clone());
        *launcher.memo.lock().unwrap_or_else(|e| e.into_inner()) = Some(memo.clone());

        let task = svc.create_task(request()).await.unwrap();
        until(|| svc.active_jobs() == 0).await;
        svc.start_task(&task.id).await.unwrap();
        until(|| svc.active_jobs() == 0).await;
        svc.tick().await;
        until(|| svc.active_jobs() == 0).await;
        let key = launcher
            .executor_keys
            .lock()
            .unwrap_or_else(|e| e.into_inner())[0]
            .clone();

        // 真实会话号解析出来；随后这一轮被运行时收场（进程被关停）→ 步骤已打断、不再在册。
        let resolved = NormalizedEvent::SessionResolved {
            session_id: "native-1".into(),
        };
        assert_eq!(kinds(&gate(&[resolved], &key)), ["session_resolved"]);
        svc.tick().await;
        until(|| svc.active_jobs() == 0).await;
        let cut = NormalizedEvent::TurnComplete {
            reason: TurnEndReason::Aborted,
            usage: None,
        };
        assert_eq!(kinds(&gate(&[cut], &key)), ["turn_complete"]);
        svc.tick().await;
        until(|| svc.active_jobs() == 0).await;
        assert_eq!(
            svc.get_task(&task.id).unwrap().steps[0].status,
            StepStatus::Interrupted
        );
        assert!(!svc.is_tracked("native-1"));

        // 人在这个会话里发了一句：用户消息事件与后续内容都原样到界面，指挥台登记在案。
        let user_message = NormalizedEvent::UserMessage {
            content: "接着做，先把测试补上".into(),
        };
        let kept = gate(&[user_message, text("好的")], "native-1");
        assert_eq!(kinds(&kept), ["user_message", "text_delta"], "原样放行");
        svc.tick().await;

        let step = &svc.get_task(&task.id).unwrap().steps[0];
        assert_eq!(step.status, StepStatus::Running, "这一步继续执行");
        assert!(svc.is_tracked("native-1"), "这一轮重新归指挥台管");
        assert!(
            launcher
                .executor_keys
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .len()
                == 1
        );
    }

    /// 「会话号解析出来再把模型记到会话上」的接线（真机上真正生效的那条路）：发起时选的模型经
    /// `remember_model_to_lock` 记在临时键上，事件门看到 `SessionResolved` 那一刻调用
    /// `lock_remembered_model` 落到真实会话号上——把门里那一行调用删掉，这条用例会红
    ///（`lock_remembered_model` 本体另有单测，这里钉的是门里的接线）。
    #[tokio::test]
    async fn the_gate_locks_the_first_turn_model_when_the_real_session_id_resolves() {
        // 会话模型记在 hub 目录下的文件里：跟着持锁（见 locking_respects_a_model_the_user_picked_in_the_session）。
        let _env_guard = crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let real = "cc-gate-test-resolve-lock-session";
        crate::session_models::set_session_model(real, "", "").unwrap();
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().join("command-center.db")).unwrap();
        let launcher = Arc::new(GateLauncher {
            gate: Mutex::new(None),
            memo: Mutex::new(None),
            gui_batch: Mutex::new(Vec::new()),
            interaction_capture: Mutex::new(Vec::new()),
            executor_keys: Mutex::new(Vec::new()),
        });
        let svc = CommandCenterService::new(
            store,
            launcher.clone(),
            Arc::new(|_event: &TaskEvent| {}),
            Arc::new(|_task_id: &str| {}),
            dir.path().to_path_buf(),
        );
        let memo = Memo::default();
        let gate = command_center_gate(svc.clone(), memo.clone());
        *launcher.gate.lock().unwrap_or_else(|e| e.into_inner()) = Some(gate.clone());
        *launcher.memo.lock().unwrap_or_else(|e| e.into_inner()) = Some(memo.clone());

        let task = svc.create_task(request()).await.unwrap();
        until(|| svc.active_jobs() == 0).await;
        svc.start_task(&task.id).await.unwrap();
        until(|| svc.active_jobs() == 0).await;
        let key = launcher
            .executor_keys
            .lock()
            .unwrap_or_else(|e| e.into_inner())[0]
            .clone();
        assert!(
            crate::agent::command_config::is_transient_session_id(&key),
            "执行者的新会话先用临时键（{key}）"
        );

        // 发起那轮带的显式模型记在临时键上（真实路径是 `HubLauncher::send` 里记的，这里按同一入口手工记），
        // 此刻真实会话号上还没有模型。
        let pair = ("provider-x".to_string(), "model-x".to_string());
        memo.remember_model_to_lock(&key, pair.clone());
        assert_eq!(crate::session_models::get_session_model(real), None);

        let resolved = NormalizedEvent::SessionResolved {
            session_id: real.to_string(),
        };
        assert_eq!(kinds(&gate(&[resolved], &key)), ["session_resolved"]);
        // 落盘在阻塞线程池上做：等它落上真实会话号。
        let mut got = crate::session_models::get_session_model(real);
        for _ in 0..200 {
            if got.is_some() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
            got = crate::session_models::get_session_model(real);
        }
        assert_eq!(
            got,
            Some(pair),
            "事件门看到会话号解析出来，模型就记在它上面"
        );
        let _ = crate::session_models::set_session_model(real, "", "");
    }

    /// 执行者的模型（v0.10.0 公司实测反馈轮第 4 / 7 条）：新会话显式下发；已有会话只在还没锁
    /// 模型时锁上——会话里已经锁了（人在这个会话里手动切过）就沿用，不覆盖。
    #[test]
    fn executor_model_is_locked_only_when_the_session_has_none() {
        let pair = ("provider-y".to_string(), "model-y".to_string());
        assert_eq!(
            model_delivery(Some("pending-1"), Some("provider-y"), Some("model-y"), true),
            ModelDelivery::Explicit(pair.clone())
        );
        assert_eq!(
            model_delivery(Some("native-1"), Some("provider-y"), Some("model-y"), true),
            ModelDelivery::LockIfUnlocked {
                session_id: "native-1".to_string(),
                model: pair,
            }
        );
        // 没定格执行模型（旧任务）：不指定。
        assert_eq!(
            model_delivery(Some("native-1"), Some("provider-y"), None, true),
            ModelDelivery::Default
        );
    }

    /// 会话里已经锁了模型（人切的）：执行者的回合不覆盖它、也不带显式覆盖；会话没锁才锁成
    /// 任务上定格的。分派者不受这个开关影响：每次都锁成给定的模型。
    #[tokio::test]
    async fn locking_respects_a_model_the_user_picked_in_the_session() {
        // 会话模型记在 hub 目录下的文件里：别的测试会临时改 JISHU_HUB_HOME（持同一把锁），
        // 这里跟着持锁，免得写到一半目录被换掉。
        let _env_guard = crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let picked = "cc-launcher-test-user-picked-model";
        let fresh = "cc-launcher-test-fresh-session";
        let task_model = ("provider-y".to_string(), "model-y".to_string());
        crate::session_models::set_session_model(picked, "provider-u", "model-u").unwrap();
        // 清掉可能的残留（model 空 = 清除锁定）。
        crate::session_models::set_session_model(fresh, "", "").unwrap();

        // 会话里已经锁了：不覆盖。
        assert_eq!(
            lock_model_to_session(picked.to_string(), task_model.clone(), true).await,
            None
        );
        assert_eq!(
            crate::session_models::get_session_model(picked),
            Some(("provider-u".to_string(), "model-u".to_string()))
        );
        // 会话没锁：锁成任务的。
        assert_eq!(
            lock_model_to_session(fresh.to_string(), task_model.clone(), true).await,
            None
        );
        assert_eq!(
            crate::session_models::get_session_model(fresh),
            Some(task_model.clone())
        );
        // 分派者（开关为假）：每次都锁成给定的模型。
        assert_eq!(
            lock_model_to_session(picked.to_string(), task_model.clone(), false).await,
            None
        );
        assert_eq!(
            crate::session_models::get_session_model(picked),
            Some(task_model)
        );
    }
}
