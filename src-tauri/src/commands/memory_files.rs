//! 记忆与指令体系的 IPC 命令面（v0.10.0 需求1）：分层记忆文件（全局 / 项目两层）
//! 的增删改查 / 检索 / 对账、机制设置、全局指令与历史、导入导出、会话钉住，以及
//! 会话头徽标用的条数与头条数据。存储实现在 crate::memory_files /
//! memory_settings / session_pinned——`jishu-cli memo`（cli/commands/memo.rs）
//! 消费同一份实现，两端不各写一套。
//!
//! 纪律：
//! - 阻塞 IO 一律挪到阻塞线程池，不占主线程；命令体是不依赖 tauri::State 的普通
//!   函数（`*_impl`），单测直接调。
//! - 不出现具体 agent id 分支；错误原样透传存储层的字符串——带稳定前缀的
//!   （`MEMO_EXISTS:` / `MEMO_NOT_FOUND:` / `MEMO_INVALID_NAME:` / `PIN_*:`）供前端
//!   分支，其余是人话。

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::memory_files::{
    self, ImportPreview, ImportResult, MemoryEntry, MemoryFile, MemoryHit, MemoryLayer, MemoryScope,
};
use crate::memory_settings::{
    self, InjectLogEntry, InstructionVersion, MemorySettings, MemorySettingsFile,
};
use crate::session_pinned::{self, PinAddResult, PinListView};

/// 把阻塞 IO 挪出主线程（与 config.rs / agents.rs 的重 IO 命令同款分层）。
async fn off_main_thread<T: Send + 'static>(
    task: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|e| format!("后台任务异常退出：{e}"))?
}

fn project_counts(project_paths: Vec<String>) -> Vec<ProjectMemoryCount> {
    project_paths
        .into_iter()
        .map(|path| {
            let layer = MemoryLayer::project(Path::new(&path));
            ProjectMemoryCount {
                count: memory_files::topic_count(&layer).unwrap_or(0),
                path,
            }
        })
        .collect()
}

/// 层定位：全局层不看项目路径；项目层按项目根（空 → 默认空间，与其他项目命令
/// 同一兜底，v0.9.7 需求5 E2）。
fn layer_of(scope: MemoryScope, project_path: Option<&str>) -> Result<MemoryLayer, String> {
    match scope {
        MemoryScope::Global => Ok(MemoryLayer::global()),
        MemoryScope::Project => {
            let root =
                crate::project::resolve_project_root_or_default(project_path.unwrap_or_default());
            if root.trim().is_empty() {
                return Err("请选择项目".to_string());
            }
            Ok(MemoryLayer::project(Path::new(&root)))
        }
    }
}

// ---------------------------------------------------------------------------
// 分层记忆文件
// ---------------------------------------------------------------------------

fn list_impl(scope: MemoryScope, project_path: Option<String>) -> Result<Vec<MemoryEntry>, String> {
    memory_files::list(&layer_of(scope, project_path.as_deref())?)
}

fn read_impl(
    scope: MemoryScope,
    project_path: Option<String>,
    file: String,
) -> Result<MemoryFile, String> {
    memory_files::read(&layer_of(scope, project_path.as_deref())?, &file)
}

fn add_impl(
    scope: MemoryScope,
    project_path: Option<String>,
    file: String,
    summary: String,
    tags: Vec<String>,
    content: String,
    source: String,
    force: bool,
) -> Result<MemoryEntry, String> {
    memory_files::add(
        &layer_of(scope, project_path.as_deref())?,
        &memory_files::AddRequest {
            file,
            summary,
            tags,
            content,
            source,
            origin_session_id: None,
            origin_message_id: None,
            force,
        },
    )
}

fn update_impl(
    scope: MemoryScope,
    project_path: Option<String>,
    file: String,
    summary: Option<String>,
    tags: Option<Vec<String>>,
    content: Option<String>,
    new_file: Option<String>,
) -> Result<MemoryEntry, String> {
    memory_files::update(
        &layer_of(scope, project_path.as_deref())?,
        &file,
        &memory_files::UpdateRequest {
            summary,
            tags,
            content,
            new_file,
            source: None,
        },
    )
}

