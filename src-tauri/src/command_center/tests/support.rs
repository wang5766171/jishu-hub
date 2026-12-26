//! 测试基建：假的运行时（[`FakeLauncher`]）、手拨的时钟（[`FakeClock`]）、把三者
//! 装在一起的 [`Harness`]，以及驱动异步引擎的等待函数。
//!
//! 引擎的等待（超时、退避）全部经 [`Timer`]，测试里换成 [`FakeClock`]：时间只在
//! 测试调用 `advance` 时前进，不依赖真实睡眠，也不会被 tokio 的自动推进打乱。
//! 后台任务完成与否看 `CommandCenterService::active_jobs`——它是个确定性的
//! 「引擎跑完了没」信号。

use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Poll, Waker};
use std::time::{Duration, Instant};

use crate::command_center::launcher::{
    BoxFut, BoxVoid, InteractionValue, SendRequest, SendResult, Timer, TurnLauncher,
};
use crate::command_center::model::*;
use crate::command_center::service::CommandCenterService;
use crate::command_center::store::Store;

pub const DISPATCHER: &str = "dispatcher-agent";
pub const EXECUTOR: &str = "executor-agent";
pub const PROJECT_A: &str = "D:/work/alpha";
pub const PROJECT_B: &str = "D:/work/beta";
pub const DISPATCHER_CWD: &str = "D:/hub/command-center/dispatcher";
/// 假时钟的起点：2026-01-01 的 unix 毫秒。
pub const BASE_MS: i64 = 1_767_225_600_000;
/// 等条件的上限（真实时间）；超了就是用例失败而不是永远挂着。
const WAIT_LIMIT: Duration = Duration::from_secs(20);

// ── 假时钟 ──────────────────────────────────────────────────────────────

/// 手拨的时钟 + 计时器。`advance` 前进时间并叫醒睡到点的任务。
pub struct FakeClock {
    now: AtomicI64,
    waiters: Mutex<Vec<(i64, Waker)>>,
}

impl FakeClock {
    pub fn new(start_ms: i64) -> Arc<FakeClock> {
        Arc::new(FakeClock {
            now: AtomicI64::new(start_ms),
            waiters: Mutex::new(Vec::new()),
        })
    }

    pub fn now(&self) -> i64 {
        self.now.load(Ordering::SeqCst)
    }

    /// 前进 `ms` 毫秒，叫醒所有睡到点的任务。
    pub fn advance(&self, ms: i64) {
        self.now.fetch_add(ms, Ordering::SeqCst);
        let now = self.now();
        let due: Vec<Waker> = {
            let mut waiters = self.waiters.lock().unwrap_or_else(|e| e.into_inner());
            let (due, rest) = waiters
                .drain(..)
                .partition(|(deadline, _)| *deadline <= now);
            *waiters = rest;
            due.into_iter().map(|(_, waker)| waker).collect()
        };
        for waker in due {
            waker.wake();
        }
    }

    pub fn advance_secs(&self, secs: i64) {
        self.advance(secs * 1000);
    }

    /// 作为 `CommandCenterService` 的「现在几点」。
    pub fn clock_fn(self: &Arc<Self>) -> Arc<dyn Fn() -> i64 + Send + Sync> {
        let clock = Arc::clone(self);
        Arc::new(move || clock.now())
    }

    /// 作为 `CommandCenterService` 的计时器。
    pub fn timer(self: &Arc<Self>) -> Arc<dyn Timer + Send + Sync> {
        Arc::clone(self) as Arc<dyn Timer + Send + Sync>
    }
}

impl Timer for FakeClock {
    fn sleep(self: Arc<Self>, dur: Duration) -> BoxVoid {
        Box::pin(async move {
            let deadline = self.now().saturating_add(dur.as_millis() as i64);
            std::future::poll_fn(|cx| {
                // 先登记再复查：登记与前进时间并发时也不会睡过头。
                {
                    let mut waiters = self.waiters.lock().unwrap_or_else(|e| e.into_inner());
                    if !waiters
                        .iter()
                        .any(|(d, w)| *d == deadline && w.will_wake(cx.waker()))
                    {
                        waiters.push((deadline, cx.waker().clone()));
                    }
                }
                if self.now() >= deadline {
                    Poll::Ready(())
                } else {
                    Poll::Pending
                }
            })
            .await
        })
    }
}

// ── 假运行时 ────────────────────────────────────────────────────────────

/// 记下来的一次调用。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Call {
    Send(SendRequest),
    Steer {
        session_key: String,
        message: String,
    },
    Abort(String),
    /// 引擎问运行时「这条会话还有没有一轮在跑」（批次12：以运行时为准），按会话键记。
    TurnRunning(String),
    /// 发起把用户先选的思考档位交给运行时，按这一次发起的临时键记
    /// （`None` = 发起没成，收回来，只清自己的键）。
    SetLaunchThinking {
        pending_key: String,
        level: Option<String>,
    },
    ResolveApproval {
        session_key: String,
        request_key: String,
        approved: bool,
    },
    ResolveInteraction {
        session_key: String,
        request_key: String,
        value: InteractionValue,
    },
}

#[derive(Default)]
struct FakeState {
    next_pending: u64,
    calls: Vec<Call>,
    /// 每次成功或失败的 `send`（从 1 数）对应的会话键；失败的那次是占位串。
    keys: Vec<String>,
    /// 让第 n 次 `send`（从 1 数）失败。
    send_errors: Vec<(usize, String)>,
    resolve_error: Option<String>,
    steer_error: Option<String>,
    abort_error: Option<String>,
    /// `send` 被调用时同步执行的钩子（模拟「事件早于发起返回就到达」）。
    on_sends: Vec<Arc<dyn Fn(&SendRequest) + Send + Sync>>,
    /// 给「处置」那一轮排好的回话（按先后取；`None` = 这一次先不答，留给用例自己回）。
    handle_replies: std::collections::VecDeque<Option<String>>,
    /// 被扣住的几次 `send`（从 1 数）：放行之前它一直不返回。
    held_sends: std::collections::HashMap<usize, Arc<HeldSend>>,
    /// 运行时此刻「有一轮在跑」的会话键（批次12：以运行时为准）。不在表里的键答 `None`（进程表里没有）。
    running: std::collections::HashSet<String>,
}

