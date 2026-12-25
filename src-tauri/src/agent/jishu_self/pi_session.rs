use chrono::{DateTime, Utc};
use std::fs;
use std::path::{Path, PathBuf};

/// 按给定的 home 拼出来的那两个（只在用例里用；正式代码走下面带判定的两个）。
#[cfg(test)]
pub(crate) fn pi_session_dir_for_home(home: &Path, project_path: &str) -> PathBuf {
    pi_sessions_root_for_home(home).join(pi_encode_cwd(Path::new(project_path)))
}

#[cfg(test)]
pub(crate) fn pi_sessions_root_for_home(home: &Path) -> PathBuf {
    super::paths::agent_dir_for_home(home).join("sessions")
}

pub(crate) fn pi_sessions_root() -> Result<PathBuf, String> {
    Ok(super::paths::agent_dir()
        .map_err(|e| e.to_string())?
        .join("sessions"))
}

/// 这个项目的会话目录。和引擎写会话的目录是同一份——引擎的配置目录由拉起它时给的
/// 环境变量定（`paths::agent_dir_envs`），两边都从 `paths::agent_dir` 取，不会对不上。
pub(crate) fn pi_session_dir(project_path: &str) -> Result<PathBuf, String> {
    Ok(pi_sessions_root()?.join(pi_encode_cwd(Path::new(project_path))))
}

pub(crate) fn pi_encode_cwd(path: &Path) -> String {
    let value = path.display().to_string();
    let value = value.trim_start_matches(['/', '\\']);
    let value = value.replace(['/', '\\', ':'], "-");
    format!("--{value}--")
}

pub(crate) fn list_pi_sessions(encoded_name: &str) -> Result<Vec<crate::session::Session>, String> {
    let project_path = crate::project::decode_project_path(encoded_name);
    let session_dir = pi_session_dir(&project_path)?;
    if !session_dir.is_dir() {
        return Ok(Vec::new());
    }

    // v0.10.3 需求5 ⑤：读列表复用已有的解析结果（确认34）——每个文件先问解析缓存
    //（mtime/size 未变直接用缓存那份），没命中才全文解析。切回刚看过的项目时，
    // 列表不再把几百个会话文件重新解析一遍。
    let started = std::time::Instant::now();
    let mut sessions = Vec::new();
    let mut files = 0usize;
    let mut cache_hits = 0usize;
    for entry in fs::read_dir(&session_dir).map_err(|e| e.to_string())? {
        let path = entry.map_err(|e| e.to_string())?.path();
        if path.extension().map(|ext| ext == "jsonl").unwrap_or(false) {
            files += 1;
            let hit = session_parse_cache_peek_hit(&path);
            if let Some(mut session) = load_pi_session_cached(&path) {
                if hit {
                    cache_hits += 1;
                }
                session.last_active = file_modified_utc(&path);
                sessions.push(session);
            }
        }
    }

    sessions.sort_by_key(|s| std::cmp::Reverse(s.last_active));
    // 时序锚点（应用日志要带阶段起止与耗时）：读列表带文件数 / 缓存命中数 / 耗时（量数脚本按这一行对数）。
    log::info!(
        "[pi-session] list_sessions project={encoded_name} files={files} cache_hits={cache_hits} parsed={} took={}ms",
        files - cache_hits,
        started.elapsed().as_millis()
    );
    Ok(sessions)
}

/// Delete a Pi session scoped to the project's session directory
/// (v0.7.4 需求1 B4). The session id is matched by loading each JSONL in
/// the directory, so a forged or foreign id can never delete a file
/// outside its project dir. The interaction sidecar is removed with it.
pub(crate) fn delete_pi_session(session_id: &str, encoded_name: &str) -> Result<(), String> {
    let project_path = crate::project::decode_project_path(encoded_name);
    let session_dir = pi_session_dir(&project_path)?;
    delete_pi_session_in_dir(&session_dir, session_id)
}

pub(crate) fn delete_pi_session_in_dir(session_dir: &Path, session_id: &str) -> Result<(), String> {
    if !session_dir.is_dir() {
        return Err(format!("Pi session not found: {session_id}"));
    }

    let mut target: Option<PathBuf> = None;
    for entry in fs::read_dir(session_dir).map_err(|e| e.to_string())? {
        let path = entry.map_err(|e| e.to_string())?.path();
        if !path.extension().map(|ext| ext == "jsonl").unwrap_or(false) {
            continue;
        }
        if let Some(session) = load_pi_session(&path) {
            if session.id == session_id {
                target = Some(path);
                break;
            }
        }
    }

    let path = target.ok_or_else(|| format!("Pi session not found: {session_id}"))?;
    let sidecar = interaction_sidecar_path(&path);
    fs::remove_file(&path).map_err(|e| format!("Failed to delete session file: {e}"))?;
    if sidecar.is_file() {
        let _ = fs::remove_file(&sidecar);
    }
    // v0.10.1 评审修复 C3：工作树改写留下的整份备份（<会话文件>.worktree-bak）跟着会话文件走
    // ——会话删了，备份一起删，用户删掉的对话不再在磁盘上多留一份。
    let backup = super::pi_worktree::backup_path(&path);
    if backup.is_file() {
        let _ = fs::remove_file(&backup);
    }
    // v0.9.6 需求6 F3：会话删除联动清理 pending 记录（防孤儿条目）。
    crate::pending_messages::drop_session(session_id);
    Ok(())
}

/// v0.9.6 需求4 补充⑤③：会话消息解析缓存（切标签秒回）。
/// get_session_messages 每次全量解析 JSONL（大会话数百 ms~秒级），前端虽有
/// session-cache 但仅覆盖本生命周期打开过的会话；跨项目切换/重启后首次
/// 仍要付全量解析。此处按 (mtime, size) 缓存解析结果——文件未变直接返回
/// 克隆（克隆成本远低于解析）。
///
/// v0.10.3 需求5 ⑤：缓存从「只存消息」扩成「存整份解析结果」（Session，含
/// 标题 / 起始时间——读列表要用的就是这些），读列表与读正文共用同一份缓存：
/// 打开过的会话在列表里不再重解析，列过一遍的项目再切回时正文也不再重解析。
///
/// v0.10.3 走查修复 O2：满了不再 `clear()` 全清（连热的一起丢、下次切换全部
/// 重解析）——换简单 LRU，逐出最近最少使用的那一份；条数上限与内存量估算
/// 记在决策清单（E(走查C)-k）。
struct ParseCacheEntry {
    mtime: std::time::SystemTime,
    size: u64,
    session: crate::session::Session,
    /// 最近一次被使用的时刻（LRU 依据：满了逐这个时刻最旧的）。
    last_used: std::time::Instant,
}

/// 解析缓存的条数上限（走查修复 O2 登记的代定 E(走查C)-k）：每份是整段会话
/// 的解析结果，大会话几 MB、小会话几十 KB，按平均 1~3 MB 估、64 份 ≈ 一百多
/// MB 封顶；不够再调这个数。
const PARSE_CACHE_CAP: usize = 64;

fn parse_cache() -> &'static std::sync::Mutex<std::collections::HashMap<PathBuf, ParseCacheEntry>> {
    static CACHE: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<PathBuf, ParseCacheEntry>>,
    > = std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// 文件的 (mtime, size) 与缓存条目一致（即「读它会命中缓存」）——只探测，不克隆。
/// 读列表用它计缓存命中数（日志 / 量数用）；命中数是计数，不是读取路径本身。
fn session_parse_cache_peek_hit(path: &Path) -> bool {
    let Some(meta) = fs::metadata(path).ok() else {
        return false;
    };
    let Ok(mtime) = meta.modified() else {
        return false;
    };
    let size = meta.len();
    let cache = parse_cache().lock().unwrap_or_else(|e| e.into_inner());
    cache
        .get(path)
        .is_some_and(|entry| entry.mtime == mtime && entry.size == size)
}

/// 命中缓存（文件 mtime/size 未变）→ 返回整份解析结果的克隆；未命中返回 None。
/// 命中会刷新该条的「最近使用」时刻（LRU 依据）。
fn session_parse_cache_get(path: &Path) -> Option<crate::session::Session> {
    let meta = fs::metadata(path).ok()?;
    let mtime = meta.modified().ok()?;
    let size = meta.len();
    let mut cache = parse_cache().lock().unwrap_or_else(|e| e.into_inner());
    let entry = cache.get_mut(path)?;
    if entry.mtime == mtime && entry.size == size {
        entry.last_used = std::time::Instant::now();
        Some(entry.session.clone())
    } else {
        None
    }
}

/// 写入缓存：已存在（热条目）直接覆盖；超上限时只逐出「最近最少使用」的
/// 那一份（走查修复 O2，不再全清）。
fn session_parse_cache_put(path: &Path, session: crate::session::Session) {
    let Ok(meta) = fs::metadata(path) else { return };
    let Ok(mtime) = meta.modified() else { return };
    let size = meta.len();
    let mut cache = parse_cache().lock().unwrap_or_else(|e| e.into_inner());
    if !cache.contains_key(path) && cache.len() >= PARSE_CACHE_CAP {
        // 逐最近使用时刻最旧的一份；条目拿不到时刻的当最旧（先走）。
        let victim = cache
            .iter()
            .min_by_key(|(_, entry)| entry.last_used)
            .map(|(path, _)| path.clone());
        if let Some(victim) = victim {
            cache.remove(&victim);
        }
    }
    cache.insert(
        path.to_path_buf(),
        ParseCacheEntry {
            mtime,
            size,
            session,
            last_used: std::time::Instant::now(),
        },
    );
}

/// 读一份会话文件，解析结果走缓存（mtime/size 未变直接用缓存那份）——
/// 读列表与读正文共用这一个入口（v0.10.3 需求5 ⑤）。缓存里存的是「纯解析结果」
/// （含 sidecar 交互并入、提示判定，不含 pending 对账——那份每次照跑）。
fn load_pi_session_cached(path: &Path) -> Option<crate::session::Session> {
    if let Some(cached) = session_parse_cache_get(path) {
        return Some(cached);
    }
    let session = load_pi_session(path)?;
    session_parse_cache_put(path, session.clone());
    Some(session)
}

/// 这个会话自己的记录文件在哪（v0.10.1 需求6，D16 乙：切换智能体时把路径告诉接手的智能体）。
/// 找法和读消息同一套（见 [`load_pi_session_messages`]）：文件名后缀像、会话头真的是它才算。找不到 → None。
pub(crate) fn find_pi_session_file(session_id: &str, encoded_name: &str) -> Option<PathBuf> {
    if session_id.trim().is_empty() {
        return None;
    }
    let project_path = crate::project::decode_project_path(encoded_name);
    find_pi_session_file_in_dir(&pi_session_dir(&project_path).ok()?, session_id)
}

/// [`find_pi_session_file`] 的正身：只在这个项目自己的会话目录里找。
fn find_pi_session_file_in_dir(session_dir: &Path, session_id: &str) -> Option<PathBuf> {
    let suffix = format!("_{session_id}.jsonl");
    for entry in fs::read_dir(session_dir).ok()? {
        let path = entry.ok()?.path();
        let name = path.file_name().and_then(|name| name.to_str());
        if !name.is_some_and(|name| name.ends_with(&suffix)) {
            continue;
        }
        if read_session_header(&path).is_some_and(|(id, _)| id == session_id) {
            return Some(path);
        }
    }
    None
}

pub(crate) fn load_pi_session_messages(
    session_id: &str,
    encoded_name: &str,
) -> Result<Vec<crate::session::Message>, String> {
    // Note: `session_id` here is the id Pi stores inside the JSONL
    // (the value of `{"type":"session","id":"…"}`), NOT the
    // filename. Pi writes each session as
    // `<utc-timestamp>_<session-id>.jsonl`, and the GUI lists
    // sessions using the inner `session.id` (the short one).
    let project_path = crate::project::decode_project_path(encoded_name);
    let session_dir = pi_session_dir(&project_path)?;
    // v0.10.3 需求5 ④：不再逐个全文解析直到会话号对上——先按文件名后缀 + 首行
    // 会话头定位（每个文件只读一行，`find_pi_session_file_in_dir` 本来就有，
    // 读正文此前没用它），找到再读那一个文件（解析结果走缓存，⑤）。
    let started = std::time::Instant::now();
    let path = find_pi_session_file_in_dir(&session_dir, session_id)
        .ok_or_else(|| format!("Pi session not found: {session_id}"))?;
    let session = load_pi_session_cached(&path)
        .ok_or_else(|| format!("Pi session not found: {session_id}"))?;
    // 时序锚点（应用日志要带阶段起止与耗时）：读正文带定位结果与耗时（量数脚本按这一行对数）。
    log::info!(
        "[pi-session] load_messages sid={session_id} file={} took={}ms",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("?"),
        started.elapsed().as_millis()
    );
    Ok(session_messages_with_pending(session_id, &path, session))
}

