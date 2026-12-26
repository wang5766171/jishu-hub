//! 主会话消息的**身份**（v0.10.3 需求30，方案 B）：四个壳判断「这条消息 / 这一轮是谁落进来的、是什么」
//! 的唯一入口。用户原话：「区分出引擎和我的消息，引擎的消息进入单独的处理，我的消息和普通会话一样」；
//! 不变量：凡是用户在主会话里看到、回答的东西，一律遵守普通会话语义；引擎的一切特殊处理只能发生在用户
//! 看不见的地方（记在开发文档任务指挥台一节的硬约束里）。
//!
//! 会话本体没分叉——分派者（主智能体）的会话就是一条 pi 会话 JSONL，分叉的是外面那层壳：事件门（这一轮
//! 的事件发不发界面）、回放投影（读盘时哪些轮次不给人看、往来卡片归谁）、等待回音（引擎等分派者答多久）、
//! 记忆取项目（注入记忆按哪个项目取）。以前四个壳各自认：事件门按内存里 `pending_dispatch` 的 kind 字符串、
//! 回放投影按消息正文里的 `<JISHU-LEAD-TURN kind="…">` 标记、角标按话术块标记、记忆按会话号——同一个事实
//! （这条是引擎的、是哪一轮、为哪个任务）散在四处各猜各的，B1 / 需求2 批次06 / 需求26 / B4 四条 bug 的根子
//! 都是壳和本体的语义没对齐。
//!
//! 现在一处定义、四处只读：
//!
//! - [`LeadIdentity`]：origin（user / engine / hub）+ kind（出方案几种 / 复核 / 裁决 / 转述 / 提问 / 处置 /
//!   完成汇报 / 停下转告 …）+ 请求号（这一轮是第几次「问分派者」）+ 任务号 + 轮次序号；
//! - 读盘（消息）：[`lead_message_identity`]——引擎轮次认消息开头的结构化头（新写法带 kind / request / task，
//!   老写法只带 kind，都认；见 [`parse_lead_turn_header`]），机枢代送的（完成汇报 / 停下转告）认话术块标记；
//!   普通消息 → `None`（= 人在说话，普通会话语义）；
//! - 直播（轮次）：[`super::service::CommandCenterService::lead_turn_identity`]——引擎正问着分派者的那一轮，从
//!   运行态的等回音记录取（同一份身份在 [`engine_turn_header`] 里写进了消息开头，读盘读得回来）。
//!
//! 元数据落在哪：pi 的会话条目本身可以带自定义字段（读盘保留、追加不改旧行，实测见需求30 的 01），但这一版
//! 引擎的 RPC `prompt` 只收 message / images / streamingBehavior，没有把字段挂到条目上的通道；所以身份随消息
//! 正文走——升级现有标记为可解析的头块，老会话文件（只有 `kind=`）照旧认（代定 E(需求30)-1）。

use crate::agent::internal_prompts;
use crate::session::{ContentBlock, Message};

use super::model::DispatcherTurn;
use super::service::EngineTurnView;

/// 这条消息 / 这一轮是谁落进主会话的。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LeadOrigin {
    /// 人在打字：普通会话语义，四个壳一律不特殊处理。
    User,
    /// 引擎私下问分派者的那一轮（出方案 / 复核 / 裁决 / 转述 / 提问 / 处置……）。
    Engine,
    /// 机枢代送的话（任务完成后的汇报引子、停下等人时的转告）：走「人说话」的路，但角标画「机枢」。
    Hub,
}

/// 这一条是什么（引擎轮次按 `DispatcherTurn` 的 kind；机枢代送的按话术块）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum LeadKind {
    Dispatch,
    Replan,
    Batch,
    Review,
    Decide,
    Relay,
    Ask,
    Handle,
    ReplanConfirm,
    /// 任务完成后的汇报（`completion.rs`）。
    Completion,
    /// 任务停下等人时的转告（stop report）。
    Stop,
    /// 人在主会话里说话的那一轮（直播的会话级身份：没有引擎的轮次在跑）。普通会话语义。
    Talk,
    /// 标记里写了不认识的 kind、或没写（人手打内部标记才会这样）：照旧按「藏着的轮次」处理——回放和直播
    /// 才一致：两边都不给人看。
    Unknown(String),
}

