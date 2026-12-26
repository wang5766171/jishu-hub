//! v0.10.0 需求2：任务指挥台——引擎与「会话运行时」之间的唯一接缝。
//!
//! 接缝有两个方向：
//!
//! - **出站**：引擎只认识这里的 [`TurnLauncher`]（拉起回合 / 引导插话 / 中止 /
//!   答复请求），不知道会话是怎么起的、请求是怎么回的。接入层（Tauri 命令层）
//!   负责把它实现到既有的会话入口上——分派者与执行者的每一轮都走与界面发送
//!   相同的那条路；答复执行者请求的两个方法（`resolve_approval` /
//!   `resolve_interaction`）走界面答复所用的同一条运行时回复路径，不另写协议帧。
//! - **入站**：运行时的事件经事件门换算成 [`TapEvent`] 后，由这里的
//!   [`Tracked::absorb_turn`] 记进回合追踪（[`TurnTracker`]）——引擎判定
//!   「回合结束了没」「有没有产出」「多久没进展」全靠它；执行者的两类请求
//!   换算成 [`NewRequest`] 交给审批路由。
//!
//! [`Timer`] 把「等多久」抽成可替换的一件东西：生产用 tokio 的计时器，测试用
//! 手拨的假时钟——引擎里所有超时、退避都经它，不直接碰 tokio 的计时器。
//!
//! 会话键：新会话先用临时键（`pending-…`）追踪，`SessionResolved` 事件到达后
//! 得到真实会话号（别名）；两种键指向同一份追踪。临时键由**引擎**在发起之前
//! 定下并登记（[`SendRequest::pending_key`]），接入层原样交给会话入口——新会话
//! 的事件可能早于「发起」返回就到达，键必须先于事件存在。

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use tokio::sync::oneshot;

use super::engine::{new_pending_key, plain_error};
use super::model::*;
use super::service::CommandCenterService;
use super::service::PendingDispatch;

/// 装箱的异步结果：成功值或一句说明失败原因的话。
pub type BoxFut<T> = Pin<Box<dyn Future<Output = Result<T, String>> + Send>>;
/// 装箱的、没有返回值的异步操作。
pub type BoxVoid = Pin<Box<dyn Future<Output = ()> + Send>>;

/// 拉起一轮对话。`session_id` 为 `None` 表示新会话（分派者与每个步骤的
/// 第一轮都是新会话）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SendRequest {
    pub agent_id: String,
    pub project_path: String,
    pub session_id: Option<String>,
    /// 新会话（`session_id` 为 `None`）时由引擎**预先分配并已登记追踪**的临时键
    /// （`pending-…`）。接入层必须原样把它当作会话键交给会话入口（而不是自己
    /// 另生成一个），并在 [`SendResult::session_key`] 里原样返回：这一轮的事件
    /// 可能早于发起返回就到达，靠这个键才能对上号。续聊已有会话时为 `None`。
    pub pending_key: Option<String>,
    pub message: String,
    pub provider: Option<String>,
    pub model: Option<String>,
    /// 已有会话上已经锁了模型时，不拿 `provider` / `model` 去覆盖（执行者用：人在步骤会话里
    /// 手动切过模型，就以他的为准；v0.10.0 公司实测反馈轮第 7 条）。为假 = 每次都锁成给定的
    /// 模型（分派者用）。新会话不受这个开关影响：都是显式下发。
    pub keep_session_model: bool,
    /// 这一步的工作树（v0.10.2 需求16，02 第 2.2 节）：接入层把会话进程放进这棵树里跑（新会话的工作
    /// 目录、已有会话以它为准）。没有 = 照旧在项目目录里跑。
    pub worktree_path: Option<String>,
}

/// 拉起结果。`session_key` 是这轮对话随后事件所用的键：新会话就是发起时给的
/// [`SendRequest::pending_key`]，之后由 `SessionResolved` 事件换成真实会话号。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SendResult {
    pub session_key: String,
}

/// 答复「向用户提问」的值：选了哪个选项，或自由填写的内容。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InteractionValue {
    Option(String),
    Text(String),
}

pub trait TurnLauncher: Send + Sync {
    /// 发起一轮（会话空闲时作为新一轮发送）。
    fn send(&self, req: SendRequest) -> BoxFut<SendResult>;
    /// 「在会话里发起」的第一句带的思考档位（用户在发起页先选的）：引擎把它从
    /// 一次性意图里取走后经这里交给运行时，由运行时按**这一次发起的临时键**登记
    /// （评审遗留第 1 条：两个发起并发互不覆盖），会话起来时按同一个键取走、记为
    /// 那个会话的档位。`None` = 撤掉（发起没成的时候把交出去的收回来，只清自己的键）。
    fn set_launch_thinking_level(&self, pending_key: &str, level: Option<&str>);
    /// 往**正在进行**的一轮里补一句话（引导插话）。
    fn steer(&self, session_key: String, message: String) -> BoxFut<()>;
    /// 中止该会话当前这一轮。
    fn abort(&self, session_key: String) -> BoxFut<()>;
    /// 这条会话此刻有没有一轮在跑——**以运行时为准**（进程表），不看引擎自己的追踪表。
    /// `None` = 进程表里没有这个会话（没起来 / 已退出）；`Some(true)` = 有一轮在跑。
    /// 引擎的追踪表只是缓存：步骤一离开执行中它就撕了，可执行者那一轮不一定停了（v0.10.2 需求15
    /// 批次12：出错收场、重发杀掉的旧一轮都是这样）。要跟这条会话打交道之前——把一份收场当真、
    /// 往里发新话、中止它——先问这里（[`CommandCenterService::session_turn_running`]）。
    /// 默认答 `None`（不知道）：引擎只在拿到明确的 `Some(true)` 时才改变行为，不知道就照旧。
    fn turn_running(&self, _session_key: String) -> BoxFut<Option<bool>> {
        Box::pin(async move { Ok(None) })
    }
    /// 答复工具有无权限的请求。
    fn resolve_approval(
        &self,
        session_key: String,
        request_key: String,
        approved: bool,
    ) -> BoxFut<()>;
    /// 答复「向用户提问」的请求。
    fn resolve_interaction(
        &self,
        session_key: String,
        request_key: String,
        value: InteractionValue,
    ) -> BoxFut<()>;
}

/// 计时器。`sleep` 睡够 `dur` 后结束。「现在几点」另由服务的时钟提供。
pub trait Timer: Send + Sync {
    fn sleep(self: Arc<Self>, dur: Duration) -> BoxVoid;
}

/// 生产用：tokio 计时器。
pub struct TokioTimer;

impl Timer for TokioTimer {
    fn sleep(self: Arc<Self>, dur: Duration) -> BoxVoid {
        Box::pin(tokio::time::sleep(dur))
    }
}

/// 等待超时的标记（没有任何内容）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TimedOut;

/// 等一个结果，超过期限就放弃等待。**不取消**对方正在做的事——被等的
/// 那一轮照常进行，只是引擎不再等它的回音。
pub async fn with_timeout<T>(
    timer: &Arc<dyn Timer + Send + Sync>,
    dur: Duration,
    fut: impl Future<Output = T> + Send,
) -> Result<T, TimedOut> {
    let mut sleep = Arc::clone(timer).sleep(dur);
    let mut fut: Pin<Box<dyn Future<Output = T> + Send>> = Box::pin(fut);
    std::future::poll_fn(|cx| {
        // 两边同时就绪时取结果：迟到的成功也比超时有用。
        if let std::task::Poll::Ready(v) = fut.as_mut().poll(cx) {
            return std::task::Poll::Ready(Ok(v));
        }
        if sleep.as_mut().poll(cx).is_ready() {
            return std::task::Poll::Ready(Err(TimedOut));
        }
        std::task::Poll::Pending
    })
    .await
}

