use std::collections::HashMap;
use std::sync::Mutex;

use crate::hub;
use crate::image;
use crate::session;
use crate::AppState;

const TEXT_PREVIEW_MAX_BYTES: usize = 512 * 1024;

#[derive(serde::Serialize)]
pub(crate) struct TextFilePreview {
    path: String,
    content: String,
    truncated: bool,
    size: usize,
}

/// canonicalize 并剥 Windows verbatim 前缀（`\\?\C:\…` → `C:\…`、
/// `\\?\UNC\…` → `\\…`）——verbatim 形态会被 validate_path 误判 UNC 拒绝。
/// v0.9.7 需求6 F3：从 hub_invoke plugin_preview_html 抽出共用（原注释
/// 留痕：Windows canonicalize() 前缀问题系用户实测「UNC paths are not
/// allowed」教训）。
pub(crate) fn canonicalize_stripped(path: &std::path::Path) -> String {
    let s = path
        .canonicalize()
        .unwrap_or_else(|_| path.to_path_buf())
        .to_string_lossy()
        .into_owned();
    s.strip_prefix(r"\\?\UNC\")
        .map(|rest| format!(r"\\{rest}"))
        .or_else(|| s.strip_prefix(r"\\?\").map(|rest| rest.to_string()))
        .unwrap_or(s)
}

/// v0.9.7 需求6 F3：会话内产物引用的点击校验（P1-5：project_root 由前端
/// 显式传入——不依赖进程表反查，刷新/重启后回放链接依然可校验）。
/// 前缀限定在 project_root 之内（越界拒绝），大小上限（图片 10MB / 文本类
/// 2MB），按扩展名返回面板渲染器类别。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum PreviewFileKind {
    Html,
    Image,
    Markdown,
    Text,
    Unsupported,
}

const IMAGE_PREVIEW_MAX_BYTES: u64 = 10 * 1024 * 1024;
const ARTIFACT_TEXT_PREVIEW_MAX_BYTES: u64 = 2 * 1024 * 1024;

fn preview_kind_for_ext(ext: &str) -> PreviewFileKind {
    match ext {
        "html" | "htm" => PreviewFileKind::Html,
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "svg" | "ico" => PreviewFileKind::Image,
        "md" => PreviewFileKind::Markdown,
        // 文本类与既有 text_file_preview 的口径对齐（image.rs mime 表同族）。
        "txt" | "log" | "json" | "xml" | "yaml" | "yml" | "toml" | "csv" | "ts" | "tsx" | "js"
        | "mjs" | "py" | "rs" | "go" | "java" | "c" | "h" | "cpp" | "cs" | "sh" => {
            PreviewFileKind::Text
        }
        _ => PreviewFileKind::Unsupported,
    }
}

/// v0.9.7 需求14：会话锁定模型读取（None=跟全局 active）。
#[tauri::command]
pub(crate) fn session_model_get(session_id: String) -> Result<Option<(String, String)>, String> {
    Ok(crate::session_models::get_session_model(&session_id))
}

/// v0.9.7 需求14：会话锁定模型设置（model 空=清除回落全局）。
#[tauri::command]
pub(crate) fn session_model_set(
    session_id: String,
    provider: String,
    model: String,
) -> Result<(), String> {
    crate::session_models::set_session_model(&session_id, &provider, &model)
}

#[tauri::command]
pub(crate) fn validate_preview_file(
    path: String,
    project_root: String,
    session_id: Option<String>,
) -> Result<PreviewFileKind, String> {
    let _ = session_id; // 预留：校验语义目前与会话无关（基准=project_root）
    let file = std::path::PathBuf::from(&path);
    // 错误串带机器前缀（前端契约：[not_found]/[out_of_scope]/[too_large]/
    // [unsupported]，前端按前缀优先匹配、回退中文子串；评审十八）。中文正文
    // 原样保留。
    if !file.is_file() {
        return Err(format!("[not_found] 文件不存在: {path}"));
    }
    let canonical_file = canonicalize_stripped(&file);
    // 基准目录：项目根（会话产物一律在项目内——默认空间的会话工作区也在
    // 其 `sessions/<会话号>/` 子目录下）。
    let root = std::path::PathBuf::from(&project_root);
    if !root.is_dir() {
        return Err(format!("项目目录不存在: {project_root}"));
    }
    let canonical_root = canonicalize_stripped(&root);
    let in_bounds = {
        let f = canonical_file.to_lowercase().replace('/', "\\");
        let b = canonical_root.to_lowercase().replace('/', "\\");
        f == b || f.starts_with(&format!("{b}\\"))
    };
    if !in_bounds {
        return Err(format!("[out_of_scope] 引用超出项目范围，已拦截: {path}"));
    }
    let ext = file
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    let kind = preview_kind_for_ext(&ext);
    let size = std::fs::metadata(&file).map_err(|e| e.to_string())?.len();
    let limit = match kind {
        PreviewFileKind::Image => IMAGE_PREVIEW_MAX_BYTES,
        PreviewFileKind::Html | PreviewFileKind::Markdown | PreviewFileKind::Text => {
            ARTIFACT_TEXT_PREVIEW_MAX_BYTES
        }
        // 不支持类型：大小不拦、返回 Ok(Unsupported)——面板按类别给
        // 「新窗口打开」按钮；[unsupported] 前缀留给未来出现的错误路径
        // （本命令当前对不支持类型不报错）。
        PreviewFileKind::Unsupported => u64::MAX,
    };
    if size > limit {
        return Err(format!(
            "[too_large] 文件过大：{size} 字节超过预览上限（{limit} 字节）"
        ));
    }
    Ok(kind)
}

/// v0.8.1 需求7 → v0.9.0 需求3 方案 C：剥注入块并派生 tool_ids 元数据
///（pill 渲染数据源；集中一处，覆盖全部 adapter 的回放）。
///
/// v0.9.8 需求23：正文读取与会话列表共用这一个函数——列表是侧栏搜索和摘要的
/// 数据源，两处给出的用户消息必须是同一份「用户看得见的文字」。此前只有正文
/// 读取剥注入块，列表里的用户消息带着装备目录等内部块：搜「插件」会命中每条
/// 消息里注入的目录，摘要里也露出内部标记。
pub(crate) fn strip_user_injected_blocks(messages: &mut [session::Message]) {
    for message in messages {
        if message.role != "user" {
            continue;
        }
        for block in &mut message.content {
            if let session::ContentBlock::Text { text, tool_ids } = block {
                let (clean, ids) = crate::agent::internal_prompts::extract_tool_snapshot(text);
                *text = clean;
                *tool_ids = ids;
            }
        }
    }
}

#[tauri::command]
pub(crate) async fn list_sessions(
    state: tauri::State<'_, Mutex<AppState>>,
    cc: tauri::State<'_, crate::commands::command_center::CommandCenterState>,
    agent_id: String,
    encoded_name: String,
    // v0.10.0 需求2 装包后反馈：只有任务指挥台里看主智能体会话的那一页传 `true`（它要看的就是
    // 打了标的会话）。不传 = 常规会话区：打了标的会话不列。
    include_lead: Option<bool>,
) -> Result<Vec<SessionListItem>, String> {
    let registry = {
        let s = state
            .lock()
            .map_err(|_| "App state lock poisoned".to_string())?;
        s.registry.clone()
    };
    let include_lead = include_lead.unwrap_or(false);
    // 主智能体（分派者）的会话按会话号在档案库里打着标，不是常规会话——哪家的智能体、在哪个
    // 目录都一样，认标记（用户裁决：「只能给会话ID打标记」）。
    let lead = if include_lead {
        std::collections::HashSet::new()
    } else {
        crate::commands::command_center::lead_session_ids_off_thread(&cc).await
    };
    // v0.10.1 需求11：归档了的会话号，读法同上（也放到后台线程去问）。常规会话列表据此把
    // 归档的收进「已归档」一组——数据照常返回，不删、不过滤，只是每条带上标记。
    let archived = crate::commands::command_center::archived_session_ids_off_thread(&cc).await;
    // 读会话文件、查聚合会话库都是阻塞 IO：放阻塞线程池，不占异步工作线程。
    tauri::async_runtime::spawn_blocking(move || {
        let mut sessions = registry
            .require_agent(&agent_id)?
            .list_sessions(&encoded_name)?;
        sessions = without_lead_sessions(sessions, &lead);
        // v0.10.1 需求6（跨智能体会话共享）：切换过智能体的聚合会话归当前智能体名下、就是一个普通
        // 会话；收进聚合会话的原生会话不再在原来那家名下单列。带上「正在列哪个项目」：待定的
        // 聚合会话行只补进它自己的项目里（R1-02）。聚合这一层出错不拖垮整份列表（D5）：
        // augment_list 自己记日志、照常按原生列表返回。
        crate::session_handoff::augment_list(&registry, &agent_id, &encoded_name, &mut sessions)?;
        for session in &mut sessions {
            strip_user_injected_blocks(&mut session.messages);
        }
        Ok(with_archived_marks(sessions, &archived))
    })
    .await
    .map_err(|e| format!("读取会话列表的后台任务异常结束：{e}"))?
}

/// 常规会话列表里的一行：会话的全部字段，加上「归档了没有」（v0.10.1 需求11）。线上的形状 = 原来会话的
/// 每一个字段加一个 `archived`（摊平在同一层，和任务清单的 `TaskListItem` 一个做法）。
/// 归档标记不进 [`session::Session`]：那是各智能体从会话文件读出来的会话本身，归档是 hub 这一侧的标记。
#[derive(Debug, Clone, serde::Serialize)]
pub(crate) struct SessionListItem {
    #[serde(flatten)]
    pub session: session::Session,
    #[serde(default)]
    pub archived: bool,
}

/// 给清单里的每条会话带上归档标记；顺序不变。没有归档的会话时原样包一层。
pub(crate) fn with_archived_marks(
    sessions: Vec<session::Session>,
    archived: &std::collections::HashSet<String>,
) -> Vec<SessionListItem> {
    sessions
        .into_iter()
        .map(|session| {
            let archived = archived.contains(&session.id);
            SessionListItem { session, archived }
        })
        .collect()
}

/// 去掉打了标的会话（没有标记时原样返回，不白复制一遍）。
pub(crate) fn without_lead_sessions(
    sessions: Vec<session::Session>,
    lead: &std::collections::HashSet<String>,
) -> Vec<session::Session> {
    if lead.is_empty() {
        return sessions;
    }
    sessions
        .into_iter()
        .filter(|session| !lead.contains(&session.id))
        .collect()
}

#[tauri::command]
pub(crate) async fn get_session_messages(
    app: tauri::AppHandle,
    state: tauri::State<'_, Mutex<AppState>>,
    cc: tauri::State<'_, crate::commands::command_center::CommandCenterState>,
    agent_id: String,
    session_id: String,
    encoded_name: String,
) -> Result<Vec<session::Message>, String> {
    // v0.10.1 需求6：切换过智能体的聚合会话，当前一段的会话号还没出来时这条会话的键是临时键——
    // 这一段还没有消息（回空）；前面几家智能体的分段由会话页另取。
    if crate::session_handoff::is_segment_key(&agent_id, &session_id) {
        return Ok(Vec::new());
    }
    // v0.10.3 需求5 ④：读正文是文件 IO，不再攥着 AppState 的全局锁做（仓库架构要求：
    // 持全局状态锁期间不做文件读写）——锁里只拿注册表的克隆，适配器读取放阻塞线程池。
    let registry = {
        let s = state
            .lock()
            .map_err(|_| "App state lock poisoned".to_string())?;
        s.registry.clone()
    };
    let mut messages = {
        // 闭包要拿走所有权，后面的收尾（主智能体回合投影 / 指纹 / 日志）还要用这两个号：入池前各克隆一份。
        let agent_id = agent_id.clone();
        let session_id = session_id.clone();
        tauri::async_runtime::spawn_blocking(move || {
            registry
                .require_agent(&agent_id)?
                .get_session_messages(&session_id, &encoded_name)
        })
        .await
        .map_err(|e| format!("读取正文的任务异常结束：{e}"))??
    };
    // v0.10.0 公司实测反馈轮装包后第二轮：分派者（主智能体）的会话用常规会话页看——引擎问它的
    // 那些轮次（出方案 / 复核 / 处置，带 <JISHU-LEAD-TURN> 标记）整轮不给人看，只留人和它的对话。
    // 要在剥注入块之前做：剥完标记就认不出来了。
    // 装包后第四轮反馈：出方案轮次里落了地的方案换成方案卡片（```jishu-plan 代码块），其余照旧藏。
    // v0.10.3 走查修复 B13：是不是主会话、方案记录、往来记录三样档案数据一次进阻塞线程池
    // 查齐（原先三个同步 SQLite 读散在异步工作线程上）。
    let (is_lead, adopted, interactions) =
        crate::commands::command_center::lead_projection_materials_off_thread(&cc, &session_id)
            .await;
    if is_lead {
        let mut projected =
            crate::command_center::talk::project_lead_engine_turns(messages, &adopted);
        // v0.10.3 需求2 前半：往来记录合成卡片，按时刻插回对话流——主会话里看得到主智能体和执行者
        // 的每一次往来（方向 / 类型归卡、相邻同向同类一组、默认折叠；`interaction_cards.rs`）。
        let cards =
            crate::command_center::interaction_cards::interaction_card_messages(&interactions);
        projected =
            crate::command_center::interaction_cards::merge_interaction_cards(projected, cards);
        // hub 替人落在主会话里的（任务简报、停下转告）：在剥注入块之前打上 `origin = hub`——剥完
        // 标记气泡还在，前端据此画「机枢」角标，不让机枢落的话看起来像人自己打的（01 核查 3）。
        for message in projected.iter_mut() {
            if message.role == "user"
                && message.origin.is_none()
                && message.content.iter().any(|block| {
                    matches!(block, session::ContentBlock::Text { text, .. }
                        if text.contains(crate::agent::internal_prompts::TASK_COMPLETION_OPEN)
                            || text.contains(crate::agent::internal_prompts::TASK_STOPPED_REPORT_OPEN))
                })
            {
                message.origin = Some("hub".to_string());
            }
        }
        messages = projected;
    }
    // 剥注入块并派生 tool_ids——与会话列表同一个函数（见 strip_user_injected_blocks）。
    strip_user_injected_blocks(&mut messages);
    // v0.10.0 需求5 测试期修复：回放的工具调用块补渲染意图——会话记录里没有 view，
    // 不补的话回放全是「工具」通用卡，长命令折叠在回放里不生效（见 tool_view::attach_tool_views）。
    crate::agent::tool_view::attach_tool_views(&agent_id, &mut messages);
    // v0.9.8 需求13 复测取证（窗口期停止重复渲染悬案）：读取层指纹——
    // 区分「后端就返回了重复」与「前端自己堆叠」。与前端缓存总闸
    // （session-cache.ts setCachedSessionMessages）同一指纹口径（user 首个
    // text block 前 12 字），复现时两层对照即可锁定注入层。
    //
    // v0.9.8 评审修复轮 R2：指纹（用户消息的开头）只进日志中心，不再写应用
    // 日志——应用日志落盘在用户目录、可被整份拷走，而这里每次打开会话都会把
    // 该会话全部用户消息的开头写进去。应用日志只留条数：判断「后端是否返回
    // 了重复」够用，两层对照时指纹从日志中心取。
    let fp = req13_user_fingerprints(&messages);
    log::info!("{}", req13_log_line(&session_id, messages.len(), &fp));
    crate::dev_log_bridge::emit_dev_log(
        &app,
        "info",
        &format!(
            "[req13] 读取层{} total={} user={} uniq={}",
            if fp.total > fp.uniq { "[!重复]" } else { "" },
            messages.len(),
            fp.total,
            fp.uniq
        ),
        &session_id,
        serde_json::json!({ "fps": fp.fps, "dup": fp.total > fp.uniq }),
    );
    Ok(messages)
}

/// 读取层对账写进**应用日志**的那一行：会话号 + 条数 + 是否有重复。不带指纹
/// 本身——指纹是用户消息的开头，只进日志中心（见调用处说明）。
fn req13_log_line(session_id: &str, message_count: usize, fp: &Req13Fingerprints) -> String {
    format!(
        "[req13] 读取层 sid={session_id} total={message_count} user={} uniq={} dup={}",
        fp.total,
        fp.uniq,
        fp.total > fp.uniq
    )
}

/// v0.9.8 需求13：user 消息指纹（条数/去重数/前 12 字原序列表）。
fn req13_user_fingerprints(messages: &[session::Message]) -> Req13Fingerprints {
    let fps: Vec<String> = messages
        .iter()
        .filter(|m| m.role == "user")
        .map(|m| {
            m.content
                .iter()
                .find_map(|b| match b {
                    session::ContentBlock::Text { text, .. } => Some(text.as_str()),
                    _ => None,
                })
                .unwrap_or("")
                .chars()
                .take(12)
                .collect()
        })
        .collect();
    let total = fps.len();
    let uniq = fps.iter().collect::<std::collections::BTreeSet<_>>().len();
    Req13Fingerprints { total, uniq, fps }
}

struct Req13Fingerprints {
    total: usize,
    uniq: usize,
    fps: Vec<String>,
}

/// Delete a native session through the agent's session adapter
/// (v0.7.4 需求1 B4). UI entry is capability-gated (SESSION_DELETE);
/// this returns the adapter's structured error for agents without it.
#[tauri::command]
pub(crate) async fn delete_agent_session(
    app: tauri::AppHandle,
    state: tauri::State<'_, Mutex<AppState>>,
    agent_id: String,
    session_id: String,
    encoded_name: String,
) -> Result<(), String> {
    {
        let s = state
            .lock()
            .map_err(|_| "App state lock poisoned".to_string())?;
        s.registry.require_agent(&agent_id)?;
    }
    // v0.10.0 收口批 C1：先叫这个会话的引擎进程退出、等它收尾，再删文件——
    // 此前没人叫它退出，要等空闲满 10 分钟才被回收；而且引擎可能还在写会话
    // 文件，先删后停会「删完又冒出来 / 留下半行」。等不到收尾也照常删
    //（进程随后被杀树）。
    let stop = crate::chat::stop_session_engine(&app, &agent_id, &session_id).await;
    log::info!("[session-delete] agent={agent_id} session={session_id} 停引擎={stop:?}，开始删除");
    let s = state
        .lock()
        .map_err(|_| "App state lock poisoned".to_string())?;
    s.registry
        .require_agent(&agent_id)?
        .delete_session(&session_id, &encoded_name)?;
    // 下面的联动清理都是文件 / 数据库 IO，不占着 AppState 锁做（持锁期间不做 IO）。
    drop(s);
    // v0.9.8 需求5（合并版）：会话删除联动清理装备推荐资产（已推记忆/
    // 任务画像的该会话行——防表无限增长；失败不阻断删除主流程）。
    let _ = crate::agent::equipment_db::session_cleanup(&session_id);
    // v0.10.0 需求1：会话钉住条目与记忆注入状态随会话删除清理（生命周期跟会话
    // 走；失败只记日志，不阻断删除主流程）。
    if let Err(e) = crate::session_pinned::remove_session(&session_id) {
        log::warn!("[session-pinned] 删除会话时清理钉住条目失败 {session_id}：{e}");
    }
    crate::memory_inject::remove_session_state(&session_id);
    // v0.10.3 需求12：按会话存的注入追踪生命周期跟会话走，一并清掉。
    crate::memory_settings::remove_session_trace(&session_id);
    // 评审遗留第 10 条：挂着的提问 / 审批登记簿跟着会话清——正常删除时引擎一停、回合收场
    // 它自己就销了；停引擎失败时那条残留没有人销（TurnComplete 不会再来），留着到重启。
    crate::acp_runtime::pending_prompts::forget(&session_id);
    // v0.10.1 需求6：这条原生会话被收进过聚合会话的——聚合会话不再成立，一并去掉。
    crate::session_handoff::forget_session(&agent_id, &session_id);
    // v0.10.1 需求11：归档标记跟着会话走，会话删了标记一并清掉（失败只记日志，不阻断删除主流程）。
    if let Some(service) = crate::commands::command_center::service_of(&app) {
        if let Err(e) = service.set_sessions_archived([&session_id], false) {
            log::warn!("[session-archive] 清理归档标记失败 {session_id}：{e}");
        }
    }
    Ok(())
}

/// 归档 / 取消归档一批会话（v0.10.1 需求11）。归档只是清单上的一个标记：不删数据、会话照常能看能聊。
/// 单个右键和批量共用它（单个就是一批里只有一条）。返回这次改动了几个（已经是要的样子的不算）；
/// 界面改完自己重读清单。
#[tauri::command]
pub(crate) async fn archive_set_sessions(
    app: tauri::AppHandle,
    session_ids: Vec<String>,
    archived: bool,
) -> Result<usize, String> {
    let service = crate::commands::command_center::service_from_app(&app)?;
    // 查档案库会等文件锁：放阻塞线程池，不占异步工作线程（同 list_sessions）。
    tauri::async_runtime::spawn_blocking(move || {
        service.set_sessions_archived(session_ids, archived)
    })
    .await
    .map_err(|e| format!("归档会话的后台任务出错：{e}"))?
}

/// v0.10.0 需求6-A：读某个会话自己的思考等级（给选择器显示）。
/// 先看还没生效的选择（用户在这个没在跑的会话里刚选的），再问这家智能体的适配器——档位记在哪
/// 是各家自己的事（收口批评审 R-D P1-1：这个命令此前在 chat 模块里写死去内置智能体的会话目录
/// 找，不管问的是哪家）；都没有 → None（界面显示「默认」）。
/// `session_id` 为空 = 新对话页：一次性选择 → 没有就继承这家智能体「最近一次选择」的档位
/// （v0.10.3 需求23，与模型同语义）；从没选过 → None（「默认」= 模型自己的缺省档）。
#[tauri::command]
pub(crate) async fn session_thinking_level(
    state: tauri::State<'_, Mutex<AppState>>,
    session_id: Option<String>,
    agent_id: String,
) -> Result<Option<String>, String> {
    let sid = crate::thinking_scope::real_session_id(session_id.as_deref());
    if let Some(pending) = crate::thinking_scope::pending_choice(sid, &agent_id) {
        return Ok(Some(pending));
    }
    let Some(sid) = sid.map(str::to_string) else {
        return Ok(crate::hub::load_agent_last_thinking_level(&agent_id));
    };
    let registry = {
        let s = state
            .lock()
            .map_err(|_| "App state lock poisoned".to_string())?;
        s.registry.clone()
    };
    // 读会话文件是阻塞 IO：放阻塞线程池，不占异步工作线程
    tokio::task::spawn_blocking(move || {
        let level = registry
            .require_agent(&agent_id)?
            .session_thinking_level(&sid);
        Ok::<Option<String>, String>(level)
    })
    .await
    .map_err(|e| format!("读取会话思考等级的任务异常结束：{e}"))?
}

/// Persist one turn's messages through the agent's session adapter
/// (v0.8.1 需求1 M2). Frontend calls this on turn_complete for agents that
/// declare HUB_SESSION_PERSIST; builtin adapters no-op (their native store
/// is written by the CLI process itself).
#[tauri::command]
pub(crate) async fn persist_agent_turn(
    state: tauri::State<'_, Mutex<AppState>>,
    agent_id: String,
    session_id: String,
    encoded_name: Option<String>,
    messages: Vec<crate::session::Message>,
) -> Result<(), String> {
    let encoded = encoded_name.unwrap_or_default();
    let s = state
        .lock()
        .map_err(|_| "App state lock poisoned".to_string())?;
    s.registry
        .require_agent(&agent_id)?
        .persist_turn_messages(&session_id, &encoded, &messages)
}

/// Persist interaction Q&A pairs through the agent's session adapter so
/// they survive app restarts without the IPC layer knowing the native store.
#[tauri::command]
pub(crate) async fn persist_interaction_blocks(
    state: tauri::State<'_, Mutex<AppState>>,
    agent_id: String,
    session_path: String,
    session_id: Option<String>,
    encoded_name: Option<String>,
    interactions: Vec<serde_json::Value>,
) -> Result<(), String> {
    log::info!("persist_interaction_blocks called: agent={}, session_path='{}', session_id={:?}, encoded_name={:?}, count={}",
        agent_id, session_path, session_id, encoded_name, interactions.len());

    let s = state
        .lock()
        .map_err(|_| "App state lock poisoned".to_string())?;
    s.registry
        .require_agent(&agent_id)?
        .persist_interaction_blocks(
            (!session_path.trim().is_empty()).then_some(session_path.as_str()),
            session_id.as_deref(),
            encoded_name.as_deref(),
            interactions,
        )
}

/// Persist the in-progress assistant text/thinking of a CANCELLED turn so it
/// survives a session refresh. Claude-Code-specific: only its adapter actually
/// writes (others no-op — they persist incrementally in their own stores).
#[tauri::command]
pub(crate) async fn persist_partial_assistant(
    state: tauri::State<'_, Mutex<AppState>>,
    agent_id: String,
    session_path: String,
    session_id: Option<String>,
    encoded_name: Option<String>,
    text: String,
    thinking: String,
) -> Result<(), String> {
    let s = state
        .lock()
        .map_err(|_| "App state lock poisoned".to_string())?;
    s.registry
        .require_agent(&agent_id)?
        .persist_partial_assistant(
            (!session_path.trim().is_empty()).then_some(session_path.as_str()),
            session_id.as_deref(),
            encoded_name.as_deref(),
            &text,
            &thinking,
        )
}

#[tauri::command]
pub(crate) async fn read_text_file(path: String) -> Result<TextFilePreview, String> {
    // Use the same path validation as the other read commands so all three
    // file-read entry points enforce identical rules (K-CRIT-1 consistency).
    image::validate_path(&std::path::PathBuf::from(&path))?;
    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
    if bytes.iter().take(TEXT_PREVIEW_MAX_BYTES).any(|b| *b == 0) {
        return Err("Binary files cannot be previewed as text".to_string());
    }

    let size = bytes.len();
    let truncated = size > TEXT_PREVIEW_MAX_BYTES;
    let slice = if truncated {
        &bytes[..TEXT_PREVIEW_MAX_BYTES]
    } else {
        &bytes
    };
    let content = String::from_utf8_lossy(slice).to_string();

    Ok(TextFilePreview {
        path,
        content,
        truncated,
        size,
    })
}

#[tauri::command]
pub(crate) fn get_session_names() -> Result<HashMap<String, String>, String> {
    hub::get_session_names().map_err(|e| e.to_string())
}

/// 在系统文件管理器中定位文件（v0.8.0 需求4：文档预览「在资源管理器中显示」）。
#[tauri::command]
pub(crate) fn reveal_in_file_manager(path: String) -> Result<(), String> {
    crate::os_adapter::file_reveal::reveal_in_file_manager(&path)
}

/// 用系统关联应用打开文件本体（v0.8.0 需求4：文档预览「用关联应用打开」）。
#[tauri::command]
pub(crate) fn open_with_default_app(path: String) -> Result<(), String> {
    crate::os_adapter::file_reveal::open_with_default_app(&path)
}

/// v0.9.3 需求6：HTML 渲染卡「在新窗口打开」——内容写临时文件后经系统
/// 默认浏览器打开（沙箱 iframe 之外的完整交互能力）。临时文件名带纳秒
/// 时间戳防覆盖，路径回传仅供日志。
#[tauri::command]
pub(crate) fn open_html_external(html: String) -> Result<String, String> {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let path = std::env::temp_dir().join(format!("jishu-hub-html-preview-{nanos}.html"));
    std::fs::write(&path, html).map_err(|e| format!("write temp html failed: {e}"))?;
    let path_str = path.to_string_lossy().to_string();
    crate::os_adapter::file_reveal::open_with_default_app(&path_str)?;
    Ok(path_str)
}

/// v0.9.3 测试期（通知排查 + 点击跳回 + 通知中心补点）：直接发桌面 toast，
/// **同步执行且错误如实返回**。
///
/// 点击跳回的完整链路（protocol 激活——弹窗点击与**通知中心补点**统一生效，
/// 后者不重发进程内 Activated 事件，只能经系统协议激活路由）：
/// toast XML `activationType="protocol" launch="jishu-hub://session/<id>"` →
/// Windows 按注册 scheme 启动/激活应用（deep-link 插件注册，single-instance
/// 插件把参数转发给运行中实例）→ lib.rs 解析 URL → 聚焦主窗 + 广播
/// `desktop-notify-click` → 前端插件经 ctx.switchSession 定位会话。
/// protocol toast 构造失败时回退 notify-rust（进程内激活，仅弹窗期点击有效）。
#[tauri::command]
pub(crate) fn desktop_notify_send(
    app: tauri::AppHandle,
    title: String,
    body: String,
    session_id: Option<String>,
    // v0.9.3 需求12 P1：提示音可配（None=响，兼容旧调用；Some(false)=静音）。
    sound: Option<bool>,
) -> Result<String, String> {
    use tauri::{Emitter, Manager};

    let identifier = app.config().identifier.clone();
    let exe = std::env::current_exe().map_err(|e| format!("current_exe failed: {e}"))?;
    let dir = exe
        .parent()
        .ok_or("no exe dir")?
        .to_string_lossy()
        .to_string();
    let dev = dir.ends_with("\\target\\debug")
        || dir.ends_with("\\target\\release")
        || dir.ends_with("/target/debug")
        || dir.ends_with("/target/release");
    let aumid: &str = if dev {
        // dev 走 PowerShell AUMID（无应用快捷方式，自有 AUMID 的 toast 不显示）。
        "{1AC14E34-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe"
    } else {
        identifier.as_str()
    };
    let launch = match &session_id {
        Some(sid) => format!("jishu-hub://session/{sid}"),
        // 无会话定位（不归属某个会话的通知）：点击仅打开/聚焦应用。
        None => "jishu-hub://open".to_string(),
    };

    // 首选 protocol toast：弹窗与通知中心点击统一走系统激活。
    if show_protocol_toast(aumid, &title, &body, &launch, sound.unwrap_or(true)).is_ok() {
        return Ok(format!(
            "toast(protocol) 已提交（AUMID={aumid}, launch={launch}）"
        ));
    }

    // 回退：notify-rust 普通通知 + 进程内 Activated（仅弹窗期点击有效，
    // wait_for_response 区分 Default 点击与关闭）。声音同款（Sound::from_str
    // 裸名 "Default" → Notification.Default）。
    let mut notification = notify_rust::Notification::new();
    notification.summary(&title).body(&body);
    if sound.unwrap_or(true) {
        notification.sound_name("Default");
    }
    notification.app_id(aumid);
    let handle = notification
        .show()
        .map_err(|e| format!("toast 发送失败：{e:?}"))?;
    {
        let app = app.clone();
        std::thread::spawn(move || {
            let _ = handle.wait_for_response(|response: &notify_rust::NotificationResponse| {
                if response.is_default_action() {
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.unminimize();
                        let _ = window.set_focus();
                    }
                    let _ = app.emit(
                        "desktop-notify-click",
                        serde_json::json!({ "sessionId": session_id }),
                    );
                }
            });
        });
    }
    Ok(format!("toast(fallback) 已提交（AUMID={aumid}）"))
}

/// XML 文本转义（toast 属性与文本节点）。
fn xml_escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

/// 经 WinRT 直发 protocol 激活的 toast（`activationType="protocol"`）。
/// tauri-winrt-notification 封装不暴露 launch 属性，故此处手搓 XML——
/// 这是「通知中心补点也能激活应用」的唯一路径（进程内事件不覆盖补点）。
fn show_protocol_toast(
    aumid: &str,
    title: &str,
    body: &str,
    launch: &str,
    sound: bool,
) -> Result<(), String> {
    use windows::core::HSTRING;
    use windows::Data::Xml::Dom::XmlDocument;
    use windows::UI::Notifications::{ToastNotification, ToastNotificationManager};

    let audio_tag = if sound {
        "<audio src=\"ms-winsoundevent:Notification.Default\"/>"
    } else {
        "<audio silent=\"true\"/>"
    };
    let xml = format!(
        "<toast activationType=\"protocol\" launch=\"{}\" scenario=\"default\" duration=\"short\">\
         <visual><binding template=\"ToastGeneric\">\
         <text>{}</text><text>{}</text>\
         </binding></visual>\
         {}\
         </toast>",
        xml_escape(launch),
        xml_escape(title),
        xml_escape(body),
        audio_tag,
    );
    let doc = XmlDocument::new().map_err(|e| format!("XmlDocument failed: {e}"))?;
    doc.LoadXml(&HSTRING::from(xml.as_str()))
        .map_err(|e| format!("LoadXml failed: {e}"))?;
    let toast = ToastNotification::CreateToastNotification(&doc)
        .map_err(|e| format!("CreateToastNotification failed: {e}"))?;
    // windows 0.61：带 AUMID 的重载是 CreateToastNotifierWithId（无参版走
    // 当前应用的包标识，未打包应用必须用 Id 版指定 AUMID）。
    let notifier = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(aumid))
        .map_err(|e| format!("CreateToastNotifier failed: {e}"))?;
    notifier
        .Show(&toast)
        .map_err(|e| format!("Show failed: {e}"))
}

