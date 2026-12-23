use chrono::{DateTime, Local, Utc};
use rusqlite::{Connection, OpenFlags};
use serde::Deserialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

use crate::agent::{AgentCapabilities, AgentHealth, AgentInfo, ChatRequest};

pub struct OpencodeAdapter;

impl OpencodeAdapter {
    pub fn new() -> Self {
        Self
    }

    /// opencode CLI 的默认候选安装位置（原 `discovery::default_candidates_for("opencode")`，
    /// 随清单下沉进适配器——二进制名在这里是户口，不是按身份分支）。
    fn default_candidates() -> Vec<String> {
        #[cfg(not(target_os = "windows"))]
        let home = dirs::home_dir().unwrap_or_default();
        #[cfg(not(target_os = "windows"))]
        let home_str = home.to_string_lossy().to_string();

        #[cfg(target_os = "windows")]
        {
            let appdata = std::env::var("APPDATA").unwrap_or_default();
            let local_appdata = std::env::var("LOCALAPPDATA").unwrap_or_default();
            let userprofile = std::env::var("USERPROFILE").unwrap_or_default();
            vec![
                format!("{}\\npm\\opencode.cmd", appdata),
                format!("{}\\.bun\\bin\\opencode", userprofile),
                format!("{}\\Programs\\opencode\\opencode.exe", local_appdata),
            ]
        }

        #[cfg(not(target_os = "windows"))]
        {
            vec![
                format!("{}/.bun/bin/opencode", home_str),
                "/usr/local/bin/opencode".to_string(),
            ]
        }
    }
}

/// 读会话这类 CLI 回落的期限（R1-05）：导出一条会话、列五百条清单，正常几秒内——给足余量，
/// 但不再是没有时限。修前子进程挂住时读会话永远不返回（聚合会话切换、列表刷新都会走到）。
const EXPORT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);
const SESSION_LIST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

/// 跑一条 opencode CLI 子进程并等它结束，最多等 `limit`；到期没结束：结束**整棵进程树**、
/// 报一条人话（R1-05）。输出用独立线程接着收——管道写满会把子进程卡死，不能只轮询进程；
/// 线程靠子进程退出后的 EOF 收尾（超时杀掉之后同样收尾）。语义照
/// [`crate::process_command::run_bounded_command`]，那是异步版；这里是阻塞线程池里的同步调用。
/// `display_name` 是「哪家」的显示名（决策清单 D29：界面文案三段式，系统报错原文只进日志；
/// 取法 = 本适配器 `info().display_name`，先例 plugin::display_name）。
fn run_bounded(
    mut command: std::process::Command,
    what: &str,
    limit: std::time::Duration,
    display_name: &str,
) -> Result<std::process::Output, String> {
    command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    crate::process_command::std_no_window(&mut command);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(e) => {
            // 决策清单 D29：spawn 失败（程序找不到 / 启动失败）——原文只进日志，
            // 界面拿中文三段式（哪家 / 可能原因 / 怎么办）。
            log::warn!("[opencode] {what} spawn failed: {e}");
            return Err(crate::agent::third_party_error::user_message(
                crate::agent::third_party_error::ThirdPartyFailureKind::SpawnFailed,
                display_name,
            ));
        }
    };
    let pid = child.id();
    fn drain<R: std::io::Read + Send + 'static>(
        pipe: Option<R>,
    ) -> std::thread::JoinHandle<Vec<u8>> {
        std::thread::spawn(move || {
            let mut buffer = Vec::new();
            if let Some(mut pipe) = pipe {
                let _ = std::io::Read::read_to_end(&mut pipe, &mut buffer);
            }
            buffer
        })
    }
    let stdout_thread = drain(child.stdout.take());
    let stderr_thread = drain(child.stderr.take());
    let deadline = std::time::Instant::now() + limit;
    let mut exit_status = None;
    while exit_status.is_none() {
        match child.try_wait() {
            Ok(Some(status)) => exit_status = Some(status),
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    if let Err(e) = crate::process_control::terminate_process_tree(pid) {
                        log::warn!("[opencode] 结束超时的子进程失败（{what}，pid {pid}）：{e}");
                    }
                    // 让它真的退掉，输出线程才拿得到 EOF。
                    let _ = child.wait();
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Err(e) => {
                // 决策清单 D29：系统报错原文只进日志；界面拿中文三段式。
                log::warn!("[opencode] {what} try_wait failed: {e}");
                return Err(crate::agent::third_party_error::user_message(
                    crate::agent::third_party_error::ThirdPartyFailureKind::CliCallAborted,
                    display_name,
                ));
            }
        }
    }
    let stdout = stdout_thread.join().unwrap_or_default();
    let stderr = stderr_thread.join().unwrap_or_default();
    match exit_status {
        Some(status) => Ok(std::process::Output {
            status,
            stdout,
            stderr,
        }),
        None => Err(format!(
            "{what}超过 {} 秒仍未结束，已强制结束——请稍后再试；反复出现时请检查这台机器上的 opencode 命令。",
            limit.as_secs()
        )),
    }
}

fn event_type(event: &serde_json::Value) -> Option<&str> {
    event
        .get("type")
        .or_else(|| event.get("part").and_then(|part| part.get("type")))
        .and_then(|v| v.as_str())
}
#[derive(Debug, Deserialize)]
struct OpencodeSessionListEntry {
    id: String,
    title: Option<String>,
    updated: Option<i64>,
    created: Option<i64>,
    directory: Option<String>,
}

#[derive(Debug, Deserialize)]
struct OpencodeExport {
    messages: Vec<OpencodeExportMessage>,
}

#[derive(Debug, Deserialize)]
struct OpencodeExportMessage {
    info: OpencodeExportMessageInfo,
    #[serde(default)]
    parts: Vec<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
struct OpencodeExportMessageInfo {
    role: String,
    time: Option<OpencodeExportTime>,
}

#[derive(Debug, Deserialize)]
struct OpencodeExportTime {
    created: Option<i64>,
}

fn parse_session_list(
    raw: &str,
    project_path: &str,
) -> Result<Vec<crate::session::Session>, String> {
    let json = extract_json(raw).ok_or_else(|| "No JSON session list found".to_string())?;
    let entries: Vec<OpencodeSessionListEntry> =
        serde_json::from_str(json).map_err(|e| e.to_string())?;
    let mut sessions = entries
        .into_iter()
        .filter(|entry| {
            entry
                .directory
                .as_deref()
                .map(|dir| same_path(dir, project_path))
                .unwrap_or(false)
        })
        .map(|entry| {
            let started_at = entry.created.and_then(datetime_from_millis);
            let last_active = entry.updated.and_then(datetime_from_millis);
            crate::session::Session {
                id: entry.id.clone(),
                path: PathBuf::from(project_path).join(format!("{}.opencode.json", entry.id)),
                messages: Vec::new(),
                started_at,
                display_name: entry.title.filter(|title| !title.trim().is_empty()),
                last_active,
                project_path: Some(project_path.to_string()),
                agent_id: Some("opencode".to_string()),
            }
        })
        .collect::<Vec<_>>();

    sessions.sort_by_key(|s| std::cmp::Reverse(s.last_active));
    Ok(sessions)
}

fn parse_project_list(raw: &str) -> Result<Vec<crate::project::Project>, String> {
    let json = extract_json(raw).ok_or_else(|| "No JSON session list found".to_string())?;
    let entries: Vec<OpencodeSessionListEntry> =
        serde_json::from_str(json).map_err(|e| e.to_string())?;

    let mut grouped: HashMap<String, (String, usize, Option<i64>)> = HashMap::new();
    for entry in entries {
        let Some(directory) = entry.directory.filter(|dir| !dir.trim().is_empty()) else {
            continue;
        };
        if !PathBuf::from(&directory).is_dir() {
            continue;
        }

        let key = path_key(&directory);
        let timestamp = entry.updated.or(entry.created);
        let item = grouped.entry(key).or_insert((directory, 0, None));
        item.1 += 1;
        if timestamp > item.2 {
            item.2 = timestamp;
        }
    }

    let mut projects = grouped
        .into_values()
        .filter_map(|(directory, session_count, last_active_ms)| {
            crate::project::project_from_agent_path(
                &directory,
                "opencode",
                session_count,
                last_active_ms.and_then(format_millis_local),
            )
        })
        .collect::<Vec<_>>();
    projects.sort_by(|a, b| b.last_active.cmp(&a.last_active));
    Ok(projects)
}

fn scan_projects_from_db() -> Result<Vec<crate::project::Project>, String> {
    let db_path = opencode_db_path()?;
    scan_projects_from_db_path(&db_path, &crate::project::marked_lead_sessions())
}

/// Open Code 的库按目录数会话。打了标的主智能体会话不算（`lead`，v0.10.0 需求2 装包后反馈——主智能体用
/// Open Code 跑任务时，会话记在 Open Code 自己的库里；不认标记的话，主智能体的工作目录会作为一个项目
/// 出现在常规会话区的项目页上）：会话数、最后活跃时间只看没打标的；一个目录里全是打了标的 → 不算项目。
fn scan_projects_from_db_path(
    db_path: &Path,
    lead: &crate::project::LeadMarks,
) -> Result<Vec<crate::project::Project>, String> {
    if !db_path.is_file() {
        return Ok(Vec::new());
    }

    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| e.to_string())?;