// ── 入站：回合追踪 ──────────────────────────────────────────────────────

/// 会话在指挥台里的角色。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Role {
    /// 分派者的隐藏会话（每个任务一个）。
    Dispatcher,
    /// 某个步骤的执行者会话。
    Executor,
}

/// 一轮对话的追踪。只活在内存里。
#[derive(Debug, Clone)]
pub(super) struct TurnTracker {
    /// 这一轮的号（[`Runtime::next_turn_seq`] 发的，一轮一个、只增不减）：回合结束带着它
    /// 交给引擎（[`super::engine::TurnOutcome::turn_seq`]），引擎据此认「是哪一轮结束的」——
    /// 这一步在它之后又发过新一轮的，旧收场直接丢弃（B2-R5）。
    pub seq: u64,
    /// 这一轮还在进行（没收到回合结束）。
    pub active: bool,
    /// 最近一次有进展的时刻（文本增量 / 工具 / 思考）。
    pub last_event_at: i64,
    /// 本轮开始以来执行者 / 分派者说的话。
    pub text: String,
    pub last_tool: Option<String>,
    /// 本轮里运行时报告的错误（最多留几条）。
    pub error_flags: Vec<String>,
    pub end: Option<TurnEnd>,
    /// 是引擎自己要求中止的（人打断 / 跳过 / 取消，或新方案不再保留这一步）。
    pub abort_requested: bool,
    /// 这一轮的外部中止是谁发起的（[`AbortSource`]）：引擎没有要求、回合却以中止收场时，
    /// 靠它分清是人停的还是系统停的。收场时随 [`super::engine::TurnOutcome`] 交给引擎。
    pub external_abort: Option<ExternalAbort>,
    /// 本轮里模型有没有说过话或调过工具。
    pub had_output: bool,
    /// 这条追踪装上时，同一步的上一轮刚在这条会话上收场（[`CommandCenterService::track_ask`] 的
    /// 换轮扫描看到的）。这一轮还没攒下任何产出就到的无标记「中止」收场，按旧一轮的迟到收场
    /// 吞掉（B2-R5）；头一轮没有「上一轮」，关停补位的收场照常处理。
    pub follows_ended_turn: bool,
    /// 回合结束已被引擎取走处理。
    pub end_handled: bool,
    /// 本轮收到过几个事件。人可能在回合还没产出任何事件时就点了打断（S5）。
    pub events_seen: u32,
    /// 回合还没开始时人就要打断（S5）：记在这里，回合一有动静就把中止送过去。
    pub abort_pending: bool,
    /// 本轮开始还没配对结束的工具调用数（v0.10.3 需求3 第 4 件-⑥）：看护据此分清
    /// 「命令还在跑」（长而正常的静默，对齐常规时长的线）与「卡死」。
    pub tools_open: u32,
    /// 最近进展（R3）：最多 [`MAX_PROGRESS_SNIPPETS`] 条，旧的在前。只有执行者会话维护。
    pub progress: Vec<ProgressSnippet>,
    /// 本轮里主会话出过、还没答的提问卡（请求号，按先后；v0.10.3 需求2 后半，走查修复 B1）：
    /// 主会话（分派者）在引擎问它的那一轮里用提问工具把事带到用户面前，事件门放行那张卡之前在这里
    /// 记一笔；用户答上去（[`CommandCenterService::note_interaction_answered`]）就把那张销掉、
    /// [`TurnTracker::user_answered`] 置真。「问过且答了」= 置真——**按请求号配对**，不靠超时推断
    /// （超时那一刻卡还挂着只能说明「问过、没人答」；用户很快答完的那一轮第一片就拿到回音，
    /// 以前被当成「没问」）。只有分派者的轮次用：执行者的提问卡由指挥台接管，不走这里。
    /// 为什么不按工具配对：pi 与 ACP 两条运行时对提问类工具都抑制 `ToolStart` / `ToolEnd`
    /// （`pi_rpc_runtime.rs` 的 `suppressed_interaction_calls`、`normalized::is_elicitation_only_tool`），
    /// 引擎只看得到 `InteractionRequest`——出卡记在它身上，回音记在答复送达那一刻。
    pub open_questions: Vec<String>,
    /// 本轮里用户答过主会话的提问卡（至少一张答上去了、答复写回了这一轮）。
    pub user_answered: bool,
}

/// 「最近进展」保留几条。
pub(super) const MAX_PROGRESS_SNIPPETS: usize = 3;

/// 分派者一轮的回音，连同这一轮「问过且答了」的判定（事件门在收场那一刻从追踪上取的，走查修复 B1）。
/// 判定随回音一起交，不等回音回来再读追踪：收场之后排在后面的用户话可能已经换了新的一轮。
#[derive(Debug, Clone)]
pub(super) struct DispatcherReply {
    pub text: Result<String, String>,
    /// 这一轮里主会话出过提问卡、且用户答了（至少一张）。
    pub asked_and_answered: bool,
}

/// 一轮的外部中止是谁发起的（v0.10.2 需求15 批次02，02 的 16.2 第 3 点）。引擎自己要求的中止
/// （人点打断 / 跳过 / 取消、处置的「打断并继续」、新方案不再保留这一步）走 [`TurnTracker::abort_requested`]，
/// 由发起方写时间线，不用这个标记；这个标记只给**引擎没有要求、回合却以中止收场**的那几种分清来路：
/// 人在步骤会话里点了停止（`chat.rs` 的 `abort_chat` 打的），和运行时自己停掉滞留的一轮
/// （`pi_rpc_runtime` 的两处自愈，经事件门打的）。只活在内存里，不落库。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AbortSource {
    /// 人停的：步骤会话页里的停止按钮。
    User,
    /// 系统停的：运行时自愈的中止、重派撞车的中止。
    System,
}

/// 一次外部中止的标记：谁发起的、一句原因（写进时间线和「停下的说明」）。`resent`：系统停的、
/// 而且刚发的那句话由运行时缓冲、旧一轮收场后会重发（Prompting 态撞车）——这一份「中止」是
/// 没人再追踪的旧一轮的**幽灵收场**（[`Tracked::absorb_turn`] 会把它吞掉），不能当成新一轮的结局。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ExternalAbort {
    pub by: AbortSource,
    pub reason: String,
    pub resent: bool,
}

impl TurnTracker {
    pub(super) fn fresh(now: i64, seq: u64, follows_ended_turn: bool) -> TurnTracker {
        TurnTracker {
            seq,
            active: true,
            follows_ended_turn,
            last_event_at: now,
            text: String::new(),
            last_tool: None,
            error_flags: Vec::new(),
            end: None,
            abort_requested: false,
            external_abort: None,
            had_output: false,
            end_handled: false,
            events_seen: 0,
            abort_pending: false,
            tools_open: 0,
            progress: Vec::new(),
            open_questions: Vec::new(),
            user_answered: false,
        }
    }

    /// 主会话这一轮出了一张提问卡（请求号）。同一张只记一次。
    pub(super) fn note_question(&mut self, request_key: &str) {
        if !self.open_questions.iter().any(|k| k == request_key) {
            self.open_questions.push(request_key.to_string());
        }
    }