/// 会话文件 → 界面消息列表：解析结果（缓存命中则复用）+ 账本里仍未送达的
/// 消息。与账本对账的入口只此一处——按会话号找文件是它唯一的不可测部分，
/// 所以拆在外面，这里只吃「已找到的文件」。
pub(crate) fn session_messages_with_pending(
    session_id: &str,
    path: &Path,
    session: crate::session::Session,
) -> Vec<crate::session::Message> {
    // v0.9.6 需求4 补充⑤③：解析缓存命中（mtime/size 未变）——跳过 JSONL
    // 全量重解析，直接用缓存消息（切标签秒回）。注意：缓存的是**纯 JSONL
    // 解析结果**（不含 F3 pending 并入条目——pending 对账每次照跑，避免 ack
    // 后缓存残留）。
    // v0.10.3 需求5 ⑤：调用方喂进来的 session 已是「缓存或刚解析」的最新一份
    //（生产路径走 load_pi_session_cached：命中时它就是缓存那份的克隆）——
    // 这里不再查一遍缓存（多克隆一整份），按「文件在不在缓存里」分流：
    // 在 → 善用调用方那份；不在 → 先存再取。直接喂解析结果的调用方（测试等）同形。
    let mut messages = match session_parse_cache_peek_hit(path) {
        true => session.messages,
        false => {
            session_parse_cache_put(path, session.clone());
            session.messages
        }
    };
    // v0.9.6 需求6 F3：与 hub 侧 pending 记录对账——已有落盘回执的清除
    // （ack 丢失兜底）；未落盘的（pi 受理后回合未启动：压缩预检/钩子挂死、
    // 进程被杀）并入消息列表尾部，重启后用户消息不丢。
    // v0.9.8 评审修复轮 R2（C2）：对账按**顺序与时间**，不比文本——技能
    // 命令、提示模板是展开后才落盘，按文本相等去认账，每发一条就多一条
    // 销不掉的「未送达」。这里给出的是会话文件里用户消息的落盘时刻。
    let persisted_user_at = persisted_user_message_at(&messages);
    for pending in crate::pending_messages::dedupe_against(session_id, &persisted_user_at) {
        messages.push(crate::session::Message {
            role: "user".to_string(),
            content: vec![crate::session::ContentBlock::Text {
                text: pending.content,
                tool_ids: Vec::new(),
            }],
            timestamp: Some(pending.sent_at),
            unsent: Some(true),
            provider: None,
            model: None,
            origin: None,
        });
    }
    // v0.10.1 需求1 D11 甲：四类提示的开关只管画不画——判定读文件时已经算完（缓存的也是带提示的），
    // 这里按现在的开关筛。没有提示的消息不白读设置文件。
    if crate::agent::jishu_self::session_notices::has_notices(&messages) {
        crate::agent::jishu_self::session_notices::retain_enabled_notices(
            &mut messages,
            crate::agent::jishu_self::session_notices::notice_switches_now(),
        );
    }
    messages
}

/// 会话文件里**用户消息**的落盘时刻（毫秒）。账本拿它认回执（见
/// `pending_messages::dedupe_against` 与回合发起前的对账），所以哪些条目算
/// 「用户消息落盘」必须卡准：
/// - 只认引擎记的 role=user 消息。工具结果在界面模型里也归在用户名下
///   （`parse_pi_message` 把 role 映射成 "user"，渲染在用户气泡下），但它不是
///   用户消息的落盘回执——算进来会把还在等回执的账错销掉。助手消息、失败
///   尝试（模型限流 429 这类 errorMessage-only 记录）更不是。
/// - 时刻取**消息自己的** `timestamp`（引擎写进 `message.timestamp` 的毫秒，
///   与 hub 记账同为本机墙钟）；条目的 timestamp 只在消息自己没带时才用
///   （`parse_pi_message` 的回退）。引擎的重试/报错条目上两者可能不同。
fn persisted_user_message_at(messages: &[crate::session::Message]) -> Vec<i64> {
    messages
        .iter()
        .filter(|message| message.role == "user" && !is_tool_result_message(message))
        .filter_map(|message| message.timestamp)
        .collect()
}

/// 界面模型里由工具结果条目变来的那条「user」消息（内容只有一块工具结果）。
fn is_tool_result_message(message: &crate::session::Message) -> bool {
    matches!(
        message.content.first(),
        Some(crate::session::ContentBlock::ToolResult { .. })
    )
}

/// 按会话号取会话文件里用户消息的落盘时刻（给回合发起前的对账用；找不到
/// 文件 / 读不了 → 空，调用方按「没有证据」处理）。
pub(crate) fn persisted_user_message_at_for_session(session_id: &str) -> Vec<i64> {
    let Ok(agent_dir) = super::paths::agent_dir() else {
        return Vec::new();
    };
    persisted_user_message_at_in_agent_dir(&agent_dir, session_id)
}

pub(crate) fn persisted_user_message_at_in_agent_dir(
    agent_dir: &Path,
    session_id: &str,
) -> Vec<i64> {
    find_pi_session_file_in_agent_dir(agent_dir, session_id)
        .and_then(|path| load_pi_session(&path))
        .map(|session| persisted_user_message_at(&session.messages))
        .unwrap_or_default()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PiSessionLocation {
    pub(crate) session_id: String,
    pub(crate) session_dir: PathBuf,
    pub(crate) project_path: String,
    pub(crate) path: PathBuf,
}

pub(crate) fn find_pi_session_location(session_id: &str) -> Result<PiSessionLocation, String> {
    let agent_dir = super::paths::agent_dir().map_err(|e| e.to_string())?;
    find_pi_session_location_in_agent_dir(&agent_dir, session_id)
}

pub(crate) fn find_pi_session_location_in_agent_dir(
    agent_dir: &Path,
    session_id: &str,
) -> Result<PiSessionLocation, String> {
    let sessions_root = agent_dir.join("sessions");
    if !sessions_root.is_dir() {
        return Err(format!("Pi session not found: {session_id}"));
    }

    for project_entry in fs::read_dir(&sessions_root).map_err(|e| e.to_string())? {
        let project_dir = project_entry.map_err(|e| e.to_string())?.path();
        if !project_dir.is_dir() {
            continue;
        }

        for entry in fs::read_dir(&project_dir).map_err(|e| e.to_string())? {
            let path = entry.map_err(|e| e.to_string())?.path();
            if !path.extension().map(|ext| ext == "jsonl").unwrap_or(false) {
                continue;
            }

            if let Some(session) = load_pi_session(&path) {
                if session.id == session_id {
                    let project_path = session.project_path.unwrap_or_else(|| {
                        project_dir
                            .file_name()
                            .and_then(|name| name.to_str())
                            .map(crate::project::decode_project_path)
                            .unwrap_or_default()
                    });
                    return Ok(PiSessionLocation {
                        session_id: session.id,
                        session_dir: project_dir.clone(),
                        project_path,
                        path,
                    });
                }
            }
        }
    }

    Err(format!("Pi session not found: {session_id}"))
}

/// 按会话号找会话文件。pi 的会话文件名恒为 `<时间戳>_<会话号>.jsonl`（引擎
/// 建文件就这么命名，分叉出来的新会话同理）：先按文件名后缀筛，再只读命中
/// 文件的首行核对会话号——文件名像、会话头不是的不算。找不到 → None。
pub(crate) fn find_pi_session_file_in_agent_dir(
    agent_dir: &Path,
    session_id: &str,
) -> Option<PathBuf> {
    let sessions_root = agent_dir.join("sessions");
    if !sessions_root.is_dir() {
        return None;
    }
    let suffix = format!("_{session_id}.jsonl");
    for project_entry in fs::read_dir(&sessions_root).ok()? {
        let project_dir = project_entry.ok()?.path();
        if !project_dir.is_dir() {
            continue;
        }
        for entry in fs::read_dir(&project_dir).ok()? {
            let path = entry.ok()?.path();
            let name = path.file_name().and_then(|name| name.to_str());
            if !name.is_some_and(|name| name.ends_with(&suffix)) {
                continue;
            }
            if read_session_header(&path).is_some_and(|(id, _)| id == session_id) {
                return Some(path);
            }
        }
    }
    None
}

/// 会话文件首行（会话头）。只读这一行，不把整个文件读进来。
/// 工作树那一头（`pi_worktree`）也拿它认会话的工作目录。
pub(super) fn read_session_header(path: &Path) -> Option<(String, String)> {
    let mut first_line = String::new();
    std::io::BufRead::read_line(
        &mut std::io::BufReader::new(fs::File::open(path).ok()?),
        &mut first_line,
    )
    .ok()?;
    parse_session_header(&first_line)
}

/// 会话文件首行（会话头）：`{"type":"session","id":…,"cwd":…}` → (会话号, 项目根)。
fn parse_session_header(line: &str) -> Option<(String, String)> {
    let value: serde_json::Value = serde_json::from_str(line.trim()).ok()?;
    if value.get("type").and_then(|v| v.as_str()) != Some("session") {
        return None;
    }
    let id = value.get("id")?.as_str()?.to_string();
    let cwd = value.get("cwd")?.as_str()?.to_string();
    Some((id, cwd))
}

pub(crate) fn persist_pi_interaction_blocks(
    session_id: &str,
    interactions: Vec<serde_json::Value>,
) -> Result<(), String> {
    let location = find_pi_session_location(session_id)?;
    persist_pi_interaction_blocks_at_path(&location.path, interactions)
}

fn interaction_sidecar_path(session_path: &Path) -> PathBuf {
    session_path.with_extension("jishu-interactions")
}

fn pi_interaction_key(value: &serde_json::Value) -> String {
    if let Some(request_id) = value
        .get("request_id")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return format!("request:{request_id}");
    }
    format!(
        "legacy:{}\n{}\n{}",
        value
            .get("origin")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default(),
        value
            .get("prompt")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default(),
        value
            .get("answer")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default(),
    )
}

fn pi_interaction_tool_name(name: &str) -> bool {
    let normalized = name
        .rsplit(['/', ':'])
        .next()
        .unwrap_or(name)
        .replace('-', "_")
        .to_ascii_lowercase();
    matches!(
        normalized.as_str(),
        "request_user_input"
            | "ask_user"
            | "ask_user_input"
            | "askuserquestion"
            | "ask_user_question"
            | "ask_question"
            | "ask_choice"
            | "choice_question"
    )
}

fn pi_tool_call_prompt(item: &serde_json::Value) -> Option<&str> {
    let arguments = item.get("arguments").or_else(|| item.get("input"))?;
    ["question", "prompt", "title"]
        .into_iter()
        .find_map(|key| arguments.get(key).and_then(serde_json::Value::as_str))
}

fn add_pi_interaction_anchor(
    session_path: &Path,
    interaction: &mut serde_json::Value,
    existing: &[serde_json::Value],
) {
    let Some(object) = interaction.as_object_mut() else {
        return;
    };
    if object.contains_key("anchor_message_id") {
        return;
    }

    let prompt = object
        .get("prompt")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    let claimed_tool_calls = existing
        .iter()
        .filter_map(|value| value.get("anchor_tool_call_id"))
        .filter_map(serde_json::Value::as_str)
        .collect::<std::collections::HashSet<_>>();
    let Ok(content) = fs::read_to_string(session_path) else {
        return;
    };
    let mut matching_anchor = None;

    'messages: for line in content.lines().filter(|line| !line.trim().is_empty()) {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        if !matches!(
            value.get("type").and_then(serde_json::Value::as_str),
            Some("message") | Some("message_start") | Some("message_end")
        ) {
            continue;
        }
        let Some(message) = value.get("message") else {
            continue;
        };
        if message.get("role").and_then(serde_json::Value::as_str) != Some("assistant") {
            continue;
        }
        let Some(message_id) = value.get("id").and_then(serde_json::Value::as_str) else {
            continue;
        };

        let Some(items) = message.get("content").and_then(serde_json::Value::as_array) else {
            continue;
        };
        for item in items {
            let Some(name) = item.get("name").and_then(serde_json::Value::as_str) else {
                continue;
            };
            let Some(tool_call_id) = item.get("id").and_then(serde_json::Value::as_str) else {
                continue;
            };
            if pi_interaction_tool_name(name)
                && !claimed_tool_calls.contains(tool_call_id)
                && pi_tool_call_prompt(item).map(str::trim) == Some(prompt)
            {
                matching_anchor = Some((message_id.to_string(), tool_call_id.to_string()));
                break 'messages;
            }
        }
    }

    if let Some((message_id, tool_call_id)) = matching_anchor {
        object.insert(
            "anchor_message_id".to_string(),
            serde_json::json!(message_id),
        );
        object.insert(
            "anchor_tool_call_id".to_string(),
            serde_json::json!(tool_call_id),
        );
    } else if let Some(message_id) = last_pi_assistant_message_id(&content) {
        object.insert(
            "anchor_message_id".to_string(),
            serde_json::json!(message_id),
        );
    }
}

fn last_pi_assistant_message_id(content: &str) -> Option<String> {
    content
        .lines()
        .filter(|line| !line.trim().is_empty())
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .filter(|value| {
            matches!(
                value.get("type").and_then(serde_json::Value::as_str),
                Some("message") | Some("message_start") | Some("message_end")
            ) && value
                .get("message")
                .and_then(|message| message.get("role"))
                .and_then(serde_json::Value::as_str)
                == Some("assistant")
        })
        .filter_map(|value| {
            value
                .get("id")
                .and_then(serde_json::Value::as_str)
                .map(str::to_string)
        })
        .next_back()
}

fn persist_pi_interaction_blocks_at_path(
    session_path: &Path,
    interactions: Vec<serde_json::Value>,
) -> Result<(), String> {
    if !session_path.is_file()
        || session_path.extension().and_then(|value| value.to_str()) != Some("jsonl")
    {
        return Err("Pi interaction persistence requires an existing session JSONL".to_string());
    }

    let sidecar = interaction_sidecar_path(session_path);
    let mut entries = if sidecar.exists() {
        fs::read_to_string(&sidecar)
            .map_err(|error| format!("Failed to read Pi interaction sidecar: {error}"))?
            .lines()
            .filter(|line| !line.trim().is_empty())
            .map(|line| {
                serde_json::from_str::<serde_json::Value>(line)
                    .map_err(|error| format!("Invalid Pi interaction sidecar entry: {error}"))
            })
            .collect::<Result<Vec<_>, _>>()?
    } else {
        Vec::new()
    };

    for mut interaction in interactions {
        let key = pi_interaction_key(&interaction);
        if let Some(previous) = entries
            .iter()
            .find(|existing| pi_interaction_key(existing) == key)
        {
            if let (Some(object), Some(previous_object)) =
                (interaction.as_object_mut(), previous.as_object())
            {
                for field in ["anchor_message_id", "anchor_tool_call_id"] {
                    if !object.contains_key(field) {
                        if let Some(value) = previous_object.get(field) {
                            object.insert(field.to_string(), value.clone());
                        }
                    }
                }
            }
        }
        add_pi_interaction_anchor(session_path, &mut interaction, &entries);
        if let Some(object) = interaction.as_object_mut() {
            object.insert("type".to_string(), serde_json::json!("interaction"));
        }
        entries.retain(|existing| pi_interaction_key(existing) != key);
        entries.push(interaction);
    }

    let mut serialized = entries
        .iter()
        .map(serde_json::to_string)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())?
        .join("\n");
    if !serialized.is_empty() {
        serialized.push('\n');
    }
    crate::util::atomic_write(&sidecar, serialized.as_bytes())
        .map_err(|error| format!("Failed to write Pi interaction sidecar: {error}"))
}

