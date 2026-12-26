//! 任务指挥台——模型回话的解析与方案校验。和「请模型做事」的话术拼装（`prompts.rs`）分开住：
//! 那边只管把话术拼出来，这边只管把模型的回话读成结构、不信模型的那部分校验。
//!
//! 分派者（模型）负责语义判断，引擎（确定性代码）负责预算与状态。两边的交界就是这里：提示词约定
//! 「只输出一个 JSON 对象」，解析函数负责把模型可能带上的代码块、前后解释文字、多余的逗号容错掉；
//! 方案校验（项目是否在清单里、依赖是否存在、有没有循环）不信任模型，不合格整份退回。
//!
//! 对外的名字从 `prompts` 原路径转出（`super::prompts::parse_plan` 这类调用点不用改）。

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use super::agent_dataset::{clean_role, DispatchSource};
use super::model::*;
use super::prompts::{reason_session, SessionReason};

// ── JSON 提取与解析 ──────────────────────────────────────────────────────

/// 取出文本里第一个配平的 `{...}`。字符串内部的花括号与转义不算数。
pub fn extract_json_object(text: &str) -> Option<&str> {
    let start = text.find('{')?;
    let mut depth: usize = 0;
    let mut in_string = false;
    let mut escaped = false;
    for (i, b) in text.as_bytes().iter().enumerate().skip(start) {
        if in_string {
            if escaped {
                escaped = false;
            } else if *b == b'\\' {
                escaped = true;
            } else if *b == b'"' {
                in_string = false;
            }
            continue;
        }
        match *b {
            b'"' => in_string = true,
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    // 只在 ASCII 花括号处切分，不会切坏多字节字符。
                    return Some(&text[start..=i]);
                }
            }
            _ => {}
        }
    }
    None
}

/// 从模型输出里解析出一个 JSON 对象：依次尝试每个配平的 `{...}`，取第一个
/// 能解析成 `T` 的。于是代码块、前后解释文字、说明里带花括号都不碍事。
pub fn parse_json<T: serde::de::DeserializeOwned>(text: &str) -> Option<T> {
    let mut rest = text;
    while let Some(candidate) = extract_json_object(rest) {
        if let Ok(value) = serde_json::from_str::<T>(candidate) {
            return Some(value);
        }
        // 这个对象解析不了：跳过它的起始花括号，往后找下一个。
        let start = rest.find('{').unwrap_or(0);
        rest = &rest[start + 1..];
    }
    None
}

/// 「字符串或数组」都当作数组（模型偶尔把 `depends_on` 写成一个字符串）。
fn string_or_vec<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<String>, D::Error> {
    use serde::de::Error as _;
    let value = serde_json::Value::deserialize(d)?;
    Ok(match value {
        serde_json::Value::Null => Vec::new(),
        serde_json::Value::String(s) => vec![s],
        serde_json::Value::Array(items) => items
            .into_iter()
            .filter_map(|v| match v {
                serde_json::Value::String(s) => Some(s),
                other => Some(other.to_string()),
            })
            .collect(),
        _ => return Err(D::Error::custom("应为字符串或数组")),
    })
}

/// 步骤列表：数组，或以 id 为键的对象（此时键就是 id）。
fn steps_or_map<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<PlanStep>, D::Error> {
    use serde::de::Error as _;
    let value = serde_json::Value::deserialize(d)?;
    match value {
        serde_json::Value::Null => Ok(Vec::new()),
        serde_json::Value::Array(items) => items
            .into_iter()
            .map(|item| serde_json::from_value(item).map_err(D::Error::custom))
            .collect(),
        serde_json::Value::Object(map) => {
            let mut out = Vec::with_capacity(map.len());
            for (key, item) in map {
                let mut step: PlanStep = serde_json::from_value(item).map_err(D::Error::custom)?;
                if step.id.trim().is_empty() {
                    step.id = key;
                }
                out.push(step);
            }
            Ok(out)
        }
        _ => Err(D::Error::custom("steps 应为数组或以 id 为键的对象")),
    }
}

/// 模型给的一份方案。可序列化：方案落地时原样记进时间线（`plan_adopted`），读会话时据此认出
/// 哪一条回复是落了地的方案、画成方案卡片（装包后第四轮反馈）。带 `Eq`：对话里交上来的完整方案
/// 挂在动作上（`TalkAction::Plan`，要 `Eq`——`settle_lead_actions` 靠它去重、以后一个为准）。
#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct PlanDoc {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default, deserialize_with = "steps_or_map")]
    pub steps: Vec<PlanStep>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct PlanStep {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default, alias = "instructions", alias = "description", alias = "task")]
    pub instruction: String,
    #[serde(default, alias = "project_path", alias = "path")]
    pub project: String,
    #[serde(default, deserialize_with = "string_or_vec")]
    pub depends_on: Vec<String>,
    /// 这一步的执行者（v0.10.3 需求1 起由主智能体自己配，四级顺序见话术 `task-agents`）：
    /// 空白 / 不在可用清单里 → 回落为 `None`（= 默认执行者，校验同旧口径）。
    #[serde(default)]
    pub agent: Option<String>,
    /// 这一步担的角色（v0.10.3 需求1）：主智能体配了执行者时写个角色名（「代码审核」这类，
    /// 推荐清单里的角色名）；数据集按它记角色、推荐按它算排序。没写 = 没有角色。
    #[serde(default, alias = "agent_role")]
    pub role: Option<String>,
    /// 这次分派是怎么定的（v0.10.3 需求1，确认16）：`named` 你点名的 / `previous` 按你以前说的 /
    /// `recommended` 按推荐的；没写、认不出都按推荐（兜底一级）。数据集按它记来源。
    #[serde(default, alias = "agent_source")]
    pub agent_source: Option<String>,
    /// 用户要求把已经做完的这一步换成别的执行者重做（v0.10.1 需求6 H14）：只对已完成的步骤有意义。
    #[serde(default, deserialize_with = "lenient_bool")]
    pub redo: bool,
    /// 调整方案时要把正在执行的这一步停下来、带着新内容重来（2026-12-26 批次06 反馈）：只对在跑的步骤
    /// 有意义。没写 = **不打断**——新内容记在行上，这一轮收场后的下一次派发生效；写了 true 才停下重来。
    /// 宽松布尔，同 `redo`。
    #[serde(default, deserialize_with = "lenient_bool")]
    pub restart: bool,
    /// 这一步用不用工作树（v0.10.2 需求16，D7 甲）：`"own"` 独占一棵 / `"share:<名字>"` 共用 / `""` 不用。
    /// 没写（null / 缺字段）按独占；取值认不出时整份方案退回（[`validate_plan`]）。
    #[serde(default)]
    pub worktree: Option<String>,
    /// 这一步沿用谁的会话（v0.10.3 需求10，确认43）：数字或数字串 = 沿用第 N 步（跨批全局序号）；
    /// `"s2"` 这类方案 id = 沿用本方案里的那一步；`"new"` / 空 / 没写 = 新会话。写法认不出（既不是
    /// 数字也不是本方案里存在的 id）时整份方案退回（[`validate_plan`]）。
    #[serde(default, deserialize_with = "lenient_session")]
    pub session: Option<String>,
    /// 这一步指定的模型（2026-12-24 批次02 反馈）：`provider`（服务商）与 `model`（模型 id）
    /// 成对才作数（成对与候选校验在 [`validate_plan`]）；没写 = 照任务规则。以前没这两项，
    /// 分派者写了也被 serde 悄悄丢掉——本批起要么生效要么报错，不再静默。
    #[serde(default, deserialize_with = "lenient_text")]
    pub provider: Option<String>,
    #[serde(default, deserialize_with = "lenient_text")]
    pub model: Option<String>,
}