    /// 用户答了这一轮的某张提问卡：销号、记「答过」。只认这一轮出的卡（别的轮次 / 别的会话的
    /// 请求号不算）；答上了返回 `true`。
    pub(super) fn note_answer(&mut self, request_key: &str) -> bool {
        let Some(at) = self.open_questions.iter().position(|k| k == request_key) else {
            return false;
        };
        self.open_questions.remove(at);
        self.user_answered = true;
        true
    }

    /// 这一轮「问过且答了」：用户答过至少一张这一轮出的提问卡。
    pub(super) fn asked_and_answered(&self) -> bool {
        self.user_answered
    }

    /// 这一轮主会话出过提问卡（挂着的、答过的都算；v0.10.3 需求2 批次06）：事件门据此决定这一轮的收场
    /// 发不发界面（[`super::EngineTurnView::event_reaches_ui`](crate::command_center::EngineTurnView::event_reaches_ui)）。
    pub(super) fn asked(&self) -> bool {
        self.user_answered || !self.open_questions.is_empty()
    }

    /// 记一条工具进展，只留最近几条。
    fn push_progress(&mut self, kind: &str, text: &str, now: i64) {
        self.progress.push(ProgressSnippet {
            at: now,
            kind: kind.to_string(),
            text: text.to_string(),
        });
        while self.progress.len() > MAX_PROGRESS_SNIPPETS {
            self.progress.remove(0);
        }
    }

    /// 滚动的正文摘要：始终只有一条，文本一到就原地更新（不逐字留历史）。
    fn touch_text(&mut self, now: i64) {
        let text = rolling_text(&self.text);
        match self
            .progress
            .iter_mut()
            .find(|s| s.kind == ProgressSnippet::TEXT)
        {
            Some(snippet) => {
                snippet.at = now;
                snippet.text = text;
            }
            None => self.push_progress(ProgressSnippet::TEXT, &text, now),
        }
    }
}

/// 正文最后 ≤120 字，连续空白折叠成一个空格。
fn rolling_text(text: &str) -> String {
    let mut collapsed = String::with_capacity(text.len().min(400));
    let mut in_space = false;
    for ch in text.chars() {
        if ch.is_whitespace() {
            if !in_space {
                collapsed.push(' ');
            }
            in_space = true;
        } else {
            collapsed.push(ch);
            in_space = false;
        }
    }
    let tail: String = collapsed
        .trim()
        .chars()
        .rev()
        .take(120)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    tail
}

/// 一个在册会话。
#[derive(Debug, Clone)]
pub(super) struct Tracked {
    pub task_id: String,
    pub step_id: Option<String>,
    pub role: Role,
    pub turn: TurnTracker,
    /// 这一条追踪是哪一次「问分派者」装的（[`Runtime::next_ask_seq`] 发的号）；人在说话的那一轮、只是登记
    /// 待用的追踪 → `None`。回合结束按这个号认自己的等待记录（[`Runtime::absorb`），不看「此刻追踪的是哪一轮」。
    pub ask: Option<u64>,
    /// 真实会话号（`SessionResolved` 之后才有）。
    pub native_id: Option<String>,
    /// 新会话的临时键（真实会话号到手前用它追踪）。
    pub pending_key: Option<String>,
    /// 人在说话的这一轮里，分派者经 `jishu_action` 工具交来的动作：
    /// 按调用先后记，回合结束时逐个交给 `finish_lead_reply` 执行（用户一句话要两件事它就交两次；
    /// 以前只留最后一个，前面的也回了「已交给引擎」却没做）。plan 同一轮里只留最后一个
    /// （见 [`CommandCenterService::record_lead_tool_action`]）。
    pub tool_actions: Vec<super::talk::TalkAction>,
    /// 人在说话的这一轮里，分派者经 `jishu_action` 工具交来的「给某一步补一句话」（2026-12-14 公司体验
    /// 反馈第 7 条）：这种动作**当场就做**、不进 `tool_actions`，这里只记交过哪些（步骤、那句话）——
    /// 同一轮里同一句交两遍只做一次；回合结束的收尾见这里不空，就只认工具、不读回复里的动作块
    /// （见 [`super::talk::CommandCenterService::finish_lead_reply`]）。新的一轮开始时清掉。
    pub tool_instructs: Vec<(String, String)>,
    /// 人在说话的这一轮里，分派者经 `jishu_action` 工具交来的九个调度动作（v0.10.2 需求15 批次02）：
    /// 同「补一句话」——当场就做、不进 `tool_actions`，这里只记交过哪些（同一轮里同一个动作交两遍
    /// 只做一次）。新的一轮开始时清掉。
    pub tool_schedulings: Vec<super::lead_actions::LeadSchedulingAction>,
    /// 这个任务已经有一份从对话里交上来的完整方案落了地（v0.10.1「出方案改成一段」第一段）。
    /// 只活在内存里，为的是「同一轮里再交 plan」能**当场**回绝（同步判断不能等落地结果——
    /// 那要读写档案库）。不随回合清掉：任务有了方案就不再接 plan。重启丢了也不要紧：任务
    /// 此刻已经不是「还没有方案」，落地前查档案的那一步会把住关。
    pub plan_landed: bool,
    /// 有一份对话里交上来的完整方案**正在落地**（第二段 0(a)）：收进来的那一刻就记上，落地
    /// 完成转 `plan_landed`、失败清掉。回合结束的收尾（`finish_lead_reply`）见着这两个标记
    /// 任何一个都不再「请分派者出方案」、不记「没交方案」——交上来的那份正在路上 / 已经落了。
    pub plan_landing: bool,
    /// 执行者这一轮经 `jishu_step_result` 工具上报的步骤结果（2026-12-10 反馈第 5 条）：记在这里，
    /// 回合结束随 [`super::engine::TurnOutcome`] 交给引擎，按它收场（优先于回复文字里的明文标记）。
    /// 发起新一轮时清掉（[`CommandCenterService::track_ask`]），上一轮的报数不带进下一轮。
    pub step_result_tool: Option<super::engine::StepToolResult>,
    /// 步骤已停、这条追踪只是留着等这一轮收场（B2-R5，[`CommandCenterService::interrupt_step`]）：
    /// 它名下再到的执行者请求不再由指挥台接管，照常给会话页——这一轮正在被停下，请求随步骤
    /// 一起作废了；收场一到，巡检的清扫会把这条追踪撤掉。
    pub hands_off: bool,
}

/// 一个事件被记进回合追踪后，交给运行态的信号。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum TurnSignal {
    /// 只是记了一笔。
    None,
    /// 分派者这一轮结束了，带上它的回复。
    DispatcherDone(Result<String, String>),
    /// 会话的真实会话号解析出来了。
    Resolved(String),
}

impl Tracked {
    pub(super) fn new(
        task_id: &str,
        step_id: Option<&str>,
        role: Role,
        now: i64,
        seq: u64,
        follows_ended_turn: bool,
    ) -> Tracked {
        Tracked {
            task_id: task_id.to_string(),
            step_id: step_id.map(str::to_string),
            role,
            turn: TurnTracker::fresh(now, seq, follows_ended_turn),
            ask: None,
            native_id: None,
            pending_key: None,
            tool_actions: Vec::new(),
            tool_instructs: Vec::new(),
            tool_schedulings: Vec::new(),
            plan_landed: false,
            plan_landing: false,
            step_result_tool: None,
            hands_off: false,
        }
    }

