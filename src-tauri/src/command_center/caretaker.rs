//! 看护巡检（疑似卡住）。
//!
//! 看护只呈报、不处置（硬约束：判卡与打断的判断都不归看护；旧引擎的看门狗曾两度误杀
//! 长构建与等待作答的回合）。这里只做两件事：
//!
//! 1. 运行中的步骤超过阈值没有新进展 → 标「疑似卡住」、写时间线；
//! 2. 标记之后又有新进展 → 摘除标记、写时间线。
//!
//! **从不**中止、判死或重试——打断与推进都由人决定。
//!
//! 「进展」= 该会话的任意归一化事件（文本增量、工具开始 / 结束、思考）。
//! 正等着答复的步骤（有未完结请求）与排定了自动重试的步骤不参与巡检：
//! 它们停下来是正常的。
//!
//! 分清「还在跑」与「卡死」（v0.10.3 需求3 第 4 件-⑥）：这一轮正在跑工具 /
//! 命令的（整库测试、打包这类长而正常的活），静默线对齐常规时长
//! （[`IN_TOOL_STUCK_SECS`]，取它与配置阈值里的大者）；不在工具里的轮次
//! （在思考 / 在生成）照旧用配置阈值。已输出的命令不产生新事件不等于卡死。

use super::model::{Attention, Step, StepStatus};

/// 在跑命令的轮次的静默线（秒）：整库测试、打包这类常规时长都在 30 分钟内
/// （12-20 夜的误报：整库测试 20 分钟、安装包压缩十几分钟都过了 10 分钟的线）。
/// 取它与配置阈值里的大者，配置调得更大时不倒退。
pub(crate) const IN_TOOL_STUCK_SECS: u64 = 1800;

/// 巡检对一个运行中步骤的结论。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CaretakerAction {
    /// 标「疑似卡住」；`idle_secs` 是已经多久没有新进展。
    Flag { idle_secs: u64 },
    /// 摘除「疑似卡住」。
    Clear,
    /// 不用动。
    Leave,
}

/// 判断一个运行中的步骤该不该标 / 摘「疑似卡住」。
///
/// - `last_progress_at`：最近一次有进展的时刻（内存里的追踪；没有追踪时用
///   档案里的值）。
/// - `in_tool`：这一轮此刻有没有在跑的工具 / 命令（追踪里数着没配对的开始）。
/// - 已经带着别的注意标记（例如需答复）时不覆盖，只管自己那一种。
pub(crate) fn inspect(
    step: &Step,
    last_progress_at: i64,
    now: i64,
    threshold_secs: u64,
    in_tool: bool,
) -> CaretakerAction {
    if step.status != StepStatus::Running {
        return CaretakerAction::Leave;
    }
    // 在跑命令的轮次：静默线对齐常规时长（需求3 第 4 件-⑥）；配置调得更大时照配置。
    let threshold_secs = if in_tool {
        threshold_secs.max(IN_TOOL_STUCK_SECS)
    } else {
        threshold_secs
    };
    if step.suspected_stuck {
        // 标记之后又有新进展 → 摘除。
        return match step.stuck_since {
            Some(since) if last_progress_at > since => CaretakerAction::Clear,
            Some(_) => CaretakerAction::Leave,
            None => CaretakerAction::Clear,
        };
    }
    if step.attention != Attention::None {
        return CaretakerAction::Leave;
    }
    let idle = now.saturating_sub(last_progress_at);
    if idle > (threshold_secs as i64).saturating_mul(1000) {
        CaretakerAction::Flag {
            idle_secs: (idle / 1000).max(0) as u64,
        }
    } else {
        CaretakerAction::Leave
    }
}

/// 时间线上的一句话（标 / 摘各一条）。
pub(crate) fn event_text(step: &Step, action: CaretakerAction) -> Option<String> {
    match action {
        CaretakerAction::Flag { idle_secs } => Some(format!(
            "{}疑似卡住：{} 分钟没有新进展，可打断或推进",
            step.label(),
            (idle_secs / 60).max(1)
        )),
        CaretakerAction::Clear => Some(format!("{}已恢复进展", step.label())),
        CaretakerAction::Leave => None,
    }
}
