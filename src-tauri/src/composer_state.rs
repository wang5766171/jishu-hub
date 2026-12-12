//! 输入历史与未发送草稿（composer state）的存取。
//!
//! 这两样是用户亲手打的内容——换 WebView 数据目录、清浏览器缓存就没了，
//! 丢了找不回——所以按「记录类小状态」落 hub 数据目录的小 JSON 文件，
//! 不放浏览器本地存储（前端只剩一次性搬迁时对旧键的读取）。
//!
//! 存储：`<hub_home>/composer-state.json`（路径经 manifest::hub_home，
//! JISHU_HUB_HOME 可覆盖）
//! ```json
//! { "history": { "<project_key>": ["最新的一条", "更早的一条"] },
//!   "drafts":  { "<draft_key>": { "text": "…", "updated_at": 0 } } }
//! ```
//! 与 session-pinned.json 同构（hub 会话状态文件族先例）。语义：缺失 / 损坏 →
//! 空表；写入原子（temp + rename）+ 进程内互斥量串行（中毒强制恢复）。
//!
//! 键是前端给的不透明字符串：`project_key` 是项目的编码名；`draft_key` 是
//! `<项目>:<会话号或 new>`。
//!
//! 上限（超了按下面的口径丢弃，不算错误）：
//! - 历史：每个项目最多 100 条，去重（同一文本移到最前而不是重复入列），
//!   最新在前；去首尾空白后为空的文本不入列。
//! - 草稿：总数最多 500 条，超了丢 `updated_at` 最早的；文本为空串 = 删除
//!   该草稿（草稿文本不 trim——用户草稿里连续空白是内容）；**单条文本超过
//!   20 万字符的不存**（磁盘上保留原值不动，本次写入静默跳过并记日志）——
//!   上限防一条超大草稿把整份状态文件撑爆，正常输入远达不到。

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, OnceLock};

use serde::{Deserialize, Serialize};

const COMPOSER_FILE: &str = "composer-state.json";
/// 历史每项目上限（条）。
const HISTORY_LIMIT: usize = 100;
/// 草稿总数上限（条），超了丢 `updated_at` 最早的。
const DRAFT_LIMIT: usize = 500;
/// 单条草稿文本上限（字符数）：超过不存（磁盘原值不动）。
const DRAFT_TEXT_CHAR_LIMIT: usize = 200_000;

/// 一条未发送草稿。
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
struct DraftEntry {
    text: String,
    updated_at: i64,
}

/// 整份状态。BTreeMap 让键序固定，文件可 diff。
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq, Default)]
#[serde(default)]
struct ComposerState {
    history: BTreeMap<String, Vec<String>>,
    drafts: BTreeMap<String, DraftEntry>,
}

fn composer_path() -> PathBuf {
    crate::agent::manifest::hub_home().join(COMPOSER_FILE)
}

/// 读-改-写互斥（多线程命令并发写时防丢更新）。中毒强制恢复。
fn write_lock() -> MutexGuard<'static, ()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// 读整份；缺失 / 损坏 → 空表。
fn load_state() -> ComposerState {
    let Ok(text) = std::fs::read_to_string(composer_path()) else {
        return ComposerState::default();
    };
    serde_json::from_str(&text).unwrap_or_else(|e| {
        log::warn!("[composer-state] {COMPOSER_FILE} 解析失败（{e}），按空表处理");
        ComposerState::default()
    })
}

/// 写整份：空历史清单的键不落盘；目录不存在先建。
fn save_state(state: &ComposerState) -> Result<(), String> {
    let disk = ComposerState {
        history: state
            .history
            .iter()
            .filter(|(_, items)| !items.is_empty())
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect(),
        drafts: state.drafts.clone(),
    };
    let path = composer_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建数据目录失败：{e}"))?;
    }
    let text = serde_json::to_string_pretty(&disk).map_err(|e| e.to_string())?;
    crate::util::atomic_write(&path, text.as_bytes())
        .map_err(|e| format!("写入 {COMPOSER_FILE} 失败：{e}"))
}

/// 某项目的输入历史（最新在前）。项目无记录 / 文件缺失 / 损坏 → 空。
pub fn history_get(project_key: &str) -> Vec<String> {
    load_state()
        .history
        .get(project_key)
        .cloned()
        .unwrap_or_default()
}

/// 入列一条历史（前端已 trim；这里再兜一次底）。去重、最新在前、上限 100。
pub fn history_push(project_key: &str, text: &str) -> Result<(), String> {
    let value = text.trim();
    if project_key.is_empty() || value.is_empty() {
        return Ok(());
    }
    let _guard = write_lock();
    let mut state = load_state();
    let items = state.history.entry(project_key.to_string()).or_default();
    items.retain(|item| item != value);
    items.insert(0, value.to_string());
    items.truncate(HISTORY_LIMIT);
    save_state(&state)
}