/// 模型字段的宽松收值（2026-12-24 批次02 反馈）：字符串去空白（空 = 没写）；null / 缺字段 =
/// 没写；数字等别的形状先收成串——解析这层不报错，值怪不怪由 [`validate_plan`] 按「不在
/// 候选里」指名道姓退回（和 `session` 的「解析这层不报错」同一个口径）。
fn lenient_text<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    let value = serde_json::Value::deserialize(d)?;
    Ok(match value {
        serde_json::Value::Null => None,
        serde_json::Value::String(text) => {
            Some(text.trim().to_string()).filter(|text| !text.is_empty())
        }
        other => Some(other.to_string()),
    })
}

/// `session` 字段「数字或字符串都收」（模型偶尔把序号写成数字）：收成去空白后的字符串；
/// null / 缺字段 = 没写。别的类型（布尔 / 数组…）也先收进来，由 [`validate_plan`] 统一退回，
/// 解析这层不报错——和 `worktree` 的「认不出整份退回」一个口径。
fn lenient_session<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    let value = serde_json::Value::deserialize(d)?;
    Ok(match value {
        serde_json::Value::Null => None,
        serde_json::Value::String(text) => {
            Some(text.trim().to_string()).filter(|text| !text.is_empty())
        }
        serde_json::Value::Number(number) => Some(number.to_string()),
        other => Some(other.to_string()),
    })
}

/// 「重做」标记：布尔，也认写成字符串 / 数字的（模型偶尔这么写）；认不出一律按 false。
fn lenient_bool<'de, D: serde::Deserializer<'de>>(d: D) -> Result<bool, D::Error> {
    let value = serde_json::Value::deserialize(d)?;
    Ok(match value {
        serde_json::Value::Bool(flag) => flag,
        serde_json::Value::String(text) => matches!(
            text.trim().to_ascii_lowercase().as_str(),
            "true" | "yes" | "1"
        ),
        serde_json::Value::Number(number) => number.as_i64().is_some_and(|n| n != 0),
        _ => false,
    })
}

pub fn parse_plan(text: &str) -> Option<PlanDoc> {
    parse_json(text)
}

