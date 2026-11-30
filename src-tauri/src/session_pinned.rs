//! 会话级钉住（「对话记忆」）存取（v0.10.0 需求1：记忆与指令体系 §3.5）。
//!
//! 对话记忆**不是持久记忆体系的一部分**：不落记忆目录、不进概览、其他会话
//! 不可见、生命周期跟会话走——用户在长对话中把重要片段（一段结论、一次纠正）
//! 钉入，注入时**全文携带**，防它在上下文增长 / 90% 压缩时沉底丢失。
//!
//! 存储：`<hub_home>/session-pinned.json`（路径经 manifest::hub_home，
//! JISHU_HUB_HOME 可覆盖）
//! ```json
//! { "<sessionId>": [ { "id": "…", "summary": "…", "content": "…", "added_at": 0,
//!                      "origin_message_id": "…", "origin": "selection|message|manual" } ] }
//! ```
//! 与 session-tools.json 同构（hub 会话状态文件族先例）。语义：缺失 / 损坏 →
//! 空表；写入原子（temp + rename）+ 进程内互斥量串行（中毒强制恢复）；空清单
//! 不落盘。
//!
//! 边界：
//! - 临时会话号（`pending-` / `new_session_`）拒绝钉入（`PIN_TRANSIENT`），读取
//!   恒空——首轮发送时真实会话号未定，而钉入发生在会话中途。
//! - 判重（幂等拒绝）：同一会话里同一条来源消息已钉（`origin_message_id` =
//!   会话号 + 消息下标，M-l），或内容完全相同 → `PIN_DUPLICATE`。
//! - token 预算（M-m，宽松档）：加入时按 memory_settings::estimate_tokens 估算，
//!   总量超预算置 `over_budget`（页面内黄色警告，不阻断）；单条超 8000 置
//!   `single_over_limit`（提示拆分）。判定在后端做，页面只负责显示。
//!
//! 与注入链的衔接：任何改动（增 / 改 / 删且仍有条目）经
//! `memory_inject::mark_pinned_dirty` 置脏，下一条发送的消息起携带——首次携带
//! = 钉入动作本身，没有「首轮」。

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, OnceLock};

use serde::{Deserialize, Serialize};

use crate::agent::command_config::is_transient_session_id;
use crate::memory_settings::{estimate_tokens, MemorySettings};

const PINNED_FILE: &str = "session-pinned.json";
/// 单条钉住内容的 token 上限：超过提示拆分（M-m）。
pub const SINGLE_ITEM_LIMIT_TOKENS: u32 = 8000;
/// 自动摘要上限（字符）：摘要留空时取正文首个非空行，截到这个长度。
const SUMMARY_CHARS: usize = 60;
/// 来源缺省值。
const ORIGIN_MANUAL: &str = "manual";

/// 一条钉住内容。
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct PinnedItem {
    /// uuid。
    pub id: String,
    pub summary: String,
    /// 全文（注入时整段携带）。
    pub content: String,
    pub added_at: i64,
    /// 来源消息号（会话号 + 消息下标，M-l）；手动添加为 None。
    pub origin_message_id: Option<String>,
    /// `selection`（选中文字）| `message`（整条消息）| `manual`（钉住页面手动添加）。
    pub origin: String,
}

/// 加入结果：条目本身 + 预算判定（给页面显示警告条用）。
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct PinAddResult {
    pub item: PinnedItem,
    /// 该会话当前钉住条数。
    pub count: usize,
    /// 该会话全部钉住内容的 token 估算合计。
    pub approx_tokens: u32,
    /// 合计超过预算（settings 的 `pinned_budget_tokens`）。
    pub over_budget: bool,
    /// 这一条本身超过 8000 token。
    pub single_over_limit: bool,
}

fn pinned_path() -> PathBuf {
    crate::agent::manifest::hub_home().join(PINNED_FILE)
}

/// 读-改-写互斥（多线程命令并发增删时防丢更新）。中毒强制恢复。
fn write_lock() -> MutexGuard<'static, ()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// 读整表；缺失 / 损坏 → 空表。
fn load_map() -> HashMap<String, Vec<PinnedItem>> {
    let Ok(text) = std::fs::read_to_string(pinned_path()) else {
        return HashMap::new();
    };
    serde_json::from_str(&text).unwrap_or_else(|e| {
        log::warn!("[session-pinned] {PINNED_FILE} 解析失败（{e}），按空表处理");
        HashMap::new()
    })
}

