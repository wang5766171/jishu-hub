//! 子代理子会话的发现与读取（v0.10.3 需求13 批次03）。
//!
//! 待办面板要把子代理自己建的待办列进来、点开看它的过程——数据面走「机枢
//! 直读子会话落盘文件」这条实测定的路（开工先实测的结论：子会话文件是 pi
//! 会话 JSONL、与主会话同一套解析，跑动期间持续追加；扩展表面只有有界进度
//! 与结束摘要，拿不到完整流）。两条只读命令，都只对内置引擎（jishu-agent）
//! 开放（与 session_records 同一门）：
//!
//! - `subagent_child_runs`：主会话派过的子代理清单——扫
//!   `<会话目录>/<主会话文件名去 .jsonl>/<runId>/run-*/session.jsonl`，带每个
//!   子会话首个用户消息的截断（面板拿它把「还在跑的调用」和子会话文件对上号）。
//! - `subagent_child_messages`：读一个子会话的完整正文（Message[]，与
//!   get_session_messages 同形——前端照常规会话页同一套画法渲染）。
//!
//! 「记录在磁盘哪里」一律经主会话文件的定位（适配器的 `session_record_location`，
//! 复用 session_records 的口子），共享层不直接猜某一家的目录；runId 只认 UUID
//! 字符集、解析结果必须落在该主会话的子会话根之下（防路径穿越）。文件 IO 全部
//! 放阻塞线程池，不攥 AppState 全局锁（需求5 ④的仓库口径）。

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::Serialize;

use crate::agent::{AgentRegistry, JISHU_SELF_AGENT_ID};
use crate::AppState;

const ONLY_JISHU_HINT: &str = "仅内置智能体（jishu-agent）可用";

/// 一个子代理子会话的概要（清单行）。
#[derive(Debug, Clone, Serialize)]
pub(crate) struct ChildRunSummary {
    /// pi-subagents 派单时生成的 run 号（子会话目录名）。
    pub run_id: String,
    /// 同一 run 内的第几次执行（run-0、run-1…；并行/重试时才有非 0）。
    pub index: u32,
    /// 子会话文件绝对路径。
    pub session_file: String,
    /// 文件字节数（面板判断「有没有新内容可拉」用）。
    pub size_bytes: u64,
    /// 文件修改时刻（毫秒）。
    pub modified_ms: u64,
    /// 子会话首个用户消息的截断——pi-subagents 落的是 `Task: <task>…`，
    /// 与主会话里 subagent tool_use 的 `input.task` 同源；面板据此把
    /// 「还在跑的调用」对上号（结束时 details 里有精确的 runId，不需要它）。
    pub task_preview: String,
}

/// runId 合法性：只认 UUID 字符集（字母数字与连字符），1~64 字符——路径穿越
/// 在这里就挡掉（`..`、分隔符都进不来）。
fn is_valid_run_id(run_id: &str) -> bool {
    !run_id.is_empty()
        && run_id.len() <= 64
        && run_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// 主会话的子会话根：`<会话目录>/<主会话文件名去 .jsonl>/`（pi-subagents
/// `getSubagentSessionRoot` 的落盘形态）。主会话文件定位不到 → None。
fn child_session_root_of(parent_file: &Path) -> Option<PathBuf> {
    let stem = parent_file.file_stem()?.to_string_lossy().into_owned();
    let dir = parent_file.parent()?.join(stem);
    dir.is_dir().then_some(dir)
}

/// 子会话首个用户消息的截断（taskPreview）。pi-subagents 落的第一条用户消息
/// 以 `Task: ` 开头；文件头部没有（异常形态）就返回空串，面板按匹配落空处理。
fn first_user_message_preview(path: &Path, max_chars: usize) -> String {
    let content = match std::fs::read_to_string(path) {
        Ok(content) => content,
        Err(_) => return String::new(),
    };
    for line in content.lines() {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        if value.get("type").and_then(|v| v.as_str()) != Some("message") {
            continue;
        }
        let message = value.get("message");
        if message.and_then(|m| m.get("role")).and_then(|r| r.as_str()) != Some("user") {
            continue;
        }
        let mut text = String::new();
        if let Some(blocks) = message
            .and_then(|m| m.get("content"))
            .and_then(|c| c.as_array())
        {
            for block in blocks {
                if let Some(t) = block.get("text").and_then(|t| t.as_str()) {
                    if !text.is_empty() {
                        text.push(' ');
                    }
                    text.push_str(t);
                }
            }
        }
        return text.chars().take(max_chars).collect();
    }
    String::new()
}

/// 扫一个子会话根，返回全部 run 的概要（按修改时刻新→旧）。纯函数便于测试。
fn scan_child_runs(root: &Path) -> Vec<ChildRunSummary> {
    let mut runs: Vec<(std::time::SystemTime, ChildRunSummary)> = Vec::new();
    let Ok(run_dirs) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    for run_dir in run_dirs.flatten() {
        let run_path = run_dir.path();
        if !run_path.is_dir() {
            continue;
        }
        let run_id = run_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_string();
        if !is_valid_run_id(&run_id) {
            continue;
        }
        let Ok(index_dirs) = std::fs::read_dir(&run_path) else {
            continue;
        };
        for index_dir in index_dirs.flatten() {
            let index_path = index_dir.path();
            if !index_path.is_dir() {
                continue;
            }
            let name = index_path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("")
                .to_string();
            let Some(index) = name
                .strip_prefix("run-")
                .and_then(|rest| rest.parse::<u32>().ok())
            else {
                continue;
            };
            let session_file = index_path.join("session.jsonl");
            if !session_file.is_file() {
                continue;
            }
            let Ok(meta) = std::fs::metadata(&session_file) else {
                continue;
            };
            let modified = meta.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH);
            runs.push((
                modified,
                ChildRunSummary {
                    run_id: run_id.clone(),
                    index,
                    session_file: session_file.to_string_lossy().into_owned(),
                    size_bytes: meta.len(),
                    modified_ms: modified
                        .duration_since(std::time::SystemTime::UNIX_EPOCH)
                        .map(|d| d.as_millis() as u64)
                        .unwrap_or(0),
                    task_preview: first_user_message_preview(&session_file, 200),
                },
            ));
        }
    }
    runs.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.run_id.cmp(&b.1.run_id)));
    runs.into_iter().map(|(_, summary)| summary).collect()
}