/// 复核结论。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VerdictKind {
    Done,
    Rework,
    Blocked,
    /// 分派者决定不复核：按执行者自己的结束标记收场（一页纸批注第 4 条）。
    Skip,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Verdict {
    pub kind: VerdictKind,
    pub note: String,
    pub rework_instruction: String,
    pub question: String,
    /// 复核结论里顺带要放出来的步骤（v0.10.3 需求3 第 3 件，乙方向）：写序号 / id；
    /// 引擎把暂缓中的它们放回排队中。不改方案的小动作，复核轮唯一的调度口。
    /// 写法与 `depends_on` 同一个宽松口径（`string_or_vec`，2026-12-26 批次07）：数组里的数字 /
    /// 字符串、写成单个值都认，收成去空白的字符串。
    pub release: Vec<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct VerdictDoc {
    #[serde(default)]
    verdict: String,
    #[serde(default)]
    note: String,
    #[serde(default)]
    rework_instruction: String,
    #[serde(default)]
    question: String,
    /// 2026-12-26 批次07：以前是普通 `Vec<String>`——分派者照考卷例子写 `"release": [93]`（数字序号），
    /// serde 报 `invalid type: integer` 把整份结论拒掉、暂缓的步骤没放出来。改成 `depends_on` 早就在用
    /// 的 `string_or_vec`：同是「模型写序号或 id」的字段，口径一致。
    #[serde(default, deserialize_with = "string_or_vec")]
    release: Vec<String>,
}

/// `release` 字段的口径探针：与 [`VerdictDoc::release`] 同一个反序列化，只给 [`verdict_field_errors`]
/// 单独试这一个字段用。只借它的 `Deserialize`、不读字段（非测试构建 dead_code——收口M 对账）。
#[derive(Deserialize)]
#[allow(dead_code)]
struct ReleaseField(#[serde(deserialize_with = "string_or_vec")] Vec<String>);

pub fn parse_verdict(text: &str) -> Option<Verdict> {
    parse_verdict_detailed(text).ok()
}

/// 复核结论，带解析原因（2026-12-26 批次07）。[`parse_verdict`] 是它的 `.ok()`；追问分派者时用这里的
/// `Err`——以前只回「不是要求的 JSON 对象」，分派者不知道错在哪个字段、第二遍把 release 整个去掉，
/// 暂缓的步骤就没放出来。现在原因带字段：serde 的原话、前面点字段名
/// （「note: invalid type: integer `123`, expected a string」）；verdict 认不出时点名四个值；
/// 文本里没有 JSON 对象时直说。
///
/// 扫描语义与 [`parse_json`] 同源，多一条：是个 JSON 对象、但不是合格的结论对象（字段类型错）时，
/// 记下它的原因后**整个跳过**、不往它的嵌套对象里钻——那些是它的字段值，不是另一份结论（钻进去会
/// 把 `{"a": 1}` 这种全缺省的对象当成一份「verdict 为空」的结论，原因就报错了）；前后解释文字里
/// 带花括号但不是 JSON 的片段照旧跳过。一个都解析不出来时回第一个记下的原因。
pub fn parse_verdict_detailed(text: &str) -> Result<Verdict, String> {
    let mut rest = text;
    let mut first_reason: Option<String> = None;
    while let Some(candidate) = extract_json_object(rest) {
        let start = rest.find('{').unwrap_or(0);
        match serde_json::from_str::<VerdictDoc>(candidate) {
            Ok(doc) => return verdict_of(doc),
            Err(e) if e.classify() == serde_json::error::Category::Data => {
                if first_reason.is_none() {
                    first_reason =
                        Some(verdict_field_errors(candidate).unwrap_or_else(|| e.to_string()));
                }
                rest = &rest[start + candidate.len()..];
                continue;
            }
            Err(_) => {}
        }
        rest = &rest[start + 1..];
    }
    Err(first_reason.unwrap_or_else(|| "回复里没有 JSON 对象".to_string()))
}

/// 解析成功的结论对象 → 结论（verdict 认不出时点名它写了什么、能写什么）。
fn verdict_of(doc: VerdictDoc) -> Result<Verdict, String> {
    let written = doc.verdict.trim();
    let kind = match written.to_lowercase().as_str() {
        "done" | "complete" | "completed" => VerdictKind::Done,
        "rework" | "needs_rework" | "retry" => VerdictKind::Rework,
        "blocked" | "needs_user" | "need_user_decision" => VerdictKind::Blocked,
        "skip" | "no_review" | "trust" => VerdictKind::Skip,
        _ => {
            return Err(format!(
                "verdict「{written}」不在 skip、done、rework、blocked 之列"
            ))
        }
    };
    Ok(Verdict {
        kind,
        note: doc.note.trim().to_string(),
        rework_instruction: doc.rework_instruction.trim().to_string(),
        question: doc.question.trim().to_string(),
        release: doc
            .release
            .into_iter()
            .map(|ref_| ref_.trim().to_string())
            .filter(|ref_| !ref_.is_empty())
            .collect(),
    })
}

/// 结论对象整份解析失败时「是哪个字段、什么原因」：serde_json 的报错不带字段路径（没引
/// serde_path_to_error），这里按字段逐个探——四个字符串字段试 `String`、`release` 试它的口径——
/// 对不上的每个都点名（原因用 serde / 口径句的原话，一次说全：追问只有一次机会）；探不出是哪个
/// 字段（别的字段 / 结构问题）时回 `None`，调用方用 serde 对整份的原话。
fn verdict_field_errors(candidate: &str) -> Option<String> {
    let Ok(serde_json::Value::Object(map)) = serde_json::from_str::<serde_json::Value>(candidate)
    else {
        return None;
    };
    let mut reasons = Vec::new();
    for (key, value) in &map {
        let reason = match key.as_str() {
            "verdict" | "note" | "rework_instruction" | "question" => {
                serde_json::from_value::<String>(value.clone())
                    .err()
                    .map(|e| e.to_string())
            }
            "release" => serde_json::from_value::<ReleaseField>(value.clone())
                .err()
                .map(|e| e.to_string()),
            _ => None,
        };
        if let Some(reason) = reason {
            reasons.push(format!("{key}: {reason}"));
        }
    }
    (!reasons.is_empty()).then(|| reasons.join("；"))
}

#[derive(Debug, Clone, Default, Deserialize)]
struct DecisionDoc {
    #[serde(default)]
    decision: String,
    #[serde(default)]
    reply: String,
}

/// 分派者的裁决与其给执行者的一句话。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedDecision {
    pub decision: Decision,
    pub reply: Option<String>,
}

pub fn parse_decision(text: &str) -> Option<ParsedDecision> {
    let doc: DecisionDoc = parse_json(text)?;
    let decision = Decision::parse(&doc.decision)?;
    let reply = doc.reply.trim();
    Some(ParsedDecision {
        decision,
        reply: (!reply.is_empty()).then(|| reply.to_string()),
    })
}

#[derive(Debug, Clone, Default, Deserialize)]
struct RelayDoc {
    #[serde(default)]
    reply: String,
}

/// 分派者转达给执行者的话。
pub fn parse_relay(text: &str) -> Option<String> {
    let doc: RelayDoc = parse_json(text)?;
    let reply = doc.reply.trim();
    (!reply.is_empty()).then(|| reply.to_string())
}

/// 执行者回复末尾的 `STEP_RESULT` 标记。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StepMarker {
    pub done: bool,
    /// `blocked` 时执行者写的原因。
    pub reason: String,
    /// 去掉标记行之后的正文。
    pub body: String,
}

fn is_marker_line(line: &str) -> bool {
    line.trim_start()
        .get(..12)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("STEP_RESULT:"))
}

/// 从执行者回复里找最后一行 `STEP_RESULT:` 标记。找不到返回 `None`。
pub fn parse_step_marker(text: &str) -> Option<StepMarker> {
    let last = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .last()?;
    if !is_marker_line(last) {
        return None;
    }
    let rest = last
        .trim_start()
        .get(12..)
        .unwrap_or_default()
        .trim()
        .to_string();
    let lower = rest.to_lowercase();
    let body = text
        .lines()
        .filter(|l| !is_marker_line(l))
        .collect::<Vec<&str>>()
        .join("\n")
        .trim()
        .to_string();
    let (done, reason) = if lower == "done" || lower.starts_with("done ") || lower == "完成" {
        (true, String::new())
    } else if lower.starts_with("blocked") {
        let reason = rest
            .get(7..)
            .unwrap_or_default()
            .trim_matches(|c: char| {
                c == '—' || c == '-' || c == ':' || c == '：' || c.is_whitespace()
            })
            .to_string();
        (false, reason)
    } else {
        return None;
    };
    Some(StepMarker { done, reason, body })
}

// ── 方案校验 ────────────────────────────────────────────────────────────

/// 步骤 id 里方案用的那一段：`<任务 id>-s3` → `s3`，`<任务 id>-s3~1` → `s3`。
///
/// 第 2 批起 id 带批次前缀（`<任务 id>-b2-s1`，落地时分配）：按这一步自己所属的批次号摘掉**一个**
/// 前缀——所以方案 id 本身长得像 `b2-s1` 也不会认错。（v0.10.3 需求10 起从这里出：沿用校验要把
/// 「本方案里的 id」对回任务里已有的步骤行，落地合方也用同一套，不抄两份。）
pub(crate) fn plan_id_of<'a>(step: &'a Step, task_id: &str) -> Option<&'a str> {
    let rest = step.id.strip_prefix(task_id)?;
    let rest = rest.strip_prefix('-').unwrap_or(rest);
    let rest = if step.batch_no > 1 {
        rest.strip_prefix(&format!("b{}-", step.batch_no))
            .unwrap_or(rest)
    } else {
        rest
    };
    Some(rest.split('~').next().unwrap_or(rest))
}