#[tauri::command]
pub(crate) fn rename_session(session_id: String, name: String) -> Result<(), String> {
    hub::rename_session(session_id, name).map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn delete_session_name(session_id: String) -> Result<(), String> {
    hub::delete_session_name(session_id).map_err(|e| e.to_string())
}

/// v0.9.2 需求1 M4：用量面板数据源（usage.db 权威记账的只读聚合）。
/// B2-3（2026-12-09 评审）：改成 async + 阻塞线程池——同步命令跑在主线程上，本版
/// 还多了保温汇总和十个相关子查询；命令名、参数、返回形状不变，前端不用改。
#[tauri::command]
pub(crate) async fn usage_overview() -> Result<crate::usage_store::UsageOverview, String> {
    Ok(
        tauri::async_runtime::spawn_blocking(crate::usage_store::overview)
            .await
            .map_err(|e| e.to_string())??,
    )
}

/// v0.9.2 需求1 M4：会话导出落盘（路径来自前端保存对话框；内容为 Markdown）。
#[tauri::command]
pub(crate) fn export_text_file(path: String, content: String) -> Result<(), String> {
    std::fs::write(&path, content).map_err(|e| format!("write export file failed: {e}"))
}

/// v0.9.2 测试期（mermaid 插件导出 PNG）：二进制导出落盘。前端把 Blob 编为
/// base64 传入，此处解码写盘——与 export_text_file 同一「保存对话框选路径 +
/// 命令落盘」模式。
#[tauri::command]
pub(crate) fn export_binary_file(path: String, base64_data: String) -> Result<(), String> {
    use base64::Engine as _;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64_data.as_bytes())
        .map_err(|e| format!("base64 decode failed: {e}"))?;
    std::fs::write(&path, bytes).map_err(|e| format!("write export file failed: {e}"))
}

