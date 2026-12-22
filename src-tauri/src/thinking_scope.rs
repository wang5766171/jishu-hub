//! v0.10.0 需求6-A：思考等级只影响会话内（进程内的一次性意图登记）。
//!
//! 用户原话：「jishu agent 思考等级只影响会话内，新会话默认取模型配置（缺陷）」。
//!
//! 思考等级的权威在 Pi 的会话记录：每个会话自己记 `thinking_level_change`，续聊时自己恢复。
//! Hub 此前另存了一份「智能体级」档位（state.json），每次起会话都盖上去——连**续聊**也被盖
//! （盖掉会话自己记录里的档位）。这一层不再存、不再盖；这里只记「会话还没起来时用户先选了
//! 档位」这一种一次性意图，起会话时取走即失效：
//! - 按会话：用户在看一个没在跑的旧会话时选了档位 → 这个会话下次起来时带上；
//! - 按智能体：用户在还没发首条消息的新对话页选了档位 → 这个智能体的下一个新会话带上；
//! - 按发起（评审遗留第 1 条）：发起流程取走上面的选择后，按这一次发起的临时键转交，
//!   两个发起并发互不覆盖，起会话时按键取走、发起失败只清自己的键。
//!
//! 不落盘：重启后不存在「还没发出去的选择」。
//!
//! v0.10.3 需求23：**新会话**的档位改成继承「最近一次选择」（存 state.json，见
//! `crate::hub`，与 v0.10.2 需求8 给模型定的「输入框里选的即下次新会话的默认」同语义）；
//! **续聊不继承**——仍由 Pi 按会话自己的记录恢复（需求6-A 的成果保留在会话内这一侧）。
//! 组合入口是 [`take_with_inheritance`]。