    let mut stmt = conn
        .prepare(
            "SELECT directory, id, COALESCE(time_updated, time_created) \
             FROM session \
             WHERE directory IS NOT NULL AND directory != ''",
        )
        .map_err(|e| e.to_string())?;

    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<i64>>(2)?,
            ))
        })
        .map_err(|e| e.to_string())?;

    let mut grouped: HashMap<String, (String, usize, Option<i64>)> = HashMap::new();
    for row in rows {
        let (directory, id, timestamp) = row.map_err(|e| e.to_string())?;
        if lead.contains(&id) {
            continue;
        }
        if !PathBuf::from(&directory).is_dir() {
            continue;
        }

        let key = path_key(&directory);
        let item = grouped.entry(key).or_insert((directory, 0, None));
        item.1 += 1;
        if timestamp > item.2 {
            item.2 = timestamp;
        }
    }

    let mut projects = grouped
        .into_values()
        .filter_map(|(directory, session_count, last_active_ms)| {
            crate::project::project_from_agent_path(
                &directory,
                "opencode",
                session_count,
                last_active_ms.and_then(format_millis_local),
            )
        })
        .collect::<Vec<_>>();
    projects.sort_by(|a, b| b.last_active.cmp(&a.last_active));
    Ok(projects)
}

fn parse_export_messages(raw: &str) -> Result<Vec<crate::session::Message>, String> {
    let json = extract_json(raw).ok_or_else(|| "No JSON export found".to_string())?;
    let exported: OpencodeExport = serde_json::from_str(json).map_err(|e| e.to_string())?;
    let mut messages = Vec::new();

    for message in exported.messages {
        if message.info.role != "user" && message.info.role != "assistant" {
            continue;
        }

        let mut content = Vec::new();
        for part in &message.parts {
            append_part_blocks(part, &mut content);
        }

        if content.is_empty() {
            continue;
        }

        messages.push(crate::session::Message {
            role: message.info.role,
            content,
            timestamp: message.info.time.and_then(|time| time.created),
            unsent: None,
            provider: None,
            model: None,
            origin: None,
        });
    }

    Ok(messages)
}

/// Map a single opencode message `part` JSON value into normalized content
/// blocks. Shared by the CLI-export path and the SQLite path so both produce
/// identical content (and therefore identical search results).
fn append_part_blocks(part: &serde_json::Value, content: &mut Vec<crate::session::ContentBlock>) {
    let part_type = part
        .get("type")
        .and_then(|v| v.as_str())
        .unwrap_or_default();
    match part_type {
        "text" => {
            if let Some(text) = part.get("text").and_then(|v| v.as_str()) {
                if !text.trim().is_empty() {
                    content.push(crate::session::ContentBlock::Text {
                        text: text.to_string(),
                        tool_ids: Vec::new(),
                    });
                }
            }
        }
        "thinking" | "reasoning" => {
            if let Some(text) = part
                .get("thinking")
                .or_else(|| part.get("text"))
                .and_then(|v| v.as_str())
            {
                if !text.trim().is_empty() {
                    content.push(crate::session::ContentBlock::Thinking {
                        thinking: text.to_string(),
                    });
                }
            }
        }
        "tool" => {
            let call_id = part
                .get("callID")
                .or_else(|| part.get("call_id"))
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let tool = part
                .get("tool")
                .and_then(|v| v.as_str())
                .unwrap_or("tool")
                .to_string();
            let state = part.get("state").unwrap_or(part);
            let input = state
                .get("input")
                .cloned()
                .unwrap_or(serde_json::Value::Null);

            if !call_id.is_empty() {
                content.push(crate::session::ContentBlock::ToolUse {
                    id: call_id.clone(),
                    name: tool,
                    input,
                    // 渲染意图在回放出口统一补（commands::sessions::get_session_messages）。
                    view: None,
                });

                if let Some(output) = state.get("output").cloned() {
                    content.push(crate::session::ContentBlock::ToolResult {
                        tool_use_id: call_id,
                        content: output,
                        is_error: state
                            .get("status")
                            .and_then(|v| v.as_str())
                            .map(|status| status.eq_ignore_ascii_case("error"))
                            .unwrap_or(false),
                        // 需求12：opencode 无 details 语义，None。
                        details: None,
                    });
                }
            }
        }
        _ => {}
    }
}

