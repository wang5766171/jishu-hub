//! v0.10.0 需求2：任务指挥台——运行态、事件门入口、定时巡检、对外查询。
//!
//! 本模块是 [`CommandCenterService`] 的外壳：运行态的类型定义（在册会话、等待回音的分派者
//! 调用、被接管的请求）、服务本体和它的构造与接线、事件门的入口
//! [`CommandCenterService::on_events`]、每两秒一次的巡检 [`CommandCenterService::tick`]、
//! 启动恢复 [`CommandCenterService::recover`]。
//! 推导状态的逻辑在别的文件里，都是同一个类型的 `impl` 块：`engine.rs`
//! （调度 / 执行 / 复核）、`caretaker.rs`（看护）、`approval.rs`（三档审批）、
//! 本目录的 `mod.rs`（出方案、任务级操作、人的介入）；只动本模块运行态的在子模块
//! `service/` 下——`absorb.rs`（事件吸收）、`tracked.rs`（在册会话的簿记）、`tick.rs`
//! （巡检的内部步骤）、`record.rs`（记录工具交来的结果）、`lead_session.rs`（主会话的
//! 视图和轮次）、`lead_queue.rs`（主会话的排队消息）、`keepalive.rs`（实例保活）。
//! 回合追踪的数据结构在 `launcher.rs`。
//!
//! ## 一个步骤的一生
//!
//! ```text
//! Queued ─依赖全部完成─▶ Ready ─领到并行名额─▶ Running ─复核通过─▶ Completed
//!   │                                      │           │
//!   │ 依赖里有步骤失败 / 跳过 / 打断          │           ├ 复核要返工（≤2 轮）──▶ Running（同一会话再来一轮）
//!   └─▶ 标「受阻」，等人处理                   │           ├ 复核受阻 / 执行者自己说 blocked ──▶ Blocked
//!                                          │           ├ 没有任何产出就出错（≤2 次）──▶ 10s / 30s 后自动重试
//!                                          │           └ 有产出后出错 / 重试用尽 ──▶ Failed
//! ```
//!
//! 人随时可以介入：打断（Running ─▶ Interrupted）、推进（往执行者会话补一句
//! 话，─▶ Running）、重试（─▶ Ready 重新排队）、跳过（─▶ Skipped）、取消任务。
//! 看护只把「长时间没有新进展」标成疑似卡住，从不替人处置。
//!
//! ## 两个时间源，一处出口
//!
//! - **事件门**（`on_events`）在会话事件的必经之路上被调用，必须立刻返回：
//!   只改内存、往无界通道里放东西，**不做任何 IO、不持锁调用外部代码、
//!   不 panic**。需要落库的事（会话号解析、步骤状态推进）交给巡检。
//! - **巡检**（`tick`）是唯一的调度点，两次巡检之间用 `tick_lock` 互斥；
//!   每一步的执行、复核、裁决各自 `tokio::spawn` 出去，巡检本身很快返回。
//! - 所有阻塞 IO（SQLite）经 `db()` 放进阻塞线程池，不占异步工作线程。
//!
//! ## 租约
//!
//! 步骤从 Ready 变 Running 时写入随机 `lease_token`。后台任务写步骤状态时
//! 必须带上自己领取时的租约（`update_step_with_lease`），租约不符就放弃——
//! 人已经重试 / 打断 / 跳过了这个步骤，过期任务的结果不该覆盖新一轮。
//!
//! ## 会话键
//!
//! 新会话先用临时键（`pending-…`）追踪，`SessionResolved` 事件到达后记下
//! 别名（真实会话号 ─▶ 临时键）并把真实会话号落库；之后两种键都能找到同一
//! 份追踪。**只追踪在册的执行者 / 分派者会话**；其余会话的事件原样放行。

use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use tokio::sync::{mpsc, oneshot, Notify, Semaphore};

use super::engine::{self, TrackedInfo};
use super::launcher::{
    BoxFut, DispatcherReply, NewRequest, RequestMeta, Role, Timer, TokioTimer, Tracked,
    TurnLauncher, TurnSignal, TurnTracker,
};
use super::model::*;
use super::recover::recover_in_store;
use super::store::Store;

/// 主会话的排队消息：引擎问着分派者的那一轮还活着时，人在主会话里说的话先排队、收场时送出去
///（v0.10.2 需求15 批次02）。函数体原样从本文件搬过去的（收尾项 D20）。
mod lead_queue;

/// 事件吸收：一条引擎事件怎么记进运行态（放行 / 接管 / 排给巡检）。
/// 函数体原样从本文件搬过去的（收尾项 D20）。
mod absorb;
/// 实例保活：登记 / 心跳、清掉过期了的实例、档案被哪个别的活实例占着（v0.10.2 需求16）。
/// 函数体原样从本文件搬过去的（收尾项 D20）。
mod keepalive;
/// 主会话的视图和轮次：发言权、现状块、方案轮、接着跑。
/// 函数体原样从本文件搬过去的（收尾项 D20）。
mod lead_session;
/// 记录工具交来的结果：主会话经工具交的动作、执行者经工具报的步骤结果。
/// 函数体原样从本文件搬过去的（收尾项 D20）。
mod record;
/// 巡检的内部步骤：恢复、一轮巡检里做的事、落盘、清工作树。
/// 函数体原样从本文件搬过去的（收尾项 D20）。
mod tick;
/// 在册会话的簿记：登记 / 撤销、轮次号、等待回音、打断、快照。
/// 函数体原样从本文件搬过去的（收尾项 D20）。
mod tracked;

/// 事件门留下、等巡检落库的事。
#[derive(Debug, Clone)]
pub(super) enum Work {
    /// 会话的真实会话号解析出来了，记到任务（分派者）或步骤（执行者）上。
    PersistAlias {
        key: String,
        task_id: String,
        step_id: Option<String>,
    },
    /// 回合刚有动静，而人在这之前已经要求打断（S5）：现在把中止送过去。
    /// 中止要调运行时，不能在事件门里做，所以留给巡检。
    AbortTurn { key: String },
    /// 不在册的会话上来了新的用户消息（v0.10.0 公司实测反馈第 9 条）：查档案，看它是不是
    /// 一个已停下步骤的会话；是的话让这一步继续。查档案做 IO，不能在事件门里做。
    UserMessageOnUntracked { key: String },
    /// 人在常规会话页里和分派者说完一句、分派者答完了（v0.10.0 公司实测反馈轮装包后第二轮）：
    /// 看它有没有要让引擎做的事。要做 IO，不能在事件门里做。
    LeadReplied {
        task_id: String,
        reply: Result<String, String>,
        /// 这一轮里它经 `jishu_action` 工具交来的动作，按调用先后（没有就是空的，看回复文字里的动作块）。
        tool_actions: Vec<super::talk::TalkAction>,
    },
}