use std::collections::HashMap;
use std::sync::Mutex;

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct PendingThinkingLevels {
    by_session: HashMap<String, String>,
    next_new_by_agent: HashMap<String, String>,
    /// 发起流程按「这一次发起的临时键」登记的档位（评审遗留第 1 条，照
    /// `models_to_lock` 的做法）：两个发起并发各记各的键，互不覆盖；
    /// 引擎进程起来时按自己的键取走，发起失败只清自己的键。
    by_spawn_key: HashMap<String, String>,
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

/// 发起任务时随这一次发起带的档位：按发起预分配的临时键记。两个发起并发互不覆盖；
/// 引擎进程起来时按同一个键取走（一次性），发起失败只清自己的键。
pub(crate) fn set_for_spawn_key(spawn_key: &str, level: &str) {
    with_pending(|pending| {
        pending
            .by_spawn_key
            .insert(spawn_key.to_string(), level.to_string());
    });
}

pub(crate) fn clear_for_spawn_key(spawn_key: &str) {
    with_pending(|pending| {
        pending.by_spawn_key.remove(spawn_key);
    });
}

/// 引擎进程起来时按临时键取走（一次性）：发起流程交给它的那份。
pub(crate) fn take_for_spawn_key(spawn_key: &str) -> Option<String> {
    with_pending(|pending| pending.by_spawn_key.remove(spawn_key))
}

/// 起会话时该带上的一次性档位（唯一的取走入口）：续聊取「这个会话」的；新会话先按
/// 「这一次发起的临时键」取（评审遗留第 1 条：两个发起并发互不覆盖），没有（人在
/// 对话页发的新会话）再看这家智能体的下一个新会话。
pub(crate) fn take_for_session_start(
    pending_session_id: &str,
    agent_id: &str,
    resuming: bool,
) -> Option<String> {
    if resuming {
        take_for_spawn(pending_session_id, agent_id, true)
    } else {
        take_for_spawn_key(pending_session_id)
            .or_else(|| take_for_spawn(pending_session_id, agent_id, false))
    }
}

/// v0.10.3 需求23：起会话该带的档位（一次性意图 → 继承）：一次性意图（发起键 / 智能体
/// 槽位）取不到、且是**新会话**时，带上这家智能体「最近一次选择」的档位（`last_selected`，
/// 调用方从 state.json 读）；**续聊永不继承**——档位由 Pi 按这个会话自己的记录恢复。
/// 纯函数（不做 IO、不动登记表），调用方是 [`crate::pi_rpc_runtime`] 的 spawn 装配。
pub(crate) fn take_with_inheritance(
    pending_session_id: &str,
    agent_id: &str,
    resuming: bool,
    last_selected: Option<String>,
) -> Option<String> {
    take_for_session_start(pending_session_id, agent_id, resuming).or_else(|| {
        if resuming {
            None
        } else {
            last_selected
        }
    })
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

    /// 评审遗留第 1 条：发起按「这一次发起的临时键」登记档位——两个键并发登记互不
    /// 覆盖；一个发起失败只清自己的键，不影响另一个；起会话时按键取走，一次性。
    /// 不清场（登记表全局共享，并行时清场会扫掉别的用例刚记的档位）：断言只认自己的键。
    #[test]
    fn spawn_keys_register_independently_and_a_failure_clears_only_its_own() {
        let _serial = serial();
        // 两个发起几乎同时、档位不同：各记各的键，后登记的覆盖不了先登记的。
        set_for_spawn_key("pending-a", "high");
        set_for_spawn_key("pending-b", "low");
        assert_eq!(take_for_spawn_key("pending-a").as_deref(), Some("high"));
        // 一个发起失败只清自己的键：另一个的档位还在，起会话时照常取到。
        clear_for_spawn_key("pending-b");
        assert_eq!(take_for_spawn_key("pending-a"), None, "一次性：取走即失效");
        set_for_spawn_key("pending-a", "high");
        set_for_spawn_key("pending-b", "low");
        clear_for_spawn_key("pending-a");
        assert_eq!(
            take_for_spawn_key("pending-b").as_deref(),
            Some("low"),
            "清了一个键，另一个的档位不受影响"
        );
        assert_eq!(take_for_spawn_key("pending-b"), None);
        // 清不存在的键不出事。
        clear_for_spawn_key("nope");
        assert_eq!(take_for_spawn_key("nope"), None);
    }

    /// 起会话取档位的唯一入口：新会话先按发起临时键，没有再看智能体的下一个新会话；
    /// 续聊只认会话自己的。发起临时键优先于智能体槽位（评审遗留第 1 条）。
    /// 不清场（同上）：键与智能体号都用自己的，别的用例不碰。
    #[test]
    fn session_start_prefers_the_spawn_key_over_the_agent_slot() {
        let _serial = serial();
        // 同一家智能体：一个发起临时键带着 high，另一个（对话页发的）记了 low。
        set_for_spawn_key("pending-a", "high");
        set_for_next_new_session("jishu", "low");
        // 发起的那个会话起来：按自己的键取，不误领智能体槽位上的。
        assert_eq!(
            take_for_session_start("pending-a", "jishu", false).as_deref(),
            Some("high")
        );
        // 对话页发的那个新会话起来：发起键上没有它的，取智能体槽位。
        assert_eq!(
            take_for_session_start("pending-b", "jishu", false).as_deref(),
            Some("low")
        );
        assert_eq!(take_for_session_start("pending-c", "jishu", false), None);
        // 续聊：只认会话自己的，新会话的两条路都不取。
        set_for_session("sess-a", "max");
        set_for_spawn_key("sess-a", "high");
        set_for_next_new_session("jishu", "low");
        assert_eq!(
            take_for_session_start("sess-a", "jishu", true).as_deref(),
            Some("max")
        );
    }

    /// v0.10.3 需求23：新会话继承「最近一次选择」——一次性意图优先于继承；新会话没有
    /// 一次性意图时带上继承值；**续聊永不继承**（Pi 按会话自己的记录恢复）；没选过 → None。
    /// 不清场（登记表全局共享）：键与智能体号都用自己的，别的用例不碰。
    #[test]
    fn a_new_session_inherits_the_last_selection_when_no_intent_is_registered() {
        let _serial = serial();
        // 没选过、也没登记过意图：None（新会话用模型自己的缺省档）。
        assert_eq!(
            take_with_inheritance("pending-x", "jishu-x", false, None),
            None
        );
        // 没有一次性意图 → 带上继承值。
        assert_eq!(
            take_with_inheritance("pending-y", "jishu-x", false, Some("max".into())).as_deref(),
            Some("max")
        );
        // 一次性意图优先于继承值（这一发起 / 这一新会话显式选的算数）。
        set_for_spawn_key("pending-z", "low");
        assert_eq!(
            take_with_inheritance("pending-z", "jishu-x", false, Some("max".into())).as_deref(),
            Some("low")
        );
        // 续聊永不继承：哪怕没有会话自己的意图，也不带继承值。
        set_for_session("sess-x1", "high");
        assert_eq!(
            take_with_inheritance("sess-x1", "jishu-x", true, Some("max".into())).as_deref(),
            Some("high"),
            "续聊只认会话自己的意图"
        );
        assert_eq!(
            take_with_inheritance("sess-x2", "jishu-x", true, Some("max".into())),
            None,
            "续聊没有自己的意图时也不继承（Pi 按会话记录恢复）"
        );
    }
}