fn delete_impl(
    scope: MemoryScope,
    project_path: Option<String>,
    file: String,
) -> Result<(), String> {
    memory_files::delete(&layer_of(scope, project_path.as_deref())?, &file)
}

fn search_impl(
    scope: MemoryScope,
    project_path: Option<String>,
    keyword: String,
) -> Result<Vec<MemoryHit>, String> {
    memory_files::search(&layer_of(scope, project_path.as_deref())?, &keyword)
}

fn check_impl(
    scope: MemoryScope,
    project_path: Option<String>,
) -> Result<memory_files::CheckReport, String> {
    memory_files::check(&layer_of(scope, project_path.as_deref())?)
}

/// 列出某一层的记忆条目（概览行 ∪ 主题文件的合并视图，含失效条目标记）。
#[tauri::command]
pub(crate) async fn memory_list(
    scope: MemoryScope,
    project_path: Option<String>,
) -> Result<Vec<MemoryEntry>, String> {
    off_main_thread(move || list_impl(scope, project_path)).await
}

/// 读单篇记忆（正文不含 frontmatter）。
#[tauri::command]
pub(crate) async fn memory_read(
    scope: MemoryScope,
    project_path: Option<String>,
    file: String,
) -> Result<MemoryFile, String> {
    off_main_thread(move || read_impl(scope, project_path, file)).await
}

/// 新增主题文件 + 概览行。`source` = manual | agent | cli；`force` 覆盖同名文件。
/// 同名已存在 → `MEMO_EXISTS:`。
#[tauri::command]
pub(crate) async fn memory_add(
    scope: MemoryScope,
    project_path: Option<String>,
    file: String,
    summary: String,
    tags: Vec<String>,
    content: String,
    source: String,
    force: bool,
) -> Result<MemoryEntry, String> {
    off_main_thread(move || {
        add_impl(
            scope,
            project_path,
            file,
            summary,
            tags,
            content,
            source,
            force,
        )
    })
    .await
}

/// 就地编辑：`None` 的字段不变；`new_file` 改名与概览行同事务。
#[tauri::command]
pub(crate) async fn memory_update(
    scope: MemoryScope,
    project_path: Option<String>,
    file: String,
    summary: Option<String>,
    tags: Option<Vec<String>>,
    content: Option<String>,
    new_file: Option<String>,
) -> Result<MemoryEntry, String> {
    off_main_thread(move || {
        update_impl(scope, project_path, file, summary, tags, content, new_file)
    })
    .await
}

/// 删除主题文件与概览行（同事务）。
#[tauri::command]
pub(crate) async fn memory_delete(
    scope: MemoryScope,
    project_path: Option<String>,
    file: String,
) -> Result<(), String> {
    off_main_thread(move || delete_impl(scope, project_path, file)).await
}

/// 关键词检索（文件名 / 摘要 / 标签 / 正文，大小写不敏感）。
#[tauri::command]
pub(crate) async fn memory_search(
    scope: MemoryScope,
    project_path: Option<String>,
    keyword: String,
) -> Result<Vec<MemoryHit>, String> {
    off_main_thread(move || search_impl(scope, project_path, keyword)).await
}

/// 双向对账：有文件无行 → 自动补行；有行无文件 → 只报告。
#[tauri::command]
pub(crate) async fn memory_check(
    scope: MemoryScope,
    project_path: Option<String>,
) -> Result<memory_files::CheckReport, String> {
    off_main_thread(move || check_impl(scope, project_path)).await
}

// ---------------------------------------------------------------------------
// 机制设置 / 全局指令 / 导入导出
// ---------------------------------------------------------------------------

/// 读机制设置与注入记录（文件缺失 / 损坏 → 默认值）。
#[tauri::command]
pub(crate) async fn memory_settings_get() -> Result<MemorySettingsFile, String> {
    off_main_thread(memory_settings::load).await
}

