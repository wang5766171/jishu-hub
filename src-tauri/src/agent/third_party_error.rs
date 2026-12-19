//! 决策清单 D29（2026-12-11）：第三方智能体「起不来 / 连接断开」发往界面的中文三段式文案。
//!
//! 口径同内置引擎的先例（v0.9.8 需求15-F1：界面只发中文主文案，报错原文只进
//! 日志；`pi_health::heal_user_suffix` 注释：「只说功能状态与下一步，不带
//! stderr 原文/路径/术语」）。三段 = 哪一家没起来（登记簿显示名）/ 可能的
//! 原因 / 怎么办（命令行里试一次它的启动命令、重装或更新、完整报错在日志
//! 中心）。各运行时只负责按连接循环错误串里的代码侧标记判型（[`user_message`]
//! 的调用方），句子集中在这里——改话术不动运行时，各家的原文（stderr、堆栈、
//! 退出码）永远不走这个函数。

// ── 连接循环错误串里的判型标记（D29）────────────────────────────────────────
//
// 产错的一侧（各运行时的连接循环）与判型的一侧（codex_failure_kind / acp_failure_kind）
// 共用这一份常量：错误句子由这些片段拼出来、判型按同一片段认——改句子两边一起变，
// 不再有「上游错误文字一变、判断悄悄失效」的错位。

/// 管道断（写 stdin / 刷 stdin 失败——进程已死）。
pub(crate) const MARKER_STDIN_WRITE_FAILED: &str = "stdin write failed";
/// 管道断（flush stdin 失败）。
pub(crate) const MARKER_STDIN_FLUSH_FAILED: &str = "stdin flush failed";
/// 握手期 stdout 先关（引擎起不来）。
pub(crate) const MARKER_STDOUT_CLOSED_DURING_HANDSHAKE: &str = "stdout closed during handshake";
/// 回合进行中 stdout EOF（连接断开）。
pub(crate) const MARKER_PROCESS_EXITED_UNEXPECTEDLY: &str = "process exited unexpectedly";
/// 握手等待窗超时。
pub(crate) const MARKER_RESPONSE_TIMEOUT: &str = "response timeout";
/// initialize 请求被拒（进程活着、握手没成）。
pub(crate) const MARKER_INITIALIZE_FAILED: &str = "initialize failed";
/// 对恢复线程的请求回了错（进程活着）。
pub(crate) const MARKER_THREAD_RESUME_FAILED: &str = "thread/resume failed";
/// 对建线程的请求回了错（进程活着）。
pub(crate) const MARKER_THREAD_START_FAILED: &str = "thread/start failed";
/// 对开回合的请求回了错（进程活着）。
pub(crate) const MARKER_TURN_START_FAILED: &str = "turn/start failed";
/// 等响应时 stdout 先关（引擎起不来，ACP）。
pub(crate) const MARKER_CLOSED_BEFORE_RESPONSE: &str = "closed before response";
/// 握手等待窗超时（ACP）。
pub(crate) const MARKER_HANDSHAKE_TIMEOUT: &str = "handshake timeout";
/// 会话建立响应缺 sessionId（协议对不上，ACP）。
pub(crate) const MARKER_NO_SESSION_ID: &str = "did not return sessionId";
/// 进程对请求回了 JSON-RPC 错误（ACP；判型按整句前缀）。
pub(crate) const MARKER_ACP_ERROR_PREFIX: &str = "ACP error:";

/// 失败情形。判型在各运行时：按错误串的标记匹配，匹配不到一律归
/// [`ThirdPartyFailureKind::Unknown`]（不确定就说不确定，不编）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ThirdPartyFailureKind {
    /// 程序没起来（spawn 失败：找不到程序 / 启动命令执行失败）。
    SpawnFailed,
    /// 启动握手期间引擎退出（stdout 先关）——多半没装好 / 已损坏 / 版本不兼容。
    ExitedDuringStartup,
    /// 启动握手超时——启动慢或卡住。
    StartupTimedOut,
    /// 引擎起来了，但握手 / 首回合协商失败——多半版本不兼容。
    HandshakeFailed,
    /// 会话中途连接断开（引擎退出 / 管道断）。
    Disconnected,
    /// 引擎活着，但对请求回了错误——原因多半在引擎侧，界面不转述原文。
    EngineRejected,
    /// 命令行辅助调用没能正常结束（opencode 会话清单 / 导出这类 CLI 回落）。
    CliCallAborted,
    /// 输出里有一段解析不了（单行跳过、会话继续，可恢复）。
    OutputUnparsable,
    /// 其它不确定的情形。
    Unknown,
}