/// 方案里写的一个 id 对回任务里的步骤行（2026-12-26 批次06 反馈）：**先按短方案 id 对**（[`plan_id_of`]），
/// 对不上再按**完整行 id** 兜底——`e.id == wanted`，或去掉 `~n` 后缀的行 id 以 `-{wanted}` 收尾
/// （`b2-s1` 这类带批次前缀的方案 id 落这一臂）。落地对号、简写展开、沿用校验都从这里出，不抄两份。
///
/// 为什么要兜底：考卷【当前方案】以前写的是完整行 id，分派者照抄回去就对不上——对不上就被当成新步骤
/// 重建（再套一层前缀），旧的在跑行被标跳过（12-26 之前连出的调度事故）。现在考卷列方案 id、引擎两头都认。
pub fn find_step_by_plan_ref<'a>(
    steps: &'a [Step],
    task_id: &str,
    wanted: &str,
) -> Option<&'a Step> {
    let wanted = wanted.trim();
    if wanted.is_empty() {
        return None;
    }
    steps
        .iter()
        .find(|s| plan_id_of(s, task_id) == Some(wanted))
        .or_else(|| steps.iter().find(|s| s.id == wanted))
        .or_else(|| {
            steps.iter().find(|s| {
                s.id.split('~')
                    .next()
                    .is_some_and(|base| base.ends_with(&format!("-{wanted}")))
            })
        })
}

/// 一条依赖已经落到具体的步骤行上时，方案里该写什么（2026-12-26 批次06 反馈）：**最新批次**的行写方案 id
/// （和本方案里的 id 同一个空间，落地合并时对得上号）；**前面批次**的行写完整行 id（方案 id 跨批次会撞名
/// ——第 1 批和第 2 批都可以有 `s1`，完整 id 不会）。`latest_batch` 是任务此刻最大的批次号。
/// 落地时 `real_id_of` 按完整 id 精确对回，不再落空变空串。
pub fn dep_ref_for_row(step: &Step, task_id: &str, latest_batch: u32) -> String {
    if step.batch_no >= latest_batch {
        plan_id_of(step, task_id)
            .map(str::to_string)
            .unwrap_or_else(|| step.id.clone())
    } else {
        step.id.clone()
    }
}

/// 分派者对「影响面确认」的答复（2026-12-26 批次06 反馈，[`super::prompts::replan_confirm_prompt`]）：
/// 一个 JSON 对象 `{{"decision": "land"}}`（确认落地）或 `{{"decision": "drop"}}`（放弃）；
/// 宽松识别大小写与同义词（confirm / approve / yes ↔ land；abort / cancel / no / 放弃 ↔ drop）。
/// 认不出返回 `None`，调用方带着纠正说明再问一次。
pub fn parse_replan_confirm(text: &str) -> Option<bool> {
    #[derive(serde::Deserialize)]
    struct Doc {
        #[serde(default)]
        decision: String,
    }
    let doc: Doc = parse_json(text)?;
    let raw = doc.decision.trim().to_lowercase();
    match raw.as_str() {
        "land" | "confirm" | "confirmed" | "approve" | "approved" | "yes" | "落地" | "确认" => {
            Some(true)
        }
        "drop" | "abort" | "cancel" | "cancelled" | "deny" | "denied" | "no" | "放弃" => {
            Some(false)
        }
        _ => None,
    }
}

/// 校验方案时对照的清单。
pub struct PlanContext<'a> {
    pub projects: &'a [KnownProject],
    pub known_agents: &'a [String],
    /// 任务限定了项目范围：清单是封闭的，打回时不能让分派者去填别的目录。
    pub projects_locked: bool,
    /// 任务 id（v0.10.3 需求10）：把任务里的真实步骤行按「方案 id」对上号（[`plan_id_of`]）要用。
    pub task_id: &'a str,
    /// 任务此刻的全部步骤（v0.10.3 需求10）：解析与校验 `session` 沿用用（按序号找到被沿用那一步、
    /// 查它有没有会话 / 同不同项目 / 同不同执行者 / 在不在跑）。新任务还没有步骤时传空。
    pub steps: &'a [Step],
    /// 任务的默认执行智能体（v0.10.3 需求10，确认45）：沿用要求同一个执行者——步骤没指定执行者时
    /// 按它算「这一步的执行者」。
    pub default_executor: Option<&'a str>,
    /// 模型候选（2026-12-24 批次02 反馈）：方案里写了模型的步骤查「在不在候选里」
    /// 用；`None`（没注册探针）时只做成对那道校验。
    pub model_options: Option<&'a ModelCatalog>,
}

/// 校验通过的一个步骤（`id` / `depends_on` 仍是方案里的 id）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlannedStep {
    pub id: String,
    pub title: String,
    pub instruction: String,
    /// 清单里的规范路径。
    pub project_path: String,
    pub depends_on: Vec<String>,
    /// 不在可用清单里的智能体一律回落为 `None`（= 默认执行智能体）。
    pub agent_id: Option<String>,
    /// 这一步担的角色（v0.10.3 需求1，[`PlanStep::role`] 清洗过的）：空 = 没写。
    pub role: Option<String>,
    /// 这次分派的来源（v0.10.3 需求1，确认16，[`super::agent_dataset::DispatchSource`]）：
    /// 数据集按它记来源；方案面板换人的那一笔（`changed`）不在这里出。
    pub source: DispatchSource,
    /// 用户要求把已经做完的这一步换成别的执行者重做（v0.10.1 需求6 H14；落库时只对已完成的步骤生效）。
    pub redo: bool,
    /// 调整方案时把在跑的这一步停下来、带着新内容重来（2026-12-26 批次06 反馈；没写 = 不打断，新内容记在行上）。
    pub restart: bool,
    /// 这一步的工作树标注（v0.10.2 需求16）：没开 Worktree 模式的任务一律 [`WorktreeUse::None`]。
    pub worktree: WorktreeUse,
    /// 这一步对会话的安排（v0.10.3 需求10）：方案里写没写 `session`、写了的话经校验解析出来的结果。
    pub session: SessionPlan,
    /// 这一步自己记的模型（2026-12-24 批次02 反馈，[`PlanStep::provider`] / [`PlanStep::model`]）：
    /// 成对才作数（校验已保证）；`None` = 没写，照任务规则。
    pub provider: Option<String>,
    pub model: Option<String>,
}

impl PlannedStep {
    /// 方案里写的模型成 [`ModelRef`]（校验已保证成对）：`None` = 没写（沿用行上已有的，
    /// 与执行者的 T4 口径同一份）。
    pub fn model_ref(&self) -> Option<ModelRef> {
        Some(ModelRef {
            provider: self.provider.clone()?,
            model: self.model.clone()?,
        })
    }
}