impl LeadKind {
    /// 按字面认 kind；不认识的（含空串）记 [`LeadKind::Unknown`]，行为与以前「不是出方案就藏」一致。
    pub(crate) fn parse(kind: &str) -> LeadKind {
        match kind {
            DispatcherTurn::DISPATCH => LeadKind::Dispatch,
            DispatcherTurn::REPLAN => LeadKind::Replan,
            DispatcherTurn::BATCH => LeadKind::Batch,
            DispatcherTurn::REVIEW => LeadKind::Review,
            DispatcherTurn::DECIDE => LeadKind::Decide,
            DispatcherTurn::RELAY => LeadKind::Relay,
            DispatcherTurn::ASK => LeadKind::Ask,
            DispatcherTurn::HANDLE => LeadKind::Handle,
            DispatcherTurn::REPLAN_CONFIRM => LeadKind::ReplanConfirm,
            "completion" => LeadKind::Completion,
            "stop" => LeadKind::Stop,
            other => LeadKind::Unknown(other.to_string()),
        }
    }

    /// kind 的字面（引擎轮次 = `DispatcherTurn` 常量；机枢的 = completion / stop）。日志用。
    pub(crate) fn as_str(&self) -> &str {
        match self {
            LeadKind::Dispatch => DispatcherTurn::DISPATCH,
            LeadKind::Replan => DispatcherTurn::REPLAN,
            LeadKind::Batch => DispatcherTurn::BATCH,
            LeadKind::Review => DispatcherTurn::REVIEW,
            LeadKind::Decide => DispatcherTurn::DECIDE,
            LeadKind::Relay => DispatcherTurn::RELAY,
            LeadKind::Ask => DispatcherTurn::ASK,
            LeadKind::Handle => DispatcherTurn::HANDLE,
            LeadKind::ReplanConfirm => DispatcherTurn::REPLAN_CONFIRM,
            LeadKind::Completion => "completion",
            LeadKind::Stop => "stop",
            LeadKind::Talk => "talk",
            LeadKind::Unknown(raw) => raw,
        }
    }

    /// 出方案的轮次（dispatch / replan / batch）：思考与工具给人看、写给引擎的文字不给看。
    pub(crate) fn is_plan(&self) -> bool {
        matches!(
            self,
            LeadKind::Dispatch | LeadKind::Replan | LeadKind::Batch
        )
    }

    /// 主会话可能在这一轮里出提问卡把事带到人面前的三种（人工审核的转述 / 全托管高风险的提问 / 处置）：
    /// 等回音时卡挂着就续等（`launcher.rs` 的 `wait_dispatcher_reply`）。
    pub(crate) fn asks_user(&self) -> bool {
        matches!(self, LeadKind::Relay | LeadKind::Ask | LeadKind::Handle)
    }
}

/// 主会话里一条消息（读盘）或一个正跑着的轮次（直播）的身份。四个壳只读它，不再各自认标记 / 字符串。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LeadIdentity {
    pub origin: LeadOrigin,
    pub kind: LeadKind,
    /// 这一轮是第几次「问分派者」（`Runtime::next_ask_seq` 发的号；等回音的记录 `PendingDispatch::seq`、
    /// 追踪 `Tracked::ask` 认的就是它）。读盘从头的 `request=` 取；机枢代送的 / 人的没有。
    pub request_id: Option<u64>,
    /// 为哪个任务（记忆取项目按它取任务的项目集合）。读盘从头的 `task=` 取。
    pub task_id: Option<String>,
    /// 轮次序号（`TurnTracker::seq`，回合结束带着它交给引擎认「是哪一轮结束的」）。只有直播的身份有。
    pub turn_seq: Option<u64>,
}