    /// 新的一轮从零开始：上一轮经工具交来、还没走到回合结束的动作不带过来。补的话那一组
    /// （当场就做了的）一并清掉——它们只用来让上一轮的收尾「只认工具」。
    pub(super) fn clear_tool_actions(&mut self) {
        self.tool_actions.clear();
        self.tool_instructs.clear();
        self.tool_schedulings.clear();
    }

    /// 这一轮收到过事件没有（S5：没有的话，打断要等回合一有动静再送）。
    pub(super) fn turn_has_started(&self) -> bool {
        self.turn.events_seen > 0
    }

    /// 记下「人在回合开始之前就要求打断」。回合一有动静，由运行态把中止送出去。
    pub(super) fn defer_abort(&mut self) {
        self.turn.abort_pending = true;
    }

    /// 回合还挂着「等人打断」时，来了第一个事件：把要求收下，告诉运行态现在送
    /// 中止。只在确实挂着时返回 `true`。
    pub(super) fn take_deferred_abort(&mut self) -> bool {
        if !self.turn.abort_pending {
            return false;
        }
        self.turn.abort_pending = false;
        self.turn.abort_requested = true;
        true
    }

    /// 把一个**非请求**事件记进这一轮的追踪。事件本身总是继续放行给界面。
    pub(super) fn absorb_turn(&mut self, ev: &TapEvent, now: i64) -> TurnSignal {
        // 幽灵收场（v0.10.2 需求15 批次02）：执行者会话上，旧一轮被运行时停掉、刚发的那句话缓冲着
        // 等重发（`resent` 标记）——这份「中止」属于没人再追踪的旧一轮，不是新一轮的结局。新一轮
        // 自己的收场只会在重发的那句话真正跑过之后到（运行时按会话串行），所以只要它是这份追踪
        // 收到的第一个收场就吞掉。旧一轮被停之前又流出的活（文本 / 工具）会先落在新一轮的追踪上
        // （换轮在先、发起在后，中间那段对不上别的归属）——不能拿「有没有见过事件」当判据，见过
        // 也照样吞（批次03 B2-R5：12-19 真机上就是这么被记成「被系统中止」的）。
        if self.role == Role::Executor
            && matches!(
                ev,
                TapEvent::TurnComplete {
                    end: TurnEnd::Aborted
                }
            )
            && self.turn.end.is_none()
            && self
                .turn
                .external_abort
                .as_ref()
                .is_some_and(|abort| abort.resent)
        {
            self.turn.external_abort = None;
            return TurnSignal::None;
        }
        // 迟到的旧收场（需求15 批次03 B2-R5）：执行者会话上，这一轮还没攒下任何产出就到了一条
        // 「中止」收场，又没有任何来路标记（人停的 / 系统停的都带标记，引擎自己要求的中止在追踪
        // 上有 `abort_requested`），而这条会话的上一轮刚收场、这一轮是接着它发的——它是旧一轮的
        // 迟到收场：旧一轮被停掉（「打断并继续」、人推进），新一轮已经发到了同一会话，旧收场才
        // 姗姗来迟。运行时按会话串行，新一轮自己的收场只会在它自己的产出之后到；不吞掉它，新一轮
        // 会被记成「被系统中止」，把正在跑的步骤打回给人，人每推一次又把在跑的那一轮停一次——
        // B2-R5 的循环就是这么起来的。头一轮（没有「上一轮」）不带标记的「中止」照常处理：
        // 那是运行时在进程被关停时补位的收场（CU-F2），吞了步骤会永远挂着。
        if self.role == Role::Executor
            && matches!(
                ev,
                TapEvent::TurnComplete {
                    end: TurnEnd::Aborted
                }
            )
            && self.turn.follows_ended_turn
            && self.turn.end.is_none()
            && !self.turn.had_output
            && !self.turn.abort_requested
            && self.turn.external_abort.is_none()
        {
            return TurnSignal::None;
        }
        let turn = &mut self.turn;
        turn.events_seen += 1;
        let show_progress = self.role == Role::Executor;
        // 「进展」= 文本增量、工具开始 / 结束 / 中间进度、思考。错误与回合结束不算进展。
        let progress = |turn: &mut TurnTracker| turn.last_event_at = now;
        match ev {
            TapEvent::Text { delta } => {
                if !delta.is_empty() {
                    turn.text.push_str(delta);
                    turn.had_output = true;
                    if show_progress {
                        turn.touch_text(now);
                    }
                }
                progress(turn);
            }
            TapEvent::Message { role, text } => {
                if role == "assistant" && !text.trim().is_empty() {
                    turn.text.push_str(text);
                    turn.text.push('\n');
                    turn.had_output = true;
                    if show_progress {
                        turn.touch_text(now);
                    }
                }
                progress(turn);
            }
            TapEvent::ToolStart { name } => {
                turn.last_tool = Some(name.clone());
                turn.had_output = true;
                turn.tools_open += 1;
                if show_progress {
                    turn.push_progress(ProgressSnippet::TOOL_START, name, now);
                }
                progress(turn);
            }
            TapEvent::ToolEnd { name } => {
                turn.tools_open = turn.tools_open.saturating_sub(1);
                if show_progress {
                    turn.push_progress(ProgressSnippet::TOOL_END, name, now);
                }
                progress(turn)
            }
            TapEvent::ToolProgress { .. } | TapEvent::Thinking => progress(turn),
            TapEvent::UserMessage => {
                // 新的一轮以用户的话开头（人在会话页里和分派者说话，v0.10.0 公司实测反馈轮装包后
                // 第二轮）：上一轮攒下的回答作废，从这句之后重新攒。引擎问分派者的轮次开头也是
                // 用户消息，但那时文本本来就是空的。
                turn.text.clear();
            }
            TapEvent::TurnComplete { end } => {
                turn.end = Some(*end);
                turn.active = false;
                if self.role == Role::Dispatcher {
                    let reply = match *end {
                        TurnEnd::Complete => Ok(turn.text.trim().to_string()),
                        // 被中止、又不是引擎自己要求中止的 = 人点了停止（引擎只在一处替人中止分派者的回合：
                        // 人点了重试，先停下上一轮没等到结果的那一轮，见 `plan_turn.rs`）。单独成一种
                        // 失败：出方案时人点了停止，引擎不再自动重试（v0.10.1 需求4 L4，决策清单 D1 甲）。
                        // 措辞和以前「这一轮没正常结束」一字不差——人在会话里和分派者说话时点了停止，
                        // 时间线上那句话不变。
                        TurnEnd::Aborted if !turn.abort_requested => {
                            Err(DISPATCH_STOPPED_ERR.to_string())
                        }
                        TurnEnd::Aborted => Err(DISPATCH_ABORTED_BY_ENGINE_ERR.to_string()),
                        other => Err(format!("分派者这一轮没有正常结束（{}）", other.label())),
                    };
                    return TurnSignal::DispatcherDone(reply);
                }
            }
            TapEvent::Error { message, .. } => {
                if turn.error_flags.len() < 5 {
                    turn.error_flags.push(message.clone());
                }
            }
            TapEvent::SessionResolved { native_id } => {
                // 临时号不是解析结果。引擎出错退出时，运行时会把手里的键（新会话就是临时键）原样
                // 再报一遍 `SessionResolved`（给会话页收尾用的）。这里要是当真，步骤的会话号就会被
                // 临时键盖掉，之后重试 / 推进都接不回原来的会话（v0.10.0 装包后第七轮反馈第 5 条）。
                if crate::agent::command_config::is_transient_session_id(native_id) {
                    return TurnSignal::None;
                }
                if self.native_id.as_deref() != Some(native_id.as_str()) {
                    self.native_id = Some(native_id.clone());
                    return TurnSignal::Resolved(native_id.clone());
                }
            }
            // 两类请求事件在运行态那一层就被截走了，不会到这里。
            TapEvent::ApprovalRequest { .. } | TapEvent::InteractionRequest { .. } => {}
            TapEvent::Other => {}
        }
        TurnSignal::None
    }
}

