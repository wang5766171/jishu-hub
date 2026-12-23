//! pi_rpc_runtime 子模块（v0.9.5 三轮评审 C13 拆分：零逻辑变更纯移动，
//! 来源与拆分说明见主文件头处置说明）。

use super::*;

// ---------------------------------------------------------------------------
// Pi AgentEvent → NormalizedEvent
// ---------------------------------------------------------------------------

/// Convert Pi's native `AgentEvent` JSON objects to `NormalizedEvent`.
///
/// Pi events (from `@earendil-works/pi-agent-core`):
/// - `agent_start`, `agent_end`
/// - `turn_start`, `turn_end`
/// - `message_start`, `message_update`, `message_end`
/// - `tool_execution_start`, `tool_execution_update`, `tool_execution_end`
///
/// 从 turn_end 的 message.usage 构造 UsageStats（v0.7.3 需求2：jishu-self 用量与水位）。
/// context_tokens 公式对齐 pi `calculateContextTokens`（totalTokens 优先，否则四项求和）；
/// context_window 来自启动时 get_state 的 model.contextWindow，缺失时仅报 in/out/cost。
pub(crate) fn pi_turn_usage(
    event: &serde_json::Value,
    context_window: Option<u64>,
) -> Option<UsageStats> {
    let usage = event.get("message").and_then(|m| m.get("usage"))?;
    let num = |key: &str| usage.get(key).and_then(|v| v.as_f64()).map(|v| v as u64);
    let input = num("input");
    let output = num("output");
    let cache_read = num("cacheRead");
    let cache_write = num("cacheWrite");
    let total_tokens = num("totalTokens");
    let total_cost = usage
        .get("cost")
        .and_then(|c| c.get("total"))
        .and_then(|v| v.as_f64());
    if input.is_none()
        && output.is_none()
        && total_cost.is_none()
        && total_tokens.is_none()
        && cache_read.is_none()
        && cache_write.is_none()
    {
        return None;
    }
    // 四项都是 0 = 这一轮没有「上下文规模」可言（用户点了停止的回合，引擎报的就是一串 0）。
    // 这时不能拿「窗口 − 0」当剩余：入账是后一段盖前一段，整个窗口会把上一轮真实的剩余盖掉，
    // 上下文环就显示 0%。取 None，让入账保留原来的剩余。
    let context_tokens = total_tokens.filter(|v| *v > 0).or_else(|| {
        let sum = input.unwrap_or(0)
            + output.unwrap_or(0)
            + cache_read.unwrap_or(0)
            + cache_write.unwrap_or(0);
        (sum > 0).then_some(sum)
    });
    let context_remaining = context_window
        .zip(context_tokens)
        .map(|(total, used)| total.saturating_sub(used));
    Some(UsageStats {
        input_tokens: input,
        output_tokens: output,
        total_cost,
        context_remaining,
        context_window_total: context_window,
    })
}