/// 正在等分派者回音的一次调用。
pub(super) struct PendingDispatch {
    /// 这次提问的号（[`Runtime::next_ask_seq`]）：这一轮的收场只认这个号的那一份记录（[`Runtime::absorb`]）。
    /// 回音连着这一轮「问过且答了」的判定（[`DispatcherReply`]）。
    pub seq: u64,
    pub tx: oneshot::Sender<DispatcherReply>,
    /// 这一轮是什么（DispatcherTurn 的 kind）。出方案的轮次（dispatch / replan / batch）思考与工具
    /// 给人看，其余轮次整轮不给看（v0.10.0 装包后第七轮反馈第 2 条）。
    pub kind: String,
    /// 出方案轮次开头的那条「正在出方案」分隔线已经发过界面（[`CommandCenterService::take_plan_turn_announcement`]）。
    pub announced: bool,
    /// 引擎已经不等这一轮了（等到了设置的时限，v0.10.1 需求4 L3）。那一轮还在跑：记录留到它结束，
    /// 事件门照「出方案轮次」对待——它余下的文字不发给界面，不再以普通回答的样子流进会话。
    pub timed_out: bool,
    /// 超时之后那条改了说法的分隔线已经发过界面（[`CommandCenterService::take_plan_turn_retitle`]）。
    pub retitled: bool,
}

/// 这个会话上引擎正在问分派者的那一轮，界面上怎么对待。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EngineTurnView {
    /// 不是引擎的轮次（人在说话，或没有轮次）：一切照常。
    NotEngine,
    /// 引擎的轮次，但不是出方案（复核 / 裁决 / 转述 / 处置）：中间事件一条都不发界面；只有主会话把事带到
    /// 你面前的**提问卡**、和出过卡的那一轮的**收场**例外（见 [`EngineTurnView::event_reaches_ui`]，
    /// v0.10.3 需求2 批次06）。
    Hidden,
    /// 出方案的轮次：思考、工具、回合起落发界面；写给引擎的文字不发。
    PlanVisible,
}

impl EngineTurnView {
    /// 这一轮里这一条事件发不发界面——事件门放行口径的**单一来源**（v0.10.3 需求2 批次06）：
    /// 门（`commands::command_center_launcher::command_center_gate`）只调它，不再自己写分支；
    /// 读源码的守卫用例钉住这一点。
    ///
    /// - [`Self::NotEngine`]：一切照常。
    /// - [`Self::Hidden`]（复核 / 裁决 / 转述 / 处置）：文字是写给引擎的 JSON、工具流水是它和引擎之间的事，
    ///   一条都不刷。**例外两样**：① 主会话把事带到你面前的**提问卡**（`InteractionRequest`，v0.10.3 需求2
    ///   后半 ⑧）——以前整轮藏住，卡在界面上一张都看不到，用户只能在引擎超时窗口过后被当成「没答」，
    ///   走查修复 B1 的「问过且答了」配对在真机上根本没机会生效；② **出过卡的那一轮的收场**（`TurnComplete`，
    ///   `asked` 为真时）——界面靠它关掉卡起的那条流，登记簿（`acp_runtime::pending_prompts`）靠它销掉没答的卡，
    ///   不然引擎下一轮会误以为卡还挂着、白等满 120 片。没出过卡的轮次收场照旧不发：界面没有为它起过流，
    ///   发了只会给每一次引擎私下问主会话都记一笔「回复完成」。
    /// - [`Self::PlanVisible`]：思考、工具、回合起落发界面；写给引擎的文字（`TextDelta` / `Message`）不发。
    ///
    /// `asked`：这一轮主会话出没出过提问卡（挂着的、答过的都算，[`TurnTracker::asked`]）。
    pub fn event_reaches_ui(
        self,
        asked: bool,
        event: &crate::agent::normalized::NormalizedEvent,
    ) -> bool {
        use crate::agent::normalized::NormalizedEvent;
        match self {
            EngineTurnView::NotEngine => true,
            EngineTurnView::Hidden => {
                matches!(event, NormalizedEvent::InteractionRequest { .. })
                    || (asked && matches!(event, NormalizedEvent::TurnComplete { .. }))
            }
            EngineTurnView::PlanVisible => !matches!(
                event,
                NormalizedEvent::TextDelta { .. } | NormalizedEvent::Message { .. }
            ),
        }
    }
}

/// 「请主会话」通道的全局同时在跑上限（v0.10.3 需求2 并入第 6 件）：出方案（拆步 /
/// 改写 / 安排下一批）、复核、处置、裁决、转达，连同会话里发起任务的第一轮、完成汇报 / 停下转告 /
/// 排队话冲队列（接入层的送话），全部共用这一道闸——同一时刻最多这么多轮在往主会话跑，超出的
/// 排队依次发起。治的就是 2026-12-22 早 06:48 那种场面：70 个任务同时各给主会话发了一条、各起了
/// 一个引擎，接着限流 / 连接被重置一共 164 次。每个任务自己的锁（`dispatcher_permit`）不动：那把
/// 锁管「同一任务同一时刻只做一件」，这道闸管「任务之间同时在跑几件」。**数值是代定
/// E(需求2)-1**（定为 4 的理由与不覆盖的范围见需求2 批次01 的 02 / 决策清单）；人在主会话里自己
/// 打字不经这道闸（那是人的动作，不该被后台任务堵着）。
pub const LEAD_TURN_LIMIT: usize = 4;