/// 事件门摘下的执行者请求（入库之前）。
#[derive(Debug, Clone)]
pub(super) struct NewRequest {
    /// 请求到达时会话所用的键；答复时原样交回运行时。
    pub session_key: String,
    pub step_id: String,
    pub request_key: String,
    /// [`REQUEST_KIND_APPROVAL`] 或 [`REQUEST_KIND_INTERACTION`]。
    pub kind: String,
    pub meta: RequestMeta,
}

/// 请求里给模型看、用来答复的部分（已从运行时形状换算过）。
#[derive(Debug, Clone, Default)]
pub(super) struct RequestMeta {
    /// 审批类型（命令执行 / 写文件 / 其它），运行时给的原样留着。
    pub approval_kind: String,
    pub tool: Option<String>,
    pub summary: Option<String>,
    pub prompt: Option<String>,
    pub options: Vec<TapOption>,
    pub allow_multiple: bool,
    pub allow_custom_text: bool,
    /// 运行时给的原始请求内容。只活在内存里给分派者看，不落库（落库的是给
    /// 界面的规范形状，见 `approval::display_payload`）。
    pub raw_payload: serde_json::Value,
    /// 风险分级命中的类别（R5）。请求入库时算一次，之后裁决提示词里用。
    pub risk_category: Option<&'static str>,
}

impl NewRequest {
    /// 从「工具审批」或「向用户提问」事件换算出待入库的请求；其它事件返回 `None`。
    pub(super) fn take(ev: TapEvent, session_key: &str, step_id: &str) -> Option<NewRequest> {
        let (kind, request_key, meta) = match ev {
            TapEvent::ApprovalRequest {
                request_key,
                approval_kind,
                tool,
                summary,
                payload,
            } => (
                REQUEST_KIND_APPROVAL,
                request_key,
                RequestMeta {
                    approval_kind,
                    tool,
                    summary,
                    raw_payload: payload,
                    ..Default::default()
                },
            ),
            TapEvent::InteractionRequest {
                request_key,
                prompt,
                options,
                allow_multiple,
                allow_custom_text,
                payload,
            } => (
                REQUEST_KIND_INTERACTION,
                request_key,
                RequestMeta {
                    prompt: Some(prompt),
                    options,
                    allow_multiple,
                    allow_custom_text,
                    raw_payload: payload,
                    ..Default::default()
                },
            ),
            _ => return None,
        };
        Some(NewRequest {
            session_key: session_key.to_string(),
            step_id: step_id.to_string(),
            request_key,
            kind: kind.to_string(),
            meta,
        })
    }
}

// ── 出站：请分派者答一件事 ─────────────────────────────────────────────

/// `ask_dispatcher` 的超时错误原文；出方案时见到它就不再重试。
pub(super) const DISPATCH_TIMEOUT_ERR: &str = "等待分派者回应超时";

/// 分派者这一轮被人停止（不是引擎要求的中止）时的错误原文；出方案时见到它就不再重试——点停止是人的
/// 决定（v0.10.1 需求4 L4）。就是以前「这一轮没正常结束（被中止）」那一句话，一字不差：别的路（人在会话里
/// 和分派者说话、复核）照旧拿它写时间线，只有出方案的重试循环认出「这是人点的停止」。
/// 时间线上怎么措辞见 `mod.rs` 的 `dispatch_stopped`。
pub(super) const DISPATCH_STOPPED_ERR: &str = "分派者这一轮没有正常结束（被中止）";

/// 分派者这一轮是引擎自己要求中止的（`plan_turn.rs`：人点了重试，先停下上一轮没等到结果的那一轮）。
/// 和人点的停止分开写：它不该被当成「人点了停止」。
pub(super) const DISPATCH_ABORTED_BY_ENGINE_ERR: &str = "分派者这一轮被引擎中止";

/// 这个任务的分派者会话上，上一轮到这一轮的时间用完还没收场，这一轮没有发出去（见
/// [`CommandCenterService::ask_dispatcher_holding`] 里的「顺序」）。
pub(super) const DISPATCH_BUSY_ERR: &str = "分派者上一轮还没停下来，这一轮没有发出去";

/// 上一轮已经被要求停下（人要重新出方案）之后，最多等这么久让它收场；过了还没停，新一轮就不发。
/// 和执行者那头的「打断并继续」宽限期（`service.rs` 的 `INTERRUPT_GRACE_MS`）同一个数：中止送出去以后
/// 这么久还不收场，就是不会自己收场了。
pub(super) const STALE_TURN_GRACE: Duration = Duration::from_millis(15_000);

/// 发起本身超过了这一轮的时限之后，最多再等这么久看它到底发起去了没有（`ask_dispatcher_holding`）。
pub(super) const LAUNCH_GRACE: Duration = Duration::from_millis(15_000);

/// 「等用户」最多续多少片（v0.10.3 需求2 后半，E(需求2)-1）：每片都是一个分派者超时的窗口，
/// 默认 120 秒一片 × 120 片 ≈ 4 小时——提问卡挂着时引擎一直等，但给一个上限兑底，
/// 免得进程失联后残留的登记项把一轮任务的水远挂住。
pub(super) const ASK_WAIT_SLICES: u32 = 120;

/// 等上一轮收场时多久再看一次。收场时会立刻被叫醒，这个间隔只是叫醒丢了时的兜底。
const SETTLE_POLL: Duration = Duration::from_millis(200);

/// 分派者会话上还在跑的那一轮：有没有人已经要求它停下（人要重新出方案，`plan_turn.rs`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct LiveTurn {
    pub abort_requested: bool,
}

/// 一轮分派者调用发出去的东西。
pub(super) struct AskTurn {
    /// 发给模型的全文。
    pub prompt: String,
    /// 对话记录里这一轮记的提示词（给人看的）；空 = 记全文。
    pub recorded_prompt: Option<String>,
}

impl CommandCenterService {
    /// 分派者的「发言权」：同一个任务同一时刻只有一件分派者的事在做（每任务一把锁）。
    /// 答复之后要紧接着落地的事（出方案 → 步骤入库、复核 → 写步骤结论）整段都拿着它，
    /// 这样排在后面的话（用户说话 / 处置）看到的才是落地之后的状态，而不是
    /// 「分派者已经答了、引擎还没写」的中间态。
    pub(super) async fn dispatcher_permit(
        &self,
        task_id: &str,
    ) -> tokio::sync::OwnedMutexGuard<()> {
        self.dispatcher_lock(task_id).lock_owned().await
    }