impl LeadIdentity {
    /// 引擎问分派者的某一轮（kind 的字面来自 `DispatcherTurn` 常量）；号与任务在调用处补。
    pub(crate) fn engine(kind: &str) -> LeadIdentity {
        LeadIdentity {
            origin: LeadOrigin::Engine,
            kind: LeadKind::parse(kind),
            request_id: None,
            task_id: None,
            turn_seq: None,
        }
    }

    /// 机枢代送的一条（完成汇报 / 停下转告）。
    pub(crate) fn hub(kind: LeadKind) -> LeadIdentity {
        LeadIdentity {
            origin: LeadOrigin::Hub,
            kind,
            request_id: None,
            task_id: None,
            turn_seq: None,
        }
    }

    /// 人在主会话里说话的那一轮（直播的会话级身份）：任务号在，没有引擎的轮次。记忆取项目按它的任务号。
    pub(crate) fn talk(task_id: &str, turn_seq: Option<u64>) -> LeadIdentity {
        LeadIdentity {
            origin: LeadOrigin::User,
            kind: LeadKind::Talk,
            request_id: None,
            task_id: Some(task_id.to_string()),
            turn_seq,
        }
    }

    /// 是不是引擎私下问分派者的那一轮。
    pub(crate) fn is_engine_turn(&self) -> bool {
        self.origin == LeadOrigin::Engine
    }

    /// 出方案的轮次（引擎的、且 kind 是 dispatch / replan / batch）。
    pub(crate) fn is_plan_turn(&self) -> bool {
        self.is_engine_turn() && self.kind.is_plan()
    }

    /// 这一轮界面上怎么对待——事件门放行口径的单一来源之一（[`EngineTurnView::event_reaches_ui`] 管事件，
    /// 这里管轮次）：不是引擎的轮次一切照常；出方案的轮次思考与工具给人看；其余引擎轮次藏。
    pub(crate) fn view(&self) -> EngineTurnView {
        if !self.is_engine_turn() {
            EngineTurnView::NotEngine
        } else if self.is_plan_turn() {
            EngineTurnView::PlanVisible
        } else {
            EngineTurnView::Hidden
        }
    }

    /// 出方案轮次开头那条「正在出方案…」分隔线的标题（只在直播期间存在）。不是出方案的轮次 → `None`。
    pub(crate) fn plan_title(&self) -> Option<&'static str> {
        match &self.kind {
            LeadKind::Dispatch => Some("正在出方案…"),
            LeadKind::Replan => Some("正在调整方案…"),
            LeadKind::Batch => Some("正在安排下一批…"),
            _ => None,
        }
    }

    /// 出方案轮次超时之后分隔线的说法（v0.10.1 需求4 L3）。不是出方案的轮次 → `None`。
    pub(crate) fn plan_timeout_title(&self) -> Option<&'static str> {
        match &self.kind {
            LeadKind::Dispatch => {
                Some("出方案超时，已不再等待（主智能体这一轮还在跑，可以点停止）")
            }
            LeadKind::Replan => {
                Some("调整方案超时，已不再等待（主智能体这一轮还在跑，可以点停止）")
            }
            LeadKind::Batch => {
                Some("安排下一批超时，已不再等待（主智能体这一轮还在跑，可以点停止）")
            }
            _ => None,
        }
    }
}