/// 写整表：空清单与临时会话号的键不落盘；键序固定（BTreeMap），文件可 diff。
fn save_map(map: &HashMap<String, Vec<PinnedItem>>) -> Result<(), String> {
    let disk: BTreeMap<&String, &Vec<PinnedItem>> = map
        .iter()
        .filter(|(sid, items)| !items.is_empty() && !is_transient_session_id(sid))
        .collect();
    let path = pinned_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建数据目录失败：{e}"))?;
    }
    let text = serde_json::to_string_pretty(&disk).map_err(|e| e.to_string())?;
    crate::util::atomic_write(&path, text.as_bytes())
        .map_err(|e| format!("写入 {PINNED_FILE} 失败：{e}"))
}

fn pinned_budget_tokens() -> u32 {
    crate::memory_settings::load()
        .map(|file| file.settings.pinned_budget_tokens)
        .unwrap_or_else(|_| MemorySettings::default().pinned_budget_tokens)
}

fn total_tokens(items: &[PinnedItem]) -> u32 {
    items.iter().map(|it| estimate_tokens(&it.content)).sum()
}

/// 清单视图（命令返回给页面）：条目 + 条数 + token 估算合计 + 预算 + 是否超预算。
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct PinListView {
    pub items: Vec<PinnedItem>,
    /// 条目数（= `items.len()`）。
    pub count: usize,
    /// 全部条目的 token 估算合计。
    pub approx_tokens: u32,
    /// 当前预算（settings 的 `pinned_budget_tokens`）。
    pub budget_tokens: u32,
    /// 合计超过预算（页面显示黄色警告条，不阻断）。
    pub over_budget: bool,
}

fn view_of(items: Vec<PinnedItem>) -> PinListView {
    let approx_tokens = total_tokens(&items);
    let budget_tokens = pinned_budget_tokens();
    PinListView {
        count: items.len(),
        over_budget: approx_tokens > budget_tokens,
        items,
        approx_tokens,
        budget_tokens,
    }
}

/// 该会话的钉住清单视图（临时会话号 / 文件缺失 / 损坏 → 空清单）。
pub fn view(session_id: &str) -> PinListView {
    view_of(list(session_id))
}

/// 把一次就地编辑的结果包成与「加入」同形的返回——预算判定一起给页面（编辑
/// 也可能把总量顶过预算）。清单里找不到这条（刚被别处删掉）时按现有清单算。
pub fn add_result(session_id: &str, item: PinnedItem) -> PinAddResult {
    let PinListView {
        count,
        approx_tokens,
        over_budget,
        ..
    } = view(session_id);
    PinAddResult {
        single_over_limit: estimate_tokens(&item.content) > SINGLE_ITEM_LIMIT_TOKENS,
        count,
        approx_tokens,
        over_budget,
        item,
    }
}

/// 摘要留空 → 正文首个非空行（≤60 字符）。
fn derive_summary(summary: &str, content: &str) -> String {
    let summary = summary.trim();
    if !summary.is_empty() {
        return summary.to_string();
    }
    content
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(|l| l.chars().take(SUMMARY_CHARS).collect())
        .unwrap_or_default()
}

/// 该会话的钉住清单（按钉入先后）。临时会话号 / 文件缺失 / 损坏 → 空。
pub fn list(session_id: &str) -> Vec<PinnedItem> {
    if is_transient_session_id(session_id) {
        return Vec::new();
    }
    load_map().get(session_id).cloned().unwrap_or_default()
}