/// Read a session's messages directly from the opencode SQLite store, avoiding
/// an `opencode export` subprocess spawn per session.
fn read_session_messages_from_db(
    conn: &Connection,
    session_id: &str,
) -> Result<Vec<crate::session::Message>, String> {
    let msg_rows: Vec<(String, String)> = {
        let mut stmt = conn
            .prepare_cached(
                "SELECT id, data FROM message WHERE session_id = ?1 ORDER BY time_created ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([session_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| e.to_string())?;
        rows.filter_map(|r| r.ok()).collect()
    };

    let mut part_stmt = conn
        .prepare_cached("SELECT data FROM part WHERE message_id = ?1 ORDER BY time_created ASC")
        .map_err(|e| e.to_string())?;

    let mut messages = Vec::new();
    for (msg_id, msg_data) in msg_rows {
        let info: serde_json::Value = match serde_json::from_str(&msg_data) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let role = info
            .get("role")
            .and_then(|v| v.as_str())
            .unwrap_or_default();
        if role != "user" && role != "assistant" {
            continue;
        }
        let timestamp = info
            .get("time")
            .and_then(|t| t.get("created"))
            .and_then(|v| v.as_i64());

        let mut content = Vec::new();
        let part_rows = part_stmt
            .query_map([&msg_id], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        for raw in part_rows.filter_map(|r| r.ok()) {
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) {
                append_part_blocks(&value, &mut content);
            }
        }

        if content.is_empty() {
            continue;
        }
        messages.push(crate::session::Message {
            role: role.to_string(),
            content,
            timestamp,
            unsent: None,
            provider: None,
            model: None,
            origin: None,
        });
    }
    Ok(messages)
}

/// List sessions for a project directly from the opencode SQLite store,
/// hydrating messages in the same pass without spawning any subprocess.
fn list_sessions_from_db(
    db_path: &Path,
    project_path: &str,
) -> Result<Vec<crate::session::Session>, String> {
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| e.to_string())?;

    let session_rows: Vec<(String, String, i64, i64)> = {
        let mut stmt = conn
            .prepare(
                "SELECT id, title, directory, time_created, time_updated \
                 FROM session WHERE directory IS NOT NULL AND directory != ''",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                    row.get::<_, i64>(4)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        rows.filter_map(|r| r.ok())
            .filter(|(_, _, dir, _, _)| same_path(dir, project_path))
            .map(|(id, title, _, created, updated)| (id, title, created, updated))
            .collect()
    };

    let mut sessions = Vec::new();
    for (id, title, created, updated) in session_rows {
        let messages = read_session_messages_from_db(&conn, &id).unwrap_or_default();
        sessions.push(crate::session::Session {
            path: PathBuf::from(project_path).join(format!("{}.opencode.json", id)),
            id,
            messages,
            started_at: datetime_from_millis(created),
            display_name: Some(title).filter(|t| !t.trim().is_empty()),
            last_active: datetime_from_millis(updated),
            project_path: Some(project_path.to_string()),
            agent_id: Some("opencode".to_string()),
        });
    }

    sessions.sort_by_key(|s| std::cmp::Reverse(s.last_active));
    Ok(sessions)
}

#[cfg(test)]
fn hydrate_session_messages<F>(sessions: &mut [crate::session::Session], mut export_raw: F)
where
    F: FnMut(&str) -> Result<String, String>,
{
    for session in sessions {
        if !session.messages.is_empty() {
            continue;
        }

        if let Ok(raw) = export_raw(&session.id) {
            if let Ok(messages) = parse_export_messages(&raw) {
                session.messages = messages;
            }
        }
    }
}

fn datetime_from_millis(value: i64) -> Option<DateTime<Utc>> {
    DateTime::from_timestamp_millis(value)
}

fn extract_json(raw: &str) -> Option<&str> {
    let start = raw.find(['{', '['])?;
    let end = raw.rfind(['}', ']'])?;
    if end > start {
        Some(raw[start..=end].trim())
    } else {
        None
    }
}

fn same_path(left: &str, right: &str) -> bool {
    path_key(left) == path_key(right)
}

fn path_key(value: &str) -> String {
    let path = std::path::Path::new(value);
    std::fs::canonicalize(path)
        .map(|p| p.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_else(|_| {
            let p = std::path::PathBuf::from(value);
            let s = p.to_string_lossy().to_string();
            // Normalize path separators so "/a/b" and "\a\b" compare equal
            s.replace('/', std::path::MAIN_SEPARATOR_STR)
                .trim_end_matches(std::path::MAIN_SEPARATOR)
                .to_ascii_lowercase()
        })
}

fn format_millis_local(value: i64) -> Option<String> {
    DateTime::from_timestamp_millis(value).map(|datetime: DateTime<Utc>| {
        datetime
            .with_timezone(&Local)
            .format("%Y-%m-%d %H:%M")
            .to_string()
    })
}

fn opencode_config_dir() -> Result<PathBuf, Box<dyn std::error::Error>> {
    let home = dirs::home_dir().ok_or("Cannot find home directory")?;
    Ok(home.join(".config").join("opencode"))
}

fn opencode_db_path() -> Result<PathBuf, String> {
    let home = dirs::home_dir().ok_or_else(|| "Cannot find home directory".to_string())?;
    Ok(home
        .join(".local")
        .join("share")
        .join("opencode")
        .join("opencode.db"))
}

fn opencode_config_path() -> Result<PathBuf, Box<dyn std::error::Error>> {
    let dir = opencode_config_dir()?;
    let json = dir.join("opencode.json");
    if json.exists() {
        return Ok(json);
    }
    let jsonc = dir.join("opencode.jsonc");
    if jsonc.exists() {
        return Ok(jsonc);
    }
    Ok(json)
}

fn opencode_backup_dir() -> Result<PathBuf, Box<dyn std::error::Error>> {
    let dir = opencode_config_dir()?.join("backups");
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

fn read_opencode_config_value() -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    let path = opencode_config_path()?;
    if !path.exists() {
        return Ok(serde_json::json!({
            "$schema": "https://opencode.ai/config.json"
        }));
    }
    let content = std::fs::read_to_string(path)?;
    parse_json_or_jsonc(&content).map_err(|e| e.into())
}

/// 项目根 opencode.json / opencode.jsonc 读取（v0.7.4 项目配置适配）。
fn load_project_opencode_json(
    project_path: &str,
) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    let base = std::path::Path::new(project_path);
    for name in ["opencode.json", "opencode.jsonc"] {
        let p = base.join(name);
        if p.exists() {
            let content = std::fs::read_to_string(&p)?;
            return Ok(parse_json_or_jsonc(&content)?);
        }
    }
    Ok(serde_json::json!({}))
}

/// 写项目 opencode.json 的 model 键（其余字段原样保留；空 = 删除键）。
/// 始终写 opencode.json（.jsonc 项目里也以 json 落盘，opencode 兼容读取）。
fn save_project_opencode_model(
    project_path: &str,
    model: Option<&str>,
) -> Result<(), Box<dyn std::error::Error>> {
    let path = std::path::Path::new(project_path).join("opencode.json");
    let mut value = load_project_opencode_json(project_path)?;
    let obj = value
        .as_object_mut()
        .ok_or("project opencode config must be an object")?;
    match model {
        Some(m) if !m.is_empty() => {
            obj.insert("model".to_string(), serde_json::json!(m));
        }
        _ => {
            obj.remove("model");
        }
    }
    crate::util::atomic_write(&path, serde_json::to_string_pretty(&value)?.as_bytes())?;
    Ok(())
}

fn parse_json_or_jsonc(raw: &str) -> Result<serde_json::Value, serde_json::Error> {
    serde_json::from_str(raw).or_else(|_| serde_json::from_str(&strip_json_comments(raw)))
}

fn strip_json_comments(raw: &str) -> String {
    let mut output = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    let mut in_string = false;
    let mut escaped = false;

    while let Some(ch) = chars.next() {
        if in_string {
            output.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }

        if ch == '"' {
            in_string = true;
            output.push(ch);
            continue;
        }

        if ch == '/' && chars.peek() == Some(&'/') {
            chars.next();
            for next in chars.by_ref() {
                if next == '\n' {
                    output.push('\n');
                    break;
                }
            }
            continue;
        }

        if ch == '/' && chars.peek() == Some(&'*') {
            chars.next();
            let mut prev = '\0';
            for next in chars.by_ref() {
                if prev == '*' && next == '/' {
                    break;
                }
                prev = next;
            }
            continue;
        }

        output.push(ch);
    }

    output
}

#[cfg(test)]
fn parse_opencode_config(raw: &str) -> Result<crate::config::ClaudeConfig, String> {
    let value = parse_json_or_jsonc(raw).map_err(|e| e.to_string())?;
    opencode_value_to_shared_config(&value)
}

fn opencode_value_to_shared_config(
    value: &serde_json::Value,
) -> Result<crate::config::ClaudeConfig, String> {
    let mut config = crate::config::ClaudeConfig {
        model: value
            .get("model")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
        // v0.7.4 R12：自定义供应商段原样透出（UI 全量带回，未知键保留）。
        custom_providers: value.get("provider").and_then(|v| v.as_object()).cloned(),
        small_model: value
            .get("small_model")
            .or_else(|| value.get("smallModel"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
        ..Default::default()
    };

    if let Some(mcp) = value.get("mcp").and_then(|v| v.as_object()) {
        let mut servers = HashMap::new();
        for (name, server) in mcp {
            if let Some(server_obj) = server.as_object() {
                let command_value = server_obj.get("command");
                let (command, args) = match command_value {
                    Some(serde_json::Value::Array(items)) => {
                        let mut values = items.iter().filter_map(|item| item.as_str());
                        let command = values.next().map(|s| s.to_string());
                        let args = values.map(|s| s.to_string()).collect::<Vec<_>>();
                        (command, if args.is_empty() { None } else { Some(args) })
                    }
                    Some(serde_json::Value::String(command)) => (
                        Some(command.clone()),
                        server_obj.get("args").and_then(|v| {
                            v.as_array().map(|arr| {
                                arr.iter()
                                    .filter_map(|item| item.as_str().map(|s| s.to_string()))
                                    .collect::<Vec<_>>()
                            })
                        }),
                    ),
                    _ => (None, None),
                };

                servers.insert(
                    name.clone(),
                    crate::config::McpServerConfig {
                        command,
                        args,
                        env: server_obj
                            .get("environment")
                            .or_else(|| server_obj.get("env"))
                            .and_then(|v| v.as_object())
                            .map(|map| {
                                map.iter()
                                    .map(|(k, v)| (k.clone(), v.clone()))
                                    .collect::<HashMap<_, _>>()
                            }),
                        cwd: server_obj
                            .get("cwd")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string()),
                        server_type: server_obj
                            .get("type")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string()),
                        url: server_obj
                            .get("url")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string()),
                        headers: None,
                        tool_exposure: None,
                    },
                );
            }
        }
        if !servers.is_empty() {
            config.mcp_servers = Some(servers);
        }
    }

    if let Some(plugins) = value.get("plugin").and_then(|v| v.as_array()) {
        let enabled = plugins
            .iter()
            .filter_map(|item| item.as_str())
            .map(|name| (name.to_string(), true))
            .collect::<HashMap<_, _>>();
        if !enabled.is_empty() {
            config.enabled_plugins = Some(enabled);
        }
    }

    Ok(config)
}

fn merge_opencode_config(
    mut existing: serde_json::Value,
    config: &crate::config::ClaudeConfig,
) -> Result<serde_json::Value, String> {
    if !existing.is_object() {
        existing = serde_json::json!({});
    }
    let obj = existing
        .as_object_mut()
        .ok_or_else(|| "opencode config must be an object".to_string())?;

    if !obj.contains_key("$schema") {
        obj.insert(
            "$schema".to_string(),
            serde_json::json!("https://opencode.ai/config.json"),
        );
    }

    set_or_remove_string(obj, "model", config.model.as_deref());
    set_or_remove_string(obj, "small_model", config.small_model.as_deref());

    // v0.7.4 R12：自定义供应商段。前端编辑时全量带回（含未知键），整体
    // 替换以支持删除供应商；None = 本次未涉及，保留文件原样。
    if let Some(providers) = &config.custom_providers {
        if providers.is_empty() {
            obj.remove("provider");
        } else {
            obj.insert(
                "provider".to_string(),
                serde_json::Value::Object(providers.clone()),
            );
        }
    }

    if let Some(plugins) = &config.enabled_plugins {
        let enabled = plugins
            .iter()
            .filter(|(_, enabled)| **enabled)
            .map(|(name, _)| serde_json::Value::String(name.clone()))
            .collect::<Vec<_>>();
        if enabled.is_empty() {
            obj.remove("plugin");
        } else {
            obj.insert("plugin".to_string(), serde_json::Value::Array(enabled));
        }
    }

    if let Some(mcp_servers) = &config.mcp_servers {
        let mut existing_mcp = obj
            .remove("mcp")
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        for (name, server) in mcp_servers {
            let mut server_obj = existing_mcp
                .remove(name)
                .and_then(|v| v.as_object().cloned())
                .unwrap_or_default();

            if let Some(server_type) = &server.server_type {
                server_obj.insert("type".to_string(), serde_json::json!(server_type));
            } else if server.command.is_some() {
                server_obj.insert("type".to_string(), serde_json::json!("local"));
            } else if server.url.is_some() {
                server_obj.insert("type".to_string(), serde_json::json!("remote"));
            }

            if let Some(command) = &server.command {
                let mut command_parts = vec![serde_json::Value::String(command.clone())];
                if let Some(args) = &server.args {
                    command_parts.extend(args.iter().cloned().map(serde_json::Value::String));
                }
                server_obj.insert(
                    "command".to_string(),
                    serde_json::Value::Array(command_parts),
                );
            }
            if let Some(env) = &server.env {
                server_obj.insert(
                    "environment".to_string(),
                    serde_json::Value::Object(env.clone().into_iter().collect()),
                );
            }
            set_or_remove_string(&mut server_obj, "cwd", server.cwd.as_deref());
            set_or_remove_string(&mut server_obj, "url", server.url.as_deref());
            existing_mcp.insert(name.clone(), serde_json::Value::Object(server_obj));
        }
        obj.insert("mcp".to_string(), serde_json::Value::Object(existing_mcp));
    }

    Ok(existing)
}