fn merge_pi_interaction_sidecar(session_path: &Path, messages: &mut Vec<crate::session::Message>) {
    let sidecar = interaction_sidecar_path(session_path);
    let Ok(content) = fs::read_to_string(&sidecar) else {
        return;
    };
    let session_content = fs::read_to_string(session_path).unwrap_or_default();
    let message_positions = pi_message_positions(&session_content);
    let mut replaced_tool_calls = std::collections::HashSet::new();
    let mut anchored_blocks: Vec<(usize, crate::session::ContentBlock)> = Vec::new();
    let mut fallback_blocks = Vec::new();

    for line in content.lines().filter(|line| !line.trim().is_empty()) {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            log::warn!(
                "Ignoring invalid Pi interaction sidecar entry for {:?}",
                session_path
            );
            continue;
        };
        let Ok(block @ crate::session::ContentBlock::Interaction { .. }) =
            serde_json::from_value::<crate::session::ContentBlock>(value.clone())
        else {
            log::warn!(
                "Ignoring invalid Pi interaction sidecar entry for {:?}",
                session_path
            );
            continue;
        };

        let anchored_tool_call_id = value
            .get("anchor_tool_call_id")
            .and_then(serde_json::Value::as_str);
        let prompt = value
            .get("prompt")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default();
        let tool_call_id = anchored_tool_call_id
            .map(str::to_string)
            .or_else(|| find_pi_interaction_tool(messages, prompt, &replaced_tool_calls));

        if let Some(tool_call_id) = tool_call_id {
            if replace_pi_interaction_tool(messages, &tool_call_id, block.clone()) {
                replaced_tool_calls.insert(tool_call_id);
                continue;
            }
        }
        if let Some(message_index) = value
            .get("anchor_message_id")
            .and_then(serde_json::Value::as_str)
            .and_then(|message_id| message_positions.get(message_id))
            .copied()
        {
            anchored_blocks.push((message_index, block));
        } else {
            fallback_blocks.push(block);
        }
    }

    for (message_index, block) in anchored_blocks {
        if let Some(message) = messages.get_mut(message_index) {
            message.content.push(block);
        } else {
            fallback_blocks.push(block);
        }
    }

    if !replaced_tool_calls.is_empty() {
        for message in messages.iter_mut() {
            message.content.retain(|block| {
                !matches!(
                    block,
                    crate::session::ContentBlock::ToolResult { tool_use_id, .. }
                        if replaced_tool_calls.contains(tool_use_id)
                )
            });
        }
        messages.retain(|message| !message.content.is_empty());
    }
    if fallback_blocks.is_empty() {
        return;
    }

    if let Some(message) = messages
        .iter_mut()
        .rev()
        .find(|message| message.role == "assistant")
    {
        message.content.extend(fallback_blocks);
    } else {
        messages.push(crate::session::Message {
            role: "assistant".to_string(),
            content: fallback_blocks,
            timestamp: None,
            unsent: None,
            provider: None,
            model: None,
            origin: None,
        });
    }
}

fn pi_message_positions(content: &str) -> std::collections::HashMap<String, usize> {
    let mut positions = std::collections::HashMap::new();
    let mut last_message_was_error = false;
    let mut message_index = 0;

    for line in content.lines().filter(|line| !line.trim().is_empty()) {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        match value.get("type").and_then(serde_json::Value::as_str) {
            Some("message") | Some("message_start") | Some("message_end") => {
                let entry_timestamp = value
                    .get("timestamp")
                    .and_then(serde_json::Value::as_str)
                    .and_then(parse_rfc3339_millis);
                let Some(message) = value
                    .get("message")
                    .and_then(|message| parse_pi_message(message, entry_timestamp))
                else {
                    continue;
                };
                // v0.9.1 需求14 测试期：与 parse_pi_session_jsonl 同步折叠连续
                // error 分隔线——被折叠的条目不占数组位置，索引不错位。
                let is_err = is_error_divider_message(&message);
                if is_err && last_message_was_error {
                    continue;
                }
                last_message_was_error = is_err;
                if let Some(id) = value.get("id").and_then(serde_json::Value::as_str) {
                    positions.insert(id.to_string(), message_index);
                }
                message_index += 1;
            }
            _ => {}
        }
    }

    positions
}

fn find_pi_interaction_tool(
    messages: &[crate::session::Message],
    prompt: &str,
    used: &std::collections::HashSet<String>,
) -> Option<String> {
    messages.iter().find_map(|message| {
        message.content.iter().find_map(|block| match block {
            crate::session::ContentBlock::ToolUse {
                id, name, input, ..
            } if pi_interaction_tool_name(name)
                && !used.contains(id)
                && ["question", "prompt", "title"]
                    .into_iter()
                    .find_map(|key| input.get(key).and_then(serde_json::Value::as_str))
                    .map(str::trim)
                    == Some(prompt.trim()) =>
            {
                Some(id.clone())
            }
            _ => None,
        })
    })
}

fn replace_pi_interaction_tool(
    messages: &mut [crate::session::Message],
    tool_call_id: &str,
    interaction: crate::session::ContentBlock,
) -> bool {
    for message in messages {
        if let Some(index) = message.content.iter().position(|block| {
            matches!(
                block,
                crate::session::ContentBlock::ToolUse { id, .. } if id == tool_call_id
            )
        }) {
            message.content[index] = interaction;
            return true;
        }
    }
    false
}

pub(crate) fn load_pi_session(path: &Path) -> Option<crate::session::Session> {
    let content = fs::read_to_string(path).ok()?;
    let mut session = parse_pi_session_jsonl(path, &content)?;
    merge_pi_interaction_sidecar(path, &mut session.messages);
    Some(session)
}

/// 子代理子会话的正文读取（v0.10.3 需求13 批次03，实测定的路线：机枢直读
/// 子会话落盘文件）。与主会话同一套解析（缓存命中复用，面板轮询吃得到）；
/// 不做 pending 对账——那是主会话的账，子会话没有 hub 侧 pending。解析失败
/// 如实报错（调用方给面板的提示用）。
pub(crate) fn load_pi_child_session_messages(
    path: &Path,
) -> Result<Vec<crate::session::Message>, String> {
    load_pi_session_cached(path)
        .map(|session| session.messages)
        .ok_or_else(|| format!("子会话文件读取或解析失败：{}", path.display()))
}

fn parse_pi_session_jsonl(path: &Path, content: &str) -> Option<crate::session::Session> {
    let mut session_id = path.file_stem()?.to_string_lossy().to_string();
    let mut project_path = None;
    let mut started_at = None;
    let mut display_name = None;
    let mut messages = Vec::new();
    // v0.9.1 需求14 测试期：连续 error 分隔线折叠状态（与 pi_message_positions 同步）。
    let mut last_message_was_error = false;
    // v0.10.1 需求1 D11 甲：四类提示（缓存未命中 / 保温花费 / 压缩花费 / 推理丢失）。条目读一遍，
    // 和直播是同一段判定（session_notices）；得出的提示挂在它所属的消息上，不另占消息的位置。
    let mut notices = crate::agent::jishu_self::session_notices::NoticeTracker::default();

    for line in content.lines().filter(|line| !line.trim().is_empty()) {
        let value: serde_json::Value = serde_json::from_str(line).ok()?;
        match value.get("type").and_then(|v| v.as_str()) {
            Some("session") => {
                if let Some(id) = value.get("id").and_then(|v| v.as_str()) {
                    session_id = id.to_string();
                }
                project_path = value
                    .get("cwd")
                    .and_then(|v| v.as_str())
                    .map(|v| v.to_string());
                started_at = value
                    .get("timestamp")
                    .and_then(|v| v.as_str())
                    .and_then(parse_rfc3339_utc);
            }
            // Pi's actual JSONL emits `message_start` (with the initial
            // message payload) and `message_end` (with the finalised
            // message) per message. Both carry the full message under
            // `value.message`, so we treat them the same way and
            // accept the legacy `message` type for older sessions.
            Some("message_start") | Some("message_end") | Some("message") => {
                let entry_timestamp = value
                    .get("timestamp")
                    .and_then(|v| v.as_str())
                    .and_then(parse_rfc3339_millis);
                // 这条回复上的提示（缓存未命中 / 推理丢失）先算出来：判定对每个条目都要往前走，
                // 提示只挂到进了消息列表的那条上。
                let mut attached = notices.observe_entry(&value);
                if let Some(mut message) = parse_pi_message(value.get("message")?, entry_timestamp)
                {
                    if display_name.is_none() && message.role == "user" {
                        // 统一剥离链（internal_prompts）剥注入块后取摘要；
                        // 剥离后为空（纯系统提示词）则跳过，display_name 继续
                        // 找下一条 user 消息——pi JSONL 记录的是 compose 后的
                        // 完整 prompt，标题必须呈现用户真实问题（标题剥离契约）。
                        display_name = first_text(&message)
                            .map(|t| crate::agent::internal_prompts::strip_internal_prompts(&t))
                            .filter(|t| !t.trim().is_empty())
                            .map(smart_summary);
                    }
                    // v0.9.1 需求14 测试期：连续 error 分隔线折叠（重试每试一条），
                    // 与 pi_message_positions 的计数折叠保持同步。
                    let is_err = is_error_divider_message(&message);
                    if is_err && last_message_was_error {
                        // 折叠丢弃：不计入消息数组。
                    } else {
                        last_message_was_error = is_err;
                        for notice in attached.drain(..) {
                            crate::agent::jishu_self::session_notices::append_notice(
                                &mut message.content,
                                notice,
                            );
                        }
                        messages.push(message);
                    }
                }
            }
            // v0.8.0 需求10：compaction 条目 → 上下文压缩分隔线（实时链由
            // pi_rpc_runtime 的 compaction_end 下发同款 phase_divider，此处
            // 保证重载后仍可见；摘要正文暂不展示）。
            // v0.10.1 需求1 D11 甲：压缩花了多少（引擎带了用量才有）跟在分隔线后面。
            Some("compaction") => {
                let entry_timestamp = value
                    .get("timestamp")
                    .and_then(|v| v.as_str())
                    .and_then(parse_rfc3339_millis);
                let mut content = vec![crate::session::ContentBlock::PhaseDivider {
                    phase: "compaction".to_string(),
                    title: "上下文已压缩".to_string(),
                }];
                if let Some(notice) = notices.observe_entry(&value).into_iter().next() {
                    content.push(crate::session::ContentBlock::Notice { notice });
                }
                messages.push(crate::session::Message {
                    role: "assistant".to_string(),
                    content,
                    timestamp: entry_timestamp,
                    unsent: None,
                    provider: None,
                    model: None,
                    origin: None,
                });
            }
            // v0.10.1 需求1 D11 甲：保温条目——保温花费挂在它前面最近的一条助手消息后面
            //（连着的几次合成一条）；前面还没有助手消息的没地方挂，丢掉。
            Some("usage") => {
                for notice in notices.observe_entry(&value) {
                    if let Some(message) = messages
                        .iter_mut()
                        .rev()
                        .find(|message| message.role == "assistant")
                    {
                        crate::agent::jishu_self::session_notices::append_notice(
                            &mut message.content,
                            notice,
                        );
                    }
                }
            }
            Some("session_info") => {
                display_name = value
                    .get("name")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
                    .map(str::to_string);
            }
            _ => {}
        }
    }

    if messages.is_empty() {
        return None;
    }

    Some(crate::session::Session {
        id: session_id,
        path: path.to_path_buf(),
        messages,
        started_at,
        display_name,
        last_active: file_modified_utc(path),
        project_path,
        agent_id: Some(crate::agent::JISHU_SELF_AGENT_ID.to_string()),
    })
}

/// v0.9.1 需求14 测试期：errorMessage-only 助手消息投影出的 error 分隔线。
/// pi 把每次失败尝试记为一条 errorMessage-only 消息（一次轮多次重试 =
/// 多条连续记录），收集与索引两处同步折叠为一条（见 parse_pi_session_jsonl
/// 与 pi_message_positions）。
fn is_error_divider_message(message: &crate::session::Message) -> bool {
    matches!(
        message.content.first(),
        Some(crate::session::ContentBlock::PhaseDivider { phase, .. }) if phase == "error"
    )
}