/// 内存运行态。`on_events` 与各后台任务共用一把锁，锁内不做 IO。
pub(super) struct Runtime {
    /// 键（临时键或发起时给的会话号）─▶ 在册会话。
    pub sessions: HashMap<String, Tracked>,
    /// 别名键 ─▶ `sessions` 里的键。
    pub aliases: HashMap<String, String>,
    /// 正在等回音的分派者调用：任务 id ─▶ 回传通道 + 这一轮是什么。
    pub pending_dispatch: HashMap<String, PendingDispatch>,
    /// 「问分派者」的号，一次提问一个、只增不减：这次提问装上的追踪和它挂上的等待记录各记一份，
    /// 回合结束按号相认。
    pub next_ask_seq: u64,
    /// 执行者回合的轮号，一轮一个、只增不减（B2-R5）：每轮发起时装上追踪、随收场交给引擎，
    /// 引擎据此认「是哪一轮结束的」——同一步在这轮之后又发过新一轮的，旧收场直接丢弃。
    pub next_turn_seq: u64,
    pub work: VecDeque<Work>,
    pub request_tx: mpsc::UnboundedSender<NewRequest>,
    pub request_rx: mpsc::UnboundedReceiver<NewRequest>,
    /// 排定了自动重试的步骤（等待期间不重复处理）。
    pub retrying: HashSet<String>,
    /// 这次运行接管档案（启动恢复）的时刻（v0.10.2 需求15 批次13）：应用启动以后不自动去问主会话——
    /// 完成汇报、停住说明只对这之后发生的事发起。没恢复过是 0（测试夹具不恢复时等于不设界）。
    pub resumed_at: i64,
    /// 正在处理中（分派者调用或答复送达进行中）的请求 id。
    pub in_flight_requests: HashSet<String>,
    /// 每个请求已经请分派者处理过几次。
    pub request_attempts: HashMap<String, u32>,
    /// 每个请求答复送达失败了几次。
    pub resolve_attempts: HashMap<String, u32>,
    /// 请求 id ─▶ 请求内容（只活在内存里；重启时未完结的请求一律作废）。
    pub request_meta: HashMap<String, RequestMeta>,
    /// 每个任务一把锁：同一任务同一时刻只有一轮分派者调用。
    pub dispatcher_locks: HashMap<String, Arc<tokio::sync::Mutex<()>>>,
    /// 人正在和分派者说话的那一轮，按任务记（v0.10.0 装包后第二轮补修）：从人按下发送到分派者
    /// 答完，整段拿着那个任务的发言权——引擎要请分派者出方案 / 复核 / 处置得排在后面，不然
    /// 引擎会把人的回答当成自己要的结论，人的回答也在界面中途停掉。
    pub lead_turns: HashMap<String, LeadTurn>,
    /// 处置编排预拿的送话发言权（v0.10.3 集中测试 P-1 修复）：relay_stop_report_before_handle
    /// 已替这次停住转告把任务的发言权拿到手（排在锁队列最前面，说明回合收场才放），按任务号
    /// 记一笔——接入层的送话（deliver_queued_lead_message）调 begin_lead_turn_gated 时看到
    /// 这一笔就直接复用攢着的锁，不重新排队（重新拿会把 LeadTurn 覆盖丢掉，锁随 Drop 释放，
    /// 编排的先后就乱了）。看门狗见 completion.rs。
    pub lead_turns_preclaimed: std::collections::HashSet<String>,
    /// 分派者「打断并继续」进行到一半的步骤：打断已经送出去、还没等到那一轮收场，按步骤记
    /// （见 [`Continuation`]）。收场时由 `handle_turn_end` 取走。
    pub continuations: HashMap<String, Continuation>,
    /// 最近一次记下的内部错误（诊断用；写入经 `record_error`，同时落日志）。
    pub last_tick_error: Option<String>,
    /// 上一次记过日志的配置问题（`settings.rs` 读到的「哪里不对」+ 那时配置文件的修改时刻）。巡检每 2 秒
    /// 读一次配置，同一个问题、文件没再动过就只在第一次出现时记；问题解决了清空，下次再出现会重新记
    /// （判定见 `settings::note_problem`）。
    pub settings_problem: Option<super::settings::NotedProblem>,
    /// 引擎问着的那一轮活着时，人在主会话里「引导插话」排队的话，按任务记（v0.10.2 需求15 批次02，
    /// 02 的 17.4 / E48）：那一轮收场时按「用户在主会话里说话」的正常路径送出去
    /// （[`CommandCenterService::flush_lead_pending`]）；任务取消时丢弃并记时间线。
    pub lead_pending_messages: HashMap<String, Vec<String>>,
    /// 这一轮应用生命周期里已经收拾过工作树的任务（v0.10.2 需求16）：免得巡检每 2 秒对同一个
    /// 已收场的任务再清一遍。重启后为空——剩下的（脏的 / 没合并的）树再看一次、再报一次。
    pub swept_worktree_tasks: HashSet<String>,
    /// 正在做「完成汇报」的任务（v0.10.2 需求15 批次08）：汇报那一轮是几分钟的模型调用，
    /// 巡检期间不再重复发起；事件写成功后库里的判定翻假，这里只是防并发。重启后为空。
    pub completion_reporting: HashSet<String>,
    /// 「请主会话」通道的全局名额（v0.10.3 需求2 并入第 6 件，[`LEAD_TURN_LIMIT`] 个）：
    /// 引擎的问（`launcher.rs` 的 `ask_dispatcher_holding`）、会话里发起任务的第一轮
    /// （`lifecycle.rs` 的 `open_lead_conversation`）与接入层的送话（`commands` 的
    /// `deliver_queued_lead_message`）各拿着一个名额跑，满了排队。
    pub lead_slots: Arc<Semaphore>,
    /// 最近一次「问用户」的轮次里，主会话有没有出过提问卡且等到了人（v0.10.3 需求2 后半）：
    /// 人工审核档的处置据此区分「问过了、用户答了（动作照执行）」与「没问 / 没人答（只记建议）」。
    /// 按任务记、每次问完覆盖；处置流程读完即弃，不落库。
    pub ask_user_answered: HashMap<String, bool>,
    /// 「调整方案没成 → 交回主智能体重试」已经交回过几轮，按任务记（v0.10.3 需求3 批次05）：
    /// 交回最多 [`MAX_REPLAN_RETRIES`] 轮，仍不过才停下等人；方案成功落地时清零（`replan_task`），
    /// 重启归零（内存态，重启后第一次再没成从头计）。
    pub replan_retries: HashMap<String, u32>,
    /// 正在主会话里跑的「机枢代送的回合」（v0.10.3 需求2 批次07）：会话键 ─▶ 这一轮的身份。
    /// 接入层送话前登记（[`CommandCenterService::begin_hub_turn`]）、这一轮的收场过门时取走
    /// （[`CommandCenterService::hub_turn_ended_by_turn_complete`]）——两头各发一条显式事件给界面，
    /// 界面据此接流 / 补读。重启后为空（上一轮随进程没了）。
    pub hub_turns: HashMap<String, HubTurn>,
    /// 代送回合的号，一轮一个、只增不减：界面拿它对上开始 / 结束两条事件。
    pub next_hub_turn_no: u64,
}

/// 分派者「打断并继续」（`handle.rs`）里「打断之后要接着发给执行者的话」。只在内存里：重启后
/// 那一轮随进程一起没了——步骤按启动恢复的规矩办（标「已打断」等人处理，v0.10.2 需求15 批次13），
/// 这一句不再接着发。
pub(super) struct Continuation {
    /// 发起打断时这一步的租约：回合收场时对不上，就不是那一轮的收场（人已经重试 / 推进过），不接着发。
    pub lease: Option<String>,
    pub instruction: String,
    /// 打断时已经多久没有新进展（写进接着发的那句话里）。
    pub idle_secs: u64,
    /// 中止送出去的时刻。过了宽限期那一轮还没收场（工具不响应中止 / 进程失联），按已收场处理。
    pub abort_at: i64,
}

