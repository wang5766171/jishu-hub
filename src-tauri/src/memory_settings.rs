//! 记忆机制设置、注入记录与全局指令（v0.10.0 需求1：记忆与指令体系）。
//!
//! 三份数据，均落 hub 数据根目录（路径经 manifest::hub_home，JISHU_HUB_HOME
//! 可覆盖，测试隔离同源；不进 `state.json`——其读写函数写死 `~/.jishu-hub`、
//! 无测试重定向，实施细化 M-f）：
//! - `memory-settings.json`：`{ "settings": {…}, "inject_log": […] }`——机制
//!   设置（注入时机 / 阈值 / 钉住 token 预算 / 指令总开关）+ 注入记录（最近
//!   20 条，新在前）。注入记录带块内记忆条目清单：「agent 没引用记忆」时可
//!   归因到没注入还是没读取（验收 26）。
//! - `<hub_home>/memory/instructions.md`：全局指令正文（纯文本、无 frontmatter；
//!   保留名，不进记忆列表与 `memo list`）。
//! - `<hub_home>/memory/instructions.history.json`：指令历史版本
//!   `[InstructionVersion]`（最近 5 版，新在前）。只存**被替换下来的旧版**，
//!   当前版以正文文件为准。
//!
//! - `<hub_home>/memory-inject-trace.json`：`{ "sessions": { "会话号": […] } }`
//!   ——按会话存的注入追踪（v0.10.3 需求12，确认54）：每会话一串、新在前、
//!   每会话最多 200 条，是「对话记忆」面板「记忆追踪」块与「按会话查」命令
//!   （`memory_inject_trace_get`）的数据源。旧的全局 20 条**不迁**、照旧写在
//!   `memory-settings.json`（设置页那张全局表不受影响）；临时会话号
//!   （`pending-` / `new_session_`）的追踪与 memory_inject 的注入状态同一套
//!   语义——不落盘、由进程内暂存区承接，会话号解析时整体搬到真实号下落盘。
//!
//! 语义：设置文件缺失 / 损坏 / 取值越界 → 默认值（不崩溃）；`update_settings`
//! 对越界取值**报错不夹取**；全部写入原子（temp + rename）；读-改-写经进程内
//! 互斥量串行（中毒强制恢复）。
//!
//! token 估算（M-m）也在这里：中日韩字符 1 字 ≈ 1 token，其余 4 字符 ≈ 1 token
//! （向上取整）——钉住预算与「单条超 8000」的判定都按它。

use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};

use crate::agent::command_config::is_transient_session_id;
use crate::memory_files::MemoryLayer;

/// 注入时机取值：仅首轮。
pub const MODE_FIRST_ONLY: &str = "first_only";
/// 注入时机取值：首轮 + 水位过线补发 + 压缩后补发（默认）。
pub const MODE_THRESHOLD: &str = "threshold";
/// 注入阈值可取范围（百分比，含两端）。
pub const MIN_INJECT_THRESHOLD_PERCENT: u32 = 10;
pub const MAX_INJECT_THRESHOLD_PERCENT: u32 = 70;
/// 注入记录保留条数（全局一张表，设置页「注入记录」用）。
pub const INJECT_LOG_CAP: usize = 20;
/// 按会话存的注入追踪：每个会话留最近 200 条（v0.10.3 需求12，确认54）。
pub const INJECT_TRACE_CAP_PER_SESSION: usize = 200;
/// 指令历史保留版本数。
pub const INSTRUCTION_HISTORY_KEEP: usize = 5;

const SETTINGS_FILE: &str = "memory-settings.json";
const TRACE_FILE: &str = "memory-inject-trace.json";
const INSTRUCTIONS_FILE: &str = "instructions.md";
const INSTRUCTIONS_HISTORY_FILE: &str = "instructions.history.json";

// ---------------------------------------------------------------------------
// 机制设置与注入记录
// ---------------------------------------------------------------------------

/// 机制设置。`inject_threshold_percent` 取值 10–70：调小补发更频繁（记忆更
/// 新鲜、token 更多），调大更省（新鲜度窗口收窄，70→90 仍有 20% 兜底）。
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(default)]
pub struct MemorySettings {
    /// `"first_only"` | `"threshold"`。
    pub inject_mode: String,
    pub inject_threshold_percent: u32,
    /// 会话钉住（对话记忆）的 token 预算，宽松档；超出只警告不阻断。
    pub pinned_budget_tokens: u32,
    /// 指令总开关：关闭 = 注入块不含「用户指令」段。
    pub instructions_enabled: bool,
}

impl Default for MemorySettings {
    fn default() -> Self {
        MemorySettings {
            inject_mode: MODE_THRESHOLD.to_string(),
            inject_threshold_percent: 50,
            pinned_budget_tokens: 4000,
            instructions_enabled: true,
        }
    }
}

impl MemorySettings {
    /// 取值校验：时机必须是两个合法值之一，阈值必须在 10–70（含两端）。
    pub fn validate(&self) -> Result<(), String> {
        if self.inject_mode != MODE_FIRST_ONLY && self.inject_mode != MODE_THRESHOLD {
            return Err(format!(
                "注入时机取值非法：{}（应为 {MODE_FIRST_ONLY} 或 {MODE_THRESHOLD}）",
                self.inject_mode
            ));
        }
        if !(MIN_INJECT_THRESHOLD_PERCENT..=MAX_INJECT_THRESHOLD_PERCENT)
            .contains(&self.inject_threshold_percent)
        {
            return Err(format!(
                "注入阈值须在 {MIN_INJECT_THRESHOLD_PERCENT}–{MAX_INJECT_THRESHOLD_PERCENT} 之间，当前为 {}",
                self.inject_threshold_percent
            ));
        }
        Ok(())
    }