fn set_or_remove_string(
    obj: &mut serde_json::Map<String, serde_json::Value>,
    key: &str,
    value: Option<&str>,
) {
    if let Some(value) = value.filter(|v| !v.trim().is_empty()) {
        obj.insert(
            key.to_string(),
            serde_json::Value::String(value.to_string()),
        );
    } else {
        obj.remove(key);
    }
}

fn load_opencode_config() -> Result<crate::config::ClaudeConfig, Box<dyn std::error::Error>> {
    let value = read_opencode_config_value()?;
    opencode_value_to_shared_config(&value).map_err(|e| e.into())
}

fn save_opencode_config(
    config: &crate::config::ClaudeConfig,
) -> Result<(), Box<dyn std::error::Error>> {
    let path = opencode_config_path()?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    backup_opencode_config()?;
    let existing = read_opencode_config_value()?;
    let merged = merge_opencode_config(existing, config).map_err(|e| e.to_string())?;
    crate::util::atomic_write(&path, serde_json::to_string_pretty(&merged)?.as_bytes())?;
    Ok(())
}

/// 原始层删除 MCP 条目（v0.9.0 需求1）：opencode 的 merge 语义只增不删，
/// 经 adapter save 无法回收条目——直接在原始 config（jsonc 容忍）上删
/// `mcp.<name>`。返回是否实际删除（false = 不存在/形态不符由调用方判断）。
pub(crate) fn remove_mcp_entry_raw(name: &str) -> Result<bool, String> {
    let path = opencode_config_path().map_err(|e| e.to_string())?;
    if !path.exists() {
        return Ok(false);
    }
    let mut value = read_opencode_config_value().map_err(|e| e.to_string())?;
    let Some(mcp) = value
        .get_mut("mcp")
        .and_then(serde_json::Value::as_object_mut)
    else {
        return Ok(false);
    };
    if mcp.remove(name).is_none() {
        return Ok(false);
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let content = serde_json::to_string_pretty(&value).map_err(|e| e.to_string())?;
    crate::util::atomic_write(&path, content.as_bytes()).map_err(|e| e.to_string())?;
    Ok(true)
}

fn backup_opencode_config() -> Result<Option<PathBuf>, Box<dyn std::error::Error>> {
    let src = opencode_config_path()?;
    if !src.exists() {
        return Ok(None);
    }
    let backup_dir = opencode_backup_dir()?;
    let timestamp = chrono::Local::now().format("%Y%m%d_%H%M%S");
    let ext = src
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("json");
    let dst = backup_dir.join(format!("opencode_{}.{}", timestamp, ext));
    std::fs::copy(src, &dst)?;
    Ok(Some(dst))
}

fn list_opencode_backups() -> Result<Vec<crate::config::BackupEntry>, Box<dyn std::error::Error>> {
    let backup_dir = opencode_backup_dir()?;
    let mut backups = Vec::new();
    for entry in std::fs::read_dir(backup_dir)?.flatten() {
        let path = entry.path();
        let name = path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .to_string();
        if !(name.ends_with(".json") || name.ends_with(".jsonc")) {
            continue;
        }
        let timestamp = path
            .file_stem()
            .unwrap_or_default()
            .to_string_lossy()
            .strip_prefix("opencode_")
            .and_then(|s| {
                chrono::NaiveDateTime::parse_from_str(s, "%Y%m%d_%H%M%S")
                    .ok()
                    .map(|dt| dt.format("%Y-%m-%d %H:%M:%S").to_string())
            });
        backups.push(crate::config::BackupEntry {
            name,
            path: path.to_string_lossy().to_string(),
            timestamp,
        });
    }
    backups.sort_by(|a, b| b.name.cmp(&a.name));
    Ok(backups)
}

fn restore_opencode_backup(path: &str) -> Result<(), Box<dyn std::error::Error>> {
    let content = std::fs::read_to_string(path)?;
    let _: serde_json::Value = parse_json_or_jsonc(&content)?;
    let dst = opencode_config_path()?;
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(dst, content)?;
    Ok(())
}

fn export_opencode_config(path: &str) -> Result<(), Box<dyn std::error::Error>> {
    let src = opencode_config_path()?;
    let content = if src.exists() {
        std::fs::read_to_string(src)?
    } else {
        serde_json::to_string_pretty(&serde_json::json!({
            "$schema": "https://opencode.ai/config.json"
        }))?
    };
    std::fs::write(path, content)?;
    Ok(())
}

fn import_opencode_config(
    path: &str,
) -> Result<crate::config::ClaudeConfig, Box<dyn std::error::Error>> {
    let content = std::fs::read_to_string(path)?;
    let value = parse_json_or_jsonc(&content)?;
    let config = opencode_value_to_shared_config(&value).map_err(|e| e.to_string())?;
    backup_opencode_config()?;
    let dst = opencode_config_path()?;
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(dst, serde_json::to_string_pretty(&value)?)?;
    Ok(config)
}

use crate::agent::traits::{
    AgentManifest, ConfigAdapter, EventNormalizer, ProjectAdapter, SessionAdapter, TerminalAdapter,
    TransportAdapter,
};
impl AgentManifest for OpencodeAdapter {
    fn config_dir(&self) -> Option<std::path::PathBuf> {
        opencode_config_dir().ok()
    }

    fn info(&self) -> AgentInfo {
        AgentInfo {
            id: "opencode".to_string(),
            display_name: "Open Code".to_string(),
            version: "1.0".to_string(),
            icon: "code".to_string(),
            logo_path: Some("opencode.svg".to_string()),
            enabled: true,
        }
    }

    fn capabilities(&self) -> AgentCapabilities {
        use AgentCapabilities as C;
        C::RESUME_BY_ID
            // SESSION_FORK / SESSION_EXPORT / SESSION_IMPORT 先前已声明但从未
            // 实现（opencode 会话存于其 SQLite 存储，无分支/导出接口）；在
            // adapter 真正实现前移除声明——不能假装支持。
            | C::SESSION_LIST
            | C::IMAGE_INPUT
            | C::FILE_INPUT
            | C::STREAM_TEXT_DELTA
            | C::STREAM_THINKING
            | C::ABORT
            | C::CONFIG_GLOBAL
            | C::SUBAGENT_DISPATCH
            | C::SUBAGENT_RECEIVE
            | C::RPC_BIDIRECTIONAL
    }

    fn install_hint(&self) -> Option<String> {
        Some("npm install -g opencode".to_string())
    }

    fn native_install_command(&self) -> Option<String> {
        Some("choco install opencode".to_string())
    }

    fn install_package_manager(&self) -> Option<String> {
        Some("choco".to_string())
    }

    fn probe_sync(&self) -> AgentHealth {
        let candidates = Self::default_candidates();
        let cands: Vec<&str> = candidates.iter().map(|s| s.as_str()).collect();
        match super::super::discovery::probe_binary_sync("opencode", &cands) {
            Some(path) => {
                let version = super::super::discovery::version_of_sync(&path);
                AgentHealth {
                    installed: true,
                    version,
                    error: None,
                    binary_path: Some(path.to_string_lossy().to_string()),
                    last_checked_at: now_ms(),
                }
            }
            None => AgentHealth {
                installed: false,
                version: None,
                error: Some("opencode not found in PATH".to_string()),
                binary_path: None,
                last_checked_at: now_ms(),
            },
        }
    }
}

impl TransportAdapter for OpencodeAdapter {
    fn transport_surface(&self) -> crate::agent::TransportSurface {
        crate::agent::TransportSurface::AcpPreferred
    }

    fn build_chat_command(&self, req: ChatRequest) -> tokio::process::Command {
        let args = build_run_args(&req);

        #[cfg(target_os = "windows")]
        {
            let mut cmd = tokio::process::Command::new("opencode");
            cmd.args(&args).current_dir(&req.project_path);
            crate::process_command::tokio_no_window(&mut cmd);
            cmd
        }

        #[cfg(not(target_os = "windows"))]
        {
            let mut cmd = tokio::process::Command::new("opencode");
            cmd.args(&args).current_dir(&req.project_path);
            cmd
        }
    }

    fn build_acp_command(
        &self,
        _req: &crate::agent::ChatRequest,
    ) -> Result<crate::agent::AcpCommandSpec, String> {
        Ok(crate::agent::AcpCommandSpec {
            program: "opencode".to_string(),
            args: vec!["acp".to_string()],
            envs: Vec::new(),
        })
    }

    fn pipe_chat_stdin(&self) -> bool {
        false
    }

    fn abort_chat_sequence(&self) -> Option<&'static [u8]> {
        None
    }

    fn stderr_relay_as_events(&self) -> bool {
        true
    }

    fn treat_eof_as_complete_after_output(&self) -> bool {
        true
    }
}

