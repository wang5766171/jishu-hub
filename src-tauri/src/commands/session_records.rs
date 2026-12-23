//! 会话原始记录的定位与导出（v0.10.2 需求13）。
//!
//! 两件事，都只对内置引擎（jishu-agent）开放（确认20/43）：
//! ①「导出会话文件」——选目录后把原始会话文件复制过去：以会话标题命名
//!    文件夹、文件保持原名（确认44），两个伴生文件（交互记录、工作树备份）
//!    一起导（确认41）；切换过智能体的聚合会话只导 jishu 那几段（确认21）。
//!    导出是复制，源文件不动。
//! ②「打开会话原始目录」——资源管理器定位到原始文件。前端复用现成的
//!    `reveal_in_file_manager` 命令（平台分支只在 os_adapter），这里只负责
//!    回答「这个会话的原始文件在哪」。
//!
//! 「记录在磁盘哪里」一律问适配器的 `session_record_location`（v0.10.1 需求6
//! D16 乙留下的口子，此前只有会话接力在用），共享层不直接去某一家的目录里
//! 找——各家的存法是适配器的私有知识。

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::Serialize;

use crate::agent::{AgentRegistry, SessionRecordLocation, JISHU_SELF_AGENT_ID};
use crate::AppState;

/// 定位结果：`path` 是原始会话文件的绝对路径；拿不到时 `reason` 说明为什么
/// （前端原样弹给用户——发起中的段还没有会话文件这类「正常没有」也走这里）。
#[derive(Debug, Serialize)]
pub(crate) struct SessionRecordLocationResult {
    pub path: Option<String>,
    pub reason: Option<String>,
}

/// 导出结果：`folder` 是以会话标题命名的目标文件夹（绝对路径）；`files` 是
/// 复制出去的文件（绝对路径，含伴生文件，保持原名）；`missed` 是想导但磁盘
/// 上没有的 jishu 段数（发起中的段还没有会话文件）。`files` 为空时 `folder`
/// 为空串——前端按「没有可导出的文件」提示。
#[derive(Debug, Serialize)]
pub(crate) struct ExportSessionFilesResult {
    pub folder: String,
    pub files: Vec<String>,
    pub missed: usize,
}

const ONLY_JISHU_HINT: &str = "仅内置智能体（jishu-agent）可用";

/// 这个会话自己的原始记录文件在哪（「打开会话原始目录」用；v0.10.3 需求13 批次03
/// 的子会话定位也用它找主会话文件）。定位的是当前
/// 段——聚合会话传进来的会话号就是当前段的（列表行本身就是当前段的原生会话，
/// 临时键经聚合库的别名解析成真实号）；普通会话原样按会话号问适配器。
pub(crate) fn locate_jishu_record_file(
    registry: &AgentRegistry,
    session_id: &str,
    encoded_name: &str,
) -> Result<PathBuf, String> {
    let agent = registry.require_agent(JISHU_SELF_AGENT_ID)?;
    let key = crate::session_handoff::global_store()
        .and_then(|store| store.real_key(JISHU_SELF_AGENT_ID, session_id).ok())
        .unwrap_or_else(|| session_id.to_string());
    match agent.session_record_location(&key, encoded_name) {
        Some(SessionRecordLocation::File(path)) => Ok(path),
        Some(SessionRecordLocation::Database { .. }) => Err("会话记录不是文件形态".to_string()),
        None => Err(format!("未找到原始会话文件：{key}")),
    }
}