    pub fn is_threshold_mode(&self) -> bool {
        self.inject_mode == MODE_THRESHOLD
    }
}

/// 一条注入记录（每次向某会话注入记忆引导块时记一条）。
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct InjectLogEntry {
    pub at: i64,
    pub session_id: String,
    pub agent_id: String,
    /// `first` | `threshold` | `post_compaction` | `incremental`（主会话记忆集合里新加入了项目，批次03）。
    pub timing: String,
    /// 注入时的上下文水位；智能体没有用量数据时为 None。
    pub water_percent: Option<u32>,
    /// `usage` | `unavailable`（水位源不可用——非内置智能体降级为仅首轮）。
    pub water_source: String,
    pub block_chars: usize,
    /// 块内记忆条目：`全局 · 文件名 · 摘要` / `项目 · 文件名 · 摘要`。
    pub entries: Vec<String>,
    pub instructions_chars: usize,
    pub pinned_count: usize,
    /// 注入时的项目根路径（v0.10.3 需求12：设置页「点一下进那个会话」的跳转
    /// 依据）。旧记录没有这个字段，缺省 None——旧行只显示、跳不动。
    #[serde(default)]
    pub project_path: Option<String>,
    /// 记忆的项目层实际取自哪个项目（v0.10.3 需求12 批次02 反馈）：只在它与 `project_path`
    /// 不同时写——主会话跑在分派者目录里、那一层永远空着，改按任务的项目取；普通会话与旧记录
    /// 缺省 None。`project_path` 仍是会话自己的项目（跳转依据不换）。
    #[serde(default)]
    pub memory_project_path: Option<String>,
    /// 这一笔记忆引导块带了的全部项目层（v0.10.3 需求12 批次03：主会话的记忆集合里 carried 的那几个，
    /// 按顺序）：首轮 / 过线 / 压缩后是全集合，新项目加入后的那一句只是新加入的几个；普通会话与旧记录
    /// 为空。面板展开据此显示「记忆取自 A、B」。
    #[serde(default)]
    pub memory_projects: Vec<String>,
    /// 带法（同上）：`full` = 全集合、`incremental` = 只补新加入的项目（取值单源 `memory_inject::MEMORY_MODE_*`）；
    /// 普通会话与旧记录为 None。
    #[serde(default)]
    pub memory_mode: Option<String>,
}

/// `memory-settings.json` 的文件形态。
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(default)]
pub struct MemorySettingsFile {
    pub settings: MemorySettings,
    /// 新在前，最多 [`INJECT_LOG_CAP`] 条。
    pub inject_log: Vec<InjectLogEntry>,
}

/// `memory-inject-trace.json` 的文件形态：会话号 → 该会话的注入记录（新在前，
/// 每会话最多 [`INJECT_TRACE_CAP_PER_SESSION`] 条）。临时会话号不落盘（见模块头）。
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(default)]
pub struct InjectTraceFile {
    pub sessions: std::collections::BTreeMap<String, Vec<InjectLogEntry>>,
}

/// 设置文件的落盘位置 `<hub_home>/memory-settings.json`。导入导出
/// （memory_files::import_export）按同一位置读写——路径只在这里定一次。
pub fn settings_path() -> PathBuf {
    crate::agent::manifest::hub_home().join(SETTINGS_FILE)
}

/// 按会话存的注入追踪的落盘位置 `<hub_home>/memory-inject-trace.json`。
fn trace_path() -> PathBuf {
    crate::agent::manifest::hub_home().join(TRACE_FILE)
}

/// 临时会话号的追踪暂存区（不落盘，防草稿会话的占位键在文件里堆积；与
/// memory_inject 的注入状态暂存区同一套语义）。调用方须已持 `write_lock`
/// （锁序恒为 write_lock → 暂存区）。
fn transient_traces() -> MutexGuard<'static, std::collections::HashMap<String, Vec<InjectLogEntry>>>
{
    static OVERLAY: OnceLock<Mutex<std::collections::HashMap<String, Vec<InjectLogEntry>>>> =
        OnceLock::new();
    OVERLAY
        .get_or_init(|| Mutex::new(std::collections::HashMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

/// 设置文件的读-改-写互斥：整文件重写，两个会话并发改设置 / 记录注入会互相
/// 覆盖（与 session-models.json 同款）。中毒强制恢复。
fn write_lock() -> MutexGuard<'static, ()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn file_mtime_ms(path: &Path) -> Option<i64> {
    let modified = std::fs::metadata(path).ok()?.modified().ok()?;
    modified
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|d| d.as_millis() as i64)
}

/// 读设置文件。文件不存在 / 损坏 / 取值越界 → 默认值（越界时注入记录照常
/// 保留——记录是事实，设置才是错的）。本函数实际不会返回 Err，保留 Result
/// 是为了让调用方按统一的错误通道写。
pub fn load() -> Result<MemorySettingsFile, String> {
    let text = match std::fs::read_to_string(settings_path()) {
        Ok(text) => text,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(MemorySettingsFile::default()),
        Err(e) => {
            log::warn!("[memory-settings] memory-settings.json 读不出来（{e}），回落默认值");
            return Ok(MemorySettingsFile::default());
        }
    };
    match serde_json::from_str::<MemorySettingsFile>(&text) {
        Ok(file) => {
            match file.settings.validate() {
                Ok(()) => Ok(file),
                Err(reason) => {
                    log::warn!("[memory-settings] memory-settings.json 设置越界（{reason}），设置回落默认值");
                    Ok(MemorySettingsFile {
                        settings: MemorySettings::default(),
                        inject_log: file.inject_log,
                    })
                }
            }
        }
        Err(e) => {
            log::warn!("[memory-settings] memory-settings.json 解析失败（{e}），回落默认值");
            Ok(MemorySettingsFile::default())
        }
    }
}

/// 写设置文件。取值越界 → Err（不写）；注入记录按上限截断后落盘。
pub fn save(file: &MemorySettingsFile) -> Result<(), String> {
    file.settings.validate()?;
    let path = settings_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建数据目录失败：{e}"))?;
    }
    let to_write = MemorySettingsFile {
        settings: file.settings.clone(),
        inject_log: file
            .inject_log
            .iter()
            .take(INJECT_LOG_CAP)
            .cloned()
            .collect(),
    };
    let text = serde_json::to_string_pretty(&to_write).map_err(|e| e.to_string())?;
    crate::util::atomic_write(&path, text.as_bytes())
        .map_err(|e| format!("写入 {SETTINGS_FILE} 失败：{e}"))
}