/// 一家执行者的模型候选（2026-12-24 批次02 反馈）：`Options` 是候选清单
/// （(服务商, 模型 id) 对，和发起页模型下拉同源）；`Refused` 是「这家选不了模型」的原因
/// （不是内置智能体 / 不支持选模型）——原因原样进退回的话里。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ModelOptions {
    Options(Vec<(String, String)>),
    Refused(String),
}

/// 执行者号 → 那家的模型候选。校验前由调用方把接入层的探针按方案里出现的实效执行者
/// 解析好传进来（探针的阻塞调用进阻塞线程）；`None`（没注册探针，单测 / 嵌入）时校验
/// 只做成对那一道、不查候选。
pub type ModelCatalog = HashMap<String, ModelOptions>;

/// 方案里 `session` 字段经校验后的结果（v0.10.3 需求10）：没写 = 照旧（新步骤新会话，已有步骤不动）；
/// 写了 `new` = 明确新会话；写了步骤 = 沿用那一步的会话（`Inherit` 里是解析好的步骤 id，
/// 校验已经确认它可被沿用）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum SessionPlan {
    /// 方案里没写：新步骤开新会话，已有步骤（调整方案时）保持原样。
    #[default]
    NotWritten,
    /// 方案里明确写了 `new`：新会话（调整方案时也把已有步骤的沿用清掉）。
    New,
    /// 沿用某一步的会话：值为那一步的 id（解析好的，校验已确认可沿用）。
    Inherit(String),
}

/// 方案里 `worktree` 字段的取值（D7 甲）：`"own"` / `"share:<名字>"` / `""`（不用）。
/// 没写（null / 缺字段）按独占；认不出的取值是方案的错，整份退回。
/// 组名会成为树的目录名和分支名，只认「字母或数字开头，只含字母、数字、`.`、`_`、`-`，不超过 64 字」。
pub fn parse_worktree_use(value: &str) -> Result<WorktreeUse, String> {
    let value = value.trim();
    if value.is_empty() {
        return Ok(WorktreeUse::None);
    }
    if value.eq_ignore_ascii_case("own") {
        return Ok(WorktreeUse::Own);
    }
    if let Some(group) = value.strip_prefix("share:") {
        return valid_tree_name(group)
            .then(|| WorktreeUse::Share(group.to_string()))
            .ok_or_else(|| {
                format!(
                    "步骤的 worktree「{value}」里的组名只能用字母、数字、`.`、`_`、`-`（不超过 64 个字符）"
                )
            });
    }
    Err(format!(
        "步骤的 worktree「{value}」认不出：写 \"own\"（独占一棵）、\"share:<名字>\"（共用一棵）或 \"\"（不用工作树）"
    ))
}

/// 树名 / 组名的字符集（会成为目录名和分支名）。
pub fn valid_tree_name(name: &str) -> bool {
    let mut count = 0usize;
    for ch in name.chars() {
        count += 1;
        if !(ch.is_ascii_alphanumeric() || ch == '.' || ch == '_' || ch == '-') {
            return false;
        }
    }
    count > 0
        && count <= 64
        && name
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric())
}

/// 方案里每一步的 id（校验用）：缺 id 的按顺序补 `s<n>`；写成完整行 id 的规范化成那一行的方案 id
/// （2026-12-26 批次06 反馈——分派者照旧考卷抄了 `<任务 id>-s5` / `b2-s5` 回来也要对得上号）；
/// 重复的、规范化后指向同一行的，整份退回。
fn normalize_written_ids(doc: &PlanDoc, ctx: &PlanContext<'_>) -> Result<Vec<String>, String> {
    let mut ids: Vec<String> = Vec::with_capacity(doc.steps.len());
    for (i, step) in doc.steps.iter().enumerate() {
        let mut id = step.id.trim().to_string();
        if id.is_empty() {
            id = format!("s{}", i + 1);
        }
        if ids.contains(&id) {
            return Err(format!("步骤 id「{id}」重复"));
        }
        // 只动「不是任何行的方案 id、却对得上完整 id / 尾巴」的那种；新步骤的 id 碰巧等于某行的方案 id
        // 不算（那是原有口径）。对得多行（尾巴撞名）的不动，留给后面的校验报。
        let by_plan_id = ctx
            .steps
            .iter()
            .any(|s| plan_id_of(s, ctx.task_id) == Some(id.as_str()));
        if !by_plan_id {
            let hits: Vec<&Step> = ctx
                .steps
                .iter()
                .filter(|s| {
                    s.id == id
                        || s.id
                            .split('~')
                            .next()
                            .is_some_and(|base| base.ends_with(&format!("-{id}")))
                })
                .collect();
            if hits.len() == 1 {
                id = plan_id_of(hits[0], ctx.task_id)
                    .unwrap_or(hits[0].id.as_str())
                    .to_string();
            }
        }
        if let Some(earlier) = ids.iter().position(|other| *other == id) {
            return Err(format!(
                "步骤 id「{}」与「{}」都指向同一步，同一步只能写一次",
                doc.steps[earlier].id.trim(),
                step.id.trim()
            ));
        }
        ids.push(id);
    }
    Ok(ids)
}