    /// 拿一个「请主会话」的全局名额（v0.10.3 需求2 并入第 6 件，上限 [`super::LEAD_TURN_LIMIT`]）：
    /// 没满立刻给，满了排队（先进先出，tokio 信号量公平发号），拿到为止。排过队的两步都记日志
    ///（什么时候开始排、排了多久拿到）——时序锚点，真机排障靠它还原「几十个任务同时请主会话」时
    /// 谁在等、等了多久。没排队的不刷这两行（平时的复核 / 裁决都在限额之内）。
    /// 接入层的送话（完成汇报 / 停下转告 / 排队话）也经这里拿名额，`what` 写「送话」。
    pub async fn acquire_lead_slot(
        &self,
        task_id: &str,
        what: &str,
    ) -> tokio::sync::OwnedSemaphorePermit {
        let slots = self.lock_rt().lead_slots.clone();
        let queued = slots.available_permits() == 0;
        if queued {
            log::info!(
                "[command-center] 任务 {task_id} 请主会话（{what}）排队（上限 {}）",
                super::LEAD_TURN_LIMIT
            );
        }
        let started = std::time::Instant::now();
        let permit = slots.acquire_owned().await.expect("信号量不会被关闭");
        if queued {
            log::info!(
                "[command-center] 任务 {task_id} 请主会话（{what}）：排到了（等 {} ms）",
                started.elapsed().as_millis()
            );
        }
        permit
    }

    /// 请分派者答一件事，等它这一轮说完。每次调用都记进分派者对话。超时或出错时
    /// 那一轮被留在原地（不中止）。答复之后不紧接着落地的事用它；要落地的先拿
    /// [`Self::dispatcher_permit`]，再用 [`Self::ask_dispatcher_holding`]。
    pub(super) async fn ask_dispatcher(
        &self,
        task: &Task,
        kind: &str,
        step_id: Option<&str>,
        prompt: String,
    ) -> Result<String, String> {
        let permit = self.dispatcher_permit(&task.id).await;
        self.ask_dispatcher_holding(&permit, &task.id, kind, step_id, move |_, _| AskTurn {
            prompt,
            recorded_prompt: None,
        })
        .await
    }