/// 某会话的未发送草稿。没有记录 → None（前端按空串处理）。
pub fn draft_get(draft_key: &str) -> Option<String> {
    load_state().drafts.get(draft_key).map(|d| d.text.clone())
}

/// 写一条草稿；文本为空串 = 删除。草稿文本不 trim（内容里的空白保留）。
///
/// 总数超上限丢 `updated_at` 最早的（同毫秒并列时按键名字典序，保证确定性）；
/// 单条文本超 [`DRAFT_TEXT_CHAR_LIMIT`] 不存——磁盘原值不动、返回 Ok（上限
/// 是防文件被撑爆的保护，不是对用户的校验错误，前端缓存里照常留着）。
pub fn draft_set(draft_key: &str, text: &str) -> Result<(), String> {
    if draft_key.is_empty() {
        return Ok(());
    }
    let _guard = write_lock();
    let mut state = load_state();
    if text.is_empty() {
        state.drafts.remove(draft_key);
        return save_state(&state);
    }
    if text.chars().count() > DRAFT_TEXT_CHAR_LIMIT {
        log::warn!("[composer-state] 草稿 {draft_key} 超 {DRAFT_TEXT_CHAR_LIMIT} 字符，本次不落盘");
        return Ok(());
    }
    state.drafts.insert(
        draft_key.to_string(),
        DraftEntry {
            text: text.to_string(),
            updated_at: now_ms(),
        },
    );
    while state.drafts.len() > DRAFT_LIMIT {
        let Some(oldest) = state
            .drafts
            .iter()
            .min_by_key(|(key, d)| (d.updated_at, key.as_str()))
            .map(|(k, _)| k.clone())
        else {
            break;
        };
        state.drafts.remove(&oldest);
    }
    save_state(&state)
}

// ── IPC 命令（文件 IO 放阻塞线程池，注册见 lib.rs）─────────────────────────

/// 某项目的输入历史（最新在前）。
#[tauri::command]
pub(crate) async fn composer_history_get(project_key: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || Ok(history_get(&project_key)))
        .await
        .map_err(|e| format!("后台任务异常退出：{e}"))?
}

/// 入列一条历史（去重、最新在前、上限 100）。
#[tauri::command]
pub(crate) async fn composer_history_push(project_key: String, text: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || history_push(&project_key, &text))
        .await
        .map_err(|e| format!("后台任务异常退出：{e}"))?
}

/// 某会话的未发送草稿（没有记录 → null）。
#[tauri::command]
pub(crate) async fn composer_draft_get(draft_key: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || Ok(draft_get(&draft_key)))
        .await
        .map_err(|e| format!("后台任务异常退出：{e}"))?
}