#[cfg(test)]
mod tests {
    use super::{session, PreviewFileKind, Req13Fingerprints};

    /// B2-3（2026-12-09 评审）：用量面板的数据源是 SQLite 聚合（本版多了保温汇总
    /// 和十个相关子查询），同步命令跑在主线程上。源码守卫：命令是 `async`、聚合
    /// 放到阻塞线程池里做（照 `commands/agents.rs` 那条守卫的写法）。找的几句拼
    /// 出来（不写成整句字面量）——这个文件连着这段测试一起读，整句写在这儿会被
    /// 它自己匹配上。
    #[test]
    fn usage_overview_runs_off_the_main_thread() {
        let src = include_str!("sessions.rs");
        let signature = ["pub(crate) async fn usage_", "overview()"].concat();
        let head = src
            .split(&signature)
            .nth(1)
            .expect("usage_overview 必须是 async 命令——同步命令跑在主线程上");
        let body = head.split("\n}\n").next().expect("找到命令体");
        let off_thread = ["spawn_", "blocking(crate::usage_store::"].concat();
        assert!(body.contains(&off_thread), "活儿要放进阻塞线程池：{body}");
        let work = ["crate::usage_store::", "overview)"].concat();
        assert!(body.contains(&work), "聚合查询要放到阻塞线程池里做：{body}");
    }