/// 被扣住的一次发起：`release_send` 之前它一直不返回（模拟引擎进程迟迟起不来、发起本身超过了时限）。
struct HeldSend {
    release: tokio::sync::Notify,
    /// 放行时的结果；还没放行 = `None`。
    outcome: Mutex<Option<Result<(), String>>>,
}

/// 处置提示词的开头（`handle.rs` 的 `handle_prompt`）。测试助手靠它把「处置」那一轮和别的
/// 分派者调用分开数：出方案 / 复核 / 裁决的序号不受处置影响。
pub const HANDLE_PROMPT_PREFIX: &str = "你是任务分派者。一个步骤出了状况";

/// 没排回话时，假的分派者对处置一律回「交给人」——存量用例都按「出了状况就留给人」写的。
pub const DEFAULT_HANDLE_REPLY: &str =
    r#"{"action": "escalate", "reason": "（测试默认：交给人）"}"#;

fn is_handle(req: &SendRequest) -> bool {
    strip_lead_marker(&req.message).starts_with(HANDLE_PROMPT_PREFIX)
}

/// 引擎问分派者的消息开头带 `<JISHU-LEAD-TURN …>` 标记行；测试断言提示词时先把它剥掉。
pub fn strip_lead_marker(message: &str) -> &str {
    match message.find(crate::agent::internal_prompts::LEAD_TURN_CLOSE) {
        Some(end) => message[end + crate::agent::internal_prompts::LEAD_TURN_CLOSE.len()..]
            .trim_start_matches('\n'),
        None => message,
    }
}

/// 假的运行时里可以设成失败的三类调用。
enum Slot {
    Abort,
    Resolve,
    Steer,
}

/// 假的运行时：只记录调用。`send` 优先用引擎预分配的临时键
/// （`pending_key`，与真实接入层同一规则）；其次是给了的会话号；都没有才自己
/// 生成 `pending-<n>`。可以按序号让某次调用失败。
pub struct FakeLauncher {
    state: Mutex<FakeState>,
}

impl FakeLauncher {
    pub fn new() -> Arc<FakeLauncher> {
        Arc::new(FakeLauncher {
            state: Mutex::new(FakeState::default()),
        })
    }

    /// 之后每次 `send` 被调用时同步执行 `hook`（在 `send` 返回之前——此刻引擎
    /// 已经登记好这一轮的会话键）。
    pub fn on_send(&self, hook: Arc<dyn Fn(&SendRequest) + Send + Sync>) {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .on_sends
            .push(hook);
    }

    /// 给接下来的「处置」各排一句回话（按先后取；`None` = 这一次先不答）。
    pub fn script_handle(&self, replies: Vec<Option<String>>) {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .handle_replies
            .extend(replies);
    }

    /// 下一次「处置」该怎么回：排好的回话；没排就回「交给人」；排了「先不答」就不回。
    fn next_handle_reply(&self) -> Option<String> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.handle_replies.is_empty() {
            return Some(DEFAULT_HANDLE_REPLY.to_string());
        }
        state.handle_replies.pop_front().flatten()
    }

    pub fn calls(&self) -> Vec<Call> {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .calls
            .clone()
    }

    pub fn sends(&self) -> Vec<SendRequest> {
        self.calls()
            .into_iter()
            .filter_map(|c| match c {
                Call::Send(req) => Some(req),
                _ => None,
            })
            .collect()
    }

    /// 发起交给运行时的思考档位：（这次发起的临时键，档位），按交接先后
    /// （含发起失败后收回来的 `None`）。
    pub fn thinking_handoffs(&self) -> Vec<(String, Option<String>)> {
        self.calls()
            .into_iter()
            .filter_map(|c| match c {
                Call::SetLaunchThinking { pending_key, level } => Some((pending_key, level)),
                _ => None,
            })
            .collect()
    }

    /// 第 n 次 `send`（从 1 数）返回的会话键。
    pub fn key_of_send(&self, n: usize) -> Option<String> {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .keys
            .get(n - 1)
            .cloned()
    }

    pub fn steers(&self) -> Vec<(String, String)> {
        self.calls()
            .into_iter()
            .filter_map(|c| match c {
                Call::Steer {
                    session_key,
                    message,
                } => Some((session_key, message)),
                _ => None,
            })
            .collect()
    }

    pub fn aborts(&self) -> Vec<String> {
        self.calls()
            .into_iter()
            .filter_map(|c| match c {
                Call::Abort(key) => Some(key),
                _ => None,
            })
            .collect()
    }

    pub fn approvals(&self) -> Vec<(String, String, bool)> {
        self.calls()
            .into_iter()
            .filter_map(|c| match c {
                Call::ResolveApproval {
                    session_key,
                    request_key,
                    approved,
                } => Some((session_key, request_key, approved)),
                _ => None,
            })
            .collect()
    }

    pub fn interactions(&self) -> Vec<(String, String, InteractionValue)> {
        self.calls()
            .into_iter()
            .filter_map(|c| match c {
                Call::ResolveInteraction {
                    session_key,
                    request_key,
                    value,
                } => Some((session_key, request_key, value)),
                _ => None,
            })
            .collect()
    }

    /// 让第 n 次 `send`（从 1 数）失败。
    pub fn fail_send(&self, n: usize, message: &str) {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .send_errors
            .push((n, message.to_string()));
    }

    /// 扣住第 n 次 `send`（从 1 数）：调用照常记下，可它一直不返回，直到 [`Self::release_send`]。
    pub fn hold_send(&self, n: usize) {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .held_sends
            .entry(n)
            .or_insert_with(|| {
                Arc::new(HeldSend {
                    release: tokio::sync::Notify::new(),
                    outcome: Mutex::new(None),
                })
            });
    }

    /// 放开被扣住的第 n 次 `send`：它按 `outcome` 返回（`Ok` = 这时才发起去）。
    pub fn release_send(&self, n: usize, outcome: Result<(), String>) {
        let held = self
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .held_sends
            .remove(&n);
        if let Some(held) = held {
            *held.outcome.lock().unwrap_or_else(|e| e.into_inner()) = Some(outcome);
            held.release.notify_one();
        }
    }

    /// 让运行时说这条会话此刻有一轮在跑（`turn_running` 对它答 `Some(true)`）。
    pub fn mark_running(&self, key: &str) {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .running
            .insert(key.to_string());
    }

    /// 让运行时不再说这条会话有一轮在跑（之后对它答 `None`，和「进程表里没有」一样）。
    pub fn clear_running(&self, key: &str) {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .running
            .remove(key);
    }

    /// 引擎问过「这条会话还有没有一轮在跑」的会话键（按先后）。
    pub fn turn_running_calls(&self) -> Vec<String> {
        self.calls()
            .into_iter()
            .filter_map(|c| match c {
                Call::TurnRunning(key) => Some(key),
                _ => None,
            })
            .collect()
    }

    /// 之后所有答复执行者请求的调用都失败。
    pub fn fail_resolve(&self, message: &str) {
        self.fail_slot(Slot::Resolve, message);
    }

    /// 之后所有引导插话都失败。
    pub fn fail_steer(&self, message: &str) {
        self.fail_slot(Slot::Steer, message);
    }

    /// 之后所有中止都失败。
    pub fn fail_abort(&self, message: &str) {
        self.fail_slot(Slot::Abort, message);
    }

    /// 之后的调用不再失败。
    pub fn clear_failures(&self) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.resolve_error = None;
        state.steer_error = None;
        state.abort_error = None;
        state.send_errors.clear();
    }

    fn fail_slot(&self, slot: Slot, message: &str) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let target = match slot {
            Slot::Abort => &mut state.abort_error,
            Slot::Resolve => &mut state.resolve_error,
            Slot::Steer => &mut state.steer_error,
        };
        *target = Some(message.to_string());
    }
}