/// 读-改-写设置：`f` 在锁内改一份临时副本，校验不过则**不落盘**并返回原因。
pub fn update_settings(f: impl FnOnce(&mut MemorySettings)) -> Result<MemorySettings, String> {
    let _guard = write_lock();
    let mut file = load()?;
    f(&mut file.settings);
    file.settings.validate()?;
    save(&file)?;
    Ok(file.settings)
}

/// 记一条注入（插到最前，超出上限的旧记录丢弃）。
pub fn push_inject_log(entry: &InjectLogEntry) -> Result<(), String> {
    let _guard = write_lock();
    let mut file = load()?;
    file.inject_log.insert(0, entry.clone());
    file.inject_log.truncate(INJECT_LOG_CAP);
    save(&file)
}

/// 读按会话存的注入追踪。文件缺失 / 损坏 → 空表（记录是旁路数据，坏了不崩）。
fn trace_load() -> Result<InjectTraceFile, String> {
    let text = match std::fs::read_to_string(trace_path()) {
        Ok(text) => text,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(InjectTraceFile::default()),
        Err(e) => {
            log::warn!("[memory-settings] memory-inject-trace.json 读不出来（{e}），按空表处理");
            return Ok(InjectTraceFile::default());
        }
    };
    match serde_json::from_str::<InjectTraceFile>(&text) {
        Ok(file) => Ok(file),
        Err(e) => {
            log::warn!("[memory-settings] memory-inject-trace.json 解析失败（{e}），按空表处理");
            Ok(InjectTraceFile::default())
        }
    }
}

/// 写按会话存的注入追踪（整文件重写，原子写）。
fn trace_save(file: &InjectTraceFile) -> Result<(), String> {
    let path = trace_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建数据目录失败：{e}"))?;
    }
    let text = serde_json::to_string_pretty(file).map_err(|e| e.to_string())?;
    crate::util::atomic_write(&path, text.as_bytes())
        .map_err(|e| format!("写入 {TRACE_FILE} 失败：{e}"))
}

/// 记一条按会话存的注入追踪（插到该会话最前，超出 200 条的旧记录丢弃；
/// 确认54）。临时会话号只进暂存区不落盘，会话号解析时由
/// [`rename_session_trace`] 搬到真实号下。
pub fn push_inject_trace(entry: &InjectLogEntry) -> Result<(), String> {
    let _guard = write_lock();
    if is_transient_session_id(&entry.session_id) {
        let mut overlay = transient_traces();
        let list = overlay.entry(entry.session_id.clone()).or_default();
        list.insert(0, entry.clone());
        list.truncate(INJECT_TRACE_CAP_PER_SESSION);
        return Ok(());
    }
    let mut file = trace_load()?;
    let list = file.sessions.entry(entry.session_id.clone()).or_default();
    list.insert(0, entry.clone());
    list.truncate(INJECT_TRACE_CAP_PER_SESSION);
    trace_save(&file)
}

/// 按会话查注入记录（「对话记忆」面板「记忆追踪」块的数据源）：新在前，
/// 最多 [`INJECT_TRACE_CAP_PER_SESSION`] 条。临时号查暂存区，真实号查文件。
pub fn session_injections(session_id: &str) -> Result<Vec<InjectLogEntry>, String> {
    let _guard = write_lock();
    if session_id.trim().is_empty() {
        return Ok(Vec::new());
    }
    if is_transient_session_id(session_id) {
        return Ok(transient_traces()
            .get(session_id)
            .cloned()
            .unwrap_or_default());
    }
    Ok(trace_load()?
        .sessions
        .get(session_id)
        .cloned()
        .unwrap_or_default())
}

/// 迁移合并：把 `moved` 并入 `list`（按时间新→旧重排，截到上限）。
fn merge_trace_list(list: &mut Vec<InjectLogEntry>, moved: Vec<InjectLogEntry>) {
    list.extend(moved);
    list.sort_by_key(|e| std::cmp::Reverse(e.at));
    list.truncate(INJECT_TRACE_CAP_PER_SESSION);
}

