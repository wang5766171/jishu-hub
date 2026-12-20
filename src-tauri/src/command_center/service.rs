//! v0.10.0 需求2：任务指挥台——运行态、事件门入口、定时巡检、对外查询。
//!
//! 本模块是 [`CommandCenterService`] 的外壳：运行态（在册会话、等待回音的
//! 分派者调用、被接管的请求）、事件门的入口 [`CommandCenterService::on_events`]、
//! 每两秒一次的巡检 [`CommandCenterService::tick`]、启动恢复与只读查询。
//! 推导状态的逻辑在别的文件里，都是同一个类型的 `impl` 块：`engine.rs`
//! （调度 / 执行 / 复核）、`caretaker.rs`（看护）、`approval.rs`（三档审批）、
//! 本目录的 `mod.rs`（出方案、任务级操作、人的介入）。回合追踪的数据结构与
//! 事件吸收在 `launcher.rs`。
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

use tokio::sync::{mpsc, oneshot, Notify};

use super::engine::{self, TrackedInfo};
use super::launcher::{
    BoxFut, NewRequest, RequestMeta, Role, Timer, TokioTimer, Tracked, TurnLauncher, TurnSignal,
    TurnTracker,
};
use super::model::*;
use super::recover::recover_in_store;
use super::store::Store;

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
    pub seq: u64,
    pub tx: oneshot::Sender<Result<String, String>>,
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
    /// 引擎的轮次，但不是出方案（复核 / 裁决 / 转述 / 处置）：事件一条都不发界面。
    Hidden,
    /// 出方案的轮次：思考、工具、回合起落发界面；写给引擎的文字不发。
    PlanVisible,
}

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
    /// 启动恢复时重新排队的步骤（应用重启时它们还在执行，「重启后自动重试」开着）：带这些步骤的那一轮
    /// 要带「上一轮被应用重启打断」的说明（`engine.rs` 的 `RESTART_NOTE`）。标记在那一轮真的跑过之后才取走
    /// （`handle_turn_end`）；步骤收场、被人停下、旧行被改写或封存时也一并清掉。
    pub restart_retries: HashSet<String>,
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
}

/// 分派者「打断并继续」（`handle.rs`）里「打断之后要接着发给执行者的话」。只在内存里：重启后
/// 那一轮随进程一起没了——步骤按启动恢复的规矩办（「重启后自动重试」开着就重新执行，否则标
/// 「已打断」等人处理），这一句不再接着发。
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
}

/// 读一个会话的消息（接入层建服务之后交给引擎，[`CommandCenterService::set_session_reader`]）：
/// （智能体号，按步骤项目路径换算的编码名，会话号）→ 这条会话的消息。`look`（看一步）用它读
/// 执行者的会话——和界面上打开步骤会话同一条读法（`commands::command_center` 的产物查询是
/// 现成范例）。引擎不自己碰智能体的会话文件。
pub type SessionReader = std::sync::Arc<
    dyn Fn(&str, &str, &str) -> Result<Vec<crate::session::Message>, String> + Send + Sync,
>;

/// 「怎么把一句排队的话按用户的正常路径送进主会话」（接入层建服务之后交给引擎，
/// [`CommandCenterService::set_lead_message_sender`]）：收任务号和那句话，自己拿发言权、附任务
/// 现状块、走会话发送（v0.10.2 需求15 批次02，02 的 17.4 / E48）。事件门在引擎问着的那一轮
/// 收场时调它——必须立刻返回（IO 自己起任务做），事件通路上不做 IO。没告诉过 = 排队的话
/// 送不出去（记日志）。
pub type LeadMessageSender = Arc<dyn Fn(&str, &str) + Send + Sync>;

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
            restart_retries: HashSet::new(),
            in_flight_requests: HashSet::new(),
            request_attempts: HashMap::new(),
            resolve_attempts: HashMap::new(),
            request_meta: HashMap::new(),
            dispatcher_locks: HashMap::new(),
            lead_turns: HashMap::new(),
            continuations: HashMap::new(),
            last_tick_error: None,
            settings_problem: None,
            lead_pending_messages: HashMap::new(),
            swept_worktree_tasks: HashSet::new(),
        }
    }
}

impl Runtime {
    /// 键对应的在册键：本身就是，或者是它的别名。不在册返回 `None`。
    pub(super) fn canonical_key(&self, key: &str) -> Option<String> {
        if self.sessions.contains_key(key) {
            return Some(key.to_string());
        }
        self.aliases
            .get(key)
            .filter(|c| self.sessions.contains_key(*c))
            .cloned()
    }