impl TurnLauncher for FakeLauncher {
    fn send(&self, req: SendRequest) -> BoxFut<SendResult> {
        let (key, hooks, held) = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let n = state.keys.len() + 1;
            state.calls.push(Call::Send(req.clone()));
            if let Some((_, err)) = state.send_errors.iter().find(|(k, _)| *k == n) {
                let err = err.clone();
                state.keys.push(format!("<failed #{n}>"));
                return Box::pin(async move { Err(err) });
            }
            let key = req
                .pending_key
                .clone()
                .or_else(|| req.session_id.clone())
                .unwrap_or_else(|| {
                    state.next_pending += 1;
                    format!("pending-{}", state.next_pending)
                });
            state.keys.push(key.clone());
            let held = state.held_sends.get(&n).cloned();
            (key, state.on_sends.clone(), held)
        };
        // 钩子在锁外执行（钩子里会去动引擎的运行态）。
        for hook in &hooks {
            hook(&req);
        }
        Box::pin(async move {
            if let Some(held) = held {
                held.release.notified().await;
                let outcome = held
                    .outcome
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone();
                if let Some(Err(err)) = outcome {
                    return Err(err);
                }
            }
            Ok(SendResult { session_key: key })
        })
    }

    fn steer(&self, session_key: String, message: String) -> BoxFut<()> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.calls.push(Call::Steer {
            session_key,
            message,
        });
        let err = state.steer_error.clone();
        Box::pin(async move { err.map_or(Ok(()), Err) })
    }

    fn set_launch_thinking_level(&self, pending_key: &str, level: Option<&str>) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.calls.push(Call::SetLaunchThinking {
            pending_key: pending_key.to_string(),
            level: level.map(str::to_string),
        });
    }

    fn abort(&self, session_key: String) -> BoxFut<()> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.calls.push(Call::Abort(session_key));
        let err = state.abort_error.clone();
        Box::pin(async move { err.map_or(Ok(()), Err) })
    }

    fn turn_running(&self, session_key: String) -> BoxFut<Option<bool>> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.calls.push(Call::TurnRunning(session_key.clone()));
        let answer = state.running.contains(&session_key).then_some(true);
        Box::pin(async move { Ok(answer) })
    }

    fn resolve_approval(
        &self,
        session_key: String,
        request_key: String,
        approved: bool,
    ) -> BoxFut<()> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.calls.push(Call::ResolveApproval {
            session_key,
            request_key,
            approved,
        });
        let err = state.resolve_error.clone();
        Box::pin(async move { err.map_or(Ok(()), Err) })
    }

    fn resolve_interaction(
        &self,
        session_key: String,
        request_key: String,
        value: InteractionValue,
    ) -> BoxFut<()> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.calls.push(Call::ResolveInteraction {
            session_key,
            request_key,
            value,
        });
        let err = state.resolve_error.clone();
        Box::pin(async move { err.map_or(Ok(()), Err) })
    }
}

// ── 等待 ────────────────────────────────────────────────────────────────

/// 反复让出执行权，直到条件成立。超过 [`WAIT_LIMIT`]（真实时间）就判失败。
pub async fn until(mut cond: impl FnMut() -> bool) {
    let deadline = Instant::now() + WAIT_LIMIT;
    loop {
        if cond() {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "等了 {WAIT_LIMIT:?} 条件仍不成立"
        );
        tokio::task::yield_now().await;
    }
}

/// 让出执行权若干次：给「时间刚前进、但什么都不该发生」的断言一点余量。
pub async fn yield_a_few() {
    for _ in 0..50 {
        tokio::task::yield_now().await;
    }
}

/// 执行者这一轮以运行时错误收场（没有任何产出）。
pub fn fail_turn(h: &Harness, key: &str, message: &str) {
    let passed = h.push(
        key,
        vec![
            TapEvent::Error {
                message: message.to_string(),
                recoverable: false,
            },
            TapEvent::TurnComplete {
                end: TurnEnd::Error,
            },
        ],
    );
    assert_eq!(passed.len(), 2, "错误与回合结束照常放行给界面");
}

// ── 样例数据（纯档案库用例用） ──────────────────────────────────────────

/// 一个临时档案库：档案库、文件路径、以及必须活到用例结束的临时目录。
pub fn temp_db() -> (Store, std::path::PathBuf, tempfile::TempDir) {
    let dir = tempfile::tempdir().expect("临时目录");
    let path = dir.path().join("command-center.db");
    let store = Store::open(&path).expect("打开档案库");
    (store, path, dir)
}

