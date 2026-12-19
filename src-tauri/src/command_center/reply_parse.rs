//! 任务指挥台——模型回话的解析与方案校验。和「请模型做事」的话术拼装（`prompts.rs`）分开住：
//! 那边只管把话术拼出来，这边只管把模型的回话读成结构、不信模型的那部分校验。
//!
//! 分派者（模型）负责语义判断，引擎（确定性代码）负责预算与状态。两边的交界就是这里：提示词约定
//! 「只输出一个 JSON 对象」，解析函数负责把模型可能带上的代码块、前后解释文字、多余的逗号容错掉；
//! 方案校验（项目是否在清单里、依赖是否存在、有没有循环）不信任模型，不合格整份退回。
//!
//! 对外的名字从 `prompts` 原路径转出（`super::prompts::parse_plan` 这类调用点不用改）。

use serde::{Deserialize, Serialize};

use super::model::*;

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
    #[serde(default)]
    pub agent: Option<String>,
    /// 用户要求把已经做完的这一步换成别的执行者重做（v0.10.1 需求6 H14）：只对已完成的步骤有意义。
    #[serde(default, deserialize_with = "lenient_bool")]
    pub redo: bool,
    /// 这一步用不用工作树（v0.10.2 需求16，D7 甲）：`"own"` 独占一棵 / `"share:<名字>"` 共用 / `""` 不用。
    /// 没写（null / 缺字段）按独占；取值认不出时整份方案退回（[`validate_plan`]）。
    #[serde(default)]
    pub worktree: Option<String>,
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
}

pub fn parse_verdict(text: &str) -> Option<Verdict> {
    let doc: VerdictDoc = parse_json(text)?;
    let kind = match doc.verdict.trim().to_lowercase().as_str() {
        "done" | "complete" | "completed" => VerdictKind::Done,
        "rework" | "needs_rework" | "retry" => VerdictKind::Rework,
        "blocked" | "needs_user" | "need_user_decision" => VerdictKind::Blocked,
        "skip" | "no_review" | "trust" => VerdictKind::Skip,
        _ => return None,
    };
    Some(Verdict {
        kind,
        note: doc.note.trim().to_string(),
        rework_instruction: doc.rework_instruction.trim().to_string(),
        question: doc.question.trim().to_string(),
    })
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

/// 分派者转述给用户的问题与建议。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Escalation {
    pub summary: String,
    pub suggestion: Decision,
    pub reason: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct EscalationDoc {
    #[serde(default)]
    summary: String,
    #[serde(default)]
    suggestion: String,
    #[serde(default)]
    reason: String,
}

pub fn parse_escalation(text: &str) -> Option<Escalation> {
    let doc: EscalationDoc = parse_json(text)?;
    let summary = doc.summary.trim();
    if summary.is_empty() {
        return None;
    }
    Some(Escalation {
        summary: summary.to_string(),
        suggestion: Decision::lenient(&doc.suggestion),
        reason: doc.reason.trim().to_string(),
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

/// 校验方案时对照的清单。
pub struct PlanContext<'a> {
    pub projects: &'a [KnownProject],
    pub known_agents: &'a [String],
    /// 任务限定了项目范围：清单是封闭的，打回时不能让分派者去填别的目录。
    pub projects_locked: bool,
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
    /// 用户要求把已经做完的这一步换成别的执行者重做（v0.10.1 需求6 H14；落库时只对已完成的步骤生效）。
    pub redo: bool,
    /// 这一步的工作树标注（v0.10.2 需求16）：没开 Worktree 模式的任务一律 [`WorktreeUse::None`]。
    pub worktree: WorktreeUse,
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

/// 校验一整份方案。任何一步不合格都整份退回，错误消息说明是哪一步、为什么。
///
/// 校验项：至少一步；id 唯一（缺 id 时按顺序补 `s<n>`）；标题与指令非空；
/// `project` 必须是清单里的路径；`depends_on` 过 [`checked_deps`]（依赖存在、不依赖
/// 自己、不成环；重复的去掉）。`agent` 不在可用清单里不算错，回落为默认执行智能体。
/// `worktree`（v0.10.2 需求16）：任务开了 Worktree 模式才认——没写的按独占（D7 甲），取值认不出
/// 整份退回；任务没开模式的一律当「不用」，模型写了也不理。
pub fn validate_plan(
    doc: &PlanDoc,
    ctx: &PlanContext<'_>,
    worktree_mode: bool,
) -> Result<Vec<PlannedStep>, String> {
    if doc.steps.is_empty() {
        return Err("方案里没有任何步骤".to_string());
    }
    let mut ids: Vec<String> = Vec::with_capacity(doc.steps.len());
    for (i, step) in doc.steps.iter().enumerate() {
        let mut id = step.id.trim().to_string();
        if id.is_empty() {
            id = format!("s{}", i + 1);
        }
        if ids.contains(&id) {
            return Err(format!("步骤 id「{id}」重复"));
        }
        ids.push(id);
    }
    let known_agents: Vec<String> = ctx
        .known_agents
        .iter()
        .map(|a| a.trim().to_string())
        .filter(|a| !a.is_empty())
        .collect();
    let edges: Vec<(String, Vec<String>)> = doc
        .steps
        .iter()
        .zip(&ids)
        .map(|(step, id)| (id.clone(), step.depends_on.clone()))
        .collect();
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
        let worktree = if worktree_mode {
            parse_worktree_use(step.worktree.as_deref().unwrap_or("own"))
                .map_err(|reason| format!("步骤「{id}」的 {reason}"))?
        } else {
            WorktreeUse::None
        };
        out.push(PlannedStep {
            id: id.clone(),
            title: title.to_string(),
            instruction: instruction.to_string(),
            project_path: project.path.clone(),
            depends_on: deps,
            agent_id,
            redo: step.redo,
            worktree,
        });
    }
    Ok(out)
}

/// 依赖那一套的校验与整理（v0.10.2 需求15 抽出来共用，02 第 3 节：直接调整和整份方案同一套规则）：
/// `edges` 是每一步的 (id, 依赖)。依赖必须指向 `edges` 里存在的另一条 id、不能依赖自己、不能成环；
/// 重复的去掉。返回按输入顺序整理好的依赖；出错点名是哪一步、为什么。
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