/// 写一条草稿（文本为空串 = 删除）。
#[tauri::command]
pub(crate) async fn composer_draft_set(draft_key: String, text: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || draft_set(&draft_key, &text))
        .await
        .map_err(|e| format!("后台任务异常退出：{e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 测试隔离（与 session_pinned 同模式）：持进程级 env 锁 + 把 JISHU_HUB_HOME
    /// 指到一次性临时目录；guard 析构时恢复原值。字段顺序即析构顺序。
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

    fn disk_text() -> String {
        std::fs::read_to_string(composer_path()).unwrap_or_default()
    }

    #[test]
    fn history_push_get_dedupes_and_caps() {
        let _home = HubHome::new();
        assert!(history_get("p1").is_empty(), "无记录 → 空");

        // 去首尾空白；空白整条不入列；空项目键不入列
        history_push("p1", "  第二条  ").unwrap();
        history_push("p1", "第一条").unwrap();
        history_push("p1", "   ").unwrap();
        history_push("", "孤儿").unwrap();
        assert_eq!(history_get("p1"), ["第一条", "第二条"]); // 最新在前
        assert_eq!(history_get("孤儿").len(), 0);

        // 重复发送同一内容：移到最前而非重复入列
        history_push("p1", "第二条").unwrap();
        assert_eq!(history_get("p1"), ["第二条", "第一条"]);

        // 项目之间隔离
        history_push("p2", "别的项目").unwrap();
        assert_eq!(history_get("p1"), ["第二条", "第一条"]);
        assert_eq!(history_get("p2"), ["别的项目"]);

        // 上限 100：挤掉最旧的
        for i in 0..120 {
            history_push("cap", &format!("消息-{i}")).unwrap();
        }
        let list = history_get("cap");
        assert_eq!(list.len(), 100);
        assert_eq!(list[0], "消息-119");
        assert_eq!(list[99], "消息-20");

        // 落盘形态：{"history": {…}, "drafts": {…}}
        let raw: serde_json::Value = serde_json::from_str(&disk_text()).unwrap();
        let p1 = raw["history"]["p1"].as_array().unwrap();
        assert_eq!(p1.len(), 2);
        assert_eq!(p1[0], "第二条");
        assert!(raw["drafts"].is_object());
    }

    #[test]
    fn draft_set_get_delete_and_caps() {
        let _home = HubHome::new();
        assert_eq!(draft_get("p:s1"), None, "无记录 → None");

        draft_set("p:s1", "未发送的内容").unwrap();
        assert_eq!(draft_get("p:s1"), Some("未发送的内容".to_string()));
        // 草稿文本不 trim（内容里的空白保留）
        draft_set("p:s1", "  保留空白  ").unwrap();
        assert_eq!(draft_get("p:s1"), Some("  保留空白  ".to_string()));
        // 空串 = 删除；删除后磁盘不残留；空草稿键为无操作
        draft_set("p:s1", "").unwrap();
        assert_eq!(draft_get("p:s1"), None);
        let raw: serde_json::Value = serde_json::from_str(&disk_text()).unwrap();
        assert!(
            raw["drafts"].as_object().unwrap().is_empty(),
            "删除后不残留"
        );
        draft_set("", "x").unwrap();
        assert_eq!(draft_get(""), None);

        // 总数上限 500：超了丢 updated_at 最早的（updated_at 直接写进文件制造
        // 先后，避免测试跑得太快全落在同一毫秒里分不出先后）
        let mut entries = serde_json::Map::new();
        for i in 0..500 {
            entries.insert(
                format!("p:s{i}"),
                serde_json::json!({ "text": format!("草稿{i}"), "updated_at": 1000 + i }),
            );
        }
        let seed = serde_json::json!({ "history": {}, "drafts": entries });
        std::fs::write(composer_path(), serde_json::to_string(&seed).unwrap()).unwrap();
        draft_set("p:s1", "旧键被更新过").unwrap(); // s1 的 updated_at 刷新为最新
        assert_eq!(draft_get("p:s1"), Some("旧键被更新过".to_string()));
        // 插入第 501 条：最早 updated_at 的 s0 被挤掉
        draft_set("p:s500", "第 501 条").unwrap();
        assert_eq!(draft_get("p:s0"), None, "最早 updated_at 的被挤掉");
        assert_eq!(draft_get("p:s2"), Some("草稿2".to_string()));
        assert_eq!(draft_get("p:s500"), Some("第 501 条".to_string()));
        let raw: serde_json::Value = serde_json::from_str(&disk_text()).unwrap();
        assert_eq!(raw["drafts"].as_object().unwrap().len(), 500);

        // 单条超 20 万字符：不存（Ok 返回、磁盘原值不动）
        draft_set("p:big", "原有内容").unwrap();
        let oversized = "a".repeat(DRAFT_TEXT_CHAR_LIMIT + 1);
        draft_set("p:big", &oversized).unwrap();
        assert_eq!(draft_get("p:big"), Some("原有内容".to_string()));
        // 恰好 20 万字符：照常存
        draft_set("p:edge", &"a".repeat(DRAFT_TEXT_CHAR_LIMIT)).unwrap();
        assert_eq!(
            draft_get("p:edge").map(|t| t.chars().count()),
            Some(DRAFT_TEXT_CHAR_LIMIT)
        );
    }

    #[test]
    fn corrupt_or_missing_file_treated_as_empty() {
        let _home = HubHome::new();
        // 文件缺失
        assert!(history_get("p1").is_empty());
        assert_eq!(draft_get("p:s1"), None);

        // 损坏 → 空表不崩溃；之后照常可写
        std::fs::write(composer_path(), "{ 这不是 json").unwrap();
        assert!(history_get("p1").is_empty());
        assert_eq!(draft_get("p:s1"), None);
        history_push("p1", "重建后的第一条").unwrap();
        draft_set("p:s1", "草稿").unwrap();
        assert_eq!(history_get("p1"), ["重建后的第一条"]);
        assert_eq!(draft_get("p:s1"), Some("草稿".to_string()));

        // 结构缺一半（只有 history 没有 drafts 键）也按 default 补齐
        std::fs::write(composer_path(), r#"{"history":{"p9":["旧"]}}"#).unwrap();
        assert_eq!(history_get("p9"), ["旧"]);
        assert_eq!(draft_get("p:s1"), None);
        draft_set("p:s1", "草稿").unwrap();
        assert_eq!(history_get("p9"), ["旧"], "补齐默认后原历史不动");
    }
}