    /// 评审遗留第 10 条：删会话的联动清理要带上「挂着的提问 / 审批」登记簿——正常删会话时
    /// 引擎一停、回合收场它自己就清了；停引擎失败时那一条残留没有人销，要留到重启。命令要
    /// Tauri 应用才起得来，这里照上面那条的写法读源码钉住清理链里有这一步。
    #[test]
    fn deleting_a_session_also_forgets_its_pending_prompts() {
        let src = include_str!("sessions.rs");
        let signature = ["pub(crate) async fn delete_", "agent_session("].concat();
        let head = src
            .split(&signature)
            .nth(1)
            .expect("delete_agent_session 必须能找到");
        let body = head.split("\n}\n").next().expect("找到命令体");
        let call = ["acp_runtime::pending_", "prompts::forget"].concat();
        assert!(body.contains(&call), "删会话要清提问登记簿：{body}");
    }

    /// v0.10.3 需求5：读正文是文件 IO，不再攥着 AppState 的全局锁做——锁里只拿
    /// 注册表的克隆，适配器读取放阻塞线程池（持全局状态锁期间不做文件读写是仓库
    /// 架构的一贯要求；方案见需求级 02）。读源码钉住（照上面 usage_overview 那条的写法）。
    #[test]
    fn get_session_messages_reads_off_the_state_lock() {
        let src = include_str!("sessions.rs");
        let signature = ["pub(crate) async fn get_", "session_messages("].concat();
        let head = src
            .split(&signature)
            .nth(1)
            .expect("get_session_messages 必须能找到");
        let body = head.split("\n}\n").next().expect("找到命令体");
        let before_pool = body
            .split("spawn_blocking")
            .next()
            .expect("找到 spawn_blocking 之前的段")
            .to_string();
        assert!(
            body.contains("spawn_blocking"),
            "读正文要放阻塞线程池，不占异步工作线程：{body}"
        );
        assert!(
            body.contains("registry.clone()"),
            "锁里只拿注册表的克隆，不攥着锁做文件读写：{body}"
        );
        assert!(
            !before_pool.contains(".get_session_messages("),
            "适配器读取要发生在阻塞线程池里，不能在池外（振锁）先读：{before_pool}"
        );
    }

