//! v0.10.1 需求6：跨智能体会话共享——**聚合会话**（门面）。
//!
//! 一个会话里可以换智能体接着做：会话还是那一个，前面谁做了什么都在里面（折叠着，点开能看），
//! 接手的智能体一开局就知道情况，会话列表里它就归在当前智能体名下。
//!
//! | 文件 | 放什么 |
//! | --- | --- |
//! | `model` | 数据类型与纯函数（聚合会话、分段、来源；跨端 snake_case） |
//! | `store` | 聚合会话库（SQLite）：表结构与版本迁移、反查、内部提示词的登记与取走 |
//! | `read` | 怎么读：每一段取它原生会话的一段消息、拼起来 |
//! | `prompt` | 那段内部提示词的取材与裁剪（E31）、降级 |
//! | `export` | 会话记录文件（清洗版 Markdown，落 `handoffs/`） |
//! | `service` | 切换怎么落地、聚合会话怎么读、会话列表的归属 |
//!
//! 分工（DEVELOP_READ §3.3、§7.5、§9）：聚合只在切换后出现；当前一段的收发、停止、重发都走
//! 原来的路径，一点没变。这个模块只挂在三个既有入口上：
//!
//! - **发送入口**（`chat::send_message_as`）：新一段第一条发出的消息，后面拼上登记着的内部提示词
//!   （[`HandoffTake`]：取走即清、只挂这一条、没发出去就放回去）；真实会话号解析出来时把这一段的
//!   临时键换成真实号（[`resolve_segment_key`]）。标记对与剥离链在 `agent::internal_prompts`。
//! - **会话列表**（`commands::sessions::list_sessions`）：聚合会话归当前智能体，收进去的原生会话
//!   不再单列（[`service::augment_session_list`]）。
//! - **任务层**（`command_center::handoff`）：某一步换人重做 = 在步骤会话上切段，同一套。
//!
//! 聚合会话库在应用启动时打开并装进进程（[`install_global`]）；打不开就不装——聚合会话的
//! 功能不出现，其余一切照旧（从没切换过的会话完全不动，E44）。

pub(crate) mod export;
pub(crate) mod model;
pub(crate) mod prompt;
pub(crate) mod read;
pub(crate) mod service;
pub(crate) mod store;

use std::sync::{OnceLock, RwLock};

pub(crate) use model::HandoffSession;
pub(crate) use service::{HandoffContext, SegmentMessages};
pub(crate) use store::HandoffStore;

use crate::agent::internal_prompts::{HANDOFF_CLOSE, HANDOFF_OPEN};

static GLOBAL_STORE: OnceLock<RwLock<Option<HandoffStore>>> = OnceLock::new();

fn global_slot() -> &'static RwLock<Option<HandoffStore>> {
    GLOBAL_STORE.get_or_init(|| RwLock::new(None))
}

/// 启动时装上聚合会话库。
pub(crate) fn install_global(store: HandoffStore) {
    *global_slot()
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(store);
}

/// 卸掉（测试用：换上自己的一份）。
#[cfg(test)]
pub(crate) fn clear_global() {
    *global_slot()
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
}