/// 钉入一条。`origin_message_id` = 「会话号 + 消息下标」（判重的依据）；
/// `origin` = selection | message | manual（留空按 manual）。
///
/// - `PIN_TRANSIENT:` 会话号是首轮占位号；`PIN_EMPTY:` 内容为空；
///   `PIN_DUPLICATE:` 同一来源消息或完全相同内容已钉。
/// - 摘要留空时取正文首个非空行（≤60 字符）；内容去首尾空白。
/// 成功后置该会话的钉住脏标记（下一条消息起携带）。
pub fn add(
    session_id: &str,
    summary: &str,
    content: &str,
    origin_message_id: Option<&str>,
    origin: &str,
) -> Result<PinAddResult, String> {
    if is_transient_session_id(session_id) {
        return Err(format!(
            "PIN_TRANSIENT: 会话号尚未解析（{session_id}），暂不能钉入"
        ));
    }
    if session_id.trim().is_empty() {
        return Err("会话号不能为空".to_string());
    }
    let content = content.trim();
    if content.is_empty() {
        return Err("PIN_EMPTY: 钉入内容不能为空".to_string());
    }
    let origin_message_id = origin_message_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let origin = match origin.trim() {
        "" => ORIGIN_MANUAL,
        other => other,
    };
    let _guard = write_lock();
    let mut map = load_map();
    let items = map.entry(session_id.to_string()).or_default();
    let duplicated = items.iter().any(|it| {
        origin_message_id
            .as_ref()
            .is_some_and(|oid| it.origin_message_id.as_ref() == Some(oid))
            || it.content == content
    });
    if duplicated {
        return Err("PIN_DUPLICATE: 这条内容已在对话记忆中".to_string());
    }
    let item = PinnedItem {
        id: uuid::Uuid::new_v4().to_string(),
        summary: derive_summary(summary, content),
        content: content.to_string(),
        added_at: now_ms(),
        origin_message_id,
        origin: origin.to_string(),
    };
    let single_over_limit = estimate_tokens(content) > SINGLE_ITEM_LIMIT_TOKENS;
    items.push(item.clone());
    let approx_tokens = total_tokens(items);
    let result = PinAddResult {
        over_budget: approx_tokens > pinned_budget_tokens(),
        single_over_limit,
        count: items.len(),
        approx_tokens,
        item,
    };
    save_map(&map)?;
    drop(_guard);
    crate::memory_inject::mark_pinned_dirty(session_id);
    Ok(result)
}

/// 就地编辑摘要 / 内容（至少给一项）。内容不得为空、不得与同会话另一条完全
/// 相同；摘要传空白则按内容重新取首行。成功后置脏标记。
pub fn update(
    session_id: &str,
    id: &str,
    summary: Option<&str>,
    content: Option<&str>,
) -> Result<PinnedItem, String> {
    if summary.is_none() && content.is_none() {
        return Err("没有要修改的内容".to_string());
    }
    let new_content = match content {
        Some(c) => match c.trim() {
            "" => return Err("PIN_EMPTY: 钉入内容不能为空".to_string()),
            trimmed => Some(trimmed.to_string()),
        },
        None => None,
    };
    let _guard = write_lock();
    let mut map = load_map();
    let not_found = || "找不到这条钉住内容".to_string();
    let items = map.get_mut(session_id).ok_or_else(not_found)?;
    let index = items
        .iter()
        .position(|it| it.id == id)
        .ok_or_else(not_found)?;
    let new_content = new_content.unwrap_or_else(|| items[index].content.clone());
    if items
        .iter()
        .enumerate()
        .any(|(i, it)| i != index && it.content == new_content)
    {
        return Err("PIN_DUPLICATE: 这条内容已在对话记忆中".to_string());
    }
    let item = &mut items[index];
    item.content = new_content;
    if let Some(summary) = summary {
        item.summary = derive_summary(summary, &item.content);
    }
    let updated = item.clone();
    save_map(&map)?;
    drop(_guard);
    crate::memory_inject::mark_pinned_dirty(session_id);
    Ok(updated)
}

/// 移除一条。还有条目留下时置脏（下一条消息起按清单实况携带）；清空后没有
/// 可携带的内容，不置脏。
pub fn remove(session_id: &str, id: &str) -> Result<(), String> {
    let _guard = write_lock();
    let mut map = load_map();
    let not_found = || "找不到这条钉住内容".to_string();
    let items = map.get_mut(session_id).ok_or_else(not_found)?;
    let index = items
        .iter()
        .position(|it| it.id == id)
        .ok_or_else(not_found)?;
    items.remove(index);
    let remaining = items.len();
    if remaining == 0 {
        map.remove(session_id);
    }
    save_map(&map)?;
    drop(_guard);
    if remaining > 0 {
        crate::memory_inject::mark_pinned_dirty(session_id);
    }
    Ok(())
}

/// 会话删除时的清理：整会话的钉住条目随之消失（幂等——本就没有也算成功）。
/// 注入状态（memory-sessions.json 的键）由调用方另调
/// `memory_inject::remove_session_state` 清理。
pub fn remove_session(session_id: &str) -> Result<(), String> {
    let _guard = write_lock();
    let mut map = load_map();
    if map.remove(session_id).is_none() {
        return Ok(());
    }
    save_map(&map)
}