/// 按会话查注入记录（v0.10.3 需求12，「对话记忆」面板「记忆追踪」块的数据
/// 源）：新在前，每会话最多 200 条（确认54）。
#[tauri::command]
pub(crate) async fn memory_inject_trace_get(
    session_id: String,
) -> Result<Vec<InjectLogEntry>, String> {
    off_main_thread(move || memory_settings::session_injections(&session_id)).await
}

/// 整份保存机制设置；越界取值报错不夹取（不落盘）。返回落盘后的设置。
#[tauri::command]
pub(crate) async fn memory_settings_set(
    settings: MemorySettings,
) -> Result<MemorySettings, String> {
    off_main_thread(move || memory_settings::update_settings(|current| *current = settings.clone()))
        .await
}

/// 个性化指令页的数据：当前正文 + 历史版本（新在前）。
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct InstructionView {
    pub content: String,
    pub history: Vec<InstructionVersion>,
}

fn instruction_view() -> Result<InstructionView, String> {
    Ok(InstructionView {
        content: memory_settings::instruction_read()?,
        history: memory_settings::instruction_history()?,
    })
}

#[tauri::command]
pub(crate) async fn memory_instruction_get() -> Result<InstructionView, String> {
    off_main_thread(instruction_view).await
}

/// 保存指令正文；被替换的旧版进历史（最近 5 版）。内容没变则不写、不进历史。
#[tauri::command]
pub(crate) async fn memory_instruction_save(content: String) -> Result<InstructionView, String> {
    off_main_thread(move || {
        memory_settings::instruction_write(&content)?;
        instruction_view()
    })
    .await
}

/// 回滚到历史第 `index` 版（0 = 最近一版）。
#[tauri::command]
pub(crate) async fn memory_instruction_restore(index: usize) -> Result<InstructionView, String> {
    off_main_thread(move || {
        memory_settings::instruction_restore(index)?;
        instruction_view()
    })
    .await
}

fn export_impl(path: String) -> Result<String, String> {
    let summary = memory_files::export_archive(Path::new(&path))?;
    Ok(format!(
        "已导出到 {}（{} 个记忆文件）",
        summary.path, summary.topic_files
    ))
}

/// 导出全局层全部文件 + 机制设置为 zip。返回一句给用户看的确认（含实际路径）。
#[tauri::command]
pub(crate) async fn memory_export(path: String) -> Result<String, String> {
    off_main_thread(move || export_impl(path)).await
}

/// 导入预览（只读，不写任何东西）。
#[tauri::command]
pub(crate) async fn memory_import_preview(path: String) -> Result<ImportPreview, String> {
    off_main_thread(move || memory_files::preview_archive(Path::new(&path))).await
}

/// 导入应用：`mode` = overwrite | merge；`keep_existing` = 合并时保留本地版本的
/// 冲突文件名（来自预览）。
#[tauri::command]
pub(crate) async fn memory_import_apply(
    path: String,
    mode: String,
    keep_existing: Vec<String>,
) -> Result<ImportResult, String> {
    off_main_thread(move || memory_files::import_archive(Path::new(&path), &mode, &keep_existing))
        .await
}

// ---------------------------------------------------------------------------
// 会话钉住（对话记忆）
// ---------------------------------------------------------------------------

#[tauri::command]
pub(crate) async fn memory_pin_list(session_id: String) -> Result<PinListView, String> {
    off_main_thread(move || Ok(session_pinned::view(&session_id))).await
}

/// 钉入一条。`origin` = selection | message | manual；`origin_message_id` =
/// 「会话号 + 消息下标」（判重依据）。临时会话号 → `PIN_TRANSIENT:`，重复 →
/// `PIN_DUPLICATE:`，空内容 → `PIN_EMPTY:`。
#[tauri::command]
pub(crate) async fn memory_pin_add(
    session_id: String,
    summary: Option<String>,
    content: String,
    origin_message_id: Option<String>,
    origin: String,
) -> Result<PinAddResult, String> {
    off_main_thread(move || {
        session_pinned::add(
            &session_id,
            summary.as_deref().unwrap_or_default(),
            &content,
            origin_message_id.as_deref(),
            &origin,
        )
    })
    .await
}