/// 在子会话根下解析一个 run 的正文文件：`<runId>/run-<n>/session.jsonl`，
/// 同 run 多个执行取最大 n（正常派单只有 run-0）。解析结果必须还落在根下
/// （runId 已过字符校验，这里是第二道：拼出来的路径 canonical 化后比对前缀）。
fn resolve_child_session_file(root: &Path, run_id: &str) -> Result<PathBuf, String> {
    if !is_valid_run_id(run_id) {
        return Err(format!("非法的 runId：{run_id:?}"));
    }
    let run_dir = root.join(run_id);
    let mut best: Option<(u32, PathBuf)> = None;
    let entries = std::fs::read_dir(&run_dir).map_err(|e| format!("子会话目录不存在：{e}"))?;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_string();
        let Some(index) = name
            .strip_prefix("run-")
            .and_then(|rest| rest.parse::<u32>().ok())
        else {
            continue;
        };
        let session_file = path.join("session.jsonl");
        if session_file.is_file() && best.as_ref().is_none_or(|(n, _)| index > *n) {
            best = Some((index, session_file));
        }
    }
    let session_file = best
        .map(|(_, path)| path)
        .ok_or_else(|| format!("该 run 下没有 session.jsonl：{run_id}"))?;
    // 第二道边界：解析后的路径必须还在这个主会话的子会话根之下。
    if !path_stays_under_root(root, &session_file) {
        return Err("越出了主会话的子会话根".to_string());
    }
    Ok(session_file)
}

/// 越界守卫（解析后比 canonical 前缀；任一侧解析失败按越界处理）。独立成纯
/// 函数便于测试（Windows 上 junction 需要额外依赖，不为了测它引入）。
fn path_stays_under_root(root: &Path, file: &Path) -> bool {
    match (root.canonicalize(), file.canonicalize()) {
        (Ok(root), Ok(file)) => file.starts_with(&root),
        _ => false,
    }
}

/// 命令共用的门与定位：只放行内置引擎；返回（主会话文件, 子会话根）。
fn locate_child_root(
    registry: &AgentRegistry,
    session_id: &str,
    encoded_name: &str,
) -> Result<(PathBuf, PathBuf), String> {
    let parent_file =
        super::session_records::locate_jishu_record_file(registry, session_id, encoded_name)?;
    match child_session_root_of(&parent_file) {
        Some(root) => Ok((parent_file, root)),
        None => Err("会话还没有子会话目录".to_string()),
    }
}