/// 会话号迁移（临时号回改真实号；与 `memory_inject::migrate_session_state`
/// 同一挂载点，在 id 解析回调里调用）：临时号下的注入追踪搬到真实号下落盘；
/// 真实号已有记录时合并（按时间新→旧重排，截到上限）。`from == to` 或
/// `from` 无记录时无操作；失败只记日志（迁移是尽力而为，最坏结果是首轮那笔
/// 不在追踪里）。
pub fn rename_session_trace(from: &str, to: &str) {
    if from == to || from.trim().is_empty() || to.trim().is_empty() {
        return;
    }
    let result = (|| -> Result<(), String> {
        let _guard = write_lock();
        let moved = if is_transient_session_id(from) {
            transient_traces().remove(from).unwrap_or_default()
        } else {
            let mut file = trace_load()?;
            let list = file.sessions.remove(from).unwrap_or_default();
            if !list.is_empty() {
                trace_save(&file)?;
            }
            list
        };
        if moved.is_empty() {
            return Ok(());
        }
        if is_transient_session_id(to) {
            let mut overlay = transient_traces();
            merge_trace_list(overlay.entry(to.to_string()).or_default(), moved);
            return Ok(());
        }
        let mut file = trace_load()?;
        let mut list = file.sessions.remove(to).unwrap_or_default();
        merge_trace_list(&mut list, moved);
        file.sessions.insert(to.to_string(), list);
        trace_save(&file)
    })();
    if let Err(e) = result {
        log::warn!("[memory-settings] 注入追踪迁移失败 {from} → {to}：{e}");
    }
}

/// 会话删除时清对应键（生命周期跟会话走）。失败只记日志。
pub fn remove_session_trace(session_id: &str) {
    if session_id.trim().is_empty() {
        return;
    }
    let result = (|| -> Result<(), String> {
        let _guard = write_lock();
        if is_transient_session_id(session_id) {
            transient_traces().remove(session_id);
            return Ok(());
        }
        let mut file = trace_load()?;
        if file.sessions.remove(session_id).is_some() {
            trace_save(&file)?;
        }
        Ok(())
    })();
    if let Err(e) = result {
        log::warn!("[memory-settings] 清理会话注入追踪失败 {session_id}：{e}");
    }
}

// ---------------------------------------------------------------------------
// 全局指令正文与历史
// ---------------------------------------------------------------------------

/// 一版指令正文：保存时间、内容、字符数。
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct InstructionVersion {
    pub saved_at: i64,
    pub content: String,
    pub chars: usize,
}

fn instructions_path() -> Result<PathBuf, String> {
    Ok(MemoryLayer::global().root()?.join(INSTRUCTIONS_FILE))
}

fn instructions_history_path() -> Result<PathBuf, String> {
    Ok(MemoryLayer::global()
        .root()?
        .join(INSTRUCTIONS_HISTORY_FILE))
}

/// 当前指令正文；文件不存在 → 空串。
pub fn instruction_read() -> Result<String, String> {
    let path = instructions_path()?;
    match std::fs::read_to_string(&path) {
        Ok(text) => Ok(text.trim_end().to_string()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(format!("读取指令正文失败：{e}")),
    }
}

/// 保存指令正文（去掉尾部空白）。与当前内容相同 → 不写、不进历史；否则把
/// **被替换的旧版**压进历史（新在前，只留 5 版），再写新正文。先记历史后写
/// 正文：任一时刻旧版都在（要么是当前文件、要么在历史里），正文写失败时把
/// 刚压进去的那条撤回。
pub fn instruction_write(text: &str) -> Result<InstructionVersion, String> {
    let new = text.trim_end().to_string();
    let _guard = write_lock();
    let path = instructions_path()?;
    let existed = path.is_file();
    let current = instruction_read()?;
    if existed && current == new {
        return Ok(InstructionVersion {
            // 内容没变：保存时间仍是上一次的（取文件 mtime）。
            saved_at: file_mtime_ms(&path).unwrap_or_else(now_ms),
            chars: new.chars().count(),
            content: new,
        });
    }
    let mut pushed = false;
    if existed {
        let previous = InstructionVersion {
            saved_at: file_mtime_ms(&path).unwrap_or_else(now_ms),
            chars: current.chars().count(),
            content: current,
        };
        let mut history = instruction_history()?;
        history.insert(0, previous);
        history.truncate(INSTRUCTION_HISTORY_KEEP);
        write_history(&history)?;
        pushed = true;
    }
    if let Err(e) = write_instructions(&path, &new) {
        if pushed {
            if let Err(rollback) = withdraw_latest_history() {
                return Err(format!("{e}；且回滚历史未完成（{rollback}）"));
            }
        }
        return Err(e);
    }
    Ok(InstructionVersion {
        saved_at: now_ms(),
        chars: new.chars().count(),
        content: new,
    })
}

/// 历史版本（新在前）；文件不存在 / 损坏 → 空。
pub fn instruction_history() -> Result<Vec<InstructionVersion>, String> {
    let path = instructions_history_path()?;
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("读取指令历史失败：{e}")),
    };
    match serde_json::from_str(&text) {
        Ok(history) => Ok(history),
        Err(e) => {
            log::warn!("[memory-settings] instructions.history.json 解析失败（{e}），按空历史处理");
            Ok(Vec::new())
        }
    }
}