/// 就地编辑一条（摘要 / 内容至少给一项）。返回与「加入」同形的结果（预算判定
/// 一起给页面）。
#[tauri::command]
pub(crate) async fn memory_pin_update(
    session_id: String,
    id: String,
    summary: Option<String>,
    content: Option<String>,
) -> Result<PinAddResult, String> {
    off_main_thread(move || {
        let updated =
            session_pinned::update(&session_id, &id, summary.as_deref(), content.as_deref())?;
        Ok(session_pinned::add_result(&session_id, updated))
    })
    .await
}

/// 移除一条，返回移除后的清单视图。
#[tauri::command]
pub(crate) async fn memory_pin_remove(
    session_id: String,
    id: String,
) -> Result<PinListView, String> {
    off_main_thread(move || {
        session_pinned::remove(&session_id, &id)?;
        Ok(session_pinned::view(&session_id))
    })
    .await
}

/// 「转为项目记忆」的结果：项目层新增的记忆条目 + 移除后的钉住清单。
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct PinToProjectResult {
    pub pinned: PinListView,
    pub memory: MemoryEntry,
}

/// 由摘要派生一个合法的记忆文件名：取首行，非法字符与控制字符换成空格，截到
/// 48 字符；净化后为空或是保留名 → 兜底成普通名字。恒返回通过
/// `validate_file_name` 的名字。
fn file_name_from_summary(summary: &str) -> Result<String, String> {
    /// 文件名主体上限（字符）：留出 `-2`、`-3` 这类后缀的余量。
    const NAME_MAX_CHARS: usize = 48;
    /// 摘要净化后为空时的名字。
    const FALLBACK_STEM: &str = "钉住内容";
    /// 净化后仍是保留名（overview / instructions / 设备名）时加的前缀。
    const RESERVED_PREFIX: &str = "记忆-";

    let cleaned: String = summary
        .lines()
        .next()
        .unwrap_or_default()
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => ' ',
            c if c.is_control() => ' ',
            c => c,
        })
        .collect();
    let mut stem: String = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if stem.chars().count() > NAME_MAX_CHARS {
        stem = stem.chars().take(NAME_MAX_CHARS).collect();
    }
    let stem = stem.trim_matches(['.', ' ']).to_string();
    let stem = if stem.is_empty() {
        FALLBACK_STEM.to_string()
    } else {
        stem
    };
    match memory_files::validate_file_name(&stem) {
        Ok(name) => Ok(name),
        Err(_) => memory_files::validate_file_name(&format!("{RESERVED_PREFIX}{stem}")),
    }
}

/// 摘要 → 该层里还不存在的文件名：撞名就加 `-2`、`-3`…（与该层现有条目比，
/// 含只有概览行的失效条目——不让新文件顶掉别人那一行）。
fn unique_file_name(layer: &MemoryLayer, summary: &str) -> Result<String, String> {
    let base = file_name_from_summary(summary)?;
    let existing: Vec<String> = memory_files::list(layer)?
        .into_iter()
        .map(|entry| entry.file)
        .collect();
    let taken = |name: &str| existing.iter().any(|file| file.eq_ignore_ascii_case(name));
    if !taken(&base) {
        return Ok(base);
    }
    let stem = base
        .strip_suffix(".md")
        .unwrap_or_default()
        .trim_end()
        .to_string();
    for n in 2..1000 {
        let candidate = memory_files::validate_file_name(&format!("{stem}-{n}"))?;
        if !taken(&candidate) {
            return Ok(candidate);
        }
    }
    Err("同名记忆太多，找不到可用的文件名".to_string())
}