impl ConfigAdapter for OpencodeAdapter {
    fn config_surface(&self) -> crate::agent::ConfigSurface {
        crate::agent::ConfigSurface::Structured {
            schema_id: "opencode-config".to_string(),
            supports_model_picker: true,
            supports_small_model: true,
            supports_large_model: false,
            supports_api_provider: false,
            supports_proxy_setup: false,
            supports_config_test: false,
            model_catalog: Some("opencode".to_string()),
            supports_custom_providers: true,
            supports_model_providers: false,
            supports_thinking_budget: false,
            supports_reasoning_effort: false,
        }
    }

    fn load_config(&self) -> Result<serde_json::Value, String> {
        let config = load_opencode_config().map_err(|e| e.to_string())?;
        serde_json::to_value(config).map_err(|e| e.to_string())
    }

    fn save_config(&self, config: &serde_json::Value) -> Result<(), String> {
        let typed: crate::config::ClaudeConfig =
            serde_json::from_value(config.clone()).map_err(|e| format!("Invalid config: {}", e))?;
        save_opencode_config(&typed).map_err(|e| e.to_string())
    }

    fn config_templates(&self) -> Vec<crate::hub::ConfigTemplate> {
        // v0.7.5 需求6：按服务商路线重建模版（模型 + 渠道 + 主/小模型，
        // 全部 requires_fill 补填密钥）。opencode 真实可配字段仅
        // model/small_model/provider/mcp（permissions/env 形态不同不映射，
        // 不写死字段——R15 教训）；provider 经共享配置 customProviders
        // 通道写入，应用时前端与现有渠道合并（保存侧整段替换语义由前端
        // 全量组装保证不删用户渠道）。智谱/MiniMax 为 opencode 内置 coding
        // plan provider（仅需 apiKey）；自定义渠道 npm 值与前端
        // OPENCODE_DEFAULT_PROVIDER_NPM 常量保持同步。
        vec![
            crate::hub::ConfigTemplate {
                requires_fill: true,
                model_store_patch: None,
                id: "opencode-zhipu-coding-plan".to_string(),
                name: "智谱 Coding Plan（GLM）".to_string(),
                description: "智谱编码套餐内置通道：主/小模型设为 GLM-5.3，应用时填入\
                              智谱 API 密钥即用。适合日常开发与迭代，无需自建端点。"
                    .to_string(),
                config: serde_json::json!({
                    "model": "zhipuai-coding-plan/GLM-5.3",
                    "smallModel": "zhipuai-coding-plan/GLM-5.3",
                    "customProviders": {
                        "zhipuai-coding-plan": {
                            "models": { "GLM-5.3": { "name": "GLM-5.3" } },
                            "options": { "apiKey": "" }
                        }
                    }
                }),
            },
            crate::hub::ConfigTemplate {
                requires_fill: true,
                model_store_patch: None,
                id: "opencode-minimax-coding-plan".to_string(),
                name: "MiniMax Coding Plan（M3）".to_string(),
                description: "MiniMax 编码套餐内置通道：主/小模型设为 MiniMax-M3\
                              （百万上下文），应用时填入 MiniMax API 密钥即用。\
                              适合超长上下文与大批量文件的任务。"
                    .to_string(),
                config: serde_json::json!({
                    "model": "minimax-cn-coding-plan/MiniMax-M3",
                    "smallModel": "minimax-cn-coding-plan/MiniMax-M3",
                    "customProviders": {
                        "minimax-cn-coding-plan": {
                            "models": {
                                "MiniMax-M3": {
                                    "name": "MiniMax-M3",
                                    "attachment": true,
                                    "limit": { "context": 1000000, "output": 65536 },
                                    "temperature": true,
                                    "tool_call": true
                                }
                            },
                            "options": { "apiKey": "" }
                        }
                    }
                }),
            },
            crate::hub::ConfigTemplate {
                requires_fill: true,
                model_store_patch: None,
                id: "opencode-custom-openai".to_string(),
                name: "自定义渠道（OpenAI 兼容）".to_string(),
                description: "任意 OpenAI 兼容服务商（DeepSeek/Kimi/官方 OpenAI 等）：\
                              应用时填入渠道地址与密钥，并至少添加一个模型 ID。\
                              已有渠道不受影响。"
                    .to_string(),
                config: serde_json::json!({
                    "customProviders": {
                        "custom": {
                            "name": "自定义渠道",
                            "npm": "@ai-sdk/openai-compatible",
                            "options": { "baseURL": "", "apiKey": "" },
                            "models": {}
                        }
                    }
                }),
            },
        ]
    }

    fn as_raw_config(&self) -> Option<&dyn crate::agent::config_roles::RawConfigStore> {
        Some(self)
    }

    fn as_backup_store(&self) -> Option<&dyn crate::agent::config_roles::ConfigBackupStore> {
        Some(self)
    }
}

impl crate::agent::config_roles::RawConfigStore for OpencodeAdapter {
    fn config_format(&self) -> Option<String> {
        Some("json".to_string())
    }

    fn load_raw_config(&self) -> Result<String, String> {
        let path = opencode_config_path().map_err(|e| e.to_string())?;
        if !path.exists() {
            return Ok(String::new());
        }
        std::fs::read_to_string(&path).map_err(|e| e.to_string())
    }

    fn save_raw_config(&self, content: &str) -> Result<(), String> {
        let cleaned = strip_json_comments(content);
        let _: serde_json::Value =
            serde_json::from_str(&cleaned).map_err(|e| format!("Invalid JSON: {}", e))?;
        backup_opencode_config().map_err(|e| e.to_string())?;
        let path = opencode_config_path().map_err(|e| e.to_string())?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        crate::util::atomic_write(&path, content.as_bytes()).map_err(|e| e.to_string())
    }
}

impl crate::agent::config_roles::ConfigBackupStore for OpencodeAdapter {
    fn list_backups(&self) -> Result<Vec<crate::config::BackupEntry>, String> {
        list_opencode_backups().map_err(|e| e.to_string())
    }

    fn restore_backup(&self, path: &str) -> Result<(), String> {
        restore_opencode_backup(path).map_err(|e| e.to_string())
    }

    fn export_config(&self, path: &str) -> Result<(), String> {
        export_opencode_config(path).map_err(|e| e.to_string())
    }

    fn import_config(&self, path: &str) -> Result<serde_json::Value, String> {
        let config = import_opencode_config(path).map_err(|e| e.to_string())?;
        serde_json::to_value(config).map_err(|e| e.to_string())
    }
}

impl SessionAdapter for OpencodeAdapter {
    fn list_sessions(&self, encoded_name: &str) -> Result<Vec<crate::session::Session>, String> {
        let project_path = crate::project::decode_project_path(encoded_name);

        // Fast path: read sessions and their messages directly from the local
        // SQLite store. This avoids spawning one `opencode export` subprocess
        // per session, which made opening a project's session list very slow.
        if let Ok(db_path) = opencode_db_path() {
            if db_path.is_file() {
                if let Ok(sessions) = list_sessions_from_db(&db_path, &project_path) {
                    return Ok(sessions);
                }
            }
        }

        // Fallback for older installs without the SQLite store.
        let mut command = std::process::Command::new("opencode");
        command
            .args(["session", "list", "--format", "json", "--max-count", "500"])
            .current_dir(&project_path);
        let output = run_bounded(
            command,
            "读取 opencode 的会话清单（opencode session list）",
            SESSION_LIST_TIMEOUT,
            &self.info().display_name,
        )?;

        if !output.status.success() {
            return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
        }

        parse_session_list(&String::from_utf8_lossy(&output.stdout), &project_path)
    }

    /// 这个会话自己的记录在哪（v0.10.1 需求6，D16 乙）：Open Code 把所有会话放在它的一个 SQLite 库里，
    /// 没有「一个会话一个文件」——给库的路径和这条会话的读法。库不在 → None（老版本走命令行导出，没有可指的文件）。
    fn session_record_location(
        &self,
        _session_id: &str,
        _encoded_name: &str,
    ) -> Option<crate::agent::SessionRecordLocation> {
        let path = opencode_db_path().ok()?;
        path.is_file().then(|| crate::agent::SessionRecordLocation::Database {
            path,
            how_to_read: "message 表按 session_id 取出这条会话的消息，part 表按 message_id 取出各段；data 一列是 JSON".to_string(),
        })
    }

    fn get_session_messages(
        &self,
        session_id: &str,
        encoded_name: &str,
    ) -> Result<Vec<crate::session::Message>, String> {
        // Fast path: read directly from the local SQLite store.
        if let Ok(db_path) = opencode_db_path() {
            if db_path.is_file() {
                if let Ok(conn) = Connection::open_with_flags(
                    &db_path,
                    OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
                ) {
                    if let Ok(messages) = read_session_messages_from_db(&conn, session_id) {
                        return Ok(messages);
                    }
                }
            }
        }

        // Fallback: opencode CLI export.
        let project_path = crate::project::decode_project_path(encoded_name);
        let mut command = std::process::Command::new("opencode");
        command
            .args(["export", session_id])
            .current_dir(&project_path);
        let output = run_bounded(
            command,
            "导出 opencode 会话（opencode export）",
            EXPORT_TIMEOUT,
            &self.info().display_name,
        )?;

        if !output.status.success() {
            return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
        }

        parse_export_messages(&String::from_utf8_lossy(&output.stdout))
    }