pub fn now() -> i64 {
    BASE_MS
}

pub fn sample_task(id: &str, status: TaskStatus) -> Task {
    Task {
        id: id.to_string(),
        title: format!("任务 {id}"),
        goal: "把事情做完".to_string(),
        acceptance: None,
        project_scope: vec![],
        tier: Tier::FullAuto,
        status,
        dispatcher_agent_id: DISPATCHER.to_string(),
        dispatcher_provider: None,
        dispatcher_model: None,
        dispatcher_session_id: None,
        executor_agent_id: Some(EXECUTOR.to_string()),
        executor_provider: None,
        executor_model: None,
        executor_mode: ExecutorMode::Unified,
        plan_summary: None,
        auto_run: false,
        // 停在「方案待确认」的样例是没确认的方案，其余状态照「确认过」算（和这一列出现之前的用法一致）。
        plan_confirmed: status != TaskStatus::Confirming,
        plan_revision: 0,
        last_plan_issue: None,
        worktree_mode: false,
        integration_branch: None,
        created_at: BASE_MS,
        updated_at: BASE_MS,
        finished_at: None,
    }
}

pub fn sample_step(id: &str, task_id: &str, status: StepStatus) -> Step {
    let mut step = Step::new(
        id.to_string(),
        task_id,
        1,
        format!("步骤 {id}"),
        "把这一步做完".to_string(),
        PROJECT_A.to_string(),
        vec![],
        None,
        BASE_MS,
    );
    step.status = status;
    step
}

pub fn sample_request(id: &str, task_id: &str, state: &str) -> RequestRecord {
    RequestRecord {
        id: id.to_string(),
        task_id: task_id.to_string(),
        step_id: None,
        session_key: "pending-x".to_string(),
        kind: REQUEST_KIND_APPROVAL.to_string(),
        request_key: "rk-1".to_string(),
        payload: serde_json::json!({"command": "ls"}),
        state: state.to_string(),
        tier: Tier::SmartReview,
        dispatcher_summary: None,
        dispatcher_suggestion: None,
        final_answer: None,
        created_at: BASE_MS,
        resolved_at: None,
        risk: RISK_NORMAL.to_string(),
        escalated_reason: None,
        dispatcher_reason: None,
    }
}

// ── 装配 ────────────────────────────────────────────────────────────────

/// 一套独立的引擎：临时目录里的档案库 + 假运行时 + 假时钟。每个用例各建一套。
pub struct Harness {
    dir: tempfile::TempDir,
    pub store: Store,
    pub launcher: Arc<FakeLauncher>,
    pub clock: Arc<FakeClock>,
    pub svc: Arc<CommandCenterService>,
    /// 经事件出口发出的全部时间线条目。
    pub events: Arc<Mutex<Vec<TaskEvent>>>,
    /// 经变更出口通知界面的记录（不写时间线的变更：会话号落库），按发出顺序。
    pub changed: Arc<Mutex<Vec<ChangeNotice>>>,
    /// 最近一次新建任务的拆步是分派者的第几次调用。
    dispatch_index: Mutex<usize>,
    /// 处置考卷（handle 轮）发起那一刻的送话路名单长度（v0.10.3 集中测试 P-1 修复的顺序
    /// 判据：修复前处置轮先抢发言权，这一刻转告还没送（0）；修复后处置编排先送转告，这一刻已有）。
    handle_send_lead_counts: Arc<Mutex<Vec<usize>>>,
    /// 引子消息（批次11）被送进了主会话的记录（按发送顺序）。
    lead_messages: Arc<Mutex<Vec<String>>>,
    /// 每句送进主会话的话是哪条路送的（与 `lead_messages` 同序）。
    lead_message_kinds: Arc<Mutex<Vec<crate::command_center::LeadMessageKind>>>,
    /// 排好的主会话回话（按引子顺序取；不排就不回）。
    lead_replies: Arc<Mutex<std::collections::VecDeque<Option<String>>>>,
    /// 假主会话（引子与回话都落在这里，兜底判定的会话读取器读它）。
    lead_session: Arc<Mutex<Vec<crate::session::Message>>>,
    /// 真实的事件门（`commands::command_center_launcher::command_center_gate`，v0.10.3 需求2 批次06）：
    /// 要走「过门 → 发界面」那条路的用例用它（[`Harness::push_through_gate`]），不再直接往引擎塞 TapEvent。
    gate: crate::acp_runtime::EventGate,
}

/// 一次「这个任务有变化」的通知：任务号 + 通知那一刻这个任务里已经记下会话号的步骤（步骤号, 会话号）。
#[derive(Debug, Clone, PartialEq)]
pub struct ChangeNotice {
    pub task_id: String,
    pub bound: Vec<(String, String)>,
}

/// 引子消息落进假主会话时的形态（与 [`super::support`] 里 handoff 的 msg 同一形状）。
pub(super) fn lead_message(role: &str, text: &str) -> crate::session::Message {
    crate::session::Message {
        role: role.to_string(),
        content: vec![crate::session::ContentBlock::Text {
            text: text.to_string(),
            tool_ids: Vec::new(),
        }],
        timestamp: None,
        unsent: None,
        provider: None,
        model: None,
        origin: None,
    }
}

impl Harness {
    pub fn new() -> Harness {
        let dir = tempfile::tempdir().expect("临时目录");
        let store = Store::open(dir.path().join("command-center.db")).expect("打开档案库");
        let harness = Harness::assemble(dir, store, BASE_MS);
        // 「方案先确认再执行」按任务记（v0.10.0 公司实测反馈轮第 1 条起）：`request()` 建的
        // 任务勾了「自动执行」，出方案立刻执行（存量用例都是按这个写的）；确认门自己的用例
        // 用 `create_gated` / `gated_request`（review_round.rs）。
        harness
    }

    /// 在同一个档案库上再建一套引擎（模拟应用重启之后）；假时钟接着上一套走。
    pub fn reopen(&self) -> Harness {
        let store = Store::open(self.dir.path().join("command-center.db")).expect("重新打开档案库");
        Harness::assemble(
            tempfile::tempdir().expect("临时目录"),
            store,
            self.clock.now(),
        )
    }

