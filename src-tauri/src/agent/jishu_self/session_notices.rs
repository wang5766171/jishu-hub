//! v0.10.1 需求1 D11 甲：会话里的四类「花费 / 损失」提示——**判定逻辑**（本适配器的私有知识）。
//!
//! 缓存未命中 / 保温花费 / 压缩花费 / 推理丢失。引擎（pi）只在它自己的**终端界面**里算这四类
//! （`modes/interactive/interactive-mode.ts`），开关 `settings.notices.*` 也只在那里被消费；hub 走的是
//! RPC 通道，界面上从来没有这四类。你定了 D11 甲：在 hub 的会话里也显示，开关跟着做。
//!
//! 做法：**照引擎的规则在这里移植一份判定，直播和历史喂同一段代码**。
//! - 直播：transport 经适配器契约（`TransportAdapter::session_notice_source`，R1-14）把引擎事件交给
//!   [`NoticeTracker`]，得出的 [`SessionNotice`] 以 `NormalizedEvent::Notice` 交给前端；
//! - 历史：`pi_session` 读会话文件时把条目交给同一个 [`NoticeTracker`]，得出的提示作为内容块
//!   挂在它所属的那条消息上（重开会话时还在）。
//!
//! 纯数据类型（`SessionNotice` / `NoticeKind` / `NoticeSwitches`）是共享契约，定义在
//! `crate::session`（评审 R1-14：共享层不得反过来引用适配器目录），这里经 re-export 引用。
//!
//! 规则（都来自引擎，改这里之前先看 `core/cache-stats.ts` 和 interactive-mode.ts 的四个 `maybeShow…`）：
//! - **缓存未命中**：这一条回复「本来该从缓存读到的 token」= 上一条请求的提示大小和这一条提示大小取小，
//!   减去这一条实际从缓存读到的；超过 1024（缓存断点粒度的噪声）才算一次未命中；
//!   **2 万个 token 以上、或多花了 0.1 美元以上才提示**。提示里写三件可观察的事：重新计费的 token 数、
//!   多花的钱、是换了模型还是空闲了很久（5 分钟以上）。压缩 / 分支摘要之后重新算；保温那一次请求也算
//!   「上一条请求」。从不报告缓存的渠道（缓存读写一直是 0）不算。
//! - **保温花费**：保温的用量条目，一条一笔，美元，照引擎报的数。
//! - **压缩花费**：压缩（分支摘要）带了用量就有：计费的 token 数（输入 + 输出 + 缓存读 + 缓存写）和钱。
//! - **推理丢失**：助手回复的诊断里有提供商「扣下了没送回模型」的推理块——只提示**比上一条回复多出来**
//!   的条数（同一个原因、计数没涨就不重复提示：提供商会把之前扣下的每一条在之后的每次请求里再报一遍）。
//!
//! 判定不受开关影响：开关只决定画不画（`NoticeSwitches`）——这样把开关从关拨到开之后重开会话，
//! 以前的提示也在。

use std::collections::HashMap;

use serde_json::Value;

// 评审 R1-14：纯数据类型挪到了共享层（crate::session）。re-export 让适配器内的老引用
// （pi_session、config、本文件）路径不变；共享层不反向依赖这里。
pub use crate::session::{NoticeKind, NoticeSwitches, SessionNotice};

/// 缓存断点粒度的噪声：一条回复少读到的 token 不超过这个数不算未命中（引擎 `NOISE_FLOOR_TOKENS`）。
const NOISE_FLOOR_TOKENS: u64 = 1024;
/// 少读了这么多 token 以上才值得提示（引擎 `addCacheMissNotice`）。
const NOTICE_MIN_TOKENS: u64 = 20_000;
/// 多花了这么多钱以上才值得提示。
const NOTICE_MIN_COST: f64 = 0.1;

/// 引擎设置里这四个开关所在的键（`settings.notices`）。
pub const NOTICES_SETTING_KEY: &str = "notices";

/// 引擎设置里 `notices.*` 的四个键和它们各管哪一类。
pub const NOTICE_KEYS: [(&str, NoticeKind); 4] = [
    ("cacheMisses", NoticeKind::CacheMiss),
    ("cacheWarming", NoticeKind::CacheWarming),
    ("compactionCosts", NoticeKind::CompactionCost),
    ("reasoningDrops", NoticeKind::ReasoningDrop),
];

/// 引擎的诊断类型 → 哪一类块被扣下了、叫什么（引擎 `REASONING_DROP_DIAGNOSTICS`）。
const REASONING_DROP_DIAGNOSTICS: [(&str, &str, &str, [&str; 2]); 2] = [
    (
        "anthropic_input_transformations",
        "Anthropic",
        "thinking_dropped",
        ["thinking block", "thinking blocks"],
    ),
    (
        "openai_input_transformations",
        "OpenAI",
        "reasoning",
        ["reasoning item", "reasoning items"],
    ),
];

/// 从一份设置（`load_jishu_config` 的结果，或任何 JSON 对象）里读四个开关。
/// 键名和引擎设置里的 `notices.*` 一样；缺的、不是布尔的都当关（引擎默认也全关）。
pub fn switches_from_settings(settings: &Value) -> NoticeSwitches {
    let flag = |key: &str| {
        settings
            .get(NOTICES_SETTING_KEY)
            .and_then(|notices| notices.get(key))
            .and_then(Value::as_bool)
            .unwrap_or(false)
    };
    NoticeSwitches {
        cache_misses: flag("cacheMisses"),
        cache_warming: flag("cacheWarming"),
        compaction_costs: flag("compactionCosts"),
        reasoning_drops: flag("reasoningDrops"),
    }
}

/// 引擎一条回复报的用量，只取判定要用的。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Usage {
    pub input: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub output: u64,
    pub cost_input: f64,
    pub cost_cache_read: f64,
    pub cost_cache_write: f64,
    pub cost_total: f64,
}

impl Usage {
    /// 从引擎的 `usage` 对象读（回复上的、保温条目上的、压缩条目上的都是同一个形状）；不是对象就不认。
    pub fn from_pi(value: Option<&Value>) -> Option<Self> {
        let value = value?;
        if !value.is_object() {
            return None;
        }
        let num = |key: &str| value.get(key).and_then(Value::as_f64).unwrap_or(0.0);
        let cost = |key: &str| {
            value
                .get("cost")
                .and_then(|cost| cost.get(key))
                .and_then(Value::as_f64)
                .unwrap_or(0.0)
        };
        Some(Self {
            input: num("input") as u64,
            cache_read: num("cacheRead") as u64,
            cache_write: num("cacheWrite") as u64,
            output: num("output") as u64,
            cost_input: cost("input"),
            cost_cache_read: cost("cacheRead"),
            cost_cache_write: cost("cacheWrite"),
            cost_total: cost("total"),
        })
    }

    /// 这一条请求的提示大小：不读缓存时要付钱的全部内容。
    fn prompt_tokens(&self) -> u64 {
        self.input + self.cache_read + self.cache_write
    }
}

/// 扫描到这一条为止，最后一次请求的样子——它的提示大小本该都在缓存里。
#[derive(Clone, Debug, PartialEq)]
struct PreviousRequest {
    prompt_tokens: u64,
    model_key: String,
    timestamp_ms: i64,
    /// 这一段扫描里之前有没有哪条请求报告过缓存活动。从不报告缓存的渠道上「缓存读写为 0」什么也不说明；
    /// 报告过之后为 0 才是一次整个没读到。
    reported_cache: bool,
}

