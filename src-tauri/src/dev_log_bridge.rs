//! v0.9.5 需求2 测试期（会话 01a0d868 复盘）：后端运行时关键事实 → 前端
//! 日志中心桥。
//!
//! 此前 Pi RPC 循环的状态迁移 / watchdog / 命令处置只落在 log::info!/
//! warn!（dev 终端 / release 日志文件），用户从日志中心粘贴的内容里完全
//! 没有后端视角——「prompt 到达时循环处于 Idle 还是 Prompting」「看门狗
//! 是否触发」等关键事实无法区分，定位只能靠代码推测。
//!
//! 桥为旁路通道：事件名 `hub-dev-log`，payload `{level, message, session,
//! data}`；前端 dev-log 侧以 [runtime] 类别写入环形缓冲（app.tsx 挂载时
//! attachRuntimeLogBridge 订阅），与既有前端日志同屏复制。
//!
//! 噪声预算：仅生命周期节点打点（每回合约 4-5 条），不逐事件。

use std::sync::Arc;

use serde_json::{json, Value};
use tauri::Emitter;

/// (level, message, session, data) —— 前端 DevLogEntry 的子集投影。 */
pub type DevLogEmit = Arc<dyn Fn(&str, &str, &str, Value) + Send + Sync>;

/// GUI 会话用发射器（捕获 AppHandle，emit `hub-dev-log` 事件）。 */
pub fn dev_log_emitter(app: &tauri::AppHandle) -> DevLogEmit {
    let app = app.clone();
    Arc::new(
        move |level: &str, message: &str, session: &str, data: Value| {
            let _ = app.emit(
                "hub-dev-log",
                json!({
                    "level": level,
                    "message": message,
                    "session": session,
                    "data": data,
                }),
            );
        },
    )
}

/// 空实现发射器——不经 GUI 拉起连接循环的测试用它代替日志中心桥，日志
/// 不落任何地方。生产路径自 v0.10.0 起全部经 [`dev_log_emitter`]（唯一的非
/// GUI 会话来源——任务编排器的节点会话——已随任务实现清除），故仅测试编译。
#[cfg(test)]
pub fn noop_dev_log_emitter() -> DevLogEmit {
    Arc::new(|_level: &str, _message: &str, _session: &str, _data: Value| {})
}

/// 单发便捷入口（v0.9.8 需求13 复测取证）：命令层临时打点——无持久
/// emitter 的位置（如 get_session_messages）按同一事件名/payload 格式
/// 直发一条进日志中心。
pub fn emit_dev_log(
    app: &tauri::AppHandle,
    level: &str,
    message: &str,
    session: &str,
    data: Value,
) {
    let _ = app.emit(
        "hub-dev-log",
        json!({
            "level": level,
            "message": message,
            "session": session,
            "data": data,
        }),
    );
}
