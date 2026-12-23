//! Pi native RPC protocol runtime (adapter for `--mode rpc`).
//!
//! 【规模处置说明（拆分已执行）】本文件原 3900+
//! 行超 2500 红线，已按预案完成三段纯移动拆出（零逻辑变更）：
//! ①事件归一化 → [`normalize`]（normalize_pi_agent_event 与用量/压缩归因）；
//! ②问答卡协议翻译 → [`protocol`]（rpiv-ask 哨兵/多选还原/自动应答静态表）；
//! ③hub_invoke 分发 → [`hub_invoke`]（桥接命令与 HUB_APP_HANDLE）。
//! v0.9.8 评审修复轮 R2 再拆三处：④发送簿记与扩展命令识别 → [`prompts`]
//!（请求号、发送登记、压缩停止的收尾期限、回合发起前与账本对账）；⑤审批型
//! confirm 的策略链路由 → [`approval`]（自连接循环纯移出）；⑥看门狗的窗口与
//! 判定 → [`watchdog`]（不持有循环状态的纯函数）。主文件保留连接循环
//!（LoopState 状态机 + 三看门狗的调度 + 合批 flush——按「三问」的边界问，
//! 强耦合状态机
//! 整体保留）；测试已文件化到 `tests.rs`（先例 `acp_runtime/tests.rs`）。子模块
//! 项经本文件根 `pub(crate) use` 重导出，`crate::pi_rpc_runtime::X` 外部路径不变
//!（`watchdog` 的项只在本模块树内可见）。
//!
//! Pi's RPC mode uses simple JSON-line commands/responses rather than
//! JSON-RPC 2.0. This module translates between Pi's native protocol
//! and the `AcpControl` / `NormalizedEvent` interfaces used by the GUI.
//!
//! Protocol:
//! - Commands (stdin):  `{"type":"prompt","message":"..."}`, `{"type":"abort"}`
//! - Responses (stdout): `{"type":"response","command":"prompt","success":true}`
//! - Events (stdout):   AgentEvent objects (`message_update`, `tool_execution_*`, …)

mod approval;
mod hub_invoke;
mod normalize;
mod prompts;
mod protocol;
#[cfg(test)]
mod tests;
mod watchdog;

// 子模块项经根重导出：外部 `crate::pi_rpc_runtime::X` 路径与 tests.rs 的
// `super::X` 引用均保持拆分前形态（原 pub 项经根 pub use 重导出）。
// allow：部分名字的消费面是 #[cfg(test)] tests 模块——lib check 时未编译。
#[allow(unused_imports)]
pub(crate) use approval::{route_tool_approval, tool_approval_event};
#[allow(unused_imports)]
pub(crate) use hub_invoke::{
    answer_hub_invoke, answer_lead_action_with_service, handle_hub_invoke, HUB_APP_HANDLE,
};
#[allow(unused_imports)]
pub(crate) use normalize::{
    book_pi_usage, model_request_error_log_line, model_turn_error_message,
    normalize_pi_agent_event, pi_compaction_record, pi_segment_usage, pi_turn_usage, pi_warm_usage,
    with_notice_events, UsageBooking,
};
#[allow(unused_imports)]
pub(crate) use prompts::{
    apply_resolved_session_prompt_injection, await_extension_commands, compaction_settle_due,
    compaction_settle_events, compaction_settle_timeout, extension_command_name,
    extension_command_names, finalize_stale_sent_before_turn, finalize_turn_prompt,
    is_extension_command, next_line, request_id, request_seq, side_prompt_index,
    take_prompt_record, unattributable_failure, write_prompt, PromptRecord, Receipt, RequestIds,
    COMPACTION_SETTLE_MESSAGE, DUPLICATE_COMPACT_HINT, ERR_INTERACTION_STALE, REQUEST_ID_COMMANDS,
    REQUEST_ID_COMPACT, REQUEST_ID_PROMPT,
};
// 仅供连接循环内部使用（签名里有循环私有的看门狗相位类型），不对外重导出。
use prompts::resend_buffered_prompt;
// 仅测试用：回合发起前对账的替身证据守卫（tests 模块经 `super::` 引用）。
#[cfg(test)]
use prompts::PersistedUserAtGuard;
#[allow(unused_imports)]
pub(crate) use protocol::{
    convert_extension_ui_request, engine_error_message, interaction_auto_answer,
    interaction_sentinels, is_sentinel_option, migrate_auto_answer_key, multi_select_requests,
    rewrite_multiselect_input, rewrite_multiselect_response, rewrite_sentinel_response,
    strip_sentinel_option, take_interaction_auto_answer, PiToolApproval, PROTOCOL_TABLE_LIMIT,
};

use serde_json::json;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::Manager as _;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::ChildStdin;
use tokio::sync::Mutex as TokioMutex;

use crate::acp_runtime::{
    tauri_event_emitter, AcpCommand, AcpControl, AcpEventEmit, PromptPayload,
};
use crate::agent::normalized::{
    interaction_requests_from_tool_call, InteractionDeliveryHint, InteractionOption,
    InteractionOrigin, InteractionTransport, NormalizedEvent, TurnEndReason, UsageStats,
};
use crate::agent::ResolvedSessionPromptInjection;
// v0.9.5 需求2 测试期：连接循环关键事实 → 前端日志中心（[runtime] 类别）。
use crate::dev_log_bridge::{dev_log_emitter, DevLogEmit};
// 仅测试用：不经 GUI 拉起连接循环的测试以空操作发射器替代日志中心桥
//（tests 模块经 `super::` 引用）。
#[cfg(test)]
use crate::dev_log_bridge::noop_dev_log_emitter;

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

// ── v0.10.0 需求8 装包后反馈：在跑的 pi RPC 进程登记 ──
//
// 安装/更新运行时前要确认没有会话在跑：它们跑在 `~/.jishu-agent/bin/` 下的引擎可执行文件
// 上（v0.10.1 需求3 起叫 `jishu-engine.exe`）占着运行时文件，而且换完之后旧进程内存里的代码与新文件对不上（懒加载的
// 块会从新版本读）。预热池的空闲进程不在这里（它们还没走到 spawn_pi_rpc_session，
// 由 preconnect::drain 清）。只登记 pid，不持有句柄——连接循环退出即注销。

static LIVE_PI_PIDS: std::sync::Mutex<Vec<u32>> = std::sync::Mutex::new(Vec::new());

fn live_pids() -> std::sync::MutexGuard<'static, Vec<u32>> {
    LIVE_PI_PIDS.lock().unwrap_or_else(|e| e.into_inner())
}

pub(crate) fn register_live_pi_process(pid: u32) {
    let mut pids = live_pids();
    if !pids.contains(&pid) {
        pids.push(pid);
    }
}

pub(crate) fn unregister_live_pi_process(pid: u32) {
    live_pids().retain(|p| *p != pid);
}

pub(crate) fn live_pi_process_count() -> usize {
    live_pids().len()
}

/// 有会话在跑 → 返回不装的原因（给横幅 / 日志）；没有 → None。
pub(crate) fn live_pi_session_block_reason() -> Option<String> {
    let count = live_pi_process_count();
    (count > 0).then(|| {
        format!(
            "有 {count} 个智能体会话正在运行，更新会打断它们。请先结束这些会话，或重启 Jishu Hub（启动时会自动更新）"
        )
    })
}

/// Spawn the Pi RPC driver: starts Pi in `--mode rpc`, returns an
/// `AcpControl` that speaks Pi's native protocol internally.
#[allow(clippy::too_many_arguments)] // 连接装配参数清单（各 transport 同形态），打包结构体属 API 重设计
pub fn spawn_pi_rpc_session(
    app: tauri::AppHandle,
    agent_id: String,
    pending_session_id: String,
    child: tokio::process::Child,
    // v0.10.2 需求15 批次04：审批链判「任务会话」要按目录问（主智能体工作目录）——透传给连接循环。
    project_path: String,
    requested_session_id: Option<String>,
    first_message: Option<PromptPayload>,
    resolved_session_prompt_injection: Option<ResolvedSessionPromptInjection>,
    on_finish: impl FnOnce() + Send + 'static,
    on_session_resolved: impl Fn(&str) + Send + Sync + 'static,
) -> AcpControl {
    // v0.10.1 评审 R1-14：四类提示的判定入口经适配器契约拿——共享层对 agent 的感知只经
    // registry 查询，运行时不引用任何具体适配器的内部模块。锁内只查登记簿拿句柄，不做 IO；
    // 查完立刻放锁。先于 emitter 构造（tauri_event_emitter 接收 app 所有权）。
    let notice_source = {
        |app: &tauri::AppHandle, agent_id: &str| {
            let state = app.try_state::<std::sync::Mutex<crate::AppState>>()?;
            let s = state.lock().ok()?;
            s.registry
                .get(agent_id)
                .and_then(|agent| agent.session_notice_source())
        }
    }(&app, &agent_id);
    // v0.9.5 需求2 测试期：日志中心桥发射器需借用 app——先于 emitter 构造
    //（tauri_event_emitter 接收 app 所有权）。
    let devlog = dev_log_emitter(&app);
    let emit = tauri_event_emitter(app, agent_id.clone());
    // v0.10.0 需求6-A：不再有「智能体级」档位每次起会话都盖（连续聊也盖）。
    // 只在用户先选过档位时带上，取走即失效；续聊的会话由 Pi 按自己的会话记录恢复档位。
    // v0.10.3 需求23：新会话没有一次性意图时，继承这家智能体「最近一次选择」的档位
    //（state.json，与模型的「输入框里选的即下次新会话的默认」同语义）；续聊不继承。
    // 组合入口在 thinking_scope（评审遗留第 1 条：新会话先按这一次发起的临时键取）。
    let thinking_pref = crate::thinking_scope::take_with_inheritance(
        &pending_session_id,
        &agent_id,
        requested_session_id.is_some(),
        crate::hub::load_agent_last_thinking_level(&agent_id),
    );
    // 需求1 A3：Hub 侧自动压缩偏好，spawn 时应用。
    let auto_compaction_pref = crate::hub::load_agent_auto_compaction(&agent_id);
    spawn_pi_rpc_session_inner(
        emit,
        devlog,
        agent_id,
        pending_session_id,
        child,
        project_path,
        first_message,
        resolved_session_prompt_injection,
        thinking_pref,
        auto_compaction_pref,
        notice_source,
        on_finish,
        on_session_resolved,
    )
}

#[allow(clippy::too_many_arguments)]
fn spawn_pi_rpc_session_inner(
    emit: AcpEventEmit,
    devlog: DevLogEmit,
    agent_id: String,
    pending_session_id: String,
    mut child: tokio::process::Child,
    project_path: String,
    first_message: Option<PromptPayload>,
    resolved_session_prompt_injection: Option<ResolvedSessionPromptInjection>,
    thinking_pref: Option<String>,
    auto_compaction_pref: Option<bool>,
    // v0.10.1 评审 R1-14：四类提示的判定来源（适配器契约；None = 不产生这类提示）。
    notice_source: Option<std::sync::Arc<dyn crate::agent::SessionNoticeSource>>,
    on_finish: impl FnOnce() + Send + 'static,
    on_session_resolved: impl Fn(&str) + Send + Sync + 'static,
) -> AcpControl {
    // v0.9.5：watchdog 杀进程用 pid（child 的所有权在下方移入清理任务）。
    let child_pid = child.id();
    // 需求8 装包后反馈：登记在跑的 pi 进程——安装/更新运行时前据此判断有没有会话在跑。
    if let Some(pid) = child_pid {
        register_live_pi_process(pid);
    }
    let stdin = child.stdin.take().expect("Pi RPC process must have stdin");
    let stdout = child
        .stdout
        .take()
        .expect("Pi RPC process must have stdout");
    let stderr = child.stderr.take();

    let stdin_arc = Arc::new(TokioMutex::new(stdin));
    let acp_session_id = Arc::new(std::sync::Mutex::new(None::<String>));
    // 四轮评审 P2-1：退出清扫需读 resolve 后的真实会话 id（原件 move 进
    // 连接循环，此处留一份给循环退出后的清扫路径）。
    let acp_session_id_for_cleanup = acp_session_id.clone();

    // Capture stderr for diagnostics
    let stderr_buf = Arc::new(TokioMutex::new(String::new()));
    // 2026-11-27 公司连接中断修复：stderr 流结束信号——引擎瞬死时 stdout 先关、
    // 连接循环先报错，stderr 读取任务可能还没把最后的行灌进缓冲（错误富化与
    // 坏件解析会读到半截甚至空）。错误路径先等它收尾（≤500ms）再取缓冲。
    let (stderr_done_tx, stderr_done_rx) = tokio::sync::watch::channel(false);
    if let Some(stderr_stream) = stderr {
        let stderr_buf_clone = stderr_buf.clone();
        let stderr_done_tx = stderr_done_tx;
        tokio::spawn(async move {
            let mut reader = BufReader::new(stderr_stream).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                log::warn!("[pi-rpc stderr] {}", line);
                let mut buf = stderr_buf_clone.lock().await;
                buf.push_str(&line);
                buf.push('\n');
                // v0.9.5 收口质量审查 P2：诊断用 stderr 环形截断——失败取证
                // 只取尾部（stderr 富化取头尾窗口），长会话全量堆内存无收益。
                // 切割点对齐 UTF-8 字符边界（drain 落在多字节字符中间会 panic）。
                const STDERR_TAIL_LIMIT: usize = 8 * 1024;
                if buf.len() > STDERR_TAIL_LIMIT {
                    let mut cut = buf.len() - STDERR_TAIL_LIMIT;
                    while !buf.is_char_boundary(cut) {
                        cut += 1;
                    }
                    buf.drain(..cut);
                }
            }
            let _ = stderr_done_tx.send(true);
        });
    }

    let (cmd_tx, cmd_rx) = tokio::sync::mpsc::channel(8);

    // v0.9.6 需求6 F4：收尾信号（true = 循环退出、进程已清理）。
    let (finished_tx, _) = tokio::sync::watch::channel(false);

    let control = AcpControl {
        tx: cmd_tx,
        acp_session_id: acp_session_id.clone(),
        supports_interaction_mid_turn: Arc::new(AtomicBool::new(true)),
        // v0.8.0 需求7：初始值随形态——常规形态连接建立即发首条 prompt
        // （true）；resume-fork 形态 first_message=None，停在 Idle 等待
        // ForkSession（false）。
        turn_active: Arc::new(AtomicBool::new(first_message.is_some())),
        reply_model: Arc::new(std::sync::Mutex::new(None)),
        finished: Arc::new(finished_tx),
    };
    let control_clone = control.clone();
    let turn_active_for_loop = control.turn_active.clone();
    let turn_active_for_exit = control.turn_active.clone();
    let reply_model_for_loop = control.reply_model.clone();
    // v0.9.6 需求6 F4：退出路径发收尾信号（watch sender 克隆进清理任务）。
    let finished_for_exit = control.finished.clone();

    tauri::async_runtime::spawn(async move {
        let result = pi_rpc_connection_loop(
            emit.clone(),
            devlog.clone(),
            agent_id.clone(),
            pending_session_id.clone(),
            project_path,
            stdin_arc,
            acp_session_id,
            stdout,
            cmd_rx,
            first_message,
            resolved_session_prompt_injection,
            thinking_pref,
            auto_compaction_pref,
            turn_active_for_loop,
            reply_model_for_loop,
            &on_session_resolved,
            child_pid,
            notice_source,
        )
        .await;
        if let Some(pid) = child_pid {
            unregister_live_pi_process(pid);
        }

        // 三轮评审 B2：会话连接退出——清扫本会话挂起的哨兵自动应答（未送达
        // 的追问 input 永不到，条目不再滞留；协议表其余两张按 request_id 键、
        // 由 PROTOCOL_TABLE_LIMIT 守卫）。四轮评审 P2-1：resolve 后登记键是
        // pi 真实 id（migrate_auto_answer_key 已随迁），真实 id 键一并清扫；
        // pending 键防御性同删（resolve 前退出时兜底）。
        {
            let real_id = acp_session_id_for_cleanup
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            let mut reg = interaction_auto_answer()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            reg.remove(&pending_session_id);
            if let Some(real) = real_id {
                reg.remove(&real);
            }
        }

        if let Err(err) = &result {
            // 先等 stderr 读取任务收尾（引擎瞬死时 stdout 先关、循环先报错——
            // 不等会读到半截缓冲，错误富化与坏件解析都失真）
            {
                let mut rx = stderr_done_rx;
                let _ = tokio::time::timeout(Duration::from_millis(500), async {
                    loop {
                        if *rx.borrow() {
                            break;
                        }
                        if rx.changed().await.is_err() {
                            break;
                        }
                    }
                })
                .await;
            }
            // Enrich error with stderr output
            let stderr_content = stderr_buf.lock().await.clone();
            // 修复 A（2026-11-27 公司连接中断）：退出码取证——启动期退出时进程
            // 多半已死，try_wait 立即拿到；仍活着（罕见）不阻塞上报。
            let exit_code = {
                let mut sampled = child.try_wait().ok().flatten().and_then(|s| s.code());
                if sampled.is_none() {
                    tokio::time::sleep(Duration::from_millis(80)).await;
                    sampled = child.try_wait().ok().flatten().and_then(|s| s.code());
                }
                sampled
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "仍在运行/未知".to_string())
            };
            // 修复 B（同上）：握手期（会话尚未解析）引擎退出 + 装载失败签名 →
            // 治理存量坏件（停用出注册表），用户重发即恢复。pi 对装载失败
            // fail-loud 是上游有意设计；治理复用需求15 方案 A 的停用设施。
            let handshake_pending = acp_session_id_for_cleanup
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_none();
            let stderr_text = stderr_content.as_str();
            let mut heal_suffix = String::new();
            let mut heal_json = serde_json::Value::Null;
            if handshake_pending
                && crate::agent::jishu_self::pi_health::has_extension_load_failure(stderr_text)
            {
                let outcome =
                    crate::agent::jishu_self::pi_health::heal_failed_extensions(stderr_text);
                log::warn!(
                    "[pi-rpc] 启动期扩展装载失败治理：停用 {:?}，跳过 {:?}",
                    outcome.disabled,
                    outcome.skipped
                );
                heal_suffix = crate::agent::jishu_self::pi_health::heal_user_suffix(&outcome);
                heal_json = serde_json::json!({
                    "disabled": outcome.disabled.iter().map(|(display, source)| serde_json::json!({
                        "display": display, "source": source
                    })).collect::<Vec<_>>(),
                    "skipped": outcome.skipped,
                });
            }
            // 修复 A：stderr 摘录从「只留尾部 500 字节」改为头尾各 1.5KB——
            // 装载失败的 Error 行打印在 package Warning 之前，尾部窗口恰好把
            // 致命行切掉（公司机实测，界面与日志中心都看不到坏件是谁）。
            let excerpt = stderr_excerpt(stderr_text);
            let enriched_err = if excerpt.is_empty() {
                format!("{}\n引擎退出码：{}", err, exit_code)
            } else {
                format!(
                    "{}\n引擎退出码：{}\n--- 智能体引擎 stderr（头尾摘录） ---\n{}",
                    err, exit_code, excerpt
                )
            };
            // 日志侧保留 stderr 富化（log::warn/devlog 取证用）；界面消息
            // 只发中文主文案——v0.9.8 需求15-F1：stderr 原文含英文术语/
            // 本机路径/CLI 参数建议（jishu -ne），直出界面违反「说人话」
            //（体验首跑 P1-1）。治理成果（中文功能句）随消息带出。
            log::warn!("Pi RPC connection loop exited with error: {}", enriched_err);
            devlog(
                "error",
                "连接循环退出（异常——Error+TurnComplete 已发前端）",
                &pending_session_id,
                json!({ "error": enriched_err, "exitCode": exit_code, "heal": heal_json }),
            );
            let killed_suffix = externally_terminated_suffix(&exit_code);
            let events = vec![
                NormalizedEvent::SessionResolved {
                    session_id: pending_session_id.clone(),
                },
                NormalizedEvent::Error {
                    message: format!("{}{}{}", err, heal_suffix, killed_suffix),
                    recoverable: false,
                },
                NormalizedEvent::TurnComplete {
                    reason: TurnEndReason::Error,
                    usage: None,
                },
            ];
            emit(&events, &pending_session_id);
            on_session_resolved(&pending_session_id);
        } else {
            log::info!(
                "Pi RPC connection loop exited normally for session {}",
                pending_session_id
            );
            devlog(
                "info",
                "连接循环退出（正常路径——idle 回收/Shutdown/EOF/watchdog 杀进程，见上方 runtime 日志）",
                &pending_session_id,
                json!({}),
            );
        }

        // Ensure child exits
        match tokio::time::timeout(Duration::from_secs(5), child.wait()).await {
            Ok(Ok(status)) => {
                log::info!("Pi RPC child exited with status: {}", status);
            }
            Ok(Err(e)) => log::warn!("Pi RPC child wait error: {}", e),
            Err(_) => {
                log::warn!("Pi RPC child did not exit in 5s, force-killing");
                let pid = child.id().unwrap_or(0);
                let _ = crate::process_control::terminate_process_tree(pid);
            }
        }

        // v0.8.0 需求7：循环已退出（正常或出错），回合必然不再进行。
        turn_active_for_exit.store(false, Ordering::Relaxed);

        // v0.9.6 需求6 F4：通知等待方（漂移回收）收尾完成。
        let _ = finished_for_exit.send(true);

        on_finish();
    });

    control_clone
}