/// 这个 jishu 会话在磁盘上的全部原始记录文件（「导出会话文件」用，确认21）：
/// - 普通会话 = 它自己的 JSONL；
/// - 聚合会话（切换过智能体）= 全部 jishu 段各自的 JSONL（别家的段不要；
///   发起中的段还没有文件，如实记进 `missed`，不让它拖垮其余段）。
fn collect_jishu_record_files(
    registry: &AgentRegistry,
    session_id: &str,
    encoded_name: &str,
) -> (Vec<PathBuf>, usize) {
    let agent = match registry.require_agent(JISHU_SELF_AGENT_ID) {
        Ok(agent) => agent,
        Err(error) => {
            log::warn!("[session-records] 内置引擎不可用：{error}");
            return (Vec::new(), 0);
        }
    };
    // 聚合库查得到就按聚合走（含临时键解析）；查不到 = 普通会话，按单会话走。
    let aggregate = crate::session_handoff::global_store().and_then(|store| {
        store
            .for_session(JISHU_SELF_AGENT_ID, session_id)
            .ok()
            .flatten()
    });
    let keys: Vec<String> = match &aggregate {
        Some(aggregate) => aggregate
            .segments
            .iter()
            .filter(|segment| segment.agent_id == JISHU_SELF_AGENT_ID)
            .map(|segment| segment.session_key.clone())
            .collect(),
        None => vec![session_id.to_string()],
    };
    let mut files = Vec::new();
    let mut missed = 0usize;
    for key in &keys {
        match agent.session_record_location(key, encoded_name) {
            Some(SessionRecordLocation::File(path)) => files.push(path),
            _ => missed += 1,
        }
    }
    (files, missed)
}

/// 会话标题 → 目标文件夹名（确认44：以会话标题命名）。文件名非法字符换成
/// `_`（与前端 Markdown 导出的建议文件名同一套字符集）；去首尾空白和结尾的
/// 点（Windows 目录名不能以点结尾）；空白标题 →「会话记录」（与前端未命名
/// 会话的兜底文案一致）。
fn session_folder_name(title: &str) -> String {
    let mut name = String::with_capacity(title.len());
    for ch in title.chars() {
        if matches!(ch, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
            name.push('_');
        } else {
            name.push(ch);
        }
    }
    let trimmed = name.trim().trim_end_matches('.');
    if trimmed.is_empty() {
        "会话记录".to_string()
    } else {
        trimmed.to_string()
    }
}

/// 主文件 + 伴生文件（确认41：交互记录、工作树备份一起导）。伴生文件在磁盘
/// 上不存在就不带（旧会话可能两样都没有）。名字的拼法与引擎侧一致，改动时
/// 两边要对上：
/// - 交互记录：`<主文件去扩展名>.jishu-interactions`（pi_session 的
///   `interaction_sidecar_path` 同款 `with_extension` 拼法）
/// - 工作树备份：`<主文件全名>.worktree-bak`（pi_worktree::backup_path 同款追加拼法）
fn record_file_companions(main: &Path) -> Vec<PathBuf> {
    let mut out = vec![main.to_path_buf()];
    let sidecar = main.with_extension("jishu-interactions");
    if sidecar.is_file() {
        out.push(sidecar);
    }
    let backup = PathBuf::from(format!("{}.worktree-bak", main.display()));
    if backup.is_file() {
        out.push(backup);
    }
    out
}

/// 把记录文件复制进 `<target_dir>/<标题文件夹>/`，文件保持原名（确认44）。
/// 文件夹已存在就直接用（同标题重复导出是常规操作，同名文件覆盖）；导出是
/// 复制，源文件只读不动。返回（目标文件夹，复制出去的文件清单）。
fn copy_session_record_files(
    files: &[PathBuf],
    target_dir: &Path,
    title: &str,
) -> Result<(PathBuf, Vec<PathBuf>), String> {
    let folder = target_dir.join(session_folder_name(title));
    std::fs::create_dir_all(&folder)
        .map_err(|e| format!("创建导出文件夹 {} 失败：{e}", folder.display()))?;
    let mut copied = Vec::new();
    for path in files.iter().flat_map(|main| record_file_companions(main)) {
        let Some(name) = path.file_name() else {
            continue;
        };
        let dest = folder.join(name);
        std::fs::copy(&path, &dest).map_err(|e| format!("复制 {} 失败：{e}", path.display()))?;
        copied.push(dest);
    }
    Ok((folder, copied))
}