/// 校验一整份方案。任何一步不合格都整份退回，错误消息说明是哪一步、为什么。
///
/// 校验项：至少一步；id 唯一（缺 id 时按顺序补 `s<n>`）；标题与指令非空；
/// `project` 必须是清单里的路径；`depends_on` 过 [`checked_deps`]（依赖存在、不依赖
/// 自己、不成环；重复的去掉）。`agent` 不在可用清单里不算错，回落为默认执行智能体。
/// `worktree`（v0.10.2 需求16）：任务开了 Worktree 模式才认——没写的按独占（D7 甲），取值认不出
/// 整份退回；任务没开模式的一律当「不用」，模型写了也不理。
/// `provider` / `model`（2026-12-24 批次02 反馈）：要成对写；写了就查这一步实效执行者的候选
/// （[`ModelCatalog`]）——不成对、不在候选里、那家选不了模型，整份退回，
/// 不静默回落默认（没写这两项的步骤照旧默认）。
pub fn validate_plan(
    doc: &PlanDoc,
    ctx: &PlanContext<'_>,
    worktree_mode: bool,
) -> Result<Vec<PlannedStep>, String> {
    if doc.steps.is_empty() {
        return Err("方案里没有任何步骤".to_string());
    }
    let ids = normalize_written_ids(doc, ctx)?;
    let latest_batch = ctx.steps.iter().map(|s| s.batch_no).max().unwrap_or(1);
    let known_agents: Vec<String> = ctx
        .known_agents
        .iter()
        .map(|a| a.trim().to_string())
        .filter(|a| !a.is_empty())
        .collect();
    // 依赖解析（v0.10.3 需求3 第 2 件）：本方案里的 id 之外，也认任务里已有步骤的写法——
    // 显示序号、方案 id、完整 id、id 尾巴，都落到那一步上（落地时引擎按它换算回真实步骤号）：
    // 最新批次的行写方案 id、前面批次的行写完整行 id（[`dep_ref_for_row`]，2026-12-26 批次06 反馈——
    // 以前一律写方案 id，跨批次撞名时换算落空变空串）。被引用的已有步骤作为没有依赖的节点补进边表，
    // 存在性检查与环检测在同一个空间里做。
    let mut edges: Vec<(String, Vec<String>)> = Vec::with_capacity(doc.steps.len());
    let mut outside: Vec<String> = Vec::new();
    for (step, id) in doc.steps.iter().zip(&ids) {
        let mut deps: Vec<String> = Vec::with_capacity(step.depends_on.len());
        for dep in &step.depends_on {
            let dep = dep.trim();
            if ids.iter().any(|known| known == dep) {
                deps.push(dep.to_string());
                continue;
            }
            let found = resolve_step_ref(ctx.steps, ctx.task_id, dep)
                .ok_or_else(|| format!("步骤「{id}」依赖的步骤「{dep}」不存在"))?;
            let plan_id = dep_ref_for_row(found, ctx.task_id, latest_batch);
            if !deps.iter().any(|known| *known == plan_id) {
                deps.push(plan_id.clone());
            }
            if !ids.contains(&plan_id) && !outside.iter().any(|known| *known == plan_id) {
                outside.push(plan_id.to_string());
            }
        }
        edges.push((id.clone(), deps));
    }
    for id in &outside {
        edges.push((id.clone(), Vec::new()));
    }
    let deps = checked_deps(&edges)?;
    let mut out = Vec::with_capacity(doc.steps.len());
    for ((step, id), deps) in doc.steps.iter().zip(&ids).zip(deps) {
        let title = step.title.trim();
        if title.is_empty() {
            return Err(format!("步骤「{id}」缺少标题"));
        }
        let instruction = step.instruction.trim();
        if instruction.is_empty() {
            return Err(format!("步骤「{id}」缺少给执行者的指令"));
        }
        let wanted = normalize_path(&step.project);
        let project = ctx
            .projects
            .iter()
            .find(|p| normalize_path(&p.path) == wanted)
            .ok_or_else(|| {
                // 回给分派者的原因（任务限定 / 没限定项目范围两种说法）在话术 `task-reasons` 里。
                let name = step.project.trim();
                super::prompts::reason_project_not_listed(id, name, ctx.projects_locked)
            })?;
        let agent_id = step
            .agent
            .as_deref()
            .map(str::trim)
            .filter(|a| !a.is_empty() && known_agents.iter().any(|k| k.as_str() == *a))
            .map(str::to_string);
        // 模型（2026-12-24 批次02 反馈）：成对写才作数；写了就查实效执行者的候选——
        // 这一步真会由谁跑（写了且在清单里的执行者，否则任务默认）。
        let (provider, model) = match (&step.provider, &step.model) {
            (None, None) => (None, None),
            (Some(provider), Some(model)) => (Some(provider.clone()), Some(model.clone())),
            (Some(value), None) => {
                return Err(format!(
                    "步骤「{id}」的模型要 provider（服务商）和 model（模型 id）成对写，只写了 provider（\"{value}\"）；不要写就两个都不写"
                ));
            }
            (None, Some(value)) => {
                return Err(format!(
                    "步骤「{id}」的模型要 provider（服务商）和 model（模型 id）成对写，只写了 model（\"{value}\"）；不要写就两个都不写"
                ));
            }
        };
        if let (Some(provider), Some(model)) = (&provider, &model) {
            let executor = agent_id
                .clone()
                .or_else(|| ctx.default_executor.map(str::to_string))
                .unwrap_or_default();
            check_model_in_catalog(id, &executor, provider, model, ctx.model_options)?;
        }
        let worktree = if worktree_mode {
            parse_worktree_use(step.worktree.as_deref().unwrap_or("own"))
                .map_err(|reason| format!("步骤「{id}」的 {reason}"))?
        } else {
            WorktreeUse::None
        };
        // 会话安排（v0.10.3 需求10，确认43 / 45）：解析 `session` 写的是谁、条件满不满足。
        // 不满足整份退回，原因写清是哪一步、差在哪。
        let session = resolve_session(id, step, &doc.steps, &ids, ctx, &mut Vec::new())?;
        out.push(PlannedStep {
            id: id.clone(),
            title: title.to_string(),
            instruction: instruction.to_string(),
            project_path: project.path.clone(),
            depends_on: deps,
            agent_id,
            // 角色（v0.10.3 需求1）：写了就清洗后带走，超长截断（[`clean_role`]）。
            role: clean_role(step.role.as_deref()),
            // 来源（v0.10.3 需求1，确认16）：没写、认不出都按推荐。
            source: DispatchSource::parse_or_default(step.agent_source.as_deref()),
            redo: step.redo,
            restart: step.restart,
            worktree,
            session,
            provider,
            model,
        });
    }
    Ok(out)
}

/// 方案步骤写的模型在不在那家执行者的候选里（2026-12-24 批次02 反馈）：
/// 没有候选清单（`catalog` = `None`，引擎没被告知探针）时跳过这一道；有清单时，这家拒绝
/// （不是内置智能体 / 不支持选模型）或模型不在候选里都整份退回，原因带上哪一步、给了什么值。
fn check_model_in_catalog(
    step_id: &str,
    executor: &str,
    provider: &str,
    model: &str,
    catalog: Option<&ModelCatalog>,
) -> Result<(), String> {
    let Some(catalog) = catalog else {
        return Ok(());
    };
    let who = if executor.trim().is_empty() {
        "（任务没有默认执行者）"
    } else {
        executor
    };
    match catalog.get(executor) {
        Some(ModelOptions::Options(options)) => {
            if options
                .iter()
                .any(|(known_p, known_m)| known_p == provider && known_m == model)
            {
                Ok(())
            } else {
                Err(format!(
                    "步骤「{step_id}」选的模型「{provider}/{model}」不在执行者「{who}」的候选里：换一个模型，或把 provider / model 两个字段都去掉"
                ))
            }
        }
        Some(ModelOptions::Refused(reason)) => Err(format!(
            "步骤「{step_id}」的{reason}（写了 \"{provider}/{model}\"）；不要写 provider / model"
        )),
        None => Err(format!(
            "步骤「{step_id}」选的模型「{provider}/{model}」，但找不到执行者「{who}」的候选清单"
        )),
    }
}

