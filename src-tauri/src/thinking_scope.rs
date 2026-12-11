//! v0.10.0 需求6-A：思考等级只影响会话内（进程内的一次性意图登记）。
//!
//! 用户原话：「jishu agent 思考等级只影响会话内，新会话默认取模型配置（缺陷）」。
//!
//! 思考等级的权威在 Pi 的会话记录：每个会话自己记 `thinking_level_change`，续聊时自己恢复。
//! Hub 此前另存了一份「智能体级」档位（state.json），每次起会话都盖上去——上一个会话
//! 选的档位就这样被带进了新会话。现在 Hub 不再存、不再盖；这里只记「会话还没起来时
//! 用户先选了档位」这一种一次性意图，起会话时取走即失效：
//! - 按会话：用户在看一个没在跑的旧会话时选了档位 → 这个会话下次起来时带上；
//! - 按智能体：用户在还没发首条消息的新对话页选了档位 → 这个智能体的下一个新会话带上。
//! 不落盘：重启后不存在「还没发出去的选择」。

use std::collections::HashMap;
use std::sync::Mutex;

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct PendingThinkingLevels {
    by_session: HashMap<String, String>,
    next_new_by_agent: HashMap<String, String>,
}

static PENDING: Mutex<Option<PendingThinkingLevels>> = Mutex::new(None);

fn with_pending<T>(f: impl FnOnce(&mut PendingThinkingLevels) -> T) -> T {
    let mut guard = PENDING
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    f(guard.get_or_insert_with(PendingThinkingLevels::default))
}

/// 用户在某个没在跑的会话里选了档位：这个会话下次起来时带上。
pub(crate) fn set_for_session(session_id: &str, level: &str) {
    with_pending(|pending| {
        pending
            .by_session
            .insert(session_id.to_string(), level.to_string());
    });
}

pub(crate) fn clear_for_session(session_id: &str) {
    with_pending(|pending| {
        pending.by_session.remove(session_id);
    });
}

/// 用户在还没发首条消息的新对话页选了档位：这个智能体的下一个新会话带上。
pub(crate) fn set_for_next_new_session(agent_id: &str, level: &str) {
    with_pending(|pending| {
        pending
            .next_new_by_agent
            .insert(agent_id.to_string(), level.to_string());
    });
}

pub(crate) fn clear_for_next_new_session(agent_id: &str) {
    with_pending(|pending| {
        pending.next_new_by_agent.remove(agent_id);
    });
}

/// 界面上的「选中会话」是不是一个真会话：新对话页在页面上记成占位的 "new"（或空），
/// 起进程途中还有临时号——这些都不是会话，当「没有会话」处理。
pub(crate) fn real_session_id(session_id: Option<&str>) -> Option<&str> {
    session_id.filter(|sid| {
        !sid.is_empty()
            && *sid != "new"
            && !crate::agent::command_config::is_transient_session_id(sid)
    })
}

/// 界面读显示值时用：这个会话 / 这个智能体的新对话页有没有还没生效的选择。
pub(crate) fn pending_choice(session_id: Option<&str>, agent_id: &str) -> Option<String> {
    with_pending(|pending| match session_id {
        Some(session_id) => pending.by_session.get(session_id).cloned(),
        None => pending.next_new_by_agent.get(agent_id).cloned(),
    })
}

/// 起会话时取走（一次性）：续聊取「这个会话」的，新会话取「这个智能体的下一个新会话」的。
pub(crate) fn take_for_spawn(
    pending_session_id: &str,
    agent_id: &str,
    resuming: bool,
) -> Option<String> {
    with_pending(|pending| {
        if resuming {
            pending.by_session.remove(pending_session_id)
        } else {
            pending.next_new_by_agent.remove(agent_id)
        }
    })
}

#[cfg(test)]
pub(crate) fn clear_all_for_test() {
    with_pending(|pending| *pending = PendingThinkingLevels::default());
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 三条用例共用同一个进程级登记表：串行跑，别互相清场。
    static SERIAL: Mutex<()> = Mutex::new(());

    fn serial() -> std::sync::MutexGuard<'static, ()> {
        SERIAL
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    #[test]
    fn next_new_choice_is_taken_by_the_next_new_session_only() {
        let _serial = serial();
        clear_all_for_test();
        set_for_next_new_session("jishu", "high");
        assert_eq!(pending_choice(None, "jishu").as_deref(), Some("high"));
        assert_eq!(pending_choice(None, "codex"), None);
        // 续聊不取「下一个新会话」的选择
        assert_eq!(take_for_spawn("sess-old", "jishu", true), None);
        assert_eq!(
            take_for_spawn("pending-1", "jishu", false).as_deref(),
            Some("high")
        );
        // 一次性：再起一个新会话就是模型配置
        assert_eq!(take_for_spawn("pending-2", "jishu", false), None);
        assert_eq!(pending_choice(None, "jishu"), None);
    }

    #[test]
    fn choice_on_an_idle_session_is_taken_by_that_session_only() {
        let _serial = serial();
        clear_all_for_test();
        set_for_session("sess-a", "max");
        assert_eq!(
            pending_choice(Some("sess-a"), "jishu").as_deref(),
            Some("max")
        );
        assert_eq!(pending_choice(Some("sess-b"), "jishu"), None);
        // 新会话、别的会话都取不到
        assert_eq!(take_for_spawn("pending-1", "jishu", false), None);
        assert_eq!(take_for_spawn("sess-b", "jishu", true), None);
        assert_eq!(
            take_for_spawn("sess-a", "jishu", true).as_deref(),
            Some("max")
        );
        // 一次性
        assert_eq!(take_for_spawn("sess-a", "jishu", true), None);
    }

    #[test]
    fn a_newer_choice_replaces_the_older_one_and_clear_removes_it() {
        let _serial = serial();
        clear_all_for_test();
        set_for_next_new_session("jishu", "low");
        set_for_next_new_session("jishu", "high");
        assert_eq!(pending_choice(None, "jishu").as_deref(), Some("high"));
        clear_for_next_new_session("jishu");
        assert_eq!(pending_choice(None, "jishu"), None);

        set_for_session("sess-a", "low");
        set_for_session("sess-a", "max");
        assert_eq!(
            pending_choice(Some("sess-a"), "jishu").as_deref(),
            Some("max")
        );
        clear_for_session("sess-a");
        assert_eq!(pending_choice(Some("sess-a"), "jishu"), None);
        // 清不存在的键不出事
        clear_for_session("nope");
        clear_for_next_new_session("nope");
    }

    #[test]
    fn placeholder_and_transient_ids_are_not_sessions() {
        assert_eq!(real_session_id(None), None);
        assert_eq!(real_session_id(Some("")), None);
        assert_eq!(real_session_id(Some("new")), None);
        assert_eq!(real_session_id(Some("pending-1234")), None);
        assert_eq!(real_session_id(Some("new_session_7")), None);
        assert_eq!(
            real_session_id(Some("20251125_032155_sid-abc")),
            Some("20251125_032155_sid-abc")
        );
    }
}