/// 「打开会话原始目录」第一步：回答这个会话的原始文件在哪。前端拿到路径后
/// 调现成的 `reveal_in_file_manager`（资源管理器选中那个文件）。
///
/// 只做内置引擎（确认20/43）：别的家回「不支持」，前端本就不显示入口，这里
/// 是最后一道闸。
#[tauri::command]
pub(crate) async fn locate_session_record(
    state: tauri::State<'_, Mutex<AppState>>,
    agent_id: String,
    session_id: String,
    encoded_name: Option<String>,
) -> Result<SessionRecordLocationResult, String> {
    if agent_id != JISHU_SELF_AGENT_ID {
        return Ok(SessionRecordLocationResult {
            path: None,
            reason: Some(ONLY_JISHU_HINT.to_string()),
        });
    }
    let registry: Arc<AgentRegistry> = {
        let s = state
            .lock()
            .map_err(|_| "App state lock poisoned".to_string())?;
        s.registry.clone()
    };
    let encoded = encoded_name.unwrap_or_default();
    // 读会话目录是阻塞 IO：放阻塞线程池，不占异步工作线程（同 list_sessions）。
    tauri::async_runtime::spawn_blocking(move || {
        match locate_jishu_record_file(&registry, &session_id, &encoded) {
            Ok(path) => {
                log::info!(
                    "[session-records] 定位会话原始文件：会话 {session_id} → {}",
                    path.display()
                );
                Ok(SessionRecordLocationResult {
                    path: Some(path.to_string_lossy().into_owned()),
                    reason: None,
                })
            }
            Err(reason) => {
                log::info!("[session-records] 定位落空：会话 {session_id}：{reason}");
                Ok(SessionRecordLocationResult {
                    path: None,
                    reason: Some(reason),
                })
            }
        }
    })
    .await
    .map_err(|e| format!("定位会话记录失败：{e}"))?
}