fn pin_to_project_impl(
    session_id: String,
    id: String,
    project_path: String,
) -> Result<PinToProjectResult, String> {
    let item = session_pinned::list(&session_id)
        .into_iter()
        .find(|item| item.id == id)
        .ok_or_else(|| "找不到这条钉住内容".to_string())?;
    let layer = layer_of(MemoryScope::Project, Some(&project_path))?;
    let file = unique_file_name(&layer, &item.summary)?;
    // 先写记忆、后删钉住：写失败时钉住条目原样留着，可以重试。
    let memory = memory_files::add(
        &layer,
        &memory_files::AddRequest {
            file,
            summary: item.summary.clone(),
            tags: Vec::new(),
            content: item.content.clone(),
            source: "conversation_upgrade".to_string(),
            origin_session_id: Some(session_id.clone()),
            origin_message_id: item.origin_message_id.clone(),
            force: false,
        },
    )?;
    session_pinned::remove(&session_id, &id)?;
    Ok(PinToProjectResult {
        pinned: session_pinned::view(&session_id),
        memory,
    })
}

/// 会话钉住 → 项目记忆（单向升级桥）：写主题文件 + 概览行（来源
/// conversation_upgrade，溯源沿用钉住条目的），再移除钉住条目。
#[tauri::command]
pub(crate) async fn memory_pin_to_project(
    session_id: String,
    id: String,
    project_path: String,
) -> Result<PinToProjectResult, String> {
    off_main_thread(move || pin_to_project_impl(session_id, id, project_path)).await
}

// ---------------------------------------------------------------------------
// 会话头徽标数据
// ---------------------------------------------------------------------------

/// 两层的记忆条数（只数有文件的条目，失效行不计）。`project_path` 为空 → 不数
/// 项目层（当前没有项目语境）。
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct MemoryCounts {
    pub global: usize,
    pub project: usize,
}

fn counts_impl(project_path: Option<String>) -> Result<MemoryCounts, String> {
    let count = |layer: &MemoryLayer| {
        memory_files::list(layer).map(|entries| entries.iter().filter(|e| !e.missing_file).count())
    };
    let global = count(&MemoryLayer::global())?;
    let project = match project_path.filter(|p| !p.trim().is_empty()) {
        Some(path) => count(&layer_of(MemoryScope::Project, Some(&path))?)?,
        None => 0,
    };
    Ok(MemoryCounts { global, project })
}

/// 一条带层别的记忆条目（会话头记忆徽标下拉用）。
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct MemoryHead {
    pub scope: MemoryScope,
    pub entry: MemoryEntry,
}

fn heads_impl(project_path: Option<String>, limit: usize) -> Result<Vec<MemoryHead>, String> {
    let mut heads: Vec<MemoryHead> = Vec::new();
    let global = MemoryLayer::global();
    let project = match project_path.filter(|p| !p.trim().is_empty()) {
        Some(path) => Some(layer_of(MemoryScope::Project, Some(&path))?),
        None => None,
    };
    // 全局在前、项目在后，两层合计不超过 limit 条。
    for (scope, layer) in [(MemoryScope::Global, global)].into_iter().chain(
        project
            .into_iter()
            .map(|layer| (MemoryScope::Project, layer)),
    ) {
        let remaining = limit.saturating_sub(heads.len());
        if remaining == 0 {
            break;
        }
        heads.extend(
            memory_files::list(&layer)?
                .into_iter()
                .filter(|entry| !entry.missing_file)
                .take(remaining)
                .map(|entry| MemoryHead { scope, entry }),
        );
    }
    Ok(heads)
}

#[tauri::command]
pub(crate) async fn memory_counts(project_path: Option<String>) -> Result<MemoryCounts, String> {
    off_main_thread(move || counts_impl(project_path)).await
}

/// 一个项目的记忆条数（只数主题文件；记忆页「项目记忆」分区的项目清单用，
/// v0.10.0 公司实测反馈轮第 2 条）。字段名用下划线（界面 `types.ts`）。
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct ProjectMemoryCount {
    pub path: String,
    pub count: usize,
}

/// 问一批项目各有几条记忆。项目清单由界面给（它手里有扫描结果；这里不再扫一遍——
/// 扫描要探每家智能体，冷启动十几秒）。某个项目的目录读不了按 0 算，不让一个坏目录拖垮清单。
#[tauri::command]
pub(crate) async fn memory_project_counts(
    project_paths: Vec<String>,
) -> Result<Vec<ProjectMemoryCount>, String> {
    off_main_thread(move || Ok(project_counts(project_paths))).await
}