/// 跟踪一场会话的状态：上一条请求、各模型读到缓存时的单价、上一条回复丢了几块推理。
#[derive(Default)]
pub struct NoticeTracker {
    prev: Option<PreviousRequest>,
    /// `提供商/模型` → 每读一个缓存 token 的钱。引擎这里查价目表；hub 的后端手里没有，记这场会话里见过的。
    learned_read_price: HashMap<String, f64>,
    /// 上一条回复的推理丢失：诊断类型、条数。
    last_drop: Option<(&'static str, u32)>,
}

impl NoticeTracker {
    /// 一条助手回复：得出「缓存未命中」「推理丢失」两种提示（0 ~ 2 条，未命中在前），同时推进跟踪状态。
    /// `message` 是引擎的 AssistantMessage（直播在 `message_end` 事件的 `message` 里，历史在会话条目的
    /// `message` 里，形状相同）。没有用量、或提示大小为 0 的那条（失败收场、渠道不报用量）不参与缓存判定，
    /// 「上一条请求」原样留着（引擎也是这样）。
    pub fn observe_assistant(&mut self, message: &Value) -> Vec<SessionNotice> {
        let diagnostics = message
            .get("diagnostics")
            .and_then(Value::as_array)
            .map(|items| items.as_slice())
            .unwrap_or(&[]);
        let dropped = dropped_reasoning(diagnostics);

        let Some(usage) =
            Usage::from_pi(message.get("usage")).filter(|usage| usage.prompt_tokens() > 0)
        else {
            self.last_drop = dropped.as_ref().map(|d| (d.diagnostic, d.count));
            return Vec::new();
        };
        let model_key = model_key(message);
        let timestamp_ms = message
            .get("timestamp")
            .and_then(Value::as_i64)
            .unwrap_or(0);

        let mut notices = Vec::new();
        if let Some(miss) = self.detect_miss(&usage, &model_key, timestamp_ms) {
            let mut notice = SessionNotice::new(NoticeKind::CacheMiss);
            notice.tokens = Some(miss.missed_tokens);
            notice.cost = Some(miss.missed_cost);
            notice.idle_ms = Some(miss.idle_ms);
            notice.model_changed = Some(miss.model_changed);
            notices.push(notice);
        }
        if let Some(drop) = &dropped {
            let is_new = self
                .last_drop
                .map(|(diagnostic, count)| diagnostic != drop.diagnostic || drop.count > count)
                .unwrap_or(true);
            if is_new {
                let mut notice = SessionNotice::new(NoticeKind::ReasoningDrop);
                notice.tokens = Some(drop.count as u64);
                notice.provider = Some(drop.provider.to_string());
                notice.noun = Some(drop.noun.map(str::to_string));
                notice.reasons = drop.reasons.clone();
                notices.push(notice);
            }
        }

        if usage.cache_read > 0 {
            self.learned_read_price.insert(
                model_key.clone(),
                usage.cost_cache_read / usage.cache_read as f64,
            );
        }
        self.prev = Some(PreviousRequest {
            prompt_tokens: usage.prompt_tokens(),
            model_key,
            timestamp_ms,
            reported_cache: self
                .prev
                .as_ref()
                .map(|p| p.reported_cache)
                .unwrap_or(false)
                || usage.cache_read + usage.cache_write > 0,
        });
        self.last_drop = dropped.as_ref().map(|d| (d.diagnostic, d.count));
        // 被打断、出错收场的回复不提示（引擎也是）：它报的用量是半截的。上面两格已经算过、状态已经推进，
        // 只是不拿出来——它仍然是后面那一条的「上一条请求」。
        if !reply_finished(message) {
            notices.clear();
        }
        notices
    }

    /// 压缩或分支摘要：上下文名正言顺地变了，下一条回复的提示是新内容、不是重新计费——重置「上一条请求」。
    /// 带了用量就有一条压缩花费（计费的 token 数 = 输入 + 输出 + 缓存读 + 缓存写）。
    pub fn observe_compaction(&mut self, usage: Option<&Value>) -> Option<SessionNotice> {
        self.prev = None;
        let usage = Usage::from_pi(usage)?;
        let mut notice = SessionNotice::new(NoticeKind::CompactionCost);
        notice.tokens = Some(usage.input + usage.output + usage.cache_read + usage.cache_write);
        notice.cost = Some(usage.cost_total);
        Some(notice)
    }

    /// 保温的用量条目：一条保温花费，并把这一次保温记成「上一条请求」（它刚刷新过缓存）。
    /// 读缓存的单价也跟着记下来（保温读的全是缓存，是这次会话里最干净的一次观察）。
    pub fn observe_warm(&mut self, entry: &Value) -> Option<SessionNotice> {
        let usage = Usage::from_pi(entry.get("usage"))?;
        let timestamp_ms = entry
            .get("timestamp")
            .and_then(Value::as_str)
            .and_then(|ts| chrono::DateTime::parse_from_rfc3339(ts).ok())
            .map(|ts| ts.timestamp_millis())
            .unwrap_or(0);
        let prompt_tokens = usage.prompt_tokens();
        if prompt_tokens > 0 {
            let model_key = model_key(entry);
            if usage.cache_read > 0 {
                self.learned_read_price.insert(
                    model_key.clone(),
                    usage.cost_cache_read / usage.cache_read as f64,
                );
            }
            self.prev = Some(PreviousRequest {
                prompt_tokens,
                model_key,
                timestamp_ms,
                reported_cache: true,
            });
        }
        let mut notice = SessionNotice::new(NoticeKind::CacheWarming);
        notice.cost = Some(usage.cost_total);
        notice.note = entry
            .get("note")
            .and_then(Value::as_str)
            .filter(|note| !note.is_empty())
            .map(str::to_string);
        Some(notice)
    }

    fn detect_miss(&self, usage: &Usage, model_key: &str, timestamp_ms: i64) -> Option<CacheMiss> {
        let prev = self.prev.as_ref()?;
        let prompt_tokens = usage.prompt_tokens();
        // 缓存读写为 0：之前报告过缓存活动才是整个没读到；从不报告缓存的渠道上这什么都不说明。
        if prompt_tokens == 0 || (usage.cache_read + usage.cache_write == 0 && !prev.reported_cache)
        {
            return None;
        }
        let missed_tokens = prev
            .prompt_tokens
            .min(prompt_tokens)
            .saturating_sub(usage.cache_read);
        if missed_tokens <= NOISE_FLOOR_TOKENS {
            return None;
        }
        // 多花的钱 = 没读到的 token 按实付单价（输入 / 缓存写）算了，而不是按读缓存的单价。
        // 没读到的 token 只会落在输入或缓存写这两格里，实付单价就从这条回复自己的费用里算。
        let paid_tokens = usage.input + usage.cache_write;
        let paid_per_token = if paid_tokens > 0 {
            (usage.cost_input + usage.cost_cache_write) / paid_tokens as f64
        } else {
            0.0
        };
        let read_per_token = if usage.cache_read > 0 {
            usage.cost_cache_read / usage.cache_read as f64
        } else {
            self.learned_read_price
                .get(model_key)
                .copied()
                .unwrap_or(0.0)
        };
        let missed_cost = missed_tokens as f64 * (paid_per_token - read_per_token).max(0.0);
        if missed_tokens < NOTICE_MIN_TOKENS && missed_cost < NOTICE_MIN_COST {
            return None;
        }
        Some(CacheMiss {
            missed_tokens,
            missed_cost,
            idle_ms: (timestamp_ms - prev.timestamp_ms).max(0) as u64,
            model_changed: model_key != prev.model_key,
        })
    }
}

struct CacheMiss {
    missed_tokens: u64,
    missed_cost: f64,
    idle_ms: u64,
    model_changed: bool,
}

/// `提供商/模型`：判断「这一条是不是换了模型」用。
fn model_key(value: &Value) -> String {
    format!(
        "{}/{}",
        value.get("provider").and_then(Value::as_str).unwrap_or(""),
        value.get("model").and_then(Value::as_str).unwrap_or("")
    )
}

/// 这条回复是正常收场的：不是被打断、也不是出错。
fn reply_finished(message: &Value) -> bool {
    !matches!(
        message.get("stopReason").and_then(Value::as_str),
        Some("aborted" | "error")
    )
}

struct DroppedReasoning<'a> {
    /// 引擎给这个诊断类型的名字；要拿去和上一条回复比。
    diagnostic: &'static str,
    provider: &'static str,
    noun: [&'a str; 2],
    count: u32,
    reasons: Vec<String>,
}

/// 助手回复的诊断里，提供商扣下了没送回模型的推理块（引擎 `getDroppedReasoning`）：
/// 第一个带「扣下的块」的诊断说了算；没有就说没有。
fn dropped_reasoning(diagnostics: &[Value]) -> Option<DroppedReasoning<'_>> {
    for diagnostic in diagnostics {
        let Some((diagnostic_type, provider, dropped_type, noun)) = REASONING_DROP_DIAGNOSTICS
            .iter()
            .find(|(kind, ..)| diagnostic.get("type").and_then(Value::as_str) == Some(*kind))
        else {
            continue;
        };
        let Some(transformations) = diagnostic
            .get("details")
            .and_then(|details| details.get("transformations"))
            .and_then(Value::as_array)
        else {
            continue;
        };
        let dropped: Vec<&Value> = transformations
            .iter()
            .filter(|transformation| {
                transformation.get("type").and_then(Value::as_str) == Some(dropped_type)
            })
            .collect();
        if dropped.is_empty() {
            continue;
        }
        let mut reasons: Vec<String> = Vec::new();
        for transformation in &dropped {
            let reason = transformation
                .get("reason")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_default();
            if !reason.is_empty() && !reasons.contains(&reason) {
                reasons.push(reason);
            }
        }
        return Some(DroppedReasoning {
            diagnostic: diagnostic_type,
            provider,
            noun: *noun,
            count: dropped.len() as u32,
            reasons,
        });
    }
    None
}