/// v0.8.0 需求10：分段用量 + 内容归因。usage 部分复用 pi_turn_usage（精确）；
/// 归因部分对 turn_end 的 message.content 逐块估算（thinking/text/toolCall），
/// toolResults 估算为工具结果进入后续上下文的规模。
pub(crate) fn pi_segment_usage(
    event: &serde_json::Value,
    context_window: Option<u64>,
) -> Option<crate::usage_store::SegmentUsage> {
    let base = pi_turn_usage(event, context_window)?;
    let mut seg = crate::usage_store::SegmentUsage {
        stop_reason: event
            .get("message")
            .and_then(|m| m.get("stopReason"))
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string(),
        input_tokens: base.input_tokens.unwrap_or(0),
        output_tokens: base.output_tokens.unwrap_or(0),
        cache_read: event
            .get("message")
            .and_then(|m| m.get("usage"))
            .and_then(|u| u.get("cacheRead"))
            .and_then(|v| v.as_f64())
            .map(|v| v as u64)
            .unwrap_or(0),
        cache_write: event
            .get("message")
            .and_then(|m| m.get("usage"))
            .and_then(|u| u.get("cacheWrite"))
            .and_then(|v| v.as_f64())
            .map(|v| v as u64)
            .unwrap_or(0),
        total_tokens: 0,
        total_cost: base.total_cost.unwrap_or(0.0),
        context_remaining: base.context_remaining,
        context_window_total: base.context_window_total,
        ..Default::default()
    };
    seg.total_tokens = event
        .get("message")
        .and_then(|m| m.get("usage"))
        .and_then(|u| u.get("totalTokens"))
        .and_then(|v| v.as_f64())
        .map(|v| v as u64)
        .unwrap_or(0);

    if let Some(blocks) = event
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(|c| c.as_array())
    {
        for block in blocks {
            let kind = block.get("type").and_then(|v| v.as_str()).unwrap_or("");
            match kind {
                "thinking" => {
                    seg.est_thinking += est_block_tokens(block.get("thinking"));
                }
                "text" => {
                    seg.est_text += est_block_tokens(block.get("text"));
                }
                "toolCall" => {
                    // pi-mcp-adapter 注册的 MCP 工具在 toolCall 块上无标志
                    // （实测仅 type/id/name/arguments 四字段），按用户裁决统一
                    // 归入工具桶；est_mcp_tool/mcp_calls 列留作前向预留。
                    let _name = block.get("name").and_then(|v| v.as_str()).unwrap_or("");
                    let est = est_block_tokens(Some(&serde_json::Value::Null))
                        + est_block_tokens(block.get("arguments"));
                    seg.est_builtin_tool += est;
                    seg.tool_calls += 1;
                }
                _ => {}
            }
        }
    }
    if let Some(results) = event.get("toolResults").and_then(|v| v.as_array()) {
        for r in results {
            seg.est_tool_results += est_block_tokens(Some(r));
        }
    }
    Some(seg)
}

/// 从 pi compaction_end 事件提取压缩记录（CompactionResult 字段）。
pub(crate) fn pi_compaction_record(
    event: &serde_json::Value,
) -> crate::usage_store::CompactionRecord {
    let num =
        |v: Option<&serde_json::Value>| v.and_then(|x| x.as_f64()).map(|x| x as u64).unwrap_or(0);
    let result = event.get("result");
    let usage = result.and_then(|r| r.get("usage"));
    let cost = usage
        .and_then(|u| u.get("cost"))
        .and_then(|c| c.get("total"))
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0);
    let summary_len = result
        .and_then(|r| r.get("summary"))
        .and_then(|v| v.as_str())
        .map(|s| s.chars().count())
        .unwrap_or(0) as u64;
    crate::usage_store::CompactionRecord {
        reason: event
            .get("reason")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string(),
        aborted: event
            .get("aborted")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        tokens_before: num(result.and_then(|r| r.get("tokensBefore"))),
        tokens_after: num(result.and_then(|r| r.get("estimatedTokensAfter"))),
        first_kept_entry_id: result
            .and_then(|r| r.get("firstKeptEntryId"))
            .and_then(|v| v.as_str())
            .map(str::to_string),
        summary_input: num(usage.and_then(|u| u.get("input"))),
        summary_output: num(usage.and_then(|u| u.get("output"))),
        summary_cost: cost,
        est_summary: ((summary_len as f64) / 2.5).ceil() as u64,
    }
}