/// 引擎记在助手条目上的渠道 / 模型（没有、或是空串就是 None）。
fn model_field(value: &serde_json::Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn parse_pi_message(
    value: &serde_json::Value,
    entry_timestamp: Option<i64>,
) -> Option<crate::session::Message> {
    let role = value.get("role")?.as_str()?;
    let timestamp = value
        .get("timestamp")
        .and_then(|v| v.as_i64())
        .or(entry_timestamp);

    match role {
        "user" => Some(crate::session::Message {
            role: "user".to_string(),
            content: parse_user_content(value.get("content")?),
            timestamp,
            unsent: None,
            provider: None,
            model: None,
            origin: None,
        })
        .filter(|message| !message.content.is_empty()),
        "assistant" => {
            let content = parse_assistant_content(value.get("content")?);
            if content.is_empty() {
                // v0.9.1 需求14 测试期：失败持久化——pi 把失败尝试记为
                // errorMessage-only 的 assistant 消息，此前被空内容过滤整条
                // 丢弃，会话重载后失败原因无处可见（用户实测反馈）。投影为
                // error 分隔线；连续多条（重试各一次）在收集/索引两处折叠。
                let error = value
                    .get("errorMessage")
                    .and_then(serde_json::Value::as_str)
                    .filter(|s| !s.trim().is_empty())?;
                return Some(crate::session::Message {
                    role: "assistant".to_string(),
                    content: vec![crate::session::ContentBlock::PhaseDivider {
                        phase: "error".to_string(),
                        title: format!("请求失败：{error}"),
                    }],
                    timestamp,
                    unsent: None,
                    provider: None,
                    model: None,
                    origin: None,
                });
            }
            Some(crate::session::Message {
                role: "assistant".to_string(),
                content,
                timestamp,
                unsent: None,
                provider: model_field(value, "provider"),
                model: model_field(value, "model"),
                origin: None,
            })
        }
        "toolResult" => Some(crate::session::Message {
            role: "user".to_string(),
            content: vec![crate::session::ContentBlock::ToolResult {
                tool_use_id: value
                    .get("toolCallId")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
                content: pi_tool_result_content(value.get("content")),
                is_error: value
                    .get("isError")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
                // 需求12：pi 工具结果的结构化 details 透传（如 rpiv-todo 的
                // TaskDetails.tasks 全量快照）——会话插件待办看板消费。
                details: value.get("details").cloned().filter(|d| !d.is_null()),
            }],
            timestamp,
            unsent: None,
            provider: None,
            model: None,
            origin: None,
        }),
        _ => None,
    }
}

fn parse_user_content(value: &serde_json::Value) -> Vec<crate::session::ContentBlock> {
    match value {
        serde_json::Value::String(text) if !text.trim().is_empty() => {
            vec![crate::session::ContentBlock::Text {
                text: text.clone(),
                tool_ids: Vec::new(),
            }]
        }
        serde_json::Value::Array(items) => items
            .iter()
            .filter_map(|item| match item.get("type").and_then(|v| v.as_str()) {
                Some("text") => item.get("text").and_then(|v| v.as_str()).map(|text| {
                    crate::session::ContentBlock::Text {
                        text: text.to_string(),
                        tool_ids: Vec::new(),
                    }
                }),
                Some("image") => Some(crate::session::ContentBlock::Text {
                    text: "[image omitted]".to_string(),
                    tool_ids: Vec::new(),
                }),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    }
}

fn parse_assistant_content(value: &serde_json::Value) -> Vec<crate::session::ContentBlock> {
    value
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| match item.get("type").and_then(|v| v.as_str()) {
                    Some("text") => item.get("text").and_then(|v| v.as_str()).map(|text| {
                        crate::session::ContentBlock::Text {
                            text: text.to_string(),
                            tool_ids: Vec::new(),
                        }
                    }),
                    Some("thinking") => {
                        item.get("thinking")
                            .and_then(|v| v.as_str())
                            .map(|thinking| crate::session::ContentBlock::Thinking {
                                thinking: thinking.to_string(),
                            })
                    }
                    Some("toolCall") => Some(crate::session::ContentBlock::ToolUse {
                        id: item
                            .get("id")
                            .and_then(|v| v.as_str())
                            .unwrap_or_default()
                            .to_string(),
                        name: item
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or_default()
                            .to_string(),
                        input: item
                            .get("arguments")
                            .cloned()
                            .unwrap_or(serde_json::Value::Null),
                        // 会话记录里没有渲染意图：回放出口统一补（commands::sessions::get_session_messages）。
                        view: None,
                    }),
                    _ => None,
                })
                .collect()
        })
        .unwrap_or_default()
}

fn pi_tool_result_content(value: Option<&serde_json::Value>) -> serde_json::Value {
    match value {
        Some(serde_json::Value::Array(items)) => {
            let text = items
                .iter()
                .filter(|item| item.get("type").and_then(|v| v.as_str()) == Some("text"))
                .filter_map(|item| item.get("text").and_then(|v| v.as_str()))
                .collect::<Vec<_>>()
                .join("\n");
            if text.is_empty() {
                serde_json::Value::Array(items.clone())
            } else {
                serde_json::Value::String(text)
            }
        }
        Some(value) => value.clone(),
        None => serde_json::Value::Null,
    }
}

fn first_text(message: &crate::session::Message) -> Option<String> {
    message.content.iter().find_map(|block| match block {
        crate::session::ContentBlock::Text { text, .. } if !text.trim().is_empty() => {
            Some(text.clone())
        }
        _ => None,
    })
}

fn smart_summary(text: String) -> String {
    let text = text.trim();
    let first = text
        .split(&['。', '？', '！', '，', '\n', '.', '?', '!', ','][..])
        .next()
        .unwrap_or(text)
        .trim();
    if first.len() <= 50 {
        first.to_string()
    } else {
        let end = first
            .char_indices()
            .take_while(|(index, _)| *index < 50)
            .last()
            .map(|(index, ch)| index + ch.len_utf8())
            .unwrap_or(50);
        format!("{}…", &first[..end])
    }
}

fn parse_rfc3339_utc(value: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|dt| dt.with_timezone(&Utc))
}

fn parse_rfc3339_millis(value: &str) -> Option<i64> {
    parse_rfc3339_utc(value).map(|dt| dt.timestamp_millis())
}

/// Scan the sessions root directories and return discovered projects.
/// Reads the `cwd` from session JSONL headers for reliable path decoding.
pub(crate) fn scan_pi_projects() -> Vec<crate::project::Project> {
    let sessions_root = match pi_sessions_root() {
        Ok(root) => root,
        Err(_) => return Vec::new(),
    };
    if !sessions_root.is_dir() {
        return Vec::new();
    }

    // 主智能体（分派者）的会话按**会话号**在档案库里打着标，
    // 不算项目里的会话——数会话、看最后活跃时间都跳过它；一个目录里全是这种会话，就不算项目。
    // 不按目录认：主智能体的工作目录里照样能有人的普通会话，那种目录照常是项目。
    let lead = crate::project::marked_lead_sessions();
    let keep = |path: &Path| !lead.contains(&session_id_of_session_file(path));

    let mut projects = Vec::new();
    let mut seen_paths = std::collections::HashSet::new();

    let entries = match fs::read_dir(&sessions_root) {
        Ok(e) => e,
        Err(_) => return Vec::new(),
    };

    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }

        // 目录里没有普通会话（空的，或者全是打了标的主智能体会话）：不算项目。
        let Some(files) = project_files_in(&dir, &keep) else {
            continue;
        };

        // Read cwd from first JSONL session header — avoids encoding ambiguity
        let Some(project_path) = project_path_of_dir(&files) else {
            continue;
        };

        if !Path::new(&project_path).is_dir() {
            continue;
        }
        // v0.9.6 需求3：过滤非项目 cwd 的目录（子智能体旁路产生）——
        // pi-subagents 的模型探测 probe 以 os.tmpdir() 为 cwd 起一次性
        // pi 子进程（profiles.js probeModel），pi 会话目录是 f(cwd) 且
        // 创建即 mkdir，mint 出的 sessions/--Temp-- 目录会被当作新项目
        //（用户实测项目列表出现陌生条目）。主链（前台 subagent）的子会话
        // 本就嵌套在父会话目录内（物理归并），不受此过滤影响；存量目录
        // 不迁移（磁盘不动，仅列表不显示）。
        if is_non_project_cwd(Path::new(&project_path)) {
            log::debug!("scan_pi_projects: skipping non-project cwd directory: {project_path}");
            continue;
        }
        if !seen_paths.insert(project_path.clone()) {
            continue;
        }

        let session_count = files.len();
        // 与其他智能体同一出处、同一格式（本地时间 `YYYY-MM-DD HH:mm`）
        let last_active = crate::project::last_active_among(&files);

        if let Some(project) = crate::project::project_from_agent_path(
            &project_path,
            "jishu-self",
            session_count,
            last_active,
        ) {
            projects.push(project);
        }
    }

    projects.sort_by(|a, b| b.last_active.cmp(&a.last_active));
    projects
}

/// v0.9.6 需求3：判定一个 cwd 是否「非项目路径」（扫描时过滤）——系统临时目录：pi-subagents
/// 模型探测 probe 的一次性 pi 子进程 cwd=os.tmpdir()，产生 sessions/--…Temp---- 目录。
/// 保守白名单式：只过滤这一处前缀，worktree 等真实工作目录不过滤（用户可能在其中主动工作，
/// 误伤代价高于收益）。任务指挥台主智能体的工作目录**不在这里过滤**——它的会话按会话号打标
///（`command_center` 的标记表），目录里有人的普通会话时照常是项目。
/// 这个会话目录算哪个项目：取会话头里最早的工作目录。v0.10.1 需求2：在 hub 建的工作树里跑的
/// 会话，会话头记的是工作树的路径——目录里最早的一条恰好是这种会话时，取工作树所属的项目
/// （会话文件照旧放在项目的会话目录下，不然项目列表里会多出一个「工作树目录」）。
/// 读不出工作目录 → None（不算项目）。
fn project_path_of_dir(files: &[PathBuf]) -> Option<String> {
    let project_path = read_cwd_from_files(files)?;
    let path = Path::new(&project_path);
    if crate::git_worktree::is_managed_path(path) {
        return crate::git_worktree::project_of_managed(path)
            .map(|project| project.to_string_lossy().to_string());
    }
    Some(project_path)
}

fn is_non_project_cwd(cwd: &Path) -> bool {
    cwd.starts_with(std::env::temp_dir())
}

/// 会话文件名里的会话号。pi 的文件名是 `<时间戳>_<会话号>.jsonl`，会话号里没有下划线；
/// 不带时间戳前缀的写法（`<会话号>.jsonl`）整个文件名就是会话号。
pub(crate) fn session_id_of_session_file(path: &Path) -> String {
    let stem = path
        .file_stem()
        .map(|stem| stem.to_string_lossy().to_string())
        .unwrap_or_default();
    stem.rsplit('_').next().unwrap_or(&stem).to_string()
}

/// 一个会话目录里的全部会话号（按文件名排序：文件名以时间戳开头，所以也是按建的先后）。
/// 给指挥台启动时的一次性补标用。
pub(crate) fn session_file_ids(dir: &Path) -> Vec<String> {
    let mut ids: Vec<String> = fs::read_dir(dir)
        .map(|entries| {
            entries
                .flatten()
                .map(|entry| entry.path())
                .filter(|path| path.extension().map(|ext| ext == "jsonl").unwrap_or(false))
                .map(|path| session_id_of_session_file(&path))
                .filter(|id| !id.is_empty())
                .collect()
        })
        .unwrap_or_default();
    ids.sort();
    ids.dedup();
    ids
}

/// 目录里算数的会话文件（只看 `.jsonl`，`keep` 为假的跳过），按文件名排序。
fn regular_session_files(dir: &Path, keep: &impl Fn(&Path) -> bool) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = fs::read_dir(dir)
        .map(|entries| {
            entries
                .flatten()
                .map(|entry| entry.path())
                .filter(|path| path.extension().map(|ext| ext == "jsonl").unwrap_or(false))
                .filter(|path| keep(path))
                .collect()
        })
        .unwrap_or_default();
    files.sort();
    files
}

/// 目录里算数的会话文件；一个都没有（目录是空的，或者全是打了标的主智能体会话）→ `None`，
/// 这个目录不算项目。
fn project_files_in(dir: &Path, keep: &impl Fn(&Path) -> bool) -> Option<Vec<PathBuf>> {
    let files = regular_session_files(dir, keep);
    (!files.is_empty()).then_some(files)
}

/// Read the `cwd` field from the first JSONL session header among `files` that has one.
fn read_cwd_from_files(files: &[PathBuf]) -> Option<String> {
    files.iter().find_map(|path| read_cwd_from_jsonl(path))
}

/// Extract `cwd` from the `{"type":"session","cwd":"..."}` header line.
fn read_cwd_from_jsonl(path: &Path) -> Option<String> {
    let content = fs::read_to_string(path).ok()?;
    for line in content.lines() {
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(line) {
            if value.get("type").and_then(|v| v.as_str()) == Some("session") {
                if let Some(cwd) = value.get("cwd").and_then(|v| v.as_str()) {
                    let cwd = cwd.to_string();
                    if !cwd.is_empty() {
                        return Some(cwd);
                    }
                }
            }
        }
    }
    None
}