// ---------------------------------------------------------------------------
// Internal: connection loop
// ---------------------------------------------------------------------------

enum LoopState {
    Idle,
    Prompting,
    /// `pending_prompt`：引擎取消善期缓冲的后继 prompt——消息与其防丢账
    /// 身份同体（R1-1），settle 后一并送达/结算。
    CancelPending {
        pending_prompt: Option<PromptPayload>,
    },
}

// 回合看门狗的相位、窗口与判定（纯函数）在 `watchdog.rs`；仅供连接循环及其
// 子模块使用（子模块经 `super::*` 取），不对外重导出。
use watchdog::{idle_reap_due, turn_watchdog_window, watchdog_phase_on_event, WatchdogPhase};

/// CancelPending（abort 后）收尾 watchdog——pi 滞留时 agent_settled 永不到
///（停止不了的兜底）——超时杀进程终结流。
const CANCEL_SETTLE_TIMEOUT: Duration = Duration::from_secs(15);

const IDLE_TIMEOUT: Duration = Duration::from_secs(600);

/// 归一化事件合批的 flush 间隔上限。行驱动的 flush 检查（每条 stdout 行
/// 处理尾部）之外，buf 非空时以此间隔兜底：无输出长命令执行期间 pi 静默
/// 无新行，若只靠行驱动，ToolUseStart 会在 buf 里滞留整个执行期
///（需求4 打包卡事故：start 滞留 15 分钟才随命令结束的事件一起冲出）。
const EVENT_FLUSH_INTERVAL: Duration = Duration::from_millis(8);
/// 兜底 flush 触发时距上次 flush 超过此值 = 事件在静默期异常滞留，打
/// 日志中心 warn（正常合批静默放行，不刷屏）。
const EVENT_FLUSH_LAG_WARN: Duration = Duration::from_secs(1);

/// 需求8：get_state 握手总预算。原 30s 一刀切在「5 扩展包随装 + 大会话
/// resume」冷启动下不够（jiti 冷编译扩展/会话 JSONL 重放/lens 首跑扫描，
/// 用户实测 30s 超时后手动重发即成功——冷活在首进程后台已完成，第二进程
/// 秒连）。改为同进程等到底：总预算 150s，每 30s 打进度日志（stdout 保持
/// 打开即进程存活；真死亡走「stdout closed」路径即时报错）。
const PI_STATE_HANDSHAKE_BUDGET: Duration = Duration::from_secs(150);
/// 握手等待进度日志步长。
const PI_STATE_HANDSHAKE_LOG_STEP: Duration = Duration::from_secs(30);