    /// v0.10.3 走查修复 B13：主会话的三样档案数据（是不是主会话 / 方案 / 往来）
    /// 也是 SQLite 读，跟着读正文一起进阻塞线程池——命令体里不得再有同步的
    /// `is_lead_session` / `adopted_plans` / `task_interactions` 直调（它们都
    /// 收进 `lead_projection_materials_off_thread` 里在池内做）。读源码钉住。
    #[test]
    fn get_session_messages_reads_lead_materials_off_thread() {
        // 先归一换行：仓库源是 CRLF，直接 split("\n}\n") 截不住函数尾，
        // 窗口会盖到 tests 模块自己、把本用例写的禁词字面量也咬进去。
        let src = include_str!("sessions.rs").replace("\r\n", "\n");
        let signature = ["pub(crate) async fn get_", "session_messages("].concat();
        let head = src
            .split(&signature)
            .nth(1)
            .expect("get_session_messages 必须能找到");
        let body = head.split("\n}\n").next().expect("找到命令体");
        assert!(
            body.contains("lead_projection_materials_off_thread"),
            "三样档案数据要经一次进阻塞池的入口拿：{body}"
        );
        for banned in ["is_lead_session(&", "adopted_plans(&", "task_interactions("] {
            assert!(
                !body.contains(banned),
                "命令体里不得同步直调 {banned}（SQLite 读要在阻塞线程池里）：{body}"
            );
        }
    }

    fn user_msg(text: &str) -> session::Message {
        session::Message {
            role: "user".to_string(),
            content: vec![session::ContentBlock::Text {
                text: text.to_string(),
                tool_ids: Vec::new(),
            }],
            timestamp: None,
            unsent: None,
            provider: None,
            model: None,
            origin: None,
        }
    }