fn file_modified_utc(path: &Path) -> Option<DateTime<Utc>> {
    path.metadata()
        .ok()
        .and_then(|meta| meta.modified().ok())
        .map(DateTime::<Utc>::from)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::jishu_self::session_notices::NoticeKind;
    use crate::session::ContentBlock;
    use serde_json::json;
    use std::fs;

    #[test]
    fn builds_project_scoped_session_dir() {
        let dir =
            pi_session_dir_for_home(Path::new(r"C:\Users\tester"), r"D:\MyCodes\demo-project");

        assert_eq!(
            dir,
            PathBuf::from(
                r"C:\Users\tester\.jishu-agent\agent\sessions\--D--MyCodes-demo-project--"
            )
        );
    }

    fn write_delete_fixture(root: &Path) {
        fs::create_dir_all(root).unwrap();
        fs::write(
            root.join("sid-del.jsonl"),
            [
                r#"{"type":"session","version":3,"id":"sid-del","timestamp":"2026-08-15T00:00:00.000Z","cwd":"D:\\Work\\app"}"#,
                r#"{"type":"message_start","id":"u1","parentId":null,"timestamp":"2026-08-15T00:00:01.000Z","message":{"role":"user","content":"hello","timestamp":1780272001000}}"#,
            ]
            .join("\n"),
        )
        .unwrap();
        fs::write(root.join("sid-keep.jsonl"), "").unwrap();
    }

    #[test]
    fn delete_pi_session_removes_target_and_sidecar_only() {
        // v0.7.4 需求1 B4：按 id 匹配删除目标会话 + sidecar，同目录其他会话不动。
        // C3（评审 P2-3）：工作树改写留下的整份备份（<会话文件>.worktree-bak）也跟着会话走，
        // 删掉的对话不再在磁盘上多留一份；别的会话的备份不动。
        let root =
            std::env::temp_dir().join(format!("jishu-pi-delete-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        write_delete_fixture(&root);
        let sidecar = root.join("sid-del.jishu-interactions");
        fs::write(&sidecar, "{}").unwrap();
        let backup = root.join("sid-del.jsonl.worktree-bak");
        fs::write(&backup, "original").unwrap();
        let kept_backup = root.join("sid-keep.jsonl.worktree-bak");
        fs::write(&kept_backup, "kept").unwrap();

        delete_pi_session_in_dir(&root, "sid-del").unwrap();

        assert!(!root.join("sid-del.jsonl").exists());
        assert!(!sidecar.exists());
        assert!(!backup.exists(), "会话的 .worktree-bak 要跟着会话一起删");
        assert!(root.join("sid-keep.jsonl").exists());
        assert!(kept_backup.exists(), "别的会话的备份不动");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn delete_pi_session_unknown_id_and_missing_dir_error() {
        let root =
            std::env::temp_dir().join(format!("jishu-pi-delete-test2-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        write_delete_fixture(&root);

        assert!(delete_pi_session_in_dir(&root, "sid-missing").is_err());
        // 目录不存在 → 结构化错误（不 panic）。
        assert!(delete_pi_session_in_dir(&root.join("nope"), "any").is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn parses_pi_session_header_and_messages() {
        let root =
            std::env::temp_dir().join(format!("jishu-pi-session-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let path = root.join("sid-1.jsonl");
        fs::write(
            &path,
            [
                r#"{"type":"session","version":3,"id":"sid-1","timestamp":"2026-06-01T00:00:00.000Z","cwd":"D:\\Work\\app"}"#,
                r#"{"type":"message_start","id":"u1","parentId":null,"timestamp":"2026-06-01T00:00:01.000Z","message":{"role":"user","content":"hello","timestamp":1780272001000}}"#,
                r#"{"type":"message_end","id":"a1","parentId":"u1","timestamp":"2026-06-01T00:00:02.000Z","message":{"role":"assistant","content":[{"type":"thinking","thinking":"plan"},{"type":"text","text":"done"},{"type":"toolCall","id":"call-1","name":"Read","arguments":{"file":"Cargo.toml"}},{"type":"toolCall","id":"call-2","name":"edit","arguments":{"file":"a.md"}}],"api":"anthropic-messages","provider":"anthropic","model":"claude-sonnet-4-5","usage":{"input":1,"output":1,"cacheRead":0,"cacheWrite":0,"totalTokens":2,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"stopReason":"toolUse","timestamp":1780272002000}}"#,
                r#"{"type":"message_end","id":"t1","parentId":"a1","timestamp":"2026-06-01T00:00:03.000Z","message":{"role":"toolResult","toolCallId":"call-1","toolName":"Read","content":[{"type":"text","text":"file contents"}],"isError":false,"timestamp":1780272003000}}"#,
                r#"{"type":"message_end","id":"t2","parentId":"t1","timestamp":"2026-06-01T00:00:04.000Z","message":{"role":"toolResult","toolCallId":"call-2","toolName":"edit","content":[{"type":"text","text":"Could not find edits[5]"}],"details":{},"isError":true,"timestamp":1780272004000}}"#,
            ]
            .join("\n"),
        )
        .unwrap();

        let session = load_pi_session(&path).unwrap();

        assert_eq!(session.id, "sid-1");
        assert_eq!(session.project_path, Some(r"D:\Work\app".to_string()));
        assert_eq!(session.display_name, Some("hello".to_string()));
        assert_eq!(session.messages.len(), 4);
        assert_eq!(session.messages[0].role, "user");
        assert!(matches!(
            session.messages[0].content[0],
            ContentBlock::Text { .. }
        ));
        assert_eq!(session.messages[1].role, "assistant");
        assert!(matches!(
            session.messages[1].content[0],
            ContentBlock::Thinking { .. }
        ));
        assert!(matches!(
            session.messages[1].content[2],
            ContentBlock::ToolUse { .. }
        ));
        assert_eq!(session.messages[2].role, "user");
        assert!(matches!(
            session.messages[2].content[0],
            ContentBlock::ToolResult { .. }
        ));
        // v0.9.3 测试期修复：回放必须保留 pi 的 isError，前端据此显示
        // Error 徽标（此前丢失导致失败工具回放成 Done）。
        assert!(matches!(
            &session.messages[2].content[0],
            ContentBlock::ToolResult {
                is_error: false,
                ..
            }
        ));
        assert_eq!(session.messages[3].role, "user");
        assert!(matches!(
            &session.messages[3].content[0],
            ContentBlock::ToolResult { is_error: true, tool_use_id, .. }
                if tool_use_id == "call-2"
        ));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn persists_pi_interactions_in_sidecar_with_latest_answer() {
        let root = std::env::temp_dir().join(format!(
            "jishu-pi-interaction-sidecar-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let path = root.join("sid-interaction.jsonl");
        let original = [
            r#"{"type":"session","version":3,"id":"sid-interaction","timestamp":"2026-06-01T00:00:00.000Z","cwd":"D:\\Work\\app"}"#,
            r#"{"type":"message_end","id":"a1","parentId":null,"timestamp":"2026-06-01T00:00:02.000Z","message":{"role":"assistant","content":[{"type":"text","text":"需求已明确"}],"stopReason":"stop","timestamp":1780272002000}}"#,
        ].join("\n");
        fs::write(&path, &original).unwrap();

        persist_pi_interaction_blocks_at_path(
            &path,
            vec![serde_json::json!({
                "request_id": "gate-1",
                "prompt": "是否进入规划？",
                "options": [],
                "answer": "继续补充需求",
                "selected_options": ["继续补充需求"],
                "origin": "extension_ui"
            })],
        )
        .unwrap();
        persist_pi_interaction_blocks_at_path(
            &path,
            vec![serde_json::json!({
                "request_id": "gate-1",
                "prompt": "是否进入规划？",
                "options": [],
                "answer": "进入流程规划",
                "selected_options": ["进入流程规划"],
                "origin": "extension_ui"
            })],
        )
        .unwrap();

        assert_eq!(fs::read_to_string(&path).unwrap(), original);
        let sidecar = fs::read_to_string(interaction_sidecar_path(&path)).unwrap();
        assert_eq!(sidecar.lines().count(), 1);
        assert!(sidecar.contains("进入流程规划"));
        assert!(!sidecar.contains("继续补充需求"));

        let session = load_pi_session(&path).unwrap();
        assert!(session
            .messages
            .iter()
            .any(|message| message.content.iter().any(|block| matches!(
                block,
                ContentBlock::Interaction { request_id, answer, .. }
                    if request_id.as_deref() == Some("gate-1") && answer == "进入流程规划"
            ))));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn keeps_non_tool_interaction_at_the_answered_assistant_message() {
        let root = std::env::temp_dir().join(format!(
            "jishu-pi-interaction-message-anchor-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let path = root.join("sid-gate-anchor.jsonl");
        let first_messages = [
            r#"{"type":"session","version":3,"id":"sid-gate-anchor","timestamp":"2026-07-16T10:20:32.000Z","cwd":"E:\\test"}"#,
            r#"{"type":"message","id":"u1","message":{"role":"user","content":[{"type":"text","text":"实现登录 demo"}]}}"#,
            r#"{"type":"message","id":"a1","message":{"role":"assistant","content":[{"type":"text","text":"候选需求已提交。"}]}}"#,
        ]
        .join("\n");
        fs::write(&path, &first_messages).unwrap();
        persist_pi_interaction_blocks_at_path(
            &path,
            vec![serde_json::json!({
                "request_id": "gate-1",
                "prompt": "是否进入规划？",
                "options": [],
                "answer": "进入流程规划",
                "origin": "extension_ui"
            })],
        )
        .unwrap();
        fs::write(
            &path,
            format!(
                "{first_messages}\n{}",
                r#"{"type":"message","id":"a2","message":{"role":"assistant","content":[{"type":"text","text":"开始流程规划。"}]}}"#
            ),
        )
        .unwrap();

        let session = load_pi_session(&path).unwrap();
        assert!(matches!(
            session.messages[1].content.as_slice(),
            [
                ContentBlock::Text { text, .. },
                ContentBlock::Interaction { prompt, answer, .. }
            ] if text == "候选需求已提交。"
                && prompt == "是否进入规划？"
                && answer == "进入流程规划"
        ));
        assert!(matches!(
            session.messages[2].content.as_slice(),
            [ContentBlock::Text { text, .. }] if text == "开始流程规划。"
        ));

        let _ = fs::remove_dir_all(&root);
    }

    /// 消息锚点定位：sidecar 条目只带 anchor_message_id（无 tool 锚点）时，
    /// 交互卡片必须落在该条消息上，不能整体错位到相邻消息（曾因收集与索引
    /// 两处对「占位的分隔线消息」计数不同步而前移一格——两处现在是同一套
    /// 计数规则：连续 error 分隔线折叠；本用例锁住不错位）。
    #[test]
    fn message_anchor_interaction_lands_on_anchor_message() {
        let root = std::env::temp_dir().join(format!(
            "jishu-pi-interaction-anchor-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let path = root.join("sid-anchor.jsonl");
        fs::write(
            &path,
            [
                r#"{"type":"session","version":3,"id":"sid-anchor","timestamp":"2026-07-16T10:20:32.000Z","cwd":"E:\\test"}"#,
                r#"{"type":"message","id":"u0","message":{"role":"user","content":[{"type":"text","text":"帮我做个登录页"}]}}"#,
                r#"{"type":"message","id":"u1","message":{"role":"user","content":[{"type":"text","text":"用户的回答"}]}}"#,
                r#"{"type":"message","id":"a1","message":{"role":"assistant","content":[{"type":"text","text":"候选需求已提交。"}]}}"#,
            ]
            .join("\n"),
        )
        .unwrap();
        // 直接写 sidecar，显式 anchor_message_id=a1、无 tool 锚点 → 走 message-id 定位路径。
        let sidecar = path.with_extension("jishu-interactions");
        fs::write(
            &sidecar,
            r#"{"type":"interaction","request_id":"gate-1","prompt":"是否进入规划？","options":[],"answer":"进入规划","selected_options":[],"origin":"extension_ui","anchor_message_id":"a1"}"#,
        )
        .unwrap();

        let session = load_pi_session(&path).unwrap();

        let assistant_with_anchor = session
            .messages
            .iter()
            .find(|m| {
                m.content.iter().any(
                    |b| matches!(b, ContentBlock::Text { text, .. } if text.contains("候选需求已提交")),
                )
            })
            .expect("应存在助手锚点消息");
        assert!(
            assistant_with_anchor
                .content
                .iter()
                .any(|b| matches!(b, ContentBlock::Interaction { prompt, .. } if prompt == "是否进入规划？")),
            "交互卡片应落在助手锚点消息 a1 上，实际内容：{:?}",
            assistant_with_anchor.content
        );

        let user_answer = session
            .messages
            .iter()
            .find(|m| {
                m.content.iter().any(
                    |b| matches!(b, ContentBlock::Text { text, .. } if text.contains("用户的回答")),
                )
            })
            .expect("应存在用户回答消息");
        assert!(
            !user_answer
                .content
                .iter()
                .any(|b| matches!(b, ContentBlock::Interaction { .. })),
            "交互卡片不应错位落到用户消息上（否则渲染成多余用户气泡），实际内容：{:?}",
            user_answer.content
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn restores_legacy_pi_interactions_at_their_question_messages() {
        let root = std::env::temp_dir().join(format!(
            "jishu-pi-interaction-order-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let path = root.join("sid-interaction-order.jsonl");
        fs::write(
            &path,
            [
                r#"{"type":"session","version":3,"id":"sid-interaction-order","timestamp":"2026-07-16T10:20:32.000Z","cwd":"E:\\test"}"#,
                r#"{"type":"message","id":"u1","message":{"role":"user","content":[{"type":"text","text":"实现登录 demo"}]}}"#,
                r#"{"type":"message","id":"a1","message":{"role":"assistant","content":[{"type":"text","text":"先明确目标。"},{"type":"toolCall","id":"call-goal","name":"request_user_input","arguments":{"question":"主要目的是什么？"}}]}}"#,
                r#"{"type":"message","id":"t1","message":{"role":"toolResult","toolCallId":"call-goal","content":[{"type":"text","text":"单页面"}]}}"#,
                r#"{"type":"message","id":"a2","message":{"role":"assistant","content":[{"type":"text","text":"再明确技术栈。"},{"type":"toolCall","id":"call-stack","name":"request_user_input","arguments":{"question":"用什么技术栈？"}}]}}"#,
                r#"{"type":"message","id":"t2","message":{"role":"toolResult","toolCallId":"call-stack","content":[{"type":"text","text":"原生 HTML"}]}}"#,
                r#"{"type":"message","id":"a3","message":{"role":"assistant","content":[{"type":"text","text":"候选需求已提交。"}]}}"#,
            ]
            .join("\n"),
        )
        .unwrap();
        fs::write(
            interaction_sidecar_path(&path),
            [
                r#"{"type":"interaction","request_id":"req-goal","prompt":"主要目的是什么？","options":[],"answer":"单页面","origin":"extension_ui"}"#,
                r#"{"type":"interaction","request_id":"req-stack","prompt":"用什么技术栈？","options":[],"answer":"原生 HTML","origin":"extension_ui"}"#,
            ]
            .join("\n"),
        )
        .unwrap();

        let session = load_pi_session(&path).unwrap();
        assert_eq!(session.messages.len(), 4);
        assert!(matches!(
            session.messages[1].content.as_slice(),
            [
                ContentBlock::Text { text, .. },
                ContentBlock::Interaction { prompt, answer, .. }
            ] if text == "先明确目标。" && prompt == "主要目的是什么？" && answer == "单页面"
        ));
        assert!(matches!(
            session.messages[2].content.as_slice(),
            [
                ContentBlock::Text { text, .. },
                ContentBlock::Interaction { prompt, answer, .. }
            ] if text == "再明确技术栈。" && prompt == "用什么技术栈？" && answer == "原生 HTML"
        ));
        assert!(matches!(
            session.messages[3].content.as_slice(),
            [ContentBlock::Text { text, .. }] if text == "候选需求已提交。"
        ));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn finds_pi_session_location_by_inner_session_id() {
        let root = std::env::temp_dir().join(format!(
            "jishu-pi-session-location-test-{}",
            std::process::id()
        ));
        let agent_dir = root.join(".jishu-agent").join("agent");
        let project_path = r"D:\Work\app";
        let session_dir = agent_dir
            .join("sessions")
            .join(pi_encode_cwd(Path::new(project_path)));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&session_dir).unwrap();
        let path = session_dir.join("20260601_sid-real.jsonl");
        fs::write(
            &path,
            [
                r#"{"type":"session","version":3,"id":"sid-real","timestamp":"2026-06-01T00:00:00.000Z","cwd":"D:\\Work\\app"}"#,
                r#"{"type":"message_start","id":"u1","parentId":null,"timestamp":"2026-06-01T00:00:01.000Z","message":{"role":"user","content":"hello","timestamp":1780272001000}}"#,
            ]
            .join("\n"),
        )
        .unwrap();

        let location = find_pi_session_location_in_agent_dir(&agent_dir, "sid-real").unwrap();

        assert_eq!(location.session_id, "sid-real");
        assert_eq!(location.session_dir, session_dir);
        assert_eq!(location.project_path, project_path);
        assert_eq!(location.path, path);

        let _ = fs::remove_dir_all(&root);
    }

    fn rfc3339(millis: i64) -> String {
        chrono::DateTime::from_timestamp_millis(millis)
            .unwrap()
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    }

    /// v0.9.8 评审修复轮 R2（主控提醒）：认回执的时刻取**消息自己的** timestamp
    /// （引擎写进 `message.timestamp` 的毫秒，与 hub 记账同为墙钟）；条目的
    /// timestamp 只在消息自己没带时才用——引擎的重试/报错条目上两者可能不同。
    #[test]
    fn receipt_time_is_the_message_own_timestamp() {
        let own = 1_764_055_320_500_i64;
        let entry_only = own + 7_000;
        let entry = |id: &str, message_timestamp: Option<i64>| {
            let mut message =
                json!({ "role": "user", "content": [{ "type": "text", "text": id }] });
            if let Some(at) = message_timestamp {
                message["timestamp"] = json!(at);
            }
            json!({
                "type": "message",
                "id": id,
                "timestamp": rfc3339(entry_only),
                "message": message,
            })
            .to_string()
        };
        let jsonl = [
            r#"{"type":"session","version":3,"id":"sid-times","cwd":"D:\\Work\\demo"}"#.to_string(),
            entry("u1", Some(own)),
            entry("u2", None),
        ]
        .join("\n");
        let session = parse_pi_session_jsonl(Path::new("test.jsonl"), &jsonl).expect("parse");
        assert_eq!(
            persisted_user_message_at(&session.messages),
            vec![own, entry_only],
            "消息自己带时刻就用它；没带才退到条目的时刻"
        );
    }

    /// 主控提醒：只有「用户消息落盘」才算回执。工具结果在界面模型里也归在用户
    /// 名下（role 被映射成 "user"）——靠 role 过滤挡不住它；助手消息、模型限流
    /// （429）的报错条目更不是回执。纯图片的用户消息也是一条用户消息，算。
    #[test]
    fn only_user_text_messages_count_as_receipts() {
        let base = 1_764_055_320_500_i64;
        let mut lines = vec![
            r#"{"type":"session","version":3,"id":"sid-receipts","cwd":"D:\\Work\\demo"}"#.to_string(),
            json!({
                "type": "message", "id": "u1", "timestamp": rfc3339(base),
                "message": { "role": "user", "content": [{ "type": "text", "text": "第一问" }], "timestamp": base },
            })
            .to_string(),
            json!({
                "type": "message", "id": "a1", "timestamp": rfc3339(base + 1_000),
                "message": {
                    "role": "assistant",
                    "content": [{ "type": "toolCall", "id": "call1", "name": "read", "arguments": {} }],
                    "timestamp": base + 1_000,
                },
            })
            .to_string(),
            json!({
                "type": "message", "id": "t1", "timestamp": rfc3339(base + 4_000),
                "message": {
                    "role": "toolResult", "toolCallId": "call1",
                    "content": [{ "type": "text", "text": "ok" }], "isError": false, "timestamp": base + 4_000,
                },
            })
            .to_string(),
        ];
        for retry in 0..5 {
            let at = base + 10_000 + retry * 1_000;
            lines.push(
                json!({
                    "type": "message", "id": format!("e{retry}"), "timestamp": rfc3339(at),
                    "message": {
                        "role": "assistant", "content": [],
                        "errorMessage": "429 Too Many Requests", "timestamp": at,
                    },
                })
                .to_string(),
            );
        }
        lines.push(
            json!({
                "type": "message", "id": "u2", "timestamp": rfc3339(base + 50_000),
                "message": {
                    "role": "user",
                    "content": [{ "type": "image", "data": "AAEC", "mimeType": "image/png" }],
                    "timestamp": base + 50_000,
                },
            })
            .to_string(),
        );
        let session =
            parse_pi_session_jsonl(Path::new("test.jsonl"), &lines.join("\n")).expect("parse");
        assert_eq!(
            session.messages.iter().filter(|m| m.role == "user").count(),
            3,
            "前置：工具结果在界面模型里也被归到用户名下"
        );
        assert_eq!(
            persisted_user_message_at(&session.messages),
            vec![base, base + 50_000],
            "只有用户消息算回执：工具结果、报错条目都不算"
        );
    }

    /// 回合发起前对账用的那份证据：按会话号找到会话文件，取里面用户消息的
    /// 落盘时刻。文件名像、会话头不是的不认；找不到给空。
    #[test]
    fn reads_persisted_user_times_from_session_file_by_id() {
        let root = std::env::temp_dir().join(format!(
            "jishu-pi-session-receipts-test-{}",
            std::process::id()
        ));
        let agent_dir = root.join(".jishu-agent").join("agent");
        let session_dir = agent_dir
            .join("sessions")
            .join(pi_encode_cwd(Path::new(r"D:\Work\app")));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&session_dir).unwrap();
        let base = 1_764_055_320_500_i64;
        let user = |id: &str, at: i64| {
            json!({
                "type": "message", "id": id, "timestamp": rfc3339(at),
                "message": { "role": "user", "content": [{ "type": "text", "text": id }], "timestamp": at },
            })
            .to_string()
        };
        fs::write(
            session_dir.join("20260601_sid-receipts-file.jsonl"),
            [
                r#"{"type":"session","version":3,"id":"sid-receipts-file","cwd":"D:\\Work\\app"}"#
                    .to_string(),
                user("u1", base),
                user("u2", base + 30_000),
            ]
            .join("\n"),
        )
        .unwrap();
        assert_eq!(
            persisted_user_message_at_in_agent_dir(&agent_dir, "sid-receipts-file"),
            vec![base, base + 30_000]
        );
        // 文件名后缀像，但会话头是另一个会话：不能认。
        fs::write(
            session_dir.join("20260602_sid-receipts-decoy.jsonl"),
            [
                r#"{"type":"session","version":3,"id":"someone-else","cwd":"D:\\Other"}"#
                    .to_string(),
                user("x1", base + 90_000),
            ]
            .join("\n"),
        )
        .unwrap();
        assert!(
            persisted_user_message_at_in_agent_dir(&agent_dir, "sid-receipts-decoy").is_empty()
        );
        assert!(
            persisted_user_message_at_in_agent_dir(&agent_dir, "sid-receipts-missing").is_empty()
        );
        let _ = fs::remove_dir_all(&root);
    }

    /// Regression test against an actual JSONL that `pi --mode json`
    /// produced on a real run. Captures a snapshot at
    /// `tests/fixtures/pi_session_real.jsonl`; the test loads and
    /// parses it the same way the GUI would.
    ///
    /// v0.9.8 评审修复轮 R2：快照已脱敏——会话号、工作目录、响应号换成占位，
    /// 条目结构与消息形状照旧（本机信息不进公开仓库）。
    ///
    /// v0.9.1 需求14 测试期：errorMessage-only 失败消息投影为 error 分隔线，
    /// 连续多条（重试各一次）折叠为一条——会话重载后失败原因可见。
    #[test]
    fn error_only_assistant_messages_collapse_to_one_divider() {
        let jsonl = r#"{"type":"message","id":"u1","message":{"role":"user","content":[{"type":"text","text":"hi"}]}}
{"type":"message","id":"e1","message":{"role":"assistant","content":[],"errorMessage":"Connection error."}}
{"type":"message","id":"e2","message":{"role":"assistant","content":[],"errorMessage":"Connection error."}}
{"type":"message","id":"e3","message":{"role":"assistant","content":[],"errorMessage":"Connection error."}}
{"type":"message","id":"a1","message":{"role":"assistant","content":[{"type":"text","text":"recovered"}]}}
"#;
        let session = parse_pi_session_jsonl(Path::new("test.jsonl"), jsonl).expect("parse");
        let error_dividers: Vec<&crate::session::Message> = session
            .messages
            .iter()
            .filter(|m| is_error_divider_message(m))
            .collect();
        assert_eq!(error_dividers.len(), 1, "连续失败折叠为一条");
        match &error_dividers[0].content[0] {
            crate::session::ContentBlock::PhaseDivider { phase, title } => {
                assert_eq!(phase, "error");
                assert_eq!(title, "请求失败：Connection error.");
            }
            other => panic!("unexpected {other:?}"),
        }
        // 后续正常回复保留且顺序正确（user → error → recovered）。
        assert_eq!(session.messages.len(), 3);
        assert!(matches!(
            &session.messages[2].content[0],
            crate::session::ContentBlock::Text { text, .. } if text == "recovered"
        ));
    }

    /// v0.10.1 需求1 C-2：pi 的保温会在会话落盘里追加「用量」条目（`type: "usage"`，
    /// `kind: "cache_warm"`）。读历史时跳过它们——不多出消息、不挡住后面的消息。
    /// 条目形状照真引擎录的样本（`scripts/e2e/blocks/engine-probe.mjs --scenario warm` 的会话落盘）。
    #[test]
    fn cache_warm_usage_entries_are_skipped_when_reading_history() {
        let jsonl = r#"{"type":"session","id":"01a25359-3143-76ef-bc28-15909a628861","cwd":"<probe>/workspace","timestamp":"2026-12-08T01:51:23.972Z"}
{"type":"model_change","id":"m1","parentId":null,"timestamp":"2026-12-08T01:51:24.000Z","provider":"probe","modelId":"probe-1"}
{"type":"message","id":"u1","parentId":"m1","timestamp":"2026-12-08T01:51:24.100Z","message":{"role":"user","content":[{"type":"text","text":"你好"}]}}
{"type":"message","id":"a1","parentId":"u1","timestamp":"2026-12-08T01:51:24.300Z","message":{"role":"assistant","content":[{"type":"text","text":"你好，这是一段固定的回答。"}]}}
{"type":"usage","id":"00a7e8e4","parentId":"a1","timestamp":"2026-12-08T01:51:34.301Z","kind":"cache_warm","provider":"probe","model":"probe-1","usage":{"input":0,"output":1,"cacheRead":20000,"cacheWrite":0,"reasoning":0,"totalTokens":20001,"cost":{"input":0,"output":0.0001,"cacheRead":0.02,"cacheWrite":0,"total":0.0201,"totalFromProvider":false}}}
{"type":"usage","id":"752eddb4","parentId":"00a7e8e4","timestamp":"2026-12-08T01:51:44.302Z","kind":"cache_warm","provider":"probe","model":"probe-1","usage":{"input":0,"output":1,"cacheRead":20000,"cacheWrite":0,"reasoning":0,"totalTokens":20001,"cost":{"input":0,"output":0.0001,"cacheRead":0.02,"cacheWrite":0,"total":0.0201,"totalFromProvider":false}}}
{"type":"message","id":"u2","parentId":"752eddb4","timestamp":"2026-12-08T01:52:00.000Z","message":{"role":"user","content":[{"type":"text","text":"再说一句"}]}}
"#;
        let session = parse_pi_session_jsonl(Path::new("test.jsonl"), jsonl).expect("parse");
        let texts: Vec<String> = session
            .messages
            .iter()
            .map(|message| first_text(message).unwrap_or_default())
            .collect();
        assert_eq!(
            texts,
            vec!["你好", "你好，这是一段固定的回答。", "再说一句"]
        );
    }

    #[test]
    fn parses_real_pi_session_jsonl_fixture() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests")
            .join("fixtures")
            .join("pi_session_real.jsonl");
        if !path.exists() {
            eprintln!("skipping: fixture {} not present", path.display());
            return;
        }
        let session = load_pi_session(&path).expect("real fixture should parse");
        assert!(!session.messages.is_empty(), "real fixture has messages");
        // First message is the user's "你是谁" prompt.
        assert_eq!(session.messages[0].role, "user");
        assert!(
            session
                .messages
                .iter()
                .any(|m| m.role == "assistant"
                    && m.content.iter().any(|b| matches!(b, crate::session::ContentBlock::Text { text, .. } if text.contains("jishu")))),
            "real fixture must contain an assistant reply mentioning jishu",
        );
    }

    #[test]
    fn uses_pi_cwd_encoding_for_session_directories() {
        let home = Path::new(r"C:\Users\tester");
        let project_path = r"D:\My Codes\app";
        assert_eq!(
            pi_session_dir_for_home(home, project_path),
            home.join(".jishu-agent")
                .join("agent")
                .join("sessions")
                .join("--D--My Codes-app--")
        );
    }

    // —— v0.10.1 需求1 D11 甲：四类提示挂进历史消息（真样本的来历见 session_notices 的测试）——

    /// 一条消息上的提示：类、token 数、钱（百万分之一取整）。
    fn notice_outlines(
        message: &crate::session::Message,
    ) -> Vec<(NoticeKind, Option<u64>, Option<i64>)> {
        message
            .content
            .iter()
            .filter_map(|block| match block {
                ContentBlock::Notice { notice } => Some((
                    notice.kind,
                    notice.tokens,
                    notice.cost.map(|cost| (cost * 1e6).round() as i64),
                )),
                _ => None,
            })
            .collect()
    }

    /// 真引擎录下来的会话文件：读出来后提示挂在它所属的消息上，顺序和直播一个样。
    #[test]
    fn real_session_file_attaches_notices_to_their_messages() {
        let session = parse_pi_session_jsonl(
            Path::new("notices.jsonl"),
            include_str!("fixtures/notices-pi-session.jsonl"),
        )
        .expect("parse");
        let messages = &session.messages;
        // 提示是挂在消息上的块，不另占位置：用户 5 条、助手 5 条、压缩分隔线 1 条，和没有提示时一个样
        assert_eq!(messages.len(), 11);
        assert_eq!(
            messages
                .iter()
                .map(|message| message.role.as_str())
                .collect::<Vec<_>>(),
            [
                "user",
                "assistant",
                "user",
                "assistant",
                "user",
                "assistant",
                "user",
                "assistant",
                "assistant",
                "user",
                "assistant"
            ]
        );
        // 第一轮回复下面：两次连着的保温合成一条（0.0501 × 2）
        assert_eq!(
            notice_outlines(&messages[1]),
            vec![(NoticeKind::CacheWarming, None, Some(100_200))]
        );
        // 第二轮全命中：没有，块数也不多
        assert_eq!(messages[3].content.len(), 1);
        // 第三轮：缓存未命中，同一个模型
        assert_eq!(
            notice_outlines(&messages[5]),
            vec![(NoticeKind::CacheMiss, Some(50_000), Some(4_950_000))]
        );
        assert!(
            matches!(&messages[5].content[1], ContentBlock::Notice { notice } if notice.model_changed == Some(false))
        );
        // 换了模型之后的那一轮：切换模型后的未命中
        assert!(
            matches!(&messages[7].content[1], ContentBlock::Notice { notice } if notice.model_changed == Some(true))
        );
        // 压缩：分隔线在前，花费跟在后面
        assert!(
            matches!(&messages[8].content[0], ContentBlock::PhaseDivider { phase, .. } if phase == "compaction")
        );
        assert_eq!(
            notice_outlines(&messages[8]),
            vec![(NoticeKind::CompactionCost, Some(40_024), Some(4_002_400))]
        );
        // 压缩之后那一轮不算未命中，后面跟着一次保温
        assert_eq!(
            notice_outlines(&messages[10]),
            vec![(NoticeKind::CacheWarming, None, Some(50_100))]
        );
    }

    /// 助手消息上带着写它的渠道和模型（引擎记在条目上的）；用户消息、合成的分隔线没有。
    #[test]
    fn assistant_messages_carry_the_model_that_wrote_them() {
        let jsonl = r#"{"type":"session","id":"s1","cwd":"C:\\demo","timestamp":"2026-12-15T00:00:00.000Z"}
{"type":"message_end","id":"m1","message":{"role":"user","content":[{"type":"text","text":"第一问"}],"timestamp":1000}}
{"type":"message_start","id":"a1","message":{"role":"assistant","api":"openai-completions","provider":"zhipu","model":"glm-5.3-flash","content":[],"timestamp":2000}}
{"type":"message_end","id":"a1","message":{"role":"assistant","api":"openai-completions","provider":"zhipu","model":"glm-5.3-flash","content":[{"type":"text","text":"第一答"}],"usage":{"input":1,"output":1,"cacheRead":0,"cacheWrite":0,"cost":{"total":0}},"stopReason":"stop","timestamp":3000}}
{"type":"compaction","id":"c1","timestamp":"2026-12-15T00:00:05.000Z","firstKeepId":"a1","summary":"摘要","tokensBefore":1000}
{"type":"message","id":"m2","message":{"role":"user","content":[{"type":"text","text":"第二问"}],"timestamp":6000}}
{"type":"message","id":"a2","message":{"role":"assistant","provider":"zhipu","model":"glm-5.3","content":[{"type":"text","text":"第二答"}],"stopReason":"stop","timestamp":7000}}
"#;
        let session = parse_pi_session_jsonl(Path::new("x.jsonl"), &jsonl).expect("parse");
        let models: Vec<(&str, Option<&str>, Option<&str>)> = session
            .messages
            .iter()
            .map(|m| (m.role.as_str(), m.provider.as_deref(), m.model.as_deref()))
            .collect();
        assert_eq!(
            models,
            vec![
                ("user", None, None),
                ("assistant", Some("zhipu"), Some("glm-5.3-flash")),
                ("assistant", None, None),
                ("user", None, None),
                ("assistant", Some("zhipu"), Some("glm-5.3")),
            ]
        );
    }

    /// 保温条目的去处：前面还没有助手消息的，没地方挂，丢掉；前面隔着一条用户消息的，挂到更早的那条
    /// 助手回复后面，不挂到用户消息上。
    #[test]
    fn a_warm_entry_goes_to_the_nearest_assistant_message_before_it() {
        let jsonl = r#"{"type":"session","id":"s1","cwd":"C:\\demo","timestamp":"2026-12-09T00:00:00.000Z"}
{"type":"usage","id":"u0","timestamp":"2026-12-09T00:00:01.000Z","kind":"cache_warm","provider":"p","model":"m","usage":{"input":0,"cacheRead":50000,"cacheWrite":0,"output":1,"cost":{"cacheRead":0.05,"total":0.0501}}}
{"type":"message","id":"m1","message":{"role":"user","content":[{"type":"text","text":"第一问"}]}}
{"type":"message","id":"a1","message":{"role":"assistant","content":[{"type":"text","text":"第一答"}],"usage":{"input":0,"cacheRead":50000,"cacheWrite":0,"output":3,"cost":{"cacheRead":0.05,"total":0.0503}},"stopReason":"stop","timestamp":1000}}
{"type":"message","id":"m2","message":{"role":"user","content":[{"type":"text","text":"第二问"}]}}
{"type":"usage","id":"u1","timestamp":"2026-12-09T00:00:05.000Z","kind":"cache_warm","provider":"p","model":"m","usage":{"input":0,"cacheRead":50000,"cacheWrite":0,"output":1,"cost":{"cacheRead":0.05,"total":0.0501}}}
{"type":"message","id":"a2","message":{"role":"assistant","content":[{"type":"text","text":"第二答"}],"usage":{"input":0,"cacheRead":50000,"cacheWrite":0,"output":3,"cost":{"cacheRead":0.05,"total":0.0503}},"stopReason":"stop","timestamp":6000}}
"#;
        let session = parse_pi_session_jsonl(Path::new("x.jsonl"), &jsonl).expect("parse");
        assert_eq!(session.messages.len(), 4);
        assert_eq!(
            session
                .messages
                .iter()
                .map(notice_outlines)
                .collect::<Vec<_>>(),
            vec![
                // 第一条保温（u0）前面一条助手消息都没有：丢了
                vec![],
                vec![(NoticeKind::CacheWarming, None, Some(50_100))],
                vec![],
                // 保温刚刷新过缓存、第二答全命中：没有未命中
                vec![],
            ]
        );
    }

    /// 开关只管画不画：判定在读文件时已经算完，按现在的开关筛——关着的类不进消息。
    #[test]
    fn loaded_messages_only_carry_notices_that_are_switched_on() {
        let home = super::super::paths::use_temp_home_for_test();
        super::super::paths::assert_writes_stay_in_temp_home(home.path());
        let session = parse_pi_session_jsonl(
            Path::new("notices.jsonl"),
            include_str!("fixtures/notices-pi-session.jsonl"),
        )
        .expect("parse");
        // 设置里没写开关（默认全关）：一条提示都不带
        let off = session_messages_with_pending("s", Path::new("d11-off.jsonl"), session.clone());
        assert_eq!(off.len(), 11);
        assert!(off
            .iter()
            .all(|message| notice_outlines(message).is_empty()));
        // 只开「缓存未命中」和「压缩花费」
        super::super::config::save_jishu_config(&json!({
            "notices": { "cacheMisses": true, "cacheWarming": false, "compactionCosts": true, "reasoningDrops": false }
        }))
        .unwrap();
        let on = session_messages_with_pending("s", Path::new("d11-on.jsonl"), session);
        assert_eq!(on.len(), 11);
        let kinds: Vec<_> = on
            .iter()
            .flat_map(notice_outlines)
            .map(|(kind, _, _)| kind)
            .collect();
        assert_eq!(
            kinds,
            [
                NoticeKind::CacheMiss,
                NoticeKind::CacheMiss,
                NoticeKind::CompactionCost
            ]
        );
    }
}

#[cfg(test)]
mod non_project_cwd_tests {
    use super::is_non_project_cwd;
    use std::path::PathBuf;

    /// v0.9.6 需求3：temp 前缀过滤（pi-subagents probe 的 os.tmpdir() cwd）。
    #[test]
    fn temp_dir_cwd_is_filtered() {
        let temp = std::env::temp_dir();
        assert!(is_non_project_cwd(&temp));
        assert!(is_non_project_cwd(&temp.join("subagent-probe")));
        // 真实项目路径不过滤（含恰好含 "Temp" 字样的正常路径）
        assert!(!is_non_project_cwd(&PathBuf::from("D:/MyCodes/jishu-hub")));
        assert!(!is_non_project_cwd(&PathBuf::from("D:/work/Temp-projects")));
    }

    /// 主智能体的工作目录不再按目录过滤——测试里的 hub 数据
    /// 目录在临时目录下，换一个不在临时目录下的写法来验「只看会话号、不看目录」。
    #[test]
    fn the_lead_working_directory_is_not_filtered_by_path() {
        let lead_dir = PathBuf::from(r"D:\hub-home\.jishu-hub\command-center\dispatcher");
        assert!(!is_non_project_cwd(&lead_dir));
    }
}

/// 主智能体的会话按会话号打标之后，项目扫描只数没打标的会话。
#[cfg(test)]
mod lead_mark_scan_tests {
    use super::{
        project_files_in, project_path_of_dir, regular_session_files, session_file_ids,
        session_id_of_session_file,
    };
    use std::collections::HashSet;
    use std::path::{Path, PathBuf};

    fn touch(dir: &Path, name: &str) -> PathBuf {
        let path = dir.join(name);
        std::fs::write(&path, "{\"type\":\"session\",\"cwd\":\"D:/proj\"}\n").unwrap();
        path
    }

    #[test]
    fn the_session_id_is_the_part_after_the_timestamp() {
        let id = |name: &str| session_id_of_session_file(&PathBuf::from(name));
        assert_eq!(
            id("2026-12-05T00-33-25-067Z_01a2439e-b84b-71ad.jsonl"),
            "01a2439e-b84b-71ad"
        );
        // 不带时间戳前缀的写法：整个文件名就是会话号。
        assert_eq!(id("01a2439e-b84b-71ad.jsonl"), "01a2439e-b84b-71ad");
    }

    /// 一个目录三个会话文件（两个打了标、一个没有）：算数的只有没打标的那个。
    #[test]
    fn the_project_scan_counts_only_sessions_that_are_not_marked() {
        let dir = tempfile::tempdir().unwrap();
        let lead_a = touch(
            dir.path(),
            "2026-12-05T00-33-25-067Z_aaaaaaaa-0000-7000-8000-000000000001.jsonl",
        );
        let lead_b = touch(
            dir.path(),
            "2026-12-05T00-34-00-000Z_aaaaaaaa-0000-7000-8000-000000000002.jsonl",
        );
        let plain = touch(
            dir.path(),
            "2026-12-05T00-35-00-000Z_bbbbbbbb-0000-7000-8000-000000000001.jsonl",
        );
        std::fs::write(dir.path().join("notes.txt"), "not a session").unwrap();

        let marked: HashSet<String> = [
            "aaaaaaaa-0000-7000-8000-000000000001",
            "aaaaaaaa-0000-7000-8000-000000000002",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        let keep = |path: &Path| !marked.contains(&session_id_of_session_file(path));

        let files = project_files_in(dir.path(), &keep).expect("有一条普通会话，算项目");
        assert_eq!(
            files,
            vec![plain.clone()],
            "数量只数没打标的；别的扩展名不算"
        );
        let all = regular_session_files(dir.path(), &|_| true);
        assert_eq!(
            all.len(),
            3,
            "不看标记时三个会话文件都在（原始清单不受影响）"
        );
        assert!(all.contains(&lead_a) && all.contains(&lead_b));
    }

    /// 目录里全是打了标的会话：不算项目（项目列表里不出现）。
    #[test]
    fn a_directory_with_only_marked_lead_sessions_is_not_a_project() {
        let dir = tempfile::tempdir().unwrap();
        touch(
            dir.path(),
            "2026-12-05T00-33-25-067Z_aaaaaaaa-0000-7000-8000-000000000001.jsonl",
        );
        touch(
            dir.path(),
            "2026-12-05T00-34-00-000Z_aaaaaaaa-0000-7000-8000-000000000002.jsonl",
        );
        let keep = |_: &Path| false;
        assert!(project_files_in(dir.path(), &keep).is_none());
    }

    /// 一次性补标要的清单：目录里全部会话号，按文件名排序，别的文件不算。
    #[test]
    fn session_file_ids_lists_every_session_id_in_creation_order() {
        let dir = tempfile::tempdir().unwrap();
        touch(
            dir.path(),
            "2026-12-05T00-34-00-000Z_bbbbbbbb-0000-7000-8000-000000000002.jsonl",
        );
        touch(
            dir.path(),
            "2026-12-05T00-33-25-067Z_aaaaaaaa-0000-7000-8000-000000000001.jsonl",
        );
        std::fs::write(dir.path().join("readme.md"), "x").unwrap();
        assert_eq!(
            session_file_ids(dir.path()),
            vec![
                "aaaaaaaa-0000-7000-8000-000000000001".to_string(),
                "bbbbbbbb-0000-7000-8000-000000000002".to_string(),
            ]
        );
    }

    /// v0.10.1 需求2：目录里最早的会话在 hub 建的工作树里跑（会话头记的是工作树路径）——算它所属
    /// 的项目，项目列表里不会多出一个「工作树目录」；最早的那条在主目录时照旧取它记的。
    #[test]
    fn a_directory_whose_oldest_session_ran_in_a_hub_worktree_still_counts_as_the_project() {
        let dir = tempfile::tempdir().unwrap();
        let project = r"D:\work\app";
        let worktree = r"D:\work\app\.jishu-hub\worktrees\wt-x";
        // 会话头用 serde_json 拼：路径里的反斜杠在 JSON 里要转义，手拼会拼出读不出来的头
        let session =
            |cwd: &str| serde_json::json!({ "type": "session", "cwd": cwd }).to_string() + "\n";
        std::fs::write(
            dir.path()
                .join("2026-12-09T00-00-00-000Z_aaaaaaaa-0000-7000-8000-000000000001.jsonl"),
            session(worktree),
        )
        .unwrap();
        std::fs::write(
            dir.path()
                .join("2026-12-09T00-00-01-000Z_bbbbbbbb-0000-7000-8000-000000000001.jsonl"),
            session(project),
        )
        .unwrap();
        let files = regular_session_files(dir.path(), &|_| true);
        assert_eq!(project_path_of_dir(&files).as_deref(), Some(project));

        // 最早的那条在主目录：照旧
        std::fs::write(
            dir.path()
                .join("2026-12-09T00-00-00-000Z_aaaaaaaa-0000-7000-8000-000000000001.jsonl"),
            session(project),
        )
        .unwrap();
        assert_eq!(project_path_of_dir(&files).as_deref(), Some(project));
        // 读不出工作目录的不算项目
        assert_eq!(project_path_of_dir(&[]), None);
    }
}

/// 这个会话自己的记录文件在哪（v0.10.1 需求6，D16 乙）：切换智能体时把路径告诉接手的智能体。
#[cfg(test)]
mod session_file_location_tests {
    use super::find_pi_session_file_in_dir;

    /// 文件名后缀像、会话头也真的是它才算；名字像但头是别的会话的不算；目录不在不算。
    #[test]
    fn finds_the_file_whose_header_really_is_this_session() {
        let dir = tempfile::tempdir().unwrap();
        let id = "cccccccc-0000-7000-8000-000000000001";
        let real = dir
            .path()
            .join(format!("2026-12-10T00-00-00-000Z_{id}.jsonl"));
        std::fs::write(
            &real,
            serde_json::json!({ "type": "session", "id": id, "cwd": "D:/work/app" }).to_string()
                + "\n",
        )
        .unwrap();
        // 名字像、会话头是别的会话：不算（名字排在前面也不算）
        let look_alike = dir
            .path()
            .join(format!("2026-12-09T00-00-00-000Z_{id}.jsonl"));
        std::fs::write(
            &look_alike,
            serde_json::json!({ "type": "session", "id": "dddddddd-0000-7000-8000-000000000002", "cwd": "D:/work/app" }).to_string()
                + "\n",
        )
        .unwrap();
        assert_eq!(find_pi_session_file_in_dir(dir.path(), id), Some(real));
        assert_eq!(
            find_pi_session_file_in_dir(dir.path(), "dddddddd-0000-7000-8000-000000000002"),
            None,
            "文件名后缀对不上，光有会话头不算"
        );
        assert_eq!(find_pi_session_file_in_dir(dir.path(), "no-such-id"), None);
        assert_eq!(
            find_pi_session_file_in_dir(&dir.path().join("missing"), id),
            None
        );
    }
}

/// v0.10.3 需求5：读列表 / 读正文的读取提速（③④⑤ 的机制面）。
#[cfg(test)]
mod read_speed_tests {
    use super::*;
    use std::time::SystemTime;

    fn write_session_file(dir: &Path, id: &str, first_question: &str) -> PathBuf {
        let path = dir.join(format!("2026-12-24T00-00-00-000Z_{id}.jsonl"));
        fs::write(
            &path,
            serde_json::json!({
                "type": "session", "version": 3, "id": id,
                "timestamp": "2026-12-24T00:00:00.000Z", "cwd": "D:\\Work\\r5-demo"
            })
            .to_string()
                + "\n"
                + &serde_json::json!({
                    "type": "message_start", "id": "u1", "parentId": null,
                    "timestamp": "2026-12-24T00:00:01.000Z",
                    "message": { "role": "user", "content": first_question, "timestamp": 1 }
                })
                .to_string()
                + "\n",
        )
        .unwrap();
        path
    }

    /// ⑤ 读列表复用已有的解析结果：文件 mtime/size 都没变（缓存契约内「文件未变」）时，
    /// 第二遍列表直接用缓存里的解析结果，不再重新解析——改写文件内容但把 mtime 拨回去，
    /// 列表给出的还是缓存里那份的标题。修前列表每次都全文解析，这条会红。
    #[test]
    fn list_sessions_reuses_parsed_results_within_the_cache_contract() {
        let _home = crate::agent::jishu_self::paths::use_temp_home_for_test();
        crate::agent::jishu_self::paths::assert_writes_stay_in_temp_home(_home.path());
        let project = r"D:\Work\r5-list-cache";
        let encoded = crate::project::encode_project_path(project);
        let dir = pi_session_dir(project).unwrap();
        fs::create_dir_all(&dir).unwrap();
        let id = "rrrrrrrr-5000-7000-8000-000000000051";
        let path = write_session_file(&dir, &id, "第一问");

        let first = list_pi_sessions(&encoded).unwrap();
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].display_name.as_deref(), Some("第一问"));

        // 原地改写：内容换成「第二问」（同为三个汉字、字节数相同），mtime 拨回原值——
        // 缓存按 (mtime, size) 认「文件未变」，此时列表必须还认缓存里那份。
        let original_meta = fs::metadata(&path).unwrap();
        let original_mtime: SystemTime = original_meta.modified().unwrap();
        write_session_file(&dir, &id, "第二问");
        {
            let f = fs::OpenOptions::new().write(true).open(&path).unwrap();
            f.set_times(std::fs::FileTimes::new().set_modified(original_mtime))
                .unwrap();
        }
        assert_eq!(
            fs::metadata(&path).unwrap().len(),
            original_meta.len(),
            "前置：改写后字节数不变"
        );

        let second = list_pi_sessions(&encoded).unwrap();
        assert_eq!(
            second[0].display_name.as_deref(),
            Some("第一问"),
            "mtime/size 未变时列表要复用解析缓存，不再重新解析"
        );
    }

    /// 缓存契约的另一面：文件真的变了（mtime 变了），列表必须给出新内容——不许拿旧缓存。
    #[test]
    fn list_sessions_reparses_when_the_file_really_changed() {
        let _home = crate::agent::jishu_self::paths::use_temp_home_for_test();
        let project = r"D:\Work\r5-list-invalidate";
        let encoded = crate::project::encode_project_path(project);
        let dir = pi_session_dir(project).unwrap();
        fs::create_dir_all(&dir).unwrap();
        let id = "rrrrrrrr-5000-7000-8000-000000000052";
        write_session_file(&dir, &id, "第一问");
        assert_eq!(
            list_pi_sessions(&encoded).unwrap()[0]
                .display_name
                .as_deref(),
            Some("第一问")
        );

        // 真改：新标题 + 新消息，mtime 自然变新
        let path = dir.join(format!("2026-12-24T00-00-00-000Z_{id}.jsonl"));
        fs::write(
            &path,
            serde_json::json!({
                "type": "session", "version": 3, "id": id,
                "timestamp": "2026-12-24T00:00:00.000Z", "cwd": "D:\\Work\\r5-list-invalidate"
            })
            .to_string()
                + "\n" + &serde_json::json!({
                "type": "message_start", "id": "u1", "parentId": null,
                "timestamp": "2026-12-24T00:00:01.000Z",
                "message": { "role": "user", "content": "改过之后的问法长了一截", "timestamp": 2 }
            })
            .to_string() + "\n",
        )
        .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        let third = list_pi_sessions(&encoded).unwrap();
        assert_eq!(
            third[0].display_name.as_deref(),
            Some("改过之后的问法长了一截")
        );
    }

    /// ④ 读正文在「一串长得像的文件」里找对那一个：名字后缀像但会话头是别的会话的不算，
    /// 返回的是真目标的消息。定位改法（只读第一行）不能改坏这个行为。
    #[test]
    fn load_messages_finds_the_right_session_among_look_alikes() {
        let _home = crate::agent::jishu_self::paths::use_temp_home_for_test();
        let project = r"D:\Work\r5-locate";
        let encoded = crate::project::encode_project_path(project);
        let dir = pi_session_dir(project).unwrap();
        fs::create_dir_all(&dir).unwrap();
        let target = "rrrrrrrr-5000-7000-8000-000000000053";
        let other = "ffffffff-5000-7000-8000-000000000054";
        // 名字后缀像目标、会话头是别的会话（排在字母序前面）
        let look_alike = dir.join(format!("2026-12-23T00-00-00-000Z_{target}.jsonl"));
        fs::write(
            &look_alike,
            serde_json::json!({ "type": "session", "id": other, "cwd": project }).to_string()
                + "\n",
        )
        .unwrap();
        let real = write_session_file(&dir, &target, "真目标的问题");
        assert!(real
            .file_name()
            .unwrap()
            .to_string_lossy()
            .ends_with(&format!("_{target}.jsonl")));

        let messages = load_pi_session_messages(&target, &encoded).unwrap();
        assert_eq!(messages.len(), 1);
        let crate::session::ContentBlock::Text { text, .. } = &messages[0].content[0] else {
            panic!("应是文本消息");
        };
        assert_eq!(text, "真目标的问题");
        // 真的不在：报「找不到」而不是 panic
        assert!(load_pi_session_messages("no-such-id", &encoded).is_err());
    }

    /// ④ 定位不再逐个全文解析：读正文的函数体里先用第一行会话头定位（`find_pi_session_file_in_dir`），
    /// 不再对目录里每个文件跑全文解析。读源码钉住（照 commands/sessions.rs 守卫的写法）。
    #[test]
    fn load_messages_locates_by_first_line_not_by_full_scan() {
        // 文件是 CRLF 行尾：先归一再切，函数体才能真正被「列 0 的右括号」框住（否则会切到文件尾，
        // 把下面的测试模块也切进来，守卫就假绿了）。
        let src = include_str!("pi_session.rs").replace("\r\n", "\n");
        let signature = ["pub(crate) fn load_", "pi_session_messages("].concat();
        let head = src
            .split(&signature)
            .nth(1)
            .expect("load_pi_session_messages 必须能找到");
        let body = head.split("\n}\n").next().expect("找到函数体");
        assert!(
            body.contains("find_pi_session_file_in_dir"),
            "读正文先用第一行会话头定位，不再逐个全文解析：{body}"
        );
    }

    /// 走查修复 O2：解析缓存满员不再全清——只逐「最近最少使用」的一份，
    /// 刚用过的热条目留得住（旧 clear() 把热的也丢、下次切换全部重解析）。
    /// 注：缓存是进程级全局、cargo 并行跑测试时别的用例也在写入，所以这里
    /// 只断言对并行鲁棒的两件事（热条目存活、条数不超上限）；「逐出的恰好
    /// 是最旧那份」由变异检查钉（把逐出改回 clear()，本用例变红）。
    #[test]
    fn parse_cache_evicts_only_the_least_recently_used() {
        let tmp = tempfile::tempdir().unwrap();
        let make_file = |name: &str| {
            let path = tmp.path().join(name);
            fs::write(&path, "{}").unwrap();
            path
        };
        let session = |id: &str| crate::session::Session {
            id: id.to_string(),
            path: PathBuf::new(),
            messages: Vec::new(),
            started_at: None,
            display_name: None,
            last_active: None,
            project_path: None,
            agent_id: None,
        };
        // 清场（进程级全局，别把前面用例留的条目算进来），塞满上限。
        parse_cache().lock().unwrap().clear();
        let mut paths = Vec::new();
        for i in 0..PARSE_CACHE_CAP {
            let path = make_file(&format!("s{i:02}.jsonl"));
            session_parse_cache_put(&path, session(&format!("id{i:02}")));
            paths.push(path);
        }
        // 访问最后一份（变热），再写第 65 份：旧 clear() 会把热的也清掉，
        // LRU 只逐最旧、最后一份留得住（选最后放的那份，是为了不被并行
        // 跑的其他用例的写入当成「最旧」逐掉）。
        let hot = paths.last().unwrap();
        assert!(session_parse_cache_get(hot).is_some(), "预热命中");
        let extra = make_file("extra.jsonl");
        session_parse_cache_put(&extra, session("extra"));
        assert!(
            session_parse_cache_get(hot).is_some(),
            "刚用过的热条目不得被全清（旧 clear() 行为不得回归）"
        );
        assert!(session_parse_cache_get(&extra).is_some(), "最新的在");
        // 条数不超上限（put 自身保证不涨过上限）。
        assert!(
            parse_cache().lock().unwrap().len() <= PARSE_CACHE_CAP,
            "缓存条数超上限"
        );
        // 清场：不把本用例的条目留给后面的用例。
        parse_cache().lock().unwrap().clear();
    }
}