    /// 调用方已经拿着这个任务的发言权（[`Self::dispatcher_permit`]）时的那一轮；锁由调用方
    /// 攥着，这里不再拿。
    ///
    /// 引擎问分派者的每一条路都从这里出去：**上一轮没收场就不发这一轮**（等，等不到就报
    /// [`DISPATCH_BUSY_ERR`]，什么都没发）。谁要重新出方案、要停下上一轮，由那条路自己先做（`plan_turn.rs`）。
    pub(super) async fn ask_dispatcher_holding<F>(
        &self,
        permit: &tokio::sync::OwnedMutexGuard<()>,
        task_id: &str,
        kind: &str,
        step_id: Option<&str>,
        prepare: F,
    ) -> Result<String, String>
    where
        F: FnOnce(&Task, &[Step]) -> AskTurn,
    {
        let _permit = permit;
        // v0.10.3 需求2 并入第 6 件：全局名额——满了在这里排队（任务之间的那道闸；每任务自己的锁
        // 上面已经拿着）。排队的时长**不占**这一轮自己的时限：拿到名额才算这一轮开始（等了多久
        // 由 acquire_lead_slot 自己记日志），不然排在后面的任务会把排队那几分钟也算进分派者超时里。
        let lead_slot = self.acquire_lead_slot(task_id, kind).await;
        let started = self.now();
        let settings = self.settings();
        let snapshot = self
            .db({
                let task_id = task_id.to_string();
                move |s| s.get_task_with_steps(&task_id)
            })
            .await;
        // 任务已经关上（取消 / 删除，D1）：不再为它打扰分派者。
        let Some((task, steps)) = snapshot? else {
            return Err("任务已被删除，不再请分派者".to_string());
        };
        let timeout_ms = (settings.dispatch_timeout_secs as i64) * 1000;
        let deadline = started.saturating_add(timeout_ms);
        let remaining = || Duration::from_millis(deadline.saturating_sub(self.now()).max(0) as u64);
        // 顺序：这个会话上一轮还没收场，就不发新一轮（v0.10.1 需求4 评审修复）。引擎一个会话同一时刻只跑
        // 一轮；上一次提问超时之后那一轮还在跑，这时把新一轮发出去，运行时收不了，而这边已经把追踪换成了
        // 新一轮的——上一轮迟到的收场就落在新的追踪上，被当成新一轮的收场（取走新一轮的等待记录）。
        // 等它收场，最多用掉这一轮自己的时间；已经被要求停下的（人要重新出方案）只等一个宽限期。
        // 等不到就不发：作为一次没问成报给调用方，等待记录、追踪都还没动。
        let waited = self.await_dispatcher_idle(&task.id, remaining()).await;
        let Some(waited) = waited else {
            return Err(DISPATCH_BUSY_ERR.to_string());
        };
        // 等过一会儿：等的这段时间里人可能取消 / 删了这个任务（D1）、改过它的步骤。按此刻的样子重新读一遍，
        // 再往下走——提示词也照此刻的样子写，不拿等之前的那份。
        let (task, steps) = if waited {
            let again = self
                .db({
                    let task_id = task.id.clone();
                    move |s| s.get_task_with_steps(&task_id)
                })
                .await?;
            match again {
                Some(loaded) => loaded,
                None => return Err("任务已被删除，不再请分派者".to_string()),
            }
        } else {
            (task, steps)
        };
        if task.status == TaskStatus::Cancelled {
            return Err("任务已取消，不再请分派者".to_string());
        }
        let AskTurn {
            prompt,
            recorded_prompt,
        } = prepare(&task, &steps);
        let (tx, rx) = oneshot::channel();
        // 先挂上回传通道再发起：回音早于发起返回也不会丢。`seq` 是这次提问的身份：这一轮的收场只认这一份记录。
        let seq = {
            let mut rt = self.lock_rt();
            rt.next_ask_seq += 1;
            let seq = rt.next_ask_seq;
            rt.pending_dispatch.insert(
                task.id.clone(),
                PendingDispatch {
                    seq,
                    tx,
                    kind: kind.to_string(),
                    announced: false,
                    timed_out: false,
                    retitled: false,
                },
            );
            seq
        };
        // 这一轮的身份（v0.10.3 需求30，方案 B）：引擎私下问分派者的 `{kind}` 轮，请求号 = 这次提问的号，
        // 任务号 = 它为哪个任务。同一份身份既写进消息开头的结构化头（读盘读得回来）、又决定等回音的策略
        // （哪几种轮次等用户）——四个壳里它管「写」与「等」两头。
        let identity = super::identity::LeadIdentity {
            origin: super::identity::LeadOrigin::Engine,
            kind: super::identity::LeadKind::parse(kind),
            request_id: Some(seq),
            task_id: Some(task.id.clone()),
            turn_seq: None,
        };
        let known = self
            .dispatcher_session(&task.id)
            .or_else(|| task.dispatcher_session_id.clone());
        if let Some(key) = &known {
            self.track_ask(key, &task.id, None, Role::Dispatcher, true, Some(seq));
        }
        // 新会话：临时键先定下并登记，再发起——这一轮的事件（哪怕是一整段回复）
        // 可能早于「发起」返回就到达，键必须先于事件存在。
        let fresh = known.is_none().then(new_pending_key);
        if let Some(key) = &fresh {
            self.track_ask(key, &task.id, None, Role::Dispatcher, false, Some(seq));
        }
        // 关键数据：这一轮的身份随消息头落进主会话——会话键 / kind / 请求号 / 任务号，两边对得上号。
        log::info!(
            "[command-center] 发问 {}#{seq}：任务 {} → 会话 {}（头带身份）",
            identity.kind.as_str(),
            task.id,
            known
                .as_deref()
                .or(fresh.as_deref())
                .unwrap_or("（待解析）")
        );
        let mut send = self.launcher.send(SendRequest {
            agent_id: task.dispatcher_agent_id.clone(),
            project_path: self.lead_workspace().project_path,
            session_id: known.clone(),
            pending_key: fresh.clone(),
            // 开头带这一轮的身份（结构化头：kind / request / task）：读会话时整轮不给人看（只留人和分派者的对话），
            // 事件门 / 等回音 / 记忆取项目按同一份身份判。
            message: format!(
                "{}\n{prompt}",
                super::identity::engine_turn_header(kind, seq, &task.id)
            ),
            provider: task.dispatcher_provider.clone(),
            model: task.dispatcher_model.clone(),
            keep_session_model: false,
            // 分派者的会话不进任何工作树（它在 hub 自己的目录里跑）。
            worktree_path: None,
        });
        // 发起也归这一轮的时限管。到点还没返回，不把它丢下了事：说不准这句话已经交给运行时了——
        // 再等一小会儿（[`LAUNCH_GRACE`]），按它**真实的结果**办（见下面「没能发起」「这一轮真的发起去了」）。
        let mut launch_deadline = Arc::clone(&self.timer).sleep(remaining());
        let launched = std::future::poll_fn(|cx| {
            // 两边同时就绪时取结果：迟到的成功也比超时有用。
            if let std::task::Poll::Ready(sent) = send.as_mut().poll(cx) {
                return std::task::Poll::Ready(Some(sent));
            }
            if launch_deadline.as_mut().poll(cx).is_ready() {
                return std::task::Poll::Ready(None);
            }
            std::task::Poll::Pending
        })
        .await;
        let launched = match launched {
            Some(sent) => Some(sent),
            None => match with_timeout(&self.timer, LAUNCH_GRACE, send).await {
                Err(TimedOut) => None,
                Ok(sent) => Some(sent),
            },
        };
        // 这一轮有没有真的发起去（发起返回了成功）：决定超时之后等回音的记录留不留（见下）。
        let mut turn_launched = false;
        let outcome: Result<String, String> = match launched {
            // 发起到最后都没返回（时限 + 宽限期都过了）：说不准这一轮在不在。等待记录撤掉，追踪也撤掉——
            // 留着的话，它要是后来真发起去了，下一位提问换上的追踪会被它的事件当成自己的收场。它后来的
            // 事件原样放行，不归指挥台管（和「没能发起」同一待遇）。
            None => {
                if let Some(key) = fresh.as_ref().or(known.as_ref()) {
                    self.drop_tracked(key);
                }
                Err(DISPATCH_TIMEOUT_ERR.to_string())
            }
            Some(Err(e)) => {
                // 没能发起：这一轮不存在，撤掉预登记的键（那一轮若还在跑，
                // 之后的事件原样放行，不归指挥台管）。
                if let Some(key) = &fresh {
                    self.drop_session(key);
                }
                Err(format!("无法联系分派者：{}", plain_error(&e)))
            }
            Some(Ok(sent)) => {
                // 这一轮真的发起去了（哪怕是过了时限才发起去的）：此后超时，它还在跑。
                turn_launched = true;
                let pre_assigned = known.as_deref() == Some(sent.session_key.as_str())
                    || fresh.as_deref() == Some(sent.session_key.as_str());
                if !pre_assigned {
                    // 运行时没有用预分配的键、另起了一个会话：改追踪它。
                    if let Some(key) = &fresh {
                        self.drop_session(key);
                    }
                    // 发起期间任务被取消 / 删除（它的追踪已撤）：不再给一个关上的任务
                    // 登记追踪，否则留下一条没人收的追踪。
                    if self.task_open(&task.id).await {
                        self.track_ask(
                            &sent.session_key,
                            &task.id,
                            None,
                            Role::Dispatcher,
                            false,
                            Some(seq),
                        );
                    }
                }
                let outcome = self
                    .wait_dispatcher_reply(
                        &task.id,
                        &sent.session_key,
                        &identity,
                        rx,
                        timeout_ms,
                        remaining(),
                    )
                    .await;
                // v0.10.3 需求2 后半（走查修复 B1）：这一轮里主会话「问过且答了」——出过提问卡、用户
                // 答了（至少一张，按请求号配对，事件门在收场那一刻随回音交来）——人工审核档的处置
                // 据此区分「问过了、用户答了」（动作照执行）与「没问 / 没人答」（只记建议）。
                // 超时 / 没等到回音：没人答（卡还挂着也只是「问过」，不算答了）。
                let asked_and_answered = outcome
                    .as_ref()
                    .ok()
                    .map(|reply| reply.asked_and_answered)
                    .unwrap_or(false);
                self.lock_rt()
                    .ask_user_answered
                    .insert(task.id.clone(), asked_and_answered);
                outcome.and_then(|reply| reply.text)
            }
        };
        // v0.10.3 需求2 并入第 6 件：名额到这一轮有了结果（回音 / 超时 / 没能发起）就还回去——
        // 超时的那一轮运行时里可能还在跑，但引擎已经不等它了，闸按「引擎还在等」的口径放行。
        // 在下面冲排队话（flush_lead_pending）之前还：不占着名额做不在闸里的事。
        drop(lead_slot);
        {
            let mut rt = self.lock_rt();
            let abandoned =
                turn_launched && matches!(outcome, Err(ref error) if error == DISPATCH_TIMEOUT_ERR);
            if abandoned {
                // 超时：这一轮还在跑，引擎不等它了。等回音的记录留到它自己结束（标成已超时）——事件门
                // 据此照「出方案轮次」对待这个会话，它余下的文字不发给界面（v0.10.1 需求4 L3：以前记录
                // 一撤，之后的文字就以普通回答的样子流进会话页）。回传通道没人等了，那一轮结束时的回音丢掉。
                // 过了时限才发起去的也算在内（v0.10.1 需求4 评审修复 D-P2-16：以前「连发起都没返回」
                // 的超时一律撤记录，那一轮随后发起去了，文字就以普通回答的样子流进会话）。
                if let Some(pending) = rt.pending_dispatch.get_mut(&task.id) {
                    pending.timed_out = true;
                }
            } else {
                rt.pending_dispatch.remove(&task.id);
                // 这一轮没有真的发起 / 中途就没了（收场事件不一定再来冲待发队列；正常收场的
                // 那条路在事件门里已经冲过，这里再冲一次是空的）：人在主会话里排队的话不能跟着
                // 没了——按正常路径送出去（v0.10.2 需求15 批次02，02 的 17.4 / E48）。
                drop(rt);
                self.flush_lead_pending(&task.id);
            }
        }
        let turn = DispatcherTurn {
            at: started,
            kind: kind.to_string(),
            step_id: step_id.map(str::to_string),
            prompt: recorded_prompt.unwrap_or(prompt),
            output: outcome.as_ref().ok().cloned(),
            ok: outcome.is_ok(),
        };
        let task_id = task.id.clone();
        // 任务已经不在了就不记这一轮（档案库不留孤儿行）。
        let _ = self
            .db(move |s| s.add_dispatcher_turn(&task_id, &turn))
            .await;
        // 主会话这一轮结束了：写「此刻看过」（02 的 14.1，「上次看过」= 最近一次轮次结束的时间）。
        let (task_id, seen_at) = (task.id.clone(), self.now());
        let _ = self.db(move |s| s.touch_lead_seen(&task_id, seen_at)).await;
        outcome
    }