/// 回滚到历史第 `index` 版（0 = 最近一版）：该版成为当前正文，被顶下来的当前
/// 版压进历史，那一版从历史里移走。越界 → Err。
pub fn instruction_restore(index: usize) -> Result<InstructionVersion, String> {
    let _guard = write_lock();
    let mut history = instruction_history()?;
    if index >= history.len() {
        return Err(format!(
            "没有第 {} 版历史（现有 {} 版）",
            index + 1,
            history.len()
        ));
    }
    let target = history.remove(index);
    let path = instructions_path()?;
    let existed = path.is_file();
    let current = instruction_read()?;
    if existed {
        history.insert(
            0,
            InstructionVersion {
                saved_at: file_mtime_ms(&path).unwrap_or_else(now_ms),
                chars: current.chars().count(),
                content: current,
            },
        );
        history.truncate(INSTRUCTION_HISTORY_KEEP);
    }
    write_history(&history)?;
    let content = target.content.clone();
    if let Err(e) = write_instructions(&path, &content) {
        // 正文没换成历史版：把那一版放回历史原位，历史与正文重新自洽。
        let mut restored = history;
        restored.insert(index.min(restored.len()), target.clone());
        if let Err(rollback) = write_history(&restored) {
            return Err(format!("{e}；且回滚历史未完成（{rollback}）"));
        }
        return Err(e);
    }
    Ok(InstructionVersion {
        // 回滚也是一次保存：时间记现在。
        saved_at: now_ms(),
        chars: target.chars,
        content,
    })
}

fn write_instructions(path: &Path, content: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建记忆目录失败：{e}"))?;
    }
    crate::util::atomic_write(path, format!("{content}\n").as_bytes())
        .map_err(|e| format!("写入指令正文失败：{e}"))
}

fn write_history(history: &[InstructionVersion]) -> Result<(), String> {
    let path = instructions_history_path()?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建记忆目录失败：{e}"))?;
    }
    let text = serde_json::to_string_pretty(history).map_err(|e| e.to_string())?;
    crate::util::atomic_write(&path, text.as_bytes())
        .map_err(|e| format!("写入 {INSTRUCTIONS_HISTORY_FILE} 失败：{e}"))
}

/// 撤回刚压进历史的那一条（正文写失败时的回滚）。
fn withdraw_latest_history() -> Result<(), String> {
    let mut history = instruction_history()?;
    if !history.is_empty() {
        history.remove(0);
    }
    write_history(&history)
}

// ---------------------------------------------------------------------------
// token 估算（M-m）
// ---------------------------------------------------------------------------

/// 粗估 token：中日韩字符每个按 1 token，其余每 4 个字符按 1 token（向上取整）。
/// 空串为 0。只用于预算判定，不追求精确。
pub fn estimate_tokens(text: &str) -> u32 {
    let mut cjk: u64 = 0;
    let mut other: u64 = 0;
    for ch in text.chars() {
        if is_cjk(ch) {
            cjk += 1;
        } else {
            other += 1;
        }
    }
    u32::try_from(cjk + other.div_ceil(4)).unwrap_or(u32::MAX)
}