#[tauri::command]
pub(crate) async fn memory_heads(
    project_path: Option<String>,
    limit: usize,
) -> Result<Vec<MemoryHead>, String> {
    off_main_thread(move || heads_impl(project_path, limit)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_memory_counts_only_list_topic_files_and_tolerate_bad_dirs() {
        let dir = tempfile::tempdir().unwrap();
        let with_memory = dir.path().join("has");
        let without = dir.path().join("none");
        let mem_dir = with_memory.join(".jishu-hub").join("memory");
        std::fs::create_dir_all(&mem_dir).unwrap();
        std::fs::write(mem_dir.join("deploy.md"), "---\nsummary: s\n---\nbody\n").unwrap();
        std::fs::write(mem_dir.join("overview.md"), "# 记忆概览\n").unwrap();
        std::fs::write(mem_dir.join("instructions.md"), "x\n").unwrap();
        let paths = vec![
            with_memory.to_string_lossy().into_owned(),
            without.to_string_lossy().into_owned(),
        ];
        let out = project_counts(paths.clone());
        assert_eq!(
            out,
            vec![
                ProjectMemoryCount {
                    path: paths[0].clone(),
                    count: 1
                },
                ProjectMemoryCount {
                    path: paths[1].clone(),
                    count: 0
                },
            ],
            "只有主题文件算数（概览 / 指令正文不算）；没有记忆目录的项目是 0"
        );
        // 回给界面的字段名用下划线。
        let wire = serde_json::to_value(&out[0]).unwrap();
        assert_eq!(wire["path"], serde_json::json!(paths[0]));
        assert_eq!(wire["count"], serde_json::json!(1));
        let bad = project_counts(vec![String::new()]);
        assert_eq!(bad[0].count, 0, "空路径不报错");
    }

    /// 测试隔离（与 session_models 同模式）：持进程级 env 锁 + 把 JISHU_HUB_HOME
    /// 指到一次性临时目录；guard 析构时恢复原值。字段顺序即析构顺序。
    struct HubHome {
        _dir: tempfile::TempDir,
        prev: Option<std::ffi::OsString>,
        _lock: std::sync::MutexGuard<'static, ()>,
    }

    impl HubHome {
        fn new() -> Self {
            let lock = crate::agent::manifest::env_test_lock()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let dir = tempfile::tempdir().unwrap();
            let prev = std::env::var_os("JISHU_HUB_HOME");
            std::env::set_var("JISHU_HUB_HOME", dir.path());
            HubHome {
                _dir: dir,
                prev,
                _lock: lock,
            }
        }
    }

    impl Drop for HubHome {
        fn drop(&mut self) {
            match &self.prev {
                Some(v) => std::env::set_var("JISHU_HUB_HOME", v),
                None => std::env::remove_var("JISHU_HUB_HOME"),
            }
        }
    }

    fn files(entries: &[crate::memory_files::MemoryEntry]) -> Vec<String> {
        entries.iter().map(|e| e.file.clone()).collect()
    }

    #[test]
    fn file_name_from_summary_sanitizes_and_falls_back() {
        // 补后缀、去首尾空白、非法字符换空格
        assert_eq!(
            file_name_from_summary("端口 48080").unwrap(),
            "端口 48080.md"
        );
        assert_eq!(
            file_name_from_summary("  a/b:c*d?e\"f<g>h|i\\j ").unwrap(),
            "a b c d e f g h i j.md"
        );
        assert_eq!(
            file_name_from_summary("第一行\n第二行").unwrap(),
            "第一行.md"
        );
        // 全是非法字符 / 空 → 兜底
        assert_eq!(file_name_from_summary("///").unwrap(), "钉住内容.md");
        assert_eq!(file_name_from_summary("   \n").unwrap(), "钉住内容.md");
        assert_eq!(file_name_from_summary("").unwrap(), "钉住内容.md");
        // 保留名 / 设备名：加前缀成普通名字
        assert_eq!(
            file_name_from_summary("overview").unwrap(),
            "记忆-overview.md"
        );
        assert_eq!(file_name_from_summary("CON").unwrap(), "记忆-CON.md");
        assert_eq!(file_name_from_summary(".隐藏").unwrap(), "隐藏.md");
        // 超长截到 48 字符
        let long = "字".repeat(80);
        let name = file_name_from_summary(&long).unwrap();
        assert_eq!(name.chars().count(), 48 + 3);
        assert!(name.ends_with(".md"));
        // 控制字符也换成空格（与其他非法字符同一规则）
        assert_eq!(
            file_name_from_summary("a\u{1}b\u{7f}c").unwrap(),
            "a b c.md"
        );
    }

    /// 撞名加 -2、-3：与该层现有条目比（含只有概览行的失效条目）。
    #[test]
    fn unique_file_name_appends_suffix_on_clash() {
        let _home = HubHome::new();
        let project = tempfile::tempdir().unwrap();
        let layer = MemoryLayer::project(project.path());
        assert_eq!(unique_file_name(&layer, "部署流程").unwrap(), "部署流程.md");
        add_impl(
            MemoryScope::Project,
            Some(project.path().to_string_lossy().to_string()),
            "部署流程.md".into(),
            "NSIS 打包".into(),
            Vec::new(),
            "正文".into(),
            "manual".into(),
            false,
        )
        .unwrap();
        // 大小写不同也算撞名
        add_impl(
            MemoryScope::Project,
            Some(project.path().to_string_lossy().to_string()),
            "deploy.md".into(),
            "一".into(),
            Vec::new(),
            "正文".into(),
            "manual".into(),
            false,
        )
        .unwrap();
        // 大小写不同也算撞名；新名字保留摘要原本的大小写
        assert_eq!(
            unique_file_name(&layer, "部署流程").unwrap(),
            "部署流程-2.md"
        );
        assert_eq!(unique_file_name(&layer, "DEPLOY").unwrap(), "DEPLOY-2.md");
        // 概览里只剩行（文件被删）的名字也不去顶
        std::fs::remove_file(layer.root().unwrap().join("deploy.md")).unwrap();
        assert_eq!(unique_file_name(&layer, "deploy").unwrap(), "deploy-2.md");
    }

    /// 钉住转项目记忆：文件名取自摘要、来源 conversation_upgrade、溯源沿用钉住条目
    /// 的来源消息；钉住条目随即移除。
    #[test]
    fn pin_to_project_writes_memory_and_removes_pin() {
        let _home = HubHome::new();
        let project = tempfile::tempdir().unwrap();
        let path = project.path().to_string_lossy().to_string();
        let item = session_pinned::add(
            "s1",
            "端口是 48080",
            "端口是 48080，不是 8080",
            Some("s1#42"),
            "selection",
        )
        .unwrap()
        .item;
        // 同名记忆已在 → 不覆盖，另起 -2
        add_impl(
            MemoryScope::Project,
            Some(path.clone()),
            "端口是 48080.md".into(),
            "已有的".into(),
            Vec::new(),
            "旧正文".into(),
            "manual".into(),
            false,
        )
        .unwrap();

        let result = pin_to_project_impl("s1".into(), item.id.clone(), path.clone()).unwrap();
        assert_eq!(result.memory.file, "端口是 48080-2.md");
        assert_eq!(result.memory.summary, "端口是 48080");
        assert_eq!(result.memory.meta.source, "conversation_upgrade");
        assert_eq!(
            (
                result.memory.meta.origin_session_id.as_deref(),
                result.memory.meta.origin_message_id.as_deref(),
                result.memory.meta.scope.as_str(),
            ),
            (Some("s1"), Some("s1#42"), "project")
        );
        assert!(!result.memory.missing_row);
        assert_eq!(
            memory_files::read(
                &layer_of(MemoryScope::Project, Some(&path)).unwrap(),
                &result.memory.file
            )
            .unwrap()
            .content,
            "端口是 48080，不是 8080"
        );
        assert!(result.pinned.items.is_empty() && result.pinned.count == 0);
        assert!(session_pinned::list("s1").is_empty());
        let entries = list_impl(MemoryScope::Project, Some(path.clone())).unwrap();
        assert_eq!(files(&entries), ["端口是 48080-2.md", "端口是 48080.md"]);
        // 概览行跟着写上了
        assert!(entries.iter().all(|e| !e.missing_row));
        // 再转一次：条目已不在 → 人话报错
        let err = pin_to_project_impl("s1".into(), item.id, path).unwrap_err();
        assert_eq!(err, "找不到这条钉住内容");
    }

    /// 层定位：全局层不看项目路径；项目层空路径落到默认空间（E2 兜底）。
    #[test]
    fn layer_of_resolves_scope_and_default_workspace() {
        let _home = HubHome::new();
        assert_eq!(
            layer_of(MemoryScope::Global, Some("D:/wherever")).unwrap(),
            MemoryLayer::global()
        );
        assert_eq!(
            layer_of(MemoryScope::Global, None).unwrap(),
            MemoryLayer::global()
        );
        let layer = layer_of(MemoryScope::Project, None).unwrap();
        assert_eq!(layer.scope, MemoryScope::Project);
        assert_eq!(
            layer.root().unwrap(),
            crate::agent::manifest::hub_home()
                .join("JishuProjects")
                .join(".jishu-hub")
                .join("memory")
        );
        let layer = layer_of(MemoryScope::Project, Some("  ")).unwrap();
        assert_eq!(layer.scope, MemoryScope::Project);
    }

    /// 条数只数有文件的条目；头条全局在前、项目在后、合计不超上限；空项目路径
    /// = 没有项目语境。
    #[test]
    fn counts_and_heads_merge_two_layers() {
        let _home = HubHome::new();
        let project = tempfile::tempdir().unwrap();
        let path = project.path().to_string_lossy().to_string();
        for (scope, scope_path, file, summary) in [
            (MemoryScope::Global, None, "g1.md", "全一"),
            (MemoryScope::Global, None, "g2.md", "全二"),
            (MemoryScope::Project, Some(path.clone()), "p1.md", "项一"),
        ] {
            add_impl(
                scope,
                scope_path,
                file.into(),
                summary.into(),
                Vec::new(),
                "正文".into(),
                "manual".into(),
                false,
            )
            .unwrap();
        }
        // 只有概览行的失效条目不计入条数、不进头条
        add_impl(
            MemoryScope::Global,
            None,
            "stale.md".into(),
            "失效".into(),
            Vec::new(),
            "正文".into(),
            "manual".into(),
            false,
        )
        .unwrap();
        std::fs::remove_file(MemoryLayer::global().root().unwrap().join("stale.md")).unwrap();

        assert_eq!(
            counts_impl(Some(path.clone())).unwrap(),
            MemoryCounts {
                global: 2,
                project: 1
            }
        );
        assert_eq!(
            counts_impl(None).unwrap(),
            MemoryCounts {
                global: 2,
                project: 0
            }
        );
        assert_eq!(
            counts_impl(Some("   ".into())).unwrap(),
            MemoryCounts {
                global: 2,
                project: 0
            }
        );
        let heads = heads_impl(Some(path.clone()), 5).unwrap();
        assert_eq!(
            heads
                .iter()
                .map(|h| (h.scope, h.entry.file.as_str()))
                .collect::<Vec<_>>(),
            [
                (MemoryScope::Global, "g1.md"),
                (MemoryScope::Global, "g2.md"),
                (MemoryScope::Project, "p1.md"),
            ]
        );
        let heads = heads_impl(Some(path.clone()), 2).unwrap();
        assert_eq!(heads.len(), 2);
        assert!(heads.iter().all(|h| h.scope == MemoryScope::Global));
        assert!(heads_impl(None, 5).unwrap().len() == 2);
        assert!(heads_impl(Some(path), 0).unwrap().is_empty());
    }
}