/// 解析一步方案里写的 `session`（v0.10.3 需求10）：没写 = [`SessionPlan::NotWritten`]；写 `new` =
/// [`SessionPlan::New`]；写步骤 = 沿用那一步的会话，返回 [`SessionPlan::Inherit`]（值为**最终**被沿用
/// 那一步的 id——沿用链在本方案里套着写时，顺着链走到有会话的那一行为止，条件也对最终源头查）。
/// 条件（确认45）：被沿用那一步在同一个任务里、已经有会话（至少开跑过一轮）、和这一步同一个项目、
/// 同一个执行者、不在跑。`resolving` 是正在解析的方案 id（查沿用链里的环）。
fn resolve_session(
    id: &str,
    step: &PlanStep,
    doc: &[PlanStep],
    ids: &[String],
    ctx: &PlanContext<'_>,
    resolving: &mut Vec<String>,
) -> Result<SessionPlan, String> {
    let Some(raw) = step.session.as_deref() else {
        return Ok(SessionPlan::NotWritten);
    };
    if raw.eq_ignore_ascii_case("new") {
        return Ok(SessionPlan::New);
    }
    let target_label = format!("步骤「{id}」");
    let source_id = resolve_source_ref(raw, &target_label, doc, ids, ctx, resolving)?;
    // 条件对「最终被沿用那一步」查（沿用链中间跳不管——中间跳自己落地时已经查过自己的）。
    let source = ctx
        .steps
        .iter()
        .find(|s| s.id == source_id)
        .ok_or_else(|| format!("{target_label}沿用的来源不在任务里（{source_id}）"))?;
    let agent = effective_agent(step.agent.as_deref(), ctx.default_executor);
    validate_session_source(
        source,
        &target_label,
        &step.project,
        agent.as_deref(),
        ctx.default_executor,
    )?;
    Ok(SessionPlan::Inherit(source_id))
}

/// `session` 写的引用解析成任务里的真实步骤 id：本方案里的 id 顺着沿用链往下走（链终点必须是有
/// 会话的真实步骤行）；序号按任务里的显示序号找（跨批沿用的写法）。认不出整份退回。
fn resolve_source_ref(
    raw: &str,
    target_label: &str,
    doc: &[PlanStep],
    ids: &[String],
    ctx: &PlanContext<'_>,
    resolving: &mut Vec<String>,
) -> Result<String, String> {
    // 本方案里的步骤：顺着它的 session 往下找（链）。
    if let Some(index) = ids.iter().position(|known| known == raw) {
        if resolving.iter().any(|seen| seen == raw) {
            let id = target_label
                .trim_start_matches("步骤「")
                .trim_end_matches("」");
            return Err(render_session_reason(
                SessionReason::SessionCycle,
                &[("id", id), ("raw", raw)],
            ));
        }
        resolving.push(raw.to_string());
        let inner = &doc[index];
        let result = match inner.session.as_deref() {
            Some(inner_raw) if !inner_raw.eq_ignore_ascii_case("new") => resolve_source_ref(
                inner_raw,
                &format!("步骤「{raw}」"),
                doc,
                ids,
                ctx,
                resolving,
            ),
            _ => {
                // 它自己没写沿用：是不是已有步骤（调整方案时保留的）？行上有会话就能被沿用。
                // 批次05 起也认完整 id——模型照「当前方案」抄回完整 id 是最常见的写法，别让写法
                // 本身把可沿用的行当成「新步骤」；批次06 起统一走 find_step_by_plan_ref（短方案
                // id → 完整行 id → 去 ~n 后缀的行 id），已涵盖前者的两条匹配，不再各写一份。
                let row = find_step_by_plan_ref(ctx.steps, ctx.task_id, raw);
                match row {
                    Some(row) => {
                        let resumable = row
                            .session_id
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .filter(|s| !crate::agent::command_config::is_transient_session_id(s));
                        resumable.map(|_| row.id.clone()).ok_or_else(|| {
                            render_session_reason(
                                SessionReason::SessionKeptNoSession,
                                &[("target_label", target_label), ("raw", raw)],
                            )
                        })
                    }
                    None => Err(render_session_reason(
                        SessionReason::SessionNewStep,
                        &[("target_label", target_label), ("raw", raw)],
                    )),
                }
            }
        };
        resolving.pop();
        return result;
    }
    // 任务里的步骤：按序号找（跨批沿用的写法，写全局显示序号）。
    if let Ok(position) = raw.parse::<u32>() {
        let row = ctx
            .steps
            .iter()
            .find(|s| s.position == position)
            .ok_or_else(|| {
                render_session_reason(
                    SessionReason::SessionNoPosition,
                    &[
                        ("target_label", target_label),
                        ("raw", raw),
                        ("position", position.to_string().as_str()),
                    ],
                )
            })?;
        return Ok(row.id.clone());
    }
    // 任务里的步骤：按完整 id 或批内方案 id 找（v0.10.3 需求3 批次05：模型照「当前方案」抄回
    // 完整 id 是最常见的写法，也认批内的 b2-s3——写法本身不再把方案挡在门外；能不能沿用
    // 仍由条件校验说原因）。
    if let Some(row) = ctx
        .steps
        .iter()
        .find(|s| s.id == raw || plan_id_of(s, ctx.task_id) == Some(raw))
    {
        return Ok(row.id.clone());
    }
    // 方案 id 也对不上、序号也不是：写法认不出，整份退回。
    Err(render_session_reason(
        SessionReason::SessionUnknown,
        &[("target_label", target_label), ("raw", raw)],
    ))
}

/// 这一步的执行者（沿用校验用）：方案写了用写的（在不在可用清单都照写——那是「分派者写的意思」，
/// 执行者的可用性校验另外管），没写按任务的默认。两边都是空 = 默认（`None`）。
fn effective_agent(written: Option<&str>, default: Option<&str>) -> Option<String> {
    let clean = |value: Option<&str>| {
        value
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    };
    clean(written).or_else(|| clean(default))
}