/// 派过的子代理清单（面板「子代理行」的数据源之一：进行中调用按 taskPreview 对号）。
#[tauri::command]
pub(crate) async fn subagent_child_runs(
    state: tauri::State<'_, Mutex<AppState>>,
    agent_id: String,
    session_id: String,
    encoded_name: Option<String>,
) -> Result<Vec<ChildRunSummary>, String> {
    if agent_id != JISHU_SELF_AGENT_ID {
        return Err(ONLY_JISHU_HINT.to_string());
    }
    let registry: Arc<AgentRegistry> = {
        let s = state
            .lock()
            .map_err(|_| "App state lock poisoned".to_string())?;
        s.registry.clone()
    };
    let encoded = encoded_name.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        let started = std::time::Instant::now();
        let root = match locate_child_root(&registry, &session_id, &encoded) {
            Ok((_, root)) => root,
            // 没派过子代理是常态：返回空表 + 信息级日志，不是错误。
            Err(reason) => {
                log::info!("[subagent-panel] 子会话清单为空：会话 {session_id}：{reason}");
                return Ok(Vec::new());
            }
        };
        let runs = scan_child_runs(&root);
        log::info!(
            "[subagent-panel] 子会话清单 sid={session_id} runs={} bytes={} took={}ms",
            runs.len(),
            runs.iter().map(|r| r.size_bytes).sum::<u64>(),
            started.elapsed().as_millis()
        );
        Ok(runs)
    })
    .await
    .map_err(|e| format!("读取子会话清单失败：{e}"))?
}