    fn assemble(dir: tempfile::TempDir, store: Store, start_ms: i64) -> Harness {
        let launcher = FakeLauncher::new();
        let clock = FakeClock::new(start_ms);
        let events: Arc<Mutex<Vec<TaskEvent>>> = Arc::default();
        let emit = {
            let events = Arc::clone(&events);
            Arc::new(move |ev: &TaskEvent| {
                events
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .push(ev.clone())
            })
        };
        let changed: Arc<Mutex<Vec<ChangeNotice>>> = Arc::default();
        let changed_out = {
            let changed = Arc::clone(&changed);
            let store = store.clone();
            Arc::new(move |task_id: &str| {
                // 通知那一刻档案里这个任务的哪些步骤已经记下了会话号（核对「先落库、后通知」）。
                let bound = store
                    .list_steps(task_id)
                    .unwrap_or_default()
                    .into_iter()
                    .filter_map(|step| step.session_id.clone().map(|id| (step.id, id)))
                    .collect();
                changed
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .push(ChangeNotice {
                        task_id: task_id.to_string(),
                        bound,
                    });
            })
        };
        let svc = CommandCenterService::with_timer(
            store.clone(),
            launcher.clone(),
            emit,
            changed_out,
            std::path::PathBuf::from(DISPATCHER_CWD),
            clock.clock_fn(),
            clock.timer(),
        );
        // 设置一律给默认值：用例不读真实用户目录下的插件配置面（要改由用例自己 `set_settings`）。
        svc.set_settings(CcSettings::default())
            .expect("默认设置合法");
        // 完成汇报的引子消息（批次11）走「用户在主会话里说话」的正常路径（send_lead_messages）——
        // 接入层的发送办法在测试里就是这份内存记录：引子记进 `lead_messages`、落进假主会话
        // （`lead_session`），排了回话就跟着落一条助手消息（`script_lead_replies` 另排；不排就不回）。
        let lead_messages: Arc<Mutex<Vec<String>>> = Arc::default();
        // v0.10.3 需求2 批次07：假接入层顺手记下每句话是哪条路送来的（完成汇报 / 停下转告 / 排队话 / 交回重试）。
        let lead_message_kinds: Arc<Mutex<Vec<crate::command_center::LeadMessageKind>>> =
            Arc::default();
        let lead_session: Arc<Mutex<Vec<crate::session::Message>>> = Arc::default();
        let lead_replies: Arc<Mutex<std::collections::VecDeque<Option<String>>>> = Arc::default();
        svc.set_lead_message_sender({
            let lead_messages = Arc::clone(&lead_messages);
            let lead_message_kinds = Arc::clone(&lead_message_kinds);
            let lead_session = Arc::clone(&lead_session);
            let lead_replies = Arc::clone(&lead_replies);
            Arc::new(
                move |_task_id: &str,
                      kind: crate::command_center::LeadMessageKind,
                      message: &str| {
                    lead_messages
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .push(message.to_string());
                    lead_message_kinds
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .push(kind);
                    let mut session = lead_session.lock().unwrap_or_else(|e| e.into_inner());
                    session.push(lead_message("user", message));
                    let reply = lead_replies
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .pop_front()
                        .flatten();
                    if let Some(text) = reply {
                        session.push(lead_message("assistant", &text));
                    }
                },
            )
        });
        // v0.10.3 集中测试 P-1 修复的顺序判据：处置考卷每次发起时记下「那一刻送话路名单的长度」。
        let handle_send_lead_counts: Arc<Mutex<Vec<usize>>> = Arc::default();
        {
            let counts = Arc::clone(&handle_send_lead_counts);
            let kinds = Arc::clone(&lead_message_kinds);
            launcher.on_send(Arc::new(move |req| {
                if !is_handle(req) {
                    return;
                }
                counts
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .push(kinds.lock().unwrap_or_else(|e| e.into_inner()).len());
            }));
        }
        // 兜底判定（批次11）读主会话用的会话读取器：返回假主会话。
        svc.set_session_reader({
            let lead_session = Arc::clone(&lead_session);
            Arc::new(move |_agent: &str, _encoded: &str, _session: &str| {
                Ok(lead_session
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone())
            })
        });
        // 处置那一轮默认自动回「交给人」（用例可以用 `script_handle` 另排）：
        // 引擎在发起前就已经登记好这一轮的会话键，回话早于发起返回也不会丢。
        {
            let svc = Arc::clone(&svc);
            let launcher_for_hook = Arc::clone(&launcher);
            launcher.on_send(Arc::new(move |req| {
                if !is_handle(req) {
                    return;
                }
                let Some(reply) = launcher_for_hook.next_handle_reply() else {
                    return;
                };
                let key = req
                    .session_id
                    .clone()
                    .or_else(|| req.pending_key.clone())
                    .unwrap_or_default();
                svc.on_events(&key, vec![text_event(&reply), complete_event()]);
            }));
        }
        Harness {
            dir,
            store,
            launcher,
            clock,
            svc: Arc::clone(&svc),
            events,
            changed,
            dispatch_index: Mutex::new(0),
            lead_messages,
            lead_message_kinds,
            handle_send_lead_counts,
            lead_replies,
            lead_session,
            gate: crate::commands::command_center_launcher::command_center_gate(
                svc,
                crate::commands::command_center_launcher::Memo::default(),
            ),
        }
    }

    /// 把分派 / 汇报的等待窗拨小（真实默认太长，拨小了配合假时钟推，缩短用例里的无关等待）。
    pub fn set_dispatch_timeout(&self, secs: u64) {
        let mut settings = CcSettings::default();
        settings.dispatch_timeout_secs = secs;
        self.svc.set_settings(settings).expect("设置合法");
    }