    fn load_history(&self) -> Vec<crate::history::HistoryEntry> {
        vec![]
    }
}

impl TerminalAdapter for OpencodeAdapter {
    fn open_in_terminal(
        &self,
        project_path: &str,
        resume_session_id: Option<&str>,
    ) -> Result<u32, Box<dyn std::error::Error>> {
        let command = resume_session_id
            .map(|sid| self.build_resume_command(sid))
            .unwrap_or_else(|| self.build_launch_command());
        let window_id = resume_session_id
            .map(|sid| crate::agent::command_config::terminal_window_id("opencode", sid));
        crate::command::open_agent_terminal(project_path, &command, window_id.as_deref())
    }

    fn open_in_terminal_with_command(
        &self,
        project_path: &str,
        command: &str,
    ) -> Result<u32, Box<dyn std::error::Error>> {
        crate::command::open_in_terminal_with_command(project_path, command)
    }

    fn build_resume_command(&self, session_id: &str) -> String {
        format!("opencode --session {session_id}")
    }

    fn build_launch_command(&self) -> String {
        "opencode".to_string()
    }

    fn built_in_commands(&self) -> Vec<crate::agent::command_config::AgentCommandPreset> {
        use crate::agent::command_config::AgentCommandPreset;
        vec![
            AgentCommandPreset {
                name: "opencode --version".into(),
                command: "opencode --version".into(),
            },
            AgentCommandPreset {
                name: "opencode session list".into(),
                command: "opencode session list".into(),
            },
            AgentCommandPreset {
                name: "opencode models".into(),
                command: "opencode models".into(),
            },
            AgentCommandPreset {
                name: "opencode mcp list".into(),
                command: "opencode mcp list".into(),
            },
            AgentCommandPreset {
                name: "opencode agent list".into(),
                command: "opencode agent list".into(),
            },
            AgentCommandPreset {
                name: "opencode debug config".into(),
                command: "opencode debug config".into(),
            },
            AgentCommandPreset {
                name: "opencode run".into(),
                command: "opencode run \"Say hello\"".into(),
            },
        ]
    }
}

impl ProjectAdapter for OpencodeAdapter {
    fn scan_projects(&self) -> Vec<crate::project::Project> {
        match scan_projects_from_db() {
            Ok(projects) if !projects.is_empty() => return projects,
            _ => {}
        }

        let output_result = {
            let mut command = std::process::Command::new("opencode");
            crate::process_command::std_no_window(command.args([
                "session",
                "list",
                "--format",
                "json",
                "--max-count",
                "500",
            ]))
            .output()
        };
        let output = match output_result {
            Ok(output) => output,
            Err(_) => return Vec::new(),
        };

        if !output.status.success() {
            return Vec::new();
        }

        parse_project_list(&String::from_utf8_lossy(&output.stdout)).unwrap_or_default()
    }

    fn add_project(&self, path: &str) -> Option<crate::project::Project> {
        crate::project::add_project(path)
    }

    fn decode_project_path(&self, encoded: &str) -> String {
        crate::project::decode_project_path(encoded)
    }

    fn encode_project_path(&self, path: &str) -> String {
        crate::project::encode_project_path(path)
    }

    fn get_level1_dir(&self, path: &str) -> Option<String> {
        crate::project::get_level1_dir(path)
    }

    fn init_project(&self, project_path: &str) -> Result<bool, String> {
        let command = self.build_init_command();
        crate::command::open_in_terminal_with_command(project_path, &command)
            .map(|_| true)
            .map_err(|e| e.to_string())
    }

    fn project_settings_surface(&self) -> crate::agent::ProjectSettingsSurface {
        // v0.7.4 项目配置适配：opencode 原生项目配置 <project>/opencode.json
        //（与全局同 schema）。共享字段映射 model（"provider/model"）；
        // permissions/env/hooks 形态不同不映射（可经 raw/文档编辑）。
        crate::agent::ProjectSettingsSurface::Supported {
            scopes: vec![crate::agent::ProjectSettingsScope::Shared],
            access_modes: Vec::new(),
            fields: vec!["model".to_string()],
        }
    }

    fn load_project_settings(
        &self,
        path: &str,
    ) -> Result<crate::project_config::ProjectSettings, String> {
        let raw = load_project_opencode_json(path).map_err(|e| e.to_string())?;
        Ok(crate::project_config::ProjectSettings {
            model: raw
                .get("model")
                .and_then(|v| v.as_str())
                .map(str::to_string),
            ..Default::default()
        })
    }

    fn load_project_settings_local(
        &self,
        _path: &str,
    ) -> Result<crate::project_config::ProjectSettings, String> {
        Err(
            "opencode project settings support only the project-root opencode.json (single scope)"
                .to_string(),
        )
    }

    fn save_project_settings(
        &self,
        path: &str,
        settings: &crate::project_config::ProjectSettings,
    ) -> Result<(), String> {
        save_project_opencode_model(path, settings.model.as_deref()).map_err(|e| e.to_string())
    }

    fn save_project_settings_local(
        &self,
        _path: &str,
        _settings: &crate::project_config::ProjectSettings,
    ) -> Result<(), String> {
        Err("Not supported".to_string())
    }

    fn load_claude_md(&self, _path: &str) -> Result<Option<String>, String> {
        Ok(None)
    }

    // v0.10.0 需求1（实施细化 M-r）：项目指令文件路径表——OpenCode 读项目根的
    // AGENTS.md 与 CLAUDE.md。
    fn instruction_files(
        &self,
        project_path: &str,
    ) -> Result<Vec<crate::agent::InstructionFile>, String> {
        Ok(crate::agent::instruction_files_in(
            project_path,
            &["AGENTS.md", "CLAUDE.md"],
        ))
    }
}

impl EventNormalizer for OpencodeAdapter {
    fn parse_stream_event(&self, event: &serde_json::Value) -> String {
        match event_type(event) {
            Some("step_start") | Some("step-start") => "session",
            Some("text") => "delta",
            Some("reasoning") => "thinking",
            Some("tool_use") => "tool",
            Some("step_finish") | Some("step-finish") => "result",
            Some("error") => "error",
            Some("text_delta") => "delta",
            Some("message") => "message",
            Some("result") => "result",
            Some(t) => t,
            None => "unknown",
        }
        .to_string()
    }
}

fn build_run_args(req: &ChatRequest) -> Vec<String> {
    let mut args = vec![
        "run".to_string(),
        "--format".to_string(),
        "json".to_string(),
    ];
    if let Some(ref sid) = req.session_id {
        args.push("--session".to_string());
        args.push(sid.clone());
    }
    args.push(req.message.clone());
    args
}

fn now_ms() -> i64 {
    crate::util::now_ms()
}

#[cfg(test)]
mod tests {