    fn assistant_msg() -> session::Message {
        session::Message {
            role: "assistant".to_string(),
            content: vec![session::ContentBlock::Text {
                text: "回复".to_string(),
                tool_ids: Vec::new(),
            }],
            timestamp: None,
            unsent: None,
            provider: None,
            model: None,
            origin: None,
        }
    }

    /// v0.9.8 需求23：会话列表与正文读取共用同一份清理——用户消息里的注入块
    ///（装备目录 / 工具插件等）剥掉、工具块派生出 tool_ids；助手消息原样。
    #[test]
    fn strip_user_injected_blocks_cleans_user_text_only() {
        use crate::agent::internal_prompts::{
            EQUIP_CATALOG_CLOSE, EQUIP_CATALOG_OPEN, TOOL_BLOCK_CLOSE, TOOL_BLOCK_OPEN,
        };
        let user = user_msg(&format!(
            "这张图里有几根柱子？\n\n{EQUIP_CATALOG_OPEN}\n可装插件目录……\n{EQUIP_CATALOG_CLOSE}\n\n{TOOL_BLOCK_OPEN}\n## jishu-cli — 指南\n{TOOL_BLOCK_CLOSE}"
        ));
        let mut assistant = assistant_msg();
        if let session::ContentBlock::Text { text, .. } = &mut assistant.content[0] {
            *text = format!("{EQUIP_CATALOG_OPEN}助手回复里的块不剥{EQUIP_CATALOG_CLOSE}");
        }
        let mut messages = vec![user, assistant];
        super::strip_user_injected_blocks(&mut messages);

        let session::ContentBlock::Text { text, tool_ids } = &messages[0].content[0] else {
            panic!("用户消息应是文本块");
        };
        assert_eq!(text, "这张图里有几根柱子？");
        assert_eq!(tool_ids.as_slice(), ["jishu-cli".to_string()].as_slice());
        let session::ContentBlock::Text { text, .. } = &messages[1].content[0] else {
            panic!("助手消息应是文本块");
        };
        assert!(text.starts_with(EQUIP_CATALOG_OPEN), "助手消息原样");
    }

    /// v0.9.8 需求13：读取层指纹——同文本多份（total>uniq）即重复信号；
    /// 指纹取 user 首个 text block 前 12 字（中文按字符不按字节）。
    #[test]
    fn req13_fingerprints_detect_duplicates() {
        let fp: Req13Fingerprints = super::req13_user_fingerprints(&[
            user_msg("复测窗口期停止-第1轮"),
            assistant_msg(),
            user_msg("再发验证-1"),
            user_msg("复测窗口期停止-第1轮-tail"),
        ]);
        assert_eq!(fp.total, 3);
        assert_eq!(fp.uniq, 3, "三条各不相同");
        let dup: Req13Fingerprints = super::req13_user_fingerprints(&[
            user_msg("同一句话"),
            user_msg("同一句话"),
            assistant_msg(),
        ]);
        assert_eq!(dup.total, 2);
        assert_eq!(dup.uniq, 1, "同文本两份 → total>uniq 即重复");
        assert_eq!(dup.fps, vec!["同一句话".to_string(); 2]);
        // 无 user / 指纹截断到 12 字符。
        let empty = super::req13_user_fingerprints(&[assistant_msg()]);
        assert_eq!((empty.total, empty.uniq), (0, 0));
        let long = super::req13_user_fingerprints(&[user_msg("一二三四五六七八九十一二三四五")]);
        assert_eq!(long.fps[0].chars().count(), 12);
    }

    /// v0.9.8 评审修复轮 R2：读取层对账写进**应用日志**的那一行不含任何用户
    /// 消息文本——指纹只进日志中心。修前这一行带着全部用户消息的前 12 字，
    /// 每次打开会话都写进落盘的应用日志。
    #[test]
    fn session_read_log_line_has_no_user_text() {
        let secret = "服务器口令是hunter2不要外传";
        let fp =
            super::req13_user_fingerprints(&[user_msg(secret), assistant_msg(), user_msg(secret)]);
        assert_eq!((fp.total, fp.uniq), (2, 1), "前置：两条同开头的用户消息");
        let line = super::req13_log_line("sess-1", 3, &fp);
        let prefix: String = secret.chars().take(12).collect();
        assert!(
            !line.contains(&prefix),
            "应用日志不得带用户消息开头：{line}"
        );
        assert!(!line.contains("hunter2"), "{line}");
        assert!(!line.contains("口令"), "{line}");
        // 条数信息照旧：够判断「后端是否返回了重复」。
        assert!(line.contains("sid=sess-1"), "{line}");
        assert!(line.contains("total=3"), "{line}");
        assert!(line.contains("user=2"), "{line}");
        assert!(line.contains("uniq=1"), "{line}");
        assert!(line.contains("dup=true"), "{line}");
    }

    /// v0.9.7 需求6 F3：引用校验——项目内按扩展名返回类别（含多级子目录
    /// 下的文件）；越界（项目外/逃逸路径）拒绝。
    /// 第五轮评审 P2-6：项目目录扫描纯函数——剥包裹（路径自身尾部 '-'
    /// 不误剥）、无包裹目录/文件不收、排序稳定。
    #[test]
    fn scan_encoded_project_dirs_filters_and_strips() {
        let root = tempfile::tempdir().unwrap();
        for name in ["--D--foo---", "--B--bar--", "plain-dir", "--file--"] {
            let p = root.path().join(name);
            if name == "--file--" {
                std::fs::write(&p, b"x").unwrap(); // 文件不收（即便带包裹名）
            } else {
                std::fs::create_dir_all(&p).unwrap();
            }
        }
        let list = super::scan_encoded_project_dirs(root.path()).unwrap();
        assert_eq!(
            list,
            vec!["B--bar".to_string(), "D--foo-".to_string()],
            "只收包裹目录、精确剥包裹、按名排序"
        );
    }

    /// 第四轮评审 P2（根目录不存在返空）行为锚定——第五轮评审 P2-6 补用例。
    #[test]
    fn scan_encoded_project_dirs_missing_root_returns_empty() {
        let missing = std::env::temp_dir().join(format!("jishu-no-such-{}", uuid::Uuid::new_v4()));
        let list = super::scan_encoded_project_dirs(&missing).unwrap();
        assert!(list.is_empty(), "根目录不存在应返回空列表而非报错");
    }