/// 直播：一条引擎事件能得出的提示。
///
/// - `message_end`（助手）：缓存未命中、推理丢失；
/// - `compaction_end`（没取消、没出错）：压缩花费；
/// - `entry_appended`（保温用量条目）：保温花费。
///
/// 别的事件不推进状态——判定要用的信息这三个事件里都有。开关不在这里管：调用方按 `NoticeSwitches` 挑。
pub fn notices_from_pi_event(
    event_type: &str,
    event: &Value,
    tracker: &mut NoticeTracker,
) -> Vec<SessionNotice> {
    match event_type {
        "message_end" => {
            let is_assistant = event
                .get("message")
                .and_then(|message| message.get("role"))
                .and_then(Value::as_str)
                == Some("assistant");
            if !is_assistant {
                return Vec::new();
            }
            let Some(message) = event.get("message") else {
                return Vec::new();
            };
            tracker.observe_assistant(message)
        }
        "compaction_end" => {
            // 取消、出错的压缩引擎不带 result：照样重置「上一条请求」，只是没有花费。
            let usage = event.get("result").and_then(|result| result.get("usage"));
            tracker.observe_compaction(usage).into_iter().collect()
        }
        "entry_appended" => {
            // 保温条目：type 是 "usage" 且 kind 是 "cache_warm"；别的条目不推进（评审 B2-12：
            // 判定和取值一步完成，不先 is_warm 再 unwrap 取回同一个值）。
            let entry = event.get("entry").filter(|entry| {
                entry.get("type").and_then(Value::as_str) == Some("usage")
                    && entry.get("kind").and_then(Value::as_str) == Some("cache_warm")
            });
            match entry {
                Some(entry) => tracker.observe_warm(entry).into_iter().collect(),
                None => Vec::new(),
            }
        }
        _ => Vec::new(),
    }
}

impl NoticeTracker {
    /// 会话文件里的一个条目。和直播的 [`notices_from_pi_event`] 是同一段判定，只是包装不同：回复在
    /// `message` 条目里（旧的会话文件写成 `message_start` / `message_end`）、压缩是 `compaction` 条目、
    /// 保温是 `usage` 条目。分支摘要（`branch_summary`）和压缩一样让上下文名正言顺地变了——照样重置，
    /// 但 hub 不显示它，没有提示。
    pub fn observe_entry(&mut self, entry: &Value) -> Vec<SessionNotice> {
        match entry.get("type").and_then(Value::as_str) {
            Some("message") | Some("message_start") | Some("message_end") => {
                let is_assistant = entry
                    .get("message")
                    .and_then(|message| message.get("role"))
                    .and_then(Value::as_str)
                    == Some("assistant");
                if !is_assistant {
                    return Vec::new();
                }
                entry
                    .get("message")
                    .map(|message| self.observe_assistant(message))
                    .unwrap_or_default()
            }
            Some("compaction") => self
                .observe_compaction(entry.get("usage"))
                .into_iter()
                .collect(),
            Some("branch_summary") => {
                self.observe_compaction(None);
                Vec::new()
            }
            Some("usage") if entry.get("kind").and_then(Value::as_str) == Some("cache_warm") => {
                self.observe_warm(entry).into_iter().collect()
            }
            _ => Vec::new(),
        }
    }
}

/// 会话文件（一行一个条目）从头走到尾：跟踪器走到了最后一条，途中的提示按先后交回去。
/// 历史装载用它把提示插到消息里；直播开播前只要它的跟踪器（见 [`tracker_at_end_of_session`]）。
pub fn replay_session_entries(content: &str) -> (NoticeTracker, Vec<SessionNotice>) {
    let mut tracker = NoticeTracker::default();
    let mut notices = Vec::new();
    for line in content.lines().filter(|line| !line.trim().is_empty()) {
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        notices.extend(tracker.observe_entry(&entry));
    }
    (tracker, notices)
}

/// 直播开播前：把这场会话文件里的条目走一遍，只留跟踪器——重开会话之后的第一条回复也能判未命中
/// （引擎的终端界面每次也是从整个会话算）。新会话还没有文件、读不了：从一个新的跟踪器开始。
pub fn tracker_at_end_of_session(session_id: &str) -> NoticeTracker {
    let Some(agent_dir) = super::paths::agent_dir().ok() else {
        return NoticeTracker::default();
    };
    let Some(path) = super::pi_session::find_pi_session_file_in_agent_dir(&agent_dir, session_id)
    else {
        return NoticeTracker::default();
    };
    std::fs::read_to_string(path)
        .map(|content| replay_session_entries(&content).0)
        .unwrap_or_default()
}

/// 适配器契约（评审 R1-14）：transport 经 `TransportAdapter::session_notice_source` 拿判定入口，
/// 直播的每条引擎事件经这里喂给跟踪器。
impl crate::agent::SessionNoticeJudger for NoticeTracker {
    fn observe_event(&mut self, event_type: &str, event: &Value) -> Vec<SessionNotice> {
        notices_from_pi_event(event_type, event, self)
    }
}

/// 把一条提示接到一串内容块的末尾。连着的两次保温合成一条（钱累加）——引擎的终端界面只在
/// 「上一条就是保温提示、注解也一样」时合并，这里按同样的条件。直播和历史都从这里接。
pub fn append_notice(blocks: &mut Vec<crate::session::ContentBlock>, notice: SessionNotice) {
    if let Some(crate::session::ContentBlock::Notice { notice: previous }) = blocks.last_mut() {
        if previous.kind == NoticeKind::CacheWarming
            && notice.kind == NoticeKind::CacheWarming
            && previous.note == notice.note
        {
            previous.merge_warm(&notice);
            return;
        }
    }
    blocks.push(crate::session::ContentBlock::Notice { notice });
}

/// 历史消息里只留开关开着的提示。判定在读文件时已经算完——开关只管画不画，所以把它从关拨到开之后
/// 重开会话，以前的提示也在。
pub fn retain_enabled_notices(messages: &mut [crate::session::Message], switches: NoticeSwitches) {
    for message in messages {
        message.content.retain(|block| match block {
            crate::session::ContentBlock::Notice { notice } => switches.is_on(notice.kind),
            _ => true,
        });
    }
}

/// 历史消息里有没有提示（有才需要读开关，没有就不白读设置文件）。
pub fn has_notices(messages: &[crate::session::Message]) -> bool {
    messages.iter().any(|message| {
        message
            .content
            .iter()
            .any(|block| matches!(block, crate::session::ContentBlock::Notice { .. }))
    })
}