/// v0.10.1 需求1 D11 甲 / 评审 R1-14 + B2-2：四类提示的判定状态从会话文件末尾接上。
/// 判定入口经适配器契约拿（运行时不引用任何适配器模块）；整份会话文件的读取与逐行
/// 解析放阻塞线程池（B2-2）——异步连接循环只 await 结果。契约缺席（该 agent 不产生
/// 这类提示）或判定任务失败：返回 None，会话照常，只是没有提示。
async fn spawn_notice_judger(
    notice_source: &Option<std::sync::Arc<dyn crate::agent::SessionNoticeSource>>,
    session_id: &str,
) -> Option<Box<dyn crate::agent::SessionNoticeJudger>> {
    let source = notice_source.as_ref()?.clone();
    let session_id = session_id.to_string();
    let joined =
        tokio::task::spawn_blocking(move || source.tracker_at_end_of_session(&session_id)).await;
    match joined {
        Ok(judger) => Some(judger),
        Err(err) => {
            log::warn!("四类提示判定任务失败（本会话不再提示）: {err}");
            None
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn pi_rpc_connection_loop(
    emit: AcpEventEmit,
    devlog: DevLogEmit,
    agent_id: String,
    pending_session_id: String,
    // v0.10.2 需求15 批次04：审批链判「任务会话」按这个目录问（主智能体工作目录里的会话）。
    project_path: String,
    stdin_arc: Arc<TokioMutex<ChildStdin>>,
    acp_session_id: Arc<std::sync::Mutex<Option<String>>>,
    stdout: tokio::process::ChildStdout,
    mut command_rx: tokio::sync::mpsc::Receiver<AcpCommand>,
    first_message: Option<PromptPayload>,
    resolved_session_prompt_injection: Option<ResolvedSessionPromptInjection>,
    thinking_pref: Option<String>,
    auto_compaction_pref: Option<bool>,
    turn_active: Arc<AtomicBool>,
    // 这个进程里最近一条开始回答的助手消息用的渠道 / 模型（页面接上进行中的回合时问，见 AcpControl）。
    reply_model: Arc<std::sync::Mutex<Option<(String, String)>>>,
    on_session_resolved: &(dyn Fn(&str) + Send + Sync),
    child_pid: Option<u32>,
    // v0.10.1 评审 R1-14：四类提示的判定来源（适配器契约）。None = 不产生这类提示。
    notice_source: Option<std::sync::Arc<dyn crate::agent::SessionNoticeSource>>,
) -> Result<(), String> {
    // v0.9.8 评审修复轮 R1-1：首条 prompt 携带的防丢账身份（与消息同体
    // 传入——prompt 真正写入 stdin 时按它结算入口账）。R2：用户原文一并
    // 带入——首条是不是扩展命令，以引擎的命令清单为准，按原文转发。
    let (first_message, first_user_text, first_entries) = match first_message {
        Some(payload) => (
            Some(payload.message),
            payload.user_text,
            payload.pending_entries,
        ),
        None => (None, None, Vec::new()),
    };
    // 1. stdout reader sub-task
    let (stdout_tx, mut stdout_rx) = tokio::sync::mpsc::channel(64);
    tokio::spawn(stdout_reader(stdout, stdout_tx));

    // 2. Get session ID via get_state command
    send_pi_command(&stdin_arc, &json!({"type": "get_state"})).await?;
    // 评审修复轮 R2（C1）：扩展命令清单紧随 get_state 发出——引擎按输入顺序
    // 处理命令、按同一顺序回响应，所以它的响应就排在 get_state 响应之后。
    send_pi_command(
        &stdin_arc,
        &json!({ "type": "get_commands", "id": request_id(REQUEST_ID_COMMANDS, 0) }),
    )
    .await?;

    // Read lines until we get the get_state response
    let mut context_window: Option<u64> = None;
    let mut initial_thinking_level: Option<String> = None;
    let mut initial_auto_compaction: Option<bool> = None;
    // v0.8.0 需求1 A5：fork 后进程重绑到分支会话，此变量随之更新——
    // 事件 envelope、prompt 注入、日志统一引用最新会话 id。
    // 需求8：预算制等待（见 PI_STATE_HANDSHAKE_BUDGET 注释）——同进程
    // 等到底，不杀进程不重发；期间每 30s 打 runtime 进度日志（日志中心
    // 可见「正在等什么」），stdout 关闭（进程死）仍即时失败。
    let handshake_deadline = tokio::time::Instant::now() + PI_STATE_HANDSHAKE_BUDGET;
    let mut handshake_next_log = tokio::time::Instant::now() + PI_STATE_HANDSHAKE_LOG_STEP;
    let mut session_id = loop {
        let remaining = handshake_deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return Err(format!(
                "智能体引擎启动超时（{}s）——扩展装载/会话恢复较慢，重发消息可恢复",
                PI_STATE_HANDSHAKE_BUDGET.as_secs()
            ));
        }
        // 三轮评审 C11：等待拆 30s 步进——静默期（无 stdout 行）也能按步打
        // 进度日志（修前进度检查在 recv 成功之后，静默挂起期日志中心零打
        // 点，「正在等什么」对用户不可见）。步进超时≠预算尽：打点后继续等。
        let wait_slice = remaining.min(PI_STATE_HANDSHAKE_LOG_STEP);
        let line = match tokio::time::timeout(wait_slice, stdout_rx.recv()).await {
            Ok(v) => {
                v.ok_or_else(|| "智能体引擎在启动期间意外退出（连接中断），请重试。".to_string())?
            }
            Err(_) => {
                // 步进到期（非总预算尽）——打进度日志继续等下一片。
                let waited = PI_STATE_HANDSHAKE_BUDGET
                    - handshake_deadline.saturating_duration_since(tokio::time::Instant::now());
                devlog(
                    "runtime",
                    "智能体引擎握手等待中（扩展装载/会话恢复冷启动可能较慢）",
                    &pending_session_id,
                    json!({ "waitedSecs": waited.as_secs(), "budgetSecs": PI_STATE_HANDSHAKE_BUDGET.as_secs() }),
                );
                handshake_next_log = tokio::time::Instant::now() + PI_STATE_HANDSHAKE_LOG_STEP;
                continue;
            }
        };

        if tokio::time::Instant::now() >= handshake_next_log {
            let waited = PI_STATE_HANDSHAKE_BUDGET - remaining;
            devlog(
                "runtime",
                "智能体引擎握手等待中（扩展装载/会话恢复冷启动可能较慢）",
                &pending_session_id,
                json!({ "waitedSecs": waited.as_secs(), "budgetSecs": PI_STATE_HANDSHAKE_BUDGET.as_secs() }),
            );
            handshake_next_log += PI_STATE_HANDSHAKE_LOG_STEP;
        }
        if line.trim().is_empty() {
            continue;
        }
        let msg: serde_json::Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(_) => {
                // 修复 A（2026-11-27）：启动期的非协议文本行此前被静默丢弃——
                // 若引擎把启动诊断打到 stdout，取证时一行都看不到。截 300 字
                // 进日志中心；不进事件流、不影响握手。
                let mut snippet = line.trim().to_string();
                if snippet.chars().count() > 300 {
                    snippet = snippet.chars().take(300).collect();
                }
                devlog(
                    "runtime",
                    "握手期 stdout 非协议行",
                    &pending_session_id,
                    json!({ "line": snippet }),
                );
                continue; // Skip non-JSON lines (startup diagnostics)
            }
        };

        if is_pi_response(&msg, "get_state") {
            if msg.get("success").and_then(|v| v.as_bool()) == Some(true) {
                if let Some(sid) = msg
                    .get("data")
                    .and_then(|d| d.get("sessionId"))
                    .and_then(|v| v.as_str())
                {
                    // 需求2：捕获 model.contextWindow 作为水位百分比分母（缺失则仅显示绝对值）
                    context_window = msg
                        .get("data")
                        .and_then(|d| d.get("model"))
                        .and_then(|m| m.get("contextWindow"))
                        .and_then(|v| v.as_u64());
                    // 需求1 A7：捕获当前 thinking 级别作为 UI 初始值。
                    initial_thinking_level = msg
                        .get("data")
                        .and_then(|d| d.get("thinkingLevel"))
                        .and_then(|v| v.as_str())
                        .map(str::to_string);
                    // 需求1 A3：捕获自动压缩当前值（Hub 偏好对齐用）。
                    initial_auto_compaction = msg
                        .get("data")
                        .and_then(|d| d.get("autoCompactionEnabled"))
                        .and_then(|v| v.as_bool());
                    break sid.to_string();
                }
            }
            // If get_state failed, proceed with pending ID
            break pending_session_id.clone();
        }
        // Ignore other events during initialization
    };

    log::info!(
        "Pi RPC session established: {} (pending: {})",
        session_id,
        pending_session_id
    );

    // Store session id
    {
        let mut guard = acp_session_id.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(session_id.clone());
    }
    // v0.10.1 需求1 D11 甲：四类提示的判定状态。开播前先把这场会话文件从头走一遍——重开会话之后的第一条
    // 回复也判得了未命中（引擎的终端界面每次也是从整个会话算）。之后按引擎事件往前推；判定和重开会话时
    // 读会话文件是同一段。判定入口经适配器契约拿（评审 R1-14）；会话文件可能不小（线性增长），
    // 整份读 + 逐行解析放阻塞线程池，不占异步工作线程（评审 B2-2）。
    let mut notice_judger = spawn_notice_judger(&notice_source, &session_id).await;
    // v0.9.5 四轮评审 P2-1（B2 收尾）：resolve（pending 幂等 id → pi 真实
    // id）时迁移挂起应答键——登记（chat.rs respond 传 resolve 后的 id）与
    // 消费（循环内 session_id）都用真实 id；不迁移则退出清扫的 pending 键
    // 与登记键不同源，新会话场景（两 id 不同）清扫恒 miss。
    migrate_auto_answer_key(&pending_session_id, &session_id);

    // 解析回调先于 SessionResolved 事件（评审修复轮 R3 / P1-1）：调用方在这个
    // 回调里把「挂在临时会话键上的东西」迁到真实会话号——进程表登记、工具集、
    // 防丢账、任务实例的会话键。前端收到 SessionResolved 就会按真实会话号来读
    // 这些状态（比如按任务号读回实例），所以迁移必须先做完，再告诉它。
    on_session_resolved(&session_id);

    // Emit SessionResolved
    emit(
        &[NormalizedEvent::SessionResolved {
            session_id: session_id.clone(),
        }],
        &pending_session_id,
    );
    // 需求1 A7：应用 Hub 侧 thinking 档位偏好。与 Pi 当前值一致时直接上报
    // 当前值；不同则下发 set_thinking_level（Pi clamp 后经
    // thinking_level_changed 事件回传生效值，无需此处回退读取）。
    match (&thinking_pref, &initial_thinking_level) {
        (Some(pref), Some(current)) if pref == current => {
            emit(
                &[NormalizedEvent::ThinkingLevelChanged {
                    level: pref.clone(),
                }],
                &pending_session_id,
            );
        }
        (Some(pref), _) => {
            send_pi_command(
                &stdin_arc,
                &json!({
                    "type": "set_thinking_level",
                    "level": pref
                }),
            )
            .await?;
            log::debug!("Pi RPC applied hub thinking level at spawn: {pref}");
        }
        (None, Some(current)) => {
            emit(
                &[NormalizedEvent::ThinkingLevelChanged {
                    level: current.clone(),
                }],
                &pending_session_id,
            );
        }
        (None, None) => {}
    }
    // 需求1 A3：应用 Hub 侧自动压缩偏好（仅当与 Pi 当前值不同时发送）。
    if let Some(pref) = auto_compaction_pref {
        if Some(pref) != initial_auto_compaction {
            send_pi_command(
                &stdin_arc,
                &json!({
                    "type": "set_auto_compaction",
                    "enabled": pref
                }),
            )
            .await?;
            log::debug!("Pi RPC applied hub auto compaction at spawn: {pref}");
        }
    }

    // v0.9.6 需求6 F2：回合分级看门狗状态（相位 + 绝对时刻，事件到达刷新）：
    // - turn_watchdog：AwaitResponse（等 response，宽窗——response 前可能先跑
    //   压缩预检）→ AwaitTurnStart（response started 后等首个回合事件，紧凑窗）
    //   → InTurn（回合事件流兜底窗；compaction 括号内宽窗）。取代 v0.9.5 的
    //   prompt_ack_at 单闹钟（其「response 即解除」= 回合启动前静默盲区）。
    // - cancel_settle_at：abort 进入 CancelPending 后 15s 未 agent_settled
    //   的判定线——杀进程终结（pi 滞留时 turn_end(Aborted) 永不到）。
    let mut turn_watchdog: Option<(WatchdogPhase, tokio::time::Instant)> = None;
    // v0.9.8 需求7 补充轮：压缩是否进行中以**引擎的** compaction_start /
    // compaction_end 事件为准（压缩不是回合，期间 state 恒为 Idle）。停止命令
    // 与空闲回收都读这一个事实：压缩中的停止必须送达引擎（pi 的 abort 含取消
    // 压缩），压缩中不得按空闲回收进程。
    let mut in_compaction = false;
    // 最近一次 compaction_end 是否为被取消（引擎事件自带 aborted 字段）。用户
    // 点停止取消压缩不是失败——compact 响应到达时据此把结果归为「已取消」。
    let mut compaction_aborted = false;
    let mut cancel_settle_at: Option<tokio::time::Instant> = None;
    // v0.9.8 评审修复轮 R2：压缩中点过停止之后的收尾期限（见
    // COMPACTION_SETTLE_TIMEOUT）；compaction_start / compaction_end 都会解除。
    let mut compaction_settle_at: Option<tokio::time::Instant> = None;

    // 评审修复轮 R2（C1）：本会话引擎的扩展命令名集合——是不是扩展命令以它
    // 为准。清单请求已随握手发出；首条消息以 `/` 开头时必须先拿到清单才能
    // 决定这条怎么发，其余情况不等（响应到了在主循环里落进来）。
    let first_user_text = first_user_text
        .clone()
        .or_else(|| first_message.clone())
        .unwrap_or_default();
    // 等清单期间替主循环收下的行（评审修复轮 R3 / P2-6：此前直接丢掉）——
    // 主循环读行时先把它们按先后交还。
    let mut held_lines: std::collections::VecDeque<String> = std::collections::VecDeque::new();
    let mut extension_commands = if first_user_text.starts_with('/') {
        let (names, held) = await_extension_commands(&mut stdout_rx).await;
        held_lines.extend(held);
        names
    } else {
        std::collections::HashSet::new()
    };

    // 评审修复轮 R2：hub → 引擎的请求号；每次发送登记一笔（认回执）。
    // - turn_prompt：当前回合由哪次发送启动（首条 / 空闲直发 / 缓冲重发），
    //   回合结束即清；
    // - side_prompts：回合进行中转发出去的扩展命令——它们不拥有回合，引擎
    //   的回执到了就销账。
    let mut request_ids = RequestIds::default();
    let mut turn_prompt: Option<PromptRecord> = None;
    let mut side_prompts: Vec<PromptRecord> = Vec::new();

    // 3. Send first prompt. v0.8.0 需求1 A5：resume-fork 形态传 None——不发
    // prompt，连接停在 Idle 等待 ForkSession（历史会话静默分支，零历史污染）。
    let mut state = LoopState::Idle;
    if let Some(entry_message) = first_message {
        // 扩展命令按用户原文交给引擎：命令不进模型，工具说明块、会话注入这些
        // 给模型看的后缀对它没有意义，而且引擎靠「`/名字` + 空格」识别命令，
        // 后面跟着注入块就认不出来。
        let is_extension = is_extension_command(&extension_commands, &first_user_text);
        let outgoing = if is_extension {
            first_user_text.clone()
        } else {
            apply_resolved_session_prompt_injection(
                entry_message,
                &session_id,
                resolved_session_prompt_injection.as_ref(),
            )
        };
        let seq = request_ids.next();
        // 评审修复轮 R2：与下方空闲直发是同一处入口——先把上一代遗留的落地账
        // 了结（按会话文件对账），不让它抢走首条消息的落盘回执。
        finalize_stale_sent_before_turn(&session_id, &first_entries).await;
        // 交回的身份代表这次发送：没带入口账时是落地时新记的那一行。
        let first_entries = write_prompt(
            &stdin_arc,
            seq,
            &outgoing,
            &session_id,
            &agent_id,
            &first_entries,
        )
        .await?;
        log::debug!("Pi RPC sent first prompt");
        turn_watchdog = Some((
            WatchdogPhase::AwaitResponse,
            tokio::time::Instant::now() + turn_watchdog_window(WatchdogPhase::AwaitResponse),
        ));
        turn_prompt = Some(PromptRecord::new(seq, first_entries, is_extension));
        state = LoopState::Prompting;
    }
    // v0.8.0 需求10：经 Steer 命令注入的文本登记——用于区分 pi 回显的
    // message_start(role=user) 是真引导还是普通 prompt 送达。
    let mut steer_texts: Vec<String> = Vec::new();
    // 需求9：最近一条「改作新消息发出」的引导。它留在 steer_texts 里只为等
    // 引擎的回显认领（SteerInjected）；改发是一次性交付，这一轮收口时把登记
    // 退役——回显被展开变形认领不了也不得再改发（否则一轮接一轮无限重发）。
    let mut resent_steer_in_flight: Option<String> = None;
    // 需求9：运行时自己排给下一轮循环的命令。pi 1.8.0 的 steer 只入队，队列
    // 只在回合进行中被取用——回合之外到达的引导改作一条新消息时，把 Prompt
    // 排在这里，下一轮循环头部先取它、按 Idle 态原有的 Prompt 路径原样发出
    //（入口账、看门狗、Prompting 状态全部复用，不另写一份发送逻辑）。
    let mut queued_cmd: Option<AcpCommand> = None;
    // 需求9：运行时自己发的 `clear_queue`（改作新消息前的清队）。它的回执里
    // steering 文本不报给界面——那些文本已由运行时改作新消息发出，报了前端
    // 会按「被作废」再重发一遍，就重复了。取消路径的清队不设旗子，回执照旧。
    let mut internal_clear = false;
    // 当前 pending 的 extension_ui_request id 集合（select/input 等待用户响应时）。
    // abort/取消时逐一发 cancelled response 释放 pi 的阻塞，否则 pi 卡在等响应、
    // abort 推进不了。
    // v0.9.8 需求1（生产事故修复）：单槽 → 并发集合。模型在一条助手消息里并行
    // 调用两次 ask_user 时，pi 侧 pendingExtensionRequests（Map）各自挂起等待，
    // hub 若只记最后一个 id，用户作答先到的卡必被误判「陈旧卡」而拒绝提交。
    let mut pending_interaction_ids: std::collections::HashSet<String> =
        std::collections::HashSet::new();
    // v0.8.0 需求1 P-2：待回写的审批型 extension_ui（Delegate 弹窗路径）。
    let mut pending_tool_approvals: std::collections::HashMap<String, PiToolApproval> =
        std::collections::HashMap::new();
    let mut buf: Vec<NormalizedEvent> = Vec::with_capacity(32);
    let mut last_flush = std::time::Instant::now();
    // Track call IDs of interaction tools whose tool_execution_start was
    // suppressed (request_user_input, ask_user, etc.) so their matching
    // tool_execution_end can also be suppressed — preventing orphaned
    // tool_result blocks in the streaming content.
    let mut suppressed_interaction_calls: std::collections::HashSet<String> =
        std::collections::HashSet::new();
    // PhaseDivider arrives during agent_end. Buffer it and inject it as the
    // first content event of the next phase run.
    let mut pending_phase_divider: Option<NormalizedEvent> = None;
    // Pi may run awaited agent_end handlers and queue another core run after the
    // final turn_end, so keep the GUI stream alive until agent_settled.
    let mut pending_turn_complete: Option<NormalizedEvent> = None;
    // v0.10.3 需求2 并入第 7 件：最近一小轮的模型请求出错原文（turn_end stopReason=error 时
    // 记下）——不再重试的收场（agent_end willRetry=false）拿它记日志；正常收场会把它清掉。
    let mut turn_error_message: Option<String> = None;
    // 攒着的那条收场是不是运行时自己合成的中止（取消 / 停旧一轮重发路径补的位），不是 pi 的
    // turn_end（v0.10.2 需求15 批次12）。是：pi 真的 turn_end(aborted) 到了就**替换**它，不先发出去——
    // 不然同一次取消会发出两条收场，指挥台那边只吞得掉第一条，第二条把刚起的新一轮记成「被系统中止」。
    let mut pending_turn_end_synthetic = false;
    // 需求1 A3：进行中的 compact 请求回填通道（响应到达时 resolve IPC）。评审
    // 修复轮 R2：按请求号登记——响应按号路由，不再靠「谁在等就给谁」。
    let mut pending_compacts: std::collections::HashMap<
        u64,
        tokio::sync::oneshot::Sender<Result<serde_json::Value, String>>,
    > = HashMap::new();
    // 需求1 A5（v0.8.0）：fork 会话两段式回填。clone 响应不携带新会话 id，
    // 需再发一次 get_state 取 data.sessionId（clone → get_state → resolve IPC）。
    // 元组第一项标记已进入第二段（等待 get_state 响应）。
    let mut pending_fork: Option<(
        bool,
        tokio::sync::oneshot::Sender<Result<serde_json::Value, String>>,
    )> = None;

    loop {
        // v0.8.0 需求7：每轮头部把回合真值同步到 AcpControl 共享标志——
        // 状态迁移都发生在 select 分支内，此处统一收口，避免逐点翻转移漏。
        // CancelPending 期间旧回合尚未收到 TurnComplete，仍算进行中。
        turn_active.store(!matches!(state, LoopState::Idle), Ordering::Relaxed);
        // 需求9：每轮循环头部先处理运行时自己排的命令，再回去等外面的命令。两个分支产出同一类型的
        // Future（Option<AcpCommand>），经 Box<dyn Future> 抹平。
        // 排下的命令在**这一分支第一次被轮询时**才取走，不是进循环头部时：select! 里别的分支先就绪，
        // 这一分支会被整个丢掉——进头部就取走的命令跟着一起丢。真机上丢过：回合收场把停在引擎队列
        // 里的引导改作新消息排给下一轮，引擎对 clear_queue / get_commands 的应答这时也在往回走，
        // 两个分支同时就绪、随机挑中了输出行，日志里有「改作一条新消息发出」、引擎却从没收到。
        // 没被选中时命令还留在 queued_cmd 里，下一轮接着发。
        // 按引用借、不整体 async move 包住 command_rx.recv()：那会把接收端搬进 Future，Future 随
        // select 分支被丢，等于关掉命令通道。
        let cmd_future: std::pin::Pin<
            Box<dyn std::future::Future<Output = Option<AcpCommand>> + Send + '_>,
        > = Box::pin(std::future::poll_fn(|cx| {
            if let Some(cmd) = queued_cmd.take() {
                return std::task::Poll::Ready(Some(cmd));
            }
            command_rx.poll_recv(cx)
        }));
        let idle_deadline = tokio::time::Instant::now() + IDLE_TIMEOUT;
        // v0.9.5 需求2 测试期：watchdog deadline（绝对时刻，事件到达清零——
        // 非每轮重算，防模型慢时误杀）。
        // 需求4 打包卡事故：buf 非空时把 flush 截止纳入 deadline——静默期
        // 无新行驱动行尾 flush 检查，事件最多滞留一个 flush 间隔即被
        // sleep 分支兜底发出。
        let flush_deadline = if buf.is_empty() {
            None
        } else {
            Some(tokio::time::Instant::from_std(last_flush) + EVENT_FLUSH_INTERVAL)
        };
        let next_deadline = [
            Some(idle_deadline),
            turn_watchdog.map(|(_, deadline)| deadline),
            cancel_settle_at,
            compaction_settle_at,
            flush_deadline,
        ]
        .into_iter()
        .flatten()
        .min()
        .unwrap_or(idle_deadline);

        let exit = tokio::select! {
            cmd = cmd_future => {
                match cmd {
                    Some(AcpCommand::Prompt(prompt)) => {
                        log::info!("Pi RPC loop received Prompt command (state={})", loop_state_name(&state));
                        let PromptPayload {
                            message: msg,
                            user_text,
                            pending_entries,
                        } = prompt;
                        // 用户原文：发送入口带了的用它，没带的就是 message 本身。
                        let user_text_opt = user_text;
                        let user_text = user_text_opt.clone().unwrap_or_else(|| msg.clone());
                        match &mut state {
                            LoopState::Idle => {
                                // 评审修复轮 R2（C1）：扩展命令按用户原文交给
                                // 引擎——命令不进模型，注入后缀对它没有意义，而且
                                // 会让引擎认不出这是命令。引擎空闲时执行扩展命令
                                // 同样由 hub 起一个「回合」：引擎回「已处理」就
                                // 合成回合结束（见响应分支的 handled）。
                                let seq = request_ids.next();
                                let is_extension =
                                    is_extension_command(&extension_commands, &user_text);
                                let outgoing = if is_extension {
                                    user_text.clone()
                                } else {
                                    apply_resolved_session_prompt_injection(
                                        msg,
                                        &session_id,
                                        resolved_session_prompt_injection.as_ref(),
                                    )
                                };
                                // 评审修复轮 R2：先把上一代遗留的落地账了结（按会话
                                // 文件对账，对不上的才落终态）——免得它们抢走这一
                                // 条的落盘回执。
                                finalize_stale_sent_before_turn(&session_id, &pending_entries)
                                    .await;
                                // 交回的身份代表这次发送：没带入口账时是落地时新记
                                // 的那一行。
                                let pending_entries = write_prompt(
                                    &stdin_arc,
                                    seq,
                                    &outgoing,
                                    &session_id,
                                    &agent_id,
                                    &pending_entries,
                                )
                                .await?;
                                log::info!("Pi RPC prompt sent to Pi ({} bytes)", outgoing.len());
                                turn_watchdog = Some((
                                    WatchdogPhase::AwaitResponse,
                                    tokio::time::Instant::now()
                                        + turn_watchdog_window(WatchdogPhase::AwaitResponse),
                                ));
                                turn_prompt =
                                    Some(PromptRecord::new(seq, pending_entries, is_extension));
                                state = LoopState::Prompting;
                                devlog(
                                    "info",
                                    "Prompt 直发 pi（Prompting，AwaitResponse 看门狗武装）",
                                    &session_id,
                                    json!({ "bytes": outgoing.len() }),
                                );
                            }
                            // 评审修复轮 R2（C1）：回合进行中（含停止善中期）收到
                            // 扩展命令——引擎对扩展命令是立即执行的，不起新回合、
                            // 不碰正在跑的那个回合（原生 TUI 里输出过程中发命令
                            // 也是立即执行）。所以直接转发：回合状态不动、不发
                            // 回合结束、不并进缓冲消息；引擎的回执到了只销账。
                            // 非扩展命令落到下面两个分支，行为不变。
                            LoopState::Prompting | LoopState::CancelPending { .. }
                                if is_extension_command(&extension_commands, &user_text) =>
                            {
                                let seq = request_ids.next();
                                let pending_entries = write_prompt(
                                    &stdin_arc,
                                    seq,
                                    &user_text,
                                    &session_id,
                                    &agent_id,
                                    &pending_entries,
                                )
                                .await?;
                                side_prompts.push(PromptRecord::new(seq, pending_entries, true));
                                devlog(
                                    "info",
                                    "回合进行中收到扩展命令：立即转发引擎（不动当前回合）",
                                    &session_id,
                                    json!({ "bytes": user_text.len() }),
                                );
                            }
                            LoopState::Prompting => {
                                // v0.9.5 需求2 测试期（会话 01a0d868 实证）：GUI 仅在
                                // 自认空闲时发新消息（isStreaming 时前端走暂存/引导，不
                                // 发 Prompt），此刻仍 Prompting = 循环视图滞留——settle
                                // 后晚到的 agent_start 把 Idle 翻回 Prompting（无内容的
                                // 生命周期事件），或滞留回合的模型流挂死。原「静默忽略」
                                // = 用户消息丢失 + GUI 永等（turn 2 发「继续」后零事件）。
                                // 改按「停止后重发」语义收口：取消滞留回合（含 pending
                                // extension_ui 释放，abort 打断不了它的等待），本条消息进
                                // pending_prompt，settle 后由 CancelPending 通道送达；pi
                                // 无响应时 cancel watchdog 15s 杀进程兜底。
                                log::warn!(
                                    "Pi RPC prompt in Prompting state — aborting stale turn and resending"
                                );
                                cancel_all_pending_interactions(
                                    &stdin_arc,
                                    &mut pending_interaction_ids,
                                )
                                .await;
                                // v0.10.2 需求15 批次12：攒着的收场属于旧一轮。要是「出错」（模型接口可重试的错，
                                // pi 正在退避重试——旧版 pi 不带 willRetry 时它才会留到现在），直接丢：留着的话
                                // 它会在 pi 下一个 turn_end 时被当成「前一个收场」发出去，落在刚起的新一轮头上，
                                // 指挥台就把这一步记成「失败」——而执行者其实还在跑。真做完了的那种
                                //（Complete / MaxTokens）照旧留给下面「前一个收场」的规矩。
                                if matches!(
                                    pending_turn_complete,
                                    Some(NormalizedEvent::TurnComplete {
                                        reason: TurnEndReason::Error,
                                        ..
                                    })
                                ) {
                                    devlog(
                                        "info",
                                        "停旧一轮重发：攒着的出错收场属于旧一轮，丢弃",
                                        &session_id,
                                        json!({}),
                                    );
                                    pending_turn_complete = None;
                                    pending_turn_end_synthetic = false;
                                }
                                // v0.10.2 需求15 批次02：这一轮是运行时自己停的（不是用户、也不是
                                // 引擎要求的中止）——先给指挥台打「系统停的」标记，再补回合结束；
                                // 标记事件由事件门摘下，不发往界面。
                                buf.push(NormalizedEvent::RuntimeTurnAbort {
                                    reason: "发新话时上一轮还没停下来，系统先把旧的一轮停掉了"
                                        .to_string(),
                                    resent: true,
                                });
                                flush_buf(&emit, &session_id, &mut buf);
                                // v0.10.2 需求15 批次02（02 的 17.4 / E48）：合成的 Aborted 只在
                                // 还没有真收场时补位——上一轮已经 turn_end 收场、只是 settle 没到，
                                // 就不能拿合成的把真实的盖掉（那一轮真做完了）。
                                if pending_turn_complete.is_none() {
                                    pending_turn_complete =
                                        Some(NormalizedEvent::TurnComplete {
                                            reason: TurnEndReason::Aborted,
                                            usage: None,
                                        });
                                    pending_turn_end_synthetic = true;
                                }
                                let _ = send_pi_command(&stdin_arc, &json!({
                                    "type": "clear_queue"
                                })).await;
                                let _ = send_pi_command(&stdin_arc, &json!({
                                    "type": "abort"
                                })).await;
                                // v0.9.5 三轮评审 P1-1：同 GUI 停止路径——进入
                                // CancelPending 解除回合看门狗（互斥，防双闹钟
                                // 竞速时 ack 先检查误报失联并丢弃缓冲消息）。
                                turn_watchdog = None;
                                cancel_settle_at =
                                    Some(tokio::time::Instant::now() + CANCEL_SETTLE_TIMEOUT);
                                state = LoopState::CancelPending {
                                    pending_prompt: Some(PromptPayload {
                                        message: msg,
                                        user_text: user_text_opt,
                                        pending_entries,
                                    }),
                                };
                                devlog(
                                    "warn",
                                    "Prompting 态收到 Prompt：滞留回合取消重发（clear_queue+abort，消息缓冲，15s 收口看门狗）",
                                    &session_id,
                                    json!({}),
                                );
                            }
                            LoopState::CancelPending { pending_prompt } => {
                                log::warn!("Pi RPC prompt buffered: still CancelPending (awaiting agent_settled after abort)");
                                // 三轮评审 C12：已有缓冲消息时拼接保留（\n 分隔）——
                                // 修前静默覆盖丢前一条（编排器路径可触发：取消
                                // 善中期连续派发多条）。拼接送达与 GUI 暂存多条
                                // 合并发送同构。
                                *pending_prompt = Some(match pending_prompt.take() {
                                    Some(prev) => {
                                        devlog(
                                            "warn",
                                            "CancelPending 态已缓冲一条，新消息拼接保留（不覆盖丢弃）",
                                            &session_id,
                                            json!({ "prevBytes": prev.message.len(), "newBytes": msg.len() }),
                                        );
                                        PromptPayload {
                                            message: format!("{}\n{}", prev.message, msg),
                                            // 用户原文同样拼接（扩展命令不走这条缓冲，
                                            // 拼起来的只会是普通消息）。
                                            user_text: prev.user_text.zip(user_text_opt).map(
                                                |(prev_text, text)| format!("{prev_text}\n{text}"),
                                            ),
                                            // 多条缓冲消息拼成一条 prompt 发出：各自的
                                            // 入口账身份一并带上，落地时结算为一条落地账。
                                            pending_entries: [prev.pending_entries, pending_entries].concat(),
                                        }
                                    }
                                    None => PromptPayload {
                                        message: msg,
                                        user_text: user_text_opt,
                                        pending_entries,
                                    },
                                });
                                devlog(
                                    "warn",
                                    "CancelPending 态收到 Prompt：缓冲，settle 后送达",
                                    &session_id,
                                    json!({}),
                                );
                            }
                        }
                        false
                    }
                    Some(AcpCommand::Steer(msg)) => {
                        // Pi RPC native steer: inject text into the current turn.
                        // The agent considers it while continuing — no turn restart.
                        steer_texts.push(msg.clone());
                        // 需求9：pi 1.8.0 的 steer 只把消息放进它自己的队列，而
                        // 队列只在回合进行中被取用（agent-loop 每次 LLM 调用前取
                        // 一次）。此刻 Idle（回合已收场或引擎空着）：发 steer 只会
                        // 让文本永远停在 pi 队列里，没有人起下一轮回答它——不发
                        // steer，把停着的引导改作一条新消息发出（清队 + 排给下一
                        // 轮循环）。前端已在 turn_complete 把这条引导提交成用户消
                        // 息、预建了等回复的流：这轮改发起来的回合就是那条流的收
                        // 尾，引擎的回显也仍按 SteerInjected 交代（登记保留，见
                        // resend_parked_steer）。回合中途的引导照旧注入，一字不变。
                        if matches!(state, LoopState::Idle) {
                            // 改发的是刚到的这一条（前端正等它的回复）：登记里若留着更早的残留
                            //（上一条 prompt 被引擎拒收、没经收场就回到了 Idle），不能让残留把它顶掉。
                            resend_parked_steer(
                                &stdin_arc,
                                &session_id,
                                msg.clone(),
                                &mut steer_texts,
                                &mut resent_steer_in_flight,
                                &mut internal_clear,
                                &mut queued_cmd,
                                &devlog,
                            )
                            .await;
                        } else {
                            send_pi_command(&stdin_arc, &json!({
                                "type": "steer",
                                "message": msg
                            })).await?;
                            log::debug!("Pi RPC steer sent");
                        }
                        false
                    }
                    Some(AcpCommand::SetThinkingLevel(level)) => {
                        // 需求1 A7：Pi 原生 set_thinking_level。Pi 会把请求值
                        // clamp 到当前模型支持的档位并持久化为默认级别，随后广播
                        // thinking_level_changed 事件（归一化后回传生效值）。
                        send_pi_command(&stdin_arc, &json!({
                            "type": "set_thinking_level",
                            "level": level
                        })).await?;
                        log::debug!("Pi RPC set_thinking_level sent: {level}");
                        false
                    }
                    Some(AcpCommand::Compact { instructions, response }) => {
                        // 需求1 A3：手动压缩。Pi 压缩期间排队消息、完成后经
                        // compact 响应回填结果（见 stdout 分支）。
                        // 评审修复轮 R2：同一时刻只放一个压缩过去。此前第二个
                        // 请求直接覆盖第一个的回填通道——第一个调用方拿到「通道
                        // 已关闭」的内部英文报错，而引擎的响应又按到达顺序回给
                        // 等着的那一个，两个调用方各拿到对方的结果。
                        if !pending_compacts.is_empty() {
                            let hint = DUPLICATE_COMPACT_HINT;
                            log::info!("Pi RPC compact rejected: another compaction is in flight");
                            devlog(
                                "info",
                                "压缩请求被拒：已有压缩在进行",
                                &session_id,
                                json!({}),
                            );
                            let _ = response.send(Err(hint.to_string()));
                            false
                        } else {
                            let mut payload = json!({ "type": "compact" });
                            let has_instructions = instructions.is_some();
                            if let Some(instr) = instructions {
                                payload["customInstructions"] = json!(instr);
                            }
                            let seq = request_ids.next();
                            payload["id"] = json!(request_id(REQUEST_ID_COMPACT, seq));
                            send_pi_command(&stdin_arc, &payload).await?;
                            pending_compacts.insert(seq, response);
                            log::info!("Pi RPC compact requested");
                            devlog(
                                "info",
                                "压缩请求已发给引擎（等待引擎的完成、取消或失败）",
                                &session_id,
                                json!({ "custom_instructions": has_instructions }),
                            );
                            false
                        }
                    }
                    Some(AcpCommand::SetAutoCompaction {
                        enabled,
                        threshold_percent,
                    }) => {
                        // 需求1 A3 + v0.8.0 需求9 收尾：自动压缩开关/阈值热推
                        // （fire-and-forget；两字段均可选，只发送出现的字段）。
                        let mut payload = serde_json::Map::new();
                        payload.insert("type".into(), json!("set_auto_compaction"));
                        if let Some(enabled) = enabled {
                            payload.insert("enabled".into(), json!(enabled));
                        }
                        if let Some(threshold) = threshold_percent {
                            payload.insert("thresholdPercent".into(), json!(threshold));
                        }
                        send_pi_command(&stdin_arc, &serde_json::Value::Object(payload)).await?;
                        log::debug!(
                            "Pi RPC set_auto_compaction sent: enabled={enabled:?}, threshold={threshold_percent:?}"
                        );
                        false
                    }
                    Some(AcpCommand::ForkSession { response }) => {
                        // 需求1 A5（v0.8.0）：从当前会话末尾创建分支。Pi 的 clone
                        // 复制整棵会话树到新分支文件并重绑本进程；新会话 id 经随后
                        // 的 get_state 响应回填（见 stdout 分支）。原会话文件保留。
                        // 流式期间禁止（重绑与流式事件竞态）——IPC 层前置校验，
                        // 此处再挡一道。
                        if matches!(state, LoopState::Idle) {
                            send_pi_command(&stdin_arc, &json!({ "type": "clone" })).await?;
                            pending_fork = Some((false, response));
                            log::info!("Pi RPC clone requested for session {}", session_id);
                        } else {
                            let _ = response.send(Err(
                                "会话正在输出，等这一轮结束后再创建分支".to_string(),
                            ));
                        }
                        false
                    }
                    Some(AcpCommand::Cancel) => {
                        // 若有 pending extension_ui（select/input 阻塞等响应），先发 cancelled
                        // response 释放 pi 的 Promise，否则 pi 卡在 await、abort 推进不了
                        //（pi 的 abort 打断 LLM 生成，但打断不了 in-flight extension_ui 等待）。
                        // v0.9.8 需求1：并发交互逐一释放（pi 侧每个挂起请求独立等待）。
                        if !pending_interaction_ids.is_empty() {
                            log::info!(
                                "Pi RPC cancel: sending cancelled extension_ui_response for {} pending id(s)",
                                pending_interaction_ids.len()
                            );
                            cancel_all_pending_interactions(
                                &stdin_arc,
                                &mut pending_interaction_ids,
                            )
                            .await;
                        }
                        match &state {
                            LoopState::Prompting => {
                                // 合成的 Aborted 只在没有真收场时补位：上一轮已经 turn_end
                                // 收场、只是 settle 没到，就保留真实的（那一轮真做完了，
                                // v0.10.2 需求15 批次02，02 的 17.4 / E48）。
                                if pending_turn_complete.is_none() {
                                    pending_turn_complete =
                                        Some(NormalizedEvent::TurnComplete {
                                            reason: TurnEndReason::Aborted,
                                            usage: None,
                                        });
                                    pending_turn_end_synthetic = true;
                                }
                                // v0.9.1 需求3 #1：pi 的 abort 会继续执行残留的排队
                                // 消息（rpc.md），hub 停止语义为「作废」——先清空
                                // 队列再 abort；被清空的文本经 clear_queue 响应回传
                                // GUI 回填输入框（响应分支发 SteerQueueCleared）。
                                let _ = send_pi_command(&stdin_arc, &json!({
                                    "type": "clear_queue"
                                })).await;
                                let _ = send_pi_command(&stdin_arc, &json!({
                                    "type": "abort"
                                })).await;
                                log::info!("Pi RPC cancel sent (clear_queue + abort)");
                                // v0.9.5 三轮评审 P1-1：进入停止善中即解除回合
                                // 看门狗——两看门狗互斥（回合看门狗只武装于
                                // Idle/Prompting 的「等回合推进」，CancelPending 的
                                // 兜底职责归 settle 看门狗），否则停止后误报「pi 未响应」。
                                turn_watchdog = None;
                                cancel_settle_at =
                                    Some(tokio::time::Instant::now() + CANCEL_SETTLE_TIMEOUT);
                                state = LoopState::CancelPending {
                                    pending_prompt: None,
                                };
                            }
                            LoopState::CancelPending { .. } => {
                                // 同上：不覆盖已捕获的真实收场。
                                if pending_turn_complete.is_none() {
                                    pending_turn_complete =
                                        Some(NormalizedEvent::TurnComplete {
                                            reason: TurnEndReason::Aborted,
                                            usage: None,
                                        });
                                    pending_turn_end_synthetic = true;
                                }
                            }
                            LoopState::Idle => {
                                // v0.9.8 需求7 补充轮：Idle 且引擎正在压缩（纯压缩——
                                // 压缩不是回合，hub 状态就是 Idle）→ 停止必须送达
                                // 引擎（pi 的 abort 含取消压缩），随后引擎发
                                // compaction_end(aborted) 收口。此前此分支什么都不
                                // 做：压缩中点「停止」被丢弃，引擎继续压缩到自然
                                // 结束。
                                if in_compaction {
                                    let _ = send_pi_command(&stdin_arc, &json!({
                                        "type": "abort"
                                    }))
                                    .await;
                                    // 评审修复轮 R2：与回合取消的收尾看门狗对称——
                                    // 引擎点了停止却不收尾时，到期限由 hub 收场
                                    // （见 COMPACTION_SETTLE_TIMEOUT）。compaction_end
                                    // 一到即解除，正常取消不会走到期限。
                                    compaction_settle_at = Some(
                                        tokio::time::Instant::now() + compaction_settle_timeout(),
                                    );
                                    log::info!(
                                        "Pi RPC cancel sent during compaction (session {session_id})"
                                    );
                                    devlog(
                                        "info",
                                        "停止：上下文压缩进行中，已向引擎发出取消",
                                        &session_id,
                                        json!({}),
                                    );
                                }
                            }
                        }
                        false
                    }
                    Some(AcpCommand::RespondToInput { id, value, response }) => {
                        // Respond to a Pi extension_ui_request (planning-phase
                        // pause-resume). Pi is blocked waiting for this response.
                        //
                        // v0.9.6 需求8 F1：提交前权威校验——id 既不在 pending
                        // 交互集、也不在审批表中的「陈旧卡」（回合已被终结/进程重拉
                        // 后残留的前端卡）直接报错，不再写 stdin：pi 对未知 id 的
                        // extension_ui_response 静默丢弃（rpc-mode get 未命中即
                        // return），写出去会让 hub 误报 Ok、卡消失而 agent 永远
                        // 收不到——用户观感「提交了没反应」。报错让前端撤卡并提示。
                        // v0.9.8 需求1：单槽改并发集（并行 ask_user 各自挂起）；
                        // 拒绝仅针对本条提交，循环必须继续——此前此处误用
                        // `return Ok(())`，一次陈旧提交会退出整个连接循环、杀掉
                        // 活跃会话进程（生产事故：并行问答卡答第一张 → 误判陈旧
                        // → 会话被杀 → 后续提交全部 No active ACP session）。
                        let is_current = pending_interaction_ids.contains(id.as_str());
                        let is_approval = pending_tool_approvals.contains_key(&id);
                        if !is_current && !is_approval {
                            log::warn!(
                                "Pi RPC respond_to_input stale id={} (pending={:?}) — rejecting",
                                id,
                                pending_interaction_ids
                            );
                            devlog(
                                "error",
                                "交互提交被拒绝：该问题已过期（回合已结束或会话重启）——卡片将自动撤除",
                                &session_id,
                                json!({ "stale_id": id }),
                            );
                            let _ = response.send(Err(format!(
                                "{ERR_INTERACTION_STALE} 该交互已过期（回合已结束或会话重启），请重新触发提问"
                            )));
                            false
                        } else {
                            let result = send_pi_command(&stdin_arc, &json!({
                                "type": "extension_ui_response",
                                "id": id,
                                "value": value
                            })).await;
                            match &result {
                                Ok(()) => log::debug!("Pi RPC extension_ui_response sent for id={}", id),
                                Err(error) => log::error!(
                                    "Pi RPC extension_ui_response write failed for id={}: {error}",
                                    id
                                ),
                            }
                            // Only the matching response resolves the tracked request.
                            pending_interaction_ids.remove(&id);
                            // Report the write-back outcome (R6: authoritative delivery).
                            let _ = response.send(result);
                            false
                        }
                    }
                    Some(AcpCommand::ResolvePermission { request_id, approved, response }) => {
                        // v0.8.0 需求1 P-2：审批型 extension_ui 的用户裁决回写
                        // （此前 Pi 无审批通道，此分支恒报错）。
                        let result = match pending_tool_approvals.remove(&request_id) {
                            Some(_approval) => {
                                let _ = send_pi_command(
                                    &stdin_arc,
                                    &json!({
                                        "type": "extension_ui_response",
                                        "id": request_id,
                                        "confirmed": approved
                                    }),
                                )
                                .await;
                                log::info!(
                                    "Pi tool approval resolved: approved={approved} (session {session_id})"
                                );
                                Ok(())
                            }
                            None => Err(format!(
                                "No pending Pi tool approval for request {request_id}"
                            )),
                        };
                        let _ = response.send(result);
                        false
                    }
                    Some(AcpCommand::Shutdown) => {
                        log::info!("Pi RPC shutdown requested for session {}", session_id);
                        true
                    }
                    None => {
                        log::info!("Pi RPC command channel closed for session {}", session_id);
                        true
                    }
                }
            }
            // 先交还等命令清单期间替主循环收下的行，再读通道（保持先后）。
            line = next_line(&mut stdout_rx, &mut held_lines) => {
                match line {
                    Some(line) => {
                        if line.trim().is_empty() { continue; }
                        let msg: serde_json::Value = match serde_json::from_str(&line) {
                            Ok(v) => v,
                            Err(_) => continue,
                        };

                        // Handle RPC responses
                        if let Some(cmd) = msg.get("type").and_then(|v| v.as_str()) {
                            if cmd == "response" {
                                let response_cmd = msg.get("command").and_then(|v| v.as_str()).unwrap_or_default();
                                let success = msg.get("success").and_then(|v| v.as_bool()).unwrap_or(false);
                                // 评审修复轮 R2：引擎原样回带的请求号（按号认回执）。
                                let response_id = msg.get("id").and_then(|v| v.as_str());
                                let disposition = msg
                                    .get("data")
                                    .and_then(|d| d.get("disposition"))
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("");

                                // 评审修复轮 R2（C1）：引擎回「这条消息已被扩展命令
                                // 处理」——不起回合、不落用户消息。此前 hub 只把它
                                // 当成「解除看门狗」，状态机停在「回合进行中」，会话
                                // 从此一直「处理中」，点停止也救不回来（发版前评审
                                // P0）。现在 hub 起的这个回合到此为止：按身份销账 →
                                // 合成回合结束 → 回空闲。回合进行中转发的扩展命令
                                // 不拥有回合：只销账，不动正在跑的回合。
                                if success && response_cmd == "prompt" && disposition == "handled" {
                                    let seq = request_seq(response_id, REQUEST_ID_PROMPT);
                                    let (record, owns_turn) =
                                        take_prompt_record(seq, &mut turn_prompt, &mut side_prompts);
                                    if let Some(record) = record {
                                        crate::pending_messages::ack_handled(&record.entries);
                                        // hub 为这条消息起的回合还没收口，才需要 hub
                                        // 来收。命令处理器里自己又跑了一轮的扩展
                                        // 命令，那一轮收口时回合已经结束，这里只销账。
                                        if owns_turn && !matches!(state, LoopState::Idle) {
                                            turn_watchdog = None;
                                            cancel_settle_at = None;
                                            pending_turn_complete = None;
                                            pending_turn_end_synthetic = false;
                                            // 停止善中期才到的「已处理」：缓冲着的
                                            // 后继消息照常送出（同回合收口）。
                                            let buffered = match std::mem::replace(
                                                &mut state,
                                                LoopState::Idle,
                                            ) {
                                                LoopState::CancelPending { pending_prompt } => {
                                                    pending_prompt
                                                }
                                                _ => None,
                                            };
                                            buf.push(NormalizedEvent::TurnComplete {
                                                reason: TurnEndReason::Handled,
                                                usage: None,
                                            });
                                            flush_buf(&emit, &session_id, &mut buf);
                                            last_flush = std::time::Instant::now();
                                            if let Some(payload) = buffered {
                                                let seq = request_ids.next();
                                                resend_buffered_prompt(
                                                    &stdin_arc,
                                                    payload,
                                                    seq,
                                                    &session_id,
                                                    &agent_id,
                                                    resolved_session_prompt_injection.as_ref(),
                                                    &mut turn_watchdog,
                                                    &mut turn_prompt,
                                                )
                                                .await?;
                                                state = LoopState::Prompting;
                                            }
                                        }
                                        devlog(
                                            "info",
                                            if owns_turn {
                                                "扩展命令已由引擎处理（不起回合、不落用户消息）：合成回合结束，回 Idle"
                                            } else {
                                                "回合进行中转发的扩展命令已由引擎处理（不动当前回合）"
                                            },
                                            &session_id,
                                            json!({}),
                                        );
                                        continue;
                                    }
                                }

                                // v0.9.6 需求6 F2：response 不再「到达即解除」——
                                // pi 的 prompt response success 只代表 preflight
                                // 「started」（回合真正启动之前：压缩预检/
                                // before_agent_start/LLM 首请求均在其后），解除即
                                // 留下「永停 Prompting」盲区。按语义分流：
                                // - prompt+started → AwaitTurnStart 紧凑窗（盯「受理
                                //   后未开工」，started→首个回合事件无 I/O）
                                // - prompt+queued（pi 原生排队，hub 当前策略不触发）
                                //   → 挂 InTurn 窗（等当前回合事件流）
                                // - steer/follow_up（注入当前回合不起新回合）→ 仅刷新
                                // - 失败（Error+TurnComplete 已终结名单）→ 解除
                                // - handled：上方已处理并 continue
                                if success && response_cmd == "prompt" {
                                    turn_watchdog = match disposition {
                                        "started" => Some((
                                            WatchdogPhase::AwaitTurnStart,
                                            tokio::time::Instant::now()
                                                + turn_watchdog_window(WatchdogPhase::AwaitTurnStart),
                                        )),
                                        // queued：pi 原生排队（合流进当前回合）——
                                        // pi 语义保证回合事件流会继续，信任 pi 不设
                                        // 看门狗（v0.9.6 需求9 哲学修正，原 InTurn）。
                                        "queued" => None,
                                        _ => None, // n/a：无回合将启动
                                    };
                                } else if success
                                    && (response_cmd == "steer" || response_cmd == "follow_up")
                                {
                                    if let Some((phase, _)) = turn_watchdog {
                                        turn_watchdog = Some((
                                            phase,
                                            tokio::time::Instant::now()
                                                + turn_watchdog_window(phase),
                                        ));
                                    }
                                } else {
                                    turn_watchdog = None;
                                }

                                match response_cmd {
                                    "prompt" | "steer" | "follow_up" => {
                                        if success {
                                            // Prompt accepted, events will follow
                                            log::info!("Pi RPC response for {}: success=true", response_cmd);
                                            // 需求11 追加三 C：disposition 解析已上移至
                                            // 看门狗分流处（v0.9.6 F2）；此处仅保留可观测日志。
                                            if response_cmd == "prompt" {
                                                devlog(
                                                    "info",
                                                    "pi 受理 prompt（response success，等待回合启动）",
                                                    &session_id,
                                                    json!({
                                                        "disposition": if disposition.is_empty() { "n/a" } else { disposition },
                                                        "watchdog": match turn_watchdog {
                                                            Some((WatchdogPhase::AwaitTurnStart, _)) => "AwaitTurnStart",
                                                            Some((WatchdogPhase::AwaitResponse, _)) => "AwaitResponse",
                                                            None => "disarmed",
                                                        },
                                                    }),
                                                );
                                            }
                                        } else {
                                            log::error!("Pi RPC response for {}: success=false", response_cmd);
                                            let err_msg = msg
                                                .get("error")
                                                .and_then(|v| v.as_str())
                                                .unwrap_or("Unknown prompt error");
                                            let failed_seq = request_seq(response_id, REQUEST_ID_PROMPT);

                                            // 评审修复轮 R3（P2-10）：引擎不回带请求号，
                                            // 而当前回合的发送与转发出去的命令都在等回
                                            // 执——这条失败认不出属于谁，不猜：只报一条
                                            // 可恢复错误，不动回合、不动账。此前按「先
                                            // 认当前回合的那一次」落笔，会把正在跑的回
                                            // 合记成失败。
                                            if unattributable_failure(failed_seq, &turn_prompt, &side_prompts) {
                                                log::warn!(
                                                    "Pi RPC prompt rejected without a request id while a turn and a forwarded command are both in flight; not guessing which one failed: {err_msg}"
                                                );
                                                buf.push(NormalizedEvent::Error {
                                                    message: engine_error_message(err_msg),
                                                    recoverable: true,
                                                });
                                                flush_buf(&emit, &session_id, &mut buf);
                                                last_flush = std::time::Instant::now();
                                                continue;
                                            }

                                            // 评审修复轮 R2（C1）：回合进行中转发的扩展
                                            // 命令失败——它不拥有回合。只报一条可恢复
                                            // 错误，不动正在跑的回合；这笔账确定未送达。
                                            if let Some(index) =
                                                side_prompt_index(failed_seq, &turn_prompt, &side_prompts)
                                            {
                                                let record = side_prompts.remove(index);
                                                crate::pending_messages::mark_unsent(&record.entries);
                                                log::warn!(
                                                    "Pi RPC side-forwarded prompt rejected (seq={}): {err_msg}",
                                                    record.seq
                                                );
                                                buf.push(NormalizedEvent::Error {
                                                    message: engine_error_message(err_msg),
                                                    recoverable: true,
                                                });
                                                flush_buf(&emit, &session_id, &mut buf);
                                                last_flush = std::time::Instant::now();
                                                continue;
                                            }

                                            // 评审修复轮 R2（C2）：这次发送被引擎拒收——
                                            // 确定未送达，落成终态。不然它会一直占着
                                            // 「等回执」的位置，把下一条发送成功的回执
                                            // 抢走。
                                            if failed_seq.map_or(true, |seq| {
                                                turn_prompt.as_ref().is_some_and(|record| record.seq == seq)
                                            }) {
                                                if let Some(record) = turn_prompt.take() {
                                                    crate::pending_messages::mark_unsent(&record.entries);
                                                }
                                            }

                                            // v0.9.6 需求9 F3：already processing 对账——
                                            // 该错误说明 hub 状态机与 pi 实际态失同步
                                            //（hub 以为空闲直发，pi 回合仍在跑）。此前
                                            // 仅把 pi 的英文错误透传给用户且不做任何恢
                                            // 复——pi 一直 busy 则每次发送都报错。现识别
                                            // 后自动 abort pi（真取消滞留回合）转
                                            // CancelPending 收口，提示用户重发即可成功。
                                            if err_msg.contains("already processing") {
                                                log::warn!(
                                                    "Pi RPC prompt rejected (already processing) — state desync detected, aborting stale turn (session {session_id})"
                                                );
                                                devlog(
                                                    "error",
                                                    "检测到状态失同步（智能体仍在执行上一任务）：已自动取消滞留回合，请重新发送本条消息",
                                                    &session_id,
                                                    json!({ "pi_error": err_msg }),
                                                );
                                                buf.push(NormalizedEvent::Error {
                                                    message: "智能体仍在执行上一任务（状态失同步），已自动取消滞留回合——请重新发送这条消息。".to_string(),
                                                    recoverable: true,
                                                });
                                                // v0.10.2 需求15 批次02：同上——运行时自己停的，
                                                // 给指挥台打「系统停的」标记（事件门摘下，不发界面）。
                                                buf.push(NormalizedEvent::RuntimeTurnAbort {
                                                    reason: "智能体仍在执行上一任务，系统把滞留的那一轮停掉了"
                                                        .to_string(),
                                                    resent: false,
                                                });
                                                buf.push(NormalizedEvent::TurnComplete {
                                                    reason: TurnEndReason::Aborted,
                                                    usage: None,
                                                });
                                                flush_buf(&emit, &session_id, &mut buf);
                                                let _ = send_pi_command(&stdin_arc, &json!({
                                                    "type": "clear_queue"
                                                })).await;
                                                let _ = send_pi_command(&stdin_arc, &json!({
                                                    "type": "abort"
                                                })).await;
                                                pending_turn_complete = None;
                                                pending_turn_end_synthetic = false;
                                                turn_watchdog = None;
                                                state = LoopState::CancelPending { pending_prompt: None };
                                                cancel_settle_at =
                                                    Some(tokio::time::Instant::now() + CANCEL_SETTLE_TIMEOUT);
                                                continue;
                                            }

                                            // 评审修复轮 R2：引擎的英文原话不直接上屏
                                            //（需求15 F1 同类）——已知错误换成中文，
                                            // 原话已在上方 log::error 留痕。
                                            buf.push(NormalizedEvent::Error {
                                                message: engine_error_message(err_msg),
                                                recoverable: false,
                                            });
                                            buf.push(NormalizedEvent::TurnComplete {
                                                reason: TurnEndReason::Error,
                                                usage: None,
                                            });
                                            flush_buf(&emit, &session_id, &mut buf);

                                            // v0.9.5 收口质量审查 P1：失败响应本身已
                                            // 终结名单（Error+TurnComplete 已发）——若此
                                            // 刻仍在取消收尾中（CancelPending），settle 看
                                            // 门狗与预备 Aborted 终结者均被本分支取代：
                                            // 解除闹钟（防 15s 后误杀重发中的新回合）、
                                            // 丢弃预备终结者（防迟到 agent_settled 对新一
                                            // 轮补发陈旧 Aborted）。
                                            if matches!(state, LoopState::CancelPending { .. }) {
                                                cancel_settle_at = None;
                                                pending_turn_complete = None;
                                                pending_turn_end_synthetic = false;
                                            }
                                            state = LoopState::Idle;
                                            // v0.9.5 三轮评审 P1-1：失败已终结名单
                                            // （Error+TurnComplete 已发），跳过下方通用
                                            // !success 检查——否则同一失败报两次错。
                                            continue;
                                        }
                                    }
                                    "abort" => {
                                        log::info!("Pi RPC abort acknowledged");
                                        // session.abort() responds after awaited agent_end
                                        // handlers and emits agent_settled, which owns final
                                        // completion and the local Idle transition.
                                        continue;
                                    }
                                    "clear_queue" => {
                                        // v0.9.1 需求3 #1：停止前清队的响应——
                                        // 排队文本回传 GUI；空队列不发事件（无排队
                                        // 消息的停止零噪声）。v0.9.4 需求7：分组回传
                                        // ——steering（用户引导）与 followUp（普通
                                        // 排队）分开，前端对 steering 自动重发、
                                        // followUp 回填输入框。
                                        // 需求9：旗子先放下来——它只描述这一笔回执，
                                        // 失败响应也不能让下一笔清队（取消路径）被
                                        // 误吞。内部清队的回执：steering 不报给界面
                                        //（已由运行时改作新消息发出；报了前端会按
                                        // 「被作废」再重发一遍，就重复了），followUp
                                        // 照旧报；空的不发事件（与下方一致）。
                                        let was_internal_clear = internal_clear;
                                        internal_clear = false;
                                        if success {
                                            let collect = |key: &str| -> Vec<String> {
                                                let mut out: Vec<String> = Vec::new();
                                                if let Some(arr) = msg
                                                    .get("data")
                                                    .and_then(|d| d.get(key))
                                                    .and_then(|v| v.as_array())
                                                {
                                                    for item in arr {
                                                        if let Some(text) = item.as_str() {
                                                            if !text.trim().is_empty() {
                                                                out.push(text.to_string());
                                                            }
                                                        }
                                                    }
                                                }
                                                out
                                            };
                                            let steering = collect("steering");
                                            let follow_ups = collect("followUp");
                                            if was_internal_clear {
                                                if !follow_ups.is_empty() {
                                                    log::info!(
                                                        "Pi RPC internal clear_queue: {} 条 followUp 回传（steering {} 条已由运行时改作新消息，不报界面）",
                                                        follow_ups.len(),
                                                        steering.len()
                                                    );
                                                    buf.push(NormalizedEvent::SteerQueueCleared {
                                                        texts: Vec::new(),
                                                        follow_up_texts: follow_ups,
                                                    });
                                                    flush_buf(&emit, &session_id, &mut buf);
                                                }
                                                continue;
                                            }
                                            // texts 保持「全部被清文本」语义（先
                                            // steering 后 followUp，与旧合并序一致）。
                                            let mut texts = steering.clone();
                                            texts.extend(follow_ups.iter().cloned());
                                            if !texts.is_empty() {
                                                log::info!(
                                                    "Pi RPC clear_queue: {} 条排队消息回传（steering {} / followUp {}）",
                                                    texts.len(),
                                                    steering.len(),
                                                    follow_ups.len()
                                                );
                                                buf.push(NormalizedEvent::SteerQueueCleared {
                                                    texts,
                                                    follow_up_texts: follow_ups,
                                                });
                                                flush_buf(&emit, &session_id, &mut buf);
                                            }
                                        }
                                        continue;
                                    }
                                    "compact" => {
                                        // 需求1 A3：压缩完成/失败——回填 IPC（不进
                                        // 通用 error 分支，避免误发 TurnComplete）。
                                        // v0.9.8 需求7 补充轮：用户点停止取消的压缩
                                        // 不是失败——按「已取消」正常返回（引擎的
                                        // compact 响应不带这个区分，取紧邻其前的
                                        // compaction_end 事件里的 aborted）。
                                        // 评审修复轮 R2：按请求号找到这一次压缩的
                                        // 回填通道。引擎回带了 hub 的请求号就只认这一个
                                        // ——对不上在等的请求（过期、乱到的响应）一律
                                        // 丢弃，不能回给别的调用方。只有引擎没回带
                                        // 请求号时才退回「在等的那一个」（同一时刻至多
                                        // 一个，见 Compact 分支）。
                                        let echoed = response_id
                                            .is_some_and(|id| id.starts_with(REQUEST_ID_COMPACT));
                                        let key = if echoed {
                                            request_seq(response_id, REQUEST_ID_COMPACT)
                                                .filter(|seq| pending_compacts.contains_key(seq))
                                        } else {
                                            pending_compacts.keys().next().copied()
                                        };
                                        if let Some(tx) = key.and_then(|key| pending_compacts.remove(&key)) {
                                            let result = if success {
                                                Ok(msg
                                                    .get("data")
                                                    .cloned()
                                                    .unwrap_or(serde_json::Value::Null))
                                            } else if compaction_aborted {
                                                Ok(serde_json::json!({ "cancelled": true }))
                                            } else {
                                                let raw = msg
                                                    .get("error")
                                                    .and_then(|v| v.as_str())
                                                    .unwrap_or("compaction failed");
                                                Err(engine_error_message(raw))
                                            };
                                            let _ = tx.send(result);
                                        }
                                        continue;
                                    }
                                    // 评审修复轮 R2（C1）：扩展命令清单——握手后取
                                    // 一次、每回合结束刷新。成功就换上新的集合；失败
                                    // 或引擎不认这条命令时保留上一次的集合，不向界面
                                    // 发错误（它不是用户发起的操作）。
                                    "get_commands" => {
                                        match extension_command_names(&msg) {
                                            Some(names) => extension_commands = names,
                                            None => log::debug!(
                                                "Pi RPC get_commands response unusable (success={success})"
                                            ),
                                        }
                                        continue;
                                    }
                                    "clone" => {
                                        // 需求1 A5（v0.8.0）：clone 完成/失败。成功后
                                        // 进程已重绑到分支会话，再发 get_state 取新
                                        // 会话 id（不进通用 error 分支）。
                                        if let Some((_, tx)) = pending_fork.take() {
                                            if success {
                                                send_pi_command(
                                                    &stdin_arc,
                                                    &json!({"type": "get_state"}),
                                                )
                                                .await?;
                                                pending_fork = Some((true, tx));
                                                log::info!("Pi RPC clone succeeded, resolving branch session id");
                                            } else {
                                                let raw = msg
                                                    .get("error")
                                                    .and_then(|v| v.as_str())
                                                    .unwrap_or("fork failed");
                                                let _ = tx.send(Err(engine_error_message(raw)));
                                            }
                                        }
                                        continue;
                                    }
                                    "get_state" => {
                                        // 需求1 A5（v0.8.0）：fork 第二段——clone 后的
                                        // get_state 响应携带分支会话 id。进程重绑后，
                                        // 后续事件 envelope 全部切换为新 id。
                                        if let Some((_, tx)) = pending_fork.take() {
                                            let branch_id = msg
                                                .get("data")
                                                .and_then(|d| d.get("sessionId"))
                                                .and_then(|v| v.as_str());
                                            match branch_id {
                                                Some(new_id) => {
                                                    // v0.9.5 收口质量审查 P2：fork 重绑与
                                                    // resolve 同为会话 id 变更点——挂起哨兵
                                                    // 应答键随迁（与四轮 resolve 路径对称，
                                                    // 防退出清扫恒 miss、只能等 256 达限兜底）。
                                                    if session_id != new_id {
                                                        migrate_auto_answer_key(&session_id, new_id);
                                                    }
                                                    session_id = new_id.to_string();
                                                    // 换了一场会话：四类提示的判定状态也从新会话的文件接上
                                                    //（经适配器契约拿 + 阻塞线程池，同开播前那一步）
                                                    notice_judger = spawn_notice_judger(&notice_source, new_id).await;
                                                    {
                                                        let mut guard = acp_session_id
                                                            .lock()
                                                            .unwrap_or_else(|e| e.into_inner());
                                                        *guard = Some(new_id.to_string());
                                                    }
                                                    log::info!(
                                                        "Pi RPC forked session; process rebound to {}",
                                                        new_id
                                                    );
                                                    let _ = tx.send(Ok(json!({
                                                        "new_session_id": new_id
                                                    })));
                                                }
                                                None => {
                                                    let _ = tx.send(Err(
                                                        "分支创建成功，但没有拿到新会话的编号——请重新打开会话"
                                                            .to_string(),
                                                    ));
                                                }
                                            }
                                            continue;
                                        }
                                        // 非 fork 期间的 get_state 响应：落入通用处理
                                        //（与原先 `_` 分支行为一致）。
                                    }
                                    _ => {
                                        // Other responses (set_model, etc.) - ignore
                                    }
                                }

                                // Check for error responses
                                if !success {
                                    let error_msg = msg.get("error").and_then(|v| v.as_str()).unwrap_or("Unknown Pi RPC error");
                                    log::warn!("Pi RPC error response for {}: {}", response_cmd, error_msg);
                                    buf.push(NormalizedEvent::Error {
                                        message: engine_error_message(error_msg),
                                        recoverable: false,
                                    });
                                    buf.push(NormalizedEvent::TurnComplete {
                                        reason: TurnEndReason::Error,
                                        usage: None,
                                    });
                                    flush_buf(&emit, &session_id, &mut buf);
                                    // v0.9.5 收口质量审查 P1：与上方 prompt 失败分支
                                    // 同款——失败响应已终结名单，取消收尾的 settle 看门
                                    // 狗与预备 Aborted 终结者同步解除/丢弃。
                                    if matches!(state, LoopState::CancelPending { .. }) {
                                        cancel_settle_at = None;
                                        pending_turn_complete = None;
                                        pending_turn_end_synthetic = false;
                                    }
                                    state = LoopState::Idle;
                                    continue;
                                }

                                // Periodic flush
                                if buf.len() >= 32
                                    || last_flush.elapsed() >= EVENT_FLUSH_INTERVAL
                                {
                                    flush_buf(&emit, &session_id, &mut buf);
                                    last_flush = std::time::Instant::now();
                                }
                                continue;
                            }
                        }

                        // Handle extension_ui_request (Pi planning-phase pause-resume).
                        // Pi emits this when the LLM calls a tool that triggers
                        // extension_ui (e.g., request_user_input). The Hub converts
                        // it to an InteractionRequest; the user responds via
                        // AcpCommand::RespondToInput → extension_ui_response.
                        if msg.get("type").and_then(|v| v.as_str()) == Some("extension_ui_request") {
                            // ── hub_invoke 桥接（Phase 2）：扩展通过 select 编码调 Hub 后端命令 ──
                            // Pi 扩展 API 无通用 invoke，复用 select 通道：
                            // title 以 "\x00hub_invoke:" 开头时，Hub 直接执行命令并响应，不经过前端。
                            let method = msg.get("method").and_then(|v| v.as_str()).unwrap_or("");
                            let title = msg.get("title").and_then(|v| v.as_str()).unwrap_or("");

                            // ── v0.8.0 需求1 P-2：审批型 confirm（jishu-tool-approval
                            // 扩展）→ 策略链。Allow/Deny 由路由直接回写引擎；Delegate
                            // 转标准 ApprovalRequest 走前端审批弹窗（复用
                            // resolve_chat_permission 回写路径）。评审修复轮 R2 自循环体
                            // 纯移出到 approval.rs，循环里只留这一处调用。
                            if method == "confirm" && title.starts_with("[jishu-tool-approval") {
                                if let Some(approval) = route_tool_approval(
                                    &stdin_arc,
                                    &msg,
                                    &agent_id,
                                    &project_path,
                                    &session_id,
                                    &mut pending_tool_approvals,
                                )
                                .await
                                {
                                    buf.push(approval);
                                    flush_buf(&emit, &session_id, &mut buf);
                                    last_flush = std::time::Instant::now();
                                }
                                continue;
                            }

                            // hub_invoke 桥接：扩展经 select 通道编码调用 hub 后端
                            // 命令，hub 直接执行并把结果写回引擎（不经过前端）。分发与
                            // 回写都在 hub_invoke.rs（评审修复轮 R2 自循环体纯移出）。
                            if method == "select" && title.starts_with("\x00hub_invoke:") {
                                answer_hub_invoke(&stdin_arc, title, &msg).await;
                                continue;
                            }

                            log::info!(
                                "[tool-visibility] extension_ui_request method={} id={}",
                                msg.get("method").and_then(|v| v.as_str()).unwrap_or("?"),
                                msg.get("id").and_then(|v| v.as_str()).unwrap_or("?"),
                            );
                            // v0.9.5 需求5 测试期 T1：rpiv-ask 哨兵行适配——select
                            // 末项为 "N. Type something." 时剥离（自定义入口收敛
                            // 到 hub 卡片自带「其他」），登记 request_id→哨兵原文
                            //（respond_chat_interaction 应答改写用）。
                            // T1 + T5：先做 select 哨兵剥离与 input 多选题还原
                            //（多选题还原把 method 改写为 multiSelect，须在下方
                            // 哨兵追问自动应答的 input 判定之前）。
                            let msg = rewrite_multiselect_input(strip_sentinel_option(msg));
                            // T1：哨兵追问的 input 到达且本会话挂有自动应答文本
                            // → 幕后直接回填，不转发前端（用户一次输入直接生效，
                            // 扩展收到合法的「哨兵→input 文本」两步协议）。
                            if msg.get("method").and_then(|v| v.as_str()) == Some("input") {
                                let auto_answer = take_interaction_auto_answer(&session_id);
                                if let Some(text) = auto_answer {
                                    let id = msg.get("id").and_then(|v| v.as_str()).unwrap_or("");
                                    log::info!(
                                        "[pi-ext] sentinel follow-up auto-answered (session {session_id}, id {id})"
                                    );
                                    let _ = send_pi_command(
                                        &stdin_arc,
                                        &json!({
                                            "type": "extension_ui_response",
                                            "id": id,
                                            "value": text
                                        }),
                                    )
                                    .await;
                                    continue;
                                }
                            }
                            if let Some(event) = convert_extension_ui_request(&msg) {
                                // Track only requests that actually wait for a response.
                                if matches!(event, NormalizedEvent::InteractionRequest { .. }) {
                                    if let Some(id) = msg.get("id").and_then(|v| v.as_str()) {
                                        pending_interaction_ids.insert(id.to_string());
                                        // v0.9.6 需求8 F3：交互到达即刷新回合看门狗——
                                        // 用户思考/作答时间本应无界，UI 请求分支在
                                        // 统一刷新点之前 continue，问题挂起 >InTurn 窗
                                        // 曾被看门狗误杀（合成 Aborted→Idle→600s 后进程
                                        // 回收→提交必报 No active ACP session）。
                                        if let Some((phase, deadline)) = turn_watchdog.as_mut() {
                                            let next = tokio::time::Instant::now()
                                                + turn_watchdog_window(*phase);
                                            if next > *deadline {
                                                *deadline = next;
                                            }
                                        }
                                    }
                                }
                                // PhaseDivider arrives during agent_end and belongs at
                                // the beginning of the next phase run.
                                if matches!(event, NormalizedEvent::PhaseDivider { .. }) {
                                    pending_phase_divider = Some(event);
                                } else {
                                    buf.push(event);
                                    flush_buf(&emit, &session_id, &mut buf);
                                    last_flush = std::time::Instant::now();
                                }
                            }
                            continue;
                        }

                        // Handle AgentEvent objects.
                        let event_type = msg
                            .get("type")
                            .and_then(|v| v.as_str())
                            .unwrap_or_default();
                        let events = normalize_pi_agent_event(&msg, context_window, &mut steer_texts);
                        // v0.10.3 需求2 并入第 7 件：这一小轮以模型错误收场的话记住错误原文——
                        // 下面的日志点（自动重试 / 不再重试）要用；正常收场在这里一并清掉。
                        if event_type == "turn_end" {
                            turn_error_message = model_turn_error_message(&events, &msg);
                        }
                        // 助手消息开始时报的渠道 / 模型记在这个进程的句柄上：页面来晚了、接上进行中的
                        // 回合时据此告诉它会话头该写哪个模型（chat_turn_model）。
                        for event in &events {
                            if let NormalizedEvent::ReplyModel { provider, model } = event {
                                *reply_model
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner()) =
                                    Some((provider.clone(), model.clone()));
                            }
                        }
                        // v0.10.1 需求1 D11 甲：四类提示（缓存未命中 / 推理丢失跟在助手回复后，压缩花费
                        // 跟在分隔线后，保温花费随保温条目到）。判定照引擎的规则在适配器契约后面算
                        //（评审 R1-14：运行时不引用适配器模块），和重开会话时读会话文件是同一段；
                        // 开关开着的才发（有提示才去读设置）。
                        let events = match notice_judger.as_mut() {
                            Some(judger) => {
                                let notices = judger.observe_event(event_type, &msg);
                                if notices.is_empty() {
                                    events
                                } else {
                                    let switches = notice_source
                                        .as_ref()
                                        .map(|source| source.switches_now())
                                        .unwrap_or_default();
                                    with_notice_events(events, notices, switches)
                                }
                            }
                            None => events,
                        };

                        // 需求9：改发引导的回显被认领（SteerInjected）——在途标记
                        // 就地了结：交付已确认，收口不再退役登记。若同文的新引导
                        // 恰在其间入队，登记留给它（收口照常改发那条）。
                        if let Some(resent) = resent_steer_in_flight.as_deref() {
                            if events.iter().any(|event| {
                                matches!(event, NormalizedEvent::SteerInjected { content } if content == resent)
                            }) {
                                resent_steer_in_flight = None;
                            }
                        }

                        // v0.8.0 需求10：回合用量按【分段】入 SQLite（记录类
                        // 数据优先 SQLite 的开发原则）。pi 的 turn_end 每个生成
                        // 分段都携带 usage——工具循环的中间段以 toolUse 停止、
                        // 不发 TurnComplete，按 TurnComplete 记账会漏掉这些分段
                        // 的生成量（长文分段写文件场景尤甚），故在分段级记账；
                        // 同时按消息内容块归因（思考/文本/内置工具/MCP/工具结果，
                        // 估算口径见 usage_store）。
                        // v0.10.1 需求1 C-2：保温（cache_warm）用量另外记一类，不并进
                        // 回合分段——回合成本、分段数都不含它。哪类事件记哪本账
                        // 在 book_pi_usage 里（能单测）；这里只管落到 SQLite。
                        book_pi_usage(event_type, &msg, context_window, |booking| match booking {
                            UsageBooking::Segment(seg) => {
                                crate::usage_store::record_segment(&agent_id, &session_id, &seg)
                            }
                            // 保温带上条目 id 落账（评审 B2-5）：同一个条目重放进来撞唯一索引，
                            // 一个事件最多记一笔。
                            UsageBooking::Warm(warm) => crate::usage_store::record_warm_with_entry_id(
                                &agent_id,
                                &session_id,
                                &warm,
                                warm.entry_id.as_deref(),
                            ),
                        });

                        // v0.9.6 需求6 F3：pi 在 message_end(role=user) 时把用户
                        // 消息 append 落盘（agent-session appendMessage）——这是
                        // 「消息真实落盘」的权威信号，据此销掉 hub 侧的落地账。
                        // 评审修复轮 R2（C2）：按顺序销最早一笔，不比文本——
                        // 技能命令、提示模板展开后才落盘，回执文本与发送文本
                        // 本就不同（见 pending_messages::ack_persisted）。
                        // 评审修复轮 R3（P2-12）：回执到过这件事记在这次发送
                        // 上——销账没落库时，回合收口据此再销一次而不是落终态。
                        if event_type == "message_end"
                            && msg
                                .get("message")
                                .and_then(|m| m.get("role"))
                                .and_then(|v| v.as_str())
                                == Some("user")
                        {
                            let settled = crate::pending_messages::ack_persisted(&session_id);
                            if let Some(record) = turn_prompt.as_mut() {
                                record.receipt_arrived(settled);
                            }
                        }

                        // v0.8.0 需求10：压缩事件入 usage_compaction 表（压缩
                        // 前后规模 + firstKeptEntryId 数据定位 + 摘要调用开销
                        // 并入总量），为后续会话索引等能力提供数据支撑。
                        if event_type == "compaction_end" {
                            crate::usage_store::record_compaction(
                                &agent_id,
                                &session_id,
                                &pi_compaction_record(&msg),
                            );
                        }

                        // v0.9.6 需求6 F2：任何 pi 事件到达 = pi 活着——刷新回合
                        // 看门狗（按相位重算窗口，不再「到达即解除」）；compaction
                        // 括号事件切换宽窄窗；回合生命周期事件把相位升到 InTurn。
                        // v0.9.8 需求7 补充轮：两个事件进日志中心作取证锚点——压缩
                        // 何时开始 / 结束、是否被取消，此前只有引擎事件到达而日志
                        // 中心无从对表。
                        match event_type {
                            "compaction_start" => {
                                in_compaction = true;
                                compaction_aborted = false;
                                // 评审修复轮 R2：新一轮压缩开始，上一轮点过停止
                                // 留下的收尾期限不再适用。
                                compaction_settle_at = None;
                                devlog(
                                    "info",
                                    "上下文压缩开始（引擎事件）",
                                    &session_id,
                                    json!({
                                        "reason": msg.get("reason").and_then(|v| v.as_str()).unwrap_or(""),
                                    }),
                                );
                            }
                            "compaction_end" => {
                                in_compaction = false;
                                compaction_aborted = msg
                                    .get("aborted")
                                    .and_then(|v| v.as_bool())
                                    .unwrap_or(false);
                                // 评审修复轮 R2：引擎收尾了，停止后的收尾期限解除
                                // （正常取消不会走到期限）。
                                compaction_settle_at = None;
                                devlog(
                                    "info",
                                    "上下文压缩结束（引擎事件）",
                                    &session_id,
                                    json!({
                                        "aborted": compaction_aborted,
                                        "failed": msg.get("errorMessage").map(|v| !v.is_null()),
                                    }),
                                );
                            }
                            _ => {}
                        }
                        if let Some((phase, _)) = turn_watchdog {
                            // v0.9.6 需求9 哲学修正：回合事件=投递成功铁证 → 解除
                            // 看门狗（此前升 InTurn 相位持续武装——对 pi 的无据
                            // 不信任，已两度误杀等待作答/长构建场景）。
                            match watchdog_phase_on_event(phase, event_type) {
                                Some(next_phase) => {
                                    turn_watchdog = Some((
                                        next_phase,
                                        tokio::time::Instant::now()
                                            + turn_watchdog_window(next_phase),
                                    ));
                                }
                                None => turn_watchdog = None,
                            }
                        }
                        if matches!(event_type, "agent_start" | "turn_start")
                            && !matches!(state, LoopState::CancelPending { .. })
                        {
                            // v0.9.5 需求2 测试期：settle 后晚到的 agent_start 会把
                            // Idle 翻回 Prompting（01a0d868 事故「路径 A」的签名）。
                            // v0.9.6 需求9 哲学修正：翻转只记日志不再武装看门狗
                            //（回合事件已至=pi 在正常工作，后续静默是 pi 的形态；
                            // 滞留翻转的极端场景由用户停止/重发的取消通道兜底）。
                            if matches!(state, LoopState::Idle) {
                                devlog(
                                    "info",
                                    "回合启动（Idle→Prompting 翻转，信任 pi 不设看门狗）",
                                    &session_id,
                                    json!({ "event": event_type }),
                                );
                            }
                            state = LoopState::Prompting;
                        }

                        // 需求4 打包卡事故取证锚点：pi 事件到达 hub 的时刻进
                        // 日志中心（[runtime]）。与前端 pipeline 的
                        // "chunk tool_use_start" 对表——差值即归一化/转发链
                        // 滞留；前端未见而此处已见 = 事件在 hub→前端链路丢失。
                        if event_type == "tool_execution_start" {
                            devlog(
                                "info",
                                "pi 事件到达 hub：tool_execution_start",
                                &session_id,
                                json!({
                                    "call_id": msg.get("toolCallId").and_then(|v| v.as_str()).unwrap_or("?"),
                                    "tool": msg.get("toolName").and_then(|v| v.as_str()).unwrap_or("?"),
                                }),
                            );
                        }

                        // Track interaction tool call IDs: when tool_execution_start
                        // returns empty events for an interaction tool (request_user_input,
                        // ask_user, etc.), record the call_id so we can suppress the
                        // matching tool_execution_end later.
                        if event_type == "tool_execution_start" && events.is_empty() {
                            if let Some(call_id) = msg.get("toolCallId").and_then(|v| v.as_str()) {
                                suppressed_interaction_calls.insert(call_id.to_string());
                            }
                        }

                        // Suppress tool_execution_end for interaction tools whose
                        // start was also suppressed.
                        let mut events: Vec<NormalizedEvent> = if event_type == "tool_execution_end" {
                            if let Some(call_id) = msg.get("toolCallId").and_then(|v| v.as_str()) {
                                if suppressed_interaction_calls.remove(call_id) {
                                    vec![]
                                } else {
                                    events
                                }
                            } else {
                                events
                            }
                        } else {
                            events
                        };

                        // v0.10.2 需求15 批次12：重试中的出错不算收场。pi 的主轮自动重试（agent-session 的
                        // `_prepareRetry`）：一次模型调用出错，这一小轮照常 turn_end(stopReason=error)、
                        // agent_end（带 willRetry=true），随后 auto_retry_start，退避之后**接着跑**——
                        // agent_settled 要等重试用尽或真的做完才发。攒着的那条出错收场在这一刻丢掉：
                        // 留着的话，pi 下一个 turn_end 一到它就会被当成「前一个收场」发出去（下面那段
                        // 规矩），指挥台就把这一步记成失败——而执行者其实还在跑（2026-12-21 公司机：
                        // 两次 429 限流，第二次的 turn_end 把第一次的出错收场发了出去，步骤被记成失败，
                        // 主会话每「让它接着做」一次就把正在跑的那一轮杀一次）。
                        let retrying = (event_type == "agent_end"
                            && msg
                                .get("willRetry")
                                .and_then(|v| v.as_bool())
                                .unwrap_or(false))
                            || event_type == "auto_retry_start";
                        if retrying {
                            if let Some(NormalizedEvent::TurnComplete {
                                reason: TurnEndReason::Error,
                                ..
                            }) = pending_turn_complete.take()
                            {
                                pending_turn_end_synthetic = false;
                                devlog(
                                    "info",
                                    "模型接口出错、引擎在重试：这一小轮的出错收场不算回合结束，丢弃",
                                    &session_id,
                                    json!({ "event": event_type }),
                                );
                            }
                        }
                        // v0.10.3 需求2 并入第 7 件：模型请求出错记一行应用日志（哪个会话、什么错、
                        // 第几次重试）——会自动重试的在 auto_retry_start 记；不再重试的在这里
                        //（agent_end 带 willRetry=false）记；记完把 turn_end 记下的出错清掉。
                        let (model_error_line, model_error_consumed) = model_request_error_log_line(
                            event_type,
                            &msg,
                            &session_id,
                            turn_error_message.as_deref(),
                        );
                        if let Some(line) = model_error_line {
                            log::warn!("{line}");
                        }
                        if model_error_consumed {
                            turn_error_message = None;
                        }
                        // A final turn_end is only a candidate completion. Pi still
                        // awaits agent_end extension handlers, which may ask the user
                        // a question or enqueue follow-up work.
                        if let Some(index) = events
                            .iter()
                            .position(|event| matches!(event, NormalizedEvent::TurnComplete { .. }))
                        {
                            // v0.10.2 需求15 批次02（02 的 17.4 / E48）：同一个 run 里又跑出一个
                            // turn_end（agent_end 的扩展钩子 / 排队的引导把话接着跑了）时，前一个已经
                            // 收场的回合不能被后来这个覆盖——以前缓冲里只留最后一个，第一个
                            // TurnComplete 永远不出去，等它的那一路被扣到超时。先把前一个发出去，
                            // 再压新的。
                            // v0.10.2 需求15 批次12：前一个是运行时自己合成的中止（取消 / 停旧一轮重发
                            // 时补的位）时不发——pi 真的 turn_end(aborted) 现在到了，用它替换合成的：
                            // 同一次取消只发一条收场。发两条的话指挥台只吞得掉第一条（带重发标记的那条），
                            // 第二条落在刚起的新一轮头上，把它记成「被系统中止」。
                            let previous = if pending_turn_end_synthetic {
                                devlog(
                                    "info",
                                    "取消 / 重发路径：引擎真的中止收场到了，替换合成的那条（只发一条收场）",
                                    &session_id,
                                    json!({}),
                                );
                                pending_turn_complete.take();
                                None
                            } else {
                                pending_turn_complete.take()
                            };
                            pending_turn_end_synthetic = false;
                            if let Some(previous) = previous {
                                buf.push(previous);
                                flush_buf(&emit, &session_id, &mut buf);
                                last_flush = std::time::Instant::now();
                            }
                            pending_turn_complete = Some(events.remove(index));
                        }

                        // A divider arriving in this batch supersedes the one
                        // buffered during the preceding agent_end (one divider
                        // per run boundary).
                        if events
                            .iter()
                            .any(|event| matches!(event, NormalizedEvent::PhaseDivider { .. }))
                        {
                            pending_phase_divider = None;
                        }

                        // Inject pending PhaseDivider as the first content event of a new run.
                        let has_content = events.iter().any(|e| {
                            matches!(e,
                                NormalizedEvent::TextDelta { .. }
                                | NormalizedEvent::Thinking { .. }
                                | NormalizedEvent::Message { .. }
                            )
                        });
                        if has_content {
                            if let Some(divider) = pending_phase_divider.take() {
                                buf.push(divider);
                            }
                        }

                        buf.extend(events);

                        if event_type == "agent_end" {
                            // v0.80.10 emits agent_settled only after retries,
                            // compaction recovery, and queued continuations are exhausted.
                            // agent_end is therefore a per-core-run boundary only.
                            flush_buf(&emit, &session_id, &mut buf);
                            last_flush = std::time::Instant::now();
                        } else if pi_prompt_is_settled(event_type) {
                            log::info!("Pi RPC agent_settled received (state={})", loop_state_name(&state));
                            // v0.9.5 需求11（pi 1.1.0）：agent_settled 新增 aborted 字段
                            //（#10607）——直接听 pi 说这轮是取消还是完成，取代纯状态推断。
                            let settled_aborted = msg
                                .get("aborted")
                                .and_then(|v| v.as_bool())
                                .unwrap_or(false);
                            cancel_settle_at = None;
                            // v0.9.6 需求6 F2：回合收口（settle）——回合看门狗
                            // 解除（Idle 态的兜底职责归 IDLE_TIMEOUT 回收）。
                            turn_watchdog = None;
                            // 评审修复轮 R2（C2）：回合都收口了，这次发送还没有落盘
                            // 回执（回合没启动就被停止、或引擎受理后自行中止）——
                            // 确定未送达，落成终态，不再占「等回执」的位置。扩展
                            // 命令例外：它本来就不落用户消息，账等引擎的「已处理」
                            // 回执来销（命令处理器里自己又跑了一轮的话，回执排在
                            // 收口之后）。
                            if !turn_prompt.as_ref().is_some_and(|record| record.extension) {
                                finalize_turn_prompt(&mut turn_prompt, &session_id);
                            }
                            if matches!(state, LoopState::CancelPending { .. })
                                && pending_turn_complete.is_none()
                            {
                                // 停止善中收的口也是合成的：已有真实收场（turn_end 到过、
                                // settle 压后）就保留真实的（v0.10.2 需求15 批次02，02 的 17.4 / E48）。
                                pending_turn_complete = Some(NormalizedEvent::TurnComplete {
                                    reason: TurnEndReason::Aborted,
                                    usage: None,
                                });
                                pending_turn_end_synthetic = true;
                            }
                            // Settle fallback (B2.5 T3 / issue R4).
                            //
                            // `agent_settled` owns final completion, but it can only
                            // forward a TurnComplete that some earlier `turn_end`
                            // produced.  When a tool returns `terminate: true` the
                            // agent stops *inside* the tool turn, so that final
                            // `turn_end` carries `stopReason == "toolUse"` and is
                            // dropped upstream (see the turn_end handler) -- leaving
                            // `pending_turn_complete` empty.  Without a fallback the
                            // GUI never receives `turn_complete`, so the streaming
                            // state is never dropped and the spinner stays on forever.
                            //
                            // The CancelPending branch above already synthesises a
                            // completion for the abort path; this is the symmetric
                            // case for a normal settle.  Gated on `Prompting` so we
                            // only ever synthesise while a turn is actually in flight.
                            if pending_turn_complete.is_none()
                                && matches!(state, LoopState::Prompting)
                            {
                                // 需求11：Prompting 下 settle 但 pi 报 aborted——非用户取消路径
                                //（provider 致命错误后 pi 自行中止等）精确标 Aborted，
                                // 避免误标 Complete 掩盖异常收尾。
                                pending_turn_complete = Some(NormalizedEvent::TurnComplete {
                                    reason: if settled_aborted {
                                        TurnEndReason::Aborted
                                    } else {
                                        TurnEndReason::Complete
                                    },
                                    usage: None,
                                });
                            }
                            // A PhaseDivider buffered during the preceding agent_end
                            // has no next run to be injected into once we settle.
                            //
                            // Task mode does NOT render phase dividers -- the
                            // TaskPhaseNavBar tabs own phase navigation, and they
                            // derive state from TaskInstance.current_phase, never from
                            // these events (see derivePhaseDisplayState). So drop the
                            // stale divider instead of flushing it; keeping it would
                            // put a redundant separator inside the task conversation.
                            // Regular (non-task) sessions are unaffected: their
                            // dividers still flush on the next run's first content.
                            pending_phase_divider = None;
                            if let Some(completion) = pending_turn_complete.take() {
                                pending_turn_end_synthetic = false;
                                buf.push(completion);
                            }
                            flush_buf(&emit, &session_id, &mut buf);
                            last_flush = std::time::Instant::now();

                            // A user prompt may arrive while cancellation is settling.
                            let mut resent_buffered = false;
                            state = if let LoopState::CancelPending { pending_prompt } = &mut state {
                                let buffered = pending_prompt.take();
                                if let Some(payload) = buffered {
                                    // v0.9.6 需求6 F3 / R1-1：缓冲消息送达，按
                                    // 身份结算其入口账（同 Idle 直发）；评审修复轮
                                    // R2：登记为当前回合的发送。
                                    let seq = request_ids.next();
                                    resend_buffered_prompt(
                                        &stdin_arc,
                                        payload,
                                        seq,
                                        &session_id,
                                        &agent_id,
                                        resolved_session_prompt_injection.as_ref(),
                                        &mut turn_watchdog,
                                        &mut turn_prompt,
                                    )
                                    .await?;
                                    // v0.9.6 需求6 F2：settle 后重发的 prompt 同样
                                    // 纳入分级看门狗（与 Idle 直发一致，AwaitResponse
                                    // 宽窗起）——滞留回合恢复后 pi 若再次无响应，
                                    // 兜底终结而非永挂。
                                    resent_buffered = true;
                                    LoopState::Prompting
                                } else {
                                    LoopState::Idle
                                }
                            } else {
                                LoopState::Idle
                            };
                            devlog(
                                "info",
                                if resent_buffered {
                                    "agent_settled：回合收口 → 重发缓冲 prompt（Prompting，20s 看门狗武装）"
                                } else {
                                    "agent_settled：回合收口 → Idle"
                                },
                                &session_id,
                                json!({ "resent_buffered": resent_buffered, "aborted": settled_aborted }),
                            );
                            // 需求9：上一轮「改作新消息」的引导在此退役——它的回显
                            //（引擎落盘这条用户消息）早于回复开始，此刻还没认领就
                            // 是落盘文本被展开变形对不上了。改发是一次性交付，把
                            // 这笔登记移除：不重发（会一轮接一轮无限发），也不留
                            // 给之后的收场误当成「停着的引导」。
                            if let Some(resent) = resent_steer_in_flight.take() {
                                if let Some(idx) = steer_texts.iter().position(|s| *s == resent) {
                                    steer_texts.remove(idx);
                                }
                            }
                            // 需求9：收口后看有没有停在 pi 队列里的引导要改作新
                            // 消息。中止的那一轮：pi 的队列已被取消路径的
                            // clear_queue 清掉，这些文本不会再有注入事件来认，留着
                            // 会被之后的收场误当成「停着的引导」重发——清掉，不
                            // flush（前端的「Abort 收口」负责重发）。正常收口且回到
                            // Idle：停着的引导改作新消息（有缓冲 prompt 被重发时状
                            // 态是 Prompting——有一轮在跑，pi 自己会在下一轮开头取
                            // 用停着的引导，不 flush）。
                            if settled_aborted {
                                steer_texts.clear();
                            } else if matches!(state, LoopState::Idle)
                                && !resent_buffered
                            {
                                // 最早的那条是前端这一轮提交、正在等回复的那一条。
                                if let Some(text) = steer_texts.first().cloned() {
                                    resend_parked_steer(
                                        &stdin_arc,
                                        &session_id,
                                        text,
                                        &mut steer_texts,
                                        &mut resent_steer_in_flight,
                                        &mut internal_clear,
                                        &mut queued_cmd,
                                        &devlog,
                                    )
                                    .await;
                                }
                            }
                            // 评审修复轮 R2（C1）：每回合结束刷新扩展命令清单——
                            // 扩展可能在回合中装上、卸掉。失败不打扰回合收尾。
                            let _ = send_pi_command(
                                &stdin_arc,
                                &json!({
                                    "type": "get_commands",
                                    "id": request_id(REQUEST_ID_COMMANDS, request_ids.next())
                                }),
                            )
                            .await;
                        } else if buf.len() >= 32
                            || last_flush.elapsed() >= EVENT_FLUSH_INTERVAL
                        {
                            flush_buf(&emit, &session_id, &mut buf);
                            last_flush = std::time::Instant::now();
                        }
                        false
                    }
                    None => {
                        log::warn!("Pi RPC stdout EOF for session {} (state={})", session_id, match &state { LoopState::Idle => "Idle", LoopState::Prompting => "Prompting", LoopState::CancelPending {..} => "CancelPending" });
                        // If Pi closed while we were expecting a response, treat as error
                        if matches!(state, LoopState::Prompting) {
                            return Err(format!(
                                "智能体引擎意外退出（会话 {}），请查看日志后重试。",
                                session_id
                            ));
                        }
                        // v0.9.5 三轮评审 P1-2：停止善中期进程退出（崩溃/被杀）——
                        // agent_settled 永不到，若不补发终结名单，前端本轮永远等
                        // 不到 turn_complete（界面永挂「处理中」）。此处统一补发：
                        // pending_turn_complete（取消路径已备好的 Aborted）或直接
                        // 合成 Aborted。
                        if matches!(state, LoopState::CancelPending { .. }) {
                            flush_buf(&emit, &session_id, &mut buf);
                            let terminator = pending_turn_complete
                                .take()
                                .unwrap_or(NormalizedEvent::TurnComplete {
                                    reason: TurnEndReason::Aborted,
                                    usage: None,
                                });
                            emit(&[terminator], &session_id);
                            devlog(
                                "warn",
                                "停止善中期 pi 进程退出：补发 Aborted 终结（防界面永挂）",
                                &session_id,
                                json!({}),
                            );
                            // 这一回合已经收场：连接随后的退出不能再补一次终结
                            // （见循环出口的 `settle_on_connection_exit`）。
                            state = LoopState::Idle;
                        }
                        true
                    }
                }
            }
            _ = tokio::time::sleep_until(next_deadline) => {
                // 合批兜底 flush：静默期（无新 stdout 行驱动行尾检查）buf 里的
                // 事件最多滞留一个 flush 间隔。滞留超阈值时打点——静默期事件
                // 滞留的异常签名（对表：pi 到达打点 ↔ 前端 chunk 到达打点）。
                if !buf.is_empty() && last_flush.elapsed() >= EVENT_FLUSH_INTERVAL {
                    if last_flush.elapsed() >= EVENT_FLUSH_LAG_WARN {
                        devlog(
                            "warn",
                            "事件合批兜底 flush：静默期滞留超阈值，事件随本批发出",
                            &session_id,
                            json!({
                                "events": buf.len(),
                                "since_last_flush_ms": last_flush.elapsed().as_millis() as u64,
                            }),
                        );
                    }
                    flush_buf(&emit, &session_id, &mut buf);
                    last_flush = std::time::Instant::now();
                }
                // v0.9.8 需求7 补充轮：空闲期限到期但引擎在压缩——不是空闲，不回收
                // （idle_reap_due 内判定；循环下一轮重新起算空闲期限）。
                if idle_reap_due(
                    matches!(state, LoopState::Idle),
                    in_compaction,
                    idle_deadline,
                    next_deadline,
                ) {
                    log::info!(
                        "Pi RPC idle timeout ({}s), shutting down session {}",
                        IDLE_TIMEOUT.as_secs(),
                        session_id
                    );
                    true
                } else if cancel_settle_at.is_some()
                    && matches!(state, LoopState::CancelPending { .. })
                    && tokio::time::Instant::now() >= cancel_settle_at.unwrap()
                {
                    // v0.9.5 三轮评审 P1-1：检查序 settle 优先于 ack（防御性——
                    // 进入 CancelPending 已清 ack，两者互斥；即便未来新增武装
                    // 路径遗漏清理，取消收口（含缓冲消息语义）也不被 ack 抢跑）。
                    // v0.9.5 收口质量审查 P1：补状态守卫——仅 CancelPending 态可
                    // 触发（失败响应等已翻 Idle 的路径由分支侧解除闹钟，此处双保险，
                    // 防未来新增离开路径遗漏清理时误杀重发中的新回合）。
                    // ⚠ abort 后 15s 未收尾（pi 滞留，agent_settled 永不到）——
                    // 杀进程终结流。
                    log::warn!(
                        "[watchdog] Pi RPC cancel unsettled 15s (session {session_id}) — killing process"
                    );
                    devlog(
                        "error",
                        "cancel 看门狗触发：15s 未收口（pi 滞留）——杀 pi 进程终结",
                        &session_id,
                        json!({}),
                    );
                    flush_buf(&emit, &session_id, &mut buf);
                    // v0.9.6 需求6 F5：缓冲中的用户消息未送达模型（杀进程后
                    // pending_prompt 丢弃）——明确告知，配合 F3 的 pending 落盘
                    // 保证重启后消息可见不丢。
                    let buffered_unsent = matches!(&state, LoopState::CancelPending { pending_prompt: Some(_) });
                    let mut terminal_events = Vec::with_capacity(2);
                    if buffered_unsent {
                        terminal_events.push(NormalizedEvent::Error {
                            message: "停止超时，已强制结束智能体进程；缓冲中的消息未能送达模型，请重新发送。".to_string(),
                            recoverable: true,
                        });
                    }
                    terminal_events.push(NormalizedEvent::TurnComplete { reason: TurnEndReason::Aborted, usage: None });
                    emit(&terminal_events, &session_id);
                    if let Some(pid) = child_pid {
                        let _ = crate::process_control::terminate_process_tree(pid);
                    }
                    // 评审修复轮 R2（C2）：进程被杀，这一回合不可能再有落盘
                    // 回执——这次发送的账落成终态。
                    finalize_turn_prompt(&mut turn_prompt, &session_id);
                    // 这一回合已经收场：连接随后的退出不能再补一次终结
                    // （见循环出口的 `settle_on_connection_exit`）。
                    state = LoopState::Idle;
                    true
                } else if compaction_settle_due(
                    compaction_settle_at,
                    tokio::time::Instant::now(),
                ) {
                    // 评审修复轮 R2：压缩中点了停止，引擎到期限仍不收尾
                    // （compaction_end 永不到）。压缩期间空闲回收是关掉的，没有
                    // 任何机制来收场，「压缩中」会一直挂到重启。与上面回合取消
                    // 的收尾看门狗对称：杀进程终结流。用户点了停止、引擎只是没
                    // 收尾，语义上是「已取消」——压缩请求按「已取消」正常返回，
                    // 界面收到与引擎响应停止时同形的一对事件（终态分隔线 →
                    // 压缩结束）收口；原因只进日志。只在点过停止之后才武装——
                    // 引擎自己跑的压缩不受此限。
                    compaction_settle_at = None;
                    log::warn!(
                        "[watchdog] Pi RPC compaction cancel unsettled (session {session_id}) — {COMPACTION_SETTLE_MESSAGE}"
                    );
                    devlog(
                        "error",
                        &format!("压缩停止超时：{COMPACTION_SETTLE_MESSAGE}"),
                        &session_id,
                        json!({ "window_secs": compaction_settle_timeout().as_secs() }),
                    );
                    for (_, tx) in pending_compacts.drain() {
                        let _ = tx.send(Ok(serde_json::json!({ "cancelled": true })));
                    }
                    flush_buf(&emit, &session_id, &mut buf);
                    emit(&compaction_settle_events(), &session_id);
                    if let Some(pid) = child_pid {
                        let _ = crate::process_control::terminate_process_tree(pid);
                    }
                    true
                } else if let Some((phase, deadline)) = turn_watchdog {
                    if tokio::time::Instant::now() >= deadline {
                        // v0.9.6 需求9 哲学修正：InTurn 相位已废除（回合启动即解除
                        // 看门狗，无条件信任 pi）——此前的交互/工具执行豁免块
                        // 随之移除（不可达死代码）。到达此处的仅剩投递确认相位
                        //（AwaitResponse/AwaitTurnStart）的触发。
                        // v0.9.6 需求6 F2：回合分级看门狗触发——按相位给出
                        // 面向用户的差异化原因（秒数不写死在文案里，窗口常量
                        // 可独立调整；窗口值进 devlog 取证）。
                        let (reason_user, reason_log) = match phase {
                            WatchdogPhase::AwaitResponse => (
                                "智能体长时间无响应（可能在整理上下文或启动中）。请重新发送；若反复出现请重启会话。",
                                "AwaitResponse：prompt 发出后长时间无 response（压缩预检/钩子/受理静默）",
                            ),
                            WatchdogPhase::AwaitTurnStart => (
                                "智能体受理了消息但回合未能启动。请重新发送；若反复出现请重启会话。",
                                "AwaitTurnStart：response started 后无回合事件（回合未开工）",
                            ),
                        };
                        log::warn!(
                            "[watchdog] Pi RPC turn watchdog fired (session {session_id}, phase={phase:?}, in_compaction={in_compaction}) — {reason_log}"
                        );
                        devlog(
                            "error",
                            &format!("回合看门狗触发（{phase:?}）：{reason_log}——合成 Aborted 终结，可重发"),
                            &session_id,
                            json!({
                                "phase": format!("{phase:?}"),
                                "in_compaction": in_compaction,
                                "window_secs": turn_watchdog_window(phase).as_secs(),
                            }),
                        );
                        flush_buf(&emit, &session_id, &mut buf);
                        emit(
                            &[
                                NormalizedEvent::Error {
                                    message: reason_user.to_string(),
                                    recoverable: true,
                                },
                                NormalizedEvent::TurnComplete { reason: TurnEndReason::Aborted, usage: None },
                            ],
                            &session_id,
                        );
                        // v0.9.6 需求9 F2：真取消 pi——此前只合成事件置 Idle，pi
                        // 侧回合/工具仍在跑（busy），hub Idle 与 pi busy 失同步：
                        // 用户随后发「继续」走 Idle 直发（无 steer/followUp），pi
                        // v1.2.0 busy 语义直接拒绝（"Agent is already processing…"），
                        // 且构建不结束就一直报错。现改为 clear_queue+abort 真取消，
                        // 转 CancelPending 收口（settle 到达回 Idle；15s 不 settle
                        // 杀树兜底）——状态机与 pi 恢复同步，「继续」可正常重发。
                        cancel_all_pending_interactions(
                            &stdin_arc,
                            &mut pending_interaction_ids,
                        )
                        .await;
                        let _ = send_pi_command(&stdin_arc, &json!({
                            "type": "clear_queue"
                        })).await;
                        let _ = send_pi_command(&stdin_arc, &json!({
                            "type": "abort"
                        })).await;
                        log::info!(
                            "[watchdog] abort sent to pi after synthetic termination (session {session_id}) — syncing state"
                        );
                        pending_turn_complete = None; // TurnComplete 已合成发出，防 settle 双发
                        pending_turn_end_synthetic = false;
                        turn_watchdog = None;
                        state = LoopState::CancelPending { pending_prompt: None };
                        cancel_settle_at =
                            Some(tokio::time::Instant::now() + CANCEL_SETTLE_TIMEOUT);
                        false
                    } else {
                        false
                    }
                } else {
                    false
                }
            }
        };

        if exit {
            break;
        }
    }

    if !buf.is_empty() {
        flush_buf(&emit, &session_id, &mut buf);
    }
    // v0.10.0 公司实测反馈第 9 条：回合还没结束连接就收了（关停请求 / 命令通道关闭）——
    // 给这一回合收场，否则等「回合结束」的地方永远等不到。
    if let Some(event) =
        crate::acp_runtime::settle_on_connection_exit(!matches!(state, LoopState::Idle))
    {
        emit(&[event], &session_id);
    }
    // 决策清单 D28（2026-12-11 引擎收尾崩退）：循环返回会把本地的 stdout_rx（stdout 行
    // 的接收端）一并丢掉，随后调用方才去 child.wait()；引擎收到 stdin 关闭走
    // shutdown()，收尾期（runtimeHost.dispose、flushRawStdout 的探错空块）的必然
    // 写出撞在已关闭的读端上 → 未捕获 EPIPE → 崩着退（退出码 1），引擎自己的
    // 收尾清场被跳过。起一个只收不用的任务攥住接收端：读端保持打开，引擎自己
    // 走到 process.exit(0)，退出码 0 成为常态。任务只持有接收端、不碰 stdin——
    // 子进程退出（或超时被强杀）后 stdout 关闭，读任务收尾、发送端落地，
    // recv() 返回 None，本任务自然结束，不会拖住调用方的收尾。
    // 只覆盖走到底部的退出（Shutdown / 命令通道关闭 / 看门狗回收）——`?` 早退
    // 路径引擎多半已死（写入失败/EOF）或随即被强杀，不在本问题范围内。
    tokio::spawn(async move { while stdout_rx.recv().await.is_some() {} });
    Ok(())
}