    #[test]
    fn project_opencode_model_round_trip_preserves_unknown_keys() {
        let dir = std::env::temp_dir().join(format!("oc-proj-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let proj = dir.to_string_lossy().to_string();

        // 预置含其他字段的项目 opencode.json
        std::fs::write(
            dir.join("opencode.json"),
            r#"{ "small_model": "anthropic/claude-haiku-4-5", "plugin": ["x"] }"#,
        )
        .unwrap();

        super::save_project_opencode_model(&proj, Some("zhipu/glm-5.3")).unwrap();
        let raw = super::load_project_opencode_json(&proj).unwrap();
        assert_eq!(raw["model"], serde_json::json!("zhipu/glm-5.3"));
        assert_eq!(
            raw["small_model"],
            serde_json::json!("anthropic/claude-haiku-4-5"),
            "unknown keys preserved"
        );
        assert_eq!(raw["plugin"], serde_json::json!(["x"]));

        super::save_project_opencode_model(&proj, None).unwrap();
        let raw = super::load_project_opencode_json(&proj).unwrap();
        assert!(raw.get("model").is_none(), "None removes the key");
        assert_eq!(
            raw["small_model"],
            serde_json::json!("anthropic/claude-haiku-4-5")
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    use super::*;

    #[test]
    fn uses_open_code_display_name() {
        assert_eq!(OpencodeAdapter::new().info().display_name, "Open Code");
    }

    #[test]
    fn parses_opencode_session_list_for_project() {
        let raw = r#"[
            {
                "id": "ses_1",
                "title": "打招呼与确认回复请求",
                "updated": 1779924225844,
                "created": 1779924224291,
                "directory": "D:\\MyCodes\\jishu-hub"
            },
            {
                "id": "ses_other",
                "title": "Other",
                "updated": 1779924000000,
                "created": 1779923000000,
                "directory": "E:\\Other"
            }
        ]"#;

        let sessions = parse_session_list(raw, "D:\\MyCodes\\jishu-hub").unwrap();

        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].id, "ses_1");
        assert_eq!(
            sessions[0].display_name.as_deref(),
            Some("打招呼与确认回复请求")
        );
        assert_eq!(
            sessions[0].project_path.as_deref(),
            Some("D:\\MyCodes\\jishu-hub")
        );
        assert_eq!(
            sessions[0].last_active.unwrap().timestamp_millis(),
            1779924225844
        );
    }

    #[test]
    fn parses_opencode_project_list_from_session_directories() {
        let root = std::env::temp_dir().join("jishu_opencode_project_list");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let path = root.to_string_lossy().replace('\\', "\\\\");
        let raw = format!(
            r#"[{{
                "id": "ses_1",
                "title": "One",
                "updated": 1779924225844,
                "created": 1779924224291,
                "directory": "{path}"
            }}, {{
                "id": "ses_2",
                "title": "Two",
                "updated": 1779924226000,
                "created": 1779924225000,
                "directory": "{path}"
            }}]"#
        );

        let projects = parse_project_list(&raw).unwrap();

        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0].session_count, 2);
        assert_eq!(projects[0].agent_ids, vec!["opencode".to_string()]);
        assert_eq!(projects[0].path, root);
        assert!(projects[0].last_active.is_some());

        let _ = std::fs::remove_dir_all(&projects[0].path);
    }

    #[test]
    fn scans_opencode_projects_from_sqlite_session_table() {
        let root = std::env::temp_dir().join("jishu_opencode_db_project");
        let db_dir = std::env::temp_dir().join("jishu_opencode_db_scan");
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&db_dir);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&db_dir).unwrap();
        let db_path = db_dir.join("opencode.db");

        let conn = Connection::open(&db_path).unwrap();
        conn.execute(
            "CREATE TABLE session (
                id TEXT PRIMARY KEY,
                directory TEXT NOT NULL,
                time_created INTEGER NOT NULL,
                time_updated INTEGER NOT NULL
            )",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO session (id, directory, time_created, time_updated) VALUES (?1, ?2, ?3, ?4)",
            (&"ses_1", &root.to_string_lossy(), &1779924224000_i64, &1779924225000_i64),
        )
        .unwrap();
        conn.execute(
            "INSERT INTO session (id, directory, time_created, time_updated) VALUES (?1, ?2, ?3, ?4)",
            (&"ses_2", &root.to_string_lossy(), &1779924225000_i64, &1779927825000_i64),
        )
        .unwrap();
        // v0.10.0 需求2 装包后反馈：另一个目录里只有一条打了标的主智能体会话
        let lead_root = db_dir.join("opencode-lead-root");
        std::fs::create_dir_all(&lead_root).unwrap();
        conn.execute(
            "INSERT INTO session (id, directory, time_created, time_updated) VALUES (?1, ?2, ?3, ?4)",
            (&"ses_lead", &lead_root.to_string_lossy(), &1779924227000_i64, &1779924228000_i64),
        )
        .unwrap();
        drop(conn);

        let projects =
            scan_projects_from_db_path(&db_path, &std::collections::HashSet::new()).unwrap();

        assert_eq!(projects.len(), 2);
        let by_path = |path: &Path| projects.iter().find(|p| p.path == path).cloned().unwrap();
        let root_project = by_path(&root);
        assert_eq!(root_project.session_count, 2);
        assert_eq!(root_project.agent_ids, vec!["opencode".to_string()]);
        assert!(root_project.last_active.is_some());

        // 打了标的主智能体会话不算：全是它的目录不进项目清单；混着的目录只数没打标的，最后活跃时间也只看它们
        let lead_only = scan_projects_from_db_path(
            &db_path,
            &std::collections::HashSet::from(["ses_lead".to_string()]),
        )
        .unwrap();
        assert_eq!(lead_only.len(), 1, "只有主智能体会话的目录不算项目");
        assert_eq!(lead_only[0].path, root);
        let mixed = scan_projects_from_db_path(
            &db_path,
            &std::collections::HashSet::from(["ses_lead".to_string(), "ses_2".to_string()]),
        )
        .unwrap();
        assert_eq!(mixed.len(), 1);
        assert_eq!(mixed[0].session_count, 1, "会话数只算没打标的");
        assert_eq!(
            mixed[0].last_active,
            format_millis_local(1779924225000),
            "最后活跃时间取没打标的那条的"
        );
        assert_ne!(
            mixed[0].last_active,
            format_millis_local(1779927825000),
            "没跟着被打标的那条走"
        );

        for project in [root_project, by_path(&lead_root)] {
            let _ = std::fs::remove_dir_all(&project.path);
        }
        let _ = std::fs::remove_dir_all(db_dir);
    }

    fn create_message_db(db_path: &Path, directory: &str) {
        let conn = Connection::open(db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT NOT NULL, directory TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
             CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
             CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);",
        ).unwrap();
        conn.execute(
            "INSERT INTO session (id, title, directory, time_created, time_updated) VALUES (?1,?2,?3,?4,?5)",
            ("ses_1", "Target", directory, 100_i64, 300_i64),
        ).unwrap();
        conn.execute(
            "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?1,?2,?3,?4,?5)",
            ("msg_1", "ses_1", 100_i64, 100_i64, r#"{"role":"user","time":{"created":100}}"#),
        ).unwrap();
        conn.execute(
            "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?1,?2,?3,?4,?5)",
            ("msg_2", "ses_1", 200_i64, 200_i64, r#"{"role":"assistant","time":{"created":200}}"#),
        ).unwrap();
        conn.execute(
            "INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?1,?2,?3,?4,?5,?6)",
            ("prt_1", "msg_1", "ses_1", 100_i64, 100_i64, r#"{"type":"text","text":"hello world"}"#),
        ).unwrap();
        conn.execute(
            "INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?1,?2,?3,?4,?5,?6)",
            ("prt_2", "msg_2", "ses_1", 201_i64, 201_i64, r#"{"type":"reasoning","text":"thinking deeply"}"#),
        ).unwrap();
        conn.execute(
            "INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?1,?2,?3,?4,?5,?6)",
            ("prt_3", "msg_2", "ses_1", 202_i64, 202_i64, r#"{"type":"tool","tool":"read","callID":"call_1","state":{"input":{"filePath":"a.txt"},"output":"file body"}}"#),
        ).unwrap();
    }

    #[test]
    fn reads_session_messages_from_sqlite_store() {
        let dir = std::env::temp_dir().join("jishu_opencode_msg_db");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("opencode.db");
        create_message_db(&db_path, "D:\\proj");

        let conn = Connection::open_with_flags(
            &db_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .unwrap();
        let messages = read_session_messages_from_db(&conn, "ses_1").unwrap();
        drop(conn);

        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0].role, "user");
        assert_eq!(messages[0].timestamp, Some(100));
        assert!(
            matches!(&messages[0].content[0], crate::session::ContentBlock::Text { text, .. } if text == "hello world")
        );

        // reasoning -> thinking, tool -> tool_use + tool_result
        assert_eq!(messages[1].content.len(), 3);
        assert!(
            matches!(&messages[1].content[0], crate::session::ContentBlock::Thinking { thinking } if thinking == "thinking deeply")
        );
        assert!(
            matches!(&messages[1].content[1], crate::session::ContentBlock::ToolUse { name, id, .. } if name == "read" && id == "call_1")
        );
        assert!(
            matches!(&messages[1].content[2], crate::session::ContentBlock::ToolResult { tool_use_id, .. } if tool_use_id == "call_1")
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn lists_sessions_from_sqlite_with_directory_filter_and_messages() {
        let dir = std::env::temp_dir().join("jishu_opencode_list_db");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("opencode.db");
        create_message_db(&db_path, "D:\\proj");

        // Matching directory (case/slash-insensitive) hydrates messages.
        let sessions = list_sessions_from_db(&db_path, "d:/proj").unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].id, "ses_1");
        assert_eq!(sessions[0].display_name.as_deref(), Some("Target"));
        assert_eq!(sessions[0].messages.len(), 2);

        // Non-matching directory yields nothing.
        let none = list_sessions_from_db(&db_path, "D:\\other").unwrap();
        assert!(none.is_empty());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn hydrates_list_sessions_with_exported_messages_for_search() {
        let mut sessions = parse_session_list(
            r#"[{
                "id": "ses_search",
                "title": "Search target",
                "updated": 1779924225844,
                "created": 1779924224291,
                "directory": "D:\\MyCodes\\jishu-hub"
            }]"#,
            r"D:\MyCodes\jishu-hub",
        )
        .unwrap();

        hydrate_session_messages(&mut sessions, |session_id| {
            assert_eq!(session_id, "ses_search");
            Ok(r#"{
                "messages": [{
                    "info": { "role": "assistant", "time": { "created": 1779924225844 } },
                    "parts": [{ "type": "text", "text": "Open Code searchable history" }]
                }]
            }"#
            .to_string())
        });

        assert_eq!(sessions[0].messages.len(), 1);
        match &sessions[0].messages[0].content[0] {
            crate::session::ContentBlock::Text { text, .. } => {
                assert_eq!(text, "Open Code searchable history");
            }
            _ => panic!("expected hydrated text block"),
        }
    }

    #[test]
    fn parses_opencode_export_messages() {
        let raw = r#"{
            "info": {
                "id": "ses_1",
                "title": "打招呼",
                "directory": "D:\\MyCodes\\jishu-hub",
                "time": { "created": 1779924224291, "updated": 1779924225844 }
            },
            "messages": [
                {
                    "info": { "role": "user", "time": { "created": 1779924224348 } },
                    "parts": [{ "type": "text", "text": "你好" }]
                },
                {
                    "info": { "role": "assistant", "time": { "created": 1779924224453 } },
                    "parts": [
                        { "type": "step-start" },
                        { "type": "text", "text": "你好！有什么可以帮你的？" },
                        { "type": "step-finish", "reason": "stop" }
                    ]
                }
            ]
        }"#;

        let messages = parse_export_messages(raw).unwrap();

        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0].role, "user");
        assert_eq!(messages[1].role, "assistant");
        match &messages[1].content[0] {
            crate::session::ContentBlock::Text { text, .. } => {
                assert_eq!(text, "你好！有什么可以帮你的？");
            }
            other => panic!("Expected text block, got {:?}", other),
        }
    }

    #[test]
    fn parses_opencode_export_with_trailing_status_text() {
        let raw = r#"{
            "messages": [
                {
                    "info": { "role": "assistant", "time": { "created": 1779924224453 } },
                    "parts": [{ "type": "text", "text": "ok" }]
                }
            ]
        }
        Exporting session: ses_1"#;

        let messages = parse_export_messages(raw).unwrap();

        assert_eq!(messages.len(), 1);
    }

    #[test]
    fn parses_opencode_config_into_shared_config_shape() {
        let raw = r#"{
            "model": "zhipuai-coding-plan/glm-5.1",
            "small_model": "zhipuai-coding-plan/glm-5.1",
            "mcp": {
                "local": {
                    "type": "local",
                    "command": ["npx", "-y", "@example/mcp"],
                    "environment": { "TOKEN": "abc" }
                },
                "remote": {
                    "type": "remote",
                    "url": "https://example.com/mcp"
                }
            },
            "plugin": ["@example/plugin"]
        }"#;

        let config = parse_opencode_config(raw).unwrap();

        assert_eq!(config.model.as_deref(), Some("zhipuai-coding-plan/glm-5.1"));
        assert_eq!(
            config.small_model.as_deref(),
            Some("zhipuai-coding-plan/glm-5.1")
        );
        let mcp = config.mcp_servers.unwrap();
        assert_eq!(mcp["local"].command.as_deref(), Some("npx"));
        assert_eq!(
            mcp["local"].args.as_ref().unwrap(),
            &vec!["-y".to_string(), "@example/mcp".to_string()]
        );
        assert_eq!(
            mcp["local"].env.as_ref().unwrap()["TOKEN"],
            serde_json::json!("abc")
        );
        assert_eq!(
            mcp["remote"].url.as_deref(),
            Some("https://example.com/mcp")
        );
        assert_eq!(
            config.enabled_plugins.unwrap().get("@example/plugin"),
            Some(&true)
        );
    }

    #[test]
    fn merges_shared_config_back_to_opencode_json() {
        let existing = serde_json::json!({
            "$schema": "https://opencode.ai/config.json",
            "provider": { "demo": { "options": { "apiKey": "keep" } } },
            "model": "old",
            "small_model": "old-small",
            "mcp": {}
        });
        let config = crate::config::ClaudeConfig {
            model: Some("new/model".to_string()),
            small_model: Some("new/small".to_string()),
            enabled_plugins: Some(std::collections::HashMap::from([(
                "@example/plugin".to_string(),
                true,
            )])),
            ..Default::default()
        };

        let merged = merge_opencode_config(existing, &config).unwrap();

        assert_eq!(merged["provider"]["demo"]["options"]["apiKey"], "keep");
        assert_eq!(merged["model"], "new/model");
        assert_eq!(merged["small_model"], "new/small");
        assert_eq!(merged["plugin"][0], "@example/plugin");
    }

    #[test]
    fn custom_providers_round_trip_preserves_unknown_keys() {
        let value = serde_json::json!({
            "provider": {
                "zhipu": {
                    "npm": "@ai-sdk/openai-compatible",
                    "options": { "baseURL": "https://api.example", "apiKey": "sk-1" },
                    "models": { "glm-5.1": { "name": "GLM-5.1" } },
                    "customExtra": true
                }
            }
        });
        let config = super::opencode_value_to_shared_config(&value).unwrap();
        let providers = config.custom_providers.expect("providers loaded");
        assert_eq!(
            providers["zhipu"]["options"]["baseURL"],
            serde_json::json!("https://api.example")
        );

        // 编辑后全量带回（未知键保留）→ merge 整体替换 provider 段（支持删除供应商）。
        // （夹具值用 key-2 而非 sk- 前缀，避免触发 secret_leak 源码扫描——
        //   语义不变，仅替换后的断言对照值。）
        let mut edited = providers.clone();
        edited["zhipu"]["options"]["apiKey"] = serde_json::json!("key-2");
        let merged = super::merge_opencode_config(
            serde_json::json!({ "model": "zhipu/glm-5.1", "provider": { "old": {} } }),
            &crate::config::ClaudeConfig {
                model: Some("zhipu/glm-5.1".to_string()),
                custom_providers: Some(edited),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(merged["provider"]["zhipu"]["options"]["apiKey"], "key-2");
        assert!(merged["provider"].get("old").is_none(), "wholesale replace");
        assert_eq!(
            merged["provider"]["zhipu"]["customExtra"],
            serde_json::json!(true)
        );

        // 未携带该字段 = 本次未涉及，保留文件原样。
        let untouched = super::merge_opencode_config(
            serde_json::json!({ "provider": { "keep": {} } }),
            &crate::config::ClaudeConfig::default(),
        )
        .unwrap();
        assert!(untouched["provider"].get("keep").is_some());
    }

    #[test]
    fn builds_opencode_run_json_args() {
        assert_eq!(
            build_run_args(&ChatRequest {
                project_path: "D:\\MyCodes\\jishu-hub".to_string(),
                session_id: None,
                message: "hello opencode".to_string(),
                model_override: None,
                task_session: false,
            }),
            vec!["run", "--format", "json", "hello opencode"]
        );
    }

    #[test]
    fn builds_opencode_run_json_resume_args() {
        assert_eq!(
            build_run_args(&ChatRequest {
                project_path: "D:\\MyCodes\\jishu-hub".to_string(),
                session_id: Some("ses_123".to_string()),
                message: "continue".to_string(),
                model_override: None,
                task_session: false,
            }),
            vec![
                "run",
                "--format",
                "json",
                "--session",
                "ses_123",
                "continue"
            ]
        );
    }

    /// R1-05（评审修复）：挂住的子进程在期限内被结束、报一句人话（修前没有时限，读会话
    /// 会永远等下去）；正常的子进程照常拿到输出。
    #[cfg(windows)]
    #[test]
    fn run_bounded_kills_a_hung_child_and_reads_a_quick_one() {
        let started = std::time::Instant::now();
        // ping 60 次 ≈ 挂 60 秒；期限 1 秒：应当几秒内就回来，并带着「已强制结束」。
        let error = run_bounded(
            {
                let mut command = std::process::Command::new("ping");
                command.args(["-n", "60", "127.0.0.1"]);
                command
            },
            "导出 opencode 会话（测试）",
            std::time::Duration::from_secs(1),
            "Open Code",
        )
        .expect_err("挂住的子进程应当被强制结束");
        assert!(error.contains("已强制结束"), "{error}");
        assert!(
            started.elapsed() < std::time::Duration::from_secs(20),
            "要在期限内回来，不能干等满 60 秒（实际 {:?}）",
            started.elapsed()
        );

        // 正常的子进程：拿到输出。
        let output = run_bounded(
            {
                let mut command = std::process::Command::new("ping");
                command.args(["-n", "1", "127.0.0.1"]);
                command
            },
            "导出 opencode 会话（测试）",
            std::time::Duration::from_secs(10),
            "Open Code",
        )
        .expect("正常的子进程照常结束");
        assert!(output.status.success());
        assert!(!output.stdout.is_empty());
    }

    /// 决策清单 D29（spawn 失败 = 程序找不到）守卫：跑一个不存在的程序，界面拿到的
    /// Err 是中文三段式——有显示名「Open Code」和「怎么办」，没有系统报错
    /// 原文（os error / 系统找不到）。原文只进日志（log::warn，此处不验）。
    /// 撤掉 run_bounded 里的中文化改回原文拼接，本用例必红。
    #[test]
    fn spawn_failure_yields_three_part_chinese_without_raw_os_error() {
        let error = run_bounded(
            std::process::Command::new("definitely-not-a-real-jishu-program-8f2c1a"),
            "导出 opencode 会话（测试）",
            std::time::Duration::from_secs(10),
            "Open Code",
        )
        .expect_err("程序不存在应当报错");
        assert!(error.contains("「Open Code」"), "缺显示名：{error}");
        assert!(error.contains("请"), "缺「怎么办」：{error}");
        assert!(error.contains("日志中心"), "缺日志指引：{error}");
        assert!(!error.contains("os error"), "混入系统码原文：{error}");
        assert!(!error.contains("系统找不到"), "混入系统报错原文：{error}");
        assert!(
            !error.contains("definitely-not-a-real"),
            "混入内部程序名：{error}"
        );
    }
}
