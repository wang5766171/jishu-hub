//! v0.10.1 需求6：聚合会话——数据类型与纯函数。
//!
//! **聚合会话**（[`HandoffSession`]）是 hub 侧的一条记录：把同一段对话里几家智能体各自的
//! 原生会话按先后串起来。各家智能体自己的记录照旧在它自己的地盘，hub 只是在上面加一层把它们
//! 连起来。只在切换智能体的那一刻产生；从没切换过的会话不多任何东西（E44）。
//!
//! **分段**（[`HandoffSegment`]）是一家智能体在这段对话里连续做的那一段：谁做的、它这一段的
//! 原生会话号、起止时间、切到这一段的原因。
//!
//! - 显示按时间：每一段取它原生会话消息列表里 [`start_index`, `end_index`) 那一段。当前一段的
//!   `end_index` 为空（到末尾）。
//! - **切回之前用过的智能体**（E41）是新的分段：智能体和原生会话号都和它前一段相同，`start_index`
//!   是那时它原生会话的消息条数——前一段 [0, n)、后一段 [n, ∞)，两段拼起来就是它的原生会话。
//! - **会话号待定**（E42）：新一段的原生会话号要等它发出第一条消息才有。在这之前分段记的是 hub
//!   预先分配的临时键（`pending-<uuid>`，`pending` 为真）——沿用现有临时键机制：界面把它当会话键
//!   交给发送入口，真实会话号解析出来后换成真实号。
//!
//! 时间一律是 unix 毫秒（i64）；落库与跨端传输统一 snake_case。

use serde::{Deserialize, Serialize};

/// 命令层错误的前缀（前端按前缀分支，后面跟一句人话）：
/// - 这一轮还在回复，先等它结束或先停止；
pub const ERR_HANDOFF_BUSY: &str = "HANDOFF_BUSY:";
/// - 目标智能体现在不能用（没装……）；
pub const ERR_HANDOFF_UNUSABLE: &str = "HANDOFF_UNUSABLE:";
/// - 步骤还在执行，要换人重做得先停下它；
pub const ERR_STEP_NOT_SETTLED: &str = "STEP_NOT_SETTLED:";
/// - 换执行者重做要选一个和现在不同的执行者。
pub const ERR_SAME_EXECUTOR: &str = "SAME_EXECUTOR:";

/// 时间线上「这一步改由别的执行者重做」的事件种类。
pub const EVENT_STEP_REDO_SWITCHED: &str = "step_redo_switched";

/// 聚合会话的来源。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum HandoffOrigin {
    /// 普通会话。
    Conversation,
    /// 任务的某一步的会话。
    Step { task_id: String, step_id: String },
}

impl HandoffOrigin {
    /// 步骤来源的步骤号；普通会话 → 空。
    pub fn step_id(&self) -> Option<&str> {
        match self {
            HandoffOrigin::Conversation => None,
            HandoffOrigin::Step { step_id, .. } => Some(step_id),
        }
    }

    /// 步骤来源的任务号；普通会话 → 空。
    pub fn task_id(&self) -> Option<&str> {
        match self {
            HandoffOrigin::Conversation => None,
            HandoffOrigin::Step { task_id, .. } => Some(task_id),
        }
    }
}

/// 聚合会话的一家智能体连续做的一段。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HandoffSegment {
    /// 从 0 数，按先后。
    pub index: u32,
    pub agent_id: String,
    /// 这一段的原生会话号；`pending` 为真时是临时键（真实会话号还没出来）。
    pub session_key: String,
    /// 这一段还没有原生会话号（还没发出过消息）：`session_key` 是临时键。
    pub pending: bool,
    pub start_at: i64,
    /// 当前一段没有结束时间。
    pub end_at: Option<i64>,
    /// 这一段覆盖它原生会话消息列表的 [`start_index`, `end_index`)。
    pub start_index: u32,
    /// 当前一段为空（到末尾）。
    pub end_index: Option<u32>,
    /// 切到这一段的时刻；第一段为空。
    pub switch_at: Option<i64>,
    /// 从哪家智能体切过来；第一段为空。
    pub switched_from: Option<String>,
    /// 切到这一段的原因（没写为空）。
    pub reason: Option<String>,
    /// 这一段的第一条**发出的**消息后面要附那段内部提示词（H7：只挂这一条；取走即清）。
    pub handoff_pending: bool,
    /// 那段内部提示词的原文（说明卡点开看的就是它；里面带着接手之前各段原会话记录的路径，D16 乙）。
    pub handoff_text: Option<String>,
    /// **这一版之前**切换时 hub 另抄的那份全文记录（`handoffs/` 下的 Markdown）。D16 乙之后不再写：
    /// 新分段这两列都是空；旧档案里的分段还有值——界面上那一行照旧看得到，删会话时文件跟着删。
    pub record_path: Option<String>,
    pub record_chars: Option<usize>,
    /// 步骤来源：这一段怎么收场的（步骤状态的落库名）；普通会话为空。
    pub status: Option<String>,
    /// 步骤来源：这一段的产出摘要；普通会话为空。
    pub result_summary: Option<String>,
    /// 读的时候算出来、不落库：那段内部提示词实际挂在这一段的第几条用户消息上（从 0 数）；
    /// 还没发出、或这一段没带过内部提示词 → 空。
    #[serde(default)]
    pub carried_user_ordinal: Option<u32>,
    /// 读的时候算出来、不落库：这一段有几轮（用户消息的条数）；没算过 → 空。
    #[serde(default)]
    pub turns: Option<u32>,
}