    /// 引子消息（批次11）被送进了主会话几次、都说了什么（按发送顺序）。
    pub fn lead_messages(&self) -> Vec<String> {
        self.lead_messages
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// 每句送进主会话的话是哪条路送的（与 `lead_messages` 同序；v0.10.3 需求2 批次07）。
    /// 处置考卷每次发起那一刻的送话路名单长度（P-1 修复的顺序判据，见 assemble 的 hook）。
    pub fn handle_send_lead_counts(&self) -> Vec<usize> {
        self.handle_send_lead_counts
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn lead_message_kinds(&self) -> Vec<crate::command_center::LeadMessageKind> {
        self.lead_message_kinds
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// 给接下来的引子消息各排一句主会话的回话（按先后取；`None` = 这一轮不回——兜底判定会看到没回成）。
    pub fn script_lead_replies(&self, replies: Vec<Option<&str>>) {
        *self.lead_replies.lock().unwrap_or_else(|e| e.into_inner()) =
            replies.into_iter().map(|r| r.map(str::to_string)).collect();
    }

    /// 引子消息落进假主会话的形态（与真实接入层同一形状：用户消息 + 排了的助手回话）。
    pub fn lead_session_messages(&self) -> Vec<crate::session::Message> {
        self.lead_session
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn task(&self, id: &str) -> Task {
        self.store.get_task(id).expect("读任务")
    }

    pub fn steps(&self, task_id: &str) -> Vec<Step> {
        self.store.list_steps(task_id).expect("读步骤")
    }

    /// 直接把一步的整行写回档案库（摆「跑过一轮 / 备好了树」这类现场的用）。
    pub fn write_step(&self, step: &Step) {
        let conn = self.store.connect().unwrap();
        crate::command_center::store::update_step_row(&conn, step, None).unwrap();
    }

    pub fn step(&self, task_id: &str, title: &str) -> Step {
        self.steps(task_id)
            .into_iter()
            .find(|s| s.title == title)
            .unwrap_or_else(|| panic!("没有标题为「{title}」的步骤"))
    }

    /// 经事件出口发出的全部时间线文字。
    pub fn texts(&self) -> Vec<String> {
        self.events
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .map(|e| e.text.clone())
            .collect()
    }

    pub fn has_event(&self, needle: &str) -> bool {
        self.texts().iter().any(|t| t.contains(needle))
    }

    /// 经事件出口发出的事件种类，按发出顺序。
    pub fn kinds(&self) -> Vec<String> {
        self.events
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .map(|e| e.kind.clone())
            .collect()
    }

    /// 发出过某种事件没有（按 `kind`，不是按文字）。
    pub fn has_kind(&self, kind: &str) -> bool {
        self.kinds().iter().any(|k| k == kind)
    }

    /// 经变更出口通知过界面的记录，按发出顺序。
    pub fn notices(&self) -> Vec<ChangeNotice> {
        self.changed
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// 等到时间线里出现含这句话的事件。
    pub async fn wait_event(&self, needle: &str) {
        until(|| self.has_event(needle)).await;
    }

    /// 新建一个任务（默认不限定项目范围；勾了「自动执行」，出方案立刻执行）。
    pub async fn create(&self, tier: Tier) -> Task {
        self.create_with(request(tier)).await
    }

    /// 新建一个不勾「自动执行」的任务：方案出来停在「方案待确认」。
    pub async fn create_gated(&self, tier: Tier) -> Task {
        self.create_with(gated_request(tier)).await
    }

    pub async fn create_with(&self, req: CreateTaskRequest) -> Task {
        // 紧跟着 create_task 记下序号：此刻它的那一次调用还没发出，不会有竞态。
        *self
            .dispatch_index
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = self.dispatcher_calls() + 1;
        self.svc.create_task(req).await.expect("新建任务")
    }

    /// 等到后台任务全部跑完（没有在等分派者回音、没有在睡），并确认巡检没报错。
    pub async fn settle(&self) {
        until(|| self.svc.active_jobs() == 0).await;
        assert!(
            self.svc.last_tick_error().is_none(),
            "引擎报了内部错误：{:?}",
            self.svc.last_tick_error()
        );
    }

    /// 巡检一次，并等后台任务跑完。
    pub async fn tick(&self) {
        self.svc.tick().await;
        self.settle().await;
    }

    /// 巡检一次但不等后台任务（后面还要喂事件给分派者的用例）。
    pub async fn tick_now(&self) {
        self.svc.tick().await;
    }

    /// 经事件出口发出的事件里出现过的请求 id（按首次出现排序，去重）。
    pub fn request_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = Vec::new();
        for ev in self.events.lock().unwrap_or_else(|e| e.into_inner()).iter() {
            if let Some(id) = ev
                .data
                .as_ref()
                .and_then(|d| d.get("request_id"))
                .and_then(|v| v.as_str())
            {
                if !ids.iter().any(|known| known == id) {
                    ids.push(id.to_string());
                }
            }
        }
        ids
    }

    /// 第 n 个被接管的请求（从 0 数）的档案记录。
    pub fn request(&self, n: usize) -> RequestRecord {
        let id = self
            .request_ids()
            .get(n)
            .cloned()
            .unwrap_or_else(|| panic!("没有第 {n} 个请求"));
        self.store.get_request(&id).expect("读请求")
    }

    /// 发给分派者的全部消息里「处置」那几轮（v0.10.0 公司实测反馈轮第 9 条后半、第 14 条）。
    pub fn handle_sends(&self) -> Vec<SendRequest> {
        self.launcher
            .sends()
            .into_iter()
            .filter(is_handle)
            .collect()
    }

    /// 发给执行者的全部消息。
    pub fn executor_sends(&self) -> Vec<SendRequest> {
        self.launcher
            .sends()
            .into_iter()
            .filter(|req| req.agent_id != DISPATCHER)
            .collect()
    }

    /// 发给执行者的消息里第一份包含 `needle` 的。
    pub fn executor_message(&self, needle: &str) -> String {
        self.executor_sends()
            .into_iter()
            .find(|req| req.message.contains(needle))
            .map(|req| req.message)
            .unwrap_or_else(|| panic!("没有包含「{needle}」的执行者消息"))
    }

    /// 分派者到目前为止被调用了几次（处置轮、完成汇报轮由夹具自动回话，不计入）。
    pub fn dispatcher_calls(&self) -> usize {
        self.counted_sends().len()
    }

    fn counted_sends(&self) -> Vec<SendRequest> {
        self.launcher
            .sends()
            .into_iter()
            .filter(|req| req.agent_id == DISPATCHER && !is_handle(req))
            .collect()
    }

    /// 分派者每次调用的提示词，按调用顺序。
    pub fn dispatcher_prompts(&self) -> Vec<String> {
        self.launcher
            .sends()
            .into_iter()
            .filter(|req| req.agent_id == DISPATCHER)
            .map(|req| req.message)
            .collect()
    }

    /// 分派者第 n 次调用（从 1 数）发出的请求。
    pub fn dispatcher_send(&self, n: usize) -> SendRequest {
        self.counted_sends()
            .into_iter()
            .nth(n - 1)
            .unwrap_or_else(|| panic!("分派者还没有被调用 {n} 次"))
    }

    /// 等分派者第 n 次被调用（从 1 数）。
    pub async fn await_dispatcher(&self, n: usize) {
        let _ = self.dispatcher_key(n).await;
    }

    /// 等分派者第 n 次被调用（从 1 数），返回它的会话键。只数发给分派者的
    /// 调用——执行者的回合不算。
    pub async fn dispatcher_key(&self, n: usize) -> String {
        until(|| {
            self.dispatcher_calls() >= n
                && !self
                    .dispatcher_send(n)
                    .session_id
                    .clone()
                    .unwrap_or_default()
                    .starts_with('<')
        })
        .await;
        let wanted = self.dispatcher_send(n);
        let key = self
            .launcher
            .sends()
            .iter()
            .enumerate()
            .filter(|(_, req)| req.agent_id == DISPATCHER && !is_handle(req))
            .map(|(i, _)| i + 1)
            .nth(n - 1)
            .and_then(|i| self.launcher.key_of_send(i))
            .filter(|k| !k.starts_with("<failed"))
            .unwrap_or_else(|| panic!("分派者第 {n} 次调用没有会话键"));
        until(|| self.svc.is_tracked(&key)).await;
        let _ = wanted;
        key
    }

    /// 等分派者第 m 次「处置」被调用（从 1 数），返回它的会话键。
    pub async fn handle_key(&self, m: usize) -> String {
        until(|| self.handle_sends().len() >= m).await;
        let key = self
            .launcher
            .sends()
            .iter()
            .enumerate()
            .filter(|(_, req)| is_handle(req))
            .map(|(i, _)| i + 1)
            .nth(m - 1)
            .and_then(|i| self.launcher.key_of_send(i))
            .unwrap_or_else(|| panic!("处置第 {m} 次调用没有会话键"));
        until(|| self.svc.is_tracked(&key)).await;
        key
    }

    /// 分派者的第 n 次调用：正常结束，说了 `text`。等到引擎消化完这次回话
    /// （后台任务都跑完了，或者分派者又被叫了下一次）。
    pub async fn dispatcher_reply(&self, n: usize, text: &str) {
        let key = self.dispatcher_key(n).await;
        self.push(&key, vec![text_event(text), complete_event()]);
        self.digested(n).await;
    }

    /// 分派者的第 n 次调用：以 `end` 收场（之前说了 `text`）。
    pub async fn dispatcher_end(&self, n: usize, text: &str, end: TurnEnd) {
        let key = self.dispatcher_key(n).await;
        self.push(&key, vec![text_event(text), TapEvent::TurnComplete { end }]);
        self.digested(n).await;
    }

    async fn digested(&self, n: usize) {
        until(|| self.svc.active_jobs() == 0 || self.dispatcher_calls() > n).await;
        if self.svc.active_jobs() == 0 {
            assert!(
                self.svc.last_tick_error().is_none(),
                "引擎报了内部错误：{:?}",
                self.svc.last_tick_error()
            );
        }
    }

    /// 给一批事件，返回放行给界面的那部分。
    pub fn push(&self, session_key: &str, events: Vec<TapEvent>) -> Vec<TapEvent> {
        self.svc.on_events(session_key, events)
    }

    /// 走真实的事件门（v0.10.3 需求2 批次06）：一批归一化事件像运行时那样先过门——引擎照常吸收（
    /// [`Self::push`] 做的事门里都做），门放行的那部分就是「发往界面」的；照 `acp_runtime::tauri_event_emitter`
    /// 的做法把发往界面的那份记进登记簿（`acp_runtime::pending_prompts`，引擎「等用户」看的就是它——
    /// 以前 B1 的用例手工往登记簿塞卡、绕过了门）。返回到达界面的事件（断言用）。
    pub fn push_through_gate(
        &self,
        session_key: &str,
        events: Vec<crate::agent::normalized::NormalizedEvent>,
    ) -> Vec<crate::agent::normalized::NormalizedEvent> {
        let kept = (self.gate)(&events, session_key);
        crate::acp_runtime::pending_prompts::observe("dispatcher-agent", session_key, &kept);
        kept
    }

    /// 让分派者给出方案，等到步骤入库。
    pub async fn dispatch_plan(&self, task_id: &str, plan_json: &str) -> Vec<Step> {
        let n = *self
            .dispatch_index
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        self.dispatcher_reply(n, plan_json).await;
        self.steps(task_id)
    }

    /// 等某个步骤的执行者会话开始被追踪，返回会话键。
    pub async fn step_key(&self, step: &Step) -> String {
        until(|| self.svc.tracked_key_for_step(&step.id).is_some()).await;
        self.svc.tracked_key_for_step(&step.id).expect("步骤会话键")
    }

    /// 新建任务、让分派者给出单步方案、巡检到它开始执行；返回任务、步骤与
    /// 执行者会话键（步骤标题固定是「干活」）。
    pub async fn start_single(&self, tier: Tier) -> (Task, Step, String) {
        let task = self.create(tier).await;
        self.dispatch_plan(&task.id, &plan(&[("s1", "干活", PROJECT_A, &[])]))
            .await;
        self.tick().await;
        let step = self.step(&task.id, "干活");
        assert_eq!(step.status, StepStatus::Running);
        let key = self.step_key(&step).await;
        (task, step, key)
    }

    /// 等某个步骤进入指定状态。
    pub async fn wait_step_status(&self, task_id: &str, title: &str, status: StepStatus) -> Step {
        until(|| self.step(task_id, title).status == status).await;
        self.step(task_id, title)
    }
}

/// 改设置时用的底座。名字是历史（确认门曾经是全局设置、这里负责把它关上）；确认门
/// 现在按任务记，它就是默认设置。
pub fn confirm_off() -> CcSettings {
    CcSettings::default()
}

/// 一份**不勾**「自动执行」的建任务请求：方案出来停在「方案待确认」（确认门自己的用例用）。
pub fn gated_request(tier: Tier) -> CreateTaskRequest {
    CreateTaskRequest {
        auto_run: false,
        ..request(tier)
    }
}

/// 一份建任务请求：分派者 [`DISPATCHER`]、默认执行者 [`EXECUTOR`]、可用项目
/// [`PROJECT_A`] / [`PROJECT_B`]。
pub fn request(tier: Tier) -> CreateTaskRequest {
    CreateTaskRequest {
        goal: "给 alpha 项目补上登录功能".to_string(),
        acceptance: Some("登录接口有测试".to_string()),
        project_scope: vec![],
        tier,
        dispatcher_agent_id: DISPATCHER.to_string(),
        dispatcher_provider: Some("provider-x".to_string()),
        dispatcher_model: Some("model-x".to_string()),
        executor_agent_id: Some(EXECUTOR.to_string()),
        // 存量用例不关心执行模型：默认不定格（跟随全局激活模型）。
        executor_provider: None,
        executor_model: None,
        executor_mode: ExecutorMode::Unified,
        // 存量用例按「出方案立刻执行」写：默认勾上。
        auto_run: true,
        worktree_mode: false,
        known_projects: vec![
            KnownProject {
                path: PROJECT_A.to_string(),
                name: "alpha".to_string(),
            },
            KnownProject {
                path: PROJECT_B.to_string(),
                name: "beta".to_string(),
            },
        ],
        known_agents: vec![EXECUTOR.to_string(), "other-agent".to_string()],
    }
}

/// 一份方案 JSON：每项是 (id, 标题, 项目, 依赖)。
pub fn plan(steps: &[(&str, &str, &str, &[&str])]) -> String {
    let items: Vec<String> = steps
        .iter()
        .map(|(id, title, project, deps)| {
            let deps: Vec<String> = deps.iter().map(|d| format!("\"{d}\"")).collect();
            format!(
                "{{\"id\": \"{id}\", \"title\": \"{title}\", \"instruction\": \"执行：{title}\", \
                 \"project\": \"{project}\", \"depends_on\": [{}]}}",
                deps.join(", ")
            )
        })
        .collect();
    format!(
        "{{\"title\": \"登录功能\", \"steps\": [{}]}}",
        items.join(", ")
    )
}

pub fn text_event(text: &str) -> TapEvent {
    TapEvent::Text {
        delta: text.to_string(),
    }
}

pub fn complete_event() -> TapEvent {
    TapEvent::TurnComplete {
        end: TurnEnd::Complete,
    }
}

pub fn approval_event(request_key: &str) -> TapEvent {
    TapEvent::ApprovalRequest {
        request_key: request_key.to_string(),
        approval_kind: "command".to_string(),
        tool: Some("bash".to_string()),
        summary: Some("运行测试".to_string()),
        payload: serde_json::json!({"command": "cargo test"}),
    }
}

/// 全托管下会命中高风险的审批请求（删目录的命令，风险分级里的破坏性一类）。
pub fn high_risk_approval_event(request_key: &str) -> TapEvent {
    TapEvent::ApprovalRequest {
        request_key: request_key.to_string(),
        approval_kind: "command".to_string(),
        tool: Some("bash".to_string()),
        summary: Some("rm -rf build".to_string()),
        payload: serde_json::json!({"command": "rm -rf build"}),
    }
}

pub fn interaction_event(request_key: &str, options: &[(&str, &str)]) -> TapEvent {
    TapEvent::InteractionRequest {
        request_key: request_key.to_string(),
        prompt: "用哪个方案？".to_string(),
        options: options
            .iter()
            .map(|(id, label)| TapOption {
                id: id.to_string(),
                label: label.to_string(),
                description: None,
            })
            .collect(),
        allow_multiple: false,
        allow_custom_text: true,
        payload: serde_json::json!({"prompt": "用哪个方案？"}),
    }
}

// ── 归一化事件（走真实事件门的用例用；v0.10.3 需求2 批次06）────────────────

use crate::agent::normalized::{InteractionOption, NormalizedEvent, TurnEndReason};

/// 主会话出的提问卡（运行时归一化后的 `InteractionRequest`）。
pub fn question_card(request_id: &str, prompt: &str, options: &[(&str, &str)]) -> NormalizedEvent {
    NormalizedEvent::InteractionRequest {
        request_id: request_id.to_string(),
        prompt: prompt.to_string(),
        options: options
            .iter()
            .map(|(id, label)| InteractionOption {
                option_id: id.to_string(),
                label: label.to_string(),
                description: None,
            })
            .collect(),
        allow_multiple: false,
        allow_custom_text: true,
        required: true,
        transport: Default::default(),
        origin: Default::default(),
        delivery_hint: Default::default(),
        correlation: None,
    }
}

/// 回合收场（运行时归一化后的 `TurnComplete`）。
pub fn turn_complete(reason: TurnEndReason) -> NormalizedEvent {
    NormalizedEvent::TurnComplete {
        reason,
        usage: None,
    }
}

/// 一段思考。
pub fn thinking_delta() -> NormalizedEvent {
    NormalizedEvent::Thinking {
        delta: "先看看这一步".to_string(),
    }
}

/// 一段文字。
pub fn text_delta(delta: &str) -> NormalizedEvent {
    NormalizedEvent::TextDelta {
        delta: delta.to_string(),
    }
}

/// 一次工具调用开始。
pub fn tool_use_start(tool: &str) -> NormalizedEvent {
    NormalizedEvent::ToolUseStart {
        call_id: format!("call-{tool}"),
        tool: tool.to_string(),
        input: serde_json::Value::Null,
        view: None,
    }
}

/// 一批归一化事件各自的事件名（断言「到达界面的是哪几条」用）。
pub fn event_kinds(events: &[NormalizedEvent]) -> Vec<&str> {
    events.iter().map(NormalizedEvent::event_type).collect()
}