/// 「导出会话文件」落盘：选目录 → 以会话标题建文件夹 → 复制原始会话文件和
/// 两个伴生文件（确认21/41/44）。导出是复制，源文件不动。
#[tauri::command]
pub(crate) async fn export_session_files(
    state: tauri::State<'_, Mutex<AppState>>,
    agent_id: String,
    session_id: String,
    encoded_name: Option<String>,
    target_dir: String,
    title: String,
) -> Result<ExportSessionFilesResult, String> {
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
        let (files, missed) = collect_jishu_record_files(&registry, &session_id, &encoded);
        if files.is_empty() {
            log::info!(
                "[session-records] 无可导出的原始文件：会话 {session_id}（missed={missed}）"
            );
            return Ok(ExportSessionFilesResult {
                folder: String::new(),
                files: Vec::new(),
                missed,
            });
        }
        let (folder, copied) = copy_session_record_files(&files, Path::new(&target_dir), &title)?;
        log::info!(
            "[session-records] 会话 {session_id} 导出 {} 个文件（{} 个源文件，missed={missed}）→ {}",
            copied.len(),
            files.len(),
            folder.display()
        );
        Ok(ExportSessionFilesResult {
            folder: folder.to_string_lossy().into_owned(),
            files: copied
                .iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect(),
            missed,
        })
    })
    .await
    .map_err(|e| format!("导出会话文件失败：{e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(path: &Path, content: &str) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(path, content).unwrap();
    }

    #[test]
    fn folder_name_sanitizes_illegal_characters() {
        assert_eq!(session_folder_name("会话: 导出/测试"), "会话_ 导出_测试");
        assert_eq!(session_folder_name("a*b?c\"d<e>f|g"), "a_b_c_d_e_f_g");
    }

    #[test]
    fn folder_name_trims_spaces_and_trailing_dots() {
        assert_eq!(session_folder_name("  尾点...  "), "尾点");
        assert_eq!(session_folder_name("……。中文点不算"), "……。中文点不算");
    }

    #[test]
    fn blank_title_falls_back_to_default_folder_name() {
        assert_eq!(session_folder_name(""), "会话记录");
        assert_eq!(session_folder_name("   "), "会话记录");
        assert_eq!(session_folder_name("..."), "会话记录");
    }

    #[test]
    fn copies_main_file_with_both_companions_under_titled_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let main = tmp.path().join("2026-12-17T22-08-00-000Z_abc.jsonl");
        write(&main, "{\"type\":\"session\"}\nline2\n");
        write(&main.with_extension("jishu-interactions"), "交互记录");
        write(
            &PathBuf::from(format!("{}.worktree-bak", main.display())),
            "工作树备份",
        );

        let out_dir = tmp.path().join("out");
        let (folder, copied) =
            copy_session_record_files(&[main.clone()], &out_dir, "我的 会话").unwrap();

        assert_eq!(folder, out_dir.join("我的 会话"));
        assert_eq!(copied.len(), 3);
        // 文件保持原名、内容一字不差（确认44）。
        let dest_main = folder.join("2026-12-17T22-08-00-000Z_abc.jsonl");
        assert_eq!(
            std::fs::read_to_string(&dest_main).unwrap(),
            "{\"type\":\"session\"}\nline2\n"
        );
        assert_eq!(
            std::fs::read_to_string(folder.join("2026-12-17T22-08-00-000Z_abc.jishu-interactions"))
                .unwrap(),
            "交互记录"
        );
        assert_eq!(
            std::fs::read_to_string(folder.join("2026-12-17T22-08-00-000Z_abc.jsonl.worktree-bak"))
                .unwrap(),
            "工作树备份"
        );
        // 导出是复制：源文件原样还在。
        assert_eq!(
            std::fs::read_to_string(&main).unwrap(),
            "{\"type\":\"session\"}\nline2\n"
        );
    }

    #[test]
    fn missing_companions_are_not_fatal() {
        let tmp = tempfile::tempdir().unwrap();
        let main = tmp.path().join("s.jsonl");
        write(&main, "x");
        let (_, copied) =
            copy_session_record_files(&[main.clone()], &tmp.path().join("out"), "t").unwrap();
        assert_eq!(copied.len(), 1);
    }

    #[test]
    fn multiple_segments_land_in_one_titled_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let a = tmp.path().join("2026-12-17T10-00-00-000Z_seg1.jsonl");
        let b = tmp.path().join("2026-12-17T11-00-00-000Z_seg2.jsonl");
        write(&a, "A");
        write(&b, "B");
        let (folder, copied) =
            copy_session_record_files(&[a.clone(), b.clone()], &tmp.path().join("out"), "聚合")
                .unwrap();
        assert_eq!(copied.len(), 2);
        assert_eq!(
            std::fs::read_to_string(folder.join("2026-12-17T10-00-00-000Z_seg1.jsonl")).unwrap(),
            "A"
        );
        assert_eq!(
            std::fs::read_to_string(folder.join("2026-12-17T11-00-00-000Z_seg2.jsonl")).unwrap(),
            "B"
        );
    }

    #[test]
    fn repeated_export_overwrites_existing_files() {
        let tmp = tempfile::tempdir().unwrap();
        let main = tmp.path().join("s.jsonl");
        write(&main, "第一版");
        let out_dir = tmp.path().join("out");
        copy_session_record_files(&[main.clone()], &out_dir, "标题").unwrap();
        write(&main, "第二版");
        let (_, copied) = copy_session_record_files(&[main.clone()], &out_dir, "标题").unwrap();
        assert_eq!(copied.len(), 1);
        assert_eq!(
            std::fs::read_to_string(out_dir.join("标题").join("s.jsonl")).unwrap(),
            "第二版"
        );
    }
}