// ---------------------------------------------------------------------------
// Internal: helpers
// ---------------------------------------------------------------------------

/// v0.9.8 需求1：向 pi 发送 cancelled extension_ui_response，释放全部挂起交互。
/// 并发 ask_user 场景 pi 侧每个 extension_ui_request 独立挂起等待，只释放一个
/// 会留死挂起（对应工具永不返回，abort 也打断不了 in-flight 等待）。
async fn cancel_all_pending_interactions(
    stdin: &Arc<TokioMutex<ChildStdin>>,
    pending: &mut std::collections::HashSet<String>,
) {
    for id in std::mem::take(pending) {
        let _ = send_pi_command(
            stdin,
            &json!({
                "type": "extension_ui_response",
                "id": id,
                "cancelled": true
            }),
        )
        .await;
        log::info!("Pi RPC cancel: sent cancelled extension_ui_response for id={id}");
    }
}

/// 需求9：把停在 pi 队列里的引导改作一条新消息发出。调用前提：回合不在跑
///（LoopState::Idle）、`steer_texts` 非空——pi 1.8.0 的 steer 只入队，队列只在
/// 回合进行中被取用，这些文本再也不会有注入事件来认。
///
/// `text` 是改发的那一条：回合收场时是最早的那条（其余条目留在前端的引导队列里，前端在下一轮
/// turn_complete 自己再投，一次一条，与现在「每一轮补投一条」的设计一致）；引擎本来就空着时
/// 是刚到的这条（前端正等它的回复——登记里若留着更早的残留，不能让残留把它顶掉）。它们全部
/// 随 `clear_queue` 从 pi 队列清掉（不取回，不会再有注入事件），清队的回执由 `internal_clear`
/// 标记，steering 文本不报给界面。改发的 Prompt 排给下一轮循环，按 Idle 态原有的 Prompt 路径
/// 原样发出（入口账、看门狗、Prompting 状态、首条消息的处理全部复用）。
///
/// 改发的这条**保留登记**（其余残留随清队作废移除）：引擎回显这条用户消息时，
/// normalize 仍按登记认出它、以 SteerInjected 交代——界面听到的是与回合中途
/// 注入同一句话（「你那条引导送达了」），而不是一条来历不明的用户消息。前端
/// 在 turn_complete 已把气泡自己提交、预建了等回复的流；那条流的收尾就是这
/// 次改发起来的这一轮。登记只在等这一个回显：改发记入 `resent_in_flight`，
/// 这轮收口时退役（见 settle 分支）——回显被展开变形认领不了也不再重发，防
/// 一轮接一轮无限改发。
async fn resend_parked_steer(
    stdin: &Arc<TokioMutex<ChildStdin>>,
    session_id: &str,
    text: String,
    steer_texts: &mut Vec<String>,
    resent_in_flight: &mut Option<String>,
    internal_clear: &mut bool,
    queued_cmd: &mut Option<AcpCommand>,
    devlog: &DevLogEmit,
) {
    // 只留被改发这一条的登记，其余残留随清队作废移除（它们还在前端的引导
    // 队列里，由前端逐条再投、到时各自重新登记）。
    steer_texts.clear();
    steer_texts.push(text.clone());
    *resent_in_flight = Some(text.clone());
    *internal_clear = true;
    // 清队的失败可以忽略：它只会败在 stdin 写不进去——连接已经在断，紧接着改发的 Prompt
    // 走同一条 stdin 一样发不出去，由连接循环的出错路径收场；pi 侧那份队列随进程一起消失，
    // 没有需要保住的清队效果。这一侧的登记（steer_texts / resent_in_flight）已经改完。
    let _ = send_pi_command(stdin, &json!({ "type": "clear_queue" })).await;
    *queued_cmd = Some(AcpCommand::Prompt(PromptPayload::from(text.clone())));
    let chars = text.chars().count();
    log::info!("Pi RPC: 引导停在 pi 队列里（回合未在跑），清队后改作一条新消息发出（{chars} 字）");
    devlog(
        "info",
        "引导停在 pi 队列里（回合未在跑）：清队后改作一条新消息发出",
        session_id,
        json!({ "chars": chars }),
    );
}