/// 一个子会话的完整正文（面板过程视图的数据源；Message[] 与
/// get_session_messages 同形）。轮询节奏由前端定（面板开着才拉）。
#[tauri::command]
pub(crate) async fn subagent_child_messages(
    state: tauri::State<'_, Mutex<AppState>>,
    agent_id: String,
    session_id: String,
    encoded_name: Option<String>,
    run_id: String,
) -> Result<Vec<crate::session::Message>, String> {
    if agent_id != JISHU_SELF_AGENT_ID {
        return Err(ONLY_JISHU_HINT.to_string());
    }
    let registry: Arc<AgentRegistry> = {
        let s = state
            .lock()
            .map_err(|_| "App state lock poisoned".to_string())?;
        s.registry.clone()
    };
    let encoded = encoded_name.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        let started = std::time::Instant::now();
        let (_, root) = locate_child_root(&registry, &session_id, &encoded)?;
        let session_file = resolve_child_session_file(&root, &run_id)?;
        let messages =
            crate::agent::jishu_self::pi_session::load_pi_child_session_messages(&session_file)?;
        // 时序锚点 + 关键数据（run 号、文件名、字节数、条数、耗时；不打正文）。
        log::info!(
            "[subagent-panel] 子会话正文：run={run_id} file={} bytes={} messages={} took={}ms",
            session_file
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("?"),
            std::fs::metadata(&session_file)
                .map(|m| m.len())
                .unwrap_or(0),
            messages.len(),
            started.elapsed().as_millis()
        );
        Ok(messages)
    })
    .await
    .map_err(|e| format!("读取子会话正文失败：{e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn fixture_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "jishu-subagent-children-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_millis()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 造一份 pi 会话形态的子会话文件（会话头 + 首个用户消息 + 一条助手）。
    fn write_child_session(path: &Path, task: &str, reply: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        let entries = [
            serde_json::json!({"type":"session","id":"child-sess","cwd":".","timestamp":"2026-12-24T00:00:00Z"}),
            serde_json::json!({"type":"message","message":{"role":"user","content":[{"type":"text","text":format!("Task: {task}")}]}}),
            serde_json::json!({"type":"message","message":{"role":"assistant","content":[{"type":"text","text":reply}]}}),
        ];
        let body = entries
            .into_iter()
            .map(|v| v.to_string())
            .collect::<Vec<_>>()
            .join("\n");
        fs::write(path, body).unwrap();
    }

    #[test]
    fn run_id_validation_blocks_traversal() {
        assert!(is_valid_run_id("a1ea2359-a443-411f-b701-90bc31ffd579"));
        assert!(!is_valid_run_id(""));
        assert!(!is_valid_run_id("../escape"));
        assert!(!is_valid_run_id("a\\b"));
        assert!(!is_valid_run_id("a/b"));
        assert!(!is_valid_run_id(&"x".repeat(65)));
    }

    #[test]
    fn child_root_requires_parent_file() {
        let dir = fixture_root("root");
        // 主会话文件不在 → 无子会话根。
        assert!(child_session_root_of(&dir.join("missing.jsonl")).is_none());
        // 文件在但同名目录没建（没派过子代理）→ 同样没有。
        let parent = dir.join("2026-12-24T00-00-00Z_abcd.jsonl");
        fs::write(&parent, "").unwrap();
        assert!(child_session_root_of(&parent).is_none());
        // 同名子目录建出来才有。
        let root = parent.with_extension("");
        fs::create_dir_all(&root).unwrap();
        let got = child_session_root_of(&parent).unwrap();
        assert_eq!(got, root);
    }

    #[test]
    fn scan_lists_runs_newest_first_with_task_preview() {
        let dir = fixture_root("scan");
        let root = dir.join("parent");
        let older = root
            .join("00000000-0000-0000-0000-000000000001")
            .join("run-0");
        let newer = root
            .join("00000000-0000-0000-0000-000000000002")
            .join("run-0");
        write_child_session(&older.join("session.jsonl"), "老任务", "老的回复");
        write_child_session(&newer.join("session.jsonl"), "新任务", "新的回复");
        // 把 older 的修改时刻拨到更早（同秒写入 mtime 可能同粒度；std 的
        // set_modified 与 engine_bin.rs 同一条路）。
        let older_time = std::time::SystemTime::now() - std::time::Duration::from_secs(60);
        let f = fs::OpenOptions::new()
            .write(true)
            .open(older.join("session.jsonl"))
            .unwrap();
        f.set_modified(older_time).unwrap();

        let runs = scan_child_runs(&root);
        assert_eq!(runs.len(), 2, "两个 run 都要扫到");
        assert_eq!(
            runs[0].run_id, "00000000-0000-0000-0000-000000000002",
            "新的在前"
        );
        assert_eq!(runs[0].task_preview, "Task: 新任务");
        assert_eq!(runs[1].run_id, "00000000-0000-0000-0000-000000000001");
        assert_eq!(runs[0].index, 0);
    }

    #[test]
    fn scan_ignores_non_run_entries() {
        let dir = fixture_root("ignore");
        let root = dir.join("parent");
        // 合法 run。
        write_child_session(
            &root
                .join("00000000-0000-0000-0000-000000000003")
                .join("run-0")
                .join("session.jsonl"),
            "任务",
            "回复",
        );
        // runId 不像 UUID 的目录（forks、subagent-artifacts 等邻居）不扫。
        fs::create_dir_all(root.join("forks")).unwrap();
        fs::create_dir_all(root.join("subagent-artifacts")).unwrap();
        // run-N 缺 session.jsonl 的不算。
        fs::create_dir_all(
            root.join("00000000-0000-0000-0000-000000000004")
                .join("run-0"),
        )
        .unwrap();
        let runs = scan_child_runs(&root);
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].run_id, "00000000-0000-0000-0000-000000000003");
    }

    #[test]
    fn resolve_picks_highest_index_and_rejects_bad_ids() {
        let dir = fixture_root("resolve");
        let root = dir.join("parent");
        let run = root.join("00000000-0000-0000-0000-000000000005");
        write_child_session(&run.join("run-0").join("session.jsonl"), "任务", "第一遍");
        write_child_session(&run.join("run-1").join("session.jsonl"), "任务", "重试后");
        // 非法 runId 在字符校验就拒绝。
        assert!(resolve_child_session_file(&root, "../parent").is_err());
        assert!(resolve_child_session_file(&root, "").is_err());
        // 合法 runId 取最大 index 的那份。
        let got =
            resolve_child_session_file(&root, "00000000-0000-0000-0000-000000000005").unwrap();
        assert!(got.ends_with("run-1\\session.jsonl") || got.ends_with("run-1/session.jsonl"));
        let content = fs::read_to_string(&got).unwrap();
        assert!(content.contains("重试后"));
        // 存在的根 + 不存在的 runId → 如实报错。
        assert!(resolve_child_session_file(&root, "00000000-0000-0000-0000-000000000006").is_err());
    }

    #[test]
    fn resolve_refuses_paths_outside_root() {
        let dir = fixture_root("outside");
        let root = dir.join("parent");
        fs::create_dir_all(&root).unwrap();
        // 越界守卫按 canonical 前缀比：根外的文件不算在根下。
        let outside = dir.join("outside-target");
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("session.jsonl"), "").unwrap();
        assert!(!path_stays_under_root(
            &root,
            &outside.join("session.jsonl")
        ));
        // 根下的文件在。
        let inside = root.join("run-0");
        fs::create_dir_all(&inside).unwrap();
        fs::write(inside.join("session.jsonl"), "").unwrap();
        assert!(path_stays_under_root(&root, &inside.join("session.jsonl")));
        // 任一侧解析失败（不存在的路径）按越界处理。
        assert!(!path_stays_under_root(
            &root,
            &root.join("run-0").join("missing.jsonl")
        ));
    }
}