impl HandoffSegment {
    /// 这一段在原生会话消息列表里的结束下标；当前一段没有上界。
    pub fn end_index_or_max(&self) -> usize {
        self.end_index.map_or(usize::MAX, |end| end as usize)
    }

    /// 新的第一段：从一条已有的原生会话包起来，到 `now` 为止共 `message_count` 条消息。
    pub fn first(
        agent_id: &str,
        session_key: &str,
        start_at: i64,
        end_at: i64,
        message_count: usize,
    ) -> HandoffSegment {
        HandoffSegment {
            index: 0,
            agent_id: agent_id.to_string(),
            session_key: session_key.to_string(),
            pending: false,
            start_at,
            end_at: Some(end_at),
            start_index: 0,
            end_index: Some(message_count.min(u32::MAX as usize) as u32),
            switch_at: None,
            switched_from: None,
            reason: None,
            handoff_pending: false,
            handoff_text: None,
            record_path: None,
            record_chars: None,
            status: None,
            result_summary: None,
            carried_user_ordinal: None,
            turns: None,
        }
    }

    /// 接在后面的新一段：还没有会话号（`pending` 为真，`session_key` 是预先分配的临时键）。
    #[allow(clippy::too_many_arguments)]
    pub fn fresh(
        index: u32,
        agent_id: &str,
        session_key: &str,
        pending: bool,
        start_at: i64,
        start_index: usize,
        switched_from: &str,
        reason: Option<&str>,
    ) -> HandoffSegment {
        HandoffSegment {
            index,
            agent_id: agent_id.to_string(),
            session_key: session_key.to_string(),
            pending,
            start_at,
            end_at: None,
            start_index: start_index.min(u32::MAX as usize) as u32,
            end_index: None,
            switch_at: Some(start_at),
            switched_from: Some(switched_from.to_string()),
            reason: reason
                .map(str::trim)
                .filter(|r| !r.is_empty())
                .map(str::to_string),
            handoff_pending: false,
            handoff_text: None,
            record_path: None,
            record_chars: None,
            status: None,
            result_summary: None,
            carried_user_ordinal: None,
            turns: None,
        }
    }
}

/// 聚合会话：同一段对话里几家智能体各自的原生会话，按先后串起来。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HandoffSession {
    pub id: String,
    /// 聚合会话属于一个项目（换项目不做）。
    pub project_path: String,
    pub project_encoded: String,
    /// 列表里、会话头上显示的标题（标题一个，E43）。
    pub title: String,
    /// 聚合会话最后在用的那家智能体：列表里列在它名下。
    pub current_agent_id: String,
    pub origin: HandoffOrigin,
    pub created_at: i64,
    pub updated_at: i64,
    pub segments: Vec<HandoffSegment>,
}

/// 这家智能体在这些分段里最近做完的一段（切回去时接着它的原生会话聊；最后一段是当前一段，
/// 不算）。还没发出过消息的空段不算——它没有可以接回去的会话。
pub(crate) fn last_finished_segment_of<'a>(
    segments: &'a [HandoffSegment],
    agent_id: &str,
) -> Option<&'a HandoffSegment> {
    segments
        .iter()
        .take(segments.len().saturating_sub(1))
        .rev()
        .find(|segment| segment.agent_id == agent_id && !segment.pending)
}

impl HandoffSession {
    /// 当前一段（最后一段）。
    pub fn current(&self) -> Option<&HandoffSegment> {
        self.segments.last()
    }

    /// 聚合会话里有没有哪家智能体出现过（第一段也算）。
    #[cfg(test)]
    pub fn has_agent(&self, agent_id: &str) -> bool {
        self.segments
            .iter()
            .any(|segment| segment.agent_id == agent_id)
    }

    /// 已结束的分段（按先后）。当前一段不在里面。
    pub fn closed_segments(&self) -> impl Iterator<Item = &HandoffSegment> {
        self.segments
            .iter()
            .take(self.segments.len().saturating_sub(1))
    }
}

/// 会话列表归属用的反查结果（H2 / H4）：这家智能体名下哪些原生会话已经被收进聚合会话。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AbsorbedSegment {
    pub handoff_id: String,
    pub index: u32,
    pub session_key: String,
    pub pending: bool,
    /// 是不是聚合会话的当前一段——只有当前一段列在这家智能体名下。
    pub current: bool,
}