/// 打断送出去之后，最多等这么久让那一轮自己收场。
pub(super) const INTERRUPT_GRACE_MS: i64 = 15_000;

/// 人在分派者会话里的那一轮拿着的发言权：锁随这一轮存活（见 [`CommandCenterService::begin_lead_turn`]），
/// 放进 `Runtime::lead_turns` 时按任务号记。
pub(super) struct LeadTurn {
    /// 只为它的 Drop 攥着锁：这一项从 `lead_turns` 里拿掉，锁就还回去。
    #[allow(dead_code)]
    permit: tokio::sync::OwnedMutexGuard<()>,
    /// 「请主会话」的全局名额（v0.10.3 需求2 并入第 6 件）：引擎代人送的送话（完成汇报 / 停下转告 /
    /// 排队话）与会话里发起任务的第一轮在拿发言权前先拿名额，名额就拴在这里——主智能体答完
    ///（`absorb` 收走 LeadTurn）或话没发出去（`release_lead_turn`）时随 Drop 归还。人在主会话里
    /// 自己打字的那一轮不带名额（`None`）：人的动作不该被后台任务堵着。
    #[allow(dead_code)]
    lead_slot: Option<tokio::sync::OwnedSemaphorePermit>,
}

/// 读一个会话的消息（接入层建服务之后交给引擎，[`CommandCenterService::set_session_reader`]）：
/// （智能体号，按步骤项目路径换算的编码名，会话号）→ 这条会话的消息。`look`（看一步）用它读
/// 执行者的会话——和界面上打开步骤会话同一条读法（`commands::command_center` 的产物查询是
/// 现成范例）。引擎不自己碰智能体的会话文件。
pub type SessionReader = std::sync::Arc<
    dyn Fn(&str, &str, &str) -> Result<Vec<crate::session::Message>, String> + Send + Sync,
>;

/// 机枢替人送进主会话的那一句话是哪条路送来的（v0.10.3 需求2 批次07）：三条路都经
/// [`LeadMessageSender`] → 接入层的 `deliver_queued_lead_message` → 会话发送本体，界面只认
/// 「这一轮是机枢代送的」；带上路名只为日志与排查（哪条路发的、在哪个会话上）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LeadMessageKind {
    /// 任务完成后的汇报（`completion.rs` 的 `run_completion_report`）。
    CompletionReport,
    /// 步骤停下等人时请主会话说明（`completion.rs` 的 `run_stop_report`）。
    StopReport,
    /// 引擎问着的那一轮收场后，把人排在主会话里的话冲出去（`service/lead_queue.rs` 的 `flush_lead_pending`）。
    QueuedMessage,
    /// 调整方案没成，把原因交回主智能体改了再交（`talk.rs` 的 `after_replan_failed`）。
    ReplanRetry,
}

impl LeadMessageKind {
    pub fn as_str(self) -> &'static str {
        match self {
            LeadMessageKind::CompletionReport => "completion_report",
            LeadMessageKind::StopReport => "stop_report",
            LeadMessageKind::QueuedMessage => "queued_message",
            LeadMessageKind::ReplanRetry => "replan_retry",
        }
    }
}

/// 一个正在跑的「机枢代送的回合」的身份（v0.10.3 需求2 批次07）：开始 / 结束两条事件
/// （`hub-turn-started` / `hub-turn-ended`）带的就是它，字段跨端 snake_case。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct HubTurn {
    pub turn_no: u64,
    pub task_id: String,
    pub kind: LeadMessageKind,
    /// 跑在哪个会话上（在册的规范键）。
    pub session_id: String,
    pub started_at: i64,
}

/// 结束事件多带一样：怎么结束的（`turn_complete` = 这一轮正常收场过门；`send_failed` = 话没发出去，
/// 根本没有这一轮——界面把开始事件起的流撤掉）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum HubTurnEnd {
    TurnComplete,
    SendFailed,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct HubTurnEndedEvent {
    #[serde(flatten)]
    pub turn: HubTurn,
    pub reason: HubTurnEnd,
    pub at: i64,
}

/// 「怎么把一句排队的话按用户的正常路径送进主会话」（接入层建服务之后交给引擎，
/// [`CommandCenterService::set_lead_message_sender`]）：收任务号、这条路的名字和那句话，自己拿发言权、附任务
/// 现状块、走会话发送（v0.10.2 需求15 批次02，02 的 17.4 / E48）。事件门在引擎问着的那一轮
/// 收场时调它——必须立刻返回（IO 自己起任务做），事件通路上不做 IO。没告诉过 = 排队的话
/// 送不出去（记日志）。
pub type LeadMessageSender = Arc<dyn Fn(&str, LeadMessageKind, &str) + Send + Sync>;

/// 「把这些会话的引擎停掉并等它们退出」（接入层建服务之后交给引擎，
/// [`CommandCenterService::set_engine_stopper`]，v0.10.2 需求16）：收场清树在删一棵树之前先收掉
/// 住在那棵树里的进程——Windows 上一个目录被进程当成当前目录时 git 删不掉（1.9 真机 WTM-3）。
/// 停法用的是删会话「立即停引擎」同一套（`chat::stop_session_engine`，内部限时等收尾）；
/// 每一项是（智能体号，会话号）。没告诉过（单测的假运行时）= 清树照旧直接删。
pub type EngineStopper = Arc<dyn Fn(&[(String, String)]) -> BoxFut<()> + Send + Sync>;

/// 「引导插话」被排队时给前端的回执前缀（[`CommandCenterService::queue_lead_steer`]）：前端认出
/// 它就知道这句话没丢、已排队等那一轮结束（照仓库里 `[worktree_dirty]` 这类前缀的做法）。
pub const LEAD_ENGINE_TURN_PREFIX: &str = "[lead_engine_turn]";

/// 人在分派者会话里开始说话：发送入口要的两样东西。
#[derive(Debug, Clone)]
pub struct LeadTurnStarted {
    pub task_id: String,
    /// 要附在消息后面的任务现状块（`talk::talk_context_block`）。
    pub block: String,
}