/// 会话号迁移（如 fork 后进程改键）：`from` 下的条目并入 `to`（按钉入时间
/// 排序）。`from == to` 或 `from` 没有条目时无操作；失败只记日志。
pub fn rename_session(from: &str, to: &str) {
    if from == to {
        return;
    }
    let _guard = write_lock();
    let mut map = load_map();
    let Some(mut moved) = map.remove(from) else {
        return;
    };
    let target = map.entry(to.to_string()).or_default();
    target.append(&mut moved);
    target.sort_by_key(|it| it.added_at);
    if let Err(e) = save_map(&map) {
        log::warn!("[session-pinned] 会话钉住条目迁移失败 {from} → {to}：{e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 测试隔离（与 session_models 同模式）：持进程级 env 锁 + 把 JISHU_HUB_HOME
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

    fn is_dirty(session_id: &str) -> bool {
        crate::memory_inject::load_states()
            .unwrap()
            .get(session_id)
            .is_some_and(|s| s.pinned_dirty)
    }

    fn disk_text() -> String {
        std::fs::read_to_string(pinned_path()).unwrap_or_default()
    }

    #[test]
    fn add_lists_and_derives_summary() {
        let _home = HubHome::new();
        assert!(list("s1").is_empty());
        let r = add("s1", "", "  端口是 48080，不是 8080\n第二行  ", None, "").unwrap();
        assert_eq!(r.item.summary, "端口是 48080，不是 8080"); // 摘要留空 → 正文首行
        assert_eq!(r.item.content, "端口是 48080，不是 8080\n第二行"); // 去首尾空白
        assert_eq!(r.item.origin, "manual"); // 来源留空按 manual
        assert_eq!(r.item.origin_message_id, None);
        assert_eq!(r.item.id.len(), 36); // uuid
        assert!(r.item.added_at > 0);
        assert_eq!(
            (r.count, r.over_budget, r.single_over_limit),
            (1, false, false)
        );
        assert_eq!(r.approx_tokens, estimate_tokens(&r.item.content));
        assert!(is_dirty("s1"));

        let r = add(
            "s1",
            "  API 重试策略  ",
            "失败后指数退避",
            Some(" s1#42 "),
            "selection",
        )
        .unwrap();
        assert_eq!(r.item.summary, "API 重试策略"); // 显式摘要原样（去空白）
        assert_eq!(r.item.origin_message_id.as_deref(), Some("s1#42"));
        assert_eq!((r.item.origin.as_str(), r.count), ("selection", 2));
        assert_ne!(r.item.id, list("s1")[0].id);

        let items = list("s1");
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].summary, "端口是 48080，不是 8080"); // 按钉入先后
        assert_eq!(items[1].summary, "API 重试策略");
        assert!(list("s2").is_empty(), "其他会话不可见");
        // 落盘形态：{ 会话号: [条目…] }
        let raw: serde_json::Value = serde_json::from_str(&disk_text()).unwrap();
        assert!(raw["s1"].is_array() && raw["s1"].as_array().unwrap().len() == 2);
        assert_eq!(raw["s1"][1]["origin"], "selection");
        assert!(raw.get("s2").is_none());
        // 长摘要（自动摘要）截到 60 字符
        let long = "字".repeat(80);
        add("s3", "", &long, None, "message").unwrap();
        assert_eq!(list("s3")[0].summary.chars().count(), SUMMARY_CHARS);
    }

    #[test]
    fn add_rejects_duplicates_empty_and_transient() {
        let _home = HubHome::new();
        add("s1", "a", "内容 A", Some("s1#42"), "selection").unwrap();
        let err = add("s1", "b", "同一消息的别的说法", Some("s1#42"), "selection").unwrap_err();
        assert!(err.starts_with("PIN_DUPLICATE:"), "{err}"); // 同一来源消息
        let err = add("s1", "c", "  内容 A \n", None, "manual").unwrap_err(); // 完全相同内容
        assert!(err.starts_with("PIN_DUPLICATE:"), "{err}");
        let err = add("s1", "", "   \n ", None, "manual").unwrap_err();
        assert!(err.starts_with("PIN_EMPTY:"), "{err}");
        let err = add("  ", "", "x", None, "manual").unwrap_err();
        assert!(err.contains("会话号不能为空"), "{err}");
        assert_eq!(list("s1").len(), 1, "被拒的不落盘");

        // 同一来源消息号出现在别的会话 → 不算重复
        assert!(add("s2", "a", "内容 A", Some("s1#42"), "selection").is_ok());

        // 临时会话号：拒绝钉入，读取恒空
        for sid in ["pending-1700000000", "new_session_abc"] {
            let err = add(sid, "a", "内容", Some("s#1"), "manual").unwrap_err();
            assert!(err.starts_with("PIN_TRANSIENT:"), "{sid} → {err}");
            assert!(list(sid).is_empty());
            let err = update(sid, "x", Some("s"), None).unwrap_err();
            assert!(err.contains("找不到"), "{err}");
        }
        // 即便文件里混进了临时号的键，读取也不认；写回时这种键被丢弃
        std::fs::write(
            pinned_path(),
            r#"{"pending-1":[{"id":"i","summary":"s","content":"c","added_at":1,"origin_message_id":null,"origin":"manual"}]}"#,
        )
        .unwrap();
        assert!(list("pending-1").is_empty());
        add("s9", "s", "内容", None, "manual").unwrap();
        assert!(!disk_text().contains("pending-1"), "临时号的键不落盘");
        // 损坏文件 → 空表，不崩溃；之后照常可写
        std::fs::write(pinned_path(), "{ 这不是 json").unwrap();
        assert!(list("s9").is_empty());
        add("s9", "s", "内容", None, "manual").unwrap();
        assert_eq!(list("s9").len(), 1);
    }

    #[test]
    fn update_modifies_and_marks_dirty() {
        let _home = HubHome::new();
        let a = add("s1", "摘要甲", "内容甲", None, "manual").unwrap().item;
        let b = add("s1", "摘要乙", "内容乙", None, "manual").unwrap().item;
        // 清掉脏标记，便于断言「更新会重新置脏」
        let mut states = crate::memory_inject::load_states().unwrap();
        states.get_mut("s1").unwrap().pinned_dirty = false;
        crate::memory_inject::save_states(&states).unwrap();
        assert!(!is_dirty("s1"));

        let updated = update("s1", &a.id, Some("新摘要"), None).unwrap();
        assert_eq!(
            (updated.summary.as_str(), updated.content.as_str()),
            ("新摘要", "内容甲")
        );
        assert!(is_dirty("s1"));
        let updated = update("s1", &a.id, None, Some("  新内容\n")).unwrap();
        assert_eq!(updated.content, "新内容");
        assert_eq!(updated.summary, "新摘要", "只改内容时摘要不动");
        assert_eq!(
            (updated.id.as_str(), updated.added_at),
            (a.id.as_str(), a.added_at)
        );
        // 摘要传空白 → 按内容重新取首行
        let updated = update("s1", &a.id, Some("   "), Some("第一行\n第二行")).unwrap();
        assert_eq!(
            (updated.summary.as_str(), updated.content.as_str()),
            ("第一行", "第一行\n第二行")
        );
        // 未动的条目原样
        assert_eq!(list("s1")[1], b);

        let err = update("s1", &a.id, None, Some("  ")).unwrap_err();
        assert!(err.starts_with("PIN_EMPTY:"), "{err}");
        let err = update("s1", &a.id, None, Some("内容乙")).unwrap_err();
        assert!(err.starts_with("PIN_DUPLICATE:"), "{err}"); // 与同会话另一条相同
        assert!(update("s1", &a.id, None, Some("第一行\n第二行")).is_ok()); // 与自己当前内容相同不算重复
        assert!(update("s1", "no-such-id", Some("s"), None)
            .unwrap_err()
            .contains("找不到"));
        assert!(update("no-such-session", &a.id, Some("s"), None)
            .unwrap_err()
            .contains("找不到"));
        assert!(update("s1", &a.id, None, None)
            .unwrap_err()
            .contains("没有要修改"));
        // 临时会话号下找不到条目
        assert!(update("pending-1", &a.id, Some("s"), None).is_err());
    }

    #[test]
    fn remove_and_session_lifecycle() {
        let _home = HubHome::new();
        let a = add("s1", "a", "内容甲", None, "manual").unwrap().item;
        let b = add("s1", "b", "内容乙", None, "manual").unwrap().item;
        let c = add("s1", "c", "内容丙", None, "manual").unwrap().item;
        let mut states = crate::memory_inject::load_states().unwrap();
        states.get_mut("s1").unwrap().pinned_dirty = false;
        crate::memory_inject::save_states(&states).unwrap();

        remove("s1", &b.id).unwrap();
        let ids: Vec<String> = list("s1").into_iter().map(|i| i.id).collect();
        assert_eq!(ids, [a.id.as_str(), c.id.as_str()]);
        assert!(is_dirty("s1"), "还有条目留下 → 置脏");

        assert!(remove("s1", &b.id).unwrap_err().contains("找不到"));
        assert!(remove("s1", "no-such-id").unwrap_err().contains("找不到"));
        assert!(remove("no-such-session", &a.id)
            .unwrap_err()
            .contains("找不到"));

        remove("s1", &a.id).unwrap();
        assert!(is_dirty("s1"), "还剩一条 → 置脏");

        // 清空最后一条：会话键从文件里消失；这最后一次移除**不**置脏（已无可携带）
        let mut states = crate::memory_inject::load_states().unwrap();
        states.get_mut("s1").unwrap().pinned_dirty = false;
        crate::memory_inject::save_states(&states).unwrap();
        remove("s1", &c.id).unwrap();
        assert!(list("s1").is_empty());
        assert!(!is_dirty("s1"));
        let raw: serde_json::Value = serde_json::from_str(&disk_text()).unwrap();
        assert!(raw.get("s1").is_none(), "空清单不落盘");

        // 整会话删除：幂等
        add("s2", "x", "内容", None, "manual").unwrap();
        add("s2", "y", "另一条", None, "manual").unwrap();
        remove_session("s2").unwrap();
        assert!(list("s2").is_empty());
        remove_session("s2").unwrap();
        remove_session("never-existed").unwrap();

        // 迁移：from 的条目并入 to，按钉入先后
        let d = add("from", "d", "内容丁", None, "manual").unwrap().item;
        rename_session("from", "to");
        assert!(list("from").is_empty());
        assert_eq!(list("to")[0].id, d.id);
        let e = add("from", "e", "内容戊", None, "manual").unwrap().item;
        rename_session("from", "to");
        let ids: Vec<String> = list("to").into_iter().map(|i| i.id).collect();
        assert_eq!(ids, [d.id.as_str(), e.id.as_str()]);
        rename_session("from", "to"); // from 已空 → 无操作
        rename_session("to", "to"); // 同一号 → 无操作
        rename_session("nothing", "to"); // 来源无条目 → 无操作
        assert_eq!(list("to").len(), 2);
    }

    #[test]
    fn budget_flags_follow_settings_and_single_limit() {
        let _home = HubHome::new();
        // 预算调小：合计超过预算 → over_budget（不阻断，照常加入）
        crate::memory_settings::update_settings(|s| s.pinned_budget_tokens = 5).unwrap();
        let r = add("s1", "", "你", None, "manual").unwrap(); // 1 token
        assert_eq!(
            (r.approx_tokens, r.over_budget, r.single_over_limit),
            (1, false, false)
        );
        let r = add("s1", "", &"字".repeat(4), None, "manual").unwrap(); // 合计 5 = 预算
        assert_eq!((r.approx_tokens, r.over_budget), (5, false));
        let r = add("s1", "", "ab", None, "manual").unwrap(); // 合计 6 > 5
        assert_eq!(
            (r.approx_tokens, r.over_budget, r.single_over_limit),
            (6, true, false)
        );
        assert_eq!(r.count, 3);

        // 单条超 8000 → single_over_limit（恰好 8000 不算超）
        crate::memory_settings::update_settings(|s| s.pinned_budget_tokens = 4000).unwrap();
        let r = add("s2", "", &"字".repeat(8000), None, "manual").unwrap();
        assert_eq!(
            (r.approx_tokens, r.single_over_limit, r.over_budget),
            (8000, false, true)
        );
        let r = add("s2", "", &"字".repeat(8001), None, "manual").unwrap();
        assert_eq!((r.single_over_limit, r.over_budget), (true, true));
        assert_eq!(r.approx_tokens, 16001);
        let r = add("s3", "", &"a".repeat(32004), None, "manual").unwrap(); // 8001 token 的 ASCII
        assert!(r.single_over_limit);
        assert!(!disk_text().is_empty());
    }
}
