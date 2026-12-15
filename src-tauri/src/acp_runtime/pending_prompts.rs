//! 进行中的回合里「等人回答」的请求登记簿：提问（`InteractionRequest`）和审批（`ApprovalRequest`）
//! 发往界面的那一刻记在这里，答上去或回合结束的那一刻销。
//!
//! 为什么要它：这两类请求原先只活在两处——界面页面上的队列（组件里的 state）和引擎进程里挂起的那一个。
//! 人切到别的页面（页面整个卸掉）再回来，页面上的队列没了，可引擎还在等：会话一直显示处理中，
//! 消息里只剩一张只读的「（未回答）」卡，谁也答不了。页面打开一个会话时问一次这里
//! （`chat_pending_prompts`），挂着的请求原样还给页面，活卡回来、人答得了。
//!
//! 只记发往界面的事件（过了事件门的）：引擎私下问主智能体、由指挥台自己路由的那些轮次，事件门
//! 扣着不发给界面，也不进这里。

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use crate::agent::normalized::NormalizedEvent;

/// 一条等人回答的请求：和当初发给页面的那个事件同一个形状（页面照直播那条路把它画成卡）。
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct PendingPrompt {
    pub agent_id: String,
    pub session_id: String,
    pub event: NormalizedEvent,
}

type Book = HashMap<String, Vec<PendingPrompt>>;

fn book() -> &'static Mutex<Book> {
    static BOOK: OnceLock<Mutex<Book>> = OnceLock::new();
    BOOK.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 这条事件是等人回答的请求时，它的请求号。
fn request_id_of(event: &NormalizedEvent) -> Option<&str> {
    match event {
        NormalizedEvent::InteractionRequest { request_id, .. }
        | NormalizedEvent::ApprovalRequest { request_id, .. } => Some(request_id),
        _ => None,
    }
}

/// 一批发往页面的事件过这里：提问 / 审批记下（同一个请求号只记一条），回合结束把这场会话的全销掉
///（回合都结束了，就没有还在等人的请求——中止时运行时先给挂着的请求回「取消」再收场）。
pub(crate) fn observe(agent_id: &str, session_id: &str, events: &[NormalizedEvent]) {
    let mut lock = book().lock().unwrap_or_else(|e| e.into_inner());
    for event in events {
        let Some(request_id) = request_id_of(event) else {
            if matches!(event, NormalizedEvent::TurnComplete { .. }) {
                lock.remove(session_id);
            }
            continue;
        };
        let list = lock.entry(session_id.to_string()).or_default();
        let already = list
            .iter()
            .any(|prompt| request_id_of(&prompt.event) == Some(request_id));
        if already {
            continue;
        }
        list.push(PendingPrompt {
            agent_id: agent_id.to_string(),
            session_id: session_id.to_string(),
            event: event.clone(),
        });
    }
}

/// 这个会话此刻挂着的全部请求（照发出去的先后）。
pub(crate) fn list(session_id: &str) -> Vec<PendingPrompt> {
    book()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(session_id)
        .cloned()
        .unwrap_or_default()
}

/// 答上去了：销这一条。
pub(crate) fn remove(session_id: &str, request_id: &str) {
    let mut lock = book().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(list) = lock.get_mut(session_id) {
        list.retain(|prompt| request_id_of(&prompt.event) != Some(request_id));
        if list.is_empty() {
            lock.remove(session_id);
        }
    }
}

/// 这场会话的进程都不在了：登记簿里的残留一并销。
pub(crate) fn forget(session_id: &str) {
    book()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(session_id);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn question(id: &str) -> NormalizedEvent {
        NormalizedEvent::InteractionRequest {
            request_id: id.to_string(),
            prompt: "红色还是蓝色？".to_string(),
            options: vec![],
            allow_multiple: false,
            allow_custom_text: false,
            required: true,
            transport: Default::default(),
            origin: Default::default(),
            delivery_hint: Default::default(),
            correlation: None,
        }
    }

    fn approval(id: &str) -> NormalizedEvent {
        NormalizedEvent::ApprovalRequest {
            request_id: id.to_string(),
            approval_kind: crate::agent::normalized::ApprovalKind::Command,
            payload: serde_json::Value::Null,
        }
    }

    fn complete() -> NormalizedEvent {
        NormalizedEvent::TurnComplete {
            reason: crate::agent::normalized::TurnEndReason::Complete,
            usage: None,
        }
    }

    #[test]
    fn a_question_sent_to_the_page_stays_until_answered_or_the_turn_ends() {
        // 进程级的登记簿：每条用例用自己的会话号，并行跑互不串台
        let sid = "sess-stays";
        observe("jishu-self", sid, &[question("q1")]);
        // 同一条重发不重复记
        observe("jishu-self", sid, &[question("q1")]);
        observe("jishu-self", sid, &[approval("a1"), question("q2")]);
        let listed = list(sid);
        assert_eq!(
            listed
                .iter()
                .map(|p| request_id_of(&p.event))
                .collect::<Vec<_>>(),
            vec![Some("q1"), Some("a1"), Some("q2")]
        );
        assert!(listed
            .iter()
            .all(|p| p.agent_id == "jishu-self" && p.session_id == sid));
        // 答上去一条，其余照旧
        remove(sid, "a1");
        assert_eq!(list(sid).len(), 2);
        // 回合结束：这场会话的全销；别的会话不受影响
        observe("jishu-self", "sess-2", &[question("other")]);
        observe("jishu-self", sid, &[complete()]);
        assert!(list(sid).is_empty());
        assert_eq!(list("sess-2").len(), 1);
    }

    #[test]
    fn a_turn_end_in_the_same_batch_clears_what_came_before_it_not_what_comes_after() {
        let sid = "sess-same-batch";
        observe(
            "jishu-self",
            sid,
            &[question("q1"), complete(), question("q2")],
        );
        let listed = list(sid);
        assert_eq!(
            listed
                .iter()
                .map(|p| request_id_of(&p.event))
                .collect::<Vec<_>>(),
            vec![Some("q2")]
        );
        forget(sid);
        assert!(list(sid).is_empty());
    }

    #[test]
    fn other_events_are_ignored() {
        let sid = "sess-noise";
        observe(
            "jishu-self",
            sid,
            &[
                NormalizedEvent::TextDelta { delta: "x".into() },
                NormalizedEvent::ThinkingLevelChanged {
                    level: "high".into(),
                },
            ],
        );
        assert!(list(sid).is_empty());
    }
}