impl Default for Runtime {
    fn default() -> Runtime {
        let (request_tx, request_rx) = mpsc::unbounded_channel();
        Runtime {
            sessions: HashMap::new(),
            aliases: HashMap::new(),
            pending_dispatch: HashMap::new(),
            next_ask_seq: 0,
            next_turn_seq: 0,
            work: VecDeque::new(),
            request_tx,
            request_rx,
            retrying: HashSet::new(),
            resumed_at: 0,
            in_flight_requests: HashSet::new(),
            request_attempts: HashMap::new(),
            resolve_attempts: HashMap::new(),
            request_meta: HashMap::new(),
            dispatcher_locks: HashMap::new(),
            lead_turns: HashMap::new(),
            lead_turns_preclaimed: std::collections::HashSet::new(),
            continuations: HashMap::new(),
            last_tick_error: None,
            settings_problem: None,
            lead_pending_messages: HashMap::new(),
            swept_worktree_tasks: HashSet::new(),
            completion_reporting: HashSet::new(),
            lead_slots: Arc::new(Semaphore::new(LEAD_TURN_LIMIT)),
            ask_user_answered: HashMap::new(),
            replan_retries: HashMap::new(),
            hub_turns: HashMap::new(),
            next_hub_turn_no: 0,
        }
    }
}

impl Runtime {}

/// [`Runtime::absorb`] 的结果。
struct Absorbed {
    /// 继续放行给界面的事件；`None` = 已被指挥台接管，不再放行。
    ev: Option<TapEvent>,
    /// 需要巡检立刻跟进。
    wake: bool,
    /// 分派者会话上的一轮收场了（等它收场的提问靠这个立刻继续，见 `launcher.rs` 的 `await_dispatcher_idle`）。
    settled: bool,
}

impl Absorbed {
    fn pass(ev: TapEvent) -> Absorbed {
        Absorbed {
            ev: Some(ev),
            wake: false,
            settled: false,
        }
    }
}

/// 「这家智能体当主智能体（分派者）时，它的会话带不带 `jishu_action` 工具」的判定：收智能体号、答带不带。
/// 由接入层交给引擎（[`CommandCenterService::set_lead_action_tool_probe`]：问能力位和随包扩展开没开），
/// 引擎自己不认识任何一家智能体（v0.10.0 终审 Z-P1-7）。
pub type LeadActionToolProbe = Arc<dyn Fn(&str) -> bool + Send + Sync>;

/// 「这家智能体当执行者时，它在项目目录里的会话带不带 `jishu_step_result` 工具」的判定：收智能体号、答带不带。
/// 由接入层交给引擎（[`CommandCenterService::set_step_result_tool_probe`]：问能力位和随包扩展开没开），
/// 引擎自己不认识任何一家智能体（同 [`LeadActionToolProbe`]）。
pub type StepResultToolProbe = Arc<dyn Fn(&str) -> bool + Send + Sync>;

/// 「这家智能体叫什么」的判定：收智能体号、答显示名（叫不出是 `None`）。由接入层交给引擎
/// （[`CommandCenterService::set_agent_label_probe`]，见 `step_agent.rs`）：时间线里写到执行者时用显示名。
pub type AgentLabelProbe = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;

/// 「这家执行者有哪些模型候选」的判定（2026-12-24 批次02 反馈）：收执行者号、
/// 答候选清单（(服务商, 模型 id) 对，与发起页模型下拉同源）或拒绝原因（不是内置智能体 /
/// 不支持选模型——原因原样进退回的话里）。由接入层建服务之后交给引擎
/// （[`CommandCenterService::set_model_options_probe`]，见 `dispatch.rs`）：方案里写了
/// model / provider 的步骤校验「在不在候选里」用；没告诉过 = 校验只做成对那道、不查候选。
pub type ModelOptionsProbe =
    Arc<dyn Fn(&str) -> Result<Vec<(String, String)>, String> + Send + Sync>;