/// 发往界面的中文主文案。只吃情形与显示名，不吃任何报错原文——原文（stderr、
/// 堆栈、退出码）由调用方写日志（`log::warn!`），永不进返回值。
pub(crate) fn user_message(kind: ThirdPartyFailureKind, label: &str) -> String {
    match kind {
        ThirdPartyFailureKind::SpawnFailed => format!(
            "「{label}」没能启动：找不到它的程序，或启动命令执行失败。\
可能是它没有安装、不在系统 PATH 里，或程序已损坏。\
请在终端里直接运行一次它的启动命令确认能不能起来；若失败，请重装或更新它。\
完整报错在日志中心。"
        ),
        ThirdPartyFailureKind::ExitedDuringStartup => format!(
            "「{label}」启动后立刻退出了：多半是程序没有安装完整、已损坏，或与当前版本不兼容。\
请在终端里直接运行一次它的启动命令看具体报错；若失败，请重装或更新它。\
完整报错在日志中心。"
        ),
        ThirdPartyFailureKind::StartupTimedOut => format!(
            "「{label}」等了较久仍没能完成启动：可能是它启动较慢（首次运行或冷缓存），也可能是卡住了。\
请稍候重发消息再试一次；反复出现时在终端里运行它检查，或更新它。\
完整报错在日志中心。"
        ),
        ThirdPartyFailureKind::HandshakeFailed => format!(
            "「{label}」起来了，但没能完成会话握手：多半是它的版本与当前应用不兼容。\
请在终端里运行一次它确认可用，并考虑更新或重装它。\
完整报错在日志中心。"
        ),
        ThirdPartyFailureKind::Disconnected => format!(
            "与「{label}」的连接断开了：程序中途退出了。\
请重发消息重试；反复出现时在终端里运行它检查是否正常，或重装/更新它。\
完整报错在日志中心。"
        ),
        ThirdPartyFailureKind::EngineRejected => format!(
            "「{label}」返回了错误：它没能完成这次请求，原因不确定。\
请重发消息再试一次；反复出现时查看日志中心的完整报错，或更新它。"
        ),
        ThirdPartyFailureKind::CliCallAborted => format!(
            "「{label}」的命令行调用没能正常结束：原因不确定。\
请稍后再试一次。完整报错在日志中心。"
        ),
        ThirdPartyFailureKind::OutputUnparsable => format!(
            "「{label}」的输出里有一段没能按约定格式解析的内容，这一段被跳过了。\
通常是它输出了意外内容或版本不兼容。\
一般不影响继续使用；反复出现时请更新它。完整报错在日志中心。"
        ),
        ThirdPartyFailureKind::Unknown => format!(
            "「{label}」的会话连接出了问题：原因不确定。\
请重发消息再试一次；反复出现时重启会话，或在终端里运行它检查、更新它。\
完整报错在日志中心。"
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 界面消息里不允许出现的原文特征（真实故障 stderr / 本机路径 / 系统码）。
    const RAW_MARKERS: [&str; 4] = [
        "at defaultResolveImplForCJSLoading",
        "MODULE_NOT_FOUND",
        "C:\\Users\\",
        "os error",
    ];

    /// 每种情形都是三段俱全：哪家（显示名）+ 怎么办（「请」开头的行动句）+
    /// 完整报错去处（日志中心）。EngineRejected / CliCallAborted 的日志句措辞
    /// 不同，单独断言。
    #[test]
    fn every_kind_is_three_part_chinese_with_label_and_next_step() {
        let cases = [
            (ThirdPartyFailureKind::SpawnFailed, "日志中心"),
            (ThirdPartyFailureKind::ExitedDuringStartup, "日志中心"),
            (ThirdPartyFailureKind::StartupTimedOut, "日志中心"),
            (ThirdPartyFailureKind::HandshakeFailed, "日志中心"),
            (ThirdPartyFailureKind::Disconnected, "日志中心"),
            (ThirdPartyFailureKind::EngineRejected, "日志中心的完整报错"),
            (ThirdPartyFailureKind::CliCallAborted, "日志中心"),
            (ThirdPartyFailureKind::OutputUnparsable, "日志中心"),
            (ThirdPartyFailureKind::Unknown, "日志中心"),
        ];
        for (kind, log_hint) in cases {
            let message = user_message(kind, "Codex");
            assert!(message.contains("Codex"), "缺「哪家」：{message}");
            assert!(message.contains("请"), "缺「怎么办」：{message}");
            assert!(
                message.contains(log_hint),
                "缺「完整报错在日志中心」：{message}"
            );
            for marker in RAW_MARKERS {
                assert!(!message.contains(marker), "混入原文 {marker}：{message}");
            }
        }
    }

    /// 显示名来自调用方（登记簿显示名，先取法见 command_center::agent_label_probe），
    /// 换名只换「哪家」一段，句子结构不动——各运行时的判型测试都依赖这一点。
    #[test]
    fn label_is_substituted_verbatim() {
        for kind in [
            ThirdPartyFailureKind::SpawnFailed,
            ThirdPartyFailureKind::Disconnected,
            ThirdPartyFailureKind::Unknown,
        ] {
            let message = user_message(kind, "Open Code");
            assert!(message.contains("「Open Code」"), "{message}");
        }
    }
}