    /// 等分派者这一轮的回音，带「等用户」的延长（v0.10.3 需求2 后半，E(需求2)-1）：
    /// 人工审核的请求（relay）、全托管的高风险（ask）、处置（handle）这三种轮次里，主智能体
    /// 可能调提问工具把事带到你面前——提问卡挂着没人答的时候，引擎不按超时放弃，改为
    /// 一片一片地等下去（「你不在的时候它问的就等着」；没人时怎么处置归路线图「指挥台持久化与护栏」那一版）。
    /// 每片都是一个分派者超时的窗口，到点看主会话上有没有挂着的提问卡 / 审批卡
    /// （`acp_runtime::pending_prompts`：只记过了事件门、发往界面的；执行者的请求被扣着不进这里，
    /// 所以这个判定只对主会话生效）；挂着就续一片，最多 [`ASK_WAIT_SLICES`] 片。
    /// 进入 / 结束「等用户」各记一行日志（时序锚点，真机排隷靠它）。
    async fn wait_dispatcher_reply(
        &self,
        task_id: &str,
        session_key: &str,
        identity: &super::identity::LeadIdentity,
        rx: oneshot::Receiver<DispatcherReply>,
        timeout_ms: i64,
        first_slice: Duration,
    ) -> Result<DispatcherReply, String> {
        // 回音连着这一轮「问过且答了」的判定一起回（[`DispatcherReply`]，走查修复 B1）：判定是事件门
        // 在收场那一刻从追踪上取的，这里不拿「超时那一刻卡还挂着」当「问过」。
        // 哪几种轮次等用户，按身份判（v0.10.3 需求30；以前是本函数里的一张 kind 字面表）。
        let kind = identity.kind.as_str();
        let waits_for_user = identity.kind.asks_user();
        let mut rx = std::pin::pin!(rx);
        let mut announced = false;
        let mut slices_left = ASK_WAIT_SLICES;
        let mut first = true;
        let outcome = loop {
            let slice = if first {
                first_slice
            } else {
                Duration::from_millis(timeout_ms.max(1) as u64)
            };
            first = false;
            let wait = std::future::poll_fn(|cx| rx.as_mut().poll(cx));
            match with_timeout(&self.timer, slice, wait).await {
                Err(TimedOut) => {
                    let pending = waits_for_user && self.lead_has_pending_prompts(session_key);
                    if pending {
                        if !announced {
                            announced = true;
                            log::info!(
                                "[command-center] 任务 {task_id} 的分派者轮次（{kind}）在等用户答复提问卡，继续等"
                            );
                        }
                        slices_left -= 1;
                        if slices_left > 0 {
                            continue;
                        }
                        log::warn!(
                            "[command-center] 任务 {task_id} 等用户答复提问卡已超过 {ASK_WAIT_SLICES} 个窗口，不再等"
                        );
                    }
                    break Err(DISPATCH_TIMEOUT_ERR.to_string());
                }
                Ok(Err(_)) => break Err("没能等到分派者的回音".to_string()),
                Ok(Ok(reply)) => break Ok(reply),
            }
        };
        if announced {
            log::info!(
                "[command-center] 任务 {task_id} 等用户答复提问卡结束（{}）",
                if outcome.is_ok() {
                    "有回音"
                } else {
                    "没等到"
                }
            );
        }
        outcome
    }

    /// 主会话上此刻有没有挂着的提问卡 / 审批卡（等用户的延长判定用）：事件换成真实会话号后
    /// 登记簿按真实号记，所以查发起时用的键加上指向同一追踪的别名。只读内存与进程级登记簿。
    fn lead_has_pending_prompts(&self, session_key: &str) -> bool {
        let mut keys = vec![session_key.to_string()];
        {
            let rt = self.lock_rt();
            if let Some(canonical) = rt.canonical_key(session_key) {
                keys.push(canonical.clone());
                for (alias, target) in rt.aliases.iter() {
                    if *target == canonical && alias != &canonical {
                        keys.push(alias.clone());
                    }
                }
            }
        }
        keys.iter()
            .any(|key| !crate::acp_runtime::pending_prompts::list(key).is_empty())
    }

    /// 这个任务的分派者会话上还在跑的那一轮：上一次提问超时留下的，或者人正说到一半的。还没出过声的不算
    /// （指令还在路上，或者根本没能发起——说不准在不在）。只读内存。
    fn live_dispatcher_turn(&self, task_id: &str) -> Option<LiveTurn> {
        self.lock_rt()
            .sessions
            .iter()
            .find(|(_, t)| {
                t.role == Role::Dispatcher
                    && t.task_id == task_id
                    && t.step_id.is_none()
                    && t.turn.active
                    && t.turn.end.is_none()
                    && t.turn_has_started()
            })
            .map(|(_, t)| LiveTurn {
                abort_requested: t.turn.abort_requested,
            })
    }

    /// 等这个任务的分派者会话上还在跑的那一轮收场，最多 `limit` 这么久；已经被要求停下的只等一个宽限期
    /// （[`STALE_TURN_GRACE`]）。收场了返回 `true`（等过就是 `true`，没等过是 `false`），没等到返回 `None`。
    /// 这里只等、不停：引擎自己从不中止分派者的回合，停下上一轮是人要重新出方案时的决定（`plan_turn.rs`）。
    async fn await_dispatcher_idle(&self, task_id: &str, limit: Duration) -> Option<bool> {
        let mut until = self.now().saturating_add(limit.as_millis() as i64);
        let mut waited = false;
        loop {
            let live = self.live_dispatcher_turn(task_id);
            let Some(live) = live else {
                return Some(waited);
            };
            if live.abort_requested {
                until = until.min(
                    self.now()
                        .saturating_add(STALE_TURN_GRACE.as_millis() as i64),
                );
            }
            let now = self.now();
            if now >= until {
                return None;
            }
            waited = true;
            let slice = Duration::from_millis((until - now) as u64).min(SETTLE_POLL);
            // 一有回合收场就会被叫醒（`turn_settled`）。先登记再复查：登记到复查之间收场了也不会睡过头。
            let settled = self.turn_settled.notified();
            tokio::pin!(settled);
            if settled.as_mut().enable() {
                continue;
            }
            if self.live_dispatcher_turn(task_id).is_none() {
                return Some(waited);
            }
            // 等到点（或者被叫醒）再看一眼。
            let _ = with_timeout(&self.timer, slice, settled).await;
        }
    }

    /// 撤掉一个会话的追踪：`key` 是它在册的键，或者只是它的别名。
    fn drop_tracked(&self, key: &str) {
        let canonical = self.lock_rt().canonical_key(key);
        if let Some(canonical) = canonical {
            self.drop_session(&canonical);
        }
    }

    /// 任务还在、而且没被取消。
    pub(super) async fn task_open(&self, task_id: &str) -> bool {
        let wanted = task_id.to_string();
        self.db(move |s| s.task_status(&wanted))
            .await
            .ok()
            .flatten()
            .is_some_and(|status| status != TaskStatus::Cancelled)
    }
}