/// 沿用会话的落地校验（v0.10.3 需求10，确认45；方案校验与人直接调整、克隆共用这一份）：
/// 被沿用那一步要已经有会话（至少开跑过一轮）、和要沿用的一步同一个项目、同一个执行者、
/// 不在跑（做完 / 失败 / 已打断 / 受阻 / 已跳过都行，排队中 / 就绪 / 已暂缓 / 已取消不行）。
/// `target_agent` 是要沿用那一步写的执行者（没写 = `None`）；`default_executor` 是任务的默认
/// 执行者——两边没写的都按它算「实际是谁」，不是同一个才拦。不满足时返回一句点名双方、差在哪的原因。
pub fn validate_session_source(
    source: &Step,
    target_label: &str,
    target_project: &str,
    target_agent: Option<&str>,
    default_executor: Option<&str>,
) -> Result<(), String> {
    let source_label = source.label();
    let resumable = source
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .filter(|s| !crate::agent::command_config::is_transient_session_id(s));
    let Some(_) = resumable else {
        return Err(render_session_reason(
            SessionReason::InheritNoSession,
            &[
                ("target_label", target_label),
                ("source_label", source_label.as_str()),
            ],
        ));
    };
    if normalize_path(&source.project_path) != normalize_path(target_project) {
        return Err(render_session_reason(
            SessionReason::InheritProject,
            &[
                ("target_label", target_label),
                ("source_label", source_label.as_str()),
                ("target_project", target_project.trim()),
                ("source_project", source.project_path.as_str()),
            ],
        ));
    }
    fn clean(value: Option<&str>) -> Option<&str> {
        value.map(str::trim).filter(|value| !value.is_empty())
    }
    let source_agent = clean(source.agent_id.as_deref()).or_else(|| clean(default_executor));
    let target = clean(target_agent).or_else(|| clean(default_executor));
    if source_agent != target {
        let name = |agent: Option<&str>| {
            agent
                .map(|agent| agent.to_string())
                .unwrap_or_else(|| "默认执行者".to_string())
        };
        return Err(render_session_reason(
            SessionReason::InheritAgent,
            &[
                ("target_label", target_label),
                ("source_label", source_label.as_str()),
                ("target_agent", name(target).as_str()),
                ("source_agent", name(source_agent).as_str()),
            ],
        ));
    }
    match source.status {
        StepStatus::Completed
        | StepStatus::Failed
        | StepStatus::Interrupted
        | StepStatus::Blocked
        | StepStatus::Skipped => Ok(()),
        StepStatus::Running => Err(render_session_reason(
            SessionReason::InheritRunning,
            &[
                ("target_label", target_label),
                ("source_label", source_label.as_str()),
            ],
        )),
        StepStatus::Queued | StepStatus::Ready | StepStatus::Paused | StepStatus::Cancelled => {
            Err(render_session_reason(
                SessionReason::InheritStatus,
                &[
                    ("target_label", target_label),
                    ("source_label", source_label.as_str()),
                    ("status", source.status.label()),
                ],
            ))
        }
    }
}

/// [`reason_session`] 的转出（校验这块只管拼占位符，话术渲染住在 `prompts`）。
fn render_session_reason(kind: SessionReason, fills: &[(&str, &str)]) -> String {
    reason_session(kind, fills)
}

/// 依赖那一套的校验与整理（v0.10.2 需求15 抽出来共用，02 第 3 节：直接调整和整份方案同一套规则）：
/// `edges` 是每一步的 (id, 依赖)。依赖必须指向 `edges` 里存在的另一条 id、不能依赖自己、不能成环；
/// 重复的去掉。返回按输入顺序整理好的依赖；出错点名是哪一步、为什么。
/// 按写法认任务里的一步（v0.10.3 需求3 第 2 件）：完整 id、显示序号、方案 id、id 尾巴都认。
/// 依赖、沿用会话、调度动作写哪一种都能对上同一行——12-20 夜「序号、批内编号、内部编号
/// 都说不存在」的事不再发生。`task_id` 给空串时方案 id 那一臂按 id 尾巴兜底。
pub fn resolve_step_ref<'a>(steps: &'a [Step], task_id: &str, wanted: &str) -> Option<&'a Step> {
    let wanted = wanted.trim();
    if wanted.is_empty() {
        return None;
    }
    steps
        .iter()
        .find(|s| s.id == wanted)
        .or_else(|| steps.iter().find(|s| s.position.to_string() == wanted))
        .or_else(|| {
            (!task_id.is_empty())
                .then(|| {
                    steps
                        .iter()
                        .find(|s| plan_id_of(s, task_id) == Some(wanted))
                })
                .flatten()
        })
        // 撞名加过 ~n 后缀的 id：按剥掉后缀的方案 id 认尾巴。
        .or_else(|| {
            steps.iter().find(|s| {
                s.id.split('~')
                    .next()
                    .is_some_and(|base| base.ends_with(&format!("-{wanted}")))
            })
        })
}

pub fn checked_deps(edges: &[(String, Vec<String>)]) -> Result<Vec<Vec<String>>, String> {
    let known = |id: &str| edges.iter().any(|(known, _)| known == id);
    let mut out = Vec::with_capacity(edges.len());
    for (id, deps) in edges {
        let mut cleaned: Vec<String> = Vec::with_capacity(deps.len());
        for dep in deps {
            let dep = dep.trim();
            if !known(dep) {
                return Err(format!("步骤「{id}」依赖的步骤「{dep}」不存在"));
            }
            if dep == id {
                return Err(format!("步骤「{id}」依赖了它自己"));
            }
            if !cleaned.iter().any(|d| d == dep) {
                cleaned.push(dep.to_string());
            }
        }
        out.push(cleaned);
    }
    if let Some(cycle) = find_cycle(edges) {
        return Err(format!("步骤依赖形成了循环：{}", cycle.join(" → ")));
    }
    Ok(out)
}

/// 找依赖环；没有返回 `None`。返回的是环上的步骤 id。
fn find_cycle(edges: &[(String, Vec<String>)]) -> Option<Vec<String>> {
    let index: std::collections::HashMap<&str, usize> = edges
        .iter()
        .enumerate()
        .map(|(i, (id, _))| (id.as_str(), i))
        .collect();
    // 0 = 未访问，1 = 在当前路径上，2 = 已确认无环
    let mut state = vec![0u8; edges.len()];
    fn visit(
        i: usize,
        edges: &[(String, Vec<String>)],
        index: &std::collections::HashMap<&str, usize>,
        state: &mut [u8],
        path: &mut Vec<String>,
    ) -> Option<Vec<String>> {
        match state[i] {
            1 => {
                let start = path.iter().position(|p| p == &edges[i].0).unwrap_or(0);
                let mut cycle = path[start..].to_vec();
                cycle.push(edges[i].0.clone());
                return Some(cycle);
            }
            2 => return None,
            _ => {}
        }
        state[i] = 1;
        path.push(edges[i].0.clone());
        for dep in &edges[i].1 {
            if let Some(&j) = index.get(dep.as_str()) {
                if let Some(cycle) = visit(j, edges, index, state, path) {
                    return Some(cycle);
                }
            }
        }
        path.pop();
        state[i] = 2;
        None
    }
    for i in 0..edges.len() {
        let mut path = Vec::new();
        if let Some(cycle) = visit(i, edges, &index, &mut state, &mut path) {
            return Some(cycle);
        }
    }
    None
}
