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

use crate::memory_files::MemoryLayer;

/// 注入时机取值：仅首轮。
pub const MODE_FIRST_ONLY: &str = "first_only";
/// 注入时机取值：首轮 + 水位过线补发 + 压缩后补发（默认）。
pub const MODE_THRESHOLD: &str = "threshold";
/// 注入阈值可取范围（百分比，含两端）。
pub const MIN_INJECT_THRESHOLD_PERCENT: u32 = 10;
pub const MAX_INJECT_THRESHOLD_PERCENT: u32 = 70;
/// 注入记录保留条数。
pub const INJECT_LOG_CAP: usize = 20;
/// 指令历史保留版本数。
pub const INSTRUCTION_HISTORY_KEEP: usize = 5;

const SETTINGS_FILE: &str = "memory-settings.json";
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
    /// `first` | `threshold` | `post_compaction`。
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
}

/// `memory-settings.json` 的文件形态。
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(default)]
pub struct MemorySettingsFile {
    pub settings: MemorySettings,
    /// 新在前，最多 [`INJECT_LOG_CAP`] 条。
    pub inject_log: Vec<InjectLogEntry>,
}

/// 设置文件的落盘位置 `<hub_home>/memory-settings.json`。导入导出
/// （memory_files::import_export）按同一位置读写——路径只在这里定一次。
pub fn settings_path() -> PathBuf {
    crate::agent::manifest::hub_home().join(SETTINGS_FILE)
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