/// 向 pi 发一条命令（JSON 行）。写的是哪种流由调用方给：连接循环里是引擎进程的
/// stdin（`ChildStdin`）；`hub_invoke` 桥回写应答也是它。泛化成任意 `AsyncWrite`
/// 只为测试能换一个内存里的管道（v0.10.1「出方案改成一段」第一段：应答由独立
/// 任务写回，测试要用双工管道钉住它）；生产行为不变。
async fn send_pi_command<W>(
    stdin: &Arc<TokioMutex<W>>,
    cmd: &serde_json::Value,
) -> Result<(), String>
where
    W: tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let mut stdin = stdin.lock().await;
    let line = format!("{}\n", cmd);
    stdin
        .write_all(line.as_bytes())
        .await
        // 三轮评审 P1-4 补漏：两处以 ? 传播进连接循环 Err → 前端
        // NormalizedEvent::Error，属用户可见文案——泛化内部代号（Pi RPC）。
        .map_err(|e| format!("智能体引擎通信写入失败（进程可能已退出）：{e}"))?;
    stdin
        .flush()
        .await
        .map_err(|e| format!("智能体引擎通信刷新失败：{e}"))?;
    Ok(())
}

fn is_pi_response(msg: &serde_json::Value, command: &str) -> bool {
    msg.get("type").and_then(|v| v.as_str()) == Some("response")
        && msg.get("command").and_then(|v| v.as_str()) == Some(command)
}