    /// 把一个事件吸收进运行态。返回值说明这件事要不要继续放行给界面、要不要
    /// 叫醒巡检。
    fn absorb(&mut self, canonical: &str, arriving: &str, ev: TapEvent, now: i64) -> Absorbed {
        if matches!(
            ev,
            TapEvent::ApprovalRequest { .. } | TapEvent::InteractionRequest { .. }
        ) {
            let Some(tracked) = self.sessions.get_mut(canonical) else {
                return Absorbed::pass(ev);
            };
            if tracked.role != Role::Executor {
                return Absorbed::pass(ev);
            }
            let Some(step_id) = tracked.step_id.clone() else {
                return Absorbed::pass(ev);
            };
            // 请求同样是「这一轮已经在跑」的证据（S5）：记一笔，好让之后的打断
            // 立刻送达；但它不是进展，不刷新最近进展时刻。
            tracked.turn.events_seen += 1;
            // S5：人在这一轮出声之前就点了打断——现在把中止送出去（由巡检发出）。
            // 步骤早已停下，这张卡指挥台不再接管：放行给会话页，免得中止没送到时
            // 执行者干等一张不会出现的卡。
            if tracked.turn.abort_pending {
                tracked.take_deferred_abort();
                self.work.push_back(Work::AbortTurn {
                    key: canonical.to_string(),
                });
                return Absorbed {
                    ev: Some(ev),
                    wake: true,
                    settled: false,
                };
            }
            // 步骤已停、这条追踪只是等这一轮收场（B2-R5，`interrupt_step` 留下的）：它名下再到的
            // 请求不再由指挥台接管，照常给会话页——这一轮正在被停下，请求随步骤一起作废了。
            if tracked.hands_off {
                return Absorbed::pass(ev);
            }
            return match NewRequest::take(ev, arriving, &step_id) {
                Some(incoming) => {
                    // 已被指挥台接管：不再放行，并叫醒巡检来路由它。
                    let _ = self.request_tx.send(incoming);
                    Absorbed {
                        ev: None,
                        wake: true,
                        settled: false,
                    }
                }
                // `take` 只对这两类事件返回 `None`，而外层已经筛过，走不到这里。
                None => Absorbed {
                    ev: None,
                    wake: false,
                    settled: false,
                },
            };
        }
        // S5：人在回合开始之前就要求打断——回合现在有动静了，把中止送过去。
        let abort_now = self
            .sessions
            .get_mut(canonical)
            .is_some_and(Tracked::take_deferred_abort);
        if abort_now {
            self.work.push_back(Work::AbortTurn {
                key: canonical.to_string(),
            });
        }
        let (signal, task_id, step_id, asked_by) = {
            let Some(tracked) = self.sessions.get_mut(canonical) else {
                return Absorbed::pass(ev);
            };
            let signal = tracked.absorb_turn(&ev, now);
            (
                signal,
                tracked.task_id.clone(),
                tracked.step_id.clone(),
                tracked.ask,
            )
        };
        let mut wake = abort_now;
        let mut settled = false;
        match signal {
            TurnSignal::None => {}
            TurnSignal::DispatcherDone(reply) => {
                settled = true;
                // 这一轮是哪一次提问发起的，就只有那一次提问的等待记录归它收（按号相认，不看「此刻追踪的
                // 是哪一轮」——v0.10.1 需求4 评审修复：上一轮迟到的收场落在换过的追踪上，取走的是新一轮的
                // 记录）。等着回音的记录：有人正等着这一轮的回音就交给它；引擎已经超时、不再等的那一轮到这时
                // 才结束：回音没人收，丢掉；超时之后人要是已经在这一轮里说了话，按人的那一轮收尾（还发言权、
                // 看它有没有要引擎做的事），不能把人的这一轮当成那一次已作废的提问吞掉。
                let own = asked_by.is_some_and(|seq| {
                    self.pending_dispatch
                        .get(&task_id)
                        .is_some_and(|pending| pending.seq == seq)
                });
                let pending = own
                    .then(|| self.pending_dispatch.remove(&task_id))
                    .flatten();
                match pending {
                    Some(pending) => {
                        if !pending.timed_out {
                            let _ = pending.tx.send(reply.clone());
                            // 引擎自己问它的轮次用不上动作（回答是整段 JSON）。工具那头在这种轮次里本来就回绝（见
                            // `record_lead_tool_action`），这里再把可能在册的清掉，别留给下一轮。
                            if let Some(tracked) = self.sessions.get_mut(canonical) {
                                tracked.clear_tool_actions();
                            }
                        } else if self.lead_turns.remove(&task_id).is_some() {
                            let tool_actions = self
                                .sessions
                                .get_mut(canonical)
                                .map(|tracked| std::mem::take(&mut tracked.tool_actions))
                                .unwrap_or_default();
                            self.work.push_back(Work::LeadReplied {
                                task_id,
                                reply,
                                tool_actions,
                            });
                            wake = true;
                        }
                    }
                    None => {
                        // 不是任何一次等着回音的提问自己的那一轮（人在说话的那一轮，或者迟到的旧一轮）：别人正在等
                        // 的记录不动它；引擎已经不等的那一份随手撤掉——它等的就是这个会话上一轮收场。
                        if self
                            .pending_dispatch
                            .get(&task_id)
                            .is_some_and(|pending| pending.timed_out)
                        {
                            self.pending_dispatch.remove(&task_id);
                        }
                        self.lead_turns.remove(&task_id);
                        let tool_actions = self
                            .sessions
                            .get_mut(canonical)
                            .map(|tracked| std::mem::take(&mut tracked.tool_actions))
                            .unwrap_or_default();
                        self.work.push_back(Work::LeadReplied {
                            task_id,
                            reply,
                            tool_actions,
                        });
                        wake = true;
                    }
                }
            }
            TurnSignal::Resolved(native_id) => {
                if native_id != canonical {
                    self.aliases
                        .insert(native_id.clone(), canonical.to_string());
                }
                self.work.push_back(Work::PersistAlias {
                    key: native_id,
                    task_id,
                    step_id,
                });
                wake = true;
            }
        }
        Absorbed {
            ev: Some(ev),
            wake,
            settled,
        }
    }
}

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
    /// 「怎么读一个会话的消息」——接入层建服务之后告诉引擎（[`Self::set_session_reader`]）。
    /// `look`（看一步）用它读执行者的会话；没告诉过 = 读不到，回执里说明原因。
    session_reader: Mutex<Option<SessionReader>>,
    /// 「怎么把一句排队的话按用户的正常路径送进主会话」——接入层建服务之后告诉引擎
    /// （[`Self::set_lead_message_sender`]）。引擎问着的那一轮收场时用它把待发队列冲出去
    /// （02 的 17.4 / E48）。
    lead_message_sender: Mutex<Option<LeadMessageSender>>,
    /// 「怎么把会话的引擎停掉并等退出」——接入层建服务之后告诉引擎
    /// （[`Self::set_engine_stopper`]）。收场清树删一棵树之前用它收掉住在树里的进程。
    engine_stopper: Mutex<Option<EngineStopper>>,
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
            session_reader: Mutex::new(None),
            lead_message_sender: Mutex::new(None),
            engine_stopper: Mutex::new(None),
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

    /// 这个任务的主智能体用哪种方式交动作（调 `jishu_action` 工具 / 把动作块写在回复里）：按接入层的判定
    /// （能力位 + 随包扩展开没开，见 [`talk::lead_handoff`]），引擎不按身份认任何一家智能体。
    /// 给主智能体拼说明块的入口都按这个判定选措辞——在会话里发起任务的第一轮（`lifecycle::open_lead_conversation`）
    /// 走这里；人在分派者会话里说话（[`Self::lead_talk_block`]）要把判定带进读库的闭包，自己拼同一句。
    pub(super) fn lead_handoff(&self, task: &Task) -> super::talk::LeadHandoff {
        let has_tool = self.lead_action_tool_probe();
        super::talk::lead_handoff(task, &|agent_id: &str| has_tool(agent_id))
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

    /// 告诉引擎「怎么把一句排队的话按用户的正常路径送进主会话」（接入层建服务之后调用，
    /// v0.10.2 需求15 批次02，02 的 17.4 / E48）：那一轮收场时待发队列靠它冲出去。发送办法
    /// 必须立刻返回——IO 自己起任务做（事件门在收场的路上调它，不做 IO）。
    pub fn set_lead_message_sender(&self, sender: LeadMessageSender) {
        *self
            .lead_message_sender
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(sender);
    }

    /// 告诉引擎「怎么把会话的引擎停掉并等退出」（接入层建服务之后调用，v0.10.2 需求16）：
    /// 收场清树删一棵树之前，先收掉工作目录在那棵树里的进程（见 [`EngineStopper`]）。
    pub fn set_engine_stopper(&self, stopper: EngineStopper) {
        *self
            .engine_stopper
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(stopper);
    }

    /// 现在装着的引擎停法（没装过 → `None`，清树照旧直接删）。
    pub(super) fn engine_stopper(&self) -> Option<EngineStopper> {
        self.engine_stopper
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// 把待发的话交给接入层交来的发送办法（[`Self::set_lead_message_sender`]）。没交 = 送不出去，
    /// 记日志（引擎内部的事，不丢给界面）。
    fn send_lead_messages(&self, task_id: &str, messages: Vec<String>) {
        if messages.is_empty() {
            return;
        }
        let sender = self
            .lead_message_sender
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        match sender {
            Some(sender) => {
                for message in messages {
                    sender(task_id, &message);
                }
            }
            None => log::warn!(
                "[command-center] 任务 {task_id} 有 {} 句在主会话里排队的话要送，但接入层没有交发送的办法",
                messages.len()
            ),
        }
    }

    /// 引擎问分派者的那一轮收场了：把这个任务排队的话按「用户在主会话里说话」的正常路径送出去
    /// （02 的 17.4 / E48）。只动内存（取队列）+ 调接入层的发送办法（它自己起任务做 IO）。
    pub(super) fn flush_lead_pending(&self, task_id: &str) {
        let drained = self
            .lock_rt()
            .lead_pending_messages
            .remove(task_id)
            .unwrap_or_default();
        self.send_lead_messages(task_id, drained);
    }

    /// 人在主会话里点了「引导」（`chat.rs` 的 `steer_chat`）先问这里（v0.10.2 需求15 批次02，
    /// 02 的 17.4 / E48）：这个会话若是某个任务的分派者会话、而且引擎问着的那一轮还活着，这句话
    /// 不能转发给运行时——一转出去那一轮的收场就被搅了（运行时收不到收场，引擎等的结果一直
    /// 扣着直到超时）。排进这个任务的待发队列，那一轮收场时送出去（[`Self::flush_lead_pending`]）；
    /// 任务取消时丢弃并记时间线（`step_ops.rs` 的 `cancel_task`）。返回给前端的回执带
    /// [`LEAD_ENGINE_TURN_PREFIX`] 前缀，意思是「已排队，等主会话出完方案再送」。别的情况
    /// （不是分派者会话、引擎没在问）返回 `None`，照旧转发。
    pub fn queue_lead_steer(&self, session_key: &str, message: &str) -> Option<String> {
        let mut rt = self.lock_rt();
        let task_id = rt
            .canonical_key(session_key)
            .and_then(|key| rt.sessions.get(&key))
            .filter(|tracked| tracked.role == Role::Dispatcher)
            .filter(|tracked| rt.pending_dispatch.contains_key(&tracked.task_id))
            .map(|tracked| tracked.task_id.clone())?;
        rt.lead_pending_messages
            .entry(task_id)
            .or_default()
            .push(message.to_string());
        Some(format!(
            "{LEAD_ENGINE_TURN_PREFIX} 分派者正被引擎调用（出方案 / 复核 / 处置），\
             这句话已经排队，等那一轮结束就发出去。"
        ))
    }

    /// 主会话此刻忙不忙（只读内存；`commands::command_center` 的 `command_center_lead_busy`
    /// 用它给前端显示「正在出方案 / 调整方案，你的话已排队」）：引擎问着的那一轮活着吗、
    /// 是哪一种、排队等送的话有几句。
    pub fn lead_busy(&self, task_id: &str) -> LeadBusy {
        let rt = self.lock_rt();
        let pending = rt.pending_dispatch.get(task_id);
        LeadBusy {
            busy: pending.is_some(),
            kind: pending.map(|p| p.kind.clone()),
            timed_out: pending.is_some_and(|p| p.timed_out),
            queued_messages: rt.lead_pending_messages.get(task_id).map_or(0, Vec::len),
        }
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

    /// 本实例的实例号（测试用：模拟「第二个实例打开同一份档案」时，把第一个实例的号当成
    /// 别的活实例登记进心跳表）。
    #[cfg(test)]
    pub fn instance_id(&self) -> &str {
        &self.instance_id
    }

    /// 测试用：这个任务此刻等着回音的那一次提问——它的号、是不是引擎已经不等的了；没有在等的 → `None`。
    #[cfg(test)]
    pub fn waiting_ask(&self, task_id: &str) -> Option<(u64, bool)> {
        let rt = self.lock_rt();
        rt.pending_dispatch
            .get(task_id)
            .map(|pending| (pending.seq, pending.timed_out))
    }

    /// 测试用：引擎到这一刻一共发出过几个「问分派者」的号（一次提问一个；上一轮没收场、根本没发出去的
    /// 那些不占号）。
    #[cfg(test)]
    pub fn asks_ever(&self) -> u64 {
        self.lock_rt().next_ask_seq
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

    /// 某个任务有没有在册的分派者会话；有就返回能继续对话的会话号。
    pub(super) fn dispatcher_session(&self, task_id: &str) -> Option<String> {
        let rt = self.lock_rt();
        rt.sessions
            .values()
            .find(|t| t.role == Role::Dispatcher && t.task_id == task_id && t.step_id.is_none())
            .and_then(|t| t.native_id.clone().or_else(|| t.pending_key.clone()))
    }

    /// 每个任务一把分派者锁。
    pub fn dispatcher_lock(&self, task_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.lock_rt()
            .dispatcher_locks
            .entry(task_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    /// 登记一个要追踪的会话并从新一轮开始计。执行者会话一个步骤只留一份
    /// 追踪（旧的键一并清掉）。`native` 为真表示 `key` 就是真实会话号。
    pub(super) fn track(
        &self,
        key: &str,
        task_id: &str,
        step_id: Option<&str>,
        role: Role,
        native: bool,
    ) {
        self.track_ask(key, task_id, step_id, role, native, None);
    }

    /// 同 [`Self::track`]；`ask` 是这一次「问分派者」的号（[`Runtime::next_ask_seq`]）：这一条追踪就是
    /// 那次提问装上的，它的收场只认那次提问的等待记录。别的来路（人在说话、只是登记待用）传 `None`。
    pub(super) fn track_ask(
        &self,
        key: &str,
        task_id: &str,
        step_id: Option<&str>,
        role: Role,
        native: bool,
        ask: Option<u64>,
    ) {
        let now = self.now();
        let mut rt = self.lock_rt();
        // 换轮之前先看一眼：这一步名下有没有旧一轮刚收场、或被要求中止过（B2-R5）。有，新一轮
        // 就要防它的迟到收场——那一轮被停掉后收场事件才到，落在还没攒下产出的新一轮头上，会被
        // 当成新一轮的结局（`launcher.rs` 吞掉它）。头一轮没有「旧一轮」，不带标记的「中止」照常
        // 是自己的收场（比如进程被关停时运行时补位的那一条，CU-F2）。
        let follows_ended_turn = role == Role::Executor
            && step_id.is_some_and(|id| {
                rt.sessions.values().any(|t| {
                    t.role == Role::Executor
                        && t.step_id.as_deref() == Some(id)
                        && (t.turn.end.is_some() || t.turn.abort_requested)
                })
            });
        if let Some(step_id) = step_id.filter(|_| role == Role::Executor) {
            remove_step_sessions(&mut rt, step_id);
        }
        // 每一轮自己的号：旧一轮的迟到收场靠它认出来丢弃（B2-R5）。
        let seq = rt.next_turn_seq;
        rt.next_turn_seq += 1;
        let turn = TurnTracker::fresh(now, seq, follows_ended_turn);
        // 这个键若是某个在册会话的别名，就写回那份追踪，不另开一份。
        let storage = if rt.sessions.contains_key(key) {
            key.to_string()
        } else {
            rt.aliases
                .get(key)
                .filter(|c| rt.sessions.contains_key(*c))
                .cloned()
                .unwrap_or_else(|| key.to_string())
        };
        let entry = rt
            .sessions
            .entry(storage)
            .or_insert_with(|| Tracked::new(task_id, step_id, role, now, seq, follows_ended_turn));
        entry.task_id = task_id.to_string();
        entry.step_id = step_id.map(str::to_string);
        entry.role = role;
        entry.turn = turn;
        entry.ask = ask;
        // 新一轮从零开始：上一轮经工具上报的结果不带进来（track 是每轮发起的必经之路）。
        entry.step_result_tool = None;
        if native {
            entry.native_id = Some(key.to_string());
            entry.pending_key = None;
        } else if key.starts_with("pending-") {
            entry.pending_key = Some(key.to_string());
        }
        // 分派者的会话号要落进档案（v0.10.0 公司实测反馈轮装包后第二轮）：运行时常在「发起」返回时
        // 就给出真实会话号、不再发 SessionResolved，那一列以前从没写过（靠内存里的追踪凑合，重启就丢）。
        // 人在会话页里给分派者发话、读它的会话，都按档案里的会话号认。锁内不做 IO：留给巡检落盘。
        if role == Role::Dispatcher && !crate::agent::command_config::is_transient_session_id(key) {
            rt.work.push_back(Work::PersistAlias {
                key: key.to_string(),
                task_id: task_id.to_string(),
                step_id: None,
            });
        }
    }

    /// 步骤到了终态：它的会话不再归指挥台管，之后的事件原样放行。
    pub(super) fn untrack_step(&self, step_id: &str) {
        let mut rt = self.lock_rt();
        remove_step_sessions(&mut rt, step_id);
    }

    /// 步骤当前追踪所在的键。
    pub(super) fn tracked_key_for_step(&self, step_id: &str) -> Option<String> {
        self.lock_rt()
            .sessions
            .iter()
            .find(|(_, t)| t.role == Role::Executor && t.step_id.as_deref() == Some(step_id))
            .map(|(k, _)| k.clone())
    }

    /// 步骤此刻在跑的是哪一轮（轮号）。没有在册的追踪 → `None`。回合结束用它认
    /// 「是哪一轮结束的」（B2-R5）：收场带的轮号对不上，就是已被换掉的旧一轮。
    pub(super) fn step_turn_seq(&self, step_id: &str) -> Option<u64> {
        let rt = self.lock_rt();
        rt.sessions
            .values()
            .find(|t| t.role == Role::Executor && t.step_id.as_deref() == Some(step_id))
            .map(|t| t.turn.seq)
    }

    /// 步骤已停、追踪只是留着等这一轮收场（B2-R5，[`super::step_ops`] 的打断）：之后它名下
    /// 再到的执行者请求不再由指挥台接管，照常给会话页。收场一到，巡检的清扫撤掉这条追踪。
    pub(super) fn mark_hands_off(&self, step_id: &str) {
        let mut rt = self.lock_rt();
        for tracked in rt.sessions.values_mut() {
            if tracked.role == Role::Executor && tracked.step_id.as_deref() == Some(step_id) {
                tracked.hands_off = true;
            }
        }
    }

    /// 这个步骤在册的回合是不是还活着（已经出过声、又没收场）。重派撞车的守卫用（`engine.rs` 的
    /// `launch_turn`）：活着就不往同一个会话发新一轮——发了，运行时会中止旧的那一轮，它的收场会被
    /// 记到新一轮头上。还没出过声的不算活着：那一轮没攒下任何东西，运行时会按既有规矩作废它、把
    /// 新的话缓冲重发（幽灵收场由追踪吞掉），照发不误——不然「打断后马上重试」会被永远挡住。
    /// 步骤已停、只是留着等收场的（`hands_off`，打断挂上的）不算：那一轮已经没了，重试 / 推进
    /// 的下一轮该发就发。
    pub(super) fn step_turn_alive(&self, step_id: &str) -> bool {
        let rt = self.lock_rt();
        rt.sessions.values().any(|t| {
            t.role == Role::Executor
                && t.step_id.as_deref() == Some(step_id)
                && !t.hands_off
                && t.turn.active
                && t.turn.end.is_none()
                && t.turn_has_started()
        })
    }

    /// 这一步名下还有一轮正在干活没收场（已出过声：说过话或调过工具）。推进前看它（B2-R5）：
    /// 这时往同一会话发新一轮，运行会先把这一轮的活打断，白做。只解了析会话号、还没出声的不算
    /// ——那一轮没攒下任何东西，运行时按既有规矩作废重发，照发不误。
    pub(super) fn step_turn_working(&self, step_id: &str) -> bool {
        let rt = self.lock_rt();
        rt.sessions.values().any(|t| {
            t.role == Role::Executor
                && t.step_id.as_deref() == Some(step_id)
                && t.turn.active
                && t.turn.end.is_none()
                && t.turn.had_output
        })
    }

    /// 标记「是引擎要中止的」，这样随后到来的中止不会被当成意外。
    pub(super) fn mark_abort_requested(&self, key: &str) {
        let mut rt = self.lock_rt();
        if let Some(canonical) = rt.canonical_key(key) {
            if let Some(tracked) = rt.sessions.get_mut(&canonical) {
                tracked.turn.abort_requested = true;
            }
        }
    }

    /// 人在某个**步骤会话**里点了停止（`chat.rs` 的 `abort_chat`）：对在册的步骤回合先打「人停的」标记
    /// 再发取消——不然这一轮以中止收场时引擎分不清是谁停的，会把人停的当成被外人中止
    /// （v0.10.2 需求15 批次02，02 的 16.2 第 3 点）。别的会话（主会话、普通会话）没有步骤回合，什么都不做。
    pub fn note_user_abort(&self, session_key: &str) {
        let mut rt = self.lock_rt();
        let Some(canonical) = rt.canonical_key(session_key) else {
            return;
        };
        if let Some(tracked) = rt.sessions.get_mut(&canonical) {
            if tracked.role == Role::Executor && tracked.step_id.is_some() {
                tracked.turn.external_abort = Some(super::launcher::ExternalAbort {
                    by: super::launcher::AbortSource::User,
                    reason: "你在会话里点了停止".to_string(),
                    resent: false,
                });
            }
        }
    }

    /// 运行时自己中止了滞留的一轮（`pi_rpc_runtime` 的两处自愈：Prompting 态收到新提示词、
    /// 「already processing」状态失同步），事件门看到标记事件时调用（只改内存）。在册的步骤回合
    /// 记下「这是系统做的」，收场时引擎按系统中止处理；`resent` 为真时这份收场多半是旧一轮的
    /// 幽灵（刚发的那句话缓冲着重发），由 [`super::launcher::Tracked::absorb_turn`] 吞掉。
    pub fn note_runtime_abort(&self, session_key: &str, reason: &str, resent: bool) {
        let mut rt = self.lock_rt();
        let Some(canonical) = rt.canonical_key(session_key) else {
            return;
        };
        if let Some(tracked) = rt.sessions.get_mut(&canonical) {
            tracked.turn.external_abort = Some(super::launcher::ExternalAbort {
                by: super::launcher::AbortSource::System,
                reason: reason.to_string(),
                resent,
            });
        }
    }

    /// 写一行「停下的说明」（v0.10.2 需求15 批次02，02 的 17.1）：步骤停下来等人时，为什么、
    /// 建议怎么办、是谁停的。同一步骤之前没解决的行由档案库顺手标掉（新的说明取代旧的）。
    /// 写不进去只记一笔引擎错误——说明挂得住的前提是任务还在，任务关上了就不该再挂。
    pub(super) async fn write_stop(
        &self,
        step: &Step,
        kind: StopKind,
        text: String,
        suggestion: Option<String>,
        by: StopBy,
    ) {
        let now = self.now();
        let stop = NewStop {
            task_id: step.task_id.clone(),
            step_id: step.id.clone(),
            kind,
            text,
            suggestion,
            by,
            at: now,
        };
        if let Err(e) = self
            .db(move |s| {
                s.add_step_stop(
                    &stop.task_id,
                    &stop.step_id,
                    stop.kind,
                    &stop.text,
                    stop.suggestion.as_deref(),
                    stop.by,
                    stop.at,
                    None,
                )
            })
            .await
        {
            self.record_error(format!("写「停下的说明」失败：{e}"));
        }
    }

    /// 这一轮收到过事件没有（S5）。会话不在册返回 `None`。
    pub(super) fn turn_has_started(&self, key: &str) -> Option<bool> {
        let rt = self.lock_rt();
        rt.canonical_key(key)
            .and_then(|k| rt.sessions.get(&k))
            .map(Tracked::turn_has_started)
    }

    /// 人要在回合开始之前打断（S5）：记在追踪上，回合一有动静就把中止送过去。
    pub(super) fn defer_abort(&self, key: &str) {
        let mut rt = self.lock_rt();
        if let Some(canonical) = rt.canonical_key(key) {
            if let Some(tracked) = rt.sessions.get_mut(&canonical) {
                tracked.defer_abort();
            }
        }
    }

    /// 这一步的追踪要换一个键（运行时没用预分配的键、另起了会话）：同一条追踪
    /// 搬过去，挂着的「等人打断」跟着走（S5）——那一轮还没开始，要求不能丢。
    pub(super) fn move_step_tracker(&self, step_id: &str, task_id: &str, to_key: &str) {
        let pending = {
            let mut rt = self.lock_rt();
            let pending = rt.sessions.values().any(|t| {
                t.role == Role::Executor
                    && t.step_id.as_deref() == Some(step_id)
                    && t.turn.abort_pending
            });
            remove_step_sessions(&mut rt, step_id);
            let alive: Vec<String> = rt.sessions.keys().cloned().collect();
            rt.aliases.retain(|_, target| alive.contains(target));
            pending
        };
        self.track(to_key, task_id, Some(step_id), Role::Executor, false);
        if pending {
            self.defer_abort(to_key);
        }
    }

    /// 运行中的步骤各自的最近进展（R3）：步骤 id ──▶ 最多 3 条。回合不在进行
    /// 的步骤不在表里（读出来就是空）。
    pub(super) fn recent_progress(&self) -> HashMap<String, Vec<ProgressSnippet>> {
        let rt = self.lock_rt();
        rt.sessions
            .values()
            .filter(|t| t.role == Role::Executor && t.turn.active && t.turn.end.is_none())
            .filter_map(|t| t.step_id.clone().map(|id| (id, t.turn.progress.clone())))
            .collect()
    }

    /// 步骤已经停下、回合也已结束的追踪没有用了，撤掉。S5 的延迟打断要靠它收尾：
    /// 那条追踪在步骤停下后还得留着（等回合一有动静就把中止送到），直到回合结束。
    pub(super) fn sweep_finished_sessions(&self, live_step_ids: &HashSet<String>) {
        let mut rt = self.lock_rt();
        let keys: Vec<String> = rt
            .sessions
            .iter()
            .filter(|(_, t)| {
                t.role == Role::Executor
                    && t.turn.end.is_some()
                    && t.step_id
                        .as_deref()
                        .is_some_and(|id| !live_step_ids.contains(id))
            })
            .map(|(k, _)| k.clone())
            .collect();
        for key in &keys {
            rt.sessions.remove(key);
        }
        let alive: Vec<String> = rt.sessions.keys().cloned().collect();
        rt.aliases.retain(|_, target| alive.contains(target));
    }

    /// 回合结束已被取走处理：同一次结束不再触发第二次。
    pub(super) fn mark_end_handled(&self, step_id: &str) {
        let mut rt = self.lock_rt();
        for tracked in rt.sessions.values_mut() {
            if tracked.step_id.as_deref() == Some(step_id) {
                tracked.turn.end_handled = true;
            }
        }
    }

    /// 标记 / 取消「已排定自动重试」。
    /// 「继续等」之后重新计时（分派者处置，见 `handle.rs`）：看护算「多久没有新进展」用的是
    /// 内存里这个会话最近一次来事件的时刻，光改档案里的时刻不够。
    pub(super) fn reset_patience(&self, step_id: &str, now: i64) {
        let mut rt = self.lock_rt();
        for tracked in rt.sessions.values_mut() {
            if tracked.role == Role::Executor
                && tracked.step_id.as_deref() == Some(step_id)
                && tracked.turn.last_event_at < now
            {
                tracked.turn.last_event_at = now;
            }
        }
    }

    pub(super) fn set_retrying(&self, step_id: &str, retrying: bool) {
        let mut rt = self.lock_rt();
        if retrying {
            rt.retrying.insert(step_id.to_string());
        } else {
            rt.retrying.remove(step_id);
        }
    }

    /// 分派者「打断并继续」：记下打断之后要接着发给执行者的话（替换这一步上还没来得及发的）。
    pub(super) fn set_continuation(&self, step_id: &str, continuation: Continuation) {
        self.lock_rt()
            .continuations
            .insert(step_id.to_string(), continuation);
    }

    /// 取走这一步待发的「接着说的话」。
    pub(super) fn take_continuation(&self, step_id: &str) -> Option<Continuation> {
        self.lock_rt().continuations.remove(step_id)
    }

    /// 把一个键上的这一轮记成「已收场（被引擎打断）」。中止送不到执行者、或送出去之后迟迟
    /// 不收场时用：那一轮不会自己收场，而引擎要接着发下一轮。巡检看到收场就接着处理。
    pub(super) fn force_turn_end(&self, key: &str) {
        {
            let mut rt = self.lock_rt();
            let Some(canonical) = rt.canonical_key(key) else {
                return;
            };
            let Some(tracked) = rt.sessions.get_mut(&canonical) else {
                return;
            };
            if tracked.turn.active && tracked.turn.end.is_none() {
                tracked.turn.active = false;
                tracked.turn.end = Some(TurnEnd::Aborted);
                tracked.turn.abort_requested = true;
            }
        }
        self.wake.notify_one();
    }

    /// 「打断并继续」的宽限期到了、那一轮还没收场的步骤：按已收场处理，接着的话才发得出去。
    fn expire_interrupts(&self, now: i64) {
        let due: Vec<(String, String)> = {
            let rt = self.lock_rt();
            rt.continuations
                .iter()
                .filter(|(_, c)| now.saturating_sub(c.abort_at) >= INTERRUPT_GRACE_MS)
                .filter_map(|(step_id, _)| {
                    let (key, tracked) = rt.sessions.iter().find(|(_, t)| {
                        t.role == Role::Executor && t.step_id.as_deref() == Some(step_id.as_str())
                    })?;
                    let running = tracked.turn.active && tracked.turn.end.is_none();
                    running.then(|| (step_id.clone(), key.clone()))
                })
                .collect()
        };
        for (step_id, key) in due {
            log::info!(
                "[command-center] 步骤 {step_id} 被打断后 {} 秒仍未收场，按已收场处理、接着发下一轮",
                INTERRUPT_GRACE_MS / 1000
            );
            self.force_turn_end(&key);
        }
    }

    /// 巡检用的运行态快照：步骤 id ─▶ 追踪信息。
    pub(super) fn tracker_snapshot(&self) -> HashMap<String, TrackedInfo> {
        let rt = self.lock_rt();
        let mut out = HashMap::new();
        for tracked in rt.sessions.values() {
            if tracked.role != Role::Executor {
                continue;
            }
            let Some(step_id) = &tracked.step_id else {
                continue;
            };
            let turn = &tracked.turn;
            let outcome = match turn.end {
                // 这份收场是哪一轮的（turn_seq）：收场处理时对上步骤此刻的轮号，对不上就是已被
                // 换掉的旧一轮（B2-R5）。
                Some(end) if !turn.end_handled => Some(engine::TurnOutcome {
                    end,
                    turn_seq: turn.seq,
                    text: turn.text.clone(),
                    had_output: turn.had_output,
                    errors: turn.error_flags.clone(),
                    abort_requested: turn.abort_requested,
                    external_abort: turn.external_abort.clone(),
                    step_result: tracked.step_result_tool.clone(),
                }),
                _ => None,
            };
            out.insert(
                step_id.clone(),
                TrackedInfo {
                    last_event_at: turn.last_event_at,
                    outcome,
                    retrying: rt.retrying.contains(step_id),
                },
            );
        }
        out
    }

    /// 有没有在追踪某个会话（事件门据此对不在册的会话走零成本放行；测试也用）。
    pub fn is_tracked(&self, session_key: &str) -> bool {
        self.lock_rt().canonical_key(session_key).is_some()
    }

    /// 撤掉一个键的追踪（连同指向它的别名）。用于「预登记的新会话最终没能
    /// 发起」——不留一个空壳占着「该任务/步骤的会话」的位置。
    pub(super) fn drop_session(&self, key: &str) {
        let mut rt = self.lock_rt();
        rt.sessions.remove(key);
        rt.aliases.retain(|_, target| target != key);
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

    /// 心跳多久没到就算这个实例死了（巡检循环每 2 秒一次心跳，10 次没到 = 进程已经不在）。
    pub(crate) const INSTANCE_STALE_MS: i64 = 20_000;

    /// 一次实例保活：登记（第一次）或心跳自己，顺手把过期了的实例清掉。返回此刻**别的**活实例——
    /// 有它就说明这份档案正被另一个机枢进程使用（v0.10.2 需求16 的「一个步骤一个执行者」）。
    async fn instance_keepalive(&self) -> Option<String> {
        let now = self.now();
        let me = self.instance_id.clone();
        let others = self
            .db(move |s| {
                s.touch_instance(&me, now)?;
                s.prune_dead_instances(now, Self::INSTANCE_STALE_MS)?;
                Ok(s.list_instances()?)
            })
            .await
            .ok()?;
        others.into_iter().find(|id| id != &self.instance_id)
    }

    /// 档案此刻被哪个别的活实例占着（`None` = 没被占）。指挥台顶部的「档案被占用」提示读它
    /// （`commands::command_center` 的 `command_center_archive_held`）。
    pub fn archive_held_by(&self) -> Option<String> {
        self.archive_held
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// 本实例要退出了：把自己从 `live_instances` 里删掉，不用等心跳过期——下一个实例保活的
    /// 那一轮就能立刻接管。失败只记日志：删不掉也只是接管晚最多一个心跳过期（20 秒）。
    /// `window_lifecycle` 的各个退出路径在 `app.exit(0)` 前调（`commands::command_center::note_app_exiting`）。
    pub fn note_exiting(&self) {
        if let Err(error) = self.store.remove_instance(&self.instance_id) {
            log::warn!(
                "[command-center] 退出时没能把自己从活实例表里删掉（接管最多晚 {} 秒）：{error}",
                Self::INSTANCE_STALE_MS / 1000
            );
        }
    }

    fn note_archive_held(&self, held: &Option<String>) {
        let mut slot = self.archive_held.lock().unwrap_or_else(|e| e.into_inner());
        if slot.as_deref() != held.as_deref() {
            match &held {
                Some(other) => log::info!(
                    "[command-center] 这份任务档案正被另一个机枢进程（{other}）使用：不恢复、不巡检，等它退出"
                ),
                None => log::info!("[command-center] 档案空闲了，本实例接管调度"),
            }
        }
        *slot = held.clone();
    }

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

    /// 启动恢复（D9 / D10；v0.10.0 一页纸批注第 7 条「改成自动重试」）：
    /// - 档案里还在「执行中」的步骤——进程已经不在了——按设置「重启后自动重试」（插件中心
    ///   「任务指挥台」卡，默认开）处理：开着就重新排队，下一轮巡检接着原来的会话自动再执行
    ///   一遍（指令里带一句「上一轮被应用重启打断，先确认做到哪了」）；关着就标「已打断」进入
    ///   处理面板，等人推进或重试；
    /// - 没处理完的执行者请求作废（它们随进程一起没了）：所在步骤重新排队的随步骤一起重来，
    ///   留给人的标「需你答复」以便在处理面板里看到；
    /// - 停在「分派中」的任务：已有步骤的按步骤重算状态，没有步骤的转「需要处理」，等人重新分派；
    /// - 停在「方案待确认」的任务不动它的任务状态：它的步骤照上面处理，重新排队的要等人确认方案之后
    ///   才会执行（巡检不推进这种任务的步骤，R1）。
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

    /// 恢复的本体（[`Self::recover`] 已经登记过实例、确认过档案没被占）。
    async fn recover_now(self: &std::sync::Arc<Self>) -> Result<(), String> {
        let now = self.now();
        let auto_retry = self.settings().auto_retry_after_restart;
        // 一个步骤一个执行者（v0.10.2 需求16）：租约还属于别的**活**实例的步骤不动——那边的进程
        // 还在管它，这边重排就是第二个执行者。没归属的、归属已经不在了的照旧（B16-只有一个实例时照旧）。
        let me = self.instance_id.clone();
        let live_others: HashSet<String> = self
            .db(move |s| s.list_instances())
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|id| id != &me)
            .collect();
        let (requeued, interrupted) = self
            .db(move |s| recover_in_store(s, now, auto_retry, &live_others))
            .await?;
        {
            let mut rt = self.lock_rt();
            rt.restart_retries.extend(requeued);
        }
        // 应用重启后没有自动重试的「已打断」按「被系统中止」处理（v0.10.2 需求15 批次02，02 的 16.1）：
        // 全托管、智能审核请主会话看一次；人工审核停给人（恢复时已标注意，任务在「需要你处理」里）。
        for step_id in interrupted {
            let wanted = step_id.clone();
            let Ok((_step, task)) = self.db(move |s| s.get_step_with_task(&wanted)).await else {
                continue;
            };
            if task.tier != Tier::ManualReview {
                self.spawn_handle(
                    &step_id,
                    super::handle::HandleTrigger::Interrupted {
                        reason: "应用重启时步骤被中断，没有自动重试".to_string(),
                    },
                );
            }
        }
        Ok(())
    }

    /// 这一步是不是「应用重启时被打断、现在重新执行」：是就把标记取走（只对紧接着的这一轮生效）。
    pub(super) fn take_restart_retry(&self, step_id: &str) -> bool {
        let mut rt = self.lock_rt();
        rt.restart_retries.remove(step_id)
    }

    /// 这一步是不是「应用重启时被打断、等着重新执行」。只看不取：取走用
    /// [`Self::take_restart_retry`]（只对紧接着的那一轮生效）。
    pub(super) fn is_restart_retry(&self, step_id: &str) -> bool {
        self.lock_rt().restart_retries.contains(step_id)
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

    async fn tick_inner(self: &Arc<Self>) -> Result<(), String> {
        // 1. 事件门留下的落盘工作（会话号解析）。
        self.flush_work().await?;
        // 2. 上次没能处理完的请求（分派者没答复 / 答复没送达）再试一次。放在
        //    接管新请求之前：这一轮刚到的请求不会在同一轮里就被重试。
        self.retry_stalled_requests().await?;
        // 3. 刚接管的执行者请求：入库并按档位路由。
        self.ingest_requests().await?;
        // 4. 取全还没到终态的步骤（连同它们任务的全部步骤，依赖要看）。
        let live = self.db(move |s| s.list_all_nonterminal_steps()).await?;
        let live_ids: HashSet<String> = live.iter().map(|s| s.id.clone()).collect();
        self.sweep_finished_sessions(&live_ids);
        let mut task_ids: Vec<String> = Vec::new();
        for step in &live {
            if !task_ids.contains(&step.task_id) {
                task_ids.push(step.task_id.clone());
            }
        }
        let open: HashSet<String> = self
            .db(|s| s.list_open_requests(None))
            .await?
            .into_iter()
            .filter_map(|r| r.step_id)
            .collect();

        // 方案还没被人确认的任务（R1）：巡检不推进它们的步骤。看的是任务上记的「方案确认过没有」，不只看
        // 状态——调整方案会把任务改成「分派中」，那几分钟里方案照样没确认（2026-12-10 真机回归 CQ-11：
        // 只看状态时旧方案的第 1 步在这期间就被开跑了）。
        let held: HashSet<String> = self
            .db(move |s| s.unconfirmed_plan_task_ids())
            .await?
            .into_iter()
            .collect();
        let all = self.db(move |s| s.list_steps_of_tasks(&task_ids)).await?;
        // 收场的任务收拾工作树（v0.10.2 需求16，02 第 2.2 节）：已合并、干净的删掉；脏的 / 没合并的
        // 留着并在时间线里写明。一个任务一次应用生命周期只收拾一遍，后台做。放在「没有在跑的
        // 步骤就到此为止」的早退**之前**——任务收场了往往正是什么都不在跑的时候。
        self.sweep_settled_worktrees().await;
        if all.is_empty() {
            return Ok(());
        }
        // 设置每次巡检现读（插件中心里改了，下一轮就生效）。放在上面那句之后：没有在跑的
        // 步骤就不读配置文件。
        let settings = self.settings();
        // 「打断并继续」的宽限期到了还没收场的，先按已收场处理（下面的纯计算才会看到它）。
        self.expire_interrupts(self.now());
        // 别的活实例（一个步骤一个执行者）：租约还归它们管的步骤不推进。正常只有一个实例，
        // 这张表是空的；档案被整个占着时 [`Self::start`] 的循环根本不会走到这里。
        let me = self.instance_id.clone();
        let live_others: HashSet<String> = self
            .db(move |s| s.list_instances())
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|id| id != &me)
            .collect();
        // 5. 纯计算：回合结束、看护、依赖、租约。
        let infos = self.tracker_snapshot();
        let plan = engine::plan_tick(
            &all,
            &settings,
            &infos,
            &open,
            &held,
            &self.instance_id,
            &live_others,
            self.now(),
        );
        // 6. 先落盘，再起副作用：落盘失败就什么都不做，下一轮重来。
        let events = self
            .db(move |s| {
                s.apply_step_batch(&plan.updates, &plan.progress, &plan.events, &plan.stops)
            })
            .await?;
        for ev in &events {
            self.emit_event(ev);
        }
        // 7. 副作用：领取了租约的步骤去拉起执行者；回合结束的去复核。
        let leases = plan.leases.clone();
        for (step_id, lease) in leases {
            self.spawn_job(self.clone().run_step(step_id, Some(lease), false));
        }
        for job in plan.turn_ends {
            self.mark_end_handled(&job.step_id);
            let step_id = job.step_id.clone();
            let lease = job.lease.clone();
            let outcome = job.outcome.clone();
            self.spawn_job(self.clone().handle_turn_end(step_id, lease, outcome));
        }
        // 8. 出了状况的步骤（被标疑似卡住 / 下游被挡）：请分派者处置（v0.10.0 公司实测反馈轮第 9 条后半、第 14 条）。
        for (step_id, trigger) in plan.handles {
            self.spawn_job(self.clone().auto_handle(step_id, trigger));
        }
        Ok(())
    }

    /// 收场的任务收拾工作树（`tick_inner` 每轮调；活儿在 [`step_worktree::sweep_task_worktrees`]）。
    async fn sweep_settled_worktrees(self: &Arc<Self>) {
        let settled = self
            .db(move |s| s.settled_tasks_with_step_worktrees())
            .await
            .unwrap_or_default();
        let fresh: Vec<String> = {
            let mut rt = self.lock_rt();
            settled
                .into_iter()
                .filter(|id| rt.swept_worktree_tasks.insert(id.clone()))
                .collect()
        };
        for task_id in fresh {
            let me = self.clone();
            self.spawn_job(async move {
                super::step_worktree::sweep_task_worktrees(&me, &task_id, None, "任务已收场").await;
            });
        }
    }

    /// 任务又动起来了（新一批方案落地 / 追加、插入步骤）：把它从「这一轮应用里已经清过树」的
    /// 名单里拿出去——设计是「任务完成、安排下一批时清理」，一个任务跑几批就得清几遍；不拿
    /// 出去的话，第一批收场清过一次、记下了，第二批收场就不再清（只增不减的集合，评审查出）。
    /// 在方案 / 步骤**落地成功之后**调（落不了地任务没动，名单不动）。
    pub(super) fn rearm_worktree_sweep(&self, task_id: &str) {
        self.lock_rt().swept_worktree_tasks.remove(task_id);
    }

    /// 把事件门留下的落盘工作做掉。
    async fn flush_work(self: &Arc<Self>) -> Result<(), String> {
        let batch: Vec<Work> = {
            let mut rt = self.lock_rt();
            rt.work.drain(..).collect()
        };
        if batch.is_empty() {
            return Ok(());
        }
        let mut aliases = Vec::new();
        let mut aborts = Vec::new();
        let mut user_messages = Vec::new();
        let mut lead_replies = Vec::new();
        for work in batch {
            match work {
                Work::PersistAlias {
                    key,
                    task_id,
                    step_id,
                } => aliases.push((key, task_id, step_id)),
                Work::AbortTurn { key } => aborts.push(key),
                Work::UserMessageOnUntracked { key } => user_messages.push(key),
                Work::LeadReplied {
                    task_id,
                    reply,
                    tool_actions,
                } => lead_replies.push((task_id, reply, tool_actions)),
            }
        }
        if !aliases.is_empty() {
            // 落了库的（任务号）：先落库、后通知——界面收到通知去重读时，会话号已经读得到。
            let changed = self
                .db(move |s| {
                    let mut changed = Vec::new();
                    for (key, task_id, step_id) in aliases {
                        match step_id {
                            Some(step_id) => {
                                if s.set_step_session(&step_id, &key).unwrap_or(false) {
                                    changed.push(task_id);
                                }
                            }
                            // 只动会话号这一列（D1）：这是从事件异步落盘的，整行覆盖会把
                            // 这期间的状态变化（取消）写回去。
                            None => {
                                if s.set_task_dispatcher_session(&task_id, &key)
                                    .unwrap_or(false)
                                {
                                    changed.push(task_id);
                                }
                            }
                        }
                    }
                    Ok(changed)
                })
                .await?;
            // 一轮里同一个任务落了几个会话号（几个步骤同时解析出来）只通知一次。
            let mut told = HashSet::new();
            for task_id in &changed {
                if told.insert(task_id.as_str()) {
                    self.task_changed(task_id);
                }
            }
        }
        for key in aborts {
            self.mark_abort_requested(&key);
            self.spawn_job(self.clone().abort_turn(key));
        }
        for key in user_messages {
            // 一条消息处理失败不拖累后面的（记下来，巡检照常走完）。
            if let Err(e) = self.resume_step_on_user_message(key).await {
                self.record_error(format!("处理会话里的新消息失败：{e}"));
            }
        }
        for (task_id, reply, tool_actions) in lead_replies {
            self.clone()
                .finish_lead_reply(&task_id, reply, tool_actions)
                .await;
        }
        Ok(())
    }

    /// 分派者经 `jishu_action` 工具交来一个动作（随包扩展 `jishu-lead-action.ts` → hub_invoke 桥的 `lead_action`）。
    /// 按**会话号**认：不是在追踪的分派者会话 → 说明原因（工具结果原样
    /// 回给它）；动作认不出 → 给它一句它好改的话。记在这个会话上，这一轮结束时随回复一起交给
    /// [`Self::finish_lead_reply`] 逐个执行。返回给它的回执。
    ///
    /// 回「已交给引擎」得是真的（v0.10.0 终审 Z-P1-5）：这个动作回合结束时有人来取，只在**人在和它说话的那一轮**
    /// （[`Runtime::lead_turns`] 里有这个任务）。引擎自己问它的轮次（出方案 / 复核 / 处置，回答是整段 JSON）
    /// 里调了这个工具，以前照收照回执、回合一结束就被清掉——回了「已交给引擎」却什么都没做。现在认出
    /// 「引擎正在问它」就回绝并告诉它这一轮该怎么答，什么都不记；没有人在和它说话的那一轮同理。
    ///
    /// 同一轮里交多次（用户一句话要两件事）：按调用先后逐个执行（v0.10.0 终审 Z-P1-6，以前只做最后一个）。
    /// `plan` 例外——它只对「还没有方案」的任务有意义，同一轮里交两次只能是改了主意，以后一次为准。
    /// 带了**完整方案**的 plan（v0.10.1「出方案改成一段」第一段）不在这里记：校验落地要读写档案库
    /// （异步），同步的守卫（会话、轮次）在这里过掉之后交给调用方起独立任务去做，回执由落地的
    /// 结果决定（[`LeadToolReceipt::HandedPlan`]）。落了地之后（[`super::launcher::Tracked::plan_landed`]）
    /// 再交 plan——验收标准或方案都一样——当场回绝：这个任务已经有方案了。
    pub fn record_lead_tool_action(
        &self,
        session_id: &str,
        action: serde_json::Value,
    ) -> Result<super::talk::LeadToolReceipt, String> {
        let parsed = crate::command_center::talk::parse_lead_tool_action(&action)?;
        let mut rt = self.lock_rt();
        let key = rt.canonical_key(session_id).ok_or_else(|| {
            "这个会话不是任务的主智能体会话：jishu_action 只在任务指挥台里主智能体（分派者）的会话中有用".to_string()
        })?;
        let task_id = rt
            .sessions
            .get(&key)
            .filter(|tracked| tracked.role == Role::Dispatcher)
            .map(|tracked| tracked.task_id.clone())
            .ok_or_else(|| "这个会话不是主智能体（分派者）的会话，动作没有交上".to_string())?;
        if rt.pending_dispatch.contains_key(&task_id) {
            return Err(
                "引擎正在问你：这一轮直接按本轮要求的格式回答，不要调用 jishu_action（它只在人和你商量时用），动作没有交上"
                    .to_string(),
            );
        }
        if !rt.lead_turns.contains_key(&task_id) {
            return Err(
                "现在没有人在和你商量，动作没有交上：jishu_action 只在人在会话里和你说话的那一轮有用".to_string(),
            );
        }
        let tracked = rt
            .sessions
            .get_mut(&key)
            .ok_or_else(|| "这个会话不是主智能体（分派者）的会话，动作没有交上".to_string())?;
        if matches!(parsed, super::talk::TalkAction::Plan { .. }) {
            // 这个任务已经有方案了（对话里交上来的已经落了地）：回它原因，不记录。
            if tracked.plan_landed {
                return Err(
                    "这个任务已经有方案了，这次没有改；要调整请交 replan（调整还没开始的步骤）"
                        .to_string(),
                );
            }
            if matches!(parsed, super::talk::TalkAction::Plan { plan: Some(_), .. }) {
                // 完整方案不记动作：会话与轮次的守卫上面已经过了，校验落地交给调用方
                // 起独立任务做（它要读写档案库，连接循环里不做档案库操作）。
                // 就在这一刻（不等落地结果）把这一轮之前记下的 plan 动作作废、记「落地进行中」：
                // 交完方案这一轮可能马上就结束（它收个尾，或者人点了停止），回合结束的收尾
                // 若还拿着旧的「只带验收标准」动作去请分派者出方案，落地那头会被比较后再写
                // 挡掉、整个流程退回两段（第二段 0(a)）。
                tracked.plan_landing = true;
                tracked
                    .tool_actions
                    .retain(|kept| !matches!(kept, super::talk::TalkAction::Plan { .. }));
                return Ok(super::talk::LeadToolReceipt::HandedPlan {
                    task_id,
                    action: parsed,
                });
            }
            // 只带验收标准：照旧记录，这一轮结束走「请分派者出方案」（兜底）。
            let mut receipt = crate::command_center::talk::describe_lead_action(&parsed);
            let replaced = tracked
                .tool_actions
                .iter()
                .any(|earlier| matches!(earlier, super::talk::TalkAction::Plan { .. }));
            tracked
                .tool_actions
                .retain(|earlier| !matches!(earlier, super::talk::TalkAction::Plan { .. }));
            if replaced {
                receipt.push_str("（这一轮之前交的验收标准作废，以这次为准）");
            }
            tracked.tool_actions.push(parsed);
            return Ok(super::talk::LeadToolReceipt::Done(receipt));
        }
        // 「给某一步补一句话」当场就做、回执照实际结果说（2026-12-14 公司体验反馈第 7 条）：不进
        // `tool_actions`，交给调用方起独立任务去做（同带完整方案的 plan——要读写档案库、起一轮，连接循环里不等）。
        // 以前先回「已交给引擎」、这一轮结束才去做：那一步已经做完时做不成，原因只进任务的时间线，主智能体
        // 看不到，接着说「已经转给执行者了」。同一轮里同一句交了两遍只做一次：第二遍照回「交上了」。
        if let super::talk::TalkAction::Instruct { step, text } = &parsed {
            let again = tracked
                .tool_instructs
                .iter()
                .any(|(earlier_step, earlier_text)| earlier_step == step && earlier_text == text);
            if !again {
                tracked.tool_instructs.push((step.clone(), text.clone()));
            }
            return Ok(if again {
                super::talk::LeadToolReceipt::Done(
                    crate::command_center::talk::describe_lead_action(&parsed),
                )
            } else {
                super::talk::LeadToolReceipt::HandedInstruct {
                    task_id,
                    action: parsed,
                }
            });
        }
        // 九个调度动作（v0.10.2 需求15 批次02）同样当场就做（`land_handed_scheduling_tool`），
        // 不进 `tool_actions`；同一轮里同一个动作交了两遍只做一次（同「补一句话」）。
        if let super::talk::TalkAction::Scheduling(action) = &parsed {
            let again = tracked.tool_schedulings.contains(action);
            if !again {
                tracked.tool_schedulings.push(action.clone());
            }
            return Ok(if again {
                super::talk::LeadToolReceipt::Done(
                    crate::command_center::talk::describe_lead_action(&parsed),
                )
            } else {
                super::talk::LeadToolReceipt::HandedScheduling {
                    task_id,
                    action: action.clone(),
                }
            });
        }
        let receipt = crate::command_center::talk::describe_lead_action(&parsed);
        tracked.tool_actions.push(parsed);
        Ok(super::talk::LeadToolReceipt::Done(receipt))
    }

    /// 执行者经 `jishu_step_result` 工具上报步骤结果（随包扩展 `jishu-step-result.ts` → hub_invoke 桥的
    /// `step_result`；2026-12-10 反馈第 5 条：只有内置 jishu agent 用工具上报，其它智能体照旧明文）。
    /// 按**会话号**认。内置 jishu agent 在项目里的普通对话也看得到这个工具（标记按进程给，分不出哪条
    /// 会话是步骤）：不是在追踪的执行者会话时**不按报错处理**，回一句「不需要上报」——按报错处理的话，
    /// 模型会去重试、甚至照指令里的收尾办法把明文标记写进普通对话。那一轮已经收场的，说明原因并回绝
    /// （工具结果原样回给它，它等下一轮指令再报，步骤不会挂死）。认下的记在这个会话上，回合结束时随
    /// 现场交给 [`super::engine`]，按它收场（优先于回复文字里的明文标记）。同一轮上报多次：以后一次为准。
    /// 返回给它的回执。
    pub fn record_step_tool_result(
        &self,
        session_id: &str,
        result: serde_json::Value,
    ) -> Result<String, String> {
        let mut rt = self.lock_rt();
        let Some(key) = rt.canonical_key(session_id) else {
            return Ok(Self::STEP_RESULT_NOT_A_STEP.to_string());
        };
        let is_step = rt
            .sessions
            .get(&key)
            .is_some_and(|tracked| tracked.role == Role::Executor && tracked.step_id.is_some());
        if !is_step {
            return Ok(Self::STEP_RESULT_NOT_A_STEP.to_string());
        }
        let status = result
            .get("status")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or("jishu_step_result 参数缺 status：填 done（已完成）或 blocked（受阻）")?
            .to_lowercase();
        let reason = result
            .get("reason")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string();
        let (done, reason) = match status.as_str() {
            "done" => (true, String::new()),
            "blocked" => (false, reason),
            other => {
                return Err(format!(
                    "status 认不出（{other}）：填 done（已完成）或 blocked（受阻）"
                ));
            }
        };
        let Some(tracked) = rt.sessions.get_mut(&key) else {
            return Ok(Self::STEP_RESULT_NOT_A_STEP.to_string());
        };
        if !(tracked.turn.active && tracked.turn.end.is_none()) {
            return Err("这一轮已经收场，上报没有交上：等引擎的下一轮指令再报".to_string());
        }
        let replaced = tracked.step_result_tool.is_some();
        tracked.step_result_tool = Some(super::engine::StepToolResult { done, reason });
        Ok(if done {
            "已上报：本步骤已完成。".to_string()
        } else {
            "已上报：受阻，原因会带给任务分派者。".to_string()
        } + if replaced {
            "（这一轮之前上报的结果作废，以这次为准）"
        } else {
            ""
        })
    }

    /// 不是任务步骤的会话调了上报工具时的回话：不叫它重试，也不叫它写任何标记。
    pub(crate) const STEP_RESULT_NOT_A_STEP: &'static str =
        "不需要上报：这个会话不是任务步骤的会话。不用重试，也不用在回复里写任何标记，照常回答用户就好。";

    /// 这个会话上引擎是不是正在问分派者、这一轮界面上怎么对待（见 [`EngineTurnView`]）。事件门和
    /// 界面接流（`chat::chat_turn_active`）同源：一条流发界面，界面就接得上；不发，就答「没有」。
    pub fn engine_turn_view(&self, session_key: &str) -> EngineTurnView {
        match self.asking_kind(session_key).as_deref() {
            None => EngineTurnView::NotEngine,
            Some(kind) if super::talk::is_plan_turn_kind(kind) => EngineTurnView::PlanVisible,
            Some(_) => EngineTurnView::Hidden,
        }
    }

    /// 这个会话上引擎正在问分派者的那一轮是哪一种（`DispatcherTurn` 的 kind）；不是分派者会话、
    /// 或引擎没在问 → `None`。只读内存。
    fn asking_kind(&self, session_key: &str) -> Option<String> {
        let rt = self.lock_rt();
        rt.canonical_key(session_key)
            .and_then(|key| rt.sessions.get(&key))
            .filter(|t| t.role == Role::Dispatcher)
            .and_then(|t| rt.pending_dispatch.get(&t.task_id))
            .map(|pending| pending.kind.clone())
    }

    /// 界面接上一个跑到一半的分派者会话时问：这一轮是给人看的出方案轮次的话，给出「正在出方案」分隔线的
    /// 标题（`commands::command_center::command_center_plan_turn_title`，前端接流时自己把分隔线补上）。
    /// 事件门只在头一批事件过门时发一次这条分隔线（[`Self::take_plan_turn_announcement`]）；页面晚一步才
    /// 挂上来（真实会话号解析出来、前端轮询读到）就错过了——所以它得是一个接得上就问得到的状态，不是只发
    /// 一次的事件。只读内存。
    pub fn plan_turn_title(&self, session_key: &str) -> Option<&'static str> {
        if self.engine_turn_view(session_key) != EngineTurnView::PlanVisible {
            return None;
        }
        let kind = self.asking_kind(session_key)?;
        // 引擎已经超时、不再等的这一轮：分隔线照实说（v0.10.1 需求4 L3）。
        if self.plan_turn_timed_out(session_key) {
            return super::talk::plan_turn_timeout_title(&kind);
        }
        super::talk::plan_turn_title(&kind)
    }

    /// 这个分派者会话上引擎问着的那一轮，是不是已经超时、引擎不再等了（那一轮还在跑）。只读内存。
    fn plan_turn_timed_out(&self, session_key: &str) -> bool {
        let rt = self.lock_rt();
        rt.canonical_key(session_key)
            .and_then(|key| rt.sessions.get(&key))
            .filter(|t| t.role == Role::Dispatcher)
            .and_then(|t| rt.pending_dispatch.get(&t.task_id))
            .is_some_and(|pending| pending.timed_out)
    }

    /// 界面对账「这一轮还在跑吗」用的判据（`chat::chat_turn_active`）：进程表说在跑
    /// （`process_running`），而且这一轮的事件发界面。引擎问分派者复核 / 处置时答「没有」——事件门
    /// 不发它的任何事件（连回合结束也不发），界面接上就是一条永远等不到结束的流。
    pub fn ui_followable_turn(&self, session_key: &str, process_running: bool) -> bool {
        process_running && !matches!(self.engine_turn_view(session_key), EngineTurnView::Hidden)
    }

    /// 出方案的轮次头一批事件过门时调用（事件门）：返回要排在最前面发给界面的那条「正在出方案」
    /// 阶段分隔线（[`super::talk::plan_turn_title`]），同一轮只给一次——标记跟着等回音的记录走，
    /// 那一轮结束记录就撤了，下一轮自然重新给。不是出方案的轮次、或者已经给过 → `None`。
    /// 必须立刻返回：只改内存。
    pub fn take_plan_turn_announcement(
        &self,
        session_key: &str,
    ) -> Option<crate::agent::normalized::NormalizedEvent> {
        let mut rt = self.lock_rt();
        let task_id = rt
            .canonical_key(session_key)
            .and_then(|key| rt.sessions.get(&key))
            .filter(|t| t.role == Role::Dispatcher)
            .map(|t| t.task_id.clone())?;
        let pending = rt.pending_dispatch.get_mut(&task_id)?;
        if !super::talk::is_plan_turn_kind(&pending.kind) || pending.announced {
            return None;
        }
        let title = super::talk::plan_turn_title(&pending.kind)?;
        pending.announced = true;
        Some(crate::agent::normalized::NormalizedEvent::PhaseDivider {
            phase: super::talk::PLAN_TURN_PHASE.to_string(),
            title: title.to_string(),
        })
    }

    /// 这个分派者会话的任务落过地的方案（`plan_adopted` 事件的 `data`，按先后）。读会话时据此把落了地
    /// 的方案换成方案卡片（`talk::project_lead_engine_turns`）。不是分派者会话 → 空。
    pub fn adopted_plans(&self, session_id: &str) -> Vec<serde_json::Value> {
        let Ok(Some(task)) = self.store.task_by_lead_session(session_id) else {
            return Vec::new();
        };
        let Ok(events) = self.store.list_events(&task.id, None) else {
            return Vec::new();
        };
        events
            .into_iter()
            .filter(|event| event.kind == super::talk::PLAN_ADOPTED_EVENT)
            .filter_map(|event| event.data)
            .collect()
    }

    /// 某条会话是不是主智能体（分派者）的会话：档案库里打着标、任务是记着它的，或者这一刻
    /// 指挥台正追踪着它（真实会话号刚解析出来、标记还没落库）。读会话时据此把引擎问它的轮次藏起来。
    pub fn is_lead_session(&self, session_id: &str) -> bool {
        self.store
            .task_by_lead_session(session_id)
            .ok()
            .flatten()
            .is_some()
            || self.is_marked_lead_session(session_id)
    }

    /// 打了「主智能体会话」标记的会话号：档案库里记下的，
    /// 加上这一刻指挥台追踪着的主智能体会话——后者的标记要等事件异步落库，列表不能等它。
    /// 常规会话列表、标题栏的状态灯据此不列它们。执行者的会话不在里面。
    pub fn lead_session_ids(&self) -> std::collections::HashSet<String> {
        let mut ids = self.store.lead_session_ids().unwrap_or_default();
        for key in self.tracked_lead_session_keys() {
            ids.insert(key);
        }
        ids
    }

    /// 这条会话打没打标，或者正被追踪成主智能体的会话。
    pub fn is_marked_lead_session(&self, session_id: &str) -> bool {
        self.store
            .is_marked_lead_session(session_id)
            .unwrap_or(false)
            || self
                .tracked_lead_session_keys()
                .iter()
                .any(|key| key == session_id)
    }

    /// 一次性补标（见 [`Store::backfill_lead_marks_once`]）：`session_ids` 是主智能体工作目录里这一刻
    /// 已有的会话号。返回这次新打标的个数。
    pub fn backfill_lead_marks_once<I>(&self, session_ids: I, now: i64) -> Result<usize, String>
    where
        I: IntoIterator<Item = String>,
    {
        self.store.backfill_lead_marks_once(session_ids, now)
    }

    /// 此刻追踪着的、已经是真实会话号的主智能体会话号。
    fn tracked_lead_session_keys(&self) -> Vec<String> {
        self.lock_rt()
            .sessions
            .iter()
            .filter(|(key, tracked)| {
                tracked.role == Role::Dispatcher
                    && !crate::agent::command_config::is_transient_session_id(key)
            })
            .map(|(key, _)| key.clone())
            .collect()
    }

    /// 人要在分派者会话里说话（`send_message` 入口调用，v0.10.0 公司实测反馈轮装包后第二轮）：
    /// 等这个任务的发言权——引擎正请分派者出方案 / 复核 / 处置时排在后面——拿到后由引擎替这一轮
    /// 攥着，直到分派者答完（`Runtime::absorb`）或话没发出去（[`Self::release_lead_turn`]）。
    /// 发言权要攥整轮，不能只攥到「消息发出去」：分派者答人的那一轮里引擎若插进来问，引擎会把
    /// 人的回答当成自己要的结论，人的回答也在界面中途停掉（装包后第二轮补修）。
    /// 顺手登记追踪：这一轮的事件已经在路上，不登记的话引擎收不到「它答完了」、发言权还不回去。
    /// 不是分派者会话 → `None`。引擎自己发起的回合不走这里——它正拿着发言权。
    pub async fn begin_lead_turn(&self, session_id: &str) -> Option<LeadTurnStarted> {
        let (task_id, block) = self.lead_talk_block(session_id).await?;
        let permit = self.dispatcher_lock(&task_id).lock_owned().await;
        self.track(session_id, &task_id, None, Role::Dispatcher, true);
        // 新的一轮从零开始：上一轮要是留下过经工具交来的动作（没走到回合结束），不带到这一轮。
        // （`plan_landed` 不清：任务有了方案就不再接 plan，见 `record_lead_tool_action`。）
        {
            let mut rt = self.lock_rt();
            let key = rt.canonical_key(session_id);
            if let Some(tracked) = key.as_deref().and_then(|key| rt.sessions.get_mut(key)) {
                tracked.clear_tool_actions();
            }
        }
        self.lock_rt()
            .lead_turns
            .insert(task_id.clone(), LeadTurn { permit });
        Some(LeadTurnStarted { task_id, block })
    }

    /// 在会话里发起任务的第一句（v0.10.0 装包后第七轮反馈第 1 条）：和人在分派者会话里说话同样对待——
    /// 先登记追踪（新会话用临时键），并攥着这个任务的发言权直到主智能体答完。
    pub(super) async fn begin_lead_turn_new_session(&self, task_id: &str, pending_key: &str) {
        let permit = self.dispatcher_lock(task_id).lock_owned().await;
        self.track(pending_key, task_id, None, Role::Dispatcher, false);
        self.lock_rt()
            .lead_turns
            .insert(task_id.to_string(), LeadTurn { permit });
    }

    /// 人的那一轮没发出去：把这个任务的发言权还回去。
    pub fn release_lead_turn(&self, task_id: &str) {
        self.lock_rt().lead_turns.remove(task_id);
    }

    /// 人往分派者会话里发话：要附在消息后面的说明块（不是分派者会话 → `None`）。
    /// v0.10.2 需求15 批次02 起，块里带【自你上次看过以后】（02 的 14.1）：拼之前取截点
    /// （`lead_seen_at` 推到现在），同一轮里后面的拼装不会再把这段带上。
    pub async fn lead_talk_block(&self, session_id: &str) -> Option<(String, String)> {
        let wanted = session_id.to_string();
        let has_tool = self.lead_action_tool_probe();
        let now = self.now();
        self.db(move |s| -> Result<Option<(String, String)>, String> {
            let Some(task) = s.task_by_lead_session(&wanted)? else {
                return Ok(None);
            };
            let steps = s.list_steps(&task.id)?;
            let handoff = crate::command_center::talk::lead_handoff(&task, &|agent_id: &str| {
                has_tool(agent_id)
            });
            // 出方案要用的材料（v0.10.1 第三段 1）：任务还没有方案时说明块里要带上考卷上的那几样。
            let context = s.load_task_context(&task.id)?;
            let used: Vec<String> = steps.iter().map(|s| s.project_path.clone()).collect();
            let plan_materials =
                crate::command_center::talk::PlanMaterials::of_task(&task, &context, &used);
            // 附加段：那一段 + 第三方主会话每步的两行动态（同一套时间线）。读不成（档案库这一刻
            // 写不了）就当没有——说明块本身照常给，人说话不该被这段挡住。
            let extras = (|| -> Result<super::lead_view::LeadExtras, String> {
                let since = s.take_lead_seen_at(&task.id, now)?;
                let events = s.list_events(&task.id, None)?;
                Ok(super::lead_view::lead_extras_of(
                    &steps,
                    &events,
                    since,
                    now,
                    handoff == crate::command_center::talk::LeadHandoff::Text,
                ))
            })()
            .unwrap_or_default();
            Ok(Some((
                task.id.clone(),
                crate::command_center::talk::talk_context_block_with(
                    &task,
                    &steps,
                    handoff,
                    &plan_materials,
                    &extras,
                ),
            )))
        })
        .await
        .ok()
        .flatten()
    }

    /// 考卷要带的【自你上次看过以后】（02 的 14.1）：取截点（`lead_seen_at` 推到现在）、
    /// 按时间线挑、拼成段。调用方一轮（含考卷重试）只取一次——同一次轮次里的后续拼装不要
    /// 把自己刚写的当成「上次」。
    pub(super) async fn since_seen_of(&self, task_id: &str) -> String {
        let now = self.now();
        let wanted = task_id.to_string();
        let picked = self
            .db(move |s| {
                let since = s.take_lead_seen_at(&wanted, now)?;
                let events = s.list_events(&wanted, None)?;
                Ok(super::lead_view::since_seen_lines(&events, since, now))
            })
            .await
            .unwrap_or_default();
        super::lead_view::since_seen_segment(&picked)
    }

    /// 分派者会话在哪儿（右栏「会话」页签打开它用）。顺带把这条会话登记进追踪：重启后追踪是空的，
    /// 不登记的话人在里面说话，引擎收不到「它答完了」。
    pub fn lead_session_info(
        &self,
        task_id: &str,
    ) -> Result<crate::command_center::talk::LeadSessionInfo, String> {
        let task = self.store.get_task(task_id)?;
        // 档案里没有（这一列以前不写）、但内存里追踪着真实会话号：用内存里的。
        let session_id = task
            .dispatcher_session_id
            .clone()
            .filter(|s| !s.is_empty() && !crate::agent::command_config::is_transient_session_id(s))
            .or_else(|| {
                self.dispatcher_session(&task.id)
                    .filter(|s| !crate::agent::command_config::is_transient_session_id(s))
            });
        if let Some(session_id) = &session_id {
            if !self.is_tracked(session_id) {
                self.track(session_id, &task.id, None, Role::Dispatcher, true);
            }
        }
        let workspace = self.lead_workspace();
        Ok(crate::command_center::talk::LeadSessionInfo {
            task_id: task.id,
            session_id,
            project_path: workspace.project_path,
            project_encoded: workspace.project_encoded,
            agent_id: task.dispatcher_agent_id,
        })
    }

    /// 分派者会话所在的目录（v0.10.0 需求2 装包后第八轮反馈第 3 条：发起页就是常规会话页的输入框，
    /// 常规会话页要有目录才画——任务还没建时界面从这里拿，和 `lead_session_info` 给的是同一处）。
    pub fn lead_workspace(&self) -> crate::command_center::talk::LeadWorkspace {
        let project_path = self.dispatcher_cwd.to_string_lossy().into_owned();
        let project_encoded = crate::project::encode_project_path(&project_path);
        crate::command_center::talk::LeadWorkspace {
            project_path,
            project_encoded,
        }
    }

    /// 人在某个步骤的会话里发了话（会话页的输入框），而这一步已经停下——已打断 / 失败 /
    /// 受阻：这一步继续执行。等同人在指挥台点了「推进」，只是话是人在会话页说的，引擎
    /// 不再另发；这一轮结束时照常复核。
    ///
    /// v0.10.0 公司实测反馈第 9 条的另一半：运行时在进程被关停时会给回合收场（步骤转
    /// 「已打断」），人在步骤会话里编辑重发、点停止后再发一句，都从这里接回来。
    ///
    /// 先登记追踪再落库：这一轮的事件已经在路上（人发消息在先），登记晚了会漏掉它的结束。
    /// 步骤此刻不是「已停下」的（巡检到它之前人已经点了重试、或任务已取消）就什么都不做。
    pub(super) async fn resume_step_on_user_message(
        self: &Arc<Self>,
        key: String,
    ) -> Result<(), String> {
        let found = self
            .db({
                let key = key.clone();
                move |s| {
                    let Some(step) = s.find_step_by_session(&key)? else {
                        return Ok(None);
                    };
                    let task = s.get_task(&step.task_id)?;
                    Ok(Some((step, task)))
                }
            })
            .await?;
        let Some((step, task)) = found else {
            return Ok(());
        };
        let resumable = matches!(
            step.status,
            StepStatus::Interrupted | StepStatus::Failed | StepStatus::Blocked
        ) && task.status != TaskStatus::Cancelled;
        if !resumable {
            return Ok(());
        }
        self.track(&key, &step.task_id, Some(&step.id), Role::Executor, true);
        let now = self.now();
        let mut next = step.clone();
        next.status = StepStatus::Running;
        next.attention = Attention::None;
        next.suspected_stuck = false;
        next.stuck_since = None;
        next.lease_token = Some(engine::new_token());
        next.lease_at = Some(now);
        next.started_at = step.started_at.or(Some(now));
        next.last_progress_at = Some(now);
        next.error = None;
        next.finished_at = None;
        next.updated_at = now;
        let event = engine::step_event(
            &next,
            "step_resumed",
            format!("你在{}的会话里发了消息，这一步继续执行", step.label()),
            now,
        );
        self.write_step_and_event(&next, event).await
    }

    /// 把中止送给一个会话的当前回合（尽力而为，失败只记录）。引擎只在人要求
    /// 打断时调它：S5 的「回合还没开始就点了打断」由巡检在回合一有动静时转到这里。
    pub(super) async fn abort_turn(self: Arc<Self>, key: String) {
        if let Err(e) = self.launcher.abort(key.clone()).await {
            self.record_error(format!("中止会话 {key} 失败：{e}"));
        }
    }
}

/// 清掉某个步骤的全部追踪（含别名）。
fn remove_step_sessions(rt: &mut Runtime, step_id: &str) {
    let keys: Vec<String> = rt
        .sessions
        .iter()
        .filter(|(_, t)| t.step_id.as_deref() == Some(step_id))
        .map(|(k, _)| k.clone())
        .collect();
    for key in &keys {
        rt.sessions.remove(key);
    }
    rt.aliases.retain(|_, target| !keys.contains(target));
}