    #[test]
    fn validate_preview_file_bounds_and_kind() {
        let root = std::env::temp_dir().join(format!("jishu-preview-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("docs").join("notes")).unwrap();
        std::fs::write(root.join("docs/design.html"), "<html></html>").unwrap();
        std::fs::write(root.join("docs").join("notes").join("guide.md"), "# ok").unwrap();
        std::fs::write(root.join("docs/shot.png"), b"png").unwrap();

        let html = super::validate_preview_file(
            root.join("docs/design.html").to_string_lossy().into_owned(),
            root.to_string_lossy().into_owned(),
            None,
        )
        .unwrap();
        assert!(matches!(html, PreviewFileKind::Html));

        // 多级子目录下的文件同样在项目根前缀之内。
        let md = super::validate_preview_file(
            root.join("docs")
                .join("notes")
                .join("guide.md")
                .to_string_lossy()
                .into_owned(),
            root.to_string_lossy().into_owned(),
            None,
        )
        .unwrap();
        assert!(matches!(md, PreviewFileKind::Markdown));

        let png = super::validate_preview_file(
            root.join("docs/shot.png").to_string_lossy().into_owned(),
            root.to_string_lossy().into_owned(),
            None,
        )
        .unwrap();
        assert!(matches!(png, PreviewFileKind::Image));

        // 项目外文件：拒绝（评审十八：错误串带机器前缀 + 中文正文保留）。
        let outside =
            std::env::temp_dir().join(format!("jishu-preview-out-{}.html", uuid::Uuid::new_v4()));
        std::fs::write(&outside, "<html></html>").unwrap();
        let err = super::validate_preview_file(
            outside.to_string_lossy().into_owned(),
            root.to_string_lossy().into_owned(),
            None,
        )
        .unwrap_err();
        assert!(err.starts_with("[out_of_scope]"), "unexpected: {err}");
        assert!(err.contains("超出项目范围"), "unexpected: {err}");

        // 不存在的文件：拒绝（[not_found] 前缀）。
        let err = super::validate_preview_file(
            root.join("docs/missing.html")
                .to_string_lossy()
                .into_owned(),
            root.to_string_lossy().into_owned(),
            None,
        )
        .unwrap_err();
        assert!(err.starts_with("[not_found]"), "unexpected: {err}");
        assert!(err.contains("文件不存在"), "unexpected: {err}");

        // 超大文本文件：拒绝（[too_large] 前缀，中文正文含「文件过大」回退子串）。
        let big = root.join("docs/big.md");
        let big_body = vec![b'a'; super::ARTIFACT_TEXT_PREVIEW_MAX_BYTES as usize + 1];
        std::fs::write(&big, big_body).unwrap();
        let err = super::validate_preview_file(
            big.to_string_lossy().into_owned(),
            root.to_string_lossy().into_owned(),
            None,
        )
        .unwrap_err();
        assert!(err.starts_with("[too_large]"), "unexpected: {err}");
        assert!(err.contains("文件过大"), "unexpected: {err}");
        let _ = std::fs::remove_file(&big);

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_file(&outside);
    }

    #[test]
    fn exports_binary_file_roundtrip() {
        // v0.9.2 测试期（mermaid PNG 导出）：base64 解码落盘往返。
        let path =
            std::env::temp_dir().join(format!("jishu-hub-export-bin-{}.png", std::process::id()));
        let payload: &[u8] = &[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0xFF];
        use base64::Engine as _;
        let b64 = base64::engine::general_purpose::STANDARD.encode(payload);
        super::export_binary_file(path.to_string_lossy().into_owned(), b64).unwrap();
        let written = std::fs::read(&path).unwrap();
        assert_eq!(written, payload);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn rejects_invalid_base64_export() {
        let err = super::export_binary_file(
            std::env::temp_dir()
                .join("jishu-hub-export-bin-bad.png")
                .to_string_lossy()
                .into_owned(),
            "!!not-base64!!".to_string(),
        )
        .unwrap_err();
        assert!(err.contains("base64"), "unexpected: {err}");
    }

    #[test]
    fn reads_text_file_preview() {
        let path =
            std::env::temp_dir().join(format!("jishu-hub-text-preview-{}.txt", std::process::id()));
        std::fs::write(&path, "line 1\nline 2").unwrap();

        let preview = tauri::async_runtime::block_on(super::read_text_file(
            path.to_string_lossy().to_string(),
        ))
        .unwrap();

        assert_eq!(preview.content, "line 1\nline 2");
        assert!(!preview.truncated);
        assert_eq!(preview.size, 13);

        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn inserts_interaction_blocks_into_last_assistant_jsonl_message() {
        let input = r#"{"type":"user","message":{"role":"user","content":[{"type":"text","text":"start"}]}}
{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Before"},{"type":"text","text":"After"}]}}"#;
        let interactions = vec![serde_json::json!({
            "index": 1,
            "prompt": "Choose implementation order",
            "options": [{"option_id": "backend", "label": "Backend first"}],
            "answer": "Backend first",
            "selected_options": ["backend"],
            "origin": "acp_elicitation"
        })];

        let output =
            crate::session::insert_interaction_blocks_into_jsonl(input, interactions).unwrap();
        let last_line = output.lines().last().unwrap();
        let value: serde_json::Value = serde_json::from_str(last_line).unwrap();
        let content = value["message"]["content"].as_array().unwrap();

        assert_eq!(content[0]["text"], "Before");
        assert_eq!(content[1]["type"], "interaction");
        assert_eq!(content[1]["prompt"], "Choose implementation order");
        assert_eq!(content[2]["text"], "After");
    }

    #[test]
    fn inserts_interaction_blocks_next_to_matching_tool_use_not_final_summary() {
        let input = r#"{"type":"user","message":{"role":"user","content":[{"type":"text","text":"start"}]}}
{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Intro"},{"type":"tool_use","id":"call_abc","name":"AskUserQuestion","input":{}}]}}
{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Final summary"}]}}"#;
        let interactions = vec![serde_json::json!({
            "index": 99,
            "request_id": "call_abc:1",
            "prompt": "Choose implementation order",
            "options": [],
            "answer": "Backend first",
            "selected_options": ["backend"],
            "origin": "acp_elicitation"
        })];

        let output =
            crate::session::insert_interaction_blocks_into_jsonl(input, interactions).unwrap();
        let lines = output.lines().collect::<Vec<_>>();
        let first_assistant: serde_json::Value = serde_json::from_str(lines[1]).unwrap();
        let first_content = first_assistant["message"]["content"].as_array().unwrap();
        let final_assistant: serde_json::Value = serde_json::from_str(lines[2]).unwrap();
        let final_content = final_assistant["message"]["content"].as_array().unwrap();

        assert_eq!(first_content[0]["text"], "Intro");
        assert_eq!(first_content[1]["type"], "interaction");
        assert_eq!(first_content[1]["request_id"], "call_abc:1");
        assert_eq!(first_content[2]["type"], "tool_use");
        assert_eq!(final_content.len(), 1);
        assert_eq!(final_content[0]["text"], "Final summary");
    }

    #[test]
    fn moves_existing_interaction_only_tail_into_previous_assistant_and_dedupes() {
        let input = r#"{"type":"user","message":{"role":"user","content":[{"type":"text","text":"start"}]}}
{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Before"},{"type":"text","text":"After"}]}}
{"type":"assistant","message":{"role":"assistant","content":[{"type":"interaction","prompt":"Choose implementation order","answer":"Backend first","options":[],"origin":"acp_elicitation"}]}}"#;
        let interactions = vec![serde_json::json!({
            "index": 1,
            "request_id": "17_0",
            "prompt": "Choose implementation order",
            "options": [],
            "answer": "Backend first",
            "selected_options": ["backend"],
            "origin": "acp_elicitation"
        })];

        let output =
            crate::session::insert_interaction_blocks_into_jsonl(input, interactions).unwrap();
        let lines = output.lines().collect::<Vec<_>>();
        assert_eq!(lines.len(), 2);

        let value: serde_json::Value = serde_json::from_str(lines[1]).unwrap();
        let content = value["message"]["content"].as_array().unwrap();
        let interaction_count = content
            .iter()
            .filter(|block| block["type"] == "interaction")
            .count();

        assert_eq!(interaction_count, 1);
        assert_eq!(content[0]["text"], "Before");
        assert_eq!(content[1]["type"], "interaction");
        assert_eq!(content[1]["request_id"], "17_0");
        assert_eq!(content[2]["text"], "After");
    }

    #[test]
    fn dedupes_interaction_blocks_by_question_and_answer_when_request_ids_differ() {
        let input = r#"{"type":"user","message":{"role":"user","content":[{"type":"text","text":"start"}]}}
{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Before"},{"type":"text","text":"After"}]}}"#;
        let interactions = vec![
            serde_json::json!({
                "index": 1,
                "request_id": "0_1",
                "prompt": "Why did the hair stay dry?",
                "options": [],
                "answer": "Bald",
                "selected_options": ["Bald"],
                "origin": "acp_elicitation"
            }),
            serde_json::json!({
                "index": 1,
                "request_id": "duplicate_1",
                "prompt": "Why did the hair stay dry?",
                "options": [],
                "answer": "Bald",
                "selected_options": ["Bald"],
                "origin": "acp_elicitation"
            }),
        ];

        let output =
            crate::session::insert_interaction_blocks_into_jsonl(input, interactions).unwrap();
        let last_line = output.lines().last().unwrap();
        let value: serde_json::Value = serde_json::from_str(last_line).unwrap();
        let content = value["message"]["content"].as_array().unwrap();
        let interactions = content
            .iter()
            .filter(|block| block["type"] == "interaction")
            .collect::<Vec<_>>();

        assert_eq!(interactions.len(), 1);
        assert_eq!(interactions[0]["request_id"], "0_1");
        assert_eq!(interactions[0]["prompt"], "Why did the hair stay dry?");
    }

    /// 常规会话列表去掉打了标的会话；没有标记时原样返回。
    #[test]
    fn the_regular_session_list_leaves_out_marked_lead_sessions() {
        use super::without_lead_sessions;
        let row = |id: &str| session::Session {
            id: id.to_string(),
            path: std::path::PathBuf::new(),
            messages: Vec::new(),
            started_at: None,
            display_name: None,
            last_active: None,
            project_path: None,
            agent_id: None,
        };
        let sessions = vec![row("plain-a"), row("lead-1"), row("plain-b"), row("lead-2")];

        let lead: std::collections::HashSet<String> =
            ["lead-1", "lead-2"].into_iter().map(String::from).collect();
        let ids: Vec<String> = without_lead_sessions(sessions.clone(), &lead)
            .into_iter()
            .map(|s| s.id)
            .collect();
        assert_eq!(ids, ["plain-a", "plain-b"], "打了标的去掉，顺序不变");

        let none = std::collections::HashSet::new();
        let ids: Vec<String> = without_lead_sessions(sessions, &none)
            .into_iter()
            .map(|s| s.id)
            .collect();
        assert_eq!(
            ids,
            ["plain-a", "lead-1", "plain-b", "lead-2"],
            "没有标记时原样返回"
        );
    }

    /// v0.10.1 需求11：常规会话列表每条带上「归档了没有」，顺序不变；线上是摊平的（会话原来的每个字段
    /// 加一个 `archived`，不多包一层）。
    #[test]
    fn the_session_list_item_is_flat_on_the_wire_and_marks_archived_sessions() {
        use super::with_archived_marks;
        let row = |id: &str| session::Session {
            id: id.to_string(),
            path: std::path::PathBuf::new(),
            messages: Vec::new(),
            started_at: None,
            display_name: None,
            last_active: None,
            project_path: None,
            agent_id: None,
        };
        let archived: std::collections::HashSet<String> =
            ["a-2"].into_iter().map(String::from).collect();
        let items = with_archived_marks(vec![row("a-1"), row("a-2"), row("a-3")], &archived);
        assert_eq!(
            items
                .iter()
                .map(|item| (item.session.id.as_str(), item.archived))
                .collect::<Vec<_>>(),
            [("a-1", false), ("a-2", true), ("a-3", false)]
        );
        let wire = serde_json::to_value(&items[1]).unwrap();
        assert_eq!(wire["id"], "a-2", "会话原来的字段还在最外层");
        assert_eq!(wire["archived"], true, "归档标记和它们在同一层");
        assert!(wire.get("session").is_none(), "没有多包一层");

        let none = std::collections::HashSet::new();
        assert!(
            !with_archived_marks(vec![row("a-2")], &none)[0].archived,
            "不在标记表里的就是没归档"
        );
    }
}

/// v0.9.4 需求6 v2：为会话生成 AI 标题（LLM 一次性补全，结果以 pi 原生
/// session_info 条目落 JSONL）。幂等：已有命名（AI/用户重命名）返回 None；
/// 全程 fail-soft——失败静默（标题回落 smart_summary 规则截断），前端
/// 回合完成后触发一次。
#[tauri::command]
pub(crate) async fn session_generate_title(session_id: String) -> Result<Option<String>, String> {
    Ok(crate::agent::jishu_self::session_title::generate_and_persist(&session_id).await)
}

// ── 二十三轮（用户裁决 2026-11-15）：hub 级能力面——插件 ctx.hub 数据源 ──

/// 插件会话摘要（ctx.hub.listSessions 的返回行；跨会话/跨项目只读面）。
#[derive(serde::Serialize)]
pub(crate) struct HubPluginSession {
    pub id: String,
    pub title: String,
    pub agent_id: Option<String>,
    pub project_path: Option<String>,
    pub started_at: Option<String>,
    pub last_active: Option<String>,
    pub message_count: usize,
    /// usage.db 精确记账 join（无记录时 None——旧会话/未产生用量）。
    pub total_cost: Option<f64>,
    pub tool_calls: Option<u64>,
}

/// 第四轮评审 P2 + 第五轮评审 P2-6：项目目录扫描提为可测纯函数——
/// 根目录不存在（全新安装零会话）返空列表（只读展示面优雅降级）；其他
/// 读取错误仍 fail loud；只收带 `--` 包裹的目录，剥包裹走单源
/// strip_session_dir_wrap（此前与 lib.rs 各持一份裸拷贝——改一处漏一处
/// 是修复轮被抓 P1 的高危形态）。排序保证列表稳定。
fn scan_encoded_project_dirs(root: &std::path::Path) -> Result<Vec<String>, String> {
    let dir = match std::fs::read_dir(root) {
        Ok(d) => d,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.to_string()),
    };
    let mut list: Vec<String> = dir
        .flatten()
        .filter(|e| e.path().is_dir())
        .filter(|e| e.file_name().to_string_lossy().starts_with("--"))
        .map(|e| crate::strip_session_dir_wrap(&e.file_name().to_string_lossy()))
        .collect();
    list.sort();
    Ok(list)
}

/// 跨项目（或指定项目）会话列表——插件开放能力（二十三轮）。
/// 复用 pi 会话解析（list_pi_sessions）；标题合并 ai-title 与用户重命名；
/// usage.db 按会话 join 花销/工具调用。只读，无写面。
#[tauri::command]
pub(crate) async fn hub_plugin_sessions(
    project_encoded: Option<String>,
) -> Result<Vec<HubPluginSession>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let names = hub::get_session_names().unwrap_or_default();
        // 项目集：指定单项目；否则全扫 sessions root 下的项目目录。
        let encoded_list: Vec<String> = match &project_encoded {
            Some(one) => vec![one.clone()],
            None => scan_encoded_project_dirs(
                &crate::agent::jishu_self::pi_session::pi_sessions_root()?,
            )?,
        };
        let mut out = Vec::new();
        for encoded in encoded_list {
            // 第四轮评审 P2：单项目解析失败局部化——目录损坏/半删等只丢
            // 该项目并留痕，不拖垮整个跨项目列表（失败局部化纪律）。
            let sessions = match crate::agent::jishu_self::pi_session::list_pi_sessions(&encoded) {
                Ok(s) => s,
                Err(e) => {
                    log::warn!("[hub] 跳过无法解析的项目目录 {encoded}: {e}");
                    continue;
                }
            };
            for s in sessions {
                // 第四轮评审 P2：usage join 用 get_optional——无记账记录返回
                // None（插件可区分「未记账」与「真零」），不再把缺记当零花。
                // 第五轮评审 P2-5：get_optional 现在上抛真实读错（仅查无此行
                // 折 None）——列表 join 场景局部化：warn 留痕后按未记账计，
                // 不拖垮跨项目列表（与单项目跳过同款失败局部化纪律）。
                let usage = match crate::usage_store::get_optional(&s.id) {
                    Ok(v) => v,
                    Err(e) => {
                        log::warn!("[hub] usage 读取失败，按未记账计 session {}: {e}", s.id);
                        None
                    }
                };
                out.push(HubPluginSession {
                    title: names
                        .get(&s.id)
                        .cloned()
                        .or_else(|| s.display_name.clone())
                        .unwrap_or_else(|| s.id.clone()),
                    id: s.id,
                    agent_id: s.agent_id.clone(),
                    project_path: s.project_path.clone(),
                    started_at: s.started_at.map(|t| t.to_rfc3339()),
                    last_active: s.last_active.map(|t| t.to_rfc3339()),
                    message_count: s.messages.len(),
                    total_cost: usage.as_ref().map(|u| u.total_cost),
                    tool_calls: usage.as_ref().map(|u| u.tool_calls),
                });
            }
        }
        // 全局按最近活跃倒序（跨项目口径）。
        out.sort_by(|a, b| b.last_active.cmp(&a.last_active));
        Ok(out)
    })
    .await
    .map_err(|e| format!("scan sessions failed: {e}"))?
}

/// 单会话精确用量（usage.db session_usage；ctx.hub.sessionStats 数据源）。
/// 第四轮评审 P2：无记录返回 None——修前薄注册 get 的全零口径使「无记账」
/// 与「真零」不可区分；get 本体语义不变（chat/mcp_server 老调用方零影响）。
#[tauri::command]
pub(crate) fn usage_session(
    session_id: String,
) -> Result<Option<crate::usage_store::SessionUsageRow>, String> {
    crate::usage_store::get_optional(&session_id)
}