async fn stdout_reader(stdout: tokio::process::ChildStdout, tx: tokio::sync::mpsc::Sender<String>) {
    let mut reader = BufReader::new(stdout).lines();
    while let Ok(Some(line)) = reader.next_line().await {
        if tx.send(line).await.is_err() {
            break;
        }
    }
}

// 三段（事件归一化 / 问答卡协议翻译 / hub_invoke 分发）已于三轮评审 C13 拆分
// 拆出至 pi_rpc_runtime/{normalize,protocol,hub_invoke}.rs（零逻辑纯移动）。

fn pi_prompt_is_settled(event_type: &str) -> bool {
    event_type == "agent_settled"
}

/// 诊断辅助：把 LoopState 转成可读名称，用于 log 行。
fn loop_state_name(state: &LoopState) -> &'static str {
    match state {
        LoopState::Idle => "Idle",
        LoopState::Prompting => "Prompting",
        LoopState::CancelPending { .. } => "CancelPending",
    }
}

fn flush_buf(emit: &AcpEventEmit, session_id: &str, buf: &mut Vec<NormalizedEvent>) {
    if buf.is_empty() {
        return;
    }
    emit(buf, session_id);
    buf.clear();
}

/// 退出码 -1 的界面补充说明（v0.10.0 需求2 装包后第七轮反馈第 5 条）。Windows 上进程被外部结束时
/// 多半报这个码（PowerShell 的 `Stop-Process`、别的程序的强制结束）。v0.10.1 需求3 起内置引擎的
/// 进程不叫 node，「结束所有 node 进程」的命令伤不到它——它被结束，多半是有程序按进程号、或按
/// 引擎自己的名字强制结束了它。没有内置运行时、用 PATH 上 node 的机器不在防误杀的范围内，
/// 那里的引擎仍是 node 进程。其它退出码不给说明。
pub(crate) fn externally_terminated_suffix(exit_code: &str) -> &'static str {
    if exit_code == "-1" {
        "\n引擎进程是被外部结束的（退出码 -1）。引擎用的是内置运行时，进程不叫 node，「结束所有 node \
进程」的命令伤不到它——它被结束，多半是有程序按进程号、或按引擎的名字强制结束了它。\
没有内置运行时、用 PATH 上 node 的机器除外：那里的引擎仍是 node 进程，会被这类命令一起结束。"
    } else {
        ""
    }
}