/// 聚合会话库；没装（库打不开）→ 空，聚合会话的功能不出现。
pub(crate) fn global_store() -> Option<HandoffStore> {
    global_slot()
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

/// 发送入口取走的那段内部提示词（H7：只挂新一段的第一条）。
///
/// 取走即清——同一次发送里消息要重新组装（连接断了重拉）也不会挂第二遍；这一条最终没发出去
/// （任何一步出错返回）时由 [`Drop`] 放回去，下一条还带着。发出去了就调 [`Self::sent`]。
pub(crate) struct HandoffTake {
    agent_id: String,
    session_key: String,
    /// 包好标记对的整块；空 = 这一条不带。
    block: Option<String>,
}

impl HandoffTake {
    /// 这家智能体的这条会话（真实会话号或临时键）要是某个聚合会话的当前一段、而且登记着要带
    /// 内部提示词，就取走。库没装、读不出来、没登记 → 不带（任何存储故障都不拦发送）。
    pub(crate) fn take(agent_id: &str, session_key: Option<&str>) -> HandoffTake {
        let taken = session_key.and_then(|key| {
            let store = global_store()?;
            match store.take_handoff(agent_id, key) {
                Ok(text) => text,
                Err(error) => {
                    log::warn!("[session-handoff] 取内部提示词失败，这一条不带：{error}");
                    None
                }
            }
        });
        HandoffTake {
            agent_id: agent_id.to_string(),
            session_key: session_key.unwrap_or_default().to_string(),
            block: taken.map(|text| format!("{HANDOFF_OPEN}\n{text}\n{HANDOFF_CLOSE}")),
        }
    }

    /// 要附在消息后面的那一块（空 = 不带）。
    pub(crate) fn block(&self) -> &str {
        self.block.as_deref().unwrap_or_default()
    }

    /// 这一条发出去了：到此为止。
    pub(crate) fn sent(&mut self) {
        self.block = None;
    }
}

impl Drop for HandoffTake {
    /// 这一条没发出去就走到了头：把内部提示词放回去（下一条还带着）。
    fn drop(&mut self) {
        if self.block.is_none() {
            return;
        }
        let Some(store) = global_store() else {
            return;
        };
        if let Err(error) = store.restore_handoff(&self.agent_id, &self.session_key) {
            log::warn!("[session-handoff] 没能把内部提示词放回去：{error}");
        }
    }
}

/// 真实会话号解析出来了：把这一段的临时键换成真实号（E42），并记下别名。
/// 不是聚合会话的段、库没装 → 什么都不做。
pub(crate) fn resolve_segment_key(agent_id: &str, old_key: &str, new_key: &str) {
    let Some(store) = global_store() else {
        return;
    };
    if let Err(error) = store.resolve_key(agent_id, old_key, new_key) {
        log::warn!("[session-handoff] 没能换上新解析出来的会话号：{error}");
    }
}

/// 会话列表的归属（H4 / H9；`commands::sessions::list_sessions` 调）。聚合会话库没装 = 原样返回。
pub(crate) fn augment_list(
    registry: &crate::agent::AgentRegistry,
    agent_id: &str,
    sessions: &mut Vec<crate::session::Session>,
) -> Result<(), String> {
    let Some(store) = global_store() else {
        return Ok(());
    };
    if store.absorbed(agent_id)?.is_empty() {
        return Ok(());
    }
    let read = |agent_id: &str, encoded: &str, session_key: &str| -> Result<Vec<crate::session::Message>, String> {
        registry
            .require_agent(agent_id)?
            .get_session_messages(session_key, encoded)
    };
    let label = |agent_id: &str| -> String {
        registry
            .require_agent(agent_id)
            .map(|agent| agent.info().display_name)
            .unwrap_or_else(|_| agent_id.to_string())
    };
    let handoffs_dir = crate::agent::manifest::hub_home().join("handoffs");
    let names = crate::hub::get_session_names().unwrap_or_default();
    let context = HandoffContext {
        store: &store,
        read: &read,
        label: &label,
        handoffs_dir: &handoffs_dir,
        now: crate::util::now_ms(),
    };
    service::augment_session_list(&context, agent_id, sessions, &names)
}

/// 这条会话的键是不是聚合会话里某一段的临时键（会话号还没出来的那一段）。库没装 = 不是。
pub(crate) fn is_segment_key(agent_id: &str, session_key: &str) -> bool {
    crate::agent::command_config::is_transient_session_id(session_key)
        && global_store()
            .is_some_and(|store| store.for_session(agent_id, session_key).ok().flatten().is_some())
}

/// 原生会话被删了：含它的聚合会话一并去掉。
pub(crate) fn forget_session(agent_id: &str, session_key: &str) {
    let Some(store) = global_store() else {
        return;
    };
    if let Err(error) = store.forget_session(agent_id, session_key) {
        log::warn!("[session-handoff] 删会话时清理聚合会话失败：{error}");
    }
}

#[cfg(test)]
mod tests {
    use super::model::{HandoffOrigin, HandoffSegment};
    use super::*;

    /// 装库、卸库要串行：几个用例各装自己的一份。
    static INSTALL_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn temp_store() -> (HandoffStore, tempfile::TempDir) {
        let dir = tempfile::tempdir().expect("临时目录");
        let store = HandoffStore::open(dir.path().join("session-handoffs.db")).expect("打开库");
        (store, dir)
    }

    fn segment(index: u32, agent: &str, key: &str) -> HandoffSegment {
        let mut segment = HandoffSegment::fresh(index, agent, key, true, 1_000, 0, "prev", None);
        segment.index = index;
        segment
    }

    /// 没装库：什么都取不到、什么都不做（从没切换过的会话完全不动）。
    #[test]
    fn without_a_store_nothing_is_taken() {
        let _guard = INSTALL_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        clear_global();
        let take = HandoffTake::take("a", Some("pending-k"));
        assert_eq!(take.block(), "");
        resolve_segment_key("a", "pending-k", "real");
        forget_session("a", "real");
    }

    /// B01-CU-9：内部提示词只挂新一段的第一条——取走即清、再取没有；没发出去能放回去；
    /// 发出去了就不放回。
    #[test]
    fn handoff_block_is_taken_once_and_restored_only_when_not_sent() {
        let _guard = INSTALL_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (store, dir) = temp_store();
        install_global(store.clone());
        let session = HandoffSession {
            id: "h1".into(),
            project_path: "D:/p".into(),
            project_encoded: "E".into(),
            title: "标题".into(),
            current_agent_id: "b".into(),
            origin: HandoffOrigin::Conversation,
            created_at: 1_000,
            updated_at: 1_000,
            segments: vec![segment(0, "a", "sa"), segment(1, "b", "pending-k")],
        };
        store.insert(&session).expect("写入");
        store.set_handoff("h1", 1, "接力说明正文", None, None).expect("登记");

        // 这一条没发出去（没有调 sent 就丢掉）：放回去。
        {
            let take = HandoffTake::take("b", Some("pending-k"));
            assert_eq!(take.block(), format!("{HANDOFF_OPEN}\n接力说明正文\n{HANDOFF_CLOSE}"));
            assert!(!take.block().contains("{{"));
        }
        let mut take = HandoffTake::take("b", Some("pending-k"));
        assert_ne!(take.block(), "");
        take.sent();
        assert_eq!(HandoffTake::take("b", Some("pending-k")).block(), "", "发出去了：第二条不带");
        // 别的会话、没有会话键：都不带。
        assert_eq!(HandoffTake::take("b", Some("pending-other")).block(), "");
        assert_eq!(HandoffTake::take("b", None).block(), "");
        assert_eq!(HandoffTake::take("a", Some("sa")).block(), "", "前一段不带");

        // 真实会话号解析出来：临时键换成真实号，别名还认。
        resolve_segment_key("b", "pending-k", "real-b");
        assert!(store.current_for_session("b", "real-b").expect("查").is_some());
        drop(dir);
        clear_global();
    }
}