/// 写进设置之前的 `notices`：null（删除）或对象；四个键出现了就得是布尔。别的键不在这里认——
/// 引擎自己有它的校验。
pub fn validate_notices_settings(value: &Value) -> Result<(), String> {
    if value.is_null() {
        return Ok(());
    }
    let Some(object) = value.as_object() else {
        return Err("四类提示的开关（notices）必须是一个对象".into());
    };
    for (key, _) in NOTICE_KEYS {
        if let Some(flag) = object.get(key) {
            if !flag.is_boolean() {
                return Err(format!("notices.{key} 只能是开或关（收到的是 {flag}）"));
            }
        }
    }
    Ok(())
}

/// 现在的四个开关（读设置文件；读不到、读坏了都当全关）。
pub fn notice_switches_now() -> NoticeSwitches {
    super::config::load_jishu_config()
        .map(|config| switches_from_settings(&config))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// 生产路径禁止 `unwrap()` / `expect()`——错误用 `Result` 向上返回，不允许可能 panic 的取值。
    /// 源码守卫：`#[cfg(test)]` 之前的判定代码里一处都不许有。修前有两处（定长转换、
    /// 「上一步已确认 Some」的取值），虽推演不会 panic，但规矩是规矩。
    #[test]
    fn production_code_has_no_unwrap_or_expect() {
        let src = include_str!("session_notices.rs");
        let production = src
            .split("#[cfg(test)]")
            .next()
            .expect("tests 模块标记必须在文件里");
        let hits = production.matches(".unwrap()").count() + production.matches(".expect(").count();
        assert_eq!(
            hits, 0,
            "生产代码里有 {hits} 处 unwrap/expect（测试里那些不在此列）"
        );
    }

    /// 引擎的用量对象（形状照 pi-ai 的 `Usage`）：提示一共 `prompt` 个 token，其中从缓存读到 `cached` 个——
    /// 读缓存每个 0.000001 美元，其余按输入算、每个 0.0001 美元。输出和缓存写是 0。
    fn usage(prompt: u64, cached: u64) -> serde_json::Value {
        let input = (prompt - cached) as f64;
        let cached = cached as f64;
        json!({
            "input": input as u64, "output": 0, "cacheRead": cached as u64, "cacheWrite": 0,
            "totalTokens": prompt, "reasoning": 0,
            "cost": {
                "input": input * 1e-4, "output": 0.0, "cacheRead": cached * 1e-6, "cacheWrite": 0.0,
                "total": input * 1e-4 + cached * 1e-6, "totalFromProvider": false
            }
        })
    }

    /// 一条助手回复（形状照 pi-ai 的 `AssistantMessage`）。
    fn assistant(usage: serde_json::Value, at_ms: i64, model: &str) -> serde_json::Value {
        json!({ "role": "assistant", "provider": "probe", "model": model, "timestamp": at_ms, "content": [], "stopReason": "stop", "usage": usage })
    }

    fn warm(usage: serde_json::Value, at_ms: i64) -> serde_json::Value {
        let ts = chrono::DateTime::from_timestamp_millis(at_ms)
            .unwrap()
            .to_rfc3339();
        json!({ "type": "usage", "kind": "cache_warm", "provider": "probe", "model": "m", "timestamp": ts, "usage": usage })
    }

    fn compaction(usage: serde_json::Value) -> serde_json::Value {
        json!({ "type": "compaction_end", "result": { "summary": "…", "tokensBefore": 1, "usage": usage } })
    }

    /// Anthropic 那一类诊断（形状照 pi-ai 的 `anthropic-messages.ts`）：`reasons` 几个就扣下了几块思维。
    /// 这一类没有真样本（要真模型才会报），形状和原因的取值照 pi-ai 的源码和它自己的测试拼。
    fn thinking_dropped(reasons: &[&str]) -> serde_json::Value {
        let transformations: Vec<serde_json::Value> = reasons
            .iter()
            .enumerate()
            .map(|(index, reason)| {
                json!({ "type": "thinking_dropped", "path": format!("messages.{}.content.0", index + 1), "reason": reason })
            })
            .collect();
        json!([{ "type": "anthropic_input_transformations", "timestamp": 1, "details": { "transformations": transformations } }])
    }

    /// OpenAI 那一类诊断（形状照 pi-ai 的 `openai-responses-shared.ts`）：`reasons` 几个就扣下了几条推理。
    fn reasoning_removed(reasons: &[&str]) -> serde_json::Value {
        let transformations: Vec<serde_json::Value> = reasons
            .iter()
            .enumerate()
            .map(|(index, reason)| json!({ "type": "reasoning", "id": format!("rs_{index}"), "action": "removed", "reason": reason }))
            .collect();
        json!([{ "type": "openai_input_transformations", "timestamp": 1, "details": { "transformations": transformations } }])
    }

    /// 一条「少读了 `missed` 个」的回复：提示 5 万个 token，其余都从缓存读到。实付很贵（每个 0.01 美元）——
    /// 只要过了噪声地板，提示的门槛一定够。
    fn reply_missing(missed: u64, at_ms: i64) -> serde_json::Value {
        let cached = 50_000 - missed;
        json!({ "role": "assistant", "provider": "probe", "model": "m", "timestamp": at_ms, "content": [], "stopReason": "stop",
            "usage": { "input": missed, "output": 0, "cacheRead": cached, "cacheWrite": 0,
                "cost": { "input": missed as f64 * 0.01, "output": 0.0, "cacheRead": cached as f64 * 1e-6, "cacheWrite": 0.0,
                    "total": missed as f64 * 0.01 + cached as f64 * 1e-6 } } })
    }

    fn near(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-9
    }

    #[test]
    fn first_turn_and_channels_without_cache_are_not_a_miss() {
        let mut tracker = NoticeTracker::default();
        assert!(tracker
            .observe_assistant(&assistant(usage(50_000, 0), 0, "m"))
            .is_empty());
        // 第二条一点缓存都没读到——可这个渠道从来就没报告过缓存，说明不了什么
        assert!(tracker
            .observe_assistant(&assistant(usage(50_000, 0), 1_000, "m"))
            .is_empty());
    }

    #[test]
    fn miss_at_or_below_the_noise_floor_is_ignored() {
        let mut tracker = NoticeTracker::default();
        tracker.observe_assistant(&assistant(usage(50_000, 45_000), 0, "m"));
        // 少读 1024 个：正好在噪声地板上（缓存断点的粒度），再贵也不提示
        assert!(tracker
            .observe_assistant(&reply_missing(1_024, 1_000))
            .is_empty());
        // 少读 1025 个：过了地板，提示
        let notice = tracker
            .observe_assistant(&reply_missing(1_025, 2_000))
            .remove(0);
        assert_eq!(notice.tokens, Some(1_025));
        assert!(
            near(notice.cost.unwrap(), 1_025.0 * (0.01 - 1e-6)),
            "{}",
            notice.cost.unwrap()
        );
    }

    #[test]
    fn miss_needs_twenty_thousand_tokens_or_ten_cents() {
        // 少读 4000 个、每个才一千万分之一美元：两头都不够，不提示
        let mut tracker = NoticeTracker::default();
        tracker.observe_assistant(&assistant(usage(50_000, 45_000), 0, "m"));
        let cheap = json!({ "input": 4000, "output": 0, "cacheRead": 46_000, "cacheWrite": 0,
            "cost": { "input": 0.0004, "output": 0.0, "cacheRead": 0.046, "cacheWrite": 0.0, "total": 0.0464 } });
        assert!(tracker
            .observe_assistant(&assistant(cheap, 1_000, "m"))
            .is_empty());

        // 同样少读 4000 个；这一条实付 0.01 美元一个，读缓存是提供商报的实价 0.0001 美元一个
        // （比这场会话之前学到的贵）：多花 4000 × (0.01 − 0.0001) = 39.6 美元——钱够了，提示
        let mut tracker = NoticeTracker::default();
        tracker.observe_assistant(&assistant(usage(50_000, 45_000), 0, "m"));
        let pricey = json!({ "input": 4000, "output": 0, "cacheRead": 46_000, "cacheWrite": 0,
            "cost": { "input": 40.0, "output": 0.0, "cacheRead": 4.6, "cacheWrite": 0.0, "total": 44.6 } });
        let notices = tracker.observe_assistant(&assistant(pricey, 1_000, "m"));
        assert_eq!(notices.len(), 1);
        assert_eq!(notices[0].kind, NoticeKind::CacheMiss);
        assert_eq!(notices[0].tokens, Some(4_000));
        assert!(
            near(notices[0].cost.unwrap(), 39.6),
            "{}",
            notices[0].cost.unwrap()
        );

        // 少读 5 万个、几乎不要钱：token 数够了，提示（钱那一格是 0）
        let mut tracker = NoticeTracker::default();
        tracker.observe_warm(&warm(usage(50_000, 50_000), 0));
        let free = json!({ "input": 50_000, "output": 0, "cacheRead": 0, "cacheWrite": 0,
            "cost": { "input": 0.005, "output": 0.0, "cacheRead": 0.0, "cacheWrite": 0.0, "total": 0.005 } });
        let notices = tracker.observe_assistant(&assistant(free, 1_000, "m"));
        assert_eq!(notices.len(), 1);
        assert_eq!(
            (notices[0].kind, notices[0].tokens),
            (NoticeKind::CacheMiss, Some(50_000))
        );
        assert_eq!(notices[0].cost, Some(0.0));
    }

    #[test]
    fn miss_report_only_observable_facts() {
        let mut tracker = NoticeTracker::default();
        tracker.observe_assistant(&assistant(usage(50_000, 45_000), 0, "probe/old"));
        // 换了模型、隔了 6 分钟。新模型在这场会话里还没读过缓存：读缓存的单价按 0，差价一点没减
        let notices =
            tracker.observe_assistant(&assistant(usage(50_000, 0), 6 * 60_000, "probe/new"));
        assert_eq!(notices.len(), 1);
        assert_eq!(notices[0].tokens, Some(50_000));
        assert!(near(notices[0].cost.unwrap(), 5.0));
        assert_eq!(
            (notices[0].idle_ms, notices[0].model_changed),
            (Some(360_000), Some(true))
        );
        // 同一个模型、隔 10 秒
        let notices = tracker.observe_assistant(&assistant(
            usage(50_000, 0),
            6 * 60_000 + 10_000,
            "probe/new",
        ));
        assert_eq!(notices.len(), 1);
        assert_eq!(
            (notices[0].idle_ms, notices[0].model_changed),
            (Some(10_000), Some(false))
        );
    }

    #[test]
    fn read_price_comes_from_this_session_and_falls_back_to_zero() {
        // 这场会话里见过读缓存的单价：差价里把它减掉（和引擎查价目表算出来的一样）
        let mut tracker = NoticeTracker::default();
        tracker.observe_assistant(&assistant(usage(50_000, 45_000), 0, "m"));
        let miss = tracker
            .observe_assistant(&assistant(usage(50_000, 0), 1_000, "m"))
            .remove(0);
        assert!(near(miss.cost.unwrap(), 4.95));
        // 只写过缓存、从没读过：没见过读缓存的单价，按 0 算
        let mut tracker = NoticeTracker::default();
        let write_only = json!({ "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 50_000,
            "cost": { "input": 0.0, "output": 0.0, "cacheRead": 0.0, "cacheWrite": 5.0, "total": 5.0 } });
        tracker.observe_assistant(&assistant(write_only, 0, "m"));
        let miss = tracker
            .observe_assistant(&assistant(usage(50_000, 0), 1_000, "m"))
            .remove(0);
        assert!(near(miss.cost.unwrap(), 5.0));
        // 没读到的那一段被引擎重新写进了缓存：实付单价要把缓存写也算上（写缓存比读贵）
        let mut tracker = NoticeTracker::default();
        tracker.observe_assistant(&assistant(usage(50_000, 45_000), 0, "m"));
        let rewritten = json!({ "input": 4000, "output": 0, "cacheRead": 0, "cacheWrite": 46_000,
            "cost": { "input": 0.4, "output": 0.0, "cacheRead": 0.0, "cacheWrite": 5.75, "total": 6.15 } });
        let miss = tracker
            .observe_assistant(&assistant(rewritten, 1_000, "m"))
            .remove(0);
        assert_eq!(miss.tokens, Some(50_000));
        assert!(near(miss.cost.unwrap(), 6.1), "{}", miss.cost.unwrap());
    }

    #[test]
    fn a_reply_without_usage_leaves_the_previous_request_alone() {
        let mut tracker = NoticeTracker::default();
        tracker.observe_assistant(&assistant(usage(50_000, 45_000), 0, "m"));
        let failed = json!({ "role": "assistant", "provider": "probe", "model": "m", "timestamp": 500, "content": [], "stopReason": "error", "errorMessage": "boom" });
        assert!(tracker.observe_assistant(&failed).is_empty());
        let miss = tracker
            .observe_assistant(&assistant(usage(50_000, 0), 1_000, "m"))
            .remove(0);
        assert_eq!(miss.tokens, Some(50_000));
        assert_eq!(miss.idle_ms, Some(1_000));
    }

    #[test]
    fn compaction_resets_the_previous_request_and_reports_its_own_cost() {
        let mut tracker = NoticeTracker::default();
        tracker.observe_assistant(&assistant(usage(50_000, 45_000), 0, "m"));
        let summary = json!({ "input": 1000, "output": 200, "cacheRead": 300, "cacheWrite": 50,
            "cost": { "input": 0.1, "output": 0.02, "cacheRead": 0.0003, "cacheWrite": 0.005, "total": 0.1253 } });
        let notice = tracker.observe_compaction(Some(&summary)).unwrap();
        assert_eq!(
            (notice.kind, notice.tokens),
            (NoticeKind::CompactionCost, Some(1_550))
        );
        assert!(near(notice.cost.unwrap(), 0.1253));
        // 压缩之后下一条回复整个没读到缓存——上下文是新的，不算
        assert!(tracker
            .observe_assistant(&assistant(usage(50_000, 0), 1_000, "m"))
            .is_empty());

        // 不带用量的压缩照样重置
        let mut tracker = NoticeTracker::default();
        tracker.observe_assistant(&assistant(usage(50_000, 45_000), 0, "m"));
        assert!(tracker.observe_compaction(None).is_none());
        assert!(tracker
            .observe_assistant(&assistant(usage(50_000, 0), 1_000, "m"))
            .is_empty());

        // 只花了几个 token 的压缩：提示照算，钱照带（写不写由界面定）
        let tiny = tracker
            .observe_compaction(Some(&json!({ "input": 10, "output": 5 })))
            .unwrap();
        assert_eq!((tiny.tokens, tiny.cost), (Some(15), Some(0.0)));
    }

    #[test]
    fn warm_usage_is_a_notice_and_counts_as_a_cached_request() {
        let mut tracker = NoticeTracker::default();
        tracker.observe_assistant(&assistant(usage(50_000, 0), 0, "m"));
        let notice = tracker
            .observe_warm(&warm(usage(50_000, 50_000), 10_000))
            .unwrap();
        assert_eq!(notice.kind, NoticeKind::CacheWarming);
        assert!(near(notice.cost.unwrap(), 0.05));
        assert_eq!(notice.note, None);
        // 引擎给保温写了注解就带着
        let mut noted = warm(usage(50_000, 50_000), 11_000);
        noted["note"] = json!("context above threshold");
        assert_eq!(
            tracker.observe_warm(&noted).unwrap().note.as_deref(),
            Some("context above threshold")
        );
        // 保温刚刷新过缓存，之后这条却整个没读到
        let miss = tracker
            .observe_assistant(&assistant(usage(50_000, 0), 12_000, "m"))
            .remove(0);
        assert_eq!(miss.kind, NoticeKind::CacheMiss);
        assert!(near(miss.cost.unwrap(), 4.95));
        assert_eq!(miss.idle_ms, Some(1_000));
    }

    #[test]
    fn an_unfinished_reply_advances_the_scan_but_shows_no_notice() {
        let unfinished = |stop_reason: &str, at_ms: i64| {
            let mut message = assistant(usage(50_000, 0), at_ms, "m");
            message["stopReason"] = json!(stop_reason);
            message
        };
        let mut tracker = NoticeTracker::default();
        tracker.observe_assistant(&assistant(usage(50_000, 45_000), 0, "m"));
        assert!(tracker
            .observe_assistant(&unfinished("aborted", 1_000))
            .is_empty());
        assert!(tracker
            .observe_assistant(&unfinished("error", 2_000))
            .is_empty());
        // 那两条照样是「上一条请求」：下一条的未命中照常提示，空闲时长从最后一条算起
        let miss = tracker
            .observe_assistant(&assistant(usage(50_000, 0), 3_000, "m"))
            .remove(0);
        assert_eq!(
            (miss.kind, miss.idle_ms),
            (NoticeKind::CacheMiss, Some(1_000))
        );

        // 没收场的回复上扣下的推理也不提示，但算「上一条报过的」
        let mut tracker = NoticeTracker::default();
        let mut aborted = unfinished("aborted", 0);
        aborted["diagnostics"] = reasoning_removed(&["prefix_mismatch"; 2]);
        assert!(tracker.observe_assistant(&aborted).is_empty());
        assert!(tracker
            .observe_assistant(&reply_with(reasoning_removed(&["prefix_mismatch"; 2]), 1))
            .is_empty());
        assert_eq!(
            tracker
                .observe_assistant(&reply_with(reasoning_removed(&["prefix_mismatch"; 3]), 2))
                .len(),
            1
        );
    }

    fn reply_with(diagnostics: serde_json::Value, at_ms: i64) -> serde_json::Value {
        let mut message = assistant(usage(50_000, 50_000), at_ms, "m");
        message["diagnostics"] = diagnostics;
        message
    }

    fn nouns(singular: &str, plural: &str) -> Option<[String; 2]> {
        Some([singular.to_string(), plural.to_string()])
    }

    #[test]
    fn reasoning_drop_reports_only_growth() {
        let mut tracker = NoticeTracker::default();
        let notices =
            tracker.observe_assistant(&reply_with(reasoning_removed(&["prefix_mismatch"; 2]), 0));
        assert_eq!(
            notices,
            vec![SessionNotice {
                kind: NoticeKind::ReasoningDrop,
                tokens: Some(2),
                cost: None,
                idle_ms: None,
                model_changed: None,
                provider: Some("OpenAI".to_string()),
                noun: nouns("reasoning item", "reasoning items"),
                note: None,
                reasons: vec!["prefix_mismatch".to_string()],
            }]
        );
        // 之后的回复又报了同样两条、再少到一条：没有新的丢失
        assert!(tracker
            .observe_assistant(&reply_with(reasoning_removed(&["prefix_mismatch"; 2]), 1))
            .is_empty());
        assert!(tracker
            .observe_assistant(&reply_with(reasoning_removed(&["prefix_mismatch"]), 2))
            .is_empty());
        // 涨到三条：提示这一条里的总数；原因按出现的先后、不重复
        let notices = tracker.observe_assistant(&reply_with(
            reasoning_removed(&[
                "organization_mismatch",
                "prefix_mismatch",
                "organization_mismatch",
            ]),
            3,
        ));
        assert_eq!(
            (notices[0].tokens, notices[0].reasons.clone()),
            (
                Some(3),
                vec![
                    "organization_mismatch".to_string(),
                    "prefix_mismatch".to_string()
                ]
            )
        );
        // 诊断里扣下的是别的东西（不是推理块）：不算，「上一条报过的」也跟着清掉
        let other = json!([{ "type": "openai_input_transformations", "timestamp": 1,
            "details": { "transformations": [{ "type": "message", "id": "msg_1", "action": "removed", "reason": "prefix_mismatch" }] } }]);
        assert!(tracker.observe_assistant(&reply_with(other, 5)).is_empty());
        // 中间隔着没有丢失的回复：再丢就是新的
        assert!(tracker
            .observe_assistant(&reply_with(json!([]), 6))
            .is_empty());
        assert_eq!(
            tracker
                .observe_assistant(&reply_with(reasoning_removed(&["prefix_mismatch"]), 7))
                .len(),
            1
        );
        // 换了提供商的诊断：另一回事，照它自己的叫法
        let notices = tracker.observe_assistant(&reply_with(
            thinking_dropped(&["model_binding_mismatch"]),
            8,
        ));
        assert_eq!(
            (notices[0].provider.as_deref(), notices[0].noun.clone()),
            (
                Some("Anthropic"),
                nouns("thinking block", "thinking blocks")
            )
        );
        assert_eq!(
            notices[0].reasons,
            vec!["model_binding_mismatch".to_string()]
        );
        // 引擎没写原因就不编一个
        let mut tracker = NoticeTracker::default();
        let notice = tracker
            .observe_assistant(&reply_with(reasoning_removed(&[""]), 0))
            .remove(0);
        assert_eq!(notice.reasons, Vec::<String>::new());
    }

    #[test]
    fn switches_are_read_leniently_from_the_engine_settings() {
        assert_eq!(
            switches_from_settings(&json!({})),
            NoticeSwitches::default()
        );
        let switches = switches_from_settings(
            &json!({ "notices": { "cacheMisses": true, "compactionCosts": "yes", "cacheWarming": 1 } }),
        );
        assert!(switches.cache_misses);
        assert!(!switches.compaction_costs && !switches.cache_warming && !switches.reasoning_drops);
        assert!(NoticeSwitches::is_on(switches, NoticeKind::CacheMiss));
        assert!(!NoticeSwitches::is_on(switches, NoticeKind::CompactionCost));
        // 四个各自独立
        let all = switches_from_settings(
            &json!({ "notices": { "cacheMisses": true, "cacheWarming": true, "compactionCosts": true, "reasoningDrops": true } }),
        );
        for (key, kind) in NOTICE_KEYS {
            assert!(all.is_on(kind), "{key}");
        }
        let drops_only = switches_from_settings(&json!({ "notices": { "reasoningDrops": true } }));
        assert!(drops_only.reasoning_drops);
        assert!(
            !drops_only.cache_misses && !drops_only.cache_warming && !drops_only.compaction_costs
        );
        // 登记表里每个键只管它自己那一类
        for (key, kind) in NOTICE_KEYS {
            let mut settings = json!({ "notices": {} });
            settings["notices"][key] = json!(true);
            let switches = switches_from_settings(&settings);
            for (_, other) in NOTICE_KEYS {
                assert_eq!(switches.is_on(other), other == kind, "{key} → {other:?}");
            }
        }
        // 写在顶上的同名键不是开关
        assert!(!switches_from_settings(&json!({ "cacheMisses": true })).cache_misses);
        assert_eq!(
            NOTICE_KEYS.iter().map(|(key, _)| *key).collect::<Vec<_>>(),
            [
                "cacheMisses",
                "cacheWarming",
                "compactionCosts",
                "reasoningDrops"
            ]
        );
    }

    #[test]
    fn live_adapter_reads_three_kinds_of_engine_events() {
        let mut tracker = NoticeTracker::default();
        tracker.observe_assistant(&assistant(usage(50_000, 45_000), 0, "m"));
        // 助手 message_end：整个没读到
        let event =
            json!({ "type": "message_end", "message": assistant(usage(50_000, 0), 1_000, "m") });
        let notices = notices_from_pi_event("message_end", &event, &mut tracker);
        assert_eq!((notices.len(), notices[0].kind), (1, NoticeKind::CacheMiss));
        // 用户 message_end、落盘的普通条目：不推进
        let user =
            json!({ "type": "message_end", "message": { "role": "user", "content": "你好" } });
        assert!(notices_from_pi_event("message_end", &user, &mut tracker).is_empty());
        let appended = json!({ "type": "entry_appended", "entry": { "type": "message", "message": assistant(usage(50_000, 0), 1_000, "m") } });
        assert!(notices_from_pi_event("entry_appended", &appended, &mut tracker).is_empty());
        // 保温条目
        let appended =
            json!({ "type": "entry_appended", "entry": warm(usage(50_000, 50_000), 2_000) });
        let notices = notices_from_pi_event("entry_appended", &appended, &mut tracker);
        assert_eq!(
            (notices.len(), notices[0].kind),
            (1, NoticeKind::CacheWarming)
        );
        // 压缩结束：带用量
        let notices = notices_from_pi_event(
            "compaction_end",
            &compaction(json!({ "input": 10, "output": 5 })),
            &mut tracker,
        );
        assert_eq!((notices.len(), notices[0].tokens), (1, Some(15)));
        // 取消、出错的压缩不带 result：没有花费
        let aborted = json!({ "type": "compaction_end", "reason": "manual", "aborted": true });
        let failed = json!({ "type": "compaction_end", "reason": "auto", "errorMessage": "Auto-compaction failed: boom" });
        assert!(notices_from_pi_event("compaction_end", &aborted, &mut tracker).is_empty());
        assert!(notices_from_pi_event("compaction_end", &failed, &mut tracker).is_empty());
        assert!(
            notices_from_pi_event("turn_end", &json!({ "type": "turn_end" }), &mut tracker)
                .is_empty()
        );
        // 三次压缩都把「上一条请求」清掉了：保温刚刷新过的缓存之后，这条整个没读到也不算
        assert!(tracker
            .observe_assistant(&assistant(usage(50_000, 0), 3_000, "m"))
            .is_empty());
    }

    // —— 真引擎录下来的样本（2026-12-09，scripts/e2e/blocks/engine-probe.mjs --scenario notices）——
    // 隔离目录里起真的 pi --mode rpc、假模型服务：三轮（第一轮读不到缓存、第二轮全命中、第三轮整个没读到）、
    // 空闲时保温两次、换成另一个模型再来一轮、手动压缩、压缩后再来一轮。两份夹具是同一次录制：
    // 一份是引擎吐在标准输出上的事件，一份是它落盘的会话文件。

    const REAL_EVENTS: &str = include_str!("fixtures/notices-pi-events.jsonl");
    const REAL_SESSION: &str = include_str!("fixtures/notices-pi-session.jsonl");

    fn parse_lines(text: &str) -> Vec<Value> {
        text.lines()
            .filter(|line| !line.trim().is_empty())
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    /// 按连接循环的喂法：事件一条条过一遍，收回全部提示。
    fn live_notices(events: &[Value]) -> Vec<SessionNotice> {
        let mut tracker = NoticeTracker::default();
        let mut notices = Vec::new();
        for event in events {
            let event_type = event
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or_default();
            notices.extend(notices_from_pi_event(event_type, event, &mut tracker));
        }
        notices
    }

    /// 钱、token 数四舍五入到百万分之一，好逐个比。
    fn outline(notice: &SessionNotice) -> (NoticeKind, Option<u64>, Option<i64>) {
        (
            notice.kind,
            notice.tokens,
            notice.cost.map(|cost| (cost * 1e6).round() as i64),
        )
    }

    #[test]
    fn real_engine_stream_yields_the_notices_in_order() {
        let notices = live_notices(&parse_lines(REAL_EVENTS));
        assert_eq!(
            notices.iter().map(outline).collect::<Vec<_>>(),
            vec![
                (NoticeKind::CacheWarming, None, Some(50_100)),
                (NoticeKind::CacheWarming, None, Some(50_100)),
                (NoticeKind::CacheMiss, Some(50_000), Some(4_950_000)),
                (NoticeKind::CacheMiss, Some(50_000), Some(5_000_000)),
                (NoticeKind::CompactionCost, Some(40_024), Some(4_002_400)),
                (NoticeKind::CacheWarming, None, Some(50_100)),
            ]
        );
        // 保温：读 5 万个缓存 token 0.05 美元 + 输出 1 个 token 0.0001 美元；引擎没写注解
        assert_eq!(
            (notices[0].note.clone(), notices[5].note.clone()),
            (None, None)
        );
        // 第三轮：上一轮全命中、这一轮整个没读到——重新计费 5 万个 token，
        // 多花 5 万 ×（实付 0.0001 − 这场会话里学到的读缓存单价 0.000001）= 4.95 美元；同一个模型、隔 1 秒多
        assert_eq!(notices[2].model_changed, Some(false));
        assert!(
            (1_000..5_000).contains(&notices[2].idle_ms.unwrap()),
            "第三轮离上一条请求 {} 毫秒",
            notices[2].idle_ms.unwrap()
        );
        // 换成 probe-2 之后：切换模型后的未命中；新模型这场会话里还没读过缓存，读缓存单价按 0 → 5 美元
        assert_eq!(notices[3].model_changed, Some(true));
        // 压缩：引擎连发了两次摘要请求（一轮被劈开），4 万个输入 + 24 个输出 token，4.0024 美元
        // 压缩之后那一轮整个没读到也不算（上下文是新的）——上面没有第四条未命中
    }

    #[test]
    fn real_session_file_yields_the_same_notices_as_the_live_stream() {
        let (_, from_file) = replay_session_entries(REAL_SESSION);
        assert_eq!(from_file, live_notices(&parse_lines(REAL_EVENTS)));
    }

    #[test]
    fn a_tracker_seeded_from_the_session_file_picks_up_where_the_file_ends() {
        // 会话文件走到第二轮回复（全命中的那条）为止——重开会话、直播开播前的样子
        let entries = parse_lines(REAL_SESSION);
        let cut = entries
            .iter()
            .position(|entry| {
                entry
                    .pointer("/message/usage/cacheRead")
                    .and_then(Value::as_u64)
                    == Some(50_000)
            })
            .unwrap();
        let head = entries[..=cut]
            .iter()
            .map(|entry| entry.to_string())
            .collect::<Vec<_>>()
            .join("\n");
        let (mut tracker, _) = replay_session_entries(&head);
        // 之后的按直播事件喂：从第二次保温之后的那一轮开始
        let events = parse_lines(REAL_EVENTS);
        let second_warm = events
            .iter()
            .enumerate()
            .filter(|(_, event)| event["type"] == "entry_appended")
            .map(|(index, _)| index)
            .nth(1)
            .unwrap();
        let start = second_warm
            + 1
            + events[second_warm + 1..]
                .iter()
                .position(|event| event["type"] == "agent_start")
                .unwrap();
        let mut later = Vec::new();
        for event in &events[start..] {
            let event_type = event["type"].as_str().unwrap();
            later.extend(notices_from_pi_event(event_type, event, &mut tracker));
        }
        assert_eq!(later, live_notices(&events)[2..].to_vec());
    }

    // —— 隔了 6 分多钟再来一轮（同一个探针的 notices-idle 场景：保温关着，两轮之间等 6 分钟）——

    const IDLE_EVENTS: &str = include_str!("fixtures/notices-idle-pi-events.jsonl");
    const IDLE_SESSION: &str = include_str!("fixtures/notices-idle-pi-session.jsonl");

    /// 空闲时长是从上一条请求到这一条的真实间隔：够 5 分钟的那一次，界面才写成「空闲 N 分钟后」。
    #[test]
    fn a_long_idle_gap_is_measured_from_the_previous_request() {
        let notices = live_notices(&parse_lines(IDLE_EVENTS));
        assert_eq!(notices.len(), 1);
        assert_eq!(
            outline(&notices[0]),
            (NoticeKind::CacheMiss, Some(50_000), Some(4_950_000))
        );
        assert_eq!(notices[0].model_changed, Some(false));
        assert!(
            (360_000..390_000).contains(&notices[0].idle_ms.unwrap()),
            "第二轮离上一条请求 {} 毫秒",
            notices[0].idle_ms.unwrap()
        );
        let (_, from_file) = replay_session_entries(IDLE_SESSION);
        assert_eq!(from_file, notices);
    }

    /// 分支摘要和压缩一样让上下文名正言顺地变了——之后那条回复不算未命中；hub 不显示它，没有提示。
    #[test]
    fn a_branch_summary_resets_like_a_compaction_but_has_no_notice() {
        let mut tracker = NoticeTracker::default();
        tracker.observe_assistant(&assistant(usage(50_000, 45_000), 0, "m"));
        assert!(tracker
            .observe_entry(
                &json!({ "type": "branch_summary", "summary": "…", "usage": { "input": 10 } })
            )
            .is_empty());
        assert!(tracker
            .observe_assistant(&assistant(usage(50_000, 0), 1_000, "m"))
            .is_empty());
    }

    /// 直播开播前的跟踪器从会话文件的最后一条接上（按会话号找文件）；找不到文件的是新的跟踪器。
    #[test]
    fn the_live_tracker_starts_where_the_session_file_ends() {
        let _home = super::super::paths::use_temp_home_for_test();
        let sessions = super::super::paths::agent_dir()
            .unwrap()
            .join("sessions")
            .join("--probe--");
        std::fs::create_dir_all(&sessions).unwrap();
        let id = parse_lines(REAL_SESSION).remove(0)["id"]
            .as_str()
            .unwrap()
            .to_string();
        std::fs::write(
            sessions.join(format!("2026-12-09T00-00-00-000Z_{id}.jsonl")),
            REAL_SESSION,
        )
        .unwrap();
        let later = 1_800_000_000_000_i64;

        // 文件里最后一条是 probe-2 上的一次保温：之后这条回复整个没读到缓存 → 未命中
        let mut tracker = tracker_at_end_of_session(&id);
        let miss = tracker
            .observe_assistant(&assistant(usage(50_000, 0), later, "probe-2"))
            .remove(0);
        assert_eq!(
            outline(&miss),
            (NoticeKind::CacheMiss, Some(50_000), Some(4_950_000))
        );
        // 没有这个会话的文件（新会话）：从零开始，第一条回复不判
        let mut fresh = tracker_at_end_of_session("no-such-session");
        assert!(fresh
            .observe_assistant(&assistant(usage(50_000, 0), later, "probe-2"))
            .is_empty());
    }

    fn notice_of(block: &crate::session::ContentBlock) -> Option<&SessionNotice> {
        match block {
            crate::session::ContentBlock::Notice { notice } => Some(notice),
            _ => None,
        }
    }

    #[test]
    fn consecutive_warms_attached_to_blocks_merge_into_one_line() {
        let mut tracker = NoticeTracker::default();
        let mut noted = warm(usage(50_000, 50_000), 10_000);
        noted["note"] = json!("context above threshold");
        let mut blocks: Vec<crate::session::ContentBlock> = Vec::new();
        // 连着两次保温：合成一条（0.05 + 0.05）
        append_notice(
            &mut blocks,
            tracker
                .observe_warm(&warm(usage(50_000, 50_000), 0))
                .unwrap(),
        );
        append_notice(
            &mut blocks,
            tracker
                .observe_warm(&warm(usage(50_000, 50_000), 10_000))
                .unwrap(),
        );
        // 保温之后的一条回复整个没读到：另一类，不合（注解一样都是「没有」也不合）
        let miss = tracker
            .observe_assistant(&assistant(usage(50_000, 0), 11_000, "m"))
            .remove(0);
        append_notice(&mut blocks, miss);
        // 再来一次保温：新的一条（上一条是未命中）；注解不一样的保温各走各的，注解一样的合成一条
        append_notice(
            &mut blocks,
            tracker
                .observe_warm(&warm(usage(50_000, 50_000), 20_000))
                .unwrap(),
        );
        append_notice(&mut blocks, tracker.observe_warm(&noted).unwrap());
        append_notice(&mut blocks, tracker.observe_warm(&noted).unwrap());

        let outlines: Vec<_> = blocks.iter().filter_map(notice_of).map(outline).collect();
        assert_eq!(
            outlines,
            vec![
                (NoticeKind::CacheWarming, None, Some(100_000)),
                (NoticeKind::CacheMiss, Some(50_000), Some(4_950_000)),
                (NoticeKind::CacheWarming, None, Some(50_000)),
                (NoticeKind::CacheWarming, None, Some(100_000)),
            ]
        );
        let notes: Vec<_> = blocks
            .iter()
            .filter_map(notice_of)
            .map(|notice| notice.note.clone())
            .collect();
        assert_eq!(
            notes,
            [
                None,
                None,
                None,
                Some("context above threshold".to_string())
            ]
        );
    }

    #[test]
    fn only_switched_on_kinds_are_sent_as_live_events() {
        let mut tracker = NoticeTracker::default();
        tracker.observe_assistant(&assistant(usage(50_000, 45_000), 0, "m"));
        let mut reply = assistant(usage(50_000, 0), 1_000, "m");
        reply["diagnostics"] = reasoning_removed(&["prefix_mismatch"]);
        let event = json!({ "type": "message_end", "message": reply });
        let notices = notices_from_pi_event("message_end", &event, &mut tracker);
        assert_eq!(notices.len(), 2);
        // 默认全关：一条都不发（映射在共享层 NormalizedEvent::notice_events）
        assert!(crate::agent::normalized::NormalizedEvent::notice_events(
            notices.clone(),
            NoticeSwitches::default()
        )
        .is_empty());
        // 只开推理丢失：只发它
        let events = crate::agent::normalized::NormalizedEvent::notice_events(
            notices,
            NoticeSwitches {
                reasoning_drops: true,
                ..NoticeSwitches::default()
            },
        );
        assert_eq!(events.len(), 1);
        let wire = serde_json::to_value(&events[0]).unwrap();
        assert_eq!(wire["kind"], json!("notice"));
        assert_eq!(wire["notice"]["kind"], json!("reasoning_drop"));
        assert_eq!(wire["notice"]["tokens"], json!(1));
    }

    #[test]
    fn switched_off_notices_are_dropped_from_loaded_messages() {
        let mut tracker = NoticeTracker::default();
        tracker.observe_assistant(&assistant(usage(50_000, 45_000), 0, "m"));
        let mut content: Vec<crate::session::ContentBlock> = Vec::new();
        append_notice(
            &mut content,
            tracker
                .observe_assistant(&assistant(usage(50_000, 0), 1_000, "m"))
                .remove(0),
        );
        append_notice(
            &mut content,
            tracker
                .observe_warm(&warm(usage(50_000, 50_000), 2_000))
                .unwrap(),
        );
        content.insert(
            0,
            crate::session::ContentBlock::Text {
                text: "回复".to_string(),
                tool_ids: Vec::new(),
            },
        );
        let mut messages = vec![crate::session::Message {
            role: "assistant".to_string(),
            content,
            timestamp: None,
            unsent: None,
            provider: None,
            model: None,
            origin: None,
        }];
        assert!(has_notices(&messages));
        retain_enabled_notices(&mut messages, NoticeSwitches::default());
        assert_eq!(
            messages[0].content.len(),
            1,
            "全关：提示一块都不留，正文照旧"
        );
        assert!(!has_notices(&messages));
    }

    #[test]
    fn notices_settings_must_be_an_object_of_switches() {
        assert!(validate_notices_settings(&Value::Null).is_ok());
        assert!(validate_notices_settings(&json!({ "cacheMisses": true })).is_ok());
        assert!(
            validate_notices_settings(&json!({ "cacheMisses": true, "somethingElse": 3 })).is_ok()
        );
        for bad in [
            json!("yes"),
            json!(true),
            json!(["cacheMisses"]),
            json!({ "cacheMisses": "yes" }),
            json!({ "reasoningDrops": 1 }),
        ] {
            let err = validate_notices_settings(&bad).unwrap_err();
            assert!(
                err.contains("notices") || err.contains("开关"),
                "{bad}：{err}"
            );
        }
        let err = validate_notices_settings(&json!({ "cacheWarming": "yes" })).unwrap_err();
        assert!(
            err.contains("cacheWarming") && err.contains("yes"),
            "要指明哪个键、收到的是什么：{err}"
        );
    }
}