/// stderr 诊断摘录（2026-11-27 公司连接中断修复 A）：头 + 尾各 1.5KB。
///
/// pi 的装载失败 `Error: Failed to load extension` 行打印在 package Warning
/// **之前**（诊断数组顺序），此前错误富化只留尾部 500 字节，恰好把致命行
/// 切掉——公司机上界面与日志中心都看不到坏件是谁。摘录不设总长上限依赖：
/// stderr 捕获本身是 8KB 环形尾部（见上方 STDERR_TAIL_LIMIT），此处在其上
/// 再取头尾。短文本（≤ 头+尾窗口）全保留；切口对齐 UTF-8 字符边界。
pub(crate) fn stderr_excerpt(stderr: &str) -> String {
    const WINDOW: usize = 1536;
    let trimmed = stderr.trim_end();
    if trimmed.len() <= WINDOW * 2 {
        return trimmed.to_string();
    }
    let mut head_cut = WINDOW;
    while !trimmed.is_char_boundary(head_cut) {
        head_cut += 1;
    }
    let mut tail_cut = trimmed.len() - WINDOW;
    while !trimmed.is_char_boundary(tail_cut) {
        tail_cut += 1;
    }
    if tail_cut <= head_cut {
        // 窗口因字符边界外扩后重叠——全保留更诚实
        return trimmed.to_string();
    }
    format!(
        "{}\n…（已省略中间 {} 字节）…\n{}",
        &trimmed[..head_cut],
        tail_cut - head_cut,
        &trimmed[tail_cut..]
    )
}