/// 读盘：这条消息的身份。引擎轮次（任一文字块以 `<JISHU-LEAD-TURN` 开头）→ 引擎身份（头的属性认得多少
/// 算多少，老文件只有 kind）；机枢代送的（正文含完成汇报 / 停下转告的话术块标记）→ 机枢身份；其余 → `None`
/// （人在说话：普通会话语义）。
///
/// 只认 user 位的消息：引擎的话和机枢代送的话都落在 user 位（它们对分派者来说就是「对方说的」）。
pub(crate) fn lead_message_identity(message: &Message) -> Option<LeadIdentity> {
    if message.role != "user" {
        return None;
    }
    let identity = message.content.iter().find_map(|block| {
        let ContentBlock::Text { text, .. } = block else {
            return None;
        };
        parse_lead_turn_header(text)
    });
    if identity.is_some() {
        return identity;
    }
    message.content.iter().find_map(|block| {
        let ContentBlock::Text { text, .. } = block else {
            return None;
        };
        hub_message_kind(text).map(LeadIdentity::hub)
    })
}

/// 机枢代送的话按话术块标记认：完成汇报 → [`LeadKind::Completion`]，停下转告 → [`LeadKind::Stop`]；都不是 → `None`。
/// （调整方案交回主会话改的那句〔需求3 批次05〕也是机枢落的，但没有任何壳特殊处理它、也不画角标——
/// 那是需求3 批次05 的现状，这里不认它。）
pub(crate) fn hub_message_kind(text: &str) -> Option<LeadKind> {
    if text.contains(internal_prompts::TASK_COMPLETION_OPEN) {
        Some(LeadKind::Completion)
    } else if text.contains(internal_prompts::TASK_STOPPED_REPORT_OPEN) {
        Some(LeadKind::Stop)
    } else {
        None
    }
}

/// 引擎轮次开头的结构化头（新写法）：`<JISHU-LEAD-TURN kind="review" request="17" task="t-…"></JISHU-LEAD-TURN>`。
/// `kind` 永远排第一——老写法的解析只认它排在最前；`request` / `task` 是 v0.10.3 需求30 加的，读盘读得回来，
/// 模型看到也只是一行元数据。
pub(crate) fn engine_turn_header(kind: &str, request_id: u64, task_id: &str) -> String {
    format!(
        "{LEAD} kind=\"{kind}\" request=\"{request_id}\" task=\"{task}\"{CLOSE}",
        LEAD = internal_prompts::LEAD_TURN_OPEN,
        kind = escape_attr(kind),
        task = escape_attr(task_id),
        CLOSE = internal_prompts::LEAD_TURN_CLOSE,
    )
}

/// 属性值里不能出现引号：换成 `&quot;`（kind 是固定词、任务号是 UUID，正常不会有；防的是手打）。
fn escape_attr(value: &str) -> String {
    value.replace('"', "&quot;")
}

/// 引擎轮次标记头里的身份（这条文字以 `<JISHU-LEAD-TURN` 开头才算；不是 → `None`）。
///
/// 认两头：新写法的属性 `key="value"`（带引号或不带都认，顺序不限）；老写法（v0.10.0 ~ v0.10.3 收口LM 之间的
/// 会话文件）只有 `kind=`、而且开头标记后**没有** `>`（`<JISHU-LEAD-TURN kind="review"></JISHU-LEAD-TURN>`）
/// ——头的属性段到第一个 `>` 或 `<` 为止，两种写法都切得出来。`kind` 读不到（没写 / 写坏了）记空串 →
/// [`LeadKind::Unknown`]，照旧是引擎轮次（两边都不给人看），与以前一致。
pub(crate) fn parse_lead_turn_header(text: &str) -> Option<LeadIdentity> {
    let rest = internal_prompts::engine_turn_rest(text)?;
    let head = rest.split(['>', '<']).next().unwrap_or("");
    let attrs = parse_attrs(head);
    let attr = |name: &str| {
        attrs
            .iter()
            .find(|(key, _)| *key == name)
            .map(|(_, value)| value.as_str())
    };
    let kind = attr("kind").unwrap_or("");
    Some(LeadIdentity {
        origin: LeadOrigin::Engine,
        kind: LeadKind::parse(kind),
        request_id: attr("request").and_then(|value| value.parse::<u64>().ok()),
        task_id: attr("task").map(str::to_string),
        turn_seq: None,
    })
}