/// 切换智能体之前的那条原生会话要不要先停一下（E33）：回合进行中不能切。
pub fn busy_error(what: &str) -> String {
    format!("{ERR_HANDOFF_BUSY}{what}正在回复，先等这一轮结束或先停止再切换智能体")
}

/// 用户消息的可见文字（第一个文本块；没有 → 空）。
pub fn user_text(message: &crate::session::Message) -> &str {
    message
        .content
        .iter()
        .find_map(|block| match block {
            crate::session::ContentBlock::Text { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .unwrap_or("")
}

/// 这条消息是不是用户发的话（看得见文字的）。
pub fn is_user_message(message: &crate::session::Message) -> bool {
    message.role == "user" && !user_text(message).trim().is_empty()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn segment(index: u32, agent: &str, key: &str, pending: bool) -> HandoffSegment {
        let mut segment = HandoffSegment::fresh(
            index,
            agent,
            key,
            pending,
            1_000 + i64::from(index),
            0,
            "a",
            None,
        );
        segment.index = index;
        segment
    }

    /// 切回去时接着哪家智能体的哪一段：最近做完的那一段，还没发出过消息的空段不算。
    #[test]
    fn last_finished_segment_skips_empty_pending_ones() {
        let mut session = HandoffSession {
            id: "h1".into(),
            project_path: "D:/p".into(),
            project_encoded: "--D--p--".into(),
            title: "标题".into(),
            current_agent_id: "c".into(),
            origin: HandoffOrigin::Conversation,
            created_at: 1,
            updated_at: 3,
            segments: vec![
                segment(0, "a", "sa", false),
                segment(1, "b", "sb", false),
                segment(2, "c", "pending-x", true),
            ],
        };
        assert_eq!(
            last_finished_segment_of(&session.segments, "a").map(|s| s.index),
            Some(0)
        );
        assert_eq!(
            last_finished_segment_of(&session.segments, "b").map(|s| s.index),
            Some(1)
        );
        // 当前一段即使是这家、即使已经有会话号，也不算「做完的一段」。
        assert_eq!(last_finished_segment_of(&session.segments, "c"), None);
        assert!(session.has_agent("c") && !session.has_agent("z"));

        // 切回 a 之后再切走：a 有两段，取最近的一段。
        session.segments.push(segment(3, "a", "sa", false));
        session.segments.push(segment(4, "d", "pending-y", true));
        assert_eq!(
            last_finished_segment_of(&session.segments, "a").map(|s| s.index),
            Some(3)
        );
        let closed: Vec<u32> = session.closed_segments().map(|s| s.index).collect();
        assert_eq!(closed, [0, 1, 2, 3]);
        assert_eq!(session.current().map(|s| s.index), Some(4));
    }

    /// 来源的两个取值方法；第一段与接在后面的段的字段。
    #[test]
    fn origin_accessors_and_segment_constructors() {
        let step = HandoffOrigin::Step {
            task_id: "t".into(),
            step_id: "s".into(),
        };
        assert_eq!(step.task_id(), Some("t"));
        assert_eq!(step.step_id(), Some("s"));
        assert_eq!(HandoffOrigin::Conversation.task_id(), None);
        assert_eq!(HandoffOrigin::Conversation.step_id(), None);
        // 线上的形状：带 kind 标签、snake_case。
        assert_eq!(
            serde_json::to_value(&step).unwrap(),
            serde_json::json!({"kind": "step", "task_id": "t", "step_id": "s"})
        );

        let first = HandoffSegment::first("a", "sa", 10, 20, 7);
        assert_eq!(
            (first.index, first.end_at, first.end_index),
            (0, Some(20), Some(7))
        );
        assert_eq!(first.end_index_or_max(), 7);
        assert!(!first.pending && !first.handoff_pending && first.switched_from.is_none());

        let next = HandoffSegment::fresh(1, "b", "pending-k", true, 30, 0, "a", Some("  "));
        assert!(next.pending);
        assert_eq!(next.reason, None, "只有空白的原因按没写处理");
        assert_eq!(next.switch_at, Some(30));
        assert_eq!(next.switched_from.as_deref(), Some("a"));
        assert_eq!(next.end_index_or_max(), usize::MAX, "当前一段没有上界");
        assert_eq!(
            serde_json::to_value(&next).unwrap()["switched_from"],
            serde_json::json!("a")
        );
    }

    /// 错误前缀稳定（前端按它分支）。
    #[test]
    fn error_prefixes_are_stable() {
        assert!(busy_error("这一段").starts_with("HANDOFF_BUSY:"));
        assert!(busy_error("这一段").contains("先等这一轮结束"));
        assert_eq!(ERR_HANDOFF_UNUSABLE, "HANDOFF_UNUSABLE:");
        assert_eq!(ERR_STEP_NOT_SETTLED, "STEP_NOT_SETTLED:");
        assert_eq!(ERR_SAME_EXECUTOR, "SAME_EXECUTOR:");
    }
}