/// 指挥台服务。构造出来就是 `Arc`：后台任务各自持有一份。
pub struct CommandCenterService {
    pub(super) store: Store,
    pub(super) launcher: Arc<dyn TurnLauncher>,
    /// 事件出口：每写一条时间线就调一次（Tauri 层在这里发 `command-center-event`）。
    pub(super) emit: Arc<dyn Fn(&TaskEvent) + Send + Sync>,
    /// 变更出口（不写时间线的那种变更）：步骤 / 分派者的会话号落库之后调一次，带任务号。
    /// Tauri 层发的还是 `command-center-event`——界面只认「这个任务有变化，重读」。
    /// 不发的话，界面上靠会话号画的东西（步骤卡上的「进入会话」）要等这个任务下一次
    /// 写时间线才出现（v0.10.0 需求2 装包后第九轮反馈）。
    changed: Arc<dyn Fn(&str) + Send + Sync>,
    rt: Mutex<Runtime>,
    // v0.10.1 需求6：`handoff.rs` 换执行者重做时，步骤落库到交接登记完之间要攥住它不让巡检推进。
    pub(super) tick_lock: tokio::sync::Mutex<()>,
    /// 跨智能体会话共享（v0.10.1 需求6）：某一步换人重做时在步骤会话上切段要用的几样东西——聚合会话库、
    /// 怎么读一个原生会话、它的记录在磁盘的什么地方。接入层在服务建好之后交给引擎（[`Self::set_handoff_hooks`]，
    /// 见 `handoff.rs`）；没交给 = 换执行者重做不带前一位执行者的记录，照常从头做。
    pub(super) handoff: std::sync::OnceLock<Arc<super::handoff::HandoffHooks>>,
    pub(super) clock: Arc<dyn Fn() -> i64 + Send + Sync>,
    /// 等待（超时、退避）用的计时器；与 `clock` 配套（测试里一起换成假的）。
    pub(super) timer: Arc<dyn Timer + Send + Sync>,
    pub(super) dispatcher_cwd: PathBuf,
    /// 本进程的实例号（v0.10.2 需求16 的「一个步骤一个执行者」）：随机数，进程活着就不变；
    /// 登记在档案库 `live_instances` 里（启动登记、巡检循环里心跳），它派发的每一步租约上都带着它。
    pub(super) instance_id: String,
    /// 档案此刻被哪个**别的**活实例占着（`None` = 没被占）：被占着时不恢复、不巡检，界面顶上提示
    /// （`archive_held_by`）。只在 [`CommandCenterService::start`] 的循环里写。
    archive_held: Mutex<Option<String>>,
    /// 「这家智能体当主智能体时，它的会话带不带 `jishu_action` 工具」——接入层建服务之后告诉引擎
    /// （[`Self::set_lead_action_tool_probe`]：能力位 + 随包扩展开没开）。引擎自己不认识任何一家智能体
    /// （v0.10.0 终审 Z-P1-7）；没告诉过 = 都不带，主智能体一律在回复末尾写动作块。
    lead_action_tool: Mutex<LeadActionToolProbe>,
    /// 「这家智能体当执行者时，它的会话带不带 `jishu_step_result` 工具」——接入层建服务之后告诉引擎
    /// （[`Self::set_step_result_tool_probe`]：能力位 + 随包扩展开没开；2026-12-10 第四个测试包反馈第 5 条）。
    /// 没告诉过 = 都不带，执行者一律在回复末尾写 STEP_RESULT 行。
    step_result_tool: Mutex<StepResultToolProbe>,
    /// 「这家智能体叫什么」——接入层建服务之后告诉引擎（[`Self::set_agent_label_probe`]，见 `step_agent.rs`）：
    /// 时间线里写到执行者时用显示名，不露内部代号；没告诉过 = 都叫不出名字。
    pub(super) agent_labels: Mutex<AgentLabelProbe>,
    /// 「这家执行者有哪些模型候选」——接入层建服务之后告诉引擎（[`Self::set_model_options_probe`]，
    /// 见 `dispatch.rs`；2026-12-24 批次02 反馈）：方案里写了模型的步骤校验候选用；
    /// 没告诉过 = 不查候选（只做成对那道校验）。
    model_options: Mutex<Option<ModelOptionsProbe>>,
    /// 「怎么读一个会话的消息」——接入层建服务之后告诉引擎（[`Self::set_session_reader`]）。
    /// `look`（看一步）用它读执行者的会话；没告诉过 = 读不到，回执里说明原因。
    session_reader: Mutex<Option<SessionReader>>,
    /// 「怎么把一句排队的话按用户的正常路径送进主会话」——接入层建服务之后告诉引擎
    /// （[`Self::set_lead_message_sender`]）。引擎问着的那一轮收场时用它把待发队列冲出去
    /// （02 的 17.4 / E48）。
    lead_message_sender: Mutex<Option<LeadMessageSender>>,
    /// 停住转告的「查候选 + 写去重事件」串行闸（v0.10.3 集中测试 P-1 修复）：巡检与处置轮
    /// 发起前的编排（`handle.rs` 的 `auto_handle`）可能几乎同时为同一个停住查候选——两边都在
    /// 「事件还没写」的窗口里查到同一条，各写各的事件、各送一遍话（时间线双事件 + 主会话双
    /// 转告）。这一把互斥把「查 + 写」串起来：先到的写完事件，后到的查不到就空手而回。
    pub(super) stop_report_claim: tokio::sync::Mutex<()>,
    /// 「怎么把会话的引擎停掉并等退出」——接入层建服务之后告诉引擎
    /// （[`Self::set_engine_stopper`]）。收场清树删一棵树之前用它收掉住在树里的进程。
    engine_stopper: Mutex<Option<EngineStopper>>,
    /// v0.10.3 需求32：`safe_delete` 的审计记录先落这里（观察者在阻塞线程池上跑，任务层不起异步任务），
    /// 巡检每轮取走写时间线（[`Self::record_safe_delete`]）。
    pub(super) safe_delete_queue: Arc<Mutex<Vec<crate::safe_delete::AuditRecord>>>,
    /// 事件门有新东西时叫醒巡检循环。
    wake: Notify,
    /// 分派者会话上一轮收场了：等上一轮收场的提问（`launcher.rs` 的 `await_dispatcher_idle`）靠它立刻继续。
    pub(super) turn_settled: Notify,
    jobs: Arc<AtomicUsize>,
    /// 测试用：设置不经插件配置面，直接给一份（见 `queries.rs` 的 `settings` / `set_settings`）。
    #[cfg(test)]
    pub(super) settings_override: Mutex<Option<CcSettings>>,
}

fn system_now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

impl CommandCenterService {
    /// 系统时钟 + tokio 计时器。
    pub fn new(
        store: Store,
        launcher: Arc<dyn TurnLauncher>,
        emit: Arc<dyn Fn(&TaskEvent) + Send + Sync>,
        changed: Arc<dyn Fn(&str) + Send + Sync>,
        dispatcher_cwd: PathBuf,
    ) -> Arc<Self> {
        Self::build(
            store,
            launcher,
            emit,
            changed,
            dispatcher_cwd,
            Arc::new(system_now_ms),
            Arc::new(TokioTimer),
        )
    }

    /// 时钟与计时器一起指定（测试用手拨的假时钟）。
    #[cfg(test)]
    pub(crate) fn with_timer(
        store: Store,
        launcher: Arc<dyn TurnLauncher>,
        emit: Arc<dyn Fn(&TaskEvent) + Send + Sync>,
        changed: Arc<dyn Fn(&str) + Send + Sync>,
        dispatcher_cwd: PathBuf,
        clock: Arc<dyn Fn() -> i64 + Send + Sync>,
        timer: Arc<dyn Timer + Send + Sync>,
    ) -> Arc<Self> {
        Self::build(store, launcher, emit, changed, dispatcher_cwd, clock, timer)
    }

    fn build(
        store: Store,
        launcher: Arc<dyn TurnLauncher>,
        emit: Arc<dyn Fn(&TaskEvent) + Send + Sync>,
        changed: Arc<dyn Fn(&str) + Send + Sync>,
        dispatcher_cwd: PathBuf,
        clock: Arc<dyn Fn() -> i64 + Send + Sync>,
        timer: Arc<dyn Timer + Send + Sync>,
    ) -> Arc<Self> {
        Arc::new(CommandCenterService {
            store,
            launcher,
            emit,
            changed,
            rt: Mutex::new(Runtime::default()),
            tick_lock: tokio::sync::Mutex::new(()),
            handoff: std::sync::OnceLock::new(),
            clock,
            timer,
            dispatcher_cwd,
            instance_id: uuid::Uuid::new_v4().simple().to_string(),
            archive_held: Mutex::new(None),
            lead_action_tool: Mutex::new(Arc::new(|_| false)),
            step_result_tool: Mutex::new(Arc::new(|_| false)),
            agent_labels: Mutex::new(Arc::new(|_| None)),
            model_options: Mutex::new(None),
            session_reader: Mutex::new(None),
            lead_message_sender: Mutex::new(None),
            stop_report_claim: tokio::sync::Mutex::new(()),
            engine_stopper: Mutex::new(None),
            safe_delete_queue: Arc::new(Mutex::new(Vec::new())),
            wake: Notify::new(),
            turn_settled: Notify::new(),
            jobs: Arc::new(AtomicUsize::new(0)),
            #[cfg(test)]
            settings_override: Mutex::new(None),
        })
    }

    // ── 内部工具 ────────────────────────────────────────────────────────

    pub(super) fn now(&self) -> i64 {
        (self.clock)()
    }