/// 属性段里的 `key=value` 序列：value 带引号的到下一个引号，不带的到空白 / `<` / `>`；`=` 后允许空白。
fn parse_attrs(head: &str) -> Vec<(&str, String)> {
    let mut out = Vec::new();
    let mut rest = head.trim_start();
    while let Some(eq) = rest.find('=') {
        let key = rest[..eq].trim_end();
        if key.is_empty() || key.contains(char::is_whitespace) {
            break;
        }
        let after = rest[eq + 1..].trim_start();
        let (value, remaining) = match after.strip_prefix('"') {
            Some(quoted) => match quoted.find('"') {
                Some(end) => (quoted[..end].to_string(), &quoted[end + 1..]),
                None => break,
            },
            None => {
                let end = after
                    .find(|c: char| c.is_whitespace() || c == '<' || c == '>')
                    .unwrap_or(after.len());
                (after[..end].to_string(), &after[end..])
            }
        };
        out.push((key, unescape_attr(&value)));
        rest = remaining.trim_start();
    }
    out
}

fn unescape_attr(value: &str) -> String {
    value.replace("&quot;", "\"")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn identity_of(text: &str) -> Option<LeadIdentity> {
        parse_lead_turn_header(text)
    }

    #[test]
    fn header_round_trips_kind_request_and_task() {
        let header = engine_turn_header(DispatcherTurn::REVIEW, 17, "task-abc");
        assert_eq!(
            header,
            format!(
                "{} kind=\"review\" request=\"17\" task=\"task-abc\"{}",
                internal_prompts::LEAD_TURN_OPEN,
                internal_prompts::LEAD_TURN_CLOSE
            )
        );
        let identity = identity_of(&format!("{header}\n你是任务分派者。")).expect("引擎轮次");
        assert_eq!(identity.origin, LeadOrigin::Engine);
        assert_eq!(identity.kind, LeadKind::Review);
        assert_eq!(identity.request_id, Some(17));
        assert_eq!(identity.task_id.as_deref(), Some("task-abc"));
        // 剥标记（会话标题用）与「直播不交用户消息」的前缀判法都还认它。
        assert!(internal_prompts::is_engine_turn(&format!("{header}\n正文")));
    }

    #[test]
    fn legacy_markers_parse_to_the_same_turn_view() {
        // 老写法（开头标记后没有 `>`）、单测里的不带引号写法、没写 kind 的——都是引擎轮次，视图照旧。
        for (text, kind) in [
            (
                format!(
                    "{} kind=\"review\"{}\n复核",
                    internal_prompts::LEAD_TURN_OPEN,
                    internal_prompts::LEAD_TURN_CLOSE
                ),
                LeadKind::Review,
            ),
            (
                format!(
                    "{} kind=dispatch{}\n拆步",
                    internal_prompts::LEAD_TURN_OPEN,
                    internal_prompts::LEAD_TURN_CLOSE
                ),
                LeadKind::Dispatch,
            ),
            (
                format!(
                    "{} kind=\"handle\">\n{}\n处置",
                    internal_prompts::LEAD_TURN_OPEN,
                    internal_prompts::LEAD_TURN_CLOSE
                ),
                LeadKind::Handle,
            ),
            (
                format!(
                    "{}{}\n你是任务分派者……",
                    internal_prompts::LEAD_TURN_OPEN,
                    internal_prompts::LEAD_TURN_CLOSE
                ),
                LeadKind::Unknown(String::new()),
            ),
            (
                format!(
                    "{} kind=\"something-else\"{}\nx",
                    internal_prompts::LEAD_TURN_OPEN,
                    internal_prompts::LEAD_TURN_CLOSE
                ),
                LeadKind::Unknown("something-else".into()),
            ),
        ] {
            let identity = identity_of(&text).unwrap_or_else(|| panic!("认不出引擎轮次：{text}"));
            assert_eq!(identity.origin, LeadOrigin::Engine, "{text}");
            assert_eq!(identity.kind, kind, "{text}");
            assert_eq!(identity.request_id, None, "老文件没有请求号");
            assert_eq!(identity.task_id, None, "老文件没有任务号");
        }
        assert_eq!(
            identity_of("kind=\"review\">…").map(|i| i.kind),
            None,
            "没有开头标记的不是引擎轮次"
        );
    }

    #[test]
    fn view_and_titles_follow_the_identity() {
        let view = |kind: &str| LeadIdentity::engine(kind).view();
        assert_eq!(view(DispatcherTurn::DISPATCH), EngineTurnView::PlanVisible);
        assert_eq!(view(DispatcherTurn::REPLAN), EngineTurnView::PlanVisible);
        assert_eq!(view(DispatcherTurn::BATCH), EngineTurnView::PlanVisible);
        for hidden in [
            DispatcherTurn::REVIEW,
            DispatcherTurn::DECIDE,
            DispatcherTurn::RELAY,
            DispatcherTurn::ASK,
            DispatcherTurn::HANDLE,
            DispatcherTurn::REPLAN_CONFIRM,
            "",
        ] {
            assert_eq!(view(hidden), EngineTurnView::Hidden, "{hidden}");
        }
        assert_eq!(
            LeadIdentity::hub(LeadKind::Completion).view(),
            EngineTurnView::NotEngine,
            "机枢代送的不是引擎轮次"
        );
        assert_eq!(
            LeadIdentity::engine(DispatcherTurn::REVIEW).plan_title(),
            None
        );
        assert_eq!(
            LeadIdentity::engine(DispatcherTurn::REPLAN).plan_title(),
            Some("正在调整方案…")
        );
        assert!(LeadIdentity::engine(DispatcherTurn::REPLAN)
            .plan_timeout_title()
            .is_some());
        assert!(LeadIdentity::engine(DispatcherTurn::BATCH)
            .plan_timeout_title()
            .is_some());
        assert!(LeadIdentity::engine(DispatcherTurn::REVIEW)
            .plan_timeout_title()
            .is_none());
        for asks in [
            DispatcherTurn::RELAY,
            DispatcherTurn::ASK,
            DispatcherTurn::HANDLE,
        ] {
            assert!(LeadKind::parse(asks).asks_user(), "{asks}");
        }
        assert!(!LeadKind::parse(DispatcherTurn::REVIEW).asks_user());
        assert_eq!(LeadKind::parse(DispatcherTurn::REVIEW).as_str(), "review");
        assert_eq!(LeadKind::Completion.as_str(), "completion");
    }

    #[test]
    fn hub_messages_are_recognized_by_their_report_blocks() {
        assert_eq!(
            hub_message_kind(&format!(
                "任务「x」已完成：\n\n{}\n话术\n{}",
                internal_prompts::TASK_COMPLETION_OPEN,
                internal_prompts::TASK_COMPLETION_CLOSE
            )),
            Some(LeadKind::Completion)
        );
        assert_eq!(
            hub_message_kind(&format!(
                "步骤 1 停了\n\n{}\n话术\n{}",
                internal_prompts::TASK_STOPPED_REPORT_OPEN,
                internal_prompts::TASK_STOPPED_REPORT_CLOSE
            )),
            Some(LeadKind::Stop)
        );
        assert_eq!(
            hub_message_kind("调整方案没有成功（第 1/3 次自动重试）：原因"),
            None
        );
        assert_eq!(hub_message_kind("你好"), None);
    }

    #[test]
    fn attr_values_are_escaped() {
        let header = engine_turn_header("k\"x", 1, "t\"y");
        // 六个引号 = 三对属性的引号，值里的引号都换成了 &quot;。
        assert_eq!(header.matches('"').count(), 6, "{header}");
        let identity = identity_of(&header).unwrap();
        assert_eq!(identity.kind, LeadKind::Unknown("k\"x".into()));
        assert_eq!(identity.task_id.as_deref(), Some("t\"y"));
    }
}
