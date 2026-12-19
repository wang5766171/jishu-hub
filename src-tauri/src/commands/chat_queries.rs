//! 会话运行时的两条只读查询命令：按「新增命令一律进 `commands/`」从 `chat.rs` 归位进来，
//! 纯挪动，命令名、参数与返回不变。
//!
//! - [`chat_turn_model`]：会话头右上角只读模型名的来源——这一轮最近一条开始回答的助手消息用的模型。
//! - [`chat_pending_prompts`]：这场会话此刻挂着等人的提问 / 审批（页面卸掉再回来时把活卡补回来）。

use std::sync::Mutex;
use tauri::{AppHandle, Manager};

use crate::chat::ChatState;

/// 会话头右上角只读的模型名用：这个会话正在跑的那一轮里，最近一条开始回答的助手消息用的渠道 / 模型。
/// 页面接上一条进行中的回合时问（`attachRunning` 那条路）——那时 `reply_model` 事件已经发过了，
/// 页面没赶上；进程的句柄上记着。没有进程就是 None；这一轮还没开始回答（模型还在想）时给的是
/// 这个进程里上一条开始回答的助手消息用的模型，一条都没答过才是 None。
#[tauri::command]
pub(crate) fn chat_turn_model(
    app: AppHandle,
    session_id: String,
) -> Option<crate::acp_runtime::ReplyModelPair> {
    let chat_state = app.state::<Mutex<ChatState>>();
    let chat_state = chat_state.lock().ok()?;
    chat_state
        .processes
        .get(&session_id)?
        .acp
        .as_ref()?
        .reply_model()
        .map(crate::acp_runtime::ReplyModelPair::from)
}

/// 这个会话此刻挂着等人的请求（提问 / 审批），照当初发给页面的样子。页面打开一个会话时问：
/// 人切到别的页面再回来，页面上的队列已经没了，可引擎还在等——从这里取回，活卡才回得来。
/// 这场会话的进程已经不在的，登记簿里的残留一并销掉、回空。
#[tauri::command]
pub(crate) fn chat_pending_prompts(
    app: AppHandle,
    session_id: String,
) -> Vec<crate::acp_runtime::PendingPrompt> {
    let alive = app
        .state::<Mutex<ChatState>>()
        .lock()
        .map(|state| state.processes.contains_key(&session_id))
        .unwrap_or(false);
    if !alive {
        crate::acp_runtime::pending_prompts::forget(&session_id);
        return Vec::new();
    }
    crate::acp_runtime::pending_prompts::list(&session_id)
}