/// 中日韩文字：汉字（含扩展 A、兼容区）、假名、谚文，以及全角形与 CJK 标点。
fn is_cjk(ch: char) -> bool {
    matches!(
        u32::from(ch),
        0x1100..=0x11FF       // 谚文字母
        | 0x2E80..=0x2EFF     // CJK 部首补充
        | 0x3000..=0x303F     // CJK 标点
        | 0x3040..=0x309F     // 平假名
        | 0x30A0..=0x30FF     // 片假名
        | 0x3130..=0x318F     // 谚文兼容字母
        | 0x3400..=0x4DBF     // 汉字扩展 A
        | 0x4E00..=0x9FFF     // 汉字基本区
        | 0xAC00..=0xD7AF     // 谚文音节
        | 0xF900..=0xFAFF     // 汉字兼容区
        | 0xFE30..=0xFE4F     // CJK 兼容形式
        | 0xFF00..=0xFFEF     // 全角形
        | 0x20000..=0x2FA1F   // 汉字扩展 B 及以后
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 测试隔离（与 session_models 同模式）：持进程级 env 锁 + 把 JISHU_HUB_HOME
    /// 指到一次性临时目录；guard 析构时恢复原值，不把失效路径漏给别的测试。
    /// 字段顺序即析构顺序：先删临时目录、再恢复环境变量、最后才放锁。
    struct HubHome {
        _dir: tempfile::TempDir,
        prev: Option<std::ffi::OsString>,
        _lock: MutexGuard<'static, ()>,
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

    fn log_entry(at: i64) -> InjectLogEntry {
        InjectLogEntry {
            at,
            session_id: format!("s-{at}"),
            agent_id: "jishu-self".into(),
            timing: "first".into(),
            water_percent: None,
            water_source: "unavailable".into(),
            block_chars: 300,
            entries: vec!["全局 · 用户画像.md · 独立开发者".into()],
            instructions_chars: 0,
            pinned_count: 0,
            project_path: None,
            memory_project_path: None,
            memory_projects: Vec::new(),
            memory_mode: None,
        }
    }

    // ── 设置 ──

    #[test]
    fn load_defaults_when_missing_or_malformed() {
        let _home = HubHome::new();
        let file = load().unwrap();
        assert_eq!(file.settings, MemorySettings::default());
        assert_eq!(
            (
                file.settings.inject_mode.as_str(),
                file.settings.inject_threshold_percent,
                file.settings.pinned_budget_tokens,
                file.settings.instructions_enabled
            ),
            ("threshold", 50, 4000, true)
        );
        assert!(file.inject_log.is_empty());

        // 损坏 → 默认
        std::fs::write(settings_path(), "{ 这不是 json").unwrap();
        assert_eq!(load().unwrap(), MemorySettingsFile::default());

        // 取值越界 → 设置回落默认，注入记录照常保留
        std::fs::write(
            settings_path(),
            r#"{"settings":{"inject_mode":"threshold","inject_threshold_percent":95,"pinned_budget_tokens":100,"instructions_enabled":false},"inject_log":[]}"#,
        )
        .unwrap();
        let file = load().unwrap();
        assert_eq!(file.settings, MemorySettings::default());
        std::fs::write(
            settings_path(),
            r#"{"settings":{"inject_mode":"sometimes","inject_threshold_percent":50,"pinned_budget_tokens":4000,"instructions_enabled":true},"inject_log":[{"at":7,"session_id":"x","agent_id":"a","timing":"first","water_percent":null,"water_source":"unavailable","block_chars":1,"entries":[],"instructions_chars":0,"pinned_count":0}]}"#,
        )
        .unwrap();
        let file = load().unwrap();
        assert_eq!(file.settings, MemorySettings::default());
        assert_eq!(file.inject_log.len(), 1);
        assert_eq!(file.inject_log[0].at, 7);

        // 缺字段（将来新增的设置项）→ 该字段取默认，其余照读
        std::fs::write(
            settings_path(),
            r#"{"settings":{"inject_mode":"first_only"}}"#,
        )
        .unwrap();
        let file = load().unwrap();
        assert_eq!(file.settings.inject_mode, "first_only");
        assert_eq!(file.settings.inject_threshold_percent, 50);
    }

    #[test]
    fn update_settings_validates_ranges_without_clamping() {
        let _home = HubHome::new();
        let saved = update_settings(|s| {
            s.inject_threshold_percent = 10;
            s.pinned_budget_tokens = 2500;
            s.instructions_enabled = false;
        })
        .unwrap();
        assert_eq!(
            (saved.inject_threshold_percent, saved.pinned_budget_tokens),
            (10, 2500)
        );
        assert!(!saved.instructions_enabled);
        update_settings(|s| s.inject_threshold_percent = 70).unwrap();
        assert_eq!(load().unwrap().settings.inject_threshold_percent, 70);

        for bad in [9, 71, 0, 100, u32::MAX] {
            let err = update_settings(|s| s.inject_threshold_percent = bad).unwrap_err();
            assert!(err.contains("注入阈值"), "{bad} → {err}");
            assert_eq!(
                load().unwrap().settings.inject_threshold_percent,
                70,
                "越界不得落盘也不得夹取"
            );
        }
        let err = update_settings(|s| s.inject_mode = "sometimes".into()).unwrap_err();
        assert!(err.contains("注入时机"), "{err}");
        assert_eq!(load().unwrap().settings.inject_mode, "threshold");
        update_settings(|s| s.inject_mode = "first_only".into()).unwrap();
        assert!(load().unwrap().settings.is_threshold_mode() == false);
        assert!(MemorySettings::default().is_threshold_mode());
    }

    #[test]
    fn inject_log_capped_at_20_newest_first() {
        let _home = HubHome::new();
        for at in 0..25 {
            push_inject_log(&log_entry(at)).unwrap();
        }
        let log = load().unwrap().inject_log;
        assert_eq!(log.len(), INJECT_LOG_CAP);
        assert_eq!(log[0].at, 24, "新在前");
        assert_eq!(log[19].at, 5);
        assert!(log.windows(2).all(|w| w[0].at > w[1].at), "严格新→旧");
        // 设置与记录同住一个文件：改设置不丢记录
        update_settings(|s| s.inject_threshold_percent = 60).unwrap();
        let file = load().unwrap();
        assert_eq!(file.settings.inject_threshold_percent, 60);
        assert_eq!(file.inject_log.len(), INJECT_LOG_CAP);
        // JSON 形态：只有 settings 与 inject_log 两个键（不依赖键序）
        let raw: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(settings_path()).unwrap()).unwrap();
        let mut keys: Vec<String> = raw.as_object().unwrap().keys().cloned().collect();
        keys.sort();
        assert_eq!(keys, ["inject_log", "settings"]);
        assert_eq!(raw["inject_log"][0]["water_source"], "unavailable");
        assert_eq!(
            raw["inject_log"][0]["water_percent"],
            serde_json::Value::Null
        );
    }

    // ── 按会话存的注入追踪（v0.10.3 需求12，确认54）──

    #[test]
    fn inject_trace_per_session_cap_200_newest_first_and_isolated() {
        let _home = HubHome::new();
        // 两个会话各写一串：互不串、各自新在前。
        for at in 0..10 {
            let mut entry = log_entry(at);
            entry.session_id = "s1".into();
            push_inject_trace(&entry).unwrap();
        }
        for at in 10..20 {
            let mut entry = log_entry(at);
            entry.session_id = "s2".into();
            push_inject_trace(&entry).unwrap();
        }
        let s1 = session_injections("s1").unwrap();
        let s2 = session_injections("s2").unwrap();
        assert_eq!(s1.len(), 10);
        assert_eq!(s2.len(), 10, "两个会话互不串");
        assert_eq!(s1[0].at, 9, "新在前");
        assert_eq!(s1[9].at, 0);
        assert!(s1.windows(2).all(|w| w[0].at > w[1].at), "严格新→旧");
        assert_eq!(s2[0].at, 19);
        // 别的会号查不到、空号返回空。
        assert!(session_injections("s3").unwrap().is_empty());
        assert!(session_injections("  ").unwrap().is_empty());

        // 单会话上限 200：写满 205 条只留最近 200 笔。
        for at in 100..305 {
            let mut entry = log_entry(at);
            entry.session_id = "full".into();
            push_inject_trace(&entry).unwrap();
        }
        let full = session_injections("full").unwrap();
        assert_eq!(full.len(), INJECT_TRACE_CAP_PER_SESSION);
        assert_eq!(full[0].at, 304, "新在前");
        assert_eq!(full[199].at, 105, "最旧的被挤出");

        // 全局 20 条那张表不受追踪影响：另存一份、各走各的上限。
        for at in 0..25 {
            push_inject_log(&log_entry(at)).unwrap();
        }
        assert_eq!(load().unwrap().inject_log.len(), INJECT_LOG_CAP);
        assert_eq!(session_injections("s1").unwrap().len(), 10);
        // 文件形态：sessions 一个键；旧的全局文件里没有追踪数据（不迁）。
        let raw: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(trace_path()).unwrap()).unwrap();
        let keys: Vec<String> = raw.as_object().unwrap().keys().cloned().collect();
        assert_eq!(keys, ["sessions"]);
        assert_eq!(raw["sessions"]["s1"].as_array().unwrap().len(), 10);
        let old_raw: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(settings_path()).unwrap()).unwrap();
        assert!(
            old_raw.get("sessions").is_none(),
            "旧的全局表里没有按会话的键"
        );
    }

    #[test]
    fn inject_trace_transient_overlay_rename_and_merge() {
        let _home = HubHome::new();
        // 临时号只进暂存区不落盘；查得到。（用本用例专属的临时号：暂存区是
        // 进程级全局，别的用例留下的同键残留会串进来。）
        let mut first = log_entry(1);
        first.session_id = "pending-r12-a".into();
        first.project_path = Some("D:/work/app".into());
        push_inject_trace(&first).unwrap();
        assert!(!std::fs::exists(trace_path()).unwrap(), "临时号不落盘");
        assert_eq!(session_injections("pending-r12-a").unwrap().len(), 1);

        // 真实号先有一笔，临时号那笔迁移过来合并：按时间新→旧、不丢。
        let mut existing = log_entry(5);
        existing.session_id = "real-r12-1".into();
        push_inject_trace(&existing).unwrap();
        rename_session_trace("pending-r12-a", "real-r12-1");
        let merged = session_injections("real-r12-1").unwrap();
        assert_eq!(
            merged.iter().map(|e| e.at).collect::<Vec<_>>(),
            [5, 1],
            "合并后按时间新→旧"
        );
        assert!(
            session_injections("pending-r12-a").unwrap().is_empty(),
            "旧键清掉"
        );
        assert_eq!(merged[1].project_path.as_deref(), Some("D:/work/app"));
        // 迁移后落盘（重启还在）。
        assert!(std::fs::exists(trace_path()).unwrap());

        // 临时号 → 临时号（跨层迁移不存在，但语义上照搬）：不落盘（前面那步
        // 迁移已建了文件，这里验文件里不出现临时号键）。
        let mut second = log_entry(2);
        second.session_id = "new_session_r12-b".into();
        push_inject_trace(&second).unwrap();
        rename_session_trace("new_session_r12-b", "pending-r12-c");
        let raw: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(trace_path()).unwrap()).unwrap();
        assert!(
            raw["sessions"].get("pending-r12-c").is_none(),
            "临时号不落盘"
        );
        assert_eq!(session_injections("pending-r12-c").unwrap().len(), 1);

        // 无记录 / 自迁 / 空号：无操作不报错。
        rename_session_trace("never-seen-r12", "real-r12-2");
        rename_session_trace("real-r12-1", "real-r12-1");
        rename_session_trace(" ", "real-r12-2");
        assert_eq!(session_injections("real-r12-1").unwrap().len(), 2);
        assert!(session_injections("real-r12-2").unwrap().is_empty());
    }

    #[test]
    fn inject_trace_corrupt_file_treated_as_empty_and_recovers() {
        let _home = HubHome::new();
        std::fs::write(trace_path(), "{ 这不是 json").unwrap();
        assert!(session_injections("s1").unwrap().is_empty());
        // 损坏文件在下次写入时被正常重写。
        let mut entry = log_entry(1);
        entry.session_id = "s1".into();
        push_inject_trace(&entry).unwrap();
        assert_eq!(session_injections("s1").unwrap().len(), 1);
    }

    #[test]
    fn remove_session_trace_clears_key() {
        let _home = HubHome::new();
        let mut entry = log_entry(1);
        entry.session_id = "s-r12-del".into();
        push_inject_trace(&entry).unwrap();
        remove_session_trace("s-r12-del");
        assert!(session_injections("s-r12-del").unwrap().is_empty());
        // 临时号同样可清；空号无操作。
        let mut transient = log_entry(2);
        transient.session_id = "pending-r12-del".into();
        push_inject_trace(&transient).unwrap();
        remove_session_trace("pending-r12-del");
        assert!(session_injections("pending-r12-del").unwrap().is_empty());
        remove_session_trace(" ");
    }

    // ── 指令正文与历史 ──

    #[test]
    fn instruction_write_history_restore() {
        let _home = HubHome::new();
        assert_eq!(instruction_read().unwrap(), "");
        assert!(instruction_history().unwrap().is_empty());

        let v1 = instruction_write("第一条规则").unwrap();
        assert_eq!((v1.content.as_str(), v1.chars), ("第一条规则", 5));
        assert!(v1.saved_at > 0);
        assert_eq!(instruction_read().unwrap(), "第一条规则");
        assert!(
            instruction_history().unwrap().is_empty(),
            "首次保存没有旧版可记"
        );
        let path = instructions_path().unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "第一条规则\n");

        // 相同内容（仅尾部空白不同）→ 不写、不新增历史（文件 mtime 不变）
        let mtime_before = std::fs::metadata(&path).unwrap().modified().unwrap();
        let again = instruction_write("第一条规则  \n\n").unwrap();
        assert_eq!(again.content, "第一条规则");
        assert_eq!(
            std::fs::metadata(&path).unwrap().modified().unwrap(),
            mtime_before,
            "内容未变更不得重写文件"
        );
        assert!(instruction_history().unwrap().is_empty());

        // 连改五次：历史只留最近 5 版，新在前
        for n in 2..=6 {
            instruction_write(&format!("第 {n} 条规则")).unwrap();
        }
        assert_eq!(instruction_read().unwrap(), "第 6 条规则");
        let contents = |h: &[InstructionVersion]| -> Vec<String> {
            h.iter().map(|v| v.content.clone()).collect()
        };
        assert_eq!(
            contents(&instruction_history().unwrap()),
            [
                "第 5 条规则",
                "第 4 条规则",
                "第 3 条规则",
                "第 2 条规则",
                "第一条规则"
            ]
        );

        // 回滚到最近一版（index 0）：它成为当前，被顶下来的当前版进历史
        let restored = instruction_restore(0).unwrap();
        assert_eq!(restored.content, "第 5 条规则");
        assert!(restored.saved_at > 0);
        assert_eq!(instruction_read().unwrap(), "第 5 条规则");
        assert_eq!(
            contents(&instruction_history().unwrap()),
            [
                "第 6 条规则",
                "第 4 条规则",
                "第 3 条规则",
                "第 2 条规则",
                "第一条规则"
            ]
        );

        // 越界 → Err，现状不变
        assert!(instruction_restore(5)
            .unwrap_err()
            .contains("没有第 6 版历史"));
        assert_eq!(instruction_read().unwrap(), "第 5 条规则");

        // 回滚到最旧一版
        let restored = instruction_restore(4).unwrap();
        assert_eq!(
            (restored.content.as_str(), restored.chars),
            ("第一条规则", 5)
        );
        assert_eq!(instruction_read().unwrap(), "第一条规则");
        assert_eq!(
            contents(&instruction_history().unwrap()),
            [
                "第 5 条规则",
                "第 6 条规则",
                "第 4 条规则",
                "第 3 条规则",
                "第 2 条规则"
            ]
        );

        // 历史文件形态：数组，元素含 saved_at / content / chars
        let raw: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(instructions_history_path().unwrap()).unwrap(),
        )
        .unwrap();
        assert!(raw.is_array() && raw[0]["content"] == "第 5 条规则" && raw[0]["chars"] == 7);
    }

    #[test]
    fn instruction_corrupt_history_is_treated_as_empty() {
        let _home = HubHome::new();
        std::fs::create_dir_all(instructions_path().unwrap().parent().unwrap()).unwrap();
        std::fs::write(instructions_history_path().unwrap(), "not json").unwrap();
        assert!(instruction_history().unwrap().is_empty());
        // 没有可回滚的版本
        assert!(instruction_restore(0)
            .unwrap_err()
            .contains("没有第 1 版历史"));
        // 损坏的历史在下次保存时被正常重写
        instruction_write("新规则").unwrap();
        assert!(instruction_history().unwrap().is_empty());
    }

    // ── token 估算 ──

    #[test]
    fn estimate_tokens_cjk_vs_ascii() {
        assert_eq!(estimate_tokens(""), 0);
        assert_eq!(estimate_tokens("你好"), 2);
        assert_eq!(estimate_tokens("日本語テスト"), 6);
        assert_eq!(estimate_tokens("한국어"), 3);
        assert_eq!(estimate_tokens("，。"), 2); // CJK 标点
        assert_eq!(estimate_tokens("ａｂ"), 2); // 全角形
        assert_eq!(estimate_tokens("abcd"), 1);
        assert_eq!(estimate_tokens("abc"), 1); // 不足 4 个向上取整
        assert_eq!(estimate_tokens("a"), 1);
        assert_eq!(estimate_tokens("abcde"), 2);
        assert_eq!(estimate_tokens(&"a".repeat(299)), 75);
        assert_eq!(estimate_tokens(&"a".repeat(300)), 75);
        assert_eq!(estimate_tokens("你好abcd"), 3);
        assert_eq!(estimate_tokens("你好ab"), 3);
        assert_eq!(estimate_tokens("a".repeat(8001).as_str()), 2001);
        assert_eq!(estimate_tokens(&"字".repeat(8001)), 8001);
    }
}