/// v0.10.1 需求1 C-2：从 pi 的 `entry_appended` 里认出保温用量条目。
///
/// pi 为了让提示缓存不过期，会另外发调用，并以 `appendUsage` 往会话落盘里写一条
/// `type: "usage"`、`kind: "cache_warm"` 的条目。引擎把 `pi.appendUsage()` 开放给了扩展
///（文档里的示例 kind 是 `"subagent"`）——**只认 `kind == "cache_warm"`**（评审 B2-4），
/// 别的 kind 的用量不得以「保温花费」的名义进看板。除此外，别的条目（消息、换模型…）、
/// 回合事件、没有带用量数字的用量条目都不是这一类。
/// 用量数字按 pi 上报的原值取，缓存读取/写入单列——保温的输入大头通常落在缓存读取上。
pub(crate) fn pi_warm_usage(event: &serde_json::Value) -> Option<crate::usage_store::WarmUsage> {
    let entry = event.get("entry")?;
    if entry.get("type").and_then(|v| v.as_str()) != Some("usage") {
        return None;
    }
    if entry.get("kind").and_then(|v| v.as_str()) != Some("cache_warm") {
        return None;
    }
    let usage = entry.get("usage")?;
    let num = |key: &str| usage.get(key).and_then(|v| v.as_f64()).map(|v| v as u64);
    let input = num("input");
    let output = num("output");
    let cache_read = num("cacheRead");
    let cache_write = num("cacheWrite");
    let total_tokens = num("totalTokens");
    let total_cost = usage
        .get("cost")
        .and_then(|c| c.get("total"))
        .and_then(|v| v.as_f64());
    // 一个用量数字都没有就不记（记一行全 0 没有意义）
    if input.is_none()
        && output.is_none()
        && total_tokens.is_none()
        && total_cost.is_none()
        && cache_read.is_none()
        && cache_write.is_none()
    {
        return None;
    }
    Some(crate::usage_store::WarmUsage {
        kind: entry
            .get("kind")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string(),
        provider: entry
            .get("provider")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string(),
        model: entry
            .get("model")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string(),
        input_tokens: input.unwrap_or(0),
        output_tokens: output.unwrap_or(0),
        cache_read: cache_read.unwrap_or(0),
        cache_write: cache_write.unwrap_or(0),
        total_tokens: total_tokens.unwrap_or(0),
        total_cost: total_cost.unwrap_or(0.0),
        note: entry
            .get("note")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        // 条目 id 是账本的防重键（评审 B2-5）：同一个会话里同一个条目再送进来只记一笔。
        entry_id: entry
            .get("id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_string),
    })
}

/// 一个 pi 事件要记的账（v0.10.1 需求1 C-2 抽出）。连接循环里只管把账交下去，
/// 「哪类事件记哪本账」这段判断留在这里——能单测。
#[derive(Debug)]
pub(crate) enum UsageBooking {
    /// 回合分段（turn_end 带用量的那一下）
    Segment(crate::usage_store::SegmentUsage),
    /// 保温（entry_appended 里的用量条目）
    Warm(crate::usage_store::WarmUsage),
}

/// 按 pi 事件的类型决定记哪本账：turn_end → 回合分段；entry_appended 里的用量条目 → 保温。
/// 一个事件最多记一笔；别的事件不记。
pub(crate) fn book_pi_usage(
    event_type: &str,
    event: &serde_json::Value,
    context_window: Option<u64>,
    mut record: impl FnMut(UsageBooking),
) {
    if event_type == "turn_end" {
        if let Some(segment) = pi_segment_usage(event, context_window) {
            record(UsageBooking::Segment(segment));
        }
    } else if event_type == "entry_appended" {
        if let Some(warm) = pi_warm_usage(event) {
            record(UsageBooking::Warm(warm));
        }
    }
}

/// v0.10.1 需求1 D11 甲：一条引擎事件的归一化结果，加上这次得出的四类提示事件（开关开着的才发，
/// 映射在共享层 `NormalizedEvent::notice_events`——评审 R1-14：传输层不引用适配器模块）。
/// 压缩结束时归一化的结果是「终态分隔线 + 压缩结束状态」：提示排在两者之间——状态一到，界面上这条
/// 纯压缩的流就收了，排在它后面收不到；压缩花费正好画在分隔线下面，和重开会话时读出来的一样。
pub(crate) fn with_notice_events(
    mut events: Vec<crate::agent::normalized::NormalizedEvent>,
    notices: Vec<crate::session::SessionNotice>,
    switches: crate::session::NoticeSwitches,
) -> Vec<crate::agent::normalized::NormalizedEvent> {
    let mut notices = crate::agent::normalized::NormalizedEvent::notice_events(notices, switches);
    if notices.is_empty() {
        return events;
    }
    match events.iter().position(|event| {
        matches!(
            event,
            crate::agent::normalized::NormalizedEvent::CompactionStatus { active: false, .. }
        )
    }) {
        Some(at) => {
            for (offset, notice) in notices.drain(..).enumerate() {
                events.insert(at + offset, notice);
            }
        }
        None => events.append(&mut notices),
    }
    events
}

/// 估算口径：≈2.5 字符/token（中英混合粗估，构成对比用，非计费值）。
fn est_block_tokens(value: Option<&serde_json::Value>) -> u64 {
    let text = match value {
        Some(serde_json::Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
        None => return 0,
    };
    ((text.chars().count() as f64) / 2.5).ceil() as u64
}

/// 一条 pi 消息事件里消息的角色（`message.role`）。
fn user_message_role(event: &serde_json::Value) -> Option<&str> {
    event
        .get("message")
        .and_then(|m| m.get("role"))
        .and_then(|v| v.as_str())
}

/// 一条 pi 消息事件里用户消息的文本：文本块按行拼起来（没有文本块是空串）。
fn user_message_text(event: &serde_json::Value) -> String {
    event
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(|v| v.as_array())
        .map(|blocks| {
            blocks
                .iter()
                .filter_map(|block| {
                    if block.get("type").and_then(|v| v.as_str()) == Some("text") {
                        block
                            .get("text")
                            .and_then(|v| v.as_str())
                            .map(str::to_string)
                    } else {
                        None
                    }
                })
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default()
}

// ── 模型请求出错的日志行（v0.10.3 需求2 并入第 7 件）──────────────────────────────
// 12-22 早那次连接失败，限流 / 连接被重置 / 超时一共 164 次，应用日志里一个字都没有，
// 全靠逐个翻会话记录才数出来；从这里起，每一次模型请求出错都在应用日志里记一行：
// 哪个会话、什么错、第几次重试（对齐「先从日志取证」的规矩）。

/// 错误原文进日志的上限（字符）：日志不打整段正文，全文在会话记录里。
const MODEL_ERROR_LINE_MAX_CHARS: usize = 400;

/// 错误原文收成一行、截短：换行 / 制表压成空格，超长截断（不补省略号——排障
/// 看的是错误类型与要点，不是尾部）。
fn model_error_oneline(raw: &str) -> String {
    raw.chars()
        .map(|c| {
            if c == '\n' || c == '\r' || c == '\t' {
                ' '
            } else {
                c
            }
        })
        .take(MODEL_ERROR_LINE_MAX_CHARS)
        .collect()
}

/// turn_end 那一小轮是不是以模型错误收场（stopReason=error）；是的话记下错误原文——
/// 重试用尽 / 不再重试时（`model_request_error_log_line`）要用。不是错误收场 →
/// `None`，调用方拿它清掉上一个记着的错。
pub(crate) fn model_turn_error_message(
    events: &[NormalizedEvent],
    event: &serde_json::Value,
) -> Option<String> {
    let is_error = events.iter().any(|e| {
        matches!(
            e,
            NormalizedEvent::TurnComplete {
                reason: TurnEndReason::Error,
                ..
            }
        )
    });
    if !is_error {
        return None;
    }
    let cleaned = model_error_oneline(
        event
            .get("message")
            .and_then(|m| m.get("errorMessage"))
            .and_then(|v| v.as_str())
            .unwrap_or_default(),
    );
    Some(if cleaned.is_empty() {
        "未知错误".to_string()
    } else {
        cleaned
    })
}

/// 这条事件要不要记「模型请求出错」的日志、记的话行是什么；`consumed` = 记完把
/// turn_end 记下的出错清掉（调用方照做）。每一次出错只记一行：
/// - 会自动重试的在 `auto_retry_start` 记（它带着第几次重试、退避时长与错误原文）；
/// - 不再重试的（重试用尽 / 错误不可重试 / 没开重试）在 `agent_end` 带
///   `willRetry=false` 时记；
/// - 旧版 pi 的 agent_end 不带 willRetry：不记，防和 auto_retry_start 重复记同一次。
pub(crate) fn model_request_error_log_line(
    event_type: &str,
    event: &serde_json::Value,
    session_id: &str,
    turn_error: Option<&str>,
) -> (Option<String>, bool) {
    match event_type {
        "auto_retry_start" => {
            let attempt = event.get("attempt").and_then(|v| v.as_u64()).unwrap_or(0);
            let max = event
                .get("maxAttempts")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let delay = event.get("delayMs").and_then(|v| v.as_u64()).unwrap_or(0);
            let error = model_error_oneline(
                event
                    .get("errorMessage")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default(),
            );
            let error = if error.is_empty() {
                "未知错误"
            } else {
                &error
            };
            (
                Some(format!(
                    "[pi-rpc] 会话 {session_id} 模型出错（重试 {attempt}/{max}，{delay} ms 后）：{error}"
                )),
                false,
            )
        }
        "agent_end" if event.get("willRetry").and_then(|v| v.as_bool()) == Some(false) => (
            turn_error.map(|err| format!("[pi-rpc] 会话 {session_id} 模型出错（不再重试）：{err}")),
            turn_error.is_some(),
        ),
        _ => (None, false),
    }
}

pub(crate) fn normalize_pi_agent_event(
    event: &serde_json::Value,
    context_window: Option<u64>,
    pending_steers: &mut Vec<String>,
) -> Vec<NormalizedEvent> {
    let event_type = match event.get("type").and_then(|v| v.as_str()) {
        Some(t) => t,
        None => return vec![],
    };

    match event_type {
        // v0.8.0 需求10：上下文压缩生命周期——开始→状态指示；结束→状态清除
        // + phase_divider(compaction) 分隔线（进内容流，turn_complete 时随
        // content 一并提交，重载时由 pi_session 的 compaction 条目重建）。
        // v0.9.1 需求14：pi 主轮自动重试（agent-session _prepareRetry，RPC
        // 原样透传）——start（attempt/maxAttempts/delayMs/errorMessage）与
        // end（success/attempt/finalError）归一为状态事件；GUI 会话区显性
        // 展示「第 N/M 次重试中（原因）」直至最终失败原因。
        "auto_retry_start" | "auto_retry_end" => {
            let active = event_type == "auto_retry_start";
            vec![NormalizedEvent::AutoRetryStatus {
                active,
                attempt: event.get("attempt").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
                max_attempts: event
                    .get("maxAttempts")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0) as u32,
                delay_ms: event.get("delayMs").and_then(|v| v.as_u64()).unwrap_or(0),
                error_message: event
                    .get("errorMessage")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
                success: event
                    .get("success")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
                final_error: event
                    .get("finalError")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
            }]
        }
        // v0.9.8 需求7 补充轮：摘要生成的重试（压缩、分支摘要的模型调用失败后
        // 重试）与主轮重试同一呈现——复用 auto_retry_status，界面显示
        // 「第 N/M 次重试（原因）」。
        // - scheduled：进行态（次数 / 上限 / 延迟 / 原因）。
        // - finished：清除进行态。该事件不带成败，成败由随后的 compaction_end
        //   呈现；这里 success=false 且不带 final_error——前端只清横幅，不记
        //   失败、不翻工具卡。
        "summarization_retry_scheduled" => vec![NormalizedEvent::AutoRetryStatus {
            active: true,
            attempt: event.get("attempt").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
            max_attempts: event
                .get("maxAttempts")
                .and_then(|v| v.as_u64())
                .unwrap_or(0) as u32,
            delay_ms: event.get("delayMs").and_then(|v| v.as_u64()).unwrap_or(0),
            error_message: event
                .get("errorMessage")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
            success: false,
            final_error: None,
        }],
        "summarization_retry_finished" => vec![NormalizedEvent::AutoRetryStatus {
            active: false,
            attempt: 0,
            max_attempts: 0,
            delay_ms: 0,
            error_message: String::new(),
            success: false,
            final_error: None,
        }],
        "compaction_start" | "compaction_end" => {
            let active = event_type == "compaction_start";
            let reason = event
                .get("reason")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            if active {
                vec![
                    NormalizedEvent::PhaseDivider {
                        phase: "compaction".to_string(),
                        title: "上下文压缩中…".to_string(),
                    },
                    NormalizedEvent::CompactionStatus {
                        active: true,
                        reason,
                    },
                ]
            } else {
                // v0.9.1 需求3 #2：compaction_end 自带 aborted/errorMessage 字段
                // （失败路径 agent-session.ts catch 分支），三态呈现——此前一律
                // 「已压缩」把失败静默吞掉。
                let aborted = event
                    .get("aborted")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let error_message = event
                    .get("errorMessage")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string());
                let title = if error_message.is_some() {
                    "上下文压缩失败".to_string()
                } else if aborted {
                    "上下文压缩已取消".to_string()
                } else {
                    "上下文已压缩".to_string()
                };
                let mut events = vec![
                    // v0.9.6 需求1：终态 divider 在前、status(false) 在后（与
                    // compaction_start 的 [divider, status] 对称）。旧序（status
                    // 先到）触发前端「纯压缩流终结」drop 后，终态 divider 又经
                    // canStartContinuationStream 自动起一条无人终结的新流——
                    // 「上下文压缩中...」灰字永挂（用户实测手动压缩后卡住）。
                    // 调序后：divider 先到原位替换 title（流仍在），status 后到
                    // 再终结——提交缓存的 title 也已是终态。
                    NormalizedEvent::PhaseDivider {
                        phase: "compaction".to_string(),
                        title,
                    },
                    NormalizedEvent::CompactionStatus {
                        active: false,
                        reason,
                    },
                ];
                if let Some(error) = error_message {
                    // recoverable：压缩失败不中断会话，用户可重试（手动压缩/下一
                    // 轮阈值触发自动重试）。
                    // 收口批（待核查项 T1）：引擎原话（"Compaction failed: …"）经
                    // engine_error_message 换成人话再上屏——与压缩命令被拒那条路
                    // 同一个映射；此前这里原样透传，回合进行中压缩失败时英文原话
                    // 直接出现在分隔线下面。
                    events.push(NormalizedEvent::Error {
                        message: engine_error_message(&error),
                        recoverable: true,
                    });
                }
                events
            }
        }

        // -- Streaming text/thinking from assistant message ---------------
        "message_update" => {
            let ame = match event.get("assistantMessageEvent") {
                Some(v) => v,
                None => return vec![],
            };
            let sub_type = ame.get("type").and_then(|v| v.as_str()).unwrap_or_default();
            match sub_type {
                "text_delta" => {
                    let delta = ame
                        .get("delta")
                        .and_then(|v| v.as_str())
                        .unwrap_or_default();
                    if delta.is_empty() {
                        vec![]
                    } else {
                        vec![NormalizedEvent::TextDelta {
                            delta: delta.to_string(),
                        }]
                    }
                }
                "thinking_delta" => {
                    let delta = ame
                        .get("delta")
                        .and_then(|v| v.as_str())
                        .unwrap_or_default();
                    if delta.is_empty() {
                        vec![]
                    } else {
                        vec![NormalizedEvent::Thinking {
                            delta: delta.to_string(),
                        }]
                    }
                }
                _ => vec![],
            }
        }

        // -- Tool execution lifecycle -------------------------------------
        "tool_execution_start" => {
            // v0.9.4 需求12 测试期诊断（用户实测：长命令执行期间前端无工具卡
            // ——需区分「pi 未发 start」与「hub→前端链路丢」）。dev 终端可见。
            log::info!(
                "[tool-visibility] tool_execution_start call_id={} tool={}",
                event
                    .get("toolCallId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("?"),
                event
                    .get("toolName")
                    .and_then(|v| v.as_str())
                    .unwrap_or("?"),
            );
            let call_id = event
                .get("toolCallId")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let tool = event
                .get("toolName")
                .and_then(|v| v.as_str())
                .unwrap_or("tool")
                .to_string();
            let input = event
                .get("args")
                .cloned()
                .unwrap_or(serde_json::Value::Null);
            if call_id.is_empty() {
                vec![]
            } else {
                let interactions = interaction_requests_from_tool_call(&call_id, &tool, &input);
                if interactions.is_empty() {
                    let view = crate::agent::tool_view::classify_tool_view_for(
                        "jishu-self",
                        &tool,
                        &input,
                    );
                    vec![NormalizedEvent::ToolUseStart {
                        call_id,
                        tool,
                        input,
                        view: Some(view),
                    }]
                } else {
                    // Pi follows this tool start with an extension_ui_request
                    // carrying the real response id. Emitting an interaction
                    // here creates a duplicate, non-answerable question.
                    vec![]
                }
            }
        }
        "tool_execution_update" => {
            // v0.9.4 需求8：工具执行中间进度（bash 类长时工具的流式输出
            // 快照）。pi 的 partialResult 是 AgentToolResult 形状——文本在
            // content[].text（tools/bash.ts emitOutputUpdate），兜底直出
            // output 字符串字段；均无则不发（不猜形状）。高频事件，前端
            // event-pipeline 侧 per call_id 节流。
            let call_id = event
                .get("toolCallId")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let partial = event.get("partialResult");
            let text: Option<String> = partial.and_then(|p| {
                if let Some(arr) = p.get("content").and_then(|v| v.as_array()) {
                    let mut s = String::new();
                    for item in arr {
                        if let Some(t) = item.get("text").and_then(|v| v.as_str()) {
                            s.push_str(t);
                        }
                    }
                    if !s.is_empty() {
                        Some(s)
                    } else {
                        None
                    }
                } else {
                    p.get("output")
                        .and_then(|v| v.as_str())
                        .map(|t| t.to_string())
                }
            });
            if call_id.is_empty() {
                vec![]
            } else {
                match text {
                    None => vec![],
                    Some(partial_output) => vec![NormalizedEvent::ToolUseProgress {
                        call_id,
                        partial_output,
                    }],
                }
            }
        }
        "tool_execution_end" => {
            let call_id = event
                .get("toolCallId")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let is_error = event
                .get("isError")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let result = event
                .get("result")
                .cloned()
                .unwrap_or(serde_json::Value::Null);
            // 需求12 二轮：结构化 details 原样透传（rpiv-todo 全量快照等）——
            // 与 output 的文本提取互不影响。
            let details = result
                .get("details")
                .filter(|d| d.is_object() && !d.as_object().map(|o| o.is_empty()).unwrap_or(false))
                .cloned();
            // v0.9.4 需求8 测试期修复：pi 的 result 同为 AgentToolResult 形态
            //（文本在 content[].text，与 update 的 partialResult 同源）——原样
            // 透传导致前端结果区显示原始 JSON（用户截图实证）。提取文本后以
            // 字符串透传；非该形状（如 MCP 工具自带结构）保持原样不猜。
            let output = match result {
                serde_json::Value::Null => serde_json::Value::Null,
                ref v @ serde_json::Value::Object(_) => {
                    let text = v.get("content").and_then(|c| c.as_array()).map(|arr| {
                        let mut s = String::new();
                        for item in arr {
                            if let Some(t) = item.get("text").and_then(|x| x.as_str()) {
                                s.push_str(t);
                            }
                        }
                        s
                    });
                    match text {
                        Some(t) if !t.is_empty() => serde_json::Value::String(t),
                        _ => v.clone(),
                    }
                }
                other => other,
            };
            if call_id.is_empty() {
                vec![]
            } else {
                vec![NormalizedEvent::ToolUseResult {
                    call_id,
                    output,
                    is_error,
                    details,
                }]
            }
        }

        // -- Turn lifecycle -----------------------------------------------
        "turn_end" => {
            let stop_reason = event
                .get("message")
                .and_then(|m| m.get("stopReason"))
                .and_then(|v| v.as_str())
                .unwrap_or("end_turn");
            // When stopReason is "toolUse", the turn ended because the LLM
            // requested a tool call.  Pi will execute the tool and continue
            // the conversation (generating more text_delta events).  We must
            // NOT emit TurnComplete here — otherwise the frontend drops the
            // streaming state and discards all subsequent events.
            if stop_reason == "toolUse" {
                return vec![];
            }
            let reason = match stop_reason {
                "aborted" => TurnEndReason::Aborted,
                "max_tokens" => TurnEndReason::MaxTokens,
                "error" => TurnEndReason::Error,
                _ => TurnEndReason::Complete,
            };
            vec![NormalizedEvent::TurnComplete {
                reason,
                usage: pi_turn_usage(event, context_window),
            }]
        }

        // -- Session header (emitted in --mode json print mode) -----------
        "session" => {
            if let Some(sid) = event.get("id").and_then(|v| v.as_str()) {
                vec![NormalizedEvent::SessionResolved {
                    session_id: sid.to_string(),
                }]
            } else {
                vec![]
            }
        }

        // -- Steer injection marker --------------------------------------
        // Pi emits `message_start`/`message_end` with `role=user` for a
        // queued steer at the moment it is delivered (typically at a tool-call
        // gap, mid-turn). Surface the steer text so the frontend can split the
        // accumulated assistant content at the injection point and interleave
        // the steer between the two assistant segments — matching the order Pi
        // persists to the session JSONL. The companion `message_end` carries
        // the same payload; one marker per steer is enough, so only
        // `message_start` is converted. Assistant `message_start`
        // (role=assistant) is still ignored: the assistant content arrives
        // incrementally via `message_update` above.
        //
        // v0.10.0 流式消息消失修复（原「需求4」）：引导的登记留到它的 `message_end` 再销（见下面 message_end
        // 分支）——同一对 start / end 紧挨着到，start 只负责把它标成「已引导」。
        "message_start" => {
            // 助手消息开始：引擎在这时就带着这一条用的 provider / model（第一个字出来之前）。
            // 回话里换了模型（上一轮之后人在输入框里换的、或引擎自己退到了备用模型）都从这里报出来。
            if user_message_role(event) == Some("assistant") {
                let message = event.get("message");
                let field = |key: &str| {
                    message
                        .and_then(|m| m.get(key))
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                };
                if let (Some(provider), Some(model)) = (field("provider"), field("model")) {
                    return vec![NormalizedEvent::ReplyModel { provider, model }];
                }
                return vec![];
            }
            if user_message_role(event) != Some("user") {
                return vec![];
            }
            let content = user_message_text(event);
            if content.is_empty() {
                return vec![];
            }
            // v0.8.0 需求10 修复：pi 对**每条**送达的用户消息都回显
            // message_start(role=user)——含正常 prompt 与压缩前排队的消息；
            // 只有经 Steer 命令注入的文本才是真正的引导（连接循环登记，
            // 此处按文匹配消费），否则会把用户消息误标为「已引导」并重复渲染。
            match pending_steers.iter().position(|s| s == &content) {
                Some(_) => vec![NormalizedEvent::SteerInjected { content }],
                None => vec![],
            }
        }

        // -- 用户消息进了会话历史 ------------------------------------------
        // pi 在 message_end(role=user) 时把这条消息落盘（与落地账销账同一个时刻）。
        // 引导（经 Steer 命令注入的文本）在它的 message_start 已经以 SteerInjected
        // 交过，这里只销登记；其余用户消息——本轮的 prompt、排队后送达的 follow-up——
        // 以 UserMessage 交给界面：直播区的用户气泡以它为准（v0.10.0 流式消息消失修复，原「需求4」，公司
        // 实测反馈「流式输出阶段用户消息消失」）。
        "message_end" => {
            if user_message_role(event) != Some("user") {
                return vec![];
            }
            let content = user_message_text(event);
            if content.is_empty() {
                return vec![];
            }
            if let Some(idx) = pending_steers.iter().position(|s| s == &content) {
                pending_steers.remove(idx);
                return vec![];
            }
            NormalizedEvent::user_message(&content)
                .into_iter()
                .collect()
        }

        // 需求1 A7：thinking 级别变更（Pi clamp 后的生效值）。
        "thinking_level_changed" => {
            let level = event
                .get("level")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            if level.is_empty() {
                vec![]
            } else {
                vec![NormalizedEvent::ThinkingLevelChanged { level }]
            }
        }

        // All other event types (agent_start, agent_end, turn_start,
        // message_end) are ignored (tool_execution_update is mapped to
        // ToolUseProgress — see the branch above).
        _ => vec![],
    }
}