    /// 这次运行接管档案的时刻（[`Runtime::resumed_at`]）：应用启动以后不自动去问主会话，
    /// 完成汇报、停住说明只对这之后发生的事发起。
    pub(super) fn resumed_at(&self) -> i64 {
        self.lock_rt().resumed_at
    }

    /// 运行态锁。中毒也照常取出里面的东西（不向用户报错）。
    pub(super) fn lock_rt(&self) -> MutexGuard<'_, Runtime> {
        self.rt.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 告诉引擎「哪家智能体当主智能体时会带 `jishu_action` 工具」（接入层在服务建好之后调用，v0.10.0
    /// 终审 Z-P1-7）：`probe` 收智能体号、答带不带。引擎据此选跟主智能体说的措辞
    /// （[`Self::lead_handoff`]），自己不按身份认任何一家智能体。
    pub fn set_lead_action_tool_probe(&self, probe: LeadActionToolProbe) {
        *self
            .lead_action_tool
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = probe;
    }

    /// 接入层给的那条判定的副本（可以带进 `'static` 的闭包；见 [`Self::lead_talk_block`]）。
    fn lead_action_tool_probe(&self) -> LeadActionToolProbe {
        Arc::clone(
            &self
                .lead_action_tool
                .lock()
                .unwrap_or_else(|e| e.into_inner()),
        )
    }

    /// 告诉引擎「哪家智能体当执行者时会带 `jishu_step_result` 工具」（接入层在服务建好之后调用）：
    /// `probe` 收智能体号、答带不带。引擎据此选跟执行者说的收尾方式（[`Self::step_report`]），
    /// 把「怎么读一个会话的消息」交给引擎（见 [`SessionReader`]）。
    pub fn set_session_reader(&self, reader: SessionReader) {
        *self
            .session_reader
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(reader);
    }

    /// 现在装着的会话读取器（没装过 → `None`）。
    pub(super) fn session_reader(&self) -> Option<SessionReader> {
        self.session_reader
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// 告诉引擎「这家执行者有哪些模型候选」（接入层在服务建好之后调用，2026-12-24 批次02
    /// 反馈）：`probe` 收执行者号、答候选清单或拒绝原因。方案校验里写了
    /// model / provider 的步骤查「在不在候选里」用它（`reply_parse::validate_plan` 的候选那道）。
    pub fn set_model_options_probe(&self, probe: ModelOptionsProbe) {
        *self.model_options.lock().unwrap_or_else(|e| e.into_inner()) = Some(probe);
    }

    /// 现在装着的模型候选探针（没装过 → `None`；单测 / 嵌入多半没装）。
    pub(super) fn model_options_probe(&self) -> Option<ModelOptionsProbe> {
        self.model_options
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// 告诉引擎「怎么把会话的引擎停掉并等退出」（接入层建服务之后调用，v0.10.2 需求16）：
    /// 收场清树删一棵树之前，先收掉工作目录在那棵树里的进程（见 [`EngineStopper`]）。
    pub fn set_engine_stopper(&self, stopper: EngineStopper) {
        *self
            .engine_stopper
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(stopper);
    }

    /// v0.10.3 需求32：取走观察者落下的审计记录（巡检每轮调一次）。
    pub(super) fn take_safe_delete_records(&self) -> Vec<crate::safe_delete::AuditRecord> {
        std::mem::take(&mut *self
            .safe_delete_queue
            .lock()
            .unwrap_or_else(|e| e.into_inner()))
    }

    /// v0.10.3 需求32：删除审计 → 任务时间线。任务内发起的删除（收场清树）每条一个事件——删成了 /
    /// 超阈值没删 / 被拒三种，正文带路径与结果，字段（条目数 / 字节数 / 去向 / 发起方 / 耗时）在 data 里，
    /// 与日志同一份。不是任务内的（用户点的、脚本）没有任务号，不进时间线。
    pub async fn record_safe_delete(self: &Arc<Self>, record: crate::safe_delete::AuditRecord) {
        use crate::safe_delete::AuditResult;
        let Some(task_id) = record.task_id.clone() else {
            return;
        };
        let kind = match record.result {
            AuditResult::Deleted => "safe_delete",
            AuditResult::NeedsReview => "safe_delete_review",
            AuditResult::Rejected => "safe_delete_rejected",
            AuditResult::NotFound => return,
        };
        let text = format!("删除 {}：{}", record.path.display(), record.detail);
        let data = serde_json::to_value(&record).ok();
        let _ = self
            .push_event(NewEvent::new(
                &task_id,
                record.step_id.clone().as_deref(),
                kind,
                text,
                data,
                self.now(),
            ))
            .await;
    }

    /// 现在装着的引擎停法（没装过 → `None`，清树照旧直接删）。
    pub(super) fn engine_stopper(&self) -> Option<EngineStopper> {
        self.engine_stopper
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// 自己不按身份认任何一家智能体。
    pub fn set_step_result_tool_probe(&self, probe: StepResultToolProbe) {
        *self
            .step_result_tool
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = probe;
    }

    /// 这一步的执行者怎么报结果（2026-12-10 第四个测试包反馈第 5 条）：接入层说它的运行时带
    /// `jishu_step_result` 工具（能力位 + 随包扩展开着）就调工具上报，否则照旧在回复末尾写 STEP_RESULT 行。
    /// 用户关了这个扩展，这里就答「不带」——不给执行者一套调不通的工具叫它去试。
    pub(super) fn step_report(&self, executor_agent_id: &str) -> super::prompts::StepReport {
        let probe = Arc::clone(
            &self
                .step_result_tool
                .lock()
                .unwrap_or_else(|e| e.into_inner()),
        );
        if probe(executor_agent_id) {
            super::prompts::StepReport::Tool
        } else {
            super::prompts::StepReport::Text
        }
    }

    /// 阻塞 IO 放进阻塞线程池。
    pub(super) async fn db<T, F>(&self, f: F) -> Result<T, String>
    where
        F: FnOnce(&Store) -> Result<T, String> + Send + 'static,
        T: Send + 'static,
    {
        let store = self.store.clone();
        let out = tokio::task::spawn_blocking(move || {
            let r = f(&store);
            r
        })
        .await
        .map_err(|e| format!("后台操作异常结束：{e}"))?;
        out
    }

    pub(super) fn emit_event(&self, ev: &TaskEvent) {
        (self.emit)(ev);
    }

    /// 任务有变化、但没写时间线（会话号落库）：告诉界面重读这个任务。
    pub(super) fn task_changed(&self, task_id: &str) {
        (self.changed)(task_id);
    }

    /// 起一个后台任务。不在异步运行时里时什么都不做（不 panic），把原因记下来
    /// （见 [`Self::record_error`]）。
    pub(super) fn spawn_job(&self, job: impl Future<Output = ()> + Send + 'static) {
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            self.record_error("不在异步运行时里，没能启动后台任务");
            return;
        };
        let jobs = Arc::clone(&self.jobs);
        jobs.fetch_add(1, Ordering::SeqCst);
        handle.spawn(async move {
            job.await;
            jobs.fetch_sub(1, Ordering::SeqCst);
        });
    }

    /// 还在跑的后台任务数（测试用：确定性的「引擎跑完了没」信号）。
    #[cfg(test)]
    pub fn active_jobs(&self) -> usize {
        self.jobs.load(Ordering::SeqCst)
    }

    /// 最近一次记下的内部错误（测试断言「引擎没报错」用）。生产环境里错误在
    /// 记下的同时就写进了日志（[`Self::record_error`]）。
    #[cfg(test)]
    pub fn last_tick_error(&self) -> Option<String> {
        self.lock_rt().last_tick_error.clone()
    }

    /// 记下一个内部错误：留最近一条（诊断），并写日志——生产环境里没有别处
    /// 会读它，不落日志就等于静默吞掉。
    pub(super) fn record_error(&self, message: impl std::fmt::Display) {
        let message = message.to_string();
        log::warn!("[command-center] {message}");
        self.lock_rt().last_tick_error = Some(message);
    }

    // ── 事件门 ──────────────────────────────────────────────────────────

    /// 会话事件的必经之路。在册会话的事件被吸收进运行态；**执行者会话的
    /// 「工具审批」「向用户提问」两类事件被摘下**（交给审批路由），其余原样
    /// 返回给调用方继续送往界面。不在册的会话原样返回。
    ///
    /// 必须立刻返回：只改内存，不做 IO，不 panic。
    pub fn on_events(&self, session_key: &str, events: Vec<TapEvent>) -> Vec<TapEvent> {
        let mut out = Vec::with_capacity(events.len());
        let mut wake = false;
        let mut settled_task: Option<String> = None;
        {
            let mut rt = self.lock_rt();
            let Some(canonical) = rt.canonical_key(session_key) else {
                out.extend(events);
                return out;
            };
            let now = self.now();
            for ev in events {
                let absorbed = rt.absorb(&canonical, session_key, ev, now);
                wake |= absorbed.wake;
                if absorbed.settled {
                    settled_task = rt.sessions.get(&canonical).map(|t| t.task_id.clone());
                }
                out.extend(absorbed.ev);
            }
        }
        if wake {
            self.wake.notify_one();
        }
        if let Some(task_id) = settled_task {
            // 那一轮收场了：把人在主会话里排队的话送出去（只动内存 + 接入层自己起任务的发送办法）。
            self.flush_lead_pending(&task_id);
            self.turn_settled.notify_waiters();
        }
        out
    }

    /// 事件门：不在册的会话上来了新的用户消息。只登记、叫醒巡检——查档案（做 IO）留给
    /// [`Self::resume_step_on_user_message`]，事件通路上不做。必须立刻返回。
    pub fn note_user_message(&self, session_key: &str) {
        {
            let mut rt = self.lock_rt();
            rt.work.push_back(Work::UserMessageOnUntracked {
                key: session_key.to_string(),
            });
        }
        self.wake.notify_one();
    }

    // ── 生命周期 ────────────────────────────────────────────────────────

    /// 启动恢复 + 巡检循环（每 2 秒一次，事件门有新东西时立刻加一次）。
    /// 只能从接入层、在异步运行时里调用一次。
    ///
    /// 每一轮先做实例保活（v0.10.2 需求16）：还有**别的**活实例占着档案时不恢复、不巡检——两个进程
    /// 对着同一份档案各跑各的巡检，正是那次事故的形态；那边退出（或心跳过期）以后才接管，接管的
    /// 那一轮先做一次恢复。
    pub fn start(self: Arc<Self>) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            let mut recovered = false;
            let mut interval = tokio::time::interval(Duration::from_secs(2));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tokio::select! {
                    _ = interval.tick() => {}
                    _ = self.wake.notified() => {}
                }
                let held = self.instance_keepalive().await;
                self.note_archive_held(&held);
                if held.is_some() {
                    recovered = false; // 等那边退出以后重新接管：再做一次恢复
                    continue;
                }
                if !recovered {
                    if let Err(e) = self.recover_now().await {
                        self.record_error(format!("启动恢复没有完成：{e}"));
                    }
                    recovered = true;
                }
                self.tick().await;
            }
        })
    }

    /// 启动恢复（D9 / D10；v0.10.2 需求15 批次13「启动时不自动重跑」，取代一页纸批注第 7 条的
    /// 「改成自动重试」）：
    /// - 档案里还在「执行中」的步骤——进程已经不在了——一律标「已打断」进入处理面板（任务「需要你
    ///   处理」），不自动重新执行；它所在的任务整体停下，等人在那一步点了推进 / 重试才继续；
    /// - 没处理完的执行者请求作废（它们随进程一起没了）：所在步骤标「需你答复」以便在处理面板里看到；
    /// - 停在「分派中」的任务：已有步骤的按步骤重算状态，没有步骤的转「需要处理」，等人重新分派；
    /// - 停在「方案待确认」的任务不动它的任务状态：巡检不推进这种任务的步骤（R1）。
    /// - 这次运行接管档案的时刻记下来（`resumed_at`）：完成汇报、停住说明只对这之后发生的事发起。
    ///
    /// 先登记本实例并看一眼档案有没有被**别的**活实例占着（v0.10.2 需求16）：被占着就什么都不动，
    /// 记下占用提示（接管由 [`Self::start`] 的循环做）。
    ///
    /// 生产路径里恢复只在 [`Self::start`] 的循环里做（那边直接走本体），这里主要是测试里
    /// 模拟「第二个实例打开同一份档案」用的一次性入口，非测试构建没人调。
    #[cfg_attr(not(test), allow(dead_code))]
    pub async fn recover(self: &std::sync::Arc<Self>) -> Result<(), String> {
        let held = self.instance_keepalive().await;
        self.note_archive_held(&held);
        if held.is_some() {
            return Ok(());
        }
        self.recover_now().await
    }

    /// 一次巡检。生产由 [`Self::start`] 的循环每 2 秒调一次；测试直接调。
    /// 两次巡检互斥（重叠的那一次直接跳过）。
    pub async fn tick(self: &Arc<Self>) {
        // 上一轮巡检还没结束：这一轮直接跳过（tokio 的锁不会中毒）。
        let Ok(_guard) = self.tick_lock.try_lock() else {
            return;
        };
        if let Err(e) = self.tick_inner().await {
            self.record_error(format!("巡检出错：{e}"));
        }
    }
}
